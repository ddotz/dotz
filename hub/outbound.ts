// Outbound path of the hub: the owner's messages out (out, progress, alert), the send ledger, the prompt queue and the shared delivery state.
// Split out of main.ts; it owns the one instance of that state and the other hub modules import it.
import { applyCardMarkers, cardMarkers, draftHead, unpostedCard } from "./reply-chat.ts"; import { openRefsOf, useReplies } from "./reply-actions.ts"; import { providerLabel } from "./accounts-providers.ts"; import { existsSync } from "node:fs"; import { randomUUID } from "node:crypto";
import { homedir } from "node:os"; import { dirname, join } from "node:path";
import { createLedger } from "./open-ledger.ts";
import { ledgerIn } from "./recall-parts.ts";
import { boundedMap } from "./bounded.ts"; import { coalescedWrite } from "./coalesced-write.ts";
import { DATA_DIR, log, NAME, now, paths, readJsonOrQuarantine, TZ, writeAtomic } from "./config.ts";
import { directRelay } from "./direct-relay.ts";
import { autoReplaceBanned } from "./word-ban.ts";
import * as discord from "./discord.ts";
import * as livestatus from "./livestatus.ts";
import { updateNow } from "./update-now.ts";
import { isNote, isOpenNudge, lang, msg } from "./i18n.ts";
import { stripSteerMark } from "./steer-mark.ts";
import { normalizeAsk, plainBareAsk } from "./ask-normalize.ts";
import { cardBlock, stripRecommendMark, unnumbered } from "./choices.ts";
import { asksLimitStopInChat } from "./limit-ask.ts";
import { asksPersonalInChat } from "./personal-ask.ts";
import { answeredIds, answeredSince, broadcast, emit, emitDelivery, emitLive, eventTarget, type HubEvent, ownerAnsweredSince, ownerMessage, recentOwnerMessages, tailEvents, workAnswer } from "./events.ts";
import { settleWaiting, type Waiting } from "./awaiting.ts";
import { outEvent } from "./projectchat.ts";
import { recordProjectInfo } from "./projectinfo.ts";
import { mailByThread, mailTarget } from "./mail.ts";
import { allowedRoots } from "./files.ts";
import { claimPrefix, LaneRuntimeMismatch, lanes, type LaneDelivery, sendToLane, turnHeader } from "./lanes.ts";
import { main, type Orchestrator, steer as steerOrchestrator } from "./orchestrator.ts";
import { type Conv, convs, setWiring } from "./convsessions.ts";
import { MAIN, primaryTarget } from "./session-key.ts";
import { guardLine, guardTarget } from "./conv-guard.ts";
import { errorAsk } from "./orch-error.ts";
import { createBgWork, omoWorkById, sessionProjects } from "./bgwork.ts";
import { createWorkRows } from "./workrows.ts";
import { laneWork } from "./lanework.ts";
import { bindSubWork, subWork } from "./subwork.ts";
import { digest } from "./convdigest.ts";
import { createPrompts, type Pending, type Reply, type WorkLink } from "./prompts.ts";
import { runSettled, scheduleRan, setScheduleOut } from "./schedule-fire.ts";
import { maskSecrets } from "./secret-scan.ts";
import { answersStopped, recordHanded } from "./handed.ts";
import { createAskFollowup } from "./ask-followup.ts";
import { handBackToLane } from "./lane-handback.ts";
import { createSendLedger } from "./sendlog.ts";
import { createInflight } from "./inflight.ts";
import { inOrder, localize } from "./outlang.ts";
import { answerReview } from "./answer-words.ts";
import { runtimeFor } from "./runtime/index.ts";
import { agyWorkerName, agyWords, OMO_WORDS, ompWords, runName, type WorkerWords } from "./worker-words.ts";
import { dropClaim, normalizeOwnerProse, resolvesOf, splitTone, stripHandoff, stripLater, stripProjectInfo, stripResolves } from "./tone.ts";
import { isLate, isSnowflake, lateQuote, lateRequestId, replyRef, snowflakeTime, withQuote } from "./threads.ts";
import { handMailKey, keepBrief } from "./draft-approval.ts";
import { allNotices, draftCardsOf, keepOpen, markCardShown, markCardsPosted, markDraftPosted, markJudging, onDecision, onDecisionClosed, onDecisionReopened, onDraftCardRefreshed, openDraftCards, openDraftRefs, openDraftText, orchestratorAnswered, ownerOnlyCard, resolveNotices, reviseDraftCard, rewriteOpenDraft, SessionEnded, untouchedChoices } from "./notices.ts";
import { hasNotice } from "./notices-bell.ts";
import type { OwnerSaid } from "./notices-types.ts";
import { RUN_DECISION } from "./notices-schedule.ts";
import { askerLines, askerNotes } from "./asker-notes.ts";
import { channelTitle, GENERIC_TITLES } from "./notices-lanes.ts";
import { answeredDraftCard } from "./notices-drafts.ts";
import { cardDraft, cardPointer, cardRef, cardTitle, CARDS_LEAD, closedCardText, createApprovalQueue, loadHeld, pendingCardsNote, splitDraftCards, withSendState } from "./approval-queue.ts";
import { mailItemKey } from "./draft-handled.ts";
import { draftHeads, unlessUnreadable } from "../features/reply-drafts/lib/store.ts";
import { recheckAnswered } from "./watch-recheck.ts";
import { route } from "./notify-route.ts"; import { fanoutSpaceAlert } from "./messenger.ts"; import { recordSpaceAlertNotice } from "./notices-signals.ts"; import type { SpaceAlertEvent } from "./spaces-sync-alert.ts";
import { isWebLane } from "./discord-post.ts";
import { repeatAlert } from "./alert-gate.ts";
import { pendingWaits } from "./auth.ts"; import { leadWith } from "./stuck.ts";
import { withDoneLive } from "./done-live-wire.ts"; import { attachDraftPreviews } from "./draft-preview.ts";
import { postprocessMediaLines } from "./media-postprocess.ts";
import { checkProjectPostVerify } from "./project-verify.ts";

const PENDING = join(DATA_DIR, "pending.json");
const cleanBanned = (s: string): string => { const f = autoReplaceBanned(s); return f.replaced.length && !f.remaining.length ? f.text : s; };
const scrubOutbound = (target: string, s: string): string => { const r = maskSecrets(s, { dataDir: DATA_DIR }); if (r.masked) log(`masked secret before external delivery to ${target}`); return r.text; };
const laneRetargets = boundedMap<string, string>(200);
export const allowLaneRetarget = (session: string, target: string, cross = "lane-retarget"): void => void laneRetargets.set(`${session}\0${target}`, cross);
let unanswered: Pending[] = readJsonOrQuarantine<Pending[]>(PENDING, () => [], { keepGood: false });
const UNSENT = join(DATA_DIR, "unsent.json");
function editCard(target: string, ids: string[] | undefined, ref: string, text: string, card?: { to: string; text: string }): void {
	const id = ids?.length === 1 ? ids[0] : undefined;
	if (!id || isLocal(target) || !route({ target }).messengers.discord || /^\s*\[file\]\s/m.test(text)) return;
	void discord.edit(target, id, text, { buttons: true }).then(
		r => (r.delivered ? card && markCardShown(card.to, ref, card.text) : log(`approval card ${ref} not edited on Discord: ${r.reason}`)),
		e => log(`approval card ${ref} not edited on Discord: ${e}`),
	);
}
export const sends = createSendLedger({
	file: UNSENT,
	send: (target, text, ref, opts) => discord.send(target, text, ref, opts),
	retryable: discord.isRetryable,
	onDelivered: item => convs.markAnsweredAll(item.answers),
	onGiveUp: (item, reason) => {
		log(`send to ${item.target} dropped unsent: ${reason} (${item.text.slice(0, 80)})`);
		if (item.target !== "alert") alert(`${item.target}로 보낸 답을 전하지 못했어요: ${reason}\n${item.text.slice(0, 80)}`);
	},
	persist: items => writeAtomic(UNSENT, `${JSON.stringify(items, null, 2)}\n`),
	log,
});
// A web lane's lane:<name> is its web conversation, which the caller's outbox/inbox event already fed (hub/lanewire.ts): there
// is no Discord place to send to, so the post is done there instead of failing in the ledger as an unknown Discord target.
// A web-only install (no bot token, discord.status.enabled false) has no Discord at all: every post is done in the web the same way.
export const send = (target: string, text: string, ref?: string): Promise<{ delivered: boolean; reason?: string; ids?: string[] }> =>
	!discord.status.enabled || (target.startsWith("lane:") && isWebLane(target.slice(5))) ? Promise.resolve({ delivered: true }) : sends.submit(target, stripSteerMark(text), ref);
