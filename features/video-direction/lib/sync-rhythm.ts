import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { probeVideoEngines, type ProbeEnginesOptions } from "./engines.ts";
import { buildExtraPath, readStreamBounded, resolveDataDir, resolveRepoRoot } from "./store.ts";
import { round3 } from "./sync-helpers.ts";

export type RhythmBackendId = "builtin-dsp" | "demucs-librosa";
export type RhythmBackendRequest = "auto" | "builtin" | "demucs";
export type RhythmAudioKind = "music" | "speech" | "hybrid";
export type RhythmSectionLabel = "intro" | "verse" | "pre" | "drop" | "bridge" | "outro";
export type LipSyncMouth = "X" | "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H";

export type RhythmSpeechSegment = { startSec: number; endSec: number; startFrame: number; endFrame: number };
export type RhythmSection = { id: string; label: RhythmSectionLabel; startSec: number; endSec: number; startFrame: number; endFrame: number; energy: number; paletteIndex: number };
export type LipSyncCue = { startSec: number; endSec: number; startFrame: number; endFrame: number; mouth: LipSyncMouth };
export type RhythmStemsMeta = { dir: string; drums?: string; bass?: string; vocals?: string; other?: string };

export type RhythmSyncData = {
	version: 1;
	backend: RhythmBackendId;
	audioKind: RhythmAudioKind;
	fps: number;
	durationSec: number;
	totalFrames: number;
	bpm: number | null;
	beatsSec: number[];
	beatFrames: number[];
	downbeatsSec: number[];
	downbeatFrames: number[];
	kickOnsetsSec: number[];
	kickOnsetFrames: number[];
	snareOnsetsSec: number[];
	snareOnsetFrames: number[];
	speechSegments: RhythmSpeechSegment[];
	emphasisCuesSec: number[];
	emphasisCuesFrames: number[];
	sections: RhythmSection[];
	vocalEnvelope: number[];
	lipSyncCues: LipSyncCue[];
	stems?: RhythmStemsMeta;
	warnings?: string[];
};

export type ExtractRhythmOptions = {
	fps?: number;
	backend?: RhythmBackendRequest;
	stemsDir?: string;
	dataDir?: string;
	repoRoot?: string;
	device?: "auto" | "mps" | "cpu";
	model?: string;
	maxDurationSec?: number;
	engineProbeOpts?: ProbeEnginesOptions;
};

const SAMPLE_RATE = 16_000;
const FFT_SIZE = 2048;
const HALF_FFT = FFT_SIZE >> 1;
const RING_MASK = FFT_SIZE - 1;
const DEFAULT_MAX_DURATION_SEC = 1200;
const RHYTHM_SCRIPT_PATH = join(import.meta.dir, "rhythm-audio-analyze.py");
const SECTION_PALETTE: Record<RhythmSectionLabel, number> = { intro: 0, verse: 1, pre: 2, drop: 3, bridge: 2, outro: 0 };

function fft2048(re: Float64Array, im: Float64Array): void {
	for (let i = 1, j = 0; i < FFT_SIZE; i++) {
		let bit = HALF_FFT;
		for (; j & bit; bit >>= 1) j ^= bit;
		j ^= bit;
		if (i < j) {
			const tr = re[i]!; re[i] = re[j]!; re[j] = tr;
			const ti = im[i]!; im[i] = im[j]!; im[j] = ti;
		}
	}
	for (let len = 2; len <= FFT_SIZE; len <<= 1) {
		const ang = (-2 * Math.PI) / len;
		const wLenR = Math.cos(ang);
		const wLenI = Math.sin(ang);
		const half = len >> 1;
		for (let i = 0; i < FFT_SIZE; i += len) {
			let wr = 1;
			let wi = 0;
			for (let j = 0; j < half; j++) {
				const a = i + j;
				const b = a + half;
				const ur = re[a]!;
				const ui = im[a]!;
				const vr = re[b]! * wr - im[b]! * wi;
				const vi = re[b]! * wi + im[b]! * wr;
				re[a] = ur + vr; im[a] = ui + vi;
				re[b] = ur - vr; im[b] = ui - vi;
				const nwr = wr * wLenR - wi * wLenI;
				wi = wr * wLenI + wi * wLenR;
				wr = nwr;
			}
		}
	}
}

