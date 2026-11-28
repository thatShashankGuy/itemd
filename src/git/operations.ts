import { relative } from "node:path";
import {
  COMMAND_TIMEOUT_MS,
  executeCommand,
  type CommandResult,
} from "../execution/command.ts";
import type { ToolResult } from "../tools/contracts.ts";
import {
  resolveWorkspaceFile,
  resolveWorkspaceFileForWrite,
} from "../workspace/files.ts";

export const DEFAULT_GIT_LOG_LIMIT = 10;
const MAX_GIT_STATUS_ENTRIES = 500;
const MAX_GIT_DIFF_CHARS = 50_000;
const MAX_GIT_LOG_OUTPUT_CHARS = 50_000;

export type GitStatusEntry = {
  path: string;
  status: string;
};

export type GitStatusOutput = {
  branch: string | null;
  clean: boolean;
  staged: GitStatusEntry[];
  unstaged: GitStatusEntry[];
  untracked: string[];
  truncated: boolean;
};

export type GitDiffOutput = {
  staged: boolean;
  path?: string;
  diff: string;
  empty: boolean;
  truncated: boolean;
};

export type GitLogCommit = {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
};

export type GitLogOutput = {
  path?: string;
  commits: GitLogCommit[];
  truncated: boolean;
};

function mapGitFailure(result: CommandResult): ToolResult<never> {
  if (result.cancelled) {
    return {
      ok: false,
      error: {
        code: "COMMAND_CANCELLED",
        message: "Git command cancelled",
      },
    };
  }

  if (result.timedOut) {
    return {
      ok: false,
      error: {
        code: "COMMAND_TIMED_OUT",
        message: `Git command exceeded ${COMMAND_TIMEOUT_MS}ms`,
      },
    };
  }

  if (result.error?.code === "SPAWN_FAILED") {
    return {
      ok: false,
      error: {
        code: "SPAWN_FAILED",
        message: result.error.message,
      },
    };
  }

  if (/not a git repository/i.test(result.stderr)) {
    return {
      ok: false,
      error: {
        code: "NOT_A_GIT_REPO",
        message: "Workspace is not a Git repository",
      },
    };
  }

  return {
    ok: false,
    error: {
      code: "GIT_FAILED",
      message:
        result.stderr.trim() ||
        `Git command exited with code ${result.exitCode ?? "unknown"}`,
    },
  };
}

async function resolveOptionalGitPath(
  workspaceRoot: string,
  requestedPath?: string,
): Promise<
  | { ok: true; relativePath: string | undefined }
  | Extract<ToolResult<never>, { ok: false }>
> {
  if (requestedPath === undefined) {
    return { ok: true, relativePath: undefined };
  }

  let resolved = await resolveWorkspaceFile(workspaceRoot, requestedPath);

  if (!resolved.ok && resolved.error.code === "PATH_NOT_FOUND") {
    // Allow inspecting diffs or history for deleted tracked files while still
    // enforcing traversal, blocked-path, and ancestor-symlink confinement.
    resolved = await resolveWorkspaceFileForWrite(workspaceRoot, requestedPath);
  }

  if (!resolved.ok) {
    return resolved;
  }

  const relativePath = relative(workspaceRoot, resolved.path).replaceAll(
    "\\",
    "/",
  );

  return {
    ok: true,
    relativePath: relativePath.length === 0 ? undefined : relativePath,
  };
}

function parseBranchHeader(headerLine: string): string | null {
  const summary = headerLine.slice(3).trim();

  if (summary.length === 0) {
    return null;
  }

  const noCommitsMatch = /^No commits yet on (.+)$/.exec(summary);
  if (noCommitsMatch?.[1] !== undefined) {
    return noCommitsMatch[1].trim();
  }

  const initialCommitMatch = /^Initial commit on (.+)$/.exec(summary);
  if (initialCommitMatch?.[1] !== undefined) {
    return initialCommitMatch[1].trim();
  }

  if (summary.startsWith("HEAD ")) {
    return summary;
  }

  const branchName = summary.split("...")[0]?.trim();
  return branchName && branchName.length > 0 ? branchName : summary;
}

