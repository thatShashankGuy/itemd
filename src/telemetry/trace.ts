import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import type { AgentRunResult } from "../agent/types.ts";
import type { ContextDiagnostics } from "../context/contracts.ts";
import type { SkillSource } from "../skills/contracts.ts";
import type {
  ModelCallResult,
  InteractionMode,
  ModelMessage,
} from "../model/types.ts";
import type {
  ProviderId,
  ReasoningEffort,
} from "../model/contracts.ts";
import type { ContinuationReason } from "../model/history.ts";
import { getErrorMessage, isRecord } from "../shared/runtime.ts";
import type { ToolResult } from "../tools/contracts.ts";
import { isInsideWorkspace } from "../workspace/files.ts";

const TRACE_DIRECTORY = ".itemd/traces";
const TRACE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type TraceEvent =
  | {
      type: "run_start";
      timestamp: string;
      task: string;
      provider: ProviderId;
      model: string;
      effort: ReasoningEffort;
      mode: InteractionMode;
      skills?: Array<{ name: string; source: SkillSource }>;
      debug?: boolean;
      maxSteps: number;
    }
  | {
      type: "model_call";
      timestamp: string;
      step: number;
      durationMs: number;
      messages: ModelMessage[];
      context?: ContextDiagnostics;
      result: ModelCallResult;
    }
  | {
      type: "tool_call";
      timestamp: string;
      step: number;
      durationMs: number;
      request: unknown;
      result: ToolResult;
    }
  | {
      type: "activity";
      timestamp: string;
      step: number;
      phase: "waiting_for_approval" | "executing_tool";
      message: string;
    }
  | {
      type: "harness_message";
      timestamp: string;
      step: number;
      reason: ContinuationReason;
      message: ModelMessage;
    }
  | {
      type: "run_end";
      timestamp: string;
      result: AgentRunResult;
    };

export type TraceWriter = {
  id: string;
  relativePath: string;
  filePath: string;
};

export type ReplayResult =
  | {
      ok: true;
      traceId: string;
      events: unknown[];
    }
  | {
      ok: false;
      error: {
        code:
          | "INVALID_TRACE_ID"
          | "TRACE_READ_FAILED"
          | "TRACE_PARSE_FAILED";
        message: string;
      };
    };

export type TraceListResult =
  | {
      ok: true;
      traces: Array<{
        traceId: string;
        modifiedAt: string;
      }>;
    }
  | {
      ok: false;
      error: {
        code: "TRACE_LIST_FAILED";
        message: string;
      };
    };

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

export async function createTraceWriter(
  workspaceRoot: string,
): Promise<TraceWriter> {
  const id = randomUUID();
  const itemdDirectory = join(workspaceRoot, ".itemd");

  await mkdir(itemdDirectory, { recursive: true });
  const realItemdDirectory = await realpath(itemdDirectory);

  if (!isInsideWorkspace(workspaceRoot, realItemdDirectory)) {
    throw new Error("itemD directory resolves outside the workspace");
  }

  const directory = join(realItemdDirectory, "traces");

  await mkdir(directory, { recursive: true });
  const realDirectory = await realpath(directory);

  if (!isInsideWorkspace(workspaceRoot, realDirectory)) {
    throw new Error("Trace directory resolves outside the workspace");
  }

  return {
    id,
    relativePath: join(TRACE_DIRECTORY, `${id}.jsonl`),
    filePath: join(realDirectory, `${id}.jsonl`),
  };
}

export async function writeTraceEvent(
  writer: TraceWriter,
  event: TraceEvent,
): Promise<void> {
  await appendFile(
    writer.filePath,
    `${JSON.stringify(event)}\n`,
    "utf8",
  );
}