export async function streamMonoPcm16k(
	absInput: string,
	maxDurationSec: number,
	onSample: (sample: number) => void,
	shouldStop: () => boolean,
): Promise<{ truncated: boolean; sampleCount: number }> {
	const extraPath = buildExtraPath();
	if (!Bun.which("ffmpeg", { PATH: extraPath })) {
		throw new Error("ffmpeg를 찾을 수 없어요 (brew install ffmpeg)");
	}
	const maxSamples = Math.max(1, Math.ceil(maxDurationSec * SAMPLE_RATE));
	const child = Bun.spawn(
		["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", absInput, "-vn", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "f32le", "pipe:1"],
		{ stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: extraPath }, timeout: 120_000, killSignal: "SIGTERM" },
	);
	const errTextPromise = new Response(child.stderr).text();
	const outReader = child.stdout.getReader();
	let tailBytes = new Uint8Array(0);
	let sampleCount = 0;
	let truncated = false;
	try {
		while (!truncated) {
			const chunk = await outReader.read();
			if (chunk.done) break;
			const val = chunk.value;
			if (!val || val.byteLength === 0) continue;
			const merged = tailBytes.byteLength > 0 ? new Uint8Array(tailBytes.byteLength + val.byteLength) : val;
			if (tailBytes.byteLength > 0) {
				merged.set(tailBytes, 0);
				merged.set(val, tailBytes.byteLength);
			}
			const rem = merged.byteLength & 3;
			const usable = merged.byteLength - rem;
			tailBytes = rem > 0 ? merged.slice(usable) : new Uint8Array(0);
			const dv = new DataView(merged.buffer, merged.byteOffset, usable);
			const total = usable >> 2;
			for (let i = 0; i < total; i++) {
				onSample(dv.getFloat32(i << 2, true));
				sampleCount++;
				if (sampleCount >= maxSamples || shouldStop()) {
					truncated = true;
					child.kill("SIGTERM");
					break;
				}
			}
		}
	} finally {
		outReader.releaseLock();
	}
	const [exitCode, errText] = await Promise.all([child.exited, errTextPromise]);
	if (!truncated && exitCode !== 0) {
		throw new Error(`오디오 디코딩 실패 (exit ${exitCode}): ${errText.trim() || "오디오 트랙이 없거나 손상됐어요"}`);
	}
	return { truncated, sampleCount };
}

function clampFrame(sec: number, fps: number, totalFrames: number): number {
	return totalFrames <= 1 ? 0 : Math.max(0, Math.min(totalFrames - 1, Math.round(sec * fps)));
}

function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))]!;
}

type FrameBands = {
	subFlux: number;
	midHighFlux: number;
	subEnergy: number;
	highEnergy: number;
	vocalRms: number;
	vocalBandEnergy: number;
	vocalCentroid: number;
	totalRms: number;
	totalBandEnergy: number;
	chroma: Float64Array;
};

type BinRanges = {
	subLo: number; subHi: number; midLo: number; midHi: number; highLo: number;
	voxLo: number; voxHi: number; allHi: number; df: number;
	chromaPc: Int8Array; chromaWeight: Float64Array;
};

function makeBinRanges(sampleRate: number): BinRanges {
	const df = sampleRate / FFT_SIZE;
	const chromaPc = new Int8Array(HALF_FFT + 1).fill(-1);
	const chromaWeight = new Float64Array(HALF_FFT + 1);
	for (let k = 1; k <= HALF_FFT; k++) {
		const freq = k * df;
		if (freq < 50 || freq > 4200) continue;
		const midi = 69 + 12 * Math.log2(freq / 440);
		const nearest = Math.round(midi);
		chromaPc[k] = ((nearest % 12) + 12) % 12;
		chromaWeight[k] = Math.exp(-0.5 * Math.pow((midi - nearest) / 0.28, 2));
	}
	return {
		subLo: Math.max(1, Math.floor(20 / df)),
		subHi: Math.min(HALF_FFT, Math.ceil(140 / df)),
		midLo: Math.max(1, Math.floor(200 / df)),
		midHi: Math.min(HALF_FFT, Math.ceil(4500 / df)),
		highLo: Math.max(1, Math.floor(1000 / df)),
		voxLo: Math.max(1, Math.floor(300 / df)),
		voxHi: Math.min(HALF_FFT, Math.ceil(3400 / df)),
		allHi: Math.min(HALF_FFT, Math.ceil(7500 / df)),
		df,
		chromaPc,
		chromaWeight,
	};
}

class RhythmFrameAccumulator {
	private readonly fps: number;
	private readonly sampleRate: number;
	private readonly maxFrames: number;
	private readonly bins: BinRanges;
	private readonly ring = new Float32Array(FFT_SIZE);
	private readonly window = new Float64Array(FFT_SIZE);
	private readonly re = new Float64Array(FFT_SIZE);
	private readonly im = new Float64Array(FFT_SIZE);
	private readonly prevMag = new Float64Array(HALF_FFT + 1);
	private hasPrev = false;
	private totalSamples = 0;
	private nextFrame = 0;
	private nextTrigger = HALF_FFT;
	readonly frames: FrameBands[] = [];

