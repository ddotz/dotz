import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bgSafeZoneForScene, loadBriefDoc, type BriefScenePlan } from "./flat2d-brief.ts";
import { encodePngRgba, type PngImage } from "./flat2d-png.ts";
import {
	ANTI_CLIPART_GUARD,
	buildDesignSystemWorldLockPrompt,
	getThemeSpec,
	loadDesignSystemFile,
	type Flat2dDesignSystem,
	type Flat2dTheme,
} from "./flat2d-themes.ts";
import {
	applyChromaKnockout,
	computeAlphaBox,
	cropImage,
	decodeImageRgbaFile,
	resampleBilinearPremul,
} from "./sprite-imaging.ts";
import type { FlowSupportedAspect } from "./sprite-plan.ts";
import { writeAtomic, writeAtomicBuffer } from "./store.ts";

export const FLAT2D_ASSET_KINDS = ["bg", "prop", "fg"] as const;
export type Flat2dAssetKind = (typeof FLAT2D_ASSET_KINDS)[number];

export const FLAT2D_ASSET_PLACEMENTS = ["left", "right", "center", "top-right", "bottom-left"] as const;
export type Flat2dAssetPlacement = (typeof FLAT2D_ASSET_PLACEMENTS)[number];

export const FLAT2D_ASSET_ENTRANCES = ["pop", "slide-up", "slide-left", "bounce", "none"] as const;
export type Flat2dAssetEntrance = (typeof FLAT2D_ASSET_ENTRANCES)[number];

export const FLAT2D_ASSET_MOTIONS = ["float", "bob", "pulse", "parallax-slow", "parallax-fast", "none"] as const;
export type Flat2dAssetMotion = (typeof FLAT2D_ASSET_MOTIONS)[number];

export function isFlat2dAssetKind(value: string): value is Flat2dAssetKind {
	return (FLAT2D_ASSET_KINDS as readonly string[]).includes(value);
}

export function isFlat2dAssetPlacement(value: string): value is Flat2dAssetPlacement {
	return (FLAT2D_ASSET_PLACEMENTS as readonly string[]).includes(value);
}

export function isFlat2dAssetEntrance(value: string): value is Flat2dAssetEntrance {
	return (FLAT2D_ASSET_ENTRANCES as readonly string[]).includes(value);
}

export function isFlat2dAssetMotion(value: string): value is Flat2dAssetMotion {
	return (FLAT2D_ASSET_MOTIONS as readonly string[]).includes(value);
}

const PALETTE_PROMPT_HINTS: Record<"flat-cel" | "doodle", readonly string[]> = {
	"flat-cel": [
		"warm cream paper background, cobalt blue, vermilion red, golden yellow, dark charcoal ink",
		"soft mint paper background, deep navy, tangerine orange, butter yellow, dark navy ink",
		"sunlit sand background, forest teal, berry magenta, cobalt blue, deep plum ink",
		"charcoal stage background, electric lime, coral red, cyan highlight, warm cream ink",
	],
	doodle: [
		"sketch cream notebook background, marker blue, red pen accent, yellow highlighter, dark ink",
		"kraft paper background, ink green, warm orange, muted gold, dark forest ink",
		"warm grid paper background, royal violet, coral marker, teal accent, deep ink",
		"slate chalkboard background, warm mint chalk, coral orange, amber yellow, chalk cream ink",
	],
};

const FLOW_ASPECT_TABLE: ReadonlyArray<{ label: FlowSupportedAspect; value: number }> = [
	{ label: "1:1", value: 1 },
	{ label: "4:3", value: 4 / 3 },
	{ label: "16:9", value: 16 / 9 },
	{ label: "3:4", value: 3 / 4 },
	{ label: "9:16", value: 9 / 16 },
];

