import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchVideoCli } from "../lib/cli.ts";
import {
	createCompose25dTemplate,
	evaluateCompose25dFrame,
	exportCompose25dRemotion,
	lintCompose25dSpec,
	renderCompose25d,
	type Compose25dSpec,
} from "../lib/compose25d.ts";
import { mulberry32 } from "../lib/compose25d-eval.ts";
import { buildCompose25dFrameSvg } from "../lib/compose25d-svg.ts";
import type { SyncAnalysisResult } from "../lib/sync.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-compose25d-"));
	createdTmp.push(dir);
	return dir;
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

async function writeSvgAsPng(svg: string, width: number, outPath: string): Promise<void> {
	const { Resvg } = await import("@resvg/resvg-js");
	const png = new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().asPng();
	writeFileSync(outPath, png);
}

async function createTestAssets(dir: string): Promise<{
	bg: string;
	mid: string;
	fg: string;
	charNeutral: string;
	charBlink: string;
	charTalkLow: string;
	charTalkHigh: string;
}> {
	const bg = join(dir, "bg.png");
	const mid = join(dir, "mid.png");
	const fg = join(dir, "fg.png");
	const charNeutral = join(dir, "char-neutral.png");
	const charBlink = join(dir, "char-blink.png");
	const charTalkLow = join(dir, "char-talk-low.png");
	const charTalkHigh = join(dir, "char-talk-high.png");

	await writeSvgAsPng(
		`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#223052"/><stop offset="65%" stop-color="#4A6B8A"/><stop offset="100%" stop-color="#E7B98A"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/><circle cx="510" cy="95" r="42" fill="#FFF2CC" opacity="0.85"/><path d="M0 265 Q160 210 340 250 T640 235 L640 360 L0 360 Z" fill="#2A4058"/></svg>`,
		640,
		bg,
	);
	await writeSvgAsPng(
		`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><path d="M0 295 Q190 250 380 285 T640 270 L640 360 L0 360 Z" fill="#3B5C5A"/><rect x="70" y="190" width="90" height="110" rx="10" fill="#D98E54"/><rect x="92" y="214" width="46" height="38" rx="4" fill="#FFF0C4"/></svg>`,
		640,
		mid,
	);
	await writeSvgAsPng(
		`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><ellipse cx="70" cy="335" rx="95" ry="42" fill="#1E352F" opacity="0.9"/><ellipse cx="580" cy="330" rx="105" ry="46" fill="#1E352F" opacity="0.9"/></svg>`,
		640,
		fg,
	);

	const makeChar = (eyes: string, mouth: string) =>
		`<svg xmlns="http://www.w3.org/2000/svg" width="240" height="320"><ellipse cx="120" cy="235" rx="56" ry="68" fill="#E87A5D"/><circle cx="120" cy="118" r="56" fill="#FFE0BD"/><path d="M64 110 Q120 42 176 110 Q162 72 120 74 Q78 72 64 110 Z" fill="#332620"/>${eyes}${mouth}</svg>`;

	await writeSvgAsPng(
		makeChar(
			`<circle cx="99" cy="116" r="6" fill="#221A17"/><circle cx="141" cy="116" r="6" fill="#221A17"/>`,
			`<path d="M106 144 Q120 152 134 144" stroke="#7A3E36" stroke-width="4" fill="none" stroke-linecap="round"/>`,
		),
		240,
		charNeutral,
	);
	await writeSvgAsPng(
		makeChar(
			`<path d="M91 116 Q99 122 107 116" stroke="#221A17" stroke-width="4" fill="none" stroke-linecap="round"/><path d="M133 116 Q141 122 149 116" stroke="#221A17" stroke-width="4" fill="none" stroke-linecap="round"/>`,
			`<path d="M106 144 Q120 152 134 144" stroke="#7A3E36" stroke-width="4" fill="none" stroke-linecap="round"/>`,
		),
		240,
		charBlink,
	);
	await writeSvgAsPng(
		makeChar(
			`<circle cx="99" cy="116" r="6" fill="#221A17"/><circle cx="141" cy="116" r="6" fill="#221A17"/>`,
			`<ellipse cx="120" cy="146" rx="10" ry="6" fill="#8C3B32"/>`,
		),
		240,
		charTalkLow,
	);
	await writeSvgAsPng(
		makeChar(
			`<circle cx="99" cy="116" r="6" fill="#221A17"/><circle cx="141" cy="116" r="6" fill="#221A17"/>`,
			`<ellipse cx="120" cy="147" rx="14" ry="12" fill="#8C3B32"/>`,
		),
		240,
		charTalkHigh,
	);

	return { bg, mid, fg, charNeutral, charBlink, charTalkLow, charTalkHigh };
}

