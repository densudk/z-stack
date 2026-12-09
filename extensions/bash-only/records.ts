/**
 * Invocation records: structured provenance for every bash invocation, persisted as
 * Pi session entries and never shown to the model.
 *
 * Execution stays unmodified GNU Bash (JobManager spawns it); this module only
 * observes and describes what ran. Observation comes from bash tracing through
 * `BASH_XTRACEFD` (see `TRACE_STDIO_SLOT`), which needs no privileges and sees
 * builtins and redirections that produce no process event.
 *
 * Node-only: no Pi imports, so `tests/jobs/` can drive it directly. The record is
 * saved extension data, so it uses camelCase — pi's convention for persisted
 * session data. The built-in bash tool's snake_case wire names are matched by
 * meaning at this boundary: `exitCode`/`exit_code`, `wallTimeSeconds`/
 * `wall_time_seconds`, `output.truncated`/`truncated`,
 * `output.fullOutputPath`/`full_output_path`.
 */

import { accessSync, closeSync, constants, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, resolve } from "node:path";

/** Schema version carried by every record. */
export const RECORD_SCHEMA = 1;

/**
 * Post-expansion trace cap per record. The session JSONL is never compacted, so a
 * record that grows with every command would eventually dominate it; the cap is hard
 * and the record says when it bit (`traceTruncated`).
 */
export const TRACE_MAX_BYTES = 5 * 1024;

/**
 * The environment variables the extension injects for an invocation — exactly the
 * session variables the built-in bash tool exposes. Only these *names* are ever
 * recorded; their values are never recorded, and any recorded value that appears
 * literally in recorded text is substituted.
 */
export const CURATED_ENV_NAMES: readonly string[] = [
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"PI_PROVIDER",
	"PI_MODEL",
	"PI_REASONING_LEVEL",
];

export type ObservationStatus = "complete" | "partial" | "unavailable";

/** Termination status of a finalized invocation. Never `running`. */
export type RecordOutcome = "completed" | "timed_out" | "cancelled";

export interface InvocationRecordOutput {
	/** Bytes of combined stdout and stderr. */
	bytes: number;
	/** Lines of combined stdout and stderr. */
	lines: number;
	/** Whether the model-facing text was capped (last 2000 lines or 25KB). */
	truncated: boolean;
	/** Where the complete output lives when the model-facing text was capped. */
	fullOutputPath: string | null;
}

export interface InvocationRecordObservation {
	status: ObservationStatus;
	/** Why the status is what it is; null when the observation is complete. */
	reason: string | null;
}

/** One finalized invocation, persisted as a `zstack-invocation` session entry. */
export interface InvocationRecord {
	schema: number;
	id: string;
	/** Links the record to the tool result that produced it. */
	toolCallId: string | null;
	/** Job id for an invocation that detached; null when it returned inline. */
	jobId: string | null;
	/** The command as authored, verbatim. */
	command: string;
	/** Post-expansion trace text, capped and with curated values substituted. */
	trace: string;
	traceTruncated: boolean;
	cwd: string;
	/** Resolved paths of the executables the trace shows. Shell-level commands are not here. */
	executables: string[];
	/** Which curated environment variables were present for the invocation. */
	envNames: string[];
	outcome: RecordOutcome;
	/** Spawn diagnostic when nothing ran; null otherwise. */
	error: string | null;
	/** Null when nothing ran (the shell could not start). */
	exitCode: number | null;
	/** True only when the deadline hit after the shell had already exited. */
	backgroundWriters: boolean;
	wallTimeSeconds: number;
	output: InvocationRecordOutput;
	observation: InvocationRecordObservation;
	startedAt: string;
	durationMs: number;
}

/**
 * The transcript rendering of one record, as plain text: one compact line always, and the
 * resolved executables plus the trace when the entry is expanded. `index.ts` styles these;
 * keeping the text pure means the renderer's content is testable without Pi.
 */
