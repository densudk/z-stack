/**
 * Shared shapes, bounds, and bounded-excerpt helpers for the bash-only beta.
 *
 * Node-only: no Pi imports, so `tests/jobs/` can import this module directly.
 * Keep it free of TypeScript features Node's type stripping cannot erase
 * (no enums, no namespaces, no parameter properties).
 */

/** Model-facing output cap, shared by inline results, job output, and MCP bridge results. */
export const OUTPUT_MAX_BYTES = 25 * 1024;
/** Line cap for the same 25 KB window (mirrors the built-in line limit). */
export const OUTPUT_MAX_LINES = 2000;
/** Small preview bounds for `status` results, distinct from the 25 KB output cap. */
export const STATUS_EXCERPT_LINES = 200;
export const STATUS_EXCERPT_BYTES = 8 * 1024;
/** Excerpt bound for completion notices. */
export const NOTICE_EXCERPT_BYTES = 2 * 1024;
/** Handoff window: a command finishing within this returns inline instead of detaching. */
export const HANDOFF_MS_DEFAULT = 3000;
/** Absolute execution deadline from start, in seconds, unless the model supplies `timeout`. */
export const DEFAULT_DEADLINE_SECONDS = 60;
/** Beta cap for model-supplied `timeout`, stricter than the built-in int32-ms cap. */
export const MAX_DEADLINE_SECONDS = 3600;
/** `watch` bounds: never blocks indefinitely. */
export const WATCH_DEFAULT_SECONDS = 30;
export const WATCH_MAX_SECONDS = 120;
/** SIGKILL grace after SIGTERM, mirroring the built-in shell tools. */
export const KILL_GRACE_MS = 5000;
/** After the shell exits, wait this long for the stdio pipes to fall idle before settling.
 * Mirrors the built-in EXIT_STDIO_GRACE_MS: a backgrounded descendant that inherits the pipes
 * keeps the job reading while it writes, and a quiet inherited handle still releases us. */
export const IDLE_GRACE_MS = 100;
/** Cap for the in-memory combined output used only by the inline handoff path. */
export const INLINE_COMBINED_MAX_BYTES = 1024 * 1024;

/**
 * Stdio slot that carries the bash trace descriptor (`BASH_XTRACEFD` points at it). Never
 * stderr, so command output is unaffected, and high enough that scripts do not reuse it: a
 * script doing `exec 3>f` would otherwise receive xtrace lines in its own file, and after
 * `exec 3>&-` they would leak to stderr.
 *
 * Verified on Linux (node 24, bash 5.3): `spawn` honours a stdio slot this high only when the
 * array is dense — a sparse `["ignore","pipe","pipe"]` with index 63 assigned drops the
 * descriptor, and bash then writes its trace to stderr. So the spawn fills the whole array.
 * 63 stays below the usual `RLIMIT_NOFILE` of 1024, and no extra fd reaches the child.
 */
export const TRACE_STDIO_SLOT = 63;

export type JobOutcome = "running" | "completed" | "timed_out" | "cancelled";
export type JobOp = "status" | "output" | "watch" | "cancel";
export type OutputStream = "stdout" | "stderr";

/** A bounded tail of a log or result buffer. */
export interface Excerpt {
	text: string;
	truncated: boolean;
	shownBytes: number;
	shownLines: number;
}

/** State of one job, as returned by job operations and completion notices. */
export interface JobView {
	jobId: string;
	command: string;
	/** running until terminal; terminal outcomes are completed, timed_out, or cancelled. */
	outcome: JobOutcome;
	/** Exit code, shell convention for signal deaths (128 + signal). Absent before exit. */
	exitCode?: number;
	timedOut: boolean;
	cancelRequested: boolean;
	elapsedMs: number;
	startedAt: number;
	/** Absolute deadline epoch ms from start; it never restarts on detach. */
	deadlineAt: number;
	deadlineSeconds: number;
	stdoutBytes: number;
	stderrBytes: number;
	stdoutLog: string;
	stderrLog: string;
	/** True once the handoff window expired and the result was returned as a job. */
	detached: boolean;
	/** Spawn failure diagnostic, when the command could not start. */
	error?: string;
}

/** Validate and resolve a model-supplied `timeout` (seconds) against the beta cap. */
export function resolveDeadlineSeconds(timeout: number | undefined): number {
	if (timeout === undefined)
		return DEFAULT_DEADLINE_SECONDS;
	if (!Number.isFinite(timeout) || timeout <= 0)
		throw new Error("Invalid timeout: must be a finite number of seconds greater than 0");
	if (timeout > MAX_DEADLINE_SECONDS)
		throw new Error(`Invalid timeout: maximum is ${MAX_DEADLINE_SECONDS} seconds`);
	return timeout;
}

/** Validate a `watch` wait bound. */
export function resolveWatchSeconds(maxWaitSeconds: number | undefined): number {
	if (maxWaitSeconds === undefined)
		return WATCH_DEFAULT_SECONDS;
	if (!Number.isFinite(maxWaitSeconds) || maxWaitSeconds <= 0)
		throw new Error("Invalid maxWaitSeconds: must be a finite number of seconds greater than 0");
	if (maxWaitSeconds > WATCH_MAX_SECONDS)
		throw new Error(`Invalid maxWaitSeconds: maximum is ${WATCH_MAX_SECONDS} seconds`);
	return maxWaitSeconds;
}

/**
 * Last `maxBytes` bytes, then last `maxLines` lines, of `buffer`. The excerpt may start
 * mid-line; callers add context when that matters. Cheap enough for previews.
 */
export function tailExcerpt(buffer: Buffer, maxBytes: number, maxLines: number): Excerpt {
	if (buffer.length === 0)
		return { text: "", truncated: false, shownBytes: 0, shownLines: 0 };
	const start = Math.max(0, buffer.length - maxBytes);
	const slice = buffer.subarray(start);
	const text = slice.toString("utf8");
	const lines = text.split("\n");
	// A trailing newline produces one empty final element; it is not a shown line.
	const effective = lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
	const shown = lines.slice(Math.max(0, effective - maxLines), effective);
	const truncated = start > 0 || effective > shown.length;
	return {
		text: shown.join("\n"),
		truncated,
		shownBytes: Buffer.byteLength(shown.join("\n"), "utf8"),
		shownLines: shown.length,
	};
}

/** Format an elapsed duration compactly for model-facing text. */
export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 100) / 10);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}