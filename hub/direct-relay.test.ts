import { afterEach, expect, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NAME, paths } from "./config.ts";
import {
	canDirectRelay,
	createDirectRelayStore,
	DIRECT_BODY_MAX,
	DIRECT_COMPACT_LINE_MAX,
	DIRECT_DELIVERED_TTL_MS,
	DIRECT_FULL_WINDOW_MS,
	DIRECT_STORE_MAX,
	directRelay,
	parseRelayMode,
} from "./direct-relay.ts";
import { inboxText } from "./intake.ts";
import { persist, type Lane } from "./lanestate.ts";
import { routeLanes } from "./routes-lanes.ts";
import { MAIN } from "./session-key.ts";

afterEach(() => directRelay.clear());

test("parseRelayMode accepts direct/orchestrator and rejects other values", () => {
	expect(parseRelayMode("direct")).toBe("direct");
	expect(parseRelayMode("orchestrator")).toBe("orchestrator");
	expect(parseRelayMode(undefined)).toBeUndefined();
	expect(parseRelayMode("auto")).toBeUndefined();
	expect(parseRelayMode(42)).toBeUndefined();
});

test("canDirectRelay allows verified/clean [done], [fail], and owner-facing [ask] for main lanes by default", () => {
	expect(canDirectRelay({ raw: "[done] merged abc123", text: "[done] merged abc123", claimState: "verified" })).toBe(true);
	expect(canDirectRelay({ relay: "direct", raw: "[done] merged abc123", text: "[done] merged abc123", claimState: "reported" })).toBe(true);
	expect(canDirectRelay({ raw: "[done] plain done", text: "[done] plain done", claimProblems: [] })).toBe(true);
	expect(canDirectRelay({ raw: "[fail] build red", text: "[fail] build red" })).toBe(true);
	const ownerAsk = "[ask] 배포할까요?\n결정: 지금 배포할까요?\n**1) 지금**\n**2) 나중에**";
	expect(canDirectRelay({ raw: ownerAsk, text: ownerAsk })).toBe(true);
});

test("canDirectRelay still wakes main for orchestrator mode, non-main convs, ownerOnly, gateway notices, For-lines, orchestrator-only asks, contradicted [done], and non-direct tones", () => {
	// relay: "orchestrator"
	expect(canDirectRelay({ relay: "orchestrator", raw: "[done] ok", text: "[done] ok", claimState: "verified" })).toBe(false);
	// non-main origin or lane escalation
	expect(canDirectRelay({ from: "ch:123", raw: "[done] ok", text: "[done] ok", claimState: "verified" })).toBe(false);
	expect(canDirectRelay({ from: "lane:parent", raw: "[done] ok", text: "[done] ok", claimState: "verified" })).toBe(false);
	expect(canDirectRelay({ from: MAIN, raw: "[done] ok", text: "[done] ok", claimState: "verified" })).toBe(true);
	// ownerOnly
	expect(canDirectRelay({ ownerOnly: true, raw: "[done] ok", text: "[done] ok", claimState: "verified" })).toBe(false);
	// gateway notices
	expect(canDirectRelay({ raw: "[lane exited] code 1", text: "[lane exited] code 1" })).toBe(false);
	expect(canDirectRelay({ raw: "[lane error] stream timeout", text: "[lane error] stream timeout" })).toBe(false);
	// explicit For <bot>: line
	expect(canDirectRelay({ raw: `[done] shipped\n\nFor ${NAME}: release 1.2`, text: `[done] shipped\n\nFor ${NAME}: release 1.2`, claimState: "verified" })).toBe(false);
	expect(canDirectRelay({ raw: `[done] shipped\n\n${NAME} 몫: 없음`, text: `[done] shipped\n\n${NAME} 몫: 없음`, claimState: "verified" })).toBe(false);
	// orchestrator-only ask
	expect(canDirectRelay({ raw: `[ask] 재시작 필요\n\nFor ${NAME}: 재시작해 주세요`, text: `[ask] 재시작 필요\n\nFor ${NAME}: 재시작해 주세요` })).toBe(false);
	// contradicted / failed-check [done]
	expect(canDirectRelay({ raw: "[done] shipped", text: "[done] shipped", claimState: "reported", claimProblems: ["test failed"] })).toBe(false);
	// routine / untagged / wait
	expect(canDirectRelay({ raw: "[run] 2 of 5 done", text: "[run] 2 of 5 done" })).toBe(false);
	expect(canDirectRelay({ raw: "[wait] waiting on CI", text: "[wait] waiting on CI" })).toBe(false);
	expect(canDirectRelay({ raw: "just an untagged note", text: "just an untagged note" })).toBe(false);
});

