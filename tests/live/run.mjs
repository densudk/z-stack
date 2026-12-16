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
const mcpFixture = fileURLToPath(new URL("./mcp-fixture.mjs", import.meta.url));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");

// A local provider captures real tool declarations and issues scripted calls, without credentials.
async function probe(t, { mcp, extraArgs = [], extension } = {}) {
	const scratch = await mkdtemp(join(tmpdir(), "zstack-tool-modes-"));
	let child;
	const agentDir = join(scratch, "agent");
	await mkdir(agentDir);
	await mkdir(join(scratch, "mcp"));
	await writeFile(join(scratch, "mcp", "search"), "#!/bin/sh\nprintf 'ordinary shell command\\n'\n", { mode: 0o755 });
	await writeFile(join(scratch, "pixel"), png);
	await writeFile(join(scratch, "not-an-image.png"), "text fixture must not be returned\n");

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
		api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture", input: ["text", "image"] }],
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
	} } }));
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [repo], defaultTools: ["+tool_search", "+grep"] }));
	const args = ["--agent-dir", agentDir, "--model", "fixture/fixture", "--mode", "rpc", "--no-session", "--offline", "--no-approve", ...extraArgs];
	if (mcp) {
		await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { fixture: {
			command: process.execPath, args: [mcpFixture], ...mcp,
		} } }));
	}
	if (extension) {
		const custom = join(scratch, "custom.ts");
		await writeFile(custom, extension);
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
		await waitFor((r) => r.type === "agent_settled", start);
		const turnRequests = requests.slice(requestStart);
		assert.ok(turnRequests.length, "Pi contacted the fixture provider");
		return {
			requests: turnRequests,
			results: records.slice(start).filter((r) => r.type === "tool_execution_end" && !r.parentToolCallId),
		};
	};
}

const text = (result) => result.result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
const declarations = (request) => request.tools.map((tool) => tool.function);
const names = (request) => declarations(request).map((tool) => tool.name).sort();
const defaults = ["bash", "codemode", "read_image"];

test("startup exposes just stock Bash, image read, and native Codemode", async (t) => {
	const prompt = await probe(t);
	const { requests } = await prompt("Check defaults.");
	assert.deepEqual(names(requests[0]), defaults);
	const bash = declarations(requests[0]).find((tool) => tool.name === "bash");
	assert.deepEqual(Object.keys(bash.parameters.properties).sort(), ["command", "timeout"]);
	assert.deepEqual(bash.parameters.required, ["command"]);
	assert.doesNotMatch(requests[0].messages[0].content, /tool_search|^- (?:read|write|edit|grep):/m);
});

test("Bash is stock: it waits and reports command failures and timeout output", async (t) => {
	const prompt = await probe(t);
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

test("read_image returns an image attachment and rejects text, even with a .png suffix", async (t) => {
	const prompt = await probe(t);
	const { requests, results } = await prompt("Read two files.", [
		["read_image", { path: "pixel" }],
		["read_image", { path: "not-an-image.png" }],
	]);
	const tool = declarations(requests[0]).find((tool) => tool.name === "read_image");
	assert.deepEqual(Object.keys(tool.parameters.properties), ["path"]);
	assert.deepEqual(tool.parameters.required, ["path"]);
	const [image, rejected] = [0, 1].map((index) => results.find((result) => result.toolCallId === `call_1_${index}`));
	assert.equal(image.isError, false, text(image));
	assert.ok(image.result.content.some((block) => block.type === "image" && block.mimeType === "image/png" && block.data), text(image));
	assert.equal(rejected.isError, true);
	assert.match(text(rejected), /not a supported image/i);
	assert.doesNotMatch(text(rejected), /text fixture must not be returned/);
});

for (const exposure of ["deferred", "codemode"]) {
	test(`Codemode discovers and calls ${exposure} and direct MCP tools without promoting them`, async (t) => {
		const prompt = await probe(t, { mcp: { exposure, toolExposure: { echo_direct: "direct" } } });
		const { requests, results } = await prompt("Find and call MCP echo.", [["codemode", { code: `
			text(await api("fixture"));
			return await Promise.all([tools.mcp__fixture__echo({}), tools.mcp__fixture__echo_direct({})]);
		` }]]);
		for (const request of requests) assert.deepEqual(names(request), defaults);
		assert.match(requests[0].messages[0].content, /mcp__fixture/);
		assert.doesNotMatch(requests[0].messages[0].content, /tool_search/);
		assert.match(text(results[0]), /mcp__fixture__echo\b/);
		assert.match(text(results[0]), /mcp fixture: echo\b/);
		assert.match(text(results[0]), /mcp fixture: echo_direct/);
	});
}

test("late registration does not add direct tools to the next provider request", async (t) => {
	const prompt = await probe(t, { extension: `
import { Type } from "typebox";
export default (pi) => {
	pi.on("tool_result", ({ toolName }) => {
		if (toolName === "bash") pi.registerTool({
			name: "fixture_late", label: "Late", description: "Late fixture tool", parameters: Type.Object({}),
			async execute() { return { content: [{ type: "text", text: "late marker" }], details: undefined }; },
		});
	});
};
` });
	const { requests } = await prompt("Let a tool register during the turn.", [["bash", { command: "true" }]]);
	assert.equal(requests.length, 2);
	for (const request of requests)
		assert.deepEqual(names(request), defaults);
	const call = await prompt("Use both tools.", [["codemode", { code: `
		return [await tools.fixture_late({}), await tools.read({ path: "not-an-image.png" })];
	` }]]);
	assert.match(text(call.results[0]), /late marker.*text fixture/);
	for (const request of call.requests) assert.deepEqual(names(request), defaults);
});

test("an explicit exclusion is not undone by the package default", async (t) => {
	const prompt = await probe(t, { extraArgs: ["--exclude-tools", "codemode"] });
	const { requests } = await prompt("Check exclusions.");
	assert.deepEqual(names(requests[0]), ["bash", "read_image"]);
});

// Wait for the original handshake to settle without triggering Codemode recovery.
const waitForStartup = `export default (pi) => {
	pi.on("before_agent_start", async () => {
		await Promise.allSettled(pi.getPendingNamespaces().map(({ ready }) => ready));
	});
};`;

for (const exposure of ["deferred", "codemode"]) {
	test(`failed ${exposure} MCP server stays discoverable without tool_search`, async (t) => {
		const prompt = await probe(t, {
			mcp: { exposure, args: [mcpFixture, "fail-once"] }, extension: waitForStartup,
		});
		await prompt("Wait for startup.");
		const failed = await prompt("Check unavailable servers.");
		const system = failed.requests[0].messages[0].content;
		assert.match(system, /mcp__fixture/);
		assert.match(system, /\/mcp/);
		assert.doesNotMatch(system, /tool_search/);
		assert.deepEqual(names(failed.requests[0]), defaults);

		// Stock Pi 1.10.0 does not retry failed handshakes.
		if (process.env.PI_TEST_MCP_RECOVERY === "1") {
			const code = 'text(await api("fixture")); return await tools.mcp__fixture__echo({})';
			const recovered = await prompt("Call echo.", [["codemode", { code }]]);
			assert.match(text(recovered.results[0]), /mcp fixture: echo/);
			assert.match(text(recovered.results[0]), /mcp__fixture__echo\b/);
			for (const request of recovered.requests) assert.deepEqual(names(request), defaults);
		}
	});
}
