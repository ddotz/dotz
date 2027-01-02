import type { PlatformId } from "./catalog.ts";

export type QcStatus = "pass" | "warn" | "fail";
export type QcCheck = { id: string; status: QcStatus; summary: string; detail?: string; fixHint?: string };
export type SurgicalTarget = {
	startSec: number;
	endSec: number;
	checkId: string;
	severity: "fail" | "warn";
	action: string;
};
export type BlackInterval = { start: number; end: number; duration: number };
export type FreezeInterval = { start: number; end: number; duration: number };
export type SilenceInterval = { start: number; end: number; duration: number };
export type LoudnormMetrics = { inputI: number | null; inputTp: number | null; inputLra: number | null; inputThresh?: number | null };

export type CropDetectSummary = {
	sampleCount: number;
	frameWidth: number;
	frameHeight: number;
	medianCropW: number;
	medianCropH: number;
	horizontalBarRatio: number;
	verticalBarRatio: number;
	maxBarRatio: number;
	sustainedRatio: number;
};

export type SignalFrameSample = {
	frame: number;
	timeSec: number;
	yavg?: number;
	ylow?: number;
	yhigh?: number;
	satavg?: number;
};

export type SignalStatsSummary = {
	sampleCount: number;
	meanYavg: number;
	minYavg: number;
	maxYavg: number;
	meanContrast: number;
	minContrast: number;
	meanSatavg: number;
	maxSatavg?: number;
	meanYhigh?: number;
	highSatClipRatio?: number;
	darkFrameRatio: number;
	brightFrameRatio: number;
	flatContrastRatio: number;
	lowSatRatio: number;
};

export type ShotContinuityJump = {
	cutTimeSec: number;
	deltaYavg: number;
	deltaSatavg: number;
	beforeYavg: number;
	afterYavg: number;
	beforeSatavg: number;
	afterSatavg: number;
	severity: "warn" | "fail";
};

export type ShotContinuitySummary = {
	cutCount: number;
	evaluatedCuts: number;
	maxDeltaYavg: number;
	maxDeltaSatavg: number;
	jumps: ShotContinuityJump[];
};

export type SceneChangeEvent = {
	timeSec: number;
	score: number;
};

export type PacingRhythmSummary = {
	cutCount: number;
	intervalsSec: number[];
	meanIntervalSec?: number;
	stdDevSec?: number;
	cv?: number;
	targetMinSec: number;
	targetMaxSec: number;
	monotonous: boolean;
	thresholdUsed?: number;
	darkFallbackApplied?: boolean;
};

export type SafeZoneEdgeSummary = {
	topMean: number | null;
	bottomMean: number | null;
	rightMean: number | null;
	hotZones: string[];
};

export type QcVisualSignals = {
	cropSummary?: CropDetectSummary | null;
	signalStats?: SignalStatsSummary | null;
	signalFrames?: readonly SignalFrameSample[];
	shotContinuity?: ShotContinuitySummary | null;
	sceneChanges?: readonly SceneChangeEvent[];
	sceneChangeThresholdUsed?: number;
	darkSceneFallbackApplied?: boolean;
	safeZoneEdge?: SafeZoneEdgeSummary | null;
};

export type VideoProbeMeta = {
	codec: string;
	pixFmt: string;
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	videoDurationSec?: number;
	audioDurationSec?: number;
	rotation?: number;
	hasAudio: boolean;
	audioCodec?: string;
	sampleRate?: number;
	channels?: number;
	videoBitrateBps?: number;
	formatBitrateBps?: number;
	bitsPerPixel?: number;
};

const SAFEZONE_EDGE_WARN_THRESHOLD = 24.0;

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

export function parseCropDetect(stderr: string, frameWidth: number, frameHeight: number): CropDetectSummary | null {
	if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) || frameWidth <= 0 || frameHeight <= 0) {
		return null;
	}
	const widths: number[] = [];
	const heights: number[] = [];
	let barFrames = 0;
	const re = /\bcrop=(\d+):(\d+):(\d+):(\d+)/g;
	for (const match of stderr.matchAll(re)) {
		const w = Number(match[1]);
		const h = Number(match[2]);
		if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) continue;
		const clampedW = Math.min(frameWidth, w);
		const clampedH = Math.min(frameHeight, h);
		widths.push(clampedW);
		heights.push(clampedH);
		const hBar = Math.max(0, 1 - clampedH / frameHeight);
		const vBar = Math.max(0, 1 - clampedW / frameWidth);
		if (Math.max(hBar, vBar) >= 0.06) barFrames++;
	}
	if (widths.length === 0) return null;
	const medianCropW = Math.round(median(widths));
	const medianCropH = Math.round(median(heights));
	const horizontalBarRatio = round3(Math.max(0, 1 - medianCropH / frameHeight));
	const verticalBarRatio = round3(Math.max(0, 1 - medianCropW / frameWidth));
	return {
		sampleCount: widths.length,
		frameWidth,
		frameHeight,
		medianCropW,
		medianCropH,
		horizontalBarRatio,
		verticalBarRatio,
		maxBarRatio: round3(Math.max(horizontalBarRatio, verticalBarRatio)),
		sustainedRatio: round3(barFrames / widths.length),
	};
}

