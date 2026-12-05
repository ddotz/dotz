# dotz reference

The full install, command, screen and API reference. Start at the [README](../README.md).

dotz is a personal assistant that stays on, on your own machine. It runs a headless OmO orchestrator behind a gateway
(launchd `dev.dotz.gateway`), so nothing has to stay open on your desktop. You talk to it in Discord or in the web
app, and it does the work in project sessions.

- Always on. Reach it from your phone in Discord, or from the web app (over Tailscale, a Cloudflare address or on this computer only).
- One session per project. Every project folder gets its own session and its own channel.
- It asks first. Anything that leaves the machine waits for your approval.
- It watches. Mail, calendar and comments are checked and reported back to you.
- Your machine, your accounts. Your logins and files stay where they are; secrets sit in `~/.dotz/secrets` (0600).
- One command to install, and it updates itself from this repo.

The bot's name is chosen in setup; 땃쥐 is the default and is used in the examples below.

## Quick start

```bash
curl -fsSL https://raw.githubusercontent.com/ddotz/dotz/main/install.sh | sh                 # install, then the wizard
curl -fsSL https://raw.githubusercontent.com/ddotz/dotz/main/install.sh | sh -s -- --service  # also start the gateway
```

The wizard asks for the bot's name and tone, which messengers to connect (Discord, Slack, Telegram, JANDI), how to reach the web app
(Tailscale, Cloudflare or this computer only), and on macOS the permissions dotz needs. It asks for no Discord IDs or token: the
connection flow of each chosen messenger finds them. Then:

1. Install. The command puts bun, OmO and dotz in place (`~/.local/share/dotz`) and creates `~/.dotz`.
2. Run the wizard. It writes `~/.dotz/config.json` and the identity, and starts the gateway.
3. Open the web app address it prints, or invite the bot to Discord and say hello.

## Use this repo, not a fork

The install is not a fork. Your settings, secrets, memory, rules and customizations live in `~/.dotz`, never in the code
folder, and updates arrive from `ddotz/dotz` by themselves (settings -> 업데이트), so this repo is the normal thing to
install. The code folder is replaced on update: local edits are re-applied on top or backed up first
(`hub/selfupdate.ts`), which is why your own settings don't belong there (`docs/customization.md`: "The repo is never
forked"). Fork only if you want to change dotz's own code, then install with
`--git https://github.com/<you>/dotz.git`.

**Runtime.** Every role (orchestrator, sessions and their task subagents) runs on OmO (`omo`, package `omo-ai`) unless
`config.json` names another runtime (`runtime`, `orchestrator.runtime`, `lanes.runtime`). Setup writes `"omo"` for both
roles, an unknown name falls back to OmO, and the gateway's small model calls (translation, card summaries) use OmO
too. omp (oh-my-pi) and Claude Code can be picked in the wizard instead; what changes then is in "Runtime differences".
Antigravity CLI (`agy`) is the fourth runtime, picked per role in settings (실행 하네스) once it is signed in and its check
passes (`hub/runtime/agy-probes.ts`). It runs as `agy acp` and gets the dotz tools from dotz's own MCP server
(`extension/mcp-server.ts`); the owner's blocked commands and the locked code folder reach it as dotz's own agy plugin
(`~/.gemini/config/plugins/dotz`, hook `hub/runtime/agy-deny-hook.ts`; in a coding lane the same plugin inside the lane's own gemini
folder, see "Harness done gate"), which acts only in the agy processes dotz starts. With the
orchestrator on agy, mail and chat content goes to Google under clause 5 of the Antigravity terms, so it runs there only
when the owner picks it. Because `agy` includes Antigravity's built-in image model (Nano Banana 2 via the `image-generator`
subagent, `caps.imageGen`), dotz forwards readable local image attachments as native ACP image blocks, instructs `agy`
orchestrators and lanes to return generated/edited images via `[file]` lines, and lists the fixed image model under
모델 · 폴백 while `agy` is active. In `agy` orchestrator sessions, `invoke_subagent` runs asynchronously via soft-yield (`hub/runtime/agy-async-yield.ts`): once `transcript.jsonl` records a completed reply (such as `[later]`) while subagents are still running, dotz yields the turn without `session/cancel` so new prompts run immediately and subagent completions wake the open ACP session.

## Install and onboard

Windows: install inside WSL 2 and control Windows from there, see [docs/windows.md](windows.md).

`install.sh` (POSIX sh, macOS, Linux and WSL 2) installs bun when missing (bun.sh installer), installs OmO (`bun add -g --trust
omo-ai`) unless `DOTZ_HARNESS` says otherwise or another harness is already there, downloads the code to
`~/.local/share/dotz` (`DOTZ_HOME`), creates the data dir `~/.dotz` (`DOTZ_DIR`, nothing in it but what the wizard writes)
and runs the wizard on the terminal (`/dev/tty`, so it works under `curl | sh`). Source: the GitHub tarball of
`DOTZ_REPO` (default: the repo `install.sh` was published from) at `DOTZ_REF` (default `main`); while the repo is private it uses `GITHUB_TOKEN` /
`GH_TOKEN` or an existing `gh` login; `DOTZ_TARBALL` (https URL, `file://` or a path) replaces GitHub. Running it again
is the upgrade: the code is replaced, the data dir kept, the wizard skipped (`--setup` runs it) and the gateway
restarted when its service runs this copy. `--uninstall` removes the code and the service (only a service file that runs
this copy; a gateway from another checkout is never touched), `--purge` the data dir too. Other options:
`--answers FILE`, `--tailscale`, `--no-open`, `--no-service`, `--no-setup`, `--yes`, `--git`.

Two install kinds, both self-updating from settings → 업데이트. The default is a tarball install: no `.git`, and the installer writes
`<code dir>/.dotz-install` (source kind `github` or `url`, repo, ref, commit sha, how it authenticated: `public`/`token`/`gh`). With
`GITHUB_TOKEN` the installer also saves the token to `<data dir>/secrets/github-token` (0600) so the gateway can check a private repo.
`--git` (`DOTZ_GIT_URL` overrides the clone URL) installs a git clone of `DOTZ_REF` instead: local changes and `git` workflows work,
and updates are the fast-forward ones below. For a private repo with `--git`, run `gh auth setup-git` once so `git fetch` is signed in.
A tarball install installed before the stamp existed has to run the installer once more (it then updates itself). From a checkout:
`bun setup.ts --load --tailscale --open` (interactive; or `--answers answers.json`).

The tools step installs (after asking) and signs in Aside (app, CLI and CLI login), Tailscale and zele (mail and
calendar; `bun add -g zele`, accounts through zele's own login). Tailscale on macOS comes from Homebrew
(`tailscale-app`), and the app's bundled CLI (`/Applications/Tailscale.app/Contents/MacOS/Tailscale`) is used when
`tailscale` is not on PATH. A missing tool is skipped with a note; Aside is not asked on Linux.

The wizard's first step is the harness: it lists OmO, omp, Claude Code and Codex with their install state, takes OmO
by default (Codex is listed but has no adapter yet), installs the pick when it is missing (OmO and omp with bun, Claude Code with its own installer `curl -fsSL https://claude.ai/install.sh | bash` into `~/.local/bin`), and checks
the login without reading credentials (`omo auth check --json`: an account pool with at least one account counts as
signed in; `claude auth status`; `omp auth export`, parsed in memory: a store with a credential counts as signed in). Sign-in itself
happens in the harness (`omo`, then `/login`; another `/login` adds an account to the pool; `omp login`). The pick is written to `orchestrator.runtime` and `lanes.runtime`; `--answers` takes `runtime`
(`omo` | `omp` | `claude`) and `install_harness: true` (each of the three installs as above, in the web onboarding too; a harness that is not installed stops the run with
exit 1 before anything is written). With omp the default model is omp's own when the Anthropic default is not in `omp models --json`. Web access (`web.access`: `tailscale`, `cloudflare` or `local`) defaults to Tailscale only when the install has a Tailscale login; otherwise it starts on this computer only, and the gateway and Discord work either way. On Linux setup writes a systemd user unit (`~/.config/systemd/user/dotz-gateway.service`)
instead of the launchd plist and skips the Aside and macOS-permission steps.

The wizard (Korean) then asks for the bot's name, character and tone (presets or your own line; Enter takes the default,
a short casual-polite tone), the notice style, what the bot calls you (optional; empty = no
title at all) and an optional avatar, then the messengers to connect and the web access. The identity
lands in `~/.dotz/identity/IDENTITY.md` and drives everything: how the bot talks, its Discord username/avatar, the
category names (`<name>`, `<name> 작업`), and the terminal phrase
"<name>모드 켜" (omp only). Re-run setup any time to change it; existing answers are the defaults.

Setup writes `~/.dotz/config.json` (no secrets, `runtime: "omo"` for the orchestrator and sessions), keeps the bot token in
`~/.dotz/secrets/` (0600), generates and (with `--load`) starts the gateway service, and runs `tailscale serve` for
the web app on the tailnet (only when web access is Tailscale): an interactive run with web logins does it itself, an `--answers` run only with
`--tailscale`. The gateway re-checks on every start: with web logins set and no proxy on `web.tailscale_https_port`, it
runs the same `tailscale serve` (a port another service already serves is left alone and logged). OmO processes get the dotz extension from the gateway (`--extension`); nothing is installed into OmO's
agent directory. Only when omp is installed is the extension also linked into omp (`~/.omp/agent/extensions/dotz`) for
terminal mode. Setup drives the connection flow of each chosen messenger, then prints the web address as the last block (`웹 앱 주소: https://...`,
plus a line on opening it from another device). With `--load` it first waits until the gateway (40 s) and the
tailnet serve (15 s) answer; `--open` opens the browser only once both did.

**Language.** `identity.language` in `config.json` (a code such as `ko`, `en`, `ja`) is the identity's main language.
Setup writes it automatically, detected from the script of the identity answers (Hangul `ko`, kana `ja`, Han only `zh`),
else from the system locale, else `en`, and puts a `- Language:` line in `IDENTITY.md`; a re-run keeps an existing
value, and you can edit it by hand (restart the gateway to apply). When the key is missing (older installs) the
gateway detects the language the same way from `identity.character` and `identity.tone` while it runs. Everything the
gateway tells its agents follows it, so replies stay in that language: the contract, the session footer, the
`[dotz gateway]` notes, the `[handover]` memo, inbox hints and the nightly review prompt. Korean and English have
originals. Any other language gets the English text plus one line, `Reply to the owner in <language> (<code>).`, at the
end of each prompt that carries instructions (the orchestrator's first prompt, the session footer, the session rotation note,
the nightly review). The bracket tags (`[dotz gateway]`, `[handover]`, `[dotz lane <name>]`, `[dotz inbox]`) stay
literal in every language. The contract file for a language other than English is looked up as
`~/.dotz/MODE.<lang>.md`, then `MODE.<lang>.md` in the repo, then the English `~/.dotz/MODE.md` and the repo's
`MODE.md`, so a translation for another language is a drop-in file.

**Web app language.** The web app's screens follow the same `identity.language`: tabs, buttons, status words, empty
states, dialogs and toasts. The repo ships two hand-written lists, Korean and English (`web/i18n/ko/*.json` and
`web/i18n/en/*.json`, one file per area, the same keys in both), and the page gets its list inside `/app.js`, so
opening a page never waits for it. For any other language the gateway builds the list once on the install
(`hub/web-i18n-gen.ts`) with the model the install already uses for one-shot calls. Nobody is asked: it starts when a
model connection is confirmed (the model sign-in step of onboarding, a later sign-in or saved API key, the gateway
start, a language change), runs in the background, sends each text with both its Korean and its English, and keeps the
result in `<DATA_DIR>/cache/web-i18n/<lang>.json`. Before a model is connected, while the list is being built and after
a failure the screens are in English (Korean for `ko`); the first page draw after the list is complete is in that
language. Opening a page makes no model call, and after an update only the texts whose Korean or English changed are
sent again. Each generated text is checked by machine (the same `{placeholders}` as the English, the plural forms the
language has, no markup the English lacks, the same line breaks, a plausible length); a text that fails twice stays
English until its source changes. A failed run is retried with a backoff (30 s to 30 min) and at the next connection
signal; onboarding shows one status line for it and never waits. Dates, times and numbers are written the way the
language writes them (`Intl` with the language code); Korean keeps its compact forms (`11.10`, `25.12.31`). To change
a word on your own install, add `"web:<key>": { "text": "<your text>" }` to `~/.dotz/custom/texts.json` (keys are in the
`web/i18n/en` files): it wins over the shipped and the generated list, and building the list again never overwrites it;
an entry whose key no longer exists or whose placeholders differ from the list's is not used. The English channel
names of the messengers (`channelNames` in `hub/i18n.ts`) and the web app's words for the same things (`common.*`) are
held to the same word by a test. In a language other than Korean a notice (in the app, as a push, in a messenger) skips
the Korean rewording: it keeps the original text and only its error, schedule and worker words come from the list
(`notice.*`). Right-to-left languages get their text, but the layout is not mirrored. Adding screen text:
`web/AGENTS.md`; `bun hub/web-i18n-check.ts` fails when the two lists disagree or new Korean text enters a migrated file.

