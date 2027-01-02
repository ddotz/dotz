import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { catalogSnapshot } from "../lib/catalog.ts";
import { handleFlat2d, handleSprite } from "../lib/cli-flat2d.ts";
import { parseVideoArgs } from "../lib/cli-media.ts";
import { lintFlat2dProject } from "../lib/flat2d-lint.ts";
import {
	decodePngRgba,
	encodePngRgba,
	generateHalftoneTile,
	generatePaperGrainTile,
	stitchPngGrid,
} from "../lib/flat2d-png.ts";
import { runFlat2dQa, selectQaFrames, type Flat2dStillRunner } from "../lib/flat2d-qa.ts";
import { initFlat2dProject, type RhythmSyncInput } from "../lib/flat2d-scaffold.ts";
import { normalizeSprites, addSpritesToPack } from "../lib/sprite-normalize.ts";
import { planSpriteAction } from "../lib/sprite-plan.ts";

const FEATURE = join(import.meta.dir, "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-flat2d-"));
	createdTmp.push(dir);
	return dir;
}

function makeRawPng(
	width: number,
	height: number,
	colorType: number,
	pixels: Uint8Array,
	filterType: 0 | 1 | 2 | 3 | 4,
	extraChunks: Array<{ type: string; data: Uint8Array }> = [],
): Uint8Array {
	const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
	const crcTable = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[i] = c >>> 0;
	}
	const chunk = (type: string, data: Uint8Array) => {
		const buf = new Uint8Array(12 + data.length);
		const dv = new DataView(buf.buffer);
		dv.setUint32(0, data.length, false);
		for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
		buf.set(data, 8);
		let crc = 0xffffffff;
		for (let i = 4; i < 8 + data.length; i++) crc = crcTable[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
		dv.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0, false);
		return buf;
	};
	const bpp = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType]!;
	const stride = width * bpp;
	const raw = new Uint8Array(height * (1 + stride));
	const paeth = (a: number, b: number, c: number) => {
		const p = a + b - c;
		const pa = Math.abs(p - a);
		const pb = Math.abs(p - b);
		const pc = Math.abs(p - c);
		return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
	};
	for (let y = 0; y < height; y++) {
		raw[y * (1 + stride)] = filterType;
		for (let x = 0; x < stride; x++) {
			const val = pixels[y * stride + x]!;
			const left = x >= bpp ? pixels[y * stride + x - bpp]! : 0;
			const up = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
			const upLeft = y > 0 && x >= bpp ? pixels[(y - 1) * stride + x - bpp]! : 0;
			let pred = 0;
			if (filterType === 1) pred = left;
			else if (filterType === 2) pred = up;
			else if (filterType === 3) pred = (left + up) >> 1;
			else if (filterType === 4) pred = paeth(left, up, upLeft);
			raw[y * (1 + stride) + 1 + x] = (val - pred) & 0xff;
		}
	}
	const ihdr = new Uint8Array(13);
	const idv = new DataView(ihdr.buffer);
	idv.setUint32(0, width, false);
	idv.setUint32(4, height, false);
	ihdr[8] = 8;
	ihdr[9] = colorType;
	const parts = [
		sig,
		chunk("IHDR", ihdr),
		...extraChunks.map(c => chunk(c.type, c.data)),
		chunk("IDAT", new Uint8Array(deflateSync(raw))),
		chunk("IEND", new Uint8Array(0)),
	];
	const total = parts.reduce((s, p) => s + p.length, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const p of parts) {
		out.set(p, off);
		off += p.length;
	}
	return out;
}

function makeSpriteFrame(
	w: number,
	h: number,
	rect: { x: number; y: number; rw: number; rh: number },
	fg: [number, number, number, number],
	bg: [number, number, number, number] = [0, 0, 0, 0],
): Uint8Array {
	const data = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const inside = x >= rect.x && x < rect.x + rect.rw && y >= rect.y && y < rect.y + rect.rh;
			const c = inside ? fg : bg;
			const i = (y * w + x) * 4;
			data[i] = c[0];
			data[i + 1] = c[1];
			data[i + 2] = c[2];
			data[i + 3] = c[3];
		}
	}
	return data;
}

function measureBottomY(img: { width: number; height: number; data: Uint8Array }, threshold = 12): number {
	let maxY = -1;
	for (let y = 0; y < img.height; y++) {
		for (let x = 0; x < img.width; x++) {
			if (img.data[(y * img.width + x) * 4 + 3]! >= threshold && y > maxY) maxY = y;
		}
	}
	return maxY;
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

test("flat2d-png는 모든 PNG 필터(0~4)·컬러타입(Gray/GrayAlpha/RGB/RGBA/Indexed)과 결정론 타일을 처리해요", () => {
	const w = 4;
	const h = 3;
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) {
		rgba[i * 4] = (i * 21) % 256;
		rgba[i * 4 + 1] = (i * 37 + 15) % 256;
		rgba[i * 4 + 2] = (i * 53 + 90) % 256;
		rgba[i * 4 + 3] = i % 3 === 0 ? 128 : 255;
	}
	for (const f of [0, 1, 2, 3, 4] as const) {
		const decoded = decodePngRgba(makeRawPng(w, h, 6, rgba, f));
		expect(decoded.width).toBe(w);
		expect(decoded.height).toBe(h);
		expect(Array.from(decoded.data)).toEqual(Array.from(rgba));
	}

	const rgb = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30]);
	const rgbDec = decodePngRgba(makeRawPng(2, 2, 2, rgb, 4));
	expect(Array.from(rgbDec.data.slice(0, 4))).toEqual([255, 0, 0, 255]);

	const gray = new Uint8Array([10, 200, 50, 250]);
	const grayDec = decodePngRgba(makeRawPng(2, 2, 0, gray, 2));
	expect(Array.from(grayDec.data.slice(0, 4))).toEqual([10, 10, 10, 255]);

	const grayA = new Uint8Array([100, 64, 200, 255]);
	const grayADec = decodePngRgba(makeRawPng(2, 1, 4, grayA, 1));
	expect(Array.from(grayADec.data)).toEqual([100, 100, 100, 64, 200, 200, 200, 255]);

	const plte = new Uint8Array([255, 255, 255, 20, 80, 200]);
	const trns = new Uint8Array([0, 255]);
	const idxPx = new Uint8Array([0, 1, 1, 0]);
	const idxDec = decodePngRgba(
		makeRawPng(2, 2, 3, idxPx, 0, [
			{ type: "PLTE", data: plte },
			{ type: "tRNS", data: trns },
		]),
	);
	expect(idxDec.data[3]).toBe(0);
	expect(Array.from(idxDec.data.slice(4, 8))).toEqual([20, 80, 200, 255]);

	const g1 = generatePaperGrainTile(64, 99);
	const g2 = generatePaperGrainTile(64, 99);
	const g3 = generatePaperGrainTile(64, 100);
	expect(g1.width).toBe(64);
	expect(Array.from(g1.data)).toEqual(Array.from(g2.data));
	expect(Array.from(g1.data)).not.toEqual(Array.from(g3.data));
	const roundtrip = decodePngRgba(encodePngRgba(g1.width, g1.height, g1.data));
	expect(Array.from(roundtrip.data)).toEqual(Array.from(g1.data));

	const ht = generateHalftoneTile(64, 12);
	expect(ht.width).toBe(64);
	expect(ht.data.some((_, i) => i % 4 === 3 && ht.data[i]! > 0)).toBe(true);

	const grid = stitchPngGrid([g1, ht, g3], 3, { cellWidth: 48, cellHeight: 48 });
	expect(grid.width).toBeGreaterThan(144);
	expect(grid.height).toBe(56);
});

test("sprite-normalize는 다중 PNG·스프라이트 시트·chroma-bg auto 배경 제거 후 발밑 앵커를 고정해요", () => {
	const dir = makeTempDir();
	const rawDir = join(dir, "raw");
	mkdirSync(rawDir, { recursive: true });

	const f0 = makeSpriteFrame(64, 64, { x: 8, y: 10, rw: 20, rh: 30 }, [220, 60, 40, 255]);
	const f1 = makeSpriteFrame(64, 64, { x: 30, y: 20, rw: 22, rh: 40 }, [220, 60, 40, 255]);
	writeFileSync(join(rawDir, "pose-0.png"), encodePngRgba(64, 64, f0));
	writeFileSync(join(rawDir, "pose-1.png"), encodePngRgba(64, 64, f1));

	const outDir = join(dir, "norm");
	const res = normalizeSprites(rawDir, { outDir, size: "128x128", padBottom: 8 });
	expect(res.ok).toBe(true);
	expect(res.manifest.frameCount).toBe(2);
	expect(res.manifest.anchor).toEqual({ x: 0.5, y: 1.0 });
	expect(existsSync(res.sheetPath)).toBe(true);
	expect(existsSync(res.manifestPath)).toBe(true);

	const sheet = decodePngRgba(readFileSync(res.sheetPath));
	expect(sheet.width).toBe(256);
	expect(sheet.height).toBe(128);

	for (let i = 0; i < 2; i++) {
		const frameImg = decodePngRgba(readFileSync(res.framePaths[i]!));
		const bottomY = measureBottomY(frameImg);
		expect(bottomY).toBe(128 - 8 - 1);
		expect(res.manifest.frames[i]!.footAnchorPx).toEqual({ x: 64, y: 120 });
	}

	const sheetIn = new Uint8Array(128 * 64 * 4);
	const cellA = makeSpriteFrame(64, 64, { x: 16, y: 8, rw: 24, rh: 44 }, [30, 80, 180, 255], [0, 255, 0, 255]);
	const cellB = makeSpriteFrame(64, 64, { x: 20, y: 14, rw: 20, rh: 36 }, [30, 80, 180, 255], [0, 255, 0, 255]);
	for (let y = 0; y < 64; y++) {
		sheetIn.set(cellA.subarray(y * 64 * 4, (y + 1) * 64 * 4), y * 128 * 4);
		sheetIn.set(cellB.subarray(y * 64 * 4, (y + 1) * 64 * 4), (y * 128 + 64) * 4);
	}
	const sheetInPath = join(dir, "raw-sheet.png");
	writeFileSync(sheetInPath, encodePngRgba(128, 64, sheetIn));
	const outSheetDir = join(dir, "norm-sheet");
	const resSheet = normalizeSprites(sheetInPath, {
		outDir: outSheetDir,
		cols: 2,
		rows: 1,
		size: "96x96",
		chromaBg: "auto",
		padBottom: 6,
	});
	expect(resSheet.manifest.frameCount).toBe(2);
	const firstNorm = decodePngRgba(readFileSync(resSheet.framePaths[0]!));
	expect(firstNorm.data[3]).toBe(0);
	expect(measureBottomY(firstNorm)).toBe(96 - 6 - 1);
});

