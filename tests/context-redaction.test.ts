import { describe, expect, test } from "vitest";
import {
  REDACTION_TOKEN,
  redactModelMessage,
  redactText,
  redactValue,
} from "../src/context/redaction.ts";
import type { ModelMessage } from "../src/model/types.ts";

describe("context secret redaction", () => {
  test("redacts explicit secrets longest-first without partial leaks", () => {
    const result = redactText(
      "keys: short-key and short-key-extended plus short-key",
      ["short-key", "short-key-extended", ""],
    );

    expect(result.text).toBe(
      `keys: ${REDACTION_TOKEN} and ${REDACTION_TOKEN} plus ${REDACTION_TOKEN}`,
    );
    expect(result.redactedCount).toBe(3);
  });

  test("redacts common credential patterns including headers, env assignments, URLs, sk keys, and PEM blocks", () => {
    const input = [
      "Authorization: Bearer header-secret-token",
      "Bearer standalone-bearer-token-99",
      "sk-live1234567890abcdef",
      "DEEPSEEK_API_KEY=inline-deepseek-val",
      "DB_PASSWORD=supersecret",
      "https://example.com/search?q=test&api_key=query-secret&token=tok-123",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    ].join("\n");

    const result = redactText(input);

    expect(result.text).not.toContain("header-secret-token");
    expect(result.text).not.toContain("standalone-bearer-token-99");
    expect(result.text).not.toContain("sk-live1234567890abcdef");
    expect(result.text).not.toContain("inline-deepseek-val");
    expect(result.text).not.toContain("supersecret");
    expect(result.text).not.toContain("query-secret");
    expect(result.text).not.toContain("tok-123");
    expect(result.text).not.toContain("MIIEowIBAAKCAQEA");
    expect(result.text).toContain(`Authorization: ${REDACTION_TOKEN}`);
    expect(result.text).toContain(`Bearer ${REDACTION_TOKEN}`);
    expect(result.text).toContain(`DEEPSEEK_API_KEY=${REDACTION_TOKEN}`);
    expect(result.text).toContain(`api_key=${REDACTION_TOKEN}`);
    expect(result.text).toContain(`token=${REDACTION_TOKEN}`);
    expect(result.redactedCount).toBe(8);
  });

  test("is idempotent on already-redacted text", () => {
    const first = redactText(
      "Authorization: Bearer top-secret DEEPSEEK_API_KEY=abc123 https://x.test?token=xyz",
      ["top-secret"],
    );
    const second = redactText(first.text, ["top-secret"]);

    expect(second.text).toBe(first.text);
    expect(second.redactedCount).toBe(0);
  });

  test("recursively redacts nested values without mutating inputs and guards cycles", () => {
    const original = {
      nested: {
        token: "custom-secret",
        items: ["Bearer abc12345", 42, null],
      },
    };

    const redacted = redactValue(original, ["custom-secret"]);

    expect(redacted.value).toEqual({
      nested: {
        token: REDACTION_TOKEN,
        items: [`Bearer ${REDACTION_TOKEN}`, 42, null],
      },
    });
    expect(redacted.redactedCount).toBe(2);
    expect(original.nested.token).toBe("custom-secret");

    const circular: Record<string, unknown> = {
      secret: "custom-secret",
    };
    circular.self = circular;

    const circularRedacted = redactValue(circular, ["custom-secret"]);
    expect(circularRedacted.value).toEqual({
      secret: REDACTION_TOKEN,
      self: "[Circular]",
    });
    expect(circularRedacted.redactedCount).toBe(1);
  });

  test("redacts user, assistant (with reasoning and tool calls), and tool messages", () => {
    const userMessage: ModelMessage = {
      role: "user",
      content: "Use key my-secret-key",
    };
    const assistantMessage: ModelMessage = {
      role: "assistant",
      content: "Checking with sk-abcdef12345678",
      reasoning: "Found SERPER_API_KEY=serper-999",
      toolCalls: [
        {
          id: "call-1",
          name: "web_fetch",
          arguments: JSON.stringify({
            url: "https://api.example.com?api_key=url-secret",
          }),
        },
      ],
    };
    const toolMessage: ModelMessage = {
      role: "tool",
      toolCallId: "call-1",
      content: JSON.stringify({ output: "my-secret-key" }),
    };

    const redactedUser = redactModelMessage(userMessage, ["my-secret-key"]);
    const redactedAssistant = redactModelMessage(assistantMessage, [
      "my-secret-key",
    ]);
    const redactedTool = redactModelMessage(toolMessage, ["my-secret-key"]);

    expect(redactedUser).toEqual({
      message: { role: "user", content: `Use key ${REDACTION_TOKEN}` },
      redactedCount: 1,
    });
    expect(redactedAssistant.redactedCount).toBe(3);
    expect(redactedAssistant.message).toEqual({
      role: "assistant",
      content: `Checking with ${REDACTION_TOKEN}`,
      reasoning: `Found SERPER_API_KEY=${REDACTION_TOKEN}`,
      toolCalls: [
        {
          id: "call-1",
          name: "web_fetch",
          arguments: JSON.stringify({
            url: `https://api.example.com?api_key=${REDACTION_TOKEN}`,
          }),
        },
      ],
    });
    expect(redactedTool).toEqual({
      message: {
        role: "tool",
        toolCallId: "call-1",
        content: JSON.stringify({ output: REDACTION_TOKEN }),
      },
      redactedCount: 1,
    });
  });
});
