/**
 * The bash override for the bash-only beta: one tool, two independent deadlines,
 * job operations, and the MCP shell bridge — all through the same `bash` schema.
 */

import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { truncateToVisualLines } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";

import { JobManager, readLogTail, summarizeView } from "./jobs.ts";
import {
	coerceToolArgs,
	describeEntry,
	formatBridgeResult,
	formatCatalogSearch,
	loadCatalog,
	mcpServerToolPrefix,
	mcpToolName,
	parseBridgeCommand,
	type BridgeInvocation,
	type CatalogEntry,
} from "./mcp.ts";
import {
	DEFAULT_DEADLINE_SECONDS,
	MAX_DEADLINE_SECONDS,
	NOTICE_EXCERPT_BYTES,
	OUTPUT_MAX_BYTES,
	OUTPUT_MAX_LINES,
	STATUS_EXCERPT_BYTES,
	STATUS_EXCERPT_LINES,
	formatDuration,
	resolveDeadlineSeconds,
	resolveWatchSeconds,
	tailExcerpt,
	type JobOp,
	type JobOutcome,
	type OutputStream,
} from "./shapes.ts";

/** Discriminated details union; the type must stay consistent across every result. */
export type BashOnlyDetails =
	| { kind: "run"; mode: "inline" | "detached"; jobId?: string; exitCode?: number; timedOut?: boolean; cancelled?: boolean; truncated?: boolean; stdoutLog?: string; stderrLog?: string; error?: string }
	| { kind: "job"; op: JobOp | "notice"; jobId: string; outcome?: JobOutcome; exitCode?: number; timedOut?: boolean; elapsedMs?: number; stream?: OutputStream; cursor?: number; nextCursor?: number; hasMore?: boolean; truncated?: boolean }
	| { kind: "mcp"; server: string; tool?: string; query?: string; pretty?: boolean; truncated?: boolean }
	| { kind: "invalid"; message: string };

type ToolResult = { content: Array<{ type: "text"; text: string }>; details: BashOnlyDetails; isError?: boolean };

export interface BashOnlyToolOptions {
	pi: ExtensionAPI;
	/** Catalog root for MCPFS-style invocations. */
	mcpRoot: string;
	getJobs: () => JobManager | undefined;
	/** The catalog snapshot registered at session start; undefined before session_start.
	 * The bridge describes and lists only this snapshot, so catalog-file changes made
	 * mid-session do not drift what the bridge advertises or reaches. */
	getCatalog: () => ReturnType<typeof loadCatalog> | undefined;
	/** Servers the session knows: the catalog snapshot plus servers with registered tools.
	 * The bridge treats mcp/ paths as catalog-shaped only for these (plus "search" and the
	 * /tools shape); anything else runs in bash. */
	getKnownServers: () => ReadonlySet<string>;
}

const bashOnlySchema = Type.Object({
	command: Type.Optional(Type.String({
		description: "Shell command to execute. Commands finishing within about three seconds return inline; longer commands return a job id while the same process keeps running. MCP catalog invocations (mcp/...) bridge to native MCP tools.",
	})),
	timeout: Type.Optional(Type.Number({
		description: `Execution deadline in seconds from start. Default ${DEFAULT_DEADLINE_SECONDS}, maximum ${MAX_DEADLINE_SECONDS}. The deadline is absolute and does not restart when a command detaches into a job.`,
	})),
	job: Type.Optional(Type.Object({
		id: Type.String({ description: "Job id from a running result" }),
		op: StringEnum(["status", "output", "watch", "cancel"] as const),
		stream: Type.Optional(StringEnum(["stdout", "stderr"] as const)),
		cursor: Type.Optional(Type.Number({ minimum: 0, description: "Byte cursor from a previous output result" })),
		maxWaitSeconds: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Watch bound in seconds: default 30, maximum 120" })),
	})),
});

function invalidResult(message: string, details?: BashOnlyDetails): ToolResult {
	return { content: [{ type: "text", text: message }], details: details ?? { kind: "invalid", message }, isError: true };
}

function textResult(text: string, details: BashOnlyDetails, isError = false): ToolResult {
	return { content: [{ type: "text", text }], details, isError };
}

function unknownJobResult(jobId: string): ToolResult {
	return invalidResult(`Unknown job: ${jobId}. Job ids are session-scoped and not durable across Pi restarts.`);
}

/** Apply the shared output cap to model-facing text, with a pointer to the full logs.
 * `overflow` marks text the job manager already tail-truncated (inline handoff overflow);
 * the result must still report truncation and point at the full logs. */