test("flat2d init는 보편 모드(explainer/story/music)·프리셋(flat-cel/doodle)·트랙 B 스프라이트 모두 린트 0/0을 통과해요", async () => {
	const dir = makeTempDir();

	const expCel = initFlat2dProject(join(dir, "exp-cel"), {
		preset: "flat-cel",
		mode: "explainer",
		platform: "youtube",
		title: "핵심 개념 브리핑",
	});
	expect(expCel.mode).toBe("explainer");
	expect(expCel.bpm).toBeNull();
	expect(lintFlat2dProject(expCel.outDir).errorCount).toBe(0);
	expect(lintFlat2dProject(expCel.outDir).warnCount).toBe(1);
	expect(lintFlat2dProject(expCel.outDir).findings[0]?.code).toBe("F2D-WARN-GENERIC-DESIGN");
	const expCelSb = JSON.parse(readFileSync(join(expCel.outDir, "storyboard.json"), "utf8")) as {
		characterRenderer: string;
		scenes: Array<{ characterPlacement: string }>;
	};
	expect(expCelSb.characterRenderer).toBe("svg-rig");
	expect(expCelSb.scenes.every(s => s.characterPlacement === "none")).toBe(true);

	const placeholderProj = initFlat2dProject(join(dir, "exp-placeholder"), {
		preset: "flat-cel",
		mode: "explainer",
		placeholderSvg: true,
	});
	const placeholderSb = JSON.parse(readFileSync(join(placeholderProj.outDir, "storyboard.json"), "utf8")) as {
		scenes: Array<{ characterPlacement: string }>;
	};
	expect(placeholderSb.scenes.some(s => s.characterPlacement !== "none")).toBe(true);
	const placeholderLint = lintFlat2dProject(placeholderProj.outDir);
	expect(placeholderLint.ok).toBe(true);
	expect(placeholderLint.errorCount).toBe(0);
	expect(placeholderLint.findings.some(f => f.code === "F2D-WARN-PLACEHOLDER-SVG")).toBe(true);

	const customRigPath = join(placeholderProj.outDir, "src", "engine", "layers", "L3Character.tsx");
	writeFileSync(
		customRigPath,
		readFileSync(customRigPath, "utf8").replace('data-flat2d-placeholder="svg-rig" ', ""),
	);
	expect(lintFlat2dProject(placeholderProj.outDir).findings.some(f => f.code === "F2D-WARN-PLACEHOLDER-SVG")).toBe(false);

	const grainTile = decodePngRgba(readFileSync(join(expCel.outDir, "public", "textures", "paper-grain-0.png")));
	expect(grainTile.width).toBe(256);
	const halftoneTile = decodePngRgba(readFileSync(join(expCel.outDir, "public", "textures", "halftone-0.png")));
	expect(halftoneTile.width).toBe(128);

	const expDoodle = initFlat2dProject(join(dir, "exp-doodle"), {
		preset: "doodle",
		mode: "explainer",
		platform: "shorts",
		title: "두들 쇼츠",
	});
	expect(lintFlat2dProject(expDoodle.outDir).errorCount).toBe(0);
	expect(lintFlat2dProject(expDoodle.outDir).findings.every(f => f.code === "F2D-WARN-GENERIC-DESIGN")).toBe(true);

	const storyProj = initFlat2dProject(join(dir, "story-cel"), {
		preset: "flat-cel",
		mode: "story",
		title: "이야기 에피소드",
	});
	expect(lintFlat2dProject(storyProj.outDir).errorCount).toBe(0);
	expect(lintFlat2dProject(storyProj.outDir).findings.every(f => f.code === "F2D-WARN-GENERIC-DESIGN")).toBe(true);
	const storySb = JSON.parse(readFileSync(join(storyProj.outDir, "storyboard.json"), "utf8")) as {
		scenes: Array<{ characterPlacement: string }>;
	};
	expect(storySb.scenes.every(s => s.characterPlacement === "none")).toBe(true);

	const wrappedSyncPath = join(dir, "wrapped-sync.json");
	const rhythm: RhythmSyncInput = {
		version: 1,
		backend: "builtin-dsp",
		fps: 30,
		durationSec: 6,
		totalFrames: 180,
		bpm: 120,
		beatsSec: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5],
		beatFrames: [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165],
		downbeatsSec: [0, 2, 4],
		downbeatFrames: [0, 60, 120],
		kickOnsetsSec: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5],
		kickOnsetFrames: [15, 45, 75, 105, 135, 165],
		snareOnsetsSec: [1, 3, 5],
		snareOnsetFrames: [30, 90, 150],
		sections: [{ id: "s1", label: "drop", startSec: 0, endSec: 6, startFrame: 0, endFrame: 180, energy: 0.9, paletteIndex: 3 }],
		vocalEnvelope: Array.from({ length: 180 }, () => 0.5),
		lipSyncCues: [],
	};
	writeFileSync(wrappedSyncPath, JSON.stringify({ rhythm }));

	const rawSpriteDir = join(dir, "raw-sp");
	mkdirSync(rawSpriteDir, { recursive: true });
	writeFileSync(join(rawSpriteDir, "a.png"), encodePngRgba(32, 32, makeSpriteFrame(32, 32, { x: 8, y: 4, rw: 16, rh: 24 }, [10, 10, 10, 255])));
	const spNorm = normalizeSprites(rawSpriteDir, { outDir: join(dir, "sp-norm"), size: "64x64" });

	const musicDoodle = initFlat2dProject(join(dir, "music-doodle"), {
		preset: "doodle",
		syncPath: wrappedSyncPath,
		spriteManifestPath: spNorm.manifestPath,
		title: "리듬 트랙",
	});
	expect(musicDoodle.mode).toBe("music");
	expect(existsSync(join(musicDoodle.outDir, "public", "sprite", "manifest.json"))).toBe(true);
	expect(existsSync(join(musicDoodle.outDir, "public", "sprite", "sprite-sheet.png"))).toBe(true);
	const musicDoodleSb = JSON.parse(readFileSync(join(musicDoodle.outDir, "storyboard.json"), "utf8")) as {
		characterRenderer: string;
		scenes: Array<{ characterPlacement: string }>;
	};
	expect(musicDoodleSb.characterRenderer).toBe("sprite-sheet");
	expect(musicDoodleSb.scenes.every(s => s.characterPlacement === "center")).toBe(true);
	expect(lintFlat2dProject(musicDoodle.outDir).errorCount).toBe(0);
	expect(lintFlat2dProject(musicDoodle.outDir).findings.every(f => f.code === "F2D-WARN-GENERIC-DESIGN")).toBe(true);

	const rhythmMod = (await import(pathToFileURL(join(expCel.outDir, "src", "engine", "rhythm.ts")).href)) as {
		stepFrame: (f: number, fps: number, stepFps?: number) => number;
		bpmLoopIndex: (f: number, fps: number, bpm: number | null, beatsPerCycle: number, count: number) => number;
		unifiedAccentPulse: (f: number, fps: number, sync: RhythmSyncInput | null, cues: Array<{ atSec: number; kind: string }>, startSec: number) => number;
		squashStretchTransform: (p: number) => { scaleX: number; scaleY: number };
		snareDutchTiltDeg: (f: number, fps: number, snares: number[]) => number;
		whipPanProgress: (f: number, fps: number, starts: number[]) => number;
		unwrapRhythmSync: (raw: unknown) => RhythmSyncInput | null;
	};
	expect(rhythmMod.stepFrame(5, 30, 12)).toBe(2);
	expect(rhythmMod.bpmLoopIndex(15, 30, null, 2, 4)).toBe(2);
	expect(rhythmMod.bpmLoopIndex(15, 30, 120, 2, 4)).toBe(2);
	expect(rhythmMod.unifiedAccentPulse(15, 30, null, [{ atSec: 0.48, kind: "pop" }], 0)).toBeGreaterThan(0.5);
	expect(rhythmMod.unifiedAccentPulse(16, 30, rhythm, [], 0)).toBeGreaterThan(0.7);
	const sq = rhythmMod.squashStretchTransform(1);
	expect(sq.scaleX).toBeGreaterThan(1.1);
	expect(sq.scaleY).toBeLessThan(0.9);
	expect(rhythmMod.snareDutchTiltDeg(31, 30, [1, 3])).toBeGreaterThan(0);
	expect(rhythmMod.snareDutchTiltDeg(91, 30, [1, 3])).toBeLessThan(0);
	expect(Math.abs(rhythmMod.whipPanProgress(122, 30, [0, 4]))).toBeGreaterThan(0.2);
	expect(rhythmMod.unwrapRhythmSync({ rhythm })?.bpm).toBe(120);

	const tokensMod = (await import(pathToFileURL(join(expCel.outDir, "src", "engine", "tokens.ts")).href)) as {
		getPalette: (idx: number) => { colors: Record<string, string> };
		resolveScenePalette: (p: unknown, opts: { flip?: boolean; silhouette?: boolean }) => Record<string, string>;
	};
	const base = tokensMod.getPalette(0);
	expect(tokensMod.resolveScenePalette(base, { flip: true }).bg).toBe(base.colors.primary);
	expect(tokensMod.resolveScenePalette(base, { silhouette: true }).primary).toBe(base.colors.ink);
});

test("flat2d-lint는 모든 HARD BAN 위반을 정확히 차단해요", () => {
	const dir = makeTempDir();
	const proj = initFlat2dProject(join(dir, "bad"), { mode: "explainer" });
	writeFileSync(
		join(proj.outDir, "package.json"),
		JSON.stringify({ name: "bad", dependencies: { three: "^0.170.0" } }),
	);
	writeFileSync(
		join(proj.outDir, "src", "engine", "layers", "L1StageParallax.tsx"),
		`export const L1StageParallax = () => { const r = Math.random(); return <div style={{ color: "#ff0000", backdropFilter: "blur(16px)", transform: "perspective(800px) rotateX(10deg)", transition: "all 0.2s" }}>{r}{visualizeAudio}</div>; };`,
	);
	writeFileSync(join(proj.outDir, "src", "engine", "layers", "L3Character.tsx"), `export const L3Character = () => <div />;`);
	writeFileSync(join(proj.outDir, "src", "Composition.tsx"), `export const Flat2dComposition = () => <div />;`);

	const report = lintFlat2dProject(proj.outDir);
	expect(report.ok).toBe(false);
	const codes = new Set(report.findings.map(f => f.code));
	expect(codes.has("F2D-BAN-3D")).toBe(true);
	expect(codes.has("F2D-BAN-NONDET")).toBe(true);
	expect(codes.has("F2D-BAN-HEX")).toBe(true);
	expect(codes.has("F2D-BAN-RMS")).toBe(true);
	expect(codes.has("F2D-BAN-PPT")).toBe(true);
	expect(codes.has("F2D-REQ-ANCHOR")).toBe(true);
	expect(codes.has("F2D-REQ-5LAYER")).toBe(true);
});

test("flat2d-qa는 explainer(무음 큐)·music(킥 피크) 프레임을 고르고 컨택트 시트와 7항목 스코어카드·metrics를 생성해요", async () => {
	const dir = makeTempDir();
	const expProj = initFlat2dProject(join(dir, "exp-qa"), { mode: "explainer", durationSec: 9 });
	const expSb = JSON.parse(readFileSync(join(expProj.outDir, "storyboard.json"), "utf8"));
	const expPicks = selectQaFrames(expSb, null, 9);
	expect(expPicks.length).toBeGreaterThanOrEqual(6);
	expect(expPicks.some(p => p.reason === "storyboard-cue")).toBe(true);

	const musicProj = initFlat2dProject(join(dir, "music-qa"), { mode: "music", durationSec: 9, bpm: 120 });
	const musicSb = JSON.parse(readFileSync(join(musicProj.outDir, "storyboard.json"), "utf8"));
	const musicSync = JSON.parse(readFileSync(join(musicProj.outDir, "audio-sync.json"), "utf8"));
	const musicPicks = selectQaFrames(musicSb, musicSync, 9);
	expect(musicPicks.some(p => p.reason === "kick-peak")).toBe(true);

	const fakePng = encodePngRgba(64, 36, makeSpriteFrame(64, 36, { x: 8, y: 6, rw: 48, rh: 24 }, [240, 120, 40, 255], [20, 20, 24, 255]));
	const captured: string[][] = [];
	const stillRunner: Flat2dStillRunner = async (cmd) => {
		captured.push(cmd);
		const outPng = cmd.find(a => a.endsWith(".png"))!;
		writeFileSync(outPng, fakePng);
		return { exitCode: 0, stderr: "", timedOut: false };
	};
	const qaRes = await runFlat2dQa(expProj.outDir, {
		stillRunner,
		useFfmpegSheet: false,
	});
	expect(qaRes.ok).toBe(true);
	expect(captured.length).toBe(qaRes.selectedFrames.length);
	expect(qaRes.contactSheetPath && existsSync(qaRes.contactSheetPath)).toBe(true);
	const sheetDecoded = decodePngRgba(readFileSync(qaRes.contactSheetPath!));
	expect(sheetDecoded.width).toBeGreaterThan(480);
	expect(qaRes.scorecard.length).toBe(7);
	expect(qaRes.scorecard.map(i => i.id)).toEqual([
		"no_3d_no_ppt",
		"silhouette_readability",
		"ground_anchor",
		"palette_discipline",
		"beat_and_step_feel",
		"shot_and_transition_variety",
		"asset_integration",
	]);
	expect(qaRes.metrics.distinctLayouts).toBe(3);
	expect(qaRes.metrics.distinctTransitions).toBe(3);
	expect(qaRes.metrics.distinctShotScales).toBe(2);
	expect(qaRes.metrics.pptSlideWarnCount).toBe(0);
	expect(existsSync(qaRes.reportPath)).toBe(true);
});

