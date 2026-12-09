/**
 * Tests for invocation records: every bash invocation produces one fixed-size record that
 * points at the job's trace file, persisted independently of the model-facing result.
 *
 * Real bash, short real clocks, injectable spawn/record sink: no Pi imports, so these run
 * under `node --test` directly. The real-bash group is skipped when bash is missing or older
 * than 4.1, because tracing is not safe there.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { detectTraceSupport, JobManager, type SpawnFn, type SpawnRequest, type SpawnedCommand } from "../../extensions/bash-only/jobs.ts";
import { RECORD_SCHEMA, compactRecordLine, detailRecordLines, isBashShell, readTraceExcerpt, type InvocationRecord } from "../../extensions/bash-only/records.ts";
import { TRACE_STDIO_SLOT } from "../../extensions/bash-only/shapes.ts";

const SHELL = "bash";

interface RecorderOverrides {
	handoffMs?: number;
	idleGraceMs?: number;
	shell?: string;
	env?: Record<string, string | undefined>;
	tracing?: { supported: boolean; reason: string | null };
	spawn?: SpawnFn;
	recordSink?: ((record: InvocationRecord) => void) | undefined;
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
		recordId: () => `rec_1`,
		recordSink: "recordSink" in overrides ? overrides.recordSink : (record => { records.push(record); }),
		onRecordError: (error) => { recordErrors.push(error); },
		...(overrides.tracing === undefined ? {} : { tracing: overrides.tracing }),
		...(overrides.spawn ? { spawn: overrides.spawn } : {}),
	});
	return { manager, records, recordErrors, jobRoot };
}

/** Tracing on, for the tests that need real tracing. */
const TRACING_ON = { supported: true, reason: null };

interface FakeOptions {
	code?: number | null;
	signal?: NodeJS.Signals | null;
	/** Never exits on its own; exits when killed. */
	waits?: boolean;
	/** Stdio that never reaches EOF until the group is killed, so only the deadline settles it. */
	holdStdio?: boolean;
	error?: Error;
	traceEstablished?: boolean;
}

/** A spawn that records what it was asked to run, so args and env can be asserted. */
function makeSpawn(captured: SpawnRequest[], options: FakeOptions = {}): SpawnFn {
	return (request: SpawnRequest): SpawnedCommand => {
		captured.push(request);
		const stdout = options.holdStdio ? new Readable({ read() { } }) : Readable.from([]);
		const stderr = options.holdStdio ? new Readable({ read() { } }) : Readable.from([]);
		const exits: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
		const errors: Array<(error: Error) => void> = [];
		const exit = (code: number | null, signal: NodeJS.Signals | null) => {
			for (const handler of exits)
				handler(code, signal);
		};
		if (options.error)
			queueMicrotask(() => { for (const handler of errors) handler(options.error as Error); });
		else if (!options.waits)
			queueMicrotask(() => exit(options.code ?? 0, options.signal ?? null));
		return {
			pid: undefined,
			stdout,
			stderr,
			kill(signal: NodeJS.Signals) {
				if (options.waits || options.holdStdio) {
					queueMicrotask(() => {
						stdout.push(null);
						stderr.push(null);
						exit(null, signal);
					});
				}
			},
			onExit(handler) { exits.push(handler); },
			onError(handler) { errors.push(handler); },
			dispose() { },
			traceEstablished: options.traceEstablished ?? true,
		};
	};
}

/** The record's observation, as text, for assertions that must not depend on its shape. */
function observationText(record: InvocationRecord): string {
	return JSON.stringify(record.observation);
}

// ---------------------------------------------------------------------------
// Deterministic: injected spawn
// ---------------------------------------------------------------------------

