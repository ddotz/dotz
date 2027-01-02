export type FlowRefSlot = "heroPortrait" | "turnaround" | "expressions";

export type CharacterDetailSpec = {
	proportions?: string;
	hair?: string;
	eyes?: string;
	skinOrSurface?: string;
	outfitDetails?: string;
	signatureProps?: string;
	lineworkOrRender?: string;
};

export type CharacterExpressionRange = "subtle" | "natural" | "expressive";

export type OnModelExpressionPresetId =
	| "neutral"
	| "warm_smile"
	| "gentle_laugh"
	| "singing_open"
	| "curious_focus"
	| "soft_surprise"
	| "eyes_closed_blink";

export type OnModelExpressionPreset = {
	id: OnModelExpressionPresetId;
	labelKo: string;
	facialCueEn: string;
	allowedMotionEn: string;
	lockedAnatomyEn: string;
};

const ON_MODEL_LOCKED_ANATOMY =
	"Keep skull silhouette, head-to-body ratio, nose bridge, eye spacing, iris color, hair part/volume, collar/outfit, camera angle/framing, and lighting direction 100% locked.";

export const ON_MODEL_EXPRESSION_PRESETS: Record<OnModelExpressionPresetId, OnModelExpressionPreset> = {
	neutral: {
		id: "neutral",
		labelKo: "기본 무표정",
		facialCueEn: "Calm neutral gaze, relaxed eyelids, softly closed mouth, level eyebrows",
		allowedMotionEn: "Resting facial muscles only; zero brow or jaw distortion",
		lockedAnatomyEn: ON_MODEL_LOCKED_ANATOMY,
	},
	warm_smile: {
		id: "warm_smile",
		labelKo: "따뜻한 미소",
		facialCueEn: "Gentle upturned mouth corners, slightly lifted lower eyelids, soft warm brow",
		allowedMotionEn: "Subtle mouth-corner lift and gentle cheek raise without altering jawline",
		lockedAnatomyEn: ON_MODEL_LOCKED_ANATOMY,
	},
	gentle_laugh: {
		id: "gentle_laugh",
		labelKo: "자연스러운 웃음",
		facialCueEn: "Soft happy crinkle at outer eye corners, modest open smile with natural teeth peek, relaxed brows",
		allowedMotionEn: "Controlled natural smile opening without exaggerated jaw drop or squashing face proportions",
		lockedAnatomyEn: ON_MODEL_LOCKED_ANATOMY,
	},
	singing_open: {
		id: "singing_open",
		labelKo: "노래·발성 오픈",
		facialCueEn: "Controlled rounded open mouth for natural singing or speaking, attentive bright eyes, relaxed raised brows",
		allowedMotionEn: "Modest vertical mouth opening while preserving chin contour and cheek proportions",
		lockedAnatomyEn: ON_MODEL_LOCKED_ANATOMY,
	},
	curious_focus: {
		id: "curious_focus",
		labelKo: "호기심·집중",
		facialCueEn: "Slightly raised inner eyebrows, attentive focused pupils, gently closed or barely parted lips",
		allowedMotionEn: "Micro brow tilt and focused eyelid alignment only",
		lockedAnatomyEn: ON_MODEL_LOCKED_ANATOMY,
	},
	soft_surprise: {
		id: "soft_surprise",
		labelKo: "부드러운 놀람",
		facialCueEn: "Lightly lifted eyebrows, modestly widened eyes without bulging, small soft O-shaped mouth",
		allowedMotionEn: "Restrained upper-lid lift and small mouth opening; zero bulging eyes or rubbery stretch",
		lockedAnatomyEn: ON_MODEL_LOCKED_ANATOMY,
	},
	eyes_closed_blink: {
		id: "eyes_closed_blink",
		labelKo: "눈 감음·깜박임",
		facialCueEn: "Gently curved closed eyelids, serene soft mouth line, calm resting brows",
		allowedMotionEn: "Clean eyelid closure only while preserving eye-line height and brow spacing",
		lockedAnatomyEn: ON_MODEL_LOCKED_ANATOMY,
	},
};

export const ON_MODEL_EXPRESSION_BANS: string[] = [
	"exaggerated screaming jaw",
	"bulging eyes",
	"sudden chibi or caricature distortion",
	"shifting head silhouette or eye spacing",
	"changing hair silhouette or outfit collar",
];

export function isOnModelExpressionPresetId(raw: string | undefined): raw is OnModelExpressionPresetId {
	return Boolean(raw && raw in ON_MODEL_EXPRESSION_PRESETS);
}

export function isCharacterExpressionRange(raw: string | undefined): raw is CharacterExpressionRange {
	return raw === "subtle" || raw === "natural" || raw === "expressive";
}

export function buildOnModelExpressionGuardrail(range: CharacterExpressionRange = "natural"): string {
	const rangeNote =
		range === "subtle"
			? "Subtle micro-expression articulation only (minimal eyebrow, eyelid, and lip-corner shift)."
			: range === "expressive"
				? "Clear on-model expressive acting within strict character geometry (no caricature stretch or model break)."
				: "Natural on-model facial acting (only eyebrow, eyelid, and mouth-corner articulation; never warp facial proportions).";
	return `On-Model Expression Lock (${range}): ${rangeNote} ${ON_MODEL_LOCKED_ANATOMY} Forbid ${ON_MODEL_EXPRESSION_BANS.join(", ")}.`;
}