test("2.5D 스펙 린트(red -> green)와 결정론 프레임 평가(패럴랙스·눈깜빡임·립싱크·비트펀치·자막)를 검증해요", async () => {
	const dir = makeTempDir();
	const assets = await createTestAssets(dir);

	const badSpec: Compose25dSpec = {
		platform: "invalid" as "youtube",
		fps: 0,
		durationSec: -2,
		camera: { move: "teleport" as "drift" },
		planes: [{ id: "p1", role: "bg", path: join(dir, "missing.png"), z: -1 }],
		characters: [
			{
				id: "c1",
				z: 1,
				x: 0.5,
				y: 0.5,
				variants: { neutral: join(dir, "missing-char.png") },
				blink: { enabled: true, minIntervalSec: 0.5, maxIntervalSec: 12 },
				grounding: { contactShadow: false, rimLightOpacity: 0 },
			},
		],
	};
	const red = lintCompose25dSpec(badSpec, { baseDir: dir, checkFiles: true });
	expect(red.ok).toBe(false);
	expect(red.failCount).toBeGreaterThanOrEqual(5);
	expect(red.warnCount).toBeGreaterThanOrEqual(2);

	const goodSpec: Compose25dSpec = {
		version: 1,
		title: "결정론 2.5D 테스트",
		platform: "youtube",
		width: 640,
		height: 360,
		fps: 24,
		durationSec: 6,
		seed: 123,
		camera: {
			move: "pan-right",
			panX: 40,
			panY: 8,
			zoomFrom: 1.0,
			zoomTo: 1.08,
			beatPunchStrength: 0.03,
			beatPunchDecaySec: 0.25,
			focalZ: 1.0,
			depthBlurMaxPx: 4,
		},
		planes: [
			{ id: "bg", role: "bg", path: assets.bg, z: 2.5, scale: 1.15 },
			{ id: "mid", role: "mid", path: assets.mid, z: 1.2, scale: 1.06 },
			{ id: "fg", role: "fg", path: assets.fg, z: 0.7, scale: 1.04 },
		],
		characters: [
			{
				id: "hero",
				z: 1.0,
				x: 0.5,
				y: 0.6,
				heightRatio: 0.62,
				variants: {
					neutral: assets.charNeutral,
					blink: assets.charBlink,
					talkLow: assets.charTalkLow,
					talkHigh: assets.charTalkHigh,
				},
				blink: { enabled: true, minIntervalSec: 2.8, maxIntervalSec: 4.2, durationSec: 0.14 },
				lipSync: { enabled: true, lowThreshold: 0.2, highThreshold: 0.55 },
			},
		],
		atmosphere: {
			vignette: 0.3,
			grain: 0.15,
			particles: { count: 10, color: "#FFF6DC", opacity: 0.4, speed: 16, sizeMin: 2, sizeMax: 4 },
		},
		subtitles: {
			enabled: true,
			scrimBottom: 0.4,
			cues: [{ startSec: 0.2, endSec: 2.8, text: "다중 평면 깊이감과 표정이 살아 움직여요" }],
		},
	};

	const green = lintCompose25dSpec(goodSpec, { baseDir: dir, checkFiles: true });
	expect(green.ok).toBe(true);
	expect(green.status).toBe("pass");

	const energyCurveSmooth = Array.from({ length: 144 }, (_, f) => (f < 24 ? 0.05 : f < 48 ? 0.35 : 0.85));
	const syncFixture: Partial<SyncAnalysisResult> = {
		fps: 24,
		energyCurveHz: 24,
		energyCurveSmooth,
		beatsSec: [0.5, 1.5, 2.5],
	};

	// Determinism: identical frame -> identical evaluated state & SVG
	const rngA = mulberry32(42);
	const rngB = mulberry32(42);
	expect([rngA(), rngA()]).toEqual([rngB(), rngB()]);

	const s1 = evaluateCompose25dFrame(goodSpec, 15, syncFixture);
	const s2 = evaluateCompose25dFrame(goodSpec, 15, syncFixture);
	expect(s1).toEqual(s2);

	// Z-depth parallax & depth blur: bg(z=2.5) moves less than fg(z=0.7) and gets blur
	const bgState = s1.planes.find(p => p.id === "bg")!;
	const fgState = s1.planes.find(p => p.id === "fg")!;
	expect(Math.abs(fgState.tx)).toBeGreaterThan(Math.abs(bgState.tx));
	expect(bgState.blurPx).toBeGreaterThan(0);
	expect(fgState.blurPx).toBe(0);

	// Beat punch active right after beat at 0.5s (frame 13 => t=0.5417s)
	const beatFrame = evaluateCompose25dFrame(goodSpec, 13, syncFixture);
	expect(beatFrame.beatPunch).toBeGreaterThan(0);

	// Audio-energy mouth switching
	const silentFrame = evaluateCompose25dFrame(goodSpec, 6, syncFixture);
	const lowTalkFrame = evaluateCompose25dFrame(goodSpec, 30, syncFixture);
	const highTalkFrame = evaluateCompose25dFrame(goodSpec, 60, syncFixture);
	expect(silentFrame.characters[0]!.variantKey).toBe("neutral");
	expect(lowTalkFrame.characters[0]!.variantKey).toBe("talkLow");
	expect(highTalkFrame.characters[0]!.variantKey).toBe("talkHigh");

	// Natural blink occurs at least once across 6 seconds
	let sawBlink = false;
	for (let f = 0; f < 144; f++) {
		if (evaluateCompose25dFrame(goodSpec, f, syncFixture).characters[0]!.isBlinking) {
			sawBlink = true;
			break;
		}
	}
	expect(sawBlink).toBe(true);

	// Subtitle active at t=1.0s (frame 24) and inactive at t=4.0s (frame 96)
	expect(evaluateCompose25dFrame(goodSpec, 24, syncFixture).subtitle?.text).toContain("다중 평면");
	expect(evaluateCompose25dFrame(goodSpec, 96, syncFixture).subtitle).toBeNull();

	// SVG contains contact shadow, rim light, and subtitle text
	const svg = buildCompose25dFrameSvg({
		spec: goodSpec,
		state: evaluateCompose25dFrame(goodSpec, 24, syncFixture),
		assets: new Map(),
		fontFamily: "sans-serif",
	});
	expect(svg).toContain("c25d-scrim");
	expect(svg).toContain("다중");
});

