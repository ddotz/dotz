import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendSealed } from "../approval-seal.ts";
import { parseDecisions } from "../choices.ts";
import { approvalHash, SPENT_REFUSED } from "../draft-approval.ts";
import { answerChatDrafts, approval, confirmSent, createDraft, draftBlock, draftClaimFile, editDraft, forgetWarm, kakaoView, listDrafts, readDrafts, sendDraft, sendText, type Draft } from "./send.ts";
import { claimSend } from "../draft-claim.ts";
import { KAKAO_BUNDLE, kakaoPaths, type Runner } from "./types.ts";
import { type FakeRow, fakeScreen } from "./ui.fixture.ts";

const T0 = Date.parse("2026-10-22T00:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
let dir: string;
let paths: ReturnType<typeof kakaoPaths>;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "kk-send-"));
	paths = kakaoPaths(dir, dir);
	mkdirSync(join(dir, "kakao"), { recursive: true });
	forgetWarm();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const add = (file: string, e: Record<string, unknown>) => appendFileSync(file, `${JSON.stringify(e)}\n`);
const owner = (sec: number, e: Record<string, unknown> = {}) => appendSealed(paths.inbox, { ts: at(sec), kind: "message", source: "web", channel: "web", author: "me", text: "", ...e });
const ask = (sec: number, d: Draft, target = "web") => add(paths.outbox, { ts: at(sec), kind: "out", source: "orchestrator", target, text: draftBlock(d), reply_to: null });
// A pick names the version the card showed: the draft as stored now (its approvalHash, the one the queue's cards carry).
const pick = (d: Draft, label: string, n = 1) => ({ picks: [{ q: `카톡 답장 보낼까요? (${d.code})`, n, label, hash: approvalHash(kakaoView(d, readDrafts(paths))) }] });

// A fake KakaoTalk screen: every room of the tests is one list row whose window shows its own title. `calls` are the sends only.
const row = (title: string, window: FakeRow["window"] = { title }): FakeRow => ({ id: `chat_${title}`, title, window });
const ROWS = ["스터디방", "스터디", "가나", "가", "나", "다"].map(t => row(t));
function fakeKmsg(front = "com.example.Editor", rows: FakeRow[] = ROWS) {
	const s = fakeScreen(rows, { front });
	return { calls: s.sends, focus: s.focus, runner: s.runner };
}

const base = { chatId: "100", roomName: "스터디방", text: "내일 7시에 봐요", basisLogId: "500" };
const make = (over: Partial<typeof base> = {}) => createDraft({ ...base, ...over }, { paths, runner: fakeKmsg().runner, now: () => T0 });
const sender = (k: ReturnType<typeof fakeKmsg>, latest: string | undefined = "500") => ({ paths, runner: k.runner, now: () => T0 + 60_000, latestIncoming: async () => latest });

test("without the owner's approval nothing is sent and kmsg is never run", async () => {
	const d = await make();
	const k = fakeKmsg();
	const r = await sendDraft(d.code, sender(k));
	expect(r.ok).toBe(false);
	expect(r.reason).toBeTruthy();
	expect(k.calls).toHaveLength(0);
	expect(await approval(d.code, sender(k))).toBe(false);
	expect((await sendDraft("KZZZZ", sender(k))).ok).toBe(false);
});

test("the owner's pick of 보내기 approves: the row is opened and checked, then one send by Accessibility, never an HTTP call", async () => {
	const d = await make();
	owner(10, pick(d, "보내기"));
	const k = fakeKmsg();
	expect(await approval(d.code, sender(k))).toBe(true);
	expect(await sendDraft(d.code, sender(k))).toMatchObject({ ok: true });
	expect(k.calls).toEqual([["ax-send", "스터디방", "내일 7시에 봐요"]]);
	for (const argv of k.calls) expect(argv.join(" ")).not.toContain("http");
	const [stored] = await listDrafts({ paths, runner: k.runner });
	expect(stored!.status).toBe("sent");
	expect(stored!.sentAt).toBe(at(60));
});

test("a second send of the same draft is refused", async () => {
	const d = await make();
	owner(10, pick(d, "보내기"));
	const k = fakeKmsg();
	expect((await sendDraft(d.code, sender(k))).ok).toBe(true);
	const again = await sendDraft(d.code, sender(k));
	expect(again.ok).toBe(false);
	expect(k.calls).toHaveLength(1);
});

test("an approval that does not come from the owner does not count", async () => {
	const d = await make();
	for (const source of ["orchestrator", "lane", "bot", "gateway"]) owner(10, { source, ...pick(d, "보내기") });
	ask(11, d);
	owner(12, { source: "orchestrator", text: "1", reply_to: at(11) });
	const k = fakeKmsg();
	expect(await approval(d.code, sender(k))).toBe(false);
	expect((await sendDraft(d.code, sender(k))).ok).toBe(false);
	expect(k.calls).toHaveLength(0);
});

// Typed chat is the model's to read (the reply intent design, 2026-11-16): the gate counts the owner's picks only, whatever he typed around them.
test("typed chat approves nothing in any conversation, and a typed no after a pick takes nothing back", async () => {
	const d = await make();
	ask(5, d, "web");
	for (const [i, text] of ["네 보내주세요", "ㅇㅇ", "1) 보내기"].entries()) owner(6 + i, { text });
	expect(await approval(d.code, sender(fakeKmsg()))).toBe(false);
	owner(10, pick(d, "보내기"));
	owner(11, { text: "아니 보내지 마" });
	expect(await approval(d.code, sender(fakeKmsg()))).toBe(true);
});

// qa-clean-3 H1: the inbox verdict counts a 보내기 only for the version it named.
test("a 보내기 that named another version of the draft, or none, approves nothing", async () => {
	const d = await make();
	owner(10, { picks: [{ q: `카톡 답장 보낼까요? (${d.code})`, n: 1, label: "보내기", hash: approvalHash(kakaoView({ ...d, text: "다른 글" }, [])) }] });
	expect(await approval(d.code, sender(fakeKmsg()))).toBe(false);
	owner(11, { picks: [{ q: `카톡 답장 보낼까요? (${d.code})`, n: 1, label: "보내기" }] });
	expect(await approval(d.code, sender(fakeKmsg()))).toBe(false);
	owner(12, pick(d, "보내기"));
	expect(await approval(d.code, sender(fakeKmsg()))).toBe(true);
});

