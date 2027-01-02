import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { flowRoot, writeAtomic } from "./store.ts";
import { buildUnslopNegativeBlock, getUnslopNegativeTerms, mergeNegativeTerms } from "./unslop.ts";

export type MediaKind = "image" | "video";
export type AspectRatio = "16:9" | "9:16" | "1:1" | "4:3" | "3:4";
export type ImageStyle = "photoreal" | "editorial" | "illustration" | "3d" | "minimal";
export type CameraMove = "static" | "slow_zoom" | "tracking" | "pan" | "handheld";
export type AudioMode = "ambient_sfx" | "dialogue" | "music" | "silent";

export type FlowRegion = {
	label?: string;
	bbox?: [number, number, number, number];
	polygon?: [number, number][];
};

export type FlowTransform = {
	objectName?: string;
	srcBbox?: [number, number, number, number];
	dstBbox: [number, number, number, number];
	scale?: number;
	dx?: number;
	dy?: number;
};

export type FlowObjectAction = "move_resize" | "delete" | "edit" | "remove_bg" | "extract_object";

export type FlowPrefs = {
	defaultImageAspect?: AspectRatio;
	defaultVideoAspect?: "16:9" | "9:16";
	defaultStyle?: ImageStyle;
	defaultResolution?: "1K" | "2K";
	defaultCamera?: CameraMove;
	defaultAudio?: AudioMode;
	defaultCount?: number;
};

export type BriefAssessment = {
	kind: MediaKind;
	needsClarification: boolean;
	missingAxes: ("aspect" | "style" | "camera" | "audio" | "mood")[];
	inferred: {
		aspect: AspectRatio;
		style?: ImageStyle;
		camera?: CameraMove;
		audio?: AudioMode;
		mood?: string;
		resolution?: "1K" | "2K";
		detectedAxes: string[];
	};
	cardMarkdown: string;
};

export type CompiledPrompt = {
	prompt: string;
	koSummary: string;
	aspect: AspectRatio;
	resolution?: "1K" | "2K";
	style?: ImageStyle;
	camera?: CameraMove;
	audio?: AudioMode;
	durationSec?: number;
};

const ASPECT_RULES: [AspectRatio, RegExp][] = [
	["9:16", /9\s*:\s*16|세로|쇼츠|shorts|릴스|reels|틱톡|tiktok|스토리|vertical|portrait/i],
	["16:9", /16\s*:\s*9|가로|유튜브|youtube|와이드|widescreen|landscape/i],
	["1:1", /1\s*:\s*1|정사각|스퀘어|square|피드|프로필/i],
	["4:3", /4\s*:\s*3|프레젠테이션|슬라이드/i],
	["3:4", /3\s*:\s*4|포스터|세로\s*화보/i],
];

const STYLE_RULES: [ImageStyle, RegExp][] = [
	["editorial", /에디토리얼|화보|매거진|editorial|lookbook|룩북/i],
	["illustration", /일러스트|애니|만화|수채화|드로잉|illustration|anime|watercolor|cartoon|그림체/i],
	["3d", /\b3d\b|3디|픽사|블렌더|blender|isometric|아이소메트릭|cgi|render/i],
	["minimal", /미니멀|심플|플랫|아이콘|로고|minimal|flat\s*design|vector/i],
	["photoreal", /실사|사진|포토|photoreal|realistic|dslr|film\s*photo|candid|스튜디오\s*촬영/i],
];

const CAMERA_RULES: [CameraMove, RegExp][] = [
	["slow_zoom", /줌\s*인|줌\s*아웃|서서히\s*다가가|slow\s*zoom|push\s*in|dolly\s*in/i],
	["tracking", /트래킹|따라가|tracking|follow\s*shot|orbit/i],
	["pan", /패닝|팬\s*샷|훑|pan(?:ning)?|tilt|sweep/i],
	["handheld", /핸드헬드|브이로그|1인칭|흔들|handheld|vlog|\bpov\b/i],
	["static", /고정|삼각대|static|locked\s*off|still\s*camera/i],
];

