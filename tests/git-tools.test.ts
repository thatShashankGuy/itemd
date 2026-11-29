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
  parseGitBlamePorcelain,
  parseGitLogOutput,
  parseGitStatusOutput,
  runGitBlame,
  runGitDiff,
  runGitShow,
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

    expect(
      validateToolCall({ type: "git_show", ref: "HEAD", path: "src/app.ts" }),
    ).toEqual({
      ok: true,
      call: { type: "git_show", ref: "HEAD", path: "src/app.ts" },
    });

    expect(
      validateToolCall({ type: "git_show", ref: "--stat" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({ type: "git_show", ref: "HEAD:.env" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({ type: "git_show", ref: "HEAD~1 --all" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({
        type: "git_blame",
        path: "src/app.ts",
        startLine: 2,
        endLine: 10,
      }),
    ).toEqual({
      ok: true,
      call: {
        type: "git_blame",
        path: "src/app.ts",
        startLine: 2,
        endLine: 10,
      },
    });

    expect(
      validateToolCall({
        type: "git_blame",
        path: "src/app.ts",
        startLine: 5,
        endLine: 3,
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({
        type: "git_blame",
        path: "   ",
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });

  test("parses line-porcelain git blame output deterministically", () => {
    const sample = [
      "1111111111111111111111111111111111111111 1 1 1",
      "author Alice",
      "author-mail <alice@example.com>",
      "author-time 1700000000",
      "author-tz +0000",
      "summary feat: first line",
      "filename src/app.ts",
      "\tconst a = 1;",
      "2222222222222222222222222222222222222222 2 2 1",
      "author Bob",
      "author-mail <bob@example.com>",
      "author-time 1700003600",
      "author-tz +0000",
      "summary fix: second line",
      "filename src/app.ts",
      "\tconst b = 2;",
    ].join("\n");

    expect(parseGitBlamePorcelain(sample, false)).toEqual({
      lines: [
        {
          line: 1,
          hash: "1111111111111111111111111111111111111111",
          shortHash: "1111111",
          author: "Alice",
          date: new Date(1700000000 * 1000).toISOString(),
          summary: "feat: first line",
          text: "const a = 1;",
        },
        {
          line: 2,
          hash: "2222222222222222222222222222222222222222",
          shortHash: "2222222",
          author: "Bob",
          date: new Date(1700003600 * 1000).toISOString(),
          summary: "fix: second line",
          text: "const b = 2;",
        },
      ],
      truncated: false,
    });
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

  test("inspects commits with git_show, enforces boundaries, and truncates oversized output", async () => {
    const nonGit = await createTempDir();
    await expect(
      executeTool({ type: "git_show", ref: "HEAD" }, nonGit),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "NOT_A_GIT_REPO" },
    });

    const workspace = await initGitWorkspace();
    const outside = await createTempDir();
    await writeFile(join(outside, "secret.txt"), "top-secret\n", "utf8");
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await writeFile(join(workspace, "src", "b.ts"), "export const b = 2;\n", "utf8");
    await runGit(workspace, ["add", "."]);
    await runGit(workspace, ["commit", "-m", "feat: add a and b"]);

    const fullShow = await executeTool({ type: "git_show", ref: "HEAD" }, workspace);
    expect(fullShow.ok).toBe(true);
    if (fullShow.ok) {
      const output = fullShow.output as { ref: string; output: string; truncated: boolean };
      expect(output.ref).toBe("HEAD");
      expect(output.output).toContain("feat: add a and b");
      expect(output.output).toContain("export const a = 1;");
      expect(output.output).toContain("export const b = 2;");
      expect(output.truncated).toBe(false);
    }

    const scopedShow = await executeTool(
      { type: "git_show", ref: "HEAD", path: "src/a.ts" },
      workspace,
    );
    expect(scopedShow.ok).toBe(true);
    if (scopedShow.ok) {
      const output = scopedShow.output as { path?: string; output: string };
      expect(output.path).toBe("src/a.ts");
      expect(output.output).toContain("export const a = 1;");
      expect(output.output).not.toContain("export const b = 2;");
    }

    await expect(
      executeTool({ type: "git_show", ref: "does-not-exist" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "GIT_FAILED" },
    });

    await expect(
      executeTool({ type: "git_show", ref: "HEAD", path: "../outside.txt" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    await expect(
      executeTool({ type: "git_show", ref: "HEAD", path: ".env" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_BLOCKED" },
    });

    if (process.platform !== "win32") {
      await symlink(join(outside, "secret.txt"), join(workspace, "escape-show.txt"));
      await expect(
        executeTool({ type: "git_show", ref: "HEAD", path: "escape-show.txt" }, workspace),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });
    }

    const bounded = await runGitShow(workspace, { ref: "HEAD" }, undefined, 80);
    expect(bounded.ok).toBe(true);
    if (bounded.ok) {
      expect(bounded.output.truncated).toBe(true);
      expect(bounded.output.output.length).toBeLessThanOrEqual(80);
    }
  });

  test("inspects line authorship with git_blame, bounds ranges, and enforces boundaries", async () => {
    const nonGit = await createTempDir();
    await writeFile(join(nonGit, "plain.txt"), "hello\n", "utf8");
    await expect(
      executeTool({ type: "git_blame", path: "plain.txt" }, nonGit),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "NOT_A_GIT_REPO" },
    });

    const workspace = await initGitWorkspace();
    const outside = await createTempDir();
    await writeFile(join(outside, "secret.txt"), "top-secret\n", "utf8");
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "src", "empty.ts"), "", "utf8");
    await writeFile(
      join(workspace, "src", "history.ts"),
      "const first = 1;\nconst second = 2;\n",
      "utf8",
    );
    await runGit(workspace, ["add", "."]);
    await runGit(workspace, ["commit", "-m", "feat: first two lines"]);

    await writeFile(
      join(workspace, "src", "history.ts"),
      "const first = 1;\nconst second = 2;\nconst third = 3;\nconst fourth = 4;\n",
      "utf8",
    );
    await runGit(workspace, ["add", "src/history.ts"]);
    await runGit(workspace, ["commit", "-m", "feat: add third and fourth lines"]);

    const ranged = await executeTool(
      { type: "git_blame", path: "src/history.ts", startLine: 2, endLine: 3 },
      workspace,
    );
    expect(ranged.ok).toBe(true);
    if (ranged.ok) {
      const output = ranged.output as {
        path: string;
        startLine: number;
        endLine: number;
        totalLines: number;
        truncated: boolean;
        lines: Array<{ line: number; author: string; summary: string; text: string }>;
      };
      expect(output.path).toBe("src/history.ts");
      expect(output.startLine).toBe(2);
      expect(output.endLine).toBe(3);
      expect(output.totalLines).toBe(4);
      expect(output.truncated).toBe(false);
      expect(output.lines).toMatchObject([
        {
          line: 2,
          author: "Test User",
          summary: "feat: first two lines",
          text: "const second = 2;",
        },
        {
          line: 3,
          author: "Test User",
          summary: "feat: add third and fourth lines",
          text: "const third = 3;",
        },
      ]);
    }

    const capped = await runGitBlame(
      workspace,
      { path: "src/history.ts", startLine: 1 },
      undefined,
      2,
    );
    expect(capped.ok).toBe(true);
    if (capped.ok) {
      expect(capped.output.lines.map((entry) => entry.line)).toEqual([1, 2]);
      expect(capped.output.truncated).toBe(true);
      expect(capped.output.totalLines).toBe(4);
    }

    const pastEof = await executeTool(
      { type: "git_blame", path: "src/history.ts", startLine: 10 },
      workspace,
    );
    expect(pastEof).toEqual({
      ok: true,
      output: {
        path: "src/history.ts",
        startLine: 10,
        endLine: 9,
        totalLines: 4,
        lines: [],
        truncated: false,
      },
    });

    const emptyBlame = await executeTool(
      { type: "git_blame", path: "src/empty.ts" },
      workspace,
    );
    expect(emptyBlame).toEqual({
      ok: true,
      output: {
        path: "src/empty.ts",
        startLine: 1,
        endLine: 0,
        totalLines: 0,
        lines: [],
        truncated: false,
      },
    });

    await expect(
      executeTool({ type: "git_blame", path: "src" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "FILE_NOT_REGULAR" },
    });

    await expect(
      executeTool({ type: "git_blame", path: "../outside.txt" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    await expect(
      executeTool({ type: "git_blame", path: ".env" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_BLOCKED" },
    });

    if (process.platform !== "win32") {
      await symlink(join(outside, "secret.txt"), join(workspace, "escape-blame.txt"));
      await expect(
        executeTool({ type: "git_blame", path: "escape-blame.txt" }, workspace),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });
    }
  });
});
