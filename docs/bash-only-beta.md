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

## Invocation records

Every bash invocation produces exactly one **structured invocation record**, persisted as a `zstack-invocation` session entry (`pi.appendEntry`) and rendered in the transcript. Records are extension data: they are **never sent to the model**, and a record never changes what the command returns.

| Field | Meaning |
| --- | --- |
| `schema`, `id`, `toolCallId`, `jobId` | Record version, record id, the tool result that produced it, and the job id (null when the invocation returned inline) |
| `command`, `cwd`, `startedAt`, `durationMs`, `wallTimeSeconds` | What ran, where, and for how long |
| `outcome`, `exitCode`, `error`, `backgroundWriters` | `completed` / `timed_out` / `cancelled`; the shell's exit code (128 + signal for a death); a spawn diagnostic when nothing ran; `backgroundWriters` is true only when the deadline hit **after** the shell had already exited |
| `trace`, `traceTruncated` | Post-expansion bash trace, capped at 5KB with the cap named when it bit |
| `executables` | Resolved, canonicalized paths of the executables the trace shows. Deduplicated, in trace order. Words the shell runs itself (builtins, keywords) are never listed, and shell-level commands are not here |
| `envNames` | Which curated session variables were present (`PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`). Only names; values are never recorded, and a recorded value that appears literally in recorded text is substituted with `[redacted:<name>]` |
| `output` | `bytes`, `lines`, `truncated` (the model-facing 25KB/2000-line cap), and `fullOutputPath` — the job's log directory holding both streams when the cap bit |
| `observation` | `complete`, `partial`, or `unavailable`, with the reason |

Redaction runs **before** the cap, so the 5 KB bound always holds even when a marker is longer than the value it replaces; the cap drops whole lines first, so a marker is never split.

**What it costs.** One extra `compgen -b -k` probe runs the first time a bash invocation is recorded in a process (about 2s worst case, cached per shell afterwards), and every invocation pays a trace tail read plus a path lookup per traced command word, bounded by the 5KB cap. `SHELLOPTS` and `BASH_XTRACEFD` are in the child's environment, so any descendant can see them; `envNames` lists the curated session variables, not these.

**How the trace is taken.** The shell is spawned with `SHELLOPTS=xtrace` and `BASH_XTRACEFD=3`, and the trace descriptor is placed at stdio slot 3 — never stderr, so command output is untouched. Bash children (including `bash -c` and `./script.sh`) inherit tracing and are traced with `+`/`++` prefixes. No privileges, no ptrace, and builtins and redirections that produce no `execve` are still seen.

**Observation honesty.** The record says what it observed and nothing more:

- `complete` — the descriptor was established, the trace was readable, and no untraced script was detected.
- `partial` — code bash cannot trace ran: a script under a non-bash interpreter (`./inner.py`, read from its shebang), an interpreter invoked on a script (`python3 inner.py`, `env python3 inner.py`, recognised by name), or an interpreter running inline code (`python3 -c …`). The reason names what ran.
- `unavailable` — tracing could not be established: a non-bash shell, no descriptor, or an unreadable trace file.

A command bash legitimately does not trace — a comment, or a command that turns xtrace off — is a **complete** observation with an empty trace, not a failure. Interpreter recognition is name-based (`SCRIPT_INTERPRETERS` in `records.ts`): a program outside that set, and any program that runs its own interpreters internally (a package manager, a build tool), is reported as complete. Detecting those needs process instrumentation, which is deferred.

Three deliberate limits, stated rather than papered over:

- Recorded text is redacted wherever a curated value appears literally — the command and the trace both. The command is otherwise verbatim, and the trace still shows what expanded, so provenance survives the substitution.
- A signal death is recorded as the shell's `128 + signal` exit code, the same convention the job view reports.
- `trace.log` grows for the life of the invocation, like `stdout.log` and `stderr.log`; only the record is capped.

The trace is the observation, and the record never claims more than it saw.

**Reading records.** They live in the session JSONL next to the messages:

```sh
jq -c 'select(.type == "custom" and .customType == "zstack-invocation") | .data' "$PI_SESSION_FILE"
```

Records are appended as invocations finish, including cancelled and timed-out ones, so an audit sees the invocation that never completed.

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
| `extensions/bash-only/records.ts` | Invocation records: trace reading, executable resolution, redaction, record assembly (no Pi imports) |

## Verification

- `bash tests/check.sh` — repo invariants (manifest, extension modules, skill catalog, links, installer idempotency/collision).
- `node --test tests/jobs/jobs.test.ts tests/mcp/mcp.test.ts tests/jobs/records.test.ts` — deterministic job-manager, catalog/bridge, and invocation-record tests (no Pi imports).
- `node tests/live/run.mjs` — end-to-end live checks in disposable Pi sessions (isolated agent dirs, no production state): provider sees only `bash`; inline/detached/job lifecycle; withdrawn tools and the re-exposure guard; MCP bridge (search/help/invoke) with `mcp.json` precedence; a model workflow using bash only, with a stock Pi A/B reference; the disable path; idle wake on job completion; and invocation records persisted in the session file while staying out of the provider context.

See [examples/mcpfs/README.md](../examples/mcpfs/README.md) for a synthetic example catalog and a fixture MCP server exercised through the bridge. Test only with non-production credentials.