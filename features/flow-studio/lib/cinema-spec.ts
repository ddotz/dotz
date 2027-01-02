import type { AudioMode, CameraMove } from "./meta-prompt.ts";
import {
	auditCopyUnslop,
	auditTransitionRestraint,
	auditUnslopPrompt,
	getUnslopNegativeTerms,
	mergeNegativeTerms,
} from "./unslop.ts";

export type ShotSize = "ews" | "ws" | "ms" | "mcu" | "cu" | "ecu" | "insert";
export type CameraLens = "24mm_wide" | "35mm_doc" | "50mm_natural" | "85mm_portrait" | "macro" | "anamorphic";
export type CameraAngle = "eye_level" | "low_angle" | "high_angle" | "over_shoulder" | "top_down" | "dutch";
export type CinemaCameraMove =
	| CameraMove
	| "dolly_in"
	| "dolly_out"
	| "orbit"
	| "crane_up"
	| "whip_pan";

export type ColorGradePreset =
	| "cinematic_film"
	| "warm_editorial"
	| "clean_commercial"
	| "moody_noir"
	| "pastel_soft"
	| "vibrant_pop";

export type CommercialFormat =
	| "commercial"
	| "shorts_hook"
	| "narrative"
	| "product_showcase"
	| "brand_film";

export type PacingStyle = "snappy" | "balanced" | "contemplative";
export type InFrameTextPolicy = "forbid" | "minimal_signage";
export type ClipSpeedEffect = "normal" | "slow_mo_80";

export type CommercialTransition =
	| "cut"
	| "match_frame"
	| "fade"
	| "dissolve"
	| "dip_black"
	| "dip_white"
	| "wipe_left"
	| "slide_left"
	| "smooth_left"
	| "whip_blur";

export type OverlayPosition = "bottom" | "center" | "top" | "lower_third";
export type OverlayStyle = "minimal" | "editorial" | "bold_shorts" | "cinema_title";

export type SceneOverlaySpec = {
	headline?: string;
	subtitle?: string;
	badge?: string;
	position?: OverlayPosition;
	style?: OverlayStyle;
	startSec?: number;
	endSec?: number;
};

export type SceneContinuityAnchor = {
	exitPose?: string;
	eyeLine?: "left_to_right" | "right_to_left" | "toward_camera" | "offscreen_right" | "offscreen_left";
	carriedProp?: string;
	lightingMatch?: string;
};

export type SceneMicroBeats = {
	opening: string;
	action: string;
	settle: string;
};

export type StoryAuditIssue = {
	severity: "error" | "warn";
	sceneNumber?: number;
	code: string;
	message: string;
	fix: string;
};

export type StoryAuditReport = {
	score: number;
	ready: boolean;
	summary: string;
	issues: StoryAuditIssue[];
};

const SHOT_SIZE_GUIDE: Record<ShotSize, { en: string; ko: string }> = {
	ews: { en: "Extreme wide establishing shot showing full environment scale and spatial context", ko: "익스트림 와이드" },
	ws: { en: "Wide shot showing full subject body within the surrounding location", ko: "와이드 샷" },
	ms: { en: "Medium shot framed from waist up, balancing subject performance and setting", ko: "미디엄 샷" },
	mcu: { en: "Medium close-up framed from chest up, emphasizing facial expression and gesture", ko: "미디엄 클로즈업" },
	cu: { en: "Intimate close-up focused on face and eyes with shallow depth of field", ko: "클로즈업" },
	ecu: { en: "Extreme close-up highlighting tactile micro-details, gaze, or texture", ko: "익스트림 클로즈업" },
	insert: { en: "Tight commercial insert shot isolating a hero object or hand interaction cleanly", ko: "인서트 컷" },
};

const LENS_GUIDE: Record<CameraLens, { en: string; ko: string }> = {
	"24mm_wide": { en: "24mm cinema prime lens, expansive depth, crisp foreground-background separation", ko: "24mm 광각" },
	"35mm_doc": { en: "35mm cinema lens, natural cinematic field of view, organic depth falloff", ko: "35mm 시네마" },
	"50mm_natural": { en: "50mm prime lens at f/2.0, human-eye perspective, creamy optical bokeh", ko: "50mm 표준" },
	"85mm_portrait": { en: "85mm portrait cinema prime at f/1.8, flattering facial compression and smooth background blur", ko: "85mm 인물" },
	macro: { en: "100mm macro cinema lens, razor-thin focus plane, rich tactile micro-texture", ko: "매크로" },
	anamorphic: { en: "40mm anamorphic cinema lens, subtle oval bokeh, refined horizontal highlight roll-off", ko: "아나모픽" },
};

