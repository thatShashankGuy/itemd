import { getErrorMessage, isRecord } from "../../shared/runtime.ts";
import type { ModelAdapter } from "../adapter.ts";
import type { ReasoningEffort } from "../contracts.ts";
import type {
  ModelCallResult,
  ModelCallOptions,
  ModelMessage,
  ModelStopReason,
  ModelStreamEvent,
  ModelToolRequest,
  ToolAction,
} from "../types.ts";

const MODEL_TIMEOUT_MS = 60_000;
const MAX_MODEL_ERROR_CHARS = 4_000;
const MAX_DEBUG_STREAM_CHUNKS = 500;
const ENDPOINT = "https://api.deepseek.com/chat/completions";

const SYSTEM_PROMPT = `
You are the reasoning component of a local coding harness.

The harness, not you, executes tools. You may request multiple tools in one turn.
Use workspace-relative paths only.
Use find_files, list_files, search_files, or file_info to locate and inspect
metadata for relevant code, then read_file (with startLine/endLine for large
files) or batch_read (for reading multiple files in one turn) before editing
unfamiliar code.
Use write_file to create or replace a complete file, edit_file for one exact
replacement in an existing file, and multi_edit_file to apply multiple
non-overlapping exact replacements in one file atomically. Use create_directory
to create workspace folders, move_file to rename or relocate regular files, and
delete_file only when the task requires removing a regular workspace file.
Use git_status, git_diff, git_log, git_show, and git_blame for read-only Git
inspection, and use run_tests or run_typecheck to verify the project instead of
requesting shell commands when supported.
Use shell only for permitted inspection or test commands. Shell commands may
request pty: true when terminal output formatting or terminal detection is
required. The harness may ask the user for approval before execution.
If a tool fails, inspect its structured error, exit code, stderr, and output;
explain the root cause in the final answer and choose a recovery action when
one is available.
When the task is complete or no tools are needed, respond directly with a concise final answer.
Do not claim that a tool ran unless its result appears in the conversation.
`.trim();

const DIRECT_ANSWER_SYSTEM_PROMPT = `
You answer general informational questions clearly and directly.
Do not request tools, inspect the workspace, or claim to have performed an
action. If the question depends on files or a particular project, explain what
information is missing instead.
`.trim();

type DeepSeekToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type DeepSeekMessage =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      reasoning_content?: string | null;
      tool_calls?: DeepSeekToolCall[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export type DeepSeekAdapterOptions = {
  apiKey: string;
  model: string;
  effort: ReasoningEffort;
  fetchImplementation?: typeof fetch;
};

const DEEPSEEK_TOOLS = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a UTF-8 text file inside the current workspace. Pass optional 1-indexed startLine/endLine to read a targeted line range with totalLines metadata.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file path.",
          },
          startLine: {
            type: "integer",
            description: "Optional 1-indexed starting line number (inclusive).",
          },
          endLine: {
            type: "integer",
            description: "Optional 1-indexed ending line number (inclusive).",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "batch_read",
      description:
        "Read up to 20 UTF-8 workspace files (full files or targeted line ranges) in one turn with per-file error isolation and a bounded combined output budget.",
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            description:
              "Non-empty list of up to 20 workspace file read requests.",
            items: {
              type: "object",
              properties: {
                path: {
                  type: "string",
                  description: "Workspace-relative file path.",
                },
                startLine: {
                  type: "integer",
                  description:
                    "Optional 1-indexed starting line number (inclusive).",
                },
                endLine: {
                  type: "integer",
                  description:
                    "Optional 1-indexed ending line number (inclusive).",
                },
              },
              required: ["path"],
            },
          },
        },
        required: ["files"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create a new UTF-8 workspace file or replace an existing regular file with complete content.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file path.",
          },
          content: {
            type: "string",
            description: "Complete UTF-8 file contents.",
          },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace one exact, unique text occurrence in an existing workspace file.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file path.",
          },
          oldText: {
            type: "string",
            description: "Exact text to replace. It must occur exactly once.",
          },
          newText: {
            type: "string",
            description: "Replacement text.",
          },
        },
        required: ["path", "oldText", "newText"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "multi_edit_file",
      description:
        "Atomically apply multiple exact, unique, non-overlapping replacements to one existing workspace file (all-or-nothing).",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file path.",
          },
          edits: {
            type: "array",
            description:
              "Non-empty list of exact replacements matched against the original file content.",
            items: {
              type: "object",
              properties: {
                oldText: {
                  type: "string",
                  description:
                    "Exact text to replace. It must occur exactly once in the original file.",
                },
                newText: {
                  type: "string",
                  description: "Replacement text.",
                },
              },
              required: ["oldText", "newText"],
            },
          },
        },
        required: ["path", "edits"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description:
        "Delete one existing regular workspace file. Directories and protected paths cannot be deleted.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file path.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_directory",
      description:
        "Create a directory (and any missing parent directories) inside the current workspace.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative directory path to create.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "move_file",
      description:
        "Move or rename one regular workspace file. Refuses to overwrite an existing destination unless overwrite is true.",
      parameters: {
        type: "object",
        properties: {
          from: {
            type: "string",
            description: "Workspace-relative path of the existing regular file.",
          },
          to: {
            type: "string",
            description: "Workspace-relative destination path inside an existing directory.",
          },
          overwrite: {
            type: "boolean",
            description: "Optional. Defaults to false; set true to replace an existing destination file.",
          },
        },
        required: ["from", "to"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "List immediate files and directories in a workspace directory.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Optional workspace-relative directory path; defaults to the workspace root.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_files",
      description:
        "Recursively find files inside the workspace using an optional glob pattern (*, **, ?), skipping node_modules and blocked paths.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description:
              "Optional glob pattern such as *.ts or src/**/*.test.ts.",
          },
          path: {
            type: "string",
            description:
              "Optional workspace-relative directory path; defaults to the workspace root.",
          },
          maxDepth: {
            type: "integer",
            description:
              "Optional maximum subdirectory depth (0 to 20).",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "file_info",
      description:
        "Inspect metadata for a workspace file or directory (type, size in bytes, line count for readable text files, binary detection, modified timestamp) before reading.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative file or directory path.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Search workspace text files (skipping node_modules) for a literal string or regular expression, returning matching paths, line numbers, and lines.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Literal text or regex pattern to find.",
          },
          path: {
            type: "string",
            description: "Optional workspace-relative directory path to search.",
          },
          caseSensitive: {
            type: "boolean",
            description: "Optional. Defaults to true; set false for case-insensitive matching.",
          },
          regex: {
            type: "boolean",
            description: "Optional. When true, treat query as a regular expression.",
          },
          glob: {
            type: "string",
            description: "Optional glob pattern (such as *.ts or src/**/*.ts) to filter searched files.",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_status",
      description:
        "Inspect the current Git branch along with staged, unstaged, and untracked workspace files.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_diff",
      description:
        "Inspect a bounded read-only Git diff for unstaged or staged changes, optionally scoped to one workspace path.",
      parameters: {
        type: "object",
        properties: {
          staged: {
            type: "boolean",
            description: "Optional. When true, inspect staged changes (--staged).",
          },
          path: {
            type: "string",
            description: "Optional workspace-relative file or directory path to filter the diff.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_log",
      description:
        "Inspect recent Git commits (bounded to 1–50 entries), optionally filtered to one workspace path.",
      parameters: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            description: "Optional number of commits to return (1 to 50; defaults to 10).",
          },
          path: {
            type: "string",
            description: "Optional workspace-relative file or directory path to filter commit history.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_show",
      description:
        "Inspect a bounded read-only Git commit or revision (metadata and patch), optionally scoped to one workspace path.",
      parameters: {
        type: "object",
        properties: {
          ref: {
            type: "string",
            description:
              "Git revision such as HEAD, HEAD~1, a commit hash, branch, or tag (no whitespace, ':', or leading '-').",
          },
          path: {
            type: "string",
            description:
              "Optional workspace-relative file or directory path to filter the commit output.",
          },
        },
        required: ["ref"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "git_blame",
      description:
        "Inspect bounded per-line Git authorship (commit hash, author, timestamp, summary, and text) for a workspace file, up to 200 lines per call.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Workspace-relative path of an existing regular file.",
          },
          startLine: {
            type: "integer",
            description: "Optional 1-indexed starting line number (inclusive).",
          },
          endLine: {
            type: "integer",
            description: "Optional 1-indexed ending line number (inclusive).",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_tests",
      description:
        "Run the project's configured test command (package.json scripts.test or pytest) with bounded failure-tail output and no shell approval prompt.",
      parameters: {
        type: "object",
        properties: {
          target: {
            type: "string",
            description:
              "Optional workspace-relative test file or directory path to scope the test run.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_typecheck",
      description:
        "Run the project's configured typecheck command (package.json scripts.typecheck or local tsc --noEmit) with bounded output and no shell approval prompt.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "shell",
      description:
        "Run one command allowed by the harness command policy. " +
        "Python is limited to --version, -m pytest, and -m unittest.",
      parameters: {
        type: "object",
        properties: {
          executable: {
            type: "string",
            description:
              "Executable name such as git, node, npm, python3, rg, ls, or pwd.",
          },
          args: {
            type: "array",
            items: { type: "string" },
            description: "Arguments passed directly without shell interpolation.",
          },
          pty: {
            type: "boolean",
            description:
              "Optional. Allocate a pseudoterminal when the command needs terminal behavior.",
          },
        },
        required: ["executable", "args"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "Search the public web and return up to five concise results. Use web_fetch to inspect an authoritative result.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "A focused web search query.",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description:
        "Fetch bounded text from one public http or https URL returned by web_search.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "The public URL to inspect.",
          },
        },
        required: ["url"],
      },
    },
  },
] as const;

function invalidModelResponse(message: string): ModelCallResult {
  return {
    ok: false,
    error: { code: "INVALID_MODEL_RESPONSE", message },
  };
}

function getFirstChoiceMessage(
  response: Record<string, unknown>,
): unknown {
  if (!Array.isArray(response.choices)) {
    return undefined;
  }

  const firstChoice = response.choices[0];

  return isRecord(firstChoice) ? firstChoice.message : undefined;
}

function getFirstChoiceFinishReason(
  response: Record<string, unknown>,
): unknown {
  if (!Array.isArray(response.choices)) {
    return undefined;
  }

  const firstChoice = response.choices[0];

  return isRecord(firstChoice) ? firstChoice.finish_reason : undefined;
}

function normalizeFinishReason(
  finishReason: unknown,
): ModelStopReason | undefined {
  if (finishReason === "stop") {
    return "end_turn";
  }

  if (finishReason === "length") {
    return "max_tokens";
  }

  if (finishReason === "content_filter") {
    return "refusal";
  }

  return undefined;
}

export function parseModelResponse(response: unknown): ModelCallResult {
  if (!isRecord(response)) {
    return invalidModelResponse("Model response must be an object");
  }

  const rawMessage = getFirstChoiceMessage(response);

  if (!isRecord(rawMessage)) {
    return invalidModelResponse("Model response has no first choice message");
  }

  if (rawMessage.role !== "assistant") {
    return invalidModelResponse(
      "Model choice message role must be assistant",
    );
  }

  if (
    rawMessage.content !== null &&
    typeof rawMessage.content !== "string"
  ) {
    return invalidModelResponse("Assistant content must be a string or null");
  }

  if (
    rawMessage.reasoning_content !== undefined &&
    rawMessage.reasoning_content !== null &&
    typeof rawMessage.reasoning_content !== "string"
  ) {
    return invalidModelResponse(
      "Assistant reasoning content must be a string or null",
    );
  }

  const rawToolCalls = rawMessage.tool_calls;

  if (rawToolCalls !== undefined && !Array.isArray(rawToolCalls)) {
    return invalidModelResponse("Assistant tool calls must be an array");
  }

  const toolCalls: ModelToolRequest[] = [];
  const toolActions: ToolAction[] = [];
  const toolCallIds = new Set<string>();

  for (const rawToolCall of rawToolCalls ?? []) {
    if (
      !isRecord(rawToolCall) ||
      typeof rawToolCall.id !== "string" ||
      rawToolCall.id.length === 0 ||
      rawToolCall.type !== "function" ||
      !isRecord(rawToolCall.function) ||
      typeof rawToolCall.function.name !== "string" ||
      typeof rawToolCall.function.arguments !== "string"
    ) {
      return invalidModelResponse(
        "Tool call must contain an id, function name, and JSON arguments",
      );
    }

    if (toolCallIds.has(rawToolCall.id)) {
      return invalidModelResponse(
        "Tool call IDs must be unique within a model turn",
      );
    }

    toolCallIds.add(rawToolCall.id);

    let parsedArguments: unknown;

    try {
      parsedArguments = JSON.parse(
        rawToolCall.function.arguments,
      ) as unknown;
    } catch (error: unknown) {
      return invalidModelResponse(
        `Tool arguments are not valid JSON: ${getErrorMessage(error)}`,
      );
    }

    if (!isRecord(parsedArguments)) {
      return invalidModelResponse("Tool arguments must decode to an object");
    }

    const toolCall: ModelToolRequest = {
      id: rawToolCall.id,
      name: rawToolCall.function.name,
      arguments: rawToolCall.function.arguments,
    };
    toolCalls.push(toolCall);
    toolActions.push({
      id: toolCall.id,
      name: toolCall.name,
      args: parsedArguments,
      call: {
        ...parsedArguments,
        type: toolCall.name,
      },
    });
  }

  const message = {
    role: "assistant" as const,
    content: rawMessage.content,
    ...(rawMessage.reasoning_content === undefined
      ? {}
      : { reasoning: rawMessage.reasoning_content }),
    ...(rawToolCalls === undefined ? {} : { toolCalls }),
  };

  if (toolActions.length > 0) {
    return {
      ok: true,
      message,
      action: { type: "tool_calls", calls: toolActions },
    };
  }

  const text = rawMessage.content?.trim() ?? "";

  if (text.length === 0) {
    return invalidModelResponse(
      "Model response contains neither text nor a function call",
    );
  }

  const stopReason = normalizeFinishReason(
    getFirstChoiceFinishReason(response),
  );

  return {
    ok: true,
    message,
    action: {
      type: "final",
      text,
      ...(stopReason === undefined ? {} : { stopReason }),
    },
  };
}

function toDeepSeekMessage(message: ModelMessage): DeepSeekMessage {
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId,
      content: message.content,
    };
  }

  if (message.role === "assistant") {
    return {
      role: "assistant",
      content: message.content,
      ...(message.reasoning === undefined
        ? {}
        : { reasoning_content: message.reasoning }),
      ...(message.toolCalls === undefined
        ? {}
        : {
            tool_calls: message.toolCalls.map((toolCall) => ({
              id: toolCall.id,
              type: "function" as const,
              function: {
                name: toolCall.name,
                arguments: toolCall.arguments,
              },
            })),
          }),
    };
  }

  return message;
}

function redactSecret(text: string, secret: string): string {
  return secret.length === 0 ? text : text.split(secret).join("[REDACTED]");
}

function redactValue(value: unknown, secret: string): unknown {
  if (typeof value === "string") {
    return redactSecret(value, secret);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secret));
  }

  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        redactValue(entry, secret),
      ]),
    );
  }

  return value;
}