// One prompt queue per session (hub/convsessions.ts): main's, and with conversation sessions on, one per conversation. Each delivers into
// its own orchestrator instance; `recent` keeps only that session's conversations, so an answer that arrives without a prompt can
// only go to a message of its own conversation (prompts.ts orphanTarget).
// The name the owner reads for a conversation: its own name when set, else the target it was opened for.
const convLabel = (target: string) => convs.forTarget(target)?.meta.name || convs.forTarget(target)?.primary || target;
const workerName = (o: Orchestrator) => (id: string): string => { const s = o.ompWorkers().find(w => w.id === id); return runtimeFor("orchestrator").id === "agy" ? agyWorkerName(s, id) : (s?.name?.trim() || runName(id)); };
const workerWords = (o: Orchestrator): WorkerWords => (runtimeFor("orchestrator").id === "omp" ? ompWords(workerName(o)) : runtimeFor("orchestrator").id === "agy" ? agyWords(workerName(o)) : OMO_WORDS);
const dirtyPending = new Map<string, () => void>();
const pendingWriter = coalescedWrite(() => { const jobs = [...dirtyPending.values()]; dirtyPending.clear(); for (const run of jobs) run(); }, 50);
export const flushPending = (): void => pendingWriter.flush();
function makeQueue(key: string, o: Orchestrator, pendingFile: string, bg: () => ReturnType<typeof createBgWork> | undefined) {
	const linksFile = pendingFile.replace(/\.json$/, "-links.json"), links: WorkLink[] = readJsonOrQuarantine<WorkLink[]>(linksFile, () => [], { keepGood: false });
	const ledger = createLedger(ledgerIn(dirname(pendingFile)), { isAnswered: id => q.isAnswered(id), write: writeAtomic, log });
	let lastOpen: Pending[] = [], lastJson = "";
	const writePending = () => { const text = `${JSON.stringify(lastOpen, null, 2)}\n`; if (text !== lastJson) { lastJson = text; writeAtomic(pendingFile, text); } ledger.sync(lastOpen, q.openRequests()); };
	const q: ReturnType<typeof createPrompts> = createPrompts({
		links,
		persistLinks: all => writeAtomic(linksFile, `${JSON.stringify(all)}\n`),
		report: id => bg()?.reportOf(id),
		deliver: o.deliver,
		steer: o.steer,
		working: () => o.orch.status === "working",
		keepalive: o.inKeepalive,
		note: (target, replyTo, text) => msg().newMessage(target, replyTo, text),
		review: answerReview(() => o.orch.status === "idle" || o.orch.status === "working", () => o.turnFacts()),
		isNote: text => isNote(text, "newMessageLead") || isNote(text, "waitedLead") || isNote(text, "laneReportLead"),
		regenerated: isOpenNudge,
		answering: orchestratorAnswered,
		inProcess: () => runtimeFor("orchestrator").id === "omp" || runtimeFor("orchestrator").id === "agy",
		nameOf: workerName(o),
		post: (target, text, replyTo, opts) => {
			const cross = laneRetargets.get(`${key}\0${target}`);
			return out(target, text, replyTo, { auto: true, session: key, ...(cross ? { cross } : {}), ...opts });
		},
		// A quiet check's plain answer: one gateway line in the worklog. Its text opens the line, so no tone marker in the answer can make it a result that pushes.
		quietNote: (_target, text) => void out("worklog", msg().scheduleCheckLine(text.replace(/\s+/g, " ").slice(0, 300)), undefined, { source: "gateway", wk: "check" }).catch(e => log(`quiet check line failed: ${e}`)),
		// An answer no label explains lands in the session's own conversation; work another session handed over goes back to it, as that session's next prompt.
		home: primaryTarget(key),
		handBack: (from, text, replyTo) => {
			if (from.startsWith("lane:")) return handBackToLane(from.slice(5), key, text);
			const to = convs.get(from)?.primary ?? primaryTarget(from), handedId = recordHanded({ to, from: key, text, handback: true });
			if (answersStopped(convs.get(from)?.queue, text, replyTo)) log(`${from} got ${key}'s answer to work handed over in a turn the owner stopped; it starts no turn`);
			else convs.deliverTo(from, `${msg().handbackLead} ${text}`, { target: to, replyTo, handback: true, handedId });
		},
		// The deferral acknowledgement is the gateway speaking, not the answer: it must leave the deferred prompt open.
		announce: (target, text, worker, force) => void (!force && worker && subAnnouncer.has(target, worker) ? undefined : systemNote(target, text, "deferred", worker).catch(e => log(`deferral note to ${target} failed: ${e}`))),
		interim: (target, text) => {
			ledger.interim(target);
			return out(target, text, undefined, { auto: true, session: key, keepsOpen: true }).then(r => r.delivered, e => (log(`note to ${target} failed: ${e}`), false));
		},
		// The worker the [later] turn just spawned, as OmO's task store lists it (bgWork is created below and read at call time).
		workFor: target => {
			const w = bg()?.list().find(w => w.status === "running" && w.target === target);
			return w && { id: w.id, description: w.description };
		},
		joinNote: w => msg().joinWorker(w.id, w.description, workerWords(o)),
		noAnswerNote: () => msg().turnNoAnswer,
		hasJoinNote: text => text.split("\n").some(line => isNote(line, "joinLead")),
		// The session's workers as bgwork lists them (read only at delivery and turn end): another conversation's running worker must
		// not answer through this conversation's turn, and one that finished elsewhere gets its own request asked again.
		work: () => (bg()?.list() ?? []).map(w => ({ id: w.id, description: w.description, status: w.status, ...(w.target ? { target: w.target } : {}), ...(w.reply_to ? { replyTo: w.reply_to } : {}), startedAt: w.started_at, ...(w.ended_at !== undefined ? { endedAt: w.ended_at } : {}) })),
		foreignNote: (w, target) => msg().otherWorker(w.id, convLabel(target), w.replyTo, workerWords(o)),
		hasForeignNote: text => text.split("\n").some(line => isNote(line, "otherConvLead")),
		readElsewhereNote: (w, readIn) => msg().workReadElsewhere(w.id, convLabel(w.target ?? readIn), convLabel(readIn), workerWords(o)),
		readHereNote: id => msg().workReadHere(id, workerWords(o)),
		cardsNote: target => cardsNoteFor(target),
		hasCardsNote: text => text.startsWith(CARDS_LEAD) || text.includes(`\n${CARDS_LEAD}`),
		clearProgress: target => void discord.clearProgress(target),
		persist: open => { lastOpen = open; dirtyPending.set(pendingFile, writePending); pendingWriter.save(); },
		log,
		answered: answeredIds(),
		pending: sends.pending,
		recent: () => recentOwnerMessages().filter(m => convs.keyOf(m.target) === key),
		answeredSince,
		ran: scheduleRan,
		runSettled,
		settled: settleRefs,
		turnEnded: text => { askFollowup.turnEnded(key, text); ownerTurnHook?.("end", key, text, { deferredTargets: q.deferredOpen().map(d => d.target), rewritePending: q.queued().some(p => Boolean(p.fallback)) }); },
		askerNotes: () => askerLines(askerNotes(to => !to.startsWith("lane:") && convs.keyOf(to) === key)) || undefined,
	});
	return q;
}
// A failed worker no turn took up is handed back to its own session, answering in the conversation it served (bgwork.ts handover).
// A stalled worker (still "running" in OmO's store, no longer working) wakes its session once the same way, and is named in
// the session's usage-limit resume note when the limit held that wake back.
const sessionBg = (key: string, o: Orchestrator, q: ReturnType<typeof createPrompts>) => {
	const to = (w: { target?: string; reply_to?: string }) => (w.target ? { target: w.target, ...(w.reply_to ? { replyTo: w.reply_to } : {}) } : undefined);
	const bg = createBgWork({
		sessionFile: () => o.orch.sessionFile, deferred: q.deferredOpen, turn: q.turnAt, answer: workAnswer, log,
		linkOf: q.linkOf,
		link: (id, to, description) => void q.link(id, to, description),
		turnEndedAt: () => o.lastTurnEndAt(),
		busy: () => o.orch.status === "working" || o.orch.status === "starting",
		paused: () => o.orch.status === "rate-limited",
		handover: w => void convs.deliverTo(key, msg().workFailed(w.description, w.id, w.reason || w.error || "이유가 기록되지 않았어요"), to(w)),
		stalled: w => void convs.deliverTo(key, msg().workStalled([w], workerWords(o)), to(w)),
		source: o.source,
		ompWorkers: o.ompWorkers,
		cancelOmpWorker: id => o.cancelWorker(id),
		ownerStopped: w => void o.tell(msg().ownerStopped(w.name, w.description)),
	});
	o.setResumeExtra(() => {
		const stalled = bg.takeStalled();
		return stalled.length ? msg().workStalled(stalled, workerWords(o)) : "";
	});
	return bg;
};
/** Asks a session once whether the owner's message its turn just answered answered the open choice questions it went in with, when that turn closed none of them. */
export const askFollowup = createAskFollowup({
	untouched: untouchedChoices,
	waiting: (key, target) => convs.get(key)?.queue.waitingIds(target) ?? [],
	followUp: (key, target, titles) => {
		const text = msg().openQuestionsLeft(titles);
		if (key === MAIN) deliver(text);
		else convs.deliverTo(key, text, { target });
		return text;
	},
	judging: markJudging,
	keptOpen: (listed, at) => {
		const ids = new Set(listed.map(q => q.id));
		keepOpen(n => ids.has(n.id) && n.decision!.judging!.at === at);
	},
	optionLabels: id => allNotices().find(n => n.id === id)?.decision?.options.map(o => o.label) ?? [],
	log,
});
const WEB_CONVS = ["alert", "worklog", "quick"];
/** The owner asked the asker of a card in conversation `to` for more (hub/notices-later.ts moreNotice): a gateway turn of the session that asked, or of the session answering that conversation. Throws when a lane asker could not be reached. */
export function askAsker(to: string, text: string): void {
	const line = `[dotz gateway] ${text}`;
	if (!to.startsWith("lane:")) return void deliver(line, { target: to === "main" ? "web" : WEB_CONVS.includes(to) ? `web:${to}` : to });
	try {
		sendToLane(to.slice(5), line, undefined, true);
	} catch (error) {
		log(`more for ${to} not delivered: ${(error as Error).message}`);
		throw error;
	}
}
/** The owner's own message `id` (a reply_to of an answer), as the words a card it settles was answered with. */
export function ownerSaid(id: unknown): OwnerSaid | undefined {
	const m = typeof id === "string" && id ? ownerMessage(id) : undefined;
	return m && !m.notOwner ? { ts: m.ts, text: m.text } : undefined;
}
export const queue = makeQueue(MAIN, main, PENDING, () => bgWork);
// The orchestrator's background task workers (what a `[later]` turn waits for), read from OmO's task store: /api/workers, /api/state `work`.
export const bgWork = sessionBg(MAIN, main, queue);
const mainConv = convs.setMain({ key: MAIN, o: main, queue, bg: bgWork });
// The rows that name a job in every conversation (hub/workrows.ts): any session's job, read from the agent's task store.
const taskProjects = () => [...new Set([join(process.env.OMO_CODING_AGENT_DIR ?? process.env.PI_AGENT_DIR ?? join(homedir(), ".omo", "agent"), "projects"), ...(main.orch.sessionFile ? [sessionProjects(main.orch.sessionFile)] : [])])].filter(p => existsSync(p));
export const workRows = createWorkRows({
	find: id => {
		if (id.startsWith("lane:")) return laneWork(id, name => lanes.get(name));
		const projects = taskProjects(), omo = projects.length ? omoWorkById(id, projects) : null;
		return omo || ([bgWork, ...convs.conversations().map(c => c.bg)].map(bg => bg.byId(id, [])).find(Boolean) ?? subWork(id) ?? omo);
	},
	answer: workAnswer,
	replyOf: id => [queue, ...convs.conversations().map(c => c.queue)].map(q => q?.linkOf(id)?.replyTo).find(Boolean),
	push: (items, at) => broadcast({ kind: "work", items, at }),
});
const subAnnouncer = bindSubWork({ mainCurrent: () => queue.current(), convOf: k => { const c = convs.get(k); return c && { primary: c.primary, current: () => c.queue.current() }; }, hasLane: n => lanes.has(n), post: (t, text, id, src) => systemNote(t, text, "subagent", id, src).catch(e => log(`subagent note to ${t} failed: ${e}`)), sweep: () => workRows.sweep() });
// `owner` marks the owner's own message (it leads with the what-runs-now line); schedules, watches and mail carry a target but are not.
// True when the message was steered into the running turn (only one of the same conversation is, prompts.ts deliver).
// A prompt with a target (an owner message, a schedule, a watch or a mail wake of a conversation) goes to that conversation's session
// (main with conversation sessions off); one with no target goes to main.
// From a tap on the update bar until the restart, a new turn is held and goes in after it (hub/update-now.ts).
export function deliver(text: string, reply?: Reply): boolean {
	if (updateNow()?.hold(text, reply)) return false;
	return deliverNow(text, reply);
}
export function deliverNow(text: string, reply?: Reply): boolean {
	if (reply) discord.typing(reply.target);
	return convs.deliverTo(reply?.target ? convs.keyOf(reply.target) : MAIN, text, reply);
}

