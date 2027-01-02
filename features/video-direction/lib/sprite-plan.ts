import { resolve } from "node:path";
import { loadBriefDoc } from "./flat2d-brief.ts";
import {
	ANTI_CLIPART_GUARD,
	buildDesignSystemWorldLockPrompt,
	getThemeSpec,
	type Flat2dTheme,
} from "./flat2d-themes.ts";

export type SpritePlayMode = "loop" | "pingpong" | "onset-step" | "kick-snare" | "vocal";
export type SpriteActionTrigger = "beat" | "kick" | "snare" | "onset" | "cue" | "vocal";

export type SpriteAlternatingPair = {
	anticipation?: number;
	hit: number;
	rebound?: number;
};

export type SpriteActionClip = {
	name: string;
	frames: number[];
	playMode: SpritePlayMode;
	trigger?: SpriteActionTrigger;
	stepFps?: number;
	beatsPerCycle?: number;
	holdSec?: number;
	anticipationSec?: number;
	reboundSec?: number;
	readyFrame?: number;
	accentFrames?: number[];
	alternatingPairs?: SpriteAlternatingPair[];
	description?: string;
};

export const SPRITE_PLAY_MODES: readonly SpritePlayMode[] = [
	"loop",
	"pingpong",
	"onset-step",
	"kick-snare",
	"vocal",
];

export const SPRITE_ACTION_TRIGGERS: readonly SpriteActionTrigger[] = [
	"beat",
	"kick",
	"snare",
	"onset",
	"cue",
	"vocal",
];

export const SPRITE_ACTION_PRESETS = [
	"idle",
	"drum",
	"talk",
	"explain",
	"walk",
	"dance",
	"guitar",
	"custom",
] as const;

export type SpriteActionPreset = (typeof SPRITE_ACTION_PRESETS)[number];
export type FlowSupportedAspect = "1:1" | "4:3" | "16:9" | "3:4" | "9:16";

type PresetDefinition = {
	defaultFrames: number;
	playMode: SpritePlayMode;
	trigger: SpriteActionTrigger;
	stepFps: number;
	beatsPerCycle: number;
	holdSec?: number;
	anticipationSec?: number;
	reboundSec?: number;
	description: string;
	defaultPoses: (count: number) => string[];
};