function requestBody(
  history: readonly ModelMessage[],
  model: string,
  effort: ReasoningEffort,
  stream: boolean,
  interactionMode: ModelCallOptions["interactionMode"] = "agent",
): Record<string, unknown> {
  return {
    model,
    messages: [
      {
        role: "system",
        content:
          interactionMode === "direct"
            ? DIRECT_ANSWER_SYSTEM_PROMPT
            : SYSTEM_PROMPT,
      },
      ...history.map(toDeepSeekMessage),
    ],
    ...(interactionMode === "direct" ? {} : { tools: DEEPSEEK_TOOLS }),
    thinking: {
      type: effort === "none" ? "disabled" : "enabled",
    },
    ...(effort === "none" ? {} : { reasoning_effort: effort }),
    ...(stream ? { stream: true } : {}),
  };
}

type StreamToolCall = {
  id: string;
  name: string;
  arguments: string;
};

type StreamDelta = {
  content?: string;
  reasoning?: string;
  finishReason?: string;
  toolCalls?: Array<{
    index: number;
    id?: string;
    name?: string;
    arguments?: string;
  }>;
};

function parseStreamDelta(value: unknown): StreamDelta {
  if (!isRecord(value) || !Array.isArray(value.choices)) {
    return {};
  }

  const choice = value.choices[0];

  if (!isRecord(choice)) {
    return {};
  }

  const parsed: StreamDelta = {};

  if (typeof choice.finish_reason === "string") {
    parsed.finishReason = choice.finish_reason;
  }

  if (!isRecord(choice.delta)) {
    return parsed;
  }

  const delta = choice.delta;

  if (typeof delta.content === "string") {
    parsed.content = delta.content;
  }

  if (typeof delta.reasoning_content === "string") {
    parsed.reasoning = delta.reasoning_content;
  }

  if (Array.isArray(delta.tool_calls)) {
    parsed.toolCalls = delta.tool_calls.flatMap((call, fallbackIndex) => {
      if (!isRecord(call)) {
        return [];
      }

      const index = typeof call.index === "number" ? call.index : fallbackIndex;
      const functionValue = isRecord(call.function) ? call.function : {};

      return [{
        index,
        ...(typeof call.id === "string" ? { id: call.id } : {}),
        ...(typeof functionValue.name === "string"
          ? { name: functionValue.name }
          : {}),
        ...(typeof functionValue.arguments === "string"
          ? { arguments: functionValue.arguments }
          : {}),
      }];
    });
  }

  return parsed;
}

