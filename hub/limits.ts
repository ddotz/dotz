// Dynamic limits (owner 2026-10-21: the number of sessions that may run at once follows the machine's resources). One agent
// (a lane, an orchestrator or a task worker) is a senpi process plus its claude child: ~1 GB, measured. The memory the owner's
// own apps and the OS need stays free: 15% of RAM or 2 GB, whichever is larger - the same reserve the conversation sessions keep
// (hub/convcapacity.ts), so one machine has one rule. The former 25%/8 GB left a 16 GB Mac mini 8 GB short of every second lane
// ("메모리 여유가 없어 대기 중" with 4.3 GB available, 2026-10-29). What is left is `spare` (running agents are
// already out of `availableGb`; agents still starting are taken off as `ramping`); a lane takes one spare agent and, with its task workers, up to
// TYPICAL_WORKERS more. lanes.max_active and lanes.max_workers, when set in config.json, are hard caps on top of this, never
// fixed numbers. launch() and a lane's spawn call `limitsNow()` each time, so the answer follows the load of that moment.
// Load rule (one place, lanes and conversation sessions): while the 1-minute load is above the core count every core is taken,
// so no further session starts (`overloaded`). The memory reading is async (no child process blocks the event loop): `sampleMachine`
// returns the newest sample at once and refreshes it in the background; the load itself is a syscall and is read at every call.
import { readFileSync } from "node:fs";
import { availableParallelism, freemem, loadavg, totalmem } from "node:os";

export const AGENT_GB = 1;
export const RESERVE_FRACTION = 0.15;
export const RESERVE_MIN_GB = 2;
// Workers one lane is planned for when lanes are counted (the former fixed default), and the ceilings with no config value.
export const TYPICAL_WORKERS = 2;
export const MAX_LANES = 16;
export const MAX_WORKERS = 8;
const GB = 2 ** 30;

export type Machine = { totalGb: number; availableGb: number; cpus: number; /** 1-minute load average; unset = not measured (a pinned test machine). */ load1?: number };
export type Running = { lanes: number; workers: number; ramping?: number };
export type Caps = { lanes?: number; workers?: number; priority?: boolean };
export type WaitReason = "memory" | "cpu" | "cap";
export type Limits = {
	/** Most lanes that may run at once right now (the running ones included); a launch waits while running >= lanes. */
	lanes: number;
	/** Task workers one lane started now may run at once (OmO queues the rest). */
	workers: number;
	/** Agents that still fit in the budget. */
	spare: number;
	reserveGb: number;
	/** Why no further lane is allowed; unset while one more fits. */
	reason?: WaitReason;
};

export const reserveGb = (totalGb: number): number => Math.max(RESERVE_MIN_GB, totalGb * RESERVE_FRACTION);

/** A load above the core count means every core is taken: nothing further may start (running work is never stopped by this). */
export const overloaded = (load1: number | undefined, cpus: number): boolean => (load1 ?? 0) > Math.max(1, cpus);

const whole = (n: number | undefined): number | undefined => (typeof n === "number" && Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined);

// Pure: the lanes and the per-lane workers this machine allows, given what already runs.
export function agentLimits(m: Machine, running: Running, caps: Caps = {}): Limits {
	const reserve = reserveGb(m.totalGb);
	const byMemory = Math.max(0, Math.floor((m.availableGb - (running.ramping ?? 0) * AGENT_GB - reserve) / AGENT_GB));
	const busy = overloaded(m.load1, m.cpus);
	const byCpu = busy ? 0 : Math.max(0, Math.floor(m.cpus) - running.lanes - running.workers);
	const spare = Math.min(byMemory, byCpu);
	const baseLaneCap = Math.min(whole(caps.lanes) ?? MAX_LANES, MAX_LANES);
	const laneCap = caps.priority ? Math.min(baseLaneCap + 1, MAX_LANES + 1) : baseLaneCap;
	const workerCap = Math.min(whole(caps.workers) ?? MAX_WORKERS, MAX_WORKERS);
	// A lane and its planned workers per spare agent group; one lane still starts when only its own agent fits.
	const fresh = spare >= 1 ? Math.max(1, Math.floor(spare / (1 + TYPICAL_WORKERS))) : 0;
	// With nothing running one lane is always allowed, so work cannot starve on a machine that is short of memory.
	const wanted = Math.max(running.lanes + fresh, running.lanes === 0 && running.workers === 0 ? 1 : 0);
	const lanes = Math.min(wanted, laneCap);
	const sharing = Math.max(1, running.lanes + Math.max(0, lanes - running.lanes));
	const workers = Math.max(1, Math.min(workerCap, Math.floor(Math.max(0, spare - Math.max(0, lanes - running.lanes)) / sharing)));
	const reason: WaitReason | undefined = running.lanes < lanes ? undefined : running.lanes >= laneCap ? "cap" : !busy && byMemory <= byCpu ? "memory" : "cpu";
	return { lanes, workers, spare, reserveGb: reserve, ...(reason ? { reason } : {}) };
}

// ---- reading the machine ---------------------------------------------------------------------------------------------