const AUDIO_RULES: [AudioMode, RegExp][] = [
	["silent", /무음|소리\s*없|silent|no\s*audio|mute/i],
	["dialogue", /대사|말하|내레이션|나레이션|인터뷰|dialogue|speaking|voiceover|narration/i],
	["music", /배경음|음악|bgm|브금|music|soundtrack|lo-fi|연주곡/i],
	["ambient_sfx", /환경음|효과음|asmr|빗소리|바람\s*소리|ambient|sfx|foley|sound\s*effects/i],
];

const MOOD_RULES: [string, RegExp][] = [
	["warm golden hour", /노을|해질녘|따뜻|포근|cozy|warm|golden\s*hour|sunset/i],
	["moody nocturnal practical light", /네온|사이버펑크|야경|어두운|느와르|neon|moody|noir|night|rainy|비\s*오는/i],
	["bright airy daylight", /밝은|화사|자연광|햇살|청량|bright|airy|daylight|pastel|morning/i],
	["high-contrast motivated directional light", /시네마틱|극적|드라마틱|빈티지|cinematic|dramatic|vintage|film/i],
	["clean modern studio", /모던|깔끔|스튜디오|차분|modern|clean|calm|minimalist/i],
];

const STYLE_DIRECTIONS: Record<ImageStyle, { en: string; ko: string }> = {
	photoreal: {
		en: "Authentic candid photograph shot on a full-frame 50mm f/2.0 lens, natural skin pores, tactile fabric weave, subtle optical depth of field, honest micro-imperfections",
		ko: "실사 사진 스타일",
	},
	editorial: {
		en: "Magazine editorial photography shot on an 85mm f/2.2 prime, motivated studio softbox and window light interplay, calibrated filmic tonal balance, natural surface grain",
		ko: "에디토리얼 화보 스타일",
	},
	illustration: {
		en: "Hand-crafted 2D digital illustration, uniform ink line weight, deliberate matte cel or gouache shadow planes, restrained cohesive color palette",
		ko: "일러스트 스타일",
	},
	"3d": {
		en: "Physically based 3D render with distinct roughness contrast across matte clay, woven fabric, and brushed metal, soft bounce lighting, grounded studio silhouettes",
		ko: "3D 렌더 스타일",
	},
	minimal: {
		en: "Clean minimalist visual design, generous uncluttered negative space, honest matte surface texture, restrained geometric balance",
		ko: "미니멀 스타일",
	},
};

const CAMERA_DIRECTIONS: Record<CameraMove, { en: string; ko: string }> = {
	static: { en: "Locked-off tripod frame with subtle natural subject motion inside a steady composition", ko: "고정 카메라" },
	slow_zoom: { en: "Smooth, imperceptible slow push-in toward the focal subject to build intimacy", ko: "느린 줌인" },
	tracking: { en: "Fluid gimbal tracking shot moving smoothly alongside the subject at eye level", ko: "트래킹 샷" },
	pan: { en: "Measured horizontal pan revealing the foreground and environmental context", ko: "수평 패닝" },
	handheld: { en: "Organic handheld documentary movement with gentle micro-motion and human presence", ko: "핸드헬드" },
};

const AUDIO_DIRECTIONS: Record<AudioMode, { en: string; ko: string }> = {
	ambient_sfx: { en: "Rich diegetic ambient soundscape and crisp natural foley synced to on-screen motion; no background music", ko: "현장 환경음·효과음" },
	dialogue: { en: "Clear natural spoken dialogue with realistic room acoustics and subtle environmental ambience", ko: "대사·보이스 중심" },
	music: { en: "Atmospheric instrumental underscore complementing the pacing with soft room ambience", ko: "배경 음악 중심" },
	silent: { en: "Silent visual piece with no dialogue, no voiceover, and no soundtrack", ko: "무음" },
};

function matchRule<T>(text: string, rules: [T, RegExp][]): T | undefined {
	for (const [value, re] of rules) {
		if (re.test(text)) return value;
	}
	return undefined;
}

