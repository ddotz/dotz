// Web side of the per-room KakaoTalk integration (contract: docs/kakao-rooms-api.md). Only rooms the owner chose (config watch_chats)
// are readable, sendable and shown. Everything is injected (database, runner, clock, paths, broadcast) so tests run without the app.
// Events carry ids only: never a body or a room name. Sends go only through send.ts (Accessibility UI automation).
import type { useReplies } from "../reply-actions.ts";
import type { LearnInput, LessonOfEdit } from "../reply-types.ts";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { createLinkPreview, type Resolver } from "../linkpreview.ts";
import { featureEnabled } from "../app-feature-flags.ts";
import type { Lease } from "./contract.ts";
import { writePrivate } from "./creds.ts";
import { hasWords, type KakaoDb, lastLines, memberLabels, messageById, ownerNames, peopleNames, readText, roomShown, messages, roomHead, rooms, sentAtMs, unreadCount, watermarks } from "./db.ts";
import { chatLines, type DraftModel, draftParts, sinceOwnLast, type StyleHint, type VoiceSource } from "./draft.ts";
import { makeDraft, voiceSourceFor } from "./make-draft.ts";
import { buildPersonPrompt, personStats, type PersonStats } from "./person.ts";
import { fetchMedia, mediaTarget, replySource, serveLocalFile } from "./media.ts";
import { type AxStep, type Focus, sameText } from "./room.ts";
import { claimHolder } from "../draft-claim.ts";
import { mapLimit } from "../map-limit.ts";
import { answerChatDrafts, confirmSent, createDraft, type Draft, draftClaimFile, dropDraft, hasManualOwnReply, KAKAO_CODE, listDrafts, newer, type OwnMsg, readDrafts, type SendMs } from "./send.ts";
import { reasonOf } from "../reply-reasons.ts";
import type { KakaoConfig, KakaoPaths, Room, Runner } from "./types.ts";
import { chatView, clip, owedRooms, pendingRow, watchLists, withSummary } from "./web-shape.ts";
import { json } from "../routes-util.ts";
import { stateIntact } from "../statefile.ts";

export type WebDeps = {
	paths: KakaoPaths;
	runner: Runner;
	now: () => number;
	openDb: (config: KakaoConfig) => Promise<KakaoDb>;
	broadcast: (event: Record<string, unknown>) => void;
	// The watched list changed (live.ts re-reads the config).
	onWatchChange?: () => void;
	// This machine's name, stamped on every message and send record (default: the host name).
	collector?: string;
	// Whether this machine may send into a chat right now (contract.ts dispatchSend). Default: always.
	lease?: Lease;
	// The one cheap model call behind POST /api/kakao/chat/<id>/draft. Without it the route answers 503.
	draftModel?: DraftModel;
	// Stronger analytical model used for background room voice/identity learning (falls back to draftModel when omitted).
	voiceModel?: DraftModel;
	judgeModel?: DraftModel;
	// The live reply flow (hub/reply-wire.ts): a typed message becomes the owner's own draft and is sent through it; absent (before the wiring, or a surface built alone in a test) = a typed send is refused 503.
	replies?: typeof useReplies;
	// The reply-drafts tone profile of a room (optional extra for the prompt).
	draftStyle?: (chatId: string) => StyleHint | undefined;
	log?: (line: string) => void;
	// Learns (first draft) or refreshes (every 200 own lines) the owner's voice profile of the room and the global one, before the prompt is built.
	// It gets the room's messages (read once to write the profile) and counts of the owner's own lines.
	learnVoice?: (src: VoiceSource) => Promise<void>;
	// A revise of a draft ("더 짧게") was stored: what it teaches beyond this draft (the model's lesson) goes into the room's tone profile.
	learn?: (input: LearnInput) => void;
	lessonOfEdit?: LessonOfEdit;
	// The fetch behind GET /api/kakao/media/... and GET /api/link-preview (default: the global fetch).
	fetch?: typeof fetch;
	// How link previews resolve host names (default: dns.lookup); tests pass their own.
	previewResolve?: Resolver;
	previewAllowHosts?: string[];
};

// retried: the id of the send that 다시 보내기 started for this failed one (this record is kept for its attempts, no longer listed).
export type SendRecord = { id: string; chatId: string; text: string; state: "sending" | "sent" | "failed"; reason?: string; at: number; draft?: string; collector?: string; ms?: SendMs; ax?: AxStep[]; focus?: Focus; retried?: string };
/** A room's open question in asks.json: a reply ask has `choices`; a compose ask (`kind`, with the owner's `intent`) has none. */
export type StoredAsk = { question: string; choices: string[]; basisLogId: string; created: number; kind?: "author" | "task"; intent?: string };

const ROOMS_TTL_MS = 30_000;
const CHAT_PAGE = 50;
// How far back 미답장 looks for a message addressed to the owner (a busy group or open room has chatter after it).
const HINT_MAX = 32;
// A room with no name and no message of anyone else to name it by: what kind of room it is, with its size.
const fallbackName = (r: Room): string => (r.kind === "direct" ? "1:1 대화방" : r.kind === "open" ? "오픈채팅방" : `단체 대화방${r.members ? ` ${r.members}명` : ""}`);
const MAX_TEXT = 1000;
const SEND_WINDOW_MS = 24 * 3600 * 1000;
const OFF = { error: "카톡 연동이 꺼져 있어요" };
const LOST = "게이트웨이가 다시 시작돼서 결과를 확인하지 못했어요";
const INTENT_MAX = 300;
// A model error that is the subscription limit (or its 429), shown to the owner as is.
const LIMIT_ERROR = /구독 한도|구독 계정|limit|quota|429|rate/i;
const READS_MAX = 500;
// A cached room head is trusted this long even when the database files look unchanged.
const HEAD_TTL_MS = 10_000;
const PERSON_TTL_MS = 60_000;
const PERSON_READ = 200;

const fileSig = (files: string[]) =>
	files
		.map(f => {
			try {
				const s = statSync(f);
				return `${s.size}:${s.mtimeMs}`;
			} catch {
				return "-";
			}
		})
		.join(",");

export function readConfig(paths: KakaoPaths): KakaoConfig | undefined {
	try {
		return JSON.parse(readFileSync(paths.config, "utf8"));
	} catch {
		return undefined;
	}
}

