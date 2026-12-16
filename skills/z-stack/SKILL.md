---
name: z-stack
description: Explain, customize, migrate or update Z-stack itself in Pi. Use for organizing skills, adding domains, or syncing a personal Z-stack checkout with upstream, not ordinary project work.
---

Resolve this file's symlinks. The package root is two levels above its directory. Check `pi list` against that path. Explain from the installed version; edit only the user's working checkout, never Pi's managed cache. For setup or migration, follow [the migration guide](../../docs/migrate.md). For usage, see [the README](../../README.md). Answer questions without changing anything.

## Where behavior belongs

- A mode sets how we work together: `spec` agrees scope, `implement` builds, `audit` reviews, `research` finds evidence, `teach` develops understanding. Add a mode only for a distinct interaction the user needs.
- A capability performs a task or supplies a technique (for example, `tdd`). Keep an independently useful command like `pr` or `babysit-pr` as a skill, even if another skill calls it. Don't turn a checklist into a new mode.
- Both can specialize. Put only the differences in `domains/<domain>/<skill>.md`. Make the skill list applicable guides relative to its directory and read them before acting. Follow explicit domains first, otherwise infer from the task. No matching guide means use the base skill alone. Keep shared expertise in one referenced source, not copies per mode.
- General working agreement → `PROMPT.md`; project facts → that project's `AGENTS.md`; shortcuts → `prompts/`; executable capabilities → `extensions/` and the Pi manifest. Preserve independent packages and their filters unless migration is requested.

Domain guides are user-created. Never include personal guides in upstream changes.

## Change

1. Before editing instructions read [writing-for-agents](../writing-for-agents/SKILL.md). Identify the observed problem and one example that would prove the fix.
2. Edit the smallest owner. Preserve existing names, activation rules, assets and callers unless changing them is the goal. Prefer deleting redundant instructions. Never stage unrelated work.
3. Run `bash tests/check.sh` and check the example. Show the diff and anything unverified. Commit after approval, naming the problem. Tell the user to `/reload` after changes to the installed checkout.

## Sync

1. Require a clean checkout. Inspect remotes and tracking branches. For general updates fetch `upstream`; use `origin` only if verified as the general repo. For personal device sync fetch the private tracking branch instead. Verify the target branch; never assume the two remotes mean the same thing.
2. Inspect the incoming diff before running any new code. For general updates, merge on a temporary branch in a separate worktree, not the live checkout. For personal sync require a fast-forward; stop on divergence. Review both textual conflicts and silent changes to local behavior, tools and activation. Ask if both intents can't hold.
3. In the candidate tree run `bash tests/check.sh` and check personal workflows. Show the diff against the live branch and summarize behavior changes. After approval, recheck the live checkout is clean and unchanged, fast-forward to the reviewed commit, remove only temporary resources you created, then `/reload`. Never push unasked or publish personal changes upstream.
