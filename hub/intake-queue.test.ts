import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BURST_WAIT_MS, DATA_DIR, DEFAULTS, paths } from "./config.ts";
import { bursts, createOwnerAmbientStager, dropPending, flushQueue, inboxText, intake, sendWeb } from "./intake.ts";
import { awaiting, flushPending, queue } from "./outbound.ts";
import { createSpace } from "./spaces.ts";
import { onEmit, type HubEvent } from "./events.ts";
import { lanes, type Lane } from "./lanestate.ts";
import { orch } from "./orchestrator.ts";
import { enqueue, queueItems, take } from "./queue.ts";
import { advance, flush } from "./runtime/test-clock.ts";

const was = orch.status;
const events: HubEvent[] = [];
onEmit(e => void events.push(e));
afterEach(() => {
	orch.status = was;
	delete process.env.DOTZ_NO_ORCHESTRATOR;
	dropPending("web");
	for (const i of queueItems().filter(q => q.target === "main" || q.target === "lane:gone-lane" || q.target === "lane:gone-once")) take(i.id);
	lanes.delete("gone-lane");
	lanes.delete("gone-once");
});

test("inbound defaults keep dead-air short (coalesce 400ms, burst wait 3000ms)", () => {
	expect(DEFAULTS.coalesce_ms).toBe(400);
	expect(BURST_WAIT_MS).toBe(3_000);
});

test("a message queued for a stopped main flushes directly without re-entering the coalesce timer", () => {
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	orch.status = "stopped";
	const before = events.length;
	const item = enqueue("main", "아직 거기 있나요");
	flushQueue("main");
	expect(queueItems().filter(i => i.target === "main")).toEqual([]);
	expect(bursts.has("web")).toBe(false);
	const added = events.slice(before);
	expect(added.some(e => e.kind === "message" && e.text === "아직 거기 있나요")).toBe(true);
	expect(added.some(e => e.kind === "delivery" && (e as { ref?: string }).ref === item.id)).toBe(true);
});

test("a message queued for a working main still waits", () => {
	orch.status = "working";
	enqueue("main", "기다려요");
	flushQueue("main");
	expect(queueItems().filter(i => i.target === "main").map(i => i.text)).toEqual(["기다려요"]);
	expect(bursts.has("web")).toBe(false);
});

test("a message queued for an exited lane is sent, and a lane that cannot resume says so instead of leaving the message queued in silence", async () => {
	lanes.set("gone-lane", { name: "gone-lane", cwd: "/tmp", model: "m", status: "exited", startedAt: "", reports: 0, ctx: { compaction: { state: "idle" } } } as unknown as Lane);
	enqueue("lane:gone-lane", "계속 해 주세요");
	flushQueue("lane:gone-lane");
	await flush();
	expect(events.some(e => String((e as { text?: string }).text).includes("세션 gone-lane은(는) 이미 끝나서 전달하지 못했어요"))).toBe(true);
	expect(queueItems().filter(i => i.target === "lane:gone-lane")).toHaveLength(1);
});

test("a lane that cannot resume is logged and told once across the 5 s sweeps, not at every sweep", async () => {
	lanes.set("gone-once", { name: "gone-once", cwd: "/tmp", model: "m", status: "exited", startedAt: "", reports: 0, ctx: { compaction: { state: "idle" } } } as unknown as Lane);
	enqueue("lane:gone-once", "또 안 가는 메시지");
	const failures = (): number => readFileSync(paths.log, "utf8").split("\n").filter(l => l.includes("queued web messages for lane:gone-once not sent")).length;
	const told = (): number => events.filter(e => String((e as { text?: string }).text).includes("세션 gone-once은(는) 이미 끝나서 전달하지 못했어요")).length;
	const [logged0, told0] = [failures(), told()];
	for (let sweep = 0; sweep < 4; sweep++) {
		flushQueue("lane:gone-once");
		await flush();
	}
	expect(failures() - logged0).toBe(1);
	expect(told() - told0).toBe(1);
	expect(queueItems().filter(i => i.target === "lane:gone-once")).toHaveLength(1);
});

