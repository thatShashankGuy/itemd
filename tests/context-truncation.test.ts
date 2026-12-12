import { describe, expect, test } from "vitest";
import {
  DEFAULT_AGENT_SYSTEM_PROMPT,
  DEFAULT_DIRECT_SYSTEM_PROMPT,
  buildSystemPrompt,
} from "../src/context/instructions.ts";
import {
  formatToolObservation,
  truncateTextWithTail,
} from "../src/context/truncation.ts";
import type { ToolResult } from "../src/tools/contracts.ts";

describe("provider-neutral system instructions", () => {
  test("selects agent or direct default instructions cleanly", () => {
    expect(buildSystemPrompt({ interactionMode: "agent" })).toBe(
      DEFAULT_AGENT_SYSTEM_PROMPT,
    );
    expect(buildSystemPrompt({ interactionMode: "direct" })).toBe(
      DEFAULT_DIRECT_SYSTEM_PROMPT,
    );
  });

  test("formats additional instructions and skills separately from user task text", () => {
    const prompt = buildSystemPrompt({
      interactionMode: "agent",
      baseInstructions: "Base rules.",
      additionalInstructions: ["Prefer minimal edits."],
      skills: [
        {
          name: "vitest-runner",
          source: "workspace",
          description: "How to run tests locally.",
          instructions: "Always run npm test before finishing.",
        },
        {
          name: "style-guide",
          source: "global",
          instructions: "Use strict TypeScript.",
        },
      ],
    });

    expect(prompt).toBe(
      [
        "Base rules.",
        "## Additional Instructions\nPrefer minimal edits.",
        [
          "## Active Skills",
          "### Skill: vitest-runner (workspace)",
          "How to run tests locally.",
          "Always run npm test before finishing.",
          "",
          "### Skill: style-guide (global)",
          "Use strict TypeScript.",
        ].join("\n"),
      ].join("\n\n"),
    );
  });
});

describe("deterministic text truncation", () => {
  test("returns text unchanged when within budget", () => {
    const result = truncateTextWithTail("hello world", 50);

    expect(result).toEqual({
      text: "hello world",
      originalChars: 11,
      keptChars: 11,
      omittedChars: 0,
      truncated: false,
    });
  });

  test("preserves head and tail according to ratio with exact omitted count", () => {
    const input = `HEAD_START_${"a".repeat(200)}_TAIL_ASSERTION_FAILED`;
    const result = truncateTextWithTail(input, 90, 0.25);

    expect(result.truncated).toBe(true);
    expect(result.originalChars).toBe(input.length);
    expect(result.text.length).toBeLessThanOrEqual(90);
    expect(result.text).toContain("HEAD_START_");
    expect(result.text).toContain("_TAIL_ASSERTION_FAILED");
    expect(result.text).toContain(`[... truncated ${result.omittedChars} chars ...]`);
    expect(result.keptChars + result.omittedChars).toBe(input.length);
  });

  test("handles tiny maxChars budgets safely", () => {
    const result = truncateTextWithTail("abcdefghij", 4);

    expect(result).toEqual({
      text: "abcd",
      originalChars: 10,
      keptChars: 4,
      omittedChars: 6,
      truncated: true,
    });
  });
});

