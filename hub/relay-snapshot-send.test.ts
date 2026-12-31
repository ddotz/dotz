import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type Project, projectChat, projectState } from "./custom.ts";
import { normalizeSelfChat, type SelfChatConfig } from "./jandi-selfchat.ts";
import { decodeDetail, isRelayData, PROJECT_MARK } from "./relay-project.ts";
import { buildSnapshot, createSnapshotSender, DETAIL_GAP_MS, type DetailSources, HEARTBEAT_MS, MIN_GAP_MS, type SnapshotSources, snapshotFileStore, TICK_MS, WATCH_MS } from "./relay-snapshot-send.ts";
import { chatTag, decodeSnapshot, encodeSnapshot, isProjectTag, MAX_SNAPSHOT_CHARS, normalizeSnapshot, projectTag, SNAPSHOT_MARK, type Snapshot, snapshotChanged, splitChatTag } from "./relay-snapshot.ts";

const TOKEN = `sk-${"a1B2c3D4".repeat(4)}`;
const HOME = homedir();
const HOME_PATH = join(HOME, "work", "main.ts");
const FORBIDDEN_KEYS = ["cwd", "path", "url", "repo", "sessionFile", "channel", "watch", "schedule", "project_title", "scope"];

const sources = (over: Partial<SnapshotSources> = {}): SnapshotSources => ({
	projects: [{ key: "ch:1", name: "결제", note: "payments", live: 2 }],
	sessions: [
		{ name: "s-one", title: "fix login", cwd: HOME_PATH, repo: join(HOME, "repo"), sessionFile: join(HOME, "one-session"), status: "running", live: true, waiting: true, lastReportAt: "2026-01-01T00:00:00Z", startedAt: "2025-12-31T00:00:00Z", channel: "ch:99" },
		{ name: "s-two", status: "done", live: false, startedAt: "2025-12-30T00:00:00Z" },
	],
	monitors: [
		{ name: "site", watch: "site-1", kind: "watch", channel: "ch:5", last_result: "ok", connection: "connected", last_run: "2026-01-01T00:00:00Z", next_run: "2026-01-01T01:00:00Z", last_summary: "see https://example.test/a?token=abc", project: "ch:5", project_title: "p", scope: "project" },
	],
	todos: { open: 3, items: ["write tests"] },
	notices: [{ updated: "2026-01-01T00:00:00Z", tone: "fail", title: `build failed in ${HOME_PATH} with ${TOKEN}` }],
	...over,
});

const keysOf = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(keysOf) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)]) : []);

