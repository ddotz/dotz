import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { msg } from "./i18n.ts";
import { allOf, type Line, linesOf, newestOf, type Rec } from "./jandi-peer-lines.ts";
import { commandOf, type SelfChatConfig, type SelfChatPeer, startsWord } from "./jandi-selfchat.ts";
import { RelayError, type RelayConv } from "./messenger.ts";
import { decodeHistory, type History, historyAskText, withHistory } from "./relay-history.ts";
import { type Act, actText, decodeLive, type Live, parseActLine } from "./relay-live.ts";
import { decodeNotices, type RelayNotices } from "./relay-notices.ts";
import { createRelayReads } from "./relay-reads.ts";
import { decodeReply, type RelayMonitors, type Reply, takeReplies } from "./relay-reply.ts";
import { isChatTag, type Snapshot, splitChatTag } from "./relay-snapshot.ts";

// The reading side of hub/relay-live.ts for the computers of the self chat (hub/jandi-peers.ts): each one's newest live line, the owner's taps for it, the
// history of one of its conversations and how far he has read each. The room is read and posted to by the caller.

const READS_FILE = "jandi-peer-reads.json";
/** A tap with no answer for this long is given up on; until then another one on the same card (or the same conversation's stop) waits. */
export const TAP_WAIT_MS = 2 * 60_000;
/** A conversation's history is asked for again after this long. */
const HISTORY_AGAIN_MS = 10 * 60_000;
const HISTORIES_KEEP = 64;

/** Every conversation of one peer that has a line in the room: `main`, or its tag. */
function convsOf(records: Rec[], member: number, peer: SelfChatPeer, refused: ReadonlySet<string>): Map<string, Line[]> {
	const tags = new Set(records.flatMap(r => {
		const body = typeof r.message?.content?.body === "string" ? r.message.content.body.trim() : "";
		const text = startsWord(body, peer.reply_prefix) ? body.slice(peer.reply_prefix.length) : r.fromEntity === member ? commandOf(body, peer.keyword) : undefined;
		const tap = text === undefined ? undefined : parseActLine(text), tag = tap ? tap.act?.c : splitChatTag(text ?? "").tag;
		return isChatTag(tag) ? [tag] : [];
	}));
	const of = (c?: string) => linesOf(records, member, peer, c, undefined, refused);
	return new Map([["main", of()] as const, ...[...tags].map(t => [t, of(t)] as const)].filter(([, lines]) => lines.length > 0));
}

/** Two requests with the same slot are the same tap: the second waits for the first one's end. */
function slotOf(act: Act): string {
	switch (act.action) {
		case "answer":
			return act.card;
		case "stop":
			return act.c;
		case "notice":
			return `${act.op} ${act.ids.join()}`;
		case "monitor":
			return act.op === "list" ? "monitors" : `monitor ${act.op} ${act.kind} ${act.mon}`;
		case "command":
			return act.text;
	}
}

