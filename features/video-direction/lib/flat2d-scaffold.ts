import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { getPlatformSpec, isPlatform, type PlatformId } from "./catalog.ts";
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
import { writeAtomic, writeAtomicBuffer } from "./store.ts";
import type { RhythmSyncData } from "./sync-rhythm.ts";

export const FLAT2D_PRESETS = ["flat-cel", "doodle"] as const;
export const FLAT2D_MODES = ["explainer", "story", "music"] as const;
export const FLAT2D_PLATFORMS = ["youtube", "shorts", "reels", "square"] as const;

export type RhythmSyncInput = RhythmSyncData;

export type InitFlat2dOptions = {
	preset?: Flat2dPreset;
	mode?: Flat2dMode;
	platform?: PlatformId;
	fps?: number;
	durationSec?: number;
	bpm?: number;
	title?: string;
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
	mode: Flat2dMode;
	platform: PlatformId;
	fps: number;
	durationSec: number;
	bpm: number | null;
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

function pickAvailableAction(
	available: readonly string[],
	defaultAction: string | undefined,
	preferred: readonly string[],
): string | undefined {
	if (available.length === 0) return undefined;
	for (const p of preferred) {
		if (available.includes(p)) return p;
	}
	if (defaultAction && available.includes(defaultAction)) return defaultAction;
	return available[0];
}

function buildDefaultStoryboard(opts: {
	title: string;
	preset: Flat2dPreset;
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
						startSec: 0,
						endSec: third,
						paletteIndex: 0,
						stageVariant: "stripes",
						headline: opts.title,
						characterPlacement: place("center"),
						...actField(["idle", "drum", "guitar", "dance"]),
						cloneStack: 1,
						cues: [{ atSec: 0.4, kind: "pop", label: "intro-pop" }],
					},
					{
						id: "s2",
						label: "VERSE",
						mode: "music",
						startSec: third,
						endSec: twoThird,
						paletteIndex: 1,
						stageVariant: "parallax-city",
						headline: "RHYTHM ON TWOS",
						characterPlacement: place("center"),
						...actField(["drum", "guitar", "dance", "walk", "idle"]),
						cloneStack: 2,
						cues: [{ atSec: 0.5, kind: "tilt", label: "verse-tilt" }],
					},
					{
						id: "s3",
						label: "DROP",
						mode: "music",
						startSec: twoThird,
						endSec: opts.durationSec,
						paletteIndex: 3,
						flipPalette: true,
						stageVariant: "checkerboard",
						headline: "HIT THE BEAT",
						characterPlacement: place("center"),
						characterMode: "normal",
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
							startSec: 0,
							endSec: third,
							paletteIndex: 0,
							stageVariant: "parallax-sky",
							headline: opts.title,
							subline: "작은 아이디어에서 시작된 이야기",
							narration: "모든 변화는 한 장의 스케치에서 시작돼요.",
							characterPlacement: place("host-left"),
							...actField(["walk", "idle", "talk", "explain"]),
							cues: [{ atSec: 0.45, kind: "reveal", label: "open" }],
						},
						{
							id: "s2",
							label: "CHAPTER 02",
							mode: "story",
							startSec: third,
							endSec: twoThird,
							paletteIndex: 2,
							stageVariant: "color-block",
							headline: "결정적 전환점",
							subline: "실루엣과 색면 대비로 집중도를 높여요",
							narration: "순간을 멈추면 핵심 구조가 선명하게 보여요.",
							characterPlacement: place("center"),
							characterMode: "silhouette",
							...actField(["talk", "explain", "dance", "idle"]),
							cues: [{ atSec: 0.4, kind: "tilt", label: "turn" }],
						},
						{
							id: "s3",
							label: "CHAPTER 03",
							mode: "story",
							startSec: twoThird,
							endSec: opts.durationSec,
							paletteIndex: 1,
							stageVariant: "parallax-city",
							headline: "다음 장면으로",
							subline: "12fps 스텝 캐릭터와 부드러운 카메라의 결합",
							narration: "이제 직접 나만의 이야기를 움직여 보세요.",
							characterPlacement: place("host-right"),
							...actField(["idle", "walk", "talk"]),
							cues: [{ atSec: 0.35, kind: "pop", label: "resolve" }],
						},
					]
				: [
						{
							id: "s1",
							label: "BRIEF 01",
							mode: "explainer",
							startSec: 0,
							endSec: third,
							paletteIndex: 0,
							stageVariant: "color-block",
							headline: opts.title,
							subline: "3~4색 절제 팔레트와 리미티드 모션으로 핵심만 전달해요",
							callout: { badge: "KEY STAT", statValue: 12, statUnit: "fps step" },
							narration: "캐릭터는 12fps로 스텝을 밟고, 카메라는 부드럽게 움직여요.",
							characterPlacement: place("host-left"),
							...actField(["talk", "explain", "idle"]),
							cues: [{ atSec: 0.4, kind: "callout", label: "stat-pop" }],
						},
						{
							id: "s2",
							label: "BRIEF 02",
							mode: "explainer",
							startSec: third,
							endSec: twoThird,
							paletteIndex: 1,
							stageVariant: "editorial-grid",
							headline: "핵심 원리 3가지",
							callout: {
								badge: "ARCHITECTURE",
								bullets: [
									"원시 Hex 없이 ColorToken 팔레트만 사용",
									"5-Layer Z-depth 샌드위치 합성",
									"사전 베이크 종이 그레인 텍스처",
								],
							},
							narration: "복잡한 슬라이드 대신 도형과 타이포의 대비로 시선을 잡아요.",
							characterPlacement: "none",
							cues: [{ atSec: 0.35, kind: "reveal", label: "bullets" }],
						},
						{
							id: "s3",
							label: "BRIEF 03",
							mode: "explainer",
							startSec: twoThird,
							endSec: opts.durationSec,
							paletteIndex: 2,
							stageVariant: "split-panel",
							headline: "지금 바로 적용해요",
							subline: "설명·스토리·음악 어디서나 같은 엔진으로 완성",
							callout: { badge: "SUMMARY", stat: "READY" },
							narration: "정적 린트와 3프레임 QA로 품질을 바로 확인해요.",
							characterPlacement: place("host-right"),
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

	const preset: Flat2dPreset = opts.preset ?? "flat-cel";
	const platform: PlatformId = opts.platform ?? "youtube";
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
		(loadedSync && (loadedSync.kickOnsetsSec.length > 0 || (loadedSync.bpm ?? 0) > 0)
			? "music"
			: "explainer");

	const fps = opts.fps ?? loadedSync?.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0 || fps > 120) {
		throw new Error(`유효하지 않은 --fps 값이에요: ${fps}`);
	}
	const durationSec = opts.durationSec ?? loadedSync?.durationSec ?? 12;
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
		(mode === "music" ? "FLAT 2D RHYTHM" : mode === "story" ? "새 스토리 에피소드" : "핵심 개념 브리핑");

	const files: string[] = [];
	let audioFile: string | undefined;
	if (opts.audioPath) {
		const absAudio = resolve(opts.audioPath);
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
		const absManifest = resolve(opts.spriteManifestPath);
		if (!existsSync(absManifest)) {
			throw new Error(`--sprite manifest를 찾을 수 없어요: ${absManifest}`);
		}
		const manifestObj = JSON.parse(readFileSync(absManifest, "utf8")) as {
			spriteSheet?: string;
			defaultAction?: string;
			actions?: Record<string, unknown>;
		};
		const sheetRel = manifestObj.spriteSheet ?? "sprite-sheet.png";
		const absSheet = resolve(dirname(absManifest), sheetRel);
		if (!existsSync(absSheet)) {
			throw new Error(`스프라이트 시트 PNG를 찾을 수 없어요: ${absSheet}`);
		}
		const dstManifest = join(absDir, "public", "sprite", "manifest.json");
		const dstSheet = join(absDir, "public", "sprite", "sprite-sheet.png");
		mkdirSync(dirname(dstManifest), { recursive: true });
		copyFileSync(absManifest, dstManifest);
		copyFileSync(absSheet, dstSheet);
		files.push(dstManifest, dstSheet);
		hasSprite = true;
		if (manifestObj.actions && typeof manifestObj.actions === "object") {
			spriteActions = Object.keys(manifestObj.actions);
		}
		spriteDefaultAction = manifestObj.defaultAction;
	}

	const syncData = loadedSync ?? buildDefaultSyncData(mode, fps, durationSec, bpm);
	const placeholderSvg = !hasSprite && Boolean(opts.placeholderSvg);
	const storyboard = buildDefaultStoryboard({
		title,
		preset,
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
		["STYLE.md", buildStyleMd(preset, mode, title)],
		["storyboard.json", `${JSON.stringify(storyboard, null, 2)}\n`],
		["audio-sync.json", `${JSON.stringify(syncData, null, 2)}\n`],
		["src/index.ts", buildIndexTs()],
		["src/Root.tsx", buildRootTsx()],
		["src/Composition.tsx", buildCompositionTsx({ hasAudio: Boolean(audioFile), hasSprite })],
		["src/engine/types.ts", buildFlat2dTypesTs()],
		["src/engine/tokens.ts", buildFlat2dTokensTs(preset)],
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
		intensity: preset === "doodle" ? 0.68 : 0.52,
		warmth: preset === "doodle" ? 0.5 : 0.35,
		fibers: preset === "doodle" ? 130 : 80,
	});
	const halftoneImg = generateHalftoneTile(128, 12, { alpha: 0.3 });
	const grainPath = join(absDir, "public", "textures", "paper-grain-0.png");
	const halftonePath = join(absDir, "public", "textures", "halftone-0.png");
	writeAtomicBuffer(grainPath, encodePngRgba(grainImg.width, grainImg.height, grainImg.data));
	writeAtomicBuffer(halftonePath, encodePngRgba(halftoneImg.width, halftoneImg.height, halftoneImg.data));
	files.push(grainPath, halftonePath);

	const characterSummary = hasSprite ? "sprite-sheet" : placeholderSvg ? "placeholder-svg" : "none";
	const summaryLines = [
		`Flat 2D 프로젝트 생성 완료: ${absDir}`,
		`  preset=${preset} · mode=${mode} · platform=${platform} (${spec.width}x${spec.height} @ ${fps}fps, ${durationSec}s, bpm=${bpm ?? "none"}) · character=${characterSummary}`,
		`  파일 ${files.length}개 생성 (사전 베이크 그레인/하프톤 PNG 타일 포함)`,
		`  다음 단계: 1) flat2d lint ${absDir}  2) flat2d qa ${absDir}`,
	];

	return {
		ok: true,
		outDir: absDir,
		preset,
		mode,
		platform,
		fps,
		durationSec,
		bpm,
		files,
		summaryLines,
	};
}
