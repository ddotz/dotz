import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { decodePngRgba, type PngImage } from "./flat2d-png.ts";

const SUPPORTED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function hasPngMagic(bytes: Uint8Array): boolean {
	if (bytes.length < 8) return false;
	for (let i = 0; i < 8; i++) {
		if (bytes[i] !== PNG_MAGIC[i]) return false;
	}
	return true;
}

export function decodeImageRgbaFile(absPath: string): PngImage {
	const safePath = resolve(absPath);
	const raw = readFileSync(safePath);
	if (hasPngMagic(raw)) {
		return decodePngRgba(raw);
	}
	const ext = extname(safePath).toLowerCase();
	const tempDir = mkdtempSync(join(tmpdir(), "dotz-imgconv-"));
	const outPng = join(tempDir, "converted.png");
	try {
		if (process.platform === "darwin") {
			const sips = Bun.spawnSync(["sips", "-s", "format", "png", safePath, "--out", outPng], {
				stdout: "pipe",
				stderr: "pipe",
				timeout: 30_000,
			});
			if (sips.exitCode === 0 && existsSync(outPng)) {
				return decodePngRgba(readFileSync(outPng));
			}
		}
		const ff = Bun.spawnSync(["ffmpeg", "-y", "-i", safePath, outPng], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 30_000,
		});
		if (ff.exitCode === 0 && existsSync(outPng)) {
			return decodePngRgba(readFileSync(outPng));
		}
		throw new Error(
			`이미지 PNG 자동 변환 실패(${ext || "unknown"}): ${safePath} (sips/ffmpeg 실행 확인 필요)`,
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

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

function colorDistSq(ar: number, ag: number, ab: number, r: number, g: number, b: number): number {
	const dr = ar - r;
	const dg = ag - g;
	const db = ab - b;
	return dr * dr + dg * dg + db * db;
}

function detectCornerBg(img: PngImage): Rgb | null {
	const w = img.width;
	const h = img.height;
	const d = img.data;
	const i0 = 0;
	const i1 = (w - 1) * 4;
	const i2 = ((h - 1) * w) * 4;
	const i3 = ((h - 1) * w + (w - 1)) * 4;
	if (d[i0 + 3]! < 240 || d[i1 + 3]! < 240 || d[i2 + 3]! < 240 || d[i3 + 3]! < 240) return null;
	const r0 = d[i0]!, g0 = d[i0 + 1]!, b0 = d[i0 + 2]!;
	const maxSq = 28 * 28;
	if (colorDistSq(r0, g0, b0, d[i1]!, d[i1 + 1]!, d[i1 + 2]!) > maxSq) return null;
	if (colorDistSq(r0, g0, b0, d[i2]!, d[i2 + 1]!, d[i2 + 2]!) > maxSq) return null;
	if (colorDistSq(r0, g0, b0, d[i3]!, d[i3 + 1]!, d[i3 + 2]!) > maxSq) return null;
	return [r0, g0, b0];
}

export function applyChromaKnockout(img: PngImage, mode: string, tolerance: number): PngImage {
	const trimmed = mode.trim().toLowerCase();
	if (!trimmed || trimmed === "none") return img;
	const target = trimmed === "auto" ? detectCornerBg(img) : parseHexRgb(trimmed);
	if (!target) return img;
	const tr = target[0];
	const tg = target[1];
	const tb = target[2];
	const dominant: 0 | 1 | 2 | -1 =
		tg > tr + 25 && tg > tb + 25
			? 1
			: tb > tr + 25 && tb > tg + 25
				? 2
				: tr > tg + 25 && tr > tb + 25
					? 0
					: -1;
	const targetDom = dominant === 1 ? tg : dominant === 2 ? tb : dominant === 0 ? tr : 0;
	const targetOtherMax =
		dominant === 1 ? Math.max(tr, tb) : dominant === 2 ? Math.max(tr, tg) : dominant === 0 ? Math.max(tg, tb) : 0;
	const targetSpill = dominant !== -1 ? targetDom - targetOtherMax : 0;
	const strongKey = dominant !== -1 && targetDom >= 120 && targetSpill >= 50;
	const holeDomMin = Math.min(185, Math.floor(targetDom * 0.72));
	const holeSpillMin = Math.max(85, targetSpill * 0.33);
	const out = new Uint8Array(img.data);
	const w = img.width;
	const h = img.height;
	const total = w * h;
	const low = tolerance * 0.7;
	const high = Math.max(low + 1, tolerance * 1.3);
	const strictHoleLimit = Math.min(tolerance * 1.15, 78);
	const lowSq = low * low;
	const highSq = high * high;
	const strictHoleLimitSq = strictHoleLimit * strictHoleLimit;
	const bgMask = new Uint8Array(total);
	const queue = new Int32Array(total);
	let qHead = 0;
	let qTail = 0;

	const enqueueIfBg = (idx: number) => {
		if (bgMask[idx]) return;
		const off = idx * 4;
		const a = out[off + 3]!;
		if (a < 18 || colorDistSq(tr, tg, tb, out[off]!, out[off + 1]!, out[off + 2]!) <= lowSq) {
			bgMask[idx] = 1;
			out[off + 3] = 0;
			queue[qTail++] = idx;
		}
	};

	for (let x = 0; x < w; x++) {
		enqueueIfBg(x);
		if (h > 1) enqueueIfBg((h - 1) * w + x);
	}
	for (let y = 1; y < h - 1; y++) {
		enqueueIfBg(y * w);
		if (w > 1) enqueueIfBg(y * w + (w - 1));
	}
	while (qHead < qTail) {
		const idx = queue[qHead++]!;
		const x = idx % w;
		const y = (idx - x) / w;
		if (x > 0) enqueueIfBg(idx - 1);
		if (x < w - 1) enqueueIfBg(idx + 1);
		if (y > 0) enqueueIfBg(idx - w);
		if (y < h - 1) enqueueIfBg(idx + w);
	}

	for (let i = 0; i < total; i++) {
		if (bgMask[i]) continue;
		const off = i * 4;
		const a = out[off + 3]!;
		if (a < 18) {
			out[off + 3] = 0;
			bgMask[i] = 1;
			continue;
		}
		if (!strongKey) continue;
		const r = out[off]!;
		const g = out[off + 1]!;
		const b = out[off + 2]!;
		const distSq = colorDistSq(tr, tg, tb, r, g, b);
		if (distSq > strictHoleLimitSq) continue;
		const domVal = dominant === 1 ? g : dominant === 2 ? b : r;
		const otherMax = dominant === 1 ? (r > b ? r : b) : dominant === 2 ? (r > g ? r : g) : (g > b ? g : b);
		if (domVal >= holeDomMin && domVal - otherMax >= holeSpillMin) {
			out[off + 3] = 0;
			bgMask[i] = 1;
		}
	}

	for (let y = 0; y < h; y++) {
		const row = y * w;
		for (let x = 0; x < w; x++) {
			const idx = row + x;
			if (bgMask[idx]) continue;
			const touchesBg =
				(x > 0 && bgMask[idx - 1] === 1) ||
				(x < w - 1 && bgMask[idx + 1] === 1) ||
				(y > 0 && bgMask[idx - w] === 1) ||
				(y < h - 1 && bgMask[idx + w] === 1);
			if (!touchesBg) continue;
			const off = idx * 4;
			const a = out[off + 3]!;
			const r = out[off]!;
			const g = out[off + 1]!;
			const b = out[off + 2]!;
			const distSq = colorDistSq(tr, tg, tb, r, g, b);
			if (distSq >= highSq) continue;
			const dist = Math.sqrt(distSq);
			const factor = Math.max(0, Math.min(1, (dist - low) / (high - low)));
			const inv = 1 - factor;
			const denom = factor > 0.25 ? factor : 0.25;
			let nr = Math.round((r - inv * tr) / denom);
			let ng = Math.round((g - inv * tg) / denom);
			let nb = Math.round((b - inv * tb) / denom);
			nr = nr < 0 ? 0 : nr > 255 ? 255 : nr;
			ng = ng < 0 ? 0 : ng > 255 ? 255 : ng;
			nb = nb < 0 ? 0 : nb > 255 ? 255 : nb;
			if (dominant === 1) {
				const lim = nr > nb ? nr : nb;
				if (ng > lim) ng = lim;
			} else if (dominant === 2) {
				const lim = nr > ng ? nr : ng;
				if (nb > lim) nb = lim;
			} else if (dominant === 0) {
				const lim = ng > nb ? ng : nb;
				if (nr > lim) nr = lim;
			}
			const na = Math.round(a * factor);
			out[off] = nr;
			out[off + 1] = ng;
			out[off + 2] = nb;
			out[off + 3] = na < 18 ? 0 : na;
		}
	}

	if (dominant !== -1) {
		const edgeMask = new Uint8Array(total);
		for (let y = 0; y < h; y++) {
			const row = y * w;
			for (let x = 0; x < w; x++) {
				const idx = row + x;
				if (out[idx * 4 + 3] === 0) continue;
				const touchesBg =
					(x > 0 && out[(idx - 1) * 4 + 3] === 0) ||
					(x < w - 1 && out[(idx + 1) * 4 + 3] === 0) ||
					(y > 0 && out[(idx - w) * 4 + 3] === 0) ||
					(y < h - 1 && out[(idx + w) * 4 + 3] === 0);
				if (touchesBg) edgeMask[idx] = 1;
			}
		}
		const edgeDistLimit = Math.max(high * 2.35, 118);
		const edgeDistLimitSq = edgeDistLimit * edgeDistLimit;
		const softAlphaDistSq = (high * 1.95) * (high * 1.95);
		const spillMin = 85;
		const strongSpill = 110;
		for (let i = 0; i < total; i++) {
			if (!edgeMask[i]) continue;
			const off = i * 4;
			let r = out[off]!;
			let g = out[off + 1]!;
			let b = out[off + 2]!;
			const a = out[off + 3]!;
			if (a < 28) {
				out[off + 3] = 0;
				continue;
			}
			const origDistSq = colorDistSq(tr, tg, tb, r, g, b);
			if (origDistSq > edgeDistLimitSq) continue;
			const domVal = dominant === 1 ? g : dominant === 2 ? b : r;
			const lim = dominant === 1 ? (r > b ? r : b) : dominant === 2 ? (r > g ? r : g) : (g > b ? g : b);
			const spill = domVal - lim;
			if (spill < spillMin) continue;
			const blend =
				spill >= strongSpill || origDistSq <= highSq
					? 1
					: Math.max(0, Math.min(1, 1 - (Math.sqrt(origDistSq) - high) / Math.max(1, edgeDistLimit - high)));
			const clampedDom = Math.round(domVal - (domVal - lim) * blend);
			if (dominant === 1) g = clampedDom;
			else if (dominant === 2) b = clampedDom;
			else r = clampedDom;
			out[off] = r;
			out[off + 1] = g;
			out[off + 2] = b;
			if (spill >= strongSpill && origDistSq <= softAlphaDistSq) {
				const na = Math.round(a * (1 - 0.45 * blend));
				out[off + 3] = na < 18 ? 0 : na;
			}
		}
	}
	return { width: w, height: h, data: out };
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

export function resampleBilinearPremul(src: PngImage, dstW: number, dstH: number): PngImage {
	const out = new Uint8Array(dstW * dstH * 4);
	const sd = src.data;
	const sw = src.width;
	const sh = src.height;
	for (let y = 0; y < dstH; y++) {
		const fy = dstH === 1 ? 0 : (y / (dstH - 1)) * (sh - 1);
		const y0 = Math.floor(fy);
		const y1 = y0 + 1 < sh ? y0 + 1 : sh - 1;
		const wy = fy - y0;
		const iwy = 1 - wy;
		const row0 = y0 * sw;
		const row1 = y1 * sw;
		const outRow = y * dstW;
		for (let x = 0; x < dstW; x++) {
			const fx = dstW === 1 ? 0 : (x / (dstW - 1)) * (sw - 1);
			const x0 = Math.floor(fx);
			const x1 = x0 + 1 < sw ? x0 + 1 : sw - 1;
			const wx = fx - x0;
			const iwx = 1 - wx;
			const w00 = iwx * iwy;
			const w10 = wx * iwy;
			const w01 = iwx * wy;
			const w11 = wx * wy;
			const s00 = (row0 + x0) * 4;
			const s10 = (row0 + x1) * 4;
			const s01 = (row1 + x0) * 4;
			const s11 = (row1 + x1) * 4;
			const a00 = (sd[s00 + 3]! / 255) * w00;
			const a10 = (sd[s10 + 3]! / 255) * w10;
			const a01 = (sd[s01 + 3]! / 255) * w01;
			const a11 = (sd[s11 + 3]! / 255) * w11;
			const pa = a00 + a10 + a01 + a11;
			if (pa > 0.001) {
				const pr = sd[s00]! * a00 + sd[s10]! * a10 + sd[s01]! * a01 + sd[s11]! * a11;
				const pg = sd[s00 + 1]! * a00 + sd[s10 + 1]! * a10 + sd[s01 + 1]! * a01 + sd[s11 + 1]! * a11;
				const pb = sd[s00 + 2]! * a00 + sd[s10 + 2]! * a10 + sd[s01 + 2]! * a01 + sd[s11 + 2]! * a11;
				const dIdx = (outRow + x) * 4;
				const rr = Math.round(pr / pa);
				const rg = Math.round(pg / pa);
				const rb = Math.round(pb / pa);
				const ra = Math.round(pa * 255);
				out[dIdx] = rr < 0 ? 0 : rr > 255 ? 255 : rr;
				out[dIdx + 1] = rg < 0 ? 0 : rg > 255 ? 255 : rg;
				out[dIdx + 2] = rb < 0 ? 0 : rb > 255 ? 255 : rb;
				out[dIdx + 3] = ra < 0 ? 0 : ra > 255 ? 255 : ra;
			}
		}
	}
	return { width: dstW, height: dstH, data: out };
}

export function loadInputFrames(inputPath: string, cols?: number, rows?: number): PngImage[] {
	const rawParts = inputPath.split(",").map(s => s.trim()).filter(Boolean);
	if (rawParts.length === 0) throw new Error("입력 이미지 경로 또는 디렉터리가 필요해요");
	if (rawParts.length > 1) {
		return rawParts.map(p => {
			const abs = resolve(p);
			if (!existsSync(abs)) throw new Error(`입력 이미지를 찾을 수 없어요: ${abs}`);
			return decodeImageRgbaFile(abs);
		});
	}
	const abs = resolve(rawParts[0]!);
	if (!existsSync(abs)) throw new Error(`입력 경로를 찾을 수 없어요: ${abs}`);
	if (statSync(abs).isDirectory()) {
		const files = readdirSync(abs)
			.filter(f => SUPPORTED_IMAGE_EXTS.has(extname(f).toLowerCase()))
			.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
		if (files.length === 0) throw new Error(`디렉터리에 이미지 파일(.png/.jpg/.jpeg/.webp)이 없어요: ${abs}`);
		return files.map(f => decodeImageRgbaFile(join(abs, f)));
	}
	const sheet = decodeImageRgbaFile(abs);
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