	constructor(fps: number, sampleRate: number, maxFrames: number) {
		this.fps = fps;
		this.sampleRate = sampleRate;
		this.maxFrames = maxFrames;
		this.bins = makeBinRanges(sampleRate);
		for (let i = 0; i < FFT_SIZE; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));
	}

	get sampleCount(): number { return this.totalSamples; }

	pushSample(sample: number): void {
		this.ring[this.totalSamples & RING_MASK] = sample;
		this.totalSamples++;
		while (this.nextFrame < this.maxFrames && this.totalSamples >= this.nextTrigger) {
			this.captureFrame(this.nextFrame++);
			this.nextTrigger = Math.round((this.nextFrame / this.fps) * this.sampleRate) + HALF_FFT;
		}
	}

	finalizeFrames(): FrameBands[] {
		const target = Math.min(this.maxFrames, Math.max(1, Math.ceil((this.totalSamples / this.sampleRate) * this.fps)));
		while (this.nextFrame < target) this.captureFrame(this.nextFrame++);
		if (this.frames.length > target) this.frames.length = target;
		return this.frames;
	}

	private captureFrame(frameIdx: number): void {
		const start = Math.round((frameIdx / this.fps) * this.sampleRate) - HALF_FFT;
		const { re, im, prevMag, bins: b } = this;
		im.fill(0);
		for (let i = 0; i < FFT_SIZE; i++) {
			const idx = start + i;
			const s = idx >= 0 && idx < this.totalSamples && this.totalSamples - idx <= FFT_SIZE ? this.ring[idx & RING_MASK]! : 0;
			re[i] = s * this.window[i]!;
		}
		fft2048(re, im);
		let subFlux = 0; let midHighFlux = 0;
		let subPow = 0; let highPow = 0; let voxPow = 0; let totalPow = 0;
		let voxMagSum = 0; let voxFreqSum = 0;
		const chroma = new Float64Array(12);
		for (let k = 1; k <= HALF_FFT; k++) {
			const magSq = re[k]! * re[k]! + im[k]! * im[k]!;
			const mag = Math.sqrt(magSq);
			const diff = this.hasPrev && mag > prevMag[k]! ? mag - prevMag[k]! : 0;
			prevMag[k] = mag;
			if (k >= b.subLo && k <= b.subHi) { subFlux += diff; subPow += magSq; }
			if (k >= b.midLo && k <= b.midHi) {
				midHighFlux += diff;
				if (k >= b.highLo) highPow += magSq;
			}
			if (k >= b.voxLo && k <= b.voxHi) { voxPow += magSq; voxMagSum += mag; voxFreqSum += mag * (k * b.df); }
			if (k <= b.allHi) totalPow += magSq;
			const pc = b.chromaPc[k]!;
			if (pc >= 0) chroma[pc] = chroma[pc]! + mag * b.chromaWeight[k]!;
		}
		this.hasPrev = true;
		this.frames.push({
			subFlux,
			midHighFlux,
			subEnergy: Math.sqrt(subPow) / HALF_FFT,
			highEnergy: Math.sqrt(highPow) / HALF_FFT,
			vocalRms: Math.sqrt(voxPow / Math.max(1, b.voxHi - b.voxLo + 1)),
			vocalBandEnergy: Math.sqrt(voxPow) / HALF_FFT,
			vocalCentroid: voxMagSum > 1e-6 ? voxFreqSum / voxMagSum : 1000,
			totalRms: Math.sqrt(totalPow / Math.max(1, b.allHi)),
			totalBandEnergy: Math.sqrt(totalPow) / HALF_FFT,
			chroma,
		});
	}
}

function pickAdaptivePeaks(curve: readonly number[], fps: number, minGapSec: number, durationSec: number): { frames: number[]; timesSec: number[] } {
	const n = curve.length;
	const maxVal = n >= 3 ? Math.max(...curve, 0) : 0;
	if (maxVal < 1e-3) return { frames: [], timesSec: [] };
	const win = Math.max(4, Math.round(0.35 * fps));
	const candidates: { idx: number; val: number }[] = [];
	for (let i = 0; i < n; i++) {
		const v = curve[i]!;
		if (v < maxVal * 0.12 || v < (i > 0 ? curve[i - 1]! : 0) || v < (i + 1 < n ? curve[i + 1]! : 0)) continue;
		const lo = Math.max(0, i - win);
		const hi = Math.min(n, i + win + 1);
		let sum = 0; let sumSq = 0;
		for (let j = lo; j < hi; j++) { sum += curve[j]!; sumSq += curve[j]! * curve[j]!; }
		const mean = sum / (hi - lo);
		const std = Math.sqrt(Math.max(0, sumSq / (hi - lo) - mean * mean));
		if (v > mean + 1.15 * std) candidates.push({ idx: i, val: v });
	}
	const sorted = candidates.map(c => c.val).sort((a, b) => a - b);
	const robust = sorted.length >= 4 ? Math.max(maxVal * 0.2, percentile(sorted, 0.8)) : maxVal;
	const floor = Math.max(maxVal * 0.16, robust * 0.28);
	const minGapFrames = Math.max(2, Math.round(minGapSec * fps));
	const picked: { idx: number; val: number }[] = [];
	for (const c of candidates) {
		if (c.val < floor || c.idx / fps >= durationSec) continue;
		const prev = picked[picked.length - 1];
		if (!prev || c.idx - prev.idx >= minGapFrames) picked.push(c);
		else if (c.val > prev.val) picked[picked.length - 1] = c;
	}
	return { frames: picked.map(p => p.idx), timesSec: picked.map(p => round3(p.idx / fps)) };
}

