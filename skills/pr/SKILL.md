---
name: pr
description: "Write a concise pull request body."
disable-model-invocation: true
---

Use the repo's template if it has one. Otherwise write **Summary** and **Evidence**: link the issue, explain what changed, and give concrete proof. Note rollback difficulty or blast radius when it matters. Use a diagram or before/after only when it clarifies the change.

Before drafting, use the spec's `Domain:` list or infer domains from the diff. Read matching `../../domains/<domain>/pr.md` guides if present. The repo's template takes precedence. Drafting does not authorize publishing.
