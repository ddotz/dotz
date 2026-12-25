import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { WordTiming } from "./audio-studio.ts";
import type { OverlayPosition } from "./cinema-spec.ts";
import type { ResolvedSubtitleCue, SubtitleStylePreset } from "./subtitle-engine.ts";
import { probeVideoStream } from "./video-assemble.ts";

export type FrameBand = "top" | "upper_mid" | "center" | "lower_third" | "bottom";
export type ColorTemperature = "warm" | "cool" | "neutral";
export type KineticMotionPreset = "gentle_drift" | "bar_wipe" | "word_karaoke" | "spring_pop" | "impact_punch";

export type BandVisualMetrics = {
	meanLuma: number;
	lumaStd: number;
	edgeDensity: number;
	skinRatio: number;
	colorSaliency: number;
	subjectScore: number;
};

export type SampledFrameMetrics = {
	timeSec: number;
	bands: Record<FrameBand, BandVisualMetrics>;
	meanLuma: number;
	dominantHue: number;
	avgSaturation: number;
	colorTemp: ColorTemperature;
	motionEnergy: number;
};

export type WindowVisualSummary = {
	sampleCount: number;
	bands: Record<FrameBand, BandVisualMetrics>;
	meanLuma: number;
	dominantHue: number;
	avgSaturation: number;
	colorTemp: ColorTemperature;
	motionEnergy: number;
	peakMotionEnergy: number;
};

export type FrameDirectedCue = ResolvedSubtitleCue & {
	resolvedBand: FrameBand;
	motionPreset: KineticMotionPreset;
	textColor: string;
	accentColor: string;
	strokeColor: string;
	strokeWidth: number;
	backdropMode: "none" | "pill" | "bar" | "lower_third" | "scrim";
	backdropFill: string;
	barColor: string;
	bandLuma: number;
	bandBusy: number;
	motionEnergy: number;
	wordTimings?: WordTiming[];
	directionReason: string;
};

const BAND_RANGES: Record<FrameBand, [number, number]> = {
	top: [0.11, 0.25],
	upper_mid: [0.25, 0.42],
	center: [0.42, 0.58],
	lower_third: [0.62, 0.76],
	bottom: [0.7, 0.84],
};

function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
	const rn = r / 255;
	const gn = g / 255;
	const bn = b / 255;
	const max = Math.max(rn, gn, bn);
	const min = Math.min(rn, gn, bn);
	const d = max - min;
	let h = 0;
	if (d > 1e-5) {
		if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
		else if (max === gn) h = ((bn - rn) / d + 2) * 60;
		else h = ((rn - gn) / d + 4) * 60;
	}
	return { h, s: max > 1e-5 ? d / max : 0, v: max };
}

function isSkinPixel(r: number, g: number, b: number): boolean {
	if (r < 65 || g < 35 || b < 20) return false;
	const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
	const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
	return cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173 && r > g && r > b;
}

