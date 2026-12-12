# Web app

**Frontend.** Build from a behavioral spec ([behavior-spec](../behavior-spec/SKILL.md)): screens, transitions, and who-sees-what-when are fixed by the spec; the UI implements that flow. Use Arc components and blocks via its MCP tools; keep one design system.

**Backend.** Model the workflow as an idempotent state machine: every spec transition is a server operation, safe to retry, keyed so replays can't double-apply. Verify external claims (webhooks, redirects) before acting. Apply distributed-systems defaults — timeouts, retries, optimistic concurrency — so races, duplicates, and partial failures follow the spec's transitions instead of producing unexpected behavior.
