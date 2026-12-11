import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));

// A local provider captures real tool declarations and issues scripted calls, without credentials.
async function probe(t, { mcp = false, extraArgs = [] } = {}) {
	const scratch = await mkdtemp(join(tmpdir(), "zstack-tool-modes-"));
	let child;
	const agentDir = join(scratch, "agent");
	await mkdir(agentDir);
	await mkdir(join(scratch, "mcp"));
	await writeFile(join(scratch, "mcp", "search"), "#!/bin/sh\nprintf 'ordinary shell command\\n'\n", { mode: 0o755 });

	const requests = [];
	let nextCalls = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req)
			body += chunk;
		requests.push(JSON.parse(body));
		const calls = nextCalls.map(([name, args], index) => ({
			index,
			id: `call_${requests.length}_${index}`,
			type: "function",
			function: { name, arguments: JSON.stringify(args) },
		}));
		nextCalls = [];
		const delta = calls.length ? { tool_calls: calls } : { content: "Done" };
		const chunk = (delta, finish_reason) => JSON.stringify({
			id: "chatcmpl-fixture", object: "chat.completion.chunk", model: "fixture",
			choices: [{ index: 0, delta, finish_reason }],
		});
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.end(`data: ${chunk({ role: "assistant", ...delta }, null)}\n\ndata: ${chunk({}, calls.length ? "tool_calls" : "stop")}\n\ndata: [DONE]\n\n`);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		if (child?.pid && child.exitCode === null && child.signalCode === null) {
			const stopped = once(child, "exit");
			child.stdin.end();
			child.kill();
			await stopped;
		}
		server.close();
		server.closeAllConnections();
		await rm(scratch, { recursive: true, force: true });
	});
	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: {
		api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture" }],
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
	} } }));
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [repo] }));
	const args = ["--agent-dir", agentDir, "--model", "fixture/fixture", "--mode", "rpc", "--no-session", "--offline", "--no-approve", ...extraArgs];
	if (mcp) {
		await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { fixture: {
			command: process.execPath, args: [fileURLToPath(new URL("./mcp-fixture.mjs", import.meta.url))],
			exposure: "deferred", toolExposure: { echo_direct: "direct" },
		} } }));
		const custom = join(scratch, "custom.ts");
		await writeFile(custom, `
import { Type } from "typebox";
export default (pi) => {
	pi.on("before_agent_start", ({ systemPromptOptions }) => {
		systemPromptOptions.sections.fixture_registration = pi.getAllTools()
			.find((tool) => tool.name === "codemode")?.sourceInfo.path ?? "missing";
	});
	for (const [name, exposure] of [["fixture_custom", "direct"], ["fixture_model_only", "model-only"]]) {
		pi.registerTool({
			name, label: name, description: "Custom fixture tool", exposure,
			defaultActive: name !== "fixture_custom", parameters: Type.Object({}),
			async execute() { return { content: [{ type: "text", text: "custom fixture result" }] }; },
		});
	}
};
`);
		args.push("-e", custom);
	}

	child = spawn("pi", args, { cwd: scratch, stdio: ["pipe", "pipe", "pipe"] });
	await once(child, "spawn");
	const records = [];
	const received = new EventEmitter();
	let buffer = "";
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
	child.stdout.setEncoding("utf8").on("data", (text) => {
		buffer += text;
		const lines = buffer.split("\n");
		buffer = lines.pop();
		for (const line of lines)
			records.push(JSON.parse(line));
		received.emit("data");
	});
	async function waitFor(match, start) {
		const signal = AbortSignal.timeout(15_000);
		let record;
		while (!(record = records.slice(start).find(match))) {
			try {
				await once(received, "data", { signal });
			} catch (error) {
				throw new Error(`Timed out waiting for Pi: ${stderr}`, { cause: error });
			}
		}
		return record;
	}
	let id = 0;
	return async (message, calls = []) => {
		nextCalls = calls;
		const start = records.length;
		const requestStart = requests.length;
		const promptId = String(++id);
		child.stdin.write(`${JSON.stringify({ id: promptId, type: "prompt", message })}\n`);
		const response = await waitFor((r) => r.type === "response" && r.id === promptId, start);
		assert.equal(response.success, true, response.error);
		if (message.startsWith("/")) {
			assert.equal(response.data.disposition, "handled", `${message} should be a local toggle`);
			return;
		}
		await waitFor((r) => r.type === "agent_settled", start);
		const turnRequests = requests.slice(requestStart);
		assert.ok(turnRequests.length, "Pi contacted the fixture provider");
		return {
			requests: turnRequests,
			results: records.slice(start).filter((r) => r.type === "tool_execution_end" && !r.parentToolCallId),
		};
	};
}

const text = (result) => result.result.content.map((block) => block.text).join("\n");
const declarations = (request) => request.tools.map((tool) => tool.function);
const names = (request) => declarations(request).map((tool) => tool.name).sort();
const defaults = ["bash", "edit", "read", "write"];