function analyzeSingleRgbFrame(
	frame: Uint8Array,
	prevFrame: Uint8Array | null,
	w: number,
	h: number,
	timeSec: number,
): SampledFrameMetrics {
	const luma = new Float32Array(w * h);
	let globalLumaSum = 0;
	let satSum = 0;
	let warmVotes = 0;
	let coolVotes = 0;
	const hueBins = new Float32Array(12);
	let motionSum = 0;

	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const p = y * w + x;
			const o = p * 3;
			const r = frame[o]!;
			const g = frame[o + 1]!;
			const b = frame[o + 2]!;
			const yVal = 0.299 * r + 0.587 * g + 0.114 * b;
			luma[p] = yVal;
			globalLumaSum += yVal;

			const hsv = rgbToHsv(r, g, b);
			satSum += hsv.s;
			if (hsv.s > 0.18 && hsv.v > 0.15) {
				const bin = Math.min(11, Math.floor(hsv.h / 30));
				hueBins[bin] = (hueBins[bin] ?? 0) + hsv.s;
				if (hsv.h < 70 || hsv.h >= 310) warmVotes += hsv.s;
				else if (hsv.h >= 150 && hsv.h < 275) coolVotes += hsv.s;
			}
			if (prevFrame) {
				motionSum +=
					Math.abs(r - prevFrame[o]!) +
					Math.abs(g - prevFrame[o + 1]!) +
					Math.abs(b - prevFrame[o + 2]!);
			}
		}
	}

	let bestBin = 0;
	let bestWeight = -1;
	for (let i = 0; i < 12; i++) {
		if ((hueBins[i] ?? 0) > bestWeight) {
			bestWeight = hueBins[i] ?? 0;
			bestBin = i;
		}
	}
	const dominantHue = bestBin * 30 + 15;
	const avgSaturation = satSum / Math.max(1, w * h);
	const colorTemp: ColorTemperature =
		warmVotes > coolVotes * 1.25 && warmVotes > w * h * 0.02
			? "warm"
			: coolVotes > warmVotes * 1.25 && coolVotes > w * h * 0.02
				? "cool"
				: "neutral";

	let borderR = 0;
	let borderG = 0;
	let borderB = 0;
	let borderCount = 0;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			if (y > 2 && y < h - 3 && x > 2 && x < w - 3) continue;
			const o = (y * w + x) * 3;
			borderR += frame[o]!;
			borderG += frame[o + 1]!;
			borderB += frame[o + 2]!;
			borderCount++;
		}
	}
	const bgR = borderR / Math.max(1, borderCount);
	const bgG = borderG / Math.max(1, borderCount);
	const bgB = borderB / Math.max(1, borderCount);

	const bands = {} as Record<FrameBand, BandVisualMetrics>;
	const xStart = Math.max(1, Math.floor(w * 0.08));
	const xEnd = Math.min(w - 2, Math.ceil(w * 0.92));

	for (const [bandKey, [r0, r1]] of Object.entries(BAND_RANGES) as Array<[FrameBand, [number, number]]>) {
		const yStart = Math.max(1, Math.floor(h * r0));
		const yEnd = Math.min(h - 2, Math.max(yStart + 1, Math.ceil(h * r1)));
		let sum = 0;
		let sqSum = 0;
		let edgeSum = 0;
		let skinCount = 0;
		let salSum = 0;
		let count = 0;
		for (let y = yStart; y < yEnd; y++) {
			for (let x = xStart; x < xEnd; x++) {
				const p = y * w + x;
				const v = luma[p]!;
				sum += v;
				sqSum += v * v;
				const gx = Math.abs(luma[p + 1]! - luma[p - 1]!);
				const gy = Math.abs(luma[p + w]! - luma[p - w]!);
				edgeSum += Math.min(1, (gx + gy) / 140);
				const o = p * 3;
				const r = frame[o]!;
				const g = frame[o + 1]!;
				const b = frame[o + 2]!;
				if (isSkinPixel(r, g, b)) skinCount++;
				const dist = (Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB)) / (255 * 1.8);
				salSum += Math.min(1, dist);
				count++;
			}
		}
		const n = Math.max(1, count);
		const mean = sum / n;
		const variance = Math.max(0, sqSum / n - mean * mean);
		const edgeDensity = Number((edgeSum / n).toFixed(3));
		const skinRatio = Number((skinCount / n).toFixed(3));
		const colorSaliency = Number((salSum / n).toFixed(3));
		const subjectScore = Number((skinRatio * 1.8 + colorSaliency * 1.35 + edgeDensity * 1.1).toFixed(3));
		bands[bandKey] = {
			meanLuma: Math.round(mean),
			lumaStd: Math.round(Math.sqrt(variance)),
			edgeDensity,
			skinRatio,
			colorSaliency,
			subjectScore,
		};
	}

	const motionEnergy = prevFrame ? Number(Math.min(1, motionSum / (w * h * 3 * 55)).toFixed(3)) : 0;
	return {
		timeSec: Number(timeSec.toFixed(2)),
		bands,
		meanLuma: Math.round(globalLumaSum / Math.max(1, w * h)),
		dominantHue,
		avgSaturation: Number(avgSaturation.toFixed(3)),
		colorTemp,
		motionEnergy,
	};
}

export function analyzeClipFrames(
	videoPath: string,
	opts?: { sampleFps?: number },
): SampledFrameMetrics[] {
	const abs = resolve(videoPath);
	if (!existsSync(abs)) return [];
	let info;
	try {
		info = probeVideoStream(abs);
	} catch (err) {
		void err;
		return [];
	}
	const isVertical = info.height > info.width;
	const sw = isVertical ? 68 : 120;
	const sh = isVertical ? 120 : 68;
	const fps = Math.max(0.5, Math.min(4, opts?.sampleFps ?? 2));

	const proc = Bun.spawnSync(
		[
			"ffmpeg",
			"-v",
			"error",
			"-i",
			abs,
			"-vf",
			`fps=${fps},scale=${sw}:${sh}:flags=bilinear`,
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgb24",
			"pipe:1",
		],
		{ stdout: "pipe", stderr: "pipe", timeout: 25_000 },
	);
	if (proc.exitCode !== 0 || !proc.stdout) return [];
	const buf = new Uint8Array(proc.stdout);
	const frameBytes = sw * sh * 3;
	const frameCount = Math.floor(buf.byteLength / frameBytes);
	const out: SampledFrameMetrics[] = [];
	let prev: Uint8Array | null = null;
	for (let i = 0; i < frameCount; i++) {
		const slice = buf.subarray(i * frameBytes, (i + 1) * frameBytes);
		out.push(analyzeSingleRgbFrame(slice, prev, sw, sh, i / fps));
		prev = slice;
	}
	return out;
}