test("exactly one record per invocation, for every outcome", async () => {
	const inline = makeRecorder({ handoffMs: 3000, spawn: makeSpawn([], { code: 0 }) });
	const inlineResult = await inline.manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 5, toolCallId: "call_1" });
	assert.equal(inline.records.length, 1, "an inline invocation records once");
	assert.equal(inline.records[0].outcome, "completed");
	assert.equal(inline.records[0].exitCode, 0);
	assert.equal(inline.records[0].toolCallId, "call_1");
	assert.equal(inline.records[0].jobId, null, "an inline invocation has no job id");
	assert.equal(inline.records[0].error, null);
	assert.equal(inline.records[0].backgroundWriters, false);
	// The record is provenance beside the result, never in it.
	assert.equal(inlineResult.aborted, false);
	assert.deepEqual(inlineResult.output, { text: "", truncated: false });
	await inline.manager.shutdownAll();

	const detached = makeRecorder({ handoffMs: 20, spawn: makeSpawn([], { waits: true }) });
	const detachedResult = await detached.manager.run({ command: "sleep 30", cwd: tmpdir(), deadlineSeconds: 60, toolCallId: "call_2" });
	assert.equal(detachedResult.inline, false, "the command handed off");
	await detached.manager.cancel(detachedResult.view.jobId);
	assert.equal(detached.records.length, 1);
	assert.equal(detached.records[0].outcome, "cancelled");
	assert.equal(detached.records[0].jobId, detachedResult.view.jobId, "a detached invocation names its job");
	await detached.manager.shutdownAll();

	// The shell exits at once, but a writer holds stdio open, so only the deadline settles it.
	// The idle grace must outlast the deadline, or the quiet stdio settles it as completed first.
	const timedOut = makeRecorder({ handoffMs: 20, idleGraceMs: 5000, spawn: makeSpawn([], { code: 0, holdStdio: true }) });
	const started = await timedOut.manager.run({ command: "echo started", cwd: tmpdir(), deadlineSeconds: 0.1 });
	assert.equal(started.inline, false, "the command handed off before the deadline");
	const timedOutView = await timedOut.manager.watch(started.view.jobId, 5000);
	assert.equal(timedOutView?.outcome, "timed_out");
	assert.equal(timedOut.records.length, 1, "a deadline records once");
	assert.equal(timedOut.records[0].outcome, "timed_out");
	assert.equal(timedOut.records[0].backgroundWriters, true, "the shell had exited when the deadline hit");
	await timedOut.manager.shutdownAll();

	const failing = makeRecorder({ spawn: () => { throw new Error("shell could not start"); } });
	const failed = await failing.manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(failing.records.length, 1, "a spawn failure still records once");
	assert.equal(failing.records[0].exitCode, null, "nothing ran");
	assert.equal(failing.records[0].error, "shell could not start");
	assert.equal(failing.records[0].observation.method, "none");
	assert.equal(failed.view.error, "shell could not start");
	await failing.manager.shutdownAll();
});

test("the record carries the fields the job already knows", async () => {
	const captured: SpawnRequest[] = [];
	const { manager, records } = makeRecorder({ spawn: makeSpawn(captured, { code: 0 }), env: { PATH: process.env.PATH }, tracing: TRACING_ON });
	const result = await manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 5 });
	const record = records[0];
	assert.equal(record.schema, RECORD_SCHEMA);
	assert.equal(record.id, "rec_1");
	assert.equal(record.command, "echo hi", "the command is verbatim");
	assert.equal(record.cwd, tmpdir());
	assert.ok(!Number.isNaN(Date.parse(record.startedAt)), "startedAt is ISO 8601");
	assert.ok(record.durationMs >= 0);
	assert.equal(record.outputBytes, result.view.stdoutBytes + result.view.stderrBytes);
	assert.equal(record.logDir, dirnameOf(result.view.stdoutLog), "the record names the job's log directory");
	assert.equal(record.observation.tracePath, join(record.logDir, "trace.log"), "the trace lives beside the other logs");
	await manager.shutdownAll();
});