const PRESET_DEFS: Record<Exclude<SpriteActionPreset, "custom">, PresetDefinition> = {
	idle: {
		defaultFrames: 4,
		playMode: "loop",
		trigger: "beat",
		stepFps: 6,
		beatsPerCycle: 4,
		description: "리듬에 맞춰 가볍게 고개와 어깨를 까딱이는 대기 루프",
		defaultPoses: (count) => {
			const base = [
				"relaxed neutral stance with soft groove posture, slight smile, weight centered",
				"subtle head nod down and shoulders dropped slightly on the beat, breathing in",
				"relaxed neutral stance rising back upright, slight sway right",
				"gentle upward bounce with eyebrows slightly lifted, breathing out, ready to loop",
			];
			return base.slice(0, Math.min(count, base.length)).concat(
				Array.from({ length: Math.max(0, count - base.length) }, (_, i) => `subtle idle groove variation ${i + 1}, same planted feet`),
			);
		},
	},
	drum: {
		defaultFrames: 6,
		playMode: "kick-snare",
		trigger: "beat",
		stepFps: 12,
		beatsPerCycle: 2,
		anticipationSec: 0.08,
		holdSec: 0.12,
		reboundSec: 0.07,
		description: "왼팔·오른팔 교대 타격과 양팔 크래시를 포함한 드럼 연주",
		defaultPoses: (count) => {
			if (count === 8) {
				return [
					"ready stance behind the exact same compact drum kit, both drumsticks poised horizontally low above snare and tom",
					"EXAGGERATED ASYMMETRIC POSE: left arm raised very high overhead pulling left drumstick far back (left anticipation), right arm resting low and tucked close to torso",
					"EXAGGERATED ASYMMETRIC POSE: ONLY left arm smashing sharply downward onto snare drum with tiny crisp flat impact lines, right arm stays tucked quiet near body/hi-hat",
					"left arm rebounding halfway up after hit, right arm still quiet near body, shoulders recoiling naturally",
					"EXAGGERATED ASYMMETRIC POSE: right arm raised very high overhead pulling right drumstick far back (right anticipation), left arm resting low and tucked close to torso",
					"EXAGGERATED ASYMMETRIC POSE: ONLY right arm smashing sharply downward onto floor tom with tiny crisp flat impact lines, left arm stays tucked quiet near body",
					"right arm rebounding halfway up after hit, left arm still quiet near body, shoulders recoiling naturally",
					"BOTH arms thrown wide overhead smashing crash cymbal together in a huge symmetrical peak pose with ecstatic grin and tiny flat starburst accent",
				];
			}
			const six = [
				"ready stance behind the exact same compact drum kit, both drumsticks poised evenly low above the snare drum",
				"EXAGGERATED ASYMMETRIC POSE: left arm raised very high overhead pulling left drumstick far back (left anticipation), right arm resting low and tucked close to body",
				"EXAGGERATED ASYMMETRIC POSE: ONLY left arm swinging sharply downward hitting the snare drum (left hit impact) with crisp minimal motion mark, right arm stays tucked low and still",
				"EXAGGERATED ASYMMETRIC POSE: right arm raised very high overhead pulling right drumstick far back (right anticipation), left arm resting low and tucked close to body",
				"EXAGGERATED ASYMMETRIC POSE: ONLY right arm swinging sharply downward hitting the tom/snare (right hit impact) with crisp minimal motion mark, left arm stays tucked low and still",
				"BOTH arms raised wide and high crashing cymbals together in a big energetic peak pose with wide grin and small flat star sparks",
			];
			return six.slice(0, Math.min(count, six.length)).concat(
				Array.from({ length: Math.max(0, count - six.length) }, (_, i) => `drum hit variation ${i + 1}, same seated drum kit base locked`),
			);
		},
	},
	talk: {
		defaultFrames: 6,
		playMode: "vocal",
		trigger: "vocal",
		stepFps: 8,
		beatsPerCycle: 2,
		description: "발화 볼륨에 반응하는 설명·토크 제스처",
		defaultPoses: (count) => {
			const base = [
				"calm resting listening pose, hands loosely lowered, closed smile",
				"speaking gently with mouth slightly open, right hand lifted at chest height",
				"explaining a point clearly, one index finger raised slightly, open mouth",
				"both hands open outward presenting an idea, friendly engaged expression",
				"emphatic key point pose, leaning slightly forward with open gesture and excited mouth",
				"warm concluding nod, one hand touching chest or gesturing softly, smiling",
			];
			return base.slice(0, Math.min(count, base.length)).concat(
				Array.from({ length: Math.max(0, count - base.length) }, (_, i) => `speaking gesture variation ${i + 1}, grounded baseline`),
			);
		},
	},
	explain: {
		defaultFrames: 6,
		playMode: "vocal",
		trigger: "vocal",
		stepFps: 8,
		beatsPerCycle: 2,
		description: "프레젠테이션·해설용 리듬 제스처",
		defaultPoses: (count) => {
			const base = [
				"composed resting stance facing slightly three-quarter forward, hands relaxed",
				"introducing topic, right palm open upward inviting attention, mouth open",
				"pointing smoothly toward the left side space with confident expression",
				"counting one key point with raised finger, crisp silhouette",
				"comparing two ideas with both palms balanced at mid height, expressive eyebrows",
				"big clear takeaway pose with open arms and cheerful nod",
			];
			return base.slice(0, Math.min(count, base.length)).concat(
				Array.from({ length: Math.max(0, count - base.length) }, (_, i) => `explaining gesture variation ${i + 1}, grounded baseline`),
			);
		},
	},
	walk: {
		defaultFrames: 8,
		playMode: "loop",
		trigger: "beat",
		stepFps: 12,
		beatsPerCycle: 2,
		description: "좌우 발이 교차하는 8프레임 걷기 루프",
		defaultPoses: (count) => {
			const eight = [
				"side-view walk contact left: left foot heel forward, right foot toe back, right arm forward",
				"side-view walk down left: weight drops onto bent left knee, body slightly lower",
				"side-view walk passing left: right leg passing straight left leg, arms close to torso",
				"side-view walk high left: left foot pushes off, body at highest peak, right knee forward",
				"side-view walk contact right: right foot heel forward, left foot toe back, left arm forward",
				"side-view walk down right: weight drops onto bent right knee, body slightly lower",
				"side-view walk passing right: left leg passing straight right leg, arms close to torso",
				"side-view walk high right: right foot pushes off, body at highest peak, left knee forward",
			];
			return eight.slice(0, Math.min(count, eight.length)).concat(
				Array.from({ length: Math.max(0, count - eight.length) }, (_, i) => `walk cycle frame ${i + 1}, grounded baseline`),
			);
		},
	},
	dance: {
		defaultFrames: 6,
		playMode: "onset-step",
		trigger: "onset",
		stepFps: 12,
		beatsPerCycle: 2,
		anticipationSec: 0.06,
		holdSec: 0.14,
		reboundSec: 0.07,
		description: "온셋마다 좌우 스텝이 교대하는 댄스 액션",
		defaultPoses: (count) => {
			const base = [
				"neutral bouncy dance ready stance, knees softly bent, fists near chest",
				"leaning left with right knee slightly dipped, left arm swinging up (left wind-up)",
				"big punchy left side step, left arm extended diagonally upward, happy grin",
				"leaning right with left knee slightly dipped, right arm swinging up (right wind-up)",
				"big punchy right side step, right arm extended diagonally upward, happy grin",
				"joyful center jump-squash pose with both arms raised in V shape and big smile",
				"spin anticipation pose twisting shoulders left with trailing coat/hair",
				"hands-on-hips groove pose leaning back slightly with wink",
			];
			return base.slice(0, Math.min(count, base.length)).concat(
				Array.from({ length: Math.max(0, count - base.length) }, (_, i) => `dance pose variation ${i + 1}`),
			);
		},
	},
	guitar: {
		defaultFrames: 6,
		playMode: "kick-snare",
		trigger: "beat",
		stepFps: 12,
		beatsPerCycle: 2,
		anticipationSec: 0.07,
		holdSec: 0.12,
		reboundSec: 0.07,
		description: "다운스트럼·업스트럼 교대 및 파워코드 피크 액션",
		defaultPoses: (count) => {
			const base = [
				"ready stance holding the exact same electric guitar across waist, right hand poised above strings",
				"right strumming arm lifted high above guitar body (downstrum anticipation)",
				"right arm sweeping firmly downward across strings with energetic lean (downstrum hit)",
				"right strumming arm dropped low below guitar body (upstrum anticipation)",
				"right arm whipping sharply upward across strings (upstrum hit)",
				"dramatic power-chord lean back with guitar neck raised high and wide ecstatic smile",
			];
			return base.slice(0, Math.min(count, base.length)).concat(
				Array.from({ length: Math.max(0, count - base.length) }, (_, i) => `guitar strum variation ${i + 1}`),
			);
		},
	},
};

