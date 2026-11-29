import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import {
  COMMAND_TIMEOUT_MS,
  executeCommand,
  type CommandResult,
} from "../execution/command.ts";
import {
  runProjectTests,
  runProjectTypecheck,
} from "../execution/project-checks.ts";
import {
  runGitBlame,
  runGitDiff,
  runGitLog,
  runGitShow,
  runGitStatus,
} from "../git/operations.ts";
import { getErrorMessage } from "../shared/runtime.ts";
import {
  type ToolCall,
  type ToolError,
  type ToolResult,
  validateToolCall,
} from "./contracts.ts";
import { validateShellPolicy } from "../permissions/shell-policy.ts";
import {
  ShellApprovalController,
  type ShellExecutionMode,
} from "../permissions/shell-approval.ts";
import {
  checkRegularFile,
  DEFAULT_IGNORED_DIRECTORIES,
  matchesWorkspaceGlob,
  MAX_FILE_BYTES,
  resolveWorkspaceDirectory,
  resolveWorkspaceDirectoryForCreate,
  resolveWorkspaceFile,
  resolveWorkspaceFileForWrite,
} from "../workspace/files.ts";
import { MAX_FIND_DEPTH } from "./contracts.ts";
import type { SearchProvider } from "../web/provider.ts";

const MAX_LIST_ENTRIES = 500;
const MAX_FIND_ENTRIES = 500;
const MAX_READ_RANGE_LINES = 500;
const MAX_BATCH_READ_TOTAL_CHARS = 150_000;
const MAX_SEARCH_MATCHES = 200;
const MAX_SEARCH_OUTPUT_CHARS = 50_000;

type ListedFile = {
  path: string;
  type: "file" | "directory" | "symlink";
};

type SearchMatch = {
  path: string;
  line: number;
  text: string;
};

export type ToolExecutionOptions = {
  onActivity?: (activity: ToolExecutionActivity) => void | Promise<void>;
  shellApproval?: ShellApprovalController;
  shellMode?: ShellExecutionMode;
  webSearchProvider?: SearchProvider;
};

export type ToolExecutionActivity = {
  phase: "waiting_for_approval" | "executing_tool";
  message: string;
};

async function emitToolActivity(
  options: ToolExecutionOptions,
  activity: ToolExecutionActivity,
): Promise<void> {
  try {
    await options.onActivity?.(activity);
  } catch {
    // Activity reporting must not change the tool's execution result.
  }
}

type ReadFileRangeResult = {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
  truncated: boolean;
};

type FileInfoResult = {
  path: string;
  type: "file" | "directory" | "other";
  isSymlink: boolean;
  sizeBytes: number;
  modifiedAt: string;
  readableByReadFile: boolean;
  lineCount: number | null;
  isBinary: boolean | null;
};

type BatchReadEntryResult =
  | {
      path: string;
      ok: true;
      content: string;
      startLine?: number;
      endLine?: number;
      totalLines?: number;
      truncated: boolean;
    }
  | {
      path: string;
      ok: false;
      error: ToolError;
    };

type BatchReadResult = {
  results: BatchReadEntryResult[];
  totalChars: number;
  truncated: boolean;
};

function splitFileLines(content: string): string[] {
  if (content.length === 0) {
    return [];
  }

  const lines = content.split(/\r?\n/);

  if (lines.at(-1) === "") {
    lines.pop();
  }

  return lines;
}

