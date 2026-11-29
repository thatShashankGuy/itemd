import { describe, expect, test } from "vitest";
import {
  collectConfigurationSecrets,
  formatActivitySnapshot,
  formatShellApprovalPanel,
  formatToolFinished,
  resolveOpenTuiTipPresentation,
  resolveShellApprovalKey,
} from "../src/ui/opentui-activity.ts";

describe("OpenTUI activity presentation", () => {
  test("formats a runtime activity snapshot", () => {
    expect(formatActivitySnapshot({
      phase: "executing_tool",
      message: "Running tsc",
      step: 3,
    })).toBe("step 3  •  executing_tool  •  Running tsc");
  });

  test("formats shell approval choices in one panel", () => {
    expect(formatShellApprovalPanel('"npm" "test"')).toContain(
      "[1] once    [2] allow this exact command later    [3] deny",
    );
  });

  test("resolves single-key shell approval presses for 1, 2, 3, and Escape", () => {
    expect(resolveShellApprovalKey({ name: "1", sequence: "1" })).toBe("once");
    expect(resolveShellApprovalKey({ name: "2", sequence: "2" })).toBe("always");
    expect(resolveShellApprovalKey({ name: "3", sequence: "3" })).toBe("deny");
    expect(resolveShellApprovalKey({ name: "escape" })).toBe("deny");
    expect(resolveShellApprovalKey({ name: "1", ctrl: true })).toBeNull();
    expect(resolveShellApprovalKey({ name: "a", sequence: "a" })).toBeNull();
  });

  test("shows a contextual tip only when busy and not preempted", () => {
    expect(
      resolveOpenTuiTipPresentation("Tip: use /replays to inspect runs.", {
        enabled: true,
        busy: true,
      }),
    ).toEqual({
      visible: true,
      content: "Tip: use /replays to inspect runs.",
    });

    expect(
      resolveOpenTuiTipPresentation("Tip: use /replays to inspect runs.", {
        enabled: true,
        busy: true,
        hasApprovalPrompt: true,
      }),
    ).toEqual({
      visible: false,
      content: "",
    });

    expect(
      resolveOpenTuiTipPresentation("Tip: use /replays to inspect runs.", {
        enabled: true,
        busy: true,
        hasBlockingOverlay: true,
      }),
    ).toEqual({
      visible: false,
      content: "",
    });

    expect(
      resolveOpenTuiTipPresentation("Tip: use /replays to inspect runs.", {
        enabled: false,
        busy: true,
      }),
    ).toEqual({
      visible: false,
      content: "",
    });
  });

  test("preserves readable contrast for dark and light panel tip tokens", () => {
    const relativeLuminance = (hex: string): number => {
      const channels = [1, 3, 5].map((offset) => {
        const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
        return channel <= 0.03928
          ? channel / 12.92
          : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
    };
    const contrastRatio = (foreground: string, background: string): number => {
      const lighter = Math.max(relativeLuminance(foreground), relativeLuminance(background));
      const darker = Math.min(relativeLuminance(foreground), relativeLuminance(background));
      return (lighter + 0.05) / (darker + 0.05);
    };

    // Dark theme: text (#f0f3f6) on panel (#161b22); Light theme: text (#1f2328) on panel (#ffffff)
    expect(contrastRatio("#f0f3f6", "#161b22")).toBeGreaterThanOrEqual(7);
    expect(contrastRatio("#1f2328", "#ffffff")).toBeGreaterThanOrEqual(7);
  });

  test("formats tool_finished for non-zero exits (COMMAND_FAILED) separately from harness errors", () => {
    const silentNonZero = formatToolFinished({
      toolName: "shell",
      result: {
        ok: false,
        error: {
          code: "COMMAND_FAILED",
          message: "Command exited with code 1",
          details: {
            ok: false,
            stdout: "",
            stderr: "",
            exitCode: 1,
            signal: null,
          },
        },
      },
    });
    expect(silentNonZero).toEqual({
      phase: "tool_exited",
      tone: "warning",
      transcriptMessage: "shell exited with code 1",
      activityMessage: "shell exited with code 1",
    });

    const stderrNonZero = formatToolFinished({
      toolName: "shell",
      result: {
        ok: false,
        error: {
          code: "COMMAND_FAILED",
          message: "AssertionError: expected 1 to be 2",
          details: {
            ok: false,
            stdout: "",
            stderr: "FAIL tests/sample.test.ts\nAssertionError: expected 1 to be 2\n",
            exitCode: 1,
            signal: null,
          },
        },
      },
    });
    expect(stderrNonZero.phase).toBe("tool_exited");
    expect(stderrNonZero.tone).toBe("warning");
    expect(stderrNonZero.transcriptMessage).toBe(
      "shell exited with code 1: FAIL tests/sample.test.ts AssertionError: expected 1 to be 2",
    );
  });

  test("formats tool_finished for COMMAND_DENIED across user denial, policy block, and approval error", () => {
    const userDenied = formatToolFinished({
      toolName: "shell",
      result: {
        ok: false,
        error: {
          code: "COMMAND_DENIED",
          message: "Shell command was not approved",
          details: { source: "user" },
        },
      },
    });
    expect(userDenied).toEqual({
      phase: "tool_denied",
      tone: "warning",
      transcriptMessage: "shell denied (not approved)",
      activityMessage: "shell denied",
    });

    const policyBlocked = formatToolFinished({
      toolName: "shell",
      result: {
        ok: false,
        error: {
          code: "COMMAND_DENIED",
          message: "Only read-only Git commands are allowed",
          details: { source: "policy" },
        },
      },
    });
    expect(policyBlocked).toEqual({
      phase: "tool_denied",
      tone: "warning",
      transcriptMessage:
        "shell blocked by policy: Only read-only Git commands are allowed",
      activityMessage:
        "shell blocked by policy: Only read-only Git commands are allowed",
    });

    const approvalFailed = formatToolFinished({
      toolName: "shell",
      result: {
        ok: false,
        error: {
          code: "COMMAND_DENIED",
          message: "Shell command approval failed",
          details: { source: "approval" },
        },
      },
    });
    expect(approvalFailed.phase).toBe("tool_failed");
    expect(approvalFailed.tone).toBe("error");
    expect(approvalFailed.transcriptMessage).toContain("approval failed");
  });

  test("formats tool_finished for COMMAND_TIMED_OUT and SPAWN_FAILED", () => {
    const timedOut = formatToolFinished({
      toolName: "shell",
      result: {
        ok: false,
        error: {
          code: "COMMAND_TIMED_OUT",
          message: "Command exceeded 30000ms",
        },
      },
    });
    expect(timedOut).toEqual({
      phase: "tool_timed_out",
      tone: "error",
      transcriptMessage: "shell timed out: Command exceeded 30000ms",
      activityMessage: "shell timed out: Command exceeded 30000ms",
    });

    const spawnFailed = formatToolFinished({
      toolName: "shell",
      result: {
        ok: false,
        error: {
          code: "SPAWN_FAILED",
          message: "spawn missing-bin ENOENT",
        },
      },
    });
    expect(spawnFailed).toEqual({
      phase: "tool_failed",
      tone: "error",
      transcriptMessage: "shell spawn failed: spawn missing-bin ENOENT",
      activityMessage: "shell spawn failed: spawn missing-bin ENOENT",
    });

    const nestedSpawnFailed = formatToolFinished({
      toolName: "shell",
      result: {
        ok: false,
        error: {
          code: "COMMAND_FAILED",
          message: "posix_spawnp failed.",
          details: {
            error: {
              code: "SPAWN_FAILED",
              message: "posix_spawnp failed.",
            },
          },
        },
      },
    });
    expect(nestedSpawnFailed.phase).toBe("tool_failed");
    expect(nestedSpawnFailed.tone).toBe("error");
    expect(nestedSpawnFailed.transcriptMessage).toBe(
      "shell spawn failed: posix_spawnp failed.",
    );
  });

  test("redacts credentials, strips ANSI escapes, and bounds long tool_finished diagnostics", () => {
    const secrets = collectConfigurationSecrets({
      apiKey: "super-secret-deepseek-key",
      webSearch: { enabled: true, serperApiKey: "serper-secret-key" },
    });
    const longDetail =
      `\u001B[31merror\u001B[0m DEEPSEEK_API_KEY=inline-val Bearer abcdef123456 ` +
      `super-secret-deepseek-key serper-secret-key sk-live1234567890 ` +
      "x".repeat(400);

    const presentation = formatToolFinished(
      {
        toolName: "shell",
        result: {
          ok: false,
          error: {
            code: "SPAWN_FAILED",
            message: longDetail,
          },
        },
      },
      { secrets },
    );

    expect(presentation.transcriptMessage).not.toContain("super-secret-deepseek-key");
    expect(presentation.transcriptMessage).not.toContain("serper-secret-key");
    expect(presentation.transcriptMessage).not.toContain("inline-val");
    expect(presentation.transcriptMessage).not.toContain("abcdef123456");
    expect(presentation.transcriptMessage).not.toContain("sk-live1234567890");
    expect(presentation.transcriptMessage).not.toContain("\u001B[");
    expect(presentation.transcriptMessage).toContain("[REDACTED]");
    expect(presentation.transcriptMessage.endsWith("…")).toBe(true);
    expect(presentation.transcriptMessage.length).toBeLessThanOrEqual(210);
    expect(presentation.activityMessage.length).toBeLessThanOrEqual(130);
  });

  test("surfaces PTY fallback diagnostics on successful tool completion", () => {
    const presentation = formatToolFinished({
      toolName: "shell",
      result: {
        ok: true,
        output: {
          ok: true,
          stdout: "v26.4.0\n",
          stderr: "",
          exitCode: 0,
          ptyFallbackReason: "PTY unavailable (posix_spawnp failed.); ran without PTY",
        },
      },
    });

    expect(presentation).toEqual({
      phase: "tool_finished",
      tone: "muted",
      transcriptMessage:
        "shell completed (PTY unavailable (posix_spawnp failed.); ran without PTY)",
      activityMessage: "shell completed (without PTY)",
    });
  });
});
