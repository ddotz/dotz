// tailEvents parsed the whole inbox/outbox tail (up to 4 MB each) on every chat history page, conversation list, decision card and file
// check. It now keeps what it parsed and reads only the appended bytes; the result must stay what a fresh read of the window gives.
import { afterAll, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "./config.ts";
import { answeredIds, answeredSince, emit, ownerAnsweredSince, ownerMessage, recentOwnerMessages, tailEvents } from "./events.ts";

const dir = mkdtempSync(join(tmpdir(), "dotz-tail-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const line = (n: number, pad = "") => `${JSON.stringify({ ts: `2026-10-26T00:00:${String(n).padStart(6, "0")}Z`, kind: "out", source: "t", text: `m${n}${pad}` })}\n`;
const parses = () => {
	const spy = spyOn(JSON, "parse");
	return { count: () => spy.mock.calls.length, done: () => spy.mockRestore() };
};

test("an unchanged file is not parsed again, and an append parses only the new line", () => {
	const file = join(dir, "a.jsonl");
	writeFileSync(file, Array.from({ length: 500 }, (_, i) => line(i)).join(""));
	expect(tailEvents(file)).toHaveLength(500);
	const p = parses();
	try {
		expect(tailEvents(file)).toHaveLength(500);
		expect(p.count()).toBe(0);
		appendFileSync(file, line(500));
		const after = tailEvents(file);
		expect(p.count()).toBe(1);
		expect(after.at(-1)?.text).toBe("m500");
		expect(after).toHaveLength(501);
	} finally {
		p.done();
	}
});

test("a caller changing the returned list does not change the next answer", () => {
	const file = join(dir, "b.jsonl");
	writeFileSync(file, line(1) + line(2));
	tailEvents(file).length = 0;
	expect(tailEvents(file).map(e => e.text)).toEqual(["m1", "m2"]);
});

test("a rewritten (trimmed) file, a half-written last line and the 4 MB window read the same as a fresh read", () => {
	const file = join(dir, "c.jsonl");
	writeFileSync(file, line(1) + line(2) + line(3));
	tailEvents(file);
	writeFileSync(file, line(3));
	expect(tailEvents(file).map(e => e.text)).toEqual(["m3"]);
	appendFileSync(file, line(4).slice(0, 20));
	expect(tailEvents(file).map(e => e.text)).toEqual(["m3"]);
	appendFileSync(file, line(4).slice(20));
	expect(tailEvents(file).map(e => e.text)).toEqual(["m3", "m4"]);

	const big = join(dir, "d.jsonl");
	const pad = "x".repeat(2000);
	writeFileSync(big, Array.from({ length: 2200 }, (_, i) => line(i, pad)).join(""));
	const first = tailEvents(big);
	for (let i = 2200; i < 2300; i++) appendFileSync(big, line(i, pad));
	const grown = tailEvents(big);
	const fresh = join(dir, "e.jsonl");
	writeFileSync(fresh, Array.from({ length: 2300 }, (_, i) => line(i, pad)).join(""));
	expect(first.length).toBeLessThan(2200);
	expect(grown.map(e => e.text)).toEqual(tailEvents(fresh).map(e => e.text));
	expect(grown.at(-1)?.text).toBe(`m2299${pad}`);
});

test("evicting lines past 4 MB updates answered and owner indexes incrementally without O(N) rescans", () => {
	const pad = "y".repeat(2000);
	const baseMs = Date.parse("2026-10-26T00:00:00.000Z");
	const inLines: string[] = [];
	const outLines: string[] = [];
	for (let i = 0; i < 2200; i++) {
		const ts = new Date(baseMs + i * 1000).toISOString();
		const mid = `m-${i}`;
		inLines.push(JSON.stringify({ ts, kind: "message", source: "web", channel: "web", author: "owner", text: `q${i} ${pad}`, mid }));
		outLines.push(JSON.stringify({ ts, kind: "out", source: "orchestrator", target: "web", text: `a${i} ${pad}`, reply_to: mid }));
		outLines.push(JSON.stringify({ ts, kind: "delivery", source: "gateway", target: "web", ref: mid, state: "answered", text: pad }));
	}
	writeFileSync(paths.inbox, `${inLines.join("\n")}\n`);
	writeFileSync(paths.outbox, `${outLines.join("\n")}\n`);
	expect(answeredIds().length).toBeGreaterThan(100);
	expect(recentOwnerMessages().length).toBeGreaterThan(100);

	const nextTs = new Date(baseMs + 2201 * 1000).toISOString();
	emit("inbox", { ts: nextTs, kind: "message", source: "web", channel: "web", author: "owner", text: `q-new ${pad}`, mid: "m-new" });
	emit("outbox", { ts: nextTs, kind: "out", source: "orchestrator", target: "web", text: `a-new ${pad}`, reply_to: "m-new" });
	emit("outbox", { ts: nextTs, kind: "delivery", source: "gateway", target: "web", ref: "m-new", state: "answered", text: pad });

	const parseSpy = spyOn(Date, "parse");
	try {
		expect(answeredIds()).toContain("m-new");
		expect(answeredIds()).not.toContain("m-0");
		expect(ownerMessage("m-new")?.text).toContain("q-new");
		expect(ownerMessage("m-0")).toBeUndefined();
		expect(ownerAnsweredSince("main", "m-2199", new Date(baseMs + 2199 * 1000).toISOString())).toBe(true);
		expect(answeredSince("web", baseMs + 2200 * 1000, "m-new")).toBe(true);
		const owners = recentOwnerMessages();
		expect(owners.at(-1)?.replyTo).toBe("m-new");
		expect(parseSpy.mock.calls.length).toBeLessThan(20);
	} finally {
		parseSpy.mockRestore();
	}
});
