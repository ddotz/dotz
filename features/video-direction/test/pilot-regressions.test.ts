import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBible } from "../lib/bible.ts";
import { dispatchVideoCli } from "../lib/cli.ts";
import {
	COMMERCIAL_VISUAL_CHECKLIST,
	NON_CHARACTER_VISUAL_CHECKLIST,
	resolveVisualChecklist,
	runVideoQc,
	selectEffectiveSceneChanges,
	type QcRunner,
} from "../lib/qc.ts";
import { analyzePcmFeatures, computeMaxEventSec } from "../lib/sync.ts";
import {
	checkVideoBeatAlignment,
	parseScdetEvents,
	selectAdaptiveScdetEvents,
} from "../lib/vision-critique.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-video-pilot-reg-"));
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

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

test("Bug 1: critique beat-check 다크 3D 모션 자동 임계치 보정 + 명시 threshold 존중 + 정적/엇박/연속모션 가짜 통과 차단", async () => {
	const dir = makeTempDir();
	const beats = Array.from({ length: 20 }, (_, i) => i * 0.5);
	const syncPath = join(dir, "sync.json");
	writeFileSync(syncPath, JSON.stringify({ ok: true, durationSec: 10, fps: 30, beatsSec: beats, onsetsSec: beats }));

	const darkPulseStderr = beats
		.map((t, idx) => `[scdet @ 0x1] lavfi.scd.score: ${idx === 10 ? 10.8 : 2.9 + (idx % 3) * 0.6}, lavfi.scd.time: ${t.toFixed(3)}`)
		.join("\n");

	let seenCmds: string[][] = [];
	const darkAuto = await checkVideoBeatAlignment(join(dir, "dark.mp4"), syncPath, {
		runner: async (cmd) => {
			seenCmds.push(cmd);
			return { exitCode: 0, stdout: "", stderr: darkPulseStderr, timedOut: false };
		},
	});
	expect(seenCmds.length).toBe(1);
	expect(darkAuto.ok).toBe(true);
	expect(darkAuto.grade).toBe("tight");
	expect(darkAuto.hitRatio).toBe(1);
	expect(darkAuto.thresholdUsed).toBe(2);
	expect(darkAuto.adaptiveThresholdApplied).toBe(true);
	expect(darkAuto.summaryLines.some(l => l.includes("자동 보정"))).toBe(true);

	const explicitHigh = await checkVideoBeatAlignment(join(dir, "dark.mp4"), syncPath, {
		threshold: 8,
		runner: async () => ({ exitCode: 0, stdout: "", stderr: darkPulseStderr, timedOut: false }),
	});
	expect(explicitHigh.ok).toBe(false);
	expect(explicitHigh.grade).toBe("off-beat");
	expect(explicitHigh.matchedBeats).toBe(1);
	expect(explicitHigh.thresholdUsed).toBe(8);
	expect(explicitHigh.adaptiveThresholdApplied).toBe(false);

	const staticVideo = await checkVideoBeatAlignment(join(dir, "static.mp4"), syncPath, {
		runner: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
	});
	expect(staticVideo.ok).toBe(false);
	expect(staticVideo.grade).toBe("off-beat");
	expect(staticVideo.hitRatio).toBe(0);
	expect(staticVideo.adaptiveThresholdApplied).toBe(false);

	const offBeatStderr = beats
		.map(t => `[scdet @ 0x1] lavfi.scd.score: 3.4, lavfi.scd.time: ${(t + 0.25).toFixed(3)}`)
		.join("\n");
	const offBeat = await checkVideoBeatAlignment(join(dir, "offbeat.mp4"), syncPath, {
		runner: async () => ({ exitCode: 0, stdout: "", stderr: offBeatStderr, timedOut: false }),
	});
	expect(offBeat.ok).toBe(false);
	expect(offBeat.grade).toBe("off-beat");
	expect(offBeat.hitRatio).toBe(0);

	const continuousPanStderr = Array.from({ length: 300 }, (_, i) =>
		`[scdet @ 0x1] lavfi.scd.score: 2.5, lavfi.scd.time: ${(i / 30).toFixed(3)}`,
	).join("\n");
	const continuousPan = await checkVideoBeatAlignment(join(dir, "pan.mp4"), syncPath, {
		runner: async () => ({ exitCode: 0, stdout: "", stderr: continuousPanStderr, timedOut: false }),
	});
	expect(continuousPan.ok).toBe(false);
	expect(continuousPan.grade).toBe("off-beat");
	expect(continuousPan.adaptiveThresholdApplied).toBe(false);

	const parsed = parseScdetEvents(darkPulseStderr);
	const sel = selectAdaptiveScdetEvents(parsed, beats, 8);
	expect(sel.adaptiveApplied).toBe(true);
	expect(sel.thresholdUsed).toBe(2);
});

