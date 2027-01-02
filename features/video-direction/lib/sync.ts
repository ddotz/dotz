import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { buildExtraPath, writeAtomic } from "./store.ts";

export type TimeSegment = {
	startSec: number;
	endSec: number;
	startFrame: number;
	endFrame: number;
};

export type SubtitleCue = {
	index: number;
	startSec: number;
	endSec: number;
	startFrame: number;
	endFrame: number;
	text: string;
};

export type SuggestedSfxCue = {
	frame: number;
	timeSec: number;
	preset: string;
	reason: string;
	gainDb: number;
};

export type SyncAnalysisResult = {
	ok: true;
	inputPath: string;
	durationSec: number;
	fps: number;
	bpm: number | null;
	onsetsSec: number[];
	onsetFrames: number[];
	beatsSec: number[];
	beatFrames: number[];
	speechSegments: TimeSegment[];
	silenceSegments: TimeSegment[];
	energyCurve: number[];
	energyCurveHz: number;
	subtitleCues?: SubtitleCue[];
	suggestedCues: SuggestedSfxCue[];
	outPath?: string;
	truncated?: boolean;
	syncNote: string;
};

export type RunSyncOptions = {
	fps?: number;
	outPath?: string;
	subtitlesPath?: string;
	minGapSec?: number;
	maxDurationSec?: number;
};

const SAMPLE_RATE = 16_000;
const HOP_SAMPLES = 160;
const HOP_RATE = SAMPLE_RATE / HOP_SAMPLES;
const DEFAULT_MAX_DURATION_SEC = 1200;
const STDOUT_CURVE_MAX = 180;

function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

function timeToFrame(sec: number, fps: number): number {
	return Math.max(0, Math.round(sec * fps));
}

function parseTimestamp(raw: string): number {
	const cleaned = raw.trim().replace(",", ".");
	const parts = cleaned.split(":").map(Number);
	if (parts.some(p => !Number.isFinite(p))) return Number.NaN;
	if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
	if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
	if (parts.length === 1) return parts[0]!;
	return Number.NaN;
}

export function parseSubtitles(rawText: string, ext: string, fps: number): SubtitleCue[] {
	const lower = ext.toLowerCase();
	if (lower === ".json") {
		const parsed = JSON.parse(rawText) as unknown;
		const list = Array.isArray(parsed)
			? parsed
			: parsed && typeof parsed === "object"
				? ((parsed as Record<string, unknown>).cues ?? (parsed as Record<string, unknown>).segments)
				: null;
		if (!Array.isArray(list)) {
			throw new Error("자막 JSON은 배열이거나 { cues | segments } 형태여야 해요");
		}
		const cues: SubtitleCue[] = [];
		for (let i = 0; i < list.length; i++) {
			const item = list[i] as Record<string, unknown>;
			const start = Number(item.startSec ?? item.start ?? 0);
			const end = Number(item.endSec ?? item.end ?? start);
			const text = String(item.text ?? "").trim();
			if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || !text) continue;
			cues.push({
				index: cues.length + 1,
				startSec: round3(start),
				endSec: round3(end),
				startFrame: timeToFrame(start, fps),
				endFrame: timeToFrame(end, fps),
				text,
			});
		}
		return cues;
	}

	const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	const blocks = normalized.split(/\n{2,}/);
	const cues: SubtitleCue[] = [];
	const rangeRe = /(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})/;

	for (const block of blocks) {
		const lines = block
			.split("\n")
			.map(l => l.trim())
			.filter(Boolean);
		if (lines.length === 0) continue;
		const tsIdx = lines.findIndex(l => rangeRe.test(l));
		if (tsIdx < 0) continue;
		const match = rangeRe.exec(lines[tsIdx]!);
		if (!match) continue;
		const start = parseTimestamp(match[1]!);
		const end = parseTimestamp(match[2]!);
		const text = lines
			.slice(tsIdx + 1)
			.join(" ")
			.replace(/<[^>]+>/g, "")
			.trim();
		if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || !text) continue;
		cues.push({
			index: cues.length + 1,
			startSec: round3(start),
			endSec: round3(end),
			startFrame: timeToFrame(start, fps),
			endFrame: timeToFrame(end, fps),
			text,
		});
	}
	return cues;
}

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
	return sorted[idx]!;
}