test("cli-flat2d 핸들러와 카탈로그·문서 계약이 정상 동작해요", async () => {
	const dir = makeTempDir();
	const raw = join(dir, "one.png");
	writeFileSync(raw, encodePngRgba(32, 32, makeSpriteFrame(32, 32, { x: 6, y: 6, rw: 20, rh: 20 }, [0, 0, 0, 255])));

	const spParsed = parseVideoArgs(["sprite", "normalize", raw, "--out", join(dir, "sp-out"), "--size", "64x64", "--json"]);
	const spRes = handleSprite(spParsed.pos, spParsed.flags, true);
	expect(spRes.code).toBe(0);

	const initParsed = parseVideoArgs(["flat2d", "init", join(dir, "cli-proj"), "--mode", "explainer", "--preset", "doodle", "--json"]);
	const initRes = await handleFlat2d(initParsed.pos, initParsed.flags, {}, true);
	expect(initRes.code).toBe(0);

	const lintParsed = parseVideoArgs(["flat2d", "lint", join(dir, "cli-proj"), "--json"]);
	const lintRes = await handleFlat2d(lintParsed.pos, lintParsed.flags, {}, true);
	expect(lintRes.code).toBe(0);
	expect(lintRes.json.errorCount).toBe(0);
	expect((lintRes.json.findings as Array<{ code: string }>).every(f => f.code === "F2D-WARN-GENERIC-DESIGN")).toBe(true);

	const phParsed = parseVideoArgs(["flat2d", "init", join(dir, "cli-ph"), "--mode", "music", "--placeholder-svg", "--json"]);
	const phInit = await handleFlat2d(phParsed.pos, phParsed.flags, {}, true);
	expect(phInit.code).toBe(0);
	const phLintParsed = parseVideoArgs(["flat2d", "lint", join(dir, "cli-ph"), "--json"]);
	const phLint = await handleFlat2d(phLintParsed.pos, phLintParsed.flags, {}, true);
	expect(phLint.code).toBe(0);
	expect(phLint.json.errorCount).toBe(0);
	expect((phLint.json.findings as Array<{ code: string }>).some(f => f.code === "F2D-WARN-PLACEHOLDER-SVG")).toBe(true);

	const snap = catalogSnapshot();
	expect(snap.codeStyles.some(c => c.id === "flat2d-rhythm")).toBe(true);
	const skillBytes = Buffer.byteLength(readFileSync(join(FEATURE, "SKILL.md"), "utf8"), "utf8");
	expect(skillBytes).toBeLessThanOrEqual(6144);
	const refDoc = readFileSync(join(FEATURE, "references", "code-stacks", "flat2d-rhythm.md"), "utf8");
	expect(Buffer.byteLength(refDoc, "utf8")).toBeLessThan(20 * 1024);
	expect(refDoc).toContain("explainer");
	expect(refDoc).toContain("music");
	expect(refDoc).not.toMatch(/\/Users\/[a-z0-9._-]+\//i);
});

function makeAsymmetricArmFrame(
	w: number,
	h: number,
	torsoX: number,
	arm: "left" | "right" | "none",
): Uint8Array {
	const data = new Uint8Array(w * h * 4);
	const fill = (x0: number, y0: number, rw: number, rh: number, c: [number, number, number, number]) => {
		for (let y = Math.max(0, y0); y < Math.min(h, y0 + rh); y++) {
			for (let x = Math.max(0, x0); x < Math.min(w, x0 + rw); x++) {
				const i = (y * w + x) * 4;
				data[i] = c[0];
				data[i + 1] = c[1];
				data[i + 2] = c[2];
				data[i + 3] = c[3];
			}
		}
	};
	fill(torsoX - 8, 28, 16, 30, [30, 60, 180, 255]);
	if (arm === "left") fill(torsoX - 30, 10, 24, 6, [220, 60, 40, 255]);
	if (arm === "right") fill(torsoX + 6, 10, 24, 6, [220, 60, 40, 255]);
	return data;
}

function measureLowerBandCenterX(img: { width: number; height: number; data: Uint8Array }): number {
	let maxY = -1;
	let minY = img.height;
	for (let y = 0; y < img.height; y++) {
		for (let x = 0; x < img.width; x++) {
			if (img.data[(y * img.width + x) * 4 + 3]! >= 12) {
				if (y > maxY) maxY = y;
				if (y < minY) minY = y;
			}
		}
	}
	const bandTop = Math.max(minY, Math.floor(maxY - (maxY - minY + 1) * 0.3));
	let sumX = 0;
	let sumW = 0;
	for (let y = bandTop; y <= maxY; y++) {
		for (let x = 0; x < img.width; x++) {
			const a = img.data[(y * img.width + x) * 4 + 3]!;
			if (a >= 12) {
				sumX += x * a;
				sumW += a;
			}
		}
	}
	return sumX / sumW;
}

test("sprite plan은 프리셋별 그리드·Flow 지원 비율·교대 메타데이터·명령어를 생성해요", () => {
	const drum6 = planSpriteAction("drum", { frames: 6, style: "flat-cel" });
	expect(drum6.cols).toBe(3);
	expect(drum6.rows).toBe(2);
	expect(["1:1", "4:3", "16:9", "3:4", "9:16"]).toContain(drum6.aspect);
	expect(drum6.playMode).toBe("kick-snare");
	expect(drum6.clipMeta.readyFrame).toBe(0);
	expect(drum6.clipMeta.accentFrames).toEqual([5]);
	expect(drum6.clipMeta.alternatingPairs).toEqual([
		{ anticipation: 1, hit: 2, rebound: 0 },
		{ anticipation: 3, hit: 4, rebound: 0 },
	]);
	expect(drum6.flowCommand).toContain("flow.ts generate");
	expect(drum6.spriteCommand).toContain("sprite normalize");

	const drum8 = planSpriteAction("drum", { frames: 8, style: "doodle" });
	expect(drum8.cols).toBe(4);
	expect(drum8.rows).toBe(2);
	expect(drum8.aspect).toBe("16:9");
	expect(drum8.clipMeta.accentFrames).toEqual([7]);
	expect(drum8.clipMeta.alternatingPairs).toEqual([
		{ anticipation: 1, hit: 2, rebound: 3 },
		{ anticipation: 4, hit: 5, rebound: 6 },
	]);

	const walk8 = planSpriteAction("walk");
	expect(walk8.frameCount).toBe(8);
	expect(walk8.cols).toBe(4);
	expect(walk8.rows).toBe(2);
	expect(walk8.playMode).toBe("loop");

	const talk6 = planSpriteAction("talk", { baseManifestPath: "./base/manifest.json" });
	expect(talk6.frameCount).toBe(6);
	expect(talk6.playMode).toBe("vocal");
	expect(talk6.spriteCommand).toContain("sprite add");

	const custom = planSpriteAction("wave", { poses: ["idle", "raise", "wave-l", "wave-r"] });
	expect(custom.preset).toBe("custom");
	expect(custom.frameCount).toBe(4);
	expect(custom.cols).toBe(2);
	expect(custom.rows).toBe(2);
	expect(custom.aspect).toBe("1:1");
	expect(custom.prompt).toContain("wave-l");
});

test("sprite normalize는 maxCols 다중 행 패킹과 foot-band 정렬로 비대칭 팔 스윙 흔들림을 제거해요", () => {
	const dir = makeTempDir();
	const rawDir = join(dir, "swing");
	mkdirSync(rawDir, { recursive: true });
	writeFileSync(join(rawDir, "0.png"), encodePngRgba(80, 64, makeAsymmetricArmFrame(80, 64, 40, "none")));
	writeFileSync(join(rawDir, "1.png"), encodePngRgba(80, 64, makeAsymmetricArmFrame(80, 64, 40, "left")));
	writeFileSync(join(rawDir, "2.png"), encodePngRgba(80, 64, makeAsymmetricArmFrame(80, 64, 40, "right")));

	const footDir = join(dir, "norm-foot");
	const bboxDir = join(dir, "norm-bbox");
	const footRes = normalizeSprites(rawDir, { outDir: footDir, size: "128x128", anchorMode: "foot-band", maxCols: 2 });
	const bboxRes = normalizeSprites(rawDir, { outDir: bboxDir, size: "128x128", anchorMode: "bbox-center", maxCols: 2 });

	expect(footRes.manifest.version).toBe(2);
	expect(footRes.manifest.cols).toBe(2);
	expect(footRes.manifest.rows).toBe(2);
	const footSheet = decodePngRgba(readFileSync(footRes.sheetPath));
	expect(footSheet.width).toBe(256);
	expect(footSheet.height).toBe(256);

	const footCenters = footRes.framePaths.map(p => measureLowerBandCenterX(decodePngRgba(readFileSync(p))));
	const bboxCenters = bboxRes.framePaths.map(p => measureLowerBandCenterX(decodePngRgba(readFileSync(p))));
	const footSpread = Math.max(...footCenters) - Math.min(...footCenters);
	const bboxSpread = Math.max(...bboxCenters) - Math.min(...bboxCenters);
	expect(footSpread).toBeLessThan(2.5);
	expect(bboxSpread).toBeGreaterThan(20);
});

test("sprite add는 v1 팩을 v2로 자동 승격하고 스케일 매칭·인덱스 오프셋·액션 교체를 처리해요", () => {
	const dir = makeTempDir();
	const idleDir = join(dir, "idle-raw");
	const drumDir = join(dir, "drum-raw");
	const drumV2Dir = join(dir, "drum-v2-raw");
	mkdirSync(idleDir, { recursive: true });
	mkdirSync(drumDir, { recursive: true });
	mkdirSync(drumV2Dir, { recursive: true });

	for (let i = 0; i < 4; i++) {
		writeFileSync(join(idleDir, `${i}.png`), encodePngRgba(128, 128, makeSpriteFrame(128, 128, { x: 40, y: 20, rw: 48, rh: 88 }, [20, 80, 180, 255])));
	}
	for (let i = 0; i < 6; i++) {
		writeFileSync(join(drumDir, `${i}.png`), encodePngRgba(64, 64, makeSpriteFrame(64, 64, { x: 20, y: 10, rw: 24, rh: 44 }, [220, 70, 40, 255])));
	}
	for (let i = 0; i < 6; i++) {
		writeFileSync(join(drumV2Dir, `${i}.png`), encodePngRgba(64, 64, makeSpriteFrame(64, 64, { x: 18, y: 12, rw: 28, rh: 42 }, [40, 160, 80, 255])));
	}

	const baseRes = normalizeSprites(idleDir, { outDir: join(dir, "pack"), size: "128x128" });
	expect(baseRes.manifest.version).toBe(1);
	expect(baseRes.manifest.actions).toBeUndefined();

	const added = addSpritesToPack(baseRes.manifestPath, drumDir, {
		action: "drum",
		scaleMatch: "median-height",
		maxCols: 5,
	});
	expect(added.manifest.version).toBe(2);
	expect(added.manifest.frameCount).toBe(10);
	expect(added.manifest.cols).toBe(5);
	expect(added.manifest.rows).toBe(2);
	expect(added.manifest.actions?.default?.frames).toEqual([0, 1, 2, 3]);
	expect(added.manifest.actions?.drum?.frames).toEqual([4, 5, 6, 7, 8, 9]);
	expect(added.manifest.actions?.drum?.readyFrame).toBe(4);
	expect(added.manifest.actions?.drum?.accentFrames).toEqual([9]);
	expect(added.manifest.actions?.drum?.alternatingPairs).toEqual([
		{ anticipation: 5, hit: 6, rebound: 4 },
		{ anticipation: 7, hit: 8, rebound: 4 },
	]);
	const idleH = added.manifest.frames[0]!.placedBox.height;
	const drumH = added.manifest.frames[4]!.placedBox.height;
	expect(Math.abs(drumH - idleH)).toBeLessThanOrEqual(2);

	expect(() => addSpritesToPack(added.manifestPath, drumV2Dir, { action: "drum" })).toThrow();

	const replaced = addSpritesToPack(added.manifestPath, drumV2Dir, {
		action: "drum",
		replaceAction: true,
		maxCols: 5,
	});
	expect(replaced.manifest.frameCount).toBe(10);
	expect(replaced.manifest.actions?.default?.frames).toEqual([0, 1, 2, 3]);
	expect(replaced.manifest.actions?.drum?.frames).toEqual([4, 5, 6, 7, 8, 9]);
});

test("resolveSpriteActionFrame은 5종 재생 모드·v1 호환·원샷 큐 오버라이드와 스캐폴드 자동 연동을 수행해요", async () => {
	const dir = makeTempDir();
	const idleDir = join(dir, "idle");
	const drumDir = join(dir, "drum");
	mkdirSync(idleDir, { recursive: true });
	mkdirSync(drumDir, { recursive: true });
	for (let i = 0; i < 4; i++) {
		writeFileSync(join(idleDir, `${i}.png`), encodePngRgba(32, 32, makeSpriteFrame(32, 32, { x: 8, y: 4, rw: 16, rh: 24 }, [20, 80, 180, 255])));
	}
	for (let i = 0; i < 6; i++) {
		writeFileSync(join(drumDir, `${i}.png`), encodePngRgba(32, 32, makeSpriteFrame(32, 32, { x: 8, y: 4, rw: 16, rh: 24 }, [220, 80, 40, 255])));
	}
	const idleNorm = normalizeSprites(idleDir, { outDir: join(dir, "pack"), size: "64x64", action: "idle" });
	const fullPack = addSpritesToPack(idleNorm.manifestPath, drumDir, { action: "drum" });

	const proj = initFlat2dProject(join(dir, "drum-proj"), {
		mode: "music",
		bpm: 120,
		durationSec: 6,
		spriteManifestPath: fullPack.manifestPath,
		title: "DRUM DEMO",
	});
	expect(lintFlat2dProject(proj.outDir).errorCount).toBe(0);
	expect(lintFlat2dProject(proj.outDir).findings.every(f => f.code === "F2D-WARN-GENERIC-DESIGN")).toBe(true);

	const sb = JSON.parse(readFileSync(join(proj.outDir, "storyboard.json"), "utf8")) as {
		scenes: Array<{ id: string; characterAction?: string; startSec: number; endSec: number; cues: Array<{ atSec: number; kind: string; action?: string }> }>;
	};
	expect(sb.scenes[0]?.characterAction).toBe("idle");
	expect(sb.scenes[1]?.characterAction).toBe("drum");
	expect(sb.scenes[2]?.characterAction).toBe("drum");

	const rhythmMod = (await import(pathToFileURL(join(proj.outDir, "src", "engine", "rhythm.ts")).href)) as {
		bpmLoopIndex: (f: number, fps: number, bpm: number | null, bpc: number, count: number) => number;
		resolveSpriteActionFrame: (
			frame: number,
			fps: number,
			bpm: number | null,
			sync: RhythmSyncInput | null,
			scene: Record<string, unknown>,
			manifest: Record<string, unknown>,
		) => { frameIndex: number; actionName: string; phase: string; hitPulse: number };
	};

	const v1Manifest = { version: 1, frameWidth: 64, frameHeight: 64, frameCount: 4, cols: 4, rows: 1, anchor: { x: 0.5, y: 1 }, padBottom: 8, spriteSheet: "sprite-sheet.png" };
	expect(rhythmMod.resolveSpriteActionFrame(15, 30, 120, null, { id: "s", label: "", mode: "music", startSec: 0, endSec: 6, paletteIndex: 0, stageVariant: "stripes", headline: "", characterPlacement: "center", cues: [] }, v1Manifest).frameIndex)
		.toBe(rhythmMod.bpmLoopIndex(15, 30, 120, 2, 4));

	const syncDrum: RhythmSyncInput = {
		version: 1,
		backend: "builtin-dsp",
		fps: 30,
		durationSec: 6,
		totalFrames: 180,
		bpm: 120,
		beatsSec: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5],
		beatFrames: [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165],
		downbeatsSec: [0, 2, 4],
		downbeatFrames: [0, 60, 120],
		kickOnsetsSec: [0, 1, 2, 3, 4, 5],
		kickOnsetFrames: [0, 30, 60, 90, 120, 150],
		snareOnsetsSec: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5],
		snareOnsetFrames: [15, 45, 75, 105, 135, 165],
		sections: [],
		vocalEnvelope: Array.from({ length: 180 }, (_, f) => (f >= 60 && f < 120 ? 0.5 : 0.02)),
		lipSyncCues: [],
	};

	const drumScene = { id: "s3", label: "DROP", mode: "music", startSec: 2, endSec: 6, paletteIndex: 3, stageVariant: "checkerboard", headline: "BEAT", characterPlacement: "center", characterAction: "drum", cues: [] };
	const atCrash = rhythmMod.resolveSpriteActionFrame(Math.round(2.02 * 30), 30, 120, syncDrum, drumScene, fullPack.manifest);
	const atBeat1Ant = rhythmMod.resolveSpriteActionFrame(Math.round(2.46 * 30), 30, 120, syncDrum, drumScene, fullPack.manifest);
	const atBeat1Hit = rhythmMod.resolveSpriteActionFrame(Math.round(2.52 * 30), 30, 120, syncDrum, drumScene, fullPack.manifest);
	const atReady = rhythmMod.resolveSpriteActionFrame(Math.round(2.8 * 30), 30, 120, syncDrum, drumScene, fullPack.manifest);
	const atBeat2Ant = rhythmMod.resolveSpriteActionFrame(Math.round(2.96 * 30), 30, 120, syncDrum, drumScene, fullPack.manifest);
	const atBeat2Hit = rhythmMod.resolveSpriteActionFrame(Math.round(3.02 * 30), 30, 120, syncDrum, drumScene, fullPack.manifest);
	expect(atCrash.frameIndex).toBe(9);
	expect(atCrash.phase).toBe("accent");
	expect(atBeat1Ant.phase).toBe("anticipation");
	expect(atBeat1Hit.phase).toBe("hit");
	expect(atBeat1Hit.hitPulse).toBeGreaterThan(0.6);
	expect(atReady.frameIndex).toBe(4);
	expect(atBeat2Ant.phase).toBe("anticipation");
	expect(atBeat2Hit.phase).toBe("hit");
	expect(new Set([atBeat1Ant.frameIndex, atBeat2Ant.frameIndex])).toEqual(new Set([5, 7]));
	expect(new Set([atBeat1Hit.frameIndex, atBeat2Hit.frameIndex])).toEqual(new Set([6, 8]));

	const pingScene = { ...drumScene, characterAction: "idle", characterPlayMode: "pingpong" };
	const pingSeq = [0, 10, 20, 30, 40, 50].map(f => rhythmMod.resolveSpriteActionFrame(f, 30, 120, syncDrum, pingScene, fullPack.manifest).frameIndex);
	expect(pingSeq).toEqual([0, 1, 2, 3, 2, 1]);

	const onsetScene = { ...drumScene, characterPlayMode: "onset-step" };
	const onsetHit1 = rhythmMod.resolveSpriteActionFrame(Math.round(2.52 * 30), 30, 120, syncDrum, onsetScene, fullPack.manifest);
	const onsetHit2 = rhythmMod.resolveSpriteActionFrame(Math.round(3.02 * 30), 30, 120, syncDrum, onsetScene, fullPack.manifest);
	expect(onsetHit1.frameIndex).not.toBe(onsetHit2.frameIndex);

	const vocalScene = { ...drumScene, characterAction: "idle", characterPlayMode: "vocal" };
	expect(rhythmMod.resolveSpriteActionFrame(10, 30, 120, syncDrum, vocalScene, fullPack.manifest).phase).toBe("ready");
	expect(rhythmMod.resolveSpriteActionFrame(75, 30, 120, syncDrum, vocalScene, fullPack.manifest).frameIndex).not.toBe(0);

	const cueOverrideScene = { ...drumScene, characterAction: "idle", cues: [{ atSec: 0.5, kind: "pop", action: "drum" }] };
	const cueRes = rhythmMod.resolveSpriteActionFrame(Math.round(2.55 * 30), 30, 120, syncDrum, cueOverrideScene, fullPack.manifest);
	expect(cueRes.actionName).toBe("drum");
	expect(cueRes.frameIndex).toBe(9);

	const planParsed = parseVideoArgs(["sprite", "plan", "drum", "--frames", "6", "--json"]);
	const planCli = handleSprite(planParsed.pos, planParsed.flags, true);
	expect(planCli.code).toBe(0);
	expect(planCli.json.cols).toBe(3);

	const addParsed = parseVideoArgs(["sprite", "add", idleNorm.manifestPath, drumDir, "--action", "drum2", "--out", join(dir, "cli-added"), "--json"]);
	const addCli = handleSprite(addParsed.pos, addParsed.flags, true);
	expect(addCli.code).toBe(0);
	expect((addCli.json.manifest as { frameCount: number }).frameCount).toBe(16);
});

