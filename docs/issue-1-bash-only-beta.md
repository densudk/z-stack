# Plan: Issue #1 — Pilot a Bash-only Pi extension with async jobs and MCPFS

Status: draft plan, not yet implemented. Beta inside the z-stack Pi package, on by
default ("just works"). No core fork, no Mason changes.

## Approach in one paragraph

Ship a new extension in the z-stack package that is active by default and (a)
registers an override of the built-in `bash` tool and **withdraws every other tool**
(built-ins, `codemode`, `tool_search`) by re-registering them with `hidden`
exposure, so the provider sees exactly `bash` — not hidden-as-deferred, not
deactivated-but-registered, not exposed at all — and (b) adds an async job layer to
that one tool: commands that do not finish within ~1 second detach and return a job
ID, while the process keeps running under an absolute execution deadline (default
60 s from start, model-supplied `timeout` in seconds overrides). Job
status/output/watch/cancel are operations on the same `bash` tool, not new schemas.
MCP servers are loaded **natively**: the extension reads a catalog under the
configured `mcp/` root and registers each server through Pi's own MCP primitives
(`pi.registerMcpServer` with `deferred` exposure — callable only through our bridge,
never declared, with no activation path because `tool_search` is withdrawn), then
bridges shell-style invocations to `ctx.executeTool()` — so tool calls flow through
Pi's native MCP pipeline with no FUSE mount, no separate schemas, and no mount
manager. The beta is the default: installing z-stack gives the one-tool bash
interface with no flags. Users who want stock Pi behavior disable the extension
through Pi's documented settings. (Issue #1 still says "opt-in" — its body should be
updated, or the deviation recorded in the PR.)

## Ground rules from the Pi 1.8.0 API (verified in local docs/source)

| Need | Supported mechanism |
| --- | --- |
| One tool visible to the provider | Two layers. (1) **Withdraw**: tools cannot be unregistered, so re-register each other tool with `exposure: "hidden"` ("registered but unreachable" — the documented withdraw path): `read`, `edit`, `write`, `grep`, `find`, `ls` (+ `powershell` when present), `codemode`, and `tool_search`. Registering `codemode`/`tool_search` replaces the built-ins by name. Hidden tools can never be active, so `--tools`/`defaultTools` cannot re-expose them, `setActiveTools` ignores them, and nothing can activate or call them. (2) **Reinforce**: `pi.setActiveTools(["bash"])` at `session_start` covers any straggler (e.g., MCP tools) so declarations are exactly `bash` |
| Default on, documented disable | No gate: the package manifest declares the extension and it is always active. Disable via the settings package filter for z-stack (`extensions: []` or `["!extensions/bash-only/*"]`); optional `ZSTACK_BASH=0` env kill switch for scripted A/B runs |
| Preserve `timeout` | Built-in schema is `{ command: string, timeout?: number }`, seconds, finite, int32-ms cap (~2,147,483 s). Our override keeps `timeout` semantics and adds a stricter documented cap |
| Completion at a safe boundary | `pi.sendMessage({ customType, content, display: true, details }, { deliverAs: "steer", triggerTurn: false })`: delivered after the current turn's tool batch when streaming; stored without starting a turn when idle; reaches the model at the next user prompt. Satisfies "once in the session, no unsolicited turn" |
| Session-scoped cleanup | `session_shutdown` handler (reasons: quit/reload/new/resume/fork) kills running job process groups; `ctx.sessionManager.getSessionDir()` / `getSessionId()` scope job dirs |
| Native MCP loading | `pi.registerMcpServer(name, config)` connects catalog servers natively (stdio/HTTP, OAuth, retries, `/mcp` inspection, shutdown cleanup). Use `exposure: "deferred"`: the callable set for `ctx.executeTool()` is "the active `direct` tools and every registered `codemode` or `deferred` tool" (verified in `agent-session`), but `deferred` tools are declared only when `tool_search` loads them — and `tool_search` is withdrawn, so there is **no activation path** and no codemode-activation race. `hidden` is unreachable — don't use it for MCP servers we bridge |
| Replacing stock MCP (optional) | An extension that registers `/mcp` replaces built-in MCP support (Pi stops reading `mcp.json`; precedent: `pi-mcp-adapter`). Without a replacement, disable it via `pi config`, `"extensions": ["-builtin:mcp"]`, or `--no-mcp`. SDK: `createMcpExtension` (+ `McpExtensionOptions`, `McpTransportFactory`) is exported; SDK sessions wire MCP/codemode/tool-search via the resource loader (`docs/sdk.md#codemode-mcp`) |
| Prompt pointer (MCP dir) | `before_agent_start` exposes a **mutable** `systemPromptOptions.sections` (XML-wrapped, keyed by tag name; later handlers observe earlier mutations — verified in types + `extensions/mcp/index.js`, which writes `sections["mcp_servers"]` the same way). Our extension adds its own section pointing at the `mcp/` dir, and may append a line to `mcp_servers` when present. Our handlers run after built-ins (load order) |
| Process control | Spawn with `detached: true` (own process group); kill the group with `process.kill(-pid)`; SIGTERM → SIGKILL after a grace period. Built-in bash already spawns detached and handles "background kept writing" — mirror its conventions |
| Result shapes | Override provides its own `details` type and its own `renderCall`/`renderResult` (built-in renderer inheritance is per-slot; we need job-state UI). Prompt metadata (`promptSnippet`, `promptGuidelines`) is NOT inherited — define explicitly |
| Built-in conventions to mirror | Nonzero exit ⇒ `isError: true` + "Command exited with code N"; timeout ⇒ error result "Command timed out after N seconds"; output truncation at 2000 lines / **25 KB** (our cap; the built-in uses 50 KB), full output to a temp file when truncated |