// macOS `vm_stat`: free + inactive + speculative pages are memory the system gives back on demand (os.freemem() counts only
// the free ones, 8.6 of 48 GB while 25 GB were reclaimable, measured 2026-10-21).
export function swapUsedBytes(text: string): number | undefined {
	const m = /\bused\s*=\s*([\d.]+)\s*([KMGTP])?/i.exec(text);
	if (!m) return undefined;
	const val = Number(m[1]);
	if (!Number.isFinite(val)) return undefined;
	const unit = (m[2] ?? "").toUpperCase();
	const mult = unit === "K" ? 1024 : unit === "M" ? 1024 ** 2 : unit === "G" ? 1024 ** 3 : unit === "T" ? 1024 ** 4 : unit === "P" ? 1024 ** 5 : 1;
	return Math.round(val * mult);
}

export function vmStatAvailableBytes(text: string, swapText?: string): number | undefined {
	const page = /page size of (\d+) bytes/.exec(text)?.[1];
	const pages = (name: string) => Number(new RegExp(`Pages ${name}:\\s+(\\d+)`).exec(text)?.[1]);
	const free = pages("free");
	const inactive = pages("inactive");
	const speculative = pages("speculative");
	if (!page || [free, inactive, speculative].some(n => !Number.isFinite(n))) return undefined;
	const pageBytes = Number(page);
	const compressor = pages("occupied by compressor");
	const compPages = Number.isFinite(compressor) ? compressor : 0;
	const swapBytes = swapText ? (swapUsedBytes(swapText) ?? 0) : 0;
	const reclaimableBytes = Math.max(0, (inactive + speculative - compPages) * pageBytes - swapBytes);
	return free * pageBytes + reclaimableBytes;
}

// macOS `memory_pressure`: "System-wide memory free percentage: 87%".
export function memoryPressureFreeFraction(text: string): number | undefined {
	const pct = /free percentage:\s*(\d+)%/.exec(text)?.[1];
	return pct === undefined ? undefined : Number(pct) / 100;
}

export type Run = (cmd: string[]) => Promise<string>;
const run: Run = async cmd => {
	try {
		const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", timeout: 3000 });
		const out = await new Response(p.stdout).text();
		return (await p.exited) === 0 ? out : "";
	} catch {
		return "";
	}
};

async function availableBytes(total: number, exec: Run): Promise<number> {
	if (process.platform === "darwin") {
		const [vm, pressure, swap] = await Promise.all([exec(["vm_stat"]), exec(["memory_pressure"]), exec(["sysctl", "vm.swapusage"])]);
		const reclaimable = vmStatAvailableBytes(vm, swap);
		const fraction = memoryPressureFreeFraction(pressure);
		const swapBytes = swapUsedBytes(swap) ?? 0;
		const readings = [reclaimable, fraction === undefined ? undefined : Math.max(0, fraction * total - swapBytes)].filter((n): n is number => n !== undefined);
		if (readings.length) return Math.min(...readings);
	} else if (process.platform === "linux") {
		try {
			const kb = Number(/MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1]);
			if (Number.isFinite(kb)) return kb * 1024;
		} catch {}
	}
	return freemem();
}

export async function readMachine(exec: Run = run): Promise<Machine> {
	const total = totalmem();
	return { totalGb: total / GB, availableGb: Math.min(total, await availableBytes(total, exec)) / GB, cpus: availableParallelism() };
}

// Tests pin the machine (test-setup.ts) so a lane launch never depends on the memory of the box running them.
let probe: (() => Machine) | undefined;
let sampled: { at: number; machine: Machine } | undefined;
let inflight: Promise<Machine> | undefined;
export function setMachineProbe(fn: (() => Machine) | undefined): void {
	probe = fn;
	sampled = undefined;
}

// A launch decision uses the newest sample: at most REFRESH_MS old, plus the 3 s a stuck vm_stat may take before it is cut off. The
// 1-minute load average moves slowly, and the load is read live anyway.
export const REFRESH_MS = 30_000;

/** Reads memory in the background (one read at a time) and keeps it as the newest sample. */
export function refreshMachine(exec: Run = run): Promise<Machine> {
	if (probe) return Promise.resolve(probe());
	inflight ??= readMachine(exec)
		.then(machine => ((sampled = { at: Date.now(), machine }), machine))
		.finally(() => (inflight = undefined));
	return inflight;
}

/** Refreshes now and then every REFRESH_MS; the gateway starts it once, so a first launch has a reading within milliseconds. */
export function startMachineSampler(): ReturnType<typeof setInterval> {
	void refreshMachine();
	const timer = setInterval(() => void refreshMachine(), REFRESH_MS);
	timer.unref?.();
	return timer;
}

/** The newest sample, never waiting for a child process. Before the first one lands it is os.freemem() (free pages only: low, so cautious). */
export function sampleMachine(): Machine {
	if (probe) return probe();
	if (!sampled || Date.now() - sampled.at >= REFRESH_MS) void refreshMachine();
	const total = totalmem();
	const machine = sampled?.machine ?? { totalGb: total / GB, availableGb: freemem() / GB, cpus: availableParallelism() };
	return { ...machine, load1: loadavg()[0] ?? 0 };
}

/** The limits for this machine right now; `running` is what the gateway already runs. */
export const limitsNow = (running: Running, caps: Caps = {}): Limits => agentLimits(sampleMachine(), running, caps);

export function waitText(reason: WaitReason, caps: Caps = {}): string {
	if (reason === "memory") return "메모리 여유가 없어 대기 중";
	if (reason === "cpu") return "CPU 여유가 없어 대기 중";
	return `동시 세션 한도(${caps.lanes ?? MAX_LANES}개)에 도달해 대기 중`;
}