test("CLI compose init(--from-layers) · lint · render(--pilot & mp4) · export-remotion E2E를 검증해요", async () => {
	const dir = makeTempDir();
	const assets = await createTestAssets(dir);
	const deps = { dataDir: dir, repoRoot: REPO_ROOT };

	// 1) compose init --from-layers
	const layersPath = join(dir, "layers.json");
	writeFileSync(
		layersPath,
		JSON.stringify({
			backgroundPath: assets.bg,
			layers: [
				{ id: "mid-1", role: "object", path: assets.mid },
				{ id: "fg-1", role: "object", path: assets.fg },
			],
		}),
		"utf8",
	);
	const initSpecPath = join(dir, "init-from-layers.json");
	const initCli = await dispatchVideoCli(
		["compose", "init", initSpecPath, "--platform", "youtube", "--from-layers", layersPath, "--duration", "2", "--fps", "15", "--json"],
		deps,
	);
	expect(initCli.code).toBe(0);
	expect(existsSync(initSpecPath)).toBe(true);

	// 2) Write a runnable compact 2.5D spec and lint + pilot + full render + export-remotion
	const specPath = join(dir, "scene25d.json");
	const spec: Compose25dSpec = {
		...createCompose25dTemplate({ platform: "youtube", durationSec: 1.5, fps: 12 }),
		width: 480,
		height: 270,
		planes: [
			{ id: "bg", role: "bg", path: assets.bg, z: 2.3, scale: 1.15 },
			{ id: "mid", role: "mid", path: assets.mid, z: 1.25, scale: 1.06 },
			{ id: "fg", role: "fg", path: assets.fg, z: 0.72, scale: 1.04 },
		],
		characters: [
			{
				id: "hero",
				z: 1.0,
				x: 0.5,
				y: 0.62,
				heightRatio: 0.64,
				variants: {
					neutral: assets.charNeutral,
					blink: assets.charBlink,
					talkLow: assets.charTalkLow,
					talkHigh: assets.charTalkHigh,
				},
			},
		],
	};
	writeFileSync(specPath, JSON.stringify(spec, null, 2), "utf8");

	const lintCli = await dispatchVideoCli(["compose", "lint", specPath, "--json"], deps);
	expect(lintCli.code).toBe(0);
	expect(lintCli.json.ok).toBe(true);

	// Pilot 3-frame render
	const pilotDir = join(dir, "pilot");
	const pilotCli = await dispatchVideoCli(["compose", "render", specPath, "--out", pilotDir, "--pilot", "--json"], deps);
	expect(pilotCli.code).toBe(0);
	const pilotFrames = pilotCli.json.pilotFrames as string[];
	expect(pilotFrames.length).toBe(3);
	for (const f of pilotFrames) {
		expect(existsSync(f)).toBe(true);
		const head = readFileSync(f).subarray(0, 4);
		expect(Array.from(head)).toEqual([0x89, 0x50, 0x4e, 0x47]);
	}

	// Full MP4 render (direct streaming RGBA -> ffmpeg, zero temp frames)
	const mp4Path = join(dir, "out.mp4");
	const renderRes = await renderCompose25d(spec, { outPath: mp4Path, baseDir: dir });
	expect(renderRes.ok).toBe(true);
	expect(renderRes.frameCount).toBe(18);
	expect(existsSync(mp4Path)).toBe(true);

	// Export Remotion scaffold
	const remotionDir = join(dir, "remotion-out");
	const expRes = exportCompose25dRemotion(spec, remotionDir);
	expect(expRes.ok).toBe(true);
	expect(existsSync(join(remotionDir, "Composition25D.tsx"))).toBe(true);
	expect(existsSync(join(remotionDir, "DepthParallaxPlane.tsx"))).toBe(true);
	expect(existsSync(join(remotionDir, "depth-shader.ts"))).toBe(true);
	expect(existsSync(join(remotionDir, "preview-webgl2.html"))).toBe(true);
	expect(existsSync(join(remotionDir, "scene25d.json"))).toBe(true);
});
