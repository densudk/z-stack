import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const WITHDRAWN_TOOLS = ["read", "edit", "write", "grep", "find", "ls", "powershell", "codemode", "tool_search"];

export default function (pi: ExtensionAPI) {
	if (process.env.ZSTACK_BASH === "0")
		return;

	const selectBash = () => pi.setActiveTools(["bash"]);
	pi.on("session_start", () => {
		const registered = new Set(pi.getAllTools().map((tool) => tool.name));
		for (const name of WITHDRAWN_TOOLS) {
			if (registered.has(name)) {
				pi.registerTool({
					name,
					label: name,
					description: "Withdrawn by z-stack. Use bash instead.",
					parameters: Type.Object({}),
					exposure: "hidden",
					async execute() {
						throw new Error(`${name} is withdrawn; use bash instead.`);
					},
				});
			}
		}
		selectBash();
	});

	// Reassert the selection if other extensions registered tools after startup.
	pi.on("before_agent_start", selectBash);
}
