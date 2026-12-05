---
name: import-skills
description: Import, cherry-pick, and adapt external Agent Skills or methodology packs for dotz so they work cleanly alongside dotz-core contracts.
---

# Import and Adapt External Skill Packs for `dotz`

Use this workflow when bringing an external skill, methodology repo, or prompt pack into `dotz`.

## Exact Paths (Do Not Search)

- **Importer script**: `"${DOTZ_ROOT:-$HOME/.local/share/dotz}/scripts/import-skills.ts"`
- **Destination packs folder**: `"${DOTZ_DIR:-$HOME/.dotz}/skill-packs/<pack>"`
- **Owner language / tone reference**: `"${DOTZ_DIR:-$HOME/.dotz}/identity/IDENTITY.md"`
- **dotz self-guide**: `"${DOTZ_ROOT:-$HOME/.local/share/dotz}/docs/dotz-self-guide.md"`

External skill repos are written for standalone editors or single-runtime setups. Never dump an entire upstream repo blindly into `dotz` — cherry-pick only the skills that add real domain value, then adapt them to `dotz-core` contracts.

## Workflow

### 1. Inspect the Upstream Source and Cherry-Pick

Run a dry-run first to discover what skills, rules, and agents exist upstream without writing anything:

```bash
bun "${DOTZ_ROOT:-$HOME/.local/share/dotz}/scripts/import-skills.ts" <source> --dry-run
```

`<source>` accepts GitHub shorthand (`owner/repo`), any git URL (`https://...`, `ssh://...`, `git@...`, `file://...`), a local directory, or a single `SKILL.md` file.

Before importing:
- Read the candidate `SKILL.md` descriptions (and bodies if unclear).
- Select **only** skills that add distinct domain value not already covered by `dotz-core` or an existing pack.
- Leave `--include-rules` and `--include-agents` **off** by default. Only opt in if you explicitly want upstream always-on rules or opinionated subagents and plan to audit every file.

### 2. Import into a Skill Pack

Run the deterministic importer with `--only` and an explicit `--name`:

```bash
bun "${DOTZ_ROOT:-$HOME/.local/share/dotz}/scripts/import-skills.ts" <source> --only <skill-a,skill-b> --name <pack-name>
```

Useful flags:
- `--ref <rev>`: pin to a specific branch, tag, or commit SHA.
- `--dest <packs-dir>`: override the default `$DOTZ_DIR/skill-packs` (or `~/.dotz/skill-packs`) directory.
- `--force`: atomically replace an existing pack folder after reviewing the diff.

The importer writes:
- `<pack>/source.json` — provenance (source, commit SHA, detected license, filter, imported files)
- `<pack>/adapt-notes.md` — pre-populated 5-point checklist and automated friction findings (never loaded into agent prompts)
- `<pack>/skills/<skill>/SKILL.md` (plus sibling `references/`, `scripts/`, etc.) and upstream `LICENSE*` if present

If the hygiene scan fails (personal paths, non-example emails, 32-hex IDs, or private key headers), inspect the flagged lines before overriding. If sibling-pack overlap warnings appear, do not merge into another pack; resolve the overlap in step 3.

### 3. Review and Adapt Against the 5 `dotz` Contracts

Open `<pack>/adapt-notes.md` first to see automated heuristic hits, then review **every** imported `SKILL.md` (and any imported `rules/` or `agents/`) against all five contracts:

1. **Git / PR / Merge**
   - Lanes integrate work via `dotz_merge` and never run `git push`, `gh pr create`, `gh pr merge`, or direct branch merges unless the owner explicitly asks.
   - Remove or rewrite any instruction that pushes branches, opens PRs, or merges automatically.

2. **Confirmation vs Autonomy**
   - Strip repetitive mid-execution confirmation pauses ("ask the user before every step", "pause for approval before editing") that fight `dotz-core`'s autonomous execution.
   - Preserve intentional upfront alignment workflows whose entire purpose is interactive scoping before work starts (such as `/grill-me`).

