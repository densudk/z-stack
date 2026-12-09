/**
 * Deterministic scenario tests for the bash-only job manager.
 *
 * Short real clocks (handoff/deadline/grace in ms) and injectable spawn/now keep
 * these hermetic; no Pi imports, so they run under `node --test` directly.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JobManager, readLogSlice, readLogTail, summarizeView, createDefaultSpawn, type JobView, type SpawnFn } from "../../extensions/bash-only/jobs.ts";
import { resolveDeadlineSeconds, resolveWatchSeconds, tailExcerpt, MAX_DEADLINE_SECONDS, DEFAULT_DEADLINE_SECONDS, WATCH_MAX_SECONDS, OUTPUT_MAX_BYTES } from "../../extensions/bash-only/shapes.ts";

// Resolved via PATH (NixOS has no /bin/bash); the extension itself uses Pi's getShellConfig().
const SHELL = "bash";

function makeManager(overrides: { handoffMs?: number; killGraceMs?: number; idleGraceMs?: number; onNaturalTerminal?: (view: JobView) => void; spawn?: SpawnFn } = {}) {
	const jobRoot = mkdtempSync(join(tmpdir(), "zstack-jobs-test-"));
	const notices: JobView[] = [];
	const manager = new JobManager({
		jobRoot,
		shell: SHELL,
		shellArgs: ["-c"],
		env: process.env as Record<string, string | undefined>,
		handoffMs: overrides.handoffMs ?? 50,
		killGraceMs: overrides.killGraceMs ?? 100,
		...(overrides.idleGraceMs !== undefined ? { idleGraceMs: overrides.idleGraceMs } : {}),
		onNaturalTerminal: overrides.onNaturalTerminal ?? ((view) => notices.push(view)),
		...(overrides.spawn ? { spawn: overrides.spawn } : {}),
	});
	return { manager, notices, jobRoot };
}

/**
 * Whether a pid still refers to a live process. kill(pid, 0) succeeds for zombies,
 * so that check alone over-reports liveness in containers whose pid 1 does not reap
 * orphans (Docker without --init, some sandboxes): killed descendants stay as
 * zombies and liveness assertions wait for a reaper that never comes. On Linux, read
 * the process state from /proc — the state is the first character after the closing
 * ")" of the command field — and treat state Z, or a missing entry, as not alive.
 * Elsewhere, fall back to ps, and finally to kill(pid, 0).
 */
function pidAlive(pid: number): boolean {
	if (process.platform === "linux") {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			return stat[stat.lastIndexOf(")") + 2] !== "Z";
		}
		catch {
			return false;
		}
	}
	try {
		const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
		if (!result.error) {
			const state = (result.stdout ?? "").trim();
			return state !== "" && !state.startsWith("Z");
		}
	}
	catch {
		// ps could not run; fall through to the signal probe.
	}
	try {
		process.kill(pid, 0);
		return true;
	}
	catch {
		return false;
	}
}

// A killed descendant can linger as an unreaped zombie for a few ms; poll briefly so
// liveness assertions are deterministic instead of racing the reaper.
async function pidGone(pid: number, timeoutMs = 1000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!pidAlive(pid))
			return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return !pidAlive(pid);
}

