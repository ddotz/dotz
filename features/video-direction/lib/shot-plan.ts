import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SeriesBible } from "./bible.ts";
import { getPlatformSpec, isPlatform, type PlatformId } from "./catalog.ts";
import { writeAtomic } from "./store.ts";
import type { SyncAnalysisResult } from "./sync.ts";

export type PlanMode = "audio-first" | "storyboard-first";
export type ShotLayerMode = "ai-plate" | "code-overlay" | "hybrid-3plane" | "3d-cg";
export type ContinuityAnchor = "prev-last-frame" | "turnaround-sheet" | "world-bible" | "first-last-frame";
export type PlanLintCode =
	| "VD-PLAN-001"
	| "VD-PLAN-002"
	| "VD-PLAN-003"
	| "VD-PLAN-004"
	| "VD-PLAN-005"
	| "VD-PLAN-006"
	| "VD-PLAN-007";

export type DirectionFreeze = {
	palette?: string;
	typography?: string;
	motionPreset?: string;
	audioPreset?: string;
	fxPreset?: string;
	forbidden?: string[];
};

export type ShotSfxCue = {
	preset: string;
	offsetSec?: number;
	timeSec?: number;
	gainDb?: number;
	db?: number;
	reason?: string;
};

export type ShotSpec = {
	id: string;
	beat: string;
	layerMode: ShotLayerMode;
	durationSec?: number;
	startSec?: number;
	endSec?: number;
	startFrame?: number;
	endFrame?: number;
	durationFrames?: number;
	audioLeadInSec?: number;
	audioRef?: string;
	subtitleIndex?: number;
	visualHook?: string;
	motionBeat?: string;
	cameraMove?: string;
	transitionIn?: string;
	onScreenText?: string | string[];
	dataChart?: string | Record<string, unknown> | boolean;
	continuityAnchor?: ContinuityAnchor | string;
	sfxCues?: ShotSfxCue[];
	acceptanceRubric?: string[];
};

export type ShotPlan = {
	title?: string;
	platform?: PlatformId;
	mode: PlanMode;
	fps?: number;
	timingDerivedFrom?: string;
	directionFreeze?: DirectionFreeze;
	shots: ShotSpec[];
};

export type PlanLintIssue = {
	code: PlanLintCode;
	shotId?: string;
	severity: "fail" | "warn";
	message: string;
	fixHint: string;
};

export type PlanLintReport = {
	ok: boolean;
	status: "pass" | "warn" | "fail";
	planPath?: string;
	bibleSlug?: string;
	shotCount: number;
	failCount: number;
	warnCount: number;
	issues: PlanLintIssue[];
	summaryLines: string[];
};

export type DeriveTimingOptions = {
	fps?: number;
	beatSnap?: boolean;
	jcutSec?: number;
	syncPath?: string;
	outPath?: string;
};

