---
name: diagnosing-bugs
description: "Reproduce and diagnose a hard bug or performance regression."
---

1. Find a small repeatable check for the exact symptom. For performance, capture a baseline first. For intermittent bugs, record the reproduction rate.
2. Use the evidence to test one hypothesis at a time. Redact secrets from logs and traces. If you cannot reproduce the problem, separate observations from guesses and say what evidence is missing.
3. Fix the cause. Add a regression test when it can exercise the real failure. Rerun the original repro and remove temporary instrumentation.