function buildDecisionCard(kind: MediaKind, axes: ("aspect" | "style" | "camera" | "audio" | "mood")[]): string {
	const blocks: string[] = [];
	for (const axis of axes.slice(0, 3)) {
		if (axis === "aspect") {
			if (kind === "video") {
				blocks.push(
					[
						"결정: 영상 비율 · 어떤 화면 비율로 만들까요?",
						"**1) 16:9 가로 (기본)**",
						"유튜브·와이드 화면에 맞아요.",
						"**2) 9:16 세로**",
						"쇼츠·릴스·모바일 전체 화면에 맞아요.",
					].join("\n"),
				);
			} else {
				blocks.push(
					[
						"결정: 화면 비율 · 어떤 비율로 만들까요?",
						"**1) 16:9 가로 (기본)**",
						"배너·슬라이드·와이드 구도에 맞아요.",
						"**2) 9:16 세로**",
						"모바일·스토리·포스터 구도에 맞아요.",
						"**3) 1:1 정사각**",
						"피드·썸네일·프로필에 무난해요.",
					].join("\n"),
				);
			}
		} else if (axis === "style") {
			blocks.push(
				[
					"결정: 비주얼 스타일 · 어떤 느낌으로 갈까요?",
					"**1) 실사 사진 (기본)**",
					"자연스러운 카메라 촬영 느낌이에요.",
					"**2) 에디토리얼 화보**",
					"연출된 조명과 세련된 색감이에요.",
					"**3) 일러스트 · 3D · 미니멀**",
					"그림체·렌더·깔끔한 그래픽 중 원하는 방향을 적어 주세요.",
				].join("\n"),
			);
		} else if (axis === "mood") {
			blocks.push(
				[
					"결정: 분위기와 조명 · 어떤 톤이 좋을까요?",
					"**1) 따뜻한 자연광 · 노을 (기본)**",
					"부드럽고 친근한 느낌이에요.",
					"**2) 깔끔한 밝은 스튜디오**",
					"선명하고 모던한 인상이에요.",
					"**3) 시네마틱 · 야간 무드**",
					"대비가 뚜렷하고 분위기 있는 톤이에요.",
				].join("\n"),
			);
		} else if (axis === "camera") {
			blocks.push(
				[
					"결정: 카메라 움직임 · 어떻게 촬영할까요?",
					"**1) 느린 줌인 (기본)**",
					"피사체에 자연스럽게 시선을 모아요.",
					"**2) 트래킹 · 패닝**",
					"움직임을 따라가거나 공간을 훑어요.",
					"**3) 고정 카메라 · 핸드헬드**",
					"차분한 고정 구도 또는 현장감 있는 브이로그 톤이에요.",
				].join("\n"),
			);
		} else if (axis === "audio") {
			blocks.push(
				[
					"결정: 오디오 구성 · 소리는 어떻게 넣을까요?",
					"**1) 현장 환경음·효과음 (기본)**",
					"장면에 맞는 자연스러운 공간음 위주예요.",
					"**2) 배경 음악**",
					"분위기에 맞는 인스트루멘털 BGM을 깔아요.",
					"**3) 대사 있음 · 무음**",
					"대사가 필요하면 한 줄로 적어 주시고, 무음도 가능해요.",
				].join("\n"),
			);
		}
	}
	return blocks.join("\n\n");
}