type StoryboardSceneLike = {
	id: string;
	label?: string;
	mode?: string;
	headline?: string;
	paletteIndex?: number;
	layout?: string;
	characterPlacement?: string;
	characterAction?: string;
	foregroundVariant?: string;
	bgLayers?: Array<{ file: string; depth?: "far" | "mid"; parallaxSpeed?: number; opacity?: number }>;
	propAssets?: Array<{
		id: string;
		file: string;
		placement?: Flat2dAssetPlacement;
		entrance?: Flat2dAssetEntrance;
		motion?: "float" | "bob" | "pulse" | "none";
		scale?: number;
		behindCharacter?: boolean;
	}>;
	foregroundLayers?: Array<{ file: string; parallaxSpeed?: number; side?: "left" | "right" | "full"; opacity?: number }>;
};

type StoryboardAssetRecord = {
	id: string;
	kind: Flat2dAssetKind;
	file: string;
	width: number;
	height: number;
	placement?: Flat2dAssetPlacement;
	entrance?: Flat2dAssetEntrance;
	motion?: Flat2dAssetMotion;
	scale?: number;
	parallaxSpeed?: number;
};

type StoryboardLike = {
	title?: string;
	preset?: "flat-cel" | "doodle";
	mode?: string;
	width?: number;
	height?: number;
	characterRenderer?: string;
	spriteManifestFile?: string;
	assets?: StoryboardAssetRecord[];
	scenes: StoryboardSceneLike[];
};

export type AssetPlanOptions = {
	sceneId?: string;
	kind?: Flat2dAssetKind;
	subject?: string;
	style?: "flat-cel" | "doodle";
	paletteIndex?: number;
	briefPath?: string;
};

export type AssetChecklistScene = {
	sceneId: string;
	label: string;
	mode: string;
	layout: string;
	headline: string;
	missing: Array<{ kind: "character" | Flat2dAssetKind; reason: string; command: string }>;
};

export type AssetPlanResult = {
	ok: true;
	projectDir: string;
	mode: "targeted" | "checklist";
	style: "flat-cel" | "doodle";
	kind?: Flat2dAssetKind;
	sceneId?: string;
	aspect?: FlowSupportedAspect;
	worldStyleLockApplied?: string | null;
	prompt?: string;
	flowCommand?: string;
	assetAddCommand?: string;
	hasCharacterSprite: boolean;
	checklist?: AssetChecklistScene[];
	summaryLines: string[];
};

export type AssetAddOptions = {
	kind: Flat2dAssetKind;
	id: string;
	sceneId?: string;
	chromaBg?: string;
	chromaTolerance?: number;
	alphaThreshold?: number;
	placement?: Flat2dAssetPlacement;
	entrance?: Flat2dAssetEntrance;
	motion?: Flat2dAssetMotion;
	scale?: number;
	maxDim?: number;
	parallaxSpeed?: number;
	side?: "left" | "right" | "full";
	depth?: "far" | "mid";
	opacity?: number;
	behindCharacter?: boolean;
};

export type AssetAddResult = {
	ok: true;
	projectDir: string;
	kind: Flat2dAssetKind;
	id: string;
	outPath: string;
	relPath: string;
	origWidth: number;
	origHeight: number;
	width: number;
	height: number;
	resized: boolean;
	cropped: boolean;
	chromaBg: string;
	boundSceneId: string | null;
	suggestedSceneId: string | null;
	summaryLines: string[];
};

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function loadStoryboard(projectDir: string): { absDir: string; sbPath: string; doc: StoryboardLike } {
	const absDir = resolve(projectDir);
	const sbPath = join(absDir, "storyboard.json");
	if (!existsSync(sbPath)) {
		throw new Error(`storyboard.json을 찾을 수 없어요: ${sbPath}`);
	}
	const doc = JSON.parse(readFileSync(sbPath, "utf8")) as StoryboardLike;
	if (!doc || !Array.isArray(doc.scenes)) {
		throw new Error(`유효하지 않은 storyboard.json 형식이에요: ${sbPath}`);
	}
	return { absDir, sbPath, doc };
}