test("inboxText never injects proactive-context into untrusted mail or watch turns", () => {
	const spaceId = `sec-boundary-${Date.now()}`;
	const spaceDir = join(DATA_DIR, "spaces", spaceId);
	try {
		createSpace(DATA_DIR, {
			id: spaceId,
			title: "발리 신혼여행 비밀 비교",
			description: "발리 리조트 비밀 예산",
			archetype: "compare",
			html: "<div>secret</div>",
		});
		const mailPrompt = inboxText({
			kind: "mail",
			channel: "mail:m1",
			text: "발리 신혼여행 리조트 견적 안내입니다",
		});
		expect(mailPrompt).not.toContain("<proactive-context>");
		expect(mailPrompt).not.toContain(spaceId);

		const watchPrompt = inboxText({
			kind: "watch",
			watch: "bali-watch",
			reason: "changed",
			channel: "web",
			text: "발리 신혼여행 리조트 변동 감지",
		});
		expect(watchPrompt).not.toContain("<proactive-context>");
		expect(watchPrompt).not.toContain(spaceId);

		const ownerPrompt = inboxText({
			kind: "message",
			channel: "web",
			author: "owner",
			text: "발리 신혼여행 비밀 비교 열어줘",
		});
		expect(ownerPrompt).toContain("<proactive-context>");
		expect(ownerPrompt).toContain(spaceId);
	} finally {
		rmSync(spaceDir, { recursive: true, force: true });
		const idxFile = join(DATA_DIR, "spaces", "index.json");
		try {
			const parsed = JSON.parse(readFileSync(idxFile, "utf8")) as { spaces?: Array<{ id?: string }> };
			if (Array.isArray(parsed.spaces)) {
				parsed.spaces = parsed.spaces.filter(s => s.id !== spaceId);
				writeFileSync(idxFile, JSON.stringify(parsed, null, 2));
			}
		} catch (err) {
			void err;
		}
	}
});

test("createOwnerAmbientStager avoids premature firing, cross-target merge, and later/rewrite premature flush", () => {
	const stager = createOwnerAmbientStager();
	const mk = (key: string, target: string, text: string, promptText: string, steered = false) => ({
		key,
		target,
		from: "owner",
		text,
		at: "2026-12-27T01:00:00Z",
		startedAtMs: 1000,
		contextMessages: [],
		promptText,
		steered,
	});

	stager.stage("main", mk("k1", "web", "첫 번째 질문", "P1"));
	stager.onTurnStart("main", "P1");
	stager.stage("main", mk("k2", "ch:123", "다른 채널 대기 질문", "P2"));

	const ended1 = stager.onTurnEnd("main", "P1", { deferredTargets: [], rewritePending: false });
	expect(ended1).toHaveLength(1);
	expect(ended1[0]!.target).toBe("web");
	expect(ended1[0]!.text).toBe("첫 번째 질문");

	stager.onTurnStart("main", "P2");
	stager.stage("main", mk("k2b", "ch:123", "같은 채널 보충", "P2b", true));
	stager.stage("main", mk("k3", "web", "다른 타겟 스티어", "P3", true));
	const ended2 = stager.onTurnEnd("main", "P2", { deferredTargets: [], rewritePending: false });
	expect(ended2.find(e => e.target === "ch:123")?.text).toBe("다른 채널 대기 질문\n같은 채널 보충");
	expect(ended2.find(e => e.target === "web")?.text).toBe("다른 타겟 스티어");

	stager.stage("main", mk("k4", "web", "워커 필요한 질문", "P4"));
	stager.onTurnStart("main", "P4");
	expect(stager.onTurnEnd("main", "P4", { deferredTargets: ["web"] })).toEqual([]);
	expect(stager.onTurnEnd("main", undefined, { deferredTargets: ["web"] })).toEqual([]);
	const afterWorker = stager.onTurnEnd("main", undefined, { deferredTargets: [] });
	expect(afterWorker).toHaveLength(1);
	expect(afterWorker[0]!.key).toBe("k4");

	stager.stage("main", mk("k5", "web", "리라이트될 질문", "P5"));
	stager.onTurnStart("main", "P5");
	expect(stager.onTurnEnd("main", "P5", { rewritePending: true })).toEqual([]);
	const afterRewrite = stager.onTurnEnd("main", "[dotz gateway] rewrite", { rewritePending: false });
	expect(afterRewrite).toHaveLength(1);
	expect(afterRewrite[0]!.key).toBe("k5");

	stager.stage("main", mk("k6", "web", "웹 유지", "P6"));
	stager.stage("main", mk("k7", "ch:999", "채널 취소", "P7"));
	stager.clearTarget("main", "ch:999");
	stager.onTurnStart("main", "P6");
	const kept = stager.onTurnEnd("main", "P6");
	expect(kept.map(k => k.key)).toEqual(["k6"]);
});

