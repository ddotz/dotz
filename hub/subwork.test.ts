import { afterEach, expect, test } from "bun:test";
import { emitEventActivity, endSubagents, findSubagent, onSubagentChange } from "./activity.ts";
import { bindSubWork, createSubAnnouncer, SUB_WORK_TEXT, subTitle, subWork } from "./subwork.ts";

const sources: string[] = [];
const track = (s: string) => (sources.push(s), s);
afterEach(() => {
	while (sources.length) endSubagents(sources.pop()!);
});

test("subTitle picks description, then non-generic agent, then name, then fallback", () => {
	expect(subTitle({ id: "s1", description: "  코드\n분석  ", agent: "research" })).toBe("코드 분석");
	expect(subTitle({ id: "s2", agent: "research", name: "R1" })).toBe("research");
	expect(subTitle({ id: "s3", agent: "subagent", name: "R1" })).toBe("R1");
	expect(subTitle({ id: "s4", agent: "subagent" })).toBe("서브에이전트");
});

test("subWork maps running, done, failed and aborted subagent states to FoundWork", () => {
	const src = track("subwork-map");
	emitEventActivity(src, { type: "subagent", update: { id: "sw-run", description: "조사", status: "running" } });
	expect(subWork("sw-run")).toMatchObject({ work: { id: "sw-run", description: "조사", status: "running" }, raw: "running" });

	emitEventActivity(src, { type: "subagent", update: { id: "sw-run", status: "done" } });
	expect(subWork("sw-run")).toMatchObject({ work: { id: "sw-run", status: "done" }, raw: "done" });

	emitEventActivity(src, { type: "subagent", update: { id: "sw-fail", description: "실패 작업", status: "running" } });
	emitEventActivity(src, { type: "subagent", update: { id: "sw-fail", status: "failed" } });
	expect(subWork("sw-fail")).toMatchObject({ work: { id: "sw-fail", status: "failed" }, raw: "failed" });

	emitEventActivity(src, { type: "subagent", update: { id: "sw-abort", description: "중단 작업", status: "running" } });
	endSubagents(src);
	expect(subWork("sw-abort")).toMatchObject({ work: { id: "sw-abort", status: "failed", cancelled: true }, raw: "cancelled" });
	expect(subWork("sw-missing")).toBeUndefined();
});

test("createSubAnnouncer posts once per (target, id) and skips when no target is active", () => {
	const posted: { target: string; text: string; id: string; source: string }[] = [];
	const a = createSubAnnouncer({
		targetOf: s => (s === "orchestrator" ? "web" : undefined),
		post: (target, text, id, source) => void posted.push({ target, text, id, source }),
	});
	const sub = { id: "tc-1", description: "문서 요약", status: "running" as const, started_at: 1, updated_at: 1 };
	expect(a.announce("orchestrator", sub)).toBe(true);
	expect(a.announce("orchestrator", sub)).toBe(false);
	expect(a.announce("unknown", sub)).toBe(false);
	expect(a.has("web", "tc-1")).toBe(true);
	expect(a.has("web", "tc-2")).toBe(false);
	expect(posted).toEqual([{ target: "web", text: SUB_WORK_TEXT("문서 요약"), id: "tc-1", source: "orchestrator" }]);
});

