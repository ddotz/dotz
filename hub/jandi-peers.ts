import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scrub } from "./activity.ts";
import { writeAtomic } from "./config.ts";
import { msg } from "./i18n.ts";
import type { Upload } from "./files.ts";
import { bareKeyword, checkStatusRoomOf, commandOf, filesOf, type Message_, SelfChatError, startsWord, type SelfChat, type SelfChatConfig, type SelfChatPeer } from "./jandi-selfchat.ts";
import { type AdapterPush, RelayError, type RelayLine, type RelayProject, type RelayRow, type RelaySettings, type RelayStatus } from "./messenger.ts";
import { noticeClass } from "./notice-class.ts";
import { decodeDetail, isRelayAsk, isRelayData, type ProjectAsk, type ProjectDetail, projectAskText } from "./relay-project.ts";
import { decodeListPart, type FullList, type ListPart, watchText, wholeList, withList } from "./relay-list.ts";
import { decodeSettings, type SettingsAnswer, type SettingsAsk, settingsAskText } from "./relay-settings.ts";
import { decodeSnapshot, isSnapshotText, type Snapshot, splitChatTag, withChatTag } from "./relay-snapshot.ts";
import { parseTone, TONE_EMOJI } from "./tone.ts";

// Computers reached only through the owner's JANDI "나와의 대화" (config `self_chat.peers`): this is the JANDI adapter's `relay` (hub/messenger-jandi.ts), served to the
// web app's chat view by hub/relay-route.ts. They have no URL of their own: this gateway reads the one configured room with the owner's session (hub/jandi-selfchat.ts),
// keeps the owner's `<keyword> …` lines and the `<reply_prefix> …` replies of that computer, and posts `<keyword> <text>` as the owner (a file: the file with
// `<keyword> <label>` as its caption, which that computer's poll takes as a command with the file, hub/jandi-selfchat.ts). Online = a reply was seen in the
// last 24 hours (among the room's last 100 messages). A reply that is a status snapshot (hub/relay-snapshot.ts) is not a chat line: the newest one of each peer is kept
// in `<data dir>/messengers/jandi-peer-status.json` (so it outlives the room's last 100 messages and a restart) and served at GET /api/relay/jandi/<key>/status. JANDI's web client API is not documented: a JANDI change shows as an error here, never as an empty list.

export type Line = RelayLine;
type Rec = { id: number; time?: unknown; createdAt?: unknown; fromEntity: number; message?: Message_ };
type Client = Pick<SelfChat, "get" | "post" | "checkRoom" | "sendFile">;
export type PeerChatDeps = { config: () => SelfChatConfig | undefined; client: () => Client | undefined; now?: () => number; log?: (msg: string) => void; listWaitMs?: number; /** Where the last status snapshot of each peer is kept; without it they are only remembered while this runs. */ dataDir?: string };

const PAGE = 100;
const CACHE_MS = 2000;
export const ONLINE_MS = 24 * 3600_000;
/** How long the computer list waits on JANDI before it answers with the last known messages (the read goes on and fills them in). */
export const LIST_WAIT_MS = 1500;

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
 *  of one of its projects (the lines behind `#<chat>`, hub/relay-snapshot.ts chatTag), undefined for its main one (the untagged lines), null for every line. */
export function linesOf(records: Rec[], member: number, peer: SelfChatPeer, chat: string | undefined | null = undefined, sessions: ReadonlySet<string> = new Set()): Line[] {
	const out: Line[] = [];
	const ours = (text: string): string | undefined => {
		const s = splitChatTag(text);
		return chat === null || s.tag === chat || (chat === undefined && (!s.tag || sessions.has(s.tag))) ? s.text : undefined;
	};
	for (const r of [...records].sort((a, b) => a.id - b.id)) {
		const body = bodyOf(r);
		// The owner's file goes with its caption: `<keyword> <label>`, or the keyword alone.
		const names = r.fromEntity === member ? fileNames(r) : [];
		const mine = r.fromEntity === member ? (commandOf(body, peer.keyword) ?? (names.length && bareKeyword(body, peer.keyword) ? "" : undefined)) : undefined;
		if (mine !== undefined) {
			const said = isRelayAsk(mine) ? undefined : ours(mine);   // a request about a project or the settings (hub/relay-project.ts, hub/relay-settings.ts) is not a line
			const text = [said, ...names].filter(Boolean).join(" ");
			if (said !== undefined && text) out.push({ id: r.id, at: stamp(r), me: true, text });
		} else if (startsWord(body, peer.reply_prefix)) {
			const text = body.slice(peer.reply_prefix.length).trim();
			const said = text && !isRelayData(text) ? ours(text) : undefined;
			if (said) out.push({ id: r.id, at: stamp(r), me: false, text: said });
		}
	}
	return out;
}

