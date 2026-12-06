# dotz Self-Guide (Quick Lookup for Agents)

Read this file first whenever the owner asks about **dotz's own features, settings, paths, skills, APIs, or troubleshooting** so you do not waste turns searching the filesystem.

## 1. Exact Paths (Never Guess or `find`)

| Purpose | Exact Path |
|---|---|
| **dotz install / code root** | `$DOTZ_ROOT` (fallback: `~/.local/share/dotz`) |
| **dotz data directory** | `$DOTZ_DIR` (default: `~/.dotz`) |
| **Config / Rules / Identity** | `$DOTZ_DIR/config.json`, `$DOTZ_DIR/RULES.md`, `$DOTZ_DIR/identity/IDENTITY.md` |
| **Memory & Lessons** | `$DOTZ_DIR/memory/owner.md`, `$DOTZ_DIR/memory/boundaries.md`, `$DOTZ_DIR/LESSONS.md` |
| **Secrets (read at runtime only)** | `$DOTZ_DIR/secrets/` (hub token: `$DOTZ_DIR/secrets/hub-token`) |
| **Skill packs folder** | `$DOTZ_DIR/skill-packs/<pack-name>/` |
| **Skill importer script** | `$DOTZ_ROOT/scripts/import-skills.ts` |
| **Skill importer workflow** | `$DOTZ_ROOT/skills/import-skills/SKILL.md` |
| **Custom layer (cards, apps, texts)** | `$DOTZ_DIR/custom/` (`texts.json` via `bun "$DOTZ_ROOT/hub/texts-cli.ts"`) |
| **Active lanes & reports** | `$DOTZ_DIR/lanes/<lane-name>/{lane.json,brief.md,report.md}` |
| **Hub local URL** | `http://127.0.0.1:<port>` (`config.json` -> `web.port`, default `7420`) |

## 2. Built-In Feature Map

| Need | Primary Tool / Endpoint / Script | Config / Doc |
|---|---|---|
| **Import external skill packs** | `bun "$DOTZ_ROOT/scripts/import-skills.ts" <source> --dry-run` -> `--only ... --name <pack>` | `$DOTZ_ROOT/skills/import-skills/SKILL.md` |
| **Enable / filter / delete skill packs** | `GET/PUT /api/skill-packs`, `DELETE /api/skill-packs/<name>`, `PUT /api/projects` (`skill_packs`) | `config.json` -> `lanes.skill_packs`; Web UI: **설정 > 스킬 팩** & 프로젝트 **구성 · 스킬** |
| **Delegate long work (lanes)** | `dotz_lane` (`launch`, `send`, `status`, `stop`, `verify`, `mode`) — default `relay: "direct"` (0-token main chat output) | `MODE.md` / `MODE.ko.md` (`Sessions and subagents`) |
| **Merge lane worktree** | `dotz_merge` | Never run raw `git push` / `gh pr merge` without owner OK |
| **Project channels & structure** | `dotz_channel`, `GET/PUT /api/projects`, `<project-info>` block | `$DOTZ_ROOT/docs/ARCHITECTURE.md` |
| **Recurring checks / monitors** | `dotz_watch` (0-token shell check until changed) | `$DOTZ_ROOT/docs/watch-examples/` |
| **Timed reminders / tasks** | `dotz_schedule` (`owner`, `task`, `check`) | `config.json` -> `doctor_at`, `reflect_at` |
| **Remote desktop / screen sharing (`voxl`, macOS)** | `bun "$DOTZ_ROOT/features/remote-desktop/bin/onboard.ts"` (`--status`, `--rebuild`; exit 0 done / 3 owner macOS permission / 1 fail); `/api/desk/{status,probe,settings}` | `$DOTZ_ROOT/features/remote-desktop/feature.md` (NEVER hack macOS VNC; run CLI directly) |
| **Mail / comments / Kakao / webmail onboarding** | Mail drafts: `bun "$DOTZ_ROOT/features/reply-drafts/bin/onboard.ts" on`; Comments: `bun "$DOTZ_ROOT/features/comments/bin/onboard.ts" on --app youtube\|instagram`; Kakao: `bun "$DOTZ_ROOT/hub/kakao/cli.ts" setup`; Webmail: `bun "$DOTZ_ROOT/features/webmail-no-api/bin/onboard.ts"` | `$DOTZ_ROOT/features/*/feature.md`, `$DOTZ_ROOT/docs/app-templates/` |
| **Models & runtimes (`agy`/`omp`/`omo`/`claude`)** | `models.orchestrator`, `models.lanes`, `models.workers`, `models.lookups` | `lookup` auto-follows the user's active subscription unless `models.lookups` is set |
| **Secrets & login / 2FA** | `dotz_auth` | Never read or paste secrets into prompts/logs |
| **Multi-computer peers / fleet** | `dotz_peer`, `dotz_lane launch computer=<name>` | `$DOTZ_ROOT/docs/fleet.md`, `$DOTZ_ROOT/docs/peer-monitoring.md` |
| **Custom cards / apps / UI copy** | `$DOTZ_DIR/custom/`, `bun "$DOTZ_ROOT/hub/texts-cli.ts"` | `$DOTZ_ROOT/docs/customization.md`, `$DOTZ_ROOT/docs/custom-apps.md` |
| **Recipes (saved procedures)** | `bun "$DOTZ_ROOT/hub/recipes.ts"` | Saved under `$DOTZ_DIR/custom/recipes/` |
| **Gateway restart / self-update** | `/restart gateway`, `bun "$DOTZ_ROOT/hub/selfupdate.ts" --check` | `$DOTZ_ROOT/docs/releases.md` |