export function pickClosestFlowAspect(width: number, height: number): FlowSupportedAspect {
	const ratio = width > 0 && height > 0 ? width / height : 16 / 9;
	let best = FLOW_ASPECT_TABLE[0]!;
	let bestDiff = Math.abs(Math.log(ratio / best.value));
	for (const candidate of FLOW_ASPECT_TABLE) {
		const diff = Math.abs(Math.log(ratio / candidate.value));
		if (diff < bestDiff) {
			best = candidate;
			bestDiff = diff;
		}
	}
	return best.label;
}

export function downscaleToMaxDim(img: PngImage, maxDim: number): { img: PngImage; resized: boolean } {
	const safeMax = Math.max(32, Math.round(maxDim));
	const longest = Math.max(img.width, img.height);
	if (longest <= safeMax) return { img, resized: false };
	const ratio = safeMax / longest;
	const dstW = Math.max(1, Math.round(img.width * ratio));
	const dstH = Math.max(1, Math.round(img.height * ratio));
	return { img: resampleBilinearPremul(img, dstW, dstH), resized: true };
}

function buildAssetPrompt(opts: {
	kind: Flat2dAssetKind;
	subject: string;
	style: "flat-cel" | "doodle";
	theme?: Flat2dTheme;
	designSystem?: Flat2dDesignSystem;
	paletteIndex: number;
	scene?: StoryboardSceneLike;
	worldStyleLockDna?: string | null;
}): { prompt: string; aspect: FlowSupportedAspect; transparent: boolean } {
	const ds = opts.designSystem;
	const themeSpec = !ds && opts.theme ? getThemeSpec(opts.theme) : undefined;
	const paletteList = themeSpec ? themeSpec.paletteToneDesc : PALETTE_PROMPT_HINTS[opts.style];
	const paletteHint = ds
		? `bg ${ds.palette.bg}, surface ${ds.palette.surface}, ink ${ds.palette.ink}, accent ${ds.palette.accent}, alt ${ds.palette.accentAlt}, highlight ${ds.palette.highlight}`
		: paletteList[Math.abs(Math.floor(opts.paletteIndex)) % paletteList.length]!;
	const styleDesc = ds
		? `${ds.worldStyleLock || `editorial flat 2D (${ds.craft.stageMotif})`}; ${ds.craft.strokeWidthPx}px ink outline; minimal 2-tone flat cel shading`
		: themeSpec
			? `${themeSpec.surfaceTexture}; ${themeSpec.lineWeight}; minimal 2-tone flat cel shading`
			: opts.style === "doodle"
				? "indie Korean editorial ink doodle illustration, refined warm espresso/charcoal outline, muted matte solid color fills, subtle risograph print charm, minimal 2-tone flat shading, zero gradients, zero 3D"
				: "stylish indie flat 2D cel animation studio illustration, refined deep charcoal ink outline, curated low-saturation solid color blocks, editorial risograph palette, minimal 2-tone cel shading, zero gradients, zero 3D";
	const antiGuard = ds && ds.antiSlopNegatives.length > 0 ? ds.antiSlopNegatives.join(", ") : ANTI_CLIPART_GUARD;
	const sceneCue = opts.scene?.headline ? ` Theme context: "${opts.scene.headline}" (${opts.scene.mode ?? "explainer"} scene).` : "";
	const lockPrefix = opts.worldStyleLockDna ? [opts.worldStyleLockDna] : [];

	if (opts.kind === "bg") {
		const layout = (opts.scene?.layout ?? (opts.scene?.mode === "music" ? "music-stage" : "hero-stat")) as BriefScenePlan["layout"];
		const placement = (opts.scene?.characterPlacement ?? "none") as BriefScenePlan["characterPlacement"];
		const safeZone = bgSafeZoneForScene(layout, placement);
		return {
			transparent: false,
			aspect: "16:9",
			prompt: [
				...lockPrefix,
				`Wide flat 2D graphic background stage depicting ${opts.subject}.`,
				`Style: ${styleDesc}. Palette: ${paletteHint}.${sceneCue}`,
				safeZone,
				"Layered simplified silhouettes and geometric color planes for smooth 2D parallax depth.",
				`${antiGuard}, NO characters, NO people, NO text, NO letters, NO numbers, NO UI cards, NO watermarks.`,
			].join(" "),
		};
	}

	if (opts.kind === "fg") {
		return {
			transparent: true,
			aspect: "1:1",
			prompt: [
				...lockPrefix,
				`Flat 2D foreground framing silhouette elements: ${opts.subject}.`,
				`Style: ${styleDesc}. Dark ink dominant flat silhouette with subtle accent trim matching palette (${paletteHint}).${sceneCue}`,
				"Keep the center 70% of the canvas COMPLETELY EMPTY and uniform chroma green (#00FF00) so foreground silhouettes sit strictly along the left, right, top, or bottom outer edges.",
				"Uniform solid chroma green (#00FF00) background with zero gradients and zero cast shadows.",
				"NO text, NO numbers, NO borders, NO panel boxes, NO watermarks.",
			].join(" "),
		};
	}

	return {
		transparent: true,
		aspect: "1:1",
		prompt: [
			...lockPrefix,
			`Single centered iconic flat 2D editorial prop object: ${opts.subject}.`,
			`Style: ${styleDesc}. Refined dark ink outline matching the character sprites. Palette: ${paletteHint}.${sceneCue}`,
			"Centered single object with generous empty margin around every edge on a completely flat uniform solid chroma green (#00FF00) background, zero gradients, zero floor shadows, zero cast shadows, zero green color on the object itself.",
			`${antiGuard}, NO text, NO letters, NO labels, NO numbers, NO speech bubbles, NO watermarks, NO extra clutter.`,
		].join(" "),
	};
}