// "web:alert" / "web:worklog": the answer to a question the owner asked in that web conversation (hub/intake.ts sendWeb).
// "mail:<key>": a mail with no Discord thread (hub/mail.ts) lives in the web only.
const isLocal = (target: string) => target === "web" || target === "terminal" || target === "web:alert" || target === "web:worklog" || target === "web:quick" || target.startsWith("mail:") || target.startsWith("settings:") || (target.startsWith("ch:") && discord.isLocalChannel(target.slice(3)));
// The work channel a Discord thread hangs from: its sends show in that project's web chat (projectchat.ts outEvent).
const threadHome = (thread: string): string | undefined => {
	const parent = discord.channels.threads[thread]?.parent;
	return parent && discord.channels.work[parent] ? parent : undefined;
};
// A project turn's <project-info> block goes into the project's info (hub/projectinfo.ts); an open project page reloads on the event.
function noteProjectInfo(target: string, text: string): void {
	const parent = target.startsWith("th:") ? threadHome(target.slice(3)) : undefined;
	const key = parent ? `ch:${parent}` : /^ch:\d+$/.test(target) ? target : undefined;
	if (key && recordProjectInfo(key, text)) broadcast({ kind: "project_info", key });
}
// An answer's closing `<resolves>…</resolves>` line closes the open questions it names, exactly as dotz_send's `resolves` does (routes.ts): only those of
// `session`'s conversations, "*" for every one. A line that names nothing closes nothing and leaves one line in hub.log. The line itself is stripped for the owner (tone.ts).
function settleResolves(text: string, session: string, replyTo?: string): void {
	for (const words of resolvesOf(text)) {
		const r = resolveNotices(words === "*" ? { all: true } : { match: words }, conv => convs.keyOf(conv ?? "") === session, ownerOnlyCard, ownerSaid(replyTo));
		if (!r.resolved) log(`resolves line of ${session} matched no open question: ${words.slice(0, 80)}`);
	}
}
const threadMail = (thread: string): string | undefined => {
	const m = mailByThread(thread);
	return m && mailTarget(m.key);
};
// The newest owner message per target (threads.ts replyRef: a thread answer carries a reply reference only when it is not to that one).
export const lastOwner = new Map<string, string>();
// Delivery state of owner messages (hub/events.ts emitDelivery): the owner events' ids per orchestrator target, until its answer.
export const awaiting = new Map<string, Waiting[]>();
export const refOf = (e: Record<string, any>): string | undefined => e.mid ?? e.message_id ?? undefined;
export const newMid = () => randomUUID().slice(0, 8);
// Web has no message to edit: the receipt and progress line are one "out" note per conversation (the page keeps the newest).
// `live` marks the gateway's own status (livestatus.ts): the page draws its lines as a status instead of a message.
const webNote = (target: string, text: string, live = false) => emit("outbox", { ts: now(), kind: "out", source: "gateway", target, text, update_key: "progress", ...(live ? { live } : {}) });
export const receiptNote = (how: LaneDelivery): string | undefined =>
	how === "steered" ? "📨 받았어요. 하던 작업에 바로 넣었고, 답이 준비되면 여기로 올게요." : how === "held" ? "📨 받았어요. 사용량 한도가 풀리면 바로 전달할게요." : how === "resumed" ? "📨 받았어요. 멈춰 있던 세션을 다시 시작해서 전달했어요." : undefined;
