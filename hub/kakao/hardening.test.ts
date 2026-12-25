import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sqliteDb } from "./db.ts";
import { addMessage, BASE_LOG, makeFixtureDb, OWNER, ROOM } from "./fixture.ts";
import { kakaoAdapter } from "./reply-adapter.ts";
import { createDraft, draftClaimFile, readDrafts } from "./send.ts";
import { claimSend } from "../draft-claim.ts";
import { type KakaoConfig, kakaoPaths } from "./types.ts";
import { createKakaoWeb } from "./web.ts";

const NOW = Date.parse("2026-10-23T00:00:00.000Z");
const DIRECT = String(ROOM.direct);
let dir: string;
let paths: ReturnType<typeof kakaoPaths>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "kk-hardening-"));
	paths = kakaoPaths(dir, dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setupDb(fill?: (db: ReturnType<typeof makeFixtureDb>) => void) {
	const dbPath = join(dir, "k.sqlite");
	const fx = makeFixtureDb(dbPath);
	fill?.(fx);
	fx.close();
	const cfg: KakaoConfig = { enabled: true, dbPath, userId: OWNER, watch_chats: [DIRECT] };
	mkdirSync(dirname(paths.config), { recursive: true });
	writeFileSync(paths.config, JSON.stringify(cfg));
	return sqliteDb(dbPath);
}

test("P0-4: proveExternal returns external only when closeExternal actually closed the draft", async () => {
	const db = setupDb(fx => {
		addMessage(fx, { chatId: ROOM.direct, logId: BASE_LOG + 200n, authorId: OWNER, message: "직접 답했어요", sentAt: Math.floor((NOW + 5_000) / 1000) });
	});
	const d = await createDraft(
		{ chatId: DIRECT, roomName: "Alex", text: "답장", basisLogId: String(BASE_LOG + 1n) },
		{ paths, runner: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => NOW },
	);
	const web = createKakaoWeb({
		paths,
		runner: async () => ({ code: 0, stdout: "", stderr: "" }),
		now: () => NOW + 10_000,
		openDb: async () => db,
		broadcast: () => {},
	});
	const rel = claimSend(draftClaimFile(paths, d.code), true)!;
	try {
		expect(await web.replyKit.proveExternal(d)).toBe("unknown");
		expect(readDrafts(paths).find(x => x.code === d.code)?.status).toBe("pending");
	} finally {
		rel();
	}
	expect(await web.replyKit.proveExternal(d)).toBe("external");
	expect(readDrafts(paths).find(x => x.code === d.code)?.status).toBe("answered");
});

test("P1-8: waveRoom cancels undo sends, refuses 409 already_sending, drops room drafts, and kakaoAdapter.list hides waved rooms", async () => {
	const db = setupDb();
	const d1 = await createDraft(
		{ chatId: DIRECT, roomName: "Alex", text: "초안1", basisLogId: String(BASE_LOG + 1n) },
		{ paths, runner: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => NOW },
	);
	const cancelled: string[] = [];
	let state: "undo" | "sending" | undefined = "sending";
	const fakeReplies = (() => ({
		sendState: (ref: string) => (ref === d1.code ? state : undefined),
		cancel: (ref: string) => (cancelled.push(ref), "cancelled" as const),
		forget: () => false,
	})) as never;
	const web = createKakaoWeb({
		paths,
		runner: async () => ({ code: 0, stdout: "", stderr: "" }),
		now: () => NOW + 5_000,
		openDb: async () => db,
		broadcast: () => {},
		replies: fakeReplies,
	});
	const url = new URL(`http://hub.test/api/kakao/chat/${DIRECT}/no-reply`);
	const blocked = await web.route(new Request(url, { method: "POST" }), url, ["api", "kakao", "chat", DIRECT, "no-reply"], false);
	expect(blocked!.status).toBe(409);
	expect(await blocked!.json()).toMatchObject({ ok: false, code: "already_sending" });
	expect(readDrafts(paths).find(x => x.code === d1.code)?.status).toBe("pending");

	state = "undo";
	const ok = await web.route(new Request(url, { method: "POST" }), url, ["api", "kakao", "chat", DIRECT, "no-reply"], false);
	expect(ok!.status).toBe(200);
	expect(cancelled).toEqual([d1.code]);
	expect(readDrafts(paths).find(x => x.code === d1.code)?.status).toBe("dropped");

	const d2 = await createDraft(
		{ chatId: DIRECT, roomName: "Alex", text: "이전 기준 초안", basisLogId: String(BASE_LOG + 1n) },
		{ paths, runner: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => NOW + 6_000 },
	);
	const d3 = await createDraft(
		{ chatId: DIRECT, roomName: "Alex", text: "새 기준 초안", basisLogId: String(BASE_LOG + 999n) },
		{ paths, runner: async () => ({ code: 0, stdout: "", stderr: "" }), now: () => NOW + 7_000 },
	);
	const adapter = kakaoAdapter({ paths });
	const listed = (await adapter.list()).map(x => x.ref);
	expect(listed).not.toContain(d2.code);
	expect(listed).toContain(d3.code);
});
