/**
 * JobManager: detached command execution with an absolute deadline, per-job log
 * files, and job operations (status/output/watch/cancel) for the bash-only beta.
 *
 * Node-only: no Pi imports, so `tests/jobs/` can import and drive it directly.
 * Injectable `spawn`, `now`, and `randomId` keep scenario tests deterministic;
 * short real clock values (handoff/deadline/grace in ms) are injected per test.
 * Keep it free of TypeScript features Node's type stripping cannot erase.
 */

import { spawn } from "node:child_process";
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
	formatDuration,
	tailExcerpt,
	type Excerpt,
	type JobOutcome,
	type JobView,
	type OutputStream,
} from "./shapes.ts";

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
}

export interface SpawnRequest {
	shell: string;
	args: string[];
	command: string;
	cwd: string;
	env: Record<string, string | undefined>;
	stdoutLog: string;
	stderrLog: string;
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
}

export interface StartParams {
	command: string;
	cwd: string;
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
		const child = spawn(request.shell, [...request.args, request.command], {
			cwd: request.cwd,
			detached: process.platform !== "win32",
			env: request.env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let disposed = false;
		const dispose = () => {
			if (disposed)
				return;
			disposed = true;
			stdoutStream.destroy();
			stderrStream.destroy();
		};
		child.stdout?.pipe(stdoutStream);
		child.stderr?.pipe(stderrStream);
		return {
			pid: child.pid,
			stdout: child.stdout,
			stderr: child.stderr,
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
	stdoutLog: string;
	stderrLog: string;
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

	/** Wait until terminal or `maxWaitMs`, whichever comes first. Aborts return the current state.
	 * The bounded-wait timer and the abort listener are cleaned up when the call returns. */
	async watch(jobId: string, maxWaitMs: number, signal?: AbortSignal): Promise<JobView | undefined> {
		const job = this.#jobs.get(jobId);
		if (!job)
			return undefined;
		if (job.outcome !== "running")
			return this.view(job);
		return await new Promise<JobView>((resolve) => {
			let timer: NodeJS.Timeout | undefined;
			const cleanup = () => {
				if (timer) {
					clearTimeout(timer);
					timer = undefined;
				}
				signal?.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				cleanup();
				resolve(this.view(job));
			};
			timer = setTimeout(() => {
				cleanup();
				resolve(this.view(job));
			}, maxWaitMs);
			if (signal) {
				if (signal.aborted) {
					cleanup();
					resolve(this.view(job));
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}
			job.settledPromise.then((view) => {
				cleanup();
				resolve(view);
			});
		});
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
			// Wait for terminal state and closed stdio: a settled job whose group still
			// holds the pipes (a SIGTERM-ignoring descendant) is only done once the
			// SIGKILL escalation lands and the pipes reach EOF.
			if (targets.every((job) => job.outcome !== "running" && job.stdioClosed))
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
			stdoutLog: `${dir}/stdout.log`,
			stderrLog: `${dir}/stderr.log`,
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
			settledPromise,
			settle: resolveSettle,
		};
		this.#jobs.set(id, job);
		// Absolute deadline from start; it does not restart when the call detaches.
		job.deadlineTimer = setTimeout(() => {
			if (job.outcome !== "running")
				return;
			job.timedOut = true;
			this.#killGroup(job);
		}, Math.max(0, job.deadlineAt - this.#now()));
		try {
			const shelling = this.#spawn({
				shell: this.#options.shell,
				args: this.#options.shellArgs,
				command: params.command,
				cwd: params.cwd,
				env: typeof this.#options.env === "function" ? this.#options.env() : this.#options.env,
				stdoutLog: job.stdoutLog,
				stderrLog: job.stderrLog,
			});
			job.shelling = shelling;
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
			job.combined.push(chunk);
			job.combinedBytes += chunk.length;
			if (job.combinedBytes <= INLINE_COMBINED_MAX_BYTES)
				return;
			job.combinedOverflow = true;
			// Keep the newest bytes within the cap so the tail excerpt shows the end of the
			// output, not its beginning: drop whole oldest chunks first, then trim an
			// oversized single chunk to its last INLINE_COMBINED_MAX_BYTES bytes.
			while (job.combined.length > 1 && job.combinedBytes > INLINE_COMBINED_MAX_BYTES)
				job.combinedBytes -= job.combined.shift()?.length ?? 0;
			if (job.combinedBytes > INLINE_COMBINED_MAX_BYTES) {
				const last = job.combined[job.combined.length - 1];
				job.combined = [Buffer.from(last.subarray(last.length - INLINE_COMBINED_MAX_BYTES))];
				job.combinedBytes = INLINE_COMBINED_MAX_BYTES;
			}
		};
		shelling.stdout?.on("data", onData);
		shelling.stderr?.on("data", onData);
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
		if (job.stdoutEof && job.stderrEof)
			job.stdioClosed = true;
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
		// The SIGKILL escalation is deliberately left armed: a backgrounded
		// descendant that ignores SIGTERM can still hold the pipes after the job
		// settles. The timer fires once after the grace and clears itself.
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
				// Escalate even when the job already settled: a backgrounded descendant that
				// ignores SIGTERM can still hold the pipes, and shutdownAll relies on this
				// escalation to reap it. #settle leaves this timer armed instead of cancelling
				// it, so the escalation always fires once after the grace; the callback clears
				// the handle, so nothing stays pending beyond it. Killing a dead group is a
				// no-op.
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