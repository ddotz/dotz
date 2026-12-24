import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { countRowTransparent, decodePngToRgba, encodeRgbaPng, iteratePngRows, parsePng } from "./png-codec.ts";

export { encodeRgbaPng };

export type PngAlphaInspection = {
	isPng: boolean;
	rgbaVerified: boolean;
	hasAlphaChannel: boolean;
	hasTransparency: boolean;
	transparentRatio: number;
	width: number;
	height: number;
	colorType: number;
};

export type ExtractTransparentOptions = {
	engine?: "auto" | "magick" | "pure";
	tolerance?: number;
	feather?: number;
	timeoutMs?: number;
};

export type TransparentExtractResult = {
	ok: true;
	inputPath: string;
	outputPath: string;
	engine: "copy" | "magick" | "pure";
	converted: boolean;
	alpha: PngAlphaInspection;
};

const EMPTY_ALPHA: PngAlphaInspection = {
	isPng: false,
	rgbaVerified: false,
	hasAlphaChannel: false,
	hasTransparency: false,
	transparentRatio: 0,
	width: 0,
	height: 0,
	colorType: -1,
};

export function inspectPngAlpha(filePath: string): PngAlphaInspection {
	if (!existsSync(filePath)) return { ...EMPTY_ALPHA };
	const png = parsePng(readFileSync(filePath));
	if (!png) return { ...EMPTY_ALPHA };

	const hasAlphaChannel = png.colorType === 4 || png.colorType === 6 || png.trns !== null;
	if (!hasAlphaChannel) {
		return {
			isPng: true,
			rgbaVerified: false,
			hasAlphaChannel: false,
			hasTransparency: false,
			transparentRatio: 0,
			width: png.width,
			height: png.height,
			colorType: png.colorType,
		};
	}

	if (png.colorType === 3 && png.trns && png.trns.every(v => v === 255)) {
		return {
			isPng: true,
			rgbaVerified: false,
			hasAlphaChannel: true,
			hasTransparency: false,
			transparentRatio: 0,
			width: png.width,
			height: png.height,
			colorType: png.colorType,
		};
	}

	let transparentPixels = 0;
	iteratePngRows(png, (row, rowWidth) => {
		transparentPixels += countRowTransparent(row, rowWidth, png.colorType, png.bitDepth, png.trns);
	});

	const totalPixels = png.width * png.height;
	const transparentRatio = totalPixels > 0 ? transparentPixels / totalPixels : 0;
	const hasTransparency = transparentPixels > 0;
	return {
		isPng: true,
		rgbaVerified: png.colorType === 6 && hasAlphaChannel && hasTransparency,
		hasAlphaChannel,
		hasTransparency,
		transparentRatio,
		width: png.width,
		height: png.height,
		colorType: png.colorType,
	};
}

