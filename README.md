# z-stack

A small, coding-focused toolkit of agent skills and prompt templates. In Pi, it starts with [three tools](docs/tool-modes.md): Bash, deferred tool search, and an image-only reader. It installs no agent profiles or global instructions.

## Install

Clone or fork the repo, keep the checkout in place, and install from it:

```sh
pi install ./z-stack
bash install.sh pi
```

`pi install` loads skills, prompts, and the tool-modes extension from the checkout. `install.sh pi` links `PROMPT.md` as `~/.pi/agent/AGENTS.md` and never overwrites an existing file. Update with `git pull --ff-only`. Don't commit machine-local install links. Open a fresh session; use `/skill:<name>` for skills and `/show-me`, `/wait-what`, `/handoff`, or `/just-do-it` for prompts.

Skills come from the package for Pi. Don't also link them into `.agents/skills/` in a Pi workspace — Pi would discover them twice.

**Codex, Claude Code, and other Agent Skills clients**

```sh
bash install.sh codex        # or: claude, agents
```

Run from the project you want to configure, or pass its directory as the second argument. The installer links skills, `domains/` beside the skills directory, prompt commands (Claude) or wrappers (Codex), and `PROMPT.md` as the host's global instructions file. It refuses to overwrite conflicting files and can be run again.

- **Codex:** pick a skill with `$name`, including `$show-me` and the other prompt wrappers.
- **Claude Code:** use `/name` for skills and prompt commands.
- **Other clients:** `agents` installs the standard `.agents/skills/` layout. Copy text from `prompts/` when the host has no compatible custom commands. Invocation settings beyond the standard format are client-specific.

## Pi tools

Pi sessions with the extension start with `bash`, `tool_search`, and `read_image`. Set MCP server exposure to `deferred` to make its tools discoverable without loading them upfront. This replaces the old `/bash-only` and `/codemode-only` toggles.

See [Pi tools](docs/tool-modes.md) for MCP configuration and how to restore Pi’s normal selection.

## Catalog

Automatically discoverable: **diagnosing-bugs**, **tdd**, **codebase-design**. Everything else is explicit-only on the named hosts, or read as a reference by another skill.

| Task | Skill |
| --- | --- |
| Resolve scope, capture it, deliver it | `grill`, `spec`, `implement` |
| Manage z-stack itself | `z-stack` |
| Review or hand off a PR | `review-loop`, `pr`, `babysit-pr` |
| Examine a codebase or its domain | `audit`, `domain-modeling` |
| Polish UI, research, teach, or write instructions | `unslop`, `research`, `teach`, `writing-for-agents` |

`spec` publishes a GitHub issue by default. `implement` takes the issue or another spec and follows the repository's shipping policy. Its independent reviewer must already be available in the host; z-stack does not install one. `implement` never merges.

Domain guides live in `domains/<domain>/<step>.md`. `spec`, `implement`, and `review-loop` read the guide for the spec's `Domain:` line, inferred from the repo when absent.

Specs on a board include a status reminder. For direct work on other issues, link to [GitHub Project status](skills/spec/PROJECTS.md) from the project's own instructions. Set one Project in those instructions if the issue and repository do not identify it unambiguously.

[Working agreement](PROMPT.md): `install.sh` links it as the host's global instructions file and never overwrites an existing one.

## Migrating from pi-setup

Install z-stack, then remove the old Pi package source (use `pi list` for its exact spelling). Keep any personal skills and standalone tools outside the package cache before removing it. If search used the old environment extension, put its credentials in the search tool's own config or your shell environment. Don't restore a global instruction file just to load z-stack.

## Verify

```sh
bash tests/check.sh
```

See [third-party credits](THIRD-PARTY.md).