function streamFailure(
  message: string,
  status?: number,
  details?: unknown,
): ModelStreamEvent {
  return {
    type: "failed",
    error: {
      code: status === undefined
        ? "INVALID_MODEL_RESPONSE"
        : "MODEL_REQUEST_FAILED",
      message,
      ...(status === undefined ? {} : { status }),
      ...(details === undefined ? {} : { details }),
    },
  };
}

async function* parseDeepSeekStream(
  response: Response,
  apiKey: string,
  debug = false,
): AsyncGenerator<ModelStreamEvent> {
  if (response.body === null) {
    yield streamFailure("DeepSeek streaming response had no body");
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let sawReasoning = false;
  let finishReason: string | undefined;
  let streamError: ModelStreamEvent | undefined;
  const toolCalls = new Map<number, StreamToolCall>();
  const rawChunks: unknown[] = [];
  let omittedChunks = 0;

  const consumeLine = function* (line: string): Generator<ModelStreamEvent> {
    if (!line.startsWith("data:")) {
      return;
    }

    const data = line.slice("data:".length).trim();

    if (data.length === 0 || data === "[DONE]") {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data) as unknown;
    } catch (error: unknown) {
      streamError = streamFailure(
        `DeepSeek returned invalid stream JSON: ${redactSecret(
          getErrorMessage(error),
          apiKey,
        )}`,
      );
      return;
    }

    if (debug) {
      if (rawChunks.length < MAX_DEBUG_STREAM_CHUNKS) {
        rawChunks.push(redactValue(parsed, apiKey));
      } else {
        omittedChunks += 1;
      }
    }

    const delta = parseStreamDelta(parsed);

    if (delta.finishReason !== undefined) {
      finishReason = delta.finishReason;
    }

    if (delta.content !== undefined) {
      content += delta.content;
      yield { type: "text_delta", text: delta.content };
    }

    if (delta.reasoning !== undefined) {
      reasoning += delta.reasoning;
      sawReasoning = true;
      yield { type: "reasoning_delta", text: delta.reasoning };
    }

    for (const part of delta.toolCalls ?? []) {
      const existing = toolCalls.get(part.index) ?? {
        id: "",
        name: "",
        arguments: "",
      };
      existing.id += part.id ?? "";
      existing.name += part.name ?? "";
      existing.arguments += part.arguments ?? "";
      toolCalls.set(part.index, existing);
    }
  };

  try {
    while (true) {
      const chunk = await reader.read();

      if (chunk.done) {
        break;
      }

      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        yield* consumeLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      yield* consumeLine(buffer);
    }
  } finally {
    reader.releaseLock();
  }

  if (streamError !== undefined) {
    yield streamError;
    return;
  }

  const orderedToolCalls = [...toolCalls.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, call]) => ({
      id: call.id,
      type: "function" as const,
      function: {
        name: call.name,
        arguments: call.arguments,
      },
    }));
  const result = parseModelResponse({
    choices: [
      {
        ...(finishReason === undefined ? {} : { finish_reason: finishReason }),
        message: {
          role: "assistant",
          content: content.length === 0 ? null : content,
          ...(sawReasoning ? { reasoning_content: reasoning } : {}),
          ...(orderedToolCalls.length === 0
            ? {}
            : { tool_calls: orderedToolCalls }),
        },
      },
    ],
  });

  if (result.ok) {
    const rawResponse = debug
      ? {
          stream: true,
          chunks: rawChunks,
          ...(omittedChunks > 0 ? { truncated: true, omittedChunks } : {}),
        }
      : undefined;
    yield {
      type: "completed",
      result: {
        ...result,
        ...(rawResponse === undefined ? {} : { rawResponse }),
      },
    };
  } else {
    yield { type: "failed", error: result.error };
  }
}

