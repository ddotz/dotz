import { bareKeyword, commandOf, filesOf, type Message_, type SelfChatPeer, startsWord } from "./jandi-selfchat.ts";
import type { RelayLine } from "./messenger.ts";
import { decodeListPart, type FullList, type ListPart, wholeList } from "./relay-list.ts";
import { parseActLine } from "./relay-live.ts";
import { decodeDetail, isRelayAsk, isRelayData, type ProjectDetail } from "./relay-project.ts";
import { decodeSettings, type SettingsAnswer } from "./relay-settings.ts";
import { decodeSnapshot, type Snapshot, splitChatTag } from "./relay-snapshot.ts";

// What the messages of the self chat's room say about one computer reached through it (hub/jandi-peers.ts): its conversations' lines, and the newest of each
// kind of answer it posted. Reading only: nothing here asks JANDI or keeps anything.

export type Line = RelayLine;
export type Rec = { id: number; time?: unknown; createdAt?: unknown; fromEntity: number; message?: Message_ };
/** What a question's last line tells someone who reads the messenger itself; the web app shows its buttons instead. */
export const ASK_HINT = "번호로 답해 주세요";
const ASK_HINT_END = new RegExp(`\\n+${ASK_HINT}\\s*$`);
export const ONLINE_MS = 24 * 3600_000;

const stamp = (r: Rec): number => {
	const v = r.time ?? r.createdAt;
	if (typeof v === "number") return v < 1e11 ? v * 1000 : v;
	return typeof v === "string" ? Date.parse(v) || 0 : 0;
};
const bodyOf = (r: Rec) => (typeof r.message?.content?.body === "string" ? r.message.content.body.trim() : "");
/** The names of a message's files, the way the computer that saves them names them. */
const fileNames = (r: Rec): string[] =>
	filesOf(r.message).flatMap(f => [f.name, f.filename, f.title].find((x): x is string => typeof x === "string" && x.trim() !== "") ?? []);

/** The room's messages of one peer's conversation, oldest first: the owner's `<keyword> …` and any `<reply_prefix> …` reply. `chat`: the conversation
 *  of one of its projects (the lines behind `#<chat>`, hub/relay-snapshot.ts chatTag), undefined for its main one (the untagged lines), null for every line.
 *  An answer the owner tapped (hub/relay-live.ts) reads as he would have written it, unless that computer refused it. */
export function linesOf(records: Rec[], member: number, peer: SelfChatPeer, chat: string | undefined | null = undefined, sessions: ReadonlySet<string> = new Set(), refused: ReadonlySet<string> = new Set()): Line[] {
	const out: Line[] = [], tapped = new Set<string>();
	const ours = (text: string): string | undefined => {
		const s = splitChatTag(text);
		return chat === null || s.tag === chat || (chat === undefined && (!s.tag || sessions.has(s.tag))) ? s.text : undefined;
	};
	for (const r of [...records].sort((a, b) => a.id - b.id)) {
		const body = bodyOf(r);
		// The owner's file goes with its caption: `<keyword> <label>`, or the keyword alone.
		const names = r.fromEntity === member ? fileNames(r) : [];
		const mine = r.fromEntity === member ? (commandOf(body, peer.keyword) ?? (names.length && bareKeyword(body, peer.keyword) ? "" : undefined)) : undefined;
		const tap = mine === undefined ? undefined : parseActLine(mine);
		if (tap) {
			const a = tap.act;
			if (a?.action !== "answer" || refused.has(tap.id) || tapped.has(tap.id) || (chat !== null && a.c !== (chat ?? "main"))) continue;
			tapped.add(tap.id);
			out.push({ id: r.id, at: stamp(r), me: true, ...(a.n && a.label ? { text: `${a.n}) ${a.label}${a.note ? ` - ${a.note}` : ""}`, pick: { q: a.q, n: a.n, label: a.label } } : { text: a.note ?? "" }) });
		} else if (mine !== undefined) {
			const said = isRelayAsk(mine) ? undefined : ours(mine);   // a request about a project or the settings (hub/relay-project.ts, hub/relay-settings.ts) is not a line
			const text = [said, ...names].filter(Boolean).join(" ");
			if (said !== undefined && text) out.push({ id: r.id, at: stamp(r), me: true, text });
		} else if (startsWord(body, peer.reply_prefix)) {
			const text = body.slice(peer.reply_prefix.length).replace(ASK_HINT_END, "").trim();
			const said = text && !isRelayData(text) ? ours(text) : undefined;
			if (said) out.push({ id: r.id, at: stamp(r), me: false, text: said });
		}
	}
	return out;
}

