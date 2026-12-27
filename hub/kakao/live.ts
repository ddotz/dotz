// Live updates for the per-room KakaoTalk web view: fs.watch on the KakaoTalk database folder (db and -wal files) and on drafts.json,
// a ~250 ms debounce, and at most one query in flight, for the watched rooms only. Events carry ids only.
// Measured 2026-10-23: fs.watch gets no event at all for KakaoTalk's container files (the -wal file grows and its mtime moves, nothing is delivered),
// so while a page is connected a cheap stat of the db and -wal files (two syscalls, no query) every statPollMs tells the same thing; a query runs only when they changed.
// With no web page connected the query is skipped and the last seen logId stays where it was, so the next query catches up.
import { mkdirSync, readFileSync, statSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import { callsOwner } from "./address.ts";
import { bodiesOf, isDraftCandidate, isEmoticon, type KakaoDb, maxLogId, ownerNames, ownUserId, readText, REPLY_TYPE, roomKinds, sentAtMs, TEXT_TYPE, watermarkSignatures } from "./db.ts";
import { answerChatDrafts } from "./send.ts";
import type { KakaoConfig, KakaoPaths, Msg, Room } from "./types.ts";

export type Watcher = { close(): void };
export type LiveAutoDraft = {
	rooms: () => string[];
	settleMs?: () => number;
	onTrigger: (chatId: string) => void;
};
export type LiveAmbient = {
	enabled: () => boolean;
	settleMs?: () => number;
	onTrigger: (chatId: string, latestLogId: string) => void;
};
export type LiveDeps = {
	paths: KakaoPaths;
	readConfig: () => KakaoConfig | undefined;
	openDb: (config: KakaoConfig) => Promise<KakaoDb>;
	subscribers: () => number;
	broadcast: (event: Record<string, unknown>) => void;
	hasPendingDrafts?: () => boolean;
	autoDraft?: LiveAutoDraft;
	ambient?: LiveAmbient;
	onOwnMessage?: (chatId: string) => void;
	onSettled?: () => void;
	now?: () => number;
	watchDir?: (dir: string, onFile: (name: string | null) => void) => Watcher;
	timers?: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
	debounceMs?: number;
	// Stat polling of the database files while a page is connected (off when undefined). Idle (no page) it only re-checks for a page every STAT_IDLE_MS.
	statPollMs?: number;
	statSig?: (files: string[]) => string;
	statTimers?: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
	log?: (line: string) => void;
};

const STAT_IDLE_MS = 5000;
export const AMBIENT_POLL_MS = 5_000;
const AUTO_DRAFT_DEFAULT_SETTLE_MS = 8_000;
const AUTO_DRAFT_MAX_AGE_MS = 30 * 60_000;
const PURE_KAKAO_ACK_RE = /^[ㅋㅎㅠㅜㅇ네응예넵넹오케이ok!?~.\s❤️👍🙏😊😄🙂😁👏🎉]+$/i;
const SHORT_KAKAO_ACK_RE = /^(?:고마워요?|감사해요?|감사합니다|감사|알겠어요?|알겠습니다|알았어요?|좋아요?|오키|ㅇㅋ|ㅇㅇ|ㄱㅅ|ㄴㄴ|\(이모티콘\))[!?~.\s]*$/i;
const isKakaoAckNoise = (body: string): boolean => {
	const t = body.trim();
	return !t || PURE_KAKAO_ACK_RE.test(t) || SHORT_KAKAO_ACK_RE.test(t);
};

export type SelectedKakaoAmbientBurst = {
	newest: Msg & { body: string; ms: number };
	burst: Array<Msg & { body: string; ms: number }>;
	prev: Array<Msg & { body: string; ms: number }>;
	latestText: string;
	allFromMe: boolean;
};

export function selectKakaoAmbientBurst(input: {
	messages: readonly Msg[];
	latestLogId?: string;
	roomKind: Room["kind"];
	me: string;
	ownerNames: string[];
}): SelectedKakaoAmbientBurst | undefined {
	const parsed = input.messages
		.map(m => ({ ...m, body: readText({ type: m.type, text: m.text }).replace(/\s+/g, " ").trim(), ms: sentAtMs(m.sentAt) }))
		.filter(m => m.body.length > 0);
	if (!parsed.length) return undefined;
	let anchored = parsed;
	if (input.latestLogId) {
		const exact = parsed.findIndex(m => m.logId === input.latestLogId);
		if (exact >= 0) {
			anchored = parsed.slice(0, exact + 1);
		} else {
			let targetBig: bigint | undefined;
			try { targetBig = BigInt(input.latestLogId); } catch (err) { void err; }
			if (targetBig !== undefined) {
				let leIdx = -1;
				for (let i = parsed.length - 1; i >= 0; i--) {
					try {
						if (BigInt(parsed[i]!.logId) <= targetBig) { leIdx = i; break; }
					} catch (err) { void err; }
				}
				if (leIdx < 0) return undefined;
				anchored = parsed.slice(0, leIdx + 1);
			}
		}
	}
	if (!anchored.length) return undefined;
	if (input.roomKind === "open") {
		if (isKakaoAckNoise(anchored[anchored.length - 1]!.body)) return undefined;
	} else {
		while (anchored.length > 0 && isKakaoAckNoise(anchored[anchored.length - 1]!.body)) anchored.pop();
		if (!anchored.length) return undefined;
	}
	const newest = anchored[anchored.length - 1]!;
	let burstStart = anchored.length - 1;
	while (burstStart > 0 && anchored[burstStart - 1]!.authorId === newest.authorId && newest.ms - anchored[burstStart - 1]!.ms <= 120_000) {
		burstStart--;
	}
	const burst = anchored.slice(burstStart);
	const prev = anchored.slice(0, burstStart);
	const allFromMe = burst.every(m => m.fromMe);
	if (input.roomKind === "open" && !allFromMe) {
		const ownerRef = { id: input.me, names: input.ownerNames };
		if (!burst.some(m => callsOwner({ type: m.type, text: m.text, attachment: m.attachment }, ownerRef))) return undefined;
	}
	return { newest, burst, prev, latestText: burst.map(m => m.body).join("\n"), allFromMe };
}

type PollRow = { logId: string; chatId: string; authorId: string; type: number; hasText: boolean; sentAt: number };
async function newChatRows(db: KakaoDb, lastLogId: string, chatIds: string[], limit: number): Promise<PollRow[]> {
	if (!chatIds.length) return [];
	const rows = await db.query(
		`SELECT CAST(logId AS TEXT) AS logId, CAST(chatId AS TEXT) AS chatId, CAST(authorId AS TEXT) AS authorId, type, COALESCE(LENGTH(TRIM(message)), 0) > 0 AS hasText, sentAt FROM NTChatMessage WHERE logId > ? AND chatId IN (${chatIds.map(() => "?").join(",")}) ORDER BY logId ASC LIMIT ?`,
		[lastLogId, ...chatIds, Math.max(1, Math.trunc(limit))],
	);
	return rows.map(r => ({ logId: String(r.logId ?? ""), chatId: String(r.chatId ?? ""), authorId: String(r.authorId ?? ""), type: Number(r.type ?? 0), hasText: Boolean(Number(r.hasText ?? 0)), sentAt: Number(r.sentAt ?? 0) }));
}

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

const PAGE = 500;

const fsWatchDir = (dir: string, onFile: (name: string | null) => void): Watcher => {
	const w = watch(dir, { persistent: false }, (_event, name) => onFile(name === null ? null : String(name)));
	w.on("error", () => w.close());
	return w;
};

const readDraftSignatures = (draftsFile: string): Map<string, string> => {
	const sigs = new Map<string, string[]>();
	try {
		const raw = JSON.parse(readFileSync(draftsFile, "utf8"));
		for (const d of Array.isArray(raw) ? raw : []) if (d && typeof d.chatId === "string" && typeof d.code === "string") sigs.set(d.chatId, [...(sigs.get(d.chatId) ?? []), `${d.code}:${d.status}`]);
	} catch {}
	return new Map([...sigs].map(([chatId, list]) => [chatId, list.join(",")]));
};

export function createLive(deps: LiveDeps) {
	const watchDir = deps.watchDir ?? fsWatchDir;
	const timers = deps.timers ?? { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };
	const debounceMs = deps.debounceMs ?? 250;
	const statSig = deps.statSig ?? fileSig;
	const statTimers = deps.statTimers ?? { set: (fn: () => void, ms: number) => { const h = setTimeout(fn, ms); h.unref?.(); return h; }, clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };
	let key = "";
	let chats: string[] = [];
	let config: KakaoConfig | undefined;
	let last: string | undefined;
	let running = false;
	let again = false;
	let watchers: Watcher[] = [];
	let dbTimer: unknown;
	let draftTimer: unknown;
	let statTimer: unknown;
	let dbSig: string | undefined;
	let draftFileSig: string | undefined;
	let draftSigs = new Map<string, string>();
	// Per watched room, the raw read positions of its members (NTChatRoom.watermarkValues); a change = someone read more.
	let markSigs: Map<string, string> | undefined;
	const autoTimers = new Map<string, unknown>();
	const ambientTimers = new Map<string, { handle: unknown; logId: string }>();

	const clearAutoTimer = (chatId: string) => {
		const h = autoTimers.get(chatId);
		if (h !== undefined) {
			timers.clear(h);
			autoTimers.delete(chatId);
		}
	};
	const clearAllAutoTimers = () => {
		for (const h of autoTimers.values()) timers.clear(h);
		autoTimers.clear();
		for (const a of ambientTimers.values()) timers.clear(a.handle);
		ambientTimers.clear();
	};
	const scheduleAmbient = (chatId: string, logId: string) => {
		if (!deps.ambient?.enabled()) return;
		const prev = ambientTimers.get(chatId);
		if (prev) timers.clear(prev.handle);
		const delay = Math.max(0, deps.ambient.settleMs?.() ?? 6_000);
		const handle = timers.set(() => {
			const cur = ambientTimers.get(chatId);
			ambientTimers.delete(chatId);
			deps.ambient?.onTrigger(chatId, cur?.logId ?? logId);
		}, delay);
		ambientTimers.set(chatId, { handle, logId });
	};
	const scheduleAutoDraft = (chatId: string) => {
		if (!deps.autoDraft) return;
		clearAutoTimer(chatId);
		const delay = Math.max(0, deps.autoDraft.settleMs?.() ?? AUTO_DRAFT_DEFAULT_SETTLE_MS);
		const h = timers.set(() => {
			autoTimers.delete(chatId);
			deps.autoDraft?.onTrigger(chatId);
		}, delay);
		autoTimers.set(chatId, h);
	};

	const draftSignatures = (force = false): Map<string, string> => {
		const curSig = fileSig([deps.paths.drafts]);
		if (!force && draftFileSig === curSig) return draftSigs;
		draftFileSig = curSig;
		return readDraftSignatures(deps.paths.drafts);
	};

	const closeWatchers = () => {
		for (const w of watchers) w.close();
		watchers = [];
		if (dbTimer !== undefined) timers.clear(dbTimer);
		if (draftTimer !== undefined) timers.clear(draftTimer);
		dbTimer = draftTimer = undefined;
		if (statTimer !== undefined) statTimers.clear(statTimer);
		statTimer = undefined;
		clearAllAutoTimers();
		dbSig = undefined;
	};

	const liveActive = () => deps.subscribers() > 0 || Boolean(deps.hasPendingDrafts?.()) || (deps.autoDraft?.rooms().length ?? 0) > 0;
	const ambientOnly = () => Boolean(deps.ambient?.enabled());
	const active = () => liveActive() || ambientOnly();
	const statTick = () => {
		statTimer = undefined;
		if (!config?.dbPath || !deps.statPollMs) return;
		const isLive = liveActive();
		const isAmbient = !isLive && ambientOnly();
		let next = STAT_IDLE_MS;
		if (isLive || isAmbient) {
			next = isLive ? deps.statPollMs : Math.max(deps.statPollMs, AMBIENT_POLL_MS);
			const sig = statSig([config.dbPath, `${config.dbPath}-wal`]);
			if (sig !== dbSig) {
				dbSig = sig;
				void poll();
			}
		} else dbSig = undefined;
		statTimer = statTimers.set(statTick, next);
	};

	// The new rows of the watched rooms since the last seen logId; one event per room with its newest logId.
	const pollOnce = async () => {
		if (!config || !chats.length || !active()) return;
		const db = await deps.openDb(config);
		if (last === undefined) {
			last = await maxLogId(db);
			if (deps.subscribers() > 0) markSigs = await watermarkSignatures(db, chats);
			return;
		}
		await pollNew(db, last);
		if (deps.subscribers() > 0) await pollMarks(db);
	};

	// One event per watched room whose read positions changed since the last look (ids only).
	const pollMarks = async (db: KakaoDb) => {
		const next = await watermarkSignatures(db, chats);
		if (!next.size) return;
		const prev = markSigs;
		markSigs = next;
		if (!prev) return;
		for (const [chatId, sig] of next) if (prev.has(chatId) && prev.get(chatId) !== sig) deps.broadcast({ kind: "kakao_read", chatId });
	};

	const pollNew = async (db: KakaoDb, from: string) => {
		last = from;
		for (;;) {
			const rows = await newChatRows(db, last, chats, PAGE);
			if (!rows.length) return;
			const newest = new Map<string, string>();
			for (const r of rows) {
				newest.set(r.chatId, r.logId);
				if (BigInt(r.logId) > BigInt(last)) last = r.logId;
			}
			if (deps.subscribers() > 0) for (const [chatId, logId] of newest) deps.broadcast({ kind: "kakao", chatId, logId });
			const nowMs = deps.now?.() ?? Date.now();
			const isFreshText = (r: PollRow) =>
				(r.type === TEXT_TYPE || ((isEmoticon(r.type) || r.type === REPLY_TYPE) && r.hasText)) && nowMs - sentAtMs(r.sentAt) <= AUTO_DRAFT_MAX_AGE_MS;
			const me = config!.userId !== undefined ? String(config!.userId) : await ownUserId(db);
			const ownByChat = new Map<string, { logId: string; sentAt: number }>();
			if (me !== undefined) {
				for (const r of rows) if (r.authorId === me) ownByChat.set(r.chatId, { logId: r.logId, sentAt: r.sentAt });
				for (const [chatId, own] of ownByChat) {
					clearAutoTimer(chatId);
					deps.onOwnMessage?.(chatId);
					deps.broadcast({ kind: "kakao_unreplied" });
					const msgMs = own.sentAt > 1e11 ? own.sentAt : own.sentAt * 1000 + 999;
					const at = new Date(msgMs > nowMs - 60_000 ? Math.max(nowMs, msgMs) : msgMs).toISOString();
					const closed = answerChatDrafts(deps.paths, chatId, { afterLogId: own.logId, at });
					if (closed.length) {
						draftSigs = draftSignatures(true);
						deps.broadcast({ kind: "kakao_draft", chatId });
						for (const ref of closed) deps.broadcast({ kind: "reply", ref });
						deps.onSettled?.();
					}
				}
			}
			const ambientRows = deps.ambient?.enabled() ? rows.filter(isFreshText) : [];
			const autoRooms = new Set(deps.autoDraft?.rooms() ?? []);
			let incoming =
				me !== undefined && autoRooms.size > 0 && config
					? rows.filter(r => r.authorId !== me && !ownByChat.has(r.chatId) && autoRooms.has(r.chatId) && isFreshText(r))
					: [];
			if (ambientRows.length > 0 || incoming.length > 0) {
				const kinds = await roomKinds(db);
				if (incoming.length > 0 && config) {
					incoming = incoming.filter(r => {
						const kind = kinds.get(r.chatId);
						return kind !== undefined && isDraftCandidate({ chatId: r.chatId, kind }, config!);
					});
				}
				const openToCheck = new Map<string, PollRow>();
				if (me !== undefined) {
					for (const r of ambientRows) if (kinds.get(r.chatId) === "open" && r.authorId !== me) openToCheck.set(r.logId, r);
					for (const r of incoming) if (kinds.get(r.chatId) === "open") openToCheck.set(r.logId, r);
				}
				const calling = new Set<string>();
				if (openToCheck.size > 0 && me !== undefined) {
					const checkRows = [...openToCheck.values()];
					const bodies = new Map((await bodiesOf(db, checkRows.map(r => r.logId))).map(b => [b.logId, b]));
					const openChats = [...new Set(checkRows.map(r => r.chatId))];
					const names = new Map<string, string[]>(await Promise.all(openChats.map(async id => [id, await ownerNames(db, id, me)] as const)));
					for (const r of checkRows) {
						const b = bodies.get(r.logId);
						if (b && callsOwner(b, { id: me, names: names.get(r.chatId) ?? [] })) calling.add(r.logId);
					}
				}
				if (ambientRows.length > 0) {
					const ambientFresh = new Map<string, string>();
					for (const r of ambientRows) {
						const isOpen = kinds.get(r.chatId) === "open";
						if (!isOpen || (me !== undefined && (r.authorId === me || calling.has(r.logId)))) ambientFresh.set(r.chatId, r.logId);
					}
					for (const [chatId, logId] of ambientFresh) scheduleAmbient(chatId, logId);
				}
				if (incoming.length > 0) {
					const eligible = incoming.filter(r => kinds.get(r.chatId) !== "open" || calling.has(r.logId));
					for (const chatId of new Set(eligible.map(r => r.chatId))) scheduleAutoDraft(chatId);
				}
			}
			if (rows.length < PAGE) return;
		}
	};

	const poll = async () => {
		if (running) {
			again = true;
			return;
		}
		running = true;
		try {
			do {
				again = false;
				try {
					await pollOnce();
				} catch (e) {
					deps.log?.(`kakao live: query failed (${(e as Error).message.slice(0, 80)})`);
				}
			} while (again);
		} finally {
			running = false;
		}
	};

	const pollDrafts = () => {
		const next = draftSignatures();
		const changed = new Set<string>();
		for (const chatId of new Set([...next.keys(), ...draftSigs.keys()])) if (next.get(chatId) !== draftSigs.get(chatId)) changed.add(chatId);
		draftSigs = next;
		if (!changed.size) return;
		if (deps.subscribers() > 0) for (const chatId of changed) if (chats.includes(chatId)) deps.broadcast({ kind: "kakao_draft", chatId });
		deps.onSettled?.();
	};

	const onDbFile = (name: string | null) => {
		const base = config?.dbPath ? basename(config.dbPath) : "";
		if (name !== null && name !== base && name !== `${base}-wal`) return;
		if (dbTimer !== undefined) timers.clear(dbTimer);
		dbTimer = timers.set(() => {
			dbTimer = undefined;
			void poll();
		}, debounceMs);
	};
	const onDraftFile = (name: string | null) => {
		if (name !== null && name !== basename(deps.paths.drafts)) return;
		if (draftTimer !== undefined) timers.clear(draftTimer);
		draftTimer = timers.set(() => {
			draftTimer = undefined;
			pollDrafts();
		}, debounceMs);
	};

	const stop = () => {
		closeWatchers();
		key = "";
		chats = [];
		config = undefined;
		last = undefined;
		markSigs = undefined;
		draftFileSig = undefined;
		draftSigs = new Map();
	};

	// (Re)reads the config: starts, restarts or stops the watchers. Called at gateway start and whenever the watched list changes.
	const sync = async () => {
		const next = deps.readConfig();
		const list = next?.enabled === true && next.dbPath ? (next.watch_chats ?? []) : [];
		if (!next || !list.length) return stop();
		const nextKey = `${next.dbPath}|${[...list].sort().join(",")}`;
		if (nextKey === key) return;
		closeWatchers();
		key = nextKey;
		config = next;
		chats = list;
		last = undefined;
		markSigs = undefined;
		draftFileSig = undefined;
		draftSigs = draftSignatures(true);
		try {
			const draftDir = dirname(deps.paths.drafts);
			mkdirSync(draftDir, { recursive: true, mode: 0o700 });
			watchers = [watchDir(dirname(next.dbPath!), onDbFile), watchDir(draftDir, onDraftFile)];
		} catch (e) {
			deps.log?.(`kakao live: could not watch (${(e as Error).message.slice(0, 80)})`);
		}
		if (deps.statPollMs) {
			const initialMs = liveActive() ? deps.statPollMs : ambientOnly() ? Math.max(deps.statPollMs, AMBIENT_POLL_MS) : STAT_IDLE_MS;
			statTimer = statTimers.set(statTick, initialMs);
		}
		try {
			const db = await deps.openDb(next);
			last = await maxLogId(db);
			markSigs = await watermarkSignatures(db, list);
		} catch {
			last = undefined;
		}
	};

	return { sync, stop, poll, pollDrafts, onDbFile, onDraftFile, statTick };
}
