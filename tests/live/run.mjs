import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../", import.meta.url));

// A local, scripted provider captures what Pi actually declares and issues real
// tool calls without credentials, network access beyond loopback, or a model.
async function probe(t, { commands = [], disabled = false } = {}) {
	const scratch = await mkdtemp(join(tmpdir(), "zstack-bash-test-"));
	t.after(() => rm(scratch, { recursive: true, force: true }));
	const agentDir = join(scratch, "agent");
	await mkdir(agentDir);
	await mkdir(join(scratch, "mcp"));
	await writeFile(join(scratch, "mcp", "search"), "#!/bin/sh\nprintf 'ordinary shell command\\n'\n", { mode: 0o755 });

	const requests = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req)
			body += chunk;
		requests.push(JSON.parse(body));
		const calls = requests.length === 1 ? commands.map((args, index) => ({
			index,
			id: `call_${index}`,
			type: "function",
			function: { name: "bash", arguments: JSON.stringify(args) },
		})) : [];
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
	t.after(() => { server.close(); server.closeAllConnections(); });
	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: {
		api: "openai-completions", apiKey: "fixture", models: [{ id: "fixture" }],
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
	} } }));
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [repo] }));

	const processResult = run("pi", [
		"--agent-dir", agentDir, "--model", "fixture/fixture", "--mode", "json",
		"--no-session", "--offline", "--no-approve", "--tools", "read,bash,codemode,tool_search",
		"-p", "Run the test fixture.",
	], { cwd: scratch, env: { ...process.env, ZSTACK_BASH: disabled ? "0" : "1" }, timeout: 20_000 });
	processResult.child.stdin.end();
	const { stdout } = await processResult;
	assert.ok(requests.length, "Pi contacted the fixture provider");
	const records = stdout.trim().split("\n").map((line) => JSON.parse(line));
	return { requests, results: records.filter((record) => record.type === "tool_execution_end") };
}

const text = (result) => result.result.content.map((block) => block.text).join("\n");
const declarations = (request) => request.tools.map((tool) => tool.function);

test("bash is the only declared tool, and takes just a command and optional timeout", async (t) => {
	const { requests } = await probe(t);
	const tools = declarations(requests[0]);
	assert.deepEqual(tools.map((tool) => tool.name), ["bash"]);
	assert.deepEqual(Object.keys(tools[0].parameters.properties).sort(), ["command", "timeout"]);
	assert.deepEqual(tools[0].parameters.required, ["command"]);
});

test("bash waits for the shell, executes mcp/ paths literally, and reports errors", async (t) => {
	const { results } = await probe(t, { commands: [
		{ command: "sleep 3.2; printf 'finished\\n'" },
		{ command: "mcp/search | tr '[:lower:]' '[:upper:]'" },
		{ command: "printf 'stderr marker\\n' >&2; exit 3" },
		{ command: "printf 'partial output\\n'; sleep 10", timeout: 0.3 },
	] });
	assert.equal(results.length, 4);
	const [slow, mcp, failed, timedOut] = [0, 1, 2, 3].map((index) => results.find((result) => result.toolCallId === `call_${index}`));
	assert.equal(slow.isError, false);
	assert.equal(text(slow).trim(), "finished");
	assert.equal(mcp.isError, false);
	assert.equal(text(mcp).trim(), "ORDINARY SHELL COMMAND");
	assert.equal(failed.isError, true);
	assert.match(text(failed), /stderr marker[\s\S]*exit(?:ed with)? code 3/i);
	assert.equal(timedOut.isError, true);
	assert.match(text(timedOut), /partial output[\s\S]*timed out/i);
});

test("ZSTACK_BASH=0 leaves Pi's tool selection alone", async (t) => {
	const { requests } = await probe(t, { disabled: true });
	assert.ok(declarations(requests[0]).some((tool) => tool.name === "read"));
});
