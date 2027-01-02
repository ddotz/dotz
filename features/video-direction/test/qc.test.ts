import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBible } from "../lib/bible.ts";
import { parseBlackDetect, parseFreezeDetect, parseLoudnormJson, parseProbeJson, parseSilenceDetect, runVideoQc, type QcRunner } from "../lib/qc.ts";

const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-video-direction-"));
	createdTmp.push(dir);
	return dir;
}

function isJpegFile(filePath: string): boolean {
	if (!existsSync(filePath)) return false;
	const head = readFileSync(filePath).subarray(0, 3);
	return head.length === 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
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

test("parseBlackDetect · parseFreezeDetect · parseLoudnormJson · parseProbeJson 순수 파서를 검증해요", () => {
	const sampleStderr = [
		"[info] metadata {not_loudnorm: 1}",
		"[blackdetect @ 0x1] black_start:0 black_end:0.65 black_duration:0.65",
		"[blackdetect @ 0x1] black_start:4.20 black_end:4.55 black_duration:0.35",
		"[freezedetect @ 0x2] lavfi.freezedetect.freeze_start: 1.0",
		"[freezedetect @ 0x2] lavfi.freezedetect.freeze_duration: 2.2",
		"[freezedetect @ 0x2] lavfi.freezedetect.freeze_end: 3.2",
		"[freezedetect @ 0x2] lavfi.freezedetect.freeze_start: 5.0",
		"[Parsed_loudnorm_0 @ 0x3]",
		"{",
		'\t"input_i" : "-14.20",',
		'\t"input_tp" : "-1.85",',
		'\t"input_lra" : "6.40",',
		'\t"input_thresh" : "-24.50"',
		"}",
	].join("\n");

	expect(parseBlackDetect(sampleStderr)).toEqual([
		{ start: 0, end: 0.65, duration: 0.65 },
		{ start: 4.2, end: 4.55, duration: 0.35 },
	]);
	expect(parseFreezeDetect(sampleStderr, 7.0)).toEqual([
		{ start: 1.0, end: 3.2, duration: 2.2 },
		{ start: 5.0, end: 7.0, duration: 2.0 },
	]);
	expect(parseLoudnormJson(sampleStderr)).toEqual({
		inputI: -14.2,
		inputTp: -1.85,
		inputLra: 6.4,
		inputThresh: -24.5,
	});
	expect(parseLoudnormJson('{"input_i":"-inf","input_tp":"-inf","input_lra":"0.0"}')).toEqual({
		inputI: null,
		inputTp: null,
		inputLra: 0,
	});
	expect(parseLoudnormJson("no json here")).toBeNull();

	const probeSample = JSON.stringify({
		format: { duration: "2.0" },
		streams: [
			{
				codec_type: "video",
				codec_name: "mjpeg",
				pix_fmt: "yuvj420p",
				width: 320,
				height: 320,
				disposition: { attached_pic: 1 },
			},
			{
				codec_type: "video",
				codec_name: "h264",
				pix_fmt: "yuv420p",
				width: 1920,
				height: 1080,
				sample_aspect_ratio: "1:1",
				avg_frame_rate: "0/0",
				r_frame_rate: "90000/1",
				nb_frames: "60",
				side_data_list: [{ side_data_type: "Display Matrix", rotation: 90 }],
			},
		],
	});
	const meta = parseProbeJson(probeSample);
	expect(meta?.codec).toBe("h264");
	expect(meta?.width).toBe(1080);
	expect(meta?.height).toBe(1920);
	expect(meta?.rotation).toBe(90);
	expect(meta?.fps).toBe(30);

	const sarMeta = parseProbeJson(
		JSON.stringify({
			format: { duration: "1.0" },
			streams: [
				{
					codec_type: "video",
					codec_name: "h264",
					pix_fmt: "yuv420p",
					width: 1440,
					height: 1080,
					sample_aspect_ratio: "4:3",
					avg_frame_rate: "30/1",
				},
			],
		}),
	);
	expect(sarMeta?.width).toBe(1920);
	expect(sarMeta?.height).toBe(1080);
});

test("ffmpeg/ffprobe 미설치 환경에서는 크래시 없이 명확한 안내를 반환해요", async () => {
	const report = await runVideoQc("/nonexistent/video.mp4", {
		whichFn: () => null,
	});
	expect(report.ok).toBe(false);
	expect(report.status).toBe("fail");
	expect(report.error).toContain("ffprobe");
	expect(report.fixHints).toContain("brew install ffmpeg");
});

test("실제 ffmpeg E2E: 정상 16:9 통과, 없는 --bible 거부, 플랫폼 불일치·미지정 경고 검증", async () => {
	const dir = makeTempDir();
	const dataDir = join(dir, "data");
	createBible(dataDir, {
		slug: "yt-series",
		name: "유튜브 시리즈",
		platform: "youtube",
		format: "kinetic-infographic",
		characterMode: "none",
		stack: "code-python",
	});

	const goodVideo = join(dir, "good-16x9.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=2",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
		"-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", "48000",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-shortest",
		goodVideo,
	]);

	const report = await runVideoQc(goodVideo, { bibleSlug: "yt-series", dataDir });
	expect(report.platform).toBe("youtube");
	expect(report.ok).toBe(true);
	expect(report.status).toBe("pass");
	expect(report.checks.every(c => c.status === "pass")).toBe(true);
	expect(report.artifacts?.contactSheet && isJpegFile(report.artifacts.contactSheet)).toBe(true);
	expect(report.artifacts?.startFrame && isJpegFile(report.artifacts.startFrame)).toBe(true);
	expect(report.artifacts?.midFrame && isJpegFile(report.artifacts.midFrame)).toBe(true);
	expect(report.artifacts?.endFrame && isJpegFile(report.artifacts.endFrame)).toBe(true);

	const missingBible = await runVideoQc(goodVideo, { platform: "youtube", bibleSlug: "nope", dataDir, skipStrip: true });
	expect(missingBible.ok).toBe(false);
	expect(missingBible.error).toContain("바이블을 찾을 수 없어요");

	const mismatch = await runVideoQc(goodVideo, { platform: "shorts", bibleSlug: "yt-series", dataDir, skipStrip: true });
	expect(mismatch.ok).toBe(false);
	expect(mismatch.error).toContain("플랫폼 불일치");

	const unset = await runVideoQc(goodVideo, { skipStrip: true });
	expect(unset.ok).toBe(true);
	expect(unset.status).toBe("warn");
	expect(unset.checks.find(c => c.id === "platform_unset")?.status).toBe("warn");
});

