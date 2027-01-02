import { statSync } from "node:fs";
import { descendantsOf } from "../agent-tree.ts";
import { log } from "../config.ts";
import { cpuSeconds } from "../kept-procs.ts";
import { readTailLines, readTailText } from "./agy-subagent-tail.ts";

export const AGY_FINAL_SILENT_MS = 15_000;
export const AGY_FINAL_CANCEL_GRACE_MS = 4_000;
const CPU_GROWTH_S = 2;
const CPU_SAMPLE_MIN_MS = 6_000;
const MAX_PROBE_RETRIES = 2;
const FINAL_TAIL_BYTES = 65_536;
const FINAL_LARGE_TAIL_BYTES = 524_288;
const WAKE_MESSAGE_RE = /\[Message\][^\n]*\bsender=([^\s\n]+)/;

const envMs = (key: string, fallback: number): number => {
	const n = Number(process.env[key]);
	return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function transcriptStamp(file: string): { size: number; mtimeMs: number } | undefined {
	try {
		const st = statSync(file);
		return { size: st.size, mtimeMs: st.mtimeMs };
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
}

export function transcriptSize(file: string): number {
	return transcriptStamp(file)?.size ?? 0;
}

function isFinalPlannerStep(step: Record<string, unknown>): string | undefined {
	if (step.type !== "PLANNER_RESPONSE") return undefined;
	if (String(step.status ?? "").toUpperCase() !== "DONE") return undefined;
	if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) return undefined;
	const content = typeof step.content === "string" ? step.content.trim() : "";
	return content || undefined;
}

export function transcriptFinalAnswer(file: string, afterBytes = 0): string | undefined {
	if (transcriptSize(file) <= afterBytes) return undefined;
	let tail = readTailText(file, FINAL_TAIL_BYTES);
	if (!tail || tail.size <= afterBytes) return undefined;
	if (tail.size > FINAL_TAIL_BYTES && !tail.text.trim()) {
		tail = readTailText(file, FINAL_LARGE_TAIL_BYTES);
		if (!tail || tail.size <= afterBytes) return undefined;
	}
	const lines = tail.text.trimEnd().split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const raw = lines[i]?.trim();
		if (!raw) continue;
		let step: Record<string, unknown>;
		try {
			step = JSON.parse(raw);
		} catch (e) {
			if (e instanceof SyntaxError) return undefined;
			throw e;
		}
		return isFinalPlannerStep(step);
	}
	return undefined;
}

