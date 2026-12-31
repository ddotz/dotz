import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scrub } from "./activity.ts";
import { writeAtomic } from "./config.ts";
import { msg } from "./i18n.ts";
import type { Upload } from "./files.ts";
import { createPeerLive } from "./jandi-peer-live.ts";
import { detailOf, isOnline, type Kept, type KeptDetail, type KeptSettings, type Line, linesOf, listOf, type Rec, settingsOf, snapshotOf } from "./jandi-peer-lines.ts";
import { checkStatusRoomOf, SelfChatError, type SelfChat, type SelfChatConfig, type SelfChatPeer } from "./jandi-selfchat.ts";
import { type AdapterPush, RelayError, type RelayProject, type RelayRow, type RelaySettings, type RelayStatus } from "./messenger.ts";
import { noticeClass } from "./notice-class.ts";
import { type FullList, watchText, withList } from "./relay-list.ts";
import { type Act, withDelta } from "./relay-live.ts";
import { type ProjectAsk, projectAskText } from "./relay-project.ts";
import { type SettingsAsk, settingsAskText } from "./relay-settings.ts";
import { type Snapshot, splitChatTag, withChatTag } from "./relay-snapshot.ts";
import { parseTone, TONE_EMOJI } from "./tone.ts";

// Computers reached only through the owner's JANDI "나와의 대화" (config `self_chat.peers`): this is the JANDI adapter's `relay` (hub/messenger-jandi.ts), served to the
// web app's chat view by hub/relay-route.ts. They have no URL of their own: this gateway reads the one configured room with the owner's session (hub/jandi-selfchat.ts),
// keeps the owner's `<keyword> …` lines and the `<reply_prefix> …` replies of that computer, and posts `<keyword> <text>` as the owner (a file: the file with
// `<keyword> <label>` as its caption, which that computer's poll takes as a command with the file, hub/jandi-selfchat.ts). Online = a reply was seen in the
// last 24 hours (among the room's last 100 messages). A reply that is a status snapshot (hub/relay-snapshot.ts) is not a chat line: the newest one of each peer is kept
// in `<data dir>/messengers/jandi-peer-status.json` (so it outlives the room's last 100 messages and a restart) and served at GET /api/relay/jandi/<key>/status. JANDI's web client API is not documented: a JANDI change shows as an error here, never as an empty list.

type Client = Pick<SelfChat, "get" | "post" | "checkRoom" | "sendFile">;
export type PeerChatDeps = { config: () => SelfChatConfig | undefined; client: () => Client | undefined; now?: () => number; log?: (msg: string) => void; listWaitMs?: number; /** Where the last status snapshot of each peer is kept; without it they are only remembered while this runs. */ dataDir?: string };

const PAGE = 100;
const CACHE_MS = 2000;
/** How long the computer list waits on JANDI before it answers with the last known messages (the read goes on and fills them in). */
export const LIST_WAIT_MS = 1500;

/** A repeated request for the same project's detail within this long is not posted again (the sender would not answer it either). */
export const ASK_GAP_MS = 60_000;

/** A change with no answer for this long is given up on; until then another one waits, so no answer is mistaken for another change's. */
export const WRITE_WAIT_MS = 2 * 60_000;

/** That computer's own word for how long it counts as watched is longer (WATCH_MS): this renews it in time. A reader that lacks projects asks again sooner. */
export const WATCH_AGAIN_MS = 5 * 60_000;
/** The same for a computer that sends the live line, which counts as watched longer (hub/relay-snapshot-send.ts LOOK_MS). */
export const LOOK_AGAIN_MS = 10 * 60_000;
export const STATUS_FILE = "jandi-peer-status.json";

/** What the JANDI web client posts for a plain text message. */
export const messageBody = (text: string) => ({ text, richText: [{ type: "text_block", elements: [{ type: "text", body: text, style: {} }] }] });

