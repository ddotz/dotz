import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linesOf, type Rec } from "./jandi-peer-lines.ts";
import { type SelfChatConfig, type SelfChatPeer } from "./jandi-selfchat.ts";
import { encodeHistory, decodeHistory, withHistory } from "./relay-history.ts";
import { type Act, actText, decodeLive, deltaOf, encodeLive, type Live, parseActLine, toAct, withDelta } from "./relay-live.ts";
import { actFileStore, type LiveNow } from "./relay-live-send.ts";
import { decodeListPart, wholeList, withList } from "./relay-list.ts";
import { decodeNotices, encodeNotices, type RelayNotice } from "./relay-notices.ts";
import { createRelayReads } from "./relay-reads.ts";
import { chatTag, decodeSnapshot, MAX_SNAPSHOT_CHARS, type Snapshot } from "./relay-snapshot.ts";
import { buildSnapshot, createSnapshotSender, projectRows, snapshotFileStore } from "./relay-snapshot-send.ts";

const MIN = 60_000, HOUR = 60 * MIN;
const AT = "2026-01-01T00:00:00.000Z";
const TAG = chatTag("lane:job");
const card = (id: string, extra: object = {}) => ({ id, c: "main", at: AT, title: `질문 ${id} · 어떻게 할까요?`, options: [{ n: 1, label: "네" }, { n: 2, label: "아니요" }], ...extra });
const live = (extra: Partial<Live> = {}): Live => ({ v: 1, at: 1, runs: [], cards: [], plans: [], done: [], ...extra });
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "relay-live-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("what may be asked over the room", () => {
	const answer = { action: "answer", card: "a1", c: "main", q: "질문", n: 1, label: "네" };
	test("an answer to a card and a stop of a turn, with exactly their fields; anything else is no request", () => {
		expect(toAct({ ...answer, note: " 이유 ", hash: "x", handoff: "main" })).toEqual({ ...answer, note: "이유" } as Act);
		expect(toAct({ action: "stop", c: TAG, since: AT })).toEqual({ action: "stop", c: TAG, since: AT });
		expect(toAct({ action: "answer", card: "a1", c: "main", q: "질문", note: "이렇게 해 주세요" })).toEqual({ action: "answer", card: "a1", c: "main", q: "질문", note: "이렇게 해 주세요" });
		expect(toAct({ action: "notice", c: "main", op: "read", ids: ["a", "b"], url: "x" })).toEqual({ action: "notice", c: "main", op: "read", ids: ["a", "b"] });
		expect(toAct({ action: "notice", c: "main", op: "later", ids: ["a"], for: "hour" })).toEqual({ action: "notice", c: "main", op: "later", ids: ["a"], for: "hour" });
		for (const bad of [{ ...answer, action: "send" }, { ...answer, card: "../x" }, { ...answer, n: 0 }, { ...answer, n: "1" }, { ...answer, label: "" }, { ...answer, note: "가".repeat(501) }, { ...answer, c: "lane:job" }, { action: "stop", c: "main" }, { action: "command", c: "main", text: "/login acme" }, { ...answer, n: undefined, label: undefined }, { action: "notice", c: "main", op: "answer", ids: ["a"] }, { action: "notice", c: "main", op: "dismiss", ids: ["a", "b"] }, { action: "notice", c: "main", op: "later", ids: ["a"] }, { action: "notice", c: "main", op: "read", ids: [] }, null, "x"]) expect(toAct(bad)).toBeUndefined();
	});
	test("a line whose request is not on the list still names its id, so it is answered as refused; one with no id is dropped", () => {
		expect(parseActLine(`#dotz-act.v1 {"id":"0a0a0a0a","action":"command","c":"main","text":"/login acme"}`)).toEqual({ id: "0a0a0a0a" });
		expect(parseActLine(`#dotz-act.v1 {"action":"stop"}`)).toBeUndefined();
	});
});