test("a throwing record sink never touches the command, and is reported once", async () => {
	const boom = () => { throw new Error("session closed"); };
	const { manager, recordErrors } = makeRecorder({ handoffMs: 3000, recordSink: boom });
	const first = await manager.run({ command: "echo one", cwd: tmpdir(), deadlineSeconds: 5 });
	const second = await manager.run({ command: "echo two", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(first.view.exitCode, 0, "the command result is unaffected");
	assert.equal(second.view.exitCode, 0);
	assert.equal(first.output.text, "one\n");
	assert.equal(recordErrors.length, 1, "reported once per session, not per invocation");
	await manager.shutdownAll();
});

test("a non-bash shell is not traced and says so", async () => {
	const captured: SpawnRequest[] = [];
	const { manager, records } = makeRecorder({ shell: "sh", handoffMs: 3000, tracing: TRACING_ON, spawn: makeSpawn(captured, { code: 0 }) });
	await manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 5 });
	const request = captured[0];
	assert.deepEqual(request.args, ["-c"], "no -x for another shell");
	assert.equal(request.env.BASH_XTRACEFD, undefined, "no trace descriptor for another shell");
	assert.equal(request.traceLog, undefined, "no trace log for another shell");
	assert.equal(records[0].observation.method, "none");
	assert.match((records[0].observation as { reason: string }).reason, /non-bash shell/);
	await manager.shutdownAll();
});

test("tracing that is off or unresolved adds nothing and claims nothing", async () => {
	for (const tracing of [undefined, { supported: false, reason: "bash 3.2 is older than 4.1 and ignores BASH_XTRACEFD" }]) {
		const captured: SpawnRequest[] = [];
		const { manager, records } = makeRecorder({ handoffMs: 3000, tracing, spawn: makeSpawn(captured, { code: 0 }) });
		await manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 5 });
		const request = captured[0];
		assert.deepEqual(request.args, ["-c"], "no -x when tracing is not established");
		assert.equal(request.env.BASH_XTRACEFD, undefined, "no BASH_XTRACEFD when tracing is off");
		assert.equal(request.traceSlot, undefined);
		assert.equal(records[0].observation.method, "none");
		const reason = (records[0].observation as { reason: string }).reason;
		assert.ok(reason.length > 0, `the record names why: ${reason}`);
		if (tracing?.reason)
			assert.equal(reason, tracing.reason, "the probe's reason survives into the record");
		await manager.shutdownAll();
	}
});

test("a tracing shell gets -x and BASH_XTRACEFD on the high slot", async () => {
	const captured: SpawnRequest[] = [];
	const { manager } = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON, spawn: makeSpawn(captured, { code: 0 }) });
	await manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 5 });
	const request = captured[0];
	assert.deepEqual(request.args, ["-x", "-c"], "-x is an argument, not an exported option");
	assert.equal(request.env.BASH_XTRACEFD, String(TRACE_STDIO_SLOT));
	assert.equal(request.env.SHELLOPTS, undefined, "SHELLOPTS is never exported: children stay untraced");
	assert.equal(request.traceSlot, TRACE_STDIO_SLOT);
	assert.match(request.traceLog ?? "", /trace\.log$/);
	await manager.shutdownAll();
});

test("a record's size does not depend on output or trace volume", async () => {
	const small = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON });
	await small.manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 20 });
	const big = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON });
	await big.manager.run({ command: "for i in $(seq 1 20000); do echo $i; done", cwd: tmpdir(), deadlineSeconds: 60 });
	const smallSize = Buffer.byteLength(JSON.stringify(small.records[0]), "utf8");
	const bigSize = Buffer.byteLength(JSON.stringify(big.records[0]), "utf8");
	assert.ok(bigSize < 1024, `a huge run still records a small record (got ${bigSize} bytes)`);
	assert.ok(Math.abs(bigSize - smallSize) < 256, `the size is independent of output and trace volume (${smallSize} vs ${bigSize})`);
	// Only the command text may differ; nothing grew with the run.
	assert.equal(big.records[0].observation.method, "xtrace");
	assert.equal(readFileSync(big.records[0].observation.tracePath, "utf8").split("\n").length > 20000, true, "the trace file itself grew");
	await small.manager.shutdownAll();
	await big.manager.shutdownAll();
});

