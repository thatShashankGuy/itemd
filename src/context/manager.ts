import type {
  InteractionMode,
  ModelMessage,
  ToolAction,
} from "../model/types.ts";
import type { ToolResult } from "../tools/contracts.ts";
import type {
  BuiltModelContext,
  ContextBudget,
  ContextBudgetReport,
  ContextCompactor,
  ContextDiagnostics,
  ContextEntry,
  ContextRuntimeEventKind,
  ContextSkillEntry,
  ContextSnapshot,
  TokenEstimator,
  TruncatedToolDiagnostic,
} from "./contracts.ts";
import { buildSystemPrompt } from "./instructions.ts";
import {
  redactModelMessage,
  redactText,
  redactValue,
} from "./redaction.ts";
import {
  formatToolObservation,
  truncateTextWithTail,
} from "./truncation.ts";

const MESSAGE_FRAMING_TOKENS = 4;
const TOOL_CALL_FRAMING_TOKENS = 4;

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxTotalTokens: 48_000,
  maxMessages: 80,
  maxToolOutputChars: 16_000,
  maxSingleMessageChars: 24_000,
  budgetPressureRatio: 0.8,
};

export type CreateContextManagerOptions = {
  readonly task: string;
  readonly interactionMode?: InteractionMode;
  readonly initialMessages?: readonly ModelMessage[];
  readonly baseInstructions?: string;
  readonly additionalInstructions?: readonly string[];
  readonly skills?: readonly ContextSkillEntry[];
  readonly budget?: Partial<ContextBudget>;
  readonly estimateTokens?: TokenEstimator;
  readonly compactor?: ContextCompactor;
  readonly secrets?: readonly string[];
  readonly clock?: () => Date;
};

export type AppendToolObservationResult = {
  readonly entry: Extract<ContextEntry, { kind: "tool_observation" }>;
  readonly canonicalMessage: Extract<ModelMessage, { role: "tool" }>;
  readonly redactedCount: number;
};

export type AppendRuntimeEventInput = {
  readonly eventKind: ContextRuntimeEventKind;
  readonly content: string;
  readonly recoverable: boolean;
  readonly reason?: string;
  readonly step?: number;
  readonly message?: ModelMessage;
};

export type AppendRuntimeEventResult = {
  readonly entry: Extract<ContextEntry, { kind: "runtime_event" }>;
  readonly message?: ModelMessage;
  readonly redactedCount: number;
};

export type ContextManager = {
  appendAssistantTurn(
    step: number,
    message: Extract<ModelMessage, { role: "assistant" }>,
  ): Extract<ModelMessage, { role: "assistant" }>;
  appendToolObservation(
    step: number,
    action: Pick<ToolAction, "id" | "name">,
    result: ToolResult,
  ): AppendToolObservationResult;
  appendRuntimeEvent(input: AppendRuntimeEventInput): AppendRuntimeEventResult;
  inspect(): ContextSnapshot;
  budget(): ContextBudgetReport;
  build(): Promise<BuiltModelContext>;
};

type TurnUnit = {
  readonly pinned: boolean;
  readonly entries: ContextEntry[];
  readonly messages: ModelMessage[];
  readonly tokens: number;
  readonly truncatedTools: TruncatedToolDiagnostic[];
};

/**
 * Conservative, deterministic UTF-8 byte token estimator (~4 bytes per token).
 * Used when no provider-specific TokenEstimator is supplied.
 */
export function estimateUtf8Tokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }

  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.floor(value);
}

