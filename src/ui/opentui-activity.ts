import type { ShellApprovalDecision } from "../permissions/shell-approval.ts";
import type { TipVisibilityState } from "./tips.ts";
import { shouldShowContextualTip } from "./tips.ts";
export {
  collectConfigurationSecrets,
  formatToolFinished,
  sanitizeToolDiagnostic,
  type ToolFinishedEvent,
  type ToolFinishedPhase,
  type ToolFinishedPresentation,
  type ToolFinishedPresentationOptions,
  type ToolFinishedTone,
} from "./tool-presentation.ts";

export type ApprovalKeyInput = {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
};

export function resolveShellApprovalKey(
  key: ApprovalKeyInput,
): ShellApprovalDecision | null {
  if (key.ctrl === true || key.meta === true) {
    return null;
  }

  if (key.name === "escape") {
    return "deny";
  }

  const candidate = key.sequence ?? key.name;

  if (candidate === "1" || key.name === "1") {
    return "once";
  }

  if (candidate === "2" || key.name === "2") {
    return "always";
  }

  if (candidate === "3" || key.name === "3") {
    return "deny";
  }

  return null;
}

export type ActivitySnapshot = {
  phase: string;
  message: string;
  step?: number;
};

export type OpenTuiTipPresentation = {
  visible: boolean;
  content: string;
};

export function formatActivitySnapshot(snapshot: ActivitySnapshot): string {
  const step = snapshot.step === undefined ? "" : `step ${snapshot.step}  •  `;
  return `${step}${snapshot.phase}  •  ${snapshot.message}`;
}

export function formatShellApprovalPanel(
  command: string,
): string {
  return [
    "The model wants to execute:",
    command,
    "",
    "[1] once    [2] allow this exact command later    [3] deny",
  ].join("\n");
}

export function resolveOpenTuiTipPresentation(
  tipText: string | null,
  state: TipVisibilityState,
): OpenTuiTipPresentation {
  if (tipText === null || tipText.length === 0 || !shouldShowContextualTip(state)) {
    return {
      visible: false,
      content: "",
    };
  }

  return {
    visible: true,
    content: tipText,
  };
}
