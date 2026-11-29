export const SKILL_FILE_NAME = "SKILL.md";
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_SKILL_FILE_BYTES = 100_000;
export const MAX_SKILL_DESCRIPTION_CHARS = 500;
export const MAX_SKILL_INSTRUCTIONS_CHARS = 64_000;
export const MAX_SKILL_RESOURCES = 50;

export type SkillSource = "workspace" | "global";

export type SkillResourceKind = "resource" | "script";

export type SkillDiagnosticCode =
  | "INVALID_FRONTMATTER"
  | "INVALID_SKILL_NAME"
  | "INVALID_SKILL_DESCRIPTION"
  | "EMPTY_SKILL_INSTRUCTIONS"
  | "SKILL_TOO_LARGE"
  | "INVALID_RESOURCE_PATH"
  | "RESOURCE_OUTSIDE_SKILL"
  | "RESOURCE_NOT_FOUND"
  | "SKILL_OUTSIDE_ROOT"
  | "SKILL_READ_FAILED"
  | "DUPLICATE_SKILL_NAME"
  | "SKILL_NOT_FOUND"
  | "SKILL_INVALID";

export type SkillDiagnostic = {
  readonly code: SkillDiagnosticCode;
  readonly message: string;
  readonly source?: SkillSource;
  readonly skillName?: string;
  readonly path?: string;
};

export type SkillResourceEntry = {
  readonly kind: SkillResourceKind;
  readonly relativePath: string;
  readonly declared: boolean;
};

export type SkillMetadata = {
  readonly name: string;
  readonly description: string;
  readonly resources: readonly string[];
  readonly scripts: readonly string[];
};

export type ParsedSkillDocument = {
  readonly metadata: SkillMetadata;
  readonly instructions: string;
};

export type SkillPackage = {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly source: SkillSource;
  readonly directoryPath: string;
  readonly manifestPath: string;
  readonly resources: readonly SkillResourceEntry[];
  readonly overriddenSources?: readonly SkillSource[];
};

export type DiscoveredValidSkill = {
  readonly status: "valid";
  readonly name: string;
  readonly folderName: string;
  readonly source: SkillSource;
  readonly directoryPath: string;
  readonly manifestPath: string;
  readonly package: SkillPackage;
  readonly active: boolean;
  readonly shadowedBy?: SkillSource;
  readonly overrides?: readonly SkillSource[];
};

export type DiscoveredInvalidSkill = {
  readonly status: "invalid";
  readonly name?: string;
  readonly folderName: string;
  readonly source: SkillSource;
  readonly directoryPath: string;
  readonly manifestPath: string;
  readonly diagnostics: readonly SkillDiagnostic[];
};

export type DiscoveredSkill = DiscoveredValidSkill | DiscoveredInvalidSkill;

export type SkillDiscoveryResult = {
  readonly skills: readonly DiscoveredSkill[];
  readonly activeSkills: readonly SkillPackage[];
  readonly diagnostics: readonly SkillDiagnostic[];
};

export type SkillLoadResult =
  | {
      readonly ok: true;
      readonly skills: readonly SkillPackage[];
    }
  | {
      readonly ok: false;
      readonly error: SkillDiagnostic;
      readonly diagnostics: readonly SkillDiagnostic[];
    };
