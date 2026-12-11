import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Mode = "bash" | "codemode";
const DEFAULT_TOOLS = new Set(["bash", "read", "write", "edit"]);

export default function (pi: ExtensionAPI) {
	let mode: Mode | undefined;
	let normal = new Set<string>();
	let selected = new Set<string>();

	function rememberNewTools() {
		for (const name of pi.getActiveTools()) {
			if (!selected.has(name))
				normal.add(name);
		}
	}

	function selectTools() {
		if (mode === "codemode") {
			// Direct tools must stay active to be callable. Filter their declarations
			// at request time without replacing any registered tools.
			const direct = pi.getAllTools().filter(({ name, exposure, sourceInfo }) =>
				exposure === "direct" && name !== "codemode" && name !== "tool_search" &&
				(sourceInfo.path !== `builtin:${name}` || DEFAULT_TOOLS.has(name) || normal.has(name)),
			);
			selected = new Set(["codemode", ...direct.map(({ name }) => name)]);
		}
		else {
			selected = mode === "bash" ? new Set(["bash"]) : normal;
		}
		pi.setActiveTools([...selected]);
	}

	for (const [tool, label] of [["bash", "Bash"], ["codemode", "Codemode"]] as const) {
		pi.registerCommand(`${tool}-only`, {
			description: `Toggle ${label} as the only model-facing tool`,
			async handler(_args, ctx) {
				await ctx.waitForIdle();
				if (mode !== tool && !pi.getAllTools().some(({ name }) => name === tool)) {
					ctx.ui.notify(`${label} is unavailable in this session.`, "warning");
					return;
				}
				if (mode)
					rememberNewTools();
				else
					normal = new Set(pi.getActiveTools());
				mode = mode === tool ? undefined : tool;
				selectTools();
				ctx.ui.setStatus("zstack-tool-mode", mode ? `${label}-only` : undefined);
				ctx.ui.notify(mode ? `${label}-only mode enabled.` : "Restored Pi's normal tools.", "info");
			},
		});
	}

	// Refresh before native Codemode builds its prompt, to include newly registered tools.
	pi.on("before_agent_start", ({ systemPromptOptions }) => {
		if (!mode)
			return;
		rememberNewTools();
		selectTools();
		const snippet = systemPromptOptions.toolSnippets[mode];
		const tools = [snippet ? `- ${mode}: ${snippet}` : `- ${mode}`];
		if (mode === "codemode") {
			const core = pi.getActiveTools().filter((name) => DEFAULT_TOOLS.has(name));
			if (core.length)
				tools.push(`Call ${core.map((name) => `\`tools.${name}\``).join(", ")} in Codemode scripts.`);
			tools.push("Use `api(...)` or `ALL_TOOLS` inside Codemode to discover other callable tools.");
		}
		systemPromptOptions.sections.tools = tools.join("\n\n");
	});

	// Pi or another extension can activate tools during a run (e.g. MCP discovery).
	// Keep the request-facing filter separate from the tools Codemode can call.
	pi.on("context_with_system", ({ messages }) => {
		if (!mode)
			return;
		return { messages: messages.map((message) => {
			if (message.role !== "system" || !message.toolsAdded?.some(({ name }) => name !== mode))
				return message;
			return { ...message, toolsAdded: message.toolsAdded.filter(({ name }) => name === mode) };
		}) };
	});
}
