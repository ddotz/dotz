import { resolve } from "node:path";
import { writeAtomicBuffer } from "./store.ts";

export type SfxPresetId =
	| "whoosh"
	| "whoosh_heavy"
	| "swish"
	| "pop"
	| "tick"
	| "click_soft"
	| "chime"
	| "ding_bright"
	| "impact"
	| "sub_drop"
	| "riser"
	| "glitch"
	| "room_tone"
	| "whip_whoosh"
	| "soft_swoosh"
	| "film_click"
	| "warm_pad_swell"
	| "page_turn"
	| "vinyl_crackle"
	| "tape_stop";

export type SfxPresetSpec = {
	id: SfxPresetId;
	nameKo: string;
	description: string;
	defaultDurationSec: number;
};

export const SFX_PRESETS: readonly SfxPresetSpec[] = [
	{ id: "whoosh", nameKo: "우쉬 전환", description: "주파수·스테레오 패닝 스윕 전환음", defaultDurationSec: 0.55 },
	{ id: "whoosh_heavy", nameKo: "헤비 우쉬", description: "저역 바디(65~140Hz)가 실린 묵직한 전환음", defaultDurationSec: 0.75 },
	{ id: "swish", nameKo: "스위시", description: "빠르고 날카로운 하이-미드 스윕(0.18~0.28s)", defaultDurationSec: 0.22 },
	{ id: "pop", nameKo: "팝", description: "피치 상승-하강 사인 + 클릭 어택(요소 등장)", defaultDurationSec: 0.11 },
	{ id: "tick", nameKo: "틱", description: "1.8~3.2kHz 감쇠 공진 펄스(UI·카운터)", defaultDurationSec: 0.045 },
	{ id: "click_soft", nameKo: "소프트 클릭", description: "부드러운 로우-미드 탭(자막·카드 탭)", defaultDurationSec: 0.055 },
	{ id: "chime", nameKo: "차임 벨", description: "조화 배음 벨 + 스테레오 코러스 미세 오프셋", defaultDurationSec: 1.1 },
	{ id: "ding_bright", nameKo: "브라이트 딩", description: "밝은 고역 2음 화음 벨(포인트·정답)", defaultDurationSec: 0.75 },
	{ id: "impact", nameKo: "임팩트", description: "서브 펀치(110→38Hz) + 미드 크랙 + 필터드 테일", defaultDurationSec: 0.7 },
	{ id: "sub_drop", nameKo: "서브 드롭", description: "808 스타일 깊은 피치 드롭(95→30Hz) + 새츄레이션", defaultDurationSec: 0.95 },
	{ id: "riser", nameKo: "라이저", description: "지수 상승 노이즈·신스 스윕 + 컷 직전 15ms 브리드 갭", defaultDurationSec: 1.2 },
	{ id: "glitch", nameKo: "글리치", description: "짧은 스태터·비트크러시·스테레오 점프", defaultDurationSec: 0.22 },
	{ id: "room_tone", nameKo: "룸 톤", description: "자연스러운 저레벨 핑크/브라운 앰비언스(루프 친화)", defaultDurationSec: 5.0 },
	{ id: "whip_whoosh", nameKo: "휩 우쉬", description: "빠른 도플러 피치·스테레오 휩팬 스우시", defaultDurationSec: 0.34 },
	{ id: "soft_swoosh", nameKo: "소프트 스우시", description: "부드럽고 공기감 있는 장면 전환 스우시", defaultDurationSec: 0.45 },
	{ id: "film_click", nameKo: "필름 클릭", description: "미세한 아날로그 릴·셔터 기계식 더블 클릭", defaultDurationSec: 0.065 },
	{ id: "warm_pad_swell", nameKo: "웜 패드 스웰", description: "장면·챕터 전환용 따뜻한 화성 스웰", defaultDurationSec: 1.4 },
	{ id: "page_turn", nameKo: "페이지 턴", description: "종이·책장·카드 넘김 질감 효과음", defaultDurationSec: 0.38 },
	{ id: "vinyl_crackle", nameKo: "바이닐 크래클", description: "감성·빈티지 톤용 초저볼륨 레코드 텍스처", defaultDurationSec: 4.0 },
	{ id: "tape_stop", nameKo: "테이프 스톱", description: "아날로그 테이프 감속·정지 전환음", defaultDurationSec: 0.55 },
];

export function isSfxPreset(v: string | undefined): v is SfxPresetId {
	return Boolean(v && SFX_PRESETS.some(p => p.id === v));
}