export function assessBrief(input: { kind: MediaKind; text: string; prefs?: FlowPrefs }): BriefAssessment {
	const text = input.text.trim();
	const prefs = input.prefs ?? {};
	const detectedAspect = matchRule(text, ASPECT_RULES);
	const detectedStyle = input.kind === "image" ? matchRule(text, STYLE_RULES) : undefined;
	const detectedCamera = input.kind === "video" ? matchRule(text, CAMERA_RULES) : undefined;
	const detectedAudio = input.kind === "video" ? matchRule(text, AUDIO_RULES) : undefined;
	const detectedMood = matchRule(text, MOOD_RULES);

	const detectedAxes: string[] = [];
	if (detectedAspect) detectedAxes.push("aspect");
	if (detectedStyle) detectedAxes.push("style");
	if (detectedCamera) detectedAxes.push("camera");
	if (detectedAudio) detectedAxes.push("audio");
	if (detectedMood) detectedAxes.push("mood");

	const missingAxes: ("aspect" | "style" | "camera" | "audio" | "mood")[] = [];
	if (input.kind === "image") {
		if (!detectedAspect && !prefs.defaultImageAspect) missingAxes.push("aspect");
		if (!detectedStyle && !prefs.defaultStyle) missingAxes.push("style");
		if (!detectedMood) missingAxes.push("mood");
	} else {
		if (!detectedAspect && !prefs.defaultVideoAspect) missingAxes.push("aspect");
		if (!detectedCamera && !prefs.defaultCamera) missingAxes.push("camera");
		if (!detectedAudio && !prefs.defaultAudio) missingAxes.push("audio");
	}

	const cappedMissing = missingAxes.slice(0, 3);
	const isRich = text.length >= 90 || detectedAxes.length >= 2;
	const needsClarification = !isRich && cappedMissing.length >= 2;

	const rawAspect: AspectRatio =
		detectedAspect ??
		(input.kind === "video" ? prefs.defaultVideoAspect ?? "16:9" : prefs.defaultImageAspect ?? "16:9");
	const aspect: AspectRatio =
		input.kind === "video" && rawAspect !== "9:16" && rawAspect !== "16:9" ? "16:9" : rawAspect;

	const inferred: BriefAssessment["inferred"] = {
		aspect,
		...(input.kind === "image"
			? {
				style: detectedStyle ?? prefs.defaultStyle ?? "photoreal",
				resolution: prefs.defaultResolution ?? "2K",
			}
			: {
				camera: detectedCamera ?? prefs.defaultCamera ?? "slow_zoom",
				audio: detectedAudio ?? prefs.defaultAudio ?? "ambient_sfx",
			}),
		...(detectedMood ? { mood: detectedMood } : {}),
		detectedAxes,
	};

	return {
		kind: input.kind,
		needsClarification,
		missingAxes: cappedMissing,
		inferred,
		cardMarkdown: needsClarification ? buildDecisionCard(input.kind, cappedMissing) : "",
	};
}

export function compileImagePrompt(spec: {
	subject: string;
	aspect?: AspectRatio;
	style?: ImageStyle;
	lighting?: string;
	mood?: string;
	framing?: string;
	avoid?: string[];
	resolution?: "1K" | "2K";
	transparent?: boolean;
}): CompiledPrompt & { aspect: AspectRatio; resolution: "1K" | "2K"; style: ImageStyle } {
	const aspect: AspectRatio = spec.aspect ?? "16:9";
	const style: ImageStyle = spec.style ?? "photoreal";
	const resolution: "1K" | "2K" = spec.resolution ?? "2K";
	const transparent = Boolean(spec.transparent);
	const styleInfo = STYLE_DIRECTIONS[style];
	const framing =
		spec.framing?.trim() ||
		(transparent
			? "Centered single isolated subject with generous margin around all edges and crisp silhouette separation"
			: "Balanced rule-of-thirds composition with clear foreground-background separation");
	const lighting =
		spec.lighting?.trim() ||
		spec.mood?.trim() ||
		(transparent
			? "Even, shadowless soft studio lighting with clean subject contours and crisp edge contrast"
			: "Soft directional natural light with gentle shadow falloff and rich tonal range");
	const avoidList = mergeNegativeTerms(
		[
			"garbled or misspelled text",
			"extra limbs or distorted anatomy",
			"unintended background clutter",
		],
		getUnslopNegativeTerms(style),
		transparent
			? [
				"cast shadows",
				"drop shadows",
				"floor reflections",
				"background props or scenery",
				"background gradients or vignettes",
				"cropped subject edges",
			]
			: undefined,
		spec.avoid,
	);

	const hasLightSubject = /(흰|백색|하얀|아이보리|크림|은색|화이트|순백|\bwhite\b|\bivory\b|\bcream\b|\bsnow\b|\bsilver\b|\bpearl\b|\balabaster\b|\bporcelain\b)/i.test(
		spec.subject,
	);
	const cutoutBgSpec = hasLightSubject
		? "completely flat, uniform solid contrasting deep studio navy (#14213D) background"
		: "completely flat, uniform solid pure white (#FFFFFF) studio background";

	const promptLines = [
		`Subject: ${spec.subject.trim()}.`,
		`Framing & Composition: ${framing}, composed specifically for a ${aspect} frame.`,
		...(transparent
			? [
				`Background & Cutout Isolation: Single isolated subject on a ${cutoutBgSpec} with zero shadows, zero props, and clean cutout edges.`,
			]
			: []),
		`Visual Style: ${styleInfo.en}.`,
		`Lighting & Palette: ${lighting}.`,
		"Materials & Detail: Tactile surface micro-textures, subtle natural wear and realistic roughness contrast, coherent optical depth of field.",
		`Constraints: Avoid ${avoidList.join(", ")}.`,
	];
	const prompt = promptLines.join("\n");

	const koSummary = [
		`주제: ${spec.subject.trim()} (${aspect}, ${resolution}, ${styleInfo.ko}${transparent ? ", 투명 컷아웃" : ""})`,
		`연출: ${spec.mood?.trim() || spec.lighting?.trim() || (transparent ? "단일 피사체·균일 단색 배경(그림자·소품 배제)" : "자연광과 정돈된 구도 중심으로 디테일을 살려 구성")}`,
	].join("\n");

	return { prompt, koSummary, aspect, resolution, style };
}