const FLOW_ASPECT_RATIOS: ReadonlyArray<{ label: FlowSupportedAspect; value: number }> = [
	{ label: "1:1", value: 1 },
	{ label: "4:3", value: 4 / 3 },
	{ label: "16:9", value: 16 / 9 },
	{ label: "3:4", value: 3 / 4 },
	{ label: "9:16", value: 9 / 16 },
];

export function isSpritePlayMode(value: string): value is SpritePlayMode {
	return (SPRITE_PLAY_MODES as readonly string[]).includes(value);
}

export function isSpriteActionTrigger(value: string): value is SpriteActionTrigger {
	return (SPRITE_ACTION_TRIGGERS as readonly string[]).includes(value);
}

export function isSpriteActionPreset(value: string): value is SpriteActionPreset {
	return (SPRITE_ACTION_PRESETS as readonly string[]).includes(value);
}

export function chooseGridLayout(frameCount: number): { cols: number; rows: number; aspect: FlowSupportedAspect } {
	const n = Math.max(1, Math.round(frameCount));
	const presets: Record<number, [number, number]> = {
		1: [1, 1],
		2: [2, 1],
		3: [3, 1],
		4: [2, 2],
		5: [3, 2],
		6: [3, 2],
		7: [4, 2],
		8: [4, 2],
		9: [3, 3],
		10: [5, 2],
		11: [4, 3],
		12: [4, 3],
	};
	let cols: number;
	let rows: number;
	if (presets[n]) {
		[cols, rows] = presets[n]!;
	} else {
		cols = Math.min(6, Math.ceil(Math.sqrt(n * 1.4)));
		rows = Math.ceil(n / cols);
	}
	const ratio = cols / rows;
	let best = FLOW_ASPECT_RATIOS[0]!;
	let bestDiff = Math.abs(Math.log(ratio / best.value));
	for (const candidate of FLOW_ASPECT_RATIOS) {
		const diff = Math.abs(Math.log(ratio / candidate.value));
		if (diff < bestDiff) {
			best = candidate;
			bestDiff = diff;
		}
	}
	return { cols, rows, aspect: best.label };
}

