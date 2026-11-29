import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { validateToolCall } from "../src/tools/contracts.ts";
import { executeTool } from "../src/tools/dispatcher.ts";

const temporaryDirectories: string[] = [];

async function createWorkspace(): Promise<string> {
  const workspace = await realpath(
    await mkdtemp(join(tmpdir(), "itemd-file-tools-test-")),
  );
  temporaryDirectories.push(workspace);
  return workspace;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("workspace file tools", () => {
  test("creates, reads, edits, and deletes a file", async () => {
    const workspace = await createWorkspace();
    await mkdir(join(workspace, "src"));

    await expect(
      executeTool(
        {
          type: "write_file",
          path: "src/example.ts",
          content: "export const answer = 41;\n",
        },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: { path: "src/example.ts", bytes: 26, created: true },
    });

    await expect(
      executeTool({ type: "read_file", path: "src/example.ts" }, workspace),
    ).resolves.toEqual({
      ok: true,
      output: "export const answer = 41;\n",
    });

    await expect(
      executeTool(
        {
          type: "edit_file",
          path: "src/example.ts",
          oldText: "answer = 41",
          newText: "answer = 42",
        },
        workspace,
      ),
    ).resolves.toMatchObject({ ok: true });

    await expect(
      readFile(join(workspace, "src/example.ts"), "utf8"),
    ).resolves.toBe("export const answer = 42;\n");

    await expect(
      executeTool(
        { type: "delete_file", path: "src/example.ts" },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: { path: "src/example.ts" },
    });

    await expect(
      executeTool({ type: "read_file", path: "src/example.ts" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_NOT_FOUND" },
    });
  });

  test("lists files and searches literal source text", async () => {
    const workspace = await createWorkspace();
    await mkdir(join(workspace, "src"));
    await writeFile(
      join(workspace, "src", "one.ts"),
      "export function greet(): string {\n  return 'hello';\n}\n",
      "utf8",
    );
    await writeFile(join(workspace, "README.md"), "hello from docs\n", "utf8");
    await writeFile(join(workspace, ".env"), "SECRET=do-not-search\n", "utf8");

    await expect(
      executeTool({ type: "list_files" }, workspace),
    ).resolves.toMatchObject({
      ok: true,
      output: {
        entries: [
          { path: "README.md", type: "file" },
          { path: "src", type: "directory" },
        ],
      },
    });

    await expect(
      executeTool(
        { type: "search_files", query: "hello", path: "src" },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: {
        query: "hello",
        matches: [
          { path: "src/one.ts", line: 2, text: "  return 'hello';" },
        ],
        truncated: false,
      },
    });
  });

  test("rejects traversal and symlink escapes for writes and deletes", async () => {
    const workspace = await createWorkspace();
    const outside = await createWorkspace();
    await writeFile(join(outside, "secret.ts"), "secret", "utf8");

    await expect(
      executeTool(
        { type: "write_file", path: "../outside.ts", content: "unsafe" },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    if (process.platform !== "win32") {
      await symlink(join(outside, "secret.ts"), join(workspace, "linked.ts"));
      await symlink(
        join(outside, "missing.ts"),
        join(workspace, "dangling.ts"),
      );

      await expect(
        executeTool(
          { type: "write_file", path: "linked.ts", content: "unsafe" },
          workspace,
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });

      await expect(
        executeTool({ type: "delete_file", path: "linked.ts" }, workspace),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });

      await expect(
        executeTool(
          { type: "write_file", path: "dangling.ts", content: "unsafe" },
          workspace,
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });
    }
  });

  test("reads targeted line ranges with metadata while preserving full-file string output", async () => {
    const workspace = await createWorkspace();
    const lines = Array.from({ length: 6 }, (_, index) => `line-${index + 1}`);
    await writeFile(join(workspace, "notes.txt"), `${lines.join("\n")}\n`, "utf8");

    await expect(
      executeTool({ type: "read_file", path: "notes.txt" }, workspace),
    ).resolves.toEqual({
      ok: true,
      output: `${lines.join("\n")}\n`,
    });

    await expect(
      executeTool(
        { type: "read_file", path: "notes.txt", startLine: 2, endLine: 4 },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: {
        path: "notes.txt",
        startLine: 2,
        endLine: 4,
        totalLines: 6,
        content: "line-2\nline-3\nline-4",
        truncated: false,
      },
    });

    await expect(
      executeTool(
        { type: "read_file", path: "notes.txt", startLine: 5, endLine: 20 },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: {
        path: "notes.txt",
        startLine: 5,
        endLine: 6,
        totalLines: 6,
        content: "line-5\nline-6",
        truncated: false,
      },
    });

    await expect(
      executeTool(
        { type: "read_file", path: "notes.txt", startLine: 10 },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: {
        path: "notes.txt",
        startLine: 10,
        endLine: 9,
        totalLines: 6,
        content: "",
        truncated: false,
      },
    });

    const bigLines = Array.from({ length: 520 }, (_, index) => `row-${index + 1}`);
    await writeFile(join(workspace, "big.txt"), `${bigLines.join("\n")}\n`, "utf8");
    const capped = await executeTool(
      { type: "read_file", path: "big.txt", startLine: 1, endLine: 520 },
      workspace,
    );
    expect(capped).toMatchObject({
      ok: true,
      output: {
        startLine: 1,
        endLine: 500,
        totalLines: 520,
        truncated: true,
      },
    });

    expect(
      validateToolCall({ type: "read_file", path: "notes.txt", startLine: 0 }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
    expect(
      validateToolCall({
        type: "read_file",
        path: "notes.txt",
        startLine: 5,
        endLine: 3,
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });

  test("finds files recursively with glob matching, maxDepth, node_modules skipping, and symlink confinement", async () => {
    const workspace = await createWorkspace();
    const outside = await createWorkspace();
    await mkdir(join(workspace, "src", "nested"), { recursive: true });
    await mkdir(join(workspace, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(workspace, "README.md"), "# docs\n", "utf8");
    await writeFile(join(workspace, "src", "app.ts"), "export const a = 1;\n", "utf8");
    await writeFile(
      join(workspace, "src", "nested", "util.test.ts"),
      "export const b = 2;\n",
      "utf8",
    );
    await writeFile(
      join(workspace, "node_modules", "pkg", "index.ts"),
      "export const ignored = true;\n",
      "utf8",
    );
    await writeFile(join(workspace, ".env"), "SECRET=1\n", "utf8");
    await writeFile(join(outside, "escape.ts"), "export const escape = 1;\n", "utf8");

    if (process.platform !== "win32") {
      await symlink(
        join(outside, "escape.ts"),
        join(workspace, "src", "escape.ts"),
      );
    }

    await expect(
      executeTool({ type: "find_files", pattern: "*.ts" }, workspace),
    ).resolves.toEqual({
      ok: true,
      output: {
        path: ".",
        pattern: "*.ts",
        entries: ["src/app.ts", "src/nested/util.test.ts"],
        truncated: false,
      },
    });

    await expect(
      executeTool(
        { type: "find_files", pattern: "src/**/*.test.ts" },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: {
        path: ".",
        pattern: "src/**/*.test.ts",
        entries: ["src/nested/util.test.ts"],
        truncated: false,
      },
    });

    await expect(
      executeTool({ type: "find_files", maxDepth: 1 }, workspace),
    ).resolves.toEqual({
      ok: true,
      output: {
        path: ".",
        entries: ["README.md", "src/app.ts"],
        truncated: false,
      },
    });

    expect(
      validateToolCall({ type: "find_files", maxDepth: -1 }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });

  test("searches files with caseSensitive, regex, glob filters, and skips node_modules", async () => {
    const workspace = await createWorkspace();
    await mkdir(join(workspace, "src"), { recursive: true });
    await mkdir(join(workspace, "node_modules", "dep"), { recursive: true });
    await writeFile(
      join(workspace, "src", "alpha.ts"),
      "export const Answer = 42;\nexport const other = 7;\n",
      "utf8",
    );
    await writeFile(
      join(workspace, "README.md"),
      "The answer is 42.\n",
      "utf8",
    );
    await writeFile(
      join(workspace, "node_modules", "dep", "index.ts"),
      "export const Answer = 42;\n",
      "utf8",
    );

    await expect(
      executeTool(
        { type: "search_files", query: "answer", caseSensitive: false },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: {
        query: "answer",
        matches: [
          { path: "README.md", line: 1, text: "The answer is 42." },
          { path: "src/alpha.ts", line: 1, text: "export const Answer = 42;" },
        ],
        truncated: false,
      },
    });

    await expect(
      executeTool(
        {
          type: "search_files",
          query: "const\\s+\\w+\\s*=\\s*\\d+",
          regex: true,
          glob: "*.ts",
        },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: {
        query: "const\\s+\\w+\\s*=\\s*\\d+",
        matches: [
          { path: "src/alpha.ts", line: 1, text: "export const Answer = 42;" },
          { path: "src/alpha.ts", line: 2, text: "export const other = 7;" },
        ],
        truncated: false,
      },
    });

    expect(
      validateToolCall({
        type: "search_files",
        query: "[unterminated",
        regex: true,
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });

  test("creates nested directories idempotently and rejects unsafe targets", async () => {
    const workspace = await createWorkspace();
    const outside = await createWorkspace();
    await writeFile(join(workspace, "plain.txt"), "hello\n", "utf8");

    await expect(
      executeTool({ type: "create_directory", path: "src/a/b" }, workspace),
    ).resolves.toEqual({
      ok: true,
      output: { path: "src/a/b", created: true },
    });

    await expect(
      executeTool({ type: "create_directory", path: "src/a/b" }, workspace),
    ).resolves.toEqual({
      ok: true,
      output: { path: "src/a/b", created: false },
    });

    await expect(
      executeTool({ type: "create_directory", path: "plain.txt" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "FILE_NOT_REGULAR" },
    });

    await expect(
      executeTool({ type: "create_directory", path: "plain.txt/sub" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "FILE_NOT_REGULAR" },
    });

    await expect(
      executeTool({ type: "create_directory", path: "../escape" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    await expect(
      executeTool({ type: "create_directory", path: ".git/hooks" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_BLOCKED" },
    });

    if (process.platform !== "win32") {
      await symlink(outside, join(workspace, "escape-dir"));
      await expect(
        executeTool(
          { type: "create_directory", path: "escape-dir/nested" },
          workspace,
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });
    }
  });

  test("moves regular files safely with overwrite protection and boundary enforcement", async () => {
    const workspace = await createWorkspace();
    const outside = await createWorkspace();
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "old.ts"), "export const v = 1;\n", "utf8");
    await writeFile(join(workspace, "src", "existing.ts"), "export const v = 2;\n", "utf8");
    await writeFile(join(outside, "secret.ts"), "secret\n", "utf8");

    await expect(
      executeTool(
        { type: "move_file", from: "old.ts", to: "missing-dir/new.ts" },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_NOT_FOUND" },
    });

    await expect(
      executeTool(
        { type: "move_file", from: "old.ts", to: "src/existing.ts" },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_ALREADY_EXISTS" },
    });

    await expect(
      executeTool(
        { type: "move_file", from: "old.ts", to: "src/moved.ts" },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: { from: "old.ts", to: "src/moved.ts", overwritten: false },
    });

    await expect(
      readFile(join(workspace, "src", "moved.ts"), "utf8"),
    ).resolves.toBe("export const v = 1;\n");

    await expect(
      executeTool(
        {
          type: "move_file",
          from: "src/moved.ts",
          to: "src/existing.ts",
          overwrite: true,
        },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: {
        from: "src/moved.ts",
        to: "src/existing.ts",
        overwritten: true,
      },
    });

    await expect(
      readFile(join(workspace, "src", "existing.ts"), "utf8"),
    ).resolves.toBe("export const v = 1;\n");

    await expect(
      executeTool(
        { type: "move_file", from: "src", to: "src-renamed" },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "FILE_NOT_REGULAR" },
    });

    await expect(
      executeTool(
        { type: "move_file", from: "src/existing.ts", to: "../escape.ts" },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    await expect(
      executeTool(
        { type: "move_file", from: "src/existing.ts", to: ".env" },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_BLOCKED" },
    });

    if (process.platform !== "win32") {
      await symlink(join(outside, "secret.ts"), join(workspace, "linked.ts"));
      await expect(
        executeTool(
          { type: "move_file", from: "linked.ts", to: "src/copied.ts" },
          workspace,
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });
    }

    expect(
      validateToolCall({
        type: "move_file",
        from: "a.ts",
        to: "b.ts",
        overwrite: "yes",
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });

  test("applies multiple non-overlapping edits atomically with multi_edit_file", async () => {
    const workspace = await createWorkspace();
    await mkdir(join(workspace, "src"), { recursive: true });
    const filePath = join(workspace, "src", "multi.ts");
    const original = [
      'export const first = "alpha";',
      "export const middle = 1;",
      'export const last = "beta";',
      "",
    ].join("\n");
    await writeFile(filePath, original, "utf8");

    // Pass edits in reverse file order and swap values to verify matches use original content.
    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: "src/multi.ts",
          edits: [
            { oldText: 'last = "beta"', newText: 'last = "alpha"' },
            { oldText: 'first = "alpha"', newText: 'first = "beta"' },
          ],
        },
        workspace,
      ),
    ).resolves.toEqual({
      ok: true,
      output: {
        path: "src/multi.ts",
        appliedEdits: 2,
      },
    });

    await expect(readFile(filePath, "utf8")).resolves.toBe(
      [
        'export const first = "beta";',
        "export const middle = 1;",
        'export const last = "alpha";',
        "",
      ].join("\n"),
    );
  });

  test("leaves file untouched when any multi_edit_file replacement fails", async () => {
    const workspace = await createWorkspace();
    const outside = await createWorkspace();
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(outside, "secret.ts"), "export const s = 1;\n", "utf8");
    const filePath = join(workspace, "src", "atomic.ts");
    const original = [
      "const header = 'v1';",
      "const dup = 1;",
      "const dup = 1;",
      "const span = 'abcdef';",
      "",
    ].join("\n");
    await writeFile(filePath, original, "utf8");

    // 1) Missing target on second edit
    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: "src/atomic.ts",
          edits: [
            { oldText: "header = 'v1'", newText: "header = 'v2'" },
            { oldText: "nonexistent", newText: "replacement" },
          ],
        },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "EDIT_TEXT_NOT_FOUND",
        details: { editIndex: 1 },
      },
    });
    await expect(readFile(filePath, "utf8")).resolves.toBe(original);

    // 2) Non-unique target on second edit
    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: "src/atomic.ts",
          edits: [
            { oldText: "header = 'v1'", newText: "header = 'v2'" },
            { oldText: "const dup = 1;", newText: "const dup = 2;" },
          ],
        },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "EDIT_TEXT_NOT_UNIQUE",
        details: { editIndex: 1 },
      },
    });
    await expect(readFile(filePath, "utf8")).resolves.toBe(original);

    // 3) Overlapping spans
    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: "src/atomic.ts",
          edits: [
            { oldText: "'abcd", newText: "'XXXX" },
            { oldText: "cdef'", newText: "YYYY'" },
          ],
        },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "EDIT_OVERLAP",
        details: { editIndices: [0, 1] },
      },
    });
    await expect(readFile(filePath, "utf8")).resolves.toBe(original);

    // 4) Duplicate exact oldText across two edits also rejected as overlap
    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: "src/atomic.ts",
          edits: [
            { oldText: "header = 'v1'", newText: "header = 'v2'" },
            { oldText: "header = 'v1'", newText: "header = 'v3'" },
          ],
        },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "EDIT_OVERLAP" },
    });
    await expect(readFile(filePath, "utf8")).resolves.toBe(original);

    // 5) Resulting file size exceeds MAX_FILE_BYTES
    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: "src/atomic.ts",
          edits: [
            { oldText: "header = 'v1'", newText: "a".repeat(120_000) },
            { oldText: "span = 'abcdef'", newText: "b".repeat(90_000) },
          ],
        },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_TOOL_CALL" },
    });

    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: "src/atomic.ts",
          edits: [
            { oldText: "header = 'v1'", newText: "a".repeat(199_990) },
          ],
        },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "FILE_TOO_LARGE" },
    });
    await expect(readFile(filePath, "utf8")).resolves.toBe(original);

    // 6) Workspace boundary, blocked path, directory, and symlink escape
    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: "../escape.ts",
          edits: [{ oldText: "a", newText: "b" }],
        },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: ".env",
          edits: [{ oldText: "a", newText: "b" }],
        },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_BLOCKED" },
    });

    await expect(
      executeTool(
        {
          type: "multi_edit_file",
          path: "src",
          edits: [{ oldText: "a", newText: "b" }],
        },
        workspace,
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "FILE_NOT_REGULAR" },
    });

    if (process.platform !== "win32") {
      await symlink(join(outside, "secret.ts"), join(workspace, "linked-multi.ts"));
      await expect(
        executeTool(
          {
            type: "multi_edit_file",
            path: "linked-multi.ts",
            edits: [{ oldText: "s = 1", newText: "s = 2" }],
          },
          workspace,
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });
    }

    // 7) Runtime validation failures
    expect(
      validateToolCall({
        type: "multi_edit_file",
        path: "src/atomic.ts",
        edits: [],
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({
        type: "multi_edit_file",
        path: "src/atomic.ts",
        edits: [{ oldText: "", newText: "x" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });

    expect(
      validateToolCall({
        type: "multi_edit_file",
        path: "src/atomic.ts",
        edits: Array.from({ length: 51 }, (_, i) => ({
          oldText: `old-${i}`,
          newText: `new-${i}`,
        })),
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });

  test("inspects file and directory metadata safely with file_info", async () => {
    const workspace = await createWorkspace();
    const outside = await createWorkspace();
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(outside, "secret.txt"), "top-secret\n", "utf8");
    await writeFile(join(workspace, ".env"), "API_KEY=123\n", "utf8");
    await writeFile(
      join(workspace, "src", "sample.ts"),
      "const a = 1;\nconst b = 2;\n",
      "utf8",
    );
    await writeFile(join(workspace, "src", "empty.ts"), "", "utf8");
    await writeFile(
      join(workspace, "src", "binary.bin"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    );
    await writeFile(
      join(workspace, "src", "oversized.txt"),
      "x".repeat(205_000),
      "utf8",
    );

    const textInfo = await executeTool(
      { type: "file_info", path: "src/sample.ts" },
      workspace,
    );
    expect(textInfo).toMatchObject({
      ok: true,
      output: {
        path: "src/sample.ts",
        type: "file",
        isSymlink: false,
        sizeBytes: Buffer.byteLength("const a = 1;\nconst b = 2;\n", "utf8"),
        readableByReadFile: true,
        lineCount: 2,
        isBinary: false,
      },
    });
    if (textInfo.ok) {
      const output = textInfo.output as { modifiedAt: string };
      expect(Number.isNaN(Date.parse(output.modifiedAt))).toBe(false);
    }

    await expect(
      executeTool({ type: "file_info", path: "src/empty.ts" }, workspace),
    ).resolves.toMatchObject({
      ok: true,
      output: {
        type: "file",
        sizeBytes: 0,
        readableByReadFile: true,
        lineCount: 0,
        isBinary: false,
      },
    });

    await expect(
      executeTool({ type: "file_info", path: "src/binary.bin" }, workspace),
    ).resolves.toMatchObject({
      ok: true,
      output: {
        type: "file",
        sizeBytes: 6,
        readableByReadFile: true,
        lineCount: null,
        isBinary: true,
      },
    });

    await expect(
      executeTool({ type: "file_info", path: "src/oversized.txt" }, workspace),
    ).resolves.toMatchObject({
      ok: true,
      output: {
        type: "file",
        sizeBytes: 205_000,
        readableByReadFile: false,
        lineCount: null,
        isBinary: null,
      },
    });

    await expect(
      executeTool({ type: "file_info", path: "src" }, workspace),
    ).resolves.toMatchObject({
      ok: true,
      output: {
        path: "src",
        type: "directory",
        isSymlink: false,
        readableByReadFile: false,
        lineCount: null,
        isBinary: null,
      },
    });

    await expect(
      executeTool({ type: "file_info", path: "src/missing.ts" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_NOT_FOUND" },
    });

    await expect(
      executeTool({ type: "file_info", path: "../secret.txt" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    await expect(
      executeTool({ type: "file_info", path: ".env" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_BLOCKED" },
    });

    if (process.platform !== "win32") {
      await symlink(
        join(workspace, "src", "sample.ts"),
        join(workspace, "src", "alias.ts"),
      );
      await expect(
        executeTool({ type: "file_info", path: "src/alias.ts" }, workspace),
      ).resolves.toMatchObject({
        ok: true,
        output: {
          type: "file",
          isSymlink: true,
          lineCount: 2,
          isBinary: false,
        },
      });

      await symlink(
        join(outside, "secret.txt"),
        join(workspace, "escape-info.txt"),
      );
      await expect(
        executeTool({ type: "file_info", path: "escape-info.txt" }, workspace),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "PATH_OUTSIDE_WORKSPACE" },
      });
    }

    expect(
      validateToolCall({ type: "file_info", path: "   " }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
    expect(
      validateToolCall({ type: "file_info", path: "a\0b" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });

  test("reads multiple files concurrently with batch_read, isolates errors, and bounds total output", async () => {
    const workspace = await createWorkspace();
    const outside = await createWorkspace();
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(outside, "secret.txt"), "secret\n", "utf8");
    await writeFile(join(workspace, ".env"), "KEY=val\n", "utf8");
    await writeFile(
      join(workspace, "src", "first.ts"),
      "line1\nline2\nline3\n",
      "utf8",
    );
    await writeFile(
      join(workspace, "src", "second.ts"),
      "export const second = 2;\n",
      "utf8",
    );

    if (process.platform !== "win32") {
      await symlink(
        join(outside, "secret.txt"),
        join(workspace, "escape-batch.txt"),
      );
    }

    const batch = await executeTool(
      {
        type: "batch_read",
        files: [
          { path: "src/first.ts", startLine: 2, endLine: 3 },
          { path: "src/missing.ts" },
          { path: ".env" },
          { path: "../secret.txt" },
          ...(process.platform !== "win32"
            ? [{ path: "escape-batch.txt" }]
            : []),
          { path: "src/second.ts" },
        ],
      },
      workspace,
    );

    expect(batch).toMatchObject({
      ok: true,
      output: {
        truncated: false,
        results: [
          {
            path: "src/first.ts",
            ok: true,
            content: "line2\nline3",
            startLine: 2,
            endLine: 3,
            totalLines: 3,
            truncated: false,
          },
          {
            path: "src/missing.ts",
            ok: false,
            error: { code: "PATH_NOT_FOUND" },
          },
          {
            path: ".env",
            ok: false,
            error: { code: "PATH_BLOCKED" },
          },
          {
            path: "../secret.txt",
            ok: false,
            error: { code: "PATH_OUTSIDE_WORKSPACE" },
          },
          ...(process.platform !== "win32"
            ? [
                {
                  path: "escape-batch.txt",
                  ok: false,
                  error: { code: "PATH_OUTSIDE_WORKSPACE" },
                },
              ]
            : []),
          {
            path: "src/second.ts",
            ok: true,
            content: "export const second = 2;\n",
            truncated: false,
          },
        ],
      },
    });

    // Combined output cap (150,000 chars): two 90k files get capped deterministically.
    await writeFile(join(workspace, "src", "big1.txt"), "a".repeat(90_000), "utf8");
    await writeFile(join(workspace, "src", "big2.txt"), "b".repeat(90_000), "utf8");
    await writeFile(join(workspace, "src", "big3.txt"), "c".repeat(1_000), "utf8");

    const bounded = await executeTool(
      {
        type: "batch_read",
        files: [
          { path: "src/big1.txt" },
          { path: "src/big2.txt" },
          { path: "src/big3.txt" },
        ],
      },
      workspace,
    );
    expect(bounded.ok).toBe(true);
    if (bounded.ok) {
      const output = bounded.output as {
        totalChars: number;
        truncated: boolean;
        results: Array<{
          path: string;
          ok: boolean;
          content?: string;
          truncated?: boolean;
        }>;
      };
      expect(output.totalChars).toBe(150_000);
      expect(output.truncated).toBe(true);
      expect(output.results[0]).toMatchObject({
        path: "src/big1.txt",
        ok: true,
        truncated: false,
      });
      expect(output.results[0]?.content?.length).toBe(90_000);
      expect(output.results[1]).toMatchObject({
        path: "src/big2.txt",
        ok: true,
        truncated: true,
      });
      expect(output.results[1]?.content?.length).toBe(60_000);
      expect(output.results[2]).toMatchObject({
        path: "src/big3.txt",
        ok: true,
        content: "",
        truncated: true,
      });
    }

    // Validation boundaries
    expect(
      validateToolCall({ type: "batch_read", files: [] }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
    expect(
      validateToolCall({
        type: "batch_read",
        files: Array.from({ length: 21 }, (_, i) => ({ path: `f-${i}.ts` })),
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
    expect(
      validateToolCall({
        type: "batch_read",
        files: [{ path: "src/first.ts", startLine: 5, endLine: 2 }],
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });
});

describe("failure observations", () => {
  test("preserves command diagnostics for the model to explain", async () => {
    const workspace = await createWorkspace();
    const result = await executeTool(
      {
        type: "shell",
        executable: "node",
        args: ["--check", "missing-file.js"],
      },
      workspace,
      undefined,
      { shellMode: "auto" },
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "COMMAND_FAILED",
        details: {
          exitCode: 1,
          cwd: workspace,
        },
      },
    });

    if (!result.ok) {
      expect(JSON.stringify(result.error.details)).toContain("missing-file.js");
    }
  });
});