function capOutput(text: string, stdoutLog?: string, stderrLog?: string, overflow = false): { text: string; truncated: boolean } {
	const excerpt = tailExcerpt(Buffer.from(text, "utf8"), OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES);
	if (!excerpt.truncated && !overflow)
		return { text, truncated: false };
	const note = `[Output truncated to the last ${OUTPUT_MAX_BYTES / 1024}KB / ${OUTPUT_MAX_LINES} lines.]`;
	const logs = stdoutLog ? ` Full output: ${stdoutLog}${stderrLog ? ` and ${stderrLog}` : ""}` : "";
	return { text: `${excerpt.text}\n\n${note}${logs}`, truncated: true };
}

function appendStatus(text: string, status: string): string {
	return text ? `${text}\n\n${status}` : status;
}

/** Collapsed result bound: visual lines kept from the end, mirroring the built-in bash preview. */
export const RESULT_PREVIEW_LINES = 5;

/**
 * Collapsed tool-result body: a bounded tail of visual lines (wrapping-aware, like the
 * built-in bash renderer) plus a hint naming the configured expand key. Lines are cached
 * per width; the TUI rerenders every frame.
 */
class ResultPreview implements Component {
	#header: string;
	#body: string;
	#formatHint: (hidden: number) => string;
	#cachedWidth: number | undefined;
	#cachedLines: readonly string[] | undefined;

	constructor(header: string, body: string, formatHint: (hidden: number) => string) {
		this.#header = header;
		this.#body = body;
		this.#formatHint = formatHint;
	}

