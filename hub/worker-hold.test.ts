import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance, clock } from "./runtime/test-clock.ts";
import { createWorkerHold, hasYieldedPrompts, STALE_OLD_BYTES, STALE_OLD_MS, STALE_PARKED_BYTES, STALE_PARKED_MS, staleRotatePrior } from "./worker-hold.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("createWorkerHold without wakeGraceMs acts immediately after workers finish (backward compatible)", async () => {
	let live = 1;
	let acted = 0;
	const proc = {};
	const hold = createWorkerHold({ process: () => proc, live: () => live, log: () => {} });
	hold.run("rotate", () => acted++);
	expect(acted).toBe(0);
	expect(hold.waiting()).toBe(true);
	await advance(5_000);
	expect(acted).toBe(0);
	live = 0;
	await advance(5_000);
	expect(acted).toBe(1);
	expect(hold.waiting()).toBe(false);
});

test("createWorkerHold with wakeGraceMs and ready waits through async wake window and resets if new workers spawn", async () => {
	let live = 1;
	let yielded = true;
	let acted = 0;
	const proc = { hasYieldedPrompts: () => yielded };
	expect(hasYieldedPrompts(proc)).toBe(true);
	expect(hasYieldedPrompts({})).toBe(false);

	const hold = createWorkerHold({
		process: () => proc,
		live: () => live,
		log: () => {},
		wakeGraceMs: 15_000,
		ready: () => !hasYieldedPrompts(proc),
	});
	hold.run("rotate", () => acted++);
	expect(acted).toBe(0);

	// Subagent vanishes, but yielded prompt is still pending and wakeGraceMs has not elapsed.
	live = 0;
	await advance(5_000);
	expect(acted).toBe(0);
	await advance(15_000);
	expect(acted).toBe(0); // still waiting because ready() is false (yielded prompt still pending)

	// Parent wakes up and spawns a second subagent -> resets quiet timer.
	yielded = false;
	live = 1;
	await advance(5_000);
	expect(acted).toBe(0);

	// Second subagent ends -> must wait full 15s wakeGraceMs before acting.
	live = 0;
	await advance(5_000); // first tick observing live === 0 starts quietSince
	expect(acted).toBe(0);
	await advance(10_000);
	expect(acted).toBe(0);
	await advance(5_000);
	expect(acted).toBe(1);
	expect(hold.waiting()).toBe(false);
});

test("createWorkerHold holds run() when live is 0 but ready() is false until wake settles", async () => {
	let yielded = true;
	let acted = 0;
	const proc = { hasYieldedPrompts: () => yielded };
	const hold = createWorkerHold({
		process: () => proc,
		live: () => 0,
		log: () => {},
		wakeGraceMs: 15_000,
		ready: () => !hasYieldedPrompts(proc),
	});
	hold.run("restart", () => acted++);
	expect(acted).toBe(0);
	expect(hold.waiting()).toBe(true);
	await advance(10_000);
	expect(acted).toBe(0);
	yielded = false;
	await advance(5_000);
	expect(acted).toBe(1);
});

test("staleRotatePrior rotates stale large parked session files and keeps small or recent ones", () => {
	const dir = mkdtempSync(join(tmpdir(), "worker-hold-stale-"));
	dirs.push(dir);
	const now = 1_800_000_000_000;
	const mk = (name: string, bytes: number, ageMs: number) => {
		const f = join(dir, name);
		writeFileSync(f, "x".repeat(bytes));
		const t = new Date(now - ageMs);
		utimesSync(f, t, t);
		return f;
	};
	expect(staleRotatePrior(join(dir, "missing.jsonl"), undefined, now)).toBe(false);
	expect(staleRotatePrior(mk("recent-big.jsonl", STALE_PARKED_BYTES + 10, STALE_PARKED_MS - 1_000), undefined, now)).toBe(false);
	expect(staleRotatePrior(mk("idle-big.jsonl", STALE_PARKED_BYTES + 10, STALE_PARKED_MS + 1_000), undefined, now)).toBe(true);
	expect(staleRotatePrior(mk("idle-med.jsonl", STALE_OLD_BYTES + 10, STALE_PARKED_MS + 1_000), undefined, now)).toBe(false);
	expect(staleRotatePrior(mk("old-med.jsonl", STALE_OLD_BYTES + 10, STALE_OLD_MS + 1_000), undefined, now)).toBe(true);
	expect(staleRotatePrior(mk("old-small.jsonl", STALE_OLD_BYTES, STALE_OLD_MS + 1_000), undefined, now)).toBe(false);
	const recentFile = mk("touched-recently.jsonl", STALE_PARKED_BYTES + 10, 1_000);
	expect(staleRotatePrior(recentFile, now - STALE_PARKED_MS - 1_000, now)).toBe(true);
});

test("createWorkerHold coalesces incoming requests keeping highest-priority / latest action", async () => {
	let live = 1;
	const ran: string[] = [];
	const proc = {};
	const hold = createWorkerHold({ process: () => proc, live: () => live, log: () => {} });
	hold.run("pause timer ended", () => ran.push("restart"));
	hold.run("model chain moved to openai/gpt-5", () => ran.push("failover"));
	hold.run("pause timer ended", () => ran.push("low-prio-ignored"));
	expect(ran).toEqual([]);
	live = 0;
	await advance(5_000);
	expect(ran).toEqual(["failover"]);
});

test("createWorkerHold compensates for a 61-minute laptop sleep gap without cutting running workers on wake", async () => {
	let live = 1;
	let acted = 0;
	const proc = {};
	const hold = createWorkerHold({ process: () => proc, live: () => live, log: () => {}, boundMs: 30 * 60_000 });
	hold.run("rotate", () => acted++);
	await advance(60_000);
	expect(acted).toBe(0);
	clock.now += 61 * 60_000;
	await advance(5_000);
	expect(acted).toBe(0);
	expect(hold.waiting()).toBe(true);
	live = 0;
	await advance(5_000);
	expect(acted).toBe(1);
});
