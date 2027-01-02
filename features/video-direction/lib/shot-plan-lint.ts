import { resolve } from "node:path";
import type { SeriesBible } from "./bible.ts";
import type { PlatformId } from "./catalog.ts";
import type { SyncAnalysisResult } from "./sync.ts";
import {
	auditVideoCopyUnslop,
	auditVideoPromptUnslop,
	detectExaggeratedExpression,
	isExpressionRange,
	type ExpressionRange,
} from "./unslop.ts";

export type PlanMode = "audio-first" | "storyboard-first";
export type ShotLayerMode = "ai-plate" | "code-overlay" | "hybrid-3plane" | "3d-cg";
export type ContinuityAnchor = "prev-last-frame" | "turnaround-sheet" | "world-bible" | "first-last-frame";
export type ShotScale = "ews" | "ws" | "ms" | "mcu" | "cu" | "ecu" | "insert" | "graphic";
export type CameraMove =
	| "static"
	| "push-in"
	| "pull-out"
	| "pan-left"
	| "pan-right"
	| "tilt-up"
	| "tilt-down"
	| "drift"
	| "handheld"
	| "orbit";
export type EnergyLevel = "low" | "medium" | "high" | "peak";

export type PlanLintCode =
	| "VD-PLAN-001"
	| "VD-PLAN-002"
	| "VD-PLAN-003"
	| "VD-PLAN-004"
	| "VD-PLAN-005"
	| "VD-PLAN-006"
	| "VD-PLAN-007"
	| "VD-FLOW-001"
	| "VD-FLOW-002"
	| "VD-FLOW-003"
	| "VD-FLOW-004"
	| "VD-CHAR-001"
	| "VD-CHAR-002"
	| "VD-CHAR-003"
	| "VD-UNSLOP-001"
	| "VD-UNSLOP-002"
	| "VD-UNSLOP-003"
	| "VD-BLENDER-001";

export type BlenderAssetSource =
	| "image-to-3d-glb"
	| "external-asset"
	| "25d-projection"
	| "glb"
	| "fbx"
	| "usd"
	| "external-rig"
	| "cad-mesh";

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
	audioLeadOutSec?: number;
	audioRef?: string;
	subtitleIndex?: number;
	subtitleText?: string;
	visualHook?: string;
	motionBeat?: string;
	shotScale?: ShotScale;
	cameraMove?: CameraMove | (string & {});
	layoutPattern?: string;
	energyLevel?: EnergyLevel;
	transitionIn?: string;
	transitionDurSec?: number;
	jcutSec?: number;
	lcutSec?: number;
	onScreenText?: string | string[];
	dataChart?: string | Record<string, unknown> | boolean;
	continuityAnchor?: ContinuityAnchor | string;
	characterId?: string;
	expressionPreset?: string;
	expressionRange?: ExpressionRange;
	visualPrompt?: string;
	actingTier?: "layered-rig" | "ai-acting-cutin" | "3d-rig";
	grounding?: { shadow?: boolean; rimLightMatch?: boolean; headAnchorLocked?: boolean };
	stack?: string;
	assetSource?: BlenderAssetSource | (string & {});
	assetPath?: string;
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

const VALID_ANCHORS = new Set<string>(["prev-last-frame", "turnaround-sheet", "world-bible", "first-last-frame"]);
const AI_LAYERS = new Set<ShotLayerMode>(["ai-plate", "hybrid-3plane"]);
const CLEAN_CUT_TRANSITIONS = new Set<string>(["", "cut", "none", "match_frame", "j_cut", "l_cut"]);
const AI_CHARACTER_PROMPT_RE =
	/\b(?:character|protagonist|mascot|girl|boy|hero|host|singer|person|woman|man)\b|캐릭터|주인공|마스코트|인물|소녀|소년|호스트/i;
