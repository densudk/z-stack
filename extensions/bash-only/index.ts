/**
 * z-stack bash-only beta: one tool, on by default.
 *
 * - Registers the `bash` override and withdraws every other tool (built-ins,
 *   `codemode`, `tool_search`) by re-registering it with `hidden` exposure, so the
 *   provider sees exactly `bash`.
 * - Reinforces the active set with `pi.setActiveTools(["bash"])` at session start
 *   and on MCP server changes.
 * - Loads MCP servers from the catalog under the `mcp/` root natively
 *   (`pi.registerMcpServer` with `deferred` exposure — callable only through the
 *   bash bridge, never declared, with no activation path because `tool_search` is
 *   withdrawn), and points the prompt at the catalog.
 * - Runs commands through the JobManager: ~3s handoff, absolute execution deadline,
 *   job ops, one completion notice per detached job, session-scoped cleanup.
 * - Records every command that runs through the job manager as one fixed-size session
 *   entry (`zstack-invocation`), persisted but never sent to the model; it renders in the
 *   transcript. MCP bridge calls and `job` ops are not recorded in this beta.
 *
 * Kill switch: `ZSTACK_BASH=0` makes the extension do nothing (stock Pi behavior).
 * Disable for good through Pi's settings package filter for z-stack
 * (`extensions: []` or `["!extensions/bash-only/*"]`), or run Pi without the package.
 */

import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { Type } from "typebox";
import {
	getAgentDir,
	getShellConfig,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

import { detectTraceSupport, JobManager, readLogTail, summarizeView, type JobView } from "./jobs.ts";
import { compactRecordLine, detailRecordLines, type InvocationRecord } from "./records.ts";
import { catalogSection, loadCatalog } from "./mcp.ts";
import { createBashOnlyTool } from "./tool.ts";
import { HANDOFF_MS_DEFAULT, NOTICE_EXCERPT_BYTES } from "./shapes.ts";

/** Tools withdrawn by re-registering them with `hidden` exposure (withdraw path). */
const WITHDRAWN_TOOLS = ["read", "edit", "write", "grep", "find", "ls", "powershell", "codemode", "tool_search"];

/** Prompt section tag for the MCP catalog pointer (must match /^[a-z][a-z0-9_-]*$/). */
const MCP_CATALOG_SECTION = "mcp_catalog";

/** Completion notice custom type; one message per detached job. */
const JOB_NOTICE_TYPE = "zstack-job";

/** Invocation record custom type; one durable entry per bash invocation, never sent to the model. */
const RECORD_ENTRY_TYPE = "zstack-invocation";

/** Trace lines shown when a record entry is expanded. */
const RENDERED_TRACE_LINES = 20;

/** Fallback line for a record that cannot be rendered: the transcript must never break. */
const RECORD_FALLBACK = "invocation record (could not be rendered)";

function readHandoffMs(): { ms: number; problem?: string } {
	const raw = process.env.ZSTACK_HANDOFF_MS;
	if (!raw)
		return { ms: HANDOFF_MS_DEFAULT };
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0)
		return { ms: HANDOFF_MS_DEFAULT, problem: `ZSTACK_HANDOFF_MS="${raw}" is not a positive number of milliseconds; using ${HANDOFF_MS_DEFAULT}ms` };
	return { ms: value };
}

function sessionEnv(ctx: ExtensionContext): Record<string, string | undefined> {
	// Mirror the built-in shell tools: strip inherited PI_* vars, then inject session state.
	const env: Record<string, string | undefined> = { ...process.env };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (sessionFile)
		env.PI_SESSION_FILE = sessionFile;
	const model = ctx.model;
	if (model) {
		env.PI_PROVIDER = model.provider;
		env.PI_MODEL = model.id;
	}
	if (ctx.thinkingLevel)
		env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	return env;
}

function withdrawnStub(name: string) {
	return {
		name,
		label: `${name} (withdrawn)`,
		description: `Withdrawn by the z-stack bash-only beta. Use the bash tool instead.`,
		parameters: Type.Object({}),
		exposure: "hidden" as const,
		// The built-in MCP extension warns "MCP tools are only reachable from the
		// codemode or tool_search tool, but neither is active; they cannot be called."
		// (exact warning text, verified against Pi 1.8.0) when a catalog server exists
		// and no registered tool declares reachesTools for codemode/tool_search: its
		// heuristic is tools.some(tool => tool.name === "codemode" or "tool_search" &&
		// tool.reachesTools) over the reachable set. If a Pi upgrade changes the
		// heuristic or the text, this is where the false warning reappears. The bash
		// bridge reaches MCP tools through bash, so mark the withdrawn tool_search as a
		// reaching tool: hidden exposure means activation paths ignore it and the
		// provider never sees it, so the withdrawal semantics are unchanged while the
		// false warning stays quiet.
		...(name === "tool_search" ? { reachesTools: () => "all" as const } : {}),
		async execute() {
			return {
				content: [{ type: "text", text: `${name} is withdrawn in the bash-only beta; use bash.` }],
				details: undefined,
			};
		},
	};
}