const ANGLE_GUIDE: Record<CameraAngle, { en: string; ko: string }> = {
	eye_level: { en: "Eye-level camera height creating natural viewer empathy", ko: "아이레벨" },
	low_angle: { en: "Subtle low-angle hero framing lending presence and stature", ko: "로우앵글" },
	high_angle: { en: "Gentle high-angle framing revealing spatial layout and context", ko: "하이앵글" },
	over_shoulder: { en: "Over-the-shoulder framing grounding viewer perspective into the action", ko: "오버더숄더" },
	top_down: { en: "Overhead flat-lay top-down framing with clean geometric balance", ko: "탑다운" },
	dutch: { en: "Subtle dynamic tilt adding energetic visual tension", ko: "더치 틸트" },
};

export const CINEMA_CAMERA_GUIDE: Record<CinemaCameraMove, { en: string; ko: string }> = {
	static: { en: "Locked-off tripod composition with rock-steady framing and subtle subject motion", ko: "고정 샷" },
	slow_zoom: { en: "Gradual optical push-in drawing viewer focus gently toward the subject", ko: "천천히 줌인" },
	dolly_in: { en: "Smooth motorized dolly-in track moving physically forward with natural parallax", ko: "돌리 인" },
	dolly_out: { en: "Controlled dolly-out reveal expanding from subject into the wider scene", ko: "돌리 아웃" },
	orbit: { en: "Silky 30-degree arc orbit around the subject keeping sharp focus lock", ko: "오빗 회전" },
	tracking: { en: "Stabilized lateral gimbal tracking shot matching the subject's stride smoothly", ko: "트래킹 샷" },
	pan: { en: "Measured fluid-head pan revealing environment depth smoothly", ko: "팬 이동" },
	crane_up: { en: "Graceful rising jib/crane movement opening the composition upward", ko: "크레인 상승" },
	handheld: { en: "Controlled cinema-rig handheld micro-movement for authentic tactile presence without jitter", ko: "핸드헬드" },
	whip_pan: { en: "Crisp energetic pan accelerating toward the exit edge to motivate a seamless cut", ko: "휩 팬" },
};

const COLOR_GRADE_GUIDE: Record<ColorGradePreset, { en: string; ko: string }> = {
	cinematic_film: { en: "35mm theatrical film grade, rich tonal roll-off, warm skin highlights and deep clean shadows", ko: "시네마 필름" },
	warm_editorial: { en: "Warm lifestyle editorial color palette, golden sunlit highlights, soft creamy midtones", ko: "웜 에디토리얼" },
	clean_commercial: { en: "Crisp high-end commercial color science, true-to-life whites, clean contrast and refined vibrancy", ko: "클린 상업톤" },
	moody_noir: { en: "Atmospheric high-contrast dramatic lighting, sculpted rim highlights and deep cool shadows", ko: "무디 누아르" },
	pastel_soft: { en: "Airy soft pastel color harmony, lifted gentle shadows, cozy cohesive tones", ko: "소프트 파스텔" },
	vibrant_pop: { en: "Energetic modern commercial pop palette, crisp separation and punchy hero accents", ko: "비비드 팝" },
};

const AUDIO_GUIDE: Record<AudioMode, { en: string; ko: string }> = {
	ambient_sfx: { en: "Rich layered environmental ambience and tactile foley SFX synchronized with physical motion", ko: "현장음·폴리 SFX" },
	dialogue: { en: "Clear intimate spoken dialogue with natural vocal cadence and subtle room ambience", ko: "대사·내레이션" },
	music: { en: "Tasteful atmospheric score pulse paired with subtle physical foley", ko: "무드 음악·효과음" },
	silent: { en: "Clean atmospheric silence without spoken dialogue or music", ko: "무음" },
};

export function buildCommercialQualityGuardrails(inFrameTextPolicy: InFrameTextPolicy = "forbid"): string[] {
	const textLock =
		inFrameTextPolicy === "forbid"
			? "Strict No-Text Lock: ZERO readable text, letters, Korean/English characters, numbers, subtitles, UI overlays, watermarks, brand labels, or sharp signboards inside the generated frame; keep all props minimalist/unlabeled and any distant signage softly blurred in bokeh (titles and captions will be composited crisply in post-production)."
			: "Minimal Signage Discipline: Avoid small or Korean/English dense text; keep any background signage softly blurred and never render subtitles or watermarks.";

	return [
		textLock,
		"Natural Performance & Physics: Physically grounded weight transfer, realistic cloth and hair inertia, natural subtle eye blinks and breathing, anatomically consistent five-finger hands, coherent motion blur.",
		"Anti-Artifact Lock: Zero plastic/waxy skin sheen, zero frozen uncanny stare, zero object morphing, zero flickering textures, zero warped anatomy, zero sudden jump cuts.",
	];
}

