---
name: z-stack
description: Manage z-stack itself. Change a skill, add or refine a domain guide, or merge upstream.
disable-model-invocation: true
---

The repo root is two levels above this file, after resolving symlinks. Work there.
Before editing any instruction, read [writing-for-agents](../writing-for-agents/SKILL.md).

## Principles
- Skills are domain-neutral steps. Domain knowledge goes in `domains/<domain>/<step>.md`.
- Facts about one project go in that project's AGENTS.md, not here.
- Add a rule only for a failure or success actually observed. Name it in the commit message.
- Prefer editing or deleting a rule over adding one.
- Create a file only when it has content.

## Change
1. State the observed problem and how you'll know it is fixed.
2. Make the smallest edit in the one place that owns the behavior.
3. Run `tests/check.sh`.
4. Show the diff. Commit after the user approves.

## Sync
1. Require a clean checkout. Fetch `upstream`, or `origin` if there is no `upstream`.
2. Create a branch in a separate worktree and merge there. The live checkout is what agents load.
3. Resolve conflicts keeping the intent of local changes. Ask if both intents can't hold.
4. Read the incoming diff even if the merge was clean: look for rules that contradict local ones, and for new executable code.
5. Run `tests/check.sh`. Show the diff against the current branch and summarize behavior changes.
6. After approval, fast-forward the live checkout and remove the worktree. Never push unasked.