type Deps = { now: () => number; dataDir?: string; log: (m: string) => void; /** Posts one line as the owner. */ post: (c: SelfChatConfig, text: string) => Promise<void> };
export function createPeerLive(deps: Deps) {
	const lives = new Map<string, { id: number; received_at: number; value: Live }>();   // per peer keyword
	const histories = new Map<string, { id: number; value: History }>();   // per conversation key
	const notices = new Map<string, { id: number; value: RelayNotices }>();   // per peer keyword
	const answers = new Map<string, { id: number; replies: Reply[]; monitors?: RelayMonitors }>();   // per peer keyword, up to the line `id`
	const askedHistory = new Map<string, number>();
	const taps = new Map<string, { id: string; at: number }>();   // the last tap per peer keyword and card (or conversation, for a stop)
	const reads = createRelayReads(deps.dataDir && join(deps.dataDir, "messengers", READS_FILE), deps.log);

	/** The peer's newest live line. An answer it says it refused is no line of the chat from then on. */
	function of(peer: SelfChatPeer, recs: Rec[] | undefined) {
		const found = recs && newestOf(recs, peer, decodeLive);
		if (found && found.id > (lives.get(peer.keyword)?.id ?? 0)) {
			lives.set(peer.keyword, found);
			reads.refuse(peer.keyword, peer.reply_prefix, found.value.done.filter(d => d.error).map(d => d.re));
		}
		return lives.get(peer.keyword);
	}

	/** What the peer answered to the owner's requests (hub/relay-reply.ts): the last ones, and its monitors as they stand after them. */
	function said(peer: SelfChatPeer, recs: Rec[] | undefined) {
		const had = answers.get(peer.keyword), got = recs ? allOf(recs, peer, decodeReply) : [];
		if ((got.at(-1)?.id ?? 0) <= (had?.id ?? 0)) return had;
		// The room is read whole each time; a list is taken again from its first line, so one whose lines came in two reads is not lost.
		const { replies, monitors } = takeReplies(got.map(g => g.value), had?.monitors);
		answers.set(peer.keyword, { id: got.at(-1)!.id, replies: replies.slice(-8), ...(monitors ? { monitors } : {}) });
		return answers.get(peer.keyword);
	}

	return {
		of,
		said,
		notices(peer: SelfChatPeer, recs: Rec[] | undefined): RelayNotices | undefined {
			const found = recs && newestOf(recs, peer, decodeNotices);
			if (found && found.id > (notices.get(peer.keyword)?.id ?? 0)) notices.set(peer.keyword, found);
			return notices.get(peer.keyword)?.value;
		},
		refused: (peer: SelfChatPeer) => reads.refused(peer.keyword),
		convs: (peer: SelfChatPeer, recs: Rec[] | undefined, member: number): RelayConv[] => reads.take(peer.keyword, peer.reply_prefix, recs ? convsOf(recs, member, peer, reads.refused(peer.keyword)) : new Map<string, Line[]>()),
		read: ([keyword, chat]: [keyword: string, chat?: string], id: number): void => reads.read(keyword, chat ?? "main", id),

		/** The lines of the conversation `key` with what its computer said was in it. */
		withHistory(key: string, chat: string, peer: SelfChatPeer, recs: Rec[], here: Line[]): Line[] {
			const found = newestOf(recs, peer, text => {
				const s = splitChatTag(text);
				return s.tag === chat ? decodeHistory(s.text) : undefined;
			});
			if (found && found.id > (histories.get(key)?.id ?? 0)) {
				if (!histories.has(key) && histories.size >= HISTORIES_KEEP) histories.delete(histories.keys().next().value!);
				histories.set(key, found);
			}
			return withHistory(here, histories.get(key)?.value);
		},

		/** Posts `<keyword> #dotz-act.v1 <json>`, for a question that computer said is open or a turn it said runs. Only to a computer whose snapshot says it
		 *  takes them: an older one would take the line as chat for its agent. */
		async act(c: SelfChatConfig, peer: SelfChatPeer, recs: Rec[], snap: Snapshot | undefined, act: Act): Promise<{ sent: true; id: string }> {
			const t = msg().relay;
			if (snap?.live !== true) throw new RelayError(t.act_old, 409);
			const live = of(peer, recs)?.value, card = act.action === "answer" ? live?.cards.find(x => x.id === act.card) : undefined;
			if (act.action === "answer" && !card) throw new RelayError(t.act_closed, 409);
			if (card?.here) throw new RelayError(t.act_here, 409);
			const now = deps.now();
			for (const [k, v] of taps) if (now - v.at >= TAP_WAIT_MS) taps.delete(k);
			const slot = `${peer.keyword} ${slotOf(act)}`, last = taps.get(slot);
			if (last && now - last.at < TAP_WAIT_MS && !live?.done.some(d => d.re === last.id) && !said(peer, recs)?.replies.some(r => r.re === last.id)) throw new RelayError(t.act_busy, 409);
			const id = randomBytes(4).toString("hex");
			taps.set(slot, { id, at: now });
			try {
				await deps.post(c, `${peer.keyword} ${actText(id, act.action === "stop" || act.action === "command" || (act.action === "monitor" && act.op !== "list") ? { ...act, seen: Math.max(snap.at, live?.at ?? 0) } : act)}`);
			} catch (e) {
				taps.delete(slot);
				throw e;
			}
			deps.log(`jandi peer ${peer.keyword}: sent the owner's ${act.action}`);
			return { sent: true, id };
		},

		/** Posts `<keyword> #<chat> #dotz-chat.v1 {"op":"get"}`, once in HISTORY_AGAIN_MS per conversation. */
		async ask(c: SelfChatConfig, peer: SelfChatPeer, key: string, chat: string, snap: Snapshot | undefined): Promise<{ sent: boolean }> {
			const t = deps.now();
			for (const [k, at] of askedHistory) if (t - at >= HISTORY_AGAIN_MS) askedHistory.delete(k);
			if (snap?.live !== true || t - (askedHistory.get(key) ?? -Infinity) < HISTORY_AGAIN_MS) return { sent: false };
			askedHistory.set(key, t);
			try {
				await deps.post(c, `${peer.keyword} ${historyAskText(chat)}`);
			} catch (e) {
				askedHistory.delete(key);
				throw e;
			}
			return { sent: true };
		},
	};
}