export function getSfxPresetSpec(id: SfxPresetId): SfxPresetSpec {
	return SFX_PRESETS.find(p => p.id === id)!;
}

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const PEAK_CEILING = Math.pow(10, -1.5 / 20);

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function panGains(pan: number): [number, number] {
	const clamped = Math.max(-1, Math.min(1, pan));
	const angle = ((clamped + 1) * Math.PI) / 4;
	return [Math.cos(angle), Math.sin(angle)];
}

export function clampNum(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
}

function softLimit(x: number, drive = 1.4): number {
	const norm = Math.tanh(drive);
	return Math.tanh(x * drive) / norm;
}

function applyMicroFade(left: Float32Array, right: Float32Array, fadeInSec = 0.004, fadeOutSec = 0.008): void {
	const n = left.length;
	const inN = Math.min(Math.floor(n / 3), Math.max(8, Math.round(fadeInSec * SAMPLE_RATE)));
	const outN = Math.min(Math.floor(n / 3), Math.max(16, Math.round(fadeOutSec * SAMPLE_RATE)));
	for (let i = 0; i < inN; i++) {
		const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / inN);
		left[i] = left[i]! * g;
		right[i] = right[i]! * g;
	}
	for (let i = 0; i < outN; i++) {
		const idx = n - 1 - i;
		const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / outN);
		left[idx] = left[idx]! * g;
		right[idx] = right[idx]! * g;
	}
}

export type SynthSfxOptions = {
	durationSec?: number;
	pitch?: number;
	intensity?: number;
	pan?: number;
	seed?: number;
};

export type SynthSfxResult = {
	ok: true;
	preset: SfxPresetId;
	outPath: string;
	durationSec: number;
	sampleRate: number;
	channels: number;
	peakLevelDbfs: number;
	rmsLevelDbfs: number;
	bytes: number;
};

type PresetSampleResult = {
	left: Float32Array;
	right: Float32Array;
	targetCeiling: number;
	fadeIn: number;
	fadeOut: number;
};

type PresetRenderCtx = {
	n: number;
	dur: number;
	pitch: number;
	pan: number;
	left: Float32Array;
	right: Float32Array;
	rand: () => number;
	white: () => number;
	baseL: number;
	baseR: number;
};