test("실제 ffmpeg E2E: 결함 픽스처(yuv444p · 비율 불일치 · 시작 블랙 · 극저음)와 특수문자 경로 shellQuote fixHint", async () => {
	const dir = makeTempDir();
	const badVideo = join(dir, "my $clip.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "color=c=black:s=640x640:r=30:d=0.7",
		"-f", "lavfi", "-i", "testsrc2=size=640x640:rate=30:duration=1.3",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
		"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]volume=-45dB[a]",
		"-map", "[v]", "-map", "[a]",
		"-c:v", "libx264", "-pix_fmt", "yuv444p", "-c:a", "aac", "-b:a", "128k", "-shortest",
		badVideo,
	]);

	const report = await runVideoQc(badVideo, { platform: "youtube", skipStrip: true });
	expect(report.ok).toBe(false);
	const byId = Object.fromEntries(report.checks.map(c => [c.id, c]));
	expect(byId.codec_pixel_format?.status).toBe("fail");
	expect(byId.aspect_resolution?.status).toBe("fail");
	expect(byId.black_frames?.status).toBe("fail");
	expect(byId.audio_loudness?.status).toBe("fail");

	const loudHint = byId.audio_loudness!.fixHint!;
	expect(loudHint).toContain("-ar 48000");
	expect(loudHint).toContain(`'${badVideo}'`);
	expect(loudHint).toContain(`'${join(dir, "my $clip-loudnorm.mp4")}'`);

	const execFix = Bun.spawnSync(["sh", "-c", loudHint], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
	expect(execFix.exitCode).toBe(0);
	expect(existsSync(join(dir, "my $clip-loudnorm.mp4"))).toBe(true);
});

