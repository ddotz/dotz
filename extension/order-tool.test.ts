import { describe, expect, test } from "bun:test";
import { jsonZod, params } from "./schema.ts";
import { ORDER_TOOL, orderTool } from "./order-tool.ts";

function setupTool(handler: (path: string, init?: RequestInit) => Promise<any>) {
	let registered: any;
	const pi = {
		zod: jsonZod,
		registerTool(def: any) {
			registered = { ...def, parameters: params(def.parameters) };
		},
	};
	orderTool(pi, handler);
	return registered;
}

describe("dotz_order deferred tool", () => {
	test("registers as search-exposed deferred tool", () => {
		const tool = setupTool(async () => ({ ok: true }));
		expect(tool.name).toBe(ORDER_TOOL);
		expect(tool.exposure).toBe("search");
		expect(tool.searchText).toContain("booking");
		expect(tool.searchText).toContain("playbook");
		expect(tool.parameters.type).toBe("object");
		expect(tool.parameters.required).toEqual(["action"]);
	});

	test("routes playbook, create, step, request_approval, complete, fail to HTTP API", async () => {
		const calls: Array<{ path: string; method: string; body?: any }> = [];
		const tool = setupTool(async (path, init) => {
			calls.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
			return { ok: true, id: "ord_1" };
		});

		await tool.execute("1", { action: "playbook", query: "https://booking.naver.com/test", kind: "booking" });
		expect(calls.at(-1)?.path).toContain("/api/orders/playbooks?q=");

		await tool.execute("2", {
			action: "create",
			kind: "booking",
			title: "금요일 저녁 예약",
			label: "사이트 확인",
			data: { merchant: "테스트 식당", url: "https://booking.naver.com/b/1", paymentRequired: false },
		});
		expect(calls.at(-1)?.path).toBe("/api/orders");
		expect(calls.at(-1)?.method).toBe("POST");
		expect(calls.at(-1)?.body.merchant).toEqual({ name: "테스트 식당", url: "https://booking.naver.com/b/1" });
		expect(calls.at(-1)?.body.initialStep.label).toBe("사이트 확인");

		await tool.execute("3", { action: "step", id: "ord_1", label: "시간 선택", detail: "19:00 2인" });
		expect(calls.at(-1)?.path).toBe("/api/orders/ord_1/steps");

		await tool.execute("4", { action: "request_approval", id: "ord_1", data: { cancelPolicy: "당일 취소 불가", totalAmount: 0 } });
		expect(calls.at(-1)?.path).toBe("/api/orders/ord_1/request-approval");
		expect(calls.at(-1)?.body.cancelPolicy).toBe("당일 취소 불가");

		await tool.execute("5", { action: "complete", id: "ord_1", data: { confirmationRef: "NV-123" } });
		expect(calls.at(-1)?.path).toBe("/api/orders/ord_1/complete");
		expect(calls.at(-1)?.body.confirmationRef).toBe("NV-123");

		await tool.execute("6", { action: "fail", id: "ord_1", data: { reason: "매진됨", blockKind: "sold_out" } });
		expect(calls.at(-1)?.path).toBe("/api/orders/ord_1/fail");
		expect(calls.at(-1)?.body).toEqual({ reason: "매진됨", kind: "sold_out" });

		await tool.execute("7", { action: "block", id: "ord_1", data: { blockKind: "captcha", reason: "보안 확인 필요", asideTabUrl: "https://booking.naver.com/b/1" } });
		expect(calls.at(-1)?.path).toBe("/api/orders/ord_1/block");
		expect(calls.at(-1)?.body).toEqual({ kind: "captcha", reason: "보안 확인 필요", asideTabUrl: "https://booking.naver.com/b/1" });
	});

	test("blocks external A2A session and quick chat", async () => {
		const tool = setupTool(async () => ({ ok: true }));
		const prevNet = process.env.DOTZ_NET_SESSION;
		const prevConv = process.env.DOTZ_CONV;
		try {
			process.env.DOTZ_NET_SESSION = "1";
			const r1 = await tool.execute("1", { action: "list" });
			expect(r1.isError).toBe(true);
			expect(r1.content[0].text).toContain("DOTZ_NET_SESSION=1");

			delete process.env.DOTZ_NET_SESSION;
			process.env.DOTZ_CONV = "quick";
			const r2 = await tool.execute("2", { action: "list" });
			expect(r2.isError).toBe(true);
			expect(r2.content[0].text).toContain("quick chat");
		} finally {
			if (prevNet === undefined) delete process.env.DOTZ_NET_SESSION; else process.env.DOTZ_NET_SESSION = prevNet;
			if (prevConv === undefined) delete process.env.DOTZ_CONV; else process.env.DOTZ_CONV = prevConv;
		}
	});
});
