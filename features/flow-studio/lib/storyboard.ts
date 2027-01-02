import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	auditStoryPlan,
	compileCommercialKeyframePrompt,
	compileCommercialVideoPrompt,
	type AuditableCharacterStatus,
	type CameraAngle,
	type CameraLens,
	type CinemaCameraMove,
	type ColorGradePreset,
	type CommercialFormat,
	type CommercialTransition,
	type InFrameTextPolicy,
	type PacingStyle,
	type ShotSize,
	type StoryAuditReport,
} from "./cinema-spec.ts";
import type { AudioMode, ImageStyle } from "./meta-prompt.ts";
import { loadJsonFile, writeAtomic } from "./store.ts";
import type {
	ClipQualityMetrics,
	FlowStory,
	FlowStoryScene,
	SceneInputSpec,
	SceneRenderMode,
	SceneVoiceoverState,
	StoryBeat,
	StoryClipState,
	StoryKeyframeState,
} from "./storyboard-types.ts";
import {
	getCharacter,
	normalizeStudioId,
	resolveContinuityBundle,
	studioRoot,
	type FlowCharacterSheet,
	type FlowWorldSheet,
} from "./studio-bible.ts";
import type { SubtitleStylePreset } from "./subtitle-engine.ts";
import {
	buildStyleConsistencyLock,
	getVideoStyleBlueprint,
	isVideoStylePreset,
	type StyleShotSlot,
	type VideoStylePreset,
} from "./video-styles.ts";

export type { ClipQualityMetrics, FlowStory, FlowStoryScene, SceneInputSpec, SceneRenderMode, SceneVoiceoverState, StoryBeat, StoryClipState, StoryKeyframeState };

function storyDir(dataDir: string, id: string): string {
	return join(studioRoot(dataDir), "stories", normalizeStudioId(id, "story id"));
}

function storyPath(dataDir: string, id: string): string {
	return join(storyDir(dataDir, id), "story.json");
}

export function storyWorkspaceDir(dataDir: string, id: string): string {
	return storyDir(dataDir, id);
}

export function getStory(dataDir: string, id: string): FlowStory | null {
	try {
		const parsed = loadJsonFile<FlowStory>(storyPath(dataDir, id));
		if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.scenes)) return null;
		return parsed;
	} catch (err) {
		void err;
		return null;
	}
}

