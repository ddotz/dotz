import { describe, expect, test } from "bun:test";
import { leftoverFindings, leftoverRefusal } from "../vendor/dotz-core/harness/gate/leftover.ts";

describe("dotz-core done-gate leftover detector", () => {
	test("catches unimplemented gaps and hardening lists introduced by Korean/English headings and prose", () => {
		const reply = [
			"### 3. 현재 코드 대비 보강이 필요한 핵심 4개 모듈",
			"",
			"현재 1차 구현에서 위 방어선까지 닫으려면 아래 4가지를 추가하면 됩니다.",
			"",
			"1. web-orders.ts: blocked 상태 및 resumeWebOrder 추가",
			"2. web-order-health.ts: 도메인별 쿨다운 서킷브레이커",
			"3. routes-orders.ts: resume 라우트 연결",
		].join("\n");
		const found = leftoverFindings(reply);
		expect(found.length).toBe(3);
		expect(found[0]?.text).toContain("web-orders.ts");
		expect(leftoverRefusal(found)).toContain("보강이 필요");
	});

	test("catches 미구현 / 빠져 있음 / still missing / needs to be hardened bullets", () => {
		const ko = "- 도메인별 쿨다운 로직은 아직 빠져 있음\n- 재개 버튼 미구현";
		expect(leftoverFindings(ko).length).toBe(2);

		const en = "Missing pieces:\n- Circuit breaker cooldown still missing\n- Retry guard needs to be hardened";
		expect(leftoverFindings(en).length).toBe(2);
	});

	test("does not false-positive on completed items, explicit nothing-left statements, external blockers, quotes, or code fences", () => {
		const okReply = [
			"보강이 필요한 4개 모듈을 모두 구현했습니다.",
			"남은 것: 없음.",
			"빠진 항목은 없습니다.",
			'- 오너의 승인이 필요해 배포만 대기 중',
			'설명: `"미구현"` 문구를 탐지하는 테스트를 추가했습니다.',
			"```md",
			"### 보강이 필요한 항목",
			"- TODO: example inside code fence",
			"```",
		].join("\n");
		expect(leftoverFindings(okReply)).toEqual([]);
	});
});
