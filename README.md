# z-stack

A small, coding-focused toolkit of agent skills and prompt templates. It also ships a Pi extension with optional [Bash-only and Codemode-only modes](docs/tool-modes.md). It installs no agent profiles or global instructions.

## Install

**Pi**

```sh
pi install git:github.com/densudk/z-stack
```

Open a fresh session. Use `/skill:<name>` for skills and `/show-me`, `/wait-what`, `/handoff`, or `/just-do-it` for prompts.

**Codex, Claude Code, and other Agent Skills clients**

```sh
git clone https://github.com/densudk/z-stack.git ~/dev/z-stack
bash ~/dev/z-stack/install.sh codex        # or: claude, agents
```

Run the installer from the project you want to configure, or pass its directory as the second argument. Pass `"$HOME"` for a personal install. It links individual resources from the checkout, refuses to replace conflicting files, and can be run again. Keep the checkout in place and use `git pull --ff-only` to update. Don't commit machine-local install links.

- **Codex:** pick a skill with `$name`, including `$show-me` and the other prompt wrappers. No deprecated custom prompts are needed.
- **Claude Code:** use `/name` for skills and prompt commands.
- **Other clients:** `agents` installs the standard `.agents/skills/` layout. Copy text from `prompts/` when the host has no compatible custom commands. Invocation settings beyond the standard format are client-specific.

Pi also discovers `.agents/skills/`. Avoid installing the same catalog twice into overlapping Pi scopes.

## Pi tool modes

Both modes are off by default. In the Pi TUI, `/bash-only` exposes only stock Bash, and `/codemode-only` exposes only native Codemode with the default tools, callable extension tools, and MCP tools available inside scripts. Run the same command again to restore normal tools, or run the other command to switch modes.

See [Pi tool modes](docs/tool-modes.md) for what is available in each mode.

## Catalog

Automatically discoverable: **diagnosing-bugs**, **tdd**, **codebase-design**. Everything else is explicit-only on the named hosts, or read as a reference by another skill.

| Task | Skill |
| --- | --- |
| Resolve scope, capture it, deliver it | `grill`, `spec`, `full-send` |
| Review or hand off a PR | `review-loop`, `pr`, `babysit-pr` |
| Examine a codebase or its domain | `audit`, `domain-modeling` |
| Polish UI, research, teach, or write instructions | `unslop`, `research`, `teach`, `writing-for-agents` |

`spec` publishes a GitHub issue by default. `full-send` takes the issue or another spec and follows the repository's shipping policy. Its independent reviewer must already be available in the host; z-stack does not install one. `full-send` never merges.

Specs on a board include a status reminder. For direct work on other issues, link to [GitHub Project status](skills/spec/PROJECTS.md) from the project's own instructions. Set one Project in those instructions if the issue and repository do not identify it unambiguously.

[Optional baseline](PROMPT.md): copy it into project instructions only if useful. No installer loads it.

## Migrating from pi-setup

Install z-stack, then remove the old Pi package source (use `pi list` for its exact spelling). Keep any personal skills and standalone tools outside the package cache before removing it. If search used the old environment extension, put its credentials in the search tool's own config or your shell environment. Don't restore a global instruction file just to load z-stack.

## Verify

```sh
bash tests/check.sh
```

See [third-party credits](THIRD-PARTY.md).
