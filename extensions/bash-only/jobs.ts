/**
 * JobManager: detached command execution with an absolute deadline, per-job log
 * files, and job operations (status/output/watch/cancel) for the bash-only beta.
 *
 * Every invocation also produces one finalized invocation record (see `records.ts`),
 * handed to an injected record sink so this module stays Pi-free.
 *
 * Node-only: no Pi imports, so `tests/jobs/` can import and drive it directly.
 * Injectable `spawn`, `now`, and `randomId` keep scenario tests deterministic;
 * short real clock values (handoff/deadline/grace in ms) are injected per test.
 * Keep it free of TypeScript features Node's type stripping cannot erase.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, openSync, readSync, statSync, closeSync, type WriteStream } from "node:fs";
import type { Readable } from "node:stream";

import {
	HANDOFF_MS_DEFAULT,
	IDLE_GRACE_MS,
	KILL_GRACE_MS,
	INLINE_COMBINED_MAX_BYTES,
	OUTPUT_MAX_BYTES,
	OUTPUT_MAX_LINES,
	TRACE_STDIO_SLOT,
	formatDuration,
	tailExcerpt,
	type Excerpt,
	type JobOutcome,
	type JobView,
	type OutputStream,
} from "./shapes.ts";
import {
	CURATED_ENV_NAMES,
	buildInvocationRecord,
	isBashShell,
	observe,
	substituteCuratedValues,
	type InvocationRecordOutput,
	type RecordOutcome,
} from "./records.ts";

/** Names the shell runs itself, by shell and args, so the probe runs once per process. */
const builtinNamesByShell = new Map<string, ReadonlySet<string>>();

