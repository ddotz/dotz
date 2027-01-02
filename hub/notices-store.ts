// The notice list: load, save, upsert, the event feed, settling, replay. A part of the notice store split out of hub/notices.ts, code unchanged.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { log, now, paths } from "./config.ts";
import type { DraftApproval } from "./draft-approval.ts";
import { askDefaults } from "./ask-options.ts";
import { FILLER_QUESTIONS } from "./choices.ts";
import { alertMatter, quietAlert } from "./alert-gate.ts";
import { boundedMap } from "./bounded.ts";
import { eventTarget, isPeerMessage, tailEvents, type HubEvent } from "./events.ts";
import { classOfNotice, noticeClass } from "./notice-class.ts";
import { kindOf, NOTICE_KINDS, type NoticeKindName } from "./notice-kinds.ts";
import { isSilent, parkedTone } from "./tone.ts";
import { BRACKET_CHANNEL_TAG, describeOutput, humanLabel, isIssue, itemRefOf, loginBlockedIn, PROVIDER_BACK_KO, sentinelMatch, watchLine } from "./watchtext.ts";
import { answerRow, fireRow, restored, runKey, taskRunOf } from "./notices-schedule.ts";
import { resolveItem, type WatchItem } from "./watchitem.ts";
import type { Closing, Decision, DecisionOpt, Notice, NoticeKind, NoticeTone, OwnerSaid } from "./notices-types.ts";
import { ledgerOutboxFields, type LedgerNoticePayload } from "./ledger.ts"; import type { PublicWebOrder } from "./routes-orders.ts";
import { msg } from "./i18n.ts";
import { appBlocked, appOf, closedHooks, decisionHooks, repostHooks, orchestratorUp, stampApp, summarizeWatch, unreadHooks, watchLabelOf } from "./notices-wiring.ts";
import { BACKFILL_DAYS, DAY_MS, FOLD_MS, LOUD, MESSAGE_PREVIEW, NOTICE_CAP, REASK_MS, REPEATS_MAX, REPEAT_TEXT, RESTART_PREFIX, answeredNow, authorOf, clean, closedInfo, repostNote, shownAsStored, unreadDraftRef, coveredByRead, hasChoice, hasExpired, hasExplicitTarget, isAsking, isOpenDecision, keepWatchNewest, laneTone, laterOn, needsAnswer, originOf, refOf, rewrittenDraft, systemTitle, twinOf, typedAnswer, waitKind, waitsOf, wordsClose, wordsOf } from "./notices-rules.ts";
import { GENERIC_TITLES, channelLanes, channelTitle, laneExists, laneOfNotice, laneTitle, launchTitles, noteLaunch, readChannelMap, recordedCwd, stoppedSince } from "./notices-lanes.ts";
import { snapshotResults } from "./files.ts";
import { type ResultFile, type ResultLink, resultFiles, resultLinks } from "./result-refs.ts";
import { broadcast, summary } from "./notices-read.ts";
import { QUIET_MS, awaitingReply, isViewing, noteActiveSpace, ownerWroteAt, quietReplies, spaceOfReply, viewers } from "./notices-viewing.ts";
import { clearHold, clearStaleJudging, decisionsOf, expiresAtOf, fixLegacySendCards, holds, cardKindOf, noteDroppedIds, plainCard, sending } from "./notices-decisions.ts";
import { askedAgain, moreMatches, optionsOf, sameQuestion, withAskedLine } from "./notices-repeat.ts";
import { worklogKind } from "./worklog-kind.ts";
import { en } from "./i18n-en.ts";
import { ko } from "./i18n-ko.ts";
import { createNoticesSync, type NoticeSync } from "./notices-db.ts";
import { readStoredNotices } from "./notices-file.ts";

export let items: Notice[] = readStoredNotices(paths.notices);
let sync: NoticeSync = createNoticesSync(paths.notices, items, () => items, { onError: err => log(`notices exit flush failed: ${err}`) });
// True while backfillNotices replays old events: upsert then neither writes the file nor broadcasts per item.
let replaying = false;
// The file paths on the chips of the stored notices (hub/listed-files.ts).
export const noticeFilePaths = (): string[] => items.flatMap(n => n.files?.map(f => f.path) ?? []);
export const save = (changed?: readonly Notice[]): void => sync.save(changed);
export const flushNotices = (force = false): void => sync.flush(force);

// The 알림 screen does not list quiet records (web/js/31-notices-screen.js nscListed), so the count must not hold what the owner cannot read there.
// A conversation's unread answer (conv) is listed and counted: it is the bell's way to say an answer finished while he was elsewhere.
const unlisted = (i: Notice) => classOfNotice(i).cls === "log";
let unreadBatch: <T>(fn: () => T) => T = fn => fn();
export const setUnreadBatch = (fn: <T>(run: () => T) => T): void => void (unreadBatch = fn);
export const runUnreadBatch = <T>(fn: () => T): T => unreadBatch(fn);
export const unreadCount = () =>
	unreadBatch(() => {
		const at = now();
		const blocked = new Map<string, boolean>();
		return items.reduce((n, i) => {
			if (i.read || i.dismissed || unlisted(i) || (i.decision?.state === "open" && (hasExpired(i.decision, at) || i.decision.hold?.state === "held"))) return n;
			const key = i.app ? `${i.kind}|a:${i.app}|${i.watch ?? ""}` : `${i.kind}|${i.watch ?? ""}|${i.src ?? ""}|${i.open ?? ""}|${i.decision?.to ?? ""}`;
			let skip = blocked.get(key);
			if (skip === undefined) {
				skip = appBlocked(i);
				blocked.set(key, skip);
			}
			return n + (skip ? 0 : 1);
		}, 0);
	});

// The clock of a backfill (its `nowMs`): what is old is judged at the time the replay is for, not by the wall clock.
let replayClock: number | undefined;
export function pruneWatch(): boolean {
	const kept = keepWatchNewest(items, replayClock ?? Date.parse(now()));
	if (kept === items) return false;
	const prev = items;
	items = kept;
	sync.dropMissing(prev, kept, replaying);
	return true;
}
// Oldest read item goes first; when everything is unread, the oldest one. An open decision is never dropped, nor is a closed card whose send
// failed until it is handled or dismissed (the owner has not seen the failure yet). One sort and one filter, however far over the cap the store is.
const keptByTrim = (i: Notice): boolean => isOpenDecision(i) || ((i.decision?.send?.state === "failed" || i.decision?.send?.state === "queued") && !i.handled && !i.dismissed);
function trim(): void {
	const over = items.length - NOTICE_CAP;
	if (over <= 0) return;
	const records = new Set(items.filter(i => i.kind === "worklog" && !i.decision && unlisted(i)));
	const drop = new Set(items.filter(i => !keptByTrim(i)).sort((a, b) => Number(records.has(b)) - Number(records.has(a)) || Number(b.read) - Number(a.read) || (a.updated < b.updated ? -1 : a.updated > b.updated ? 1 : 0)).slice(0, over));
	if (!drop.size) return;
	items = items.filter(i => !drop.has(i));
	sync.drop(drop, replaying);
}