test("실제 ffmpeg 회귀: 회전 메타데이터(rotation=90) 세로 쇼츠 · <0.4s 초단편 · 무음 --silent-ok · attached_pic · mpeg4 · TP>0 클리핑", async () => {
	const dir = makeTempDir();

	const rotatedBase = join(dir, "rotated-base.mp4");
	const rotated = join(dir, "rotated-shorts.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=1.5",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.5",
		"-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", "48000",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-shortest",
		rotatedBase,
	]);
	runFfmpeg(["-display_rotation:v:0", "90", "-i", rotatedBase, "-c", "copy", rotated]);
	const rotReport = await runVideoQc(rotated, { platform: "shorts", skipStrip: true });
	expect(rotReport.ok).toBe(true);
	expect(rotReport.meta?.width).toBe(720);
	expect(rotReport.meta?.height).toBe(1280);
	expect(rotReport.checks.find(c => c.id === "aspect_resolution")?.status).toBe("pass");

	const ultraShort = join(dir, "short-0.3s.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=30:duration=0.3",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.3",
		"-af", "volume=-10dB", "-ar", "48000",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-shortest",
		ultraShort,
	]);
	const shortReport = await runVideoQc(ultraShort, { platform: "shorts" });
	expect(shortReport.ok).toBe(true);
	expect(shortReport.checks.find(c => c.id === "audio_loudness")?.status).toBe("warn");
	expect(shortReport.artifacts?.contactSheet && isJpegFile(shortReport.artifacts.contactSheet)).toBe(true);
	expect(shortReport.artifacts?.startFrame && isJpegFile(shortReport.artifacts.startFrame)).toBe(true);
	expect(shortReport.artifacts?.midFrame && isJpegFile(shortReport.artifacts.midFrame)).toBe(true);
	expect(shortReport.artifacts?.endFrame && isJpegFile(shortReport.artifacts.endFrame)).toBe(true);

	const silentTrack = join(dir, "silent-track.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=30:duration=1.2",
		"-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", "1.2",
		silentTrack,
	]);
	const silentFail = await runVideoQc(silentTrack, { platform: "shorts", skipStrip: true });
	expect(silentFail.checks.find(c => c.id === "audio_loudness")?.status).toBe("fail");
	expect(silentFail.checks.find(c => c.id === "audio_loudness")?.fixHint).not.toContain("loudnorm=");
	const silentPass = await runVideoQc(silentTrack, { platform: "shorts", silentOk: true, skipStrip: true });
	expect(silentPass.ok).toBe(true);
	expect(silentPass.checks.find(c => c.id === "audio_loudness")?.status).toBe("pass");

	const coverImg = join(dir, "cover.jpg");
	runFfmpeg(["-f", "lavfi", "-i", "color=c=blue:s=320x320:d=0.1", "-frames:v", "1", coverImg]);
	const attachedVid = join(dir, "attached-pic.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=1.2",
		"-i", coverImg,
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.2",
		"-map", "1:v:0", "-map", "0:v:0", "-map", "2:a:0",
		"-c:v:0", "mjpeg", "-disposition:v:0", "attached_pic",
		"-c:v:1", "libx264", "-pix_fmt:v:1", "yuv420p",
		"-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", "48000", "-c:a", "aac", "-shortest",
		attachedVid,
	]);
	const attachedReport = await runVideoQc(attachedVid, { platform: "youtube", skipStrip: true });
	expect(attachedReport.ok).toBe(true);
	expect(attachedReport.meta?.codec).toBe("h264");
	expect(attachedReport.meta?.width).toBe(1280);

	const mpeg4Vid = join(dir, "mpeg4-clip.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=1.2",
		"-c:v", "mpeg4", "-pix_fmt", "yuv420p",
		mpeg4Vid,
	]);
	const mpeg4Report = await runVideoQc(mpeg4Vid, { platform: "youtube", silentOk: true, skipStrip: true });
	expect(mpeg4Report.ok).toBe(false);
	expect(mpeg4Report.checks.find(c => c.id === "codec_pixel_format")?.status).toBe("fail");

	const clippedVid = join(dir, "clipped-audio.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=1.2",
		"-f", "lavfi", "-i", "aevalsrc=if(lt(mod(t\\,0.2)\\,0.03)\\,0.99*sin(2*PI*1000*t)+0.4*sin(2*PI*3000*t)\\,0.15*sin(2*PI*440*t)):s=48000:d=1.2",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest",
		clippedVid,
	]);
	const clippedReport = await runVideoQc(clippedVid, { platform: "youtube", skipStrip: true });
	expect(clippedReport.ok).toBe(false);
	expect(clippedReport.checks.find(c => c.id === "audio_loudness")?.status).toBe("fail");
	expect(clippedReport.checks.find(c => c.id === "audio_loudness")?.summary).toContain("클리핑");
	expect(clippedReport.loudness?.inputTp).toBeGreaterThan(0);
});

