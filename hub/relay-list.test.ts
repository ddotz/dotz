import { describe, expect, test } from "bun:test";
import { normalizeSelfChat, type SelfChatConfig } from "./jandi-selfchat.ts";
import { decodeListPart, encodeList, isListText, LIST_MARK, type ListPart, parseWatch, watchText, wholeList, withList } from "./relay-list.ts";
import { decodeSnapshot, MAX_SNAPSHOT_CHARS, projectTag, type SnapProject, type Snapshot } from "./relay-snapshot.ts";
import { createSnapshotSender, LIVE_GAP_MS, MIN_GAP_MS, WATCH_MS } from "./relay-snapshot-send.ts";

const rows = (n: number, note = "무엇을 하는 프로젝트인지 적은 한 줄이에요"): SnapProject[] =>
	Array.from({ length: n }, (_, i) => ({ key: `ch:${900000 + i}`, name: `프로젝트 ${i}`, note, tag: projectTag(`ch:${900000 + i}`), state: "none", from: "ch" }));
const snap = (projects: SnapProject[], extra: Partial<Snapshot> = {}): Snapshot => ({ v: 1, at: 100, projects, sessions: [], monitors: [], todos: { open: 0, items: [] }, notices: [], ...extra });
const partsOf = (lines: string[]) => lines.map(l => decodeListPart(l.slice("[a] ".length))!);