export function compileCommercialKeyframePrompt(spec: {
	sceneNumber: number;
	totalScenes: number;
	title: string;
	visualDescription: string;
	openingAction: string;
	aspect: "16:9" | "9:16";
	shotSize: ShotSize;
	lens: CameraLens;
	cameraAngle: CameraAngle;
	colorGrade: ColorGradePreset;
	stylePreset?: string;
	lighting?: string;
	mood?: string;
	inFrameTextPolicy?: InFrameTextPolicy;
	continuityPromptBlock?: string;
	continuityAnchor?: SceneContinuityAnchor;
	avoid?: string[];
}): { prompt: string; koSummary: string } {
	const shot = SHOT_SIZE_GUIDE[spec.shotSize];
	const lens = LENS_GUIDE[spec.lens];
	const angle = ANGLE_GUIDE[spec.cameraAngle];
	const grade = COLOR_GRADE_GUIDE[spec.colorGrade];
	const lighting = spec.lighting?.trim() || spec.mood?.trim() || "Motivated directional key light with soft bounce fill and subtle rim separation";
	const guardrails = buildCommercialQualityGuardrails(spec.inFrameTextPolicy ?? "forbid");
	const avoidList = mergeNegativeTerms(
		[
			"garbled text",
			"subtitles",
			"watermarks",
			"extra fingers",
			"plastic skin",
			"awkward frozen smile",
		],
		getUnslopNegativeTerms(spec.stylePreset),
		spec.avoid,
	);

	const continuityLines: string[] = [];
	if (spec.continuityAnchor?.eyeLine) continuityLines.push(`Screen Direction / Eye-line: ${spec.continuityAnchor.eyeLine.replace(/_/g, " ")}.`);
	if (spec.continuityAnchor?.carriedProp) continuityLines.push(`Carried Prop Lock: ${spec.continuityAnchor.carriedProp}.`);
	if (spec.continuityAnchor?.lightingMatch) continuityLines.push(`Lighting Continuity: ${spec.continuityAnchor.lightingMatch}.`);

	const prompt = [
		`Commercial Storyboard Master Keyframe (Scene ${spec.sceneNumber}/${spec.totalScenes} — ${spec.title}, ${spec.aspect}):`,
		...(spec.continuityPromptBlock ? [spec.continuityPromptBlock] : []),
		`Subject & Staging: ${spec.visualDescription.trim()}. Captured at the opening beat: ${spec.openingAction.trim()}.`,
		`Cinematography: ${shot.en}. ${lens.en}. ${angle.en}. Rule-of-thirds commercial composition with clean visual hierarchy and uncluttered negative space for post-production typography.`,
		`Lighting & Color Grade: ${lighting}. ${grade.en}.`,
		...(continuityLines.length ? [continuityLines.join(" ")] : []),
		...guardrails,
		`Constraints: Avoid ${avoidList.join(", ")}.`,
	].join("\n");

	const koSummary = `씬 ${spec.sceneNumber} 키프레임 (${shot.ko} · ${lens.ko} · ${grade.ko})`;
	return { prompt, koSummary };
}

