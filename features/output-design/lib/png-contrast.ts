import { inflateSync } from "node:zlib";

export type Rgb = [number, number, number];
export type Rect = { x: number; y: number; width: number; height: number };
export type DecodedPng = { width: number; height: number; channels: 3 | 4; data: Uint8Array };
export type ContrastResult = {
	ratio: number;
	medianRatio: number;
	conservativeRatio: number;
	bgRgb: Rgb;
	samples: number;
};

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

function unfilterRows(raw: Uint8Array, width: number, rows: number, channels: 3 | 4): Uint8Array {
	const stride = width * channels;
	const data = new Uint8Array(rows * stride);
	for (let y = 0; y < rows; y++) {
		const filter = raw[y * (stride + 1)];
		const rs = y * stride;
		const ss = y * (stride + 1) + 1;
		const pr = rs - stride;
		if (filter === 0) {
			data.set(raw.subarray(ss, ss + stride), rs);
		} else if (filter === 1) {
			for (let x = 0; x < channels; x++) data[rs + x] = raw[ss + x];
			for (let x = channels; x < stride; x++) data[rs + x] = (raw[ss + x] + data[rs + x - channels]) & 0xff;
		} else if (filter === 2) {
			if (y === 0) data.set(raw.subarray(ss, ss + stride), rs);
			else for (let x = 0; x < stride; x++) data[rs + x] = (raw[ss + x] + data[pr + x]) & 0xff;
		} else if (filter === 3) {
			if (y === 0) {
				for (let x = 0; x < channels; x++) data[rs + x] = raw[ss + x];
				for (let x = channels; x < stride; x++) data[rs + x] = (raw[ss + x] + (data[rs + x - channels] >> 1)) & 0xff;
			} else {
				for (let x = 0; x < channels; x++) data[rs + x] = (raw[ss + x] + (data[pr + x] >> 1)) & 0xff;
				for (let x = channels; x < stride; x++) data[rs + x] = (raw[ss + x] + ((data[rs + x - channels] + data[pr + x]) >> 1)) & 0xff;
			}
		} else if (filter === 4) {
			if (y === 0) {
				for (let x = 0; x < channels; x++) data[rs + x] = raw[ss + x];
				for (let x = channels; x < stride; x++) data[rs + x] = (raw[ss + x] + data[rs + x - channels]) & 0xff;
			} else {
				for (let x = 0; x < channels; x++) data[rs + x] = (raw[ss + x] + data[pr + x]) & 0xff;
				for (let x = channels; x < stride; x++) {
					const a = data[rs + x - channels];
					const b = data[pr + x];
					const c = data[pr + x - channels];
					const p = a + b - c;
					const pa = p >= a ? p - a : a - p;
					const pb = p >= b ? p - b : b - p;
					const pc = p >= c ? p - c : c - p;
					const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
					data[rs + x] = (raw[ss + x] + pred) & 0xff;
				}
			}
		} else {
			throw new Error(`Unsupported PNG filter type: ${filter}`);
		}
	}
	return data;
}

