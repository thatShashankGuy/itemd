import type { ToolResult } from "../tools/contracts.ts";
import type { ModelMessage, ToolAction } from "./types.ts";

export function createModelHistory(task: string): ModelMessage[] {
  return [{ role: "user", content: task }];
}

export function createToolResultMessage(
  action: ToolAction,
  result: ToolResult,
): ModelMessage {
  const response = result.ok
    ? { output: result.output }
    : { error: result.error };

  return {
    role: "tool",
    toolCallId: action.id,
    content: JSON.stringify(response),
  };
}

export type ContinuationReason = "empty_response" | "max_tokens";

export function createContinueMessage(
  reason: ContinuationReason = "empty_response",
): ModelMessage {
  return {
    role: "user",
    content:
      reason === "max_tokens"
        ? "Your previous response was cut off by the token limit. Continue from where you stopped and finish your response concisely."
        : "Your previous response was empty. Provide your final answer or request the next required tool.",
  };
}
