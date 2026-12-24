import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { contrastRatio, decodePng, measureRegionContrast, relativeLuminance } from "../lib/png-contrast.ts";

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(buf: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.length);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, data.length);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(data, 8);
	dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	if (pb <= pc) return b;
	return c;
}

function encodePng(width: number, height: number, channels: 3 | 4, pixels: Uint8Array, filterType: 0 | 1 | 2 | 3 | 4 = 0, splitIdat = false): Uint8Array {
	const stride = width * channels;
	const raw = new Uint8Array(height * (1 + stride));
	for (let y = 0; y < height; y++) {
		const dstRow = y * (1 + stride);
		const srcRow = y * stride;
		raw[dstRow] = filterType;
		for (let x = 0; x < stride; x++) {
			const cur = pixels[srcRow + x];
			const a = x >= channels ? pixels[srcRow + x - channels] : 0;
			const b = y > 0 ? pixels[srcRow - stride + x] : 0;
			const c = x >= channels && y > 0 ? pixels[srcRow - stride + x - channels] : 0;
			let pred = 0;
			if (filterType === 1) pred = a;
			else if (filterType === 2) pred = b;
			else if (filterType === 3) pred = (a + b) >> 1;
			else if (filterType === 4) pred = paeth(a, b, c);
			raw[dstRow + 1 + x] = (cur - pred) & 0xff;
		}
	}
	const ihdr = new Uint8Array(13);
	const dv = new DataView(ihdr.buffer);
	dv.setUint32(0, width);
	dv.setUint32(4, height);
	ihdr[8] = 8;
	ihdr[9] = channels === 4 ? 6 : 2;
	const compressed = new Uint8Array(deflateSync(raw));
	const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
	const chunks: Uint8Array[] = [sig, makeChunk("IHDR", ihdr)];
	if (splitIdat && compressed.length > 4) {
		const mid = Math.floor(compressed.length / 2);
		chunks.push(makeChunk("IDAT", compressed.subarray(0, mid)));
		chunks.push(makeChunk("IDAT", compressed.subarray(mid)));
	} else {
		chunks.push(makeChunk("IDAT", compressed));
	}
	chunks.push(makeChunk("IEND", new Uint8Array(0)));
	const total = chunks.reduce((s, c) => s + c.length, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.length;
	}
	return out;
}

describe("decodePng", () => {
	test("decodes 8-bit RGB and RGBA across all 5 PNG scanline filters and multi-IDAT", () => {
		const w = 13;
		const h = 9;
		for (const ch of [3, 4] as const) {
			const pixels = new Uint8Array(w * h * ch);
			for (let y = 0; y < h; y++) {
				for (let x = 0; x < w; x++) {
					const i = (y * w + x) * ch;
					pixels[i] = (x * 19 + y * 31) & 0xff;
					pixels[i + 1] = (x * 43 + y * 17 + 50) & 0xff;
					pixels[i + 2] = (x * 7 + y * 59 + 100) & 0xff;
					if (ch === 4) pixels[i + 3] = 255;
				}
			}
			for (const filter of [0, 1, 2, 3, 4] as const) {
				const png = encodePng(w, h, ch, pixels, filter, filter === 4);
				const decoded = decodePng(png);
				expect(decoded.width).toBe(w);
				expect(decoded.height).toBe(h);
				expect(decoded.channels).toBe(ch);
				expect(decoded.data).toEqual(pixels);
			}
		}
	});

	test("rejects invalid PNG signature", () => {
		expect(() => decodePng(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]))).toThrow();
	});
});

describe("WCAG contrast calculation", () => {
	test("computes standard WCAG 2.1 luminance and contrast ratios", () => {
		expect(relativeLuminance([0, 0, 0])).toBeCloseTo(0, 5);
		expect(relativeLuminance([255, 255, 255])).toBeCloseTo(1, 5);
		expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 3);
		expect(contrastRatio([118, 118, 118], [255, 255, 255])).toBeGreaterThan(4.5);
		expect(contrastRatio([170, 170, 170], [255, 255, 255])).toBeLessThan(2.5);
	});

	test("detects low and high contrast over decoded PNG pixels with dpr scaling", () => {
		const w = 80;
		const h = 40;
		const pixels = new Uint8Array(w * h * 4);
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x++) {
				const i = (y * w + x) * 4;
				const dark = x >= 40;
				pixels[i] = dark ? 18 : 242;
				pixels[i + 1] = dark ? 20 : 244;
				pixels[i + 2] = dark ? 24 : 246;
				pixels[i + 3] = 255;
			}
		}
		for (let y = 10; y < 30; y++) {
			for (let x = 10; x < 16; x++) {
				const i = (y * w + x) * 4;
				pixels[i] = 20;
				pixels[i + 1] = 20;
				pixels[i + 2] = 20;
			}
		}
		const decoded = decodePng(encodePng(w, h, 4, pixels, 4));
		const highOnLight = measureRegionContrast(decoded, { x: 2, y: 2, width: 16, height: 16 }, [20, 20, 20], 2);
		expect(highOnLight).not.toBeNull();
		expect(highOnLight!.ratio).toBeGreaterThan(15);

		const lowOnLight = measureRegionContrast(decoded, { x: 2, y: 2, width: 16, height: 16 }, [185, 185, 185], 2);
		expect(lowOnLight).not.toBeNull();
		expect(lowOnLight!.ratio).toBeLessThan(2);

		const highOnDark = measureRegionContrast(decoded, { x: 22, y: 2, width: 16, height: 16 }, [255, 255, 255], 2);
		expect(highOnDark).not.toBeNull();
		expect(highOnDark!.ratio).toBeGreaterThan(15);

		const sameAsBg = measureRegionContrast(decoded, { x: 22, y: 2, width: 16, height: 16 }, [18, 20, 24], 2);
		expect(sameAsBg).not.toBeNull();
		expect(sameAsBg!.ratio).toBeLessThan(1.1);

		const offscreen = measureRegionContrast(decoded, { x: 500, y: 500, width: 20, height: 20 }, [0, 0, 0], 2);
		expect(offscreen).toBeNull();
	});

	test("uses conservative percentile to catch low-contrast region on split gradient", () => {
		const w = 100;
		const h = 40;
		const pixels = new Uint8Array(w * h * 3);
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x++) {
				const v = Math.round((x / (w - 1)) * 255);
				const i = (y * w + x) * 3;
				pixels[i] = v;
				pixels[i + 1] = v;
				pixels[i + 2] = v;
			}
		}
		const decoded = decodePng(encodePng(w, h, 3, pixels, 3));
		const res = measureRegionContrast(decoded, { x: 0, y: 0, width: 100, height: 40 }, [255, 255, 255], 1);
		expect(res).not.toBeNull();
		expect(res!.ratio).toBeLessThan(3);
	});
});