function sampleDominantBorderColor(width: number, height: number, rgba: Uint8Array): [number, number, number] {
	const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
	const addPixel = (x: number, y: number) => {
		const off = (y * width + x) * 4;
		const r = rgba[off]!;
		const g = rgba[off + 1]!;
		const b = rgba[off + 2]!;
		const key = ((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3);
		const entry = buckets.get(key);
		if (entry) {
			entry.count++;
			entry.r += r;
			entry.g += g;
			entry.b += b;
		} else {
			buckets.set(key, { count: 1, r, g, b });
		}
	};
	const xStep = Math.max(1, Math.floor(width / 256));
	const yStep = Math.max(1, Math.floor(height / 256));
	for (let x = 0; x < width; x += xStep) {
		addPixel(x, 0);
		if (height > 1) addPixel(x, height - 1);
	}
	for (let y = 1; y < height - 1; y += yStep) {
		addPixel(0, y);
		if (width > 1) addPixel(width - 1, y);
	}
	let best = { count: 0, r: 255, g: 255, b: 255 };
	for (const entry of buckets.values()) if (entry.count > best.count) best = entry;
	if (best.count === 0) return [255, 255, 255];
	return [Math.round(best.r / best.count), Math.round(best.g / best.count), Math.round(best.b / best.count)];
}

function colorDistSq(r: number, g: number, b: number, br: number, bg: number, bb: number): number {
	const dr = r - br;
	const dg = g - bg;
	const db = b - bb;
	return dr * dr + dg * dg + db * db;
}

function removeBorderBackgroundPure(
	width: number,
	height: number,
	rgba: Uint8Array,
	tolerance: number,
	feather: number,
): void {
	const [bgR, bgG, bgB] = sampleDominantBorderColor(width, height, rgba);
	const total = width * height;
	const mask = new Uint8Array(total);
	const queue = new Int32Array(total);
	const tolSq = tolerance * tolerance * 3;
	let head = 0;
	let tail = 0;

	const trySeed = (x: number, y: number) => {
		const idx = y * width + x;
		if (mask[idx] !== 0) return;
		const off = idx * 4;
		if (colorDistSq(rgba[off]!, rgba[off + 1]!, rgba[off + 2]!, bgR, bgG, bgB) <= tolSq) {
			mask[idx] = 1;
			queue[tail++] = idx;
		}
	};

	for (let x = 0; x < width; x++) {
		trySeed(x, 0);
		if (height > 1) trySeed(x, height - 1);
	}
	for (let y = 1; y < height - 1; y++) {
		trySeed(0, y);
		if (width > 1) trySeed(width - 1, y);
	}
	while (head < tail) {
		const idx = queue[head++]!;
		const x = idx % width;
		const y = (idx - x) / width;
		if (x > 0) trySeed(x - 1, y);
		if (x + 1 < width) trySeed(x + 1, y);
		if (y > 0) trySeed(x, y - 1);
		if (y + 1 < height) trySeed(x, y + 1);
	}
	for (let i = 0; i < total; i++) {
		if (mask[i] === 1) rgba[i * 4 + 3] = 0;
	}

	if (feather <= 0) return;
	const radius = Math.min(3, Math.max(1, Math.round(feather)));
	const lowDist = tolerance * 0.6;
	const highDist = Math.min(255, tolerance + 48);
	const span = Math.max(1, highDist - lowDist);

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const idx = y * width + x;
			if (mask[idx] === 1) continue;
			let touchesBg = false;
			for (let dy = -radius; dy <= radius && !touchesBg; dy++) {
				const ny = y + dy;
				if (ny < 0 || ny >= height) continue;
				for (let dx = -radius; dx <= radius; dx++) {
					const nx = x + dx;
					if (nx >= 0 && nx < width && mask[ny * width + nx] === 1) {
						touchesBg = true;
						break;
					}
				}
			}
			if (!touchesBg) continue;
			const off = idx * 4;
			const r = rgba[off]!;
			const g = rgba[off + 1]!;
			const b = rgba[off + 2]!;
			const d = Math.sqrt(colorDistSq(r, g, b, bgR, bgG, bgB) / 3);
			if (d >= highDist) continue;
			const t = Math.max(0, Math.min(1, (d - lowDist) / span));
			rgba[off + 3] = Math.round(rgba[off + 3]! * t);
			if (t > 0.05 && t < 0.99) {
				rgba[off] = Math.max(0, Math.min(255, Math.round((r - (1 - t) * bgR) / t)));
				rgba[off + 1] = Math.max(0, Math.min(255, Math.round((g - (1 - t) * bgG) / t)));
				rgba[off + 2] = Math.max(0, Math.min(255, Math.round((b - (1 - t) * bgB) / t)));
			}
		}
	}
}

function writeBinaryAtomic(filePath: string, data: Uint8Array): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(tmp, data);
	renameSync(tmp, filePath);
}

function copyFileAtomic(sourcePath: string, targetPath: string): void {
	mkdirSync(dirname(targetPath), { recursive: true });
	const tmp = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	copyFileSync(sourcePath, tmp);
	renameSync(tmp, targetPath);
}

function parseHexRgb(raw: string): [number, number, number] | null {
	const cleaned = raw.trim().replace(/^#/, "");
	if (cleaned.length < 6) return null;
	const r = Number.parseInt(cleaned.slice(0, 2), 16);
	const g = Number.parseInt(cleaned.slice(2, 4), 16);
	const b = Number.parseInt(cleaned.slice(4, 6), 16);
	return Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) ? [r, g, b] : null;
}