type Input = { kind: NoticeKind; tone: NoticeTone; title: string; text: string; open: string; files?: ResultFile[]; links?: ResultLink[]; key?: string; watch?: string; by?: string; ref?: string; item?: WatchItem; read?: boolean; unread?: boolean; src?: string; at?: string; msg?: string; repeat?: boolean; fold?: boolean; wk?: string; wst?: string; nk?: NoticeKindName; space?: string; ledger?: LedgerNoticePayload; order?: PublicWebOrder };
// The row a monitor report joins: the watch's newest row when it is under a day old, has the same tone and no card on either side, and neither is a
// report with nothing new (log). One pass over the list.
function foldTarget(i: Input, at: string): Notice | undefined {
	if (i.item || i.kind !== "watch") return undefined;
	const name = i.watch ?? i.title;
	let head: Notice | undefined;
	for (const n of items) if (n.kind === "watch" && !n.dismissed && (n.watch ?? n.title) === name && (!head || n.updated > head.updated)) head = n;
	if (!head || head.item || head.key || head.tone !== i.tone || Math.abs(Date.parse(at) - Date.parse(head.updated)) >= FOLD_MS) return undefined;
	const mine = noticeClass({ kind: i.kind, tone: i.tone, text: i.text, nk: i.nk }).cls, theirs = classOfNotice(head).cls;
	return mine === "log" || theirs === "log" || mine !== theirs || waitKind(head) !== waitKind({ ...head, text: i.text }) ? undefined : head;
}
// A failure or lost login closes by this time (hub signals: a rerun that passed, a watch or the provider back).
function closeWaiting(pick: (n: Notice) => boolean, at: string): Notice[] {
	const hit = items.filter(n => waitsOf(n) && pick(n));
	for (const n of hit) n.handled = at;
	if (hit.length && !replaying) {
		sync.rows(hit);
		for (const n of hit) broadcast({ ts: at, kind: "notice", source: "gateway", item: n, unread: unreadCount() });
	}
	return hit;
}

export const ANSWER_REPUSH_MS = 5 * 60_000;
const answerPushed = boundedMap<string, number>(500, { lru: true });
export function upsert(i: Input): Notice {
	const at = i.at ?? now();
	const old = i.key ? sync.byKey.get(i.key) : i.fold ? foldTarget(i, at) : undefined;
	const folded = !i.key && i.fold === true && old !== undefined;
	const wasUnread = old ? !old.read && !old.dismissed : false, prevAt = old?.at, prevRef = old?.ref;
	const quiet = appBlocked({ kind: i.kind, app: i.kind === "watch" ? appOf(i as unknown as Notice) : undefined, ...(i.watch ? { watch: i.watch } : {}), src: i.src ?? i.open, open: i.open });
	if (quiet && old) return old;
	let item: Notice;
	if (old) {
		const reopened = (LOUD.has(i.tone) && i.tone !== old.tone) || (i.kind === "result" && i.text !== old.text) || i.unread === true;
		const waited = waitKind(old), closed = waited && !waitsOf(old);
		if (i.repeat || folded) old.repeats = [{ at: old.at ?? old.ts, text: old.text.slice(0, REPEAT_TEXT).replace(/[\uD800-\uDBFF]$/, "") }, ...(old.repeats ?? [])].slice(0, REPEATS_MAX);
		Object.assign(old, { kind: i.kind, tone: i.tone, title: i.title, text: i.text, open: i.open, src: i.src ?? i.open, at, updated: at });
		if (i.msg) old.msg = i.msg;
		else delete old.msg;
		if (!replaying) for (const k of ["files", "links"] as const) {
			if (i[k]) old[k] = i[k] as never;
			else delete old[k];
		}
		if (i.by) old.by = i.by; if (i.ref) old.ref = i.ref; if (i.watch) old.watch = i.watch; if (i.item) old.item = i.item;
		if (i.ledger) old.ledger = i.ledger; if (i.order) old.order = i.order; if (i.space) old.space = i.space; else delete old.space;
		if (i.read) old.read = true;
		else if (reopened || (folded && !closed)) {
			old.read = false;
			delete old.dismissed;
			delete old.ignored;
		}
		// A new failure (or one that changed from another tone) waits again; a repeat of a closed one does not reopen it.
		const waits = waitKind(old);
		if (waits && (!waited || reopened)) old.handled = null;
		else if (!waits && old.handled === null) old.handled = at;
		item = old;
	} else {
		item = { id: randomBytes(4).toString("hex"), ts: at, updated: at, kind: i.kind, tone: i.tone, title: i.title, text: i.text, open: i.open, src: i.src ?? i.open, at, ...(i.msg ? { msg: i.msg } : {}), ...(i.files ? { files: i.files } : {}), ...(i.links ? { links: i.links } : {}), ...(i.key ? { key: i.key } : {}), ...(i.watch ? { watch: i.watch } : {}), ...(i.by ? { by: i.by } : {}), ...(i.ref ? { ref: i.ref } : {}), ...(i.item ? { item: i.item } : {}), ...(i.space ? { space: i.space } : {}), ...(i.ledger ? { ledger: i.ledger } : {}), ...(i.order ? { order: i.order } : {}), read: i.read === true };
		if (waitKind(item)) item.handled = null;
		if (!quiet) {
			items.push(item);
			sync.add(item);
			trim();
		}
	}
	if (quiet) return item;
	if (i.nk) item.nk = i.nk;
	else delete item.nk;
	if (i.wk) {
		item.wk = i.wk;
		if (i.wst) item.wst = i.wst;
		else delete item.wst;
	}
	// The owner's read position may already cover the message this notice points at (read on another device first): it is born read.
	if (!item.read && coveredByRead(item)) item.read = true;
	if (item.kind === "watch") stampApp(item);
	if (i.kind === "watch") pruneWatch();
	if (!replaying) {
		if (sync.byId.has(item.id)) sync.row(item);
		broadcast({ ts: at, kind: "notice", source: "gateway", item, unread: unreadCount() });
		// A folded report is a new matter for the phone even when its row was already unread (hub/push.ts tags it by report time).
		const again = wasUnread && ((item.nk === "space-alert" && (item.ref !== prevRef || at !== prevAt)) || (item.kind === "message" && !!item.key && Date.parse(at) - (answerPushed.get(item.key) ?? Date.parse(prevAt ?? at)) >= ANSWER_REPUSH_MS));
		if ((!wasUnread || folded || again) && !item.read && !item.dismissed) {
			if (item.kind === "message" && item.key) answerPushed.set(item.key, Date.parse(at));
			for (const fn of unreadHooks) fn(item);
		}
	}
	return item;
}

