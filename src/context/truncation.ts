import { getErrorMessage, isRecord } from "../shared/runtime.ts";
import type { ToolResult } from "../tools/contracts.ts";

const MIN_STRUCTURED_BUDGET_CHARS = 120;
const FAILURE_SUMMARY_MAX_CHARS = 500;
const TAIL_PRIORITY_FIELDS = new Set(["stderr", "stdout", "output", "logs"]);
const BALANCED_TEXT_FIELDS = new Set(["content", "diff", "body", "text"]);
const PRESERVED_METADATA_FIELDS = new Set([
  "ok",
  "exitCode",
  "signal",
  "timedOut",
  "truncated",
  "durationMs",
  "cwd",
  "command",
  "path",
  "from",
  "to",
  "startLine",
  "endLine",
  "totalLines",
  "sizeBytes",
  "lineCount",
  "isBinary",
  "branch",
  "code",
  "message",
]);

export type TextTruncationResult = {
  readonly text: string;
  readonly originalChars: number;
  readonly keptChars: number;
  readonly omittedChars: number;
  readonly truncated: boolean;
};

export type FormattedToolObservation = {
  readonly canonicalContent: string;
  readonly modelContent: string;
  readonly failureSummary?: string;
  readonly originalChars: number;
  readonly keptChars: number;
  readonly omittedChars: number;
  readonly truncated: boolean;
  readonly malformed: boolean;
};

function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) {
    return 0.5;
  }
  return Math.max(0, Math.min(1, ratio));
}

function buildMarker(omittedChars: number): string {
  return `\n[... truncated ${omittedChars} chars ...]\n`;
}

/**
 * Deterministically truncates text to at most maxChars while retaining a
 * configurable head/tail balance and reporting exact omitted character counts.
 */
export function truncateTextWithTail(
  text: string,
  maxChars: number,
  headRatio = 0.5,
): TextTruncationResult {
  const safeMax = Math.max(0, Math.floor(maxChars));

  if (text.length <= safeMax) {
    return {
      text,
      originalChars: text.length,
      keptChars: text.length,
      omittedChars: 0,
      truncated: false,
    };
  }

  if (safeMax === 0) {
    return {
      text: "",
      originalChars: text.length,
      keptChars: 0,
      omittedChars: text.length,
      truncated: true,
    };
  }

  const ratio = clampRatio(headRatio);
  const worstCaseMarker = buildMarker(text.length);

  if (safeMax <= worstCaseMarker.length + 2) {
    const kept = text.slice(0, safeMax);
    return {
      text: kept,
      originalChars: text.length,
      keptChars: kept.length,
      omittedChars: text.length - kept.length,
      truncated: true,
    };
  }

  // Solve for exact omitted character count given the marker length.
  let marker = worstCaseMarker;
  let headChars = 0;
  let tailChars = 0;
  let omittedChars = text.length;

  for (let iteration = 0; iteration < 3; iteration += 1) {
    const contentBudget = Math.max(0, safeMax - marker.length);
    headChars = Math.floor(contentBudget * ratio);
    tailChars = contentBudget - headChars;
    omittedChars = Math.max(0, text.length - headChars - tailChars);
    const nextMarker = buildMarker(omittedChars);

    if (nextMarker.length === marker.length) {
      marker = nextMarker;
      break;
    }

    marker = nextMarker;
  }

  if (headChars + tailChars + marker.length > safeMax) {
    const overflow = headChars + tailChars + marker.length - safeMax;
    if (tailChars >= overflow) {
      tailChars -= overflow;
    } else {
      headChars = Math.max(0, headChars - (overflow - tailChars));
      tailChars = 0;
    }
    omittedChars = Math.max(0, text.length - headChars - tailChars);
    marker = buildMarker(omittedChars);
  }

  const head = headChars > 0 ? text.slice(0, headChars) : "";
  const tail = tailChars > 0 ? text.slice(text.length - tailChars) : "";
  const truncatedText = `${head}${marker}${tail}`;

  return {
    text: truncatedText,
    originalChars: text.length,
    keptChars: headChars + tailChars,
    omittedChars,
    truncated: true,
  };
}

function readTailSnippet(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (trimmed.length <= maxChars) {
    return trimmed;
  }

  return `...${trimmed.slice(trimmed.length - Math.max(1, maxChars - 3))}`;
}