test("createOwnerAmbientStager arms and flushes on gateway-wrapped prompts without prematurely flushing queued turns", () => {
	const stager = createOwnerAmbientStager();
	const inbox1 = "[dotz inbox] web msg=m-turn1 from owner\n오사카 호텔 후보 비교 정리해줘";
	const inbox2 = "[dotz inbox] ch:200 msg=m-turn2 from owner\n도쿄 항공권 가격도 확인해줘";
	const wrapped1 = `[turnHeader]\n<cardsNote>\n${inbox1}\n<askerNotes>`;
	const wrapped2 = `[turnHeader]\n<cardsNote>\n${inbox2}\n<askerNotes>`;

	stager.stage("main", {
		key: "owner:m-turn1",
		target: "web",
		from: "owner",
		text: "오사카 호텔 후보 비교 정리해줘",
		at: "2026-12-27T02:00:00Z",
		startedAtMs: 1000,
		contextMessages: [],
		promptText: inbox1,
	});
	stager.stage("main", {
		key: "owner:m-turn2",
		target: "ch:200",
		from: "owner",
		text: "도쿄 항공권 가격도 확인해줘",
		at: "2026-12-27T02:00:05Z",
		startedAtMs: 1005,
		contextMessages: [],
		promptText: inbox2,
	});

	stager.onTurnStart("main", wrapped1);
	stager.onTurnStart("main", wrapped1);
	const ended1 = stager.onTurnEnd("main", wrapped1, { deferredTargets: [], rewritePending: false });
	expect(ended1.map(e => e.key)).toEqual(["owner:m-turn1"]);

	expect(stager.onTurnEnd("main", wrapped1, { deferredTargets: [], rewritePending: false })).toEqual([]);

	stager.onTurnStart("main", wrapped2);
	const ended2 = stager.onTurnEnd("main", inbox2, { deferredTargets: [], rewritePending: false });
	expect(ended2.map(e => e.key)).toEqual(["owner:m-turn2"]);
});

test("choice picks and decision replies flush immediately with any pending burst without waiting coalesce or burst delay", () => {
	const T = "t-pick-now";
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	const before = events.length;
	try {
		intake({ ts: new Date().toISOString(), kind: "message", source: "discord", channel: T, author: "local", text: "먼저 보낸 말", mid: "m-pre" }, T, "m-pre");
		expect(bursts.has(T)).toBe(true);
		intake({ ts: new Date().toISOString(), kind: "message", source: "web", channel: T, author: "local", text: "1) 진행해 주세요", mid: "m-pick", decision: "n1", picks: [{ q: "진행할까요?", n: 1, label: "진행해 주세요" }] }, T, "m-pick");
		expect(bursts.has(T)).toBe(false);
		const refs = events.slice(before).filter(e => e.kind === "delivery").map(e => (e as { ref?: string }).ref);
		expect(refs).toEqual(["m-pre", "m-pick"]);
	} finally {
		awaiting.delete(T);
		dropPending(T);
		delete process.env.DOTZ_NO_ORCHESTRATOR;
	}
});

test("steer mode flushes immediately instead of waiting BURST_WAIT_MS behind an awaiting message", () => {
	const T = "t-steer-now";
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	const before = events.length;
	try {
		awaiting.set(T, [{ ref: "m-prev", by: "m-prev" }]);
		intake({ ts: new Date().toISOString(), kind: "message", source: "web", channel: T, author: "local", text: "잠깐 방향 바꿔줘", mid: "m-steer", mode: "steer" }, T, "m-steer");
		expect(bursts.has(T)).toBe(false);
		const refs = events.slice(before).filter(e => e.kind === "delivery").map(e => (e as { ref?: string }).ref);
		expect(refs).toEqual(["m-steer"]);
	} finally {
		awaiting.delete(T);
		dropPending(T);
		delete process.env.DOTZ_NO_ORCHESTRATOR;
	}
});

test("inboxText skips proactive-context on button pick turns", () => {
	const spaceId = `pick-skip-${Date.now()}`;
	const spaceDir = join(DATA_DIR, "spaces", spaceId);
	try {
		createSpace(DATA_DIR, {
			id: spaceId,
			title: "발리 신혼여행 비밀 비교",
			description: "발리 리조트 비밀 예산",
			archetype: "compare",
			html: "<div>secret</div>",
		});
		const pickPrompt = inboxText({
			kind: "message",
			channel: "web",
			author: "owner",
			text: "1) 발리 신혼여행 비밀 비교 진행해 주세요",
			decision: "n-bali",
			picks: [{ q: "발리 신혼여행 비밀 비교", n: 1, label: "발리 신혼여행 비밀 비교 진행해 주세요" }],
		});
		expect(pickPrompt).not.toContain("<proactive-context>");
		expect(pickPrompt).not.toContain(spaceId);
		const steerPrompt = inboxText({
			kind: "message",
			channel: "web",
			author: "owner",
			mode: "steer",
			text: "발리 신혼여행 비밀 비교에서 예산 빼고 정리해줘",
		});
		expect(steerPrompt).not.toContain("<proactive-context>");
		expect(steerPrompt).not.toContain(spaceId);
	} finally {
		rmSync(spaceDir, { recursive: true, force: true });
		const idxFile = join(DATA_DIR, "spaces", "index.json");
		try {
			const parsed = JSON.parse(readFileSync(idxFile, "utf8")) as { spaces?: Array<{ id?: string }> };
			if (Array.isArray(parsed.spaces)) {
				parsed.spaces = parsed.spaces.filter(s => s.id !== spaceId);
				writeFileSync(idxFile, JSON.stringify(parsed, null, 2));
			}
		} catch {}
	}
});