// The files, commits and links a report names (hub/result-refs.ts), kept on its 작업내역 or session-result notice so its row shows them as
// chips. Not while replaying: a rebuild would ask git about every old report at boot.
const CODE_ROOT = join(import.meta.dir, "..");
function resultsOf(raw: unknown, lane?: string): { files?: ResultFile[]; links?: ResultLink[] } {
	const text = String(raw ?? "");
	if (replaying || !/\[file\]|`[~/]|근거\s*:|https?:\/\//.test(text)) return {};
	const files = resultFiles(text), links = resultLinks(text, [lane ? (recordedCwd(lane) ?? "") : "", CODE_ROOT]);
	snapshotResults(files.map(f => f.path));
	return { ...(files.length ? { files } : {}), ...(links.length ? { links } : {}) };
}

// `asks`: the post makes decision items (decisionsOf); an alert post then makes no item of its own, so one message is one notice.
function fromOutbox(e: HubEvent, asks = false): void {
	const target = String(e.target ?? "");
	const key = typeof e.update_key === "string" && e.update_key ? e.update_key : undefined;
	if (key === "progress") return;
	const cleaned = clean(e.text);
	const { text } = cleaned;
	const tone = laneTone(e, cleaned.tone, text);
	if (!text) return;
	const nk = kindOf(e.nk), named = nk ? { nk } : {};
	const restart = RESTART_PREFIX.test(text);
	const by = authorOf(e);
	const back = e.source === "gateway" ? /^(?:\[([^\]\n]+)\]\s*|([^:\n]{1,60}):\s+)(?:recovered\b|다시 정상이에요)/.exec(text) : null;
	const recovered = back?.[1] ?? back?.[2];
	if (recovered) watchRecovered(recovered, e.ts);
	if (target === "worklog" || (restart && target === "web" && e.source === "gateway")) {
		if (key?.startsWith("lane:")) {
			const name = key.slice(5);
			return void upsert({ kind: "result", tone, title: laneTitle(name), text, open: key, key, ...(by ? { by } : {}), ...(target === "worklog" ? { msg: target } : {}), ...resultsOf(e.text, name), at: e.ts, ...named });
		}
		// The gateway's own status lines there (a restart, a model fallback, an account switch, a harness upgrade) are a record, not news: born read.
		// A gateway [ask] / [fail] there still waits, and so does a daily digest with its own title (야간 정리, 토큰 점검).
		const title = systemTitle(text, "작업내역");
		const status = e.source === "gateway" && tone !== "ask" && tone !== "fail" && title === "작업내역";
		const record = tone !== "ask" && tone !== "fail" && tone !== "done" && noticeClass({ kind: "worklog", tone, text, nk }).cls === "log";
		return void upsert({ kind: "worklog", tone, title, text, open: target === "worklog" ? "worklog" : "main", key, read: restart || status || record, ...resultsOf(e.text), ...worklogKind(e), at: e.ts, ...named });
	}
	if (target === "alert") {
		if (asks) return;
		const body = text.replace(BRACKET_CHANNEL_TAG, "");
		// An all-clear of the gateway is born read; a repeat (hub/alert-gate.ts) rewrites the alert it repeats, in place and in its read state.
		const quiet = e.source === "gateway" && quietAlert(body);
		// The provider is back: the logins it stopped on are over (limit-alert noteRecovered said so once for every agent), and so they are when
		// the usage limit lifts (hub/limit-lift.ts), which runs the held work on the same provider (2026-11-14: the stop stayed in 답변 필요).
		const rest = body.replace(/^[^:\n]{1,60}:\s+/, "");
		if (e.source === "gateway" && ((quiet && rest.startsWith(PROVIDER_BACK_KO)) || LIFTED.some(l => rest.startsWith(l)))) providerBack(e.ts);
		const prior = e.repeat === true ? items.findLast(n => n.kind === "alert" && !n.dismissed && n.by === by && alertMatter(n.text) === alertMatter(body)) : undefined;
		if (prior && !prior.key) sync.setKey(prior, `alert:${prior.id}`);
		return void upsert({ kind: "alert", tone, title: systemTitle(body, "알림"), text: body, open: "alert", key: prior?.key ?? key, ...(by ? { by } : {}), ...(refOf(e) ? { ref: refOf(e) } : {}), read: Boolean(recovered) || quiet, ...(prior ? { repeat: true } : {}), at: e.ts, ...named });
	}
	const row = nk && e.source === "gateway" ? NOTICE_KINDS[nk] : undefined;
	const watch = /^ch:\d+$/.test(target) && e.source === "gateway" ? /^\[([^\]\n]+)\]\s*/.exec(text) : null;
	if (watch && row?.cls !== "alert") {
		const ref = recovered ? undefined : itemRefOf(text);
		upsert({ kind: "watch", tone, title: watchLabelOf(watch[1]!), text: text.slice(watch[0].length) || text, open: target, key, read: Boolean(recovered), at: e.ts, ...(recovered || key ? {} : { fold: true }), ...(ref ? { item: resolveItem(ref) } : {}), ...named });
	} else if (row && !asks && (row.cls === "alert" || nk === "ledger")) {
		const open = eventTarget(e) ?? "main";
		upsert({ kind: row.cls === "news" ? "watch" : "alert", tone, title: nk === "ledger" ? "챙길 일" : systemTitle(text, "알림"), text, open, by: "gateway", at: e.ts, ...(nk === "ledger" ? ledgerOutboxFields(e, key) : { key }), ...named });
	}
}

function fromInbox(e: HubEvent): void {
	if (e.kind === "lane_report") {
		const name = String(e.lane ?? "");
		const cleaned = clean(e.text);
		const { text } = cleaned;
		const tone = laneTone(e, cleaned.tone, text);
		if (!name || !text || !LOUD.has(tone)) return;
		return void upsert({ kind: "result", tone, title: laneTitle(name), text, open: `lane:${name}`, key: `lane:${name}`, by: `lane:${name}`, ...resultsOf(e.text, name), at: e.ts });
	}
	if (e.kind === "watch") {
		const recovered = /^recovered\b/.test(String(e.reason ?? ""));
		const name = String(e.watch ?? "");
		const label = humanLabel(typeof e.label === "string" && e.label.trim() ? e.label : name, "");
		if (recovered) watchRecovered(name, e.ts, label);
		// The wake event itself is a message of the 알림 conversation (hub/events.ts eventTarget); the bell gets nothing extra when the
		// orchestrator, which reports in the channel, is up.
		const failed = kindOf(e.nk) === "alert";
		if (!failed && e.to === "orchestrator" && Array.isArray(e.channels) && e.channels.length && orchestratorUp()) return;
		const [head, reason, output] = [label || "모니터링", String(e.reason ?? ""), String(e.text ?? "")];
		const prev = typeof e.prev === "string" ? e.prev : undefined;
		if (failed) return void upsert({ kind: "alert", tone: "fail", title: head, text: clean(watchLine(head, reason, output, { prev })).text || "알림이 왔어요", open: "alert", ...(name ? { watch: name } : {}), by: "gateway", at: e.ts, nk: "alert" });
		const ref = recovered || isIssue(reason) ? undefined : itemRefOf(output);
		const item = upsert({ kind: "watch", tone: "", title: head, text: clean(watchLine(head, reason, output, { prev })).text || "알림이 왔어요", open: "alert", ...(name ? { watch: name } : {}), read: recovered, at: e.ts, ...(recovered ? {} : { fold: true }), ...(ref ? { item: resolveItem(ref) } : {}) });
		if (summarizeWatch && !isIssue(reason) && !recovered && !sentinelMatch(reason, output) && !describeOutput(output, { prev }).readable)
			void summarizeWatch(output).then(summary => summary && retextWatch(item.id, clean(watchLine(head, reason, output, { prev, summary })).text));
		return;
	}
	// A mail that came in (hub/mail.ts post) is the mail app's 새 소식, whether or not it also got a Discord thread: one item per mail thread,
	// opening its conversation (opening it reads the item, routes.ts), and unread again when the thread gets a newer message. The app
	// instance's 새 소식 알림 switch (appBlocked) keeps it out of the bell, its 휴대폰 알림 switch out of the phone (hub/push.ts).
	if (e.kind === "mail" && e.incoming === true && typeof e.mail === "string") {
		const from = String(e.from ?? "");
		const name = from.replace(/\s*<[^>]*>\s*$/, "").replace(/^"(.*)"$/, "$1").trim() || from;
		const open = typeof e.conv === "string" ? e.conv : `mail:${e.mail}`;
		return void upsert({ kind: "watch", tone: "", title: name || "새 메일", text: String(e.subject ?? "") || "(제목 없음)", open, key: open, unread: true, at: e.ts });
	}
	const run = fireRow(e);
	if (run) upsert(run);
}

function fromRunAnswer(e: HubEvent, run: string, loud: boolean): void {
	const prev = sync.byKey.get(runKey(run));
	if (prev?.decision) {
		settleDecision(prev, "", e.ts, true);
		sync.setKey(prev, undefined);
		if (!replaying) sync.row(prev);
	}
	upsert(answerRow(e, run, prev, loud || ["ask", "fail"].includes(clean(e.text).tone)));
}

export function feed(e: HubEvent): void {
	try {
		resolveByReport(e);
		if (e.kind === "lane_start") noteLaunch(e);
		else if (e.kind === "out" && adoptRepost(e)) return;
		else if (e.kind === "out") {
			const ds = decisionsOf(e);
			noteDroppedIds(e, ds);
			fromOutbox(e, ds.length > 0);
			for (const d of ds) putDecision(d, e.ts);
			// A decision message makes only its decision item; any other answer may become the conversation's unread message item
			// (not the reply to a button answer: answerReply).
			const run = taskRunOf(e);
			if (run) fromRunAnswer(e, run, ds.length > 0);
			else if (!answerReply(e) && !ds.length) fromAnswer(e);
		} else if (e.kind === "message" || e.kind === "lane_message") {
			if (!replaying) noteActiveSpace(eventTarget(e) ?? "main", e.refs); answerReply(e);
			ownerReplied(e);
			// The owner answering from a messenger (Discord and the others report no read position) has seen what came before it in that room; a post
			// from the web app reads nothing (the app has its own tap, ✕ and read-all).
			if (!replaying && typeof e.source === "string" && e.source !== "web" && e.source !== "terminal") readConversationNotices(eventTarget(e) ?? "main", e.ts);
		}
		else {
			const ds = decisionsOf(e);
			// One question is one item: an [ask] that made its card makes no report row beside it.
			if (!ds.length || clean(e.text).tone !== "ask") fromInbox(e);
			for (const d of ds) putDecision(d, e.ts);
			// A session's turn-end report goes to its Discord channel as a real message whatever its tone (hub/lanewire.ts): an untagged one
			// (often the answer to the owner) is the session conversation's message item, as its mid-turn answers are.
			if (e.kind === "lane_report" && !ds.length && !answerReply(e)) fromAnswer(e);
		}
	} catch (err) {
		log(`notice feed failed: ${err}`);
	}
}

export function answerReply(e: HubEvent): boolean {
	if (e.kind === "message" || e.kind === "lane_message") {
		const button = (Array.isArray(e.picks) && e.picks.length > 0) || typeof e.decision === "string";
		const conv = eventTarget(e) ?? "main";
		if (button && !replaying) awaitingReply.set(conv, Date.parse(e.ts) || Date.now());
		else awaitingReply.delete(conv);
		return false;
	}
	if (e.kind !== "out" && e.kind !== "lane_report") return false;
	if (quietReplies.has(e.ts)) return true;
	const src = String(e.source ?? "");
	const lane = src.startsWith("lane:") || e.kind === "lane_report";
	if (e.update_key || e.target === "alert" || e.target === "worklog" || (src !== "orchestrator" && !lane)) return false;
	const conv = eventTarget(e) ?? "main", since = awaitingReply.get(conv);
	if (since === undefined) return false;
	awaitingReply.delete(conv);
	const { tone } = clean(e.text);
	if (Date.parse(e.ts) - since > QUIET_MS || tone === "ask" || tone === "fail" || (lane && tone === "done")) return false;
	quietReplies.add(e.ts);
	if (quietReplies.size > 200) quietReplies.delete(quietReplies.values().next().value!);
	return true;
}

// An answer of the assistant or a session (not progress, not a keepalive "ok" / "-") in a conversation nobody is viewing: that
// conversation's one "message" item, rewritten by each later answer. A session's [done] / [fail] already has its result item.
function fromAnswer(e: HubEvent): void {
	if (replaying) return;
	const src = String(e.source ?? "");
	const lane = src.startsWith("lane:");
	if (e.update_key || e.hushed === true || e.target === "worklog" || e.target === "alert" || (src !== "orchestrator" && !lane)) return;
	const { tone, text } = clean(e.text);
	if (!text || /^(?:ok|-)$/i.test(text) || isSilent(String(e.text ?? "")) || (lane && LOUD.has(tone))) return;
	// A [run] report only edits the session's progress line on Discord, unless it answers the owner (hub/lanewire.ts `running`).
	if (e.kind === "lane_report" && parkedTone(tone || undefined) && e.answering !== true) return;
	const conv = eventTarget(e) ?? "main";
	if (isViewing(conv)) return;
	const preview = text.replace(/\s+/g, " ");
	// A closing report (its session already exited) may update the text of a notice the owner has read, but not re-open it.
	const owner = conv.startsWith("lane:") ? conv.slice(5) : conv.startsWith("ch:") ? channelLanes().get(conv) : undefined;
	const closing = [owner, lane ? src.slice(5) : undefined].some(name => name !== undefined && stoppedSince(name) !== undefined);
	const sp = spaceOfReply(conv, e.text), title = conv.startsWith("lane:") ? laneTitle(conv.slice(5)) : conv === "alert" ? "알림" : conv === "worklog" ? "작업내역" : channelTitle(conv);
	upsert({ kind: "message", tone: "", title, text: preview.length > MESSAGE_PREVIEW ? `${preview.slice(0, MESSAGE_PREVIEW - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : preview, open: conv, key: `msg:${conv}`, unread: true, src: conv, at: e.ts, ...(sp ? { space: sp } : {}), read: closing && sync.byKey.get(`msg:${conv}`)?.read === true });
}

// A repeat of an ask that is already answered or ignored makes its twin item before putDecision sees it: that twin ends the same way.
function closeRepeat(old: Notice, at: string): void {
	const hit = items.filter(n => n.at === at && twinOf(old, n) && !n.read);
	for (const n of hit) {
		n.read = true;
		if (old.ignored) n.ignored = old.ignored;
	}
	if (hit.length && !replaying) {
		sync.rows(hit);
		for (const n of hit) broadcast({ ts: at, kind: "notice", source: "gateway", item: n, unread: unreadCount() });
	}
}

// A card posted again at the bottom (a confirm card, hub/notices-drafts.ts repostDraftCard) is the open notice it names, now asked by this post: a
// web quote of it names the card and it counts as the newest post there. No second notice is made.
function adoptRepost(e: HubEvent): boolean {
	const cand = typeof e.repost === "string" ? sync.byId.get(e.repost) : undefined;
	const n = cand && isOpenDecision(cand) ? cand : undefined;
	if (!n) return false;
	n.decision!.reply_to = e.ts;
	if (!replaying) sync.row(n);
	return true;
}

function closeCardsWrittenBackTo(to: string, at: string, keep?: Notice, by?: string): void {
	const since = ownerWroteAt.get(to);
	if (since && since <= at) for (const i of items) if (i !== keep && isOpenDecision(i, at) && hasChoice(i) && !i.decision!.draft && i.decision!.to === to && !laterOn(i.decision) && !i.decision!.card_id && i.by === by && !holds.by.has(i.id) && (i.at ?? i.ts) < since) settleDecision(i, "", at, true);
}

export function putDecision(d: { key: string; title: string; detail: string; to: string; open?: string; options: DecisionOpt[]; group: number; place?: number; replyTo?: string; draft?: DraftApproval; by?: string; ref?: string; assumed?: true; evidence?: string[]; card_id?: string; edit?: Decision["edit"] }, at: string): void {
	const moreOld = d.group === 1 ? moreMatches(items, d, at, holds.by, undefined, true) : [];
	const old = sync.byKey.get(d.key) ?? (d.card_id || Object.values(FILLER_QUESTIONS).includes(d.title) ? undefined : d.draft ? items.findLast(n => n.decision?.to === d.to && !!d.draft!.ref && n.decision.draft?.ref === d.draft!.ref) : (items.findLast(n => n.decision?.to === d.to && !n.decision.draft && !n.decision.card_id && sameQuestion(n.title, d.title)) ?? (moreOld.length === 1 ? moreOld[0] : undefined))), asked = askedAgain(old, d, at);
	if (old?.decision) {
		const openNow = isOpenDecision(old, at);
		if (openNow && old.key === d.key && !asked && !old.decision.more_at) return;
		if (!openNow && !old.decision.expired && !(d.draft && old.key !== d.key) && Date.parse(at) - Date.parse(old.ignored ?? old.decision.answered_at ?? "") < REASK_MS) return void closeRepeat(old, at);
	}
	if (old) sync.setKey(old, d.key);
	if (d.options.length && !d.draft) { closeCardsWrittenBackTo(d.to, at, old, d.by); for (const i of moreMatches(items, d, at, holds.by, old)) settleDecision(i, "", at, true); }
	const open = d.open ?? d.to, expires_at = expiresAtOf(d, at);
	if (d.draft && !shownAsStored(d.draft)) d = { ...d, draft: undefined };
	const decision: Decision = { options: optionsOf(d), kind: cardKindOf({ ...d, options: optionsOf(d) }), ...(d.evidence ? { evidence: d.evidence } : {}), ...(d.card_id ? { card_id: d.card_id } : {}), ...(d.edit ? { edit: d.edit } : {}), to: d.to, ...(d.replyTo ? { reply_to: d.replyTo } : {}), group: d.group, ...(d.place !== undefined ? { place: d.place } : {}), state: "open", ...(expires_at ? { expires_at } : {}), ...(d.draft ? { draft: d.draft } : {}), ...(d.assumed ? { assumed: true as const } : {}), ...(asked ? { asked } : {}) };
	let item: Notice;
	if (old) {
		Object.assign(old, { kind: "decision", tone: "ask", title: d.title, text: withAskedLine(d.detail, asked), open, src: open, at, updated: at, read: false, decision, ...(d.by ? { by: d.by } : {}), ...(d.ref ? { ref: d.ref } : {}) });
		delete old.dismissed;
		delete old.ignored;
		item = old;
	} else {
		item = { id: randomBytes(4).toString("hex"), ts: at, updated: at, kind: "decision", tone: "ask", title: d.title, text: d.detail, open, src: open, at, key: d.key, ...(d.by ? { by: d.by } : {}), ...(d.ref ? { ref: d.ref } : {}), read: false, decision };
		items.push(item);
		sync.add(item);
		trim();
	}
	if (replaying) return;
	// A send card that is not its draft as printed closes at once, saying why, and its session is told to post it again (notices-rules.ts unreadDraftRef);
	// the card posted again from the draft takes the place of the one closed that way.
	const note = repostNote(item);
	if (note) {
		settleDecision(item, msg().draftCardRedo, at);
		for (const fn of repostHooks) fn(item, note);
		return;
	}
	if (sync.byId.has(item.id)) sync.row(item);
	broadcast({ ts: at, kind: "notice", source: "gateway", item, unread: unreadCount() });
	for (const fn of decisionHooks) fn(item);
	if (item.confirms && sync.byId.has(item.id)) sync.row(item);
}

export function settleDecision(item: Notice, answer: string, at = now(), resolved = false, how?: Closing): void {
	const d = item.decision;
	if (!d || d.state !== "open") return;
	clearHold(item);
	d.state = "answered";
	// A resolved matter was not answered: it is marked resolved and carries no answer text.
	if (resolved) d.resolved = true;
	else d.answer = (sending.get(item.id) ?? answer).slice(0, 200).replace(/[\uD800-\uDBFF]$/, "");
	const closing = how ?? (resolved ? { how: "done" as const } : undefined);
	if (closing && (plainCard(d) || closing.how === "external")) Object.assign(d, closing.how === "words" ? { closed_how: "words", words: closing.words } : { closed_how: closing.how });
	delete d.judging;
	delete d.later_until;
	d.answered_at = at;
	item.read = true;
	item.updated = at;
	// The notices made by the same asking event (the alert and message twins) are settled with it.
	if (d.reply_to !== undefined && !items.some(n => n !== item && isOpenDecision(n) && n.decision!.reply_to === d.reply_to))
		readIds(items.filter(n => twinOf(item, n) && !n.read && !n.dismissed).map(n => n.id));
	// An answer on one card of a draft answers the draft: its open cards elsewhere close (resolved); a card closed as misprinted (draftCardRedo) does not.
	if (!resolved && d.draft?.ref && answer !== msg().draftCardRedo) for (const n of items) if (n !== item && isOpenDecision(n) && n.decision!.draft?.ref === d.draft.ref) settleDecision(n, "", at, true);
	if (replaying) return;
	sync.row(item);
	broadcast({ ts: at, kind: "notice", source: "gateway", item, unread: unreadCount() });
	for (const fn of closedHooks) fn(d.to, d.draft?.ref, closedInfo(item, resolved ? "resolved" : "answered"));
}

// The owner wrote in a chat or session: every open decision there is answered by it, unless the message names its decision
// (a button answer carries `decision`), which then settles only that one. A decision with real options takes only a message that answers
// one of them (answersOption): another subject (2026-11-10: "그건 그렇고 날씨 어때?") leaves it open. A message that quotes the asking message of
// a one-question decision (reply.id is that message's ts, the decision's reply_to) is its answer in any words (2026-11-10 19:05: "사이트 배포는 기존에 하던 방식으로 해").
function ownerReplied(e: HubEvent): void {
	// A peer gateway's line arrives as a web message under the owner's login, but he said nothing (2026-11-05: it answered an [ask] nobody had seen).
	if (isPeerMessage(e)) return;
	const to = eventTarget(e) ?? "main", settles = typedAnswer(e, to);
	ownerWroteAt.set(to, String(e.ts));
	const text = String(e.text ?? "").trim();
	const byButton = typeof e.decision === "string" || (Array.isArray(e.picks) && e.picks.length > 0);
	const words: Closing | undefined = byButton ? undefined : { how: "words", words: wordsOf(text) };
	// A typed message is not the answer to a waiting send-approval card (2026-10-31: "19번 카드는 위에 있어", "마지막 카드 어디?" closed it):
	// the card stays open until its buttons answer it or the draft is handled elsewhere (settleHandledDrafts).
	for (const i of answeredNow(items.filter(i => isOpenDecision(i) && !i.decision!.to.startsWith("auth:") && settles(i)), hasExplicitTarget(e))) settleDecision(i, text, e.ts, false, words);
}

function readIds(ids: string[]): void {
	if (!ids.length) return;
	if (!replaying) return void markNoticesRead({ ids }, true);
	for (const id of ids) { const i = sync.byId.get(id); if (i && !isOpenDecision(i)) i.read = true; }
}

// Resolves every asking notice that `pick` accepts and that was raised before `at`. Returns how many it closed. Decisions with options (and
// their alert twins) are skipped unless `named`: the bot named that notice itself.
export function resolveAsks(pick: (i: Notice) => boolean, at: string, named = false, said?: OwnerSaid): number {
	const owned = new Set(items.filter(hasChoice).map(d => d.decision!.reply_to));
	const hit = items.filter(i => isAsking(i) && (i.at ?? i.ts) < at && pick(i) && (named || !(hasChoice(i) || (!i.decision && owned.has(i.at)))));
	for (const i of hit) if (isOpenDecision(i)) settleDecision(i, "", at, true, named ? wordsClose(i, said) : undefined);
	readIds(hit.filter(i => !i.read).map(i => i.id));
	return hit.length;
}

// Signal 1: a session's [done] / [fail] closes what that session asked.
function resolveByReport(e: HubEvent): void {
	if ((e.kind !== "out" && e.kind !== "lane_report") || typeof e.ts !== "string") return;
	const { tone } = clean(e.text);
	if (tone !== "done" && tone !== "fail") return;
	const key = typeof e.update_key === "string" && e.update_key.startsWith("lane:") ? e.update_key : "";
	const who = key || (authorOf(e)?.startsWith("lane:") ? authorOf(e)! : "");
	if (who) resolveAsks(i => originOf(i) === who, e.ts);
}

// Signal 2: an orchestrator turn ends with [done] / [fail] for the request `ref` (the owner message it answers). That closes an ask of the
// orchestrator about the same request, but only one raised in an earlier turn: anything asked in this very turn (even mid-turn, with the same
// reply_to) is still waiting on the owner, and an answer for a different or unknown request closes nothing.
export let orchTurnFrom: string | undefined;
export const orchestratorTurnStarted = (at = now()): void => void (orchTurnFrom = at);
// Signal 3: a watch that failed passes again. Its failure alert (and the choice it carried) is over; the recovery note itself is born read.
function watchRecovered(name: string, at: string, label = name): void {
	if (!name) return;
	const isTitle = (t: string) => t === name || t === label;
	// The gateway's failure alert starts with the watch's label ("<label>: ..."), or "[<name>]" in older text.
	const failed = (i: Notice) => i.kind === "alert" && i.tone !== "ask" && [`[${name}]`, `${name}:`, `${label}:`].some(p => i.text.startsWith(p));
	// Only the gateway's own failure alert for that watch (it may carry a cause-check choice that a pass makes moot), never another author's question.
	resolveAsks(i => (i.by === "gateway" && i.text.startsWith(`[${name}]`)) || (i.kind === "watch" && isTitle(i.title)), at, true);
	// Its failures and lost logins are over (handled), read or not.
	closeWaiting(i => i.ts < at && (failed(i) || (i.kind === "watch" && isTitle(i.title))), at);
	readIds(items.filter(i => !i.read && !i.dismissed && i.ts < at && ((i.kind === "watch" && isTitle(i.title)) || failed(i))).map(i => i.id));
}

const LIFTED = [ko.limitLifted, ko.limitLiftedReset, en.limitLifted, en.limitLiftedReset];
// Signal 3b: the model provider answers again (limit-alert recoveryText). The login stops it raised are over, read or not.
function providerBack(at: string): void {
	const ended = closeWaiting(i => i.kind === "alert" && loginBlockedIn(i.text), at);
	readIds(ended.filter(i => !i.read).map(i => i.id));
}

// A session that no longer exists answers nobody: its questions are closed as resolved, and its notices are read and leave the list and the badge
// (kept in notices.json as dismissed). Every open page hears a notice_dismiss per item.
export function retire(list: Notice[], at = now()): void {
	if (!list.length) return;
	for (const i of list) {
		if (i.decision?.state === "open") settleDecision(i, "", at, true, { how: "gone" });
		i.read = true;
		i.dismissed = true;
	}
	if (replaying) return;
	sync.rows(list);
	const unread = unreadCount();
	for (const i of list) broadcast({ ts: at, kind: "notice_dismiss", source: "gateway", id: i.id, unread });
}

function rerenderPending(): number {
	const pending = items.filter(i => !i.dismissed && i.at && i.kind !== "watch" && i.kind !== "message" && !i.decision?.to.startsWith("auth:") && (isOpenDecision(i) || (!i.read && !i.decision)));
	if (!pending.length) return 0;
	const wanted = new Set(pending.map(i => i.decision?.reply_to ?? i.at!));
	const events: HubEvent[] = [];
	for (const file of [paths.outbox, paths.inbox]) {
		for (const e of tailEvents(file)) {
			if (typeof e.ts === "string" && wanted.has(e.ts) && (e.kind === "out" || e.kind === "lane_report")) events.push(e);
		}
	}
	const kept = items, keptSync = sync;
	let changed = 0;
	for (const e of events) {
		// The current rules draw the event into an empty list (replaying: nothing is saved or broadcast); the stored items take its fields.
		items = [];
		sync = createNoticesSync(paths.notices, items, () => items, { ephemeral: true });
		try {
			const ds = decisionsOf(e);
			if (e.kind === "out") fromOutbox(e, ds.length > 0);
			else fromInbox(e);
			for (const d of ds) putDecision(d, e.ts);
		} catch (err) {
			log(`notice redraw of ${e.ts} failed: ${err}`);
		}
		const fresh = items;
		items = kept;
		sync = keptSync;
		const was = (i: Notice) => JSON.stringify(i);
		const asked = pending.filter(i => isOpenDecision(i) && i.decision!.reply_to === e.ts && !rewrittenDraft(i));
		const drawn = fresh.filter(n => n.decision);
		asked.forEach((i, idx) => {
			const n = drawn.find(d => d.key === i.key) ?? (asked.length === drawn.length ? drawn[idx] : undefined);
			if (!n?.decision) return;
			const before = was(i);
			i.title = n.title;
			i.text = withAskedLine(n.text, i.decision!.asked);
			if (n.key) sync.setKey(i, n.key);
			const d = i.decision!;
			d.options = n.decision.options;
			if (n.decision.evidence) d.evidence = n.decision.evidence;
			else delete d.evidence;
			d.group = n.decision.group;
			if (n.decision.place !== undefined) d.place = n.decision.place;
			if (n.decision.draft) d.draft = n.decision.draft;
			// A card read as its draft when it came keeps it: the stored draft may have changed since by the owner's own edit (its text or recipient).
			else if (d.draft?.ref !== unreadDraftRef(n)) delete d.draft;
			if (n.decision.assumed) d.assumed = true;
			else delete d.assumed;
			if (was(i) !== before) changed++;
		});
		for (const i of pending.filter(p => !p.decision && p.at === e.ts)) {
			const n = fresh.find(f => !f.decision && f.kind === i.kind && f.key === i.key);
			if (!n) continue;
			const before = was(i);
			if (!GENERIC_TITLES.has(n.title)) i.title = n.title;
			i.text = n.text;
			i.tone = n.tone;
			if (was(i) !== before) changed++;
		}
	}
	return changed;
}

// A message of the last day stored as a plain message whose text the current rules read as a decision (a choice-block format the parser learned
// later, e.g. "결정 1:") and that nobody answered in its conversation since: it becomes the decision card it would be today, and the plain
// message item folds (one message, one notice). An answered one stays as it is. Returns how many messages turned into decisions.
function upgradeMessages(nowMs = Date.now()): number {
	const DAY = 86_400_000;   // reconcileStored runs at load, before DAY below exists
	const cands = items.filter(i => i.kind === "message" && !i.dismissed && !i.decision && i.at && Date.parse(i.at) > nowMs - DAY);
	if (!cands.length) return 0;
	const wanted = new Set(cands.map(i => i.at!));
	const outs: HubEvent[] = [], ins: HubEvent[] = [];
	for (const e of tailEvents(paths.outbox)) {
		if (typeof e.ts === "string" && Date.parse(e.ts) > nowMs - DAY && wanted.has(e.ts) && e.kind === "out") outs.push(e);
	}
	for (const e of tailEvents(paths.inbox)) {
		if (typeof e.ts === "string" && Date.parse(e.ts) > nowMs - DAY) ins.push(e);
	}
	let n = 0;
	for (const e of outs) {
		const ds = decisionsOf(e);
		if (!ds.length) continue;
		const conv = eventTarget(e);
		if (ins.some(x => x.ts > e.ts && eventTarget(x) === conv)) continue;
		for (const d of ds) putDecision(d, e.ts);
		for (const i of cands) if (i.at === e.ts) { i.read = true; i.dismissed = true; }
		n++;
	}
	return n;
}

export function reconcileStored(): void {
	replaying = true;
	try {
		const redrawn = rerenderPending() + upgradeMessages() + fixLegacySendCards(items, i => settleDecision(i, "", now(), true)) + clearStaleJudging(items);
		// An open question stored without options (made before ask-options.ts) gets them by the same rule, in memory only: the file keeps what
		// was stored until the item changes for another reason.
		for (const i of items)
			if (i.decision?.state === "open" && !i.decision.options.length && !i.decision.to.startsWith("auth:")) {
				i.decision.options = askDefaults(i.text, i.decision.to.startsWith("mail:"));
				if (i.decision.options.length) i.decision.assumed = true;
			}
		// An open question stored before questions carried their expiry gets one from its own time, so the first sweep after an update
		// closes the ones whose time has passed (a send-approval card and a login request stay without one).
		let expiring = 0;
		for (const i of items) {
			const d = i.decision;
			if (d?.state !== "open" || d.expires_at !== undefined) continue;
			const exp = expiresAtOf(d, i.at ?? i.ts);
			if (!exp) continue;
			d.expires_at = exp;
			expiring++;
		}
		const gone = new Map<string, boolean>();
		const isGone = (name: string) => gone.get(name) ?? (gone.set(name, !laneExists(name)), gone.get(name)!);
		const map = readChannelMap();
		// A channel the gateway no longer has (deleted, or its session closed) answers nobody either.
		const lostChannel = (i: Notice) => {
			const ch = [i.src, i.open].find(c => c && /^ch:\d+$/.test(c));
			return !!map && !!ch && !map.known.has(ch.slice(3));
		};
		const stoppedBefore = (i: Notice, lane: string | undefined) => {
			if (lane === undefined || isOpenDecision(i) || (i.kind !== "message" && i.kind !== "result")) return false;
			const since = stoppedSince(lane);
			return since !== undefined && since <= Date.parse(i.updated);
		};
		const stale = items.filter(i => {
			const lane = laneOfNotice(i, map?.lanes);
			return !i.dismissed && (!i.read || isOpenDecision(i)) && ((lane !== undefined && isGone(lane)) || lostChannel(i) || stoppedBefore(i, lane));
		});
		retire(stale);
		// One message is one notice: an alert item stored next to a decision of the same message (same conversation, same event ts), made before the
		// alert post stopped making its own, is dismissed: kept in the file, never listed or counted.
		const asked = new Set(items.filter(d => d.decision?.reply_to).map(d => `${d.src ?? d.open}|${d.decision!.reply_to}`));
		const twins = items.filter(n => !n.decision && n.kind === "alert" && !n.dismissed && n.at !== undefined && asked.has(`${n.src ?? n.open}|${n.at}`));
		for (const n of twins) {
			n.read = true;
			n.dismissed = true;
		}
		// A title that is a raw channel id (made before the name was known) gets its name.
		let retitled = 0;
		for (const i of items)
			if (/^ch:\d+$/.test(i.title)) {
				i.title = channelTitle(i.title);
				retitled++;
			}
		let read = 0;
		for (const i of items)
			if (!i.read && coveredByRead(i)) {
				i.read = true;
				read++;
			}
		// An expiry given on load is kept in memory like the option defaults: the file is written by the next real change (the sweep's settle).
		if (stale.length || read || retitled || twins.length || redrawn) {
			sync.all();
			log(`notices reconciled on load: ${redrawn} waiting items redrawn by the current rules, ${stale.length} of gone sessions retired, ${read} read by position, ${twins.length} duplicate alert items folded`);
		}
		if (expiring) log(`notices on load: ${expiring} open questions given an expiry from their own time`);
	} finally {
		replaying = false;
	}
}
// One-time fill of an empty store from what the hub already persisted (outbox.jsonl / inbox.jsonl of the last BACKFILL_DAYS days),
// through the same mapping as the live feed: worklog / alert / watch / schedule posts and lane results (one item per lane key, the
// latest). Items older than 24 h come in read, newer ones unread. Idempotent: once notices.json holds anything it does nothing.
// Call it once at startup, after setLaneTitleResolver and before anything posts. Returns the number of items created.
export function backfillNotices(nowMs = Date.now()): number {
	if (items.length) return 0;
	const since = nowMs - BACKFILL_DAYS * DAY_MS;
	const events: HubEvent[] = [];
	for (const file of [paths.outbox, paths.inbox]) {
		if (!existsSync(file)) continue;
		for (const line of readFileSync(file, "utf8").split("\n")) {
			try {
				const e = JSON.parse(line) as HubEvent;
				if (Date.parse(e.ts) >= since) events.push(e);
			} catch {
				continue;
			}
		}
	}
	events.sort((a, b) => a.ts.localeCompare(b.ts));
	replaying = true;
	replayClock = nowMs;
	try {
		for (const e of events) feed(e);
	} finally {
		replaying = false;
		replayClock = undefined;
	}
	// A question older than a day that nobody answered in the replayed history is no longer waiting.
	for (const i of items) if (isOpenDecision(i) && Date.parse(i.updated) < nowMs - DAY_MS) settleDecision(i, "", i.updated, true);
	for (const i of items) {
		if (isOpenDecision(i) || Date.parse(i.updated) >= nowMs - DAY_MS) continue;
		i.read = true;
		if (i.handled === null) i.handled = i.updated;
	}
	if (items.length) sync.all();
	log(`notices backfilled: ${items.length} items from ${events.length} persisted events`);
	return items.length;
}

// The model's sentence arrived for a watch notice: its text is replaced, the notice keeps its place and read state.
function retextWatch(id: string, text: string): void {
	const n = sync.byId.get(id);
	if (!n || !text || n.text === text) return;
	n.text = text;
	sync.row(n);
	broadcast({ ts: now(), kind: "notice", source: "gateway", item: n, unread: unreadCount() });
}

// The owner read a conversation up to `upTo`: every bell item whose source message lives there (and the 알림 / 작업 기록 items of
// those two conversations) up to that point is read too (an open decision stays open until answered).
// `viewed`: the owner only looked at the conversation (/api/read, setViewing): its unread answer, and a mail's new-mail notice (opening the mail is tapping
// that row); nothing else is read by looking.
export function readConversationNotices(conv: string, upTo: string, scope: "all" | "viewed" = "all"): void {
	const seen = (i: Notice) => scope === "all" || i.kind === "message" || conv.startsWith("mail:");
	const ids = items.filter(i => !i.read && !i.dismissed && (i.kind === conv || (i.src ?? i.open) === conv) && (i.at ?? i.ts) <= upTo && seen(i)).map(i => i.id);
	if (ids.length) markNoticesRead({ ids });
}

// `force` is for the hub's own closing paths (an answer settled the ask, a resolving signal): the request body can never set it, so a client's
// view / "read all" leaves every item that needsAnswer unread. The frame always names the ids that were read (never "all"), so clients agree.
export function markNoticesRead(sel: { ids?: unknown; all?: unknown }, force = false): { unread: number } {
	const ok = (i: Notice) => !i.read && !i.dismissed && !(force ? isOpenDecision(i) : needsAnswer(i));
	const hit = sel.all === true ? items.filter(ok) : Array.isArray(sel.ids) ? [...new Set(sel.ids.map(String))].flatMap(id => { const i = sync.byId.get(id); return i && ok(i) ? [i] : []; }) : [];
	if (!hit.length) return { unread: unreadCount() };
	// An unread failure from before `handled` stays on the owner's list once read, like the ones made now.
	sync.markRead(hit, i => i.handled === undefined && !!waitKind(i));
	const unread = unreadCount();
	broadcast({ ts: now(), kind: "notice_read", source: "gateway", ids: hit.map(i => i.id), unread });
	return { unread };
}

// Test hook: an empty store and no per-conversation memory, so a test does not depend on what an earlier test left behind.
export function resetNoticesForTest(): void {
	items = [];
	for (const m of [launchTitles, viewers, awaitingReply, quietReplies, ownerWroteAt, sending, holds.by]) m.clear();
	holds.on = true;
	orchTurnFrom = undefined;
	sync.reset();
}
