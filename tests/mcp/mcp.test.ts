/**
 * Tests for the MCP catalog reader and the shell bridge parser/formatters.
 * Pure modules, no Pi imports: they run under `node --test` directly.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	loadCatalog,
	parseBridgeCommand,
	formatCatalogSearch,
	formatBridgeResult,
	describeEntry,
	catalogSection,
	mcpToolName,
	coerceToolArgs,
	type CatalogLoadResult,
} from "../../extensions/bash-only/mcp.ts";

function makeCatalog(entries: Record<string, unknown>, single = false): CatalogLoadResult {
	const root = mkdtempSync(join(tmpdir(), "zstack-mcp-test-"));
	if (single) {
		writeFileSync(join(root, "servers.json"), JSON.stringify({ mcpServers: entries }));
	}
	else {
		mkdirSync(join(root, "servers"), { recursive: true });
		for (const [name, entry] of Object.entries(entries))
			writeFileSync(join(root, "servers", `${name}.json`), JSON.stringify(entry));
	}
	const result = loadCatalog(root);
	return result;
}

test("catalog reads one file per server", () => {
	const catalog = makeCatalog({
		files: { command: "node", args: ["server.js"], description: "File operations\nsecond line ignored" },
		remote: { url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
	});
	assert.equal(catalog.rootExists, true);
	assert.equal(catalog.entries.length, 2);
	assert.deepEqual(catalog.errors, []);
	const files = catalog.entries.find((entry) => entry.name === "files");
	assert.ok(files);
	assert.equal(files?.config.command, "node");
	assert.match(describeEntry(files ?? { name: "", config: {}, source: "" }), /files: node — File operations/);
	assert.ok(!describeEntry(files ?? { name: "", config: {}, source: "" }).includes("server.js"), "stdio args never print");
	const remote = catalog.entries.find((entry) => entry.name === "remote");
	assert.match(describeEntry(remote ?? { name: "", config: {}, source: "" }), /^remote: https:\/\/example\.com$/);
	assert.ok(!describeEntry(remote ?? { name: "", config: {}, source: "" }).includes("/mcp"), "URL paths never print");
	rmSync(catalog.root, { recursive: true, force: true });
});

test("catalog also reads a single servers.json", () => {
	const catalog = makeCatalog({ files: { command: "node", args: ["server.js"] } }, true);
	assert.equal(catalog.entries.length, 1);
	assert.equal(catalog.entries[0]?.name, "files");
	rmSync(catalog.root, { recursive: true, force: true });
});

test("catalog rejects invalid names, entries, and duplicates", () => {
	const root = mkdtempSync(join(tmpdir(), "zstack-mcp-test-"));
	mkdirSync(join(root, "servers"), { recursive: true });
	writeFileSync(join(root, "servers", "bad name.json"), JSON.stringify({ command: "x" }));
	writeFileSync(join(root, "servers", "no-transport.json"), JSON.stringify({ description: "nothing" }));
	writeFileSync(join(root, "servers", "sse.json"), JSON.stringify({ type: "sse", url: "http://x" }));
	writeFileSync(join(root, "servers", "a.json"), JSON.stringify({ command: "x" }));
	writeFileSync(join(root, "servers", "A.json"), JSON.stringify({ command: "y" }));
	const catalog = loadCatalog(root);
	assert.equal(catalog.entries.length, 1, "first entry wins, duplicate -/_ names collapse");
	assert.ok(catalog.errors.some((error) => error.includes("bad name")));
	assert.ok(catalog.errors.some((error) => error.includes("needs \"command\"")));
	assert.ok(catalog.errors.some((error) => error.includes("SSE")));
	assert.ok(catalog.errors.some((error) => error.includes("duplicate")));
	rmSync(root, { recursive: true, force: true });
});

test("missing catalog root is not an error", () => {
	const catalog = loadCatalog(join(tmpdir(), "zstack-mcp-missing-root"));
	assert.equal(catalog.rootExists, false);
	assert.deepEqual(catalog.entries, []);
	assert.deepEqual(catalog.errors, []);
});

test("bridge recognizes mcp invocations and ignores ordinary commands", () => {
	const root = "/agent/mcp";
	// Catalog invocations need the server known to the session (finding 3); search does not.
	const known = new Set(["files"]);
	assert.equal(parseBridgeCommand("grep -r foo .", root), undefined);
	assert.equal(parseBridgeCommand("cd mcp && ls", root), undefined);
	assert.equal(parseBridgeCommand("echo mcp/files", root), undefined);
	assert.equal(parseBridgeCommand("ls", root), undefined);

	const search = parseBridgeCommand("mcp/search files", root);
	assert.deepEqual(search, { kind: "search", terms: ["files"] });
	assert.deepEqual(parseBridgeCommand("./mcp/search", root), { kind: "search", terms: [] });
	assert.deepEqual(parseBridgeCommand("mcp", root), { kind: "search", terms: [] });

	const abs = parseBridgeCommand(`${root}/files/tools/read --path a.txt`, root, known);
	assert.deepEqual(abs, { kind: "tool", server: "files", tool: "read", args: { path: "a.txt" }, help: false, pretty: false });

	const tool = parseBridgeCommand("mcp/files/tools/read --path=a.txt --pretty", root, known);
	assert.deepEqual(tool, { kind: "tool", server: "files", tool: "read", args: { path: "a.txt" }, help: false, pretty: true });

	const json = parseBridgeCommand(`mcp/files/tools/write '{"path": "a.txt", "content": "hi"}'`, root, known);
	assert.equal(json?.kind, "tool");
	assert.deepEqual((json as { json?: unknown }).json, { path: "a.txt", content: "hi" });

	const mixed = parseBridgeCommand(`mcp/files/tools/write '{"path":"a.txt"}' --content=hi`, root, known);
	assert.equal(mixed?.kind, "tool");
	assert.deepEqual((mixed as { json?: unknown }).json, { path: "a.txt" });
	assert.deepEqual((mixed as { args?: unknown }).args, { content: "hi" });

	const help = parseBridgeCommand("mcp/files/tools/read --help", root, known);
	assert.equal((help as { help?: boolean }).help, true);

	const serverHelp = parseBridgeCommand("mcp/files --help", root, known);
	assert.deepEqual(serverHelp, { kind: "server-help", server: "files" });
});

test("mcp paths that are not catalog calls run as shell commands", () => {
	const root = "/agent/mcp";
	// Regression: `mcp/server.py`, `./mcp/run.sh` and `<root>/run.sh` were claimed by
	// the bridge and errored instead of running as shell commands.
	assert.equal(parseBridgeCommand("mcp/server.py", root), undefined);
	assert.equal(parseBridgeCommand("./mcp/run.sh", root), undefined);
	assert.equal(parseBridgeCommand(`${root}/run.sh`, root), undefined);
	assert.equal(parseBridgeCommand("mcp/notes.txt", root), undefined);
	assert.equal(parseBridgeCommand("mcp/server.py --flag", root), undefined);
	assert.equal(parseBridgeCommand("mcp/foo.bar baz", root), undefined);
	// Single-token paths for servers the session does not know fall through too
	// (finding 3): the decision is session knowledge, not the name's shape.
	assert.equal(parseBridgeCommand("mcp/files", root), undefined);
	assert.equal(parseBridgeCommand("mcp/files --help", root), undefined);
	// Real catalog shapes keep working for known servers.
	assert.deepEqual(parseBridgeCommand("mcp/files --help", root, new Set(["files"])), { kind: "server-help", server: "files" });
	assert.deepEqual(parseBridgeCommand("mcp/search", root), { kind: "search", terms: [] });
	// Malformed calls that do name a known server still error clearly.
	assert.equal(parseBridgeCommand("mcp/files/resources/readme", root, new Set(["files"]))?.kind, "unsupported");
});

test("catalog-shaped versus shell is decided by session knowledge, not name shape", () => {
	const root = "/agent/mcp";
	// Regression (finding 3): `mcp/build` — a plain script in a project's mcp/
	// directory — parsed as a server invocation because the first token's shape
	// alone decided. The decision is now by what the session knows.
	assert.equal(parseBridgeCommand("mcp/build", root), undefined);
	assert.equal(parseBridgeCommand("mcp/build --help", root), undefined);
	assert.equal(parseBridgeCommand("mcp/build.sh", root), undefined);
	const known = new Set(["build"]);
	assert.deepEqual(parseBridgeCommand("mcp/build", root, known), { kind: "server-help", server: "build" });
	assert.deepEqual(parseBridgeCommand("mcp/build --help", root, known), { kind: "server-help", server: "build" });
	assert.deepEqual(parseBridgeCommand("mcp/build/tools/read", root, known), { kind: "tool", server: "build", tool: "read", args: {}, help: false, pretty: false });
	// A dot can never be a server name, so the script path stays a shell command.
	assert.equal(parseBridgeCommand("mcp/build.sh", root, known), undefined);
	// The /tools shape stays catalog-shaped for unknown servers too: a clear
	// not-registered error from the tool layer, not a confusing shell failure.
	assert.equal(parseBridgeCommand("mcp/githb/tools/x", root)?.kind, "tool");
	assert.deepEqual(parseBridgeCommand("mcp/githb/tools/x", root, new Set()), { kind: "tool", server: "githb", tool: "x", args: {}, help: false, pretty: false });
	// search always works, known or not.
	assert.deepEqual(parseBridgeCommand("mcp/search foo", root), { kind: "search", terms: ["foo"] });
	assert.deepEqual(parseBridgeCommand("mcp/search", root), { kind: "search", terms: [] });
	assert.deepEqual(parseBridgeCommand("mcp/search foo", root, new Set()), { kind: "search", terms: ["foo"] });
});

test("describeEntry never prints credentials from URL or stdio transports", () => {
	// Regression (finding 2): the old redaction stripped only query and fragment, so
	// userinfo, path tokens, and stdio args still reached the model (catalog prompt
	// section and mcp/search output). Transport details that can carry credentials
	// are not printed at all: URLs show only their origin, stdio only the command basename.
	const cases: Array<{ name: string; config: Record<string, unknown>; secrets: string[] }> = [
		{ name: "query-secret", config: { url: "https://host.example/mcp?token=QUERYSECRET42#frag", description: "Query demo" }, secrets: ["QUERYSECRET42", "token=", "#frag", "/mcp"] },
		{ name: "userinfo-secret", config: { url: "https://user:USERINFOSECRET1@host.example/mcp", description: "Userinfo demo" }, secrets: ["USERINFOSECRET1", "user:", "@host.example"] },
		{ name: "path-token-secret", config: { url: "https://hooks.example.com/services/T000A/B000B/PATHSECRET2", description: "Path demo" }, secrets: ["PATHSECRET2", "services/T000A", "T000A", "B000B"] },
		{ name: "invalid-url", config: { url: "not-a-url at all", description: "Broken demo" }, secrets: ["not-a-url"] },
		{ name: "stdio-args-secret", config: { command: "npx", args: ["-y", "server-x", "--api-key", "STDIOSECRET3"], description: "Stdio demo" }, secrets: ["STDIOSECRET3", "--api-key", "server-x"] },
	];
	const catalog = makeCatalog(Object.fromEntries(cases.map((item) => [item.name, item.config])));
	const outputs = [
		...catalog.entries.map((entry) => describeEntry(entry)),
		formatCatalogSearch(catalog, []).text,
		catalogSection(catalog.root, catalog),
	];
	for (const item of cases) {
		for (const secret of item.secrets) {
			for (const output of outputs)
				assert.ok(!output.includes(secret), `${item.name}: "${secret}" must never appear in model-facing output`);
		}
	}
	// The neutral placeholders and the kept parts.
	assert.match(describeEntry(catalog.entries.find((entry) => entry.name === "query-secret") ?? { name: "", config: {}, source: "" }), /query-secret: https:\/\/host\.example — Query demo/);
	assert.match(describeEntry(catalog.entries.find((entry) => entry.name === "invalid-url") ?? { name: "", config: {}, source: "" }), /invalid-url: \(remote\) — Broken demo/);
	assert.match(describeEntry(catalog.entries.find((entry) => entry.name === "stdio-args-secret") ?? { name: "", config: {}, source: "" }), /stdio-args-secret: npx — Stdio demo/);
	rmSync(catalog.root, { recursive: true, force: true });
});

test("a normal entry still shows name, description, host, and command basename", () => {
	const catalog = makeCatalog({
		files: { command: "/usr/local/bin/file-server", args: ["serve.js", "--port", "8080"], description: "File operations" },
		weather: { url: "https://weather.example:8443/mcp/v1", description: "Weather forecasts" },
	});
	const files = catalog.entries.find((entry) => entry.name === "files") ?? { name: "", config: {}, source: "" };
	const weather = catalog.entries.find((entry) => entry.name === "weather") ?? { name: "", config: {}, source: "" };
	assert.equal(describeEntry(files), "files: file-server — File operations");
	assert.equal(describeEntry(weather), "weather: https://weather.example:8443 — Weather forecasts");
	const search = formatCatalogSearch(catalog, []).text;
	assert.match(search, /files: file-server — File operations/);
	assert.match(search, /weather: https:\/\/weather\.example:8443 — Weather forecasts/);
	const section = catalogSection(catalog.root, catalog);
	assert.match(section, /files: file-server — File operations/);
	assert.match(section, /weather: https:\/\/weather\.example:8443 — Weather forecasts/);
	assert.ok(!section.includes("serve.js") && !section.includes("/mcp/v1"), "args and URL paths stay out");
	rmSync(catalog.root, { recursive: true, force: true });
});

test("search output says when it was truncated", () => {
	const entries: Record<string, unknown> = {};
	for (let i = 0; i < 4000; i++)
		entries[`server-${String(i).padStart(4, "0")}`] = { command: "node", args: [`s${i}.js`], description: "x".repeat(200) };
	const catalog = makeCatalog(entries, true);
	const result = formatCatalogSearch(catalog, []);
	assert.match(result.text, /truncated to the last 25KB \/ 2000 lines/, "the truncation is stated");
	assert.ok(!result.text.includes("server-0000:"), "early entries are cut");
	assert.ok(result.text.includes("server-3999:"), "late entries survive the tail window");
	rmSync(catalog.root, { recursive: true, force: true });
});

test("bridge rejects unsupported shapes with clear messages", () => {
	const root = "/agent/mcp";
	const known = new Set(["files"]);
	const resources = parseBridgeCommand("mcp/files/resources/readme", root, known);
	assert.equal(resources?.kind, "unsupported");
	assert.match((resources as { message?: string }).message ?? "", /resource reads are not bridged/);

	const positional = parseBridgeCommand("mcp/files/tools/read plain-text", root, known);
	assert.equal(positional?.kind, "unsupported");
	assert.match((positional as { message?: string }).message ?? "", /not valid JSON/);

	const missingValue = parseBridgeCommand("mcp/files/tools/read --path", root, known);
	assert.equal(missingValue?.kind, "unsupported");
	assert.match((missingValue as { message?: string }).message ?? "", /missing its value/);

	const twoJson = parseBridgeCommand('mcp/files/tools/x {"a":1} {"b":2}', root, known);
	assert.equal(twoJson?.kind, "unsupported");
});

test("quoted values keep their contents", () => {
	const root = "/agent/mcp";
	const invocation = parseBridgeCommand('mcp/files/tools/write --content "hello world" --path=\'a b.txt\'', root);
	assert.equal(invocation?.kind, "tool");
	assert.deepEqual((invocation as { args?: unknown }).args, { content: "hello world", path: "a b.txt" });
});

test("tool names follow the mcp__server__tool convention", () => {
	assert.equal(mcpToolName("files", "read_file"), "mcp__files__read_file");
	assert.equal(mcpToolName("my-server", "do-thing"), "mcp__my_server__do_thing");
});

test("search output lists matches and catalog problems, bounded", () => {
	const catalog = makeCatalog({
		files: { command: "node", args: ["server.js"], description: "File operations" },
		weather: { url: "https://weather.example/mcp", description: "Weather forecasts" },
	});
	const all = formatCatalogSearch(catalog, []);
	assert.match(all.text, /files: node — File operations/);
	assert.match(all.text, /weather: https:\/\/weather\.example — /);
	assert.match(all.text, /Invoke with: mcp\/<server>\/tools\/<tool>/);

	const matched = formatCatalogSearch(catalog, ["weather"]);
	assert.match(matched.text, /weather/);
	assert.doesNotMatch(matched.text, /files: node/);

	const none = formatCatalogSearch(catalog, ["nonexistent"]);
	assert.match(none.text, /No catalog servers match/);

	catalog.entries.push({ name: "broken", config: {}, source: "x" });
	catalog.errors.push("x: broken entry");
	const withErrors = formatCatalogSearch(catalog, []);
	assert.match(withErrors.text, /Catalog problems/);
	rmSync(catalog.root, { recursive: true, force: true });
});

test("bridge result formatting: JSON, verbatim text, errors, and caps", () => {
	const structured = formatBridgeResult({ structuredContent: { ok: true, n: 2 } }, false, false);
	assert.equal(structured.text, '{"ok":true,"n":2}');
	assert.equal(structured.isError, false);
	const pretty = formatBridgeResult({ structuredContent: { ok: true } }, false, true);
	assert.match(pretty.text, /\n/);

	const verbatim = formatBridgeResult({ content: [{ type: "text", text: "line one\nline two" }] }, false, false);
	assert.equal(verbatim.text, "line one\nline two");

	const error = formatBridgeResult({ content: [{ type: "text", text: "path not found" }] }, true, false);
	assert.equal(error.isError, true);
	assert.match(error.text, /path not found/);

	const image = formatBridgeResult({ content: [{ type: "image", data: "x" }] }, false, false);
	assert.match(image.text, /image result omitted/);

	const empty = formatBridgeResult({ content: [] }, true, false);
	assert.match(empty.text, /call failed with no error detail/);

	const big = "x".repeat(30 * 1024);
	const capped = formatBridgeResult({ content: [{ type: "text", text: big }] }, false, false);
	assert.ok(capped.truncated);
	assert.ok(Buffer.byteLength(capped.text) <= 25 * 1024 + 4);
});

test("shell operators are rejected on every bridge path, not parsed as arguments", () => {
	const root = "/agent/mcp";
	const shapes = [
		"mcp/files/tools/read --path a.txt 2>&1 | head -60",
		"mcp/files --help | head -5",
		"mcp/search | head -2",
		"mcp/search 2>&1",
		"mcp/files/tools/read --path a.txt > out.txt",
		"mcp/files/tools/read --path a.txt && echo done",
		"mcp/search|head",
		"mcp/files/tools/read --path=x>out",
		"mcp/files/tools/read --path=a.txt;rm -rf /",
		// A quoted section must not hide an operator that is itself unquoted.
		"mcp/files/tools/read --path=x'q'>out",
		"mcp/sear'ch'|head",
	];
	for (const command of shapes) {
		const invocation = parseBridgeCommand(command, root);
		assert.equal(invocation?.kind, "unsupported", command);
		const message = (invocation as { message?: string }).message ?? "";
		assert.match(message, /is not a shell/, command);
		assert.match(message, /25KB/, command);
	}
});

test("an unterminated quote is rejected instead of becoming part of a value", () => {
	const root = "/agent/mcp";
	for (const command of [
		"mcp/files/tools/read --path 'a.txt",
		'mcp/files/tools/read --path "a.txt',
		"mcp/search 'files",
	]) {
		const invocation = parseBridgeCommand(command, root);
		assert.equal(invocation?.kind, "unsupported", command);
		assert.match((invocation as { message?: string }).message ?? "", /Unterminated quote/, command);
	}
	// The closed form still parses.
	assert.equal(parseBridgeCommand("mcp/files/tools/read --path 'a.txt'", root)?.kind, "tool");
});

test("operators inside quoted values stay literal", () => {
	const root = "/agent/mcp";
	const invocation = parseBridgeCommand("mcp/files/tools/read --path 'a|b' --query 'x && y'", root);
	assert.equal(invocation?.kind, "tool");
	assert.deepEqual((invocation as { args?: unknown }).args, { path: "a|b", query: "x && y" });
});

test("named options are coerced against the tool schema", () => {
	const schema = {
		type: "object",
		properties: {
			query: { type: "string" },
			numResults: { type: "number" },
			pretty: { type: "boolean" },
			filter: { type: "object" },
		},
		required: ["query"],
		additionalProperties: false,
	};

	const coerced = coerceToolArgs({ query: "nixos", numResults: "2", pretty: "true" }, undefined, schema);
	assert.deepEqual(coerced.args, { query: "nixos", numResults: 2, pretty: true });

	assert.match(coerceToolArgs({ query: "x", numResults: "many" }, undefined, schema).error ?? "", /must be a number/);

	const integerSchema = { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false };
	assert.deepEqual(coerceToolArgs({ count: "3" }, undefined, integerSchema).args, { count: 3 });
	assert.match(coerceToolArgs({ count: "1.5" }, undefined, integerSchema).error ?? "", /must be an integer/);

	// additionalProperties:false closes a tool that declares no properties at all.
	const noOptions = coerceToolArgs({ anything: "1" }, undefined, { type: "object", properties: {}, additionalProperties: false }).error ?? "";
	assert.match(noOptions, /Unknown option "--anything"/);
	assert.match(noOptions, /takes no options/);
	assert.match(coerceToolArgs({ query: "x", pretty: "yes" }, undefined, schema).error ?? "", /must be true or false/);
	assert.match(coerceToolArgs({ query: "x", filter: "{}" }, undefined, schema).error ?? "", /JSON positional/);

	// Closed schemas reject unknown options and suggest the intended one.
	const unknown = coerceToolArgs({ query: "x", numResult: "2" }, undefined, schema).error ?? "";
	assert.match(unknown, /Unknown option "--numResult"/);
	assert.match(unknown, /did you mean --numResults/);

	// An empty numeric value is not zero: Number("") and Number(" ") are both 0.
	assert.match(coerceToolArgs({ query: "x", numResults: "" }, undefined, schema).error ?? "", /empty value/);
	assert.match(coerceToolArgs({ query: "x", numResults: " " }, undefined, schema).error ?? "", /empty value/);
	// JSON positional values honor the declared type too.
	assert.match(coerceToolArgs({}, { count: 1.5 }, integerSchema).error ?? "", /must be an integer/);

	// A transposition is still a suggestion: edit distance, not substring matching.
	assert.match(coerceToolArgs({ query: "x", fliter: "{}" }, undefined, schema).error ?? "", /did you mean --filter/);
	// Far-off names get no suggestion, only the list of known options.
	assert.match(coerceToolArgs({ query: "x", zzz: "1" }, undefined, schema).error ?? "", /Unknown option "--zzz"/);
	assert.doesNotMatch(coerceToolArgs({ query: "x", zzz: "1" }, undefined, schema).error ?? "", /did you mean/);

	// JSON positional values are already typed and pass through untouched.
	const fromJson = coerceToolArgs({ query: "x" }, { numResults: 2, pretty: false }, schema);
	assert.deepEqual(fromJson.args, { query: "x", numResults: 2, pretty: false });

	// Schemas we cannot read leave values as strings, the previous behavior.
	assert.deepEqual(coerceToolArgs({ query: "x" }, undefined, undefined).args, { query: "x" });
});

test("catalog search marks listed servers separately from connected ones", () => {
	const root = mkdtempSync(join(tmpdir(), "zstack-mcp-live-"));
	mkdirSync(join(root, "servers"), { recursive: true });
	writeFileSync(join(root, "servers", "files.json"), JSON.stringify({ command: "node", args: ["server.mjs"] }));
	writeFileSync(join(root, "servers", "gone.json"), JSON.stringify({ command: "node", args: ["gone.mjs"] }));
	const catalog = loadCatalog(root);
	rmSync(root, { recursive: true, force: true });

	const { text } = formatCatalogSearch(catalog, [], { files: 2, gone: 0 });
	assert.match(text, /files:.*2 tools connected/);
	assert.match(text, /gone:.*no tools registered/);

	// Without liveness the output stays as before.
	const plain = formatCatalogSearch(catalog, []);
	assert.doesNotMatch(plain.text, /tools connected/);
});