function defaultIdFromSubject(kind: Flat2dAssetKind, subject: string, sceneId?: string): string {
	const slug = subject
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 24);
	return [sceneId, kind, slug || "asset"].filter(Boolean).join("-");
}

export function planFlat2dAssets(projectDir: string, opts: AssetPlanOptions = {}): AssetPlanResult {
	const { absDir, doc } = loadStoryboard(projectDir);
	const autoBriefPath = join(absDir, "brief.json");
	const autoDsPath = join(absDir, "design-system.json");
	const brief = opts.briefPath ? loadBriefDoc(opts.briefPath) : existsSync(autoBriefPath) ? loadBriefDoc(autoBriefPath) : null;
	const projectDs = existsSync(autoDsPath)
		? (() => {
				try {
					return loadDesignSystemFile(autoDsPath);
				} catch {
					return undefined;
				}
			})()
		: brief?.designSystem;
	const worldStyleLockApplied =
		brief?.worldStyleLock.dnaPrompt ??
		(projectDs ? buildDesignSystemWorldLockPrompt(projectDs, opts.paletteIndex ?? 0) : null);
	const style: "flat-cel" | "doodle" = opts.style ?? brief?.preset ?? (doc.preset === "doodle" ? "doodle" : "flat-cel");
	const hasCharacterSprite =
		doc.characterRenderer === "sprite-sheet" &&
		Boolean(doc.spriteManifestFile && existsSync(join(absDir, "public", doc.spriteManifestFile)));

	const scene = opts.sceneId ? doc.scenes.find(s => s.id === opts.sceneId) : undefined;
	if (opts.sceneId && !scene) {
		throw new Error(`씬을 찾을 수 없어요: "${opts.sceneId}"`);
	}

	if (opts.subject && opts.subject.trim()) {
		const kind: Flat2dAssetKind = opts.kind ?? "prop";
		const paletteIndex = opts.paletteIndex ?? scene?.paletteIndex ?? brief?.worldStyleLock.paletteIndex ?? 0;
		const built = buildAssetPrompt({
			kind,
			subject: opts.subject.trim(),
			style,
			theme: brief?.theme,
			designSystem: projectDs,
			paletteIndex,
			scene,
			worldStyleLockDna: worldStyleLockApplied,
		});
		const aspect: FlowSupportedAspect =
			kind === "bg" && doc.width && doc.height ? pickClosestFlowAspect(doc.width, doc.height) : built.aspect;
		const assetId = defaultIdFromSubject(kind, opts.subject.trim(), scene?.id);
		const flowParts = [
			"bun features/flow-studio/bin/flow.ts generate --kind image",
			`--title ${shellQuote(`플랫 2D ${kind} ${assetId}`)}`,
			`--aspect ${aspect}`,
			"--raw",
			...(built.transparent ? ["--transparent"] : []),
			`--prompt ${shellQuote(built.prompt)}`,
			"--json",
		];
		const flowCommand = flowParts.join(" ");
		const addParts = [
			`bun features/video-direction/bin/video.ts flat2d asset add ${shellQuote(absDir)} <flow-output.png>`,
			`--kind ${kind}`,
			`--id ${assetId}`,
			...(scene ? [`--scene ${scene.id}`] : []),
			...(kind === "bg" ? ["--chroma-bg none", "--max-dim 1920"] : ["--chroma-bg auto", "--max-dim 1024"]),
			...(kind === "prop" ? ["--placement right", "--entrance pop", "--motion float"] : []),
			...(kind === "fg" ? ["--parallax-speed 1.7"] : []),
			"--json",
		];
		const assetAddCommand = addParts.join(" ");
		return {
			ok: true,
			projectDir: absDir,
			mode: "targeted",
			style,
			kind,
			sceneId: scene?.id,
			aspect,
			worldStyleLockApplied,
			prompt: built.prompt,
			flowCommand,
			assetAddCommand,
			hasCharacterSprite,
			summaryLines: [
				`Flat 2D 에셋 플랜: kind=${kind}${scene ? ` · scene=${scene.id}` : ""} · style=${style} · aspect=${aspect}${worldStyleLockApplied ? " · worldStyleLock=적용" : ""}`,
				`  [prompt] ${built.prompt}`,
				`  [flow] ${flowCommand}`,
				`  [add] ${assetAddCommand}`,
			],
		};
	}

	const targetScenes = scene ? [scene] : doc.scenes;
	const checklist: AssetChecklistScene[] = targetScenes.map(s => {
		const missing: AssetChecklistScene["missing"] = [];
		const needsCharacter = s.characterPlacement && s.characterPlacement !== "none";
		if (needsCharacter && !hasCharacterSprite) {
			missing.push({
				kind: "character",
				reason: "Flow 캐릭터 스프라이트 미연결",
				command: `bun features/video-direction/bin/video.ts sprite plan ${s.characterAction ?? (s.mode === "music" ? "drum" : "talk")} --style ${style} --json`,
			});
		}
		if (!s.bgLayers || s.bgLayers.length === 0) {
			missing.push({
				kind: "bg",
				reason: "Flow 배경 레이어 미등록 (프로시저럴 무대 사용 중)",
				command: `bun features/video-direction/bin/video.ts flat2d asset plan ${shellQuote(absDir)} --scene ${s.id} --kind bg --subject "${s.headline ?? s.id} background" --style ${style} --json`,
			});
		}
		if (!s.propAssets || s.propAssets.length === 0) {
			missing.push({
				kind: "prop",
				reason: "설명·은유 소품 PNG 미등록",
				command: `bun features/video-direction/bin/video.ts flat2d asset plan ${shellQuote(absDir)} --scene ${s.id} --kind prop --subject "${s.headline ?? s.id} icon prop" --style ${style} --json`,
			});
		}
		if (s.foregroundVariant && s.foregroundVariant !== "none" && (!s.foregroundLayers || s.foregroundLayers.length === 0)) {
			missing.push({
				kind: "fg",
				reason: `근경("${s.foregroundVariant}") 패럴랙스/실루엣 레이어 미등록`,
				command: `bun features/video-direction/bin/video.ts flat2d asset plan ${shellQuote(absDir)} --scene ${s.id} --kind fg --subject "${s.foregroundVariant} edge silhouette frame" --style ${style} --json`,
			});
		}
		return {
			sceneId: s.id,
			label: s.label ?? s.id,
			mode: s.mode ?? doc.mode ?? "explainer",
			layout: s.layout ?? (s.mode === "music" ? "music-stage" : "hero-stat"),
			headline: s.headline ?? "",
			missing,
		};
	});

	const totalMissing = checklist.reduce((sum, item) => sum + item.missing.length, 0);
	const summaryLines = [
		`Flat 2D 제작 에셋 체크리스트: ${absDir} (style=${style}, 캐릭터 스프라이트=${hasCharacterSprite ? "연결됨" : "미연결"}, 누락 항목=${totalMissing}건)`,
		...checklist.flatMap(item => [
			`  [${item.sceneId}] ${item.label} (${item.mode} · ${item.layout}) — 누락 ${item.missing.length}건`,
			...item.missing.map(m => `    - (${m.kind}) ${m.reason}\n      → ${m.command}`),
		]),
	];

	return {
		ok: true,
		projectDir: absDir,
		mode: "checklist",
		style,
		sceneId: scene?.id,
		hasCharacterSprite,
		checklist,
		summaryLines,
	};
}

