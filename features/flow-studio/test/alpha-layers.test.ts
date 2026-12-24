import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
	encodeRgbaPng,
	extractTransparentPng,
	inspectPngAlpha,
	type PngAlphaInspection,
	type TransparentExtractResult,
} from "../lib/alpha.ts";
import { finalizeGeneratedAssets, parseArgv } from "../lib/cli-support.ts";
import { runLayersPipeline, type BuildLayersDeps, type FlowLayersManifest } from "../lib/layers.ts";
import { compileImagePrompt } from "../lib/meta-prompt.ts";
import { buildEditScript, buildGenerateScript } from "../lib/repl-scripts.ts";
import { getProject, nextAssetPath, recordAsset } from "../lib/store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-flow-alpha-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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

function pngChunk(type: string, data: Buffer): Buffer {
	const typeBuf = Buffer.from(type, "ascii");
	const lenBuf = Buffer.alloc(4);
	lenBuf.writeUInt32BE(data.length, 0);
	let crc = 0xffffffff;
	for (const b of typeBuf) crc = CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
	for (const b of data) crc = CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
	return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildCustomPng(opts: {
	width: number;
	height: number;
	colorType: number;
	scanlines: Buffer;
	extraChunks?: { type: string; data: Buffer }[];
}): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(opts.width, 0);
	ihdr.writeUInt32BE(opts.height, 4);
	ihdr[8] = 8;
	ihdr[9] = opts.colorType;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;
	const chunks: Buffer[] = [PNG_SIG, pngChunk("IHDR", ihdr)];
	for (const c of opts.extraChunks ?? []) {
		chunks.push(pngChunk(c.type, c.data));
	}
	chunks.push(pngChunk("IDAT", deflateSync(opts.scanlines)));
	chunks.push(pngChunk("IEND", Buffer.alloc(0)));
	return Buffer.concat(chunks);
}

function makeOpaqueRgbSubjectPng(
	width: number,
	height: number,
	bg: [number, number, number],
	fg: [number, number, number],
): Buffer {
	const stride = 1 + width * 3;
	const raw = Buffer.alloc(stride * height);
	const x0 = Math.floor(width * 0.3);
	const x1 = Math.ceil(width * 0.7);
	const y0 = Math.floor(height * 0.3);
	const y1 = Math.ceil(height * 0.7);
	for (let y = 0; y < height; y++) {
		const rowOff = y * stride;
		raw[rowOff] = 0;
		for (let x = 0; x < width; x++) {
			const isFg = x >= x0 && x < x1 && y >= y0 && y < y1;
			const col = isFg ? fg : bg;
			const off = rowOff + 1 + x * 3;
			raw[off] = col[0];
			raw[off + 1] = col[1];
			raw[off + 2] = col[2];
		}
	}
	return buildCustomPng({ width, height, colorType: 2, scanlines: raw });
}

function makeSolidRgbaBuffer(
	width: number,
	height: number,
	fill: (x: number, y: number) => [number, number, number, number],
): Uint8Array {
	const rgba = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const [r, g, b, a] = fill(x, y);
			const off = (y * width + x) * 4;
			rgba[off] = r;
			rgba[off + 1] = g;
			rgba[off + 2] = b;
			rgba[off + 3] = a;
		}
	}
	return rgba;
}

