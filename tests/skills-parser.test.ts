import { describe, expect, test } from "vitest";
import { MAX_SKILL_FILE_BYTES } from "../src/skills/contracts.ts";
import {
  parseAndValidateSkillDocument,
  parseSkillMarkdown,
  validateSkillMetadata,
} from "../src/skills/parser.ts";

describe("skill frontmatter parser and trust-boundary validation", () => {
  test("parses valid SKILL.md with block lists, comments, quoted strings, and CRLF line endings", () => {
    const raw = [
      "---",
      "# Workspace skill header",
      'name: "vitest-runner"',
      "description: 'Run targeted Vitest suites cleanly'",
      "resources:",
      "  - references/guidelines.md",
      "  - resources/template.json",
      "scripts: [scripts/check.sh]",
      "---",
      "",
      "Always run `npm run check` before reporting completion.",
      "",
    ].join("\r\n");

    const result = parseAndValidateSkillDocument(raw);

    expect(result).toEqual({
      ok: true,
      document: {
        metadata: {
          name: "vitest-runner",
          description: "Run targeted Vitest suites cleanly",
          resources: ["references/guidelines.md", "resources/template.json"],
          scripts: ["scripts/check.sh"],
        },
        instructions:
          "Always run `npm run check` before reporting completion.",
      },
    });
  });

  test("rejects missing or unclosed frontmatter and duplicate keys", () => {
    expect(parseSkillMarkdown("# No frontmatter")).toMatchObject({
      ok: false,
      diagnostic: { code: "INVALID_FRONTMATTER" },
    });

    expect(
      parseSkillMarkdown("---\nname: demo\ndescription: missing end\n"),
    ).toMatchObject({
      ok: false,
      diagnostic: { code: "INVALID_FRONTMATTER" },
    });

    expect(
      parseSkillMarkdown(
        "---\nname: demo\nname: demo-two\ndescription: dup\n---\nBody",
      ),
    ).toMatchObject({
      ok: false,
      diagnostic: {
        code: "INVALID_FRONTMATTER",
        message: "Duplicate frontmatter field: name",
      },
    });
  });

  test("rejects invalid names, missing description, unknown fields, and empty instructions", () => {
    const result = parseAndValidateSkillDocument(
      [
        "---",
        "name: Bad_Name!",
        "description: ''",
        "extra_field: surprise",
        "---",
        "   ",
      ].join("\n"),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics.map((item) => item.code)).toEqual(
        expect.arrayContaining([
          "INVALID_FRONTMATTER",
          "INVALID_SKILL_NAME",
          "INVALID_SKILL_DESCRIPTION",
          "EMPTY_SKILL_INSTRUCTIONS",
        ]),
      );
    }
  });

  test("rejects path traversal, absolute paths, and null bytes in resources and scripts", () => {
    const result = parseAndValidateSkillDocument(
      [
        "---",
        "name: safe-skill",
        "description: Security boundary check",
        "resources:",
        "  - ../outside.txt",
        "  - /etc/passwd",
        "  - ./dot-segment.md",
        "scripts:",
        "  - C:\\windows\\script.ps1",
        "---",
        "Follow safe rules.",
      ].join("\n"),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics).toHaveLength(4);
      expect(
        result.diagnostics.every(
          (item) => item.code === "INVALID_RESOURCE_PATH",
        ),
      ).toBe(true);
    }
  });

  test("rejects oversized SKILL.md documents and non-object unknown metadata", () => {
    const oversized = `---\nname: huge\ndescription: big\n---\n${"x".repeat(MAX_SKILL_FILE_BYTES)}`;
    expect(parseAndValidateSkillDocument(oversized)).toMatchObject({
      ok: false,
      diagnostics: [{ code: "SKILL_TOO_LARGE" }],
    });

    expect(validateSkillMetadata(null, "Body")).toMatchObject({
      ok: false,
      diagnostics: [{ code: "INVALID_FRONTMATTER" }],
    });

    expect(
      validateSkillMetadata(["not", "an", "object"], "Body"),
    ).toMatchObject({
      ok: false,
      diagnostics: [{ code: "INVALID_FRONTMATTER" }],
    });
  });
});