export function decodePng(buf: Uint8Array, maxRow?: number): DecodedPng {
	if (buf.length < 33) throw new Error("PNG buffer too short");
	for (let i = 0; i < 8; i++) {
		if (buf[i] !== PNG_SIG[i]) throw new Error("Invalid PNG signature");
	}
	const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	let width = 0;
	let height = 0;
	let channels: 3 | 4 = 4;
	let hasIhdr = false;
	const idatChunks: Uint8Array[] = [];
	let offset = 8;
	while (offset + 12 <= buf.length) {
		const length = dv.getUint32(offset);
		const end = offset + 8 + length;
		if (end + 4 > buf.length) throw new Error("Truncated PNG chunk");
		const type = String.fromCharCode(buf[offset + 4], buf[offset + 5], buf[offset + 6], buf[offset + 7]);
		if (type === "IHDR") {
			if (length < 13) throw new Error("Invalid IHDR chunk");
			width = dv.getUint32(offset + 8);
			height = dv.getUint32(offset + 12);
			const bitDepth = buf[offset + 16];
			const colorType = buf[offset + 17];
			const compression = buf[offset + 18];
			const filterMethod = buf[offset + 19];
			const interlace = buf[offset + 20];
			if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
			if (colorType === 2) channels = 3;
			else if (colorType === 6) channels = 4;
			else throw new Error(`Unsupported PNG color type: ${colorType}`);
			if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
				throw new Error("Unsupported PNG compression, filter method, or interlace");
			}
			hasIhdr = true;
		} else if (type === "IDAT") {
			idatChunks.push(buf.subarray(offset + 8, end));
		} else if (type === "IEND") {
			break;
		}
		offset = end + 4;
	}
	if (!hasIhdr || width === 0 || height === 0 || idatChunks.length === 0) {
		throw new Error("Incomplete PNG data");
	}
	let compressed: Uint8Array;
	if (idatChunks.length === 1) {
		compressed = idatChunks[0];
	} else {
		const totalLen = idatChunks.reduce((sum, c) => sum + c.length, 0);
		compressed = new Uint8Array(totalLen);
		let pos = 0;
		for (const c of idatChunks) {
			compressed.set(c, pos);
			pos += c.length;
		}
	}
	const raw = new Uint8Array(inflateSync(compressed));
	const expected = height * (1 + width * channels);
	if (raw.length < expected) throw new Error("Truncated PNG scanlines");
	const rows = maxRow === undefined ? height : Math.max(0, Math.min(height, Math.ceil(maxRow)));
	const data = unfilterRows(raw, width, rows, channels);
	return { width, height: rows, channels, data };
}

export function relativeLuminance(rgb: readonly [number, number, number]): number {
	const lin = (v: number) => {
		const s = v / 255;
		return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
}

export function contrastRatio(a: readonly [number, number, number], b: readonly [number, number, number]): number {
	const l1 = relativeLuminance(a);
	const l2 = relativeLuminance(b);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function blendOver(fg: Rgb, bg: Rgb, alpha: number): Rgb {
	if (alpha >= 0.999) return fg;
	const inv = 1 - alpha;
	return [fg[0] * alpha + bg[0] * inv, fg[1] * alpha + bg[1] * inv, fg[2] * alpha + bg[2] * inv];
}

export function measureRegionContrast(
	png: DecodedPng,
	rect: Rect,
	fg: Rgb,
	dpr = 1,
	alpha = 1,
): ContrastResult | null {
	const x0 = Math.max(0, Math.floor(rect.x * dpr));
	const y0 = Math.max(0, Math.floor(rect.y * dpr));
	const x1 = Math.min(png.width, Math.ceil((rect.x + rect.width) * dpr));
	const y1 = Math.min(png.height, Math.ceil((rect.y + rect.height) * dpr));
	if (x1 <= x0 || y1 <= y0) return null;
	const stepX = Math.max(1, Math.floor((x1 - x0) / 24));
	const stepY = Math.max(1, Math.floor((y1 - y0) / 12));
	const all: Rgb[] = [];
	const bgOnly: Rgb[] = [];
	const { width, channels, data } = png;
	for (let y = y0; y < y1; y += stepY) {
		const rowOff = y * width;
		for (let x = x0; x < x1; x += stepX) {
			const idx = (rowOff + x) * channels;
			const rgb: Rgb = [data[idx], data[idx + 1], data[idx + 2]];
			all.push(rgb);
			const eff = blendOver(fg, rgb, alpha);
			const dr = rgb[0] - eff[0];
			const dg = rgb[1] - eff[1];
			const db = rgb[2] - eff[2];
			if (dr * dr + dg * dg + db * db >= 1024) bgOnly.push(rgb);
		}
	}
	if (all.length === 0) return null;
	const pool = bgOnly.length >= all.length * 0.2 ? bgOnly : all;
	const scored = pool.map((rgb) => ({
		rgb,
		ratio: contrastRatio(blendOver(fg, rgb, alpha), rgb),
	}));
	scored.sort((a, b) => a.ratio - b.ratio);
	const p25 = scored[Math.min(scored.length - 1, Math.floor(scored.length * 0.25))];
	const p50 = scored[Math.min(scored.length - 1, Math.floor(scored.length * 0.5))];
	return {
		ratio: p25.ratio,
		medianRatio: p50.ratio,
		conservativeRatio: p25.ratio,
		bgRgb: p25.rgb,
		samples: all.length,
	};
}