describe("every project over several lines", () => {
	test("no line is over the room's limit and together they are the whole list; one missing part is no list", () => {
		const all = rows(90), lines = encodeList("[a]", 5, all);
		expect(lines.length).toBeGreaterThan(1);
		for (const l of lines) expect(l.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(wholeList(partsOf(lines).reverse())).toEqual({ at: 5, projects: all });
		expect(wholeList(partsOf(lines).slice(1))).toBeUndefined();
		const newer = partsOf(encodeList("[a]", 9, all)).slice(1);   // the newest one is still on its way: the last whole one stands
		expect(wholeList([...partsOf(lines), ...newer])!.at).toBe(5);
		expect(wholeList([{ v: 1, at: 12, part: 1, of: 2, projects: all.slice(0, 1) }, { v: 1, at: 12, part: 2, of: 3, projects: all.slice(1, 2) }])).toBeUndefined();
	});

	test("a line that is not a part, or not the owner's word that he is looking, is neither", () => {
		for (const t of ["안녕", `${LIST_MARK} {broken`, `${LIST_MARK} {"v":1,"at":1,"part":3,"of":2,"projects":[]}`, `${LIST_MARK} {"op":"watch"}`]) expect(decodeListPart(t)).toBeUndefined();
		expect(parseWatch(watchText({ list: true }))).toEqual({ list: true });
		expect(parseWatch(`${LIST_MARK} {"op":"delete"}`)).toBeUndefined();
		expect(isListText(`#a1b2c3d4 ${LIST_MARK} {}`)).toBe(true);
	});

	test("the newer of status and list says how a project is; the list only adds what the status counted but did not name", () => {
		const [a, b, c] = rows(3) as [SnapProject, SnapProject, SnapProject];
		const list = { at: 90, projects: [{ ...a, name: "예전 이름" }, b, c] };
		expect(withList(snap([a], { more: 1 }), list)).toMatchObject({ projects: [a, b] });
		expect(withList(snap([a], { more: 1 }), list).more).toBeUndefined();
		expect(withList(snap([a]), list).projects).toEqual([a]);   // a whole status: b and c are gone there
		expect(withList(snap([a], { more: 2 }), { ...list, at: 200 }).projects[0]!.name).toBe("예전 이름");
		expect(withList(snap([a], { more: 5 }), undefined).more).toBe(5);
	});
});

describe("the sender while a reader looks", () => {
	const cfg = normalizeSelfChat({ enabled: true, team_id: 1, room_id: 2, member_id: 3, bot_id: 4, reply_prefix: "[a]", share_status: true }) as SelfChatConfig;
	function rig(n: number) {
		const s = { now: 1_000_000, all: rows(n), open: 0, posts: [] as string[], kept: undefined as { sentAt: number; snap: Snapshot } | undefined };
		const sender = createSnapshotSender({
			config: () => cfg,
			build: () => snap(s.all.slice(0, 30), { at: s.now, todos: { open: s.open, items: [] }, ...(n > 30 ? { more: n - 30 } : {}) }),
			projects: async () => s.all,
			post: async t => void s.posts.push(t),
			now: () => s.now,
			store: { load: () => s.kept, save: v => void (s.kept = v) },
		});
		const taken = () => { const kinds = s.posts.splice(0).map(p => (decodeSnapshot(p.slice(4)) ? "status" : "list")); return [...new Set(kinds)]; };
		return { s, sender, taken };
	}

	test("a change goes out a minute after the last post instead of half an hour, and only while he looks", async () => {
		const { s, sender, taken } = rig(3);
		await sender.tick();
		expect(taken()).toEqual(["status"]);
		s.open = 1;
		s.now += LIVE_GAP_MS;
		await sender.tick();
		expect(taken()).toEqual([]);   // nobody looks: MIN_GAP_MS holds
		await sender.watch({ list: false });
		expect(taken()).toEqual(["status"]);
		s.open = 2;
		s.now += LIVE_GAP_MS - 1;
		await sender.tick();
		expect(taken()).toEqual([]);
		s.now += 1;
		await sender.tick();
		expect(taken()).toEqual(["status"]);
		s.open = 3;
		s.now += WATCH_MS;
		await sender.tick();
		expect(taken()).toEqual([]);
		s.now += MIN_GAP_MS;
		await sender.tick();
		expect(taken()).toEqual(["status"]);
	});

	test("every project goes out once for a reader that lacks some, then only when one the status leaves out changed", async () => {
		const { s, sender, taken } = rig(60);
		await sender.tick();
		expect(taken()).toEqual(["status"]);   // no reader said it understands the list
		await sender.watch({ list: true });
		expect(wholeList(partsOf(s.posts.filter(p => p.includes(LIST_MARK))))).toMatchObject({ projects: s.all } satisfies Partial<{ projects: ListPart["projects"] }>);
		taken();
		s.now += LIVE_GAP_MS;
		await sender.watch({ list: false });
		expect(taken()).toEqual([]);
		s.all = s.all.with(55, { ...s.all[55]!, name: "바뀐 이름" });
		s.now += LIVE_GAP_MS;
		await sender.tick();
		expect(taken()).toEqual(["list"]);
	});

	test("a deleted top-30 project replaced by a new one triggers a fresh list so the old list cannot resurrect it", async () => {
		const { s, sender, taken } = rig(36);
		await sender.tick();
		await sender.watch({ list: true });
		taken();
		const replacement: SnapProject = { key: "ch:999999", name: "새 프로젝트", tag: projectTag("ch:999999"), state: "none", from: "ch" };
		s.all = [replacement, ...s.all.slice(1)];
		s.now += LIVE_GAP_MS;
		await sender.tick();
		const listParts = partsOf(s.posts.filter(p => p.includes(LIST_MARK)));
		expect(taken()).toEqual(["status", "list"]);
		const merged = withList(snap(s.all.slice(0, 30), { at: s.now, more: 6 }), wholeList(listParts));
		expect(merged.projects.some(p => p.key === "ch:900000")).toBe(false);
		expect(merged.projects.map(p => p.key)).toEqual(s.all.map(p => p.key));
	});

	test("a failed list post is retried on the next tick instead of being marked sent", async () => {
		const all = rows(60);
		let now = 1_000_000, failList = true;
		const posts: string[] = [];
		let kept: { sentAt: number; snap: Snapshot } | undefined;
		const sender = createSnapshotSender({
			config: () => cfg,
			build: () => snap(all.slice(0, 30), { at: now, more: 30 }),
			projects: async () => all,
			post: async t => {
				if (failList && t.includes(LIST_MARK)) throw new Error("jandi down");
				posts.push(t);
			},
			now: () => now,
			store: { load: () => kept, save: v => void (kept = v) },
		});
		await sender.tick();
		posts.length = 0;
		await sender.watch({ list: true });
		expect(posts.filter(p => p.includes(LIST_MARK))).toHaveLength(0);
		failList = false;
		now += LIVE_GAP_MS;
		await sender.tick();
		expect(wholeList(partsOf(posts.filter(p => p.includes(LIST_MARK))))).toMatchObject({ projects: all });
	});
});
