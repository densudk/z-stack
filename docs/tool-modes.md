# Pi tools

z-stack replaces the old `/bash-only` and `/codemode-only` toggles with one default tool set:

| Tool | Purpose |
| --- | --- |
| `bash` | Pi’s stock shell tool. Use it for text files and commands. |
| `codemode` | Discover and call tools in JavaScript. Run independent calls in parallel and return only the results you need. |
| `read_image` | Read a local JPEG, PNG, GIF, WebP, or BMP as an attachment using Pi’s normal image handling. Takes only `path` and rejects text, even when it has an image extension. |

## Discovery

Inside Codemode, use `return await api({ query: "search" })` to find tools or `return await api("github")` to inspect a namespace. Call a match with `await tools.<name>(args)`. Discovery never adds direct declarations.

Other active built-ins and extensions, including tools registered mid-session, stay callable through Codemode. MCP tools can use `direct`, `deferred`, or `codemode` exposure without changes to `mcp.json`. Pi’s exclusions, permissions, and restrictions on hidden and model-only tools still apply.

Keep Pi’s built-in Codemode extension enabled and `codemode.mode` at its default (`on`); `only` hides Bash and image reading too. This selection is not a security boundary. To restore Pi’s normal selection, disable `extensions/tool-modes` in `pi config` and reload.

If a namespace is missing, try `return await api("server")` with the server name. This waits for an in-progress connection. Check `/mcp` in the affected session for connection or sign-in errors. `pi mcp list` checks a separate connection. On stock Pi 1.10.0, use `/mcp reconnect <server>` after a failed startup.

## Verification

- `bash tests/check.sh` checks repository and installer invariants.
- `node --test tests/live/run.mjs` verifies the provider-facing declarations, native Bash and MCP discovery, and image-only reads without credentials.
- `PI_TEST_MCP_RECOVERY=1 node --test tests/live/run.mjs` also checks automatic recovery on Pi builds that retry failed MCP handshakes.