/** One peer's answers among the room's messages that `decode` reads, oldest first. */
export const allOf = <V>(records: Rec[], peer: SelfChatPeer, decode: (text: string) => V | undefined): Array<{ id: number; value: V }> =>
	records.flatMap(r => {
		const body = bodyOf(r), value = startsWord(body, peer.reply_prefix) ? decode(body.slice(peer.reply_prefix.length)) : undefined;
		return value ? [{ id: r.id, value }] : [];
	}).sort((a, b) => a.id - b.id);
/** The newest of one peer's answers among the room's messages that `decode` reads (its text behind the reply prefix), with its line's id and time. */
export function newestOf<V>(records: Rec[], peer: SelfChatPeer, decode: (text: string) => V | undefined): { id: number; received_at: number; value: V } | undefined {
	let best: { id: number; received_at: number; value: V } | undefined;
	for (const r of records) {
		const body = bodyOf(r);
		if (!startsWord(body, peer.reply_prefix) || (best && r.id < best.id)) continue;
		const value = decode(body.slice(peer.reply_prefix.length));
		if (value) best = { id: r.id, received_at: stamp(r), value };
	}
	return best;
}

export type KeptDetail = { id: number; received_at: number; detail: ProjectDetail };
/** The newest answer of one peer about its project with tag `chat` (hub/relay-project.ts) among the room's messages, or undefined. */
export function detailOf(records: Rec[], peer: SelfChatPeer, chat: string): KeptDetail | undefined {
	const k = newestOf(records, peer, said => {
		const { tag, text } = splitChatTag(said);
		return tag === chat ? decodeDetail(text) : undefined;
	});
	return k && { id: k.id, received_at: k.received_at, detail: k.value };
}
export type KeptSettings = { id: number; received_at: number; settings: SettingsAnswer };
/** The newest answer of one peer about its settings (hub/relay-settings.ts) among the room's messages, or undefined. */
export function settingsOf(records: Rec[], peer: SelfChatPeer): KeptSettings | undefined {
	const k = newestOf(records, peer, decodeSettings);
	return k && { id: k.id, received_at: k.received_at, settings: k.value };
}
/** The newest complete list of one peer's projects among the room's messages, or undefined. */
export const listOf = (records: Rec[], peer: SelfChatPeer): FullList | undefined =>
	wholeList(records.flatMap((r): ListPart[] => {
		const body = bodyOf(r), part = startsWord(body, peer.reply_prefix) ? decodeListPart(body.slice(peer.reply_prefix.length)) : undefined;
		return part ? [part] : [];
	}));

export type Kept = { id: number; reply_prefix: string; received_at: number; snapshot: Snapshot };

/** The newest snapshot line of one peer among the room's messages (a line that does not parse is passed over), or undefined. */
export function snapshotOf(records: Rec[], peer: SelfChatPeer): Kept | undefined {
	const k = newestOf(records, peer, decodeSnapshot);
	return k && { id: k.id, reply_prefix: peer.reply_prefix, received_at: k.received_at, snapshot: k.value };
}

/** Online: a reply of the peer is dated within the last 24 hours. */
export const isOnline = (lines: Line[], now: number): boolean => lines.some(l => !l.me && l.at > 0 && now - l.at <= ONLINE_MS);