/** A spawned command, as seen by the job manager. Inject a fake in tests. */
export interface SpawnedCommand {
	readonly pid: number | undefined;
	readonly stdout: Readable | null;
	readonly stderr: Readable | null;
	/** Signal the whole process group when possible (detached spawn on Unix). */
	kill(signal: NodeJS.Signals): void;
	onExit(handler: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	onError(handler: (error: Error) => void): void;
	/** Close log streams that are still open. Idempotent. */
	dispose(): void;
	/** True when the trace descriptor was placed in the child's stdio. Absent means it was not. */
	readonly traceEstablished?: boolean;
}

export interface SpawnRequest {
	shell: string;
	args: string[];
	command: string;
	cwd: string;
	env: Record<string, string | undefined>;
	stdoutLog: string;
	stderrLog: string;
	/** Trace log to append to, present when tracing is enabled for this invocation. */
	traceLog?: string;
	/** Stdio slot the trace descriptor occupies, matching `traceLog`. */
	traceSlot?: number;
}

export type SpawnFn = (request: SpawnRequest) => SpawnedCommand;

export interface JobManagerOptions {
	/** Directory that holds `<jobRoot>/<jobId>/stdout.log` and `stderr.log`. */
	jobRoot: string;
	/** Shell resolution, as the built-in bash tool uses it (e.g. getShellConfig()). */
	shell: string;
	shellArgs: string[];
	/** Child environment, including the PI_* session variables the built-in exposes. May be a factory resolved per run. */
	env: Record<string, string | undefined> | (() => Record<string, string | undefined>);
	/** Handoff window in ms; a command finishing within it returns inline. */
	handoffMs?: number;
	/** SIGKILL grace after SIGTERM. */
	killGraceMs?: number;
	/** After the shell exits, wait this long for stdio to fall idle before settling (backgrounded children). */
	idleGraceMs?: number;
	now?: () => number;
	spawn?: SpawnFn;
	randomId?: () => string;
	/** Called once per natural terminal transition (completion or deadline), never on cancel/shutdown. */
	onNaturalTerminal?: (view: JobView) => void;
	/** Receives one finalized record per invocation. `index.ts` wires `pi.appendEntry()`; a throwing sink never affects the command. */
	recordSink?: (record: ReturnType<typeof buildInvocationRecord>) => void;
	/** Called once when the record sink fails, so the failure can be surfaced once per session. */
	onRecordError?: (error: unknown) => void;
	/** Record id generator, injectable for deterministic tests. */
	recordId?: () => string;
}

export interface StartParams {
	command: string;
	cwd: string;
	/** Links the invocation record to the tool result that produced it. */
	toolCallId?: string;
	/** Resolved absolute deadline in seconds from start. */
	deadlineSeconds: number;
	/** Aborts the inline handoff wait; detached jobs are unaffected. */
	signal?: AbortSignal;
}

export interface InlineRunResult {
	inline: true;
	aborted: boolean;
	view: JobView;
	output: { text: string; truncated: boolean };
}

export interface DetachedRunResult {
	inline: false;
	view: JobView;
}

export type RunResult = InlineRunResult | DetachedRunResult;

export interface OutputSlice {
	text: string;
	nextCursor: number;
	size: number;
	hasMore: boolean;
}

/** Common signal numbers, for the shell convention 128 + signal on signal deaths. */
const SIGNAL_NUMBERS: Record<string, number> = {
	SIGHUP: 1,
	SIGINT: 2,
	SIGQUIT: 3,
	SIGILL: 4,
	SIGTRAP: 5,
	SIGABRT: 6,
	SIGBUS: 7,
	SIGFPE: 8,
	SIGKILL: 9,
	SIGSEGV: 11,
	SIGPIPE: 13,
	SIGALRM: 14,
	SIGTERM: 15,
	SIGCHLD: 17,
	SIGCONT: 18,
	SIGSTOP: 19,
	SIGTSTP: 20,
	SIGWINCH: 28,
};

function signalNumber(signal: NodeJS.Signals | null): number | undefined {
	if (!signal)
		return undefined;
	return SIGNAL_NUMBERS[signal];
}

/** Default spawn: detached shell process, stdout/stderr piped to per-job log files. */
export function createDefaultSpawn(): SpawnFn {
	return (request) => {
		const stdoutStream: WriteStream = createWriteStream(request.stdoutLog);
		const stderrStream: WriteStream = createWriteStream(request.stderrLog);
		stdoutStream.on("error", () => { });
		stderrStream.on("error", () => { });
		// Tracing: hand the child a descriptor for its trace log at a stdio slot that is never
		// stderr, so command output is unaffected. Failing to open it costs observation only.
		let traceFd: number | undefined;
		const stdio: Array<"ignore" | "pipe" | number> = ["ignore", "pipe", "pipe"];
		if (request.traceLog !== undefined && request.traceSlot !== undefined) {
			try {
				traceFd = openSync(request.traceLog, "a");
				stdio[request.traceSlot] = traceFd;
			}
			catch {
				traceFd = undefined;
			}
		}
		// The child holds its own descriptor; closing ours releases the parent's copy. Declared
		// before the spawn so the synchronous failure path can release it too.
		const closeTrace = () => {
			if (traceFd === undefined)
				return;
			const fd = traceFd;
			traceFd = undefined;
			try {
				closeSync(fd);
			}
			catch {
				// Already closed.
			}
		};
		let child;
		try {
			child = spawn(request.shell, [...request.args, request.command], {
				cwd: request.cwd,
				detached: process.platform !== "win32",
				env: request.env,
				stdio,
				windowsHide: true,
			});
		}
		catch (error) {
			// Nothing will dispose this spawn, so release the descriptor here.
			closeTrace();
			throw error;
		}
		let disposed = false;
		child.once("exit", closeTrace);
		const dispose = () => {
			if (disposed)
				return;
			disposed = true;
			closeTrace();
			stdoutStream.destroy();
			stderrStream.destroy();
		};
		child.stdout?.pipe(stdoutStream);
		child.stderr?.pipe(stderrStream);
		return {
			pid: child.pid,
			stdout: child.stdout,
			stderr: child.stderr,
			traceEstablished: traceFd !== undefined,
			kill(signal) {
				if (process.platform !== "win32" && child.pid) {
					try {
						process.kill(-child.pid, signal);
						return;
					}
					catch {
						// Group gone (all members exited) or not ours; fall through to the child.
					}
				}
				try {
					child.kill(signal);
				}
				catch {
					// Already exited.
				}
			},
			onExit(handler) {
				child.once("exit", handler);
			},
			onError(handler) {
				child.once("error", handler);
			},
			dispose,
		};
	};
}

interface Job {
	id: string;
	command: string;
	dir: string;
	cwd: string;
	stdoutLog: string;
	stderrLog: string;
	traceLog: string;
	/** Child environment as spawned: resolves executables and supplies curated values for the record. */
	env: Record<string, string | undefined>;
	/** Which curated environment variables were present for this invocation. */
	envNames: string[];
	/** Set once the spawn placed the trace descriptor in the child's stdio. */
	traceEstablished: boolean;
	/** True when the deadline hit after the shell had already exited. */
	backgroundWriters: boolean;
	toolCallId?: string;
	startedAt: number;
	terminalAt?: number;
	deadlineAt: number;
	deadlineSeconds: number;
	outcome: JobOutcome;
	exitCode?: number;
	timedOut: boolean;
	cancelRequested: boolean;
	aborted: boolean;
	spawnError?: string;
	detached: boolean;
	notified: boolean;
	shelling: SpawnedCommand | null;
	childExited: boolean;
	exitCodeObserved?: number;
	exitSignal?: NodeJS.Signals | null;
	stdoutEof: boolean;
	stderrEof: boolean;
	/** True once both stdio pipes hit EOF (no writers remain). */
	stdioClosed: boolean;
	combined: Buffer[];
	combinedBytes: number;
	combinedOverflow: boolean;
	/** Bytes and newlines observed per stream, for the record's output counts. */
	stdoutObserved: number;
	stderrObserved: number;
	stdoutNewlines: number;
	stderrNewlines: number;
	/** Last byte of the last chunk per stream, for the unterminated-final-line case. */
	stdoutLastByte: number;
	stderrLastByte: number;
	settledPromise: Promise<JobView>;
	settle: (view: JobView) => void;
	handoffTimer?: NodeJS.Timeout;
	deadlineTimer?: NodeJS.Timeout;
	killTimer?: NodeJS.Timeout;
	idleTimer?: NodeJS.Timeout;
}

/** Read the last `maxBytes`/`maxLines` of a log file as a bounded excerpt. */
export function readLogTail(path: string, maxBytes: number, maxLines: number): Excerpt {
	let size: number;
	try {
		size = statSync(path).size;
	}
	catch {
		return { text: "", truncated: false, shownBytes: 0, shownLines: 0 };
	}
	const start = Math.max(0, size - maxBytes);
	const buffer = readRange(path, start, size - start);
	const excerpt = tailExcerpt(buffer, maxBytes, maxLines);
	// The excerpt only sees the tail; a longer file is truncated even when the tail fits.
	return { ...excerpt, truncated: excerpt.truncated || size > maxBytes };
}

/** Read a log slice from a byte cursor, capped at `maxBytes`, with the next cursor. */
export function readLogSlice(path: string, fromByte: number, maxBytes: number): OutputSlice {
	let size: number;
	try {
		size = statSync(path).size;
	}
	catch {
		return { text: "", nextCursor: 0, size: 0, hasMore: false };
	}
	const from = Math.min(Math.max(0, Math.floor(fromByte)), size);
	const remaining = size - from;
	const take = Math.min(remaining, maxBytes);
	const buffer = readRange(path, from, take);
	// Back off to a character boundary so the chunk does not end inside a multi-byte
	// character — while guaranteeing the cursor always advances: a buffer consisting
	// only of an incomplete character is kept as-is (it decodes to replacement text),
	// so polling can never stall on a non-advancing cursor.
	let end = buffer.length;
	let boundary = buffer.length - 1;
	while (boundary >= 0 && (buffer[boundary] & 0xc0) === 0x80)
		boundary -= 1;
	if (boundary >= 0 && buffer[boundary] >= 0xc0) {
		// A leading byte ends the slice: the character starting there is incomplete
		// (its continuation bytes were excluded), unless it is the only thing in the buffer.
		const charLength = buffer[boundary] >= 0xf0 ? 4 : buffer[boundary] >= 0xe0 ? 3 : 2;
		if (boundary + charLength > buffer.length && boundary > 0)
			end = boundary;
	}
	const text = buffer.subarray(0, end).toString("utf8");
	return { text, nextCursor: from + end, size, hasMore: from + end < size };
}

/** Newlines in a chunk, for the record's output line count. */
function countNewlines(chunk: Buffer): number {
	let count = 0;
	for (let index = 0; index < chunk.length; index++) {
		if (chunk[index] === 0x0a)
			count += 1;
	}
	return count;
}

/** Newlines in a byte range of a log, for output the manager never observed (an injected spawn that writes the file itself). */
function countNewlinesInRange(path: string, from: number, to: number): number {
	const length = Math.max(0, to - from);
	if (length === 0)
		return 0;
	let count = 0;
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(Math.min(length, 64 * 1024));
		let offset = from;
		while (offset < to) {
			const bytesRead = readSync(fd, buffer, 0, Math.min(buffer.length, to - offset), offset);
			if (bytesRead <= 0)
				break;
			count += countNewlines(buffer.subarray(0, bytesRead));
			offset += bytesRead;
		}
	}
	catch {
		// An unreadable range contributes nothing.
	}
	finally {
		closeSync(fd);
	}
	return count;
}

