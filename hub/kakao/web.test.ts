import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { sqliteDb } from "./db.ts";
import { replySource, replySourceLog } from "./media.ts";
import { MAX_CHAT_CHARS, MAX_PAIRS, MAX_PROMPT_CHARS, type ModelReply } from "./draft.ts";
import { addMessage, BASE_LOG, BASE_TIME, bplistOfInts, makeFixtureDb, OWNER, ROOM } from "./fixture.ts";
import { dispatchSend } from "./contract.ts";
import type { Learned } from "../reply-draft.ts";
import type { LearnInput } from "../reply-types.ts";
import { lessonOfEdit } from "../reply-mail.ts";
import { flush } from "../runtime/test-clock.ts";
import { makeDraft } from "./make-draft.ts";
import { kakaoAdapter } from "./reply-adapter.ts";
import { createDraft, draftClaimFile, dropDraft, editDraft, listDrafts, readDrafts, restoreDraft } from "./send.ts";
import { claimSend } from "../draft-claim.ts";
import { type KakaoConfig, kakaoPaths, type Runner } from "./types.ts";
import { fakeScreen } from "./ui.fixture.ts";
import { createKakaoWeb, type WebDeps } from "./web.ts";

const NOW = Date.parse("2026-10-23T00:00:00.000Z");
const id = (n: number) => String(BASE_LOG + BigInt(n));
const DIRECT = String(ROOM.direct);
const GROUP = String(ROOM.group);

let dir: string;
let paths: ReturnType<typeof kakaoPaths>;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "kakao-web-"));
	paths = kakaoPaths(dir, dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(config: Partial<KakaoConfig> = {}, fill?: (w: Database) => void, extra: Partial<WebDeps> = {}) {
	const dbPath = join(dir, "k.sqlite");
	const fixture = makeFixtureDb(dbPath);
	fill?.(fixture);
	fixture.close();
	const full: KakaoConfig = { enabled: true, dbPath, userId: OWNER, watch_chats: [DIRECT], ...config };
	mkdirSync(dirname(paths.config), { recursive: true });
	writeFileSync(paths.config, JSON.stringify(full));
	const events: Record<string, unknown>[] = [];
	const state = { failSend: false, changes: 0, leaseRefusal: undefined as string | undefined };
	const fetched: { url: string; init: RequestInit | undefined }[] = [];
	const upstream = { reply: (_url: string): Response | Promise<Response> => new Response("no upstream", { status: 500 }) };
	const model = {
		calls: [] as { system: string; user: string }[],
		reply: async (): Promise<ModelReply> => ({ text: JSON.stringify({ action: "draft", body: "내일 좋아", summary: "점심 약속을 잡는 중" }), inputTokens: 1200, outputTokens: 30 }),
	};
	const screen = fakeScreen([{ id: "chat_alex", title: "Alex", window: { title: "Alex" } }], { axSend: () => (state.failSend ? { ok: false, why: "busy" } : { ok: true }) });
	const runner: Runner = screen.runner;
	const calls = screen.sends;
	const db = sqliteDb(dbPath);
	const web = createKakaoWeb({ paths, runner, now: () => NOW, openDb: async () => db, broadcast: e => events.push(e), onWatchChange: () => void state.changes++, collector: "mac-a", lease: async () => (state.leaseRefusal ? { ok: false, reason: state.leaseRefusal } : { ok: true }), draftModel: async (system, user) => (model.calls.push({ system, user }), model.reply()), fetch: (async (input: unknown, init?: RequestInit) => (fetched.push({ url: String(input), init }), upstream.reply(String(input)))) as unknown as typeof fetch, ...extra });
	const call = async (method: string, path: string, body?: unknown) => {
		const url = new URL(`http://local${path}`);
		const res = await web.route(new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), url, url.pathname.split("/").filter(Boolean));
		return { status: res!.status, json: (await res!.json()) as any };
	};
	const raw = (method: string, path: string) => {
		const url = new URL(`http://local${path}`);
		return web.route(new Request(url, { method }), url, url.pathname.split("/").filter(Boolean)) as Promise<Response>;
	};
	const draft = (over: Partial<{ chatId: string; text: string; basisLogId: string }> = {}) =>
		createDraft({ chatId: DIRECT, roomName: "Alex", text: "see you", basisLogId: id(3), ...over }, { paths, runner, now: () => NOW });
	const config$ = () => JSON.parse(readFileSync(paths.config, "utf8")) as KakaoConfig;
	return { web, db, call, raw, fetched, upstream, events, calls, state, model, draft, config$, close: () => db.close() };
}

describe("rooms", () => {
	test("lists direct and group rooms with the watched flag; toggling persists to the config and broadcasts", async () => {
		const t = setup();
		const list = await t.call("GET", "/api/kakao/rooms");
		expect(list.json.on).toBe(true);
		expect(list.json.rooms.map((r: any) => [r.chatId, r.name, r.kind, r.watched, r.autoDraft])).toEqual([
			[String(ROOM.excluded), "Quiet Group", "group", false, false],
			[String(ROOM.self), "나와의 채팅", "self", false, false],
			[GROUP, "Study Group", "group", false, false],
			[DIRECT, "Alex", "direct", true, false],
		]);
		expect(list.json.rooms.some((r: any) => r.chatId === String(ROOM.channel))).toBe(false);
		expect(list.json.rooms.every((r: any) => Number.isFinite(r.lastAt) && r.lastAt > 1e11)).toBe(true);

		const on = await t.call("PUT", `/api/kakao/rooms/${GROUP}`, { watched: true });
		expect(on).toEqual({ status: 200, json: { ok: true, watched: [DIRECT, GROUP], autoDraft: [] } });
		expect(t.config$().watch_chats).toEqual([DIRECT, GROUP]);
		expect(t.config$().enabled).toBe(true);
		expect(t.events).toEqual([{ kind: "kakao_rooms" }]);
		expect(t.state.changes).toBe(1);
		expect((await t.call("GET", "/api/kakao/rooms")).json.rooms.find((r: any) => r.chatId === GROUP).watched).toBe(true);

		const off = await t.call("PUT", `/api/kakao/rooms/${DIRECT}`, { watched: false });
		expect(off.json.watched).toEqual([GROUP]);
		expect(t.config$().watch_chats).toEqual([GROUP]);
		expect((await t.call("PUT", "/api/kakao/rooms/not-a-number", { watched: true })).status).toBe(400);
		expect((await t.call("PUT", `/api/kakao/rooms/${GROUP}`, { watched: "yes" })).status).toBe(400);
		t.close();
	});

	test("a room's newest line for its live row: the preview, the time and the unread count; a record body is a neutral label, not JSON", async () => {
		const t = setup({}, w => {
			addMessage(w, { logId: BASE_LOG + BigInt(50), chatId: ROOM.group, authorId: 2002, message: "새로 온 말", type: 1, sentAt: BASE_TIME + 500 });
			addMessage(w, { logId: BASE_LOG + BigInt(51), chatId: ROOM.direct, authorId: 2001, message: '{"attachment":{"k":1}}', type: 17, sentAt: BASE_TIME + 510 });
		});
		expect(await t.call("GET", `/api/kakao/rooms/${GROUP}/latest`)).toEqual({ status: 200, json: { logId: id(50), text: "새로 온 말", at: (BASE_TIME + 500) * 1000, unread: 2 } });
		expect((await t.call("GET", `/api/kakao/rooms/${DIRECT}/latest`)).json.text).toBe("(지원하지 않는 메시지)");
		const chat = await t.call("GET", `/api/kakao/chat/${DIRECT}`);
		expect(chat.json.messages.find((m: any) => m.logId === id(51))).toMatchObject({ type: 17, text: "" });
		expect((await t.call("GET", `/api/kakao/rooms/not-a-number/latest`)).status).toBe(400);
		expect((await t.call("GET", `/api/kakao/rooms/${ROOM.channel}/latest`)).status).toBe(404);
		t.close();
	});

	test("a database that cannot be read gives a plain error line and no rooms", async () => {
		const t = setup();
		const url = new URL("http://local/api/kakao/rooms");
		const broken = createKakaoWeb({ paths, runner: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => NOW, openDb: async () => Promise.reject(new Error("no key")), broadcast: () => {} });
		const res = await broken.route(new Request(url), url, ["api", "kakao", "rooms"]);
		const json = (await res!.json()) as any;
		expect(json.on).toBe(true);
		expect(json.rooms).toEqual([]);
		expect(typeof json.error).toBe("string");
		t.close();
	});

	test("with the integration off the list is empty and nothing else is served", async () => {
		const t = setup({ enabled: false });
		expect((await t.call("GET", "/api/kakao/rooms")).json).toEqual({ on: false, rooms: [] });
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).status).toBe(409);
		expect((await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: "hi" })).status).toBe(409);
		expect((await t.call("PUT", `/api/kakao/rooms/${DIRECT}`, { watched: true })).status).toBe(409);
		expect(t.calls).toEqual([]);
		t.close();
	});
});

describe("chat", () => {
	test("a room that is not watched is read-only: readable with watched false and read marks, sends refused (403); a room off the list is not found", async () => {
		const t = setup();
		const r = await t.call("GET", `/api/kakao/chat/${GROUP}`);
		expect(r.status).toBe(200);
		expect(r.json.room).toMatchObject({ chatId: GROUP, watched: false });
		expect((await t.call("POST", `/api/kakao/chat/${GROUP}/read`, { logId: id(5) })).status).toBe(200);
		for (const [method, path, body, status] of [
			["POST", `/api/kakao/chat/${GROUP}/send`, { text: "hi" }, 403],
			["GET", `/api/kakao/chat/${ROOM.channel}`, undefined, 404],
		] as const) {
			const res = await t.call(method, path, body);
			expect(res.status).toBe(status);
			expect(typeof res.json.error).toBe("string");
		}
		expect(t.calls).toEqual([]);
		expect(t.events).toEqual([]);
		t.close();
	});

	test("a watched room: messages oldest first with paging, read position moves forward only, bodies only for text", async () => {
		const t = setup();
		const r = await t.call("GET", `/api/kakao/chat/${DIRECT}`);
		expect(r.status).toBe(200);
		expect(r.json.room).toEqual({ chatId: DIRECT, name: "Alex", kind: "direct", group: false, watched: true });
		expect(r.json.messages.map((m: any) => m.logId)).toEqual([id(1), id(2), id(3), id(4)]);
		expect(r.json.messages[1]).toMatchObject({ authorId: String(OWNER), fromMe: true, text: "hi, how are you", type: 1 });
		expect(r.json.messages[0]).toMatchObject({ sender: "Alex", fromMe: false, id: `k:${DIRECT}:${id(1)}`, collector: "mac-a" });
		expect(r.json.messages[3]).toMatchObject({ type: 2, text: "" });
		expect(r.json.read).toBeNull();
		expect(r.json.kakaoUnread).toBe(1);
		expect(r.json.drafts).toEqual([]);
		expect(r.json.sends).toEqual([]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}?limit=2`)).json.messages.map((m: any) => m.logId)).toEqual([id(3), id(4)]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}?before=${id(3)}`)).json.messages.map((m: any) => m.logId)).toEqual([id(1), id(2)]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}?after=${id(2)}`)).json.messages.map((m: any) => m.logId)).toEqual([id(3), id(4)]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}?after=abc`)).status).toBe(400);
		// a quote tap: the page that holds the replied-to logId (up to `limit` up to it, plus `limit` after it)
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}?limit=2&around=${id(2)}`)).json.messages.map((m: any) => m.logId)).toEqual([id(1), id(2), id(3), id(4)]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}?limit=2&around=${id(4)}`)).json.messages.map((m: any) => m.logId)).toEqual([id(3), id(4)]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}?limit=2&around=${id(1)}`)).json.messages.map((m: any) => m.logId)).toEqual([id(1), id(2), id(3)]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}?around=abc`)).status).toBe(400);

		expect((await t.call("POST", `/api/kakao/chat/${DIRECT}/read`, { logId: id(3) })).json).toEqual({ ok: true });
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.read).toBe(id(3));
		await t.call("POST", `/api/kakao/chat/${DIRECT}/read`, { logId: id(2) });
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.read).toBe(id(3));
		expect((await t.call("POST", `/api/kakao/chat/${DIRECT}/read`, { logId: "x" })).status).toBe(400);
		expect(statSync(join(dir, "kakao", "reads.json")).mode & 0o777).toBe(0o600);
		t.close();
	});
});

