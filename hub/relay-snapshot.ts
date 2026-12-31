import { createHash } from "node:crypto";
import { scrub } from "./activity.ts";

// A computer reached only through a messenger room (hub/jandi-peers.ts) cannot be asked for its screens, so it posts a short summary of itself into the
// same room as one of its replies: `<reply_prefix> #dotz-status.v1 <json>`. The computer that reads the room keeps the last one per computer and shows
// it read-only (GET /api/relay/<adapter>/<key>/status, web/js/42-relay-chat.js); the line never shows as a chat message or raises a notification.
// This file is the format both ends share: what goes in, how it is cleaned and cut to size, and how it is read back.

export const SNAPSHOT_MARK = "#dotz-status.v1";
/** The whole message stays under this (the relay's own text limit is 4000). */
export const MAX_SNAPSHOT_CHARS = 3500;

/** The one word a project row shows (hub/custom.ts projectState): a session asks, one is working, they rest, it has none, it is paused. */
export const PROJECT_STATES = ["ask", "run", "idle", "none", "paused"] as const;
export type ProjectState = (typeof PROJECT_STATES)[number];
/** Why a project is in the list (hub/custom.ts projectFrom): pinned by hand, made from a work channel, found from a session's working folder, or left there
 *  when its pin was taken off. */
export const PROJECT_FROM = ["pin", "ch", "dir", "unpin"] as const;
export type ProjectFrom = (typeof PROJECT_FROM)[number];
/** `chat`: the project's conversation tag (chatTag), present when the sender reads a line addressed to that project (CHAT_TAG). `tag`: the project's own
 *  tag (projectTag), which its project screen is asked by (an older sender leaves it out). `state`: its row's word. `from`: why it is in the list. */
export type SnapProject = { key: string; name: string; note?: string; live?: number; chat?: string; tag?: string; state?: ProjectState; from?: ProjectFrom };
/** `chat`: the session's conversation tag (chatTag of `lane:<name>`), present for a live session the sender reads a line addressed to. */
export type SnapSession = { name: string; title?: string; status: string; live: boolean; waiting?: boolean; at?: string; chat?: string };
export type SnapMonitor = { name: string; kind: "watch" | "schedule"; result?: "ok" | "changed" | "fail"; paused?: boolean; conn?: "connected" | "disconnected"; last?: string; next?: string; summary?: string };
export type SnapNotice = { at: string; tone: string; title: string };
export type Snapshot = {
	v: 1;
	/** When the sending computer made it (ms). */
	at: number;
	projects: SnapProject[];
	sessions: SnapSession[];
	monitors: SnapMonitor[];
	todos: { open: number; items: string[] };
	notices: SnapNotice[];
	/** Something was left out to stay under MAX_SNAPSHOT_CHARS. */
	cut?: true;
	/** How many projects were left out of `projects` (an older sender only says `cut`). */
	more?: number;
	/** The sender answers a request for one project's detail (hub/relay-project.ts); an older one does not, and its project opens its chat instead. */
	detail?: true;
	/** The sender also makes, hides and deletes its projects on request (hub/relay-project.ts create, delete, set hidden); an older one does not. */
	manage?: true;
	/** The sender shows and changes its settings on request (hub/relay-settings.ts); an older one would take the request for a chat line. */
	settings?: true;
	/** The sender sends every project, and its changes sooner, while a reader says it is looking (hub/relay-list.ts). */
	list?: true;
	/** The sender says what runs and what it asks, and takes the owner's taps, while a reader looks (hub/relay-live.ts). */
	live?: true;
};

// A project's own conversation over the same room: the owner's line `<keyword> #<tag> <text>` goes to that project's conversation on the sender, and
// that conversation's replies come back as `<reply_prefix> #<tag> <text>`. The tag is the first 8 hex of the sha256 of the conversation's target
// (`ch:<id>`, or `lane:<name>` for a project without a channel), so the target itself never goes into the room; the sender finds the conversation again by
// hashing its own projects' targets.
const TAG_LEN = 8;
export const isChatTag = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}$/.test(v);
/** The tag of the conversation `target`. */
export const chatTag = (target: string): string => createHash("sha256").update(target).digest("hex").slice(0, TAG_LEN);
/** The tag of the project with key `key`. */
export const projectTag = (key: string): string => chatTag(`project:${key}`);
/** `tag` names the project with key `key`: its own tag, or its conversation `conv`'s, which an older reader asks by. */
export const isProjectTag = (tag: string, key: string, conv?: string): boolean => projectTag(key) === tag || (!!conv && chatTag(conv) === tag);
const TAGGED = /^#([0-9a-f]{8})(?:\s+([\s\S]*))?$/;
/** A line's text behind its project tag: `{ tag, text }`, or `{ text }` untouched when it carries none. */
export function splitChatTag(text: string): { tag?: string; text: string } {
	const m = TAGGED.exec(text.trim());
	return m ? { tag: m[1]!, text: (m[2] ?? "").trim() } : { text };
}
/** The tag a reply to `target` goes out behind: the conversation's own when it is one of the projects' conversations `chats` (the targets the snapshot tags),
 *  its parent's for a thread of one (`parentOf`: the thread's parent target), else none, since a tag the reader cannot map would hide the reply. */