export function listStories(dataDir: string): FlowStory[] {
	const root = join(studioRoot(dataDir), "stories");
	if (!existsSync(root)) return [];
	const items: FlowStory[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const parsed = loadJsonFile<FlowStory>(join(root, entry.name, "story.json"));
		if (parsed && typeof parsed.id === "string" && Array.isArray(parsed.scenes)) {
			items.push(parsed);
		}
	}
	return items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

function defaultBeatsForCount(count: number): StoryBeat[] {
	if (count <= 1) return ["setup"];
	if (count === 2) return ["setup", "payoff"];
	if (count === 3) return ["setup", "climax", "payoff"];
	const beats: StoryBeat[] = ["setup"];
	for (let i = 1; i < count - 2; i++) beats.push("build");
	beats.push("climax", "payoff");
	return beats;
}

const COMMERCIAL_SHOT_PATTERN: Array<{
	shotSize: ShotSize;
	lens: CameraLens;
	angle: CameraAngle;
	camera: CinemaCameraMove;
	transition: CommercialTransition;
}> = [
	{ shotSize: "mcu", lens: "35mm_doc", angle: "eye_level", camera: "dolly_in", transition: "cut" },
	{ shotSize: "ws", lens: "24mm_wide", angle: "low_angle", camera: "tracking", transition: "cut" },
	{ shotSize: "insert", lens: "macro", angle: "top_down", camera: "slow_zoom", transition: "match_frame" },
	{ shotSize: "cu", lens: "85mm_portrait", angle: "eye_level", camera: "orbit", transition: "dissolve" },
	{ shotSize: "ms", lens: "50mm_natural", angle: "over_shoulder", camera: "pan", transition: "cut" },
	{ shotSize: "ecu", lens: "85mm_portrait", angle: "eye_level", camera: "dolly_out", transition: "cut" },
];

function scaffoldCommercialScenes(opts: {
	title: string;
	premise: string;
	sceneCount: number;
	perSceneSec: number;
	characterIds: string[];
	defaultRenderMode: "keyframe_i2v" | "ingredients_t2v";
	audio: AudioMode;
	aspect: "16:9" | "9:16";
	shotPattern?: StyleShotSlot[];
	lightingDna?: string;
}): FlowStoryScene[] {
	const beats = defaultBeatsForCount(opts.sceneCount);
	const now = new Date().toISOString();
	const pattern = opts.shotPattern && opts.shotPattern.length > 0 ? opts.shotPattern : COMMERCIAL_SHOT_PATTERN;
	const lightingLine = opts.lightingDna?.trim() || "Consistent motivated key light with soft natural bounce fill and gentle rim light";
	const beatMeta: Record<StoryBeat, { label: string; open: string; act: string; settle: string; exitPose: string }> = {
		setup: {
			label: "훅 & 도입 — 시선 고정 오프닝",
			open: "Immediate visual hook introducing the hero subject in crisp directional light with natural breathing",
			act: "Subject turns or initiates the signature opening gesture with grounded physical momentum",
			settle: "Clean motivated glance toward frame right leading naturally into the next shot",
			exitPose: "Subject leaning slightly forward, eyes looking frame-right",
		},
		build: {
			label: "전개 — 동작과 공간 몰입",
			open: "Carry forward the previous momentum in a wider spatial perspective",
			act: "Fluid purposeful interaction with environment and hero prop showing tactile realism",
			settle: "Smooth deceleration with subtle cloth and hair inertia settling naturally",
			exitPose: "Balanced mid-action posture facing three-quarter toward camera",
		},
		climax: {
			label: "클라이맥스 — 감정·디테일 피크",
			open: "Tight cinematic focus capturing the decisive moment and expressive reaction",
			act: "Peak emotional payoff with subtle eye glint, natural micro-expression, and crisp key light",
			settle: "Hold briefly on the peak expression without freezing so the emotion lands",
			exitPose: "Warm expressive close-up hold facing slightly off-axis",
		},
		payoff: {
			label: "결말 — 여운 & 엔드카드 마무리",
			open: "Gentle visual release expanding slightly to let the scene breathe",
			act: "Satisfying final gesture with soft ambient light shimmer and atmospheric depth",
			settle: "Calm poised final beat leaving clean negative space for post-production title overlay",
			exitPose: "Relaxed composed ending frame with balanced headroom",
		},
	};

	return beats.map((beat, idx) => {
		const spec = pattern[idx % pattern.length]!;
		const m = beatMeta[beat];
		const dur = idx === 0 && opts.aspect === "9:16" ? Math.min(4, opts.perSceneSec) : opts.perSceneSec;
		const isLast = idx === beats.length - 1;
		return {
			sceneNumber: idx + 1,
			title: m.label,
			beat,
			durationSec: dur,
			characterIds: [...opts.characterIds],
			visualDescription: `${opts.premise} — ${m.label}, staged with rich physical textures and clean uncluttered background`,
			action: m.act,
			shotSize: isLast ? "ms" : spec.shotSize,
			lens: isLast ? "50mm_natural" : spec.lens,
			cameraAngle: spec.angle,
			camera: isLast ? "dolly_out" : spec.camera,
			lighting: lightingLine,
			audio: opts.audio,
			beats: { opening: m.open, action: m.act, settle: m.settle },
			continuityAnchor: {
				eyeLine: idx % 2 === 0 ? "left_to_right" : "toward_camera",
				lightingMatch: `Preserve identical lighting direction, palette, and medium: ${lightingLine}`,
				exitPose: m.exitPose,
			},
			...(idx === 0
				? { overlay: { headline: opts.title, position: opts.aspect === "9:16" ? "top" : "lower_third", style: "editorial", startSec: 0.4, endSec: Math.min(2.6, dur - 0.3) } }
				: isLast
					? { overlay: { headline: opts.title, position: "center", style: "cinema_title", startSec: Math.max(0.6, dur - 2.2), endSec: dur - 0.2 } }
					: {}),
			transition: idx === 0 ? "cut" : opts.sceneCount <= 3 ? "cut" : isLast ? "dissolve" : spec.transition,
			renderMode: opts.defaultRenderMode,
			clip: { status: "pending", updatedAt: now },
		};
	});
}

export function planStory(
	dataDir: string,
	spec: {
		id: string;
		title: string;
		premise: string;
		worldId?: string;
		characterIds?: string[];
		aspect?: "16:9" | "9:16";
		targetDurationSec?: number;
		sceneCount?: number;
		stylePreset?: VideoStylePreset;
		format?: CommercialFormat;
		colorGrade?: ColorGradePreset;
		pacing?: PacingStyle;
		inFrameTextPolicy?: InFrameTextPolicy;
		subtitleStyle?: SubtitleStylePreset;
		hookStrategy?: string;
		cinemaBars?: boolean;
		defaultRenderMode?: "keyframe_i2v" | "ingredients_t2v";
		videoModel?: string;
		imageStyle?: ImageStyle;
		audio?: AudioMode;
		acts?: { act1?: string; act2?: string; act3?: string };
		scenes?: SceneInputSpec[];
		overwrite?: boolean;
	},
): FlowStory {
	const id = normalizeStudioId(spec.id, "story id");
	const path = storyPath(dataDir, id);
	if (existsSync(path) && !spec.overwrite) {
		throw new Error(`Story already exists: ${id} (pass --overwrite or update-scene)`);
	}
	const title = spec.title.trim();
	const premise = spec.premise.trim();
	if (!title) throw new Error("story plan requires --title");
	if (!premise) throw new Error("story plan requires --premise");

	const characterIds = (spec.characterIds ?? []).map(c => normalizeStudioId(c, "character id"));
	const worldId = spec.worldId ? normalizeStudioId(spec.worldId, "world id") : undefined;
	const worldBundle = worldId || characterIds.length > 0 ? resolveContinuityBundle(dataDir, { characterIds, worldId }) : null;
	const resolvedStylePreset: VideoStylePreset | undefined = isVideoStylePreset(spec.stylePreset)
		? spec.stylePreset
		: worldBundle?.world?.stylePreset;
	const styleBp = resolvedStylePreset ? getVideoStyleBlueprint(resolvedStylePreset) : null;
	const aspect: "16:9" | "9:16" = spec.aspect === "9:16" ? "9:16" : "16:9";
	const format: CommercialFormat = spec.format ?? styleBp?.defaultFormat ?? (aspect === "9:16" ? "shorts_hook" : "commercial");
	const colorGrade: ColorGradePreset = spec.colorGrade ?? styleBp?.defaultColorGrade ?? "cinematic_film";
	const pacing: PacingStyle = spec.pacing ?? styleBp?.defaultPacing ?? (aspect === "9:16" ? "snappy" : "balanced");
	const inFrameTextPolicy: InFrameTextPolicy = spec.inFrameTextPolicy === "minimal_signage" ? "minimal_signage" : "forbid";
	const subtitleStyle: SubtitleStylePreset =
		spec.subtitleStyle ?? styleBp?.defaultSubtitleStyle ?? (aspect === "9:16" ? "shorts_kinetic" : "editorial_bar");
	const defaultRenderMode = spec.defaultRenderMode === "ingredients_t2v" ? "ingredients_t2v" : "keyframe_i2v";
	const defaultAudio: AudioMode = spec.audio ?? "ambient_sfx";
	const now = new Date().toISOString();
	const activePattern = styleBp?.shotChoreography ?? COMMERCIAL_SHOT_PATTERN;

	let scenes: FlowStoryScene[];
	if (spec.scenes && spec.scenes.length > 0) {
		const beats = defaultBeatsForCount(spec.scenes.length);
		scenes = spec.scenes.map((raw, idx) => {
			const beat: StoryBeat = raw.beat ?? beats[idx] ?? "build";
			const pat = activePattern[idx % activePattern.length]!;
			const durationSec = Math.max(4, Math.min(8, Math.round(raw.durationSec ?? 5)));
			return {
				sceneNumber: idx + 1,
				title: (raw.title ?? `씬 ${idx + 1}`).trim(),
				beat,
				durationSec,
				characterIds: raw.characterIds?.length
					? raw.characterIds.map(c => normalizeStudioId(c, "character id"))
					: [...characterIds],
				...(raw.outfit?.trim() ? { outfit: raw.outfit.trim() } : {}),
				...(raw.location?.trim() ? { location: raw.location.trim() } : {}),
				visualDescription: raw.visualDescription.trim(),
				action: (raw.action ?? raw.visualDescription).trim(),
				shotSize: raw.shotSize ?? pat.shotSize,
				lens: raw.lens ?? pat.lens,
				cameraAngle: raw.cameraAngle ?? pat.angle,
				camera: raw.camera ?? pat.camera,
				...(raw.lighting?.trim() ? { lighting: raw.lighting.trim() } : {}),
				audio: raw.audio ?? defaultAudio,
				...(raw.dialogue?.trim() ? { dialogue: raw.dialogue.trim() } : {}),
				...(raw.sfx?.trim() ? { sfx: raw.sfx.trim() } : {}),
				...(raw.mood?.trim() ? { mood: raw.mood.trim() } : {}),
				...(raw.beats ? { beats: raw.beats } : {}),
				...(raw.continuityAnchor ? { continuityAnchor: raw.continuityAnchor } : {}),
				...(raw.overlay ? { overlay: raw.overlay } : {}),
				...(raw.subtitles?.length ? { subtitles: raw.subtitles } : {}),
				transition: raw.transition ?? (idx === 0 ? "cut" : pat.transition),
				...(raw.speedEffect ? { speedEffect: raw.speedEffect } : {}),
				...(raw.endFramePath ? { endFramePath: raw.endFramePath } : {}),
				renderMode: raw.renderMode ?? defaultRenderMode,
				clip: { status: "pending", updatedAt: now },
			};
		});
	} else {
		const target = Math.max(8, Math.min(120, Math.round(spec.targetDurationSec ?? (aspect === "9:16" ? 18 : 24))));
		const defaultCount = pacing === "snappy" ? Math.ceil(target / 4.5) : Math.ceil(target / 6);
		const sceneCount = Math.max(2, Math.min(12, Math.round(spec.sceneCount ?? defaultCount)));
		const perSceneSec = Math.max(4, Math.min(8, Math.round(target / sceneCount)));
		scenes = scaffoldCommercialScenes({
			title,
			premise,
			sceneCount,
			perSceneSec,
			characterIds,
			defaultRenderMode,
			audio: defaultAudio,
			aspect,
			shotPattern: activePattern,
			lightingDna: styleBp?.lightingDnaEn,
		});
	}

	const totalSec = scenes.reduce((sum, s) => sum + s.durationSec, 0);
	const story: FlowStory = {
		id,
		title,
		premise,
		...(worldId ? { worldId } : {}),
		characterIds,
		aspect,
		targetDurationSec: totalSec,
		...(resolvedStylePreset ? { stylePreset: resolvedStylePreset } : {}),
		format,
		colorGrade,
		pacing,
		inFrameTextPolicy,
		subtitleStyle,
		hookStrategy: spec.hookStrategy?.trim() || "첫 2초 안에 피사체 동작·시선으로 즉시 시선 고정 (화면 내 AI 글자 금지, 자막은 후처리 합성)",
		...(spec.cinemaBars || styleBp?.defaultCinemaBars ? { cinemaBars: true } : {}),
		trimHeadSec: 0.15,
		trimTailSec: 0.1,
		defaultRenderMode,
		...(spec.videoModel?.trim() ? { videoModel: spec.videoModel.trim() } : {}),
		...(spec.imageStyle ? { imageStyle: spec.imageStyle } : {}),
		acts: {
			act1: spec.acts?.act1?.trim() || `도입(훅): ${premise}`,
			act2: spec.acts?.act2?.trim() || "전개: 샷 크기·렌즈·카메라를 교차하며 연속 동작과 디테일 빌드업",
			act3: spec.acts?.act3?.trim() || "결말: 감정 클로즈업 후 깔끔한 여백의 엔드카드 샷으로 마무리",
		},
		scenes,
		createdAt: now,
		updatedAt: now,
	};
	writeAtomic(path, `${JSON.stringify(story, null, 2)}\n`);
	return story;
}

export function saveStory(dataDir: string, story: FlowStory): FlowStory {
	const next: FlowStory = {
		...story,
		targetDurationSec: story.scenes.reduce((sum, s) => sum + s.durationSec, 0),
		updatedAt: new Date().toISOString(),
	};
	writeAtomic(storyPath(dataDir, next.id), `${JSON.stringify(next, null, 2)}\n`);
	return next;
}

export function updateStoryScene(
	dataDir: string,
	storyId: string,
	sceneNumber: number,
	patch: Partial<Omit<FlowStoryScene, "sceneNumber">>,
): FlowStory {
	const story = getStory(dataDir, storyId);
	if (!story) throw new Error(`Story not found: ${storyId}`);
	const idx = story.scenes.findIndex(s => s.sceneNumber === sceneNumber);
	if (idx < 0) throw new Error(`Scene #${sceneNumber} not found in story ${storyId}`);
	const current = story.scenes[idx]!;
	const updated: FlowStoryScene = {
		...current,
		...patch,
		sceneNumber: current.sceneNumber,
	};
	const nextScenes = story.scenes.map((s, i) => (i === idx ? updated : s));
	return saveStory(dataDir, { ...story, scenes: nextScenes });
}

export function approveStoryKeyframes(
	dataDir: string,
	storyId: string,
	sceneNumbers?: number[],
): FlowStory {
	const story = getStory(dataDir, storyId);
	if (!story) throw new Error(`Story not found: ${storyId}`);
	const wanted = sceneNumbers && sceneNumbers.length > 0 ? new Set(sceneNumbers) : null;
	const now = new Date().toISOString();
	const nextScenes = story.scenes.map(scene => {
		if (!scene.keyframe) return scene;
		if (wanted && !wanted.has(scene.sceneNumber)) return scene;
		return {
			...scene,
			keyframe: { ...scene.keyframe, approved: true, updatedAt: now },
		};
	});
	return saveStory(dataDir, { ...story, scenes: nextScenes });
}

export function deleteStory(dataDir: string, storyId: string): boolean {
	const existing = getStory(dataDir, storyId);
	if (!existing) return false;
	rmSync(storyDir(dataDir, existing.id), { recursive: true, force: true });
	return true;
}

export function runStoryAudit(story: FlowStory, dataDir?: string): StoryAuditReport {
	let characterStatuses: AuditableCharacterStatus[] | undefined;
	if (dataDir) {
		const idSet = new Set<string>(story.characterIds);
		for (const s of story.scenes) {
			for (const cid of s.characterIds) idSet.add(cid);
		}
		if (idSet.size > 0) {
			characterStatuses = [...idSet].map(cid => {
				const ch = getCharacter(dataDir, cid);
				if (!ch) {
					return {
						id: cid,
						name: cid,
						exists: false,
						locked: false,
						hasPortrait: false,
						hasTurnaround: false,
						hasExpressions: false,
						hasDetailSpec: false,
					};
				}
				return {
					id: ch.id,
					name: ch.name,
					exists: true,
					locked: Boolean(ch.locked),
					hasPortrait: Boolean(ch.refs.heroPortrait && existsSync(ch.refs.heroPortrait)),
					hasTurnaround: Boolean(ch.refs.turnaround && existsSync(ch.refs.turnaround)),
					hasExpressions: Boolean(ch.refs.expressions && existsSync(ch.refs.expressions)),
					hasDetailSpec: Boolean(ch.detailSpec && Object.keys(ch.detailSpec).length > 0),
				};
			});
		}
	}

	return auditStoryPlan({
		title: story.title,
		aspect: story.aspect,
		format: story.format ?? "commercial",
		inFrameTextPolicy: story.inFrameTextPolicy ?? "forbid",
		characterIds: story.characterIds,
		...(characterStatuses ? { characterStatuses } : {}),
		scenes: story.scenes.map(s => ({
			sceneNumber: s.sceneNumber,
			title: s.title,
			durationSec: s.durationSec,
			characterIds: s.characterIds,
			outfit: s.outfit,
			location: s.location,
			lighting: s.lighting,
			visualDescription: s.visualDescription,
			action: s.action,
			shotSize: s.shotSize ?? "ms",
			camera: s.camera ?? "slow_zoom",
			audio: s.audio ?? "ambient_sfx",
			dialogue: s.dialogue,
			transition: s.transition ?? "cut",
			renderMode: s.renderMode ?? story.defaultRenderMode,
			endFramePath: s.endFramePath,
			beats: s.beats,
			continuityAnchor: s.continuityAnchor,
			overlay: s.overlay,
			subtitles: s.subtitles,
		})),
	});
}

function buildPrevSceneHandoff(story: FlowStory, scene: FlowStoryScene): string {
	const prev = story.scenes.find(s => s.sceneNumber === scene.sceneNumber - 1);
	if (!prev) return "";
	const bits: string[] = [
		`Cut Continuity Handoff from Scene ${prev.sceneNumber} (${prev.title}): maintain identical character appearance, costume, rendering medium, and lighting temperature across the cut.`,
	];
	if (prev.continuityAnchor?.exitPose) bits.push(`Previous shot ended at: ${prev.continuityAnchor.exitPose}.`);
	if (prev.continuityAnchor?.eyeLine) bits.push(`Previous eye-line: ${prev.continuityAnchor.eyeLine.replace(/_/g, " ")}.`);
	if (prev.continuityAnchor?.carriedProp) bits.push(`Carried prop: ${prev.continuityAnchor.carriedProp}.`);
	if (prev.location && prev.location === scene.location) bits.push(`Same location continuity: keep exact background architecture and prop positions.`);
	return bits.join(" ");
}

function resolveWorldLocationRef(world: FlowWorldSheet | null, location?: string): string | undefined {
	if (!world || !location?.trim()) return undefined;
	const locKey = normalizeStudioId(location, "location");
	const matched =
		world.locations[locKey] ??
		Object.values(world.locations).find(l => l.name.toLowerCase() === location.trim().toLowerCase());
	return matched?.refPath;
}

export function assembleSceneReferenceSlots(opts: {
	characters: FlowCharacterSheet[];
	world: FlowWorldSheet | null;
	location?: string;
	prevLastFramePath?: string;
	prevKeyframePath?: string;
	masterKeyframePath?: string;
	maxSlots?: number;
}): string[] {
	const maxSlots = Math.max(1, Math.min(8, opts.maxSlots ?? 4));
	const ordered: Array<string | undefined> = [];
	for (const c of opts.characters) ordered.push(c.refs.turnaround);
	for (const c of opts.characters) ordered.push(c.refs.heroPortrait);
	for (const c of opts.characters) ordered.push(c.refs.expressions);
	ordered.push(opts.prevLastFramePath, opts.prevKeyframePath);
	ordered.push(resolveWorldLocationRef(opts.world, opts.location));
	ordered.push(opts.masterKeyframePath);
	if (opts.world) {
		ordered.push(opts.world.refs.styleBoard);
		if (opts.world.refs.extra) ordered.push(...opts.world.refs.extra);
	}
	for (const c of opts.characters) {
		if (c.refs.extra) ordered.push(...c.refs.extra);
	}

	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of ordered) {
		if (!raw?.trim()) continue;
		const abs = resolve(raw.trim());
		if (seen.has(abs) || !existsSync(abs)) continue;
		seen.add(abs);
		out.push(abs);
		if (out.length >= maxSlots) break;
	}
	return out;
}