const APPROVED_BLENDER_ASSET_SOURCES = new Set<string>([
	"image-to-3d-glb",
	"external-asset",
	"25d-projection",
	"glb",
	"fbx",
	"usd",
	"external-rig",
	"cad-mesh",
]);
const BLENDER_ASSET_EXT_RE = /\.(?:glb|gltf|fbx|usd|usda|usdc|usdz|obj|stl|step|stp|blend)$/i;
const PROJECTION_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|exr)$/i;
const BLENDER_HINT_RE = /\b(?:blender|bpy|eevee|cycles)\b/i;
const BLENDER_EMPTY_PRIMITIVE_RE =
	/빈\s*장면에서\s*시작|빈\s*씬|empty\s+scene|from\s+scratch\s+in\s+blender|bpy\.ops\.mesh\.primitive|primitive_[a-z_]+_add|\bmetaball\b|프리미티브\s*(?:모델링|조형|스컬핑)|procedural\s+character\s+sculpt/i;

const OPPOSITE_CAMERA_MOVES: Record<string, string> = {
	"pan-left": "pan-right",
	"pan-right": "pan-left",
	"tilt-up": "tilt-down",
	"tilt-down": "tilt-up",
	"push-in": "pull-out",
	"pull-out": "push-in",
};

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

function staticThresholdForPlatform(platform?: PlatformId): number {
	if (platform === "shorts" || platform === "reels") return 4.5;
	if (platform === "youtube") return 8.0;
	return 6.0;
}

function calcCv(values: readonly number[]): { mean: number; stdDev: number; cv: number } {
	const mean = values.reduce((a, b) => a + b, 0) / values.length;
	const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
	const stdDev = Math.sqrt(variance);
	return { mean, stdDev, cv: mean > 0 ? stdDev / mean : 0 };
}

