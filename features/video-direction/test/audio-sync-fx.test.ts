import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMixCuesJson, runAudioMix, SFX_PRESETS, synthesizeSfxWav } from "../lib/audio.ts";
import { dispatchVideoCli } from "../lib/cli.ts";
import { FX_PRESETS, FX_TRANSITIONS, runFxConcat, runFxFinish } from "../lib/fx.ts";
import { runVideoQc } from "../lib/qc.ts";
import { analyzePcmFeatures, downsampleEnergyCurve, parseSubtitles, runAudioSync, smoothEnergyCurve } from "../lib/sync.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-video-craft-"));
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

test("SFX 13종 순수 TS DSP 합성이 유효한 48kHz stereo WAV·피크 제한·결정론 seed·riser 브리드 갭을 만족해요", () => {
	const dir = makeTempDir();
	expect(SFX_PRESETS.length).toBe(13);

	for (const spec of SFX_PRESETS) {
		const out = join(dir, `${spec.id}.wav`);
		const dur = spec.id === "room_tone" ? 1.5 : spec.defaultDurationSec;
		const res = synthesizeSfxWav(spec.id, out, { durationSec: dur, seed: 77 });
		expect(res.ok).toBe(true);
		expect(res.sampleRate).toBe(48_000);
		expect(res.channels).toBe(2);
		expect(res.peakLevelDbfs).toBeLessThanOrEqual(-1.45);
		expect(res.rmsLevelDbfs).toBeGreaterThan(-65);

		const raw = readFileSync(out);
		expect(raw.subarray(0, 4).toString("ascii")).toBe("RIFF");
		expect(raw.subarray(8, 12).toString("ascii")).toBe("WAVE");
		const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
		expect(view.getUint16(20, true)).toBe(1);
		expect(view.getUint16(22, true)).toBe(2);
		expect(view.getUint32(24, true)).toBe(48_000);
		expect(view.getUint16(34, true)).toBe(16);
	}

	const a = join(dir, "det-a.wav");
	const b = join(dir, "det-b.wav");
	synthesizeSfxWav("whoosh", a, { seed: 1234 });
	synthesizeSfxWav("whoosh", b, { seed: 1234 });
	expect(Buffer.compare(readFileSync(a), readFileSync(b))).toBe(0);

	const riserPath = join(dir, "riser-check.wav");
	synthesizeSfxWav("riser", riserPath, { durationSec: 1.0, seed: 9 });
	const riserRaw = readFileSync(riserPath);
	const riserView = new DataView(riserRaw.buffer, riserRaw.byteOffset, riserRaw.byteLength);
	let tailMax = 0;
	const tailStart = riserRaw.byteLength - 480 * 4;
	for (let off = tailStart; off < riserRaw.byteLength; off += 2) {
		const sample = Math.abs(riserView.getInt16(off, true));
		if (sample > tailMax) tailMax = sample;
	}
	expect(tailMax).toBe(0);
});