function detectOnsets(
	hopRms: readonly number[],
	hopFlux: readonly number[],
	minGapSec: number,
): { onsetsSec: number[]; strengths: number[]; novelty: Float64Array } {
	const n = hopRms.length;
	const novelty = new Float64Array(n);
	if (n < 3) return { onsetsSec: [], strengths: [], novelty };

	let maxRms = 0;
	let maxFlux = 0;
	for (let i = 0; i < n; i++) {
		if (hopRms[i]! > maxRms) maxRms = hopRms[i]!;
		if (hopFlux[i]! > maxFlux) maxFlux = hopFlux[i]!;
	}
	if (maxRms < 1e-4 && maxFlux < 1e-4) return { onsetsSec: [], strengths: [], novelty };

	const rmsInv = maxRms > 1e-6 ? 1 / maxRms : 0;
	const fluxInv = maxFlux > 1e-6 ? 1 / maxFlux : 0;
	let peakNov = 0;
	for (let i = 1; i < n; i++) {
		const dRms = Math.max(0, (hopRms[i]! - hopRms[i - 1]!) * rmsInv);
		const dFlux = Math.max(0, (hopFlux[i]! - hopFlux[i - 1]!) * fluxInv);
		const val = dRms * 0.55 + dFlux * 0.45;
		novelty[i] = val;
		if (val > peakNov) peakNov = val;
	}
	if (peakNov < 0.02) return { onsetsSec: [], strengths: [], novelty };

	const win = 15;
	const prefixSum = new Float64Array(n + 1);
	const prefixSq = new Float64Array(n + 1);
	for (let i = 0; i < n; i++) {
		const v = novelty[i]!;
		prefixSum[i + 1] = prefixSum[i]! + v;
		prefixSq[i + 1] = prefixSq[i]! + v * v;
	}

	const globalFloor = Math.max(0.035, peakNov * 0.14);
	const minGapHops = Math.max(1, Math.round(minGapSec * HOP_RATE));
	const candidates: { idx: number; strength: number }[] = [];

	for (let i = 1; i < n - 1; i++) {
		const v = novelty[i]!;
		if (v < globalFloor) continue;
		if (v < novelty[i - 1]! || v < novelty[i + 1]!) continue;
		const lo = Math.max(0, i - win);
		const hi = Math.min(n, i + win + 1);
		const count = hi - lo;
		const mean = (prefixSum[hi]! - prefixSum[lo]!) / count;
		const variance = Math.max(0, (prefixSq[hi]! - prefixSq[lo]!) / count - mean * mean);
		const std = Math.sqrt(variance);
		const thresh = Math.max(globalFloor, mean + 1.3 * std);
		if (v > thresh) {
			candidates.push({ idx: i, strength: v / peakNov });
		}
	}

	const picked: { idx: number; strength: number }[] = [];
	for (const c of candidates) {
		const prev = picked[picked.length - 1];
		if (!prev || c.idx - prev.idx >= minGapHops) {
			picked.push(c);
		} else if (c.strength > prev.strength) {
			picked[picked.length - 1] = c;
		}
	}

	return {
		onsetsSec: picked.map(p => round3(p.idx / HOP_RATE)),
		strengths: picked.map(p => round3(p.strength)),
		novelty,
	};
}