export default function (pi: ExtensionAPI) {
	// Kill switch for scripted A/B runs: do nothing, stock Pi behavior.
	if (process.env.ZSTACK_BASH === "0")
		return;

	// Records render in the transcript as durable provenance the model never sees: one compact
	// line per invocation, the log directory and a bounded trace excerpt when expanded. A record
	// that cannot be rendered falls back to one line — rendering must never break the transcript.
	pi.registerEntryRenderer<InvocationRecord>(RECORD_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		try {
			const record = entry.data;
			if (!record)
				return undefined;
			const line = compactRecordLine(record);
			box.addChild(new Text(`${theme.fg("accent", line.marker)} ${theme.fg("muted", line.text)}`, 0, 0));
			if (expanded) {
				for (const detail of detailRecordLines(record, RENDERED_TRACE_LINES))
					box.addChild(new Text(theme.fg("dim", detail), 0, 0));
			}
			return box;
		}
		catch {
			box.addChild(new Text(theme.fg("muted", RECORD_FALLBACK), 0, 0));
			return box;
		}
	});

	const mcpRoot = process.env.ZSTACK_MCP_ROOT
		? resolve(process.env.ZSTACK_MCP_ROOT)
		: join(getAgentDir(), "mcp");
	const handoff = readHandoffMs();
	let handoffProblemReported = false;

	let jobs: JobManager | undefined;
	let sessionActive = false;
	// Catalog snapshot registered at session start. The prompt section and the bridge
	// describe only this snapshot, so mid-session catalog-file changes never drift
	// what is advertised or reachable (they apply after /reload).
	let sessionCatalog: ReturnType<typeof loadCatalog> | undefined;

	// Servers this session knows: the catalog snapshot plus every server with registered
	// tools. Tool names are mcp__<server>__<tool> — the same mapping tool.ts builds server
	// prefixes from (mcpServerToolPrefix) — so the server part is recovered from each
	// registered tool name. Servers can be reachable without a catalog entry: an mcp.json
	// server wins over a same-named catalog entry and is known only through its tools.
	// Before session_start the set is empty; mcp/search still works.
	function knownServers(): ReadonlySet<string> {
		const servers = new Set<string>();
		for (const entry of sessionCatalog?.entries ?? [])
			servers.add(entry.name);
		for (const tool of pi.getAllTools()) {
			if (!tool.name.startsWith("mcp__"))
				continue;
			const body = tool.name.slice("mcp__".length);
			const separator = body.indexOf("__");
			if (separator > 0)
				servers.add(body.slice(0, separator));
		}
		return servers;
	}

	function notifyCompletion(view: JobView): void {
		const excerpt = readLogTail(view.stdoutLog, NOTICE_EXCERPT_BYTES, 50);
		const lines = [summarizeView(view), `stdout: ${view.stdoutLog}`, `stderr: ${view.stderrLog}`];
		if (excerpt.text)
			lines.push("", excerpt.text);
		// One notice per job, shown once in the session; delivered at the next safe
		// request boundary. triggerTurn: true wakes an idle agent (the usual case: the
		// model handed off a long command and ended its turn) so it can act on the
		// result without polling; a job settling mid-stream is steered as before,
		// because triggerTurn only applies while idle, so delivery stays exactly once.
		// pi.sendMessage() is fire-and-forget (it returns void; the runtime reports
		// delivery failures itself), so there is nothing to .catch() on its result.
		// A synchronous throw (e.g. during teardown) must not corrupt job state; the
		// terminal result stays readable via status.
		try {
			pi.sendMessage(
				{
					customType: JOB_NOTICE_TYPE,
					content: lines.join("\n"),
					display: true,
					details: {
						kind: "job", op: "notice", jobId: view.jobId, outcome: view.outcome,
						exitCode: view.exitCode, timedOut: view.timedOut, elapsedMs: view.elapsedMs,
					},
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		}
		catch {
			// The terminal result stays readable via status.
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		sessionActive = true;
		// Report an invalid ZSTACK_HANDOFF_MS once instead of silently ignoring it.
		if (handoff.problem && !handoffProblemReported) {
			handoffProblemReported = true;
			ctx.ui.notify(handoff.problem, "warning");
		}
		// 1. The bash override replaces the built-in bash.
		pi.registerTool(createBashOnlyTool({ pi, mcpRoot, getJobs: () => jobs, getCatalog: () => sessionCatalog, getKnownServers: () => knownServers() }));
		// 2. Withdraw everything else: tools cannot be unregistered, so re-register
		//    each other tool with hidden exposure (the documented withdraw path).
		const present = new Set(pi.getAllTools().map((tool) => tool.name));
		for (const name of WITHDRAWN_TOOLS) {
			if (present.has(name))
				pi.registerTool(withdrawnStub(name));
		}
		// 3. Reinforce: the active set is exactly bash. Hidden tools are ignored by
		//    setActiveTools, so --tools/defaultTools cannot re-expose them.
		pi.setActiveTools(["bash"]);

		// 4. Load catalog servers natively. The built-in MCP support registers mcp.json
		//    servers in its own (earlier, load-order-first) session_start handler, so a
		//    same-named catalog entry loses to the file: Pi connects the mcp.json server and
		//    marks the registered entry overridden (visible via /mcp). registerMcpServer only
		//    throws for extension-registry ownership or a clash with another registered name,
		//    which we surface as a catalog problem. Deferred exposure keeps catalog tools out
		//    of declarations and out of every activation path (tool_search is withdrawn);
		//    they are bridge-callable only.
		const catalog = loadCatalog(mcpRoot);
		sessionCatalog = catalog;
		const registrationErrors: string[] = [];
		for (const entry of catalog.entries) {
			try {
				pi.registerMcpServer(entry.name, { ...entry.config, exposure: "deferred" });
			}
			catch (error) {
				registrationErrors.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		// Session-scoped job manager: jobs live under the session directory.
		const sessionDir = ctx.sessionManager.getSessionDir();
		const sessionId = ctx.sessionManager.getSessionId();
		const jobRoot = sessionDir
			? join(sessionDir, "zstack-jobs")
			: join(tmpdir(), "pi-zstack-jobs", sessionId);
		const shellConfig = getShellConfig();
		// One async version probe per shell per session, resolved before the first command: bash
		// older than 4.1 writes xtrace to stderr, so tracing there would change command output.
		const tracing = await detectTraceSupport(shellConfig.shell, shellConfig.args);
		jobs = new JobManager({
			jobRoot,
			shell: shellConfig.shell,
			shellArgs: shellConfig.args,
			env: () => sessionEnv(ctx),
			tracing,
			handoffMs: handoff.ms,
			onNaturalTerminal: notifyCompletion,
			// One record per invocation, persisted as a session entry and never sent to the
			// model. A failing sink is reported once per session; the command still succeeds.
			recordSink: (record) => pi.appendEntry(RECORD_ENTRY_TYPE, record),
			onRecordError: (error) => {
				ctx.ui.notify(`z-stack bash-only beta: an invocation record could not be saved (${error instanceof Error ? error.message : String(error)})`, "warning");
			},
		});

		const problems = [...catalog.errors, ...registrationErrors];
		if (problems.length > 0)
			ctx.ui.notify(`z-stack bash-only beta MCP catalog problems:\n- ${problems.join("\n- ")}`, "warning");
	});

	// Late MCP connections must not slip tools into the active set. The built-in MCP
	// extension handles this event first (load order); its codemode/tool_search
	// activation attempts target the withdrawn hidden stubs and are no-ops.
	pi.on("mcp_servers_change", async () => {
		if (sessionActive)
			pi.setActiveTools(["bash"]);
	});

	// Point the model at the catalog. The mcp_servers section (set by the built-in MCP
	// extension, which runs earlier in load order) may exist this turn; append a bridge
	// line when it does. Our section stands alone otherwise.
	pi.on("before_agent_start", async (event) => {
		const { sections } = event.systemPromptOptions;
		// Render from the session snapshot, never from disk: before_agent_start runs every
		// turn, and a disk re-read would advertise catalog entries this session never
		// registered (added mid-session) or still reach (removed mid-session).
		const catalog = sessionCatalog;
		// session_start always precedes before_agent_start, but if it somehow has not run
		// yet there is no snapshot to describe: leave the section unset rather than
		// advertising a catalog this session never registered.
		if (!catalog)
			return;
		sections[MCP_CATALOG_SECTION] = catalogSection(mcpRoot, catalog);
		const serversSection = sections["mcp_servers"];
		if (typeof serversSection === "string" && catalog.entries.length > 0)
			sections["mcp_servers"] = `${serversSection}\nCatalog servers under ${mcpRoot} are reachable from bash, but mcp/... invocations are parsed by the bridge, not by a shell: no pipes, redirects, or && chaining. Search with mcp/search, read a tool with --help, then invoke it.`;
	});

	pi.on("session_shutdown", async () => {
		sessionActive = false;
		const manager = jobs;
		jobs = undefined;
		// Kill every running job group; idempotent across quit/reload/new/resume/fork.
		await manager?.shutdownAll();
	});
}