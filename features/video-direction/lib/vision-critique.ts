import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadSyncMap } from "./shot-plan.ts";
import { runMediaCommand } from "./store.ts";

export type ContactSheetInput = {
	inputs: readonly string[];
	outPath: string;
	cols?: number;
	cellWidth?: number;
	cellHeight?: number;
	padding?: number;
	margin?: number;
	bgColor?: string;
};

export type ContactSheetRunResult = {
	exitCode: number;
	stderr: string;
	timedOut: boolean;
};

export type ContactSheetRunner = (cmd: string[], timeoutMs: number) => Promise<ContactSheetRunResult>;

export type ContactSheetOptions = {
	skipInputCheck?: boolean;
	timeoutMs?: number;
	runner?: ContactSheetRunner;
};

export type ContactSheetResult = {
	ok: boolean;
	outPath: string;
	inputCount: number;
	cols: number;
	rows: number;
	cellWidth: number;
	cellHeight: number;
	command: string[];
	error?: string;
	summaryLines: string[];
};

export type BeatHitInput = {
	beatsSec: readonly number[];
	visualEventsSec: readonly number[];
	sourceKind?: "beats" | "onsets" | "custom";
};

export type BeatHitOptions = {
	toleranceMs?: number;
	minHitRatio?: number;
};

export type BeatMatchEntry = {
	beatSec: number;
	nearestEventSec: number | null;
	offsetMs: number | null;
	absOffsetMs: number | null;
	hit: boolean;
};

export type MissedBeatEntry = {
	beatSec: number;
	nearestEventSec: number | null;
	offsetMs: number | null;
};

export type ScdetEvent = {
	timeSec: number;
	score: number;
};

export type BeatHitReport = {
	ok: boolean;
	grade: "tight" | "acceptable" | "off-beat" | "no-beats";
	sourceKind: "beats" | "onsets" | "custom";
	toleranceMs: number;
	minHitRatio: number;
	thresholdUsed?: number;
	adaptiveThresholdApplied?: boolean;
	totalBeats: number;
	visualEventCount: number;
	matchedBeats: number;
	hitRatio: number;
	meanOffsetMs: number | null;
	meanSignedOffsetMs: number | null;
	maxOffsetMs: number | null;
	missedBeats: MissedBeatEntry[];
	matches: BeatMatchEntry[];
	summaryLines: string[];
};

export type BeatCheckRunner = (
	cmd: string[],
	timeoutMs: number,
) => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;

export type VideoBeatCheckOptions = BeatHitOptions & {
	threshold?: number;
	timeoutMs?: number;
	visualEventsSec?: readonly number[];
	runner?: BeatCheckRunner;
};

function round1(n: number): number {
	return Math.round(n * 10) / 10;
}

function round4(n: number): number {
	return Math.round(n * 10000) / 10000;
}

function chooseGrid(count: number, explicitCols?: number): { cols: number; rows: number } {
	if (explicitCols !== undefined) {
		if (!Number.isInteger(explicitCols) || explicitCols < 1 || explicitCols > count) {
			throw new Error(`유효하지 않은 --cols 값이에요: ${explicitCols} (1~${count})`);
		}
		return { cols: explicitCols, rows: Math.ceil(count / explicitCols) };
	}
	if (count <= 3) return { cols: count, rows: 1 };
	if (count === 4) return { cols: 2, rows: 2 };
	if (count <= 6) return { cols: 3, rows: 2 };
	return { cols: 3, rows: Math.ceil(count / 3) };
}

async function defaultContactSheetRunner(cmd: string[], timeoutMs: number): Promise<ContactSheetRunResult> {
	const res = await runMediaCommand(cmd, { timeoutMs });
	return { exitCode: res.exitCode, stderr: res.stderr, timedOut: res.timedOut };
}