export function compileCommercialVideoPrompt(spec: {
	sceneNumber: number;
	totalScenes: number;
	title: string;
	visualDescription: string;
	action: string;
	beats?: SceneMicroBeats;
	aspect: "16:9" | "9:16";
	durationSec: number;
	shotSize: ShotSize;
	lens: CameraLens;
	cameraAngle: CameraAngle;
	camera: CinemaCameraMove;
	colorGrade: ColorGradePreset;
	stylePreset?: string;
	audio: AudioMode;
	dialogue?: string;
	sfx?: string;
	lighting?: string;
	mood?: string;
	fromOpeningFrame: boolean;
	inFrameTextPolicy?: InFrameTextPolicy;
	continuityPromptBlock?: string;
	continuityAnchor?: SceneContinuityAnchor;
	avoid?: string[];
}): { prompt: string; koSummary: string } {
	const durationSec = Math.max(4, Math.min(8, Math.round(spec.durationSec || 6)));
	const b1 = Math.max(1, Math.round(durationSec * 0.3));
	const b2 = Math.max(b1 + 1, Math.round(durationSec * 0.72));
	const shot = SHOT_SIZE_GUIDE[spec.shotSize];
	const lens = LENS_GUIDE[spec.lens];
	const angle = ANGLE_GUIDE[spec.cameraAngle];
	const cam = CINEMA_CAMERA_GUIDE[spec.camera];
	const grade = COLOR_GRADE_GUIDE[spec.colorGrade];
	const audioInfo = AUDIO_GUIDE[spec.audio];
	const lighting = spec.lighting?.trim() || spec.mood?.trim() || "Consistent cinema key lighting with natural shadow falloff";
	const guardrails = buildCommercialQualityGuardrails(spec.inFrameTextPolicy ?? "forbid");
	const avoidList = mergeNegativeTerms(getUnslopNegativeTerms(spec.stylePreset), spec.avoid);

	const openingBeat = spec.beats?.opening?.trim() || `Establish ${spec.visualDescription.trim()} with natural breathing and calm posture`;
	const actionBeat = spec.beats?.action?.trim() || spec.action.trim();
	const settleBeat = spec.beats?.settle?.trim() || "Settle smoothly into a clean motivated end pose ready for the next cut";

	const audioLine =
		spec.audio === "dialogue" && spec.dialogue?.trim()
			? `${audioInfo.en}. Spoken line (natural understated delivery, no exaggerated mouth movements): "${spec.dialogue.trim()}".`
			: audioInfo.en;

	const continuityBits: string[] = [];
	if (spec.continuityAnchor?.eyeLine) continuityBits.push(`Maintain screen direction (${spec.continuityAnchor.eyeLine.replace(/_/g, " ")})`);
	if (spec.continuityAnchor?.carriedProp) continuityBits.push(`Keep prop continuity (${spec.continuityAnchor.carriedProp})`);
	if (spec.continuityAnchor?.exitPose) continuityBits.push(`End-of-shot pose target: ${spec.continuityAnchor.exitPose}`);
	if (spec.continuityAnchor?.lightingMatch) continuityBits.push(`Match lighting from adjacent shot: ${spec.continuityAnchor.lightingMatch}`);

	const header = spec.fromOpeningFrame
		? `Commercial Cinema Shot from Locked Opening Frame (Scene ${spec.sceneNumber}/${spec.totalScenes} — ${spec.title}, ${spec.aspect}, ${durationSec}s): Animate directly from the provided opening frame while preserving exact character likeness, costume, framing, and set continuity without initial snap or morphing.`
		: `Commercial Cinema Shot (Scene ${spec.sceneNumber}/${spec.totalScenes} — ${spec.title}, ${spec.aspect}, ${durationSec}s): ${spec.visualDescription.trim()}.`;

	const prompt = [
		header,
		...(spec.continuityPromptBlock ? [spec.continuityPromptBlock] : []),
		"Shot & Cinematography:",
		`- Framing & Optics: ${shot.en}. ${lens.en}. ${angle.en}.`,
		`- Camera Motion: ${cam.en}.`,
		`- Lighting & Grade: ${lighting}. ${grade.en}.`,
		"Micro-Action Timeline:",
		`- 0-${b1}s: ${openingBeat}.`,
		`- ${b1}-${b2}s: ${actionBeat}.`,
		`- ${b2}-${durationSec}s: ${settleBeat}.`,
		...(continuityBits.length ? [`Continuity Lock: ${continuityBits.join(". ")}.`] : []),
		`Sound Design: ${audioLine}${spec.sfx?.trim() ? ` Specific Foley/SFX: ${spec.sfx.trim()}.` : ""}`,
		...guardrails,
		...(avoidList.length ? [`Avoid: ${avoidList.join(", ")}.`] : []),
	].join("\n");

	const koSummary = `${shot.ko} · ${lens.ko} · ${cam.ko} · ${grade.ko} (${durationSec}초)`;
	return { prompt, koSummary };
}

export type AuditableCharacterStatus = {
	id: string;
	name: string;
	exists: boolean;
	locked: boolean;
	hasPortrait: boolean;
	hasTurnaround: boolean;
	hasExpressions: boolean;
	hasDetailSpec: boolean;
};

export type AuditableStory = {
	title?: string;
	aspect: "16:9" | "9:16";
	format: CommercialFormat;
	inFrameTextPolicy: InFrameTextPolicy;
	characterIds?: string[];
	characterStatuses?: AuditableCharacterStatus[];
	scenes: Array<{
		sceneNumber: number;
		title: string;
		durationSec: number;
		characterIds?: string[];
		outfit?: string;
		location?: string;
		lighting?: string;
		visualDescription: string;
		action: string;
		shotSize: ShotSize;
		camera: CinemaCameraMove;
		audio: AudioMode;
		dialogue?: string;
		transition: CommercialTransition;
		renderMode: string;
		endFramePath?: string;
		beats?: SceneMicroBeats;
		continuityAnchor?: SceneContinuityAnchor;
		overlay?: SceneOverlaySpec;
		subtitles?: Array<{ text: string }>;
	}>;
};

