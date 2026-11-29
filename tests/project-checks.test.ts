import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  detectTestCommand,
  detectTypecheckCommand,
  runProjectTests,
  truncateTail,
} from "../src/execution/project-checks.ts";
import { validateToolCall } from "../src/tools/contracts.ts";
import { executeTool } from "../src/tools/dispatcher.ts";

const temporaryDirectories: string[] = [];

async function createWorkspace(): Promise<string> {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "itemd-project-checks-test-")),
  );
  temporaryDirectories.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
});

describe("project check contracts and helpers", () => {
  test("validates run_tests and run_typecheck tool calls", () => {
    expect(validateToolCall({ type: "run_tests" })).toEqual({
      ok: true,
      call: { type: "run_tests" },
    });
    expect(
      validateToolCall({ type: "run_tests", target: "tests/sample.test.ts" }),
    ).toEqual({
      ok: true,
      call: { type: "run_tests", target: "tests/sample.test.ts" },
    });
    expect(validateToolCall({ type: "run_typecheck" })).toEqual({
      ok: true,
      call: { type: "run_typecheck" },
    });

    expect(
      validateToolCall({ type: "run_tests", target: "--watch" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
    expect(
      validateToolCall({ type: "run_tests", target: "   " }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
    expect(
      validateToolCall({ type: "run_tests", target: 42 }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_TOOL_CALL" } });
  });

  test("preserves the failure tail when truncating long output", () => {
    const output = `${"noise\n".repeat(100)}FINAL FAILURE: expected 1 to be 2`;
    const truncated = truncateTail(output, 40);

    expect(truncated.truncated).toBe(true);
    expect(truncated.value).toContain("…[truncated]");
    expect(truncated.value).toContain("FINAL FAILURE: expected 1 to be 2");
  });

  test("detects configured npm, pytest, and local tsc commands safely", async () => {
    const empty = await createWorkspace();
    await expect(detectTestCommand(empty)).resolves.toMatchObject({
      ok: false,
      error: { code: "CHECK_NOT_CONFIGURED" },
    });
    await expect(detectTypecheckCommand(empty)).resolves.toMatchObject({
      ok: false,
      error: { code: "CHECK_NOT_CONFIGURED" },
    });

    // Default npm init placeholder should not be treated as a real test script.
    const placeholder = await createWorkspace();
    await writeFile(
      join(placeholder, "package.json"),
      JSON.stringify({
        scripts: {
          test: 'echo "Error: no test specified" && exit 1',
        },
      }),
      "utf8",
    );
    await expect(detectTestCommand(placeholder)).resolves.toMatchObject({
      ok: false,
      error: { code: "CHECK_NOT_CONFIGURED" },
    });

    // Python pytest project detection.
    const pyWorkspace = await createWorkspace();
    await writeFile(join(pyWorkspace, "pyproject.toml"), "[tool.pytest]\n", "utf8");
    await mkdir(join(pyWorkspace, "tests"));
    await writeFile(join(pyWorkspace, "tests", "test_app.py"), "def test_ok(): pass\n", "utf8");
    await expect(
      detectTestCommand(pyWorkspace, "tests/test_app.py"),
    ).resolves.toEqual({
      ok: true,
      command: {
        executable: "python3",
        args: ["-m", "pytest", "tests/test_app.py"],
        display: "python3 -m pytest tests/test_app.py",
      },
    });

    // Local tsc fallback when tsconfig.json and local typescript exist.
    const tsWorkspace = await createWorkspace();
    await writeFile(join(tsWorkspace, "tsconfig.json"), "{}\n", "utf8");
    await mkdir(join(tsWorkspace, "node_modules", "typescript", "bin"), {
      recursive: true,
    });
    await writeFile(
      join(tsWorkspace, "node_modules", "typescript", "bin", "tsc"),
      "#!/usr/bin/env node\n",
      "utf8",
    );
    await expect(detectTypecheckCommand(tsWorkspace)).resolves.toMatchObject({
      ok: true,
      command: {
        display: "tsc --noEmit",
      },
    });
  });
});

describe("project check tool execution", () => {
  test("executes passing and failing npm test and typecheck scripts without shell approval", async () => {
    const workspace = await createWorkspace();
    await mkdir(join(workspace, "tests"));
    await writeFile(join(workspace, "tests", "unit.js"), "// marker\n", "utf8");
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({
        name: "fixture",
        scripts: {
          test: "node -e \"console.log('PASSED', process.argv.slice(1).join(' '))\"",
          typecheck: "node -e \"console.log('TYPES OK')\"",
        },
      }),
      "utf8",
    );

    const passedTests = await executeTool(
      { type: "run_tests", target: "tests/unit.js" },
      workspace,
    );
    expect(passedTests).toMatchObject({
      ok: true,
      output: {
        command: "npm test -- tests/unit.js",
        passed: true,
        exitCode: 0,
      },
    });
    if (passedTests.ok) {
      const output = passedTests.output as { stdout: string };
      expect(output.stdout).toContain("PASSED tests/unit.js");
    }

    const passedTypecheck = await executeTool(
      { type: "run_typecheck" },
      workspace,
    );
    expect(passedTypecheck).toMatchObject({
      ok: true,
      output: {
        command: "npm run typecheck",
        passed: true,
        exitCode: 0,
      },
    });

    // Failing test returns COMMAND_FAILED with structured details and failure tail.
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({
        name: "fixture",
        scripts: {
          test: "node -e \"console.error('ASSERT_FAIL_TAIL'); process.exit(1)\"",
          typecheck: "node -e \"console.error('TS2322 type mismatch'); process.exit(2)\"",
        },
      }),
      "utf8",
    );

    const failedTests = await runProjectTests(workspace, {}, undefined, 100);
    expect(failedTests).toMatchObject({
      ok: false,
      error: {
        code: "COMMAND_FAILED",
        details: {
          passed: false,
          exitCode: 1,
        },
      },
    });
    if (!failedTests.ok) {
      expect(failedTests.error.message).toContain("ASSERT_FAIL_TAIL");
    }

    const failedTypecheck = await executeTool(
      { type: "run_typecheck" },
      workspace,
    );
    expect(failedTypecheck).toMatchObject({
      ok: false,
      error: {
        code: "COMMAND_FAILED",
        details: {
          passed: false,
          exitCode: 2,
        },
      },
    });
    if (!failedTypecheck.ok) {
      expect(failedTypecheck.error.message).toContain("TS2322 type mismatch");
    }
  });

  test("rejects traversal and blocked paths in run_tests.target", async () => {
    const workspace = await createWorkspace();
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({ scripts: { test: "node --version" } }),
      "utf8",
    );
    await writeFile(join(workspace, ".env"), "SECRET=1\n", "utf8");

    await expect(
      executeTool({ type: "run_tests", target: "../outside.test.ts" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    await expect(
      executeTool({ type: "run_tests", target: ".env" }, workspace),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "PATH_BLOCKED" },
    });
  });
});