export function compactRecordLine(record: InvocationRecord): { marker: string; text: string } {
	const exit = record.exitCode === null ? "" : ` exit ${record.exitCode}`;
	const command = record.command.split("\n", 1)[0] ?? record.command;
	const shown = command.length > 120 ? `${command.slice(0, 117)}...` : command;
	return { marker: "$", text: `${shown} ${outcomeLabel(record)}${exit} · observed ${record.observation.status}` };
}

/** Detail lines for an expanded record: what ran, then the trace, capped at `traceLines`. */
export function detailRecordLines(record: InvocationRecord, traceLines: number): string[] {
	const executables = record.executables.length > 0 ? record.executables.join(", ") : "(none)";
	const lines = [`executables: ${executables}`];
	const trace = record.trace.split("\n").filter((line) => line !== "");
	if (trace.length > 0)
		lines.push(trace.slice(0, traceLines).join("\n"));
	return lines;
}

/** Outcome label for a record line: a deadline that hit background writers is not a clean success. */
function outcomeLabel(record: InvocationRecord): string {
	if (record.outcome === "timed_out")
		return record.backgroundWriters ? "timed out after exit" : "timed out";
	return record.outcome;
}

/** Facts a finalized invocation contributes to its record. Assembled by JobManager. */
export interface InvocationFacts {
	id: string;
	toolCallId: string | null;
	jobId: string | null;
	command: string;
	cwd: string;
	startedAt: number;
	durationMs: number;
	outcome: RecordOutcome;
	exitCode: number | undefined;
	error: string | undefined;
	backgroundWriters: boolean;
	envNames: string[];
	output: InvocationRecordOutput;
	observation: Observation;
}

/** What the trace yielded for one invocation. */
export interface Observation {
	status: ObservationStatus;
	reason: string | null;
	trace: string;
	traceTruncated: boolean;
	executables: string[];
}

export interface ObservationInput {
	/** Shell path used for the invocation; tracing is bash-specific. */
	shell: string;
	/** Whether the spawn placed the trace descriptor in the child's stdio. */
	traceEstablished: boolean;
	/** Trace log path for this invocation. */
	traceLog: string;
	cwd: string;
	/** Child environment: resolves executables and supplies curated values. */
	env: Record<string, string | undefined>;
	/**
	 * Names the shell runs itself. Builtins shadow files on PATH, so a word the shell runs
	 * internally must never be recorded as an executable that ran.
	 */
	builtinNames?: ReadonlySet<string>;
}

/** True for bash itself, including versioned and Windows names. Tracing needs bash. */
export function isBashShell(shell: string): boolean {
	const name = basename(shell).toLowerCase().replace(/\.exe$/, "");
	return name === "bash" || name.endsWith("-bash");
}

/** Read a file's tail as text, capped at `maxBytes` and aligned to a character boundary. `null` when unreadable. */
export function readTraceTail(path: string, maxBytes: number): { text: string; truncated: boolean } | null {
	let size: number;
	try {
		size = statSync(path).size;
	}
	catch {
		return null;
	}
	const start = Math.max(0, size - maxBytes);
	let buffer: Buffer;
	try {
		buffer = readRange(path, start, size - start);
	}
	catch {
		return null;
	}
	// A tail can begin inside a multi-byte character: drop its leading continuation bytes.
	let offset = 0;
	while (offset < buffer.length && (buffer[offset] & 0xc0) === 0x80)
		offset += 1;
	// A partial first line can hold the tail of a curated value, which substitution would then
	// miss. Drop it when a line boundary is available; a single long line is kept as it is.
	if (start > 0) {
		const newline = buffer.indexOf(0x0a, offset);
		if (newline >= 0)
			offset = newline + 1;
	}
	return { text: buffer.subarray(offset).toString("utf8"), truncated: start > 0 || offset > 0 };
}

/**
 * Bring text under the cap. Whole lines go first, so a redaction marker is never split and the
 * trace stays readable; a single line longer than the cap falls back to a byte tail on a
 * character boundary.
 */