test("강화 QC 신규 체크 3종(av_sync_drift · audio_dynamics · motion_pacing)과 0-추가-spawn 계약을 검증해요", async () => {
	const dir = makeTempDir();

	const silenceSample = [
		"[silencedetect @ 0x1] silence_start: 1.25",
		"[silencedetect @ 0x1] silence_end: 4.05 | silence_duration: 2.8",
		"[silencedetect @ 0x1] silence_start: 5.5",
	].join("\n");
	expect(parseSilenceDetect(silenceSample, 7.0)).toEqual([
		{ start: 1.25, end: 4.05, duration: 2.8 },
		{ start: 5.5, end: 7.0, duration: 1.5 },
	]);

	const driftVid = join(dir, "av-drift.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=3.2",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.0",
		"-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", "48000",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
		driftVid,
	]);
	const driftReport = await runVideoQc(driftVid, { platform: "youtube", skipStrip: true });
	expect(driftReport.ok).toBe(false);
	expect(driftReport.checks.find(c => c.id === "av_sync_drift")?.status).toBe("fail");

	const deadAirVid = join(dir, "dead-air.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=6.0",
		"-f", "lavfi", "-i", "aevalsrc=if(between(t\\,1.5\\,4.5)\\,0\\,0.35*sin(2*PI*440*t)):s=48000:d=6.0",
		"-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", "48000",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
		deadAirVid,
	]);
	const deadAirReport = await runVideoQc(deadAirVid, { platform: "youtube", skipStrip: true });
	const dyn = deadAirReport.checks.find(c => c.id === "audio_dynamics");
	expect(dyn?.status).toBe("warn");
	expect(dyn?.fixHint).toContain("video.ts mix");
	expect(deadAirReport.silenceIntervals.length).toBeGreaterThanOrEqual(1);

	const staticVid = join(dir, "static-opening.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "color=c=navy:s=1280x720:r=30:d=1.3",
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=1.7",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3.0",
		"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]loudnorm=I=-14:TP=-1.5:LRA=11[a]",
		"-map", "[v]", "-map", "[a]",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
		staticVid,
	]);
	const pacingReport = await runVideoQc(staticVid, { platform: "youtube", skipStrip: true });
	expect(pacingReport.checks.find(c => c.id === "freeze_frames")?.status).toBe("pass");
	expect(pacingReport.checks.find(c => c.id === "motion_pacing")?.status).toBe("warn");

	let spawnCount = 0;
	const countingRunner: QcRunner = async (cmd, opts) => {
		spawnCount++;
		const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout: opts?.timeoutMs ?? 30_000, killSignal: "SIGTERM" });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { exitCode, stdout, stderr };
	};
	await runVideoQc(staticVid, { platform: "youtube", skipStrip: true, runner: countingRunner });
	expect(spawnCount).toBe(2);
	spawnCount = 0;
	await runVideoQc(staticVid, { platform: "youtube", skipStrip: false, runner: countingRunner });
	expect(spawnCount).toBe(3);

	spawnCount = 0;
	const stripReport = await runVideoQc(staticVid, { platform: "youtube", stripFps: 1, runner: countingRunner });
	expect(spawnCount).toBe(3);
	expect(stripReport.artifacts?.contactSheet && isJpegFile(stripReport.artifacts.contactSheet)).toBe(true);
	expect(stripReport.artifacts?.stripFps).toBe(1);
	expect(stripReport.artifacts?.stripTileCount).toBe(3);
	expect(stripReport.surgicalTargets.some(t => t.checkId === "motion_pacing")).toBe(true);
	expect(stripReport.surgicalTargets.some(t => t.checkId === "black_frames" && t.severity === "fail")).toBe(true);
	expect(stripReport.flywheelNote).toContain("Flywheel");
});

