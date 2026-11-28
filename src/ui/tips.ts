export type TipSurface = "opentui" | "web";

export type TipCategory =
  | "commands"
  | "navigation"
  | "sessions"
  | "shell"
  | "configuration";

export type TipActivityPhase =
  | "running"
  | "thinking"
  | "executing_tool"
  | "waiting_for_approval";

export type ContextualTip = {
  readonly id: string;
  readonly text: string;
  readonly category: TipCategory;
  readonly surfaces?: readonly TipSurface[];
  readonly phases?: readonly TipActivityPhase[];
};

export type TipVisibilityState = {
  enabled: boolean;
  busy: boolean;
  isReplaying?: boolean;
  hasApprovalPrompt?: boolean;
  hasError?: boolean;
  hasBlockingOverlay?: boolean;
};

export type TipControllerOptions = {
  surface: TipSurface;
  enabled?: boolean;
  seed?: number;
  catalog?: readonly ContextualTip[];
};

export type TipTimerHandle = ReturnType<typeof setTimeout>;

export type TipTimerApi = {
  setTimeout: (callback: () => void, delayMs: number) => TipTimerHandle;
  clearTimeout: (handle: TipTimerHandle) => void;
};

export type TipSchedulerOptions = {
  initialDelayMs?: number;
  rotationIntervalMs?: number;
  timers?: TipTimerApi;
  onTick: () => void;
};

export const DEFAULT_TIP_INITIAL_DELAY_MS = 2_000;
export const DEFAULT_TIP_ROTATION_INTERVAL_MS = 10_000;

export const TIP_CATALOG = [
  {
    id: "replays-inspect",
    text: "use /replays to inspect telemetry data from previous runs.",
    category: "commands",
  },
  {
    id: "shell-prefix",
    text: "prefix a command with ! to run it directly through the shell policy.",
    category: "shell",
  },
  {
    id: "editor-composer",
    text: "type $editor to open your default editor and compose a message.",
    category: "navigation",
    surfaces: ["opentui"],
  },
  {
    id: "escape-stop",
    text: "press Esc while a task is running to stop it safely.",
    category: "navigation",
  },
  {
    id: "sessions-resume",
    text: "use /sessions or /resume to return to an earlier conversation.",
    category: "sessions",
  },
  {
    id: "reasoning-toggle",
    text: "use /reasoning on to inspect model reasoning in runs and replays.",
    category: "commands",
  },
  {
    id: "theme-toggle",
    text: "use /theme to switch between dark and light themes.",
    category: "configuration",
  },
  {
    id: "model-effort",
    text: "use /model or /effort to adjust the active model and reasoning budget.",
    category: "configuration",
  },
  {
    id: "tips-disable",
    text: "use /tips off anytime if you prefer a quiet status area.",
    category: "configuration",
  },
] as const satisfies readonly ContextualTip[];

export function formatContextualTip(tip: ContextualTip): string {
  return `Tip: ${tip.text}`;
}

export function getEligibleTips(
  surface: TipSurface,
  phase?: TipActivityPhase,
  catalog: readonly ContextualTip[] = TIP_CATALOG,
): readonly ContextualTip[] {
  return catalog.filter((tip) => {
    if (tip.surfaces !== undefined && !tip.surfaces.includes(surface)) {
      return false;
    }

    if (
      phase !== undefined &&
      tip.phases !== undefined &&
      !tip.phases.includes(phase)
    ) {
      return false;
    }

    return true;
  });
}

export function shouldShowContextualTip(state: TipVisibilityState): boolean {
  if (!state.enabled || !state.busy) {
    return false;
  }

  if (
    state.isReplaying === true ||
    state.hasApprovalPrompt === true ||
    state.hasError === true ||
    state.hasBlockingOverlay === true
  ) {
    return false;
  }

  return true;
}

export function resolveVisibleTip(
  activeTip: ContextualTip | null,
  state: TipVisibilityState,
): string | null {
  if (activeTip === null || !shouldShowContextualTip(state)) {
    return null;
  }

  return formatContextualTip(activeTip);
}

function normalizeStartOffset(seed: number, length: number): number {
  if (length <= 1 || !Number.isFinite(seed)) {
    return 0;
  }

  const integerSeed = Math.trunc(seed);
  return ((integerSeed % length) + length) % length;
}

export class ContextualTipController {
  readonly #surface: TipSurface;
  readonly #catalog: readonly ContextualTip[];
  readonly #seed: number;
  #enabled: boolean;
  #shownIds = new Set<string>();
  #currentTip: ContextualTip | null = null;
  #lastTipId: string | null = null;
  #cursor = 0;

