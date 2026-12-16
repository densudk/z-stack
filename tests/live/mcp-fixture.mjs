import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] === "fail-once" && !existsSync("first-attempt")) {
	writeFileSync("first-attempt", "");
	process.exit(1);
}

const tools = ["echo", "echo_direct"].map((name) => ({
	name,
	description: `Return a fixture marker for ${name}.`,
	inputSchema: { type: "object", properties: {} },
}));

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined)
		continue;
	let result;
	switch (method) {
		case "initialize":
			result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
			break;
		case "tools/list":
			result = { tools };
			break;
		case "tools/call":
			result = { content: [{ type: "text", text: `mcp fixture: ${params.name}` }] };
			break;
	}
	const reply = result ? { result } : { error: { code: -32601, message: "Method not found" } };
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`);
}