test("flat2d brief는 4종 입력 편차를 분류하고 worldStyleLock을 sprite plan·asset plan 프롬프트에 일관 주입해요", async () => {
	const dir = makeTempDir();
	const briefOut = join(dir, "brief.json");

	const vagueParsed = parseVideoArgs(["flat2d", "brief", "--topic", "커피 추출 원리", "--out", briefOut, "--json"]);
	const vagueRes = await handleFlat2d(vagueParsed.pos, vagueParsed.flags, {}, true);
	expect(vagueRes.code).toBe(0);
	expect(vagueRes.json.inputKind).toBe("vague-one-liner");
	expect(vagueRes.json.mode).toBe("explainer");
	expect((vagueRes.json.scenes as unknown[]).length).toBe(3);
	expect(existsSync(briefOut)).toBe(true);
	const lockDna = (vagueRes.json.worldStyleLock as { dnaPrompt: string }).dnaPrompt;
	expect(lockDna).toContain("[STYLE LOCK:");

	const longScript = [
		"기존 PPT 슬라이드는 불릿 텍스트 벽 때문에 시청자가 3초 안에 이탈해요.",
		"반면 플랫 2D 에디토리얼 모션은 핵심 대비와 도형으로 시선을 2배 더 오래 잡아요.",
		"첫째 팔레트를 3~4색 토큰으로 제한해 시각 노이즈를 줄여요.",
		"둘째 캐릭터는 12fps 스텝으로 움직여 리미티드 애니메이션 매력을 살려요.",
		"셋째 7항목 시각 QA로 겹침과 화풍 이질감을 배포 전에 차단해요.",
	].join(" ");
	const scriptParsed = parseVideoArgs(["flat2d", "brief", "--text", longScript, "--json"]);
	const scriptRes = await handleFlat2d(scriptParsed.pos, scriptParsed.flags, {}, true);
	expect(scriptRes.code).toBe(0);
	expect(scriptRes.json.inputKind).toBe("script-heavy");
	const scriptScenes = scriptRes.json.scenes as Array<{ layout: string; compare?: { leftValue: string }; steps?: unknown[] }>;
	expect(scriptScenes.some(s => s.layout === "split-compare" && Boolean(s.compare))).toBe(true);
	expect(scriptScenes.some(s => s.layout === "step-sequence" && Array.isArray(s.steps))).toBe(true);

	const trackPath = join(dir, "track.wav");
	writeFileSync(trackPath, Buffer.alloc(64));
	const audioParsed = parseVideoArgs(["flat2d", "brief", "--audio", trackPath, "--topic", "신스 팝", "--json"]);
	const audioRes = await handleFlat2d(audioParsed.pos, audioParsed.flags, {}, true);
	expect(audioRes.code).toBe(0);
	expect(audioRes.json.inputKind).toBe("audio-led");
	expect(audioRes.json.mode).toBe("music");
	expect((audioRes.json.scenes as Array<{ layout: string }>).every(s => s.layout === "music-stage")).toBe(true);

	const charParsed = parseVideoArgs(["flat2d", "brief", "--character", "tiny red scarf robot mascot", "--topic", "로봇의 하루", "--json"]);
	const charRes = await handleFlat2d(charParsed.pos, charParsed.flags, {}, true);
	expect(charRes.code).toBe(0);
	expect(charRes.json.inputKind).toBe("character-led");
	expect(charRes.json.mode).toBe("story");
	expect((charRes.json.scenes as Array<{ characterShot: string }>).some(s => s.characterShot === "silhouette-cut")).toBe(true);

	const spParsed = parseVideoArgs(["sprite", "plan", "drum", "--frames", "6", "--brief", briefOut, "--json"]);
	const spRes = handleSprite(spParsed.pos, spParsed.flags, true);
	expect(spRes.code).toBe(0);
	expect(String(spRes.json.prompt)).toContain(lockDna);
	expect(String(spRes.json.prompt)).toContain("EXAGGERATED ASYMMETRIC POSE");
	expect(String(spRes.json.ingredientGuide)).toContain("--ingredient");

	const proj = initFlat2dProject(join(dir, "proj-brief"), { mode: "explainer" });
	writeFileSync(join(proj.outDir, "brief.json"), readFileSync(briefOut, "utf8"));
	const bgPlanParsed = parseVideoArgs([
		"flat2d", "asset", "plan", proj.outDir,
		"--scene", "s1", "--kind", "bg", "--subject", "cozy coffee lab", "--json",
	]);
	const bgPlan = await handleFlat2d(bgPlanParsed.pos, bgPlanParsed.flags, {}, true);
	expect(bgPlan.code).toBe(0);
	expect(String(bgPlan.json.prompt)).toContain(lockDna);
	expect(String(bgPlan.json.prompt)).toContain("negative space");
	expect(String(bgPlan.json.flowCommand)).not.toContain("--transparent");

	const fgPlanParsed = parseVideoArgs([
		"flat2d", "asset", "plan", proj.outDir,
		"--scene", "s1", "--kind", "fg", "--subject", "coffee leaf edge", "--json",
	]);
	const fgPlan = await handleFlat2d(fgPlanParsed.pos, fgPlanParsed.flags, {}, true);
	expect(fgPlan.code).toBe(0);
	expect(String(fgPlan.json.prompt)).toContain("center 70%");
	expect(String(fgPlan.json.flowCommand)).toContain("--transparent");

	const propPlanParsed = parseVideoArgs([
		"flat2d", "asset", "plan", proj.outDir,
		"--scene", "s2", "--kind", "prop", "--subject", "ceramic dripper", "--json",
	]);
	const propPlan = await handleFlat2d(propPlanParsed.pos, propPlanParsed.flags, {}, true);
	expect(propPlan.code).toBe(0);
	expect(String(propPlan.json.prompt)).toContain("Single centered iconic");
	expect(String(propPlan.json.prompt)).toContain("NO text");
});

test("flat2d asset plan/add는 체크리스트·크로마키 제거·타이트 크롭·상한 리사이즈·스토리보드 바인딩을 수행해요", async () => {
	const dir = makeTempDir();
	const proj = initFlat2dProject(join(dir, "asset-proj"), { mode: "explainer", placeholderSvg: true });

	const checklistParsed = parseVideoArgs(["flat2d", "asset", "plan", proj.outDir, "--json"]);
	const checklistRes = await handleFlat2d(checklistParsed.pos, checklistParsed.flags, {}, true);
	expect(checklistRes.code).toBe(0);
	expect(checklistRes.json.mode).toBe("checklist");
	expect((checklistRes.json.checklist as Array<{ missing: unknown[] }>).length).toBe(3);
	expect((checklistRes.json.checklist as Array<{ missing: Array<{ kind: string }> }>)[0]!.missing.some(m => m.kind === "character")).toBe(true);

	const rawBg = join(dir, "big-bg.png");
	const bgPixels = makeSpriteFrame(2200, 1100, { x: 0, y: 0, rw: 2200, rh: 1100 }, [240, 220, 180, 255]);
	writeFileSync(rawBg, encodePngRgba(2200, 1100, bgPixels));
	const bgAddParsed = parseVideoArgs([
		"flat2d", "asset", "add", proj.outDir, rawBg,
		"--kind", "bg", "--id", "hero-bg", "--scene", "s1", "--json",
	]);
	const bgAdd = await handleFlat2d(bgAddParsed.pos, bgAddParsed.flags, {}, true);
	expect(bgAdd.code).toBe(0);
	expect(bgAdd.json.width).toBe(1920);
	expect(bgAdd.json.height).toBe(960);
	expect(bgAdd.json.resized).toBe(true);
	expect(bgAdd.json.boundSceneId).toBe("s1");
	expect(existsSync(join(proj.outDir, "public", "assets", "bg", "hero-bg.png"))).toBe(true);

	const rawProp = join(dir, "big-prop.png");
	const propPixels = makeSpriteFrame(1200, 1200, { x: 350, y: 350, rw: 500, rh: 500 }, [220, 60, 40, 255], [0, 255, 0, 255]);
	writeFileSync(rawProp, encodePngRgba(1200, 1200, propPixels));
	const propAddParsed = parseVideoArgs([
		"flat2d", "asset", "add", proj.outDir, rawProp,
		"--kind", "prop", "--id", "lamp-icon", "--scene", "s2",
		"--placement", "right", "--entrance", "bounce", "--motion", "bob", "--json",
	]);
	const propAdd = await handleFlat2d(propAddParsed.pos, propAddParsed.flags, {}, true);
	expect(propAdd.code).toBe(0);
	expect(propAdd.json.cropped).toBe(true);
	expect(Number(propAdd.json.width)).toBeLessThanOrEqual(1024);
	const propImg = decodePngRgba(readFileSync(join(proj.outDir, "public", "assets", "prop", "lamp-icon.png")));
	expect(propImg.data[3]).toBe(0);

	const rawFg = join(dir, "big-fg.png");
	const fgPixels = makeSpriteFrame(1400, 800, { x: 0, y: 0, rw: 200, rh: 800 }, [20, 20, 28, 255], [0, 255, 0, 255]);
	writeFileSync(rawFg, encodePngRgba(1400, 800, fgPixels));
	const fgAddParsed = parseVideoArgs([
		"flat2d", "asset", "add", proj.outDir, rawFg,
		"--kind", "fg", "--id", "pillar-left", "--parallax-speed", "1.8", "--json",
	]);
	const fgAdd = await handleFlat2d(fgAddParsed.pos, fgAddParsed.flags, {}, true);
	expect(fgAdd.code).toBe(0);
	expect(fgAdd.json.boundSceneId).toBeNull();
	expect(fgAdd.json.suggestedSceneId).toBe("s1");
	expect(Number(fgAdd.json.height)).toBeLessThanOrEqual(1024);

	const sb = JSON.parse(readFileSync(join(proj.outDir, "storyboard.json"), "utf8")) as {
		assets: Array<{ id: string; kind: string }>;
		scenes: Array<{ id: string; bgLayers?: Array<{ file: string }>; propAssets?: Array<{ id: string; entrance: string; motion: string }> }>;
	};
	expect(sb.assets.length).toBe(3);
	expect(sb.scenes[0]?.bgLayers?.[0]?.file).toBe("assets/bg/hero-bg.png");
	expect(sb.scenes[1]?.propAssets?.[0]?.id).toBe("lamp-icon");
	expect(sb.scenes[1]?.propAssets?.[0]?.entrance).toBe("bounce");
	expect(sb.scenes[1]?.propAssets?.[0]?.motion).toBe("bob");
});