function autocorr(novelty: readonly number[], lag: number): number {
	const lo = Math.floor(lag);
	const hi = Math.ceil(lag);
	if (hi >= novelty.length) return 0;
	const frac = lag - lo;
	let corr = 0;
	for (let i = 0; i < novelty.length - hi; i++) {
		corr += novelty[i]! * (novelty[i + lo]! * (1 - frac) + novelty[i + hi]! * frac);
	}
	return corr;
}

function estimateTempoAndBeats(novelty: readonly number[], fps: number, durationSec: number, warnings: string[]): { bpm: number | null; beatsSec: number[]; beatFrames: number[] } {
	let sumSq = 0;
	for (const v of novelty) sumSq += v * v;
	if (novelty.length < 12 || durationSec < 1.5 || sumSq <= 1e-6) {
		warnings.push("insufficient rhythmic energy for BPM estimation");
		return { bpm: null, beatsSec: [], beatFrames: [] };
	}
	let bestBpm = 0; let bestScore = -1; let bestRaw = 0; let rawSum = 0; let count = 0;
	for (let cand = 60; cand <= 180; cand++) {
		const lag = (60 / cand) * fps;
		if (lag >= novelty.length - 1) continue;
		const norm = autocorr(novelty, lag) / sumSq;
		rawSum += norm; count++;
		const weighted = norm * (0.85 + 0.15 * Math.exp(-Math.pow((cand - 118) / 48, 2)));
		if (weighted > bestScore) { bestScore = weighted; bestRaw = norm; bestBpm = cand; }
	}
	if (bestBpm <= 0 || bestRaw < 0.08 || (count > 0 && bestRaw / (rawSum / count) < 1.35)) {
		warnings.push("no periodic beat detected");
		return { bpm: null, beatsSec: [], beatFrames: [] };
	}
	let refined = bestBpm; let bestCorr = -1;
	for (let b = Math.max(60, bestBpm - 2); b <= Math.min(180, bestBpm + 2); b += 0.25) {
		const c = autocorr(novelty, (60 / b) * fps);
		if (c > bestCorr) { bestCorr = c; refined = b; }
	}
	const periodSec = 60 / refined;
	const steps = Math.max(8, Math.round(periodSec * fps * 2));
	let bestPhase = 0; let bestPhaseScore = -1;
	for (let p = 0; p < steps; p++) {
		const offset = (p / steps) * periodSec;
		let score = 0;
		for (let t = offset; t < durationSec; t += periodSec) {
			const idx = Math.round(t * fps);
			if (idx >= 0 && idx < novelty.length) {
				score += novelty[idx]! + (idx > 0 ? novelty[idx - 1]! * 0.4 : 0) + (idx + 1 < novelty.length ? novelty[idx + 1]! * 0.4 : 0);
			}
		}
		if (score > bestPhaseScore) { bestPhaseScore = score; bestPhase = offset; }
	}
	const beatsSec: number[] = [];
	const beatFrames: number[] = [];
	for (let t = bestPhase; t < durationSec - 1e-6; t += periodSec) {
		const r = round3(t);
		if (r >= durationSec) break;
		beatsSec.push(r);
		beatFrames.push(clampFrame(r, fps, novelty.length));
	}
	return { bpm: Math.round(refined * 10) / 10, beatsSec, beatFrames };
}

function alignDownbeats(beatsSec: readonly number[], kickSec: readonly number[], snareSec: readonly number[], totalFrames: number, fps: number): { downbeatsSec: number[]; downbeatFrames: number[] } {
	if (beatsSec.length === 0) return { downbeatsSec: [], downbeatFrames: [] };
	if (beatsSec.length < 4) return { downbeatsSec: [beatsSec[0]!], downbeatFrames: [clampFrame(beatsSec[0]!, fps, totalFrames)] };
	const prox = (t: number, list: readonly number[]) => list.reduce((m, e) => (Math.abs(e - t) <= 0.09 ? Math.max(m, 1 - Math.abs(e - t) / 0.09) : m), 0);
	let bestPhase = 0; let bestK = -1; let bestS = Infinity;
	for (let p = 0; p < 4; p++) {
		let kSum = 0; let sSum = 0; let cnt = 0;
		for (let i = p; i < beatsSec.length; i += 4) { kSum += prox(beatsSec[i]!, kickSec); sSum += prox(beatsSec[i]!, snareSec); cnt++; }
		const ak = cnt ? kSum / cnt : 0; const as = cnt ? sSum / cnt : 0;
		if (ak > bestK + 1e-6 || (Math.abs(ak - bestK) <= 1e-6 && as < bestS - 1e-6)) { bestK = ak; bestS = as; bestPhase = p; }
	}
	const downbeatsSec: number[] = []; const downbeatFrames: number[] = [];
	for (let i = bestPhase; i < beatsSec.length; i += 4) {
		downbeatsSec.push(beatsSec[i]!);
		downbeatFrames.push(clampFrame(beatsSec[i]!, fps, totalFrames));
	}
	return { downbeatsSec, downbeatFrames };
}