function lintFlowNaturalness(shots: readonly ShotSpec[], issues: PlanLintIssue[]): void {
	let scaleStreakStart = 0;
	let scaleVal = "";
	let scaleCount = 0;
	const flushScale = (endIdx: number) => {
		if (scaleCount >= 3 && scaleVal) {
			issues.push({
				code: "VD-FLOW-001",
				shotId: shots[scaleStreakStart]!.id,
				severity: "warn",
				message: `동일한 shotScale("${scaleVal}")이 ${scaleCount}개 연속 반복돼 PPT 슬라이드처럼 단조로워질 수 있어요 (${shots[scaleStreakStart]!.id}~${shots[endIdx]!.id})`,
				fixHint: "연속 샷 사이에 ws/ms/mcu/cu/insert 등 샷 스케일 변주를 배치하세요",
			});
		}
		scaleVal = "";
		scaleCount = 0;
	};

	let layoutStreakStart = 0;
	let layoutVal = "";
	let layoutCount = 0;
	const flushLayout = (endIdx: number) => {
		if (layoutCount >= 3 && layoutVal) {
			issues.push({
				code: "VD-FLOW-001",
				shotId: shots[layoutStreakStart]!.id,
				severity: "warn",
				message: `동일한 layoutPattern("${layoutVal}")이 ${layoutCount}개 연속 반복돼 화면 구성이 경직돼 보여요 (${shots[layoutStreakStart]!.id}~${shots[endIdx]!.id})`,
				fixHint: "3샷 이내마다 split-left/full-bleed/center-card/insert 등 레이아웃 패턴을 전환하세요",
			});
		}
		layoutVal = "";
		layoutCount = 0;
	};

	let staticStreakStart = 0;
	let staticCount = 0;
	const flushStatic = (endIdx: number) => {
		if (staticCount >= 2) {
			issues.push({
				code: "VD-FLOW-002",
				shotId: shots[staticStreakStart]!.id,
				severity: "warn",
				message: `static 카메라 샷이 ${staticCount}회 연속 배치돼 움직임이 정체돼 보여요 (${shots[staticStreakStart]!.id}~${shots[endIdx]!.id})`,
				fixHint: "연속 정지 샷 중 하나 이상에 drift/push-in/pan 등 미세 카메라 움직임을 넣으세요",
			});
		}
		staticCount = 0;
	};

	let pingPongReportedUntil = -1;

	for (let i = 0; i < shots.length; i++) {
		const shot = shots[i]!;
		const sc = shot.shotScale?.trim().toLowerCase() ?? "";
		if (sc && sc === scaleVal) {
			scaleCount++;
		} else {
			flushScale(i - 1);
			if (sc) {
				scaleStreakStart = i;
				scaleVal = sc;
				scaleCount = 1;
			}
		}

		const lp = shot.layoutPattern?.trim().toLowerCase() ?? "";
		if (lp && lp === layoutVal) {
			layoutCount++;
		} else {
			flushLayout(i - 1);
			if (lp) {
				layoutStreakStart = i;
				layoutVal = lp;
				layoutCount = 1;
			}
		}

		const cam = shot.cameraMove?.trim().toLowerCase() ?? "";
		if (cam === "static") {
			if (staticCount === 0) staticStreakStart = i;
			staticCount++;
		} else {
			flushStatic(i - 1);
		}

		if (i >= 2 && i > pingPongReportedUntil) {
			const m0 = shots[i - 2]!.cameraMove?.trim().toLowerCase() ?? "";
			const m1 = shots[i - 1]!.cameraMove?.trim().toLowerCase() ?? "";
			const m2 = cam;
			if (m0 && m1 && m2 && OPPOSITE_CAMERA_MOVES[m0] === m1 && OPPOSITE_CAMERA_MOVES[m1] === m2) {
				issues.push({
					code: "VD-FLOW-002",
					shotId: shots[i - 2]!.id,
					severity: "warn",
					message: `카메라 반대 방향 3연속 핑퐁 급선회(${m0} -> ${m1} -> ${m2}, ${shots[i - 2]!.id}~${shot.id})로 시선이 어지러울 수 있어요`,
					fixHint: "반대 방향 전환 사이에 static/drift 완충 샷이나 다른 축의 카메라 무브를 배치하세요",
				});
				pingPongReportedUntil = i;
			}
		}

		const dur = shot.durationSec;
		const isStaticShot = !shot.motionBeat?.trim() && (!cam || cam === "static");
		if (typeof dur === "number" && dur > 12.0 && isStaticShot) {
			issues.push({
				code: "VD-FLOW-003",
				shotId: shot.id,
				severity: "warn",
				message: `12초 초과 정적 구간(${dur}s > 12s)이 감지돼 몰입이 떨어질 수 있어요`,
				fixHint: "긴 샷은 2개 이상으로 분할하거나 중간에 카메라 무브·시각 전환(motionBeat)을 추가하세요",
			});
		}

		const sub = shot.subtitleText?.trim();
		if (sub) {
			const lines = sub
				.split(/\r?\n/)
				.map(line => line.trim())
				.filter(Boolean);
			const totalChars = lines.join(" ").length;
			const cps = typeof dur === "number" && dur > 0 ? totalChars / dur : 0;
			const subIssues: string[] = [];
			if (lines.length > 2) subIssues.push(`${lines.length}줄 > 2줄`);
			if (totalChars > 32) subIssues.push(`${totalChars}자 > 32자`);
			if (cps > 14) subIssues.push(`초당 ${cps.toFixed(1)}자 > 14자/초`);
			if (subIssues.length > 0) {
				issues.push({
					code: "VD-FLOW-004",
					shotId: shot.id,
					severity: "warn",
					message: `자막 과밀(${subIssues.join(", ")})로 읽기 피로가 높아요`,
					fixHint: "subtitleText를 2줄·32자 이하, 초당 14자 이하로 압축하거나 샷을 나누세요",
				});
			}
		}
	}

	flushScale(shots.length - 1);
	flushLayout(shots.length - 1);
	flushStatic(shots.length - 1);

	const timedDurs = shots
		.map((s, idx) => ({ idx, id: s.id, dur: s.durationSec }))
		.filter((item): item is { idx: number; id: string; dur: number } => typeof item.dur === "number" && item.dur > 0);
	if (timedDurs.length >= 4) {
		const whole = calcCv(timedDurs.map(d => d.dur));
		if (whole.cv < 0.08) {
			issues.push({
				code: "VD-FLOW-003",
				severity: "warn",
				message: `${timedDurs.length}개 샷의 길이가 거의 동일해 단조로운 메트로놈 리듬이에요 (평균 ${round3(whole.mean)}s, CV ${round3(whole.cv)} < 0.08)`,
				fixHint: "짧은 임팩트 컷과 여유 있는 설명 컷을 섞어 샷 길이 완급을 주세요",
			});
		} else {
			for (let i = 0; i <= timedDurs.length - 4; i++) {
				const win = timedDurs.slice(i, i + 4);
				const contiguous = win.every((item, k) => k === 0 || item.idx === win[k - 1]!.idx + 1);
				if (!contiguous) continue;
				const stats = calcCv(win.map(d => d.dur));
				if (stats.cv < 0.06) {
					issues.push({
						code: "VD-FLOW-003",
						shotId: win[0]!.id,
						severity: "warn",
						message: `연속 4개 샷(${win[0]!.id}~${win[3]!.id}) 길이가 거의 동일해 리듬이 단조로워요 (평균 ${round3(stats.mean)}s, CV ${round3(stats.cv)})`,
						fixHint: "연속 동일 길이 샷 중 일부를 압축하거나 확장해 완급을 주세요",
					});
					break;
				}
			}
		}
	}
}