export function replyTag(target: string, chats: Iterable<string>, parentOf: (thread: string) => string | undefined): string | undefined {
	const conv = target.startsWith("th:") ? parentOf(target.slice(3)) : target;
	return conv && [...chats].includes(conv) ? chatTag(conv) : undefined;
}
/** `text` addressed to the conversation with `tag` (none: as it is). */
export const withChatTag = (tag: string | undefined, text: string): string => (tag ? `#${tag} ${text}` : text);

const LIMITS = { projects: 30, sessions: 15, monitors: 20, todos: 5, notices: 5 } as const;
const KEEP = 3;
const TEXT_MAX = 120;

// Personal paths (a home folder, a Windows user folder) and e-mail addresses never leave the computer; tokens and known secret values go through scrub.
const PATH_RE = /(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)[^\s"'`)]*/g;
// A link can carry a signed query: a shown line keeps no address.
export const LINK_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const MAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/** One shown string, cleaned: secrets masked, personal paths and mail addresses replaced, one line, at most `max` characters. */
export function cleanText(s: unknown, max = TEXT_MAX): string {
	if (typeof s !== "string") return "";
	const out = scrub(s).replace(LINK_RE, "…").replace(PATH_RE, "…").replace(MAIL_RE, "…").replace(/\s+/g, " ").trim();
	return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

const str = (v: unknown, max = TEXT_MAX) => cleanText(v, max) || undefined;
const opt = <K extends string, V>(k: K, v: V | undefined): { [P in K]?: V } => (v === undefined || v === "" ? {} : ({ [k]: v } as { [P in K]?: V }));
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : []);
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | undefined => (list.includes(v as T) ? (v as T) : undefined);

/** The project rows of a snapshot or a list part (hub/relay-list.ts), cleaned; a row with no key or name is dropped. */
export const normalizeProjects = (raw: unknown): SnapProject[] =>
	arr(raw)
		.map(p => ({ key: str(p.key, 200) ?? "", name: str(p.name, 80) ?? "", ...opt("note", str(p.note)), ...opt("live", typeof p.live === "number" && p.live > 0 ? Math.floor(p.live) : undefined), ...opt("chat", isChatTag(p.chat) ? p.chat : undefined), ...opt("tag", isChatTag(p.tag) ? p.tag : undefined), ...opt("state", oneOf(p.state, PROJECT_STATES)), ...opt("from", oneOf(p.from, PROJECT_FROM)) }))
		.filter(p => p.key && p.name);

/** Any input shaped like a snapshot, made safe: unknown fields dropped, every string cleaned, lists cut to their limits. */
export function normalizeSnapshot(raw: unknown): Snapshot | undefined {
	const o = raw as Record<string, unknown> | null;
	if (!o || typeof o !== "object" || o.v !== 1 || typeof o.at !== "number" || !Number.isFinite(o.at)) return undefined;
	const t = (o.todos ?? {}) as Record<string, unknown>;
	const projects = normalizeProjects(o.projects);
	const more = (typeof o.more === "number" && Number.isFinite(o.more) && o.more > 0 ? Math.floor(o.more) : 0) + Math.max(0, projects.length - LIMITS.projects);
	const snap: Snapshot = {
		v: 1,
		at: o.at,
		projects: projects.slice(0, LIMITS.projects),
		sessions: arr(o.sessions)
			.map(s => ({ name: str(s.name, 60) ?? "", ...opt("title", str(s.title, 80)), status: str(s.status, 30) ?? "", live: s.live === true, ...opt("waiting", s.waiting === true ? true : undefined), ...opt("at", str(s.at, 40)), ...opt("chat", isChatTag(s.chat) ? s.chat : undefined) }))
			.filter(s => s.name)
			.slice(0, LIMITS.sessions),
		monitors: arr(o.monitors)
			.map(m => ({
				name: str(m.name, 80) ?? "",
				kind: oneOf(m.kind, ["watch", "schedule"] as const) ?? "watch",
				...opt("result", oneOf(m.result, ["ok", "changed", "fail"] as const)),
				...opt("paused", m.paused === true ? true : undefined),
				...opt("conn", oneOf(m.conn, ["connected", "disconnected"] as const)),
				...opt("last", str(m.last, 40)),
				...opt("next", str(m.next, 40)),
				...opt("summary", str(m.summary)),
			}))
			.filter(m => m.name)
			.slice(0, LIMITS.monitors),
		todos: { open: typeof t.open === "number" && t.open > 0 ? Math.floor(t.open) : 0, items: (Array.isArray(t.items) ? t.items : []).map(x => cleanText(x)).filter(Boolean).slice(0, LIMITS.todos) },
		notices: arr(o.notices)
			.map(n => ({ at: str(n.at, 40) ?? "", tone: str(n.tone, 20) ?? "", title: str(n.title) ?? "" }))
			.filter(n => n.title)
			.slice(0, LIMITS.notices),
	};
	if (o.cut === true) snap.cut = true;
	if (more) snap.more = more;
	if (o.detail === true) snap.detail = true;
	if (o.manage === true) snap.manage = true;
	if (o.settings === true) snap.settings = true;
	if (o.list === true) snap.list = true;
	if (o.live === true) snap.live = true;
	return snap;
}

const bodyOf = (prefix: string, s: Snapshot) => `${prefix ? `${prefix} ` : ""}${SNAPSHOT_MARK} ${JSON.stringify(s)}`;

/** The message to post: cleaned, then cut until it fits MAX_SNAPSHOT_CHARS: the line under a name goes first (a project's note, a monitor's last output, the
 * last rows' first), then the longest of the other lists lose their last items down to KEEP each, and only then do projects go: a project left out cannot be
 * opened or edited by the reader at all, a session or a monitor left out is only not listed. Undefined for a non-snapshot. */
export function encodeSnapshot(prefix: string, raw: unknown): string | undefined {
	const s = normalizeSnapshot(raw);
	if (!s) return undefined;
	let out = bodyOf(prefix, s);
	const rows: Array<{ note?: string; summary?: string }> = [...s.monitors, ...s.projects].reverse();
	for (const x of rows) {
		if (out.length <= MAX_SNAPSHOT_CHARS) break;
		if (!x.note && !x.summary) continue;
		delete x.note;
		delete x.summary;
		s.cut = true;
		out = bodyOf(prefix, s);
	}
	while (out.length > MAX_SNAPSHOT_CHARS) {
		const lists = [s.monitors, s.sessions, s.notices, s.todos.items] as unknown[][];
		const longest = lists.reduce((a, b) => (b.length > a.length ? b : a));
		if (longest.length > KEEP || (longest.length && !s.projects.length)) longest.pop();
		else if (s.projects.pop()) s.more = (s.more ?? 0) + 1;
		else return undefined;
		s.cut = true;
		out = bodyOf(prefix, s);
	}
	return out;
}

/** A reply's text (after the reply prefix) is a snapshot line: it is never shown as a message. */
export const isSnapshotText = (text: string): boolean => text.trimStart().startsWith(SNAPSHOT_MARK);

/** The snapshot in a reply's text (after the reply prefix), checked and cleaned again; undefined when it is not one or does not parse. */
export function decodeSnapshot(text: string): Snapshot | undefined {
	const t = text.trimStart();
	if (!t.startsWith(SNAPSHOT_MARK)) return undefined;
	try {
		return normalizeSnapshot(JSON.parse(t.slice(SNAPSHOT_MARK.length)));
	} catch {
		return undefined;
	}
}

// What a reader would call a change: the times a watch ran or runs next, its last output line and a session's last report move on every run, so they
// do not count (a fresh copy of them still goes out with the next real change or the heartbeat). Every post is a message in the owner's room.
const stable = (s: Snapshot) =>
	JSON.stringify({
		projects: s.projects,
		more: s.more,
		sessions: s.sessions.map(({ at: _at, ...rest }) => rest),
		monitors: s.monitors.map(({ last: _l, next: _n, summary: _s, ...rest }) => rest),
		todos: s.todos,
		notices: s.notices,
		detail: s.detail,
		manage: s.manage,
		settings: s.settings,
		list: s.list,
		live: s.live,
	});
/** Whether `b` differs from `a` in what a reader would notice: the sender posts only when this is true (or the heartbeat is due). */
export const snapshotChanged = (a: Snapshot | undefined, b: Snapshot): boolean => !a || stable(a) !== stable(b);