Key references: `docs/extensions.md` (Overriding Built-in Tools, Tool Exposure,
`pi.sendMessage`, `session_shutdown`, State Management), `docs/packages.md`
(Create a package, Select package resources), `examples/extensions/tool-override.ts`,
`examples/extensions/bash-spawn-hook.ts`, `dist/core/tools/bash.js`.

## Repository changes

```
extensions/
  bash-only/
    index.ts      # wiring: bash override, hidden-withdrawal of all other tools,
                  #   setActiveTools, MCPFS guideline, cleanup
    tool.ts       # bash override: schema, execute dispatch, renderers
    jobs.ts       # JobManager: spawn, deadlines, logs, ops (pure; injectable clock+spawn)
    mcp.ts        # catalog reader, registerMcpServer wiring, bash→executeTool bridge
    shapes.ts     # details/result types, job op enum, bounded-excerpt helpers
docs/
  bash-only-beta.md   # enable/disable, deadlines, timeout cap, job ops, MCPFS guide
tests/
  jobs/               # deterministic scenario tests with short/injected clocks
examples/
  mcpfs/              # synthetic catalog + tool fixture (no production credentials)
package.json          # pi.extensions: ["./extensions/bash-only"]
README.md             # reword "installs no extensions" → beta tool interface is default
tests/check.sh        # update the no-extensions invariants deliberately
```

Invariant updates required (they currently assert the opposite):

- `tests/check.sh`: `manifest['pi']` assertion and `assert not Path('extensions').exists()`
  must change to assert the exact beta manifest contents.
- README: "It installs no extensions, tools…" → state that the package now installs
  the beta bash-only tool interface by default, with the documented disable path in
  docs/bash-only-beta.md.
- `install.sh` unchanged (Pi installs via `pi install git:github.com/densudk/z-stack`).

## Design per success criterion

### 1. One tool, on by default ("just works")

- No gate. The manifest declares the extension and it is always active: installing
  z-stack immediately gives the one-tool bash interface, no flags needed.