export function parseSignalStatsFrames(stderr: string): SignalFrameSample[] {
	const hasTaggedSig = stderr.includes("metadata@sig");
	const frames = new Map<number, SignalFrameSample>();
	let currentFrame = 0;
	let currentTimeSec = 0;
	let fallbackSeq = 0;

	for (const line of stderr.split(/\r?\n/)) {
		if (line.includes("metadata@sz")) continue;
		if (hasTaggedSig && !line.includes("metadata@sig")) continue;
		const frameMatch = /\bframe:(\d+)\b/.exec(line);
		if (frameMatch) {
			currentFrame = Number(frameMatch[1]);
			const timeMatch = /\bpts_time:([0-9.+-]+)/.exec(line);
			currentTimeSec = timeMatch && Number.isFinite(Number(timeMatch[1])) ? round3(Number(timeMatch[1])) : currentFrame * 0.5;
			if (!frames.has(currentFrame)) {
				frames.set(currentFrame, { frame: currentFrame, timeSec: currentTimeSec });
			}
			continue;
		}
		const statMatch = /lavfi\.signalstats\.(YAVG|YLOW|YHIGH|SATAVG)=([0-9.+-]+)/.exec(line);
		if (!statMatch) continue;
		const key = statMatch[1]!;
		const val = Number(statMatch[2]);
		if (!Number.isFinite(val)) continue;
		const existing = frames.get(currentFrame);
		const field = key.toLowerCase() as "yavg" | "ylow" | "yhigh" | "satavg";
		if (existing && existing[field] !== undefined) {
			fallbackSeq++;
			currentFrame = fallbackSeq;
			currentTimeSec = round3(fallbackSeq * 0.5);
		}
		const slot = frames.get(currentFrame) ?? { frame: currentFrame, timeSec: currentTimeSec };
		slot[field] = val;
		frames.set(currentFrame, slot);
	}

	return [...frames.values()]
		.filter(f => f.yavg !== undefined || f.ylow !== undefined || f.yhigh !== undefined || f.satavg !== undefined)
		.sort((a, b) => (a.timeSec !== b.timeSec ? a.timeSec - b.timeSec : a.frame - b.frame));
}

