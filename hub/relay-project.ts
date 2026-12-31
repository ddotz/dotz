import { MAX as INFO_MAX } from "./projectinfo.ts";
import { isListText } from "./relay-list.ts";
import { isHistoryText } from "./relay-history.ts";
import { isLiveText } from "./relay-live.ts";
import { isNoticesText } from "./relay-notices.ts";
import { isSettingsText } from "./relay-settings.ts";
import { cleanText, isChatTag, isSnapshotText, MAX_SNAPSHOT_CHARS, PROJECT_STATES, type ProjectState, splitChatTag, withChatTag } from "./relay-snapshot.ts";

// One project of a computer reached only through the messenger room, opened on the same project screen as this computer's projects (web/js/19-project-main.js).
// The reader asks with the owner's line `<keyword> #<chat> #dotz-project.v1 {"op":"get"}` (or a write, `{"op":"set","field":"title"|"purpose","value":"…"}`,
// `{"op":"set","field":"pinned","value":true|false}`, `{"op":"set","field":"next","value":["…"]}`, `{"op":"set","field":"hidden","value":true}` or
// `{"op":"delete","archive":true|false}`); a new project is asked for without a tag, `<keyword> #dotz-project.v1 {"op":"create","title":"…","purpose":"…"}`;
// the sender answers with `<reply_prefix> #<chat> #dotz-project.v1 <detail json>` where its snapshot goes (hub/relay-snapshot-send.ts). Neither line is a chat
// message or a notification. Only what the project screen shows goes in, cleaned and cut like the snapshot (hub/relay-snapshot.ts).

export const PROJECT_MARK = "#dotz-project.v1";

/** The writes the project screens make on this computer (POST, PUT and DELETE /api/projects: a new project, its name, purpose, pin, next steps, hiding
 *  one without a work channel, deleting one with it); the sender checks them again with those routes' own checks. */
export type ProjectAsk =
	| { op: "get" }
	| { op: "set"; field: "title" | "purpose"; value: string }
	| { op: "set"; field: "pinned" | "hidden"; value: boolean }
	| { op: "set"; field: "next"; value: string[] }
	| { op: "delete"; archive: boolean }
	| { op: "create"; title: string; purpose?: string };
export type ProjectWrite = Extract<ProjectAsk, { op: "set" }>;
export type ProjectCreate = Extract<ProjectAsk, { op: "create" }>;
const VALUE_MAX = 500;
const NEXT = { steps: INFO_MAX.next, line: INFO_MAX.line };

/** A request object as the web app or the room carries it, or undefined for anything else. */
export function toProjectAsk(raw: unknown): ProjectAsk | undefined {
	const o = raw as Record<string, unknown> | null;
	if (!o || typeof o !== "object") return undefined;
	if (o.op === "get") return { op: "get" };
	if (o.op === "delete") return o.archive === undefined || typeof o.archive === "boolean" ? { op: "delete", archive: o.archive !== false } : undefined;
	if (o.op === "create") {
		if (typeof o.title !== "string" || (o.purpose !== undefined && typeof o.purpose !== "string")) return undefined;
		const title = o.title.trim(), purpose = typeof o.purpose === "string" ? o.purpose.trim() : "";
		return title && title.length <= VALUE_MAX && purpose.length <= VALUE_MAX ? { op: "create", title, ...(purpose ? { purpose } : {}) } : undefined;
	}
	if (o.op !== "set") return undefined;
	const v = o.value;
	switch (o.field) {
		case "title":
		case "purpose": {
			if (typeof v !== "string") return undefined;
			const value = v.trim();
			return value.length <= VALUE_MAX ? { op: "set", field: o.field, value } : undefined;
		}
		case "pinned":
		case "hidden":
			return typeof v === "boolean" ? { op: "set", field: o.field, value: v } : undefined;
		case "next": {
			if (!Array.isArray(v) || v.some(x => typeof x !== "string")) return undefined;
			const value = (v as string[]).map(x => x.trim()).filter(Boolean);
			return value.length <= NEXT.steps && value.every(x => x.length <= NEXT.line) ? { op: "set", field: "next", value } : undefined;
		}
		default:
			return undefined;
	}
}
/** The text of an owner's line behind its tag: a request, or undefined when it is not one. */
export function parseProjectAsk(text: string): ProjectAsk | undefined {
	const t = text.trim();
	if (!t.startsWith(PROJECT_MARK)) return undefined;
	try {
		return toProjectAsk(JSON.parse(t.slice(PROJECT_MARK.length)));
	} catch {
		return undefined;
	}
}
/** What the reader posts behind `<keyword> `: behind the project's tag, or with none for a new project. */
export const projectAskText = (chat: string | undefined, ask: ProjectAsk): string => (chat ? withChatTag(chat, `${PROJECT_MARK} ${JSON.stringify(ask)}`) : `${PROJECT_MARK} ${JSON.stringify(ask)}`);
/** A line's text (behind the keyword or the reply prefix, its tag included) is a request or a detail: never a chat line. */
export const isProjectText = (text: string): boolean => splitChatTag(text).text.startsWith(PROJECT_MARK);
/** An owner's line that asks for data or a change (a project's, the settings', the project list's, a conversation's, an answer or a stop), not a chat line. */
export const isRelayAsk = (text: string): boolean => isProjectText(text) || isSettingsText(text) || isListText(text) || isLiveText(text) || isHistoryText(text) || isNoticesText(text);
/** A reply's text that carries data for the reader's screens (a snapshot, a project detail, the settings, a part of the project list, what runs and asks, a conversation, the notices), not something to show or notify. */
export const isRelayData = (text: string): boolean => isSnapshotText(text) || isRelayAsk(text);

