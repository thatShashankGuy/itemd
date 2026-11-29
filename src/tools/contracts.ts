import { isRecord } from "../shared/runtime.ts";
import { validateWebFetchUrl } from "../permissions/web-policy.ts";

const MAX_TOOL_ARGUMENTS = 100;
const MAX_ARGUMENT_CHARS = 4_096;
const MAX_EDIT_TEXT_CHARS = 200_000;
export const MAX_MULTI_EDITS = 50;
export const MAX_BATCH_READ_FILES = 20;
const MAX_SEARCH_QUERY_CHARS = 500;
const MAX_GLOB_PATTERN_CHARS = 200;
export const MAX_FIND_DEPTH = 20;
export const MAX_GIT_LOG_LIMIT = 50;
const MAX_GIT_REF_CHARS = 256;

export type FileTextEdit = {
  oldText: string;
  newText: string;
};

export type BatchReadRequest = {
  path: string;
  startLine?: number;
  endLine?: number;
};

export type ToolCall =
  | {
      type: "read_file";
      path: string;
      startLine?: number;
      endLine?: number;
    }
  | {
      type: "batch_read";
      files: BatchReadRequest[];
    }
  | {
      type: "write_file";
      path: string;
      content: string;
    }
  | {
      type: "edit_file";
      path: string;
      oldText: string;
      newText: string;
    }
  | {
      type: "multi_edit_file";
      path: string;
      edits: FileTextEdit[];
    }
  | {
      type: "delete_file";
      path: string;
    }
  | {
      type: "create_directory";
      path: string;
    }
  | {
      type: "move_file";
      from: string;
      to: string;
      overwrite?: boolean;
    }
  | {
      type: "list_files";
      path?: string;
    }
  | {
      type: "find_files";
      pattern?: string;
      path?: string;
      maxDepth?: number;
    }
  | {
      type: "file_info";
      path: string;
    }
  | {
      type: "search_files";
      query: string;
      path?: string;
      caseSensitive?: boolean;
      regex?: boolean;
      glob?: string;
    }
  | {
      type: "git_status";
    }
  | {
      type: "git_diff";
      staged?: boolean;
      path?: string;
    }
  | {
      type: "git_log";
      limit?: number;
      path?: string;
    }
  | {
      type: "git_show";
      ref: string;
      path?: string;
    }
  | {
      type: "git_blame";
      path: string;
      startLine?: number;
      endLine?: number;
    }
  | {
      type: "run_tests";
      target?: string;
    }
  | {
      type: "run_typecheck";
    }
  | {
      type: "shell";
      executable: string;
      args: string[];
      pty?: boolean;
    }
  | {
      type: "web_search";
      query: string;
    }
  | {
      type: "web_fetch";
      url: string;
    };

export type ToolError = {
  code:
    | "INVALID_TOOL_CALL"
    | "EDIT_TEXT_NOT_FOUND"
    | "EDIT_TEXT_NOT_UNIQUE"
    | "EDIT_OVERLAP"
    | "FILE_READ_FAILED"
    | "FILE_WRITE_FAILED"
    | "FILE_EDIT_FAILED"
    | "FILE_DELETE_FAILED"
    | "FILE_MOVE_FAILED"
    | "FILE_NOT_REGULAR"
    | "FILE_TOO_LARGE"
    | "DIRECTORY_READ_FAILED"
    | "DIRECTORY_CREATE_FAILED"
    | "SEARCH_FAILED"
    | "COMMAND_FAILED"
    | "SPAWN_FAILED"
    | "COMMAND_DENIED"
    | "COMMAND_APPROVAL_REQUIRED"
    | "COMMAND_CANCELLED"
    | "COMMAND_TIMED_OUT"
    | "CHECK_NOT_CONFIGURED"
    | "NOT_A_GIT_REPO"
    | "GIT_FAILED"
    | "WEB_SEARCH_DISABLED"
    | "WEB_SEARCH_FAILED"
    | "WEB_FETCH_FAILED"
    | "WEB_FETCH_URL_INVALID"
    | "PATH_OUTSIDE_WORKSPACE"
    | "PATH_BLOCKED"
    | "PATH_NOT_FOUND"
    | "PATH_ALREADY_EXISTS";
  message: string;
  details?: unknown;
};

export type ToolResult<T = unknown> =
  | {
      ok: true;
      output: T;
    }
  | {
      ok: false;
      error: ToolError;
    };

