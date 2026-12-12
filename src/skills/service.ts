import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ContextSkillEntry } from "../context/contracts.ts";
import { getErrorMessage } from "../shared/runtime.ts";
import type {
  DiscoveredInvalidSkill,
  DiscoveredSkill,
  DiscoveredValidSkill,
  SkillDiagnostic,
  SkillDiscoveryResult,
  SkillLoadResult,
  SkillPackage,
  SkillSource,
} from "./contracts.ts";
import { SKILL_FILE_NAME } from "./contracts.ts";
import { parseAndValidateSkillDocument } from "./parser.ts";
import {
  getGlobalSkillsDirectory,
  getWorkspaceSkillsDirectory,
  inventorySkillResources,
  resolveExistingSkillsRoot,
  resolveSkillDirectoryAndManifest,
  type GlobalSkillsPathOptions,
} from "./paths.ts";

export type SkillServiceOptions = GlobalSkillsPathOptions & {
  readonly workspaceRoot: string;
};

export type SkillService = {
  list(): Promise<SkillDiscoveryResult>;
  load(names: readonly string[]): Promise<SkillLoadResult>;
  toContextEntries(skills: readonly SkillPackage[]): ContextSkillEntry[];
};

type ScannedCandidate =
  | {
      readonly status: "valid";
      readonly folderName: string;
      readonly package: SkillPackage;
    }
  | {
      readonly status: "invalid";
      readonly entry: DiscoveredInvalidSkill;
    };

type RootScanResult = {
  readonly valid: Array<Extract<ScannedCandidate, { status: "valid" }>>;
  readonly invalid: DiscoveredInvalidSkill[];
  readonly rootDiagnostics: SkillDiagnostic[];
};

function enrichDiagnostics(
  diagnostics: readonly SkillDiagnostic[],
  source: SkillSource,
  path: string,
  skillName?: string,
): SkillDiagnostic[] {
  return diagnostics.map((item) => ({
    ...item,
    source: item.source ?? source,
    path: item.path ?? path,
    ...(skillName === undefined || item.skillName !== undefined
      ? {}
      : { skillName }),
  }));
}

