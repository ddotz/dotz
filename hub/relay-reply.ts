import { cleanText, MAX_SNAPSHOT_CHARS, splitChatTag } from "./relay-snapshot.ts";

// What a computer reached only through the messenger room answers to one request of the owner that asks for something to see (hub/relay-live.ts, the acts
// `monitor` and `command`): its monitors, one monitor's settings, a command's card. `<reply_prefix> #dotz-reply.v1 <json>`, `re` naming the request, over
// more than one line when a long list needs it. Sent only for a request, so it costs the room nothing while nobody asks. The lists of what may be asked
// for are here too: a setting or a command that is not on them is refused by both ends.

export const REPLY_MARK = "#dotz-reply.v1";
export type MonitorKind = "watch" | "schedule";
/** The settings of a monitor that may be changed over the room. Where it reports to (the messengers) and what a schedule tells the agent stay on that computer. */
export const MONITOR_FIELDS: Record<MonitorKind, readonly string[]> = { watch: ["enabled", "every_minutes", "label", "notify", "push"], schedule: ["enabled", "every_minutes", "at", "name"] };
/** The commands that may be run over the room: no account, key or login. /abort is the stop button's own request, which names the turn it stops. */
export const ROOM_COMMANDS: readonly string[] = ["help", "status", "context", "lanes", "compact", "model", "effort", "restart", "stop", "resume"];
/** Those that only read. */
export const READING_COMMANDS: readonly string[] = ["help", "status", "context", "lanes"];
export const commandName = (text: string): string | undefined => /^\/([a-z-]+)(?:\s|$)/i.exec(text)?.[1]!.toLowerCase();

/** `here`: only that computer itself runs or changes it (it keeps a login, or asks for the owner's approval). `group`: the project it belongs to. */
export type RelayMonitor = {
	id: string; kind: MonitorKind; name: string; last?: string; result?: "ok" | "changed" | "fail"; next?: string; every?: string; conn?: "connected" | "disconnected"; since?: string;
	why?: "login" | "check"; paused?: true; summary?: string; run?: string; group?: string; fails?: number; ok?: string; here?: true;
};
export type RelayField = {
	key: string; label: string; type: "bool" | "number" | "enum" | "text"; help?: string; section?: string; switch?: true; options?: string[]; labels?: Record<string, string>; min?: number; max?: number;
	value: boolean | number | string;
};
export type RelayCard = { title: string; tone?: "ok" | "busy" | "warn" | "err"; facts: Array<{ label: string; value: string }>; note?: string; actions?: Array<{ label: string; send: string }> };
/** `monitors`: all of them; `one`: that monitor as it is after the request; `gone`: the id of one that was deleted. */
export type ReplyBody = { monitors?: RelayMonitor[]; one?: RelayMonitor; gone?: string; fields?: RelayField[]; card?: RelayCard };
export type Reply = ReplyBody & { v: 1; at: number; re: string; error?: string; /** Line `part` of `of`. */ part?: number; of?: number; cut?: true };

const MONITORS = 60, MAX_PARTS = 6;
type Json = Record<string, unknown>;
const dict = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const rows = (v: unknown, max: number): Json[] => (Array.isArray(v) ? v.map(dict).filter((x): x is Json => !!x).slice(0, max) : []);
const opt = <K extends string, V>(k: K, v: V | undefined | false | "" | 0): { [P in K]?: V } => (v ? ({ [k]: v } as { [P in K]?: V }) : {});
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | undefined => list.find(x => x === v);
const time = (v: unknown): string => (typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : "");
const count = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0);
export const isMonitorId = (v: unknown): v is string => typeof v === "string" && /^[\w-]{1,64}$/.test(v);

function monitor(m: Json | undefined): RelayMonitor | undefined {
	const kind = oneOf(m?.kind, ["watch", "schedule"] as const), name = cleanText(m?.name, 80);
	if (!m || !kind || !name || !isMonitorId(m.id)) return undefined;
	return {
		id: m.id, kind, name,
		...opt("last", time(m.last)), ...opt("result", oneOf(m.result, ["ok", "changed", "fail"] as const)), ...opt("next", time(m.next)), ...opt("every", cleanText(m.every, 30)),
		...opt("conn", oneOf(m.conn, ["connected", "disconnected"] as const)), ...opt("since", time(m.since)), ...opt("why", oneOf(m.why, ["login", "check"] as const)),
		...opt("paused", m.paused === true && (true as const)), ...opt("summary", cleanText(m.summary, 80)), ...opt("run", oneOf(m.run, ["fired", "answered", "silent", "held", "failed"])),
		...opt("group", cleanText(m.group, 40)), ...opt("fails", count(m.fails)), ...opt("ok", time(m.ok)), ...opt("here", m.here === true && (true as const)),
	};
}
function field(f: Json): RelayField | undefined {
	const type = oneOf(f.type, ["bool", "number", "enum", "text"] as const), key = cleanText(f.key, 30), v = f.value;
	if (!type || !key || typeof v !== (type === "bool" ? "boolean" : type === "number" ? "number" : "string")) return undefined;
	const options = Array.isArray(f.options) ? f.options.map(x => cleanText(x, 20)).filter(Boolean).slice(0, 16) : undefined, labels = dict(f.labels);
	return {
		key, type, label: cleanText(f.label, 40), ...opt("help", cleanText(f.help, 120)), ...opt("section", cleanText(f.section, 20)), ...opt("switch", f.switch === true && (true as const)), ...opt("options", options),
		...opt("labels", options && labels && Object.fromEntries(options.map(o => [o, cleanText(labels[o], 40) || o]))),
		...(typeof f.min === "number" ? { min: f.min } : {}), ...(typeof f.max === "number" ? { max: f.max } : {}),
		value: typeof v === "string" ? cleanText(v, 80) : (v as boolean | number),
	};
}
const lines = (v: unknown, max: number): string => String(v ?? "").split("\n").map(l => cleanText(l, 160)).filter(Boolean).slice(0, max).join("\n");
function card(c: Json): RelayCard | undefined {
	const title = cleanText(c.title, 160);
	if (!title) return undefined;
	const actions = rows(c.actions, 6).map(a => ({ label: cleanText(a.label, 60), send: cleanText(a.send, 160) })).filter(a => a.label && ROOM_COMMANDS.includes(commandName(a.send) ?? ""));
	return {
		title, ...opt("tone", oneOf(c.tone, ["ok", "busy", "warn", "err"] as const)),
		facts: rows(c.facts, 40).map(f => ({ label: cleanText(f.label, 60), value: lines(f.value, 12) })),
		...opt("note", lines(c.note, 8)), ...opt("actions", actions.length ? actions : undefined),
	};
}

