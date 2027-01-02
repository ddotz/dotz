export type MotionCurveKind = "spring" | "anticipation" | "overshoot" | "breathe" | "stagger";

export const MOTION_CURVE_KINDS: readonly MotionCurveKind[] = [
	"spring",
	"anticipation",
	"overshoot",
	"breathe",
	"stagger",
];

export function isMotionCurveKind(v: string | undefined): v is MotionCurveKind {
	return Boolean(v && MOTION_CURVE_KINDS.includes(v as MotionCurveKind));
}

export type SpringOptions = {
	stiffness?: number;
	damping?: number;
	mass?: number;
	from?: number;
	to?: number;
	initialVelocity?: number;
	precision?: number;
};

export type SpringState = {
	value: number;
	velocity: number;
	settled: boolean;
};

export type OrganicBreatheOptions = {
	periodSec?: number;
	amplitude?: number;
	phase?: number;
	base?: number;
};

export type StaggerCurve = "linear" | "ease-out" | "center-out";

export type StaggerOptions = {
	stepSec?: number;
	curve?: StaggerCurve;
	startSec?: number;
	totalSpanSec?: number;
};

export type SampleMotionCurveOptions = {
	fps?: number;
	durationSec?: number;
	from?: number;
	to?: number;
	stiffness?: number;
	damping?: number;
	mass?: number;
	initialVelocity?: number;
	precision?: number;
	pullback?: number;
	amount?: number;
	periodSec?: number;
	amplitude?: number;
	phase?: number;
	base?: number;
	count?: number;
	stepSec?: number;
	curve?: StaggerCurve;
	startSec?: number;
	totalSpanSec?: number;
};

export type MotionCurveSampleResult = {
	ok: true;
	kind: MotionCurveKind;
	fps: number;
	durationSec: number;
	frameCount: number;
	settleSec?: number;
	settleFrame?: number;
	values: number[];
	timesSec: number[];
	staggerSec?: number[];
	staggerFrames?: number[];
};

const BREATHE_NORM = 0.968349;

function clamp(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
}

function round6(n: number): number {
	return Math.round(n * 1_000_000) / 1_000_000;
}

function round4(n: number): number {
	return Math.round(n * 10_000) / 10_000;
}

function resolveSpringParams(opts: SpringOptions = {}) {
	const stiffness = opts.stiffness ?? 180;
	const damping = opts.damping ?? 20;
	const mass = opts.mass ?? 1;
	const from = opts.from ?? 0;
	const to = opts.to ?? 1;
	const initialVelocity = opts.initialVelocity ?? 0;
	const precision = opts.precision ?? 0.001;
	if (!Number.isFinite(stiffness) || stiffness <= 0) {
		throw new Error(`유효하지 않은 stiffness 값이에요: ${stiffness} (> 0)`);
	}
	if (!Number.isFinite(damping) || damping <= 0) {
		throw new Error(`유효하지 않은 damping 값이에요: ${damping} (> 0)`);
	}
	if (!Number.isFinite(mass) || mass <= 0) {
		throw new Error(`유효하지 않은 mass 값이에요: ${mass} (> 0)`);
	}
	if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(initialVelocity)) {
		throw new Error("spring from/to/initialVelocity는 유한한 숫자여야 해요");
	}
	if (!Number.isFinite(precision) || precision <= 0) {
		throw new Error(`유효하지 않은 precision 값이에요: ${precision} (> 0)`);
	}
	return { stiffness, damping, mass, from, to, initialVelocity, precision };
}

export function springState(tSec: number, opts: SpringOptions = {}): SpringState {
	const { stiffness, damping, mass, from, to, initialVelocity, precision } = resolveSpringParams(opts);
	const span = Math.max(1, Math.abs(to - from));
	const dispTol = precision * span;
	const velTol = precision * span * 4;

	if (!Number.isFinite(tSec) || tSec <= 0) {
		return {
			value: from,
			velocity: initialVelocity,
			settled: Math.abs(from - to) <= dispTol && Math.abs(initialVelocity) <= velTol,
		};
	}

	const x0 = from - to;
	const v0 = initialVelocity;
	if (Math.abs(x0) < 1e-12 && Math.abs(v0) < 1e-12) {
		return { value: to, velocity: 0, settled: true };
	}

	const w0 = Math.sqrt(stiffness / mass);
	const zeta = damping / (2 * Math.sqrt(stiffness * mass));
	let disp = 0;
	let vel = 0;

	if (zeta < 1 - 1e-6) {
		const wd = w0 * Math.sqrt(1 - zeta * zeta);
		const decay = Math.exp(-zeta * w0 * tSec);
		const a = x0;
		const b = (v0 + zeta * w0 * x0) / wd;
		const cosT = Math.cos(wd * tSec);
		const sinT = Math.sin(wd * tSec);
		disp = decay * (a * cosT + b * sinT);
		vel = decay * ((-zeta * w0 * a + wd * b) * cosT + (-zeta * w0 * b - wd * a) * sinT);
	} else if (Math.abs(zeta - 1) <= 1e-6) {
		const decay = Math.exp(-w0 * tSec);
		const c2 = v0 + w0 * x0;
		disp = decay * (x0 + c2 * tSec);
		vel = decay * (c2 - w0 * (x0 + c2 * tSec));
	} else {
		const s = Math.sqrt(zeta * zeta - 1);
		const r1 = -w0 * (zeta - s);
		const r2 = -w0 * (zeta + s);
		const c1 = (v0 - r2 * x0) / (r1 - r2);
		const c2 = x0 - c1;
		const e1 = Math.exp(r1 * tSec);
		const e2 = Math.exp(r2 * tSec);
		disp = c1 * e1 + c2 * e2;
		vel = c1 * r1 * e1 + c2 * r2 * e2;
	}

	const settled = Math.abs(disp) <= dispTol && Math.abs(vel) <= velTol;
	return {
		value: to + disp,
		velocity: vel,
		settled,
	};
}

