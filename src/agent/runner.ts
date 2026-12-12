import type { AgentRunResult } from "./types.ts";
import type {
  AgentRuntimeEventHandler,
} from "./events.ts";
import type {
  ContextBudget,
  ContextCompactor,
  ContextDiagnostics,
  ContextSkillEntry,
  TokenEstimator,
} from "../context/contracts.ts";
import { createContextManager } from "../context/manager.ts";
import { redactText, redactValue } from "../context/redaction.ts";
import type { SkillSource } from "../skills/contracts.ts";
import {
  createSkillService,
  type SkillService,
} from "../skills/service.ts";
import type { ModelAdapter } from "../model/adapter.ts";
import type {
  ModelCallResult,
  ModelCallOptions,
  ModelMessage,
} from "../model/types.ts";
import { selectInteractionMode } from "./interaction-policy.ts";
import { createContinueMessage } from "../model/history.ts";
import {
  executeTool,
  type ToolExecutionOptions,
} from "../tools/dispatcher.ts";
import {
  createTraceWriter,
  type TraceWriter,
  writeTraceEvent,
} from "../telemetry/trace.ts";
import { getErrorMessage } from "../shared/runtime.ts";

const MAX_AGENT_STEPS = 100;
const DONE_PREFIX = "DONE:";
const MAX_CONTINUATION_RETRIES = 2;

export type { AgentRunResult } from "./types.ts";

export type AgentContextOptions = {
  budget?: Partial<ContextBudget>;
  skills?: readonly ContextSkillEntry[];
  additionalInstructions?: readonly string[];
  estimateTokens?: TokenEstimator;
  compactor?: ContextCompactor;
  secrets?: readonly string[];
  onDiagnostics?: (
    step: number,
    diagnostics: ContextDiagnostics,
  ) => void | Promise<void>;
};

export type AgentRunOptions = {
  initialMessages?: readonly ModelMessage[];
  maxSteps?: number;
  debug?: boolean;
  skills?: readonly string[];
  skillService?: SkillService;
  context?: AgentContextOptions;
  onMessage?: (message: ModelMessage) => void | Promise<void>;
  onRuntimeEvent?: AgentRuntimeEventHandler;
  signal?: AbortSignal;
  tools?: ToolExecutionOptions;
  onEvent?: (event: AgentRunEvent) => void | Promise<void>;
};

export type AgentRunEvent = {
  type: "reasoning";
  step: number;
  text: string;
};

function extractFinalAnswer(text: string): string | undefined {
  const trimmed = text.trim();

  if (trimmed.length === 0) {
    return undefined;
  }

  if (trimmed.startsWith(DONE_PREFIX)) {
    const answer = trimmed.slice(DONE_PREFIX.length).trim();
    return answer.length > 0 ? answer : undefined;
  }

  return trimmed;
}

async function finishAgentRun(
  trace: TraceWriter,
  result: AgentRunResult,
  onRuntimeEvent?: AgentRuntimeEventHandler,
): Promise<AgentRunResult> {
  await writeTraceEvent(trace, {
    type: "run_end",
    timestamp: new Date().toISOString(),
    result,
  });

  if (onRuntimeEvent !== undefined) {
    if (result.ok) {
      await onRuntimeEvent({
        runId: trace.id,
        timestamp: new Date().toISOString(),
        type: "run_completed",
        result,
      });
    } else {
      await onRuntimeEvent({
        runId: trace.id,
        timestamp: new Date().toISOString(),
        type: "run_failed",
        result,
      });
    }
  }

  return result;
}

function finishCancelledRun(
  trace: TraceWriter,
  steps: number,
  onRuntimeEvent?: AgentRuntimeEventHandler,
): Promise<AgentRunResult> {
  return finishAgentRun(trace, {
    ok: false,
    status: "cancelled",
    steps,
    error: {
      code: "RUN_CANCELLED",
      message: "Task stopped by user",
    },
    traceId: trace.id,
    tracePath: trace.relativePath,
  }, onRuntimeEvent);
}

