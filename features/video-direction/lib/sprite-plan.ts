import { resolve } from "node:path";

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
					"ready stance behind the exact same compact drum kit, both drumsticks poised horizontally above snare and tom",
					"left arm raised high overhead holding left drumstick back (left anticipation), right stick resting near snare",
					"left arm striking sharply downward hitting the snare drum with tiny crisp flat impact lines, right stick ready",
					"left arm rebounding halfway back up after hit, shoulders recoiling naturally",
					"right arm raised high overhead holding right drumstick back (right anticipation), left stick resting near snare",
					"right arm striking sharply downward hitting the floor tom/snare with tiny crisp flat impact lines, left stick ready",
					"right arm rebounding halfway back up after hit, shoulders recoiling naturally",
					"both arms thrown wide overhead smashing crash cymbal together with energetic expression and tiny flat starburst accent",
				];
			}
			const six = [
				"ready stance behind the exact same compact drum kit, both drumsticks poised evenly above the snare drum",
				"left arm raised high overhead pulling left drumstick back (left anticipation), right hand low near snare",
				"left arm swinging sharply down hitting the snare drum (left hit impact) with minimal crisp motion mark",
				"right arm raised high overhead pulling right drumstick back (right anticipation), left hand low near snare",
				"right arm swinging sharply down hitting the drum (right hit impact) with minimal crisp motion mark",
				"both arms raised high crashing cymbals together in a big energetic peak pose with wide grin and small flat star sparks",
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
		defaultPoses: () => [
			"calm resting listening pose, hands loosely lowered, closed smile",
			"speaking gently with mouth slightly open, right hand lifted at chest height",
			"explaining a point clearly, one index finger raised slightly, open mouth",
			"both hands open outward presenting an idea, friendly engaged expression",
			"emphatic key point pose, leaning slightly forward with open gesture and excited mouth",
			"warm concluding nod, one hand touching chest or gesturing softly, smiling",
		],
	},
	explain: {
		defaultFrames: 6,
		playMode: "vocal",
		trigger: "vocal",
		stepFps: 8,
		beatsPerCycle: 2,
		description: "프레젠테이션·해설용 리듬 제스처",
		defaultPoses: () => [
			"composed resting stance facing slightly three-quarter forward, hands relaxed",
			"introducing topic, right palm open upward inviting attention, mouth open",
			"pointing smoothly toward the left side space with confident expression",
			"counting one key point with raised finger, crisp silhouette",
			"comparing two ideas with both palms balanced at mid height, expressive eyebrows",
			"big clear takeaway pose with open arms and cheerful nod",
		],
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
	prompt: string;
	flowCommand: string;
	spriteCommand: string;
	summaryLines: string[];
};

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function planSpriteAction(actionInput: string, opts: SpritePlanOptions = {}): SpritePlanResult {
	const rawAction = actionInput.trim().toLowerCase() || "custom";
	const preset: SpriteActionPreset = isSpriteActionPreset(rawAction) ? rawAction : "custom";
	const def = preset !== "custom" ? PRESET_DEFS[preset] : undefined;
	const customPoses = opts.poses?.map(p => p.trim()).filter(Boolean) ?? [];
	const frameCount = Math.max(
		1,
		Math.round(opts.frames ?? (customPoses.length > 0 ? customPoses.length : def?.defaultFrames ?? 6)),
	);
	const poses =
		customPoses.length > 0
			? customPoses.slice(0, frameCount).concat(
					Array.from({ length: Math.max(0, frameCount - customPoses.length) }, (_, i) => `pose ${customPoses.length + i + 1}`),
				)
			: def
				? def.defaultPoses(frameCount)
				: Array.from({ length: frameCount }, (_, i) => `distinct action pose ${i + 1} of ${frameCount}`);

	const { cols, rows, aspect } = chooseGridLayout(frameCount);
	const clipMeta = buildPresetActionClip(rawAction, frameCount, { presetAction: preset });
	const style = opts.style ?? "flat-cel";
	const styleDesc =
		style === "doodle"
			? "bold hand-drawn ink marker doodle flat 2D cartoon illustration, clean thick uniform dark outline, minimal flat solid colors, expressive playful character design, zero gradients, zero 3D shading"
			: "crisp clean flat 2D cel animation character sprite illustration, uniform bold dark ink outline, limited flat solid color blocks (no gradients, no soft airbrush, no 3D render, no photorealism), studio risograph-friendly palette";
	const characterDesc =
		opts.character?.trim() ||
		"cute stylized mascot musician wearing warm cobalt blue jacket, cream head/face, vermilion scarf accent, dark navy shoes, simple expressive dot eyes and bold smile, no green clothing anywhere";
	const chromaColor = opts.chromaColor?.trim() || "#00FF00";
	const refNote = opts.refImage
		? " Match the exact same character design, proportions, face, outfit colors, line weight, and silhouette from the attached reference image."
		: "";
	const propLockNote =
		preset === "drum"
			? " Keep the compact drum kit (snare, tom, hi-hat, crash cymbal, stool) in the exact same fixed position, size, and baseline across every single panel so only the arms, drumsticks, torso lean, and facial expression move."
			: preset === "guitar"
				? " Keep the electric guitar shape, strap, and planted feet in the exact same fixed scale and baseline across every panel."
				: " Keep the character's exact body proportions, head size, line thickness, outfit, and feet baseline level identical across every panel.";

	const panelLines = poses.map((pose, idx) => {
		const r = Math.floor(idx / cols) + 1;
		const c = (idx % cols) + 1;
		return `Panel ${idx + 1} (row ${r}, col ${c}): ${pose}`;
	});

	const prompt = [
		`2D game animation sprite sheet arranged in an exact ${cols}x${rows} uniform rectangular grid (${frameCount} evenly spaced invisible cells, reading left-to-right, top-to-bottom).`,
		`Style: ${styleDesc}.`,
		`Character: ${characterDesc}.${refNote}`,
		propLockNote,
		`Background: completely flat uniform solid chroma green (${chromaColor}) filling the entire canvas with zero gradients, zero floor shadows, zero cast shadows, zero props touching cell edges.`,
		"Generous empty padding margin inside every invisible cell so raised arms, hands, hair, or drumsticks never clip or cross into neighboring cells.",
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
		`스프라이트 액션 플랜: ${rawAction} (${preset}) · ${frameCount}프레임 → ${cols}x${rows} 그리드 (aspect ${aspect}, playMode=${clipMeta.playMode}, trigger=${clipMeta.trigger})`,
		...panelLines.map(l => `  - ${l}`),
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
		prompt,
		flowCommand,
		spriteCommand,
		summaryLines,
	};
}
