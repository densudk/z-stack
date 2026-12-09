/**
 * Probe extension for live bash-only-beta verification (not shipped behavior).
 *
 * - Captures the provider request payload (the tool declarations the provider sees)
 *   to ZSTACK_LIVE_OUT on every request.
 * - With ZSTACK_LIVE_PROBE=1, registers an active `zstack_probe` tool that
 *   deterministically exercises the beta tool surface through ctx.executeTool and
 *   writes results to ZSTACK_LIVE_PROBE_OUT.
 * - With ZSTACK_LIVE_MCP_SERVER=<name>, also exercises the MCP bridge
 *   (catalog search + one tool invocation).
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HANDOFF_MS_DEFAULT } from "../../extensions/bash-only/shapes.ts";

/** The handoff window the extension will actually use (ZSTACK_HANDOFF_MS overrides the default). */
function effectiveHandoffMs(): number {
	const raw = process.env.ZSTACK_HANDOFF_MS;
	if (!raw)
		return HANDOFF_MS_DEFAULT;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0)
		return HANDOFF_MS_DEFAULT;
	return value;
}

const OUT = process.env.ZSTACK_LIVE_OUT;
const PROBE_OUT = process.env.ZSTACK_LIVE_PROBE_OUT ?? "/tmp/zstack-probe-results.json";
const MCP_SERVER = process.env.ZSTACK_LIVE_MCP_SERVER;

type Block = { type: string; text?: string };