3. **No `done-gate` Duplication**
   - Strip generic "always run tests, lint, and build before finishing" boilerplate — `done-gate` already enforces repository verification deterministically.
   - Keep only the skill's domain-specific judgment, design heuristics, and specialized verification criteria.

4. **Runtime-Neutral Phrasing**
   - Replace Claude/Cursor-specific tool names (`TodoWrite`, `AskUserQuestion`, `MultiEdit`, `.cursorrules`), `~/.claude` path assumptions, and hardcoded model names (`claude-sonnet-*`, `gpt-*`, `gemini-*`, etc.) with runtime-neutral phrasing.
   - `dotz` runtime loaders handle tool, path, and model mapping for `omp`, `claude`, and `agy` at mount time.

5. **Context Budget & Role Overlap**
   - Keep every skill strictly on-demand (never `alwaysApply: true`) with a concise frontmatter `description`.
   - Resolve any duplicate-role overlap flagged against sibling packs explicitly: drop the weaker duplicate, narrow one skill's trigger scope, or keep only one pack enabled — never stack competing skills for the same job.

### 4. Localize User-Facing Descriptions & Record the Edit Trail (0 Agent Token Cost)

Keep every `SKILL.md` in **English** so runtime prompts stay token-lean. Neither `source.json` nor `adapt-notes.md` is ever loaded into agent prompts (0 runtime token cost), so write both user-facing descriptions in the **owner's language** (from `${DOTZ_DIR:-$HOME/.dotz}/identity/IDENTITY.md` — e.g., natural polite Korean on Korean installs):

1. In `<pack>/source.json`, add a friendly 1-line pack `summary` and per-skill `descriptions` map for the Web UI (**설정 > 스킬 팩** and project **구성 · 스킬**):
   ```json
   {
     "summary": "테스트·설계·리팩터링을 돕는 실전 개발 스킬 모음",
     "descriptions": {
       "skill-a": "구현 전 테스트를 먼저 작성해 회귀를 막는 TDD 워크플로",
       "skill-b": "모호한 요구사항을 질문으로 빠르게 정리하는 설계 인터뷰"
     }
   }
   ```
2. In `<pack>/adapt-notes.md` (written in the owner's language):
   - Check off each resolved heuristic hit and each item in the 5-point checklist.
   - Log every edit made to imported files and **why** in the `## Edit Trail` table so future upstream re-imports (`--ref` / `--force`) can re-apply or re-verify your adaptations cleanly.

### 5. Enable the Pack

Activate the imported pack globally in **설정 > 스킬 팩**, via `PUT /api/skill-packs`, or by editing `lanes.skill_packs` in `~/.dotz/config.json` (or `$DOTZ_DIR/config.json`). Each entry may be a pack name string or an object with per-skill filters (`{ pack, only?, disabled? }`):

```json
{
  "lanes": {
    "skill_packs": [
      "<pack-name>",
      { "pack": "<other-pack>", "only": ["skill-a", "skill-b"] },
      { "pack": "<third-pack>", "disabled": ["noisy-skill"] }
    ]
  }
}
```

Example HTTP activation:

```bash
curl -s -X PUT -H "Content-Type: application/json" \
  -H "x-dotz-token: $(cat ~/.dotz/secrets/hub-token)" \
  -d '{"active":["<pack-name>"]}' \
  http://127.0.0.1:<port>/api/skill-packs
```

Per-project overrides can also be set via `PUT /api/projects` (`skill_packs: [...]` to override, `skill_packs: []` for no packs, or `skill_packs: null` to inherit the global defaults).

Note for the user: once `lanes.skill_packs`, a project's `skill_packs`, individual skill toggles, or any file inside an enabled pack is updated, `dotz` detects the change via `harnessFingerprint` and automatically rotates Claude and `agy` lane sessions to pick up the updated pack.