function normalizeBudget(overrides?: Partial<ContextBudget>): ContextBudget {
  const pressure =
    typeof overrides?.budgetPressureRatio === "number" &&
    Number.isFinite(overrides.budgetPressureRatio)
      ? Math.max(0.1, Math.min(1, overrides.budgetPressureRatio))
      : DEFAULT_CONTEXT_BUDGET.budgetPressureRatio;

  return {
    maxTotalTokens: normalizePositiveInteger(
      overrides?.maxTotalTokens,
      DEFAULT_CONTEXT_BUDGET.maxTotalTokens,
    ),
    maxMessages: normalizePositiveInteger(
      overrides?.maxMessages,
      DEFAULT_CONTEXT_BUDGET.maxMessages,
    ),
    maxToolOutputChars: normalizePositiveInteger(
      overrides?.maxToolOutputChars,
      DEFAULT_CONTEXT_BUDGET.maxToolOutputChars,
    ),
    maxSingleMessageChars: normalizePositiveInteger(
      overrides?.maxSingleMessageChars,
      DEFAULT_CONTEXT_BUDGET.maxSingleMessageChars,
    ),
    budgetPressureRatio: pressure,
  };
}

function estimateMessageTokens(
  message: ModelMessage,
  estimateTokens: TokenEstimator,
): number {
  if (message.role === "user" || message.role === "tool") {
    return MESSAGE_FRAMING_TOKENS + estimateTokens(message.content);
  }

  let tokens = MESSAGE_FRAMING_TOKENS;

  if (typeof message.content === "string") {
    tokens += estimateTokens(message.content);
  }

  if (typeof message.reasoning === "string") {
    tokens += estimateTokens(message.reasoning);
  }

  if (message.toolCalls !== undefined) {
    for (const toolCall of message.toolCalls) {
      tokens +=
        TOOL_CALL_FRAMING_TOKENS +
        estimateTokens(toolCall.name) +
        estimateTokens(toolCall.arguments);
    }
  }

  return tokens;
}

function boundModelMessage(
  message: ModelMessage,
  maxSingleMessageChars: number,
): ModelMessage {
  if (message.role === "user") {
    if (message.content.length <= maxSingleMessageChars) {
      return structuredClone(message);
    }
    return {
      role: "user",
      content: truncateTextWithTail(message.content, maxSingleMessageChars, 0.5)
        .text,
    };
  }

  if (message.role === "tool") {
    if (message.content.length <= maxSingleMessageChars) {
      return structuredClone(message);
    }
    return {
      role: "tool",
      toolCallId: message.toolCallId,
      content: truncateTextWithTail(
        message.content,
        maxSingleMessageChars,
        0.25,
      ).text,
    };
  }

  const content =
    typeof message.content === "string" &&
    message.content.length > maxSingleMessageChars
      ? truncateTextWithTail(message.content, maxSingleMessageChars, 0.5).text
      : message.content;
  const reasoning =
    typeof message.reasoning === "string" &&
    message.reasoning.length > maxSingleMessageChars
      ? truncateTextWithTail(message.reasoning, maxSingleMessageChars, 0.25)
          .text
      : message.reasoning;

  return {
    role: "assistant",
    content,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(message.toolCalls === undefined
      ? {}
      : { toolCalls: message.toolCalls.map((call) => ({ ...call })) }),
  };
}

function entryToCanonicalMessage(entry: ContextEntry): ModelMessage | null {
  switch (entry.kind) {
    case "task":
      return { role: "user", content: entry.content };
    case "session_message":
      return structuredClone(entry.message);
    case "assistant_turn":
      return structuredClone(entry.message);
    case "tool_observation":
      return {
        role: "tool",
        toolCallId: entry.toolCallId,
        content: entry.canonicalContent,
      };
    case "runtime_event":
      return entry.message === undefined
        ? null
        : structuredClone(entry.message);
    case "compaction_summary":
      return {
        role: "user",
        content: `[Compacted earlier context]\n${entry.content}`,
      };
  }
}

function getAssistantToolCallIds(entry: ContextEntry): Set<string> | null {
  const message =
    entry.kind === "assistant_turn"
      ? entry.message
      : entry.kind === "session_message" && entry.message.role === "assistant"
        ? entry.message
        : undefined;

  if (
    message === undefined ||
    message.toolCalls === undefined ||
    message.toolCalls.length === 0
  ) {
    return null;
  }

  return new Set(message.toolCalls.map((call) => call.id));
}