test("the record never claims more than it observed", () => {
	// Whatever the trace holds, the record states the method and the scope, never a status.
	const base: InvocationRecord = record({ command: "echo hi" });
	for (const observation of [
		{ method: "xtrace", scope: "top-level-shell", tracePath: "/tmp/j/trace.log" },
		{ method: "none", reason: "bash 3.2 is older than 4.1 and ignores BASH_XTRACEFD" },
	]) {
		const text = observationText({ ...base, observation });
		assert.ok(!/"complete"|"partial"|"unavailable"/.test(text), `no completeness claim in ${text}`);
	}
	assert.equal(compactRecordLine({ ...base, observation: { method: "xtrace", scope: "top-level-shell", tracePath: "/t" } }).text.includes("xtrace"), true);
	assert.equal(compactRecordLine({ ...base, observation: { method: "none", reason: "why" } }).text.includes("trace: none"), true);
});

test("compactRecordLine stays one short line", () => {
	const base: InvocationRecord = record({ command: "echo hi" });
	const line = compactRecordLine(base);
	assert.equal(line.marker, "$");
	assert.equal(line.text, "echo hi completed exit 0 · trace: xtrace (top-level shell)");
	assert.match(compactRecordLine({ ...base, outcome: "timed_out", backgroundWriters: true }).text, /timed out after exit/);
	const timedOut = compactRecordLine({ ...base, outcome: "timed_out" }).text;
	assert.match(timedOut, /^echo hi timed out exit 0 ·/, "a deadline that did not hit writers is just timed out");
	assert.equal(compactRecordLine({ ...base, exitCode: null }).text.includes("exit"), false, "nothing ran: no exit code");
	const long = compactRecordLine({ ...base, command: "x".repeat(200) }).text;
	assert.ok(long.includes(`${"x".repeat(117)}...`), "a long command is shortened to one line");
	assert.ok(long.length < 200, "the compact line stays short");
	assert.equal(compactRecordLine({ ...base, command: "first\nsecond" }).text.includes("second"), false, "only the first line is shown");
});

test("detailRecordLines names the logs and the trace, and survives a missing file", () => {
	const base: InvocationRecord = record({ command: "echo hi" });
	const dir = mkdtempSync(join(tmpdir(), "zstack-detail-"));
	writeFileSync(join(dir, "trace.log"), "+ echo hi\n+ echo there\n");
	const lines = detailRecordLines({ ...base, logDir: dir, observation: { method: "xtrace", scope: "top-level-shell", tracePath: join(dir, "trace.log") } }, 20);
	assert.equal(lines[0], `logs: ${dir}`);
	assert.equal(lines[1], `trace: ${join(dir, "trace.log")}`);
	assert.deepEqual(lines.slice(2), ["+ echo hi", "+ echo there"], "one line per traced command");

	const capped = detailRecordLines({ ...base, logDir: dir, observation: { method: "xtrace", scope: "top-level-shell", tracePath: join(dir, "trace.log") } }, 1);
	assert.deepEqual(capped.slice(2), ["+ echo there"], "the excerpt is capped to the requested lines");

	const missing = detailRecordLines({ ...base, logDir: dir, observation: { method: "xtrace", scope: "top-level-shell", tracePath: join(dir, "gone.log") } }, 20);
	assert.equal(missing.length, 3, "a missing trace file adds one explanatory line, never a throw");
	assert.match(missing[2], /^trace unavailable: /);

	const none = detailRecordLines({ ...base, observation: { method: "none", reason: "non-bash shell: sh" } }, 20);
	assert.deepEqual(none, [`logs: ${base.logDir}`, "trace: none (non-bash shell: sh)"]);
	rmSync(dir, { recursive: true, force: true });
});

