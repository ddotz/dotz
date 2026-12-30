import { describe, expect, test } from "bun:test";
import {
	formatChannelsList,
	formatConvHistory,
	formatConvList,
	formatLanesList,
	formatSchedulesList,
	formatWatchesList,
	validateConvParams,
	validateLaneParams,
} from "./tool-format.ts";

describe("tool-format", () => {
	test("formatLanesList renders all lanes compactly without mid-JSON truncation", () => {
		const lanes = Array.from({ length: 12 }, (_, i) => ({
			name: `lane-${i}`,
			title: `작업 ${i}`,
			status: i === 0 ? "running" : "idle",
			live: i === 0,
			runtime: "agy",
			model: "google/gemini-4-neon:high",
			mode: "coding",
			cwd: `/work/repo-${i}`,
			context: { percent: 42 },
			workers: i === 0 ? [{ id: "w1" }] : [],
			claim: { state: "done" },
		}));
		const out = formatLanesList(lanes);
		for (let i = 0; i < 12; i++) expect(out).toContain(`lane-${i} (작업 ${i})`);
		expect(out).toContain("running[live]");
		expect(out).toContain("workers:1");
		expect(out.length).toBeLessThan(2000);
	});

	test("formatConvList keeps capacity header and all session keys", () => {
		const out = formatConvList({
			capacity: { max: 2, reason: "mem ok" },
			items: [
				{ key: "main", name: "메인", state: "running", live: true, model: "agy/neon", ctx: 45000 },
				{ key: "quick", name: "빠른 대화", state: "parked", live: false, model: "agy/helium", ctx: 0 },
			],
		});
		expect(out).toContain("capacity: max=2 (mem ok)");
		expect(out).toContain("main (메인) | running[live] | agy/neon | ctx:45K");
		expect(out).toContain("quick (빠른 대화) | parked | agy/helium");
	});

	test("formatConvHistory preserves newest events when capping length", () => {
		const events = Array.from({ length: 40 }, (_, i) => ({
			ts: Date.UTC(2026, 11, 30, 1, i),
			kind: "in",
			source: "web",
			target: "main",
			text: `message-${i} ` + "x".repeat(120),
		}));
		const out = formatConvHistory({ key: "main", primary: "web", events }, 1200);
		expect(out).toContain("older omitted");
		expect(out).toContain("message-39");
		expect(out).not.toContain("message-0 ");
	});

	test("formatSchedulesList, formatChannelsList, and formatWatchesList stay compact and complete", () => {
		const sched = formatSchedulesList({
			items: [{ id: "s1", name: "아침 요약", kind: "task", every_minutes: 60, text: "요약 작성" }],
			runs: Array.from({ length: 10 }, (_, i) => ({ name: `run-${i}`, kind: "task", firedAt: "2026-12-30T01:00:00Z", state: "done", text: "huge".repeat(200) })),
		});
		expect(sched).toContain("[s1] 아침 요약");
		expect(sched).toContain("run-9");
		expect(sched).not.toContain("hugehuge");

		const ch = formatChannelsList({
			work_channels: [
				{ channel: "ch:1", name: "dev" },
				{ channel: "ch:2", name: "misc" },
			],
			setups: [{ channel: "ch:1", name: "dev", purpose: "개발", logins: [], monitors: [{ command: "check" }] }],
		});
		expect(ch).toContain("ch:1 (dev) | 개발 | monitors:1");
		expect(ch).not.toContain("logins:0");
		expect(ch).toContain("other_channels: ch:2 (misc)");

		const watches = formatWatchesList([
			{ name: "mail-check", label: "메일 감시", every_minutes: 5, on: "fail", to: "alert", fails: 0, command: "bun check.ts" },
		]);
		expect(watches).toContain("mail-check (메일 감시) | 5m | on:fail | to:alert | bun check.ts");
		expect(watches).not.toContain("fails:0");
	});

	test("validateLaneParams and validateConvParams report all missing fields in one turn", () => {
		const launchErr = validateLaneParams({ action: "launch" });
		expect(launchErr).toContain("title");
		expect(launchErr).toContain("cwd");
		expect(launchErr).toContain("brief");
		expect(validateLaneParams({ action: "launch", title: "수정", cwd: "/tmp/repo", brief: "Fix\nDone when: ok" })).toBeUndefined();

		const sendErr = validateLaneParams({ action: "send" });
		expect(sendErr).toContain("name");
		expect(sendErr).toContain("text");

		const convErr = validateConvParams({ action: "send" });
		expect(convErr).toContain("key");
		expect(convErr).toContain("text");
	});
});
