import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { numberedOf, storeCard } from "./approval-queue.ts";
import { newCtx, restBlockers, restGuard } from "./context.ts";
import { emit, activityItems, emitActivity } from "./events.ts";
import { liftQuotaBlocks, resetFallbackState } from "./fallback.ts";
import { sessionRuntime } from "./lanerun.ts";
import { installTerms, scrub } from "./public-scrub.ts";
import { QUICK_MODE_SECTIONS } from "./quick-chat.ts";
import { agy } from "./runtime/agy.ts";
import { claude, ClaudeFrames } from "./runtime/claude.ts";
import { eachSessionEvent } from "./session-events.ts";
import { stripMarkers } from "./tone.ts";
import { readTodo } from "./todo.ts";
import { runWatch } from "./kakao/watch.ts";
import { addMessage, BASE_LOG, BASE_TIME, makeFixtureDb, OWNER, ROOM } from "./kakao/fixture.ts";
import { patchSchedule, addSchedule, removeSchedule } from "./schedule.ts";
import { ownerOnlyCard, resolveNotices, answerDecision, laterNotice, resetNoticesForTest } from "./notices.ts";
import { items as noticeItems } from "./notices-store.ts";
import { cardBlock } from "./choices.ts";
import { handBackToLane } from "./lane-handback.ts";
import { lanes } from "./lanestate.ts";

