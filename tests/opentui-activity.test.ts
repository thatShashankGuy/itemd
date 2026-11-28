import { describe, expect, test } from "vitest";
import {
  formatActivitySnapshot,
  formatShellApprovalPanel,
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

    // Dark theme: muted (#8b949e) on panel (#161b22); Light theme: muted (#59636e) on panel (#ffffff)
    expect(contrastRatio("#8b949e", "#161b22")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#59636e", "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });
});