function segmentSections(frames: readonly FrameBands[], downbeatsSec: readonly number[], durationSec: number, fps: number): RhythmSection[] {
	const totalFrames = frames.length;
	const edges: number[] = [0];
	for (const db of downbeatsSec) if (db >= 0.6 && db <= durationSec - 0.6 && db - edges[edges.length - 1]! >= 0.9) edges.push(db);
	if (durationSec - edges[edges.length - 1]! < 0.6 && edges.length > 1) edges[edges.length - 1] = durationSec;
	else if (edges[edges.length - 1]! < durationSec) edges.push(durationSec);
	if (edges.length === 2 && durationSec >= 4) edges.splice(1, 0, round3(durationSec / 2));

	const barE: number[] = []; const barCh: Float64Array[] = [];
	for (let i = 0; i < edges.length - 1; i++) {
		const f0 = clampFrame(edges[i]!, fps, totalFrames);
		const f1 = Math.max(f0 + 1, Math.min(totalFrames, Math.round(edges[i + 1]! * fps)));
		let eSum = 0; const ch = new Float64Array(12);
		for (let f = f0; f < f1; f++) { eSum += frames[f]!.totalRms; for (let p = 0; p < 12; p++) ch[p] = ch[p]! + frames[f]!.chroma[p]!; }
		barE.push(eSum / Math.max(1, f1 - f0));
		let norm = 0; for (let p = 0; p < 12; p++) norm += ch[p]! * ch[p]!;
		norm = Math.sqrt(norm);
		if (norm > 1e-6) for (let p = 0; p < 12; p++) ch[p] = ch[p]! / norm;
		barCh.push(ch);
	}
	const maxE = Math.max(...barE, 0);
	const normE = barE.map(e => (maxE > 1e-6 ? e / maxE : 0));
	const groups: [number, number][] = [];
	let gStart = 0;
	for (let i = 1; i < normE.length; i++) {
		let dot = 0; let an = 0; let bn = 0;
		for (let p = 0; p < 12; p++) { const a = barCh[i - 1]![p]!; const b = barCh[i]![p]!; dot += a * b; an += a * a; bn += b * b; }
		const cDist = an > 1e-6 && bn > 1e-6 ? 1 - dot : 0;
		if (edges[i]! - edges[gStart]! >= 1.5 && (Math.abs(normE[i]! - normE[i - 1]!) >= 0.24 || cDist >= 0.35)) { groups.push([gStart, i]); gStart = i; }
	}
	groups.push([gStart, normE.length]);
	const raw = groups.map(([b0, b1], idx) => {
		const startSec = idx === 0 ? 0 : round3(edges[b0]!);
		const endSec = idx === groups.length - 1 ? round3(durationSec) : round3(edges[b1]!);
		const startFrame = idx === 0 ? 0 : clampFrame(startSec, fps, totalFrames);
		const endFrame = idx === groups.length - 1 ? totalFrames : Math.max(startFrame + 1, Math.min(totalFrames, Math.round(endSec * fps)));
		let eSum = 0; for (let k = b0; k < b1; k++) eSum += normE[k]!;
		return { id: `sec-${idx + 1}`, startSec, endSec, startFrame, endFrame, energy: round3(Math.min(1, Math.max(0, eSum / Math.max(1, b1 - b0)))) };
	});
	let dropIdx = 0;
	for (let i = 1; i < raw.length; i++) if (raw[i]!.energy > raw[dropIdx]!.energy) dropIdx = i;
	return raw.map((sec, idx) => {
		const label: RhythmSectionLabel = raw.length === 1 ? (sec.energy >= 0.5 ? "drop" : "verse")
			: idx === dropIdx ? "drop"
				: idx === 0 && sec.energy < raw[dropIdx]!.energy * 0.9 ? "intro"
					: idx === raw.length - 1 && raw.length >= 3 ? "outro"
						: idx === dropIdx - 1 && raw.length >= 3 ? "pre"
							: idx % 2 === 1 ? "verse" : "bridge";
		return { ...sec, label, paletteIndex: SECTION_PALETTE[label] };
	});
}

function buildVocalEnvelope(frames: readonly FrameBands[]): number[] {
	const n = frames.length;
	const peak = Math.max(...frames.map(f => f.vocalRms), 0);
	if (peak < 1e-4) return new Array<number>(n).fill(0);
	const kernel = [1, 2, 3, 2, 1];
	return frames.map((_, i) => {
		let acc = 0; let wSum = 0;
		for (let k = -2; k <= 2; k++) {
			const j = i + k;
			if (j < 0 || j >= n) continue;
			acc += (frames[j]!.vocalRms / peak) * kernel[k + 2]!;
			wSum += kernel[k + 2]!;
		}
		const val = wSum > 0 ? Math.min(1, Math.max(0, acc / wSum)) : 0;
		return val < 0.08 ? 0 : round3(val);
	});
}

