# dotz Harness Wiring & Runtime Parity

Universal maintenance reference for dotz's end-to-end control wiring, four-runtime capability parity (`omo`, `omp`, `agy`, `claude`), documented-vs-actual drift, and the `구성` (Harness) UI. Kept free of install-specific paths or personal data.

---

## 1. End-to-End Wiring Diagram

```mermaid
flowchart LR
  subgraph IN["1. Inputs"]
    WebIn["Web UI\nhub/routes-send.ts\n/api/send, /api/reply/act"]
    DiscIn["Discord\nhub/discord.ts\nhub/askbuttons.ts"]
    SchedIn["Schedule / Watch\nhub/schedule-fire.ts\nhub/watch.ts"]
    PeerIn["Peer / Relay / Handback\nhub/lane-handback.ts\nhub/handed.ts"]
  end

  subgraph Q["2. Intake & Prompt Queue"]
    Intake["hub/intake.ts\ningest + openQuestions\n+ coalesce"]
    Prompts["hub/prompts.ts\nPromptQueue\nsteer / burst / followUp\nworkLinks / handback"]
    OpenL["hub/open-ledger.ts\nopen-requests ledger\nhub/waitcheck.ts"]
  end

  subgraph SESS["3. Session Orchestration"]
    Orch["hub/orchestrator.ts\nOrchestrator (main)\ntick / compact / episode"]
    Conv["hub/convsessions.ts\nch:* / mail:* / quick\n(keepalive: false)"]
    Lanes["hub/lanes.ts + lanerun.ts\nlaneevents.ts / lanerelay.ts\nhub/done-gate.ts"]
    Ctx["hub/context.ts\nrestAhead / restBlockers\nhub/nightly-fresh.ts"]
  end

  subgraph RT["4. Runtime Adapters (hub/runtime/)"]
    Omo["omo.ts\nRPC / abortCompact\nextension / transcript-only"]
    Omp["omp.ts\nRPC / restCompact\nextension / live subagents"]
    Agy["agy.ts\nACP / slash compact\nownerHooks / agy-plugin"]
    Claude["claude.ts\nstream-json / slash compact\nownerHooks / plugin"]
  end

  subgraph OUT["5. Outbound, Spec & Notices"]
    Out["hub/outbound.ts\nout() / handBack / alert\nhub/owner-text.ts\nhub/tone.ts / answer-words.ts"]
    Spec["hub/message-spec-derive.ts\nhub/message-spec.ts\nweb/js/01-message-spec.js"]
    Notice["hub/notices-store.ts\nhub/notices-decisions.ts\nhub/notice.ts / 01-notice-ko.js"]
    SSE["hub/events.ts\nemit() -> SSE /api/events\ninbox.jsonl / outbox.jsonl"]
  end

  subgraph WEB["6. Web Client (web/js/)"]
    State["04-state.js / 14-outbox.js\nSSE apply + /api/state"]
    Cards["09-needs-you.js / 10-reply-actions.js\n30-triage.js / 31-conversations.js"]
    Resolve["<resolves> & dotz_send resolves\nhub/ask-followup.ts\nputDecision / settleResolves"]
  end

  WebIn --> Intake
  DiscIn --> Intake
  SchedIn --> Intake
  PeerIn --> Intake
  Intake --> Prompts
  Prompts <--> OpenL
  Prompts --> Orch
  Prompts --> Conv
  WebIn --> Lanes
  Orch --> Ctx
  Conv --> Ctx
  Orch --> RT
  Conv --> RT
  Lanes --> RT
  Omo --> Out
  Omp --> Out
  Agy --> Out
  Claude --> Out
  Lanes --> Out
  Out --> Spec
  Out --> Notice
  Out --> SSE
  Notice --> SSE
  SSE --> State
  State --> Cards
  Out --> Resolve
  Resolve --> Notice
```

---

## 2. Stage-by-Stage Code Path Map

