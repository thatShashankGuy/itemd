# Context Management

itemD uses an explicit, provider-neutral context-management layer under `src/context/` to build bounded model input before every LLM call. The agent runner never assembles ad hoc `ModelMessage[]` arrays directly, and provider adapters receive only their required system prompt and message sequence without knowing persistence or UI details.

## Canonical History vs. Model View

Context management separates two representations of a run:

- **Canonical history (`canonicalEntries` / `canonicalMessages`)**: Append-only, redacted records of the original task, restored session messages, assistant turns, full tool observations, and runtime events (`continuation`, `malformed_observation`, `model_error`, `cancelled`, `max_steps`, `policy_violation`). Session storage (`onMessage`) receives canonical redacted messages so resumed sessions keep complete records.
- **Model view (`BuiltModelContext`)**: The bounded `{ systemPrompt, messages, diagnostics }` slice computed by `context.build()` before each model request. Truncating an oversized tool output, dropping older turns, or inserting a compaction summary affects only the model view and never mutates canonical history.

## Message Ordering

`build()` constructs model input in a deterministic order:

1. **System instructions (`systemPrompt`)**: Provider-neutral base instructions for the active interaction mode (`agent` or `direct`), followed by optional `## Additional Instructions` and `## Active Skills` sections. Skill instructions stay strictly separate from the user task message.
2. **Pinned original task**: The initial user task (or the first user message in a restored session) is pinned and never dropped during budgeting.
3. **Optional middle summary** (only when older turns are dropped):
   - If a `ContextCompactor` hook returns a summary, `[Compacted earlier context]` is inserted here.
   - Otherwise, if dropped turns contain failed tool observations or recoverable runtime events and budget headroom permits, `[Earlier dropped failure summaries]` preserves their concise failure summaries.
4. **Recent turn tail**: Canonical entries are grouped into **atomic turn units** so an `assistant` message with `toolCalls` and all of its matching `tool` messages are always kept or dropped together. This prevents orphaned `role: "tool"` messages that break provider API contracts.

Orphaned `tool` messages encountered in malformed restored session history are normalized into recoverable `user` observation notices rather than invalid `role: "tool"` turns.

## Token Budgeting and Estimation

Default budget limits are uniform across models and defined in `DEFAULT_CONTEXT_BUDGET` (`src/context/manager.ts`):

| Budget Field | Default | Purpose |
| --- | --- | --- |
| `maxTotalTokens` | `48,000` | Total estimated token ceiling across `systemPrompt` and `messages` |
| `maxMessages` | `80` | Maximum non-system messages in the model view |
| `maxToolOutputChars` | `16,000` | Per-tool-observation character ceiling in the model view |
| `maxSingleMessageChars` | `24,000` | Per-message character ceiling for non-tool messages |
| `budgetPressureRatio` | `0.8` | Utilization threshold at which `diagnostics.budgetPressure` becomes `true` |

Every field can be overridden per run via `AgentRunOptions.context.budget`.

### Injectable `TokenEstimator`

Token counting is injectable via `AgentRunOptions.context.estimateTokens` or `ModelAdapter.estimateTokens`. When no provider-specific estimator is supplied, itemD uses `estimateUtf8Tokens`:

```ts
Math.ceil(Buffer.byteLength(text, "utf8") / 4)
```

plus fixed framing overhead (`4` tokens per message and `4` tokens per tool call) for conservative, deterministic pre-flight budgeting before any network call is sent.

## Deterministic Truncation and Failure Preservation

Tool outputs are formatted by `formatToolObservation` (`src/context/truncation.ts`) before entering the model view:

- **Within budget**: `modelContent` matches `canonicalContent` verbatim (`truncated: false`).
- **Oversized command and error outputs**: Preserves high-signal metadata (`error.code`, `error.message`, `exitCode`, `signal`, `timedOut`, `path`, `startLine`, `endLine`, `totalLines`) and computes a concise `failureSummary`.
- **Head/tail ratios**:
  - `stderr`, `stdout`, `output`, and `logs` favor the tail (`25%` head / `75%` tail) so trailing stack traces and test assertions survive.
  - `content`, `diff`, `body`, and `text` use a balanced `50%` head / `50%` tail split.
- **Explicit truncation reporting**: Truncated strings contain an inline `[... truncated N chars ...]` marker, and truncated tool payloads include `contextTruncation` metadata (`truncated`, `originalChars`, `omittedChars`, `notice`) so the model can request targeted line ranges or narrower filters.
- **Malformed observations**: Unserializable tool outputs (for example, circular references) never crash the harness; they produce a structured `MALFORMED_TOOL_OBSERVATION` JSON payload and record a recoverable `malformed_observation` runtime event.

## Secret and Credential Redaction

`src/context/redaction.ts` enforces one shared, idempotent redaction boundary across tasks, system instructions, skills, session messages, tool requests/results, compaction summaries, traces, and UI diagnostics:

- `redactText`: Scrubs plain strings for explicit configured secrets (sorted longest-first) and credential patterns (PEM private keys, `Authorization` headers, `Bearer` tokens, `sk-*` keys, URL credential query parameters, and `*_API_KEY|SECRET|TOKEN|PASSWORD=` assignments).
- `redactValue`: Recursively scrubs nested objects and arrays without mutating inputs, with circular-reference protection.
- `redactModelMessage`: Scrubs `user`, `tool`, and `assistant` (`content`, `reasoning`, `toolCalls[].arguments`) messages on ingest and as defense-in-depth on `build()`.

## Compaction Hook

Context compaction is an explicit extension point (`ContextCompactor` in `src/context/contracts.ts`) rather than hidden magic inside the agent loop:

```ts
export type ContextCompactor = (
  request: ContextCompactionRequest,
) => ContextCompactionResult | null | Promise<ContextCompactionResult | null>;
```

When older turn units must be dropped to satisfy `maxTotalTokens` or `maxMessages`:

1. `build()` invokes the optional `compactor` with `systemPrompt`, `pinnedEntries`, `droppedCandidates`, `retainedEntries`, `currentTokens`, `targetTokens`, and `estimateTokens`.
2. If the compactor returns a non-empty `{ summary, compactedEntryIds }`, the summary is redacted, bounded to the remaining token headroom, and injected between the pinned original task and the retained recent tail.
3. If no compactor is configured—or if it returns `null`—`build()` falls back deterministically to dropping the oldest unpinned units while retaining dropped failure summaries when space permits.

Canonical history is never mutated by compaction.

## Diagnostics, Traces, and Replay

Every `model_call` trace event records `context: ContextDiagnostics`, including:

- `estimatedTokens`, `maxTotalTokens`, `utilizationRatio`, and `budgetPressure`
- `canonicalEntryCount`, `includedEntryCount`, `droppedEntryCount`, and `droppedEntryIds`
- `truncatedToolOutputs` (per-tool `originalChars`, `keptChars`, `omittedChars`)
- `compacted`, `compactedEntryCount`, and `redactedCount`

Callers can also subscribe live via `AgentRunOptions.context.onDiagnostics`. During `/replay <trace-id>`, `formatReplayEvent` renders a compact `context:` summary line whenever truncation, dropped entries, compaction, or budget pressure occurred.