type KeptDetail = { id: number; received_at: number; detail: ProjectDetail };
/** The newest answer of one peer about its project with tag `chat` (hub/relay-project.ts) among the room's messages, or undefined. */
export function detailOf(records: Rec[], peer: SelfChatPeer, chat: string): KeptDetail | undefined {
	let best: KeptDetail | undefined;
	for (const r of records) {
		const body = bodyOf(r);
		if (!startsWord(body, peer.reply_prefix) || (best && r.id < best.id)) continue;
		const { tag, text } = splitChatTag(body.slice(peer.reply_prefix.length).trim());
		const detail = tag === chat ? decodeDetail(text) : undefined;
		if (detail) best = { id: r.id, received_at: stamp(r), detail };
	}
	return best;
}
/** A repeated request for the same project's detail within this long is not posted again (the sender would not answer it either). */
export const ASK_GAP_MS = 60_000;

type KeptSettings = { id: number; received_at: number; settings: SettingsAnswer };
/** The newest answer of one peer about its settings (hub/relay-settings.ts) among the room's messages, or undefined. */
export function settingsOf(records: Rec[], peer: SelfChatPeer): KeptSettings | undefined {
	let best: KeptSettings | undefined;
	for (const r of records) {
		const body = bodyOf(r);
		if (!startsWord(body, peer.reply_prefix) || (best && r.id < best.id)) continue;
		const settings = decodeSettings(body.slice(peer.reply_prefix.length));
		if (settings) best = { id: r.id, received_at: stamp(r), settings };
	}
	return best;
}
/** A change with no answer for this long is given up on; until then another one waits, so no answer is mistaken for another change's. */
export const WRITE_WAIT_MS = 2 * 60_000;

/** That computer's own word for how long it counts as watched is longer (WATCH_MS): this renews it in time. A reader that lacks projects asks again sooner. */
export const WATCH_AGAIN_MS = 5 * 60_000;
/** The newest complete list of one peer's projects among the room's messages, or undefined. */
const listOf = (records: Rec[], peer: SelfChatPeer): FullList | undefined =>
	wholeList(records.flatMap((r): ListPart[] => {
		const body = bodyOf(r), part = startsWord(body, peer.reply_prefix) ? decodeListPart(body.slice(peer.reply_prefix.length)) : undefined;
		return part ? [part] : [];
	}));

type Kept = { id: number; reply_prefix: string; received_at: number; snapshot: Snapshot };
export const STATUS_FILE = "jandi-peer-status.json";

/** The newest snapshot line of one peer among the room's messages (a line that does not parse is passed over), or undefined. */
export function snapshotOf(records: Rec[], peer: SelfChatPeer): Kept | undefined {
	let best: Kept | undefined;
	for (const r of records) {
		const body = bodyOf(r);
		if (!startsWord(body, peer.reply_prefix) || (best && r.id < best.id)) continue;
		const text = body.slice(peer.reply_prefix.length).trim();
		const snapshot = isSnapshotText(text) ? decodeSnapshot(text) : undefined;
		if (snapshot) best = { id: r.id, reply_prefix: peer.reply_prefix, received_at: stamp(r), snapshot };
	}
	return best;
}

/** Online: a reply of the peer is dated within the last 24 hours. */
export const isOnline = (lines: Line[], now: number): boolean => lines.some(l => !l.me && l.at > 0 && now - l.at <= ONLINE_MS);

