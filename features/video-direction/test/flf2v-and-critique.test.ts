import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchVideoCli } from "../lib/cli.ts";
import {
	auditSingleCameraMove,
	buildFlf2vBridgePlan,
	buildThreeAxisAssembly,
	computeRgbMad,
	isThreeAxisKind,
	loadFlf2vBridgePlan,
	runFlf2vPlan,
	THREE_AXIS_KINDS,
	verifyFlf2vContinuity,
} from "../lib/flf2v.ts";
import {
	buildContactSheet,
	checkVideoBeatAlignment,
	evaluateBeatHitAlignment,
	parseScdetTimes,
} from "../lib/vision-critique.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-video-3axis-b-"));
	createdTmp.push(dir);
	return dir;
}

function runFfmpeg(args: string[]): void {
	const res = Bun.spawnSync(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", ...args], {
		stdout: "pipe",
		stderr: "pipe",
		timeout: 45_000,
	});
	if (res.exitCode !== 0) {
		throw new Error(`ffmpeg failed: ${Buffer.from(res.stderr).toString("utf8")}`);
	}
}

function probeDimensions(filePath: string): { width: number; height: number } {
	const res = Bun.spawnSync(
		[
			"ffprobe",
			"-v",
			"error",
			"-select_streams",
			"v:0",
			"-show_entries",
			"stream=width,height",
			"-of",
			"json",
			filePath,
		],
		{ stdout: "pipe", stderr: "pipe", timeout: 15_000 },
	);
	if (res.exitCode !== 0) throw new Error(`ffprobe failed: ${Buffer.from(res.stderr).toString("utf8")}`);
	const parsed = JSON.parse(Buffer.from(res.stdout).toString("utf8")) as {
		streams: Array<{ width: number; height: number }>;
	};
	return parsed.streams[0]!;
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

test("flf2v: 단일 카메라 무브 가드(auditSingleCameraMove)와 키프레임 체인 잠금·Flow 명령 생성을 검증해요", () => {
	const clean = auditSingleCameraMove("Slow dolly in on the protagonist smiling gently", "s1");
	expect(clean.ok).toBe(true);
	expect(clean.detectedMoves).toEqual(["dolly"]);
	expect(clean.warning).toBeUndefined();

	const multi = auditSingleCameraMove("Pan left while doing an orbit shot and rapid zoom in on her face", "s2");
	expect(multi.ok).toBe(false);
	expect(multi.detectedMoves).toContain("pan");
	expect(multi.detectedMoves).toContain("orbit");
	expect(multi.detectedMoves).toContain("zoom");
	expect(multi.warning).toContain("얼굴·손 붕괴");

	const opposing = auditSingleCameraMove("Dolly in then dolly out across the room", "s3");
	expect(opposing.ok).toBe(false);
	expect(opposing.conflicts.some(c => c.includes("dolly in"))).toBe(true);

	const dir = makeTempDir();
	const kf1 = join(dir, "kf1.png");
	const kf2 = join(dir, "kf2.png");
	const kf3 = join(dir, "kf3.png");
	const manifestOut = join(dir, "flf2v-plan.json");

	const plan = buildFlf2vBridgePlan(
		{
			keyframes: [kf1, kf2, kf3],
			prompts: ["Slow push-in toward the window", "Pan left and orbit while zoom in"],
			aspect: "9:16",
			videoStyle: "anime_feature",
			outDir: dir,
			outPath: manifestOut,
		},
		{ repoRoot: REPO_ROOT },
	);

	expect(plan.chainLocked).toBe(true);
	expect(plan.bridges.length).toBe(2);
	expect(plan.bridges[0]!.endFrame).toBe(plan.bridges[1]!.startFrame);
	expect(plan.bridges[0]!.command).toContain("--start-frame");
	expect(plan.bridges[0]!.command).toContain("--end-frame");
	expect(plan.bridges[0]!.command).toContain("--kind");
	expect(plan.bridges[0]!.command).toContain("video");
	expect(plan.bridges[0]!.command).toContain("--video-style");
	expect(plan.cameraWarnings.length).toBe(1);
	expect(existsSync(manifestOut)).toBe(true);

	const reloaded = loadFlf2vBridgePlan(manifestOut);
	expect(reloaded.bridges.length).toBe(2);
});

test("flf2v: runFlf2vPlan 재개 스킵, 3축 통합 매니페스트, 실제 ffmpeg 프레임 연속성(MAD) 검증을 확인해요", async () => {
	const dir = makeTempDir();
	const kfRed = join(dir, "kf-red.png");
	const kfBlue = join(dir, "kf-blue.png");
	const kfGreen = join(dir, "kf-green.png");

	runFfmpeg(["-f", "lavfi", "-i", "color=c=0xCC2222:s=160x90:d=0.1", "-frames:v", "1", kfRed]);
	runFfmpeg(["-f", "lavfi", "-i", "color=c=0x2244CC:s=160x90:d=0.1", "-frames:v", "1", kfBlue]);
	runFfmpeg(["-f", "lavfi", "-i", "color=c=0x22AA44:s=160x90:d=0.1", "-frames:v", "1", kfGreen]);

	const goodClip = join(dir, "bridge-01.mp4");
	runFfmpeg([
		"-f",
		"lavfi",
		"-i",
		"color=c=0xCC2222:s=160x90:d=0.4:r=24",
		"-f",
		"lavfi",
		"-i",
		"color=c=0x2244CC:s=160x90:d=0.4:r=24",
		"-filter_complex",
		"[0:v][1:v]concat=n=2:v=1:a=0,format=yuv420p[v]",
		"-map",
		"[v]",
		"-c:v",
		"libx264",
		"-crf",
		"16",
		goodClip,
	]);

	const driftedClip = join(dir, "bridge-02.mp4");
	runFfmpeg([
		"-f",
		"lavfi",
		"-i",
		"color=c=0xEEEEEE:s=160x90:d=0.5:r=24",
		"-pix_fmt",
		"yuv420p",
		"-c:v",
		"libx264",
		driftedClip,
	]);

	const planPath = join(dir, "chain.json");
	const plan = buildFlf2vBridgePlan(
		{
			keyframes: [kfRed, kfBlue, kfGreen],
			outDir: dir,
			outPath: planPath,
		},
		{ repoRoot: REPO_ROOT },
	);

	let called = 0;
	const resumed = await runFlf2vPlan(plan, {
		dataDir: dir,
		manifestPath: planPath,
		runner: async () => {
			called++;
			return { ok: true, deliveredPath: goodClip };
		},
	});
	expect(resumed.ok).toBe(true);
	expect(resumed.skippedCount).toBe(2);
	expect(called).toBe(0);

	const verifyReport = await verifyFlf2vContinuity(resumed.plan, { maxMad: 0.12 });
	expect(verifyReport.chainLocked).toBe(true);
	expect(verifyReport.checkedCount).toBe(2);
	expect(verifyReport.items[0]!.passed).toBe(true);
	expect(verifyReport.items[0]!.startMad).toBeLessThan(0.08);
	expect(verifyReport.items[0]!.endMad).toBeLessThan(0.08);
	expect(verifyReport.items[1]!.passed).toBe(false);
	expect(verifyReport.items[1]!.driftReasons.length).toBeGreaterThan(0);
	expect(verifyReport.ok).toBe(false);

	const zeroDiff = computeRgbMad(new Uint8Array([10, 20, 30]), new Uint8Array([10, 20, 30]));
	expect(zeroDiff).toEqual({ mad: 0, similarity: 1 });
	const fullDiff = computeRgbMad(new Uint8Array([0, 0, 0]), new Uint8Array([255, 255, 255]));
	expect(fullDiff).toEqual({ mad: 1, similarity: 0 });

	expect(THREE_AXIS_KINDS).toEqual(["25d-depth", "portrait-mlx", "flf2v", "code-overlay"]);
	expect(isThreeAxisKind("portrait-mlx")).toBe(true);
	const assembly = buildThreeAxisAssembly(
		[
			{ id: "a1", axis: "25d-depth", clipPath: goodClip, durationSec: 2.5 },
			{ id: "a2", axis: "portrait-mlx", clipPath: goodClip, durationSec: 3.0, transitionIn: "cut" },
			{ id: "a3", axis: "flf2v", clipPath: driftedClip, durationSec: 2.0, transitionIn: "fade" },
			{ id: "a4", axis: "code-overlay", clipPath: goodClip, durationSec: 1.5, transitionIn: "cut" },
		],
		{ outVideoPath: join(dir, "master.mp4"), repoRoot: REPO_ROOT, outPath: join(dir, "assembly.json") },
	);
	expect(assembly.concatClips.length).toBe(4);
	expect(assembly.transitions).toEqual(["cut", "fade", "cut"]);
	expect(assembly.axisCounts).toEqual({ "25d-depth": 1, "portrait-mlx": 1, flf2v: 1, "code-overlay": 1 });
	expect(assembly.concatCommand).toContain("fx");
	expect(assembly.concatCommand).toContain("concat");
});

test("vision-critique: 실제 ffmpeg 4장 컨택트 시트 생성과 비트-시각 정렬(evaluateBeatHitAlignment + CLI)을 검증해요", async () => {
	const dir = makeTempDir();
	const imgs = ["0xEE3333", "0x33BB55", "0x3366EE", "0xEEBB22"].map((col, idx) => {
		const out = join(dir, `angle-${idx * 90}.png`);
		runFfmpeg(["-f", "lavfi", "-i", `color=c=${col}:s=160x90:d=0.1`, "-frames:v", "1", out]);
		return out;
	});

	await expect(buildContactSheet({ inputs: [imgs[0]!], outPath: join(dir, "bad.png") })).rejects.toThrow(/2~9장/);

	const sheetOut = join(dir, "turntable-sheet.png");
	const sheet = await buildContactSheet({
		inputs: imgs,
		outPath: sheetOut,
		cellWidth: 160,
		cellHeight: 90,
		padding: 4,
		margin: 4,
	});
	expect(sheet.ok).toBe(true);
	expect(sheet.cols).toBe(2);
	expect(sheet.rows).toBe(2);
	expect(existsSync(sheetOut)).toBe(true);
	const magic = readFileSync(sheetOut).subarray(0, 8);
	expect(Array.from(magic)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const dims = probeDimensions(sheetOut);
	expect(dims.width).toBe(160 * 2 + 4 + 8);
	expect(dims.height).toBe(90 * 2 + 4 + 8);

	const tight = evaluateBeatHitAlignment(
		{ beatsSec: [0.5, 1.0, 1.5, 2.0], visualEventsSec: [0.52, 0.98, 1.54, 1.99] },
		{ toleranceMs: 120 },
	);
	expect(tight.ok).toBe(true);
	expect(tight.grade).toBe("tight");
	expect(tight.hitRatio).toBe(1);
	expect(tight.matchedBeats).toBe(4);
	expect(tight.missedBeats.length).toBe(0);
	expect(tight.meanOffsetMs).toBe(22.5);

	const offBeat = evaluateBeatHitAlignment(
		{ beatsSec: [0.5, 1.0, 1.5, 2.0], visualEventsSec: [0.51, 1.35, 1.85] },
		{ toleranceMs: 120 },
	);
	expect(offBeat.ok).toBe(false);
	expect(offBeat.grade).toBe("off-beat");
	expect(offBeat.matchedBeats).toBe(1);
	expect(offBeat.hitRatio).toBe(0.25);
	expect(offBeat.missedBeats.length).toBe(3);

	const parsedScd = parseScdetTimes(
		"[scdet @ 0x1] lavfi.scd.score: 42.1, lavfi.scd.time: 0.500\n[scdet @ 0x1] lavfi.scd.score: 38.4, lavfi.scd.time: 1.010\n",
	);
	expect(parsedScd).toEqual([0.5, 1.01]);

	const syncPath = join(dir, "sync.json");
	writeFileSync(
		syncPath,
		JSON.stringify({
			ok: true,
			durationSec: 2.0,
			fps: 30,
			beatsSec: [0.5, 1.0],
			onsetsSec: [0.5, 1.0],
		}),
	);
	const beatFromRunner = await checkVideoBeatAlignment(join(dir, "clip.mp4"), syncPath, {
		toleranceMs: 120,
		runner: async () => ({
			exitCode: 0,
			stdout: "",
			stderr: "lavfi.scd.time: 0.51\nlavfi.scd.time: 1.03\n",
			timedOut: false,
		}),
	});
	expect(beatFromRunner.ok).toBe(true);
	expect(beatFromRunner.hitRatio).toBe(1);

	const cliSheet = await dispatchVideoCli(
		["critique", "contact-sheet", "--inputs", imgs.join(","), "--out", join(dir, "cli-sheet.png"), "--json"],
		{ dataDir: dir, repoRoot: REPO_ROOT },
	);
	expect(cliSheet.code).toBe(0);
	expect(cliSheet.json.ok).toBe(true);
	expect(existsSync(join(dir, "cli-sheet.png"))).toBe(true);

	const cliBeat = await dispatchVideoCli(
		["critique", "beat-check", "--sync", syncPath, "--video", join(dir, "clip.mp4"), "--tolerance-ms", "120", "--json"],
		{
			dataDir: dir,
			repoRoot: REPO_ROOT,
			beatCheckRunner: async () => ({
				exitCode: 0,
				stdout: "",
				stderr: "lavfi.scd.time: 0.50\nlavfi.scd.time: 1.02\n",
				timedOut: false,
			}),
		},
	);
	expect(cliBeat.code).toBe(0);
	expect(cliBeat.json.ok).toBe(true);
	expect(cliBeat.json.hitRatio).toBe(1);

	const shotPlanPath = join(dir, "shot-plan.json");
	writeFileSync(
		shotPlanPath,
		JSON.stringify({
			mode: "storyboard-first",
			platform: "shorts",
			shots: [
				{ id: "s1", beat: "Intro", layerMode: "ai-plate", keyframe: imgs[0], visualPrompt: "Slow dolly in" },
				{ id: "s2", beat: "Mid", layerMode: "ai-plate", keyframe: imgs[1], visualPrompt: "Gentle tilt up" },
				{ id: "s3", beat: "End", layerMode: "ai-plate", keyframe: imgs[2], visualPrompt: "Static shot" },
			],
		}),
	);
	const flfPlanFile = join(dir, "cli-flf2v.json");
	const cliPlan = await dispatchVideoCli(
		["flf2v", "plan", "--plan", shotPlanPath, "--out", flfPlanFile, "--json"],
		{ dataDir: dir, repoRoot: REPO_ROOT },
	);
	expect(cliPlan.code).toBe(0);
	expect((cliPlan.json.plan as { chainLocked: boolean; bridges: unknown[] }).chainLocked).toBe(true);
	expect((cliPlan.json.plan as { bridges: unknown[] }).bridges.length).toBe(2);

	const cliRenderDry = await dispatchVideoCli(
		["flf2v", "render", flfPlanFile, "--dry-run", "--json"],
		{ dataDir: dir, repoRoot: REPO_ROOT },
	);
	expect(cliRenderDry.code).toBe(0);
	expect(cliRenderDry.json.dryRun).toBe(true);

	const cliVerify = await dispatchVideoCli(
		["flf2v", "verify", flfPlanFile, "--json"],
		{
			dataDir: dir,
			repoRoot: REPO_ROOT,
			flf2vFrameLoader: async (_path, _kind, size) => new Uint8Array(size * size * 3).fill(128),
		},
	);
	expect(cliVerify.code).toBe(0);
	expect(cliVerify.json.ok).toBe(true);

	const segJson = join(dir, "segments.json");
	writeFileSync(
		segJson,
		JSON.stringify([
			{ id: "p1", axis: "25d-depth", clipPath: join(dir, "c1.mp4"), durationSec: 2.0 },
			{ id: "p2", axis: "portrait-mlx", clipPath: join(dir, "c2.mp4"), durationSec: 2.5, transitionIn: "cut" },
		]),
	);
	const cliAssemble = await dispatchVideoCli(
		["flf2v", "assemble", segJson, "--out", join(dir, "joined.mp4"), "--json"],
		{ dataDir: dir, repoRoot: REPO_ROOT },
	);
	expect(cliAssemble.code).toBe(0);
	expect((cliAssemble.json.concatClips as string[]).length).toBe(2);
});