function renderCorePresetSamples(preset: SfxPresetId, ctx: PresetRenderCtx): PresetSampleResult | null {
	const { n, pitch, pan, left, right, white, baseL, baseR } = ctx;

	if (preset === "whoosh" || preset === "whoosh_heavy" || preset === "swish") {
		const isSwish = preset === "swish";
		const isHeavy = preset === "whoosh_heavy";
		let lp = 0;
		let bp = 0;
		let bodyPhase = 0;
		let airLp = 0;
		for (let i = 0; i < n; i++) {
			const u = i / n;
			const env = isSwish
				? Math.sin(Math.PI * Math.pow(u, 0.72)) * Math.exp(-u * 1.4)
				: Math.pow(Math.sin(Math.PI * Math.pow(u, 0.85)), 1.35);
			const fc = isSwish
				? (900 + 4200 * Math.sin(Math.PI * Math.pow(u, 0.75))) * pitch
				: (200 + 2600 * Math.pow(Math.sin(Math.PI * u), 1.6) + 150 * u) * pitch;
			const f = clampNum(2 * Math.sin((Math.PI * clampNum(fc, 60, 14000)) / SAMPLE_RATE), 0.005, 1.4);
			const q = isSwish ? 0.55 : 0.75;
			const x = white();
			const hp = x - lp - q * bp;
			bp += f * hp;
			lp += f * bp;
			airLp = airLp * 0.65 + (x - lp) * 0.35;
			let sig = (bp * 0.82 + airLp * 0.25) * env;
			if (isHeavy) {
				const bodyFreq = (65 + 75 * Math.sin(Math.PI * u)) * pitch;
				bodyPhase += (2 * Math.PI * bodyFreq) / SAMPLE_RATE;
				sig += Math.sin(bodyPhase) * env * 0.58;
			}
			const sweepPan = clampNum(pan + (u * 2 - 1) * (isSwish ? 0.45 : 0.65), -1, 1);
			const [pL, pR] = panGains(sweepPan);
			left[i] = sig * pL;
			right[i] = sig * pR;
		}
		return { left, right, targetCeiling: PEAK_CEILING, fadeIn: 0.006, fadeOut: 0.018 };
	}

	if (preset === "pop") {
		let phase = 0;
		for (let i = 0; i < n; i++) {
			const t = i / SAMPLE_RATE;
			const u = i / n;
			const freq = (u < 0.28 ? 180 + (340 * u) / 0.28 : 520 - (380 * (u - 0.28)) / 0.72) * pitch;
			phase += (2 * Math.PI * freq) / SAMPLE_RATE;
			const body = Math.sin(phase) * Math.exp(-t * 28) * Math.min(1, t / 0.004);
			const click = t < 0.005 ? white() * Math.exp(-t * 600) * 0.35 : 0;
			const s = body + click;
			left[i] = s * baseL;
			right[i] = s * baseR;
		}
		return { left, right, targetCeiling: PEAK_CEILING, fadeIn: 0.002, fadeOut: 0.008 };
	}

	if (preset === "tick") {
		for (let i = 0; i < n; i++) {
			const t = i / SAMPLE_RATE;
			const env = Math.exp(-t * 110);
			const s =
				(Math.sin(2 * Math.PI * 2150 * pitch * t) * 0.65 +
					Math.sin(2 * Math.PI * 3080 * pitch * t) * 0.45 +
					(t < 0.002 ? white() * 0.5 : 0)) *
				env;
			left[i] = s * baseL;
			right[i] = s * baseR;
		}
		return { left, right, targetCeiling: PEAK_CEILING * 0.9, fadeIn: 0.001, fadeOut: 0.004 };
	}

	if (preset === "click_soft") {
		let lp = 0;
		let phase = 0;
		for (let i = 0; i < n; i++) {
			const t = i / SAMPLE_RATE;
			const freq = (180 + 220 * Math.exp(-t * 90)) * pitch;
			phase += (2 * Math.PI * freq) / SAMPLE_RATE;
			lp = lp * 0.8 + white() * 0.2;
			const body = Math.sin(phase) * Math.exp(-t * 65);
			const tap = lp * Math.exp(-t * 180) * 0.55;
			const s = body * 0.8 + tap;
			left[i] = s * baseL;
			right[i] = s * baseR;
		}
		return { left, right, targetCeiling: PEAK_CEILING * 0.85, fadeIn: 0.002, fadeOut: 0.006 };
	}

	if (preset === "chime" || preset === "ding_bright") {
		const baseFreq = (preset === "ding_bright" ? 1046.5 : 783.99) * pitch;
		const partials =
			preset === "ding_bright"
				? [
						{ ratio: 1, amp: 0.55, decay: 3.6 },
						{ ratio: 1.498, amp: 0.42, decay: 4.1 },
						{ ratio: 2.0, amp: 0.26, decay: 6.0 },
						{ ratio: 3.01, amp: 0.14, decay: 8.5 },
					]
				: [
						{ ratio: 1, amp: 0.5, decay: 2.4 },
						{ ratio: 2, amp: 0.28, decay: 3.6 },
						{ ratio: 3, amp: 0.16, decay: 5.0 },
						{ ratio: 4.02, amp: 0.1, decay: 6.2 },
					];
		const haasDelay = Math.round(0.003 * SAMPLE_RATE);
		for (let i = 0; i < n; i++) {
			const t = i / SAMPLE_RATE;
			const attack = Math.min(1, t / 0.005);
			let sL = 0;
			let sR = 0;
			for (const p of partials) {
				const env = Math.exp(-t * p.decay) * attack;
				sL += Math.sin(2 * Math.PI * baseFreq * p.ratio * t) * p.amp * env;
				const tR = Math.max(0, (i - haasDelay) / SAMPLE_RATE);
				sR += Math.sin(2 * Math.PI * baseFreq * p.ratio * 1.003 * tR) * p.amp * Math.exp(-tR * p.decay) * attack;
			}
			left[i] = sL * baseL + sR * baseL * 0.2;
			right[i] = sR * baseR + sL * baseR * 0.2;
		}
		return { left, right, targetCeiling: PEAK_CEILING, fadeIn: 0.003, fadeOut: 0.03 };
	}

	if (preset === "impact" || preset === "sub_drop") {
		const isSub = preset === "sub_drop";
		let phase = 0;
		let lp = 0;
		let hpPrev = 0;
		for (let i = 0; i < n; i++) {
			const t = i / SAMPLE_RATE;
			const u = i / n;
			const startF = isSub ? 95 : 112;
			const endF = isSub ? 30 : 38;
			const dropRate = isSub ? 3.8 : 9.5;
			const freq = (endF + (startF - endF) * Math.exp(-t * dropRate)) * pitch;
			phase += (2 * Math.PI * freq) / SAMPLE_RATE;
			const subEnv = Math.exp(-t * (isSub ? 2.4 : 4.2)) * Math.min(1, t / 0.003);
			const sub = Math.sin(phase) * subEnv;
			if (isSub) {
				const s = softLimit(sub * 1.35, 1.8) * (1 - Math.pow(u, 4) * 0.35);
				left[i] = s * baseL;
				right[i] = s * baseR;
			} else {
				const w = white();
				const crack = (w - hpPrev) * Math.exp(-t * 55) * 0.7;
				hpPrev = w * 0.65 + hpPrev * 0.35;
				const alpha = clampNum(0.28 * Math.exp(-t * 3.5) + 0.03, 0.02, 0.35);
				lp += alpha * (w - lp);
				const tail = lp * Math.exp(-t * 4.5) * 0.55;
				const s = softLimit(sub * 0.95 + crack + tail, 1.5);
				const spread = white() * Math.exp(-t * 6) * 0.08;
				left[i] = (s + spread) * baseL;
				right[i] = (s - spread) * baseR;
			}
		}
		return { left, right, targetCeiling: PEAK_CEILING, fadeIn: 0.002, fadeOut: 0.025 };
	}

	if (preset === "riser") {
		const breathSamples = Math.min(Math.floor(n * 0.12), Math.round(0.015 * SAMPLE_RATE));
		const activeN = Math.max(128, n - breathSamples);
		let lp = 0;
		let bp = 0;
		let p1 = 0;
		let p2 = 0;
		for (let i = 0; i < activeN; i++) {
			const u = i / activeN;
			const expU = (Math.exp(3.2 * u) - 1) / (Math.exp(3.2) - 1);
			const fc = (180 + 6200 * expU) * pitch;
			const f = clampNum(2 * Math.sin((Math.PI * clampNum(fc, 80, 14000)) / SAMPLE_RATE), 0.01, 1.35);
			const x = white();
			const hp = x - lp - 0.6 * bp;
			bp += f * hp;
			lp += f * bp;
			const synthF = (160 + 480 * expU) * pitch;
			p1 += (2 * Math.PI * synthF) / SAMPLE_RATE;
			p2 += (2 * Math.PI * synthF * 1.498) / SAMPLE_RATE;
			const synth = (Math.sin(p1) * 0.5 + Math.sin(p2) * 0.3) * expU * 0.45;
			const tailCut = i > activeN - 120 ? (activeN - i) / 120 : 1;
			const env = (0.08 + 0.92 * expU) * tailCut;
			const sig = (bp * 0.72 + synth) * env;
			const wid = Math.sin(u * Math.PI * 6) * 0.18;
			const [pL, pR] = panGains(clampNum(pan + wid, -1, 1));
			left[i] = sig * pL;
			right[i] = sig * pR;
		}
		return { left, right, targetCeiling: PEAK_CEILING, fadeIn: 0.02, fadeOut: 0.002 };
	}

	if (preset === "glitch") {
		const sliceLen = Math.max(128, Math.floor(n / 6));
		let hold = 0;
		let holdCount = 0;
		for (let i = 0; i < n; i++) {
			const sliceIdx = Math.floor(i / sliceLen);
			const gate = sliceIdx % 2 === 0 || (sliceIdx === 3 && i % sliceLen < sliceLen * 0.55) ? 1 : 0.15;
			const step = 3 + ((sliceIdx * 7) % 11);
			if (holdCount <= 0) {
				const raw = white() * 0.6 + Math.sin((2 * Math.PI * (420 + sliceIdx * 310) * pitch * i) / SAMPLE_RATE) * 0.55;
				hold = Math.round(raw * 6) / 6;
				holdCount = step;
			}
			holdCount--;
			const s = hold * gate * Math.exp(-(i / n) * 1.2);
			const jumpPan = sliceIdx % 2 === 0 ? clampNum(pan - 0.55, -1, 1) : clampNum(pan + 0.55, -1, 1);
			const [pL, pR] = panGains(jumpPan);
			left[i] = s * pL;
			right[i] = s * pR;
		}
		return { left, right, targetCeiling: PEAK_CEILING * 0.92, fadeIn: 0.002, fadeOut: 0.006 };
	}

	return null;
}