test("sync 순수 DSP(BPM·비트·발화/무음·다운샘플) 및 자막 파서(SRT/VTT/JSON)를 검증해요", () => {
	const hops = 600;
	const hopRms = new Array<number>(hops).fill(0.01);
	const hopFlux = new Array<number>(hops).fill(0.005);
	for (let h = 20; h < hops; h += 50) {
		hopRms[h] = 0.9;
		hopRms[h + 1] = 0.55;
		hopRms[h + 2] = 0.25;
		hopFlux[h] = 0.85;
		hopFlux[h + 1] = 0.4;
	}
	const beatRes = analyzePcmFeatures(hopRms, hopFlux, {
		inputPath: "/virtual/beat.wav",
		fps: 30,
		minGapSec: 0.18,
	});
	expect(beatRes.full.bpm).not.toBeNull();
	expect(Math.abs((beatRes.full.bpm ?? 0) - 120)).toBeLessThanOrEqual(4);
	expect(beatRes.full.onsetsSec.length).toBeGreaterThanOrEqual(8);
	expect(beatRes.full.beatsSec.length).toBeGreaterThanOrEqual(8);
	expect(beatRes.full.energyCurve.length).toBe(180);
	expect(beatRes.full.energyCurveSmooth.length).toBe(180);
	expect(beatRes.compact.energyCurveSmooth.length).toBe(beatRes.compact.energyCurve.length);
	expect(beatRes.full.suggestedShotBoundsSec.length).toBeGreaterThanOrEqual(1);
	for (let i = 0; i < beatRes.full.suggestedShotBoundsSec.length; i++) {
		const prev = i === 0 ? 0 : beatRes.full.suggestedShotBoundsSec[i - 1]!;
		const gap = beatRes.full.suggestedShotBoundsSec[i]! - prev;
		expect(gap).toBeGreaterThanOrEqual(1.9);
		expect(gap).toBeLessThanOrEqual(4.6);
	}
	expect(smoothEnergyCurve([0, 0.9, 0, 0.6, 0.3], 3)).toEqual([0.45, 0.3, 0.5, 0.3, 0.45]);

	const speechRms = new Array<number>(900).fill(0.002);
	const speechFlux = new Array<number>(900).fill(0.001);
	for (let i = 40; i < 240; i++) {
		speechRms[i] = 0.35 + ((i * 7) % 13) * 0.01;
		speechFlux[i] = 0.12;
	}
	for (let i = 320; i < 580; i++) {
		speechRms[i] = 0.38 + ((i * 5) % 11) * 0.01;
		speechFlux[i] = 0.11;
	}
	for (let i = 660; i < 860; i++) {
		speechRms[i] = 0.36 + ((i * 3) % 9) * 0.01;
		speechFlux[i] = 0.12;
	}
	const speechRes = analyzePcmFeatures(speechRms, speechFlux, {
		inputPath: "/virtual/speech.wav",
		fps: 30,
		minGapSec: 0.18,
	});
	expect(speechRes.full.bpm).toBeNull();
	expect(speechRes.full.beatsSec).toEqual([]);
	expect(speechRes.full.speechSegments.length).toBe(3);
	expect(speechRes.full.silenceSegments.length).toBeGreaterThanOrEqual(2);
	expect(speechRes.full.suggestedShotBoundsSec.length).toBeGreaterThanOrEqual(2);
	expect(speechRes.full.energyCurveSmooth.length).toBe(270);
	expect(speechRes.compact.energyCurveSmooth.length).toBe(180);

	const longCurve = Array.from({ length: 900 }, (_, i) => Number(((i % 30) / 30).toFixed(3)));
	const down = downsampleEnergyCurve(longCurve, 30, 30);
	expect(down.curve.length).toBe(180);
	expect(down.hz).toBe(6);

	const srt = [
		"1",
		"00:00:00,500 --> 00:00:02,000",
		"핵심 포인트 30% 상승!",
		"",
		"2",
		"00:00:03,000 --> 00:00:04,500",
		"하지만 결론은 다릅니다",
	].join("\n");
	const srtCues = parseSubtitles(srt, ".srt", 30);
	expect(srtCues.length).toBe(2);
	expect(srtCues[0]!.startFrame).toBe(15);
	expect(srtCues[1]!.text).toBe("하지만 결론은 다릅니다");

	const vtt = "WEBVTT\n\n00:01.000 --> 00:02.500\n<b>충격</b> 결과 발표\n";
	expect(parseSubtitles(vtt, ".vtt", 30)[0]?.text).toBe("충격 결과 발표");

	const jsonCues = parseSubtitles(JSON.stringify([{ start: 1.0, end: 2.0, text: "테스트" }]), ".json", 30);
	expect(jsonCues[0]?.startFrame).toBe(30);
});