function estimateBpmAndBeats(
	novelty: Float64Array,
	onsetsSec: readonly number[],
	durationSec: number,
	fps: number,
): { bpm: number | null; beatsSec: number[]; beatFrames: number[] } {
	const n = novelty.length;
	if (onsetsSec.length < 4 || durationSec < 2.0 || n < 120) {
		return { bpm: null, beatsSec: [], beatFrames: [] };
	}

	let energy0 = 0;
	for (let i = 0; i < n; i++) energy0 += novelty[i]! * novelty[i]!;
	if (energy0 <= 1e-9) return { bpm: null, beatsSec: [], beatFrames: [] };

	const minLag = Math.floor((60 / 180) * HOP_RATE);
	const maxLag = Math.ceil((60 / 60) * HOP_RATE);
	let bestLag = -1;
	let bestWeighted = -1;
	let bestRaw = 0;
	let rawSum = 0;
	let lagCount = 0;

	for (let lag = minLag; lag <= maxLag && lag < n; lag++) {
		let sum = 0;
		const limit = n - lag;
		for (let i = 0; i < limit; i++) {
			sum += novelty[i]! * novelty[i + lag]!;
		}
		const norm = sum / energy0;
		rawSum += norm;
		lagCount++;
		const bpmCand = (60 * HOP_RATE) / lag;
		const prior = 0.85 + 0.15 * Math.exp(-Math.pow((bpmCand - 115) / 48, 2));
		const weighted = norm * prior;
		if (weighted > bestWeighted) {
			bestWeighted = weighted;
			bestRaw = norm;
			bestLag = lag;
		}
	}

	const meanRaw = lagCount > 0 ? rawSum / lagCount : 0;
	if (bestLag < 0 || bestRaw < 0.18 || (meanRaw > 0 && bestRaw / meanRaw < 1.8)) {
		return { bpm: null, beatsSec: [], beatFrames: [] };
	}

	let bestPhase = 0;
	let bestPhaseScore = -1;
	for (let phase = 0; phase < bestLag; phase++) {
		let score = 0;
		for (let i = phase; i < n; i += bestLag) {
			score += novelty[i]!;
			if (i > 0) score += novelty[i - 1]! * 0.5;
			if (i + 1 < n) score += novelty[i + 1]! * 0.5;
		}
		if (score > bestPhaseScore) {
			bestPhaseScore = score;
			bestPhase = phase;
		}
	}

	const periodSec = bestLag / HOP_RATE;
	const bpm = Math.round(((60 / periodSec) * 10)) / 10;
	if (bpm < 60 || bpm > 180) return { bpm: null, beatsSec: [], beatFrames: [] };

	const beatsSec: number[] = [];
	const beatFrames: number[] = [];
	for (let t = bestPhase / HOP_RATE; t <= durationSec + 1e-6; t += periodSec) {
		const rounded = round3(t);
		beatsSec.push(rounded);
		beatFrames.push(timeToFrame(rounded, fps));
	}
	return { bpm, beatsSec, beatFrames };
}

function segmentSpeechAndSilence(
	hopRms: readonly number[],
	durationSec: number,
	fps: number,
): { speechSegments: TimeSegment[]; silenceSegments: TimeSegment[] } {
	const n = hopRms.length;
	if (n === 0 || durationSec <= 0) return { speechSegments: [], silenceSegments: [] };

	const sorted = [...hopRms].sort((a, b) => a - b);
	const p15 = percentile(sorted, 0.15);
	const p85 = percentile(sorted, 0.85);
	const peak = sorted[sorted.length - 1] ?? 0;

	if (peak < 0.005) {
		return {
			speechSegments: [],
			silenceSegments: [
				{ startSec: 0, endSec: round3(durationSec), startFrame: 0, endFrame: timeToFrame(durationSec, fps) },
			],
		};
	}

	const thresh = Math.min(peak * 0.45, Math.max(0.01, p15 + (p85 - p15) * 0.22));
	const active = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		active[i] = hopRms[i]! >= thresh ? 1 : 0;
	}

	const bridgeHops = 14;
	let gapStart = -1;
	for (let i = 0; i < n; i++) {
		if (active[i] === 0) {
			if (gapStart < 0) gapStart = i;
		} else if (gapStart >= 0) {
			if (i - gapStart <= bridgeHops && gapStart > 0) {
				for (let j = gapStart; j < i; j++) active[j] = 1;
			}
			gapStart = -1;
		}
	}

	const speechRaw: { start: number; end: number }[] = [];
	let segStart = -1;
	for (let i = 0; i <= n; i++) {
		const isOn = i < n && active[i] === 1;
		if (isOn && segStart < 0) {
			segStart = i;
		} else if (!isOn && segStart >= 0) {
			const sSec = segStart / HOP_RATE;
			const eSec = Math.min(durationSec, i / HOP_RATE);
			if (eSec - sSec >= 0.1) speechRaw.push({ start: sSec, end: eSec });
			segStart = -1;
		}
	}

	const speechSegments: TimeSegment[] = speechRaw.map(s => ({
		startSec: round3(s.start),
		endSec: round3(s.end),
		startFrame: timeToFrame(s.start, fps),
		endFrame: timeToFrame(s.end, fps),
	}));

	const silenceSegments: TimeSegment[] = [];
	let cursor = 0;
	for (const seg of speechSegments) {
		if (seg.startSec - cursor >= 0.15) {
			silenceSegments.push({
				startSec: round3(cursor),
				endSec: seg.startSec,
				startFrame: timeToFrame(cursor, fps),
				endFrame: seg.startFrame,
			});
		}
		cursor = Math.max(cursor, seg.endSec);
	}
	if (durationSec - cursor >= 0.15) {
		silenceSegments.push({
			startSec: round3(cursor),
			endSec: round3(durationSec),
			startFrame: timeToFrame(cursor, fps),
			endFrame: timeToFrame(durationSec, fps),
		});
	}

	return { speechSegments, silenceSegments };
}