function renderExtendedPresetSamples(preset: SfxPresetId, ctx: PresetRenderCtx): PresetSampleResult {
	const { n, dur, pitch, pan, left, right, rand, white, baseL, baseR } = ctx;

	if (preset === "whip_whoosh") {
		let lp = 0;
		let bp = 0;
		let bodyPhase = 0;
		let airPrev = 0;
		const panDir = pan < 0 ? -1 : 1;
		for (let i = 0; i < n; i++) {
			const u = i / n;
			const peakShape = Math.sin(Math.PI * Math.pow(u, 0.72));
			const env = Math.pow(Math.max(0, peakShape), 1.45) * Math.exp(-u * 0.85);
			const doppler = 1.28 - 0.58 * u;
			const fc = (420 + 4600 * Math.pow(Math.max(0, peakShape), 1.65) * doppler) * pitch;
			const f = clampNum(2 * Math.sin((Math.PI * clampNum(fc, 80, 14500)) / SAMPLE_RATE), 0.006, 1.42);
			const x = white();
			const hp = x - lp - 0.52 * bp;
			bp += f * hp;
			lp += f * bp;
			const air = (x - airPrev) * 0.35;
			airPrev = x * 0.65 + airPrev * 0.35;
			const bodyFreq = (260 * Math.exp(-u * 2.2) + 75) * pitch;
			bodyPhase += (2 * Math.PI * bodyFreq) / SAMPLE_RATE;
			const sig = softLimit((bp * 0.88 + air * 0.24 + Math.sin(bodyPhase) * 0.42) * env, 1.35);
			const sweepPan = clampNum(pan * 0.25 + panDir * (u * 2 - 1) * 0.82, -1, 1);
			const [pL, pR] = panGains(sweepPan);
			left[i] = sig * pL;
			right[i] = sig * pR;
		}
		return { left, right, targetCeiling: PEAK_CEILING, fadeIn: 0.004, fadeOut: 0.014 };
	}

	if (preset === "soft_swoosh") {
		let lp = 0;
		let bp = 0;
		let b0 = 0;
		let b1 = 0;
		let b2 = 0;
		for (let i = 0; i < n; i++) {
			const u = i / n;
			const env = Math.pow(Math.sin(Math.PI * u), 1.65);
			const fc = (260 + 1450 * Math.sin(Math.PI * Math.pow(u, 0.9))) * pitch;
			const f = clampNum(2 * Math.sin((Math.PI * clampNum(fc, 80, 9500)) / SAMPLE_RATE), 0.005, 1.15);
			const w = white();
			b0 = 0.996 * b0 + w * 0.08;
			b1 = 0.975 * b1 + w * 0.16;
			b2 = 0.9 * b2 + w * 0.3;
			const pink = (b0 + b1 + b2 + w * 0.25) * 0.38;
			const hp = pink - lp - 1.05 * bp;
			bp += f * hp;
			lp += f * bp;
			const sig = (bp * 0.85 + lp * 0.25) * env;
			const sweepPan = clampNum(pan + (u * 2 - 1) * 0.34, -1, 1);
			const [pL, pR] = panGains(sweepPan);
			left[i] = sig * pL;
			right[i] = sig * pR;
		}
		return { left, right, targetCeiling: PEAK_CEILING * 0.88, fadeIn: 0.012, fadeOut: 0.024 };
	}

	if (preset === "film_click") {
		let lp = 0;
		let hpPrev = 0;
		const latchTime = Math.min(dur * 0.36, 0.021);
		for (let i = 0; i < n; i++) {
			const t = i / SAMPLE_RATE;
			const w = white();
			const hp = w - hpPrev;
			hpPrev = w * 0.72 + hpPrev * 0.28;
			lp = lp * 0.78 + w * 0.22;
			const primary =
				(Math.sin(2 * Math.PI * 1420 * pitch * t) * 0.45 +
					Math.sin(2 * Math.PI * 2880 * pitch * t) * 0.35 +
					hp * 0.75) *
				Math.exp(-t * 240);
			const dt = t - latchTime;
			const latch =
				dt >= 0
					? (Math.sin(2 * Math.PI * 960 * pitch * dt) * 0.4 + lp * 0.55) * Math.exp(-dt * 190) * 0.62
					: 0;
			const sig = primary + latch;
			left[i] = sig * baseL;
			right[i] = (sig * 0.94 + latch * 0.08) * baseR;
		}
		return { left, right, targetCeiling: PEAK_CEILING * 0.82, fadeIn: 0.001, fadeOut: 0.005 };
	}

	if (preset === "warm_pad_swell") {
		const ratios = [1, 1.12246, 1.4983, 2.0, 2.24492];
		const amps = [0.36, 0.22, 0.28, 0.2, 0.12];
		const baseFreq = 220 * pitch;
		let lpL = 0;
		let lpR = 0;
		for (let i = 0; i < n; i++) {
			const t = i / SAMPLE_RATE;
			const u = i / n;
			const attack = Math.pow(Math.sin((Math.PI * Math.min(1, u / 0.62)) / 2), 1.5);
			const release = u <= 0.56 ? 1 : Math.pow(Math.cos(((u - 0.56) / 0.44) * (Math.PI / 2)), 1.45);
			const env = attack * release;
			const cutoff = 320 + 1850 * env;
			const alpha = clampNum((2 * Math.PI * cutoff) / (SAMPLE_RATE + 2 * Math.PI * cutoff), 0.01, 0.65);
			let sL = 0;
			let sR = 0;
			for (let k = 0; k < ratios.length; k++) {
				const fL = baseFreq * ratios[k]! * (1 - 0.0022 * ((k % 2) * 2 - 1));
				const fR = baseFreq * ratios[k]! * (1 + 0.0026 * ((k % 2) * 2 - 1));
				const phaseOff = k * 0.7;
				sL += Math.sin(2 * Math.PI * fL * t + phaseOff) * amps[k]!;
				sR += Math.sin(2 * Math.PI * fR * t + phaseOff + 0.18) * amps[k]!;
			}
			lpL += alpha * (sL * env - lpL);
			lpR += alpha * (sR * env - lpR);
			left[i] = lpL * baseL + lpR * baseL * 0.18;
			right[i] = lpR * baseR + lpL * baseR * 0.18;
		}
		return { left, right, targetCeiling: PEAK_CEILING * 0.85, fadeIn: 0.04, fadeOut: 0.08 };
	}

	if (preset === "page_turn") {
		let lp = 0;
		let bp = 0;
		let hpPrev = 0;
		let settlePhase = 0;
		for (let i = 0; i < n; i++) {
			const u = i / n;
			const w = white();
			const liftEnv = u < 0.28 ? Math.sin((Math.PI * u) / 0.28) * 0.55 : 0;
			const sweepU = clampNum((u - 0.14) / 0.72, 0, 1);
			const flutter = 0.82 + 0.18 * Math.sin(2 * Math.PI * 19 * u);
			const sweepEnv = u >= 0.14 && u <= 0.86 ? Math.pow(Math.sin(Math.PI * sweepU), 1.35) * flutter : 0;
			const settleU = clampNum((u - 0.72) / 0.28, 0, 1);
			const settleEnv = u >= 0.72 ? Math.sin(Math.PI * settleU) * Math.exp(-settleU * 2.5) * 0.45 : 0;

			const fc = (1050 + 2350 * Math.sin(Math.PI * sweepU) + 1200 * liftEnv) * pitch;
			const f = clampNum(2 * Math.sin((Math.PI * clampNum(fc, 220, 12000)) / SAMPLE_RATE), 0.01, 1.3);
			const hp = w - lp - 0.72 * bp;
			bp += f * hp;
			lp += f * bp;
			const crisp = w - hpPrev;
			hpPrev = w * 0.78 + hpPrev * 0.22;

			settlePhase += (2 * Math.PI * 210 * pitch) / SAMPLE_RATE;
			const sig = bp * (sweepEnv * 0.9 + liftEnv * 0.45) + crisp * liftEnv * 0.35 + Math.sin(settlePhase) * settleEnv;
			const pagePan = clampNum(pan + (u * 2 - 1) * 0.42, -1, 1);
			const [pL, pR] = panGains(pagePan);
			left[i] = sig * pL;
			right[i] = sig * pR;
		}
		return { left, right, targetCeiling: PEAK_CEILING * 0.84, fadeIn: 0.004, fadeOut: 0.014 };
	}

	if (preset === "vinyl_crackle") {
		let b0 = 0;
		let b1 = 0;
		let b2 = 0;
		let hpL = 0;
		let hpR = 0;
		let popL = 0;
		let popR = 0;
		let popDecay = 0.92;
		for (let i = 0; i < n; i++) {
			const wL = white();
			const wR = white();
			b0 = 0.992 * b0 + wL * 0.08;
			b1 = 0.96 * b1 + wL * 0.15;
			b2 = 0.85 * b2 + wR * 0.22;
			const hissL = (b0 + b1 + wL * 0.14) * 0.12;
			const hissR = (b0 + b2 + wR * 0.14) * 0.12;
			hpL = hpL * 0.96 + hissL * 0.04;
			hpR = hpR * 0.96 + hissR * 0.04;

			const trig = rand();
			if (trig > 0.99945) {
				const amp = (0.35 + rand() * 0.65) * (rand() > 0.5 ? 1 : -1);
				const pPan = rand() * 2 - 1;
				const [cL, cR] = panGains(pPan);
				popL += amp * cL;
				popR += amp * cR;
				popDecay = 0.72 + rand() * 0.2;
			} else if (trig < 0.0018) {
				const dust = (0.1 + rand() * 0.22) * (rand() > 0.5 ? 1 : -1);
				popL += dust * 0.7;
				popR += dust * 0.7;
				popDecay = 0.62;
			}
			popL *= popDecay;
			popR *= popDecay;

			left[i] = (hissL - hpL + popL * 0.95) * baseL;
			right[i] = (hissR - hpR + popR * 0.95) * baseR;
		}
		return { left, right, targetCeiling: Math.pow(10, -23 / 20), fadeIn: 0.06, fadeOut: 0.06 };
	}

	if (preset === "tape_stop") {
		let p1 = 0;
		let p2 = 0;
		let p3 = 0;
		let lp = 0;
		for (let i = 0; i < n; i++) {
			const u = i / n;
			const speed = Math.pow(Math.max(0, 1 - u), 1.85);
			const fBase = (293.66 * speed + 24) * pitch;
			p1 += (2 * Math.PI * fBase) / SAMPLE_RATE;
			p2 += (2 * Math.PI * fBase * 1.498) / SAMPLE_RATE;
			p3 += (2 * Math.PI * fBase * 2.0) / SAMPLE_RATE;
			const tone = Math.sin(p1) * 0.5 + Math.sin(p2) * 0.3 + Math.sin(p3) * 0.16;
			const hiss = white() * 0.08 * speed;
			const raw = (tone + hiss) * (0.2 + 0.8 * Math.sqrt(speed));
			const alpha = clampNum(0.04 + 0.38 * speed, 0.02, 0.45);
			lp += alpha * (raw - lp);
			const stopClick = u > 0.92 && u < 0.96 ? white() * Math.exp(-(u - 0.92) * 90) * 0.32 : 0;
			const sig = softLimit(lp + stopClick, 1.3);
			left[i] = sig * baseL;
			right[i] = sig * baseR;
		}
		return { left, right, targetCeiling: PEAK_CEILING * 0.9, fadeIn: 0.005, fadeOut: 0.015 };
	}

	let b0 = 0;
	let b1 = 0;
	let b2 = 0;
	let b3 = 0;
	let b4 = 0;
	let b5 = 0;
	let b6 = 0;
	let brownL = 0;
	let brownR = 0;
	let hpL = 0;
	let hpR = 0;
	for (let i = 0; i < n; i++) {
		const wL = white();
		const wR = white();
		b0 = 0.99886 * b0 + wL * 0.0555179;
		b1 = 0.99332 * b1 + wL * 0.0750759;
		b2 = 0.969 * b2 + wL * 0.153852;
		b3 = 0.8665 * b3 + wL * 0.3104856;
		b4 = 0.55 * b4 + wL * 0.5329522;
		b5 = -0.7616 * b5 - wL * 0.016898;
		const pinkL = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + wL * 0.5362) * 0.06;
		b6 = wL * 0.115926;
		brownL = (brownL + 0.02 * wL) / 1.02;
		brownR = (brownR + 0.02 * wR) / 1.02;
		const rawL = pinkL * 0.55 + brownL * 0.9;
		const rawR = pinkL * 0.35 + brownR * 1.05;
		hpL = hpL * 0.994 + rawL * 0.006;
		hpR = hpR * 0.994 + rawR * 0.006;
		left[i] = (rawL - hpL) * baseL;
		right[i] = (rawR - hpR) * baseR;
	}
	return { left, right, targetCeiling: Math.pow(10, -24 / 20), fadeIn: 0.08, fadeOut: 0.08 };
}

