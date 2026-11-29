import { access, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { executeCommand, type CommandResult } from "./command.ts";
import { isRecord } from "../shared/runtime.ts";
import type { ToolResult } from "../tools/contracts.ts";
import { checkRegularFile, resolveWorkspaceFile } from "../workspace/files.ts";

export const CHECK_TIMEOUT_MS = 60_000;
const MAX_CHECK_CAPTURE_CHARS = 100_000;
export const MAX_CHECK_TAIL_CHARS = 20_000;

const DEFAULT_NPM_TEST_PLACEHOLDER =
  'echo "Error: no test specified" && exit 1';

export type ProjectCheckCommand = {
  executable: string;
  args: string[];
  display: string;
};

export type ProjectCheckOutput = {
  command: string;
  passed: boolean;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

export function truncateTail(
  text: string,
  maxChars = MAX_CHECK_TAIL_CHARS,
): { value: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { value: text, truncated: false };
  }

  return {
    value: `…[truncated]\n${text.slice(-maxChars)}`,
    truncated: true,
  };
}

async function fileExistsInWorkspace(
  workspaceRoot: string,
  relativePath: string,
): Promise<boolean> {
  const resolved = await resolveWorkspaceFile(workspaceRoot, relativePath);
  if (!resolved.ok) {
    return false;
  }

  try {
    await access(resolved.path);
    return true;
  } catch {
    return false;
  }
}

async function readPackageScripts(
  workspaceRoot: string,
): Promise<Record<string, string> | null> {
  const resolved = await resolveWorkspaceFile(workspaceRoot, "package.json");
  if (!resolved.ok) {
    return null;
  }

  const fileCheck = await checkRegularFile(resolved.path);
  if (!fileCheck.ok) {
    return null;
  }

  try {
    const parsed = JSON.parse(await readFile(resolved.path, "utf8")) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.scripts)) {
      return {};
    }

    const scripts: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed.scripts)) {
      if (typeof value === "string" && value.trim().length > 0) {
        scripts[key] = value.trim();
      }
    }

    return scripts;
  } catch {
    return null;
  }
}

