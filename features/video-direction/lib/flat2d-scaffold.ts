import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { getPlatformSpec, isPlatform, type PlatformId } from "./catalog.ts";
import { loadBriefDoc, type BriefScenePlan, type Flat2dBriefDoc } from "./flat2d-brief.ts";
import { encodePngRgba, generateHalftoneTile, generatePaperGrainTile } from "./flat2d-png.ts";
import {
	buildCompositionTsx,
	buildFlat2dRhythmTs,
	buildFlat2dTokensTs,
	buildFlat2dTypesTs,
	buildIndexTs,
	buildL1StageParallaxTsx,
	buildL2MidgroundTypeTsx,
	buildL3CharacterTsx,
	buildL4VirtualCameraTsx,
	buildL5TactileOverlayTsx,
	buildPackageJson,
	buildRemotionConfigTs,
	buildRootTsx,
	buildStyleMd,
	buildTsconfigJson,
	type Flat2dMode,
	type Flat2dPreset,
} from "./flat2d-templates.ts";
import {
	loadDesignSystemFile,
	resolveDesignSystemFallback,
	type Flat2dDesignSystem,
	type Flat2dTheme,
} from "./flat2d-themes.ts";
import { bindSpritePackToProject, loadSpriteManifestSafe, pickAvailableAction } from "./flat2d-sprite-bind.ts";
import { writeAtomic, writeAtomicBuffer } from "./store.ts";
import type { RhythmSyncData } from "./sync-rhythm.ts";

export { bindSpritePackToProject };
export const FLAT2D_PRESETS = ["flat-cel", "doodle"] as const;
export const FLAT2D_MODES = ["explainer", "story", "music"] as const;
export const FLAT2D_PLATFORMS = ["youtube", "shorts", "reels", "square"] as const;

export type RhythmSyncInput = RhythmSyncData;

export type InitFlat2dOptions = {
	preset?: Flat2dPreset;
	theme?: Flat2dTheme;
	designSystemPath?: string;
	mode?: Flat2dMode;
	platform?: PlatformId;
	fps?: number;
	durationSec?: number;
	bpm?: number;
	title?: string;
	briefPath?: string;
	syncPath?: string;
	spriteManifestPath?: string;
	placeholderSvg?: boolean;
	audioPath?: string;
	seed?: number;
	force?: boolean;
};

export type InitFlat2dResult = {
	ok: true;
	outDir: string;
	preset: Flat2dPreset;
	theme: Flat2dTheme;
	designSystemName: string;
	mode: Flat2dMode;
	platform: PlatformId;
	fps: number;
	durationSec: number;
	bpm: number | null;
	briefInherited: boolean;
	files: string[];
	summaryLines: string[];
};

export function isFlat2dPreset(value: string): value is Flat2dPreset {
	return (FLAT2D_PRESETS as readonly string[]).includes(value);
}

export function isFlat2dMode(value: string): value is Flat2dMode {
	return (FLAT2D_MODES as readonly string[]).includes(value);
}

export function unwrapSyncPayload(raw: unknown): RhythmSyncInput | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const candidate =
		obj.rhythm && typeof obj.rhythm === "object"
			? (obj.rhythm as Record<string, unknown>)
			: obj;
	if (!Array.isArray(candidate.kickOnsetsSec) || !Array.isArray(candidate.vocalEnvelope)) {
		return null;
	}
	return candidate as unknown as RhythmSyncInput;
}

function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

