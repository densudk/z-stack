import {
	createReadToolDefinition,
	detectSupportedImageMimeTypeFromFile,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { readFile, stat } from "node:fs/promises";
import { Type } from "typebox";

const defaultTools = ["bash", "read_image", "tool_search"];

export default function (pi: ExtensionAPI) {
	function visibleTools() {
		return new Set(pi.getAllTools().filter(({ name, exposure }) =>
			defaultTools.includes(name) || exposure === "deferred" || exposure === "codemode",
		).map(({ name }) => name));
	}

	function selectTools() {
		const visible = visibleTools();
		const active = pi.getActiveTools();
		pi.setActiveTools([...defaultTools, ...active].filter((name) => visible.has(name)));
	}

	pi.on("session_start", (_event, ctx) => {
		const read = createReadToolDefinition(ctx.cwd, {
			autoResizeImages: pi.getSettings().images?.autoResize,
			operations: {
				readFile: (path) => readFile(path),
				async access(path) {
					if (!(await stat(path)).isFile()) throw new Error("Not a regular image file.");
				},
				async detectImageMimeType(path) {
					const mimeType = await detectSupportedImageMimeTypeFromFile(path);
					if (!mimeType) throw new Error("Not a supported image. Use bash to read text files.");
					return mimeType;
				},
			},
		});
		pi.registerTool({
			...read,
			name: "read_image",
			label: "read_image",
			description: "Read a local image (JPEG, PNG, GIF, WebP, or BMP) as an attachment. Use bash for text files.",
			promptSnippet: "Read a local image as an attachment",
			promptGuidelines: [],
			parameters: Type.Pick(read.parameters, ["path"]),
			annotations: { readOnlyHint: true, openWorldHint: false },
		});
		selectTools();
	});

	pi.on("before_agent_start", selectTools);

	// Native MCP may activate Codemode after our startup hook, and tools can
	// register mid-turn. Project the declarations and matching prompt hints at
	// request time, without removing tools that tool_search has just loaded.
	pi.on("context_with_system", ({ messages }) => {
		const visible = visibleTools();
		const hiddenRules = new Set(pi.getAllTools().filter(({ name }) => !visible.has(name))
			.flatMap(({ promptGuidelines }) => promptGuidelines ?? []).map((rule) => `- ${rule}`));
		return { messages: messages.map((message) => {
			if (message.role !== "system") return message;
			const sections = { ...message.sections };
			delete sections.codemode;
			if (sections.tools) {
				sections.tools = sections.tools.split("\n").filter((line) => {
					const name = /^- (\w+):/.exec(line)?.[1];
					return !name || visible.has(name);
				}).join("\n");
			}
			if (sections.rules) {
				sections.rules = sections.rules.split("\n").filter((line) => !hiddenRules.has(line)).join("\n");
			}
			if (sections.mcp_servers && visible.has("tool_search")) {
				sections.mcp_servers = sections.mcp_servers
					.replace("Call the tools of `codemode` servers from codemode scripts.", "Load the tools of these servers with `tool_search`.")
					.replace(/^(\s*- mcp__\S+) \(codemode\)/gm, "$1 (tool_search)")
					.replace("find their tools with api()", "find their tools with tool_search");
			}
			return { ...message, sections, toolsAdded: message.toolsAdded?.filter(({ name }) => visible.has(name)) };
		}) };
	});
}
