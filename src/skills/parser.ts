import { isRecord } from "../shared/runtime.ts";
import {
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_INSTRUCTIONS_CHARS,
  MAX_SKILL_RESOURCES,
  SKILL_NAME_PATTERN,
  type ParsedSkillDocument,
  type SkillDiagnostic,
} from "./contracts.ts";

const SUPPORTED_METADATA_KEYS = new Set([
  "name",
  "description",
  "resources",
  "scripts",
]);
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/;
const KEY_VALUE_PATTERN = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/;

export type FrontmatterParseResult =
  | {
      readonly ok: true;
      readonly rawMetadata: unknown;
      readonly body: string;
    }
  | {
      readonly ok: false;
      readonly diagnostic: SkillDiagnostic;
    };

export type SkillValidationResult =
  | {
      readonly ok: true;
      readonly document: ParsedSkillDocument;
    }
  | {
      readonly ok: false;
      readonly diagnostics: readonly SkillDiagnostic[];
    };

function diagnostic(
  code: SkillDiagnostic["code"],
  message: string,
): SkillDiagnostic {
  return { code, message };
}

function unquoteScalar(raw: string): { ok: true; value: string } | { ok: false; message: string } {
  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return { ok: true, value: "" };
  }

  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"') || trimmed.length < 2) {
      return { ok: false, message: "Unterminated double-quoted string in frontmatter" };
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "string") {
        return { ok: false, message: "Invalid double-quoted string in frontmatter" };
      }
      return { ok: true, value: parsed };
    } catch {
      return { ok: false, message: "Invalid escape sequence in double-quoted frontmatter string" };
    }
  }

  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'") || trimmed.length < 2) {
      return { ok: false, message: "Unterminated single-quoted string in frontmatter" };
    }
    return {
      ok: true,
      value: trimmed.slice(1, -1).replaceAll("''", "'"),
    };
  }

  return { ok: true, value: trimmed };
}

function parseInlineArray(
  raw: string,
): { ok: true; values: string[] } | { ok: false; message: string } {
  const trimmed = raw.trim();

  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return { ok: false, message: "Malformed inline list in frontmatter" };
  }

  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) {
    return { ok: true, values: [] };
  }

  const values: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index] ?? "";

    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }

    if (quote === '"' && character === "\\") {
      current += character;
      escaped = true;
      continue;
    }

    if (quote !== null) {
      current += character;
      if (character === quote) {
        quote = null;
      }
      continue;
    }

    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      continue;
    }

    if (character === ",") {
      const parsed = unquoteScalar(current);
      if (!parsed.ok) {
        return parsed;
      }
      values.push(parsed.value);
      current = "";
      continue;
    }

    current += character;
  }

  if (quote !== null) {
    return { ok: false, message: "Unterminated quoted item in inline frontmatter list" };
  }

  const finalItem = unquoteScalar(current);
  if (!finalItem.ok) {
    return finalItem;
  }
  values.push(finalItem.value);

  return { ok: true, values };
}

/**
 * Parses a SKILL.md document into an untrusted rawMetadata object and markdown
 * instructions body. Metadata must still be validated via validateSkillMetadata.
 */
