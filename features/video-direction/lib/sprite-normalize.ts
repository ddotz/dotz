import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { decodePngRgba, encodePngRgba, type PngImage } from "./flat2d-png.ts";
import { writeAtomic, writeAtomicBuffer } from "./store.ts";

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

export type SpriteSheetManifest = {
	version: 1;
	frameWidth: number;
	frameHeight: number;
	frameCount: number;
	cols: number;
	rows: 1;
	anchor: { x: 0.5; y: 1.0 };
	padBottom: number;
	spriteSheet: string;
	frames: NormalizedFrameEntry[];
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

type Rgb = [number, number, number];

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
		if (colorDist(ref, colors[i]![0], colors[i]![1], colors[i]![2]) > 28) {
			return null;
		}
	}
	return ref;
}

function applyChromaKnockout(img: PngImage, mode: string, tolerance: number): PngImage {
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
		const d = colorDist(target, out[off]!, out[off + 1]!, out[off + 2]!);
		if (d <= low) {
			out[off + 3] = 0;
		} else if (d < high) {
			const factor = (d - low) / (high - low);
			out[off + 3] = Math.round(a * factor);
		}
	}
	return { width: img.width, height: img.height, data: out };
}

function cropImage(img: PngImage, x0: number, y0: number, w: number, h: number): PngImage {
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

function computeAlphaBox(img: PngImage, alphaThreshold: number): SpriteBox | null {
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
	return {
		minX,
		minY,
		maxX,
		maxY,
		width: maxX - minX + 1,
		height: maxY - minY + 1,
	};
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

function loadInputFrames(inputPath: string, cols?: number, rows?: number): PngImage[] {
	const rawParts = inputPath
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
	if (rawParts.length === 0) {
		throw new Error("입력 PNG 경로 또는 디렉터리가 필요해요");
	}
	if (rawParts.length > 1) {
		return rawParts.map(p => {
			const abs = resolve(p);
			if (!existsSync(abs)) throw new Error(`입력 PNG를 찾을 수 없어요: ${abs}`);
			return decodePngRgba(readFileSync(abs));
		});
	}

	const abs = resolve(rawParts[0]!);
	if (!existsSync(abs)) {
		throw new Error(`입력 경로를 찾을 수 없어요: ${abs}`);
	}
	const stat = statSync(abs);
	if (stat.isDirectory()) {
		const files = readdirSync(abs)
			.filter(f => extname(f).toLowerCase() === ".png")
			.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
		if (files.length === 0) {
			throw new Error(`디렉터리에 PNG 파일이 없어요: ${abs}`);
		}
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

export function normalizeSprites(
	inputPath: string,
	opts: SpriteNormalizeOptions,
): SpriteNormalizeResult {
	const outDir = resolve(opts.outDir);
	const parsedSize =
		typeof opts.size === "string"
			? parseSizeFlag(opts.size)
			: opts.size ?? { width: 256, height: 256 };
	const frameWidth = Math.round(parsedSize.width);
	const frameHeight = Math.round(parsedSize.height);
	const alphaThreshold = Math.max(1, Math.min(254, Math.round(opts.alphaThreshold ?? 12)));
	const chromaBg = opts.chromaBg ?? "none";
	const chromaTolerance = Math.max(1, Math.min(200, opts.chromaTolerance ?? 38));
	const padBottom = Math.max(0, Math.min(Math.floor(frameHeight * 0.4), Math.round(opts.padBottom ?? 8)));
	const padTop = Math.max(0, Math.min(Math.floor(frameHeight * 0.4), Math.round(opts.padTop ?? 12)));
	const padX = Math.max(0, Math.min(Math.floor(frameWidth * 0.35), Math.round(opts.padX ?? 12)));

	const rawFrames = loadInputFrames(inputPath, opts.cols, opts.rows);
	const processed = rawFrames.map(f => applyChromaKnockout(f, chromaBg, chromaTolerance));
	const boxes = processed.map(f => computeAlphaBox(f, alphaThreshold));

	let maxSrcW = 0;
	let maxSrcH = 0;
	for (const box of boxes) {
		if (!box) continue;
		if (box.width > maxSrcW) maxSrcW = box.width;
		if (box.height > maxSrcH) maxSrcH = box.height;
	}
	if (maxSrcW === 0 || maxSrcH === 0) {
		throw new Error("모든 프레임이 투명해요 (alpha-threshold 이하)");
	}

	const availW = Math.max(1, frameWidth - padX * 2);
	const availH = Math.max(1, frameHeight - padBottom - padTop);
	const scale = Math.min(availW / maxSrcW, availH / maxSrcH);
	const anchorX = Math.round(frameWidth / 2);
	const anchorY = frameHeight - padBottom;

	const sheetW = frameWidth * processed.length;
	const sheetData = new Uint8Array(sheetW * frameHeight * 4);
	const framePaths: string[] = [];
	const manifestFrames: NormalizedFrameEntry[] = [];

	for (let i = 0; i < processed.length; i++) {
		const frameOut = new Uint8Array(frameWidth * frameHeight * 4);
		const box = boxes[i];
		const frameFile = join(outDir, "frames", `frame-${String(i).padStart(2, "0")}.png`);

		if (!box) {
			writeAtomicBuffer(frameFile, encodePngRgba(frameWidth, frameHeight, frameOut));
			framePaths.push(frameFile);
			manifestFrames.push({
				index: i,
				srcBox: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 },
				placedBox: { minX: anchorX, minY: anchorY, maxX: anchorX, maxY: anchorY, width: 0, height: 0 },
				footAnchorPx: { x: anchorX, y: anchorY },
				empty: true,
			});
			continue;
		}

		const cropped = cropImage(processed[i]!, box.minX, box.minY, box.width, box.height);
		const dstW = Math.max(1, Math.round(box.width * scale));
		const dstH = Math.max(1, Math.round(box.height * scale));
		const resized = resampleBilinearPremul(cropped, dstW, dstH);

		const placeX = Math.round(anchorX - dstW / 2);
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
				const shIdx = (ty * sheetW + (i * frameWidth + tx)) * 4;
				sheetData[shIdx] = resized.data[sIdx]!;
				sheetData[shIdx + 1] = resized.data[sIdx + 1]!;
				sheetData[shIdx + 2] = resized.data[sIdx + 2]!;
				sheetData[shIdx + 3] = resized.data[sIdx + 3]!;
			}
		}

		writeAtomicBuffer(frameFile, encodePngRgba(frameWidth, frameHeight, frameOut));
		framePaths.push(frameFile);
		const clampedMinX = Math.max(0, placeX);
		const clampedMinY = Math.max(0, placeY);
		const clampedMaxX = Math.min(frameWidth - 1, placeX + dstW - 1);
		const clampedMaxY = Math.min(frameHeight - 1, placeY + dstH - 1);
		manifestFrames.push({
			index: i,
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
		});
	}

	const sheetPath = join(outDir, "sprite-sheet.png");
	writeAtomicBuffer(sheetPath, encodePngRgba(sheetW, frameHeight, sheetData));

	const manifest: SpriteSheetManifest = {
		version: 1,
		frameWidth,
		frameHeight,
		frameCount: processed.length,
		cols: processed.length,
		rows: 1,
		anchor: { x: 0.5, y: 1.0 },
		padBottom,
		spriteSheet: "sprite-sheet.png",
		frames: manifestFrames,
	};
	const manifestPath = join(outDir, "manifest.json");
	writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

	const summaryLines = [
		`스프라이트 정규화 완료: ${processed.length}프레임 → ${sheetW}x${frameHeight} (${frameWidth}x${frameHeight}/프레임, 앵커=${anchorX},${anchorY}, padBottom=${padBottom})`,
		`[file] ${sheetPath}`,
		`[file] ${manifestPath}`,
	];

	return {
		ok: true,
		outDir,
		sheetPath,
		manifestPath,
		framePaths,
		manifest,
		summaryLines,
	};
}
