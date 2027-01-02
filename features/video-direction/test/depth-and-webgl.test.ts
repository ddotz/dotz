import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { dispatchVideoCli } from "../lib/cli.ts";
import {
	DEPTH_PARALLAX_FRAGMENT_GLSL,
	DEPTH_PARALLAX_VERTEX_GLSL,
	buildWebglPreviewHtml,
} from "../lib/compose-webgl-shader.ts";
import {
	evaluateCompose25dFrame,
	exportCompose25dRemotion,
	lintCompose25dSpec,
	probeDepthRenderPython,
	renderCompose25d,
	type Compose25dSpec,
} from "../lib/compose25d.ts";
import {
	DEPTH_ANYTHING_DEFAULT_MODEL,
	estimateDepthMap,
	generateLayeredDepthMap,
	probeDepthEngine,
	resolveDepthEngineVenvDir,
	resolveDepthPythonPath,
	type DepthRunner,
} from "../lib/depth-map.ts";

const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-depth-webgl-"));
	createdTmp.push(dir);
	return dir;
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

function crc32(parts: Uint8Array[]): number {
	let c = 0xffffffff;
	for (const p of parts) {
		for (let i = 0; i < p.length; i++) {
			c ^= p[i]!;
			for (let b = 0; b < 8; b++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(type, 4, 4, "ascii");
	const tail = Buffer.alloc(4);
	tail.writeUInt32BE(crc32([head.subarray(4, 8), data]), 0);
	return Buffer.concat([head, data, tail]);
}

function writeGrayPng(filePath: string, width: number, height: number, pixels: Uint8Array): void {
	const raw = Buffer.allocUnsafe((width + 1) * height);
	for (let y = 0; y < height; y++) {
		raw[y * (width + 1)] = 0;
		raw.set(pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 0;
	const buf = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
	writeFileSync(filePath, buf);
}

function decodeUnfilteredGrayPng(filePath: string): { width: number; height: number; bitDepth: number; colorType: number; pixels: Uint8Array } {
	const buf = readFileSync(filePath);
	expect(Array.from(buf.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	let off = 8;
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = -1;
	const idats: Buffer[] = [];
	while (off + 12 <= buf.length) {
		const len = buf.readUInt32BE(off);
		const type = buf.subarray(off + 4, off + 8).toString("ascii");
		const start = off + 8;
		const end = start + len;
		if (type === "IHDR") {
			width = buf.readUInt32BE(start);
			height = buf.readUInt32BE(start + 4);
			bitDepth = buf[start + 8]!;
			colorType = buf[start + 9]!;
		} else if (type === "IDAT") {
			idats.push(buf.subarray(start, end));
		} else if (type === "IEND") {
			break;
		}
		off = end + 4;
	}
	const raw = inflateSync(Buffer.concat(idats));
	const pixels = new Uint8Array(width * height);
	for (let y = 0; y < height; y++) {
		pixels.set(raw.subarray(y * (width + 1) + 1, (y + 1) * (width + 1)), y * width);
	}
	return { width, height, bitDepth, colorType, pixels };
}

async function writeSvgPng(svg: string, width: number, outPath: string): Promise<void> {
	const { Resvg } = await import("@resvg/resvg-js");
	const png = new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().asPng();
	writeFileSync(outPath, png);
}

async function decodePngRgbaViaResvg(filePath: string, width: number, height: number): Promise<Uint8Array> {
	const { Resvg } = await import("@resvg/resvg-js");
	const b64 = readFileSync(filePath).toString("base64");
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><image href="data:image/png;base64,${b64}" width="${width}" height="${height}" preserveAspectRatio="none"/></svg>`;
	return new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().pixels;
}

test("layered 깊이맵 생성·8비트 그레이스케일 PNG 검증(근경 > 원경)·캐시 적중을 검증해요", async () => {
	const dir = makeTempDir();
	const scenePng = join(dir, "scene.png");
	const cutoutPng = join(dir, "cutout.png");
	const sceneDepth = join(dir, "scene-depth.png");
	const cutoutDepth = join(dir, "cutout-depth.png");

	await writeSvgPng(
		`<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="45" fill="#1b2640"/><rect y="45" width="160" height="45" fill="#d8b482"/></svg>`,
		160,
		scenePng,
	);
	await writeSvgPng(
		`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><circle cx="60" cy="60" r="32" fill="#e06c50"/></svg>`,
		120,
		cutoutPng,
	);

	const res = await estimateDepthMap({ inputPath: scenePng, outputPath: sceneDepth, mode: "layered" });
	expect(res.ok).toBe(true);
	expect(res.usedMode).toBe("layered");
	expect(res.cached).toBe(false);
	expect(res.width).toBe(160);
	expect(res.height).toBe(90);

	const decoded = decodeUnfilteredGrayPng(sceneDepth);
	expect(decoded.bitDepth).toBe(8);
	expect(decoded.colorType).toBe(0);

	let topSum = 0;
	let topN = 0;
	let botSum = 0;
	let botN = 0;
	for (let y = 0; y < decoded.height; y++) {
		for (let x = 0; x < decoded.width; x++) {
			const v = decoded.pixels[y * decoded.width + x]!;
			if (y < 20) {
				topSum += v;
				topN++;
			} else if (y >= decoded.height - 20) {
				botSum += v;
				botN++;
			}
		}
	}
	expect(botSum / botN).toBeGreaterThan(topSum / topN + 80);

	const cachedRes = await estimateDepthMap({ inputPath: scenePng, outputPath: sceneDepth, mode: "layered" });
	expect(cachedRes.cached).toBe(true);

	const forcedRes = await estimateDepthMap({ inputPath: scenePng, outputPath: sceneDepth, mode: "layered", force: true });
	expect(forcedRes.cached).toBe(false);

	const cutRes = await generateLayeredDepthMap(cutoutPng, cutoutDepth);
	expect(cutRes.maxDepth).toBeGreaterThan(180);
	const cutDecoded = decodeUnfilteredGrayPng(cutoutDepth);
	const centerVal = cutDecoded.pixels[60 * cutDecoded.width + 60]!;
	const cornerVal = cutDecoded.pixels[2 * cutDecoded.width + 2]!;
	expect(centerVal).toBeGreaterThan(cornerVal + 140);
});

test("DepthRunner DI 호출 경로, venv 경로 우선 규칙, 미설치 에러 안내 및 auto 폴백을 검증해요", async () => {
	const dir = makeTempDir();
	const inputPng = join(dir, "in.png");
	const outDepth = join(dir, "out-depth.png");
	await writeSvgPng(
		`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#446688"/></svg>`,
		80,
		inputPng,
	);

	const venvDir = resolveDepthEngineVenvDir(dir);
	const fakeVenvPython = join(venvDir, "bin", "python");
	mkdirSync(join(venvDir, "bin"), { recursive: true });
	writeFileSync(fakeVenvPython, "#!/bin/sh\nexit 0\n");
	expect(resolveDepthPythonPath(dir)).toBe(fakeVenvPython);

	const missingProbe = await probeDepthEngine({ pythonPath: join(dir, "no-such-python") });
	expect(missingProbe.available).toBe(false);
	expect(missingProbe.setupHint).toContain("video.ts engines setup depth");

	const calls: Array<{ modelId: string; pythonPath: string }> = [];
	const mockRunner: DepthRunner = async input => {
		calls.push({ modelId: input.modelId, pythonPath: input.pythonPath });
		const gray = new Uint8Array(80 * 60).fill(180);
		writeGrayPng(input.outputPath, 80, 60, gray);
		return { exitCode: 0, stdout: JSON.stringify({ ok: true, backend: "mps" }), stderr: "" };
	};

	const daRes = await estimateDepthMap({
		inputPath: inputPng,
		outputPath: outDepth,
		mode: "depth-anything",
		dataDir: dir,
		runner: mockRunner,
	});
	expect(daRes.usedMode).toBe("depth-anything");
	expect(daRes.backend).toBe("mps");
	expect(daRes.fallbackUsed).toBe(false);
	expect(calls.length).toBe(1);
	expect(calls[0]!.modelId).toBe(DEPTH_ANYTHING_DEFAULT_MODEL);
	expect(calls[0]!.pythonPath).toBe(fakeVenvPython);

	const unavailProbe = async (py: string) => ({
		available: false,
		pythonPath: py,
		backends: [],
		mps: false,
		reason: "transformers 미설치",
		setupHint: "video.ts engines setup depth",
	});

	await expect(
		estimateDepthMap({
			inputPath: inputPng,
			outputPath: join(dir, "strict-fail.png"),
			mode: "depth-anything",
			probeFn: unavailProbe,
		}),
	).rejects.toThrow("video.ts engines setup depth");

	await expect(
		estimateDepthMap({
			inputPath: inputPng,
			outputPath: join(dir, "auto-strict-fail.png"),
			mode: "auto",
			strict: true,
			probeFn: unavailProbe,
		}),
	).rejects.toThrow("video.ts engines setup depth");

	const fallbackRes = await estimateDepthMap({
		inputPath: inputPng,
		outputPath: join(dir, "auto-fallback.png"),
		mode: "auto",
		probeFn: unavailProbe,
	});
	expect(fallbackRes.usedMode).toBe("layered");
	expect(fallbackRes.fallbackUsed).toBe(true);
	expect(fallbackRes.warnings.length).toBeGreaterThanOrEqual(1);
	expect(fallbackRes.warnings[0]).toContain("video.ts engines setup depth");
});

test("WebGL2 GLSL 셰이더 핵심 구문·Remotion WebGL2 export·HTML5 프리뷰·3D 카메라 평가를 검증해요", async () => {
	expect(DEPTH_PARALLAX_VERTEX_GLSL).toContain("#version 300 es");
	expect(DEPTH_PARALLAX_FRAGMENT_GLSL).toContain("#version 300 es");
	for (const token of [
		"uniform vec2 uCameraOffset;",
		"uniform float uZoom;",
		"uniform vec2 uTilt;",
		"uniform float uDepthStrength;",
		"uniform float uFocusDepth;",
		"uniform float uBokehStrength;",
		"uniform float uVignette;",
		"uniform float uGrain;",
		"const int RELIEF_STEPS = 10;",
		"reliefParallaxTrace",
		"sampleDepthBokeh",
	]) {
		expect(DEPTH_PARALLAX_FRAGMENT_GLSL).toContain(token);
	}

	const dir = makeTempDir();
	const bgPath = join(dir, "bg.png");
	const depthPath = join(dir, "bg-depth.png");
	await writeSvgPng(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#23344d"/></svg>`, 320, bgPath);
	await generateLayeredDepthMap(bgPath, depthPath);

	const spec: Compose25dSpec = {
		version: 1,
		title: "WebGL2 3D 카메라 테스트",
		renderer: "depth-parallax",
		platform: "youtube",
		width: 320,
		height: 180,
		fps: 24,
		durationSec: 2,
		camera: {
			move: "pan-right",
			panX: 30,
			panY: 8,
			zoomFrom: 1.0,
			zoomTo: 1.05,
			fovDeg: 50,
			yawDeg: 6,
			pitchDeg: 3,
			rollDeg: 2,
			orbitDeg: 8,
		},
		planes: [
			{
				id: "bg",
				role: "bg",
				path: bgPath,
				z: 1.0,
				scale: 1.12,
				depthMap: depthPath,
				depthStrength: 0.08,
				focusDepth: 0.7,
				bokehStrength: 0.25,
			},
		],
	};

	const lintOk = lintCompose25dSpec(spec, { baseDir: dir, checkFiles: true });
	expect(lintOk.ok).toBe(true);

	const badLint = lintCompose25dSpec(
		{
			...spec,
			renderer: "invalid-renderer" as "svg",
			planes: [{ ...spec.planes[0]!, depthMap: join(dir, "missing-depth.png"), depthStrength: 0.9 }],
		},
		{ baseDir: dir, checkFiles: true },
	);
	expect(badLint.ok).toBe(false);
	expect(badLint.issues.some(i => i.code === "C25D-011")).toBe(true);
	expect(badLint.issues.some(i => i.code === "C25D-006")).toBe(true);
	expect(badLint.issues.some(i => i.code === "C25D-012")).toBe(true);

	const fStart = evaluateCompose25dFrame(spec, 0);
	const fMid = evaluateCompose25dFrame(spec, 24);
	const fEnd = evaluateCompose25dFrame(spec, 48);
	expect(fStart.cameraFovDeg).toBe(50);
	expect(fStart.cameraYawDeg).toBeLessThan(0);
	expect(fEnd.cameraYawDeg).toBeGreaterThan(0);
	expect(fMid.cameraRollDeg).toBeGreaterThan(1.5);
	expect(fStart.planes[0]!.depthStrength).toBe(0.08);
	expect(fStart.planes[0]!.focusDepth).toBe(0.7);
	expect(fStart.planes[0]!.bokehStrength).toBe(0.25);

	const outDir = join(dir, "remotion-webgl");
	const exported = exportCompose25dRemotion(spec, outDir);
	expect(exported.ok).toBe(true);
	for (const fname of ["scene25d.json", "depth-shader.ts", "DepthParallaxPlane.tsx", "Composition25D.tsx", "preview-webgl2.html"]) {
		expect(existsSync(join(outDir, fname))).toBe(true);
	}
	expect(readFileSync(join(outDir, "DepthParallaxPlane.tsx"), "utf8")).toContain('getContext("webgl2"');
	expect(readFileSync(join(outDir, "Composition25D.tsx"), "utf8")).toContain("DepthParallaxPlane");
	const previewHtml = buildWebglPreviewHtml(spec);
	expect(previewHtml).toContain("reliefParallaxTrace");
	expect(previewHtml).toContain('getContext("webgl2")');
});

test("실제 깊이 패럴랙스 렌더 픽셀 변위(근경 이동량 > 원경 이동량)와 MP4 스트리밍·폴백을 실측 검증해요", async () => {
	const dir = makeTempDir();
	const w = 320;
	const h = 180;
	const colorPng = join(dir, "parallax-scene.png");
	const depthPng = join(dir, "parallax-depth.png");

	await writeSvgPng(
		[
			`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">`,
			`<rect width="${w}" height="${h}" fill="#121622"/>`,
			`<rect x="140" y="28" width="40" height="36" fill="#2050ff"/>`,
			`<rect x="140" y="114" width="40" height="36" fill="#ff2828"/>`,
			`</svg>`,
		].join(""),
		w,
		colorPng,
	);

	const depthPixels = new Uint8Array(w * h);
	for (let y = 0; y < h; y++) {
		const val = y < h / 2 ? 15 : 245;
		depthPixels.fill(val, y * w, (y + 1) * w);
	}
	writeGrayPng(depthPng, w, h, depthPixels);

	const spec: Compose25dSpec = {
		version: 1,
		title: "깊이 패럴랙스 변위 실측",
		renderer: "depth-parallax",
		platform: "youtube",
		width: w,
		height: h,
		fps: 12,
		durationSec: 1.0,
		camera: {
			move: "pan-right",
			panX: 46,
			panY: 0,
			zoomFrom: 1.0,
			zoomTo: 1.0,
			breatheAmp: 0,
			beatPunchStrength: 0,
			yawDeg: 4,
		},
		planes: [
			{
				id: "scene",
				role: "bg",
				path: colorPng,
				z: 1.0,
				scale: 1.12,
				depthMap: depthPng,
				depthStrength: 0.1,
				focusDepth: 0.9,
				bokehStrength: 0.12,
			},
		],
		atmosphere: { backgroundColor: "#121622", vignette: 0, grain: 0 },
		subtitles: { enabled: false },
	};

	const probe = await probeDepthRenderPython();
	expect(probe.available).toBe(true);

	const pilotDir = join(dir, "pilot-depth");
	const pilotRes = await renderCompose25d(spec, { outPath: pilotDir, baseDir: dir, pilot: true });
	expect(pilotRes.ok).toBe(true);
	expect(pilotRes.rendererUsed).toBe("depth-parallax");
	expect(pilotRes.pilotFrames?.length).toBe(3);

	const startRgba = await decodePngRgbaViaResvg(pilotRes.pilotFrames![0]!, w, h);
	const endRgba = await decodePngRgbaViaResvg(pilotRes.pilotFrames![2]!, w, h);

	const centroidX = (rgba: Uint8Array, pred: (r: number, g: number, b: number) => boolean): number => {
		let sumX = 0;
		let count = 0;
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x++) {
				const o = (y * w + x) * 4;
				if (pred(rgba[o]!, rgba[o + 1]!, rgba[o + 2]!)) {
					sumX += x;
					count++;
				}
			}
		}
		expect(count).toBeGreaterThan(200);
		return sumX / count;
	};

	const isFarBlue = (r: number, g: number, b: number) => b > 170 && r < 80 && g < 120;
	const isNearRed = (r: number, g: number, b: number) => r > 180 && g < 90 && b < 90;

	const farStartX = centroidX(startRgba, isFarBlue);
	const farEndX = centroidX(endRgba, isFarBlue);
	const nearStartX = centroidX(startRgba, isNearRed);
	const nearEndX = centroidX(endRgba, isNearRed);

	const farShift = Math.abs(farEndX - farStartX);
	const nearShift = Math.abs(nearEndX - nearStartX);
	expect(nearShift).toBeGreaterThan(farShift + 6);

	const mp4Path = join(dir, "depth-out.mp4");
	const mp4Res = await renderCompose25d(spec, { outPath: mp4Path, baseDir: dir });
	expect(mp4Res.ok).toBe(true);
	expect(mp4Res.rendererUsed).toBe("depth-parallax");
	expect(mp4Res.frameCount).toBe(12);
	expect(existsSync(mp4Path)).toBe(true);
	expect(readFileSync(mp4Path).subarray(4, 8).toString("ascii")).toBe("ftyp");

	const autoFallbackRes = await renderCompose25d(
		{ ...spec, renderer: "auto" },
		{ outPath: join(dir, "pilot-svg-fb"), baseDir: dir, pilot: true, pythonPath: join(dir, "missing-py") },
	);
	expect(autoFallbackRes.rendererUsed).toBe("svg");
	expect((autoFallbackRes.warnings ?? []).length).toBeGreaterThanOrEqual(1);

	await expect(
		renderCompose25d(spec, {
			outPath: join(dir, "pilot-strict-err"),
			baseDir: dir,
			pilot: true,
			pythonPath: join(dir, "missing-py"),
		}),
	).rejects.toThrow("depth-parallax");
});

test("CLI: depth probe/estimate(--mode layered) 및 compose render --renderer 라우팅을 검증해요", async () => {
	const dir = makeTempDir();
	const img = join(dir, "in.png");
	const depthOut = join(dir, "out-depth.png");
	const px = new Uint8Array(32 * 24).fill(180);
	writeGrayPng(img, 32, 24, px);

	const deps = { dataDir: dir, repoRoot: process.cwd() };
	const probeRes = await dispatchVideoCli(["depth", "probe", "--json"], deps);
	expect(probeRes.code).toBe(0);
	expect(probeRes.json.ok).toBe(true);
	expect(typeof probeRes.json.available).toBe("boolean");
	expect(typeof probeRes.json.pythonPath).toBe("string");

	const estRes = await dispatchVideoCli(
		["depth", "estimate", "--in", img, "--out", depthOut, "--mode", "layered", "--json"],
		deps,
	);
	expect(estRes.code).toBe(0);
	expect(estRes.json.ok).toBe(true);
	expect(estRes.json.usedMode).toBe("layered");
	expect(estRes.lines.some(l => l.includes("[file]"))).toBe(true);
	expect(existsSync(depthOut)).toBe(true);

	const badRenderer = await dispatchVideoCli(
		["compose", "render", join(dir, "nope.json"), "--out", join(dir, "o.mp4"), "--renderer", "invalid", "--json"],
		deps,
	);
	expect(badRenderer.code).toBe(1);
});
