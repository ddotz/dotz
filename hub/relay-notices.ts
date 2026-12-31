import { NOTICE_CLASSES } from "./notice-class.ts";
import { cleanText, isChatTag, MAX_SNAPSHOT_CHARS, splitChatTag } from "./relay-snapshot.ts";

// The notices of a computer reached only through the messenger room, for the app's own 알림 screen, bell and 홈 while that computer is the chosen one:
// `<reply_prefix> #dotz-notices.v1 <json>`, once when a reader that has none says it looks (hub/relay-list.ts) and again when they changed, within the
// same allowance of lines as everything else (hub/relay-live-send.ts). An open question's options come with the live line (hub/relay-live.ts), by its id.

export const NOTICES_MARK = "#dotz-notices.v1";
const KINDS = ["result", "alert", "worklog", "watch", "decision", "message"] as const;
const TONES = ["done", "run", "wait", "ask", "fail", "warn"];
/** `c`: the conversation it belongs to (`main`, a tag, or the fixed `alert` / `worklog`). `state`, `answer`: a question's. */
export type RelayNotice = {
	id: string; kind: (typeof KINDS)[number]; at: string; title: string; c: string; cls?: string; tone?: string; text?: string; read?: true;
	waits?: "fail" | "login"; ignored?: true; state?: "open" | "answered" | "ignored"; answer?: string; wk?: string; wst?: string;
};
/** `more`: unread ones there was no room for. */
export type RelayNotices = { v: 1; at: number; items: RelayNotice[]; more?: number };
const ITEMS = 40;
const TEXT = 160, QUESTION = 400;

const word = (v: unknown, max = 24): string => (typeof v === "string" && /^[\w-]+$/.test(v) ? v.slice(0, max) : "");
const opt = <K extends string, V>(k: K, v: V | undefined | false | ""): { [P in K]?: V } => (v ? ({ [k]: v } as { [P in K]?: V }) : {});
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | undefined => list.find(x => x === v);

export function normalizeNotices(raw: unknown): RelayNotices | undefined {
	const o = raw as Record<string, unknown> | null;
	if (!o || typeof o !== "object" || o.v !== 1 || typeof o.at !== "number" || !Number.isFinite(o.at) || !Array.isArray(o.items)) return undefined;
	const items = o.items.slice(0, ITEMS).flatMap((x): RelayNotice[] => {
		const n = x as Record<string, unknown> | null, id = word(n?.id, 40), kind = oneOf(n?.kind, KINDS), title = cleanText(n?.title);
		if (!n || !id || !kind || !title || typeof n.at !== "string" || n.at.length > 40 || !Number.isFinite(Date.parse(n.at))) return [];
		const state = oneOf(n.state, ["open", "answered", "ignored"] as const);
		return [{
			id, kind, at: n.at, title,
			c: n.c === "main" || n.c === "worklog" || isChatTag(n.c) ? (n.c as string) : "alert",
			...opt("cls", oneOf(n.cls, [...NOTICE_CLASSES, "log"])),
			...opt("tone", oneOf(n.tone, TONES)),
			...opt("text", String(n.text ?? "").split("\n").map(l => cleanText(l, QUESTION)).filter(Boolean).join("\n").slice(0, state === "open" ? QUESTION : TEXT)),
			...opt("read", n.read === true && (true as const)),
			...opt("waits", oneOf(n.waits, ["fail", "login"] as const)),
			...opt("ignored", n.ignored === true && (true as const)),
			...opt("state", state),
			...opt("answer", cleanText(n.answer, 80)),
			...opt("wk", word(n.wk)),
			...opt("wst", word(n.wst)),
		}];
	});
	const more = typeof o.more === "number" && o.more > 0 ? Math.floor(o.more) : 0;
	return { v: 1, at: o.at, items, ...(more ? { more } : {}) };
}

/** The line to post: what no longer needs the owner goes first when it is too long, and an unread one left out is counted. */
export function encodeNotices(prefix: string, raw: RelayNotices): string {
	const s = normalizeNotices(raw)!;
	const body = () => `${prefix} ${NOTICES_MARK} ${JSON.stringify(s)}`;
	while (body().length > MAX_SNAPSHOT_CHARS && s.items.length) {
		let i = s.items.findLastIndex(n => n.read && n.state !== "open");
		if (i < 0) i = s.items.findLastIndex(n => n.state !== "open");
		const [gone] = s.items.splice(i < 0 ? -1 : i, 1);
		if (!gone!.read) s.more = (s.more ?? 0) + 1;
	}
	return body();
}
export const isNoticesText = (text: string): boolean => splitChatTag(text).text.trimStart().startsWith(NOTICES_MARK);
export function decodeNotices(text: string): RelayNotices | undefined {
	const t = text.trim();
	if (!t.startsWith(NOTICES_MARK)) return undefined;
	try {
		return normalizeNotices(JSON.parse(t.slice(NOTICES_MARK.length)));
	} catch {
		return undefined;
	}
}