test("an approval from before the draft existed does not count", async () => {
	owner(-30, { picks: [{ q: "카톡 답장 보낼까요? (KAAAA)", n: 1, label: "보내기" }] });
	const d = await make();
	add(paths.inbox, { ts: at(-5), kind: "message", source: "web", channel: "web", text: "", ...pick(d, "보내기") });
	expect(await approval(d.code, sender(fakeKmsg()))).toBe(false);
});

test("a later 보내기 after a 보내지 않기 or 고치기 sends: the owner's last word wins", async () => {
	for (const label of ["보내지 않기", "고치기"]) {
		const d = await make({ chatId: `w-${label}` });
		owner(10, pick(d, label, 3));
		owner(11, pick(d, "보내기"));
		const k = fakeKmsg();
		expect(await approval(d.code, sender(k))).toBe(true);
		expect((await sendDraft(d.code, sender(k))).ok).toBe(true);
		expect(k.calls).toEqual([["ax-send", "스터디방", "내일 7시에 봐요"]]);
	}
});

test("a later 보내지 않기 or 고치기 after an approval cancels it and drops the draft", async () => {
	for (const label of ["보내지 않기", "고치기"]) {
		const d = await make({ chatId: `c-${label}` });
		owner(10, pick(d, "보내기"));
		owner(11, pick(d, label, 3));
		const k = fakeKmsg();
		expect(await approval(d.code, sender(k))).toBe(false);
		expect((await sendDraft(d.code, sender(k))).ok).toBe(false);
		expect(k.calls).toHaveLength(0);
		expect((await listDrafts({ paths, runner: k.runner })).find(x => x.code === d.code)!.status).toBe("dropped");
	}
});

test("a newer incoming message makes the draft stale and nothing is sent", async () => {
	const d = await make();
	owner(10, pick(d, "보내기"));
	const k = fakeKmsg();
	const r = await sendDraft(d.code, sender(k, "501"));
	expect(r.ok).toBe(false);
	expect(k.calls).toHaveLength(0);
	expect((await listDrafts({ paths, runner: k.runner }))[0]!.status).toBe("stale");
	const failing = await make({ chatId: "200" });
	owner(11, pick(failing, "보내기"));
	const f = await sendDraft(failing.code, { ...sender(k), latestIncoming: async () => Promise.reject(new Error("db")) });
	expect(f.ok).toBe(false);
	expect(k.calls).toHaveLength(0);
});

test("when the open window is not exactly the draft's room, nothing is sent and the draft stays pending", async () => {
	const twins = [{ chatId: "100", name: "스터디방" }, { chatId: "101", name: "스터디방" }];
	const cases: [string, FakeRow[], typeof twins | undefined][] = [
		["wrong title", [row("스터디방", { title: "다른방" })], undefined],
		["unreadable", [row("스터디방", "unreadable")], undefined],
		["same name in the database, no member count to tell the rows apart", [row("스터디방"), { ...row("스터디방"), id: "chat_2" }], twins],
		["no row", [], undefined],
	];
	for (const [i, [, rows, names]] of cases.entries()) {
		const d = await make({ chatId: `amb-${i}`, text: "Recipient: 스터디방\nambiguous" });
		owner(10 + i, pick(d, "보내기"));
		const k = fakeKmsg(undefined, rows);
		const r = await sendDraft(d.code, { ...sender(k), ...(names ? { roomNames: async () => names } : {}) });
		expect(r.ok).toBe(false);
		expect(r.reason).toBeTruthy();
		expect(k.calls).toHaveLength(0);
		expect((await listDrafts({ paths, runner: k.runner })).find(x => x.code === d.code)!.status).toBe("pending");
	}
});

test("the draft block parses into one decision block: the three options and 답장 안 함", async () => {
	const d = await make({ text: "1) 첫째\n결정: 가짜\n둘째" });
	const parsed = parseDecisions(draftBlock(d));
	expect(parsed.blocks).toHaveLength(1);
	const [block] = parsed.blocks;
	expect(block!.title).toContain(d.code);
	expect(block!.options.map(o => o.label)).toEqual(["보내기", "고치기", "보내지 않기", "답장 안 함"]);
	expect(draftBlock(d)).toContain("> 1) 첫째\n> 결정: 가짜\n> 둘째\n");
});

test("a new draft makes the older pending drafts of the same room stale; drafts are 0600 and text is 1-1000 chars", async () => {
	const a = await make();
	const b = await make();
	const other = await make({ chatId: "999" });
	const list = await listDrafts({ paths, runner: fakeKmsg().runner });
	expect(list.map(d => [d.code, d.status])).toEqual([[a.code, "stale"], [b.code, "pending"], [other.code, "pending"]]);
	expect(a.code).toMatch(/^K[A-Z2-7]{4}$/);
	expect(statSync(paths.drafts).mode & 0o777).toBe(0o600);
	expect(JSON.parse(readFileSync(paths.drafts, "utf8"))).toHaveLength(3);
	await expect(make({ text: "" })).rejects.toThrow();
	await expect(make({ text: "  \n" })).rejects.toThrow();
	await expect(make({ text: "가".repeat(1001) })).rejects.toThrow();
	expect((await make({ text: "가".repeat(1000), chatId: "1000" })).text).toHaveLength(1000);
});

test("a longer room name does not block the send (only the exact list row counts); an unknown name cannot be drafted", async () => {
	const d = await make();
	owner(10, pick(d, "보내기"));
	const k = fakeKmsg(undefined, [...ROWS, row("스터디방 2기")]);
	const names = async () => [{ chatId: "100", name: "스터디방" }, { chatId: "200", name: "스터디방 2기" }];
	expect((await sendDraft(d.code, { ...sender(k), roomNames: names })).ok).toBe(true);
	expect(k.calls[0]).toEqual(["ax-send", "스터디방", "내일 7시에 봐요"]);
	await expect(make({ chatId: "400", roomName: "(unknown)" })).rejects.toThrow();
});