function extractFailureSummary(result: ToolResult): string | undefined {
  if (!result.ok) {
    const parts = [`${result.error.code}: ${result.error.message}`];

    if (isRecord(result.error.details)) {
      if (typeof result.error.details.exitCode === "number") {
        parts.push(`exitCode=${result.error.details.exitCode}`);
      }
      if (result.error.details.timedOut === true) {
        parts.push("timedOut=true");
      }
      const stderrTail = readTailSnippet(result.error.details.stderr, 200);
      if (stderrTail !== undefined) {
        parts.push(`stderr: ${stderrTail}`);
      } else {
        const stdoutTail = readTailSnippet(result.error.details.stdout, 200);
        if (stdoutTail !== undefined) {
          parts.push(`stdout: ${stdoutTail}`);
        }
      }
    }

    return truncateTextWithTail(
      parts.join(" | "),
      FAILURE_SUMMARY_MAX_CHARS,
      0.4,
    ).text;
  }

  if (!isRecord(result.output)) {
    return undefined;
  }

  const exitCode =
    typeof result.output.exitCode === "number"
      ? result.output.exitCode
      : undefined;
  const timedOut = result.output.timedOut === true;
  const failedOutput =
    result.output.ok === false ||
    (exitCode !== undefined && exitCode !== 0) ||
    timedOut;

  if (!failedOutput) {
    return undefined;
  }

  const parts: string[] = [];
  if (exitCode !== undefined) {
    parts.push(`exitCode=${exitCode}`);
  }
  if (timedOut) {
    parts.push("timedOut=true");
  }

  const stderrTail = readTailSnippet(result.output.stderr, 220);
  if (stderrTail !== undefined) {
    parts.push(`stderr: ${stderrTail}`);
  }

  const stdoutTail = readTailSnippet(result.output.stdout, 220);
  if (stdoutTail !== undefined) {
    parts.push(`stdout: ${stdoutTail}`);
  }

  if (parts.length === 0) {
    return undefined;
  }

  return truncateTextWithTail(
    parts.join(" | "),
    FAILURE_SUMMARY_MAX_CHARS,
    0.35,
  ).text;
}

function safeJsonStringify(
  value: unknown,
): { ok: true; text: string } | { ok: false; reason: string } {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return { ok: false, reason: "Value serialized to undefined" };
    }
    return { ok: true, text: serialized };
  } catch (error: unknown) {
    return { ok: false, reason: getErrorMessage(error) };
  }
}

function truncateNestedValue(
  value: unknown,
  stringBudget: number,
  arrayLimit: number,
  fieldName?: string,
): unknown {
  if (typeof value === "string") {
    const ratio =
      fieldName !== undefined && TAIL_PRIORITY_FIELDS.has(fieldName)
        ? 0.25
        : fieldName !== undefined && BALANCED_TEXT_FIELDS.has(fieldName)
          ? 0.5
          : 0.4;
    return truncateTextWithTail(value, stringBudget, ratio).text;
  }

  if (Array.isArray(value)) {
    if (value.length <= arrayLimit) {
      return value.map((item) =>
        truncateNestedValue(
          item,
          Math.max(120, Math.floor(stringBudget / Math.max(1, value.length))),
          Math.max(4, Math.floor(arrayLimit / 2)),
        ),
      );
    }

    const headCount = Math.max(1, Math.floor(arrayLimit / 2));
    const tailCount = Math.max(1, arrayLimit - headCount);
    const omittedItems = value.length - headCount - tailCount;
    const itemBudget = Math.max(120, Math.floor(stringBudget / arrayLimit));

    return [
      ...value
        .slice(0, headCount)
        .map((item) => truncateNestedValue(item, itemBudget, 4)),
      `[... truncated ${omittedItems} items ...]`,
      ...value
        .slice(value.length - tailCount)
        .map((item) => truncateNestedValue(item, itemBudget, 4)),
    ];
  }

  if (isRecord(value)) {
    const entries = Object.entries(value);
    const largeFieldCount = entries.filter(
      ([key, entry]) =>
        !PRESERVED_METADATA_FIELDS.has(key) &&
        (typeof entry === "string" || Array.isArray(entry) || isRecord(entry)),
    ).length;
    const perFieldBudget = Math.max(
      160,
      Math.floor(stringBudget / Math.max(1, largeFieldCount)),
    );

    return Object.fromEntries(
      entries.map(([key, entry]) => {
        if (
          PRESERVED_METADATA_FIELDS.has(key) &&
          (typeof entry !== "string" || entry.length <= 400)
        ) {
          return [key, entry];
        }

        return [
          key,
          truncateNestedValue(entry, perFieldBudget, arrayLimit, key),
        ];
      }),
    );
  }

  return value;
}

function buildTruncationMetadata(
  originalChars: number,
  omittedChars: number,
): Record<string, unknown> {
  return {
    truncated: true,
    originalChars,
    omittedChars,
    notice: `Tool observation truncated by context budget (${omittedChars} of ${originalChars} chars omitted). Request a targeted range or filter if more detail is needed.`,
  };
}