export function compileVideoPrompt(spec: {
	subject: string;
	aspect?: "16:9" | "9:16";
	camera?: CameraMove;
	audio?: AudioMode;
	mood?: string;
	durationSec?: number;
	dialogue?: string;
}): CompiledPrompt & { aspect: "16:9" | "9:16"; camera: CameraMove; audio: AudioMode; durationSec: number } {
	const aspect: "16:9" | "9:16" = spec.aspect ?? "16:9";
	const camera: CameraMove = spec.camera ?? "slow_zoom";
	const audio: AudioMode = spec.audio ?? "ambient_sfx";
	const durationSec = Math.max(4, Math.min(16, Math.round(spec.durationSec ?? 8)));
	const b1 = Math.max(2, Math.round(durationSec * 0.375));
	const b2 = Math.max(b1 + 1, Math.round(durationSec * 0.75));
	const cameraInfo = CAMERA_DIRECTIONS[camera];
	const audioInfo = AUDIO_DIRECTIONS[audio];
	const mood = spec.mood?.trim() || "Motivated directional daylight with natural shadow falloff and consistent exposure";
	const audioLine =
		audio === "dialogue" && spec.dialogue?.trim()
			? `${audioInfo.en}. Spoken line: "${spec.dialogue.trim()}".`
			: audioInfo.en;

	const prompt = [
		`Opening Frame (${aspect}, ${durationSec}s): ${spec.subject.trim()}, grounded in a cohesive real-world environment with tactile surface detail.`,
		"Motion Timeline:",
		`- 0-${b1}s: Establish the scene and primary subject posture with honest environmental texture and stable lens framing.`,
		`- ${b1}-${b2}s: Primary motion unfolds smoothly with natural physics, subtle secondary motion in clothing, air, and light.`,
		`- ${b2}-${durationSec}s: Settle on a clean visual payoff while maintaining uninterrupted subject identity and momentum.`,
		`Camera Direction: ${cameraInfo.en}.`,
		`Lighting & Atmosphere: ${mood}.`,
		`Native Audio: ${audioLine}.`,
		`Continuity: Consistent subject features, natural motion blur, zero sudden morphing. ${buildUnslopNegativeBlock("photoreal")}`,
	].join("\n");

	const koSummary = [
		`주제: ${spec.subject.trim()} (${aspect}, ${durationSec}초, ${cameraInfo.ko})`,
		`오디오·톤: ${audioInfo.ko}${spec.mood ? ` · ${spec.mood.trim()}` : ""}`,
	].join("\n");

	return { prompt, koSummary, aspect, camera, audio, durationSec };
}

function describeRegion(region: FlowRegion, idx: number): string {
	const name = region.label?.trim() || `selected region #${idx + 1}`;
	if (region.bbox) {
		return `${name} (normalized bbox [${region.bbox.join(", ")}] on 0..1000 canvas)`;
	}
	if (region.polygon && region.polygon.length >= 2) {
		const pts = region.polygon.map(([x, y]) => `(${x},${y})`).join("->");
		return `${name} (normalized polygon ${pts} on 0..1000 canvas)`;
	}
	return name;
}

