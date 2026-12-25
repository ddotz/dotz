import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpace, SpaceError } from "./spaces.ts";
import { renderArchetypeSpace } from "./spaces-archetypes.ts";
import { verifySpaceVisual, verifyVisualUrl } from "./visual-verify.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-visual-verify-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("verifySpaceVisual throws 404 on missing space", async () => {
	let caught: unknown;
	try {
		await verifySpaceVisual(dir, "missing-space");
	} catch (err) {
		caught = err;
	}
	expect(caught).toBeInstanceOf(SpaceError);
	expect((caught as SpaceError).status).toBe(404);
});

test("verifySpaceVisual inspects a rendered report Space via bounded output-design subprocess", async () => {
	const rendered = renderArchetypeSpace("report", {
		title: "분기 성과 보고서",
		subtitle: "2026 Q4 핵심 지표",
		data: {
			author: "분석팀",
			date: "2026-12-25",
			theme: "clean",
			summary: "모바일 전환율이 꾸준히 상승했습니다.",
			metrics: [{ id: "m1", label: "월 매출", value: "4.2억", prev: "3.8억", tone: "ok" }],
			sections: [
				{
					id: "sec-1",
					heading: "핵심 성과",
					body: "신규 가입자의 첫 주 유지율이 11%포인트 개선되었어요.",
					callout: "모바일 입력 흐름 단순화가 가장 큰 효과를 냈어요.",
				},
			],
		},
	});
	createSpace(dir, {
		id: "q4-report",
		title: "분기 성과 보고서",
		archetype: "report",
		html: rendered.html,
		state: rendered.state,
	});

	const shotsDir = join(dir, "shots");
	const res = await verifySpaceVisual(dir, "q4-report", { shotsDir, timeoutMs: 20_000 });
	expect(typeof res.ok).toBe("boolean");
	expect(Array.isArray(res.violations)).toBe(true);
	if (!res.blocked) {
		expect(typeof res.score).toBe("number");
		expect(res.score!).toBeGreaterThanOrEqual(70);
		expect(res.shots.length).toBeGreaterThan(0);
	}
}, 25_000);

test("verifyVisualUrl gracefully reports blocked on unreachable url", async () => {
	const res = await verifyVisualUrl("http://127.0.0.1:1/", { timeoutMs: 5_000 });
	expect(res.blocked).toBe(true);
	expect(res.ok).toBe(true);
	expect(res.score).toBeNull();
}, 15_000);