test("immediate success returns inline output and exit status", async () => {
	const { manager, notices } = makeManager();
	const result = await manager.run({ command: "echo hello && echo world", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(result.inline, true);
	assert.equal(result.aborted, false);
	assert.equal(result.view.outcome, "completed");
	assert.equal(result.view.exitCode, 0);
	assert.equal(result.view.timedOut, false);
	assert.equal(result.view.detached, false);
	assert.match(result.output.text, /hello\nworld/);
	assert.equal(result.output.truncated, false);
	assert.equal(notices.length, 0, "inline completions deliver themselves; no notice");
});

test("nonzero exit is distinct from timeout and cancellation", async () => {
	const { manager, notices } = makeManager();
	const fail = await manager.run({ command: "exit 3", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(fail.inline, true);
	assert.equal(fail.view.outcome, "completed");
	assert.equal(fail.view.exitCode, 3);
	assert.equal(fail.view.timedOut, false);
	assert.equal(fail.view.cancelRequested, false);

	const killed = await manager.run({ command: "kill -TERM $$", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(killed.inline, true);
	assert.equal(killed.view.outcome, "completed");
	assert.equal(killed.view.exitCode, 143, "signal death reports 128+signal like the built-in");
	assert.equal(notices.length, 0);
});

test("handoff detaches a long command and the session keeps working", async () => {
	const { manager, notices } = makeManager({ handoffMs: 50 });
	const start = Date.now();
	const detached = await manager.run({ command: "sleep 0.4; echo finished", cwd: tmpdir(), deadlineSeconds: 10 });
	assert.equal(detached.inline, false);
	assert.equal(detached.view.outcome, "running");
	assert.equal(detached.view.detached, true);
	assert.match(detached.view.jobId, /^j[0-9a-f]+$/);
	assert.ok(Date.now() - start < 300, "the call returned promptly, not after the command");

	// The agent does other work while the job runs: a fast command still returns inline.
	const quick = await manager.run({ command: "echo quick", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(quick.inline, true);
	assert.match(quick.output.text, /quick/);

	const status = manager.status(detached.view.jobId);
	assert.ok(status);
	assert.equal(status?.outcome, "running");
	assert.ok(status && status.stdoutLog.endsWith("/stdout.log"));

	const watched = await manager.watch(detached.view.jobId, 2000);
	assert.equal(watched?.outcome, "completed");
	assert.equal(watched?.exitCode, 0);
	assert.equal(notices.length, 1, "exactly one completion notice for a detached job");
	assert.match(summarizeView(watched ?? detached.view), /completed/);
});

test("inline overflow returns a truncated result showing the end of the output", async () => {
	// SC1/SC2: more than INLINE_COMBINED_MAX_BYTES, settled inside the handoff window.
	// Regression: the overflow branch threw ReferenceError (OUTPUT_MAX_LINES was never
	// imported) and, before the fix, the excerpt tailed the FIRST bytes of the output.
	const { manager } = makeManager({ handoffMs: 3000 });
	const result = await manager.run({
		command: "for i in $(seq 1 200000); do echo $i-MID; done; echo END-MARKER-XYZ",
		cwd: tmpdir(),
		deadlineSeconds: 30,
	});
	assert.equal(result.inline, true, "settles inside the handoff window");
	assert.equal(result.view.outcome, "completed");
	assert.equal(result.view.error, undefined, "no thrown error");
	assert.equal(result.output.truncated, true);
	const inlineLines = result.output.text.trim().split("\n");
	assert.ok(inlineLines.length <= 2000, "inline text respects the line cap");
	assert.equal(inlineLines.at(-1), "END-MARKER-XYZ", "inline text ends with the final line");
	assert.notEqual(inlineLines[0], "1-MID", "inline text is the end of the output, not the beginning");
	const logTail = readFileSync(result.view.stdoutLog, "utf8").trim().split("\n").at(-1);
	assert.equal(inlineLines.at(-1), logTail, "the last inline line also appears in the log tail");
	await manager.shutdownAll();
});

test("aborting an overflowing command still returns a truncated inline result", async () => {
	// SC1 abort variant: the command emits over the cap, then keeps running until aborted.
	const { manager } = makeManager({ handoffMs: 3000 });
	const controller = new AbortController();
	// The producer is fast (sed, not a bash loop) so the tail is emitted deterministically
	// before the abort fires.
	const pending = manager.run({
		command: "seq 1 200000 | sed 's/$/-MID/'; echo ABORT-TAIL; sleep 30",
		cwd: tmpdir(),
		deadlineSeconds: 30,
		signal: controller.signal,
	});
	setTimeout(() => controller.abort(), 1000);
	try {
		const result = await pending;
		assert.equal(result.aborted, true);
		assert.equal(result.inline, true);
		assert.equal(result.output.truncated, true);
		const inlineLines = result.output.text.trim().split("\n");
		assert.equal(inlineLines.at(-1), "ABORT-TAIL", "the tail survives the abort");
	}
	finally {
		await manager.shutdownAll();
	}
});

test("a backgrounded child does not turn a completed command into timed_out", async () => {
	// The shell exits immediately, but a backgrounded descendant inherits stdout/stderr and keeps
	// the pipes open. Without the idle grace, EOF never fires and the job would run until the
	// deadline kills the group (timed_out). With it, the job settles completed promptly and the
	// backgrounded child is left running (then cleaned up by shutdownAll).
	const { manager } = makeManager({ handoffMs: 400, idleGraceMs: 60, killGraceMs: 100 });
	try {
		const start = Date.now();
		const result = await manager.run({ command: "echo started; sleep 30 &", cwd: tmpdir(), deadlineSeconds: 30 });
		const elapsed = Date.now() - start;
		assert.ok(elapsed < 2000, `settled promptly (${elapsed}ms), not after the deadline`);
		assert.equal(result.view.outcome, "completed");
		assert.equal(result.view.exitCode, 0);
		const text = result.inline ? result.output.text : "";
		assert.match(text, /started/);
	}
	finally {
		await manager.shutdownAll();
	}
});

test("incremental stdout and stderr reads advance cursors", async () => {
	const { manager } = makeManager({ handoffMs: 30 });
	const detached = await manager.run({
		command: "echo out1; sleep 0.2; echo out2; echo err1 1>&2; sleep 0.1",
		cwd: tmpdir(),
		deadlineSeconds: 10,
	});
	const jobId = detached.view.jobId;
	assert.equal(detached.inline, false);

	const first = manager.output(jobId, "stdout", 0);
	assert.ok(first);
	assert.match(first?.text, /out1/);
	assert.doesNotMatch(first?.text, /out2/);

	await new Promise((resolve) => setTimeout(resolve, 350));
	const second = manager.output(jobId, "stdout", first?.nextCursor ?? 0);
	assert.ok(second);
	assert.match(second?.text, /out2/);
	assert.ok((second?.nextCursor ?? 0) > (first?.nextCursor ?? 0));

	const stderr = manager.output(jobId, "stderr", 0);
	assert.ok(stderr);
	assert.match(stderr?.text, /err1/);

	const again = manager.output(jobId, "stdout", second?.nextCursor ?? 0);
	assert.ok(again);
	assert.equal(again?.text, "");
	assert.equal(again?.hasMore, false);
});

test("output slices respect UTF-8 character boundaries and always advance the cursor", () => {
	const { manager, jobRoot } = makeManager();
	// A complete multi-byte character at the end of the slice stays intact and ends the log.
	writeFileSync(join(jobRoot, "utf8.log"), "hello é");
	const whole = readLogSlice(join(jobRoot, "utf8.log"), 0, OUTPUT_MAX_BYTES);
	assert.equal(whole.text, "hello é");
	assert.equal(whole.nextCursor, 8);
	assert.equal(whole.hasMore, false);

	// The 25KB cap cutting mid-character: the first chunk stops before the character,
	// the next chunk completes it; no replacement text, no stalled cursor.
	const cappedPath = join(jobRoot, "capped.log");
	writeFileSync(cappedPath, "x".repeat(OUTPUT_MAX_BYTES - 1) + "é");
	const first = readLogSlice(cappedPath, 0, OUTPUT_MAX_BYTES);
	assert.doesNotMatch(first.text, /\uFFFD/);
	assert.equal(first.nextCursor, OUTPUT_MAX_BYTES - 1);
	assert.equal(first.hasMore, true);
	const second = readLogSlice(cappedPath, first.nextCursor, OUTPUT_MAX_BYTES);
	assert.equal(second.text, "é");
	assert.equal(second.nextCursor, OUTPUT_MAX_BYTES + 1);
	assert.equal(second.hasMore, false);

	// A buffer consisting only of an incomplete character still advances the cursor
	// (it decodes to replacement text) — polling can never stall.
	writeFileSync(join(jobRoot, "lone.log"), Buffer.from([0xc3]));
	const lone = readLogSlice(join(jobRoot, "lone.log"), 0, OUTPUT_MAX_BYTES);
	assert.ok(lone.nextCursor > 0, "the cursor advances past an incomplete-character buffer");
	assert.equal(lone.hasMore, false);

	// A cursor landing mid-character (invalid use) also advances instead of looping.
	writeFileSync(join(jobRoot, "mid.log"), "aéb");
	const mid = readLogSlice(join(jobRoot, "mid.log"), 2, OUTPUT_MAX_BYTES);
	assert.ok(mid.nextCursor > 2);
	assert.equal(mid.hasMore, false);
	assert.ok(manager);
	rmSync(jobRoot, { recursive: true, force: true });
});

test("output slices are capped and respect byte cursors", () => {
	const { manager, jobRoot } = makeManager();
	const path = join(jobRoot, "slice.log");
	writeFileSync(path, "abcdefgh");
	const slice = readLogSlice(path, 2, 3);
	assert.equal(slice.text, "cde");
	assert.equal(slice.nextCursor, 5);
	assert.equal(slice.size, 8);
	assert.equal(slice.hasMore, true);
	const tail = readLogTail(path, 4, 10);
	assert.equal(tail.text, "efgh");
	assert.equal(tail.truncated, true);
	rmSync(jobRoot, { recursive: true, force: true });
	assert.ok(manager);
});

test("completion racing a status request yields one notice and terminal state", async () => {
	const { manager, notices } = makeManager({ handoffMs: 30 });
	const detached = await manager.run({ command: "sleep 0.15; echo done", cwd: tmpdir(), deadlineSeconds: 10 });
	const jobId = detached.view.jobId;
	assert.equal(detached.inline, false);

	// Race: ask for status immediately; the job may complete mid-check.
	const during = manager.status(jobId);
	const watched = await manager.watch(jobId, 2000);
	const after = manager.status(jobId);
	assert.equal(after?.outcome, "completed");
	assert.equal(watched?.outcome, "completed");
	assert.equal(notices.length, 1, "exactly one completion notice even when status raced completion");

	// No duplicate execution: the marker appears exactly once in the log.
	const log = readFileSync(after?.stdoutLog ?? "", "utf8");
	assert.equal(log.split("done").length - 1, 1);
});

test("unknown job ids get a clear unknown-job result", async () => {
	const { manager } = makeManager();
	assert.equal(manager.status("nope"), undefined);
	assert.equal(manager.output("nope", "stdout", 0), undefined);
	assert.equal(await manager.watch("nope", 10), undefined);
	assert.equal(await manager.cancel("nope"), undefined);
});

test("deadline is absolute from start, kills the group, and keeps partial output", async () => {
	const pidFile = join(tmpdir(), `zstack-deadline-pid-${process.pid}.txt`);
	// Deadline (100ms) fires before the handoff window (150ms): the call returns inline timed_out.
	const { manager, notices } = makeManager({ handoffMs: 150, killGraceMs: 100 });
	const start = Date.now();
	const result = await manager.run({
		command: `sleep 300 & echo $! > ${pidFile}; echo partial; sleep 300`,
		cwd: tmpdir(),
		deadlineSeconds: 0.1,
	});
	const elapsed = Date.now() - start;
	assert.equal(result.inline, true, "the deadline fired before the handoff window");
	assert.equal(result.view.outcome, "timed_out");
	assert.equal(result.view.timedOut, true);
	assert.ok(elapsed < 1500, `deadline honored from start (elapsed ${elapsed}ms)`);
	assert.match(readFileSync(result.view.stdoutLog, "utf8"), /partial/, "partial output kept");

	const childPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(await pidGone(childPid), "the background child was killed with the group");
	assert.equal(notices.length, 0, "an inline deadline result delivers itself; no notice");
	rmSync(pidFile, { force: true });
});

test("deadline does not restart when the call detaches", async () => {
	const { manager, notices } = makeManager({ handoffMs: 30, killGraceMs: 100 });
	const start = Date.now();
	const detached = await manager.run({ command: "sleep 300", cwd: tmpdir(), deadlineSeconds: 0.25 });
	assert.equal(detached.inline, false);
	assert.equal(detached.view.outcome, "running");
	// The deadline is measured from start: deadlineAt - startedAt is the full deadline.
	assert.ok(detached.view.deadlineAt - detached.view.startedAt >= 245);
	assert.ok(detached.view.deadlineAt - detached.view.startedAt <= 260);
	const watched = await manager.watch(detached.view.jobId, 2000);
	assert.equal(watched?.outcome, "timed_out");
	const elapsed = Date.now() - start;
	assert.ok(elapsed < 1500, `absolute deadline from start, not from detach (elapsed ${elapsed}ms)`);
	assert.equal(notices.length, 1, "a detached deadline timeout notices exactly once");
});

test("timeout validation: finite, positive, capped", () => {
	assert.equal(resolveDeadlineSeconds(undefined), DEFAULT_DEADLINE_SECONDS);
	assert.equal(resolveDeadlineSeconds(5), 5);
	assert.throws(() => resolveDeadlineSeconds(0), /finite number of seconds/);
	assert.throws(() => resolveDeadlineSeconds(-1), /finite number of seconds/);
	assert.throws(() => resolveDeadlineSeconds(Number.NaN), /finite number of seconds/);
	assert.throws(() => resolveDeadlineSeconds(MAX_DEADLINE_SECONDS + 1), new RegExp(`maximum is ${MAX_DEADLINE_SECONDS}`));
	assert.throws(() => resolveWatchSeconds(WATCH_MAX_SECONDS + 1), new RegExp(`maximum is ${WATCH_MAX_SECONDS}`));
	assert.equal(resolveWatchSeconds(undefined), 30);
});

test("cancel kills the group and reports cancelled without a notice", async () => {
	const pidFile = join(tmpdir(), `zstack-cancel-pid-${process.pid}.txt`);
	const { manager, notices } = makeManager({ handoffMs: 30, killGraceMs: 100 });
	const detached = await manager.run({
		command: `sleep 300 & echo $! > ${pidFile}; sleep 300`,
		cwd: tmpdir(),
		deadlineSeconds: 60,
	});
	assert.equal(detached.inline, false);
	const cancelled = await manager.cancel(detached.view.jobId);
	assert.equal(cancelled?.outcome, "cancelled");
	assert.equal(cancelled?.cancelRequested, true);
	const childPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(await pidGone(childPid), "cancel kills the whole group");
	assert.equal(notices.length, 0, "cancellation delivers inline; no notice");
	// Cancelling a terminal job is a no-op that returns its state.
	const again = await manager.cancel(detached.view.jobId);
	assert.equal(again?.outcome, "cancelled");
	rmSync(pidFile, { force: true });
});

test("watch never blocks indefinitely", async () => {
	const { manager } = makeManager({ handoffMs: 30 });
	const detached = await manager.run({ command: "sleep 5", cwd: tmpdir(), deadlineSeconds: 60 });
	const start = Date.now();
	const seen = await manager.watch(detached.view.jobId, 0.1);
	assert.ok(Date.now() - start < 1500);
	assert.equal(seen?.outcome, "running");
	await manager.cancel(detached.view.jobId);
});

test("watch clears its bounded-wait timer and abort listener when it returns", async () => {
	// SC7: the bounded-wait timer and abort listener must not leak after watch returns.
	const { manager } = makeManager({ handoffMs: 30 });
	const detached = await manager.run({ command: "sleep 5", cwd: tmpdir(), deadlineSeconds: 60 });
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const live = new Set<ReturnType<typeof setTimeout>>();
	try {
		globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
			const timer = realSetTimeout(...args);
			live.add(timer);
			return timer;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
			live.delete(timer);
			return realClearTimeout(timer);
		}) as typeof clearTimeout;

		const seen = await manager.watch(detached.view.jobId, 30);
		assert.equal(seen?.outcome, "running");
		assert.equal(live.size, 0, "the bounded-wait timer is cleared when watch returns on timeout");

		const controller = new AbortController();
		const pending = manager.watch(detached.view.jobId, 5000, controller.signal);
		controller.abort();
		const aborted = await pending;
		assert.equal(aborted?.outcome, "running");
		assert.equal(live.size, 0, "the bounded-wait timer is cleared when watch returns on abort");
	}
	finally {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
		await manager.cancel(detached.view.jobId);
		await manager.shutdownAll();
	}
});

test("session shutdown kills every running group, marks them cancelled, idempotent", async () => {
	const pidFile = join(tmpdir(), `zstack-shutdown-pid-${process.pid}.txt`);
	const { manager, notices } = makeManager({ handoffMs: 30, killGraceMs: 100 });
	const first = await manager.run({ command: `sleep 300 & echo $! > ${pidFile}; sleep 300`, cwd: tmpdir(), deadlineSeconds: 60 });
	const second = await manager.run({ command: "sleep 300", cwd: tmpdir(), deadlineSeconds: 60 });
	assert.equal(first.inline, false);
	assert.equal(second.inline, false);

	await manager.shutdownAll();
	await manager.shutdownAll(); // idempotent

	assert.equal(manager.status(first.view.jobId)?.outcome, "cancelled");
	assert.equal(manager.status(second.view.jobId)?.outcome, "cancelled");
	const childPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(await pidGone(childPid), "no orphaned command trees");
	assert.equal(notices.length, 0, "shutdown suppresses notices");
});

test("shutdown reaps a SIGTERM-ignoring descendant after the shell exits (shape A)", async () => {
	// SC3: the shell exits, but a backgrounded descendant that ignores SIGTERM still
	// holds the pipes. Regression: SIGKILL escalation only ran while the job was
	// "running" and shutdownAll stopped waiting once targets were terminal, so the
	// orphan outlived the session. Grace semantics for running jobs are unchanged.
	const pidFile = join(tmpdir(), `zstack-sc3-pid-${process.pid}.txt`);
	const { manager } = makeManager({ handoffMs: 500, killGraceMs: 150 });
	try {
		const result = await manager.run({
			command: `trap '' TERM; echo started; sleep 20 & echo $! > ${pidFile}; exit 0`,
			cwd: tmpdir(),
			deadlineSeconds: 30,
		});
		assert.equal(result.inline, true);
		assert.equal(result.view.outcome, "completed");
		await manager.shutdownAll();
		const childPid = Number(readFileSync(pidFile, "utf8").trim());
		assert.ok(await pidGone(childPid, 1500), "the SIGTERM-ignoring descendant is gone after shutdownAll");
	}
	finally {
		rmSync(pidFile, { force: true });
	}
});

// Shapes B, C, and D (finding 1): the shell dies on SIGTERM while a backgrounded
// descendant ignores it and still holds the pipes. Regression: #settle cleared the
// SIGKILL escalation timer before it fired (and left the handle set), so the
// descendant survived cancel(), deadline kills, and shutdown-while-running. Shape A
// (the shell exits before any kill) is the test above.
const TERM_IGNORING_DESCENDANT = (pidFile: string) => `(trap '' TERM; exec sleep 60) & echo $! > ${pidFile}; wait`;

test("shutdown reaps a SIGTERM-ignoring descendant after cancel (shape B)", async () => {
	const pidFile = join(tmpdir(), `zstack-sc3b-pid-${process.pid}.txt`);
	const { manager } = makeManager({ handoffMs: 300, killGraceMs: 150 });
	try {
		const result = await manager.run({ command: TERM_IGNORING_DESCENDANT(pidFile), cwd: tmpdir(), deadlineSeconds: 30 });
		assert.equal(result.inline, false, "the command outlives the handoff window");
		const cancelled = await manager.cancel(result.view.jobId);
		assert.equal(cancelled?.outcome, "cancelled");
		await manager.shutdownAll();
		const childPid = Number(readFileSync(pidFile, "utf8").trim());
		assert.ok(await pidGone(childPid, 1500), "the SIGTERM-ignoring descendant is gone after shutdownAll");
	}
	finally {
		rmSync(pidFile, { force: true });
	}
});

test("shutdown reaps a SIGTERM-ignoring descendant after the deadline kill (shape C)", async () => {
	const pidFile = join(tmpdir(), `zstack-sc3c-pid-${process.pid}.txt`);
	const { manager } = makeManager({ handoffMs: 300, killGraceMs: 150 });
	try {
		const result = await manager.run({ command: TERM_IGNORING_DESCENDANT(pidFile), cwd: tmpdir(), deadlineSeconds: 1 });
		assert.equal(result.inline, false, "the deadline (1s) is after the handoff window (300ms)");
		const watched = await manager.watch(result.view.jobId, 3000);
		assert.equal(watched?.outcome, "timed_out");
		await manager.shutdownAll();
		const childPid = Number(readFileSync(pidFile, "utf8").trim());
		assert.ok(await pidGone(childPid, 1500), "the SIGTERM-ignoring descendant is gone after shutdownAll");
	}
	finally {
		rmSync(pidFile, { force: true });
	}
});

test("shutdown reaps a SIGTERM-ignoring descendant of a running job (shape D)", async () => {
	const pidFile = join(tmpdir(), `zstack-sc3d-pid-${process.pid}.txt`);
	const { manager, notices } = makeManager({ handoffMs: 300, killGraceMs: 150 });
	try {
		const result = await manager.run({ command: TERM_IGNORING_DESCENDANT(pidFile), cwd: tmpdir(), deadlineSeconds: 30 });
		assert.equal(result.inline, false, "the command outlives the handoff window");
		await manager.shutdownAll();
		assert.equal(manager.status(result.view.jobId)?.outcome, "cancelled");
		const childPid = Number(readFileSync(pidFile, "utf8").trim());
		assert.ok(await pidGone(childPid, 1500), "the SIGTERM-ignoring descendant is gone after shutdownAll");
		assert.equal(notices.length, 0, "shutdown suppresses notices");
	}
	finally {
		rmSync(pidFile, { force: true });
	}
});

test("a normally exiting job leaves no pending timers after shutdownAll", async () => {
	// Guard for the escalation fix: #settle deliberately leaves the SIGKILL timer armed
	// so a SIGTERM-ignoring descendant is still reaped, but a job that exits normally
	// never arms it and shutdownAll must leave nothing pending. Same setTimeout/
	// clearTimeout tracking technique as the watch timer test.
	const { manager } = makeManager({ handoffMs: 300 });
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const live = new Set<ReturnType<typeof setTimeout>>();
	try {
		globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
			const timer = realSetTimeout(...args);
			live.add(timer);
			return timer;
		}) as typeof setTimeout;
		globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
			live.delete(timer);
			return realClearTimeout(timer);
		}) as typeof clearTimeout;
		const result = await manager.run({ command: "echo done", cwd: tmpdir(), deadlineSeconds: 30 });
		assert.equal(result.inline, true);
		assert.equal(result.view.outcome, "completed");
		await manager.shutdownAll();
		assert.equal(live.size, 0, "no pending timers after shutdownAll resolves");
	}
	finally {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
	}
});

test("spawn failure surfaces as an inline error, not a notice", async () => {
	const failingSpawn: SpawnFn = () => {
		throw new Error("shell not found");
	};
	const { manager, notices } = makeManager({ spawn: failingSpawn });
	const result = await manager.run({ command: "echo hi", cwd: tmpdir(), deadlineSeconds: 5 });
	assert.equal(result.inline, true);
	assert.equal(result.view.error, "shell not found");
	assert.equal(notices.length, 0);
});

test("logs are per job and bounded reads never return the whole log", async () => {
	const { manager } = makeManager({ handoffMs: 30 });
	const detached = await manager.run({
		command: "for i in $(seq 1 5000); do echo line-$i; done",
		cwd: tmpdir(),
		deadlineSeconds: 10,
	});
	const jobId = detached.view.jobId;
	let cursor = 0;
	let chunks = 0;
	let total = 0;
	for (;;) {
		const slice = manager.output(jobId, "stdout", cursor);
		assert.ok(slice);
		if (!slice)
			break;
		assert.ok(slice.text.length <= OUTPUT_MAX_BYTES + 4);
		total += slice.text.length;
		cursor = slice.nextCursor;
		chunks += 1;
		if (!slice.hasMore)
			break;
	}
	assert.ok(chunks >= 1);
	assert.ok(total > 0);
	const tail = readLogTail(detached.view.stdoutLog, 8 * 1024, 200);
	assert.ok(tail.text.length <= 8 * 1024);
	assert.ok(tail.shownLines <= 200);
	assert.ok(manager.status(jobId)?.stdoutBytes && manager.status(jobId)!.stdoutBytes > total * 0.5);
});

test("tailExcerpt keeps the last lines within bounds", () => {
	const buffer = Buffer.from("l1\nl2\nl3\nl4\nl5\n");
	const excerpt = tailExcerpt(buffer, 1024, 3);
	assert.equal(excerpt.text, "l3\nl4\nl5");
	assert.equal(excerpt.truncated, true);
	assert.equal(excerpt.shownLines, 3);
	const small = tailExcerpt(buffer, 6, 100);
	assert.ok(small.truncated);
	const empty = tailExcerpt(Buffer.alloc(0), 100, 10);
	assert.equal(empty.text, "");
	assert.equal(empty.truncated, false);
});

test("default spawn detaches and pipes to log files", async () => {
	const jobRoot = mkdtempSync(join(tmpdir(), "zstack-spawn-test-"));
	const spawn = createDefaultSpawn();
	const stdoutLog = join(jobRoot, "stdout.log");
	const stderrLog = join(jobRoot, "stderr.log");
	const child = spawn({
		shell: SHELL,
		args: ["-c"],
		command: "echo out; echo err 1>&2",
		cwd: jobRoot,
		env: process.env as Record<string, string | undefined>,
		stdoutLog,
		stderrLog,
	});
	assert.ok(child.pid);
	await new Promise<void>((resolve, reject) => {
		child.onExit((code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
		child.onError(reject);
	});
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.match(readFileSync(stdoutLog, "utf8"), /out/);
	assert.match(readFileSync(stderrLog, "utf8"), /err/);
	child.dispose();
	rmSync(jobRoot, { recursive: true, force: true });
});