function collectSceneAnchorPaths(dataDir: string, story: FlowStory, scene: FlowStoryScene): {
	prevLastFramePath?: string;
	prevKeyframePath?: string;
	masterKeyframePath?: string;
} {
	const prev = story.scenes.find(s => s.sceneNumber === scene.sceneNumber - 1);
	const chainPng =
		scene.sceneNumber > 1 ? join(storyWorkspaceDir(dataDir, story.id), `chain-from-s${scene.sceneNumber - 1}.png`) : undefined;
	const prevLastFramePath = chainPng && existsSync(chainPng) ? chainPng : undefined;
	const prevKf = prev?.keyframe?.deliveredPath ?? prev?.keyframe?.localPath;
	const prevKeyframePath = prevKf && existsSync(prevKf) ? prevKf : undefined;
	const master = story.scenes[0];
	const masterKf =
		master && master.sceneNumber !== scene.sceneNumber
			? master.keyframe?.deliveredPath ?? master.keyframe?.localPath
			: undefined;
	const masterKeyframePath = masterKf && existsSync(masterKf) ? masterKf : undefined;
	return { prevLastFramePath, prevKeyframePath, masterKeyframePath };
}

export function compileSceneKeyframePrompt(
	dataDir: string,
	story: FlowStory,
	scene: FlowStoryScene,
): { prompt: string; koSummary: string; ingredientPaths: string[]; aspect: "16:9" | "9:16" } {
	const bundle = resolveContinuityBundle(dataDir, {
		characterIds: scene.characterIds.length > 0 ? scene.characterIds : story.characterIds,
		worldId: story.worldId,
		outfit: scene.outfit,
		location: scene.location,
	});
	const anchors = collectSceneAnchorPaths(dataDir, story, scene);
	const ingredientPaths = assembleSceneReferenceSlots({
		characters: bundle.characters,
		world: bundle.world,
		location: scene.location,
		prevLastFramePath: anchors.prevLastFramePath,
		prevKeyframePath: anchors.prevKeyframePath,
		masterKeyframePath: anchors.masterKeyframePath,
	});
	const activeStyle = story.stylePreset ?? bundle.world?.stylePreset;
	const styleLock = activeStyle ? buildStyleConsistencyLock(activeStyle, bundle.world?.styleGuide) : null;
	const handoff = buildPrevSceneHandoff(story, scene);
	const mergedContinuity = [styleLock?.lockBlock, bundle.continuityPromptBlock, handoff].filter(Boolean).join("\n\n");
	const compiled = compileCommercialKeyframePrompt({
		sceneNumber: scene.sceneNumber,
		totalScenes: story.scenes.length,
		title: scene.title,
		visualDescription: scene.visualDescription,
		openingAction: scene.beats?.opening || scene.action,
		aspect: story.aspect,
		shotSize: scene.shotSize ?? "ms",
		lens: scene.lens ?? "35mm_doc",
		cameraAngle: scene.cameraAngle ?? "eye_level",
		colorGrade: story.colorGrade ?? "cinematic_film",
		stylePreset: activeStyle,
		lighting: scene.lighting,
		mood: scene.mood,
		inFrameTextPolicy: story.inFrameTextPolicy ?? "forbid",
		continuityPromptBlock: mergedContinuity,
		continuityAnchor: scene.continuityAnchor,
		avoid: [...bundle.avoid, ...(styleLock?.negativeBans ?? [])],
	});
	const koSummary = [
		`[${story.title}] ${compiled.koSummary}${styleLock ? ` · ${styleLock.blueprint.nameKo}` : ""}`,
		...(bundle.koSummaryNote ? [bundle.koSummaryNote] : []),
	].join("\n");
	return {
		prompt: compiled.prompt,
		koSummary,
		ingredientPaths,
		aspect: story.aspect,
	};
}