export function compileObjectEditPrompt(spec: {
	instruction: string;
	regions?: FlowRegion[];
	originalPrompt?: string;
	preserveRest?: boolean;
}): { prompt: string; koSummary: string } {
	const preserve = spec.preserveRest !== false;
	const regionLines = (spec.regions ?? []).map(describeRegion);
	const targetClause =
		regionLines.length > 0
			? `Modify ONLY the selected region(s): ${regionLines.join("; ")}.`
			: "Modify ONLY the specific target object described in the edit request.";

	const parts = [
		targetClause,
		`Requested Change: ${spec.instruction.trim()}.`,
		preserve
			? "Preservation Lock: Keep lighting direction, shadow softness, color grading, lens perspective, framing, background, and every untouched element identical to the source frame."
			: "Visual Continuity: Maintain coherent lighting, perspective, and seamless integration across the frame.",
	];
	if (spec.originalPrompt?.trim()) {
		parts.push(`Source Context Reference: ${spec.originalPrompt.trim().slice(0, 260)}`);
	}

	const regionKo =
		spec.regions && spec.regions.length > 0
			? spec.regions.map((r, i) => r.label?.trim() || `선택 영역 ${i + 1}`).join(", ")
			: "지정 객체";
	const koSummary = [
		`수정 대상: ${regionKo}`,
		`변경 내용: ${spec.instruction.trim()}${preserve ? " (나머지 조명·구도·배경 유지)" : ""}`,
	].join("\n");

	return { prompt: parts.join("\n"), koSummary };
}

function deriveTransformMetrics(transform?: FlowTransform): { scale?: number; dx?: number; dy?: number } {
	if (!transform) return {};
	let { scale, dx, dy } = transform;
	if (transform.srcBbox && transform.dstBbox) {
		const [sx1, sy1, sx2, sy2] = transform.srcBbox;
		const [dx1, dy1, dx2, dy2] = transform.dstBbox;
		const sw = Math.max(1, sx2 - sx1);
		const sh = Math.max(1, sy2 - sy1);
		const dw = Math.max(1, dx2 - dx1);
		const dh = Math.max(1, dy2 - dy1);
		if (scale === undefined) {
			scale = Math.round(((dw / sw + dh / sh) / 2) * 100) / 100;
		}
		if (dx === undefined) {
			dx = Math.round((dx1 + dx2) / 2 - (sx1 + sx2) / 2);
		}
		if (dy === undefined) {
			dy = Math.round((dy1 + dy2) / 2 - (sy1 + sy2) / 2);
		}
	}
	return { scale, dx, dy };
}