function endedOr(lane: string, error: unknown): unknown {
	const l = lanes.get(lane);
	const ended = !l || (!l.proc && !l.waiting && (!l.sessionFile || !existsSync(l.sessionFile)));
	return ended && !(error instanceof LaneRuntimeMismatch) ? new SessionEnded(lane) : error;
}
/** An owner message that could not reach its session: the failed state on the message and a gateway message in that chat. The owner reads Korean with no path, the raw reason goes to the log; returns the error the caller ends with. */
export function laneFailed(target: string, lane: string, ref: string | undefined, error: unknown, replyTo?: string): unknown {
	const cause = endedOr(lane, error);
	log(`lane ${lane}: owner message not delivered: ${(error as Error).message}`);
	const said = cause instanceof LaneRuntimeMismatch ? cause.message : cause instanceof SessionEnded ? `세션 ${lane}은(는) 이미 끝나서 전달하지 못했어요. 이 일은 메인에게 맡겨 주세요.` : `지금은 세션 ${lane}에 전달하지 못했어요. 잠시 뒤에 다시 해 주세요.`;
	emitDelivery(target, ref, "failed", said.slice(0, 200));
	void out(target, said, replyTo, { source: "gateway", nk: "undelivered" }).catch(e => log(`lane failure notice failed: ${e}`));
	return cause;
}
type OutJob = { target: string; text: string; replyTo?: string; extra: Record<string, unknown> };
const jobAnswers = (j: OutJob) => (j.extra.source === undefined || j.extra.source === "orchestrator" ? j.replyTo : undefined);
// The web draws a bot message that replies to an owner message with that message quoted, as it does for the owner's own replies.
const replyQuote = (id?: string) => {
	const m = id ? ownerMessage(id) : undefined;
	return id && m?.text.trim() ? { reply: { id, author: m.author ?? "", content: m.text.trim().slice(0, 300) } } : {};
};
const emitOut = (j: OutJob, t: string): string => {
	// What another session posted into its conversation is what main's digest carries; progress notes and notices are not exchanges.
	if (!j.extra.update_key && (j.extra.source === undefined || j.extra.source === "orchestrator")) digest.note(convs.keyOf(j.target), "bot", t, Date.now(), typeof j.extra.session === "string" ? j.extra.session : undefined);
	const ts = now();
	emit("outbox", outEvent({ ts, kind: "out", source: "orchestrator", target: j.target, text: t, reply_to: j.replyTo ?? null, ...replyQuote(j.replyTo), ...j.extra }, threadHome, threadMail));
	return ts;
};
const askedAtMs = (id: string): number | undefined => {
	if (isSnowflake(id)) return snowflakeTime(id);
	const at = Date.parse(ownerMessage(id)?.ts ?? "");
	return Number.isNaN(at) ? undefined : at;
};
const lateFor = (target: string, replyTo: string | undefined) => isLate(replyTo, lastOwner.get(target), replyTo ? askedAtMs(replyTo) : undefined);
const lateRequest = (target: string) => {
	const q = convs.forTarget(target)?.queue ?? queue, id = lateRequestId(target, q.current(), lastOwner.get(target), askedAtMs);
	return id && !q.isAnswered(id) ? id : undefined;
};
function markShown(target: string, done: Waiting[]): void {
	for (const w of done) {
		emitDelivery(target, w.ref, "answered");
		convs.markAnsweredAll(w.ref);
		convs.markAnsweredAll(w.by);
	}
	recheckAnswered(target);
}
// An answer that named another message of the burst also answered these: each shows as answered.
export function settleRefs(target: string, ids: string[]): void {
	const done = ids.flatMap(id => {
		const r = settleWaiting(awaiting.get(target) ?? [], id, false);
		r.keep.length ? awaiting.set(target, r.keep) : awaiting.delete(target);
		return r.done;
	});
	if (done.length) markShown(target, done);
}
// An answer (not a progress note, not a gateway notice, not a held approval card shown later) settles the owner messages waiting in this conversation.
function settleAnswer(j: OutJob): void {
	if ((j.extra.source === undefined || j.extra.source === "orchestrator") && !j.extra.update_key && !j.extra.queued && !j.extra.keepsOpen) {
		if (!j.extra.keepProgress) void livestatus.stop(j.target);
		const { done, keep } = settleWaiting(awaiting.get(j.target) ?? [], j.replyTo, isLocal(j.target) && !(j.extra.cross === "dotz_send" && Boolean(j.replyTo)), (convs.forTarget(j.target)?.queue ?? queue).waitingIds(j.target));
		keep.length ? awaiting.set(j.target, keep) : awaiting.delete(j.target);
		if (convs.keyOf(j.target) === MAIN) directRelay.ackDelivered();
		// One truth: a message shown as answered is answered for the prompt queue too (deferred wait, pending.json, restart replay).
		// An answer that names the last message of a burst (`by`) leaves the burst's other prompts open otherwise.
		markShown(j.target, done);
	}
}
// Everything after the text is final: the delivery states, then the web is done or the send ledger (kept on disk) takes over.
function handOver(j: OutJob, sent: string): Promise<{ delivered: boolean; reason?: string; ids?: string[] }> {
	settleAnswer(j);
	// Web only: a web conversation, a kind the owner switched off for Discord (hub/discord-post.ts), or a gateway alert that repeats one Discord already has.
	// `discord_route`: the post's own app or monitor decided it (a monitor's 디스코드에도 보내기 switch, hub/watch-settings.ts), over the class switch.
	const toDiscord = typeof j.extra.discord_route === "boolean" ? j.extra.discord_route : route({ target: j.target, text: j.text, extra: { ...j.extra, ...(threadMail(j.target) ? { mail: true } : {}) }, replyTo: j.replyTo }).messengers.discord;
	if (isLocal(j.target) || j.extra.repeat === true || j.extra.hushed === true || !toDiscord || !discord.status.enabled) {
		convs.markAnsweredAll(jobAnswers(j));
		return Promise.resolve({ delivered: true });
	}
	// Late: the owner wrote something newer meanwhile or the request is old. Discord shows it as a reply that pings him; a web
	// message has no Discord message to reference, so the request is quoted in the text instead.
	const answers = jobAnswers(j);
	const late = answers !== undefined && lateFor(j.target, answers);
	const original = late && answers && !isSnowflake(answers) ? ownerMessage(answers) : undefined;
	const text = original ? withQuote(sent, lateQuote(original, TZ)) : j.extra.system ? `-# ${sent}` : sent;
	return sends.submit(j.target, text, replyRef(j.target, j.replyTo, lastOwner.get(j.target), late), answers, late);
}
// Posts still in the output-language rewrite: the restart gate waits for them, shutdown lands what is left with the original text.
export const replies = createInflight<OutJob>(j => {
	const safe = scrubOutbound(j.target, j.text);
	emitOut(j, safe);
	void handOver(j, safe).catch(e => log(`reply to ${j.target} failed at shutdown: ${e}`));
	log(`reply to ${j.target} landed untranslated at shutdown (${safe.length} chars)`);
});
// One send-approval card at a time per conversation, and no second post of an open card (hub/approval-queue.ts).
const HELD = join(DATA_DIR, "approval-queue.json");
export const convOfTarget = (target: string) => eventTarget(outEvent({ ts: "", kind: "out", source: "orchestrator", target, text: "" }, threadHome, threadMail)) ?? "main";
// Whether the item behind a card was handled elsewhere (hub/main.ts wires the apps' facts, as it does for notices.ts settleHandledDrafts).
let refHandled: (ref: string, conv: string) => boolean | Promise<boolean> = () => false;
export const setRefHandled = (fn: typeof refHandled): void => void (refHandled = fn);
let itemOfDown = false;
const storeDown = (line: string): void => {
	if (!itemOfDown) log(`approval cards: the reply draft store cannot be read, cards are matched by their own refs until it can (${line})`);
	itemOfDown = true;
};
const handWritten = (ref: string): boolean => !ref.startsWith("mail:") && unlessUnreadable(() => useReplies()?.knows(ref) === false, false, storeDown);
const openElsewhere = (ref: string, conv: string): boolean => draftCardsOf(ref).some(c => c.to !== conv);
export const approvals = createApprovalQueue({
	convOf: convOfTarget,
	openRefs: openDraftRefs,
	// The bot's `mail:<id>` card and the app's reply draft of that mail are one item.
	itemOf: (conv, ref, text) => {
		const key = unlessUnreadable<string | undefined>(() => mailItemKey(ref, conv, draftHeads), undefined, storeDown);
		if (key === undefined) return ref;
		itemOfDown = false;
		if (key !== ref || !handWritten(ref)) return key;
		return handMailKey(conv, text ? cardDraft(text) : draftCardsOf(ref, conv)[0]?.draft) ?? ref;
	},
	handWritten,
	openElsewhere,
	openText: openDraftText,
	repost: reviseDraftCard,
	// A ref whose card is open in another conversation is handled there: a second copy (held here, or posted again) would ask twice.
	handled: (ref, conv) => openElsewhere(ref, conv) || refHandled(ref, conv),
	// A held card goes out with the text its store holds when it is released (hub/reply-actions.ts ask).
	fresh: ref => useReplies()?.ask(ref) ?? Promise.resolve(undefined),
	post: (target, text, extra) => void out(target, text, undefined, { ...extra, queued: true, ...(extra.session ? { cross: "approval" } : {}) }).catch(e => log(`held approval card to ${target} failed: ${e}`)),
	rewrite: (conv, card, next) => {
		// A card that replaces the open one keeps what only that one showed (hub/draft-approval.ts keepBrief).
		const text = keepBrief(openDraftText(conv, card.ref) ?? "", next);
		rewriteOpenDraft(conv, card.ref, text);
		const shown = openDraftText(conv, card.ref);
		editCard(card.target, card.ids, card.ref, text, shown === undefined ? undefined : { to: conv, text: shown });
	},
	// The web's 빠른 처리 banner counts held cards too (web/js/30-triage.js): it refetches on this.
	persist: held => {
		writeAtomic(HELD, `${JSON.stringify(held, null, 2)}\n`);
		broadcast({ ts: now(), kind: "approvals", source: "gateway", held: held.length });
	},
	log,
	load: () => loadHeld(HELD, log),
});
// The card of a closed decision shows it on Discord too: first line kept, buttons removed, how it ended (a [file] line would show raw in an edit, so such a text is left).
function closeDiscordCard(to: string, ref: string | undefined, c: { text: string; how: "answered" | "resolved" | "ignored" | "moved"; label: string; target?: string; ids?: string[] }): void {
	const target = c.target ?? (ref ? approvals.targetOf(to, ref) : undefined);
	const ids = c.ids?.length ? c.ids : ref ? approvals.idsOf(to, ref) : undefined;
	if (!target || !ids?.length || isLocal(target) || !route({ target }).messengers.discord) return;
	const text = closedCardText(c.text, c.how, c.label);
	if (/^\s*\[file\]\s/m.test(text)) return;
	ids.forEach((id, i) => void discord.edit(target, id, i === 0 ? text : text.split("\n").slice(1).join("\n"), { clearComponents: true }).catch(e => log(`approval card ${ref} not closed on Discord: ${e}`)));
}
/** The card of draft `ref` was posted again below it (a confirm card, hub/reply-wire.ts): its old Discord message says so, buttons cleared. */
export const cardMoved = (to: string, ref: string, c: { text: string; target: string; ids: string[] }): void => closeDiscordCard(to, ref, { ...c, how: "moved", label: "" });
/** A send of draft `ref` changed state (hub/reply-wire.ts reportSend): its Discord card shows it in place, the buttons kept so a failed one can be sent again. */
export function showSendOnCard(conv: string, ref: string, state: string, why = "", left = 0): void {
	const openNotice = allNotices().findLast(n => n.decision?.state === "open" && n.decision.to === conv && n.decision.draft?.ref === ref);
	const storedCard = openNotice?.decision?.card;
	const target = approvals.targetOf(conv, ref) ?? storedCard?.target;
	const ids = approvals.idsOf(conv, ref) ?? storedCard?.ids;
	const text = openNotice?.text ?? openDraftText(conv, ref);
	if (text !== undefined) {
		if (!target || !text || state === "sent") return;
		const body = text.startsWith("[ask]") ? text : `[ask] ${text}`;
		editCard(target, ids, ref, withSendState(body, state, why, left), { to: conv, text });
		return;
	}
	const closed = answeredDraftCard(conv, ref);
	if (!closed || !["undo", "queued", "slow", "sending", "sent", "failed", "unsure"].includes(state) || isLocal(closed.target) || !route({ target: closed.target }).messengers.discord) return;
	const base = closedCardText(closed.text, closed.how, closed.label);
	const shown = state === "sent" ? `${base}\n-# 보냈어요` : withSendState(base, state, why, left);
	if (/^\s*\[file\]\s/m.test(shown)) return;
	void discord.edit(closed.target, closed.ids[0]!, shown, { clearComponents: true }).then(
		r => r.delivered || log(`approval card ${ref} not edited on Discord: ${r.reason}`),
		e => log(`approval card ${ref} not edited on Discord: ${e}`),
	);
}
onDraftCardRefreshed(n => {
	const d = n.decision;
	if (d?.card && d.draft?.ref) editCard(d.card.target, d.card.ids, d.draft.ref, `[ask] ${n.text}`, { to: d.to, text: n.text });
});
// Any other card that closed with no press (ignored, answered on the web, expired, closed by the bot) turns its buttons off on Discord, its words kept: on its last message, once no open card shares it.
// One that opens again (an ignore taken back, an answer put back) turns them on; a send-approval card (it has a ref) is drawn anew by its own path instead.
const cardButtons = (target: string, ids: string[], on: boolean, last = ids.at(-1)!): void => void (!isLocal(target) && (on || !hasNotice(n => n.decision?.state === "open" && Boolean(n.decision.card?.ids.includes(last)))) && (on ? discord.enableButtons : discord.disableButtons)(target, last).catch(e => log(`card buttons of ${last} not turned ${on ? "on" : "off"} on Discord: ${e}`)));
onDecisionClosed((to, ref, card) => {
	if (card && ref) closeDiscordCard(to, ref, card);
	else if (card?.target && card.ids?.length) cardButtons(card.target, card.ids, false);
	approvals.closed(to, ref);
});
onDecisionReopened((_to, ref, card) => void (!ref && card?.target && card.ids?.length && cardButtons(card.target, card.ids, true)));
// A failed scheduled run's card (hub/schedule-fire.ts failRun) has no post: its open notice goes to Discord through the send ledger, so no second notice is made.
// Its buttons answer that notice (hub/approval-wire.ts discordGatewayAnswer).
onDecision(n => {
	const d = n.decision!, target = n.open === "main" ? "chat" : n.open;
	if (!d.to.startsWith(RUN_DECISION) || isLocal(target) || !discord.status.enabled) return;
	const text = `[ask] ${cardBlock({ subject: n.title, question: "", evidence: d.evidence, options: d.options.map(o => ({ name: unnumbered(o.label), result: o.desc ?? "" })) })}`;
	if (route({ target, text, extra: { source: "gateway" } }).messengers.discord) void sends.submit(target, text).then(r => void (r.ids?.length && markCardsPosted(c => c.id === n.id, target, r.ids)), e => log(`run card ${n.id} not posted to Discord: ${e}`));
});
// Where the open card of `conv` is: its Discord message, when it went there.
const cardLink = (c: { target: string; ids?: string[] }) => (c.ids?.[0] && !isLocal(c.target) && route({ target: c.target }).messengers.discord ? discord.messageLink(c.target, c.ids[0]) : undefined);
// A later post in a conversation whose card still waits pushes the card up out of sight (2026-10-31: "19번 카드는 위에 있어", then
// "어디에있음?", "마지막 카드 어디?"): such a post ends with one line naming the waiting card and linking to it.
function withCardPointer(target: string, text: string): string {
	const c = approvals.openCard(convOfTarget(target));
	return c && c.target === target ? `${text.replace(/\s+$/, "")}\n${cardPointer(c, cardLink(c))}` : text;
}
// A card is the newest post of its conversation while nothing else was posted there after it (a progress line edited in place does not count).
const newestIn = (conv: string, asked: string | undefined, posts: HubEvent[]): boolean => !!asked && !posts.some(e => e.kind === "out" && !e.update_key && e.ts > asked && eventTarget(e) === conv);
// The bot's turn for an owner message names the cards waiting in that conversation, whom each goes to, how it starts and whether it is still the
// newest post there: the bot tells an answer to a card from one to what came after it ("마지막 카드 어디?" is answerable from it too).
const cardsNoteFor = (target: string): string | undefined => {
	const conv = convOfTarget(target), shown = approvals.openCard(conv), open = openDraftCards(conv);
	const posts = open.length ? tailEvents(paths.outbox) : [];
	const cards = open.map(c => ({ ref: c.ref, title: cardTitle(c.text) || c.title, notice: c.id, to: c.draft.to, head: draftHead(c.draft.body), newest: newestIn(conv, c.asked, posts), ...(useReplies()?.revising(c.ref) ? { revising: true as const } : {}), ...(shown?.ref === c.ref ? { progress: shown.progress, link: cardLink(shown) } : {}) }));
	return pendingCardsNote(cards, approvals.heldIn(conv).map(h => h.ref));
};
// A gateway status line (a deferral receipt): `system` on its event makes the web draw a compact system line (opening `worker` with its
// live state) and Discord a small `-# ` line; it is never unread and never pushed (push.ts classify only pushes orchestrator answers).
export const systemNote = (target: string, text: string, system: string, worker?: string, subSource?: string) => out(target, text, undefined, { source: "gateway", nk: "gateway-note", system, ...(worker ? { worker } : {}), ...(subSource ? { subSource } : {}) });
// A session's post stays in its own conversation unless it names a reason (hub/conv-guard.ts); a post with no session (the gateway's) is not checked.
function guarded(session: unknown, target: string, cross?: unknown): string {
	if (typeof session !== "string") return target;
	const g = guardTarget(session, target, t => convs.keyOf(t), typeof cross === "string" ? cross : undefined);
	const line = guardLine(session, target, g);
	if (line) log(line);
	return g.target;
}
export async function out(target: string, text: string, replyTo?: string, extra: Record<string, unknown> = {}): Promise<{ delivered: boolean; reason?: string }> {
	const inHome = guarded(extra.session, target, extra.cross);
	if (inHome !== target) [target, replyTo] = [inHome, undefined];
	// Gateway notices (rate-limit hold, command and limits replies) reply to a message without answering its request.
	const answersOwner = (extra.source === undefined || extra.source === "orchestrator") && !extra.keepsOpen;
	// The orchestrator's marker lines for this conversation's open reply cards (hub/reply-chat.ts): acted on by code, not shown. A send or a drop is
	// the owner's word only in an answer to his message of this conversation (written after the card was shown, a held card never was, and not one he has moved on from: no newer message of his was answered before it); a revise elsewhere is the agent's own.
	if (extra.source === undefined || extra.source === "orchestrator") {
		const conv = convOfTarget(target), held = approvals.heldIn(conv).map(h => h.ref), marks = cardMarkers(text, openRefsOf(conv), unpostedCard, held), replies = useReplies();
		if (marks.posted) (text = marks.rest), log(`card marker send ${marks.posted.join(", ")} in ${target}: no card of it was ever posted, so it is posted here`);
		if (marks.acts.length || marks.unknown.length) {
			const asked = answersOwner && !extra.update_key ? (replyTo ?? lateRequest(target)) : undefined;
			const said = asked ? ownerMessage(asked) : undefined;
			const owner = asked && said?.conv === conv && !said.notOwner ? { owner: { mid: asked, text: said.text } } : {};
			const movedOn = !!asked && !!said && ownerAnsweredSince(conv, asked, said.ts), mayDrop = (ref: string) => { // movedOn: read before this answer settles what its turn read
				const shown = replies?.open(conv).find(c => c.ref === ref)?.shown;
				return !!asked && !!said && !movedOn && (held.includes(ref) || (!!shown && Date.parse(said.ts) > Date.parse(shown)));
			};
			const revised = answersOwner && !extra.update_key && !extra.queued ? (splitDraftCards(marks.rest)?.cards ?? [marks.rest]).map(c => approvals.replaces(target, c)) : [];
			const acts = marks.acts.filter(m => !(m.act === "drop" && revised.includes(m.ref)));
			if (replies) void applyCardMarkers({ ...marks, acts }, { replies, ...owner, mayDrop, cards: replies.open(conv), unhold: ref => approvals.take(conv, [ref], "dropped by the bot's marker"), tell: line => out(target, line, replyTo, { source: "gateway", nk: "gateway-note" }), log }).catch(e => log(`card markers in ${target} failed: ${(e as Error).message}`));
			text = marks.rest;
			// A marker alone still answers the owner's message: it is settled (shown answered, its progress line stopped) as a posted answer is.
			if (!text) return (settleAnswer({ target, text, replyTo: replyTo ?? lateRequest(target), extra }), { delivered: true });
		}
	}
	const said = stripSteerMark(text);
	text = stripLater(said);
	if (typeof extra.session === "string") settleResolves(text, extra.session, replyTo);
	noteProjectInfo(target, text);
	if (said && !stripProjectInfo(text)) return { delivered: true };
	// A gateway post to the alert conversation (a failing watch) is gated like alert() below.
	if (target === "alert" && extra.source === "gateway" && !extra.update_key && repeatAlert(text)) extra = { ...extra, repeat: true };
	if (target === "alert" && answersOwner && extra.nk === undefined && !["fail", "ask"].includes(splitTone(text).tone ?? "")) extra = { ...extra, nk: "answer" };
	// The assistant's send-approval card waits its turn in its conversation (a held card is posted later by the queue, marked `queued`).
	const routed = answersOwner && !extra.update_key && !extra.queued;
	// Every answer and dotz_send of every conversation passes here: a list of options becomes a decision card whoever wrote it (hub/ask-normalize.ts).
	const fromLane = typeof extra.source === "string" && extra.source.startsWith("lane:");
	const body = routed ? normalizeAsk(stripHandoff(text)) : fromLane ? plainBareAsk(stripRecommendMark(stripHandoff(text))) : stripRecommendMark(stripHandoff(text));
	// Several drafts in one post: each is its own card, in the queue below.
	const drafts = routed ? splitDraftCards(body) : undefined;
	if (drafts) {
		let last: { delivered: boolean; reason?: string } = { delivered: true };
		for (const c of drafts.cards) last = await out(target, c, replyTo, extra);
		// The answer written after the last card goes out once, after the cards (it holds no card, so route() never holds it).
		if (drafts.tail) last = await out(target, drafts.tail, replyTo, extra);
		return last;
	}
	const job: OutJob = { target, text: body, replyTo: replyTo ?? (routed ? lateRequest(target) : undefined), extra };
	const routing: { card?: Awaited<ReturnType<typeof approvals.route>>; at?: string } = {};
	let landed = false;
	replies.begin(job);
	let sent: string;
	try {
		sent = await inOrder(target, async () => {
			let t = attachDraftPreviews(await postprocessMediaLines(withDoneLive(await localize(job.text, target, typeof extra.source === "string" ? extra.source : "orchestrator"))));
			if (extra.source === undefined || extra.source === "orchestrator") {
				t = normalizeOwnerProse(cleanBanned(t), { language: lang(), timeZone: TZ });
			}
			t = scrubOutbound(target, t);
			if (asksPersonalInChat(t)) (log(`personal-data ask in chat to ${target}: the form (dotz_auth) is the only way to ask`), steerOrchestrator(msg().personalAskNote));
			if ((extra.source === undefined || extra.source === "orchestrator") && asksLimitStopInChat(t)) (log(`limit-stop ask in chat to ${target}: the gateway applies the owner's setting at a real limit`), steerOrchestrator(msg().limitStopAskNote));
			const failedVerify = answersOwner && !extra.update_key ? await checkProjectPostVerify({ projectKey: convOfTarget(target), trigger: splitTone(t).tone === "done" ? "done" : cardDraft(t) ? "outbound" : undefined, reportText: t }) : undefined;
			if (failedVerify) {
				log(`project verify failed for ${convOfTarget(target)} (${failedVerify.source}): ${failedVerify.summary}`);
				const sk = typeof extra.session === "string" && extra.session ? extra.session : convs.keyOf(target);
				if (sk === MAIN) steerOrchestrator(failedVerify.bounce); else convs.deliverTo(sk, failedVerify.bounce, { target });
			}
			const card = routed ? await approvals.route(target, t, extra) : undefined;
			routing.card = card;
			if (card?.action === "post") t = card.text ?? withCardPointer(target, t);
			if (card?.action === "post" && card.repost) job.extra = { ...job.extra, repost: card.repost.id };
			// False: shutdown already landed this post with the original text.
			landed = replies.end(job);
			if (landed && (!card || card.action === "post")) routing.at = emitOut(job, t);
			return t;
		});
	} finally {
		replies.end(job);
	}
	if (!landed) return { delivered: true };
	const card = routing.card;
	if (card && card.action !== "post") {
		settleAnswer(job);
		return { delivered: true };
	}
	const r = await handOver(job, sent);
	if (card || extra.queued) approvals.posted(target, sent, r.ids);
	if (r.delivered && card?.repost?.card) cardMoved(convOfTarget(target), card.repost.ref, { ...card.repost.card, text: card.repost.was });
	const cardOf = r.ids?.length ? cardRef(sent) : undefined;
	if (cardOf && r.ids) markDraftPosted(convOfTarget(target), cardOf, target, r.ids);
	// The choice cards this post made: their buttons turn off when they close (disableCardButtons).
	if (r.ids?.length && routing.at) markCardsPosted(n => n.at === routing.at && n.decision!.to === convOfTarget(target), target, r.ids);
	return r;
}