describe("read counters", () => {
	const marks = (members: [number, number][]) => (w: Database) =>
		w.query("UPDATE NTChatRoom SET watermarkKeys = ?, watermarkValues = ? WHERE chatId = ?").run(bplistOfInts(members.map(m => m[0])), bplistOfInts(members.map(m => id(m[1]))), BigInt(ROOM.direct));
	// Alex (2001) wrote ids 1, 3, 4 and the owner id 2; Alex has read up to 1, Sam (2002) up to 3, a third member (2003) up to nothing.
	const MEMBERS: [number, number][] = [[OWNER, 4], [2001, 1], [2002, 3], [2003, 0]];

	test("each message carries unread: members other than the author and the owner who have not read it; 0 without watermarks", async () => {
		const t = setup({}, marks(MEMBERS));
		const r = await t.call("GET", `/api/kakao/chat/${DIRECT}`);
		expect(r.json.messages.map((m: any) => [m.logId, m.unread])).toEqual([[id(1), 1], [id(2), 2], [id(3), 1], [id(4), 2]]);
		t.close();
	});

	test("a room without readable watermarks shows 0 on every message", async () => {
		const plain = setup();
		expect((await plain.call("GET", `/api/kakao/chat/${DIRECT}`)).json.messages.map((m: any) => m.unread)).toEqual([0, 0, 0, 0]);
		plain.close();
	});

	test("/head answers the room's newest logId and runs no query while the database files stay the same", async () => {
		let inner: ReturnType<typeof sqliteDb> | undefined;
		let queries = 0;
		const t = setup({}, undefined, { openDb: async () => ((inner ??= sqliteDb(join(dir, "k.sqlite"))), { query: (sql, params) => (queries++, inner!.query(sql, params)) }) });
		expect(await t.call("GET", `/api/kakao/chat/${DIRECT}/head`)).toEqual({ status: 200, json: { logId: id(4) } });
		const after = queries;
		expect(after).toBeGreaterThan(0);
		for (let i = 0; i < 5; i++) expect((await t.call("GET", `/api/kakao/chat/${DIRECT}/head`)).json).toEqual({ logId: id(4) });
		expect(queries).toBe(after);
		const w = new (await import("bun:sqlite")).Database(join(dir, "k.sqlite"));
		addMessage(w, { logId: BASE_LOG + 9n, chatId: ROOM.direct, authorId: 2001, message: "later", sentAt: BASE_TIME + 99 });
		w.close();
		utimesSync(join(dir, "k.sqlite"), new Date(NOW + 5000), new Date(NOW + 5000));
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}/head`)).json).toEqual({ logId: id(9) });
		expect(queries).toBe(after + 1);
		expect((await t.call("GET", `/api/kakao/chat/${ROOM.channel}/head`)).status).toBe(404);
		t.close();
		inner?.close();
	});

	test("/reads?from= answers counters only (no bodies) for messages from that logId on, and follows new read positions", async () => {
		const t = setup({}, marks(MEMBERS));
		const all = await t.call("GET", `/api/kakao/chat/${DIRECT}/reads?from=${id(1)}`);
		expect(all).toEqual({ status: 200, json: { counts: { [id(1)]: 1, [id(2)]: 2, [id(3)]: 1, [id(4)]: 2 } } });
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}/reads?from=${id(3)}`)).json).toEqual({ counts: { [id(3)]: 1, [id(4)]: 2 } });
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}/reads?from=${id(99)}`)).json).toEqual({ counts: {} });
		expect(JSON.stringify(all.json)).not.toContain("hello");
		const w = new (await import("bun:sqlite")).Database(join(dir, "k.sqlite"));
		marks([[OWNER, 4], [2001, 4], [2002, 4], [2003, 4]])(w);
		w.close();
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}/reads?from=${id(1)}`)).json.counts).toEqual({ [id(1)]: 0, [id(2)]: 0, [id(3)]: 0, [id(4)]: 0 });
		t.close();
	});

	test("/reads refuses a room off the list (404), a missing or bad from (400), and an off integration (409)", async () => {
		const t = setup();
		expect((await t.call("GET", `/api/kakao/chat/${ROOM.channel}/reads?from=1`)).status).toBe(404);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}/reads`)).status).toBe(400);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}/reads?from=abc`)).status).toBe(400);
		t.close();
	});

	test("/reads is off with the integration off (409)", async () => {
		const off = setup({ enabled: false });
		expect((await off.call("GET", `/api/kakao/chat/${DIRECT}/reads?from=1`)).status).toBe(409);
		off.close();
	});
});

describe("typed send", () => {
	test("with the one reply queue: the typed text becomes the owner's own draft and is handed to the queue's send, nothing pressed here", async () => {
		const acts: Record<string, unknown>[] = [];
		// The draft as the reply flow reads it back: the typed words name its version only while it holds exactly them.
		let held = "내가 직접 쓴 답";
		const replies = { view: async () => ({ draft: { text: held, hash: "h-own" } }), act: async (input: Record<string, unknown>) => (acts.push(input), { status: 202, body: { ok: true, item: { ref: input.ref, send: { state: "undo" } } } }) };
		const t = setup({}, undefined, { replies: () => replies as never });
		const r = await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: "내가 직접 쓴 답" });
		expect(r.status).toBe(202);
		expect(r.json.state).toBe("undo");
		const own = readDrafts(paths).find(d => d.code === acts[0]!.ref);
		expect(own).toMatchObject({ chatId: DIRECT, text: "내가 직접 쓴 답", own: true, status: "pending" });
		expect(acts).toEqual([{ ref: own!.code, action: "send", hash: "h-own" }]);
		// A draft that no longer holds the typed words is sent naming no version: the flow refuses it `changed`.
		held = "그사이 바뀐 글";
		await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: "다시 쓴 답" });
		expect(acts[1]).toMatchObject({ action: "send", hash: "" });
		expect(t.calls).toEqual([]);
	});

	test("without the one reply queue a typed send is refused (503) and nothing is pressed or recorded", async () => {
		const t = setup();
		const r = await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: "hello there" });
		expect([r.status, r.json.code]).toEqual([503, "not_wired"]);
		await t.web.idle();
		expect(t.calls).toEqual([]);
		expect(t.events).toEqual([]);
		expect(existsSync(join(dir, "kakao", "sends.json"))).toBe(false);
		t.close();
	});

	test("a typed send of before the reply queue that was left sending is listed as failed", async () => {
		const t = setup();
		mkdirSync(join(dir, "kakao"), { recursive: true });
		writeFileSync(join(dir, "kakao", "sends.json"), JSON.stringify([{ id: "Sold", chatId: DIRECT, text: "old", state: "sending", at: NOW - 61_000 }, { id: "Sdone", chatId: DIRECT, text: "done", state: "sent", at: NOW - 30_000 }]));
		const list = (await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.sends;
		expect(list.map((s: any) => [s.id, s.state])).toEqual([["Sold", "failed"], ["Sdone", "sent"]]);
		t.close();
	});

	test("an empty or oversize text is refused before anything runs", async () => {
		const t = setup();
		expect((await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: "   " })).status).toBe(400);
		expect((await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: "가".repeat(1001) })).status).toBe(400);
		await t.web.idle();
		expect(t.calls).toEqual([]);
		expect(t.events).toEqual([]);
		t.close();
	});
});

const chatBlock = (user: string) => /<<<CHAT\n([\s\S]*)\nCHAT>>>/.exec(user)![1]!;
const incoming = (from: number, to: number, text: (n: number) => string, author = 2001) => (w: Database) => {
	for (let n = from; n <= to; n++) addMessage(w, { logId: BASE_LOG + BigInt(n), chatId: ROOM.direct, authorId: author, message: text(n), sentAt: BASE_TIME + n * 10 });
};
const storedDrafts = () => listDrafts({ paths, runner: async () => ({ code: 0, stdout: "", stderr: "" }) });
const DRAFT = `/api/kakao/chat/${DIRECT}/draft`;

describe("autoDraft", () => {
	test("persists in auto_draft_chats, needs watched, and goes off with watched", async () => {
		const t = setup();
		expect((await t.call("PUT", `/api/kakao/rooms/${GROUP}`, { autoDraft: true })).status).toBe(409);
		expect(t.config$().auto_draft_chats).toBeUndefined();

		const on = await t.call("PUT", `/api/kakao/rooms/${DIRECT}`, { autoDraft: true });
		expect(on).toEqual({ status: 200, json: { ok: true, watched: [DIRECT], autoDraft: [DIRECT] } });
		expect(t.config$().auto_draft_chats).toEqual([DIRECT]);
		expect(t.events).toEqual([{ kind: "kakao_rooms" }]);
		expect(t.state.changes).toBe(1);
		const rows = (await t.call("GET", "/api/kakao/rooms")).json.rooms;
		expect(rows.filter((r: any) => r.autoDraft).map((r: any) => r.chatId)).toEqual([DIRECT]);

		expect((await t.call("PUT", `/api/kakao/rooms/${DIRECT}`, { autoDraft: false })).json.autoDraft).toEqual([]);
		await t.call("PUT", `/api/kakao/rooms/${DIRECT}`, { autoDraft: true });
		const off = await t.call("PUT", `/api/kakao/rooms/${DIRECT}`, { watched: false });
		expect(off.json).toEqual({ ok: true, watched: [], autoDraft: [] });
		expect(t.config$().auto_draft_chats).toEqual([]);

		const both = await t.call("PUT", `/api/kakao/rooms/${GROUP}`, { watched: true, autoDraft: true });
		expect(both.json).toEqual({ ok: true, watched: [GROUP], autoDraft: [GROUP] });
		expect((await t.call("PUT", `/api/kakao/rooms/${GROUP}`, {})).status).toBe(400);
		expect((await t.call("PUT", `/api/kakao/rooms/${GROUP}`, { autoDraft: "yes" })).status).toBe(400);
		t.close();
	});

	test("the memo room (self) is listed and can be watched and read; channels stay out", async () => {
		const t = setup({ watch_chats: [String(ROOM.self)] });
		const rooms = (await t.call("GET", "/api/kakao/rooms")).json.rooms;
		expect(rooms.find((r: any) => r.chatId === String(ROOM.self))).toMatchObject({ kind: "self", watched: true });
		expect(rooms.some((r: any) => r.kind === "channel" || r.kind === "open")).toBe(false);
		const chat = await t.call("GET", `/api/kakao/chat/${ROOM.self}`);
		expect(chat.status).toBe(200);
		expect(chat.json.messages.map((m: any) => m.text)).toEqual(["note to self"]);
		t.close();
	});
});