export function applyTraceCap(text: string, maxBytes: number): { text: string; truncated: boolean } {
	if (Buffer.byteLength(text, "utf8") <= maxBytes)
		return { text, truncated: false };
	let lines = text.split("\n");
	let truncated = true;
	while (lines.length > 1 && Buffer.byteLength(lines.join("\n"), "utf8") > maxBytes)
		lines = lines.slice(1);
	let current = lines.join("\n");
	if (Buffer.byteLength(current, "utf8") > maxBytes) {
		const buffer = Buffer.from(current, "utf8");
		let offset = Math.max(0, buffer.length - maxBytes);
		while (offset < buffer.length && (buffer[offset] & 0xc0) === 0x80)
			offset += 1;
		current = buffer.subarray(offset).toString("utf8");
	}
	return { text: current, truncated };
}

/** Replace every literal occurrence of a recorded curated value with a named marker. Longest value first, so a shorter one cannot cut inside a longer one. */
export function substituteCuratedValues(text: string, env: Record<string, string | undefined>): string {
	const values = CURATED_ENV_NAMES
		.map((name) => ({ name, value: env[name] ?? "" }))
		.filter((entry) => entry.value.length > 0)
		.sort((a, b) => b.value.length - a.value.length);
	let result = text;
	for (const entry of values)
		result = result.split(entry.value).join(`[redacted:${entry.name}]`);
	return result;
}

/**
 * Words of every traced command line, in order, with assignments dropped. The first word is
 * the command bash was about to run; the rest are its arguments.
 */
export function traceCommandWords(trace: string): string[][] {
	const lines: string[][] = [];
	for (const line of trace.split("\n")) {
		const stripped = line.replace(/^\++\s*/, "");
		const words = stripped.split(/\s+/).filter((word) => word !== "" && !word.includes("="));
		if (words.length > 0)
			lines.push(words);
	}
	return lines;
}

/** First word of every traced command line — the command bash was about to run. */
export function traceCommands(trace: string): string[] {
	return traceCommandWords(trace).map((words) => words[0] ?? "");
}

/** Resolve a command word the way the shell would, canonicalized. `null` when it is not an executable file (a builtin, keyword, or function). */
export function resolveExecutable(word: string, cwd: string, pathEnv: string | undefined): string | null {
	if (!word)
		return null;
	const candidate = word.startsWith("/") || word.startsWith("./") || word.startsWith("../")
		? resolve(cwd, word)
		: findOnPath(word, cwd, pathEnv);
	if (!candidate || !isExecutableFile(candidate))
		return null;
	try {
		return realpathSync(candidate);
	}
	catch {
		return null;
	}
}

/** Resolved executable paths for the traced commands, deduplicated and in trace order. */
export function resolveExecutables(
	trace: string,
	cwd: string,
	pathEnv: string | undefined,
	builtinNames?: ReadonlySet<string>,
): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	for (const word of traceCommands(trace)) {
		// A builtin the shell ran itself has no executable to name.
		if (builtinNames?.has(word))
			continue;
		const path = resolveExecutable(word, cwd, pathEnv);
		if (!path || seen.has(path))
			continue;
		seen.add(path);
		found.push(path);
	}
	return found;
}

/** Code bash could not trace: the script that ran when the command names one, and the interpreter that ran it. */
export interface UntracedExecution {
	script: string | null;
	interpreter: string;
}

/**
 * A traced command whose code bash cannot trace. Two shapes, both file- or name-level
 * heuristics — never a claim about what the child did:
 *
 * - the command *is* a script under a non-bash interpreter (`./inner.py`), read from its shebang;
 * - the command names an interpreter (`python3 inner.py`, `env python3 inner.py`, `python3 -c …`),
 *   recognised by name from `SCRIPT_INTERPRETERS`.
 *
 * A program that runs its own interpreters internally (a package manager, a build tool) is not
 * detected here; that would need process instrumentation, which is deferred.
 */
