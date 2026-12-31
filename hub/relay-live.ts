import { commandName, isMonitorId, isReplyText, MONITOR_FIELDS, type MonitorKind, ROOM_COMMANDS } from "./relay-reply.ts";
import { cleanText, isChatTag, MAX_SNAPSHOT_CHARS, normalizeProjects, normalizeSnapshot, type Snapshot, splitChatTag } from "./relay-snapshot.ts";

// What moves on a computer reached only through the messenger room while a reader has a screen of it open: `<reply_prefix> #dotz-live.v1 <json>` says which
// conversations run, which questions wait with their options, the plans, how the reader's last requests ended, and what changed since its last status line
// (hub/relay-snapshot.ts), all in ONE line, so a busy hour costs few of them (hub/relay-live-send.ts). The owner's taps go the other way as
// `<keyword> #dotz-act.v1 {"id":"…","action":"…",…}`. This file is the one list of what may be asked: toAct refuses anything else on both ends, and the
// computer it is for checks again that the question is open and the turn is the one the owner saw (hub/relay-live-source.ts). Neither line is a chat line.

export const LIVE_MARK = "#dotz-live.v1";
export const ACT_MARK = "#dotz-act.v1";

/** A conversation: `main`, or its tag (hub/relay-snapshot.ts chatTag). */
export type ConvRef = string;
export type LiveRun = { c: ConvRef; kind: string; reason?: string; since?: string; detail?: string; todos?: number };
export type LiveOption = { n: number; label: string; desc?: string; detail?: true };
/** `here`: only that computer itself takes the answer (a send approval, a login). */
export type LiveCard = { id: string; c: ConvRef; at: string; title: string; evidence?: string[]; options: LiveOption[]; here?: true };
export type LivePlan = { c: ConvRef; phases: Array<{ name: string; tasks: Array<{ content: string; status: string }> }> };
/** What differs from the status line made at `base`: whole lists, and of the projects only the changed rows and the keys that are gone. */
export type LiveDelta = Partial<Pick<Snapshot, "projects" | "sessions" | "monitors" | "todos" | "notices">> & { gone?: string[] };
export type Live = { v: 1; at: number; base?: number; d?: LiveDelta; runs: LiveRun[]; cards: LiveCard[]; plans: LivePlan[]; /** The requests answered lately; `error`: why one was not done. */ done: Array<{ re: string; error?: string }>; cut?: true };

export type Act =
	/** With no `n` and `label` the `note` is the answer, in the owner's own words. */
	| { action: "answer"; card: string; c: ConvRef; q: string; n?: number; label?: string; note?: string }
	/** `since`: when the turn he saw began; `seen`: when that computer made the line he saw it in (the reading computer fills it in). */
	| { action: "stop"; c: ConvRef; since: string; seen?: number }
	/** What the owner does to notices (hub/relay-notices.ts), each as the same button of that computer's own web app; `for`: how long `later` puts a question off. */
	| { action: "notice"; c: "main"; op: NoticeOp; ids: string[]; for?: "hour" | "morning" }
	/** Answered with what there is to see (hub/relay-reply.ts): the monitors, one monitor's settings, or the monitor after it ran, changed or was deleted. */
	| { action: "monitor"; c: "main"; op: "list" }
	| { action: "monitor"; c: "main"; op: "get" | "run" | "remove"; kind: MonitorKind; mon: string; seen?: number }
	| { action: "monitor"; c: "main"; op: "set"; kind: MonitorKind; mon: string; values: Record<string, boolean | number | string>; seen?: number }
	/** A command of the search window (hub/control.ts), answered with its card. `seen` as in `stop`. */
	| { action: "command"; c: "main"; text: string; seen?: number };
export const NOTICE_OPS = ["read", "handled", "dismiss", "undismiss", "ignore", "unignore", "later", "more"] as const;
export type NoticeOp = (typeof NOTICE_OPS)[number];

const LIMITS = { runs: 24, cards: 12, options: 8, plans: 8, phases: 8, tasks: 20, done: 8 } as const;
export const LABEL_MAX = 80;
export const TITLE_MAX = 160;
export const NOTE_MAX = 500;
const IDS_MAX = 40;
const COMMAND_MAX = 400;
const RUN_KINDS = ["working", "waiting", "idle", "limited", "error", "stopped", "done"];
const TASK_STATES = ["pending", "in_progress", "completed", "abandoned"];

type Json = Record<string, unknown>;
const dict = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const rows = (v: unknown, max: number): Json[] => (Array.isArray(v) ? v.map(dict).filter((x): x is Json => !!x).slice(0, max) : []);
const opt = <K extends string, V>(k: K, v: V | undefined | false | "" | 0): { [P in K]?: V } => (v ? ({ [k]: v } as { [P in K]?: V }) : {});
const isRef = (v: unknown): v is ConvRef => v === "main" || isChatTag(v);
const isId = (v: unknown): v is string => typeof v === "string" && /^[\w-]{1,40}$/.test(v);
const isAskId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}$/.test(v);
const isTime = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0 && v < 100;

