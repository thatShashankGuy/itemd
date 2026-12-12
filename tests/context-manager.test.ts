import { describe, expect, test } from "vitest";
import {
  DEFAULT_CONTEXT_BUDGET,
  createContextManager,
  estimateUtf8Tokens,
} from "../src/context/manager.ts";
import { REDACTION_TOKEN } from "../src/context/redaction.ts";
import type { ModelMessage } from "../src/model/types.ts";

describe("context manager", () => {
  test("preserves exact ordering with system instructions, skills, original task, and turns", async () => {
    const context = createContextManager({
      task: "Fix the failing parser test",
      interactionMode: "agent",
      skills: [
        {
          name: "ts-style",
          source: "workspace",
          instructions: "Keep types explicit.",
        },
      ],
    });

    context.appendAssistantTurn(1, {
      role: "assistant",
      content: null,
      toolCalls: [
        { id: "call-1", name: "read_file", arguments: '{"path":"src/parser.ts"}' },
      ],
    });
    context.appendToolObservation(
      1,
      { id: "call-1", name: "read_file" },
      { ok: true, output: { path: "src/parser.ts", content: "export const x = 1;" } },
    );

    const built = await context.build();

    expect(built.systemPrompt).toContain("## Active Skills");
    expect(built.systemPrompt).toContain("### Skill: ts-style (workspace)");
    expect(built.systemPrompt).toContain("Keep types explicit.");
    expect(built.messages).toEqual([
      { role: "user", content: "Fix the failing parser test" },
      {
        role: "assistant",
        content: null,
        toolCalls: [
          {
            id: "call-1",
            name: "read_file",
            arguments: '{"path":"src/parser.ts"}',
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "call-1",
        content: JSON.stringify({
          output: { path: "src/parser.ts", content: "export const x = 1;" },
        }),
      },
    ]);
    expect(built.diagnostics).toMatchObject({
      maxTotalTokens: DEFAULT_CONTEXT_BUDGET.maxTotalTokens,
      canonicalEntryCount: 3,
      includedEntryCount: 3,
      droppedEntryCount: 0,
      droppedEntryIds: [],
      truncatedToolOutputs: [],
      compacted: false,
      compactedEntryCount: 0,
    });
  });

  test("uses injectable token estimator and drops oldest atomic tool-call groups while keeping pinned task and recent tail", async () => {
    // 1 character = 1 token for exact deterministic budgeting assertions.
    const charEstimator = (text: string) => text.length;
    const context = createContextManager({
      task: "Original pinned task",
      baseInstructions: "SYS",
      estimateTokens: charEstimator,
      budget: {
        maxTotalTokens: 150,
        maxMessages: 20,
        budgetPressureRatio: 0.7,
      },
    });

    // Turn 1 (oldest tool group — should be dropped atomically)
    context.appendAssistantTurn(1, {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call-1", name: "list_files", arguments: "{}" }],
    });
    context.appendToolObservation(
      1,
      { id: "call-1", name: "list_files" },
      { ok: true, output: "old-file-a.ts old-file-b.ts old-file-c.ts" },
    );

    // Turn 2 (middle tool group — should also be dropped atomically)
    context.appendAssistantTurn(2, {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call-2", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    context.appendToolObservation(
      2,
      { id: "call-2", name: "read_file" },
      { ok: true, output: "middle-content-that-pushes-over-budget" },
    );

    // Turn 3 (newest tool group — must survive)
    context.appendAssistantTurn(3, {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call-3", name: "run_tests", arguments: "{}" }],
    });
    context.appendToolObservation(
      3,
      { id: "call-3", name: "run_tests" },
      { ok: true, output: "latest-test-result" },
    );

    const budgetReport = context.budget();
    expect(budgetReport.overBudget).toBe(true);
    expect(budgetReport.budgetPressure).toBe(true);

    const built = await context.build();

    // Pinned task + newest atomic tool group survive; no orphaned tool messages.
    expect(built.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);
    expect(built.messages[0]).toEqual({
      role: "user",
      content: "Original pinned task",
    });
    expect(built.messages[1]).toMatchObject({
      role: "assistant",
      toolCalls: [{ id: "call-3", name: "run_tests" }],
    });
    expect(built.messages[2]).toMatchObject({
      role: "tool",
      toolCallId: "call-3",
    });

    // Diagnostics report exact dropped entries (entries 2,3,4,5).
    expect(built.diagnostics.droppedEntryIds).toEqual([
      "entry-2",
      "entry-3",
      "entry-4",
      "entry-5",
    ]);
    expect(built.diagnostics.droppedEntryCount).toBe(4);
    expect(built.diagnostics.budgetPressure).toBe(true);

    // Canonical history remains completely intact despite model-view dropping.
    const snapshot = context.inspect();
    expect(snapshot.canonicalEntries).toHaveLength(7);
    expect(snapshot.canonicalMessages).toHaveLength(7);
  });

  test("retains failure summaries from dropped failed tool observations when space permits", async () => {
    const context = createContextManager({
      task: "Fix failing test",
      baseInstructions: "SYS",
      estimateTokens: (text) => text.length,
      budget: {
        maxTotalTokens: 420,
        maxMessages: 20,
      },
    });

    // Turn 1 fails with bulky details so dropping it saves budget while its concise summary fits
    context.appendAssistantTurn(1, {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call-fail", name: "run_tests", arguments: "{}" }],
    });
    context.appendToolObservation(
      1,
      { id: "call-fail", name: "run_tests" },
      {
        ok: false,
        error: {
          code: "COMMAND_FAILED",
          message: "Parser test failed on line 42",
          details: {
            stderr: "verbose stack line\n".repeat(15),
          },
        },
      },
    );

    // Turn 2 is bulky enough to push Turn 1 out of the window
    context.appendAssistantTurn(2, {
      role: "assistant",
      content: "Inspecting next step",
      toolCalls: [{ id: "call-ok", name: "read_file", arguments: '{"path":"x.ts"}' }],
    });
    context.appendToolObservation(
      2,
      { id: "call-ok", name: "read_file" },
      { ok: true, output: "z".repeat(120) },
    );

    const built = await context.build();

    expect(built.diagnostics.droppedEntryIds).toEqual(["entry-2", "entry-3"]);
    expect(built.messages[0]).toEqual({
      role: "user",
      content: "Fix failing test",
    });
    expect(built.messages[1]).toMatchObject({ role: "user" });
    expect(String(built.messages[1]?.content)).toContain(
      "[Earlier dropped failure summaries]",
    );
    expect(String(built.messages[1]?.content)).toContain(
      "COMMAND_FAILED: Parser test failed on line 42",
    );
  });

  test("supports ContextCompactor hook without mutating canonical history and falls back on null", async () => {
    const receivedDroppedIds: string[] = [];
    const context = createContextManager({
      task: "Refactor module",
      baseInstructions: "SYS",
      estimateTokens: (text) => text.length,
      secrets: ["secret-compaction-token"],
      budget: {
        maxTotalTokens: 160,
        maxMessages: 20,
      },
      compactor: async (request) => {
        receivedDroppedIds.push(
          ...request.droppedCandidates.map((entry) => entry.id),
        );
        return {
          summary:
            "Earlier turns checked README and saw secret-compaction-token.",
          compactedEntryIds: request.droppedCandidates.map((entry) => entry.id),
        };
      },
    });

    context.appendAssistantTurn(1, {
      role: "assistant",
      content: "First turn ".repeat(8),
    });
    context.appendAssistantTurn(2, {
      role: "assistant",
      content: "Second turn ".repeat(4),
    });

    const built = await context.build();

    expect(receivedDroppedIds).toEqual(["entry-2"]);
    expect(built.diagnostics.compacted).toBe(true);
    expect(built.diagnostics.compactedEntryCount).toBe(1);
    expect(built.messages[0]).toEqual({
      role: "user",
      content: "Refactor module",
    });
    expect(built.messages[1]).toEqual({
      role: "user",
      content: `[Compacted earlier context]\nEarlier turns checked README and saw ${REDACTION_TOKEN}.`,
    });
    expect(built.messages[2]).toEqual({
      role: "assistant",
      content: "Second turn ".repeat(4),
    });
    // Canonical history untouched
    expect(context.inspect().canonicalEntries).toHaveLength(3);

    // Returning null falls back cleanly without marking compacted
    const fallbackContext = createContextManager({
      task: "Refactor module",
      baseInstructions: "SYS",
      estimateTokens: (text) => text.length,
      budget: { maxTotalTokens: 120 },
      compactor: () => null,
    });
    fallbackContext.appendAssistantTurn(1, {
      role: "assistant",
      content: "First turn ".repeat(10),
    });
    fallbackContext.appendAssistantTurn(2, {
      role: "assistant",
      content: "Recent turn",
    });

    const fallbackBuilt = await fallbackContext.build();
    expect(fallbackBuilt.diagnostics.compacted).toBe(false);
    expect(fallbackBuilt.diagnostics.droppedEntryCount).toBe(1);
  });

  test("normalizes orphaned tool messages in restored session history and tracks truncated tool outputs", async () => {
    const restored: ModelMessage[] = [
      { role: "user", content: "Resume work" },
      {
        role: "tool",
        toolCallId: "orphan-call-9",
        content: "x".repeat(400),
      },
      { role: "assistant", content: "Continuing." },
    ];

    const context = createContextManager({
      task: "ignored",
      initialMessages: restored,
      budget: { maxToolOutputChars: 120 },
    });

    const built = await context.build();

    expect(built.messages[0]).toEqual({ role: "user", content: "Resume work" });
    expect(built.messages[1]?.role).toBe("user");
    expect(String(built.messages[1]?.content)).toContain(
      "[Malformed restored tool observation for call orphan-call-9]",
    );
    expect(built.messages[2]).toEqual({
      role: "assistant",
      content: "Continuing.",
    });
    expect(built.diagnostics.truncatedToolOutputs).toHaveLength(1);
    expect(built.diagnostics.truncatedToolOutputs[0]).toMatchObject({
      toolCallId: "orphan-call-9",
      originalChars: 400,
    });
  });

  test("redacts secrets across task, skills, tool outputs, and runtime events while keeping canonical vs model view separate", async () => {
    const context = createContextManager({
      task: "Inspect DEEPSEEK_API_KEY=leaked-env-val and custom-secret-key",
      skills: [
        {
          name: "auth-skill",
          instructions: "Never print custom-secret-key",
        },
      ],
      secrets: ["custom-secret-key"],
      budget: { maxToolOutputChars: 220 },
    });

    context.appendAssistantTurn(1, {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "c1", name: "shell", arguments: "{}" }],
    });
    const observation = context.appendToolObservation(
      1,
      { id: "c1", name: "shell" },
      {
        ok: true,
        output: {
          stdout: `custom-secret-key ${"log line ".repeat(60)} END_MARKER`,
        },
      },
    );
    context.appendRuntimeEvent({
      eventKind: "cancelled",
      content: "Stopped while using Bearer token-xyz-999",
      recoverable: true,
      step: 1,
    });

    // Canonical observation is redacted AND full length (not truncated).
    expect(observation.canonicalMessage.content).not.toContain(
      "custom-secret-key",
    );
    expect(observation.canonicalMessage.content).toContain(REDACTION_TOKEN);
    expect(observation.entry.truncated).toBe(true);
    expect(observation.entry.modelContent.length).toBeLessThan(
      observation.entry.canonicalContent.length,
    );

    const built = await context.build();
    const serialized = JSON.stringify(built);

    expect(serialized).not.toContain("custom-secret-key");
    expect(serialized).not.toContain("leaked-env-val");
    expect(serialized).not.toContain("token-xyz-999");
    expect(built.diagnostics.redactedCount).toBeGreaterThanOrEqual(5);
    expect(built.diagnostics.truncatedToolOutputs).toHaveLength(1);
    expect(
      built.messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("[Harness runtime event (cancelled)]"),
      ),
    ).toBe(true);
  });

  test("estimates UTF-8 tokens conservatively for ASCII and multi-byte text", () => {
    expect(estimateUtf8Tokens("")).toBe(0);
    expect(estimateUtf8Tokens("abcd")).toBe(1);
    expect(estimateUtf8Tokens("abcde")).toBe(2);
    // Multi-byte UTF-8 characters (4 bytes each) count by byte length
    expect(estimateUtf8Tokens("😀😀")).toBe(2);
  });
});