> **MCP tool names on `agy`:** All dotz MCP tools use the `mcp_dotz_dotz_*` prefix (e.g. `mcp_dotz_dotz_send`, `mcp_dotz_dotz_lane`, `mcp_dotz_dotz_watch`, `mcp_dotz_dotz_schedule`, `mcp_dotz_dotz_channel`, `mcp_dotz_dotz_auth`, `mcp_dotz_dotz_recall`, `mcp_dotz_dotz_ledger`, `mcp_dotz_dotz_merge`, `mcp_dotz_dotz_peer`).

## 3. Shipped CLI Reference

Run from `$DOTZ_ROOT` (never re-implement what a shipped CLI already does):

| CLI Path | Key Verbs / Purpose |
|---|---|
| `hub/secrets-cli.ts` | `get <name> [field]` · `seal` (runtime secret lookup/seal; never print secrets) |
| `hub/mail-cli.ts` | `compose --app <app> --to <addr> --subject <s> [--attach ...] [--from-library <kw>] [--with-comment <code>]` (body on stdin) · `reply <mail-key> --body-file <path>` · `ask --draft <code>` · `move --key <key> --app <app>` |
| `hub/kakao/cli.ts` | `setup [--to <target>] [--dry-run]` · `status [--json]` · `login` · `rooms [--all] [--limit 30] [--plain]` · `read --chat <id> [--limit 20]` · `draft --chat <id>` · `send-file --self --file <path>` · `off [--forget]` |
| `features/comments/bin/comments.ts` | `draft <comment-id>` · `revise <code> --change <text> [--part reply\|mail] [--no-mail]` · `drop <code>` · `status` (also `features/comments/bin/onboard.ts on\|off\|status`) |
| `features/reply-drafts/bin/draft.ts` | `draft --mail <key>` · `revise <id> --change <text>` · `replay <id>` · `drop <id>` · `learn ...` · `show [<id>\|--app <app>]` · `attach\|detach <id> <file>` |
| `features/reply-drafts/bin/rules.ts` | `list` · `add --name <badge> --when <cond> [--how <text>] [--file <path>]` · `edit <id>` · `remove <id>` · `default [--set <text>\|--clear]` · `ledger` · `import-style` |
| `features/youtube-instagram/bin/*` | `onboard.ts run\|status\|reset` · `setup.ts apply\|status\|youtube-auth\|instagram-token` · `sns.ts job new\|approve\|reject\|publish\|status\|tone-sample\|restore\|bulk-status\|mark-done` · `yt-comments.ts` · `ig-comments.ts` · `yt-metadata.ts` · `yt-bulk.ts` · `tokens.ts` · `inbox.ts` · `due.ts` · `card.ts` · `ig-dm.ts` |
| `hub/recall-cli.ts` | `search` · `open` · `refresh` · `index` · `forget` · `status` · `dump` (conversation/doc recall index) |
| `hub/doctor-cli.ts` | `--json` (dry-run full dotz health & prompt-health diagnostics) |

## 4. Read-Only Hub HTTP API (`http://127.0.0.1:<port>`)

Pass `-H "x-dotz-token: $(cat ~/.dotz/secrets/hub-token)"`.

| Endpoint | Returns |
|---|---|
| `GET /api/health` | Gateway liveness (`{ ok: true }`) |
| `GET /api/state` | Full gateway snapshot (orchestrator, lanes, schedules, auth waits, workers, convs, desk summary) |
| `GET /api/conversations` | Unified conversation & mail list (with reply/read/archived/can flags; `?all=1`) |
| `GET /api/projects` | Configured projects & work channels |
| `GET /api/monitors` | Active watches (`dotz_watch`) and monitor statuses |
| `GET /api/notices` | Open & recent approval cards / alerts (`?limit=100`) |
| `GET /api/workers` | Active & recent background task workers |
| `GET /api/quota` | Provider usage limits & reset windows (`?fresh=1` refreshes) |
| `GET /api/skill-packs` | Installed skill packs & enabled state |
| `GET /api/desk/status` | Remote desktop (`voxl`) status & permissions (`POST /api/desk/probe` re-probes macOS perms) |
| `GET /api/custom` | Custom cards, routines, apps, and any load errors |
| `GET /api/mail/<key>/body` | Sanitized HTML body of a recorded mail (`GET /api/mail/<key>/files/<n>` for attachments) |

## 5. Localization Rules for Skill Packs (Token-Lean)

- Keep each imported `SKILL.md` in **English** so agent runtime prompts stay token-lean.
- Write **`source.json`** (`summary` and `descriptions: { "<skill>": "..." }`) and **`adapt-notes.md`** in the **owner's language** (`$DOTZ_DIR/identity/IDENTITY.md`, e.g., Korean): neither file is loaded into agent prompts (0 runtime token cost), and the Web UI displays those localized descriptions directly to the owner.