export async function buildContactSheet(
	input: ContactSheetInput,
	opts: ContactSheetOptions = {},
): Promise<ContactSheetResult> {
	if (!Array.isArray(input.inputs) || input.inputs.length < 2 || input.inputs.length > 9) {
		throw new Error("컨택트 시트는 2~9장의 입력 이미지가 필요해요");
	}
	if (!input.outPath || !input.outPath.trim()) {
		throw new Error("컨택트 시트 생성에는 --out <sheet.png> 경로가 필요해요");
	}
	const resolvedInputs = input.inputs.map(p => resolve(p));
	if (!opts.skipInputCheck) {
		for (const p of resolvedInputs) {
			if (!existsSync(p)) {
				throw new Error(`입력 이미지를 찾을 수 없어요: ${p}`);
			}
		}
	}

	const { cols, rows } = chooseGrid(resolvedInputs.length, input.cols);
	const cellWidth = Math.max(64, Math.min(1920, Math.round(input.cellWidth ?? 480)));
	const cellHeight = Math.max(64, Math.min(1080, Math.round(input.cellHeight ?? 270)));
	const padding = Math.max(0, Math.min(32, Math.round(input.padding ?? 4)));
	const margin = Math.max(0, Math.min(32, Math.round(input.margin ?? 4)));
	const bgColor = (input.bgColor ?? "0x111111").trim() || "0x111111";

	const outPath = resolve(input.outPath);
	const tmpOutPath = `${outPath}.${process.pid}.${Date.now()}.tmp.png`;
	const targetForCmd = opts.runner ? outPath : tmpOutPath;

	const filterParts: string[] = [];
	const streamTags: string[] = [];
	for (let i = 0; i < resolvedInputs.length; i++) {
		const tag = `[v${i}]`;
		filterParts.push(
			`[${i}:v]scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=decrease,pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2:color=${bgColor},setsar=1${tag}`,
		);
		streamTags.push(tag);
	}
	filterParts.push(
		`${streamTags.join("")}concat=n=${resolvedInputs.length}:v=1:a=0,tile=${cols}x${rows}:padding=${padding}:margin=${margin}:color=${bgColor}[out]`,
	);

	const command = [
		"ffmpeg",
		"-hide_banner",
		"-loglevel",
		"error",
		"-y",
		...resolvedInputs.flatMap(p => ["-i", p]),
		"-filter_complex",
		filterParts.join(";"),
		"-map",
		"[out]",
		"-frames:v",
		"1",
		targetForCmd,
	];

	const timeoutMs = opts.timeoutMs ?? 60_000;
	const runner = opts.runner ?? defaultContactSheetRunner;
	if (!opts.runner) {
		mkdirSync(dirname(outPath), { recursive: true });
	}
	const run = await runner(command, timeoutMs);
	if (run.exitCode !== 0) {
		if (!opts.runner) rmSync(tmpOutPath, { force: true });
		const errMsg = run.timedOut
			? `컨택트 시트 생성 타임아웃 (${Math.round(timeoutMs / 1000)}초 초과)`
			: run.stderr.trim() || `ffmpeg exited with code ${run.exitCode}`;
		return {
			ok: false,
			outPath,
			inputCount: resolvedInputs.length,
			cols,
			rows,
			cellWidth,
			cellHeight,
			command,
			error: errMsg,
			summaryLines: [`컨택트 시트 생성 실패: ${errMsg}`],
		};
	}

	if (!opts.runner) {
		renameSync(tmpOutPath, outPath);
	}

	return {
		ok: true,
		outPath,
		inputCount: resolvedInputs.length,
		cols,
		rows,
		cellWidth,
		cellHeight,
		command,
		summaryLines: [
			`[file] ${outPath}`,
			`컨택트 시트 생성 완료: ${resolvedInputs.length}장 → ${cols}x${rows} 그리드 (${cellWidth}x${cellHeight}/타일)`,
		],
	};
}

