import type {
	CameraAngle,
	CameraLens,
	CinemaCameraMove,
	ColorGradePreset,
	CommercialFormat,
	CommercialTransition,
	PacingStyle,
	ShotSize,
} from "./cinema-spec.ts";
import { analyzeClipFrames, type SampledFrameMetrics } from "./frame-analyzer.ts";
import type { SubtitleStylePreset } from "./subtitle-engine.ts";
import { getUnslopNegativeTerms, mergeNegativeTerms } from "./unslop.ts";

export type VideoStylePreset =
	| "luxury_cf"
	| "k_drama_cinema"
	| "anime_feature"
	| "pixar_3d"
	| "webtoon_motion"
	| "clay_stopmotion"
	| "cyber_neon"
	| "vintage_analog"
	| "editorial_docu"
	| "viral_shorts_pop";

export type StyleShotSlot = {
	shotSize: ShotSize;
	lens: CameraLens;
	angle: CameraAngle;
	camera: CinemaCameraMove;
	transition: CommercialTransition;
};

export type VideoStyleBlueprint = {
	id: VideoStylePreset;
	nameKo: string;
	category: string;
	monetizationFit: string;
	mediumLockEn: string;
	lightingDnaEn: string;
	textureMotionDnaEn: string;
	forbidMediumDrift: string[];
	defaultFormat: CommercialFormat;
	defaultColorGrade: ColorGradePreset;
	defaultSubtitleStyle: SubtitleStylePreset;
	defaultPacing: PacingStyle;
	defaultCinemaBars: boolean;
	targetFps: 15 | 24 | 30;
	shotChoreography: StyleShotSlot[];
};

export type ClipColorMatchAdjustment = {
	clipIndex: number;
	meanLuma: number;
	avgSaturation: number;
	brightnessOffset: number;
	saturationMultiplier: number;
};

export type CutContinuityFinding = {
	fromClip: number;
	toClip: number;
	lumaJump: number;
	satJump: number;
	tempChanged: boolean;
	severity: "ok" | "warn";
	note: string;
};

export type CutContinuityReport = {
	score: number;
	cuts: CutContinuityFinding[];
	adjustments: ClipColorMatchAdjustment[];
};

