import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";
import { resetOwnAddresses, setOwnAddresses } from "./mail-state.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import { nextZelePollMs, startZele, tick, type NewMail } from "./zele.ts";

const ME = "Me <me@example.com>";
const KIM = "Kim <kim@example.com>";
const THREE_MESSAGES = ["Subject: s", "Messages: 3", `${"─".repeat(60)}`, `From: ${KIM}`, "Date: Oct 20, 10:00 AM", "", "Can you?", "─".repeat(60), `From: ${ME}`, "Date: Oct 21, 10:00 AM", "", "Yes.", "─".repeat(60), `From: ${KIM}`, "Date: Oct 22, 10:00 AM", "", "내일 몇 시에 볼까요?"].join("\n");

beforeEach(() => {
	rmSync(join(DATA_DIR, "zele-state.json"), { force: true });
	resetOwnAddresses();
	setOwnAddresses("zele", ["me@example.com"]);
});

const overlap = () => {
	const flying = new Map<string, number>(), most = new Map<string, number>();
	return {
		most,
		async run<T>(kind: string, done: () => T): Promise<T> {
			const n = (flying.get(kind) ?? 0) + 1;
			flying.set(kind, n);
			most.set(kind, Math.max(most.get(kind) ?? 0, n));
			await flush(1);
			flying.set(kind, flying.get(kind)! - 1);
			return done();
		},
	};
};

test("the inbox and sent lists, the two calendar lists and the thread reads each overlap, and the mail is posted in the listed order", async () => {
	const ids = ["t1", "t2", "t3", "t4", "t5", "t6", "t7"];
	const rows = (from: string, messages: number) => ids.map(id => ({ id, from, subject: `제목 ${id}`, messages, date: `10월 ${20 + messages}일, 오전 10:00`, flags: "unread", snippet: "x" }));
	const posted: string[] = [];
	const hooks = { alert: () => {}, brief: () => {}, mail: async (m: NewMail) => void posted.push(m.id) };
	const seed = async (args: string[]) => (args[0] === "cal" || args.includes("sent") ? [] : rows(ME, 1));
	await tick(hooks, new Date(), seed, async () => "");

	const t = overlap();
	const list = (args: string[]) => t.run(args[0] === "cal" ? "calendar" : "mail", () => (args[0] === "cal" || args.includes("sent") ? [] : rows(KIM, 2)));
	const reading: string[] = [];
	const read = (id: string) => t.run("read", () => (reading.push(id), THREE_MESSAGES));
	await tick(hooks, new Date(), list, read);

	expect(t.most.get("mail")).toBe(2);
	expect(t.most.get("calendar")).toBe(2);
	expect(t.most.get("read")).toBeGreaterThan(1);
	expect(t.most.get("read")).toBeLessThanOrEqual(3);
	expect(reading.toSorted()).toEqual(ids);
	expect(posted).toEqual(ids);
});

describe("vanished lookUp parallelism and polling jitter/backoff", () => {
	let inFlight = 0, maxInFlight = 0;
	let spawnSpy: ReturnType<typeof spyOn>;
	let whichSpy: ReturnType<typeof spyOn>;
	beforeAll(() => {
		whichSpy = spyOn(Bun, "which").mockReturnValue("/bin/zele");
		spawnSpy = spyOn(Bun, "spawn").mockImplementation(((cmd: string[]) => {
			if (cmd[1] === "whoami") {
				return { pid: 0, stdout: new Response("me@example.com\n").body, stderr: new Response("").body, exited: Promise.resolve(0), kill() {} };
			}
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			return {
				pid: 0,
				stdout: new Response("").body,
				stderr: new Response(`Error: event "${cmd[3]}" not found`).body,
				exited: flush(1).then(() => (inFlight--, 1)),
				kill() {},
			};
		}) as unknown as typeof Bun.spawn);
	});
	afterAll(() => {
		spawnSpy.mockRestore();
		whichSpy.mockRestore();
	});

	test("vanished lookUp calls run in parallel (cap 3) and fire cancellation alerts in original order", async () => {
		const events = ["e1", "e2", "e3", "e4", "e5"].map(id => ({ id, summary: `S-${id}`, start: "1월 20일, 오전 10:00", end: "", account: "me@example.com" }));
		const alerts: string[] = [];
		const hooks = { alert: (t: string) => void alerts.push(t), brief: () => {}, mail: async () => {} };
		await tick(hooks, new Date(2026, 0, 15, 12, 0, 0), async args => (args[0] === "cal" && args.includes("--days") ? events : []), async () => "");
		await tick(hooks, new Date(2026, 0, 15, 12, 5, 0), async () => [], async () => "");
		expect(maxInFlight).toBeGreaterThan(1);
		expect(maxInFlight).toBeLessThanOrEqual(3);
		expect(alerts).toEqual(events.map(e => `일정 취소: 1/20 10:00 · ${e.summary}`));
	});

	test("nextZelePollMs and startZele apply +-15% jitter and exponential backoff up to 15m on failures/429", async () => {
		expect(nextZelePollMs(0, 60_000, () => 0)).toBe(51_000);
		expect(nextZelePollMs(0, 60_000, () => 1)).toBe(69_000);
		expect(nextZelePollMs(1, 60_000, () => 0.5)).toBe(120_000);
		expect(nextZelePollMs(2, 60_000, () => 0.5)).toBe(240_000);
		expect(nextZelePollMs(5, 60_000, () => 0.5)).toBe(900_000);

		const ac = new AbortController();
		let calls = 0;
		const alerts: string[] = [];
		try {
			await startZele(
				{ alert: t => void alerts.push(t), brief: () => {}, mail: async () => {} },
				{
					pollMs: 60_000,
					rand: () => 0.5,
					signal: ac.signal,
					runTick: async () => {
						calls++;
						if (calls <= 2) throw new Error("http 429 rate limit");
					},
				},
			);
			expect(calls).toBe(1);
			await advance(119_999);
			expect(calls).toBe(1);
			await advance(1); // fails=1 -> 120_000ms
			expect(calls).toBe(2);
			await advance(239_999);
			expect(calls).toBe(2);
			await advance(1); // fails=2 -> 240_000ms, succeeds -> fails=0
			expect(calls).toBe(3);
			await advance(60_000); // reset back to 60_000ms
			expect(calls).toBe(4);
		} finally {
			ac.abort();
		}
	});
});
