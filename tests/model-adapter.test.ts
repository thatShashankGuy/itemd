import {
  mkdtemp,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runAgent } from "../src/agent/runner.ts";
import type { ModelAdapter } from "../src/model/adapter.ts";
import { createModelAdapter } from "../src/model/factory.ts";
import type { ModelMessage } from "../src/model/types.ts";

const temporaryDirectories: string[] = [];

function responseFetch(
  body: unknown,
  inspect?: (init: RequestInit | undefined) => void,
): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    inspect?.(init);

    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

function finalResponse(text = "DONE: complete") {
  return {
    choices: [
      {
        message: {
          role: "assistant",
          content: text,
        },
      },
    ],
  };
}

function createDeepSeek(
  effort: string,
  fetchImplementation: typeof fetch,
) {
  return createModelAdapter(
    {
      provider: "deepseek",
      model: "deepseek-flash",
      effort,
      apiKey: "test-secret",
    },
    { fetchImplementation },
  );
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("model adapter factory", () => {
  test.each([
    ["unknown", "UNKNOWN_PROVIDER"],
    ["openai", "PROVIDER_DISABLED"],
  ])("rejects non-executable provider %s", (provider, code) => {
    const result = createModelAdapter({
      provider,
      model: "deepseek-flash",
      effort: "high",
      apiKey: "test-secret",
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code },
    });
  });

  test("rejects missing credentials without creating an adapter", () => {
    const result = createModelAdapter({
      provider: "deepseek",
      model: "deepseek-flash",
      effort: "high",
      apiKey: "",
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: "MISSING_API_KEY" },
    });
  });
});