async function scanSkillsRoot(
  skillsDir: string,
  source: SkillSource,
  workspaceRoot?: string,
): Promise<RootScanResult> {
  const root = await resolveExistingSkillsRoot(
    skillsDir,
    source,
    workspaceRoot,
  );

  if (!root.ok) {
    return {
      valid: [],
      invalid: [],
      rootDiagnostics: [root.diagnostic],
    };
  }

  if (!root.exists) {
    return {
      valid: [],
      invalid: [],
      rootDiagnostics: [],
    };
  }

  let dirEntries;
  try {
    dirEntries = await readdir(root.rootPath, { withFileTypes: true });
  } catch (error: unknown) {
    return {
      valid: [],
      invalid: [],
      rootDiagnostics: [
        {
          code: "SKILL_READ_FAILED",
          message: `Unable to read ${source} skills directory: ${getErrorMessage(error)}`,
          source,
          path: root.rootPath,
        },
      ],
    };
  }

  dirEntries.sort((left, right) => left.name.localeCompare(right.name));

  const candidates: Array<Extract<ScannedCandidate, { status: "valid" }>> = [];
  const invalid: DiscoveredInvalidSkill[] = [];

  for (const dirEntry of dirEntries) {
    if (dirEntry.name.startsWith(".")) {
      continue;
    }

    if (!dirEntry.isDirectory() && !dirEntry.isSymbolicLink()) {
      continue;
    }

    const folderPath = join(root.rootPath, dirEntry.name);
    const defaultManifestPath = join(folderPath, SKILL_FILE_NAME);
    const resolved = await resolveSkillDirectoryAndManifest(
      root.rootPath,
      dirEntry.name,
      source,
    );

    if (!resolved.ok) {
      invalid.push({
        status: "invalid",
        folderName: dirEntry.name,
        source,
        directoryPath: folderPath,
        manifestPath: defaultManifestPath,
        diagnostics: [resolved.diagnostic],
      });
      continue;
    }

    let rawContent: string;
    try {
      rawContent = await readFile(resolved.manifestPath, "utf8");
    } catch (error: unknown) {
      invalid.push({
        status: "invalid",
        folderName: dirEntry.name,
        source,
        directoryPath: resolved.directoryPath,
        manifestPath: resolved.manifestPath,
        diagnostics: [
          {
            code: "SKILL_READ_FAILED",
            message: `Unable to read ${SKILL_FILE_NAME}: ${getErrorMessage(error)}`,
            source,
            path: resolved.manifestPath,
          },
        ],
      });
      continue;
    }

    const validated = parseAndValidateSkillDocument(rawContent);
    if (!validated.ok) {
      invalid.push({
        status: "invalid",
        folderName: dirEntry.name,
        source,
        directoryPath: resolved.directoryPath,
        manifestPath: resolved.manifestPath,
        diagnostics: enrichDiagnostics(
          validated.diagnostics,
          source,
          resolved.manifestPath,
        ),
      });
      continue;
    }

    const { metadata, instructions } = validated.document;
    const inventory = await inventorySkillResources(
      resolved.directoryPath,
      metadata.resources,
      metadata.scripts,
      source,
      metadata.name,
    );

    if (!inventory.ok) {
      invalid.push({
        status: "invalid",
        name: metadata.name,
        folderName: dirEntry.name,
        source,
        directoryPath: resolved.directoryPath,
        manifestPath: resolved.manifestPath,
        diagnostics: enrichDiagnostics(
          inventory.diagnostics,
          source,
          resolved.manifestPath,
          metadata.name,
        ),
      });
      continue;
    }

    candidates.push({
      status: "valid",
      folderName: dirEntry.name,
      package: {
        name: metadata.name,
        description: metadata.description,
        instructions,
        source,
        directoryPath: resolved.directoryPath,
        manifestPath: resolved.manifestPath,
        resources: inventory.resources,
      },
    });
  }

  // Flag duplicate skill names inside the same source root rather than guessing.
  const counts = new Map<string, number>();
  for (const candidate of candidates) {
    counts.set(
      candidate.package.name,
      (counts.get(candidate.package.name) ?? 0) + 1,
    );
  }

  const uniqueValid: Array<Extract<ScannedCandidate, { status: "valid" }>> = [];
  for (const candidate of candidates) {
    if ((counts.get(candidate.package.name) ?? 0) > 1) {
      invalid.push({
        status: "invalid",
        name: candidate.package.name,
        folderName: candidate.folderName,
        source,
        directoryPath: candidate.package.directoryPath,
        manifestPath: candidate.package.manifestPath,
        diagnostics: [
          {
            code: "DUPLICATE_SKILL_NAME",
            message: `Duplicate ${source} skill name "${candidate.package.name}" in folder "${candidate.folderName}"`,
            source,
            skillName: candidate.package.name,
            path: candidate.package.manifestPath,
          },
        ],
      });
    } else {
      uniqueValid.push(candidate);
    }
  }

  return {
    valid: uniqueValid,
    invalid,
    rootDiagnostics: [],
  };
}

/**
 * Discovers global and workspace skills and resolves deterministic
 * workspace-over-global precedence without throwing on malformed skills.
 */
