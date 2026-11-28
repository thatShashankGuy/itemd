import { describe, expect, test } from "vitest";
import {
  ContextualTipController,
  ContextualTipScheduler,
  DEFAULT_TIP_INITIAL_DELAY_MS,
  DEFAULT_TIP_ROTATION_INTERVAL_MS,
  TIP_CATALOG,
  formatContextualTip,
  getEligibleTips,
  resolveVisibleTip,
  shouldShowContextualTip,
  type ContextualTip,
  type TipTimerHandle,
} from "../src/ui/tips.ts";

describe("contextual tip catalog", () => {
  test("contains unique, static, control-character-free tips", () => {
    const ids = new Set<string>();

    for (const tip of TIP_CATALOG) {
      expect(tip.id.length).toBeGreaterThan(0);
      expect(ids.has(tip.id)).toBe(false);
      ids.add(tip.id);
      expect(tip.text.trim().length).toBeGreaterThan(0);
      expect(/[\u0000-\u001F\u007F]/.test(tip.text)).toBe(false);
      expect(formatContextualTip(tip)).toBe(`Tip: ${tip.text}`);
    }
  });

  test("filters terminal-only tips out of the web surface", () => {
    const openTuiIds = getEligibleTips("opentui").map((tip) => tip.id);
    const webIds = getEligibleTips("web").map((tip) => tip.id);

    expect(openTuiIds).toContain("editor-composer");
    expect(webIds).not.toContain("editor-composer");
    expect(webIds).toContain("replays-inspect");
    expect(webIds).toContain("shell-prefix");
  });

  test("filters tips by optional activity phase", () => {
    const catalog: readonly ContextualTip[] = [
      { id: "any-phase", text: "works anytime.", category: "commands" },
      {
        id: "tool-only",
        text: "only during tool execution.",
        category: "shell",
        phases: ["executing_tool"],
      },
    ];

    expect(
      getEligibleTips("opentui", "thinking", catalog).map((tip) => tip.id),
    ).toEqual(["any-phase"]);
    expect(
      getEligibleTips("opentui", "executing_tool", catalog).map((tip) => tip.id),
    ).toEqual(["any-phase", "tool-only"]);
  });
});

describe("contextual tip rotation and session state", () => {
  test("rotates deterministically without repeating within a session", () => {
    const catalog: readonly ContextualTip[] = [
      { id: "first", text: "first tip.", category: "commands" },
      { id: "second", text: "second tip.", category: "shell" },
      { id: "third", text: "third tip.", category: "sessions" },
    ];
    const controller = new ContextualTipController({
      surface: "opentui",
      seed: 0,
      catalog,
    });

    const firstPass = [
      controller.nextTip()?.id,
      controller.nextTip()?.id,
      controller.nextTip()?.id,
    ];
    expect(firstPass).toEqual(["first", "second", "third"]);

    // After exhausting the session pool, wraparound still avoids repeating the last tip.
    const nextAfterWrap = controller.nextTip()?.id;
    expect(nextAfterWrap).not.toBe("third");
    expect(nextAfterWrap).toBe("first");
  });

  test("supports deterministic seeded offsets and session reset", () => {
    const catalog: readonly ContextualTip[] = [
      { id: "alpha", text: "alpha tip.", category: "commands" },
      { id: "beta", text: "beta tip.", category: "shell" },
      { id: "gamma", text: "gamma tip.", category: "sessions" },
    ];
    const controller = new ContextualTipController({
      surface: "web",
      seed: 1,
      catalog,
    });

    expect(controller.nextTip()?.id).toBe("beta");
    expect(controller.nextTip()?.id).toBe("gamma");

    controller.resetSession();
    expect(controller.currentTip).toBeNull();
    expect(controller.nextTip()?.id).toBe("beta");
  });

  test("clears and suppresses tips when disabled", () => {
    const controller = new ContextualTipController({
      surface: "opentui",
      enabled: true,
    });

    expect(controller.nextTip()).not.toBeNull();
    controller.setEnabled(false);
    expect(controller.currentTip).toBeNull();
    expect(controller.nextTip()).toBeNull();
    expect(controller.getVisibleTip({ busy: true })).toBeNull();
  });
});

describe("contextual tip priority and lifecycle rules", () => {
  test("hides tips when idle, disabled, or preempted by higher-priority UI states", () => {
    const sampleTip = TIP_CATALOG[0];

    expect(shouldShowContextualTip({ enabled: true, busy: true })).toBe(true);
    expect(resolveVisibleTip(sampleTip, { enabled: true, busy: true })).toBe(
      formatContextualTip(sampleTip),
    );

    expect(resolveVisibleTip(sampleTip, { enabled: false, busy: true })).toBeNull();
    expect(resolveVisibleTip(sampleTip, { enabled: true, busy: false })).toBeNull();
    expect(
      resolveVisibleTip(sampleTip, {
        enabled: true,
        busy: true,
        hasApprovalPrompt: true,
      }),
    ).toBeNull();
    expect(
      resolveVisibleTip(sampleTip, {
        enabled: true,
        busy: true,
        hasError: true,
      }),
    ).toBeNull();
    expect(
      resolveVisibleTip(sampleTip, {
        enabled: true,
        busy: true,
        hasBlockingOverlay: true,
      }),
    ).toBeNull();
    expect(
      resolveVisibleTip(sampleTip, {
        enabled: true,
        busy: true,
        isReplaying: true,
      }),
    ).toBeNull();
  });

  test("dismisses active tips on clear and resumes cleanly on the next busy run", () => {
    const controller = new ContextualTipController({
      surface: "opentui",
      enabled: true,
    });

    const first = controller.nextTip();
    expect(first).not.toBeNull();
    expect(controller.getVisibleTip({ busy: true })).toBe(
      formatContextualTip(first!),
    );

    controller.clear();
    expect(controller.getVisibleTip({ busy: true })).toBeNull();

    const second = controller.nextTip();
    expect(second).not.toBeNull();
    expect(second!.id).not.toBe(first!.id);
  });
});

describe("contextual tip scheduler", () => {
  test("uses bounded initial delay and rotation intervals and cleans up on stop", () => {
    const scheduled: Array<{ delayMs: number; callback: () => void; cleared: boolean }> = [];
    let ticks = 0;
    const scheduler = new ContextualTipScheduler({
      initialDelayMs: DEFAULT_TIP_INITIAL_DELAY_MS,
      rotationIntervalMs: DEFAULT_TIP_ROTATION_INTERVAL_MS,
      timers: {
        setTimeout: (callback, delayMs) => {
          const entry = { delayMs, callback, cleared: false };
          scheduled.push(entry);
          return entry as unknown as TipTimerHandle;
        },
        clearTimeout: (handle) => {
          const entry = handle as unknown as { cleared: boolean };
          entry.cleared = true;
        },
      },
      onTick: () => {
        ticks += 1;
      },
    });

    scheduler.start();
    expect(scheduler.running).toBe(true);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.delayMs).toBe(DEFAULT_TIP_INITIAL_DELAY_MS);

    scheduled[0]!.callback();
    expect(ticks).toBe(1);
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1]?.delayMs).toBe(DEFAULT_TIP_ROTATION_INTERVAL_MS);

    scheduler.stop();
    expect(scheduler.running).toBe(false);
    expect(scheduled[1]?.cleared).toBe(true);

    // Late callback invocation after stop does not fire or reschedule.
    scheduled[1]!.callback();
    expect(ticks).toBe(1);
    expect(scheduled).toHaveLength(2);
  });
});
