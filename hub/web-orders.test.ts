import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessOrderSiteHealth } from "./web-order-health.ts";
import {
	addWebOrderStep,
	blockWebOrder,
	completeWebOrder,
	computeOrderApprovalHash,
	createWebOrder,
	decideWebOrder,
	failWebOrder,
	getWebOrder,
	listWebOrders,
	OrderError,
	requestWebOrderApproval,
	resumeWebOrder,
	sealOrderApproval,
	sealOrderPayload,
	updateWebOrder,
	verifyOrderApprovalSeal,
	withOrderLock,
	type CreateWebOrderInput,
	type UpdateWebOrderInput,
	type WebOrder,
	type WebOrderItem,
	type WebOrderMerchant,
	type WebOrderSchedule,
	type WebOrderStatus,
	type WebOrderStep,
	type WebOrderStepStatus,
} from "./web-orders.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-web-orders-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

async function expectOrderError(
	promise: Promise<unknown>,
	status: number,
	code?: string,
): Promise<OrderError> {
	try {
		await promise;
		throw new Error("Expected OrderError to be thrown");
	} catch (err) {
		expect(err).toBeInstanceOf(OrderError);
		const orderErr = err as OrderError;
		expect(orderErr.status).toBe(status);
		if (code !== undefined) expect(orderErr.code).toBe(code);
		return orderErr;
	}
}

