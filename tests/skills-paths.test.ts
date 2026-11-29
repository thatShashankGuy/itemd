import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  getGlobalSkillsDirectory,
  getWorkspaceSkillsDirectory,
  inventorySkillResources,
  resolveExistingSkillsRoot,
  resolveSkillDirectoryAndManifest,
  resolveSkillResourcePath,
} from "../src/skills/paths.ts";

const temporaryDirectories: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return realpath(dir);
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("skill path confinement and resource inventory", () => {
  test("computes workspace and global skill directories with env overrides", () => {
    expect(getWorkspaceSkillsDirectory("/tmp/project")).toBe(
      "/tmp/project/.itemd/skills",
    );
    expect(
      getGlobalSkillsDirectory({
        env: { ITEMD_GLOBAL_SKILLS_DIR: "/tmp/custom-global-skills" },
      }),
    ).toBe("/tmp/custom-global-skills");
    expect(
      getGlobalSkillsDirectory({
        configPath: "/tmp/itemd-home/config.json",
        env: {},
      }),
    ).toBe("/tmp/itemd-home/skills");
  });

  test("returns exists:false when skills root is missing and rejects symlinked workspace skills root", async () => {
    const workspace = await createTempDir("itemd-skills-ws-");
    const outside = await createTempDir("itemd-skills-out-");

    const missing = await resolveExistingSkillsRoot(
      getWorkspaceSkillsDirectory(workspace),
      "workspace",
      workspace,
    );
    expect(missing).toEqual({
      ok: true,
      exists: false,
      rootPath: join(workspace, ".itemd", "skills"),
    });

    await mkdir(join(workspace, ".itemd"), { recursive: true });
    await symlink(outside, join(workspace, ".itemd", "skills"));

    const escaped = await resolveExistingSkillsRoot(
      getWorkspaceSkillsDirectory(workspace),
      "workspace",
      workspace,
    );
    expect(escaped).toMatchObject({
      ok: false,
      diagnostic: { code: "SKILL_OUTSIDE_ROOT" },
    });
  });

  test("rejects symlinked skill directories and symlinked SKILL.md manifests escaping their root", async () => {
    const root = await createTempDir("itemd-skills-root-");
    const outside = await createTempDir("itemd-skills-escape-");
    await writeFile(join(outside, "SKILL.md"), "---\nname: bad\ndescription: x\n---\nHi", "utf8");

    // Symlinked folder pointing outside skills root
    await symlink(outside, join(root, "escaped-folder"));
    const folderEscape = await resolveSkillDirectoryAndManifest(
      root,
      "escaped-folder",
      "workspace",
    );
    expect(folderEscape).toMatchObject({
      ok: false,
      diagnostic: { code: "SKILL_OUTSIDE_ROOT" },
    });

    // Valid folder containing symlinked SKILL.md pointing outside the skill folder
    const validFolder = join(root, "bad-manifest");
    await mkdir(validFolder, { recursive: true });
    await symlink(join(outside, "SKILL.md"), join(validFolder, "SKILL.md"));

    const manifestEscape = await resolveSkillDirectoryAndManifest(
      root,
      "bad-manifest",
      "workspace",
    );
    expect(manifestEscape).toMatchObject({
      ok: false,
      diagnostic: { code: "SKILL_OUTSIDE_ROOT" },
    });
  });

  test("resolves bounded resource paths and rejects traversal, missing files, and symlink escapes", async () => {
    const skillDir = await createTempDir("itemd-skill-pkg-");
    const outside = await createTempDir("itemd-skill-outside-");
    await mkdir(join(skillDir, "resources"), { recursive: true });
    await writeFile(join(skillDir, "resources", "guide.md"), "Guide", "utf8");
    await writeFile(join(outside, "secret.txt"), "top-secret", "utf8");
    await symlink(
      join(outside, "secret.txt"),
      join(skillDir, "resources", "leak.txt"),
    );

    const valid = await resolveSkillResourcePath(
      skillDir,
      "resources/guide.md",
      "workspace",
      "demo",
    );
    expect(valid).toEqual({
      ok: true,
      filePath: join(skillDir, "resources", "guide.md"),
      relativePath: "resources/guide.md",
    });

    const traversal = await resolveSkillResourcePath(
      skillDir,
      "../outside/secret.txt",
      "workspace",
      "demo",
    );
    expect(traversal).toMatchObject({
      ok: false,
      diagnostic: { code: "RESOURCE_OUTSIDE_SKILL" },
    });

    const symlinkEscape = await resolveSkillResourcePath(
      skillDir,
      "resources/leak.txt",
      "workspace",
      "demo",
    );
    expect(symlinkEscape).toMatchObject({
      ok: false,
      diagnostic: { code: "RESOURCE_OUTSIDE_SKILL" },
    });

    const missing = await resolveSkillResourcePath(
      skillDir,
      "resources/missing.md",
      "workspace",
      "demo",
    );
    expect(missing).toMatchObject({
      ok: false,
      diagnostic: { code: "RESOURCE_NOT_FOUND" },
    });
  });

  test("inventories declared and discovered resources/scripts safely without executing anything", async () => {
    const skillDir = await createTempDir("itemd-skill-inv-");
    const outside = await createTempDir("itemd-skill-inv-out-");
    await mkdir(join(skillDir, "references"), { recursive: true });
    await mkdir(join(skillDir, "scripts"), { recursive: true });
    await writeFile(join(skillDir, "references", "checklist.md"), "Check", "utf8");
    await writeFile(join(skillDir, "scripts", "helper.py"), "print('hi')", "utf8");

    const clean = await inventorySkillResources(
      skillDir,
      ["references/checklist.md"],
      ["scripts/helper.py"],
      "workspace",
      "demo",
    );

    expect(clean).toEqual({
      ok: true,
      resources: [
        {
          kind: "resource",
          relativePath: "references/checklist.md",
          declared: true,
        },
        {
          kind: "script",
          relativePath: "scripts/helper.py",
          declared: true,
        },
      ],
    });

    // Adding an escaping symlink inside scripts/ surfaces RESOURCE_OUTSIDE_SKILL
    await writeFile(join(outside, "evil.sh"), "echo nope", "utf8");
    await symlink(join(outside, "evil.sh"), join(skillDir, "scripts", "evil.sh"));

    const compromised = await inventorySkillResources(
      skillDir,
      ["references/checklist.md"],
      ["scripts/helper.py"],
      "workspace",
      "demo",
    );

    expect(compromised.ok).toBe(false);
    if (!compromised.ok) {
      expect(compromised.diagnostics).toEqual([
        expect.objectContaining({ code: "RESOURCE_OUTSIDE_SKILL" }),
      ]);
    }
  });
});
