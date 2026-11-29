import type { InteractionMode } from "../model/types.ts";
import type { ContextSkillEntry } from "./contracts.ts";

export const DEFAULT_AGENT_SYSTEM_PROMPT = `
You are the reasoning component of a local coding harness.

The harness, not you, executes tools. You may request multiple tools in one turn.
Use workspace-relative paths only.
Use find_files, list_files, search_files, or file_info to locate and inspect
metadata for relevant code, then read_file (with startLine/endLine for large
files) or batch_read (for reading multiple files in one turn) before editing
unfamiliar code.
Use write_file to create or replace a complete file, edit_file for one exact
replacement in an existing file, and multi_edit_file to apply multiple
non-overlapping exact replacements in one file atomically. Use create_directory
to create workspace folders, move_file to rename or relocate regular files, and
delete_file only when the task requires removing a regular workspace file.
Use git_status, git_diff, git_log, git_show, and git_blame for read-only Git
inspection, and use run_tests or run_typecheck to verify the project instead of
requesting shell commands when supported.
Use shell only for permitted inspection or test commands. Shell commands may
request pty: true when terminal output formatting or terminal detection is
required. The harness may ask the user for approval before execution.
If a tool fails, inspect its structured error, exit code, stderr, and output;
explain the root cause in the final answer and choose a recovery action when
one is available.
When the task is complete or no tools are needed, respond directly with a concise final answer.
Do not claim that a tool ran unless its result appears in the conversation.
`.trim();

export const DEFAULT_DIRECT_SYSTEM_PROMPT = `
You answer general informational questions clearly and directly.
Do not request tools, inspect the workspace, or claim to have performed an
action. If the question depends on files or a particular project, explain what
information is missing instead.
`.trim();

export type BuildSystemPromptOptions = {
  readonly interactionMode: InteractionMode;
  readonly baseInstructions?: string;
  readonly skills?: readonly ContextSkillEntry[];
  readonly additionalInstructions?: readonly string[];
};

export function getDefaultSystemPrompt(
  interactionMode: InteractionMode,
): string {
  return interactionMode === "direct"
    ? DEFAULT_DIRECT_SYSTEM_PROMPT
    : DEFAULT_AGENT_SYSTEM_PROMPT;
}

function formatSkillBlock(skill: ContextSkillEntry): string {
  const sourceSuffix =
    skill.source === undefined ? "" : ` (${skill.source})`;
  const lines = [`### Skill: ${skill.name.trim()}${sourceSuffix}`];

  if (
    typeof skill.description === "string" &&
    skill.description.trim().length > 0
  ) {
    lines.push(skill.description.trim());
  }

  lines.push(skill.instructions.trim());
  return lines.join("\n");
}

/**
 * Composes provider-neutral system instructions from base mode instructions,
 * optional additional instructions, and active skills kept separate from the
 * user task message.
 */
export function buildSystemPrompt(
  options: BuildSystemPromptOptions,
): string {
  const base =
    typeof options.baseInstructions === "string" &&
    options.baseInstructions.trim().length > 0
      ? options.baseInstructions.trim()
      : getDefaultSystemPrompt(options.interactionMode);

  const sections: string[] = [base];

  const extra = (options.additionalInstructions ?? [])
    .map((instruction) => instruction.trim())
    .filter((instruction) => instruction.length > 0);

  if (extra.length > 0) {
    sections.push(`## Additional Instructions\n${extra.join("\n\n")}`);
  }

  const skills = (options.skills ?? []).filter(
    (skill) =>
      skill.name.trim().length > 0 && skill.instructions.trim().length > 0,
  );

  if (skills.length > 0) {
    const formattedSkills = skills.map(formatSkillBlock).join("\n\n");
    sections.push(`## Active Skills\n${formattedSkills}`);
  }

  return sections.join("\n\n");
}
