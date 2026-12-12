---
name: implement
description: "Implement, prove, review, and ship one agreed spec."
disable-model-invocation: true
---

1. Read the issue or file given as the argument. With no argument, use the conversation. Stop if the success criteria aren't observable. For linked issue work, follow [GitHub Project status](../spec/PROJECTS.md) from the start.
2. Read the repo's written shipping policy. Default to a branch and PR. A direct push requires explicit repo policy; the spec location never determines how to ship. Preserve unrelated changes.
3. Implement the smallest complete change and run the checks that prove the success criteria. Bring up the app if proof requires observing it.
4. Get independent review: give one fresh reviewer the spec, the diff against the base, the proof, and any domain guides you used, using the host's available reviewer tool. Verify findings, fix real ones, rerun affected checks, and have changed behavior reviewed again. Stop after three rounds. Stop before publishing if proof or review is unavailable or a blocker remains.
5. For a PR, read [pr](../pr/SKILL.md). Follow the repo's shipping policy and update issue status as appropriate. Never merge. Return the PR or pushed commit and the proof.

Domain guides: take the domains from the spec's `Domain:` line; without one, list `../../domains/` and pick those that fit.
For each, read `../../domains/<domain>/implement.md` if it exists and follow it. Otherwise continue without one.
