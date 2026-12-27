import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeOrders, type PublicWebOrder } from "./routes-orders.ts";
import { fakeHub, idleState, json, on } from "./test-web.ts";
import { blockWebOrder, createWebOrder, requestWebOrderApproval } from "./web-orders.ts";

const dataDir = mkdtempSync(join(tmpdir(), "dotz-order-web-"));
const ts = "2026-12-27T01:00:00.000Z";
const wakes: string[] = [];

let currentOrder!: PublicWebOrder;
let currentNotice: any;

function makeNotice(order: PublicWebOrder) {
	return {
		id: `ordn_${order.id}`,
		cls: "ask",
		kind: "alert",
		tone: "wait",
		title: `${order.merchant.name} · ${order.title}`,
		text: order.cancelPolicy,
		open: "main",
		src: "main",
		at: ts,
		ts,
		updated: ts,
		read: false,
		nk: "order",
		key: `order:${order.id}`,
		order,
	};
}

const hub = fakeHub({
	slowTimers: true,
	state: () => idleState({ notices_unread: currentNotice?.read ? 0 : 1 }),
	api: async (req, url) => {
		const p = url.pathname;
		if (p.startsWith("/api/orders")) {
			return routeOrders(req, url, {
				dataDir,
				broadcast: ev => {
					const rec = ev as { kind?: string; order?: PublicWebOrder };
					if (rec.kind === "order_updated" && rec.order) {
						currentOrder = rec.order;
						currentNotice = makeNotice(rec.order);
						hub.push(ev as any);
					}
				},
				sendMessage: prompt => void wakes.push(prompt),
				actor: "owner",
				isAgent: false,
			});
		}
		if (p === "/api/history") {
			return json({
				target: url.searchParams.get("target") || "main",
				events: [
					{
						ts,
						kind: "out",
						source: "gateway",
						target: "web",
						text: `[ask] 예약 승인 요청: ${currentOrder.merchant.name}`,
						nk: "order",
						order: currentOrder,
					},
				],
			});
		}
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return json({ items: [] });
		if (p === "/api/notices" && req.method === "GET") return json({ items: [currentNotice], unread: currentNotice?.read ? 0 : 1, gone: [] });
		if (req.method === "POST" && p === "/api/notices/read") {
			if (currentNotice) currentNotice.read = true;
			return json({ unread: 0 });
		}
		if (req.method === "POST" && p === "/api/read") return json({ ok: true });
		return undefined;
	},
});

afterAll(() => {
	hub.stop();
	rmSync(dataDir, { recursive: true, force: true });
});

async function seedOrder(paymentRequired: boolean): Promise<PublicWebOrder> {
	const created = await createWebOrder(dataDir, {
		kind: paymentRequired ? "order" : "booking",
		merchant: {
			name: paymentRequired ? "테스트 스토어" : "스시 테스트",
			url: paymentRequired ? "https://smartstore.naver.com/test/1" : "https://booking.naver.com/b/1",
		},
		title: paymentRequired ? "원두 1kg 주문" : "금요일 저녁 2인 예약",
		items: [{ name: paymentRequired ? "에티오피아 원두 1kg" : "디너 코스", qty: paymentRequired ? 1 : 2, price: paymentRequired ? 29000 : 80000 }],
		schedule: paymentRequired ? undefined : { date: "2026-05-08", time: "19:00", partySize: 2, location: "강남구" },
		totalAmount: paymentRequired ? 29000 : 160000,
		currency: "KRW",
		paymentRequired,
		paymentMethodHint: paymentRequired ? "네이버페이" : "현장 결제",
		cancelPolicy: "방문 24시간 전까지 무료 취소, 당일 취소 불가",
		asideTabUrl: paymentRequired ? "https://order.pay.naver.com/orderSheet/test" : "https://booking.naver.com/b/1/confirm",
		initialStep: { label: "옵션·일정 선택 완료", status: "done", detail: "조건 확인 끝" },
	});
	const waiting = await requestWebOrderApproval(dataDir, created.id);
	const { approvalSeal: _s, ...pub } = waiting;
	currentOrder = { ...pub, sealed: false };
	currentNotice = makeNotice(currentOrder);
	return currentOrder;
}

