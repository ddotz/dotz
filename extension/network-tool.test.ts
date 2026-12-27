import { expect, test } from "bun:test";
import { NETWORK_TOOL, networkTool } from "./network-tool.ts";
import { jsonZod, params } from "./schema.ts";

function setup(responder?: (path: string, init?: RequestInit) => any) {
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
		return responder ? responder(path, init) : { ok: true, path };
	});
	return { tool: registered, calls };
}

test("networkTool registers compact deferred search tool", () => {
	const { tool } = setup();
	expect(tool.name).toBe(NETWORK_TOOL);
	expect(tool.exposure).toBe("search");
	expect(tool.searchText).toContain("network");
	expect(tool.parameters.required).toEqual(["action"]);
	expect(tool.parameters.properties.topic).toEqual({ type: "string" });
	const serializedBytes = Buffer.byteLength(
		JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }),
	);
	expect(serializedBytes).toBeLessThanOrEqual(520);
});

test("networkTool maps all actions to expected HTTP routes", async () => {
	const { tool, calls } = setup();

	const me = await tool.execute("1", { action: "me" });
	expect(calls.at(-1)).toEqual({ path: "/api/network/me", init: undefined });
	expect(me.content[0].text).not.toContain("\n");
	expect(me.isError).toBeUndefined();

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
		topic: "식사",
		text: "내일 점심 가능하세요?",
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
	expect(missing.isError).toBe(true);
	expect(JSON.parse(missing.content[0].text).error).toContain("threadId");

	const missingAsk = await tool.execute("9", { action: "ask_peer", contactId: "dotz:abc" });
	expect(missingAsk.isError).toBe(true);
	expect(JSON.parse(missingAsk.content[0].text).error).toContain("topic");

	const invalid = await tool.execute("10", { action: "bogus" });
	expect(invalid.isError).toBe(true);
	expect(JSON.parse(invalid.content[0].text).error).toContain("Invalid action");
});

test("networkTool strips huge qrSvg while preserving shareText and sets isError on HTTP failures", async () => {
	const { tool } = setup(path => {
		if (path === "/api/network/invites") {
			return {
				ok: true,
				code: "DOTZ-INV-123",
				url: "https://dotz.example/i/123",
				expiresAt: "2027-01-01T00:00:00Z",
				qrSvg: `<svg>${"<rect/>".repeat(1800)}</svg>`,
				shareText: "dotz 초대 코드: DOTZ-INV-123",
			};
		}
		throw new Error("502 Bad Gateway");
	});

	const inv = await tool.execute("i1", { action: "invite" });
	expect(inv.isError).toBeUndefined();
	expect(inv.content[0].text).not.toContain("\n  ");
	const parsed = JSON.parse(inv.content[0].text);
	expect(parsed.qrSvg).toBeUndefined();
	expect(parsed.qrSvgOmitted).toBe(true);
	expect(parsed.shareText).toBe("dotz 초대 코드: DOTZ-INV-123");
	expect(parsed.code).toBe("DOTZ-INV-123");
	expect(parsed.url).toBe("https://dotz.example/i/123");
	expect(parsed.expiresAt).toBe("2027-01-01T00:00:00Z");

	const failed = await tool.execute("i2", { action: "me" });
	expect(failed.isError).toBe(true);
	expect(JSON.parse(failed.content[0].text).error).toContain("502 Bad Gateway");
});

test("networkTool refuses threads in DOTZ_NET_SESSION=1, validates raw.data, and supports top-level or data invite options", async () => {
	const savedNet = process.env.DOTZ_NET_SESSION;
	try {
		const { tool, calls } = setup();

		const badArr = await tool.execute("d1", { action: "invite", data: ["not-an-object"] });
		expect(badArr.isError).toBe(true);
		const badStr = await tool.execute("d2", { action: "invite", data: "oops" });
		expect(badStr.isError).toBe(true);
		const badNull = await tool.execute("d3", { action: "invite", data: null });
		expect(badNull.isError).toBe(true);
		expect(calls).toHaveLength(0);

		await tool.execute("d4", {
			action: "invite",
			note: "top",
			ttlHours: 24,
			directUrl: "https://d.example",
			relayUrl: "https://r.example",
		});
		expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
			note: "top",
			ttlHours: 24,
			directUrl: "https://d.example",
			relayUrl: "https://r.example",
		});

		await tool.execute("d5", {
			action: "invite",
			note: undefined,
			data: { note: "from-data", ttlHours: 48, directUrl: "https://d2.example", relayUrl: "https://r2.example" },
		});
		expect(JSON.parse(String(calls.at(-1)?.init?.body))).toEqual({
			note: "from-data",
			ttlHours: 48,
			directUrl: "https://d2.example",
			relayUrl: "https://r2.example",
		});

		process.env.DOTZ_NET_SESSION = "1";
		const blocked = await tool.execute("d6", { action: "threads", threadId: "thr_1" });
		expect(blocked.isError).toBe(true);
		expect(JSON.parse(blocked.content[0].text).error).toContain("DOTZ_NET_SESSION=1");
	} finally {
		if (savedNet === undefined) delete process.env.DOTZ_NET_SESSION;
		else process.env.DOTZ_NET_SESSION = savedNet;
	}
});
