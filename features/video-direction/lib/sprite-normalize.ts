import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveSafeManifestSheetPath } from "./flat2d-sprite-bind.ts";
import { decodePngRgba, encodePngRgba, type PngImage } from "./flat2d-png.ts";
import {
	applyChromaKnockout,
	computeAlphaBox,
	computeFootBandCenterX,
	cropImage,
	loadInputFrames,
	median,
	packFramesAtlas,
	parseSizeFlag,
	renderNormalizedFrame,
	type NormalizedFrameEntry,
	type SpriteAnchorMode,
	type SpriteBox,
} from "./sprite-imaging.ts";
import {
	buildPresetActionClip,
	type SpriteActionClip,
	type SpriteActionTrigger,
	type SpritePlayMode,
} from "./sprite-plan.ts";
import { writeAtomic, writeAtomicBuffer } from "./store.ts";

export type { SpriteAnchorMode };
export type SpriteScaleMatch = "median-height" | "same-scale" | "fit";

export type SpriteScaleLock = {
	referenceMedianHeightPx: number;
	frameWidth: number;
	frameHeight: number;
	padBottom: number;
	padTop: number;
	padX: number;
};

export type SpriteSheetManifest = {
	version: 1 | 2;
	frameWidth: number;
	frameHeight: number;
	frameCount: number;
	cols: number;
	rows: number;
	anchor: { x: 0.5; y: 1.0 };
	padBottom: number;
	spriteSheet: string;
	frames: NormalizedFrameEntry[];
	defaultAction?: string;
	anchorMode?: SpriteAnchorMode;
	scaleLock?: SpriteScaleLock;
	actions?: Record<string, SpriteActionClip>;
};

export type SpriteNormalizeOptions = {
	outDir: string;
	cols?: number;
	rows?: number;
	size?: string | { width: number; height: number };
	alphaThreshold?: number;
	chromaBg?: string;
	chromaTolerance?: number;
	padBottom?: number;
	padTop?: number;
	padX?: number;
	anchorMode?: SpriteAnchorMode;
	maxCols?: number;
	action?: string;
	presetAction?: string;
	playMode?: SpritePlayMode;
	trigger?: SpriteActionTrigger;
	stepFps?: number;
	beatsPerCycle?: number;
	holdSec?: number;
	anticipationSec?: number;
	reboundSec?: number;
	description?: string;
};

export type SpriteAddOptions = {
	outDir?: string;
	action: string;
	presetAction?: string;
	cols?: number;
	rows?: number;
	alphaThreshold?: number;
	chromaBg?: string;
	chromaTolerance?: number;
	scaleMatch?: SpriteScaleMatch;
	anchorMode?: SpriteAnchorMode;
	maxCols?: number;
	playMode?: SpritePlayMode;
	trigger?: SpriteActionTrigger;
	stepFps?: number;
	beatsPerCycle?: number;
	holdSec?: number;
	anticipationSec?: number;
	reboundSec?: number;
	description?: string;
	replaceAction?: boolean;
};

export type SpriteNormalizeResult = {
	ok: true;
	outDir: string;
	sheetPath: string;
	manifestPath: string;
	framePaths: string[];
	manifest: SpriteSheetManifest;
	summaryLines: string[];
};

function computeFitWidth(
	images: readonly PngImage[],
	boxes: ReadonlyArray<SpriteBox | null>,
	anchorMode: SpriteAnchorMode,
	alphaThreshold: number,
): number {
	let maxW = 0;
	for (let i = 0; i < images.length; i++) {
		const box = boxes[i];
		if (!box) continue;
		if (anchorMode === "foot-band") {
			const cx = computeFootBandCenterX(images[i]!, box, alphaThreshold);
			const half = Math.max(cx - box.minX, box.maxX - cx);
			const span = Math.max(box.width, half * 2 + 1);
			if (span > maxW) maxW = span;
		} else if (box.width > maxW) {
			maxW = box.width;
		}
	}
	return maxW;
}

