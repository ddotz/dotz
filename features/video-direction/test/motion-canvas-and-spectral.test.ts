import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { dispatchVideoCli } from "../lib/cli.ts";
import {
	initMotionCanvasProject,
	MOTION_CANVAS_PLATFORMS,
	MOTION_CANVAS_PRESETS,
} from "../lib/motion-canvas-scaffold.ts";
import {
	computeQualityScorecard,
	evaluateCommercialGate,
	runVideoQc,
	type QcRunner,
} from "../lib/qc.ts";
import { analyzeSpectralFromPcm } from "../lib/sync-spectral.ts";
import { runAudioSync } from "../lib/sync.ts";

const FEATURE = join(import.meta.dir, "..");
const REPO_ROOT = join(FEATURE, "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-mc-spectral-"));
	createdTmp.push(dir);
	return dir;
}

function synthSine(freqHz: number, durationSec: number, sampleRate = 16_000, amp = 0.8): Float32Array {
	const n = Math.round(durationSec * sampleRate);
	const out = new Float32Array(n);
	for (let i = 0; i < n; i++) {
		out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
	}
	return out;
}

function runFfmpeg(args: string[]): void {
	const res = Bun.spawnSync(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	if (res.exitCode !== 0) {
		throw new Error(`ffmpeg failed: ${Buffer.from(res.stderr).toString("utf8")}`);
	}
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

test("sync-spectral 순수 FFT가 30fps 프레임 수·주파수 대역(bass/mid/high)·12반음 크로마·beatPhase를 정확히 분리해요", () => {
	const bassPcm = synthSine(100, 1.0);
	const bassFrames = analyzeSpectralFromPcm(bassPcm, { fps: 30, sampleRate: 16_000, beatsSec: [0, 0.5] });
	expect(bassFrames.length).toBe(30);
	const midBass = bassFrames[15]!;
	expect(midBass.frame).toBe(15);
	expect(midBass.t).toBe(0.5);
	expect(midBass.bass).toBeGreaterThan(0.8);
	expect(midBass.mid).toBeLessThan(0.1);
	expect(midBass.high).toBeLessThan(0.05);
	expect(midBass.chroma12.length).toBe(12);
	expect(midBass.beatPhase).toBeCloseTo(0, 2);
	expect(bassFrames[7]!.beatPhase).toBeGreaterThan(0.35);
	expect(bassFrames[7]!.beatPhase).toBeLessThan(0.55);

	const midPcm = synthSine(1000, 1.0);
	const midFrames = analyzeSpectralFromPcm(midPcm, { fps: 30, sampleRate: 16_000 });
	expect(midFrames[15]!.mid).toBeGreaterThan(0.8);
	expect(midFrames[15]!.bass).toBeLessThan(0.05);
	expect(midFrames[15]!.high).toBeLessThan(0.05);

	const highPcm = synthSine(4000, 1.0);
	const highFrames = analyzeSpectralFromPcm(highPcm, { fps: 30, sampleRate: 16_000 });
	expect(highFrames[15]!.high).toBeGreaterThan(0.8);
	expect(highFrames[15]!.bass).toBeLessThan(0.05);
	expect(highFrames[15]!.mid).toBeLessThan(0.05);

	const pitchCases: Array<{ hz: number; expectedPc: number }> = [
		{ hz: 261.6256, expectedPc: 0 },
		{ hz: 329.6276, expectedPc: 4 },
		{ hz: 391.9954, expectedPc: 7 },
		{ hz: 440.0, expectedPc: 9 },
	];
	for (const tc of pitchCases) {
		const frames = analyzeSpectralFromPcm(synthSine(tc.hz, 0.5), { fps: 30, sampleRate: 16_000 });
		const sample = frames[7]!;
		expect(sample.dominantPitchClass).toBe(tc.expectedPc);
		expect(sample.chroma12[tc.expectedPc]).toBeGreaterThan(0.9);
	}

	const impulsePcm = new Float32Array(16_000);
	for (let i = 8_000; i < 12_000; i++) {
		impulsePcm[i] = 0.9 * Math.sin((2 * Math.PI * 520 * i) / 16_000);
	}
	const onsetFrames = analyzeSpectralFromPcm(impulsePcm, { fps: 30, sampleRate: 16_000 });
	const silentOnset = onsetFrames[5]!.onset;
	const hitPeak = Math.max(onsetFrames[14]!.onset, onsetFrames[15]!.onset, onsetFrames[16]!.onset);
	expect(silentOnset).toBeLessThan(0.05);
	expect(hitPeak).toBeGreaterThan(0.7);
});

test("video.ts sync --spectral이 단일 FFmpeg 패스로 30fps 프레임 배열을 추출하고 기본 sync 하위 호환을 유지해요", async () => {
	const dir = makeTempDir();
	const wavPath = join(dir, "tone-a4.wav");
	runFfmpeg([
		"-f",
		"lavfi",
		"-i",
		"sine=frequency=440:sample_rate=48000:duration=2.0",
		wavPath,
	]);

	const baseSync = await runAudioSync(wavPath, { fps: 30 });
	expect(baseSync.spectralFrames).toBeUndefined();
	expect(baseSync.spectralFrameCount).toBeUndefined();

	const directSpectral = await runAudioSync(wavPath, { fps: 30, spectral: true });
	expect(directSpectral.spectralFrames?.length).toBe(60);
	expect(directSpectral.spectralFrameCount).toBe(60);
	const mid = directSpectral.spectralFrames![30]!;
	expect(mid.dominantPitchClass).toBe(9);
	expect(mid.mid).toBeGreaterThan(0.7);
	expect(mid.rms).toBeGreaterThan(0.5);
	expect(mid.rms).toBeLessThanOrEqual(1);

	const outPath = join(dir, "sync-spectral.json");
	const cliRes = await dispatchVideoCli(
		["sync", wavPath, "--fps", "30", "--spectral", "--out", outPath, "--json"],
		{ dataDir: dir, repoRoot: REPO_ROOT },
	);
	expect(cliRes.code).toBe(0);
	expect(cliRes.json.spectralFrameCount).toBe(60);
	expect(cliRes.json.spectralFrames).toBeUndefined();
	const written = JSON.parse(readFileSync(outPath, "utf8")) as {
		spectralFrameCount: number;
		spectralFrames: Array<{ frame: number; dominantPitchClass: number; chroma12: number[] }>;
	};
	expect(written.spectralFrameCount).toBe(60);
	expect(written.spectralFrames.length).toBe(60);
	expect(written.spectralFrames[30]!.dominantPitchClass).toBe(9);
	expect(written.spectralFrames[30]!.chroma12.length).toBe(12);
});

test("video.ts mc init / motion-canvas init이 상용 하이브리드 블루프린트·세이프존·Aside 렌더러를 생성해요", async () => {
	const dir = makeTempDir();
	expect(MOTION_CANVAS_PRESETS).toEqual(["comic-music", "editorial-promo"]);
	expect(MOTION_CANVAS_PLATFORMS).toEqual(["youtube", "reels", "shorts"]);

	const ytDir = join(dir, "yt-comic");
	const cliYt = await dispatchVideoCli(
		["mc", "init", ytDir, "--preset", "comic-music", "--platform", "youtube", "--title", "샘플 멜로디", "--json"],
		{ dataDir: dir, repoRoot: REPO_ROOT },
	);
	expect(cliYt.code).toBe(0);
	expect(cliYt.json.ok).toBe(true);

	const expectedFiles = [
		"project.config.json",
		"theme.ts",
		"safe-zones.ts",
		"hybrid-stage.ts",
		"render-aside.ts",
		"scene.html",
	];
	for (const file of expectedFiles) {
		expect(existsSync(join(ytDir, file))).toBe(true);
	}

	const cfg = JSON.parse(readFileSync(join(ytDir, "project.config.json"), "utf8")) as {
		preset: string;
		format: string;
		platform: string;
		width: number;
		height: number;
		fps: number;
		title: string;
		audio: { preserveMaster: boolean };
		safeZone: { top: number; bottom: number; left: number; right: number };
		assets: { backgroundImage: string; characterPoses: Record<string, string> };
	};
	expect(cfg.preset).toBe("comic-music");
	expect(cfg.format).toBe("youtube-16x9");
	expect(cfg.width).toBe(1920);
	expect(cfg.height).toBe(1080);
	expect(cfg.fps).toBe(30);
	expect(cfg.title).toBe("샘플 멜로디");
	expect(cfg.audio.preserveMaster).toBe(true);
	expect(cfg.safeZone.bottom).toBe(0.12);
	expect(cfg.assets.characterPoses.idle).toBeTruthy();

	const themeMod = (await import(pathToFileURL(join(ytDir, "theme.ts")).href)) as {
		OUTLINE_WIDTH: number;
		easeOutElastic: (t: number) => number;
		easeOutBack: (t: number) => number;
		squashStretch: (impact: number) => { scaleX: number; scaleY: number };
		breathe: (t: number) => number;
	};
	expect(themeMod.OUTLINE_WIDTH).toBeGreaterThanOrEqual(4);
	expect(themeMod.easeOutElastic(0)).toBe(0);
	expect(themeMod.easeOutElastic(1)).toBe(1);
	expect(themeMod.easeOutBack(0.6)).toBeGreaterThan(0.95);
	const sq = themeMod.squashStretch(0.8);
	expect(sq.scaleX).toBeGreaterThan(1);
	expect(sq.scaleY).toBeLessThan(1);
	expect(Math.abs(themeMod.breathe(0) - 1)).toBeLessThan(0.05);

	const safeMod = (await import(pathToFileURL(join(ytDir, "safe-zones.ts")).href)) as {
		SAFE_ZONES: Record<string, { top: number; bottom: number; left: number; right: number }>;
		getSafeZoneRect: (format: string, width: number, height: number) => { x: number; y: number; width: number; height: number };
	};
	expect(safeMod.SAFE_ZONES["reels-9x16"]!.bottom).toBe(0.24);
	expect(safeMod.SAFE_ZONES["shorts-9x16"]!.right).toBe(0.15);
	const rect = safeMod.getSafeZoneRect("reels-9x16", 1080, 1920);
	expect(rect.width).toBeLessThan(1080);
	expect(rect.height).toBeLessThan(1920);

	const renderSrc = readFileSync(join(ytDir, "render-aside.ts"), "utf8");
	expect(renderSrc).toContain("Bun.serve");
	expect(renderSrc).toContain("aside");
	expect(renderSrc).toContain("openTab");
	expect(renderSrc).toContain("closeTab");
	expect(renderSrc).toContain("/frame/");
	expect(renderSrc).toContain("libx264");
	expect(renderSrc).toContain("yuv420p");
	expect(renderSrc.toLowerCase()).not.toContain("playwright");
	expect(renderSrc).not.toContain("Chrome.app");

	const stageSrc = readFileSync(join(ytDir, "hybrid-stage.ts"), "utf8");
	expect(stageSrc).toContain("chroma12");
	expect(stageSrc).toContain("playhead");

	const reelsDir = join(dir, "reels-editorial");
	const cliAlias = await dispatchVideoCli(
		["motion-canvas", "init", reelsDir, "--preset", "editorial-promo", "--platform", "reels", "--title", "신곡 티저", "--json"],
		{ dataDir: dir, repoRoot: REPO_ROOT },
	);
	expect(cliAlias.code).toBe(0);
	const reelsCfg = JSON.parse(readFileSync(join(reelsDir, "project.config.json"), "utf8")) as {
		format: string;
		width: number;
		height: number;
		preset: string;
	};
	expect(reelsCfg.format).toBe("reels-9x16");
	expect(reelsCfg.width).toBe(1080);
	expect(reelsCfg.height).toBe(1920);
	expect(reelsCfg.preset).toBe("editorial-promo");

	expect(() => initMotionCanvasProject(ytDir, { preset: "comic-music", platform: "youtube" })).toThrow();
	const forced = initMotionCanvasProject(ytDir, { preset: "comic-music", platform: "shorts", force: true });
	expect(forced.config.format).toBe("shorts-9x16");
});

test("qc 기술 위생 스코프와 아트 디렉션 육안 검수 보류 표기를 기존 계약과 호환되게 노출해요", async () => {
	const cleanChecks = [
		{ id: "codec_pixel_format", status: "pass" as const, summary: "ok" },
		{ id: "aspect_resolution", status: "pass" as const, summary: "ok" },
		{ id: "duration_fps", status: "pass" as const, summary: "ok" },
	];
	const card = computeQualityScorecard({ checks: cleanChecks });
	expect(card.totalScore).toBe(100);
	expect(card.grade).toBe("S");
	expect(card.scope).toBe("technical-hygiene");
	expect(card.visualReviewStatus).toBe("pending");

	const gate = evaluateCommercialGate(card, cleanChecks);
	expect(gate.ready).toBe(true);
	expect(gate.scope).toBe("technical-hygiene");
	expect(gate.visualReviewStatus).toBe("pending");

	const runner: QcRunner = async (cmd) => {
		if (cmd[0] === "ffprobe") {
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					streams: [
						{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1920, height: 1080, avg_frame_rate: "30/1", duration: "4.0", bit_rate: "4500000" },
						{ codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, duration: "4.0" },
					],
					format: { duration: "4.0", bit_rate: "4700000" },
				}),
				stderr: "",
			};
		}
		return {
			exitCode: 0,
			stdout: "",
			stderr: [
				"crop=480:270:0:0",
				"[metadata@sig] frame:0",
				"lavfi.signalstats.YAVG=118.0",
				"lavfi.signalstats.YLOW=22.0",
				"lavfi.signalstats.YHIGH=232.0",
				"lavfi.signalstats.SATAVG=45.0",
				'{"input_i":"-14.1","input_tp":"-1.8","input_lra":"6.2","input_thresh":"-24.0"}',
			].join("\n"),
		};
	};

	const dir = makeTempDir();
	const report = await runVideoQc(join(dir, "sample.mp4"), {
		platform: "youtube",
		skipStrip: true,
		runner,
	});
	expect(report.ok).toBe(true);
	expect(report.visualReviewStatus).toBe("pending");
	expect(report.scorecard?.scope).toBe("technical-hygiene");
	expect(report.scorecard?.visualReviewStatus).toBe("pending");
	expect(report.scorecard?.totalScore).toBe(100);
	expect(report.scorecard?.grade).toBe("S");
	expect(report.commercialGate?.ready).toBe(true);
	expect(report.commercialGate?.scope).toBe("technical-hygiene");
	expect(report.commercialGate?.visualReviewStatus).toBe("pending");
	expect(report.summaryLines[0]).toContain("기술 위생 점수 100/100");
	expect(report.summaryLines[0]).toContain("아트 디렉션·연출 육안 검수 별도 필요");
});

test("motion-canvas.md (<20KB) 및 SKILL.md (<=6KB)에 하이브리드 2D·Aside 렌더·spectral 계약이 반영돼요", () => {
	const mcDoc = readFileSync(join(FEATURE, "references", "code-stacks", "motion-canvas.md"), "utf8");
	const skillDoc = readFileSync(join(FEATURE, "SKILL.md"), "utf8");
	expect(Buffer.byteLength(mcDoc, "utf8")).toBeLessThan(20 * 1024);
	expect(Buffer.byteLength(skillDoc, "utf8")).toBeLessThanOrEqual(6144);
	for (const token of [
		"mc init",
		"sync --spectral",
		"render-aside.ts",
		"알파 프린지",
		"접지 그림자",
		"오선지",
		"마스터링",
		"세이프존",
		"자가비평",
	]) {
		expect(mcDoc).toContain(token);
	}
	expect(skillDoc).toContain("mc init");
	expect(skillDoc).toContain("--spectral");
});
