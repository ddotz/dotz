import { organicBreathe } from "./motion-curves.ts";
import {
	resolveCanvasSize,
	type Compose25dCamera,
	type Compose25dCharacterGrounding,
	type Compose25dPlaneRole,
	type Compose25dSpec,
} from "./compose25d-spec.ts";
import type { SubtitleCue, SyncAnalysisResult } from "./sync.ts";

export type EvaluatedPlaneState = {
	id: string;
	role: Compose25dPlaneRole;
	path: string;
	z: number;
	tx: number;
	ty: number;
	scale: number;
	rotateDeg: number;
	opacity: number;
	blurPx: number;
	pivotX: number;
	pivotY: number;
	tintColor?: string;
	tintOpacity: number;
	depthMap?: string;
	depthStrength: number;
	focusDepth: number;
	bokehStrength: number;
};

export type EvaluatedCharacterState = {
	id: string;
	z: number;
	variantKey: string;
	variantPath: string;
	isBlinking: boolean;
	energy: number;
	cx: number;
	cy: number;
	boxH: number;
	scaleX: number;
	scaleY: number;
	rotateDeg: number;
	pivotX: number;
	pivotY: number;
	grounding: Required<Compose25dCharacterGrounding>;
};

export type EvaluatedParticle = {
	x: number;
	y: number;
	r: number;
	opacity: number;
};

export type EvaluatedSubtitleState = {
	text: string;
	elapsedSec: number;
	durationSec: number;
	progress: number;
};

export type EvaluatedFrameState = {
	frame: number;
	t: number;
	width: number;
	height: number;
	cameraZoom: number;
	cameraPanX: number;
	cameraPanY: number;
	cameraFovDeg: number;
	cameraYawDeg: number;
	cameraPitchDeg: number;
	cameraRollDeg: number;
	focusDepth: number;
	beatPunch: number;
	energy: number;
	planes: EvaluatedPlaneState[];
	characters: EvaluatedCharacterState[];
	particles: EvaluatedParticle[];
	subtitle: EvaluatedSubtitleState | null;
};

export function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function clampVal(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
}

function easeInOutSine(u: number): number {
	const c = clampVal(u, 0, 1);
	return -(Math.cos(Math.PI * c) - 1) / 2;
}

function buildBlinkSchedule(
	seed: number,
	durationSec: number,
	minIntervalSec: number,
	maxIntervalSec: number,
	blinkDurSec: number,
): Array<{ start: number; end: number }> {
	const rng = mulberry32(seed);
	const intervals: Array<{ start: number; end: number }> = [];
	let cursor = minIntervalSec * (0.45 + rng() * 0.45);
	while (cursor < durationSec) {
		intervals.push({ start: cursor, end: cursor + blinkDurSec });
		const gap = minIntervalSec + rng() * Math.max(0.1, maxIntervalSec - minIntervalSec);
		cursor += blinkDurSec + gap;
	}
	return intervals;
}

function sampleSyncEnergy(sync: Partial<SyncAnalysisResult> | null | undefined, t: number): number {
	const curve = sync?.energyCurveSmooth ?? sync?.energyCurve;
	if (!curve || curve.length === 0) return 0;
	const hz = sync?.energyCurveHz ?? sync?.fps ?? 30;
	const idx = clampVal(Math.round(t * hz), 0, curve.length - 1);
	return clampVal(curve[idx] ?? 0, 0, 1);
}

function computeBeatPunch(
	sync: Partial<SyncAnalysisResult> | null | undefined,
	t: number,
	strength: number,
	decaySec: number,
): number {
	if (strength <= 0 || decaySec <= 0 || !sync) return 0;
	const events = sync.beatsSec && sync.beatsSec.length > 0 ? sync.beatsSec : sync.onsetsSec ?? [];
	if (events.length === 0) return 0;
	let best = 0;
	for (const ev of events) {
		const dt = t - ev;
		if (dt >= 0 && dt <= decaySec) {
			const u = dt / decaySec;
			const impulse = Math.exp(-5.0 * u) * Math.sin(Math.PI * Math.min(1, u * 2.5 + 0.15));
			if (impulse > best) best = impulse;
		}
	}
	return best * strength;
}