function buildFrameEnergyCurve(hopRms: readonly number[], durationSec: number, fps: number): number[] {
	const totalFrames = Math.max(1, Math.ceil(durationSec * fps));
	const raw = new Float64Array(totalFrames);
	let maxVal = 0;
	for (let f = 0; f < totalFrames; f++) {
		const startHop = Math.floor((f / fps) * HOP_RATE);
		const endHop = Math.min(hopRms.length, Math.max(startHop + 1, Math.ceil(((f + 1) / fps) * HOP_RATE)));
		let sum = 0;
		let count = 0;
		for (let h = startHop; h < endHop; h++) {
			sum += hopRms[h]!;
			count++;
		}
		const val = count > 0 ? sum / count : 0;
		raw[f] = val;
		if (val > maxVal) maxVal = val;
	}
	if (maxVal <= 1e-6) return Array.from({ length: totalFrames }, () => 0);
	const out: number[] = new Array(totalFrames);
	for (let f = 0; f < totalFrames; f++) {
		out[f] = round3(raw[f]! / maxVal);
	}
	return out;
}

export function downsampleEnergyCurve(curve: readonly number[], durationSec: number, fps: number, maxSamples = STDOUT_CURVE_MAX): {
	curve: number[];
	hz: number;
} {
	if (curve.length <= maxSamples) {
		return { curve: [...curve], hz: round3(fps) };
	}
	const out: number[] = new Array(maxSamples);
	const step = curve.length / maxSamples;
	for (let i = 0; i < maxSamples; i++) {
		const lo = Math.floor(i * step);
		const hi = Math.min(curve.length, Math.max(lo + 1, Math.floor((i + 1) * step)));
		let peak = 0;
		for (let j = lo; j < hi; j++) {
			if (curve[j]! > peak) peak = curve[j]!;
		}
		out[i] = round3(peak);
	}
	const hz = durationSec > 0 ? round3(maxSamples / durationSec) : round3(fps);
	return { curve: out, hz };
}

function classifySubtitleCue(text: string): { preset: string; reason: string; gainDb: number } | null {
	if (/충격|폭락|폭등|경고|주의|금지|폭발|위험|결국|드디어/.test(text)) {
		return { preset: "impact", reason: `강조 키워드("${text.slice(0, 18)}")`, gainDb: -8 };
	}
	if (/[!?]|핵심|정답|비밀|포인트|꿀팁|중요/.test(text)) {
		return { preset: "ding_bright", reason: `핵심/감탄 자막("${text.slice(0, 18)}")`, gainDb: -10 };
	}
	if (/\d+\s*(%|원|달러|억|만|배|초|위|개|명)/.test(text)) {
		return { preset: "pop", reason: `수치 강조("${text.slice(0, 18)}")`, gainDb: -10 };
	}
	if (/하지만|반면|그런데|결론|요약|다음|첫째|둘째|셋째|1\.|2\.|3\./.test(text)) {
		return { preset: "whoosh", reason: `장면/논점 전환("${text.slice(0, 18)}")`, gainDb: -11 };
	}
	return null;
}