describe("PNG alpha inspection and transparent extraction", () => {
	test("inspectPngAlpha distinguishes RGB, opaque RGBA, transparent RGBA, grayscale-alpha, tRNS palette, and non-PNG", () => {
		const dir = makeTempDir();

		const rgbPath = join(dir, "rgb.png");
		writeFileSync(rgbPath, makeOpaqueRgbSubjectPng(16, 16, [255, 255, 255], [220, 40, 40]));
		const rgbInfo: PngAlphaInspection = inspectPngAlpha(rgbPath);
		expect(rgbInfo.isPng).toBe(true);
		expect(rgbInfo.colorType).toBe(2);
		expect(rgbInfo.width).toBe(16);
		expect(rgbInfo.height).toBe(16);
		expect(rgbInfo.hasAlphaChannel).toBe(false);
		expect(rgbInfo.hasTransparency).toBe(false);
		expect(rgbInfo.transparentRatio).toBe(0);
		expect(rgbInfo.rgbaVerified).toBe(false);

		const opaqueRgbaPath = join(dir, "opaque-rgba.png");
		const opaquePixels = makeSolidRgbaBuffer(16, 16, () => [120, 180, 240, 255]);
		writeFileSync(opaqueRgbaPath, encodeRgbaPng(16, 16, opaquePixels));
		const opaqueRgbaInfo = inspectPngAlpha(opaqueRgbaPath);
		expect(opaqueRgbaInfo.isPng).toBe(true);
		expect(opaqueRgbaInfo.colorType).toBe(6);
		expect(opaqueRgbaInfo.hasAlphaChannel).toBe(true);
		expect(opaqueRgbaInfo.hasTransparency).toBe(false);
		expect(opaqueRgbaInfo.transparentRatio).toBe(0);
		expect(opaqueRgbaInfo.rgbaVerified).toBe(false);

		const transparentRgbaPath = join(dir, "transparent-rgba.png");
		const halfPixels = makeSolidRgbaBuffer(16, 16, (_x, y) => (y < 8 ? [0, 0, 0, 0] : [200, 60, 40, 255]));
		writeFileSync(transparentRgbaPath, encodeRgbaPng(16, 16, halfPixels));
		const transInfo = inspectPngAlpha(transparentRgbaPath);
		expect(transInfo.isPng).toBe(true);
		expect(transInfo.colorType).toBe(6);
		expect(transInfo.hasAlphaChannel).toBe(true);
		expect(transInfo.hasTransparency).toBe(true);
		expect(transInfo.transparentRatio).toBeCloseTo(0.5, 4);
		expect(transInfo.rgbaVerified).toBe(true);

		const gaRaw = Buffer.alloc((1 + 4 * 2) * 4);
		for (let y = 0; y < 4; y++) {
			const off = y * (1 + 8);
			gaRaw[off] = 0;
			for (let x = 0; x < 4; x++) {
				gaRaw[off + 1 + x * 2] = 128;
				gaRaw[off + 2 + x * 2] = x < 2 ? 0 : 255;
			}
		}
		const gaPath = join(dir, "ga.png");
		writeFileSync(gaPath, buildCustomPng({ width: 4, height: 4, colorType: 4, scanlines: gaRaw }));
		const gaInfo = inspectPngAlpha(gaPath);
		expect(gaInfo.colorType).toBe(4);
		expect(gaInfo.hasAlphaChannel).toBe(true);
		expect(gaInfo.hasTransparency).toBe(true);
		expect(gaInfo.transparentRatio).toBeCloseTo(0.5, 4);
		expect(gaInfo.rgbaVerified).toBe(false);

		const idxRaw = Buffer.alloc((1 + 4) * 2);
		idxRaw[0] = 0;
		idxRaw[1] = 0;
		idxRaw[2] = 1;
		idxRaw[3] = 0;
		idxRaw[4] = 1;
		idxRaw[5] = 0;
		idxRaw[6] = 1;
		idxRaw[7] = 1;
		idxRaw[8] = 1;
		idxRaw[9] = 1;
		const plte = Buffer.from([255, 255, 255, 200, 30, 30]);
		const trns = Buffer.from([0, 255]);
		const idxPath = join(dir, "idx-trns.png");
		writeFileSync(
			idxPath,
			buildCustomPng({
				width: 4,
				height: 2,
				colorType: 3,
				scanlines: idxRaw,
				extraChunks: [
					{ type: "PLTE", data: plte },
					{ type: "tRNS", data: trns },
				],
			}),
		);
		const idxInfo = inspectPngAlpha(idxPath);
		expect(idxInfo.colorType).toBe(3);
		expect(idxInfo.hasAlphaChannel).toBe(true);
		expect(idxInfo.hasTransparency).toBe(true);
		expect(idxInfo.transparentRatio).toBeCloseTo(0.25, 4);
		expect(idxInfo.rgbaVerified).toBe(false);

		const jpgPath = join(dir, "fake.jpg");
		writeFileSync(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
		const jpgInfo = inspectPngAlpha(jpgPath);
		expect(jpgInfo.isPng).toBe(false);
		expect(jpgInfo.hasAlphaChannel).toBe(false);
		expect(jpgInfo.hasTransparency).toBe(false);
		expect(jpgInfo.rgbaVerified).toBe(false);
	});

	test("extractTransparentPng removes solid border background with pure TS engine while preserving original file", () => {
		const dir = makeTempDir();
		const inputPath = join(dir, "opaque.png");
		const outputPath = join(dir, "cutout-pure.png");
		const originalBytes = makeOpaqueRgbSubjectPng(32, 32, [255, 255, 255], [210, 45, 55]);
		writeFileSync(inputPath, originalBytes);

		const res: TransparentExtractResult = extractTransparentPng(inputPath, outputPath, { engine: "pure" });
		expect(res.ok).toBe(true);
		expect(res.engine).toBe("pure");
		expect(res.converted).toBe(true);
		expect(res.alpha.isPng).toBe(true);
		expect(res.alpha.colorType).toBe(6);
		expect(res.alpha.hasAlphaChannel).toBe(true);
		expect(res.alpha.hasTransparency).toBe(true);
		expect(res.alpha.rgbaVerified).toBe(true);
		expect(res.alpha.transparentRatio).toBeGreaterThan(0.6);
		expect(res.alpha.transparentRatio).toBeLessThan(0.95);
		expect(readFileSync(inputPath).equals(originalBytes)).toBe(true);

		const alreadyOut = join(dir, "already-copy.png");
		const copyRes = extractTransparentPng(outputPath, alreadyOut, { engine: "pure" });
		expect(copyRes.engine).toBe("copy");
		expect(copyRes.converted).toBe(false);
		expect(copyRes.alpha.rgbaVerified).toBe(true);

		const gaRaw = Buffer.alloc((1 + 4 * 2) * 4);
		for (let y = 0; y < 4; y++) {
			const off = y * (1 + 8);
			gaRaw[off] = 0;
			for (let x = 0; x < 4; x++) {
				gaRaw[off + 1 + x * 2] = 160;
				gaRaw[off + 2 + x * 2] = x < 2 ? 0 : 255;
			}
		}
		const gaIn = join(dir, "ga-in.png");
		const gaOut = join(dir, "ga-rgba.png");
		writeFileSync(gaIn, buildCustomPng({ width: 4, height: 4, colorType: 4, scanlines: gaRaw }));
		const gaRes = extractTransparentPng(gaIn, gaOut, { engine: "pure" });
		expect(gaRes.alpha.colorType).toBe(6);
		expect(gaRes.alpha.rgbaVerified).toBe(true);
		expect(gaRes.alpha.transparentRatio).toBeCloseTo(0.5, 4);

		expect(() => extractTransparentPng(inputPath, inputPath, { engine: "pure" })).toThrow();
	});

	test("extractTransparentPng removes chroma-key background with ImageMagick engine on PNG and JPEG inputs", () => {
		const dir = makeTempDir();
		const pngInput = join(dir, "chroma.png");
		const pngOutput = join(dir, "cutout-magick.png");
		const chromaBytes = makeOpaqueRgbSubjectPng(40, 40, [0, 255, 0], [35, 70, 210]);
		writeFileSync(pngInput, chromaBytes);

		const res = extractTransparentPng(pngInput, pngOutput, { engine: "magick" });
		expect(res.ok).toBe(true);
		expect(res.engine).toBe("magick");
		expect(res.converted).toBe(true);
		expect(res.alpha.colorType).toBe(6);
		expect(res.alpha.rgbaVerified).toBe(true);
		expect(res.alpha.hasTransparency).toBe(true);
		expect(res.alpha.transparentRatio).toBeGreaterThan(0.55);
		expect(res.alpha.transparentRatio).toBeLessThan(0.95);
		expect(readFileSync(pngInput).equals(chromaBytes)).toBe(true);

		const jpgInput = join(dir, "opaque.jpg");
		const mkJpg = Bun.spawnSync(["magick", pngInput, "-quality", "95", jpgInput], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
		});
		expect(mkJpg.exitCode).toBe(0);
		const jpgOutput = join(dir, "from-jpg-rgba.png");
		const jpgRes = extractTransparentPng(jpgInput, jpgOutput, { engine: "magick" });
		expect(jpgRes.ok).toBe(true);
		expect(jpgRes.alpha.isPng).toBe(true);
		expect(jpgRes.alpha.colorType).toBe(6);
		expect(jpgRes.alpha.rgbaVerified).toBe(true);
	});
});