| Stage | Responsibility | Primary Files | Key Functions / Endpoints |
|---|---|---|---|
| **Inputs** | Web messages, card picks, reply approvals, Discord events, schedules, watches, peer/lane handbacks | `hub/routes-send.ts`, `hub/routes.ts`, `hub/reply-route.ts`, `hub/discord.ts`, `hub/schedule-fire.ts`, `hub/watch.ts`, `hub/lane-handback.ts`, `hub/handed.ts` | `POST /api/send`, `POST /api/reply/act`, `deliverAnswer()`, `fireSchedule()`, `handBack()` |
| **Intake & Queue** | Message normalization, burst coalescing (`gateway.coalesce_ms`, `QUICK_COALESCE_MS`), steer vs queue, open-question injection, worker link tracking, orphan answer handling | `hub/intake.ts`, `hub/prompts.ts`, `hub/prompts-model.ts`, `hub/prompts-ask.ts`, `hub/open-ledger.ts`, `hub/waitcheck.ts`, `hub/quick-chat.ts` | `PromptQueue.enqueue()`, `deliver()`, `steer()`, `onAnswer()`, `onOrphanAnswer()`, `askLeftover()` |
| **Orchestration** | Main orchestrator lifecycle, per-conversation sessions (`ch:*`, `mail:*`, `quick`), lane process supervision, compaction deadlines, error episodes, usage-limit pause & auto-resume | `hub/orchestrator.ts`, `hub/orchestrator-parts.ts`, `hub/orch-compaction.ts`, `hub/orch-episode.ts`, `hub/convsessions.ts`, `hub/context.ts`, `hub/nightly-fresh.ts`, `hub/limit-lift.ts`, `hub/limit-watch.ts` | `Orchestrator.start()`, `tick()`, `keepalive()`, `restAhead()`, `createNightly()`, `liftLimit()` |
| **Lanes & Coding Gate** | Worktree isolation, coding vs assistant mode, coding-harness payload install/injection, report relay, stall & unfinished-work resume | `hub/lanes.ts`, `hub/lanerun.ts`, `hub/laneevents.ts`, `hub/lanerelay.ts`, `hub/lanereport.ts`, `hub/done-gate.ts`, `hub/coding-harness-install.ts` | `spawn()`, `laneMode()`, `codingHarnessDir()`, `report()`, `relay()` |
| **Runtime Adapters** | Process launch, stdin/stdout protocol (`RPC` / `ACP` / `stream-json`), subagent live tracking, compaction, async yield, model/effort switching, deny hooks | `hub/runtime/types.ts`, `hub/runtime/index.ts`, `hub/runtime/omo.ts`, `hub/runtime/omp.ts`, `hub/runtime/agy.ts`, `hub/runtime/agy-async-yield.ts`, `hub/runtime/agy-subagents.ts`, `hub/runtime/agy-prompt.ts`, `hub/runtime/claude.ts`, `hub/runtime/claude-deny-hook.ts` | `AgentProcess` (`send`, `abort`, `compact`, `setModel`, `awaitingAsync`, `cancelWorker`), `RuntimeCaps` |
| **Outbound & Guards** | Owner-facing text sanitization, marker/handoff/`<resolves>`/`<project-info>` stripping, banned-word retry, attachment check, send approval cards, public scrub | `hub/outbound.ts`, `hub/owner-text.ts`, `hub/tone.ts`, `hub/answer-words.ts`, `hub/word-ban.ts`, `hub/approval-queue.ts`, `hub/approval-send.ts`, `hub/approval-wire.ts`, `hub/public-scrub.ts` | `out()`, `ownerText()`, `stripMarkers()`, `stripHandoff()`, `settleResolves()`, `storeCard()` |
| **Spec, Notices & SSE** | Structured MessageSpec derivation & web bundle generation, Korean/i18n notice phrasing, decision cards & repeat dedup, SSE broadcast & JSONL persistence | `hub/message-spec.ts`, `hub/message-spec-derive.ts`, `hub/gen-message-spec-web.ts`, `hub/notices-store.ts`, `hub/notices-decisions.ts`, `hub/notices-judging.ts`, `hub/ask-followup.ts`, `hub/notice.ts`, `hub/events.ts` | `specOf()`, `putDecision()`, `emit()`, `GET /api/events`, `GET /api/state` |
| **Web Client** | Initial hydration (`window.__early` + IndexedDB snapshot), SSE incremental updates, card actions, triage queue, history stack, harness map UI | `web/index.html`, `web/js/01-message-spec.js`, `web/js/01-notice-ko.js`, `web/js/04-state.js`, `web/js/09-needs-you.js`, `web/js/10-reply-actions.js`, `web/js/14-outbox.js`, `web/js/27-harness.js`–`29-harness-features.js`, `web/js/30-triage.js`, `web/js/32-history-nav.js` | `applyEvent()`, `renderAll()`, `raAct()`, `renderHarness()`, `histSync()` |

### Card Resolution (`resolves`) Lifecycle
1. When an owner message enters a conversation with open decision cards, `hub/intake.ts` (`openQuestions`) appends the open titles and instructs the session to close answered ones via `dotz_send({ resolves })` or a trailing `<resolves>title words</resolves>` line.
2. During or at turn end, `hub/outbound.ts` (`settleResolves`) and `hub/routes.ts` match those words against open notices for that conversation (`hub/notices-decisions.ts`), mark them answered, strip `<resolves>` via `hub/tone.ts` (`stripResolves`), and broadcast the updated notice state over SSE.
3. If the turn closes none of the open cards, `hub/ask-followup.ts` sends one bounded follow-up turn asking only for `<resolves>` lines or `-`; its output is hidden from the owner.

