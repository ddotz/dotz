import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getPlatformSpec, isPlatform, type PlatformId } from "./catalog.ts";
import {
	lintShotPlan,
	type CameraMove,
	type ContinuityAnchor,
	type DirectionFreeze,
	type EnergyLevel,
	type PlanLintCode,
	type PlanLintIssue,
	type PlanLintReport,
	type PlanMode,
	type ShotLayerMode,
	type ShotPlan,
	type ShotScale,
	type ShotSfxCue,
	type ShotSpec,
} from "./shot-plan-lint.ts";
import { writeAtomic } from "./store.ts";
import type { SyncAnalysisResult } from "./sync.ts";

export { lintShotPlan };
export type {
	CameraMove,
	ContinuityAnchor,
	DirectionFreeze,
	EnergyLevel,
	PlanLintCode,
	PlanLintIssue,
	PlanLintReport,
	PlanMode,
	ShotLayerMode,
	ShotPlan,
	ShotScale,
	ShotSfxCue,
	ShotSpec,
};

export type DeriveTimingOptions = {
	fps?: number;
	beatSnap?: boolean;
	jcutSec?: number;
	lcutSec?: number;
	syncPath?: string;
	outPath?: string;
};

export type TransitionSfxCue = {
	timeSec: number;
	preset: string;
	gainDb: number;
	reason: string;
};

export type DerivedTimingResult = {
	ok: true;
	fps: number;
	totalDurationSec: number;
	totalFrames: number;
	beatSnappedCount: number;
	jcutSec: number;
	lcutSec: number;
	openingHookSec: number;
	outroBreathingSec: number;
	transitionSfxCues: TransitionSfxCue[];
	plan: ShotPlan;
	outPath?: string;
	summaryLines: string[];
};

export type PilotCheckItem = {
	id: "safe_zone" | "style_consistency" | "motion_grammar" | "av_sync";
	label: string;
	criteria: string;
};

export type PilotGateResult = {
	ok: true;
	title?: string;
	platform?: PlatformId;
	fps: number;
	totalShots: number;
	pilotShot: ShotSpec;
	directionFreeze?: DirectionFreeze;
	checklist: PilotCheckItem[];
	gateRule: string;
	summaryLines: string[];
};

const VALID_MODES = new Set<PlanMode>(["audio-first", "storyboard-first"]);
const VALID_LAYERS = new Set<ShotLayerMode>(["ai-plate", "code-overlay", "hybrid-3plane", "3d-cg"]);
const BEAT_SNAP_WINDOW_SEC = 0.2;

function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

export function loadShotPlan(planPath: string): ShotPlan {
	const abs = resolve(planPath);
	if (!existsSync(abs)) {
		throw new Error(`샷 플랜 파일을 찾을 수 없어요: ${abs}`);
	}
	const parsed = JSON.parse(readFileSync(abs, "utf8")) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("샷 플랜 JSON은 객체 형태여야 해요");
	}
	const plan = parsed as Partial<ShotPlan>;
	if (!plan.mode || !VALID_MODES.has(plan.mode)) {
		throw new Error(`유효하지 않은 plan.mode 값이에요: "${String(plan.mode ?? "")}" (audio-first | storyboard-first)`);
	}
	if (plan.platform !== undefined && !isPlatform(plan.platform)) {
		throw new Error(`유효하지 않은 plan.platform 값이에요: "${String(plan.platform)}"`);
	}
	if (!Array.isArray(plan.shots) || plan.shots.length === 0) {
		throw new Error("plan.shots는 1개 이상의 샷 배열이어야 해요");
	}
	for (let i = 0; i < plan.shots.length; i++) {
		const s = plan.shots[i] as Partial<ShotSpec> | undefined;
		if (!s || typeof s.id !== "string" || !s.id.trim()) {
			throw new Error(`shots[${i}]에 문자열 id가 필요해요`);
		}
		if (!s.layerMode || !VALID_LAYERS.has(s.layerMode)) {
			throw new Error(`shots[${i}](${s.id})의 layerMode가 유효하지 않아요: "${String(s.layerMode ?? "")}"`);
		}
	}
	return plan as ShotPlan;
}

