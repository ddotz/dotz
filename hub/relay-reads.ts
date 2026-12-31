import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeAtomic } from "./config.ts";
import type { RelayConv, RelayLine } from "./messenger.ts";

// Where the owner has read up to in each conversation of a computer reached only through a messenger room, kept on the computer whose web app shows it: the
// room itself says nothing about it, and saying it there would cost a line per opened chat. The last line is kept too, so a conversation still names it once
// the room's newest messages no longer hold it. A conversation is `main` or its tag (hub/relay-snapshot.ts chatTag).

const UNREAD_KEEP = 99;
const TEXT_KEEP = 300;
const CONVS_KEEP = 200;
/** `top`: the newest line seen; `unread`: the ids of that computer's lines the owner has not read. */
type Seen = { top: number; unread: number[]; last?: { id: number; at: number; me: boolean; text: string } };
/** `prefix`: the reply prefix it was read under (another one is another computer); `refused`: answers that computer did not take, which are no lines of the chat. */
type PeerReads = { prefix: string; convs: Record<string, Seen>; refused: string[] };

export function createRelayReads(file: string | undefined, log: (m: string) => void) {
	let all: Record<string, PeerReads> | undefined;
	const load = (): Record<string, PeerReads> => {
		if (all) return all;
		all = {};
		try {
			if (file && existsSync(file)) all = JSON.parse(readFileSync(file, "utf8")) as Record<string, PeerReads>;
		} catch (e) {
			log(`relay reads: could not read the saved positions (${e instanceof Error ? e.message : e})`);
		}
		return all;
	};
	const save = (): void => {
		if (!file) return;
		try {
			mkdirSync(dirname(file), { recursive: true });
			writeAtomic(file, `${JSON.stringify(load())}\n`, 0o600);
		} catch (e) {
			log(`relay reads: could not save the positions (${e instanceof Error ? e.message : e})`);
		}
	};
	const peerOf = (key: string, prefix: string): { p: PeerReads; fresh: boolean } => {
		const old = load()[key];
		if (old?.prefix === prefix) return { p: old, fresh: false };
		return { p: (load()[key] = { prefix, convs: {}, refused: [] }), fresh: true };
	};

	return {
		refused: (key: string): ReadonlySet<string> => new Set(load()[key]?.refused),
		refuse(key: string, prefix: string, ids: string[]): void {
			const { p } = peerOf(key, prefix), more = ids.filter(id => !p.refused.includes(id));
			if (!more.length) return;
			p.refused = [...p.refused, ...more].slice(-200);
			save();
		},
		/** The conversations of one computer with the lines now in the room taken in. What was there before this computer was first shown counts as read. */
		take(key: string, prefix: string, now: ReadonlyMap<string, RelayLine[]>): RelayConv[] {
			const { p, fresh } = peerOf(key, prefix);
			let moved = fresh;
			for (const [c, lines] of now) {
				const last = lines.at(-1), s = (p.convs[c] ??= { top: 0, unread: [] });
				if (!last || last.id <= s.top) continue;
				for (const l of fresh ? [] : lines) if (l.id > s.top) s.unread = l.me ? [] : [...s.unread, l.id].slice(-UNREAD_KEEP);
				s.top = last.id;
				s.last = { id: last.id, at: last.at, me: last.me, text: last.text.slice(0, TEXT_KEEP) };
				moved = true;
			}
			const entries = Object.entries(p.convs);
			if (entries.length > CONVS_KEEP) {
				const keep = new Set(entries.filter(([c, s]) => c === "main" || s.unread.length > 0).map(([c]) => c));
				for (const [c] of entries.filter(([k]) => !keep.has(k)).sort((a, b) => b[1].top - a[1].top).slice(0, CONVS_KEEP)) keep.add(c);
				for (const [c] of entries) if (!keep.has(c)) { delete p.convs[c]; moved = true; }
			}
			if (moved) save();
			return Object.entries(p.convs).map(([c, s]) => ({ c, unread: s.unread.length, ...(s.last ? { last: { at: s.last.at, me: s.last.me, text: s.last.text } } : {}) }));
		},
		/** The owner has read conversation `c` up to line `id`. */
		read(key: string, c: string, id: number): void {
			const s = load()[key]?.convs[c];
			if (!s?.unread.some(x => x <= id)) return;
			s.unread = s.unread.filter(x => x > id);
			save();
		},
	};
}