const TEXT_RISK_RE =
	/(?:자막|타이틀|글자|문구|텍스트|메뉴판|간판\s*글씨|스마트폰\s*화면|문자\s*메시지|로고\s*문구|subtitle|caption|headline|text\s+on\s+screen|readable\s+text|sign\s+reading|phone\s+screen\s+text|typography|watermark)/i;

const ARTIFACT_RISK_RE =
	/(?:글씨를\s*쓰|손글씨|키보드\s*타이핑|문자\s*입력|손가락을\s*세|수십\s*명의\s*얼굴|군중\s*클로즈업|writing\s+letters|typing\s+text|counting\s+fingers|crowd\s+of\s+faces|tiny\s+letters)/i;

const OUTFIT_CHANGE_MOTIVATION_RE =
	/(?:갈아입|의상\s*변경|옷을\s*바꾸|다음\s*날|change\s+outfit|changes?\s+into|next\s+day|different\s+outfit)/i;

const TIME_SHIFT_MOTIVATION_RE =
	/(?:밤이\s*되|저녁|야간|다음\s*날|새벽|해가\s*지|nightfall|evening|next\s+morning|later\s+that\s+night|sunset|dusk|dawn)/i;

function classifyLightingTone(raw?: string): "warm_day" | "cool_night" | "neutral" {
	if (!raw?.trim()) return "neutral";
	const t = raw.toLowerCase();
	const isWarmDay = /golden|warm|sunlight|daylight|afternoon|morning|tungsten|따뜻|햇살|자연광|노을|주간|오전|오후/.test(t);
	const isCoolNight = /cool|blue|moonlight|night|noir|neon|fluorescent|cold|야간|차갑|푸른|밤|네온|형광/.test(t);
	if (isWarmDay && !isCoolNight) return "warm_day";
	if (isCoolNight && !isWarmDay) return "cool_night";
	return "neutral";
}

function auditStoryCopy(story: AuditableStory, issues: StoryAuditIssue[]): number {
	const copyTexts: string[] = [];
	if (story.title?.trim()) copyTexts.push(story.title);
	for (const s of story.scenes) {
		if (s.title?.trim()) copyTexts.push(s.title);
		if (s.dialogue?.trim()) copyTexts.push(s.dialogue);
		if (s.overlay?.headline?.trim()) copyTexts.push(s.overlay.headline);
		if (s.overlay?.subtitle?.trim()) copyTexts.push(s.overlay.subtitle);
		if (s.subtitles?.length) {
			for (const cue of s.subtitles) {
				if (cue.text?.trim()) copyTexts.push(cue.text);
			}
		}
	}
	const copyAudit = auditCopyUnslop(copyTexts);
	let delta = 0;
	for (const finding of copyAudit.findings) {
		delta -= 7;
		issues.push({
			severity: "warn",
			code: "AI_COPY_SLOP",
			message: `AI 번역투/상투 카피 감지 (${finding.matchedPhrases.join(", ")}): "${finding.text.slice(0, 60)}"`,
			fix: finding.fix,
		});
	}
	return delta;
}

function auditCharacterStatuses(statuses: AuditableCharacterStatus[], issues: StoryAuditIssue[]): number {
	let delta = 0;
	for (const cs of statuses) {
		if (!cs.exists) {
			delta -= 20;
			issues.push({
				severity: "error",
				code: "CHARACTER_SHEET_MISSING",
				message: `스토리에 지정된 캐릭터 "${cs.id}"의 설정시트를 찾을 수 없어요.`,
				fix: `\`character create ${cs.id}\`로 설정시트를 먼저 등록하세요.`,
			});
			continue;
		}
		const sheetCount = [cs.hasPortrait, cs.hasTurnaround, cs.hasExpressions].filter(Boolean).length;
		if (cs.locked && sheetCount === 0) {
			delta -= 20;
			issues.push({
				severity: "error",
				code: "LOCKED_CHARACTER_NO_SHEETS",
				message: `잠긴 캐릭터 "${cs.name}"(${cs.id})의 공식 레퍼런스 시트(portrait/turnaround/expressions)가 하나도 없어요.`,
				fix: `\`character generate-sheet ${cs.id} --variant portrait\` 및 \`--variant turnaround\`로 공식 시트를 생성하세요.`,
			});
		} else if (cs.locked && sheetCount === 1) {
			delta -= 4;
			issues.push({
				severity: "warn",
				code: "CHARACTER_SHEETS_INCOMPLETE",
				message: `캐릭터 "${cs.name}"(${cs.id})에 공식 시트가 1장뿐이어서 측면·표정 일관성이 흔들릴 수 있어요.`,
				fix: `\`character generate-sheet ${cs.id} --variant turnaround\`와 \`--variant expressions\`를 추가하세요.`,
			});
		}
		if (!cs.locked) {
			delta -= 5;
			issues.push({
				severity: "warn",
				code: "CHARACTER_NOT_LOCKED",
				message: `캐릭터 "${cs.name}"(${cs.id})가 아직 잠금(locked) 상태가 아니에요.`,
				fix: `레퍼런스 시트 확인 후 \`character lock ${cs.id}\`로 고정하세요.`,
			});
			if (sheetCount === 0) {
				delta -= 5;
				issues.push({
					severity: "warn",
					code: "CHARACTER_REFS_MISSING",
					message: `캐릭터 "${cs.name}"(${cs.id})의 공식 시트(portrait/turnaround/expressions)가 아직 생성되지 않았어요.`,
					fix: `\`character generate-sheet ${cs.id} --variant portrait\`로 레퍼런스 이미지를 고정하세요.`,
				});
			}
		}
	}
	return delta;
}