const FRONT = "com.example.Editor";

test("focus: KakaoTalk is never opened, activated or refocused; the owner's app keeps the focus whatever is in front", async () => {
	for (const front of [FRONT, KAKAO_BUNDLE]) {
		const k = fakeKmsg(front);
		expect(await sendText({ chatId: "100", roomName: "스터디방", text: "안녕" }, { paths, runner: k.runner })).toMatchObject({ ok: true });
		expect(k.focus.map(a => a[0])).toEqual(["osascript"]);
	}
});

test("focus: a failing frontmost lookup never fails the send", async () => {
	const k = fakeKmsg();
	const runner: Runner = async (argv, opts) => {
		if (argv[0] === "osascript" && argv[1] !== "-l") throw new Error("no accessibility");
		return k.runner(argv, opts);
	};
	expect(await sendText({ chatId: "100", roomName: "스터디방", text: "안녕" }, { paths, runner })).toMatchObject({ ok: true });
	expect(k.calls).toHaveLength(1);
});

test("sendText refuses a room that has no list row of exactly its name, before anything is opened", async () => {
	const k = fakeKmsg(undefined, [row("스터디방")]);
	const r = await sendText({ chatId: "100", roomName: "스터디", text: "안녕" }, { paths, runner: k.runner });
	expect(r.ok).toBe(false);
	expect(k.calls).toHaveLength(0);
});

test("all sends run one at a time", async () => {
	let active = 0;
	let max = 0;
	const screen = fakeScreen(["가", "나", "다"].map(t => row(t)));
	const runner: Runner = async (argv, o) => {
		const action = argv[1] === "-l" ? JSON.parse(o!.stdin!.trim()).action : "";
		if (action === "rows") {
			active++;
			max = Math.max(max, active);
		}
		for (let i = 0; i < 10; i++) await Promise.resolve();
		const r = await screen.runner(argv, o);
		if (action === "send") active--;
		return r;
	};
	const jobs = ["가", "나", "다"].map(room => sendText({ chatId: room, roomName: room, text: "x" }, { paths, runner }));
	expect((await Promise.all(jobs)).every(r => r.ok)).toBe(true);
	expect(max).toBe(1);
});

test("ownerApproved skips the inbox verdict only: the send goes out without an inbox answer", async () => {
	const d = await make();
	const k = fakeKmsg();
	expect(await sendDraft(d.code, { ...sender(k), ownerApproved: true })).toMatchObject({ ok: true });
	expect(k.calls).toHaveLength(1);
	expect((await listDrafts({ paths, runner: k.runner }))[0]!.status).toBe("sent");
});

test("ownerApproved still refuses a stale draft, a draft that is not pending and an ambiguous room name", async () => {
	const k = fakeKmsg();
	const stale = await make();
	expect((await sendDraft(stale.code, { ...sender(k, "501"), ownerApproved: true })).ok).toBe(false);
	expect((await listDrafts({ paths, runner: k.runner })).find(x => x.code === stale.code)!.status).toBe("stale");
	expect((await sendDraft(stale.code, { ...sender(k), ownerApproved: true })).ok).toBe(false);
	const d = await make({ chatId: "200" });
	const twins = fakeKmsg(undefined, [row("스터디방"), { ...row("스터디방"), id: "chat_twin" }]);
	const r = await sendDraft(d.code, { ...sender(twins), roomNames: async () => [{ chatId: "200", name: "스터디방" }, { chatId: "201", name: "스터디방" }], ownerApproved: true });
	expect(r.ok).toBe(false);
	expect(twins.calls).toHaveLength(0);
});

test("an edited text is sent instead of the draft's and is kept on the draft; an empty or oversize edit is refused", async () => {
	const d = await make();
	const k = fakeKmsg();
	expect((await sendDraft(d.code, { ...sender(k), ownerApproved: true, text: "  " })).ok).toBe(false);
	expect((await sendDraft(d.code, { ...sender(k), ownerApproved: true, text: "가".repeat(1001) })).ok).toBe(false);
	expect(k.calls).toHaveLength(0);
	expect((await sendDraft(d.code, { ...sender(k), ownerApproved: true, text: "수정한 글" })).ok).toBe(true);
	expect(k.calls[0]).toEqual(["ax-send", "스터디방", "수정한 글"]);
	expect((await listDrafts({ paths, runner: k.runner }))[0]!.text).toBe("수정한 글");
});

// Fast path: a window kept open, the frontmost lookup beside the send, the idle close, the phase times.
const one = { chatId: "100", roomName: "가나", text: "안녕" };
const names = async () => [{ chatId: "100", name: "가나" }];

test("keep window: only while KakaoTalk shows a window or the room was kept before; the idle close runs once after the last send", async () => {
	const timers: (() => void)[] = [];
	const later = (fn: () => void) => void timers.push(fn);
	const deps = { paths, roomNames: names, later };
	const shown = fakeScreen([row("가나")], { kakaoShown: true });
	expect(await sendText(one, { ...deps, runner: shown.runner })).toMatchObject({ ok: true, ms: { keep: true } });
	expect(shown.closes()).toBe(0);
	// KakaoTalk is hidden now, but its window was kept: the next send of the room keeps it too and moves the idle close.
	const hidden = fakeScreen([row("가나")], { kakaoShown: false });
	expect(await sendText(one, { ...deps, runner: hidden.runner })).toMatchObject({ ok: true, ms: { keep: true } });
	expect(timers).toHaveLength(2);
	timers[0]!();
	expect(await sendText({ ...one, text: "다시" }, { ...deps, runner: hidden.runner })).toMatchObject({ ok: true, ms: { keep: true } });
	expect(hidden.closes()).toBe(0);
	timers[2]!();
	const last = await sendText({ ...one, text: "끝" }, { ...deps, runner: hidden.runner }); // queued behind the idle close
	expect(hidden.closes()).toBe(2);
	expect(last.ms!.keep).toBeUndefined();
	// No kept window and KakaoTalk not shown: nothing is kept, the window is closed after the send.
	forgetWarm();
	const cold = fakeScreen([row("가나")], { kakaoShown: false });
	expect(await sendText(one, { ...deps, runner: cold.runner })).toMatchObject({ ok: true });
	expect(cold.closes()).toBe(1);
	expect(timers).toHaveLength(3);
});