test("onSubagentChange fires on spawn and status transitions, and bindSubWork routes main, conv and lane while skipping quiet turns", async () => {
	const posted: { target: string; text: string; id: string; source: string }[] = [];
	let sweeps = 0;
	let mainTurn: { target?: string; quiet?: boolean } | undefined = { target: "web" };
	let convTurn: { target?: string; quiet?: boolean } | undefined = { target: "ch:42" };
	const unsubSeen: [string, string, boolean][] = [];
	const off = onSubagentChange((s, sub, spawned) => unsubSeen.push([s, sub.id, spawned]));
	const announcer = bindSubWork({
		mainCurrent: () => mainTurn,
		convOf: key => (key === "ch:42" ? { primary: "ch:42", current: () => convTurn } : undefined),
		hasLane: name => name === "alpha",
		post: (target, text, id, source) => void posted.push({ target, text, id, source }),
		sweep: () => void sweeps++,
	});
	try {
		const orchSrc = track("orchestrator");
		emitEventActivity(orchSrc, { type: "subagent", update: { id: "sb-main", description: "메인 조사", status: "running" } });
		emitEventActivity(orchSrc, { type: "subagent", update: { id: "sb-main", status: "running", tool: "read" } });
		emitEventActivity(orchSrc, { type: "subagent", update: { id: "sb-main", status: "done" } });

		mainTurn = { target: "web", quiet: true };
		emitEventActivity(orchSrc, { type: "subagent", update: { id: "sb-quiet", description: "조용한 체크", status: "running" } });

		const convSrc = track("conv:ch:42");
		emitEventActivity(convSrc, { type: "subagent", update: { id: "sb-conv", description: "채널 분석", status: "running" } });

		const laneSrc = track("lane:alpha");
		emitEventActivity(laneSrc, { type: "subagent", update: { id: "sb-lane", description: "세션 구현", status: "running" } });

		const ghostSrc = track("lane:ghost");
		emitEventActivity(ghostSrc, { type: "subagent", update: { id: "sb-ghost", description: "없는 세션", status: "running" } });

		await Promise.resolve();
		expect(posted).toEqual([
			{ target: "web", text: "서브에이전트를 시작했어요: 메인 조사", id: "sb-main", source: "orchestrator" },
			{ target: "ch:42", text: "서브에이전트를 시작했어요: 채널 분석", id: "sb-conv", source: "conv:ch:42" },
			{ target: "lane:alpha", text: "서브에이전트를 시작했어요: 세션 구현", id: "sb-lane", source: "lane:alpha" },
		]);
		expect(announcer.has("web", "sb-main")).toBe(true);
		expect(announcer.has("web", "sb-quiet")).toBe(false);
		expect(findSubagent("sb-conv")?.description).toBe("채널 분석");
		expect(sweeps).toBeGreaterThanOrEqual(4);
		expect(unsubSeen.filter(([, id]) => id === "sb-main")).toEqual([
			["orchestrator", "sb-main", true],
			["orchestrator", "sb-main", false],
		]);
	} finally {
		announcer.stop();
		off();
	}
});

test("bindSubWork posts subagent cards to the working session even on handed work with a foreign target", async () => {
	const posted: { target: string; text: string; id: string; source: string }[] = [];
	let mainTurn: { target?: string; quiet?: boolean; from?: string } | undefined = { target: "ch:42", from: "ch:42" };
	let convTurn: { target?: string; quiet?: boolean; from?: string } | undefined = { target: "web", from: "main" };
	const announcer = bindSubWork({
		mainCurrent: () => mainTurn,
		convOf: key => (key === "ch:42" ? { primary: "ch:42", current: () => convTurn } : undefined),
		hasLane: () => false,
		post: (target, text, id, source) => void posted.push({ target, text, id, source }),
		sweep: () => {},
	});
	try {
		emitEventActivity(track("orchestrator"), { type: "subagent", update: { id: "sb-handed-main", description: "카드 렌더 점검", status: "running" } });
		emitEventActivity(track("conv:ch:42"), { type: "subagent", update: { id: "sb-handed-conv", description: "채널 확인", status: "running" } });
		await Promise.resolve();
		expect(posted).toEqual([
			{ target: "web", text: "서브에이전트를 시작했어요: 카드 렌더 점검", id: "sb-handed-main", source: "orchestrator" },
			{ target: "ch:42", text: "서브에이전트를 시작했어요: 채널 확인", id: "sb-handed-conv", source: "conv:ch:42" },
		]);
		expect(announcer.has("web", "sb-handed-main")).toBe(true);
		expect(announcer.has("ch:42", "sb-handed-main")).toBe(false);
	} finally {
		announcer.stop();
	}
});
