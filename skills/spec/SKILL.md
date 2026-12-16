---
name: spec
description: "Turn agreed scope into one GitHub issue or local spec."
disable-model-invocation: true
---

First establish shared understanding: restate the intended behavior and resolve consequential ambiguities with the user before publishing. Write the problem, observable success criteria, how to verify them, and what's out of scope. If an unresolved choice blocks the spec, name it and stop. Don't implement or put shipping modes in the spec. List matching user-created domains on a `Domain:` line in the issue, if any.

Domain guides: take the domains from the spec's `Domain:` line; without one, list `../../domains/` and pick those that fit.
For each, read `../../domains/<domain>/spec.md` if it exists and follow it. Otherwise continue without one.

Publish one GitHub issue by default and return its URL. Read [GitHub Project status](PROJECTS.md) for board placement. If it goes on a board, include that Project and a one-line reminder of its status transitions in the issue so the next agent sees them even outside implement. Write a local Markdown file only when asked; return its path. If GitHub publishing fails, report it instead of silently switching to a file.