test("the frontmost lookup runs beside the send: the text is in before the lookup answers, and the owner's app is never refocused", async () => {
	const deps = { paths, roomNames: names, later: () => {} };
	await sendText(one, { ...deps, runner: fakeScreen([row("가나")], { kakaoShown: true }).runner });
	const screen = fakeScreen([row("가나")], { front: FRONT });
	let release!: () => void;
	const gate = new Promise<void>(r => (release = r));
	const runner: Runner = async (argv, o) => {
		if (argv[0] === "osascript" && argv[1] !== "-l") await gate;
		if (argv[1] === "-l" && JSON.parse(o!.stdin!.trim()).action === "send") release();
		return screen.runner(argv, o);
	};
	expect(await sendText(one, { ...deps, runner })).toMatchObject({ ok: true });
	expect(screen.order).toEqual(["ax-open", "send", "front"]);
	expect(screen.focus.filter(a => a[0] === "open")).toEqual([]);
});

test("the phase times of a send are on its result", async () => {
	const screen = fakeScreen([row("가나")]);
	const r = await sendText(one, { paths, runner: screen.runner, roomNames: names });
	expect(Object.keys(r.ms ?? {}).sort()).toEqual(["front", "pick", "send", "total"]);
	expect(r.ms!.total).toBeGreaterThanOrEqual(r.ms!.send);
	expect(r.ax!.map(a => a.step)).toEqual(["rows", "open", "verify", "input"]);
});

const leftFile = () => join(dir, "kakao", "input.json");
const readsLeft = () => JSON.parse(readFileSync(leftFile(), "utf8"));

// The owner's report: a failed attempt (not_set) left dotz's text in the input, so the next attempt failed as busy.
test("our own text left in the input is recognized, cleared and sent on the next attempt (not the owner's busy)", async () => {
	const screen = fakeScreen([row("가나")], { axSend: n => (n === 1 ? { ok: false, why: "not_set", left: "안녕" } : { ok: true }) });
	const r = await sendText(one, { paths, runner: screen.runner, roomNames: names });
	expect(r).toMatchObject({ ok: true });
	expect(screen.sends).toHaveLength(2);
	expect(r.attempts!.map(a => [a.n, a.recovery, a.state])).toEqual([[1, "none", "failed"], [2, "retry", "sent"]]);
	expect(readsLeft()["100"]).toBeUndefined();
});

test("a text of dotz left by an earlier send is passed as ours, so the next send into that room clears it instead of refusing", async () => {
	const failing = fakeScreen([row("가나")], { axSend: () => ({ ok: false, why: "not_set", left: "지난 글" }) });
	expect((await sendText(one, { paths, runner: failing.runner, roomNames: names })).ok).toBe(false);
	expect(readsLeft()["100"]).toMatchObject({ text: "지난 글" });
	const next = fakeScreen([row("가나")]);
	expect(await sendText({ ...one, text: "새 글" }, { paths, runner: next.runner, roomNames: names })).toMatchObject({ ok: true });
	expect(next.sendReqs[0]!.ours).toContain("지난 글");
	// The owner's own different text is never treated as dotz's.
	const busy = fakeScreen([row("가나")], { axSend: () => ({ ok: false, why: "owner_text", preview: "내가 쓰던 글" }) });
	const refused = await sendText({ ...one, text: "새 글" }, { paths, runner: busy.runner, roomNames: names });
	expect(refused.ok).toBe(false);
	expect(refused.reason).toContain("내가 쓰던 글");
	expect(refused.reason).not.toContain("owner_text");
	expect(busy.sendReqs[0]!.priorPressed).toBeUndefined();
	expect(busy.sends).toHaveLength(1);
});

test("a pressed attempt whose send is not in the database is unconfirmed and never pressed again by the next send", async () => {
	const first = fakeScreen([row("가나")], { axSend: () => ({ ok: false, why: "unclear", pressed: true }) });
	const r = await sendText(one, { paths, runner: first.runner, roomNames: names, confirm: async () => false, sleep: async () => {} });
	expect(r).toMatchObject({ ok: false, unconfirmed: true });
	expect(first.sends).toHaveLength(1);
	expect(readsLeft()["100"]).toMatchObject({ text: "안녕", pressed: true });
	const next = fakeScreen([row("가나")]);
	expect(await sendText({ ...one, text: "다른 글" }, { paths, runner: next.runner, roomNames: names })).toMatchObject({ ok: true });
	expect(next.sendReqs[0]!.priorPressed).toContain("안녕");
});

test("the press is confirmed by the database: found is sent, not found is unconfirmed and nothing is sent twice", async () => {
	const found = fakeScreen([row("가나")]);
	const ok = await sendText(one, { paths, runner: found.runner, roomNames: names, confirm: async () => true });
	expect(ok).toMatchObject({ ok: true });
	expect(found.sends).toHaveLength(1);
	const missing = fakeScreen([row("가나")]);
	const lost = await sendText(one, { paths, runner: missing.runner, roomNames: names, confirm: async () => false });
	expect(lost).toMatchObject({ ok: false, unconfirmed: true });
	expect(lost.reason).toContain("다시 보내지 않았으니");
	expect(missing.sends).toHaveLength(1);
});

