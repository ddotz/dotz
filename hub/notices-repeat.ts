import { TZ } from "./config.ts";
import { REASK_MS, TEXT_MAX, editChainCard, isOpenDecision, laterOn } from "./notices-rules.ts";
import { RUN_DECISION } from "./notices-schedule.ts";
import type { Decision, DecisionOpt, Notice } from "./notices-types.ts";
import { sameWatchSubject, watchOptions } from "./watch-ask.ts";

const dayOf = (iso: string): string => new Date(iso).toLocaleDateString("ko-KR", { timeZone: TZ, month: "long", day: "numeric" });

/** The line a re-asked question carries: how many times it was asked and the day of the first ask. */
export const askedLine = (asked: NonNullable<Decision["asked"]>): string => `${asked.n}번째 알려요 · 처음 알린 날 ${dayOf(asked.first)}`;

/** A question put again while its notice still holds the earlier ask is the same question asked once more. Drafts, login requests and schedule runs are never counted,
 *  nor an ask again inside REASK_MS of the notice's last change: that is one delivery arriving twice (a session's mid-turn line and its turn-end report) or the same
 *  ask reworded. A card that expired was asked a whole answer window earlier, so an ask after its expiry is counted however soon it comes. */
export function askedAgain(old: Notice | undefined, d: { to: string; draft?: unknown }, at: string): Decision["asked"] | undefined {
	const prev = old?.decision;
	if (!prev || d.draft || d.to.startsWith("auth:") || d.to.startsWith(RUN_DECISION) || prev.more_at || (!prev.expired && Date.parse(at) - Date.parse(old.updated) < REASK_MS)) return undefined;
	return { n: (prev.asked?.n ?? 1) + 1, first: prev.asked?.first ?? old.ts };
}

/** The notice text with the ask count under it, cut so the whole stays within the stored text size. */
export function withAskedLine(text: string, asked: Decision["asked"]): string {
	if (!asked) return text;
	const line = askedLine(asked);
	return `${text.slice(0, Math.max(0, TEXT_MAX - line.length - 2)).replace(/[\uD800-\uDBFF]$/, "")}\n\n${line}`;
}

/** Two titles that ask about one thing: the same words, or the issue question of one watch (its reason may count more failures each time). */
export const sameQuestion = (a: string, b: string): boolean => a === b || sameWatchSubject(a, b);

const cardSubject = (title: string): string => {
	const i = title.indexOf(" · ");
	return i > 0 ? title.slice(0, i).trim().toLowerCase() : "";
};

const sameMoreTopic = (a: string, b: string): boolean => {
	const sa = cardSubject(a), sb = cardSubject(b);
	return !sa || !sb || sa === sb;
};

export function moreMatches(list: readonly Notice[], d: { to: string; title: string; draft?: unknown; card_id?: string; by?: string; options: readonly DecisionOpt[] }, at: string, held: ReadonlyMap<string, unknown>, keep?: Notice, singleOnly = false): Notice[] {
	if (d.draft || d.card_id || d.by === "gateway" || !d.options.length) return [];
	const waiting = list.filter(
		n =>
			n !== keep &&
			isOpenDecision(n) &&
			!n.decision!.draft &&
			!editChainCard(n) &&
			n.decision!.to === d.to &&
			!!n.decision!.more_at &&
			n.decision!.more_at <= at &&
			!laterOn(n.decision) &&
			!held.has(n.id) &&
			(!singleOnly || (!n.decision!.card_id && n.decision!.group === 1)),
	);
	if (!waiting.length) return [];
	const sub = cardSubject(d.title);
	const bySub = sub ? waiting.filter(n => cardSubject(n.title) === sub) : [];
	if (bySub.length) return bySub;
	const compat = waiting.filter(n => sameMoreTopic(n.title, d.title));
	return compat.length === 1 ? compat : [];
}

/** The options of a question as the card keeps them: a watch issue's reconnect button carries the action that answers it without a model turn. */
export const optionsOf = (d: { title: string; options: DecisionOpt[] }): DecisionOpt[] => watchOptions(d.title, d.options);