function writeConfig(paths: KakaoPaths, config: KakaoConfig): void {
	mkdirSync(dirname(paths.config), { recursive: true });
	const tmp = `${paths.config}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(config, null, 1)}\n`);
	renameSync(tmp, paths.config);
}

const readJsonFile = <T>(file: string, fallback: T): T => {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return fallback;
	}
};


const digits = (v: unknown): v is string => typeof v === "string" && /^\d+$/.test(v);
const ownerOnlyRes = () => json({ ok: false, code: "owner_only", error: reasonOf("owner_only").text }, 403);
const alreadySendingRes = () => json({ ok: false, code: "already_sending", error: reasonOf("already_sending").text }, 409);

function stopKakaoSends(paths: KakaoPaths, chatId: string, replies?: ReturnType<typeof useReplies>): Response | undefined {
	const drafts = readDrafts(paths).filter(d => d.chatId === chatId && d.status === "pending");
	for (const d of drafts) {
		if (claimHolder(draftClaimFile(paths, d.code)) === "live") return alreadySendingRes();
		const st = replies?.sendState(d.code);
		if (st === "queued" || st === "sending") return alreadySendingRes();
	}
	for (const d of drafts) {
		const st = replies?.sendState(d.code);
		if (st === "undo" && replies?.cancel(d.code) === "late") return alreadySendingRes();
		if (st === "failed") replies?.forget(d.code);
	}
	return undefined;
}

function dropRoomDrafts(paths: KakaoPaths, chatId: string, broadcast: (event: Record<string, unknown>) => void): void {
	const dropped: string[] = [];
	for (const d of readDrafts(paths)) {
		if (d.chatId !== chatId || d.status !== "pending") continue;
		if (dropDraft(d.code, { paths }).ok) dropped.push(d.code);
	}
	if (!dropped.length) return;
	broadcast({ kind: "kakao_draft", chatId });
	for (const ref of dropped) broadcast({ kind: "reply", ref });
}

function confirmPressedInDb(paths: KakaoPaths, d: Draft, own: readonly OwnMsg[]): boolean {
	if (!d.pressing || claimHolder(draftClaimFile(paths, d.code)) === "live") return false;
	const pressed = draftParts(d.pressing.text)[d.pressing.part];
	if (pressed === undefined) return false;
	const createdMs = Date.parse(d.created);
	const after = own.filter(m => (Number.isFinite(createdMs) ? sentAtMs(m.sentAt) > createdMs : !d.own && !!d.basisLogId && !!m.logId && newer(m.logId, d.basisLogId)));
	return after.some(m => sameText(pressed, m.text)) && confirmSent(d.code, { paths }).ok;
}

