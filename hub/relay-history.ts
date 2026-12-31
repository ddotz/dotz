import { cleanText, MAX_SNAPSHOT_CHARS, splitChatTag, withChatTag } from "./relay-snapshot.ts";

// What was said in one conversation of a computer reached only through the messenger room. The room holds only what that computer sent the owner; opening a
// session, one that ended too, shows its own chat, so the reader asks once with `<keyword> #<chat> #dotz-chat.v1 {"op":"get"}` and the newest
// messages that fit in one line come back as `<reply_prefix> #<chat> #dotz-chat.v1 <json>`. Neither line is a chat line itself.

export const HISTORY_MARK = "#dotz-chat.v1";
export type Said = { at: number; me: boolean; text: string };
export type History = { v: 1; at: number; said: Said[]; cut?: true };
const TEXT_MAX = 1200;
const KEEP = 40;

export const historyAskText = (chat: string): string => withChatTag(chat, `${HISTORY_MARK} {"op":"get"}`);
/** A line's text is a request for a conversation or its answer. */
export const isHistoryText = (text: string): boolean => splitChatTag(text).text.trimStart().startsWith(HISTORY_MARK);

// Each line of a message is cleaned like every string that crosses the room; the line breaks stay.
const lines = (v: unknown): string => {
	const out = String(v ?? "").split("\n").map(l => cleanText(l, TEXT_MAX)).join("\n").trim();
	return out.length > TEXT_MAX ? `${out.slice(0, TEXT_MAX - 1)}…` : out;
};

export function normalizeHistory(raw: unknown): History | undefined {
	const o = raw as { v?: unknown; at?: unknown; said?: unknown; cut?: unknown } | null;
	if (!o || typeof o !== "object" || o.v !== 1 || typeof o.at !== "number" || !Array.isArray(o.said)) return undefined;
	const said = o.said.flatMap((x): Said[] => {
		const m = x as Partial<Said> | null, text = lines(m?.text);
		return text && typeof m?.at === "number" && m.at > 0 && m.at <= 8.64e15 ? [{ at: m.at, me: m.me === true, text }] : [];
	});
	return { v: 1, at: o.at, said: said.slice(-KEEP), ...(o.cut === true ? { cut: true as const } : {}) };
}
/** The answer to post: the newest messages that fit. */
export function encodeHistory(prefix: string, chat: string, raw: History): string {
	const h = normalizeHistory(raw)!;
	const body = () => `${prefix} ${withChatTag(chat, `${HISTORY_MARK} ${JSON.stringify(h)}`)}`;
	while (h.said.length && body().length > MAX_SNAPSHOT_CHARS) {
		h.said.shift();
		h.cut = true;
	}
	return body();
}
export function decodeHistory(text: string): History | undefined {
	const t = text.trim();
	if (!t.startsWith(HISTORY_MARK)) return undefined;
	try {
		return normalizeHistory(JSON.parse(t.slice(HISTORY_MARK.length)));
	} catch {
		return undefined;
	}
}

// The room shows a status marker as its emoji, may cut a long text and keeps the links a history leaves out: the same message is known by its first words, cleaned.
const gist = (s: string): string => cleanText(s.replace(/^\s*(?:\[\w+\]|[^\p{L}\p{N}\s])+\s*/u, ""), TEXT_MAX).slice(0, 60);
const SAME_MS = 3 * 60_000;
/** The room's lines of a conversation with the messages of its history the room does not have, in time order. */
export function withHistory<L extends { id: number; at: number; me: boolean; text: string }>(here: L[], h: History | undefined): Array<L | { id: number; at: number; me: boolean; text: string }> {
	if (!h) return here;
	const missing = h.said.filter(s => !here.some(l => l.me === s.me && Math.abs(l.at - s.at) < SAME_MS && gist(l.text) === gist(s.text)));
	return [...missing.map(s => ({ id: -s.at, ...s })), ...here].sort((a, b) => a.at - b.at);
}