function mouthForFrame(env: number, centroidHz: number): LipSyncMouth {
	if (env <= 0) return "X";
	if (env < 0.25) return "A";
	if (env < 0.5) return centroidHz < 1100 ? "E" : "C";
	if (env < 0.78) return centroidHz < 1000 ? "F" : centroidHz > 1800 ? "C" : "E";
	return centroidHz < 950 ? "F" : "D";
}

function buildLipSyncCues(env: readonly number[], frames: readonly FrameBands[], fps: number, durationSec: number): LipSyncCue[] {
	if (env.length === 0) return [];
	const cues: LipSyncCue[] = [];
	let cur = mouthForFrame(env[0]!, frames[0]?.vocalCentroid ?? 1000);
	let start = 0;
	for (let f = 1; f < env.length; f++) {
		const m = mouthForFrame(env[f]!, frames[f]?.vocalCentroid ?? 1000);
		if (m !== cur) {
			cues.push({ startSec: round3(start / fps), endSec: round3(Math.min(durationSec, f / fps)), startFrame: start, endFrame: f, mouth: cur });
			cur = m; start = f;
		}
	}
	cues.push({ startSec: round3(start / fps), endSec: round3(durationSec), startFrame: start, endFrame: env.length, mouth: cur });
	return cues;
}

function detectSpeechSegments(env: readonly number[], fps: number, durationSec: number): RhythmSpeechSegment[] {
	const n = env.length;
	const active = Uint8Array.from(env, v => (v >= 0.12 ? 1 : 0));
	const bridge = Math.max(1, Math.round(0.25 * fps));
	let gapStart = -1;
	for (let i = 0; i < n; i++) {
		if (active[i] === 0) { if (gapStart < 0) gapStart = i; }
		else if (gapStart >= 0) { if (i - gapStart <= bridge && gapStart > 0) for (let j = gapStart; j < i; j++) active[j] = 1; gapStart = -1; }
	}
	const out: RhythmSpeechSegment[] = [];
	let segStart = -1;
	for (let i = 0; i <= n; i++) {
		const on = i < n && active[i] === 1;
		if (on && segStart < 0) segStart = i;
		else if (!on && segStart >= 0) {
			const startSec = round3(segStart / fps);
			const endSec = round3(Math.min(durationSec, i / fps));
			if (endSec - startSec >= 0.15) {
				const sf = clampFrame(startSec, fps, n);
				out.push({ startSec, endSec, startFrame: sf, endFrame: Math.max(sf + 1, Math.min(n, i)) });
			}
			segStart = -1;
		}
	}
	return out;
}

function buildEmphasisCues(
	speechSegments: readonly RhythmSpeechSegment[],
	env: readonly number[],
	downbeatsSec: readonly number[],
	kickOnsetsSec: readonly number[],
	audioKind: RhythmAudioKind,
	fps: number,
	durationSec: number,
	totalFrames: number,
): { emphasisCuesSec: number[]; emphasisCuesFrames: number[] } {
	const raw: { t: number; p: number }[] = [];
	for (const seg of speechSegments) if (seg.startSec < durationSec) raw.push({ t: seg.startSec, p: 3 });
	const rise = new Float64Array(env.length);
	let maxRise = 0;
	for (let i = 1; i < env.length; i++) { const d = Math.max(0, env[i]! - env[i - 1]!); rise[i] = d; if (d > maxRise) maxRise = d; }
	if (maxRise > 0.03) {
		const win = Math.max(3, Math.round(0.25 * fps));
		const floor = Math.max(0.05, maxRise * 0.35);
		for (let i = 1; i < env.length - 1; i++) {
			const v = rise[i]!;
			if (v < floor || v < rise[i - 1]! || v < rise[i + 1]! || env[Math.min(env.length - 1, i + 2)]! < 0.32) continue;
			const lo = Math.max(0, i - win); const hi = Math.min(env.length, i + win + 1);
			let sum = 0; for (let j = lo; j < hi; j++) sum += rise[j]!;
			if (v > (sum / (hi - lo)) * 1.4 && i / fps < durationSec) raw.push({ t: round3(i / fps), p: 2 });
		}
	}
	if (audioKind !== "speech") {
		const src = downbeatsSec.length > 0 ? downbeatsSec : kickOnsetsSec;
		const prio = downbeatsSec.length > 0 ? (audioKind === "music" ? 2.5 : 1) : 1.5;
		for (const t of src) if (t < durationSec) raw.push({ t, p: prio });
	}
	raw.sort((a, b) => (a.t !== b.t ? a.t - b.t : b.p - a.p));
	const picked: { t: number; p: number }[] = [];
	for (const item of raw) {
		const prev = picked[picked.length - 1];
		if (!prev || item.t - prev.t >= 0.35) picked.push(item);
		else if (item.p > prev.p) picked[picked.length - 1] = item;
	}
	const emphasisCuesSec = picked.map(x => round3(x.t));
	return { emphasisCuesSec, emphasisCuesFrames: emphasisCuesSec.map(t => clampFrame(t, fps, totalFrames)) };
}

