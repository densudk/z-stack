# Bash-only mode

The z-stack extension makes Pi's built-in `bash` the only tool offered to the model. It is enabled by default when the package is installed. Use shell commands to inspect, edit, and verify files.

## Running commands

Pass `command` and, optionally, `timeout` in seconds:

```json
{"command":"git status --short","timeout":10}
```

Pi runs the command in the working directory and returns its output when it exits. Pi handles nonzero exits, cancellation, and output truncation. There is no default timeout; set one when a command might hang.

There are no z-stack job IDs, completion notices, or MCP bridge. `mcp/...` is treated like any other shell path. The old `ZSTACK_HANDOFF_MS` and `ZSTACK_MCP_ROOT` settings no longer apply.

## Disabling Bash-only mode

- **For one run:** launch Pi with `ZSTACK_BASH=0` to keep Pi's normal tool selection.
- **Persistently:** disable the z-stack extension with the package filter `"extensions": []` or `"extensions": ["!extensions/bash-only/*"]`.

## Verification

- `bash tests/check.sh` checks repository and installer invariants.
- `node --test tests/live/run.mjs` exercises the installed extension in disposable Pi sessions with a local scripted provider. No credentials are needed.
