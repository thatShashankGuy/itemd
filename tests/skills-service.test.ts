import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createSkillService } from "../src/skills/service.ts";

const temporaryDirectories: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return realpath(dir);
}

async function writeSkill(
  root: string,
  folder: string,
  content: string,
): Promise<string> {
  const skillDir = join(root, folder);
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), content, "utf8");
  return skillDir;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("provider-neutral skill discovery, precedence, and loading service", () => {
  test("discovers global and workspace skills and gives workspace deterministic precedence", async () => {
    const workspace = await createTempDir("itemd-svc-ws-");
    const globalDir = await createTempDir("itemd-svc-global-");
    const workspaceSkillsDir = join(workspace, ".itemd", "skills");

    await writeSkill(
      globalDir,
      "review-global",
      "---\nname: code-review\ndescription: Global review\n---\nGlobal review instructions.",
    );
    await writeSkill(
      globalDir,
      "global-only",
      "---\nname: docs-style\ndescription: Global docs\n---\nWrite concise docs.",
    );
    await writeSkill(
      workspaceSkillsDir,
      "review-workspace",
      "---\nname: code-review\ndescription: Workspace review\n---\nWorkspace review instructions.",
    );

    const service = createSkillService({
      workspaceRoot: workspace,
      globalSkillsDir: globalDir,
    });
    const discovery = await service.list();

    expect(discovery.diagnostics).toEqual([]);
    expect(discovery.activeSkills.map((skill) => `${skill.name}:${skill.source}`)).toEqual([
      "code-review:workspace",
      "docs-style:global",
    ]);

    const workspaceReview = discovery.skills.find(
      (item) => item.name === "code-review" && item.source === "workspace",
    );
    const globalReview = discovery.skills.find(
      (item) => item.name === "code-review" && item.source === "global",
    );

    expect(workspaceReview).toMatchObject({
      status: "valid",
      active: true,
      overrides: ["global"],
    });
    expect(globalReview).toMatchObject({
      status: "valid",
      active: false,
      shadowedBy: "workspace",
    });

    const loaded = await service.load(["code-review", "docs-style"]);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.skills.map((s) => `${s.name}:${s.source}`)).toEqual([
        "code-review:workspace",
        "docs-style:global",
      ]);
      expect(loaded.skills[0]?.instructions).toBe("Workspace review instructions.");
      expect(loaded.skills[0]?.overriddenSources).toEqual(["global"]);
    }
  });

  test("isolates malformed skills and same-root duplicates without crashing discovery", async () => {
    const workspace = await createTempDir("itemd-svc-invalid-ws-");
    const globalDir = await createTempDir("itemd-svc-invalid-global-");
    const workspaceSkillsDir = join(workspace, ".itemd", "skills");

    await writeSkill(
      workspaceSkillsDir,
      "good",
      "---\nname: good-skill\ndescription: Valid skill\n---\nDo good work.",
    );
    await writeSkill(
      workspaceSkillsDir,
      "broken",
      "---\nname: BAD NAME\ndescription: ''\n---\n",
    );
    await writeSkill(
      workspaceSkillsDir,
      "dup-a",
      "---\nname: collided\ndescription: First\n---\nFirst body.",
    );
    await writeSkill(
      workspaceSkillsDir,
      "dup-b",
      "---\nname: collided\ndescription: Second\n---\nSecond body.",
    );

    const service = createSkillService({
      workspaceRoot: workspace,
      globalSkillsDir: globalDir,
    });
    const discovery = await service.list();

    expect(discovery.activeSkills.map((s) => s.name)).toEqual(["good-skill"]);
    expect(
      discovery.diagnostics.map((item) => item.code),
    ).toEqual(
      expect.arrayContaining([
        "INVALID_SKILL_NAME",
        "INVALID_SKILL_DESCRIPTION",
        "EMPTY_SKILL_INSTRUCTIONS",
        "DUPLICATE_SKILL_NAME",
      ]),
    );

    const loadMissing = await service.load(["does-not-exist"]);
    expect(loadMissing).toMatchObject({
      ok: false,
      error: { code: "SKILL_NOT_FOUND", skillName: "does-not-exist" },
    });

    const loadCollided = await service.load(["collided"]);
    expect(loadCollided).toMatchObject({
      ok: false,
      error: { code: "SKILL_INVALID", skillName: "collided" },
    });
  });

  test("does not silently fall back to a global skill when a workspace override fails validation", async () => {
    const workspace = await createTempDir("itemd-svc-override-ws-");
    const globalDir = await createTempDir("itemd-svc-override-global-");
    const outside = await createTempDir("itemd-svc-override-out-");
    const workspaceSkillsDir = join(workspace, ".itemd", "skills");

    await writeSkill(
      globalDir,
      "deploy",
      "---\nname: deploy-check\ndescription: Global deploy\n---\nGlobal deploy steps.",
    );

    const wsSkillDir = await writeSkill(
      workspaceSkillsDir,
      "deploy",
      "---\nname: deploy-check\ndescription: Workspace deploy\nresources: [resources/leak.md]\n---\nWorkspace deploy steps.",
    );
    await mkdir(join(wsSkillDir, "resources"), { recursive: true });
    await writeFile(join(outside, "secret.md"), "secret", "utf8");
    await symlink(
      join(outside, "secret.md"),
      join(wsSkillDir, "resources", "leak.md"),
    );

    const service = createSkillService({
      workspaceRoot: workspace,
      globalSkillsDir: globalDir,
    });
    const loaded = await service.load(["deploy-check"]);

    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.code).toBe("SKILL_INVALID");
      expect(loaded.diagnostics.map((d) => d.code)).toContain(
        "RESOURCE_OUTSIDE_SKILL",
      );
    }
  });

  test("converts loaded skill packages to ContextSkillEntry objects with supporting file inventory", async () => {
    const workspace = await createTempDir("itemd-svc-ctx-ws-");
    const globalDir = await createTempDir("itemd-svc-ctx-global-");
    const workspaceSkillsDir = join(workspace, ".itemd", "skills");

    const skillDir = await writeSkill(
      workspaceSkillsDir,
      "qa",
      "---\nname: qa-checks\ndescription: Verification checklist\nresources: [references/steps.md]\n---\nRun checks.",
    );
    await mkdir(join(skillDir, "references"), { recursive: true });
    await writeFile(join(skillDir, "references", "steps.md"), "Step 1", "utf8");

    const service = createSkillService({
      workspaceRoot: workspace,
      globalSkillsDir: globalDir,
    });
    const loaded = await service.load(["qa-checks"]);
    expect(loaded.ok).toBe(true);

    if (loaded.ok) {
      const entries = service.toContextEntries(loaded.skills);
      expect(entries).toEqual([
        {
          name: "qa-checks",
          description: "Verification checklist",
          source: "workspace",
          instructions:
            "Run checks.\n\nAvailable supporting files (read-only metadata; never executed automatically):\n- [resource] references/steps.md",
        },
      ]);
    }
  });
});