describe("Track A audit regressions", () => {
	test("C1: events activity map bounds source count while keeping orchestrator", () => {
		emitActivity({ ts: new Date().toISOString(), kind: "activity", source: "orchestrator", type: "status", text: "alive" });
		for (let i = 0; i < 80; i++) {
			emitActivity({ ts: new Date().toISOString(), kind: "activity", source: `lane:audit-ev-${i}`, type: "status", text: `s${i}` });
		}
		expect(activityItems("orchestrator").length).toBeGreaterThan(0);
		expect(activityItems("lane:audit-ev-0").length).toBe(0);
		expect(activityItems("lane:audit-ev-79").length).toBe(1);
	});

	test("C1: todo cache capacity >= 256 avoids thrashing across 150 lanes", () => {
		const src = readFileSync(join(import.meta.dir, "todo.ts"), "utf8");
		const m = /TODO_CACHE_MAX\s*=\s*(\d+)/.exec(src);
		expect(Number(m?.[1] ?? 0)).toBeGreaterThanOrEqual(256);
		const dir = mkdtempSync(join(tmpdir(), "dotz-todo-cap-"));
		try {
			const f = join(dir, "s.jsonl");
			writeFileSync(f, `${JSON.stringify({ timestamp: "2026-12-04T00:00:00Z", message: { role: "toolResult", toolName: "todo", details: { phases: [{ name: "P1", tasks: [{ content: "A", status: "in_progress" }] }] } } })}\n`);
			expect(readTodo(f).phases.length).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("C2: agy rotates at context limit without restCompact and detects summaryStale from transcript CHECKPOINT", () => {
		expect(agy.caps.contextLimit).toBe("rotate");
		expect(agy.caps.restCompact).toBeUndefined();
		expect(typeof agy.summaryStale).toBe("function");
		const dir = mkdtempSync(join(tmpdir(), "dotz-agy-stale-"));
		try {
			const f = join(dir, "transcript.jsonl");
			writeFileSync(f, [
				JSON.stringify({ type: "USER_INPUT", content: "hi" }),
				JSON.stringify({ type: "CHECKPOINT", content: "summary" }),
			].join("\n") + "\n");
			expect(agy.summaryStale!(f)).toBe(false);
			writeFileSync(f, [
				JSON.stringify({ type: "USER_INPUT", content: "hi" }),
				JSON.stringify({ type: "CHECKPOINT", content: "summary" }),
				JSON.stringify({ type: "USER_INPUT", content: "follow up" }),
			].join("\n") + "\n");
			expect(agy.summaryStale!(f)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("C2: claude supports restCompact, contextLimit compact, and emits spend from total_cost_usd", () => {
		expect(claude.caps.restCompact).toBe(true);
		expect(claude.caps.contextLimit).toBe("compact");
		const frames = new ClaudeFrames();
		const evs = frames.push({
			type: "result",
			subtype: "success",
			total_cost_usd: 0.125,
			usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 },
			modelUsage: { "claude-sonnet-4-6": { contextWindow: 200000 } },
		});
		const spend = evs.find(e => e.type === "spend");
		expect(spend).toBeDefined();
		expect(spend && spend.type === "spend" ? spend.usd : 0).toBe(0.125);
		expect(spend && spend.type === "spend" ? spend.tokens : 0).toBe(1800);
	});

	test("C2: context restBlockers honors per-session blocked override independent of main restGuard", () => {
		const prev = restGuard.blocked;
		restGuard.blocked = () => true;
		try {
			const blockers = restBlockers(
				{ alive: true, canAbort: false, restCompact: true, idle: true, switching: false, failing: false, held: 0, workers: 0, limitHold: false, quietMs: 20 * 60_000, blocked: false } as any,
				newCtx(),
			);
			expect(blockers).toEqual([]);
		} finally {
			restGuard.blocked = prev;
		}
	});

	test("C2: session-events emits thinking_change from agy model effort suffix", () => {
		const dir = mkdtempSync(join(tmpdir(), "dotz-agy-eff-"));
		try {
			const f = join(dir, "transcript.jsonl");
			writeFileSync(f, `${JSON.stringify({ type: "PLANNER_RESPONSE", timestamp: "2026-12-04T00:00:00Z", model: "gemini-4-neon-xhigh", input_tokens: 1000, cache_read_tokens: 500, output_tokens: 100, status: "SUCCESS" })}\n`);
			const evs: any[] = [];
			eachSessionEvent({ file: f, runtime: "agy", label: "test" }, e => evs.push(e));
			expect(evs.some(e => e.kind === "thinking_change" && e.level === "xhigh")).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("C2: sessionRuntime recognizes agy transcript paths", () => {
		expect(sessionRuntime({ sessionFile: "/tmp/lanes/a/agy/antigravity-cli/brain/11111111-1111-1111-1111-111111111111/.system_generated/logs/transcript.jsonl" })).toBe("agy");
	});

	test("C3-T1-06: liftQuotaBlocks lifts non-Anthropic subscription pools while keeping API key pools", () => {
		resetFallbackState();
		const { DATA_DIR } = require("./config.ts");
		const file = join(DATA_DIR, "fallback-usage.json");
		const future = Date.now() + 3_600_000;
		writeFileSync(file, JSON.stringify({
			pools: {},
			blocked: {
				"agy/gemini-4-neon-high": { until: future, why: "quota" },
				"openai-codex/gpt-5": { until: future, why: "quota" },
				"key:/tmp/k": { until: future, why: "quota" },
			},
		}));
		const { forgetFallbackState } = require("./fallback.ts");
		forgetFallbackState();
		const lifted = liftQuotaBlocks(Date.now());
		expect(lifted).toBe(2);
		const after = JSON.parse(readFileSync(file, "utf8"));
		expect(after.blocked["agy/gemini-4-neon-high"]).toBeUndefined();
		expect(after.blocked["openai-codex/gpt-5"]).toBeUndefined();
		expect(after.blocked["key:/tmp/k"]).toBeDefined();
	});

	test("C3-T1-11: kakao watch enforces max_per_run in deps.draft mode and tolerates corrupt held.json", async () => {
		const dir = mkdtempSync(join(tmpdir(), "dotz-kk-max-"));
		try {
			const w = makeFixtureDb(join(dir, "k.sqlite"));
			const stateDir = join(dir, "state");
			const db = { async query(sql: string, params: unknown[] = []) { return w.query(sql).all(...params) as Record<string, unknown>[]; } };
			const config = { enabled: true, userId: OWNER, watch_chats: [String(ROOM.direct), String(ROOM.group)], auto_draft_chats: [String(ROOM.direct), String(ROOM.group)], max_per_run: 1, settle_seconds: 10 };
			const clock = (BASE_TIME + 200) * 1000;
			await runWatch({ db, config, stateDir, now: () => clock });
			writeFileSync(join(stateDir, "held.json"), "{corrupt");
			addMessage(w, { logId: BASE_LOG + 10n, chatId: ROOM.direct, authorId: 2001, message: "안녕", type: 1, sentAt: BASE_TIME + 50 });
			addMessage(w, { logId: BASE_LOG + 11n, chatId: ROOM.group, authorId: 2002, message: "문의", type: 1, sentAt: BASE_TIME + 50 });
			const drafted: string[] = [];
			const res = await runWatch({
				db,
				config,
				stateDir,
				now: () => clock,
				draft: async id => { drafted.push(id); return true; },
			});
			expect(res.code).toBe(0);
			expect(drafted.length).toBe(1);
			const heldAfter = JSON.parse(readFileSync(join(stateDir, "held.json"), "utf8"));
			expect(Object.keys(heldAfter).length).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("C3-T1-15: patchSchedule rejects every_minutes below MIN_EVERY_MINUTES", () => {
		const s = addSchedule({ text: "audit schedule test", in_minutes: 60, every_minutes: 10 });
		try {
			expect(() => patchSchedule(s.id, { every_minutes: 1 })).toThrow(/at least 5/i);
		} finally {
			removeSchedule(s.id);
		}
	});

	test("C4: stripMarkers removes confidence tags outside code fences while keeping file:// path links intact", () => {
		const raw = "확인 완료 `[High]` [01-notice-ko.js](file:///abs/path/01-notice-ko.js) [Medium]\n```\n[High]\n```";
		const out = stripMarkers(raw);
		expect(out).not.toContain("`[High]`");
		expect(out).not.toContain("[Medium]");
		expect(out).toContain("[01-notice-ko.js](file:///abs/path/01-notice-ko.js)");
		expect(out).toContain("```\n[High]\n```");
	});

	test("C4: numberedOf reads batch progress from subject line inside quote", () => {
		const text = "메일 초안이에요.\n> 받는이: test@example.com\n> 제목: 시험 A (6/10)\n\n본문";
		expect(numberedOf(text)).toEqual({ k: 6, total: 10 });
	});

	test("C4: quick-chat includes Finishing the mission section", () => {
		expect(QUICK_MODE_SECTIONS as readonly string[]).toContain("## Finishing the mission");
	});

	test("C4: public-scrub catches 3-char Korean names in config and business registration numbers", () => {
		const dir = mkdtempSync(join(tmpdir(), "dotz-scrub-ko-"));
		try {
			writeFileSync(join(dir, "config.json"), JSON.stringify({ owner: "홍길동", bot: "dotz" }));
			const terms = installTerms(dir);
			const r1 = scrub("담당자 홍길동님께 전달", terms);
			expect(r1.hits.length).toBeGreaterThan(0);
			expect(r1.text).not.toContain("홍길동");
			const r2 = scrub("사업자번호 123-45-67890 확인", []);
			expect(r2.hits).toContain("business id");
			expect(r2.text).not.toContain("123-45-67890");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("C5: switch touch hit area applies globally and triage list row shows live undo seconds", () => {
		const css = readFileSync(join(import.meta.dir, "..", "web", "css", "15-settings-pages.css"), "utf8");
		expect(css).toMatch(/\.hs-sw::before/);
		expect(css).not.toContain(":is(#notifications, #update, #runtime) .hs-sw::before");
		const js = readFileSync(join(import.meta.dir, "..", "web", "js", "30-triage.js"), "utf8");
		expect(js).not.toContain("TX(TQ_ST[st], { n: 0 })");
	});

	test("C3-T1-01: resolveNotices with ownerOnlyCard protects send approval cards", () => {
		resetNoticesForTest();
		emit("outbox", {
			ts: new Date().toISOString(),
			kind: "out",
			source: "orchestrator",
			target: "web",
			text: "[ask] 메일 초안이에요.\n> 받는이: a@example.com\n> 제목: 테스트\n> 본문\n\n결정: 메일을 보낼까요? (RTEST01)\n**1) 보내기** - 바로 보내요\n**2) 보내지 않기** - 닫아요",
		});
		const card = noticeItems.find(n => n.decision && n.title.includes("RTEST01"))!;
		expect(card).toBeDefined();
		expect(ownerOnlyCard(card)).toBe(true);
		const r = resolveNotices({ match: "메일을 보낼까요" }, undefined, ownerOnlyCard);
		expect(r.resolved).toBe(0);
		expect(card.decision?.state).toBe("open");
	});

	test("C3-T1-03: laterNotice cancels a pending 5-second answer hold", async () => {
		resetNoticesForTest();
		emit("outbox", {
			ts: new Date().toISOString(),
			kind: "out",
			source: "gateway",
			target: "alert",
			text: cardBlock({ subject: "배포", question: "지금 진행할까요?", options: [{ name: "진행", result: "바로 해요" }, { name: "보류", result: "기다려요" }] }),
		});
		const card = noticeItems.find(n => n.decision)!;
		let sent = 0;
		const res = await answerDecision(card.id, { n: 1, hold: true }, async () => { sent++; });
		expect(res.status).toBe(200);
		expect(card.decision?.hold?.state).toBe("held");
		const later = laterNotice(card.id, { for: "hour" });
		expect(later.status).toBe(200);
		expect(card.decision?.hold).toBeUndefined();
		expect(sent).toBe(0);
	});

	test("C3-T1-09: handBackToLane does not revive an ownerStopped exited lane", () => {
		const fake: any = { name: "audit-stopped-lane", status: "exited", ownerStopped: true, proc: undefined };
		lanes.set(fake.name, fake);
		try {
			handBackToLane(fake.name, "main", "완료했어요");
			expect(fake.handedBack).toBeUndefined();
			expect(fake.proc).toBeUndefined();
		} finally {
			lanes.delete(fake.name);
		}
	});
});