---

## 3. Four-Runtime Parity Matrix

Legend: **Full** = native/wired end-to-end, **Partial** = limited or asymmetric behavior, **Missing** = not wired or unsupported.

| Capability | `omo` (`hub/runtime/omo.ts`) | `omp` (`hub/runtime/omp.ts`) | `agy` (`hub/runtime/agy.ts`) | `claude` (`hub/runtime/claude.ts`) |
|---|---|---|---|---|
| **1. `steer`** | **Full** (`steer: "native"`, RPC steer) | **Full** (`steer: "native"`, RPC steer) | **Full** (`steer: "native"`, ACP prompt/steer) | **Full** (`steer: "native"`, stream-json user frame) |
| **2. `async yield` (`[later]`)** | **Full** (extension + `workers_spawned`/`workers_done`) | **Full** (extension + `omp-runs.ts` + `worker-hold.ts`) | **Partial** (`agy-async-yield.ts` transcript/timer heuristic; sensitive to subagent timing) | **Partial** (no `awaitingAsync` hook; in-process `Agent` tool blocks turn until subagents finish) |
| **3. `subagents live`** | **Partial** (`subagents: "transcript-only"`, reads transcripts via `bgwork.ts`) | **Full** (`subagents: "live"`, frame-driven `bgwork-omp.ts`) | **Full** (`subagents: "live"`, `invoke_subagent` tool updates + transcript poll in `agy-subagents.ts`) | **Full** (`subagents: "live"`, `Agent` tool call tracking) |
| **4. `compact`** | **Full** (`compact: "rpc"`, supports custom instructions) | **Full** (`compact: "rpc"`, supports custom instructions) | **Full** (`compact: "slash"`, `/compact` via ACP) | **Full** (`compact: "slash"`, `/compact` frame) |
| **5. `restCompact` / `abortCompact`** | **Full** (`abortCompact: true`; cancels on owner input) | **Full** (`restCompact: true`; starts at rest, owner waits) | **Full (after Track A)** (`restCompact: true` + `summaryStale` via `readSummaryStale`; previously missing) | **Full (after Track A)** (`restCompact: true` + `contextLimit: "compact"`; `summaryStale` still not wired) |
| **6. Nightly pre-compact** | **Full** (`canAbort` + `summaryStale`) | **Full** (`restCompact` + `summaryStale`) | **Full (after Track A)** (uses `restCompact` + `readSummaryStale`) | **Partial** (`restCompact` present, but `summaryStale` not implemented so nightly rotates without pre-compact) |
| **7. Quota auto-resume** | **Full** (`limit-lift.ts` Anthropic usage + `omoUnblockAccount` + 리셋권) | **Full** (`limit-lift.ts` Anthropic usage + `omp-reset.ts`) | **Full** (`limit-lift.ts` calls `agyUsage()` + `primaryLimitsFor("agy", ...)`) | **Full** (`limit-lift.ts` Anthropic usage check) |
| **8. Stop hook / `done-gate`** | **Missing** (cannot load coding harness payload; mode switch refused) | **Full** (`doneGate: "extensions"`, loads `<DATA_DIR>/coding-harness` extensions + overlay) | **Full** (`doneGate: "agy-plugin"`, per-lane `--gemini-dir` plugin + hooks) | **Full** (`doneGate: "plugin"`, `--plugin-dir` + `--setting-sources project,local`) |
| **9. Image attach / gen** | **Partial** (attach via file path; no built-in imageGen) | **Partial** (attach via file path; no built-in imageGen) | **Full** (ACP native `image` blocks in `agy-prompt.ts` + `imageGen: { model: AGY_IMAGE_MODEL }`) | **Partial** (attach via file path; no built-in imageGen) |
| **10. Model / effort select & display** | **Full** (`setModel` RPC, `provider/id:thinking`) | **Full** (`setModel` RPC, `omp-routes.json` per-difficulty worker routing) | **Partial** (`<id>-<effort>` suffix parsed by `runtime/index.ts`; no `setModel` mid-process; no per-worker route table) | **Partial** (`--model` + `--effort` on spawn; no `setModel` mid-process) |
| **11. `token-audit` coverage** | **Full** (`session-events.ts` reads OmO JSONL + cost + thinking) | **Full** (`session-events.ts` reads omp JSONL + cost + thinking) | **Full (after Track A)** (`readAgyEvents` reads transcript; effort suffix emitted as `thinking_change`; cost=0 sessions ranked by token tie-break) | **Full** (`session-events.ts` reads Claude JSONL + cost; `spend` event wired in `claude.ts`) |
| **12. Session / resume** | **Full** (`sessionTranscript: true`, session file resume) | **Full** (`sessionTranscript: true`, `omp-turn.ts` cut-turn resume) | **Full** (`sessionTranscript: true`, per-lane/data-dir `--gemini-dir` resume; `dotzOwned` guard) | **Full** (`sessionTranscript: true`, `--resume <id>`, fresh + handover on harness change) |

