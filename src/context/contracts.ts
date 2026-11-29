import type { InteractionMode, ModelMessage } from "../model/types.ts";

export type ContextSkillEntry = {
  readonly name: string;
  readonly description?: string;
  readonly instructions: string;
  readonly source?: "workspace" | "global";
};

export type ContextRuntimeEventKind =
  | "continuation"
  | "malformed_observation"
  | "model_error"
  | "cancelled"
  | "max_steps"
  | "policy_violation";

export type ContextEntry =
  | {
      readonly id: string;
      readonly kind: "task";
      readonly content: string;
      readonly createdAt: string;
      readonly pinned: true;
    }
  | {
      readonly id: string;
      readonly kind: "session_message";
      readonly message: ModelMessage;
      readonly createdAt: string;
      readonly pinned: boolean;
    }
  | {
      readonly id: string;
      readonly kind: "assistant_turn";
      readonly message: Extract<ModelMessage, { role: "assistant" }>;
      readonly step: number;
      readonly createdAt: string;
    }
  | {
      readonly id: string;
      readonly kind: "tool_observation";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly ok: boolean;
      readonly errorCode?: string;
      readonly failureSummary?: string;
      readonly canonicalContent: string;
      readonly modelContent: string;
      readonly originalChars: number;
      readonly keptChars: number;
      readonly truncated: boolean;
      readonly omittedChars: number;
      readonly malformed: boolean;
      readonly step: number;
      readonly createdAt: string;
    }
  | {
      readonly id: string;
      readonly kind: "runtime_event";
      readonly eventKind: ContextRuntimeEventKind;
      readonly reason?: string;
      readonly content: string;
      readonly recoverable: boolean;
      readonly step?: number;
      readonly message?: ModelMessage;
      readonly createdAt: string;
    }
  | {
      readonly id: string;
      readonly kind: "compaction_summary";
      readonly content: string;
      readonly compactedEntryIds: readonly string[];
      readonly createdAt: string;
    };

export type TokenEstimator = (text: string) => number;

export type ContextBudget = {
  readonly maxTotalTokens: number;
  readonly maxMessages: number;
  readonly maxToolOutputChars: number;
  readonly maxSingleMessageChars: number;
  readonly budgetPressureRatio: number;
};

export type ContextCompactionRequest = {
  readonly systemPrompt: string;
  readonly pinnedEntries: readonly ContextEntry[];
  readonly droppedCandidates: readonly ContextEntry[];
  readonly retainedEntries: readonly ContextEntry[];
  readonly currentTokens: number;
  readonly targetTokens: number;
  readonly estimateTokens: TokenEstimator;
};

export type ContextCompactionResult = {
  readonly summary: string;
  readonly compactedEntryIds: readonly string[];
};

export type ContextCompactor = (
  request: ContextCompactionRequest,
) => ContextCompactionResult | null | Promise<ContextCompactionResult | null>;

export type TruncatedToolDiagnostic = {
  readonly entryId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly originalChars: number;
  readonly keptChars: number;
  readonly omittedChars: number;
};

export type ContextDiagnostics = {
  readonly estimatedTokens: number;
  readonly maxTotalTokens: number;
  readonly utilizationRatio: number;
  readonly budgetPressure: boolean;
  readonly canonicalEntryCount: number;
  readonly includedEntryCount: number;
  readonly droppedEntryCount: number;
  readonly droppedEntryIds: readonly string[];
  readonly truncatedToolOutputs: readonly TruncatedToolDiagnostic[];
  readonly compacted: boolean;
  readonly compactedEntryCount: number;
  readonly redactedCount: number;
};

export type BuiltModelContext = {
  readonly systemPrompt: string;
  readonly messages: ModelMessage[];
  readonly diagnostics: ContextDiagnostics;
};

export type ContextBudgetReport = {
  readonly estimatedTokens: number;
  readonly maxTotalTokens: number;
  readonly utilizationRatio: number;
  readonly budgetPressure: boolean;
  readonly canonicalEntryCount: number;
  readonly messageCount: number;
  readonly maxMessages: number;
  readonly overBudget: boolean;
};

export type ContextSnapshot = {
  readonly task: string;
  readonly interactionMode: InteractionMode;
  readonly systemPrompt: string;
  readonly skills: readonly ContextSkillEntry[];
  readonly canonicalEntries: readonly ContextEntry[];
  readonly canonicalMessages: readonly ModelMessage[];
  readonly lastDiagnostics: ContextDiagnostics | null;
};