// While an owner message waits for its answer the owner sees 👀, typing and, for long work, one progress message edited in
// place (livestatus.ts). Nothing is sent before the answer is ready (owner 2026-10-20: "답변은 준비되고 해야해. 먼저하면
// 안됨"), so the gateway no longer steers the orchestrator into posting a note after 60 s.
export function expectReply(target: string): void {
	if (isLocal(target)) return;
	livestatus.begin(target, turnSource(target));
}
// The activity source of the session that answers `target` (a conversation session's own, main's with sessions off): its turn_end
// is the end of the wait (2026-11-01: a work channel's session answered at 1:40, main's turn never ended, "5분째 작업 중" at 5:00).
export const turnSource = (target: string): string => convs.forTarget(target)?.o.source ?? "orchestrator";
// At gateway start no turn reports progress yet: a web progress line still shown from before (posted after its answer, or the
// gateway stopped mid-turn) is finalized with an empty note, which the page drops.
export function clearLeftWebProgress(): void {
	const open = new Set<string>();
	for (const e of tailEvents(paths.outbox)) {
		if (e.kind !== "out" || typeof e.target !== "string") continue;
		if (e.update_key === "progress" && e.source === "gateway") String(e.text ?? "").trim() ? open.add(e.target) : open.delete(e.target);
		else if (!e.update_key) open.delete(e.target);
	}
	for (const target of open) webNote(target, "");
	if (open.size) log(`cleared ${open.size} progress line(s) left from turns no longer running: ${[...open].join(", ")}`);
}

