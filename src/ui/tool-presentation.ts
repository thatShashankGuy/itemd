import type { AgentRuntimeEvent } from "../agent/events.ts";
import type { ItemDConfiguration } from "../config/configuration.ts";
import { isRecord } from "../shared/runtime.ts";

const MAX_TRANSCRIPT_DETAIL_CHARS = 180;
const MAX_ACTIVITY_DETAIL_CHARS = 100;

const ANSI_ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~])/g;

const REDACTION_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [REDACTED]"],
  [/(Authorization\s*:\s*)(?:Basic|Token|Bearer)\s+\S+/gi, "$1[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
  [
    /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)\s*=\s*)([^\s"'`]+)/gi,
    "$1[REDACTED]",
  ],
  [
    /([?&](?:api_key|apikey|token|key|secret|password)=)([^&\s]+)/gi,
    "$1[REDACTED]",
  ],
];

export type ToolFinishedEvent = Extract<
  AgentRuntimeEvent,
  { type: "tool_finished" }
>;

export type ToolFinishedTone = "muted" | "warning" | "error";

export type ToolFinishedPhase =
  | "tool_finished"
  | "tool_exited"
  | "tool_denied"
  | "tool_timed_out"
  | "tool_cancelled"
  | "tool_failed";

export type ToolFinishedPresentation = {
  phase: ToolFinishedPhase;
  tone: ToolFinishedTone;
  transcriptMessage: string;
  activityMessage: string;
};

export type ToolFinishedPresentationOptions = {
  secrets?: readonly string[];
};

export function collectConfigurationSecrets(
  configuration: Pick<ItemDConfiguration, "apiKey" | "webSearch">,
): string[] {
  return [
    configuration.apiKey,
    configuration.webSearch?.serperApiKey ?? "",
  ].filter((value) => value.length > 0);
}