test("Bug 2: sync 끝점 유령 비트/온셋 제거 (durationSec - max(0.05, 0.5/fps) 미만 경계)", () => {
	expect(computeMaxEventSec(15.0, 30)).toBeCloseTo(14.95, 5);
	expect(computeMaxEventSec(15.0, 5)).toBeCloseTo(14.9, 5);
	expect(computeMaxEventSec(113.0, 30)).toBeCloseTo(112.95, 5);

	const hops = 1500;
	const hopRms = new Array<number>(hops).fill(0.02);
	const hopFlux = new Array<number>(hops).fill(0.01);
	for (let h = 0; h < hops; h += 50) {
		hopRms[h] = 0.8;
		if (h + 1 < hops) hopRms[h + 1] = 0.45;
		hopFlux[h] = 0.75;
		if (h + 1 < hops) hopFlux[h + 1] = 0.35;
	}
	hopRms[1497] = 0.95;
	hopFlux[1497] = 0.95;

	const res30 = analyzePcmFeatures(hopRms, hopFlux, {
		inputPath: "/virtual/15s-120bpm.wav",
		fps: 30,
		minGapSec: 0.18,
	});
	const max30 = computeMaxEventSec(res30.full.durationSec, 30);
	expect(res30.full.durationSec).toBe(15);
	expect(res30.full.bpm).toBe(120);
	expect(res30.full.beatsSec.includes(15)).toBe(false);
	expect(res30.full.beatFrames.includes(450)).toBe(false);
	expect(Math.max(...res30.full.beatsSec)).toBeLessThan(max30);
	expect(Math.max(...res30.full.beatFrames)).toBeLessThan(450);
	expect(res30.full.onsetsSec.every(t => t < max30)).toBe(true);
});

test("Bug 3: qc pacing_rhythm 다크 4막 컷 감지(1패스) · 정지 화면 0컷 유지 · 밝은 컷 무회귀", async () => {
	const darkStats = {
		sampleCount: 30,
		meanYavg: 54.45,
		minYavg: 47,
		maxYavg: 58,
		meanContrast: 41.3,
		minContrast: 32,
		meanSatavg: 16.5,
		meanYhigh: 75.8,
		darkFrameRatio: 0,
		brightFrameRatio: 0,
		flatContrastRatio: 0,
		lowSatRatio: 0,
	};
	const darkRawEvents = [
		{ timeSec: 3.5, score: 6.45 },
		{ timeSec: 7.5, score: 11.38 },
		{ timeSec: 7.533, score: 5.22 },
		{ timeSec: 8.0, score: 5.28 },
		{ timeSec: 8.5, score: 5.45 },
		{ timeSec: 9.0, score: 5.43 },
		{ timeSec: 11.5, score: 7.25 },
	];
	const darkSel = selectEffectiveSceneChanges(darkRawEvents, darkStats, 15.0);
	expect(darkSel.darkFallbackApplied).toBe(true);
	expect(darkSel.thresholdUsed).toBe(6);
	expect(darkSel.events.map(e => e.timeSec)).toEqual([3.5, 7.5, 11.5]);

	const staticSel = selectEffectiveSceneChanges([], darkStats, 15.0);
	expect(staticSel.events).toEqual([]);
	expect(staticSel.darkFallbackApplied).toBe(false);

	const brightStats = { ...darkStats, meanYavg: 145, meanYhigh: 235 };
	const brightRaw = [
		{ timeSec: 2.0, score: 8.2 },
		{ timeSec: 5.0, score: 24.5 },
		{ timeSec: 9.5, score: 28.0 },
	];
	const brightSel = selectEffectiveSceneChanges(brightRaw, brightStats, 15.0);
	expect(brightSel.darkFallbackApplied).toBe(false);
	expect(brightSel.thresholdUsed).toBe(12);
	expect(brightSel.events.map(e => e.timeSec)).toEqual([5.0, 9.5]);

	const dir = makeTempDir();
	const darkFourAct = join(dir, "dark-4act.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "color=c=0x161a24:s=640x360:r=24:d=3.5,drawbox=x=40:y=40:w=220:h=120:color=0x44526c:t=fill",
		"-f", "lavfi", "-i", "color=c=0x1c1826:s=640x360:r=24:d=4.0,drawbox=x=320:y=160:w=240:h=140:color=0x5c4a72:t=fill",
		"-f", "lavfi", "-i", "color=c=0x142228:s=640x360:r=24:d=4.0,drawbox=x=120:y=180:w=260:h=120:color=0x3f6b78:t=fill",
		"-f", "lavfi", "-i", "color=c=0x221c18:s=640x360:r=24:d=3.5,drawbox=x=360:y=40:w=220:h=140:color=0x705a46:t=fill",
		"-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=15",
		"-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0,format=yuv420p[v];[4:a]loudnorm=I=-14:TP=-1.5:LRA=11[a]",
		"-map", "[v]", "-map", "[a]",
		"-c:v", "libx264", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
		darkFourAct,
	]);

	let spawns = 0;
	const countingRunner: QcRunner = async (cmd, opts) => {
		spawns++;
		const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout: opts?.timeoutMs ?? 30_000, killSignal: "SIGTERM" });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { exitCode, stdout, stderr };
	};
	const darkReport = await runVideoQc(darkFourAct, { platform: "youtube", skipStrip: true, runner: countingRunner });
	expect(spawns).toBe(2);
	expect(darkReport.pacingRhythm?.cutCount).toBe(3);
	expect(darkReport.checks.find(c => c.id === "pacing_rhythm")?.status).toBe("pass");

	const staticDark = join(dir, "static-dark.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "color=c=0x161a24:s=640x360:r=24:d=12",
		"-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=12",
		"-af", "loudnorm=I=-14:TP=-1.5:LRA=11",
		"-c:v", "libx264", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
		staticDark,
	]);
	const staticReport = await runVideoQc(staticDark, { platform: "youtube", skipStrip: true });
	expect(staticReport.pacingRhythm?.cutCount).toBe(0);
	expect(staticReport.checks.find(c => c.id === "pacing_rhythm")?.status).toBe("warn");
}, 25_000);

