# Z-stack

Z-stack is a modality-driven setup for the Pi coding agent. **Choose what you want Pi to do, not which specialist to call.** Pi picks up the relevant domain knowledge from your editable copy of Z-stack.

| When you want to… | Try this in Pi |
| --- | --- |
| Agree on what to build | `/skill:spec Work out how offline drafts should behave with me.` |
| Build what you agreed on | `/skill:implement Build the draft recovery we just agreed on.` |
| Review without changing anything | `/skill:audit Review draft recovery for data loss.` |
| Get an answer backed by sources | `/skill:research What does this browser guarantee about local storage?` |
| Learn to reason about it yourself | `/skill:teach Walk me through how this codebase saves a draft.` |

Use any mode on its own. `spec` publishes a GitHub issue by default; ask for a local file instead if you prefer. `implement` verifies the result and requires an independent reviewer before publishing. It never merges.

## Set up from an existing Pi session

Paste this once. It works for a fresh setup too.

```text
Set up Z-stack as my editable local Pi package. Reuse my existing Z-stack
checkout if suitable, otherwise clone https://github.com/densudk/z-stack
into a free directory under ~/dev. Read docs/migrate.md there and follow it.
Preserve originals and standalone capabilities. Reuse existing modes
before inventing new ones. Back up before changing anything, ask before
conflicts or disabling anything, verify the result and give me a rollback.
Don't publish my setup. Finish with just the commands I need to get started.
```

[What the migration does](docs/migrate.md) · [Pi tool selection](docs/tool-modes.md) · [Credits](THIRD-PARTY.md)

## Modes, capabilities and domains

A **mode** defines how we work together. A **capability** is a task or technique you can use on its own or within a mode. For example, `implement` can use `tdd` without changing the goal. Other capabilities produce a specific result: `/skill:pr` drafts a PR body, `/skill:babysit-pr` watches CI. Call them directly or let a mode reuse them. A **domain** specializes either kind of skill for a subject. For example, [pr](skills/pr/SKILL.md) uses [web evidence](domains/web/pr.md) for visible changes. You don't need a `web-pr` command.

The [z-stack skill](skills/z-stack/SKILL.md) is discoverable. Ask Pi “Where does this skill fit in Z-stack?” or “Review upstream Z-stack updates against my setup.” Use `/skill:z-stack` to invoke it explicitly.

## Make it yours

Teaching means asking you to reason, then adapting to your answer. Teaching a codebase means tracing a real call and asking you to predict what happens next.

- Change how Pi teaches everything: edit [skills/teach/SKILL.md](skills/teach/SKILL.md).
- Change how it teaches code: edit [domains/codebase/teach.md](domains/codebase/teach.md).
- Change how it builds for the web: edit [domains/web/implement.md](domains/web/implement.md).

You can ask Pi to make the edit: “When teaching me a codebase, have me predict what survives a restart. Show me the change.” Review it, then `/reload` and try it. No new command or reinstall needed.

Pi is the only supported runtime. Keep one working checkout per device. For private sync, use a private `origin` with the general Z-stack repository as `upstream`, not two installed packages. Clone your private repo on each device, run `pi install /absolute/path/to/checkout`, and pull your changes there. [Update and sync instructions](docs/migrate.md).