export function summarizeWindowMetrics(
	frames: SampledFrameMetrics[],
	startSec: number,
	endSec: number,
): WindowVisualSummary | null {
	if (frames.length === 0) return null;
	const inWindow = frames.filter(f => f.timeSec >= startSec - 0.35 && f.timeSec <= endSec + 0.35);
	const chosen = inWindow.length > 0 ? inWindow : [frames[Math.min(frames.length - 1, Math.max(0, Math.round(startSec * 2)))]!];
	const n = chosen.length;
	const bands = {} as Record<FrameBand, BandVisualMetrics>;
	for (const key of Object.keys(BAND_RANGES) as FrameBand[]) {
		let luma = 0;
		let std = 0;
		let edge = 0;
		let skin = 0;
		let sal = 0;
		let subj = 0;
		for (const f of chosen) {
			luma += f.bands[key].meanLuma;
			std += f.bands[key].lumaStd;
			edge += f.bands[key].edgeDensity;
			skin += f.bands[key].skinRatio;
			sal += f.bands[key].colorSaliency;
			subj += f.bands[key].subjectScore;
		}
		bands[key] = {
			meanLuma: Math.round(luma / n),
			lumaStd: Math.round(std / n),
			edgeDensity: Number((edge / n).toFixed(3)),
			skinRatio: Number((skin / n).toFixed(3)),
			colorSaliency: Number((sal / n).toFixed(3)),
			subjectScore: Number((subj / n).toFixed(3)),
		};
	}

	let warmCount = 0;
	let coolCount = 0;
	let motionSum = 0;
	let motionCount = 0;
	let peakMotion = 0;
	let globalLuma = 0;
	let sat = 0;
	for (const f of chosen) {
		if (f.colorTemp === "warm") warmCount++;
		else if (f.colorTemp === "cool") coolCount++;
		if (f.timeSec > 0 || chosen.length === 1) {
			motionSum += f.motionEnergy;
			motionCount++;
		}
		if (f.motionEnergy > peakMotion) peakMotion = f.motionEnergy;
		globalLuma += f.meanLuma;
		sat += f.avgSaturation;
	}
	const mid = chosen[Math.floor(n / 2)]!;
	return {
		sampleCount: n,
		bands,
		meanLuma: Math.round(globalLuma / n),
		dominantHue: mid.dominantHue,
		avgSaturation: Number((sat / n).toFixed(3)),
		colorTemp: warmCount > coolCount ? "warm" : coolCount > warmCount ? "cool" : "neutral",
		motionEnergy: Number((motionSum / Math.max(1, motionCount)).toFixed(3)),
		peakMotionEnergy: Number(peakMotion.toFixed(3)),
	};
}

function positionToDefaultBand(pos: OverlayPosition): FrameBand {
	if (pos === "top") return "top";
	if (pos === "center") return "center";
	if (pos === "lower_third") return "lower_third";
	return "bottom";
}

function pickOptimalBand(
	cue: ResolvedSubtitleCue,
	summary: WindowVisualSummary | null,
	allowAutoPlace: boolean,
): { band: FrameBand; moved: boolean } {
	const preferred = positionToDefaultBand(cue.position);
	if (!summary || !allowAutoPlace) return { band: preferred, moved: false };

	const candidates: FrameBand[] =
		cue.role === "hook" || cue.intensity === "punch"
			? ["center", "upper_mid", "lower_third", "bottom", "top"]
			: cue.position === "top"
				? ["top", "upper_mid", "bottom"]
				: ["bottom", "lower_third", "top", "upper_mid"];

	let bestBand = preferred;
	let bestScore = -Infinity;
	for (const b of candidates) {
		const m = summary.bands[b];
		const prefBonus = b === preferred ? 0.22 : 0;
		const subjectPenalty = m.subjectScore * 1.15 + (m.lumaStd / 255) * 0.35;
		const score = 1.0 + prefBonus - subjectPenalty;
		if (score > bestScore) {
			bestScore = score;
			bestBand = b;
		}
	}
	return { band: bestBand, moved: bestBand !== preferred };
}

function pickHarmonizedAccent(temp: ColorTemperature, bandLuma: number, style: SubtitleStylePreset): string {
	if (style === "news_lower_third") return "#5EEAD4";
	if (bandLuma > 175) {
		if (temp === "warm") return "#D946EF";
		if (temp === "cool") return "#EA580C";
		return "#E11D48";
	}
	if (temp === "cool") return "#FFD166";
	if (temp === "warm") return style === "variety_pop" ? "#FFF066" : "#7CF3E0";
	return style === "cinema_clean" ? "#F4D078" : "#FFE600";
}