export function springValue(tSec: number, opts: SpringOptions = {}): number {
	return springState(tSec, opts).value;
}

export function estimateSpringSettleSec(opts: SpringOptions = {}): number {
	const p = resolveSpringParams(opts);
	const span = Math.max(1, Math.abs(p.to - p.from));
	const dispTol = p.precision * span;
	const velTol = p.precision * span * 4;
	const stepSec = 1 / 120;
	const maxSec = 12;
	const holdSteps = 18;
	let consecutive = 0;
	let candidateSec = 0;
	const totalSteps = Math.ceil(maxSec / stepSec);

	for (let i = 0; i <= totalSteps; i++) {
		const t = i * stepSec;
		const st = springState(t, p);
		const near = Math.abs(st.value - p.to) <= dispTol && Math.abs(st.velocity) <= velTol;
		if (near) {
			if (consecutive === 0) candidateSec = t;
			consecutive++;
			if (consecutive >= holdSteps) {
				return round4(candidateSec);
			}
		} else {
			consecutive = 0;
		}
	}
	return maxSec;
}

export function estimateSpringSettleFrames(fps: number, opts: SpringOptions = {}): number {
	if (!Number.isFinite(fps) || fps <= 0) {
		throw new Error(`유효하지 않은 fps 값이에요: ${fps} (> 0)`);
	}
	return Math.max(1, Math.ceil(estimateSpringSettleSec(opts) * fps));
}

export function anticipationEase(u: number, pullback = 0.18): number {
	const t = clamp(Number.isFinite(u) ? u : 0, 0, 1);
	if (t <= 0) return 0;
	if (t >= 1) return 1;
	const pb = clamp(Number.isFinite(pullback) ? pullback : 0.18, 0, 0.65);
	if (pb <= 1e-6) {
		const p = 1 - Math.pow(1 - t, 2);
		return p * p * (3 - 2 * p);
	}
	const split = 0.28;
	if (t <= split) {
		const s = t / split;
		return -pb * (s * s * (3 - 2 * s));
	}
	const s = (t - split) / (1 - split);
	const p = 1 - Math.pow(1 - s, 2);
	const ease = p * p * (3 - 2 * p);
	return -pb + (1 + pb) * ease;
}

export function overshootEase(u: number, amount = 0.14): number {
	const t = clamp(Number.isFinite(u) ? u : 0, 0, 1);
	if (t <= 0) return 0;
	if (t >= 1) return 1;
	const ov = clamp(Number.isFinite(amount) ? amount : 0.14, 0, 0.65);
	if (ov <= 1e-6) {
		return 1 - Math.pow(1 - t, 3);
	}
	const peakU = 0.68;
	if (t <= peakU) {
		const s = t / peakU;
		const e = 1 - Math.pow(1 - s, 3);
		return (1 + ov) * e;
	}
	const s = (t - peakU) / (1 - peakU);
	const e = s * s * (3 - 2 * s);
	return 1 + ov * (1 - e);
}

export function organicBreathe(tSec: number, opts: OrganicBreatheOptions = {}): number {
	const periodSec = opts.periodSec ?? 4.0;
	const amplitude = opts.amplitude ?? 0.02;
	const phase = opts.phase ?? 0;
	const base = opts.base ?? 0;
	if (!Number.isFinite(periodSec) || periodSec <= 0) {
		throw new Error(`유효하지 않은 periodSec 값이에요: ${periodSec} (> 0)`);
	}
	const t = Number.isFinite(tSec) ? tSec : 0;
	const w = (2 * Math.PI * t) / periodSec + phase;
	const raw = (0.78 * Math.sin(w) + 0.22 * Math.sin(2 * w - Math.PI / 4)) / BREATHE_NORM;
	return base + amplitude * raw;
}

