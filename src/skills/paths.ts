import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  getConfigurationDirectory,
  type ConfigurationOptions,
} from "../config/configuration.ts";
import { getErrorMessage, isRecord } from "../shared/runtime.ts";
import { isInsideWorkspace } from "../workspace/files.ts";
import {
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_RESOURCES,
  SKILL_FILE_NAME,
  type SkillDiagnostic,
  type SkillResourceEntry,
  type SkillResourceKind,
  type SkillSource,
} from "./contracts.ts";

export const WORKSPACE_SKILLS_RELATIVE_DIR = ".itemd/skills";
export const GLOBAL_SKILLS_SUBDIR = "skills";
const RESOURCE_DIRECTORIES = ["resources", "references"] as const;
const SCRIPT_DIRECTORIES = ["scripts"] as const;
const MAX_RESOURCE_WALK_DEPTH = 4;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/;

export type GlobalSkillsPathOptions = ConfigurationOptions & {
  readonly globalSkillsDir?: string;
};

export type SkillsRootResolution =
  | {
      readonly ok: true;
      readonly exists: true;
      readonly rootPath: string;
    }
  | {
      readonly ok: true;
      readonly exists: false;
      readonly rootPath: string;
    }
  | {
      readonly ok: false;
      readonly diagnostic: SkillDiagnostic;
    };

export type SkillDirectoryResolution =
  | {
      readonly ok: true;
      readonly directoryPath: string;
      readonly manifestPath: string;
    }
  | {
      readonly ok: false;
      readonly diagnostic: SkillDiagnostic;
    };

export type SkillResourceResolution =
  | {
      readonly ok: true;
      readonly filePath: string;
      readonly relativePath: string;
    }
  | {
      readonly ok: false;
      readonly diagnostic: SkillDiagnostic;
    };

export type SkillResourceInventoryResult =
  | {
      readonly ok: true;
      readonly resources: readonly SkillResourceEntry[];
    }
  | {
      readonly ok: false;
      readonly resources: readonly SkillResourceEntry[];
      readonly diagnostics: readonly SkillDiagnostic[];
    };

function isMissingError(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function makeDiagnostic(
  code: SkillDiagnostic["code"],
  message: string,
  extra: {
    source?: SkillSource;
    skillName?: string;
    path?: string;
  } = {},
): SkillDiagnostic {
  return {
    code,
    message,
    ...(extra.source === undefined ? {} : { source: extra.source }),
    ...(extra.skillName === undefined ? {} : { skillName: extra.skillName }),
    ...(extra.path === undefined ? {} : { path: extra.path }),
  };
}

export function getWorkspaceSkillsDirectory(workspaceRoot: string): string {
  return resolve(workspaceRoot, WORKSPACE_SKILLS_RELATIVE_DIR);
}

export function getGlobalSkillsDirectory(
  options: GlobalSkillsPathOptions = {},
): string {
  const env = options.env ?? process.env;
  const override = options.globalSkillsDir ?? env.ITEMD_GLOBAL_SKILLS_DIR;

  if (override !== undefined && override.trim().length > 0) {
    return resolve(override);
  }

  return resolve(getConfigurationDirectory(options), GLOBAL_SKILLS_SUBDIR);
}

/**
 * Resolves a skills root directory (workspace or global), returning exists:false
 * when absent and rejecting symlink escapes outside the owning boundary.
 */
export async function resolveExistingSkillsRoot(
  skillsDir: string,
  source: SkillSource,
  workspaceRoot?: string,
): Promise<SkillsRootResolution> {
  const resolvedDir = resolve(skillsDir);

  let realSkillsDir: string;
  try {
    realSkillsDir = await realpath(resolvedDir);
  } catch (error: unknown) {
    if (isMissingError(error)) {
      return { ok: true, exists: false, rootPath: resolvedDir };
    }

    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_READ_FAILED",
        `Unable to access ${source} skills directory: ${getErrorMessage(error)}`,
        { source, path: resolvedDir },
      ),
    };
  }

  if (source === "workspace" && workspaceRoot !== undefined) {
    let realWorkspaceRoot: string;
    try {
      realWorkspaceRoot = await realpath(resolve(workspaceRoot));
    } catch (error: unknown) {
      return {
        ok: false,
        diagnostic: makeDiagnostic(
          "SKILL_READ_FAILED",
          `Unable to resolve workspace root: ${getErrorMessage(error)}`,
          { source, path: workspaceRoot },
        ),
      };
    }

    if (!isInsideWorkspace(realWorkspaceRoot, realSkillsDir)) {
      return {
        ok: false,
        diagnostic: makeDiagnostic(
          "SKILL_OUTSIDE_ROOT",
          "Workspace skills directory resolves outside the workspace root",
          { source, path: resolvedDir },
        ),
      };
    }
  }

  try {
    const dirStats = await stat(realSkillsDir);
    if (!dirStats.isDirectory()) {
      return {
        ok: false,
        diagnostic: makeDiagnostic(
          "SKILL_READ_FAILED",
          `Expected ${source} skills path to be a directory`,
          { source, path: resolvedDir },
        ),
      };
    }
  } catch (error: unknown) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_READ_FAILED",
        `Unable to inspect ${source} skills directory: ${getErrorMessage(error)}`,
        { source, path: resolvedDir },
      ),
    };
  }

  return { ok: true, exists: true, rootPath: realSkillsDir };
}