- At `session_start`:
  1. Register the `bash` override (replaces the built-in).
  2. **Withdraw everything else** by re-registering with `exposure: "hidden"`:
     `read`, `edit`, `write`, `grep`, `find`, `ls` (+ `powershell` on Windows),
     `codemode`, `tool_search`. Hidden = registered but unreachable: not declared,
     not activatable (`setActiveTools` ignores hidden), not callable via
     `executeTool`, and `--tools`/`defaultTools` cannot re-expose them (active tools
     are registered, non-hidden ones). No codemode, no tool_search, no deferred
     shadows of the built-ins — nothing is exposed except `bash`.
  3. `pi.setActiveTools(["bash"])` as reinforcement, and re-assert on
     `mcp_servers_change` so late MCP connections can't slip tools into the active
     set.
- Verify empirically (acceptance check, not assumption): via RPC in a disposable
  session, enumerate provider-facing declarations with the extension enabled and
  disabled. Expected enabled: exactly one tool, `bash`. Additionally confirm via
  `pi.getAllTools()` that every other tool reports `exposure: "hidden"` (or is an
  inactive MCP `deferred` tool), that a call to a withdrawn tool fails, and that a
  settings attempt to activate them (`--tools read,bash`, `defaultTools`) cannot
  re-expose hidden tools.
- Disable path (must be tested, not just documented): settings package filter for the
  z-stack package (`extensions: []` or `!extensions/bash-only/*`), and/or running Pi
  without the package. When the extension doesn't load, built-ins and built-in
  `codemode`/`tool_search` return untouched. Optional `ZSTACK_BASH=0` env kill switch
  for scripted comparisons.

### 2. Two independent deadlines

- Schema (single tool, no second schema):

  ```ts
  {
    command: Type.Optional(Type.String()),          // run mode
    timeout: Type.Optional(Type.Number()),          // seconds; overrides default deadline
    job: Type.Optional(Type.Object({
      id: Type.String(),
      op: StringEnum(["status", "output", "watch", "cancel"]),
      stream: Type.Optional(StringEnum(["stdout", "stderr", "combined"])),
      cursor: Type.Optional(Type.Number()),
      maxWaitSeconds: Type.Optional(Type.Number()), // watch only, bounded
    })),
  }
  ```

  Exactly one of `command` / `job` (validated; clear error result otherwise).
- Run mode: spawn `bash -lc` detached (own process group), pipe stdout/stderr to
  per-job log files, start an absolute deadline timer at spawn.
  - Handoff window H (default 1000 ms, env-overridable for tests): if the process
    exits within H ⇒ return immediately in the built-in's shape (output tail within
    the 25 KB / 2000-line truncation limits, exit code, `isError` on nonzero, full
    output to temp file when truncated).
  - Otherwise return promptly: `status: "running"`, opaque `jobId`, bounded excerpt,
    log path, deadline info. The same process keeps running.
- Execution deadline: default 60 s **from start** (absolute, not reset at detach).
  Model `timeout` (seconds) overrides; validate finite, > 0, ≤ beta cap
  (proposed 3600 s; stricter than built-in int32-ms cap) — documented.
- On deadline: SIGTERM the process group, SIGKILL after grace (built-in uses 5 s);
  keep partial output; report `timed_out` (error result) — distinct from nonzero exit
  and cancellation. Signal deaths report 128+signal, like the built-in.

### 3. Status, output, watch, cancel via the same `bash` tool

- `status`: jobId, outcome (`running` | `completed` | `timed_out` | `cancelled`),
  exit code when applicable, elapsed, deadline, log path, byte counts. Terminal
  results are readable here even if the completion notice already fired.
- `output`: bounded incremental read from a cursor (separate cursors per stream or
  combined log — open decision), capped at 25 KB per call, returns the next cursor.
  Metadata + excerpts by default, never the whole log.
- `watch`: wait until terminal or `maxWaitSeconds` (proposed default 30, cap 120) —
  never blocks indefinitely; returns terminal or current state.
- `cancel`: SIGTERM group → grace → SIGKILL; result `cancelled` with partial output.
- Completion notice: on terminal transition, one `pi.sendMessage` per job
  (`customType: "zstack-job"`, `display: true`, dedupe flag). `deliverAs: "steer"`,
  `triggerTurn: false`: shown once in the session; delivered at the next safe request
  boundary when a turn is active; stored (no new turn) when idle. The original tool
  call already returned once; no second response to the same call, no duplicate
  execution.