function npmExecutable(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

export async function detectTestCommand(
  workspaceRoot: string,
  target?: string,
): Promise<
  | { ok: true; command: ProjectCheckCommand }
  | Extract<ToolResult<never>, { ok: false }>
> {
  let relativeTarget: string | undefined;

  if (target !== undefined) {
    const resolvedTarget = await resolveWorkspaceFile(workspaceRoot, target);
    if (!resolvedTarget.ok) {
      return resolvedTarget;
    }

    relativeTarget = relative(workspaceRoot, resolvedTarget.path).replaceAll(
      "\\",
      "/",
    );
  }

  const scripts = await readPackageScripts(workspaceRoot);
  const npmTestScript = scripts?.test;

  if (
    npmTestScript !== undefined &&
    npmTestScript !== DEFAULT_NPM_TEST_PLACEHOLDER
  ) {
    const args =
      relativeTarget === undefined ? ["test"] : ["test", "--", relativeTarget];
    return {
      ok: true,
      command: {
        executable: npmExecutable(),
        args,
        display: ["npm", ...args].join(" "),
      },
    };
  }

  const hasPyproject = await fileExistsInWorkspace(
    workspaceRoot,
    "pyproject.toml",
  );
  const hasPytestIni = await fileExistsInWorkspace(workspaceRoot, "pytest.ini");

  if (hasPyproject || hasPytestIni) {
    const args = [
      "-m",
      "pytest",
      ...(relativeTarget === undefined ? [] : [relativeTarget]),
    ];
    return {
      ok: true,
      command: {
        executable: "python3",
        args,
        display: ["python3", ...args].join(" "),
      },
    };
  }

  return {
    ok: false,
    error: {
      code: "CHECK_NOT_CONFIGURED",
      message:
        "No supported test command was detected (expected package.json scripts.test or pytest configuration)",
    },
  };
}

export async function detectTypecheckCommand(
  workspaceRoot: string,
): Promise<
  | { ok: true; command: ProjectCheckCommand }
  | Extract<ToolResult<never>, { ok: false }>
> {
  const scripts = await readPackageScripts(workspaceRoot);

  if (scripts?.typecheck !== undefined) {
    const args = ["run", "typecheck"];
    return {
      ok: true,
      command: {
        executable: npmExecutable(),
        args,
        display: "npm run typecheck",
      },
    };
  }

  const hasTsconfig = await fileExistsInWorkspace(
    workspaceRoot,
    "tsconfig.json",
  );
  if (hasTsconfig) {
    const localTsc = join("node_modules", "typescript", "bin", "tsc");
    const hasLocalTsc = await fileExistsInWorkspace(workspaceRoot, localTsc);
    if (hasLocalTsc) {
      return {
        ok: true,
        command: {
          executable: process.execPath,
          args: [localTsc, "--noEmit"],
          display: "tsc --noEmit",
        },
      };
    }
  }

  return {
    ok: false,
    error: {
      code: "CHECK_NOT_CONFIGURED",
      message:
        "No supported typecheck command was detected (expected package.json scripts.typecheck or local TypeScript with tsconfig.json)",
    },
  };
}

function buildCheckResult(
  commandDisplay: string,
  result: CommandResult,
  tailLimit = MAX_CHECK_TAIL_CHARS,
): ToolResult<ProjectCheckOutput> {
  const stdoutTail = truncateTail(result.stdout, tailLimit);
  const stderrTail = truncateTail(result.stderr, tailLimit);
  const payload: ProjectCheckOutput = {
    command: commandDisplay,
    passed: result.ok,
    exitCode: result.exitCode,
    signal: result.signal,
    durationMs: result.durationMs,
    stdout: stdoutTail.value,
    stderr: stderrTail.value,
    truncated:
      result.stdoutTruncated ||
      result.stderrTruncated ||
      stdoutTail.truncated ||
      stderrTail.truncated,
  };

  if (result.ok) {
    return { ok: true, output: payload };
  }

  if (result.cancelled) {
    return {
      ok: false,
      error: {
        code: "COMMAND_CANCELLED",
        message: `${commandDisplay} cancelled`,
        details: payload,
      },
    };
  }

  if (result.timedOut) {
    return {
      ok: false,
      error: {
        code: "COMMAND_TIMED_OUT",
        message: `${commandDisplay} exceeded ${CHECK_TIMEOUT_MS}ms`,
        details: payload,
      },
    };
  }

  if (result.error?.code === "SPAWN_FAILED") {
    return {
      ok: false,
      error: {
        code: "SPAWN_FAILED",
        message: result.error.message,
        details: payload,
      },
    };
  }

  return {
    ok: false,
    error: {
      code: "COMMAND_FAILED",
      message:
        stderrTail.value.trim() ||
        stdoutTail.value.trim() ||
        `${commandDisplay} exited with code ${result.exitCode ?? "unknown"}`,
      details: payload,
    },
  };
}

export async function runProjectTests(
  workspaceRoot: string,
  options: { target?: string } = {},
  signal?: AbortSignal,
  tailLimit = MAX_CHECK_TAIL_CHARS,
): Promise<ToolResult<ProjectCheckOutput>> {
  const detected = await detectTestCommand(workspaceRoot, options.target);
  if (!detected.ok) {
    return detected;
  }

  const result = await executeCommand(
    detected.command.executable,
    detected.command.args,
    workspaceRoot,
    CHECK_TIMEOUT_MS,
    MAX_CHECK_CAPTURE_CHARS,
    signal,
  );

  return buildCheckResult(detected.command.display, result, tailLimit);
}

export async function runProjectTypecheck(
  workspaceRoot: string,
  signal?: AbortSignal,
  tailLimit = MAX_CHECK_TAIL_CHARS,
): Promise<ToolResult<ProjectCheckOutput>> {
  const detected = await detectTypecheckCommand(workspaceRoot);
  if (!detected.ok) {
    return detected;
  }

  const result = await executeCommand(
    detected.command.executable,
    detected.command.args,
    workspaceRoot,
    CHECK_TIMEOUT_MS,
    MAX_CHECK_CAPTURE_CHARS,
    signal,
  );

  return buildCheckResult(detected.command.display, result, tailLimit);
}
