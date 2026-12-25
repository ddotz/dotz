import { askFault, type AskFault, bareAsk, normalizeAsk, unreadQuestions } from "./ask-normalize.ts";
import { attachNote } from "./attach-lines.ts";
import { msg } from "./i18n.ts";
import { asksLimitStopInChat } from "./limit-ask.ts";
import { asksPersonalInChat } from "./personal-ask.ts";
import { parseTone } from "./tone.ts";
import { autoReplaceBanned, bannedHits, bannedNote } from "./word-ban.ts";

const returnedAsks = new Set<string>();
const RETURNED_MAX = 500;

export function askFaultNote(fault: AskFault, text: string): string {
	switch (fault.kind) {
		case "unread":
			return msg().askUnread(fault.questions, text);
		case "broken":
			return msg().askBrokenRefused(fault.heads, text);
		case "title":
			return msg().askTitleRefused(fault.title, text);
		case "long":
			return msg().askLongTitleRefused(fault.title, text);
		case "lead":
			return msg().askLeadRefused(fault.cards, text);
		case "packed":
			return msg().askPackedRefused(fault.label, text);
		case "prose":
			return msg().askProseRefused(fault.line, text);
	}
}

export function askReviewNote(text: string): string | undefined {
	const normalized = normalizeAsk(text);
	const body = parseTone(normalized).text;
	if (bareAsk(normalized)) {
		const unread = unreadQuestions(normalized);
		return unread.length ? msg().askUnread(unread, body) : msg().askAnswerRefused(body);
	}
	const fault = askFault(normalized);
	return fault ? askFaultNote(fault, body) : undefined;
}

export function askSendNote(text: string): string | undefined {
	const normalized = normalizeAsk(text);
	const body = parseTone(normalized).text;
	let note: string | undefined;
	if (bareAsk(normalized)) {
		const unread = unreadQuestions(normalized);
		note = unread.length ? msg().askUnread(unread, body) : msg().askAnswerRefused(body);
	} else {
		const fault = askFault(normalized);
		if (fault && (fault.kind === "unread" || fault.kind === "broken" || fault.kind === "prose")) note = askFaultNote(fault, body);
	}
	if (!note) return undefined;
	const key = `${text.length}:${text.trim().slice(0, 200)}`;
	if (returnedAsks.has(key)) return undefined;
	returnedAsks.add(key);
	if (returnedAsks.size > RETURNED_MAX) returnedAsks.delete(returnedAsks.values().next().value!);
	return note;
}

export function answerReview(canTake: () => boolean): (text: string, target?: string, askOnly?: boolean) => string | undefined {
	return (text, target, askOnly = false) => {
		if (!canTake()) return undefined;
		if (!askOnly) {
			const fixed = autoReplaceBanned(text);
			const hits = fixed.remaining.length ? fixed.remaining : (fixed.replaced.length ? [] : bannedHits(text));
			if (hits.length) return `[dotz gateway] ${bannedNote(hits)} That answer was held back and not delivered: send the whole answer again with only those words changed.`;
			if (asksPersonalInChat(text)) return `${msg().personalAskNote} That answer was held back and not delivered: ask through dotz_auth instead of chat.`;
			if (asksLimitStopInChat(text)) return `${msg().limitStopAskNote} That answer was held back and not delivered: remove the limit-stop question and send the answer again.`;
			const missingAttach = attachNote(text);
			if (missingAttach) return missingAttach;
		}
		if (target === "worklog") return undefined;
		return askReviewNote(text);
	};
}