// The same alert again (hub/alert-gate.ts) is marked on its event (the bell rewrites the first one, no push) and not posted to Discord again.
export function alert(text: string, kind: "alert" | "watch" = "alert"): void {
	const safe = scrubOutbound("alert", text);
	const repeat = kind === "alert" && repeatAlert(safe);
	emit("outbox", { ts: now(), kind: "out", source: "gateway", target: "alert", text: safe, nk: kind, ...(repeat ? { repeat: true } : {}) });
	if (route({ target: "alert", text: safe }).messengers.discord && !repeat) void send("alert", safe).catch(e => log(`alert send failed: ${e}`));
}
export function deliverSpaceAlert(a: SpaceAlertEvent): void {
	recordSpaceAlertNotice(a); const safe = scrubOutbound("alert", `[${a.title}] ${a.body}`.slice(0, 1900)), extra = { source: "gateway", nk: "space-alert", news: true };
	if (route({ target: "alert", text: safe, extra }).messengers.discord) void send("alert", safe).catch(e => log(`space alert discord send failed: ${e}`)); fanoutSpaceAlert(a.spaceId, safe, extra);
}
export function deliverConvergeAlert(text: string, hit?: { spaceId?: string; title?: string; alert?: string; summary?: string }): void {
	if (hit?.spaceId) return deliverSpaceAlert({ spaceId: hit.spaceId, sharedId: hit.spaceId, opId: `converge-${randomUUID()}`, title: hit.title || hit.spaceId, body: (hit.alert || hit.summary || text).trim() || text, at: now(), authorId: "gateway", authorName: NAME, alertKey: `converge:${hit.spaceId}` });
	alert(text, "watch");
}