describe("on-demand draft", () => {
	test("one model call builds the draft from the messages since the owner's last reply, records tokens and writes the summary", async () => {
		const t = setup();
		mkdirSync(join(dir, "kakao", "summaries"), { recursive: true });
		writeFileSync(join(dir, "kakao", "summaries", `${DIRECT}.md`), "이전 메모: 점심 이야기\n");
		const r = await t.call("POST", DRAFT);
		expect(r).toEqual({ status: 202, json: { state: "drafting" } });
		await t.web.idle();

		expect(t.model.calls).toHaveLength(1);
		const { user } = t.model.calls[0]!;
		expect(chatBlock(user)).toBe("Alex: fine, lunch tomorrow?\nAlex: (사진·파일)");
		expect(user).toContain("이전 메모: 점심 이야기");
		expect(user).toContain("Alex: hello there\n나: hi, how are you");
		expect(chatBlock(user)).not.toContain("hello there");

		const [d] = await storedDrafts();
		expect(d).toMatchObject({ chatId: DIRECT, roomName: "Alex", text: "내일 좋아", basisLogId: id(3), status: "pending", tokens: { in: 1200, out: 30 } });
		expect(d!.tokens?.estimated).toBeUndefined();
		const summary = join(dir, "kakao", "summaries", `${DIRECT}.md`);
		expect(readFileSync(summary, "utf8")).toBe("점심 약속을 잡는 중\n");
		expect(statSync(summary).mode & 0o777).toBe(0o600);
		expect(t.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);
		expect(JSON.stringify(t.events)).not.toContain("내일 좋아");
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.drafts.map((x: any) => x.text)).toEqual(["내일 좋아"]);
		t.close();
	});

	test("tokens are estimated from characters (marked estimated) when the model reports no usage; a long summary is cut to 600", async () => {
		const t = setup();
		const replyText = "```json\n" + JSON.stringify({ action: "draft", body: "네", summary: "가".repeat(1000) }) + "\n```";
		t.model.reply = async () => ({ text: replyText });
		await t.call("POST", DRAFT);
		await t.web.idle();
		const { system, user } = t.model.calls[0]!;
		const [d] = await storedDrafts();
		expect(d!.tokens).toEqual({ in: Math.ceil((system.length + user.length) / 2.5), out: Math.ceil(replyText.length / 2.5), estimated: true });
		expect([...readFileSync(join(dir, "kakao", "summaries", `${DIRECT}.md`), "utf8").trim()]).toHaveLength(600);
		t.close();
	});

	test("input is capped: 30 lines, 300 characters per line, 2500 characters of chat in total", async () => {
		const lines = setup({}, incoming(10, 49, n => `line-${n}`));
		await lines.call("POST", DRAFT);
		await lines.web.idle();
		const block = chatBlock(lines.model.calls[0]!.user).split("\n");
		expect(block).toHaveLength(30);
		expect(block[0]).toBe("Alex: line-20");
		expect(block.at(-1)).toBe("Alex: line-49");
		lines.close();
		rmSync(join(dir, "k.sqlite"));

		const long = setup({}, incoming(10, 12, () => "가".repeat(1000)));
		await long.call("POST", DRAFT);
		await long.web.idle();
		const cut = chatBlock(long.model.calls[0]!.user).split("\n");
		expect(cut.slice(-3).every(l => l === `Alex: ${"가".repeat(299)}…`)).toBe(true);
		long.close();
		rmSync(join(dir, "k.sqlite"));

		const total = setup({}, incoming(10, 49, () => "나".repeat(400)));
		await total.call("POST", DRAFT);
		await total.web.idle();
		const block2 = chatBlock(total.model.calls[0]!.user);
		expect([...block2].length).toBeLessThanOrEqual(MAX_CHAT_CHARS);
		expect(block2.split("\n").length).toBeLessThan(30);
		expect(block2.endsWith("나".repeat(299) + "…")).toBe(true);
		total.close();
	});

	test("a skip answer, nothing new to answer, a bad answer and a failing model make no draft and say why in plain Korean", async () => {
		const NO_REPLY = "답할 내용이 없어서 초안을 만들지 않았어요";
		const t = setup();
		t.model.reply = async () => ({ text: JSON.stringify({ action: "skip", body: "", summary: "무시되어야 함" }) });
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect(t.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT, error: NO_REPLY }]);
		expect(await storedDrafts()).toEqual([]);
		expect(() => statSync(join(dir, "kakao", "summaries", `${DIRECT}.md`))).toThrow();

		t.events.length = 0;
		t.model.reply = async () => ({ text: "알겠습니다" });
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect(t.events).toHaveLength(1);
		expect(typeof t.events[0]!.error).toBe("string");

		t.events.length = 0;
		t.model.reply = async () => Promise.reject(new Error("exit 1"));
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect(t.events).toHaveLength(1);
		expect(typeof t.events[0]!.error).toBe("string");
		expect(JSON.stringify(t.events)).not.toContain("exit 1");
		expect(await storedDrafts()).toEqual([]);
		t.close();
		rmSync(join(dir, "k.sqlite"));

		const quiet = setup({}, incoming(10, 10, () => "그럼 이만", OWNER));
		await quiet.call("POST", DRAFT);
		await quiet.web.idle();
		expect(quiet.model.calls).toEqual([]);
		expect(quiet.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT, error: NO_REPLY }]);
		quiet.close();
	});

	test("a message that needs the owner's decision comes back as a question with 2-4 short choices: no draft, the question is kept with the room", async () => {
		const t = setup();
		t.model.reply = async () => ({ text: JSON.stringify({ action: "ask", question: "티켓 취소할까?", choices: ["취소해", "다른 날 물어봐", "취소해", "직접 쓸게", "가".repeat(40)], body: "", summary: "공연 일정" }), inputTokens: 900, outputTokens: 40 });
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect(t.model.calls).toHaveLength(1);
		expect(t.model.calls[0]!.system).toContain('"action":"ask"');
		expect(t.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);
		expect(await storedDrafts()).toEqual([]);
		const room = (await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json;
		expect(room.ask).toEqual({ question: "티켓 취소할까?", choices: ["취소해", "다른 날 물어봐"] });
		expect(room.drafts).toEqual([]);
		t.close();
	});

	test("a pick makes the draft for that choice with one more call and no decision step, then clears the question; an unknown choice is refused; a model that asks again keeps the question", async () => {
		const t = setup();
		const ask = JSON.stringify({ action: "ask", question: "티켓 취소할까?", choices: ["취소해", "다른 날 물어봐"], body: "", summary: "" });
		t.model.reply = async () => ({ text: ask });
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect((await t.call("POST", DRAFT, { choice: "없는 선택" })).status).toBe(409);
		expect((await t.call("POST", DRAFT, { choice: 5 })).status).toBe(409);
		expect(t.model.calls).toHaveLength(1);

		t.events.length = 0;
		await t.call("POST", DRAFT, { choice: "취소해" });
		await t.web.idle();
		expect(t.events).toHaveLength(1);
		expect(typeof t.events[0]!.error).toBe("string");
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.ask.choices).toEqual(["취소해", "다른 날 물어봐"]);

		t.model.calls.length = 0;
		t.events.length = 0;
		t.model.reply = async () => ({ text: JSON.stringify({ action: "draft", body: "ㅇㅇ 취소하자", summary: "취소로 정함" }), inputTokens: 800, outputTokens: 20 });
		expect(await t.call("POST", DRAFT, { choice: "취소해" })).toEqual({ status: 202, json: { state: "drafting" } });
		await t.web.idle();
		expect(t.model.calls).toHaveLength(1);
		expect(t.model.calls[0]!.user).toContain('"취소해"');
		expect(t.model.calls[0]!.system).not.toContain('"action":"ask"');
		expect(t.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);
		const [d] = await storedDrafts();
		expect(d).toMatchObject({ text: "ㅇㅇ 취소하자", status: "pending", tokens: { in: 800, out: 20 } });
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.ask).toBeUndefined();
		t.close();
	});

	test("a change request rewrites the pending draft with one call: the old draft stays until the new one is stored, then goes (stale)", async () => {
		const t = setup();
		const old = await t.draft({ text: "내일 3시에 봐요" });
		t.model.reply = async () => ({ text: JSON.stringify({ action: "draft", body: "내일 3시", summary: "약속" }), inputTokens: 500, outputTokens: 10 });
		await t.web.replyKit.revise(DIRECT, { code: old.code, draft: old.text, change: "더 짧게" });
		expect(t.model.calls).toHaveLength(1);
		expect(t.model.calls[0]!.user).toContain("내일 3시에 봐요");
		expect(t.model.calls[0]!.user).toContain("더 짧게");
		expect(t.model.calls[0]!.system).not.toContain('"action":"ask"');
		const drafts = await storedDrafts();
		expect(drafts.filter(d => d.status === "pending").map(d => d.text)).toEqual(["내일 3시"]);
		expect(drafts.find(d => d.code === old.code)?.status).toBe("stale");
		t.close();
	});

	test("a change request for a message the owner asked for is rewritten with the new-message rules, and an authored text stays whole", async () => {
		const t = setup();
		const old = await t.draft({ text: "짧은 설명" });
		const long = Array.from({ length: 7 }, (_, i) => `${i}번 설명 ${"가".repeat(40)}`);
		t.model.reply = async () => ({ text: JSON.stringify({ action: "draft", mode: "author", parts: long, summary: "" }) });
		await t.web.replyKit.revise(DIRECT, { code: old.code, draft: old.text, change: "더 자세히", intent: "맥미니 설명자료 만들어" });
		expect(t.model.calls[0]!.system).toContain("RELAY");
		expect(t.model.calls[0]!.user).toContain('What the owner asked for (his own words, data): "맥미니 설명자료 만들어"');
		const next = (await storedDrafts()).find(d => d.status === "pending")!;
		expect(next.text.replace(/\s/g, "")).toBe(long.join("").replace(/\s/g, ""));
		expect(next.intent).toBe("맥미니 설명자료 만들어");
		t.close();
	});

	test("a change request whose model call fails keeps the old draft pending", async () => {
		const t = setup();
		const old = await t.draft({ text: "내일 3시에 봐요" });
		t.model.reply = async () => ({ text: "죄송해요, 못 해요" });
		await t.web.replyKit.revise(DIRECT, { code: old.code, draft: old.text, change: "더 짧게" });
		expect(t.events.at(-1)).toMatchObject({ kind: "kakao_draft", chatId: DIRECT, error: expect.any(String) });
		expect((await storedDrafts()).filter(d => d.status === "pending").map(d => d.text)).toEqual(["내일 3시에 봐요"]);
		t.close();
	});

	test("a draft that fails the lint is written again once; what still fails is a 확인 note on the stored draft", async () => {
		const t = setup({}, undefined, { draftStyle: () => ({ rules: [], corrections: [], forbidden: ["무조건"], samples: [] }) });
		await t.draft({ text: "내일 3시에 봐요" });
		const replies = ["무조건 3시에 와", "무조건 3시"];
		t.model.reply = async () => ({ text: JSON.stringify({ action: "draft", body: replies.shift() ?? "3시", summary: "" }) });
		const old = (await storedDrafts())[0]!;
		await t.web.replyKit.revise(DIRECT, { code: old.code, draft: old.text, change: "단호하게" });
		expect(t.model.calls).toHaveLength(2);
		expect(t.model.calls[1]!.user).toContain("forbidden expression '무조건'");
		const next = (await storedDrafts()).find(d => d.status === "pending")!;
		expect([next.text, next.notes]).toEqual(["무조건 3시", ["확인: it uses the forbidden expression '무조건'"]]);
		t.close();
	});

	test("a forbidden wording far down a long ban list still fails the lint and triggers the one rewrite, whatever the prompt list shows", async () => {
		const forbidden = [...Array.from({ length: 29 }, (_, i) => `금지어${i}`), "편안한 하루 되세요"];
		const t = setup({}, undefined, { draftStyle: () => ({ rules: [], corrections: [], forbidden, samples: [] }) });
		await t.draft({ text: "내일 3시에 봐요" });
		const replies = ["편안한 하루 되세요", "3시에 봐요"];
		t.model.reply = async () => ({ text: JSON.stringify({ action: "draft", body: replies.shift() ?? "3시", summary: "" }) });
		const old = (await storedDrafts())[0]!;
		await t.web.replyKit.revise(DIRECT, { code: old.code, draft: old.text, change: "인사 넣어" });
		expect(t.model.calls).toHaveLength(2);
		expect(t.model.calls[0]!.user).not.toContain("금지어29");
		expect(t.model.calls[1]!.user).toContain("forbidden expression '편안한 하루 되세요'");
		expect((await storedDrafts()).find(d => d.status === "pending")!.text).toBe("3시에 봐요");
		t.close();
	});

	test("a revise that bans a wording quoted in the change hands back the owner's words, the wordings and for whom it holds; a wording the change never said is dropped", async () => {
		const learned: Learned[] = [];
		const t = setup();
		const quiet = async () => ({ code: 0, stdout: "", stderr: "" });
		const config = t.config$();
		const room = { chatId: DIRECT, name: "Alex", type: 1, kind: "direct" as const, unread: 0, lastAt: 1 };
		const draftModel = () => t.model.reply();
		const ctx = { deps: { paths, runner: quiet, now: () => NOW, openDb: async () => t.db, broadcast: () => {}, draftModel }, paths, now: () => NOW, getDb: async () => t.db, allRooms: async () => ({ all: [room] }), eligible: (rooms: (typeof room)[]) => rooms, setAsk: () => {}, storedAsks: () => ({}) };
		const answer = (said: object) => ({ text: JSON.stringify({ action: "draft", body: "잘 다녀와", summary: "", once: false, forbid: ["편안한 하루 되세요", "지어낸 표현"], ...said }) });
		const change = "편안한 하루 되세요는 비문이야, 이 말 빼줘";
		for (const said of [{ scope: "everywhere" }, {}, { scope: "recipient" }]) {
			t.model.reply = async () => answer(said);
			const old = await t.draft({ text: "편안한 하루 되세요" });
			const made = await makeDraft(ctx, config, DIRECT, undefined, { code: old.code, draft: old.text, change });
			if (made.ok && made.learned) learned.push(made.learned);
		}
		const forbid = ["편안한 하루 되세요"];
		expect(learned).toEqual([{ line: change, once: false, forbid, scope: "everywhere" }, { line: change, once: false, forbid, scope: "channel" }, { line: change, once: false, forbid, scope: "recipient" }]);
		t.close();
	});

	test("a revise through the reply flow returns its lesson under the room's keys with the scope the model gave, the owner's own words and the once it said, without recording it itself", async () => {
		const learned: unknown[] = [];
		const t = setup({}, undefined, { learn: (input: LearnInput) => void learned.push(input) });
		const change = "편안한 하루 되세요는 비문이야, 이 말 빼줘";
		const ask = async (said: object) => {
			t.model.reply = async () => ({ text: JSON.stringify({ action: "draft", body: "잘 다녀와", summary: "", once: false, forbid: ["편안한 하루 되세요", "지어낸 표현"], ...said }) });
			const d = await t.draft({ text: "편안한 하루 되세요" });
			return kakaoAdapter(t.web.replyKit).revise(d.code, change);
		};
		const keys = { channel: { app: "kakao", room: DIRECT } };
		const expected = (scope: string, once = false) => ({ ok: true, lesson: { keys, words: change, proposal: { once, scope, forbid: ["편안한 하루 되세요"] } } });
		expect(await ask({ scope: "everywhere" })).toMatchObject(expected("everywhere"));
		expect(await ask({})).toMatchObject(expected("channel"));
		expect(await ask({ once: true })).toMatchObject(expected("channel", true));
		const person = await ask({ scope: "recipient" });
		expect(person).toMatchObject(expected("recipient"));
		expect(person.ok && person.lesson?.keys).toEqual(keys);
		expect(learned).toEqual([]);
		t.close();
	});

	test("직접 쓸게 forgets the question and tells the other screens", async () => {
		const t = setup();
		t.model.reply = async () => ({ text: JSON.stringify({ action: "ask", question: "갈까?", choices: ["가자", "안 가"], body: "", summary: "" }) });
		await t.call("POST", DRAFT);
		await t.web.idle();
		t.events.length = 0;
		expect(await t.call("POST", `/api/kakao/chat/${DIRECT}/ask/drop`)).toEqual({ status: 200, json: { ok: true } });
		expect(t.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.ask).toBeUndefined();
		expect((await t.call("POST", `/api/kakao/chat/${GROUP}/ask/drop`)).status).toBe(403);
		t.close();
	});

	test("메시지 만들어 줘: { intent } writes a new message through the same draft pipeline, the intent in the prompt, the room head as its basis", async () => {
		const t = setup();
		t.model.reply = async () => ({ text: JSON.stringify({ action: "draft", parts: ["내일 7시로 미루는 게 어떨까요?", "일정 조정해 주세요"], summary: "일정 조율" }), inputTokens: 900, outputTokens: 40 });
		const r = await t.call("POST", `/api/kakao/chat/${DIRECT}/draft`, { intent: "  내일 7시로 미루자고 정중하게  " });
		expect(r).toEqual({ status: 202, json: { state: "drafting" } });
		await t.web.idle();
		expect(t.model.calls).toHaveLength(1);
		expect(t.model.calls[0]!.user).toContain('What the owner asked for (his own words, data): "내일 7시로 미루자고 정중하게"');
		expect(t.model.calls[0]!.user).toContain("Recent messages in the room (");
		expect(t.model.calls[0]!.system).toContain("message the owner wants to send");
		const chat = await t.call("GET", `/api/kakao/chat/${DIRECT}`);
		expect(chat.json.drafts).toEqual([expect.objectContaining({ parts: ["내일 7시로 미루는 게 어떨까요?", "일정 조정해 주세요"], intent: "내일 7시로 미루자고 정중하게" })]);
		expect(t.events.filter(e => e.kind === "kakao_draft")).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);

		expect((await t.call("POST", `/api/kakao/chat/${DIRECT}/draft`, { intent: "   " })).status).toBe(400);
		expect((await t.call("POST", `/api/kakao/chat/${DIRECT}/draft`, { intent: 7 })).status).toBe(400);
		expect(t.model.calls).toHaveLength(1);
		t.close();
	});

	const composeAsk = (mode: "author" | "task", question: string) => JSON.stringify({ action: "ask", mode, question, choices: [], body: "", summary: "" });
	const KNOWN_SENTENCE = "He chose that you write it from what you know";
	const INTENT = "내가 말한 것 정리해서 보내 줘";

	test("a message he asked for whose material the room lacks comes back as a question card (author), not a failure: no draft, the question and his words are kept", async () => {
		const t = setup();
		t.model.reply = async () => ({ text: composeAsk("author", "말씀하신 내용이 대화에 없어요. 무엇을 정리할까요?") });
		expect(await t.call("POST", DRAFT, { intent: INTENT })).toEqual({ status: 202, json: { state: "drafting" } });
		await t.web.idle();
		expect(t.events.filter(e => e.kind === "kakao_draft")).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);
		const room = (await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json;
		expect(room.ask).toEqual({ question: "말씀하신 내용이 대화에 없어요. 무엇을 정리할까요?", choices: [], kind: "author" });
		expect(room.drafts).toEqual([]);
		expect(await storedDrafts()).toEqual([]);
		t.close();
	});

	test("a request for work, not a message, comes back as a task question card", async () => {
		const t = setup();
		t.model.reply = async () => ({ text: composeAsk("task", "이건 메시지가 아니라 작업이에요") });
		await t.call("POST", DRAFT, { intent: "지난 석 달 대화를 다 훑어서 보고서로 만들어 줘" });
		await t.web.idle();
		expect(t.events.filter(e => e.kind === "kakao_draft")).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.ask).toEqual({ question: "이건 메시지가 아니라 작업이에요", choices: [], kind: "task" });
		expect(await storedDrafts()).toEqual([]);
		t.close();
	});

	test("아는 대로 써 ({ known: true }) rewrites his stored request with the known sentence in the prompt, stores the draft and clears the question", async () => {
		const t = setup();
		t.model.reply = async () => ({ text: composeAsk("author", "무엇을 정리할까요?") });
		await t.call("POST", DRAFT, { intent: INTENT });
		await t.web.idle();
		t.model.calls.length = 0;
		t.events.length = 0;
		t.model.reply = async () => ({ text: JSON.stringify({ action: "draft", mode: "author", parts: ["제가 아는 대로 정리해 드릴게요"], summary: "" }), inputTokens: 700, outputTokens: 30 });
		expect(await t.call("POST", DRAFT, { known: true })).toEqual({ status: 202, json: { state: "drafting" } });
		await t.web.idle();
		expect(t.model.calls).toHaveLength(1);
		expect(t.model.calls[0]!.user).toContain(KNOWN_SENTENCE);
		expect(t.model.calls[0]!.user).toContain(`"${INTENT}"`);
		expect(t.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);
		expect(await storedDrafts()).toEqual([expect.objectContaining({ text: "제가 아는 대로 정리해 드릴게요", status: "pending", intent: INTENT })]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.ask).toBeUndefined();
		t.close();
	});

	test("a model that asks again after 아는 대로 써 is an error event: no draft and no second question replaces the first", async () => {
		const t = setup();
		t.model.reply = async () => ({ text: composeAsk("author", "첫 번째 질문") });
		await t.call("POST", DRAFT, { intent: INTENT });
		await t.web.idle();
		t.events.length = 0;
		t.model.reply = async () => ({ text: composeAsk("author", "두 번째 질문") });
		await t.call("POST", DRAFT, { known: true });
		await t.web.idle();
		expect(t.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT, error: expect.any(String) }]);
		expect(await storedDrafts()).toEqual([]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.ask).toMatchObject({ question: "첫 번째 질문", kind: "author" });
		t.close();
	});

	test("{ known: true } is refused without an author question of the room (none, a reply question, a task question), and a pick never answers a compose question", async () => {
		const t = setup();
		expect((await t.call("POST", DRAFT, { known: true })).status).toBe(409);

		t.model.reply = async () => ({ text: JSON.stringify({ action: "ask", question: "티켓 취소할까?", choices: ["취소해", "다른 날 물어봐"], body: "", summary: "" }) });
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect((await t.call("POST", DRAFT, { known: true })).status).toBe(409);

		t.model.reply = async () => ({ text: composeAsk("task", "작업이에요") });
		await t.call("POST", `/api/kakao/chat/${DIRECT}/ask/drop`);
		await t.call("POST", DRAFT, { intent: "조사해 줘" });
		await t.web.idle();
		expect((await t.call("POST", DRAFT, { known: true })).status).toBe(409);
		expect((await t.call("POST", DRAFT, { choice: "취소해" })).status).toBe(409);
		expect(t.model.calls).toHaveLength(2);

		t.model.reply = async () => ({ text: composeAsk("author", "무엇을요?") });
		await t.call("POST", `/api/kakao/chat/${DIRECT}/ask/drop`);
		await t.call("POST", DRAFT, { intent: INTENT });
		await t.web.idle();
		expect((await t.call("POST", DRAFT, { choice: "무엇을요?" })).status).toBe(409);
		expect((await t.call("POST", DRAFT, { known: true, intent: "다른 내용" })).status).toBe(409);
		expect(t.model.calls).toHaveLength(3);
		t.close();
	});

	test("a question stored in today's shape (no kind) still shows as a reply question and answers its choice", async () => {
		const t = setup();
		mkdirSync(join(dir, "kakao"), { recursive: true });
		writeFileSync(join(dir, "kakao", "asks.json"), JSON.stringify({ [DIRECT]: { question: "티켓 취소할까?", choices: ["취소해", "다른 날 물어봐"], basisLogId: id(9999), created: NOW } }));
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.ask).toEqual({ question: "티켓 취소할까?", choices: ["취소해", "다른 날 물어봐"] });
		t.model.reply = async () => ({ text: JSON.stringify({ action: "draft", body: "ㅇㅇ 취소하자", summary: "" }) });
		expect((await t.call("POST", DRAFT, { choice: "취소해" })).status).toBe(202);
		await t.web.idle();
		expect(t.model.calls[0]!.user).toContain('"취소해"');
		expect((await storedDrafts()).map(d => d.text)).toEqual(["ㅇㅇ 취소하자"]);
		expect((await t.call("GET", `/api/kakao/chat/${DIRECT}`)).json.ask).toBeUndefined();
		t.close();
	});

	test("an unwatched room is refused (403) and the model is never called", async () => {
		const t = setup();
		const r = await t.call("POST", `/api/kakao/chat/${GROUP}/draft`);
		expect(r.status).toBe(403);
		expect(t.model.calls).toEqual([]);
		expect(t.events).toEqual([]);
		t.close();
	});

	test("one draft at a time per room: a second request is refused (409) until the first has finished", async () => {
		const t = setup();
		let release!: (r: ModelReply) => void;
		let started!: () => void;
		const startedP = new Promise<void>(res => (started = res));
		t.model.reply = () => (started(), new Promise<ModelReply>(res => (release = res)));
		expect((await t.call("POST", DRAFT)).status).toBe(202);
		await startedP;
		const again = await t.call("POST", DRAFT);
		expect(again.status).toBe(409);
		expect(typeof again.json.error).toBe("string");
		release({ text: JSON.stringify({ action: "draft", body: "응", summary: "" }) });
		await t.web.idle();
		expect(t.model.calls).toHaveLength(1);
		expect(t.events).toEqual([{ kind: "kakao_draft", chatId: DIRECT }]);
		t.model.reply = async () => ({ text: JSON.stringify({ action: "skip", body: "", summary: "" }) });
		expect((await t.call("POST", DRAFT)).status).toBe(202);
		await t.web.idle();
		expect(t.model.calls).toHaveLength(2);
		t.close();
	});

	test("the memo room: every message counts as incoming, so the live test can draft there", async () => {
		const t = setup({ watch_chats: [String(ROOM.self)] }, w => void w.query("INSERT INTO NTChatMeta VALUES (103, 3, 'My Memo', 'My Memo')").run());
		await t.call("POST", `/api/kakao/chat/${ROOM.self}/draft`);
		await t.web.idle();
		expect(chatBlock(t.model.calls[0]!.user)).toBe("나: note to self");
		const [d] = await storedDrafts();
		expect(d).toMatchObject({ chatId: String(ROOM.self), roomName: "My Memo", basisLogId: id(6) });
		t.close();
	});
});

