import { round3 } from "./sync-helpers.ts";

export type SpectralFrame = {
	frame: number;
	t: number;
	rms: number;
	bass: number;
	mid: number;
	high: number;
	onset: number;
	beatPhase: number;
	chroma12: number[];
	dominantPitchClass: number;
};

const FFT_SIZE = 2048;
const HALF_FFT = FFT_SIZE >> 1;
const LOG2_FFT = 11;
const MASK = FFT_SIZE - 1;

const HANN_WINDOW = new Float64Array(FFT_SIZE);
const BIT_REV = new Uint16Array(FFT_SIZE);
const TWIDDLE_COS = new Float64Array(HALF_FFT);
const TWIDDLE_SIN = new Float64Array(HALF_FFT);

for (let i = 0; i < FFT_SIZE; i++) {
	HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
	let rev = 0;
	let x = i;
	for (let b = 0; b < LOG2_FFT; b++) {
		rev = (rev << 1) | (x & 1);
		x >>= 1;
	}
	BIT_REV[i] = rev;
}
for (let i = 0; i < HALF_FFT; i++) {
	const angle = (-2 * Math.PI * i) / FFT_SIZE;
	TWIDDLE_COS[i] = Math.cos(angle);
	TWIDDLE_SIN[i] = Math.sin(angle);
}

type BinTable = {
	bassStart: number;
	bassEnd: number;
	midEnd: number;
	highEnd: number;
	chromaPc: Int8Array;
	chromaWeight: Float64Array;
};

const BIN_TABLE_CACHE = new Map<number, BinTable>();

function getBinTable(sampleRate: number): BinTable {
	const cached = BIN_TABLE_CACHE.get(sampleRate);
	if (cached) return cached;

	const df = sampleRate / FFT_SIZE;
	const bassStart = Math.max(1, Math.round(20 / df));
	const bassEnd = Math.min(HALF_FFT, Math.round(250 / df));
	const midEnd = Math.min(HALF_FFT, Math.round(2000 / df));
	const highEnd = Math.min(HALF_FFT, Math.round(8000 / df));
	const chromaPc = new Int8Array(HALF_FFT + 1).fill(-1);
	const chromaWeight = new Float64Array(HALF_FFT + 1);

	for (let k = 1; k <= HALF_FFT; k++) {
		const freq = k * df;
		if (freq < 50 || freq > 4200) continue;
		const midi = 69 + 12 * Math.log2(freq / 440);
		const nearest = Math.round(midi);
		const diff = midi - nearest;
		const pc = ((nearest % 12) + 12) % 12;
		chromaPc[k] = pc;
		chromaWeight[k] = Math.exp(-0.5 * Math.pow(diff / 0.28, 2));
	}

	const table: BinTable = { bassStart, bassEnd, midEnd, highEnd, chromaPc, chromaWeight };
	BIN_TABLE_CACHE.set(sampleRate, table);
	return table;
}

function runRadix2Fft(re: Float64Array, im: Float64Array): void {
	for (let size = 2; size <= FFT_SIZE; size <<= 1) {
		const half = size >> 1;
		const step = FFT_SIZE / size;
		for (let i = 0; i < FFT_SIZE; i += size) {
			for (let j = 0; j < half; j++) {
				const tw = j * step;
				const wr = TWIDDLE_COS[tw]!;
				const wi = TWIDDLE_SIN[tw]!;
				const lo = i + j;
				const hi = lo + half;
				const tr = wr * re[hi]! - wi * im[hi]!;
				const ti = wr * im[hi]! + wi * re[hi]!;
				re[hi] = re[lo]! - tr;
				im[hi] = im[lo]! - ti;
				re[lo] = re[lo]! + tr;
				im[lo] = im[lo]! + ti;
			}
		}
	}
}