test("readTraceExcerpt reads a bounded tail and never throws", () => {
	const dir = mkdtempSync(join(tmpdir(), "zstack-excerpt-"));
	const path = join(dir, "trace.log");
	writeFileSync(path, "+ a\n+ b\n+ c\n");
	assert.deepEqual(readTraceExcerpt(path, 2), ["+ b", "+ c"], "the tail, capped to the line count");
	assert.deepEqual(readTraceExcerpt(path, 10), ["+ a", "+ b", "+ c"]);
	writeFileSync(path, "+ é\n".repeat(500));
	const excerpt = readTraceExcerpt(path, 3, 64);
	assert.ok(excerpt.every((line) => line.startsWith("+ é")), "aligned to line and character boundaries");
	assert.deepEqual(readTraceExcerpt(join(dir, "missing.log"), 5).length, 1, "a missing file is one line");
	assert.match(readTraceExcerpt(join(dir, "missing.log"), 5)[0], /^trace unavailable: /);
	assert.deepEqual(readTraceExcerpt(dir, 5).length, 1, "a directory is one line, not a throw");
	writeFileSync(path, "");
	assert.deepEqual(readTraceExcerpt(path, 5), [], "an empty trace has no lines");
	rmSync(dir, { recursive: true, force: true });
});

test("detectTraceSupport decides on the shell's own version", async () => {
	// Fake shells that report a version, so the boundary is tested without an old bash.
	const fake = async (version: string) => {
		const dir = mkdtempSync(join(tmpdir(), "zstack-probe-"));
		const shell = join(dir, "bash");
		writeFileSync(shell, `#!/bin/sh\necho "${version}"\n`);
		chmodSync(shell, 0o755);
		return { dir, shell };
	};

	const old = await fake("3.2.57");
	assert.deepEqual(await detectTraceSupport(old.shell), { supported: false, reason: "bash 3.2 is older than 4.1 and ignores BASH_XTRACEFD" });
	rmSync(old.dir, { recursive: true, force: true });

	for (const version of ["4.0.45", "4.1.0", "5.3.20"]) {
		const probe = await fake(version);
		const majorMinor = version.split(".").slice(0, 2).join(".");
		const support = await detectTraceSupport(probe.shell);
		if (majorMinor === "4.0")
			assert.equal(support.supported, false, `${version} is below 4.1`);
		else
			assert.deepEqual(support, { supported: true, reason: null }, `${version} supports tracing`);
		rmSync(probe.dir, { recursive: true, force: true });
	}

	const sh = mkdtempSync(join(tmpdir(), "zstack-probe-sh-"));
	writeFileSync(join(sh, "sh"), "#!/bin/sh\nexit 0\n");
	chmodSync(join(sh, "sh"), 0o755);
	const nonBash = await detectTraceSupport(join(sh, "sh"));
	assert.equal(nonBash.supported, false, "another shell is never traced");
	assert.match(nonBash.reason ?? "", /non-bash shell/);
	rmSync(sh, { recursive: true, force: true });

	// A probe that cannot answer is unsupported, and stays unsupported.
	const slow = await fake("5.3");
	writeFileSync(slow.shell, "#!/bin/sh\nsleep 5\n");
	chmodSync(slow.shell, 0o755);
	const timedOut = await detectTraceSupport(slow.shell);
	assert.equal(timedOut.supported, false, "a timed-out probe is unsupported");
	assert.match(timedOut.reason ?? "", /older than 4\.1|probe failed|did not report/);
	const again = await detectTraceSupport(slow.shell);
	assert.equal(again.supported, false, "the failure is never cached as success");
	rmSync(slow.dir, { recursive: true, force: true });

	const broken = await fake("5.3");
	writeFileSync(broken.shell, "#!/bin/sh\nexit 1\n");
	chmodSync(broken.shell, 0o755);
	assert.equal((await detectTraceSupport(broken.shell)).supported, false, "a failing probe is unsupported");
	rmSync(broken.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Real bash: skipped when bash is missing or older than 4.1
// ---------------------------------------------------------------------------

/** Skip reason for the real-bash group; null when tracing is safe here. */
function tracingSkipReason(): string | null {
	try {
		execFileSync(SHELL, ["--version"], { encoding: "utf8", timeout: 5000 });
	}
	catch (error) {
		return `bash is not available: ${error instanceof Error ? error.message : String(error)}`;
	}
	return null;
}

const BASH_SKIP = tracingSkipReason() ?? undefined;

test("a trace descriptor that cannot be opened changes nothing and claims nothing", { skip: BASH_SKIP }, async () => {
	// `trace.log` as a directory makes the open fail: the command must run untraced and clean.
	const jobRoot = mkdtempSync(join(tmpdir(), "zstack-nodescriptor-"));
	const dir = join(jobRoot, "jfixed");
	mkdirSync(join(dir), { recursive: true });
	mkdirSync(join(dir, "trace.log"), { recursive: true });
	const records: InvocationRecord[] = [];
	const manager = new JobManager({
		jobRoot,
		shell: SHELL,
		shellArgs: ["-c"],
		env: { PATH: process.env.PATH },
		handoffMs: 3000,
		killGraceMs: 200,
		idleGraceMs: 100,
		randomId: () => "jfixed",
		tracing: TRACING_ON,
		recordId: () => "rec_1",
		recordSink: (record) => { records.push(record); },
	});
	const result = await manager.run({ command: "echo out; echo err >&2; exit 3", cwd: tmpdir(), deadlineSeconds: 10 });
	// The inline result combines both streams; neither log holds a trace line.
	assert.equal(result.output.text, "out\nerr\n", "the command's own output is unchanged");
	assert.equal(readFileSync(result.view.stdoutLog, "utf8"), "out\n");
	assert.equal(readFileSync(result.view.stderrLog, "utf8"), "err\n", "no trace and no diagnostic on stderr");
	assert.equal(result.view.exitCode, 3);
	assert.equal(records.length, 1);
	assert.equal(records[0].observation.method, "none");
	assert.match((records[0].observation as { reason: string }).reason, /descriptor/);
	await manager.shutdownAll();
	rmSync(jobRoot, { recursive: true, force: true });
});


test("8. a command's output is identical with and without tracing", { skip: BASH_SKIP }, async () => {
	const without = makeRecorder({ handoffMs: 3000 });
	const withTrace = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON });
	const plain = await without.manager.run({ command: "echo out; echo err >&2; exit 3", cwd: tmpdir(), deadlineSeconds: 10 });
	const traced = await withTrace.manager.run({ command: "echo out; echo err >&2; exit 3", cwd: tmpdir(), deadlineSeconds: 10 });
	assert.deepEqual(traced.output, plain.output, "stdout and stderr are identical");
	assert.equal(traced.view.exitCode, plain.view.exitCode);
	assert.equal(traced.view.exitCode, 3);
	assert.equal(readFileSync(traced.view.stdoutLog, "utf8"), readFileSync(plain.view.stdoutLog, "utf8"));
	assert.equal(readFileSync(traced.view.stderrLog, "utf8"), readFileSync(plain.view.stderrLog, "utf8"));
	assert.equal(readFileSync(traced.view.stderrLog, "utf8"), "err\n", "the trace never reaches stderr");
	await without.manager.shutdownAll();
	await withTrace.manager.shutdownAll();
});

test("9. a command that opens its own fds is not affected by tracing", { skip: BASH_SKIP }, async () => {
	// Regression: with the trace descriptor at fd 3, a script doing `exec 3>f` received xtrace
	// lines in its own file, and after `exec 3>&-` they leaked to stderr.
	const { manager } = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON });
	const dir = mkdtempSync(join(tmpdir(), "zstack-fd-reuse-"));
	for (const fd of [3, 4, 5, 6, 7, 8, 9]) {
		const target = join(dir, `f${fd}`);
		writeFileSync(target, "");
		const result = await manager.run({ command: `exec ${fd}>${target}; echo x >&${fd}; exec ${fd}>&-; echo done`, cwd: dir, deadlineSeconds: 10 });
		assert.equal(readFileSync(target, "utf8"), "x\n", `fd ${fd}: the file holds only the command's own write`);
		assert.equal(readFileSync(result.view.stderrLog, "utf8"), "", `fd ${fd}: no trace leaked to stderr`);
		assert.equal(result.output.text, "done\n", `fd ${fd}: stdout is unchanged`);
		assert.equal(result.view.exitCode, 0, `fd ${fd}: the exit code is unchanged`);
	}
	await manager.shutdownAll();
	rmSync(dir, { recursive: true, force: true });
});