export async function listTraces(
  workspaceRoot: string,
): Promise<TraceListResult> {
  try {
    const traceDirectory = await realpath(
      join(workspaceRoot, TRACE_DIRECTORY),
    );

    if (!isInsideWorkspace(workspaceRoot, traceDirectory)) {
      return {
        ok: false,
        error: {
          code: "TRACE_LIST_FAILED",
          message: "Trace directory resolves outside the workspace",
        },
      };
    }

    const entries = await readdir(traceDirectory, {
      withFileTypes: true,
    });
    const traces = await Promise.all(
      entries.flatMap((entry) => {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
          return [];
        }

        const traceId = entry.name.slice(0, -".jsonl".length);

        if (!TRACE_ID_PATTERN.test(traceId)) {
          return [];
        }

        return [
          stat(join(traceDirectory, entry.name)).then((fileStats) => ({
            traceId,
            modifiedAt: fileStats.mtime.toISOString(),
          })),
        ];
      }),
    );

    traces.sort((left, right) =>
      right.modifiedAt.localeCompare(left.modifiedAt),
    );

    return { ok: true, traces };
  } catch (error: unknown) {
    if (isMissingFileError(error)) {
      return { ok: true, traces: [] };
    }

    return {
      ok: false,
      error: {
        code: "TRACE_LIST_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

const MAX_REPLAY_EVENT_CHARS = 20_000;

function formatReplayJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function trimReplayText(value: string): string {
  return value.length <= MAX_REPLAY_EVENT_CHARS
    ? value
    : `${value.slice(0, MAX_REPLAY_EVENT_CHARS)}\n[…replay event truncated]`;
}

export function formatReplayEvent(
  event: unknown,
  includeReasoning: boolean,
): string {
  if (!isRecord(event) || typeof event.type !== "string") {
    return trimReplayText(formatReplayJson(event));
  }

  if (event.type === "run_start") {
    const lines = [
      `task: ${typeof event.task === "string" ? event.task : "unknown"}`,
      `mode: ${typeof event.mode === "string" ? event.mode : "unknown"}`,
      `model: ${String(event.provider ?? "unknown")} / ${String(event.model ?? "unknown")} (${String(event.effort ?? "unknown")})`,
      `step limit: ${String(event.maxSteps ?? "unknown")}`,
    ];

    if (Array.isArray(event.skills) && event.skills.length > 0) {
      const skillList = event.skills
        .filter(isRecord)
        .map(
          (skill) =>
            `${String(skill.name ?? "unknown")} (${String(skill.source ?? "unknown")})`,
        )
        .join(", ");
      if (skillList.length > 0) {
        lines.push(`skills: ${skillList}`);
      }
    }

    return lines.join("\n");
  }

  if (event.type === "model_call") {
    const result = isRecord(event.result) ? event.result : undefined;
    const message =
      result !== undefined && isRecord(result.message)
        ? result.message
        : undefined;
    const lines = [
      `step ${String(event.step ?? "?")} • model call • ${String(event.durationMs ?? "?")}ms`,
    ];

    if (isRecord(event.context)) {
      const estimatedTokens =
        typeof event.context.estimatedTokens === "number"
          ? event.context.estimatedTokens
          : undefined;
      const maxTotalTokens =
        typeof event.context.maxTotalTokens === "number"
          ? event.context.maxTotalTokens
          : undefined;
      const utilizationRatio =
        typeof event.context.utilizationRatio === "number"
          ? event.context.utilizationRatio
          : undefined;
      const budgetPressure = event.context.budgetPressure === true;
      const droppedEntryCount =
        typeof event.context.droppedEntryCount === "number"
          ? event.context.droppedEntryCount
          : 0;
      const truncatedCount = Array.isArray(event.context.truncatedToolOutputs)
        ? event.context.truncatedToolOutputs.length
        : 0;
      const compacted = event.context.compacted === true;
      const compactedEntryCount =
        typeof event.context.compactedEntryCount === "number"
          ? event.context.compactedEntryCount
          : 0;

      if (
        budgetPressure ||
        droppedEntryCount > 0 ||
        truncatedCount > 0 ||
        compacted
      ) {
        const flags: string[] = [];
        if (utilizationRatio !== undefined) {
          flags.push(`${Math.round(utilizationRatio * 100)}%`);
        }
        if (budgetPressure) {
          flags.push("budget pressure");
        }
        if (droppedEntryCount > 0) {
          flags.push(`${droppedEntryCount} dropped`);
        }
        if (truncatedCount > 0) {
          flags.push(`${truncatedCount} truncated`);
        }
        if (compacted) {
          flags.push(`compacted ${compactedEntryCount}`);
        }
        const tokenLabel =
          estimatedTokens !== undefined && maxTotalTokens !== undefined
            ? `${estimatedTokens}/${maxTotalTokens} est. tokens`
            : "context";
        lines.push(
          `context: ${tokenLabel}${flags.length > 0 ? ` (${flags.join(" · ")})` : ""}`,
        );
      }
    }

    if (message !== undefined && typeof message.reasoning === "string") {
      lines.push(
        includeReasoning
          ? `reasoning:\n${message.reasoning}`
          : "reasoning hidden — use /reasoning on to show it",
      );
    }

    const action = result !== undefined && isRecord(result.action)
      ? result.action
      : undefined;

    if (action?.type === "final" && typeof action.text === "string") {
      if (
        typeof action.stopReason === "string" &&
        action.stopReason !== "end_turn"
      ) {
        lines.push(`stop reason: ${action.stopReason}`);
      }
      lines.push(`response:\n${action.text}`);
    } else if (action?.type === "tool_calls" && Array.isArray(action.calls)) {
      const names = action.calls
        .filter(isRecord)
        .map((call) => String(call.name ?? "unknown"))
        .join(", ");
      lines.push(`tools requested: ${names || "unknown"}`);
    }

    if (
      result !== undefined &&
      "rawResponse" in result &&
      result.rawResponse !== undefined
    ) {
      lines.push(`raw response:\n${formatReplayJson(result.rawResponse)}`);
    }

    return trimReplayText(lines.join("\n"));
  }

  if (event.type === "tool_call") {
    const request = isRecord(event.request) ? event.request : undefined;
    return trimReplayText(
      [
        `step ${String(event.step ?? "?")} • tool call • ${String(event.durationMs ?? "?")}ms`,
        `tool: ${String(request?.type ?? request?.name ?? "unknown")}`,
        `result:\n${formatReplayJson(event.result)}`,
      ].join("\n"),
    );
  }

  if (event.type === "activity") {
    return `step ${String(event.step ?? "?")} • ${String(event.phase ?? "activity")} • ${String(event.message ?? "")}`;
  }

  if (event.type === "harness_message") {
    const message = isRecord(event.message) ? event.message : undefined;
    const content = typeof message?.content === "string"
      ? message.content
      : formatReplayJson(event.message);
    return trimReplayText(
      [
        `step ${String(event.step ?? "?")} • harness message (${String(event.reason ?? "continuation")})`,
        content,
      ].join("\n"),
    );
  }

  if (event.type === "run_end") {
    return trimReplayText(`run complete\n${formatReplayJson(event.result)}`);
  }

  return trimReplayText(formatReplayJson(event));
}

export async function replayTrace(
  workspaceRoot: string,
  traceId: string,
): Promise<ReplayResult> {
  if (!TRACE_ID_PATTERN.test(traceId)) {
    return {
      ok: false,
      error: {
        code: "INVALID_TRACE_ID",
        message: "Trace ID must be a UUID generated by itemD",
      },
    };
  }

  try {
    const traceDirectory = await realpath(
      join(workspaceRoot, TRACE_DIRECTORY),
    );

    if (!isInsideWorkspace(workspaceRoot, traceDirectory)) {
      return {
        ok: false,
        error: {
          code: "TRACE_READ_FAILED",
          message: "Trace directory resolves outside the workspace",
        },
      };
    }

    const tracePath = await realpath(
      join(traceDirectory, `${traceId}.jsonl`),
    );

    if (!isInsideWorkspace(traceDirectory, tracePath)) {
      return {
        ok: false,
        error: {
          code: "TRACE_READ_FAILED",
          message: "Trace resolves outside the trace directory",
        },
      };
    }

    const traceStats = await stat(tracePath);

    if (!traceStats.isFile()) {
      return {
        ok: false,
        error: {
          code: "TRACE_READ_FAILED",
          message: "Trace is not a regular file",
        },
      };
    }

    const text = await readFile(tracePath, "utf8");
    const events: unknown[] = [];
    const lines = text.split("\n");

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];

      if (line === undefined || line.length === 0) {
        continue;
      }

      try {
        events.push(JSON.parse(line) as unknown);
      } catch {
        return {
          ok: false,
          error: {
            code: "TRACE_PARSE_FAILED",
            message: `Trace line ${index + 1} is not valid JSON`,
          },
        };
      }
    }

    return { ok: true, traceId, events };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "TRACE_READ_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}
