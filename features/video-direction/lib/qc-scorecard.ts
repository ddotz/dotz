import type { CharacterModeId, DesignFormatId, StackId } from "./catalog.ts";
import {
	round3,
	type BlackInterval,
	type CropDetectSummary,
	type FreezeInterval,
	type LoudnormMetrics,
	type PacingRhythmSummary,
	type QcCheck,
	type QcStatus,
	type SafeZoneEdgeSummary,
	type ShotContinuitySummary,
	type SignalStatsSummary,
	type SilenceInterval,
	type SurgicalTarget,
	type VideoProbeMeta,
} from "./qc-signals.ts";

export type QualityGrade = "S" | "A" | "B" | "C" | "F";
export type ScorecardAxisId = "technical" | "audio" | "visual" | "pacing" | "platformReadiness";

export type ScorecardAxis = {
	id: ScorecardAxisId;
	labelKo: string;
	score: number;
	maxScore: 20;
	deductions: string[];
};

export type QualityScorecard = {
	scope: "technical-hygiene";
	visualReviewStatus: "pending";
	totalScore: number;
	maxScore: 100;
	grade: QualityGrade;
	cappedByFail: boolean;
	axes: Record<ScorecardAxisId, ScorecardAxis>;
	deductions: string[];
};

export type VisualChecklistProfile = "character" | "non-character";

export type VisualChecklistContext = {
	characterMode?: CharacterModeId;
	format?: DesignFormatId;
	stack?: StackId;
};

export type CommercialGate = {
	scope: "technical-hygiene";
	visualReviewStatus: "pending";
	ready: boolean;
	minScore: 85;
	score: number;
	grade: QualityGrade;
	blockers: string[];
	visualChecklistProfile?: VisualChecklistProfile;
	visualChecklist: string[];
};

export const COMMERCIAL_VISUAL_CHECKLIST: string[] = [
	"캐릭터 두상 비율·눈 간격·헤어 실루엣·의상 디테일이 컷 간 일관되게 유지되는가?",
	"표정이 on-model 자연 범위(눈썹·눈꺼풀·입꼬리 변화) 안에 있고 과장 붕괴가 없는가?",
	"손가락·관절·해부학과 소품 접지가 자연스럽고 왜곡이 없는가?",
	"캐릭터와 배경 사이 림라이트·콘택트 그림자·색온도가 자연스럽게 접지되는가(스티커 후광 0건)?",
	"한글 자막이 keep-all·대비>=4.5:1·플랫폼 세이프존 안쪽에서 깨짐 없이 읽히는가?",
];

export const NON_CHARACTER_VISUAL_CHECKLIST: string[] = [
	"타이포그래피·자막이 keep-all·대비>=4.5:1 기준으로 깨짐·겹침 없이 선명하게 읽히는가?",
	"블룸·글로우·다크 톤 대비가 하이라이트 클리핑이나 암부 뭉개짐 없이 균형 잡혀 있는가?",
	"프레임 경계에서 텍스트·그래픽·3D 오브젝트가 의도치 않게 잘리거나 클리핑되지 않는가?",
	"핵심 UI·자막·시각 요소가 플랫폼 세이프존(상·하·우측 오버레이 안전 영역) 안쪽에 배치됐는가?",
	"비트·막 전환(컷·트랜지션·모션 펄스)이 팔레트·리듬·시각 언어 일관성을 유지하는가?",
];

const NON_CHARACTER_FORMATS = new Set<DesignFormatId>(["kinetic-infographic", "live-motion-overlay"]);
const NON_CHARACTER_STACKS = new Set<StackId>([
	"code-python",
	"code-motion-canvas",
	"code-remotion",
	"code-threejs",
	"code-blender",
]);

export function resolveVisualChecklist(ctx?: VisualChecklistContext): {
	profile: VisualChecklistProfile;
	items: string[];
	summaryLabel: string;
} {
	let profile: VisualChecklistProfile = "character";
	if (ctx?.characterMode !== undefined) {
		profile = ctx.characterMode === "none" ? "non-character" : "character";
	} else if (ctx?.format !== undefined) {
		profile = NON_CHARACTER_FORMATS.has(ctx.format) ? "non-character" : "character";
	} else if (ctx?.stack !== undefined) {
		profile = NON_CHARACTER_STACKS.has(ctx.stack) ? "non-character" : "character";
	}
	if (profile === "non-character") {
		return {
			profile,
			items: [...NON_CHARACTER_VISUAL_CHECKLIST],
			summaryLabel: "비캐릭터: 타이포 가독성 · 블룸/대비 · 프레임 잘림 · 세이프존 · 비트/전환 일관성",
		};
	}
	return {
		profile,
		items: [...COMMERCIAL_VISUAL_CHECKLIST],
		summaryLabel: "캐릭터: 캐릭터 일관성 · on-model 표정 · 해부학 · 림라이트/그림자 접지 · 한글 자막/세이프존",
	};
}