test("Bug 4: sync 강한 전환 SFX(impact/sub_drop 10~20x 스파이크) 혼합 시 BPM 안정 유지 + 노이즈/무음 null 유지", () => {
	const hops = 1500;
	for (const mult of [8, 12, 20]) {
		const hopRms = new Array<number>(hops).fill(0.02);
		const hopFlux = new Array<number>(hops).fill(0.01);
		for (let h = 0; h < hops; h += 50) {
			hopRms[h] = 0.16;
			if (h + 1 < hops) hopRms[h + 1] = 0.09;
			hopFlux[h] = 0.14;
			if (h + 1 < hops) hopFlux[h + 1] = 0.06;
		}
		for (const spikeIdx of [323, 737, 1117]) {
			hopRms[spikeIdx] = 0.16 * mult;
			hopRms[spikeIdx + 1] = 0.13 * mult;
			hopFlux[spikeIdx] = 0.14 * mult;
			hopFlux[spikeIdx + 1] = 0.09 * mult;
		}
		const res = analyzePcmFeatures(hopRms, hopFlux, {
			inputPath: `/virtual/bgm-sfx-${mult}x.wav`,
			fps: 30,
			minGapSec: 0.18,
		});
		expect(res.full.bpm).not.toBeNull();
		expect(Math.abs((res.full.bpm ?? 0) - 120)).toBeLessThanOrEqual(2);
		expect(res.full.beatsSec.length).toBeGreaterThanOrEqual(25);
	}

	let seed = 1337;
	const rand = () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return seed / 0xffffffff;
	};
	const noiseRms = Array.from({ length: 1200 }, () => 0.1 + rand() * 0.45);
	const noiseFlux = Array.from({ length: 1200 }, () => 0.08 + rand() * 0.35);
	const noiseRes = analyzePcmFeatures(noiseRms, noiseFlux, {
		inputPath: "/virtual/white-noise.wav",
		fps: 30,
		minGapSec: 0.18,
	});
	expect(noiseRes.full.bpm).toBeNull();
	expect(noiseRes.full.beatsSec).toEqual([]);

	const silentRes = analyzePcmFeatures(new Array<number>(1000).fill(0), new Array<number>(1000).fill(0), {
		inputPath: "/virtual/silence.wav",
		fps: 30,
		minGapSec: 0.18,
	});
	expect(silentRes.full.bpm).toBeNull();
	expect(silentRes.full.beatsSec).toEqual([]);
});