function buildBoundedEnvelope(
  result: ToolResult,
  canonicalContent: string,
  maxChars: number,
  failureSummary: string | undefined,
): string {
  const originalChars = canonicalContent.length;
  const targetMax = Math.max(MIN_STRUCTURED_BUDGET_CHARS, Math.floor(maxChars));
  const candidateBudgets = [
    Math.floor(targetMax * 0.72),
    Math.floor(targetMax * 0.45),
    Math.floor(targetMax * 0.25),
    240,
  ];

  for (const fieldBudget of candidateBudgets) {
    if (fieldBudget < 80) {
      continue;
    }

    const arrayLimit = fieldBudget >= 2_000 ? 12 : 4;
    let candidate: Record<string, unknown>;

    if (!result.ok) {
      const details =
        result.error.details === undefined
          ? undefined
          : truncateNestedValue(result.error.details, fieldBudget, arrayLimit);
      candidate = {
        error: {
          code: result.error.code,
          message: truncateTextWithTail(
            result.error.message,
            Math.max(120, Math.floor(targetMax * 0.3)),
            0.5,
          ).text,
          ...(details === undefined ? {} : { details }),
        },
        ...(failureSummary === undefined ? {} : { failureSummary }),
        contextTruncation: buildTruncationMetadata(originalChars, 0),
      };
    } else {
      candidate = {
        output: truncateNestedValue(result.output, fieldBudget, arrayLimit),
        ...(failureSummary === undefined ? {} : { failureSummary }),
        contextTruncation: buildTruncationMetadata(originalChars, 0),
      };
    }

    const initialSerialized = safeJsonStringify(candidate);
    if (!initialSerialized.ok) {
      continue;
    }

    const estimatedOmitted = Math.max(
      1,
      originalChars - initialSerialized.text.length,
    );
    candidate.contextTruncation = buildTruncationMetadata(
      originalChars,
      estimatedOmitted,
    );

    const finalSerialized = safeJsonStringify(candidate);
    if (finalSerialized.ok && finalSerialized.text.length <= maxChars) {
      return finalSerialized.text;
    }
  }

  // Guaranteed fallback when maxChars is very small or payload is deeply nested.
  if (!result.ok) {
    const minimalError = {
      error: {
        code: result.error.code,
        message: truncateTextWithTail(
          result.error.message,
          Math.max(40, Math.floor(maxChars * 0.4)),
          0.5,
        ).text,
      },
      contextTruncation: {
        truncated: true,
        originalChars,
        omittedChars: Math.max(1, originalChars - maxChars),
      },
    };
    const serialized = safeJsonStringify(minimalError);
    if (serialized.ok && serialized.text.length <= maxChars) {
      return serialized.text;
    }
  }

  const previewBudget = Math.max(24, maxChars - 140);
  const preview = truncateTextWithTail(
    canonicalContent,
    previewBudget,
    failureSummary !== undefined ? 0.25 : 0.4,
  );
  const minimalFallback = {
    ...(failureSummary === undefined ? {} : { failureSummary }),
    truncatedOutput: preview.text,
    contextTruncation: {
      truncated: true,
      originalChars,
      omittedChars: preview.omittedChars,
    },
  };
  const fallbackSerialized = safeJsonStringify(minimalFallback);

  if (fallbackSerialized.ok && fallbackSerialized.text.length <= maxChars) {
    return fallbackSerialized.text;
  }

  return truncateTextWithTail(canonicalContent, maxChars, 0.25).text;
}

/**
 * Formats a ToolResult into both a canonical JSON payload and a bounded
 * model-facing JSON observation while preserving failure summaries and tails.
 */
export function formatToolObservation(
  result: ToolResult,
  maxChars: number,
): FormattedToolObservation {
  const safeMax = Math.max(1, Math.floor(maxChars));
  const rawEnvelope = result.ok
    ? { output: result.output }
    : { error: result.error };
  const serialized = safeJsonStringify(rawEnvelope);

  if (!serialized.ok) {
    const failureSummary = `MALFORMED_TOOL_OBSERVATION: ${serialized.reason}`;
    const malformedPayload = JSON.stringify({
      error: {
        code: "MALFORMED_TOOL_OBSERVATION",
        message: "Tool produced an unserializable observation",
        details: { reason: serialized.reason },
      },
    });
    const bounded =
      malformedPayload.length <= safeMax
        ? malformedPayload
        : truncateTextWithTail(malformedPayload, safeMax, 0.5).text;
    const omittedChars = Math.max(0, malformedPayload.length - bounded.length);

    return {
      canonicalContent: malformedPayload,
      modelContent: bounded,
      failureSummary,
      originalChars: malformedPayload.length,
      keptChars: bounded.length,
      omittedChars,
      truncated: bounded.length < malformedPayload.length,
      malformed: true,
    };
  }

  const canonicalContent = serialized.text;
  const failureSummary = extractFailureSummary(result);

  if (canonicalContent.length <= safeMax) {
    return {
      canonicalContent,
      modelContent: canonicalContent,
      ...(failureSummary === undefined ? {} : { failureSummary }),
      originalChars: canonicalContent.length,
      keptChars: canonicalContent.length,
      omittedChars: 0,
      truncated: false,
      malformed: false,
    };
  }

  const modelContent = buildBoundedEnvelope(
    result,
    canonicalContent,
    safeMax,
    failureSummary,
  );
  const omittedChars = Math.max(
    1,
    canonicalContent.length - modelContent.length,
  );

  return {
    canonicalContent,
    modelContent,
    ...(failureSummary === undefined ? {} : { failureSummary }),
    originalChars: canonicalContent.length,
    keptChars: modelContent.length,
    omittedChars,
    truncated: true,
    malformed: false,
  };
}