describe("the live line", () => {
	test("stays under the room's limit: plans go first, then what stands under the questions, never a question", () => {
		const cards = Array.from({ length: 12 }, (_, i) => card(`c${i}`, { evidence: ["근거".repeat(60)], options: [{ n: 1, label: "네", desc: "설명".repeat(60) }] }));
		const plans = [{ c: "main", phases: [{ name: "일", tasks: Array.from({ length: 20 }, (_, i) => ({ content: `할 일 ${i} ${"가".repeat(60)}`, status: "pending" })) }] }];
		const line = encodeLive("[pc]", live({ cards, plans }))!, got = decodeLive(line.slice("[pc]".length))!;
		expect(line.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(got.cards.map(c => c.id)).toEqual(cards.map(c => c.id));
		expect(got.plans).toEqual([]);
		expect(got.cut).toBe(true);
	});
	test("carries no address, home path or mail address, and a change too big for one line is not cut but refused", () => {
		const line = encodeLive("[pc]", live({ cards: [card("a", { title: `${["", "home", "someone", "secret"].join("/")} 와 a@b.example 볼까요?` })] }))!;
		expect(line).not.toMatch(/someone|a@b\.example/);
		const projects = Array.from({ length: 60 }, (_, i) => ({ key: `ch:${i}`, name: `프로젝트 ${i} ${"나".repeat(40)}` }));
		expect(encodeLive("[pc]", live({ base: 1, d: { projects } }))).toBeUndefined();
	});
	test("the reader's copy with the line's changes is what the sender looks like; a line about another copy changes nothing", () => {
		const base: Snapshot = { v: 1, at: 5, projects: [{ key: "a", name: "가" }, { key: "b", name: "나" }], sessions: [], monitors: [], todos: { open: 0, items: [] }, notices: [] };
		const now: Snapshot = { ...base, at: 9, projects: [{ key: "b", name: "나2" }, { key: "c", name: "다" }], todos: { open: 1, items: ["할 일"] } };
		const line = live({ at: 9, base: 5, d: deltaOf(base, now)! });
		expect(withDelta(base, line)).toEqual(now);
		expect(withDelta({ ...base, at: 6 }, line)).toEqual({ ...base, at: 6 });
	});
});

describe("the notices line", () => {
	const note = (i: number, extra: Partial<RelayNotice> = {}): RelayNotice => ({ id: `n${i}`, kind: "alert", at: AT, title: `알림 ${i}`, c: "alert", text: "가".repeat(150), ...extra });
	test("fits the room's limit: read ones go first, an open question never, and an unread one left out is still counted", () => {
		const items = [note(0, { kind: "decision", state: "open" }), ...Array.from({ length: 20 }, (_, i) => note(i + 1)), ...Array.from({ length: 19 }, (_, i) => note(i + 21, { read: true }))];
		const line = encodeNotices("[pc]", { v: 1, at: 1, items }), got = decodeNotices(line.slice("[pc]".length))!;
		expect(line.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(got.items.some(n => n.read)).toBe(false);
		expect(got.items[0]!.id).toBe("n0");
		expect(got.items.filter(n => !n.read).length + got.more!).toBe(21);
	});
	test("carries no address or home path, and a place the reader has no screen for reads as an alert", () => {
		const got = decodeNotices(encodeNotices("", { v: 1, at: 1, items: [note(1, { title: `${["", "home", "someone", "x"].join("/")} 를 a@b.example 로`, c: "mail:abc" })] }))!;
		expect(JSON.stringify(got)).not.toMatch(/someone|a@b\.example|mail:/);
		expect(got.items[0]!.c).toBe("alert");
	});
});

type Hour = { projects: number; every: number; turns?: number; notices?: number; monitoring?: true };
/** One hour (`away`: the next one, nobody looking) of a computer whose screen is open on another one, by a fake clock: every line it and its reader put into the room. */
async function hour({ projects, every, turns = 0, notices = 0, monitoring }: Hour) {
	let now = 1_800_000_000_000, turn = 0;
	const list = Array.from({ length: projects }, (_, i) => ({ key: `ch:${i}`, name: `프로젝트 ${i + 1}`, note: "무엇을 하는 프로젝트인지 적은 설명이에요", state: "idle" as "idle" | "run" }));
	/** 24 monitors, each run every 5 minutes. */
	const checks = () => Array.from({ length: 24 }, (_, i) => ({ name: `사이트 ${i + 1} 확인`, watch: `site-${i}`, kind: "watch" as const, last_result: "ok" as const, connection: "connected" as const, last_run: new Date(Math.floor(now / (5 * MIN)) * 5 * MIN).toISOString(), next_run: new Date((Math.floor(now / (5 * MIN)) + 1) * 5 * MIN).toISOString(), last_summary: "달라진 것이 없어요" }));
	const lines: string[] = [];
	const news: RelayNotice[] = [];
	const state: LiveNow = { runs: [{ c: "main", kind: "idle" }], cards: [], plans: [] };
	const sender = createSnapshotSender({
		config: () => ({ enabled: true, team_id: 1, room_id: 2, member_id: 3, bot_id: 4, keyword: "pc", reply_prefix: "[pc]", session_secret: "s", interval_ms: 3000, share_status: true, status_room_id: 9 }) as SelfChatConfig,
		build: () => buildSnapshot({ projects: list.slice(0, 30), ...(projects > 30 ? { more: projects - 30 } : {}), sessions: [], monitors: monitoring ? checks() : [], todos: { open: 0, items: [] }, notices: [] }, now),
		projects: async () => projectRows(list),
		live: () => state,
		notices: () => ({ items: news.slice(-20).reverse() }),
		act: async () => ({ monitors: [{ id: "check", kind: "watch", name: "점검" }] }),
		post: async text => void lines.push(text),
		now: () => now,
		store: snapshotFileStore(join(dir, "snap.json")),
	});
	const seen = () => {
		const text = (l: string) => l.slice("[pc]".length), snap = lines.map(l => decodeSnapshot(text(l))).findLast(Boolean)!, full = wholeList(lines.flatMap(l => decodeListPart(text(l)) ?? []));
		return withDelta(withList(snap, full), lines.map(l => decodeLive(text(l))).findLast(Boolean));
	};
	await sender.tick();
	let asked = 0;
	const start = now, first = lines.length;
	for (; now < start + HOUR; now += 10_000) {
		const s = (now - start) / 1000;
		if (s % 600 === 0) {
			asked++;
			await sender.watch({ list: s === 0 && projects > 30, live: true, ...(s === 0 ? { notices: true } : {}) });
			if (monitoring) {
				asked++;
				await sender.act((0xa0000000 + s).toString(16), { action: "monitor", c: "main", op: "list" });
			}
		}
		if (s && s % (every / 1000) === 0) {
			const p = list[(s / (every / 1000)) % list.length]!;
			p.state = p.state === "idle" ? "run" : "idle";
		}
		if (notices && s && s % (3600 / notices) === 0) news.push({ id: `n${s}`, kind: "alert", at: new Date(now).toISOString(), title: `알림 ${s}`, c: "alert" });
		if (turns && s % (3600 / turns) === 0) state.runs = [turn++ % 2 ? { c: "main", kind: "idle" } : { c: "main", kind: "working", since: new Date(now).toISOString() }];
		await sender.tick();
	}
	const posted = lines.length - first;
	for (; now < start + HOUR + 5 * MIN; now += 10_000) await sender.tick();
	const shown = seen(), before = lines.length;
	for (now += 10 * MIN; now < start + 2 * HOUR; now += 10_000) {
		if ((now - start) % every === 0) list[0]!.state = list[0]!.state === "idle" ? "run" : "idle";
		await sender.tick();
	}
	return { count: posted + asked, shown, list, away: lines.length - before };
}

describe("lines in the room in one hour with a screen open", () => {
	for (const [what, h, most] of [
		["20 projects, one changes every 5 minutes", { projects: 20, every: 5 * MIN }, 24],
		["60 projects, one changes every 5 minutes", { projects: 60, every: 5 * MIN }, 26],
		["60 projects, one changes every minute", { projects: 60, every: MIN }, 56],
		["60 projects, one changes every minute, a turn starts or ends every minute", { projects: 60, every: MIN, turns: 60 }, 56],
		["60 projects, one changes every minute, with a turn and a new notice every minute", { projects: 60, every: MIN, turns: 60, notices: 60 }, 56],
		["the same with 24 monitors and 모니터링 on the screen, which asks for them every 10 minutes", { projects: 60, every: MIN, turns: 60, notices: 60, monitoring: true }, 71],
	] as Array<[string, Hour, number]>)
		test(`${what}: at most ${most}, and the reader ends up with what is true`, async () => {
			const { count, shown, list, away } = await hour(h);
			if (process.env.RELAY_LINES) console.log(`${what}: ${count}`);
			expect(count).toBeLessThanOrEqual(most);
			expect(shown.projects.map(p => p.key)).toEqual(list.map(p => p.key));
			expect(shown.projects.slice(1).map(p => p.state)).toEqual(list.slice(1).map(p => p.state));
			expect(away).toBeLessThanOrEqual(2);
			expect(shown.more).toBeUndefined();
		});
});

describe("the sender's side of a tap", () => {
	const make = (did: Act[], lines: string[], fail?: string) => createSnapshotSender({
		config: () => ({ enabled: true, team_id: 1, room_id: 2, member_id: 3, bot_id: 4, keyword: "pc", reply_prefix: "[pc]", session_secret: "s", interval_ms: 3000, share_status: true }) as SelfChatConfig,
		build: () => buildSnapshot({ projects: [], sessions: [], monitors: [], todos: { open: 0, items: [] }, notices: [] }, 1_800_000_000_000),
		live: () => ({ runs: [], cards: [], plans: [] }),
		act: async a => {
			if (fail) throw new Error(fail);
			did.push(a);
		},
		acts: actFileStore(join(dir, "acts.json")),
		post: async text => void lines.push(text),
		now: () => 1_800_000_000_000,
		store: snapshotFileStore(join(dir, "snap.json")),
	});
	const stop: Act = { action: "stop", c: "main", since: AT };
	const doneIn = (lines: string[]) => lines.flatMap(l => decodeLive(l.slice("[pc]".length))?.done ?? []);

	test("is done once, however often its line comes, also after a restart, and how it ended goes out at once", async () => {
		const did: Act[] = [], lines: string[] = [], s = make(did, lines);
		await s.act("0a0a0a0a", stop);
		await s.act("0a0a0a0a", stop);
		expect(did).toEqual([stop]);
		expect(doneIn(lines)).toEqual([{ re: "0a0a0a0a" }]);
		await make(did, lines).act("0a0a0a0a", stop);
		expect(did).toHaveLength(1);
	});
	test("one that is refused, or is not on the list, says why and does nothing", async () => {
		const did: Act[] = [], lines: string[] = [];
		await make(did, lines, "이미 끝난 작업이에요").act("0b0b0b0b", stop);
		expect(doneIn(lines)).toEqual([{ re: "0b0b0b0b", error: "이미 끝난 작업이에요" }]);
		await make(did, lines).act("0c0c0c0c", undefined);
		expect(doneIn(lines).find(d => d.re === "0c0c0c0c")?.error).toBeTruthy();
		expect(did).toEqual([]);
	});
});

describe("the reader's side", () => {
	const peer: SelfChatPeer = { name: "컴퓨터A", keyword: "pc", reply_prefix: "[pc]" };
	const rec = (id: number, body: string, me = true): Rec => ({ id, fromEntity: me ? 3 : 4, time: 1_800_000_000_000 + id, message: { content: { body } } });

	test("a tapped answer reads as the owner's line in its own conversation; a stop, a refused answer and the live line are no lines", () => {
		const a = (c: string): Act => ({ action: "answer", card: "k", c, q: "질문", n: 2, label: "아니요", note: "나중에요" });
		const recs = [rec(1, `pc ${actText("0a0a0a0a", a("main"))}`), rec(2, `pc ${actText("0b0b0b0b", a(TAG))}`), rec(3, `pc ${actText("0c0c0c0c", { action: "stop", c: "main", since: AT })}`), rec(4, encodeLive("[pc]", live())!), rec(5, `pc ${actText("0d0d0d0d", a("main"))}`)];
		const lines = linesOf(recs, 3, peer, undefined, undefined, new Set(["0d0d0d0d"]));
		expect(lines.map(l => [l.id, l.me, l.text])).toEqual([[1, true, "2) 아니요 - 나중에요"]]);
		expect(linesOf(recs, 3, peer, TAG).map(l => l.id)).toEqual([2]);
	});
	test("what was there first is read; later lines are unread until he reads or writes there, and all of it outlives the room's messages and a restart", () => {
		const file = join(dir, "reads.json"), line = (id: number, me = false) => ({ id, at: id, me, text: `글 ${id}` }), open = () => createRelayReads(file, () => {});
		const count = (r: ReturnType<typeof open>, lines: Map<string, ReturnType<typeof line>[]>) => Object.fromEntries(r.take("pc", "[pc]", lines).map(c => [c.c, [c.unread, c.last?.text]]));
		expect(count(open(), new Map([["main", [line(1), line(2)]]]))).toEqual({ main: [0, "글 2"] });
		expect(count(open(), new Map([["main", [line(1), line(2), line(3), line(4)]], [TAG, [line(5)]]]))).toEqual({ main: [2, "글 4"], [TAG]: [1, "글 5"] });
		const r = open();
		r.read("pc", "main", 3);
		expect(count(open(), new Map())).toEqual({ main: [1, "글 4"], [TAG]: [1, "글 5"] });
		expect(count(open(), new Map([["main", [line(4), line(6, true)]]]))).toEqual({ main: [0, "글 6"], [TAG]: [1, "글 5"] });
	});
	test("a conversation's history adds what the room does not hold and repeats nothing the room has", () => {
		const said = [{ at: 1000, me: true, text: "정리해 주세요" }, { at: 2000, me: false, text: "✅ 다 했어요" }];
		const h = decodeHistory(encodeHistory("", TAG, { v: 1, at: 1, said }).trim().slice(`#${TAG}`.length))!;
		expect(withHistory([{ id: 7, at: 2500, me: false, text: "다 했어요" }], h).map(l => l.text)).toEqual(["정리해 주세요", "다 했어요"]);
		const link = "보고서는 https://x.example/f?sig=abcdef0123456789 에 있어요", linked = decodeHistory(encodeHistory("", TAG, { v: 1, at: 1, said: [{ at: 2000, me: false, text: link }] }).trim().slice(`#${TAG}`.length))!;
		expect(linked.said[0]!.text).not.toContain("x.example");
		expect(withHistory([{ id: 7, at: 2500, me: false, text: link }], linked).map(l => l.text)).toEqual([link]);
	});
	test("saved read positions stay bounded while keeping main and every unread conversation", () => {
		const file = join(dir, "reads-cap.json"), r = createRelayReads(file, () => {});
		const initial = new Map<string, Array<{ id: number; at: number; me: boolean; text: string }>>();
		initial.set("main", [{ id: 1, at: 1, me: false, text: "main" }]);
		for (let i = 1; i <= 250; i++) initial.set(chatTag(`lane:old-${i}`), [{ id: i + 1, at: i + 1, me: false, text: `old ${i}` }]);
		r.take("pc", "[pc]", initial);
		const unreadTag = chatTag("lane:unread");
		r.take("pc", "[pc]", new Map([[unreadTag, [{ id: 2, at: 2, me: false, text: "unread" }]]]));
		const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, { convs: Record<string, unknown> }>;
		const keys = Object.keys(saved.pc!.convs);
		expect(keys.length).toBeLessThanOrEqual(202);
		expect(keys).toContain("main");
		expect(keys).toContain(unreadTag);
	});
});