/** A request as the web app or the room carries it, or undefined for anything that is not on the list. */
export function toAct(raw: unknown): Act | undefined {
	const o = dict(raw);
	if (!o || !isRef(o.c)) return undefined;
	switch (o.action) {
		case "answer": {
			const { card, n, label, q, note } = o;
			if (!isId(card) || typeof q !== "string" || q.length > TITLE_MAX) return undefined;
			if (note !== undefined && (typeof note !== "string" || note.length > NOTE_MAX)) return undefined;
			const said = typeof note === "string" ? note.trim() : "";
			if (n === undefined && label === undefined) return said ? { action: "answer", card, c: o.c, q, note: said } : undefined;
			if (!isNumber(n) || typeof label !== "string" || !label || label.length > LABEL_MAX) return undefined;
			return { action: "answer", card, c: o.c, q, n, label, ...opt("note", said) };
		}
		case "stop":
			return isTime(o.since) ? { action: "stop", c: o.c, since: o.since, ...opt("seen", typeof o.seen === "number" && Number.isFinite(o.seen) && o.seen) } : undefined;
		case "notice": {
			const op = NOTICE_OPS.find(x => x === o.op), ids = Array.isArray(o.ids) ? o.ids : [], until = o.for === "hour" || o.for === "morning" ? o.for : undefined;
			if (!op || o.c !== "main" || !ids.length || ids.length > IDS_MAX || !ids.every(isId) || (op !== "read" && ids.length > 1) || (op === "later") !== !!until) return undefined;
			return { action: "notice", c: "main", op, ids, ...opt("for", until) };
		}
		case "monitor": {
			const { op, mon, values } = o, kind = o.kind === "watch" || o.kind === "schedule" ? o.kind : undefined, seen = opt("seen", typeof o.seen === "number" && Number.isFinite(o.seen) && o.seen);
			if (o.c !== "main") return undefined;
			if (op === "list") return { action: "monitor", c: "main", op };
			if (!kind || !isMonitorId(mon)) return undefined;
			if (op === "get" || op === "run" || op === "remove") return { action: "monitor", c: "main", op, kind, mon, ...seen };
			const set = Object.entries(dict(values) ?? {});
			if (op !== "set" || !set.length || !set.every(([k, v]) => MONITOR_FIELDS[kind].includes(k) && (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= LABEL_MAX)))) return undefined;
			return { action: "monitor", c: "main", op, kind, mon, values: Object.fromEntries(set) as Record<string, boolean | number | string>, ...seen };
		}
		case "command": {
			const text = typeof o.text === "string" ? o.text.trim() : "";
			if (o.c !== "main" || text.length > COMMAND_MAX || !ROOM_COMMANDS.includes(commandName(text) ?? "")) return undefined;
			return { action: "command", c: "main", text, ...opt("seen", typeof o.seen === "number" && Number.isFinite(o.seen) && o.seen) };
		}
		default:
			return undefined;
	}
}
/** What the reader posts behind `<keyword> `. */
export const actText = (id: string, act: Act): string => `${ACT_MARK} ${JSON.stringify({ id, ...act })}`;

const behind = (mark: string, text: string): Json | undefined => {
	const t = text.trim();
	if (!t.startsWith(mark)) return undefined;
	try {
		return dict(JSON.parse(t.slice(mark.length)));
	} catch {
		return undefined;
	}
};
const marked = (text: string, mark: string): boolean => splitChatTag(text).text.trimStart().startsWith(mark);
export const isActText = (text: string): boolean => marked(text, ACT_MARK);
/** A line's text is one of this file's two or the answer to a request, whatever tag stands before it: never a chat line. */
export const isLiveText = (text: string): boolean => marked(text, LIVE_MARK) || isActText(text) || isReplyText(text);
/** The request in an owner's line: its id, and `act` unless it asks for something that is not on the list (which is answered as refused). */
export function parseActLine(text: string): { id: string; act?: Act } | undefined {
	const o = behind(ACT_MARK, text);
	if (!o || !isAskId(o.id)) return undefined;
	const act = toAct(o);
	return { id: o.id, ...(act ? { act } : {}) };
}

function normalizeDelta(raw: unknown): LiveDelta | undefined {
	const o = dict(raw);
	if (!o) return undefined;
	const s = normalizeSnapshot({ ...o, v: 1, at: 1 })!;
	const d: LiveDelta = {};
	if (o.projects) d.projects = normalizeProjects(o.projects);
	if (o.sessions) d.sessions = s.sessions;
	if (o.monitors) d.monitors = s.monitors;
	if (o.todos) d.todos = s.todos;
	if (o.notices) d.notices = s.notices;
	const gone = (Array.isArray(o.gone) ? o.gone : []).map(k => cleanText(k)).filter(Boolean);
	if (gone.length) d.gone = gone;
	return Object.keys(d).length ? d : undefined;
}