test("10. child bash processes are not traced: the scope is the top-level shell", { skip: BASH_SKIP }, async () => {
	const { manager, records } = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON });
	const dir = mkdtempSync(join(tmpdir(), "zstack-nested-"));
	writeFileSync(join(dir, "inner.sh"), "echo script-inner\nbash -c 'echo child-bash'\n./deep.sh\n");
	writeFileSync(join(dir, "deep.sh"), "echo deep-inner\n");
	chmodSync(join(dir, "inner.sh"), 0o755);
	chmodSync(join(dir, "deep.sh"), 0o755);
	const result = await manager.run({ command: "./inner.sh; echo top", cwd: dir, deadlineSeconds: 10 });
	assert.equal(result.output.text, "script-inner\nchild-bash\ndeep-inner\ntop\n", "every child still runs, unmodified");
	const trace = readFileSync(records[0].observation.tracePath, "utf8");
	assert.match(trace, /\+ \.\/inner\.sh\n\+ echo top\n$/, "the top-level commands are traced, post-expansion");
	assert.equal(trace.includes("script-inner"), false, "the child script's own commands are not traced");
	assert.equal(trace.includes("child-bash"), false, "a nested bash -c is not traced");
	assert.equal(trace.includes("deep-inner"), false, "a grandchild is not traced either");
	assert.equal(records[0].observation.scope, "top-level-shell", "the record states the scope it covers");
	await manager.shutdownAll();
	rmSync(dir, { recursive: true, force: true });
});