export function sanitizeToolDiagnostic(
  text: string,
  maxChars: number,
  secrets: readonly string[] = [],
): string {
  let sanitized = text.replace(ANSI_ESCAPE_PATTERN, "");

  for (const secret of secrets) {
    if (secret.length > 0) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }

  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }

  const collapsed = sanitized.replace(/\s+/g, " ").trim();

  if (collapsed.length <= maxChars) {
    return collapsed;
  }

  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function readStringField(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function readNumberField(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function getNestedError(
  details: Record<string, unknown> | undefined,
): { code?: string; message?: string } | undefined {
  if (details === undefined || !isRecord(details.error)) {
    return undefined;
  }

  return {
    ...(typeof details.error.code === "string"
      ? { code: details.error.code }
      : {}),
    ...(typeof details.error.message === "string"
      ? { message: details.error.message }
      : {}),
  };
}

function formatWithOptionalDetail(
  prefix: string,
  rawDetail: string | undefined,
  maxChars: number,
  secrets: readonly string[],
): string {
  if (rawDetail === undefined) {
    return prefix;
  }

  const detail = sanitizeToolDiagnostic(rawDetail, maxChars, secrets);
  return detail.length === 0 ? prefix : `${prefix}: ${detail}`;
}

function extractExitCodeFromMessage(message: string): number | undefined {
  const match = /^Command exited with code (-?\d+)$/i.exec(message.trim());
  if (match?.[1] === undefined) {
    return undefined;
  }

  const parsed = Number(match[1]);
  return Number.isInteger(parsed) ? parsed : undefined;
}

export function formatToolFinished(
  event: Pick<ToolFinishedEvent, "toolName" | "result">,
  options: ToolFinishedPresentationOptions = {},
): ToolFinishedPresentation {
  const secrets = options.secrets ?? [];
  const { toolName, result } = event;

  if (result.ok) {
    const output = isRecord(result.output) ? result.output : undefined;
    const fallbackReason = readStringField(output, "ptyFallbackReason");

    if (fallbackReason !== undefined) {
      const detail = sanitizeToolDiagnostic(
        fallbackReason,
        MAX_TRANSCRIPT_DETAIL_CHARS,
        secrets,
      );
      return {
        phase: "tool_finished",
        tone: "muted",
        transcriptMessage: `${toolName} completed (${detail})`,
        activityMessage: `${toolName} completed (without PTY)`,
      };
    }

    return {
      phase: "tool_finished",
      tone: "muted",
      transcriptMessage: `${toolName} completed`,
      activityMessage: `${toolName} completed`,
    };
  }

  const { code, message, details } = result.error;
  const detailRecord = isRecord(details) ? details : undefined;
  const nestedError = getNestedError(detailRecord);

  if (code === "SPAWN_FAILED" || nestedError?.code === "SPAWN_FAILED") {
    const rawReason = nestedError?.message ?? message;
    return {
      phase: "tool_failed",
      tone: "error",
      transcriptMessage: formatWithOptionalDetail(
        `${toolName} spawn failed`,
        rawReason,
        MAX_TRANSCRIPT_DETAIL_CHARS,
        secrets,
      ),
      activityMessage: formatWithOptionalDetail(
        `${toolName} spawn failed`,
        rawReason,
        MAX_ACTIVITY_DETAIL_CHARS,
        secrets,
      ),
    };
  }

  if (code === "COMMAND_TIMED_OUT") {
    return {
      phase: "tool_timed_out",
      tone: "error",
      transcriptMessage: formatWithOptionalDetail(
        `${toolName} timed out`,
        message,
        MAX_TRANSCRIPT_DETAIL_CHARS,
        secrets,
      ),
      activityMessage: formatWithOptionalDetail(
        `${toolName} timed out`,
        message,
        MAX_ACTIVITY_DETAIL_CHARS,
        secrets,
      ),
    };
  }

  if (code === "COMMAND_CANCELLED") {
    return {
      phase: "tool_cancelled",
      tone: "warning",
      transcriptMessage: `${toolName} cancelled`,
      activityMessage: `${toolName} cancelled`,
    };
  }

  if (code === "COMMAND_APPROVAL_REQUIRED") {
    return {
      phase: "tool_denied",
      tone: "warning",
      transcriptMessage: `${toolName} requires approval`,
      activityMessage: `${toolName} requires approval`,
    };
  }

  if (code === "COMMAND_DENIED") {
    const source = readStringField(detailRecord, "source");

    if (source === "policy") {
      return {
        phase: "tool_denied",
        tone: "warning",
        transcriptMessage: formatWithOptionalDetail(
          `${toolName} blocked by policy`,
          message,
          MAX_TRANSCRIPT_DETAIL_CHARS,
          secrets,
        ),
        activityMessage: formatWithOptionalDetail(
          `${toolName} blocked by policy`,
          message,
          MAX_ACTIVITY_DETAIL_CHARS,
          secrets,
        ),
      };
    }

    if (source === "approval") {
      return {
        phase: "tool_failed",
        tone: "error",
        transcriptMessage: formatWithOptionalDetail(
          `${toolName} approval failed`,
          message,
          MAX_TRANSCRIPT_DETAIL_CHARS,
          secrets,
        ),
        activityMessage: formatWithOptionalDetail(
          `${toolName} approval failed`,
          message,
          MAX_ACTIVITY_DETAIL_CHARS,
          secrets,
        ),
      };
    }

    if (
      source === "user" ||
      /^Shell command was not approved$/i.test(message.trim())
    ) {
      return {
        phase: "tool_denied",
        tone: "warning",
        transcriptMessage: `${toolName} denied (not approved)`,
        activityMessage: `${toolName} denied`,
      };
    }

    return {
      phase: "tool_denied",
      tone: "warning",
      transcriptMessage: formatWithOptionalDetail(
        `${toolName} denied`,
        message,
        MAX_TRANSCRIPT_DETAIL_CHARS,
        secrets,
      ),
      activityMessage: formatWithOptionalDetail(
        `${toolName} denied`,
        message,
        MAX_ACTIVITY_DETAIL_CHARS,
        secrets,
      ),
    };
  }

  if (code === "COMMAND_FAILED") {
    const exitCode =
      readNumberField(detailRecord, "exitCode") ??
      extractExitCodeFromMessage(message);
    const signal = readStringField(detailRecord, "signal");
    const stderr = readStringField(detailRecord, "stderr");
    const nonGenericMessage =
      /^Command exited with code -?\d+$/i.test(message.trim())
        ? undefined
        : message;
    const rawDetail = stderr ?? nonGenericMessage;

    if (exitCode !== undefined) {
      const base = `${toolName} exited with code ${exitCode}`;
      return {
        phase: "tool_exited",
        tone: "warning",
        transcriptMessage: formatWithOptionalDetail(
          base,
          rawDetail,
          MAX_TRANSCRIPT_DETAIL_CHARS,
          secrets,
        ),
        activityMessage: formatWithOptionalDetail(
          base,
          rawDetail,
          MAX_ACTIVITY_DETAIL_CHARS,
          secrets,
        ),
      };
    }

    if (signal !== undefined) {
      const base = `${toolName} terminated by signal ${signal}`;
      return {
        phase: "tool_exited",
        tone: "warning",
        transcriptMessage: formatWithOptionalDetail(
          base,
          rawDetail,
          MAX_TRANSCRIPT_DETAIL_CHARS,
          secrets,
        ),
        activityMessage: formatWithOptionalDetail(
          base,
          rawDetail,
          MAX_ACTIVITY_DETAIL_CHARS,
          secrets,
        ),
      };
    }

    return {
      phase: "tool_exited",
      tone: "warning",
      transcriptMessage: formatWithOptionalDetail(
        `${toolName} exited non-zero`,
        rawDetail,
        MAX_TRANSCRIPT_DETAIL_CHARS,
        secrets,
      ),
      activityMessage: formatWithOptionalDetail(
        `${toolName} exited non-zero`,
        rawDetail,
        MAX_ACTIVITY_DETAIL_CHARS,
        secrets,
      ),
    };
  }

  return {
    phase: "tool_failed",
    tone: "error",
    transcriptMessage: formatWithOptionalDetail(
      `${toolName} failed (${code})`,
      message,
      MAX_TRANSCRIPT_DETAIL_CHARS,
      secrets,
    ),
    activityMessage: formatWithOptionalDetail(
      `${toolName} failed (${code})`,
      message,
      MAX_ACTIVITY_DETAIL_CHARS,
      secrets,
    ),
  };
}