export function loadSyncMap(syncPath: string): SyncAnalysisResult {
	const abs = resolve(syncPath);
	if (!existsSync(abs)) {
		throw new Error(`싱크 맵 파일을 찾을 수 없어요: ${abs}`);
	}
	const parsed = JSON.parse(readFileSync(abs, "utf8")) as Partial<SyncAnalysisResult>;
	if (!parsed || typeof parsed.durationSec !== "number" || !Number.isFinite(parsed.durationSec) || parsed.durationSec <= 0) {
		throw new Error("유효한 sync-map.json이 아니에요 (양수 durationSec 필요)");
	}
	return parsed as SyncAnalysisResult;
}

function nearestBeat(targetSec: number, beatsSec: readonly number[], maxDeltaSec: number): number | null {
	let best: number | null = null;
	let bestDiff = maxDeltaSec + 1e-9;
	for (const beat of beatsSec) {
		const diff = Math.abs(beat - targetSec);
		if (diff <= bestDiff) {
			bestDiff = diff;
			best = beat;
		}
	}
	return best;
}

function suggestTransitionSfx(
	shot: ShotSpec,
	startSec: number,
): TransitionSfxCue | null {
	const raw = shot.transitionIn?.trim().toLowerCase();
	if (!raw || raw === "cut" || raw === "none") return null;
	const lead = Math.min(shot.transitionDurSec ?? 0.35, 0.4) * 0.5;
	const timeSec = round3(Math.max(0, startSec - lead));
	const highEnergy = shot.energyLevel === "high" || shot.energyLevel === "peak";

	if (raw === "fade" || raw === "dissolve" || raw === "crossfade") {
		return {
			timeSec,
			preset: highEnergy ? "whoosh" : "chime",
			gainDb: highEnergy ? -12 : -16,
			reason: `${shot.id} ${raw} 전환 브리지`,
		};
	}
	if (
		raw === "wipeleft" ||
		raw === "wiperight" ||
		raw === "slideleft" ||
		raw === "slideright" ||
		raw === "smoothleft" ||
		raw === "smoothright" ||
		raw === "whip"
	) {
		return {
			timeSec,
			preset: "swish",
			gainDb: highEnergy ? -9 : -11,
			reason: `${shot.id} ${raw} 방향 전환 스윕`,
		};
	}
	if (raw === "zoomin" || raw === "circleopen" || raw === "zoom") {
		return {
			timeSec,
			preset: highEnergy ? "whoosh_heavy" : "whoosh",
			gainDb: highEnergy ? -9 : -10,
			reason: `${shot.id} ${raw} 줌·오픈 전환`,
		};
	}
	if (raw === "glitch" || raw === "flash") {
		return {
			timeSec,
			preset: "glitch",
			gainDb: -10,
			reason: `${shot.id} ${raw} 임팩트 전환`,
		};
	}
	if (raw === "impact" || raw === "hit" || raw === "slam") {
		return {
			timeSec,
			preset: "impact",
			gainDb: -9,
			reason: `${shot.id} ${raw} 강조 전환`,
		};
	}
	return {
		timeSec,
		preset: "whoosh",
		gainDb: -12,
		reason: `${shot.id} ${raw} 전환 브리지`,
	};
}