export function compileSceneVideoPrompt(
	dataDir: string,
	story: FlowStory,
	scene: FlowStoryScene,
	effectiveMode: SceneRenderMode,
): { prompt: string; koSummary: string; ingredientPaths: string[]; aspect: "16:9" | "9:16" } {
	const bundle = resolveContinuityBundle(dataDir, {
		characterIds: scene.characterIds.length > 0 ? scene.characterIds : story.characterIds,
		worldId: story.worldId,
		outfit: scene.outfit,
		location: scene.location,
	});
	const anchors = effectiveMode === "ingredients_t2v" ? collectSceneAnchorPaths(dataDir, story, scene) : {};
	const ingredientPaths = assembleSceneReferenceSlots({
		characters: bundle.characters,
		world: bundle.world,
		location: scene.location,
		prevLastFramePath: anchors.prevLastFramePath,
		prevKeyframePath: anchors.prevKeyframePath,
		masterKeyframePath: anchors.masterKeyframePath,
	});
	const activeStyle = story.stylePreset ?? bundle.world?.stylePreset;
	const styleLock = activeStyle ? buildStyleConsistencyLock(activeStyle, bundle.world?.styleGuide) : null;
	const handoff = buildPrevSceneHandoff(story, scene);
	const bridgeNote =
		effectiveMode === "bridge_keyframes"
			? "Start-to-End Keyframe Bridge: Smoothly transition from the exact opening frame into the exact composition, lighting, and pose of the target end frame with natural uninterrupted motion and zero morphing."
			: "";
	const mergedContinuity = [styleLock?.lockBlock, bundle.continuityPromptBlock, handoff, bridgeNote].filter(Boolean).join("\n\n");
	const compiled = compileCommercialVideoPrompt({
		sceneNumber: scene.sceneNumber,
		totalScenes: story.scenes.length,
		title: scene.title,
		visualDescription: scene.visualDescription,
		action: scene.action,
		beats: scene.beats,
		aspect: story.aspect,
		durationSec: scene.durationSec,
		shotSize: scene.shotSize ?? "ms",
		lens: scene.lens ?? "35mm_doc",
		cameraAngle: scene.cameraAngle ?? "eye_level",
		camera: scene.camera ?? "dolly_in",
		colorGrade: story.colorGrade ?? "cinematic_film",
		stylePreset: activeStyle,
		audio: scene.audio ?? "ambient_sfx",
		dialogue: scene.dialogue,
		sfx: scene.sfx,
		lighting: scene.lighting,
		mood: scene.mood,
		fromOpeningFrame: effectiveMode === "keyframe_i2v" || effectiveMode === "chain_last_frame" || effectiveMode === "bridge_keyframes",
		inFrameTextPolicy: story.inFrameTextPolicy ?? "forbid",
		continuityPromptBlock: mergedContinuity,
		continuityAnchor: scene.continuityAnchor,
		avoid: [...bundle.avoid, ...(styleLock?.negativeBans ?? [])],
	});
	const koSummary = [
		`[${story.title}] 씬 ${scene.sceneNumber}/${story.scenes.length} (${effectiveMode}) · ${compiled.koSummary}${styleLock ? ` · ${styleLock.blueprint.nameKo}` : ""}`,
		...(bundle.koSummaryNote ? [bundle.koSummaryNote] : []),
	].join("\n");
	return {
		prompt: compiled.prompt,
		koSummary,
		ingredientPaths,
		aspect: story.aspect,
	};
}

