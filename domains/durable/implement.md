# Durable workflow

Applies when state must survive retries, crashes, or concurrent actors.

**Backend.** One authority owns the state machine. Each transition, whether triggered by a user, timer or external event, is an atomic compare-and-set from an expected state, deduplicated by key. External claims are hints until verified with the source. Side effects go through an outbox with provider idempotency keys. Timeouts mean unknown: hold a pending state and reconcile. If the spec doesn't define a race or failure, fix the spec.