function renderPresetSamples(
	preset: SfxPresetId,
	dur: number,
	pitch: number,
	pan: number,
	seed: number,
): PresetSampleResult {
	const n = Math.max(256, Math.round(dur * SAMPLE_RATE));
	const left = new Float32Array(n);
	const right = new Float32Array(n);
	const rand = mulberry32(seed);
	const white = () => rand() * 2 - 1;
	const [baseL, baseR] = panGains(pan);
	const ctx: PresetRenderCtx = { n, dur, pitch, pan, left, right, rand, white, baseL, baseR };
	return renderCorePresetSamples(preset, ctx) ?? renderExtendedPresetSamples(preset, ctx);
}

function encodeStereoWav16(left: Float32Array, right: Float32Array): Uint8Array {
	const frames = left.length;
	const dataBytes = frames * CHANNELS * 2;
	const buf = new ArrayBuffer(44 + dataBytes);
	const view = new DataView(buf);
	const writeStr = (off: number, str: string) => {
		for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
	};
	writeStr(0, "RIFF");
	view.setUint32(4, 36 + dataBytes, true);
	writeStr(8, "WAVE");
	writeStr(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, CHANNELS, true);
	view.setUint32(24, SAMPLE_RATE, true);
	view.setUint32(28, SAMPLE_RATE * CHANNELS * 2, true);
	view.setUint16(32, CHANNELS * 2, true);
	view.setUint16(34, 16, true);
	writeStr(36, "data");
	view.setUint32(40, dataBytes, true);

	let off = 44;
	for (let i = 0; i < frames; i++) {
		view.setInt16(off, Math.round(clampNum(left[i]!, -1, 1) * 32767), true);
		view.setInt16(off + 2, Math.round(clampNum(right[i]!, -1, 1) * 32767), true);
		off += 4;
	}
	return new Uint8Array(buf);
}