describe("DeepSeek adapter requests", () => {
  test.each([
    ["none", "disabled", undefined],
    ["low", "enabled", "low"],
    ["high", "enabled", "high"],
    ["max", "enabled", "max"],
  ])(
    "maps %s effort to DeepSeek request parameters",
    async (effort, thinkingType, reasoningEffort) => {
      let requestBody: Record<string, unknown> | undefined;
      const result = createDeepSeek(
        effort,
        responseFetch(finalResponse(), (init) => {
          requestBody = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
        }),
      );

      expect(result.ok).toBe(true);

      if (!result.ok) {
        return;
      }

      await result.adapter.call([{ role: "user", content: "task" }]);

      expect(requestBody).toMatchObject({
        model: "deepseek-flash",
        thinking: { type: thinkingType },
      });
      expect(requestBody?.reasoning_effort).toBe(reasoningEffort);
    },
  );

  test("preserves reasoning and tool-call IDs across tool turns", async () => {
    let requestBody: { messages?: unknown[] } | undefined;
    const result = createDeepSeek(
      "high",
      responseFetch(finalResponse(), (init) => {
        requestBody = JSON.parse(String(init?.body)) as {
          messages?: unknown[];
        };
      }),
    );

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    const history: ModelMessage[] = [
      { role: "user", content: "inspect" },
      {
        role: "assistant",
        content: null,
        reasoning: "I should read the file",
        toolCalls: [
          {
            id: "call_123",
            name: "read_file",
            arguments: '{"path":"README.md"}',
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "call_123",
        content: '{"output":"contents"}',
      },
    ];

    await result.adapter.call(history);

    expect(requestBody?.messages).toContainEqual({
      role: "assistant",
      content: null,
      reasoning_content: "I should read the file",
      tool_calls: [
        {
          id: "call_123",
          type: "function",
          function: {
            name: "read_file",
            arguments: '{"path":"README.md"}',
          },
        },
      ],
    });
    expect(requestBody?.messages).toContainEqual({
      role: "tool",
      tool_call_id: "call_123",
      content: '{"output":"contents"}',
    });
  });

  test("advertises web search and fetch as model tools", async () => {
    let requestBody:
      | { tools?: Array<{ function?: { name?: string } }> }
      | undefined;
    const result = createDeepSeek(
      "high",
      responseFetch(finalResponse(), (init) => {
        requestBody = JSON.parse(String(init?.body)) as {
          tools?: Array<{ function?: { name?: string } }>;
        };
      }),
    );

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    await result.adapter.call([{ role: "user", content: "search" }]);

    expect(requestBody?.tools?.map((tool) => tool.function?.name)).toEqual([
      "read_file",
      "batch_read",
      "write_file",
      "edit_file",
      "multi_edit_file",
      "delete_file",
      "create_directory",
      "move_file",
      "list_files",
      "find_files",
      "file_info",
      "search_files",
      "git_status",
      "git_diff",
      "git_log",
      "git_show",
      "git_blame",
      "run_tests",
      "run_typecheck",
      "shell",
      "web_search",
      "web_fetch",
    ]);
  });

  test("omits tools for a direct informational request", async () => {
    let requestBody:
      | {
          messages?: Array<{ role?: string; content?: string }>;
          tools?: unknown[];
        }
      | undefined;
    const result = createDeepSeek(
      "high",
      responseFetch(finalResponse("A closure captures scope."), (init) => {
        requestBody = JSON.parse(String(init?.body)) as {
          messages?: Array<{ role?: string; content?: string }>;
          tools?: unknown[];
        };
      }),
    );

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    await result.adapter.call(
      [{ role: "user", content: "What is a closure?" }],
      undefined,
      { interactionMode: "direct" },
    );

    expect(requestBody?.tools).toBeUndefined();
    expect(requestBody?.messages?.[0]).toMatchObject({ role: "system" });
    expect(requestBody?.messages?.[0]?.content).toContain(
      "general informational questions",
    );
  });

  test("returns a structured error for a malformed provider response", async () => {
    const result = createDeepSeek(
      "high",
      responseFetch({ choices: [] }),
    );

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    await expect(
      result.adapter.call([{ role: "user", content: "task" }]),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_MODEL_RESPONSE" },
    });
  });

  test("redacts the API key from transport failures", async () => {
    const fetchImplementation = (async () => {
      throw new Error("transport failed for test-secret");
    }) as typeof fetch;
    const result = createDeepSeek("high", fetchImplementation);

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    const callResult = await result.adapter.call([
      { role: "user", content: "task" },
    ]);

    expect(callResult).toMatchObject({
      ok: false,
      error: { code: "MODEL_REQUEST_FAILED" },
    });
    expect(JSON.stringify(callResult)).not.toContain("test-secret");
  });

  test("includes redacted rawResponse only when debug mode is enabled", async () => {
    const rawPayload = {
      id: "chatcmpl-123",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "DONE: echoed test-secret safely",
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    const result = createDeepSeek("high", responseFetch(rawPayload));

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    const normal = await result.adapter.call(
      [{ role: "user", content: "task" }],
      undefined,
      { interactionMode: "agent" },
    );
    expect(normal.ok).toBe(true);
    expect(normal.rawResponse).toBeUndefined();

    const debugged = await result.adapter.call(
      [{ role: "user", content: "task" }],
      undefined,
      { interactionMode: "agent", debug: true },
    );
    expect(debugged.ok).toBe(true);
    expect(debugged.rawResponse).toMatchObject({
      id: "chatcmpl-123",
      usage: { total_tokens: 15 },
    });
    expect(JSON.stringify(debugged.rawResponse)).not.toContain("test-secret");
    expect(JSON.stringify(debugged.rawResponse)).toContain("[REDACTED]");
  });

  test("attaches redacted rawResponse on malformed provider payloads in debug mode", async () => {
    const result = createDeepSeek(
      "high",
      responseFetch({ choices: [], debug_note: "leaked test-secret" }),
    );

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    const debugged = await result.adapter.call(
      [{ role: "user", content: "task" }],
      undefined,
      { interactionMode: "agent", debug: true },
    );
    expect(debugged).toMatchObject({
      ok: false,
      error: { code: "INVALID_MODEL_RESPONSE" },
      rawResponse: { choices: [], debug_note: "leaked [REDACTED]" },
    });
  });
});

describe("provider-neutral runner", () => {
  test("records adapter metadata without credentials", async () => {
    const temporaryWorkspace = await mkdtemp(
      join(tmpdir(), "itemd-adapter-test-"),
    );
    temporaryDirectories.push(temporaryWorkspace);
    const workspace = await realpath(temporaryWorkspace);
    const adapter: ModelAdapter = {
      metadata: {
        provider: "deepseek",
        model: "deepseek-v4-pro",
        effort: "max",
      },
      async call() {
        return {
          ok: true,
          message: {
            role: "assistant",
            content: "DONE: complete",
          },
          action: { type: "final", text: "DONE: complete" },
        };
      },
    };

    const result = await runAgent("task", adapter, workspace);

    expect(result.ok).toBe(true);
    const tracePath = join(workspace, result.tracePath);
    const trace = await readFile(tracePath, "utf8");
    const firstEvent = JSON.parse(trace.split("\n")[0] ?? "null");

    expect(firstEvent).toMatchObject({
      type: "run_start",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      effort: "max",
    });
    expect(trace).not.toContain("apiKey");
    expect(trace).not.toContain("test-secret");
  });

  test("emits reasoning events without changing the provider-neutral loop", async () => {
    const temporaryWorkspace = await mkdtemp(
      join(tmpdir(), "itemd-reasoning-test-"),
    );
    temporaryDirectories.push(temporaryWorkspace);
    const workspace = await realpath(temporaryWorkspace);
    const events: Array<{ type: string; step: number; text: string }> = [];
    const adapter: ModelAdapter = {
      metadata: {
        provider: "deepseek",
        model: "deepseek-flash",
        effort: "high",
      },
      async call() {
        return {
          ok: true,
          message: {
            role: "assistant" as const,
            content: "DONE: complete",
            reasoning: "I checked the task.",
          },
          action: { type: "final" as const, text: "DONE: complete" },
        };
      },
    };

    const result = await runAgent("task", adapter, workspace, {
      onEvent: (event) => {
        events.push(event);
      },
    });

    expect(result.ok).toBe(true);
    expect(events).toEqual([
      { type: "reasoning", step: 1, text: "I checked the task." },
    ]);
  });

  test("forwards debug flag to the adapter and records rawResponse in traces only when enabled", async () => {
    const temporaryWorkspace = await mkdtemp(
      join(tmpdir(), "itemd-debug-trace-test-"),
    );
    temporaryDirectories.push(temporaryWorkspace);
    const workspace = await realpath(temporaryWorkspace);
    const seenDebugFlags: Array<boolean | undefined> = [];
    const adapter: ModelAdapter = {
      metadata: {
        provider: "deepseek",
        model: "deepseek-flash",
        effort: "high",
      },
      async call(_history, _signal, options) {
        seenDebugFlags.push(options?.debug);
        return {
          ok: true,
          message: { role: "assistant", content: "DONE: complete" },
          action: { type: "final", text: "DONE: complete" },
          ...(options?.debug === true
            ? { rawResponse: { id: "chatcmpl-debug", choices: [] } }
            : {}),
        };
      },
    };

    const normalRun = await runAgent("task", adapter, workspace);
    const debugRun = await runAgent("task", adapter, workspace, { debug: true });

    expect(seenDebugFlags).toEqual([undefined, true]);

    const normalTrace = await readFile(
      join(workspace, normalRun.tracePath),
      "utf8",
    );
    expect(normalTrace).not.toContain("rawResponse");
    expect(normalTrace).not.toContain('"debug":true');

    const debugTrace = await readFile(
      join(workspace, debugRun.tracePath),
      "utf8",
    );
    const debugEvents = debugTrace
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(debugEvents[0]).toMatchObject({ type: "run_start", debug: true });
    expect(debugEvents[1]).toMatchObject({
      type: "model_call",
      result: {
        ok: true,
        rawResponse: { id: "chatcmpl-debug", choices: [] },
      },
    });
  });
});