function buildDefaultSyncData(
	mode: Flat2dMode,
	fps: number,
	durationSec: number,
	bpm: number | null,
): RhythmSyncInput {
	const totalFrames = Math.max(1, Math.round(durationSec * fps));
	const third = round3(durationSec / 3);
	const twoThird = round3((durationSec * 2) / 3);

	const beatsSec: number[] = [];
	const downbeatsSec: number[] = [];
	const kickOnsetsSec: number[] = [];
	const snareOnsetsSec: number[] = [];

	if (mode === "music" && bpm && bpm > 0) {
		const step = 60 / bpm;
		let i = 0;
		for (let t = 0; t < durationSec; t += step) {
			const r = round3(t);
			beatsSec.push(r);
			if (i % 4 === 0) downbeatsSec.push(r);
			if (i % 2 === 0) kickOnsetsSec.push(r);
			else snareOnsetsSec.push(r);
			i++;
		}
	}

	const emphasisCuesSec =
		mode === "music"
			? []
			: [0.4, round3(third + 0.35), round3(twoThird + 0.35)].filter(t => t < durationSec);

	const toFrames = (arr: readonly number[]) =>
		arr.map(t => Math.min(totalFrames - 1, Math.max(0, Math.round(t * fps))));

	const vocalEnvelope = Array.from({ length: totalFrames }, (_, f) => {
		const sec = f / fps;
		if (mode === "music") {
			return round3(0.25 + 0.55 * Math.abs(Math.sin(sec * Math.PI * 2.2)));
		}
		const wave = Math.sin(sec * Math.PI * 5.2) * 0.5 + 0.5;
		const pause = sec % 2.8 > 2.4 ? 0.08 : 1;
		return round3(wave * 0.72 * pause);
	});

	return {
		version: 1,
		backend: "builtin-dsp",
		audioKind: mode === "music" ? "music" : "speech",
		fps,
		durationSec,
		totalFrames,
		bpm,
		beatsSec,
		beatFrames: toFrames(beatsSec),
		downbeatsSec,
		downbeatFrames: toFrames(downbeatsSec),
		kickOnsetsSec,
		kickOnsetFrames: toFrames(kickOnsetsSec),
		snareOnsetsSec,
		snareOnsetFrames: toFrames(snareOnsetsSec),
		sections: [
			{
				id: "s1",
				label: mode === "music" ? "intro" : "verse",
				startSec: 0,
				endSec: third,
				startFrame: 0,
				endFrame: Math.round(third * fps),
				energy: 0.48,
				paletteIndex: 0,
			},
			{
				id: "s2",
				label: mode === "music" ? "verse" : "pre",
				startSec: third,
				endSec: twoThird,
				startFrame: Math.round(third * fps),
				endFrame: Math.round(twoThird * fps),
				energy: 0.68,
				paletteIndex: 1,
			},
			{
				id: "s3",
				label: mode === "music" ? "drop" : "outro",
				startSec: twoThird,
				endSec: durationSec,
				startFrame: Math.round(twoThird * fps),
				endFrame: totalFrames,
				energy: mode === "music" ? 0.94 : 0.72,
				paletteIndex: mode === "music" ? 3 : 2,
			},
		],
		vocalEnvelope,
		lipSyncCues: [],
		emphasisCuesSec,
		emphasisCuesFrames: toFrames(emphasisCuesSec),
		speechSegments: mode === "music" ? [] : [{ startSec: 0, endSec: durationSec, startFrame: 0, endFrame: totalFrames }],
	};
}

function stageVariantForBriefScene(scene: BriefScenePlan, idx: number): string {
	if (scene.layout === "music-stage") {
		const musicStages = ["stripes", "parallax-city", "checkerboard", "editorial-grid"];
		return musicStages[idx % musicStages.length]!;
	}
	if (scene.layout === "split-compare") return "split-panel";
	if (scene.layout === "step-sequence") return "editorial-grid";
	if (scene.layout === "kinetic-quote") return "color-block";
	if (scene.layout === "visual-metaphor") return idx % 2 === 0 ? "parallax-sky" : "parallax-city";
	return "color-block";
}

