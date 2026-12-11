# Pi tool modes

Both modes start off. With neither enabled, Pi uses its normal tool selection.

| Toggle in the Pi TUI | What the model sees |
| --- | --- |
| `/bash-only` | Only Pi's stock `bash`. Commands return when they finish; `timeout` is optional. |
| `/codemode-only` | Only Pi's native `codemode`. Scripts can discover and call the underlying tools. |

The active mode appears in the footer. Run the same command again to restore the previous tool selection, or run the other command to switch modes directly. The toggles do not change Pi's settings on disk. `/codemode-only` requires the built-in Codemode extension to be enabled in `pi config`.

## What's available through Codemode

- The stock defaults are `bash`, `read`, `write`, and `edit`. Optional built-ins such as `find`, `ls`, and `grep` are included only if enabled in Pi.
- Callable tools from other extensions and configured MCP servers can be found with `api(...)`, `searchTools(...)`, or `ALL_TOOLS`, then called through `tools`. Tools that Pi excludes or that are explicitly `hidden` or `model-only` are not made callable.
- Pi still handles MCP connections, tool permissions, and execution. This extension changes what the model sees, not the tools' permissions.

## Verification

- `bash tests/check.sh` checks repository and installer invariants.
- `node --test tests/live/run.mjs` verifies the toggles and exercises real Bash, Codemode, custom, and MCP calls with a local scripted provider. No credentials are needed.