function getToolEntryProjection(
  entry: ContextEntry,
  budget: ContextBudget,
): {
  toolCallId: string;
  message: Extract<ModelMessage, { role: "tool" }>;
  truncatedTool?: TruncatedToolDiagnostic;
} | null {
  if (entry.kind === "tool_observation") {
    return {
      toolCallId: entry.toolCallId,
      message: {
        role: "tool",
        toolCallId: entry.toolCallId,
        content: entry.modelContent,
      },
      ...(entry.truncated
        ? {
            truncatedTool: {
              entryId: entry.id,
              toolCallId: entry.toolCallId,
              toolName: entry.toolName,
              originalChars: entry.originalChars,
              keptChars: entry.keptChars,
              omittedChars: entry.omittedChars,
            },
          }
        : {}),
    };
  }

  if (entry.kind === "session_message" && entry.message.role === "tool") {
    const originalChars = entry.message.content.length;
    const bounded =
      originalChars > budget.maxToolOutputChars
        ? truncateTextWithTail(
            entry.message.content,
            budget.maxToolOutputChars,
            0.25,
          )
        : undefined;

    return {
      toolCallId: entry.message.toolCallId,
      message: {
        role: "tool",
        toolCallId: entry.message.toolCallId,
        content: bounded?.text ?? entry.message.content,
      },
      ...(bounded === undefined
        ? {}
        : {
            truncatedTool: {
              entryId: entry.id,
              toolCallId: entry.message.toolCallId,
              toolName: "session_tool",
              originalChars,
              keptChars: bounded.keptChars,
              omittedChars: bounded.omittedChars,
            },
          }),
    };
  }

  return null;
}

