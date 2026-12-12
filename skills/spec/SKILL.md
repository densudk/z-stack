---
name: spec
description: "Turn agreed scope into one GitHub issue or local spec."
disable-model-invocation: true
---

Write the problem, observable success criteria, how to verify them, and what's out of scope. If an unresolved choice blocks the spec, name it and stop. Don't implement or put shipping modes in the spec. Record `Domain: <name>` in the issue.

Domain guide: take the domain from the spec's `Domain:` line, else infer it from the repo.
If `../../domains/<domain>/spec.md` exists, read it and follow it. Otherwise continue without one.

Publish one GitHub issue by default and return its URL. Read [GitHub Project status](PROJECTS.md) for board placement. If it goes on a board, include that Project and a one-line reminder of its status transitions in the issue so the next agent sees them even outside implement. Write a local Markdown file only when asked; return its path. If GitHub publishing fails, report it instead of silently switching to a file.