function loadExistingPackFrames(baseManifestPath: string, manifest: SpriteSheetManifest): PngImage[] {
	const baseDir = dirname(baseManifestPath);
	const sheetPath = resolveSafeManifestSheetPath(baseDir, manifest.spriteSheet || "sprite-sheet.png");
	const cols = Math.max(1, manifest.cols || manifest.frameCount);
	if (existsSync(sheetPath)) {
		const sheet = decodePngRgba(readFileSync(sheetPath));
		const frames: PngImage[] = [];
		for (let i = 0; i < manifest.frameCount; i++) {
			const c = i % cols;
			const r = Math.floor(i / cols);
			frames.push(cropImage(sheet, c * manifest.frameWidth, r * manifest.frameHeight, manifest.frameWidth, manifest.frameHeight));
		}
		return frames;
	}
	const frames: PngImage[] = [];
	for (let i = 0; i < manifest.frameCount; i++) {
		const fp = join(baseDir, "frames", `frame-${String(i).padStart(2, "0")}.png`);
		if (!existsSync(fp)) throw new Error(`기존 프레임 파일을 찾을 수 없어요: ${fp}`);
		frames.push(decodePngRgba(readFileSync(fp)));
	}
	return frames;
}

function remapClipIndices(clip: SpriteActionClip, indexMap: Map<number, number>): SpriteActionClip {
	const remap = (idx: number) => indexMap.get(idx) ?? 0;
	return {
		...clip,
		frames: clip.frames.filter(i => indexMap.has(i)).map(remap),
		...(clip.readyFrame !== undefined && indexMap.has(clip.readyFrame) ? { readyFrame: remap(clip.readyFrame) } : {}),
		...(clip.accentFrames ? { accentFrames: clip.accentFrames.filter(i => indexMap.has(i)).map(remap) } : {}),
		...(clip.alternatingPairs
			? {
					alternatingPairs: clip.alternatingPairs
						.filter(p => indexMap.has(p.hit))
						.map(p => ({
							...(p.anticipation !== undefined && indexMap.has(p.anticipation) ? { anticipation: remap(p.anticipation) } : {}),
							hit: remap(p.hit),
							...(p.rebound !== undefined && indexMap.has(p.rebound) ? { rebound: remap(p.rebound) } : {}),
						})),
				}
			: {}),
	};
}

