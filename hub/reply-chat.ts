// What an owner's typed chat message asks of an open reply card, and the model's marker lines (the reply intent design, 2026-11-16). Typed chat
// is read by the model in its turn, never by keyword: the one answer code reads itself is the card's own numbered option typed out whole
// ("1) 보내기", "2) 고치기 - <내용>", "3) 보내지 않기", "4) 이대로 보내기"), about the quoted card or the conversation's only open card. The model answers
// the rest with one marker line per card, `[send <ref>]`, `[drop <ref>]` or `[revise <ref>] <change>`: `cardMarkers` reads them out of its post
// and `applyCardMarkers` acts on them. A send only posts a confirm card (its 보내기 is the owner's); a drop or a revise in an answer to the owner is his word.
// `[handled <ref>] <why>` is the bot's own: the card's work is already done outside dotz (a reply posted in the app by hand), so the card closes
// with that reason, nothing is sent and no owner word is written (another install, 2026-11-26: four stale cards the bot had checked could only be closed by the owner).
import { REF_ID } from "./draft-approval.ts";
import { composeAsk } from "./mail-cli.ts";
import { draftCardsOf } from "./notices-drafts.ts";
import type { ActCtx, ActInput, ActResult, OpenCard } from "./reply-actions.ts";
import type { ReplyItem } from "./reply-types.ts";

export type OwnerPick = { act: "send"; asIs?: true } | { act: "drop" } | { act: "skip" } | { act: "revise"; change: string };
export type OwnerIntent = OwnerPick & { ref: string };

const CARD_LINE = { drop: "이 답장은 보내지 않을게요", skip: "답장 안 함으로 닫을게요", revise: "고쳐서 카드에 다시 올릴게요" } as const;
const HEAD_CHARS = 40;
/** The start of a draft's text on one line: what a send's gateway line, the confirm card and the model's card note show. */
export function draftHead(text: string): string {
	const chars = [...text.replace(/\s+/g, " ").trim()];
	return chars.length > HEAD_CHARS ? `${chars.slice(0, HEAD_CHARS).join("")}…` : chars.join("");
}
/** The open card a line is about, as it was before the act closed it: its title, and its draft when it carries one. */
export type LineCard = Pick<OpenCard, "title" | "draft">;
/** The one gateway line after a typed answer acted on a card. A send says who gets what (the recipient and the start of the text) and how long the card can take it back; a drop names the reply it dropped. */
export function cardLine(act: OwnerIntent["act"], item: Pick<ReplyItem, "draft" | "send"> | undefined, now: number, card?: LineCard): string {
	if (act === "drop" || act === "skip") return dropLine(act, item?.draft ?? (card?.draft && { toLabel: card.draft.toLabel, to: card.draft.to, text: card.draft.body }), card?.title);
	if (act !== "send") return CARD_LINE[act];
	if (!item) return "보낼게요";
	const left = item.send?.state === "undo" ? Math.max(1, Math.round((item.send.until - now) / 1000)) : 0;
	return `보낼게요 - ${item.draft.toLabel} ${item.draft.to}: "${draftHead(item.draft.text)}"${left ? `. 카드에서 ${left}초 안에 되돌릴 수 있어요` : ""}`;
}
function dropLine(act: "drop" | "skip", draft: Pick<ReplyItem["draft"], "toLabel" | "to" | "text"> | undefined, title: string | undefined): string {
	const said = act === "skip" ? CARD_LINE.skip : "보내지 않을게요";
	if (draft?.to) return `${said} - ${draft.toLabel} ${draft.to}: "${draftHead(draft.text)}"`;
	return title?.trim() ? `${said} - ${draftHead(title)}` : CARD_LINE[act];
}

// The card's own options, typed out whole; number and name must agree ("2) 보내기" is no pick), and a 고치기 carries its change.
const OPTION = /^\s*([1-4])\)\s*(보내기|고치기(?:\s*[-:：]\s*(.+?))?|보내지 않기|이대로 보내기)\s*$/s;
const NAMED: Record<string, string> = { "1": "보내기", "3": "보내지 않기", "4": "이대로 보내기" };
const SKIP_TYPED = /^\s*(?:[4-9]\)\s*)?답장 안 함\s*$/;
/** The card option a message types out whole, or undefined: everything else is the model's to read. */
export function ownerPick(text: string): OwnerPick | undefined {
	if (SKIP_TYPED.test(text)) return { act: "skip" };
	const [, n, label, change] = OPTION.exec(text) ?? [];
	if (n === "2") return label?.startsWith("고치기") && change?.trim() ? { act: "revise", change: change.trim() } : undefined;
	if (!n || NAMED[n] !== label) return undefined;
	return n === "3" ? { act: "drop" } : n === "4" ? { act: "send", asIs: true } : { act: "send" };
}