export const VIDEO_STYLE_CATALOG: Record<VideoStylePreset, VideoStyleBlueprint> = {
	luxury_cf: {
		id: "luxury_cf",
		nameKo: "럭셔리 브랜드 CF",
		category: "실사 하이엔드 광고",
		monetizationFit: "향수·뷰티·패션·F&B 브랜드 광고 및 스폰서십",
		mediumLockEn: "High-end commercial live-action film shot on ARRI Alexa Mini LF with Cooke anamorphic lenses at T2.8, authentic lens micro-contrast and real surface grain",
		lightingDnaEn: "Motivated studio softbox key light with subtle negative fill, controlled specular highlights on glass and brushed metal, soft shadow roll-off",
		textureMotionDnaEn: "Measured precision slow camera glides, natural skin pores, woven fabric texture, realistic optical depth of field",
		forbidMediumDrift: ["cartoon", "anime", "cel shading", "3D toy render", "amateur webcam look", "flat fluorescent light"],
		defaultFormat: "commercial",
		defaultColorGrade: "cinematic_film",
		defaultSubtitleStyle: "editorial_bar",
		defaultPacing: "balanced",
		defaultCinemaBars: true,
		targetFps: 24,
		shotChoreography: [
			{ shotSize: "ecu", lens: "macro", angle: "eye_level", camera: "dolly_in", transition: "cut" },
			{ shotSize: "ms", lens: "anamorphic", angle: "low_angle", camera: "orbit", transition: "cut" },
			{ shotSize: "cu", lens: "85mm_portrait", angle: "eye_level", camera: "slow_zoom", transition: "match_frame" },
			{ shotSize: "ws", lens: "35mm_doc", angle: "eye_level", camera: "dolly_out", transition: "dissolve" },
		],
	},
	k_drama_cinema: {
		id: "k_drama_cinema",
		nameKo: "K-드라마 시네마틱 실사",
		category: "실사 서사·드라마",
		monetizationFit: "스토리텔링 쇼츠·브랜드 필름·감성 웹드라마",
		mediumLockEn: "Korean theatrical cinema live-action footage shot on 35mm f/2.0 cinema prime lenses with natural filmic depth and fine grain",
		lightingDnaEn: "Motivated natural window and practical tungsten room lighting, true-to-life warm skin texture with subtle pores, soft directional shadow falloff",
		textureMotionDnaEn: "Grounded human micro-acting, natural eye glances, breathing cadence, stabilized cinema gimbal motion",
		forbidMediumDrift: ["anime", "illustration", "3D CGI", "cartoon outlines", "over-saturated HDR", "plastic skin"],
		defaultFormat: "narrative",
		defaultColorGrade: "warm_editorial",
		defaultSubtitleStyle: "cinema_clean",
		defaultPacing: "balanced",
		defaultCinemaBars: true,
		targetFps: 24,
		shotChoreography: [
			{ shotSize: "ws", lens: "35mm_doc", angle: "eye_level", camera: "dolly_in", transition: "cut" },
			{ shotSize: "mcu", lens: "50mm_natural", angle: "over_shoulder", camera: "tracking", transition: "cut" },
			{ shotSize: "cu", lens: "85mm_portrait", angle: "eye_level", camera: "slow_zoom", transition: "cut" },
			{ shotSize: "ms", lens: "50mm_natural", angle: "eye_level", camera: "dolly_out", transition: "dissolve" },
		],
	},
	anime_feature: {
		id: "anime_feature",
		nameKo: "극장판 2D 애니메이션",
		category: "2D 셀 애니메이션",
		monetizationFit: "캐릭터 IP 시리즈·뮤직비디오·스토리 쇼츠",
		mediumLockEn: "Theatrical feature-film 2D cel animation with uniform dark ink linework and matte hand-painted gouache backgrounds",
		lightingDnaEn: "Directional afternoon window or sky key light, crisp two-tone cel shadow planes, subtle painted atmospheric depth",
		textureMotionDnaEn: "Expressive 24fps anime character animation, flowing hair and fabric secondary motion, consistent character head-to-body ratio",
		forbidMediumDrift: ["photorealistic live action", "3D CGI render", "real human photo", "clay texture", "inconsistent line thickness"],
		defaultFormat: "narrative",
		defaultColorGrade: "cinematic_film",
		defaultSubtitleStyle: "cinema_clean",
		defaultPacing: "balanced",
		defaultCinemaBars: false,
		targetFps: 24,
		shotChoreography: [
			{ shotSize: "ews", lens: "24mm_wide", angle: "low_angle", camera: "crane_up", transition: "cut" },
			{ shotSize: "mcu", lens: "50mm_natural", angle: "eye_level", camera: "dolly_in", transition: "cut" },
			{ shotSize: "ecu", lens: "85mm_portrait", angle: "eye_level", camera: "static", transition: "match_frame" },
			{ shotSize: "ws", lens: "35mm_doc", angle: "high_angle", camera: "pan", transition: "dissolve" },
		],
	},
	pixar_3d: {
		id: "pixar_3d",
		nameKo: "3D 캐릭터 애니메이션",
		category: "3D 스튜디오 CGI",
		monetizationFit: "글로벌 키즈·캐릭터 IP·브랜드 마스코트 쇼츠",
		mediumLockEn: "Feature-quality stylized 3D CGI animated film with physically based shading, measured matte-vs-satin roughness variation, and tactile woven fabric and micro-fur detail",
		lightingDnaEn: "Motivated warm bounce light from physical room sources, clean key-to-fill ratio, subtle grounded eye catchlights",
		textureMotionDnaEn: "Appealing squash-and-stretch character acting, natural facial micro-expressions preserving model geometry, consistent 3D proportions across every angle",
		forbidMediumDrift: ["2D flat lineart", "live-action human photo", "low-poly game graphics", "uncanny realistic human face", "sketch"],
		defaultFormat: "narrative",
		defaultColorGrade: "clean_commercial",
		defaultSubtitleStyle: "shorts_kinetic",
		defaultPacing: "snappy",
		defaultCinemaBars: false,
		targetFps: 24,
		shotChoreography: [
			{ shotSize: "mcu", lens: "50mm_natural", angle: "eye_level", camera: "dolly_in", transition: "cut" },
			{ shotSize: "ws", lens: "24mm_wide", angle: "low_angle", camera: "tracking", transition: "cut" },
			{ shotSize: "insert", lens: "macro", angle: "top_down", camera: "slow_zoom", transition: "match_frame" },
			{ shotSize: "cu", lens: "85mm_portrait", angle: "eye_level", camera: "orbit", transition: "dissolve" },
		],
	},
	webtoon_motion: {
		id: "webtoon_motion",
		nameKo: "감성 인스타툰·웹툰 모션",
		category: "2D 일러스트 캐릭터 IP",
		monetizationFit: "일상 캐릭터 IP 쇼츠·릴스·굿즈/이모티콘 브랜딩",
		mediumLockEn: "Cozy Korean Instatoon 2D illustration animation with uniform soft dark-brown hand-drawn outlines, rounded deformed proportions, and flat matte pastel gouache fills on fine paper grain",
		lightingDnaEn: "Soft even warm daylight, flat matte pastel wash with subtle paper texture, uncluttered creamy backdrop separation",
		textureMotionDnaEn: "Charming buoyant 2D character motion, gentle cheek blush and natural on-model gestures without shifting line weight or character scale",
		forbidMediumDrift: ["photorealistic photo", "3D CGI render", "realistic animal fur", "harsh noir shadows", "complex painterly realism"],
		defaultFormat: "shorts_hook",
		defaultColorGrade: "pastel_soft",
		defaultSubtitleStyle: "variety_pop",
		defaultPacing: "snappy",
		defaultCinemaBars: false,
		targetFps: 24,
		shotChoreography: [
			{ shotSize: "mcu", lens: "50mm_natural", angle: "eye_level", camera: "slow_zoom", transition: "cut" },
			{ shotSize: "insert", lens: "macro", angle: "top_down", camera: "static", transition: "cut" },
			{ shotSize: "cu", lens: "85mm_portrait", angle: "eye_level", camera: "dolly_in", transition: "match_frame" },
			{ shotSize: "ms", lens: "50mm_natural", angle: "eye_level", camera: "dolly_out", transition: "dissolve" },
		],
	},
	clay_stopmotion: {
		id: "clay_stopmotion",
		nameKo: "클레이·미니어처 스톱모션",
		category: "촉각 수공예 스톱모션",
		monetizationFit: "바이럴 ASMR·힐링·크래프트·브랜드 캠페인 쇼츠",
		mediumLockEn: "Handcrafted miniature stop-motion animation made of matte polymer clay with subtle fingerprint texture, felt wool, and miniature wooden props shot on 50mm macro optics at f/4",
		lightingDnaEn: "Cozy tabletop diorama practical tungsten desk lamp lighting, soft warm directional shadows, shallow miniature depth of field",
		textureMotionDnaEn: "Tactile 15fps stop-motion cadence with honest matte clay surface grain, grounded prop weight, coherent miniature scale across all cuts",
		forbidMediumDrift: ["smooth 60fps CGI", "2D flat anime", "live-action human actor", "glossy plastic AI sheen"],
		defaultFormat: "shorts_hook",
		defaultColorGrade: "warm_editorial",
		defaultSubtitleStyle: "minimal_vlog",
		defaultPacing: "snappy",
		defaultCinemaBars: false,
		targetFps: 15,
		shotChoreography: [
			{ shotSize: "insert", lens: "macro", angle: "high_angle", camera: "slow_zoom", transition: "cut" },
			{ shotSize: "ms", lens: "50mm_natural", angle: "eye_level", camera: "pan", transition: "cut" },
			{ shotSize: "cu", lens: "macro", angle: "eye_level", camera: "dolly_in", transition: "cut" },
			{ shotSize: "ws", lens: "35mm_doc", angle: "high_angle", camera: "dolly_out", transition: "dip_black" },
		],
	},
	cyber_neon: {
		id: "cyber_neon",
		nameKo: "사이버 네온·테크 뮤비",
		category: "하이콘트라스트 비주얼",
		monetizationFit: "테크 리뷰·게임·AI/IT 채널·뮤직비디오 쇼츠",
		mediumLockEn: "Grounded nocturnal neo-noir live-action cinematography shot on 40mm anamorphic lenses at T2.0 with rain-damp asphalt reflections and practical shopfront signage",
		lightingDnaEn: "Motivated practical street signage and sodium/tungsten storefront bounce balanced with natural skin key fill, deep clean shadows, damp night air perspective",
		textureMotionDnaEn: "Controlled rhythmic orbit and tracking camera movement, wet pavement and raindrop texture, crisp motion blur motivated for sharp cuts",
		forbidMediumDrift: ["flat pastel daylight", "cute cartoon", "clay", "washed-out grey shadows"],
		defaultFormat: "brand_film",
		defaultColorGrade: "moody_noir",
		defaultSubtitleStyle: "shorts_kinetic",
		defaultPacing: "snappy",
		defaultCinemaBars: true,
		targetFps: 24,
		shotChoreography: [
			{ shotSize: "ws", lens: "anamorphic", angle: "low_angle", camera: "dolly_in", transition: "cut" },
			{ shotSize: "mcu", lens: "35mm_doc", angle: "dutch", camera: "orbit", transition: "whip_blur" },
			{ shotSize: "ecu", lens: "macro", angle: "eye_level", camera: "tracking", transition: "cut" },
			{ shotSize: "ms", lens: "anamorphic", angle: "low_angle", camera: "crane_up", transition: "match_frame" },
		],
	},
	vintage_analog: {
		id: "vintage_analog",
		nameKo: "16mm 필름·레트로 아날로그",
		category: "아날로그 필름 감성",
		monetizationFit: "감성 브이로그·카페/여행·인디 뮤직·라이프스타일",
		mediumLockEn: "Authentic 16mm Kodak Portra analog film cinematography shot on vintage 35mm f/2.0 prime with organic silver-halide grain, mild highlight halation, and natural optical softness",
		lightingDnaEn: "Late-afternoon golden-hour directional sunlight, dappled tree shade, gentle natural highlight roll-off without clipped digital whites",
		textureMotionDnaEn: "Intimate unhurried handheld film cadence, honest documentary gestures, tactile paper/wood/linen detail, calm pacing",
		forbidMediumDrift: ["sterile digital sharpness", "3D CGI", "neon cyberpunk", "glossy corporate stock look"],
		defaultFormat: "narrative",
		defaultColorGrade: "warm_editorial",
		defaultSubtitleStyle: "minimal_vlog",
		defaultPacing: "contemplative",
		defaultCinemaBars: false,
		targetFps: 24,
		shotChoreography: [
			{ shotSize: "ws", lens: "35mm_doc", angle: "eye_level", camera: "handheld", transition: "cut" },
			{ shotSize: "insert", lens: "50mm_natural", angle: "high_angle", camera: "static", transition: "cut" },
			{ shotSize: "cu", lens: "85mm_portrait", angle: "eye_level", camera: "slow_zoom", transition: "dissolve" },
			{ shotSize: "ms", lens: "35mm_doc", angle: "eye_level", camera: "pan", transition: "match_frame" },
		],
	},
	editorial_docu: {
		id: "editorial_docu",
		nameKo: "매거진 에디토리얼·다큐",
		category: "프리미엄 정보·인터뷰",
		monetizationFit: "지식·비즈니스·제품 리뷰·인물 다큐멘터리",
		mediumLockEn: "Magazine editorial documentary cinematography shot on 35mm and 50mm f/2.2 cinema primes with clean architectural framing and honest skin and material grain",
		lightingDnaEn: "Soft directional natural window key light with gentle negative fill, calibrated neutral whites, balanced tonal contrast",
		textureMotionDnaEn: "Composed tripod and subtle slider movements, authentic unhurried subject gestures, clean negative space for lower-third typography",
		forbidMediumDrift: ["cartoon", "anime", "over-dramatic neon", "shaky amateur phone footage"],
		defaultFormat: "product_showcase",
		defaultColorGrade: "clean_commercial",
		defaultSubtitleStyle: "news_lower_third",
		defaultPacing: "balanced",
		defaultCinemaBars: false,
		targetFps: 24,
		shotChoreography: [
			{ shotSize: "ms", lens: "35mm_doc", angle: "eye_level", camera: "dolly_in", transition: "cut" },
			{ shotSize: "insert", lens: "macro", angle: "top_down", camera: "pan", transition: "cut" },
			{ shotSize: "mcu", lens: "50mm_natural", angle: "eye_level", camera: "static", transition: "match_frame" },
			{ shotSize: "ws", lens: "24mm_wide", angle: "eye_level", camera: "dolly_out", transition: "dip_black" },
		],
	},
	viral_shorts_pop: {
		id: "viral_shorts_pop",
		nameKo: "바이럴 쇼츠·릴스 상업 팝",
		category: "고리텐션 숏폼 수익화",
		monetizationFit: "유튜브 쇼츠·인스타 릴스·틱톡 수익화·커머스 전환",
		mediumLockEn: "High-retention vertical commercial production shot on 35mm f/2.0 cinema prime with crisp foreground-background separation, real daylight surface texture, and clean color fidelity",
		lightingDnaEn: "Calibrated bright daylight and softbox key light, true-to-life skin texture and crisp contrast without oversaturated HDR sheen",
		textureMotionDnaEn: "Immediate 0-1.5s visual hook motion, energetic rhythmic clean cuts every 3-4 seconds, motivated camera momentum",
		forbidMediumDrift: ["murky dark underexposed frame", "slow static wide shot", "blurry low-res texture", "generic stock look"],
		defaultFormat: "shorts_hook",
		defaultColorGrade: "vibrant_pop",
		defaultSubtitleStyle: "shorts_kinetic",
		defaultPacing: "snappy",
		defaultCinemaBars: false,
		targetFps: 30,
		shotChoreography: [
			{ shotSize: "mcu", lens: "35mm_doc", angle: "low_angle", camera: "dolly_in", transition: "cut" },
			{ shotSize: "insert", lens: "macro", angle: "top_down", camera: "whip_pan", transition: "whip_blur" },
			{ shotSize: "cu", lens: "85mm_portrait", angle: "eye_level", camera: "orbit", transition: "cut" },
			{ shotSize: "ms", lens: "50mm_natural", angle: "eye_level", camera: "dolly_out", transition: "cut" },
		],
	},
};