export function evaluateBeatHitAlignment(
	input: BeatHitInput,
	opts: BeatHitOptions = {},
): BeatHitReport {
	const toleranceMs = opts.toleranceMs ?? 120;
	if (!Number.isFinite(toleranceMs) || toleranceMs <= 0 || toleranceMs > 2000) {
		throw new Error(`유효하지 않은 --tolerance-ms 값이에요: ${toleranceMs} (1~2000ms)`);
	}
	const minHitRatio = opts.minHitRatio ?? 0.65;
	const sourceKind = input.sourceKind ?? "beats";
	const beats = input.beatsSec.filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
	const events = input.visualEventsSec.filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);

	if (beats.length === 0) {
		return {
			ok: false,
			grade: "no-beats",
			sourceKind,
			toleranceMs,
			minHitRatio,
			totalBeats: 0,
			visualEventCount: events.length,
			matchedBeats: 0,
			hitRatio: 0,
			meanOffsetMs: null,
			meanSignedOffsetMs: null,
			maxOffsetMs: null,
			missedBeats: [],
			matches: [],
			summaryLines: ["비트-시각 정렬 검증 불가: 비교할 비트/온셋 타임스탬프가 없어요."],
		};
	}

	const matches: BeatMatchEntry[] = [];
	const missedBeats: MissedBeatEntry[] = [];
	let matchedBeats = 0;
	let absOffsetSum = 0;
	let signedOffsetSum = 0;
	let maxOffsetMs: number | null = null;

	for (const beatSec of beats) {
		let bestEvent: number | null = null;
		let bestSignedMs: number | null = null;
		let bestAbsMs = Number.POSITIVE_INFINITY;
		for (const ev of events) {
			const signedMs = (ev - beatSec) * 1000;
			const absMs = Math.abs(signedMs);
			if (absMs < bestAbsMs) {
				bestAbsMs = absMs;
				bestSignedMs = signedMs;
				bestEvent = ev;
			}
		}
		const hit = bestEvent !== null && bestAbsMs <= toleranceMs;
		const roundedSigned = bestSignedMs !== null ? round1(bestSignedMs) : null;
		const roundedAbs = bestEvent !== null ? round1(bestAbsMs) : null;
		if (hit && roundedAbs !== null && roundedSigned !== null) {
			matchedBeats++;
			absOffsetSum += roundedAbs;
			signedOffsetSum += roundedSigned;
			maxOffsetMs = maxOffsetMs === null ? roundedAbs : Math.max(maxOffsetMs, roundedAbs);
		} else {
			missedBeats.push({
				beatSec,
				nearestEventSec: bestEvent,
				offsetMs: roundedSigned,
			});
		}
		matches.push({
			beatSec,
			nearestEventSec: bestEvent,
			offsetMs: roundedSigned,
			absOffsetMs: roundedAbs,
			hit,
		});
	}

	const hitRatio = round4(matchedBeats / beats.length);
	const meanOffsetMs = matchedBeats > 0 ? round1(absOffsetSum / matchedBeats) : null;
	const meanSignedOffsetMs = matchedBeats > 0 ? round1(signedOffsetSum / matchedBeats) : null;
	const grade: BeatHitReport["grade"] =
		hitRatio >= 0.85 ? "tight" : hitRatio >= minHitRatio ? "acceptable" : "off-beat";
	const ok = hitRatio >= minHitRatio;

	const summaryLines = [
		`비트-시각 정렬 검증 (${grade}): 적중 ${matchedBeats}/${beats.length} (${Math.round(hitRatio * 100)}%, 기준 >=${Math.round(minHitRatio * 100)}%, 허용 ±${toleranceMs}ms)`,
		`평균 오차: ${meanOffsetMs !== null ? `${meanOffsetMs}ms (부호평균 ${meanSignedOffsetMs! >= 0 ? "+" : ""}${meanSignedOffsetMs}ms, 최대 ${maxOffsetMs}ms)` : "매칭 없음"} · 시각 이벤트 ${events.length}건`,
		...(missedBeats.length > 0
			? [
				`엇박 구간 (${missedBeats.length}건): ${missedBeats
					.slice(0, 6)
					.map(m => `${m.beatSec}s(${m.offsetMs !== null ? `${m.offsetMs >= 0 ? "+" : ""}${m.offsetMs}ms` : "이벤트없음"})`)
					.join(", ")}${missedBeats.length > 6 ? " ..." : ""}`,
			]
			: []),
	];

	return {
		ok,
		grade,
		sourceKind,
		toleranceMs,
		minHitRatio,
		totalBeats: beats.length,
		visualEventCount: events.length,
		matchedBeats,
		hitRatio,
		meanOffsetMs,
		meanSignedOffsetMs,
		maxOffsetMs,
		missedBeats,
		matches,
		summaryLines,
	};
}