test("실제 ffmpeg E2E: sync + mix(voice+bgm+cues+room_tone) + fx concat(혼합 오디오·jcut·wipeleft) + fx finish + qc", async () => {
	const dir = makeTempDir();

	const voiceWav = join(dir, "voice.wav");
	runFfmpeg([
		"-f", "lavfi", "-i",
		"aevalsrc=if(between(t\\,0.3\\,1.8)+between(t\\,2.4\\,3.8)\\,0.35*sin(2*PI*220*t)+0.18*sin(2*PI*520*t)\\,0):s=48000:d=4.2",
		"-c:a", "pcm_s16le", voiceWav,
	]);

	const bgmWav = join(dir, "bgm.wav");
	runFfmpeg([
		"-f", "lavfi", "-i",
		"aevalsrc=0.22*sin(2*PI*130.8*t)+0.14*sin(2*PI*196*t)+0.08*sin(2*PI*261.6*t):s=48000:d=2.5",
		"-c:a", "pcm_s16le", bgmWav,
	]);

	const srtPath = join(dir, "subs.srt");
	writeFileSync(
		srtPath,
		"1\n00:00:00,300 --> 00:00:01,800\n핵심 수치 42% 성장!\n\n2\n00:00:02,400 --> 00:00:03,800\n하지만 충격 반전\n",
		"utf8",
	);

	const syncJsonPath = join(dir, "sync.json");
	const syncRes = await runAudioSync(voiceWav, { fps: 30, subtitlesPath: srtPath, outPath: syncJsonPath });
	expect(syncRes.ok).toBe(true);
	expect(syncRes.speechSegments.length).toBeGreaterThanOrEqual(2);
	expect(syncRes.subtitleCues?.length).toBe(2);
	expect(syncRes.suggestedCues.length).toBeGreaterThanOrEqual(2);
	expect(syncRes.energyCurveSmooth.length).toBe(syncRes.energyCurve.length);
	expect(Array.isArray(syncRes.suggestedShotBoundsSec)).toBe(true);
	expect(existsSync(syncJsonPath)).toBe(true);
	const savedSync = JSON.parse(readFileSync(syncJsonPath, "utf8")) as { energyCurve: number[]; energyCurveSmooth: number[] };
	expect(savedSync.energyCurveSmooth.length).toBe(savedSync.energyCurve.length);

	const cuesPath = join(dir, "cues.json");
	writeFileSync(
		cuesPath,
		JSON.stringify([
			{ frame: 9, preset: "pop", gainDb: -8 },
			{ timeSec: 1.9, preset: "whoosh", gainDb: -10 },
			{ timeSec: 2.4, preset: "impact", gainDb: -7 },
		]),
		"utf8",
	);
	expect(parseMixCuesJson(readFileSync(cuesPath, "utf8"), 30).length).toBe(3);

	const mixM4a = join(dir, "mix.m4a");
	const mixRes = await runAudioMix({
		outPath: mixM4a,
		voicePath: voiceWav,
		bgmPath: bgmWav,
		cuesPath,
		ambience: "room_tone",
		durationSec: 4.0,
		fps: 30,
		bgmLevelDb: -12,
		duckLevelDb: -20,
		lufs: -14,
		tp: -1.5,
	});
	expect(mixRes.ok).toBe(true);
	expect(existsSync(mixM4a)).toBe(true);
	expect(mixRes.tracks.voice).toBe(true);
	expect(mixRes.tracks.bgm).toBe(true);
	expect(mixRes.tracks.cuesCount).toBe(3);
	expect(mixRes.tracks.ambience).toBe("room_tone");

	const clip1 = join(dir, "clip1.mp4");
	const clip2 = join(dir, "clip2.mp4");
	runFfmpeg([
		"-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=2.2",
		"-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=2.2",
		"-af", "volume=-14dB", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
		clip1,
	]);
	runFfmpeg([
		"-f", "lavfi", "-i", "smptehdbars=size=960x540:rate=25:duration=2.2",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-an",
		clip2,
	]);

	const concatMp4 = join(dir, "concat.mp4");
	const concatRes = await runFxConcat([clip1, clip2], {
		outPath: concatMp4,
		transition: "wipeleft",
		transitionDurSec: 0.35,
		audioFadeSec: 0.25,
	});
	expect(concatRes.ok).toBe(true);
	expect(concatRes.hasAudio).toBe(true);
	expect(concatRes.resolution).toBe("1280x720");

	const jcutMp4 = join(dir, "jcut.mp4");
	const jcutRes = await runFxConcat([clip1, clip1], {
		outPath: jcutMp4,
		transition: "fade",
		transitionDurSec: 0.3,
		jcutSec: 0.35,
	});
	expect(jcutRes.ok).toBe(true);
	expect(jcutRes.jcutSec).toBe(0.35);

	const muxedMp4 = join(dir, "muxed.mp4");
	runFfmpeg([
		"-i", concatMp4, "-i", mixM4a,
		"-map", "0:v:0", "-map", "1:a:0",
		"-c:v", "copy", "-c:a", "copy", "-shortest",
		muxedMp4,
	]);

	const finishedMp4 = join(dir, "finished.mp4");
	const finishRes = await runFxFinish(muxedMp4, {
		outPath: finishedMp4,
		preset: "cinema_warm",
		bloom: 0.25,
		chromatic: 0.15,
		shakeAt: [2.0],
		crf: 20,
	});
	expect(finishRes.ok).toBe(true);
	expect(finishRes.audioMode).toBe("copy");

	const qc = await runVideoQc(finishedMp4, { platform: "youtube", skipStrip: true });
	expect(qc.ok).toBe(true);
	const byId = Object.fromEntries(qc.checks.map(c => [c.id, c]));
	expect(byId.codec_pixel_format?.status).toBe("pass");
	expect(byId.aspect_resolution?.status).toBe("pass");
	expect(byId.av_sync_drift?.status).toBe("pass");
	expect(byId.motion_pacing?.status).toBe("pass");
	expect(qc.loudness?.inputI).not.toBeNull();
	expect(qc.loudness!.inputI!).toBeGreaterThan(-18);
	expect(qc.loudness!.inputI!).toBeLessThan(-10);
}, 20_000);

