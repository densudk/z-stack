# Web app

**Frontend.** Implement the flow in the behavioral spec: it fixes screens, transitions and who sees what when. Render from server state, so reloads and back navigation resume correctly and nothing shows success until the server confirms it. Before building UI, load the relevant Arc MCP skills and follow them; use Arc components and blocks, in one design system. If the spec doesn't cover a state, flag it rather than invent one.

**Backend.** The server owns the state machine. Each transition, whether triggered by a user, timer or webhook, is an atomic compare-and-set from an expected state, deduplicated by key. External claims are hints until verified with the source. Side effects go through an outbox with provider idempotency keys. Timeouts mean unknown: hold a pending state and reconcile. If the spec doesn't define a race or failure, fix the spec.