type SceneAuditState = {
	storyCharIds: string[];
	knownChars: AuditableCharacterStatus[];
	sameShotRun: number;
	sameCamRun: number;
};

function auditAdjacentScene(
	s: AuditableStory["scenes"][number],
	prev: AuditableStory["scenes"][number],
	combinedText: string,
	activeCharIds: string[],
	state: SceneAuditState,
	issues: StoryAuditIssue[],
): number {
	let delta = 0;
	const prevChars = prev.characterIds && prev.characterIds.length > 0 ? prev.characterIds : state.storyCharIds;
	const sharesChar = activeCharIds.some(cid => prevChars.includes(cid));

	if (sharesChar && (prev.outfit || s.outfit) && (prev.outfit ?? "default") !== (s.outfit ?? "default")) {
		if (!OUTFIT_CHANGE_MOTIVATION_RE.test(combinedText)) {
			delta -= 7;
			issues.push({
				severity: "warn",
				sceneNumber: s.sceneNumber,
				code: "CHARACTER_OUTFIT_JUMP",
				message: `씬 ${prev.sceneNumber}→${s.sceneNumber} 사이 캐릭터 의상이 서사적 이유 없이 변경됐어요 (${prev.outfit ?? "default"} → ${s.outfit ?? "default"}).`,
				fix: "의상을 동일하게 맞추거나 장면 묘사에 의상 변경/시간 경과 근거를 명시하세요.",
			});
		}
	}

	const sameLoc = !prev.location || !s.location || prev.location === s.location;
	if (sameLoc && prev.lighting && s.lighting) {
		const prevTone = classifyLightingTone(prev.lighting);
		const currTone = classifyLightingTone(s.lighting);
		if (prevTone !== "neutral" && currTone !== "neutral" && prevTone !== currTone && !TIME_SHIFT_MOTIVATION_RE.test(combinedText)) {
			delta -= 7;
			issues.push({
				severity: "warn",
				sceneNumber: s.sceneNumber,
				code: "SCENE_LIGHTING_JUMP",
				message: `씬 ${prev.sceneNumber}→${s.sceneNumber}이 같은 공간인데 조명·색온도가 급변했어요 (${prevTone} → ${currTone}).`,
				fix: "인접 씬의 `--lighting` 색온도를 일치시키거나 시간/장소 이동 근거를 추가하세요.",
			});
		}
	}

	state.sameShotRun = prev.shotSize === s.shotSize ? state.sameShotRun + 1 : 1;
	state.sameCamRun = prev.camera === s.camera ? state.sameCamRun + 1 : 1;
	if (state.sameShotRun === 3) {
		delta -= 9;
		issues.push({
			severity: "warn",
			sceneNumber: s.sceneNumber,
			code: "MONOTONOUS_SHOT_SIZE",
			message: `씬 ${s.sceneNumber - 2}~${s.sceneNumber}이 모두 같은 샷 크기(${s.shotSize})라 리듬이 단조로워요.`,
			fix: "와이드(ws) → 미디엄(ms/mcu) → 인서트/클로즈업(ecu/cu)으로 샷 크기를 교차하세요.",
		});
	}
	if (state.sameCamRun === 3) {
		delta -= 7;
		issues.push({
			severity: "warn",
			sceneNumber: s.sceneNumber,
			code: "MONOTONOUS_CAMERA",
			message: `씬 ${s.sceneNumber - 2}~${s.sceneNumber}의 카메라 움직임(${s.camera})이 3회 연속 동일해요.`,
			fix: "dolly_in, tracking, orbit, static 등을 번갈아 배치해 시각 리듬을 살리세요.",
		});
	}
	return delta;
}