test("11. a long trace changes nothing in the record and claims no completeness", { skip: BASH_SKIP }, async () => {
	// Regression: reading a bounded tail of the trace made the record grow with the trace and
	// report an interpreter that ran early as if nothing were missing.
	const { manager, records } = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON });
	const dir = mkdtempSync(join(tmpdir(), "zstack-long-"));
	writeFileSync(join(dir, "inner.py"), "#!/usr/bin/env python3\nprint('py')\n");
	chmodSync(join(dir, "inner.py"), 0o755);
	const result = await manager.run({ command: `./inner.py; for i in $(seq 1 4000); do echo $i; done`, cwd: dir, deadlineSeconds: 60 });
	assert.equal(result.view.exitCode, 0);
	const record = records[0];
	const size = Buffer.byteLength(JSON.stringify(record), "utf8");
	assert.ok(size < 1024, `the record stays small regardless of trace size (got ${size} bytes)`);
	assert.ok(!/"complete"|"partial"/.test(observationText(record)), `no completeness claim: ${observationText(record)}`);
	assert.equal(record.observation.method, "xtrace", "tracing still happened; the record just does not grade it");
	assert.ok(readFileSync(record.observation.tracePath, "utf8").split("\n").length > 4000, "the trace file holds the whole run");
	await manager.shutdownAll();
	rmSync(dir, { recursive: true, force: true });
});

test("12. the trace holds the post-expansion top-level commands", { skip: BASH_SKIP }, async () => {
	const { manager, records } = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON });
	await manager.run({ command: "DIR=/tmp; echo $DIR/out", cwd: tmpdir(), deadlineSeconds: 10 });
	const trace = readFileSync(records[0].observation.tracePath, "utf8");
	assert.match(trace, /\+ echo \/tmp\/out/, "post-expansion text is what the trace holds");
	await manager.shutdownAll();
});

