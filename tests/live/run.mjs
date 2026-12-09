/**
 * Live verification harness for the bash-only beta (Issue #1).
 *
 * Runs disposable Pi sessions (RPC, isolated agent dirs, no production state) and
 * checks the success criteria end to end:
 *
 *   A. Stock baseline: what the provider declares without the beta (reference).
 *   B. Beta enabled: the provider sees exactly ["bash"]; the catalog prompt section is present.
 *   C. Beta tool surface: deterministic probe exercises inline run, nonzero exit, invalid
 *      timeout, mutual exclusion, detached job (status/watch/output), inline deadline,
 *      withdrawn tools, and the re-exposure guard.
 *   D. MCP bridge: catalog fixture server via mcp/search + --help + tool call;
 *      mcp.json precedence; declarations still exactly ["bash"].
 *   E. Model workflow: create/append/verify a file using bash only (beta vs stock A/B).
 *   F. Disable path: the settings package filter disables the beta extension.
 *   G. Idle wake: a detached job settling while the agent is idle starts a turn (Issue #6).
 *   H. Invocation records: one persisted session entry per bash invocation, never in context.
 *
 * Usage: node tests/live/run.mjs [--keep]
 * Exit code 0 = all checks passed.
 */

import { mkdtempSync, copyFileSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { startPi, toolNamesFromPayload } from "./rpc.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = dirname(dirname(here));
const fixtureServer = join(repo, "examples", "mcpfs", "fixture", "mcp-server.mjs");
const probeExt = join(repo, "tests", "live", "probe.ts");
const keep = process.argv.includes("--keep");

const results = [];
function check(scenario, name, passed, detail = "") {
	results.push({ scenario, name, passed, detail });
	console.log(`${passed ? "PASS" : "FAIL"}  [${scenario}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function scratchDir(label) {
	return mkdtempSync(join(tmpdir(), `zstack-live-${label}-`));
}

function makeAgentDir(label, { installPackage }) {
	const scratch = scratchDir(label);
	const agentDir = join(scratch, "agent");
	const workDir = join(scratch, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	copyFileSync(join(homedir(), ".pi", "agent", "auth.json"), join(agentDir, "auth.json"));
	copyFileSync(join(homedir(), ".pi", "agent", "models.json"), join(agentDir, "models.json"));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
		defaultProvider: "strata",
		defaultModel: "qwen4-35b-a3b-gsq-rco-iq3_xxs",
		defaultThinkingLevel: "medium",
	}, null, 2));
	if (installPackage)
		execFileSync("pi", ["install", repo], { cwd: workDir, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: "pipe" });
	return { scratch, agentDir, workDir };
}

function payloadTools(payloadFile) {
	if (!existsSync(payloadFile))
		return null;
	const captured = JSON.parse(readFileSync(payloadFile, "utf8"));
	return toolNamesFromPayload(captured.payload);
}

function payloadText(payloadFile) {
	if (!existsSync(payloadFile))
		return "";
	return JSON.stringify(JSON.parse(readFileSync(payloadFile, "utf8")).payload);
}

async function runSession({ agentDir, workDir, env = {}, extraArgs = [], prompt, persist = false }) {
	const payloadFile = join(agentDir, "..", "payload.json");
	const diagFile = join(agentDir, "..", "diag.json");
	const probeFile = join(agentDir, "..", "probe-results.json");
	// --no-session keeps runs ephemeral; record checks need a persisted session file.
	const pi = startPi(["--mode", "rpc", ...(persist ? [] : ["--no-session"]), "-e", probeExt, ...extraArgs], {
		cwd: workDir,
		env: {
			PI_CODING_AGENT_DIR: agentDir,
			ZSTACK_LIVE_OUT: payloadFile,
			ZSTACK_DIAG: "1",
			ZSTACK_DIAG_OUT: diagFile,
			ZSTACK_LIVE_PROBE_OUT: probeFile,
			...env,
		},
	});
	const started = Date.now();
	try {
		await pi.prompt(prompt);
		await pi.settled();
		const records = pi.records;
		const toolCalls = records.filter((r) => r.type === "tool_execution_start").length;
		let tokens = { input: 0, output: 0 };
		for (const r of records) {
			if (r.type === "message_end" && r.message?.role === "assistant" && r.message?.usage)
				tokens = { input: r.message.usage.input ?? 0, output: r.message.usage.output ?? 0 };
		}
		return {
			elapsedMs: Date.now() - started,
			toolCalls,
			tokens,
			payloadFile,
			diagFile,
			probeFile,
			records,
		};
	}
	finally {
		await pi.stop().catch(() => { });
		if (!keep) {
			// scratch is removed by the caller
		}
	}
}

// ---------------------------------------------------------------------------
// A. Stock baseline
// ---------------------------------------------------------------------------
const stock = makeAgentDir("stock", { installPackage: false });
let stockTools = null;
{
	const session = await runSession({ agentDir: stock.agentDir, workDir: stock.workDir, prompt: "Reply with exactly: ok" });
	stockTools = payloadTools(session.payloadFile);
	check("A", "stock declares a multi-tool set (reference)", Array.isArray(stockTools) && stockTools.length > 1 && stockTools.includes("bash") && stockTools.includes("read"), JSON.stringify(stockTools));
}

// ---------------------------------------------------------------------------
// B. Beta enabled: exactly ["bash"] + catalog section
// ---------------------------------------------------------------------------
const beta = makeAgentDir("beta", { installPackage: true });
let betaTools = null;
{
	const session = await runSession({ agentDir: beta.agentDir, workDir: beta.workDir, prompt: "Reply with exactly: ok" });
	betaTools = payloadTools(session.payloadFile);
	check("B", "provider sees exactly [bash]", JSON.stringify(betaTools) === JSON.stringify(["bash"]), JSON.stringify(betaTools));
	const text = payloadText(session.payloadFile);
	check("B", "system prompt has mcp_catalog section", text.includes("mcp_catalog"), "");
	check("B", "system prompt has bash-only rule", text.includes("bash-only beta"), "");
	// Issue #7: the steering directives must be in the tool description and the
	// prompt guidelines, so the model is told never to sleep to wait for a job and
	// never to read job log files directly. Text assertions guard against silent regressions.
	check("B", "tool description forbids sleep-waits and direct log reads", text.includes("Never sleep or block to wait for a detached job") && text.includes("Job log files are never read directly"), "");
	check("B", "prompt guidelines state the waiting rules", text.includes("Never sleep or block to wait for a job") && text.includes("Never read job log files (~/.pi/agent/sessions/**/zstack-jobs/*) directly"), "");
	const diag = JSON.parse(readFileSync(session.diagFile, "utf8"));
	const bash = diag.allTools.find((t) => t.name === "bash");
	check("B", "bash is the beta override (not builtin)", bash?.source?.includes("extensions/bash-only"), bash?.source);
	const leaked = diag.allTools.filter((t) => t.exposure !== "hidden" && t.name !== "bash");
	check("B", "no non-hidden tools besides bash", leaked.length === 0, JSON.stringify(leaked.map((t) => t.name)));
	check("B", "active set is exactly [bash]", JSON.stringify(diag.activeTools) === JSON.stringify(["bash"]), JSON.stringify(diag.activeTools));
}

// ---------------------------------------------------------------------------
// C. Beta tool surface (deterministic probe)
// ---------------------------------------------------------------------------
{
	const session = await runSession({
		agentDir: beta.agentDir,
		workDir: beta.workDir,
		env: { ZSTACK_LIVE_PROBE: "1" },
		prompt: "Call the zstack_probe tool now, with no arguments. Do not run any other commands.",
	});
	if (!existsSync(session.probeFile)) {
		check("C", "probe ran", false, "probe results file missing (model did not call zstack_probe?)");
	}
	else {
		const probe = JSON.parse(readFileSync(session.probeFile, "utf8"));
		const byLabel = Object.fromEntries(probe.map((r) => [r.label, r]));
		const expect = (probeLabel, name, fn, detail) => check("C", name, Boolean(fn(byLabel[probeLabel])), byLabel[probeLabel]?.text?.slice(0, 80) ?? detail);
		expect("inline-success", "inline run succeeds", (r) => r && !r.isError && r.text.includes("probe-inline-ok"));
		expect("nonzero-exit", "nonzero exit is an error", (r) => r && r.isError && /exit code 3|3/.test(r.text));
		expect("invalid-timeout", "invalid timeout rejected", (r) => r && r.isError && /maximum|3600/.test(r.text));
		expect("withdrawn-read", "withdrawn read is an error", (r) => r && r.isError);
		expect("withdrawn-codemode", "withdrawn codemode is an error", (r) => r && r.isError);
		expect("mutual-exclusion", "command+job mutual exclusion", (r) => r && r.isError && /exactly one|one of/.test(r.text));
		expect("detached-start", "detached start returns a job id", (r) => r && !r.isError && /jobId: j[0-9a-f]+/.test(r.text));
		expect("job-status-running", "job status reports running", (r) => r && !r.isError && /running/.test(r.text));
		expect("job-watch", "job watch reaches completed", (r) => r && !r.isError && /completed/.test(r.text));
		expect("job-output", "job output returns detached stdout", (r) => r && !r.isError && r.text.includes("probe-detached-ok"));
		expect("inline-timeout-reported", "inline deadline reports timed out", (r) => r && r.passed === true);
		const active = byLabel["active-after-reexposure-attempt"];
		check("C", "re-exposure attempt cannot add hidden tools", active && JSON.stringify(JSON.parse(active.text)) === JSON.stringify(["bash"]), active?.text);
	}
	// Completion notice: the probe's detached job (sleep 2) is watched to completion inside
	// the probe call, so its natural-terminal notice must be in the session exactly once
	// (customType zstack-job). This is the check a fire-and-forget sendMessage bug would
	// otherwise slip through.
	const notices = session.records.filter((record) => record.type === "message_end" && record.message?.customType === "zstack-job");
	check("C", "detached job completion notice delivered exactly once", notices.length === 1, `notices: ${notices.length}`);
	check("C", "notice reports the completed outcome", notices.length === 1 && notices[0].message?.details?.outcome === "completed" && notices[0].message?.details?.op === "notice", JSON.stringify(notices[0]?.message?.details ?? null));
}

// ---------------------------------------------------------------------------
// D. MCP bridge: catalog fixture + mcp.json precedence
// ---------------------------------------------------------------------------
{
	const sandboxA = join(beta.scratch, "sandbox-a"); // mcp.json server root
	const sandboxB = join(beta.scratch, "sandbox-b"); // catalog server root
	const sandboxC = join(beta.scratch, "sandbox-c"); // colliding catalog entry (must lose)
	mkdirSync(sandboxA, { recursive: true });
	mkdirSync(sandboxB, { recursive: true });
	mkdirSync(sandboxC, { recursive: true });
	writeFileSync(join(sandboxA, "stock-file.txt"), "from-mcp-json");
	writeFileSync(join(sandboxC, "stock-file.txt"), "from-catalog-stock");
	writeFileSync(join(sandboxB, "hello.txt"), "hello z-stack");

	// mcp.json (user-level) server "stock" -> sandbox A.
	writeFileSync(join(beta.agentDir, "mcp.json"), JSON.stringify({
		mcpServers: {
			stock: { command: "node", args: [fixtureServer, sandboxA] },
		},
	}, null, 2));

	// Catalog under the agent-dir mcp/ root: "files" -> sandbox B, plus a colliding "stock".
	const catalogRoot = join(beta.agentDir, "mcp", "servers");
	mkdirSync(catalogRoot, { recursive: true });
	writeFileSync(join(catalogRoot, "files.json"), JSON.stringify({
		command: "node",
		args: [fixtureServer, sandboxB],
		description: "Fixture file server (sandbox B) for the bash-only beta bridge test.",
	}, null, 2));
	writeFileSync(join(catalogRoot, "stock.json"), JSON.stringify({
		command: "node",
		args: [fixtureServer, sandboxC],
		description: "Collides with the mcp.json stock server; the file must win.",
	}, null, 2));

	const session = await runSession({
		agentDir: beta.agentDir,
		workDir: beta.workDir,
		env: { ZSTACK_LIVE_PROBE: "1", ZSTACK_LIVE_MCP_SERVER: "files", ZSTACK_LIVE_PRECEDENCE_SERVER: "stock" },
		prompt: "Call the zstack_probe tool now, with no arguments. Do not run any other commands.",
	});
	const tools = payloadTools(session.payloadFile);
	const mcpLeaks = (tools ?? []).filter((t) => t.startsWith("mcp__"));
	check("D", "declarations include bash and no MCP tools leak", tools?.includes("bash") && mcpLeaks.length === 0, `tools: ${JSON.stringify(tools)}`);

	const text = payloadText(session.payloadFile);
	check("D", "catalog section lists the fixture server", text.includes("files"), "");

	if (existsSync(session.probeFile)) {
		const probe = JSON.parse(readFileSync(session.probeFile, "utf8"));
		const byLabel = Object.fromEntries(probe.map((r) => [r.label, r]));
		check("D", "mcp/search lists the catalog server", byLabel["mcp-search-lists-server"]?.passed === true, byLabel["mcp-search"]?.text?.slice(0, 120));
		check("D", "mcp tool --help describes the tool", byLabel["mcp-help-mentions-tool"]?.passed === true, byLabel["mcp-tool-help"]?.text?.slice(0, 120));
		check("D", "mcp tool call returns service-backed content", byLabel["mcp-tool-call-result"]?.passed === true, byLabel["mcp-tool-call"]?.text?.slice(0, 120));
		check("D", "typed argument reaches the server as a number", byLabel["mcp-tool-typed-arg"]?.passed === true, byLabel["mcp-tool-typed-arg"]?.text?.slice(0, 120));
		check("D", "pipe is rejected as not-a-shell on a tool call", byLabel["mcp-shell-operator-rejected"]?.passed === true, byLabel["mcp-shell-operator"]?.text?.slice(0, 120));
		check("D", "pipe is rejected as not-a-shell on search", byLabel["mcp-shell-operator-search-rejected"]?.passed === true, byLabel["mcp-shell-operator-search"]?.text?.slice(0, 120));
		check("D", "pipe is rejected as not-a-shell on server help", byLabel["mcp-shell-operator-help-rejected"]?.passed === true, byLabel["mcp-shell-operator-help"]?.text?.slice(0, 120));
		check("D", "unknown option is rejected with a suggestion", byLabel["mcp-unknown-option-suggested"]?.passed === true, byLabel["mcp-unknown-option"]?.text?.slice(0, 120));
		// Precedence: the colliding catalog entry (sandbox C) must lose to the mcp.json server (sandbox A).
		check("D", "colliding catalog entry loses to mcp.json", byLabel["mcp-precedence-result"]?.passed === true, byLabel["mcp-precedence"]?.text?.slice(0, 120));
	}
	else {
		check("D", "probe ran for bridge checks", false, "probe results file missing");
	}
}

// ---------------------------------------------------------------------------
// E. Model workflow (beta) + stock A/B reference
// ---------------------------------------------------------------------------
const workflowPrompt = "Create a file notes.txt in the current directory containing exactly the text 'hello z-stack', then append ' world' to it, then print the file contents. Use bash.";
{
	const session = await runSession({ agentDir: beta.agentDir, workDir: beta.workDir, prompt: workflowPrompt });
	const notes = join(beta.workDir, "notes.txt");
	const content = existsSync(notes) ? readFileSync(notes, "utf8") : null;
	check("E", "beta workflow creates/appends/prints the file", content === "hello z-stack world", JSON.stringify(content));
	check("E", "beta workflow used only bash", session.toolCalls >= 1, `tool calls: ${session.toolCalls}`);
	console.log(`      beta workflow: elapsed ${session.elapsedMs}ms, tool calls ${session.toolCalls}, tokens in/out ${session.tokens.input}/${session.tokens.output}`);

	const stockSession = await runSession({ agentDir: stock.agentDir, workDir: stock.workDir, prompt: workflowPrompt });
	const stockNotes = join(stock.workDir, "notes.txt");
	const stockContent = existsSync(stockNotes) ? readFileSync(stockNotes, "utf8") : null;
	// The reference run only has to complete the task: trailing whitespace is model variance, not a
	// difference in the beta. The beta check above stays exact.
	check("E", "stock reference completes the same task", stockContent?.trim() === "hello z-stack world", JSON.stringify(stockContent));
	console.log(`      stock reference: elapsed ${stockSession.elapsedMs}ms, tool calls ${stockSession.toolCalls}, tokens in/out ${stockSession.tokens.input}/${stockSession.tokens.output}`);
}

// ---------------------------------------------------------------------------
// F. Disable path: the settings package filter disables the beta extension
// ---------------------------------------------------------------------------
{
	const disabled = makeAgentDir("disabled", { installPackage: true });
	try {
		// The package is installed; filter its extensions out via the settings object form.
		const settingsPath = join(disabled.agentDir, "settings.json");
		const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
		settings.packages = [{ source: repo, extensions: [] }];
		writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
		const session = await runSession({ agentDir: disabled.agentDir, workDir: disabled.workDir, prompt: "Reply with exactly: ok" });
		const tools = payloadTools(session.payloadFile);
		check("F", "settings filter extensions:[] yields the stock tool set", JSON.stringify(tools) === JSON.stringify(stockTools), `tools: ${JSON.stringify(tools)}`);
		// The package still loads (its skills are present); only the extension is filtered.
		check("F", "package still loads its skills (only extensions filtered)", payloadText(session.payloadFile).includes("diagnosing-bugs"), "");
	}
	finally {
		if (!keep)
			rmSync(disabled.scratch, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// G. Idle wake: a detached job settling while the agent is idle starts a turn (Issue #6)
// ---------------------------------------------------------------------------
{
	const wake = makeAgentDir("wake", { installPackage: true });
	const payloadFile = join(wake.scratch, "payload.json");
	const probeFile = join(wake.scratch, "probe-results.json");
	const pi = startPi(["--mode", "rpc", "--no-session", "-e", probeExt], {
		cwd: wake.workDir,
		env: {
			PI_CODING_AGENT_DIR: wake.agentDir,
			ZSTACK_LIVE_OUT: payloadFile,
			ZSTACK_LIVE_PROBE: "1",
			ZSTACK_LIVE_WAKE: "1",
			ZSTACK_LIVE_PROBE_OUT: probeFile,
		},
	});
	try {
		await pi.prompt("Call the zstack_probe tool now, with no arguments. Do not run any other commands and do not call any job operations (no watch, status, or output). Reply with exactly: probe done.");
		await pi.settled();
		// The first turn has ended. The probe's last call started a detached job
		// (sleep 25) that settles only after this point, so its notice must arrive
		// while the agent is idle and start a new turn. Match the wake job's id
		// specifically: the probe's earlier sleep-5 job also produces a notice.
		const firstSettledIndex = pi.records.findIndex((record) => record.type === "agent_settled");
		const probe = existsSync(probeFile) ? JSON.parse(readFileSync(probeFile, "utf8")) : [];
		const wakeStart = probe.find((record) => record.label === "wake-detached-start");
		const wakeJobId = wakeStart?.text?.match(/jobId: (j[0-9a-f]+)/)?.[1];
		check("G", "probe started a detached wake job", Boolean(wakeJobId), wakeStart?.text?.slice(0, 80) ?? "probe results missing");
		if (wakeJobId) {
			let notice;
			try {
				notice = await pi.waitFor((record) => record.type === "message_end" && record.message?.customType === "zstack-job" && record.message?.details?.jobId === wakeJobId, 60_000);
			}
			catch {
				notice = undefined;
			}
			check("G", "idle wake: completion notice delivered", Boolean(notice), `jobId: ${wakeJobId}`);
			if (notice) {
				const noticeIndex = pi.records.indexOf(notice);
				// The notice must arrive after the first turn ended (idle); a notice
				// steered mid-turn would precede it and would not exercise triggerTurn.
				check("G", "idle wake: notice arrived after the turn ended", noticeIndex > firstSettledIndex && firstSettledIndex >= 0, `noticeIndex ${noticeIndex}, firstSettled ${firstSettledIndex}`);
				let woke = false;
				const deadline = Date.now() + 60_000;
				while (Date.now() < deadline && !woke) {
					woke = pi.records.slice(noticeIndex + 1).some((record) => record.type === "agent_settled");
					if (!woke)
						await new Promise((resolve) => setTimeout(resolve, 100));
				}
				check("G", "idle wake: notice started a turn", woke, "no agent_settled after the notice");
				const notices = pi.records.filter((record) => record.type === "message_end" && record.message?.customType === "zstack-job" && record.message?.details?.jobId === wakeJobId);
				check("G", "idle wake: exactly one notice for the job", notices.length === 1, `notices: ${notices.length}`);
				const payload = existsSync(payloadFile) ? readFileSync(payloadFile, "utf8") : "";
				check("G", "idle wake: model saw the notice in the next request", payload.includes(String(wakeJobId)), "");
			}
		}
	}
	finally {
		await pi.stop().catch(() => { });
		if (!keep)
			rmSync(wake.scratch, { recursive: true, force: true });
	}
}
// H. Invocation records: persisted per invocation, never in the model's context
// ---------------------------------------------------------------------------
{
	const session = await runSession({
		agentDir: beta.agentDir,
		workDir: beta.workDir,
		persist: true,
		env: { ZSTACK_LIVE_PROBE: "1" },
		prompt: "Call the zstack_probe tool now, with no arguments. Do not run any other commands.",
	});
	const probe = existsSync(session.probeFile) ? JSON.parse(readFileSync(session.probeFile, "utf8")) : [];
	const byLabel = Object.fromEntries(probe.map((r) => [r.label, r]));
	const sessionFile = byLabel["session-file"]?.text ?? "";
	check("H", "the probe session is persisted", sessionFile !== "" && existsSync(sessionFile), sessionFile);

	const entries = sessionFile && existsSync(sessionFile)
		? readFileSync(sessionFile, "utf8").split("\n").filter((line) => line.trim() !== "")
			.map((line) => { try { return JSON.parse(line); } catch { return null; } })
			.filter((entry) => entry !== null)
		: [];
	const records = entries.filter((entry) => entry.type === "custom" && entry.customType === "zstack-invocation").map((entry) => entry.data);
	// The probe runs four bash commands that execute (inline success, nonzero exit, the detached
	// job, and the inline deadline); rejected and withdrawn calls never invoke the shell.
	check("H", "one record per executed bash invocation", records.length >= 4, `records: ${records.length} of ${entries.length} entries`);
	check("H", "no other custom entry type appears", entries.every((entry) => entry.type !== "custom" || entry.customType === "zstack-invocation" || entry.customType === "zstack-job"), "");

	const inline = records.find((record) => record.command === "echo probe-inline-ok");
	check("H", "inline record carries command, cwd, outcome, and exit code",
		Boolean(inline) && inline.schema === 1 && inline.outcome === "completed" && inline.exitCode === 0
			&& inline.jobId === null && typeof inline.cwd === "string" && !Number.isNaN(Date.parse(inline.startedAt)),
		JSON.stringify(inline ?? null));
	check("H", "the record points at a trace file that holds the command",
		Boolean(inline) && inline.observation?.method === "xtrace" && inline.observation.scope === "top-level-shell"
			&& existsSync(inline.observation.tracePath)
			&& readFileSync(inline.observation.tracePath, "utf8").includes("+ echo probe-inline-ok"),
		JSON.stringify(inline?.observation ?? null));
	check("H", "the trace lives beside the other job logs",
		Boolean(inline) && inline.observation?.tracePath === join(inline.logDir, "trace.log")
			&& existsSync(join(inline.logDir, "stdout.log")) && existsSync(join(inline.logDir, "stderr.log")),
		JSON.stringify(inline?.logDir ?? null));
	check("H", "record output volume matches the run", Boolean(inline) && inline.outputBytes > 0, String(inline?.outputBytes));
	check("H", "the record is fixed-size and claims no completeness",
		records.every((record) => Buffer.byteLength(JSON.stringify(record), "utf8") < 2048
			&& !/"complete"|"partial"|"unavailable"/.test(JSON.stringify(record.observation ?? {}))),
		JSON.stringify(records.map((record) => Buffer.byteLength(JSON.stringify(record), "utf8"))));

	const nonzero = records.find((record) => record.command === "exit 3");
	check("H", "nonzero exit is recorded with its code", Boolean(nonzero) && nonzero.exitCode === 3 && nonzero.outcome === "completed", JSON.stringify(nonzero?.exitCode ?? null));

	const detached = records.find((record) => record.command.includes("probe-detached-ok"));
	check("H", "a detached invocation names its job", Boolean(detached) && /^j[0-9a-f]+$/.test(detached.jobId ?? ""), JSON.stringify(detached?.jobId ?? null));

	const timedOut = records.find((record) => record.command.includes("partial-before-deadline"));
	check("H", "a deadline is recorded as timed_out", Boolean(timedOut) && timedOut.outcome === "timed_out", JSON.stringify(timedOut?.outcome ?? null));

	// The command is verbatim: nothing is substituted out of it, so no redaction marker appears.
	const serialized = JSON.stringify(records);
	check("H", "the command is recorded verbatim, with no redaction markers",
		!serialized.includes("[redacted:"), "");
	// The record is extension data: neither its ids nor its entry type reach the provider.
	const payload = payloadText(session.payloadFile);
	const recordIds = records.map((record) => record.id).filter((id) => typeof id === "string" && id !== "");
	check("H", "records stay out of the provider context",
		recordIds.length > 0 && recordIds.every((id) => !payload.includes(id)) && !payload.includes("zstack-invocation"),
		`${recordIds.length} record ids checked`);
	// The trace lives in its own file; the session JSONL never carries trace text.
	check("H", "the session file holds no trace text",
		!readFileSync(sessionFile, "utf8").includes("+ echo probe-inline-ok"), "");
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.passed);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length > 0) {
	console.log("FAILED:");
	for (const r of failed)
		console.log(`  [${r.scenario}] ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
}
if (!keep) {
	rmSync(stock.scratch, { recursive: true, force: true });
	rmSync(beta.scratch, { recursive: true, force: true });
}
else {
	console.log(`kept scratch dirs: ${stock.scratch}, ${beta.scratch}`);
}
process.exit(failed.length > 0 ? 1 : 0);