export function createDeepSeekAdapter(
  options: DeepSeekAdapterOptions,
): ModelAdapter {
  const fetchImplementation = options.fetchImplementation ?? fetch;

  return {
    metadata: {
      provider: "deepseek",
      model: options.model,
      effort: options.effort,
    },
    async call(
      history: readonly ModelMessage[],
      signal?: AbortSignal,
      callOptions?: ModelCallOptions,
    ): Promise<ModelCallResult> {
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort();
      }, MODEL_TIMEOUT_MS);
      const requestSignal =
        signal === undefined
          ? controller.signal
          : AbortSignal.any([controller.signal, signal]);

      try {
        const response = await fetchImplementation(ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify(
            requestBody(
              history,
              options.model,
              options.effort,
              false,
              callOptions?.interactionMode,
            ),
          ),
          signal: requestSignal,
        });

        if (!response.ok) {
          const errorBody = await response.text();

          return {
            ok: false,
            error: {
              code: "MODEL_REQUEST_FAILED",
              message: `DeepSeek request failed with HTTP ${response.status}`,
              status: response.status,
              details: redactSecret(
                errorBody.slice(0, MAX_MODEL_ERROR_CHARS),
                options.apiKey,
              ),
            },
          };
        }

        let responseBody: unknown;

        try {
          responseBody = await response.json();
        } catch (error: unknown) {
          const message = redactSecret(
            getErrorMessage(error),
            options.apiKey,
          );

          return {
            ok: false,
            error: {
              code: "INVALID_MODEL_RESPONSE",
              message: `DeepSeek returned invalid JSON: ${message}`,
            },
          };
        }

        const parsed = parseModelResponse(responseBody);

        if (callOptions?.debug === true) {
          return {
            ...parsed,
            rawResponse: redactValue(responseBody, options.apiKey),
          };
        }

        return parsed;
      } catch (error: unknown) {
        const message =
          error instanceof Error && error.name === "AbortError"
            ? signal?.aborted
              ? "DeepSeek request cancelled"
              : `DeepSeek request exceeded ${MODEL_TIMEOUT_MS}ms`
            : getErrorMessage(error);

        return {
          ok: false,
          error: {
            code: "MODEL_REQUEST_FAILED",
            message: redactSecret(message, options.apiKey),
          },
        };
      } finally {
        clearTimeout(timeout);
      }
    },
    async *stream(
      history: readonly ModelMessage[],
      signal?: AbortSignal,
      callOptions?: ModelCallOptions,
    ): AsyncGenerator<ModelStreamEvent> {
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort();
      }, MODEL_TIMEOUT_MS);
      const requestSignal =
        signal === undefined
          ? controller.signal
          : AbortSignal.any([controller.signal, signal]);

      try {
        const response = await fetchImplementation(ENDPOINT, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            Authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify(
            requestBody(
              history,
              options.model,
              options.effort,
              true,
              callOptions?.interactionMode,
            ),
          ),
          signal: requestSignal,
        });

        if (!response.ok) {
          const errorBody = await response.text();
          yield streamFailure(
            `DeepSeek request failed with HTTP ${response.status}`,
            response.status,
            redactSecret(
              errorBody.slice(0, MAX_MODEL_ERROR_CHARS),
              options.apiKey,
            ),
          );
          return;
        }

        yield* parseDeepSeekStream(
          response,
          options.apiKey,
          callOptions?.debug === true,
        );
      } catch (error: unknown) {
        const message =
          error instanceof Error && error.name === "AbortError"
            ? signal?.aborted
              ? "DeepSeek request cancelled"
              : `DeepSeek request exceeded ${MODEL_TIMEOUT_MS}ms`
            : getErrorMessage(error);
        yield streamFailure(redactSecret(message, options.apiKey));
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