export async function discoverSkills(
  options: SkillServiceOptions,
): Promise<SkillDiscoveryResult> {
  const workspaceSkillsDir = getWorkspaceSkillsDirectory(options.workspaceRoot);
  const globalSkillsDir = getGlobalSkillsDirectory(options);

  const [globalScan, workspaceScan] = await Promise.all([
    scanSkillsRoot(globalSkillsDir, "global"),
    scanSkillsRoot(workspaceSkillsDir, "workspace", options.workspaceRoot),
  ]);

  const globalValidByName = new Map(
    globalScan.valid.map((item) => [item.package.name, item]),
  );
  const workspaceValidByName = new Map(
    workspaceScan.valid.map((item) => [item.package.name, item]),
  );
  const workspaceInvalidNames = new Set(
    workspaceScan.invalid
      .map((item) => item.name)
      .filter((name): name is string => name !== undefined),
  );

  const skills: DiscoveredSkill[] = [];
  const activeSkills: SkillPackage[] = [];

  for (const item of workspaceScan.valid) {
    const overridesGlobal = globalValidByName.has(item.package.name);
    const pkg: SkillPackage = overridesGlobal
      ? {
          ...item.package,
          overriddenSources: ["global"],
        }
      : item.package;

    const discovered: DiscoveredValidSkill = {
      status: "valid",
      name: pkg.name,
      folderName: item.folderName,
      source: "workspace",
      directoryPath: pkg.directoryPath,
      manifestPath: pkg.manifestPath,
      package: pkg,
      active: true,
      ...(overridesGlobal ? { overrides: ["global"] as const } : {}),
    };

    skills.push(discovered);
    activeSkills.push(pkg);
  }

  for (const item of globalScan.valid) {
    const shadowedByWorkspace =
      workspaceValidByName.has(item.package.name) ||
      workspaceInvalidNames.has(item.package.name);

    const discovered: DiscoveredValidSkill = {
      status: "valid",
      name: item.package.name,
      folderName: item.folderName,
      source: "global",
      directoryPath: item.package.directoryPath,
      manifestPath: item.package.manifestPath,
      package: item.package,
      active: !shadowedByWorkspace,
      ...(shadowedByWorkspace ? { shadowedBy: "workspace" as const } : {}),
    };

    skills.push(discovered);
    if (!shadowedByWorkspace) {
      activeSkills.push(item.package);
    }
  }

  skills.push(...workspaceScan.invalid, ...globalScan.invalid);

  skills.sort((left, right) => {
    const leftKey = left.name ?? left.folderName;
    const rightKey = right.name ?? right.folderName;
    const nameOrder = leftKey.localeCompare(rightKey);
    if (nameOrder !== 0) {
      return nameOrder;
    }
    if (left.source !== right.source) {
      return left.source === "workspace" ? -1 : 1;
    }
    return left.folderName.localeCompare(right.folderName);
  });

  activeSkills.sort((left, right) => left.name.localeCompare(right.name));

  const diagnostics: SkillDiagnostic[] = [
    ...workspaceScan.rootDiagnostics,
    ...globalScan.rootDiagnostics,
    ...workspaceScan.invalid.flatMap((entry) => entry.diagnostics),
    ...globalScan.invalid.flatMap((entry) => entry.diagnostics),
  ];

  return {
    skills,
    activeSkills,
    diagnostics,
  };
}

/**
 * Loads explicitly requested skills by name, respecting deterministic
 * workspace-over-global precedence and returning actionable diagnostics when
 * any requested skill is missing or invalid.
 */