/** Any input shaped like a reply, made safe: unknown fields dropped, every string cleaned, lists cut to their limits. */
export function normalizeReply(raw: unknown): Reply | undefined {
	const o = dict(raw);
	if (!o || o.v !== 1 || typeof o.at !== "number" || !Number.isFinite(o.at) || typeof o.re !== "string" || !/^[0-9a-f]{8}$/.test(o.re)) return undefined;
	const part = count(o.part), of = count(o.of), c = dict(o.card);
	return {
		v: 1, at: o.at, re: o.re, ...opt("error", cleanText(o.error, 200)),
		...(Array.isArray(o.monitors) ? { monitors: rows(o.monitors, MONITORS).flatMap(m => monitor(m) ?? []) } : {}),
		...opt("one", monitor(dict(o.one))), ...opt("gone", isMonitorId(o.gone) && o.gone),
		...(Array.isArray(o.fields) ? { fields: rows(o.fields, 12).flatMap(f => field(f) ?? []) } : {}),
		...opt("card", c && card(c)), ...opt("cut", o.cut === true && (true as const)),
		...(part && of && part <= of && of <= MAX_PARTS ? { part, of } : {}),
	};
}

/** The lines to post, each under MAX_SNAPSHOT_CHARS: a list goes over as many as it needs, a card loses its last facts. */
export function encodeReply(prefix: string, raw: Reply): string[] {
	const { monitors, ...s } = normalizeReply(raw)!;
	const line = (r: Reply) => `${prefix} ${REPLY_MARK} ${JSON.stringify(r)}`;
	const fits = (r: Reply) => line(r).length <= MAX_SNAPSHOT_CHARS;
	while (s.card?.facts.length && !fits(s)) {
		s.card.facts.pop();
		s.cut = true;
	}
	if (!monitors) return [line(s)];
	const parts: RelayMonitor[][] = [[]];
	for (const m of monitors) {
		if (parts.at(-1)!.length && !fits({ ...s, monitors: [...parts.at(-1)!, m], part: MAX_PARTS, of: MAX_PARTS })) parts.push([]);
		parts.at(-1)!.push(m);
	}
	const kept = parts.slice(0, MAX_PARTS);
	return kept.map((list, i) => line({ ...s, monitors: list, ...(kept.length > 1 ? { part: i + 1, of: kept.length } : {}) }));
}
export const isReplyText = (text: string): boolean => splitChatTag(text).text.trimStart().startsWith(REPLY_MARK);
export function decodeReply(text: string): Reply | undefined {
	const t = text.trim();
	if (!t.startsWith(REPLY_MARK)) return undefined;
	try {
		return normalizeReply(JSON.parse(t.slice(REPLY_MARK.length)));
	} catch {
		return undefined;
	}
}

export type RelayMonitors = { at: number; items: RelayMonitor[] };
/** The replies in the order they came, a list of several lines as one once all of them are there, and the monitors as they stand after them. */
export function takeReplies(got: Reply[], held?: RelayMonitors): { replies: Reply[]; monitors?: RelayMonitors } {
	const parts = new Map<string, Reply[]>(), replies: Reply[] = [];
	let monitors = held;
	for (let r of got) {
		if (r.of) {
			const all = parts.get(r.re) ?? [];
			parts.set(r.re, [...all.filter(x => x.part !== r.part), r]);
			if (parts.get(r.re)!.length < r.of) continue;
			const { part: _part, of: _of, ...whole } = r;
			r = { ...whole, monitors: parts.get(r.re)!.sort((a, b) => a.part! - b.part!).flatMap(x => x.monitors ?? []) };
		}
		replies.push(r);
		const one = r.one;
		if (r.monitors) monitors = { at: r.at, items: r.monitors };
		else if (monitors && one) monitors = { at: r.at, items: monitors.items.some(m => m.id === one.id && m.kind === one.kind) ? monitors.items.map(m => (m.id === one.id && m.kind === one.kind ? one : m)) : [...monitors.items, one] };
		else if (monitors && r.gone) monitors = { at: r.at, items: monitors.items.filter(m => m.id !== r.gone) };
	}
	return { replies, ...(monitors ? { monitors } : {}) };
}
