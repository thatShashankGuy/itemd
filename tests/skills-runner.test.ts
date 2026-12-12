import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runAgent } from "../src/agent/runner.ts";
import { REDACTION_TOKEN } from "../src/context/redaction.ts";
import type { ModelAdapter } from "../src/model/adapter.ts";
import type { ModelCallOptions, ModelMessage } from "../src/model/types.ts";
import {
  createSkillService,
  formatSkillDiscoveryList,
} from "../src/skills/service.ts";
import { formatReplayEvent } from "../src/telemetry/trace.ts";
import { suggestTuiCommands } from "../src/ui/commands.ts";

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
): Promise<void> {
  const dir = join(root, folder);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), content, "utf8");
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("skills runner, trace, and UI command integration", () => {
  test("loads explicitly selected skills with workspace-over-global precedence into systemPrompt separate from user task", async () => {
    const workspace = await createTempDir("itemd-skill-run-ws-");
    const globalDir = await createTempDir("itemd-skill-run-global-");
    const workspaceSkillsDir = join(workspace, ".itemd", "skills");

    await writeSkill(
      globalDir,
      "lint-global",
      "---\nname: lint-rules\ndescription: Global lint\n---\nGlobal lint instructions.",
    );
    await writeSkill(
      workspaceSkillsDir,
      "lint-ws",
      "---\nname: lint-rules\ndescription: Workspace lint\n---\nWorkspace lint instructions with secret-val-123.",
    );

    const skillService = createSkillService({
      workspaceRoot: workspace,
      globalSkillsDir: globalDir,
    });

    let capturedOptions: ModelCallOptions | undefined;
    let capturedHistory: readonly ModelMessage[] = [];
    const adapter: ModelAdapter = {
      metadata: {
        provider: "deepseek",
        model: "deepseek-flash",
        effort: "high",
      },
      async call(history, _signal, options) {
        capturedHistory = history;
        capturedOptions = options;
        return {
          ok: true,
          message: { role: "assistant", content: "DONE: linted" },
          action: { type: "final", text: "DONE: linted" },
        };
      },
    };

    const result = await runAgent("Check lint issues", adapter, workspace, {
      skills: ["lint-rules"],
      skillService,
      context: { secrets: ["secret-val-123"] },
    });

    expect(result).toMatchObject({ ok: true, answer: "linted" });
    expect(capturedHistory).toEqual([
      { role: "user", content: "Check lint issues" },
    ]);
    expect(capturedOptions?.systemPrompt).toContain("## Active Skills");
    expect(capturedOptions?.systemPrompt).toContain(
      "### Skill: lint-rules (workspace)",
    );
    expect(capturedOptions?.systemPrompt).toContain(
      `Workspace lint instructions with ${REDACTION_TOKEN}.`,
    );
    expect(capturedOptions?.systemPrompt).not.toContain("secret-val-123");
    expect(capturedOptions?.systemPrompt).not.toContain(
      "Global lint instructions.",
    );

    // Trace run_start records selected skill metadata cleanly without leaking secrets.
    const trace = await readFile(join(workspace, result.tracePath), "utf8");
    expect(trace).not.toContain("secret-val-123");
    const runStart = JSON.parse(trace.split("\n")[0] ?? "null") as Record<
      string,
      unknown
    >;
    expect(runStart.skills).toEqual([
      { name: "lint-rules", source: "workspace" },
    ]);

    const replayText = formatReplayEvent(runStart, false);
    expect(replayText).toContain("skills: lint-rules (workspace)");
  });

  test("returns structured SKILL_LOAD_FAILED without invoking the model when a requested skill is missing or invalid", async () => {
    const workspace = await createTempDir("itemd-skill-fail-ws-");
    const globalDir = await createTempDir("itemd-skill-fail-global-");
    const skillService = createSkillService({
      workspaceRoot: workspace,
      globalSkillsDir: globalDir,
    });

    let modelCalled = false;
    const adapter: ModelAdapter = {
      metadata: {
        provider: "deepseek",
        model: "deepseek-flash",
        effort: "high",
      },
      async call() {
        modelCalled = true;
        return {
          ok: true,
          message: { role: "assistant", content: "DONE: unexpected" },
          action: { type: "final", text: "DONE: unexpected" },
        };
      },
    };

    const result = await runAgent("Check project", adapter, workspace, {
      skills: ["missing-skill"],
      skillService,
    });

    expect(modelCalled).toBe(false);
    expect(result).toMatchObject({
      ok: false,
      status: "failed",
      steps: 0,
      error: {
        code: "SKILL_LOAD_FAILED",
      },
    });
  });

  test("formats discovered skills with source, overrides, selection, and invalid status and exposes /skills & /skill commands", async () => {
    const workspace = await createTempDir("itemd-skill-fmt-ws-");
    const globalDir = await createTempDir("itemd-skill-fmt-global-");
    const workspaceSkillsDir = join(workspace, ".itemd", "skills");

    await writeSkill(
      globalDir,
      "style",
      "---\nname: style\ndescription: Global style\n---\nGlobal body.",
    );
    await writeSkill(
      workspaceSkillsDir,
      "style",
      "---\nname: style\ndescription: Workspace style\n---\nWorkspace body.",
    );
    await writeSkill(
      workspaceSkillsDir,
      "broken",
      "---\nname: BAD\ndescription: Broken\n---\nBody.",
    );

    const service = createSkillService({
      workspaceRoot: workspace,
      globalSkillsDir: globalDir,
    });
    const discovery = await service.list();
    const formatted = formatSkillDiscoveryList(discovery, ["style"]);

    expect(formatted).toContain("style  [workspace · overrides global · selected]");
    expect(formatted).toContain("style  [global · shadowed by workspace]");
    expect(formatted).toContain("broken  [workspace · invalid]");

    expect(
      suggestTuiCommands("/sk").map((command) => command.name),
    ).toEqual(["/skills", "/skill"]);
  });
});