test("G2 업그레이드 템플릿(오버스캔·6종 레이아웃·5종 샷·7종 전환·근경·리소그래프)과 PPT 벽 린트가 동작해요", async () => {
	const dir = makeTempDir();
	const exp = initFlat2dProject(join(dir, "tpl-exp"), { mode: "explainer" });
	const story = initFlat2dProject(join(dir, "tpl-story"), { mode: "story" });
	const music = initFlat2dProject(join(dir, "tpl-music"), { mode: "music", bpm: 124 });

	expect(lintFlat2dProject(exp.outDir).errorCount).toBe(0);
	expect(lintFlat2dProject(story.outDir).errorCount).toBe(0);
	expect(lintFlat2dProject(music.outDir).errorCount).toBe(0);

	const typesCode = readFileSync(join(exp.outDir, "src", "engine", "types.ts"), "utf8");
	expect(typesCode).not.toContain("flat2d-sprite-rhythm-template");
	expect(typesCode).toContain("SceneLayout");
	expect(typesCode).toContain("CharacterShot");
	expect(typesCode).toContain("SceneTransitionIn");
	expect(typesCode).toContain("ForegroundVariant");

	const l1 = readFileSync(join(exp.outDir, "src", "engine", "layers", "L1StageParallax.tsx"), "utf8");
	expect(l1).toContain('inset: "-10%"');
	expect(l1).toContain("bgLayers");
	expect(l1).toContain("staticFile");
	expect(l1).toContain("flipTint");

	const l2 = readFileSync(join(exp.outDir, "src", "engine", "layers", "L2MidgroundType.tsx"), "utf8");
	for (const layout of ["hero-stat", "split-compare", "visual-metaphor", "kinetic-quote", "step-sequence", "music-stage"]) {
		expect(l2).toContain(layout);
	}
	expect(l2).toContain("L2PropLayer");
	expect(l2).toContain("hardShadow");
	expect(l2).toContain("behindCharacter");
	expect(l2).toContain("SceneStepItem");

	const l3 = readFileSync(join(exp.outDir, "src", "engine", "layers", "L3Character.tsx"), "utf8");
	for (const shot of ["wide", "medium", "closeup", "silhouette-cut"]) {
		expect(l3).toContain(shot);
	}
	expect(l3).toContain('transformOrigin: "50% 100%"');

	const l4 = readFileSync(join(exp.outDir, "src", "engine", "layers", "L4VirtualCamera.tsx"), "utf8");
	expect(l4).toContain("L4ForegroundParallax");
	expect(l4).toContain("overscan = 1 + Math.abs(totalRot) * 0.02 + Math.abs(whip) * 0.09");
	for (const fg of ["studio-frame", "speed-bars", "botanical-edge", "stage-lights", "city-poles"]) {
		expect(l4).toContain(fg);
	}

	const l5 = readFileSync(join(exp.outDir, "src", "engine", "layers", "L5TactileOverlay.tsx"), "utf8");
	for (const tr of ["wipe-left", "wipe-up", "iris", "color-blocks", "whip", "flash"]) {
		expect(l5).toContain(tr);
	}
	const comp = readFileSync(join(exp.outDir, "src", "Composition.tsx"), "utf8");
	expect(comp).toContain("clipPath: `circle(");
	expect(l5).toContain("translate3d(2px, -2px, 0)");

	const expSb = JSON.parse(readFileSync(join(exp.outDir, "storyboard.json"), "utf8")) as {
		scenes: Array<{ layout: string; transitionIn: string; foregroundVariant: string }>;
	};
	expect(expSb.scenes.map(s => s.layout)).toEqual(["hero-stat", "split-compare", "step-sequence"]);
	expect(expSb.scenes.map(s => s.transitionIn)).toEqual(["cut", "wipe-left", "color-blocks"]);

	const trPicks = selectQaFrames(
		{
			fps: 30,
			durationSec: 9,
			scenes: [
				{ id: "s1", startSec: 0, endSec: 3, transitionIn: "cut", cues: [] },
				{ id: "s2", startSec: 3, endSec: 6, transitionIn: "wipe-left", cues: [] },
			],
		},
		null,
		9,
	);
	expect(trPicks.some(p => p.reason === "transition-in")).toBe(true);

	const pptProj = initFlat2dProject(join(dir, "ppt-warn"), { mode: "explainer" });
	const pptSbPath = join(pptProj.outDir, "storyboard.json");
	const pptSb = JSON.parse(readFileSync(pptSbPath, "utf8")) as { scenes: Array<Record<string, unknown>> };
	pptSb.scenes[0]!.callout = {
		bullets: ["첫 번째 긴 설명 항목입니다", "두 번째 긴 설명 항목입니다", "세 번째 긴 설명 항목입니다", "네 번째 긴 설명 항목입니다"],
	};
	writeFileSync(pptSbPath, JSON.stringify(pptSb, null, 2));
	const pptLint = lintFlat2dProject(pptProj.outDir);
	expect(pptLint.ok).toBe(true);
	expect(pptLint.findings.some(f => f.code === "F2D-WARN-PPT-SLIDE")).toBe(true);

	const fakePng = encodePngRgba(64, 36, makeSpriteFrame(64, 36, { x: 8, y: 6, rw: 48, rh: 24 }, [240, 120, 40, 255], [20, 20, 24, 255]));
	const qaPpt = await runFlat2dQa(pptProj.outDir, {
		useFfmpegSheet: false,
		stillRunner: async cmd => {
			writeFileSync(cmd.find(a => a.endsWith(".png"))!, fakePng);
			return { exitCode: 0, stderr: "", timedOut: false };
		},
	});
	expect(qaPpt.metrics.pptSlideWarnCount).toBe(1);
});

test("하네스 강화: brief 정제(무유출·가중 모드·어절 절단·s1 cut·audio 검증)와 init --brief 상속이 동작해요", async () => {
	const dir = makeTempDir();
	const briefOut = join(dir, "coffee-brief.json");

	const vagueParsed = parseVideoArgs(["flat2d", "brief", "--topic", "커피 영상 만들어줘", "--out", briefOut, "--json"]);
	const vagueRes = await handleFlat2d(vagueParsed.pos, vagueParsed.flags, {}, true);
	expect(vagueRes.code).toBe(0);
	expect(vagueRes.json.customNeeded).toBe(true);
	expect((vagueRes.json.artDirectionResearchGuide as string[]).length).toBeGreaterThanOrEqual(4);
	expect(String(vagueRes.json.title)).not.toContain("만들어줘");
	expect(String(vagueRes.json.title)).toContain("커피");

	const explicitLegacyParsed = parseVideoArgs(["flat2d", "brief", "--topic", "커피 영상 만들어줘", "--theme", "cozy-doodle", "--json"]);
	const explicitLegacyRes = await handleFlat2d(explicitLegacyParsed.pos, explicitLegacyParsed.flags, {}, true);
	expect(explicitLegacyRes.code).toBe(0);
	expect(explicitLegacyRes.json.theme).toBe("cozy-doodle");
	expect(explicitLegacyRes.json.customNeeded).toBe(false);
	expect(String(explicitLegacyRes.json.characterDescription)).not.toContain("cute stylized mascot");

	const scenes = vagueRes.json.scenes as Array<{
		id: string;
		headline: string;
		subline?: string;
		narration?: string;
		transitionIn: string;
		compare?: Record<string, string>;
		steps?: Array<{ label: string; detail?: string }>;
		assets: Array<{ kind: string; command: string }>;
	}>;
	expect(scenes[0]!.transitionIn).toBe("cut");
	const viewerBlob = JSON.stringify(
		scenes.map(s => ({
			headline: s.headline,
			subline: s.subline,
			narration: s.narration,
			compare: s.compare,
			steps: s.steps,
		})),
	);
	for (const banned of ["worldStyleLock", "ColorToken", "5-Layer", "Flat 2D", "시각 QA 검수", "Remotion"]) {
		expect(viewerBlob).not.toContain(banned);
	}
	const charCmd = scenes[0]!.assets.find(a => a.kind === "character")!.command;
	expect(charCmd).toContain("--brief");
	const legacyCharCmd = (explicitLegacyRes.json.scenes as Array<{ assets: Array<{ kind: string; command: string }> }>)[0]!.assets.find(a => a.kind === "character")!.command;
	expect(legacyCharCmd).toContain("--character");

	const longExplainer = [
		"오늘 설명할 주제는 효율적인 시간 관리 원리와 단계별 정리 방법이에요.",
		"첫째 할 일을 중요도 기준으로 비교해 핵심 과제에 집중해야 해요.",
		"둘째 작업 중간에 비트에 맞춰 가볍게 스트레칭을 하면 집중력이 오래 유지돼요.",
		"셋째 하루 마감 전 결과를 분석하고 다음 날 계획을 짧게 정리하는 습관이 중요해요.",
		"이 구조로 일주일만 실천해도 업무 효율 차이를 데이터로 확인할 수 있어요.",
	].join(" ");
	const modeParsed = parseVideoArgs(["flat2d", "brief", "--text", longExplainer, "--json"]);
	const modeRes = await handleFlat2d(modeParsed.pos, modeParsed.flags, {}, true);
	expect(modeRes.code).toBe(0);
	expect(modeRes.json.mode).toBe("explainer");

	const longLine = "기존 슬라이드 대신 명확한 대비로 핵심을 빠르게 전달하는 방법";
	const { compactHeadline } = await import("../lib/flat2d-brief.ts");
	const compacted = compactHeadline(longLine, 16, 5);
	expect(compacted.length).toBeLessThanOrEqual(16);
	for (const word of compacted.split(" ")) {
		expect(longLine.split(" ")).toContain(word);
	}

	expect(() =>
		handleFlat2d(
			parseVideoArgs(["flat2d", "brief", "--audio", join(dir, "missing.wav"), "--json"]).pos,
			parseVideoArgs(["flat2d", "brief", "--audio", join(dir, "missing.wav"), "--json"]).flags,
			{},
			true,
		),
	).toBeDefined();
	const missingAudioParsed = parseVideoArgs(["flat2d", "brief", "--audio", join(dir, "missing.wav"), "--json"]);
	let audioErr = "";
	try {
		await handleFlat2d(missingAudioParsed.pos, missingAudioParsed.flags, {}, true);
	} catch (e) {
		audioErr = e instanceof Error ? e.message : String(e);
	}
	expect(audioErr).toContain("--audio");

	const projDir = join(dir, "one-stop");
	const initParsed = parseVideoArgs(["flat2d", "init", projDir, "--brief", briefOut, "--json"]);
	const initRes = await handleFlat2d(initParsed.pos, initParsed.flags, {}, true);
	expect(initRes.code).toBe(0);
	expect(initRes.json.briefInherited).toBe(true);
	expect(initRes.json.theme).toBe("neutral-starter");
	expect(existsSync(join(projDir, "brief.json"))).toBe(true);
	expect(existsSync(join(projDir, "design-system.json"))).toBe(true);
	const oneStopLint = lintFlat2dProject(projDir);
	expect(oneStopLint.errorCount).toBe(0);
	expect(oneStopLint.findings.some(f => f.code === "F2D-WARN-GENERIC-DESIGN")).toBe(true);

	const assetPlanParsed = parseVideoArgs([
		"flat2d", "asset", "plan", projDir,
		"--scene", "s1", "--kind", "bg", "--subject", "cozy sunlit cafe interior", "--json",
	]);
	const assetPlan = await handleFlat2d(assetPlanParsed.pos, assetPlanParsed.flags, {}, true);
	expect(assetPlan.code).toBe(0);
	expect(String(assetPlan.json.worldStyleLockApplied)).toContain("neutral-starter");
	expect(String(assetPlan.json.prompt)).toContain("NO generic bald clipart mascot");
});

