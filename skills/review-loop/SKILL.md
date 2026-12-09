---
name: review-loop
description: "Get independent review of a change before shipping."
disable-model-invocation: true
---

Give one fresh reviewer the spec, diff against the base, and proof. The reviewer is a fresh `pi` process started from bash, run bare — no extensions, no packages, no skills, no MCP servers: give it a throwaway agent dir holding only the provider credentials (auth.json, models.json, and a settings.json naming the default provider/model) and a neutral working directory, so it cannot inherit the repo's own tooling or guidance. Point it at the spec, diff, and proof files and ask for bugs, missing requirements, and risky gaps in the checks.

Verify findings, fix real ones, rerun affected checks, and have changed behavior reviewed. Stop at three rounds or approval, whichever comes first. Missing review or an unresolved blocker is not approval; report it without shipping.