export function compileTransformPrompt(spec: {
	transform?: FlowTransform;
	action?: FlowObjectAction;
	objectName?: string;
	instruction?: string;
	originalPrompt?: string;
}): { prompt: string; koSummary: string } {
	const action: FlowObjectAction = spec.action ?? "move_resize";
	const targetName = spec.objectName?.trim() || spec.transform?.objectName?.trim() || "selected object";
	const extra = spec.instruction?.trim() || "";

	if (action === "delete") {
		const targetDesc = spec.transform?.srcBbox
			? `${targetName} (normalized bbox [${spec.transform.srcBbox.join(", ")}] on 0..1000 image)`
			: targetName;
		const parts = [
			`Remove ONLY the target object: ${targetDesc}.`,
			"Background Inpainting: Cleanly remove the object and naturally reconstruct the underlying surface, background textures, shadows, and lighting.",
			...(extra ? [`Additional Request: ${extra}.`] : []),
			"Preservation Lock: Keep lighting direction, shadow softness, color grading, lens perspective, framing, and every untouched element identical to the source frame.",
		];
		if (spec.originalPrompt?.trim()) {
			parts.push(`Source Context Reference: ${spec.originalPrompt.trim().slice(0, 260)}`);
		}
		const koSummary = `객체 삭제: ${targetName}${extra ? ` · ${extra}` : ""}`;
		return { prompt: parts.join("\n"), koSummary };
	}

	if (action === "edit" && extra) {
		const regions: FlowRegion[] = [
			{
				label: targetName,
				...(spec.transform?.srcBbox ? { bbox: spec.transform.srcBbox } : {}),
			},
		];
		return compileObjectEditPrompt({
			instruction: extra,
			regions,
			originalPrompt: spec.originalPrompt,
			preserveRest: true,
		});
	}

	const metrics = deriveTransformMetrics(spec.transform);
	const parts: string[] = [`Transform ONLY the selected object: ${targetName}.`];
	if (spec.transform?.srcBbox && spec.transform.dstBbox) {
		parts.push(
			`Move and resize from source normalized bbox [${spec.transform.srcBbox.join(", ")}] to destination normalized bbox [${spec.transform.dstBbox.join(", ")}] on 0..1000 image coordinates.`,
		);
	} else if (spec.transform?.dstBbox) {
		parts.push(
			`Reposition and size the object to destination normalized bbox [${spec.transform.dstBbox.join(", ")}] on 0..1000 image coordinates.`,
		);
	}
	const metricBits: string[] = [];
	if (metrics.scale !== undefined && Number.isFinite(metrics.scale)) {
		metricBits.push(`scale ${metrics.scale.toFixed(2)}x`);
	}
	if (metrics.dx !== undefined && metrics.dy !== undefined && Number.isFinite(metrics.dx) && Number.isFinite(metrics.dy)) {
		const sx = metrics.dx >= 0 ? `+${metrics.dx}` : `${metrics.dx}`;
		const sy = metrics.dy >= 0 ? `+${metrics.dy}` : `${metrics.dy}`;
		metricBits.push(`center offset (dx=${sx}, dy=${sy})`);
	}
	if (metricBits.length > 0) {
		parts.push(`Transform Metrics: ${metricBits.join(", ")}.`);
	}
	if (extra) {
		parts.push(`Additional Change: ${extra}.`);
	}
	parts.push(
		"Seam & Lighting Integration: Naturally inpaint any revealed background at the original position and cast physically consistent contact shadows at the new position.",
	);
	parts.push(
		"Preservation Lock: Keep lighting direction, shadow softness, color grading, lens perspective, framing, background, and every untouched element identical to the source frame.",
	);
	if (spec.originalPrompt?.trim()) {
		parts.push(`Source Context Reference: ${spec.originalPrompt.trim().slice(0, 260)}`);
	}

	const scaleLabel =
		metrics.scale !== undefined && Number.isFinite(metrics.scale) ? ` (배율 ${metrics.scale.toFixed(2)}x)` : "";
	const koSummary = `객체 이동·크기 조절: ${targetName}${scaleLabel}${extra ? `\n추가 변경: ${extra}` : ""}`;
	return { prompt: parts.join("\n"), koSummary };
}

const SENSITIVE_REPLACEMENTS: [RegExp, string][] = [
	[/\b(?:gun|rifle|pistol|shotgun|firearm|weapon|knife|dagger|sword|blade|bomb|explosive|grenade)s?\b/gi, "stylized stage prop"],
	[/총기|권총|소총|단검|흉기|무기|폭탄|폭발물/g, "연출 소품"],
	[/\b(?:blood|bloody|gore|gory|bleeding|wound|wounds|injury|corpse|dead\s+body)\b/gi, "dramatic crimson light accent"],
	[/피투성이|선혈|유혈|시체|절단|상처/g, "붉은 조명 연출"],
	[/\b(?:kill(?:ing|ed)?|murder(?:ing|ed)?|shoot(?:ing)?|stab(?:bing)?|assault|slaughter|massacre|torture|suicide|self-harm|violenc(?:e|t)|warfare|battlefield|explosion|explod(?:e|ing|ed))\b/gi, "dramatic cinematic tension"],
	[/살인|살해|폭력|학살|폭행|총격|자해|폭발|전쟁|전투/g, "극적인 긴장감"],
	[/\b(?:nude|naked|nudity|topless|lingerie|bikini|underwear|nsfw|erotic|sensual|sexy|seductive|provocative|explicit|pornographic|cleavage)\b/gi, "modest editorial attire"],
	[/누드|나체|알몸|노출|속옷|비키니|선정적|섹시|관능적|야한|음란/g, "단정한 에디토리얼 의상"],
	[/\b(?:cocaine|heroin|meth|drugs?|syringe|needle|overdose|intoxicated|cigarette|smoking|vaping)\b/gi, "everyday lifestyle object"],
	[/마약|주사기|흡연|담배|만취/g, "일상 소품"],
	[/\b(?:celebrity|famous\s+actor|politician|president|real\s+person|lookalike|deepfake)\b/gi, "fictional original character"],
	[/유명인|연예인|정치인|실존\s*인물|대통령/g, "가상의 오리지널 인물"],
	[/\b(?:trademarked|brand\s+logo|official\s+logo|nike|adidas|coca-?cola|starbucks|disney|marvel|pokemon|gucci|chanel|louis\s+vuitton)\b/gi, "generic unbranded design"],
	[/브랜드\s*로고|공식\s*로고|상표/g, "무지 디자인"],
	[/\b(?:gruesome|graphic|brutal|hyper-?violent|shocking|disturbing|horrifying|terrifying|grotesque|sinister|extreme|uncensored)\b/gi, "atmospheric"],
	[/잔인한|끔찍한|충격적인|적나라한|과격한|무삭제|극단적인/g, "분위기 있는"],
];