function classifyAudioKind(kickCount: number, snareFrames: readonly number[], env: readonly number[], bpm: number | null, speechSegs: readonly RhythmSpeechSegment[], fps: number, durationSec: number): RhythmAudioKind {
	const hasDrums = kickCount + snareFrames.length >= 2 && (bpm !== null || kickCount >= 3 || snareFrames.length >= 3);
	const mask = new Uint8Array(env.length);
	const pad = Math.max(2, Math.round(0.14 * fps));
	for (const sf of snareFrames) for (let i = Math.max(0, sf - pad); i <= Math.min(mask.length - 1, sf + pad); i++) mask[i] = 1;
	let nonSnareFrames = 0;
	for (let i = 0; i < env.length; i++) if (mask[i] === 0 && env[i]! >= 0.14) nonSnareFrames++;
	const hasSpeech = speechSegs.length > 0 && nonSnareFrames / fps >= Math.min(0.45, durationSec * 0.15);
	return hasDrums && hasSpeech ? "hybrid" : hasSpeech ? "speech" : hasDrums ? "music" : speechSegs.length > 0 ? "speech" : "music";
}

function finalizeBuiltinRhythm(frames: readonly FrameBands[], durationSec: number, fps: number, warnings: string[]): RhythmSyncData {
	const totalFrames = frames.length;
	const subCurve = frames.map(f => (f.subEnergy / Math.max(f.totalBandEnergy, 1e-6) >= 0.28 && f.subEnergy >= 0.015 ? f.subFlux : 0));
	const midHighCurve = frames.map(f => f.midHighFlux);
	const vocalEnvelope = buildVocalEnvelope(frames);
	const kickPeak = pickAdaptivePeaks(subCurve, fps, 0.12, durationSec);
	const rawSnare = pickAdaptivePeaks(midHighCurve, fps, 0.12, durationSec);
	const snareFrames: number[] = [];
	const snareTimes: number[] = [];
	for (let i = 0; i < rawSnare.frames.length; i++) {
		const sf = rawSnare.frames[i]!;
		const b = frames[sf]!;
		if ((b.highEnergy / Math.max(b.vocalBandEnergy, 1e-6) < 0.25 && b.vocalCentroid < 1800) || b.highEnergy < 0.008) continue;
		const nearKick = kickPeak.frames.some(kf => Math.abs(kf - sf) <= 1);
		if (!nearKick || (b.highEnergy > 0.015 && b.highEnergy / Math.max(b.subEnergy, 1e-6) >= 0.1)) {
			snareFrames.push(sf);
			snareTimes.push(rawSnare.timesSec[i]!);
		}
	}
	let bpm: number | null = null; let beatsSec: number[] = []; let beatFrames: number[] = [];
	if (kickPeak.frames.length + snareFrames.length >= 2) {
		const maxSub = Math.max(...subCurve, 0);
		const maxMid = Math.max(...midHighCurve, 0);
		const snareSet = new Set(snareFrames);
		const novelty = frames.map((f, idx) => (maxSub > 1e-6 ? subCurve[idx]! / maxSub : 0) * 0.65 + (maxMid > 1e-6 && snareSet.has(idx) ? f.midHighFlux / maxMid : 0) * 0.35);
		({ bpm, beatsSec, beatFrames } = estimateTempoAndBeats(novelty, fps, durationSec, warnings));
	}
	const { downbeatsSec, downbeatFrames } = alignDownbeats(beatsSec, kickPeak.timesSec, snareTimes, totalFrames, fps);
	const speechRaw = detectSpeechSegments(vocalEnvelope, fps, durationSec);
	const audioKind = classifyAudioKind(kickPeak.frames.length, snareFrames, vocalEnvelope, bpm, speechRaw, fps, durationSec);
	const speechSegments = audioKind === "music" ? [] : speechRaw;
	const { emphasisCuesSec, emphasisCuesFrames } = buildEmphasisCues(speechSegments, vocalEnvelope, downbeatsSec, kickPeak.timesSec, audioKind, fps, durationSec, totalFrames);
	return {
		version: 1, backend: "builtin-dsp", audioKind, fps: round3(fps), durationSec: round3(durationSec), totalFrames,
		bpm, beatsSec, beatFrames, downbeatsSec, downbeatFrames,
		kickOnsetsSec: kickPeak.timesSec, kickOnsetFrames: kickPeak.frames,
		snareOnsetsSec: snareTimes, snareOnsetFrames: snareFrames,
		speechSegments, emphasisCuesSec, emphasisCuesFrames,
		sections: segmentSections(frames, downbeatsSec, durationSec, fps),
		vocalEnvelope,
		lipSyncCues: buildLipSyncCues(vocalEnvelope, frames, fps, durationSec),
		...(warnings.length > 0 ? { warnings } : {}),
	};
}