describe("buildSnapshot", () => {
	test("copies no path, address or channel field, and a token or home path in a title is masked once encoded", () => {
		const snap = buildSnapshot(sources(), 1000);
		expect(snap).toMatchObject({ v: 1, at: 1000, todos: { open: 3, items: ["write tests"] } });
		expect(snap.projects).toEqual([{ key: "ch:1", name: "결제", note: "payments", live: 2, tag: projectTag("ch:1") }]);
		expect(snap.sessions.map(s => s.name)).toEqual(["s-one", "s-two"]);
		expect(snap.sessions[0]).toMatchObject({ live: true, waiting: true, at: "2026-01-01T00:00:00Z" });
		expect(snap.sessions[1]!.at).toBe("2025-12-30T00:00:00Z");
		expect(snap.monitors[0]).toMatchObject({ name: "site", result: "ok", conn: "connected", last: "2026-01-01T00:00:00Z", next: "2026-01-01T01:00:00Z" });
		const found = keysOf(snap).filter(k => FORBIDDEN_KEYS.includes(k));
		expect(found).toEqual([]);
		expect(JSON.stringify(snap)).not.toContain("https://");
		expect(JSON.stringify(snap)).not.toContain("ch:5");

		const text = encodeSnapshot("[b]", snap)!;
		expect(text.startsWith(`[b] ${SNAPSHOT_MARK} `)).toBe(true);
		expect(text).not.toContain(TOKEN);
		expect(text).not.toContain(HOME);
		expect(decodeSnapshot(text.slice("[b] ".length))!.notices[0]!.title).toContain("build failed");
	});

	test("a project with a conversation of its own carries its tag, never the conversation's target", () => {
		const snap = buildSnapshot(sources({ projects: [{ key: "dir:a", name: "프로젝트A", target: "ch:42" }, { key: "dir:b", name: "프로젝트B" }] }), 1);
		expect(snap.projects).toEqual([{ key: "dir:a", name: "프로젝트A", chat: chatTag("ch:42"), tag: projectTag("dir:a") }, { key: "dir:b", name: "프로젝트B", tag: projectTag("dir:b") }]);
		expect(chatTag("ch:42")).toMatch(/^[0-9a-f]{8}$/);
		const text = encodeSnapshot("[b]", snap)!;
		expect(text).not.toContain("ch:42");
		expect(decodeSnapshot(text.slice("[b] ".length))!.projects[0]!.chat).toBe(chatTag("ch:42"));
		expect(normalizeSnapshot({ ...snap, projects: [{ key: "k", name: "n", chat: "ch:42" }] })!.projects[0]).toEqual({ key: "k", name: "n" });   // only a tag passes
	});

	test("every project carries the tag its project screen is asked by, from its key: one with no conversation too, and a new session or a work channel does not change it", () => {
		const one = (target?: string) => buildSnapshot(sources({ projects: [{ key: "dir:~/a", name: "a", ...(target ? { target } : {}) }] }), 1).projects[0]!;
		expect(one()).toEqual({ key: "dir:~/a", name: "a", tag: projectTag("dir:~/a") });
		expect([one("lane:s1").tag, one("lane:s2").tag, one("ch:42").tag]).toEqual([one().tag, one().tag, one().tag]);
		expect(projectTag("ch:42")).not.toBe(chatTag("ch:42"));
		expect(decodeSnapshot(encodeSnapshot("[b]", buildSnapshot(sources({ projects: [{ key: "dir:~/a", name: "a" }] }), 1))!.slice("[b] ".length))!.projects[0]!.tag).toBe(projectTag("dir:~/a"));
		expect(isProjectTag(projectTag("dir:~/a"), "dir:~/a", "lane:s2")).toBe(true);
		expect(isProjectTag(chatTag("lane:s2"), "dir:~/a", "lane:s2")).toBe(true);
		expect(isProjectTag(chatTag("lane:s1"), "dir:~/a", "lane:s2")).toBe(false);
		expect(isProjectTag(projectTag("dir:~/b"), "dir:~/a")).toBe(false);
	});

	test("a project without a channel is reached through its session, as this computer's own project screen does: the live one, else the newest", () => {
		const lane = (name: string, live = false, more = {}) => ({ name, status: live ? "working" : "idle", live, lastText: "", reports: 0, ...more });
		const prj = (over: Partial<Project>): Project => ({ key: "dir:~/a", name: "a", pinned: false, lanes: [], ...over });
		expect(projectChat(prj({ channel: { id: "42", name: "결제" }, lanes: [lane("s1", true)] }))).toBe("ch:42");
		expect(projectChat(prj({ lanes: [lane("newest"), lane("running", true), lane("old")] }))).toBe("lane:running");
		expect(projectChat(prj({ lanes: [lane("newest"), lane("old")] }))).toBe("lane:newest");
		expect(projectChat(prj({}))).toBeUndefined();   // a pinned folder with no session has no conversation here either
		const snap = buildSnapshot(sources({ projects: [{ key: "dir:~/a", name: "a", target: "lane:running" }] }), 1);
		expect(snap.projects[0]!.chat).toBe(chatTag("lane:running"));
	});

	test("each project carries one state word the reader's list row shows, and only a word the reader knows passes", () => {
		const lane = (name: string, more = {}) => ({ name, status: "idle", live: false, lastText: "", reports: 0, ...more });
		const prj = (lanes: Project["lanes"], paused = false): Project => ({ key: "dir:~/a", name: "a", pinned: false, lanes, ...(paused ? { record: { paused: true, updated: "2026-01-01T00:00:00Z" } } : {}) });
		expect(projectState(prj([lane("s", { live: true, status: "working" }), lane("t", { live: true, waiting: true })]))).toBe("ask");
		expect(projectState(prj([lane("s", { live: true, status: "working" })]))).toBe("run");
		expect(projectState(prj([lane("s")]))).toBe("idle");
		expect(projectState(prj([]))).toBe("none");
		expect(projectState(prj([lane("s", { live: true, waiting: true })], true))).toBe("paused");
		const snap = buildSnapshot(sources({ projects: [{ key: "dir:a", name: "A", state: "ask" }, { key: "dir:b", name: "B" }] }), 1);
		expect(snap.projects).toEqual([{ key: "dir:a", name: "A", tag: projectTag("dir:a"), state: "ask" }, { key: "dir:b", name: "B", tag: projectTag("dir:b") }]);
		const text = encodeSnapshot("[b]", snap)!;
		expect(decodeSnapshot(text.slice("[b] ".length))!.projects[0]!.state).toBe("ask");
		expect(normalizeSnapshot({ ...snap, projects: [{ key: "k", name: "n", state: "바빠요" }] })!.projects[0]).toEqual({ key: "k", name: "n" });
	});

	test("a live session is listed before an ended one and carries its chat tag while ended ones do not", () => {
		const snap = buildSnapshot(sources({ sessions: [{ name: "old", status: "done", live: false }, { name: "now", status: "running", live: true }] }), 1);
		expect(snap.sessions.map(s => s.name)).toEqual(["now", "old"]);
		expect(snap.sessions[0]!.chat).toBe(chatTag("lane:now"));
		expect(snap.sessions[1]!.chat).toBeUndefined();
		const text = encodeSnapshot("[b]", snap)!;
		expect(decodeSnapshot(text.slice("[b] ".length))!.sessions[0]!.chat).toBe(chatTag("lane:now"));
		expect(normalizeSnapshot({ ...snap, sessions: [{ name: "now", status: "running", live: true, chat: "lane:now" }] })!.sessions[0]!.chat).toBeUndefined();
	});

	test("60 projects and 60 monitors still encode within the limit, marked cut", () => {
		const long = "x".repeat(300);
		const big = sources({
			projects: Array.from({ length: 60 }, (_, i) => ({ key: `ch:${i}-${long}`, name: `project ${i} ${long}`, note: long, live: 1 })),
			monitors: Array.from({ length: 60 }, (_, i) => ({ name: `monitor ${i} ${long}`, kind: "watch" as const, last_result: "ok" as const, last_summary: long, last_run: "2026-01-01T00:00:00Z", next_run: "2026-01-01T01:00:00Z" })),
		});
		const snap = buildSnapshot(big, 1);
		const whole = `${SNAPSHOT_MARK} ${JSON.stringify(normalizeSnapshot(snap))}`;
		expect(whole.length).toBeGreaterThan(MAX_SNAPSHOT_CHARS);
		const text = encodeSnapshot("[b]", snap)!;
		expect(text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(decodeSnapshot(text.slice("[b] ".length))!.cut).toBe(true);
	});

	test("a monitor that fails is among the ones that are kept when there is no room for all", () => {
		const long = "가".repeat(100), monitors = Array.from({ length: 40 }, (_, i) => ({ name: `monitor ${i} ${long}`, kind: "watch" as const, last_result: i === 39 ? "fail" as const : "ok" as const, last_summary: long }));
		const back = decodeSnapshot(encodeSnapshot("", buildSnapshot(sources({ monitors }), 1))!)!;
		expect(back.monitors.length).toBeLessThan(40);
		expect(back.monitors[0]!.result).toBe("fail");
	});

	test("sessions, monitors and notices make room before a project goes: every project is still listed, with why it is in the list", () => {
		const long = "가".repeat(70);
		const snap = buildSnapshot(sources({
			projects: Array.from({ length: 20 }, (_, i) => ({ key: `dir:/srv/shared/projects/folder-${i}`, name: `프로젝트${i}`, from: "pin" as const })),
			monitors: Array.from({ length: 12 }, (_, i) => ({ name: `monitor ${i} ${long}`, kind: "watch" as const, last_result: "ok" as const, last_summary: long, last_run: "2026-01-01T00:00:00Z", next_run: "2026-01-01T01:00:00Z" })),
		}), 1);
		const got = decodeSnapshot(encodeSnapshot("[b]", snap)!.slice("[b] ".length))!;
		expect(got.projects.map(p => [p.name, p.from])).toEqual(snap.projects.map(p => [p.name, "pin"]));
		expect(got.more).toBeUndefined();
		expect(got.cut).toBe(true);
	});

	test("projects that still do not fit are counted, so the reader can say how many are missing", () => {
		const snap = buildSnapshot(sources({ projects: Array.from({ length: 60 }, (_, i) => ({ key: `dir:/srv/shared/projects/${"x".repeat(80)}-${i}`, name: `project ${i}` })) }), 1);
		const text = encodeSnapshot("[b]", snap)!;
		const got = decodeSnapshot(text.slice("[b] ".length))!;
		expect(text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(got.projects.length).toBeGreaterThan(0);
		expect(got.projects.length + got.more!).toBe(60);
	});

	test("buildSnapshot keeps caller-provided overflow more and normalizeSnapshot ignores non-finite more", () => {
		const snap = buildSnapshot(sources({ projects: Array.from({ length: 30 }, (_, i) => ({ key: `dir:/srv/shared/projects/${"x".repeat(80)}-${i}`, name: `project ${i}` })), more: 10 }), 1);
		const text = encodeSnapshot("[b]", snap)!;
		const got = decodeSnapshot(text.slice("[b] ".length))!;
		expect(text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(got.projects.length + got.more!).toBe(40);
		expect(normalizeSnapshot({ ...snap, more: Number.POSITIVE_INFINITY })!.more).toBeUndefined();
	});

	test("too long with every project's note: the last notes go, never a project, and the first keeps its note", () => {
		const note = "설명".repeat(55);
		const snap = buildSnapshot(sources({
			projects: Array.from({ length: 20 }, (_, i) => ({ key: `ch:${i}`, name: `프로젝트${i}`, note })),
			notices: Array.from({ length: 5 }, () => ({ updated: "2026-01-01T00:00:00Z", tone: "ok", title: note })),
		}), 1);
		expect(`${SNAPSHOT_MARK} ${JSON.stringify(normalizeSnapshot(snap))}`.length).toBeGreaterThan(MAX_SNAPSHOT_CHARS);
		const text = encodeSnapshot("[b]", snap)!;
		expect(text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		const got = decodeSnapshot(text.slice("[b] ".length))!;
		expect(got.projects.map(p => p.name)).toEqual(snap.projects.map(p => p.name));
		expect(got.projects[0]!.note).toBe(note);
		expect(got.projects[19]!.note).toBeUndefined();
		expect(got.cut).toBe(true);
	});
});

describe("share_status in the self chat config", () => {
	test("only true turns it on", () => {
		const base = { enabled: true, team_id: 1, room_id: 2, member_id: 3, bot_id: 4 };
		expect(normalizeSelfChat({ ...base, share_status: true })).toMatchObject({ share_status: true });
		for (const v of [false, "true", 1, null, undefined, {}]) expect(normalizeSelfChat({ ...base, share_status: v })).not.toHaveProperty("share_status");
		expect(normalizeSelfChat(base)).not.toHaveProperty("share_status");
	});

	test("status_room_id is kept only as a positive whole number", () => {
		const base = { enabled: true, team_id: 1, room_id: 2, member_id: 3, bot_id: 4 };
		expect(normalizeSelfChat({ ...base, status_room_id: 9 })).toMatchObject({ status_room_id: 9 });
		for (const v of [0, -1, 1.5, "9", null, undefined]) expect(normalizeSelfChat({ ...base, status_room_id: v })).not.toHaveProperty("status_room_id");
	});
});

describe("createSnapshotSender", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "snap-send-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const cfg = (over: Partial<SelfChatConfig> = {}): SelfChatConfig =>
		normalizeSelfChat({ enabled: true, team_id: 1, room_id: 2, member_id: 3, bot_id: 4, reply_prefix: "[b]", share_status: true, status_room_id: 9, ...over })!;

	function rig(config: () => SelfChatConfig | undefined = () => cfg()) {
		const state = { now: 1_000_000, src: sources(), fail: false, posts: [] as string[], rooms: [] as number[], logs: [] as string[] };
		const store = snapshotFileStore(join(dir, "snapshot.json"));
		const make = () =>
			createSnapshotSender({
				config,
				build: () => buildSnapshot(state.src, state.now),
				post: async (text, room) => {
					if (state.fail) throw new Error("HTTP 500");
					state.posts.push(text);
					state.rooms.push(room);
				},
				now: () => state.now,
				store,
				log: m => state.logs.push(m),
			});
		return { state, store, make, sender: make() };
	}
	const changed = (state: { src: SnapshotSources }) => void (state.src = sources({ todos: { open: state.src.todos.open + 1, items: [] } }));

	test("posts the first time, then not while unchanged, and not within 30 minutes even when changed", async () => {
		const { state, sender } = rig();
		await sender.tick();
		expect(state.posts).toHaveLength(1);
		expect(state.posts[0]!.startsWith(`[b] ${SNAPSHOT_MARK} `)).toBe(true);
		state.now += 60_000;
		await sender.tick();
		expect(state.posts).toHaveLength(1);
		changed(state);
		state.now += MIN_GAP_MS - 120_000;
		await sender.tick();
		expect(state.posts).toHaveLength(1);
	});

	test("posts again after 30 minutes when changed, not when unchanged", async () => {
		const { state, sender } = rig();
		await sender.tick();
		state.now += MIN_GAP_MS + 1;
		await sender.tick();
		expect(state.posts).toHaveLength(1);
		changed(state);
		await sender.tick();
		expect(state.posts).toHaveLength(2);
	});

	test("posts after 6 hours even when unchanged", async () => {
		const { state, sender } = rig();
		await sender.tick();
		state.now += HEARTBEAT_MS - 1;
		await sender.tick();
		expect(state.posts).toHaveLength(1);
		state.now += 1;
		await sender.tick();
		expect(state.posts).toHaveLength(2);
	});

	test("a restart does not repost an unchanged snapshot", async () => {
		const { state, make, sender } = rig();
		await sender.tick();
		state.now += MIN_GAP_MS + 1;
		await make().tick();
		expect(state.posts).toHaveLength(1);
	});

	test("posts only into the status room, never into the self chat the owner reads", async () => {
		const { state, sender } = rig();
		await sender.tick();
		expect(state.rooms).toEqual([9]);
	});

	test("without a status room it posts into the self chat, as before the status room existed", async () => {
		const { state, sender } = rig(() => cfg({ status_room_id: undefined }));
		await sender.tick();
		expect(state.rooms).toEqual([2]);
	});

	test("posts nothing when the switch is off, the prefix is empty, or the chat is not ready", async () => {
		for (const c of [cfg({ share_status: undefined }), cfg({ reply_prefix: "" }), cfg({ enabled: false }), undefined]) {
			const { state, sender } = rig(() => c);
			await sender.tick();
			expect(state.posts).toEqual([]);
		}
	});

	test("a failed post is logged, never thrown, and tried again on the next tick", async () => {
		const { state, sender } = rig();
		state.fail = true;
		await sender.tick();
		expect(state.posts).toEqual([]);
		expect(state.logs.join("\n")).toContain("HTTP 500");
		state.fail = false;
		state.now += 1000;
		await sender.tick();
		expect(state.posts).toHaveLength(1);
	});

	test("a build that throws is logged and does not throw", async () => {
		const sender = createSnapshotSender({ config: () => cfg(), build: () => { throw new Error("boom"); }, post: async () => {}, now: () => 1, store: snapshotFileStore(join(dir, "s.json")), log: () => {} });
		await sender.tick();
	});
});

describe("snapshot the sender keeps", () => {
	test("a stored file that is not a snapshot is ignored", () => {
		const dir = mkdtempSync(join(tmpdir(), "snap-store-"));
		try {
			const store = snapshotFileStore(join(dir, "none.json"));
			expect(store.load()).toBeUndefined();
			const snap: Snapshot = buildSnapshot(sources(), 5);
			store.save({ sentAt: 7, snap });
			expect(store.load()).toMatchObject({ sentAt: 7 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("one project's detail, asked over the room", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "detail-send-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const TAG = chatTag("lane:s-one");
	const cfg = (over: Partial<SelfChatConfig> = {}): SelfChatConfig =>
		normalizeSelfChat({ enabled: true, team_id: 1, room_id: 2, member_id: 3, bot_id: 4, reply_prefix: "[b]", share_status: true, status_room_id: 9, ...over })!;
	const detailSrc = (over: Partial<DetailSources> = {}): DetailSources => ({
		name: "결제",
		purpose: `결제 화면을 고쳐요 ${HOME_PATH}`,
		state: "ask",
		info: { summary: "로그인 고치는 중", next: ["테스트 더하기"], blocked: [`키가 없어요 ${TOKEN}`] },
		lanes: [
			{ name: "s-two", status: "idle", live: false, waiting: false, line: "끝났어요", tone: "done", finishedAt: "2026-01-01T00:00:00Z", cwd: HOME_PATH, channel: "99" },
			{ name: "s-one", title: "fix login", status: "working", live: true, waiting: true, ask: "어느 쪽으로 할까요?", line: "고치는 중" },
		],
		results: [
			{ kind: "report", at: "2026-01-01T00:00:00Z", lane: "s-two", tone: "done", title: "끝났어요", text: "긴 본문" },
			{ kind: "commit", at: "2026-01-01T00:00:00Z", title: "abc", hash: "abc1234" },
		],
		threads: [{ id: "555", name: "배포 논의" }],
		...over,
	});

	function rig(config: () => SelfChatConfig | undefined = () => cfg()) {
		const state = { now: 1_000_000, src: detailSrc() as DetailSources | undefined, list: undefined as SnapshotSources | undefined, posts: [] as string[], rooms: [] as number[], writes: [] as unknown[][], refuse: "", logs: [] as string[] };
		const sender = createSnapshotSender({
			config,
			build: () => (state.list ? buildSnapshot(state.list, state.now) : undefined),
			detail: tag => (tag === TAG ? state.src : undefined),
			write: (tag, field, value) => {
				if (state.refuse) throw new Error(state.refuse);
				state.writes.push([tag, field, value]);
			},
			create: ask => {
				if (state.refuse) throw new Error(state.refuse);
				state.writes.push(["create", ask.title, ask.purpose]);
			},
			remove: (tag, archive) => {
				if (state.refuse) throw new Error(state.refuse);
				state.writes.push([tag, "delete", archive]);
			},
			post: async (text, room) => {
				state.posts.push(text);
				state.rooms.push(room);
			},
			now: () => state.now,
			store: snapshotFileStore(join(dir, "snapshot.json")),
			log: m => state.logs.push(m),
		});
		return { state, sender };
	}
	const answered = (text: string) => decodeDetail(splitChatTag(text.slice("[b] ".length)).text)!;

	test("a request is answered behind the project's tag in the status room, with only what the project screen shows, cleaned", async () => {
		const { state, sender } = rig();
		await sender.answer(TAG, { op: "get" });
		expect(state.rooms).toEqual([9]);
		expect(state.posts[0]!.startsWith(`[b] #${TAG} ${PROJECT_MARK} `)).toBe(true);
		const d = answered(state.posts[0]!);
		expect(d).toMatchObject({ name: "결제", state: "ask", summary: "로그인 고치는 중", next: ["테스트 더하기"], threads: [{ name: "배포 논의" }] });
		expect(d.sessions.map(s => [s.name, s.live, s.waiting, s.ask])).toEqual([["s-one", true, true, "어느 쪽으로 할까요?"], ["s-two", false, undefined, undefined]]);
		expect(d.reports).toEqual([{ lane: "s-two", at: "2026-01-01T00:00:00Z", tone: "done", title: "끝났어요" }]);
		expect(state.posts[0]!.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(state.posts[0]).not.toContain(TOKEN);
		expect(state.posts[0]).not.toContain(HOME);
		expect(keysOf(d).filter(k => FORBIDDEN_KEYS.includes(k) || k === "id" || k === "hash" || k === "text")).toEqual([]);
	});

	test("a long detail is cut under the relay limit and marked cut", async () => {
		const { state, sender } = rig();
		const many = Array.from({ length: 40 }, (_, i) => ({ name: `s-${i}`, title: "세션 ".repeat(20), status: "idle", live: false, waiting: true, line: "줄 ".repeat(60), ask: "질문 ".repeat(80) }));
		state.src = detailSrc({ lanes: many, threads: Array.from({ length: 40 }, (_, i) => ({ name: `스레드 ${i} ${"x".repeat(70)}` })) });
		await sender.answer(TAG, { op: "get" });
		expect(state.posts[0]!.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(answered(state.posts[0]!).cut).toBe(true);
	});

	test("a second request within a minute is not answered again; one after it is", async () => {
		const { state, sender } = rig();
		await sender.answer(TAG, { op: "get" });
		state.now += DETAIL_GAP_MS - 1;
		await sender.answer(TAG, { op: "get" });
		expect(state.posts).toHaveLength(1);
		state.now += 2;
		await sender.answer(TAG, { op: "get" });
		expect(state.posts).toHaveLength(2);
	});

	test("an unknown tag gets no answer and no write; nothing is answered while status sharing is off", async () => {
		const { state, sender } = rig();
		await sender.answer("00000000", { op: "get" });
		await sender.answer("00000000", { op: "set", field: "title", value: "x" });
		expect([state.posts, state.writes]).toEqual([[], []]);
		for (const c of [cfg({ share_status: undefined }), cfg({ reply_prefix: "" }), undefined]) {
			const off = rig(() => c);
			await off.sender.answer(TAG, { op: "set", field: "title", value: "x" });
			expect([off.state.posts, off.state.writes]).toEqual([[], []]);
		}
	});

	test("a write is applied, then answered at once with the fresh detail; a refused one is answered with the reason and nothing changed", async () => {
		const { state, sender } = rig();
		await sender.answer(TAG, { op: "get" });
		state.src = detailSrc({ name: "새 이름" });
		await sender.answer(TAG, { op: "set", field: "title", value: "새 이름" });
		expect(state.writes).toEqual([[TAG, "title", "새 이름"]]);
		expect(answered(state.posts[1]!)).toMatchObject({ name: "새 이름" });
		expect(answered(state.posts[1]!).error).toBeUndefined();
		state.refuse = "이름은 40자까지 쓸 수 있어요";
		await sender.answer(TAG, { op: "set", field: "title", value: "x".repeat(41) });
		expect(state.writes).toHaveLength(1);
		expect(answered(state.posts[2]!).error).toBe("이름은 40자까지 쓸 수 있어요");
	});

	test("a pin and a next-steps write go through the same write; the detail says whether the project is pinned and carries up to 8 next steps", async () => {
		const { state, sender } = rig();
		await sender.answer(TAG, { op: "set", field: "pinned", value: true });
		await sender.answer(TAG, { op: "set", field: "next", value: ["하나", "둘"] });
		expect(state.writes).toEqual([[TAG, "pinned", true], [TAG, "next", ["하나", "둘"]]]);
		expect(answered(state.posts[0]!).pinned).toBeUndefined();
		state.src = detailSrc({ pinned: true, info: { next: Array.from({ length: 10 }, (_, i) => `단계 ${i}`) } });
		state.now += DETAIL_GAP_MS;
		await sender.answer(TAG, { op: "get" });
		const d = answered(state.posts[2]!);
		expect([d.pinned, d.next.length]).toEqual([true, 8]);
	});

	test("while the reader has it open, a new report of the project re-posts the detail once on the next tick; not after the reader stopped asking", async () => {
		const { state, sender } = rig();
		await sender.answer(TAG, { op: "get" });
		state.now += TICK_MS;
		await sender.tick();
		expect(state.posts).toHaveLength(1);
		const report = (at: string) => detailSrc({ results: [{ kind: "report", at, lane: "s-one", tone: "done", title: "새 보고" }] });
		state.src = report("2026-01-02T00:00:00Z");
		state.now += TICK_MS;
		await sender.tick();
		expect(state.posts).toHaveLength(2);
		expect(answered(state.posts[1]!).reports[0]!.title).toBe("새 보고");
		state.now += TICK_MS;
		await sender.tick();
		expect(state.posts).toHaveLength(2);
		state.now += WATCH_MS;
		state.src = report("2026-01-03T00:00:00Z");
		await sender.tick();
		expect(state.posts).toHaveLength(2);
	});

	// The list as the reader last got it, then as it is after the request: one project more or less.
	const listed = (...names: string[]) => sources({ projects: names.map(n => ({ key: `dir:~/${n}`, name: n })) });
	const lastList = (state: { posts: string[] }) => decodeSnapshot(state.posts.at(-1)!.slice("[b] ".length))!.projects.map(p => p.name);

	test("a new name sends the list out at once too; next steps, which the list does not show, do not", async () => {
		const { state, sender } = rig();
		state.list = listed("프로젝트B");
		await sender.tick();
		state.now += TICK_MS;
		state.list = listed("프로젝트A");
		await sender.answer(TAG, { op: "set", field: "next", value: ["테스트"] });
		expect(state.posts).toHaveLength(2);   // the first list, the answer
		await sender.answer(TAG, { op: "set", field: "title", value: "프로젝트A" });
		expect(state.posts).toHaveLength(4);
		expect(lastList(state)).toEqual(["프로젝트A"]);
	});

	test("a new project asked with no tag is made through the web app's own create, and the list goes out at once, not 30 minutes later", async () => {
		const { state, sender } = rig();
		state.list = listed("프로젝트B");
		await sender.tick();
		state.now += TICK_MS;
		state.list = listed("프로젝트B", "프로젝트A");
		await sender.answer("", { op: "create", title: "프로젝트A", purpose: "정리" });
		expect(state.writes).toEqual([["create", "프로젝트A", "정리"]]);
		expect(state.posts).toHaveLength(2);
		expect(lastList(state)).toEqual(["프로젝트B", "프로젝트A"]);
		expect(state.rooms).toEqual([9, 9]);
	});

	test("a refused new project is answered in the self chat with the reason, where the reader shows that computer's chat; the list is not re-sent", async () => {
		const { state, sender } = rig();
		state.list = listed("프로젝트A");
		await sender.tick();
		state.refuse = "같은 이름의 프로젝트가 이미 있어요";
		await sender.answer("", { op: "create", title: "프로젝트A" });
		expect(state.writes).toEqual([]);
		expect(state.rooms).toEqual([9, 2]);
		expect(state.posts[1]!.startsWith("[b] ")).toBe(true);
		expect(state.posts[1]).toContain("같은 이름의 프로젝트가 이미 있어요");
		expect(isRelayData(state.posts[1]!.slice("[b] ".length))).toBe(false);
	});

	test("a delete goes through the web app's own delete and the list without it goes out at once; a refused one is answered on its detail with the reason", async () => {
		const { state, sender } = rig();
		state.list = listed("프로젝트A", "프로젝트B");
		await sender.tick();
		state.refuse = "실행 중인 세션이 있어서 지울 수 없어요: s-one";
		await sender.answer(TAG, { op: "delete", archive: true });
		expect(answered(state.posts[1]!).error).toBe("실행 중인 세션이 있어서 지울 수 없어요: s-one");
		state.refuse = "";
		state.now += TICK_MS;
		state.list = listed("프로젝트B");
		await sender.answer(TAG, { op: "delete", archive: false });
		expect(state.writes).toEqual([[TAG, "delete", false]]);
		expect(state.posts).toHaveLength(3);
		expect(lastList(state)).toEqual(["프로젝트B"]);
	});

	test("a hide goes through the same write as the pin and the list without it goes out at once", async () => {
		const { state, sender } = rig();
		state.list = listed("프로젝트A", "프로젝트B");
		await sender.tick();
		state.list = listed("프로젝트B");
		await sender.answer(TAG, { op: "set", field: "hidden", value: true });
		expect(state.writes).toEqual([[TAG, "hidden", true]]);
		expect(lastList(state)).toEqual(["프로젝트B"]);
	});

	test("when a project watched under an old chat tag is hidden or deleted by its project tag, refreshWatched evicts the stale chat tag immediately", async () => {
		const PTAG = projectTag("dir:~/a");
		const queried: string[] = [];
		let gone = false;
		let now = 1_000_000;
		const posts: string[] = [];
		const sender = createSnapshotSender({
			config: () => cfg(),
			build: () => buildSnapshot(gone ? listed("프로젝트B") : listed("프로젝트A", "프로젝트B"), now),
			detail: tag => {
				queried.push(tag);
				return !gone && (tag === TAG || tag === PTAG) ? detailSrc() : undefined;
			},
			write: () => {
				gone = true;
			},
			post: async text => {
				posts.push(text);
			},
			now: () => now,
			store: snapshotFileStore(join(dir, "snapshot.json")),
		});
		await sender.answer(TAG, { op: "get" });
		queried.length = 0;
		await sender.answer(PTAG, { op: "set", field: "hidden", value: true });
		expect(queried).toEqual([PTAG, TAG]);
		queried.length = 0;
		now += TICK_MS;
		await sender.tick();
		expect(queried).toEqual([]);
		expect(posts.length).toBeGreaterThanOrEqual(2);
	});

	test("the detail says whether the project has a work channel, so the reader offers delete for one and hide for one without", async () => {
		const { state, sender } = rig();
		state.src = detailSrc({ channel: true });
		await sender.answer(TAG, { op: "get" });
		expect(answered(state.posts[0]!).channel).toBe(true);
		state.src = detailSrc({ channel: false });
		state.now += DETAIL_GAP_MS;
		await sender.answer(TAG, { op: "get" });
		expect(answered(state.posts[1]!).channel).toBeUndefined();
		expect(buildSnapshot(sources(), 1).manage).toBe(true);
	});

	test("the snapshot says this computer answers detail requests, so a reader knows to ask", () => {
		expect(buildSnapshot(sources(), 1).detail).toBe(true);
		expect(normalizeSnapshot({ ...buildSnapshot(sources(), 1), detail: "yes" })!.detail).toBeUndefined();
		const { detail: _d, ...old } = buildSnapshot(sources(), 1);
		expect(snapshotChanged(old as Snapshot, buildSnapshot(sources(), 2))).toBe(true);
	});
});

describe("what counts as a change", () => {
	test("a watch's run times and last line or a session's report time alone are not a change; its result is", () => {
		const a = buildSnapshot(sources(), 1);
		const moved = buildSnapshot(sources({ monitors: [{ name: "site", kind: "watch", last_result: "ok", connection: "connected", last_run: "2026-01-02T00:00:00Z", next_run: "2026-01-02T01:00:00Z", last_summary: "other line" }], sessions: sources().sessions.map(s => ({ ...s, lastReportAt: "2026-02-01T00:00:00Z" })) }), 2);
		expect(snapshotChanged(a, moved)).toBe(false);
		const failed = buildSnapshot(sources({ monitors: [{ name: "site", kind: "watch", last_result: "fail", connection: "connected" }] }), 3);
		expect(snapshotChanged(a, failed)).toBe(true);
	});
});