describe("transparent prompt and REPL script selectors", () => {
	test("compileImagePrompt with transparent: true enforces isolated subject and uniform solid background", () => {
		const normal = compileImagePrompt({ subject: "세라믹 찻잔", aspect: "1:1", style: "photoreal" });
		const transparent = compileImagePrompt({
			subject: "세라믹 찻잔",
			aspect: "1:1",
			style: "photoreal",
			transparent: true,
		});
		expect(transparent.prompt).toContain("single isolated subject");
		expect(transparent.prompt).toMatch(/uniform solid|pure white|#FFFFFF/i);
		expect(transparent.prompt).toMatch(/shadow/i);
		expect(transparent.koSummary).toContain("투명");
		expect(normal.prompt).not.toContain("#FFFFFF");

		const whiteSubject = compileImagePrompt({
			subject: "무광 흰색 세라믹 머그컵",
			aspect: "1:1",
			style: "photoreal",
			transparent: true,
		});
		expect(whiteSubject.prompt).toContain("single isolated subject");
		expect(whiteSubject.prompt).not.toContain("#FFFFFF");
		expect(whiteSubject.prompt).toMatch(/#14213D|deep studio navy|contrasting/i);
	});

	test("buildGenerateScript supports both new agent chat /image input and legacy textbox selector", () => {
		const script = buildGenerateScript({
			kind: "image",
			prompt: "Minimalist ceramic cup on solid background",
			aspect: "1:1",
			count: 1,
			outputPath: "/tmp/gen.png",
		});
		expect(script).toContain("목표를 설명하고");
		expect(script).toContain("/image");
		expect(script).toContain("이미지를 설명하세요");
		expect(script).toContain("locateDirectPromptBox");
		expect(script).toContain("const promptBox = await fillGeneratePrompt(");
		expect(script).toContain("무엇을 만들고 싶으신가요|What would you like to create");
		expect(() => new Function(`return (async () => {\n${script}\n});`)).not.toThrow();
	});

	test("buildEditScript supports Flow native NB3 remove_bg and extract_object flows as valid async JS", () => {
		const removeBgScript = buildEditScript({
			editUrl: "https://flow.google.com/project/p1/edit/a1",
			kind: "image",
			prompt: "Remove background",
			aspect: "1:1",
			objectAction: "remove_bg",
			outputPath: "/tmp/nobg.png",
		});
		expect(removeBgScript).toContain('button[aria-label="추출"]');
		expect(removeBgScript).toContain("selectPrimaryForegroundObject");
		expect(removeBgScript).toContain(".extract-panel button");
		expect(removeBgScript).toContain('img[alt*="타일"]');
		expect(removeBgScript).toContain("배경");
		expect(removeBgScript).toContain("Remove");
		expect(removeBgScript).toContain("NB3");
		expect(removeBgScript).toContain("완료");
		expect(removeBgScript).toContain('"objectAction":"remove_bg"');
		expect(() => new Function(`return (async () => {\n${removeBgScript}\n});`)).not.toThrow();

		const extractScript = buildEditScript({
			editUrl: "https://flow.google.com/project/p1/edit/a1",
			kind: "image",
			prompt: "Extract Teapot",
			aspect: "16:9",
			objectAction: "extract_object",
			objectName: "Teapot",
			transform: { objectName: "Teapot", srcBbox: [300, 350, 600, 750], dstBbox: [300, 350, 600, 750] },
			historyIndex: 0,
			outputPath: "/tmp/teapot.png",
		});
		expect(extractScript).toContain("selectNativeObject");
		expect(extractScript).toContain('"historyIndex":0');
		expect(extractScript).toContain("openExtractedLibraryAsset");
		expect(extractScript).toContain('button[aria-label="추출"]');
		expect(extractScript).toContain("추출");
		expect(extractScript).toContain("NB3");
		expect(extractScript).toContain("완료");
		expect(extractScript).toContain('"objectAction":"extract_object"');
		expect(() => new Function(`return (async () => {\n${extractScript}\n});`)).not.toThrow();
	});
});

describe("layers separation pipeline and CLI flags", () => {
	test("runLayersPipeline inspects missing objects, extracts per-object RGBA PNGs, inpaints background, and writes layers.json", () => {
		const dir = makeTempDir();
		const srcPath = nextAssetPath(dir, "proj-layers", "image", 1);
		mkdirSync(join(dir, "flow", "projects", "proj-layers"), { recursive: true });
		const sourceBytes = makeOpaqueRgbSubjectPng(32, 32, [240, 240, 240], [40, 120, 220]);
		writeFileSync(srcPath, sourceBytes);

		recordAsset(
			dir,
			{ projectId: "proj-layers", projectUrl: "https://flow.google.com/project/proj-layers", title: "Tea Scene" },
			{
				assetId: "asset-v1",
				kind: "image",
				prompt: "Table with teapot and mug",
				editUrl: "https://flow.google.com/project/proj-layers/edit/asset-v1",
				localPath: srcPath,
				aspect: "16:9",
			},
		);

		const inspected: string[] = [];
		const extracted: string[] = [];
		const deleted: string[] = [];
		const deps: BuildLayersDeps = {
			alphaEngine: "pure",
			inspectObjects: ({ asset }) => {
				inspected.push(asset.assetId);
				return {
					ok: true,
					objects: [
						{ name: "Teapot", bbox: [200, 300, 500, 700] },
						{ name: "Mug", bbox: [580, 420, 780, 720] },
						{ name: "Spoon", bbox: [800, 620, 900, 700] },
					],
				};
			},
			extractObjectLayer: ({ object, outputPath }) => {
				extracted.push(object.name);
				const fg: [number, number, number] = object.name === "Teapot" ? [200, 50, 50] : [50, 90, 200];
				writeFileSync(outputPath, makeOpaqueRgbSubjectPng(32, 32, [255, 255, 255], fg));
				return { ok: true, filePath: outputPath };
			},
			deleteObjectFromAsset: ({ object, outputPath, editUrl }) => {
				deleted.push(`${object.name}@${editUrl}`);
				writeFileSync(outputPath, makeOpaqueRgbSubjectPng(32, 32, [235, 230, 220], [235, 230, 220]));
				return {
					ok: true,
					filePath: outputPath,
					editUrl: `https://flow.google.com/project/proj-layers/edit/after-del-${deleted.length}`,
				};
			},
		};

		const outDir = join(dir, "custom-layers-out");
		const res = runLayersPipeline(
			{
				dataDir: dir,
				projectId: "proj-layers",
				assetId: "asset-v1",
				objects: ["Teapot", "Mug"],
				outDir,
			},
			deps,
		);

		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(inspected).toEqual(["asset-v1"]);
		expect(extracted).toEqual(["Teapot", "Mug"]);
		expect(deleted).toEqual([
			"Teapot@https://flow.google.com/project/proj-layers/edit/asset-v1",
			"Mug@https://flow.google.com/project/proj-layers/edit/after-del-1",
		]);
		expect(getProject(dir, "proj-layers")?.assets[0]?.objects).toHaveLength(3);
		expect(readFileSync(srcPath).equals(sourceBytes)).toBe(true);

		expect(existsSync(res.manifestPath)).toBe(true);
		const manifest = JSON.parse(readFileSync(res.manifestPath, "utf8")) as FlowLayersManifest;
		expect(manifest.projectId).toBe("proj-layers");
		expect(manifest.assetId).toBe("asset-v1");
		expect(manifest.layers).toHaveLength(3);

		const bg = manifest.layers[0]!;
		expect(bg.role).toBe("background");
		expect(bg.id).toBe("background");
		expect(bg.bbox).toEqual([0, 0, 1000, 1000]);
		expect(existsSync(bg.path)).toBe(true);

		const teapot = manifest.layers[1]!;
		expect(teapot.role).toBe("object");
		expect(teapot.name).toBe("Teapot");
		expect(teapot.bbox).toEqual([200, 300, 500, 700]);
		expect(teapot.rgbaVerified).toBe(true);
		expect(teapot.transparentRatio).toBeGreaterThan(0.5);
		expect(inspectPngAlpha(teapot.path).rgbaVerified).toBe(true);

		const mug = manifest.layers[2]!;
		expect(mug.role).toBe("object");
		expect(mug.name).toBe("Mug");
		expect(mug.bbox).toEqual([580, 420, 780, 720]);
		expect(mug.rgbaVerified).toBe(true);
		expect(inspectPngAlpha(mug.path).rgbaVerified).toBe(true);
	});

	test("runLayersPipeline selects base version containing requested objects and converts JPEG background to real PNG", () => {
		const dir = makeTempDir();
		const srcV1 = join(dir, "v1-scene.png");
		const srcV2 = join(dir, "v2-cutout.png");
		const bgPng = makeOpaqueRgbSubjectPng(24, 24, [150, 120, 90], [180, 140, 100]);
		writeFileSync(srcV1, bgPng);
		writeFileSync(srcV2, bgPng);

		const bgJpg = join(dir, "inpaint.jpg");
		const mk = Bun.spawnSync(["magick", srcV1, "-quality", "92", bgJpg], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
		expect(mk.exitCode).toBe(0);

		recordAsset(
			dir,
			{ projectId: "proj-multi-ver", projectUrl: "https://flow.google.com/project/proj-multi-ver", title: "Multi Ver" },
			{
				assetId: "asset-base",
				kind: "image",
				version: 1,
				prompt: "Table with Teapot and Mug",
				editUrl: "https://flow.google.com/project/proj-multi-ver/edit/asset-base",
				localPath: srcV1,
				aspect: "16:9",
				objects: [
					{ name: "Teapot", bbox: [150, 300, 500, 800] },
					{ name: "Mug", bbox: [600, 450, 820, 820] },
				],
			},
		);
		recordAsset(
			dir,
			{ projectId: "proj-multi-ver", projectUrl: "https://flow.google.com/project/proj-multi-ver", title: "Multi Ver" },
			{
				assetId: "asset-base",
				kind: "image",
				version: 2,
				parentAssetId: "asset-base",
				prompt: "Remove background via Flow native NB3",
				editUrl: "https://flow.google.com/project/proj-multi-ver/edit/asset-base",
				localPath: srcV2,
				aspect: "16:9",
				objects: [{ name: "Teapot", bbox: [150, 300, 500, 800] }],
			},
		);

		const seenHistoryIdx: Array<number | undefined> = [];
		const outDir = join(dir, "layers-out");
		const res = runLayersPipeline(
			{ dataDir: dir, projectId: "proj-multi-ver", objects: ["Teapot", "Mug"], outDir },
			{
				alphaEngine: "pure",
				extractObjectLayer: ({ asset, outputPath }) => {
					expect(asset.version).toBe(1);
					writeFileSync(outputPath, encodeRgbaPng(24, 24, makeSolidRgbaBuffer(24, 24, (x, y) => (x >= 6 && x < 18 && y >= 6 && y < 18 ? [200, 50, 50, 255] : [0, 0, 0, 0]))));
					return { ok: true, filePath: outputPath };
				},
				deleteObjectFromAsset: ({ editUrl, historyIndex, outputPath }) => {
					seenHistoryIdx.push(historyIndex);
					writeFileSync(outputPath, readFileSync(bgJpg));
					return { ok: true, filePath: outputPath, editUrl };
				},
			},
		);
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.manifest.version).toBe(1);
		expect(seenHistoryIdx).toEqual([0, undefined]);
		expect(inspectPngAlpha(res.manifest.layers[0]!.path).isPng).toBe(true);
	});

	test("parseArgv and CLI smoke tests handle transparent, remove-bg, extract-object, and layers", () => {
		const parsed = parseArgv([
			"generate",
			"--transparent",
			"--text",
			"ceramic cup",
			"--allow-paid-export",
			"--json",
		]);
		expect(parsed.command).toBe("generate");
		expect(parsed.flags.transparent).toBe(true);
		expect(parsed.flags["allow-paid-export"]).toBe(true);
		expect(parsed.flags.text).toBe("ceramic cup");

		const parsedEdit = parseArgv([
			"edit",
			"--project",
			"p1",
			"--remove-bg",
			"--json",
		]);
		expect(parsedEdit.flags["remove-bg"]).toBe(true);
		expect(parsedEdit.flags.json).toBe(true);

		const cliPath = join(import.meta.dir, "..", "bin", "flow.ts");
		const dir = makeTempDir();

		const helpProc = Bun.spawnSync(["bun", cliPath, "--help"], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
			env: { ...process.env, DOTZ_DIR: dir },
		});
		expect(helpProc.exitCode).toBe(0);
		expect(Buffer.from(helpProc.stdout).toString("utf8")).toContain("layers");

		const briefProc = Bun.spawnSync(
			["bun", cliPath, "brief", "--kind", "image", "--text", "1:1 실사 세라믹 컵", "--transparent", "--data-dir", dir, "--json"],
			{
				stdout: "pipe",
				stderr: "pipe",
				timeout: 15_000,
				env: { ...process.env, DOTZ_DIR: dir },
			},
		);
		expect(briefProc.exitCode).toBe(0);
		const briefOut = JSON.parse(Buffer.from(briefProc.stdout).toString("utf8")) as {
			compiled: { prompt: string; koSummary: string };
		};
		expect(briefOut.compiled.prompt).toContain("#FFFFFF");
		expect(briefOut.compiled.koSummary).toContain("투명");

		const conflictProc = Bun.spawnSync(
			["bun", cliPath, "edit", "--project", "p1", "--remove-bg", "--extract-object", "Cup", "--data-dir", dir],
			{
				stdout: "pipe",
				stderr: "pipe",
				timeout: 15_000,
				env: { ...process.env, DOTZ_DIR: dir },
			},
		);
		expect(conflictProc.exitCode).toBe(1);
		expect(Buffer.from(conflictProc.stderr).toString("utf8")).toContain("--remove-bg");

		const inboxDir = join(dir, "flow", "inbox");
		mkdirSync(inboxDir, { recursive: true });
		const dlFile = join(inboxDir, "opaque-dl.png");
		const dlBytes = makeOpaqueRgbSubjectPng(32, 32, [255, 255, 255], [200, 40, 40]);
		writeFileSync(dlFile, dlBytes);
		const finalized = finalizeGeneratedAssets({
			dataDir: dir,
			result: {
				ok: true,
				projectId: "proj-trans",
				assetId: "asset-t1",
				projectUrl: "https://flow.google.com/project/proj-trans",
				editUrl: "https://flow.google.com/project/proj-trans/edit/asset-t1",
				outputPath: dlFile,
				downloadedPath: dlFile,
			},
			kind: "image",
			stagingPath: dlFile,
			title: "Transparent Test",
			prompt: "Isolated cup",
			koSummary: "투명 컵",
			aspect: "1:1",
			resolution: "2K",
			transparent: true,
		});
		expect(finalized).toHaveLength(1);
		const outItem = finalized[0]!;
		expect(outItem.alpha?.rgbaVerified).toBe(true);
		expect(outItem.alpha?.hasTransparency).toBe(true);
		expect(outItem.alpha?.transparentRatio).toBeGreaterThan(0.5);
		expect(outItem.deliveredPath).not.toBe(outItem.asset.localPath);
		expect(readFileSync(outItem.asset.localPath).equals(dlBytes)).toBe(true);
		expect(inspectPngAlpha(outItem.deliveredPath).rgbaVerified).toBe(true);
	});
});
