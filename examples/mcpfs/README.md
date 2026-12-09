# mcpfs example

A **synthetic** example catalog and a dependency-free fixture MCP server for exercising the
bash-only beta's shell bridge. Synthetic data only — no production credentials, no real
Files MCP implementation. See [docs/bash-only-beta.md](../../docs/bash-only-beta.md).

## Fixture server

`fixture/mcp-server.mjs` is a minimal MCP stdio server (newline-delimited JSON-RPC 2.0) that
exposes two file tools confined to a sandbox directory, plus one typed-argument tool:

- `read_text_file` — `{ path }` (relative to the sandbox root)
- `write_text_file` — `{ path, content }`
- `repeat_text` — `{ text, times }`, where `times` must be a number; the server rejects anything
  else, so a live call proves named options are coerced against the schema

```sh
node examples/mcpfs/fixture/mcp-server.mjs /tmp/mcpfs-sandbox
```

## Example catalog entry

Declare a server under the agent-dir `mcp/` root (default `~/.pi/agent/mcp/`, override with
`ZSTACK_MCP_ROOT`). One JSON file per server, `mcpServers` shape. Point `args` at the fixture
using an **absolute** path to your checkout:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/z-stack/examples/mcpfs/fixture/mcp-server.mjs", "/tmp/mcpfs-sandbox"],
  "description": "Synthetic file server for the bash-only beta bridge test."
}
```

Save it as `<agent-dir>/mcp/servers/files.json`. Pi loads it natively at session start
(`deferred` exposure: never declared, bridge-only).

## Exercise the bridge

From a bash-only beta session:

```sh
mcp/search                                  # list the catalog
mcp/files/tools/read_text_file --help       # description + input schema
mcp/files/tools/read_text_file --path hello.txt   # invoke (service-backed read)
mcp/files/tools/write_text_file --path note.txt --content 'hello'
```

A same-named `mcp.json` server wins over this catalog entry: Pi connects the `mcp.json` server and
marks the registered entry overridden (visible via `/mcp`); the bridge reaches the `mcp.json` server.
Resource reads are not bridged in this beta.