function buildSuggestedCues(
	onsetsSec: readonly number[],
	strengths: readonly number[],
	speechSegments: readonly TimeSegment[],
	subtitleCues: readonly SubtitleCue[] | undefined,
	fps: number,
): SuggestedSfxCue[] {
	const raw: (SuggestedSfxCue & { priority: number })[] = [];

	if (subtitleCues) {
		for (let i = 0; i < subtitleCues.length; i++) {
			const cue = subtitleCues[i]!;
			const hit = classifySubtitleCue(cue.text);
			if (hit) {
				raw.push({
					timeSec: cue.startSec,
					frame: cue.startFrame,
					preset: hit.preset,
					reason: hit.reason,
					gainDb: hit.gainDb,
					priority: 3,
				});
			} else if (i === 0 || cue.startSec - subtitleCues[i - 1]!.endSec >= 0.8) {
				raw.push({
					timeSec: cue.startSec,
					frame: cue.startFrame,
					preset: "click_soft",
					reason: `자막 구간 진입(#${cue.index})`,
					gainDb: -14,
					priority: 1,
				});
			}
		}
	}

	for (let i = 0; i < speechSegments.length; i++) {
		const seg = speechSegments[i]!;
		const prevEnd = i > 0 ? speechSegments[i - 1]!.endSec : -2;
		if (seg.startSec - prevEnd >= 0.65) {
			raw.push({
				timeSec: seg.startSec,
				frame: seg.startFrame,
				preset: i === 0 ? "pop" : "swish",
				reason: i === 0 ? "오프닝 발화 진입" : "무음 후 발화 재개",
				gainDb: -12,
				priority: 2,
			});
		}
	}

	for (let i = 0; i < onsetsSec.length; i++) {
		const strength = strengths[i] ?? 0;
		if (strength < 0.62) continue;
		const t = onsetsSec[i]!;
		raw.push({
			timeSec: t,
			frame: timeToFrame(t, fps),
			preset: strength >= 0.85 ? "impact" : "whoosh",
			reason: strength >= 0.85 ? `강한 온셋 피크(${strength.toFixed(2)})` : `리듬 전환 온셋(${strength.toFixed(2)})`,
			gainDb: strength >= 0.85 ? -9 : -12,
			priority: strength >= 0.85 ? 2.5 : 1.5,
		});
	}

	raw.sort((a, b) => (a.timeSec !== b.timeSec ? a.timeSec - b.timeSec : b.priority - a.priority));

	const selected: (SuggestedSfxCue & { priority: number })[] = [];
	const minSpacingSec = 0.85;
	for (const item of raw) {
		const prev = selected[selected.length - 1];
		if (!prev || item.timeSec - prev.timeSec >= minSpacingSec) {
			selected.push(item);
		} else if (item.priority > prev.priority) {
			selected[selected.length - 1] = item;
		}
	}

	return selected.map(({ priority: _p, ...cue }) => cue);
}

export function analyzePcmFeatures(
	hopRms: readonly number[],
	hopFlux: readonly number[],
	opts: {
		inputPath: string;
		fps: number;
		minGapSec: number;
		subtitleCues?: SubtitleCue[];
		truncated?: boolean;
	},
): { full: SyncAnalysisResult; compact: SyncAnalysisResult } {
	const durationSec = round3(hopRms.length / HOP_RATE);
	const { onsetsSec, strengths, novelty } = detectOnsets(hopRms, hopFlux, opts.minGapSec);
	const onsetFrames = onsetsSec.map(t => timeToFrame(t, opts.fps));
	const { bpm, beatsSec, beatFrames } = estimateBpmAndBeats(novelty, onsetsSec, durationSec, opts.fps);
	const { speechSegments, silenceSegments } = segmentSpeechAndSilence(hopRms, durationSec, opts.fps);
	const fullCurve = buildFrameEnergyCurve(hopRms, durationSec, opts.fps);
	const down = downsampleEnergyCurve(fullCurve, durationSec, opts.fps);
	const suggestedCues = buildSuggestedCues(onsetsSec, strengths, speechSegments, opts.subtitleCues, opts.fps);

	const base = {
		ok: true as const,
		inputPath: opts.inputPath,
		durationSec,
		fps: opts.fps,
		bpm,
		onsetsSec,
		onsetFrames,
		beatsSec,
		beatFrames,
		speechSegments,
		silenceSegments,
		...(opts.subtitleCues ? { subtitleCues: opts.subtitleCues } : {}),
		suggestedCues,
		...(opts.truncated ? { truncated: true } : {}),
		syncNote: "비주얼 임팩트는 오디오보다 0~1프레임 선행 정렬 권장 (frame = Math.max(0, Math.round(t * fps)))",
	};

	return {
		full: { ...base, energyCurve: fullCurve, energyCurveHz: round3(opts.fps) },
		compact: { ...base, energyCurve: down.curve, energyCurveHz: down.hz },
	};
}