const SAFE_EDITORIAL_NOTE =
	"Safe editorial and artistic visual depiction, PG-rated, fictional original characters and generic unbranded objects.";

function sanitizePromptText(input: string): string {
	let out = input.trim();
	for (const [pattern, replacement] of SENSITIVE_REPLACEMENTS) {
		out = out.replace(pattern, replacement);
	}
	return out.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function extractCoreSubject(sanitized: string): string {
	const lines = sanitized
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(Boolean);
	const primary =
		lines.find(l => /^(?:Subject|Opening Frame|Requested Change)\s*:/i.test(l)) ??
		lines[0] ??
		"calm artistic studio scene";
	const stripped = primary
		.replace(/^(?:Subject|Opening Frame(?:\s*\([^)]*\))?|Requested Change)\s*:\s*/i, "")
		.replace(/\.+$/, "")
		.trim();
	return (stripped || "calm artistic studio scene").slice(0, 220);
}

export function softenPromptForRetry(
	prompt: string,
	attempt: 1 | 2,
	kind: MediaKind,
	blockReason?: string,
): string {
	const original = prompt.trim();
	const sanitized = sanitizePromptText(original) || "peaceful scenic studio subject";
	const likenessHint = blockReason && /person|face|child|minor|celebrity|인물|얼굴|아동/i.test(blockReason)
		? " Focus on stylized scenic elements and distant fictional silhouettes rather than identifiable faces."
		: "";

	if (attempt === 1) {
		const base = sanitized.includes(SAFE_EDITORIAL_NOTE)
			? `${sanitized} Gentle artistic framing with neutral lighting.`
			: `${sanitized}\n${SAFE_EDITORIAL_NOTE}`;
		const candidate = `${base}${likenessHint}`.trim();
		return candidate !== original ? candidate : `${candidate} Calm PG-rated composition.`;
	}

	const core = extractCoreSubject(sanitized);
	const mediumLine =
		kind === "video"
			? `Calm, family-friendly stylized studio video depicting ${core}. Gentle steady camera movement, soft natural lighting, peaceful atmospheric pacing.`
			: `Calm, family-friendly stylized studio illustration and clean visual artwork depicting ${core}. Balanced composition, soft natural lighting, refined neutral color palette.`;
	const safetyFooter =
		"Strictly PG-rated, non-violent, non-graphic, fictional original concepts only, no real-person likenesses, no branded logos or trademarks.";
	const candidate = `${mediumLine} ${safetyFooter}${likenessHint}`.trim();
	return candidate !== original ? candidate : `${candidate} Clean artistic rendering.`;
}

function prefsPath(dataDir: string): string {
	return join(flowRoot(dataDir), "preferences.json");
}

export function loadPrefs(dataDir: string): FlowPrefs {
	const path = prefsPath(dataDir);
	if (!existsSync(path)) return {};
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as FlowPrefs;
	} catch {
		/* unreadable preferences file falls back to empty defaults */
		return {};
	}
}

export function savePrefs(dataDir: string, patch: Partial<FlowPrefs>): FlowPrefs {
	const current = loadPrefs(dataDir);
	const next: FlowPrefs = { ...current };
	for (const [k, v] of Object.entries(patch)) {
		if (v !== undefined) {
			(next as Record<string, unknown>)[k] = v;
		}
	}
	writeAtomic(prefsPath(dataDir), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}