export type QcCheckChange = {
	id: string;
	beforeStatus: QcStatus | "missing";
	afterStatus: QcStatus | "missing";
	summary: string;
};

export type QcComparisonReport = {
	beforeTotal: number;
	afterTotal: number;
	totalDelta: number;
	beforeGrade: QualityGrade | "N/A";
	afterGrade: QualityGrade | "N/A";
	commercialGate: {
		beforeReady: boolean;
		afterReady: boolean;
		status: "unlocked" | "maintained-ready" | "regressed" | "still-blocked";
	};
	axisDeltas: Record<ScorecardAxisId, { before: number; after: number; delta: number }>;
	resolved: QcCheckChange[];
	regressed: QcCheckChange[];
	improved: boolean;
	summary: string;
	summaryLines: string[];
};

export type QcReportComparable = {
	checks: readonly QcCheck[];
	scorecard?: QualityScorecard;
	commercialGate?: CommercialGate;
};

export function evaluateCommercialGate(
	scorecard: QualityScorecard,
	checks: readonly QcCheck[],
	visualCtx?: VisualChecklistContext,
): CommercialGate {
	const minScore = 85 as const;
	const blockers: string[] = [];
	if (scorecard.totalScore < minScore) {
		blockers.push(`총점 ${scorecard.totalScore}점 < 상용 게이트 기준 ${minScore}점`);
	}
	const failChecks = checks.filter(c => c.status === "fail");
	for (const c of failChecks) {
		blockers.push(`[FAIL] ${c.id}: ${c.summary}`);
	}
	const ready = scorecard.totalScore >= minScore && failChecks.length === 0 && blockers.length === 0;
	const resolved = resolveVisualChecklist(visualCtx);
	return {
		scope: "technical-hygiene",
		visualReviewStatus: "pending",
		ready,
		minScore,
		score: scorecard.totalScore,
		grade: scorecard.grade,
		blockers,
		visualChecklistProfile: resolved.profile,
		visualChecklist: resolved.items,
	};
}

