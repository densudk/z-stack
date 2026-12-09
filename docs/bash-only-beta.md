# Bash-only beta

The z-stack package ships a Pi extension that gives the model **exactly one tool: `bash`**. It is implemented in `extensions/bash-only/` and is declared in `package.json` (`pi.extensions`), so it is **enabled by default** whenever the package is installed.

> **Deviation from the issue.** Issue #1 describes an *opt-in* pilot. The plan in `docs/issue-1-bash-only-beta.md` makes the beta **default-on** (with a documented kill switch and disable path). This PR ships the default-on behavior; the deviation is recorded in the PR and the issue.

## What the model sees

- The provider declares only `bash`. The stock `bash` is replaced by the beta tool; `read`, `edit`, `write`, `grep`, `find`, `ls`, `powershell`, `codemode`, and `tool_search` are withdrawn (re-registered with `hidden` exposure), and the active set is forced to `["bash"]`. Hidden tools are ignored by `setActiveTools`, so `--tools`/`defaultTools` cannot re-expose them, and `tool_search` is gone, so there is no MCP activation path.
- Prompt guidance is appended: use bash for inspect/edit/verify, use job operations when a command detaches, and reach MCP servers from the catalog under `mcp/`. It also states the waiting rules: never sleep or block to wait for a job (`watch` is the bounded wait), and never read job log files directly (`output` is the bounded incremental path).

## The `bash` tool

Schema: provide **exactly one** of `command` or `job`, plus an optional `timeout`.

- `command` — a shell command.
  - Finishes within the handoff window (~3s, `ZSTACK_HANDOFF_MS`) → inline result: stdout/stderr, exit status, truncated to the last 2000 lines or 25KB (full output stays in the job logs).
  - Runs longer → returns promptly with `status: running` and an opaque job id. The same process keeps running under an **absolute** execution deadline (default 60s from start; `timeout` overrides, maximum 3600s). On deadline the process group is stopped, partial output is kept, and the outcome is reported as `timed_out`.
- `job` — `{ id, op }` where `op` is:
  - `status` — outcome, elapsed, exit code, deadline.
  - `output` — bounded incremental stdout/stderr via a byte `cursor` (`stream`, `cursor`, capped at 25KB).
  - `watch` — bounded wait for a terminal outcome (`maxWaitSeconds`, default 30, maximum 120).
  - `cancel` — SIGTERM, then SIGKILL after a grace period.
- Results render in the TUI: a status line (outcome, exit code, timing) plus the command's output. Collapsed, the card shows a bounded tail of the last few visual lines with a hint naming the expand key; `app.tools.expand` (Ctrl+O by default) toggles the full retained output, like the built-in shell renderer. Output capped at 25 KB / 2000 lines keeps its truncation note naming the job logs holding the complete output. Rendering is presentation only — the model-facing result is unchanged.
- Jobs are session-scoped; job ids are not durable across Pi restarts. A detached job that ends naturally (`completed`/`timed_out`) produces **one** completion notice, delivered as a steer: when the agent is idle it **starts a turn** (the agent is woken and can act on the result without polling); a job settling mid-stream is steered into the current turn as before. Inline results, cancellations, and shutdown do not produce notices.

Shell resolution uses Pi's `getShellConfig()` (no hardcoded `/bin/bash` — NixOS has none). Child processes inherit the session's `PI_*` variables.

## MCP catalog

Servers are declared under the agent-dir `mcp/` root (override with `ZSTACK_MCP_ROOT`):

```
<agent-dir>/mcp/
  servers/
    files.json        # one entry per server
    search.json
  servers.json        # optional: { "mcpServers": { ... } } single-file form
```

Each entry is `mcpServers`-shaped: `command`/`args`/`env`/`cwd` for stdio, `url`/`headers` for HTTP, plus `description`. Names must match `[A-Za-z0-9_-]+`; `command` and `url` are mutually exclusive; legacy `sse` is rejected. Case/underscore-insensitive duplicates are rejected with accumulated errors.