function isAiCharacterShot(shot: ShotSpec, bible: SeriesBible | null): boolean {
	if (shot.actingTier === "ai-acting-cutin") return true;
	if (!AI_LAYERS.has(shot.layerMode)) return false;
	if (bible?.characterMode === "ai-keyframe-i2v") return true;
	if (bible?.format === "character-story-mv" && bible.characterMode !== "none") return true;
	if (shot.characterId !== undefined || shot.expressionPreset !== undefined || shot.expressionRange !== undefined) {
		return true;
	}
	if (shot.visualPrompt && AI_CHARACTER_PROMPT_RE.test(shot.visualPrompt)) return true;
	return false;
}

function collectCopyTexts(shot: ShotSpec): string[] {
	const out: string[] = [];
	if (shot.subtitleText?.trim()) out.push(shot.subtitleText.trim());
	if (typeof shot.onScreenText === "string" && shot.onScreenText.trim()) {
		out.push(shot.onScreenText.trim());
	} else if (Array.isArray(shot.onScreenText)) {
		for (const t of shot.onScreenText) {
			if (typeof t === "string" && t.trim()) out.push(t.trim());
		}
	}
	return out;
}

function lintCharacterAndUnslop(plan: ShotPlan, bible: SeriesBible | null, issues: PlanLintIssue[]): void {
	const shots = plan.shots;

	if (plan.title?.trim()) {
		const titleAudit = auditVideoCopyUnslop([plan.title]);
		if (!titleAudit.clean) {
			const phrases = titleAudit.findings.flatMap(f => f.matchedPhrases);
			issues.push({
				code: "VD-UNSLOP-001",
				severity: "warn",
				message: `플랜 제목에 AI 클리셰·번역투 카피가 감지됐어요: ${phrases.join(", ")}`,
				fixHint: "추상적 마케팅 상투어 대신 구체적 장면·감각·행동 기반의 자연스러운 구어체로 다듬으세요",
			});
		}
	}

	for (const shot of shots) {
		const aiChar = isAiCharacterShot(shot, bible);
		const hasAnchor = Boolean(shot.characterId?.trim() || bible?.flowCharacter?.trim());

		if (aiChar && !hasAnchor) {
			issues.push({
				code: "VD-CHAR-001",
				shotId: shot.id,
				severity: "fail",
				message: "AI 캐릭터 샷에 캐릭터 앵커(characterId 또는 바이블 flowCharacter)가 누락됐어요",
				fixHint: "shot.characterId를 지정하거나 바이블에 --flow-character를 연결해 정체성 드리프트를 차단하세요",
			});
		}

		if (aiChar && typeof shot.durationSec === "number" && shot.durationSec > 6.0) {
			const anchor = shot.continuityAnchor?.trim();
			if (anchor !== "first-last-frame" && anchor !== "prev-last-frame") {
				issues.push({
					code: "VD-CHAR-002",
					shotId: shot.id,
					severity: "warn",
					message: `AI 캐릭터 샷 길이(${shot.durationSec}s > 6s)가 길어 분할 앵커 없이 정체성·해부학 표류 위험이 있어요`,
					fixHint: "6초 이하로 분할하거나 continuityAnchor에 first-last-frame 또는 prev-last-frame을 지정하세요",
				});
			}
		}

		const exprSource = [shot.visualPrompt, shot.expressionPreset, shot.beat, shot.motionBeat]
			.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
			.join(" ");
		const exprHits = exprSource ? detectExaggeratedExpression(exprSource) : [];
		if (exprHits.length > 0) {
			issues.push({
				code: "VD-CHAR-003",
				shotId: shot.id,
				severity: "warn",
				message: `캐릭터 디자인 붕괴 위험 과장 표정 지시가 감지됐어요: ${exprHits.join(", ")}`,
				fixHint: "on-model 자연 표정 프리셋(neutral, warm_smile, gentle_laugh, singing_open, curious_focus, soft_surprise, eyes_closed_blink)으로 눈썹·눈꺼풀·입꼬리 변화만 제한하세요",
			});
		}

		if (shot.expressionRange !== undefined && !isExpressionRange(shot.expressionRange)) {
			issues.push({
				code: "VD-CHAR-003",
				shotId: shot.id,
				severity: "warn",
				message: `유효하지 않은 expressionRange 값이에요: "${String(shot.expressionRange)}"`,
				fixHint: "expressionRange는 subtle | natural | expressive 중 하나를 사용하세요",
			});
		}

		if (shot.actingTier === "layered-rig") {
			const g = shot.grounding;
			const missing: string[] = [];
			if (!g?.headAnchorLocked) missing.push("headAnchorLocked");
			if (!g?.shadow && !g?.rimLightMatch) missing.push("shadow/rimLightMatch");
			if (missing.length > 0) {
				issues.push({
					code: "VD-CHAR-003",
					shotId: shot.id,
					severity: "warn",
					message: `layered-rig 마스코트 샷에 grounding 설정(${missing.join(", ")})이 누락돼 스티커 합성·스케일 튐 위험이 있어요`,
					fixHint: "grounding에 headAnchorLocked: true 및 shadow/rimLightMatch: true를 명시하고 배경 광원·콘택트 그림자를 맞추세요",
				});
			}
		}

		const copyTexts = collectCopyTexts(shot);
		if (copyTexts.length > 0) {
			const copyAudit = auditVideoCopyUnslop(copyTexts);
			if (!copyAudit.clean) {
				const phrases = [...new Set(copyAudit.findings.flatMap(f => f.matchedPhrases))];
				issues.push({
					code: "VD-UNSLOP-001",
					shotId: shot.id,
					severity: "warn",
					message: `자막/화면 카피에 AI 클리셰가 감지됐어요: ${phrases.join(", ")}`,
					fixHint: "번역투·상투어 대신 구체적 사실·감각·행동 중심의 구어체로 수정하세요",
				});
			}
		}

		if (shot.visualPrompt?.trim()) {
			const promptAudit = auditVideoPromptUnslop(shot.visualPrompt, { checkPhysicalGrounding: true });
			const slopIssues = promptAudit.issues.filter(i => i.code !== "EXAGGERATED_EXPRESSION_BREAK");
			if (slopIssues.length > 0) {
				issues.push({
					code: "VD-UNSLOP-003",
					shotId: shot.id,
					severity: "warn",
					message: `visualPrompt AI 슬롭·물리 근거 점검 경고: ${slopIssues.map(i => `${i.code}(${i.message})`).join(" · ")}`,
					fixHint: "슬롭 버즈워드·인공 광택을 제거하고 광원(lighting)·표면 질감(surface)·렌즈/구도(camera) 물리 근거를 명시하세요",
				});
			}
		}
	}

	const boundaries = shots.slice(1);
	if (boundaries.length > 0) {
		let nonCutCount = 0;
		let currentRun = 0;
		let maxNonCutRun = 0;
		let streakEndShotId: string | undefined;

		for (const s of boundaries) {
			const tr = (s.transitionIn ?? "cut").trim().toLowerCase();
			if (!CLEAN_CUT_TRANSITIONS.has(tr)) {
				nonCutCount++;
				currentRun++;
				if (currentRun > maxNonCutRun) {
					maxNonCutRun = currentRun;
					streakEndShotId = s.id;
				}
			} else {
				currentRun = 0;
			}
		}

		if (maxNonCutRun >= 3) {
			issues.push({
				code: "VD-UNSLOP-002",
				shotId: streakEndShotId,
				severity: "fail",
				message: `비-컷 전환이 ${maxNonCutRun}회 연속 배치돼 전환 남발(transition soup)로 차단됐어요`,
				fixHint: "상업 편집 기준(70%+ 깔끔한 cut/match_frame/J-cut/L-cut)에 맞춰 중간 경계를 cut으로 정리하세요",
			});
		}

		const nonCutRatio = nonCutCount / boundaries.length;
		if (boundaries.length >= 2 && nonCutRatio > 0.35) {
			const pct = Math.round(nonCutRatio * 100);
			issues.push({
				code: "VD-UNSLOP-002",
				severity: "warn",
				message: `화려한 비-컷 전환 비율이 ${pct}% (${nonCutCount}/${boundaries.length})로 상업 편집 기준(35% 이하)을 초과했어요`,
				fixHint: "대부분의 씬 경계는 cut·J-cut·L-cut으로 두고 시간 경과·장면 전환에만 비-컷 트랜지션을 제한적으로 쓰세요",
			});
		}
	}
}