function pickMajorityCornerHex(hexTokens: string[]): string {
	const parsed = hexTokens.map(parseHexRgb).filter((v): v is [number, number, number] => v !== null);
	if (parsed.length === 0) return "#FFFFFF";
	let bestIdx = 0;
	let bestScore = -1;
	for (let i = 0; i < parsed.length; i++) {
		const a = parsed[i]!;
		let score = 0;
		for (let j = 0; j < parsed.length; j++) {
			const b = parsed[j]!;
			if (colorDistSq(a[0], a[1], a[2], b[0], b[1], b[2]) <= 40 * 40 * 3) score++;
		}
		if (score > bestScore) {
			bestScore = score;
			bestIdx = i;
		}
	}
	const [r, g, b] = parsed[bestIdx]!;
	return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

function extractWithMagick(inputPath: string, outputPath: string, tolerance: number, timeoutMs: number): boolean {
	const probe = Bun.spawnSync(
		[
			"magick",
			inputPath,
			"-format",
			"%[hex:u.p{0,0}] %[hex:u.p{w-1,0}] %[hex:u.p{0,h-1}] %[hex:u.p{w-1,h-1}]",
			"info:",
		],
		{ stdout: "pipe", stderr: "pipe", timeout: Math.min(timeoutMs, 15_000) },
	);
	if (probe.exitCode !== 0) return false;
	const tokens = Buffer.from(probe.stdout).toString("utf8").trim().split(/\s+/).filter(Boolean);
	const bgHex = pickMajorityCornerHex(tokens);
	const fuzzPct = Math.max(2, Math.min(35, Math.round((tolerance / 255) * 100)));

	mkdirSync(dirname(outputPath), { recursive: true });
	const tmp = `${outputPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	const run = Bun.spawnSync(
		[
			"magick",
			inputPath,
			"-alpha",
			"set",
			"-bordercolor",
			bgHex,
			"-border",
			"1x1",
			"-fuzz",
			`${fuzzPct}%`,
			"-fill",
			"none",
			"-draw",
			"color 0,0 floodfill",
			"-shave",
			"1x1",
			"-channel",
			"A",
			"-blur",
			"0x0.6",
			"-level",
			"12%,92%",
			"+channel",
			`PNG32:${tmp}`,
		],
		{ stdout: "pipe", stderr: "pipe", timeout: timeoutMs },
	);
	if (run.exitCode !== 0 || !existsSync(tmp)) {
		if (existsSync(tmp)) {
			try {
				unlinkSync(tmp);
			} catch (err) {
				void err;
			}
		}
		return false;
	}
	renameSync(tmp, outputPath);
	return true;
}

export function extractTransparentPng(
	inputPath: string,
	outputPath: string,
	opts?: ExtractTransparentOptions,
): TransparentExtractResult {
	const resolvedInput = resolve(inputPath);
	const resolvedOutput = resolve(outputPath);
	if (!existsSync(resolvedInput)) throw new Error(`Input file not found: ${resolvedInput}`);
	if (resolvedInput === resolvedOutput) throw new Error(`Output path must not overwrite input file: ${resolvedOutput}`);

	const engine = opts?.engine ?? "auto";
	const tolerance = Math.max(4, Math.min(120, Math.round(opts?.tolerance ?? 28)));
	const feather = opts?.feather ?? 1;
	const timeoutMs = opts?.timeoutMs ?? 90_000;

	const initial = inspectPngAlpha(resolvedInput);
	if (initial.isPng && initial.hasTransparency) {
		if (initial.colorType === 6) {
			copyFileAtomic(resolvedInput, resolvedOutput);
			return {
				ok: true,
				inputPath: resolvedInput,
				outputPath: resolvedOutput,
				engine: "copy",
				converted: false,
				alpha: inspectPngAlpha(resolvedOutput),
			};
		}
		const decoded = decodePngToRgba(resolvedInput);
		writeBinaryAtomic(resolvedOutput, encodeRgbaPng(decoded.width, decoded.height, decoded.rgba));
		return {
			ok: true,
			inputPath: resolvedInput,
			outputPath: resolvedOutput,
			engine: "pure",
			converted: true,
			alpha: inspectPngAlpha(resolvedOutput),
		};
	}

	if (engine === "magick" || engine === "auto") {
		if (extractWithMagick(resolvedInput, resolvedOutput, tolerance, timeoutMs)) {
			const verified = inspectPngAlpha(resolvedOutput);
			if (verified.isPng && verified.colorType === 6) {
				return {
					ok: true,
					inputPath: resolvedInput,
					outputPath: resolvedOutput,
					engine: "magick",
					converted: true,
					alpha: verified,
				};
			}
		}
		if (engine === "magick") {
			throw new Error(`ImageMagick failed to extract transparent PNG from ${resolvedInput}`);
		}
	}

	if (!initial.isPng) {
		throw new Error(`Pure TS fallback requires PNG input (got non-PNG: ${resolvedInput})`);
	}
	const decoded = decodePngToRgba(resolvedInput);
	removeBorderBackgroundPure(decoded.width, decoded.height, decoded.rgba, tolerance, feather);
	writeBinaryAtomic(resolvedOutput, encodeRgbaPng(decoded.width, decoded.height, decoded.rgba));
	return {
		ok: true,
		inputPath: resolvedInput,
		outputPath: resolvedOutput,
		engine: "pure",
		converted: true,
		alpha: inspectPngAlpha(resolvedOutput),
	};
}

export function ensureVerifiedTransparentPng(
	sourcePath: string,
	opts?: ExtractTransparentOptions & { outputPath?: string },
): { outputPath: string; converted: boolean; alpha: PngAlphaInspection } {
	const initial = inspectPngAlpha(sourcePath);
	if (initial.rgbaVerified) {
		return { outputPath: sourcePath, converted: false, alpha: initial };
	}
	const ext = extname(sourcePath);
	const targetPath = opts?.outputPath ?? join(dirname(sourcePath), `${basename(sourcePath, ext)}-transparent.png`);
	const res = extractTransparentPng(sourcePath, targetPath, opts);
	return { outputPath: res.outputPath, converted: res.converted, alpha: res.alpha };
}
