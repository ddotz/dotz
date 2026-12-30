import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { promptBlocks, promptBlocksAsync, type PromptBlocksOpts, type PromptImageHandle } from "./agy-prompt.ts";

const dir = mkdtempSync(join(tmpdir(), "agy-prompt-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	crcTable[n] = c >>> 0;
}

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const body = Buffer.concat([Buffer.from(type), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body), 0);
	return Buffer.concat([len, body, crc]);
}

function makePng(width: number, height: number, noisy = true): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const stride = 1 + width * 3;
	const raw = Buffer.alloc(height * stride);
	if (noisy) {
		for (let y = 0; y < height; y++) {
			const off = y * stride;
			for (let x = 0; x < width; x++) {
				raw[off + 1 + x * 3] = (x * 17 + y * 31) & 255;
				raw[off + 2 + x * 3] = (x * 13 ^ y * 29) & 255;
				raw[off + 3 + x * 3] = (x * 7 + y * 11) & 255;
			}
		}
	}
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

describe("promptBlocksAsync image normalization", () => {
	test("resizes and compresses large-dimension PNGs into smaller webp blocks", async () => {
		const path = join(dir, "wide.png");
		const orig = makePng(2000, 1200, true);
		writeFileSync(path, orig);
		const text = `look\n[attachment] wide.png (image/png) ${path}`;

		const blocks = await promptBlocksAsync(text, true);
		expect(blocks).toHaveLength(2);
		expect(blocks[1]!.type).toBe("image");
		expect(blocks[1]!.mimeType).toBe("image/webp");
		const outBytes = Buffer.from(blocks[1]!.data, "base64");
		expect(outBytes.length).toBeLessThan(orig.length);

		const outFile = join(dir, "wide-out.webp");
		writeFileSync(outFile, outBytes);
		const meta = await Bun.file(outFile).image().metadata();
		expect(Math.max(meta.width, meta.height)).toBeLessThanOrEqual(1600);
		const jpegOpts: PromptBlocksOpts = { format: "jpeg", quality: 82 };
		const jpegBlocks = await promptBlocksAsync(text, true, jpegOpts);
		expect(jpegBlocks).toHaveLength(2);
		expect(jpegBlocks[1]!.mimeType).toBe("image/jpeg");
		expect(Buffer.from(jpegBlocks[1]!.data, "base64").length).toBeLessThan(orig.length);
	});

	test("compresses heavy PNGs within 1600px without upscaling", async () => {
		const path = join(dir, "heavy-1000.png");
		const orig = makePng(1000, 800, true);
		expect(orig.length).toBeGreaterThan(256 * 1024);
		writeFileSync(path, orig);

		const blocks = await promptBlocksAsync(`[attachment] heavy.png (image/png) ${path}`, true);
		expect(blocks).toHaveLength(2);
		expect(blocks[1]!.mimeType).toBe("image/webp");
		const outBytes = Buffer.from(blocks[1]!.data, "base64");
		expect(outBytes.length).toBeLessThan(orig.length);

		const outFile = join(dir, "heavy-out.webp");
		writeFileSync(outFile, outBytes);
		const meta = await Bun.file(outFile).image().metadata();
		expect(meta.width).toBe(1000);
		expect(meta.height).toBe(800);
	});

	test("keeps original raw bytes and mimeType when compressed result is not smaller", async () => {
		const path = join(dir, "keep-orig.png");
		const orig = makePng(1800, 1000, false);
		writeFileSync(path, orig);

		const bloatedHandle: PromptImageHandle = {
			metadata: async () => ({ width: 1800, height: 1000, format: "png" }),
			resize: () => bloatedHandle,
			webp: () => bloatedHandle,
			jpeg: () => bloatedHandle,
			bytes: async () => new Uint8Array(orig.length + 1024),
		};

		const blocks = await promptBlocksAsync(`[attachment] keep-orig.png (image/png) ${path}`, true, {
			openImage: () => bloatedHandle,
		});
		expect(blocks).toHaveLength(2);
		expect(blocks[1]).toEqual({ type: "image", data: orig.toString("base64"), mimeType: "image/png" });
	});

	test("leaves small images untouched without invoking image re-encoding", async () => {
		const path = join(dir, "tiny.png");
		const orig = makePng(32, 32, false);
		writeFileSync(path, orig);
		let resized = false;
		const spyHandle: PromptImageHandle = {
			metadata: async () => ({ width: 32, height: 32, format: "png" }),
			resize: () => { resized = true; return spyHandle; },
			webp: () => { resized = true; return spyHandle; },
			jpeg: () => { resized = true; return spyHandle; },
			bytes: async () => new Uint8Array([1]),
		};

		const blocks = await promptBlocksAsync(`[attachment] tiny.png (image/png) ${path}`, true, {
			openImage: () => spyHandle,
		});
		expect(resized).toBe(false);
		expect(blocks[1]).toEqual({ type: "image", data: orig.toString("base64"), mimeType: "image/png" });
	});

	test("falls back safely to raw bytes when .image() is unavailable or fails", async () => {
		const path = join(dir, "raw-fallback.png");
		const raw = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
		writeFileSync(path, raw);
		const text = `[attachment] raw-fallback.png (image/png) ${path}`;

		const noImg = await promptBlocksAsync(text, true, { openImage: () => undefined });
		expect(noImg[1]).toEqual({ type: "image", data: raw.toString("base64"), mimeType: "image/png" });

		const realFallback = await promptBlocksAsync(text, true);
		expect(realFallback[1]).toEqual({ type: "image", data: raw.toString("base64"), mimeType: "image/png" });

		const syncBlocks = promptBlocks(text, true);
		expect(syncBlocks[1]).toEqual({ type: "image", data: raw.toString("base64"), mimeType: "image/png" });
	});

	test("skips oversized corrupt images and respects allowImages=false", async () => {
		const big = join(dir, "big-corrupt.png");
		writeFileSync(big, Buffer.alloc(4 * 1024 * 1024 + 1));
		const text = `[attachment] big-corrupt.png (image/png) ${big}`;

		expect(await promptBlocksAsync(text, false)).toEqual([{ type: "text", text }]);
		expect(await promptBlocksAsync(text, true)).toEqual([{ type: "text", text }]);
	});
});