test("both toggles start off; Bash-only uses stock Bash and toggles back to normal", async (t) => {
	const prompt = await probe(t);
	const normal = await prompt("Check defaults.");
	assert.deepEqual(names(normal.requests[0]), defaults);
	await prompt("/bash-only");
	const { requests } = await prompt("Check the shell.");
	const tools = declarations(requests[0]);
	assert.deepEqual(tools.map((tool) => tool.name), ["bash"]);
	assert.deepEqual(Object.keys(tools[0].parameters.properties).sort(), ["command", "timeout"]);
	assert.deepEqual(tools[0].parameters.required, ["command"]);
	await prompt("/bash-only");
	const restored = await prompt("Check the restored defaults.");
	assert.deepEqual(names(restored.requests[0]), defaults);
});

test("Bash-only still executes shell paths, waits for completion, and reports errors", async (t) => {
	const prompt = await probe(t);
	await prompt("/bash-only");
	const { results } = await prompt("Run the shell checks.", [
		["bash", { command: "sleep 3.2; printf 'finished\\n'" }],
		["bash", { command: "mcp/search | tr '[:lower:]' '[:upper:]'" }],
		["bash", { command: "printf 'stderr marker\\n' >&2; exit 3" }],
		["bash", { command: "printf 'partial output\\n'; sleep 10", timeout: 0.3 }],
	]);
	assert.equal(results.length, 4);
	const [slow, mcp, failed, timedOut] = [0, 1, 2, 3].map((index) => results.find((result) => result.toolCallId === `call_1_${index}`));
	assert.equal(slow.isError, false);
	assert.equal(text(slow).trim(), "finished");
	assert.equal(mcp.isError, false);
	assert.equal(text(mcp).trim(), "ORDINARY SHELL COMMAND");
	assert.equal(failed.isError, true);
	assert.match(text(failed), /stderr marker[\s\S]*exit(?:ed with)? code 3/i);
	assert.equal(timedOut.isError, true);
	assert.match(text(timedOut), /partial output[\s\S]*timed out/i);
});

test("switching modes exposes only Codemode and keeps default, custom, and MCP tools callable", async (t) => {
	const prompt = await probe(t, { mcp: true });
	const normal = await prompt("Check native tool selection.");
	assert.ok(normal.requests[0].messages[0].content.includes("<fixture_registration>\nbuiltin:codemode\n</fixture_registration>"),
		"Pi's built-in extension should own Codemode even when the toggles are off");
	const baseline = names(normal.requests[0]);
	assert.ok(baseline.includes("fixture_model_only"));
	assert.ok(!baseline.includes("fixture_custom"));
	await prompt("/bash-only");
	const bash = await prompt("Check Bash-only selection.");
	assert.deepEqual(names(bash.requests[0]), ["bash"]);
	await prompt("/codemode-only");
	const { requests, results } = await prompt("Run the Codemode checks.", [["codemode", { code: `
text(ALL_TOOLS.map(tool => tool.name).sort());
text((await tools.bash({ command: "printf 'codemode bash result'" })).output);
await tools.write({ path: "test.txt", content: "initial text" });
await tools.edit({ path: "test.txt", edits: [{ oldText: "initial text", newText: "edited fixture file" }] });
text(await tools.read({ path: "test.txt" }));
text(await tools.fixture_custom({}));
text((await tools.mcp__fixture__echo({})).content);
text((await tools.mcp__fixture__echo_direct({})).content);
` }]]);
	for (const request of requests)
		assert.deepEqual(names(request), ["codemode"]);
	assert.ok(requests[0].messages[0].content.includes("<fixture_registration>\nbuiltin:codemode\n</fixture_registration>"),
		"Enabling Codemode-only should not replace the built-in tool");
	for (const tool of defaults)
		assert.ok(requests[0].messages[0].content.includes(`\`tools.${tool}\``), `Codemode prompt should list ${tool}`);
	assert.doesNotMatch(requests[0].messages[0].content, /^- tool_search:/m);
	assert.equal(results.length, 1);
	assert.equal(results[0].isError, false, text(results[0]));
	const result = text(results[0]);
	for (const marker of ["codemode bash result", "edited fixture file", "custom fixture result", "mcp fixture: echo", "mcp fixture: echo_direct"])
		assert.ok(result.includes(marker), result);
	const listing = JSON.parse(result.match(/^\[.+\]$/m)[0]);
	assert.deepEqual(listing.filter((name) => ["find", "ls", "grep", "fixture_model_only"].includes(name)), []);
	for (const tool of defaults)
		assert.ok(listing.includes(tool), listing);
	await prompt("/codemode-only");
	const restored = await prompt("Check restored Pi tools.");
	assert.deepEqual(names(restored.requests[0]), baseline);
});

test("optional stock tools are discoverable only when enabled in Pi", async (t) => {
	const prompt = await probe(t, { extraArgs: ["--tools", "+grep"] });
	await prompt("/codemode-only");
	const { results } = await prompt("List the available tools.", [["codemode", { code: "return ALL_TOOLS.map(tool => tool.name).sort();" }]]);
	assert.equal(results[0].isError, false, text(results[0]));
	assert.match(text(results[0]), /"grep"/);
	assert.doesNotMatch(text(results[0]), /"(?:find|ls)"/);
});