export function isVideoStylePreset(raw: string | undefined): raw is VideoStylePreset {
	return Boolean(raw && raw in VIDEO_STYLE_CATALOG);
}

export function getVideoStyleBlueprint(id: VideoStylePreset): VideoStyleBlueprint {
	return VIDEO_STYLE_CATALOG[id];
}

export function listVideoStyleBlueprints(): VideoStyleBlueprint[] {
	return Object.values(VIDEO_STYLE_CATALOG);
}

export function buildStyleConsistencyLock(
	styleId: VideoStylePreset,
	worldStyleGuide?: string,
): { lockBlock: string; negativeBans: string[]; blueprint: VideoStyleBlueprint } {
	const bp = VIDEO_STYLE_CATALOG[styleId];
	const lines = [
		`Master Production Style Lock (${bp.nameKo} / ${bp.id} — NEVER shift visual medium across cuts):`,
		`- Visual Medium: ${bp.mediumLockEn}.`,
		`- Lighting DNA: ${bp.lightingDnaEn}.`,
		`- Texture & Motion Grammar: ${bp.textureMotionDnaEn}.`,
	];
	if (worldStyleGuide?.trim()) {
		lines.push(`- World Bible Art Direction: ${worldStyleGuide.trim()}.`);
	}
	return {
		lockBlock: lines.join("\n"),
		negativeBans: mergeNegativeTerms(bp.forbidMediumDrift, getUnslopNegativeTerms(styleId)),
		blueprint: bp,
	};
}