test("큐레이션 테마 5종·Anti-Clipart 가드·behindCharacter·F2D-WARN-TOOL-JARGON·harnessGate·rhythm 캐시를 검증해요", async () => {
	const { FLAT2D_THEME_SPECS, FLAT2D_THEMES, getThemeSpec, NEUTRAL_STARTER_DESIGN_SYSTEM } = await import("../lib/flat2d-themes.ts");
	const { buildWorldStyleLock } = await import("../lib/flat2d-brief.ts");
	expect(FLAT2D_THEMES.length).toBe(5);
	for (const id of FLAT2D_THEMES) {
		const spec = FLAT2D_THEME_SPECS[id];
		expect(spec.strokeWidth).toBeLessThanOrEqual(3);
		expect(spec.shadowOffset).toBeLessThanOrEqual(4);
		const dump = JSON.stringify(spec.palettes).toUpperCase();
		expect(dump).not.toContain("#B8E846");
		expect(dump).not.toContain("#000000");
	}
	expect(getThemeSpec("unknown-custom-theme")).toBeUndefined();
	expect(buildWorldStyleLock("flat-cel", 0).theme).toBe(NEUTRAL_STARTER_DESIGN_SYSTEM.name);
	expect(buildWorldStyleLock("doodle", 0).theme).toBe(NEUTRAL_STARTER_DESIGN_SYSTEM.name);

	const sp = planSpriteAction("drum", { frames: 6, style: "flat-cel" });
	expect(sp.prompt).toContain("NO generic bald clipart mascot");
	expect(sp.prompt).toContain("NO Corporate Memphis");
	expect(sp.prompt).not.toContain("cute stylized mascot");

	const dir = makeTempDir();
	const proj = initFlat2dProject(join(dir, "theme-proj"), { mode: "music", theme: "midnight-groove", bpm: 120 });
	const tokensCode = readFileSync(join(proj.outDir, "src", "engine", "tokens.ts"), "utf8");
	expect(tokensCode).toContain("export const ENGINE_PRESET: Flat2dPreset =");
	expect(tokensCode).not.toContain("as const;");
	expect(tokensCode).toContain("midnight-groove");
	expect(tokensCode).not.toContain("#B8E846");

	const compCode = readFileSync(join(proj.outDir, "src", "Composition.tsx"), "utf8");
	expect(compCode).toContain('layer="front"');
	expect(compCode.indexOf("L3Character")).toBeLessThan(compCode.indexOf('layer="front"'));

	const l3Code = readFileSync(join(proj.outDir, "src", "engine", "layers", "L3Character.tsx"), "utf8");
	expect(l3Code).toContain("bottomShiftRatio");
	expect(l3Code).not.toContain("bottomShiftPx");
	expect(l3Code).toContain("Math.round(width * 0.92 - charSize)");
	expect(l3Code).toContain("Math.max(marginX, Math.min(width - charSize - marginX, rawLeftPx))");

	const rawProp = join(dir, "front-prop.png");
	writeFileSync(rawProp, encodePngRgba(128, 128, makeSpriteFrame(128, 128, { x: 24, y: 24, rw: 80, rh: 80 }, [220, 90, 60, 255], [0, 255, 0, 255])));

	const badPropParsed = parseVideoArgs([
		"flat2d", "asset", "add", proj.outDir, rawProp,
		"--kind", "prop", "--id", "bad-p", "--parallax-speed", "1.5", "--json",
	]);
	const badPropRes = await handleFlat2d(badPropParsed.pos, badPropParsed.flags, {}, true);
	expect(badPropRes.code).toBe(1);

	const unknownFlagParsed = parseVideoArgs([
		"flat2d", "asset", "add", proj.outDir, rawProp,
		"--kind", "prop", "--id", "bad-u", "--bogus-flag", "1", "--json",
	]);
	const unknownFlagRes = await handleFlat2d(unknownFlagParsed.pos, unknownFlagParsed.flags, {}, true);
	expect(unknownFlagRes.code).toBe(1);

	const frontPropParsed = parseVideoArgs([
		"flat2d", "asset", "add", proj.outDir, rawProp,
		"--kind", "prop", "--id", "front-mic", "--scene", "s1", "--behind-character", "false", "--json",
	]);
	const frontPropRes = await handleFlat2d(frontPropParsed.pos, frontPropParsed.flags, {}, true);
	expect(frontPropRes.code).toBe(0);
	const sbAfter = JSON.parse(readFileSync(join(proj.outDir, "storyboard.json"), "utf8")) as {
		scenes: Array<{ propAssets?: Array<{ id: string; behindCharacter?: boolean }> }>;
	};
	expect(sbAfter.scenes[0]?.propAssets?.[0]?.behindCharacter).toBe(false);

	const jargonProj = initFlat2dProject(join(dir, "jargon"), { mode: "explainer" });
	const jargonSbPath = join(jargonProj.outDir, "storyboard.json");
	const jargonSb = JSON.parse(readFileSync(jargonSbPath, "utf8")) as { scenes: Array<Record<string, unknown>> };
	jargonSb.scenes[0]!.subline = "worldStyleLock 과 ColorToken 으로 렌더링해요";
	writeFileSync(jargonSbPath, JSON.stringify(jargonSb, null, 2));
	const jargonLint = lintFlat2dProject(jargonProj.outDir);
	expect(jargonLint.ok).toBe(true);
	expect(jargonLint.findings.some(f => f.code === "F2D-WARN-TOOL-JARGON")).toBe(true);

	const fakePng = encodePngRgba(64, 36, makeSpriteFrame(64, 36, { x: 8, y: 6, rw: 48, rh: 24 }, [240, 120, 40, 255], [20, 20, 24, 255]));
	const qaNeedsPolish = await runFlat2dQa(jargonProj.outDir, {
		useFfmpegSheet: false,
		stillRunner: async cmd => {
			writeFileSync(cmd.find(a => a.endsWith(".png"))!, fakePng);
			return { exitCode: 0, stderr: "", timedOut: false };
		},
	});
	expect(qaNeedsPolish.harnessGate.status).toBe("needs-polish");
	expect(qaNeedsPolish.harnessGate.polishHints.length).toBeGreaterThanOrEqual(2);

	const passProj = initFlat2dProject(join(dir, "pass-proj"), { mode: "explainer" });
	const rawBg = join(dir, "bg.png");
	writeFileSync(rawBg, encodePngRgba(128, 72, makeSpriteFrame(128, 72, { x: 0, y: 0, rw: 128, rh: 72 }, [240, 232, 216, 255])));
	await handleFlat2d(
		parseVideoArgs(["flat2d", "asset", "add", passProj.outDir, rawBg, "--kind", "bg", "--id", "b1", "--scene", "s1", "--json"]).pos,
		parseVideoArgs(["flat2d", "asset", "add", passProj.outDir, rawBg, "--kind", "bg", "--id", "b1", "--scene", "s1", "--json"]).flags,
		{},
		true,
	);
	const qaPass = await runFlat2dQa(passProj.outDir, {
		useFfmpegSheet: false,
		stillRunner: async cmd => {
			writeFileSync(cmd.find(a => a.endsWith(".png"))!, fakePng);
			return { exitCode: 0, stderr: "", timedOut: false };
		},
	});
	expect(qaPass.harnessGate.status).toBe("pass");
	expect(qaPass.harnessGate.polishHints).toEqual([]);

	const rhythmCode = readFileSync(join(passProj.outDir, "src", "engine", "rhythm.ts"), "utf8");
	expect(rhythmCode).toContain("HIT_EVENT_CACHE = new WeakMap");
	expect(rhythmCode).toContain("findLastHitIndexAtOrBefore");
	const rhythmMod = (await import(pathToFileURL(join(passProj.outDir, "src", "engine", "rhythm.ts")).href)) as {
		resolveSpriteActionFrame: (
			frame: number,
			fps: number,
			bpm: number | null,
			sync: RhythmSyncInput | null,
			scene: Record<string, unknown>,
			manifest: Record<string, unknown>,
		) => { frameIndex: number; actionName: string; phase: string; hitPulse: number };
	};
	const sceneObj = { id: "s1", label: "", mode: "music", startSec: 0, endSec: 6, paletteIndex: 0, stageVariant: "stripes", headline: "", characterPlacement: "center", characterAction: "drum", cues: [] };
	const manifestObj = {
		version: 2, frameWidth: 64, frameHeight: 64, frameCount: 6, cols: 3, rows: 2,
		anchor: { x: 0.5, y: 1 }, padBottom: 6, spriteSheet: "sprite-sheet.png",
		actions: {
			drum: {
				name: "drum", frames: [0, 1, 2, 3, 4, 5], playMode: "kick-snare", trigger: "beat",
				readyFrame: 0, accentFrames: [5],
				alternatingPairs: [{ anticipation: 1, hit: 2, rebound: 0 }, { anticipation: 3, hit: 4, rebound: 0 }],
			},
		},
	};
	const syncObj: RhythmSyncInput = {
		version: 1, backend: "builtin-dsp", fps: 30, durationSec: 6, totalFrames: 180, bpm: 120,
		beatsSec: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5],
		beatFrames: [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165],
		downbeatsSec: [0, 2, 4], downbeatFrames: [0, 60, 120],
		kickOnsetsSec: [0, 1, 2, 3, 4, 5], kickOnsetFrames: [0, 30, 60, 90, 120, 150],
		snareOnsetsSec: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5], snareOnsetFrames: [15, 45, 75, 105, 135, 165],
		sections: [], vocalEnvelope: [], lipSyncCues: [],
	};
	const r1 = rhythmMod.resolveSpriteActionFrame(16, 30, 120, syncObj, sceneObj, manifestObj);
	const r2 = rhythmMod.resolveSpriteActionFrame(16, 30, 120, syncObj, sceneObj, manifestObj);
	expect(r1).toEqual(r2);
	expect(r1.phase).toBe("hit");
});

test("G4-R1: JPG 자동 디코드 + 크로마 despill + sprite plan --frames N 일치", async () => {
	const dir = makeTempDir();
	const { applyChromaKnockout, decodeImageRgbaFile } = await import("../lib/sprite-imaging.ts");
	const { readdirSync } = await import("node:fs");

	const beforeTmp = readdirSync(tmpdir()).filter(n => n.startsWith("dotz-imgconv-")).length;
	const srcPng = join(dir, "src.png");
	const srcPixels = makeSpriteFrame(64, 64, { x: 16, y: 12, rw: 32, rh: 40 }, [210, 60, 45, 255], [0, 255, 0, 255]);
	writeFileSync(srcPng, encodePngRgba(64, 64, srcPixels));

	const jpgPath = join(dir, "flow-output.jpg");
	const conv =
		process.platform === "darwin"
			? Bun.spawnSync(["sips", "-s", "format", "jpeg", srcPng, "--out", jpgPath], { stdout: "pipe", stderr: "pipe" })
			: Bun.spawnSync(["ffmpeg", "-y", "-i", srcPng, jpgPath], { stdout: "pipe", stderr: "pipe" });
	expect(conv.exitCode).toBe(0);
	expect(existsSync(jpgPath)).toBe(true);

	const decoded = decodeImageRgbaFile(jpgPath);
	expect(decoded.width).toBe(64);
	expect(decoded.height).toBe(64);
	const normRes = normalizeSprites(jpgPath, { outDir: join(dir, "jpg-norm"), size: "64x64", chromaBg: "auto", action: "talk" });
	expect(normRes.ok).toBe(true);
	const addRes = addSpritesToPack(normRes.manifestPath, jpgPath, { action: "idle", chromaBg: "auto" });
	expect(addRes.manifest.frameCount).toBe(2);

	const proj = initFlat2dProject(join(dir, "jpg-asset-proj"), { mode: "explainer" });
	const assetAddParsed = parseVideoArgs([
		"flat2d", "asset", "add", proj.outDir, jpgPath,
		"--kind", "bg", "--id", "cafe-jpg", "--scene", "s1", "--json",
	]);
	const assetAddRes = await handleFlat2d(assetAddParsed.pos, assetAddParsed.flags, {}, true);
	expect(assetAddRes.code).toBe(0);
	expect(existsSync(join(proj.outDir, "public", "assets", "bg", "cafe-jpg.png"))).toBe(true);
	const afterTmp = readdirSync(tmpdir()).filter(n => n.startsWith("dotz-imgconv-")).length;
	expect(afterTmp).toBe(beforeTmp);

	const w = 12;
	const h = 12;
	const d = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const off = (y * w + x) * 4;
			const isInner = x >= 3 && x <= 8 && y >= 3 && y <= 8;
			const isHole = x >= 5 && x <= 6 && y >= 5 && y <= 6;
			const isEdgeFringe = (x === 3 || x === 8) && y >= 4 && y <= 7;
			const isDust = x === 1 && y === 1;
			if (isHole) {
				d[off] = 20; d[off + 1] = 230; d[off + 2] = 20; d[off + 3] = 255;
			} else if (isEdgeFringe) {
				d[off] = 50; d[off + 1] = 175; d[off + 2] = 55; d[off + 3] = 255;
			} else if (isInner) {
				d[off] = 60; d[off + 1] = 45; d[off + 2] = 40; d[off + 3] = 255;
			} else if (isDust) {
				d[off] = 255; d[off + 1] = 255; d[off + 2] = 255; d[off + 3] = 12;
			} else {
				d[off] = 0; d[off + 1] = 255; d[off + 2] = 0; d[off + 3] = 255;
			}
		}
	}
	const knocked = applyChromaKnockout({ width: w, height: h, data: d }, "auto", 38);
	const holeOff = (5 * w + 5) * 4;
	expect(knocked.data[holeOff + 3]).toBe(0);
	const dustOff = (1 * w + 1) * 4;
	expect(knocked.data[dustOff + 3]).toBe(0);
	const fringeOff = (4 * w + 3) * 4;
	const fr = knocked.data[fringeOff]!;
	const fg = knocked.data[fringeOff + 1]!;
	const fb = knocked.data[fringeOff + 2]!;
	expect(fg).toBeLessThanOrEqual(Math.max(fr, fb));

	for (const preset of ["talk", "explain", "walk", "drum", "idle", "dance", "guitar", "custom"]) {
		const p = planSpriteAction(preset, { frames: 4, style: "flat-cel" });
		expect(p.frameCount).toBe(4);
		expect(p.cols).toBe(2);
		expect(p.rows).toBe(2);
		expect(p.poses.length).toBe(4);
		expect(p.prompt).toContain("2x2 uniform rectangular grid (4 evenly spaced invisible cells");
		expect(p.prompt).toContain("Panel 4 (");
		expect(p.prompt).not.toContain("Panel 5 (");
		expect(p.prompt).not.toContain("Panel 6 (");
	}
});