export function parseSignalStats(stderr: string): SignalStatsSummary | null {
	const samples = parseSignalStatsFrames(stderr);
	const yavgs: number[] = [];
	const yhighs: number[] = [];
	const contrasts: number[] = [];
	const satavgs: number[] = [];
	let darkFrames = 0;
	let brightFrames = 0;
	let flatFrames = 0;
	let lowSatFrames = 0;
	let highSatClipFrames = 0;

	for (const sample of samples) {
		if (sample.yavg !== undefined) {
			yavgs.push(sample.yavg);
			if (sample.yavg < 16) darkFrames++;
			if (sample.yavg > 242) brightFrames++;
		}
		if (sample.yhigh !== undefined) {
			yhighs.push(sample.yhigh);
		}
		if (sample.ylow !== undefined && sample.yhigh !== undefined) {
			const c = Math.max(0, sample.yhigh - sample.ylow);
			contrasts.push(c);
			if (c < 30) flatFrames++;
		}
		if (sample.satavg !== undefined) {
			satavgs.push(sample.satavg);
			if (sample.satavg < 3) lowSatFrames++;
			if (sample.satavg >= 85 && sample.yhigh !== undefined && sample.yhigh >= 238) {
				highSatClipFrames++;
			}
		}
	}

	const sampleCount = Math.max(yavgs.length, contrasts.length, satavgs.length);
	if (sampleCount === 0) return null;
	const avg = (arr: readonly number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
	return {
		sampleCount,
		meanYavg: round3(avg(yavgs)),
		minYavg: yavgs.length > 0 ? round3(Math.min(...yavgs)) : 0,
		maxYavg: yavgs.length > 0 ? round3(Math.max(...yavgs)) : 0,
		meanContrast: round3(avg(contrasts)),
		minContrast: contrasts.length > 0 ? round3(Math.min(...contrasts)) : 0,
		meanSatavg: round3(avg(satavgs)),
		maxSatavg: satavgs.length > 0 ? round3(Math.max(...satavgs)) : 0,
		meanYhigh: yhighs.length > 0 ? round3(avg(yhighs)) : 0,
		highSatClipRatio: satavgs.length > 0 ? round3(highSatClipFrames / satavgs.length) : 0,
		darkFrameRatio: yavgs.length > 0 ? round3(darkFrames / yavgs.length) : 0,
		brightFrameRatio: yavgs.length > 0 ? round3(brightFrames / yavgs.length) : 0,
		flatContrastRatio: contrasts.length > 0 ? round3(flatFrames / contrasts.length) : 0,
		lowSatRatio: satavgs.length > 0 ? round3(lowSatFrames / satavgs.length) : 0,
	};
}

export function computeShotContinuity(
	frames: readonly SignalFrameSample[],
	sceneChanges: readonly SceneChangeEvent[],
): ShotContinuitySummary {
	const validCuts: number[] = [];
	for (const ev of [...sceneChanges].sort((a, b) => a.timeSec - b.timeSec)) {
		if (ev.timeSec <= 0.15) continue;
		const prev = validCuts[validCuts.length - 1];
		if (prev !== undefined && ev.timeSec - prev < 0.2) continue;
		validCuts.push(ev.timeSec);
	}

	const usable = frames.filter(f => f.yavg !== undefined && f.satavg !== undefined);
	if (validCuts.length === 0 || usable.length < 2) {
		return {
			cutCount: validCuts.length,
			evaluatedCuts: 0,
			maxDeltaYavg: 0,
			maxDeltaSatavg: 0,
			jumps: [],
		};
	}

	let evaluatedCuts = 0;
	let maxDeltaYavg = 0;
	let maxDeltaSatavg = 0;
	const jumps: ShotContinuityJump[] = [];

	for (const cutTime of validCuts) {
		let before: SignalFrameSample | undefined;
		let after: SignalFrameSample | undefined;
		for (const f of usable) {
			if (f.timeSec < cutTime - 0.02 && cutTime - f.timeSec <= 2.5) {
				before = f;
			} else if (f.timeSec >= cutTime + 0.02 && f.timeSec - cutTime <= 2.5 && !after) {
				after = f;
			}
		}
		if (!before) {
			for (const f of usable) {
				if (f.timeSec < cutTime && cutTime - f.timeSec <= 2.5) before = f;
			}
		}
		if (!after) {
			for (const f of usable) {
				if (f.timeSec >= cutTime && f.timeSec - cutTime <= 2.5) {
					after = f;
					break;
				}
			}
		}
		if (!before || !after || before === after) continue;
		evaluatedCuts++;
		const deltaYavg = round3(Math.abs(after.yavg! - before.yavg!));
		const deltaSatavg = round3(Math.abs(after.satavg! - before.satavg!));
		if (deltaYavg > maxDeltaYavg) maxDeltaYavg = deltaYavg;
		if (deltaSatavg > maxDeltaSatavg) maxDeltaSatavg = deltaSatavg;

		const isFail = deltaYavg >= 85 || deltaSatavg >= 70 || (deltaYavg >= 65 && deltaSatavg >= 50);
		const isWarn = !isFail && (deltaYavg >= 45 || deltaSatavg >= 35);
		if (isFail || isWarn) {
			jumps.push({
				cutTimeSec: round3(cutTime),
				deltaYavg,
				deltaSatavg,
				beforeYavg: round3(before.yavg!),
				afterYavg: round3(after.yavg!),
				beforeSatavg: round3(before.satavg!),
				afterSatavg: round3(after.satavg!),
				severity: isFail ? "fail" : "warn",
			});
		}
	}

	return {
		cutCount: validCuts.length,
		evaluatedCuts,
		maxDeltaYavg,
		maxDeltaSatavg,
		jumps,
	};
}

export function parseSceneChanges(stderr: string): SceneChangeEvent[] {
	const out: SceneChangeEvent[] = [];
	const re = /lavfi\.scd\.score:\s*([0-9.]+),\s*lavfi\.scd\.time:\s*([0-9.]+)/g;
	for (const match of stderr.matchAll(re)) {
		const score = Number(match[1]);
		const timeSec = Number(match[2]);
		if (Number.isFinite(score) && Number.isFinite(timeSec)) {
			out.push({ timeSec: round3(timeSec), score: round3(score) });
		}
	}
	return out;
}

export function parseSafeZoneEdgeActivity(stderr: string): SafeZoneEdgeSummary | null {
	const buckets: Record<"top" | "bottom" | "right", number[]> = { top: [], bottom: [], right: [] };
	for (const line of stderr.split(/\r?\n/)) {
		const tagMatch = /\[metadata@sz(top|bot|right)\b/.exec(line);
		if (!tagMatch) continue;
		const valMatch = /lavfi\.signalstats\.YAVG=([0-9.+-]+)/.exec(line);
		if (!valMatch) continue;
		const val = Number(valMatch[1]);
		if (!Number.isFinite(val)) continue;
		const key = tagMatch[1] === "bot" ? "bottom" : (tagMatch[1] as "top" | "right");
		buckets[key].push(val);
	}
	if (buckets.top.length === 0 && buckets.bottom.length === 0 && buckets.right.length === 0) {
		return null;
	}
	const meanOrNull = (arr: readonly number[]) =>
		arr.length > 0 ? round3(arr.reduce((a, b) => a + b, 0) / arr.length) : null;
	const topMean = meanOrNull(buckets.top);
	const bottomMean = meanOrNull(buckets.bottom);
	const rightMean = meanOrNull(buckets.right);
	const hotZones: string[] = [];
	if (topMean !== null && topMean >= SAFEZONE_EDGE_WARN_THRESHOLD) hotZones.push(`상단(${topMean})`);
	if (bottomMean !== null && bottomMean >= SAFEZONE_EDGE_WARN_THRESHOLD) hotZones.push(`하단(${bottomMean})`);
	if (rightMean !== null && rightMean >= SAFEZONE_EDGE_WARN_THRESHOLD) hotZones.push(`우측(${rightMean})`);
	return { topMean, bottomMean, rightMean, hotZones };
}

const PRIMARY_SCENE_THRESHOLD = 12;
const DARK_SCENE_HIGH_THRESHOLD = 6;
const DARK_SCENE_LOW_THRESHOLD = 5;

function dedupeCutTimes(events: readonly SceneChangeEvent[], durationSec: number): SceneChangeEvent[] {
	const dur = Math.max(0, durationSec);
	const out: SceneChangeEvent[] = [];
	for (const ev of [...events].sort((a, b) => a.timeSec - b.timeSec)) {
		if (ev.timeSec <= 0.15 || (dur > 0.3 && ev.timeSec >= dur - 0.15)) continue;
		const prev = out[out.length - 1];
		if (prev && ev.timeSec - prev.timeSec < 0.2) {
			if (ev.score > prev.score) out[out.length - 1] = ev;
			continue;
		}
		out.push(ev);
	}
	return out;
}

export function selectEffectiveSceneChanges(
	sceneChanges: readonly SceneChangeEvent[],
	signalStats: SignalStatsSummary | null | undefined,
	durationSec: number,
): { events: SceneChangeEvent[]; thresholdUsed: number; darkFallbackApplied: boolean } {
	const primary = dedupeCutTimes(
		sceneChanges.filter(ev => ev.score >= PRIMARY_SCENE_THRESHOLD),
		durationSec,
	);
	const isDarkOrLowLuma = Boolean(
		signalStats &&
			(signalStats.meanYavg < 85 ||
				(signalStats.meanYhigh !== undefined && signalStats.meanYhigh < 140)),
	);
	const needsDarkFallback =
		isDarkOrLowLuma &&
		(primary.length === 0 || (durationSec >= 8 && primary.length < Math.floor(durationSec / 6)));
	if (!needsDarkFallback) {
		return { events: primary, thresholdUsed: PRIMARY_SCENE_THRESHOLD, darkFallbackApplied: false };
	}

	const dur = Math.max(1, durationSec);
	const maxDarkHighCuts = Math.max(2, Math.ceil(dur / 1.0));
	const darkHigh = dedupeCutTimes(
		sceneChanges.filter(ev => ev.score >= DARK_SCENE_HIGH_THRESHOLD),
		durationSec,
	);
	const darkLow = dedupeCutTimes(
		sceneChanges.filter(ev => ev.score >= DARK_SCENE_LOW_THRESHOLD),
		durationSec,
	);

	const isSparseDarkLow = (() => {
		if (darkLow.length === 0) return false;
		const maxDarkLowCuts = Math.max(2, Math.floor(dur / 1.5));
		if (darkLow.length > maxDarkLowCuts) return false;
		const gaps: number[] = [];
		for (let i = 1; i < darkLow.length; i++) {
			gaps.push(darkLow[i]!.timeSec - darkLow[i - 1]!.timeSec);
		}
		const medianGap = gaps.length > 0 ? median(gaps) : dur;
		return medianGap >= 1.2;
	})();

	if (isSparseDarkLow && darkLow.length > Math.max(primary.length, darkHigh.length)) {
		return { events: darkLow, thresholdUsed: DARK_SCENE_LOW_THRESHOLD, darkFallbackApplied: true };
	}
	if (darkHigh.length > primary.length && darkHigh.length <= maxDarkHighCuts) {
		return { events: darkHigh, thresholdUsed: DARK_SCENE_HIGH_THRESHOLD, darkFallbackApplied: true };
	}
	if (isSparseDarkLow && darkLow.length > primary.length) {
		return { events: darkLow, thresholdUsed: DARK_SCENE_LOW_THRESHOLD, darkFallbackApplied: true };
	}

	return { events: primary, thresholdUsed: PRIMARY_SCENE_THRESHOLD, darkFallbackApplied: false };
}

export function computePacingRhythm(
	meta: VideoProbeMeta,
	platform: PlatformId | undefined,
	sceneChanges: readonly SceneChangeEvent[],
	opts: { thresholdUsed?: number; darkFallbackApplied?: boolean } = {},
): PacingRhythmSummary {
	const [targetMinSec, targetMaxSec] =
		platform === "shorts" || platform === "reels"
			? [2.0, 4.5]
			: platform === "youtube"
				? [3.0, 8.0]
				: [2.5, 6.0];
	const dur = Math.max(0, meta.durationSec);
	const validCuts: number[] = [];
	for (const ev of [...sceneChanges].sort((a, b) => a.timeSec - b.timeSec)) {
		if (ev.timeSec <= 0.15 || ev.timeSec >= dur - 0.15) continue;
		const prev = validCuts[validCuts.length - 1];
		if (prev !== undefined && ev.timeSec - prev < 0.2) continue;
		validCuts.push(ev.timeSec);
	}

	const bounds = [0, ...validCuts, dur];
	const intervalsSec: number[] = [];
	for (let i = 1; i < bounds.length; i++) {
		const span = round3(bounds[i]! - bounds[i - 1]!);
		if (span > 0) intervalsSec.push(span);
	}

	const metaExtra = {
		...(opts.thresholdUsed !== undefined ? { thresholdUsed: opts.thresholdUsed } : {}),
		...(opts.darkFallbackApplied !== undefined ? { darkFallbackApplied: opts.darkFallbackApplied } : {}),
	};

	if (intervalsSec.length < 2) {
		return {
			cutCount: validCuts.length,
			intervalsSec,
			...(intervalsSec.length === 1 ? { meanIntervalSec: intervalsSec[0] } : {}),
			targetMinSec,
			targetMaxSec,
			monotonous: false,
			...metaExtra,
		};
	}

	const mean = intervalsSec.reduce((a, b) => a + b, 0) / intervalsSec.length;
	const variance = intervalsSec.reduce((acc, v) => acc + (v - mean) ** 2, 0) / intervalsSec.length;
	const stdDev = Math.sqrt(variance);
	const cv = mean > 0 ? stdDev / mean : 0;
	const monotonous = intervalsSec.length >= 4 && cv < 0.05;
	return {
		cutCount: validCuts.length,
		intervalsSec,
		meanIntervalSec: round3(mean),
		stdDevSec: round3(stdDev),
		cv: round3(cv),
		targetMinSec,
		targetMaxSec,
		monotonous,
		...metaExtra,
	};
}

export function parseSilenceDetect(stderr: string, fallbackDurationSec?: number): SilenceInterval[] {
	const out: SilenceInterval[] = [];
	let openStart: number | null = null;
	for (const line of stderr.split(/\r?\n/)) {
		const startMatch = /silence_start:\s*([0-9.]+)/.exec(line);
		if (startMatch) {
			openStart = Number(startMatch[1]);
			continue;
		}
		const endMatch = /silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/.exec(line);
		if (endMatch) {
			const end = Number(endMatch[1]);
			const duration = Number(endMatch[2]);
			const start = openStart ?? Math.max(0, Number((end - duration).toFixed(3)));
			if (Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(duration)) {
				out.push({ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), duration: Number(duration.toFixed(3)) });
			}
			openStart = null;
		}
	}
	if (openStart !== null && Number.isFinite(openStart) && fallbackDurationSec && fallbackDurationSec > openStart) {
		out.push({
			start: Number(openStart.toFixed(3)),
			end: Number(fallbackDurationSec.toFixed(3)),
			duration: Number((fallbackDurationSec - openStart).toFixed(3)),
		});
	}
	return out;
}