export function detectUntracedScript(trace: string, cwd: string, pathEnv: string | undefined): UntracedExecution | null {
	for (const words of traceCommandWords(trace)) {
		const head = words[0];
		if (!head)
			continue;
		const resolved = resolveExecutable(head, cwd, pathEnv);
		if (!resolved)
			continue;
		// A bash child traces its own commands, including the scripts it runs.
		if (isBashShell(resolved))
			continue;
		// The command is itself a script under a non-bash interpreter.
		const shebang = scriptInterpreter(resolved);
		if (shebang && !isBashShell(shebang))
			return { script: resolved, interpreter: shebang };
		// `env python3 inner.py` names the interpreter after env. Decided on the invoked word, not
		// the resolved path: on NixOS `/usr/bin/env` resolves to the coreutils multi-call binary.
		const throughEnv = head === "env";
		const interpreterName = throughEnv ? basename(words[1] ?? "") : head;
		if (!isInterpreterName(interpreterName))
			continue;
		// An interpreter runs code bash cannot trace: the script when the command names one, otherwise inline code.
		for (let index = throughEnv ? 2 : 1; index < words.length; index++) {
			const script = existingFile(words[index] ?? "", cwd, pathEnv);
			if (script)
				return { script, interpreter: interpreterName };
		}
		return { script: null, interpreter: interpreterName };
	}
	return null;
}

/**
 * Program names whose leading label reads and runs code bash cannot trace. A name-based
 * heuristic: a program outside this set is reported as complete, which the docs name as a
 * limitation. `bash` is deliberately absent — bash children inherit the trace.
 */
const SCRIPT_INTERPRETERS: ReadonlySet<string> = new Set([
	"sh", "dash", "ash", "ksh", "mksh", "zsh", "fish", "csh", "tcsh",
	"python", "pypy", "node", "nodejs", "deno", "bun",
	"ruby", "perl", "php", "lua", "julia", "r", "tclsh", "expect",
	"osascript", "swift", "groovy", "cobc",
]);

/**
 * Whether a program name is an interpreter: the name itself, optionally with a version suffix,
 * from `SCRIPT_INTERPRETERS`. The suffix rule keeps `python3-config` and `nodejs-check` out, so
 * an unrelated program is never reported as unobserved code.
 */
function isInterpreterName(name: string): boolean {
	const match = /^[a-z]+/i.exec(name);
	const label = match ? match[0].toLowerCase() : "";
	if (label === "" || !SCRIPT_INTERPRETERS.has(label))
		return false;
	return new RegExp(`^${label}[0-9]*(\\.[0-9]+)*$`, "i").test(name);
}

/** Resolve a word to an existing file, canonicalized. `null` when it is not a file; an interpreter's argument need not be executable. */
function existingFile(word: string, cwd: string, pathEnv: string | undefined): string | null {
	if (!word)
		return null;
	const candidate = word.startsWith("/") || word.startsWith("./") || word.startsWith("../")
		? resolve(cwd, word)
		: findOnPath(word, cwd, pathEnv) ?? resolve(cwd, word);
	if (!candidate)
		return null;
	try {
		return statSync(candidate).isFile() ? realpathSync(candidate) : null;
	}
	catch {
		return null;
	}
}

/**
 * Observation status for one invocation, with the reason it carries.
 * `complete`: the trace descriptor was established and readable, and no untraced
 * script was detected. `partial`: a script or interpreter ran outside the trace.
 * `unavailable`: tracing could not be established (no descriptor, unreadable file,
 * non-bash shell, or a shell that produced no trace output).
 */