test("G4-R1: 오버스캔·비절단 cloneStack·스크림·비PPT split-compare·speed-bars·flipPalette·pipelineSteps·sprite-bind·맞춤형 DesignSystem", async () => {
	const dir = makeTempDir();
	const dsPath = join(dir, "kyoto-kissaten.json");
	const customDs = {
		name: "kyoto-kissaten-print",
		referenceNotes: ["Kyoto kissaten matchbook print typography", "Studio Ghibli quiet warm interior flat plates"],
		palette: {
			bg: "#F5EEE1",
			surface: "#FCF8F0",
			surfaceAlt: "#E6D9C3",
			ink: "#231B16",
			inkMuted: "#6F5F52",
			accent: "#B84A39",
			accentAlt: "#2E5B53",
			highlight: "#D69E36",
			hairline: "#D2C4AE",
		},
		typography: {
			displayFont: "Georgia, Pretendard, serif",
			bodyFont: "Pretendard, sans-serif",
			displayWeight: 800,
			displayTracking: "-0.02em",
			uppercaseDisplay: false,
		},
		craft: {
			strokeWidthPx: 2.5,
			shadowOffsetPx: 3,
			cornerRadiusPx: 4,
			paperGrainOpacity: 0.1,
			stageMotif: "warm-vignette",
		},
		worldStyleLock: "Vintage Kyoto kissaten woodblock-inspired flat 2D editorial illustration with soft cotton paper grain and muted matte pigments",
		characterDirection: "Calm 1:3.9 ratio cafe master with wavy dark hair, linen shirt, moss apron, thin wire glasses, warm espresso ink outline",
		antiSlopNegatives: ["NO Corporate Memphis", "NO generic clipart mascot", "NO 3D shading"],
	};
	writeFileSync(dsPath, JSON.stringify(customDs, null, 2));

	const briefPath = join(dir, "kyoto-brief.json");
	const briefParsed = parseVideoArgs(["flat2d", "brief", "--topic", "교토 킷사텐 커피", "--design-system", dsPath, "--out", briefPath, "--json"]);
	const briefRes = await handleFlat2d(briefParsed.pos, briefParsed.flags, {}, true);
	expect(briefRes.code).toBe(0);
	expect(briefRes.json.customNeeded).toBe(false);
	expect(briefRes.json.theme).toBe("kyoto-kissaten-print");
	expect(String(briefRes.json.worldStyleLock && (briefRes.json.worldStyleLock as { dnaPrompt: string }).dnaPrompt)).toContain("kyoto-kissaten-print");

	const steps = briefRes.json.pipelineSteps as string[];
	const initIdx = steps.findIndex(s => s.includes("flat2d init"));
	const assetIdx = steps.findIndex(s => s.includes("flat2d asset plan"));
	expect(initIdx).toBeGreaterThanOrEqual(0);
	expect(assetIdx).toBeGreaterThan(initIdx);

	const trackPath = join(dir, "track.wav");
	writeFileSync(trackPath, Buffer.alloc(64));
	const musicBriefRes = await handleFlat2d(
		parseVideoArgs(["flat2d", "brief", "--audio", trackPath, "--topic", "재즈 바이닐", "--design-system", dsPath, "--json"]).pos,
		parseVideoArgs(["flat2d", "brief", "--audio", trackPath, "--topic", "재즈 바이닐", "--design-system", dsPath, "--json"]).flags,
		{},
		true,
	);
	const musicScenes = musicBriefRes.json.scenes as Array<{ id: string; foregroundVariant: string; assets: Array<{ kind: string }> }>;
	expect(musicScenes[0]!.foregroundVariant).toBe("none");
	expect(musicScenes[0]!.assets.some(a => a.kind === "fg")).toBe(false);

	const projDir = join(dir, "kyoto-proj");
	const initParsed = parseVideoArgs(["flat2d", "init", projDir, "--brief", briefPath, "--design-system", dsPath, "--json"]);
	const initRes = await handleFlat2d(initParsed.pos, initParsed.flags, {}, true);
	expect(initRes.code).toBe(0);
	expect(lintFlat2dProject(projDir).errorCount).toBe(0);
	expect(lintFlat2dProject(projDir).warnCount).toBe(0);

	const tokens = readFileSync(join(projDir, "src", "engine", "tokens.ts"), "utf8");
	expect(tokens).toContain("kyoto-kissaten-print");
	expect(tokens).toContain("#F5EEE1");
	expect(tokens).toContain('STAGE_MOTIF: StageMotif = "warm-vignette"');
	expect(tokens).toContain("Georgia, Pretendard, serif");

	const l1 = readFileSync(join(projDir, "src", "engine", "layers", "L1StageParallax.tsx"), "utf8");
	expect(l1).toContain('inset: "-10%"');
	expect(l1).toContain('mixBlendMode: "multiply"');
	expect(l1).toContain("opacity: 0.12");

	const l2 = readFileSync(join(projDir, "src", "engine", "layers", "L2MidgroundType.tsx"), "utf8");
	expect(l2).toContain("cloneCount === 2 ? 0.78 : cloneCount === 3 ? 0.64 : 0.54");
	expect(l2).toContain("lineHeight: 0.96");
	expect(l2).not.toContain('overflow: "hidden"');
	expect(l2).toContain("linear-gradient(180deg, ${scrimBg}ee 0%, ${scrimBg}cc 55%, ${scrimBg}00 100%)");
	expect(l2).toContain("palette.surface}e8");
	expect(l2).toContain('inset: "-10%"');
	expect(l2).toContain("!hasBgLayers ?");

	const l4 = readFileSync(join(projDir, "src", "engine", "layers", "L4VirtualCamera.tsx"), "utf8");
	expect(l4).toContain('top: "44%"');
	expect(l4).toContain('top: "69%"');
	expect(l4).not.toContain('top: "14%"');
	expect(l4).not.toContain('bottom: "18%"');

	const l5 = readFileSync(join(projDir, "src", "engine", "layers", "L5TactileOverlay.tsx"), "utf8");
	expect(l5).not.toContain("ENGINE_THEME ===");
	expect(l5).toContain("PAPER_GRAIN_OPACITY");
	expect(l5).toContain("STAGE_MOTIF");

	const rawBg = join(dir, "bg.png");
	writeFileSync(rawBg, encodePngRgba(128, 72, makeSpriteFrame(128, 72, { x: 0, y: 0, rw: 128, rh: 72 }, [240, 232, 216, 255])));
	await handleFlat2d(
		parseVideoArgs(["flat2d", "asset", "add", projDir, rawBg, "--kind", "bg", "--id", "s1-room", "--scene", "s1", "--json"]).pos,
		parseVideoArgs(["flat2d", "asset", "add", projDir, rawBg, "--kind", "bg", "--id", "s1-room", "--scene", "s1", "--json"]).flags,
		{},
		true,
	);
	const sbBefore = JSON.parse(readFileSync(join(projDir, "storyboard.json"), "utf8")) as {
		scenes: Array<{ id: string; headline: string; bgLayers?: Array<{ file: string }> }>;
	};
	const origHeadline = sbBefore.scenes[0]!.headline;

	const rawSpDir = join(dir, "sp-raw");
	mkdirSync(rawSpDir, { recursive: true });
	writeFileSync(join(rawSpDir, "0.png"), encodePngRgba(32, 32, makeSpriteFrame(32, 32, { x: 8, y: 4, rw: 16, rh: 24 }, [40, 30, 25, 255])));
	const spNorm = normalizeSprites(rawSpDir, { outDir: join(dir, "sp-pack"), size: "64x64", action: "talk" });

	const bindParsed = parseVideoArgs(["flat2d", "sprite-bind", projDir, spNorm.manifestPath, "--json"]);
	const bindRes = await handleFlat2d(bindParsed.pos, bindParsed.flags, {}, true);
	expect(bindRes.code).toBe(0);
	expect(bindRes.json.compositionUpdated).toBe(true);
	expect(existsSync(join(projDir, "public", "sprite", "manifest.json"))).toBe(true);
	expect(existsSync(join(projDir, "public", "sprite", "sprite-sheet.png"))).toBe(true);

	const sbAfter = JSON.parse(readFileSync(join(projDir, "storyboard.json"), "utf8")) as {
		characterRenderer: string;
		spriteManifestFile: string;
		scenes: Array<{ id: string; headline: string; bgLayers?: Array<{ file: string }> }>;
	};
	expect(sbAfter.characterRenderer).toBe("sprite-sheet");
	expect(sbAfter.spriteManifestFile).toBe("sprite/manifest.json");
	expect(sbAfter.scenes[0]!.headline).toBe(origHeadline);
	expect(sbAfter.scenes[0]!.bgLayers?.[0]?.file).toBe("assets/bg/s1-room.png");
	expect(readFileSync(join(projDir, "src", "Composition.tsx"), "utf8")).toContain('spriteSheetFile="sprite/sprite-sheet.png"');

	const lowContrastDir = join(dir, "low-contrast");
	const badDsPath = join(dir, "bad-ds.json");
	writeFileSync(
		badDsPath,
		JSON.stringify({
			...customDs,
			name: "low-contrast-test",
			palette: { ...customDs.palette, bg: "#E0E0E0", ink: "#C8C8C8", accent: "#00FF00" },
			worldStyleLock: "corporate memphis flat vector",
		}),
	);
	initFlat2dProject(lowContrastDir, { designSystemPath: badDsPath, mode: "explainer" });
	const badLint = lintFlat2dProject(lowContrastDir);
	expect(badLint.findings.some(f => f.code === "F2D-WARN-LOW-CONTRAST")).toBe(true);
	expect(badLint.findings.some(f => f.code === "F2D-WARN-GENERIC-DESIGN")).toBe(true);
});

test("적대적 리뷰 회귀: P0-1 크로마 녹색 의상 보존·외곽선 색 보존·프린지 despill", async () => {
	const { applyChromaKnockout } = await import("../lib/sprite-imaging.ts");
	const w = 14;
	const h = 14;
	const data = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const off = (y * w + x) * 4;
			data[off] = 5;
			data[off + 1] = 250;
			data[off + 2] = 10;
			data[off + 3] = 255;
		}
	}
	const setPx = (x: number, y: number, r: number, g: number, b: number, a = 255) => {
		const off = (y * w + x) * 4;
		data[off] = r;
		data[off + 1] = g;
		data[off + 2] = b;
		data[off + 3] = a;
	};
	for (let y = 3; y <= 10; y++) {
		for (let x = 3; x <= 10; x++) {
			setPx(x, y, 25, 200, 35);
		}
	}
	setPx(3, 5, 30, 130, 50);
	setPx(10, 5, 60, 240, 65);
	setPx(10, 6, 70, 235, 80);
	setPx(6, 6, 20, 230, 20);
	setPx(5, 7, 43, 91, 74);

	const out = applyChromaKnockout({ width: w, height: h, data }, "#00FF00", 38);
	const px = (x: number, y: number) => {
		const off = (y * w + x) * 4;
		return [out.data[off]!, out.data[off + 1]!, out.data[off + 2]!, out.data[off + 3]!];
	};
	expect(px(0, 0)[3]).toBe(0);
	expect(px(6, 6)[3]).toBe(0);
	expect(px(6, 4)).toEqual([25, 200, 35, 255]);
	expect(px(5, 7)).toEqual([43, 91, 74, 255]);
	expect(px(3, 5)).toEqual([30, 130, 50, 255]);
	const fringe1 = px(10, 5);
	expect(fringe1[1]).toBeLessThanOrEqual(Math.max(fringe1[0]!, fringe1[2]!));
	const fringe2 = px(10, 6);
	expect(fringe2[1]).toBeLessThanOrEqual(Math.max(fringe2[0]!, fringe2[2]!));
});

test("적대적 리뷰 회귀: P0-2 manifest 경로 이탈 차단·재작성 & P1-8 sprite-bind 부분 불일치 보호", async () => {
	const { bindSpritePackToProject } = await import("../lib/flat2d-sprite-bind.ts");
	const dir = makeTempDir();
	const proj = initFlat2dProject(join(dir, "bind-safe"), { mode: "explainer" });
	const badDir = join(dir, "bad-manifest");
	mkdirSync(badDir, { recursive: true });
	const badRelManifest = join(badDir, "manifest.json");
	writeFileSync(badRelManifest, JSON.stringify({ version: 1, spriteSheet: "../../etc/passwd", frameCount: 1 }));
	expect(() => bindSpritePackToProject(proj.outDir, badRelManifest)).toThrow(/벗어났/);
	expect(() => initFlat2dProject(join(dir, "init-bad"), { spriteManifestPath: badRelManifest })).toThrow(/벗어났/);

	const badAbsManifest = join(badDir, "abs.json");
	writeFileSync(badAbsManifest, JSON.stringify({ version: 1, spriteSheet: "/etc/passwd", frameCount: 1 }));
	expect(() => bindSpritePackToProject(proj.outDir, badAbsManifest)).toThrow(/유효하지 않은/);

	const badJsonManifest = join(badDir, "broken.json");
	writeFileSync(badJsonManifest, "{not-json");
	expect(() => bindSpritePackToProject(proj.outDir, badJsonManifest)).toThrow(/파싱 실패/);

	const missingSheetField = join(badDir, "nosheet.json");
	writeFileSync(missingSheetField, JSON.stringify({ version: 1, frameCount: 1 }));
	expect(() => bindSpritePackToProject(proj.outDir, missingSheetField)).toThrow(/spriteSheet/);

	const nestedDir = join(dir, "nested-pack");
	mkdirSync(join(nestedDir, "sub"), { recursive: true });
	const sheetPng = encodePngRgba(32, 32, makeSpriteFrame(32, 32, { x: 8, y: 4, rw: 16, rh: 24 }, [40, 30, 25, 255]));
	writeFileSync(join(nestedDir, "sub", "custom.png"), sheetPng);
	const nestedManifest = join(nestedDir, "manifest.json");
	writeFileSync(nestedManifest, JSON.stringify({ version: 1, spriteSheet: "sub/custom.png", frameCount: 1, frameWidth: 32, frameHeight: 32, cols: 1, rows: 1, anchor: { x: 0.5, y: 1 }, padBottom: 2 }));

	const compPath = join(proj.outDir, "src", "Composition.tsx");
	const origComp = readFileSync(compPath, "utf8");
	writeFileSync(compPath, origComp.replace("const spriteManifest: SpriteManifest | null = null;", "const customManifest: SpriteManifest | null = null;"));
	const sbPath = join(proj.outDir, "storyboard.json");
	const sbBefore = readFileSync(sbPath, "utf8");
	expect(() => bindSpritePackToProject(proj.outDir, nestedManifest)).toThrow(/패턴이 일치하지/);
	expect(readFileSync(sbPath, "utf8")).toBe(sbBefore);
	expect(existsSync(join(proj.outDir, "public", "sprite", "manifest.json"))).toBe(false);

	const forced = bindSpritePackToProject(proj.outDir, nestedManifest, { force: true });
	expect(forced.compositionUpdated).toBe(true);
	const rewrittenManifest = JSON.parse(readFileSync(forced.manifestPath, "utf8")) as { spriteSheet: string };
	expect(rewrittenManifest.spriteSheet).toBe("sprite-sheet.png");

	const scaffoldNested = initFlat2dProject(join(dir, "scaffold-nested"), { spriteManifestPath: nestedManifest });
	const scaffoldManifest = JSON.parse(readFileSync(join(scaffoldNested.outDir, "public", "sprite", "manifest.json"), "utf8")) as { spriteSheet: string };
	expect(scaffoldManifest.spriteSheet).toBe("sprite-sheet.png");
});

