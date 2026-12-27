// Real wiring of the KakaoTalk web routes and the live watcher inside the gateway (hub/routes.ts and hub/main.ts import this).
// Tests build createKakaoWeb / createLive with fakes instead.
import { useReplies } from "../reply-actions.ts";
import { statSync } from "node:fs";
import { hostname } from "node:os";
import { enableKakaoApp, ensureKakaoVoice } from "../../features/reply-drafts/lib/kakao-voice.ts";
import { HEADINGS, loadSettings, loadStyle, profileBullets } from "../../features/reply-drafts/lib/settings.ts";
import { enqueueAmbientConversation } from "../ambient-intake.ts";
import { featureEnabled } from "../app-feature-flags.ts";
import { cfg, DATA_DIR, log, styleJudgeOn } from "../config.ts";
import { broadcast, subscriberCount } from "../events.ts";
import { ledger } from "../ledger.ts";
import { resolveName } from "../machine-name.ts";
import { settleSoon } from "../notices-drafts.ts";
import { out } from "../outbound.ts";
import { peerHeaders, peerTokenFor } from "../peer-auth.ts";
import { knownComputers } from "../peers.ts";
import { claimLease, postLease } from "../send-lease.ts";
import { getSecret } from "./creds.ts";
import { type KakaoDb, messages, ownerNames, ownUserId, rooms, sqlcipherDb } from "./db.ts";
import { callReplyModel, replyDefault } from "../reply-model.ts";
import { callModel, lookupModel } from "../outlang.ts";
import { lessonOfEdit, replyLearning } from "../reply-mail.ts";
import { kakaoAdapter } from "./reply-adapter.ts";
import { type DraftModel, type StyleHint, type VoiceSource } from "./draft.ts";
import { createLive, selectKakaoAmbientBurst } from "./live.ts";
import { readDrafts } from "./send.ts";
import { defaultRunner, type KakaoConfig, kakaoPaths } from "./types.ts";
import { createKakaoWeb, readConfig } from "./web.ts";

const paths = kakaoPaths(DATA_DIR);

let key: string | undefined;
let opened: { dbPath: string; db: KakaoDb } | undefined;
const openDb = async (config: KakaoConfig): Promise<KakaoDb> => {
	if (!config.dbPath) throw new Error("no database path");
	if (opened?.dbPath === config.dbPath) return opened.db;
	key ??= await getSecret("dbkey", { paths, runner: defaultRunner });
	if (!key) throw new Error("no database key");
	opened = { dbPath: config.dbPath, db: sqlcipherDb(config.dbPath, key, defaultRunner) };
	return opened.db;
};

let configCache: { sig: string; value: KakaoConfig | undefined } | undefined;
let draftsCache: { sig: string; value: ReturnType<typeof readDrafts> } | undefined;

const statFileSig = (file: string): string => {
	try {
		const st = statSync(file, { bigint: true });
		return `${st.ino}|${st.mtimeNs}|${st.size}`;
	} catch (err) {
		void err;
		return "missing";
	}
};

const cachedConfig = (): KakaoConfig | undefined => {
	const sig = statFileSig(paths.config);
	if (configCache && configCache.sig === sig) return configCache.value;
	const value = readConfig(paths);
	configCache = { sig, value };
	return value;
};

const cachedDrafts = (): ReturnType<typeof readDrafts> => {
	const sig = statFileSig(paths.drafts);
	if (draftsCache && draftsCache.sig === sig) return draftsCache.value;
	const value = readDrafts(paths);
	draftsCache = { sig, value };
	return value;
};

