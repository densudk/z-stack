A behavioral spec is a contract, not a design: it pins down what the system does and stays silent on pixels. Use it for a whole system or a single feature, whenever workflows cross screens, roles, or lifecycle states. Skeleton: [spec-template](spec-template.md).

Write in this order:

1. **Global rules.** Invariants every screen must honor: source of truth, what counts as proof, what must never happen. Derive each from a concrete failure mode, not a preference.
2. **State flow.** One mermaid flowchart: screens and states as nodes, transitions labeled with the triggering condition. Include unhappy paths, not only the happy path.
3. **Per screen.** For every node: what it shows, what it does, which transitions it offers, and who sees it in which state (role × state). No screen or transition left unnamed.
4. **Out of scope.** Explicit exclusions to fence the implementer.

Leave layout, routes, and style open unless the brief fixes them. When revising, mark additions `(new)` and cite old screen numbers as `was N`.

Done when every user-triggered edge appears on some screen and every screen appears in the flowchart. Publish via [spec](../../skills/spec/SKILL.md); build via [implement](../../skills/implement/SKILL.md).