/** What the owner's message asks of an open card of his conversation: a typed option, about the card he quoted or else the only open one; undefined is the model's turn. */
export function ownerIntent(message: { text: string }, o: { cards: { ref: string }[]; quoted?: string }): OwnerIntent | undefined {
	const pick = ownerPick(message.text);
	const ref = o.quoted ? o.cards.find(c => c.ref === o.quoted)?.ref : o.cards.length === 1 ? o.cards[0]!.ref : undefined;
	return pick && ref ? { ...pick, ref } : undefined;
}

/** `held`: the card waits in the gateway's queue of this conversation, not posted yet (hub/approval-queue.ts). */
export type CardMark = { act: "send"; ref: string } | { act: "drop"; ref: string; held?: true } | { act: "revise"; ref: string; change: string } | { act: "handled"; ref: string; why: string; held?: true };
/** `posted`: the drafts whose card a `[send]` put into the post (cardMarkers `unposted`). */
export type CardMarks = { acts: CardMark[]; rest: string; unknown: { verb: string; ref: string; why: string }[]; posted?: string[] };
/** The card a `[send <ref>]` posts when no card of that draft was ever posted: a new mail the bot composed and printed but did not post (hub/mail-cli.ts composeAsk). */
export const unpostedCard = (ref: string): string | undefined => (draftCardsOf(ref).length ? undefined : composeAsk(ref));
const MARK = new RegExp(`^\\s*\\[(send|drop|revise|handled)\\s+(${REF_ID})\\]\\s*(.*?)\\s*$`);
/** The model's marker lines (each one leads its line) for the cards open here, and its post without them. A ref that is not open and a revise with
 * no change act on nothing; two revises for one card are one revise (their changes joined), any other two markers for one card contradict each
 * other and act on nothing; every marker line leaves the post. A `[send]` for a draft whose card was never posted anywhere is that card: `unposted`
 * gives its approval block, which takes the marker's place in the post (web:quick 2026-11-30: a new mail composed in a light chat had no card at all,
 * the bot wrote `[send]` and "the card is up", and the owner's 보내기 reached nothing). The card's own 보내기 stays the only send.
 * `heldRefs`: the cards the gateway holds in this conversation behind the open one. A `[drop]` or `[handled]` takes one of them out unposted
 * (2026-11-30: ten drafts of a batch went obsolete, only the open one could be dropped and the owner had to press 보내지 않기 on nine more);
 * a `[send]` or `[revise]` waits until it is posted. The held ones act first, so closing the open card releases none of them. */
export function cardMarkers(text: string, openRefs: readonly string[], unposted?: (ref: string) => string | undefined, heldRefs: readonly string[] = []): CardMarks {
	const acts: CardMark[] = [], unknown: CardMarks["unknown"] = [], rest: string[] = [], posted: string[] = [];
	for (const line of text.split("\n")) {
		const [, verb, ref, change] = MARK.exec(line) ?? [];
		const open = !!ref && openRefs.includes(ref), held = !!ref && !open && heldRefs.includes(ref);
		const card = verb === "send" && ref && !open && !held ? unposted?.(ref) : undefined;
		if (!verb || !ref) rest.push(line);
		else if (card) rest.push(card), posted.push(ref);
		else if (held && (verb === "send" || verb === "revise")) unknown.push({ verb, ref, why: HELD });
		else if (!open && !held) unknown.push({ verb, ref, why: NOT_OPEN });
		else if ((verb === "revise" || verb === "handled") && !change) unknown.push({ verb, ref, why: verb === "revise" ? "no change" : "no reason" });
		else if (verb === "revise") acts.push({ act: "revise", ref, change: change! });
		else if (verb === "handled") acts.push({ act: "handled", ref, why: change!, ...(held ? { held } : {}) });
		else if (verb === "send") acts.push({ act: "send", ref });
		else acts.push({ act: "drop", ref, ...(held ? { held } : {}) });
	}
	const byRef = new Map<string, CardMark[]>();
	for (const a of acts) byRef.set(a.ref, [...(byRef.get(a.ref) ?? []), a]);
	const kept: CardMark[] = [];
	for (const [ref, group] of byRef) {
		const changes = group.flatMap(a => (a.act === "revise" ? [a.change] : []));
		if (group.length === 1) kept.push(group[0]!);
		else if (changes.length === group.length) kept.push({ act: "revise", ref, change: changes.join("; ") });
		else for (const a of group) unknown.push({ verb: a.act, ref, why: TWICE });
	}
	const first = kept.filter(a => "held" in a);
	return { acts: [...first, ...kept.filter(a => !first.includes(a))], rest: rest.join("\n").trim(), unknown, ...(posted.length ? { posted } : {}) };
}