export function analyzeBuiltinRhythmPcm(samples: Float32Array, opts: { fps?: number; sampleRate?: number; warnings?: string[] } = {}): RhythmSyncData {
	const fps = opts.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0 || fps > 240) throw new Error(`유효하지 않은 fps 값이에요: ${fps}`);
	const sampleRate = opts.sampleRate ?? SAMPLE_RATE;
	const durationSec = samples.length / sampleRate;
	const acc = new RhythmFrameAccumulator(fps, sampleRate, Math.max(1, Math.ceil(durationSec * fps)));
	for (let i = 0; i < samples.length; i++) acc.pushSample(samples[i]!);
	return finalizeBuiltinRhythm(acc.finalizeFrames(), durationSec, fps, [...(opts.warnings ?? [])]);
}

export async function extractBuiltinRhythm(inputPath: string, opts: ExtractRhythmOptions = {}): Promise<RhythmSyncData> {
	const absInput = resolve(inputPath);
	if (!existsSync(absInput)) throw new Error(`입력 오디오/영상 파일을 찾을 수 없어요: ${absInput}`);
	const fps = opts.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0 || fps > 240) throw new Error(`유효하지 않은 fps 값이에요: ${fps}`);
	const maxDurationSec = opts.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC;
	const acc = new RhythmFrameAccumulator(fps, SAMPLE_RATE, Math.max(1, Math.ceil(maxDurationSec * fps)));
	const { truncated, sampleCount } = await streamMonoPcm16k(absInput, maxDurationSec, s => acc.pushSample(s), () => false);
	if (sampleCount === 0) throw new Error("입력 파일에서 오디오 샘플을 추출하지 못했어요");
	return finalizeBuiltinRhythm(acc.finalizeFrames(), sampleCount / SAMPLE_RATE, fps, truncated ? [`truncated to ${maxDurationSec}s`] : []);
}

export async function extractDemucsRhythm(inputPath: string, opts: ExtractRhythmOptions = {}): Promise<RhythmSyncData> {
	const absInput = resolve(inputPath);
	if (!existsSync(absInput)) throw new Error(`입력 오디오/영상 파일을 찾을 수 없어요: ${absInput}`);
	const fps = opts.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0 || fps > 240) throw new Error(`유효하지 않은 fps 값이에요: ${fps}`);
	const dataDir = opts.dataDir ?? resolveDataDir();
	const repoRoot = opts.repoRoot ?? resolveRepoRoot(import.meta.dir);
	const probe = probeVideoEngines(dataDir, repoRoot, opts.engineProbeOpts);
	if (!probe.rhythmAudio.ready) throw new Error(`rhythm-audio 엔진이 준비되지 않았어요. 설치 명령: ${probe.rhythmAudio.setupCommand}`);
	const tmpOut = join(tmpdir(), `dotz-rhythm-${process.pid}-${Date.now()}.json`);
	const argv = [probe.rhythmAudio.pythonBin, RHYTHM_SCRIPT_PATH, "--input", absInput, "--out", tmpOut, "--fps", String(fps), "--device", opts.device ?? "auto", "--model", opts.model ?? "htdemucs"];
	if (opts.stemsDir) argv.push("--stems-dir", resolve(opts.stemsDir));
	try {
		const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: buildExtraPath() }, timeout: 300_000, killSignal: "SIGTERM" });
		const [stdout, stderr, code] = await Promise.all([readStreamBounded(proc.stdout, 64 * 1024), readStreamBounded(proc.stderr, 128 * 1024), proc.exited]);
		if (proc.signalCode === "SIGTERM") throw new Error("rhythm-audio 분석이 타임아웃됐어요 (300초 초과)");
		if (code !== 0) throw new Error(`rhythm-audio 분석 실패 (exit ${code}): ${(stderr || stdout).trim().slice(-400)}`);
		if (!existsSync(tmpOut)) throw new Error("rhythm-audio 분석 결과 JSON이 생성되지 않았어요");
		return JSON.parse(readFileSync(tmpOut, "utf8")) as RhythmSyncData;
	} finally {
		rmSync(tmpOut, { force: true });
	}
}

export async function extractRhythmSync(inputPath: string, opts: ExtractRhythmOptions = {}): Promise<RhythmSyncData> {
	const requested: RhythmBackendRequest = opts.backend ?? "auto";
	if (requested === "builtin") return extractBuiltinRhythm(inputPath, opts);
	const dataDir = opts.dataDir ?? resolveDataDir();
	const repoRoot = opts.repoRoot ?? resolveRepoRoot(import.meta.dir);
	const probe = probeVideoEngines(dataDir, repoRoot, opts.engineProbeOpts);
	if (requested === "demucs" || probe.rhythmAudio.ready) return extractDemucsRhythm(inputPath, { ...opts, dataDir, repoRoot });
	const fallback = await extractBuiltinRhythm(inputPath, opts);
	return { ...fallback, warnings: [...(fallback.warnings ?? []), `rhythm-audio 미설치로 builtin-dsp 사용 (${probe.rhythmAudio.setupCommand})`] };
}