export function normalizeSprites(
	inputPath: string,
	opts: SpriteNormalizeOptions,
): SpriteNormalizeResult {
	const outDir = resolve(opts.outDir);
	const parsedSize = typeof opts.size === "string" ? parseSizeFlag(opts.size) : opts.size ?? { width: 256, height: 256 };
	const frameWidth = Math.round(parsedSize.width);
	const frameHeight = Math.round(parsedSize.height);
	const alphaThreshold = Math.max(1, Math.min(254, Math.round(opts.alphaThreshold ?? 12)));
	const chromaBg = opts.chromaBg ?? "none";
	const chromaTolerance = Math.max(1, Math.min(200, opts.chromaTolerance ?? 38));
	const padBottom = Math.max(0, Math.min(Math.floor(frameHeight * 0.4), Math.round(opts.padBottom ?? 8)));
	const padTop = Math.max(0, Math.min(Math.floor(frameHeight * 0.4), Math.round(opts.padTop ?? 12)));
	const padX = Math.max(0, Math.min(Math.floor(frameWidth * 0.35), Math.round(opts.padX ?? 12)));
	const anchorMode: SpriteAnchorMode = opts.anchorMode ?? "foot-band";
	const maxCols = Math.max(1, Math.round(opts.maxCols ?? 8));

	const rawFrames = loadInputFrames(inputPath, opts.cols, opts.rows);
	const processed = rawFrames.map(f => applyChromaKnockout(f, chromaBg, chromaTolerance));
	const boxes = processed.map(f => computeAlphaBox(f, alphaThreshold));

	let maxSrcH = 0;
	for (const box of boxes) {
		if (!box) continue;
		if (box.height > maxSrcH) maxSrcH = box.height;
	}
	const fitWidth = computeFitWidth(processed, boxes, anchorMode, alphaThreshold);
	if (fitWidth === 0 || maxSrcH === 0) throw new Error("모든 프레임이 투명해요 (alpha-threshold 이하)");

	const scale = Math.min(Math.max(1, frameWidth - padX * 2) / fitWidth, Math.max(1, frameHeight - padBottom - padTop) / maxSrcH);
	const anchorX = Math.round(frameWidth / 2);
	const anchorY = frameHeight - padBottom;

	const frameImages: PngImage[] = [];
	const framePaths: string[] = [];
	const manifestFrames: NormalizedFrameEntry[] = [];
	for (let i = 0; i < processed.length; i++) {
		const rendered = renderNormalizedFrame(processed[i]!, boxes[i] ?? null, i, {
			frameWidth, frameHeight, padBottom, padX, scale, alphaThreshold, anchorMode,
		});
		const frameFile = join(outDir, "frames", `frame-${String(i).padStart(2, "0")}.png`);
		writeAtomicBuffer(frameFile, encodePngRgba(frameWidth, frameHeight, rendered.img.data));
		frameImages.push(rendered.img);
		framePaths.push(frameFile);
		manifestFrames.push(rendered.entry);
	}

	const { sheet, cols, rows } = packFramesAtlas(frameImages, frameWidth, frameHeight, maxCols);
	const sheetPath = join(outDir, "sprite-sheet.png");
	writeAtomicBuffer(sheetPath, encodePngRgba(sheet.width, sheet.height, sheet.data));

	const nonEmptyHeights = manifestFrames.filter(f => !f.empty).map(f => f.placedBox.height);
	const scaleLock: SpriteScaleLock = {
		referenceMedianHeightPx: Math.round(median(nonEmptyHeights) * 10) / 10,
		frameWidth, frameHeight, padBottom, padTop, padX,
	};

	const actionName = opts.action?.trim();
	const useV2 = Boolean(actionName || opts.presetAction || opts.playMode || opts.trigger) || rows > 1;
	const manifest: SpriteSheetManifest = {
		version: useV2 ? 2 : 1,
		frameWidth, frameHeight, frameCount: processed.length, cols, rows,
		anchor: { x: 0.5, y: 1.0 }, padBottom, spriteSheet: "sprite-sheet.png", frames: manifestFrames,
		anchorMode, scaleLock,
		...(useV2
			? {
					defaultAction: actionName || "default",
					actions: {
						[actionName || "default"]: buildPresetActionClip(actionName || "default", processed.length, {
							offset: 0, presetAction: opts.presetAction ?? actionName, playMode: opts.playMode,
							trigger: opts.trigger, stepFps: opts.stepFps, beatsPerCycle: opts.beatsPerCycle,
							holdSec: opts.holdSec, anticipationSec: opts.anticipationSec,
							reboundSec: opts.reboundSec, description: opts.description,
						}),
					},
				}
			: {}),
	};

	const manifestPath = join(outDir, "manifest.json");
	writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	return {
		ok: true, outDir, sheetPath, manifestPath, framePaths, manifest,
		summaryLines: [
			`스프라이트 정규화 완료 (v${manifest.version}): ${processed.length}프레임 → ${sheet.width}x${sheet.height} (${cols}x${rows} 아틀라스, ${frameWidth}x${frameHeight}/프레임, 앵커=${anchorMode}:${anchorX},${anchorY}, padBottom=${padBottom}${actionName ? `, action=${actionName}` : ""})`,
			`[file] ${sheetPath}`,
			`[file] ${manifestPath}`,
		],
	};
}

