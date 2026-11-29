# itemD Architecture & Mental Models

> **Core Invariant:** *The model proposes actions. Deterministic harness code validates, constrains, and executes them.*

This document is a structured walkthrough of **itemD**—designed so you can quickly understand every subsystem, trace how data and trust flow through the codebase, and explain the design clearly in reviews or technical interviews.

---

## 1. High-Level Mental Model: The Five Concentric Layers

Think of itemD as a **controlled execution kernel** wrapped around an untrusted reasoning engine (the LLM):

```mermaid
flowchart TD
    subgraph UI["1. Surface Layer (src/ui/)"]
        OpenTUI["OpenTUI Full-Screen (opentui.ts)"]
        LineTUI["Line / Injectable TUI (tui.ts)"]
        WebUI["Local Web UI (web.ts)"]
        ToolPres["Redacted Tool Presentation (tool-presentation.ts)"]
    end

    subgraph Loop["2. Agent Kernel (src/agent/)"]
        Policy["Interaction Policy (interaction-policy.ts)<br/>direct vs. agent mode"]
        Runner["Agent Loop (runner.ts)<br/>steps, cancellation, continuations"]
        Events["Runtime Events (events.ts)"]
    end

    subgraph Model["3. Provider Boundary (src/model/)"]
        Catalog["Provider Catalog (catalog.ts)"]
        Factory["Adapter Factory (factory.ts)"]
        DeepSeek["DeepSeek Adapter (adapters/deepseek.ts)<br/>SSE streaming + redaction"]
    end

    subgraph Trust["4. Validation & Policy Funnel (src/tools/, src/permissions/, src/workspace/)"]
        Contracts["Runtime Validator (contracts.ts)<br/>unknown -> typed ToolCall"]
        Dispatcher["Tool Dispatcher (dispatcher.ts)"]
        Workspace["Workspace Confinement (workspace/files.ts)<br/>realpath + lstat symlink defense"]
        ShellPolicy["Shell Allowlist (shell-policy.ts)"]
        Approval["Approval Gate (shell-approval.ts)<br/>once / always / deny"]
    end

    subgraph Exec["5. Bounded Execution & Telemetry"]
        Files["File & Discovery Tools (9)<br/>read/write/edit/delete/mkdir/move/list/find/search"]
        Git["Typed Git Tools (3)<br/>git_status, git_diff, git_log"]
        Command["Command Runner (execution/command.ts)<br/>shell:false, timeout, PTY fallback"]
        Web["Web Provider (web/provider.ts)<br/>web_search, web_fetch"]
        Trace["JSONL Trace & Offline Replay (telemetry/trace.ts)"]
        Session["SQLite Session Store (session/store.ts)"]
    end

    UI --> Loop
    Loop <--> Model
    Loop --> Contracts
    Contracts --> Dispatcher
    Dispatcher --> Workspace --> Files
    Dispatcher --> Git --> Command
    Dispatcher --> ShellPolicy --> Approval --> Command
    Dispatcher --> Web
    Loop -.-> Trace
    UI -.-> Session
    Events -.-> ToolPres --> UI
```

### Why no agent framework?
Frameworks hide the exact boundaries that matter most in production: how `unknown` model JSON becomes an OS call, how a hung subprocess is killed, how credentials stay out of traces, and how non-zero exit codes return as observations instead of crashing the loop. Owning the ~480-line loop in [runner.ts](../src/agent/runner.ts) keeps every state transition explicit and testable.

---

## 2. Turn-by-Turn Execution Flow

**Mental Model: The Reason → Validate → Enforce → Execute → Observe Loop**

Every user prompt enters a bounded `for (let step = 1; step <= maxSteps; step += 1)` loop:

```mermaid
sequenceDiagram
    actor User
    participant UI as UI (OpenTUI / TUI / Web)
    participant Runner as Agent Runner (runner.ts)
    participant Adapter as Model Adapter (deepseek.ts)
    participant Dispatch as Tool Dispatcher (dispatcher.ts)
    participant Policy as Policy / Workspace / Approval
    participant Exec as Files / Git / Command Runner
    participant Trace as JSONL Trace (trace.ts)

    User->>UI: Submit task
    UI->>Runner: runAgent(task, adapter, workspaceRoot, options)
    Runner->>Trace: write run_start

    loop step = 1 .. maxSteps (default 100)
        Runner->>Adapter: stream(messages, signal, options)
        Adapter-->>UI: model_delta / thinking activity
        Adapter-->>Runner: ModelCallResult (final OR tool_calls)
        Runner->>Trace: write model_call

        alt action.type === "final"
            Runner->>Trace: write run_end
            Runner-->>UI: run_completed (answer)
        else action.type === "tool_calls"
            loop each tool call in turn
                Runner-->>UI: tool_started
                Runner->>Dispatch: executeTool(unknownInput, workspaceRoot, signal)
                Dispatch->>Dispatch: validateToolCall(unknownInput)
                Dispatch->>Policy: workspace / shell policy / approval check
                alt allowed & approved
                    Policy-->>Dispatch: ok
                    Dispatch->>Exec: run bounded operation
                    Exec-->>Dispatch: structured ToolResult (ok or error)
                else rejected or denied
                    Policy-->>Dispatch: ToolResult { ok: false, error }
                end
                Dispatch-->>Runner: ToolResult (never throws for expected failures)
                Runner->>Trace: write tool_call
                Runner-->>UI: tool_finished (formatted & credential-redacted)
                Runner->>Runner: append tool result to history
            end
        end
    end
```

