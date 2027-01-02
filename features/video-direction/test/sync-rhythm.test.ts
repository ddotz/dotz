import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchVideoCli } from "../lib/cli.ts";
import {
	analyzeBuiltinRhythmPcm,
	extractBuiltinRhythm,
	extractRhythmSync,
	type RhythmSyncData,
} from "../lib/sync-rhythm.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-rhythm-"));
	createdTmp.push(dir);
	return dir;
}

function seededRand(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 0xffffffff;
	};
}

function writeMonoWav(filePath: string, samples: Float32Array, sampleRate = 16_000): void {
	const dataBytes = samples.length * 2;
	const buf = Buffer.alloc(44 + dataBytes);
	buf.write("RIFF", 0, "ascii");
	buf.writeUInt32LE(36 + dataBytes, 4);
	buf.write("WAVE", 8, "ascii");
	buf.write("fmt ", 12, "ascii");
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(sampleRate * 2, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36, "ascii");
	buf.writeUInt32LE(dataBytes, 40);
	for (let i = 0; i < samples.length; i++) {
		const clamped = Math.max(-1, Math.min(1, samples[i]!));
		buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
	}
	writeFileSync(filePath, buf);
}

function synthMusicTrack(opts: { durationSec: number; bpm: number; withVocal: boolean; sr?: number }): Float32Array {
	const sr = opts.sr ?? 16_000;
	const n = Math.floor(opts.durationSec * sr);
	const out = new Float32Array(n);
	const period = 60 / opts.bpm;
	const rand = seededRand(42);

	for (let beatIdx = 0; beatIdx * period < opts.durationSec; beatIdx++) {
		const start = Math.floor(beatIdx * period * sr);
		const kickLen = Math.floor(0.14 * sr);
		for (let j = 0; j < kickLen && start + j < n; j++) {
			const dt = j / sr;
			const freq = 55 + 65 * Math.exp(-dt * 28);
			const env = Math.exp(-dt * 18);
			out[start + j] = out[start + j]! + 0.85 * env * Math.sin(2 * Math.PI * freq * dt);
		}
		if (beatIdx % 2 === 1) {
			const snareLen = Math.floor(0.09 * sr);
			for (let j = 0; j < snareLen && start + j < n; j++) {
				const dt = j / sr;
				const env = Math.exp(-dt * 32);
				const noise = (rand() * 2 - 1) * 0.55;
				const body = Math.sin(2 * Math.PI * 210 * dt) * 0.25;
				out[start + j] = out[start + j]! + env * (noise + body);
			}
		}
	}

	if (opts.withVocal) {
		for (let i = 0; i < n; i++) {
			const t = i / sr;
			const active = (t >= 0.6 && t <= 1.8) || (t >= 3.0 && t <= 4.6);
			if (!active) continue;
			const v = 0.22 * Math.sin(2 * Math.PI * 440 * t) + 0.14 * Math.sin(2 * Math.PI * 880 * t);
			out[i] = out[i]! + v;
		}
	}
	for (let i = 0; i < n; i++) {
		out[i] = Math.max(-0.98, Math.min(0.98, out[i]!));
	}
	return out;
}

function synthSpeechNarration(durationSec = 6.0, sr = 16_000): Float32Array {
	const n = Math.floor(durationSec * sr);
	const out = new Float32Array(n);
	const phrases: [number, number, number][] = [
		[0.4, 1.5, 260],
		[2.1, 3.4, 310],
		[4.1, 5.4, 285],
	];
	for (const [s, e, f0] of phrases) {
		const i0 = Math.floor(s * sr);
		const i1 = Math.min(n, Math.floor(e * sr));
		for (let i = i0; i < i1; i++) {
			const t = (i - i0) / sr;
			const dur = (i1 - i0) / sr;
			const fade = Math.min(1, t / 0.04, (dur - t) / 0.04);
			const mod = 0.72 + 0.28 * Math.sin(2 * Math.PI * 5 * t);
			const wave =
				0.32 * Math.sin(2 * Math.PI * f0 * t) +
				0.2 * Math.sin(2 * Math.PI * f0 * 2 * t) +
				0.12 * Math.sin(2 * Math.PI * f0 * 3 * t);
			out[i] = fade * mod * wave;
		}
	}
	return out;
}

