#!/usr/bin/env node
/**
 * Minimal dependency-free MCP stdio server fixture for the bash-only beta.
 *
 * Exposes two file tools (read_text_file, write_text_file) confined to a sandbox
 * directory. Used by the docs example catalog and the live verification harness —
 * synthetic data only, no production credentials, no real Files MCP implementation.
 *
 * Usage: node mcp-server.mjs [sandbox-dir]
 * Wire protocol: newline-delimited JSON-RPC 2.0 over stdio (MCP).
 */

import { createInterface } from "node:readline";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.argv[2] ?? resolve(here, "../sandbox"));

const TOOLS = [
	{
		name: "read_text_file",
		description: "Read a UTF-8 text file from the fixture sandbox. Path is relative to the sandbox root.",
		inputSchema: {
			type: "object",
			properties: { path: { type: "string", description: "File path relative to the sandbox root" } },
			required: ["path"],
		},
	},
	{
		name: "write_text_file",
		description: "Write a UTF-8 text file into the fixture sandbox (creates parent directories).",
		inputSchema: {
			type: "object",
			properties: {
				path: { type: "string", description: "File path relative to the sandbox root" },
				content: { type: "string", description: "Text content to write" },
			},
			required: ["path", "content"],
		},
	},
	{
		name: "repeat_text",
		description: "Repeat text a number of times. The times argument is a number, so this proves typed arguments survive the bridge.",
		inputSchema: {
			type: "object",
			properties: {
				text: { type: "string", description: "Text to repeat" },
				times: { type: "number", description: "How many times to repeat it" },
			},
			required: ["text", "times"],
			additionalProperties: false,
		},
	},
];

function safePath(input) {
	if (typeof input !== "string" || input.length === 0)
		throw new Error("path must be a non-empty string");
	const abs = resolve(root, input);
	if (abs !== root && !abs.startsWith(root + "/"))
		throw new Error(`path escapes the sandbox root: ${input}`);
	return abs;
}

async function callTool(name, args) {
	if (name === "read_text_file") {
		const text = await readFile(safePath(args.path), "utf8");
		return { content: [{ type: "text", text }] };
	}
	if (name === "repeat_text") {
		// Deliberately strict: a string "3" from a named option must not pass.
		if (typeof args.times !== "number" || !Number.isInteger(args.times) || args.times < 1 || args.times > 20)
			throw new Error(`times must be an integer between 1 and 20, got ${JSON.stringify(args.times)}`);
		return { content: [{ type: "text", text: String(args.text ?? "").repeat(args.times) }] };
	}
	if (name === "write_text_file") {
		const abs = safePath(args.path);
		await mkdir(resolve(dirname(abs)), { recursive: true });
		await writeFile(abs, String(args.content ?? ""), "utf8");
		return { content: [{ type: "text", text: `wrote ${args.path}` }] };
	}
	throw new Error(`unknown tool: ${name}`);
}

function send(message) {
	process.stdout.write(JSON.stringify(message) + "\n");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
	const trimmed = line.trim();
	if (!trimmed)
		return;
	let message;
	try {
		message = JSON.parse(trimmed);
	}
	catch {
		return;
	}
	const { id, method, params } = message;
	const isNotification = id === undefined || id === null;
	try {
		if (method === "initialize") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: params?.protocolVersion ?? "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "zstack-fixture", version: "1.0.0" },
				},
			});
			return;
		}
		if (isNotification)
			return; // notifications/initialized, cancelled, progress, etc.
		if (method === "ping") {
			send({ jsonrpc: "2.0", id, result: {} });
			return;
		}
		if (method === "tools/list") {
			send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
			return;
		}
		if (method === "tools/call") {
			try {
				const result = await callTool(params?.name, params?.arguments ?? {});
				send({ jsonrpc: "2.0", id, result });
			}
			catch (error) {
				send({
					jsonrpc: "2.0",
					id,
					result: { content: [{ type: "text", text: String(error?.message ?? error) }], isError: true },
				});
			}
			return;
		}
		if (method === "resources/list" || method === "prompts/list" || method === "resources/templates/list") {
			const key = method === "resources/list" ? "resources" : method === "prompts/list" ? "prompts" : "resourceTemplates";
			send({ jsonrpc: "2.0", id, result: { [key]: [] } });
			return;
		}
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
	}
	catch (error) {
		if (!isNotification)
			send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(error?.message ?? error) } });
	}
});