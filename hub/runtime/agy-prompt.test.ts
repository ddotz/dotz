import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

	test("skips ENAMETOOLONG and ELOOP attachment paths without throwing while keeping valid sibling images", async () => {
		const validPath = join(dir, "ok-sibling.png");
		const orig = makePng(16, 16, false);
		writeFileSync(validPath, orig);
		const tooLong = join(dir, `${"a".repeat(300)}.png`);
		const loopA = join(dir, "loop-a.png");
		const loopB = join(dir, "loop-b.png");
		symlinkSync(loopB, loopA);
		symlinkSync(loopA, loopB);
		const text = [
			`[attachment] long.png (image/png) ${tooLong}`,
			`[attachment] loop.png (image/png) ${loopA}`,
			`[attachment] ok-sibling.png (image/png) ${validPath}`,
		].join("\n");

		const syncBlocks = promptBlocks(text, true);
		expect(syncBlocks).toHaveLength(2);
		expect(syncBlocks[1]).toEqual({ type: "image", data: orig.toString("base64"), mimeType: "image/png" });

		const asyncBlocks = await promptBlocksAsync(text, true);
		expect(asyncBlocks).toHaveLength(2);
		expect(asyncBlocks[1]).toEqual({ type: "image", data: orig.toString("base64"), mimeType: "image/png" });
	});

	test("normalizes image/jpg and MIME hints with parameters in both sync and async prompt blocks", async () => {
		const jpgPath = join(dir, "alias.jpg");
		const pngParamPath = join(dir, "param.png");
		const binPath = join(dir, "photo.bin");
		const pngBytes = makePng(24, 24, false);
		const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
		writeFileSync(jpgPath, jpgBytes);
		writeFileSync(pngParamPath, pngBytes);
		writeFileSync(binPath, pngBytes);

		const text = [
			`[attachment] alias.jpg (image/jpg) ${jpgPath}`,
			`[attachment] param.png (image/png;charset=utf-8) ${pngParamPath}`,
			`[attachment] photo.bin (image/png; charset=utf-8) ${binPath}`,
		].join("\n");

		const syncBlocks = promptBlocks(text, true);
		expect(syncBlocks).toHaveLength(4);
		expect(syncBlocks.slice(1).map(b => b.mimeType)).toEqual(["image/jpeg", "image/png", "image/png"]);

		const asyncBlocks = await promptBlocksAsync(text, true);
		expect(asyncBlocks).toHaveLength(4);
		expect(asyncBlocks.slice(1).map(b => b.mimeType)).toEqual(["image/jpeg", "image/png", "image/png"]);
	});

	test("caps concurrent image normalization to at most 4 in flight across 8 candidates", async () => {
		const files: string[] = [];
		const raw = makePng(32, 32, false);
		for (let i = 0; i < 8; i++) {
			const f = join(dir, `cap-${i}.png`);
			writeFileSync(f, raw);
			files.push(f);
		}
		const text = files.map((f, i) => `[attachment] cap-${i}.png (image/png) ${f}`).join("\n");
		let inFlight = 0;
		let maxInFlight = 0;
		const gates: (() => void)[] = [];

		const openImage = (): PromptImageHandle => {
			const handle: PromptImageHandle = {
				metadata: async () => {
					inFlight++;
					if (inFlight > maxInFlight) maxInFlight = inFlight;
					await new Promise<void>(resolve => {
						gates.push(resolve);
						if (gates.length === 4 || inFlight === 4) {
							queueMicrotask(() => {
								for (const g of gates.splice(0)) g();
							});
						}
					});
					inFlight--;
					return { width: 32, height: 32, format: "png" };
				},
				resize: () => handle,
				webp: () => handle,
				jpeg: () => handle,
				bytes: async () => new Uint8Array(raw),
			};
			return handle;
		};

		const blocks = await promptBlocksAsync(text, true, { openImage });
		expect(maxInFlight).toBeLessThanOrEqual(4);
		expect(blocks).toHaveLength(5);
	});
});