export function parseSkillMarkdown(raw: string): FrontmatterParseResult {
  const normalized = raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");

  if (lines[0]?.trim() !== "---") {
    return {
      ok: false,
      diagnostic: diagnostic(
        "INVALID_FRONTMATTER",
        "SKILL.md must begin with YAML frontmatter delimited by ---",
      ),
    };
  }

  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === "---") {
      closingIndex = index;
      break;
    }
  }

  if (closingIndex === -1) {
    return {
      ok: false,
      diagnostic: diagnostic(
        "INVALID_FRONTMATTER",
        "SKILL.md frontmatter is missing a closing --- delimiter",
      ),
    };
  }

  const metadata: Record<string, unknown> = {};
  let activeListKey: string | null = null;

  for (let index = 1; index < closingIndex; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    if (/^\s+-\s+/.test(line) || /^-\s+/.test(line)) {
      if (activeListKey === null) {
        return {
          ok: false,
          diagnostic: diagnostic(
            "INVALID_FRONTMATTER",
            `Unexpected list item on frontmatter line ${index + 1}`,
          ),
        };
      }

      const itemText = trimmed.slice(1).trim();
      const parsedItem = unquoteScalar(itemText);
      if (!parsedItem.ok) {
        return {
          ok: false,
          diagnostic: diagnostic("INVALID_FRONTMATTER", parsedItem.message),
        };
      }

      const currentList = metadata[activeListKey];
      if (!Array.isArray(currentList)) {
        return {
          ok: false,
          diagnostic: diagnostic(
            "INVALID_FRONTMATTER",
            `Frontmatter field ${activeListKey} is not a list`,
          ),
        };
      }

      currentList.push(parsedItem.value);
      continue;
    }

    if (/^\s+/.test(line)) {
      return {
        ok: false,
        diagnostic: diagnostic(
          "INVALID_FRONTMATTER",
          `Unsupported indentation on frontmatter line ${index + 1}`,
        ),
      };
    }

    activeListKey = null;
    const match = KEY_VALUE_PATTERN.exec(line);
    if (match === null) {
      return {
        ok: false,
        diagnostic: diagnostic(
          "INVALID_FRONTMATTER",
          `Invalid frontmatter syntax on line ${index + 1}`,
        ),
      };
    }

    const key = match[1] ?? "";
    const rawValue = (match[2] ?? "").trim();

    if (Object.hasOwn(metadata, key)) {
      return {
        ok: false,
        diagnostic: diagnostic(
          "INVALID_FRONTMATTER",
          `Duplicate frontmatter field: ${key}`,
        ),
      };
    }

    if (rawValue.length === 0) {
      metadata[key] = [];
      activeListKey = key;
      continue;
    }

    if (rawValue.startsWith("[")) {
      const parsedArray = parseInlineArray(rawValue);
      if (!parsedArray.ok) {
        return {
          ok: false,
          diagnostic: diagnostic("INVALID_FRONTMATTER", parsedArray.message),
        };
      }
      metadata[key] = parsedArray.values;
      continue;
    }

    const parsedScalar = unquoteScalar(rawValue);
    if (!parsedScalar.ok) {
      return {
        ok: false,
        diagnostic: diagnostic("INVALID_FRONTMATTER", parsedScalar.message),
      };
    }

    metadata[key] = parsedScalar.value;
  }

  const body = lines.slice(closingIndex + 1).join("\n");

  return {
    ok: true,
    rawMetadata: metadata,
    body,
  };
}

function validateDeclaredPath(
  value: unknown,
  field: "resources" | "scripts",
  index: number,
): { ok: true; path: string } | { ok: false; diagnostic: SkillDiagnostic } {
  if (typeof value !== "string") {
    return {
      ok: false,
      diagnostic: diagnostic(
        "INVALID_RESOURCE_PATH",
        `${field}[${index}] must be a string relative path`,
      ),
    };
  }

  const trimmed = value.trim();

  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return {
      ok: false,
      diagnostic: diagnostic(
        "INVALID_RESOURCE_PATH",
        `${field}[${index}] must be a non-empty valid relative path`,
      ),
    };
  }

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    WINDOWS_DRIVE_PATTERN.test(trimmed)
  ) {
    return {
      ok: false,
      diagnostic: diagnostic(
        "INVALID_RESOURCE_PATH",
        `${field}[${index}] must be relative to the skill directory`,
      ),
    };
  }

  const normalized = trimmed.replaceAll("\\", "/");
  const segments = normalized.split("/");

  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return {
        ok: false,
        diagnostic: diagnostic(
          "INVALID_RESOURCE_PATH",
          `${field}[${index}] contains disallowed path segment: ${trimmed}`,
        ),
      };
    }
  }

  return { ok: true, path: normalized };
}

function validatePathList(
  rawValue: unknown,
  field: "resources" | "scripts",
  diagnostics: SkillDiagnostic[],
): string[] {
  if (rawValue === undefined) {
    return [];
  }

  if (!Array.isArray(rawValue)) {
    diagnostics.push(
      diagnostic("INVALID_RESOURCE_PATH", `${field} must be a list of relative paths`),
    );
    return [];
  }

  if (rawValue.length > MAX_SKILL_RESOURCES) {
    diagnostics.push(
      diagnostic(
        "INVALID_RESOURCE_PATH",
        `${field} cannot declare more than ${MAX_SKILL_RESOURCES} entries`,
      ),
    );
    return [];
  }

  const seen = new Set<string>();
  const validated: string[] = [];

  for (let index = 0; index < rawValue.length; index += 1) {
    const entry = validateDeclaredPath(rawValue[index], field, index);
    if (!entry.ok) {
      diagnostics.push(entry.diagnostic);
      continue;
    }

    if (!seen.has(entry.path)) {
      seen.add(entry.path);
      validated.push(entry.path);
    }
  }

  return validated;
}