// Said once per conversation per pause (a pause is known by when it began being announced): the owner's 2nd and 3rd message
// in the same stoppage get no repeat of it (owner 2026-10-26: 멈춤 알림은 한 번만).
const pauseToldIn = new Set<string>();
let pauseToldFor = "";
export function rateLimitNotice(target: string, replyTo?: string): void {
	// The pause of the session that answers this conversation (one not started yet is not paused).
	const orch = convs.forTarget(target)?.o.orch;
	if (orch?.status !== "rate-limited") {
		pauseToldIn.clear();
		pauseToldFor = "";
		return;
	}
	const episode = `${orch.pauseKind ?? ""}:${orch.pauseCause ?? ""}:${orch.pauseProvider ?? ""}`;
	if (episode !== pauseToldFor) {
		pauseToldIn.clear();
		pauseToldFor = episode;
	}
	if (pauseToldIn.has(target)) return;
	pauseToldIn.add(target);
	const until = new Date(orch.rateLimitedUntil), at = Number.isNaN(until.getTime()) ? "한도가 풀리면" : `${until.toLocaleString("ko-KR", { timeZone: TZ, month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" })}쯤`;
	const who = orch.pauseProvider && orch.pauseProvider !== "unknown" ? providerLabel(orch.pauseProvider) : "모델 제공자";
	const text = orch.pauseKind !== "owner" ? `지금 사용량 한도로 멈춰 있어요. ${at} 이어서 처리할게요.` : orch.pauseCause === "auth" ? `지금 ${who} 로그인이 끝나서 멈춰 있어요. 설정 > 계정에서 다시 로그인해 주시면 받은 메시지부터 이어서 처리할게요.` : orch.pauseCause === "billing" ? `지금 ${who} 결제(크레딧) 문제로 멈춰 있어요. 해결되면 받은 메시지부터 이어서 처리할게요.` : "지금 모델 제공자 결제/인증 문제로 멈춰 있어요. 해결되면 받은 메시지부터 이어서 처리할게요.";
	void out(target, text, replyTo, { source: "gateway", nk: "usage-stop" }).catch(e => log(`rate-limit notice to ${target} failed: ${e}`));
}