/**
 * Lines for one stream: newlines counted while streaming, newlines in a log range the manager
 * never saw, and a final line with no newline. Counting from observed bytes keeps the record
 * honest while the log stream is still flushing.
 */
function streamLines(log: string, streamedBytes: number, streamedNewlines: number, totalBytes: number, lastByte: number): number {
	if (totalBytes === 0)
		return streamedNewlines;
	const gap = countNewlinesInRange(log, streamedBytes, totalBytes);
	// The log is authoritative once it reaches past what was observed; otherwise the last byte
	// seen on the stream decides, because the log may still be catching up.
	const terminated = totalBytes > streamedBytes ? endsWithNewline(log, totalBytes) : lastByte === 0x0a;
	return streamedNewlines + gap + (terminated ? 0 : 1);
}

/** Whether a log's last byte is a newline. An empty log counts as terminated, so it adds no line. */
function endsWithNewline(path: string, size: number): boolean {
	if (size <= 0)
		return true;
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(1);
		return readSync(fd, buffer, 0, 1, size - 1) === 1 && buffer[0] === 0x0a;
	}
	catch {
		return true;
	}
	finally {
		closeSync(fd);
	}
}

export function logSize(path: string): number {
	try {
		return statSync(path).size;
	}
	catch {
		return 0;
	}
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

export class JobManager {
	#options: JobManagerOptions;
	#handoffMs: number;
	#killGraceMs: number;
	#idleGraceMs: number;
	#now: () => number;
	#spawn: SpawnFn;
	#randomId: () => string;
	#jobs = new Map<string, Job>();
	#shuttingDown = false;
	#recordFailed = false;

	constructor(options: JobManagerOptions) {
		this.#options = options;
		this.#handoffMs = options.handoffMs ?? HANDOFF_MS_DEFAULT;
		this.#killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
		this.#idleGraceMs = options.idleGraceMs ?? IDLE_GRACE_MS;
		this.#now = options.now ?? Date.now;
		this.#spawn = options.spawn ?? createDefaultSpawn();
		this.#randomId = options.randomId ?? (() => `j${randomBytes(6).toString("hex")}`);
		mkdirSync(options.jobRoot, { recursive: true });
	}

	/** Spawn a command and wait out the handoff window. */
	async run(params: StartParams): Promise<RunResult> {
		const job = this.#start(params);
		const handoffExpired = new Promise<"handoff">((resolve) => {
			job.handoffTimer = setTimeout(() => {
				job.detached = true;
				// Detached jobs keep logs authoritative; release the inline buffer.
				job.combined = [];
				job.combinedBytes = 0;
				resolve("handoff");
			}, this.#handoffMs);
		});
		const aborted = params.signal
			? new Promise<"abort">((resolve) => {
				const onAbort = () => resolve("abort");
				if (params.signal?.aborted) {
					onAbort();
					return;
				}
				params.signal?.addEventListener("abort", onAbort, { once: true });
				job.settledPromise.then(() => params.signal?.removeEventListener("abort", onAbort));
			})
			: undefined;
		const racers: Promise<"handoff" | "abort">[] = [handoffExpired];
		if (aborted)
			racers.push(aborted);
		const outcome = await Promise.race([job.settledPromise.then(() => "settled" as const), ...racers]);
		if (job.handoffTimer)
			clearTimeout(job.handoffTimer);
		if (outcome === "abort" && job.outcome === "running") {
			// Turn aborted before handoff: mirror the built-in "Command aborted".
			job.aborted = true;
			this.#killGroup(job);
			await this.#awaitSettle(job);
			return { inline: true, aborted: true, view: this.view(job), output: { text: this.#combinedText(job), truncated: job.combinedOverflow } };
		}
		if (job.detached) {
			return { inline: false, view: this.view(job) };
		}
		const view = this.view(job);
		const text = this.#combinedText(job);
		return { inline: true, aborted: false, view, output: { text, truncated: job.combinedOverflow } };
	}

	/** Current state of a job, with byte counts. `undefined` for unknown IDs. */
	status(jobId: string): JobView | undefined {
		const job = this.#jobs.get(jobId);
		return job ? this.view(job) : undefined;
	}

	/** Bounded incremental read from a byte cursor. `undefined` for unknown IDs. */
	output(jobId: string, stream: OutputStream, cursor: number): OutputSlice | undefined {
		const job = this.#jobs.get(jobId);
		if (!job)
			return undefined;
		const path = stream === "stdout" ? job.stdoutLog : job.stderrLog;
		return readLogSlice(path, cursor, OUTPUT_MAX_BYTES);
	}

	/** Wait until terminal or `maxWaitMs`, whichever comes first. Aborts return the current state. */
	async watch(jobId: string, maxWaitMs: number, signal?: AbortSignal): Promise<JobView | undefined> {
		const job = this.#jobs.get(jobId);
		if (!job)
			return undefined;
		if (job.outcome !== "running")
			return this.view(job);
		await Promise.race([
			job.settledPromise,
			new Promise((resolve) => setTimeout(resolve, maxWaitMs)),
			signal
				? new Promise((resolve) => {
					if (signal.aborted) {
						resolve(undefined);
						return;
					}
					signal.addEventListener("abort", () => resolve(undefined), { once: true });
				})
				: new Promise(() => { }),
		]);
		return this.view(job);
	}

	/** SIGTERM the group, SIGKILL after grace. Terminal jobs return their state unchanged. */
	async cancel(jobId: string): Promise<JobView | undefined> {
		const job = this.#jobs.get(jobId);
		if (!job)
			return undefined;
		if (job.outcome !== "running")
			return this.view(job);
		job.cancelRequested = true;
		this.#killGroup(job);
		await this.#awaitSettle(job);
		return this.view(job);
	}

	/** Kill every running group (and any group whose stdio never closed), marking it cancelled. Idempotent; suppresses notices. */
	async shutdownAll(): Promise<void> {
		this.#shuttingDown = true;
		// Kill running groups, plus any group whose stdio never fully closed — a backgrounded
		// descendant may still hold the pipes and would otherwise outlive the session.
		const targets = [...this.#jobs.values()].filter((job) => job.outcome === "running" || !job.stdioClosed);
		for (const job of targets) {
			if (job.outcome === "running")
				job.cancelRequested = true;
			this.#killGroup(job);
		}
		const deadline = this.#now() + this.#killGraceMs + 1000;
		while (this.#now() < deadline) {
			if (targets.every((job) => job.outcome !== "running"))
				break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		for (const job of targets) {
			job.shelling?.dispose();
			if (job.handoffTimer)
				clearTimeout(job.handoffTimer);
			if (job.deadlineTimer)
				clearTimeout(job.deadlineTimer);
			if (job.killTimer)
				clearTimeout(job.killTimer);
			if (job.idleTimer)
				clearTimeout(job.idleTimer);
		}
	}

	view(job: Job): JobView {
		const elapsedEnd = job.terminalAt ?? this.#now();
		return {
			jobId: job.id,
			command: job.command,
			outcome: job.outcome,
			exitCode: job.exitCode,
			timedOut: job.timedOut,
			cancelRequested: job.cancelRequested,
			elapsedMs: elapsedEnd - job.startedAt,
			startedAt: job.startedAt,
			deadlineAt: job.deadlineAt,
			deadlineSeconds: job.deadlineSeconds,
			stdoutBytes: logSize(job.stdoutLog),
			stderrBytes: logSize(job.stderrLog),
			stdoutLog: job.stdoutLog,
			stderrLog: job.stderrLog,
			detached: job.detached,
			error: job.spawnError,
		};
	}

	#start(params: StartParams): Job {
		const id = this.#randomId();
		const dir = `${this.#options.jobRoot}/${id}`;
		mkdirSync(dir, { recursive: true });
		const startedAt = this.#now();
		let resolveSettle: (view: JobView) => void = () => { };
		const settledPromise = new Promise<JobView>((resolve) => {
			resolveSettle = resolve;
		});
		const job: Job = {
			id,
			command: params.command,
			dir,
			cwd: params.cwd,
			stdoutLog: `${dir}/stdout.log`,
			stderrLog: `${dir}/stderr.log`,
			traceLog: `${dir}/trace.log`,
			env: {},
			envNames: [],
			traceEstablished: false,
			backgroundWriters: false,
			toolCallId: params.toolCallId,
			startedAt,
			deadlineAt: startedAt + params.deadlineSeconds * 1000,
			deadlineSeconds: params.deadlineSeconds,
			outcome: "running",
			timedOut: false,
			cancelRequested: false,
			aborted: false,
			detached: false,
			notified: false,
			shelling: null,
			childExited: false,
			stdoutEof: false,
			stderrEof: false,
			stdioClosed: false,
			combined: [],
			combinedBytes: 0,
			combinedOverflow: false,
			stdoutObserved: 0,
			stderrObserved: 0,
			stdoutNewlines: 0,
			stderrNewlines: 0,
			stdoutLastByte: 0,
			stderrLastByte: 0,
			settledPromise,
			settle: resolveSettle,
		};
		this.#jobs.set(id, job);
		// Absolute deadline from start; it does not restart when the call detaches.
		job.deadlineTimer = setTimeout(() => {
			if (job.outcome !== "running")
				return;
			job.timedOut = true;
			// The shell had already exited, so the deadline stopped background writers rather
			// than the command itself. Without this the record would read as a clean success.
			job.backgroundWriters = job.childExited;
			this.#killGroup(job);
		}, Math.max(0, job.deadlineAt - this.#now()));
		const env = typeof this.#options.env === "function" ? this.#options.env() : this.#options.env;
		// Tracing is bash-specific. SHELLOPTS makes bash children inherit tracing and
		// BASH_XTRACEFD points their trace at the descriptor the spawn opens; a non-bash
		// shell ignores both, and the record says so instead of guessing.
		const tracing = isBashShell(this.#options.shell);
		const childEnv = tracing
			? { ...env, SHELLOPTS: "xtrace", BASH_XTRACEFD: String(TRACE_STDIO_SLOT) }
			: env;
		job.env = childEnv;
		job.envNames = CURATED_ENV_NAMES.filter((name) => childEnv[name] !== undefined);
		try {
			const shelling = this.#spawn({
				shell: this.#options.shell,
				args: this.#options.shellArgs,
				command: params.command,
				cwd: params.cwd,
				env: childEnv,
				stdoutLog: job.stdoutLog,
				stderrLog: job.stderrLog,
				...(tracing ? { traceLog: job.traceLog, traceSlot: TRACE_STDIO_SLOT } : {}),
			});
			job.shelling = shelling;
			job.traceEstablished = shelling.traceEstablished === true;
			this.#wire(job, shelling);
		}
		catch (error) {
			job.spawnError = error instanceof Error ? error.message : String(error);
			this.#settle(job);
		}
		return job;
	}

	#wire(job: Job, shelling: SpawnedCommand): void {
		const onData = (chunk: Buffer) => {
			// Output still arriving after the shell exited means a backgrounded descendant holds
			// the pipes; extend the idle grace so its tail is still read (built-in convention).
			if (job.childExited)
				this.#armIdleTimer(job);
			if (job.detached || job.outcome !== "running")
				return;
			if (job.combinedBytes >= INLINE_COMBINED_MAX_BYTES) {
				job.combinedOverflow = true;
				return;
			}
			job.combined.push(chunk);
			job.combinedBytes += chunk.length;
		};
		// The record counts output lines from the bytes the manager observes, so a detached
		// job is counted without ever buffering it.
		const countInto = (stream: OutputStream) => (chunk: Buffer) => {
			const last = chunk[chunk.length - 1] ?? 0;
			if (stream === "stdout") {
				job.stdoutObserved += chunk.length;
				job.stdoutNewlines += countNewlines(chunk);
				job.stdoutLastByte = last;
			}
			else {
				job.stderrObserved += chunk.length;
				job.stderrNewlines += countNewlines(chunk);
				job.stderrLastByte = last;
			}
			onData(chunk);
		};
		shelling.stdout?.on("data", countInto("stdout"));
		shelling.stderr?.on("data", countInto("stderr"));
		const markEof = (stream: Readable | null) => {
			if (!stream) {
				return;
			}
			const finish = () => {
				if (stream === shelling.stdout)
					job.stdoutEof = true;
				else
					job.stderrEof = true;
				if (job.stdoutEof && job.stderrEof)
					job.stdioClosed = true;
				this.#maybeSettle(job);
			};
			stream.once("end", finish);
			stream.once("error", finish);
		};
		markEof(shelling.stdout);
		markEof(shelling.stderr);
		if (!shelling.stdout)
			job.stdoutEof = true;
		if (!shelling.stderr)
			job.stderrEof = true;
		shelling.onExit((code, signal) => {
			job.childExited = true;
			job.exitCodeObserved = code;
			job.exitSignal = signal;
			this.#maybeSettle(job);
		});
		shelling.onError((error) => {
			if (job.outcome !== "running")
				return;
			job.spawnError = `Failed to start the command: ${error.message}`;
			job.childExited = true;
			job.stdoutEof = true;
			job.stderrEof = true;
			this.#maybeSettle(job);
		});
	}

	#maybeSettle(job: Job): void {
		if (job.outcome !== "running")
			return;
		if (!job.childExited)
			return;
		if (job.stdoutEof && job.stderrEof) {
			this.#settle(job);
			return;
		}
		// The shell exited but stdio has not fully closed — a backgrounded child may hold the
		// pipes. Arm an idle grace so a quiet inherited handle still releases us, instead of
		// waiting for an EOF that may never come (or the deadline killing the group).
		this.#armIdleTimer(job);
	}

	/** Arm (or re-arm) the post-exit idle grace timer that settles a job whose stdio never EOFs. */
	#armIdleTimer(job: Job): void {
		if (job.outcome !== "running" || !job.childExited)
			return;
		if (job.idleTimer)
			clearTimeout(job.idleTimer);
		job.idleTimer = setTimeout(() => {
			job.idleTimer = undefined;
			if (job.outcome !== "running" || !job.childExited)
				return;
			this.#settle(job);
		}, this.#idleGraceMs);
	}

	#settle(job: Job): void {
		if (job.outcome !== "running")
			return;
		if (job.handoffTimer)
			clearTimeout(job.handoffTimer);
		if (job.deadlineTimer)
			clearTimeout(job.deadlineTimer);
		if (job.killTimer)
			clearTimeout(job.killTimer);
		if (job.idleTimer)
			clearTimeout(job.idleTimer);
		job.terminalAt = this.#now();
		if (job.spawnError) {
			job.outcome = "cancelled";
			job.exitCode = undefined;
		}
		else {
			const code = job.exitCodeObserved;
			job.exitCode = code ?? (job.exitSignal ? 128 + (signalNumber(job.exitSignal) ?? 0) : undefined);
			job.outcome = job.timedOut ? "timed_out" : job.cancelRequested || job.aborted ? "cancelled" : "completed";
		}
		const view = this.view(job);
		// One record per invocation, written from the JavaScript side after exit, so a killed
		// process group cannot leave it unwritten.
		this.#record(job, view);
		// One notice per job, on natural terminal transitions of detached jobs only
		// (completion or deadline). Inline results and cancellations deliver themselves.
		if (!this.#shuttingDown && !job.notified && job.detached &&
			(view.outcome === "completed" || view.outcome === "timed_out")) {
			job.notified = true;
			try {
				this.#options.onNaturalTerminal?.(view);
			}
			catch {
				// A broken notice must not corrupt job state.
			}
		}
		job.settle(view);
	}

	/**
	 * Build and hand out one finalized record. The sink is injected, so this module stays
	 * Pi-free; a failing sink is reported once and never touches the command result.
	 */
	#record(job: Job, view: JobView): void {
		const sink = this.#options.recordSink;
		if (!sink)
			return;
		try {
			sink(buildInvocationRecord({
				id: this.#options.recordId ? this.#options.recordId() : `rec_${randomBytes(4).toString("hex")}`,
				toolCallId: job.toolCallId ?? null,
				jobId: job.detached ? job.id : null,
				// Recorded as authored, except where a curated value was typed literally: the spec
				// substitutes those in recorded text, and the trace still shows what expanded.
				command: substituteCuratedValues(job.command, job.env),
				cwd: job.cwd,
				startedAt: job.startedAt,
				durationMs: (job.terminalAt ?? this.#now()) - job.startedAt,
				// A settled job is never running; the fallback keeps the types honest.
				outcome: view.outcome === "running" ? "completed" : view.outcome as RecordOutcome,
				exitCode: view.exitCode,
				error: view.error === undefined ? undefined : substituteCuratedValues(view.error, job.env),
				backgroundWriters: job.backgroundWriters,
				envNames: job.envNames,
				output: this.#outputStats(job),
				observation: observe({
					shell: this.#options.shell,
					traceEstablished: job.traceEstablished,
					traceLog: job.traceLog,
					cwd: job.cwd,
					env: job.env,
					// Only a tracing shell resolves executables; probing names for another shell is wasted work.
					builtinNames: isBashShell(this.#options.shell) ? this.#builtinNames(job.env, job.cwd) : undefined,
				}),
			}));
		}
		catch (error) {
			if (this.#recordFailed)
				return;
			this.#recordFailed = true;
			try {
				this.#options.onRecordError?.(error);
			}
			catch {
				// Nothing else can be done about a failing reporter.
			}
		}
	}

	/**
	 * Names the shell runs itself, probed once per shell per process. Builtins shadow files on
	 * PATH, so a word the shell runs internally must never be recorded as an executable that ran.
	 */
	#builtinNames(env: Record<string, string | undefined>, cwd: string): ReadonlySet<string> {
		const key = `${this.#options.shell}\u0000${this.#options.shellArgs.join("\u0000")}`;
		const cached = builtinNamesByShell.get(key);
		if (cached)
			return cached;
		const names = new Set<string>();
		try {
			const probeEnv = { ...env };
			// Tracing variables would make the probe trace itself into nowhere.
			delete probeEnv.SHELLOPTS;
			delete probeEnv.BASH_XTRACEFD;
			const result = spawnSync(this.#options.shell, [...this.#options.shellArgs, "compgen -b -k"], {
				encoding: "utf8",
				cwd,
				env: probeEnv,
				timeout: 2000,
			});
			if (result.status === 0 && typeof result.stdout === "string") {
				for (const line of result.stdout.split("\n")) {
					const name = line.trim();
					if (name !== "")
						names.add(name);
				}
			}
		}
		catch {
			// A shell that cannot answer contributes nothing; resolution stays conservative.
		}
		builtinNamesByShell.set(key, names);
		return names;
	}

	/** Output volume for the record: bytes and lines of both logs, and whether the model-facing cap bit. */
	#outputStats(job: Job): InvocationRecordOutput {
		// The manager's counters are authoritative; a log can lag behind them because the log
		// stream writes asynchronously, so only a log ahead of the observed bytes adds bytes.
		const stdoutBytes = Math.max(job.stdoutObserved, logSize(job.stdoutLog));
		const stderrBytes = Math.max(job.stderrObserved, logSize(job.stderrLog));
		const lines = streamLines(job.stdoutLog, job.stdoutObserved, job.stdoutNewlines, stdoutBytes, job.stdoutLastByte)
			+ streamLines(job.stderrLog, job.stderrObserved, job.stderrNewlines, stderrBytes, job.stderrLastByte);
		const truncated = stdoutBytes + stderrBytes > OUTPUT_MAX_BYTES || lines > OUTPUT_MAX_LINES;
		return {
			bytes: stdoutBytes + stderrBytes,
			lines,
			truncated,
			// The model-facing excerpt is the tail of the two streams combined, so neither log
			// alone holds the whole output: name the directory that holds both.
			fullOutputPath: truncated ? job.dir : null,
		};
	}

	async #awaitSettle(job: Job): Promise<void> {
		await Promise.race([
			job.settledPromise,
			new Promise((resolve) => setTimeout(resolve, this.#killGraceMs + 1000)),
		]);
	}

	#killGroup(job: Job): void {
		if (!job.shelling)
			return;
		job.shelling.kill("SIGTERM");
		if (!job.killTimer) {
			job.killTimer = setTimeout(() => {
				job.killTimer = undefined;
				if (job.outcome === "running")
					job.shelling?.kill("SIGKILL");
			}, this.#killGraceMs);
		}
	}

	#combinedText(job: Job): string {
		if (job.combinedOverflow) {
			const buffer = Buffer.concat(job.combined);
			const excerpt = tailExcerpt(buffer, OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES);
			return excerpt.text;
		}
		return Buffer.concat(job.combined).toString("utf8");
	}
}

/** One-line summary used by completion notices and terminal job results. */
export function summarizeView(view: JobView): string {
	const parts: string[] = [`job ${view.jobId}: ${view.outcome}`];
	if (view.exitCode !== undefined)
		parts.push(`exit code ${view.exitCode}`);
	parts.push(`elapsed ${formatDuration(view.elapsedMs)}`);
	if (view.timedOut)
		parts.push(`deadline ${view.deadlineSeconds}s from start`);
	if (view.error)
		parts.push(view.error);
	return parts.join(", ");
}