export type ValidationResult =
  | {
      ok: true;
      call: ToolCall;
    }
  | {
      ok: false;
      error: ToolError;
    };

export type WorkspacePathResult =
  | {
      ok: true;
      path: string;
    }
  | {
      ok: false;
      error: ToolError;
    };

function invalidToolCall(message: string): ValidationResult {
  return {
    ok: false,
    error: {
      code: "INVALID_TOOL_CALL",
      message,
    },
  };
}

/** Converts untrusted input into a typed tool call or a structured error. */
export function validateToolCall(input: unknown): ValidationResult {
  if (!isRecord(input)) {
    return invalidToolCall("Tool call must be an object");
  }

  if (typeof input.type !== "string") {
    return invalidToolCall("Tool call type must be a string");
  }

  switch (input.type) {
    case "read_file": {
      if (typeof input.path !== "string") {
        return invalidToolCall("read_file.path must be a string");
      }

      if (input.path.trim().length === 0) {
        return invalidToolCall("read_file.path must not be empty");
      }

      if (
        input.startLine !== undefined &&
        (typeof input.startLine !== "number" ||
          !Number.isInteger(input.startLine) ||
          input.startLine < 1)
      ) {
        return invalidToolCall(
          "read_file.startLine must be a positive integer when provided",
        );
      }

      if (
        input.endLine !== undefined &&
        (typeof input.endLine !== "number" ||
          !Number.isInteger(input.endLine) ||
          input.endLine < 1)
      ) {
        return invalidToolCall(
          "read_file.endLine must be a positive integer when provided",
        );
      }

      if (
        typeof input.startLine === "number" &&
        typeof input.endLine === "number" &&
        input.endLine < input.startLine
      ) {
        return invalidToolCall(
          "read_file.endLine must be greater than or equal to startLine",
        );
      }

      return {
        ok: true,
        call: {
          type: "read_file",
          path: input.path,
          ...(input.startLine === undefined
            ? {}
            : { startLine: input.startLine }),
          ...(input.endLine === undefined ? {} : { endLine: input.endLine }),
        },
      };
    }

    case "batch_read": {
      if (!Array.isArray(input.files)) {
        return invalidToolCall("batch_read.files must be an array");
      }

      if (input.files.length === 0) {
        return invalidToolCall("batch_read.files must not be empty");
      }

      if (input.files.length > MAX_BATCH_READ_FILES) {
        return invalidToolCall(
          `batch_read.files cannot exceed ${MAX_BATCH_READ_FILES} entries`,
        );
      }

      const files: BatchReadRequest[] = [];

      for (let index = 0; index < input.files.length; index += 1) {
        const entry: unknown = input.files[index];

        if (!isRecord(entry) || typeof entry.path !== "string") {
          return invalidToolCall(
            `batch_read.files[${index}] requires a string path`,
          );
        }

        if (
          entry.path.trim().length === 0 ||
          entry.path.length > MAX_ARGUMENT_CHARS ||
          entry.path.includes("\0")
        ) {
          return invalidToolCall(
            `batch_read.files[${index}].path must be a valid non-empty path`,
          );
        }

        if (
          entry.startLine !== undefined &&
          (typeof entry.startLine !== "number" ||
            !Number.isInteger(entry.startLine) ||
            entry.startLine < 1)
        ) {
          return invalidToolCall(
            `batch_read.files[${index}].startLine must be a positive integer when provided`,
          );
        }

        if (
          entry.endLine !== undefined &&
          (typeof entry.endLine !== "number" ||
            !Number.isInteger(entry.endLine) ||
            entry.endLine < 1)
        ) {
          return invalidToolCall(
            `batch_read.files[${index}].endLine must be a positive integer when provided`,
          );
        }

        if (
          typeof entry.startLine === "number" &&
          typeof entry.endLine === "number" &&
          entry.endLine < entry.startLine
        ) {
          return invalidToolCall(
            `batch_read.files[${index}].endLine must be greater than or equal to startLine`,
          );
        }

        files.push({
          path: entry.path,
          ...(entry.startLine === undefined
            ? {}
            : { startLine: entry.startLine }),
          ...(entry.endLine === undefined ? {} : { endLine: entry.endLine }),
        });
      }

      return {
        ok: true,
        call: {
          type: "batch_read",
          files,
        },
      };
    }

    case "write_file": {
      if (typeof input.path !== "string" || typeof input.content !== "string") {
        return invalidToolCall(
          "write_file requires string path and content",
        );
      }

      if (input.path.trim().length === 0) {
        return invalidToolCall("write_file.path must not be empty");
      }

      if (input.content.length > MAX_EDIT_TEXT_CHARS) {
        return invalidToolCall("write_file.content exceeds the allowed size");
      }

      return {
        ok: true,
        call: {
          type: "write_file",
          path: input.path,
          content: input.content,
        },
      };
    }

    case "edit_file": {
      if (
        typeof input.path !== "string" ||
        typeof input.oldText !== "string" ||
        typeof input.newText !== "string"
      ) {
        return invalidToolCall(
          "edit_file requires string path, oldText, and newText",
        );
      }

      if (input.path.trim().length === 0) {
        return invalidToolCall("edit_file.path must not be empty");
      }

      if (input.oldText.length === 0) {
        return invalidToolCall("edit_file.oldText must not be empty");
      }

      if (
        input.oldText.length > MAX_EDIT_TEXT_CHARS ||
        input.newText.length > MAX_EDIT_TEXT_CHARS
      ) {
        return invalidToolCall("Edit text exceeds the allowed size");
      }

      return {
        ok: true,
        call: {
          type: "edit_file",
          path: input.path,
          oldText: input.oldText,
          newText: input.newText,
        },
      };
    }

    case "multi_edit_file": {
      if (typeof input.path !== "string") {
        return invalidToolCall("multi_edit_file.path must be a string");
      }

      if (
        input.path.trim().length === 0 ||
        input.path.length > MAX_ARGUMENT_CHARS ||
        input.path.includes("\0")
      ) {
        return invalidToolCall(
          "multi_edit_file.path must be a valid non-empty path",
        );
      }

      if (!Array.isArray(input.edits)) {
        return invalidToolCall("multi_edit_file.edits must be an array");
      }

      if (input.edits.length === 0) {
        return invalidToolCall("multi_edit_file.edits must not be empty");
      }

      if (input.edits.length > MAX_MULTI_EDITS) {
        return invalidToolCall(
          `multi_edit_file.edits cannot exceed ${MAX_MULTI_EDITS} entries`,
        );
      }

      const edits: FileTextEdit[] = [];
      let totalOldChars = 0;
      let totalNewChars = 0;

      for (let index = 0; index < input.edits.length; index += 1) {
        const entry: unknown = input.edits[index];

        if (
          !isRecord(entry) ||
          typeof entry.oldText !== "string" ||
          typeof entry.newText !== "string"
        ) {
          return invalidToolCall(
            `multi_edit_file.edits[${index}] requires string oldText and newText`,
          );
        }

        if (entry.oldText.length === 0) {
          return invalidToolCall(
            `multi_edit_file.edits[${index}].oldText must not be empty`,
          );
        }

        if (
          entry.oldText.length > MAX_EDIT_TEXT_CHARS ||
          entry.newText.length > MAX_EDIT_TEXT_CHARS
        ) {
          return invalidToolCall("Edit text exceeds the allowed size");
        }

        totalOldChars += entry.oldText.length;
        totalNewChars += entry.newText.length;

        if (
          totalOldChars > MAX_EDIT_TEXT_CHARS ||
          totalNewChars > MAX_EDIT_TEXT_CHARS
        ) {
          return invalidToolCall("Combined edit text exceeds the allowed size");
        }

        edits.push({
          oldText: entry.oldText,
          newText: entry.newText,
        });
      }

      return {
        ok: true,
        call: {
          type: "multi_edit_file",
          path: input.path,
          edits,
        },
      };
    }

    case "delete_file": {
      if (typeof input.path !== "string") {
        return invalidToolCall("delete_file.path must be a string");
      }

      if (input.path.trim().length === 0) {
        return invalidToolCall("delete_file.path must not be empty");
      }

      return {
        ok: true,
        call: {
          type: "delete_file",
          path: input.path,
        },
      };
    }

    case "create_directory": {
      if (typeof input.path !== "string") {
        return invalidToolCall("create_directory.path must be a string");
      }

      if (
        input.path.trim().length === 0 ||
        input.path.length > MAX_ARGUMENT_CHARS ||
        input.path.includes("\0")
      ) {
        return invalidToolCall("create_directory.path must be a valid non-empty path");
      }

      return {
        ok: true,
        call: {
          type: "create_directory",
          path: input.path,
        },
      };
    }

    case "move_file": {
      if (typeof input.from !== "string" || typeof input.to !== "string") {
        return invalidToolCall("move_file requires string from and to paths");
      }

      if (
        input.from.trim().length === 0 ||
        input.from.length > MAX_ARGUMENT_CHARS ||
        input.from.includes("\0")
      ) {
        return invalidToolCall("move_file.from must be a valid non-empty path");
      }

      if (
        input.to.trim().length === 0 ||
        input.to.length > MAX_ARGUMENT_CHARS ||
        input.to.includes("\0")
      ) {
        return invalidToolCall("move_file.to must be a valid non-empty path");
      }

      if (
        input.overwrite !== undefined &&
        typeof input.overwrite !== "boolean"
      ) {
        return invalidToolCall("move_file.overwrite must be a boolean when provided");
      }

      return {
        ok: true,
        call: {
          type: "move_file",
          from: input.from,
          to: input.to,
          ...(input.overwrite === undefined
            ? {}
            : { overwrite: input.overwrite }),
        },
      };
    }

    case "list_files": {
      if (input.path !== undefined && typeof input.path !== "string") {
        return invalidToolCall("list_files.path must be a string when provided");
      }

      if (typeof input.path === "string" && input.path.trim().length === 0) {
        return invalidToolCall("list_files.path must not be empty");
      }

      return {
        ok: true,
        call: {
          type: "list_files",
          ...(input.path === undefined ? {} : { path: input.path }),
        },
      };
    }

    case "find_files": {
      if (input.pattern !== undefined && typeof input.pattern !== "string") {
        return invalidToolCall(
          "find_files.pattern must be a string when provided",
        );
      }

      if (
        typeof input.pattern === "string" &&
        (input.pattern.trim().length === 0 ||
          input.pattern.length > MAX_GLOB_PATTERN_CHARS ||
          input.pattern.includes("\0"))
      ) {
        return invalidToolCall(
          `find_files.pattern must be between 1 and ${MAX_GLOB_PATTERN_CHARS} characters`,
        );
      }

      if (input.path !== undefined && typeof input.path !== "string") {
        return invalidToolCall("find_files.path must be a string when provided");
      }

      if (typeof input.path === "string" && input.path.trim().length === 0) {
        return invalidToolCall("find_files.path must not be empty");
      }

      if (
        input.maxDepth !== undefined &&
        (typeof input.maxDepth !== "number" ||
          !Number.isInteger(input.maxDepth) ||
          input.maxDepth < 0 ||
          input.maxDepth > MAX_FIND_DEPTH)
      ) {
        return invalidToolCall(
          `find_files.maxDepth must be an integer between 0 and ${MAX_FIND_DEPTH}`,
        );
      }

      return {
        ok: true,
        call: {
          type: "find_files",
          ...(input.pattern === undefined ? {} : { pattern: input.pattern }),
          ...(input.path === undefined ? {} : { path: input.path }),
          ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
        },
      };
    }

    case "file_info": {
      if (typeof input.path !== "string") {
        return invalidToolCall("file_info.path must be a string");
      }

      if (
        input.path.trim().length === 0 ||
        input.path.length > MAX_ARGUMENT_CHARS ||
        input.path.includes("\0")
      ) {
        return invalidToolCall("file_info.path must be a valid non-empty path");
      }

      return {
        ok: true,
        call: {
          type: "file_info",
          path: input.path,
        },
      };
    }

    case "search_files": {
      if (typeof input.query !== "string") {
        return invalidToolCall("search_files.query must be a string");
      }

      if (
        input.query.trim().length < 1 ||
        input.query.length > MAX_SEARCH_QUERY_CHARS
      ) {
        return invalidToolCall(
          `search_files.query must be between 1 and ${MAX_SEARCH_QUERY_CHARS} characters`,
        );
      }

      if (input.path !== undefined && typeof input.path !== "string") {
        return invalidToolCall("search_files.path must be a string when provided");
      }

      if (typeof input.path === "string" && input.path.trim().length === 0) {
        return invalidToolCall("search_files.path must not be empty");
      }

      if (
        input.caseSensitive !== undefined &&
        typeof input.caseSensitive !== "boolean"
      ) {
        return invalidToolCall(
          "search_files.caseSensitive must be a boolean when provided",
        );
      }

      if (input.regex !== undefined && typeof input.regex !== "boolean") {
        return invalidToolCall(
          "search_files.regex must be a boolean when provided",
        );
      }

      if (input.regex === true) {
        try {
          new RegExp(input.query, input.caseSensitive === false ? "i" : "");
        } catch {
          return invalidToolCall(
            "search_files.query is not a valid regular expression",
          );
        }
      }

      if (input.glob !== undefined && typeof input.glob !== "string") {
        return invalidToolCall("search_files.glob must be a string when provided");
      }

      if (
        typeof input.glob === "string" &&
        (input.glob.trim().length === 0 ||
          input.glob.length > MAX_GLOB_PATTERN_CHARS ||
          input.glob.includes("\0"))
      ) {
        return invalidToolCall(
          `search_files.glob must be between 1 and ${MAX_GLOB_PATTERN_CHARS} characters`,
        );
      }

      return {
        ok: true,
        call: {
          type: "search_files",
          query: input.query,
          ...(input.path === undefined ? {} : { path: input.path }),
          ...(input.caseSensitive === undefined
            ? {}
            : { caseSensitive: input.caseSensitive }),
          ...(input.regex === undefined ? {} : { regex: input.regex }),
          ...(input.glob === undefined ? {} : { glob: input.glob }),
        },
      };
    }

    case "git_status": {
      return {
        ok: true,
        call: {
          type: "git_status",
        },
      };
    }

    case "git_diff": {
      if (input.staged !== undefined && typeof input.staged !== "boolean") {
        return invalidToolCall("git_diff.staged must be a boolean when provided");
      }

      if (input.path !== undefined && typeof input.path !== "string") {
        return invalidToolCall("git_diff.path must be a string when provided");
      }

      if (typeof input.path === "string" && input.path.trim().length === 0) {
        return invalidToolCall("git_diff.path must not be empty");
      }

      if (
        typeof input.path === "string" &&
        (input.path.length > MAX_ARGUMENT_CHARS || input.path.includes("\0"))
      ) {
        return invalidToolCall("git_diff.path is invalid");
      }

      return {
        ok: true,
        call: {
          type: "git_diff",
          ...(input.staged === undefined ? {} : { staged: input.staged }),
          ...(input.path === undefined ? {} : { path: input.path }),
        },
      };
    }

    case "git_log": {
      if (
        input.limit !== undefined &&
        (typeof input.limit !== "number" ||
          !Number.isInteger(input.limit) ||
          input.limit < 1 ||
          input.limit > MAX_GIT_LOG_LIMIT)
      ) {
        return invalidToolCall(
          `git_log.limit must be an integer between 1 and ${MAX_GIT_LOG_LIMIT}`,
        );
      }

      if (input.path !== undefined && typeof input.path !== "string") {
        return invalidToolCall("git_log.path must be a string when provided");
      }

      if (typeof input.path === "string" && input.path.trim().length === 0) {
        return invalidToolCall("git_log.path must not be empty");
      }

      if (
        typeof input.path === "string" &&
        (input.path.length > MAX_ARGUMENT_CHARS || input.path.includes("\0"))
      ) {
        return invalidToolCall("git_log.path is invalid");
      }

      return {
        ok: true,
        call: {
          type: "git_log",
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.path === undefined ? {} : { path: input.path }),
        },
      };
    }

    case "git_show": {
      if (typeof input.ref !== "string") {
        return invalidToolCall("git_show.ref must be a string");
      }

      const trimmedRef = input.ref.trim();
      if (
        trimmedRef.length === 0 ||
        trimmedRef.length > MAX_GIT_REF_CHARS ||
        trimmedRef !== input.ref ||
        trimmedRef.startsWith("-") ||
        /[\s:\0]/.test(trimmedRef)
      ) {
        return invalidToolCall(
          "git_show.ref must be a valid non-empty Git revision without whitespace, ':', or leading '-'",
        );
      }

      if (input.path !== undefined && typeof input.path !== "string") {
        return invalidToolCall("git_show.path must be a string when provided");
      }

      if (typeof input.path === "string" && input.path.trim().length === 0) {
        return invalidToolCall("git_show.path must not be empty");
      }

      if (
        typeof input.path === "string" &&
        (input.path.length > MAX_ARGUMENT_CHARS || input.path.includes("\0"))
      ) {
        return invalidToolCall("git_show.path is invalid");
      }

      return {
        ok: true,
        call: {
          type: "git_show",
          ref: trimmedRef,
          ...(input.path === undefined ? {} : { path: input.path }),
        },
      };
    }

    case "git_blame": {
      if (typeof input.path !== "string") {
        return invalidToolCall("git_blame.path must be a string");
      }

      if (
        input.path.trim().length === 0 ||
        input.path.length > MAX_ARGUMENT_CHARS ||
        input.path.includes("\0")
      ) {
        return invalidToolCall("git_blame.path must be a valid non-empty path");
      }

      if (
        input.startLine !== undefined &&
        (typeof input.startLine !== "number" ||
          !Number.isInteger(input.startLine) ||
          input.startLine < 1)
      ) {
        return invalidToolCall(
          "git_blame.startLine must be a positive integer when provided",
        );
      }

      if (
        input.endLine !== undefined &&
        (typeof input.endLine !== "number" ||
          !Number.isInteger(input.endLine) ||
          input.endLine < 1)
      ) {
        return invalidToolCall(
          "git_blame.endLine must be a positive integer when provided",
        );
      }

      if (
        input.startLine !== undefined &&
        input.endLine !== undefined &&
        input.endLine < input.startLine
      ) {
        return invalidToolCall(
          "git_blame.endLine must be greater than or equal to startLine",
        );
      }

      return {
        ok: true,
        call: {
          type: "git_blame",
          path: input.path,
          ...(input.startLine === undefined
            ? {}
            : { startLine: input.startLine }),
          ...(input.endLine === undefined ? {} : { endLine: input.endLine }),
        },
      };
    }

    case "run_tests": {
      if (input.target !== undefined && typeof input.target !== "string") {
        return invalidToolCall("run_tests.target must be a string when provided");
      }

      if (
        typeof input.target === "string" &&
        (input.target.trim().length === 0 ||
          input.target.length > MAX_ARGUMENT_CHARS ||
          input.target.includes("\0") ||
          input.target.trimStart().startsWith("-"))
      ) {
        return invalidToolCall(
          "run_tests.target must be a valid workspace-relative path and must not start with '-'",
        );
      }

      return {
        ok: true,
        call: {
          type: "run_tests",
          ...(input.target === undefined ? {} : { target: input.target }),
        },
      };
    }

    case "run_typecheck": {
      return {
        ok: true,
        call: {
          type: "run_typecheck",
        },
      };
    }

    case "shell": {
      if (
        typeof input.executable !== "string" ||
        !Array.isArray(input.args) ||
        !input.args.every((argument) => typeof argument === "string")
      ) {
        return invalidToolCall(
          "shell requires an executable string and string[] args",
        );
      }

      if (input.executable.trim().length === 0) {
        return invalidToolCall("shell.executable must not be empty");
      }

      if (input.args.length > MAX_TOOL_ARGUMENTS) {
        return invalidToolCall("shell has too many arguments");
      }

      if (input.args.some((argument) => argument.length > MAX_ARGUMENT_CHARS)) {
        return invalidToolCall("A shell argument exceeds the allowed size");
      }

      if (input.pty !== undefined && typeof input.pty !== "boolean") {
        return invalidToolCall("shell.pty must be a boolean when provided");
      }

      return {
        ok: true,
        call: {
          type: "shell",
          executable: input.executable,
          args: input.args,
          ...(input.pty === undefined ? {} : { pty: input.pty }),
        },
      };
    }

    case "web_search": {
      if (typeof input.query !== "string") {
        return invalidToolCall("web_search.query must be a string");
      }

      if (input.query.trim().length < 2) {
        return invalidToolCall("web_search.query must be at least 2 characters");
      }

      if (input.query.length > 500) {
        return invalidToolCall("web_search.query is too long");
      }

      return {
        ok: true,
        call: {
          type: "web_search",
          query: input.query.trim(),
        },
      };
    }

    case "web_fetch": {
      if (typeof input.url !== "string") {
        return invalidToolCall("web_fetch.url must be a string");
      }

      if (input.url.length === 0 || input.url.length > 2_048) {
        return invalidToolCall("web_fetch.url must be between 1 and 2048 characters");
      }

      const urlValidation = validateWebFetchUrl(input.url);

      if (!urlValidation.ok) {
        return {
          ok: false,
          error: {
            code: "WEB_FETCH_URL_INVALID",
            message: urlValidation.message,
          },
        };
      }

      return {
        ok: true,
        call: {
          type: "web_fetch",
          url: input.url,
        },
      };
    }

    default:
      return invalidToolCall(`Unknown tool type: ${input.type}`);
  }
}