The extension loads the catalog at session start and calls `pi.registerMcpServer(name, { ...entry, exposure: "deferred" })`. Pi owns the connection lifecycle (transport, OAuth, retries, `/mcp` inspection, stdio cleanup). `deferred` exposure keeps catalog tools **out of declarations and out of every activation path** — they are reachable only through the bridge's `executeTool()` calls.

**Bridge** (from bash):

- `mcp/search [terms]` — list or search the local catalog snapshot (no MCP request).
- `mcp/<server> --help` — list a server's tools.
- `mcp/<server>/tools/<tool> --help` — show a tool's description and input schema.
- `mcp/<server>/tools/<tool> --name value` — invoke a tool (also `--name=value`, or one single-quoted JSON object; add `--pretty` for JSON output).

**These are not shell commands.** The bridge parses the invocation itself instead of running it, so pipes, redirects, and `&&` chaining are unavailable — one invocation per call. A quoted value may contain `|` or `&` literally (`--query 'a | b'`); an unquoted one is rejected with an explicit "not a shell" message rather than parsed as an argument. Output is already capped at 25KB, so there is nothing to pipe into `head`.

Named options arrive as strings and are coerced against the tool's input schema before the call: `--numResults 2` reaches a `type: "number"` field as the number `2`, `--pretty true` as a boolean. Options outside a closed schema are rejected with the known names and a "did you mean" hint; object or array values must go through the JSON positional object.

Results are capped at 25KB. A catalog entry with the same name as an `mcp.json` server **loses to the file**: Pi connects the `mcp.json` server and marks the registered catalog entry overridden (visible via `/mcp` or `pi mcp` status); the bridge reaches the `mcp.json` server. Resource reads are **not** bridged in this beta.

## Enable / disable

- **Enabled by default** when the package is installed.
- **One-run kill switch:** `ZSTACK_BASH=0` — the extension does nothing (stock Pi behavior). Useful for scripted A/B runs.
- **Disable for good:** Pi's settings package filter for z-stack — `"extensions": []` or `["!extensions/bash-only/*"]` — or run Pi without the package (`--no-extensions`, or uninstall).

Environment knobs: `ZSTACK_BASH` (kill switch), `ZSTACK_MCP_ROOT` (catalog root), `ZSTACK_HANDOFF_MS` (inline/detach handoff window, default 3000).

## Files

| File | Role |
| --- | --- |
| `extensions/bash-only/index.ts` | Extension wiring: bash override + withdrawals, active-set enforcement, catalog registration, prompt section, job lifecycle, completion notices |
| `extensions/bash-only/tool.ts` | The `bash` tool schema, run/job/MCP dispatch, rendering |
| `extensions/bash-only/jobs.ts` | `JobManager`: spawn, handoff, deadline, job ops, logs, cancellation, shutdown |
| `extensions/bash-only/mcp.ts` | Catalog loading/validation, bridge command parsing, tool-name mapping, result formatting |
| `extensions/bash-only/shapes.ts` | Pure constants/types/helpers (no Pi imports) |

## Verification

- `bash tests/check.sh` — repo invariants (manifest, extension modules, skill catalog, links, installer idempotency/collision).
- `node --test tests/jobs/jobs.test.ts tests/mcp/mcp.test.ts` — deterministic job-manager and catalog/bridge tests (no Pi imports).
- `node tests/live/run.mjs` — end-to-end live checks in disposable Pi sessions (isolated agent dirs, no production state): provider sees only `bash`; inline/detached/job lifecycle; withdrawn tools and the re-exposure guard; MCP bridge (search/help/invoke) with `mcp.json` precedence; a model workflow using bash only, with a stock Pi A/B reference.

See [examples/mcpfs/README.md](../examples/mcpfs/README.md) for a synthetic example catalog and a fixture MCP server exercised through the bridge. Test only with non-production credentials.