export function staggerTimes(count: number, opts: StaggerOptions = {}): number[] {
	const n = Math.trunc(count);
	if (!Number.isFinite(n) || n <= 0) return [];
	const stepSec = opts.stepSec ?? 0.08;
	const curve: StaggerCurve = opts.curve ?? "linear";
	const startSec = opts.startSec ?? 0;
	if (!Number.isFinite(stepSec) || stepSec < 0) {
		throw new Error(`유효하지 않은 stepSec 값이에요: ${stepSec} (>= 0)`);
	}
	if (!Number.isFinite(startSec) || startSec < 0) {
		throw new Error(`유효하지 않은 startSec 값이에요: ${startSec} (>= 0)`);
	}
	if (n === 1) return [round4(startSec)];

	const span = opts.totalSpanSec !== undefined ? Math.max(0, opts.totalSpanSec) : stepSec * (n - 1);
	const out: number[] = [];
	const mid = (n - 1) / 2;

	for (let i = 0; i < n; i++) {
		let norm = 0;
		if (curve === "linear") {
			norm = i / (n - 1);
		} else if (curve === "ease-out") {
			const u = i / (n - 1);
			norm = 1 - Math.pow(1 - u, 2);
		} else {
			norm = mid > 0 ? Math.abs(i - mid) / mid : 0;
		}
		out.push(round4(startSec + span * norm));
	}
	return out;
}

export function sampleMotionCurve(kind: MotionCurveKind, opts: SampleMotionCurveOptions = {}): MotionCurveSampleResult {
	if (!isMotionCurveKind(kind)) {
		throw new Error(`지원하지 않는 모션 커브 종류예요: "${kind}" (${MOTION_CURVE_KINDS.join(" | ")})`);
	}
	const fps = opts.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
		throw new Error(`유효하지 않은 fps 값이에요: ${fps} (0 < fps <= 240)`);
	}

	if (kind === "stagger") {
		const count = opts.count ?? 5;
		const times = staggerTimes(count, {
			stepSec: opts.stepSec,
			curve: opts.curve,
			startSec: opts.startSec,
			totalSpanSec: opts.totalSpanSec,
		});
		const maxTime = times.length > 0 ? Math.max(...times) : 0;
		const durationSec = round4(opts.durationSec ?? maxTime);
		const staggerFrames = times.map(t => Math.round(t * fps));
		return {
			ok: true,
			kind,
			fps,
			durationSec,
			frameCount: times.length,
			values: times,
			timesSec: times,
			staggerSec: times,
			staggerFrames,
		};
	}

	const from = opts.from ?? 0;
	const to = opts.to ?? 1;

	if (kind === "spring") {
		const springOpts: SpringOptions = {
			stiffness: opts.stiffness,
			damping: opts.damping,
			mass: opts.mass,
			from,
			to,
			initialVelocity: opts.initialVelocity,
			precision: opts.precision,
		};
		const settleSec = estimateSpringSettleSec(springOpts);
		const settleFrame = estimateSpringSettleFrames(fps, springOpts);
		const durationSec = round4(opts.durationSec ?? Math.max(settleSec, 1 / fps));
		if (!Number.isFinite(durationSec) || durationSec <= 0) {
			throw new Error(`유효하지 않은 durationSec 값이에요: ${durationSec}`);
		}
		const frameCount = Math.max(2, Math.round(durationSec * fps) + 1);
		const timesSec: number[] = [];
		const values: number[] = [];
		for (let i = 0; i < frameCount; i++) {
			const t = i / fps;
			timesSec.push(round4(t));
			values.push(round6(springValue(t, springOpts)));
		}
		return {
			ok: true,
			kind,
			fps,
			durationSec,
			frameCount,
			settleSec,
			settleFrame,
			values,
			timesSec,
		};
	}

	const defaultDur = kind === "breathe" ? (opts.periodSec ?? 4.0) : 1.0;
	const durationSec = round4(opts.durationSec ?? defaultDur);
	if (!Number.isFinite(durationSec) || durationSec <= 0) {
		throw new Error(`유효하지 않은 durationSec 값이에요: ${durationSec}`);
	}
	const frameCount = Math.max(2, Math.round(durationSec * fps) + 1);
	const timesSec: number[] = [];
	const values: number[] = [];

	for (let i = 0; i < frameCount; i++) {
		const t = i / fps;
		const u = frameCount > 1 ? i / (frameCount - 1) : 1;
		timesSec.push(round4(t));
		if (kind === "anticipation") {
			const e = anticipationEase(u, opts.pullback);
			values.push(round6(from + (to - from) * e));
		} else if (kind === "overshoot") {
			const e = overshootEase(u, opts.amount);
			values.push(round6(from + (to - from) * e));
		} else {
			values.push(
				round6(
					organicBreathe(t, {
						periodSec: opts.periodSec,
						amplitude: opts.amplitude,
						phase: opts.phase,
						base: opts.base,
					}),
				),
			);
		}
	}

	return {
		ok: true,
		kind,
		fps,
		durationSec,
		frameCount,
		values,
		timesSec,
	};
}
