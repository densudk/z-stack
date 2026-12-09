# z-stack

A small, coding-focused toolkit of agent skills and prompt templates. It also ships one Pi extension — the [bash-only beta](docs/bash-only-beta.md) — enabled by default; it installs no agent profiles or global instructions.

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

## Bash-only beta

The package ships a Pi extension that gives the model exactly one tool (`bash`): commands that finish quickly return inline, longer commands detach into a job you can watch, read, and cancel, and cataloged MCP servers are reachable from the shell. It is **enabled by default** when the package is installed, and the provider sees only `bash` (the other built-in tools are withdrawn).

- **MCP catalog:** servers are declared under `<agent-dir>/mcp/servers/` (one JSON file per server, `mcpServers` shape). They are loaded natively by Pi; the model reaches them from bash with `mcp/search`, `mcp/<server>/tools/<tool> --help`, then `mcp/<server>/tools/<tool> --name value`. A same-named `mcp.json` server wins over a catalog entry.
- **Invocation records:** every command that runs through the job manager produces one fixed-size record (command, cwd, outcome, exit code, output bytes, and a path to its trace file) persisted as a session entry — provenance you can audit, never shown to the model. MCP bridge calls and `job` ops are not recorded in this beta.
- **One-run kill switch:** `ZSTACK_BASH=0` makes the extension do nothing (stock Pi behavior).
- **Disable for good:** use Pi's settings package filter for z-stack (`"extensions": []` or `["!extensions/bash-only/*"]`), or run Pi without the package.

Design notes, the job model, and verification: [docs/bash-only-beta.md](docs/bash-only-beta.md). Synthetic example catalog and a fixture MCP server: [examples/mcpfs/README.md](examples/mcpfs/README.md).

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