- Scoping/cleanup: job dirs under the session directory
  (`<sessionDir>/zstack-jobs/<jobId>/`); job IDs opaque and session-scoped;
  `session_shutdown` kills every running group and marks it cancelled — no orphaned
  command trees. Jobs are not durable across restarts (out of scope): unknown IDs get
  a clear "unknown job" result.

### 4. MCPFS: native MCP loading + shell bridge

The Pi beta does **not** use FUSE or the Rust mcpfs binaries. It reproduces the
mcpfs UX through Pi's native primitives, so MCP access works in any Pi session with
no external daemon or mount:

- **Catalog root**: `mcp/` under the agent dir (default `<agentDir>/mcp`, env
  `ZSTACK_MCP_ROOT` override; absolute paths accepted). Agent-dir-based on purpose:
  the same layout works when the agent dir is mounted into Mason's environment
  device (see forward-compat note below). The extension never requires the root to
  run ordinary Bash.
- **Catalog shape**: mcpServers-compatible entries (one file per server, or a single
  `servers.json`): `command`/`args`/`env`/`cwd` for stdio, `url`/`headers` for HTTP,
  plus `description`. Same shape as `mcp.json` and `pi.registerMcpServer`, so entries
  migrate cleanly to Mason.
- **Native loading**: when the extension is enabled, it reads the catalog and calls
  `pi.registerMcpServer(name, { ...entry, exposure: "deferred" })` per entry. Pi owns
  the connection lifecycle: stdio/HTTP transport, OAuth (`~/.pi/agent/mcp-auth.json`),
  retries/reconnect, `/mcp` inspection, stdio process cleanup on shutdown. No schemas
  are preloaded into the prompt.
- **Schemas stay away from the provider, with no activation path**: `deferred`
  exposure is never declared unless `tool_search` loads a match — and `tool_search`
  (and `codemode`) are withdrawn as hidden in this beta, so MCP tools can only be
  reached through our bridge's `executeTool()` calls. Pi's "activate codemode for a
  codemode server" and "activate tool_search for a deferred server" behaviors target
  withdrawn tools and are no-ops; the `mcp_servers_change` re-assertion remains as a
  belt-and-braces guard.
- **Prompt pointer (accepted + extended)**: the one-line `mcp_servers` listing for
  deferred servers is accepted. In addition, a `before_agent_start` handler adds our
  own prompt section via the mutable `systemPromptOptions.sections` (the same mechanism
  the MCP extension uses for `mcp_servers`): catalog root path, how to search it,
  `--help`, and "invoke from the shell" — so the listing and our section together point
  the model at `mcp/`. If a `mcp_servers` section exists that turn, append one line to
  it referencing the bridge; if it's absent (no servers yet), our section stands alone.
