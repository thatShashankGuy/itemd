# Workspace and Global Skills

itemD supports reusable, provider-neutral skill packages discovered from both the current workspace and the user's global itemD configuration directory. Skills provide structured instructions and optional read-only supporting file metadata that are injected into the model's `systemPrompt` strictly separate from the user task.

## Directory Layout

itemD scans two bounded skill roots (immediate subdirectories only):

| Source | Location | Override |
| --- | --- | --- |
| **Workspace** | `<workspaceRoot>/.itemd/skills/<folder>/SKILL.md` | — |
| **Global** | `<user-itemd-config-dir>/skills/<folder>/SKILL.md` | `ITEMD_GLOBAL_SKILLS_DIR` (or `ITEMD_CONFIG_PATH` parent dir) |

Platform defaults for `<user-itemd-config-dir>`:

- **macOS:** `~/Library/Application Support/itemd`
- **Linux:** `$XDG_CONFIG_HOME/itemd` (default `~/.config/itemd`)
- **Windows:** `%APPDATA%\itemd`

Inside a skill folder, optional supporting files may live under `resources/`, `references/`, or `scripts/`:

```text
.itemd/skills/
└── vitest-checks/
    ├── SKILL.md
    ├── references/
    │   └── test-guidelines.md
    └── scripts/
        └── check.sh
```

## Authoring Format (`SKILL.md`)

Every skill folder must contain a `SKILL.md` UTF-8 file starting with strict YAML-subset frontmatter delimited by `---`, followed by non-empty markdown instructions:

```markdown
---
name: vitest-checks
description: Run targeted Vitest suites before finishing changes
resources:
  - references/test-guidelines.md
scripts:
  - scripts/check.sh
---

Run targeted Vitest tests after editing TypeScript files, then run `npm run check` before reporting completion.
```

### Trust-Boundary Validation Rules

Frontmatter is parsed as `unknown` and validated before use (`src/skills/parser.ts`):

- **Supported keys:** `name` (required), `description` (required), `resources` (optional list of relative paths), `scripts` (optional list of relative paths). Unsupported or duplicate keys are rejected.
- **`name`:** 1–64 characters matching `^[a-z0-9][a-z0-9-]{0,63}$`.
- **`description`:** Non-empty string, up to `500` characters.
- **`instructions` (body):** Non-empty markdown, up to `64,000` characters (`SKILL.md` file ceiling `100,000` bytes).
- **`resources` / `scripts`:** At most `50` entries per list; must be relative paths inside the skill folder without `.`, `..`, absolute roots, drive letters, or null bytes, and every declared path must resolve to an existing regular file.

## Discovery Order and Precedence

`discoverSkills` (`src/skills/service.ts`) scans both global and workspace roots independently and applies deterministic rules:

1. **Workspace overrides global:** When a valid workspace skill and a valid global skill share the same `name`, the workspace skill is active (`overrides: ["global"]`) and the global entry is retained in the audit list as shadowed (`shadowedBy: "workspace"`).
2. **Broken workspace overrides do not silently fall back:** If a workspace skill declares the same `name` as a valid global skill but fails validation (for example, a missing or escaping resource), the global skill is shadowed and loading that skill name returns `SKILL_INVALID` with actionable diagnostics instead of silently running the global instructions.
3. **Same-root duplicates fail explicitly:** Two folders in the same root declaring the same `name` are both marked invalid with `DUPLICATE_SKILL_NAME` rather than choosing arbitrarily.
4. **Fault isolation:** Malformed skills never crash discovery, the CLI, or the TUI; valid skills remain discoverable and loadable alongside invalid entries.

## Usage

Only **explicitly selected** skills are injected into model context, preventing unused skills from bloating the context window.

- **CLI listing:**
  ```bash
  itemd --skills
  ```
- **Interactive TUI / OpenTUI / Web commands:**
  - `/skills` — List discovered global and workspace skills with source, override/shadow state, selection state, and validation diagnostics.
  - `/skill` — Show currently active session skills.
  - `/skill <name>` — Validate and toggle a skill on or off for the active session.
  - `/skill clear` (or `/skill off`) — Clear all active session skills.
- **Programmatic runner (`runAgent`):**
  Pass `skills: ["vitest-checks"]` (and an optional injectable `skillService`) in `AgentRunOptions`. If any requested skill is missing or invalid, `runAgent` returns `{ ok: false, status: "failed", error: { code: "SKILL_LOAD_FAILED", ... } }` without calling the model.

## Tracing and Replay

Selected skills are recorded in the `run_start` trace event as redacted `{ name, source }` metadata (never raw secrets), and displayed by `/replay <trace-id>` as:

```text
skills: vitest-checks (workspace)
```

## Security Expectations

- **Strict path confinement:** Every skills root, skill folder, `SKILL.md`, and supporting resource/script path is resolved with `realpath` and verified inside its owning root (`src/skills/paths.ts`). Traversal (`..`), absolute paths, and symlink escapes are rejected with `SKILL_OUTSIDE_ROOT` or `RESOURCE_OUTSIDE_SKILL`.
- **No implicit code execution:** Scripts declared in `scripts:` or placed under `scripts/` are inventoried as read-only metadata only. Loading a skill never executes scripts automatically, and itemD's shell policy continues to govern all command execution.
- **Credential redaction:** Skill names, descriptions, and instructions pass through the shared context redaction boundary (`src/context/redaction.ts`) before entering `systemPrompt` or trace files.
- **Local-only scope:** itemD does not fetch remote skill registries or implicitly enable MCP servers when loading skills.