export function observe(input: ObservationInput): Observation {
	const unavailable = (reason: string): Observation => ({ status: "unavailable", reason, trace: "", traceTruncated: false, executables: [] });
	if (!isBashShell(input.shell))
		return unavailable(`non-bash shell: ${input.shell}`);
	if (!input.traceEstablished)
		return unavailable("the trace descriptor was not established for the child");
	const read = readTraceTail(input.traceLog, TRACE_MAX_BYTES);
	if (!read)
		return unavailable(`the trace file could not be read: ${input.traceLog}`);
	// Redact before capping, then cap the redacted text: a marker is longer than the value it
	// replaces, so capping first could leave the record above the cap.
	const capped = applyTraceCap(substituteCuratedValues(read.text, input.env), TRACE_MAX_BYTES);
	const trace = capped.text;
	const traceTruncated = read.truncated || capped.truncated;
	const executables = resolveExecutables(trace, input.cwd, input.env.PATH, input.builtinNames);
	const untraced = detectUntracedScript(trace, input.cwd, input.env.PATH);
	if (untraced) {
		const reason = untraced.script
			? `${untraced.script} ran under ${untraced.interpreter}; its internals are not traced`
			: `${untraced.interpreter} ran inline code; its internals are not traced`;
		return { status: "partial", reason, trace, traceTruncated, executables };
	}
	// An empty trace is a complete observation: the descriptor worked and bash traced nothing
	// (a comment-only command, or a command that turns xtrace off itself).
	return { status: "complete", reason: null, trace, traceTruncated, executables };
}

/** Assemble the persisted record from the facts JobManager observed. Pure: no I/O beyond what the facts carry. */
export function buildInvocationRecord(facts: InvocationFacts): InvocationRecord {
	return {
		schema: RECORD_SCHEMA,
		id: facts.id,
		toolCallId: facts.toolCallId,
		jobId: facts.jobId,
		command: facts.command,
		trace: facts.observation.trace,
		traceTruncated: facts.observation.traceTruncated,
		cwd: facts.cwd,
		executables: facts.observation.executables,
		envNames: facts.envNames,
		outcome: facts.outcome,
		error: facts.error ?? null,
		exitCode: facts.exitCode ?? null,
		backgroundWriters: facts.backgroundWriters,
		wallTimeSeconds: Math.round(facts.durationMs / 100) / 10,
		output: facts.output,
		observation: { status: facts.observation.status, reason: facts.observation.reason },
		startedAt: new Date(facts.startedAt).toISOString(),
		durationMs: facts.durationMs,
	};
}

function findOnPath(word: string, cwd: string, pathEnv: string | undefined): string | null {
	for (const dir of (pathEnv ?? "").split(delimiter)) {
		if (!dir)
			continue;
		const candidate = resolve(cwd, dir, word);
		if (isExecutableFile(candidate))
			return candidate;
	}
	return null;
}

function isExecutableFile(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	}
	catch {
		return false;
	}
}

/** The interpreter a file names in its shebang, canonicalized. `null` when there is no shebang or it cannot be read. */
function scriptInterpreter(path: string): string | null {
	let firstLine: string;
	try {
		const fd = openSync(path, "r");
		try {
			const buffer = Buffer.alloc(256);
			const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
			if (bytesRead < 2 || buffer[0] !== 0x23 || buffer[1] !== 0x21)
				return null;
			firstLine = buffer.subarray(0, bytesRead).toString("utf8");
		}
		finally {
			closeSync(fd);
		}
	}
	catch {
		return null;
	}
	const parts = (firstLine.split("\n", 1)[0] ?? "").slice(2).trim().split(/\s+/);
	if (parts.length === 0 || !parts[0])
		return null;
	// "#!/usr/bin/env python3" names the interpreter after env; anything else names it directly.
	const head = basename(parts[0]);
	const interpreter = head === "env" ? basename(parts[1] ?? "") : head;
	if (!interpreter)
		return null;
	// Canonicalize an absolute interpreter so a path like /bin/bash is recognised as bash.
	// `env` itself resolves to coreutils on some systems, so its own path says nothing.
	if (parts[0].startsWith("/") && head !== "env") {
		try {
			return basename(realpathSync(parts[0])) || interpreter;
		}
		catch {
			return interpreter;
		}
	}
	return interpreter;
}

function readRange(path: string, start: number, length: number): Buffer {
	if (length <= 0)
		return Buffer.alloc(0);
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(length);
		const bytesRead = readSync(fd, buffer, 0, length, start);
		return buffer.subarray(0, bytesRead);
	}
	finally {
		closeSync(fd);
	}
}
