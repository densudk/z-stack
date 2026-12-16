import {
	createReadToolDefinition,
	detectSupportedImageMimeTypeFromFile,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { readFile, stat } from "node:fs/promises";
import { Type } from "typebox";

const declaredTools = new Set(["bash", "read_image", "codemode"]);

export default function (pi: ExtensionAPI) {
	function selectTools() {
		// Direct tools must stay active for scripts to call them.
		const active = new Set([...declaredTools, ...pi.getActiveTools()]);
		active.delete("tool_search");
		pi.setActiveTools([...active]);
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
			prepareLoadout: ({ declared }) => ({
				hiddenDeclarations: declared.map(({ name }) => name).filter((name) => !declaredTools.has(name)),
			}),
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

	// Built-in MCP can write this section after our before_agent_start hook.
	// Keep unavailable servers visible without directing agents to tool_search.
	pi.on("context_with_system", ({ messages }) => ({
		messages: messages.map((message) => {
			if (message.role !== "system" || !message.sections.mcp_servers) return message;
			const servers = message.sections.mcp_servers.split("\n")
				.filter((line) => line.startsWith("- "))
				.map((line) => line.replace(/ \((tool_search|codemode)\)/, ""));
			const hint = 'Check these servers with `await api("server")` in codemode. If unavailable, check connection or sign-in status in /mcp.';
			return { ...message, sections: { ...message.sections, mcp_servers: [hint, ...servers].join("\n") } };
		}),
	}));
}