export function buildPresetActionClip(
	actionName: string,
	frameCount: number,
	opts: {
		offset?: number;
		presetAction?: string;
		playMode?: SpritePlayMode;
		trigger?: SpriteActionTrigger;
		stepFps?: number;
		beatsPerCycle?: number;
		holdSec?: number;
		anticipationSec?: number;
		reboundSec?: number;
		description?: string;
	} = {},
): SpriteActionClip {
	const n = Math.max(1, Math.round(frameCount));
	const offset = Math.max(0, Math.round(opts.offset ?? 0));
	const frames = Array.from({ length: n }, (_, i) => offset + i);
	const key = (opts.presetAction ?? actionName).trim().toLowerCase();
	const def = key in PRESET_DEFS ? PRESET_DEFS[key as Exclude<SpriteActionPreset, "custom">] : undefined;

	const playMode: SpritePlayMode = opts.playMode ?? def?.playMode ?? "loop";
	const trigger: SpriteActionTrigger = opts.trigger ?? def?.trigger ?? (playMode === "vocal" ? "vocal" : playMode === "onset-step" ? "onset" : "beat");
	const clip: SpriteActionClip = {
		name: actionName,
		frames,
		playMode,
		trigger,
		stepFps: opts.stepFps ?? def?.stepFps ?? 12,
		beatsPerCycle: opts.beatsPerCycle ?? def?.beatsPerCycle ?? 2,
		...(opts.holdSec !== undefined ? { holdSec: opts.holdSec } : def?.holdSec !== undefined ? { holdSec: def.holdSec } : {}),
		...(opts.anticipationSec !== undefined
			? { anticipationSec: opts.anticipationSec }
			: def?.anticipationSec !== undefined
				? { anticipationSec: def.anticipationSec }
				: {}),
		...(opts.reboundSec !== undefined
			? { reboundSec: opts.reboundSec }
			: def?.reboundSec !== undefined
				? { reboundSec: def.reboundSec }
				: {}),
		...(opts.description ?? def?.description ? { description: opts.description ?? def?.description } : {}),
	};

	if (key === "drum" || key === "guitar" || key === "dance") {
		clip.readyFrame = offset;
		if (n >= 8 && key === "drum") {
			clip.alternatingPairs = [
				{ anticipation: offset + 1, hit: offset + 2, rebound: offset + 3 },
				{ anticipation: offset + 4, hit: offset + 5, rebound: offset + 6 },
			];
			clip.accentFrames = [offset + 7];
		} else if (n >= 6) {
			clip.alternatingPairs = [
				{ anticipation: offset + 1, hit: offset + 2, rebound: offset },
				{ anticipation: offset + 3, hit: offset + 4, rebound: offset },
			];
			clip.accentFrames = [offset + 5];
		} else if (n >= 4) {
			clip.alternatingPairs = [
				{ hit: offset + 1, rebound: offset },
				{ hit: offset + 2, rebound: offset },
			];
			clip.accentFrames = [offset + 3];
		} else if (n >= 2) {
			clip.alternatingPairs = [{ hit: offset + 1, rebound: offset }];
		}
	} else if (key === "talk" || key === "explain") {
		clip.readyFrame = offset;
		if (n >= 6) clip.accentFrames = [offset + 4, offset + 5];
		else if (n >= 4) clip.accentFrames = [offset + n - 1];
	} else if (key === "idle") {
		clip.readyFrame = offset;
	} else if (playMode === "kick-snare" || playMode === "onset-step") {
		clip.readyFrame = offset;
		if (n >= 6) {
			clip.alternatingPairs = [
				{ anticipation: offset + 1, hit: offset + 2, rebound: offset },
				{ anticipation: offset + 3, hit: offset + 4, rebound: offset },
			];
			clip.accentFrames = [offset + 5];
		} else if (n >= 3) {
			clip.alternatingPairs = [
				{ hit: offset + 1, rebound: offset },
				{ hit: offset + 2, rebound: offset },
			];
		}
	}

	return clip;
}

