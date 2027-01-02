import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { decodePngRgba, type PngImage } from "./flat2d-png.ts";

export type SpriteAnchorMode = "foot-band" | "bbox-center";

export type SpriteBox = {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
	width: number;
	height: number;
};

export type NormalizedFrameEntry = {
	index: number;
	srcBox: SpriteBox;
	placedBox: SpriteBox;
	footAnchorPx: { x: number; y: number };
	empty: boolean;
};

type Rgb = [number, number, number];

export type PlacedFrameResult = {
	img: PngImage;
	entry: NormalizedFrameEntry;
};

export function parseSizeFlag(raw: string): { width: number; height: number } {
	const m = /^(\d+)x(\d+)$/i.exec(raw.trim());
	if (!m) {
		throw new Error(`유효하지 않은 --size 값이에요: "${raw}" (예: 256x256)`);
	}
	const width = Number(m[1]);
	const height = Number(m[2]);
	if (width < 16 || height < 16 || width > 2048 || height > 2048) {
		throw new Error(`--size 범위는 16~2048 픽셀이어야 해요: ${raw}`);
	}
	return { width, height };
}

export function median(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function parseHexRgb(raw: string): Rgb {
	const hex = raw.trim().replace(/^#/, "");
	if (/^[0-9a-f]{3}$/i.test(hex)) {
		return [
			parseInt(hex[0]! + hex[0]!, 16),
			parseInt(hex[1]! + hex[1]!, 16),
			parseInt(hex[2]! + hex[2]!, 16),
		];
	}
	if (/^[0-9a-f]{6}$/i.test(hex)) {
		return [
			parseInt(hex.slice(0, 2), 16),
			parseInt(hex.slice(2, 4), 16),
			parseInt(hex.slice(4, 6), 16),
		];
	}
	throw new Error(`유효하지 않은 --chroma-bg 색상이에요: "${raw}" (auto | #rgb | #rrggbb)`);
}

function colorDist(a: Rgb, r: number, g: number, b: number): number {
	return Math.hypot(a[0] - r, a[1] - g, a[2] - b);
}

function detectCornerBg(img: PngImage): Rgb | null {
	const coords: Array<[number, number]> = [
		[0, 0],
		[img.width - 1, 0],
		[0, img.height - 1],
		[img.width - 1, img.height - 1],
	];
	const colors: Rgb[] = [];
	for (const [x, y] of coords) {
		const idx = (y * img.width + x) * 4;
		if (img.data[idx + 3]! < 240) return null;
		colors.push([img.data[idx]!, img.data[idx + 1]!, img.data[idx + 2]!]);
	}
	const ref = colors[0]!;
	for (let i = 1; i < colors.length; i++) {
		if (colorDist(ref, colors[i]![0], colors[i]![1], colors[i]![2]) > 28) return null;
	}
	return ref;
}

export function applyChromaKnockout(img: PngImage, mode: string, tolerance: number): PngImage {
	const trimmed = mode.trim().toLowerCase();
	if (!trimmed || trimmed === "none") return img;
	const target = trimmed === "auto" ? detectCornerBg(img) : parseHexRgb(trimmed);
	if (!target) return img;
	const out = new Uint8Array(img.data);
	const low = tolerance * 0.7;
	const high = Math.max(low + 1, tolerance * 1.3);
	for (let i = 0; i < img.width * img.height; i++) {
		const off = i * 4;
		const a = out[off + 3]!;
		if (a === 0) continue;
		const r = out[off]!;
		const g = out[off + 1]!;
		const b = out[off + 2]!;
		const d = colorDist(target, r, g, b);
		if (d <= low) {
			out[off + 3] = 0;
		} else if (d < high) {
			const factor = (d - low) / (high - low);
			const inv = 1 - factor;
			const denom = Math.max(0.25, factor);
			out[off] = Math.max(0, Math.min(255, Math.round((r - inv * target[0]) / denom)));
			out[off + 1] = Math.max(0, Math.min(255, Math.round((g - inv * target[1]) / denom)));
			out[off + 2] = Math.max(0, Math.min(255, Math.round((b - inv * target[2]) / denom)));
			out[off + 3] = Math.round(a * factor);
		}
	}
	return { width: img.width, height: img.height, data: out };
}

export function cropImage(img: PngImage, x0: number, y0: number, w: number, h: number): PngImage {
	const data = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		const sy = y0 + y;
		if (sy < 0 || sy >= img.height) continue;
		const srcStart = (sy * img.width + x0) * 4;
		const dstStart = y * w * 4;
		data.set(img.data.subarray(srcStart, srcStart + w * 4), dstStart);
	}
	return { width: w, height: h, data };
}

export function computeAlphaBox(img: PngImage, alphaThreshold: number): SpriteBox | null {
	let minX = img.width;
	let minY = img.height;
	let maxX = -1;
	let maxY = -1;
	for (let y = 0; y < img.height; y++) {
		for (let x = 0; x < img.width; x++) {
			const a = img.data[(y * img.width + x) * 4 + 3]!;
			if (a >= alphaThreshold) {
				if (x < minX) minX = x;
				if (y < minY) minY = y;
				if (x > maxX) maxX = x;
				if (y > maxY) maxY = y;
			}
		}
	}
	if (maxX < minX || maxY < minY) return null;
	return { minX, minY, maxX, maxY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

export function computeFootBandCenterX(img: PngImage, box: SpriteBox, alphaThreshold: number): number {
	const bandStartY = Math.max(box.minY, Math.floor(box.maxY - box.height * 0.3));
	let weightedX = 0;
	let weightSum = 0;
	let bandMinX = box.maxX;
	let bandMaxX = box.minX;
	for (let y = bandStartY; y <= box.maxY; y++) {
		const rowOff = y * img.width * 4;
		for (let x = box.minX; x <= box.maxX; x++) {
			const a = img.data[rowOff + x * 4 + 3]!;
			if (a >= alphaThreshold) {
				weightedX += x * a;
				weightSum += a;
				if (x < bandMinX) bandMinX = x;
				if (x > bandMaxX) bandMaxX = x;
			}
		}
	}
	if (weightSum > 0) return weightedX / weightSum;
	if (bandMaxX >= bandMinX) return (bandMinX + bandMaxX) / 2;
	return (box.minX + box.maxX) / 2;
}

function resampleBilinearPremul(src: PngImage, dstW: number, dstH: number): PngImage {
	const out = new Uint8Array(dstW * dstH * 4);
	for (let y = 0; y < dstH; y++) {
		const fy = dstH === 1 ? 0 : (y / (dstH - 1)) * (src.height - 1);
		const y0 = Math.floor(fy);
		const y1 = Math.min(src.height - 1, y0 + 1);
		const wy = fy - y0;
		for (let x = 0; x < dstW; x++) {
			const fx = dstW === 1 ? 0 : (x / (dstW - 1)) * (src.width - 1);
			const x0 = Math.floor(fx);
			const x1 = Math.min(src.width - 1, x0 + 1);
			const wx = fx - x0;
			let pr = 0;
			let pg = 0;
			let pb = 0;
			let pa = 0;
			const weights: Array<[number, number, number]> = [
				[x0, y0, (1 - wx) * (1 - wy)],
				[x1, y0, wx * (1 - wy)],
				[x0, y1, (1 - wx) * wy],
				[x1, y1, wx * wy],
			];
			for (const [sx, sy, w] of weights) {
				const sIdx = (sy * src.width + sx) * 4;
				const a = src.data[sIdx + 3]! / 255;
				pr += src.data[sIdx]! * a * w;
				pg += src.data[sIdx + 1]! * a * w;
				pb += src.data[sIdx + 2]! * a * w;
				pa += a * w;
			}
			const dIdx = (y * dstW + x) * 4;
			if (pa > 0.001) {
				out[dIdx] = Math.max(0, Math.min(255, Math.round(pr / pa)));
				out[dIdx + 1] = Math.max(0, Math.min(255, Math.round(pg / pa)));
				out[dIdx + 2] = Math.max(0, Math.min(255, Math.round(pb / pa)));
				out[dIdx + 3] = Math.max(0, Math.min(255, Math.round(pa * 255)));
			}
		}
	}
	return { width: dstW, height: dstH, data: out };
}

export function loadInputFrames(inputPath: string, cols?: number, rows?: number): PngImage[] {
	const rawParts = inputPath.split(",").map(s => s.trim()).filter(Boolean);
	if (rawParts.length === 0) throw new Error("입력 PNG 경로 또는 디렉터리가 필요해요");
	if (rawParts.length > 1) {
		return rawParts.map(p => {
			const abs = resolve(p);
			if (!existsSync(abs)) throw new Error(`입력 PNG를 찾을 수 없어요: ${abs}`);
			return decodePngRgba(readFileSync(abs));
		});
	}
	const abs = resolve(rawParts[0]!);
	if (!existsSync(abs)) throw new Error(`입력 경로를 찾을 수 없어요: ${abs}`);
	if (statSync(abs).isDirectory()) {
		const files = readdirSync(abs)
			.filter(f => extname(f).toLowerCase() === ".png")
			.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
		if (files.length === 0) throw new Error(`디렉터리에 PNG 파일이 없어요: ${abs}`);
		return files.map(f => decodePngRgba(readFileSync(join(abs, f))));
	}
	const sheet = decodePngRgba(readFileSync(abs));
	const safeCols = cols ?? 1;
	const safeRows = rows ?? 1;
	if (!Number.isInteger(safeCols) || safeCols < 1 || !Number.isInteger(safeRows) || safeRows < 1) {
		throw new Error(`유효하지 않은 --cols/--rows 값이에요: ${safeCols}x${safeRows}`);
	}
	if (safeCols === 1 && safeRows === 1) return [sheet];
	const cellW = Math.floor(sheet.width / safeCols);
	const cellH = Math.floor(sheet.height / safeRows);
	if (cellW < 1 || cellH < 1) {
		throw new Error(`스프라이트 시트(${sheet.width}x${sheet.height})를 ${safeCols}x${safeRows}로 분할할 수 없어요`);
	}
	const frames: PngImage[] = [];
	for (let r = 0; r < safeRows; r++) {
		for (let c = 0; c < safeCols; c++) {
			frames.push(cropImage(sheet, c * cellW, r * cellH, cellW, cellH));
		}
	}
	return frames;
}

export function renderNormalizedFrame(
	img: PngImage,
	box: SpriteBox | null,
	index: number,
	layout: {
		frameWidth: number;
		frameHeight: number;
		padBottom: number;
		padX: number;
		scale: number;
		alphaThreshold: number;
		anchorMode: SpriteAnchorMode;
	},
): PlacedFrameResult {
	const { frameWidth, frameHeight, padBottom, padX, scale, alphaThreshold, anchorMode } = layout;
	const anchorX = Math.round(frameWidth / 2);
	const anchorY = frameHeight - padBottom;
	const frameOut = new Uint8Array(frameWidth * frameHeight * 4);
	if (!box) {
		return {
			img: { width: frameWidth, height: frameHeight, data: frameOut },
			entry: {
				index,
				srcBox: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 },
				placedBox: { minX: anchorX, minY: anchorY, maxX: anchorX, maxY: anchorY, width: 0, height: 0 },
				footAnchorPx: { x: anchorX, y: anchorY },
				empty: true,
			},
		};
	}
	const cropped = cropImage(img, box.minX, box.minY, box.width, box.height);
	const dstW = Math.max(1, Math.round(box.width * scale));
	const dstH = Math.max(1, Math.round(box.height * scale));
	const resized = resampleBilinearPremul(cropped, dstW, dstH);
	let placeX: number;
	if (anchorMode === "foot-band") {
		const footCenterSrcX = computeFootBandCenterX(img, box, alphaThreshold);
		const desiredX = Math.round(anchorX - (footCenterSrcX - box.minX) * scale);
		const minAllowedX = padX;
		const maxAllowedX = frameWidth - padX - dstW;
		placeX = minAllowedX <= maxAllowedX
			? Math.max(minAllowedX, Math.min(maxAllowedX, desiredX))
			: Math.round((frameWidth - dstW) / 2);
	} else {
		placeX = Math.round(anchorX - dstW / 2);
	}
	const placeY = anchorY - dstH;
	for (let y = 0; y < dstH; y++) {
		const ty = placeY + y;
		if (ty < 0 || ty >= frameHeight) continue;
		for (let x = 0; x < dstW; x++) {
			const tx = placeX + x;
			if (tx < 0 || tx >= frameWidth) continue;
			const sIdx = (y * dstW + x) * 4;
			const fIdx = (ty * frameWidth + tx) * 4;
			frameOut[fIdx] = resized.data[sIdx]!;
			frameOut[fIdx + 1] = resized.data[sIdx + 1]!;
			frameOut[fIdx + 2] = resized.data[sIdx + 2]!;
			frameOut[fIdx + 3] = resized.data[sIdx + 3]!;
		}
	}
	const clampedMinX = Math.max(0, placeX);
	const clampedMinY = Math.max(0, placeY);
	const clampedMaxX = Math.min(frameWidth - 1, placeX + dstW - 1);
	const clampedMaxY = Math.min(frameHeight - 1, placeY + dstH - 1);
	return {
		img: { width: frameWidth, height: frameHeight, data: frameOut },
		entry: {
			index,
			srcBox: box,
			placedBox: {
				minX: clampedMinX,
				minY: clampedMinY,
				maxX: clampedMaxX,
				maxY: clampedMaxY,
				width: clampedMaxX - clampedMinX + 1,
				height: clampedMaxY - clampedMinY + 1,
			},
			footAnchorPx: { x: anchorX, y: anchorY },
			empty: false,
		},
	};
}

export function packFramesAtlas(
	frames: readonly PngImage[],
	frameWidth: number,
	frameHeight: number,
	maxCols: number,
): { sheet: PngImage; cols: number; rows: number } {
	const safeMaxCols = Math.max(1, Math.round(maxCols));
	const cols = Math.max(1, Math.min(frames.length, safeMaxCols));
	const rows = Math.max(1, Math.ceil(frames.length / cols));
	const sheetW = cols * frameWidth;
	const sheetH = rows * frameHeight;
	const sheetData = new Uint8Array(sheetW * sheetH * 4);
	for (let i = 0; i < frames.length; i++) {
		const f = frames[i]!;
		const ox = (i % cols) * frameWidth;
		const oy = Math.floor(i / cols) * frameHeight;
		for (let y = 0; y < frameHeight; y++) {
			const srcStart = y * frameWidth * 4;
			const dstStart = ((oy + y) * sheetW + ox) * 4;
			sheetData.set(f.data.subarray(srcStart, srcStart + frameWidth * 4), dstStart);
		}
	}
	return { sheet: { width: sheetW, height: sheetH, data: sheetData }, cols, rows };
}