/** `chat`: the session's conversation tag (an older sender leaves it out). */
export type DetailSession = { name: string; chat?: string; title?: string; status: string; live: boolean; waiting?: true; ask?: string; line?: string; tone?: string; at?: string };
export type DetailReport = { lane?: string; at: string; tone?: string; title: string };
export type ProjectDetail = {
	v: 1;
	at: number;
	name: string;
	purpose?: string;
	/** Pinned on that computer (an older sender leaves it out). */
	pinned?: true;
	/** It has a work channel on that computer, so it is deleted; one without is hidden instead (an older sender leaves it out). */
	channel?: true;
	state?: ProjectState;
	summary?: string;
	next: string[];
	blocked: string[];
	sessions: DetailSession[];
	reports: DetailReport[];
	threads: Array<{ name: string }>;
	/** Why the write this answers was not applied. */
	error?: string;
	cut?: true;
};

const LIMITS = { next: NEXT.steps, blocked: 5, sessions: 8, reports: 5, threads: 10 } as const;
const str = (v: unknown, max = 120) => cleanText(v, max) || undefined;
const opt = <K extends string, V>(k: K, v: V | undefined): { [P in K]?: V } => (v === undefined || v === "" ? {} : ({ [k]: v } as { [P in K]?: V }));
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : []);
const lines = (v: unknown, n: number) => (Array.isArray(v) ? v.map(x => cleanText(x, 200)).filter(Boolean).slice(0, n) : []);

/** Any input shaped like a detail, made safe: unknown fields dropped, every string cleaned, lists cut to their limits. */
export function normalizeDetail(raw: unknown): ProjectDetail | undefined {
	const o = raw as Record<string, unknown> | null;
	if (!o || typeof o !== "object" || o.v !== 1 || typeof o.at !== "number" || !Number.isFinite(o.at)) return undefined;
	const name = str(o.name, 80);
	if (!name) return undefined;
	const d: ProjectDetail = {
		v: 1,
		at: o.at,
		name,
		...opt("purpose", str(o.purpose, 300)),
		...opt("pinned", o.pinned === true ? (true as const) : undefined),
		...opt("channel", o.channel === true ? (true as const) : undefined),
		...opt("state", PROJECT_STATES.includes(o.state as ProjectState) ? (o.state as ProjectState) : undefined),
		...opt("summary", str(o.summary, 240)),
		next: lines(o.next, LIMITS.next),
		blocked: lines(o.blocked, LIMITS.blocked),
		sessions: arr(o.sessions)
			.map(s => ({
				name: str(s.name, 60) ?? "",
				...opt("chat", isChatTag(s.chat) ? s.chat : undefined),
				...opt("title", str(s.title, 80)),
				status: str(s.status, 30) ?? "",
				live: s.live === true,
				...opt("waiting", s.waiting === true ? (true as const) : undefined),
				...opt("ask", str(s.ask, 200)),
				...opt("line", str(s.line, 140)),
				...opt("tone", str(s.tone, 10)),
				...opt("at", str(s.at, 40)),
			}))
			.filter(s => s.name)
			.slice(0, LIMITS.sessions),
		reports: arr(o.reports)
			.map(r => ({ ...opt("lane", str(r.lane, 60)), at: str(r.at, 40) ?? "", ...opt("tone", str(r.tone, 10)), title: str(r.title, 140) ?? "" }))
			.filter(r => r.title && r.at)
			.slice(0, LIMITS.reports),
		threads: arr(o.threads)
			.map(t => ({ name: str(t.name, 80) ?? "" }))
			.filter(t => t.name)
			.slice(0, LIMITS.threads),
		...opt("error", str(o.error, 200)),
	};
	if (o.cut === true) d.cut = true;
	return d;
}

const bodyOf = (prefix: string, chat: string, d: ProjectDetail) => `${prefix ? `${prefix} ` : ""}${withChatTag(chat, `${PROJECT_MARK} ${JSON.stringify(d)}`)}`;

/** The answer to post: cleaned, then cut until it fits MAX_SNAPSHOT_CHARS (a session's line and ask first, then the longest lists' last items). */
export function encodeDetail(prefix: string, chat: string, raw: unknown): string | undefined {
	const d = normalizeDetail(raw);
	if (!d) return undefined;
	let out = bodyOf(prefix, chat, d);
	for (const s of [...d.sessions].reverse()) {
		if (out.length <= MAX_SNAPSHOT_CHARS) break;
		if (!s.line && !s.ask) continue;
		delete s.line;
		delete s.ask;
		d.cut = true;
		out = bodyOf(prefix, chat, d);
	}
	while (out.length > MAX_SNAPSHOT_CHARS) {
		const lists = [d.sessions, d.reports, d.threads, d.next, d.blocked] as unknown[][];
		const longest = lists.reduce((a, b) => (b.length > a.length ? b : a));
		if (!longest.length) return undefined;
		longest.pop();
		d.cut = true;
		out = bodyOf(prefix, chat, d);
	}
	return out;
}

/** The detail in a reply's text behind its tag, checked and cleaned again; undefined when it is not one or does not parse. */
export function decodeDetail(text: string): ProjectDetail | undefined {
	const t = text.trimStart();
	if (!t.startsWith(PROJECT_MARK)) return undefined;
	try {
		return normalizeDetail(JSON.parse(t.slice(PROJECT_MARK.length)));
	} catch {
		return undefined;
	}
}