const DEFAULT_SCDET_THRESHOLD = 8;
const ADAPTIVE_SCAN_THRESHOLD = 1.5;
const ADAPTIVE_CANDIDATE_THRESHOLDS = [5, 3, 2, 1.5] as const;

export function parseScdetEvents(stderr: string): ScdetEvent[] {
	const byTime = new Map<number, number>();
	const scoredRe = /lavfi\.scd\.score:\s*([0-9]+(?:\.[0-9]+)?),\s*lavfi\.scd\.time:\s*([0-9]+(?:\.[0-9]+)?)/;
	const timeOnlyRe = /lavfi\.scd\.time:\s*([0-9]+(?:\.[0-9]+)?)/;
	for (const line of stderr.split(/\r?\n/)) {
		const scored = scoredRe.exec(line);
		if (scored) {
			const score = Number(scored[1]);
			const timeSec = Number(scored[2]);
			if (Number.isFinite(score) && Number.isFinite(timeSec) && timeSec >= 0) {
				const t = Math.round(timeSec * 1000) / 1000;
				const prev = byTime.get(t);
				if (prev === undefined || score > prev) byTime.set(t, Math.round(score * 1000) / 1000);
			}
			continue;
		}
		const timeOnly = timeOnlyRe.exec(line);
		if (timeOnly) {
			const timeSec = Number(timeOnly[1]);
			if (Number.isFinite(timeSec) && timeSec >= 0) {
				const t = Math.round(timeSec * 1000) / 1000;
				byTime.set(t, Number.POSITIVE_INFINITY);
			}
		}
	}
	return [...byTime.entries()]
		.map(([timeSec, score]) => ({ timeSec, score }))
		.sort((a, b) => a.timeSec - b.timeSec);
}

export function parseScdetTimes(stderr: string): number[] {
	return parseScdetEvents(stderr).map(e => e.timeSec);
}

function countDistinctEventClusters(events: readonly ScdetEvent[], mergeWindowSec = 0.08): number {
	if (events.length === 0) return 0;
	let clusters = 1;
	let lastTime = events[0]!.timeSec;
	for (let i = 1; i < events.length; i++) {
		const t = events[i]!.timeSec;
		if (t - lastTime > mergeWindowSec) {
			clusters++;
		}
		lastTime = t;
	}
	return clusters;
}

export function selectAdaptiveScdetEvents(
	events: readonly ScdetEvent[],
	targetBeats: readonly number[],
	defaultThreshold = DEFAULT_SCDET_THRESHOLD,
): { events: ScdetEvent[]; thresholdUsed: number; adaptiveApplied: boolean } {
	const primary = events.filter(e => e.score >= defaultThreshold);
	const minPrimary = Math.max(2, Math.ceil(targetBeats.length * 0.25));
	if (targetBeats.length === 0 || primary.length >= minPrimary) {
		return { events: primary, thresholdUsed: defaultThreshold, adaptiveApplied: false };
	}

	const sortedBeats = targetBeats.filter(n => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
	const spanSec =
		sortedBeats.length >= 2
			? Math.max(1, sortedBeats[sortedBeats.length - 1]! - sortedBeats[0]!)
			: Math.max(1, targetBeats.length * 0.5);
	const beatRate = targetBeats.length / spanSec;
	const maxRawEvents = Math.max(targetBeats.length * 4, 24);
	const maxRawDensity = Math.max(8, beatRate * 3.5);
	const targetDistinct = Math.ceil(targetBeats.length * 0.9);

	let bestThreshold = defaultThreshold;
	let bestEvents = primary;
	let bestDistinct = countDistinctEventClusters(primary);

	for (const cand of ADAPTIVE_CANDIDATE_THRESHOLDS) {
		if (cand >= defaultThreshold) continue;
		const filtered = events.filter(e => e.score >= cand);
		const rawCount = filtered.length;
		const rawDensity = rawCount / spanSec;
		if (rawCount > maxRawEvents || rawDensity > maxRawDensity) {
			break;
		}
		const distinct = countDistinctEventClusters(filtered);
		if (distinct > bestDistinct) {
			bestThreshold = cand;
			bestEvents = filtered;
			bestDistinct = distinct;
		}
		if (distinct >= targetDistinct) {
			break;
		}
	}

	const adaptiveApplied = bestThreshold !== defaultThreshold && bestEvents.length > primary.length;
	return {
		events: adaptiveApplied ? bestEvents : primary,
		thresholdUsed: adaptiveApplied ? bestThreshold : defaultThreshold,
		adaptiveApplied,
	};
}

async function extractVisualChangeScdetEvents(
	videoPath: string,
	opts: { threshold?: number; timeoutMs?: number; runner?: BeatCheckRunner } = {},
): Promise<ScdetEvent[]> {
	const abs = resolve(videoPath);
	if (!opts.runner && !existsSync(abs)) {
		throw new Error(`영상 파일을 찾을 수 없어요: ${abs}`);
	}
	const threshold = opts.threshold ?? DEFAULT_SCDET_THRESHOLD;
	if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 100) {
		throw new Error(`유효하지 않은 --threshold 값이에요: ${threshold} (0~100)`);
	}
	const cmd = [
		"ffmpeg",
		"-hide_banner",
		"-i",
		abs,
		"-vf",
		`scdet=t=${threshold}:s=1`,
		"-f",
		"null",
		"-",
	];
	const timeoutMs = opts.timeoutMs ?? 90_000;
	const res = opts.runner
		? await opts.runner(cmd, timeoutMs)
		: await runMediaCommand(cmd, { timeoutMs });
	if (res.exitCode !== 0) {
		throw new Error(`시각 이벤트 추출 실패(scdet): ${res.stderr.trim() || `exit ${res.exitCode}`}`);
	}
	return parseScdetEvents(res.stderr);
}