/** Any input shaped like a live line, made safe: unknown fields dropped, every string cleaned, lists cut to their limits. */
export function normalizeLive(raw: unknown): Live | undefined {
	const o = dict(raw);
	if (!o || o.v !== 1 || typeof o.at !== "number" || !Number.isFinite(o.at)) return undefined;
	return {
		v: 1,
		at: o.at,
		...opt("base", typeof o.base === "number" && Number.isFinite(o.base) ? o.base : undefined),
		...opt("d", normalizeDelta(o.d)),
		runs: rows(o.runs, LIMITS.runs)
			.filter(r => isRef(r.c) && RUN_KINDS.includes(String(r.kind)))
			.map(r => ({ c: r.c as string, kind: String(r.kind), ...opt("reason", cleanText(r.reason, 20)), ...opt("since", isTime(r.since) && r.since), ...opt("detail", cleanText(r.detail, 80)), ...opt("todos", isNumber(r.todos) && r.todos) })),
		cards: rows(o.cards, LIMITS.cards)
			.filter(c => isId(c.id) && isRef(c.c) && isTime(c.at))
			.map(c => ({
				id: c.id as string,
				c: c.c as string,
				at: c.at as string,
				title: cleanText(c.title, TITLE_MAX),
				...opt("evidence", Array.isArray(c.evidence) && c.evidence.length ? c.evidence.map(x => cleanText(x, 160)).filter(Boolean).slice(0, 4) : undefined),
				options: rows(c.options, LIMITS.options).filter(x => isNumber(x.n)).map(x => ({ n: x.n as number, label: cleanText(x.label, LABEL_MAX), ...opt("desc", cleanText(x.desc, 160)), ...opt("detail", x.detail === true && (true as const)) })),
				...opt("here", c.here === true && (true as const)),
			}))
			.filter(c => c.title),
		plans: rows(o.plans, LIMITS.plans)
			.filter(p => isRef(p.c))
			.map(p => ({
				c: p.c as string,
				phases: rows(p.phases, LIMITS.phases).map(x => ({ name: cleanText(x.name, 40), tasks: rows(x.tasks, LIMITS.tasks).map(t => ({ content: cleanText(t.content, 80), status: TASK_STATES.includes(String(t.status)) ? String(t.status) : "pending" })) })),
			})),
		done: rows(o.done, LIMITS.done).filter(x => isAskId(x.re)).map(x => ({ re: x.re as string, ...opt("error", cleanText(x.error, 200)) })),
		...opt("cut", o.cut === true && (true as const)),
	};
}

/** The line to post, under MAX_SNAPSHOT_CHARS: the plans go first, then what stands under a question's title and options; a question itself never does.
 *  Undefined when what changed since the status line does not fit, so a new status line is due instead. */
export function encodeLive(prefix: string, raw: Live): string | undefined {
	const live = normalizeLive(raw);
	if (!live) return undefined;
	const body = () => `${prefix} ${LIVE_MARK} ${JSON.stringify(live)}`;
	const fits = () => body().length <= MAX_SNAPSHOT_CHARS;
	const drop: Array<() => void> = [
		...live.plans.map(() => () => void live.plans.pop()),
		...[...live.cards].reverse().map(c => () => {
			delete c.evidence;
			for (const o of c.options) delete o.desc;
		}),
	];
	for (const f of drop) {
		if (fits()) break;
		f();
		live.cut = true;
	}
	return fits() ? body() : undefined;
}
/** The live state in a reply's text, checked and cleaned again; undefined when it is not one or does not parse. */
export const decodeLive = (text: string): Live | undefined => normalizeLive(behind(LIVE_MARK, text));

const MONITORS_KEPT = 3;
const LISTS = ["sessions", "monitors", "todos", "notices"] as const;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** What the reader who holds `base` lacks to see `now`, or undefined when that is nothing. */
export function deltaOf(base: Snapshot, now: Snapshot): LiveDelta | undefined {
	const d: LiveDelta = {};
	// Of the monitors a status line had to leave out only the list the reader asks for tells (hub/relay-reply.ts): repeated here they would fill every line.
	const mine = { ...now, monitors: base.cut ? now.monitors.slice(0, Math.max(base.monitors.length, MONITORS_KEPT)) : now.monitors };
	for (const k of LISTS) if (!same(base[k], mine[k])) Object.assign(d, { [k]: mine[k] });
	const had = new Map(base.projects.map(p => [p.key, p])), has = new Set(now.projects.map(p => p.key));
	const changed = now.projects.filter(p => !same(had.get(p.key), p)), gone = base.projects.filter(p => !has.has(p.key)).map(p => p.key);
	if (changed.length) d.projects = changed;
	if (gone.length) d.gone = gone;
	return Object.keys(d).length ? d : undefined;
}
/** The snapshot `base` with what a live line says changed since. */
export function withDelta(base: Snapshot, live: Live | undefined): Snapshot {
	if (!live?.d || live.base !== base.at) return base;
	const { projects = [], gone = [], ...lists } = live.d;
	const next = new Map(projects.map(p => [p.key, p])), out = base.projects.filter(p => !gone.includes(p.key)).map(p => next.get(p.key) ?? p), here = new Set(out.map(p => p.key));
	return { ...base, ...lists, at: live.at, projects: [...out, ...projects.filter(p => !here.has(p.key))] };
}