export type SpritePlanOptions = {
	frames?: number;
	style?: "flat-cel" | "doodle";
	character?: string;
	refImage?: string;
	poses?: string[];
	baseManifestPath?: string;
	chromaColor?: string;
	briefPath?: string;
};

export type SpritePlanResult = {
	ok: true;
	action: string;
	preset: SpriteActionPreset;
	frameCount: number;
	cols: number;
	rows: number;
	aspect: FlowSupportedAspect;
	playMode: SpritePlayMode;
	trigger: SpriteActionTrigger;
	poses: string[];
	clipMeta: SpriteActionClip;
	worldStyleLockApplied: string | null;
	ingredientGuide: string;
	prompt: string;
	flowCommand: string;
	spriteCommand: string;
	summaryLines: string[];
};

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isGreenChromaHex(hex: string): boolean {
	const m = hex.trim().match(/^#([0-9a-fA-F]{6})$/);
	if (!m) return /green/i.test(hex);
	const r = parseInt(m[1]!.slice(0, 2), 16);
	const g = parseInt(m[1]!.slice(2, 4), 16);
	const b = parseInt(m[1]!.slice(4, 6), 16);
	return g > 140 && g > r * 1.4 && g > b * 1.4;
}

export function sanitizeSpritePromptFragment(text: string, chromaColor: string): string {
	let out = text
		.replace(/[^,.;]*\b(?:leave|keep|open|generous|clean)?[^,.;]*\bupper\s+\d+%\s+of\b[^,.;]*\bcanvas\b[^,.;]*[,.;]?/gi, " ")
		.replace(/\bupper\s+\d+%\s+of\s+(?:the\s+)?(?:frame|image|canvas)\b[^,.;]*[,.;]?/gi, " ");
	if (isGreenChromaHex(chromaColor)) {
		out = out.replace(/\bNO\s+neon\s+(?:lime\s+)?green\b[^,.;]*[,.;]?/gi, " ");
	}
	return out
		.replace(/\s*([,;])\s*([,;])+/g, "$1")
		.replace(/^\s*[,;.]+\s*/g, "")
		.replace(/\s*[,;]+\s*$/g, "")
		.replace(/\s{2,}/g, " ")
		.trim();
}

export function planSpriteAction(actionInput: string, opts: SpritePlanOptions = {}): SpritePlanResult {
	const brief = opts.briefPath ? loadBriefDoc(opts.briefPath) : null;
	const rawAction = actionInput.trim().toLowerCase() || "custom";
	const preset: SpriteActionPreset = isSpriteActionPreset(rawAction) ? rawAction : "custom";
	const def = preset !== "custom" ? PRESET_DEFS[preset] : undefined;
	const customPoses = opts.poses?.map(p => p.trim()).filter(Boolean) ?? [];
	const frameCount = Math.max(
		1,
		Math.round(opts.frames ?? (customPoses.length > 0 ? customPoses.length : def?.defaultFrames ?? 6)),
	);
	const poses = (
		customPoses.length > 0
			? customPoses.slice(0, frameCount).concat(
					Array.from({ length: Math.max(0, frameCount - customPoses.length) }, (_, i) => `pose ${customPoses.length + i + 1}`),
				)
			: def
				? def.defaultPoses(frameCount)
				: Array.from({ length: frameCount }, (_, i) => `distinct action pose ${i + 1} of ${frameCount}`)
	).slice(0, frameCount);

	const { cols, rows, aspect } = chooseGridLayout(frameCount);
	const clipMeta = buildPresetActionClip(rawAction, frameCount, { presetAction: preset });
	const ds = brief?.designSystem;
	const style = opts.style ?? brief?.preset ?? "flat-cel";
	const theme: Flat2dTheme | undefined = brief?.theme;
	const themeSpec = !ds && theme ? getThemeSpec(theme) : undefined;
	const chromaColor = opts.chromaColor?.trim() || "#00FF00";
	const rawStyleDesc = ds
		? `${ds.worldStyleLock || `editorial flat 2D (${ds.craft.stageMotif})`}; ${ds.craft.strokeWidthPx}px ink outline; minimal 2-tone flat cel shading`
		: themeSpec
			? `${themeSpec.surfaceTexture}; ${themeSpec.lineWeight}; minimal 2-tone flat cel shading`
			: style === "doodle"
				? "indie Korean editorial ink illustration, refined warm espresso/charcoal hand-drawn outline, muted matte solid color fills, subtle risograph texture, minimal 2-tone flat shading, zero gradients, zero 3D"
				: "stylish indie flat 2D cel animation studio illustration, refined deep charcoal ink outline, curated low-saturation solid color blocks, subtle risograph print charm, minimal 2-tone cel shading, zero gradients, zero 3D";
	const styleDesc = sanitizeSpritePromptFragment(rawStyleDesc, chromaColor);
	const rawWorldStyleLock =
		brief?.worldStyleLock.dnaPrompt ??
		(ds ? buildDesignSystemWorldLockPrompt(ds, 0) : null);
	const worldStyleLockApplied = rawWorldStyleLock ? sanitizeSpritePromptFragment(rawWorldStyleLock, chromaColor) : null;
	const characterDesc =
		opts.character?.trim() ||
		brief?.characterDescription ||
		ds?.characterDirection ||
		themeSpec?.characterDna ||
		"stylish indie animation musician character (1:4 head-to-body ratio), textured messy bob hair, oversized vintage slate jacket layered over an off-white tee, retro over-ear headphones resting around neck, refined deep charcoal ink outline, minimal 2-tone flat cel shading, no green clothing";
	const antiGuard = sanitizeSpritePromptFragment(
		ds && ds.antiSlopNegatives.length > 0 ? ds.antiSlopNegatives.join(", ") : ANTI_CLIPART_GUARD,
		chromaColor,
	);
	const refNote = opts.refImage
		? " Match the exact same character design, proportions, face, outfit colors, line weight, and silhouette from the attached reference image."
		: "";
	const propLockNote =
		preset === "drum"
			? " Keep the compact drum kit (snare, tom, hi-hat, crash cymbal, stool) in the exact same fixed position, size, and baseline across every single panel so only the arms, drumsticks, torso lean, and facial expression move. Exaggerate limb asymmetry between left-hit and right-hit frames so no two panels look alike."
			: preset === "guitar"
				? " Keep the electric guitar shape, strap, and planted feet in the exact same fixed scale and baseline across every panel. Exaggerate strumming arm height between downstrum and upstrum frames."
				: " Keep the character's exact body proportions, head size, line thickness, outfit, and feet baseline level identical across every panel. Exaggerate gesture silhouettes between consecutive panels so every frame reads distinctly.";

	const panelLines = poses.map((pose, idx) => {
		const r = Math.floor(idx / cols) + 1;
		const c = (idx % cols) + 1;
		return `Panel ${idx + 1} (row ${r}, col ${c}): ${pose}`;
	});

	const ingredientGuide =
		"추가 액션(sprite add) 시에는 투명 알파 PNG 대신 기존 Flow 원본 0번(첫) 패널을 불투명 단색 배경으로 크롭한 파일을 `--ingredient <panel0-opaque.png>`로 첨부해 외곽선·얼굴·색상을 고정하세요.";

	const prompt = [
		...(worldStyleLockApplied ? [worldStyleLockApplied] : []),
		`2D game animation sprite sheet arranged in an exact ${cols}x${rows} uniform rectangular grid (${frameCount} evenly spaced invisible cells, reading left-to-right, top-to-bottom).`,
		`Style: ${styleDesc}.`,
		`Character: ${characterDesc}.${refNote}`,
		propLockNote,
		`Background: completely flat uniform solid chroma green (${chromaColor}) contrasting strongly against the character outfit, filling the entire canvas with zero gradients, zero floor shadows, zero cast shadows, zero props touching cell edges.`,
		"Generous empty padding margin inside every invisible cell so raised arms, hands, hair, or drumsticks never clip or cross into neighboring cells.",
		`Art direction guard: ${antiGuard}.`,
		"NO visible grid lines, NO borders, NO panel boxes, NO numbers, NO text labels, NO speech bubbles, NO watermarks.",
		...panelLines,
	].join(" ");

	const flowParts = [
		"bun features/flow-studio/bin/flow.ts generate --kind image",
		`--title ${shellQuote(`플랫 2D ${rawAction} ${frameCount}포즈 시트`)}`,
		`--aspect ${aspect}`,
		"--raw",
		...(opts.refImage ? [`--ingredient ${shellQuote(resolve(opts.refImage))}`] : []),
		`--prompt ${shellQuote(prompt)}`,
		"--json",
	];
	const flowCommand = flowParts.join(" ");

	const spriteCommand = opts.baseManifestPath
		? `bun features/video-direction/bin/video.ts sprite add ${shellQuote(opts.baseManifestPath)} <flow-output.png> --action ${rawAction} --cols ${cols} --rows ${rows} --chroma-bg auto --scale-match median-height --json`
		: `bun features/video-direction/bin/video.ts sprite normalize <flow-output.png> --out ./sprite-${rawAction} --cols ${cols} --rows ${rows} --action ${rawAction} --play-mode ${clipMeta.playMode} --anchor-mode foot-band --chroma-bg auto --size 512x512 --json`;

	const summaryLines = [
		`스프라이트 액션 플랜: ${rawAction} (${preset}) · ${frameCount}프레임 → ${cols}x${rows} 그리드 (aspect ${aspect}, playMode=${clipMeta.playMode}, trigger=${clipMeta.trigger}${worldStyleLockApplied ? ", worldStyleLock=적용" : ""})`,
		...panelLines.map(l => `  - ${l}`),
		`  [tip] ${ingredientGuide}`,
		`  [flow] ${flowCommand}`,
		`  [sprite] ${spriteCommand}`,
	];

	return {
		ok: true,
		action: rawAction,
		preset,
		frameCount,
		cols,
		rows,
		aspect,
		playMode: clipMeta.playMode,
		trigger: clipMeta.trigger ?? "beat",
		poses,
		clipMeta,
		worldStyleLockApplied,
		ingredientGuide,
		prompt,
		flowCommand,
		spriteCommand,
		summaryLines,
	};
}