export function formatStoryCard(story: FlowStory, dataDir?: string): string {
	const audit = runStoryAudit(story, dataDir);
	const styleName = story.stylePreset ? `${getVideoStyleBlueprint(story.stylePreset).nameKo} (${story.stylePreset})` : "커스텀";
	const lines = [
		`스토리: ${story.title} (${story.id})`,
		`스타일: ${styleName} · 포맷: ${story.format} · ${story.aspect} · 총 ${story.targetDurationSec}초 (${story.scenes.length}씬) · 그레이드: ${story.colorGrade} · 자막: ${story.subtitleStyle}`,
		...(story.characterIds.length ? [`캐릭터: ${story.characterIds.join(", ")}`] : []),
		...(story.worldId ? [`세계관: ${story.worldId}`] : []),
		`사전 QA: ${audit.summary}`,
		`1막: ${story.acts.act1}`,
		`2막: ${story.acts.act2}`,
		`3막: ${story.acts.act3}`,
		"",
		"씬별 콘티:",
	];
	for (const s of story.scenes) {
		const kf = s.keyframe ? (s.keyframe.approved ? "키프레임 승인됨" : "키프레임 생성됨") : "키프레임 없음";
		const clip = s.clip?.status === "done" ? "클립 완료" : s.clip?.status === "failed" ? "클립 실패" : "대기";
		const ov = s.overlay?.headline ? ` · 자막오버레이: "${s.overlay.headline}"` : "";
		const dlg = s.dialogue ? ` · 대사: "${s.dialogue}"` : "";
		lines.push(
			`- 씬 ${s.sceneNumber} [${s.shotSize}/${s.lens}/${s.camera}, ${s.durationSec}초, 전환:${s.transition}] ${s.title}${ov}${dlg} (${kf} / ${clip})`,
		);
	}
	if (audit.issues.length > 0) {
		lines.push("", "QA 점검 항목:");
		for (const issue of audit.issues) {
			lines.push(`- [${issue.severity.toUpperCase()}]${issue.sceneNumber ? ` 씬 ${issue.sceneNumber}` : ""} ${issue.message} → ${issue.fix}`);
		}
	}
	if (story.assembledPath) {
		lines.push("", `완편 출력: ${story.assembledPath}`);
	}
	return lines.join("\n");
}