function clamp(v: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, v));
}

export function analyzeCrossCutContinuity(clipPaths: string[]): CutContinuityReport {
	if (clipPaths.length === 0) {
		return { score: 100, cuts: [], adjustments: [] };
	}
	const sampled: SampledFrameMetrics[][] = clipPaths.map(p => analyzeClipFrames(p, { sampleFps: 2 }));
	const clipSummaries = sampled.map(frames => {
		if (frames.length === 0) {
			return { meanLuma: 120, avgSat: 0.25, first: null as SampledFrameMetrics | null, last: null as SampledFrameMetrics | null };
		}
		const meanLuma = Math.round(frames.reduce((s, f) => s + f.meanLuma, 0) / frames.length);
		const avgSat = Number((frames.reduce((s, f) => s + f.avgSaturation, 0) / frames.length).toFixed(3));
		return {
			meanLuma,
			avgSat,
			first: frames[0]!,
			last: frames[frames.length - 1]!,
		};
	});

	const anchorLuma = clipSummaries[0]!.meanLuma;
	const anchorSat = Math.max(0.08, clipSummaries[0]!.avgSat);
	const adjustments: ClipColorMatchAdjustment[] = clipSummaries.map((c, idx) => {
		if (idx === 0) {
			return { clipIndex: 0, meanLuma: c.meanLuma, avgSaturation: c.avgSat, brightnessOffset: 0, saturationMultiplier: 1 };
		}
		const lumaDelta = anchorLuma - c.meanLuma;
		const brightnessOffset = Math.abs(lumaDelta) >= 12 ? Number(clamp((lumaDelta / 255) * 0.55, -0.14, 0.14).toFixed(3)) : 0;
		const satRatio = anchorSat / Math.max(0.08, c.avgSat);
		const saturationMultiplier = Math.abs(1 - satRatio) >= 0.15 ? Number(clamp(0.5 + 0.5 * satRatio, 0.84, 1.18).toFixed(3)) : 1;
		return {
			clipIndex: idx,
			meanLuma: c.meanLuma,
			avgSaturation: c.avgSat,
			brightnessOffset,
			saturationMultiplier,
		};
	});

	const cuts: CutContinuityFinding[] = [];
	let score = 100;
	for (let i = 0; i < clipSummaries.length - 1; i++) {
		const exitFrame = clipSummaries[i]!.last;
		const entryFrame = clipSummaries[i + 1]!.first;
		if (!exitFrame || !entryFrame) continue;
		const lumaJump = Math.abs(exitFrame.meanLuma - entryFrame.meanLuma);
		const satJump = Number(Math.abs(exitFrame.avgSaturation - entryFrame.avgSaturation).toFixed(3));
		const tempChanged = exitFrame.colorTemp !== entryFrame.colorTemp && exitFrame.colorTemp !== "neutral" && entryFrame.colorTemp !== "neutral";
		const warn = lumaJump >= 42 || satJump >= 0.22 || tempChanged;
		if (lumaJump >= 42) score -= 12;
		if (satJump >= 0.22) score -= 8;
		if (tempChanged) score -= 10;
		const notes: string[] = [];
		if (lumaJump >= 42) notes.push(`밝기 편차 ${lumaJump}(자동 노출 보정 적용)`);
		if (satJump >= 0.22) notes.push(`채도 편차 ${satJump}(자동 채도 보정 적용)`);
		if (tempChanged) notes.push(`색온도 전환 ${exitFrame.colorTemp}→${entryFrame.colorTemp}`);
		cuts.push({
			fromClip: i + 1,
			toClip: i + 2,
			lumaJump,
			satJump,
			tempChanged,
			severity: warn ? "warn" : "ok",
			note: notes.length ? notes.join(" · ") : "노출·색감 연속성 양호",
		});
	}

	return {
		score: Math.max(0, Math.min(100, score)),
		cuts,
		adjustments,
	};
}
