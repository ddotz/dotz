import { readFileSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";

export type ParsedPng = {
	width: number;
	height: number;
	bitDepth: number;
	colorType: number;
	interlace: number;
	plte: Uint8Array | null;
	trns: Uint8Array | null;
	idat: Buffer;
};

const PNG_SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ADAM7_X0 = [0, 4, 0, 2, 0, 1, 0];
const ADAM7_Y0 = [0, 0, 4, 0, 2, 0, 1];
const ADAM7_DX = [8, 8, 4, 4, 2, 2, 1];
const ADAM7_DY = [8, 8, 8, 4, 4, 2, 2];

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		}
		table[n] = c >>> 0;
	}
	return table;
})();

function makePngChunk(type: string, data: Uint8Array): Buffer {
	const typeBuf = Buffer.from(type, "ascii");
	const lenBuf = Buffer.alloc(4);
	lenBuf.writeUInt32BE(data.length, 0);
	let crc = 0xffffffff;
	for (let i = 0; i < 4; i++) crc = CRC_TABLE[(crc ^ typeBuf[i]!) & 0xff]! ^ (crc >>> 8);
	for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
	return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function parsePng(buf: Buffer): ParsedPng | null {
	if (buf.length < 33) return null;
	for (let i = 0; i < 8; i++) {
		if (buf[i] !== PNG_SIGNATURE[i]) return null;
	}
	let offset = 8;
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = -1;
	let interlace = 0;
	let plte: Uint8Array | null = null;
	let trns: Uint8Array | null = null;
	const idatParts: Buffer[] = [];

	while (offset + 12 <= buf.length) {
		const length = buf.readUInt32BE(offset);
		const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
		const dataStart = offset + 8;
		const dataEnd = dataStart + length;
		if (dataEnd + 4 > buf.length) break;

		if (type === "IHDR" && length >= 13) {
			width = buf.readUInt32BE(dataStart);
			height = buf.readUInt32BE(dataStart + 4);
			bitDepth = buf[dataStart + 8]!;
			colorType = buf[dataStart + 9]!;
			interlace = buf[dataStart + 12]!;
		} else if (type === "PLTE") {
			plte = buf.subarray(dataStart, dataEnd);
		} else if (type === "tRNS") {
			trns = buf.subarray(dataStart, dataEnd);
		} else if (type === "IDAT") {
			idatParts.push(buf.subarray(dataStart, dataEnd));
		} else if (type === "IEND") {
			break;
		}
		offset = dataEnd + 4;
	}

	if (width <= 0 || height <= 0 || colorType < 0 || idatParts.length === 0) return null;
	const idat = idatParts.length === 1 ? idatParts[0]! : Buffer.concat(idatParts);
	return { width, height, bitDepth, colorType, interlace, plte, trns, idat };
}

function channelsForColorType(colorType: number): number {
	if (colorType === 0 || colorType === 3) return 1;
	if (colorType === 2) return 3;
	if (colorType === 4) return 2;
	if (colorType === 6) return 4;
	return 0;
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	return pb <= pc ? b : c;
}

function unfilterRow(
	filterType: number,
	raw: Uint8Array,
	rawOffset: number,
	curr: Uint8Array,
	prev: Uint8Array,
	rowBytes: number,
	bpp: number,
): void {
	if (filterType === 0) {
		curr.set(raw.subarray(rawOffset, rawOffset + rowBytes), 0);
		return;
	}
	if (filterType === 1) {
		for (let i = 0; i < rowBytes; i++) {
			curr[i] = (raw[rawOffset + i]! + (i >= bpp ? curr[i - bpp]! : 0)) & 0xff;
		}
		return;
	}
	if (filterType === 2) {
		for (let i = 0; i < rowBytes; i++) curr[i] = (raw[rawOffset + i]! + prev[i]!) & 0xff;
		return;
	}
	if (filterType === 3) {
		for (let i = 0; i < rowBytes; i++) {
			const left = i >= bpp ? curr[i - bpp]! : 0;
			curr[i] = (raw[rawOffset + i]! + ((left + prev[i]!) >>> 1)) & 0xff;
		}
		return;
	}
	for (let i = 0; i < rowBytes; i++) {
		const left = i >= bpp ? curr[i - bpp]! : 0;
		const up = prev[i]!;
		const upLeft = i >= bpp ? prev[i - bpp]! : 0;
		curr[i] = (raw[rawOffset + i]! + paethPredictor(left, up, upLeft)) & 0xff;
	}
}

function readSubByteSample(row: Uint8Array, x: number, bitDepth: number): number {
	if (bitDepth === 8) return row[x]!;
	const perByte = 8 / bitDepth;
	const byteVal = row[Math.floor(x / perByte)]!;
	const shift = 8 - bitDepth - (x % perByte) * bitDepth;
	return (byteVal >>> shift) & ((1 << bitDepth) - 1);
}

export function iteratePngRows(
	png: ParsedPng,
	onRow: (row: Uint8Array, rowWidth: number, passY: number, passIndex: number) => void,
): void {
	const inflated = inflateSync(png.idat);
	const channels = channelsForColorType(png.colorType);
	if (channels === 0) throw new Error(`Unsupported PNG colorType: ${png.colorType}`);
	const bpp = Math.max(1, Math.ceil((channels * png.bitDepth) / 8));
	const passes = png.interlace === 1 ? 7 : 1;
	let offset = 0;

	for (let pass = 0; pass < passes; pass++) {
		const pw = png.interlace === 1 ? Math.ceil((png.width - ADAM7_X0[pass]!) / ADAM7_DX[pass]!) : png.width;
		const ph = png.interlace === 1 ? Math.ceil((png.height - ADAM7_Y0[pass]!) / ADAM7_DY[pass]!) : png.height;
		if (pw <= 0 || ph <= 0) continue;

		const rowBytes = Math.ceil((pw * channels * png.bitDepth) / 8);
		let prev = new Uint8Array(rowBytes);
		let curr = new Uint8Array(rowBytes);

		for (let y = 0; y < ph; y++) {
			if (offset >= inflated.length) break;
			const filterType = inflated[offset++]!;
			if (offset + rowBytes > inflated.length) break;
			unfilterRow(filterType, inflated, offset, curr, prev, rowBytes, bpp);
			offset += rowBytes;
			onRow(curr, pw, y, pass);
			const swap = prev;
			prev = curr;
			curr = swap;
		}
	}
}

export function countRowTransparent(
	row: Uint8Array,
	rowWidth: number,
	colorType: number,
	bitDepth: number,
	trns: Uint8Array | null,
): number {
	let count = 0;
	if (colorType === 6) {
		if (bitDepth === 8) {
			for (let x = 0; x < rowWidth; x++) if (row[x * 4 + 3]! < 255) count++;
			return count;
		}
		for (let x = 0; x < rowWidth; x++) {
			const off = x * 8 + 6;
			if (((row[off]! << 8) | row[off + 1]!) < 65535) count++;
		}
		return count;
	}
	if (colorType === 4) {
		if (bitDepth === 8) {
			for (let x = 0; x < rowWidth; x++) if (row[x * 2 + 1]! < 255) count++;
			return count;
		}
		for (let x = 0; x < rowWidth; x++) {
			const off = x * 4 + 2;
			if (((row[off]! << 8) | row[off + 1]!) < 65535) count++;
		}
		return count;
	}
	if (colorType === 3 && trns) {
		for (let x = 0; x < rowWidth; x++) {
			const idx = readSubByteSample(row, x, bitDepth);
			if ((idx < trns.length ? trns[idx]! : 255) < 255) count++;
		}
		return count;
	}
	if (colorType === 2 && trns && trns.length >= 6) {
		const tr = (trns[0]! << 8) | trns[1]!;
		const tg = (trns[2]! << 8) | trns[3]!;
		const tb = (trns[4]! << 8) | trns[5]!;
		if (bitDepth === 8) {
			for (let x = 0; x < rowWidth; x++) {
				const off = x * 3;
				if (row[off] === (tr & 0xff) && row[off + 1] === (tg & 0xff) && row[off + 2] === (tb & 0xff)) count++;
			}
			return count;
		}
		for (let x = 0; x < rowWidth; x++) {
			const off = x * 6;
			const r = (row[off]! << 8) | row[off + 1]!;
			const g = (row[off + 2]! << 8) | row[off + 3]!;
			const b = (row[off + 4]! << 8) | row[off + 5]!;
			if (r === tr && g === tg && b === tb) count++;
		}
		return count;
	}
	if (colorType === 0 && trns && trns.length >= 2) {
		const tg = (trns[0]! << 8) | trns[1]!;
		if (bitDepth === 16) {
			for (let x = 0; x < rowWidth; x++) if (((row[x * 2]! << 8) | row[x * 2 + 1]!) === tg) count++;
			return count;
		}
		const key = tg & ((1 << bitDepth) - 1);
		for (let x = 0; x < rowWidth; x++) if (readSubByteSample(row, x, bitDepth) === key) count++;
	}
	return count;
}

function scaleGraySampleToByte(sample: number, bitDepth: number): number {
	if (bitDepth === 8) return sample;
	if (bitDepth === 16) return sample >>> 8;
	return Math.round((sample * 255) / ((1 << bitDepth) - 1));
}

export function decodePngToRgba(filePath: string): { width: number; height: number; rgba: Uint8Array } {
	const png = parsePng(readFileSync(filePath));
	if (!png) throw new Error(`Not a valid PNG file: ${filePath}`);
	const rgba = new Uint8Array(png.width * png.height * 4);
	const { colorType, bitDepth, plte, trns } = png;
	const trnsR = trns && trns.length >= 6 ? ((trns[0]! << 8) | trns[1]!) : -1;
	const trnsG = trns && trns.length >= 6 ? ((trns[2]! << 8) | trns[3]!) : -1;
	const trnsB = trns && trns.length >= 6 ? ((trns[4]! << 8) | trns[5]!) : -1;
	const trnsGray = trns && trns.length >= 2 ? ((trns[0]! << 8) | trns[1]!) : -1;

	iteratePngRows(png, (row, rowWidth, passY, passIndex) => {
		const targetY = png.interlace === 1 ? ADAM7_Y0[passIndex]! + passY * ADAM7_DY[passIndex]! : passY;
		const xStart = png.interlace === 1 ? ADAM7_X0[passIndex]! : 0;
		const xStep = png.interlace === 1 ? ADAM7_DX[passIndex]! : 1;

		for (let x = 0; x < rowWidth; x++) {
			const targetX = xStart + x * xStep;
			const outOff = (targetY * png.width + targetX) * 4;
			if (colorType === 6) {
				const s = bitDepth === 8 ? x * 4 : x * 8;
				const step = bitDepth === 8 ? 1 : 2;
				rgba[outOff] = row[s]!;
				rgba[outOff + 1] = row[s + step]!;
				rgba[outOff + 2] = row[s + step * 2]!;
				rgba[outOff + 3] = row[s + step * 3]!;
			} else if (colorType === 2) {
				if (bitDepth === 8) {
					const s = x * 3;
					const r = row[s]!;
					const g = row[s + 1]!;
					const b = row[s + 2]!;
					rgba[outOff] = r;
					rgba[outOff + 1] = g;
					rgba[outOff + 2] = b;
					rgba[outOff + 3] = trns && r === (trnsR & 0xff) && g === (trnsG & 0xff) && b === (trnsB & 0xff) ? 0 : 255;
				} else {
					const s = x * 6;
					const r16 = (row[s]! << 8) | row[s + 1]!;
					const g16 = (row[s + 2]! << 8) | row[s + 3]!;
					const b16 = (row[s + 4]! << 8) | row[s + 5]!;
					rgba[outOff] = row[s]!;
					rgba[outOff + 1] = row[s + 2]!;
					rgba[outOff + 2] = row[s + 4]!;
					rgba[outOff + 3] = trns && r16 === trnsR && g16 === trnsG && b16 === trnsB ? 0 : 255;
				}
			} else if (colorType === 4) {
				const g = bitDepth === 8 ? row[x * 2]! : row[x * 4]!;
				rgba[outOff] = g;
				rgba[outOff + 1] = g;
				rgba[outOff + 2] = g;
				rgba[outOff + 3] = bitDepth === 8 ? row[x * 2 + 1]! : row[x * 4 + 2]!;
			} else if (colorType === 3) {
				const idx = readSubByteSample(row, x, bitDepth);
				const pOff = idx * 3;
				rgba[outOff] = plte && pOff + 2 < plte.length ? plte[pOff]! : 0;
				rgba[outOff + 1] = plte && pOff + 2 < plte.length ? plte[pOff + 1]! : 0;
				rgba[outOff + 2] = plte && pOff + 2 < plte.length ? plte[pOff + 2]! : 0;
				rgba[outOff + 3] = trns && idx < trns.length ? trns[idx]! : 255;
			} else if (colorType === 0) {
				const sample = bitDepth === 16 ? ((row[x * 2]! << 8) | row[x * 2 + 1]!) : readSubByteSample(row, x, bitDepth);
				const g = scaleGraySampleToByte(sample, bitDepth);
				rgba[outOff] = g;
				rgba[outOff + 1] = g;
				rgba[outOff + 2] = g;
				rgba[outOff + 3] = trns && sample === trnsGray ? 0 : 255;
			}
		}
	});
	return { width: png.width, height: png.height, rgba };
}

export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
	const rowBytes = width * 4;
	const stride = 1 + rowBytes;
	const raw = Buffer.allocUnsafe(stride * height);
	for (let y = 0; y < height; y++) {
		const dstRow = y * stride;
		const srcRow = y * rowBytes;
		raw[dstRow] = 1;
		for (let i = 0; i < rowBytes; i++) {
			raw[dstRow + 1 + i] = (rgba[srcRow + i]! - (i >= 4 ? rgba[srcRow + i - 4]! : 0)) & 0xff;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const compressed = deflateSync(raw, { level: 6 });
	return Buffer.concat([
		Buffer.from(PNG_SIGNATURE),
		makePngChunk("IHDR", ihdr),
		makePngChunk("IDAT", compressed),
		makePngChunk("IEND", Buffer.alloc(0)),
	]);
}