test("적대적 리뷰 회귀: P0-3 flipPalette+split-compare 대비 >= 4.5 & P1-4/P1-5/P1-6/P1-7/P2 마감", async () => {
	const {
		buildDesignSystemWorldLockPrompt,
		contrastRatioHex,
		designSystemToThemePalettes,
		NEUTRAL_STARTER_DESIGN_SYSTEM,
		resolveScenePaletteColors,
		validateDesignSystem,
	} = await import("../lib/flat2d-design-system.ts");
	const { FLAT2D_THEME_SPECS, FLAT2D_THEMES } = await import("../lib/flat2d-themes.ts");
	const { decodeImageRgbaFile } = await import("../lib/sprite-imaging.ts");

	const allPalettes = [
		...designSystemToThemePalettes(NEUTRAL_STARTER_DESIGN_SYSTEM),
		...FLAT2D_THEMES.flatMap(id => FLAT2D_THEME_SPECS[id].palettes),
	];
	for (const pal of allPalettes) {
		const flip = resolveScenePaletteColors(pal.colors, { flip: true });
		expect(contrastRatioHex(flip.ink, flip.bg)).toBeGreaterThanOrEqual(4.5);
		expect(contrastRatioHex(flip.surface, flip.primary)).toBeGreaterThanOrEqual(4.5);
		expect(contrastRatioHex(flip.highlight, flip.bgAlt)).toBeGreaterThanOrEqual(4.5);
		const sil = resolveScenePaletteColors(pal.colors, { silhouette: true });
		expect(contrastRatioHex(sil.ink, sil.bg)).toBeGreaterThanOrEqual(4.5);
	}

	const dir = makeTempDir();
	const srcPng = join(dir, "real.png");
	writeFileSync(srcPng, encodePngRgba(32, 32, makeSpriteFrame(32, 32, { x: 4, y: 4, rw: 24, rh: 24 }, [200, 50, 40, 255])));
	const fakeExt = join(dir, "-jpeg-named.png");
	const conv = process.platform === "darwin"
		? Bun.spawnSync(["sips", "-s", "format", "jpeg", srcPng, "--out", fakeExt], { stdout: "pipe", stderr: "pipe" })
		: Bun.spawnSync(["ffmpeg", "-y", "-i", srcPng, fakeExt], { stdout: "pipe", stderr: "pipe" });
	expect(conv.exitCode).toBe(0);
	const decFake = decodeImageRgbaFile(fakeExt);
	expect(decFake.width).toBe(32);
	expect(decFake.height).toBe(32);

	const cleanProj = initFlat2dProject(join(dir, "neg-guard"), { mode: "explainer" });
	const negDs = {
		...NEUTRAL_STARTER_DESIGN_SYSTEM,
		name: "editorial-neg-test",
		customNeeded: false,
		referenceNotes: ["New Yorker ink cover print"],
		worldStyleLock: "Crisp risograph flat 2D editorial illustration, NO Corporate Memphis, avoid generic clipart mascot",
		characterDirection: "1:4 ratio studio host, NO stock clipart, warm ink outline",
		scenePalettes: [
			{ id: "bad-sp", label: "Low Contrast", colors: { bg: "#DCDCDC", ink: "#C0C0C0" } },
		],
	};
	writeFileSync(join(cleanProj.outDir, "design-system.json"), JSON.stringify(negDs, null, 2));
	const negLint = lintFlat2dProject(cleanProj.outDir);
	expect(negLint.findings.some(f => f.code === "F2D-WARN-GENERIC-DESIGN")).toBe(false);
	expect(negLint.findings.some(f => f.code === "F2D-WARN-LOW-CONTRAST" && f.message.includes("bad-sp"))).toBe(true);

	const emptyMetaDs = {
		...NEUTRAL_STARTER_DESIGN_SYSTEM,
		name: "custom-empty-meta",
		customNeeded: false,
		referenceNotes: [],
		worldStyleLock: "",
		characterDirection: "",
	};
	writeFileSync(join(cleanProj.outDir, "design-system.json"), JSON.stringify(emptyMetaDs, null, 2));
	expect(lintFlat2dProject(cleanProj.outDir).findings.some(f => f.code === "F2D-WARN-GENERIC-DESIGN")).toBe(true);

	writeFileSync(join(cleanProj.outDir, "design-system.json"), "{corrupt");
	const corruptLint = lintFlat2dProject(cleanProj.outDir);
	expect(corruptLint.ok).toBe(false);
	expect(corruptLint.findings.some(f => f.severity === "error" && f.file === "design-system.json")).toBe(true);

	expect(validateDesignSystem({ ...NEUTRAL_STARTER_DESIGN_SYSTEM, scenePalettes: [null] }).ok).toBe(false);
	expect(validateDesignSystem({ ...NEUTRAL_STARTER_DESIGN_SYSTEM, scenePalettes: [{ colors: { bg: "not-hex" } }] }).ok).toBe(false);
	expect(() => buildDesignSystemWorldLockPrompt({ ...NEUTRAL_STARTER_DESIGN_SYSTEM, scenePalettes: [] }, -3)).not.toThrow();
	expect(buildDesignSystemWorldLockPrompt({ ...NEUTRAL_STARTER_DESIGN_SYSTEM, scenePalettes: [] }, -3)).toContain("neutral-starter");

	const l1 = readFileSync(join(cleanProj.outDir, "src", "engine", "layers", "L1StageParallax.tsx"), "utf8");
	expect(l1).toContain("const GRID_LINE_INDICES =");
	expect(l1).toContain("const STRIPE_INDICES =");
	expect(l1).toContain("const CHECKER_ROW_INDICES =");
	expect(l1).toContain("canvasStyle: React.CSSProperties");
	expect(l1).toContain('inset: "-10%"');

	const l2 = readFileSync(join(cleanProj.outDir, "src", "engine", "layers", "L2MidgroundType.tsx"), "utf8");
	expect(l2).toContain("maxFontForSafeZone");
	expect(l2).toContain("Math.round(height * 0.28)");
	expect(l2).toContain("pickReadableTextColor");
	expect(l2).not.toContain('transform: `translate(-50%, -50%) rotate(-3deg) scale(${verdictScale.toFixed(3)})`');

	const typesTs = readFileSync(join(cleanProj.outDir, "src", "engine", "types.ts"), "utf8");
	expect(typesTs).toContain("cloneStack?: 1 | 2 | 3 | 4;");

	const calcMusicFont = (headline: string, cloneCount: number, width = 1920, height = 1080, isPortrait = false) => {
		const rawSegs = headline.split(/\r?\n/);
		const estLines = rawSegs.reduce((s, seg) => s + Math.max(1, Math.ceil(seg.length / (isPortrait ? 12 : 18))), 0);
		const lines = Math.max(1, rawSegs.length, estLines);
		const gap = cloneCount >= 3 ? 2 : 4;
		const budget = Math.max(24, Math.round(height * 0.28) - gap * Math.max(0, cloneCount - 1));
		const maxFont = Math.max(14, Math.floor(budget / (cloneCount * lines * 0.96)));
		const cloneScale = cloneCount <= 1 ? 1 : cloneCount === 2 ? 0.78 : cloneCount === 3 ? 0.64 : 0.54;
		const base = isPortrait ? Math.round(width * 0.11) : Math.round(width * 0.068);
		const fs = Math.min(maxFont, Math.round(base * (lines >= 2 ? 0.72 : 1) * cloneScale));
		return cloneCount * lines * fs * 0.96 + gap * Math.max(0, cloneCount - 1);
	};
	expect(calcMusicFont("LINE 1\nLINE 2\nLINE 3\nLINE 4", 4)).toBeLessThanOrEqual(1080 * 0.28);
	expect(calcMusicFont("TOP LINE\nBOTTOM LINE", 4)).toBeLessThanOrEqual(1080 * 0.28);
	expect(calcMusicFont("ONE\nTWO", 3, 1080, 1920, true)).toBeLessThanOrEqual(1920 * 0.28);
});

test("G4-R3 폴리싱: L4 클리핑 분리·flip topScrim 고정·크로스 오버랩 전환·L3 접지·step 카드·크로마 필터·music harnessGate", async () => {
	const dir = makeTempDir();
	const musicProj = initFlat2dProject(join(dir, "music-r3"), { mode: "music", platform: "shorts", bpm: 120 });

	const l4 = readFileSync(join(musicProj.outDir, "src", "engine", "layers", "L4VirtualCamera.tsx"), "utf8");
	const l4Cam = l4.slice(l4.indexOf("export const L4VirtualCamera"));
	const outerIdx = l4Cam.indexOf('overflow: "hidden"');
	const innerIdx = l4Cam.indexOf('overflow: "visible"');
	expect(outerIdx).toBeGreaterThan(-1);
	expect(innerIdx).toBeGreaterThan(outerIdx);
	const outerSnippet = l4Cam.slice(outerIdx, innerIdx);
	expect(outerSnippet).not.toContain("transform:");
	expect(l4Cam.slice(innerIdx)).toContain("translate3d(");

	const l2 = readFileSync(join(musicProj.outDir, "src", "engine", "layers", "L2MidgroundType.tsx"), "utf8");
	expect(l2).toContain("const useBaseScrim = hasBgLayers && flipActive && Boolean(basePalette);");
	expect(l2).toContain("const scrimBg = useBaseScrim ? basePalette!.bg : palette.bg;");
	expect(l2).toContain("backgroundColor: `${stepCardBg}f2`");
	expect(l2).not.toContain("backgroundColor: `${palette.bg}d6`");

	const comp = readFileSync(join(musicProj.outDir, "src", "Composition.tsx"), "utf8");
	expect(comp).toContain("const TRANSITION_OVERLAP_FRAMES = 10;");
	expect(comp).toContain("isOverlapTransition(nextScene.transitionIn)");
	expect(comp).toContain("Math.min(TRANSITION_OVERLAP_FRAMES, totalFrames - rawEndFrame, nextDuration)");
	expect(comp).toContain("const durationInFrames = Math.max(1, baseDuration + overlapFrames);");
	expect(comp).toContain("clipPath: `inset(0 0 0 ${((1 - trP) * 100).toFixed(2)}%)`");
	expect(comp).toContain("clipPath: `circle(${(trP * 125).toFixed(2)}% at 50% 50%)`");
	expect(comp).toContain("basePalette={basePalette}");
	expect(comp).toContain("flipActive={flipActive}");
	expect(comp).toContain("<Sequence key={scene.id} from={startFrame} durationInFrames={durationInFrames}>");

	const l5 = readFileSync(join(musicProj.outDir, "src", "engine", "layers", "L5TactileOverlay.tsx"), "utf8");
	expect(l5).not.toContain('inset: 0, backgroundColor: palette.ink, transform: `translateX(${(-trP * 100).toFixed(1)}%)`');
	expect(l5).not.toContain('inset: 0, backgroundColor: palette.ink, clipPath: `circle(');

	const typesTs = readFileSync(join(musicProj.outDir, "src", "engine", "types.ts"), "utf8");
	expect(typesTs).toContain("characterBottomPct?: number; characterScale?: number;");

	const l3 = readFileSync(join(musicProj.outDir, "src", "engine", "layers", "L3Character.tsx"), "utf8");
	expect(l3).toContain("const SHOT_PROFILES:");
	expect(l3).toMatch(/wide:\s*\(isPortrait\)\s*=>\s*\(\{[^}]*bottomShiftRatio:\s*isPortrait \? 0\.04 : 0\.03/);
	expect(l3).toContain("scene?.characterBottomPct");
	expect(l3).toContain("scene?.characterScale");
	expect(l3).toContain("Math.max(0.6, Math.min(1.6, scene.characterScale))");

	const dsPath = join(dir, "chroma-conflict-ds.json");
	const { NEUTRAL_STARTER_DESIGN_SYSTEM } = await import("../lib/flat2d-design-system.ts");
	writeFileSync(
		dsPath,
		JSON.stringify({
			...NEUTRAL_STARTER_DESIGN_SYSTEM,
			name: "chroma-filter-test",
			customNeeded: false,
			referenceNotes: ["indie jazz poster"],
			worldStyleLock: "Flat 2D jazz stage, leave upper 35% of the canvas calm for title typography, warm ink outline",
			antiSlopNegatives: [
				"NO generic bald clipart mascot",
				"NO neon lime green",
				"NO neon green glow",
				"NO Corporate Memphis",
			],
		}),
	);
	const briefDir = join(dir, "brief-test");
	mkdirSync(briefDir, { recursive: true });
	const briefPath = join(briefDir, "brief.json");
	const { buildFlat2dBrief } = await import("../lib/flat2d-brief.ts");
	await buildFlat2dBrief({ topic: "재즈 드럼 라이브", designSystemPath: dsPath, mode: "music", outPath: briefPath });
	const spGreen = planSpriteAction("drum", { briefPath, chromaColor: "#00FF00" });
	expect(spGreen.prompt).not.toMatch(/upper \d+% of.*canvas/i);
	expect(spGreen.prompt).not.toMatch(/NO neon (?:lime )?green/i);
	expect(spGreen.prompt).toContain("NO Corporate Memphis");
	expect(spGreen.prompt).toContain("no green clothing");

	const spMagenta = planSpriteAction("drum", { briefPath, chromaColor: "#FF00FF" });
	expect(spMagenta.prompt).not.toMatch(/upper \d+% of.*canvas/i);
	expect(spMagenta.prompt).toMatch(/NO neon lime green/i);

	const rawBg = join(dir, "stage.png");
	writeFileSync(rawBg, encodePngRgba(64, 64, makeSpriteFrame(64, 64, { x: 0, y: 0, rw: 64, rh: 64 }, [20, 26, 40, 255])));
	await handleFlat2d(
		parseVideoArgs(["flat2d", "asset", "add", musicProj.outDir, rawBg, "--kind", "bg", "--id", "stage-bg", "--scene", "s1", "--json"]).pos,
		parseVideoArgs(["flat2d", "asset", "add", musicProj.outDir, rawBg, "--kind", "bg", "--id", "stage-bg", "--scene", "s1", "--json"]).flags,
		{},
		true,
	);
	const sbPath = join(musicProj.outDir, "storyboard.json");
	const sb = JSON.parse(readFileSync(sbPath, "utf8")) as {
		mode: string;
		scenes: Array<Record<string, unknown>>;
	};
	sb.mode = "music";
	sb.scenes = [
		{ ...sb.scenes[0]!, id: "s1", mode: "music", layout: "music-stage", characterShot: "wide", cloneStack: 1, transitionIn: "cut", startSec: 0, endSec: 3 },
		{ ...sb.scenes[0]!, id: "s2", mode: "music", layout: "music-stage", characterShot: "medium", cloneStack: 2, transitionIn: "wipe-left", startSec: 3, endSec: 6 },
		{ ...sb.scenes[0]!, id: "s3", mode: "music", layout: "music-stage", characterShot: "closeup", cloneStack: 3, transitionIn: "iris", startSec: 6, endSec: 9 },
	];
	writeFileSync(sbPath, JSON.stringify(sb, null, 2));
	const fakePng = encodePngRgba(64, 64, makeSpriteFrame(64, 64, { x: 8, y: 8, rw: 48, rh: 48 }, [240, 120, 40, 255], [20, 20, 24, 255]));
	const qaMusic = await runFlat2dQa(musicProj.outDir, {
		useFfmpegSheet: false,
		stillRunner: async cmd => {
			writeFileSync(cmd.find(a => a.endsWith(".png"))!, fakePng);
			return { exitCode: 0, stderr: "", timedOut: false };
		},
	});
	expect(qaMusic.metrics.distinctLayouts).toBe(1);
	expect(qaMusic.metrics.distinctShotScales).toBe(3);
	expect(qaMusic.metrics.distinctCloneStacks).toBe(3);
	expect(qaMusic.harnessGate.status).toBe("pass");
	expect(qaMusic.harnessGate.polishHints).toEqual([]);

	const expProj = initFlat2dProject(join(dir, "exp-single-layout"), { mode: "explainer" });
	await handleFlat2d(
		parseVideoArgs(["flat2d", "asset", "add", expProj.outDir, rawBg, "--kind", "bg", "--id", "exp-bg", "--scene", "s1", "--json"]).pos,
		parseVideoArgs(["flat2d", "asset", "add", expProj.outDir, rawBg, "--kind", "bg", "--id", "exp-bg", "--scene", "s1", "--json"]).flags,
		{},
		true,
	);
	const expSbPath = join(expProj.outDir, "storyboard.json");
	const expSb = JSON.parse(readFileSync(expSbPath, "utf8")) as { mode: string; scenes: Array<Record<string, unknown>> };
	expSb.scenes = expSb.scenes.map((sc, i) => ({
		...sc,
		layout: "hero-stat",
		characterShot: i === 0 ? "wide" : i === 1 ? "medium" : "closeup",
		cloneStack: i + 1,
	}));
	writeFileSync(expSbPath, JSON.stringify(expSb, null, 2));
	const qaExp = await runFlat2dQa(expProj.outDir, {
		useFfmpegSheet: false,
		stillRunner: async cmd => {
			writeFileSync(cmd.find(a => a.endsWith(".png"))!, fakePng);
			return { exitCode: 0, stderr: "", timedOut: false };
		},
	});
	expect(qaExp.harnessGate.status).toBe("needs-polish");
	expect(qaExp.harnessGate.polishHints.some(h => h.includes("레이아웃 다양성이 낮아요"))).toBe(true);
});