function lintBlenderAssetPolicy(plan: ShotPlan, bible: SeriesBible | null, issues: PlanLintIssue[]): void {
	const bibleIsBlender = bible?.stack === "code-blender";
	for (const shot of plan.shots) {
		const promptText = [shot.visualPrompt, shot.beat, shot.motionBeat]
			.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
			.join(" ");
		const isBlenderShot =
			shot.stack === "code-blender" ||
			(shot.layerMode === "3d-cg" && (bibleIsBlender || BLENDER_HINT_RE.test(promptText)));
		if (!isBlenderShot) continue;

		if (promptText && BLENDER_EMPTY_PRIMITIVE_RE.test(promptText)) {
			issues.push({
				code: "VD-BLENDER-001",
				shotId: shot.id,
				severity: "fail",
				message: "Blender 빈 씬 bpy 프리미티브 직접 모델링(메타볼·기본 도형 조형)은 금지돼 있어요",
				fixHint: "Image-to-3D GLB(image-to-3d-glb)·외부 CAD/리그(external-asset)·Flow 레이어 2.5D 투영(25d-projection)으로 전환하고 assetSource와 assetPath를 지정하세요",
			});
			continue;
		}

		const src = shot.assetSource?.trim().toLowerCase() ?? "";
		const assetPath = shot.assetPath?.trim() ?? "";
		const hasApprovedSource = APPROVED_BLENDER_ASSET_SOURCES.has(src);
		const hasApprovedPath =
			BLENDER_ASSET_EXT_RE.test(assetPath) ||
			(src === "25d-projection" && PROJECTION_IMAGE_EXT_RE.test(assetPath));

		if (!hasApprovedSource && !hasApprovedPath) {
			issues.push({
				code: "VD-BLENDER-001",
				shotId: shot.id,
				severity: "fail",
				message: "code-blender 샷에 승인된 3D 에셋 소스(assetSource/assetPath)가 없어 빈 씬 프리미티브 모델링 위험으로 차단됐어요",
				fixHint: "assetSource(image-to-3d-glb | external-asset | 25d-projection | glb | fbx | usd | external-rig | cad-mesh)와 assetPath(.glb/.fbx/.usd 또는 25d-projection 이미지)를 명시하거나 hybrid-flow-remotion 2.5D 스택을 사용하세요",
			});
		}
	}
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
	lintFlowNaturalness(shots, issues);
	lintCharacterAndUnslop(plan, opts.bible ?? null, issues);
	lintBlenderAssetPolicy(plan, opts.bible ?? null, issues);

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
