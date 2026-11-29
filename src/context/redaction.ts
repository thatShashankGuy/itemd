import type { ModelMessage } from "../model/types.ts";
import { isRecord } from "../shared/runtime.ts";

export const REDACTION_TOKEN = "[REDACTED]";

export type RedactedTextResult = {
  readonly text: string;
  readonly redactedCount: number;
};

export type RedactedValueResult<T> = {
  readonly value: T;
  readonly redactedCount: number;
};

export type RedactedModelMessageResult = {
  readonly message: ModelMessage;
  readonly redactedCount: number;
};

type PatternRule =
  | {
      readonly kind: "replace_full";
      readonly pattern: RegExp;
    }
  | {
      readonly kind: "replace_capture";
      readonly pattern: RegExp;
      readonly separator?: string;
    };

const PATTERN_RULES: readonly PatternRule[] = [
  {
    kind: "replace_full",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    kind: "replace_capture",
    pattern: /(Authorization\s*:\s*)(?:Basic|Token|Bearer)\s+(\S+)/gi,
  },
  {
    kind: "replace_capture",
    pattern: /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{4,})/gi,
    separator: " ",
  },
  {
    kind: "replace_full",
    pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    kind: "replace_capture",
    pattern:
      /([?&](?:api_key|apikey|token|key|secret|password)=)(\[REDACTED\]|[^&\s"'`<>}\])]+)/gi,
  },
  {
    kind: "replace_capture",
    pattern:
      /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)\s*=\s*)(\[REDACTED\]|[^\s"'`&<>}\])]+)/gi,
  },
];

function normalizeSecrets(secrets: readonly string[]): string[] {
  const unique = new Set<string>();

  for (const secret of secrets) {
    if (secret.length > 0 && secret !== REDACTION_TOKEN) {
      unique.add(secret);
    }
  }

  return [...unique].sort((left, right) => right.length - left.length);
}

function replaceExactSecret(
  text: string,
  secret: string,
): RedactedTextResult {
  if (secret.length === 0 || !text.includes(secret)) {
    return { text, redactedCount: 0 };
  }

  const parts = text.split(secret);
  return {
    text: parts.join(REDACTION_TOKEN),
    redactedCount: parts.length - 1,
  };
}

/**
 * Redacts explicit secret strings and common credential patterns deterministically.
 * Calling redactText repeatedly on already-redacted text is idempotent.
 */
export function redactText(
  text: string,
  secrets: readonly string[] = [],
): RedactedTextResult {
  let current = text;
  let redactedCount = 0;

  for (const secret of normalizeSecrets(secrets)) {
    const replaced = replaceExactSecret(current, secret);
    current = replaced.text;
    redactedCount += replaced.redactedCount;
  }

  for (const rule of PATTERN_RULES) {
    if (rule.kind === "replace_full") {
      current = current.replace(rule.pattern, (match) => {
        if (match === REDACTION_TOKEN) {
          return match;
        }
        redactedCount += 1;
        return REDACTION_TOKEN;
      });
    } else {
      const separator = rule.separator ?? "";
      current = current.replace(
        rule.pattern,
        (match, prefix: string, value: string) => {
          if (value === REDACTION_TOKEN) {
            return match;
          }
          redactedCount += 1;
          return `${prefix}${separator}${REDACTION_TOKEN}`;
        },
      );
    }
  }

  return { text: current, redactedCount };
}

function redactUnknownInternal(
  value: unknown,
  secrets: readonly string[],
  seen: WeakSet<object>,
): RedactedValueResult<unknown> {
  if (typeof value === "string") {
    const result = redactText(value, secrets);
    return { value: result.text, redactedCount: result.redactedCount };
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return { value: "[Circular]", redactedCount: 0 };
    }

    seen.add(value);
    let redactedCount = 0;
    const items = value.map((item) => {
      const result = redactUnknownInternal(item, secrets, seen);
      redactedCount += result.redactedCount;
      return result.value;
    });
    seen.delete(value);

    return { value: items, redactedCount };
  }

  if (isRecord(value)) {
    if (seen.has(value)) {
      return { value: "[Circular]", redactedCount: 0 };
    }

    seen.add(value);
    let redactedCount = 0;
    const entries = Object.entries(value).map(([key, entry]) => {
      const result = redactUnknownInternal(entry, secrets, seen);
      redactedCount += result.redactedCount;
      return [key, result.value] as const;
    });
    seen.delete(value);

    return { value: Object.fromEntries(entries), redactedCount };
  }

  return { value, redactedCount: 0 };
}

/**
 * Recursively redacts strings inside objects and arrays without mutating inputs.
 * Guards against circular object graphs.
 */
export function redactValue<T>(
  value: T,
  secrets: readonly string[] = [],
): RedactedValueResult<T> {
  const normalized = normalizeSecrets(secrets);
  const result = redactUnknownInternal(value, normalized, new WeakSet());
  return {
    value: result.value as T,
    redactedCount: result.redactedCount,
  };
}

/** Redacts all user-visible and model-visible text fields in a ModelMessage. */
export function redactModelMessage(
  message: ModelMessage,
  secrets: readonly string[] = [],
): RedactedModelMessageResult {
  const normalized = normalizeSecrets(secrets);

  if (message.role === "user") {
    const content = redactText(message.content, normalized);
    return {
      message: {
        role: "user",
        content: content.text,
      },
      redactedCount: content.redactedCount,
    };
  }

  if (message.role === "tool") {
    const content = redactText(message.content, normalized);
    return {
      message: {
        role: "tool",
        toolCallId: message.toolCallId,
        content: content.text,
      },
      redactedCount: content.redactedCount,
    };
  }

  let redactedCount = 0;
  let content: string | null = message.content;

  if (typeof message.content === "string") {
    const redactedContent = redactText(message.content, normalized);
    content = redactedContent.text;
    redactedCount += redactedContent.redactedCount;
  }

  let reasoning: string | null | undefined = message.reasoning;

  if (typeof message.reasoning === "string") {
    const redactedReasoning = redactText(message.reasoning, normalized);
    reasoning = redactedReasoning.text;
    redactedCount += redactedReasoning.redactedCount;
  }

  const toolCalls = message.toolCalls?.map((toolCall) => {
    const redactedArguments = redactText(toolCall.arguments, normalized);
    redactedCount += redactedArguments.redactedCount;
    return {
      id: toolCall.id,
      name: toolCall.name,
      arguments: redactedArguments.text,
    };
  });

  return {
    message: {
      role: "assistant",
      content,
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(toolCalls === undefined ? {} : { toolCalls }),
    },
    redactedCount,
  };
}