export function computeQualityScorecard(input: {
	meta?: VideoProbeMeta;
	checks: readonly QcCheck[];
	loudness?: LoudnormMetrics | null;
	blackIntervals?: readonly BlackInterval[];
	freezeIntervals?: readonly FreezeInterval[];
	silenceIntervals?: readonly SilenceInterval[];
	cropSummary?: CropDetectSummary | null;
	signalStats?: SignalStatsSummary | null;
	pacingRhythm?: PacingRhythmSummary | null;
	safeZoneEdge?: SafeZoneEdgeSummary | null;
}): QualityScorecard {
	const byId = new Map(input.checks.map(c => [c.id, c]));
	const makeAxis = (id: ScorecardAxisId, labelKo: string) => {
		let score = 20;
		const deductions: string[] = [];
		const deduct = (pts: number, reason: string) => {
			if (pts <= 0) return;
			score = Math.max(0, score - pts);
			deductions.push(`-${pts} (${reason})`);
		};
		const applyCheck = (checkId: string, failPts: number, warnPts: number, label: string) => {
			const c = byId.get(checkId);
			if (!c || c.status === "pass") return;
			if (c.status === "fail") deduct(failPts, `${label}: ${c.summary}`);
			else if (c.status === "warn") deduct(warnPts, `${label}: ${c.summary}`);
		};
		return { id, labelKo, deduct, applyCheck, finish: (): ScorecardAxis => ({ id, labelKo, score, maxScore: 20, deductions }) };
	};

	const tech = makeAxis("technical", "기술·인코딩");
	tech.applyCheck("codec_pixel_format", 8, 3, "코덱/픽셀포맷");
	tech.applyCheck("aspect_resolution", 6, 3, "해상도");
	tech.applyCheck("duration_fps", 8, 3, "길이/FPS");
	tech.applyCheck("black_frames", 6, 2, "블랙프레임");
	tech.applyCheck("freeze_frames", 6, 2, "프리즈");
	tech.applyCheck("bitrate_quality", 6, 3, "비트레이트(bpp)");

	const audio = makeAxis("audio", "오디오·싱크");
	const loudCheck = byId.get("audio_loudness");
	if (loudCheck && loudCheck.status !== "pass") {
		if (loudCheck.status === "fail") {
			audio.deduct(10, `음압: ${loudCheck.summary}`);
		} else {
			const lufsDelta =
				input.loudness?.inputI !== null && input.loudness?.inputI !== undefined
					? Math.abs(input.loudness.inputI - -14)
					: 3;
			const pts = Math.max(3, Math.min(5, Math.round(lufsDelta)));
			audio.deduct(pts, `음압: ${loudCheck.summary}`);
		}
	}
	audio.applyCheck("audio_dynamics", 6, 4, "다이나믹스/무음");
	audio.applyCheck("av_sync_drift", 8, 3, "A/V 싱크");

	const visual = makeAxis("visual", "시각·노출·아티팩트");
	visual.applyCheck("visual_exposure_contrast", 10, 5, "노출/대비");
	visual.applyCheck("shot_continuity", 6, 3, "컷 간 색감/노출 연속성");
	visual.applyCheck("ai_slop_sheen", 5, 3, "AI 과포화/광택");
	visual.applyCheck("letterbox_bars", 8, 4, "레터박스");
	visual.applyCheck("bitrate_quality", 4, 2, "압축 아티팩트");
	visual.applyCheck("visual_artifacts", 4, 2, "검수 아티팩트");

	const pacing = makeAxis("pacing", "페이싱·리듬");
	pacing.applyCheck("motion_pacing", 10, 6, "모션 페이싱");
	pacing.applyCheck("pacing_rhythm", 8, 5, "컷 리듬");
	pacing.applyCheck("freeze_frames", 5, 2, "정지 정체");
	pacing.applyCheck("black_frames", 4, 1, "블랙 단절");

	const platformReadiness = makeAxis("platformReadiness", "플랫폼·세이프존");
	platformReadiness.applyCheck("platform_unset", 10, 8, "플랫폼 미지정");
	platformReadiness.applyCheck("aspect_resolution", 10, 4, "비율 적합성");
	platformReadiness.applyCheck("safezone_edge_activity", 8, 5, "세이프존 외곽");
	platformReadiness.applyCheck("letterbox_bars", 5, 2, "프레이밍 여백");

	const axes: Record<ScorecardAxisId, ScorecardAxis> = {
		technical: tech.finish(),
		audio: audio.finish(),
		visual: visual.finish(),
		pacing: pacing.finish(),
		platformReadiness: platformReadiness.finish(),
	};

	const totalScore =
		axes.technical.score +
		axes.audio.score +
		axes.visual.score +
		axes.pacing.score +
		axes.platformReadiness.score;

	const rawGrade: QualityGrade =
		totalScore >= 92 ? "S" : totalScore >= 82 ? "A" : totalScore >= 70 ? "B" : totalScore >= 55 ? "C" : "F";
	const hasFail = input.checks.some(c => c.status === "fail");
	const cappedByFail = hasFail && (rawGrade === "S" || rawGrade === "A" || rawGrade === "B");
	const grade: QualityGrade = cappedByFail ? "C" : rawGrade;

	const deductions = (Object.values(axes) as ScorecardAxis[]).flatMap(axis =>
		axis.deductions.map(d => `[${axis.labelKo}] ${d}`),
	);
	if (cappedByFail) {
		deductions.push("[등급 상한] fail 체크 존재로 최대 C 등급으로 제한됨");
	}

	return {
		scope: "technical-hygiene",
		visualReviewStatus: "pending",
		totalScore,
		maxScore: 100,
		grade,
		cappedByFail,
		axes,
		deductions,
	};
}

const STATUS_RANK: Record<QcStatus, number> = { pass: 2, warn: 1, fail: 0 };
const AXIS_IDS: readonly ScorecardAxisId[] = ["technical", "audio", "visual", "pacing", "platformReadiness"];