### Key Loop Invariants ([src/agent/runner.ts](../src/agent/runner.ts))
1. **Interaction Mode Gating ([interaction-policy.ts](../src/agent/interaction-policy.ts))**: General informational questions run in `"direct"` mode with no tools advertised; workspace/action prompts run in `"agent"` mode. If the model tries to call a tool in direct mode, the harness halts with `INTERACTION_POLICY_VIOLATION`.
2. **Hard Stop Conditions**: The loop terminates *only* on a valid final response, unrecoverable model/policy error, `AbortSignal` cancellation (`Esc`), or `maxSteps` (`100`).
3. **Bounded Continuations**: If a response is empty or cut off by `max_tokens`, the runner injects at most `MAX_CONTINUATION_RETRIES = 2` continuation prompts instead of looping forever.
4. **Expected Failures Are Data**: Invalid tool arguments, missing files, denied commands, and non-zero exits return `{ ok: false, error }`—never exceptions—so the model can inspect the observation and recover.

---

## 3. Trust Boundaries & Security Mental Models

### A. The `unknown` Funnel ([src/tools/contracts.ts](../src/tools/contracts.ts))
**Mental Model: Airport Customs.** Model output is treated as completely untrusted external input (`unknown`). Nothing reaches a filesystem or OS API until `validateToolCall()` narrows it into a discriminated union (`ToolCall`) checking types, empty strings, null bytes, argument counts, and size ceilings.

```mermaid
flowchart LR
    Raw["Model JSON<br/>(type: unknown)"] --> Validate["validateToolCall()"]
    Validate -->|Invalid| Err["ToolResult { ok: false,<br/>code: INVALID_TOOL_CALL }"]
    Validate -->|Valid ToolCall| Dispatch["executeTool()"]
    Dispatch --> Guards["Workspace / Policy / Approval"]
    Guards -->|Blocked| Denied["ToolResult { ok: false,<br/>PATH_* / COMMAND_DENIED }"]
    Guards -->|Permitted| Run["Bounded Execution"]
    Run --> Result["ToolResult { ok, output | error }"]
```

### B. Workspace Confinement ([src/workspace/files.ts](../src/workspace/files.ts))
**Mental Model: Two-Pass Path Verification (Lexical + Physical), Then Filtering.**

Checking `path.resolve(root, input)` alone is **not** enough because of symlinks and dangling symlinks. Every file and directory operation enforces four checks:

1. **Lexical boundary**: `resolve(workspaceRoot, requestedPath)` must stay inside `workspaceRoot` (`relative()` cannot start with `..` or be absolute).
2. **Blocked paths**: `.git`, `.itemd`, `.harness`, `.env`, and `.env.*` are always blocked from model-facing file, directory, and Git path tools.
3. **Realpath check (existing files & dirs)**: `realpath()` follows symlinks to the physical target and re-checks both boundary and blocked paths.
4. **Dangling symlink & ancestor checks (writes, `create_directory`, `move_file`)**:
   - `resolveWorkspaceFileForWrite()` uses `lstat()` to reject dangling symlinks before `writeFile()` or `rename()` can follow them, then verifies the nearest existing parent's `realpath()`.
   - `resolveWorkspaceDirectoryForCreate()` verifies targets aren't existing regular files, walks ancestors to ensure the nearest existing parent is an in-workspace directory, and allows idempotent `create_directory` calls.
   - `move_file` requires a regular non-symlink source, an existing in-workspace destination parent, and refuses overwrites (`PATH_ALREADY_EXISTS`) unless `overwrite: true` is explicitly passed.