function auditSingleScene(
	story: AuditableStory,
	s: AuditableStory["scenes"][number],
	prev: AuditableStory["scenes"][number] | undefined,
	state: SceneAuditState,
	issues: StoryAuditIssue[],
): number {
	let delta = 0;
	const combinedText = `${s.visualDescription} ${s.action} ${s.beats?.opening ?? ""} ${s.beats?.action ?? ""}`;
	const activeCharIds = s.characterIds && s.characterIds.length > 0 ? s.characterIds : state.storyCharIds;

	if (story.inFrameTextPolicy === "forbid" && TEXT_RISK_RE.test(combinedText)) {
		delta -= 18;
		issues.push({
			severity: "error",
			sceneNumber: s.sceneNumber,
			code: "TEXT_IN_FRAME_RISK",
			message: `씬 ${s.sceneNumber} 시각 묘사에 화면 내 텍스트/자막/문구 표현이 포함되어 AI 텍스트 깨짐 위험이 높아요.`,
			fix: `시각 묘사에서 글자/자막 지시를 제거하고 \`--overlay-headline\`/\`--overlay-subtitle\`(후처리 벡터 오버레이)로 옮기세요.`,
		});
	}

	if (ARTIFACT_RISK_RE.test(combinedText)) {
		delta -= 10;
		issues.push({
			severity: "warn",
			sceneNumber: s.sceneNumber,
			code: "AI_ARTIFACT_PRONE_ACTION",
			message: `씬 ${s.sceneNumber}에 손가락·작은 글씨·군중 얼굴 등 AI 아티팩트가 흔히 생기는 동작이 있어요.`,
			fix: "오버더숄더 아웃포커스 샷이나 표정 리액션 클로즈업, 단순한 단일 제스처로 연출을 우회하세요.",
		});
	}

	const unslopScene = auditUnslopPrompt(combinedText, {
		checkPhysicalGrounding: false,
		inFrameTextPolicy: "minimal_signage",
	});
	for (const uIssue of unslopScene.issues) {
		if (uIssue.code === "IN_FRAME_TEXT_RISK" || uIssue.code === "ANATOMY_HAND_RISK") continue;
		delta -= uIssue.code === "EXAGGERATED_EXPRESSION_BREAK" ? 12 : 8;
		issues.push({
			severity: uIssue.severity,
			sceneNumber: s.sceneNumber,
			code: uIssue.code,
			message: `씬 ${s.sceneNumber}: ${uIssue.message}`,
			fix: uIssue.fix,
		});
	}

	if (activeCharIds.length > 0 && s.durationSec > 6) {
		const hasAnchorSplit =
			s.transition === "match_frame" ||
			s.renderMode === "chain_last_frame" ||
			s.renderMode === "bridge_keyframes" ||
			Boolean(s.endFramePath);
		if (!hasAnchorSplit) {
			delta -= 8;
			issues.push({
				severity: "warn",
				sceneNumber: s.sceneNumber,
				code: "LONG_CHARACTER_SCENE_NO_ANCHOR",
				message: `씬 ${s.sceneNumber}은 캐릭터 등장 씬이 ${s.durationSec}초(>6초)인데 앵커 분할(match_frame/chain_last_frame/endFrame)이 없어 후반부 일관성 드리프트 위험이 있어요.`,
				fix: "6초 이하 2개 씬으로 분할하거나 `--mode chain_last_frame` / `--end-frame`으로 FLF2V 앵커를 걸어 주세요.",
			});
		}
	}

	if (activeCharIds.length === 0 && state.knownChars.length > 0) {
		const mentioned = state.knownChars.find(c => combinedText.includes(c.name));
		if (mentioned) {
			delta -= 8;
			issues.push({
				severity: "warn",
				sceneNumber: s.sceneNumber,
				code: "CHARACTER_ANCHOR_MISSING",
				message: `씬 ${s.sceneNumber} 묘사에 "${mentioned.name}"이 등장하지만 캐릭터 ID가 바인딩되지 않아 불변 앵커가 누락돼요.`,
				fix: `\`story update-scene <id> --scene ${s.sceneNumber} --character ${mentioned.id}\`로 캐릭터 앵커를 연결하세요.`,
			});
		}
	}

	if (s.audio === "dialogue" && (s.shotSize === "ews" || s.shotSize === "ws")) {
		delta -= 8;
		issues.push({
			severity: "warn",
			sceneNumber: s.sceneNumber,
			code: "DISTANT_DIALOGUE_LIPSYNC",
			message: `씬 ${s.sceneNumber}은 원거리 샷(${s.shotSize})에서 대사를 말해 입모양이 어색해질 수 있어요.`,
			fix: "샷 크기를 mcu/cu로 당기거나 화면 밖 내레이션/환경음으로 전환하세요.",
		});
	}

	if (s.visualDescription.trim().length < 18) {
		delta -= 8;
		issues.push({
			severity: "warn",
			sceneNumber: s.sceneNumber,
			code: "UNDERSPECIFIED_VISUAL",
			message: `씬 ${s.sceneNumber}의 시각 묘사가 너무 짧아 단순하고 밋밋한 화면이 나올 수 있어요.`,
			fix: "배경 디테일·소품·인물 표정과 동작을 구체적으로 보강하세요.",
		});
	}

	if (!s.beats?.opening || !s.beats?.action || !s.beats?.settle) {
		delta -= 5;
		issues.push({
			severity: "warn",
			sceneNumber: s.sceneNumber,
			code: "MISSING_MICRO_BEATS",
			message: `씬 ${s.sceneNumber}에 3비트 미세 동작(opening/action/settle)이 비어 있어요.`,
			fix: "`--beats-json`으로 도입·핵심동작·마무리 포즈를 지정하면 컷 완성도가 크게 올라가요.",
		});
	}

	if ((s.transition === "match_frame" || s.renderMode === "chain_last_frame") && !s.continuityAnchor?.lightingMatch && !s.continuityAnchor?.eyeLine) {
		delta -= 6;
		issues.push({
			severity: "warn",
			sceneNumber: s.sceneNumber,
			code: "CONTINUITY_ANCHOR_MISSING",
			message: `씬 ${s.sceneNumber}이 연속 컷(${s.transition})인데 시선 방향·조명 연속성 앵커가 없어요.`,
			fix: "`--continuity-json`으로 eyeLine/lightingMatch/exitPose를 명시하세요.",
		});
	}

	if (prev) {
		delta += auditAdjacentScene(s, prev, combinedText, activeCharIds, state, issues);
	}
	return delta;
}