test("Bug 5: qc visualChecklist 캐릭터 vs 비캐릭터 분기(--bible / --character-mode / --format / 기본 하위호환)", async () => {
	expect(resolveVisualChecklist().profile).toBe("character");
	expect(resolveVisualChecklist().items).toEqual(COMMERCIAL_VISUAL_CHECKLIST);
	expect(resolveVisualChecklist({ characterMode: "none" }).profile).toBe("non-character");
	expect(resolveVisualChecklist({ characterMode: "none" }).items).toEqual(NON_CHARACTER_VISUAL_CHECKLIST);
	expect(resolveVisualChecklist({ format: "kinetic-infographic" }).profile).toBe("non-character");
	expect(resolveVisualChecklist({ stack: "code-threejs" }).profile).toBe("non-character");
	expect(resolveVisualChecklist({ characterMode: "mascot-overlay", format: "kinetic-infographic" }).profile).toBe("character");

	const dir = makeTempDir();
	const dataDir = join(dir, "data");
	createBible(dataDir, {
		slug: "tech-promo",
		name: "테크 프로모",
		platform: "youtube",
		format: "kinetic-infographic",
		characterMode: "none",
		stack: "code-threejs",
	});
	createBible(dataDir, {
		slug: "char-mv",
		name: "캐릭터 뮤비",
		platform: "youtube",
		format: "character-story-mv",
		characterMode: "hybrid-ai-code",
		stack: "hybrid-flow-remotion",
	});

	const mockRunner: QcRunner = (cmd) => {
		if (cmd[0] === "ffprobe") {
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					format: { duration: "4.0", bit_rate: "3000000" },
					streams: [
						{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1280, height: 720, avg_frame_rate: "30/1", duration: "4.0", bit_rate: "2800000" },
						{ codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, duration: "4.0" },
					],
				}),
				stderr: "",
			};
		}
		return {
			exitCode: 0,
			stdout: "",
			stderr: `{"input_i":"-14.0","input_tp":"-1.5","input_lra":"6.0"}`,
		};
	};

	const nonCharFromBible = await runVideoQc(join(dir, "v.mp4"), {
		bibleSlug: "tech-promo",
		dataDir,
		skipStrip: true,
		runner: mockRunner,
	});
	expect(nonCharFromBible.commercialGate?.visualChecklistProfile).toBe("non-character");
	expect(nonCharFromBible.commercialGate?.visualChecklist).toEqual(NON_CHARACTER_VISUAL_CHECKLIST);
	expect(nonCharFromBible.commercialGate?.visualChecklist.some(item => item.includes("두상") || item.includes("손가락"))).toBe(false);
	expect(nonCharFromBible.summaryLines.some(l => l.includes("비캐릭터"))).toBe(true);

	const charFromBible = await runVideoQc(join(dir, "v.mp4"), {
		bibleSlug: "char-mv",
		dataDir,
		skipStrip: true,
		runner: mockRunner,
	});
	expect(charFromBible.commercialGate?.visualChecklistProfile).toBe("character");
	expect(charFromBible.commercialGate?.visualChecklist).toEqual(COMMERCIAL_VISUAL_CHECKLIST);

	const cliNonChar = await dispatchVideoCli(
		["qc", join(dir, "v.mp4"), "--platform", "youtube", "--character-mode", "none", "--no-strip", "--json"],
		{ dataDir, repoRoot: REPO_ROOT, qcRunner: mockRunner },
	);
	expect(cliNonChar.code).toBe(0);
	const gate = cliNonChar.json.commercialGate as { visualChecklistProfile: string; visualChecklist: string[] };
	expect(gate.visualChecklistProfile).toBe("non-character");
	expect(gate.visualChecklist).toEqual(NON_CHARACTER_VISUAL_CHECKLIST);

	const cliBadMode = await dispatchVideoCli(
		["qc", join(dir, "v.mp4"), "--platform", "youtube", "--character-mode", "invalid-mode", "--no-strip", "--json"],
		{ dataDir, repoRoot: REPO_ROOT, qcRunner: mockRunner },
	);
	expect(cliBadMode.code).toBe(1);
});
