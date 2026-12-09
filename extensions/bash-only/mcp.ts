/**
 * MCPFS-style catalog and shell bridge for the bash-only beta.
 *
 * The catalog root (`mcp/` under the agent dir by default) holds one JSON file per
 * server under `servers/`, each shaped like an `mcpServers` entry, so entries migrate
 * unchanged to Mason. A single `servers.json` with an `mcpServers` map is also read.
 *
 * The bridge parses bounded shell-style invocations under the catalog root and maps
 * them to `mcp__<server>__<tool>` names; the tool layer runs them through
 * `ctx.executeTool()`. Parsing and formatting here stay pure (no Pi imports) so
 * `tests/` can exercise them directly.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES, tailExcerpt } from "./shapes.ts";

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * A token that begins shell syntax. The bridge parses invocations itself instead of
 * running a shell, so pipes, redirects, and chaining cannot be honored; the model is
 * told that plainly rather than being sent at JSON quoting.
 */
/** Any unquoted shell operator character: `|`, `&`, `>`, `<`, `;`. */
const SHELL_OPERATOR_CHAR = /[|&><;]/;

/**
 * The model-written part of the first token, with the recognized invocation path removed,
 * so a catalog root containing shell characters is not mistaken for shell syntax.
 */
function stripInvocationPath(value: string, mcpRoot: string): string {
	if (mcpRoot && value.startsWith(mcpRoot))
		return value.slice(mcpRoot.length);
	const slash = value.indexOf("/");
	return slash === -1 ? value : value.slice(slash + 1);
}

const NOT_A_SHELL =
	"The MCP bridge is not a shell: it does not run pipes, redirects, or && chaining. " +
	"Call the invocation on its own (mcp/<server>/tools/<tool> --name value). " +
	"Output is already capped at 25KB; add --pretty for JSON.";

export interface CatalogEntry {
	name: string;
	/** mcpServers entry shape: command/args/env/cwd for stdio, url/headers for HTTP. */
	config: Record<string, unknown>;
	/** File the entry was read from, for diagnostics. */
	source: string;
}