export function compareQcReports(before: QcReportComparable, after: QcReportComparable): QcComparisonReport {
	const beforeScore = before.scorecard ?? computeQualityScorecard({ checks: before.checks });
	const afterScore = after.scorecard ?? computeQualityScorecard({ checks: after.checks });
	const beforeGate = before.commercialGate ?? evaluateCommercialGate(beforeScore, before.checks);
	const afterGate = after.commercialGate ?? evaluateCommercialGate(afterScore, after.checks);
	const gateStatus: QcComparisonReport["commercialGate"]["status"] =
		!beforeGate.ready && afterGate.ready
			? "unlocked"
			: beforeGate.ready && afterGate.ready
				? "maintained-ready"
				: beforeGate.ready && !afterGate.ready
					? "regressed"
					: "still-blocked";

	const beforeTotal = beforeScore.totalScore;
	const afterTotal = afterScore.totalScore;
	const totalDelta = afterTotal - beforeTotal;
	const beforeGrade = beforeScore.grade;
	const afterGrade = afterScore.grade;

	const axisDeltas = {} as Record<ScorecardAxisId, { before: number; after: number; delta: number }>;
	for (const id of AXIS_IDS) {
		const b = beforeScore.axes[id].score;
		const a = afterScore.axes[id].score;
		axisDeltas[id] = { before: b, after: a, delta: a - b };
	}

	const beforeMap = new Map(before.checks.map(c => [c.id, c]));
	const afterMap = new Map(after.checks.map(c => [c.id, c]));
	const allIds = [...new Set([...beforeMap.keys(), ...afterMap.keys()])];

	const resolved: QcCheckChange[] = [];
	const regressed: QcCheckChange[] = [];

	for (const id of allIds) {
		const b = beforeMap.get(id);
		const a = afterMap.get(id);
		if (b && a) {
			const bRank = STATUS_RANK[b.status];
			const aRank = STATUS_RANK[a.status];
			if (aRank > bRank) {
				resolved.push({ id, beforeStatus: b.status, afterStatus: a.status, summary: a.summary });
			} else if (aRank < bRank) {
				regressed.push({ id, beforeStatus: b.status, afterStatus: a.status, summary: a.summary });
			}
		} else if (!b && a && a.status !== "pass") {
			regressed.push({ id, beforeStatus: "missing", afterStatus: a.status, summary: a.summary });
		} else if (b && !a && b.status !== "pass") {
			resolved.push({ id, beforeStatus: b.status, afterStatus: "missing", summary: b.summary });
		}
	}

	const improved = totalDelta > 0 || (resolved.length > 0 && regressed.length === 0);
	const sign = totalDelta >= 0 ? `+${totalDelta}` : String(totalDelta);
	const summary = `점수 ${beforeTotal}(${beforeGrade}) -> ${afterTotal}(${afterGrade}) (${sign}) | 해소 ${resolved.length}건 · 회귀 ${regressed.length}건`;
	const gateLabel = `${beforeGate.ready ? "READY" : "NOT READY"} -> ${afterGate.ready ? "READY" : "NOT READY"} (${gateStatus})`;
	const summaryLines: string[] = [
		`QC 전후 비교: ${summary}`,
		`  상용 게이트: ${gateLabel}`,
		`  축별 변화: ${AXIS_IDS.map(id => {
			const d = axisDeltas[id];
			const ds = d.delta >= 0 ? `+${d.delta}` : String(d.delta);
			return `${id} ${d.before}->${d.after}(${ds})`;
		}).join(" · ")}`,
		...(resolved.length > 0 ? [`  해소됨: ${resolved.map(r => `${r.id}(${r.beforeStatus}->${r.afterStatus})`).join(", ")}`] : []),
		...(regressed.length > 0 ? [`  회귀됨: ${regressed.map(r => `${r.id}(${r.beforeStatus}->${r.afterStatus})`).join(", ")}`] : []),
	];

	return {
		beforeTotal,
		afterTotal,
		totalDelta,
		beforeGrade,
		afterGrade,
		commercialGate: {
			beforeReady: beforeGate.ready,
			afterReady: afterGate.ready,
			status: gateStatus,
		},
		axisDeltas,
		resolved,
		regressed,
		improved,
		summary,
		summaryLines,
	};
}

