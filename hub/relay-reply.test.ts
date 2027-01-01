import { describe, expect, test } from "bun:test";
import { msg } from "./i18n.ts";
import { toAct } from "./relay-live.ts";
import { createLiveSender } from "./relay-live-send.ts";
import { actHere } from "./relay-live-source.ts";
import { decodeReply, encodeReply, type RelayMonitor, takeReplies } from "./relay-reply.ts";
import { MAX_SNAPSHOT_CHARS } from "./relay-snapshot.ts";
import { addWatch, removeWatch } from "./watch.ts";

const RE = "0a1b2c3d";
const mon = (i: number, extra: Partial<RelayMonitor> = {}): RelayMonitor => ({ id: `check-${i}`, kind: "watch", name: `점검 ${i}`, last: "2027-01-01T00:00:00.000Z", next: "2027-01-01T01:00:00.000Z", every: "1시간마다", conn: "connected", result: "ok", ...extra });
const read = (lines: string[]) => lines.map(l => decodeReply(l.slice("[pc]".length))!);

describe("what may be asked of a relayed computer's monitors and commands", () => {
	test.each([
		{ action: "monitor", c: "main", op: "set", kind: "watch", mon: "a", values: { to: "chat" } },
		{ action: "monitor", c: "main", op: "set", kind: "watch", mon: "a", values: { discord: true } },
		{ action: "monitor", c: "main", op: "set", kind: "schedule", mon: "a", values: { text: "다른 지시" } },
		{ action: "monitor", c: "main", op: "set", kind: "watch", mon: "a", values: {} },
		{ action: "monitor", c: "main", op: "approve", kind: "watch", mon: "a" },
		{ action: "monitor", c: "main", op: "run", kind: "watch", mon: "../lanes" },
		{ action: "command", c: "main", text: "/login acme" },
		{ action: "command", c: "main", text: "/logout acme" },
		{ action: "command", c: "main", text: "/account auto" },
		{ action: "command", c: "main", text: "/abort" },
		{ action: "command", c: "main", text: "status" },
	])("%j is refused", act => expect(toAct(act)).toBeUndefined());

	test("a card's button that would run anything else is left out", () => {
		const card = { title: "제공사", facts: [], actions: [{ label: "로그인", send: "/login acme" }, { label: "상태", send: "/status" }] };
		expect(read(encodeReply("[pc]", { v: 1, at: 1, re: RE, card }))[0]!.card!.actions).toEqual([{ label: "상태", send: "/status" }]);
	});
});

describe("the answer to a request", () => {
	test("a long list goes over several lines, and is a list only once all of them are there", () => {
		const list = Array.from({ length: 50 }, (_, i) => mon(i)), lines = encodeReply("[pc]", { v: 1, at: 5, re: RE, monitors: list });
		expect(lines.length).toBeGreaterThan(1);
		for (const l of lines) expect(l.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS);
		expect(takeReplies(read(lines.slice(1)))).toEqual({ replies: [] });
		expect(takeReplies(read(lines)).monitors).toEqual({ at: 5, items: list });
	});

	test("a monitor that ran and one that was deleted change the list that is held", () => {
		const held = { at: 5, items: [mon(1), mon(2)] }, at = (n: number, body: object) => ({ v: 1 as const, at: n, re: RE, ...body });
		expect(takeReplies([at(6, { one: mon(1, { result: "fail" }) }), at(7, { gone: "check-2" })], held).monitors).toEqual({ at: 7, items: [mon(1, { result: "fail" })] });
	});

	test("a request whose id cannot be written down is not done", async () => {
		let ran = false;
		const acts = { load: () => ({ acts: [] }), save: () => { throw new Error("no space left"); } };
		const sender = createLiveSender({ now: () => 9, log: () => {}, acts, act: async () => { ran = true; } });
		expect(await sender.take("[pc]", RE, toAct({ action: "monitor", c: "main", op: "remove", kind: "watch", mon: "a" }))).toBeUndefined();
		expect(ran).toBe(false);
	});

	test("no address of a link goes out, whose query can be a signature", () => {
		const [line] = encodeReply("[pc]", { v: 1, at: 1, re: RE, one: mon(1, { summary: "받을 파일 https://x.example/f?sig=abcdef0123456789" }) });
		expect(line).not.toContain("x.example");
	});

	test("a request read twice is done and answered once, and a refused one says why", async () => {
		let ran = 0;
		const sender = createLiveSender({ now: () => 9, log: () => {}, act: async () => { if (ran++) throw new Error("거절"); return { gone: "a" }; } });
		const act = toAct({ action: "monitor", c: "main", op: "remove", kind: "watch", mon: "a" });
		expect(read((await sender.take("[pc]", RE, act))!)).toEqual([{ v: 1, at: 9, re: RE, gone: "a" }]);
		expect(await sender.take("[pc]", RE, act)).toBeUndefined();
		expect(ran).toBe(1);
		expect(read((await sender.take("[pc]", "0a1b2c3e", act))!)).toEqual([{ v: 1, at: 9, re: "0a1b2c3e", error: "거절" }]);
	});

	test("a watch paused for owner approval is marked here-only and refused on remote run", async () => {
		const w = addWatch({ name: "paused-approval", command: "echo hi", every_minutes: 10 }, "");
		try {
			w.state.paused = "password";
			const listed = await actHere({ action: "monitor", c: "main", op: "list" });
			expect(listed?.monitors?.find(m => m.id === "paused-approval")?.here).toBe(true);
			await expect(actHere({ action: "monitor", c: "main", op: "run", kind: "watch", mon: "paused-approval", seen: Date.now() })).rejects.toThrow(msg().relay.act_here);
			expect(w.state.paused).toBe("password");
		} finally {
			removeWatch(w.id);
		}
	});
});
