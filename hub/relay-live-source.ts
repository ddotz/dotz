import { ownerOnlyCard } from "./approval-wire.ts";
import { isRealMessage } from "./conversations.ts";
import { historyEvents } from "./events.ts";
import { msg } from "./i18n.ts";
import { laneSummary } from "./lanes.ts";
import { allNotices, listNotices, openDecisionNotices } from "./notices.ts";
import { plainCard } from "./notices-decisions.ts";
import { laterOn } from "./notices-rules.ts";
import type { Notice } from "./notices-types.ts";
import { orch } from "./orchestrator.ts";
import { localPeer } from "./peer-monitor.ts";
import { type History } from "./relay-history.ts";
import { type Act, LABEL_MAX, type LiveCard, type LivePlan, type LiveRun } from "./relay-live.ts";
import type { LiveNow } from "./relay-live-send.ts";
import type { RelayNotice, RelayNotices } from "./relay-notices.ts";
import { chatTag, cleanText } from "./relay-snapshot.ts";
import { chatTargetOf } from "./relay-snapshot-source.ts";
import { laneTodo, readTodo } from "./todo.ts";
import { parseTone, stripHandoff, TONE_EMOJI } from "./tone.ts";

// What this computer's live line says (hub/relay-live.ts) and what the owner's requests do here. A request goes through the same handler as the same tap on
// this computer's own web app, so its checks are those; before that, a card only its own screen may settle is refused, and so is a request about a question
// that closed or a turn that ended. Loaded by hub/messenger-jandi.ts only while it is needed.

const refOf = (target: string): string => (target === "main" || target.startsWith("auth:") ? "main" : chatTag(target));
/** A card an answer over the room may settle: a plain question. A send approval, a login, a payment run or a stronger model is answered on this computer. */
const roomCard = (n: Notice): boolean => !!n.decision && !ownerOnlyCard(n) && plainCard(n.decision) && !n.decision.options.some(o => o.action) && !/^(?:auth|schedule):/.test(n.decision.to);

const cardOf = (n: Notice): LiveCard => {
	const d = n.decision!;
	return {
		id: n.id,
		c: refOf(d.to),
		at: d.reply_to ?? n.at ?? n.ts,
		title: n.title,
		...(d.evidence?.length ? { evidence: d.evidence } : {}),
		options: d.options.map(o => ({ n: o.n, label: o.label, ...(o.desc ? { desc: o.desc } : {}), ...(o.detail ? { detail: true as const } : {}) })),
		...(roomCard(n) ? {} : { here: true as const }),
	};
};

export function liveNow(): LiveNow {
	const live = laneSummary().filter(l => l.live), names = new Set(live.map(l => `lane:${l.name}`));
	const runs = Object.entries(localPeer().runs()).filter(([t]) => t === "main" || names.has(t) || /^(?:ch|th):/.test(t));
	const plan = (target: string, phases: LivePlan["phases"]): LivePlan[] => (phases.some(p => p.tasks.some(t => t.status === "pending" || t.status === "in_progress")) ? [{ c: refOf(target), phases }] : []);
	return {
		runs: runs.map(([t, r]): LiveRun => ({ c: refOf(t), kind: r.kind, ...(r.reason ? { reason: r.reason } : {}), ...(r.since ? { since: r.since } : {}), ...(r.detail ? { detail: r.detail } : {}), ...(r.todos ? { todos: r.todos } : {}) })),
		cards: openDecisionNotices().filter(n => !laterOn(n.decision)).map(cardOf),
		plans: [...plan("main", readTodo(orch.sessionFile).phases), ...live.flatMap(l => plan(`lane:${l.name}`, laneTodo({ sessionFile: l.sessionFile as string | undefined, claim: l.claim as { at: string; reopened?: boolean } | undefined }).phases))],
	};
}