describe("tool observation formatting and truncation", () => {
  test("keeps small observations identical between canonical and model views", () => {
    const result: ToolResult = {
      ok: true,
      output: { path: "README.md", content: "hello" },
    };
    const formatted = formatToolObservation(result, 1_000);

    expect(formatted.truncated).toBe(false);
    expect(formatted.malformed).toBe(false);
    expect(formatted.omittedChars).toBe(0);
    expect(formatted.modelContent).toBe(formatted.canonicalContent);
    expect(formatted.failureSummary).toBeUndefined();
  });

  test("truncates oversized command output while preserving exitCode, failureSummary, and stderr tail", () => {
    const noisyStdout = `start-log\n${"ok line\n".repeat(400)}FINAL_STDOUT_MARKER`;
    const noisyStderr = `warn-header\n${"trace frame\n".repeat(400)}AssertionError: expected 2 to be 3`;
    const result: ToolResult = {
      ok: true,
      output: {
        ok: false,
        exitCode: 1,
        timedOut: false,
        stdout: noisyStdout,
        stderr: noisyStderr,
      },
    };

    const formatted = formatToolObservation(result, 1_400);

    expect(formatted.truncated).toBe(true);
    expect(formatted.malformed).toBe(false);
    expect(formatted.canonicalContent).toBe(JSON.stringify({ output: result.output }));
    expect(formatted.modelContent.length).toBeLessThanOrEqual(1_400);
    expect(formatted.omittedChars).toBeGreaterThan(0);
    expect(formatted.failureSummary).toContain("exitCode=1");
    expect(formatted.failureSummary).toContain("AssertionError: expected 2 to be 3");

    const parsed = JSON.parse(formatted.modelContent) as Record<string, unknown>;
    expect(parsed.output).toMatchObject({
      ok: false,
      exitCode: 1,
      timedOut: false,
    });
    expect(String((parsed.output as Record<string, unknown>).stderr)).toContain(
      "AssertionError: expected 2 to be 3",
    );
    expect(parsed.contextTruncation).toMatchObject({
      truncated: true,
      originalChars: formatted.originalChars,
    });
  });

  test("truncates oversized file read output while keeping line metadata and head+tail", () => {
    const content = `FIRST_LINE_SIGNATURE\n${"middle body line\n".repeat(300)}LAST_LINE_EXPORT`;
    const result: ToolResult = {
      ok: true,
      output: {
        path: "src/app.ts",
        startLine: 1,
        endLine: 302,
        totalLines: 302,
        truncated: false,
        content,
      },
    };

    const formatted = formatToolObservation(result, 1_200);
    const parsed = JSON.parse(formatted.modelContent) as {
      output: Record<string, unknown>;
      contextTruncation: Record<string, unknown>;
    };

    expect(formatted.truncated).toBe(true);
    expect(formatted.modelContent.length).toBeLessThanOrEqual(1_200);
    expect(parsed.output).toMatchObject({
      path: "src/app.ts",
      startLine: 1,
      endLine: 302,
      totalLines: 302,
    });
    expect(String(parsed.output.content)).toContain("FIRST_LINE_SIGNATURE");
    expect(String(parsed.output.content)).toContain("LAST_LINE_EXPORT");
    expect(parsed.contextTruncation.truncated).toBe(true);
  });

  test("preserves error code and message when truncating bulky tool errors", () => {
    const result: ToolResult = {
      ok: false,
      error: {
        code: "COMMAND_FAILED",
        message: "Test runner exited with status 1",
        details: {
          exitCode: 1,
          stderr: `${"stack frame\n".repeat(400)}ROOT_CAUSE_BOOM`,
        },
      },
    };

    const formatted = formatToolObservation(result, 1_000);
    const parsed = JSON.parse(formatted.modelContent) as {
      error: { code: string; message: string; details: Record<string, unknown> };
      contextTruncation: Record<string, unknown>;
    };

    expect(formatted.truncated).toBe(true);
    expect(formatted.modelContent.length).toBeLessThanOrEqual(1_000);
    expect(parsed.error.code).toBe("COMMAND_FAILED");
    expect(parsed.error.message).toBe("Test runner exited with status 1");
    expect(String(parsed.error.details.stderr)).toContain("ROOT_CAUSE_BOOM");
    expect(formatted.failureSummary).toContain("COMMAND_FAILED");
    expect(formatted.failureSummary).toContain("ROOT_CAUSE_BOOM");
  });

  test("handles unserializable tool outputs safely as malformed observations", () => {
    const circular: Record<string, unknown> = { name: "bad-output" };
    circular.self = circular;

    const formatted = formatToolObservation(
      { ok: true, output: circular },
      1_000,
    );

    expect(formatted.malformed).toBe(true);
    expect(formatted.failureSummary).toContain("MALFORMED_TOOL_OBSERVATION");
    expect(JSON.parse(formatted.modelContent)).toMatchObject({
      error: {
        code: "MALFORMED_TOOL_OBSERVATION",
      },
    });
  });
});