const NOT_FOUND = "보낼 카드를 찾지 못했어요. 카드의 보내기를 눌러 주세요";
const NOT_POSTED = "그 카드는 아직 올라오지 않았어요. 앞 카드에 답하면 차례로 올라와요";
const TWICE = "two markers for one card";
const NOT_OPEN = "not an open card of this conversation";
const HELD = "held by the gateway, not posted yet";
const STILL_REVISING = "고치는 중이에요. 고친 카드가 올라오면 거기서 보내기를 눌러 주세요";
const DROP_ON_CARD = "버리기는 카드에서 눌러 주세요";
export type MarkDeps = {
	replies: { act: (input: ActInput, ctx: ActCtx) => Promise<ActResult>; confirm: (input: { ref: string }, ctx: ActCtx) => Promise<ActResult>; handled: (input: { ref: string; why: string }) => Promise<ActResult> };
	owner?: { mid: string; text: string };
	mayDrop?: (ref: string) => boolean;
	/** The conversation's open cards, read before any act closes one: what a drop line names. */
	cards?: Pick<OpenCard, "ref" | "title" | "draft">[];
	/** Takes a held card that a marker dropped or closed out of the conversation's queue. */
	unhold?: (ref: string) => void;
	/** One gateway line in the conversation. */
	tell: (line: string) => Promise<unknown>;
	log: (line: string) => void;
};
/** Acts on the model's markers: `[send]` posts the confirm card (nothing is sent) and only in an answer to the owner's own message; `[revise]` there
 * is his word (a sealed pick naming his message), and `[drop]` too when `mayDrop` says that message was written after the card and no newer one of his was answered before it.
 * Anywhere else they are the agent's own: a drop is refused and the session told to have the owner press the card. */
export async function applyCardMarkers(marks: CardMarks, d: MarkDeps): Promise<void> {
	for (const u of marks.unknown) {
		d.log(`card marker ${u.verb} ${u.ref} refused: ${u.why}`);
		if (u.verb === "send" && u.why !== TWICE) await d.tell(u.why === HELD ? NOT_POSTED : NOT_FOUND);
	}
	// A drop the gateway did not do must be said, or the session reports the drafts as gone (2026-11-30: nine [drop]s of cards that were not open
	// here acted on nothing, and the bot told the owner it had discarded them).
	const ignored = [...new Set(marks.unknown.filter(u => u.verb !== "send" && u.why === NOT_OPEN).map(u => u.ref))];
	if (ignored.length) await d.tell(`이 대화에 열린 카드가 아니라서 아무것도 하지 않았어요 (${ignored.join(", ")}). 버리거나 고친 것이 없어요`);
	const clashed = [...new Set(marks.unknown.filter(u => u.why === TWICE).map(u => u.ref))];
	if (clashed.length) await d.tell(`한 카드에 서로 맞지 않는 표시가 겹쳐서 반영하지 않았어요 (${clashed.join(", ")}). 보낼지 고칠지 버릴지 한 번만 알려 주세요`);
	const from = d.owner ? ` for owner msg ${d.owner.mid} "${d.owner.text.replace(/\s+/g, " ").slice(0, 80)}"` : "";
	for (const m of marks.acts) {
		if (m.act === "handled") {
			const r = await d.replies.handled({ ref: m.ref, why: m.why });
			d.log(`card marker handled ${m.ref} "${m.why.slice(0, 80)}": ${r.body.ok ? "closed" : `refused ${r.body.code}`}`);
			if (!r.body.ok) await d.tell(`카드를 닫지 못했어요: ${r.body.error}`);
			else if (m.held) d.unhold?.(m.ref);
			continue;
		}
		if (m.act === "send" && !d.owner) {
			d.log(`card marker ${m.act} ${m.ref} refused: the post answers no owner message`);
			continue;
		}
		const ctx: ActCtx = d.owner && (m.act !== "drop" || d.mayDrop?.(m.ref) === true) ? { surface: "chat", owner: d.owner } : { surface: "chat", agent: true };
		const asOwner = "owner" in ctx;
		const r = await (m.act === "send" ? d.replies.confirm({ ref: m.ref }, ctx) : d.replies.act(m.act === "revise" ? { ref: m.ref, action: "revise", change: m.change } : { ref: m.ref, action: "drop" }, ctx));
		d.log(`card marker ${m.act} ${m.ref}${from}: ${r.body.ok ? "done" : `refused ${r.body.code}`}`);
		if (r.body.ok && m.act === "drop" && m.held) d.unhold?.(m.ref);
		if (!r.body.ok) await d.tell(m.act !== "send" ? `답장 카드에 반영하지 못했어요: ${r.body.error}${m.act === "drop" && r.body.code === "owner_only" ? `. ${DROP_ON_CARD}` : ""}` : r.body.code === "revising" ? STILL_REVISING : r.body.code === "unknown_ref" ? NOT_FOUND : `보낼 수 없어요: ${r.body.error}`);
		else if (m.act !== "send" && asOwner) await d.tell(cardLine(m.act, r.body.item, Date.now(), d.cards?.find(c => c.ref === m.ref)));
	}
}
