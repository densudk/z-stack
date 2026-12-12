---
name: review-loop
description: "Get independent review of a change before shipping."
disable-model-invocation: true
---

Give one fresh reviewer the spec, diff against the base, and proof. Use the host's available reviewer tool, not a particular agent profile. Ask for bugs, missing requirements, and risky gaps in the checks. Pass any domain guides you used to the reviewer.

Verify findings, fix real ones, rerun affected checks, and have changed behavior reviewed. Stop at three rounds or approval, whichever comes first. Missing review or an unresolved blocker is not approval; report it without shipping.

Domain guide: take the domain from the spec's `Domain:` line, else infer it from the repo.
If `../../domains/<domain>/review.md` exists, read it and follow it. Otherwise continue without one.