function buildTurnUnits(
  canonicalEntries: readonly ContextEntry[],
  budget: ContextBudget,
  estimateTokens: TokenEstimator,
): TurnUnit[] {
  const units: TurnUnit[] = [];
  let index = 0;

  while (index < canonicalEntries.length) {
    const entry = canonicalEntries[index];
    if (entry === undefined) {
      break;
    }

    const assistantToolIds = getAssistantToolCallIds(entry);

    if (assistantToolIds !== null) {
      const assistantMessage =
        entry.kind === "assistant_turn"
          ? entry.message
          : (entry as Extract<ContextEntry, { kind: "session_message" }>)
              .message;
      const groupEntries: ContextEntry[] = [entry];
      const groupMessages: ModelMessage[] = [
        boundModelMessage(assistantMessage, budget.maxSingleMessageChars),
      ];
      const truncatedTools: TruncatedToolDiagnostic[] = [];
      let nextIndex = index + 1;

      while (nextIndex < canonicalEntries.length) {
        const candidate = canonicalEntries[nextIndex];
        if (candidate === undefined) {
          break;
        }

        const toolProjection = getToolEntryProjection(candidate, budget);
        if (
          toolProjection !== null &&
          assistantToolIds.has(toolProjection.toolCallId)
        ) {
          groupEntries.push(candidate);
          groupMessages.push(toolProjection.message);
          if (toolProjection.truncatedTool !== undefined) {
            truncatedTools.push(toolProjection.truncatedTool);
          }
          nextIndex += 1;
          continue;
        }

        // Keep adjacent malformed_observation notes coupled with the tool group.
        if (
          candidate.kind === "runtime_event" &&
          candidate.eventKind === "malformed_observation" &&
          candidate.message === undefined
        ) {
          groupEntries.push(candidate);
          nextIndex += 1;
          continue;
        }

        break;
      }

      const tokens = groupMessages.reduce(
        (sum, message) => sum + estimateMessageTokens(message, estimateTokens),
        0,
      );
      units.push({
        pinned: false,
        entries: groupEntries,
        messages: groupMessages,
        tokens,
        truncatedTools,
      });
      index = nextIndex;
      continue;
    }

    const orphanedTool = getToolEntryProjection(entry, budget);
    if (orphanedTool !== null) {
      // Orphaned tool messages from malformed restored history cannot be sent as
      // role:"tool" without a matching assistant.toolCalls turn; normalize as a
      // recoverable user observation note instead.
      const normalizedMessage: ModelMessage = {
        role: "user",
        content: `[Malformed restored tool observation for call ${orphanedTool.toolCallId}]\n${orphanedTool.message.content}`,
      };
      units.push({
        pinned: false,
        entries: [entry],
        messages: [
          boundModelMessage(normalizedMessage, budget.maxSingleMessageChars),
        ],
        tokens: estimateMessageTokens(normalizedMessage, estimateTokens),
        truncatedTools:
          orphanedTool.truncatedTool === undefined
            ? []
            : [orphanedTool.truncatedTool],
      });
      index += 1;
      continue;
    }

    if (entry.kind === "task") {
      const message: ModelMessage = boundModelMessage(
        { role: "user", content: entry.content },
        budget.maxSingleMessageChars,
      );
      units.push({
        pinned: true,
        entries: [entry],
        messages: [message],
        tokens: estimateMessageTokens(message, estimateTokens),
        truncatedTools: [],
      });
      index += 1;
      continue;
    }

    if (entry.kind === "session_message") {
      const message = boundModelMessage(
        entry.message,
        budget.maxSingleMessageChars,
      );
      units.push({
        pinned: entry.pinned,
        entries: [entry],
        messages: [message],
        tokens: estimateMessageTokens(message, estimateTokens),
        truncatedTools: [],
      });
      index += 1;
      continue;
    }

    if (entry.kind === "assistant_turn") {
      const message = boundModelMessage(
        entry.message,
        budget.maxSingleMessageChars,
      );
      units.push({
        pinned: false,
        entries: [entry],
        messages: [message],
        tokens: estimateMessageTokens(message, estimateTokens),
        truncatedTools: [],
      });
      index += 1;
      continue;
    }

    if (entry.kind === "runtime_event") {
      if (entry.message !== undefined) {
        const message = boundModelMessage(
          entry.message,
          budget.maxSingleMessageChars,
        );
        units.push({
          pinned: false,
          entries: [entry],
          messages: [message],
          tokens: estimateMessageTokens(message, estimateTokens),
          truncatedTools: [],
        });
      } else if (
        entry.recoverable &&
        entry.eventKind !== "malformed_observation"
      ) {
        const message: ModelMessage = boundModelMessage(
          {
            role: "user",
            content: `[Harness runtime event (${entry.eventKind})]: ${entry.content}`,
          },
          budget.maxSingleMessageChars,
        );
        units.push({
          pinned: false,
          entries: [entry],
          messages: [message],
          tokens: estimateMessageTokens(message, estimateTokens),
          truncatedTools: [],
        });
      }
      index += 1;
      continue;
    }

    if (entry.kind === "compaction_summary") {
      const message: ModelMessage = boundModelMessage(
        {
          role: "user",
          content: `[Compacted earlier context]\n${entry.content}`,
        },
        budget.maxSingleMessageChars,
      );
      units.push({
        pinned: false,
        entries: [entry],
        messages: [message],
        tokens: estimateMessageTokens(message, estimateTokens),
        truncatedTools: [],
      });
      index += 1;
      continue;
    }

    index += 1;
  }

  return units;
}

function fitNoticeMessage(
  header: string,
  body: string,
  maxTokens: number,
  maxChars: number,
  estimateTokens: TokenEstimator,
  headRatio: number,
): ModelMessage | null {
  const safeMaxTokens = Math.floor(maxTokens);
  if (safeMaxTokens <= MESSAGE_FRAMING_TOKENS + estimateTokens(header) + 4) {
    return null;
  }

  let charLimit = Math.min(maxChars, header.length + body.length);

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const bodyBudget = Math.max(0, charLimit - header.length);
    const trimmedBody = truncateTextWithTail(body, bodyBudget, headRatio).text;
    const candidate: ModelMessage = {
      role: "user",
      content: `${header}${trimmedBody}`,
    };
    const tokens = estimateMessageTokens(candidate, estimateTokens);

    if (tokens <= safeMaxTokens) {
      return candidate;
    }

    const scale = Math.max(0.2, (safeMaxTokens / tokens) * 0.98);
    const nextLimit = Math.floor(charLimit * scale);
    if (nextLimit >= charLimit) {
      charLimit -= 4;
    } else {
      charLimit = nextLimit;
    }

    if (charLimit <= header.length + 12) {
      return null;
    }
  }

  return null;
}