test("qc --strip-fps 36타일 상한 가드, surgicalTargets 국소 지목 및 flywheelNote 포함·생략 계약을 검증해요", async () => {
	const dir = makeTempDir();
	const goodVideo = join(dir, "clean.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=2.0",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.0",
		"-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", "48000",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-shortest",
		goodVideo,
	]);

	const passReport = await runVideoQc(goodVideo, { platform: "youtube", stripFps: 1 });
	expect(passReport.ok).toBe(true);
	expect(passReport.surgicalTargets).toEqual([]);
	expect(passReport.flywheelNote).toBeUndefined();

	const failVideo = join(dir, "fail-black-clip.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "color=c=black:s=1280x720:r=30:d=0.6",
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=1.6",
		"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.2",
		"-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]volume=-40dB[a]",
		"-map", "[v]", "-map", "[a]",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
		failVideo,
	]);

	const failReport = await runVideoQc(failVideo, { platform: "youtube", skipStrip: true });
	expect(failReport.ok).toBe(false);
	expect(failReport.surgicalTargets.some(t => t.checkId === "black_frames" && t.severity === "fail" && t.startSec <= 0.1)).toBe(true);
	expect(failReport.surgicalTargets.some(t => t.checkId === "audio_loudness" && t.severity === "fail")).toBe(true);
	expect(failReport.flywheelNote).toContain("Flywheel");

	let capturedFilterComplex = "";
	const longMockRunner: QcRunner = (cmd) => {
		if (cmd[0] === "ffprobe") {
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					format: { duration: "120.0" },
					streams: [
						{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1920, height: 1080, avg_frame_rate: "30/1", duration: "120.0" },
					],
				}),
				stderr: "",
			};
		}
		const fcIdx = cmd.indexOf("-filter_complex");
		if (fcIdx >= 0) capturedFilterComplex = cmd[fcIdx + 1] ?? "";
		return { exitCode: 0, stdout: "", stderr: "" };
	};
	const longReport = await runVideoQc(join(dir, "virtual-120s.mp4"), {
		platform: "youtube",
		silentOk: true,
		stripFps: 1,
		outDir: join(dir, "long-qc"),
		runner: longMockRunner,
	});
	expect(longReport.artifacts?.stripTileCount).toBe(36);
	expect(capturedFilterComplex).toContain("tile=6x6");
	expect(capturedFilterComplex).toContain("fps=0.3");

	const invalidStrip = await runVideoQc(goodVideo, { stripFps: 0 });
	expect(invalidStrip.ok).toBe(false);
	expect(invalidStrip.error).toContain("--strip-fps");
});