const PUSH_BODY = 120;
/** The relay key of a peer's conversation: its keyword, and `@<chat>` for one of its projects' (the web target `relay:jandi:<key>`). */
const keyParts = (key: string): [keyword: string, chat?: string] => {
	const m = /^(.+)@([0-9a-f]{8})$/.exec(key);
	return m ? [m[1]!, m[2]!] : [key];
};
const relayKey = (peer: SelfChatPeer, chat?: string) => (chat ? `${peer.keyword}@${chat}` : peer.keyword);
/** The row's address in the web app: its chat view (`chat`: that project's). The key is a single path part. */
const chatAddr = (peer: SelfChatPeer, chat?: string) => `/#chat/relay:jandi:${encodeURIComponent(relayKey(peer, chat))}`;
/** A peer's new reply (hub/jandi-selfchat.ts peerReply) as a phone notification: titled with the peer's name, the reply's first 120 characters as the body,
 *  a tap opens the peer's chat view. Its status marker picks the class the gateway's own answers get (hub/push.ts classify): [ask] needs an answer,
 *  [done] is a result, [fail] a warning, an unmarked reply a message; [run] progress never notifies. One notification per reply (the tag carries the line id). */
const isoStamp = (at?: number | string): string => {
	if (typeof at === "number" && Number.isFinite(at) && at > 0) return new Date(at < 1e11 ? at * 1000 : at).toISOString();
	if (typeof at === "string" && at) {
		const ms = Date.parse(at);
		if (Number.isFinite(ms)) return new Date(ms).toISOString();
	}
	return new Date().toISOString();
};
export function peerReplyPush(peer: SelfChatPeer, text: string, id: number, at?: number | string): AdapterPush | undefined {
	const { tag: chat, text: said } = splitChatTag(text);
	const { tone, text: rest } = parseTone(said.trim());
	const cls = tone ? noticeClass({ kind: "result", tone }).cls : "conv";
	if (cls !== "ask" && cls !== "result" && cls !== "alert" && cls !== "conv") return undefined;
	const flat = scrub(rest).replace(/\s+/g, " ").trim() || (tone === "fail" ? TONE_EMOJI.fail : "");
	if (!flat) return undefined;
	const body = flat.length > PUSH_BODY ? `${flat.slice(0, PUSH_BODY - 1)}…` : flat;
	const key = relayKey(peer, chat);
	const tag = `relay:jandi:${key}:${id}`;
	const ts = isoStamp(at);
	const q = new URLSearchParams({ m: ts, i: tag });
	return { kind: cls, title: peer.name, body, url: `/?${q}${chatAddr(peer, chat).slice(1)}`, tag, ts, nid: tag };
}

/** The last snapshot of each peer, kept in one file. */
function createKeptStatus(dataDir: string | undefined, say: (m: string) => void) {
	let kept: Record<string, Kept> | undefined;
	const keptFile = dataDir ? join(dataDir, "messengers", STATUS_FILE) : undefined;
	const loadKept = (): Record<string, Kept> => {
		if (kept) return kept;
		kept = {};
		try {
			if (keptFile && existsSync(keptFile)) kept = JSON.parse(readFileSync(keptFile, "utf8")) as Record<string, Kept>;
		} catch (e) {
			say(`jandi peer status: could not read the saved snapshots (${e instanceof Error ? e.message : e})`);
		}
		return kept;
	};
	/** The peer's snapshot: the newest one in `recs` (saved when it is a new one), else the saved one. A saved one of another reply prefix is another computer's. */
	function statusOf(peer: SelfChatPeer, peers: readonly SelfChatPeer[], recs: Rec[] | undefined): Kept | undefined {
		const all = loadKept();
		const old = all[peer.keyword]?.reply_prefix === peer.reply_prefix ? all[peer.keyword] : undefined;
		const found = recs && snapshotOf(recs, peer);
		if (!found || found.id === old?.id) return old;
		for (const k of Object.keys(all)) if (!peers.some(p => p.keyword === k)) delete all[k];   // a peer removed from the config is forgotten
		all[peer.keyword] = found;
		try {
			if (keptFile) {
				mkdirSync(join(dataDir!, "messengers"), { recursive: true });
				writeAtomic(keptFile, `${JSON.stringify(all)}\n`, 0o600);
			}
		} catch (e) {
			say(`jandi peer ${peer.keyword}: could not save the snapshot (${e instanceof Error ? e.message : e})`);
		}
		return found;
	}
	return statusOf;
}