async function handleKakaoRoomAmbient(chatId: string, latestLogId: string): Promise<void> {
	if (process.env.NODE_ENV === "test" || process.env.DOTZ_TEST_NO_DEPS === "1") return;
	const c = cachedConfig();
	if (!c?.enabled || !(c.watch_chats ?? []).includes(chatId)) return;
	try {
		const db = await openDb(c);
		const me = c.userId !== undefined ? String(c.userId) : await ownUserId(db);
		if (!me) return;
		const [roomRows, rawMsgs] = await Promise.all([rooms(db, chatId), messages(db, chatId, 12, me)]);
		const room = roomRows[0];
		const roomName = room?.name || chatId;
		const roomKind = room?.kind ?? "direct";
		const names = roomKind === "open" ? await ownerNames(db, chatId, me) : [];
		const selected = selectKakaoAmbientBurst({ messages: rawMsgs, latestLogId, roomKind, me, ownerNames: names });
		if (!selected) return;
		const { newest, prev, latestText, allFromMe } = selected;
		await enqueueAmbientConversation({
			dataDir: DATA_DIR,
			signal: {
				kind: "kakao",
				key: `kakao:${chatId}:${newest.logId || latestLogId}`,
				subject: roomName,
				from: allFromMe ? "owner" : (newest.sender || "상대방"),
				text: latestText,
				at: new Date(newest.ms).toISOString(),
				trust: allFromMe ? "owner" : "external",
				speaker: allFromMe ? "owner" : "other",
				contextMessages: prev.slice(-5).map(m => ({
					role: m.fromMe ? "owner" : "other",
					from: m.fromMe ? "owner" : (m.sender || "상대방"),
					text: m.body.slice(0, 240),
					at: new Date(m.ms).toISOString(),
				})),
			},
			broadcast,
			onAlert: text => void out("alert", text, undefined, { source: "gateway", nk: "alert" }).catch(err => log(`kakao ambient alert failed: ${err}`)),
			...(allFromMe ? {
				onLedgerAdded: item => void out("alert", `[할 일 자동 등록] ${item.what}${item.due ? ` (${item.due})` : ""}`, undefined, { source: "gateway", nk: "alert" }).catch(err => log(`kakao ledger alert failed: ${err}`)),
				ledgerItems: () => ledger.list(),
				addLedgerItem: item => ledger.add(item),
			} : {}),
			callModel: (system, prompt, o) => callModel(system, prompt, { model: lookupModel(), ...(o ?? {}) }),
			log: msg => log(`kakao ambient ${chatId}: ${msg}`),
		});
	} catch (err) {
		log(`kakao ambient ${chatId} failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`);
	}
}