test("13. a command bash does not trace still records cleanly", { skip: BASH_SKIP }, async () => {
	const { manager, records } = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON });
	const comment = await manager.run({ command: "# nothing to run", cwd: tmpdir(), deadlineSeconds: 10 });
	assert.equal(comment.view.exitCode, 0);
	assert.equal(records[0].observation.method, "xtrace", "the descriptor worked; bash traced nothing");
	assert.equal(readFileSync(records[0].observation.tracePath, "utf8"), "", "an empty trace is not an error");

	const off = await manager.run({ command: "echo a; set +x; echo b", cwd: tmpdir(), deadlineSeconds: 10 });
	assert.equal(off.output.text, "a\nb\n", "the command's own tracing choice does not change its output");
	assert.equal(readFileSync(off.view.stderrLog, "utf8"), "");
	assert.equal(records[1].observation.method, "xtrace");
	assert.ok(readFileSync(records[1].observation.tracePath, "utf8").split("\n").filter(Boolean).length <= 3, "the trace stops when the command turns it off");
	await manager.shutdownAll();
});

test("14. the parent opens no descriptor it does not close", async () => {
	if (!existsSync("/proc/self/fd")) {
		// Linux only.
		return;
	}
	const before = readdirSync("/proc/self/fd").length;
	const normal = makeRecorder({ handoffMs: 3000, tracing: TRACING_ON });
	await normal.manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 10 });
	assert.ok(readdirSync("/proc/self/fd").length <= before + 1, "a normal invocation leaves no descriptor behind");
	await normal.manager.shutdownAll();

	const disposed = makeRecorder({ handoffMs: 50, tracing: TRACING_ON });
	const detached = await disposed.manager.run({ command: "sleep 30", cwd: tmpdir(), deadlineSeconds: 60 });
	await disposed.manager.cancel(detached.view.jobId);
	await disposed.manager.shutdownAll();
	assert.ok(readdirSync("/proc/self/fd").length <= before + 1, "dispose closes what the spawn opened");

	// Node validates the program name synchronously, so this exercises the real failure path.
	const failing = makeRecorder({ shell: "", tracing: TRACING_ON });
	const result = await failing.manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 10 });
	assert.match(result.view.error ?? "", /cannot be empty/, "the spawn diagnostic survives");
	assert.ok(readdirSync("/proc/self/fd").length <= before + 1, "a synchronous spawn failure releases the descriptor");
	await failing.manager.shutdownAll();
});

// ---------------------------------------------------------------------------

function record(overrides: Partial<InvocationRecord> = {}): InvocationRecord {
	return {
		schema: RECORD_SCHEMA,
		id: "rec_1",
		toolCallId: null,
		jobId: null,
		command: "echo hi",
		cwd: tmpdir(),
		startedAt: new Date(0).toISOString(),
		durationMs: 12,
		outcome: "completed",
		exitCode: 0,
		error: null,
		backgroundWriters: false,
		outputBytes: 3,
		logDir: "/tmp/j1",
		observation: { method: "xtrace", scope: "top-level-shell", tracePath: "/tmp/j1/trace.log" },
		...overrides,
	};
}

function result(run: { output?: { text: string } }): { output: { text: string } } {
	return { output: run.output ?? { text: "" } };
}

function dirnameOf(path: string): string {
	return path.slice(0, path.lastIndexOf("/"));
}

test("isBashShell recognises bash and only bash", () => {
	assert.equal(isBashShell("/run/current-system/sw/bin/bash"), true);
	assert.equal(isBashShell("bash"), true);
	assert.equal(isBashShell("bash.exe"), true);
	assert.equal(isBashShell("sh"), false);
	assert.equal(isBashShell("zsh"), false);
});