function computeBeatPhaseAt(
	t: number,
	beatsSec: readonly number[],
	bpm: number | null,
	cursor: { idx: number },
): number {
	const count = beatsSec.length;
	if (count >= 2) {
		while (cursor.idx + 1 < count && beatsSec[cursor.idx + 1]! <= t) {
			cursor.idx++;
		}
		if (t < beatsSec[0]!) {
			const period = Math.max(1e-4, beatsSec[1]! - beatsSec[0]!);
			const raw = ((t - beatsSec[0]!) % period + period) % period;
			return raw / period;
		}
		if (cursor.idx + 1 < count) {
			const b0 = beatsSec[cursor.idx]!;
			const b1 = beatsSec[cursor.idx + 1]!;
			const period = Math.max(1e-4, b1 - b0);
			return Math.max(0, Math.min(0.9999, (t - b0) / period));
		}
		const last = beatsSec[count - 1]!;
		const period = Math.max(1e-4, last - beatsSec[count - 2]!);
		const raw = ((t - last) % period + period) % period;
		return raw / period;
	}
	if (bpm !== null && Number.isFinite(bpm) && bpm > 0) {
		const period = 60 / bpm;
		return ((t % period) + period) % period / period;
	}
	return 0;
}

type RawSpectralFrame = {
	frame: number;
	t: number;
	rms: number;
	bass: number;
	mid: number;
	high: number;
	flux: number;
	chroma: Float64Array;
};

export class SpectralStreamAccumulator {
	private readonly fps: number;
	private readonly sampleRate: number;
	private readonly maxFrames: number;
	private readonly binTable: BinTable;
	private readonly ring = new Float32Array(FFT_SIZE);
	private readonly re = new Float64Array(FFT_SIZE);
	private readonly im = new Float64Array(FFT_SIZE);
	private readonly prevMag = new Float64Array(HALF_FFT + 1);
	private readonly rawFrames: RawSpectralFrame[] = [];
	private totalSamples = 0;
	private nextFrame = 0;
	private nextTriggerSample: number;
	private hasPrevSpectrum = false;

	constructor(fps: number, sampleRate = 16_000, maxFrames = 400_000) {
		this.fps = fps;
		this.sampleRate = sampleRate;
		this.maxFrames = maxFrames;
		this.binTable = getBinTable(sampleRate);
		this.nextTriggerSample = HALF_FFT;
	}

	pushSample(sample: number): void {
		this.ring[this.totalSamples & MASK] = sample;
		this.totalSamples++;
		while (this.nextFrame < this.maxFrames && this.totalSamples >= this.nextTriggerSample) {
			this.captureFrame(this.nextFrame);
			this.nextFrame++;
			this.nextTriggerSample = Math.round((this.nextFrame / this.fps) * this.sampleRate) + HALF_FFT;
		}
	}

	private captureFrame(frameIdx: number): void {
		const center = Math.round((frameIdx / this.fps) * this.sampleRate);
		const start = center - HALF_FFT;
		const re = this.re;
		const im = this.im;
		im.fill(0);

		let sumSq = 0;
		for (let i = 0; i < FFT_SIZE; i++) {
			const idx = start + i;
			let s = 0;
			if (idx >= 0 && idx < this.totalSamples && this.totalSamples - idx <= FFT_SIZE) {
				s = this.ring[idx & MASK]!;
			}
			sumSq += s * s;
			re[BIT_REV[i]!] = s * HANN_WINDOW[i]!;
		}

		runRadix2Fft(re, im);

		const { bassStart, bassEnd, midEnd, highEnd, chromaPc, chromaWeight } = this.binTable;
		const prevMag = this.prevMag;
		let bassPow = 0;
		let midPow = 0;
		let highPow = 0;
		let flux = 0;
		const chroma = new Float64Array(12);

		for (let k = 1; k <= HALF_FFT; k++) {
			const r = re[k]!;
			const g = im[k]!;
			const magSq = r * r + g * g;
			const mag = Math.sqrt(magSq);

			if (k >= bassStart && k <= bassEnd) bassPow += magSq;
			else if (k > bassEnd && k <= midEnd) midPow += magSq;
			else if (k > midEnd && k <= highEnd) highPow += magSq;

			if (this.hasPrevSpectrum) {
				const diff = mag - prevMag[k]!;
				if (diff > 0) flux += diff;
			}
			prevMag[k] = mag;

			const pc = chromaPc[k]!;
			if (pc >= 0) {
				chroma[pc] = chroma[pc]! + mag * chromaWeight[k]!;
			}
		}
		this.hasPrevSpectrum = true;

		this.rawFrames.push({
			frame: frameIdx,
			t: round3(frameIdx / this.fps),
			rms: Math.sqrt(sumSq / FFT_SIZE),
			bass: Math.sqrt(bassPow),
			mid: Math.sqrt(midPow),
			high: Math.sqrt(highPow),
			flux,
			chroma,
		});
	}