- **Bridge**: the bash override recognizes invocations under the catalog root —
  `mcp/<server>/tools/<tool> --name value` / `--name=value` / JSON positional or
  stdin, plus `--help` and `--pretty` (mirroring mcpfs' tool-script UX) — parses the
  bounded argument subset, maps to `mcp__<server>__<tool>`, and calls
  `ctx.executeTool()`. The call goes through Pi's native tool pipeline
  (`tool_call`/`tool_result` handlers, annotations, isError semantics, nested-call
  recording). Results: `structuredContent` → compact/pretty JSON, single text block →
  verbatim text, errors → nonzero exit + diagnostics, capped at the 25 KB output cap.
  `search` reads the local catalog snapshot (no MCP request), like mcpfs.
- **Resources**: bridge `mcp/<server>/resources/…` reads through the built-in
  resource tools (`read_mcp_resource` — reachable via `executeTool` when exposure
  permits; verify during implementation) or defer resources to a later beta step.
- **Guideline**: one short `promptGuidelines` bullet — MCP servers are under `mcp/`;
  search the catalog, read `--help`, then invoke from the shell. No mount required.
- **Stock MCP coexistence (beta default)**: built-in MCP support stays loaded; a
  catalog entry with the same name as an `mcp.json` server loses to the file
  (documented). **Full replacement** (catalog-only) is the documented advanced path:
  register `/mcp` from our extension to replace built-in MCP support, then own the
  connections (precedent: `pi-mcp-adapter`; verify connecting primitives —
  `createMcpExtension` export — during a spike).
- **Docs**: synthetic example catalog + Files MCP fixture exercised through the bridge
  (catalog search → `--help` → one service-backed file operation, no separate schema
  visible to the model); if a real mcpfs mount is provisioned, the same tree works via
  plain Bash. Note: a read-only mount still allows whatever actions the MCP connection
  authorizes, and the bridge likewise allows everything the connection permits — test
  only with non-production credentials. No mount manager, no Files MCP implementation,
  no production rollout (out of scope).

## Verification plan (mapped to the issue)

Automated (deterministic, injectable/short clocks — `JobManager` takes `clock` +
`spawn` interfaces; `jobs.ts` stays free of Pi imports so it is testable as a module):

1. immediate success (≤ 1 s) → normal output + exit status
2. nonzero exit → distinct from timeout/cancellation, `isError` semantics
3. 1 s handoff → agent does other work while the job runs
4. incremental stdout and stderr → bounded chunks, correct cursors
5. completion racing a status request → exactly one completion notice; terminal
   state available on status; no duplicate execution
6. default deadline (short clock) → `timed_out`, children killed, partial output kept
7. explicit `timeout` override → honored; invalid/over-cap values rejected
8. cancellation → `cancelled`, group killed
9. session exit cleanup → no orphaned process trees
10. log contents and bounds; exactly one completion notification; no unsolicited turn

Real-timing smoke test (separate from injected-clock tests).

Live session checks (disposable Linux Pi session, RPC/SDK to enumerate tools):

- Extension disabled (settings filter, or Pi without the z-stack package): provider
  declarations identical to stock Pi.
- Default install: exactly one tool (`bash`); inspect, edit, verify a file via Bash;
  same workflow works with no MCP mount.
- MCPFS: catalog search → `--help` → tool call through the bash bridge (and through a
  real mcpfs mount if one is provisioned); Files MCP fixture operation via the bridge;
  provider still declares exactly one tool with servers connected; the prompt contains
  our MCP-dir section (and the appended `mcp_servers` line when present).

A/B comparison (stock Pi vs beta, same model and tasks: small edit, long
test/build, MCP lookup): record correctness, elapsed time, model requests / tool
calls, input/output tokens, failures, retry/poll frequency. No assumption that the
smaller tool list is faster.

## Implementation order (PR-sized steps)

1. **Scaffold + default-on wiring + docs**: extension skeleton declared in the
   `package.json` manifest and always active, `tests/check.sh` invariant updates,
   README reword, `docs/bash-only-beta.md` skeleton including the disable path.
2. **Sync override + withdrawal + prompt wiring**: bash override with the ≤ 1 s path
   (25 KB cap) mirroring built-in conventions, custom renderers, hidden-withdrawal of
   all other tools, `setActiveTools(["bash"])` + `mcp_servers_change` re-assertion,
   MCPFS guideline and prompt-section pointer; RPC verification of declarations and of
   failed calls to withdrawn tools, enabled/disabled.
3. **Job manager + async semantics**: detached spawn, logs, handoff, absolute
   deadline, kill-tree on timeout/cancel, job ops, completion notice with dedupe,
   `session_shutdown` cleanup; automated scenario tests with short clocks.
4. **Native MCP loading + bridge**: catalog reader, `registerMcpServer` wiring with
   `deferred` exposure, `mcp_servers_change` re-assertion guardrail,
   bash→`executeTool` bridge (args subset, `--help`, bounded results), resource-read
   bridge or deferral.
5. **MCPFS docs + fixture**: synthetic catalog example, Files MCP fixture through the
   bridge, read-only-mount caveat, Mason compatibility note.
6. **Verification suite + comparison write-up**: live-session checks, real-timing
   smoke, A/B metrics captured and reported.

Optional spike before step 4: full built-in MCP replacement (register `/mcp`, own the
connections via `createMcpExtension`) — decide coexistence vs replacement first.

Shipped as branch + PR per the repo's PROMPT.md convention.

## Open decisions (need your call)

1. **Timeout cap**: proposed 3600 s for the beta (built-in hard cap is ~2.1M s).
2. **Log layout**: separate `stdout.log`/`stderr.log` with per-stream cursors
   (recommended, matches "incremental stdout and stderr") vs one combined log.
3. **Job dir location**: session dir (recommended, auto-scoped) vs agent dir +
   session ID.
4. **Watch bounds**: proposed default 30 s, cap 120 s.
5. **Status excerpt bounds**: proposed tail ~200 lines / 8 KB per status check
   (a small preview, distinct from the 25 KB output cap).
6. **Kill switch**: keep the optional `ZSTACK_BASH=0` env for scripted A/B runs, or
   rely solely on the settings filter / plain Pi?
7. **Catalog shape**: one file per server under `mcp/servers/` (recommended) vs a
   single `servers.json` vs accepting a real mcpfs mount tree as-is?
8. **Stock MCP coexistence vs full replacement** for the beta: keep built-in MCP
   loaded (recommended for the pilot) vs register `/mcp` and replace it?
9. **Resource reads in the beta**: bridge them now via `read_mcp_resource`, or defer
   to resources-only-via-mount?

## Mason forward-compat (notes, out of scope here)

- The `mcp/` root lives under the agent dir so the same catalog layout works when the
  agent dir is mounted into Mason's environment device (scripts keep working with a
  mounted dir; verified assumption per issue discussion).
