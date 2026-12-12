# Pi tools

z-stack replaces the old `/bash-only` and `/codemode-only` toggles with one default tool set:

| Tool | Purpose |
| --- | --- |
| `bash` | Pi’s stock shell tool. Use it for text files and commands. |
| `tool_search` | Pi’s native discovery tool. Matches become callable after discovery and stay available on that session branch. |
| `read_image` | Read a local JPEG, PNG, GIF, WebP, or BMP as an attachment using Pi’s normal image handling. Takes only `path` and rejects text, even when it has an image extension. |

## MCP discovery

Set `"exposure": "deferred"` for each MCP server you want to use in Pi’s `mcp.json` or `/mcp`. Remove any `direct` overrides for tools you want to discover. Pi’s stock `codemode`-exposure MCP tools are also searchable by `tool_search` when their schemas can be declared. Tools configured as `direct` aren’t exposed by this loadout; `hidden` tools remain hidden. z-stack does not edit your MCP configuration or replace Pi’s connections, permissions, or tool execution.

The tool set is not a security boundary. To get Pi’s normal selection again, disable z-stack’s `extensions/tool-modes` in `pi config` and reload. Skills and prompt templates can stay installed. If you disable Pi’s built-in Tool Search extension, `tool_search` is unavailable.

## Verification

- `bash tests/check.sh` checks repository and installer invariants.
- `node --test tests/live/run.mjs` verifies the provider-facing declarations, native Bash and MCP discovery, and image-only reads without credentials.