export type DerivedTimingResult = {
	ok: true;
	fps: number;
	totalDurationSec: number;
	totalFrames: number;
	beatSnappedCount: number;
	jcutSec: number;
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
const VALID_ANCHORS = new Set<string>(["prev-last-frame", "turnaround-sheet", "world-bible", "first-last-frame"]);
const AI_LAYERS = new Set<ShotLayerMode>(["ai-plate", "hybrid-3plane"]);
const BEAT_SNAP_WINDOW_SEC = 0.2;

function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

function hasNonEmptyText(val: ShotSpec["onScreenText"]): boolean {
	if (typeof val === "string") return val.trim().length > 0;
	if (Array.isArray(val)) return val.some(item => typeof item === "string" && item.trim().length > 0);
	return false;
}

function hasDataChart(val: ShotSpec["dataChart"]): boolean {
	if (val === undefined || val === null || val === false) return false;
	if (typeof val === "string") return val.trim().length > 0;
	if (typeof val === "object") return Object.keys(val).length > 0;
	return val === true;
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

function staticThresholdForPlatform(platform?: PlatformId): number {
	if (platform === "shorts" || platform === "reels") return 4.5;
	if (platform === "youtube") return 8.0;
	return 6.0;
}

export function lintShotPlan(
	plan: ShotPlan,
	opts: {
		planPath?: string;
		bible?: SeriesBible | null;
		syncMap?: Partial<SyncAnalysisResult> | null;
	} = {},
): PlanLintReport {
	const issues: PlanLintIssue[] = [];
	const effectivePlatform = plan.platform ?? opts.bible?.platform;
	const shots = plan.shots;

	if (plan.mode === "audio-first" && !opts.syncMap && !plan.timingDerivedFrom) {
		const manualDurationShots = shots.filter(s => typeof s.durationSec === "number" && s.durationSec > 0);
		if (manualDurationShots.length > 0) {
			issues.push({
				code: "VD-PLAN-001",
				severity: "warn",
				message: `audio-first 모드에서 sync 파생 없이 ${manualDurationShots.length}개 샷에 수동 durationSec가 하드코딩됐어요`,
				fixHint: "video.ts plan derive-timing <plan.json> --sync <sync-map.json>으로 오디오 기반 타이밍을 자동 산출하세요",
			});
		}
	}

	const first = shots[0];
	if (first) {
		const tooLong = typeof first.durationSec === "number" && first.durationSec > 3.0;
		const missingHook = !first.visualHook || !first.visualHook.trim();
		if (tooLong || missingHook) {
			const reasons = [
				...(tooLong ? [`첫 샷 길이 ${first.durationSec}s > 3.0s`] : []),
				...(missingHook ? ["visualHook 미지정"] : []),
			];
			issues.push({
				code: "VD-PLAN-002",
				shotId: first.id,
				severity: "warn",
				message: `3초 훅 가드 위반 (${reasons.join(", ")})`,
				fixHint: "첫 샷을 3.0초 이하로 압축하고 0.3초 내 시각 이벤트를 visualHook에 명시하세요",
			});
		}
	}

	const maxStaticSec = staticThresholdForPlatform(effectivePlatform);
	let silentStreakStart = -1;
	let silentStreakCount = 0;

	const flushSilentStreak = (endIdx: number) => {
		if (silentStreakCount >= 3) {
			const firstId = shots[silentStreakStart]!.id;
			const lastId = shots[endIdx]!.id;
			issues.push({
				code: "VD-PLAN-006",
				shotId: firstId,
				severity: "warn",
				message: `오디오·SFX 큐가 없는 샷이 ${silentStreakCount}회 연속이에요 (${firstId}~${lastId})`,
				fixHint: "연속 무음 구간에 audioRef·subtitleIndex·sfxCues 또는 room_tone 전환 큐를 배치하세요",
			});
		}
		silentStreakStart = -1;
		silentStreakCount = 0;
	};

	for (let i = 0; i < shots.length; i++) {
		const shot = shots[i]!;
		const hasMotion = Boolean(shot.motionBeat?.trim() || shot.cameraMove?.trim());
		if (typeof shot.durationSec === "number" && shot.durationSec > maxStaticSec && !hasMotion) {
			issues.push({
				code: "VD-PLAN-003",
				shotId: shot.id,
				severity: "warn",
				message: `정적 슬라이드쇼 위험: ${shot.durationSec}s > ${maxStaticSec}s 구간에 motionBeat·cameraMove가 모두 없어요`,
				fixHint: "2~4.5초(유튜브 <=8초) 주기로 motionBeat 또는 cameraMove 패턴 인터럽트를 추가하세요",
			});
		}

		if (shot.layerMode === "ai-plate" && (hasNonEmptyText(shot.onScreenText) || hasDataChart(shot.dataChart))) {
			issues.push({
				code: "VD-PLAN-004",
				shotId: shot.id,
				severity: "fail",
				message: "ai-plate 샷에 onScreenText 또는 dataChart가 포함돼 AI 텍스트·차트 깨짐 위험이 있어요",
				fixHint: "layerMode를 code-overlay 또는 hybrid-3plane으로 분리하고 AI 플레이트는 무텍스트 클린 배경으로 유지하세요",
			});
		}

		if (i > 0 && AI_LAYERS.has(shots[i - 1]!.layerMode) && AI_LAYERS.has(shot.layerMode)) {
			const anchor = shot.continuityAnchor?.trim();
			if (!anchor || !VALID_ANCHORS.has(anchor)) {
				issues.push({
					code: "VD-PLAN-005",
					shotId: shot.id,
					severity: "warn",
					message: `연속 AI 샷(${shots[i - 1]!.id} -> ${shot.id})에 유효한 continuityAnchor가 없어요`,
					fixHint: "continuityAnchor에 prev-last-frame | turnaround-sheet | world-bible | first-last-frame 중 하나를 지정하세요",
				});
			}
		}

		const sfxCount = shot.sfxCues?.length ?? 0;
		if (sfxCount > 0) {
			const denom = typeof shot.durationSec === "number" && shot.durationSec > 0 ? shot.durationSec : 1;
			const density = sfxCount / denom;
			if (density > 2.0) {
				issues.push({
					code: "VD-PLAN-006",
					shotId: shot.id,
					severity: "warn",
					message: `SFX 과밀: ${shot.id}에 초당 ${density.toFixed(2)}개(${sfxCount}개/${denom}s > 2개/초) SFX가 배치됐어요`,
					fixHint: "핵심 임팩트·전환만 남기고 초당 2개 이하로 SFX를 절제하세요",
				});
			}
		}

		const hasAudioPresence = Boolean(shot.audioRef?.trim() || shot.subtitleIndex !== undefined || sfxCount > 0);
		if (!hasAudioPresence) {
			if (silentStreakCount === 0) silentStreakStart = i;
			silentStreakCount++;
		} else {
			flushSilentStreak(i - 1);
		}
	}
	flushSilentStreak(shots.length - 1);

	if (opts.bible) {
		const bible = opts.bible;
		const freeze = plan.directionFreeze;
		const conflicts: string[] = [];
		if (plan.platform && plan.platform !== bible.platform) {
			conflicts.push(`platform(${plan.platform} != ${bible.platform})`);
		}
		if (freeze?.motionPreset && bible.motionPreset && freeze.motionPreset !== bible.motionPreset) {
			conflicts.push(`motionPreset(${freeze.motionPreset} != ${bible.motionPreset})`);
		}
		if (freeze?.audioPreset && bible.audioPreset && freeze.audioPreset !== bible.audioPreset) {
			conflicts.push(`audioPreset(${freeze.audioPreset} != ${bible.audioPreset})`);
		}
		if (freeze?.fxPreset && bible.fxPreset && freeze.fxPreset !== bible.fxPreset) {
			conflicts.push(`fxPreset(${freeze.fxPreset} != ${bible.fxPreset})`);
		}
		if (conflicts.length > 0) {
			issues.push({
				code: "VD-PLAN-007",
				severity: "fail",
				message: `바이블(${bible.slug}) 설정과 충돌해요: ${conflicts.join(", ")}`,
				fixHint: `plan의 platform·directionFreeze를 바이블(${bible.slug}) 잠금 값과 일치시키세요`,
			});
		}
	}

	const failCount = issues.filter(i => i.severity === "fail").length;
	const warnCount = issues.filter(i => i.severity === "warn").length;
	const status: PlanLintReport["status"] = failCount > 0 ? "fail" : warnCount > 0 ? "warn" : "pass";
	const summaryLines = [
		`플랜 린트: ${status.toUpperCase()} | ${shots.length}샷 | fail ${failCount} · warn ${warnCount}`,
		...issues.map(i => `  [${i.severity.toUpperCase()}] ${i.code}${i.shotId ? ` (${i.shotId})` : ""}: ${i.message} -> ${i.fixHint}`),
	];

	return {
		ok: failCount === 0,
		status,
		...(opts.planPath ? { planPath: resolve(opts.planPath) } : {}),
		...(opts.bible ? { bibleSlug: opts.bible.slug } : {}),
		shotCount: shots.length,
		failCount,
		warnCount,
		issues,
		summaryLines,
	};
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

	const rawBoundsSec: number[] = new Array(n + 1);
	rawBoundsSec[0] = 0;
	rawBoundsSec[n] = totalDur;

	for (let k = 1; k < n; k++) {
		const shot = shots[k]!;
		const mappedCue = shot.subtitleIndex !== undefined ? subMap.get(shot.subtitleIndex) : undefined;
		if (mappedCue) {
			rawBoundsSec[k] = mappedCue.startSec;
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

	const timedShots: ShotSpec[] = [];
	for (let i = 0; i < n; i++) {
		const startFrame = boundFrames[i]!;
		const endFrame = boundFrames[i + 1]!;
		const durationFrames = endFrame - startFrame;
		const startSec = round3(startFrame / fps);
		const endSec = round3(endFrame / fps);
		const durationSec = round3(durationFrames / fps);
		const prevDur = i > 0 ? timedShots[i - 1]!.durationSec ?? 0 : 0;
		const audioLeadInSec = i === 0 || jcutSec <= 0 ? 0 : round3(Math.min(jcutSec, prevDur * 0.5, durationSec * 0.5));
		timedShots.push({
			...shots[i]!,
			startSec,
			endSec,
			durationSec,
			startFrame,
			endFrame,
			durationFrames,
			audioLeadInSec,
		});
	}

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
		`타이밍 파생 완료: ${n}샷 · ${round3(totalFrames / fps)}s (${totalFrames}f @ ${fps}fps) | beat-snap ${beatSnappedCount}건 · jcut ${jcutSec}s`,
		...timedShots.map(
			s => `  ${s.id}: ${s.startSec}s~${s.endSec}s (${s.durationSec}s / ${s.durationFrames}f, leadIn=${s.audioLeadInSec}s)`,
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
