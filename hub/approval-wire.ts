// The single-card answers of the web (routes.ts) and Discord (main.ts) on a draft the one reply flow knows (hub/reply-wire.ts), and the one
// approval route left beside /api/reply/*:
//   POST /api/approvals/failed           { op: "report", ref, conv, text }: a session's own CLI send of a draft failed; the card shows it and the owner hears it
import { log } from "./config.ts";
import { answerDecision, type DecisionSend, type Notice, allNotices, draftCardsOf, unreadCount } from "./notices.ts";
import type { Upload } from "./files.ts";
import { refOfQuestion } from "./approval-send.ts";
import { draftActionOf, questionRef } from "./draft-approval.ts";
import { escalations } from "./escalate.ts";
import { type AnswerPick, replies, reportCliFailure, sender } from "./reply-wire.ts";
import { type ActInput, type ActResult, HANDLED_LABEL } from "./reply-actions.ts";
import { reasonOf } from "./reply-reasons.ts";
import { msg } from "./i18n.ts";
import { DECISION_HEAD, unnumbered } from "./choices.ts";
import { heldOf, ownerOnlyCard, settleOpenDecision } from "./notices-answers.ts";
export { ownerOnlyCard };
import { cardKind } from "./notices-decisions.ts";
import { pickedCard } from "./notices-later.ts";
import { noTurnLine } from "./card-answer.ts";
import { RUN_DECISION } from "./notices-schedule.ts";
import { answerRunDecision } from "./schedule-fire.ts";
import { editChainCard } from "./notices-rules.ts";
import { out } from "./outbound.ts";

export { recordAnswer, reportSend, sender, sendTargetOf, settleSends } from "./reply-wire.ts";
import { json } from "./routes-util.ts";

/** The refusal of an answer whose label is not the option's label now: the card changed since the owner looked. */
const STALE_OPTIONS = "카드 선택지가 바뀌었어요. 다시 확인하고 골라 주세요";

/** What a card's picked label asks of the one reply flow, or undefined when the bot reads it (직접 입력, a 고치기 with no words). */
function replyInputOf(ref: string, label: string, note?: string): ActInput | undefined {
	const a = draftActionOf(label);
	if (a === "send" || a === "send-as-is") return { ref, action: "send", ...(a === "send-as-is" ? { asIs: true } : {}) };
	if (a === "send-main" || a === "send-main-as-is" || a === "send-mail") return { ref, action: "send", part: a === "send-mail" ? "mail" : "reply", ...(a === "send-main-as-is" ? { asIs: true } : {}) };
	if (a === "drop" || a === "skip") return { ref, action: a, ...(note?.trim() ? { change: note.trim() } : {}) };
	if (a === "edit" && note?.trim()) return { ref, action: "revise", change: note.trim() };
	return undefined;
}
/** How a pick reached the card: `agent` (the hub token, never the owner's word), `hash` (the version the web page showed; absent: the one the
 * card stored when it was drawn; on Discord always the one its message shows, hub/notices-drafts.ts) and `text` (고치기 with the owner's own text: saved first, then his words, if any, revise it). */
type CardPick = { surface: "web" | "discord"; login: string; agent?: boolean; hash?: string; text?: string; notice?: string };
/** A pick on an open card whose draft an adapter knows, as one act of the reply flow; undefined = the answer keeps its old path. */
async function actOnCard(conv: string, q: string, label: string, note: string | undefined, o: CardPick): Promise<ActResult | undefined> {
	const ref = refOfQuestion(q);
	const mine = ref && !conv.startsWith("lane:") && !conv.startsWith("auth:") ? draftCardsOf(ref, conv) : [];
	const card = mine.find(c => c.id === o.notice) ?? mine[0];
	if (!ref || !card) return undefined;
	const input = o.text !== undefined ? undefined : replyInputOf(ref, label, note);
	if ((o.text === undefined && !input) || !replies.knows(ref)) return undefined;
	const ctx = { surface: o.surface, login: o.login, notice: card.id, ...(o.agent ? { agent: true } : {}) };
	if (o.text !== undefined) return replies.amend({ ref, text: o.text, ...(note?.trim() ? { change: note } : {}) }, ctx);
	// No version known for what the surface showed (""): a send is refused `changed` and the card drawn anew (hub/reply-actions.ts act).
	const hash = o.surface === "discord" ? (card.discord ?? "") : (o.hash ?? card.hash ?? "");
	const r = await replies.act({ ...input!, hash }, ctx);
	// A card whose draft was sent or settled elsewhere is finished: the pick closes it saying so, with no model turn, instead of a refusal that keeps it open.
	if (r.body.ok || !FINISHED.has(r.body.code)) return r;
	settleOpenDecision(card.id, `${HANDLED_LABEL}: ${r.body.error}`);
	return { status: 200, body: { ok: true } };
}
const FINISHED = new Set<string>(["already_sent", "not_pending"]);