---

## 4. Documented vs Actual Drift, Dead Paths & SSOT Violations

| Area | Documented Claim | Actual Code Reality | Severity & Status |
|---|---|---|---|
| `docs/ARCHITECTURE.md:78` | Lists runtimes as `omo.ts`, `omp.ts`, `claude.ts` only | `hub/runtime/agy.ts` (+ `agy-home.ts`, `agy-launch.ts`, `agy-prompt.ts`, `agy-subagents.ts`, `agy-async-yield.ts`, `agy-probes.ts`) is a full first-class runtime | Doc drift (covered here) |
| `hub/orchestrator.ts:831,1022` & `hub/convsessions.ts:140` | `docs/ARCHITECTURE.md:24` implies every orchestrator session runs `restAhead` compaction | `restAhead()` was gated inside `if (opts.keepalive) keepalive()`, while `convsessions.ts:140` spawns every `ch:*`/`mail:*`/`quick` session with `keepalive: false`, permanently disabling ahead-of-time compaction on all conversation sessions | **P1 bug** (Track A fix) |
| `hub/runtime/agy.ts:771` & `hub/nightly-fresh.ts:73` | Nightly fresh start pre-compacts when summary is stale | `agy` lacked `restCompact: true` and `summaryStale()`, so `restAhead` and nightly pre-compact never triggered on `agy` | **P1 parity gap** (Track A fix) |
| `hub/harness.ts:290,297` | Watch failure threshold & shell guard badge reflect SSOT | Line 290 hardcoded `w.state.fails >= 2` instead of imported `FAIL_ALERT_AFTER`; line 297 omitted `"claude"` from `guardOn` despite `claude-deny-hook.ts` | **P1 SSOT violation** (Track A fix) |
| `hub/lanerun.ts:49-57` | `sessionRuntime()` identifies session file runtime | Missing `/antigravity-cli/brain/` detection for `agy` transcripts | **P1 parity gap** (Track A fix) |
| `hub/harness.ts` (`harnessGraph`) vs real pipeline | `구성` graph displays end-to-end harness flow | Omits `convsessions`, `peer`/`relay`, `outbound`/`owner-text`, `dotz_recall`, and `done-gate` nodes; hardcodes static column layout | **P2 UI debt** (Track B) |
| `docs/omp-harness.md:83-85` | Notes `agy 1.5.22` has no search/listing tool besides `run_command` | Current dotz MCP server exposes `dotz_search` and `dotz_find` to `agy` sessions | Doc drift (minor) |

---

## 5. Harness UI (`구성` Tab) Maintainability Diagnosis

Files: `hub/harness.ts`, `hub/harnessprojects.ts`, `hub/features.ts`, `web/js/27-harness.js`, `web/js/28-harness-project.js`, `web/js/29-harness-features.js`, `web/css/06-harness.css`.

1. **Full DOM Tear-Down on Poll (`web/js/27-harness.js:66,186-217`)**: Every 15-second state refresh or manual refresh calls `renderHarness()`, clearing `hMapBox` and rebuilding all cards, SVG edges, and event listeners from scratch. Hover highlight (`hHot`) and keyboard focus are lost on every tick; only `.hm-scroll` `scrollLeft` is preserved.
2. **Global Mutable State Spread Across 3 Files**: `27-harness.js` declares 22 top-level globals (`HG`, `HGB`, `FC`, `hSel`, `hLoading`, `hDirty`, `hEdgeRefs`, `hNodeEls`, `hOv`, `hGeo`, `hProjId`, etc.) mutated directly by `28-harness-project.js` and `29-harness-features.js` via classic script concatenation. No namespace or module boundary protects against accidental name collisions.
3. **File Editor Race Condition (`web/js/28-harness-project.js` / `hFileEditor`)**: Opening node A then quickly switching to node B before `/api/harness/file` resolves can paint node A's file content into node B's sheet because the response handler lacks a request-id / active-node staleness guard.
4. **Graph Topology Drift**: `hub/harness.ts` builds the flow graph manually rather than deriving from runtime capabilities or active subsystem registries, causing newly added subsystems (`convsessions`, `done-gate`, `dotz_recall`, `relay`, `outbound` guards) to disappear from the diagram.
5. **Recommended Refactoring (Track B)**:
   - Encapsulate harness UI state under a single `const HARNESS = { ... }` store with a request sequence token (`reqSeq`) for async sheet loads.
   - Diff-patch node status dots/summaries in place during background polls instead of full `clear(hMapBox)`.
   - Generate graph edges/nodes from a declarative subsystem registry shared with `hub/harness.ts` tests.