async function emitRuntimeEvent(
  onRuntimeEvent: AgentRuntimeEventHandler | undefined,
  event: Parameters<AgentRuntimeEventHandler>[0],
): Promise<void> {
  if (onRuntimeEvent !== undefined) {
    await onRuntimeEvent(event);
  }
}

async function emitToolActivity(
  trace: TraceWriter,
  onRuntimeEvent: AgentRuntimeEventHandler | undefined,
  step: number,
  activity: {
    phase: "waiting_for_approval" | "executing_tool";
    message: string;
  },
): Promise<void> {
  const timestamp = new Date().toISOString();

  await writeTraceEvent(trace, {
    type: "activity",
    timestamp,
    step,
    phase: activity.phase,
    message: activity.message,
  });
  await emitRuntimeEvent(onRuntimeEvent, {
    runId: trace.id,
    timestamp,
    type: "activity",
    phase: activity.phase,
    message: activity.message,
    step,
  });
}

async function callModel(
  adapter: ModelAdapter,
  messages: readonly ModelMessage[],
  signal: AbortSignal | undefined,
  modelOptions: ModelCallOptions,
  step: number,
  runId: string,
  secrets: readonly string[],
  onRuntimeEvent: AgentRuntimeEventHandler | undefined,
  onEvent: ((event: AgentRunEvent) => void | Promise<void>) | undefined,
): Promise<{ result: ModelCallResult; streamedReasoning: boolean }> {
  if (adapter.stream === undefined) {
    return {
      result: await adapter.call(messages, signal, modelOptions),
      streamedReasoning: false,
    };
  }

  let result: ModelCallResult | undefined;
  let streamedReasoning = false;

  try {
    for await (const event of adapter.stream(messages, signal, modelOptions)) {
      if (event.type === "text_delta") {
        await emitRuntimeEvent(onRuntimeEvent, {
          runId,
          timestamp: new Date().toISOString(),
          type: "model_delta",
          step,
          text: redactText(event.text, secrets).text,
        });
      } else if (event.type === "reasoning_delta") {
        streamedReasoning = true;
        const safeReasoning = redactText(event.text, secrets).text;
        await emitRuntimeEvent(onRuntimeEvent, {
          runId,
          timestamp: new Date().toISOString(),
          type: "activity",
          phase: "thinking",
          message: safeReasoning,
          step,
        });
        if (onEvent !== undefined) {
          await onEvent({ type: "reasoning", step, text: safeReasoning });
        }
      } else if (event.type === "completed") {
        result = event.result;
      } else {
        result = { ok: false, error: event.error };
        break;
      }
    }
  } catch (error: unknown) {
    result = {
      ok: false,
      error: {
        code: "MODEL_REQUEST_FAILED",
        message: redactText(getErrorMessage(error), secrets).text,
      },
    };
  }

  return {
    result: result ?? {
      ok: false,
      error: {
        code: "INVALID_MODEL_RESPONSE",
        message: "Model stream ended without a completed result",
      },
    },
    streamedReasoning,
  };
}

