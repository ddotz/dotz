import { expect, test } from "bun:test";
import { NETWORK_TOOL, networkTool } from "./network-tool.ts";
import { jsonZod, params } from "./schema.ts";

function setup() {
	let registered: any;
	const calls: { path: string; init?: RequestInit }[] = [];
	const pi = {
		zod: jsonZod,
		registerTool(tool: any) {
			registered = { ...tool, parameters: params(tool.parameters) };
		},
	};
	networkTool(pi, async (path, init) => {
		calls.push({ path, init });
		return { ok: true, path };
	});
	return { tool: registered, calls };
}

test("networkTool registers compact deferred search tool", () => {
	const { tool } = setup();
	expect(tool.name).toBe(NETWORK_TOOL);
	expect(tool.exposure).toBe("search");
	expect(tool.searchText).toContain("network");
	expect(tool.parameters.required).toEqual(["action"]);
	const serializedBytes = Buffer.byteLength(
		JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }),
	);
	expect(serializedBytes).toBeLessThanOrEqual(520);
});

test("networkTool maps all actions to expected HTTP routes", async () => {
	const { tool, calls } = setup();

	await tool.execute("1", { action: "me" });
	expect(calls.at(-1)).toEqual({ path: "/api/network/me", init: undefined });

	await tool.execute("2", { action: "contacts" });
	expect(calls.at(-1)).toEqual({ path: "/api/network/contacts", init: undefined });

	await tool.execute("3", { action: "invite", data: { note: "가족", ttlHours: 12 } });
	expect(calls.at(-1)?.path).toBe("/api/network/invites");
	expect(calls.at(-1)?.init?.method).toBe("POST");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ note: "가족", ttlHours: 12 });

	await tool.execute("4", { action: "threads", contactId: "dotz:abc" });
	expect(calls.at(-1)?.path).toBe("/api/network/threads?contactId=dotz%3Aabc");

	await tool.execute("5", {
		action: "ask_peer",
		contactId: "dotz:abc",
		data: { topic: "식사", text: "내일 점심 가능하세요?" },
	});
	expect(calls.at(-1)?.path).toBe("/api/network/threads");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
		contactId: "dotz:abc",
		topic: "식사",
		text: "내일 점심 가능하세요?",
		kind: "message",
	});

	await tool.execute("6", { action: "reply", threadId: "thr_1", data: { text: "가능해요" } });
	expect(calls.at(-1)?.path).toBe("/api/network/threads/thr_1/send");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ text: "가능해요", kind: "message" });

	await tool.execute("7", { action: "propose_commit", threadId: "thr_1", data: { text: "12시 확정할까요?" } });
	expect(calls.at(-1)?.path).toBe("/api/network/threads/thr_1/send");
	expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({ text: "12시 확정할까요?", kind: "proposal" });

	const missing = await tool.execute("8", { action: "reply" });
	expect(JSON.parse(missing.content[0].text).error).toContain("threadId");
});