function buildStoryboardFromBrief(opts: {
	brief: Flat2dBriefDoc;
	title: string;
	preset: Flat2dPreset;
	theme: Flat2dTheme;
	designSystemFile?: string;
	mode: Flat2dMode;
	platform: PlatformId;
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	audioFile?: string;
	hasSprite: boolean;
	spriteActions?: readonly string[];
	spriteDefaultAction?: string;
	placeholderSvg: boolean;
}) {
	const showCharacter = opts.hasSprite || opts.placeholderSvg;
	const actions = opts.spriteActions ?? [];
	const origDur = Math.max(0.1, opts.brief.durationSec);
	const durRatio = opts.durationSec / origDur;

	const scenes = opts.brief.scenes.map((bs, idx) => {
		const startSec = round3(bs.startSec * durRatio);
		const endSec = idx === opts.brief.scenes.length - 1 ? opts.durationSec : round3(bs.endSec * durRatio);
		const placement = showCharacter ? bs.characterPlacement : "none";
		const pickedAction =
			opts.hasSprite && actions.length > 0
				? pickAvailableAction(
						actions,
						opts.spriteDefaultAction,
						bs.characterAction ? [bs.characterAction, "idle", "talk", "explain", "drum"] : ["idle", "talk", "explain"],
					)
				: undefined;
		const cueAt = round3(Math.min(0.4, Math.max(0.15, (endSec - startSec) * 0.2)));
		return {
			id: bs.id,
			label: bs.label,
			mode: bs.mode,
			layout: bs.layout,
			startSec,
			endSec,
			paletteIndex: bs.paletteIndex,
			stageVariant: stageVariantForBriefScene(bs, idx),
			transitionIn: idx === 0 ? "cut" : bs.transitionIn,
			foregroundVariant: bs.foregroundVariant,
			headline: bs.headline,
			...(bs.subline ? { subline: bs.subline } : {}),
			...(bs.narration ? { narration: bs.narration } : {}),
			...(bs.compare ? { compare: bs.compare } : {}),
			...(bs.steps ? { steps: bs.steps } : {}),
			...(bs.statValue !== undefined
				? { callout: { badge: bs.label, statValue: bs.statValue, ...(bs.statUnit ? { statUnit: bs.statUnit } : {}) } }
				: {}),
			characterPlacement: placement,
			...(placement !== "none" ? { characterShot: bs.characterShot } : {}),
			...(pickedAction ? { characterAction: pickedAction } : {}),
			...(bs.layout === "music-stage" ? { cloneStack: idx === 2 ? 4 : idx === 1 ? 2 : 1 } : {}),
			cues: [{ atSec: cueAt, kind: bs.layout === "hero-stat" ? "callout" : bs.layout === "split-compare" ? "reveal" : "pop", label: `${bs.id}-cue` }],
		};
	});

	return {
		version: 1,
		title: opts.title,
		preset: opts.preset,
		theme: opts.theme,
		...(opts.designSystemFile ? { designSystemFile: opts.designSystemFile } : {}),
		mode: opts.mode,
		platform: opts.platform,
		width: opts.width,
		height: opts.height,
		fps: opts.fps,
		durationSec: opts.durationSec,
		...(opts.audioFile ? { audioFile: opts.audioFile } : {}),
		characterRenderer: opts.hasSprite ? "sprite-sheet" : "svg-rig",
		...(opts.hasSprite ? { spriteManifestFile: "sprite/manifest.json" } : {}),
		scenes,
	};
}