export function createKakaoWeb(deps: WebDeps) {
	// One answer shape for every route that acts through the one reply flow: the old keys plus the item. `said`: the room's own words, the version
	// the owner saw: its send names the draft's version only while the draft holds exactly them (else "": refused `changed`, nothing sent).
	const viaReplies = async (input: Record<string, unknown>, said?: string): Promise<Response | undefined> => {
		const replies = deps.replies?.();
		if (!replies) return undefined;
		const now = said === undefined ? undefined : await replies.view(String(input.ref));
		const r = await replies.act({ ...input, ...(said === undefined ? {} : { hash: now && sameText(now.draft.text, said) ? now.draft.hash : "" }) } as Parameters<typeof replies.act>[0], { surface: "web" });
		return r.body.ok ? json({ ok: true, ...(r.body.item ? { item: r.body.item, state: r.body.item.send?.state ?? "drafting" } : {}) }, r.status) : json({ error: r.body.error, code: r.body.code, ...(r.body.lint ? { lint: r.body.lint } : {}) }, r.status);
	};
	const { paths, now } = deps;
	const collector = deps.collector ?? hostname();
	const drafting = new Set<string>();
	const sendsFile = join(paths.dataDir, "kakao", "sends.json");
	const asksFile = join(paths.dataDir, "kakao", "asks.json");
	const readsFile = join(paths.dataDir, "kakao", "reads.json");
	const personFile = join(paths.dataDir, "kakao", "person-summaries.json");
	let personCache: { key: string; at: number; stats: PersonStats } | undefined;
	const pending = new Set<Promise<unknown>>();
	const linkPreview = createLinkPreview({ dir: paths.dataDir, now, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.previewResolve ? { resolve: deps.previewResolve } : {}), ...(deps.previewAllowHosts ? { allowHosts: deps.previewAllowHosts } : {}) });
	let dbCache: { path: string; db: KakaoDb } | undefined;
	let roomsCache: { at: number; all: Room[]; names: Map<string, string>; hints: Map<string, string> } | undefined;
	// Newest logId per room for GET .../head (a peer's viewer asks every ~2 s). While the database files do not change, the answer comes from here and no query runs.
	let headCache: { sig: string; at: number; heads: Map<string, string> } | undefined;

	const getDb = async (config: KakaoConfig) => {
		if (!config.dbPath) throw new Error("no database path");
		if (dbCache?.path !== config.dbPath) {
			const prev = dbCache?.db as (KakaoDb & { close?: () => void }) | undefined;
			const next = await deps.openDb(config);
			if (prev && typeof prev.close === "function") {
				try {
					prev.close();
				} catch (e) {
					deps.log?.(`kakao db close failed: ${e}`);
				}
			}
			dbCache = { path: config.dbPath, db: next };
		}
		return dbCache.db;
	};

	// Rooms of the database, cached 30 s. Display names: a room without a name gets its members' names (display only).
	const allRooms = async (config: KakaoConfig, fresh = false) => {
		if (!fresh && roomsCache && now() - roomsCache.at < ROOMS_TTL_MS) return roomsCache;
		const db = await getDb(config);
		const all = await rooms(db);
		const names = new Map<string, string>();
		for (const r of all) {
			// The memo chat has no name in the database; KakaoTalk lists and finds it under the owner's own nickname.
			if (r.kind === "self" && r.name === "(unknown)") {
				const own = (await db.query("SELECT nickName FROM NTUser WHERE userId = ? AND linkId = 0 LIMIT 1", [String(config.userId ?? "")]).catch(() => []))[0]?.nickName;
				if (typeof own === "string" && own.trim()) r.name = own.trim();
				names.set(r.chatId, "나와의 채팅");
				continue;
			}
		}
		// Every other room without a name: its members (KakaoTalk's own way), else what kind of room it is; never "(unknown)". One query for all.
		const unnamed = all.filter(r => r.name === "(unknown)" && r.kind !== "self");
		const labels = await memberLabels(db, unnamed, config.userId ?? "").catch(() => new Map<string, string>());
		for (const r of unnamed) names.set(r.chatId, labels.get(r.chatId) ?? fallbackName(r));
		const hints = await lastLines(db, all.map(r => r.chatId)).catch(() => new Map<string, string>());
		return (roomsCache = { at: now(), all, names, hints });
	};
	const eligible = (all: Room[], config: KakaoConfig) => all.filter(r => r.kind === "self" || roomShown(r.kind, config));
	// One room of the list and its display name, for opening it: from the cached list when it is fresh, else that room's own row (one small query,
	// so opening a room never re-reads the whole list).
	const findRoom = async (config: KakaoConfig, chatId: string): Promise<{ room: Room; name: string } | undefined> => {
		const cached = roomsCache && now() - roomsCache.at < ROOMS_TTL_MS ? roomsCache : undefined;
		const room = cached ? cached.all.find(r => r.chatId === chatId) : (await rooms(await getDb(config), chatId))[0];
		if (!room || !eligible([room], config).length) return undefined;
		const known = roomsCache?.names.get(chatId);
		if (known || room.name !== "(unknown)") return { room, name: known ?? room.name };
		if (room.kind === "self") return { room, name: "나와의 채팅" };
		const label = (await memberLabels(await getDb(config), [room], config.userId ?? "").catch(() => new Map<string, string>())).get(chatId);
		return { room, name: label ?? fallbackName(room) };
	};
	// Under the name in the list: the newest message, else the member count, so two rooms of the same name can be told apart.
	const hintOf = (r: Room, hints: Map<string, string>) => clip(hints.get(r.chatId) ?? "", HINT_MAX) || `${r.members ?? 0}명`;

	const storedSends = () => readJsonFile<SendRecord[]>(sendsFile, []);
	// The room's typed sends of before the one reply flow: a record still "sending" has nobody working on it any more and is shown as failed.
	const sendList = (): SendRecord[] => storedSends().map(s => (s.state !== "sending" ? s : { ...s, state: "failed", reason: LOST }));

	// 미답장 (hub/unreplied.ts): per watched room the logId of the message that waits for the owner (address.ts owedMessage: in a 1:1 room the other
	// person's newest, in a group or open room only one addressed to him) that no reply followed (his own message in the database, or a send of
	// ours that finished after it, ends it). 답장 안 함 keeps the logId he waved off in kakao/unreplied.json. Cached like the room list.
	const unrepliedFile = join(paths.dataDir, "kakao", "unreplied.json");
	const waved = () => readJsonFile<Record<string, string>>(unrepliedFile, {});
	let waiting: { at: number; rooms: Map<string, string> } | undefined;
	const waitingRooms = async (config: KakaoConfig, fresh = false): Promise<Map<string, string>> => {
		if (!fresh && waiting && now() - waiting.at < ROOMS_TTL_MS) return waiting.rooms;
		const db = await getDb(config);
		const out = await owedRooms(db, config, sendList().filter(s => s.state === "sent"), waved(), now);
		waiting = { at: now(), rooms: out };
		return out;
	};
	const waveRoom = async (config: KakaoConfig, chatId: string, on: boolean): Promise<void> => {
		const { [chatId]: _old, ...rest } = waved();
		const logId = on ? (await waitingRooms(config, true).catch(() => new Map<string, string>())).get(chatId) ?? readDrafts(paths).findLast(d => d.chatId === chatId && d.status === "pending")?.basisLogId : undefined;
		writePrivate(unrepliedFile, `${JSON.stringify(logId ? { ...rest, [chatId]: logId } : rest, null, 1)}\n`);
		waiting = undefined;
		if (on) dropRoomDrafts(paths, chatId, deps.broadcast);
		deps.broadcast({ kind: "kakao_unreplied" });
	};
	const closedAtOf = (d: Draft, msg: OwnMsg): string => {
		const ms = Math.max(sentAtMs(msg.sentAt), Date.parse(d.created) || 0, now());
		return new Date(ms).toISOString();
	};
	const recentOwn = async (config: KakaoConfig, chatId: string): Promise<OwnMsg[]> =>
		(await messages(await getDb(config), chatId, 50, config.userId ?? "")).filter(m => m.fromMe).map(m => ({ logId: m.logId, text: readText(m), sentAt: m.sentAt }));
	const closeExternal = (d: Draft, msg: OwnMsg): string[] => {
		const closed = answerChatDrafts(paths, d.chatId, { afterLogId: msg.logId, at: closedAtOf(d, msg), code: d.code });
		if (closed.length) {
			waiting = undefined;
			deps.broadcast({ kind: "kakao_unreplied" });
			deps.broadcast({ kind: "kakao_draft", chatId: d.chatId });
			for (const ref of closed) deps.broadcast({ kind: "reply", ref });
		}
		return closed;
	};
	const draftFacts = {
		drafts: async () => (await listDrafts({ paths, runner: deps.runner })).map(d => ({ code: d.code, chatId: d.chatId, status: d.status, created: d.created, basisLogId: d.basisLogId, ...(d.own ? { own: d.own } : {}), ...(d.intent ? { intent: d.intent } : {}) })),
		idShape: KAKAO_CODE,
		intact: () => stateIntact(paths.drafts),
		waiting: async (chatId: string, opts?: { fresh?: boolean }): Promise<boolean | undefined> => {
			const config = readConfig(paths);
			if (config?.enabled !== true || !(config.watch_chats ?? []).includes(chatId)) return undefined;
			return (await waitingRooms(config, opts?.fresh === true).catch(() => undefined))?.has(chatId);
		},
		hasOwnMessageAfter: async (chatId: string, _basisLogId?: string, _created?: string, _own?: boolean, code?: string): Promise<boolean | undefined> => {
			const config = readConfig(paths);
			if (config?.enabled !== true || !(config.watch_chats ?? []).includes(chatId)) return undefined;
			const list = await listDrafts({ paths, runner: deps.runner });
			const d = code ? list.find(x => x.code === code) : list.findLast(x => x.chatId === chatId && x.status === "pending");
			if (!d || d.status !== "pending") return false;
			let own: OwnMsg[];
			try { own = await recentOwn(config, chatId); } catch { /* DB unreadable leaves the card open */ return undefined; }
			const hit = hasManualOwnReply(d, own);
			if (!hit) return false;
			return closeExternal(d, hit).length > 0;
		},
	};
	// The pending reply drafts of the watched rooms for the one 답장 확인 queue (GET /api/kakao/drafts): the draft, its room's name and the message it
	// answers (one row read per draft, never the whole room). `skip`: codes a send-approval notice already shows (hub/draft-approval.ts ref).
	const pendingOf = (config: KakaoConfig | undefined, skip: ReadonlySet<string> = new Set()) =>
		config?.enabled === true ? readDrafts(paths).filter(d => d.status === "pending" && (config.watch_chats ?? []).includes(d.chatId) && !skip.has(d.code)) : [];
	const pendingDrafts = async (skip?: ReadonlySet<string>) => {
		const config = readConfig(paths), list = pendingOf(config, skip);
		if (!list.length) return [];
		const db = await getDb(config!).catch(() => undefined);
		return mapLimit(list, 4, d => pendingRow(d, db, String(config!.userId ?? ""), roomsCache?.names.get(d.chatId) ?? d.roomName));
	};
	/** How many reply drafts wait in the watched rooms (the app row's 답장 확인 count): the drafts file only, no database read. */
	const pendingCount = (skip?: ReadonlySet<string>): number => pendingOf(readConfig(paths), skip).length;
	let lastCount = 0;
	// Only rooms that are still watched count (a room taken off the list mid-cache must not keep the number up).
	const owedIn = (rooms: Map<string, string>, config: KakaoConfig) => [...rooms.keys()].filter(id => (config.watch_chats ?? []).includes(id)).length;
	// The count the app row shows: answered from the last look so the integration list never waits on the database; a stale look refreshes in the background.
	const unrepliedCount = (): number => {
		const config = readConfig(paths);
		if (config?.enabled !== true) return 0;
		if (!waiting || now() - waiting.at >= ROOMS_TTL_MS)
			void waitingRooms(config, true).then(r => {
				const n = owedIn(r, config);
				if (n !== lastCount) deps.broadcast({ kind: "kakao_unreplied" });
				lastCount = n;
			}, () => {});
		return waiting ? owedIn(waiting.rooms, config) : lastCount;
	};

	const latestIncoming = async (config: KakaoConfig, chatId: string) =>
		(await messages(await getDb(config), chatId, 50, config.userId ?? "")).findLast(m => hasWords(m) && !m.fromMe)?.logId;


	// The open question of a room (the model found that the last message needs the owner's decision): one per room, shown as choice buttons.
	const storedAsks = () => readJsonFile<Record<string, StoredAsk>>(asksFile, {});
	const setAsk = (chatId: string, ask: StoredAsk | undefined) => {
		const { [chatId]: _old, ...rest } = storedAsks();
		writePrivate(asksFile, `${JSON.stringify(ask ? { ...rest, [chatId]: ask } : rest, null, 1)}\n`);
	};
	// The room's open question, unless a newer incoming message has made it stale (then it is forgotten).
	const openAsk = async (config: KakaoConfig, chatId: string) => {
		const a = storedAsks()[chatId];
		if (!a) return undefined;
		const latest = await latestIncoming(config, chatId).catch(() => undefined);
		if (latest && newer(latest, a.basisLogId)) return void setAsk(chatId, undefined);
		return { question: a.question, choices: a.choices, ...(a.kind ? { kind: a.kind } : {}) };
	};

	const draftCtx = { deps, paths, now, getDb, allRooms, eligible, setAsk, storedAsks };

	async function route(req: Request, url: URL, parts: string[], isAgent = false): Promise<Response | undefined> {
		if (parts[0] === "api" && parts[1] === "link-preview") return linkPreview.route(req, url, parts);
		if (parts[0] !== "api" || parts[1] !== "kakao") return undefined;
		const config = readConfig(paths);
		const on = config?.enabled === true;
		const watched = new Set(config?.watch_chats ?? []);
		const auto = new Set(config?.auto_draft_chats ?? []);
		const area = parts[2];
		const method = req.method;
		const body = async (): Promise<Record<string, any>> => ((await req.json().catch(() => ({}))) as Record<string, any>) ?? {};
		if (area === "rooms" && parts.length === 3 && method === "GET") {
			if (!on) return json({ on: false, rooms: [] });
			try {
				const cache = await allRooms(config!);
				const owed = await waitingRooms(config!).catch(() => new Map<string, string>());
				const list = eligible(cache.all, config!)
					.sort((a, b) => b.lastAt - a.lastAt)
					.map(r => ({ chatId: r.chatId, name: cache.names.get(r.chatId) ?? r.name, hint: hintOf(r, cache.hints), kind: r.kind, watched: watched.has(r.chatId), autoDraft: watched.has(r.chatId) && auto.has(r.chatId), unread: r.unread, unreplied: watched.has(r.chatId) && owed.has(r.chatId), lastAt: sentAtMs(r.lastAt) }));
				return json({ on: true, rooms: list });
			} catch {
				return json({ on: true, rooms: [], error: "카톡 데이터를 읽지 못했어요. 전체 디스크 접근 권한과 카카오톡 로그인을 확인해 주세요" });
			}
		}
		// The newest message of one room: what a room row's preview, time and unread number become on a kakao event, without re-reading the whole list.
		if (area === "rooms" && parts.length === 5 && parts[4] === "latest" && method === "GET") {
			if (!on) return json(OFF, 409);
			const chatId = decodeURIComponent(parts[3]!);
			if (!digits(chatId)) return json({ error: "chatId must be a number" }, 400);
			try {
				const found = (await rooms(await getDb(config!), chatId))[0];
				if (!found || !eligible([found], config!).length) return json({ error: "대화방을 찾지 못했어요" }, 404);
				const db = await getDb(config!);
				const m = (await messages(db, chatId, 1, config!.userId ?? ""))[0];
				if (!m) return json({ logId: "", text: "", at: 0, unread: 0 });
				return json({ logId: m.logId, text: clip(readText(m).replace(/\s+/g, " ").trim(), HINT_MAX), at: sentAtMs(m.sentAt), unread: found.unread });
			} catch {
				return json({ error: "카톡 데이터를 읽지 못했어요" }, 502);
			}
		}
		if (area === "rooms" && parts.length === 4 && method === "PUT") {
			if (!on) return json(OFF, 409);
			const chatId = decodeURIComponent(parts[3]!);
			const b = await body();
			const bad = (v: unknown) => v !== undefined && typeof v !== "boolean";
			if (!digits(chatId) || (b.watched === undefined && b.autoDraft === undefined) || bad(b.watched) || bad(b.autoDraft)) return json({ error: "watched / autoDraft (true/false) is required" }, 400);
			const lists = watchLists(config!, chatId, b);
			if (!lists) return json({ error: "먼저 이 대화방을 보기로 켜 주세요" }, 409);
			const { next, nextAuto } = lists;
			writeConfig(paths, { ...config!, watch_chats: next, auto_draft_chats: nextAuto });
			// A room taken off the list leaves 미답장 at once; a room put on it is looked at again on the next read.
			if (b.watched === false && waiting?.rooms.delete(chatId)) {
				lastCount = owedIn(waiting.rooms, { ...config!, watch_chats: next });
				deps.broadcast({ kind: "kakao_unreplied" });
			} else if (b.watched === true) {
				waiting = undefined;
				warmVoice(chatId, { ...config!, watch_chats: next, auto_draft_chats: nextAuto });
			}
			deps.broadcast({ kind: "kakao_rooms" });
			if (b.watched !== undefined || b.autoDraft !== undefined) deps.onWatchChange?.();
			return json({ ok: true, watched: next, autoDraft: nextAuto });
		}

		if (area === "chat" && parts.length >= 4) {
			if (!on) return json(OFF, 409);
			const chatId = decodeURIComponent(parts[3]!);
			const sub = parts[4];
			// Any room of the list can be read (messages, read counters, its head, the web's read position); sending, drafts and 미답장 are for watched rooms only.
			const isWatched = watched.has(chatId);
			const reading = (method === "GET" && (parts.length === 4 || (parts.length === 5 && (sub === "reads" || sub === "head")))) || (method === "POST" && parts.length === 5 && sub === "read");
			if (!isWatched && !reading) return json({ error: "이 대화방은 보고 있지 않아요" }, 403);
			const listed = isWatched || !digits(chatId) ? undefined : await findRoom(config!, chatId).catch(() => undefined);
			if (!isWatched && !listed) return json({ error: "대화방을 찾지 못했어요" }, 404);

			if (parts.length === 4 && method === "GET") {
				const limit = Math.max(1, Math.min(Math.trunc(Number(url.searchParams.get("limit") ?? CHAT_PAGE)) || CHAT_PAGE, 200));
				const before = url.searchParams.get("before") ?? undefined;
				const after = url.searchParams.get("after") ?? undefined;
				const around = url.searchParams.get("around") ?? undefined;
				if ((before !== undefined && !digits(before)) || (after !== undefined && !digits(after)) || (around !== undefined && !digits(around))) return json({ error: "before / after / around must be a logId" }, 400);
				try {
					const found = listed ?? (await findRoom(config!, chatId));
					if (!found) return json({ error: "대화방을 찾지 못했어요" }, 404);
					const { room } = found;
					const db = await getDb(config!);
					// `around`: the page that holds a replied-to message (a quote tap): up to `limit` up to and including it, plus the `limit` after it.
					const list = around !== undefined
						? [
							...(await messages(db, chatId, limit, config!.userId ?? "", { before: String(BigInt(around) + 1n) })),
							...(await messages(db, chatId, limit, config!.userId ?? "", { after: around })),
						]
						: await messages(db, chatId, limit, config!.userId ?? "", after !== undefined ? { after } : before !== undefined ? { before } : {});
					const since = now() - SEND_WINDOW_MS;
					const ask = isWatched ? await openAsk(config!, chatId) : undefined;
					const marks = await watermarks(db, chatId);
					const names = new Map<string, string>([[String(config!.userId ?? ""), "나"]]);
					for (const m of list) if (m.sender && !m.fromMe) names.set(m.authorId, m.sender);
					// A reply to a message older than this page: its author's name is read for it (one query for the page).
					const missing = list.map(replySource).filter((id): id is string => !!id && !names.has(id));
					if (missing.length) for (const [id, name] of await peopleNames(db, chatId, missing).catch(() => new Map<string, string>())) names.set(id, name);
					if (isWatched && before === undefined && after === undefined && around === undefined) warmVoice(chatId, config!);
					return json(chatView({ chatId, name: found.name, room, isWatched, list, names, marks, ownerId: String(config!.userId ?? ""), now, collector, read: readJsonFile<Record<string, string>>(readsFile, {})[chatId] ?? null, since,
						drafts: isWatched ? await listDrafts({ paths, runner: deps.runner }) : [], ask, sends: sendList() }));
				} catch {
					return json({ error: "카톡 데이터를 읽지 못했어요" }, 502);
				}
			}

			// KakaoTalk's read counters for the messages from `from` on (inclusive, at most READS_MAX), without their bodies.
			if (sub === "reads" && parts.length === 5 && method === "GET") {
				const from = url.searchParams.get("from");
				if (!digits(from)) return json({ error: "from must be a logId" }, 400);
				try {
					const db = await getDb(config!);
					const list = await messages(db, chatId, READS_MAX, config!.userId ?? "", { after: String(BigInt(from) - 1n) });
					const marks = await watermarks(db, chatId);
					return json({ counts: Object.fromEntries(list.map(m => [m.logId, unreadCount(marks, m.logId, m.authorId, config!.userId ?? "")])) });
				} catch {
					return json({ error: "카톡 데이터를 읽지 못했어요" }, 502);
				}
			}

			// The newest logId of the room, nothing else: what a viewer on another computer polls to learn whether to fetch rows.
			if (sub === "head" && parts.length === 5 && method === "GET") {
				try {
					const sig = fileSig([config!.dbPath ?? "", `${config!.dbPath ?? ""}-wal`]);
					if (headCache?.sig !== sig || now() - headCache.at >= HEAD_TTL_MS) headCache = { sig, at: now(), heads: new Map() };
					let logId = headCache.heads.get(chatId);
					if (logId === undefined) headCache.heads.set(chatId, (logId = await roomHead(await getDb(config!), chatId)));
					return json({ logId });
				} catch {
					return json({ error: "카톡 데이터를 읽지 못했어요" }, 502);
				}
			}

			if (sub === "read" && parts.length === 5 && method === "POST") {
				const b = await body();
				if (!digits(b.logId)) return json({ error: "logId is required" }, 400);
				const reads = readJsonFile<Record<string, string>>(readsFile, {});
				if (!reads[chatId] || BigInt(b.logId) > BigInt(reads[chatId])) writePrivate(readsFile, `${JSON.stringify({ ...reads, [chatId]: b.logId }, null, 1)}\n`);
				return json({ ok: true });
			}

			if (sub === "no-reply" && parts.length === 5 && (method === "POST" || method === "DELETE")) {
				if (isAgent) return ownerOnlyRes();
				if (method === "POST") {
					const busy = stopKakaoSends(paths, chatId, deps.replies?.());
					if (busy) return busy;
				}
				await waveRoom(config!, chatId, method === "POST");
				return json({ ok: true });
			}

			if (sub === "send" && parts.length === 5 && method === "POST") {
				if (isAgent) return ownerOnlyRes();
				const text = String((await body()).text ?? "");
				// The text of a draft of several messages is that draft (an older web's 다시 보내기 posts it here): it goes out part by part from its
				// first unsent part. A draft whose parts already went out partly and that can no longer be sent is refused: the joined text would
				// repeat them in the room.
				const drafts = (await listDrafts({ paths, runner: deps.runner })).filter(d => d.chatId === chatId && sameText(d.text, text));
				const live = drafts.findLast(d => d.pressing !== undefined || claimHolder(draftClaimFile(paths, d.code)) === "live");
				if (live) return json({ error: "이 초안은 지금 보내는 중이에요", code: "already_sending" }, 409);
				const unconfirmed = drafts.findLast(d => d.unconfirmed === true);
				if (unconfirmed) return json({ error: "전송 버튼을 이미 눌렀던 글이라 다시 보내지 않았어요. 카카오톡에서 확인해 주세요", code: "needs_resolve" }, 409);
				const own = drafts.findLast(d => d.status === "pending");
				// That draft is sent as the owner's 보내기 on its card: through the one reply flow and its approval gate, part by part from its first unsent part.
				if (own) return (await viaReplies({ ref: own.code, action: "send" }, text)) ?? json({ error: "답장 기능이 아직 준비되지 않았어요" }, 503);
				const partial = drafts.findLast(d => draftParts(d.text).length > 1 && (d.sentParts ?? 0) > 0 && d.status !== "sent");
				if (partial) return json({ error: `이 글은 초안 ${draftParts(partial.text).length}개 메시지 중 ${partial.sentParts}개를 이미 보낸 글이에요. 통째로 다시 보내면 같은 말이 두 번 가서 보내지 않았어요` }, 409);
				if (!text.trim() || [...text].length > MAX_TEXT) return json({ error: `글은 1자에서 ${MAX_TEXT}자 사이여야 해요` }, 400);
				// The owner's own words become his own draft (own: true, its basis the room's newest message) and go through the one queue like any draft;
				// without that queue nothing here sends (no direct press past the approval gate).
				if (!deps.replies?.()) return json({ ok: false, code: "not_wired", error: "답장 기능이 아직 준비되지 않았어요" }, 503);
				const room = (await allRooms(config!, true)).all.find(r => r.chatId === chatId);
				if (!room) return json({ error: "대화방을 찾지 못했어요" }, 404);
				let basis: string | undefined;
				try {
					basis = await latestIncoming(config!, chatId);
				} catch {
					return json({ error: "새 메시지가 왔는지 확인하지 못했어요" }, 502);
				}
				let draft: Draft;
				try {
					draft = await createDraft({ chatId, roomName: room.name, text, basisLogId: basis ?? "0", own: true }, { paths, runner: deps.runner, now });
				} catch (e) {
					return json({ error: (e as Error).message }, 400);
				}
				deps.broadcast({ kind: "kakao_draft", chatId });
				return (await viaReplies({ ref: draft.code, action: "send" }, text))!;
			}

			// 직접 쓸게: the owner writes the reply himself, the open question goes away.
			if (sub === "ask" && parts.length === 6 && parts[5] === "drop" && method === "POST") {
				if (isAgent) return ownerOnlyRes();
				setAsk(chatId, undefined);
				deps.broadcast({ kind: "kakao_draft", chatId });
				return json({ ok: true });
			}

			if (sub === "draft" && parts.length === 5 && method === "POST") {
				if (!deps.draftModel) return json({ error: "초안 만들기를 쓸 수 없어요" }, 503);
				if (!featureEnabled(paths.dataDir, "kakao", "reply_draft")) return json({ error: "카카오톡 답장 초안이 꺼져 있어요. 카카오톡 설정에서 켜 주세요" }, 409);
				if (drafting.has(chatId)) return json({ error: "이 대화방은 초안을 만드는 중이에요" }, 409);
				// A pick of the room's open question (web card button): only one of the stored choices.
				const draftBody = await body();
				const picked = draftBody.choice;
				const choice = typeof picked === "string" ? picked.trim() : undefined;
				const stored = storedAsks()[chatId];
				if (picked !== undefined && (!choice || !stored?.choices.includes(choice))) return json({ error: "그 선택지는 더 이상 없어요" }, 409);
				const known = draftBody.known === true;
				if (known && (choice || draftBody.intent !== undefined || stored?.kind !== "author" || !stored.intent)) return json({ error: "그 선택지는 더 이상 없어요" }, 409);
				// A message the owner wants to send (메시지 만들어 줘): { intent } instead of a reply to the room's last message.
				const intentRaw = draftBody.intent;
				let intent: string | undefined = known ? stored?.intent : undefined;
				if (intentRaw !== undefined) {
					if (typeof intentRaw !== "string") return json({ error: "intent must be a string" }, 400);
					intent = intentRaw.replace(/\s+/g, " ").trim().slice(0, INTENT_MAX);
					if (!intent) return json({ error: "어떤 메시지를 만들지 적어 주세요" }, 400);
				}
				drafting.add(chatId);
				// A 자동 초안 room (watch.ts / live.ts asks with { auto: true }): its new draft is announced as a reply item, so the card shows where KakaoTalk cards go.
				const auto = draftBody.auto === true;
				const run = makeDraft(draftCtx, config!, chatId, choice, undefined, intent, { ...(known ? { known: true } : {}), auto })
					.then(m => (auto && m.ok && m.code && deps.broadcast({ kind: "reply", ref: m.code }), m))
					.finally(() => drafting.delete(chatId));
				pending.add(run);
				void run.finally(() => pending.delete(run));
				return json({ state: "drafting" }, 202);
			}
			return undefined;
		}

		// 사용자별 분석 of one person: the counted numbers of a room and the watched rooms (GET), and the model's short summary (POST .../analyze).
		if (area === "person" && (parts.length === 4 || (parts.length === 5 && parts[4] === "analyze"))) {
			if (!on) return json(OFF, 409);
			const userId = decodeURIComponent(parts[3]!);
			if (!digits(userId)) return json({ error: "userId must be a number" }, 400);
			const analyze = parts[4] === "analyze";
			if (analyze !== (method === "POST") || (!analyze && method !== "GET")) return json({ error: analyze ? "POST only" : "GET only" }, 405);
			const b = analyze ? await body() : {};
			const roomRaw = (analyze ? b.room ?? url.searchParams.get("room") : url.searchParams.get("room")) ?? undefined;
			if (roomRaw !== undefined && !digits(roomRaw)) return json({ error: "room must be a chatId" }, 400);
			const room = roomRaw === undefined ? undefined : String(roomRaw);
			if (analyze && !room) return json({ error: "room is required" }, 400);
			try {
				const found = room ? await findRoom(config!, room) : undefined;
				if (room && !found) return json({ error: "대화방을 찾지 못했어요" }, 404);
				const db = await getDb(config!);
				const key = `${userId}|${room ?? ""}|${(config!.watch_chats ?? []).join(",")}|${(config!.exclude_chats ?? []).join(",")}`;
				let stats: PersonStats;
				if (!analyze && personCache?.key === key && now() - personCache.at < PERSON_TTL_MS) stats = personCache.stats;
				else {
					stats = await personStats(db, { userId, ...(room ? { room } : {}), watched: config!.watch_chats ?? [], ownerId: String(config!.userId ?? ""), now: now(), ownerNames: room ? await ownerNames(db, room, config!.userId ?? "").catch(() => []) : [] });
					personCache = { key, at: now(), stats };
				}
				const summaries = readJsonFile<Record<string, { text: string; at: number }>>(personFile, {});
				const summaryKey = `${room}:${userId}`;
				if (!analyze) return json({ stats, ...(summaries[summaryKey] ? { analysis: summaries[summaryKey] } : {}) });
				if (!deps.draftModel) return json({ error: "요약 분석을 쓸 수 없어요" }, 503);
				const recent = await messages(db, room!, PERSON_READ, config!.userId ?? "");
				const lines = recent.map(m => { const c = [...readText(m).replace(/\s+/g, " ").trim()]; return `${m.fromMe ? "나" : m.sender || "상대"}: ${c.length > 240 ? `${c.slice(0, 239).join("")}…` : c.join("")}`; });
				const { system, user } = buildPersonPrompt({ name: stats.name ?? "상대", roomName: found!.name, lines, stats });
				let reply: Awaited<ReturnType<DraftModel>>;
				try {
					reply = await deps.draftModel(system, user, room);
				} catch (e) {
					// A spent subscription says so with its reset time (model-runner.ts); it is not a database failure.
					const why = e instanceof Error ? e.message : "";
					if (LIMIT_ERROR.test(why)) return json({ error: why }, 429);
					return json({ error: "요약을 만들지 못했어요" }, 502);
				}
				const text = String(reply.text ?? "").replace(/```[\s\S]*?```/g, " ").trim().slice(0, 2000);
				if (!text) return json({ error: "요약을 만들지 못했어요" }, 502);
				const analysis = { text, at: now() };
				const all = withSummary(summaries, summaryKey, analysis);
				writePrivate(personFile, `${JSON.stringify(all, null, 1)}\n`);
				return json({ analysis });
			} catch {
				return json({ error: "카톡 데이터를 읽지 못했어요" }, 502);
			}
		}

		// Media of a message of a watched room: /media/<chatId>/<logId>?i=<index>&v=thumb|full proxies the stored kakaocdn.net URL, /media/<chatId>/<logId>/file serves the downloaded file.
		if (area === "media" && (parts.length === 5 || (parts.length === 6 && parts[5] === "file")) && method === "GET") {
			if (!on) return json(OFF, 409);
			const chatId = decodeURIComponent(parts[3]!), logId = decodeURIComponent(parts[4]!);
			if (!digits(chatId) || !digits(logId)) return json({ error: "chatId / logId must be numbers" }, 400);
			if (!watched.has(chatId) && !(await findRoom(config!, chatId).catch(() => undefined))) return json({ error: "이 대화방은 보고 있지 않아요" }, 403);
			let msg;
			try {
				msg = await messageById(await getDb(config!), chatId, logId, config!.userId ?? "");
			} catch {
				return json({ error: "카톡 데이터를 읽지 못했어요" }, 502);
			}
			if (!msg) return json({ error: "그 메시지를 찾지 못했어요" }, 404);
			if (parts.length === 6) return serveLocalFile(msg);
			const i = Number(url.searchParams.get("i") ?? 0), v = url.searchParams.get("v") === "thumb" ? "thumb" : "full";
			if (!Number.isInteger(i) || i < 0 || i > 999) return json({ error: "i must be an index" }, 400);
			const target = mediaTarget(msg, i, v, now());
			if (!target.ok) return json({ error: target.error }, target.status);
			return fetchMedia(target.url, deps.fetch ?? fetch);
		}

		if (area === "drafts" && parts.length === 3 && method === "GET") {
			if (!on) return json({ items: [] });
			return json({ items: await pendingDrafts() });
		}
		return undefined;
	}

	// Resolves when every background send has finished (tests; shutdown).
	const idle = async () => {
		while (pending.size) await Promise.all([...pending]);
	};
	const answered = async (d: Draft): Promise<string> => {
		const config = readConfig(paths);
		if (!config?.enabled || !/^\d+$/.test(d.basisLogId)) return "";
		const upTo = await messages(await getDb(config), d.chatId, 30, config.userId ?? "", { before: String(BigInt(d.basisLogId) + 1n) });
		return chatLines(sinceOwnLast(upTo, false)).join("\n");
	};
	const { draftModel, learn, lessonOfEdit } = deps;
	const edits = draftModel && learn && lessonOfEdit ? { answered, ask: async (system: string, user: string, chatId: string) => (await draftModel(system, user, chatId)).text, lessonOfEdit, learn } : undefined;
	// The kit of the one reply flow's KakaoTalk adapter (hub/kakao/reply-adapter.ts): a revise through this room's model call, and one send's deps.
	const replyKit = {
		paths,
		// The message a draft answers, for the card's quote (the same read as the chat screen's pending row).
		original: async (d: Draft) => {
			const config = readConfig(paths);
			if (!config?.enabled || !d.basisLogId) return undefined;
			const db = await getDb(config).catch(() => undefined);
			return db ? (await pendingRow(d, db, String(config.userId ?? ""), d.roomName)).original : undefined;
		},
		revise: async (chatId: string, revise: { code: string; draft: string; change: string; intent?: string }) => {
			const config = readConfig(paths);
			if (!config?.enabled || !deps.draftModel) return { ok: false as const, error: "카카오톡 초안 만들기를 쓸 수 없어요" };
			return makeDraft(draftCtx, config, chatId, undefined, revise, revise.intent);
		},
		sendDeps: async () => {
			const config = readConfig(paths);
			const cache = config ? await allRooms(config, true) : roomsCache;
			return {
				paths,
				runner: deps.runner,
				now,
				lease: deps.lease,
				latestIncoming: async (id: string) => {
					if (!config) throw new Error("카톡 설정이 없어요");
					return latestIncoming(config, id);
				},
				recentOwn: async (id: string) => {
					if (!config) throw new Error("카톡 설정이 없어요");
					return recentOwn(config, id);
				},
				roomNames: async () => (cache?.all ?? []).map(({ chatId, name, kind, members }) => ({ chatId, name: (name === "(unknown)" ? cache?.names.get(chatId) : undefined) ?? name, kind, members })),
			};
		},
		proveExternal: async (d: Draft): Promise<"confirmed" | "external" | "unknown"> => {
			const config = readConfig(paths);
			if (!config?.enabled) return "unknown";
			const own = await recentOwn(config, d.chatId);
			if (d.status === "pending") {
				if (confirmPressedInDb(paths, d, own)) return "confirmed";
				const hit = hasManualOwnReply(d, own);
				return hit && closeExternal(d, hit).length > 0 ? "external" : "unknown";
			}
			if (d.status !== "sent" || !d.unconfirmed) return "unknown";
			const createdMs = Date.parse(d.created);
			const after = own.filter(m => (Number.isFinite(createdMs) ? sentAtMs(m.sentAt) > createdMs : !d.own && !!d.basisLogId && !!m.logId && newer(m.logId, d.basisLogId)));
			const parts = draftParts(d.text), total = Math.max(1, d.sentParts ?? 1), prev = parts.slice(0, total - 1), pressed = parts[total - 1];
			let confirmed = false, external: OwnMsg | undefined;
			for (const m of after) {
				const i = prev.findIndex(p => sameText(p, m.text));
				if (i >= 0) { prev.splice(i, 1); continue; }
				if (!confirmed && pressed !== undefined && sameText(pressed, m.text)) { confirmed = true; continue; }
				external = m;
			}
			if (external) return closeExternal(d, external).length > 0 ? "external" : "unknown";
			if (confirmed) return confirmSent(d.code, { paths }).ok ? "confirmed" : "unknown";
			return "unknown";
		},
		noReply: async (chatId: string, on: boolean): Promise<boolean> => {
			const config = readConfig(paths);
			if (!config?.enabled) return false;
			await waveRoom(config, chatId, on);
			return true;
		},
		...(edits ? { edits } : {}),
	};
	const WARM_COOLDOWN_MS = 60_000;
	const warming = new Set<string>();
	const warmedAt = new Map<string, number>();
	// Pre-warms or refreshes a room's voice profile in the background without ever creating a draft.
	const warmVoiceRun = (chatId: string, cfgArg?: KakaoConfig): Promise<void> | undefined => {
		if (!deps.learnVoice) return undefined;
		const config = cfgArg ?? readConfig(paths);
		if (!config?.enabled) return undefined;
		if (warming.has(chatId) || now() - (warmedAt.get(chatId) ?? -Infinity) < WARM_COOLDOWN_MS) return undefined;
		warming.add(chatId);
		warmedAt.set(chatId, now());
		const run = (async () => {
			try {
				const db = await getDb(config);
				const { all } = await allRooms(config);
				if (!eligible(all, config).some(r => r.chatId === chatId)) return;
				await deps.learnVoice!(voiceSourceFor(db, config, all, chatId, deps.voiceModel ?? deps.draftModel));
			} catch (e) {
				deps.log?.(`kakao voice warm ${chatId}: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`);
			} finally {
				warming.delete(chatId);
			}
		})();
		pending.add(run);
		void run.finally(() => pending.delete(run));
		return run;
	};
	const warmVoice = (chatId: string, cfgArg?: KakaoConfig): boolean => warmVoiceRun(chatId, cfgArg) !== undefined;
	const warmWatched = (): void => {
		const config = readConfig(paths);
		if (!config?.enabled || !deps.learnVoice) return;
		const list = (config.watch_chats ?? []).slice(0, 20);
		if (!list.length) return;
		const run = (async () => {
			for (const id of list) {
				const task = warmVoiceRun(id);
				if (task) await task;
			}
		})();
		pending.add(run);
		void run.finally(() => pending.delete(run));
	};
	const triggerAutoDraft = (chatId: string): boolean => {
		const config = readConfig(paths);
		if (!config?.enabled || !deps.draftModel) return false;
		if (!featureEnabled(paths.dataDir, "kakao", "reply_draft")) return false;
		if (!(config.watch_chats ?? []).includes(chatId) || !(config.auto_draft_chats ?? []).includes(chatId)) return false;
		if (drafting.has(chatId)) return false;
		drafting.add(chatId);
		const run = makeDraft(draftCtx, config, chatId, undefined, undefined, undefined, { auto: true })
			.then(m => (m.ok && m.code && deps.broadcast({ kind: "reply", ref: m.code }), m))
			.finally(() => drafting.delete(chatId));
		pending.add(run);
		void run.finally(() => pending.delete(run));
		return true;
	};
	return { route, idle, unrepliedCount, draftFacts, pendingDrafts, pendingCount, replyKit, triggerAutoDraft, warmVoice, warmWatched, invalidateWaiting: () => { waiting = undefined; } };
}