export function parseGitStatusOutput(
  stdout: string,
  stdoutTruncated = false,
): GitStatusOutput {
  const lines = stdout.split(/\r?\n/);
  let branch: string | null = null;
  const staged: GitStatusEntry[] = [];
  const unstaged: GitStatusEntry[] = [];
  const untracked: string[] = [];
  let entryCount = 0;
  let truncated = stdoutTruncated;

  for (const line of lines) {
    if (line.length === 0) {
      continue;
    }

    if (line.startsWith("## ")) {
      branch = parseBranchHeader(line);
      continue;
    }

    if (line.length < 4) {
      continue;
    }

    if (entryCount >= MAX_GIT_STATUS_ENTRIES) {
      truncated = true;
      break;
    }

    const indexStatus = line[0] ?? " ";
    const worktreeStatus = line[1] ?? " ";
    const path = line.slice(3);
    entryCount += 1;

    if (indexStatus === "?" && worktreeStatus === "?") {
      untracked.push(path);
      continue;
    }

    if (indexStatus !== " ") {
      staged.push({ path, status: indexStatus });
    }

    if (worktreeStatus !== " ") {
      unstaged.push({ path, status: worktreeStatus });
    }
  }

  return {
    branch,
    clean:
      staged.length === 0 &&
      unstaged.length === 0 &&
      untracked.length === 0 &&
      !truncated,
    staged,
    unstaged,
    untracked,
    truncated,
  };
}

export function parseGitLogOutput(
  stdout: string,
  stdoutTruncated = false,
): { commits: GitLogCommit[]; truncated: boolean } {
  const records = stdout.split("\u001E");
  const commits: GitLogCommit[] = [];

  for (const rawRecord of records) {
    const trimmed = rawRecord.replace(/^\r?\n/, "");

    if (trimmed.length === 0) {
      continue;
    }

    const parts = trimmed.split("\u001F");
    if (parts.length < 5) {
      continue;
    }

    commits.push({
      hash: parts[0] ?? "",
      shortHash: parts[1] ?? "",
      author: parts[2] ?? "",
      date: parts[3] ?? "",
      subject: parts.slice(4).join("\u001F").trimEnd(),
    });
  }

  return {
    commits,
    truncated: stdoutTruncated,
  };
}

export async function runGitStatus(
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<ToolResult<GitStatusOutput>> {
  const result = await executeCommand(
    "git",
    ["status", "--porcelain=v1", "--branch"],
    workspaceRoot,
    COMMAND_TIMEOUT_MS,
    MAX_GIT_DIFF_CHARS,
    signal,
  );

  if (!result.ok) {
    return mapGitFailure(result);
  }

  return {
    ok: true,
    output: parseGitStatusOutput(result.stdout, result.stdoutTruncated),
  };
}

export async function runGitDiff(
  workspaceRoot: string,
  options: { staged?: boolean; path?: string } = {},
  signal?: AbortSignal,
  outputLimit = MAX_GIT_DIFF_CHARS,
): Promise<ToolResult<GitDiffOutput>> {
  const pathCheck = await resolveOptionalGitPath(workspaceRoot, options.path);

  if (!pathCheck.ok) {
    return pathCheck;
  }

  const staged = options.staged === true;
  const args = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    ...(staged ? ["--staged"] : []),
    ...(pathCheck.relativePath === undefined
      ? []
      : ["--", pathCheck.relativePath]),
  ];
  const result = await executeCommand(
    "git",
    args,
    workspaceRoot,
    COMMAND_TIMEOUT_MS,
    outputLimit,
    signal,
  );

  if (!result.ok) {
    return mapGitFailure(result);
  }

  return {
    ok: true,
    output: {
      staged,
      ...(pathCheck.relativePath === undefined
        ? {}
        : { path: pathCheck.relativePath }),
      diff: result.stdout,
      empty: result.stdout.length === 0,
      truncated: result.stdoutTruncated,
    },
  };
}

export async function runGitLog(
  workspaceRoot: string,
  options: { limit?: number; path?: string } = {},
  signal?: AbortSignal,
): Promise<ToolResult<GitLogOutput>> {
  const pathCheck = await resolveOptionalGitPath(workspaceRoot, options.path);

  if (!pathCheck.ok) {
    return pathCheck;
  }

  const limit = options.limit ?? DEFAULT_GIT_LOG_LIMIT;
  const args = [
    "log",
    "-n",
    String(limit),
    "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e",
    ...(pathCheck.relativePath === undefined
      ? []
      : ["--", pathCheck.relativePath]),
  ];
  const result = await executeCommand(
    "git",
    args,
    workspaceRoot,
    COMMAND_TIMEOUT_MS,
    MAX_GIT_LOG_OUTPUT_CHARS,
    signal,
  );

  if (!result.ok) {
    if (/does not have any commits yet/i.test(result.stderr)) {
      return {
        ok: true,
        output: {
          ...(pathCheck.relativePath === undefined
            ? {}
            : { path: pathCheck.relativePath }),
          commits: [],
          truncated: false,
        },
      };
    }

    return mapGitFailure(result);
  }

  const parsed = parseGitLogOutput(result.stdout, result.stdoutTruncated);

  return {
    ok: true,
    output: {
      ...(pathCheck.relativePath === undefined
        ? {}
        : { path: pathCheck.relativePath }),
      commits: parsed.commits,
      truncated: parsed.truncated,
    },
  };
}