	render(width: number): readonly string[] {
		if (this.#cachedLines !== undefined && this.#cachedWidth === width)
			return this.#cachedLines;
		const preview = truncateToVisualLines(this.#body, RESULT_PREVIEW_LINES, width, 0, "end");
		const lines = preview.skippedCount > 0
			? [truncateToWidth(this.#formatHint(preview.skippedCount), width, "..."), ...preview.visualLines]
			: preview.visualLines;
		this.#cachedWidth = width;
		this.#cachedLines = [truncateToWidth(this.#header, width, "..."), ...lines];
		return this.#cachedLines;
	}

	invalidate(): void {
		this.#cachedWidth = undefined;
		this.#cachedLines = undefined;
	}
}

export function createBashOnlyTool(options: BashOnlyToolOptions) {
	const { pi, mcpRoot } = options;

	async function runMode(command: string, timeout: number | undefined, signal: AbortSignal | undefined, ctx: ExtensionToolContext, toolCallId: string): Promise<ToolResult> {
		let deadlineSeconds: number;
		try {
			deadlineSeconds = resolveDeadlineSeconds(timeout);
		}
		catch (error) {
			return invalidResult(error instanceof Error ? error.message : String(error));
		}
		const jobs = options.getJobs();
		if (!jobs)
			return invalidResult("The bash tool is not ready for this session yet; retry.");
		// The tool call id links the invocation record to this result.
		const result = await jobs.run({ command, cwd: ctx.cwd, deadlineSeconds, signal, toolCallId });
		const view = result.view;
		if (result.aborted) {
			const capped = capOutput(result.output.text || "", view.stdoutLog, view.stderrLog, result.output.truncated);
			return textResult(appendStatus(capped.text, "Command aborted"), {
				kind: "run", mode: "inline", exitCode: view.exitCode, cancelled: true, truncated: capped.truncated,
				stdoutLog: view.stdoutLog, stderrLog: view.stderrLog,
			}, true);
		}
		if (!result.inline) {
			// Detached: the same process keeps running under its absolute deadline.
			const excerpt = readLogTail(view.stdoutLog, NOTICE_EXCERPT_BYTES, 100);
			const lines = [
				"status: running",
				`jobId: ${view.jobId}`,
				`deadline: ${formatDuration(view.deadlineAt - view.startedAt)} from start (absolute; does not restart)`,
				`stdout: ${view.stdoutLog} (${view.stdoutBytes} bytes)`,
				`stderr: ${view.stderrLog} (${view.stderrBytes} bytes)`,
			];
			if (excerpt.text)
				lines.push("", "--- stdout so far (tail) ---", excerpt.text);
			lines.push("", `Follow up with the same bash tool: job status/output/watch/cancel on ${view.jobId}.`);
			return textResult(lines.join("\n"), { kind: "run", mode: "detached", jobId: view.jobId });
		}
		// Inline terminal result, in the built-in's shape.
		if (view.error)
			return invalidResult(view.error, { kind: "run", mode: "inline", error: view.error });
		const capped = capOutput(result.output.text || "(no output)", view.stdoutLog, view.stderrLog, result.output.truncated);
		const details: BashOnlyDetails = {
			kind: "run", mode: "inline", exitCode: view.exitCode, timedOut: view.timedOut,
			cancelled: view.cancelRequested, truncated: capped.truncated,
			stdoutLog: view.stdoutLog, stderrLog: view.stderrLog,
		};
		if (view.outcome === "timed_out")
			return textResult(appendStatus(capped.text, `Command timed out after ${view.deadlineSeconds} seconds. Partial output is kept in ${view.stdoutLog}.`), details, true);
		if (view.cancelRequested)
			return textResult(appendStatus(capped.text, "Command cancelled"), details, true);
		if (view.exitCode !== 0)
			return textResult(appendStatus(capped.text, `Command exited with code ${view.exitCode}`), details, true);
		return textResult(capped.text, details);
	}

	async function jobOp(job: { id: string; op: JobOp; stream?: OutputStream; cursor?: number; maxWaitSeconds?: number }, signal: AbortSignal | undefined): Promise<ToolResult> {
		const jobs = options.getJobs();
		if (!jobs)
			return invalidResult("The bash tool is not ready for this session yet; retry.");
		switch (job.op) {
			case "status": {
				const view = jobs.status(job.id);
				if (!view)
					return unknownJobResult(job.id);
				const excerpt = readLogTail(view.stdoutLog, STATUS_EXCERPT_BYTES, STATUS_EXCERPT_LINES);
				const lines = [
					summarizeView(view),
					`deadline: ${formatDuration(view.deadlineAt - view.startedAt)} from start`,
					`stdout: ${view.stdoutLog} (${view.stdoutBytes} bytes)`,
					`stderr: ${view.stderrLog} (${view.stderrBytes} bytes)`,
				];
				if (view.outcome === "running")
					lines.push(`deadline expires in ${formatDuration(Math.max(0, view.deadlineAt - Date.now()))}`);
				if (excerpt.text)
					lines.push("", "--- stdout (tail) ---", excerpt.text);
				return textResult(lines.join("\n"), {
					kind: "job", op: "status", jobId: view.jobId, outcome: view.outcome,
					exitCode: view.exitCode, timedOut: view.timedOut, elapsedMs: view.elapsedMs,
				});
			}
			case "output": {
				const view = jobs.status(job.id);
				if (!view)
					return unknownJobResult(job.id);
				const stream: OutputStream = job.stream ?? "stdout";
				const cursor = job.cursor ?? 0;
				if (!Number.isFinite(cursor) || cursor < 0)
					return invalidResult("Invalid cursor: must be a number of bytes >= 0", { kind: "job", op: "output", jobId: job.id });
				const slice = jobs.output(job.id, stream, cursor);
				if (!slice)
					return unknownJobResult(job.id);
				const lines: string[] = [];
				if (slice.text)
					lines.push(slice.text);
				if (slice.hasMore)
					lines.push("", `[More ${stream} available. Next cursor: ${slice.nextCursor} (${slice.size} bytes total).]`);
				else if (view.outcome === "running")
					lines.push(`[No new ${stream} yet. Job still running; next cursor: ${slice.nextCursor} (${slice.size} bytes total).]`);
				else
					lines.push(`[End of ${stream} log (${slice.size} bytes).]`);
				return textResult(lines.join("\n"), {
					kind: "job", op: "output", jobId: job.id, outcome: view.outcome, stream,
					cursor, nextCursor: slice.nextCursor, hasMore: slice.hasMore,
					truncated: slice.size > cursor + OUTPUT_MAX_BYTES,
				});
			}
			case "watch": {
				let maxWaitMs: number;
				try {
					maxWaitMs = resolveWatchSeconds(job.maxWaitSeconds) * 1000;
				}
				catch (error) {
					return invalidResult(error instanceof Error ? error.message : String(error), { kind: "job", op: "watch", jobId: job.id });
				}
				const view = await jobs.watch(job.id, maxWaitMs, signal);
				if (!view)
					return unknownJobResult(job.id);
				if (view.outcome === "running")
					return textResult(
						`Job ${view.jobId} is still running after ${formatDuration(maxWaitMs)} of watching.\n` +
						`deadline: ${formatDuration(Math.max(0, view.deadlineAt - Date.now()))} remaining from start.\n` +
						"Do not sleep to wait — a wait command itself detaches into another job. " +
						"Watch again with job watch, or do other work and end your turn: " +
						"a completion notice wakes you when the job settles. " +
						"Read output with job output; never read job log files directly.",
						{ kind: "job", op: "watch", jobId: view.jobId, outcome: "running", elapsedMs: view.elapsedMs },
					);
				const excerpt = readLogTail(view.stdoutLog, NOTICE_EXCERPT_BYTES, 100);
				const isError = view.timedOut || (view.exitCode !== undefined && view.exitCode !== 0) || Boolean(view.error);
				const lines = [summarizeView(view), `stdout: ${view.stdoutLog}`, `stderr: ${view.stderrLog}`];
				if (excerpt.text)
					lines.push("", "--- stdout (tail) ---", excerpt.text);
				return textResult(lines.join("\n"), {
					kind: "job", op: "watch", jobId: view.jobId, outcome: view.outcome,
					exitCode: view.exitCode, timedOut: view.timedOut, elapsedMs: view.elapsedMs,
				}, isError);
			}
			case "cancel": {
				const view = await jobs.cancel(job.id);
				if (!view)
					return unknownJobResult(job.id);
				const excerpt = readLogTail(view.stdoutLog, NOTICE_EXCERPT_BYTES, 100);
				const lines = [summarizeView(view), `stdout: ${view.stdoutLog}`, `stderr: ${view.stderrLog}`];
				if (excerpt.text)
					lines.push("", "--- partial stdout ---", excerpt.text);
				return textResult(lines.join("\n"), {
					kind: "job", op: "cancel", jobId: view.jobId, outcome: view.outcome,
					exitCode: view.exitCode, timedOut: view.timedOut, elapsedMs: view.elapsedMs,
				});
			}
		}
	}

	/** Registered-tool count per catalog server: the registry is live, the catalog is not. */
	function connectedToolCounts(entries: CatalogEntry[]): Record<string, number> {
		const names = pi.getAllTools().map((tool) => tool.name);
		const counts: Record<string, number> = {};
		for (const entry of entries) {
			const prefix = mcpServerToolPrefix(entry.name);
			counts[entry.name] = names.filter((name) => name.startsWith(prefix)).length;
		}
		return counts;
	}

	/** The bridge cannot tell "connecting" from "disconnected"; point at /mcp instead of guessing. */
	const NOT_REGISTERED = "It may still be connecting, or its connection dropped. /mcp shows the connection state.";

	function serverHelp(server: string): ToolResult {
		const prefix = mcpServerToolPrefix(server);
		const tools = pi.getAllTools()
			.filter((tool) => tool.name.startsWith(prefix))
			.map((tool) => ({ name: tool.name.slice(prefix.length), description: tool.description }));
		const entry = options.getCatalog()?.entries.find((candidate) => candidate.name === server);
		const lines: string[] = [];
		if (entry)
			lines.push(describeEntry(entry));
		else if (tools.length > 0)
			lines.push(`Server "${server}" is registered for this session; its catalog entry is not in the session snapshot (catalog changes require /reload).`);
		else
			lines.push(`Server "${server}" is not registered for this session. Servers are registered at session start; catalog changes require /reload.`);
		if (tools.length > 0) {
			lines.push("", `Tools of ${server}:`);
			for (const tool of tools) {
				const firstLine = tool.description?.trim().split("\n")[0] ?? "";
				lines.push(`- ${tool.name}${firstLine ? `: ${firstLine}` : ""}`);
			}
			lines.push("", `Invoke with: mcp/${server}/tools/<tool> --name value (add --pretty for JSON).`);
		}
		else {
			lines.push("", `No tools are registered for "${server}" yet. ${NOT_REGISTERED}`);
		}
		return textResult(lines.join("\n"), { kind: "mcp", server });
	}

	function toolHelp(server: string, tool: string): ToolResult {
		const toolName = mcpToolName(server, tool);
		const registered = pi.getAllTools().find((candidate) => candidate.name === toolName);
		const lines: string[] = [];
		if (!registered) {
			lines.push(`Tool "${toolName}" is not registered. ${NOT_REGISTERED}`);
			return textResult(lines.join("\n"), { kind: "mcp", server, tool });
		}
		const firstLine = registered.description?.trim().split("\n")[0] ?? "";
		lines.push(`${toolName}${firstLine ? ` — ${firstLine}` : ""}`);
		lines.push("", "Input schema:", JSON.stringify(registered.parameters, null, 2));
		lines.push("", `Invoke with: mcp/${server}/tools/${tool} --name value (or --name=value, or one single-quoted JSON object; add --pretty for JSON output).`);
		return textResult(lines.join("\n"), { kind: "mcp", server, tool });
	}

	async function bridge(invocation: BridgeInvocation, signal: AbortSignal | undefined, ctx: ExtensionToolContext): Promise<ToolResult> {
		if (invocation.kind === "unsupported")
			return invalidResult(invocation.message);
		if (invocation.kind === "search") {
			const catalog = options.getCatalog();
			if (!catalog)
				return invalidResult("The MCP catalog is not ready for this session yet; retry.");
			const { text } = formatCatalogSearch(catalog, invocation.terms, connectedToolCounts(catalog.entries));
			return textResult(text, { kind: "mcp", server: "", query: invocation.terms.join(" ") });
		}
		if (invocation.kind === "server-help")
			return serverHelp(invocation.server);
		if (invocation.help)
			return toolHelp(invocation.server, invocation.tool);
		// Tool invocation through Pi's native MCP pipeline (tool_call/tool_result hooks,
		// annotations, isError semantics, nested-call recording).
		const toolName = mcpToolName(invocation.server, invocation.tool);
		let args: Record<string, unknown> = { ...(invocation.json ?? {}), ...invocation.args };
		const registered = pi.getAllTools().find((candidate) => candidate.name === toolName);
		if (registered) {
			// Named options are strings; the schema says which ones need real numbers or booleans.
			const coerced = coerceToolArgs(invocation.args, invocation.json, registered.parameters);
			if (coerced.error)
				return invalidResult(coerced.error);
			args = coerced.args!;
		}
		const outcome = await ctx.executeTool(toolName, args, { signal });
		const formatted = formatBridgeResult(outcome.result, outcome.isError, invocation.pretty);
		return textResult(formatted.text, {
			kind: "mcp", server: invocation.server, tool: invocation.tool,
			pretty: invocation.pretty, truncated: formatted.truncated,
		}, formatted.isError);
	}

	return {
		name: "bash",
		label: "bash (z-stack beta)",
		description: `Execute a shell command in the current working directory — the only tool in the z-stack bash-only beta. Commands finishing within about three seconds return stdout/stderr and exit status (output truncated to the last ${OUTPUT_MAX_LINES} lines or ${OUTPUT_MAX_BYTES / 1024}KB; full output stays in the job logs). Longer commands return promptly with status "running" and an opaque job id while the same process keeps running under an absolute execution deadline (default ${DEFAULT_DEADLINE_SECONDS}s from start; timeout in seconds overrides, maximum ${MAX_DEADLINE_SECONDS}s). On deadline the process group is stopped, partial output is kept, and the outcome is reported as timed_out. Use the same tool with job {id, op} where op is status, output (bounded incremental stdout/stderr via a byte cursor), watch (bounded wait, default 30s, maximum 120s), or cancel. Never sleep or block to wait for a detached job — any command over the handoff window detaches into another job; watch is the bounded wait, and between watches do other work or end the turn (a completion notice wakes you when the job settles). Job log files are never read directly — output is the bounded incremental path. Invocations under the MCP catalog root (mcp/search, mcp/<server>/tools/<tool> --help, mcp/<server>/tools/<tool> --name value) bridge to native MCP tools without exposing their schemas. Provide exactly one of command or job.`,
		promptSnippet: "Execute shell commands; commands over ~3s return a job id to watch, check, or cancel",
		promptGuidelines: [
			"Use bash for all shell and file work in this beta: inspect, edit, and verify files with shell commands — there are no separate read, edit, write, grep, find, or ls tools.",
			"Use bash with a job operation when a command detaches: job status, job output (bounded incremental stdout/stderr with a byte cursor), job watch (bounded wait), job cancel. A job keeps running under an absolute deadline (default 60s from start; timeout overrides, max 3600s). Never sleep or block to wait for a job — a wait command detaches into another job; watch is the path, and while a long job runs, do other work or end your turn (a completion notice wakes you when it settles). Never read job log files (~/.pi/agent/sessions/**/zstack-jobs/*) directly — output is the path.",
			"Reference the session environment through its variables rather than reading them: PI_SESSION_ID, PI_SESSION_FILE, PI_PROVIDER, PI_MODEL, and PI_REASONING_LEVEL are set for every command.",
			"Use bash to reach MCP servers from the catalog under mcp/: search with `mcp/search`, read a tool with `mcp/<server>/tools/<tool> --help`, then invoke it like `mcp/<server>/tools/<tool> --name value`. No mount is required, but these invocations are parsed by the bridge, not by a shell: no pipes, redirects, or && chaining, and output is already bounded to 25KB.",
		],
		parameters: bashOnlySchema,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const hasCommand = params.command !== undefined;
			const hasJob = params.job !== undefined;
			if (hasCommand === hasJob)
				return invalidResult(`Provide exactly one of \`command\` or \`job\`, not ${hasCommand && hasJob ? "both" : "neither"}.`);
			if (hasJob)
				return jobOp(params.job!, signal);
			if (!params.command!.trim())
				return invalidResult("Command is empty; provide a shell command to run.");
			const invocation = parseBridgeCommand(params.command!, mcpRoot, options.getKnownServers());
			if (invocation)
				return bridge(invocation, signal, ctx);
			return runMode(params.command!, params.timeout, signal, ctx, toolCallId);
		},
		reachesTools(input: Record<string, unknown>) {
			// Bridge invocations may name MCP servers: wait for those servers to connect
			// before the call runs (the built-in MCP extension honors reachesTools).
			const command = typeof input.command === "string" ? input.command : "";
			const invocation = parseBridgeCommand(command, mcpRoot, options.getKnownServers());
			if (invocation?.kind === "tool")
				return [mcpToolName(invocation.server, invocation.tool), invocation.server];
			if (invocation?.kind === "server-help")
				// The reach word must contain the server namespace (mcp__<server>) for the
				// built-in MCP extension to wait for a still-connecting server; the bare name does not.
				return [mcpServerToolPrefix(invocation.server), invocation.server];
			return undefined;
		},
		renderCall(args: { command?: string; job?: { id?: string; op?: string } }, theme: { fg: (color: string, text: string) => string; bold: (text: string) => string }) {
			const title = theme.fg("toolTitle", theme.bold("bash "));
			if (args.command !== undefined) {
				const firstLine = args.command.split("\n")[0] ?? "";
				const preview = firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine;
				return new Text(title + preview, 0, 0);
			}
			if (args.job)
				return new Text(title + theme.fg("muted", `job ${args.job.op ?? "?"} ${args.job.id ?? ""}`), 0, 0);
			return new Text(title, 0, 0);
		},
		renderResult(result: { details?: BashOnlyDetails; content?: Array<{ type: string; text?: string }> }, renderOptions: { expanded?: boolean }, theme: { fg: (color: string, text: string) => string }, renderContext?: { keyHint?: (keybinding: string, description: string) => string; durationMs?: number }) {
			const details = result.details;
			const text = (result.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
			if (!details || details.kind === "invalid")
				return new Text(theme.fg("error", text), 0, 0);
			// Status line: what happened, colored as before; timing appended when known.
			let status: string;
			if (details.kind === "run") {
				if (details.mode === "detached")
					status = theme.fg("warning", `running as job ${details.jobId}`);
				else {
					const state = details.timedOut ? "timed out" : details.cancelled ? "cancelled" : details.exitCode === 0 ? "done" : `exit ${details.exitCode}`;
					const color = details.exitCode === 0 && !details.timedOut && !details.cancelled ? "success" : "error";
					status = theme.fg(color, `bash: ${state}`);
				}
			}
			else if (details.kind === "job")
				status = theme.fg("muted", `job ${details.jobId}: ${details.op} → ${details.outcome ?? "?"}${details.exitCode !== undefined ? ` (exit ${details.exitCode})` : ""}`);
			else
				status = theme.fg("muted", `mcp ${details.server}${details.tool ? `/${details.tool}` : ""}`);
			if (renderContext?.durationMs !== undefined)
				status += theme.fg("muted", ` (${formatDuration(renderContext.durationMs)})`);
			if (!text.trim())
				return new Text(status, 0, 0);
			// Trim like the built-in renderer: a trailing newline would otherwise add an
			// empty visual line to the collapsed tail and skew the skipped count.
			const body = text.trim().split("\n").map((line) => theme.fg("toolOutput", line)).join("\n");
			if (renderOptions?.expanded)
				return new Text(`${status}\n${body}`, 0, 0);
			// Collapsed: bounded tail plus the configured expand key (app.tools.expand).
			const keyHint = renderContext?.keyHint ?? ((_keybinding, description) => description);
			return new ResultPreview(status, body, (hidden) => `... (${hidden} earlier lines, ${keyHint("app.tools.expand", "to expand")})`);
		},
	};
}