export async function progress(target: string, key: string, text: string, replyTo?: string, session?: string, cross?: string, ephemeral = false): Promise<{ delivered: boolean; reason?: string; edited?: boolean }> {
	const inHome = guarded(session, target, cross);
	if (inHome !== target) [target, replyTo] = [inHome, undefined];
	const sent = await inOrder(target, async () => {
		let t = scrubOutbound(target, withDoneLive(await localize(stripHandoff(text), target, "orchestrator")));
		if (target === "worklog" && key.startsWith("lane:")) {
			const prefix = claimPrefix(key.slice(5));
			const { head, rest } = splitTone(t);
			if (prefix) t = `${head}${prefix}${dropClaim(rest)}`;
		}
		const ev = outEvent({ ts: now(), kind: "out", source: "orchestrator", target, text: t, update_key: key, ...(target === "worklog" && key.startsWith("lane:") ? { wk: "session" } : {}) }, threadHome, threadMail);
		if (ephemeral) { emitLive(ev); livestatus.notePreview(target, { ...(ev.channel ? { channel: ev.channel } : {}), ...(ev.conv ? { conv: ev.conv } : {}) }); } else emit("outbox", ev);
		return t;
	});
	if (isLocal(target) || !discord.status.enabled || !route({ target, text: sent, extra: { update_key: key }, replyTo }).messengers.discord) return { delivered: true };
	// One evolving status per asking channel: every progress key there edits the same message the gateway's live report
	// uses (worklog and alert keep their per-key entries, e.g. one per lane).
	return discord.progress(target, target === "worklog" || target === "alert" ? key : "progress", sent, replyTo);
}

export const fileRoots = () => allowedRoots([...lanes.values()].flatMap(l => [l.cwd, l.worktree?.path ?? ""]));

// Prompts that were delivered but never answered (the gateway stopped mid-turn) are delivered again on start.
// Returns how many prompts were replayed.
const replayWrap = (text: string) => (isNote(text, "replayLead") ? text : `${msg().replay}\n${text}`);
export const replayToMain = (p: Pick<Pending, "from" | "target">, keyOf: (target?: string) => string): boolean => Boolean(p.from) || keyOf(p.target) === MAIN;
export function replayPending(): number {
	const open = unanswered;
	unanswered = [];
	const stored = convs.restore();
	for (const p of [...open, ...stored.flatMap(r => r.pending)]) if (p.target && p.replyTo && !p.from) awaiting.set(p.target, [...(awaiting.get(p.target) ?? []), ...[...new Set([...(p.refs ?? []), p.replyTo])].map(ref => ({ ref, by: p.replyTo }))]);
	const toMain = [...stored.filter(r => r.key === MAIN).flatMap(r => r.pending)];
	const mine = open.filter(p => replayToMain(p, t => convs.keyOf(t)));
	let n = queue.replay([...mine, ...toMain], replayWrap);
	const byKey = new Map<string, typeof open>();
	for (const p of open.filter(p => !mine.includes(p))) byKey.set(convs.keyOf(p.target), [...(byKey.get(convs.keyOf(p.target)) ?? []), p]);
	for (const r of stored) if (r.conv && r.pending.length) byKey.set(r.key, [...(byKey.get(r.key) ?? []), ...r.pending]);
	for (const [key, list] of byKey) n += convs.queueOf(key).replay(list, replayWrap);
	return n;
}

export const replayOpen = () => queue.reopen(replayWrap);

export function cancelOwnerTurn(c: Conv = mainConv): string | undefined {
	const target = c.queue.cancel();
	if (!target) return undefined;
	if (c.key === MAIN) directRelay.requeueDelivered();
	for (const w of c.bg.list().filter(w => w.status === "running" && w.target === target))
		void c.bg.cancel(w.id).then(r => (r.ok ? log(`worker ${w.id} cancelled with its request`) : log(`worker ${w.id} not cancelled: ${r.error}`)));
	void out(target, "중단했어요.", undefined, { source: "gateway", nk: "gateway-note" }).catch(e => log(`cancel notice to ${target} failed: ${e}`));
	return target;
}

function wireAnswers(c: Conv): void {
	c.o.setOwnerCancel(() => cancelOwnerTurn(c));
	c.o.setWorkerHandlers(c.queue.workersSpawned, c.queue.workersDone, c.queue.workersSteered);
	c.o.setStuckHandler(minutes => {
		const target = c.queue.current()?.target ?? (c.key === MAIN ? undefined : c.primary);
		if (!target) return log(`stuck turn of ${c.key} (${minutes} min): no conversation to tell`);
		void out(target, `작업이 ${minutes}분 동안 멈춰 있어서 끊고 다시 이어가요.`, undefined, { source: "gateway", nk: "gateway-note" }).catch(e => log(`stuck notice to ${target} failed: ${e}`));
	});
	c.o.setStuckGuard(() => hasNotice(n => n.kind === "decision" && n.decision?.state === "open" && (n.decision.to === c.primary || (c.key === MAIN && (n.decision.to === "main" || n.decision.to.startsWith("auth:"))))) || pendingWaits().some(w => w.session === c.key));
	c.o.setAnswerHandlers(
		text => { const abort = c.queue.onPrompt(text); if (!abort) ownerTurnHook?.("start", c.key, text); return abort; },
		answer => {
			noteProjectInfo(c.queue.current()?.target ?? c.primary, answer);
			settleResolves(answer, c.key, c.queue.current()?.replyTo);
			c.queue.onAnswer(cleanBanned(stripProjectInfo(answer) || stripResolves(answer)));
		},
		c.queue.onText,
		failed => c.queue.settleTurn(failed),
	);
	if (c.key === MAIN) {
		c.o.setTurnHeader(() => [turnHeader(), digest.take(MAIN)].filter(Boolean).join("\n"));
		c.o.setAlertHandler(alert);
	} else {
		c.o.setTurnHeader(() => digest.takeInto(c.key));
		c.o.setAlertHandler(text => {
			const name = c.meta.name?.trim() || channelTitle(c.primary);
			alert(GENERIC_TITLES.has(name) ? text : `[${name}] ${text}`);
		});
	}
}

let convIdle: (key: string) => void = () => {};
export const onConvIdle = (fn: (key: string) => void): void => void (convIdle = fn);
let ownerTurnHook: ((phase: "start" | "end", convKey: string, promptText?: string, meta?: { deferredTargets?: string[]; rewritePending?: boolean }) => void) | undefined;
export const setOwnerTurnHook = (fn: typeof ownerTurnHook): void => void (ownerTurnHook = fn);

setWiring(c => {
	let bg: ReturnType<typeof createBgWork> | undefined;
	const q = makeQueue(c.key, c.o, join(c.dir!, "pending.json"), () => bg);
	bg = sessionBg(c.key, c.o, q);
	Object.assign(c, { queue: q, bg });
	wireAnswers(c);
	c.o.setRestartedHandler(lead => q.reopen(leadWith(replayWrap, lead)));
	c.o.setIdleHandler(() => { q.redeliverSteered(); convIdle(c.key); });
	c.o.setErrorHandler(e => void out(c.primary, errorAsk(NAME, e), undefined, { source: "gateway", nk: "decision" }).catch(err => log(`error ask to ${c.primary} failed: ${err}`)));
	return { queue: q, bg };
});

setScheduleOut(out);
export function installDelivery(): void { setScheduleOut(out); livestatus.setWebProgress((target, text) => webNote(target, text, !!text)); wireAnswers(mainConv); }