/**
 * Resolves one skill folder and its SKILL.md manifest strictly inside skillsRootReal,
 * rejecting path traversal, symlink escapes, non-regular manifests, and oversized files.
 */
export async function resolveSkillDirectoryAndManifest(
  skillsRootReal: string,
  folderName: string,
  source: SkillSource,
): Promise<SkillDirectoryResolution> {
  if (
    folderName.length === 0 ||
    folderName === "." ||
    folderName === ".." ||
    folderName.includes("/") ||
    folderName.includes("\\") ||
    folderName.includes("\0")
  ) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_OUTSIDE_ROOT",
        `Invalid skill folder name: ${folderName}`,
        { source, path: folderName },
      ),
    };
  }

  const candidateDir = resolve(skillsRootReal, folderName);
  if (!isInsideWorkspace(skillsRootReal, candidateDir)) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_OUTSIDE_ROOT",
        "Skill folder resolves outside the skills root",
        { source, path: candidateDir },
      ),
    };
  }

  let realDir: string;
  try {
    realDir = await realpath(candidateDir);
  } catch (error: unknown) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_READ_FAILED",
        `Unable to resolve skill folder: ${getErrorMessage(error)}`,
        { source, path: candidateDir },
      ),
    };
  }

  if (!isInsideWorkspace(skillsRootReal, realDir)) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_OUTSIDE_ROOT",
        "Skill folder symlink resolves outside the skills root",
        { source, path: candidateDir },
      ),
    };
  }

  try {
    const folderStats = await stat(realDir);
    if (!folderStats.isDirectory()) {
      return {
        ok: false,
        diagnostic: makeDiagnostic(
          "SKILL_READ_FAILED",
          "Skill entry must be a directory",
          { source, path: candidateDir },
        ),
      };
    }
  } catch (error: unknown) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_READ_FAILED",
        `Unable to inspect skill folder: ${getErrorMessage(error)}`,
        { source, path: candidateDir },
      ),
    };
  }

  const manifestCandidate = join(realDir, SKILL_FILE_NAME);
  let realManifest: string;
  try {
    realManifest = await realpath(manifestCandidate);
  } catch (error: unknown) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_READ_FAILED",
        isMissingError(error)
          ? `Skill folder is missing ${SKILL_FILE_NAME}`
          : `Unable to resolve ${SKILL_FILE_NAME}: ${getErrorMessage(error)}`,
        { source, path: manifestCandidate },
      ),
    };
  }

  if (!isInsideWorkspace(realDir, realManifest)) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_OUTSIDE_ROOT",
        `${SKILL_FILE_NAME} symlink resolves outside the skill directory`,
        { source, path: manifestCandidate },
      ),
    };
  }

  try {
    const manifestStats = await stat(realManifest);
    if (!manifestStats.isFile()) {
      return {
        ok: false,
        diagnostic: makeDiagnostic(
          "SKILL_READ_FAILED",
          `${SKILL_FILE_NAME} must be a regular file`,
          { source, path: manifestCandidate },
        ),
      };
    }

    if (manifestStats.size > MAX_SKILL_FILE_BYTES) {
      return {
        ok: false,
        diagnostic: makeDiagnostic(
          "SKILL_TOO_LARGE",
          `${SKILL_FILE_NAME} exceeds ${MAX_SKILL_FILE_BYTES} bytes`,
          { source, path: manifestCandidate },
        ),
      };
    }
  } catch (error: unknown) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_READ_FAILED",
        `Unable to inspect ${SKILL_FILE_NAME}: ${getErrorMessage(error)}`,
        { source, path: manifestCandidate },
      ),
    };
  }

  return {
    ok: true,
    directoryPath: realDir,
    manifestPath: realManifest,
  };
}