export async function checkVideoBeatAlignment(
	videoPath: string,
	syncPath: string,
	opts: VideoBeatCheckOptions = {},
): Promise<BeatHitReport> {
	const syncMap = loadSyncMap(syncPath);
	const useBeats = Array.isArray(syncMap.beatsSec) && syncMap.beatsSec.length > 0;
	const targetBeats = useBeats ? syncMap.beatsSec : syncMap.onsetsSec ?? [];
	const sourceKind: "beats" | "onsets" = useBeats ? "beats" : "onsets";

	let visualEventsSec: number[];
	let thresholdUsed: number | undefined;
	let adaptiveThresholdApplied: boolean | undefined;

	if (opts.visualEventsSec) {
		visualEventsSec = [...opts.visualEventsSec];
	} else if (opts.threshold !== undefined) {
		const events = await extractVisualChangeScdetEvents(videoPath, {
			threshold: opts.threshold,
			timeoutMs: opts.timeoutMs,
			runner: opts.runner,
		});
		visualEventsSec = events.filter(e => e.score >= opts.threshold!).map(e => e.timeSec);
		thresholdUsed = opts.threshold;
		adaptiveThresholdApplied = false;
	} else {
		const rawEvents = await extractVisualChangeScdetEvents(videoPath, {
			threshold: ADAPTIVE_SCAN_THRESHOLD,
			timeoutMs: opts.timeoutMs,
			runner: opts.runner,
		});
		const selected = selectAdaptiveScdetEvents(rawEvents, targetBeats, DEFAULT_SCDET_THRESHOLD);
		visualEventsSec = selected.events.map(e => e.timeSec);
		thresholdUsed = selected.thresholdUsed;
		adaptiveThresholdApplied = selected.adaptiveApplied;
	}

	const report = evaluateBeatHitAlignment(
		{ beatsSec: targetBeats, visualEventsSec, sourceKind },
		{ toleranceMs: opts.toleranceMs, minHitRatio: opts.minHitRatio },
	);
	if (thresholdUsed === undefined) return report;
	const thresholdLine = `감지 임계치: scdet t=${thresholdUsed}${adaptiveThresholdApplied ? ` (다크/저대비 모션 자동 보정, 기본 ${DEFAULT_SCDET_THRESHOLD})` : ""}`;
	return {
		...report,
		thresholdUsed,
		adaptiveThresholdApplied: Boolean(adaptiveThresholdApplied),
		summaryLines: [...report.summaryLines, thresholdLine],
	};
}
