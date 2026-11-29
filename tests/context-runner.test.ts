import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runAgent } from "../src/agent/runner.ts";
import type { ContextDiagnostics } from "../src/context/contracts.ts";
import { REDACTION_TOKEN } from "../src/context/redaction.ts";
import type { ModelAdapter } from "../src/model/adapter.ts";
import { createDeepSeekAdapter } from "../src/model/adapters/deepseek.ts";
import type { ModelCallOptions, ModelMessage } from "../src/model/types.ts";
import { formatReplayEvent } from "../src/telemetry/trace.ts";

const temporaryDirectories: string[] = [];

async function createWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "itemd-context-runner-test-"));
  temporaryDirectories.push(directory);
  return realpath(directory);
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("runner context-layer integration", () => {
  test("passes provider-neutral systemPrompt with skills and bounds oversized tool output while preserving canonical onMessage", async () => {
    const workspace = await createWorkspace();
    const bigFile = `HEADER_MARKER\n${"line body text\n".repeat(250)}FOOTER_MARKER`;
    await writeFile(join(workspace, "large.txt"), bigFile, "utf8");

    const seenOptions: Array<ModelCallOptions | undefined> = [];
    const seenHistories: ModelMessage[][] = [];
    const diagnosticsLog: Array<{ step: number; diagnostics: ContextDiagnostics }> =
      [];
    const persistedMessages: ModelMessage[] = [];
    let callCount = 0;

    const adapter: ModelAdapter = {
      metadata: {
        provider: "deepseek",
        model: "deepseek-flash",
        effort: "high",
      },
      async call(history, _signal, options) {
        callCount += 1;
        seenOptions.push(options);
        seenHistories.push(history.map((m) => structuredClone(m)));

        if (callCount === 1) {
          return {
            ok: true,
            message: {
              role: "assistant",
              content: null,
              toolCalls: [
                {
                  id: "read-1",
                  name: "read_file",
                  arguments: JSON.stringify({ path: "large.txt" }),
                },
              ],
            },
            action: {
              type: "tool_calls",
              calls: [
                {
                  id: "read-1",
                  name: "read_file",
                  args: { path: "large.txt" },
                  call: { type: "read_file", path: "large.txt" },
                },
              ],
            },
          };
        }

        return {
          ok: true,
          message: { role: "assistant", content: "DONE: inspected large.txt" },
          action: { type: "final", text: "DONE: inspected large.txt" },
        };
      },
    };

    const result = await runAgent("Inspect large.txt", adapter, workspace, {
      context: {
        budget: { maxToolOutputChars: 800 },
        skills: [
          {
            name: "inspection",
            source: "workspace",
            instructions: "Always inspect large files carefully.",
          },
        ],
        onDiagnostics: (step, diagnostics) => {
          diagnosticsLog.push({ step, diagnostics });
        },
      },
      onMessage: (message) => {
        persistedMessages.push(message);
      },
    });

    expect(result).toMatchObject({ ok: true, answer: "inspected large.txt" });
    expect(seenOptions[0]?.systemPrompt).toContain("## Active Skills");
    expect(seenOptions[0]?.systemPrompt).toContain(
      "Always inspect large files carefully.",
    );

    // Step 2 model view receives bounded tool output with truncation metadata.
    const modelToolMessage = seenHistories[1]?.find((m) => m.role === "tool");
    expect(modelToolMessage).toBeDefined();
    expect(modelToolMessage!.content.length).toBeLessThanOrEqual(800);
    expect(modelToolMessage!.content).toContain("contextTruncation");

    // Canonical onMessage preserves the full file content.
    const canonicalToolMessage = persistedMessages.find((m) => m.role === "tool");
    expect(canonicalToolMessage).toBeDefined();
    expect(canonicalToolMessage!.content.length).toBeGreaterThan(3_000);
    expect(canonicalToolMessage!.content).toContain("HEADER_MARKER");
    expect(canonicalToolMessage!.content).toContain("FOOTER_MARKER");

    // Step 2 diagnostics report the truncated tool output and appear in trace + replay.
    expect(diagnosticsLog[1]?.diagnostics.truncatedToolOutputs).toHaveLength(1);
    expect(diagnosticsLog[1]?.diagnostics.truncatedToolOutputs[0]).toMatchObject({
      toolCallId: "read-1",
      toolName: "read_file",
    });

    const traceText = await readFile(join(workspace, result.tracePath), "utf8");
    const traceEvents = traceText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const secondModelCall = traceEvents.find(
      (event) => event.type === "model_call" && event.step === 2,
    );
    expect(secondModelCall).toBeDefined();
    expect(secondModelCall?.context).toMatchObject({
      truncatedToolOutputs: [
        expect.objectContaining({ toolCallId: "read-1", toolName: "read_file" }),
      ],
    });

    const replayLine = formatReplayEvent(secondModelCall, false);
    expect(replayLine).toContain("context:");
    expect(replayLine).toContain("1 truncated");
  });

  test("redacts configured secrets and credential patterns across traces, onMessage, and model inputs", async () => {
    const workspace = await createWorkspace();
    await writeFile(
      join(workspace, "notes.txt"),
      "token=super-secret-api-key and Bearer live-bearer-9999",
      "utf8",
    );

    const observedInputs: ModelMessage[][] = [];
    const emitted: ModelMessage[] = [];
    let step = 0;

    const adapter: ModelAdapter = {
      metadata: {
        provider: "deepseek",
        model: "deepseek-flash",
        effort: "high",
      },
      async call(history) {
        step += 1;
        observedInputs.push(history.map((m) => structuredClone(m)));

        if (step === 1) {
          return {
            ok: true,
            message: {
              role: "assistant",
              content: null,
              toolCalls: [
                {
                  id: "r1",
                  name: "read_file",
                  arguments: JSON.stringify({ path: "notes.txt" }),
                },
              ],
            },
            action: {
              type: "tool_calls",
              calls: [
                {
                  id: "r1",
                  name: "read_file",
                  args: { path: "notes.txt" },
                  call: { type: "read_file", path: "notes.txt" },
                },
              ],
            },
          };
        }

        return {
          ok: true,
          message: {
            role: "assistant",
            content: "DONE: checked notes with super-secret-api-key",
          },
          action: {
            type: "final",
            text: "DONE: checked notes with super-secret-api-key",
          },
        };
      },
    };

    const result = await runAgent(
      "Inspect notes.txt using super-secret-api-key",
      adapter,
      workspace,
      {
        context: {
          secrets: ["super-secret-api-key"],
        },
        onMessage: (message) => {
          emitted.push(message);
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(JSON.stringify(observedInputs)).not.toContain("super-secret-api-key");
    expect(JSON.stringify(observedInputs)).not.toContain("live-bearer-9999");
    expect(JSON.stringify(emitted)).not.toContain("super-secret-api-key");
    expect(JSON.stringify(emitted)).not.toContain("live-bearer-9999");

    const trace = await readFile(join(workspace, result.tracePath), "utf8");
    expect(trace).not.toContain("super-secret-api-key");
    expect(trace).not.toContain("live-bearer-9999");
    expect(trace).toContain(REDACTION_TOKEN);
  });

  test("forwards custom systemPrompt from context manager into DeepSeek request payload", async () => {
    const workspace = await createWorkspace();
    let capturedBody: Record<string, unknown> | undefined;

    const adapter = createDeepSeekAdapter({
      apiKey: "deepseek-secret-xyz",
      model: "deepseek-flash",
      effort: "high",
      fetchImplementation: (async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const sse = [
          `data: ${JSON.stringify({
            choices: [
              {
                delta: { content: "DONE: ok" },
                finish_reason: "stop",
              },
            ],
          })}`,
          "data: [DONE]",
          "",
        ].join("\n\n");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }) as typeof fetch,
    });

    const result = await runAgent("Check status", adapter, workspace, {
      context: {
        skills: [
          {
            name: "git-audit",
            source: "global",
            instructions: "Inspect git status first.",
          },
        ],
      },
    });

    expect(result.ok).toBe(true);
    const messages = capturedBody?.messages as Array<{
      role: string;
      content: string;
    }>;
    expect(messages[0]?.role).toBe("system");
    expect(messages[0]?.content).toContain("## Active Skills");
    expect(messages[0]?.content).toContain("### Skill: git-audit (global)");
    expect(messages[0]?.content).toContain("Inspect git status first.");
    expect(messages[1]).toEqual({ role: "user", content: "Check status" });
  });
});
