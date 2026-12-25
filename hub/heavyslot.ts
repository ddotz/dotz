// Machine-wide slot for heavy verification commands (tests, builds): sessions on one machine take turns instead of
// fighting for CPU and memory. A slot is a file linked into place atomically with its holder's pid, so it is never seen
// half-written. A slot whose holder died (or that outlived any run) is reclaimed. Waiting wakes on the directory's change
// events (a release in this process wakes its waiters directly: the OS watch can start too late to see it); a slow
// recheck only covers holders that die without releasing and a watch that missed a release. Only node builtins: hub/receipts.ts imports it.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";

const RECHECK_MS = 2000;
const localWaiters = new Map<string, Set<() => void>>();
const addWaiter = (dir: string, fn: () => void) => {
	let set = localWaiters.get(dir);
	if (!set) {
		set = new Set();
		localWaiters.set(dir, set);
	}
	set.add(fn);
};
const removeWaiter = (dir: string, fn: () => void) => {
	const set = localWaiters.get(dir);
	if (!set) return;
	set.delete(fn);
	if (set.size === 0) localWaiters.delete(dir);
};
const wakeWaiters = (dir: string) => {
	const set = localWaiters.get(dir);
	if (!set) return;
	for (const wake of [...set]) wake();
};
const WAIT_MS = 20 * 60_000;
// Longer than the 15 min run limit in hub/receipts.ts: a slot this old belongs to no live run, even if its pid was reused.
export const MAX_HOLD_MS = 20 * 60_000;
const WARMUP_MS = 120_000;
const MIN_FREE_MEM_PCT = 20;

export type HeavySlot = { release: () => void; waitedMs: number; note?: string; aborted?: boolean; timedOut?: boolean };
type SlotOptions = {
	dir: string;
	label: string;
	slots?: number;
	timeoutMs?: number;
	maxHoldMs?: number;
	warmupMs?: number;
	minFreeMemPct?: number;
	memoryFreePct?: () => number | undefined;
	onWait?: (heldBy: string) => void;
	pid?: number;
	family?: number[];
	signal?: AbortSignal;
};

export const heavySlots = (): number => Math.max(1, Math.floor(Number(process.env.DOTZ_HEAVY_SLOTS) || cpus().length / 4));

const STAT_TTL_MS = 1000;
const MEM_TTL_MS = 2000;
const statCache = new Map<number, { at: number; stat: string | undefined }>();
let memCache: { at: number; pct: number | undefined } | undefined;

function readProcessStat(pid: number): string | undefined {
	if (process.platform === "win32") return undefined;
	const now = Date.now();
	const hit = statCache.get(pid);
	if (hit && now - hit.at < STAT_TTL_MS) return hit.stat;
	let stat: string | undefined;
	try {
		stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch (e) {
		if (!(e instanceof Error)) throw e;
		stat = undefined;
	}
	if (statCache.size >= 64) statCache.delete(statCache.keys().next().value!);
	statCache.set(pid, { at: now, stat });
	return stat;
}

export function pidAlive(pid: number, readStat: (p: number) => string | undefined = readProcessStat): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	if (readStat === readProcessStat && pid === process.pid) return true;
	const stat = readStat(pid);
	if (stat && /^Z/i.test(stat)) return false;
	return true;
}

