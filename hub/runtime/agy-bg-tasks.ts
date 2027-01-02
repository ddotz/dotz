import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { sampleProcessTreeCpu } from "./agy-final-guard.ts";

export const AGY_BG_TASK_STALL_MS = 5 * 60_000;
export const BG_TASK_SLEEP_GAP_MS = 3 * 60_000;
const CPU_SAMPLE_MIN_MS = 10_000;
const CPU_GROWTH_S = 2;
const MAX_DECLARED_TIMEOUT_MS = 3_600_000;
const SAFE_TASK_SEG_RE = /^[A-Za-z0-9_.-]+$/;

export type BgTaskKind = "command" | "workflow" | "schedule";
export type BgTaskMeta = { command?: string; timeoutMs?: number; kind?: BgTaskKind; description?: string; worker?: true };
export type StalledBgTask = { id: string; silentMs: number; command?: string };
const isGuardedBgTask = (info: BgTaskMeta | undefined): boolean => info?.kind !== "workflow" && info?.kind !== "schedule";

type TrackedBgTask = {
	id: string;
	lastActivityAt: number;
	lastSize: number;
	lastMtime: number;
	deadlineAt?: number;
	lastCpu?: number;
	cpuSampledAt?: number;
	command?: string;
};

const envMs = (key: string, fallback: number): number => {
	const n = Number(process.env[key]);
	return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function bgTaskLogFile(transcriptFile: string | undefined, taskId: string): string | undefined {
	if (!transcriptFile || !taskId) return undefined;
	const parts = taskId.split("/");
	if (parts.length > 2 || parts.some(p => !SAFE_TASK_SEG_RE.test(p) || p === "." || p === "..")) return undefined;
	const shortId = parts.at(-1)!;
	const sysDir = dirname(dirname(transcriptFile));
	return join(sysDir, "tasks", `${shortId}.log`);
}

function statLog(file: string | undefined): { size: number; mtimeMs: number } | undefined {
	if (!file) return undefined;
	try {
		const st = statSync(file);
		return { size: st.size, mtimeMs: st.mtimeMs };
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
}

export type BgTaskGuardDeps = {
	transcriptFile: () => string | undefined;
	pid: () => number | undefined;
	now?: () => number;
	stallMs?: () => number;
	sleepGapMs?: number;
	sampleCpu?: (pid: number) => Promise<number | undefined>;
	onStalled: (tasks: StalledBgTask[]) => void;
};

export function createBgTaskGuard(deps: BgTaskGuardDeps) {
	const tracked = new Map<string, TrackedBgTask>();
	let checking = false;
	let lastTickAt: number | undefined;
	const configuredStallMs = envMs("DOTZ_AGY_BG_TASK_STALL_MS", AGY_BG_TASK_STALL_MS);
	const stallMs = () => deps.stallMs?.() ?? configuredStallMs;
	const sleepGapMs = deps.sleepGapMs ?? BG_TASK_SLEEP_GAP_MS;
	const now = () => deps.now?.() ?? Date.now();
	const sampleCpu = deps.sampleCpu ?? sampleProcessTreeCpu;

	function sync(activeIds: Iterable<string>, meta: ReadonlyMap<string, BgTaskMeta>): void {
		const active = new Set<string>();
		for (const id of activeIds) if (isGuardedBgTask(meta.get(id))) active.add(id);
		for (const id of [...tracked.keys()]) if (!active.has(id)) tracked.delete(id);
		if (tracked.size === 0 && active.size === 0) {
			lastTickAt = undefined;
			return;
		}
		const t = now();
		if (lastTickAt === undefined) lastTickAt = t;
		const tx = deps.transcriptFile();
		for (const id of active) {
			const existing = tracked.get(id);
			const info = meta.get(id);
			if (existing) {
				if (!existing.command && info?.command) existing.command = info.command;
				continue;
			}
			const st = statLog(bgTaskLogFile(tx, id));
			const timeoutMs = info?.timeoutMs && info.timeoutMs > 0 ? Math.min(info.timeoutMs, MAX_DECLARED_TIMEOUT_MS) : undefined;
			tracked.set(id, {
				id,
				lastActivityAt: t,
				lastSize: st?.size ?? 0,
				lastMtime: st?.mtimeMs ?? 0,
				...(timeoutMs ? { deadlineAt: t + timeoutMs } : {}),
				...(info?.command ? { command: info.command } : {}),
			});
		}
	}

	async function check(): Promise<StalledBgTask[]> {
		if (checking || tracked.size === 0) return [];
		checking = true;
		try {
			const t = now();
			if (lastTickAt !== undefined) {
				const gap = t - lastTickAt;
				if (gap > sleepGapMs) {
					for (const entry of tracked.values()) {
						entry.lastActivityAt = Math.min(t, entry.lastActivityAt + gap);
						if (entry.deadlineAt !== undefined) entry.deadlineAt += gap;
						if (entry.cpuSampledAt !== undefined) entry.cpuSampledAt = Math.min(t, entry.cpuSampledAt + gap);
					}
				}
			}
			lastTickAt = t;
			const threshold = stallMs();
			const tx = deps.transcriptFile();
			const pid = deps.pid();
			const useCpu = threshold >= CPU_SAMPLE_MIN_MS && pid !== undefined;
			let cpuSampled = false;
			let cpuNow: number | undefined;
			const readCpu = async (): Promise<number | undefined> => {
				if (!cpuSampled && pid !== undefined) {
					cpuSampled = true;
					cpuNow = await sampleCpu(pid);
				}
				return cpuNow;
			};

			const stalled: StalledBgTask[] = [];
			for (const entry of [...tracked.values()]) {
				const st = statLog(bgTaskLogFile(tx, entry.id));
				if (st && (st.size > entry.lastSize || st.mtimeMs > entry.lastMtime)) {
					entry.lastSize = st.size;
					entry.lastMtime = st.mtimeMs;
					entry.lastActivityAt = t;
					entry.lastCpu = undefined;
					entry.cpuSampledAt = undefined;
					continue;
				}
				const silentSince = entry.deadlineAt !== undefined ? Math.max(entry.lastActivityAt, entry.deadlineAt) : entry.lastActivityAt;
				const silentMs = t - silentSince;
				if (silentMs < 0) continue;
				if (silentMs < threshold) {
					if (useCpu && entry.lastCpu === undefined && silentMs >= Math.floor(threshold / 2)) {
						const cpu = await readCpu();
						if (cpu !== undefined) {
							entry.lastCpu = cpu;
							entry.cpuSampledAt = t;
						}
					}
					continue;
				}
				if (useCpu) {
					if (entry.lastCpu !== undefined && entry.cpuSampledAt !== undefined && t - entry.cpuSampledAt < CPU_SAMPLE_MIN_MS) continue;
					const cpu = await readCpu();
					if (cpu !== undefined) {
						if (entry.lastCpu === undefined || entry.cpuSampledAt === undefined) {
							entry.lastCpu = cpu;
							entry.cpuSampledAt = t;
							continue;
						}
						if (cpu - entry.lastCpu >= CPU_GROWTH_S) {
							entry.lastCpu = cpu;
							entry.cpuSampledAt = t;
							entry.lastActivityAt = t;
							continue;
						}
					}
				}
				tracked.delete(entry.id);
				stalled.push({ id: entry.id, silentMs, ...(entry.command ? { command: entry.command } : {}) });
			}
			if (stalled.length) deps.onStalled(stalled);
			return stalled;
		} finally {
			checking = false;
		}
	}

	return {
		sync,
		check,
		clear: (): void => {
			tracked.clear();
			lastTickAt = undefined;
		},
	};
}