export function createPeerChats(deps: PeerChatDeps) {
	const now = deps.now ?? Date.now;
	const say = deps.log ?? (() => {});
	const statusOf = createKeptStatus(deps.dataDir, say);
	let cache: { key: string; at: number; records: Rec[] } | undefined;
	let checked = "";
	let statusChecked = 0;
	let listed: Rec[] | undefined;   // the last messages the computer list read, for when JANDI is slow
	let reading: Promise<Rec[]> | undefined;
	const details = new Map<string, KeptDetail>();   // the last answer per project key (`<keyword>@<chat>`)
	// When the owner last asked about it, and the line id of the answer known then: a newer answer ends the wait, whatever the two clocks say.
	const askedAt = new Map<string, { at: number; seen: number }>();
	const lists = new Map<string, FullList>();   // every project of a peer whose status line could not hold them, per keyword
	const watchedAt = new Map<string, number>();
	const settings = new Map<string, KeptSettings>();   // the last answer about its settings per peer keyword
	const askedSettings = new Map<string, { id: string; at: number; write: boolean }>();
	const live = createPeerLive({ now, log: say, post: (c, text) => postLine(c, text), ...(deps.dataDir ? { dataDir: deps.dataDir } : {}) });

	/** The peer's snapshot with every project it sent. */
	function snapshotNow(peer: SelfChatPeer, peers: readonly SelfChatPeer[], recs: Rec[] | undefined): Snapshot | undefined {
		const found = recs && listOf(recs, peer);
		if (found && found.at > (lists.get(peer.keyword)?.at ?? 0)) lists.set(peer.keyword, found);
		const s = statusOf(peer, peers, recs)?.snapshot;
		return s && withDelta(withList(s, lists.get(peer.keyword)), live.of(peer, recs)?.value);
	}

	const postLine = async (c: SelfChatConfig, text: string): Promise<void> => {
		await deps.client()!.post(`message-api/v3/teams/${c.team_id}/rooms/${c.room_id}/messages`, 3, messageBody(text));
		cache = undefined;
	};

	/** The newest answer about one project: the one among `recs`, else the kept one. */
	function answerOf(key: string, peer: SelfChatPeer, chat: string, recs: Rec[] | undefined): KeptDetail | undefined {
		const found = recs && detailOf(recs, peer, chat);
		if (found && found.id > (details.get(key)?.id ?? 0)) details.set(key, found);
		return details.get(key);
	}

	/** The newest answer about the peer's settings: the one among `recs`, else the kept one; and the last request when that is not its answer. */
	function settingsNow(peer: SelfChatPeer, recs: Rec[] | undefined) {
		const found = recs && settingsOf(recs, peer);
		if (found && found.id > (settings.get(peer.keyword)?.id ?? 0)) settings.set(peer.keyword, found);
		const k = settings.get(peer.keyword), asked = askedSettings.get(peer.keyword);
		return { k, out: asked && asked.id !== k?.settings.re ? asked : undefined };
	}

	/** The configured peers, only while the room is fully configured and polling is on. */
	const active = () => {
		const c = deps.config();
		return c?.enabled && c.team_id && c.room_id && c.member_id && c.bot_id && c.peers?.length ? { c, peers: c.peers } : undefined;
	};

	/** The room's latest messages; the room is checked to be the owner's own chat with the JANDI bot before the first read. */
	async function records(c: SelfChatConfig): Promise<Rec[]> {
		const client = deps.client();
		if (!client) throw new SelfChatError("잔디 나와의 대화가 꺼져 있어요");
		const key = `${c.team_id}/${c.room_id}/${c.status_room_id ?? ""}`;
		if (cache?.key === key && now() - cache.at < CACHE_MS) return cache.records;
		if (checked !== key) {
			await client.checkRoom();
			checked = key;
		}
		const j = (await client.get(`message-api/v2/teams/${c.team_id}/rooms/${c.room_id}/messages?count=${PAGE}`, 2)) as { records?: unknown };
		cache = { key, at: now(), records: [...((Array.isArray(j?.records) ? j.records : []) as Rec[]), ...(await statusRecords(client, c))] };
		return cache.records;
	}

	/** The status room's latest messages (none without one): the peers post their snapshots there, out of the owner's chat. A failure there leaves the chat readable. */
	async function statusRecords(client: Client, c: SelfChatConfig): Promise<Rec[]> {
		const room = c.status_room_id;
		if (!room) return [];
		try {
			if (statusChecked !== room) await checkStatusRoomOf(client.get, c, room);
			statusChecked = room;
			const j = (await client.get(`message-api/v2/teams/${c.team_id}/rooms/${room}/messages?count=${PAGE}`, 2)) as { records?: unknown };
			return (Array.isArray(j?.records) ? j.records : []) as Rec[];
		} catch (e) {
			say(`jandi peer status: ${e instanceof SelfChatError ? e.message : "the status room could not be read"}`);
			return [];
		}
	}

	/** The peer behind `key`, and the room's lines, or a RelayError (404: not configured; 502: JANDI could not be reached). */
	async function lookup(key: string) {
		const a = active();
		const [keyword, chat] = keyParts(key);
		const peer = a?.peers.find(p => p.keyword === keyword);
		if (!a || !peer) throw new RelayError(msg().relay.gone, 404);
		return { c: a.c, peer, chat };
	}
	const fail = (peer: SelfChatPeer, e: unknown): never => {
		if (e instanceof RelayError) throw e;
		const msg = e instanceof SelfChatError ? e.message : "잔디에 연결하지 못했어요";
		say(`jandi peer ${peer.keyword}: ${msg}`);
		throw new RelayError(msg);
	};

	return {
		/** One row per configured peer for the computer list; a JANDI failure leaves the row, offline. JANDI gets at most `listWaitMs`:
		 *  past that the rows use the last known messages (none yet: offline), so a slow JANDI never holds up the list. */
		async rows(): Promise<RelayRow[]> {
			const a = active();
			if (!a) return [];
			const fresh = (reading ??= records(a.c)
				.then(r => (listed = r))
				.finally(() => {
					reading = undefined;
				}));
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<Rec[] | undefined>(res => {
				timer = setTimeout(() => res(listed), deps.listWaitMs ?? LIST_WAIT_MS);
			});
			const recs = await Promise.race([fresh.catch(() => undefined), late]);
			clearTimeout(timer);
			return a.peers.map(p => {
				const at = statusOf(p, a.peers, recs)?.received_at;
				return { name: p.name, url: chatAddr(p), self: false, online: !!recs && isOnline(linesOf(recs, a.c.member_id, p, null), now()), via: "jandi" as const, key: p.keyword, ...(at ? { status_at: at } : {}) };
			});
		},

		/** One peer's conversation, oldest first. */
		async lines(key: string): Promise<Line[]> {
			const { c, peer, chat } = await lookup(key);
			try {
				const recs = await records(c);
				const sessions = chat ? undefined : new Set(statusOf(peer, c.peers!, recs)?.snapshot.sessions.flatMap(s => (s.chat ? [s.chat] : [])));
				live.of(peer, recs);   // which answers were refused
				const here = linesOf(recs, c.member_id, peer, chat, sessions, live.refused(peer));
				return chat ? live.withHistory(key, chat, peer, recs, here) : here;
			} catch (e) {
				return fail(peer, e);
			}
		},

		/** The peer's last status snapshot (null before the first): the newest one among the room's messages, else the saved one. JANDI out of reach is
		 *  an error only when nothing is saved. */
		async status(key: string): Promise<RelayStatus> {
			const { c, peer } = await lookup(key);
			let recs: Rec[] | undefined;
			try {
				recs = await records(c);
			} catch (e) {
				if (!statusOf(peer, c.peers!, undefined)) return fail(peer, e);
			}
			const k = statusOf(peer, c.peers!, recs);
			const l = live.of(peer, recs), convs = live.convs(peer, recs, c.member_id), notices = live.notices(peer, recs), said = live.said(peer, recs);
			return { ...(k ? { snapshot: snapshotNow(peer, c.peers!, recs)!, ...(k.received_at ? { received_at: k.received_at } : {}) } : { snapshot: null }), ...(l ? { live: l.value, live_at: l.received_at } : {}), ...(notices ? { notices } : {}), ...(said?.monitors ? { monitors: said.monitors } : {}), ...(said?.replies.length ? { replies: said.replies.map(({ monitors: _m, ...r }) => r) } : {}), convs };
		},

		read: (key: string, id: number): void => live.read(keyParts(key), id),
		/** One tap of the owner for that computer (hub/jandi-peer-live.ts act). */
		async act(key: string, act: Act): Promise<{ sent: true; id: string }> {
			const { c, peer, chat } = await lookup(key);
			if (chat) throw new RelayError(msg().relay.gone, 404);
			try {
				const recs = await records(c);
				return await live.act(c, peer, recs, statusOf(peer, c.peers!, recs)?.snapshot, act);
			} catch (e) {
				return fail(peer, e);
			}
		},

		/** Asks for what was said in one conversation (hub/jandi-peer-live.ts ask). */
		async history(key: string): Promise<{ sent: boolean }> {
			const { c, peer, chat } = await lookup(key);
			try {
				return chat ? await live.ask(c, peer, key, chat, statusOf(peer, c.peers!, await records(c))?.snapshot) : { sent: false };
			} catch (e) {
				return fail(peer, e);
			}
		},

		/** Posts `<keyword> #dotz-list.v1 {"op":"watch"}` as the owner, once in WATCH_AGAIN_MS (ASK_GAP_MS while projects are missing), to a computer whose
		 *  snapshot says it understands it. */
		async watch(key: string): Promise<{ sent: boolean }> {
			const { c, peer } = await lookup(key);
			const since = now() - (watchedAt.get(peer.keyword) ?? -Infinity);
			if (since < ASK_GAP_MS) return { sent: false };
			try {
				const recs = await records(c), snap = snapshotNow(peer, c.peers!, recs), bare = snap?.live === true && !live.notices(peer, recs);
				const list = !!snap?.more || (!!snap?.cut && !lists.has(peer.keyword));
				if (!snap?.list || (since < (snap.live ? LOOK_AGAIN_MS : WATCH_AGAIN_MS) && !list && !bare)) return { sent: false };
				watchedAt.set(peer.keyword, now());
				await postLine(c, `${peer.keyword} ${watchText({ list, ...(snap.live ? { live: true } : {}), ...(bare ? { notices: true } : {}) })}`);
				return { sent: true };
			} catch (e) {
				return fail(peer, e);
			}
		},

		/** Posts `<keyword> <text>` (`<keyword> #<chat> <text>` to one of its projects) to the room as the owner, then each file captioned the same way
		 *  with its label (the `이미지1` the text names it by) or its name. In that order, so that computer joins them into one turn. */
		async send(key: string, text: string, files: Upload[] = []): Promise<void> {
			const { c, peer, chat } = await lookup(key);
			const caption = (s: string) => messageBody(`${peer.keyword} ${withChatTag(chat, s)}`);
			try {
				await records(c);
				const client = deps.client()!;
				if (text) await client.post(`message-api/v3/teams/${c.team_id}/rooms/${c.room_id}/messages`, 3, caption(text));
				for (const f of files) await client.sendFile(f.path, f.name, f.size, caption(f.label || f.name));
				cache = undefined;
				say(`jandi peer ${peer.keyword}: sent ${text ? 1 : 0} message(s) and ${files.length} file(s)`);
			} catch (e) {
				fail(peer, e);
			}
		},

		/** One project's last answer (kept while this runs, so it outlives the room's last 100 messages), when it was last asked, and whether that
		 *  computer's snapshot says it answers at all. JANDI out of reach is an error only when no answer is kept. */
		async project(key: string): Promise<RelayProject> {
			const { c, peer, chat } = await lookup(key);
			if (!chat) throw new RelayError(msg().relay.gone, 404);
			let recs: Rec[] | undefined;
			try {
				recs = await records(c);
			} catch (e) {
				if (!details.has(key)) return fail(peer, e);
			}
			const k = answerOf(key, peer, chat, recs), asked = askedAt.get(key);
			return { detail: k?.detail ?? null, ...(k?.received_at ? { received_at: k.received_at } : {}), ...(asked ? { asked_at: asked.at } : {}), ...(asked && (k?.id ?? 0) <= asked.seen ? { waiting: true as const } : {}), supported: statusOf(peer, c.peers!, recs)?.snapshot.detail === true };
		},

		/** Posts `<keyword> #<chat> #dotz-project.v1 <json>` as the owner: a get at most once a minute per project, a write every time; a new project goes
		 *  to the computer's own key, with no tag. Only to a computer whose snapshot says it answers (and, for a new, hidden or deleted project, that it makes
		 *  and removes them) and lists that project: an older one would take the line as chat for its agent. */
		async ask(key: string, ask: ProjectAsk): Promise<{ sent: boolean }> {
			const { c, peer, chat } = await lookup(key);
			if (!chat !== (ask.op === "create")) throw new RelayError(msg().relay.gone, 404);
			const t = now();
			if (ask.op === "get" && t - (askedAt.get(key)?.at ?? -Infinity) < ASK_GAP_MS) return { sent: false };
			let recs: Rec[];
			try {
				recs = await records(c);
			} catch (e) {
				return fail(peer, e);
			}
			const snap = snapshotNow(peer, c.peers!, recs);
			const manages = ask.op === "create" || ask.op === "delete" || (ask.op === "set" && ask.field === "hidden");
			if (snap?.detail !== true || (manages && snap.manage !== true)) throw new RelayError(msg().relay.project_old, 409);
			if (chat && !snap.projects.some(p => p.tag === chat || p.chat === chat)) throw new RelayError(msg().relay.project_unlisted, 409);
			const seen = chat ? (answerOf(key, peer, chat, recs)?.id ?? 0) : 0;
			try {
				await deps.client()!.post(`message-api/v3/teams/${c.team_id}/rooms/${c.room_id}/messages`, 3, messageBody(`${peer.keyword} ${projectAskText(chat, ask)}`));
				cache = undefined;
				askedAt.set(key, { at: t, seen });
				say(`jandi peer ${peer.keyword}: asked about one project (${ask.op})`);
				return { sent: true };
			} catch (e) {
				return fail(peer, e);
			}
		},

		/** The peer's settings as it last answered them. JANDI out of reach is an error only when no answer is kept. */
		async settings(key: string): Promise<RelaySettings> {
			const { c, peer, chat } = await lookup(key);
			if (chat) throw new RelayError(msg().relay.gone, 404);
			let recs: Rec[] | undefined;
			try {
				recs = await records(c);
			} catch (e) {
				if (!settings.has(key)) return fail(peer, e);
			}
			const { k, out } = settingsNow(peer, recs), snap = statusOf(peer, c.peers!, recs)?.snapshot;
			return { settings: k?.settings ?? null, ...(k?.received_at ? { received_at: k.received_at } : {}), ...(out ? { asked_at: out.at, waiting: true as const } : {}), supported: snap?.settings === true, known: !!snap };
		},

		/** Posts `<keyword> #dotz-settings.v1 <json>` as the owner: a get at most once a minute, a change every time but one at a time. Only to a computer
		 *  whose snapshot says it answers: an older one would take the line as chat for its agent. */
		async askSettings(key: string, ask: SettingsAsk): Promise<{ sent: boolean; id?: string }> {
			const { c, peer, chat } = await lookup(key);
			if (chat) throw new RelayError(msg().relay.gone, 404);
			const t = now(), write = ask.op === "set", last = askedSettings.get(key);
			if (!write && t - (last?.at ?? -Infinity) < ASK_GAP_MS) return { sent: false };
			let recs: Rec[];
			try {
				recs = await records(c);
			} catch (e) {
				return fail(peer, e);
			}
			if (statusOf(peer, c.peers!, recs)?.snapshot.settings !== true) throw new RelayError(msg().relay.settings_old, 409);
			const { out } = settingsNow(peer, recs);
			if (out?.write && t - out.at < WRITE_WAIT_MS) {
				if (!write) return { sent: false };
				throw new RelayError(msg().relay.settings_busy, 409);
			}
			const id = randomBytes(4).toString("hex");
			askedSettings.set(key, { id, at: t, write });
			try {
				await deps.client()!.post(`message-api/v3/teams/${c.team_id}/rooms/${c.room_id}/messages`, 3, messageBody(`${peer.keyword} ${settingsAskText(id, ask)}`));
				cache = undefined;
				say(`jandi peer ${peer.keyword}: asked about its settings (${write ? `set ${ask.key}` : "get"})`);
				return { sent: true, id };
			} catch (e) {
				if (last) askedSettings.set(key, last);
				else askedSettings.delete(key);
				return fail(peer, e);
			}
		},
	};
}
