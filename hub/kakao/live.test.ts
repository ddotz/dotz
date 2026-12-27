import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type KakaoDb, sqliteDb } from "./db.ts";
import { addMessage, BASE_LOG, BASE_TIME, bplistOfInts, makeFixtureDb, OWNER, ROOM } from "./fixture.ts";
import { AMBIENT_POLL_MS, createLive, type LiveDeps, selectKakaoAmbientBurst } from "./live.ts";
import { type KakaoConfig, kakaoPaths } from "./types.ts";

const id = (n: number) => String(BASE_LOG + BigInt(n));
const DIRECT = String(ROOM.direct);
const GROUP = String(ROOM.group);
const BODY = "secret-body-text";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "kakao-live-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const drain = async () => {
	for (let i = 0; i < 100; i++) await Promise.resolve();
};

function setup(over: Partial<KakaoConfig> = {}, stat = false, extra: Partial<LiveDeps> = {}) {
	const paths = kakaoPaths(dir, dir);
	const dbPath = join(dir, "k.sqlite");
	const w = makeFixtureDb(dbPath);
	const inner = sqliteDb(dbPath);
	let config: KakaoConfig | undefined = { enabled: true, dbPath, userId: OWNER, watch_chats: [DIRECT], ...over };
	const events: Record<string, unknown>[] = [];
	const stats = { queries: 0, active: 0, maxActive: 0, gate: undefined as Promise<void> | undefined };
	const db: KakaoDb = {
		async query(sql, params) {
			stats.queries++;
			stats.active++;
			stats.maxActive = Math.max(stats.maxActive, stats.active);
			try {
				if (stats.gate) await stats.gate;
				return await inner.query(sql, params);
			} finally {
				stats.active--;
			}
		},
	};
	const watchers: { dir: string; cb: (name: string | null) => void; closed: boolean }[] = [];
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let handle = 0;
	const sub = { n: 1 };
	// The stat tick (fs.watch gets no event for KakaoTalk's files): its own fake timers and a fake file signature.
	const st = { sig: "a", calls: 0, timers: new Map<number, { fn: () => void; ms: number }>() };
	let statHandle = 0;
	const live = createLive({
		...(stat ? { statPollMs: 500, statSig: () => (st.calls++, st.sig), statTimers: { set: (fn: () => void, ms: number) => (st.timers.set(++statHandle, { fn, ms }), statHandle), clear: (h: unknown) => void st.timers.delete(h as number) } } : {}),
		paths,
		readConfig: () => config,
		openDb: async () => db,
		subscribers: () => sub.n,
		broadcast: e => events.push(e),
		watchDir: (d, cb) => {
			const entry = { dir: d, cb, closed: false };
			watchers.push(entry);
			return { close: () => void (entry.closed = true) };
		},
		timers: { set: (fn, ms) => (timers.set(++handle, { fn, ms }), handle), clear: h => void timers.delete(h as number) },
		...extra,
	});
	return {
		paths,
		dbPath,
		live,
		events,
		stats,
		sub,
		watchers,
		timers,
		setConfig: (c: KakaoConfig | undefined) => void (config = c),
		// Sets a room's read positions (member user id, last-read logId number): the database change behind kakao_read.
		marks: (chat: number, members: [number, number][]) =>
			w.query("UPDATE NTChatRoom SET watermarkKeys = ?, watermarkValues = ? WHERE chatId = ?").run(bplistOfInts(members.map(m => m[0])), bplistOfInts(members.map(m => BASE_LOG + BigInt(m[1]))), BigInt(chat)),
		add: (n: number, chat: number, author = 2001, message = BODY, attachment?: string) =>
			addMessage(w, { logId: BASE_LOG + BigInt(n), chatId: chat, authorId: author, message, sentAt: BASE_TIME + n * 10, attachment }),
		addOpenRoom: (chat: number, linkId: number, name = "Open Lounge") => {
			w.query("INSERT INTO NTOpenLink VALUES (?, ?)").run(linkId, name);
			w.query("INSERT INTO NTChatRoom VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(BigInt(chat), 1, name, 20, 0, BASE_TIME + 80, null, null, null, linkId);
			w.query("INSERT INTO NTUser VALUES (?, ?, ?, ?, ?)").run(OWNER, linkId, null, "Owner", "Owner");
		},
		fire: async () => {
			const due = [...timers.values()];
			timers.clear();
			for (const t of due) t.fn();
			await drain();
		},
		open: () => watchers.filter(x => !x.closed),
		st,
		fireStat: async () => {
			const due = [...st.timers.values()];
			st.timers.clear();
			for (const x of due) x.fn();
			await drain();
		},
	};
}

describe("live watcher", () => {
	test("idle: watching the database folder and drafts folder costs no timer and no query beyond the baseline", async () => {
		const t = setup();
		await t.live.sync();
		expect(t.open().map(x => x.dir)).toEqual([dir, join(dir, "kakao")]);
		expect(t.timers.size).toBe(0);
		expect(t.stats.queries).toBe(2);
		t.live.stop();
		expect(t.open()).toEqual([]);
	});

	test("a new message in a watched room is announced once, ids only, after the debounce; other rooms and files are ignored", async () => {
		const t = setup({ watch_chats: [DIRECT] });
		await t.live.sync();
		const dbWatch = t.watchers[0]!;
		t.add(9, ROOM.direct);
		t.add(10, ROOM.direct);
		t.add(11, ROOM.group, 2002);
		dbWatch.cb("unrelated.txt");
		expect(t.timers.size).toBe(0);
		dbWatch.cb(basename(t.dbPath));
		dbWatch.cb(`${basename(t.dbPath)}-wal`);
		expect([...t.timers.values()].map(x => x.ms)).toEqual([250]);
		await t.fire();
		expect(t.events).toEqual([{ kind: "kakao", chatId: DIRECT, logId: id(10) }]);
		expect(JSON.stringify(t.events)).not.toContain(BODY);

		t.add(12, ROOM.direct);
		await t.live.poll();
		expect(t.events.at(-1)).toEqual({ kind: "kakao", chatId: DIRECT, logId: id(12) });
		const count = t.events.length;
		await t.live.poll();
		expect(t.events).toHaveLength(count);
	});

	test("the stat tick queries only when the database files changed and announces each new row once, with fs.watch silent", async () => {
		const t = setup({ watch_chats: [DIRECT] }, true);
		await t.live.sync();
		expect([...t.st.timers.values()].map(x => x.ms)).toEqual([500]);
		await t.fireStat();
		expect(t.events).toEqual([]);
		const q0 = t.stats.queries;
		await t.fireStat();
		await t.fireStat();
		expect(t.stats.queries).toBe(q0);
		t.add(9, ROOM.direct);
		t.st.sig = "b";
		await t.fireStat();
		expect(t.events).toEqual([{ kind: "kakao", chatId: DIRECT, logId: id(9) }]);
		await t.fireStat();
		expect(t.events).toHaveLength(1);
		t.add(10, ROOM.direct);
		t.st.sig = "c";
		await t.fireStat();
		expect(t.events.map(e => e.logId)).toEqual([id(9), id(10)]);
		expect(JSON.stringify(t.events)).not.toContain(BODY);
		t.live.stop();
		expect(t.st.timers.size).toBe(0);
	});

	test("with no page connected the stat tick stats nothing and queries nothing; a page that connects later gets the missed row", async () => {
		const t = setup({ watch_chats: [DIRECT] }, true);
		await t.live.sync();
		const q0 = t.stats.queries;
		t.sub.n = 0;
		t.add(9, ROOM.direct);
		t.st.sig = "b";
		for (let i = 0; i < 3; i++) await t.fireStat();
		expect(t.st.calls).toBe(0);
		expect(t.stats.queries).toBe(q0);
		expect([...t.st.timers.values()].map(x => x.ms)).toEqual([5000]);
		t.sub.n = 1;
		await t.fireStat();
		expect(t.events).toEqual([{ kind: "kakao", chatId: DIRECT, logId: id(9) }]);
	});

	test("with no page connected nothing is queried, and the next query catches up from the same baseline", async () => {
		const t = setup();
		await t.live.sync();
		const baseline = t.stats.queries;
		t.sub.n = 0;
		t.add(9, ROOM.direct);
		await t.live.poll();
		expect(t.stats.queries).toBe(baseline);
		expect(t.events).toEqual([]);
		t.add(10, ROOM.direct);
		t.sub.n = 1;
		await t.live.poll();
		expect(t.events).toEqual([{ kind: "kakao", chatId: DIRECT, logId: id(10) }]);
	});

	test("at most one query is in flight; a trigger during a query runs one more pass", async () => {
		const t = setup();
		await t.live.sync();
		let release!: () => void;
		t.stats.gate = new Promise<void>(resolve => (release = resolve));
		t.add(9, ROOM.direct);
		const first = t.live.poll();
		await drain();
		t.add(10, ROOM.direct);
		await t.live.poll();
		expect(t.stats.maxActive).toBe(1);
		const during = t.stats.queries;
		t.stats.gate = undefined;
		release();
		await first;
		expect(t.stats.maxActive).toBe(1);
		expect(t.stats.queries).toBeGreaterThan(during - 1);
		expect(t.events.at(-1)).toEqual({ kind: "kakao", chatId: DIRECT, logId: id(10) });
	});

	test("a config change restarts the watchers and re-baselines; disabling or an empty list stops everything", async () => {
		const t = setup();
		await t.live.sync();
		const first = t.open();
		t.add(9, ROOM.group, 2002);
		t.setConfig({ enabled: true, dbPath: t.dbPath, userId: OWNER, watch_chats: [DIRECT, GROUP] });
		await t.live.sync();
		expect(first.every(x => x.closed)).toBe(true);
		expect(t.open()).toHaveLength(2);
		await t.live.poll();
		expect(t.events).toEqual([]);
		t.add(10, ROOM.group, 2002);
		await t.live.poll();
		expect(t.events).toEqual([{ kind: "kakao", chatId: GROUP, logId: id(10) }]);

		const unchanged = t.open();
		await t.live.sync();
		expect(t.open()).toEqual(unchanged);

		t.setConfig({ enabled: true, dbPath: t.dbPath, userId: OWNER, watch_chats: [] });
		await t.live.sync();
		expect(t.open()).toEqual([]);
		t.setConfig({ enabled: false, dbPath: t.dbPath, userId: OWNER, watch_chats: [DIRECT] });
		await t.live.sync();
		expect(t.open()).toEqual([]);
		const before = t.stats.queries;
		t.add(11, ROOM.direct);
		await t.live.poll();
		expect(t.stats.queries).toBe(before);
	});

	test("a change of a watched room's read positions announces kakao_read once, ids only; other rooms and a page-less gateway stay quiet", async () => {
		const t = setup({ watch_chats: [DIRECT] });
		await t.live.sync();
		await t.live.poll();
		expect(t.events).toEqual([]);
		t.marks(ROOM.direct, [[OWNER, 4], [2001, 1]]);
		await t.live.poll();
		expect(t.events).toEqual([{ kind: "kakao_read", chatId: DIRECT }]);
		await t.live.poll();
		expect(t.events).toHaveLength(1);

		t.marks(ROOM.group, [[OWNER, 4], [2002, 2]]);
		await t.live.poll();
		expect(t.events).toHaveLength(1);

		const queries = t.stats.queries;
		t.sub.n = 0;
		t.marks(ROOM.direct, [[OWNER, 4], [2001, 3]]);
		await t.live.poll();
		expect(t.stats.queries).toBe(queries);
		expect(t.events).toHaveLength(1);
		t.sub.n = 1;
		await t.live.poll();
		expect(t.events).toEqual([{ kind: "kakao_read", chatId: DIRECT }, { kind: "kakao_read", chatId: DIRECT }]);
	});

	test("a new message and a read change in one pass announce both kinds; a config change re-baselines the read positions", async () => {
		const t = setup({ watch_chats: [DIRECT] });
		await t.live.sync();
		t.add(9, ROOM.direct);
		t.marks(ROOM.direct, [[OWNER, 9], [2001, 9]]);
		await t.live.poll();
		expect(t.events).toEqual([{ kind: "kakao", chatId: DIRECT, logId: id(9) }, { kind: "kakao_read", chatId: DIRECT }]);
		t.marks(ROOM.group, [[OWNER, 9], [2002, 1]]);
		t.setConfig({ enabled: true, dbPath: t.dbPath, userId: OWNER, watch_chats: [DIRECT, GROUP] });
		await t.live.sync();
		await t.live.poll();
		expect(t.events).toHaveLength(2);
	});

	test("drafts.json changes announce kakao_draft for the watched room whose drafts changed", async () => {
		const t = setup();
		const draft = (code: string, chatId: string, status = "pending") => ({ code, chatId, status });
		mkdirSync(join(dir, "kakao"), { recursive: true });
		writeFileSync(t.paths.drafts, JSON.stringify([draft("KAAAA", DIRECT)]));
		await t.live.sync();
		const draftWatch = t.watchers[1]!;
		draftWatch.cb("sends.json");
		expect(t.timers.size).toBe(0);
		writeFileSync(t.paths.drafts, JSON.stringify([draft("KAAAA", DIRECT, "sent"), draft("KBBBB", GROUP)]));
		draftWatch.cb(basename(t.paths.drafts));
		expect([...t.timers.values()].map(x => x.ms)).toEqual([250]);
		await t.fire();
		expect(t.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);
		t.live.pollDrafts();
		expect(t.events).toHaveLength(1);
	});

	test("when subscribers=0, hasPendingDrafts keeps statTick active and closes drafts on OWNER fromMe rows; with false it costs zero", async () => {
		let pending = false;
		const ownMsgs: string[] = [];
		let settledHits = 0;
		const nowMs = (BASE_TIME + 500) * 1000;
		const t = setup({ watch_chats: [DIRECT] }, true, {
			hasPendingDrafts: () => pending,
			onOwnMessage: chatId => void ownMsgs.push(chatId),
			onSettled: () => void settledHits++,
			now: () => nowMs,
		});
		await t.live.sync();
		t.sub.n = 0;
		const qIdle = t.stats.queries;
		t.st.sig = "idle-ignored";
		await t.fireStat();
		expect(t.st.calls).toBe(0);
		expect(t.stats.queries).toBe(qIdle);

		mkdirSync(join(dir, "kakao"), { recursive: true });
		writeFileSync(t.paths.drafts, JSON.stringify([{ code: "KEXT1", chatId: DIRECT, roomName: "Alex", text: "답장", basisLogId: id(8), created: new Date((BASE_TIME + 1) * 1000).toISOString(), status: "pending" }]));
		pending = true;
		t.add(9, ROOM.direct, OWNER);
		t.st.sig = "own-sent";
		await t.fireStat();
		expect(t.st.calls).toBe(1);
		expect(ownMsgs).toEqual([DIRECT]);
		expect(settledHits).toBe(1);
		expect(t.events).toEqual([
			{ kind: "kakao_unreplied" },
			{ kind: "kakao_draft", chatId: DIRECT },
			{ kind: "reply", ref: "KEXT1" },
		]);
		const drafts = JSON.parse(await Bun.file(t.paths.drafts).text()) as Array<{ code: string; status: string; closedHow?: string }>;
		expect(drafts[0]).toMatchObject({ code: "KEXT1", status: "answered", closedHow: "external" });
	});

	test("autoDraft keeps statTick active with subscribers=0, debounces incoming messages, fires onTrigger after settleMs, and cancels on owner reply", async () => {
		const triggered: string[] = [];
		const nowMs = (BASE_TIME + 200) * 1000;
		const t = setup({ watch_chats: [DIRECT], auto_draft_chats: [DIRECT] }, true, {
			now: () => nowMs,
			autoDraft: { rooms: () => [DIRECT], settleMs: () => 8000, onTrigger: chatId => void triggered.push(chatId) },
		});
		await t.live.sync();
		t.sub.n = 0;

		// Incoming message arrives with 0 subscribers -> statTick still runs and arms settle timer (8000ms).
		t.add(9, ROOM.direct, 2001);
		t.st.sig = "msg-1";
		await t.fireStat();
		expect(t.st.calls).toBe(1);
		expect([...t.timers.values()].map(x => x.ms)).toEqual([8000]);
		expect(triggered).toEqual([]);

		// Burst follow-up resets the settle timer instead of double-firing.
		t.add(10, ROOM.direct, 2001);
		t.st.sig = "msg-2";
		await t.fireStat();
		expect([...t.timers.values()].map(x => x.ms)).toEqual([8000]);

		// Settle timer expires -> triggers auto-draft once.
		await t.fire();
		expect(triggered).toEqual([DIRECT]);

		// Another incoming message arms settle timer, then owner replies before settle expires -> timer cancelled.
		t.add(11, ROOM.direct, 2001);
		t.st.sig = "msg-3";
		await t.fireStat();
		expect(t.timers.size).toBe(1);
		t.add(12, ROOM.direct, OWNER);
		t.st.sig = "own-reply";
		await t.fireStat();
		expect(t.timers.size).toBe(0);
		await t.fire();
		expect(triggered).toEqual([DIRECT]);
		t.live.stop();
	});

	test("ambient keeps statTick active with subscribers=0, debounces new messages in a normal watched room, and fires onTrigger after settleMs", async () => {
		const triggered: { chatId: string; logId: string }[] = [];
		const nowMs = (BASE_TIME + 200) * 1000;
		const t = setup({ watch_chats: [DIRECT] }, true, {
			now: () => nowMs,
			ambient: {
				enabled: () => true,
				settleMs: () => 6000,
				onTrigger: (chatId, logId) => void triggered.push({ chatId, logId }),
			},
		});
		await t.live.sync();
		t.sub.n = 0;

		t.add(9, ROOM.direct, 2001, "오사카 호텔 예약 확정");
		t.st.sig = "amb-1";
		await t.fireStat();
		expect(t.st.calls).toBe(1);
		expect([...t.timers.values()].map(x => x.ms)).toEqual([6000]);
		expect(triggered).toEqual([]);

		t.add(10, ROOM.direct, 2001, "체크인은 15시야");
		t.st.sig = "amb-2";
		await t.fireStat();
		expect([...t.timers.values()].map(x => x.ms)).toEqual([6000]);
		expect(triggered).toEqual([]);

		await t.fire();
		expect(triggered).toEqual([{ chatId: DIRECT, logId: id(10) }]);
		t.live.stop();
	});

	test("ambient ignores strangers in an open chat room when owner is not mentioned, and fires when owner speaks or is mentioned", async () => {
		const OPEN_ID = 106;
		const OPEN = String(OPEN_ID);
		const triggered: { chatId: string; logId: string }[] = [];
		const nowMs = (BASE_TIME + 200) * 1000;
		const t = setup({ watch_chats: [OPEN] }, true, {
			now: () => nowMs,
			ambient: {
				enabled: () => true,
				settleMs: () => 6000,
				onTrigger: (chatId, logId) => void triggered.push({ chatId, logId }),
			},
		});
		t.addOpenRoom(OPEN_ID, 500, "Open Lounge");
		await t.live.sync();
		t.sub.n = 0;

		t.add(9, OPEN_ID, 2002, "안녕하세요 다들 오늘 뭐하세요");
		t.st.sig = "open-stranger";
		await t.fireStat();
		expect(t.timers.size).toBe(0);
		await t.fire();
		expect(triggered).toEqual([]);

		t.add(10, OPEN_ID, 2002, "@Owner 내일 3시 모임 확정이에요");
		t.st.sig = "open-mention";
		await t.fireStat();
		expect([...t.timers.values()].map(x => x.ms)).toEqual([6000]);
		await t.fire();
		expect(triggered).toEqual([{ chatId: OPEN, logId: id(10) }]);

		t.add(11, OPEN_ID, OWNER, "네 확인했습니다 내일 뵐게요");
		t.st.sig = "open-owner";
		await t.fireStat();
		expect([...t.timers.values()].map(x => x.ms)).toEqual([6000]);
		await t.fire();
		expect(triggered).toEqual([
			{ chatId: OPEN, logId: id(10) },
			{ chatId: OPEN, logId: id(11) },
		]);
		t.live.stop();
	});

	test("ambient-only mode polls at AMBIENT_POLL_MS (5000ms) instead of 500ms statPollMs", async () => {
		const t = setup({ watch_chats: [DIRECT] }, true, {
			ambient: { enabled: () => true, settleMs: () => 6000, onTrigger: () => {} },
		});
		t.sub.n = 0;
		await t.live.sync();
		expect([...t.st.timers.values()].map(x => x.ms)).toEqual([AMBIENT_POLL_MS]);
		await t.fireStat();
		expect([...t.st.timers.values()].map(x => x.ms)).toEqual([AMBIENT_POLL_MS]);
		t.sub.n = 1;
		await t.fireStat();
		expect([...t.st.timers.values()].map(x => x.ms)).toEqual([500]);
		t.live.stop();
	});

	test("selectKakaoAmbientBurst anchors on latestLogId and blocks open-chat ack pop fallback to unmentioned strangers", () => {
		const ownerMsg = {
			logId: "100",
			chatId: DIRECT,
			authorId: String(OWNER),
			sender: "Owner",
			text: "다음 주 금요일 도쿄 호텔 확정하자",
			type: 1,
			sentAt: BASE_TIME + 10,
			fromMe: true,
		};
		const fastPeerReply = {
			logId: "101",
			chatId: DIRECT,
			authorId: "2001",
			sender: "Peer",
			text: "좋아 예약 걸어둘게",
			type: 1,
			sentAt: BASE_TIME + 12,
			fromMe: false,
		};
		const anchored = selectKakaoAmbientBurst({
			messages: [ownerMsg, fastPeerReply],
			latestLogId: "100",
			roomKind: "direct",
			me: String(OWNER),
			ownerNames: ["Owner"],
		});
		expect(anchored?.allFromMe).toBe(true);
		expect(anchored?.newest.logId).toBe("100");
		expect(anchored?.latestText).toBe("다음 주 금요일 도쿄 호텔 확정하자");

		const unmentionedStranger = {
			logId: "200",
			chatId: "106",
			authorId: "2002",
			sender: "Stranger",
			text: "내일 점심 뭐 먹을까요",
			type: 1,
			sentAt: BASE_TIME + 20,
			fromMe: false,
		};
		const ownerAck = {
			logId: "201",
			chatId: "106",
			authorId: String(OWNER),
			sender: "Owner",
			text: "ㅋㅋ",
			type: 1,
			sentAt: BASE_TIME + 25,
			fromMe: true,
		};
		expect(
			selectKakaoAmbientBurst({
				messages: [unmentionedStranger, ownerAck],
				latestLogId: "201",
				roomKind: "open",
				me: String(OWNER),
				ownerNames: ["Owner"],
			}),
		).toBeUndefined();

		expect(
			selectKakaoAmbientBurst({
				messages: [unmentionedStranger],
				latestLogId: "200",
				roomKind: "open",
				me: String(OWNER),
				ownerNames: ["Owner"],
			}),
		).toBeUndefined();

		const mentionedStranger = {
			...unmentionedStranger,
			logId: "202",
			text: "@Owner 내일 회의 3시로 옮길게요",
		};
		const openHit = selectKakaoAmbientBurst({
			messages: [unmentionedStranger, mentionedStranger],
			latestLogId: "202",
			roomKind: "open",
			me: String(OWNER),
			ownerNames: ["Owner"],
		});
		expect(openHit?.allFromMe).toBe(false);
		expect(openHit?.newest.logId).toBe("202");
	});
});