function textOf(result: { content?: Block[] }): string {
	return (result.content ?? [])
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

export default function (pi: ExtensionAPI) {
	let requestCount = 0;
	const writeDiag = () => {
		if (process.env.ZSTACK_DIAG !== "1")
			return;
		const diag = {
			allTools: pi.getAllTools().map((tool) => ({ name: tool.name, exposure: tool.exposure, source: tool.sourceInfo?.path })),
			activeTools: pi.getActiveTools(),
		};
		writeFileSync(process.env.ZSTACK_DIAG_OUT ?? "/tmp/zstack-diag.json", JSON.stringify(diag, null, 2));
	};
	if (OUT) {
		pi.on("before_provider_request", async (event) => {
			requestCount += 1;
			writeFileSync(OUT, JSON.stringify({ requestCount, payload: event.payload }, null, 2));
			writeDiag();
		});
	}
	if (process.env.ZSTACK_LIVE_PROBE !== "1")
		return;

	// The beta forces the active set to ["bash"], which would deactivate this test tool.
	// Re-assert it each turn (before_agent_start runs after every session_start handler),
	// so the model can invoke the probe. Test-harness only; not shipped behavior.
	pi.on("before_agent_start", async () => {
		const active = pi.getActiveTools();
		if (!active.includes("zstack_probe"))
			pi.setActiveTools([...active, "zstack_probe"]);
	});

	pi.registerTool({
		name: "zstack_probe",
		label: "zstack probe",
		description: "Deterministic checks of the bash-only beta tool surface. Invoke with no arguments.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
			const results: Array<Record<string, unknown>> = [];
			const call = async (label: string, name: string, args: unknown): Promise<{ isError: boolean; text: string }> => {
				const outcome = await ctx.executeTool(name, args, { signal });
				const text = textOf(outcome.result);
				results.push({ label, isError: outcome.isError, text: text.slice(0, 800), details: outcome.result.details });
				return { isError: outcome.isError, text };
			};

			await call("inline-success", "bash", { command: "echo probe-inline-ok" });
			await call("nonzero-exit", "bash", { command: "exit 3" });

			// SC7: an mcp/... path that is not a catalog call runs as a shell command
			// (only paths naming a server or the "search" operation stay catalog-shaped).
			const pyPath = await call("mcp-path-runs-as-shell", "bash", { command: "mcp/missing-server.py" });
			results.push({ label: "mcp-path-runs-as-shell", passed: pyPath.isError && /No such file|command not found/.test(pyPath.text) && !/Invalid server name/.test(pyPath.text), text: pyPath.text.slice(0, 160) });
			const blank = await call("blank-command", "bash", { command: "   " });
			results.push({ label: "blank-command-rejected", passed: blank.isError && /empty/i.test(blank.text), text: blank.text.slice(0, 160) });
			await call("invalid-timeout", "bash", { command: "true", timeout: 99999 });
			await call("withdrawn-read", "read", { path: "whatever" });
			await call("withdrawn-codemode", "codemode", {});
			await call("mutual-exclusion", "bash", { command: "true", job: { id: "j000000000000", op: "status" } });

			// Detached job flow: handoff, status, watch, bounded output. The command must outlive
			// the handoff window the extension will actually use — the shipped default, or the
			// operator's ZSTACK_HANDOFF_MS — so widening the window cannot silently turn this
			// check into an inline run again.
			const detachedCommand = `sleep ${Math.ceil(effectiveHandoffMs() / 1000) + 2}; echo probe-detached-ok`;
			const detached = await call("detached-start", "bash", { command: detachedCommand });
			const jobId = detached.text.match(/jobId: (j[0-9a-f]+)/)?.[1];
			if (jobId) {
				await call("job-status-running", "bash", { job: { id: jobId, op: "status" } });
				const watched = await call("job-watch", "bash", { job: { id: jobId, op: "watch", maxWaitSeconds: 10 } });
				await call("job-output", "bash", { job: { id: jobId, op: "output", stream: "stdout", cursor: 0 } });
				results.push({ label: "job-watch-completed", passed: /completed/.test(watched.text) });
			}
			else {
				results.push({ label: "detached-start", passed: false, note: "no job id in result" });
			}

			// Deadline: fires before the handoff window, inline timed_out.
			const timedOut = await call("inline-timeout", "bash", { command: "echo partial-before-deadline; sleep 30", timeout: 0.2 });
			results.push({ label: "inline-timeout-reported", passed: timedOut.isError && /timed out/.test(timedOut.text) });

			// Active-set reinforcement: hidden tools cannot be re-exposed.
			pi.setActiveTools(["bash", "read", "codemode"]);
			results.push({ label: "active-after-reexposure-attempt", text: JSON.stringify(pi.getActiveTools()) });

			// Wake check (Issue #6): start a detached job that settles only after this
			// probe call returns and the model's turn ends, so the completion notice
			// must be delivered while the agent is idle and start a turn.
			if (process.env.ZSTACK_LIVE_WAKE === "1") {
				const started = await call("wake-detached-start", "bash", { command: "sleep 25; echo wake-ok" });
				results.push({ label: "wake-detached-started", passed: /jobId: j[0-9a-f]+/.test(started.text), text: started.text.slice(0, 200) });
			}

			// MCP bridge, when a catalog server is configured for this run.
			if (MCP_SERVER) {
				const search = await call("mcp-search", "bash", { command: "mcp/search" });
				results.push({ label: "mcp-search-lists-server", passed: search.text.includes(MCP_SERVER) });
				const help = await call("mcp-tool-help", "bash", { command: `mcp/${MCP_SERVER}/tools/read_text_file --help` });
				results.push({ label: "mcp-help-mentions-tool", passed: /read_text_file/.test(help.text) && /Input schema|Invoke with/.test(help.text) && !/Validation failed/.test(help.text) });
				const invoked = await call("mcp-tool-call", "bash", { command: `mcp/${MCP_SERVER}/tools/read_text_file --path hello.txt` });
				results.push({ label: "mcp-tool-call-result", passed: !invoked.isError && /hello z-stack|probe/.test(invoked.text), text: invoked.text.slice(0, 300) });

				// Typed arguments: the fixture rejects a non-number "times", so "hihihi" proves
				// --times 3 arrived as the number 3 rather than the string "3".
				const typed = await call("mcp-tool-typed-arg", "bash", { command: `mcp/${MCP_SERVER}/tools/repeat_text --text hi --times 3` });
				results.push({ label: "mcp-tool-typed-arg", passed: !typed.isError && /hihihi/.test(typed.text), text: typed.text.slice(0, 200) });

				// Shell syntax: rejected with a plain explanation on every bridge path.
				const piped = await call("mcp-shell-operator", "bash", { command: `mcp/${MCP_SERVER}/tools/read_text_file --path hello.txt | head -1` });
				results.push({ label: "mcp-shell-operator-rejected", passed: piped.isError && /not a shell/.test(piped.text) && !/not valid JSON/.test(piped.text), text: piped.text.slice(0, 200) });
				const pipedSearch = await call("mcp-shell-operator-search", "bash", { command: "mcp/search | head -2" });
				results.push({ label: "mcp-shell-operator-search-rejected", passed: pipedSearch.isError && /not a shell/.test(pipedSearch.text), text: pipedSearch.text.slice(0, 200) });
				const pipedHelp = await call("mcp-shell-operator-help", "bash", { command: `mcp/${MCP_SERVER} --help | head -2` });
				results.push({ label: "mcp-shell-operator-help-rejected", passed: pipedHelp.isError && /not a shell/.test(pipedHelp.text), text: pipedHelp.text.slice(0, 200) });

				// Unknown option: closed schema rejects it and suggests the real name.
				const typo = await call("mcp-unknown-option", "bash", { command: `mcp/${MCP_SERVER}/tools/repeat_text --text hi --tims 3` });
				results.push({ label: "mcp-unknown-option-suggested", passed: typo.isError && /did you mean --times/.test(typo.text), text: typo.text.slice(0, 200) });
			}

			// Precedence: a colliding catalog entry must lose to the mcp.json server. The colliding
			// catalog entry points at a distinct sandbox, so the returned content discriminates which won.
			const precedenceServer = process.env.ZSTACK_LIVE_PRECEDENCE_SERVER;
			if (precedenceServer) {
				const prec = await call("mcp-precedence", "bash", { command: `mcp/${precedenceServer}/tools/read_text_file --path stock-file.txt` });
				results.push({ label: "mcp-precedence-result", passed: !prec.isError && /from-mcp-json/.test(prec.text), text: prec.text.slice(0, 200) });
			}

			// SC4 drift: apply the mid-session catalog change inside this turn, then verify the
			// session snapshot is unaffected. The catalog is read once at session start: a server
			// removed from disk stays reachable, one added mid-session stays unreachable, and
			// search keeps listing the snapshot.
			const driftCatalog = process.env.ZSTACK_LIVE_DRIFT_CATALOG;
			if (driftCatalog && MCP_SERVER) {
				const filesEntry = join(driftCatalog, `${MCP_SERVER}.json`);
				if (existsSync(filesEntry)) {
					const config = JSON.parse(readFileSync(filesEntry, "utf8"));
					rmSync(filesEntry);
					writeFileSync(join(driftCatalog, "extra.json"), JSON.stringify({
						...config,
						description: "Drift-added server; must stay unreachable and unadvertised this session.",
					}, null, 2));
					const removed = await call("drift-removed-call", "bash", { command: `mcp/${MCP_SERVER}/tools/read_text_file --path hello.txt` });
					results.push({ label: "drift-removed-still-callable", passed: !removed.isError && /hello z-stack/.test(removed.text), text: removed.text.slice(0, 200) });
					const added = await call("drift-added-call", "bash", { command: "mcp/extra/tools/read_text_file --path hello.txt" });
					results.push({ label: "drift-added-not-callable", passed: added.isError, text: added.text.slice(0, 200) });
					const searched = await call("drift-search", "bash", { command: "mcp/search" });
					results.push({ label: "drift-search-snapshot", passed: searched.text.includes(`${MCP_SERVER}:`) && !searched.text.includes("extra:"), text: searched.text.slice(0, 200) });
				}
			}

			// Invocation records are persisted as session entries; report the session file so the
			// harness can read them back (an ephemeral session has none).
			results.push({ label: "session-file", text: ctx.sessionManager.getSessionFile() ?? "" });

			writeFileSync(PROBE_OUT, JSON.stringify(results, null, 2));
			return {
				content: [{ type: "text", text: `zstack_probe ran ${results.length} checks; results written to ${PROBE_OUT}` }],
				details: { checks: results.length },
			};
		},
	});
}