export function auditStoryPlan(story: AuditableStory): StoryAuditReport {
	const issues: StoryAuditIssue[] = [];
	const scenes = story.scenes;
	let score = 100;

	if (scenes.length === 0) {
		return {
			score: 0,
			ready: false,
			summary: "씬이 비어 있어 제작할 수 없어요.",
			issues: [{ severity: "error", code: "EMPTY_STORY", message: "스토리보드에 최소 1개 이상의 씬이 필요해요.", fix: "story plan으로 씬을 구성하세요." }],
		};
	}

	const first = scenes[0]!;
	if ((story.aspect === "9:16" || story.format === "shorts_hook" || story.format === "commercial") && first.durationSec > 5 && first.camera === "static") {
		score -= 8;
		issues.push({
			severity: "warn",
			sceneNumber: 1,
			code: "WEAK_HOOK",
			message: "1번 씬이 5초를 넘고 고정 샷이라 초반 2초 시각 훅이 약해질 수 있어요.",
			fix: "1번 씬을 4초 이내의 dolly_in/tracking 또는 ecu/mcu 임팩트 컷으로 당겨 주세요.",
		});
	}

	const transitionAudit = auditTransitionRestraint(scenes);
	for (const tIssue of transitionAudit.issues) {
		score -= tIssue.severity === "error" ? 16 : 9;
		issues.push({
			severity: tIssue.severity,
			code: tIssue.code,
			message: tIssue.message,
			fix: tIssue.fix,
		});
	}

	score += auditStoryCopy(story, issues);
	if (story.characterStatuses && story.characterStatuses.length > 0) {
		score += auditCharacterStatuses(story.characterStatuses, issues);
	}

	const state: SceneAuditState = {
		storyCharIds: story.characterIds ?? [],
		knownChars: story.characterStatuses?.filter(c => c.exists) ?? [],
		sameShotRun: 1,
		sameCamRun: 1,
	};
	for (let i = 0; i < scenes.length; i++) {
		score += auditSingleScene(story, scenes[i]!, i > 0 ? scenes[i - 1] : undefined, state, issues);
	}

	const finalScore = Math.max(0, Math.min(100, score));
	const errorCount = issues.filter(i => i.severity === "error").length;
	const warnCount = issues.filter(i => i.severity === "warn").length;
	const summary =
		errorCount > 0
			? `QA 점수 ${finalScore}/100 — 차단 오류 ${errorCount}건, 경고 ${warnCount}건 (수정 후 렌더 권장)`
			: warnCount > 0
				? `QA 점수 ${finalScore}/100 — 렌더 가능 (개선 권장 ${warnCount}건)`
				: `QA 점수 ${finalScore}/100 — 상업용 기준 통과 (바로 제작 가능)`;

	return {
		score: finalScore,
		ready: errorCount === 0,
		summary,
		issues,
	};
}