export function buildSurgicalTargets(
	meta: VideoProbeMeta,
	checks: readonly QcCheck[],
	blackIntervals: readonly BlackInterval[],
	freezeIntervals: readonly FreezeInterval[],
	silenceIntervals: readonly SilenceInterval[],
	loudness: LoudnormMetrics | null,
	shotContinuity?: ShotContinuitySummary | null,
): SurgicalTarget[] {
	const byId = new Map(checks.map(c => [c.id, c]));
	const targets: SurgicalTarget[] = [];
	const freezeKeys = new Set<string>();

	const blackCheck = byId.get("black_frames");
	if (blackCheck && blackCheck.status !== "pass") {
		const sev = blackCheck.status;
		for (const b of blackIntervals) {
			targets.push({
				startSec: b.start,
				endSec: b.end,
				checkId: "black_frames",
				severity: sev,
				action: b.start <= 0.5
					? "시작 블랙 구간만 트림하거나 오프닝 샷을 국소 재렌더하세요"
					: "블랙 프레임 발생 샷만 국소 재렌더하거나 컷 편집으로 교체하세요",
			});
		}
	}

	const freezeCheck = byId.get("freeze_frames");
	if (freezeCheck && freezeCheck.status !== "pass") {
		const sev = freezeCheck.status;
		for (const f of freezeIntervals) {
			if (f.duration < 1.5) continue;
			freezeKeys.add(`${f.start}:${f.end}`);
			targets.push({
				startSec: f.start,
				endSec: f.end,
				checkId: "freeze_frames",
				severity: sev,
				action: "정지 화면 구간 샷만 국소 교체하거나 카메라 이동·모션 이벤트를 보강하세요",
			});
		}
	}

	const pacingCheck = byId.get("motion_pacing");
	if (pacingCheck && pacingCheck.status !== "pass") {
		const sev = pacingCheck.status;
		for (const f of freezeIntervals) {
			if (!((f.start < 1.5 && f.duration >= 1.0) || f.duration >= 2.0)) continue;
			if (freezeKeys.has(`${f.start}:${f.end}`)) continue;
			targets.push({
				startSec: f.start,
				endSec: f.end,
				checkId: "motion_pacing",
				severity: sev,
				action: "정적 컷 구간에 슬로우 줌·패럴랙스·패턴 인터럽트를 추가하세요",
			});
		}
	}

	const dynCheck = byId.get("audio_dynamics");
	if (dynCheck && dynCheck.status !== "pass") {
		const sev = dynCheck.status;
		const longSilences = silenceIntervals.filter(s => s.duration >= 1.2);
		if (longSilences.length > 0) {
			for (const s of longSilences) {
				targets.push({
					startSec: s.start,
					endSec: s.end,
					checkId: "audio_dynamics",
					severity: sev,
					action: "무음 공백 구간에 room_tone·BGM을 채우거나 컷을 트림하세요",
				});
			}
		} else {
			targets.push({
				startSec: 0,
				endSec: meta.durationSec,
				checkId: "audio_dynamics",
				severity: sev,
				action: "비디오는 유지하고 오디오만 4-Bus 컴프레서·덕킹(-14 LUFS)으로 재믹스하세요",
			});
		}
	}

	const loudCheck = byId.get("audio_loudness");
	if (loudCheck && loudCheck.status !== "pass") {
		const sev = loudCheck.status;
		const isClipping = loudness?.inputTp !== null && loudness?.inputTp !== undefined && loudness.inputTp > 0;
		targets.push({
			startSec: 0,
			endSec: meta.durationSec,
			checkId: "audio_loudness",
			severity: sev,
			action: isClipping
				? "오디오 클리핑 제거를 위해 비디오는 유지하고 오디오만 -14 LUFS / TP -1.5 dBTP로 재마스터하세요"
				: "비디오는 유지하고 오디오 트랙만 -14 LUFS 기준으로 재마스터하세요",
		});
	}

	const syncCheck = byId.get("av_sync_drift");
	if (syncCheck && syncCheck.status !== "pass") {
		const sev = syncCheck.status;
		const vDur = meta.videoDurationSec ?? meta.durationSec;
		const aDur = meta.audioDurationSec ?? meta.durationSec;
		targets.push({
			startSec: Number(Math.min(vDur, aDur).toFixed(3)),
			endSec: Number(Math.max(vDur, aDur).toFixed(3)),
			checkId: "av_sync_drift",
			severity: sev,
			action: "A/V 드리프트 끝점 구간만 트림하거나 video.ts mix --duration으로 재정렬하세요",
		});
	}

	const continuityCheck = byId.get("shot_continuity");
	if (continuityCheck && continuityCheck.status !== "pass" && shotContinuity && shotContinuity.jumps.length > 0) {
		for (const j of shotContinuity.jumps) {
			targets.push({
				startSec: round3(Math.max(0, j.cutTimeSec - 0.5)),
				endSec: round3(Math.min(meta.durationSec, j.cutTimeSec + 0.5)),
				checkId: "shot_continuity",
				severity: j.severity,
				action: `컷 경계(${j.cutTimeSec}s, ΔYAVG ${j.deltaYavg}/ΔSAT ${j.deltaSatavg}) 전후 클립에 공통 색보정(fx finish/LUT)을 적용하세요`,
			});
		}
	}

	return targets.sort((a, b) => (a.startSec !== b.startSec ? a.startSec - b.startSec : a.endSec - b.endSec));
}