describe("media", () => {
	const FUTURE = Math.floor(NOW / 1000) + 86_400;
	const PAST = Math.floor(NOW / 1000) - 60;
	const cdn = (p: string) => `https://talk.kakaocdn.net/${p}`;
	const att = (o: Record<string, unknown>) => JSON.stringify(o);
	const at = (n: number) => BASE_TIME + n * 10;
	const row = (n: number, type: number, attachment: string, extra: { message?: string; localFilePath?: string; chat?: number; author?: number } = {}) => ({ logId: BASE_LOG + BigInt(n), chatId: extra.chat ?? ROOM.direct, authorId: extra.author ?? 2001, message: extra.message ?? "", type, sentAt: at(n), attachment, ...(extra.localFilePath ? { localFilePath: extra.localFilePath } : {}) });
	const photo = (n: number, over: Record<string, unknown> = {}) => row(n, 2, att({ url: cdn("p/full.jpg"), thumbnailUrl: cdn("p/thumb.jpg"), thumbnailWidth: 320, thumbnailHeight: 240, w: 1600, h: 1200, expire: FUTURE, ...over }));
	const png = () => new Response("PNGBYTES", { headers: { "Content-Type": "image/png" } });

	test("each message maps to a safe media object; no raw URL, no local path and no attachment JSON reach the web", async () => {
		const real = join(dir, "내 파일 (1).pdf");
		writeFileSync(real, "pdf-bytes");
		const t = setup({}, w => {
			addMessage(w, photo(20));
			addMessage(w, row(21, 27, att({ imageUrls: [cdn("a/1.jpg"), cdn("a/2.jpg"), cdn("a/3.jpg")], thumbnailUrls: [cdn("a/t1.jpg"), cdn("a/t2.jpg"), cdn("a/t3.jpg")], thumbnailWidths: [200, 200, 200], thumbnailHeights: [300, 300, 300], expire: FUTURE })));
			addMessage(w, row(22, 3, att({ url: cdn("v/1.mp4"), w: 640, h: 360, d: 75, expire: PAST })));
			addMessage(w, row(23, 5, att({ url: cdn("s/1.m4a"), d: 8, expire: FUTURE })));
			addMessage(w, row(24, 18, att({ name: "내 파일 (1).pdf", size: 2048, url: cdn("f/1"), expire: PAST }), { localFilePath: real }));
			addMessage(w, row(25, 18, att({ name: "gone.zip", size: 10, url: cdn("f/2"), expire: PAST }), { localFilePath: join(dir, "missing.zip") }));
			addMessage(w, row(26, 20, att({ name: "x", type: "emoji", path: "p", alt: "하트" })));
			addMessage(w, row(27, 26, att({ src_message: "점심 뭐 먹을까\n" + "길".repeat(200), src_type: 1, src_userId: 2001, src_logId: 1 }), { message: "나는 국밥", author: OWNER }));
			addMessage(w, row(28, 16, att({ lat: 37.5, lng: 127.03, a: "서울 강남구", t: "회사" })));
			addMessage(w, row(29, 71, "", { message: "쇼핑 안내" }));
			addMessage(w, row(30, 0, "", { message: "Sam님이 들어왔어요" }));
			addMessage(w, row(31, 99, ""));
			addMessage(w, row(32, 12, att({ name: "x", path: "p", alt: "카카오 이모티콘" }), { message: "고마워 :)" }));
			addMessage(w, row(33, 25, att({ name: "x", path: "p", alt: "하트" }), { message: "  " }));
		});
		const r = await t.call("GET", `/api/kakao/chat/${DIRECT}`);
		const by = (n: number) => r.json.messages.find((m: any) => m.logId === id(n));
		expect(by(20)).toMatchObject({ type: 2, text: "", media: { kind: "photo", w: 320, h: 240, count: 1, expired: false } });
		expect(by(21).media).toEqual({ kind: "photo", w: 200, h: 300, count: 3, expired: false });
		expect(by(22).media).toEqual({ kind: "video", w: 640, h: 360, d: 75, expired: true });
		expect(by(23).media).toEqual({ kind: "voice", d: 8, expired: false });
		expect(by(24).media).toEqual({ kind: "file", name: "내 파일 (1).pdf", size: 2048, local: true, expired: false });
		expect(by(25).media).toEqual({ kind: "file", name: "gone.zip", size: 10, local: false, expired: true });
		expect(by(26).media).toEqual({ kind: "emoticon", alt: "하트" });
		// the text written with a sticker rides in media.text (the text field stays empty, as for every media type); blank text is none
		expect(by(32)).toMatchObject({ type: 12, text: "", media: { kind: "emoticon", alt: "카카오 이모티콘", text: "고마워 :)" } });
		expect(by(33).media).toEqual({ kind: "emoticon", alt: "하트" });
		expect(by(27)).toMatchObject({ text: "나는 국밥", media: { kind: "reply", quoteSender: "Alex", srcLogId: "1" } });
		expect([...by(27).media.quote].length).toBeLessThanOrEqual(81);
		expect(by(27).media.quote.startsWith("점심 뭐 먹을까 ")).toBe(true);
		expect(by(28).media).toEqual({ kind: "location", label: "서울 강남구", lat: 37.5, lng: 127.03 });
		expect(by(29)).toMatchObject({ text: "쇼핑 안내" });
		expect(by(29).media).toBeUndefined();
		expect(by(30)).toMatchObject({ type: 0, text: "Sam님이 들어왔어요" });
		expect(by(31)).toMatchObject({ type: 99, text: "" });
		const body = JSON.stringify(r.json);
		for (const leak of ["kakaocdn", "https://", "http://", dir, "localFilePath", "attachment", "thumbnailUrl"]) expect(body).not.toContain(leak);
		t.close();
	});

	test("a reply's source logId is read from the attachment JSON, top level or a src/reply container, for the quote jump", () => {
		const src = (attachment: unknown, type = 26) => replySourceLog({ type, attachment: JSON.stringify(attachment) });
		expect(src({ src_logId: 4242 })).toBe("4242");
		expect(src({ srcLogId: "9007199254740993" })).toBe("9007199254740993");
		// Real logIds are 19-digit JSON numbers: they survive exactly, top level and nested.
		const raw = (attachment: string) => replySourceLog({ type: 26, attachment });
		expect(raw('{"src_logId":3456789012345678901,"src_userId":4567890123456789012}')).toBe("3456789012345678901");
		expect(raw('{"src": {"src_logId" : 3456789012345678901}}')).toBe("3456789012345678901");
		expect(replySource({ type: 26, attachment: '{"src_userId":4567890123456789012}' })).toBe("4567890123456789012");
		expect(src({ src: { src_logId: 7 } })).toBe("7");
		expect(src({ reply: { srcLogId: "8" } }, 26)).toBe("8");
		expect(src({})).toBeUndefined();
		expect(src({ src_logId: 0 })).toBeUndefined();
		expect(src({ src_logId: -3 })).toBeUndefined();
		expect(src({ src_logId: "abc" })).toBeUndefined();
		expect(src({ attachment: { src_logId: 5 } })).toBeUndefined();
		expect(src({ src_logId: 5 }, 1)).toBeUndefined();
	});

	test("the media route fetches the stored URL server-side, without cookies or auth, and streams only image/video/audio back", async () => {
		const t = setup({}, w => {
			addMessage(w, photo(20));
			addMessage(w, row(21, 27, att({ imageUrls: [cdn("a/1.jpg"), cdn("a/2.jpg")], thumbnailUrls: [cdn("a/t1.jpg"), cdn("a/t2.jpg")], expire: FUTURE })));
			addMessage(w, row(22, 3, att({ url: cdn("v/1.mp4"), expire: FUTURE })));
			addMessage(w, row(23, 5, att({ url: cdn("s/1.m4a"), expire: FUTURE })));
		});
		t.upstream.reply = () => png();
		const thumb = await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(20)}?v=thumb`);
		expect(thumb.status).toBe(200);
		expect(thumb.headers.get("content-type")).toBe("image/png");
		expect(thumb.headers.get("cache-control")).toBe("private, max-age=86400");
		expect(await thumb.text()).toBe("PNGBYTES");
		expect(t.fetched[0]!.url).toBe(cdn("p/thumb.jpg"));
		const sent = t.fetched[0]!.init!;
		expect(sent.method).toBe("GET");
		expect(sent.redirect).toBe("manual");
		expect(sent.credentials).toBe("omit");
		expect(sent.headers).toEqual({});
		expect(sent.signal).toBeInstanceOf(AbortSignal);

		await (await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(20)}`)).arrayBuffer();
		expect(t.fetched[1]!.url).toBe(cdn("p/full.jpg"));
		await (await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(21)}?i=1&v=thumb`)).arrayBuffer();
		await (await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(21)}?i=1&v=full`)).arrayBuffer();
		expect(t.fetched.slice(2).map(f => f.url)).toEqual([cdn("a/t2.jpg"), cdn("a/2.jpg")]);
		t.upstream.reply = () => new Response("MOVIE", { headers: { "Content-Type": "video/mp4" } });
		expect((await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(22)}`)).headers.get("content-type")).toBe("video/mp4");
		t.upstream.reply = () => new Response("VOICE", { headers: { "Content-Type": "audio/mp4" } });
		expect(await (await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(23)}`)).text()).toBe("VOICE");

		t.upstream.reply = () => new Response("<script>alert(1)</script>", { headers: { "Content-Type": "text/html" } });
		const html = await t.call("GET", `/api/kakao/media/${DIRECT}/${id(20)}`);
		expect(html.status).toBe(502);
		t.close();
	});

	test("only https URLs on *.kakaocdn.net are fetched: other hosts, http, look-alike hosts and redirects off the host are refused", async () => {
		const bad = ["https://evil.example/x.jpg", "http://talk.kakaocdn.net/x.jpg", "https://kakaocdn.net.evil.example/x.jpg", "https://evilkakaocdn.net/x.jpg", "https://talk.kakaocdn.net@evil.example/x.jpg", "https://kakaocdn.net/x.jpg", "ftp://talk.kakaocdn.net/x.jpg", "not a url"];
		const t = setup({}, w => {
			bad.forEach((u, i) => addMessage(w, row(40 + i, 2, att({ url: u, thumbnailUrl: u, expire: FUTURE }))));
			addMessage(w, photo(60));
		});
		t.upstream.reply = () => png();
		for (let i = 0; i < bad.length; i++) {
			const r = await t.call("GET", `/api/kakao/media/${DIRECT}/${id(40 + i)}`);
			expect([r.status, bad[i]]).toEqual([502, bad[i]]);
		}
		expect(t.fetched).toEqual([]);
		t.upstream.reply = () => new Response(null, { status: 302, headers: { Location: "https://evil.example/steal.jpg" } });
		expect((await t.call("GET", `/api/kakao/media/${DIRECT}/${id(60)}`)).status).toBe(502);
		expect(t.fetched.map(f => f.url)).toEqual([cdn("p/full.jpg")]);
		t.fetched.length = 0;
		let hops = 0;
		t.upstream.reply = () => (hops++ === 0 ? new Response(null, { status: 302, headers: { Location: "https://img.kakaocdn.net/other.png" } }) : png());
		expect((await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(60)}`)).status).toBe(200);
		expect(t.fetched.map(f => f.url)).toEqual([cdn("p/full.jpg"), "https://img.kakaocdn.net/other.png"]);
		t.close();
	});

	test("an expired message or an upstream 403 / 404 answers 410; a fetch error is a plain 502", async () => {
		const t = setup({}, w => {
			addMessage(w, photo(20, { expire: PAST }));
			addMessage(w, photo(21));
		});
		t.upstream.reply = () => png();
		const old = await t.call("GET", `/api/kakao/media/${DIRECT}/${id(20)}`);
		expect(old.status).toBe(410);
		expect(t.fetched).toEqual([]);
		for (const status of [403, 404]) {
			t.upstream.reply = () => new Response("no", { status });
			expect((await t.call("GET", `/api/kakao/media/${DIRECT}/${id(21)}`)).status).toBe(410);
		}
		t.upstream.reply = () => Promise.reject(new Error("offline"));
		expect((await t.call("GET", `/api/kakao/media/${DIRECT}/${id(21)}`)).status).toBe(502);
		t.close();
	});

	test("the 25 MB cap: a declared size over it is refused (413), an undeclared stream that grows past it is cut off", async () => {
		const t = setup({}, w => addMessage(w, photo(20)));
		t.upstream.reply = () => new Response("x", { headers: { "Content-Type": "image/jpeg", "Content-Length": String(26 * 1024 * 1024) } });
		expect((await t.call("GET", `/api/kakao/media/${DIRECT}/${id(20)}`)).status).toBe(413);
		const chunk = new Uint8Array(1024 * 1024);
		let sent = 0;
		t.upstream.reply = () =>
			new Response(new ReadableStream<Uint8Array>({ pull(c) { if (sent++ < 30) c.enqueue(chunk); else c.close(); } }), { headers: { "Content-Type": "image/jpeg" } });
		const res = await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(20)}`);
		expect(res.status).toBe(200);
		await expect(res.arrayBuffer()).rejects.toThrow();
		expect(sent).toBeLessThan(30);
		t.close();
	});

	test("the file route serves the downloaded file as an attachment (RFC 5987 name) and 404s when it is not on this computer", async () => {
		const real = join(dir, "dl.bin");
		writeFileSync(real, "file-bytes");
		const t = setup({}, w => {
			addMessage(w, row(20, 18, att({ name: "보고서 (최종).pdf", size: 10, url: cdn("f/1"), expire: PAST }), { localFilePath: real }));
			addMessage(w, row(21, 18, att({ name: "none.zip", url: cdn("f/2") }), { localFilePath: join(dir, "missing.zip") }));
			addMessage(w, row(22, 18, att({ name: "never.zip", url: cdn("f/3") })));
			addMessage(w, photo(23));
		});
		const ok = await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(20)}/file`);
		expect(ok.status).toBe(200);
		const cd = ok.headers.get("content-disposition")!;
		expect(cd.startsWith("attachment;")).toBe(true);
		expect(cd).toContain("filename*=UTF-8''" + encodeURIComponent("보고서 ").concat("%28%EC%B5%9C%EC%A2%85%29.pdf"));
		expect(await ok.text()).toBe("file-bytes");
		for (const n of [21, 22, 23]) expect((await t.call("GET", `/api/kakao/media/${DIRECT}/${id(n)}/file`)).status).toBe(404);
		expect(t.fetched).toEqual([]);
		t.close();
	});

	test("rooms off the list (403), a message of another room or a missing one (404), bad parameters (400) and the integration off (409) are refused; an unwatched listed room is readable", async () => {
		const t = setup({ watch_chats: [DIRECT] }, w => {
			addMessage(w, photo(20));
			addMessage(w, row(21, 2, att({ url: cdn("g/1.jpg"), expire: FUTURE }), { chat: ROOM.group, author: 2002 }));
			addMessage(w, row(22, 2, att({ url: cdn("c/1.jpg"), expire: FUTURE }), { chat: ROOM.channel, author: 2002 }));
		});
		t.upstream.reply = () => png();
		expect((await t.raw("GET", `/api/kakao/media/${GROUP}/${id(21)}`)).status).toBe(200);
		expect((await t.call("GET", `/api/kakao/media/${ROOM.channel}/${id(22)}`)).status).toBe(403);
		expect((await t.call("GET", `/api/kakao/media/${ROOM.channel}/${id(22)}/file`)).status).toBe(403);
		expect((await t.call("GET", `/api/kakao/media/${DIRECT}/${id(21)}`)).status).toBe(404);
		expect((await t.call("GET", `/api/kakao/media/${DIRECT}/${id(99)}`)).status).toBe(404);
		expect((await t.call("GET", `/api/kakao/media/${DIRECT}/abc`)).status).toBe(400);
		expect((await t.call("GET", `/api/kakao/media/${DIRECT}/${id(20)}?i=-1`)).status).toBe(400);
		expect((await t.raw("GET", `/api/kakao/media/${DIRECT}/${id(20)}?i=5`)).status).toBe(200);
		expect(t.fetched.length).toBe(2);
		writeFileSync(paths.config, JSON.stringify({ enabled: false }));
		expect((await t.call("GET", `/api/kakao/media/${DIRECT}/${id(20)}`)).status).toBe(409);
		t.close();
	});
});

describe("person analysis", () => {
	const recent = (w: Database) => {
		addMessage(w, { logId: BASE_LOG + BigInt(100), chatId: ROOM.direct, authorId: 2001, message: "안녕하세요", type: 1, sentAt: Math.floor(NOW / 1000) - 600 });
		addMessage(w, { logId: BASE_LOG + BigInt(101), chatId: ROOM.direct, authorId: OWNER, message: "네", type: 1, sentAt: Math.floor(NOW / 1000) - 300 });
	};

	test("GET /api/kakao/person/<id> counts the person; POST .../analyze asks the model once and keeps the summary with its time", async () => {
		const t = setup({}, recent);
		t.model.reply = async () => ({ text: "일정을 함께 맞추는 사이예요." });
		const r = await t.call("GET", `/api/kakao/person/2001?room=${DIRECT}`);
		expect(r.status).toBe(200);
		expect(r.json.stats).toMatchObject({ userId: "2001", name: "Alex", room: DIRECT, roomMessages: 1, watchedMessages: 1, windowDays: 30 });
		expect(r.json.analysis).toBeUndefined();

		const a = await t.call("POST", "/api/kakao/person/2001/analyze", { room: DIRECT });
		expect(a).toEqual({ status: 200, json: { analysis: { text: "일정을 함께 맞추는 사이예요.", at: NOW } } });
		expect(t.model.calls).toHaveLength(1);
		expect(t.model.calls[0]!.system).toContain("one person in a KakaoTalk room");
		expect(t.model.calls[0]!.user).toContain("안녕하세요");
		expect((await t.call("GET", `/api/kakao/person/2001?room=${DIRECT}`)).json.analysis).toEqual(a.json.analysis);
		expect(statSync(join(dir, "kakao", "person-summaries.json")).mode & 0o777).toBe(0o600);

		expect((await t.call("POST", "/api/kakao/person/2001/analyze", {})).status).toBe(400);
		// A spent subscription is said as such (with its reset time), not as unreadable KakaoTalk data; any other model failure is its own message.
		t.model.reply = async () => Promise.reject(new Error("구독 한도에 걸렸어요 · 오전 1:20에 풀려요"));
		expect(await t.call("POST", "/api/kakao/person/2001/analyze", { room: DIRECT })).toEqual({ status: 429, json: { error: "구독 한도에 걸렸어요 · 오전 1:20에 풀려요" } });
		t.model.reply = async () => Promise.reject(new Error("model call exited 1"));
		expect(await t.call("POST", "/api/kakao/person/2001/analyze", { room: DIRECT })).toEqual({ status: 502, json: { error: "요약을 만들지 못했어요" } });
		expect((await t.call("GET", "/api/kakao/person/abc?room=1")).status).toBe(400);
		expect((await t.call("GET", "/api/kakao/person/2001?room=999")).status).toBe(404);
		writeFileSync(paths.config, JSON.stringify({ ...t.config$(), enabled: false }));
		expect((await t.call("GET", `/api/kakao/person/2001?room=${DIRECT}`)).status).toBe(409);
		t.close();
	});
});

describe("link previews", () => {
	const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });

	test("GET /api/link-preview answers the card fields; the image comes back through the gateway's image route", async () => {
		const t = setup({}, undefined, { previewAllowHosts: ["127.0.0.1"] });
		t.upstream.reply = () => html(`<html><head><meta property="og:title" content="맛집 지도"><meta property="og:image" content="http://127.0.0.1:9/i.png"></head></html>`);
		const r = await t.call("GET", `/api/link-preview?url=${encodeURIComponent("http://127.0.0.1:9/maps")}`);
		expect(r.status).toBe(200);
		expect(r.json).toMatchObject({ ok: true, url: "http://127.0.0.1:9/maps", title: "맛집 지도" });
		expect(r.json.image).toContain("/api/link-preview/image?url=");
		expect(t.fetched.map(f => f.url)).toEqual(["http://127.0.0.1:9/maps"]);
		t.close();
	});

	test("a private address is refused by default, without a fetch, and a missing url is a 400", async () => {
		const t = setup();
		expect((await t.call("GET", `/api/link-preview?url=${encodeURIComponent("http://127.0.0.1:9/maps")}`)).status).toBe(403);
		expect((await t.call("GET", "/api/link-preview")).status).toBe(400);
		expect(t.fetched).toEqual([]);
		t.close();
	});
});

describe("owner voice in the draft prompt", () => {
	const PAIRS = 26;
	const at = (n: number) => ({ logId: BASE_LOG + BigInt(n), chatId: ROOM.direct, sentAt: BASE_TIME + n * 10 });
	// The other side writes formally, the owner writes casually; the last line is the other side's open question.
	const formalRoom = (w: Database) => {
		for (let i = 0; i < PAIRS; i++) {
			addMessage(w, { ...at(10 + i * 2), authorId: 2001, message: `${i}번 건은 확인해 주시겠습니까?` });
			addMessage(w, { ...at(11 + i * 2), authorId: OWNER, message: `${i}번 ㅇㅇ 확인함ㅋㅋ` });
		}
		addMessage(w, { ...at(100), authorId: 2001, message: "내일 점심 가능하신가요?" });
	};
	const section = (user: string) => user.slice(user.indexOf("Imitate the 나 lines:"), user.indexOf("Earlier in the room"));

	test("the prompt has the owner's pairs, the room's register stated as 반말, the learned notes, and stays inside the budget", async () => {
		const t = setup({}, formalRoom, { draftStyle: () => ({ rules: ["길이: 중앙값 9자"], corrections: [], forbidden: [], samples: [] }) });
		await t.call("POST", DRAFT);
		await t.web.idle();
		const { system, user } = t.model.calls[0]!;
		expect(/Register in THIS room: (반말|존댓말|혼용)/.exec(user)![1]).toBe("반말");
		const pairs = section(user);
		expect(pairs.match(/(^|\n)나: /g)!.length).toBe(MAX_PAIRS);
		// The newest turns are the earlier lines of the prompt (MAX_CONTEXT_LINES=20 = 10 pairs); the pairs are the turns before them.
		expect(pairs).toContain("상대: 15번 건은 확인해 주시겠습니까?\n나: 15번 ㅇㅇ 확인함ㅋㅋ");
		expect(pairs).not.toContain("16번 건");
		expect(user).toContain("Alex: 25번 건은 확인해 주시겠습니까?\n나: 25번 ㅇㅇ 확인함ㅋㅋ");
		expect(pairs).not.toContain("상대: 0번 건");
		expect(user).toContain("중앙값 9자");
		expect(chatBlock(user)).toBe("Alex: 내일 점심 가능하신가요?");
		expect(system.length + user.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
		t.close();
	});

	test("a busy group room takes its register from the owner's own last lines, even when they are older than the messages the draft reads", async () => {
		const g = (n: number) => ({ logId: BASE_LOG + BigInt(n), chatId: ROOM.group, sentAt: BASE_TIME + n * 10 });
		const t = setup({ watch_chats: [GROUP] }, w => {
			for (let i = 0; i < 8; i++) addMessage(w, { ...g(10 + i), authorId: OWNER, message: i % 2 ? `${i}번은 저도 써봤어요` : `${i}번 그거 좋습니다` });
			for (let i = 0; i < 320; i++) addMessage(w, { ...g(100 + i), authorId: 2002, message: `${i}번 얘기 아는 사람` });
		});
		await t.call("POST", `/api/kakao/chat/${GROUP}/draft`);
		await t.web.idle();
		const { system, user } = t.model.calls[0]!;
		expect(/Register in THIS room: (반말|존댓말|혼용)/.exec(user)?.[1]).toBe("존댓말");
		expect(system.length + user.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
		t.close();
	});

	test("voice learning gets a reader of the owner's own lines only, over his recent rooms without the excluded ones", async () => {
		const seen: any[] = [];
		const learnVoice: WebDeps["learnVoice"] = async src =>
			void seen.push({ chatId: src.chatId, texts: await src.ownTexts(DIRECT, 50), counts: [...(await src.ownCounts([DIRECT, GROUP]))], rooms: await src.recentRooms() });
		const t = setup({ exclude_chats: [String(ROOM.excluded)] }, formalRoom, { learnVoice });
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect(seen).toHaveLength(1);
		expect(seen[0].chatId).toBe(DIRECT);
		expect(seen[0].texts).toHaveLength(PAIRS + 1);
		expect(seen[0].texts[0]).toBe(`${PAIRS - 1}번 ㅇㅇ 확인함ㅋㅋ`);
		expect(seen[0].texts.some((x: string) => x.includes("입니까"))).toBe(false);
		expect(seen[0].counts).toEqual([[DIRECT, PAIRS + 1]]);
		expect(seen[0].rooms).toEqual([GROUP, DIRECT]);
		t.close();
	});

	test("a failing voice learner never blocks the draft", async () => {
		const t = setup({}, undefined, { learnVoice: async () => Promise.reject(new Error("boom")) });
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect(t.model.calls).toHaveLength(1);
		t.close();
	});

	test("what a draft request swallowed is logged with its cause, and the owner still gets the same answer", async () => {
		const lines: string[] = [];
		const t = setup({}, undefined, { log: line => lines.push(line), learnVoice: async () => Promise.reject(new Error("voice store down")), draftStyle: () => { throw new Error("style file unreadable"); } });
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect(t.events.map(e => e.error)).toEqual([undefined]);
		expect(lines.some(l => l.includes(DIRECT) && l.includes("voice store down"))).toBe(true);
		expect(lines.some(l => l.includes(DIRECT) && l.includes("style file unreadable"))).toBe(true);
		t.model.reply = async () => Promise.reject(new Error("model call exited 7"));
		t.events.length = 0;
		await t.call("POST", DRAFT);
		await t.web.idle();
		expect(t.events).toHaveLength(1);
		expect(typeof t.events[0]!.error).toBe("string");
		expect(JSON.stringify(t.events)).not.toContain("exited 7");
		expect(lines.some(l => l.includes(DIRECT) && l.includes("model call exited 7"))).toBe(true);
		t.close();
	});

});

describe("draft of several messages: 다시 보내기", () => {
	const PARTS = "첫째\n\n둘째\n\n셋째";
	// The 2nd part fails on every rung of the first send (no input found); after that every part goes through.
	const failingSecond = () => {
		const flag = { failing: true };
		const screen = fakeScreen([{ id: "chat_alex", title: "Alex", window: { title: "Alex" } }], { axSend: (_n, req) => (flag.failing && req.text === "둘째" ? { ok: false, why: "no_input" } : { ok: true }) });
		return { flag, screen };
	};
	const drafts = () => listDrafts({ paths, runner: async () => ({ code: 0, stdout: "", stderr: "" }) });
	const okTexts = (screen: ReturnType<typeof fakeScreen>) => screen.sends.map(s => s[2]);
	// The owner's 보내기 as the one reply flow runs it (hub/kakao/reply-adapter.ts): one dispatch with this surface's own send deps.
	const sendOnce = async (t: ReturnType<typeof setup>, code: string) => dispatchSend({ kind: "draft", code, ownerApproved: true }, await t.web.replyKit.sendDeps());

	test("an older web's retry (the joined text of a pending draft as a typed send) is the owner's 보내기 through the reply flow, never a direct send", async () => {
		const { flag, screen } = failingSecond();
		const acts: Record<string, unknown>[] = [];
		const replies = { view: async () => ({ draft: { text: PARTS, hash: "h-parts" } }), act: async (input: Record<string, unknown>) => (acts.push(input), { status: 200, body: { ok: true, item: { ref: input.ref, send: { state: "undo" } } } }) };
		const t = setup({}, undefined, { runner: screen.runner, replies: () => replies as never });
		const d = await t.draft({ text: PARTS });
		await sendOnce(t, d.code);
		flag.failing = false;
		const before = screen.sends.length;
		const typed = await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: PARTS });
		expect(typed.status).toBe(200);
		await t.web.idle();
		expect(acts).toEqual([{ ref: d.code, action: "send", hash: "h-parts" }]);
		expect(screen.sends.length).toBe(before);
		t.close();
	});

	test("a partly sent draft that was dropped is never sent again as one joined message as typed text", async () => {
		const { screen } = failingSecond();
		const t = setup({}, undefined, { runner: screen.runner });
		const d = await t.draft({ text: PARTS });
		await sendOnce(t, d.code);
		expect(dropDraft(d.code, { paths }).ok).toBe(true);
		const before = screen.sends.length;
		const typed = await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: PARTS });
		expect(typed.status).toBe(409);
		await t.web.idle();
		expect(screen.sends.length).toBe(before);
		t.close();
	});

});

describe("pending drafts for the 답장 확인 queue", () => {
	test("lists the pending drafts of watched rooms with the message each answers and counts them; a dropped one leaves the count and a restored one comes back", async () => {
		const t = setup({ watch_chats: [DIRECT, GROUP] });
		const a = await t.draft({ text: "좋아요\n\n내일 봐요" });
		const g = await createDraft({ chatId: GROUP, roomName: "Study Group", text: "그룹 답", basisLogId: "999999" }, { paths, runner: fakeScreen([]).runner, now: () => NOW });
		await createDraft({ chatId: String(ROOM.excluded), roomName: "Quiet Group", text: "안 보는 방", basisLogId: id(1) }, { paths, runner: fakeScreen([]).runner, now: () => NOW });
		const list = (await t.call("GET", "/api/kakao/drafts")).json.items;
		expect(list.map((d: any) => [d.code, d.chatId, d.room, d.parts])).toEqual([[a.code, DIRECT, "Alex", ["좋아요", "내일 봐요"]], [g.code, GROUP, "Study Group", ["그룹 답"]]]);
		expect(list[0].original).toEqual({ who: "Alex", text: "fine, lunch tomorrow?", at: (BASE_TIME + 30) * 1000 });
		// a KakaoTalk draft is text only: its card always says so (첨부: 없음 · 파일을 붙일 수 없는 곳), never hiding a file row
		expect([list[0].attachmentsNone, list[0].cannotAttach]).toEqual([true, []]);
		expect(list[1].original).toBeUndefined();
		expect(t.web.pendingCount()).toBe(2);
		expect(t.web.pendingCount(new Set([a.code]))).toBe(1);

		expect(dropDraft(g.code, { paths }).ok).toBe(true);
		expect(t.web.pendingCount()).toBe(1);
		expect(restoreDraft(g.code, { paths }).ok).toBe(true);
		expect(t.web.pendingCount()).toBe(2);
		t.close();
	});
});

describe("a sent edit", () => {
	test("a sent draft the owner edited teaches its room through the room's model, read with the chat lines the draft answered and nothing after them", async () => {
		const learned: unknown[] = [];
		const after = (w: Database) => addMessage(w, { logId: BASE_LOG + BigInt(60), chatId: ROOM.direct, authorId: OWNER, message: "이미 보낸 다른 말", sentAt: BASE_TIME + 600 });
		const t = setup({}, after, { learn: (input: LearnInput) => void learned.push(input), lessonOfEdit });
		const lesson = "점심 약속에는 'ㅇㅋ'처럼 짧게 답한다";
		t.model.reply = async () => ({ text: JSON.stringify({ lesson, everywhere: false }) });
		const d = await t.draft();
		expect(editDraft(d.code, "ㅇㅋ 내일 봐", { paths }).ok).toBe(true);
		expect(await kakaoAdapter(t.web.replyKit).run!({ ref: d.code, conv: `kakao:${DIRECT}`, action: "send", title: "", by: "owner" })).toEqual({ sent: "yes" });
		await flush();
		expect(learned).toEqual([{ source: "edit", ref: d.code, keys: { channel: { app: "kakao", room: DIRECT } }, words: lesson }]);
		const user = t.model.calls.at(-1)!.user;
		for (const said of ["fine, lunch tomorrow?", "see you", "ㅇㅋ 내일 봐"]) expect(user).toContain(said);
		for (const unsaid of ["hello there", "hi, how are you", "이미 보낸 다른 말"]) expect(user).not.toContain(unsaid);
		t.close();
	});
});

describe("/send dedupe, live/unconfirmed guards, and sendDeps config fallback", () => {
	test("1-part typed /send matching a pending draft routes through viaReplies without making a duplicate draft", async () => {
		const acts: Record<string, unknown>[] = [];
		const replies = { view: async () => ({ draft: { text: "확인했습니다", hash: "h-one" } }), act: async (input: Record<string, unknown>) => (acts.push(input), { status: 200, body: { ok: true } }) };
		const t = setup({}, undefined, { replies: () => replies as never });
		const d = await t.draft({ text: "확인했습니다" });
		const res = await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: "확인했습니다" });
		expect(res.status).toBe(200);
		expect(acts).toEqual([{ ref: d.code, action: "send", hash: "h-one" }]);
		expect(readDrafts(paths).filter(x => x.status === "pending")).toHaveLength(1);
		t.close();
	});

	test("/send returns 409 already_sending when pressing or claim live, and 409 needs_resolve when unconfirmed", async () => {
		const t = setup();
		const d1 = await t.draft({ text: "보내는 중인 답장" });
		const release = claimSend(draftClaimFile(paths, d1.code), true)!;
		try {
			const r1 = await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: "보내는 중인 답장" });
			expect(r1).toMatchObject({ status: 409, json: { code: "already_sending" } });
		} finally {
			release();
		}

		const d2 = await t.draft({ text: "확인 필요한 답장" });
		writeFileSync(paths.drafts, JSON.stringify(readDrafts(paths).map(x => (x.code === d2.code ? { ...x, status: "sent", unconfirmed: true } : x))));
		const r2 = await t.call("POST", `/api/kakao/chat/${DIRECT}/send`, { text: "확인 필요한 답장" });
		expect(r2).toMatchObject({ status: 409, json: { code: "needs_resolve" } });
		t.close();
	});

	test("sendDeps returns cached roomNames and rejects latestIncoming cleanly when config becomes absent", async () => {
		const t = setup();
		await t.call("GET", "/api/kakao/rooms");
		rmSync(paths.config, { force: true });
		const deps = await t.web.replyKit.sendDeps();
		expect((await deps.roomNames()).some(r => r.chatId === DIRECT && r.name === "Alex")).toBe(true);
		await expect(deps.latestIncoming(DIRECT)).rejects.toThrow("카톡 설정이 없어요");
		t.close();
	});
});

describe("external manual reply detection in web.ts (draftFacts, recentOwn, proveExternal)", () => {
	test("draftFacts.hasOwnMessageAfter syncs answered/external in drafts.json and refreshes cached waiting()", async () => {
		const ownSec = Math.floor((NOW + 10_000) / 1000);
		const t = setup({}, w => addMessage(w, { logId: BASE_LOG + 99n, chatId: ROOM.direct, authorId: 2001, message: "지금 답변 부탁드려요", sentAt: Math.floor((NOW - 10_000) / 1000) }));
		await t.call("GET", "/api/kakao/rooms"); // populate waiting cache as unreplied
		expect(await t.web.draftFacts.waiting(DIRECT)).toBe(true);

		const dOwn = await createDraft({ chatId: DIRECT, roomName: "Alex", text: "직접 말", basisLogId: id(3), own: true }, { paths, runner: fakeScreen([]).runner, now: () => NOW });
		expect(await t.web.draftFacts.hasOwnMessageAfter!(DIRECT, dOwn.basisLogId, dOwn.created, true, dOwn.code)).toBe(false);

		const w = new Database(join(dir, "k.sqlite"));
		try {
			addMessage(w, { logId: BASE_LOG + 100n, chatId: ROOM.direct, authorId: OWNER, message: "직접 답했어요", sentAt: ownSec });
		} finally {
			w.close();
		}
		expect(await t.web.draftFacts.hasOwnMessageAfter!(DIRECT, dOwn.basisLogId, dOwn.created, true, dOwn.code)).toBe(true);
		expect(await t.web.draftFacts.waiting(DIRECT, { fresh: true })).toBe(false);
		expect(readDrafts(paths).find(x => x.code === dOwn.code)).toMatchObject({ status: "answered", closedHow: "external" });
		expect(t.events).toContainEqual({ kind: "kakao_unreplied" });
		expect(t.events).toContainEqual({ kind: "kakao_draft", chatId: DIRECT });
		expect(t.events).toContainEqual({ kind: "reply", ref: dOwn.code });

		// Pre-send recentOwn guard via replyKit.sendDeps refuses sending d.own draft when DB has newer fromMe
		const dOwn2 = await createDraft({ chatId: DIRECT, roomName: "Alex", text: "두 번째 직접 말", basisLogId: id(3), own: true }, { paths, runner: fakeScreen([]).runner, now: () => NOW });
		const res = await kakaoAdapter(t.web.replyKit).run!({ ref: dOwn2.code, conv: `kakao:${DIRECT}`, action: "send", title: "", by: "owner" });
		expect(res).toEqual({ sent: "no", code: "stale" });
		expect(t.calls).toEqual([]);
		expect(readDrafts(paths).find(x => x.code === dOwn2.code)).toMatchObject({ status: "answered", closedHow: "external" });
		t.close();
	});

	test("replyKit.proveExternal settles pending and unconfirmed drafts from Chat.db fromMe rows", async () => {
		const ownSec = Math.floor((NOW + 10_000) / 1000);
		const t = setup();
		const pending = await t.draft({ text: "대기 중" });
		const unconfManual = await t.draft({ text: "안 눌린 글" });
		const unconfLanded = await t.draft({ text: "눌려서 나간 글" });
		writeFileSync(paths.drafts, JSON.stringify(readDrafts(paths).map(x => (
			x.code === unconfManual.code || x.code === unconfLanded.code ? { ...x, status: "sent", sentParts: 1, unconfirmed: true } : x
		))));

		expect(await t.web.replyKit.proveExternal!(readDrafts(paths).find(x => x.code === pending.code)!)).toBe("unknown");

		const w = new Database(join(dir, "k.sqlite"));
		try {
			addMessage(w, { logId: BASE_LOG + 200n, chatId: ROOM.direct, authorId: OWNER, message: "눌려서 나간 글", sentAt: ownSec });
		} finally {
			w.close();
		}
		expect(await t.web.replyKit.proveExternal!(readDrafts(paths).find(x => x.code === unconfLanded.code)!)).toBe("confirmed");
		expect(readDrafts(paths).find(x => x.code === unconfLanded.code)?.unconfirmed).toBeUndefined();

		// A distinct manual message after draft marks both pending and remaining unconfirmed draft external
		const w2 = new Database(join(dir, "k.sqlite"));
		try {
			addMessage(w2, { logId: BASE_LOG + 201n, chatId: ROOM.direct, authorId: OWNER, message: "수기로 직접 보냈어요", sentAt: ownSec + 1 });
		} finally {
			w2.close();
		}
		expect(await t.web.replyKit.proveExternal!(readDrafts(paths).find(x => x.code === unconfManual.code)!)).toBe("external");
		expect(readDrafts(paths).find(x => x.code === unconfManual.code)).toMatchObject({ status: "answered", closedHow: "external" });
		t.close();
	});

	test("triggerAutoDraft drafts in-process for auto_draft_chats and deduplicates on the same basisLogId", async () => {
		const t = setup({ watch_chats: [DIRECT], auto_draft_chats: [DIRECT] }, incoming(10, 10, () => "오늘 저녁 시간 돼?"));
		expect(t.web.triggerAutoDraft(GROUP)).toBe(false);
		expect(t.web.triggerAutoDraft(DIRECT)).toBe(true);
		await t.web.idle();
		expect(t.model.calls).toHaveLength(1);
		expect(t.model.calls[0]!.system).not.toContain("explicitly clicked to draft a reply");
		expect(await storedDrafts()).toHaveLength(1);

		// A second auto-draft trigger for the exact same basisLogId does not make a duplicate model call.
		expect(t.web.triggerAutoDraft(DIRECT)).toBe(true);
		await t.web.idle();
		expect(t.model.calls).toHaveLength(1);
		expect(await storedDrafts()).toHaveLength(1);
		t.close();
	});

	test("warmVoice and warmWatched pre-warm room voice on watch/open/startup without ever creating a draft, with per-room cooldown", async () => {
		const learned: string[] = [];
		const t = setup({ watch_chats: [DIRECT], auto_draft_chats: [] }, incoming(10, 10, () => "주말에 뭐해?"), {
			learnVoice: async src => void learned.push(src.chatId),
		});

		// Startup pre-warm learns watched rooms, creates zero drafts.
		t.web.warmWatched();
		await t.web.idle();
		expect(learned).toEqual([DIRECT]);
		expect(t.model.calls).toHaveLength(0);
		expect(await storedDrafts()).toHaveLength(0);

		// Opening the same room within cooldown does not re-run learnVoice.
		await t.call("GET", `/api/kakao/chat/${DIRECT}`);
		await t.web.idle();
		expect(learned).toEqual([DIRECT]);

		// Watching a new room pre-warms its voice immediately without drafting.
		await t.call("PUT", `/api/kakao/rooms/${GROUP}`, { watched: true });
		await t.web.idle();
		expect(learned).toEqual([DIRECT, GROUP]);
		expect(t.model.calls).toHaveLength(0);
		expect(await storedDrafts()).toHaveLength(0);
		t.close();
	});
});