export function deriveShotPlanTiming(
	plan: ShotPlan,
	syncMap: SyncAnalysisResult,
	opts: DeriveTimingOptions = {},
): DerivedTimingResult {
	const fps = opts.fps ?? plan.fps ?? syncMap.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
		throw new Error(`유효하지 않은 fps 값이에요: ${fps}`);
	}
	const jcutSec = opts.jcutSec ?? 0.25;
	if (!Number.isFinite(jcutSec) || jcutSec < 0 || jcutSec > 5) {
		throw new Error(`유효하지 않은 --jcut 값이에요: ${jcutSec} (0~5초)`);
	}
	const lcutSec = opts.lcutSec ?? 0;
	if (!Number.isFinite(lcutSec) || lcutSec < 0 || lcutSec > 5) {
		throw new Error(`유효하지 않은 --lcut 값이에요: ${lcutSec} (0~5초)`);
	}

	const shots = plan.shots;
	const n = shots.length;
	const totalDur = syncMap.durationSec;
	const totalFrames = Math.max(n, Math.round(totalDur * fps));

	const subMap = new Map<number, { startSec: number; endSec: number }>();
	for (const cue of syncMap.subtitleCues ?? []) {
		subMap.set(cue.index, { startSec: cue.startSec, endSec: cue.endSec });
	}
	const subs = syncMap.subtitleCues ?? [];
	const speech = syncMap.speechSegments ?? [];
	const suggestedBounds = syncMap.suggestedShotBoundsSec ?? [];
	const usingUniformFallback = subs.length < n && speech.length < n && suggestedBounds.length < n - 1;

	const rawBoundsSec: number[] = new Array(n + 1);
	rawBoundsSec[0] = 0;
	rawBoundsSec[n] = totalDur;

	const explicitSubMapped = new Set<number>();
	for (let k = 1; k < n; k++) {
		const shot = shots[k]!;
		const mappedCue = shot.subtitleIndex !== undefined ? subMap.get(shot.subtitleIndex) : undefined;
		if (mappedCue) {
			rawBoundsSec[k] = mappedCue.startSec;
			explicitSubMapped.add(k);
		} else if (subs.length >= n) {
			const idx = Math.min(subs.length - 1, Math.floor((k * subs.length) / n));
			rawBoundsSec[k] = subs[idx]!.startSec;
		} else if (speech.length >= n) {
			const idx = Math.min(speech.length - 1, Math.floor((k * speech.length) / n));
			rawBoundsSec[k] = speech[idx]!.startSec;
		} else if (suggestedBounds.length >= n - 1) {
			const idx = Math.min(suggestedBounds.length - 1, Math.floor(((k - 1) * suggestedBounds.length) / (n - 1)));
			rawBoundsSec[k] = suggestedBounds[idx]!;
		} else {
			rawBoundsSec[k] = (totalDur * k) / n;
		}
	}

	if (n >= 2 && !explicitSubMapped.has(1) && rawBoundsSec[1]! > 3.0 && totalDur > 3.5) {
		const hookCap = round3(Math.min(3.0, totalDur * 0.4));
		rawBoundsSec[1] = hookCap;
		if (usingUniformFallback && n >= 3) {
			const outroReserve = round3(Math.min(0.6, totalDur * 0.08));
			const middleSpan = Math.max(0.5, totalDur - hookCap - outroReserve);
			for (let k = 2; k < n; k++) {
				rawBoundsSec[k] = round3(hookCap + (middleSpan * (k - 1)) / (n - 1));
			}
		}
	}

	let beatSnappedCount = 0;
	const beats = syncMap.beatsSec ?? [];
	if (opts.beatSnap && beats.length > 0) {
		for (let k = 1; k < n; k++) {
			const cand = nearestBeat(rawBoundsSec[k]!, beats, BEAT_SNAP_WINDOW_SEC);
			if (cand !== null && cand > rawBoundsSec[k - 1]! + 1 / fps && cand < totalDur - (n - k) / fps) {
				if (Math.abs(cand - rawBoundsSec[k]!) > 1e-6) beatSnappedCount++;
				rawBoundsSec[k] = cand;
			}
		}
	}

	const boundFrames: number[] = new Array(n + 1);
	boundFrames[0] = 0;
	boundFrames[n] = totalFrames;
	for (let k = 1; k < n; k++) {
		const minFrame = boundFrames[k - 1]! + 1;
		const maxFrame = totalFrames - (n - k);
		const candidate = Math.round(rawBoundsSec[k]! * fps);
		boundFrames[k] = Math.max(minFrame, Math.min(maxFrame, candidate));
	}

	const baseDurs = new Array<number>(n);
	for (let i = 0; i < n; i++) {
		baseDurs[i] = round3((boundFrames[i + 1]! - boundFrames[i]!) / fps);
	}

	const leadIns = new Array<number>(n).fill(0);
	const leadOuts = new Array<number>(n).fill(0);

	for (let b = 0; b < n - 1; b++) {
		const prevShot = shots[b]!;
		const nextShot = shots[b + 1]!;
		const prevDur = baseDurs[b]!;
		const nextDur = baseDurs[b + 1]!;
		const maxOverlap = Math.min(prevDur * 0.5, nextDur * 0.5);

		const explicitL = prevShot.lcutSec;
		const explicitJ = nextShot.jcutSec;

		if (explicitL !== undefined || explicitJ !== undefined) {
			if (explicitL !== undefined && explicitL > 0) {
				leadOuts[b] = round3(Math.min(explicitL, maxOverlap));
			}
			if (explicitJ !== undefined && explicitJ > 0) {
				leadIns[b + 1] = round3(Math.min(explicitJ, maxOverlap));
			}
		} else if (jcutSec > 0 && lcutSec > 0) {
			if (b % 2 === 0) {
				leadIns[b + 1] = round3(Math.min(jcutSec, maxOverlap));
			} else {
				leadOuts[b] = round3(Math.min(lcutSec, maxOverlap));
			}
		} else if (jcutSec > 0) {
			leadIns[b + 1] = round3(Math.min(jcutSec, maxOverlap));
		} else if (lcutSec > 0) {
			leadOuts[b] = round3(Math.min(lcutSec, maxOverlap));
		}
	}

	const timedShots: ShotSpec[] = [];
	const transitionSfxCues: TransitionSfxCue[] = [];
	for (let i = 0; i < n; i++) {
		const startFrame = boundFrames[i]!;
		const endFrame = boundFrames[i + 1]!;
		const durationFrames = endFrame - startFrame;
		const startSec = round3(startFrame / fps);
		const endSec = round3(endFrame / fps);
		const durationSec = round3(durationFrames / fps);
		const audioLeadInSec = leadIns[i]!;
		const audioLeadOutSec = leadOuts[i]!;
		timedShots.push({
			...shots[i]!,
			startSec,
			endSec,
			durationSec,
			startFrame,
			endFrame,
			durationFrames,
			audioLeadInSec,
			...(audioLeadOutSec > 0 ? { audioLeadOutSec } : {}),
		});
		if (i > 0) {
			const cue = suggestTransitionSfx(shots[i]!, startSec);
			if (cue) transitionSfxCues.push(cue);
		}
	}

	const openingHookSec = timedShots[0]?.durationSec ?? 0;
	const lastVoiceEnd = Math.max(
		subs.length > 0 ? subs[subs.length - 1]!.endSec : 0,
		speech.length > 0 ? speech[speech.length - 1]!.endSec : 0,
	);
	const outroBreathingSec =
		lastVoiceEnd > 0
			? round3(Math.max(0, totalDur - lastVoiceEnd))
			: usingUniformFallback && n >= 3 && totalDur > 3.5
				? round3(Math.min(0.6, totalDur * 0.08))
				: 0;

	const timedPlan: ShotPlan = {
		...plan,
		fps,
		timingDerivedFrom: opts.syncPath ? resolve(opts.syncPath) : syncMap.inputPath,
		shots: timedShots,
	};

	let absOut: string | undefined;
	if (opts.outPath) {
		absOut = resolve(opts.outPath);
		writeAtomic(absOut, `${JSON.stringify(timedPlan, null, 2)}\n`);
	}

	const summaryLines = [
		`타이밍 파생 완료: ${n}샷 · ${round3(totalFrames / fps)}s (${totalFrames}f @ ${fps}fps) | beat-snap ${beatSnappedCount}건 · jcut ${jcutSec}s · lcut ${lcutSec}s · 전환 SFX ${transitionSfxCues.length}건`,
		...timedShots.map(
			s =>
				`  ${s.id}: ${s.startSec}s~${s.endSec}s (${s.durationSec}s / ${s.durationFrames}f, leadIn=${s.audioLeadInSec}s${s.audioLeadOutSec ? `, leadOut=${s.audioLeadOutSec}s` : ""})`,
		),
		...(absOut ? [`[file] ${absOut}`] : []),
	];

	return {
		ok: true,
		fps,
		totalDurationSec: round3(totalFrames / fps),
		totalFrames,
		beatSnappedCount,
		jcutSec,
		lcutSec,
		openingHookSec,
		outroBreathingSec,
		transitionSfxCues,
		plan: timedPlan,
		...(absOut ? { outPath: absOut } : {}),
		summaryLines,
	};
}