/**
 * Validates untrusted skill metadata and markdown body at the trust boundary.
 */
export function validateSkillMetadata(
  rawMetadata: unknown,
  rawBody: string,
): SkillValidationResult {
  const diagnostics: SkillDiagnostic[] = [];

  if (!isRecord(rawMetadata) || Array.isArray(rawMetadata)) {
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          "INVALID_FRONTMATTER",
          "Skill metadata must be a key-value object",
        ),
      ],
    };
  }

  for (const key of Object.keys(rawMetadata)) {
    if (!SUPPORTED_METADATA_KEYS.has(key)) {
      diagnostics.push(
        diagnostic(
          "INVALID_FRONTMATTER",
          `Unsupported skill metadata field: ${key}`,
        ),
      );
    }
  }

  let name = "";
  if (typeof rawMetadata.name !== "string") {
    diagnostics.push(
      diagnostic("INVALID_SKILL_NAME", "Skill metadata must include a string name"),
    );
  } else {
    const trimmedName = rawMetadata.name.trim();
    if (!SKILL_NAME_PATTERN.test(trimmedName)) {
      diagnostics.push(
        diagnostic(
          "INVALID_SKILL_NAME",
          "Skill name must be 1-64 lowercase letters, digits, or hyphens starting with a letter or digit",
        ),
      );
    } else {
      name = trimmedName;
    }
  }

  let description = "";
  if (typeof rawMetadata.description !== "string") {
    diagnostics.push(
      diagnostic(
        "INVALID_SKILL_DESCRIPTION",
        "Skill metadata must include a string description",
      ),
    );
  } else {
    const trimmedDescription = rawMetadata.description.trim();
    if (trimmedDescription.length === 0) {
      diagnostics.push(
        diagnostic(
          "INVALID_SKILL_DESCRIPTION",
          "Skill description must not be empty",
        ),
      );
    } else if (trimmedDescription.length > MAX_SKILL_DESCRIPTION_CHARS) {
      diagnostics.push(
        diagnostic(
          "INVALID_SKILL_DESCRIPTION",
          `Skill description exceeds ${MAX_SKILL_DESCRIPTION_CHARS} characters`,
        ),
      );
    } else {
      description = trimmedDescription;
    }
  }

  const resources = validatePathList(
    rawMetadata.resources,
    "resources",
    diagnostics,
  );
  const scripts = validatePathList(rawMetadata.scripts, "scripts", diagnostics);

  const instructions = rawBody.trim();
  if (instructions.length === 0) {
    diagnostics.push(
      diagnostic(
        "EMPTY_SKILL_INSTRUCTIONS",
        "SKILL.md must include non-empty markdown instructions after frontmatter",
      ),
    );
  } else if (instructions.length > MAX_SKILL_INSTRUCTIONS_CHARS) {
    diagnostics.push(
      diagnostic(
        "SKILL_TOO_LARGE",
        `Skill instructions exceed ${MAX_SKILL_INSTRUCTIONS_CHARS} characters`,
      ),
    );
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  return {
    ok: true,
    document: {
      metadata: {
        name,
        description,
        resources,
        scripts,
      },
      instructions,
    },
  };
}

/** Parses and validates a complete SKILL.md UTF-8 document. */
export function parseAndValidateSkillDocument(
  raw: string,
): SkillValidationResult {
  if (Buffer.byteLength(raw, "utf8") > MAX_SKILL_FILE_BYTES) {
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          "SKILL_TOO_LARGE",
          `SKILL.md exceeds ${MAX_SKILL_FILE_BYTES} bytes`,
        ),
      ],
    };
  }

  const parsed = parseSkillMarkdown(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      diagnostics: [parsed.diagnostic],
    };
  }

  return validateSkillMetadata(parsed.rawMetadata, parsed.body);
}