/**
 * Resolves a supporting resource or script path strictly within a skill's real
 * directory. Never executes scripts.
 */
export async function resolveSkillResourcePath(
  skillDirReal: string,
  relativePath: string,
  source: SkillSource,
  skillName?: string,
): Promise<SkillResourceResolution> {
  const trimmed = relativePath.trim();
  const normalized = trimmed.replaceAll("\\", "/");
  const extra = {
    source,
    ...(skillName === undefined ? {} : { skillName }),
    path: trimmed,
  };

  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    isAbsolute(trimmed) ||
    normalized.startsWith("/") ||
    WINDOWS_DRIVE_PATTERN.test(trimmed)
  ) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "INVALID_RESOURCE_PATH",
        `Skill resource path must be relative to the skill directory: ${relativePath}`,
        extra,
      ),
    };
  }

  const segments = normalized.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "RESOURCE_OUTSIDE_SKILL",
        `Skill resource path contains disallowed traversal segment: ${relativePath}`,
        extra,
      ),
    };
  }

  const candidate = resolve(skillDirReal, normalized);
  if (!isInsideWorkspace(skillDirReal, candidate)) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "RESOURCE_OUTSIDE_SKILL",
        `Skill resource resolves outside the skill directory: ${relativePath}`,
        extra,
      ),
    };
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch (error: unknown) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        isMissingError(error) ? "RESOURCE_NOT_FOUND" : "SKILL_READ_FAILED",
        isMissingError(error)
          ? `Declared skill resource does not exist: ${normalized}`
          : `Unable to resolve skill resource ${normalized}: ${getErrorMessage(error)}`,
        extra,
      ),
    };
  }

  if (!isInsideWorkspace(skillDirReal, realTarget)) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "RESOURCE_OUTSIDE_SKILL",
        `Skill resource symlink resolves outside the skill directory: ${normalized}`,
        extra,
      ),
    };
  }

  try {
    const targetStats = await stat(realTarget);
    if (!targetStats.isFile()) {
      return {
        ok: false,
        diagnostic: makeDiagnostic(
          "INVALID_RESOURCE_PATH",
          `Skill resource must be a regular file: ${normalized}`,
          extra,
        ),
      };
    }
  } catch (error: unknown) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        "SKILL_READ_FAILED",
        `Unable to inspect skill resource ${normalized}: ${getErrorMessage(error)}`,
        extra,
      ),
    };
  }

  const canonicalRelative = relative(skillDirReal, realTarget).replaceAll(
    "\\",
    "/",
  );

  return {
    ok: true,
    filePath: realTarget,
    relativePath: canonicalRelative,
  };
}