export function buildPilotGate(plan: ShotPlan, opts: { shotId?: string } = {}): PilotGateResult {
	const target = opts.shotId
		? plan.shots.find(s => s.id === opts.shotId)
		: plan.shots[0];
	if (!target) {
		throw new Error(`파일럿 대상 샷을 찾을 수 없어요: "${opts.shotId ?? ""}"`);
	}

	const fps = plan.fps ?? 30;
	const safeZoneDesc = plan.platform ? getPlatformSpec(plan.platform).safeZoneKo : "플랫폼 safeMargins 안쪽 배치";
	const checklist: PilotCheckItem[] = [
		{
			id: "safe_zone",
			label: "세이프존",
			criteria: `${safeZoneDesc} 준수 및 한글 keep-all·대비 >= 4.5:1 확인`,
		},
		{
			id: "style_consistency",
			label: "화풍·바이블 일관성",
			criteria: [
				plan.directionFreeze?.palette ? `팔레트(${plan.directionFreeze.palette})` : "지정 팔레트",
				plan.directionFreeze?.fxPreset ? `FX(${plan.directionFreeze.fxPreset})` : "피니싱 톤",
				target.layerMode === "ai-plate" ? "AI 플레이트 무텍스트·무차트 원칙" : `레이어(${target.layerMode}) 경계 분리`,
			].join(" · "),
		},
		{
			id: "motion_grammar",
			label: "모션·훅 문법",
			criteria: `visualHook(${target.visualHook ?? "미지정"}) · motionBeat(${target.motionBeat ?? "미지정"}) · cameraMove(${target.cameraMove ?? "미지정"}) 및 13종 금지(진입 후 동결·균일 이징·box-shadow tween 등) 위반 없음`,
		},
		{
			id: "av_sync",
			label: "오디오·싱크",
			criteria: `audioRef(${target.audioRef ?? "없음"}) · subtitleIndex(${target.subtitleIndex ?? "없음"}) · SFX ${target.sfxCues?.length ?? 0}건 — 비주얼 0~1f 선행 및 -14 LUFS 목표 확인`,
		},
	];

	const gateRule = "Pilot Gate: 풀 렌더 전 이 1개 파일럿 샷만 렌더→video.ts qc --strip-fps 1→육안 통과 후 나머지 샷을 제작하세요.";
	const summaryLines = [
		`Pilot Gate 대상: ${target.id} (${target.layerMode}${target.durationSec ? `, ${target.durationSec}s` : ""}) / 전체 ${plan.shots.length}샷`,
		...checklist.map(c => `  - [${c.label}] ${c.criteria}`),
		`규칙: ${gateRule}`,
	];

	return {
		ok: true,
		...(plan.title ? { title: plan.title } : {}),
		...(plan.platform ? { platform: plan.platform } : {}),
		fps,
		totalShots: plan.shots.length,
		pilotShot: target,
		...(plan.directionFreeze ? { directionFreeze: plan.directionFreeze } : {}),
		checklist,
		gateRule,
		summaryLines,
	};
}