function systemFreeMemoryPct(): number | undefined {
	const now = Date.now();
	if (memCache && now - memCache.at < MEM_TTL_MS) return memCache.pct;
	let pct: number | undefined;
	try {
		if (process.platform === "darwin") {
			const sysctlBin = existsSync("/usr/sbin/sysctl") ? "/usr/sbin/sysctl" : "sysctl";
			const raw = execFileSync(sysctlBin, ["-n", "kern.memorystatus_level"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
			const n = Number(raw);
			pct = Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
		} else if (process.platform === "linux") {
			const text = readFileSync("/proc/meminfo", "utf8");
			const total = Number(/^MemTotal:\s+(\d+)/m.exec(text)?.[1]);
			const avail = Number(/^MemAvailable:\s+(\d+)/m.exec(text)?.[1]);
			pct = total > 0 && Number.isFinite(avail) ? (avail / total) * 100 : undefined;
		}
	} catch (e) {
		if (!(e instanceof Error)) throw e;
		pct = undefined;
	}
	memCache = { at: now, pct };
	return pct;
}

const read = (file: string): string | undefined => {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
};

// Who holds the first slot, when it took it and what it runs, for the progress line of a waiter (and for a gate that counts its limit from the hold).
export const holderInfo = (dir: string): { pid: number; at: number; label: string } | undefined => {
	const [pid, at, , ...label] = (read(join(dir, "slot.1")) ?? "").split(" ");
	return at ? { pid: Number(pid), at: Number(at), label: label.join(" ") } : undefined;
};

// Holder line: "<pid> <takenAt ms> <uuid> <label>".
const stale = (holder: string, maxHoldMs: number): boolean => {
	const [pid, at] = holder.split(" ").map(Number);
	return !pidAlive(pid!) || !(Date.now() - at! < maxHoldMs);
};

const link = (from: string, to: string): boolean => {
	try {
		linkSync(from, to);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw e;
	}
};

// Two waiters may judge the same slot stale; the reap lock makes the second re-read it, so it never removes a slot a
// third process took in between.
function reap(dir: string, slot: string, holder: string, me: string): void {
	const lock = join(dir, "reap.lock");
	if (!link(me, lock)) {
		const other = read(lock);
		if (other === undefined || pidAlive(Number(other.split(" ")[0]))) return;
		try {
			unlinkSync(lock);
		} catch {}
		if (!link(me, lock)) return;
	}
	try {
		if (read(slot) === holder) unlinkSync(slot);
	} finally {
		unlinkSync(lock);
	}
}

export async function acquireHeavySlot(o: SlotOptions): Promise<HeavySlot> {
	const slots = o.slots ?? heavySlots();
	const maxHoldMs = o.maxHoldMs ?? MAX_HOLD_MS;
	const warmupMs = o.warmupMs ?? WARMUP_MS;
	const minFreeMemPct = o.minFreeMemPct ?? MIN_FREE_MEM_PCT;
	const freeMem = o.memoryFreePct ?? systemFreeMemoryPct;
	mkdirSync(o.dir, { recursive: true });
	const owner = `${o.pid ?? process.pid} ${Date.now()} ${randomUUID()} ${o.label.replace(/\s+/g, " ").slice(0, 120)}`;
	const tmp = join(o.dir, `.${randomUUID()}.tmp`);
	writeFileSync(tmp, owner);
	for (const name of readdirSync(o.dir)) {
		const file = join(o.dir, name);
		const line = name.startsWith("slot.") || (name.endsWith(".tmp") && file !== tmp) ? read(file) : undefined;
		if (line === undefined) continue;
		const pid = Number(line.split(" ")[0]);
		if (!Number.isInteger(pid) || pid <= 0 || pidAlive(pid)) continue;
		if (name.startsWith("slot.")) reap(o.dir, file, line, tmp);
		else rmSync(file, { force: true });
	}
	let heldBy = "";
	const attempt = (): string | undefined => {
		let activeLive = 0;
		let warming = false;
		const free: string[] = [];
		const now = Date.now();
		for (let n = 1; n <= slots; n++) {
			const slot = join(o.dir, `slot.${n}`);
			let holder = read(slot);
			if (holder !== undefined && o.family?.some(pid => holder!.startsWith(`${pid} `))) return slot;
			if (holder !== undefined && stale(holder, maxHoldMs)) {
				reap(o.dir, slot, holder, tmp);
				holder = read(slot);
			}
			if (holder === undefined) {
				free.push(slot);
				continue;
			}
			activeLive++;
			const at = Number(holder.split(" ")[1]);
			if (warmupMs > 0 && Number.isFinite(at) && now - at < warmupMs) warming = true;
			heldBy ||= holder.split(" ").slice(3).join(" ");
		}
		if (free.length === 0) return undefined;
		if (activeLive > 0 && warming) {
			const pct = freeMem();
			if (pct !== undefined && pct < minFreeMemPct) {
				heldBy ||= `warming slot (mem ${Math.round(pct)}%)`;
				return undefined;
			}
		}
		for (const slot of free) {
			if (link(tmp, slot)) return slot;
			const holder = read(slot);
			if (holder !== undefined && o.family?.some(pid => holder.startsWith(`${pid} `))) return slot;
			if (holder !== undefined && stale(holder, maxHoldMs)) {
				reap(o.dir, slot, holder, tmp);
				if (link(tmp, slot)) return slot;
			} else if (holder) heldBy ||= holder.split(" ").slice(3).join(" ");
		}
		return undefined;
	};
	const started = Date.now();
	let slot: string | undefined;
	let aborted = false;
	try {
		slot = attempt();
		if (!slot && o.signal?.aborted) aborted = true;
		else if (!slot) {
			o.onWait?.(heldBy);
			const { promise, resolve } = Promise.withResolvers<string | undefined>();
			let done = false;
			const finish = (s: string | undefined) => {
				if (done) return;
				done = true;
				resolve(s);
			};
			const check = () => {
				if (done) return;
				const s = attempt();
				if (s) finish(s);
			};
			const watcher = watch(o.dir, check);
			addWaiter(o.dir, check);
			const tick = setInterval(check, RECHECK_MS);
			const limit = setTimeout(() => finish(undefined), o.timeoutMs ?? WAIT_MS);
			const onAbort = () => {
				aborted = true;
				finish(undefined);
			};
			o.signal?.addEventListener("abort", onAbort, { once: true });
			check(); // a release between the first attempt and the watch registration fires no event
			slot = await promise;
			o.signal?.removeEventListener("abort", onAbort);
			watcher.close();
			removeWaiter(o.dir, check);
			clearInterval(tick);
			clearTimeout(limit);
		}
	} finally {
		unlinkSync(tmp);
	}
	const waitedMs = Date.now() - started;
	const timedOut = !aborted && !slot;
	const who = heldBy ? ` (held by ${heldBy.slice(0, 80)})` : "";
	const note = aborted ? undefined : !heldBy && slot ? undefined : slot ? `waited ${(waitedMs / 1000).toFixed(1)}s for heavy slot${who}` : `heavy slot wait timed out after ${Math.round(waitedMs / 1000)}s${who}; refused to run unguarded`;
	const held = slot;
	return {
		waitedMs,
		note,
		...(aborted ? { aborted } : {}),
		...(timedOut ? { timedOut } : {}),
		release: () => {
			if (!held || read(held) !== owner) return;
			unlinkSync(held);
			wakeWaiters(o.dir);
		},
	};
}