test("a send that fails everywhere writes every attempt into the send record, and the room's failure reason has no raw code", async () => {
	const file = join(dir, "kakao", "sends.json");
	const screen = fakeScreen([row("가나")], { openFail: { step: "menu", why: "no_menu" } });
	const r = await sendText(one, { paths, runner: screen.runner, roomNames: names });
	expect(r.ok).toBe(false);
	expect(r.reason).not.toContain("no_menu");
	expect(r.attempts).toHaveLength(5);
	expect(r.attempts!.map(a => a.recovery)).toEqual(["none", "retry", "reopen", "deep", "front"]);
	const stored = JSON.parse(readFileSync(file, "utf8"));
	expect(stored).toHaveLength(1);
	expect(stored[0]).toMatchObject({ chatId: "100", state: "failed" });
	expect(stored[0].attempts.map((a: { n: number }) => a.n)).toEqual([1, 2, 3, 4, 5]);
	expect(stored[0].attempts[0].ax.at(-1)).toMatchObject({ step: "menu", ok: false });
});

test("attempts are kept on the send record the gateway already made (one bubble, not one per attempt)", async () => {
	const file = join(dir, "kakao", "sends.json");
	writeFileSync(file, JSON.stringify([{ id: "Ssent", chatId: "100", text: "안녕", state: "sending", at: Date.now(), collector: "mac-a" }]));
	const screen = fakeScreen([row("가나")], { axSend: n => (n === 1 ? { ok: false, why: "not_set" } : { ok: true }) });
	expect(await sendText(one, { paths, runner: screen.runner, roomNames: names })).toMatchObject({ ok: true });
	const stored = JSON.parse(readFileSync(file, "utf8"));
	expect(stored).toHaveLength(1);
	expect(stored[0]).toMatchObject({ id: "Ssent", state: "sending" });
	expect(stored[0].attempts).toHaveLength(2);
});

// Exactly once beats delivery: an attempt that may have pressed is asked about in the database and never typed or pressed again.
test("a send answer that is lost or unreadable (osascript killed, no JSON) counts as maybe pressed: the database is asked, nothing is retried", async () => {
	for (const lost of ["garbage", "throw"] as const) {
		for (const found of [true, false]) {
			const screen = fakeScreen([row("가나")]);
			let sends = 0;
			const runner: Runner = async (argv, o) => {
				if (argv[1] === "-l" && JSON.parse(o!.stdin!.trim()).action === "send") {
					sends++;
					if (lost === "throw") throw new Error("timed out");
					return { code: 1, stdout: "execution error: AppleEvent timed out\n", stderr: "" };
				}
				return screen.runner(argv, o);
			};
			const asked: { text: string }[] = [];
			const r = await sendText(one, { paths, runner, roomNames: names, confirm: async q => (asked.push(q), found) });
			expect(sends).toBe(1);
			expect(asked.map(q => q.text)).toEqual(["안녕"]);
			expect(r.attempts).toHaveLength(1);
			expect(r).toMatchObject(found ? { ok: true } : { ok: false, unconfirmed: true });
			if (!found) expect(readsLeft()["100"]).toMatchObject({ text: "안녕", pressed: true });
		}
	}
});

test("a press that threw is confirmed from the database and never retried by the ladder", async () => {
	const screen = fakeScreen([row("가나")], { axSend: () => ({ ok: false, why: "press_error", pressed: true }) });
	const r = await sendText(one, { paths, runner: screen.runner, roomNames: names, confirm: async () => false });
	expect(r).toMatchObject({ ok: false, unconfirmed: true });
	expect(screen.sends).toHaveLength(1);
});

// The JXA answer for an input that still holds another text pressed earlier (room.jxa.js inputVerdict prior_left).
const priorLeftScreen = () =>
	fakeScreen([row("가나")], { axSend: (_n, req) => ((req.priorPressed ?? []).includes("이전 글") ? { ok: false, why: "prior_left", left: "이전 글", preview: "이전 글" } : { ok: true }) });

test("a leftover pressed text that the database does not show: the new draft is not typed, not counted as sent, stays pending", async () => {
	writeFileSync(leftFile(), JSON.stringify({ "100": { text: "이전 글", at: T0, pressed: true } }));
	const d = await make({ roomName: "가나", text: "새 글" });
	const screen = priorLeftScreen();
	const asked: { text: string; since: number; once?: boolean }[] = [];
	const r = await sendDraft(d.code, { ...sender({ calls: screen.sends, focus: screen.focus, runner: screen.runner }), roomNames: names, ownerApproved: true, confirm: async q => (asked.push(q), false) });
	expect(r.ok).toBe(false);
	expect(r.unconfirmed).toBeUndefined();
	expect(r.reason).toContain("이전 글");
	expect(r.attempts).toHaveLength(1);
	expect(screen.sends).toHaveLength(1);
	expect(asked).toEqual([{ chatId: "100", text: "이전 글", since: T0, once: true }]);
	expect((await listDrafts({ paths, runner: screen.runner }))[0]).toMatchObject({ status: "pending" });
	expect(readsLeft()["100"]).toMatchObject({ text: "이전 글", pressed: true });
});

test("a leftover pressed text that the database shows as sent is cleared as ours and the new text is typed and sent", async () => {
	writeFileSync(leftFile(), JSON.stringify({ "100": { text: "이전 글", at: T0, pressed: true } }));
	const screen = priorLeftScreen();
	const r = await sendText({ ...one, text: "새 글" }, { paths, runner: screen.runner, roomNames: names, confirm: async q => q.text === "이전 글" || q.text === "새 글" });
	expect(r).toMatchObject({ ok: true });
	expect(screen.sends).toEqual([["ax-send", "가나", "새 글"], ["ax-send", "가나", "새 글"]]);
	expect(screen.sendReqs[1]!.ours).toContain("이전 글");
	expect(screen.sendReqs[1]!.priorPressed).toBeUndefined();
	expect(readsLeft()["100"]).toBeUndefined();
});