5. **Filtering vs. security (`matchesWorkspaceGlob` & `DEFAULT_IGNORED_DIRECTORIES`)**: After `resolveWorkspaceFile()` confirms a path is safely inside the workspace, `find_files` and `search_files` skip `node_modules` by default (plus track visited real directories to prevent symlink cycles) and apply `matchesWorkspaceGlob()` (`*`, `**`, `?`) purely for path/filename precision.

### Built-In Tool Surface (15 tools on `staging`)

| Category | Tools | Key Guardrails |
| --- | --- | --- |
| **Files & Discovery (9)** | `read_file` (full or `startLine`/`endLine` range capped at 500 lines), `write_file`, `edit_file`, `delete_file`, `create_directory`, `move_file`, `list_files`, `find_files`, `search_files` (literal/regex/`caseSensitive`/`glob`) | Workspace confinement, symlink/cycle defense, 200KB file cap, `node_modules` skipped by default, overwrite guard on `move_file`, pre-validated regex |
| **Read-Only Git (3)** | `git_status`, `git_diff`, `git_log` | Fixed read-only flags (`--no-ext-diff`, `--no-textconv`, `--` path separator), bounded output, no shell approval prompts |
| **Execution (1)** | `shell` | `shell: false`, strict allowlist, interactive approval gate (`ask` mode), 30s timeout, PTY with non-PTY fallback |
| **Web (2)** | `web_search`, `web_fetch` | Opt-in Serper provider, public HTTP/HTTPS only, bounded output, API key redacted |

### C. Shell Policy & Approval ([src/permissions/shell-policy.ts](../src/permissions/shell-policy.ts), [shell-approval.ts](../src/permissions/shell-approval.ts))
**Mental Model: Defense in Depth (No Shell + Allowlist + Human Gate).**

- **Never invokes `/bin/sh`**: Commands spawn with `shell: false` and an explicit `string[]` argument array—eliminating shell injection (`;`, `&&`, `$(...)`, pipes).
- **Strict allowlist**: Only explicitly permitted executables and safe subcommands/flags pass `validateShellPolicy()` (e.g., `node` is restricted to `--version`, `--check`, `--test`; `git` to read-only subcommands without `--exec-path`/`-c`/`--ext-diff`).
- **Typed read-only Git bypasses approval safely**: `git_status`, `git_diff`, and `git_log` ([src/git/operations.ts](../src/git/operations.ts)) pass fixed read-only flags (`--no-ext-diff`, `--no-textconv`, `--` before paths) directly to `executeCommand()`, removing approval fatigue without weakening safety.
- **Explicit denial tagging**: Errors carry `details.source` (`"policy"`, `"user"`, or `"approval"`) so UIs distinguish policy blocks from user refusals and approval-handler bugs.

---

## 4. Process Execution & macOS PTY Reliability ([src/execution/command.ts](../src/execution/command.ts))

**Mental Model: Bounded Subprocess Cage with Graceful Degradation.**

Every spawned command—whether non-PTY (`node:child_process`) or PTY (`node-pty`)—is guaranteed to terminate cleanly and return bounded data:

```mermaid
flowchart TD
    Start["executeCommand(exec, args, cwd, pty)"] --> Abort{"signal?.aborted?"}
    Abort -->|Yes| Cancelled["Return cancelled: true"]
    Abort -->|No| Mode{"pty === true?"}

    Mode -->|No| Std["spawn(exec, args, { cwd, shell: false })"]
    Mode -->|Yes| Fix["macOS: ensureMacOsSpawnHelperExecutable()<br/>chmod +x if mode & 0o111 === 0"]
    Fix --> Pty["spawnPty(exec, args, { cols: 120, rows: 40 })"]
    Pty -->|Success| MonitorPty["Stream bounded stdout + timeout/abort"]
    Pty -->|Throws e.g. /$bunfs/ or EACCES| Fallback["Fallback to executeStandardCommand()<br/>attach ptyFallbackReason"]

    Std --> MonitorStd["Bounded stdout/stderr (100k chars)<br/>30s timeout -> SIGTERM -> 1s -> SIGKILL"]
    Fallback --> MonitorStd

    MonitorStd --> Out["CommandResult { ok, exitCode, signal,<br/>timedOut, cancelled, error?, ptyFallbackReason? }"]
    MonitorPty --> Out
```

### Why `ensureMacOsSpawnHelperExecutable()` + PTY Fallback Exist
1. **Local macOS `npm` installs**: `node-pty` prebuild tarballs sometimes unpack `prebuilds/darwin-arm64/spawn-helper` with mode `0644` (missing execute bits `0o111`), making macOS `posix_spawn()` fail with `EACCES`. Checking `statSync(path).mode & 0o111` and applying `chmodSync(path, (mode & 0o777) | 0o111)` repairs real filesystem installs automatically.
2. **Standalone compiled Bun binaries**: Embedded assets resolve inside virtual `/$bunfs/...` paths that the macOS kernel's `posix_spawn()` cannot execute. Catching `spawnPty` failures and falling back to standard `spawn()` ensures approved commands still execute and surfaces `ptyFallbackReason` as a clear diagnostic.

