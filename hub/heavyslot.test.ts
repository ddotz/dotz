import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireHeavySlot, pidAlive } from "./heavyslot.ts";
import { advance } from "./runtime/test-clock.ts";

let dir = "";
beforeEach(() => {
	dir = join(mkdtempSync(join(tmpdir(), "dotz-heavy-")), "heavy");
});
afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

test("a second run waits until the first releases the only slot", async () => {
	const first = await acquireHeavySlot({ dir, label: "first", slots: 1 });
	let released = false;
	const second = acquireHeavySlot({ dir, label: "second", slots: 1 }).then(s => ({ s, releasedFirst: released }));
	expect(readFileSync(join(dir, "slot.1"), "utf8")).toContain(" first");
	released = true;
	first.release();
	const { s, releasedFirst } = await second;
	expect(releasedFirst).toBe(true);
	expect(s.note).toContain("held by first");
	expect(readFileSync(join(dir, "slot.1"), "utf8")).toContain(" second");
	s.release();
	expect(readdirSync(dir)).toEqual([]);
});

test("a slot whose holder died is reclaimed at once", async () => {
	const dead = Bun.spawnSync(["true"]).pid;
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "slot.1"), `${dead} ${Date.now()} x crashed run`);
	const s = await acquireHeavySlot({ dir, label: "next", slots: 1 });
	expect(s.note).toBeUndefined();
	expect(readFileSync(join(dir, "slot.1"), "utf8")).toContain(" next");
	s.release();
});

test("taking a slot first clears every slot and wait file a dead process left, beyond the free first slot too", async () => {
	const dead = Bun.spawnSync(["true"]).pid;
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "slot.2"), `${dead} ${Date.now()} x crashed run`);
	writeFileSync(join(dir, "slot.3"), `${dead} ${Date.now()} x crashed run`);
	writeFileSync(join(dir, "slot.4"), `${process.pid} ${Date.now()} x live run`);
	writeFileSync(join(dir, ".gone.tmp"), `${dead} ${Date.now()} x waited and crashed`);
	writeFileSync(join(dir, ".live.tmp"), `${process.pid} ${Date.now()} x still waiting`);
	const s = await acquireHeavySlot({ dir, label: "next", slots: 3 });
	expect(readdirSync(dir).sort()).toEqual([".live.tmp", "slot.1", "slot.4"]);
	s.release();
});

test("a wait past its bound gives up, sets timedOut, and refuses to run unguarded", async () => {
	const held = await acquireHeavySlot({ dir, label: "long", slots: 1 });
	const late = acquireHeavySlot({ dir, label: "late", slots: 1, timeoutMs: 60_000 });
	await advance(60_000);
	const s = await late;
	expect(s.timedOut).toBe(true);
	expect(s.note).toContain("timed out");
	expect(s.note).not.toContain("ran anyway");
	s.release();
	expect(readFileSync(join(dir, "slot.1"), "utf8")).toContain(" long");
	held.release();
});

test("pidAlive treats zombie processes (Z stat) as dead while keeping live processes alive", () => {
	expect(pidAlive(process.pid, () => "Z")).toBe(false);
	expect(pidAlive(process.pid, () => "Z+")).toBe(false);
	expect(pidAlive(process.pid, () => "S+")).toBe(true);
	expect(pidAlive(process.pid, () => undefined)).toBe(true);
});

test("warming-slot memory hold defers a second slot under low memory until warmup ends, while preserving the 1-slot floor and family re-entrancy", async () => {
	let freePct = 10;
	const first = await acquireHeavySlot({ dir, label: "warming-first", slots: 2, memoryFreePct: () => freePct, warmupMs: 120_000 });
	expect(first.note).toBeUndefined();

	const familyWorker = await acquireHeavySlot({ dir, label: "child", slots: 2, pid: process.pid, family: [process.pid], memoryFreePct: () => freePct, warmupMs: 120_000 });
	expect(familyWorker.note).toBeUndefined();
	familyWorker.release();

	let resolved = false;
	const second = acquireHeavySlot({ dir, label: "second", slots: 2, pid: process.ppid, family: [process.ppid], memoryFreePct: () => freePct, warmupMs: 120_000 }).then(s => {
		resolved = true;
		return s;
	});
	await advance(10_000);
	expect(resolved).toBe(false);

	await advance(115_000);
	const s2 = await second;
	expect(resolved).toBe(true);
	expect(s2.timedOut).toBeUndefined();
	s2.release();
	first.release();
	expect(readdirSync(dir)).toEqual([]);
});

test("the workers of one run share its slot, and another run waits for the whole run", async () => {
	const run = await acquireHeavySlot({ dir, label: "run", slots: 1, pid: process.pid });
	const worker = await acquireHeavySlot({ dir, label: "worker", slots: 1, pid: process.pid, family: [process.pid] });
	expect(worker.note).toBeUndefined();
	worker.release();   // not the holder: the slot stays
	expect(readFileSync(join(dir, "slot.1"), "utf8")).toContain(" run");
	let sawHolder = "";
	const child = await acquireHeavySlot({ dir, label: "started by the holder", slots: 1, pid: process.ppid, family: [process.ppid, process.pid] });
	expect(child.note).toBeUndefined();
	const other = acquireHeavySlot({ dir, label: "other", slots: 1, pid: process.ppid, family: [process.ppid], onWait: h => { sawHolder = h; } });
	expect(sawHolder).toBe("run");
	run.release();
	(await other).release();
	expect(readdirSync(dir)).toEqual([]);
});

test("a live run holding its slot past the hold bound still shares it with its own workers", async () => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "slot.1"), `${process.pid} ${Date.now() - 30 * 60_000} x long run`);
	const worker = await acquireHeavySlot({ dir, label: "worker", slots: 1, pid: process.pid, family: [process.pid] });
	expect(worker.note).toBeUndefined();
	worker.release();
	expect(readFileSync(join(dir, "slot.1"), "utf8")).toContain(" long run");
});
