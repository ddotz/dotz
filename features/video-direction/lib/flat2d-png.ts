import { deflateSync, inflateSync } from "node:zlib";

export type PngImage = {
	width: number;
	height: number;
	data: Uint8Array;
};

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[i] = c >>> 0;
	}
	return table;
})();

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.length; i++) {
		crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function readU32BE(buf: Uint8Array, offset: number): number {
	return (
		((buf[offset]! << 24) |
			(buf[offset + 1]! << 16) |
			(buf[offset + 2]! << 8) |
			buf[offset + 3]!) >>>
		0
	);
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
	buf[offset] = (value >>> 24) & 0xff;
	buf[offset + 1] = (value >>> 16) & 0xff;
	buf[offset + 2] = (value >>> 8) & 0xff;
	buf[offset + 3] = value & 0xff;
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	if (pb <= pc) return b;
	return c;
}

function makeChunk(type: string, payload: Uint8Array): Uint8Array {
	const chunk = new Uint8Array(12 + payload.length);
	writeU32BE(chunk, 0, payload.length);
	for (let i = 0; i < 4; i++) {
		chunk[4 + i] = type.charCodeAt(i);
	}
	chunk.set(payload, 8);
	const crc = crc32(chunk.subarray(4, 8 + payload.length));
	writeU32BE(chunk, 8 + payload.length, crc);
	return chunk;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
	let total = 0;
	for (const p of parts) total += p.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

function hasPngSignature(buf: Uint8Array): boolean {
	if (buf.length < 8) return false;
	for (let i = 0; i < 8; i++) {
		if (buf[i] !== PNG_SIGNATURE[i]) return false;
	}
	return true;
}

function unfilterScanlines(
	raw: Uint8Array,
	height: number,
	stride: number,
	bpp: number,
): Uint8Array {
	const out = new Uint8Array(height * stride);
	let srcPos = 0;
	for (let y = 0; y < height; y++) {
		if (srcPos >= raw.length) {
			throw new Error("PNG IDAT 데이터가 손상되었어요 (스캔라인 부족)");
		}
		const filter = raw[srcPos++]!;
		const rowOffset = y * stride;
		const prevRowOffset = (y - 1) * stride;
		if (srcPos + stride > raw.length) {
			throw new Error("PNG IDAT 데이터가 손상되었어요 (행 길이 부족)");
		}
		for (let x = 0; x < stride; x++) {
			const val = raw[srcPos++]!;
			const left = x >= bpp ? out[rowOffset + x - bpp]! : 0;
			const up = y > 0 ? out[prevRowOffset + x]! : 0;
			const upLeft = y > 0 && x >= bpp ? out[prevRowOffset + x - bpp]! : 0;
			let recon: number;
			if (filter === 0) recon = val;
			else if (filter === 1) recon = (val + left) & 0xff;
			else if (filter === 2) recon = (val + up) & 0xff;
			else if (filter === 3) recon = (val + ((left + up) >> 1)) & 0xff;
			else if (filter === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
			else throw new Error(`지원하지 않는 PNG 필터 타입이에요: ${filter}`);
			out[rowOffset + x] = recon;
		}
	}
	return out;
}

function expandToRgba(
	pixels: Uint8Array,
	width: number,
	height: number,
	colorType: number,
	palette: Uint8Array | null,
	trns: Uint8Array | null,
): Uint8Array {
	const count = width * height;
	const rgba = new Uint8Array(count * 4);
	if (colorType === 6) {
		rgba.set(pixels.subarray(0, count * 4));
		return rgba;
	}
	if (colorType === 2) {
		const trnsR = trns && trns.length >= 6 ? trns[1]! : -1;
		const trnsG = trns && trns.length >= 6 ? trns[3]! : -1;
		const trnsB = trns && trns.length >= 6 ? trns[5]! : -1;
		for (let i = 0; i < count; i++) {
			const r = pixels[i * 3]!;
			const g = pixels[i * 3 + 1]!;
			const b = pixels[i * 3 + 2]!;
			rgba[i * 4] = r;
			rgba[i * 4 + 1] = g;
			rgba[i * 4 + 2] = b;
			rgba[i * 4 + 3] = r === trnsR && g === trnsG && b === trnsB ? 0 : 255;
		}
		return rgba;
	}
	if (colorType === 0) {
		const trnsGray = trns && trns.length >= 2 ? trns[1]! : -1;
		for (let i = 0; i < count; i++) {
			const v = pixels[i]!;
			rgba[i * 4] = v;
			rgba[i * 4 + 1] = v;
			rgba[i * 4 + 2] = v;
			rgba[i * 4 + 3] = v === trnsGray ? 0 : 255;
		}
		return rgba;
	}
	if (colorType === 4) {
		for (let i = 0; i < count; i++) {
			const v = pixels[i * 2]!;
			const a = pixels[i * 2 + 1]!;
			rgba[i * 4] = v;
			rgba[i * 4 + 1] = v;
			rgba[i * 4 + 2] = v;
			rgba[i * 4 + 3] = a;
		}
		return rgba;
	}
	if (colorType === 3) {
		if (!palette) throw new Error("인덱스 PNG에 PLTE 청크가 없어요");
		for (let i = 0; i < count; i++) {
			const idx = pixels[i]!;
			const pOff = idx * 3;
			if (pOff + 2 >= palette.length) {
				throw new Error(`PLTE 범위 초과 인덱스예요: ${idx}`);
			}
			rgba[i * 4] = palette[pOff]!;
			rgba[i * 4 + 1] = palette[pOff + 1]!;
			rgba[i * 4 + 2] = palette[pOff + 2]!;
			rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx]! : 255;
		}
		return rgba;
	}
	throw new Error(`지원하지 않는 PNG 컬러 타입이에요: ${colorType}`);
}

export function decodePngRgba(buf: Uint8Array): PngImage {
	if (!hasPngSignature(buf)) {
		throw new Error("유효한 PNG 파일이 아니에요 (시그니처 불일치)");
	}
	let offset = 8;
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	let interlace = 0;
	let palette: Uint8Array | null = null;
	let trns: Uint8Array | null = null;
	const idatParts: Uint8Array[] = [];

	while (offset + 8 <= buf.length) {
		const length = readU32BE(buf, offset);
		const type = String.fromCharCode(
			buf[offset + 4]!,
			buf[offset + 5]!,
			buf[offset + 6]!,
			buf[offset + 7]!,
		);
		const dataStart = offset + 8;
		const dataEnd = dataStart + length;
		if (dataEnd + 4 > buf.length) {
			throw new Error(`PNG 청크(${type}) 길이가 파일 크기를 초과해요`);
		}
		const chunkData = buf.subarray(dataStart, dataEnd);
		if (type === "IHDR") {
			if (length !== 13) throw new Error("유효하지 않은 IHDR 청크 길이예요");
			width = readU32BE(chunkData, 0);
			height = readU32BE(chunkData, 4);
			bitDepth = chunkData[8]!;
			colorType = chunkData[9]!;
			const compression = chunkData[10]!;
			const filterMethod = chunkData[11]!;
			interlace = chunkData[12]!;
			if (compression !== 0 || filterMethod !== 0) {
				throw new Error("지원하지 않는 PNG 압축/필터 방식이에요");
			}
		} else if (type === "PLTE") {
			palette = new Uint8Array(chunkData);
		} else if (type === "tRNS") {
			trns = new Uint8Array(chunkData);
		} else if (type === "IDAT") {
			idatParts.push(chunkData);
		} else if (type === "IEND") {
			break;
		}
		offset = dataEnd + 4;
	}

	if (width <= 0 || height <= 0) {
		throw new Error("유효하지 않은 PNG 이미지 크기예요");
	}
	if (bitDepth !== 8) {
		throw new Error(`8-bit PNG만 지원해요 (입력: ${bitDepth}-bit)`);
	}
	if (interlace !== 0) {
		throw new Error("인터레이스 PNG는 지원하지 않아요");
	}

	const bppMap: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
	const bpp = bppMap[colorType];
	if (!bpp) {
		throw new Error(`지원하지 않는 PNG 컬러 타입이에요: ${colorType}`);
	}

	const compressed = concatBytes(idatParts);
	const inflated = inflateSync(compressed);
	const stride = width * bpp;
	const pixels = unfilterScanlines(inflated, height, stride, bpp);
	const data = expandToRgba(pixels, width, height, colorType, palette, trns);
	return { width, height, data };
}

export function encodePngRgba(width: number, height: number, data: Uint8Array): Uint8Array {
	if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
		throw new Error(`유효하지 않은 PNG 크기예요: ${width}x${height}`);
	}
	const expected = width * height * 4;
	if (data.length !== expected) {
		throw new Error(`RGBA 버퍼 크기 불일치: expected=${expected}, actual=${data.length}`);
	}
	const stride = width * 4;
	const raw = new Uint8Array(height * (1 + stride));
	for (let y = 0; y < height; y++) {
		const dstRow = y * (1 + stride);
		const srcRow = y * stride;
		raw[dstRow] = 1;
		for (let x = 0; x < stride; x++) {
			const left = x >= 4 ? data[srcRow + x - 4]! : 0;
			raw[dstRow + 1 + x] = (data[srcRow + x]! - left) & 0xff;
		}
	}
	const compressed = new Uint8Array(deflateSync(raw, { level: 6 }));
	const ihdr = new Uint8Array(13);
	writeU32BE(ihdr, 0, width);
	writeU32BE(ihdr, 4, height);
	ihdr[8] = 8;
	ihdr[9] = 6;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	return concatBytes([
		PNG_SIGNATURE,
		makeChunk("IHDR", ihdr),
		makeChunk("IDAT", compressed),
		makeChunk("IEND", new Uint8Array(0)),
	]);
}

export function createMulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export function generatePaperGrainTile(
	size = 256,
	seed = 42,
	opts: { intensity?: number; warmth?: number; fibers?: number } = {},
): PngImage {
	const safeSize = Math.max(32, Math.min(1024, Math.round(size)));
	const intensity = Math.max(0.05, Math.min(1, opts.intensity ?? 0.55));
	const warmth = Math.max(0, Math.min(1, opts.warmth ?? 0.4));
	const fibers = Math.max(0, Math.min(240, Math.round(opts.fibers ?? 90)));
	const rng = createMulberry32(seed);
	const data = new Uint8Array(safeSize * safeSize * 4);

	for (let y = 0; y < safeSize; y++) {
		for (let x = 0; x < safeSize; x++) {
			const idx = (y * safeSize + x) * 4;
			const fine = (rng() - 0.5) * 2;
			const speck = rng() < 0.035 ? -(0.35 + rng() * 0.45) : 0;
			const tooth = Math.sin((x / safeSize) * Math.PI * 16) * Math.cos((y / safeSize) * Math.PI * 16) * 0.08;
			const delta = (fine * 0.28 + speck + tooth) * intensity * 90;
			const base = 248 + delta;
			data[idx] = Math.max(0, Math.min(255, Math.round(base + warmth * 6)));
			data[idx + 1] = Math.max(0, Math.min(255, Math.round(base + warmth * 1)));
			data[idx + 2] = Math.max(0, Math.min(255, Math.round(base - warmth * 10)));
			data[idx + 3] = 255;
		}
	}

	for (let f = 0; f < fibers; f++) {
		let fx = rng() * safeSize;
		let fy = rng() * safeSize;
		const angle = rng() * Math.PI * 2;
		const len = 4 + Math.floor(rng() * 14);
		const dark = rng() < 0.72;
		const shade = dark ? Math.round(180 + rng() * 38) : Math.round(250);
		for (let s = 0; s < len; s++) {
			const px = ((Math.round(fx) % safeSize) + safeSize) % safeSize;
			const py = ((Math.round(fy) % safeSize) + safeSize) % safeSize;
			const idx = (py * safeSize + px) * 4;
			data[idx] = Math.round(data[idx]! * 0.65 + shade * 0.35);
			data[idx + 1] = Math.round(data[idx + 1]! * 0.65 + (shade - 2) * 0.35);
			data[idx + 2] = Math.round(data[idx + 2]! * 0.65 + (shade - 6) * 0.35);
			fx += Math.cos(angle) + (rng() - 0.5) * 0.35;
			fy += Math.sin(angle) + (rng() - 0.5) * 0.35;
		}
	}

	return { width: safeSize, height: safeSize, data };
}

export function generateHalftoneTile(
	size = 128,
	dotSpacing = 12,
	opts: { dotRadius?: number; angleDeg?: number; alpha?: number } = {},
): PngImage {
	const safeSize = Math.max(24, Math.min(512, Math.round(size)));
	const spacing = Math.max(4, dotSpacing);
	const radius = opts.dotRadius ?? spacing * 0.22;
	const alpha = Math.max(8, Math.min(255, Math.round((opts.alpha ?? 0.32) * 255)));
	const cells = Math.max(2, Math.round(safeSize / spacing));
	const cellSize = safeSize / cells;
	const data = new Uint8Array(safeSize * safeSize * 4);

	for (let y = 0; y < safeSize; y++) {
		for (let x = 0; x < safeSize; x++) {
			const rowIdx = Math.floor(y / cellSize);
			const offsetX = rowIdx % 2 === 1 ? cellSize * 0.5 : 0;
			const localX = ((x + offsetX) % cellSize) - cellSize * 0.5;
			const localY = (y % cellSize) - cellSize * 0.5;
			const dist = Math.hypot(localX, localY);
			const coverage = Math.max(0, Math.min(1, radius + 0.7 - dist));
			if (coverage > 0) {
				const idx = (y * safeSize + x) * 4;
				data[idx] = 28;
				data[idx + 1] = 26;
				data[idx + 2] = 34;
				data[idx + 3] = Math.round(coverage * alpha);
			}
		}
	}

	return { width: safeSize, height: safeSize, data };
}

export function stitchPngGrid(
	images: readonly PngImage[],
	cols: number,
	opts: {
		cellWidth?: number;
		cellHeight?: number;
		padding?: number;
		margin?: number;
		bgRgba?: readonly [number, number, number, number];
	} = {},
): PngImage {
	if (images.length === 0) throw new Error("합칠 이미지가 비어 있어요");
	const safeCols = Math.max(1, Math.min(images.length, Math.round(cols)));
	const rows = Math.ceil(images.length / safeCols);
	const cellWidth = Math.max(32, Math.round(opts.cellWidth ?? images[0]!.width));
	const cellHeight = Math.max(32, Math.round(opts.cellHeight ?? images[0]!.height));
	const padding = Math.max(0, Math.round(opts.padding ?? 4));
	const margin = Math.max(0, Math.round(opts.margin ?? 4));
	const bg = opts.bgRgba ?? [17, 17, 20, 255];

	const outW = margin * 2 + safeCols * cellWidth + (safeCols - 1) * padding;
	const outH = margin * 2 + rows * cellHeight + (rows - 1) * padding;
	const out = new Uint8Array(outW * outH * 4);
	for (let i = 0; i < outW * outH; i++) {
		out[i * 4] = bg[0];
		out[i * 4 + 1] = bg[1];
		out[i * 4 + 2] = bg[2];
		out[i * 4 + 3] = bg[3];
	}

	for (let i = 0; i < images.length; i++) {
		const img = images[i]!;
		const col = i % safeCols;
		const row = Math.floor(i / safeCols);
		const scale = Math.min(cellWidth / img.width, cellHeight / img.height);
		const drawW = Math.max(1, Math.round(img.width * scale));
		const drawH = Math.max(1, Math.round(img.height * scale));
		const targetX = margin + col * (cellWidth + padding) + Math.floor((cellWidth - drawW) / 2);
		const targetY = margin + row * (cellHeight + padding) + Math.floor((cellHeight - drawH) / 2);

		for (let y = 0; y < drawH; y++) {
			const sy = Math.min(img.height - 1, Math.floor((y / drawH) * img.height));
			for (let x = 0; x < drawW; x++) {
				const sx = Math.min(img.width - 1, Math.floor((x / drawW) * img.width));
				const sIdx = (sy * img.width + sx) * 4;
				const dIdx = ((targetY + y) * outW + (targetX + x)) * 4;
				const sa = img.data[sIdx + 3]! / 255;
				const inv = 1 - sa;
				out[dIdx] = Math.round(img.data[sIdx]! * sa + out[dIdx]! * inv);
				out[dIdx + 1] = Math.round(img.data[sIdx + 1]! * sa + out[dIdx + 1]! * inv);
				out[dIdx + 2] = Math.round(img.data[sIdx + 2]! * sa + out[dIdx + 2]! * inv);
				out[dIdx + 3] = 255;
			}
		}
	}

	return { width: outW, height: outH, data: out };
}