export async function runAudioSync(inputPath: string, opts: RunSyncOptions = {}): Promise<SyncAnalysisResult> {
	const absInput = resolve(inputPath);
	if (!existsSync(absInput)) {
		throw new Error(`입력 오디오/영상 파일을 찾을 수 없어요: ${absInput}`);
	}
	const fps = opts.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
		throw new Error(`유효하지 않은 --fps 값이에요: ${fps}`);
	}
	const minGapSec = opts.minGapSec ?? 0.18;
	if (!Number.isFinite(minGapSec) || minGapSec <= 0 || minGapSec > 10) {
		throw new Error(`유효하지 않은 --min-gap 값이에요: ${minGapSec}`);
	}
	const maxDurationSec = opts.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC;

	let subtitleCues: SubtitleCue[] | undefined;
	if (opts.subtitlesPath) {
		const absSub = resolve(opts.subtitlesPath);
		if (!existsSync(absSub)) {
			throw new Error(`자막 파일을 찾을 수 없어요: ${absSub}`);
		}
		subtitleCues = parseSubtitles(readFileSync(absSub, "utf8"), extname(absSub), fps);
	}

	const extraPath = buildExtraPath();
	if (!Bun.which("ffmpeg", { PATH: extraPath })) {
		throw new Error("ffmpeg를 찾을 수 없어요 (brew install ffmpeg)");
	}

	const maxHops = Math.max(1, Math.ceil(maxDurationSec * HOP_RATE));
	const hopRms: number[] = [];
	const hopFlux: number[] = [];
	let truncated = false;

	const proc = Bun.spawn(
		[
			"ffmpeg",
			"-nostdin",
			"-hide_banner",
			"-loglevel",
			"error",
			"-i",
			absInput,
			"-vn",
			"-ac",
			"1",
			"-ar",
			String(SAMPLE_RATE),
			"-f",
			"f32le",
			"pipe:1",
		],
		{
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PATH: extraPath },
			timeout: 120_000,
			killSignal: "SIGTERM",
		},
	);

	const stderrPromise = new Response(proc.stderr).text();
	const reader = proc.stdout.getReader();

	let byteRem = new Uint8Array(0);
	let hopCount = 0;
	let hopSumSq = 0;
	let hopSumDiff = 0;
	let prevSample = 0;
	let hasPrev = false;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;

			let buf: Uint8Array;
			if (byteRem.byteLength > 0) {
				buf = new Uint8Array(byteRem.byteLength + value.byteLength);
				buf.set(byteRem, 0);
				buf.set(value, byteRem.byteLength);
			} else {
				buf = value;
			}

			const remLen = buf.byteLength & 3;
			const usableBytes = buf.byteLength - remLen;
			byteRem = remLen > 0 ? buf.slice(usableBytes) : new Uint8Array(0);

			const view = new DataView(buf.buffer, buf.byteOffset, usableBytes);
			const sampleCount = usableBytes >> 2;
			for (let i = 0; i < sampleCount; i++) {
				const s = view.getFloat32(i << 2, true);
				hopSumSq += s * s;
				if (hasPrev) hopSumDiff += Math.abs(s - prevSample);
				prevSample = s;
				hasPrev = true;
				hopCount++;

				if (hopCount === HOP_SAMPLES) {
					hopRms.push(Math.sqrt(hopSumSq / HOP_SAMPLES));
					hopFlux.push(hopSumDiff / HOP_SAMPLES);
					hopCount = 0;
					hopSumSq = 0;
					hopSumDiff = 0;
					if (hopRms.length >= maxHops) {
						truncated = true;
						proc.kill("SIGTERM");
						break;
					}
				}
			}
			if (truncated) break;
		}
		if (!truncated && hopCount > 0) {
			hopRms.push(Math.sqrt(hopSumSq / hopCount));
			hopFlux.push(hopSumDiff / hopCount);
		}
	} finally {
		reader.releaseLock();
	}

	const [exitCode, stderr] = await Promise.all([proc.exited, stderrPromise]);
	if (!truncated && exitCode !== 0) {
		throw new Error(`오디오 디코딩 실패 (exit ${exitCode}): ${stderr.trim() || "오디오 트랙이 없거나 손상됐어요"}`);
	}
	if (hopRms.length === 0) {
		throw new Error("입력 파일에서 오디오 샘플을 추출하지 못했어요 (오디오 트랙 유무를 확인하세요)");
	}

	const { full, compact } = analyzePcmFeatures(hopRms, hopFlux, {
		inputPath: absInput,
		fps,
		minGapSec,
		subtitleCues,
		truncated,
	});

	if (opts.outPath) {
		const absOut = resolve(opts.outPath);
		const outPayload: SyncAnalysisResult = { ...full, outPath: absOut };
		writeAtomic(absOut, `${JSON.stringify(outPayload)}\n`);
		return { ...compact, outPath: absOut };
	}

	return compact;
}
