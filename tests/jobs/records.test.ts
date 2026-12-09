/**
 * Deterministic tests for invocation records: every bash invocation produces one
 * structured record, persisted independently of the model-facing result.
 *
 * Real bash, short real clocks, injectable spawn/record sink: no Pi imports, so these
 * run under `node --test` directly.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { JobManager, type JobView, type SpawnFn } from "../../extensions/bash-only/jobs.ts";
import {
	CURATED_ENV_NAMES,
	RECORD_SCHEMA,
	TRACE_MAX_BYTES,
	applyTraceCap,
	buildInvocationRecord,
	compactRecordLine,
	detailRecordLines,
	detectUntracedScript,
	isBashShell,
	resolveExecutable,
	substituteCuratedValues,
	traceCommands,
	type InvocationRecord,
} from "../../extensions/bash-only/records.ts";
import { OUTPUT_MAX_LINES } from "../../extensions/bash-only/shapes.ts";

// Resolved via PATH (NixOS has no /bin/bash); the extension itself uses Pi's getShellConfig().
const SHELL = "bash";

interface RecorderOverrides {
	handoffMs?: number;
	idleGraceMs?: number;
	shell?: string;
	env?: Record<string, string | undefined>;
	spawn?: SpawnFn;
	recordSink?: (record: InvocationRecord) => void;
}

function makeRecorder(overrides: RecorderOverrides = {}) {
	const jobRoot = mkdtempSync(join(tmpdir(), "zstack-records-test-"));
	const records: InvocationRecord[] = [];
	const recordErrors: unknown[] = [];
	const manager = new JobManager({
		jobRoot,
		shell: overrides.shell ?? SHELL,
		shellArgs: ["-c"],
		env: overrides.env ?? { PATH: process.env.PATH },
		handoffMs: overrides.handoffMs ?? 50,
		killGraceMs: 100,
		idleGraceMs: overrides.idleGraceMs ?? 60,
		recordId: () => `rec_${records.length + 1}`,
		recordSink: "recordSink" in overrides ? overrides.recordSink : ((record) => { records.push(record); }),
		onRecordError: (error) => { recordErrors.push(error); },
		...(overrides.spawn ? { spawn: overrides.spawn } : {}),
	});
	return { manager, records, recordErrors, jobRoot };
}

/** A scratch directory with an executable bash script and a non-bash script. */
function makeScripts() {
	const dir = mkdtempSync(join(tmpdir(), "zstack-records-scripts-"));
	writeFileSync(join(dir, "inner.sh"), 'inner=1\necho "inner $inner"\n');
	chmodSync(join(dir, "inner.sh"), 0o755);
	writeFileSync(join(dir, "inner.py"), '#!/usr/bin/env python3\nprint("py")\n');
	chmodSync(join(dir, "inner.py"), 0o755);
	return dir;
}

test("every invocation produces one record carrying the command, cwd, and outcome", async () => {
	const { manager, records } = makeRecorder();
	const result = await manager.run({ command: "echo hello", cwd: tmpdir(), deadlineSeconds: 5, toolCallId: "call_1" });
	assert.equal(records.length, 1, "exactly one record per invocation");
	const record = records[0];
	assert.equal(record.schema, RECORD_SCHEMA);
	assert.equal(record.id, "rec_1");
	assert.equal(record.toolCallId, "call_1", "the record links to the tool result");
	assert.equal(record.command, "echo hello");
	assert.equal(record.cwd, tmpdir());
	assert.equal(record.outcome, "completed");
	assert.equal(record.exitCode, 0);
	assert.equal(record.error, null);
	assert.equal(record.backgroundWriters, false);
	assert.equal(record.jobId, null, "an inline invocation has no job id");
	assert.equal(record.observation.status, "complete");
	assert.equal(record.observation.reason, null);
	assert.match(record.trace, /\+ echo hello/);
	assert.ok(Number.isNaN(Date.parse(record.startedAt)) === false, "startedAt is an ISO timestamp");
	assert.ok(record.durationMs >= 0);
	assert.equal(record.wallTimeSeconds, Math.round(record.durationMs / 100) / 10);
	// The record is provenance beside the result, never in it.
	assert.match(result.output.text, /hello/);
	assert.ok(!result.output.text.includes("+"), "the trace is not part of the model-facing output");
	assert.equal(readFileSync(result.view.stdoutLog, "utf8").includes("+"), false, "stdout stays clean");
	assert.equal(readFileSync(result.view.stderrLog, "utf8"), "", "tracing never writes to stderr");
	await manager.shutdownAll();
});