- Mason will integrate mcpfs (openai/mcpfs: read-only FUSE / vhost-user virtio-fs;
  `search`, `resources/`, `skills/`, executable `tools/<name>` scripts; Apache-2.0,
  developer demo, not production-ready) directly as its native MCP interface. Keeping
  catalog entries mcpServers-shaped means they migrate to Mason unchanged.
- No Mason changes in this beta.

## Risks / nuances

- Default-on changes the tool interface for every z-stack user on install; the
  documented disable path must be tested, and the README plus issue #1's wording
  updated to match.
- Withdrawal via hidden re-registration is the documented withdraw path ("tools cannot
  be unregistered"), but verify per Pi version that hidden built-ins break nothing
  else (skills hints handle a hidden file reader; renderers for hidden tools are
  never invoked). Acceptance is provider-facing declarations plus failed-call checks
  via RPC, not merely asserted.
- Deadline must be absolute from spawn; the timer must not restart when the tool
  call detaches.
- Detached children can hold inherited stdio open after the shell exits (built-in
  handles this, #11613) — our exec must close/await streams deliberately.
- Session replacement flows (`/new`, `/resume`, `/fork`) fire `session_shutdown`
  with different reasons; cleanup must be idempotent.
- Compaction/resume: job state lives in memory + log files; resumed sessions treat
  old job IDs as unknown (durable jobs explicitly out of scope).
- MCP bridge exposure choice matters: `deferred` keeps tools out of declarations and
  out of every activation path only while `tool_search`/`codemode` stay withdrawn —
  if a future Pi change auto-activates something for deferred MCP servers, the
  `mcp_servers_change` re-assertion and RPC checks must catch it.
- `mcp.json` entries override same-named registrations; catalog naming rules and the
  coexistence story must be documented to avoid silent shadowing.
- MCP results over 20 KB are truncated at the model boundary in stock Pi; our bridge
  caps at 25 KB and formats like mcpfs (compact JSON / verbatim text) — keep one rule.
- Bridge argument parsing is a bounded subset of mcpfs' conventions (named options,
  `--name=value`, JSON positional/stdin); document what is not supported in the beta.
