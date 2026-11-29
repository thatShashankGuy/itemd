import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { getErrorMessage } from "../shared/runtime.ts";
import type { ToolResult, WorkspacePathResult } from "../tools/contracts.ts";

export const MAX_FILE_BYTES = 200_000;
export const DEFAULT_IGNORED_DIRECTORIES = new Set(["node_modules"]);

function escapeRegexCharacter(character: string): string {
  return character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll("\\", "/");
  let regexSource = "^";

  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index] ?? "";
    const next = normalized[index + 1];

    if (character === "*" && next === "*") {
      const after = normalized[index + 2];
      if (after === "/") {
        regexSource += "(?:.*/)?";
        index += 2;
      } else {
        regexSource += ".*";
        index += 1;
      }
      continue;
    }

    if (character === "*") {
      regexSource += "[^/]*";
      continue;
    }

    if (character === "?") {
      regexSource += "[^/]";
      continue;
    }

    regexSource += escapeRegexCharacter(character);
  }

  regexSource += "$";
  return new RegExp(regexSource);
}

/**
 * Matches a workspace-relative POSIX path against a simple glob (*, **, ?).
 * Patterns without a slash match either the filename or the full relative path.
 */
export function matchesWorkspaceGlob(
  relativePath: string,
  pattern: string,
): boolean {
  const normalizedPath = relativePath.replaceAll("\\", "/");
  const normalizedPattern = pattern.replaceAll("\\", "/");
  const matcher = globToRegExp(normalizedPattern);

  if (!normalizedPattern.includes("/")) {
    return (
      matcher.test(basename(normalizedPath)) || matcher.test(normalizedPath)
    );
  }

  return matcher.test(normalizedPath);
}

export function isInsideWorkspace(root: string, target: string): boolean {
  const relativePath = relative(root, target);

  return (
    relativePath === "" ||
    (relativePath !== ".." &&
      !relativePath.startsWith(`..${sep}`) &&
      !isAbsolute(relativePath))
  );
}

type WorkspacePathError = Extract<WorkspacePathResult, { ok: false }>;

function pathError(
  code: "PATH_OUTSIDE_WORKSPACE" | "PATH_BLOCKED",
  message: string,
): WorkspacePathError {
  return {
    ok: false,
    error: { code, message },
  };
}

function validateCandidatePath(
  workspaceRoot: string,
  candidate: string,
): WorkspacePathError | undefined {
  if (!isInsideWorkspace(workspaceRoot, candidate)) {
    return pathError(
      "PATH_OUTSIDE_WORKSPACE",
      "Path resolves outside the workspace",
    );
  }

  if (isBlockedWorkspacePath(workspaceRoot, candidate)) {
    return pathError("PATH_BLOCKED", "Access to this workspace path is blocked");
  }

  return undefined;
}

async function validateRealTarget(
  workspaceRoot: string,
  target: string,
): Promise<WorkspacePathResult> {
  if (!isInsideWorkspace(workspaceRoot, target)) {
    return pathError(
      "PATH_OUTSIDE_WORKSPACE",
      "Symlink target resolves outside the workspace",
    );
  }

  if (isBlockedWorkspacePath(workspaceRoot, target)) {
    return pathError("PATH_BLOCKED", "Access to this workspace path is blocked");
  }

  return { ok: true, path: target };
}

function isBlockedWorkspacePath(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  const firstPart = relativePath.split(/[\\/]/)[0] ?? "";

  return (
    firstPart === ".git" ||
    firstPart === ".itemd" ||
    firstPart === ".harness" ||
    firstPart === ".env" ||
    firstPart.startsWith(".env.")
  );
}

export async function resolveWorkspaceFile(
  workspaceRoot: string,
  requestedPath: string,
): Promise<WorkspacePathResult> {
  const candidate = resolve(workspaceRoot, requestedPath);

  const candidateError = validateCandidatePath(workspaceRoot, candidate);

  if (candidateError !== undefined) {
    return candidateError;
  }

  let realTarget: string;

  try {
    realTarget = await realpath(candidate);
  } catch {
    return {
      ok: false,
      error: {
        code: "PATH_NOT_FOUND",
        message: "Workspace file does not exist",
      },
    };
  }

  return validateRealTarget(workspaceRoot, realTarget);
}

/**
 * Resolves a file path that may not exist yet. Existing ancestors are realpath
 * checked so a new file cannot be created through a symlink escaping the
 * workspace.
 */