export async function loadSkills(
  options: SkillServiceOptions,
  names: readonly string[],
): Promise<SkillLoadResult> {
  const requested: string[] = [];
  const seen = new Set<string>();

  for (const rawName of names) {
    const trimmed = rawName.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    requested.push(trimmed);
  }

  if (requested.length === 0) {
    return { ok: true, skills: [] };
  }

  const discovery = await discoverSkills(options);
  const activeByName = new Map(
    discovery.activeSkills.map((pkg) => [pkg.name, pkg]),
  );
  const invalidByName = new Map<string, DiscoveredInvalidSkill[]>();

  for (const entry of discovery.skills) {
    if (entry.status === "invalid" && entry.name !== undefined) {
      const existing = invalidByName.get(entry.name) ?? [];
      existing.push(entry);
      invalidByName.set(entry.name, existing);
    }
  }

  const loaded: SkillPackage[] = [];
  const errorDiagnostics: SkillDiagnostic[] = [];

  for (const name of requested) {
    const invalidEntries = invalidByName.get(name);
    const active = activeByName.get(name);

    if (active !== undefined) {
      loaded.push(active);
      continue;
    }

    if (invalidEntries !== undefined && invalidEntries.length > 0) {
      const details = invalidEntries.flatMap((entry) => entry.diagnostics);
      errorDiagnostics.push({
        code: "SKILL_INVALID",
        skillName: name,
        message: `Skill "${name}" cannot be loaded because it failed validation: ${details.map((item) => item.message).join("; ")}`,
      });
      errorDiagnostics.push(...details);
      continue;
    }

    errorDiagnostics.push({
      code: "SKILL_NOT_FOUND",
      skillName: name,
      message: `Skill "${name}" was not found in workspace or global skills`,
    });
  }

  if (errorDiagnostics.length > 0) {
    const primary = errorDiagnostics[0]!;
    return {
      ok: false,
      error: primary,
      diagnostics: errorDiagnostics,
    };
  }

  return {
    ok: true,
    skills: loaded,
  };
}

/**
 * Converts loaded SkillPackages into provider-neutral ContextSkillEntry objects
 * ready for the context-management layer.
 */
export function toContextSkillEntries(
  skills: readonly SkillPackage[],
): ContextSkillEntry[] {
  return skills.map((skill) => {
    let instructions = skill.instructions;

    if (skill.resources.length > 0) {
      const resourceLines = skill.resources.map(
        (entry) => `- [${entry.kind}] ${entry.relativePath}`,
      );
      instructions = `${instructions}\n\nAvailable supporting files (read-only metadata; never executed automatically):\n${resourceLines.join("\n")}`;
    }

    return {
      name: skill.name,
      description: skill.description,
      instructions,
      source: skill.source,
    };
  });
}

/** Creates a small provider-neutral skill discovery and loading service. */
export function createSkillService(
  options: SkillServiceOptions,
): SkillService {
  return {
    list: () => discoverSkills(options),
    load: (names) => loadSkills(options, names),
    toContextEntries: toContextSkillEntries,
  };
}

/** Formats discovered skills and validation diagnostics for CLI and UI output. */
export function formatSkillDiscoveryList(
  discovery: SkillDiscoveryResult,
  selectedNames: readonly string[] = [],
): string {
  const selected = new Set(selectedNames);

  if (discovery.skills.length === 0 && discovery.diagnostics.length === 0) {
    return "No skills found in .itemd/skills or the global itemD skills directory.";
  }

  const lines: string[] = [];

  if (discovery.skills.length > 0) {
    lines.push("Available skills (workspace overrides global):");
    for (const skill of discovery.skills) {
      if (skill.status === "valid") {
        const flags: string[] = [skill.source];
        if (skill.overrides !== undefined && skill.overrides.length > 0) {
          flags.push(`overrides ${skill.overrides.join(", ")}`);
        }
        if (skill.shadowedBy !== undefined) {
          flags.push(`shadowed by ${skill.shadowedBy}`);
        } else if (selected.has(skill.name)) {
          flags.push("selected");
        } else {
          flags.push("valid");
        }
        lines.push(
          `  ${skill.name}  [${flags.join(" · ")}]  ${skill.package.description}`,
        );
      } else {
        const label = skill.name ?? skill.folderName;
        const summary = skill.diagnostics
          .map((item) => `${item.code}: ${item.message}`)
          .join("; ");
        lines.push(`  ${label}  [${skill.source} · invalid]  ${summary}`);
      }
    }
  }

  const rootDiagnostics = discovery.diagnostics.filter(
    (item) => item.skillName === undefined,
  );
  if (rootDiagnostics.length > 0 && discovery.skills.length === 0) {
    lines.push("Skill diagnostics:");
    for (const item of rootDiagnostics) {
      lines.push(`  [${item.source ?? "skills"}] ${item.code}: ${item.message}`);
    }
  }

  return lines.join("\n");
}