	finalize(opts: { totalFrames: number; beatsSec: readonly number[]; bpm: number | null }): SpectralFrame[] {
		const target = Math.min(this.maxFrames, Math.max(1, opts.totalFrames));
		while (this.nextFrame < target) {
			this.captureFrame(this.nextFrame);
			this.nextFrame++;
		}
		if (this.rawFrames.length > target) {
			this.rawFrames.length = target;
		}

		let maxRms = 0;
		let maxBass = 0;
		let maxMid = 0;
		let maxHigh = 0;
		let maxFlux = 0;
		let maxChromaGlobal = 0;

		for (const rf of this.rawFrames) {
			if (rf.rms > maxRms) maxRms = rf.rms;
			if (rf.bass > maxBass) maxBass = rf.bass;
			if (rf.mid > maxMid) maxMid = rf.mid;
			if (rf.high > maxHigh) maxHigh = rf.high;
			if (rf.flux > maxFlux) maxFlux = rf.flux;
			for (let p = 0; p < 12; p++) {
				if (rf.chroma[p]! > maxChromaGlobal) maxChromaGlobal = rf.chroma[p]!;
			}
		}

		const sharedBandPeak = Math.max(maxBass, maxMid, maxHigh);
		const rmsDen = maxRms > 1e-9 ? maxRms : 1;
		const bassDen = Math.max(maxBass, sharedBandPeak * 0.15, 1e-9);
		const midDen = Math.max(maxMid, sharedBandPeak * 0.15, 1e-9);
		const highDen = Math.max(maxHigh, sharedBandPeak * 0.15, 1e-9);
		const fluxDen = maxFlux > 1e-9 ? maxFlux : 1;
		const chromaFloor = maxChromaGlobal * 0.015;
		const beatCursor = { idx: 0 };

		const out: SpectralFrame[] = new Array(this.rawFrames.length);
		for (let i = 0; i < this.rawFrames.length; i++) {
			const rf = this.rawFrames[i]!;
			let fMax = 0;
			let bestPc = 0;
			for (let p = 0; p < 12; p++) {
				const v = rf.chroma[p]!;
				if (v > fMax) {
					fMax = v;
					bestPc = p;
				}
			}
			const chroma12: number[] = new Array(12);
			if (fMax <= 1e-9 || maxChromaGlobal <= 1e-9) {
				chroma12.fill(0);
				bestPc = 0;
			} else {
				const gain = fMax < chromaFloor ? fMax / chromaFloor : 1;
				for (let p = 0; p < 12; p++) {
					chroma12[p] = round3(Math.min(1, (rf.chroma[p]! / fMax) * gain));
				}
			}

			out[i] = {
				frame: rf.frame,
				t: rf.t,
				rms: round3(Math.min(1, rf.rms / rmsDen)),
				bass: round3(Math.min(1, rf.bass / bassDen)),
				mid: round3(Math.min(1, rf.mid / midDen)),
				high: round3(Math.min(1, rf.high / highDen)),
				onset: round3(Math.min(1, rf.flux / fluxDen)),
				beatPhase: round3(computeBeatPhaseAt(rf.frame / this.fps, opts.beatsSec, opts.bpm, beatCursor)),
				chroma12,
				dominantPitchClass: bestPc,
			};
		}
		return out;
	}
}

export function analyzeSpectralFromPcm(
	samples: Float32Array,
	opts: {
		fps: number;
		sampleRate?: number;
		beatsSec?: readonly number[];
		bpm?: number | null;
	},
): SpectralFrame[] {
	const sampleRate = opts.sampleRate ?? 16_000;
	const durationSec = samples.length / sampleRate;
	const totalFrames = Math.max(1, Math.ceil(durationSec * opts.fps));
	const acc = new SpectralStreamAccumulator(opts.fps, sampleRate, totalFrames + 4);
	for (let i = 0; i < samples.length; i++) {
		acc.pushSample(samples[i]!);
	}
	return acc.finalize({
		totalFrames,
		beatsSec: opts.beatsSec ?? [],
		bpm: opts.bpm ?? null,
	});
}