export interface CatalogLoadResult {
	root: string;
	rootExists: boolean;
	entries: CatalogEntry[];
	errors: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Light structural checks; Pi's registerMcpServer does the full config validation. */
function validateEntry(name: string, value: unknown, source: string): { entry?: CatalogEntry; error?: string } {
	if (!SERVER_NAME_PATTERN.test(name))
		return { error: `${source}: server name "${name}" may contain only letters, digits, _, and -` };
	if (!isPlainObject(value))
		return { error: `${source}: entry must be a JSON object` };
	const config = { ...value };
	delete config.name;
	if (config.type === "sse")
		return { error: `${source}: the legacy SSE transport is not supported` };
	const hasStdio = typeof config.command === "string" && config.command.length > 0;
	const hasHttp = typeof config.url === "string" && config.url.length > 0;
	if (!hasStdio && !hasHttp)
		return { error: `${source}: entry needs "command" (stdio) or "url" (HTTP)` };
	if (hasStdio && hasHttp)
		return { error: `${source}: entry has both "command" and "url"` };
	return { entry: { name, config, source } };
}

/** Read the catalog: one file per server under `servers/`, plus an optional `servers.json`. */
export function loadCatalog(root: string): CatalogLoadResult {
	const result: CatalogLoadResult = { root, rootExists: false, entries: [], errors: [] };
	let rootStats;
	try {
		rootStats = statSync(root);
	}
	catch {
		return result;
	}
	if (!rootStats.isDirectory()) {
		result.errors.push(`${root}: catalog root is not a directory`);
		return result;
	}
	result.rootExists = true;

	const serversDir = join(root, "servers");
	let serversDirExists = false;
	try {
		serversDirExists = statSync(serversDir).isDirectory();
	}
	catch {
		serversDirExists = false;
	}
	if (serversDirExists) {
		let fileNames: string[] = [];
		try {
			fileNames = readdirSync(serversDir);
		}
		catch (error) {
			result.errors.push(`${serversDir}: ${error instanceof Error ? error.message : String(error)}`);
		}
		for (const fileName of fileNames.sort()) {
			const path = join(serversDir, fileName);
			if (!fileName.endsWith(".json")) {
				result.errors.push(`${path}: skipped (only .json files are catalog entries)`);
				continue;
			}
			const name = fileName.slice(0, -".json".length);
			let value: unknown;
			try {
				value = JSON.parse(readFileSync(path, "utf8"));
			}
			catch (error) {
				result.errors.push(`${path}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
				continue;
			}
			const { entry, error } = validateEntry(name, value, path);
			if (error)
				result.errors.push(error);
			else if (entry)
				result.entries.push(entry);
		}
	}

	const singleFile = join(root, "servers.json");
	try {
		const value = JSON.parse(readFileSync(singleFile, "utf8"));
		if (!isPlainObject(value) || !isPlainObject(value.mcpServers)) {
			result.errors.push(`${singleFile}: expected { "mcpServers": { <name>: <entry> } }`);
		}
		else {
			for (const [name, entryValue] of Object.entries(value.mcpServers)) {
				const { entry, error } = validateEntry(name, entryValue, singleFile);
				if (error)
					result.errors.push(error);
				else if (entry)
					result.entries.push(entry);
			}
		}
	}
	catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT")
			result.errors.push(`${singleFile}: ${error instanceof Error ? error.message : String(error)}`);
	}

	const seen = new Set<string>();
	const duplicates: CatalogEntry[] = [];
	result.entries = result.entries.filter((entry) => {
		const key = entry.name.toLowerCase().replace(/-/g, "_");
		if (seen.has(key)) {
			duplicates.push(entry);
			return false;
		}
		seen.add(key);
		return true;
	});
	for (const entry of duplicates)
		result.errors.push(`${entry.source}: duplicate server "${entry.name}" (names differing only in - and _ count as the same server); the first entry wins`);
	return result;
}

export type BridgeInvocation =
	| { kind: "search"; terms: string[] }
	| { kind: "server-help"; server: string }
	| { kind: "tool"; server: string; tool: string; args: Record<string, string>; json?: Record<string, unknown>; help: boolean; pretty: boolean }
	| { kind: "unsupported"; message: string };

/**
 * Recognize a bridge invocation and parse its bounded argument subset:
 * `mcp/search [terms]`, `mcp/<server> --help`, and
 * `mcp/<server>/tools/<tool> [--help] [--pretty] [--name value | --name=value | JSON object]`.
 * Stdin piping is not supported in the beta. Returns undefined for ordinary commands.
 *
 * `knownServers` (the session catalog snapshot plus servers with registered tools)
 * decides catalog-shaped versus shell: a path is catalog-shaped iff its first token is
 * "search", is in `knownServers`, or its second token is exactly "tools" (so a typo such
 * as mcp/githb/tools/x still gets a clear not-registered error). Anything else returns
 * undefined and runs in bash. Pure, no Pi imports.
 */
export function parseBridgeCommand(command: string, mcpRoot: string, knownServers?: ReadonlySet<string>): BridgeInvocation | undefined {
	const trimmed = command.trim();
	if (!trimmed)
		return undefined;
	const { tokens, unterminated } = tokenize(trimmed);
	if (tokens.length === 0)
		return undefined;
	const first = tokens[0].value;
	const argumentValues = tokens.slice(1).map((token) => token.value);
	let rest: string[];
	if (first === "mcp" || first === "mcp/" || first === "./mcp" || first === "./mcp/") {
		rest = argumentValues;
	}
	else if (first.startsWith("mcp/") || first.startsWith("./mcp/")) {
		const path = first.startsWith("./") ? first.slice(2) : first;
		rest = [...path.split("/").slice(1), ...argumentValues];
	}
	else if (first.startsWith("/") && mcpRoot && (first === mcpRoot || first.startsWith(`${mcpRoot}/`))) {
		rest = [...first.slice(mcpRoot.length + 1).split("/").filter(Boolean), ...argumentValues];
	}
	else {
		return undefined;
	}

	if (unterminated)
		return { kind: "unsupported", message: "Unterminated quote in this MCP bridge invocation. Close it, or pass the value as a named option with the quote closed: mcp/<server>/tools/<tool> --name 'value'." };

	// Operators are only meaningful in unquoted tokens: `--query 'a | b'` is a value. They may be
	// attached to a word rather than standing alone, so `mcp/search|head` and `--path=x>out` count.
	const operator = tokens.find((token, index) => {
		const value = index === 0 ? stripInvocationPath(token.plain, mcpRoot) : token.plain;
		return SHELL_OPERATOR_CHAR.test(value);
	});
	if (operator)
		return { kind: "unsupported", message: `${NOT_A_SHELL} Found "${operator.value}".` };

	if (rest.length === 0)
		return { kind: "search", terms: [] };
	// Catalog-shaped versus shell is decided by what the session knows, not by the first
	// token's shape: a path is catalog-shaped iff its first token is "search", names a
	// known server, or its second token is exactly "tools". Everything else runs in bash —
	// mcp/build, mcp/build --help, mcp/build.sh, ./mcp/run.sh, and <mcpRoot>/run.sh —
	// even when the first token would look like a server name.
	if (rest[0] !== "search" && !knownServers?.has(rest[0]) && rest[1] !== "tools")
		return undefined;
	if (rest[0] === "search")
		return { kind: "search", terms: rest.slice(1) };

	const server = rest[0];
	if (rest.length === 1 || rest[1] === "--help") {
		// mcp/<server> --help lists the server's tools.
		return { kind: "server-help", server };
	}
	if (rest[1] !== "tools")
		return { kind: "unsupported", message: `Unsupported MCP catalog path "${rest.slice(0, 2).join("/")}". The beta bridges tools (mcp/<server>/tools/<tool>); resource reads are not bridged yet.` };
	const tool = rest[2];
	if (!tool)
		return { kind: "unsupported", message: `Missing tool name in mcp/${server}/tools/<tool>` };

	const args: Record<string, string> = {};
	let json: Record<string, unknown> | undefined;
	let help = false;
	let pretty = false;
	let expectValueFor: string | undefined;
	for (const token of rest.slice(3)) {
		if (expectValueFor !== undefined) {
			args[expectValueFor] = token;
			expectValueFor = undefined;
			continue;
		}
		if (token === "--help") {
			help = true;
			continue;
		}
		if (token === "--pretty") {
			pretty = true;
			continue;
		}
		if (token.startsWith("--")) {
			const eq = token.indexOf("=");
			if (eq !== -1) {
				const name = token.slice(2, eq);
				if (!isValidArgName(name))
					return { kind: "unsupported", message: `Invalid option name "--${name}"` };
				args[name] = token.slice(eq + 1);
				continue;
			}
			const name = token.slice(2);
			if (!isValidArgName(name))
				return { kind: "unsupported", message: `Invalid option name "--${name}"` };
			expectValueFor = name;
			continue;
		}
		// Bare token: JSON positional object. Like a real shell, unquoted JSON loses its
		// quotes, so point the model at quoting or named options when parsing fails.
		let parsed: unknown;
		try {
			parsed = JSON.parse(token);
		}
		catch {
			return { kind: "unsupported", message: `Positional argument "${token}" is not valid JSON. Wrap JSON in single quotes (mcp/<server>/tools/<tool> '{"key":"value"}'), or pass options as --name value.` };
		}
		if (!isPlainObject(parsed))
			return { kind: "unsupported", message: `Positional argument must be a JSON object in the MCP bridge invocation` };
		if (json)
			return { kind: "unsupported", message: `Only one JSON positional object is supported in the MCP bridge invocation` };
		json = parsed;
	}
	if (expectValueFor !== undefined)
		return { kind: "unsupported", message: `Option "--${expectValueFor}" is missing its value` };
	return { kind: "tool", server, tool, args, ...(json ? { json } : {}), help, pretty };
}

function isValidArgName(name: string): boolean {
	return name.length > 0 && /^[A-Za-z0-9_-]+$/.test(name);
}

/**
 * One shell-ish token. `plain` holds only the characters that were neither quoted nor
 * escaped, so `--path=x'q'>out` still exposes its unquoted `>` instead of hiding it.
 */
interface ShellToken {
	value: string;
	plain: string;
}

/** Split a command into shell-ish tokens (single/double quotes and backslash escapes). */
interface TokenizeResult {
	tokens: ShellToken[];
	/** True when the command ends inside an open quote; the bridge cannot guess the intent. */
	unterminated: boolean;
}

function tokenize(command: string): TokenizeResult {
	const tokens: ShellToken[] = [];
	let current = "";
	let plain = "";
	let started = false;
	let quote: '"' | "'" | undefined;
	let escaped = false;
	const flush = () => {
		if (!started)
			return;
		tokens.push({ value: current, plain });
		current = "";
		plain = "";
		started = false;
	};
	for (const char of command) {
		if (escaped) {
			current += char; // escaped: literal, never shell syntax
			escaped = false;
			continue;
		}
		if (char === "\\" && quote !== "'") {
			escaped = true;
			started = true;
			continue;
		}
		if (quote) {
			if (char === quote) {
				quote = undefined;
				started = true;
			}
			else {
				current += char;
			}
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			started = true;
			continue;
		}
		if (/\s/.test(char)) {
			flush();
			continue;
		}
		current += char;
		plain += char; // unquoted, unescaped: shell syntax applies here
		started = true;
	}
	if (escaped)
		current += "\\";
	const unterminated = quote !== undefined;
	if (quote)
		current += quote; // kept for the message below; the invocation is rejected either way
	flush();
	return { tokens, unterminated };
}

/** `mcp__<server>__<tool>` with every non-alphanumeric character replaced by `_`. */
export function mcpToolName(server: string, tool: string): string {
	return `mcp__${sanitize(server)}__${sanitize(tool)}`;
}

/** Prefix of every tool a server registers, for listing or matching. */
export function mcpServerToolPrefix(server: string): string {
	return `mcp__${sanitize(server)}__`;
}

function sanitize(value: string): string {
	return value.replace(/[^A-Za-z0-9_]/g, "_");
}

/** Origin (protocol//host[:port]) of a URL for catalog summaries; undefined when the
 * URL does not parse, so callers print a neutral placeholder instead. */
function originOf(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		return `${parsed.protocol}//${parsed.host}`;
	}
	catch {
		return undefined;
	}
}

/** Last path segment of a command, for catalog summaries: the arguments never print. */
function commandBasename(command: string): string {
	const afterSeparator = command.slice(Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\")) + 1);
	return afterSeparator || command;
}

/** One-line summary of a catalog entry for search/help output. `toolCount` is the
 * number of tools the live registry has for it. Transport details that can carry
 * credentials never reach the prompt or search output: URL entries print only their
 * origin (no userinfo, path, query, or fragment; "(remote)" when the URL does not
 * parse), and stdio entries print only the basename of the command (never its args). */
export function describeEntry(entry: CatalogEntry, toolCount?: number): string {
	const config = entry.config;
	const description = typeof config.description === "string" ? config.description.trim().split("\n")[0] : "";
	const transport = typeof config.command === "string"
		? commandBasename(config.command)
		: typeof config.url === "string"
			? originOf(config.url) ?? "(remote)"
			: "";
	const detail = transport ? `${transport}${description ? ` — ${description}` : ""}` : description || "(no description)";
	// The catalog is static files; the registry is live. Say which one you are looking at.
	const state = toolCount === undefined
		? ""
		: toolCount > 0
			? ` — ${toolCount} tools connected`
			: " — no tools registered (still connecting, or disconnected)";
	return `${entry.name}: ${detail}${state}`;
}

/** Registered-tool count per catalog server name, for marking listed vs callable. */
export type Liveness = Record<string, number>;

/** Format catalog search results (local snapshot; no MCP request). Bounded. */
export function formatCatalogSearch(catalog: CatalogLoadResult, terms: string[], liveness?: Liveness): { text: string; isError: boolean } {
	const lines: string[] = [];
	const needle = terms.join(" ").trim().toLowerCase();
	const matched = needle
		? catalog.entries.filter((entry) =>
			entry.name.toLowerCase().includes(needle) ||
			typeof entry.config.description === "string" && entry.config.description.toLowerCase().includes(needle))
		: catalog.entries;
	if (matched.length === 0) {
		lines.push(needle
			? `No catalog servers match "${terms.join(" ")}".`
			: `No catalog servers found under ${catalog.root}.`);
	}
	else {
		// Arrow, not describeEntry directly: map would pass the index as toolCount.
		lines.push(...matched.map((entry) => describeEntry(entry, liveness?.[entry.name])));
	}
	if (catalog.errors.length > 0) {
		lines.push("");
		lines.push(`Catalog problems:`);
		lines.push(...catalog.errors.slice(0, 20).map((error) => `- ${error}`));
	}
	if (matched.length > 0) {
		lines.push("");
		lines.push(`Invoke with: mcp/<server>/tools/<tool> --name value (add --help for a tool, --pretty for JSON).`);
	}
	const text = lines.join("\n");
	const excerpt = tailExcerpt(Buffer.from(text, "utf8"), OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES);
	if (excerpt.truncated)
		excerpt.text += `\n\n[Catalog search output truncated to the last ${OUTPUT_MAX_BYTES / 1024}KB / ${OUTPUT_MAX_LINES} lines.]`;
	return { text: excerpt.text, isError: false };
}

/** The prompt section pointing the model at the catalog. Pure presentation of a
 * catalog snapshot; kept here so the deterministic tests can exercise it. */
export function catalogSection(mcpRoot: string, catalog: CatalogLoadResult): string {
	const lines = [
		`MCP servers for this session are cataloged under ${mcpRoot} (one JSON entry per server under servers/, mcpServers-shaped; a single servers.json also works).`,
		`They are loaded natively by Pi — no mount, no preloaded schemas. Servers are registered at session start; catalog changes (adding or removing entries) take effect after /reload, so this session keeps what it started with.`,
		``,
		`From bash:`,
		`- mcp/search [terms] — list or search the local catalog snapshot`,
		`- mcp/<server>/tools/<tool> --help — show a tool; mcp/<server> --help lists a server's tools`,
		`- mcp/<server>/tools/<tool> --name value — invoke a tool (or --name=value, or one single-quoted JSON object; add --pretty for JSON output)`,
		``,
		`These are not shell commands: the bridge parses them itself, so pipes, redirects, and && chaining are unavailable — one invocation per call. Output is already bounded to 25KB, so there is nothing to pipe into head.`,
		`A catalog entry with the same name as an mcp.json server loses to the file. Resource reads are not bridged in this beta.`,
	];
	if (catalog.entries.length > 0) {
		lines.push(``, `Catalog:`);
		lines.push(...catalog.entries.map((entry) => `- ${describeEntry(entry)}`));
	}
	else if (!catalog.rootExists) {
		lines.push(``, `The catalog root does not exist yet. Create ${mcpRoot}/servers/<name>.json entries (mcpServers shape: command/args/env/cwd for stdio, url/headers for HTTP, plus description) to add servers.`);
	}
	else {
		lines.push(``, `No catalog servers found under ${mcpRoot}/servers yet.`);
	}
	if (catalog.errors.length > 0) {
		lines.push(``, `Catalog problems:`);
		lines.push(...catalog.errors.slice(0, 20).map((error) => `- ${error}`));
	}
	return lines.join("\n");
}

/** Levenshtein distance; substring matching misses transpositions like "tims" for "times". */
function editDistance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_unused, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			current[j] = Math.min(
				previous[j] + 1,
				current[j - 1] + 1,
				previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
		previous = current;
	}
	return previous[b.length];
}

/** Closest known option name within two edits, for a "did you mean" hint. */
function suggestOption(names: string[], name: string): string | undefined {
	const needle = name.toLowerCase();
	let best: string | undefined;
	let bestDistance = Infinity;
	for (const candidate of names) {
		const distance = editDistance(needle, candidate.toLowerCase());
		if (distance < bestDistance) {
			bestDistance = distance;
			best = candidate;
		}
	}
	return bestDistance <= 2 ? best : undefined;
}

/**
 * Merge the invocation's arguments and coerce them against a tool's input schema.
 *
 * Named options arrive as strings, so `--numResults 2` would otherwise send "2" into a
 * `type: "number"` field. Values from the JSON positional are already typed and pass
 * through untouched. Pure: no Pi imports, so tests exercise it directly.
 */
export function coerceToolArgs(
	args: Record<string, string>,
	json: Record<string, unknown> | undefined,
	schema: unknown,
): { args?: Record<string, unknown>; error?: string } {
	const merged: Record<string, unknown> = { ...(json ?? {}), ...args };
	const schemaObject = isPlainObject(schema) ? (schema as Record<string, unknown>) : undefined;
	const properties = schemaObject && isPlainObject(schemaObject.properties) ? (schemaObject.properties as Record<string, unknown>) : undefined;
	const names = properties ? Object.keys(properties) : [];
	const closed = schemaObject?.additionalProperties === false;

	for (const name of Object.keys(merged)) {
		if (closed && !names.includes(name)) {
			const suggestion = suggestOption(names, name);
			const known = names.length > 0 ? ` Known options: ${names.join(", ")}` : " This tool takes no options.";
			return { error: `Unknown option "--${name}" for this tool.${known}${suggestion ? ` (did you mean --${suggestion}?)` : ""}` };
		}
	}

	const coerced: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(merged)) {
		const declared = properties && isPlainObject(properties[name]) ? (properties[name] as Record<string, unknown>).type : undefined;
		if (typeof value !== "string") {
			// JSON positional values are already typed; still honor the declared type.
			if (declared === "integer" && !Number.isInteger(value))
				return { error: `Option "${name}" must be an integer, got ${JSON.stringify(value)}` };
			coerced[name] = value;
			continue;
		}
		if (declared === "number" || declared === "integer") {
			// Number("") and Number(" ") are 0, so an empty value must not become zero.
			if (value.trim() === "")
				return { error: `Option "--${name}" must be a number, got an empty value` };
			const parsed = Number(value);
			if (!Number.isFinite(parsed))
				return { error: `Option "--${name}" must be a number, got "${value}"` };
			if (declared === "integer" && !Number.isInteger(parsed))
				return { error: `Option "--${name}" must be an integer, got "${value}"` };
			coerced[name] = parsed;
			continue;
		}
		if (declared === "boolean") {
			if (value !== "true" && value !== "false")
				return { error: `Option "--${name}" must be true or false, got "${value}"` };
			coerced[name] = value === "true";
			continue;
		}
		if (declared === "object" || declared === "array") {
			return { error: `Option "--${name}" needs a JSON value; pass it in the JSON positional object instead (mcp/<server>/tools/<tool> '{"${name}": [...]}')` };
		}
		coerced[name] = value;
	}
	return { args: coerced };
}

/** Minimal shape of a tool result the bridge formats. */
export interface BridgeToolResult {
	content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
	structuredContent?: unknown;
	isError?: boolean;
}

/** Format an MCP tool result like mcpfs: JSON for structured content, verbatim text otherwise. */
export function formatBridgeResult(result: BridgeToolResult, isError: boolean, pretty: boolean): { text: string; isError: boolean; truncated: boolean } {
	let text: string;
	if (result.structuredContent !== undefined && result.structuredContent !== null) {
		try {
			text = JSON.stringify(result.structuredContent, null, pretty ? 2 : 0) ?? "";
		}
		catch {
			text = String(result.structuredContent);
		}
	}
	else {
		const blocks = result.content ?? [];
		const texts: string[] = [];
		for (const block of blocks) {
			if (block.type === "text" && typeof block.text === "string")
				texts.push(block.text);
			else if (block.type === "image")
				texts.push("[image result omitted in the beta bridge]");
			else
				texts.push(`[${block.type} result omitted in the beta bridge]`);
		}
		text = texts.join("\n");
	}
	if (!text)
		text = isError ? "(call failed with no error detail)" : "(no output)";
	const excerpt = tailExcerpt(Buffer.from(text, "utf8"), OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES);
	return { text: excerpt.text, isError, truncated: excerpt.truncated };
}