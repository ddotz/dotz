import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cfg, now, paths } from "./config.ts";
import { emit, type HubEvent, onEmit } from "./events.ts";
import { sendWeb } from "./intake.ts";
import { hooks, lanes, ownerNotes, resetLaneStateForTest, setStatus, type Lane } from "./lanestate.ts";
import { installLaneHandlers } from "./lanewire.ts";
import { allNotices, ignoreNotice, markJudging, openChoices, resetNoticesForTest } from "./notices.ts";
import { queue } from "./outbound.ts";

const savedOutlang = Reflect.get(cfg, "output_language");
const realDeliver = queue.deliver;
const seen: HubEvent[] = [];
const waiters: ((e: HubEvent) => void)[] = [];

beforeAll(() => {
	Reflect.set(cfg, "output_language", "off");
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	queue.deliver = (() => false) as typeof queue.deliver;
	onEmit(e => {
		seen.push(e);
		if (e.kind === "lane_report" || (e.kind === "out" && String(e.source ?? "").startsWith("lane:"))) {
			for (const w of waiters.splice(0)) w(e);
		}
	});
});

afterAll(() => {
	queue.deliver = realDeliver;
	Reflect.set(cfg, "output_language", savedOutlang);
	delete process.env.DOTZ_NO_ORCHESTRATOR;
	resetLaneStateForTest();
	resetNoticesForTest();
});

beforeEach(() => {
	resetLaneStateForTest();
	resetNoticesForTest();
	installLaneHandlers();
	seen.length = 0;
	waiters.length = 0;
});

function makeLane(name: string, extra: Partial<Lane> = {}): Lane {
	mkdirSync(join(paths.lanes, name), { recursive: true });
	const lane = {
		name,
		cwd: join(paths.lanes, name),
		model: "sonnet",
		status: "idle",
		startedAt: now(),
		reports: 0,
		lastText: "",
		ctx: { tokens: 0, limit: 200_000, compaction: { state: "idle" } },
		...extra,
	} as Lane;
	lanes.set(name, lane);
	return lane;
}

const clockNow = () => Date.parse(now());
const askCard = (lane: string, title = "어느 방식으로 진행할까요?", ts = new Date(clockNow() - 60_000).toISOString()) => {
	emit("inbox", { ts, kind: "lane_report", source: `lane:${lane}`, lane, text: `[ask] ${title}\n결정: ${title}\n**1) 방법 A**\n**2) 방법 B**` });
	return allNotices().find(n => n.kind === "decision" && n.title === title)!;
};

test("lane report <resolves> settles the lane's open choice card before stripHandoff and strips the tag from output", async () => {
	const lane = makeLane("res-rep");
	const card = askCard("res-rep", "배포 대상을 정할까요?");
	markJudging(openChoices("lane:res-rep"), { ts: new Date(clockNow() - 10_000).toISOString(), text: "스테이징으로 올려줘" });
	const done = new Promise<HubEvent>(r => waiters.push(r));
	hooks.report(lane, "[done] 스테이징으로 올렸어요.\n<resolves>배포 대상을 정할까요</resolves>", false);
	const ev = await done;
	expect(ev.text).not.toContain("<resolves>");
	const updated = allNotices().find(n => n.id === card.id)!;
	expect(updated.decision).toMatchObject({ state: "answered", resolved: true, closed_how: "words", words: "스테이징으로 올려줘" });
});

test("lane mid-turn owner note <resolves> settles the lane's open choice card before stripHandoff", async () => {
	makeLane("res-note");
	const card = askCard("res-note", "캐시 정책을 바꿀까요?");
	const done = new Promise<HubEvent>(r => waiters.push(r));
	ownerNotes.asked("res-note", "m1");
	ownerNotes.text("res-note", "캐시 정책 반영할게요.\n<resolves>캐시 정책을 바꿀까요</resolves>", false);
	const ev = await done;
	expect(ev.text).not.toContain("<resolves>");
	const updated = allNotices().find(n => n.id === card.id)!;
	expect(updated.decision).toMatchObject({ state: "answered", resolved: true });
});

test("sendWeb on a lane filters open choices with isCardRelevant so phatic acks never strand judging", async () => {
	const steered: string[] = [];
	const lane = makeLane("rel-lane", {
		status: "working",
		proc: {
			pid: 1,
			send: (t: string) => void steered.push(t),
			abort: () => {},
			kill: () => {},
			exited: new Promise(() => {}),
		} as unknown as Lane["proc"],
	});
	const card = askCard("rel-lane", "로그 레벨을 바꿀까요?");
	await sendWeb({ lane: lane.name, channel: "web", text: "고마워", mode: "default", login: "local" });
	expect(allNotices().find(n => n.id === card.id)!.decision!.judging).toBeUndefined();
	await sendWeb({ lane: lane.name, channel: "web", text: "2번으로 바꿔줘", mode: "default", login: "local" });
	expect(allNotices().find(n => n.id === card.id)!.decision!.judging).toBeUndefined();
	const card2 = askCard("rel-lane", "캐시 전략을 고를까요?", new Date(clockNow() - 5000).toISOString());
	await sendWeb({ lane: lane.name, channel: "web", text: "캐시 전략은 나중에 보고 먼저 테스트하자", mode: "default", login: "local" });
	expect(allNotices().find(n => n.id === card2.id)!.decision!.judging).toMatchObject({ text: "캐시 전략은 나중에 보고 먼저 테스트하자" });
});

test("lane idle/exit without lane_report clears judging via keepOpen", () => {
	const lane = makeLane("idle-lane", { status: "working", unreported: false });
	const card = askCard("idle-lane", "빌드 옵션을 바꿀까요?");
	const saidAt = new Date(clockNow() - 5000).toISOString();
	markJudging(openChoices("lane:idle-lane"), { ts: saidAt, text: "빌드 옵션 검토해줘" });
	expect(allNotices().find(n => n.id === card.id)!.decision!.judging).toBeDefined();
	setStatus(lane, "idle");
	expect(allNotices().find(n => n.id === card.id)!.decision!.judging).toBeUndefined();
	expect(allNotices().find(n => n.id === card.id)!.decision!.kept_open).toEqual({ at: saidAt });

	const lane2 = makeLane("exit-lane", { status: "working", unreported: true, lastText: "doing work" });
	const card2 = askCard("exit-lane", "서버 포트를 바꿀까요?");
	markJudging(openChoices("lane:exit-lane"), { ts: saidAt, text: "서버 포트 확인해줘" });
	setStatus(lane2, "exited");
	expect(allNotices().find(n => n.id === card2.id)!.decision!.judging).toBeUndefined();
	expect(allNotices().find(n => n.id === card2.id)!.decision!.kept_open).toEqual({ at: saidAt });
});

test("onDecisionClosed clears lane.pendingAsk only when no open decision cards remain for that lane", () => {
	const lane = makeLane("clr-lane", { pendingAsk: { text: "[ask] 질문 1", at: now() } });
	const c1 = askCard("clr-lane", "첫째 질문할까요?", new Date(clockNow() - 40_000).toISOString());
	const c2 = askCard("clr-lane", "둘째 질문할까요?", new Date(clockNow() - 30_000).toISOString());
	expect(ignoreNotice(c1.id).status).toBe(200);
	expect(lane.pendingAsk).toBeDefined();
	expect(ignoreNotice(c2.id).status).toBe(200);
	expect(lane.pendingAsk).toBeUndefined();
});