export async function resolveWorkspaceFileForWrite(
  workspaceRoot: string,
  requestedPath: string,
): Promise<WorkspacePathResult> {
  const candidate = resolve(workspaceRoot, requestedPath);
  const candidateError = validateCandidatePath(workspaceRoot, candidate);

  if (candidateError !== undefined) {
    return candidateError;
  }

  try {
    const existingTarget = await realpath(candidate);
    const targetValidation = await validateRealTarget(
      workspaceRoot,
      existingTarget,
    );

    if (!targetValidation.ok) {
      return targetValidation;
    }

    const metadata = await lstat(candidate);

    if (!metadata.isFile()) {
      return {
        ok: false,
        error: {
          code: "FILE_NOT_REGULAR",
          message: "File is not regular",
        },
      };
    }

    return { ok: true, path: candidate };
  } catch {
    // A dangling symlink can make realpath fail while writeFile would still
    // follow it. Reject it before considering this a new file.
    try {
      const metadata = await lstat(candidate);

      if (metadata.isSymbolicLink()) {
        return pathError(
          "PATH_OUTSIDE_WORKSPACE",
          "Symlink target cannot be resolved safely",
        );
      }
    } catch {
      // The path is absent; continue with the nearest existing parent.
    }
  }

  let parent = dirname(candidate);

  while (isInsideWorkspace(workspaceRoot, parent)) {
    try {
      const realParent = await realpath(parent);
      const parentValidation = await validateRealTarget(
        workspaceRoot,
        realParent,
      );

      if (!parentValidation.ok) {
        return parentValidation;
      }

      return { ok: true, path: candidate };
    } catch {
      const nextParent = dirname(parent);

      if (nextParent === parent) {
        break;
      }

      parent = nextParent;
    }
  }

  return {
    ok: false,
    error: {
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "File parent does not resolve inside the workspace",
    },
  };
}

export type WorkspaceCreateDirectoryResult =
  | {
      ok: true;
      path: string;
      existed: boolean;
    }
  | {
      ok: false;
      error: Extract<WorkspacePathResult, { ok: false }>["error"];
    };

/**
 * Resolves a directory path that may not exist yet, rejecting traversal,
 * blocked paths, symlink escapes, and non-directory ancestors or targets.
 */
export async function resolveWorkspaceDirectoryForCreate(
  workspaceRoot: string,
  requestedPath: string,
): Promise<WorkspaceCreateDirectoryResult> {
  const candidate = resolve(workspaceRoot, requestedPath);
  const candidateError = validateCandidatePath(workspaceRoot, candidate);

  if (candidateError !== undefined) {
    return candidateError;
  }

  try {
    const metadata = await lstat(candidate);

    if (metadata.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = await realpath(candidate);
      } catch {
        return pathError(
          "PATH_OUTSIDE_WORKSPACE",
          "Symlink target cannot be resolved safely",
        );
      }

      const targetValidation = await validateRealTarget(
        workspaceRoot,
        realTarget,
      );
      if (!targetValidation.ok) {
        return targetValidation;
      }

      const targetStats = await stat(realTarget);
      if (!targetStats.isDirectory()) {
        return {
          ok: false,
          error: {
            code: "FILE_NOT_REGULAR",
            message: "Path already exists and is not a directory",
          },
        };
      }

      return { ok: true, path: realTarget, existed: true };
    }

    if (!metadata.isDirectory()) {
      return {
        ok: false,
        error: {
          code: "FILE_NOT_REGULAR",
          message: "Path already exists and is not a directory",
        },
      };
    }

    return { ok: true, path: candidate, existed: true };
  } catch {
    // Missing target is the create case; verify nearest existing ancestor.
  }

  let parent = dirname(candidate);

  while (isInsideWorkspace(workspaceRoot, parent)) {
    try {
      const realParent = await realpath(parent);
      const parentValidation = await validateRealTarget(
        workspaceRoot,
        realParent,
      );

      if (!parentValidation.ok) {
        return parentValidation;
      }

      const parentStats = await stat(realParent);
      if (!parentStats.isDirectory()) {
        return {
          ok: false,
          error: {
            code: "FILE_NOT_REGULAR",
            message: "Directory ancestor is not a directory",
          },
        };
      }

      return { ok: true, path: candidate, existed: false };
    } catch {
      const nextParent = dirname(parent);

      if (nextParent === parent) {
        break;
      }

      parent = nextParent;
    }
  }

  return {
    ok: false,
    error: {
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Directory parent does not resolve inside the workspace",
    },
  };
}

export async function resolveWorkspaceDirectory(
  workspaceRoot: string,
  requestedPath = ".",
): Promise<WorkspacePathResult> {
  const resolved = await resolveWorkspaceFile(workspaceRoot, requestedPath);

  if (!resolved.ok) {
    return resolved;
  }

  try {
    const metadata = await stat(resolved.path);

    if (!metadata.isDirectory()) {
      return {
        ok: false,
        error: {
          code: "FILE_NOT_REGULAR",
          message: "Path is not a directory",
        },
      };
    }

    return resolved;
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

export async function checkRegularFile(
  filePath: string,
): Promise<ToolResult<{ size: number }>> {
  try {
    const metadata = await stat(filePath);

    if (!metadata.isFile()) {
      return {
        ok: false,
        error: {
          code: "FILE_NOT_REGULAR",
          message: "File is not regular",
        },
      };
    }

    if (metadata.size > MAX_FILE_BYTES) {
      return {
        ok: false,
        error: {
          code: "FILE_TOO_LARGE",
          message: `File exceeds ${MAX_FILE_BYTES} bytes`,
        },
      };
    }

    return {
      ok: true,
      output: { size: metadata.size },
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