test("store formats top 5 recent (<=1h) items up to 1500 chars, compacts older/>5 up to 5 additional, caps store size, replaces per lane, and consumes once", () => {
	const store = createDirectRelayStore();
	const now = 10_000_000;
	expect(store.formatForPrompt(now)).toBe("");

	// Replacing same lane keeps latest only
	store.record({ lane: "alpha", title: "Alpha", tone: "done", text: "[done] first", file: "/r/alpha.md", at: now - 5_000 });
	store.record({ lane: "alpha", title: "Alpha", tone: "fail", text: "[fail] second", file: "/r/alpha.md", at: now - 1_000 });
	expect(store.peek()).toHaveLength(1);
	expect(store.peek()[0]!.tone).toBe("fail");
	expect(store.peek()[0]!.text).toBe("[fail] second");

	// Long body clipping at DIRECT_BODY_MAX
	const longBody = `HEAD${"A".repeat(DIRECT_BODY_MAX + 250)}TAIL`;
	store.record({ lane: "long", title: "Long", tone: "done", text: longBody, file: "/r/long.md", at: now - 500 });
	const formattedLong = store.formatForPrompt(now);
	expect(formattedLong).toContain("<direct-lane-reports>");
	expect(formattedLong).toContain("(Already shown directly to the owner in main chat — do not repeat verbatim; use as context if the owner refers to them.)");
	const longHeader = "- lane long (Long) status=done (full: /r/long.md)\n";
	expect(formattedLong).toContain(longHeader);
	const bodyStart = formattedLong.indexOf(longHeader) + longHeader.length;
	const longClipped = formattedLong.slice(bodyStart, formattedLong.indexOf("\n\n- lane alpha", bodyStart));
	expect(longClipped.length).toBeLessThanOrEqual(DIRECT_BODY_MAX);
	expect(longClipped).toContain("HEAD");
	expect(longClipped).toContain("TAIL");
	expect(longClipped).toContain("clipped; full: /r/long.md");

	// Build 12 items: 6 recent (<=1h) + 6 older (>1h) -> 5 full + 5 compact = 10 total
	store.clear();
	for (let i = 1; i <= 6; i++) {
		store.record({ lane: `recent-${i}`, title: `Recent ${i}`, tone: "done", text: `recent body ${i}`, file: `/r/recent-${i}.md`, at: now - i * 1_000 });
	}
	for (let i = 1; i <= 6; i++) {
		const firstLine = `older-${i} ${"z".repeat(200)}`;
		store.record({ lane: `old-${i}`, title: `Old ${i}`, tone: "ask", text: `\n\n${firstLine}\nsecond line`, file: `/r/old-${i}.md`, at: now - DIRECT_FULL_WINDOW_MS - i * 1_000 });
	}
	const out = store.formatForPrompt(now);
	// Top 5 recent get full multi-line body
	for (let i = 1; i <= 5; i++) {
		expect(out).toContain(`- lane recent-${i} (Recent ${i}) status=done (full: /r/recent-${i}.md)\nrecent body ${i}`);
	}
	// 6th recent + first 4 old get compact 1-line summary (5 compact total)
	expect(out).toContain("- lane recent-6 (Recent 6) status=done: recent body 6 (full: /r/recent-6.md)");
	for (let i = 1; i <= 4; i++) {
		expect(out).toContain(`- lane old-${i} (Old ${i}) status=ask: `);
		expect(out).toContain(`(full: /r/old-${i}.md)`);
		expect(out).not.toContain(`old-${i}\nsecond line`);
	}
	// Check 140-char cap on compact line summary
	const old1Line = out.split("\n").find(l => l.startsWith("- lane old-1 (Old 1) status=ask: "))!;
	const summaryPart = old1Line.slice("- lane old-1 (Old 1) status=ask: ".length, old1Line.indexOf(" (full:"));
	expect(summaryPart.length).toBe(DIRECT_COMPACT_LINE_MAX);
	expect(summaryPart.endsWith("…")).toBe(true);
	// 5th and 6th old are omitted (beyond 5 full + 5 compact)
	expect(out).not.toContain("old-5");
	expect(out).not.toContain("old-6");

	expect(store.consumeForPrompt(now)).toBe(out);
	expect(store.peek(now).every(x => x.deliveredAt === now)).toBe(true);
	expect(store.consumeForPrompt(now)).toBe("");
	expect(store.requeueDelivered()).toBe(12);
	expect(store.consumeForPrompt(now)).toBe(out);
	expect(store.ackDelivered(now)).toBe(12);
	expect(store.peek(now)).toEqual([]);
	expect(store.consumeForPrompt(now)).toBe("");

	store.record({ lane: "ttl-lane", title: "TTL", tone: "done", text: "ttl body", file: "/r/ttl.md", at: now });
	expect(store.consumeForPrompt(now)).toContain("ttl body");
	expect(store.peek(now + DIRECT_DELIVERED_TTL_MS - 1)).toHaveLength(1);
	expect(store.peek(now + DIRECT_DELIVERED_TTL_MS)).toEqual([]);

	// Store size cap
	for (let i = 0; i < DIRECT_STORE_MAX + 5; i++) {
		store.record({ lane: `cap-${i}`, title: `Cap ${i}`, tone: "done", text: `body ${i}`, file: `/r/cap-${i}.md`, at: now + i });
	}
	expect(store.peek()).toHaveLength(DIRECT_STORE_MAX);
});