---

## 5. Observability, Tracing & Credential Safety

### Deterministic JSONL Tracing ([src/telemetry/trace.ts](../src/telemetry/trace.ts))
Every run writes append-only events (`run_start`, `model_call`, `activity`, `tool_call`, `harness_message`, `run_end`) to `.itemd/traces/<uuid>.jsonl`. `/replays` and `/replay <trace-id>` read traces offline with zero model credentials and reject non-UUID or symlink-escaped trace paths.

### End-to-End Secret Redaction
- **Config storage ([configuration.ts](../src/config/configuration.ts))**: Lives outside the workspace (user config dir), written atomically (temp file + `fsync` + `rename`) with `0o600` permissions.
- **Model boundary ([deepseek.ts](../src/model/adapters/deepseek.ts))**: Redacts the active API key from HTTP errors and `--debug` raw API payloads.
- **UI tool presentation ([tool-presentation.ts](../src/ui/tool-presentation.ts))**: Strips ANSI escapes, redacts both configured secrets (`collectConfigurationSecrets()`) and common token patterns (`Bearer`, `sk-...`, `*_API_KEY=`), bounds message length, and separates expected non-zero exits (`warning` tone) from harness/spawn errors (`error` tone) across OpenTUI, line TUI, and Web UI.

---

## 6. Codebase Map (Quick Reference)

| Directory | Responsibility | Key Files |
| --- | --- | --- |
| `src/agent/` | Turn loop, direct vs. agent routing, runtime event contract | `runner.ts`, `interaction-policy.ts`, `events.ts`, `types.ts` |
| `src/tools/` | `unknown` input validation & single tool dispatcher | `contracts.ts`, `dispatcher.ts` |
| `src/workspace/` | Workspace confinement, symlink/ancestor checks, glob matcher, default ignores | `files.ts` |
| `src/git/` | Typed read-only Git tools (`git_status`, `git_diff`, `git_log`) | `operations.ts` |
| `src/execution/` | Bounded subprocess & PTY runner with fallback | `command.ts`, `shell-input.ts` |
| `src/permissions/` | Shell allowlist, web URL policy, interactive approval controller | `shell-policy.ts`, `shell-approval.ts`, `web-policy.ts` |
| `src/model/` | Provider catalog, adapter interface, factory, DeepSeek SSE adapter | `catalog.ts`, `adapter.ts`, `factory.ts`, `adapters/deepseek.ts` |
| `src/telemetry/` | Append-only JSONL traces & offline replay | `trace.ts` |
| `src/session/` | Local SQLite conversation persistence & resumption | `store.ts`, `service.ts`, `presentation.ts` |
| `src/config/` | Atomic user config, env overrides, loopback browser setup | `configuration.ts`, `browser-setup.ts` |
| `src/ui/` | OpenTUI, injectable line TUI, experimental Web UI, tool presentation | `opentui.ts`, `tui.ts`, `web.ts`, `tool-presentation.ts`, `tips.ts` |

---

## 7. Interview Walkthrough Cheat Sheet

If asked **"Walk me through how you built itemD and how it handles real failures"**:

1. **Architecture in one sentence:** *"itemD separates reasoning from execution: the model only proposes JSON tool calls, and deterministic TypeScript code validates inputs, enforces workspace and command policies, executes bounded operations, and logs every step to replayable JSONL traces."*
2. **Walk through 3 concrete failure modes:**
   - **Hung or noisy subprocess:** `executeCommand()` enforces a 30s timeout (`SIGTERM` → 1s → `SIGKILL`), caps `stdout`/`stderr` at 100k chars with `truncated` flags, and returns non-zero exits as structured data (`COMMAND_FAILED`) rather than crashing the agent.
   - **Path traversal & symlink escape:** `workspace/files.ts` checks lexical containment, blocks `.env`/`.git`/`.itemd`, verifies `realpath()` for existing targets, and uses `lstat()` + ancestor `realpath()` to block dangling symlinks on writes.
   - **macOS PTY & error clarity (PR #51):** Fixed `node-pty` `spawn-helper` `0644` permissions + added non-PTY fallback for standalone Bun binaries (`/$bunfs/`), preserved `SPAWN_FAILED` distinctly from expected non-zero exits, and unified redacted `tool_finished` formatting across OpenTUI, line TUI, and Web UI.