function buildDefaultStoryboard(opts: {
	title: string;
	preset: Flat2dPreset;
	theme: Flat2dTheme;
	designSystemFile?: string;
	mode: Flat2dMode;
	platform: PlatformId;
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	audioFile?: string;
	hasSprite: boolean;
	spriteActions?: readonly string[];
	spriteDefaultAction?: string;
	placeholderSvg: boolean;
}) {
	const third = round3(opts.durationSec / 3);
	const twoThird = round3((opts.durationSec * 2) / 3);
	const showCharacter = opts.hasSprite || opts.placeholderSvg;
	const place = (p: "center" | "host-left" | "host-right" | "none") => (showCharacter ? p : "none");
	const actions = opts.spriteActions ?? [];
	const actField = (preferred: readonly string[]) => {
		if (!opts.hasSprite || actions.length === 0) return {};
		const picked = pickAvailableAction(actions, opts.spriteDefaultAction, preferred);
		return picked ? { characterAction: picked } : {};
	};

	const scenes =
		opts.mode === "music"
			? [
					{
						id: "s1",
						label: "INTRO",
						mode: "music",
						layout: "music-stage",
						startSec: 0,
						endSec: third,
						paletteIndex: 0,
						stageVariant: "stripes",
						transitionIn: "cut",
						foregroundVariant: "none",
						headline: opts.title,
						characterPlacement: place("center"),
						characterShot: "full",
						...actField(["idle", "drum", "guitar", "dance"]),
						cloneStack: 1,
						cues: [{ atSec: 0.4, kind: "pop", label: "intro-pop" }],
					},
					{
						id: "s2",
						label: "VERSE",
						mode: "music",
						layout: "music-stage",
						startSec: third,
						endSec: twoThird,
						paletteIndex: 1,
						stageVariant: "parallax-city",
						transitionIn: "wipe-left",
						foregroundVariant: "stage-lights",
						headline: "RHYTHM ON TWOS",
						characterPlacement: place("center"),
						characterShot: "medium",
						...actField(["drum", "guitar", "dance", "walk", "idle"]),
						cloneStack: 2,
						cues: [{ atSec: 0.5, kind: "tilt", label: "verse-tilt" }],
					},
					{
						id: "s3",
						label: "DROP",
						mode: "music",
						layout: "music-stage",
						startSec: twoThird,
						endSec: opts.durationSec,
						paletteIndex: 3,
						flipPalette: true,
						stageVariant: "checkerboard",
						transitionIn: "color-blocks",
						foregroundVariant: "speed-bars",
						headline: "HIT THE BEAT",
						characterPlacement: place("center"),
						characterMode: "normal",
						characterShot: "closeup",
						...actField(["drum", "dance", "guitar", "idle"]),
						cloneStack: 4,
						cues: [
							{ atSec: 0.25, kind: "pop", label: "drop-hit" },
							{ atSec: round3(Math.max(0.6, (opts.durationSec - twoThird) * 0.5)), kind: "flip", label: "drop-flip" },
						],
					},
				]
			: opts.mode === "story"
				? [
						{
							id: "s1",
							label: "CHAPTER 01",
							mode: "story",
							layout: "visual-metaphor",
							startSec: 0,
							endSec: third,
							paletteIndex: 0,
							stageVariant: "parallax-sky",
							transitionIn: "cut",
							foregroundVariant: "botanical-edge",
							headline: opts.title,
							subline: "작은 아이디어에서 시작된 이야기",
							narration: "모든 변화는 한 장의 스케치에서 시작돼요.",
							characterPlacement: place("host-left"),
							characterShot: "full",
							...actField(["walk", "idle", "talk", "explain"]),
							cues: [{ atSec: 0.45, kind: "reveal", label: "open" }],
						},
						{
							id: "s2",
							label: "CHAPTER 02",
							mode: "story",
							layout: "kinetic-quote",
							startSec: third,
							endSec: twoThird,
							paletteIndex: 2,
							stageVariant: "color-block",
							transitionIn: "wipe-left",
							foregroundVariant: "none",
							headline: "결정적 전환점",
							subline: "실루엣과 색면 대비로 집중도를 높여요",
							narration: "순간을 멈추면 핵심 구조가 선명하게 보여요.",
							characterPlacement: place("center"),
							characterMode: "silhouette",
							characterShot: "silhouette-cut",
							...actField(["talk", "explain", "dance", "idle"]),
							cues: [{ atSec: 0.4, kind: "tilt", label: "turn" }],
						},
						{
							id: "s3",
							label: "CHAPTER 03",
							mode: "story",
							layout: "hero-stat",
							startSec: twoThird,
							endSec: opts.durationSec,
							paletteIndex: 1,
							stageVariant: "parallax-city",
							transitionIn: "color-blocks",
							foregroundVariant: "city-poles",
							headline: "다음 장면으로",
							subline: "12fps 스텝 캐릭터와 부드러운 카메라의 결합",
							narration: "이제 직접 나만의 이야기를 움직여 보세요.",
							characterPlacement: place("host-right"),
							characterShot: "closeup",
							...actField(["idle", "walk", "talk"]),
							cues: [{ atSec: 0.35, kind: "pop", label: "resolve" }],
						},
					]
				: [
						{
							id: "s1",
							label: "BRIEF 01",
							mode: "explainer",
							layout: "hero-stat",
							startSec: 0,
							endSec: third,
							paletteIndex: 0,
							stageVariant: "color-block",
							transitionIn: "cut",
							foregroundVariant: "studio-frame",
							headline: opts.title,
							subline: "3~4색 절제 팔레트와 리미티드 모션으로 핵심만 전달해요",
							callout: { badge: "KEY STAT", statValue: 12, statUnit: "fps step" },
							narration: "캐릭터는 12fps로 스텝을 밟고, 카메라는 부드럽게 움직여요.",
							characterPlacement: place("host-left"),
							characterShot: "full",
							...actField(["talk", "explain", "idle"]),
							cues: [{ atSec: 0.4, kind: "callout", label: "stat-pop" }],
						},
						{
							id: "s2",
							label: "BRIEF 02",
							mode: "explainer",
							layout: "split-compare",
							startSec: third,
							endSec: twoThird,
							paletteIndex: 1,
							stageVariant: "split-panel",
							transitionIn: "wipe-left",
							foregroundVariant: "none",
							headline: "PPT와 무엇이 다를까요?",
							compare: {
								leftLabel: "기존 슬라이드",
								leftValue: "불릿 텍스트 벽",
								rightLabel: "Flat 2D",
								rightValue: "에디토리얼 대비",
								verdict: "시선 집중",
							},
							narration: "복잡한 슬라이드 대신 도형과 색면의 대비로 시선을 잡아요.",
							characterPlacement: "none",
							cues: [{ atSec: 0.35, kind: "reveal", label: "compare-wipe" }],
						},
						{
							id: "s3",
							label: "BRIEF 03",
							mode: "explainer",
							layout: "step-sequence",
							startSec: twoThird,
							endSec: opts.durationSec,
							paletteIndex: 2,
							stageVariant: "editorial-grid",
							transitionIn: "color-blocks",
							foregroundVariant: "speed-bars",
							headline: "상용 제작 3단계",
							steps: [
								{ num: "01", label: "에셋 설계", detail: "일관된 화풍으로 캐릭터와 배경 준비" },
								{ num: "02", label: "다층 레이어 합성", detail: "배경·타이포·캐릭터·근경·질감 결합" },
								{ num: "03", label: "품질 점검 마감", detail: "장면별 균형과 리듬을 검수해 완성" },
							],
							narration: "정돈된 구도와 리듬으로 완성도를 높여요.",
							characterPlacement: place("host-right"),
							characterShot: "medium",
							...actField(["explain", "talk", "idle"]),
							cues: [
								{ atSec: 0.3, kind: "pop", label: "summary-pop" },
								{ atSec: round3(Math.max(0.5, (opts.durationSec - twoThird) * 0.55)), kind: "flip", label: "accent-flip" },
							],
						},
					];

	return {
		version: 1,
		title: opts.title,
		preset: opts.preset,
		theme: opts.theme,
		...(opts.designSystemFile ? { designSystemFile: opts.designSystemFile } : {}),
		mode: opts.mode,
		platform: opts.platform,
		width: opts.width,
		height: opts.height,
		fps: opts.fps,
		durationSec: opts.durationSec,
		...(opts.audioFile ? { audioFile: opts.audioFile } : {}),
		characterRenderer: opts.hasSprite ? "sprite-sheet" : "svg-rig",
		...(opts.hasSprite ? { spriteManifestFile: "sprite/manifest.json" } : {}),
		scenes,
	};
}

