---
name: babysit-pr
description: "Watch a PR's CI and address failures."
disable-model-invocation: true
---

Run `gh pr checks <PR> --watch` and diagnose real failures before editing. Fix failures in scope, rerun checks, and report when CI passes or why it is blocked. Green CI does not mean review is complete. Do not monitor review threads or merge.