async function walkBoundedSubdirectory(
  skillDirReal: string,
  subdirectoryName: string,
  kind: SkillResourceKind,
  source: SkillSource,
  skillName: string,
  collected: Map<string, SkillResourceEntry>,
  diagnostics: SkillDiagnostic[],
  depth = 0,
): Promise<void> {
  if (depth > MAX_RESOURCE_WALK_DEPTH || collected.size >= MAX_SKILL_RESOURCES) {
    return;
  }

  const candidateDir = resolve(skillDirReal, subdirectoryName);
  let realSubdir: string;
  try {
    realSubdir = await realpath(candidateDir);
  } catch (error: unknown) {
    if (isMissingError(error)) {
      return;
    }

    diagnostics.push(
      makeDiagnostic(
        "SKILL_READ_FAILED",
        `Unable to access skill ${subdirectoryName} directory: ${getErrorMessage(error)}`,
        { source, skillName, path: subdirectoryName },
      ),
    );
    return;
  }

  if (!isInsideWorkspace(skillDirReal, realSubdir)) {
    diagnostics.push(
      makeDiagnostic(
        "RESOURCE_OUTSIDE_SKILL",
        `Skill subdirectory ${subdirectoryName} resolves outside the skill directory`,
        { source, skillName, path: subdirectoryName },
      ),
    );
    return;
  }

  let subdirStats;
  try {
    subdirStats = await stat(realSubdir);
  } catch {
    return;
  }

  if (!subdirStats.isDirectory()) {
    return;
  }

  const entries = await readdir(realSubdir, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    if (collected.size >= MAX_SKILL_RESOURCES) {
      break;
    }

    const childRelative = `${subdirectoryName}/${entry.name}`;
    const childCandidate = join(realSubdir, entry.name);

    let realChild: string;
    try {
      realChild = await realpath(childCandidate);
    } catch (error: unknown) {
      diagnostics.push(
        makeDiagnostic(
          "SKILL_READ_FAILED",
          `Unable to resolve skill resource ${childRelative}: ${getErrorMessage(error)}`,
          { source, skillName, path: childRelative },
        ),
      );
      continue;
    }

    if (!isInsideWorkspace(skillDirReal, realChild)) {
      diagnostics.push(
        makeDiagnostic(
          "RESOURCE_OUTSIDE_SKILL",
          `Skill resource symlink resolves outside the skill directory: ${childRelative}`,
          { source, skillName, path: childRelative },
        ),
      );
      continue;
    }

    const childStats = await stat(realChild);
    if (childStats.isDirectory()) {
      await walkBoundedSubdirectory(
        skillDirReal,
        childRelative,
        kind,
        source,
        skillName,
        collected,
        diagnostics,
        depth + 1,
      );
      continue;
    }

    if (childStats.isFile()) {
      const key = `${kind}:${childRelative}`;
      if (!collected.has(key)) {
        collected.set(key, {
          kind,
          relativePath: childRelative,
          declared: false,
        });
      }
    }
  }
}

/**
 * Validates declared resources/scripts and inventories optional supporting
 * subdirectories (resources/, references/, scripts/) inside skillDirReal.
 * Never executes scripts.
 */
export async function inventorySkillResources(
  skillDirReal: string,
  declaredResources: readonly string[],
  declaredScripts: readonly string[],
  source: SkillSource,
  skillName: string,
): Promise<SkillResourceInventoryResult> {
  const collected = new Map<string, SkillResourceEntry>();
  const diagnostics: SkillDiagnostic[] = [];

  for (const resourcePath of declaredResources) {
    const resolved = await resolveSkillResourcePath(
      skillDirReal,
      resourcePath,
      source,
      skillName,
    );
    if (!resolved.ok) {
      diagnostics.push(resolved.diagnostic);
      continue;
    }
    collected.set(`resource:${resolved.relativePath}`, {
      kind: "resource",
      relativePath: resolved.relativePath,
      declared: true,
    });
  }

  for (const scriptPath of declaredScripts) {
    const resolved = await resolveSkillResourcePath(
      skillDirReal,
      scriptPath,
      source,
      skillName,
    );
    if (!resolved.ok) {
      diagnostics.push(resolved.diagnostic);
      continue;
    }
    collected.set(`script:${resolved.relativePath}`, {
      kind: "script",
      relativePath: resolved.relativePath,
      declared: true,
    });
  }

  for (const directory of RESOURCE_DIRECTORIES) {
    await walkBoundedSubdirectory(
      skillDirReal,
      directory,
      "resource",
      source,
      skillName,
      collected,
      diagnostics,
    );
  }

  for (const directory of SCRIPT_DIRECTORIES) {
    await walkBoundedSubdirectory(
      skillDirReal,
      directory,
      "script",
      source,
      skillName,
      collected,
      diagnostics,
    );
  }

  const resources = [...collected.values()].sort((left, right) => {
    const kindOrder = left.kind.localeCompare(right.kind);
    return kindOrder !== 0
      ? kindOrder
      : left.relativePath.localeCompare(right.relativePath);
  });

  if (diagnostics.length > 0) {
    return { ok: false, resources, diagnostics };
  }

  return { ok: true, resources };
}