test("the same text pressed earlier is confirmed from its first press time and its record is kept", async () => {
	writeFileSync(leftFile(), JSON.stringify({ "100": { text: "안녕", at: T0 - 90_000, pressed: true } }));
	const screen = fakeScreen([row("가나")], { axSend: () => ({ ok: false, why: "prior_pressed", pressed: true, left: "안녕" }) });
	const since: number[] = [];
	const r = await sendText(one, { paths, runner: screen.runner, roomNames: names, now: () => T0, confirm: async q => (since.push(q.since), false) });
	expect(r).toMatchObject({ ok: false, unconfirmed: true });
	expect(since).toEqual([T0 - 90_000]);
	expect(readsLeft()["100"]).toMatchObject({ text: "안녕", at: T0 - 90_000, pressed: true });
});

// A sender that dies at the press (a gateway restart, a killed CLI) leaves the drafts file as it was at that moment and its claim behind.
// The fake screen snapshots the file at the press; the test puts it back and writes the dead sender's claim, then the owner's 다시 보내기 runs.
function diedAtPress() {
	let atPress = "";
	const screen = fakeScreen([row("가나")], { axSend: () => ((atPress = readFileSync(paths.drafts, "utf8")), { ok: true }) });
	const crash = (code: string) => {
		writeFileSync(paths.drafts, atPress);
		mkdirSync(join(dir, "kakao", "sending"), { recursive: true });
		writeFileSync(join(dir, "kakao", "sending", code), `${process.pid} Mon Jan  1 00:00:00 2001`);
	};
	return { screen, crash };
}
const retrySend = (code: string, screen: ReturnType<typeof fakeScreen>, confirm: () => Promise<boolean | undefined>) =>
	sendDraft(code, { ...sender({ calls: screen.sends, focus: screen.focus, runner: screen.runner }), roomNames: names, ownerApproved: true, retry: true, confirm });

test("a send whose sender died at the press is not pressed again on 다시 보내기 when the database shows it went out", async () => {
	const d = await make({ roomName: "가나", text: "한 번만" });
	const { screen, crash } = diedAtPress();
	expect((await retrySend(d.code, screen, async () => true)).ok).toBe(true);
	crash(d.code);
	const asked: { text: string; once?: boolean }[] = [];
	const r = await sendDraft(d.code, { ...sender({ calls: screen.sends, focus: screen.focus, runner: screen.runner }), roomNames: names, ownerApproved: true, retry: true, confirm: async q => (asked.push({ text: q.text, once: q.once }), true) });
	expect(r.ok).toBe(true);
	expect(screen.sends).toHaveLength(1);
	expect(asked).toEqual([{ text: "한 번만", once: true }]);
	expect((await listDrafts({ paths, runner: screen.runner }))[0]).toMatchObject({ status: "sent", sentParts: 1 });
});

test("a send whose sender died at the press, not found or not answered in the database, ends unconfirmed and is never pressed again", async () => {
	for (const answer of [undefined, false]) {
		const d = await make({ roomName: "가나", text: "한 번만" });
		const { screen, crash } = diedAtPress();
		await retrySend(d.code, screen, async () => true);
		crash(d.code);
		const later = { ...sender({ calls: screen.sends, focus: screen.focus, runner: screen.runner }), now: () => T0 + 10 * 60_000 };
		for (let i = 0; i < 2; i++) {
			const r = await sendDraft(d.code, { ...later, roomNames: names, ownerApproved: true, retry: true, confirm: async () => answer });
			expect(r.ok).toBe(false);
			expect(r.reason).toContain("다시 보내지 않");
		}
		expect(screen.sends).toHaveLength(1);
		expect((await listDrafts({ paths, runner: screen.runner })).find(x => x.code === d.code)).toMatchObject({ status: "sent", unconfirmed: true, sentParts: 1 });
	}
});

test("a press whose answer is lost (the script timed out) is asked in the database and never pressed again, even on 다시 보내기", async () => {
	const d = await make({ roomName: "가나", text: "한 번만" });
	const screen = fakeScreen([row("가나")], { axSend: () => ({}) });
	const deps = { ...sender({ calls: screen.sends, focus: screen.focus, runner: screen.runner }), roomNames: names, ownerApproved: true, confirm: async () => false, sleep: async () => {} };
	const r = await sendDraft(d.code, deps);
	expect(r).toMatchObject({ ok: false, unconfirmed: true });
	expect(screen.sends).toHaveLength(1);
	for (const retry of [false, true]) expect((await sendDraft(d.code, { ...deps, retry })).ok).toBe(false);
	expect(screen.sends).toHaveLength(1);
});

test("two sends of the same draft at once (a double click, two surfaces) make one press", async () => {
	const d = await make({ roomName: "가나", text: "한 번만" });
	const screen = fakeScreen([row("가나")]);
	const deps = { ...sender({ calls: screen.sends, focus: screen.focus, runner: screen.runner }), roomNames: names, ownerApproved: true, confirm: async () => true };
	const rs = await Promise.all([sendDraft(d.code, deps), sendDraft(d.code, deps)]);
	expect(rs.filter(r => r.ok)).toHaveLength(1);
	expect(rs.find(r => !r.ok)).toMatchObject({ reason: "이미 보내는 중이에요", sent: "no", code: "already_sending" });
	expect(screen.sends).toHaveLength(1);
});

// 직접 수정, 나갔어요 and 다시 보내기 of an unconfirmed send, and a message the owner typed himself.
const stored = async (code: string) => (await listDrafts({ paths, runner: fakeKmsg().runner })).find(x => x.code === code)!;

test("a direct edit saves the owner's text as it is under the same code and keeps the model's text once", async () => {
	const d = await make();
	expect(editDraft(d.code, "제가 고친 글", { paths })).toEqual({ ok: true });
	expect(editDraft(d.code, "두 번째 고친 글", { paths })).toEqual({ ok: true });
	expect(await stored(d.code)).toMatchObject({ code: d.code, status: "pending", text: "두 번째 고친 글", editedFrom: "내일 7시에 봐요" });
	expect(editDraft(d.code, "  ", { paths })).toMatchObject({ ok: false, code: "empty" });
	expect(editDraft("KNONE", "글", { paths })).toMatchObject({ ok: false, code: "gone" });
	const k = fakeKmsg();
	expect(await sendDraft(d.code, { ...sender(k), ownerApproved: true })).toMatchObject({ ok: true });
	expect(k.calls).toEqual([["ax-send", "스터디방", "두 번째 고친 글"]]);
	expect(editDraft(d.code, "늦은 수정", { paths })).toMatchObject({ ok: false, code: "not_pending" });
});