  constructor(options: TipControllerOptions) {
    this.#surface = options.surface;
    this.#catalog = options.catalog ?? TIP_CATALOG;
    this.#seed = options.seed ?? 0;
    this.#enabled = options.enabled ?? true;
    const eligible = getEligibleTips(this.#surface, undefined, this.#catalog);
    this.#cursor = normalizeStartOffset(this.#seed, eligible.length);
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get currentTip(): ContextualTip | null {
    return this.#currentTip;
  }

  setEnabled(enabled: boolean): void {
    this.#enabled = enabled;
    if (!enabled) {
      this.#currentTip = null;
    }
  }

  clear(): void {
    this.#currentTip = null;
  }

  resetSession(): void {
    this.#currentTip = null;
    this.#lastTipId = null;
    this.#shownIds.clear();
    const eligible = getEligibleTips(this.#surface, undefined, this.#catalog);
    this.#cursor = normalizeStartOffset(this.#seed, eligible.length);
  }

  nextTip(phase?: TipActivityPhase): ContextualTip | null {
    if (!this.#enabled) {
      this.#currentTip = null;
      return null;
    }

    const eligible = getEligibleTips(this.#surface, phase, this.#catalog);

    if (eligible.length === 0) {
      this.#currentTip = null;
      return null;
    }

    let unseen = eligible.filter((tip) => !this.#shownIds.has(tip.id));

    if (unseen.length === 0) {
      for (const tip of eligible) {
        this.#shownIds.delete(tip.id);
      }
      unseen = [...eligible];
    }

    const orderedCandidates: ContextualTip[] = [];
    for (let offset = 0; offset < eligible.length; offset += 1) {
      const candidate = eligible[(this.#cursor + offset) % eligible.length];
      if (candidate !== undefined && unseen.some((tip) => tip.id === candidate.id)) {
        orderedCandidates.push(candidate);
      }
    }

    const preferred =
      orderedCandidates.length > 1 && this.#lastTipId !== null
        ? orderedCandidates.find((tip) => tip.id !== this.#lastTipId) ??
          orderedCandidates[0]
        : orderedCandidates[0];

    if (preferred === undefined) {
      this.#currentTip = null;
      return null;
    }

    const chosenIndex = eligible.findIndex((tip) => tip.id === preferred.id);
    this.#cursor = chosenIndex >= 0 ? (chosenIndex + 1) % eligible.length : 0;
    this.#shownIds.add(preferred.id);
    this.#lastTipId = preferred.id;
    this.#currentTip = preferred;
    return preferred;
  }

  getVisibleTip(
    state: Omit<TipVisibilityState, "enabled">,
  ): string | null {
    return resolveVisibleTip(this.#currentTip, {
      ...state,
      enabled: this.#enabled,
    });
  }
}

export class ContextualTipScheduler {
  readonly #initialDelayMs: number;
  readonly #rotationIntervalMs: number;
  readonly #timers: TipTimerApi;
  readonly #onTick: () => void;
  #activeHandle: TipTimerHandle | null = null;
  #running = false;

  constructor(options: TipSchedulerOptions) {
    this.#initialDelayMs = Math.max(
      0,
      options.initialDelayMs ?? DEFAULT_TIP_INITIAL_DELAY_MS,
    );
    this.#rotationIntervalMs = Math.max(
      1,
      options.rotationIntervalMs ?? DEFAULT_TIP_ROTATION_INTERVAL_MS,
    );
    this.#timers = options.timers ?? {
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout: (handle) => clearTimeout(handle),
    };
    this.#onTick = options.onTick;
  }

  get running(): boolean {
    return this.#running;
  }

  start(): void {
    this.stop();
    this.#running = true;
    this.#scheduleNext(this.#initialDelayMs);
  }

  stop(): void {
    this.#running = false;
    if (this.#activeHandle !== null) {
      this.#timers.clearTimeout(this.#activeHandle);
      this.#activeHandle = null;
    }
  }

  #scheduleNext(delayMs: number): void {
    if (!this.#running) {
      return;
    }

    this.#activeHandle = this.#timers.setTimeout(() => {
      this.#activeHandle = null;
      if (!this.#running) {
        return;
      }

      this.#onTick();

      if (this.#running) {
        this.#scheduleNext(this.#rotationIntervalMs);
      }
    }, delayMs);
  }
}