test("the trace follows nested bash scripts but not another interpreter", async () => {
	const { manager, records } = makeRecorder({ handoffMs: 3000 });
	const dir = makeScripts();
	const nested = await manager.run({ command: "./inner.sh", cwd: dir, deadlineSeconds: 10 });
	const nestedRecord = records[0];
	assert.match(nestedRecord.trace, /\+ \.\/inner\.sh/);
	assert.match(nestedRecord.trace, /\+\+ echo 'inner 1'/, "bash children are traced too");
	assert.equal(nestedRecord.observation.status, "complete");
	assert.ok(nestedRecord.executables.includes(join(dir, "inner.sh")), "the script path is resolved");

	const untraced = await manager.run({ command: "./inner.py", cwd: dir, deadlineSeconds: 10 });
	const partial = records[1];
	assert.equal(partial.observation.status, "partial", "another interpreter's internals are not observed");
	assert.match(partial.observation.reason ?? "", /inner\.py ran under python3/);
	assert.equal(untraced.view.exitCode === null || typeof untraced.view.exitCode === "number", true);
	await manager.shutdownAll();
	rmSync(dir, { recursive: true, force: true });
});

test("curated environment values are never recorded, only their names", async () => {
	const dir = makeScripts();
	const { manager, records } = makeRecorder({
		handoffMs: 3000,
		env: { PATH: process.env.PATH, PI_SESSION_FILE: "/tmp/secret/session.jsonl", PI_MODEL: "secret-model" },
	});
	await manager.run({ command: `echo "$PI_SESSION_FILE"; echo "$PI_MODEL"; ls -d .`, cwd: dir, deadlineSeconds: 10 });
	const record = records[0];
	const serialized = JSON.stringify(record);
	assert.ok(!serialized.includes("/tmp/secret/session.jsonl"), "the value is not recorded");
	assert.ok(!serialized.includes("secret-model"), "the value is not recorded");
	assert.ok(record.envNames.includes("PI_SESSION_FILE"));
	assert.ok(record.envNames.includes("PI_MODEL"));
	assert.equal(record.envNames.includes("PI_PROVIDER"), false, "absent names are not recorded");
	assert.match(record.trace, /\[redacted:PI_SESSION_FILE\]/);
	await manager.shutdownAll();
	rmSync(dir, { recursive: true, force: true });
});

test("a deadline that hit background writers is not recorded as a clean success", async () => {
	// The shell exits at once, but a backgrounded writer keeps producing output, so EOF never
	// fires and the deadline stops the group. Without the flag the record would read as a
	// completed command with exit code 0.
	const { manager, records } = makeRecorder({ handoffMs: 3000, idleGraceMs: 60 });
	try {
		const result = await manager.run({ command: "echo started; (while :; do echo tick; sleep 0.05; done) &", cwd: tmpdir(), deadlineSeconds: 1 });
		assert.equal(result.view.outcome, "timed_out");
		const record = records[0];
		assert.equal(record.outcome, "timed_out");
		assert.equal(record.backgroundWriters, true, "the shell exited; the deadline stopped the writers");
		assert.equal(record.exitCode, 0, "the shell's own exit code is reported, not a death signal");
		assert.match(record.trace, /\+ echo started/);
	}
	finally {
		await manager.shutdownAll();
	}
});

test("a cancelled detached job records its job id and cancellation", async () => {
	const { manager, records } = makeRecorder({ handoffMs: 50 });
	const detached = await manager.run({ command: "sleep 30", cwd: tmpdir(), deadlineSeconds: 60, toolCallId: "call_2" });
	assert.equal(detached.inline, false);
	await manager.cancel(detached.view.jobId);
	const record = records[0];
	assert.equal(record.jobId, detached.view.jobId, "a detached invocation names its job");
	assert.equal(record.toolCallId, "call_2");
	assert.equal(record.outcome, "cancelled");
	await manager.shutdownAll();
});