/** The conversation a notice belongs to; one the reader has no screen for (a mail, a space) counts as an alert. */
const homeOf = (n: Notice): string => {
	const t = n.decision?.to ?? n.src ?? n.open;
	return t === "worklog" ? t : t === "main" || t.startsWith("auth:") || /^(?:ch|lane):/.test(t) ? refOf(t) : "alert";
};
const NOTICES = 40;
/** This computer's notices as its own 알림 screen lists them (web/js/31-notices-screen.js nscListed), what waits first. */
export function noticesNow(): Omit<RelayNotices, "v" | "at"> {
	const all = (listNotices(300, true).items as Array<Notice & { cls?: string; waits?: "fail" | "login" }>).filter(n => n.cls !== "log" && !n.dismissed);
	const more = all.slice(NOTICES).filter(n => !n.read).length;
	return {
		items: all.slice(0, NOTICES).map((n): RelayNotice => ({
			id: n.id, kind: n.kind, at: n.updated || n.ts, title: n.title, c: homeOf(n), text: n.text,
			...(n.cls ? { cls: n.cls } : {}), ...(n.tone ? { tone: n.tone } : {}), ...(n.read ? { read: true } : {}), ...(n.waits ? { waits: n.waits } : {}), ...(n.ignored ? { ignored: true } : {}),
			...(n.decision ? { state: n.decision.state, ...(n.decision.answer ? { answer: n.decision.answer } : {}) } : {}), ...(n.wk ? { wk: n.wk } : {}), ...(n.wst ? { wst: n.wst } : {}),
		})),
		...(more ? { more } : {}),
	};
}

/** A stop asked for on what this computer said longer ago than this is not taken. */
const STOP_MS = 30 * 60_000;
const targetOf = (ref: string): string | undefined => (ref === "main" ? "main" : chatTargetOf(ref));
async function post(path: string, body: object): Promise<Record<string, unknown>> {
	const r = await localPeer().ask("POST", path, body), b = (await r.json().catch(() => ({}))) as Record<string, unknown>;
	if (!r.ok) throw new Error(typeof b.error === "string" ? b.error : msg().relay.act_refused);
	return b;
}

/** Does one request of the owner; throws the reason when this computer would not. */
export async function actHere(a: Act): Promise<void> {
	const t = msg().relay;
	if (a.action === "answer") {
		const card = allNotices().find(n => n.id === a.card), d = card?.decision;
		if (!d || d.state !== "open") throw new Error(t.act_closed);
		if (!roomCard(card)) throw new Error(t.act_here);
		const o = a.n === undefined ? undefined : d.options.find(x => x.n === a.n);
		if (a.n !== undefined && (!o || cleanText(o.label, LABEL_MAX) !== a.label)) throw new Error(t.act_changed);
		const r = await post(`/api/notices/${encodeURIComponent(card.id)}/answer`, { ...(o ? { n: o.n, label: o.label } : {}), ...(a.note ? { note: a.note } : {}) });
		if (r.already) throw new Error(t.act_closed);
		return;
	}
	if (a.action === "notice") {
		if (a.op === "read") return void (await post("/api/notices/read", { ids: a.ids }));
		const n = allNotices().find(x => x.id === a.ids[0]);
		if (!n) throw new Error(t.act_closed);
		if (n.decision && !roomCard(n)) throw new Error(t.act_here);
		return void (await post(`/api/notices/${encodeURIComponent(n.id)}/${a.op}`, a.for ? { for: a.for } : {}));
	}
	const target = targetOf(a.c), run = target && localPeer().runs()[target];
	// The turn the owner saw, by its start: a request that comes late never stops the next one.
	if (!run || run.kind !== "working" || run.since !== a.since || Date.now() - (a.seen ?? 0) > STOP_MS) throw new Error(t.act_ended);
	if (target.startsWith("lane:")) await post(`/api/lanes/${encodeURIComponent(target.slice(5))}/abort`, {});
	else await post("/api/orchestrator/abort", { target });
}

/** What was said in the conversation with tag `tag` (a session that ended too), or undefined for a tag of none. */
export function historyOf(tag: string, now: number): History | undefined {
	const target = chatTargetOf(tag);
	if (!target) return undefined;
	const said = historyEvents(target, 80).filter(isRealMessage).map(e => {
		const { tone, text } = parseTone(stripHandoff(String(e.text ?? "")));
		return { at: Date.parse(e.ts) || 0, me: e.kind === "message" || e.kind === "lane_message", text: tone ? `${TONE_EMOJI[tone]} ${text}` : text };
	});
	return { v: 1, at: now, said };
}
