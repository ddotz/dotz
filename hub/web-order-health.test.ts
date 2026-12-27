import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assessOrderSiteHealth,
	clearOrderDomainCooldown,
	isWebOrderBlockKind,
	listOrderSiteHealth,
	recordOrderOutcome,
	WEB_ORDER_BLOCK_KINDS,
	type OrderSiteHealthAssessment,
	type OrderSiteOutcome,
	type WebOrderBlockKind,
} from "./web-order-health.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-order-health-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("web-order-health", () => {
	test("validates all supported block kinds and rejects unknown values", () => {
		expect(WEB_ORDER_BLOCK_KINDS).toEqual([
			"captcha",
			"login",
			"2fa",
			"waf",
			"app_only",
			"dom_changed",
			"sold_out",
			"timeout",
		]);
		for (const kind of WEB_ORDER_BLOCK_KINDS) {
			expect(isWebOrderBlockKind(kind)).toBe(true);
		}
		for (const bad of ["", "CAPTCHA", "unknown", 123, null, undefined, {}]) {
			expect(isWebOrderBlockKind(bad)).toBe(false);
		}
	});

	test("enforces 15m -> 30m consecutive bot-protection cooldown, expiry, and ok reset", () => {
		const dir = makeTempDir();
		const t0 = Date.parse("2026-12-27T10:00:00.000Z");

		recordOrderOutcome(dir, {
			domain: "www.coupang.com",
			playbookId: "coupang",
			outcome: "blocked",
			reasonKind: "captcha",
			detail: "로봇 확인 화면 노출",
			nowMs: t0,
		});

		const first: OrderSiteHealthAssessment = assessOrderSiteHealth(dir, {
			domain: "www.coupang.com",
			nowMs: t0 + 5 * 60_000,
		});
		expect(first.status).toBe("cooldown");
		expect(first.cooldownActive).toBe(true);
		expect(first.cooldownReason).toBe("captcha");
		expect(first.cooldownUntil).toBe(new Date(t0 + 15 * 60_000).toISOString());
		expect(first.recommendedAction).toBe("handoff_human");
		expect(first.guidance).toContain("쿨다운");

		const t1 = t0 + 16 * 60_000;
		const expired = assessOrderSiteHealth(dir, { domain: "www.coupang.com", nowMs: t1 });
		expect(expired.status).toBe("healthy");
		expect(expired.cooldownActive).toBe(false);
		expect(expired.cooldownUntil).toBeUndefined();
		expect(expired.cooldownReason).toBeUndefined();
		expect(expired.recommendedAction).toBe("proceed");

		recordOrderOutcome(dir, {
			domain: "www.coupang.com",
			outcome: "failed",
			reasonKind: "waf",
			detail: "WAF 403",
			nowMs: t1,
		});
		const second = assessOrderSiteHealth(dir, { domain: "www.coupang.com", nowMs: t1 + 20 * 60_000 });
		expect(second.status).toBe("cooldown");
		expect(second.cooldownActive).toBe(true);
		expect(second.cooldownReason).toBe("waf");
		expect(second.cooldownUntil).toBe(new Date(t1 + 30 * 60_000).toISOString());

		const t2 = t1 + 5 * 60_000;
		recordOrderOutcome(dir, {
			domain: "www.coupang.com",
			outcome: "ok",
			nowMs: t2,
		});
		const afterOk = assessOrderSiteHealth(dir, { domain: "www.coupang.com", nowMs: t2 + 1000 });
		expect(afterOk.status).toBe("healthy");
		expect(afterOk.cooldownActive).toBe(false);
		expect(afterOk.cooldownUntil).toBeUndefined();

		const t3 = t2 + 60_000;
		recordOrderOutcome(dir, {
			domain: "www.coupang.com",
			outcome: "blocked",
			reasonKind: "captcha",
			nowMs: t3,
		});
		const resetHit = assessOrderSiteHealth(dir, { domain: "www.coupang.com", nowMs: t3 + 1000 });
		expect(resetHit.cooldownUntil).toBe(new Date(t3 + 15 * 60_000).toISOString());

		const mode = statSync(join(dir, "order-site-health.json")).mode & 0o777;
		expect(mode).toBe(0o600);
	});

	test("records under both domain and playbookId, falls back to playbook, and clears cooldown cleanly", () => {
		const dir = makeTempDir();
		const t0 = Date.parse("2026-12-27T11:00:00.000Z");

		clearOrderDomainCooldown(dir, "missing.example");
		expect(assessOrderSiteHealth(dir, { domain: "booking.naver.com", nowMs: t0 }).status).toBe("healthy");

		recordOrderOutcome(dir, {
			domain: "APP.CATCHTABLE.CO.KR",
			playbookId: "catchtable",
			outcome: "blocked",
			reasonKind: "captcha",
			localNote: "주말 저녁 웨이팅 시 캡차 빈번",
			nowMs: t0,
		});

		const subDomainCheck = assessOrderSiteHealth(dir, {
			domain: "catchtable.co.kr",
			playbookId: "catchtable",
			nowMs: t0 + 60_000,
		});
		expect(subDomainCheck.key).toBe("catchtable.co.kr");
		expect(subDomainCheck.cooldownActive).toBe(true);
		expect(subDomainCheck.localNote).toBe("주말 저녁 웨이팅 시 캡차 빈번");

		clearOrderDomainCooldown(dir, "app.catchtable.co.kr");
		const afterClear = assessOrderSiteHealth(dir, {
			domain: "app.catchtable.co.kr",
			playbookId: "catchtable",
			nowMs: t0 + 60_000,
		});
		expect(afterClear.cooldownActive).toBe(false);
		expect(afterClear.status).toBe("healthy");
		expect(afterClear.localNote).toBe("주말 저녁 웨이팅 시 캡차 빈번");
	});

	test("detects structural degradation, single app_only pivot, and >90d stale playbook", () => {
		const dir = makeTempDir();
		const t0 = Date.parse("2026-12-27T12:00:00.000Z");

		recordOrderOutcome(dir, {
			domain: "baemin.com",
			playbookId: "delivery-web",
			outcome: "blocked",
			reasonKind: "app_only",
			detail: "모바일 앱 전용 결제",
			nowMs: t0,
		});
		const singleAppOnly = assessOrderSiteHealth(dir, { domain: "baemin.com", nowMs: t0 + 1000 });
		expect(singleAppOnly.status).toBe("healthy");
		expect(singleAppOnly.degraded).toBe(false);
		expect(singleAppOnly.recommendedAction).toBe("pivot_or_manual");
		expect(singleAppOnly.guidance).toContain("대체 웹 채널");

		recordOrderOutcome(dir, {
			domain: "baemin.com",
			outcome: "failed",
			reasonKind: "dom_changed",
			detail: "장바구니 버튼 구조 변경",
			nowMs: t0 + 2000,
		});
		const degraded = assessOrderSiteHealth(dir, { domain: "baemin.com", nowMs: t0 + 3000 });
		expect(degraded.status).toBe("degraded");
		expect(degraded.degraded).toBe(true);
		expect(degraded.degradedReasons).toContain("최근 절차 변경/앱 전용 차단 반복");
		expect(degraded.recommendedAction).toBe("pivot_or_manual");

		recordOrderOutcome(dir, { domain: "baemin.com", outcome: "ok", nowMs: t0 + 4000 });
		recordOrderOutcome(dir, { domain: "baemin.com", outcome: "ok", nowMs: t0 + 5000 });
		const recovered = assessOrderSiteHealth(dir, { domain: "baemin.com", nowMs: t0 + 6000 });
		expect(recovered.status).toBe("healthy");
		expect(recovered.degraded).toBe(false);
		expect(recovered.recommendedAction).toBe("proceed");

		const staleCheck = assessOrderSiteHealth(dir, {
			domain: "booking.naver.com",
			verifiedAt: "2026-09-01",
			nowMs: t0,
		});
		expect(staleCheck.status).toBe("degraded");
		expect(staleCheck.degraded).toBe(true);
		expect(staleCheck.degradedReasons).toContain("플레이북 검증 후 90일 이상 경과");
		expect(staleCheck.recommendedAction).toBe("pivot_or_manual");

		const freshCheck = assessOrderSiteHealth(dir, {
			domain: "booking.naver.com",
			verifiedAt: "2026-12-27",
			nowMs: t0,
		});
		expect(freshCheck.degraded).toBe(false);
		expect(freshCheck.status).toBe("healthy");
	});

	test("scrubs secrets, caps localNote at 160 chars, caps outcomes at 10 and entries at 200, quarantines corrupt JSON, and lists by severity", () => {
		const dir = makeTempDir();
		const t0 = Date.parse("2026-12-27T13:00:00.000Z");

		const fakeSk = ["sk", "proj", "abc12345678901234567890abcd"].join("-");
		const fakeBearer = ["Bearer", "abcdef1234567890XYZ987654"].join(" ");
		const longNote = `token ${fakeSk} ${"가".repeat(200)}`;
		recordOrderOutcome(dir, {
			domain: "smartstore.naver.com",
			outcome: "blocked",
			reasonKind: "login",
			detail: `Authorization: ${fakeBearer}`,
			localNote: longNote,
			nowMs: t0,
		});
		const scrubbed = assessOrderSiteHealth(dir, { domain: "smartstore.naver.com", nowMs: t0 + 1000 });
		expect(scrubbed.recentOutcomes[0]?.detail).not.toContain("abcdef1234567890XYZ987654");
		expect(scrubbed.localNote).not.toContain(fakeSk);
		expect(scrubbed.localNote?.length).toBeLessThanOrEqual(160);

		const kinds: WebOrderBlockKind[] = ["timeout", "login", "2fa", "sold_out"];
		for (let i = 0; i < 14; i++) {
			recordOrderOutcome(dir, {
				domain: "etk.srail.kr",
				outcome: "blocked",
				reasonKind: kinds[i % kinds.length],
				detail: `hit ${i}`,
				nowMs: t0 + i * 1000,
			});
		}
		const cappedOutcomes: OrderSiteOutcome[] = assessOrderSiteHealth(dir, {
			domain: "etk.srail.kr",
			nowMs: t0 + 20_000,
		}).recentOutcomes;
		expect(cappedOutcomes).toHaveLength(10);
		expect(cappedOutcomes[0]?.detail).toBe("hit 4");
		expect(cappedOutcomes[9]?.detail).toBe("hit 13");

		recordOrderOutcome(dir, { domain: "yanolja.com", outcome: "blocked", reasonKind: "dom_changed", nowMs: t0 + 30_000 });
		recordOrderOutcome(dir, { domain: "yanolja.com", outcome: "blocked", reasonKind: "dom_changed", nowMs: t0 + 31_000 });
		recordOrderOutcome(dir, { domain: "agoda.com", outcome: "blocked", reasonKind: "waf", nowMs: t0 + 32_000 });

		const listed = listOrderSiteHealth(dir, t0 + 33_000);
		expect(listed[0]?.key).toBe("agoda.com");
		expect(listed[0]?.status).toBe("cooldown");
		expect(listed[1]?.key).toBe("yanolja.com");
		expect(listed[1]?.status).toBe("degraded");

		const corruptDir = makeTempDir();
		writeFileSync(join(corruptDir, "order-site-health.json"), "{not-valid-json");
		expect(listOrderSiteHealth(corruptDir, t0)).toEqual([]);
		expect(readdirSync(corruptDir).some(name => name.startsWith("order-site-health.json.corrupt-"))).toBe(true);

		const capDir = makeTempDir();
		for (let i = 0; i < 205; i++) {
			recordOrderOutcome(capDir, {
				domain: `shop-${String(i).padStart(3, "0")}.example`,
				outcome: "ok",
				nowMs: t0 + i * 1000,
			});
		}
		const afterCap = listOrderSiteHealth(capDir, t0 + 300_000);
		expect(afterCap).toHaveLength(200);
		expect(afterCap.some(item => item.key === "shop-000.example")).toBe(false);
		expect(afterCap.some(item => item.key === "shop-204.example")).toBe(true);
	});
});
