// How many conversation sessions (hub/convsessions.ts) may run at once on this computer, from what it has free right now instead of a
// fixed number (owner 2026-10-28: "동시 세션은 컴퓨터 리소스에 따라서 동적으로 조절해"). A sampler reads available memory, the load and
// the memory the live sessions really use every 30 s; the registry asks `max()` each time a session is about to start. The pure part
// (capacityFrom) is what the tests pin. `conversations.max_live` in config still fixes the number when the owner sets it.
import { cpus, freemem, loadavg, platform, totalmem } from "node:os";
import { readFileSync } from "node:fs";
import { processTable, treeRss } from "./agent-tree.ts";
import { overloaded, reserveGb, sampleMachine } from "./limits.ts";
export { treeRss } from "./agent-tree.ts";

export type Sample = { availBytes: number; totalBytes: number; cpus: number; load1: number; live: number; perSessionBytes: number };
export type Capacity = { max: number; reason: string };

const GIB = 1024 ** 3;
// One OmO session on the Mac mini measured 2026-10-28: the senpi process 250-400 MB plus its model child 260-290 MB.
export const DEFAULT_SESSION_BYTES = 650 * 1024 ** 2;
const MIN_SESSION_BYTES = 300 * 1024 ** 2;
export const MAX_LIVE_CEILING = 12;

const mb = (b: number) => `${Math.round(b / 1024 ** 2)}MB`;

/** The live-session cap for one sample: what fits in available memory above a reserve, bounded by the CPUs and the current load. Never below 1. */
export function capacityFrom(s: Sample): Capacity {
	const per = Math.max(MIN_SESSION_BYTES, s.perSessionBytes || DEFAULT_SESSION_BYTES);
	// The rest of the computer (the owner's apps, main, lanes, workers) keeps the one reserve lanes keep too (hub/limits.ts reserveGb).
	const reserve = reserveGb(s.totalBytes / GIB) * GIB;
	const extra = Math.floor(Math.max(0, s.availBytes - reserve) / per);
	const byMem = s.live + extra;
	const cores = Math.max(1, s.cpus);
	// A busy computer starts no more than it already runs: a load above the core count means every core is taken.
	const byCpu = overloaded(s.load1, cores) ? Math.max(1, s.live) : Math.max(1, Math.floor(cores * 0.75));
	const max = Math.min(MAX_LIVE_CEILING, Math.max(1, Math.min(byMem, byCpu)));
	const reason = `메모리 여유 ${mb(s.availBytes)} (예비 ${mb(reserve)}, 세션당 ${mb(per)}) → ${byMem}개, CPU ${cores}코어 · 부하 ${s.load1.toFixed(1)} → ${byCpu}개`;
	return { max, reason };
}

/** Memory the system can hand out now: free plus reclaimable pages (macOS vm_stat, Linux MemAvailable); os.freemem() elsewhere. */
export function availableBytes(vmStat?: string, meminfo?: string): number {
	if (vmStat !== undefined) {
		const page = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1] ?? 4096);
		const pages = (name: string) => Number(new RegExp(`Pages ${name}:\\s+(\\d+)`).exec(vmStat)?.[1] ?? 0);
		return (pages("free") + pages("inactive") + pages("speculative") + pages("purgeable")) * page;
	}
	if (meminfo !== undefined) {
		const kb = Number(/MemAvailable:\s+(\d+) kB/.exec(meminfo)?.[1] ?? NaN);
		if (Number.isFinite(kb)) return kb * 1024;
	}
	return freemem();
}

const WAKE_GAP_MS = 90_000;
const DOWN_CONFIRM = 3;
const SMOOTH_ALPHA = 0.35;

/**
 * The cap moves only when two samples in a row point the same way, and then by the smaller of the two steps, so a one-off reading (a
 * session still ramping up, a passing load spike) does not flip it: the Mac mini logged a new cap every 30 s between 2 and 7 (2026-10-29).
 */
export function settleMax(current: number | undefined, pending: number | undefined, next: number): { max: number; pending?: number } {
	if (current === undefined || next === current) return { max: next };
	if (pending !== undefined && Math.sign(pending - current) === Math.sign(next - current))
		return { max: Math.abs(pending - current) < Math.abs(next - current) ? pending : next };
	return { max: current, pending: next };
}

export type CapacityHooks = {
	read?: () => Promise<Sample>;
	now?: () => number;
};

/** Keeps the latest sample; `livePids` are the conversation sessions running now. */
export function createCapacity(livePids: () => number[], log: (line: string) => void, hooks: CapacityHooks = {}) {
	const now = hooks.now ?? Date.now;
	let last: Capacity | undefined;
	let lastMax = 0;
	let lastSampleAt = 0;
	let pending: number | undefined;
	let downStreak = 0;
	let smoothedPer: number | undefined;
	let smoothedAvail: number | undefined;
	let smoothedLoad: number | undefined;
	async function readRaw(): Promise<Sample> {
		if (hooks.read) return hooks.read();
		const os = platform();
		let meminfo: string | undefined;
		if (os === "linux") {
			try {
				meminfo = readFileSync("/proc/meminfo", "utf8");
			} catch (e) {
				if (!(e instanceof Error)) throw e;
			}
		}
		const avail = os === "darwin" ? sampleMachine().availableGb * GIB : availableBytes(undefined, meminfo);
		const pids = livePids();
		const sizes = pids.length ? treeRss(await processTable(), pids).filter(n => n > 0) : [];
		const measured = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : DEFAULT_SESSION_BYTES;
		return { availBytes: avail, totalBytes: totalmem(), cpus: cpus().length, load1: loadavg()[0] ?? 0, live: pids.length, perSessionBytes: measured };
	}
	async function sample(): Promise<Capacity> {
		const t = now();
		const wakeJump = lastSampleAt > 0 && t - lastSampleAt > WAKE_GAP_MS;
		lastSampleAt = t;
		const measured = await readRaw();
		if (wakeJump && last) {
			pending = undefined;
			downStreak = 0;
			return last;
		}
		smoothedPer = measured.live > 0 ? (smoothedPer ? smoothedPer * 0.7 + measured.perSessionBytes * 0.3 : measured.perSessionBytes) : DEFAULT_SESSION_BYTES;
		smoothedAvail = smoothedAvail === undefined ? measured.availBytes : smoothedAvail * (1 - SMOOTH_ALPHA) + measured.availBytes * SMOOTH_ALPHA;
		smoothedLoad = smoothedLoad === undefined ? measured.load1 : smoothedLoad * (1 - SMOOTH_ALPHA) + measured.load1 * SMOOTH_ALPHA;
		const raw = capacityFrom({ availBytes: smoothedAvail, totalBytes: measured.totalBytes, cpus: measured.cpus, load1: smoothedLoad, live: measured.live, perSessionBytes: smoothedPer });
		let nextMax = raw.max;
		if (last && raw.max < last.max) {
			downStreak++;
			if (downStreak < DOWN_CONFIRM) nextMax = last.max;
		} else {
			downStreak = 0;
		}
		const s = settleMax(last?.max, pending, nextMax);
		pending = s.pending;
		if (last && s.max < last.max) downStreak = 0;
		last = { max: s.max, reason: raw.reason };
		if (last.max !== lastMax) log(`conversation sessions: up to ${last.max} at once now (${last.reason})`);
		lastMax = last.max;
		return last;
	}
	return {
		sample,
		/** The cap from the latest sample; before the first one, a cautious 2. */
		max: (): number => last?.max ?? 2,
		view: (): Capacity => last ?? { max: 2, reason: "아직 측정 전" },
	};
}