/** What the JANDI web client posts for a plain text message. */
export const messageBody = (text: string) => ({ text, richText: [{ type: "text_block", elements: [{ type: "text", body: text, style: {} }] }] });

const PUSH_BODY = 120;
/** The relay key of a peer's conversation: its keyword, and `@<chat>` for one of its projects' (the web target `relay:jandi:<key>`). */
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

export function createPeerChats(deps: PeerChatDeps) {
	const now = deps.now ?? Date.now;
	const say = deps.log ?? (() => {});
	let cache: { key: string; at: number; records: Rec[] } | undefined;
	let checked = "";
	let statusChecked = 0;
	let listed: Rec[] | undefined;   // the last messages the computer list read, for when JANDI is slow
	let reading: Promise<Rec[]> | undefined;
	let kept: Record<string, Kept> | undefined;   // the last snapshot per peer keyword, as saved
	const details = new Map<string, KeptDetail>();   // the last answer per project key (`<keyword>@<chat>`)
	// When the owner last asked about it, and the line id of the answer known then: a newer answer ends the wait, whatever the two clocks say.
	const askedAt = new Map<string, { at: number; seen: number }>();
	const lists = new Map<string, FullList>();   // every project of a peer whose status line could not hold them, per keyword
	const watchedAt = new Map<string, number>();
	const settings = new Map<string, KeptSettings>();   // the last answer about its settings per peer keyword
	const askedSettings = new Map<string, { id: string; at: number; write: boolean }>();

	const keptFile = deps.dataDir ? join(deps.dataDir, "messengers", STATUS_FILE) : undefined;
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
				mkdirSync(join(deps.dataDir!, "messengers"), { recursive: true });
				writeAtomic(keptFile, `${JSON.stringify(all)}\n`, 0o600);
			}
		} catch (e) {
			say(`jandi peer ${peer.keyword}: could not save the snapshot (${e instanceof Error ? e.message : e})`);
		}
		return found;
	}

	/** The peer's snapshot with every project it sent. */
	function snapshotNow(peer: SelfChatPeer, peers: readonly SelfChatPeer[], recs: Rec[] | undefined): Snapshot | undefined {
		const found = recs && listOf(recs, peer);
		if (found && found.at > (lists.get(peer.keyword)?.at ?? 0)) lists.set(peer.keyword, found);
		const s = statusOf(peer, peers, recs)?.snapshot;
		return s && withList(s, lists.get(peer.keyword));
	}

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
		const [, keyword, chat] = /^(.+)@([0-9a-f]{8})$/.exec(key) ?? [key, key];   // `<keyword>@<chat>`: one of its projects' conversations (relayKey)
		const peer = a?.peers.find(p => p.keyword === keyword);
		if (!a || !peer) throw new RelayError(msg().relay.gone, 404);
		return { c: a.c, peer, chat };
	}
	const fail = (peer: SelfChatPeer, e: unknown): never => {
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
				return linesOf(recs, c.member_id, peer, chat, sessions);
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
			return k ? { snapshot: snapshotNow(peer, c.peers!, recs)!, ...(k.received_at ? { received_at: k.received_at } : {}) } : { snapshot: null };
		},

		/** Posts `<keyword> #dotz-list.v1 {"op":"watch"}` as the owner, once in WATCH_AGAIN_MS (ASK_GAP_MS while projects are missing), to a computer whose
		 *  snapshot says it understands it. */
		async watch(key: string): Promise<{ sent: boolean }> {
			const { c, peer } = await lookup(key);
			const since = now() - (watchedAt.get(peer.keyword) ?? -Infinity);
			if (since < ASK_GAP_MS) return { sent: false };
			try {
				const snap = snapshotNow(peer, c.peers!, await records(c));
				const list = !!snap?.more || (!!snap?.cut && !lists.has(peer.keyword));
				if (!snap?.list || (since < WATCH_AGAIN_MS && !list)) return { sent: false };
				watchedAt.set(peer.keyword, now());
				await deps.client()!.post(`message-api/v3/teams/${c.team_id}/rooms/${c.room_id}/messages`, 3, messageBody(`${peer.keyword} ${watchText({ list })}`));
				cache = undefined;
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
