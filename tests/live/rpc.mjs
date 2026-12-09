/**
 * Minimal JSONL RPC client for disposable Pi verification sessions.
 * Splits stdout only on LF (RPC framing; Unicode separators are valid in JSON).
 */

import { spawn } from "node:child_process";

export function startPi(args, { cwd, env }) {
	const child = spawn("pi", args, {
		cwd,
		env: { ...process.env, ...env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const records = [];
	const waiters = [];
	let buffer = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		let index;
		while ((index = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, index).replace(/\r$/, "");
			buffer = buffer.slice(index + 1);
			if (!line.trim())
				continue;
			let record;
			try {
				record = JSON.parse(line);
			}
			catch {
				continue;
			}
			records.push(record);
			for (let i = waiters.length - 1; i >= 0; i--) {
				const waiter = waiters[i];
				if (waiter.predicate(record)) {
					waiters.splice(i, 1);
					clearTimeout(waiter.timer);
					waiter.resolve(record);
				}
			}
		}
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString("utf8");
	});
	let nextId = 1;
	const api = {
		child,
		records,
		getStderr: () => stderr,
		send(command) {
			const id = command.id ?? `req-${nextId++}`;
			child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
			return id;
		},
		response(id) {
			const existing = records.find((record) => record.type === "response" && record.id === id);
			if (existing)
				return Promise.resolve(existing);
			return api.waitFor((record) => record.type === "response" && record.id === id);
		},
		waitFor(predicate, timeoutMs = 120_000) {
			const existing = records.find(predicate);
			if (existing)
				return Promise.resolve(existing);
			return new Promise((resolve, reject) => {
				const waiter = { predicate, resolve, timer: undefined };
				waiter.timer = setTimeout(() => {
					const index = waiters.indexOf(waiter);
					if (index !== -1)
						waiters.splice(index, 1);
					reject(new Error(`Timed out waiting for RPC record (stderr tail: ${stderr.slice(-400)})`));
				}, timeoutMs);
				waiters.push(waiter);
			});
		},
		async prompt(message) {
			const id = api.send({ type: "prompt", message });
			const response = await api.response(id);
			if (!response.success)
				throw new Error(`Prompt rejected: ${response.error}`);
			return response;
		},
		async settled() {
			return api.waitFor((record) => record.type === "agent_settled", 180_000);
		},
		async stop() {
			child.stdin.end();
			await new Promise((resolve) => child.once("exit", resolve));
		},
	};
	return api;
}

export function toolNamesFromPayload(payload) {
	const tools = payload?.tools;
	if (!Array.isArray(tools))
		return [];
	return tools.map((tool) => tool?.function?.name ?? tool?.name).filter(Boolean);
}