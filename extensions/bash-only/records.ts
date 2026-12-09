/**
 * Invocation records: one fixed-size, facts-only record per bash invocation, persisted as
 * a Pi session entry and never shown to the model.
 *
 * A record points at the trace file on disk instead of embedding a parsed trace, so its
 * size never depends on how much the command printed or how long bash traced. Observation
 * comes from `bash -x` with `BASH_XTRACEFD` on a high descriptor (see `TRACE_STDIO_SLOT`),
 * which covers the top-level shell only: child bash processes are not traced, and the
 * record says so through `scope` rather than implying otherwise.
 *
 * Node-only: no Pi imports, so `tests/jobs/` can drive it directly. The record is saved
 * extension data, so it uses camelCase — pi's convention for persisted session data.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";

/** Schema version carried by every record. */
export const RECORD_SCHEMA = 1;

/** Termination status of a finalized invocation. Never `running`. */
export type RecordOutcome = "completed" | "timed_out"| "cancelled";

/**
 * How the invocation was observed. `xtrace` names the trace file and the scope it covers;
 * `none` says why nothing was observed. Neither claims more than was seen.
 */
export type RecordObservation =
	| { method: "xtrace"; scope: "top-level-shell"; tracePath: string }
	| { method: "none"; reason: string };

/** One finalized invocation, persisted as a `zstack-invocation` session entry. */
export interface InvocationRecord {
	schema: typeof RECORD_SCHEMA;
	id: string;
	/** Links the record to the tool result that produced it. */
	toolCallId: string | null;
	/** Job id for an invocation that detached; null when it returned inline. */
	jobId: string | null;
	/** The command as authored, verbatim. */
	command: string;
	cwd: string;
	/** ISO 8601. */
	startedAt: string;
	durationMs: number;
	outcome: RecordOutcome;
	/** 128 + signal for a signal death; null when nothing ran. */
	exitCode: number | null;
	/** Spawn diagnostic when nothing ran; null otherwise. */
	error: string | null;
	/** True only when the deadline hit after the shell had already exited. */
	backgroundWriters: boolean;
	/** stdout + stderr bytes observed. */
	outputBytes: number;
	/** The job's log directory: stdout.log, stderr.log, trace.log. */
	logDir: string;
	observation: RecordObservation;
}

/** True for bash itself, including versioned and Windows names. Tracing needs bash. */
export function isBashShell(shell: string): boolean {
	const name = basename(shell).toLowerCase().replace(/\.exe$/, "");
	return name === "bash" || name.endsWith("-bash");
}

/**
 * The transcript rendering of one record, as plain text: one compact line always, and the
 * logs plus a trace excerpt when the entry is expanded. `index.ts` styles these; keeping
 * the text pure means the renderer's content is testable without Pi.
 */
export function compactRecordLine(record: InvocationRecord): { marker: string; text: string } {
	const exit = record.exitCode === null ? "" : ` exit ${record.exitCode}`;
	const command = record.command.split("\n", 1)[0] ?? record.command;
	const shown = command.length > 120 ? `${command.slice(0, 117)}...` : command;
	const trace = record.observation.method === "xtrace" ? "trace: xtrace (top-level shell)" : "trace: none";
	return { marker: "$", text: `${shown} ${outcomeLabel(record)}${exit} · ${trace}` };
}

/** Detail lines for an expanded record: the log directory, the trace path, then the excerpt. */
export function detailRecordLines(record: InvocationRecord, traceLines: number): string[] {
	const lines = [`logs: ${record.logDir}`];
	if (record.observation.method === "xtrace") {
		lines.push(`trace: ${record.observation.tracePath}`);
		lines.push(...readTraceExcerpt(record.observation.tracePath, traceLines));
	}
	else {
		lines.push(`trace: none (${record.observation.reason})`);
	}
	return lines;
}

/**
 * The last `maxLines` of a trace file, bounded to `maxBytes` and aligned to a character and
 * a line boundary. Called only when an entry is expanded, and it never throws: an unreadable
 * file yields one explanatory line instead of an error.
 */
export function readTraceExcerpt(path: string, maxLines: number, maxBytes = 4096): string[] {
	let size: number;
	let buffer: Buffer;
	try {
		size = statSync(path).size;
		buffer = readRange(path, Math.max(0, size - maxBytes), Math.min(size, maxBytes));
	}
	catch (error) {
		return [`trace unavailable: ${error instanceof Error ? error.message : String(error)}`];
	}
	// A tail can begin inside a multi-byte character or mid-line: drop that partial head so
	// every shown line is whole. A single long line is kept as it is.
	let offset = 0;
	while (offset < buffer.length && (buffer[offset] & 0xc0) === 0x80)
		offset += 1;
	if (size > maxBytes) {
		const newline = buffer.indexOf(0x0a, offset);
		if (newline >= 0)
			offset = newline + 1;
	}
	const lines = buffer.subarray(offset).toString("utf8").split("\n");
	// A trailing newline produces one empty final element; it is not a shown line.
	if (lines[lines.length - 1] === "")
		lines.pop();
	return lines.slice(Math.max(0, lines.length - maxLines));
}

/** Outcome label for a record line: a deadline that hit background writers is not a clean success. */
function outcomeLabel(record: InvocationRecord): string {
	if (record.outcome === "timed_out")
		return record.backgroundWriters ? "timed out after exit" : "timed out";
	return record.outcome;
}

function readRange(path: string, start: number, length: number): Buffer {
	if (length <= 0)
		return Buffer.alloc(0);
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(length);
		return buffer.subarray(0, readSync(fd, buffer, 0, length, start));
	}
	finally {
		closeSync(fd);
	}
}