function addTransparentMargin(img: PngImage, pad: number): PngImage {
	if (pad <= 0) return img;
	const outW = img.width + pad * 2;
	const outH = img.height + pad * 2;
	const data = new Uint8Array(outW * outH * 4);
	for (let y = 0; y < img.height; y++) {
		const srcStart = y * img.width * 4;
		const dstStart = ((y + pad) * outW + pad) * 4;
		data.set(img.data.subarray(srcStart, srcStart + img.width * 4), dstStart);
	}
	return { width: outW, height: outH, data };
}

export function addFlat2dAsset(
	projectDir: string,
	inputPath: string,
	opts: AssetAddOptions,
): AssetAddResult {
	const { absDir, sbPath, doc } = loadStoryboard(projectDir);
	const absInput = resolve(inputPath);
	if (!existsSync(absInput)) {
		throw new Error(`입력 이미지 파일을 찾을 수 없어요: ${absInput}`);
	}
	const assetId = opts.id.trim();
	if (!assetId || !/^[a-zA-Z0-9_-]+$/.test(assetId)) {
		throw new Error(`유효하지 않은 --id 값이에요: "${opts.id}" (영문/숫자/_/- 사용)`);
	}
	const kind = opts.kind;
	const defaultChroma = kind === "bg" ? "none" : "auto";
	const chromaBg = opts.chromaBg ?? defaultChroma;
	const chromaTolerance = Math.max(1, Math.min(200, opts.chromaTolerance ?? 38));
	const alphaThreshold = Math.max(1, Math.min(254, Math.round(opts.alphaThreshold ?? 12)));
	const defaultMaxDim = kind === "bg" ? 1920 : 1024;
	const maxDim = Math.max(32, Math.round(opts.maxDim ?? defaultMaxDim));

	const rawImg = decodeImageRgbaFile(absInput);
	const origWidth = rawImg.width;
	const origHeight = rawImg.height;

	let working = chromaBg !== "none" ? applyChromaKnockout(rawImg, chromaBg, chromaTolerance) : rawImg;
	let cropped = false;
	if (kind === "prop" || kind === "fg") {
		const box = computeAlphaBox(working, alphaThreshold);
		if (!box) {
			throw new Error(`에셋 이미지가 완전히 투명해요 (alpha-threshold=${alphaThreshold}): ${absInput}`);
		}
		if (box.width < working.width || box.height < working.height) {
			const trimmed = cropImage(working, box.minX, box.minY, box.width, box.height);
			working = addTransparentMargin(trimmed, 2);
			cropped = true;
		}
	}

	const scaled = downscaleToMaxDim(working, maxDim);
	working = scaled.img;

	const relPath = `assets/${kind}/${assetId}.png`;
	const outPath = join(absDir, "public", relPath);
	writeAtomicBuffer(outPath, encodePngRgba(working.width, working.height, working.data));

	const regEntry: StoryboardAssetRecord = {
		id: assetId,
		kind,
		file: relPath,
		width: working.width,
		height: working.height,
		...(opts.placement ? { placement: opts.placement } : {}),
		...(opts.entrance ? { entrance: opts.entrance } : {}),
		...(opts.motion ? { motion: opts.motion } : {}),
		...(opts.scale !== undefined ? { scale: opts.scale } : {}),
		...(opts.parallaxSpeed !== undefined ? { parallaxSpeed: opts.parallaxSpeed } : {}),
	};
	const registry = Array.isArray(doc.assets) ? doc.assets.filter(a => !(a.kind === kind && a.id === assetId)) : [];
	registry.push(regEntry);
	doc.assets = registry;

	let boundSceneId: string | null = null;
	let suggestedSceneId: string | null = null;

	if (opts.sceneId) {
		const targetScene = doc.scenes.find(s => s.id === opts.sceneId);
		if (!targetScene) {
			throw new Error(`바인딩할 씬을 찾을 수 없어요: "${opts.sceneId}"`);
		}
		boundSceneId = targetScene.id;
		if (kind === "bg") {
			const existing = Array.isArray(targetScene.bgLayers) ? targetScene.bgLayers.filter(l => l.file !== relPath) : [];
			existing.push({
				file: relPath,
				depth: opts.depth ?? "far",
				parallaxSpeed: opts.parallaxSpeed ?? (opts.depth === "mid" ? 0.38 : 0.14),
				opacity: opts.opacity ?? 1,
			});
			targetScene.bgLayers = existing;
		} else if (kind === "fg") {
			const existing = Array.isArray(targetScene.foregroundLayers)
				? targetScene.foregroundLayers.filter(l => l.file !== relPath)
				: [];
			existing.push({
				file: relPath,
				parallaxSpeed: opts.parallaxSpeed ?? 1.75,
				side: opts.side ?? "full",
				opacity: opts.opacity ?? 0.92,
			});
			targetScene.foregroundLayers = existing;
		} else {
			const existing = Array.isArray(targetScene.propAssets)
				? targetScene.propAssets.filter(p => p.id !== assetId && p.file !== relPath)
				: [];
			const propMotion: "float" | "bob" | "pulse" | "none" =
				opts.motion === "bob" || opts.motion === "pulse" || opts.motion === "none" ? opts.motion : "float";
			existing.push({
				id: assetId,
				file: relPath,
				placement: opts.placement ?? "right",
				entrance: opts.entrance ?? "pop",
				motion: propMotion,
				scale: opts.scale ?? 1,
				...(opts.behindCharacter !== undefined ? { behindCharacter: opts.behindCharacter } : {}),
			});
			targetScene.propAssets = existing;
		}
	} else {
		const candidate = doc.scenes.find(s =>
			kind === "bg"
				? !s.bgLayers || s.bgLayers.length === 0
				: kind === "fg"
					? !s.foregroundLayers || s.foregroundLayers.length === 0
					: !s.propAssets || s.propAssets.length === 0,
		);
		suggestedSceneId = candidate?.id ?? doc.scenes[0]?.id ?? null;
	}

	writeAtomic(sbPath, `${JSON.stringify(doc, null, 2)}\n`);

	const bindSummary = boundSceneId
		? `씬 "${boundSceneId}"에 자동 바인딩`
		: suggestedSceneId
			? `최상위 assets 레지스트리 등록 (추천 씬: "${suggestedSceneId}")`
			: "최상위 assets 레지스트리 등록";

	return {
		ok: true,
		projectDir: absDir,
		kind,
		id: assetId,
		outPath,
		relPath,
		origWidth,
		origHeight,
		width: working.width,
		height: working.height,
		resized: scaled.resized,
		cropped,
		chromaBg,
		boundSceneId,
		suggestedSceneId,
		summaryLines: [
			`Flat 2D 에셋 추가 완료: ${relPath} (${origWidth}x${origHeight} → ${working.width}x${working.height}, chroma=${chromaBg}, crop=${cropped}, resize=${scaled.resized})`,
			`  ${bindSummary}`,
			`[file] ${outPath}`,
		],
	};
}