/** A Discord button pick named by the id of the open card it answers (`decision`), as a web answer names its card: the inbox keeps it, and the store and the
 * model turn act on that card only (hub/notices-rules.ts typedAnswer, hub/card-answer.ts). */
export type DiscordPick = AnswerPick & { decision?: string };
/** The Discord button's one pick named by its card (hub/notices-later.ts pickedCard): of the cards in `conv` or `target` titled as its question, the one
 * whose own lines `shown`, the Discord message, shows, else the oldest open one. A pick of no card, or several picks, stay as they came. */
export function discordPicks(target: string, conv: string, picks: AnswerPick[], shown = ""): DiscordPick[] {
	const p = picks.length === 1 ? picks[0]! : undefined, card = p && pickedCard(target, conv, DECISION_HEAD.exec(p.q)?.[1] ?? p.q, shown);
	return p && card ? [{ ...p, decision: card.id }] : picks;
}

/** A Discord button pick (hub/askbuttons.ts) on a draft the reply flow knows: the same act as the web's card (send, revise with its words, drop),
 * checked against the version the card was drawn with. `edit`: the 고치기 form's text, changed by the owner (edit, then revise if he wrote words).
 * The card is the one the pick names (discordPicks); a pick that names none (a caller that did not name it) stands for the newest open card of its title, as before.
 * A pick that names a card which already closed (answered elsewhere, expired: its Discord message keeps its buttons) is refused as finished and reaches no other card.
 * A pick on a card whose web answer is held for its undo window (hub/notices-answers.ts holdDecision) is refused with that answer's label: it is not sent.
 * A pick that closes its card with no model turn (hub/card-answer.ts noTurnLine: an option the gateway marked as changing nothing, Apply on a confirm card whose line changed) is answered here as on the web, and the line it closed the card with is posted in that channel.
 * Undefined when the reply flow did not take it (the answer keeps its old path); `error`: why it refused (the owner hears it, the buttons stay). */
export async function discordGatewayAnswer(target: string, conv: string, text: string, picks: DiscordPick[], edit?: string): Promise<{ error?: string } | undefined> {
	const p = picks.length === 1 ? picks[0]! : undefined;
	if (!p) return undefined;
	const q = DECISION_HEAD.exec(p.q)?.[1] ?? p.q, card = allNotices().find(n => n.decision?.state === "open" && (p.decision ? n.id === p.decision : n.title === q && (n.decision.to === target || n.decision.to === conv))), hold = card && heldOf(card);
	if (p.decision && !card) return { error: msg().auth.finished };
	if (hold) return { error: msg().answerHeld(hold.label.replace(/^\d+\)\s*/, "")) };
	const picked = card?.decision?.options.find(o => o.n === p.n && unnumbered(o.label) === unnumbered(p.label)), quiet = card && picked && noTurnLine(card, picked);
	// A failed run's card answers its run, as on the web (hub/routes.ts deliverAnswer): no model turn.
	if (card && picked && card.decision!.to.startsWith(RUN_DECISION)) {
		const r = await answerDecision(card.id, { n: picked.n }, async a => void answerRunDecision(a.to.slice(RUN_DECISION.length), a.action));
		return r.status === 200 ? {} : { error: String(r.body.error) };
	}
	if (card && picked && quiet) {
		const r = await answerDecision(card.id, { n: picked.n }, async () => undefined);
		if (r.status !== 200) return { error: String(r.body.error) };
		if (!r.body.already) await out(target, quiet, undefined, { source: "gateway", nk: "gateway-note" }).catch(e => log(`no-turn line of ${card.id} not posted: ${e}`));
		return {};
	}
	const note = p.note ?? /\s-\s(.+)$/s.exec(text)?.[1];
	const r = await actOnCard(conv, p.q, p.label, note, { surface: "discord", login: "owner", ...(p.decision ? { notice: p.decision } : {}), ...(edit !== undefined ? { text: edit } : {}) });
	if (!r) return undefined;
	if (r.body.ok) return {};
	log(`discord pick on ${p.q}: ${r.body.error}`);
	// The Discord message may still show the old text (a card of several messages or with a [file] line is not edited there): the web shows the draft.
	return { error: r.body.code === "changed" ? DISCORD_CHANGED : r.body.error };
}
const DISCORD_CHANGED = "초안이 바뀌었어요. 보내지 않았어요. 웹앱 답장 대기에서 지금 초안을 확인하고 보내 주세요";

