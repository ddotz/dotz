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
	expect(lintFlat2dProject(expCel.outDir).warnCount).toBe(0);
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
	expect(placeholderLint.warnCount).toBe(1);
	expect(placeholderLint.findings[0]?.code).toBe("F2D-WARN-PLACEHOLDER-SVG");

	const customRigPath = join(placeholderProj.outDir, "src", "engine", "layers", "L3Character.tsx");
	writeFileSync(
		customRigPath,
		readFileSync(customRigPath, "utf8").replace('data-flat2d-placeholder="svg-rig" ', ""),
	);
	expect(lintFlat2dProject(placeholderProj.outDir).warnCount).toBe(0);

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
	expect(lintFlat2dProject(expDoodle.outDir).warnCount).toBe(0);

	const storyProj = initFlat2dProject(join(dir, "story-cel"), {
		preset: "flat-cel",
		mode: "story",
		title: "이야기 에피소드",
	});
	expect(lintFlat2dProject(storyProj.outDir).errorCount).toBe(0);
	expect(lintFlat2dProject(storyProj.outDir).warnCount).toBe(0);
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
	expect(lintFlat2dProject(musicDoodle.outDir).warnCount).toBe(0);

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

test("flat2d-qa는 explainer(무음 큐)·music(킥 피크) 프레임을 고르고 컨택트 시트와 5항목 스코어카드를 생성해요", async () => {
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
	expect(qaRes.scorecard.length).toBe(5);
	expect(qaRes.scorecard.map(i => i.id)).toEqual([
		"no_3d_no_ppt",
		"silhouette_readability",
		"ground_anchor",
		"palette_discipline",
		"beat_and_step_feel",
	]);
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
	expect(lintRes.json.warnCount).toBe(0);

	const phParsed = parseVideoArgs(["flat2d", "init", join(dir, "cli-ph"), "--mode", "music", "--placeholder-svg", "--json"]);
	const phInit = await handleFlat2d(phParsed.pos, phParsed.flags, {}, true);
	expect(phInit.code).toBe(0);
	const phLintParsed = parseVideoArgs(["flat2d", "lint", join(dir, "cli-ph"), "--json"]);
	const phLint = await handleFlat2d(phLintParsed.pos, phLintParsed.flags, {}, true);
	expect(phLint.code).toBe(0);
	expect(phLint.json.errorCount).toBe(0);
	expect(phLint.json.warnCount).toBe(1);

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
	expect(lintFlat2dProject(proj.outDir).warnCount).toBe(0);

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
