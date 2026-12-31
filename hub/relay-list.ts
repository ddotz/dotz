import { MAX_SNAPSHOT_CHARS, normalizeProjects, type SnapProject, type Snapshot, splitChatTag } from "./relay-snapshot.ts";

// Every project of a computer reached only through the messenger room. One status line (hub/relay-snapshot.ts) holds what fits in it; a computer whose
// projects do not fit sends them all once more, split over lines `<reply_prefix> #dotz-list.v1 {at,part,of,projects}`. Only to a reader that has a screen of
// that computer open: it says so with the owner's line `<keyword> #dotz-list.v1 {"op":"watch","list":true}` (`list`: it lacks some of them), which an older
// reader never sends (it would show the parts as chat). While it is watched, that computer's status goes out soon after a change instead of up to MIN_GAP_MS later (hub/relay-snapshot-send.ts).

export const LIST_MARK = "#dotz-list.v1";
/** More projects than this many lines hold are only counted. */
const MAX_PARTS = 12;
export type ListPart = { v: 1; at: number; part: number; of: number; projects: SnapProject[] };

/** `live`: the reader knows the live line (hub/relay-live.ts); `notices`: it has none of the notices yet (hub/relay-notices.ts). */
export type Watch = { list: boolean; live?: true; notices?: true };
export const watchText = (w: Watch): string => `${LIST_MARK} ${JSON.stringify({ op: "watch", ...w })}`;
export const isListText = (text: string): boolean => splitChatTag(text).text.trimStart().startsWith(LIST_MARK);
const jsonBehind = (text: string): Record<string, unknown> | undefined => {
	const t = text.trim();
	if (!t.startsWith(LIST_MARK)) return undefined;
	try {
		return JSON.parse(t.slice(LIST_MARK.length)) as Record<string, unknown>;
	} catch {
		return undefined;
	}
};
/** The owner's line says a screen of this computer is open, or undefined when it says something else. */
export function parseWatch(text: string): Watch | undefined {
	const o = jsonBehind(text);
	return o?.op === "watch" ? { list: o.list === true, ...(o.live === true ? { live: true as const } : {}), ...(o.notices === true ? { notices: true as const } : {}) } : undefined;
}

/** The lines that carry `raw`, each under MAX_SNAPSHOT_CHARS, in order. */
export function encodeList(prefix: string, at: number, raw: unknown): string[] {
	const line = (part: number, of: number, projects: SnapProject[]) => `${prefix} ${LIST_MARK} ${JSON.stringify({ v: 1, at, part, of, projects })}`;
	const parts: SnapProject[][] = [[]];
	for (const p of normalizeProjects(raw)) {
		const last = parts.at(-1)!;
		if (last.length && line(MAX_PARTS, MAX_PARTS, [...last, p]).length > MAX_SNAPSHOT_CHARS) parts.push([p]);
		else last.push(p);
	}
	const kept = parts.slice(0, MAX_PARTS);
	return kept.map((projects, i) => line(i + 1, kept.length, projects));
}

export function decodeListPart(text: string): ListPart | undefined {
	const o = jsonBehind(text);
	const n = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
	return o?.v === 1 && n(o.at) && n(o.part) && n(o.of) && o.part <= o.of && o.of <= MAX_PARTS ? { v: 1, at: o.at, part: o.part, of: o.of, projects: normalizeProjects(o.projects) } : undefined;
}

export type FullList = { at: number; projects: SnapProject[] };
/** The newest list whose parts are all among `parts`. */
export function wholeList(parts: ListPart[]): FullList | undefined {
	const by = new Map<number, Map<number, ListPart>>();
	for (const p of parts) by.set(p.at, (by.get(p.at) ?? new Map<number, ListPart>()).set(p.part, p));
	for (const at of [...by.keys()].sort((a, b) => b - a)) {
		const got = [...by.get(at)!.values()].sort((a, b) => a.part - b.part);
		if (got.length === got[0]!.of && got.every(p => p.of === got[0]!.of)) return { at, projects: got.flatMap(p => p.projects) };
	}
	return undefined;
}

/** The snapshot with every project: the newer of the two says how a project is, the list adds what did not fit in the snapshot. A complete snapshot that is
 *  newer needs none of the list's rows: a project it does not name is gone. */
export function withList(s: Snapshot, list: FullList | undefined): Snapshot {
	if (!list || (!s.more && !s.cut)) return s;
	const listed = new Map(list.projects.map(p => [p.key, p]));
	if (list.at >= s.at) return { ...s, projects: list.projects, more: undefined };
	if (!s.more) return { ...s, projects: s.projects.map(p => ({ ...(p.note ? {} : { note: listed.get(p.key)?.note }), ...p })) };
	const here = new Set(s.projects.map(p => p.key)), rest = list.projects.filter(p => !here.has(p.key)).slice(0, s.more);
	return { ...s, projects: [...s.projects, ...rest], more: s.more - rest.length || undefined };
}
