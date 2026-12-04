import { closeSync, openSync, readSync, statSync } from "node:fs";
import { descendantsOf, parseRows, processTable } from "../agent-tree.ts";
import { log } from "../config.ts";
import { readTailText } from "./agy-subagents.ts";

export const AGY_FINAL_SILENT_MS = 60_000;
export const AGY_FINAL_CANCEL_GRACE_MS = 10_000;
const CPU_GROWTH_S = 2;
const CPU_SAMPLE_MIN_MS = 10_000;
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
	const st = transcriptStamp(file);
	if (!st || st.size <= afterBytes) return undefined;
	const start = Math.max(afterBytes, st.size - FINAL_LARGE_TAIL_BYTES);
	const len = st.size - start;
	if (len <= 0) return undefined;
	let buf: Buffer;
	let got = 0;
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		buf = Buffer.allocUnsafe(len);
		got = readSync(fd, buf, 0, len, start);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	let pos = 0;
	if (start > afterBytes) {
		const nl = buf.indexOf(10, 0);
		if (nl < 0 || nl >= got) return undefined;
		pos = nl + 1;
	}
	let completed: string | undefined;
	while (pos < got) {
		const nl = buf.indexOf(10, pos);
		const end = nl >= 0 && nl < got ? nl : got;
		const raw = buf.subarray(pos, end).toString("utf8").trim();
		const lineEndBytes = start + (nl >= 0 && nl < got ? nl + 1 : end);
		pos = nl >= 0 && nl < got ? nl + 1 : got;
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
			if (completed && WAKE_MESSAGE_RE.test(String(step.content ?? ""))) return { text: completed, wakeEndBytes: lineEndBytes };
			completed = undefined;
			continue;
		}
		if (step.type === "USER_INPUT" || step.type === "PLANNER_RESPONSE" || step.type === "GENERIC") completed = undefined;
	}
	return undefined;
}

async function defaultSampleCpu(pid: number): Promise<number | undefined> {
	try {
		const rows = parseRows(await processTable(0));
		const self = rows.find(r => r.pid === pid);
		if (!self) return undefined;
		return (self.cpu ?? 0) + descendantsOf(rows, [pid]).reduce((sum, r) => sum + (r.cpu ?? 0), 0);
	} catch (e) {
		log(`agy final guard cpu sample failed: ${e}`);
		return undefined;
	}
}

export type FinalGuardDeps = {
	transcriptFile: () => string | undefined;
	pid: () => number | undefined;
	canCheck: () => boolean;
	syncSubagents: () => void;
	onCancel: () => void;
	onForceEnd: (finalText: string) => void;
	sampleCpu?: (pid: number) => Promise<number | undefined>;
	silentMs?: () => number;
	cancelGraceMs?: () => number;
};

export function createFinalGuard(deps: FinalGuardDeps) {
	let turnStartBytes = 0;
	let timer: Timer | undefined;
	let graceTimer: Timer | undefined;
	let recovering = false;
	let lastCpu: number | undefined;
	let lastAnswer: string | undefined;
	let probing = false;
	let seq = 0;

	const configuredSilentMs = envMs("DOTZ_AGY_FINAL_IDLE_MS", AGY_FINAL_SILENT_MS);
	const configuredCancelGraceMs = envMs("DOTZ_AGY_FINAL_CANCEL_MS", AGY_FINAL_CANCEL_GRACE_MS);
	const silentMs = () => deps.silentMs?.() ?? configuredSilentMs;
	const cancelGraceMs = () => deps.cancelGraceMs?.() ?? configuredCancelGraceMs;
	const sampleCpu = deps.sampleCpu ?? defaultSampleCpu;

	const clearCheck = (): void => {
		seq++;
		clearTimeout(timer);
		timer = undefined;
		lastCpu = undefined;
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
		if (ms >= CPU_SAMPLE_MIN_MS && pid !== undefined) {
			if (lastCpu === undefined) {
				probing = true;
				let cpu: number | undefined;
				try {
					cpu = await sampleCpu(pid);
				} finally {
					probing = false;
				}
				if (seq !== mySeq || recovering || !deps.canCheck()) return;
				lastCpu = cpu ?? -1;
				arm(ms - Math.floor(ms / 2));
				return;
			}
			if (lastCpu >= 0) {
				probing = true;
				let cpu: number | undefined;
				try {
					cpu = await sampleCpu(pid);
				} finally {
					probing = false;
				}
				if (seq !== mySeq || recovering || !deps.canCheck()) return;
				if (cpu !== undefined && cpu - lastCpu >= CPU_GROWTH_S) {
					lastCpu = cpu;
					arm(Math.floor(ms / 2));
					return;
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