test("inboxText injects <direct-lane-reports> into MAIN owner messages once and never consumes for non-MAIN conversations", () => {
	directRelay.record({ lane: "ui-fix", title: "UI Fix", tone: "done", text: "[done] 버튼 정렬을 고쳤어요.", file: "/lanes/ui-fix/report.md" });

	// Non-MAIN conversations must NOT see or consume MAIN's direct reports
	for (const ev of [
		{ kind: "message", source: "web", channel: "ch:12345", author: "owner", text: "프로젝트 상태 어때?" },
		{ kind: "message", source: "web", channel: "mail:m1", author: "owner", text: "메일 답장해줘" },
		{ kind: "message", source: "web", channel: "web:quick", author: "owner", text: "빠른 질문" },
		{ kind: "message", source: "web", channel: "quick", author: "owner", text: "빠른 질문" },
		{ kind: "message", source: "web", channel: "lane:ui-fix", author: "owner", text: "레인 메시지" },
		{ kind: "message", source: "web", channel: "web:alert", author: "owner", text: "알림 질문" },
		{ kind: "message", source: "web", channel: "web:worklog", author: "owner", text: "작업내역 질문" },
		{ kind: "message", source: "discord", channel: "th:999", author: "owner", text: "스레드 질문" },
	]) {
		const txt = inboxText(ev);
		expect(txt).not.toContain("<direct-lane-reports>");
	}
	expect(directRelay.peek()).toHaveLength(1);

	// Next MAIN owner message receives it (appended, so prompt still opens with [dotz inbox] for prompts.ts onPrompt)
	const mainPrompt = inboxText({ kind: "message", source: "web", channel: "web", author: "owner", mid: "m1", text: "방금 끝난 작업 요약해줘" });
	expect(mainPrompt.startsWith("[dotz inbox]")).toBe(true);
	expect(mainPrompt).toContain("<direct-lane-reports>");
	expect(mainPrompt).toContain("lane ui-fix (UI Fix) status=done");
	expect(mainPrompt).toContain("버튼 정렬을 고쳤어요.");

	const secondMain = inboxText({ kind: "message", source: "web", channel: "web", author: "owner", mid: "m2", text: "고마워" });
	expect(secondMain).not.toContain("<direct-lane-reports>");
	expect(directRelay.peek().every(x => typeof x.deliveredAt === "number")).toBe(true);
	directRelay.ackDelivered();
	expect(directRelay.peek()).toEqual([]);
});

test("lane.relay persists to lane.json and POST /api/lanes rejects invalid relay values", async () => {
	persist({ name: "relay-persist", cwd: "/tmp", model: "m", status: "idle", startedAt: "2026-12-05T00:00:00.000Z", reports: 0, lastText: "", relay: "orchestrator", ctx: { compaction: { state: "idle" } } } as unknown as Lane);
	const saved = JSON.parse(readFileSync(join(paths.lanes, "relay-persist", "lane.json"), "utf8")) as { relay?: string };
	expect(saved.relay).toBe("orchestrator");

	const url = new URL("http://local/api/lanes");
	const res = await routeLanes(new Request(url, { method: "POST", body: JSON.stringify({ name: "bad-relay", cwd: "/tmp", title: "테스트", brief: "목표: x", why: "y", hours: 2, relay: "invalid" }) }), url, ["api", "lanes"]);
	expect(res?.status).toBe(400);
	expect(await res?.json()).toEqual({ error: "relay must be direct or orchestrator" });
});

test("createDirectRelayStore persists staged reports across restarts until ackDelivered and quarantines corrupt files", () => {
	const file = join(paths.lanes, "direct-relay-persist.json");
	const now = Date.now();
	const a = createDirectRelayStore(file);
	a.clear();
	a.record({ lane: "restart-ok", title: "재시작 유지", tone: "done", text: "재시작 후에도 문맥이 남아요.", file: "/r/restart-ok.md", at: now - 5_000 });
	const b = createDirectRelayStore(file);
	expect(b.peek(now).map(x => x.lane)).toEqual(["restart-ok"]);
	expect(b.consumeForPrompt(now)).toContain("재시작 후에도 문맥이 남아요.");
	const c = createDirectRelayStore(file);
	expect(c.peek(now).map(x => x.lane)).toEqual(["restart-ok"]);
	expect(c.consumeForPrompt(now)).toContain("재시작 후에도 문맥이 남아요.");
	expect(c.ackDelivered(now)).toBe(1);
	const d = createDirectRelayStore(file);
	expect(d.peek(now)).toEqual([]);

	const corruptFile = join(paths.lanes, "direct-relay-corrupt.json");
	writeFileSync(corruptFile, "{bad json");
	const q = createDirectRelayStore(corruptFile);
	expect(q.peek(now)).toEqual([]);
	expect(readdirSync(dirname(corruptFile)).some(n => n.startsWith("direct-relay-corrupt.json.corrupt-"))).toBe(true);
});