function assertContiguousSections(data: RhythmSyncData): void {
	expect(data.sections.length).toBeGreaterThanOrEqual(1);
	expect(data.sections[0]!.startSec).toBe(0);
	expect(data.sections[0]!.startFrame).toBe(0);
	for (let i = 1; i < data.sections.length; i++) {
		expect(data.sections[i]!.startSec).toBe(data.sections[i - 1]!.endSec);
	}
	const last = data.sections[data.sections.length - 1]!;
	expect(Math.abs(last.endSec - data.durationSec)).toBeLessThanOrEqual(0.05);
	expect(last.endFrame).toBe(data.totalFrames);
	for (const s of data.sections) {
		expect(s.paletteIndex).toBeGreaterThanOrEqual(0);
		expect(s.paletteIndex).toBeLessThanOrEqual(3);
		expect(s.energy).toBeGreaterThanOrEqual(0);
		expect(s.energy).toBeLessThanOrEqual(1);
	}
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

test("builtin-dsp: 120 BPM 하이브리드 트랙의 BPM·킥·스네어·다운비트·섹션·보컬 엔벨로프·립싱크를 추출해요", () => {
	const pcm = synthMusicTrack({ durationSec: 6.0, bpm: 120, withVocal: true });
	const res = analyzeBuiltinRhythmPcm(pcm, { fps: 30 });
	expect(res.version).toBe(1);
	expect(res.backend).toBe("builtin-dsp");
	expect(res.audioKind).toBe("hybrid");
	expect(res.totalFrames).toBe(180);
	expect(res.vocalEnvelope.length).toBe(res.totalFrames);
	expect(res.bpm).not.toBeNull();
	expect(Math.abs((res.bpm ?? 0) - 120)).toBeLessThanOrEqual(3);
	expect(res.kickOnsetsSec.length).toBeGreaterThanOrEqual(8);
	expect(res.snareOnsetsSec.length).toBeGreaterThanOrEqual(4);
	expect(res.beatsSec.length).toBeGreaterThanOrEqual(10);
	expect(res.downbeatsSec.length).toBeGreaterThanOrEqual(2);
	expect(res.emphasisCuesSec.length).toBeGreaterThanOrEqual(2);
	expect(res.speechSegments.length).toBeGreaterThanOrEqual(2);
	assertContiguousSections(res);

	expect(res.lipSyncCues.length).toBeGreaterThanOrEqual(2);
	expect(res.lipSyncCues[0]!.startFrame).toBe(0);
	expect(res.lipSyncCues[res.lipSyncCues.length - 1]!.endFrame).toBe(res.totalFrames);
	expect(Math.max(...res.vocalEnvelope.slice(25, 45))).toBeGreaterThan(0.5);
	expect(Math.max(...res.vocalEnvelope.slice(62, 72))).toBe(0);
	expect(Math.max(...res.vocalEnvelope.slice(62, 82))).toBeLessThan(0.35);
});

test("builtin-dsp: 내레이션 전용 오디오(speech-only)를 드럼/BPM 없이 안전하게 분석해요", () => {
	const pcm = synthSpeechNarration(6.0);
	const res = analyzeBuiltinRhythmPcm(pcm, { fps: 30 });
	expect(res.backend).toBe("builtin-dsp");
	expect(res.audioKind).toBe("speech");
	expect(res.bpm).toBeNull();
	expect(res.kickOnsetsSec).toEqual([]);
	expect(res.snareOnsetsSec).toEqual([]);
	expect(res.speechSegments.length).toBeGreaterThanOrEqual(3);
	expect(res.emphasisCuesSec.length).toBeGreaterThanOrEqual(3);
	expect(res.emphasisCuesFrames.length).toBe(res.emphasisCuesSec.length);
	expect(res.vocalEnvelope.length).toBe(res.totalFrames);
	expect(Math.max(...res.vocalEnvelope.slice(18, 38))).toBeGreaterThan(0.5);
	expect(Math.max(...res.vocalEnvelope.slice(50, 58))).toBe(0);
	expect(res.lipSyncCues.some(c => c.mouth !== "X")).toBe(true);
	assertContiguousSections(res);
});

test("builtin-dsp: 인스트루멘탈 및 무음 오디오를 안정적으로 처리해요", () => {
	const inst = analyzeBuiltinRhythmPcm(synthMusicTrack({ durationSec: 4.0, bpm: 120, withVocal: false }), { fps: 30 });
	expect(inst.audioKind).toBe("music");
	expect(inst.bpm).not.toBeNull();
	expect(Math.abs((inst.bpm ?? 0) - 120)).toBeLessThanOrEqual(3);
	expect(inst.emphasisCuesSec.length).toBeGreaterThanOrEqual(1);
	assertContiguousSections(inst);

	const silent = analyzeBuiltinRhythmPcm(new Float32Array(16_000 * 2), { fps: 30 });
	expect(silent.bpm).toBeNull();
	expect(silent.kickOnsetsSec).toEqual([]);
	expect(silent.snareOnsetsSec).toEqual([]);
	expect(silent.vocalEnvelope.every(v => v === 0)).toBe(true);
	expect(silent.lipSyncCues.length).toBe(1);
	expect(silent.lipSyncCues[0]!.mouth).toBe("X");
	assertContiguousSections(silent);
});

test("extractRhythmSync 폴백·demucs 미설치 오류·CLI sync --rhythm 연동을 검증해요", async () => {
	const dir = makeTempDir();
	const wavPath = join(dir, "speech.wav");
	writeMonoWav(wavPath, synthSpeechNarration(5.0));

	const builtin = await extractBuiltinRhythm(wavPath, { fps: 30 });
	expect(builtin.audioKind).toBe("speech");
	expect(builtin.speechSegments.length).toBe(3);

	const autoRes = await extractRhythmSync(wavPath, {
		fps: 30,
		backend: "auto",
		dataDir: dir,
		repoRoot: REPO_ROOT,
		engineProbeOpts: { existsFn: () => false, readFileFn: () => null },
	});
	expect(autoRes.backend).toBe("builtin-dsp");
	expect(autoRes.warnings?.some(w => w.includes("builtin-dsp"))).toBe(true);

	await expect(
		extractRhythmSync(wavPath, {
			fps: 30,
			backend: "demucs",
			dataDir: dir,
			repoRoot: REPO_ROOT,
			engineProbeOpts: { existsFn: () => false, readFileFn: () => null },
		}),
	).rejects.toThrow(/engines setup rhythm-audio/);

	const outPath = join(dir, "sync.json");
	const rhythmOutPath = join(dir, "rhythm.json");
	const cliRes = await dispatchVideoCli(
		["sync", wavPath, "--rhythm", "--backend", "builtin", "--fps", "30", "--out", outPath, "--rhythm-out", rhythmOutPath, "--json"],
		{ dataDir: dir, repoRoot: REPO_ROOT },
	);
	expect(cliRes.code).toBe(0);
	expect(existsSync(outPath)).toBe(true);
	expect(existsSync(rhythmOutPath)).toBe(true);
	const savedSync = JSON.parse(readFileSync(outPath, "utf8")) as { rhythm?: RhythmSyncData };
	const savedRhythm = JSON.parse(readFileSync(rhythmOutPath, "utf8")) as RhythmSyncData;
	expect(savedSync.rhythm?.audioKind).toBe("speech");
	expect(savedRhythm.version).toBe(1);
	expect(savedRhythm.backend).toBe("builtin-dsp");

	const badBackend = await dispatchVideoCli(
		["sync", wavPath, "--rhythm", "--backend", "unknown", "--json"],
		{ dataDir: dir, repoRoot: REPO_ROOT },
	);
	expect(badBackend.code).toBe(1);
});