function pickAdaptiveMotion(
	cue: ResolvedSubtitleCue,
	motionEnergy: number,
): KineticMotionPreset {
	if (cue.intensity === "whisper") return "gentle_drift";
	if (cue.style === "news_lower_third" || cue.style === "editorial_bar") return "bar_wipe";
	if (cue.intensity === "punch" || cue.role === "hook" || cue.role === "sfx_text") return "impact_punch";
	if (cue.intensity === "emphasis" || motionEnergy >= 0.14) return "spring_pop";
	if (cue.style === "cinema_clean" || cue.style === "minimal_vlog") {
		return motionEnergy < 0.08 ? "gentle_drift" : "word_karaoke";
	}
	return "word_karaoke";
}

export function directCueFromFrames(
	cue: ResolvedSubtitleCue,
	summary: WindowVisualSummary | null,
	opts?: { allowAutoPlace?: boolean },
): FrameDirectedCue {
	const allowAutoPlace = opts?.allowAutoPlace !== false;
	const { band, moved } = pickOptimalBand(cue, summary, allowAutoPlace);
	const bm: BandVisualMetrics = summary?.bands[band] ?? {
		meanLuma: 110,
		lumaStd: 28,
		edgeDensity: 0.15,
		skinRatio: 0,
		colorSaliency: 0.15,
		subjectScore: 0.35,
	};
	const temp: ColorTemperature = summary?.colorTemp ?? "neutral";
	const motion = summary?.motionEnergy ?? 0.08;

	const isBrightBg = bm.meanLuma >= 172;
	const isDarkBg = bm.meanLuma <= 82;
	const isBusyBg = bm.edgeDensity >= 0.24 || bm.lumaStd >= 48;

	let backdropMode: FrameDirectedCue["backdropMode"] =
		cue.style === "news_lower_third"
			? "lower_third"
			: cue.style === "editorial_bar"
				? "bar"
				: cue.style === "minimal_vlog" || (cue.style === "variety_pop" && cue.intensity === "punch")
					? "pill"
					: "none";

	if (isBusyBg && backdropMode === "none" && cue.style !== "shorts_kinetic") {
		backdropMode = "scrim";
	}
	if (isBrightBg && backdropMode === "none" && (cue.style === "cinema_clean" || cue.style === "minimal_vlog")) {
		backdropMode = "pill";
	}

	const useDarkInk = isBrightBg && backdropMode === "none" && cue.style === "cinema_clean";
	const textColor = useDarkInk ? "#111319" : "#FFFFFF";
	const accentColor = cue.accentColor || pickHarmonizedAccent(temp, backdropMode === "none" ? bm.meanLuma : 40, cue.style);
	const strokeColor = useDarkInk ? "rgba(255,255,255,0.85)" : "#0B0D14";

	let baseStroke =
		cue.style === "variety_pop"
			? 11
			: cue.style === "shorts_kinetic"
				? 9
				: cue.style === "cinema_clean"
					? 3.5
					: cue.style === "news_lower_third"
						? 0
						: 3;
	if (isBrightBg && backdropMode === "none") baseStroke = Math.max(baseStroke, 7);
	if (isBusyBg && backdropMode === "none") baseStroke += 2;
	if (isDarkBg && cue.style === "cinema_clean") baseStroke = Math.min(baseStroke, 2.5);

	const backdropAlpha = isBrightBg || isBusyBg ? 0.8 : isDarkBg ? 0.52 : 0.68;
	const backdropFill =
		cue.style === "variety_pop" && cue.intensity === "punch"
			? "rgba(255,72,96,0.94)"
			: cue.style === "news_lower_third"
				? `rgba(11,17,27,${Math.max(0.82, backdropAlpha)})`
				: `rgba(12,14,20,${backdropAlpha})`;

	const motionPreset = pickAdaptiveMotion(cue, motion);
	const reasons: string[] = [];
	reasons.push(`구간 ${band}(밝기 ${bm.meanLuma}${isBrightBg ? "·밝음" : isDarkBg ? "·어두움" : ""}${moved ? ", 피사체/얼굴 회피 이동" : ""})`);
	if (isBusyBg) reasons.push(`배경 복잡(${bm.edgeDensity})→대비 보강`);
	reasons.push(`색온도 ${temp}→강조색 ${accentColor}`);
	reasons.push(`모션 ${motion}→${motionPreset}`);

	return {
		...cue,
		resolvedBand: band,
		motionPreset,
		textColor,
		accentColor,
		strokeColor,
		strokeWidth: Number(baseStroke.toFixed(1)),
		backdropMode,
		backdropFill,
		barColor: accentColor,
		bandLuma: bm.meanLuma,
		bandBusy: bm.edgeDensity,
		motionEnergy: motion,
		directionReason: reasons.join(" | "),
	};
}