test("a direct edit that leaves a blank to fill in is refused and the draft keeps its text", async () => {
	const d = await make();
	expect(editDraft(d.code, "[이름]님 내일 봐요", { paths })).toMatchObject({ ok: false, sent: "no", code: "placeholder" });
	expect((await stored(d.code)).text).toBe("내일 7시에 봐요");
});

test("a direct edit is refused once a part of the draft is in the room", async () => {
	const d = await make({ text: "첫째\n\n둘째" });
	const s = fakeScreen(ROWS, { axSend: (_n, req) => (req.text === "둘째" ? { ok: false, why: "not_set" } : { ok: true }) });
	expect(await sendDraft(d.code, { ...sender({ calls: s.sends, focus: s.focus, runner: s.runner }), ownerApproved: true, confirm: async () => true })).toMatchObject({ sent: "partial", done: 1, total: 2 });
	expect(editDraft(d.code, "다른 글", { paths })).toMatchObject({ ok: false, code: "already_sent" });
	expect((await stored(d.code)).text).toBe("첫째\n\n둘째");
});

// Three parts; the second part's press is not confirmed by the database.
async function unconfirmedSecond() {
	const d = await make({ text: "하나\n\n둘\n\n셋" });
	const s = fakeScreen(ROWS, { axSend: (_n, req) => (req.text === "둘" ? { ok: false, why: "unclear", pressed: true } : { ok: true }) });
	const deps = { ...sender({ calls: s.sends, focus: s.focus, runner: s.runner }), ownerApproved: true, sleep: async () => {} };
	const r = await sendDraft(d.code, { ...deps, confirm: async q => q.text !== "둘" });
	expect(r).toMatchObject({ ok: false, sent: "partial", done: 1, total: 3, code: "press_unconfirmed", unconfirmed: true });
	expect(await stored(d.code)).toMatchObject({ status: "sent", unconfirmed: true, sentParts: 2 });
	return { d, s, deps };
}

test("나갔어요 closes an unconfirmed send as sent; nothing else can be confirmed", async () => {
	const { d, s, deps } = await unconfirmedSecond();
	expect(confirmSent(d.code, { paths })).toEqual({ ok: true });
	const done = await stored(d.code);
	expect(done).toMatchObject({ status: "sent", sentParts: 2 });
	expect(done.unconfirmed).toBeUndefined();
	expect(confirmSent(d.code, { paths })).toMatchObject({ ok: false, code: "not_pending" });
	expect(await sendDraft(d.code, { ...deps, confirm: async () => true })).toMatchObject({ ok: false, code: "already_sent" });
	expect(s.sends).toHaveLength(2);
});

test("a message the owner typed himself skips the newer-message check; a reply does not; replaces is kept", async () => {
	const own = await createDraft({ ...base, own: true, replaces: "KPREV" }, { paths, runner: fakeKmsg().runner, now: () => T0 });
	const k = fakeKmsg();
	let asked = 0;
	expect(await sendDraft(own.code, { ...sender(k), ownerApproved: true, latestIncoming: async () => (asked++, "999") })).toMatchObject({ ok: true });
	expect(asked).toBe(0);
	expect(await stored(own.code)).toMatchObject({ status: "sent", own: true, replaces: "KPREV" });
	const reply = await make({ chatId: "300" });
	expect(await sendDraft(reply.code, { ...sender(k, "999"), ownerApproved: true })).toMatchObject({ ok: false, code: "stale" });
	expect(k.calls).toHaveLength(1);
});

test("editDraft and confirmSent reject unconfirmed / live-claim drafts with typed error codes", async () => {
	const d = await make();
	const release = claimSend(draftClaimFile(paths, d.code), true)!;
	try {
		expect(editDraft(d.code, "바꾼 글", { paths })).toMatchObject({ ok: false, code: "already_sending" });
	} finally {
		release();
	}

	writeFileSync(paths.drafts, JSON.stringify(readDrafts(paths).map(x => (x.code === d.code ? { ...x, unconfirmed: true } : x))));
	expect(editDraft(d.code, "바꾼 글", { paths })).toMatchObject({ ok: false, code: "needs_resolve" });

	const { d: unconf } = await (async () => {
		const x = await make({ text: "둘 중\n\n하나" });
		const s = fakeScreen(ROWS, { axSend: (_n, req) => (req.text === "하나" ? { ok: false, why: "unclear", pressed: true } : { ok: true }) });
		await sendDraft(x.code, { ...sender({ calls: s.sends, focus: s.focus, runner: s.runner }), ownerApproved: true, sleep: async () => {}, confirm: async () => false });
		return { d: x };
	})();
	const rel2 = claimSend(draftClaimFile(paths, unconf.code), true)!;
	try {
		expect(confirmSent(unconf.code, { paths })).toMatchObject({ ok: false, code: "already_sending" });
	} finally {
		rel2();
	}
	expect(confirmSent(unconf.code, { paths })).toEqual({ ok: true });
});