export function initFlat2dProject(
	outDir: string,
	opts: InitFlat2dOptions = {},
): InitFlat2dResult {
	const absDir = resolve(outDir);
	const storyboardPath = join(absDir, "storyboard.json");
	if (existsSync(storyboardPath) && !opts.force) {
		throw new Error(`이미 Flat 2D 프로젝트가 존재해요: ${storyboardPath} (덮어쓰려면 --force)`);
	}

	let loadedBrief: Flat2dBriefDoc | null = null;
	if (opts.briefPath) {
		const absBrief = resolve(opts.briefPath);
		if (!existsSync(absBrief)) {
			throw new Error(`--brief 파일을 찾을 수 없어요: ${absBrief}`);
		}
		loadedBrief = loadBriefDoc(absBrief);
		if (!loadedBrief) {
			throw new Error(`유효한 Flat 2D brief.json이 아니에요: ${absBrief}`);
		}
	}

	const preset: Flat2dPreset = opts.preset ?? loadedBrief?.preset ?? "flat-cel";
	const platform: PlatformId = opts.platform ?? loadedBrief?.platform ?? "youtube";
	if (!isPlatform(platform)) {
		throw new Error(`지원하지 않는 --platform 값이에요: ${platform}`);
	}
	const spec = getPlatformSpec(platform);

	let loadedSync: RhythmSyncInput | null = null;
	if (opts.syncPath) {
		const absSync = resolve(opts.syncPath);
		if (!existsSync(absSync)) {
			throw new Error(`--sync 파일을 찾을 수 없어요: ${absSync}`);
		}
		const parsed = JSON.parse(readFileSync(absSync, "utf8")) as unknown;
		loadedSync = unwrapSyncPayload(parsed);
		if (!loadedSync) {
			throw new Error(`유효한 RhythmSyncData JSON이 아니에요: ${absSync}`);
		}
	}

	const mode: Flat2dMode =
		opts.mode ??
		loadedBrief?.mode ??
		(loadedSync && (loadedSync.kickOnsetsSec.length > 0 || (loadedSync.bpm ?? 0) > 0)
			? "music"
			: "explainer");

	let designSystem: Flat2dDesignSystem | undefined;
	if (opts.designSystemPath) {
		designSystem = loadDesignSystemFile(opts.designSystemPath);
	} else if (loadedBrief?.designSystem) {
		designSystem = loadedBrief.designSystem;
	} else {
		designSystem = resolveDesignSystemFallback(opts.theme ?? loadedBrief?.theme, preset);
	}
	const theme: Flat2dTheme = opts.theme ?? designSystem.name;
	const designSystemFile = "design-system.json";

	const fps = opts.fps ?? loadedSync?.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0 || fps > 120) {
		throw new Error(`유효하지 않은 --fps 값이에요: ${fps}`);
	}
	const durationSec = opts.durationSec ?? loadedSync?.durationSec ?? loadedBrief?.durationSec ?? 12;
	if (!Number.isFinite(durationSec) || durationSec <= 0) {
		throw new Error(`유효하지 않은 --duration 값이에요: ${durationSec}`);
	}
	const bpm =
		opts.bpm !== undefined
			? opts.bpm
			: loadedSync?.bpm !== undefined
				? loadedSync.bpm
				: mode === "music"
					? 124
					: null;

	const title =
		opts.title?.trim() ||
		loadedBrief?.title ||
		(mode === "music" ? "RHYTHM STAGE" : mode === "story" ? "새 스토리 에피소드" : "핵심 개념 브리핑");

	const files: string[] = [];
	if (opts.briefPath && loadedBrief) {
		const dstBrief = join(absDir, "brief.json");
		mkdirSync(absDir, { recursive: true });
		copyFileSync(resolve(opts.briefPath), dstBrief);
		files.push(dstBrief);
	}
	const dstDs = join(absDir, "design-system.json");
	writeAtomic(dstDs, `${JSON.stringify(designSystem, null, 2)}\n`);
	files.push(dstDs);

	let audioFile: string | undefined;
	const resolvedAudioPath = opts.audioPath ?? (loadedBrief?.audioPath && existsSync(loadedBrief.audioPath) ? loadedBrief.audioPath : undefined);
	if (resolvedAudioPath) {
		const absAudio = resolve(resolvedAudioPath);
		if (!existsSync(absAudio)) {
			throw new Error(`--audio 파일을 찾을 수 없어요: ${absAudio}`);
		}
		const ext = extname(absAudio) || ".mp3";
		audioFile = `audio${ext}`;
		const dstAudio = join(absDir, "public", audioFile);
		mkdirSync(dirname(dstAudio), { recursive: true });
		copyFileSync(absAudio, dstAudio);
		files.push(dstAudio);
	}

	let hasSprite = false;
	let spriteActions: string[] = [];
	let spriteDefaultAction: string | undefined;
	if (opts.spriteManifestPath) {
		const { absManifest, manifest: manifestObj, sheetRel, absSheet } = loadSpriteManifestSafe(opts.spriteManifestPath);
		const dstManifest = join(absDir, "public", "sprite", "manifest.json");
		const dstSheet = join(absDir, "public", "sprite", "sprite-sheet.png");
		mkdirSync(dirname(dstManifest), { recursive: true });
		copyFileSync(absSheet, dstSheet);
		if (sheetRel !== "sprite-sheet.png") {
			writeAtomic(dstManifest, `${JSON.stringify({ ...manifestObj, spriteSheet: "sprite-sheet.png" }, null, 2)}\n`);
		} else {
			copyFileSync(absManifest, dstManifest);
		}
		files.push(dstManifest, dstSheet);
		hasSprite = true;
		if (manifestObj.actions && typeof manifestObj.actions === "object") {
			spriteActions = Object.keys(manifestObj.actions);
		}
		spriteDefaultAction = typeof manifestObj.defaultAction === "string" ? manifestObj.defaultAction : undefined;
	}

	const syncData = loadedSync ?? buildDefaultSyncData(mode, fps, durationSec, bpm);
	const placeholderSvg = !hasSprite && Boolean(opts.placeholderSvg);
	const storyboard = loadedBrief
		? buildStoryboardFromBrief({
				brief: loadedBrief,
				title,
				preset,
				theme,
				designSystemFile,
				mode,
				platform,
				width: spec.width,
				height: spec.height,
				fps,
				durationSec,
				audioFile,
				hasSprite,
				spriteActions,
				spriteDefaultAction,
				placeholderSvg,
			})
		: buildDefaultStoryboard({
				title,
				preset,
				theme,
				designSystemFile,
				mode,
				platform,
				width: spec.width,
				height: spec.height,
				fps,
				durationSec,
				audioFile,
				hasSprite,
				spriteActions,
				spriteDefaultAction,
				placeholderSvg,
			});

	const asciiSlug = title
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	const pkgSlug = /^[a-z0-9][a-z0-9_-]*$/.test(asciiSlug) ? asciiSlug : "flat2d-project";
	const textEntries: Array<[string, string]> = [
		["package.json", buildPackageJson(pkgSlug)],
		["tsconfig.json", buildTsconfigJson()],
		["remotion.config.ts", buildRemotionConfigTs()],
		["STYLE.md", buildStyleMd(preset, mode, title, theme, designSystem)],
		["storyboard.json", `${JSON.stringify(storyboard, null, 2)}\n`],
		["audio-sync.json", `${JSON.stringify(syncData, null, 2)}\n`],
		["src/index.ts", buildIndexTs()],
		["src/Root.tsx", buildRootTsx()],
		["src/Composition.tsx", buildCompositionTsx({ hasAudio: Boolean(audioFile), hasSprite })],
		["src/engine/types.ts", buildFlat2dTypesTs()],
		["src/engine/tokens.ts", buildFlat2dTokensTs(preset, theme, designSystem)],
		["src/engine/rhythm.ts", buildFlat2dRhythmTs()],
		["src/engine/layers/L1StageParallax.tsx", buildL1StageParallaxTsx()],
		["src/engine/layers/L2MidgroundType.tsx", buildL2MidgroundTypeTsx()],
		["src/engine/layers/L3Character.tsx", buildL3CharacterTsx()],
		["src/engine/layers/L4VirtualCamera.tsx", buildL4VirtualCameraTsx()],
		["src/engine/layers/L5TactileOverlay.tsx", buildL5TactileOverlayTsx()],
	];

	for (const [rel, content] of textEntries) {
		const target = join(absDir, rel);
		writeAtomic(target, content);
		files.push(target);
	}

	const seed = opts.seed ?? 42;
	const grainImg = generatePaperGrainTile(256, seed, {
		intensity: preset === "doodle" ? 0.62 : 0.48,
		warmth: preset === "doodle" ? 0.5 : 0.35,
		fibers: preset === "doodle" ? 120 : 72,
	});
	const halftoneImg = generateHalftoneTile(128, 12, { alpha: 0.26 });
	const grainPath = join(absDir, "public", "textures", "paper-grain-0.png");
	const halftonePath = join(absDir, "public", "textures", "halftone-0.png");
	writeAtomicBuffer(grainPath, encodePngRgba(grainImg.width, grainImg.height, grainImg.data));
	writeAtomicBuffer(halftonePath, encodePngRgba(halftoneImg.width, halftoneImg.height, halftoneImg.data));
	files.push(grainPath, halftonePath);

	const characterSummary = hasSprite ? "sprite-sheet" : placeholderSvg ? "placeholder-svg" : "none";
	const summaryLines = [
		`Flat 2D 프로젝트 생성 완료: ${absDir}`,
		`  designSystem=${designSystem.name} · preset=${preset} · mode=${mode} · platform=${platform} (${spec.width}x${spec.height} @ ${fps}fps, ${durationSec}s, bpm=${bpm ?? "none"}) · character=${characterSummary}${loadedBrief ? " · brief=상속" : ""}`,
		`  파일 ${files.length}개 생성 (사전 베이크 그레인/하프톤 PNG 타일 포함)`,
		`  다음 단계: 1) flat2d lint ${absDir}  2) flat2d qa ${absDir}`,
	];

	return {
		ok: true,
		outDir: absDir,
		preset,
		theme,
		designSystemName: designSystem.name,
		mode,
		platform,
		fps,
		durationSec,
		bpm,
		briefInherited: Boolean(loadedBrief),
		files,
		summaryLines,
	};
}