export async function runAgent(
  task: string,
  adapter: ModelAdapter,
  workspaceRoot: string,
  options: number | AgentRunOptions = {},
): Promise<AgentRunResult> {
  const maxSteps =
    typeof options === "number"
      ? options
      : options.maxSteps ?? MAX_AGENT_STEPS;
  const signal = typeof options === "number" ? undefined : options.signal;
  const toolOptions =
    typeof options === "number" ? {} : options.tools;
  const onEvent = typeof options === "number" ? undefined : options.onEvent;
  const onMessage =
    typeof options === "number" ? undefined : options.onMessage;
  const onRuntimeEvent =
    typeof options === "number" ? undefined : options.onRuntimeEvent;
  const debug = typeof options === "number" ? false : options.debug === true;
  const contextOptions =
    typeof options === "number" ? undefined : options.context;
  const requestedSkillNames =
    typeof options === "number" ? [] : options.skills ?? [];
  const providedSkillService =
    typeof options === "number" ? undefined : options.skillService;
  const secrets = contextOptions?.secrets ?? [];
  const interactionMode = selectInteractionMode(task);
  const estimateTokens =
    contextOptions?.estimateTokens ?? adapter.estimateTokens;
  const trace = await createTraceWriter(workspaceRoot);

  const mergedSkills: ContextSkillEntry[] = [];
  const seenSkillNames = new Set<string>();

  if (requestedSkillNames.length > 0) {
    const skillService =
      providedSkillService ?? createSkillService({ workspaceRoot });
    const loadedSkills = await skillService.load(requestedSkillNames);

    if (!loadedSkills.ok) {
      const safeTask = redactText(task, secrets).text;
      await writeTraceEvent(trace, {
        type: "run_start",
        timestamp: new Date().toISOString(),
        task: safeTask,
        ...adapter.metadata,
        mode: interactionMode,
        ...(debug ? { debug: true } : {}),
        maxSteps,
      });
      await emitRuntimeEvent(onRuntimeEvent, {
        runId: trace.id,
        timestamp: new Date().toISOString(),
        type: "run_started",
        task: safeTask,
        metadata: adapter.metadata,
        maxSteps,
      });

      return finishAgentRun(
        trace,
        {
          ok: false,
          status: "failed",
          steps: 0,
          error: {
            code: "SKILL_LOAD_FAILED",
            message: redactText(loadedSkills.error.message, secrets).text,
            details: redactValue(loadedSkills.diagnostics, secrets).value,
          },
          traceId: trace.id,
          tracePath: trace.relativePath,
        },
        onRuntimeEvent,
      );
    }

    for (const entry of skillService.toContextEntries(loadedSkills.skills)) {
      seenSkillNames.add(entry.name);
      mergedSkills.push(entry);
    }
  }

  for (const entry of contextOptions?.skills ?? []) {
    if (!seenSkillNames.has(entry.name)) {
      seenSkillNames.add(entry.name);
      mergedSkills.push(entry);
    }
  }

  const context = createContextManager({
    task,
    interactionMode,
    ...(typeof options === "number" || options.initialMessages === undefined
      ? {}
      : { initialMessages: options.initialMessages }),
    ...(contextOptions?.budget === undefined
      ? {}
      : { budget: contextOptions.budget }),
    ...(mergedSkills.length === 0 ? {} : { skills: mergedSkills }),
    ...(contextOptions?.additionalInstructions === undefined
      ? {}
      : { additionalInstructions: contextOptions.additionalInstructions }),
    ...(estimateTokens === undefined ? {} : { estimateTokens }),
    ...(contextOptions?.compactor === undefined
      ? {}
      : { compactor: contextOptions.compactor }),
    ...(secrets.length === 0 ? {} : { secrets }),
  });
  const snapshot = context.inspect();
  const safeTask = snapshot.task;
  const traceSkills: Array<{ name: string; source: SkillSource }> =
    snapshot.skills.map((skill) => ({
      name: skill.name,
      source: skill.source ?? "workspace",
    }));

  await writeTraceEvent(trace, {
    type: "run_start",
    timestamp: new Date().toISOString(),
    task: safeTask,
    ...adapter.metadata,
    mode: interactionMode,
    ...(traceSkills.length === 0 ? {} : { skills: traceSkills }),
    ...(debug ? { debug: true } : {}),
    maxSteps,
  });

  await emitRuntimeEvent(onRuntimeEvent, {
    runId: trace.id,
    timestamp: new Date().toISOString(),
    type: "run_started",
    task: safeTask,
    metadata: adapter.metadata,
    maxSteps,
  });

  if (signal?.aborted) {
    context.appendRuntimeEvent({
      eventKind: "cancelled",
      content: "Task stopped by user",
      recoverable: true,
      step: 0,
    });
    return finishCancelledRun(trace, 0, onRuntimeEvent);
  }

  let consecutiveContinuations = 0;

  for (let step = 1; step <= maxSteps; step += 1) {
    if (signal?.aborted) {
      context.appendRuntimeEvent({
        eventKind: "cancelled",
        content: "Task stopped by user",
        recoverable: true,
        step: step - 1,
      });
      return finishCancelledRun(trace, step - 1, onRuntimeEvent);
    }

    const builtContext = await context.build();
    await contextOptions?.onDiagnostics?.(step, builtContext.diagnostics);

    const modelStartedAt = Date.now();
    const modelInput = structuredClone(builtContext.messages);
    const modelCall = await callModel(
      adapter,
      builtContext.messages,
      signal,
      {
        interactionMode,
        systemPrompt: builtContext.systemPrompt,
        ...(debug ? { debug: true } : {}),
      },
      step,
      trace.id,
      secrets,
      onRuntimeEvent,
      onEvent,
    );
    const modelResult = redactValue(modelCall.result, secrets).value;

    await writeTraceEvent(trace, {
      type: "model_call",
      timestamp: new Date().toISOString(),
      step,
      durationMs: Date.now() - modelStartedAt,
      messages: modelInput,
      context: builtContext.diagnostics,
      result: modelResult,
    });

    if (signal?.aborted) {
      context.appendRuntimeEvent({
        eventKind: "cancelled",
        content: "Task stopped by user",
        recoverable: true,
        step,
      });
      return finishCancelledRun(trace, step, onRuntimeEvent);
    }

    if (!modelResult.ok) {
      context.appendRuntimeEvent({
        eventKind: "model_error",
        content: `${modelResult.error.code}: ${modelResult.error.message}`,
        recoverable: true,
        step,
      });
      return finishAgentRun(trace, {
        ok: false,
        status: "failed",
        steps: step,
        error: modelResult.error,
        traceId: trace.id,
        tracePath: trace.relativePath,
      }, onRuntimeEvent);
    }

    const recordedAssistant = context.appendAssistantTurn(
      step,
      modelResult.message,
    );

    if (
      onEvent !== undefined &&
      !modelCall.streamedReasoning &&
      typeof recordedAssistant.reasoning === "string" &&
      recordedAssistant.reasoning.length > 0
    ) {
      await onEvent({
        type: "reasoning",
        step,
        text: recordedAssistant.reasoning,
      });
    }

    if (onMessage !== undefined) {
      await onMessage(recordedAssistant);
    }

    if (modelResult.action.type === "final") {
      const answer = extractFinalAnswer(modelResult.action.text);
      const truncated = modelResult.action.stopReason === "max_tokens";

      if (answer !== undefined && !truncated) {
        return finishAgentRun(trace, {
          ok: true,
          status: "done",
          answer,
          steps: step,
          traceId: trace.id,
          tracePath: trace.relativePath,
        }, onRuntimeEvent);
      }

      if (truncated && answer !== undefined && consecutiveContinuations >= MAX_CONTINUATION_RETRIES) {
        return finishAgentRun(trace, {
          ok: true,
          status: "done",
          answer,
          steps: step,
          traceId: trace.id,
          tracePath: trace.relativePath,
        }, onRuntimeEvent);
      }

      if (consecutiveContinuations >= MAX_CONTINUATION_RETRIES) {
        context.appendRuntimeEvent({
          eventKind: "model_error",
          content: "INVALID_MODEL_RESPONSE: Model repeatedly returned an empty final response",
          recoverable: false,
          step,
        });
        return finishAgentRun(trace, {
          ok: false,
          status: "failed",
          steps: step,
          error: {
            code: "INVALID_MODEL_RESPONSE",
            message: "Model repeatedly returned an empty final response",
          },
          traceId: trace.id,
          tracePath: trace.relativePath,
        }, onRuntimeEvent);
      }

      consecutiveContinuations += 1;
      const reason = truncated ? "max_tokens" : "empty_response";
      const continueMessage = createContinueMessage(reason);
      const recordedContinuation = context.appendRuntimeEvent({
        eventKind: "continuation",
        reason,
        content: continueMessage.content ?? "",
        recoverable: true,
        step,
        message: continueMessage,
      });
      const emittedContinuation =
        recordedContinuation.message ?? continueMessage;
      await writeTraceEvent(trace, {
        type: "harness_message",
        timestamp: new Date().toISOString(),
        step,
        reason,
        message: emittedContinuation,
      });
      if (onMessage !== undefined) {
        await onMessage(emittedContinuation);
      }
      continue;
    }

    consecutiveContinuations = 0;

    if (interactionMode === "direct") {
      context.appendRuntimeEvent({
        eventKind: "policy_violation",
        content: "Direct informational mode does not permit tool calls",
        recoverable: false,
        step,
      });
      return finishAgentRun(trace, {
        ok: false,
        status: "failed",
        steps: step,
        error: {
          code: "INTERACTION_POLICY_VIOLATION",
          message: "Direct informational mode does not permit tool calls",
        },
        traceId: trace.id,
        tracePath: trace.relativePath,
      }, onRuntimeEvent);
    }

    for (const action of modelResult.action.calls) {
      if (signal?.aborted) {
        context.appendRuntimeEvent({
          eventKind: "cancelled",
          content: "Task stopped by user",
          recoverable: true,
          step,
        });
        return finishCancelledRun(trace, step, onRuntimeEvent);
      }

      const toolStartedAt = Date.now();
      await emitRuntimeEvent(onRuntimeEvent, {
        runId: trace.id,
        timestamp: new Date().toISOString(),
        type: "tool_started",
        step,
        toolCallId: action.id,
        toolName: action.name,
      });
      const executionOptions: ToolExecutionOptions = {
        ...toolOptions,
        onActivity: async (activity) => {
          await emitToolActivity(trace, onRuntimeEvent, step, {
            phase: activity.phase,
            message: redactText(activity.message, secrets).text,
          });
          await toolOptions?.onActivity?.(activity);
        },
      };
      const rawToolResult = await executeTool(
        action.call,
        workspaceRoot,
        signal,
        executionOptions,
      );
      const redactedRequest = redactValue(action.call, secrets).value;
      const redactedToolResult = redactValue(rawToolResult, secrets).value;

      await writeTraceEvent(trace, {
        type: "tool_call",
        timestamp: new Date().toISOString(),
        step,
        durationMs: Date.now() - toolStartedAt,
        request: redactedRequest,
        result: redactedToolResult,
      });

      await emitRuntimeEvent(onRuntimeEvent, {
        runId: trace.id,
        timestamp: new Date().toISOString(),
        type: "tool_finished",
        step,
        toolCallId: action.id,
        toolName: action.name,
        durationMs: Date.now() - toolStartedAt,
        result: redactedToolResult,
      });

      if (signal?.aborted) {
        context.appendRuntimeEvent({
          eventKind: "cancelled",
          content: "Task stopped by user",
          recoverable: true,
          step,
        });
        return finishCancelledRun(trace, step, onRuntimeEvent);
      }

      const observation = context.appendToolObservation(
        step,
        action,
        redactedToolResult,
      );
      if (onMessage !== undefined) {
        await onMessage(observation.canonicalMessage);
      }
    }
  }

  context.appendRuntimeEvent({
    eventKind: "max_steps",
    content: `Agent reached the ${maxSteps}-step limit`,
    recoverable: true,
    step: maxSteps,
  });

  return finishAgentRun(trace, {
    ok: false,
    status: "max_steps",
    steps: maxSteps,
    error: {
      code: "MAX_STEPS_REACHED",
      message: `Agent reached the ${maxSteps}-step limit`,
    },
    traceId: trace.id,
    tracePath: trace.relativePath,
  }, onRuntimeEvent);
}
