import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeOrders, type OrderRouteDeps } from "./routes-orders.ts";

const temps: string[] = [];
function makeDir(): string {
	const d = mkdtempSync(join(tmpdir(), "dotz-routes-orders-"));
	temps.push(d);
	return d;
}

afterEach(() => {
	while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

async function callRoute(
	deps: OrderRouteDeps,
	method: string,
	path: string,
	payload?: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
	const url = new URL(`http://127.0.0.1:9999${path}`);
	const req = new Request(url, {
		method,
		headers: payload ? { "content-type": "application/json" } : undefined,
		body: payload ? JSON.stringify(payload) : undefined,
	});
	const res = await routeOrders(req, url, deps);
	expect(res).toBeDefined();
	return { status: res!.status, body: await res!.json() };
}

describe("routeOrders HTTP API & security boundaries", () => {
	test("playbooks lookup, full non-payment booking lifecycle, and owner-only decide gate", async () => {
		const dataDir = makeDir();
		const broadcasts: any[] = [];
		const cards: any[] = [];
		const notices: any[] = [];
		const wakes: string[] = [];
		const ledgerAdded: any[] = [];

		const ownerDeps: OrderRouteDeps = {
			dataDir,
			broadcast: ev => broadcasts.push(ev),
			emitCard: (order, text) => cards.push({ order, text }),
			syncNotice: order => notices.push(order),
			sendMessage: p => void wakes.push(p),
			addLedgerItem: item => ledgerAdded.push(item),
			actor: "owner",
			isAgent: false,
		};
		const agentDeps: OrderRouteDeps = { ...ownerDeps, actor: "hub-token", isAgent: true };

		// 1. Playbook lookup
		const pb = await callRoute(agentDeps, "GET", "/api/orders/playbooks?q=https%3A%2F%2Fbooking.naver.com%2Fb%2F1");
		expect(pb.status).toBe(200);
		expect(pb.body.playbook.id).toBe("naver-booking");

		// 2. Agent creates preparing order and appends live step
		const created = await callRoute(agentDeps, "POST", "/api/orders", {
			kind: "booking",
			merchant: { name: "테스트 식당", url: "https://booking.naver.com/b/1" },
			title: "금요일 저녁 2인 예약",
			schedule: { date: "2026-05-08", time: "19:00", partySize: 2 },
			paymentRequired: false,
			cancelPolicy: "방문 2시간 전까지 무료 취소",
		});
		expect(created.status).toBe(201);
		const id = created.body.order.id as string;
		expect(created.body.order.approvalSeal).toBeUndefined();
		expect(created.body.order.sealed).toBe(false);

		const stepped = await callRoute(agentDeps, "POST", `/api/orders/${id}/steps`, {
			label: "좌석 선택 완료",
			status: "done",
			detail: "창가 2인석",
		});
		expect(stepped.status).toBe(200);
		expect(stepped.body.order.steps.length).toBe(1);

		// 3. Request approval emits card + notice
		const reqApp = await callRoute(agentDeps, "POST", `/api/orders/${id}/request-approval`, {});
		expect(reqApp.status).toBe(200);
		expect(reqApp.body.order.status).toBe("awaiting_approval");
		expect(cards.length).toBe(1);
		expect(notices.length).toBeGreaterThanOrEqual(1);
		const hash = reqApp.body.order.approvalHash as string;

		// 4. Agent CANNOT approve or decide (403 owner_only)
		const agentApprove = await callRoute(agentDeps, "POST", `/api/orders/${id}/decide`, {
			action: "approve",
			expectedHash: hash,
		});
		expect(agentApprove.status).toBe(403);
		expect(agentApprove.body.code).toBe("owner_only");

		// 5. Agent CANNOT complete unapproved order (409 status guard)
		const earlyComplete = await callRoute(agentDeps, "POST", `/api/orders/${id}/complete`, { confirmationRef: "FAKE-1" });
		expect(earlyComplete.status).toBe(409);

		// 6. Owner approves with matching hash -> sealed & wakes orchestrator
		const ownerApprove = await callRoute(ownerDeps, "POST", `/api/orders/${id}/decide`, {
			action: "approve",
			expectedHash: hash,
		});
		expect(ownerApprove.status).toBe(200);
		expect(ownerApprove.body.order.status).toBe("approved");
		expect(ownerApprove.body.order.sealed).toBe(true);
		expect(wakes.length).toBe(1);
		expect(wakes[0]).toContain(id);

		// 7. Agent completes with valid seal -> records booking in ledger
		const done = await callRoute(agentDeps, "POST", `/api/orders/${id}/complete`, { confirmationRef: "NV-9988" });
		expect(done.status).toBe(200);
		expect(done.body.order.status).toBe("completed");
		expect(done.body.order.confirmationRef).toBe("NV-9988");
		expect(ledgerAdded.length).toBe(1);
		expect(ledgerAdded[0].what).toContain("NV-9988");
	});

	test("paymentRequired order transitions to handoff on owner approval and returns handoffUrl without auto-pay wake", async () => {
		const dataDir = makeDir();
		const wakes: string[] = [];
		const ownerDeps: OrderRouteDeps = {
			dataDir,
			broadcast: () => {},
			sendMessage: p => void wakes.push(p),
			actor: "owner",
			isAgent: false,
		};
		const created = await callRoute(ownerDeps, "POST", "/api/orders", {
			kind: "order",
			merchant: { name: "테스트 마켓", url: "https://www.coupang.com/vp/products/123" },
			title: "생수 2L x 12병",
			totalAmount: 14900,
			paymentRequired: true,
			cancelPolicy: "배송 시작 전 무료 취소",
			asideTabUrl: "https://checkout.coupang.com/order/123",
			requestApproval: true,
		});
		expect(created.status).toBe(201);
		const { id, approvalHash } = created.body.order;

		const approved = await callRoute(ownerDeps, "POST", `/api/orders/${id}/decide`, {
			action: "approve",
			expectedHash: approvalHash,
		});
		expect(approved.status).toBe(200);
		expect(approved.body.order.status).toBe("handoff");
		expect(approved.body.handoffUrl).toBe("https://checkout.coupang.com/order/123");
		expect(wakes.length).toBe(0);

		// Owner marks completed after finishing payment in browser
		const completed = await callRoute(ownerDeps, "POST", `/api/orders/${id}/complete`, { confirmationRef: "CP-7741" });
		expect(completed.status).toBe(200);
		expect(completed.body.order.status).toBe("completed");
	});

	test("blocks on CAPTCHA/WAF with cooldown health telemetry, rejects agent resume (403), and resumes on owner pass-through", async () => {
		const dataDir = makeDir();
		const wakes: string[] = [];
		const ownerDeps: OrderRouteDeps = {
			dataDir,
			broadcast: () => {},
			sendMessage: p => void wakes.push(p),
			actor: "owner",
			isAgent: false,
		};
		const agentDeps: OrderRouteDeps = { ...ownerDeps, actor: "hub-token", isAgent: true };

		const created = await callRoute(agentDeps, "POST", "/api/orders", {
			kind: "order",
			merchant: { name: "테스트 마켓", url: "https://www.coupang.com/vp/products/999" },
			title: "커피 원두 주문",
			paymentRequired: true,
			cancelPolicy: "배송 전 무료 취소",
		});
		const id = created.body.order.id as string;

		const blocked = await callRoute(agentDeps, "POST", `/api/orders/${id}/block`, {
			kind: "captcha",
			reason: "보안 문자 확인이 필요해요",
			asideTabUrl: "https://www.coupang.com/vp/products/999",
		});
		expect(blocked.status).toBe(200);
		expect(blocked.body.order.status).toBe("blocked");
		expect(blocked.body.order.blockKind).toBe("captcha");
		expect(blocked.body.health.status).toBe("cooldown");
		expect(blocked.body.health.cooldownActive).toBe(true);

		const healthList = await callRoute(agentDeps, "GET", "/api/orders/health");
		expect(healthList.status).toBe(200);
		expect(healthList.body.sites.some((s: any) => s.cooldownActive)).toBe(true);

		const pbHealth = await callRoute(agentDeps, "GET", "/api/orders/playbooks?q=https%3A%2F%2Fwww.coupang.com%2Fvp%2Fproducts%2F999");
		expect(pbHealth.status).toBe(200);
		expect(pbHealth.body.health.cooldownActive).toBe(true);

		// Agent cannot self-resume
		const agentResume = await callRoute(agentDeps, "POST", `/api/orders/${id}/resume`, {});
		expect(agentResume.status).toBe(403);
		expect(agentResume.body.code).toBe("owner_only");

		// Owner passes CAPTCHA and clicks resume -> clears cooldown & wakes orchestrator
		const ownerResume = await callRoute(ownerDeps, "POST", `/api/orders/${id}/resume`, { note: "캡차 통과함" });
		expect(ownerResume.status).toBe(200);
		expect(ownerResume.body.order.status).toBe("preparing");
		expect(wakes.length).toBe(1);
		expect(wakes[0]).toContain("캡차 통과함");

		const pbAfter = await callRoute(agentDeps, "GET", "/api/orders/playbooks?q=https%3A%2F%2Fwww.coupang.com%2Fvp%2Fproducts%2F999");
		expect(pbAfter.body.health.cooldownActive).toBe(false);
	});
});