test("single interactive web send flushes at 0ms while discord waits coalesce_ms, and interrupt bypasses burst wait", async () => {
	const W = "t-web-instant";
	const D = "t-discord-coalesce";
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	try {
		intake({ ts: new Date().toISOString(), kind: "message", source: "web", channel: W, author: "local", text: "바로 보내기", mid: "m-w1" }, W, "m-w1");
		intake({ ts: new Date().toISOString(), kind: "message", source: "discord", channel: D, author: "owner", text: "디스코드 대기", mid: "m-d1" }, D, "m-d1");
		await advance(0);
		expect(bursts.has(W)).toBe(false);
		expect(bursts.has(D)).toBe(true);
		await advance(DEFAULTS.coalesce_ms);
		expect(bursts.has(D)).toBe(false);

		awaiting.set(W, [{ ref: "m-active", by: "m-active" }]);
		intake({ ts: new Date().toISOString(), kind: "message", source: "web", channel: W, author: "local", text: "중단 후 새 요청", mid: "m-int", mode: "interrupt" }, W, "m-int");
		expect(bursts.has(W)).toBe(false);
	} finally {
		awaiting.delete(W);
		awaiting.delete(D);
		dropPending(W);
		dropPending(D);
		delete process.env.DOTZ_NO_ORCHESTRATOR;
	}
});

test("deferred [later] awaiting entry does not trigger BURST_WAIT_MS on next interactive web message", async () => {
	const T = "t-later-defer";
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	try {
		queue.deliver("오래 걸리는 조사", { target: T, replyTo: "m-later", owner: true });
		queue.onPrompt("오래 걸리는 조사");
		queue.workersSpawned([{ id: "w-later-1", description: "조사" }]);
		queue.onAnswer("[later]");
		queue.settleTurn();
		expect(queue.deferredOpen().some(d => d.target === T && d.replyTo === "m-later")).toBe(true);
		awaiting.set(T, [{ ref: "m-later", by: "m-later" }]);
		intake({ ts: new Date().toISOString(), kind: "message", source: "web", channel: T, author: "local", text: "다른 질문 하나만", mid: "m-next" }, T, "m-next");
		await advance(0);
		expect(bursts.has(T)).toBe(false);
	} finally {
		queue.markAnswered("m-later");
		flushPending();
		awaiting.delete(T);
		dropPending(T);
		delete process.env.DOTZ_NO_ORCHESTRATOR;
	}
});

test("lane interrupt returns immediately without blocking HTTP and delivers once the aborted lane goes idle", async () => {
	const name = "int-lane";
	let aborted = 0;
	const sent: string[] = [];
	const fakeLane = {
		name,
		cwd: "/tmp",
		model: "m",
		status: "working",
		startedAt: new Date().toISOString(),
		reports: 0,
		ctx: { compaction: { state: "idle" } },
		proc: {
			abort: () => { aborted++; },
			send: (text: string) => { sent.push(text); },
		},
	} as unknown as Lane;
	lanes.set(name, fakeLane);
	try {
		let resolved = false;
		const p = sendWeb({ lane: name, channel: "web", text: "새 지시", mode: "interrupt", login: "local" }).then(() => { resolved = true; });
		await flush();
		expect(resolved).toBe(true);
		expect(aborted).toBe(1);
		expect(sent).toEqual([]);
		fakeLane.status = "idle";
		await advance(40);
		await p;
		expect(sent.some(t => t.includes("새 지시"))).toBe(true);
	} finally {
		clearTimeout(fakeLane.watchdog);
		lanes.delete(name);
		dropPending(`lane:${name}`);
	}
});

test("pending.json writes are coalesced and flushed cleanly by flushPending", () => {
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	const pendingFile = join(DATA_DIR, "pending.json");
	try {
		flushPending();
		queue.deliver("coalesce-p1", { target: "web", replyTo: "cp1", owner: true });
		queue.deliver("coalesce-p2", { target: "web", replyTo: "cp2", owner: true });
		flushPending();
		const onDisk = JSON.parse(readFileSync(pendingFile, "utf8")) as Array<{ replyTo?: string }>;
		expect(onDisk.some(p => p.replyTo === "cp1")).toBe(true);
		expect(onDisk.some(p => p.replyTo === "cp2")).toBe(true);
	} finally {
		queue.markAnswered("cp1");
		queue.markAnswered("cp2");
		flushPending();
		delete process.env.DOTZ_NO_ORCHESTRATOR;
	}
});
