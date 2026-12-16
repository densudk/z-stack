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

	// Pi's MCP section recommends tool_search for deferred servers. Codemode
	// already lists their namespaces and handles servers still connecting.
	pi.on("before_agent_start", ({ systemPromptOptions }) => {
		selectTools();
		const { sections } = systemPromptOptions;
		delete sections.mcp_servers;
		if (pi.getActiveTools().includes("codemode")) {
			const hint = "Discover other tools, including MCP tools, with `await api(...)` in codemode. Call them with `tools.<name>(args)`.";
			sections.codemode = [sections.codemode, hint].filter(Boolean).join("\n");
		}
	});
}