describe("order/booking approval card WebView E2E", () => {
	test("lazy-loads orders chunk on mobile 390px without overflow, approves non-payment booking with HMAC seal, and wakes orchestrator", async () => {
		wakes.length = 0;
		const ord = await seedOrder(false);
		const v = await hub.view({ width: 390, height: 844 });
		const { waitFor, ev, run } = on(v);
		await v.navigate(`${hub.origin}/#chat/main`);

		await waitFor(`!!document.querySelector('.ord-host[data-ord-id="${ord.id}"] .ord-card .ord-act-pri')`);
		const overflow = await ev<boolean>(`document.querySelector(".ord-card").scrollWidth > document.querySelector(".ord-card").clientWidth + 1`);
		expect(overflow).toBe(false);

		const policyText = await ev<string>(`document.querySelector(".ord-policy-tx")?.textContent || ""`);
		expect(policyText).toContain("무료 취소");

		await run(`document.querySelector('.ord-host[data-ord-id="${ord.id}"] .ord-card .ord-act-pri').click()`);
		await waitFor(`!!document.querySelector('.ord-host[data-ord-id="${ord.id}"] .ord-card.ord-state-approved')`);
		expect(wakes.length).toBe(1);
		expect(wakes[0]).toContain(ord.id);
	});

	test("payment-required order transitions to handoff on owner approval and supports owner completion in Home Review Hub", async () => {
		wakes.length = 0;
		const ord = await seedOrder(true);
		const v = await hub.view({ width: 1280, height: 800 });
		const { waitFor, ev, run } = on(v);
		await v.navigate(`${hub.origin}/#home`);

		await waitFor(`!!document.querySelector('#home-hub .ord-host[data-ord-id="${ord.id}"] .ord-card .ord-act-pri')`);
		await run(`window.open = () => null; document.querySelector('#home-hub .ord-host[data-ord-id="${ord.id}"] .ord-card .ord-act-pri').click()`);
		await waitFor(`!!document.querySelector('#home-hub .ord-card.ord-state-handoff .ord-handoff')`);
		expect(wakes.length).toBe(0);

		const handoffHref = await ev<string>(`document.querySelector('#home-hub .ord-handoff-open')?.getAttribute("href") || ""`);
		expect(handoffHref).toBe("https://order.pay.naver.com/orderSheet/test");

		await run(`(() => { const inp = document.querySelector('#home-hub .ord-handoff-form input'); inp.value = "NP-20260508"; inp.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector('#home-hub .ord-handoff-form button').click(); })()`);
		await waitFor(`!!document.querySelector('#home-hub .ord-card.ord-state-completed .ord-ref')`);
		const refText = await ev<string>(`document.querySelector('#home-hub .ord-ref')?.textContent || ""`);
		expect(refText).toContain("NP-20260508");
	});

	test("renders blocked CAPTCHA banner on mobile 390px without overflow and resumes order on owner click", async () => {
		wakes.length = 0;
		const created = await createWebOrder(dataDir, {
			kind: "order",
			merchant: { name: "테스트 마켓", url: "https://www.coupang.com/vp/products/777" },
			title: "생필품 묶음 주문",
			totalAmount: 19900,
			currency: "KRW",
			paymentRequired: true,
			cancelPolicy: "배송 전 무료 취소",
		});
		const blocked = await blockWebOrder(dataDir, created.id, {
			kind: "captcha",
			reason: "보안 확인(CAPTCHA)을 브라우저에서 통과해 주세요",
			asideTabUrl: "https://www.coupang.com/vp/products/777",
		});
		const { approvalSeal: _s, ...pub } = blocked;
		currentOrder = { ...pub, sealed: false };
		currentNotice = makeNotice(currentOrder);

		const v = await hub.view({ width: 390, height: 844 });
		const { waitFor, ev, run } = on(v);
		await v.navigate(`${hub.origin}/#chat/main`);

		await waitFor(`!!document.querySelector('.ord-host[data-ord-id="${blocked.id}"] .ord-blocked .ord-act-resume')`);
		const overflow = await ev<boolean>(`document.querySelector(".ord-card").scrollWidth > document.querySelector(".ord-card").clientWidth + 1`);
		expect(overflow).toBe(false);

		const blockReason = await ev<string>(`document.querySelector(".ord-blocked-tx")?.textContent || ""`);
		expect(blockReason).toContain("CAPTCHA");

		await run(`document.querySelector('.ord-host[data-ord-id="${blocked.id}"] .ord-blocked .ord-act-resume').click()`);
		await waitFor(`!!document.querySelector('.ord-host[data-ord-id="${blocked.id}"] .ord-card.ord-state-preparing')`);
		expect(wakes.length).toBe(1);
		expect(wakes[0]).toContain(blocked.id);
	});
});
