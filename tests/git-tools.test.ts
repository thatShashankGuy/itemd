import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { executeCommand } from "../src/execution/command.ts";
import {
  parseGitLogOutput,
  parseGitStatusOutput,
  runGitDiff,
} from "../src/git/operations.ts";
import { createModelAdapter } from "../src/model/factory.ts";
import { validateToolCall } from "../src/tools/contracts.ts";
import { executeTool } from "../src/tools/dispatcher.ts";

const temporaryDirectories: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "itemd-git-tools-test-")),
  );
  temporaryDirectories.push(dir);
  return dir;
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  const result = await executeCommand("git", args, cwd, 10_000);
  if (!result.ok) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr || result.error?.message}`,
    );
  }
}

async function initGitWorkspace(): Promise<string> {
  const workspace = await createTempDir();
  await runGit(workspace, ["init", "-b", "main"]);
  await runGit(workspace, ["config", "user.name", "Test User"]);
  await runGit(workspace, ["config", "user.email", "test@example.com"]);
  await runGit(workspace, ["config", "commit.gpgsign", "false"]);
  return workspace;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
});

describe("typed Git tool contracts", () => {
  test("validates git_status, git_diff, and git_log arguments", () => {
    expect(validateToolCall({ type: "git_status" })).toEqual({
      ok: true,
      call: { type: "git_status" },
    });

    expect(
      validateToolCall({ type: "git_diff", staged: true, path: "src/app.ts" }),
    ).toEqual({
      ok: true,
      call: { type: "git_diff", staged: true, path: "src/app.ts" },
    });

    expect(
      validateToolCall({ type: "git_log", limit: 5, path: "README.md" }),
    ).toEqual({
      ok: true,
      call: { type: "git_log", limit: 5, path: "README.md" },
    });

    expect(
      validateToolCall({ type: "git_diff", staged: "yes" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({ type: "git_diff", path: "   " }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({ type: "git_log", limit: 0 }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({ type: "git_log", limit: 51 }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({ type: "git_log", limit: 2.5 }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });

  test("parses porcelain status and delimited log output deterministically", () => {
    const parsedStatus = parseGitStatusOutput(
      [
        "## main...origin/main [ahead 1]",
        "M  src/staged.ts",
        " M src/unstaged.ts",
        "MM src/both.ts",
        "?? notes.txt",
      ].join("\n"),
    );

    expect(parsedStatus).toEqual({
      branch: "main",
      clean: false,
      staged: [
        { path: "src/staged.ts", status: "M" },
        { path: "src/both.ts", status: "M" },
      ],
      unstaged: [
        { path: "src/unstaged.ts", status: "M" },
        { path: "src/both.ts", status: "M" },
      ],
      untracked: ["notes.txt"],
      truncated: false,
    });

    const parsedLog = parseGitLogOutput(
      "abcdef123456\u001Fabcdef1\u001FJane Doe\u001F2026-11-28T10:00:00Z\u001Ffeat: add | pipes & \"quotes\"\u001E\n",
    );
    expect(parsedLog).toEqual({
      commits: [
        {
          hash: "abcdef123456",
          shortHash: "abcdef1",
          author: "Jane Doe",
          date: "2026-11-28T10:00:00Z",
          subject: 'feat: add | pipes & "quotes"',
        },
      ],
      truncated: false,
    });
  });

  test("advertises git_status, git_diff, and git_log in the DeepSeek tool schema", async () => {
    let tools: Array<{ function?: { name?: string } }> = [];
    const created = createModelAdapter(
      {
        provider: "deepseek",
        model: "deepseek-flash",
        effort: "high",
        apiKey: "test-key",
      },
      {
        fetchImplementation: (async (_url, init) => {
          const parsed = JSON.parse(String(init?.body)) as {
            tools?: Array<{ function?: { name?: string } }>;
          };
          tools = parsed.tools ?? [];
          return new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: "DONE: ok" } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }) as typeof fetch,
      },
    );

    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await created.adapter.call([{ role: "user", content: "check git" }]);
    const names = tools.map((tool) => tool.function?.name);
    expect(names).toEqual(
      expect.arrayContaining(["git_status", "git_diff", "git_log"]),
    );
  });
});

describe("typed Git tool execution", () => {
  test("returns NOT_A_GIT_REPO outside a Git repository", async () => {
    const dir = await createTempDir();

    await expect(executeTool({ type: "git_status" }, dir)).resolves.toMatchObject(
      { ok: false, error: { code: "NOT_A_GIT_REPO" } },
    );
    await expect(executeTool({ type: "git_diff" }, dir)).resolves.toMatchObject({
      ok: false,
      error: { code: "NOT_A_GIT_REPO" },
    });
    await expect(executeTool({ type: "git_log" }, dir)).resolves.toMatchObject({
      ok: false,
      error: { code: "NOT_A_GIT_REPO" },
    });
  });

  test("handles an initialized repo with no commits yet", async () => {
    const workspace = await initGitWorkspace();

    await expect(
      executeTool({ type: "git_status" }, workspace),
    ).resolves.toEqual({
      ok: true,
      output: {
        branch: "main",
        clean: true,
        staged: [],
        unstaged: [],
        untracked: [],
        truncated: false,
      },
    });

    await expect(executeTool({ type: "git_log" }, workspace)).resolves.toEqual({
      ok: true,
      output: {
        commits: [],
        truncated: false,
      },
    });
  });

  test("inspects status, staged/unstaged diffs, deleted files, and commit history without shell approval", async () => {
    const workspace = await initGitWorkspace();
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(join(workspace, "src", "b.ts"), "export const b = 1;\n", "utf8");
    await runGit(workspace, ["add", "."]);
    await runGit(workspace, ["commit", "-m", "chore: initial commit"]);

    await writeFile(join(workspace, "src", "a.ts"), "export const a = 2;\n", "utf8");
    await runGit(workspace, ["add", "src/a.ts"]);
    await runGit(workspace, ["commit", "-m", "feat: update a"]);

    await writeFile(join(workspace, "src", "a.ts"), "export const a = 3;\n", "utf8");
    await runGit(workspace, ["add", "src/a.ts"]);
    await writeFile(join(workspace, "src", "b.ts"), "export const b = 2;\n", "utf8");
    await writeFile(join(workspace, "untracked.txt"), "hello\n", "utf8");

    // Works in default ask mode with no shellApproval controller.
    const status = await executeTool({ type: "git_status" }, workspace);
    expect(status).toEqual({
      ok: true,
      output: {
        branch: "main",
        clean: false,
        staged: [{ path: "src/a.ts", status: "M" }],
        unstaged: [{ path: "src/b.ts", status: "M" }],
        untracked: ["untracked.txt"],
        truncated: false,
      },
    });

    const unstagedDiff = await executeTool(
      { type: "git_diff", path: "src/b.ts" },
      workspace,
    );
    expect(unstagedDiff).toMatchObject({
      ok: true,
      output: {
        staged: false,
        path: "src/b.ts",
        empty: false,
        truncated: false,
      },
    });
    if (unstagedDiff.ok) {
      const output = unstagedDiff.output as { diff: string };
      expect(output.diff).toContain("-export const b = 1;");
      expect(output.diff).toContain("+export const b = 2;");
      expect(output.diff).not.toContain("src/a.ts");
    }

    const stagedDiff = await executeTool(
      { type: "git_diff", staged: true },
      workspace,
    );
    expect(stagedDiff).toMatchObject({
      ok: true,
      output: { staged: true, empty: false, truncated: false },
    });
    if (stagedDiff.ok) {
      const output = stagedDiff.output as { diff: string };
      expect(output.diff).toContain("+export const a = 3;");
    }

    // Deleted tracked file diff still works while staying inside workspace.
    await unlink(join(workspace, "src", "b.ts"));
    const deletedDiff = await executeTool(
      { type: "git_diff", path: "src/b.ts" },
      workspace,
    );
    expect(deletedDiff).toMatchObject({
      ok: true,
      output: { path: "src/b.ts", empty: false },
    });

    const logAll = await executeTool({ type: "git_log", limit: 1 }, workspace);
    expect(logAll).toMatchObject({
      ok: true,
      output: {
        commits: [{ subject: "feat: update a", author: "Test User" }],
        truncated: false,
      },
    });

    const logB = await executeTool(
      { type: "git_log", path: "src/b.ts" },
      workspace,
    );
    expect(logB).toMatchObject({
      ok: true,
      output: {
        path: "src/b.ts",
        commits: [{ subject: "chore: initial commit" }],
      },
    });
  });

  test("rejects traversal, blocked paths, and symlink escapes in git_diff and git_log", async () => {
    const workspace = await initGitWorkspace();
    const outside = await createTempDir();
    await writeFile(join(outside, "secret.txt"), "top-secret\n", "utf8");
    await writeFile(join(workspace, ".env"), "SECRET=1\n", "utf8");

    await expect(
      executeTool({ type: "git_diff", path: "../outside.txt" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    await expect(
      executeTool({ type: "git_log", path: ".env" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_BLOCKED" },
    });

    await expect(
      executeTool({ type: "git_diff", path: ".git/config" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_BLOCKED" },
    });

    if (process.platform !== "win32") {
      await symlink(join(outside, "secret.txt"), join(workspace, "escape.txt"));
      await expect(
        executeTool({ type: "git_diff", path: "escape.txt" }, workspace),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });
    }
  });

  test("bounds oversized git_diff output and sets truncated flag", async () => {
    const workspace = await initGitWorkspace();
    await writeFile(join(workspace, "big.txt"), "a\n", "utf8");
    await runGit(workspace, ["add", "big.txt"]);
    await runGit(workspace, ["commit", "-m", "add big"]);
    await writeFile(join(workspace, "big.txt"), `${"line\n".repeat(200)}`, "utf8");

    const bounded = await runGitDiff(workspace, {}, undefined, 120);
    expect(bounded.ok).toBe(true);
    if (bounded.ok) {
      expect(bounded.output.truncated).toBe(true);
      expect(bounded.output.diff.length).toBeLessThanOrEqual(120);
    }
  });
});