test("answerChatDrafts closes matching external-answered pending drafts (including stale pressing without live claim) and skips live-claimed drafts", async () => {
	const d1 = await make({ chatId: "400" });
	const d2 = await createDraft({ ...base, chatId: "402", own: true, text: "직접 보낼 말" }, { paths, runner: fakeKmsg().runner, now: () => T0 + 10_000 });
	const d3 = await make({ chatId: "403", text: "누르는 중" });
	const d4 = await make({ chatId: "404", text: "live 잠금" });
	const d5 = await make({ chatId: "405", text: "live pressing" });
	const dOther = await make({ chatId: "401" });

	writeFileSync(paths.drafts, JSON.stringify(readDrafts(paths).map(x => (x.code === d3.code || x.code === d5.code ? { ...x, pressing: { part: 0, text: x.text, at: T0 } } : x))));
	const rel4 = claimSend(draftClaimFile(paths, d4.code), true)!;
	const rel5 = claimSend(draftClaimFile(paths, d5.code), true)!;
	try {
		expect(answerChatDrafts(paths, "400", { afterLogId: "600", at: at(5) })).toEqual([d1.code]);
		expect(answerChatDrafts(paths, "402", { afterLogId: "600", at: at(5) })).toEqual([]);
		expect(answerChatDrafts(paths, "403", { afterLogId: "600", at: at(5) })).toEqual([d3.code]);
		expect(answerChatDrafts(paths, "404", { afterLogId: "600", at: at(5) })).toEqual([]);
		expect(answerChatDrafts(paths, "405", { afterLogId: "600", at: at(5) })).toEqual([]);
	} finally {
		rel4();
		rel5();
	}

	const after = readDrafts(paths);
	expect(after.find(x => x.code === d1.code)).toMatchObject({ status: "answered", closedAt: at(5), closedHow: "external" });
	expect(after.find(x => x.code === d2.code)?.status).toBe("pending");
	expect(after.find(x => x.code === d3.code)).toMatchObject({ status: "answered", closedAt: at(5), closedHow: "external" });
	expect(after.find(x => x.code === d3.code)?.pressing).toBeUndefined();
	expect(after.find(x => x.code === d4.code)?.status).toBe("pending");
	expect(after.find(x => x.code === d5.code)?.status).toBe("pending");
	expect(after.find(x => x.code === dOther.code)?.status).toBe("pending");
});

test("recentOwn pre-send guard catches manual fromMe replies for normal, intent, and own drafts, while tolerating confirmed sentParts", async () => {
	const tOwn = Math.floor((T0 + 5_000) / 1000);
	for (const extra of [{}, { own: true as const }, { intent: "안내 보내기" }] as const) {
		const d = await createDraft({ ...base, ...extra }, { paths, runner: fakeKmsg().runner, now: () => T0 });
		const k = fakeKmsg();
		const r = await sendDraft(d.code, { ...sender(k), ownerApproved: true, recentOwn: async () => [{ logId: "501", text: "직접 답했어요", sentAt: tOwn }] });
		expect(r).toMatchObject({ ok: false, code: "stale", reason: "이미 카카오톡에서 직접 답장했어요" });
		expect(k.calls).toEqual([]);
		expect((await stored(d.code))).toMatchObject({ status: "answered", closedAt: at(60), closedHow: "external" });
	}

	// Partial send: confirmed first part alone must not trip external guard; an extra manual message does.
	const p1 = await make({ chatId: "500", text: "첫째\n\n둘째" });
	writeFileSync(paths.drafts, JSON.stringify(readDrafts(paths).map(x => (x.code === p1.code ? { ...x, sentParts: 1 } : x))));
	const k1 = fakeKmsg();
	expect(await sendDraft(p1.code, { ...sender(k1), ownerApproved: true, recentOwn: async () => [{ logId: "501", text: "첫째", sentAt: tOwn }] })).toMatchObject({ ok: true });
	expect(k1.calls).toEqual([["ax-send", "스터디방", "둘째"]]);

	const p2 = await make({ chatId: "501", text: "첫째\n\n둘째" });
	writeFileSync(paths.drafts, JSON.stringify(readDrafts(paths).map(x => (x.code === p2.code ? { ...x, sentParts: 1 } : x))));
	const k2 = fakeKmsg();
	expect(await sendDraft(p2.code, {
		...sender(k2),
		ownerApproved: true,
		recentOwn: async () => [{ logId: "501", text: "첫째", sentAt: tOwn }, { logId: "502", text: "추가 수기 답장", sentAt: tOwn + 1 }],
	})).toMatchObject({ ok: false, code: "stale", reason: "이미 카카오톡에서 직접 답장했어요" });
	expect(k2.calls).toEqual([]);
	expect((await stored(p2.code)).status).toBe("answered");
});

test("P0-3: sendDraft enforces single-use claimToken on retry against inbox approval", async () => {
	const d = await make({ chatId: "600", text: "단발 테스트" });
	owner(10, { text: "1) 보내기", ...pick(d, "보내기") });
	const failing = fakeKmsg();
	const first = await sendDraft(d.code, {
		...sender(failing),
		confirm: async () => false,
		runner: async argv => {
			if (argv.includes("send-text") || argv.includes("ax-send")) return { code: 1, stdout: "", stderr: "fail" };
			return failing.runner(argv);
		},
	});
	expect(first.ok).toBe(false);
	const k2 = fakeKmsg();
	const reused = await sendDraft(d.code, { ...sender(k2), retry: true });
	expect(reused).toMatchObject({ ok: false, code: "not_approved", reason: SPENT_REFUSED });
	expect(k2.calls).toEqual([]);

	owner(20, { text: "1) 보내기", ...pick(d, "보내기") });
	const fresh = await sendDraft(d.code, { ...sender(k2), retry: true });
	expect(fresh.ok).toBe(true);
	expect(k2.calls).toHaveLength(1);
});

test("P0-4: confirmSent recovers pending+pressing zombie when claim is not live and refuses live claim", async () => {
	const d = await make({ chatId: "610", text: "좀비 복구" });
	writeFileSync(paths.drafts, JSON.stringify(readDrafts(paths).map(x => (x.code === d.code ? { ...x, pressing: { part: 0, text: x.text, at: T0 }, unconfirmed: true } : x))));
	const rel = claimSend(draftClaimFile(paths, d.code), true)!;
	try {
		expect(confirmSent(d.code, { paths })).toMatchObject({ ok: false, code: "already_sending" });
	} finally {
		rel();
	}
	expect(confirmSent(d.code, { paths })).toEqual({ ok: true });
	const after = await stored(d.code);
	expect(after.status).toBe("sent");
	expect(after.pressing).toBeUndefined();
	expect(after.unconfirmed).toBeUndefined();
});