test("CLI 라우팅: sfx list/synth, fx presets, catalog --json, mix/fx 오류 핸들링을 검증해요", async () => {
	const dir = makeTempDir();
	const deps = { dataDir: dir, repoRoot: REPO_ROOT };

	const sfxList = await dispatchVideoCli(["sfx", "list", "--json"], deps);
	expect(sfxList.code).toBe(0);
	expect((sfxList.json.presets as unknown[]).length).toBe(13);

	const wavOut = join(dir, "cli-pop.wav");
	const sfxSynth = await dispatchVideoCli(["sfx", "synth", "pop", "--out", wavOut, "--pitch", "1.1", "--pan", "-0.3", "--json"], deps);
	expect(sfxSynth.code).toBe(0);
	expect(existsSync(wavOut)).toBe(true);

	const fxPresets = await dispatchVideoCli(["fx", "presets", "--json"], deps);
	expect(fxPresets.code).toBe(0);
	expect((fxPresets.json.presets as unknown[]).length).toBe(FX_PRESETS.length);
	expect((fxPresets.json.transitions as unknown[]).length).toBe(FX_TRANSITIONS.length);

	const cat = await dispatchVideoCli(["catalog", "--json"], deps);
	expect(cat.code).toBe(0);
	expect(Array.isArray(cat.json.motionPresets)).toBe(true);
	expect(Array.isArray(cat.json.audioPresets)).toBe(true);
	expect(Array.isArray(cat.json.fxPresets)).toBe(true);
	expect(Array.isArray(cat.json.sfxPresets)).toBe(true);

	const badMix = await dispatchVideoCli(["mix", "--out", join(dir, "empty.wav"), "--json"], deps);
	expect(badMix.code).toBe(1);
	expect(String(badMix.json.error)).toContain("최소 1개");

	const badSfx = await dispatchVideoCli(["sfx", "synth", "unknown_sfx", "--out", wavOut, "--json"], deps);
	expect(badSfx.code).toBe(1);
});