describe("web-orders", () => {
	test("creates orders with defaults, domain/playbook auto-fill, initial step, and 0600 file mode", async () => {
		const dir = makeTempDir();
		const merchant: WebOrderMerchant = {
			name: "스시 오마카세 A",
			url: "https://app.catchtable.co.kr/ct/shop/sushi-a",
		};
		const items: WebOrderItem[] = [{ name: "디너 오마카세", qty: 2, price: 150000 }];
		const schedule: WebOrderSchedule = { date: "2026-12-30", time: "19:00", partySize: 2, location: "강남" };
		const stepStatus: WebOrderStepStatus = "done";
		const input: CreateWebOrderInput = {
			kind: "booking",
			merchant,
			title: "연말 디너 예약",
			items,
			schedule,
			totalAmount: 300000,
			paymentRequired: true,
			initialStep: { label: "매장 페이지 확인", status: stepStatus, screenshotUrl: "/api/file?path=shot1.png" },
		};

		const created: WebOrder = await createWebOrder(dir, input);
		expect(created.status).toBe("preparing");
		expect(created.currency).toBe("KRW");
		expect(created.cancelPolicy).toContain("취소·환불 규정 미확인");
		expect(created.merchant.domain).toBe("app.catchtable.co.kr");
		expect(created.merchant.playbookId).toBe("catchtable");
		expect(created.revision).toBe(1);
		expect(created.approvalHash).toHaveLength(24);
		expect(created.approvalHash).toBe(computeOrderApprovalHash(created));
		expect(created.steps).toHaveLength(1);
		const firstStep: WebOrderStep = created.steps[0]!;
		expect(firstStep.screenshotUrl).toBe("/api/file?path=shot1.png");

		const mode = statSync(join(dir, "web-orders.json")).mode & 0o777;
		expect(mode).toBe(0o600);

		const loaded = await getWebOrder(dir, created.id);
		expect(loaded?.id).toBe(created.id);
		expect(loaded?.approvalHash).toBe(created.approvalHash);

		const directApproval = await createWebOrder(dir, {
			kind: "order",
			merchant: { name: "쿠팡", url: "https://www.coupang.com/vp/products/123" },
			title: "생수 2박스",
			requestApproval: true,
		});
		expect(directApproval.status).toBe("awaiting_approval");
		expect(directApproval.merchant.playbookId).toBe("coupang");
	});

	test("rejects unsafe URLs and invalid screenshotUrl values", async () => {
		const dir = makeTempDir();
		for (const badUrl of [
			"javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"file:///etc/passwd",
			"ftp://example.com/file",
			"not-a-url",
			"https://example.com/ok\nInjected: 1",
		]) {
			await expectOrderError(
				createWebOrder(dir, {
					merchant: { name: "테스트", url: badUrl },
					title: "잘못된 URL",
				}),
				400,
				"invalid_url",
			);
			await expectOrderError(
				createWebOrder(dir, {
					merchant: { name: "테스트" },
					title: "잘못된 탭 URL",
					asideTabUrl: badUrl,
				}),
				400,
				"invalid_url",
			);
		}

		const order = await createWebOrder(dir, {
			merchant: { name: "테스트" },
			title: "스크린샷 검증",
		});

		for (const badShot of [
			"javascript:alert(1)",
			"https://tracker.evil.example/pixel.png",
			"//evil.example/a.png",
			"/api/file/../secrets/approval-key",
			"/api/orders/%2e%2e/secret",
			"/other/path.png",
			"/api/file?path=a b.png",
		]) {
			await expectOrderError(
				addWebOrderStep(dir, order.id, { label: "캡처", screenshotUrl: badShot }),
				400,
				"invalid_screenshot_url",
			);
		}

		const okShot = await addWebOrderStep(dir, order.id, {
			label: "유효 캡처",
			screenshotUrl: "/api/orders/ord_1/shot.png",
			asideTabUrl: "https://booking.naver.com/booking/1",
		});
		expect(okShot.steps[0]?.screenshotUrl).toBe("/api/orders/ord_1/shot.png");
		expect(okShot.asideTabUrl).toBe("https://booking.naver.com/booking/1");
	});

	test("scrubs secrets, 13-19 digit card numbers, and Korean RRNs while preserving dates and phones", async () => {
		const dir = makeTempDir();
		const created = await createWebOrder(dir, {
			kind: "order",
			merchant: { name: "상점A" },
			title: "카드 4111-2222-3333-4444 결제 건",
			items: [
				{
					name: "상품1",
					note: "스페이스카드 5500 1234 5678 9012 및 아멕스 378282246310005 그리고 19자리 4111-1111-1111-1111-123",
				},
			],
			schedule: { date: "2026-12-27", time: "18:30", location: "연락처 010-1234-5678" },
			cancelPolicy: "주민번호 900101-1234567 확인 후 환불",
			notes: `토큰 ${["sk", "proj", "abc12345678901234567890abcd"].join("-")} 및 13자리카드 4111-1111-1111-1`,
			assumptions: [["Bearer", "abcdef1234567890XYZ987654"].join(" ")],
		});

		expect(created.title).not.toContain("4111-2222-3333-4444");
		expect(created.title).toContain("[가림:card]");
		expect(created.items[0]?.note).not.toContain("5500 1234 5678 9012");
		expect(created.items[0]?.note).not.toContain("378282246310005");
		expect(created.items[0]?.note).not.toContain("4111-1111-1111-1111-123");
		expect(created.cancelPolicy).not.toContain("900101-1234567");
		expect(created.cancelPolicy).toContain("[가림:rrn]");
		expect(created.notes).not.toContain(["sk", "proj", "abc12345678901234567890abcd"].join("-"));
		expect(created.notes).not.toContain("4111-1111-1111-1");
		expect(created.assumptions?.[0]).not.toContain("abcdef1234567890XYZ987654");
		expect(created.schedule?.date).toBe("2026-12-27");
		expect(created.schedule?.time).toBe("18:30");
		expect(created.schedule?.location).toContain("010-1234-5678");
	});

	test("caps steps at 30 and refuses adding steps to terminal orders", async () => {
		const dir = makeTempDir();
		const order = await createWebOrder(dir, {
			merchant: { name: "네이버 예약", url: "https://booking.naver.com/booking/1" },
			title: "미용실 커트",
			kind: "booking",
		});

		for (let i = 1; i <= 35; i++) {
			await addWebOrderStep(dir, order.id, { label: `단계 ${i}`, status: "run" });
		}
		const afterSteps = await getWebOrder(dir, order.id);
		expect(afterSteps?.steps).toHaveLength(30);
		expect(afterSteps?.steps[0]?.label).toBe("단계 6");
		expect(afterSteps?.steps[29]?.label).toBe("단계 35");

		await decideWebOrder(dir, order.id, { action: "reject", actor: "owner" });
		await expectOrderError(addWebOrderStep(dir, order.id, { label: "추가 시도" }), 409, "terminal");
	});

	test("handles free booking approval, HMAC seal verification, and completion", async () => {
		const dir = makeTempDir();
		const created = await createWebOrder(dir, {
			kind: "booking",
			merchant: { name: "피부과 클리닉", url: "https://booking.naver.com/booking/6/bizes/10" },
			title: "상담 예약",
			paymentRequired: false,
		});

		const requested = await requestWebOrderApproval(dir, created.id, {
			cancelPolicy: "방문 1일 전까지 무료 취소",
			schedule: { date: "2026-12-29", time: "14:00", partySize: 1 },
		});
		expect(requested.status).toBe("awaiting_approval");
		expect(requested.revision).toBe(2);
		expect(requested.steps.at(-1)?.label).toBe("승인 카드 요청");

		await expectOrderError(
			decideWebOrder(dir, created.id, {
				action: "approve",
				expectedHash: "wronghash",
				actor: "owner",
			}),
			409,
			"changed",
		);

		const approved = await decideWebOrder(dir, created.id, {
			action: "approve",
			expectedHash: requested.approvalHash,
			actor: "owner-telegram",
			note: "진행해줘",
		});
		expect(approved.status).toBe("approved");
		expect(approved.approvedBy).toBe("owner-telegram");
		expect(approved.approvedAt).toBeDefined();
		expect(approved.approvalSeal).toMatch(/^[0-9a-f]{64}$/);
		expect(verifyOrderApprovalSeal(dir, approved)).toBe(true);

		const payload = sealOrderPayload(approved, "owner-telegram");
		expect(payload).toEqual({
			kind: "web_order_approval",
			id: approved.id,
			revision: approved.revision,
			approvalHash: approved.approvalHash,
			paymentRequired: false,
			approvedBy: "owner-telegram",
		});
		expect(sealOrderApproval(dir, approved, "owner-telegram")).toBe(approved.approvalSeal);

		const completed = await completeWebOrder(dir, created.id, {
			confirmationRef: "NV-8821",
			summary: "네이버 예약 확정 완료",
		});
		expect(completed.status).toBe("completed");
		expect(completed.confirmationRef).toBe("NV-8821");
		expect(completed.completedAt).toBeDefined();

		await expectOrderError(
			decideWebOrder(dir, created.id, { action: "reject", actor: "owner" }),
			409,
			"terminal",
		);
	});

	test("forces payment-required approvals into handoff and requires confirmationRef for agent completion", async () => {
		const dir = makeTempDir();
		const created = await createWebOrder(dir, {
			kind: "order",
			merchant: { name: "쿠팡", url: "https://www.coupang.com/vp/products/777" },
			title: "세제 리필 4개",
			totalAmount: 24900,
			paymentRequired: true,
			cancelPolicy: "출고 전 무료 취소, 출고 후 7일 이내 반품 가능",
			requestApproval: true,
		});

		const handedOff = await decideWebOrder(dir, created.id, {
			action: "approve",
			expectedHash: created.approvalHash,
			actor: "owner",
		});
		expect(handedOff.status).toBe("handoff");
		expect(handedOff.handoffReason).toContain("결제·본인인증");
		expect(verifyOrderApprovalSeal(dir, handedOff)).toBe(true);

		await expectOrderError(
			completeWebOrder(dir, created.id, { summary: "결제됨" }),
			400,
			"ref_required",
		);

		const completed = await completeWebOrder(dir, created.id, {
			confirmationRef: "CP-20261227-001",
			summary: "주인 결제 완료 확인",
		});
		expect(completed.status).toBe("completed");
		expect(completed.confirmationRef).toBe("CP-20261227-001");
	});

	test("invalidates approval seal and downgrades status when approval-bound fields change", async () => {
		const dir = makeTempDir();
		const created = await createWebOrder(dir, {
			kind: "booking",
			merchant: { name: "미용실 B", url: "https://booking.naver.com/booking/2" },
			title: "펌 예약",
			totalAmount: 80000,
			paymentRequired: false,
			cancelPolicy: "전일 무료 취소",
			requestApproval: true,
		});

		const approved = await decideWebOrder(dir, created.id, {
			action: "approve",
			expectedHash: created.approvalHash,
			actor: "owner",
		});
		expect(approved.status).toBe("approved");
		expect(verifyOrderApprovalSeal(dir, approved)).toBe(true);

		const nonBoundPatch: UpdateWebOrderInput = {
			notes: "창가 자리 희망",
			asideTabUrl: "https://booking.naver.com/booking/2/step2",
		};
		const unchanged = await updateWebOrder(dir, created.id, nonBoundPatch);
		expect(unchanged.status).toBe("approved");
		expect(unchanged.revision).toBe(approved.revision);
		expect(unchanged.approvalHash).toBe(approved.approvalHash);
		expect(unchanged.approvalSeal).toBe(approved.approvalSeal);
		expect(verifyOrderApprovalSeal(dir, unchanged)).toBe(true);

		const boundChanged = await updateWebOrder(dir, created.id, { totalAmount: 95000 });
		expect(boundChanged.status).toBe("awaiting_approval");
		expect(boundChanged.revision).toBe(approved.revision + 1);
		expect(boundChanged.approvalHash).not.toBe(approved.approvalHash);
		expect(boundChanged.approvalSeal).toBeUndefined();
		expect(boundChanged.approvedAt).toBeUndefined();
		expect(boundChanged.approvedBy).toBeUndefined();
		expect(verifyOrderApprovalSeal(dir, boundChanged)).toBe(false);

		await expectOrderError(completeWebOrder(dir, created.id, {}), 409, "invalid_status");
	});

	test("blocks agent completion on tampered or unsealed orders while allowing owner completion", async () => {
		const dir = makeTempDir();
		const otherDir = makeTempDir();
		const created = await createWebOrder(dir, {
			kind: "booking",
			merchant: { name: "레스토랑 C" },
			title: "점심 예약",
			totalAmount: 50000,
			paymentRequired: false,
			requestApproval: true,
		});
		const approved = await decideWebOrder(dir, created.id, {
			action: "approve",
			expectedHash: created.approvalHash,
			actor: "owner",
		});
		expect(verifyOrderApprovalSeal(otherDir, approved)).toBe(false);

		const filePath = join(dir, "web-orders.json");
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { version: number; orders: WebOrder[] };
		parsed.orders[0]!.totalAmount = 999999;
		writeFileSync(filePath, JSON.stringify(parsed, null, 2));

		const tampered = await getWebOrder(dir, created.id);
		expect(tampered && verifyOrderApprovalSeal(dir, tampered)).toBe(false);
		await expectOrderError(completeWebOrder(dir, created.id, {}), 403, "unsealed");

		const ownerCompleted = await completeWebOrder(dir, created.id, {
			byOwner: true,
			summary: "주인이 직접 완료함",
		});
		expect(ownerCompleted.status).toBe("completed");

		const directHandoff = await createWebOrder(dir, {
			merchant: { name: "상점 D" },
			title: "직접 인계 테스트",
			requestApproval: true,
		});
		await decideWebOrder(dir, directHandoff.id, {
			action: "handoff",
			actor: "owner",
			handoffReason: "직접 입력할게요",
		});
		await expectOrderError(completeWebOrder(dir, directHandoff.id, {}), 403, "unsealed");
	});

	test("supports revise, reject, fail, expired terminal rejection, and listing filters", async () => {
		const dir = makeTempDir();
		const a = await createWebOrder(dir, {
			merchant: { name: "A" },
			title: "첫번째",
			target: "owner",
			requestApproval: true,
		});
		const revised = await decideWebOrder(dir, a.id, {
			action: "revise",
			actor: "owner",
			note: "수량 2개로 바꿔줘",
		});
		expect(revised.status).toBe("preparing");
		expect(revised.revision).toBe(2);
		expect(revised.ownerNote).toBe("수량 2개로 바꿔줘");
		expect(revised.steps.at(-1)?.label).toBe("주인 수정 요청");

		await expectOrderError(
			decideWebOrder(dir, a.id, { action: "approve", expectedHash: revised.approvalHash, actor: "owner" }),
			409,
			"invalid_status",
		);

		const b = await createWebOrder(dir, {
			merchant: { name: "B" },
			title: "두번째",
			target: "lane-work",
		});
		const failed = await failWebOrder(dir, b.id, "매진됨");
		expect(failed.status).toBe("failed");
		expect(failed.steps.at(-1)?.status).toBe("fail");

		const c = await createWebOrder(dir, {
			merchant: { name: "C" },
			title: "세번째",
			target: "owner",
		});
		const filePath = join(dir, "web-orders.json");
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { version: number; orders: WebOrder[] };
		const cEntry = parsed.orders.find(item => item.id === c.id)!;
		const expiredStatus: WebOrderStatus = "expired";
		cEntry.status = expiredStatus;
		writeFileSync(filePath, JSON.stringify(parsed, null, 2));

		await expectOrderError(
			decideWebOrder(dir, c.id, { action: "reject", actor: "owner" }),
			409,
			"terminal",
		);

		const activeList = await listWebOrders(dir, { status: "active" });
		expect(activeList.map(item => item.id)).toEqual([a.id]);

		const laneList = await listWebOrders(dir, { target: "lane-work" });
		expect(laneList.map(item => item.id)).toEqual([b.id]);

		const limited = await listWebOrders(dir, { limit: 2 });
		expect(limited).toHaveLength(2);
		expect(limited[0]!.updatedAt >= limited[1]!.updatedAt).toBe(true);
	});

	test("quarantines corrupt JSON, enforces 200-order cap pruning terminal first, and serializes concurrent writes", async () => {
		const dir = makeTempDir();
		writeFileSync(join(dir, "web-orders.json"), "{broken json!!!");

		const empty = await listWebOrders(dir);
		expect(empty).toEqual([]);
		const files = readdirSync(dir);
		expect(files.some(name => name.startsWith("web-orders.json.corrupt-"))).toBe(true);

		const concurrentDir = makeTempDir();
		const createdBatch = await Promise.all(
			Array.from({ length: 12 }, (_, idx) =>
				withOrderLock(concurrentDir, () => idx).then(() =>
					createWebOrder(concurrentDir, {
						merchant: { name: `상점 ${idx}` },
						title: `동시 주문 ${idx}`,
					}),
				),
			),
		);
		expect(createdBatch).toHaveLength(12);
		const allConcurrent = await listWebOrders(concurrentDir);
		expect(allConcurrent).toHaveLength(12);

		const capDir = makeTempDir();
		const baseTime = Date.parse("2026-01-01T00:00:00.000Z");
		const seeded: WebOrder[] = [];
		for (let i = 0; i < 200; i++) {
			const ts = new Date(baseTime + i * 1000).toISOString();
			const status: WebOrderStatus = i < 5 ? "completed" : "preparing";
			const order: WebOrder = {
				id: `ord_seed_${String(i).padStart(3, "0")}`,
				kind: "order",
				status,
				merchant: { name: `M${i}`, playbookId: "generic-web" },
				title: `Seed ${i}`,
				items: [],
				currency: "KRW",
				paymentRequired: false,
				cancelPolicy: "규정",
				steps: [],
				target: "owner",
				revision: 1,
				approvalHash: "",
				createdAt: ts,
				updatedAt: ts,
			};
			order.approvalHash = computeOrderApprovalHash(order);
			seeded.push(order);
		}
		writeFileSync(join(capDir, "web-orders.json"), JSON.stringify({ version: 1, orders: seeded }));

		const extra1 = await createWebOrder(capDir, { merchant: { name: "New1" }, title: "신규 1" });
		const extra2 = await createWebOrder(capDir, { merchant: { name: "New2" }, title: "신규 2" });
		const afterCap = await listWebOrders(capDir);
		expect(afterCap).toHaveLength(200);
		expect(afterCap.some(o => o.id === "ord_seed_000")).toBe(false);
		expect(afterCap.some(o => o.id === "ord_seed_001")).toBe(false);
		expect(afterCap.some(o => o.id === "ord_seed_002")).toBe(true);
		expect(afterCap.some(o => o.id === "ord_seed_005")).toBe(true);
		expect(afterCap.some(o => o.id === extra1.id)).toBe(true);
		expect(afterCap.some(o => o.id === extra2.id)).toBe(true);
	});

	test("supports block -> resume lifecycle, active filtering, validation, and site-health cooldown integration", async () => {
		const dir = makeTempDir();
		const created = await createWebOrder(dir, {
			kind: "order",
			merchant: { name: "쿠팡", url: "https://www.coupang.com/vp/products/555" },
			title: "커피 원두 1kg",
			paymentRequired: true,
		});

		await expectOrderError(
			resumeWebOrder(dir, created.id, { actor: "owner" }),
			409,
			"invalid_status",
		);
		await expectOrderError(
			blockWebOrder(dir, created.id, { kind: "not_a_kind" as never, reason: "잘못된 유형" }),
			400,
			"invalid_block_kind",
		);
		await expectOrderError(
			blockWebOrder(dir, created.id, { kind: "captcha", reason: "   " }),
			400,
			"invalid_reason",
		);
		await expectOrderError(
			blockWebOrder(dir, created.id, { kind: "captcha", reason: "캡차 발생", asideTabUrl: "javascript:alert(1)" }),
			400,
			"invalid_url",
		);

		const fakeBlockToken = ["sk", "proj", "abc12345678901234567890abcd"].join("-");
		const blocked = await blockWebOrder(dir, created.id, {
			kind: "captcha",
			reason: `보안 문자 입력 필요 토큰 ${fakeBlockToken}`,
			asideTabUrl: "https://www.coupang.com/vp/products/555?step=verify",
		});
		expect(blocked.status).toBe("blocked");
		expect(blocked.blockKind).toBe("captcha");
		expect(blocked.blockReason).not.toContain(fakeBlockToken);
		expect(blocked.asideTabUrl).toBe("https://www.coupang.com/vp/products/555?step=verify");
		expect(blocked.steps.at(-1)?.status).toBe("warn");
		expect(blocked.steps.at(-1)?.label).toBe("차단·확인 필요 (captcha)");

		const activeList = await listWebOrders(dir, { status: "active" });
		expect(activeList.map(item => item.id)).toEqual([created.id]);
		const blockedList = await listWebOrders(dir, { status: "blocked" });
		expect(blockedList.map(item => item.id)).toEqual([created.id]);

		const healthWhileBlocked = assessOrderSiteHealth(dir, {
			domain: "www.coupang.com",
			playbookId: "coupang",
		});
		expect(healthWhileBlocked.status).toBe("cooldown");
		expect(healthWhileBlocked.cooldownActive).toBe(true);
		expect(healthWhileBlocked.cooldownReason).toBe("captcha");

		await expectOrderError(
			decideWebOrder(dir, created.id, { action: "approve", expectedHash: blocked.approvalHash, actor: "owner" }),
			409,
			"invalid_status",
		);
		await expectOrderError(completeWebOrder(dir, created.id, {}), 409, "invalid_status");

		const resumed = await resumeWebOrder(dir, created.id, {
			actor: "owner",
			note: "캡차 통과 완료",
		});
		expect(resumed.status).toBe("preparing");
		expect(resumed.blockKind).toBeUndefined();
		expect(resumed.blockReason).toBeUndefined();
		expect(resumed.resumedAt).toBeDefined();
		expect(resumed.ownerNote).toBe("캡차 통과 완료");
		expect(resumed.steps.at(-1)?.status).toBe("done");
		expect(resumed.steps.at(-1)?.label).toBe("주인 통과 완료 · 이어서 진행");

		const healthAfterResume = assessOrderSiteHealth(dir, {
			domain: "www.coupang.com",
			playbookId: "coupang",
		});
		expect(healthAfterResume.cooldownActive).toBe(false);
		expect(healthAfterResume.status).toBe("healthy");
		expect(assessOrderSiteHealth(dir, { playbookId: "coupang" }).cooldownActive).toBe(false);
	});

	test("handles decide/complete/fail transitions from blocked and records site-health outcomes", async () => {
		const dir = makeTempDir();

		const handoffOrder = await createWebOrder(dir, {
			kind: "booking",
			merchant: { name: "캐치테이블", url: "https://app.catchtable.co.kr/ct/shop/demo" },
			title: "디너 예약",
		});
		await blockWebOrder(dir, handoffOrder.id, { kind: "login", reason: "카카오 로그인 필요" });
		const handedOff = await decideWebOrder(dir, handoffOrder.id, {
			action: "handoff",
			actor: "owner",
			handoffReason: "직접 로그인 후 진행할게요",
		});
		expect(handedOff.status).toBe("handoff");
		expect(handedOff.blockKind).toBeUndefined();
		expect(handedOff.blockReason).toBeUndefined();

		const rejectOrder = await createWebOrder(dir, {
			kind: "order",
			merchant: { name: "배민", url: "https://www.baemin.com/" },
			title: "야식 주문",
		});
		await blockWebOrder(dir, rejectOrder.id, { kind: "app_only", reason: "모바일 앱 전용" });
		const rejected = await decideWebOrder(dir, rejectOrder.id, {
			action: "reject",
			actor: "owner",
			note: "앱에서 직접 할게",
		});
		expect(rejected.status).toBe("rejected");
		expect(rejected.blockKind).toBeUndefined();
		expect(rejected.blockReason).toBeUndefined();
		await expectOrderError(
			blockWebOrder(dir, rejectOrder.id, { kind: "captcha", reason: "종료 건 차단 시도" }),
			409,
			"terminal",
		);

		const ownerCompleteOrder = await createWebOrder(dir, {
			kind: "booking",
			merchant: { name: "네이버 예약", url: "https://booking.naver.com/booking/1" },
			title: "클리닉 예약",
		});
		await blockWebOrder(dir, ownerCompleteOrder.id, { kind: "waf", reason: "WAF 차단" });
		expect(assessOrderSiteHealth(dir, { domain: "booking.naver.com" }).cooldownActive).toBe(true);

		const completed = await completeWebOrder(dir, ownerCompleteOrder.id, {
			byOwner: true,
			confirmationRef: "NV-9901",
			summary: "주인이 직접 완료",
		});
		expect(completed.status).toBe("completed");
		expect(completed.blockKind).toBeUndefined();
		expect(completed.blockReason).toBeUndefined();
		const afterCompleteHealth = assessOrderSiteHealth(dir, { domain: "booking.naver.com" });
		expect(afterCompleteHealth.cooldownActive).toBe(false);
		expect(afterCompleteHealth.recentOutcomes.at(-1)?.outcome).toBe("ok");

		const failOrder = await createWebOrder(dir, {
			kind: "booking",
			merchant: { name: "SRT", url: "https://etk.srail.kr/main.do" },
			title: "부산행 열차",
		});
		await expectOrderError(
			failWebOrder(dir, failOrder.id, "실패", "bad_kind" as never),
			400,
			"invalid_block_kind",
		);
		const failed = await failWebOrder(dir, failOrder.id, "WAF 403 차단", "waf");
		expect(failed.status).toBe("failed");
		const failHealth = assessOrderSiteHealth(dir, { domain: "etk.srail.kr", playbookId: "transport" });
		expect(failHealth.status).toBe("cooldown");
		expect(failHealth.cooldownActive).toBe(true);
		expect(failHealth.cooldownReason).toBe("waf");
	});
});