export function synthesizeSfxWav(preset: SfxPresetId, outPath: string, opts: SynthSfxOptions = {}): SynthSfxResult {
	const spec = getSfxPresetSpec(preset);
	const durationSec = opts.durationSec ?? spec.defaultDurationSec;
	if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > 60) {
		throw new Error(`유효하지 않은 --duration 값이에요: ${durationSec} (0 < d <= 60)`);
	}
	const pitch = opts.pitch ?? 1.0;
	if (!Number.isFinite(pitch) || pitch < 0.25 || pitch > 4.0) {
		throw new Error(`유효하지 않은 --pitch 값이에요: ${pitch} (0.25..4.0)`);
	}
	const intensity = opts.intensity ?? 0.85;
	if (!Number.isFinite(intensity) || intensity < 0 || intensity > 1) {
		throw new Error(`유효하지 않은 --intensity 값이에요: ${intensity} (0..1)`);
	}
	const pan = opts.pan ?? 0;
	if (!Number.isFinite(pan) || pan < -1 || pan > 1) {
		throw new Error(`유효하지 않은 --pan 값이에요: ${pan} (-1..1)`);
	}
	const seed = opts.seed !== undefined ? Math.trunc(opts.seed) : 42;
	if (!Number.isFinite(seed)) {
		throw new Error(`유효하지 않은 --seed 값이에요: ${opts.seed}`);
	}

	const rendered = renderPresetSamples(preset, durationSec, pitch, pan, seed);
	const { left, right } = rendered;
	applyMicroFade(left, right, rendered.fadeIn, rendered.fadeOut);

	let rawPeak = 0;
	for (let i = 0; i < left.length; i++) {
		const aL = Math.abs(left[i]!);
		const aR = Math.abs(right[i]!);
		if (aL > rawPeak) rawPeak = aL;
		if (aR > rawPeak) rawPeak = aR;
	}

	const levelScale =
		preset === "room_tone" || preset === "vinyl_crackle"
			? rendered.targetCeiling
			: rendered.targetCeiling * (0.25 + 0.75 * intensity);
	const gain = rawPeak > 1e-6 ? levelScale / rawPeak : 0;

	let peak = 0;
	let sumSq = 0;
	for (let i = 0; i < left.length; i++) {
		const cL = clampNum(softLimit(left[i]! * gain, 1.15), -PEAK_CEILING, PEAK_CEILING);
		const cR = clampNum(softLimit(right[i]! * gain, 1.15), -PEAK_CEILING, PEAK_CEILING);
		left[i] = cL;
		right[i] = cR;
		const aL = Math.abs(cL);
		const aR = Math.abs(cR);
		if (aL > peak) peak = aL;
		if (aR > peak) peak = aR;
		sumSq += cL * cL + cR * cR;
	}

	const rms = Math.sqrt(sumSq / Math.max(1, left.length * 2));
	const wav = encodeStereoWav16(left, right);
	const absOut = resolve(outPath);
	writeAtomicBuffer(absOut, wav);

	return {
		ok: true,
		preset,
		outPath: absOut,
		durationSec: Number((left.length / SAMPLE_RATE).toFixed(3)),
		sampleRate: SAMPLE_RATE,
		channels: CHANNELS,
		peakLevelDbfs: peak > 1e-9 ? Number((20 * Math.log10(peak)).toFixed(2)) : -120,
		rmsLevelDbfs: rms > 1e-9 ? Number((20 * Math.log10(rms)).toFixed(2)) : -120,
		bytes: wav.byteLength,
	};
}