test("a spawn failure records the diagnostic with no exit code", async () => {
	const failing: SpawnFn = () => { throw new Error("shell could not start"); };
	const { manager, records } = makeRecorder({ spawn: failing });
	const result = await manager.run({ command: "echo hello", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(records.length, 1, "a failed invocation still produces a record");
	assert.equal(records[0].exitCode, null);
	assert.equal(records[0].error, "shell could not start");
	assert.equal(result.view.error, "shell could not start");
	await manager.shutdownAll();
});

test("the default spawn releases the trace descriptor when the shell cannot start", async () => {
	// Node validates arguments synchronously, so this exercises the real spawn path rather than
	// an injected fake: the diagnostic must survive, and no descriptor may be left open.
	const procDir = "/proc/self/fd";
	const before = existsSync(procDir) ? readdirSync(procDir).length : null;
	const { manager, records } = makeRecorder({ shell: "" });
	const result = await manager.run({ command: "echo hello", cwd: tmpdir(), deadlineSeconds: 5 });
	// Node rejects an empty program name synchronously, so the catch above is what runs.
	assert.match(result.view.error ?? "", /cannot be empty/, "the spawn diagnostic survives");
	assert.equal(records.length, 1, "a spawn failure still produces a record");
	assert.equal(records[0].error, result.view.error, "the record carries the diagnostic, not a release failure");
	assert.equal(records[0].exitCode, null);
	if (before !== null)
		assert.ok(readdirSync(procDir).length <= before, "the trace descriptor was released");
	await manager.shutdownAll();
});

test("a spawn without a trace descriptor reports unavailable, not complete", async () => {
	// A spawn that placed no descriptor: nothing was observed, and the record must not imply otherwise.
	const fake: SpawnFn = () => {
		const { Writable } = require("node:stream");
		const child = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
		return {
			pid: undefined,
			stdout: null,
			stderr: null,
			kill() {},
			onExit(handler: (code: number | null, signal: string | null) => void) { queueMicrotask(() => handler(0, null)); },
			onError() {},
			dispose() {},
		} as unknown as ReturnType<SpawnFn>;
	};
	const { manager, records } = makeRecorder({ spawn: fake });
	await manager.run({ command: "echo hello", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(records[0].observation.status, "unavailable");
	assert.match(records[0].observation.reason ?? "", /descriptor/);
	await manager.shutdownAll();
});

test("a non-bash shell reports observation unavailable instead of guessing", async () => {
	const { manager, records } = makeRecorder({ shell: "sh", handoffMs: 3000 });
	await manager.run({ command: "echo hello", cwd: tmpdir(), deadlineSeconds: 5 });
	const record = records[0];
	assert.equal(record.observation.status, "unavailable");
	assert.match(record.observation.reason ?? "", /non-bash shell/);
	assert.equal(record.trace, "");
	await manager.shutdownAll();
});

test("an interpreter invoked on a script is unobserved, and a plain program is not", () => {
	// A scratch PATH with an executable named `python3` (no shebang, so only the name identifies it)
	// and a script for it to read. Nothing is executed: detection reads names and files.
	const dir = mkdtempSync(join(tmpdir(), "zstack-records-interp-"));
	writeFileSync(join(dir, "python3"), "");
	chmodSync(join(dir, "python3"), 0o755);
	writeFileSync(join(dir, "script.py"), "print(1)\n");
	writeFileSync(join(dir, "tool"), "");
	chmodSync(join(dir, "tool"), 0o755);
	const pathEnv = `${dir}:${process.env.PATH ?? ""}`;

	assert.match(detectUntracedScript("+ python3 script.py\n", dir, pathEnv)?.script ?? "", /script\.py$/);
	assert.equal(detectUntracedScript("+ python3 script.py\n", dir, pathEnv)?.interpreter, "python3");
	// `env` indirection, decided on the invoked word: on NixOS /usr/bin/env resolves to coreutils.
	assert.equal(detectUntracedScript("+ env python3 script.py\n", dir, pathEnv)?.interpreter, "python3");
	// An interpreter with no script argument still runs code bash cannot trace.
	assert.equal(detectUntracedScript("+ python3 -c print(1)\n", dir, pathEnv)?.script, null);
	// A program that is not an interpreter is observed: its own internals are not what the trace claims.
	assert.equal(detectUntracedScript("+ tool script.py\n", dir, pathEnv), null);
	// A versioned name still identifies the interpreter: python3.14 is python.
	writeFileSync(join(dir, "python3.14"), "");
	chmodSync(join(dir, "python3.14"), 0o755);
	assert.match(detectUntracedScript("+ python3.14 script.py\n", dir, pathEnv)?.script ?? "", /script\.py$/);
	rmSync(dir, { recursive: true, force: true });
});

test("the trace is capped after redaction, not before it", async () => {
	// Each curated value is shorter than its marker, so redaction grows the text past the cap that
	// was applied to the raw tail. The record must still respect the cap.
	const { manager, records } = makeRecorder({
		handoffMs: 3000,
		env: { PATH: process.env.PATH, PI_MODEL: "abcdefgh" },
	});
	await manager.run({ command: "for i in $(seq 1 600); do echo \"$PI_MODEL\"; done", cwd: tmpdir(), deadlineSeconds: 30 });
	const record = records[0];
	assert.ok(Buffer.byteLength(record.trace) <= TRACE_MAX_BYTES, "the cap holds after substitution");
	assert.equal(record.traceTruncated, true);
	assert.ok(!record.trace.includes("abcdefgh"), "the substituted value stays out");
	await manager.shutdownAll();
});

test("the cap drops whole lines first and never splits a character", () => {
	const capped = applyTraceCap("+ a\n".repeat(2000), 64);
	assert.ok(Buffer.byteLength(capped.text) <= 64);
	assert.equal(capped.truncated, true);
	assert.equal(capped.text.startsWith("+ a"), true, "whole lines are kept");
	// One line longer than the cap falls back to a byte tail on a character boundary.
	const oneLine = applyTraceCap(`+ ${"é".repeat(100)}`, 32);
	assert.ok(Buffer.byteLength(oneLine.text) <= 32);
	assert.equal(oneLine.truncated, true);
	assert.equal(applyTraceCap("+ a\n", 64).truncated, false, "text under the cap is untouched");
});

test("a command bash does not trace is a complete observation, not a missing one", async () => {
	// The descriptor worked and bash traced nothing (a comment is not a command). Claiming
	// `unavailable` here would say tracing failed when it did not.
	const { manager, records } = makeRecorder({ handoffMs: 3000 });
	await manager.run({ command: "# nothing to run", cwd: tmpdir(), deadlineSeconds: 5 });
	const record = records[0];
	assert.equal(record.observation.status, "complete");
	assert.equal(record.observation.reason, null);
	assert.equal(record.trace, "");
	await manager.shutdownAll();
});

test("the trace is capped and the record says when the cap bit", async () => {
	const { manager, records } = makeRecorder({ handoffMs: 3000 });
	await manager.run({ command: "for i in $(seq 1 4000); do echo $i; done", cwd: tmpdir(), deadlineSeconds: 20 });
	const record = records[0];
	assert.equal(record.traceTruncated, true);
	assert.ok(Buffer.byteLength(record.trace) <= TRACE_MAX_BYTES, "the record carries the tail of the trace");
	await manager.shutdownAll();
});

test("a curated value typed literally is not persisted in the record", async () => {
	const secret = "session-file-secret-value";
	const env = { PATH: process.env.PATH, PI_SESSION_FILE: secret, PI_MODEL: "secret-model" };
	const { manager, records } = makeRecorder({ env });
	await manager.run({ command: `cat ${secret} && echo $PI_MODEL`, cwd: tmpdir(), deadlineSeconds: 5 });
	const serialized = JSON.stringify(records[0]);
	assert.equal(serialized.includes(secret), false, "a literal curated value appears nowhere in the record");
	assert.equal(serialized.includes("secret-model"), false);
	assert.match(records[0].command, /\[redacted:PI_SESSION_FILE\]/, "the command stays readable but redacted");
	// The model-facing result is untouched: only the record is redacted.
	assert.ok(records[0].trace.includes(secret) === false);
	await manager.shutdownAll();
});

test("records do not change what the command returns", async () => {
	const command = "printf 'deterministic\n'";
	const withRecords = makeRecorder({ handoffMs: 3000 });
	const without = makeRecorder({ handoffMs: 3000, recordSink: undefined });
	const a = await withRecords.manager.run({ command, cwd: tmpdir(), deadlineSeconds: 5, toolCallId: "call_a" });
	const b = await without.manager.run({ command, cwd: tmpdir(), deadlineSeconds: 5, toolCallId: "call_b" });
	// The job id is unique per invocation by design; everything the model reads must match.
	const shape = (view: JobView) => ({ outcome: view.outcome, exitCode: view.exitCode, error: view.error });
	assert.deepEqual(shape(a.view), shape(b.view), "the model-facing view is identical with and without records");
	assert.deepEqual(a.output, b.output, "and so is the output the model sees");
	assert.equal(withRecords.records.length, 1, "and the record was still produced");
	await withRecords.manager.shutdownAll();
	await without.manager.shutdownAll();
});

test("a job killed at session shutdown still has a record", async () => {
	const { manager, records } = makeRecorder({ handoffMs: 3000 });
	const detached = await manager.run({ command: "sleep 30", cwd: tmpdir(), deadlineSeconds: 60 });
	assert.equal(detached.inline, false, "a long command hands off to a job");
	await manager.shutdownAll();
	assert.equal(records.length, 1, "a killed invocation is recorded, never omitted");
	assert.equal(records[0].outcome, "cancelled");
	assert.equal(records[0].jobId, detached.view.jobId);
});

test("stderr counts toward output volume, and an unterminated final line is one line", async () => {
	const { manager, records } = makeRecorder({ handoffMs: 3000 });
	await manager.run({ command: "printf 'a\nb\n'; printf 'err' 1>&2", cwd: tmpdir(), deadlineSeconds: 5 });
	const output = records[0].output;
	// Two terminated stdout lines plus the unterminated stderr line: stderr contributes.
	assert.equal(output.lines, 3, "stderr contributes, and the unterminated final line counts");
	assert.equal(output.bytes, 7, "'a\nb\n' (4) plus 'err' (3)");
	assert.equal(output.truncated, false);
	await manager.shutdownAll();
});

test("output volume is recorded and the model-facing cap is named", async () => {
	const { manager, records } = makeRecorder({ handoffMs: 3000 });
	const result = await manager.run({ command: "seq 1 2500", cwd: tmpdir(), deadlineSeconds: 20 });
	const record = records[0];
	assert.equal(record.output.lines, 2500);
	assert.equal(record.output.truncated, true, "more lines than the model-facing cap");
	// The model-facing excerpt is the tail of both streams, so the record names the directory
	// holding both logs rather than one stream that may hold none of the capped output.
	assert.equal(record.output.fullOutputPath, dirname(result.view.stdoutLog), "the complete output stays in the job logs");
	assert.ok(record.output.bytes > 0);
	await manager.shutdownAll();
});

test("inline output above the combined cap does not break the result", async () => {
	// The 1MB inline guard routes to the tail excerpt, which needs the line cap. Without it the
	// invocation would throw instead of returning a result.
	const { manager, records } = makeRecorder({ handoffMs: 3000 });
	const result = await manager.run({ command: "for i in $(seq 1 200000); do echo $i; done", cwd: tmpdir(), deadlineSeconds: 30 });
	assert.equal(result.inline, true);
	assert.equal(result.output.truncated, true);
	assert.ok(records[0].output.truncated);
	await manager.shutdownAll();
});

test("a failing record sink is reported once and never touches the command", async () => {
	const boom = () => { throw new Error("session closed"); };
	const { manager, recordErrors } = makeRecorder({ recordSink: boom });
	const first = await manager.run({ command: "echo one", cwd: tmpdir(), deadlineSeconds: 5 });
	const second = await manager.run({ command: "echo two", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(first.view.exitCode, 0, "the command result is unaffected");
	assert.equal(second.view.exitCode, 0);
	assert.equal(recordErrors.length, 1, "reported once per session, not per invocation");
	await manager.shutdownAll();
});

test("record assembly is pure: facts in, one record out", () => {
	const record = buildInvocationRecord({
		id: "rec_x",
		toolCallId: null,
		jobId: "j1",
		command: "echo hi",
		cwd: "/tmp",
		startedAt: 1700000000000,
		durationMs: 1250,
		outcome: "completed",
		exitCode: 0,
		error: undefined,
		backgroundWriters: false,
		envNames: ["PI_MODEL"],
		output: { bytes: 3, lines: 1, truncated: false, fullOutputPath: null },
		observation: { status: "complete", reason: null, trace: "+ echo hi\n", traceTruncated: false, executables: [] },
	});
	assert.equal(record.wallTimeSeconds, 1.3, "rounded to tenths like the built-in");
	assert.equal(record.startedAt, new Date(1700000000000).toISOString());
	assert.equal(record.exitCode, 0);
	assert.equal(record.error, null, "an absent diagnostic is null in the record");
});

test("the transcript rendering shows the outcome and caps the expanded trace", () => {
	const base = buildInvocationRecord({
		id: "rec_1", toolCallId: null, jobId: null, command: "echo hi", cwd: tmpdir(),
		startedAt: 1700000000000, durationMs: 100, outcome: "completed", exitCode: 0,
		error: undefined, backgroundWriters: false, envNames: [],
		output: { bytes: 3, lines: 1, truncated: false, fullOutputPath: null },
		observation: { status: "complete", reason: null, trace: "", traceTruncated: false, executables: [] },
	});
	const line = compactRecordLine(base);
	assert.equal(line.marker, "$");
	assert.equal(line.text, "echo hi completed exit 0 · observed complete");
	// A deadline that hit background writers is not a clean success, and a spawn failure has no exit code.
	assert.match(compactRecordLine({ ...base, outcome: "timed_out", backgroundWriters: true }).text, /timed out after exit/);
	assert.equal(compactRecordLine({ ...base, exitCode: null }).text.includes("exit"), false);
	const long = compactRecordLine({ ...base, command: "x".repeat(200) }).text;
	assert.ok(long.includes(`${"x".repeat(117)}...`), "a long command is shortened to one line");
	assert.ok(long.length < 160, "the compact line stays short");

	const detail = detailRecordLines({ ...base, executables: ["/bin/ls"], trace: "+ a\n+ b\n" }, 20);
	assert.equal(detail[0], "executables: /bin/ls");
	assert.equal(detail[1], "+ a\n+ b");
	assert.equal(detailRecordLines({ ...base, trace: "+ a\n+ b\n+ c\n" }, 2)[1], "+ a\n+ b", "the expanded trace is capped");
	assert.equal(detailRecordLines(base, 20).length, 1, "an empty trace adds no detail line");
});

test("trace helpers read commands, not assignments or builtins", () => {
	assert.deepEqual(traceCommands("+ DIR=/tmp\n+ echo hi\n++ nested\n"), ["echo", "nested"]);
	assert.equal(resolveExecutable("definitely-not-a-command", tmpdir(), process.env.PATH), null);
	assert.equal(isBashShell("/run/current-system/sw/bin/bash"), true);
	assert.equal(isBashShell("sh"), false);
	const env = { PI_MODEL: "secret-model", PI_SESSION_ID: "secret-model-2" };
	// Longest value first: a shorter curated value cannot cut inside a longer one.
	assert.equal(substituteCuratedValues("model secret-model-2", env), "model [redacted:PI_SESSION_ID]");
	assert.ok(CURATED_ENV_NAMES.includes("PI_SESSION_FILE"));
});