function buildDroppedFailureSummaryMessage(
  droppedEntries: readonly ContextEntry[],
  remainingTokens: number,
  maxSingleMessageChars: number,
  estimateTokens: TokenEstimator,
): ModelMessage | null {
  const summaries = droppedEntries.flatMap((entry) => {
    if (
      entry.kind === "tool_observation" &&
      entry.failureSummary !== undefined &&
      entry.failureSummary.length > 0
    ) {
      return [`- step ${entry.step} ${entry.toolName}: ${entry.failureSummary}`];
    }

    if (
      entry.kind === "runtime_event" &&
      entry.recoverable &&
      entry.eventKind !== "continuation"
    ) {
      return [`- ${entry.eventKind}: ${entry.content}`];
    }

    return [];
  });

  if (summaries.length === 0) {
    return null;
  }

  return fitNoticeMessage(
    "[Earlier dropped failure summaries]\n",
    summaries.join("\n"),
    remainingTokens,
    maxSingleMessageChars,
    estimateTokens,
    0.7,
  );
}

function roundRatio(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return 1;
  }
  return Math.round((numerator / denominator) * 1000) / 1000;
}

/**
 * Creates an explicit, provider-neutral context manager that maintains
 * canonical redacted history separately from the bounded model-input view.
 */
export function createContextManager(
  options: CreateContextManagerOptions,
): ContextManager {
  const interactionMode = options.interactionMode ?? "agent";
  const budget = normalizeBudget(options.budget);
  const estimateTokens = options.estimateTokens ?? estimateUtf8Tokens;
  const secrets = options.secrets ?? [];
  const clock = options.clock ?? (() => new Date());
  const compactor = options.compactor;

  let nextId = 1;
  let totalRedactedCount = 0;
  let lastDiagnostics: ContextDiagnostics | null = null;
  const canonicalEntries: ContextEntry[] = [];

  const createEntryId = (): string => {
    const id = `entry-${nextId}`;
    nextId += 1;
    return id;
  };

  const nowIso = (): string => clock().toISOString();

  const redactedTask = redactText(options.task, secrets);
  totalRedactedCount += redactedTask.redactedCount;

  const redactedBaseInstructions =
    options.baseInstructions === undefined
      ? undefined
      : (() => {
          const result = redactText(options.baseInstructions, secrets);
          totalRedactedCount += result.redactedCount;
          return result.text;
        })();

  const redactedAdditionalInstructions =
    options.additionalInstructions?.map((instruction) => {
      const result = redactText(instruction, secrets);
      totalRedactedCount += result.redactedCount;
      return result.text;
    });

  const redactedSkills: ContextSkillEntry[] = (options.skills ?? []).map(
    (skill) => {
      const name = redactText(skill.name, secrets);
      const instructions = redactText(skill.instructions, secrets);
      const description =
        skill.description === undefined
          ? undefined
          : redactText(skill.description, secrets);

      totalRedactedCount +=
        name.redactedCount +
        instructions.redactedCount +
        (description?.redactedCount ?? 0);

      return {
        name: name.text,
        instructions: instructions.text,
        ...(description === undefined ? {} : { description: description.text }),
        ...(skill.source === undefined ? {} : { source: skill.source }),
      };
    },
  );

  const systemPrompt = buildSystemPrompt({
    interactionMode,
    ...(redactedBaseInstructions === undefined
      ? {}
      : { baseInstructions: redactedBaseInstructions }),
    ...(redactedAdditionalInstructions === undefined
      ? {}
      : { additionalInstructions: redactedAdditionalInstructions }),
    ...(redactedSkills.length === 0 ? {} : { skills: redactedSkills }),
  });

  const systemPromptTokens =
    MESSAGE_FRAMING_TOKENS + estimateTokens(systemPrompt);

  if (options.initialMessages === undefined) {
    canonicalEntries.push({
      id: createEntryId(),
      kind: "task",
      content: redactedTask.text,
      createdAt: nowIso(),
      pinned: true,
    });
  } else {
    let pinnedFirstUser = false;

    for (const rawMessage of options.initialMessages) {
      const redacted = redactModelMessage(rawMessage, secrets);
      totalRedactedCount += redacted.redactedCount;
      const shouldPin = !pinnedFirstUser && redacted.message.role === "user";

      if (shouldPin) {
        pinnedFirstUser = true;
      }

      canonicalEntries.push({
        id: createEntryId(),
        kind: "session_message",
        message: redacted.message,
        createdAt: nowIso(),
        pinned: shouldPin,
      });
    }

    if (!pinnedFirstUser && redactedTask.text.trim().length > 0) {
      canonicalEntries.unshift({
        id: createEntryId(),
        kind: "task",
        content: redactedTask.text,
        createdAt: nowIso(),
        pinned: true,
      });
    }
  }

  return {
    appendAssistantTurn(
      step: number,
      message: Extract<ModelMessage, { role: "assistant" }>,
    ): Extract<ModelMessage, { role: "assistant" }> {
      const redacted = redactModelMessage(message, secrets);
      totalRedactedCount += redacted.redactedCount;
      const assistantMessage = redacted.message as Extract<
        ModelMessage,
        { role: "assistant" }
      >;

      canonicalEntries.push({
        id: createEntryId(),
        kind: "assistant_turn",
        message: assistantMessage,
        step,
        createdAt: nowIso(),
      });

      return structuredClone(assistantMessage);
    },

    appendToolObservation(
      step: number,
      action: Pick<ToolAction, "id" | "name">,
      result: ToolResult,
    ): AppendToolObservationResult {
      const redactedResult = redactValue(result, secrets);
      totalRedactedCount += redactedResult.redactedCount;

      const formatted = formatToolObservation(
        redactedResult.value,
        budget.maxToolOutputChars,
      );

      // Defense-in-depth redaction on serialized JSON strings.
      const redactedCanonical = redactText(formatted.canonicalContent, secrets);
      const redactedModel = redactText(formatted.modelContent, secrets);
      const redactedSummary =
        formatted.failureSummary === undefined
          ? undefined
          : redactText(formatted.failureSummary, secrets);
      const extraRedactions =
        redactedCanonical.redactedCount +
        redactedModel.redactedCount +
        (redactedSummary?.redactedCount ?? 0);
      totalRedactedCount += extraRedactions;

      const entry: Extract<ContextEntry, { kind: "tool_observation" }> = {
        id: createEntryId(),
        kind: "tool_observation",
        toolCallId: action.id,
        toolName: action.name,
        ok: redactedResult.value.ok,
        ...(redactedResult.value.ok
          ? {}
          : { errorCode: redactedResult.value.error.code }),
        ...(redactedSummary === undefined
          ? {}
          : { failureSummary: redactedSummary.text }),
        canonicalContent: redactedCanonical.text,
        modelContent: redactedModel.text,
        originalChars: formatted.originalChars,
        keptChars: formatted.keptChars,
        truncated: formatted.truncated,
        omittedChars: formatted.omittedChars,
        malformed: formatted.malformed,
        step,
        createdAt: nowIso(),
      };

      canonicalEntries.push(entry);

      if (formatted.malformed) {
        canonicalEntries.push({
          id: createEntryId(),
          kind: "runtime_event",
          eventKind: "malformed_observation",
          content:
            redactedSummary?.text ??
            `Tool ${action.name} produced an unserializable observation`,
          recoverable: true,
          step,
          createdAt: nowIso(),
        });
      }

      return {
        entry: structuredClone(entry),
        canonicalMessage: {
          role: "tool",
          toolCallId: action.id,
          content: redactedCanonical.text,
        },
        redactedCount: redactedResult.redactedCount + extraRedactions,
      };
    },

    appendRuntimeEvent(input: AppendRuntimeEventInput): AppendRuntimeEventResult {
      const redactedContent = redactText(input.content, secrets);
      const redactedMessage =
        input.message === undefined
          ? undefined
          : redactModelMessage(input.message, secrets);
      const redactedCount =
        redactedContent.redactedCount + (redactedMessage?.redactedCount ?? 0);
      totalRedactedCount += redactedCount;

      const entry: Extract<ContextEntry, { kind: "runtime_event" }> = {
        id: createEntryId(),
        kind: "runtime_event",
        eventKind: input.eventKind,
        content: redactedContent.text,
        recoverable: input.recoverable,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
        ...(input.step === undefined ? {} : { step: input.step }),
        ...(redactedMessage === undefined
          ? {}
          : { message: redactedMessage.message }),
        createdAt: nowIso(),
      };

      canonicalEntries.push(entry);

      return {
        entry: structuredClone(entry),
        ...(redactedMessage === undefined
          ? {}
          : { message: structuredClone(redactedMessage.message) }),
        redactedCount,
      };
    },

    inspect(): ContextSnapshot {
      const canonicalMessages = canonicalEntries.flatMap((entry) => {
        const message = entryToCanonicalMessage(entry);
        return message === null ? [] : [message];
      });

      return {
        task: redactedTask.text,
        interactionMode,
        systemPrompt,
        skills: redactedSkills.map((skill) => ({ ...skill })),
        canonicalEntries: canonicalEntries.map((entry) =>
          structuredClone(entry),
        ),
        canonicalMessages,
        lastDiagnostics:
          lastDiagnostics === null ? null : structuredClone(lastDiagnostics),
      };
    },

    budget(): ContextBudgetReport {
      const units = buildTurnUnits(canonicalEntries, budget, estimateTokens);
      const messageCount = units.reduce(
        (sum, unit) => sum + unit.messages.length,
        0,
      );
      const estimatedTokens =
        systemPromptTokens +
        units.reduce((sum, unit) => sum + unit.tokens, 0);
      const utilizationRatio = roundRatio(
        estimatedTokens,
        budget.maxTotalTokens,
      );

      return {
        estimatedTokens,
        maxTotalTokens: budget.maxTotalTokens,
        utilizationRatio,
        budgetPressure:
          utilizationRatio >= budget.budgetPressureRatio ||
          messageCount > budget.maxMessages,
        canonicalEntryCount: canonicalEntries.length,
        messageCount,
        maxMessages: budget.maxMessages,
        overBudget:
          estimatedTokens > budget.maxTotalTokens ||
          messageCount > budget.maxMessages,
      };
    },

    async build(): Promise<BuiltModelContext> {
      const units = buildTurnUnits(canonicalEntries, budget, estimateTokens);
      const pinnedUnits = units.filter((unit) => unit.pinned);
      const candidateUnits = units.filter((unit) => !unit.pinned);

      const pinnedTokens = pinnedUnits.reduce(
        (sum, unit) => sum + unit.tokens,
        0,
      );
      const pinnedMessagesCount = pinnedUnits.reduce(
        (sum, unit) => sum + unit.messages.length,
        0,
      );

      let usedTokens = systemPromptTokens + pinnedTokens;
      let usedMessages = pinnedMessagesCount;
      const retainedFromEnd: TurnUnit[] = [];
      let splitIndex = candidateUnits.length;

      for (let index = candidateUnits.length - 1; index >= 0; index -= 1) {
        const unit = candidateUnits[index];
        if (unit === undefined) {
          continue;
        }

        const isNewestUnit = index === candidateUnits.length - 1;
        const fitsTokens = usedTokens + unit.tokens <= budget.maxTotalTokens;
        const fitsMessages =
          usedMessages + unit.messages.length <= budget.maxMessages;

        if ((fitsTokens && fitsMessages) || isNewestUnit) {
          retainedFromEnd.push(unit);
          usedTokens += unit.tokens;
          usedMessages += unit.messages.length;
          splitIndex = index;
        } else {
          break;
        }
      }

      const retainedUnits = retainedFromEnd.reverse();
      const droppedUnits = candidateUnits.slice(0, splitIndex);
      const droppedEntries = droppedUnits.flatMap((unit) => unit.entries);
      const retainedEntries = retainedUnits.flatMap((unit) => unit.entries);
      const pinnedEntries = pinnedUnits.flatMap((unit) => unit.entries);

      let middleMessage: ModelMessage | null = null;
      let compacted = false;
      let compactedEntryCount = 0;

      if (droppedEntries.length > 0 && compactor !== undefined) {
        const currentTotalTokens =
          systemPromptTokens +
          units.reduce((sum, unit) => sum + unit.tokens, 0);
        const compactionResult = await compactor({
          systemPrompt,
          pinnedEntries: pinnedEntries.map((entry) => structuredClone(entry)),
          droppedCandidates: droppedEntries.map((entry) =>
            structuredClone(entry),
          ),
          retainedEntries: retainedEntries.map((entry) =>
            structuredClone(entry),
          ),
          currentTokens: currentTotalTokens,
          targetTokens: budget.maxTotalTokens,
          estimateTokens,
        });

        if (
          compactionResult !== null &&
          compactionResult.summary.trim().length > 0
        ) {
          const redactedSummary = redactText(
            compactionResult.summary.trim(),
            secrets,
          );
          totalRedactedCount += redactedSummary.redactedCount;

          const remainingTokens = Math.max(
            64,
            budget.maxTotalTokens - usedTokens,
          );
          const fitted = fitNoticeMessage(
            "[Compacted earlier context]\n",
            redactedSummary.text,
            remainingTokens,
            budget.maxSingleMessageChars,
            estimateTokens,
            0.5,
          );

          if (fitted !== null) {
            middleMessage = fitted;
            compacted = true;
            compactedEntryCount =
              compactionResult.compactedEntryIds.length > 0
                ? compactionResult.compactedEntryIds.length
                : droppedEntries.length;
          }
        }
      }

      if (
        middleMessage === null &&
        droppedEntries.length > 0 &&
        usedMessages + 1 <= budget.maxMessages
      ) {
        const remainingTokens = budget.maxTotalTokens - usedTokens;
        middleMessage = buildDroppedFailureSummaryMessage(
          droppedEntries,
          remainingTokens,
          budget.maxSingleMessageChars,
          estimateTokens,
        );
      }

      const rawMessages: ModelMessage[] = [
        ...pinnedUnits.flatMap((unit) => unit.messages),
        ...(middleMessage === null ? [] : [middleMessage]),
        ...retainedUnits.flatMap((unit) => unit.messages),
      ];

      const messages: ModelMessage[] = rawMessages.map((message) => {
        const redacted = redactModelMessage(message, secrets);
        totalRedactedCount += redacted.redactedCount;
        return redacted.message;
      });

      const estimatedTokens =
        systemPromptTokens +
        messages.reduce(
          (sum, message) => sum + estimateMessageTokens(message, estimateTokens),
          0,
        );
      const utilizationRatio = roundRatio(
        estimatedTokens,
        budget.maxTotalTokens,
      );
      const includedUnits = [...pinnedUnits, ...retainedUnits];
      const includedEntryCount = includedUnits.reduce(
        (sum, unit) => sum + unit.entries.length,
        0,
      );
      const truncatedToolOutputs = includedUnits.flatMap(
        (unit) => unit.truncatedTools,
      );
      const droppedEntryIds = droppedEntries.map((entry) => entry.id);

      const diagnostics: ContextDiagnostics = {
        estimatedTokens,
        maxTotalTokens: budget.maxTotalTokens,
        utilizationRatio,
        budgetPressure:
          utilizationRatio >= budget.budgetPressureRatio ||
          droppedEntryIds.length > 0 ||
          compacted,
        canonicalEntryCount: canonicalEntries.length,
        includedEntryCount,
        droppedEntryCount: droppedEntryIds.length,
        droppedEntryIds,
        truncatedToolOutputs,
        compacted,
        compactedEntryCount,
        redactedCount: totalRedactedCount,
      };

      lastDiagnostics = diagnostics;

      return {
        systemPrompt,
        messages,
        diagnostics,
      };
    },
  };
}