Onboarding also asks for the macOS permissions (`onboard/permissions.ts`). The gateway is a launchd job whose program is `bun`, so
macOS attributes every protected access by the gateway and everything it spawns (agent processes, osascript, aside,
git) to `bun`:
the prompts and the Settings entries are for the bun binary, not your terminal. Setup asks for them once, up front:
Full Disk Access (no prompt, switched on in Settings; it also covers Desktop/Documents/Downloads and removable and
network volumes), Files and Folders for Desktop, Documents and Downloads (prompts), Automation for System Events (prompt),
and Accessibility (Settings). The probes run as a short launchd job (`dev.dotz.permprobe`) so the answers are for bun
too. Setup and the bot do these steps themselves (`onboard/selfserve.ts`): open the exact Settings pane, turn bun's switch
on (adding it when missing), press Allow on the prompts and re-check; you are asked only for what macOS keeps for a person
(a Mac password or Touch ID sheet, a prompt that ignores automation), once. `bun setup.ts permissions` runs the same step any
time and is safe to rerun (granted items are skipped; exit 3 = a person's step is left);
`bun setup.ts permissions --check` only prints the state and never raises a dialog. New grants apply to the running
gateway after a restart (`/restart gateway`).

Discord: create a dedicated bot in the Developer Portal, enable the MESSAGE CONTENT intent, give its token to setup,
and invite it with the printed link. The gateway creates two categories named after the bot, e.g. "땃쥐" (the main
channels 대화, 알림, 작업내역) and "땃쥐 작업" (one channel per project, topic or session, named plainly with no emoji). Every text channel in these two categories
is a work channel; threads in them are sub-items. It listens to nothing else, and only the configured owner id can
command it.

Other messengers (JANDI on a LAN, Slack and Telegram) sit next to Discord on 설정, each with its own row and connection screen;
press 연결 and onboarding prepares the bot, channels and webhooks. Admin guides in Korean:
`docs/messengers/discord.md`, `jandi.md`, `slack.md`, `telegram.md`; web access: `docs/web-access.ko.md`.

## Use

- Discord: write in 대화 (or DM the bot) for anything; it routes each part to the project channel it belongs to and
  splits long-running work into a new channel. Write in a project channel or a thread to work on just that; write in a
  session channel to talk to that session directly.
- Web: `https://<this-machine>.<tailnet>.ts.net:<tailscale_https_port>` (allowed Tailscale logins only).
- Terminal (omp only): the terminal client is part of the dotz extension, which is installed only into omp. In an
  omp terminal say "<name>모드 켜" and your input goes to the orchestrator, replies appear there; "<name>모드 꺼" ends
  it. Interactive OmO terminals don't load the extension, so there is no terminal mode on OmO.

## Commands

Owner messages that start with `/` (web chat box) or `/`/`!` (any bot channel in Discord) followed by a known command
name are answered by the gateway itself and never reach the orchestrator; unknown names in Discord fall through to it.
`POST /api/command {"text": "/status"}` runs the same parser.

| Command | Effect |
| --- | --- |
| `/help`, `/status`, `/lanes` | commands, orchestrator/session/Discord state (with context usage and compaction state), session list |
| `/context` | per process (orchestrator and every session): context tokens, context window, percent, compaction state |
| `/compact <orchestrator\|<lane>>` | compact that process's context; queued after the current turn if it is working |
| `/model [orchestrator\|lanes\|workers\|<lane>] [<model>] [<thinking>] [--force]` | show or set model and thinking level; a model may be a unique part of its name; `workers` sets `models.workers` |
| `/effort <target> <level> [--force]` | thinking level: off, minimal, low, medium, high, xhigh, max, auto |
| `/restart gateway\|orchestrator\|<lane>`, `/stop <lane>`, `/resume <lane> [text]`, `/abort [orchestrator\|<lane>]` | process control (restart and resume keep the conversation; `gateway` waits until the orchestrator and sessions are idle, at most 20 min) |
| `/providers`, `/quota` | logins and keys (masked) plus providers you can add, usage limits per provider and model window |
| `/login [<provider>]`, `/login <provider> <code or redirect URL>`, `/login cancel`, `/logout <provider>` | sign in (prints a link; the second form finishes a login opened on another device), cancel a pending login, sign out |

Model changes: `orchestrator`, `lanes` and `workers` are saved in `~/.dotz/config.json` under one block,
`models.<target>.{model,thinking,fallback}` (an older file's `orchestrator.{model,thinking,fallback}`,
`lanes.{model,thinking,fallback,worker_model,worker_fallback}` are moved there on the next start, the old file kept as
`config.json.bak-models-<time>`). The web UI edits a target's model, effort and fallback order on one screen (설정 →
모델 · 폴백; the composer's model chip links to it), and `PUT /api/models {target, model?, thinking?, fallback?}` takes
the same three. The orchestrator restarts on a new model or level (immediately when
idle, after the running turn otherwise) as a fresh conversation with a handover, and its next turn re-writes the prompt
cache prefix at about 2x input cost; the handover drops the old context instead of re-caching it, so no `--force` is
needed. `lanes` applies to sessions launched afterwards (free, no confirmation); `<lane>` is saved on that session and
restarts its process on the same conversation.

**Force rule for running sessions.** Anthropic invalidates the message cache when the output effort changes, so changing a running session's model or effort re-writes that session's
whole context into the cache. `/model <lane> ...` and `/effort <lane> ...` on a running session are therefore refused
with a warning that names the session's current context tokens; repeat the command with `--force` (or `force`) to apply
it. The API (`PUT /api/models`) answers 409 `{requires_force: true, context_tokens}` until the body has
`"force": true`; the web UI shows that warning as a confirm dialog and then sends with force.

**One turn deeper.** The owner's own message with the word `ultrathink` (not in code, quotation marks, a URL or path, and not after a leading `/`) gets one line appended where the session takes it, so a prompt that is held or queued keeps it. On OmO, on the session's configured model (not a fallback entry), where the model keeps its prompt cache on an effort change, the line is `[dotz deep turn] ...`: the agent itself (extension/effort-bound.ts, `before_agent_start`) runs the turn that carries it at `xhigh` when the session is below that (a model without `xhigh` gets the nearest level it has), and puts the level back at the end of the turn (the owner's own switch meanwhile wins). Anywhere else the line is a plain hint. Nothing is written to config. A message that joins a turn already running (steered into it, or queued behind it and taken up by the same run) starts no turn, so it raises nothing and only reads as a hint. The gateway logs one `ultrathink:` line when it marks a prompt.

**Results at their spawn effort.** The orchestrator (extension/effort-bound.ts) records its thinking level with each piece
of background work it starts: a `task` worker (a `[later]` request's worker included) and a session given work with
`dotz_lane` launch/send/handover (`<data>/effort-bound.json`). A turn that a result starts (OmO's task completion wake,
omp's `async-result` wake, a session report from the inbox) runs at the recorded level, set in `before_agent_start` (for
an omp wake: in `context`) and put back at `agent_end`, so the owner's next message and work spawned after an effort
change use the current setting. Several results in one turn run at the highest of their levels; a recorded level equal to
the current one sends no switch; a result that arrives while a turn runs joins that turn. On omp a `task` is a background
job that wakes the session with an `async-result` message and no `before_agent_start`, so the spawn level is kept in
memory by agent id (`details.progress[].id` and `details.async.jobId` of the spawn result; omp's jobs end with their
process, so no file) and the wake's turn is switched in the `context` hook, the last one whose switch reaches that run's
first request (measured on omp 18.22.0: a switch in `turn_start` or `message_start` comes too late). omp has no
`thinking_level_select` event either, so a level the owner chose during the turn is found by comparing levels at
`agent_end`. Sessions keep their own model and effort for their whole run (`lane.model`, fixed at launch). Cost:
on Opus/Sonnet 5.5 OmO sends an effort change as an appended configuration message, so the cached prefix stays: 9 of 9
in-place switches in the orchestrator's sessions (132-249K context, 2026-11-02..09) read the whole prefix from cache and
wrote 0.5-3.2K, and a real OmO run switched for one result turn (medium -> low -> medium) read 29,987 then 30,545 of
~30K from cache and wrote 558 and 201. So each result turn switches directly instead of waiting to batch results.

**Context and compaction.** Context tokens come from each assistant message's usage and from the conversation's
RPC `get_state` / `get_session_stats` (`contextUsage`: tokens, window, percent; OmO and omp speak the same pi RPC).
`/compact` sends the RPC `compact`: immediately when the conversation is idle, otherwise the state is `queued` and it is
sent right after the next `agent_end` (a compact aborts a running turn, so it is never sent mid-turn). States: `queued`, `compacting`,
`done` (with time and the size before), `error`; they show in `/context`, `/status` and the web UI.
Compaction rewrites the conversation into a summary, so the prompt cache is re-written once on the next turn.

**Lookup model.** Lookup work (OmO's `quick` category and the read-only `explore` and `librarian` subagents) runs on
`models.lookups` in `config.json`: `{ "model": "<provider>/<id>", "thinking": "<level>" }`, both optional. Missing or empty
is the default `anthropic/claude-sonnet-5-5:medium`; a `model` alone runs at `medium`, a `thinking` alone on the default
model. A value that is not a `<provider>/<id>` without colon or space, or not a thinking level, logs one line and falls back to
the default. On the subscription login the orchestrator's profile and the task pin both read it, so a change applies when the
orchestrator next starts; on an API-key entry lookups follow the worker model. The model screen shows the row and does not change it.

**Session subagent model.** A session plans and reviews on its own model and delegates implementation, tests, renders and grind
work to task subagents on a cheaper model: `models.workers` in `config.json` (default
`anthropic/claude-sonnet-5-5:high`; `/model workers <model> [<thinking>]` or the web UI's model page writes it). How
the session gets it depends on the runtime (OmO: an `omo.json` profile; omp: a config overlay), see "Runtime
differences". The `dotz_lane` launch tool takes an optional `worker_model` that is stored on the session and wins over `models.workers`.
The session brief contract tells the session to review a subagent's diff itself before applying it. A running session keeps its
subagent model until it restarts.

**Default effort of a model.** A target with no `thinking` in `config.json` (or a selector without `:level`) runs its model at the
model's sweet spot (hub/model-effort.ts). Order: an effort the owner set (config or selector suffix, never replaced; a later model pick
for that target, a project conversation or a session keeps it, moved to the nearest level the new model lists), a row of the shipped
table, the install's own benchmark value, a stand-in taken from the nearest row of the same model family (provisional, replaced when
numbers are found), then `medium`; the value is clamped to the levels the model lists. With `orchestrator.effort_learn` (boolean,
default `true`, live) a model that appears after the first run, or that the config names with no row and no recorded value, is looked up
in the background: one model at a time, at most 3 a day, never inside a turn. The per-effort score, cost and time are read from the
Artificial Analysis leaderboard page (timeout and size cap on the call, only numbers, a listed effort and https URLs kept) and
`model-efforts.json` in the data folder keeps the rows, the source and the time. The sweet spot is the knee of score against cost,
computed by code and capped at `high`. No rows: tried again daily for two weeks, then stopped until the model list changes. A target
that stores no effort follows a new value (a running orchestrator switches at once only where OmO keeps the prompt cache across an
effort change, otherwise at its next fresh start) and the worklog gets one line. `false`: no fetch, no call, the table and the stand-in only.

**Mail conversation model.** A mail's conversation can run on its own model instead of main's. Order: the model picked in that
conversation's chip, then the mail app's 이 메일에서 쓸 모델 (`custom/apps.json` `<mail app>.conv_model`, `<model>:<thinking>`, per mail app), then main's.
With none set nothing changes. A new default reaches a mail at its next turn, main's later changes do not move it, and its task subagents stay on main's subagent model.

**Quick chat (가벼운 대화).** `conversations.quick_chat: true` (default `false`; it only takes effect while `conversations.sessions` is on) adds a second
conversation session next to the main chat, key `quick`, web target `web:quick`. It runs on the built-in worker default (Sonnet 5.5 high),
never follows main, and its chip changes only itself. It reads the same memory and rules as main, and takes chat, quick questions, lookups and small jobs;
launching sessions, merges, settings and model changes are refused by the guard (and `POST /api/lanes` with `session: "quick"` answers 403), so it hands those to main
with `dotz_conv send main`. A parked quick chat starts again as a new agent session seeded with its seed text instead of resuming the stored one, which bounds its context.
Its start is kept short: the start prompt carries identity, owner rules, lessons, owner memory and the quick scope, and only the contract sections a light chat follows
(`QUICK_MODE_SECTIONS` in `hub/quick-chat.ts`: inputs, mail and calendar (while zele is on), browser and testing, message layout, confirmation gates, memory and rules; at most `QUICK_MODE_MAX_BYTES` of the contract),
with neither the channel setups nor `state.json`. When the owner's message is what starts the session, the message rides the start turn (the seed says so) instead of
following a context-only turn, so the first answer needs one model request, not two. A lone message to the quick chat waits `QUICK_COALESCE_MS` (600 ms) to be taken as a turn
instead of `gateway.coalesce_ms`; a lower configured value, and 0, win, and no other conversation changes.
Schedules, watches, mail wakes, session reports and decisions stay on main.

**Model fallback chains.** When a model fails at request time (usage limit, outage), the next model of a chain takes
over. Three chains, each a list in `config.json`: `models.orchestrator.fallback`, `models.lanes.fallback` (every session's own
model) and `models.workers.fallback` (the sessions' task subagents); an entry is a model selector (`provider/id[:thinking]`, the
thinking level of the failing turn when omitted). They apply the next time a conversation starts and are edited on the web
UI's 모델 · 폴백 screen (a numbered chain under each target whose step 1 is its model and effort: drag a step's handle or use the arrows in its
editor to reorder, "폴백 추가" picks from the model catalog the target's harness can run or continues the same model on an
API key, the model answering now is marked "사용 중") or with
`PUT /api/models {target, fallback}` (`PUT /api/fallbacks {target, chain}` still works). On OmO the gateway drives
every chain itself; on omp a chain of bare models is left to omp (see "Runtime differences"). Every switch writes one line (`모델 폴백: A → B (사유)`): the orchestrator's goes
to the alert channel (a silent switch to a weaker model went unnoticed once), its task subagents' to worklog, a session's and
its subagents' to the session's channel; none of them wakes the orchestrator, and
while a fallback may follow, a failed request is not acted on for 3 seconds (so a usage limit the runtime falls back
from does not pause the session or send a session-error report). For a chain walked by the runtime (omp), which never
walks back by itself (an Anthropic refusal also walks the chain), the gateway sends an RPC `set_model` for the configured model (with its thinking level) and posts
`원래 모델(…)로 되돌렸어요`: before the next prompt after a refusal or a provider error, after the reset for a usage limit
(the error's retry-after or the usage report, else 15 minutes) when idle or before the next prompt. At most once per
fallback: if the restored model falls back again in that same turn it stays on the fallback. A runtime without
`setModel` stays on the fallback until restarted, and the alert says so. A chain the gateway drives itself is untouched.

An entry of the orchestrator or session chain can be an object with conditions, which the gateway switches itself (restart on
the same conversation, as a model switch does; the task subagents' chain stays bare models): `when` (`"quota"` = only after the
previous entry hit a usage limit, `"error"` = after a provider error, default any), `cap` (`{period: "month"|"day",
usd?, tokens?}`: stop using the entry once the spend it caused in the KST month/day reaches it, then the next entry; none
left: the process pauses with an alert until the period ends), `revert` (go back to an earlier entry when its limit
resets, at the next idle moment) and `key_file` (the same model billed through an API key stored in the file
`<data dir>/secrets/<key_file>`; the key reaches the process only through its environment, never a config, log, event
or report). Spend (tokens, USD from the model catalog's prices) is counted per key/model in `<data dir>/fallback-usage.json`.
An API-key entry runs as its own provider `<provider>-apikey`, registered inside the process by the dotz extension
(the runtime prefers a stored login over an API key for the provider's own id); `anthropic`, `openai` and `openrouter` are
built in, other providers need `base_url` and `api` on the entry. The key goes over https only, to `api.anthropic.com`,
`api.openai.com`, `openrouter.ai` or a host listed in the top-level `key_hosts` array of `config.json`; an entry pointing
anywhere else is refused when saved and never started. The key file's name must contain `api-key` or `api_key`.

**API-key fallback in the web UI.** On the 모델 · 폴백 screen a step is edited in place: model, effort, subscription or API
key, when it takes over (always / usage limit / provider error), back to the primary or stay, and a spend cap. "구독 소진 시
API 키로 계속" takes the key itself (pasted, format-checked, tried once against the provider, stored as
`secrets/<provider>-api-key` with mode 600; only a mask is shown). Each entry has a 켜기/끄기 switch (`enabled`; an API-key
entry added from the settings starts off, an entry without the field counts as on). A process on an API-key entry starts no task
subagents and no sessions (heavy work waits in `open_tasks` until the subscription resets) unless the entry's `workers` switch
is on: then its subagents and sessions bill the same key, and their spend counts against the key's cap. Every hub-driven switch
to or from a key starts a fresh conversation with a handover, so the cache of the old one is not resumed on another model.
삭제 on a step saves the chain without it at once, with no question; the toast's 되돌리기 saves the previous chain again.
No step moves to a key while `guard.allow_api_key` is off (see the guard keys below).

**Session context management.** Five `lanes.*` keys in `config.json` (all optional): `compact_at` (default `400000`
tokens; the hub compacts an idle OmO session at that value, on omp it goes into the session's overlay) and `keep_recent`
(default `40000`, omp only); `nightly_at` (default `"04:30"`, gateway-local time, `"off"` disables),
`nightly_compact_at` (default 400K tokens) and `rotate_mb` (default `50`) drive the nightly hygiene. Once a day at
`nightly_at` every idle session is checked: a conversation file over `rotate_mb` MB starts a fresh conversation with a handover
(recent exchanges plus a note to re-read its brief and last report; same model, folder and goal; the reload turn posts
no report), otherwise a context of `nightly_compact_at` tokens or more is compacted. Working, rate-limited and stopped
sessions are skipped. Each action goes to the hub log and the activity feed, nothing to Discord.

`orchestrator.nightly_fresh` (boolean, default `true`, applies at the next nightly run) makes the main session start a fresh
conversation every night whatever its size, with the open-request list, a handover of its last compaction summary (at most
10,000 characters) and its recent exchanges (the whole handover is cut at 16,000 characters). `false` keeps the size rule
only; a session file over `rotate_mb` starts fresh in both cases, and conversation sessions always follow the size rule.
The start waits until the session is at rest (no turn, held or unstarted prompt, running worker, open or deferred request,
queued or running compaction, armed usage-limit resume timer, pending restart or model switch, error or error streak, and quiet for
10 minutes), asking again every minute for two hours after `nightly_at`; then the night is skipped with one hub-log line. When the session has a real exchange after its last compaction summary (OmO only, read from the session file), it is compacted first through the compaction ahead of time (an owner message aborts it) and starts fresh once that has ended, so the handover carries a fresh summary; at most two such compactions a night, then the night is skipped with the same line. A compaction ahead of time (at rest or for the night) is skipped when the session's last compaction ended less than 2 hours ago or it would remove under 40K tokens (the context minus what the last compaction left); the night's skip writes one hub-log line and the night then starts fresh without it. The owner's `/compact` and the compaction at the compaction point always run. The last run date is kept
in `~/.dotz/lane-hygiene.json`; a run missed while the gateway was down is made up a minute after the next start.
Settings apply when a session starts or resumes.
`orchestrator.keep_recent` (default `10000`, minimum `5000`, in OmO's own estimate of 4 characters per token, so `10000` keeps about 40,000 characters) is how much recent conversation the main session and the conversation sessions keep word for word at a compaction; the gateway writes it to `<data folder>/.omo/settings.json` (only `compaction.keepRecentTokens`, other keys of that file stay) when it starts one, and starts them with `--approve`, which OmO needs to read a project settings file and which leaves the folder as trusted as it is without the file. Lanes are not affected.

**Secrets and retention of session files.** OmO keeps every session as a JSONL file under `~/.omo/agent/sessions` with no
retention of its own. Credentials (JWTs, private key blocks, GitHub/GitLab, Anthropic/OpenAI/Google/AWS, Slack/Discord tokens,
`Authorization`/`Bearer`/`Cookie` headers, `password=`/`token=`/`secret=` pairs with random-looking values, and the exact values of
the files in `~/.dotz/secrets`) are replaced by a `[가림:<kind>]` marker before the recall index stores a pair, once for an index
built earlier, and after the nightly hygiene (`lanes.nightly_at`) in every session file idle for a day and not open in a live OmO
process (`hub/session-hygiene.ts`, a child process; the file keeps mode 600 and its mtime, the folders 700). dotz also sets
senpi's `tools.bash.redactSecretsInOutput`. `sessions.keep_days` in `config.json` (default `90`, `0` keeps every file) deletes a
session file idle that long, with its `-artifacts` folder, once the recall index holds all of it: its masked pairs stay
searchable. Deleting a project's session folder still removes its pairs; `bun hub/recall-cli.ts forget <file|session id>`
removes those of one deleted file.

**Memory guard.** One scan of a huge tree or a multi-GB file can grow an orchestrator or session conversation to tens of GB.
Every 30 s the
gateway reads each agent's RSS; one over `lanes.max_rss_gb` (default `8`, `0` turns the guard off) is restarted on
the same conversation, and a session that was working resumes with a note that names the cause. The session channel (or alert,
for the orchestrator) gets one line. After 3 restarts of the same agent within an hour the guard leaves it running
and says so once.

**Worktree cleanup (omp only).** Two minutes after the start and then hourly, the gateway deletes task-subagent isolation worktrees
that `omp worktree list --json` marks with an `orphanReason` (no live job) and that were not modified for an hour. Only
paths under `~/.omp/wt/` are touched; they are made writable first (retained worktrees hold read-only files that make
`omp worktree clear` fail). The count and freed space go to the hub log.

**Temp folder sweep.** In the same hourly data cleanup the gateway removes stale folders from the OS temp dir with asynchronous calls and a budget per pass (2,000 entries or 20 seconds; the rest waits for the next hour): its own test and probe folders (`dotz-test-*` and the temp prefixes dotz creates) older than 3 days, files older than 3 days in `dotz-output-cap` and `dotz-handoff`, and `/tmp/dotz-*` folders older than 7 days. Only folders of the current user that are not symlinks, and never the data dir or the install dir; one hub log line says how many went.

**Day note.** `day_note.enabled` (boolean, default `false`, read at each run) makes the gateway write one short memory file of the
day at `day_note.at` (default `"04:36"`, `"off"` disables): `<data dir>/memory/days/YYYY-MM-DD.md`, the day being the Seoul date the covered
window starts (it starts where the previous note ended, else 24 hours back, at most 72 hours). The input is the day's exchanges
of the main session's files (30,000 characters), its newest compaction summary in the window (40,000), the open tasks of state.json
and the open items of the previous note; secrets are masked in and out. The file has up to five sections (open, done, decided and
corrected, to know, lesson candidates), every line one sentence of at most 200 characters ending in `(src: ...)`; a line whose source is
not in the input is dropped, and the whole note stays under 6,000 characters. No prompt loads it: each section is one document of the
recall index, so `dotz_recall` finds it, and the nightly review prompt and a new session's first prompt name yesterday's note by one line
when it exists. An existing file for the day is never rewritten; a failed call writes nothing and is retried (30 s, 60 s, ...) until 04:40.
`day_note.model` empty (the default) follows OmO's own `quick` chain: the first built-in rung of `omo doctor --models --json` with a login,
with the effort OmO's chain gives it; when that cannot be read the worker model is used and the hub-log line says so. A selector there
pins the model. Each run leaves one hub-log line: written (characters, tokens, milliseconds, model) or skipped with the reason.

**Doctor** (`hub/doctor.ts`, `hub/doctor-checks.ts`; numbers in `THRESHOLDS`, `hub/doctor-limits.ts`). One gateway-run pass, no model call, that reads the install's own
files once a night and says something in the morning only when there is something to say. The run happens at `token_audit_at` (default `"04:30"`; `"off"` there only drops the separate
night run, the morning pass then runs the checks itself); the notice goes out at `doctor_at`: `"auto"` (default; the zele brief hour when zele is on, else 08:00), `"HH:MM"` or
`"off"` (the whole doctor is off: no run, no notice). Everything it finds sits in one file, `~/.dotz/doctor.json` (last run, each finding with the time it was first seen, what was told when
and at which level, and the baselines the checks compare with).
- *Checks.* gateway: at least 3 `gateway restart (` lines in the hub log in 24 h that nothing explains (a restart is explained when an update was installed during its wait (`self-update #N: updated:`,
  `harness update: gateway restart…` or `harness update <id> #N: updated:`), when the owner asked for it from settings → 업데이트, whose request line names him (`gateway restart requested by
  owner`; a request line of older code without a requester explains nothing), or when it waited for the orchestrator and the owner restarted it on the web meanwhile (its request line
  `gateway restart requested…; waiting for: orchestrator…` names `orchestrator`, and `orchestrator restart: web restart (` comes after that line; one before the request or in a wait for something
  else explains nothing); an install wins over his request, his request over his orchestrator restart; an install or his request counts from a minute before the request its `waited Ns` gives;
  the owner's 지금 재시작 (`gateway restart now (`) and the gateway's start line end those marks, so a later restart is counted). A counted restart whose wait has a
  `deferred gateway restart goes now (…)` or `omo engine changed on disk (…)` line has a cause the log names: it still counts toward the finding, but as a restart with a known cause. The
  finding's headline gives all restarts of the day and how many of them have no known cause (when every one has, it says so and carries no look-up mark: there is no cause left to find); its lines first say how many updates, his requests, his
  orchestrator restarts and the log's cause lines explain, then give each counted restart's time and the last cause line of the same wait in the owner's language (the OmO engine changed with
  its two versions, the gateway code changed, a held restart once the prompt head stopped changing, at a short context with its tokens, or after waiting N h; a cause the gateway has no
  sentence for as logged), else that the log does not say who asked. Crashes: at least 1 uncaught stack trace added to
  `gateway.err.log` since the last run (a night store written before the morning re-look existed keeps its crashes); the headline gives how many, the lines each time the gateway started again
  since the last run with no planned stop before it. sessions: a running session with no
  progress for over 6 h, or one in error and not closed for over 24 h; logins: a login still lost over 12 h after it was lost; watches: failing for over 24 h or 3 runs in a row, the headline saying
  since when and how many runs in a row, the lines the last run (the last line of the watch's `last-fail.log`; an empty one is a run that ended with no output, said with the exit code of its last `watch <name> failed
  (<code>, …)` log line; no `last-fail.log` at all is said as a run that failed with that exit code; when `watch <name> could not write last-fail.log` follows that last line, the file is an older
  run's and only the failure with its exit code is said; with no such log line nothing is said of the last run; a self-heal that worked since the last run is one *fixed* line); disk: the data volume under 10 % or 10 GB free is a finding, under 3 GB free it carries a decision (clean up
  session records older than the keep days, or leave it for a week; nothing is deleted unless the owner picks the first); update: the last harness or self update failed and none worked since
  (a harness install line, or a later harness pass that found it up to date: the pass logs `<id> update: <label>는 최신이에요 (<version>).`),
  the headline saying since when (the first failure after the last success) and how many times, the lines the last error; failures: the failure report's growth thresholds (share up 25 %, at least 1M tokens
  or 10 more occurrences) against a baseline kept in the doctor's file, each grown class named in the headline (its label, `short`) and said in its first line as count and tokens before → after and its share of all tokens last (one case: "1건이 36.8M
  토큰"; one more case than before whose tokens grew: "늘어난 1건이 큰 것";
  a value under the smallest step shown reads "0.1M 미만" / "0.01% 미만"), then the window it was measured over; tokens: one finding per token-audit warning class that matters (`tokens:<class>`, its cost the level), its
  headline saying yesterday's cost against the usual day's cost and naming its class, its lines the class's sessions and cost, the largest sessions by cost with model that fit one line (what of a
  session's cost ran on an expensive model the owner chose is marked as not waste: all of it, or how much), then yesterday's tokens with how the usual day was taken (the median of the days with any
  use among the last 7 measured in `~/.dotz/token-audit.json`, only the newest run of entries with no missing day between them, every 0-token day left out whatever its cause, with how many days and
  the days the entries cover, an entry covering the KST day before its audit; one day of use is said as that day and its cost, not as a median) and the owner's chosen total (through the same money
  format; a line of its own when there is no line of largest sessions, else on the tokens line when that fits 120 characters, else left out); the morning says the told classes in one headline (the audit
  still writes its report `~/.dotz/logs/token-audit-YYYYMMDD.md` and 14 days of totals in `~/.dotz/token-audit.json`; the reflection digest cites them). Every time is in the install's time zone.
- *Telling.* A finding is told when it is new, when its level reached 1.5x the level last told, or 7 days after it was last told while still present; a resolved one is dropped (back again = new). Nothing
  notable: one log line, nothing posted anywhere. The message's first line is `닥터 점검: <date> · 알릴 것 N · 정할 것 M` (`Doctor check: <date> · N to know · M to decide`; a count with
  nothing in it is left out; the lead `DOCTOR_LEAD_KO`/`_EN` of `hub/doctor-text.ts` is what the worklog kind, the notice title and the push recognise it by, and the folded worklog row shows this
  line; the push of a message with no card says this line and the first headline without its mark, `· `-joined, never a sub-line (`doctorPreview`; one with a card pushes as other alerts do)). Then
  the part headed `알릴 것` (`To know`): each open problem without a question of its own is one told line: a headline `- <what happened> <what to do>` of at most 80 characters in Korean and 110 in
  English (`HEAD_CHARS` of `hub/doctor-types.ts`, the look-up mark and the step included) that says what the owner needs to decide whether to look into it; a headline still over its cap is cut
  at a word boundary with `…` and keeps its mark, and what the cut took is its first sub-line, starting with `…`. Then come at most 3 sub-lines `  - <text>` (two spaces and a dash, `SUB_LINES`)
  of at most 120 characters from the finding's evidence; a line the headline already says is left out, the last says how many more when there are more (restart and crash times `외 N번`, other
  lines `외 N가지`, `and N more` in English), and a finding with nothing more to say has none. Failure classes share one headline (the labels that fit, then `외 N가지`), token classes another
  (yesterday's cost and the class names); under a shared headline the class lines come first: short ones (at most 40 characters) are packed `; `-joined into one line as far as 120 characters
  allow, ending in how many classes' numbers are left out (`외 N가지는 숫자를 싣지 못했어요` / `numbers for N more left out`), so the lines all classes share (largest sessions, yesterday's tokens
  and how the usual day was taken) keep their places however many classes there are; long ones take a line each, and when they overflow the last line counts the classes left out in the same
  words. Failure classes then end with one line of the window their shown numbers were measured over, each distinct window said once (`기준: 최근 7일 전체 1.00B 토큰, 7000턴` /
  `Out of 1.00B tokens and 7000 turns in the last 7 days` when classes counted by tokens and by turns are shown together); it keeps its place ahead of a third class line, and a tool
  line (`자주 나온 도구`) shows only when every class has the same one and a line is free. A class cut from the headline whose numbers are not stored (a night written before evidence became lines) is counted among those left out.
  A step several lines share is said once after them. A re-told problem says since when it lasts (classes told together: the earliest of the classes in the line): at the end of its
  headline when that fits, else the headline stays as it is and `<date>부터 계속돼요.` (`Ongoing since <date>.`) is a line of its own, outside the 3 evidence lines, first under the
  headline (after the cut part, if any) so it reads as the headline's next sentence and the last line stays the one that counts what is left out; no count, unit, first-fail time or
  verb is cut away and no evidence line is pushed out by it. A told line is thus a headline, at most 3 evidence sub-lines and at most one since line. The Discord text is the same text, sub-lines
  included. A problem whose cause can be looked into (`ask`) is such a line too,
  never a card: its headline ends with the look-up mark ` · 원인 찾기` (` · find the cause`, `DOCTOR_LOOK_KO`/`_EN`), and one hint line after the told lines says that replying with that line has its cause
  looked into (the reply goes to the model like any message in the alert conversation). On the web the mark is a `원인 찾기` button at the end of the headline's row (a 44 px tap area on a phone;
  `web/js/11-doctor-look.js`); a sub-line gets no button and is drawn indented and quieter under its headline (`dl-sub`; in a card's sheet too). A drawn list line is matched to the message's
  lines in their order, so a told line whose text equals a later sub-line stays a told line and that sub-line is drawn as one. The button sends one line,
  `<date> 닥터 점검에서 알린 이 일의 원인을 찾아봐 주세요: <headline> (<sub-line>; <sub-line>)` (no brackets when there is no sub-line); `isDoctorLook` reads that, the headline sent back with its
  mark, the headline copied with its sub-lines (each on a line of its own, indented or starting with a list mark) and the hint line, and the headline copied from the web page, which ends in the button's word (`원인 찾기`, `보내는 중`, `보냈어요`, `다시 보내기`; `Find the cause`, `Sending`, `Sent`, `Send again`: `doctorLookButtons`) after the line's last `.` or `…`, with any lines under it (copied alone, with no line under it, only when it ends in the button's first word, `원인 찾기` or `Find the cause`: the owner's own one-line answer may end in the other words), as a look-up request, so a number in it answers no card. It counts as no decision, opens no answer-needed card and sends no decision push. After the told lines come
  the self-fixed things on one line, the count of things told before and still there, and the checks that found nothing. Last, the part headed `정할 것` (`To decide`) with one card per finding with its own
  question (`decide`: the disk clean-up, a rule line the code already enforces, a prompt-review proposal), written with `cardBlock` (`hub/choices.ts`): the title `<subject> · <question>` is at most
  40 characters in both languages, and the finding's evidence lines (`Finding.evidence`, at most 4 lines of at most 120 characters, cut at a word boundary where the finding is built; past 4, the last
  line says how many more) are that card's own lines, so the numbers, quotes and file names sit under the title, not in it. A card about a line of the re-read text is titled by the text's name and
  the start of that line (`계약 '오너 메시지만 지시예요. 세션 보고와…' 줄 · 고칠까요?`; `계약`/`규칙`/`교훈`/`기능` for the mode text, RULES.md, LESSONS.md, a feature body; the contract when the line is in
  none of them), the quote cut at a word boundary to fit; the same line gets the same title on a later day, so a repeat is asked again as a repeat. The kind of problem (`서로 맞지 않음`, `낡음`,
  `코드와 어긋남`, `코드가 이미 막음`) opens the card's first line, with the file and its line number (`RULES.md 3번째 줄`); an edit then shows the line as it is (`전: …`) and as it would be
  (`후: …`), a deletion one line marked as the line to delete (`지울 줄: …`), while `Finding.change { file, line, from, to }` keeps the absolute path and both lines whole (`to` empty: the line is
  deleted). A shown line is cut at a word boundary to fit; when the two lines share a start too long to fit, both open with `…` at the earliest word that lets the changed part show in
  both (when it cannot all fit, at least the first character that differs), never later than shortly before that character, and each ends at the last space in reach after it (inside a
  word when no space is in reach, such as a long path or URL), so the part that changes is on the card; `…` at the end says the line goes on. When the line changes in places too far apart
  for that one window, both lines show each changed place with two words before it and one after, ` … ` between places; places that do not fit either are counted at the end of the card's
  first line (`… · 이 줄은 N곳 더 바뀌어요. 확인 단계에서 줄 전체를 보여 줘요.`), so a conflict card keeps its fourth line for the line it conflicts with, and the confirm step still shows the whole line. Then, for a review conflict, the other line
  with its file and line number; for an enforced rule, what already enforces it in plain words with its guard
  file; a review card's reason takes the next free line (of the 4) and otherwise stays in the finding's `what`. The gateway, not the model, finds where an edit applies: the review asks for each
  item's exact line, its full new text and, for a conflict, the other line (at most 3 items in the same 2K output tokens; a reply cut by that cap keeps its complete items); an item without an exact
  edit is dropped, and the quoted line must be one whole line (spacing and a list mark aside; a feature line compared with `{repo}` expanded, as the re-read text has it) found exactly once in
  exactly one of the files the re-read text is built from (the mode text, RULES.md, LESSONS.md, a feature body, the identity text). Otherwise the item gives no card and one log line says why (in
  no file, in two files, twice in one), and the morning tells, in one line with their count, that the weekly review pointed at lines it could not place (`prompt:unplaced`, gone with the next
  night's findings). An item is also dropped, with a log line, when its new text is the line itself (list mark and spacing aside) or when the enforced-rule check proposes the same line (the log
  line keeps the item's reason): that line gets the one enforced card. `to` keeps the indentation of the line it replaces and, in a feature line, `{repo}` as written (the package path is written
  back as `{repo}` only as a path of its own, never in a line that has none). A conflict's other line is shown only when it is found the same way and
  is not the edited line. An enforced rule whose first matching line is not once in its file is looked for in the next source; when no source gives one line, one log line says why. The apply
  option names the file, says the next message shows the whole before and after and asks to confirm before anything is edited, and, only when git tracks that file (`git ls-files
  --error-unmatch`; the data dir's snapshot repo ignores an install's own MODE; when git cannot be run, the sentence is left out), that the edit can be undone from git. A review card that
  deletes a line asks the enforced card's question (`지울까요?`) with its delete option (`지우기`, naming the file and saying the next message shows the whole line to delete first) and the
  review's own leave option; the leave option says nothing changes and when the card can come back (a
  review card when the next weekly review points at the same line, an enforced-rule card 7 days later while the line is there). These texts are top-level catalog keys
  (`hub/prompt-card-text.ts`), so `custom/texts.json` can reword them.
  Each card carries its finding's key as its id (`disk:low`, `prompt:enforced:<rule id>`, `prompt:review:<hash>`; `compose` returns them as `ids`
  and the send puts them on the post as `card_ids`), and the notice store finds an earlier card by that id alone, so a card about another finding never reopens or drops one that has its title.
  The post also carries `card_meta` (by card id: the finding's exact `change` as `edit` and the numbers of its options marked `keep`, read from the saved `doctor.json`); the notice store keeps
  them on the card (`Decision.edit`, `DecisionOpt.keep`, only from a `source: "gateway"` post), so an answer after the finding left the store still has the edit. `hub/card-answer.ts` builds the
  answer turn: the card's title, its evidence lines and the picked option with its result line replace the quote of the message start for a card of a several-card message or one with evidence
  (web, and Discord buttons in the alert, chat and work channels, the card found by title in that channel's conversation; a Discord button in a session channel still sends only the picked line).
  Apply or delete on a prompt card adds the edit in full (file with its reach: the data folder's own file, the package's file, or neither; line; before; after or the line to delete) and the
  gateway's instruction to change nothing yet and post one confirm card (`적용` / `그대로 둬요`, every file with before and after, this computer only or pushed); without a kept edit it says the
  record no longer holds it. Only that change option does: Leave or Keep, also on a card stored without the marks, reaches the model as the card's own lines. The answer stamps the prompt card
  (`Notice.confirm_ask`: the answer event's ts and the edit as it was), and the confirm card is the orchestrator's first card in that conversation posted after it that shows the edit's before line
  (or the line to delete) and that no earlier card already confirms (`Notice.confirms`, set when it is posted), so two prompt cards answered in a row each get their own confirm card: a session's
  card, another conversation's, a card that does not show the line, one posted before the answer and a gateway card never count, on the web and on Discord alike, and both stamps survive a restart
  and a re-ask. Apply on the confirm card first checks that the file's line (CRLF read as LF) still equals the stamped `from`: if so the turn says to make exactly the edits the confirm card showed,
  else the card closes with no turn and says why, naming the file as the card shows it (`RULES.md`). Apply on a card that is not a confirm card carries no "the owner picked Apply" line, and the
  confirm-first instruction tells the model to edit only when that line came. Typed answers follow the same rule: words in the card sheet that are exactly one option's name or number are that
  option's pick (anything longer goes to the model as before), and a number or option name typed in the conversation that closes one of these cards brings the same instruction into the turn (or,
  after the line changed, a gateway line to edit nothing). An agent (the hub token) cannot answer either card or close it through the answer route, its typed words, `dotz_send`'s `resolves` or
  `/api/notices/resolve` (`ownerOnlyCard`, `typedAnswer`); a `<resolves>` line in the orchestrator's answer still closes it as resolved, with no edit, and its answer never gets the instruction
  or "the owner picked Apply". When the owner wrote in a conversation and a card with options is posted there later, only the earlier open cards without a gateway id by the same author (`by`) close
  (`closeCardsWrittenBackTo` in `hub/notices-store.ts`); a card with a gateway id (doctor, monitor, disk, update) stays until answered, expired, posted again under its id or closed by its producer, and a card whose web answer is held in its undo window stays open so the answer goes out. A Discord button pick carries its card's id from the gateway on (`discordPicks` in `hub/approval-wire.ts`: of the cards with one title, the open one whose own lines the Discord message shows, else the closed one whose lines it shows, else the oldest open one; the question is read without the tone emoji Discord puts on a first line), so it acts on and closes that card only. A pick on a card that already closed, whose Discord message keeps its buttons, is refused with `auth.finished`: it closes no card and starts no turn. A `keep` option
  closes its card with no model turn and no inbox message, held for the web's undo window like any answer, its answer ending in `아무것도 바꾸지 않았어요`; the same on a Discord button
  (`discordGatewayAnswer`), which then posts the closing line in that channel. MODE's Reporting section holds the matching rule.
  The notices API, the push frame and the answer replies (`hub/notices-read.ts` `readable`) leave the title and the evidence lines of a card that proposes an edit (`PROPOSES_EDIT` id or
  `Decision.edit`) as stored, so the quoted line keeps its commands, paths and file names; the web sheet and list (`ntEvFold`, `ntBody`, `ntPlain`) do the same, and the lead after the evidence is said as on every other card.
  Two cards of one message would still read the same, so when two would share a title (two findings on one line) the later one ends in
  ` (2)`, ` (3)` and so on, its quote shortened to keep 40 characters. A part with nothing in it is left out; `decisions` is the number of cards. A `doctor.json` written by the older code loads
  too: a finding whose evidence is one string has no evidence lines, and a card stored without a subject is rebuilt from its old question (the old Korean and English formats, kept as fixed patterns
  next to `oldCard` in `hub/doctor.ts`, read in either language; a reason that itself quotes words ends at its sentence end): an enforced-rule card or a review card gets the title from its quoted
  line (a rule card named by its stored file, a review card by the contract, its file not being stored), the kind and the quote as its first line and the reason or the guard after it (no exact
  edit: the old store has none); the disk card gets its subject and keeps its old question as its line, and a card whose old question is not recognised keeps it as its one line under its area's name.
  Before posting, the morning runs the file-only checks again (gateway, sessions, logins, watches, disk, update, plugins) over the night's window, so a finding that no longer holds is not posted and
  the numbers are those at posting time; prompt health reads files only, so it runs again too (its size baseline not moved): a rule line deleted or a file trimmed under its cap after the night
  run is not told. The night's failures and tokens stay as they were, and so do the weekly review's proposals, except one whose line is no longer at its line number as quoted (the same test
  the confirm step makes before an edit). A matter another gateway card covers (the self-update card, the failed-install card of the
  same harness, the watch's own issue card, matched by the watch name in the finding's key `watches:<name>`, which also covers that watch's lost login `logins:<watch id>`, the watch name being
  that finding's evidence; a card that has an id is matched by it alone, the id being that finding key) is not told while that card is open or the owner answered it within 24 h (a card that
  expired unanswered does not count): neither a told line nor a card; it counts among the things told before and still there, its check is not listed as fine, and when nothing else is due nothing is
  posted. It is not marked told, so its line comes once, on the first morning after the card stops covering it. On the day of the install, a night store written before the re-look existed keeps the
  night's crash count in the store, so a second morning pass that day adds only the crashes since the night, once.
  The item is an alert when anything in it is not fixed;
  when dotz fixed everything itself it is a worklog entry only. The night pass runs in its own process (`bun hub/doctor.ts --night`): reading a week of session logs
  peaks at several hundred MB on a busy install, and the gateway's heap never holds it. Prompt health (`hub/prompt-health.ts`) is one of the checks, and so is the one check that calls a model, the prompt review
  (`hub/prompt-review.ts`): weekly, or after 3 days when prompt health saw real growth; the install's ordinary model, never Fable or max/xhigh effort, skipped while the
  usage window is tight; about 23K input tokens for a 26K-character contract (Korean text is about 1.1 characters a token; at the 40K-character cap about 36K) and at most 2K output tokens a run, the cost kept in `<data dir>/prompt-review.json`. It proposes only: a line changes after the owner picks it.
- *Now vs. morning.* The immediate alerts stay as they were: gateway down, a login lost, a watch failing twice, an update failure, usage limits. The doctor only adds the morning "still" and trend items.
- *Try it.* `bun hub/doctor.ts --dry` runs every check on the real data dir, writes nothing, prints every finding in the owner's language in the morning notice's layout, then what the morning notice would carry (only what is new or grew), the check time in the owner's time zone, and ends with `RESULT {ms, peakRssMb, findings}`.
  `dotz doctor` is the same run from the owner's terminal (`hub/doctor-cli.ts`): the report without the RESULT line; `dotz doctor --json` prints only the RESULT object. Nothing is posted or saved.
  `bun hub/token-audit.ts --dry [--hours N]` and `bun hub/failure-report.ts [--days 7] [--json | --md <path> | --check --state <file>]` stay as command-line tools (the latter prints one line per class whose
  share grew since the baseline in the state file); neither has a timer of its own any more.

**Subagent guard and harness commands** (`extension/guard.ts`, `extension/harness-tools.ts`, `extension/token-audit.ts`) load with
the dotz extension into every agent it runs in: the orchestrator, sessions and their subagents (and omp terminals). `guard.enabled: false` turns the guard off.
- *Briefs* (`task` calls of the main agent): blocked without a done-condition line (`Acceptance:`, `Done when:`, ...), over
  `max_brief_chars` (8000) characters, or with a fenced code block over `max_fence_lines` (40) lines; every brief gets a
  budget line (answer length, context budget); writing subagents are forced `isolated` in a git repo and checkout paths in the
  brief become cwd-relative. Subagent output over `max_output_chars` (2000) is trimmed in the orchestrator's context
  (`history://<id>` keeps the full text).
- *Review before apply*: `git apply <x>.patch` is blocked until the patch was read in the conversation: the `read` tool on that path, or `read('<path>')` / `Bun.file(<path>)` / `cat` in a cell (a path written with a variable counts when the variable is a plain string set earlier in the session). Each session start names this and the brief rules once, so the first call follows them. A message to a finished
  subagent is blocked (spawn a new one).
- *Subagents*: external-impact commands (`git push`, `gh` writes, publish, deploy, `ssh`/`scp`/`rsync`, outbound HTTP writes,
  plus your `external_commands`) are blocked and handed back; on OmO the first compaction steers a subagent to wrap up and the second
  disables its tools; the 1h cache TTL is dropped (5-minute cache). An OmO task worker past `task_token_cap` (12000000 tokens,
  input + cache read/write + output summed over its turns; 0 = off) gets one note at 75% of the cap, in its next turn, to write a handoff file
  (`<tmp>/dotz-handoff/<session id>.md`: done, remaining, the exact next step, changed paths), commit what it has, finish or report the rest and start no new long
  runs; past the cap it has its tools blocked with a `[fail]` note naming what it spent and the handoff path, so its next answer goes back to the
  parent as a failure with its last state (a parent continues by spawning a worker with that file); it is aborted if it keeps calling tools.
  The cap grows while the worker makes progress (`task_cap_grow`, default on; false = the fixed cap above, exactly): at the 75% point and again before each grown
  cap, the worker's own signals since the last checkpoint are judged without a model call (one git read of its checkout for new commits and changed paths, files it edited,
  finished todo items; against repeated calls and 40 calls without a write). Progress raises the cap by `task_cap_step` (3000000) up to `task_cap_ceiling` (24000000, never under
  `task_token_cap`) and the handoff note waits; no progress is the warning and the block as before, and the ceiling still ends a worker that keeps progressing. A follow-up sent to a worker after
  its final answer starts a fresh allowance. An `Estimate: N%` line in the brief sets the starting cap (N/15 of `task_token_cap`, in whole millions, from 4000000 up to the ceiling); when the
  last read of the subscription usage windows (OmO's `subscription-usage.json`, no network call) leaves under 25% (10%) in the 5h or 7d window, the step is halved (quartered), never under 1000000.
  Each growth and the stop is one line (`[dotz cap] ... spent, cap A -> B, signal`) the worker is told to copy to the end of its final answer: that answer is the only channel to the parent.
  An OmO task worker whose context passes `task_compact_tokens` (150000; 0 = off) at a turn end between tool steps compacts itself once per
  crossing (never on its final turn, never on the orchestrator or lanes) and carries on; the summary request counts toward the cap.
- *Owner thresholds*: a tool call that changes `orchestrator.rotate_tokens` or `lanes.compact_at` in `config.json` is undone
  unless one of the latest user messages names the new number (`300000`, `300k`, `30만`, `0.3M`); the tool result says so.
- *Loops*: the same tool call (or a 2-4 call cycle) repeated with unchanging results is blocked; after more ignored blocks a
  human is asked, a headless agent is told to stop. `repeat_block_threshold` (8) sets how many calls it takes.
- *Searches*: recursive grep/find/rg/du/ls -R of `/`, `~`, `~/Library` or with an unquoted shell expansion is blocked.
- *Budget gate*: a `task` call is blocked when the Anthropic 5h window would drop under `budget_margin_percent` (10) after the
  job's estimate (`budget_default_estimate_percent` 15, or an `Estimate: N%` line in the brief) until `/budget-ok`
  (`override_minutes`, 30). The 7d window is only shown. The usage data comes from `omp usage`, so without omp
there is no gate. `budget_gate: false` turns it off.
- *State*: spawned subagents, results and unapplied patches are kept per project (and session) under
  `<agent dir>/orchestrator-state` (`~/.omo/agent` on OmO; `ORCH_GUARD_STATE_DIR` overrides) and re-injected after a compaction or a new conversation.
- `/compact-switch provider/model[:thinking]` compacts on the current model (cache still warm, only above
  `switch_compact_min_tokens`, 50000) before switching. `/doctor [fix]` (and the `harness_doctor` tool) checks context,
  conversation file size, model vs default role, last rate limit, quota, open subagents/patches, guard health and orphaned omp RPC
  hosts; `/handover [note]` starts a fresh conversation with recent reports, git status and open subagents;
  `/token-audit [hours]` (and `harness_token_audit`) is the on-demand form of the token audit and writes
  `~/.dotz/logs/token-audit-session-YYYYMMDD.md`. `guard.harness_tools: false` leaves these out.
- *Owner rule, off by default*: `ask_before_expensive: true` with `expensive_models: ["fable", ":max", ":xhigh"]` (substring
  of a model selector; `:level` for a thinking level) blocks `task` subagents on those models and flags a main agent on one
  until `/fable-ok` or `DOTZ_OWNER_ASKED_FABLE=1` (set by the gateway for `owner_asked_for_fable` sessions); `/doctor` and the
  audit report them too.
- *Owner rule, off by default*: `no_api_key_accounts: ["<account>"]` names OmO subscription accounts whose tokens are not
  the owner's own; while OmO is pinned to one of them, no API-key fallback runs and API-key variables are stripped from what
  dotz spawns (`hub/apikey-policy.ts`).
- *Owner rule, API keys off by default*: `allow_api_key: true` lets API-key fallback entries run and API-key variables reach
  what dotz spawns. Missing, unreadable or anything but `true` keeps every API-key entry down (`down_reason: "api_key_off"`)
  and strips the key variables (fail closed, `hub/apikey-policy.ts`; read from the file on every check, no restart). The owner
  sets it on 모델 · 폴백 → API 키 사용: turning it on asks first, turning it off is one tap; the "API 키 사용 안 함(설정)" tag on
  a step opens the same explanation and switch. Route: `PUT /api/guard/allow-api-key`.
- Config: the `guard` object in `config.json`, every key optional (`enabled`, `max_brief_chars`, `max_fence_lines`,
  `max_output_chars`, `worker_answer_chars` 800, `worker_context_tokens` 400000, `budget_gate`, `budget_margin_percent`,
  `budget_default_estimate_percent`, `override_minutes`, `repeat_block_threshold`, `switch_compact_min_tokens`,
  `external_commands` (regex strings), `ask_before_expensive`, `expensive_models`, `no_api_key_accounts`, `allow_api_key`, `defer_to_installed`, `harness_tools`, `task_token_cap`, `task_compact_tokens`, `task_cap_grow`, `task_cap_step`, `task_cap_ceiling`).
- *Already installed copies*: the runtime lists no loaded extensions to an extension, so the guard looks for
  `<agent dir>/extensions/orchestrator-guard.ts` (and `harness-tools.ts` for the commands), unless discovery is
  switched off or the config disables it. When it exists, this copy leaves those hooks to it (the same hooks
  twice would double every block, steer and state write) and logs one warning per process; `/doctor` reports which copy
  is in effect. `guard.defer_to_installed: false` runs this copy anyway.

**Off-machine backup.** The nightly snapshot (a local git repo of `~/.dotz` rules, lessons, identity and settings) is
pushed to `backup.remote` when that key is set (off by default). Files that look like secrets are kept out of the commit,
and a push with secret-like content in its history is refused. A remote URL with embedded credentials is refused too.
Failures go to the hub log and to the owner at most once a day.

**Harness update.** At `omp_update.at` (default `"04:20"`) the gateway checks the harness dotz runs on. OmO: `omo --version`
against the `omo-ai` version npm calls latest (the senpi engine moves with it). omp: `omp update --check`. `omp_update.mode`
(the key keeps its old name) is `"install"` by default: `bun add -g omo-ai@latest` (omp: `omp update`), a check that the
harness reports the new version, one worklog line, then one gateway restart once everything is idle. A failed install keeps
the old version and posts an issue with a choice block to the alert conversation. `"check"` only posts one worklog line per
new version; `"off"` disables the job. Installs managed by another program are skipped. `bun hub/update.ts --check-now`
prints what is pending without installing.

## Web app screens

The web app is a phone-first messenger plus status screens.

- *Chat*: a chat list (the orchestrator first, then projects by latest message). Read positions live on the server, unread
  counts and a "새 메시지" divider come from them. A setting picks what the chat tab opens on return (last conversation,
  default, or the main chat). Sessions open as a conversation (대화) with a 로그 보기 switch; session cards show the last report.
- *알림 / 작업내역 / 모니터링*: the bell panel and the 홈 cards group every worklog, alert, session result, watch and
  schedule post (`notices.json`, 300 cap) under 전체 / 알림 / 작업내역 / 모니터링 tabs with their own unread counts. A notice
  links to its source message; swipe it away to dismiss. The 모니터링 screen lists each watch and schedule with last run, result
  and next run (`GET /api/monitors`), and watches and schedules can be paused. Nightly and watch issues report with a choice block.
- *Decisions*: choice buttons appear only on messages marked `[ask]`; answering by button gets a short quiet reply. A pending
  decision (toast, push or notice) opens only the bottom decision sheet over the current screen.
- *Send approval*: every outgoing message (mail, SNS comment, reply or post, chat message) asks through one shared `[ask]`
  format (`hub/draft-approval.ts`). The web opens a bottom sheet with the draft and 보내기 / 고치기 / 보내지 않기, plus 답장 안 함 on a draft that
  answers a received mail, comment or KakaoTalk room (보내지 않기 leaves the item 답장 필요, 답장 안 함 closes it); nothing is sent before 보내기.
- *Usage screen*: per-provider limits and windows, the Claude account in use with aliases (`/account`, `GET/PUT /api/accounts`),
  and the monthly API spend limit set on the Anthropic platform console: `$ spent / $ limit`, the percentage and the reset
  (`hub/api-budget.ts`). No API exposes the console limit (the Spend Limits API is Claude Enterprise only), so the limit is a
  per-install setting (settings -> API 월 한도, `GET/PUT /api/api-budget`, `api_budget.monthly_usd` in `config.json`). The spend
  comes from the Admin API cost report (cached 10 minutes) when an admin key is stored as `secrets/anthropic-admin-key`
  (console -> Settings -> Admin keys -> create; paste it in the same settings dialog; stored mode 600, never shown again).
  Without it the card shows dotz's own month-to-date API spend (recorded tokens x model prices), labeled as an estimate.

**Several gateways on one tailnet.** With two or more dotz gateways of the same Tailscale login, the top bar shows a computer
chip; its sheet lists them with a connection pill and each one's unread and open-decision counts, and choosing one opens
that gateway (the same screen where it exists). `hub/peers.ts` finds them through `tailscale status --json`, probing each
online node of your own login on the gateway's own port and `web.peer_ports` (default 8443, 8445, 8444) for a dotz manifest,
cached 60 s. `web.peers` adds URLs by hand, `web.peer_discovery: false` turns discovery off, and `web.machine_name` names the
computer (default derived from its hostname; peers learn it from `GET /api/peer-info`). The other gateway checks your tailnet
identity against its own allow-list, so each machine must allow your login.

**File snapshot retention.** A `[file]` attachment is copied into `~/.dotz/files/<sha256>/` when the message is sent, so the chip opens
after the original is gone, whoever sent it (the orchestrator, a lane, a conversation session, a worker) and wherever it lives (a
worktree, `/tmp`, or a result-type file such as an image, document or page in a data-dir sub folder like `logs/`; config, `.json`/`.jsonl`
records and the accounts, sessions, state and secrets folders stay shut). The same copy rides along as the Discord attachment. An older
message's file is copied the first time it is opened while the original still exists. Copies are not kept forever: a copy nobody
opened or sent again for `web.snapshot_keep_days` days (default 90)
is deleted, and while `files/` is over `web.snapshot_max_total_mb` (default 1024) the least recently used copies go first (the newest
one stays). Opening a chip refreshes the copy's last use (its file mtime). `web.snapshot_max_mb` (default 200) still skips larger files.
The sweep is one async directory scan at the first data cleanup after the start, then every hour, and right after a write that passes
the cap. It touches only `files/<sha>/` folders (never `uploads/`). A chip whose copy and original are both gone says "원본이 지워졌어요".
Changing these keys needs a gateway restart.

*Push with several gateways.* Each device (a phone, a laptop: one browser or one installed app) gets each notice once, whichever gateway
made it. The web app gives its device an id and hands it on when you open another computer from the computer chip, so that device's
subscriptions on every gateway count as one (`hub/push.ts`). The gateway that made the notice picks one subscription per device: the
installed app's, on any gateway, else a browser's; the other gateways deliver it through `POST /api/push/relay` (discovered peers only,
behind the same tailnet check), titled "<computer> · ...", and tapping it opens the app on that computer's view. A gateway that does not
answer is skipped; a relayed notice is never relayed again. The installed app is a device's only channel: when it subscribes it tells every
gateway, which remove that device's browser subscriptions (and refuse new ones), so a device never gets both. Settings -> 앱 · 알림 then lists
one switch per gateway (`GET/PUT /api/push/gateways`, the same list on any gateway's page of the device): the switch is kept by the gateway that
makes the notices (`push-devices.json` in its data dir, per device id, set on that gateway through the peer route `/api/push/device`), so off means
that gateway's notices do not reach the device at all. Install the app from one gateway only.

*Toasts across gateways.* While you look at computer B's web, a new notice on computer A still toasts there, labeled "<A> · ..."; the
tap opens A's item (a question opens its sheet). B's hub follows each peer's `GET /api/events` and forwards `peer_notice` / `peer_counts`
frames into its own stream (`hub/peer-stream.ts`), so the page talks to its own origin only; the computer chip's counts update live. A visible
page quiets its device's push on every gateway (`/api/push/presence` is forwarded by device id), so the toast and the push never both fire.

## Integrations (off until you ask)

Shipped integrations are off after install. Ask the orchestrator ("유튜브·인스타 연결해줘") and it runs the
feature's setup, keeps one progress message updated, does the computer steps itself (permission panes, switches, Allow prompts, app restarts), asks you only for what a person
must do (passwords, 2FA and device codes, a Mac password or Touch ID sheet)
and resumes where it stopped if run again. Nothing is posted or sent without your approval.

- *YouTube / Instagram* (`features/youtube-instagram/`): upload, scheduled posts, comment replies and channel stats. Setup
  runs through a background browser (Aside) and reads verification codes from Messages. Uploads are idempotent, a YouTube quota
  stop waits until the quota resets, and nothing is published, replied or edited before you pick it in an `[ask]`.
- *Webmail without an API* (`features/webmail-no-api/`): a generic watch for webmail that has no API, also set up on request.

## Feature folders (shipped and personal)

One feature = one folder `<id>/` (`<id>` is `[a-z0-9-]`, up to 40 chars) in one of two roots:

- **Shipped** (`features/` in this repo): features that come with dotz for every user. Only generic, owner-neutral
  content belongs here.
- **Personal** (`<DATA_DIR>/features/`): this owner's own rules (which machine handles mail, browser habits, …). A
  personal folder with the same `<id>` replaces the shipped one, so a user turns a shipped feature off or changes it by
  copying it into the personal root and editing the copy.

The gateway and the dotz extension read both roots at runtime (cached by file mtime). A malformed folder is skipped and
the reason is written to `hub.log` (and returned as `skipped_dirs` by `GET /api/features`). `GET /api/features` marks
every feature, folder or not, as `origin: "shipped" | "personal"`. The web UI shows that distinction (배포용/개인용 tags,
the 출처 filter in the 기능 목록) only with `ui.origin_view` (see below).

Each feature also carries a `summary`: its text as two short lines in the identity's main language (the cards show it, with the original in the tooltip). Summaries are cached in `<DATA_DIR>/cache/card-summaries.json` (keyed by language and text, entries no longer used are dropped on rewrite) and filled in the background by `hub/summaries.ts`, one small tiny-model call per batch of ~40 new or changed texts; texts already short and in the language cost no call, and on a failed call the original is shown and the fill retries with backoff.

`feature.md` starts with a frontmatter block, then the body:

```
---
name: Short name
what: One line saying what it does
trigger: 도구 실행 직전      # one of TRIGGERS in hub/featuredirs.ts (same list as the 기능 목록 filter)
stage: guard                 # a harness node id (an unknown id is shown under "rules")
enabled: true                # optional, default true
applies_to: all              # optional: orchestrator | lanes | workers | all (default all)
deny:                        # optional, one "- <regex> | <reason>" per line
  - curl\b.*evil\.example | evil.example is off limits
---
Advisory text. It is appended to the owner rules in the orchestrator prompt (and after compaction) and to the lane
brief footer, one `### <name>` heading per feature, cut at 12,000 characters like RULES.md.
```

- **Advisory**: the body only. The model is asked to follow it. Disabled features are not injected. `applies_to`
  picks the audience (`workers`-only text reaches the session footer with a note to pass it on in subagent briefs).
- **Enforced** (the feature shows as enforced; a feature with a body and enforcement shows both parts):
  `deny` lines block bash commands exactly like the RULES.md `- deny:` lines (orchestrator, sessions, their subagents; also
  `POST /api/watches` commands); `watch.json` (one entry in the shape `POST /api/watches` takes) is added through the
  same `addWatch` at gateway start, and removed when the feature is disabled (at the next start if the folder is flipped later).
- `schedule.json` (one schedule) is recognised but not run yet: the schedule store has no stable id to de-duplicate on restart.
- `GET /api/features` lists each folder under the form "기능 폴더" (plus one entry per deny line). The 구성 tab turns a
  switch into a request to the main orchestrator, which flips `enabled` in that `feature.md`. Deny changes apply at once,
  prompt text from the next conversation or after compaction.

## API additions

All behind the same auth as the rest of `/api`.

- `GET /api/models`, `PUT /api/models {target: "orchestrator"|"lanes"|"workers"|"lane:<name>", model?, thinking?, force?}`; `GET /api/models` also carries `fallbacks: {max, orchestrator|lanes|workers: {chain: [entry + used?/down?], hub_driven, active: [model ids answering now]}}`; `PUT /api/fallbacks {target: "orchestrator"|"lanes"|"workers", chain: [model | {model, when?, cap?, revert?, key_file?}]}` replaces one chain (validated against the model catalog; applies at the next process start)
- Agent runtime selection (설정 > 실행 하네스): `GET /api/runtimes` -> `{current: {orchestrator, lanes}, pending: {orchestrator, lanes}, restart_needed, checklist, runtimes: [{id, label, installed, version?, path?, hasAdapter, usable, reason?, roles, pending_roles, login: {checked, ready, accounts, command}, limits: {items, item_s, worker_s, max_min}, report: {at, version, verdict, counts}|null, state, switchable, refusal}]}`
  for `omo`, `omp`, `claude`, `codex` (`?refresh=1` re-detects); `GET /api/runtimes/<id>` -> `{report, state}` (full last report
  and the running check's progress); `POST /api/runtimes/<id>/verify {real: true}` starts the compatibility check in the background (each run starts ~14 paid
  conversations, so without `real: true` it answers 400 with the last report; probe processes outside a check need `DOTZ_E2E=1`; 202, poll the
  GET; progress also streams as `{kind: "runtime_check"}` on `/api/events`); `POST /api/runtimes/<id>/use {roles?: ["orchestrator","lanes"]}`
  writes `orchestrator.runtime` / `lanes.runtime` to `config.json` and answers 409 with `{error}` when the runtime is not installed or has no
  dotz adapter, is not signed in (`login.checked && !login.ready`; read fresh with `omo auth check`, `omp auth export` or `claude auth status`, never printed or stored), has no report, its verdict is `blocked`, or the report was made for another version. `omo` (the default) needs no check report but needs its login, and `omp` needs a passing real check like the others (a report with a `blocked` verdict, or one made for another version, refuses it). `current` is what the running gateway's processes use, `pending` what `config.json` names (the switch writes only the file): the change applies when the gateway restarts (`POST /api/update/restart`), `restart_needed` says they differ.
  `GET /api/runtimes/<id>/login` -> `{id, checked, ready, accounts, command}` (a fresh read; `command` is what signs in, to type in the terminal), and `POST .../verify` answers 409 `{login_required: true, error, command}` before any paid session starts when the runtime is signed out. `limits` are the bounds the check runs with: `items` probes, `item_s` seconds each (`DOTZ_VERIFY_TIMEOUT_MS`, default 90 s), `worker_s` for the `workers_*` items, `max_min` minutes in all in the worst case.
  The check (`hub/runtime/verify.ts`) runs the adapter's probes for 14 items (15 on omp, which adds `user_isolation`; core: `turn`, `model_effort`, `resume`, `usage_report`,
  `deny_lines`); a failing core item blocks the switch, a failing non-core item is `adapted` (the hub substitutes, e.g. handover from the
  saved conversation, own compaction timing, hub-side deny re-check, own model fallback) or `disabled` (dotz tools, subagent spawn, isolated
  patches, tool intent are turned off for that runtime). The last report per runtime is `<data>/runtime-checks/<id>.json`, the probe
  log `<id>.log`. The hub drives every fallback chain on OmO (see below); on omp it drives a chain with conditions, caps, revert or
  API-key entries and leaves a chain of bare models to omp; on Claude Code the models go as a plain `--fallback-model` list.

**Runtime differences.** OmO is the default; the first bullets say how dotz runs on it, the last ones what changes
when omp is selected. What dotz and an omp harness installed next to it rely on from each other is in docs/omp-harness.md.
- *Fallback chain*: OmO runs with `--no-model-fallback` (its own chain would follow the owner's global OmO settings, and the
  per-process RPC override is refused on a resumed conversation). The hub drives every OmO chain itself: on a usage limit or
  provider error it restarts the process on the same conversation with the next entry (bare entries go back to the primary once
  it is usable again), logs `모델 폴백: … → …` and, for the orchestrator, alerts the owner. API-key entries start on the entry's
  base model and switch to the key provider the dotz extension registers (`pi.registerProvider`; not yet
  exercised live on OmO). Probe: `fallback_chain`.
- *API keys while a shared account is pinned* (hub/apikey-policy.ts): while OmO's subscription pin names an account that
  is on the no-API-key list (an account whose tokens are not the owner's own), no API-key entry runs and key variables are
  stripped from spawns. The owner's temporary lift is
  `~/.dotz/api-allow-while-pinned` holding an expiry in epoch seconds: before it keys are allowed under the pin, at it the
  ban is back by itself. Remove the lift early with `rm ~/.dotz/api-allow-while-pinned` (read on every check, no restart).
- *Subagent patch review*: the guard runs on OmO task calls (`prompt` / `tasks[].prompt`): the brief rules apply, a writing subagent
  in a git repo is made `isolated: true, apply: false, merge: "patch"` (read-only agents such as explore/librarian run in
  place), the completion's `isolation: retained via … -> <root.patch>` line is kept as `<id>.patch`, and `git apply` of a patch
  (in an OmO `eval` cell or bash) is refused until the patch was read. A repo OmO reports `isolation_unavailable` for (e.g. over
  its snapshot budget) gets in-place subagents, and so does the dotz data folder (`~/.dotz` is a git repo only for the
  settings snapshot); in-place workers are sent `isolated: false` so an omo.json `task.isolation.enabled` does not isolate
  them anyway. A worker that still cannot start says why in Korean in its conversation. Probe: `workers_isolated_patch`.
- *Session subagent model*: OmO task subagents take their model from OmO's categories (`omo.json`), so each session spawn writes
  `profiles.dotz-workers-<model>` into `~/.omo/omo.json` (every category on the session's subagent model, then
  `models.workers.fallback`) and starts the session with `OMO_PROFILE` naming it; the owner's own OmO runs, which set no
  profile, keep their categories. The file is the one OmO reads: `~/.omo/omo.jsonc` when it exists (edited in place, the
  owner's comments kept), else `omo.json`.
- *Orchestrator subagent model*: the orchestrator's own task subagents (work it defers from a mail, monitor or main
  conversation) run on the orchestrator's live model and effort, not the subagent model: `profiles.dotz-orchestrator-workers`
  puts every category on it (rewritten when the model switches), and the guard pins `model` on a subagent_type call (OmO
  refuses a model beside a category). Reply drafts alone use the reply model. The conversation's work line names the model.
- *Memory*: OmO's memory is turned off for dotz agents; durable facts go to RULES.md / LESSONS.md / state.json (MODE.md).
- *Needs the `omp` binary on any runtime*: the budget gate on spawns and the Anthropic quota numbers (`omp usage`), the
  provider list, API keys, login and logout (`omp auth`, `omp login`, `omp auth-broker`; below), the nightly
  `omp worktree` cleanup, the orphaned omp RPC host reaper and the omp update check. Without omp installed they see
  nothing (the budget gate does not gate). On OmO the Anthropic account a role runs on is read from OmO's account pool.
- *When the runtime is omp*: omp starts with `--no-extensions --extension dotz`, so only the dotz extension loads (not the
  one linked into `~/.omp/agent/extensions/dotz`, which serves the owner's own omp terminals). Each session start or resume
  writes `~/.dotz/lanes/<name>/omp-overlay.yml` and starts omp with `--config=<that file>` (the orchestrator gets
  `omp-orchestrator-overlay.yml`). The overlay turns off the owner's user-level `AGENTS.md`, `RULES.md`, rules and slash commands (in the omp agent
  folder, `~/.agent` and `~/.agents`, except a name the repo defines in its own `.agent`, `.agents` or `.omp` folder), skills, managed skills
  (`<agent folder>/managed-skills`, provider `omp-managed`), task agents (`task.disabledAgents`), the MCP servers of the agent folder's
  `mcp.json` and `.mcp.json` (`mcp:<name>`; a name the repo's `.omp/mcp.json` or `.omp/.mcp.json` defines too stays on, since omp 19.4.1
  runs the repo's server over the owner's, while a same-named server of the repo's `.mcp.json` stays off with the owner's, since omp
  runs the owner's in its place), the owner's `workspace.additionalDirectories` (an empty list, or the payload folder in a coding lane), marketplace plugins (`~/.omp/plugins`: their skills, commands, task agents and MCP servers;
  provider `claude-plugins`, which also drops a plugin the repo installed at project scope), the extra context files of the owner's
  `config.yml` (`contextFiles.extra: []`), the advisor and omp's memory; the repo's own `AGENTS.md`, rules, commands and skills stay. omp 19.4.1 replaces a list across its config layers, so each list the overlay sets (`disabledProviders`, `skills.customDirectories`, `workspace.additionalDirectories`, `contextFiles.extra`, `task.disabledAgents`) also carries the entries of the repo's `.omp/config.yml`, and `disabledProviders` those of the owner's `config.yml` too. `disabledExtensions` is the exception: it stays dotz's list alone, so a file in the repo cannot switch off a rule of the coding harness. Without a
  `SYSTEM.md` or `SYSTEM_TEMPLATE.md` in the repo's `.omp`, `.agent` or `.agents`, omp starts with an empty `--system-prompt`, so the
  owner's `SYSTEM.md` (agent folder, `~/.agent`) no longer replaces omp's prompt; a repo that has one keeps it, since omp takes the
  project's file first. Like omp, dotz looks for it from the working directory up to the git root (outside a repo further up), never in the home folder itself, whose `.agent`/`.agents` files are the owner's. Under the
  API-key ban the key variables are set to a blank value instead of being removed: omp 19 fills an unset or empty variable from
  `<agent folder>/.env`, `~/.omp/.env` and `~/.env` at startup, so a key in one of them was billed ahead of the login; a blank key reads
  as none and the login applies. Those variables are a single space inside the session and its tool commands, so a script there that
  tests them for being set (`[ -n "$ANTHROPIC_API_KEY" ]`, `if (process.env.ANTHROPIC_API_KEY)`) sees a key that fails; test for a
  non-blank value instead. Two user-level sources have no switch and still reach a dotz omp session: prompt templates
  (`<agent folder>/prompts/*.md`, run as `/<name>`), and those `.env` files, which fill any other unset variable of the process and of
  its tool commands. It sets `modelRoles.task` plus
  `task.agentModelOverrides` for `task`, `scout` and `sonic` (`@task`, or `@lookup` for the lookup agents),
  `retry.fallbackChains` for a chain of bare models, keyed by the exact primary model and by role `task` for subagents
  (omp walks it itself; the hub drives chains with conditions, caps, revert or API keys), and
  `compaction.keepRecentTokens` (`keep_recent`; for a session also `compaction.modelThresholds` `f<compact_at>`).
  omp has `supportsPerMessageEffort=false` for anthropic, which is behind the force rule.
  - *Memory*: there is no `retain` or `recall` tool; as on OmO, durable facts go to RULES.md / LESSONS.md / state.json / `~/.dotz/memory`.
  - *Context*: the orchestrator compacts in place, like OmO, and a handover after a rotation carries its last compaction summary. A failed compaction restarts the process on the same conversation.
  - *Contract*: the identity and MODE of the orchestrator and of a conversation session (cut to the quick-chat sections for a light one) go in omp's system prompt, after the steer-mark rule (`--append-system-prompt`; `hub/orchestrator-parts.ts` modeContract, switched by the runtime's `caps.modeInSystem`), not in the first prompt, which keeps its `[dotz gateway] You are` line, owner rules, lessons, memory and state. A compaction leaves the system prompt alone, so the text re-read after it (`dotz-mode`) leaves identity and MODE out (the extension reads `DOTZ_MODE_IN_SYSTEM=1`, which the hub sets on that process). A resume builds the system prompt again from the files: after an edit of `MODE.md` or `IDENTITY.md` that one turn writes the prompt cache again. OmO and Claude Code keep both in the first prompt; lanes and subagents are unchanged.
  - *Subagents*: they get the worker set without the gateway tools: the guard's worker checks (repeat loop, broad search, quick chat, limit stop; no compaction wrap-up, which would clash with the task cap), output cap, short cache and `dotz_recall`. The gateway tools are registered inactive in a subagent, so they are not in its prompt, and a call is refused as a backstop. Stop clears the message queue.
  - *Background workers*: a `task` spawn is an omp background job: the turn ends at once and the result wakes the session later (`async-result`). The hub reads them from omp's frames instead of OmO's task store (`hub/runtime/omp.ts` `workers_spawned`/`workers_done`, `hub/bgwork-omp.ts`): they are listed on the work rows, 중단 sends `cancel_subagent` to the process that owns them, and a `[later]` answer links to them. A background shell or eval job is a worker the same way (spawned under its job id, done at its `async-result`), and a `write agent://<name>` that omp receipts as `injected` (a running worker took it) is `workers_steered`, as `woken` (an ended worker started a new run) is `workers_spawned` under the new run's key. The orchestrator and a conversation session count as busy for a restart or a park while one runs or omp says background work can still wake them (`awaitingAsync`, until `session_settled`); a lane counts as busy while one runs, and reports one with no progress past the stall bound. A result turn runs at the effort its worker was spawned at (`extension/effort-bound.ts`, switched in the `context` hook because omp fires no `before_agent_start` for a wake). A worker a crash or kill cut off is read from the session file (`hub/omp-deadwork.ts`: spawned or woken, no result after it, its process gone) and the resume sweeps name it as they name OmO's, once per death; a lane whose worker's transcript ends on a transient provider error is resumed like OmO's (`hub/lanereconnect.ts`). The session resume sweep also reads an omp session file whose process is gone (`hub/omp-turn.ts`): a last row that is a user message, a tool result, an assistant message that called a tool, or a worker's result no assistant answered is a cut turn and wakes the conversation or main (the same 3 wakes, then one message to the owner); a file that ends on an answer, or that is older than 48 hours, wakes nothing. A message that reaches a conversation between its park and the exit of its process starts the session again (`hub/convsessions-end.ts`). Deleting a mail, or a project whose channel has no working conversation, stops that conversation's process and removes its state directory under `conv-sessions` (`convs.remove`); the runtime's own session transcript is kept.
    - A job only `awaitingAsync` reports (a `timeout: 0` shell, a service, a monitor) is listed as "background jobs", not workers. It holds a gateway restart and a park for as long as it runs: `hub/restart.ts` alerts at its cap and never kills, so the owner decides. An in-process restart or rotation of one session (a model change, a pause ending, a fresh start) waits for the workers at most 30 minutes (`hub/worker-hold.ts`), then goes ahead and cuts them.
  - *Gaps*: no per-session Claude account pin: omp rotates the signed-in accounts itself, so the accounts screen's pin, rule and order requests answer 409 `pin_unavailable` and the screen says so. No abort-compaction (omp 18.22.0 `abort` waits for a running compaction to end), so no compaction ahead of time and no nightly compact-then-rotate; a compaction that does not end in 25 minutes restarts the process on the same conversation. The orchestrator's model switch restarts the process on the same conversation instead of switching live when its workers' model changes with it, since omp fixes the task model at start. A session restart or rotation the owner asks for while its omp subagents run is refused with their names; any other waits for them up to the worker hold. The owner's prompt templates and `.env` files still reach dotz omp sessions (see "When the runtime is omp" above). omp chooses a fallback chain by exact model id, then `provider/*`, then role, so a hub-driven orchestrator's workers on its own model run without an omp fallback (the process's key is empty there and one key cannot carry a second chain for the same model; a lane whose worker model equals its model is the same); OmO walks the worker profile's model list.
  - *Shared worktrees*: with any role on omp the hourly worktree cleanup runs (`hub/hygiene.ts`, first pass 2 minutes after start). It removes what `omp worktree list --json` marks with an `orphanReason` under `~/.omp/wt` and nobody touched for an hour: a task-isolation folder whose owner process (the pid in its `.omp-isolation-owner.json`) is gone, a checkout whose parent repo is gone or no longer tracks it, an empty or unrecognizable folder. That folder is shared with the owner's own omp sessions: an isolation folder stays while the omp process that made it runs, even after its task ended, and once that session exits or restarts its folders idle for an hour go too. A checkout its repo still tracks is never touched. A sandbox gateway beside the install sets `DOTZ_SHARED_CLEANUP=off`.
  - *Harness done gate (by mode)*: a lane runs in a mode, `coding` (code in a git repo) or `assistant` (everything else). An omp lane in coding mode loads the whole dotz-core coding harness that dotz installed in `<data dir>/dotz-core` (never the omp agent folder): its done-gate, orchestrator-guard and harness-tools extensions right after the dotz extension (`--no-extensions` stays), then that folder itself for its rules (and agents if present), and its AGENTS.md (and skills if present) through the overlay; an assistant lane loads none of it. The harness loads when `lanes.harness_gate` in `config.json` is not `false` (missing means on) and the payload is installed (`extensions/done-gate.ts` and `harness/gate/bootstrap.ts` are in it, for Claude Code the plugin manifest and hook list, and for agy `adapters/agy/plugin.json` and `adapters/agy/hooks.json`); without it the lane starts with the dotz extension alone, and the hub logs one line only when the setting is explicitly `true`. Optional `lanes.gate_rules` toggles (`no_comments`, `strict_forms`, `mistakes`, all off by default) forward `DONE_GATE_NO_COMMENTS=1`, `DONE_GATE_STRICT_FORMS=1`, and `DONE_GATE_MISTAKES=1` into coding-lane environments. The mode is set once at launch and kept in `lane.json` (`mode`, also on each lane of `/api/state` and `GET /api/lanes`): the `mode` the launch asked for, else `coding` when the lane got a git worktree, else `assistant`; a `lane.json` without the field reads by that same rule from its worktree. `dotz_lane` action `mode` (`POST /api/lanes/<name>/mode {mode}`) changes it and restarts the lane: omp on its session; Claude Code and agy, which keep the system prompt or gemini folder a conversation started with, continue in a fresh conversation whose first prompt carries a handover (recent exchanges, brief, last report) whenever the harness differs from the one the conversation started with (`harnessSession` in `lane.json`, recorded with the fresh conversation's session when its process names it, so a park, a gateway restart or a failed start before that leaves the previous conversation as it was and the next start moves again, and the handover goes with the fresh conversation's first prompt and is kept until a turn of that process starts, so a process that dies before reading it does not lose it: a mode switch, `lanes.harness_gate` or the payload changed, or a coding lane's conversation from before the harness; one log line); a runtime other than omp, Claude Code and agy refuses it. A fresh lane session in its own worktree that has no `.omp/gate.json` first runs `bun <bootstrap.ts> <worktree>` with the payload folder as `HARNESS_AGENT_HOME` (killed after 100 s, its output goes to the hub log, the lane starts whatever it did): the process starts at once and the first prompt waits for the script, so the gate finds its gate file, or the record that no check passes, from the first turn. `/.omp/gate.json` and `/.omp/lint/` go into the repo's `info/exclude` unless HEAD tracks them, so a lane never commits them. A resumed or restarted session and a lane that runs in place (no worktree) are not bootstrapped; another runtime (OmO never loads the harness) and the orchestrator and conversation processes are left alone. A Claude Code lane in coding mode runs as stock Claude Code plus the same payload, which is also a Claude Code plugin (`.claude-plugin/plugin.json`, hooks in `adapters/claude/hooks.json`): `--setting-sources project,local` and `--strict-mcp-config` leave out everything of the owner's `~/.claude` (user `CLAUDE.md`, user settings with their hooks, `env` and `apiKeyHelper`, user plugins, skills and MCP servers) while the CLI login keeps working and the repo's own `.claude/settings.json` and `.claude/settings.local.json` still load; `--plugin-dir <payload>` loads the payload's hooks (guard, Bash outcomes, done gate) and any bundled skills/agents, whose state goes under `<payload>/claude-hooks/`; the payload's `AGENTS.md` and `rules/harness-rules.md` (without frontmatter) go in through `--append-system-prompt-file` from `<lane dir>/claude-harness-instructions.md`; dotz's own deny hook (`--settings`) and MCP server (`--mcp-config`) stay; the gateway's bun goes first on `PATH` for the hook commands. The same `--settings` file sets `enabledPlugins: {"dotz-core@inline": true}`, so a repo's `.claude/settings*.json`, which the lane can write, cannot switch the payload off; `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` keeps the owner's auto-memory (`~/.claude/projects/<repo>/memory/`) from being read or written. Not loaded, and possibly a surprise: the repo's own `.mcp.json` servers (`--strict-mcp-config`) and the owner's auto-memory. When the payload ships `skills/`, the instructions file ends with a note mapping `skill://<name>` to `<payload>/skills/<name>/SKILL.md`, read with the file tool (agy's `rules/AGENTS.md` has the same note); when it ships `agents/`, the sync writes Claude Code copies to `adapters/claude/agents/` (Claude Code tool names, no omp `model` role), the only ones the generated manifest lists, so the omp originals in `agents/` stay for omp. Only the CLI's own login authenticates such a lane: when the user settings Claude Code reads (`$CLAUDE_CONFIG_DIR/settings.json` when that variable is set, else `~/.claude/settings.json`) set `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`, `forceLoginMethod` or an `env` entry that carries the login, the endpoint or the TLS path (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_BEDROCK_*`, `ANTHROPIC_VERTEX_*`, `ANTHROPIC_FOUNDRY_*`, the AWS access key, secret, session token, region and Bedrock bearer token, `AWS_PROFILE` beside `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_*`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_CLIENT_*`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `HTTP(S)_PROXY`, `NO_PROXY` or `ALL_PROXY`; a model pick such as `ANTHROPIC_MODEL` does not count, since dotz passes `--model`) (read only, at each lane start, values never copied), the coding lane starts exactly as before the harness, without isolation flags or payload, and the hub logs `lane <name> starts without the coding harness, as before it: <file>: <keys>; remove them from that file, ...`. dotz writes nothing into `~/.claude`; the CLI still keeps its session files there as for any session. An assistant Claude Code lane, the orchestrator and conversation sessions start exactly as before, with the owner's setup (less a `HARNESS_AGENT_HOME` or `DOTZ_CODING_HARNESS` the gateway itself inherited, as on omp and agy). An agy lane in coding mode runs as stock agy plus the same payload (`hub/runtime/agy-home.ts`): `agy acp --dangerously-skip-permissions --gemini-dir <lane dir>/agy`, a gemini folder of that lane alone, so none of the owner's `~/.gemini` plugins, rules, skills or settings load (nor the skills of `~/.agents/skills`: a session started with its own `--gemini-dir` does not list them, checked on agy 1.5.22) while the login, kept in the keychain, keeps working; agy keeps that conversation, its logs and plugin data there too. dotz writes two plugins into `<lane dir>/agy/config/plugins/` at every start and nothing else (removing any legacy `harness-foundation` directory): its deny plugin, and `dotz-core`, built from the payload's agy adapter: its manifest, a `hooks.json` whose commands run the payload's own `adapters/agy/hooks/*.ts` with the gateway's bun and `PLUGIN_ROOT`, `PLUGIN_DATA` and `HARNESS_AGENT_HOME` inside that folder (state under `antigravity-cli/plugin_data/dotz-core/`), the payload's `AGENTS.md` and `rules/harness-rules.md` (without frontmatter) as the always-on `rules/AGENTS.md`, plus `skills` linked to the payload's and each payload agent as an agy subagent (`subagent: true`, omp tool names mapped to agy's) when present. A payload without the agy adapter, or one whose hook command is not `bun ./hooks/<name>.ts`, refuses the start. A process that resumes a conversation keeps the folder the conversation was born in (read from its transcript path, the session the hub keeps) only when that folder is one dotz makes, `<data dir>/lanes/<name>/agy` or `<data dir>/runtime/agy`, compared by real path (`dotzOwned`; a data dir above `~/.gemini` does not make it dotz's); a conversation born anywhere else is the owner's whatever its spelling (a linked home, a changed `HOME`, a custom gemini folder) and its process starts exactly as before on agy's default folder, with nothing written to or deleted from that folder, for lanes, the orchestrator and conversation sessions alike. A coding lane whose conversation started without the harness moves to a fresh conversation with a handover (the mode rule above). agy 1.5.22 has no search or listing tool besides `run_command`, so an agent whose omp tools are `read, grep, glob` gets `read_file` only. When `~/.gemini/antigravity-cli/antigravity-oauth-token` exists (`fileLoginBlocked`, existence check only; never read), `agy.harnessBlocked()` falls back coding lanes to `~/.gemini` with the owner's login and without the coding harness (matching Claude Code's `harnessBlocked`), and `user_isolation` reports `disabled` with that cause when the isolated probe hits `-32000`; any other file-based login setup that hits `-32000` in a lane's folder fails its turns with a line saying so and that `lanes.harness_gate: false` runs coding lanes on `~/.gemini`. Every other agy process (assistant lanes on a new conversation, the orchestrator, conversation sessions) starts exactly as before on `~/.gemini`. Probe: `user_isolation` (omp, Claude Code and agy; for Claude Code it also fails when the init frame names an auto-memory path, when the payload's omp-format agent loads or its Claude Code agent does not, or when a `skill://` reference of a `disable-model-invocation` skill is not read from its file; for agy it fails when a plugin other than dotz's two and agy's built-ins loads, when either of those two does not, when a file of the owner's `~/.gemini` plugin data names the probe's conversation, or when the payload's hook did not run). The gate tells a dotz session by `DOTZ_RUNTIME`, which the omp adapter already sets; a coding lane's process also gets `HARNESS_AGENT_HOME` and `DOTZ_CODING_HARNESS`, both the payload folder. Modules: `hub/done-gate.ts`, `hub/dotz-core-install.ts`.
- `GET /api/context`: `{note, processes: [{name, kind, status, running, model, tokens, window, percent, compaction: {state, at, tokensBefore, error}}]}`
  for the orchestrator and every session; `POST /api/compact {target: "orchestrator"|"<lane>"}` compacts (or queues) one.
  The view also lists `models: [{model, used_by, window, window_default, compact_at, compact_at_default}]`;
  `PUT /api/context/model {model, window, compact_at}` stores one model's limits in config.json `context.models[<model id>]`
  (`null` resets to the default). A set `window` replaces the reported one; `compact_at` replaces `orchestrator.rotate_tokens` /
  `lanes.compact_at` for sessions on that model and applies from the next turn (omp/Claude Code sessions at their next start).
- `GET /api/activity?source=orchestrator|lane:<name>&limit=N`: in-memory ring (300) of what an agent conversation did; the
  same items stream on `/api/events` as `{kind: "activity", ...}` (live only, not in the inbox/outbox files).
- `GET /api/providers` -> `{providers: [{id, name, auth: "oauth"|"api_key"|"none", account?, masked?, models, in_use, can_login, can_logout, via: "omo"|"omp"}], addable: [{id, name, kind: "oauth"|"api_key"}], login_via: "omo"|"omp", harnesses: [{id, name, roles: ("orchestrator"|"lanes")[], kind: "store"} | {id, name, roles, kind: "own", login: {checked, ready, accounts, command}}]}`
  (`via` = the credential store the row is kept in; `login_via` = the store a web login or a saved key goes to; `harnesses` = the sections of the 계정 screen, in order: each harness a role runs on, then a store only the short one-shot calls read. A `store` harness (OmO, omp) keeps the provider rows whose `via` names it; an `own` harness (Claude Code, agy) signs in through its own CLI, and dotz only reads whether it is signed in. omp's `antigravity-cli` login is never offered or started.)
  (`addable` = providers the runtime supports that are not configured yet, plus signed-in logins that hold several accounts, marked `add_account`); `POST /api/providers {provider, key}` saves
  an API key, `DELETE /api/providers/<id>` removes only that saved key.
- `POST /api/providers/<id>/login` -> `{ok, login_id, url, needs_code, prompt?, instructions?}`;
  `POST /api/providers/<id>/login/complete {login_id, code}` -> `{ok, provider, status: "done"|"waiting", outcome?: "added"|"refreshed", account?, ...}`;
  `GET /api/providers/<id>/login?login_id=` -> `{status: "waiting"|"done"|"failed", error?, outcome?, account?}`;
  `DELETE /api/providers/<id>/login` cancels; `POST /api/providers/<id>/logout` -> `{ok}`.
- `GET /api/quota`: usage per provider and window (per-model windows such as the Fable one included);
  providers with credentials but no usage report are listed under `unavailable` with a plain reason. A Codex CLI login
  (`$CODEX_HOME/auth.json`) adds a `codex` card whose `resets: {held, usable, expires_at}` counts its 리셋권. The Anthropic card's
  `resets: {held, usable, expires_at, kinds: [{kind, left}], grant?: {id, kind}}` counts the account's Claude limit resets (oauth/usage
  `cedar_ember`, read with a Claude Code user-agent); absent when the token is expired or the account has none to show. When the assistant
  runs on omp the card is omp's login and the counts come from omp's `resetCredits` (`omp usage --json`); only omp's next credit
  (`nextCreditId`) is usable, and only when omp marks it usable.
- `GET /api/guard/allow-api-key` -> `{allow}`; `PUT /api/guard/allow-api-key {allow, confirm?}` writes `guard.allow_api_key` in
  config.json, keeping every other key. Owner only: a hub-token (agent) request is refused (403) and nothing is written. `allow: true`
  is refused (400, `confirm_required: true`) without `confirm: true`; `allow: false` needs no confirm; a non-boolean `allow` is 400.
- `POST /api/quota/reset-credit {account, confirm: true}`: spends one Codex 리셋권. Refused (400) without `confirm: true`; after a fresh
  read, refused (409) when the account changed, none is held or no limit is reached; one use at a time -> `{ok, outcome, left}`.
  With `{provider: "anthropic", account, grant_id, confirm: true}` it spends that Claude grant (`reset_rate_limits` on the account's
  organization, its id read from the account's Claude CLI dir); refused (400) without confirm or grant, (409) when the token is expired,
  the org id is unknown, or a fresh read shows the grant spent or not usable now. On omp the grant is spent with
  `omp usage reset anthropic/<credential id>` (id from a fresh `omp usage reset --json`, a bounded run with an argument list, no shell);
  the same 400 refusals, and 409 when the fresh read shows the grant spent, not omp's next credit or not usable; the account's usage is then read again.
- `POST /api/command {text}`, `POST /api/gateway/restart`, `POST /api/orchestrator/restart|abort`, `POST /api/lanes/<name>/restart|resume|abort`; `POST /api/lanes/<name>/mode {mode}` changes a lane's mode and restarts it (omp on its session, Claude Code and agy in a fresh conversation with a handover; answers `{ok, mode, applied}`, `applied` being `unchanged`, `next-start` for a stopped lane, or `restarting`); `POST /api/lanes {..., worker_model?, est?, mode?}` launches a session. `mode` is `coding` or `assistant` (anything else answers 400) and decides whether a lane loads the coding harness; left out, it is `coding` when the lane gets a git worktree and `assistant` otherwise. `est` is the job's expected use of the 5h window in percent (default 15; also read from an `Estimate: N%` line in the brief): the launch is refused when less than 10% of the 5h window would remain; the 7d window is shown in the message but never refuses. Fable and max/xhigh-effort models (`model`, `worker_model`) need `owner_asked_for_fable: true`. A lane whose own model or task-worker model is a Fable model the owner picked (a model picker, `/model`, or the lanes/workers defaults) counts as asked for the expensive-model guard.
- **구성 view** (`#harness`, nav item after 세션): the harness as a map of the main line (inputs -> gateway -> orchestrator -> sessions -> subagents): one big card per stage with one short label on each arrow, the inputs listed as rows on one card, and the support systems and prompt files of a stage as small status chips on its card ("함께 도는 것"; warn/err chips are tinted and counted on the card). Hovering or focusing a chip or card lights up and draws its connections; a click opens its description, live facts and editors. "자세히" (remembered in `localStorage`) switches to the full graph with every node and edge; on a phone the same stages are a vertical list. Built live from the running process and `~/.dotz`. The view writes nothing: every change (a setting, a RULES/LESSONS/IDENTITY edit, a 기능 목록 switch) is sent to the main orchestrator through `POST /api/message` as a "[구성 탭 수정 요청]" text (a setting: label, config path, current -> new, when it applies; a file: path, a compact line diff of the draft or only the changed line ranges when it is over 6000 characters, plus an optional note; a switch: `<name> 끄기/켜기 (<source>)`), and the orchestrator applies it. `GET /api/harness` -> `{nodes: [{id, kind, group, label, summary, desc, status?, facts, settings: [{key, label, value, type: "text"|"number"|"bool"|"select"|"model"|"effort", options?, editable, applies: "live"|"restart"|"next-turn", source, default?, pending?}], file?}], edges: [{from, to, label}]}` (`pending`: the stored value differs from what this process started with, so it applies after a gateway restart). `GET /api/harness/file/<name>` reads `RULES.md`, `LESSONS.md`, `identity/IDENTITY.md` and `MODE.md` (`{name, label, path, text, exists, editable, bytes, modified, applies, note, cap}`). Discord ids, tokens, ports and `web.allow_logins` are shown as "설정됨"/counts and are never editable from the tab. The map only reads the omp-side `orchestrator-guard` extension's presence; it does not edit it.

**`ui.origin_view`** (`config.json`, default `false`, read at start): a developer-facing switch for the 구성 view. Off,
the view and its requests are exactly as described above and the shipped product shows no shipped/personal distinction.
On, `GET /api/harness` adds `origin_view: true`, `data_dir`, and per node `origin: "shipped" | "personal"` (RULES,
LESSONS, IDENTITY and the omp subagent-guard extension are personal; MODE and the gateway's own systems are shipped),
`custom: [{key, label, value, default, unit?}]` (editable settings whose value differs from their default; only settings
that have a default) and, for a personal prompt file, `fileMeta: {bytes, modified}`. The web UI then marks every card,
chip and row that holds something of this user's with a small "내 설정" badge (stage cards add counts such as "바꾼 값 2 ·
내 기능 1"; personal features per stage come from `GET /api/features` `stage` + `origin`), shows a one-line legend in the
bar, adds a segmented 전체 | 커스텀만 (remembered in `localStorage`) next to 기능 보기 / 자세히 (커스텀만 lists, per stage, the
personal files and extensions, the changed settings as "label: value (기본 default)" and the personal features; on a phone
it is a list), shows the node's side and the default beside changed values in the sheet, shows the 배포용/개인용 tags and
출처 filter in the 기능 목록, and gives shipped feature folders a switch. Every request then carries a scope line right
after "[구성 탭 수정 요청]": `범위: 개인 (<~/.dotz path or config.json:key>)` or `범위: 배포 (<repo path>)`, and the same
tag sits next to each request button. config.json settings and RULES/LESSONS/IDENTITY are 개인; turning a shipped
feature folder off or on defaults to a personal override (`~/.dotz/features/<id>/` with the same id) and offers
"배포 파일 변경 요청" (`features/<id>/feature.md` in the repo, `범위: 배포`) as an explicit second choice.

**프로젝트 band** (always on, not behind `ui.origin_view`): below the main map the 구성 view lists every session that is tied to a
work channel or a home channel as one card per project, side by side (a horizontal scroll row; on a phone the cards stack
vertically). `GET /api/harness` carries them as `projects: [...]`, one per such session (`channels.json` `lanes`/`homes`; a session
with neither is not a project). Each entry has `id` (the session name), `name`, `status`, `channels: [{id, name, kind:
work|home|thread}]`, `cwd` (+ `repo`/`branch` for a worktree lane), `fields` = `{model, effort, worker_model, worker_effort,
runtime, fallback, worker_fallback}` where every field is `{value, source: "global"|"project", global?}` (`global` only
when the project differs; fallback values are `[{model, when?, cap?, revert?}]` read from `models.lanes.fallback` /
`models.workers.fallback`; `runtime` is the global `lanes.runtime`/`runtime`/omp unless the session state carries `runtime`),
`overrides` (how many fields differ), `files` (instruction files found in the session folder: `AGENTS.md`, `CLAUDE.md`,
`GEMINI.md`, `.cursorrules`, `CONVENTIONS.md`, `.github/copilot-instructions.md` and the entries of `.omp/`: name, size,
mtime, first heading only, never content), `setup` (the channel's purpose, login names and health, monitors, standing
behaviour with its term (`기한 없음` for one made before scopes); no `basis`, no secrets), `features` (skills under the folder's `.omp/skills`, `.claude/skills`,
`.agents/skills` and watches tied to the project's channels or folder), `deny` (the `- deny:` lines of the instruction
files' `## Blocked commands` section) and `map` (the project's own nodes and edges). A differing value is drawn like the 내 설정
marker (`--mine` badge "바뀜", global value struck through, → project value); an equal one is muted with "전역 기본".
Clicking a card opens the project's own map (its channels -> gateway -> orchestrator -> that session -> its subagents, the
instruction files and project-only features as chips on the session card), with a back button; the URL hash
`#harness/project/<id>` restores it on reload. Session model, effort, subagent model/effort and runtime are editable through
requests as on the main map. In the project view every request carries `범위: 프로젝트 (<channel name> · <cwd>)` and the
tag sits next to each request button, whether or not `ui.origin_view` is on.

Provider management calls the `omp` binary (see "Runtime differences"). The gateway keeps no credentials of its own:
API keys added through it go into omp's credential store
(`omp auth import`), sign-out removes the login or key there (`omp auth-broker logout <provider>`), and keys are shown
only masked (`sk-…a1b2`), never written to `config.json`, events or logs. omp processes read them from that store. Only API-key providers omp documents an env var for are accepted for `POST /api/providers`.

Sign-in (subscription/OAuth) runs `omp login <provider>` server-side with piped stdin: the gateway reads the authorize
URL from its output and returns it. If the browser that opens the URL runs on this machine, omp's own localhost
callback finishes the login (poll `GET .../login`). Anywhere else (a phone, say) the redirect to `localhost` fails, so
the owner pastes the authorization code or the whole redirect URL from the address bar; the gateway writes it as one
line to omp's stdin, which is exactly what the terminal prompt accepts, and waits up to 60 s for the result. Device-code
providers need no paste: `instructions` carries the code to enter and `status` flips to `done`. Providers whose sign-in
asks something first (an enterprise URL, an email) answer with `needs_code: true`, a `prompt` and possibly an empty
`url`; the answer goes through `complete` the same way, and `complete` then returns `status: "waiting"` with the next
step. The provider list comes from `omp auth-broker list`, not from this repo. One login at a time; it is killed after
10 minutes. Code, URL and process output are held in memory only and never logged or stored.

Logout runs `omp auth-broker logout <provider>` (deletes the provider's credentials from omp's store) and removes the
key saved through the gateway. Keys supplied through the gateway's own environment variables cannot be removed here.
Running processes keep their loaded token until they restart.

Throwaway runs stay off the live gateway (`hub/live-guard.ts`): a gateway on a temp data dir (or `DOTZ_DRY_RUN=1`) does not
connect to Discord, and an orchestrator or session process the live gateway did not start (its parent is not `hub.pid`), a runtime
probe, or a `DOTZ_DRY_RUN=1` run writes its gateway calls to `$TMPDIR/dotz-dry-run.jsonl` instead of sending them and may not
write into the live data dir. `DOTZ_ALLOW_LIVE=1` lets a deliberate end-to-end run through. A test points the gateway at a fake Discord with `DOTZ_DISCORD_API` (REST base URL) and `DOTZ_DISCORD_GATEWAY` (websocket URL, default `wss://gateway.discord.gg/?v=10&encoding=json`), and `DOTZ_TAILSCALE_BIN` (colon-separated, empty = none) replaces the tailscale lookup list. A second gateway run beside the owner's install (a sandbox with its own `DOTZ_DIR`) sets `DOTZ_SHARED_CLEANUP=off`, so it leaves what every gateway of the user shares alone: the omp worktree cleanup, the temp-session pruning of the OmO/omp session folders and the orphaned omp host reaper. The Claude account the orchestrator
and sessions run on is kept by `hub/account-sticky.ts` (switches and their reasons: `account-switches.jsonl`, usage screen). The owner
chooses it with `<data dir>/accounts/rules.json` (manual pick, time-window and usage rules, an own script; see
`hub/account-rules.ts`; decisions: `accounts/decisions.jsonl`). A switch needs no restart: the dotz extension asks
`POST /api/accounts/check` at the start of every turn (workers included) and pins the answer in its own process.

**Work ledger** (`hub/ledger.ts`, `hub/ledger-api.ts`, `hub/ledger-tick.ts`). What the owner must handle, in one file, `<data dir>/ledger.json` (mode 600, written whole and atomically; a broken file is moved aside, never overwritten). An item has `id`, `what` (up to 300 characters), `source` (`kind` conversation|mail, `ref`, `project`), `due` (local date `YYYY-MM-DD`), `next`, `state` (open|done|cancelled), `created`, `closed`, and `told` (`before`, `morning`: when the gateway told it). The agent fills it with the `dotz_ledger` tool (`action` add|list|done|cancel|edit; `list` takes `range: "week"` = due within 7 days, overdue ones and items with no due date, and `state: "all"`, and returns rows `what | next · source | due MM-DD | state` for a ```목록 block). The routes behind it: `GET /api/ledger?range=week&state=all`, `POST /api/ledger {what, due?, next?, mail?, project?}`, `PATCH /api/ledger/<id>` (`due` or `next` null clears it; a new `due` clears `told`, so the new date is told again), `POST /api/ledger/<id>/done` and `/cancel`. The route checks the fields (400); done, cancel and edit work on an open item only (409 otherwise, 404 for an unknown id). The deadline tick tells the owner without a model call: see docs/notifications.md.

**Lane request to main** (`hub/lane-handback.ts`, tool `dotz_main {text}`, route `POST /api/conv-sessions/main/send {text, from: "lane:<name>"}`). A lane (not its task workers) hands main work only main can do; main takes it as handed work from `lane:<name>` and its answer returns to the lane as a message. Only main is accepted as receiver; the turn that answer starts may not hand main work again (409). An owner's decision stays the lane's own `[ask]`.

**Stronger-model proposal** (`hub/escalate.ts`, tool `dotz_escalate {step, reason, est}`, route `POST /api/escalate {session, step, reason, est, cwd}`). A session or a conversation that hits one hard step proposes running only that step on a stronger model; its own model never changes. The candidate comes from the install's role models in `config.json` `models` (main above sessions above workers; fallback entries never): the nearest model ranked above the asker's at the higher of the two thinking levels, else the asker's own model one level up. A model or level the guards keep for the owner's own request is never offered: `guard.expensive_models` (with `ask_before_expensive`), a family the model guard always treats as expensive, or `<runtime> --model <selector>` refused by a `- deny:` line under `## Blocked commands` in RULES.md; nor one the runtime does not list. No candidate: the tool says so (409) and no card goes out. Otherwise one decision card is posted in the asker's conversation (the step, the reason, the model now and offered, the expected share of the 5-hour window, and what yes and no do). There is no other path to a launch, also when an expensive-model grant exists. The owner's answer (a web card or a messenger number through deliverAnswer, a Discord button through `hub/askbuttons.ts`) decides: yes launches a new session through `POST /api/lanes` (title, Done-when, the budget gate and the model rules as any launch; `owner_asked_for_lane` because the owner approved) on the offered model, in the asker's folder (a lane asker's worktree branch is its base), with the step and the asker's `brief.md` and `report.md` paths as handover; its reports go to the asker (lane `from`, also a lane), and its `[done]` or `[fail]` report stops it. No tells the asker to go on with its own model. One proposal per session (`state/escalations.json`): a card waiting, a no, or a started session uses it up; a launch a gate refused is told to the asker word for word and does not. A task worker cannot call session tools: its answer line `Stronger model: <step> - <why>` (asked for in the worker budget line, `extension/guard-brief.ts`) is the ask its session judges.

## Updating a running gateway

Releases are cut from batches of commits at 12:00, 18:00 and 24:00 KST (at most three a day, `YYMMDD.N`): a commit on `main`
reaches users only through a `v<version>` tag, made by `.github/workflows/release.yml` or `bun hub/release.ts` (`docs/releases.md`).

**dotz self-update** (settings → 업데이트, `hub/selfupdate.ts`). A check every 10 minutes (`self_update.auto_check`)
fetches the tracked branch and announces a new version. Local commits that upstream already has (same patch, or nothing left to
apply) are dropped; the others are re-applied on the new version in a temporary worktree with the same checks (`bun install`,
tests), and only a clean, green result moves the checkout. Local commits that conflict or fail the checks, and uncommitted
changes, are saved first (branch `dotz-local/<YYYYMMDD-HHMM>` + a patch, and for uncommitted changes a diff and a plain copy of the
files, under `<data dir>/logs`) and the update goes on: a local edit never stops a shipped update. After the move the uncommitted
changes go back on top as a local patch when they still apply and the tests still pass with them; otherwise the new version stays
clean and the patch stays in the backup, which the bot carries over to the custom layer (docs/customization.md, Surviving updates).
An update is otherwise fast-forward, runs `bun install` when needed and the tests, and returns to the old commit if they fail. With
`self_update.auto_apply: true` (default off) the daily check applies it itself, the same way, and restarts through the idle gate.
A failure alerts with a choice block. When the files are left at the new version (the rollback failed too, or a step after the
merge stopped on an unexpected error), the card says the update stopped halfway, names the commit the files are at and gives one
terminal line that puts them back: `git -C "<code dir>" stash && git -C "<code dir>" reset --keep <old commit>`. The stash keeps any
file the update's install or tests changed (`git -C "<code dir>" stash list` shows it, `git -C "<code dir>" stash pop` brings it back);
the Korean web shows that line whole, folder and commit included. A commit whose `bun install` or tests failed, or that the rollback watchdog undid, is not tried
again (top bar, settings or the daily check) until a newer commit arrives; `bun hub/selfupdate.ts --apply` (what the bot runs when you
ask) tries it again.

**Setup steps after an update** (`hub/migrations.ts`). A feature that needs a one-time step for existing installs ships it as a migration: the gateway runs every migration it has not run yet at start (so after the restart that applies an update), records the id in `<data dir>/migrations.json`, logs one line each, and posts one line listing what changed. A migration is idempotent, never deletes user data, and on failure posts a Korean notice and is retried at the next start. Today: `site-comment-apps` (an app instance in `custom/apps.json` for every website comment source that has none, the same as `features/comments/bin/onboard.ts on --app site --name X`) and `legacy-sns-tokens` (finding the earlier YouTube/Instagram login asks the owner once, `1) 가져오기` / `2) 안 가져오기`; only yes copies, 0600, values never printed) and `card-audit` (once, after the start's own card passes: closes the send-approval cards the send records prove went out, refreshes stale refs, then gives the install's orchestrator one turn to compare every app with the send records and summarize for the owner; it never sends, resends, approves or discards, a card nothing proves stays open, an install with no card gets no turn, and a gateway with no orchestrator leaves it for a later start). The `onboard.ts` commands stay for manual use.

A tarball install (`install.sh` without `--git`) updates the same way, with the same settings and notices: the check asks GitHub for the
latest commit of the stamped repo@ref and lists the commits since the installed one (`DOTZ_TARBALL` installs compare the tarball's
sha256 instead). Apply downloads the new tarball into `<code dir>.update`, runs `bun install` and the tests there, then swaps the
folders; the previous code stays as `<code dir>.prev` (one copy, replaced by the next update) for a manual rollback, and a failed
download, install or test removes the staging folder and keeps the old code. GitHub is asked as, in order: `GITHUB_TOKEN`/`GH_TOKEN`,
`<data dir>/secrets/github-token`, `gh api` (when `gh` is signed in), then no credentials (public repos); a refused credential falls
through to the next one. Files you changed inside the code folder are not carried over (they stay in `.prev`). `bun hub/selfupdate.ts
--check|--apply [--dir PATH] [--test-cmd SHELL]` runs the same flow from a terminal.

The launchd job keeps the old code until it is restarted. Restart it from the gateway (`/restart gateway` or
`POST /api/gateway/restart`): it waits until the orchestrator and every session are idle (at most 20 min), then exits and
launchd starts the new code. A restart the gateway asks for by itself (the omp update) or an agent asks for (`POST
/api/gateway/restart` without `{"now": true}`) that would change the prompt head (the main session's MODE and identity note, the
dotz extension sources or the omp binary) waits, holding no work, until the main context is at most 60K tokens (right after a
compaction or the nightly fresh start), at most once a day (`<data dir>/restart-head`) and never more than 24 h. It goes at once
when the gateway's own code (`hub/`, `features/`) changed since it started, and so does one that changes no prompt head, the
daily auto-apply, the OmO engine watch, `{"now": true}` and every restart the owner asks for (the web buttons, `/restart gateway`).
`launchctl kickstart -k gui/$(id -u)/dev.dotz.gateway` restarts at once and cuts running
turns short.

Nothing is lost either way: a message counts as handled when it is answered, not when it arrives. Unanswered prompts
(including messages still being coalesced) are kept in `~/.dotz/pending.json` and delivered again on the next start;
sessions that were working resume their conversation and say so in their channel; owner messages sent while the gateway was
down are fetched after it reconnects (last 12 h). No owner message stays silent: if nothing is posted to the asking
channel within 60 s, a working orchestrator is told to post a progress note there, and a working session's channel gets a
short "received, answering when the current step ends" notice from the gateway.

## Layout

- `hub/` gateway: `main.ts` (API, auth, routing, auto-reply, budget gate on session launch), `orchestrator.ts` (headless
  conversation; 429 resume, crash restart, rotation past 50MB or 400K context), `lanes.ts` (brief contract, worktrees,
  persistence and resume across restarts, exit/429 handling, 15-minute progress posts), `context.ts`
  (context usage and compaction state shared by orchestrator and sessions), `hygiene.ts` (nightly session compaction and
  rotation, orphaned worktree cleanup, `temp-sweep.ts` stale temp folders), `schedule.ts` (reminders), `discord.ts`
  (eyes receipt, typing, 429 retry, heartbeat check, identity sync), `control.ts` (model/effort switching, context and
  compaction, slash commands), `providers.ts` (keys, login/logout, model catalog, quota), `activity.ts` (runtime activity
  rows and task-subagent lists to the terminal-view feed),
  `events.ts`, `config.ts`, `i18n.ts` (message catalog and language selection), `language.ts` (language detection), `summaries.ts` (cached two-line card summaries).
- `hub/runtime/` agent runtimes: `types.ts` (the adapter interface: `AgentProcess`, `AgentEvent`, `SpawnOpts`),
  `omo.ts` (the OmO adapter: spawn arguments, provider names, compaction frames, subagent profile), `omp.ts` (the omp
  adapter, whose RPC reader `omo.ts` reuses: session config overlay, RPC frames to events, handover text from a saved
  conversation), `claude.ts`, `agy.ts` (Antigravity over ACP, `agy acp`; the dotz tools reach it through
  `extension/mcp-server.ts`), `index.ts` (registry; `orchestrator.runtime` / `lanes.runtime` / `runtime` in `config.json` pick one,
  default `omo`, an unknown name is logged and falls back to OmO). The orchestrator and sessions hold the policy and only
  see events. `verify.ts` detects the installed harnesses and runs the compatibility check before a switch (see API additions). `bun test` replays recorded omp frames and two state-machine scenarios against goldens captured before the
  adapter existed (`hub/runtime/fixtures`).
- `VERSION` the version of this commit (`YYMMDD.N`, `docs/releases.md`); installs see only the tag `v<version>`.
- `extension/index.ts` dotz extension (loaded by OmO and omp processes): orchestrator tools, terminal thin client (omp), the subagent guard and harness commands (`guard.ts`, `guard-config.ts`, `harness-tools.ts`, `token-audit.ts`).
- `web/index.html` web app shell; its script and styles are modules in `web/js/*.js` and `web/css/*.css` (one topic per file, served joined in file-name order as `/app.js` and `/app.css` by `hub/webapp.ts`). Screen text lives in `web/i18n/<lang>/<area>.json` and is read with `TX("key")` (`web/js/00-i18n.js`, `hub/web-i18n.ts`; generated lists `hub/web-i18n-gen.ts`, the check `hub/web-i18n-check.ts`). `MODE.md` the behaviour contract (`MODE.ko.md` the same in Korean). `hub/threads.ts` the Discord thread rules (table in MODE "Threads"). `setup.ts` onboarding.
- Runtime data: `~/.dotz` (config, secrets, state, inbox/outbox, sessions, logs).

### Generic vs. per-install settings

The repo holds only generic defaults; everything about one owner lives in `~/.dotz`. Later wins:

| what | generic default (repo) | per install (`~/.dotz`) |
|---|---|---|
| behaviour contract | `MODE.md` / `MODE.<lang>.md` | `MODE.<lang>.md` or `MODE.md` (replaces the repo file) |
| identity, language, tone, how the owner is addressed, timezone | none (machine zone, no title) | `config.json` `identity` {name, language, tone, address, timezone, notices}, `identity/IDENTITY.md` |
| models | `hub/config.ts` DEFAULT | `config.json` orchestrator / sessions |
| channels | names from the identity's language (`hub/i18n.ts` channelNames) | `discord-channels.json` (ids, work channels, threads) |
| boundaries, owner facts | empty templates | `memory/boundaries.md` (verbatim don'ts), `memory/owner.md` |
| standing rules, blocked commands | none | `RULES.md` (overrides MODE), words in `RULES.history.md` |
| lessons | none | `LESSONS.md` |
| project specifics | shipped `features/` | `features/` (same name wins), channel setups |