async function executeFileInfo(
  call: Extract<ToolCall, { type: "file_info" }>,
  workspaceRoot: string,
): Promise<ToolResult<FileInfoResult>> {
  const resolvedPath = await resolveWorkspaceFile(workspaceRoot, call.path);

  if (!resolvedPath.ok) {
    return resolvedPath;
  }

  try {
    const candidatePath = resolve(workspaceRoot, call.path);
    const [linkMetadata, targetMetadata] = await Promise.all([
      lstat(candidatePath),
      stat(resolvedPath.path),
    ]);

    const type: FileInfoResult["type"] = targetMetadata.isFile()
      ? "file"
      : targetMetadata.isDirectory()
        ? "directory"
        : "other";
    const sizeBytes = targetMetadata.size;
    const readableByReadFile = type === "file" && sizeBytes <= MAX_FILE_BYTES;
    let lineCount: number | null = null;
    let isBinary: boolean | null = null;

    if (readableByReadFile) {
      const buffer = await readFile(resolvedPath.path);
      isBinary = buffer.includes(0);

      if (!isBinary) {
        lineCount = splitFileLines(buffer.toString("utf8")).length;
      }
    }

    return {
      ok: true,
      output: {
        path: call.path,
        type,
        isSymlink: linkMetadata.isSymbolicLink(),
        sizeBytes,
        modifiedAt: targetMetadata.mtime.toISOString(),
        readableByReadFile,
        lineCount,
        isBinary,
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "FILE_READ_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeReadFile(
  call: Extract<ToolCall, { type: "read_file" }>,
  workspaceRoot: string,
): Promise<ToolResult<string | ReadFileRangeResult>> {
  const resolvedPath = await resolveWorkspaceFile(workspaceRoot, call.path);

  if (!resolvedPath.ok) {
    return resolvedPath;
  }

  const fileCheck = await checkRegularFile(resolvedPath.path);

  if (!fileCheck.ok) {
    return fileCheck;
  }

  try {
    const content = await readFile(resolvedPath.path, "utf8");

    if (call.startLine === undefined && call.endLine === undefined) {
      return {
        ok: true,
        output: content,
      };
    }

    const lines = splitFileLines(content);
    const totalLines = lines.length;
    const requestedStart = call.startLine ?? 1;
    const requestedEnd = call.endLine ?? totalLines;
    const cappedEnd = Math.min(
      requestedEnd,
      totalLines,
      requestedStart + MAX_READ_RANGE_LINES - 1,
    );
    const truncated = cappedEnd < Math.min(requestedEnd, totalLines);
    const sliced =
      requestedStart > totalLines
        ? []
        : lines.slice(requestedStart - 1, cappedEnd);

    return {
      ok: true,
      output: {
        path: call.path,
        startLine: requestedStart,
        endLine:
          sliced.length === 0 ? requestedStart - 1 : requestedStart + sliced.length - 1,
        totalLines,
        content: sliced.join("\n"),
        truncated,
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "FILE_READ_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeBatchRead(
  call: Extract<ToolCall, { type: "batch_read" }>,
  workspaceRoot: string,
  totalCharLimit = MAX_BATCH_READ_TOTAL_CHARS,
): Promise<ToolResult<BatchReadResult>> {
  const rawResults = await Promise.all(
    call.files.map((file) =>
      executeReadFile(
        {
          type: "read_file",
          path: file.path,
          ...(file.startLine === undefined
            ? {}
            : { startLine: file.startLine }),
          ...(file.endLine === undefined ? {} : { endLine: file.endLine }),
        },
        workspaceRoot,
      ),
    ),
  );

  let remainingChars = totalCharLimit;
  let totalChars = 0;
  let batchTruncated = false;
  const results: BatchReadEntryResult[] = [];

  for (let index = 0; index < call.files.length; index += 1) {
    const request = call.files[index]!;
    const readResult = rawResults[index]!;

    if (!readResult.ok) {
      results.push({
        path: request.path,
        ok: false,
        error: readResult.error,
      });
      continue;
    }

    const output = readResult.output;
    const rangeOutput = typeof output === "string" ? null : output;
    let content = typeof output === "string" ? output : output.content;
    let entryTruncated = rangeOutput === null ? false : rangeOutput.truncated;

    if (content.length > remainingChars) {
      content = content.slice(0, remainingChars);
      entryTruncated = true;
      batchTruncated = true;
    } else if (entryTruncated) {
      batchTruncated = true;
    }

    remainingChars -= content.length;
    totalChars += content.length;

    results.push({
      path: request.path,
      ok: true,
      content,
      ...(rangeOutput === null
        ? {}
        : {
            startLine: rangeOutput.startLine,
            endLine: rangeOutput.endLine,
            totalLines: rangeOutput.totalLines,
          }),
      truncated: entryTruncated,
    });
  }

  return {
    ok: true,
    output: {
      results,
      totalChars,
      truncated: batchTruncated,
    },
  };
}

async function executeWriteFile(
  call: Extract<ToolCall, { type: "write_file" }>,
  workspaceRoot: string,
): Promise<ToolResult<{ path: string; bytes: number; created: boolean }>> {
  const resolvedPath = await resolveWorkspaceFileForWrite(
    workspaceRoot,
    call.path,
  );

  if (!resolvedPath.ok) {
    return resolvedPath;
  }

  const bytes = Buffer.byteLength(call.content, "utf8");

  if (bytes > MAX_FILE_BYTES) {
    return {
      ok: false,
      error: {
        code: "FILE_TOO_LARGE",
        message: `Written file would exceed ${MAX_FILE_BYTES} bytes`,
      },
    };
  }

  let created = true;

  try {
    const metadata = await lstat(resolvedPath.path);
    created = false;

    if (!metadata.isFile()) {
      return {
        ok: false,
        error: {
          code: "FILE_NOT_REGULAR",
          message: "File is not regular",
        },
      };
    }
  } catch {
    // A missing file is the create case.
  }

  try {
    await writeFile(resolvedPath.path, call.content, "utf8");

    return {
      ok: true,
      output: { path: call.path, bytes, created },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "FILE_WRITE_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeEditFile(
  call: Extract<ToolCall, { type: "edit_file" }>,
  workspaceRoot: string,
): Promise<ToolResult<{ path: string }>> {
  const resolvedPath = await resolveWorkspaceFile(workspaceRoot, call.path);

  if (!resolvedPath.ok) {
    return resolvedPath;
  }

  const fileCheck = await checkRegularFile(resolvedPath.path);

  if (!fileCheck.ok) {
    return fileCheck;
  }

  try {
    const content = await readFile(resolvedPath.path, "utf8");
    const firstMatch = content.indexOf(call.oldText);

    if (firstMatch === -1) {
      return {
        ok: false,
        error: {
          code: "EDIT_TEXT_NOT_FOUND",
          message: "oldText was not found in the file",
        },
      };
    }

    const secondMatch = content.indexOf(
      call.oldText,
      firstMatch + call.oldText.length,
    );

    if (secondMatch !== -1) {
      return {
        ok: false,
        error: {
          code: "EDIT_TEXT_NOT_UNIQUE",
          message:
            "oldText occurs more than once; provide more surrounding context",
        },
      };
    }

    const updatedContent =
      content.slice(0, firstMatch) +
      call.newText +
      content.slice(firstMatch + call.oldText.length);

    if (Buffer.byteLength(updatedContent, "utf8") > MAX_FILE_BYTES) {
      return {
        ok: false,
        error: {
          code: "FILE_TOO_LARGE",
          message: `Edited file would exceed ${MAX_FILE_BYTES} bytes`,
        },
      };
    }

    await writeFile(resolvedPath.path, updatedContent, "utf8");

    return {
      ok: true,
      output: {
        path: call.path,
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "FILE_EDIT_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeMultiEditFile(
  call: Extract<ToolCall, { type: "multi_edit_file" }>,
  workspaceRoot: string,
): Promise<ToolResult<{ path: string; appliedEdits: number }>> {
  const resolvedPath = await resolveWorkspaceFile(workspaceRoot, call.path);

  if (!resolvedPath.ok) {
    return resolvedPath;
  }

  const fileCheck = await checkRegularFile(resolvedPath.path);

  if (!fileCheck.ok) {
    return fileCheck;
  }

  try {
    const content = await readFile(resolvedPath.path, "utf8");
    const matchedEdits: Array<{
      index: number;
      start: number;
      end: number;
      newText: string;
    }> = [];

    for (let index = 0; index < call.edits.length; index += 1) {
      const edit = call.edits[index]!;
      const firstMatch = content.indexOf(edit.oldText);

      if (firstMatch === -1) {
        return {
          ok: false,
          error: {
            code: "EDIT_TEXT_NOT_FOUND",
            message: `edits[${index}].oldText was not found in the file`,
            details: { editIndex: index },
          },
        };
      }

      const secondMatch = content.indexOf(
        edit.oldText,
        firstMatch + edit.oldText.length,
      );

      if (secondMatch !== -1) {
        return {
          ok: false,
          error: {
            code: "EDIT_TEXT_NOT_UNIQUE",
            message: `edits[${index}].oldText occurs more than once; provide more surrounding context`,
            details: { editIndex: index },
          },
        };
      }

      matchedEdits.push({
        index,
        start: firstMatch,
        end: firstMatch + edit.oldText.length,
        newText: edit.newText,
      });
    }

    const sortedByStart = [...matchedEdits].sort((a, b) => a.start - b.start);

    for (let index = 1; index < sortedByStart.length; index += 1) {
      const previous = sortedByStart[index - 1]!;
      const current = sortedByStart[index]!;

      if (previous.end > current.start) {
        return {
          ok: false,
          error: {
            code: "EDIT_OVERLAP",
            message: `edits[${previous.index}] and edits[${current.index}] overlap in the file`,
            details: {
              editIndices: [previous.index, current.index],
            },
          },
        };
      }
    }

    let updatedContent = content;

    for (let index = sortedByStart.length - 1; index >= 0; index -= 1) {
      const edit = sortedByStart[index]!;
      updatedContent =
        updatedContent.slice(0, edit.start) +
        edit.newText +
        updatedContent.slice(edit.end);
    }

    if (Buffer.byteLength(updatedContent, "utf8") > MAX_FILE_BYTES) {
      return {
        ok: false,
        error: {
          code: "FILE_TOO_LARGE",
          message: `Edited file would exceed ${MAX_FILE_BYTES} bytes`,
        },
      };
    }

    await writeFile(resolvedPath.path, updatedContent, "utf8");

    return {
      ok: true,
      output: {
        path: call.path,
        appliedEdits: call.edits.length,
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "FILE_EDIT_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeDeleteFile(
  call: Extract<ToolCall, { type: "delete_file" }>,
  workspaceRoot: string,
): Promise<ToolResult<{ path: string }>> {
  const resolvedPath = await resolveWorkspaceFileForWrite(
    workspaceRoot,
    call.path,
  );

  if (!resolvedPath.ok) {
    return resolvedPath;
  }

  try {
    const metadata = await lstat(resolvedPath.path);

    if (!metadata.isFile()) {
      return {
        ok: false,
        error: {
          code: "FILE_NOT_REGULAR",
          message: "File is not regular",
        },
      };
    }

    await unlink(resolvedPath.path);

    return {
      ok: true,
      output: { path: call.path },
    };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return {
        ok: false,
        error: {
          code: "PATH_NOT_FOUND",
          message: "Workspace file does not exist",
        },
      };
    }

    return {
      ok: false,
      error: {
        code: "FILE_DELETE_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeCreateDirectory(
  call: Extract<ToolCall, { type: "create_directory" }>,
  workspaceRoot: string,
): Promise<ToolResult<{ path: string; created: boolean }>> {
  const resolved = await resolveWorkspaceDirectoryForCreate(
    workspaceRoot,
    call.path,
  );

  if (!resolved.ok) {
    return resolved;
  }

  if (resolved.existed) {
    return {
      ok: true,
      output: { path: call.path, created: false },
    };
  }

  try {
    await mkdir(resolved.path, { recursive: true });

    return {
      ok: true,
      output: { path: call.path, created: true },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "DIRECTORY_CREATE_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeMoveFile(
  call: Extract<ToolCall, { type: "move_file" }>,
  workspaceRoot: string,
): Promise<ToolResult<{ from: string; to: string; overwritten: boolean }>> {
  const resolvedFrom = await resolveWorkspaceFile(workspaceRoot, call.from);

  if (!resolvedFrom.ok) {
    return resolvedFrom;
  }

  const sourceCandidate = resolve(workspaceRoot, call.from);

  try {
    const sourceMeta = await lstat(sourceCandidate);

    if (!sourceMeta.isFile()) {
      return {
        ok: false,
        error: {
          code: "FILE_NOT_REGULAR",
          message: "Source path is not a regular file",
        },
      };
    }
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "FILE_MOVE_FAILED",
        message: getErrorMessage(error),
      },
    };
  }

  const resolvedTo = await resolveWorkspaceFileForWrite(workspaceRoot, call.to);

  if (!resolvedTo.ok) {
    return resolvedTo;
  }

  if (sourceCandidate === resolvedTo.path) {
    return {
      ok: true,
      output: { from: call.from, to: call.to, overwritten: false },
    };
  }

  try {
    const parentStats = await stat(dirname(resolvedTo.path));

    if (!parentStats.isDirectory()) {
      return {
        ok: false,
        error: {
          code: "FILE_NOT_REGULAR",
          message: "Destination parent is not a directory",
        },
      };
    }
  } catch {
    return {
      ok: false,
      error: {
        code: "PATH_NOT_FOUND",
        message:
          "Destination parent directory does not exist; create it first with create_directory",
      },
    };
  }

  let destinationExisted = false;

  try {
    const destMeta = await lstat(resolvedTo.path);
    destinationExisted = true;

    if (!destMeta.isFile()) {
      return {
        ok: false,
        error: {
          code: "FILE_NOT_REGULAR",
          message: "Destination path is not a regular file",
        },
      };
    }

    if (call.overwrite !== true) {
      return {
        ok: false,
        error: {
          code: "PATH_ALREADY_EXISTS",
          message:
            "Destination file already exists; pass overwrite: true to replace it",
        },
      };
    }
  } catch {
    // Missing destination is the standard move case.
  }

  try {
    await rename(sourceCandidate, resolvedTo.path);

    return {
      ok: true,
      output: {
        from: call.from,
        to: call.to,
        overwritten: destinationExisted,
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "FILE_MOVE_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

function workspaceRelativePath(workspaceRoot: string, filePath: string): string {
  const value = relative(workspaceRoot, filePath).replaceAll("\\", "/");
  return value.length === 0 ? "." : value;
}

async function executeListFiles(
  call: Extract<ToolCall, { type: "list_files" }>,
  workspaceRoot: string,
): Promise<ToolResult<{ path: string; entries: ListedFile[]; truncated: boolean }>> {
  const resolvedDirectory = await resolveWorkspaceDirectory(
    workspaceRoot,
    call.path,
  );

  if (!resolvedDirectory.ok) {
    return resolvedDirectory;
  }

  try {
    const directoryEntries = await readdir(resolvedDirectory.path, {
      withFileTypes: true,
    });
    const entries: ListedFile[] = [];

    for (const entry of directoryEntries.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      if (entries.length >= MAX_LIST_ENTRIES) {
        break;
      }

      const entryPath = resolve(resolvedDirectory.path, entry.name);
      const relativeEntryPath = workspaceRelativePath(workspaceRoot, entryPath);
      const safetyCheck = await resolveWorkspaceFile(
        workspaceRoot,
        relativeEntryPath,
      );

      if (!safetyCheck.ok) {
        continue;
      }

      const type = entry.isSymbolicLink()
        ? "symlink"
        : entry.isDirectory()
          ? "directory"
          : entry.isFile()
            ? "file"
            : undefined;

      if (type !== undefined) {
        entries.push({ path: relativeEntryPath, type });
      }
    }

    return {
      ok: true,
      output: {
        path: call.path ?? ".",
        entries,
        truncated: directoryEntries.length > MAX_LIST_ENTRIES,
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "DIRECTORY_READ_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeFindFiles(
  call: Extract<ToolCall, { type: "find_files" }>,
  workspaceRoot: string,
): Promise<
  ToolResult<{
    path: string;
    pattern?: string;
    entries: string[];
    truncated: boolean;
  }>
> {
  const resolvedDirectory = await resolveWorkspaceDirectory(
    workspaceRoot,
    call.path,
  );

  if (!resolvedDirectory.ok) {
    return resolvedDirectory;
  }

  const maxDepth = call.maxDepth ?? MAX_FIND_DEPTH;
  const entries: string[] = [];
  const visitedDirectories = new Set<string>([resolvedDirectory.path]);
  let truncated = false;

  async function visit(directoryPath: string, depth: number): Promise<void> {
    if (entries.length >= MAX_FIND_ENTRIES || truncated) {
      truncated = true;
      return;
    }

    const directoryEntries = await readdir(directoryPath, {
      withFileTypes: true,
    });

    for (const entry of directoryEntries.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      if (entries.length >= MAX_FIND_ENTRIES || truncated) {
        truncated = true;
        return;
      }

      if (DEFAULT_IGNORED_DIRECTORIES.has(entry.name)) {
        continue;
      }

      const entryPath = resolve(directoryPath, entry.name);
      const relativeEntryPath = workspaceRelativePath(workspaceRoot, entryPath);
      const safetyCheck = await resolveWorkspaceFile(
        workspaceRoot,
        relativeEntryPath,
      );

      if (!safetyCheck.ok) {
        continue;
      }

      if (entry.isDirectory()) {
        if (depth >= maxDepth || visitedDirectories.has(safetyCheck.path)) {
          continue;
        }

        visitedDirectories.add(safetyCheck.path);
        await visit(entryPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (
        call.pattern !== undefined &&
        !matchesWorkspaceGlob(relativeEntryPath, call.pattern)
      ) {
        continue;
      }

      entries.push(relativeEntryPath);
    }
  }

  try {
    await visit(resolvedDirectory.path, 0);

    return {
      ok: true,
      output: {
        path: call.path ?? ".",
        ...(call.pattern === undefined ? {} : { pattern: call.pattern }),
        entries,
        truncated,
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "DIRECTORY_READ_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeSearchFiles(
  call: Extract<ToolCall, { type: "search_files" }>,
  workspaceRoot: string,
): Promise<ToolResult<{ query: string; matches: SearchMatch[]; truncated: boolean }>> {
  const resolvedDirectory = await resolveWorkspaceDirectory(
    workspaceRoot,
    call.path,
  );

  if (!resolvedDirectory.ok) {
    return resolvedDirectory;
  }

  const caseSensitive = call.caseSensitive ?? true;
  const matcher =
    call.regex === true
      ? new RegExp(call.query, caseSensitive ? "" : "i")
      : undefined;
  const normalizedQuery = caseSensitive ? call.query : call.query.toLowerCase();
  const matches: SearchMatch[] = [];
  const visitedDirectories = new Set<string>([resolvedDirectory.path]);
  let outputChars = 0;
  let truncated = false;

  async function visit(directoryPath: string): Promise<void> {
    if (matches.length >= MAX_SEARCH_MATCHES || truncated) {
      truncated = true;
      return;
    }

    const entries = await readdir(directoryPath, { withFileTypes: true });

    for (const entry of entries.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      if (matches.length >= MAX_SEARCH_MATCHES || truncated) {
        truncated = true;
        return;
      }

      if (DEFAULT_IGNORED_DIRECTORIES.has(entry.name)) {
        continue;
      }

      const entryPath = resolve(directoryPath, entry.name);
      const relativeEntryPath = workspaceRelativePath(workspaceRoot, entryPath);
      const safetyCheck = await resolveWorkspaceFile(
        workspaceRoot,
        relativeEntryPath,
      );

      if (!safetyCheck.ok) {
        continue;
      }

      if (entry.isDirectory()) {
        if (visitedDirectories.has(safetyCheck.path)) {
          continue;
        }

        visitedDirectories.add(safetyCheck.path);
        await visit(entryPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (
        call.glob !== undefined &&
        !matchesWorkspaceGlob(relativeEntryPath, call.glob)
      ) {
        continue;
      }

      const fileCheck = await checkRegularFile(safetyCheck.path);

      if (!fileCheck.ok) {
        continue;
      }

      const content = await readFile(safetyCheck.path, "utf8");
      const lines = content.split(/\r?\n/);

      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        const matched =
          matcher !== undefined
            ? matcher.test(line)
            : caseSensitive
              ? line.includes(normalizedQuery)
              : line.toLowerCase().includes(normalizedQuery);

        if (!matched) {
          continue;
        }

        const match: SearchMatch = {
          path: relativeEntryPath,
          line: index + 1,
          text: line.slice(0, 500),
        };
        const matchSize = JSON.stringify(match).length;

        if (outputChars + matchSize > MAX_SEARCH_OUTPUT_CHARS) {
          truncated = true;
          return;
        }

        matches.push(match);
        outputChars += matchSize;
      }
    }
  }

  try {
    await visit(resolvedDirectory.path);

    return {
      ok: true,
      output: { query: call.query, matches, truncated },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: {
        code: "SEARCH_FAILED",
        message: getErrorMessage(error),
      },
    };
  }
}

async function executeShell(
  call: Extract<ToolCall, { type: "shell" }>,
  workspaceRoot: string,
  signal?: AbortSignal,
  options: ToolExecutionOptions = {},
): Promise<ToolResult<CommandResult>> {
  const policy = validateShellPolicy(call);

  if (!policy.ok) {
    return policy;
  }

  if ((options.shellMode ?? "ask") === "ask") {
    await emitToolActivity(options, {
      phase: "waiting_for_approval",
      message: `Waiting for approval to run ${call.executable}`,
    });

    if (options.shellApproval === undefined) {
      return {
        ok: false,
        error: {
          code: "COMMAND_APPROVAL_REQUIRED",
          message: "Shell command requires user approval",
          details: { executable: call.executable, args: call.args },
        },
      };
    }

    let approved: boolean;
    try {
      approved = await options.shellApproval.authorize({
        call,
        workspaceRoot,
      }, signal);
    } catch {
      return {
        ok: false,
        error: {
          code: "COMMAND_DENIED",
          message: "Shell command approval failed",
          details: { source: "approval" },
        },
      };
    }

    if (!approved) {
      return {
        ok: false,
        error: {
          code: "COMMAND_DENIED",
          message: "Shell command was not approved",
          details: { source: "user" },
        },
      };
    }
  }

  await emitToolActivity(options, {
    phase: "executing_tool",
    message: `Running ${call.executable}`,
  });

  const result = await executeCommand(
    call.executable,
    call.args,
    workspaceRoot,
    COMMAND_TIMEOUT_MS,
    undefined,
    signal,
    call.pty ?? false,
  );

  if (!result.ok) {
    return {
      ok: false,
      error: {
        code: result.cancelled
          ? "COMMAND_CANCELLED"
          : result.timedOut
            ? "COMMAND_TIMED_OUT"
            : result.error?.code === "SPAWN_FAILED"
              ? "SPAWN_FAILED"
              : "COMMAND_FAILED",
        message: result.cancelled
          ? "Command cancelled"
          : result.timedOut
            ? `Command exceeded ${COMMAND_TIMEOUT_MS}ms`
            : result.error?.message ||
              result.stderr ||
              `Command exited with code ${result.exitCode}`,
        details: result,
      },
    };
  }

  return {
    ok: true,
    output: result,
  };
}

async function executeWebSearch(
  call: Extract<ToolCall, { type: "web_search" }>,
  provider: SearchProvider | undefined,
  signal?: AbortSignal,
): Promise<ToolResult> {
  if (provider === undefined) {
    return {
      ok: false,
      error: {
        code: "WEB_SEARCH_DISABLED",
        message:
          "Web search is disabled. Enable it and configure a Serper API key first.",
      },
    };
  }

  const result = await provider.search(call.query, signal);

  return result.ok
    ? result
    : {
        ok: false,
        error: {
          code: "WEB_SEARCH_FAILED",
          message: result.error.message,
          ...(result.error.status === undefined
            ? {}
            : { details: { status: result.error.status } }),
        },
      };
}

async function executeWebFetch(
  call: Extract<ToolCall, { type: "web_fetch" }>,
  provider: SearchProvider | undefined,
  signal?: AbortSignal,
): Promise<ToolResult> {
  if (provider === undefined) {
    return {
      ok: false,
      error: {
        code: "WEB_SEARCH_DISABLED",
        message:
          "Web fetch is disabled. Enable web search and configure a Serper API key first.",
      },
    };
  }

  const result = await provider.fetch(call.url, signal);

  return result.ok
    ? result
    : {
        ok: false,
        error: {
          code: "WEB_FETCH_FAILED",
          message: result.error.message,
          ...(result.error.status === undefined
            ? {}
            : { details: { status: result.error.status } }),
        },
      };
}

// Tool dispatcher

export async function executeTool(
  input: unknown,
  workspaceRoot: string,
  signal?: AbortSignal,
  options: ToolExecutionOptions = {},
): Promise<ToolResult> {
  const validation = validateToolCall(input);

  if (!validation.ok) {
    return validation;
  }

  switch (validation.call.type) {
    case "read_file":
      return executeReadFile(validation.call, workspaceRoot);

    case "batch_read":
      return executeBatchRead(validation.call, workspaceRoot);

    case "write_file":
      return executeWriteFile(validation.call, workspaceRoot);

    case "edit_file":
      return executeEditFile(validation.call, workspaceRoot);

    case "multi_edit_file":
      return executeMultiEditFile(validation.call, workspaceRoot);

    case "delete_file":
      return executeDeleteFile(validation.call, workspaceRoot);

    case "create_directory":
      return executeCreateDirectory(validation.call, workspaceRoot);

    case "move_file":
      return executeMoveFile(validation.call, workspaceRoot);

    case "list_files":
      return executeListFiles(validation.call, workspaceRoot);

    case "find_files":
      return executeFindFiles(validation.call, workspaceRoot);

    case "file_info":
      return executeFileInfo(validation.call, workspaceRoot);

    case "search_files":
      return executeSearchFiles(validation.call, workspaceRoot);

    case "git_status":
      return runGitStatus(workspaceRoot, signal);

    case "git_diff":
      return runGitDiff(workspaceRoot, validation.call, signal);

    case "git_log":
      return runGitLog(workspaceRoot, validation.call, signal);

    case "git_show":
      return runGitShow(workspaceRoot, validation.call, signal);

    case "git_blame":
      return runGitBlame(workspaceRoot, validation.call, signal);

    case "run_tests":
      await emitToolActivity(options, {
        phase: "executing_tool",
        message: validation.call.target
          ? `Running tests (${validation.call.target})`
          : "Running project tests",
      });
      return runProjectTests(workspaceRoot, validation.call, signal);

    case "run_typecheck":
      await emitToolActivity(options, {
        phase: "executing_tool",
        message: "Running project typecheck",
      });
      return runProjectTypecheck(workspaceRoot, signal);

    case "shell":
      return executeShell(validation.call, workspaceRoot, signal, options);

    case "web_search":
      return executeWebSearch(
        validation.call,
        options.webSearchProvider,
        signal,
      );

    case "web_fetch":
      return executeWebFetch(
        validation.call,
        options.webSearchProvider,
        signal,
      );
  }
}