let onOwn: (chatId: string) => void = () => {};
let onAutoDraft: (chatId: string) => void = () => {};
const live = createLive({
	paths,
	readConfig: cachedConfig,
	openDb,
	subscribers: subscriberCount,
	broadcast,
	hasPendingDrafts: () => {
		const c = cachedConfig();
		return c?.enabled === true && cachedDrafts().some(d => d.status === "pending" && (c.watch_chats ?? []).includes(d.chatId));
	},
	ambient: {
		enabled: () => {
			if (process.env.NODE_ENV === "test" || process.env.DOTZ_TEST_NO_DEPS === "1") return false;
			const c = cachedConfig();
			return c?.enabled === true && (c.watch_chats?.length ?? 0) > 0;
		},
		settleMs: () => 6_000,
		onTrigger: (chatId, latestLogId) => void handleKakaoRoomAmbient(chatId, latestLogId),
	},
	autoDraft: {
		rooms: () => {
			const c = cachedConfig();
			if (!c?.enabled || !featureEnabled(DATA_DIR, "kakao", "reply_draft")) return [];
			const watched = new Set(c.watch_chats ?? []);
			return (c.auto_draft_chats ?? []).filter(id => watched.has(id));
		},
		settleMs: () => {
			const sec = cachedConfig()?.settle_seconds;
			return Math.min(Math.max(3, sec ?? 8), 15) * 1000;
		},
		onTrigger: chatId => onAutoDraft(chatId),
	},
	onOwnMessage: chatId => onOwn(chatId),
	onSettled: settleSoon,
	log,
	statPollMs: 500,
});
// The one model call of a draft request (subscription only: outlang.ts never falls back to an API key). The model is the room's app setting
// 답장 모델, else the reply-drafts `model`, else the subagent model (hub/reply-model.ts); never Haiku, mini or the omp @tiny role.
const draftModel: DraftModel = async (system, user, chatId) => {
	const r = await callReplyModel("kakao", chatId ? `kakao:${chatId}` : undefined, system, user);
	return { text: r.text, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
};
// Background room voice/identity analysis uses the full reply-default model (Pro-class, same as mail persona.ts) so writer identity is deep without slowing live drafts.
const voiceModel: DraftModel = async (system, user) => {
	const r = await callModel(system, user, { model: replyDefault(loadSettings()), timeoutMs: 90_000 });
	return { text: r.text, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
};
const judgeModel: DraftModel = async (system, user) => {
	const r = await callModel(system, user, { model: lookupModel() });
	return { text: r.text, inputTokens: r.inputTokens, outputTokens: r.outputTokens };
};
const draftStyle = (chatId: string): StyleHint => {
	const key = { app: "kakao", room: chatId };
	const s = loadStyle(key);
	const standing = new Set(s.standing);
	// When this room already has its own learned voice, never dilute it with the global multi-room average (tone/kakao.md).
	const roomLearned = [...profileBullets(key, HEADINGS.learned), ...profileBullets(key, HEADINGS.profile)];
	const rules = roomLearned.length ? roomLearned : s.rules.filter(r => !standing.has(r));
	return { standing: s.standing, rules, corrections: s.corrections, forbidden: s.forbidden, samples: s.samples };
};

const learnVoice = async (src: VoiceSource) => {
	enableKakaoApp();
	const r = await ensureKakaoVoice(src, new Date(), {
		background: true,
		onBackgroundDone: bg => {
			if (bg.mode) log(`kakao voice ${bg.mode} (bg) room=${src.chatId} model tokens in=${bg.tokens?.in ?? 0} out=${bg.tokens?.out ?? 0} profile=${bg.profile.length > 0}`);
		},
		onBackgroundError: e => log(`kakao voice (bg) room=${src.chatId} failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`),
	});
	if (r.mode) log(`kakao voice ${r.mode} room=${src.chatId} model tokens in=${r.tokens?.in ?? 0} out=${r.tokens?.out ?? 0} profile=${r.profile.length > 0}`);
};

const learning = replyLearning();

const machine = resolveName(cfg.web?.machine_name, hostname());
// One sender per room across this owner's computers (docs/peer-monitoring.md): before a send, this gateway claims the room's lease here
// and on every other gateway; a computer that holds it refuses, and the send does not run.
const LEASE_MS = 60_000;
const HELD = (holder?: string) => `${holder ?? "다른 컴퓨터"}에서 이 대화방으로 보내는 중이라 보내지 않았어요`;
const lease = async (chatId: string) => {
	const peers = (await knownComputers()).filter(c => !c.self);
	const r = await claimLease({ key: `kakao:${chatId}`, self: machine, ttlMs: LEASE_MS, peers, now: Date.now, post: (p, path, body) => postLease(p.url, path, body, peerHeaders(peerTokenFor(p.url))) });
	return r.ok ? { ok: true as const } : { ok: false as const, reason: r.reason === "held" ? HELD(r.holder) : "이 대화방으로 보낼 수 있는지 확인하지 못해서 보내지 않았어요" };
};

const web = createKakaoWeb({
	paths,
	runner: defaultRunner,
	now: Date.now,
	openDb,
	broadcast,
	onWatchChange: () => void live.sync(),
	collector: machine,
	lease,
	draftModel,
	voiceModel,
	...(styleJudgeOn() ? { judgeModel } : {}),
	draftStyle,
	learnVoice,
	log,
	learn: input => void learning.learn(input).catch(e => log(`kakao lesson for ${input.ref} not recorded: ${e instanceof Error ? e.message : String(e)}`)),
	lessonOfEdit,
	replies: useReplies,
});

export const kakaoRoute = web.route;
onOwn = chatId => {
	web.invalidateWaiting();
	web.warmVoice(chatId);
};
onAutoDraft = web.triggerAutoDraft;
// The KakaoTalk adapter of the one reply flow (hub/reply-wire.ts).
export const kakaoReply = kakaoAdapter(web.replyKit);
export const kakaoUnreplied = web.unrepliedCount;
export const kakaoDraftFacts = web.draftFacts;
export const kakaoPendingCount = web.pendingCount;
export const startKakaoLive = () => {
	void live.sync();
	web.warmWatched();
};
export const stopKakaoLive = () => live.stop();