type WebAnswerRes = { status: number; body: Record<string, unknown> };
const webAnswerInFlight = new Map<string, Promise<WebAnswerRes>>();

/**
 * A card's button on the web (POST /api/notices/<id>/answer). 보내기 on a draft the gateway can send is recorded with no model turn, the
 * card closes (its queue shows the next one at once) and the send is queued; 직접 수정 files ride to the bot, so such an answer keeps its path.
 * Linearizable per card id: concurrent taps from multiple tabs or devices never execute the action or send twice.
 */
export async function webAnswer(id: string, body: { n?: unknown; label?: unknown; note?: unknown; hash?: unknown; files?: Upload[]; handoff?: unknown }, login: string, deliver: DecisionSend, agent = false): Promise<WebAnswerRes> {
	const existing = webAnswerInFlight.get(id);
	if (existing) {
		const first = await existing;
		if (first.status === 200) {
			const latest = allNotices().find(n => n.id === id);
			return { status: 200, body: { ok: true, already: true, ...(latest ? { item: latest } : {}), unread: unreadCount() } };
		}
		return first;
	}
	const run = (async (): Promise<WebAnswerRes> => {
		const card = allNotices().find(n => n.id === id);
		const d = card?.decision;
		const opt = d?.state === "open" ? d.options.find(o => o.n === Number(body.n)) : undefined;
		const ownersOnly = agent && !!card && ownerOnlyCard(card);
		// The hub token is an agent's, never the owner's word: on a draft's card it may only ask for a change (고치기), on any path the answer takes.
		if (ownersOnly && !(d!.draft?.ref && draftActionOf(opt?.label ?? "") === "edit")) return { status: 403, body: { code: "owner_only", error: reasonOf("owner_only").text } };
		// The page names the label it showed for `n`: a card whose options changed since (a staged file moves 이대로 보내기 and 답글만) answers 409 instead of running another action. No label = as before.
		if (typeof body.label === "string" && card?.decision?.state === "open" && opt?.label !== body.label) return { status: 409, body: { error: STALE_OPTIONS } };
		// A draft the reply flow knows: its act writes the pick, settles or moves the card and queues the send. Files ride to the bot as before.
		const pick: CardPick = { surface: "web", login, notice: id, ...(agent ? { agent } : {}), ...(typeof body.hash === "string" ? { hash: body.hash } : {}) };
		const acted = card && opt && !body.files?.length ? await actOnCard(card.decision!.to, card.title, opt.label, typeof body.note === "string" ? body.note : undefined, pick) : undefined;
		if (acted) {
			if (!acted.body.ok) return { status: acted.status, body: { code: acted.body.code, error: acted.body.error, ...(acted.body.item ? { item: acted.body.item } : {}) } };
			const held = sender.results().find(x => x.ref === refOfQuestion(card!.title) && x.state === "undo");
			return { status: 200, body: { ok: true, ...(held ? { send: { state: held.state, until: held.until, left: Math.max(0, (held.until ?? 0) - Date.now()) } } : {}) } };
		}
		if (ownersOnly) return { status: 403, body: { code: "owner_only", error: reasonOf("owner_only").text } };
		return answerDecision(id, body, deliver);
	})();
	webAnswerInFlight.set(id, run);
	try {
		return await run;
	} finally {
		if (webAnswerInFlight.get(id) === run) webAnswerInFlight.delete(id);
	}
}

/** POST /api/approvals/failed with `op: "report"` (hub/followup.ts reportSendFailed); undefined for any other path. */
export async function approvalRoute(req: Request, url: URL): Promise<Response | undefined> {
	if (url.pathname !== "/api/approvals/failed" || req.method !== "POST") return undefined;
	const b = (await req.json().catch(() => ({}))) as { op?: unknown; ref?: unknown; conv?: unknown; text?: unknown };
	if (b.op !== "report") return json({ error: "op must be report" }, 400);
	if (typeof b.ref !== "string" || typeof b.conv !== "string" || typeof b.text !== "string") return json({ error: "ref, conv and text are required" }, 400);
	reportCliFailure(b.ref, b.conv, b.text);
	return json({ ok: true });
}