function resolveSubtitleForTime(
	spec: Compose25dSpec,
	sync: Partial<SyncAnalysisResult> | null | undefined,
	t: number,
): EvaluatedSubtitleState | null {
	if (spec.subtitles?.enabled === false) return null;
	const cues: Array<{ startSec: number; endSec: number; text: string }> =
		spec.subtitles?.cues && spec.subtitles.cues.length > 0
			? spec.subtitles.cues
			: (sync?.subtitleCues as SubtitleCue[] | undefined) ?? [];
	for (const cue of cues) {
		if (t >= cue.startSec && t <= cue.endSec && cue.text.trim()) {
			const durationSec = Math.max(0.05, cue.endSec - cue.startSec);
			const elapsedSec = t - cue.startSec;
			return {
				text: cue.text.trim(),
				elapsedSec,
				durationSec,
				progress: clampVal(elapsedSec / durationSec, 0, 1),
			};
		}
	}
	return null;
}

export function evaluateCompose25dFrame(
	spec: Compose25dSpec,
	frame: number,
	sync?: Partial<SyncAnalysisResult> | null,
): EvaluatedFrameState {
	const { width, height } = resolveCanvasSize(spec);
	const fps = spec.fps;
	const t = frame / fps;
	const normT = clampVal(t / Math.max(0.001, spec.durationSec), 0, 1);

	const activeShot = spec.shots?.find(s => t >= s.startSec && t < s.endSec);
	const shotNormT = activeShot
		? clampVal((t - activeShot.startSec) / Math.max(0.001, activeShot.endSec - activeShot.startSec), 0, 1)
		: normT;

	const cam: Required<Compose25dCamera> = {
		move: activeShot?.camera?.move ?? spec.camera?.move ?? "truck-arc",
		panX: activeShot?.camera?.panX ?? spec.camera?.panX ?? 34,
		panY: activeShot?.camera?.panY ?? spec.camera?.panY ?? 10,
		zoomFrom: activeShot?.camera?.zoomFrom ?? spec.camera?.zoomFrom ?? 1.0,
		zoomTo: activeShot?.camera?.zoomTo ?? spec.camera?.zoomTo ?? 1.06,
		breatheAmp: activeShot?.camera?.breatheAmp ?? spec.camera?.breatheAmp ?? 0.007,
		breathePeriodSec: activeShot?.camera?.breathePeriodSec ?? spec.camera?.breathePeriodSec ?? 4.0,
		beatPunchStrength: activeShot?.camera?.beatPunchStrength ?? spec.camera?.beatPunchStrength ?? 0.022,
		beatPunchDecaySec: activeShot?.camera?.beatPunchDecaySec ?? spec.camera?.beatPunchDecaySec ?? 0.22,
		focalZ: activeShot?.camera?.focalZ ?? spec.camera?.focalZ ?? 1.0,
		depthBlurMaxPx: activeShot?.camera?.depthBlurMaxPx ?? spec.camera?.depthBlurMaxPx ?? 4.5,
		fovDeg: activeShot?.camera?.fovDeg ?? spec.camera?.fovDeg ?? 45,
		yawDeg: activeShot?.camera?.yawDeg ?? spec.camera?.yawDeg ?? 0,
		pitchDeg: activeShot?.camera?.pitchDeg ?? spec.camera?.pitchDeg ?? 0,
		rollDeg: activeShot?.camera?.rollDeg ?? spec.camera?.rollDeg ?? 0,
		orbitDeg: activeShot?.camera?.orbitDeg ?? spec.camera?.orbitDeg ?? 0,
	};

	const eased = easeInOutSine(shotNormT);
	let camPanX = 0;
	let camPanY = 0;
	let camZoom = cam.zoomFrom + (cam.zoomTo - cam.zoomFrom) * eased;

	if (cam.move === "pan-right") {
		camPanX = -cam.panX * (eased - 0.5) * 2;
	} else if (cam.move === "pan-left") {
		camPanX = cam.panX * (eased - 0.5) * 2;
	} else if (cam.move === "dolly-in") {
		camZoom = cam.zoomFrom + Math.max(0.05, cam.zoomTo - cam.zoomFrom) * eased;
	} else if (cam.move === "dolly-out") {
		camZoom = Math.max(cam.zoomFrom, cam.zoomTo) - Math.max(0.05, Math.abs(cam.zoomTo - cam.zoomFrom)) * eased;
	} else if (cam.move === "truck-arc") {
		camPanX = Math.sin(shotNormT * Math.PI) * cam.panX - cam.panX * 0.35;
		camPanY = -Math.sin(shotNormT * Math.PI * 2) * cam.panY * 0.5;
	} else if (cam.move === "drift") {
		camPanX = Math.sin(t * 0.65) * cam.panX * 0.55;
		camPanY = Math.cos(t * 0.48) * cam.panY * 0.55;
	}

	const breatheZoom = organicBreathe(t, { periodSec: cam.breathePeriodSec, amplitude: cam.breatheAmp });
	const beatPunch = computeBeatPunch(sync, t, cam.beatPunchStrength, cam.beatPunchDecaySec);
	const energy = sampleSyncEnergy(sync, t);
	const finalZoom = camZoom + breatheZoom + beatPunch;
	const orbitYawDeg = cam.orbitDeg !== 0 ? (eased - 0.5) * cam.orbitDeg : 0;
	const cameraYawDeg = cam.yawDeg * (eased - 0.5) * 2 + orbitYawDeg;
	const cameraPitchDeg = cam.pitchDeg * (eased - 0.5) * 2;
	const cameraRollDeg = cam.rollDeg * Math.sin(shotNormT * Math.PI);
	const focusDepth = clampVal(0.65 / Math.max(0.4, cam.focalZ), 0.1, 0.95);

	const planes: EvaluatedPlaneState[] = [...spec.planes]
		.sort((a, b) => b.z - a.z)
		.map(p => {
			const parallax = cam.focalZ / Math.max(0.25, p.z);
			const baseX = ((p.x ?? 0.5) - 0.5) * width;
			const baseY = ((p.y ?? 0.5) - 0.5) * height;
			const tx = baseX + camPanX * parallax;
			const ty = baseY + camPanY * parallax - beatPunch * 180 * parallax;
			const scale = (p.scale ?? 1.08) * (1 + (finalZoom - 1) * clampVal(parallax, 0.35, 1.45));
			const rotateDeg = p.swayAmpDeg
				? organicBreathe(t, { periodSec: p.swayPeriodSec ?? 5.0, amplitude: p.swayAmpDeg, phase: p.z })
				: 0;
			const autoBlur = p.z > cam.focalZ + 0.2 ? clampVal((p.z - cam.focalZ - 0.2) * 2.2, 0, cam.depthBlurMaxPx) : 0;
			return {
				id: p.id,
				role: p.role,
				path: p.path,
				z: p.z,
				tx,
				ty,
				scale,
				rotateDeg,
				opacity: clampVal(p.opacity ?? 1, 0, 1),
				blurPx: p.blurPx !== undefined ? Math.max(0, p.blurPx) : autoBlur,
				pivotX: p.pivotX ?? 0.5,
				pivotY: p.pivotY ?? 0.5,
				tintColor: p.tintColor,
				tintOpacity: clampVal(p.tintOpacity ?? 0, 0, 1),
				depthMap: p.depthMap,
				depthStrength: p.depthStrength !== undefined ? Math.max(0, p.depthStrength) : p.depthMap ? 0.06 : 0,
				focusDepth: p.focusDepth !== undefined ? clampVal(p.focusDepth, 0, 1) : focusDepth,
				bokehStrength: p.bokehStrength !== undefined ? Math.max(0, p.bokehStrength) : p.depthMap ? 0.2 : 0,
			};
		});

	const baseSeed = spec.seed ?? 42;
	const characters: EvaluatedCharacterState[] = (spec.characters ?? [])
		.slice()
		.sort((a, b) => b.z - a.z)
		.map((ch, idx) => {
			const parallax = cam.focalZ / Math.max(0.25, ch.z);
			const blinkEnabled = ch.blink?.enabled !== false && Boolean(ch.variants.blink);
			const blinks = blinkEnabled
				? buildBlinkSchedule(
						baseSeed + 101 + idx * 31,
						spec.durationSec,
						ch.blink?.minIntervalSec ?? 2.8,
						ch.blink?.maxIntervalSec ?? 4.4,
						ch.blink?.durationSec ?? 0.14,
					)
				: [];
			const isBlinking = blinks.some(b => t >= b.start && t <= b.end);

			const lipEnabled = ch.lipSync?.enabled !== false;
			const lowTh = ch.lipSync?.lowThreshold ?? 0.2;
			const highTh = ch.lipSync?.highThreshold ?? 0.55;
			const shotExpr = activeShot?.characterExpression?.[ch.id];

			let variantKey = "neutral";
			if (isBlinking && ch.variants.blink) {
				variantKey = "blink";
			} else if (lipEnabled && energy >= highTh && ch.variants.talkHigh) {
				variantKey = "talkHigh";
			} else if (lipEnabled && energy >= (lowTh + highTh) * 0.5 && ch.variants.talkMid) {
				variantKey = "talkMid";
			} else if (lipEnabled && energy >= lowTh && (ch.variants.talkLow || ch.variants.talkHigh)) {
				variantKey = ch.variants.talkLow ? "talkLow" : "talkHigh";
			} else if (shotExpr && ch.variants[shotExpr]) {
				variantKey = shotExpr;
			}

			const variantPath = ch.variants[variantKey] ?? ch.variants.neutral;
			const breatheY = organicBreathe(t, {
				periodSec: ch.breathe?.periodSec ?? 3.6,
				amplitude: ch.breathe?.ampY ?? 5,
				phase: idx * 0.7,
			});
			const breatheScale = organicBreathe(t, {
				periodSec: ch.breathe?.periodSec ?? 3.6,
				amplitude: ch.breathe?.ampScale ?? 0.014,
				phase: idx * 0.7 + 0.3,
			});
			const swayDeg = organicBreathe(t, {
				periodSec: ch.sway?.periodSec ?? 5.2,
				amplitude: ch.sway?.ampDeg ?? 1.2,
				phase: idx * 1.1,
			});

			const talkBounce = lipEnabled ? energy * 0.018 : 0;
			const baseScale = (ch.scale ?? 1) * (1 + (finalZoom - 1) * clampVal(parallax, 0.5, 1.35));
			const boxH = height * clampVal(ch.heightRatio ?? 0.62, 0.1, 1.25);
			const cx = ch.x * width + camPanX * parallax;
			const cy = ch.y * height + camPanY * parallax + breatheY - beatPunch * 120 * parallax;

			return {
				id: ch.id,
				z: ch.z,
				variantKey,
				variantPath,
				isBlinking,
				energy,
				cx,
				cy,
				boxH,
				scaleX: baseScale * (1 - breatheScale * 0.45),
				scaleY: baseScale * (1 + breatheScale + talkBounce),
				rotateDeg: swayDeg,
				pivotX: ch.pivotX ?? 0.5,
				pivotY: ch.pivotY ?? 0.88,
				grounding: {
					contactShadow: ch.grounding?.contactShadow ?? true,
					shadowOpacity: clampVal(ch.grounding?.shadowOpacity ?? 0.34, 0, 1),
					shadowOffsetY: ch.grounding?.shadowOffsetY ?? 10,
					shadowScaleX: ch.grounding?.shadowScaleX ?? 0.72,
					rimLightColor: ch.grounding?.rimLightColor ?? "#FFE6B8",
					rimLightAngleDeg: ch.grounding?.rimLightAngleDeg ?? -35,
					rimLightOpacity: clampVal(ch.grounding?.rimLightOpacity ?? 0.32, 0, 1),
					ambientTint: ch.grounding?.ambientTint ?? "#FFF4E0",
					ambientTintOpacity: clampVal(ch.grounding?.ambientTintOpacity ?? 0.05, 0, 0.5),
				},
			};
		});

	const particles: EvaluatedParticle[] = [];
	const pConf = spec.atmosphere?.particles;
	if (pConf && pConf.count > 0) {
		const rng = mulberry32(baseSeed + 777);
		const count = Math.min(80, Math.max(0, Math.trunc(pConf.count)));
		const speed = pConf.speed ?? 18;
		const sizeMin = pConf.sizeMin ?? 2;
		const sizeMax = pConf.sizeMax ?? 5;
		const baseOp = clampVal(pConf.opacity ?? 0.42, 0, 1);
		for (let i = 0; i < count; i++) {
			const x0 = rng() * width;
			const y0 = rng() * height;
			const r = sizeMin + rng() * Math.max(0.5, sizeMax - sizeMin);
			const vx = (rng() - 0.5) * speed * 0.6;
			const vy = -(0.4 + rng() * 0.8) * speed;
			const phase = rng() * Math.PI * 2;
			const x = (((x0 + vx * t + Math.sin(t * 0.9 + phase) * 14) % width) + width) % width;
			const y = (((y0 + vy * t) % height) + height) % height;
			const flicker = 0.65 + 0.35 * Math.sin(t * 1.8 + phase);
			particles.push({ x, y, r, opacity: baseOp * flicker });
		}
	}

	const subtitle = resolveSubtitleForTime(spec, sync, t);

	return {
		frame,
		t,
		width,
		height,
		cameraZoom: finalZoom,
		cameraPanX: camPanX,
		cameraPanY: camPanY,
		cameraFovDeg: cam.fovDeg,
		cameraYawDeg,
		cameraPitchDeg,
		cameraRollDeg,
		focusDepth,
		beatPunch,
		energy,
		planes,
		characters,
		particles,
		subtitle,
	};
}