export function addSpritesToPack(
	baseManifestPath: string,
	inputPath: string,
	opts: SpriteAddOptions,
): SpriteNormalizeResult {
	const absManifest = resolve(baseManifestPath);
	if (!existsSync(absManifest)) throw new Error(`기존 manifest.json을 찾을 수 없어요: ${absManifest}`);
	const actionName = opts.action.trim();
	if (!actionName || !/^[a-zA-Z0-9_-]+$/.test(actionName)) {
		throw new Error(`유효하지 않은 --action 이름이에요: "${opts.action}" (영문/숫자/_/- 사용)`);
	}

	const base = JSON.parse(readFileSync(absManifest, "utf8")) as SpriteSheetManifest;
	const outDir = resolve(opts.outDir ?? dirname(absManifest));
	const { frameWidth, frameHeight } = base;
	const padBottom = base.scaleLock?.padBottom ?? base.padBottom ?? 8;
	const padTop = base.scaleLock?.padTop ?? 12;
	const padX = base.scaleLock?.padX ?? 12;
	const anchorMode: SpriteAnchorMode = opts.anchorMode ?? base.anchorMode ?? "foot-band";
	const alphaThreshold = Math.max(1, Math.min(254, Math.round(opts.alphaThreshold ?? 12)));
	const chromaBg = opts.chromaBg ?? "none";
	const chromaTolerance = Math.max(1, Math.min(200, opts.chromaTolerance ?? 38));
	const maxCols = Math.max(1, Math.round(opts.maxCols ?? 8));
	const scaleMatch: SpriteScaleMatch = opts.scaleMatch ?? "median-height";

	const existingImages = loadExistingPackFrames(absManifest, base);
	const existingEntries = base.frames.map(f => ({ ...f }));
	let nextActions: Record<string, SpriteActionClip> = base.actions
		? Object.fromEntries(Object.entries(base.actions).map(([k, v]) => [k, { ...v }]))
		: {
				default: {
					name: "default",
					frames: Array.from({ length: base.frameCount }, (_, i) => i),
					playMode: "loop", trigger: "beat", stepFps: 12, beatsPerCycle: 2,
				},
			};
	let defaultAction = base.defaultAction ?? (base.actions ? Object.keys(base.actions)[0] ?? "default" : "default");

	if (nextActions[actionName] && !opts.replaceAction) {
		throw new Error(`이미 존재하는 액션이에요: "${actionName}" (덮어쓰려면 --replace-action)`);
	}

	let keptImages = existingImages;
	let keptEntries = existingEntries;
	let compacted = false;
	if (nextActions[actionName] && opts.replaceAction) {
		const targetSet = new Set(nextActions[actionName]!.frames);
		delete nextActions[actionName];
		const sharedSet = new Set<number>();
		for (const clip of Object.values(nextActions)) for (const idx of clip.frames) sharedSet.add(idx);
		const keepIndices: number[] = [];
		const indexMap = new Map<number, number>();
		for (let i = 0; i < existingImages.length; i++) {
			if (targetSet.has(i) && !sharedSet.has(i)) continue;
			indexMap.set(i, keepIndices.length);
			keepIndices.push(i);
		}
		keptImages = keepIndices.map(i => existingImages[i]!);
		keptEntries = keepIndices.map((oldIdx, newIdx) => ({ ...existingEntries[oldIdx]!, index: newIdx }));
		nextActions = Object.fromEntries(Object.entries(nextActions).map(([k, clip]) => [k, remapClipIndices(clip, indexMap)]));
		compacted = keepIndices.length !== existingImages.length;
		if (!nextActions[defaultAction]) defaultAction = Object.keys(nextActions)[0] ?? actionName;
	}

	const rawNew = loadInputFrames(inputPath, opts.cols, opts.rows);
	const processedNew = rawNew.map(f => applyChromaKnockout(f, chromaBg, chromaTolerance));
	const newBoxes = processedNew.map(f => computeAlphaBox(f, alphaThreshold));

	let maxNewH = 0;
	const newSrcHeights: number[] = [];
	for (const box of newBoxes) {
		if (!box) continue;
		if (box.height > maxNewH) maxNewH = box.height;
		newSrcHeights.push(box.height);
	}
	const newFitWidth = computeFitWidth(processedNew, newBoxes, anchorMode, alphaThreshold);
	if (newFitWidth === 0 || maxNewH === 0) throw new Error("추가할 프레임이 모두 투명해요 (alpha-threshold 이하)");

	const fitScale = Math.min(Math.max(1, frameWidth - padX * 2) / newFitWidth, Math.max(1, frameHeight - padBottom - padTop) / maxNewH);
	const refMedianHeight = base.scaleLock?.referenceMedianHeightPx ?? median(existingEntries.filter(f => !f.empty).map(f => f.placedBox.height));
	const newMedianHeight = median(newSrcHeights);
	let scale = fitScale;
	if (scaleMatch === "median-height" && refMedianHeight > 0 && newMedianHeight > 0) {
		scale = Math.min(refMedianHeight / newMedianHeight, fitScale);
	} else if (scaleMatch === "same-scale") {
		const baseScale = median(existingEntries.filter(f => !f.empty && f.srcBox.height > 0).map(f => f.placedBox.height / f.srcBox.height));
		scale = baseScale > 0 ? Math.min(baseScale, fitScale) : fitScale;
	}

	const appendOffset = keptImages.length;
	const newFrameImages: PngImage[] = [];
	const newEntries: NormalizedFrameEntry[] = [];
	for (let i = 0; i < processedNew.length; i++) {
		const rendered = renderNormalizedFrame(processedNew[i]!, newBoxes[i] ?? null, appendOffset + i, {
			frameWidth, frameHeight, padBottom, padX, scale, alphaThreshold, anchorMode,
		});
		newFrameImages.push(rendered.img);
		newEntries.push(rendered.entry);
	}

	const allImages = [...keptImages, ...newFrameImages];
	const allEntries = [...keptEntries, ...newEntries];
	const framePaths: string[] = [];
	const sameDir = outDir === resolve(dirname(absManifest));
	for (let i = 0; i < allImages.length; i++) {
		const frameFile = join(outDir, "frames", `frame-${String(i).padStart(2, "0")}.png`);
		if (!sameDir || compacted || i >= appendOffset || !existsSync(frameFile)) {
			writeAtomicBuffer(frameFile, encodePngRgba(frameWidth, frameHeight, allImages[i]!.data));
		}
		framePaths.push(frameFile);
	}

	const { sheet, cols, rows } = packFramesAtlas(allImages, frameWidth, frameHeight, maxCols);
	const sheetPath = join(outDir, "sprite-sheet.png");
	writeAtomicBuffer(sheetPath, encodePngRgba(sheet.width, sheet.height, sheet.data));

	nextActions[actionName] = buildPresetActionClip(actionName, processedNew.length, {
		offset: appendOffset, presetAction: opts.presetAction ?? actionName, playMode: opts.playMode,
		trigger: opts.trigger, stepFps: opts.stepFps, beatsPerCycle: opts.beatsPerCycle,
		holdSec: opts.holdSec, anticipationSec: opts.anticipationSec,
		reboundSec: opts.reboundSec, description: opts.description,
	});

	const manifest: SpriteSheetManifest = {
		version: 2, frameWidth, frameHeight, frameCount: allImages.length, cols, rows,
		anchor: { x: 0.5, y: 1.0 }, padBottom, spriteSheet: "sprite-sheet.png", frames: allEntries,
		defaultAction, anchorMode,
		scaleLock: base.scaleLock ?? {
			referenceMedianHeightPx: Math.round(refMedianHeight * 10) / 10,
			frameWidth, frameHeight, padBottom, padTop, padX,
		},
		actions: nextActions,
	};
	const manifestPath = join(outDir, "manifest.json");
	writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	return {
		ok: true, outDir, sheetPath, manifestPath, framePaths, manifest,
		summaryLines: [
			`스프라이트 액션 추가 완료: ${actionName} (+${processedNew.length}프레임, offset=${appendOffset}, scaleMatch=${scaleMatch}, scale=${scale.toFixed(3)}) → 총 ${allImages.length}프레임 ${sheet.width}x${sheet.height} (${cols}x${rows} 아틀라스)`,
			`  액션 목록: ${Object.keys(nextActions).join(", ")}`,
			`[file] ${sheetPath}`,
			`[file] ${manifestPath}`,
		],
	};
}