export function transcriptCompletedBeforeWake(file: string, afterBytes = 0): { text: string; wakeEndBytes: number } | undefined {
	const tail = readTailLines(file, FINAL_LARGE_TAIL_BYTES, afterBytes);
	if (!tail || !tail.lines.length) return undefined;
	let completed: string | undefined;
	for (const entry of tail.lines) {
		const raw = entry.raw.trim();
		if (!raw) continue;
		let step: Record<string, unknown>;
		try {
			step = JSON.parse(raw);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		const finalText = isFinalPlannerStep(step);
		if (finalText) {
			completed = finalText;
			continue;
		}
		if (step.type === "SYSTEM_MESSAGE") {
			if (completed && WAKE_MESSAGE_RE.test(String(step.content ?? ""))) return { text: completed, wakeEndBytes: entry.endBytes };
			completed = undefined;
			continue;
		}
		if (step.type === "USER_INPUT" || step.type === "PLANNER_RESPONSE" || step.type === "GENERIC") completed = undefined;
	}
	return undefined;
}

export function transcriptCompletedBeforeSteer(file: string, afterBytes = 0): { text: string; steerEndBytes: number } | undefined {
	const tail = readTailLines(file, FINAL_LARGE_TAIL_BYTES, afterBytes);
	if (!tail || !tail.lines.length) return undefined;
	let completed: string | undefined;
	for (const entry of tail.lines) {
		const raw = entry.raw.trim();
		if (!raw) continue;
		let step: Record<string, unknown>;
		try {
			step = JSON.parse(raw);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		const finalText = isFinalPlannerStep(step);
		if (finalText) {
			completed = finalText;
			continue;
		}
		if (step.type === "USER_INPUT") {
			if (completed) return { text: completed, steerEndBytes: entry.endBytes };
			completed = undefined;
			continue;
		}
		if (step.type === "SYSTEM_MESSAGE" || step.type === "PLANNER_RESPONSE" || step.type === "GENERIC") completed = undefined;
	}
	return undefined;
}

export function transcriptSteerInput(file: string, afterBytes: number, needle: string): number | undefined {
	const key = needle.trim().slice(0, 120);
	if (!key) return undefined;
	const tail = readTailLines(file, FINAL_LARGE_TAIL_BYTES, afterBytes);
	if (!tail || !tail.lines.length) return undefined;
	for (const entry of tail.lines) {
		const raw = entry.raw.trim();
		if (!raw) continue;
		let step: Record<string, unknown>;
		try {
			step = JSON.parse(raw);
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
		if (step.type === "USER_INPUT" && String(step.content ?? "").includes(key)) return entry.endBytes;
	}
	return undefined;
}

const STOP_HOOK_CMD_RE = /(?:^|[\s/"'])(?:hooks\/(?:stop|gate)(?:\.[cm]?[jt]s)?|done[-_]gate(?:\.[cm]?[jt]s)?|stop[-_]hook(?:\.[cm]?[jt]s)?)(?:[\s"']|$)/i;

export type ProcArgRow = { pid: number; ppid: number; cpu?: number; args: string };

export function parseProcessArgs(text: string): ProcArgRow[] {
	const rows: ProcArgRow[] = [];
	for (const line of text.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(\d[\d:.]*)\s+(.*)$/.exec(line);
		if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), cpu: cpuSeconds(m[3]!), args: m[4]!.trim() });
	}
	return rows;
}

export function hasStopHookDescendant(rows: readonly ProcArgRow[], pid: number): boolean {
	return descendantsOf(rows, [pid]).some(r => STOP_HOOK_CMD_RE.test(r.args));
}

async function defaultSampleProcess(pid: number): Promise<{ cpu?: number; stopHook: boolean } | undefined> {
	try {
		const p = Bun.spawn(["ps", "-axo", "pid=,ppid=,time=,args="], { stdout: "pipe", stderr: "ignore", timeout: 5_000, killSignal: "SIGKILL" });
		const text = await new Response(p.stdout).text();
		await p.exited;
		const rows = parseProcessArgs(text);
		const self = rows.find(r => r.pid === pid);
		if (!self) return undefined;
		const kids = descendantsOf(rows, [pid]);
		const cpu = (self.cpu ?? 0) + kids.reduce((sum, r) => sum + (r.cpu ?? 0), 0);
		return { cpu, stopHook: kids.some(r => STOP_HOOK_CMD_RE.test(r.args)) };
	} catch (e) {
		log(`agy final guard process sample failed: ${e}`);
		return undefined;
	}
}

export async function sampleProcessTreeCpu(pid: number): Promise<number | undefined> {
	return (await defaultSampleProcess(pid))?.cpu;
}

export type FinalGuardDeps = {
	transcriptFile: () => string | undefined;
	pid: () => number | undefined;
	canCheck: () => boolean;
	syncSubagents: () => void;
	onCancel: () => void;
	onForceEnd: (finalText: string) => void;
	sampleCpu?: (pid: number) => Promise<number | undefined>;
	isStopHookRunning?: (pid: number) => Promise<boolean>;
	silentMs?: () => number;
	cancelGraceMs?: () => number;
};

export function createFinalGuard(deps: FinalGuardDeps) {
	let turnStartBytes = 0;
	let timer: Timer | undefined;
	let graceTimer: Timer | undefined;
	let recovering = false;
	let lastCpu: number | undefined;
	let probeRetries = 0;
	let lastAnswer: string | undefined;
	let probing = false;
	let seq = 0;

	const configuredSilentMs = envMs("DOTZ_AGY_FINAL_IDLE_MS", AGY_FINAL_SILENT_MS);
	const configuredCancelGraceMs = envMs("DOTZ_AGY_FINAL_CANCEL_MS", AGY_FINAL_CANCEL_GRACE_MS);
	const silentMs = () => deps.silentMs?.() ?? configuredSilentMs;
	const cancelGraceMs = () => deps.cancelGraceMs?.() ?? configuredCancelGraceMs;

	const clearCheck = (): void => {
		seq++;
		clearTimeout(timer);
		timer = undefined;
		lastCpu = undefined;
		probeRetries = 0;
	};

	const disarm = (): void => {
		clearCheck();
		clearTimeout(graceTimer);
		graceTimer = undefined;
		recovering = false;
		lastAnswer = undefined;
	};

	const arm = (delayMs: number): void => {
		clearTimeout(timer);
		timer = setTimeout(() => void check(), Math.max(1, delayMs));
		timer.unref?.();
	};

	const probeProcess = async (pid: number): Promise<{ cpu?: number; stopHook: boolean } | undefined> => {
		if (deps.sampleCpu) {
			const cpu = await deps.sampleCpu(pid);
			return cpu === undefined ? undefined : { cpu, stopHook: false };
		}
		return defaultSampleProcess(pid);
	};

	async function check(): Promise<void> {
		timer = undefined;
		if (recovering || probing || !deps.canCheck()) return;
		deps.syncSubagents();
		if (!deps.canCheck()) return;
		const file = deps.transcriptFile();
		const finalText = file ? transcriptFinalAnswer(file, turnStartBytes) : undefined;
		if (!finalText) return;
		const ms = silentMs();
		const pid = deps.pid();
		const mySeq = ++seq;
		if (deps.isStopHookRunning && pid !== undefined) {
			probing = true;
			let running = false;
			try {
				running = await deps.isStopHookRunning(pid);
			} finally {
				probing = false;
			}
			if (seq !== mySeq || recovering || !deps.canCheck()) return;
			if (running) {
				lastCpu = undefined;
				arm(Math.max(1, Math.floor(ms / 2)));
				return;
			}
		}
		if (ms >= CPU_SAMPLE_MIN_MS && pid !== undefined) {
			if (lastCpu === undefined) {
				probing = true;
				let sample: { cpu?: number; stopHook: boolean } | undefined;
				try {
					sample = await probeProcess(pid);
				} finally {
					probing = false;
				}
				if (seq !== mySeq || recovering || !deps.canCheck()) return;
				if (sample?.stopHook) {
					lastCpu = undefined;
					probeRetries = 0;
					arm(Math.floor(ms / 2));
					return;
				}
				if (sample?.cpu === undefined) {
					if (probeRetries < MAX_PROBE_RETRIES) {
						probeRetries++;
						arm(Math.max(1, Math.floor(ms / 2)));
						return;
					}
					lastCpu = -1;
					arm(ms - Math.floor(ms / 2));
					return;
				}
				probeRetries = 0;
				lastCpu = sample.cpu;
				arm(ms - Math.floor(ms / 2));
				return;
			}
			if (lastCpu >= 0) {
				probing = true;
				let sample: { cpu?: number; stopHook: boolean } | undefined;
				try {
					sample = await probeProcess(pid);
				} finally {
					probing = false;
				}
				if (seq !== mySeq || recovering || !deps.canCheck()) return;
				if (sample?.stopHook) {
					lastCpu = undefined;
					probeRetries = 0;
					arm(Math.floor(ms / 2));
					return;
				}
				if (sample?.cpu === undefined) {
					if (probeRetries < MAX_PROBE_RETRIES) {
						probeRetries++;
						arm(Math.max(1, Math.floor(ms / 2)));
						return;
					}
				} else {
					probeRetries = 0;
					if (sample.cpu - lastCpu >= CPU_GROWTH_S) {
						lastCpu = sample.cpu;
						arm(Math.floor(ms / 2));
						return;
					}
				}
			}
		}
		recovering = true;
		lastAnswer = finalText;
		deps.onCancel();
		clearTimeout(graceTimer);
		graceTimer = setTimeout(() => {
			if (!recovering) return;
			const answer = lastAnswer ?? "";
			disarm();
			deps.onForceEnd(answer);
		}, cancelGraceMs());
		graceTimer.unref?.();
	}

	return {
		beginTurn(): void {
			disarm();
			const file = deps.transcriptFile();
			turnStartBytes = file ? transcriptSize(file) : 0;
		},
		advanceTo(bytes: number): void {
			clearCheck();
			turnStartBytes = bytes;
		},
		noteActivity(isFinalChunk: boolean): void {
			if (recovering) return;
			clearCheck();
			if (!isFinalChunk || !deps.canCheck()) return;
			const ms = silentMs();
			arm(ms >= CPU_SAMPLE_MIN_MS && deps.pid() !== undefined ? Math.floor(ms / 2) : ms);
		},
		isRecovering: (): boolean => recovering,
		disarm,
	};
}
