import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import {
	clampNum,
	getSfxPresetSpec,
	isSfxPreset,
	SFX_PRESETS,
	synthesizeSfxWav,
	type SfxPresetId,
	type SfxPresetSpec,
	type SynthSfxOptions,
	type SynthSfxResult,
} from "./sfx-dsp.ts";
import { buildExtraPath, runMediaCommand } from "./store.ts";

export { getSfxPresetSpec, isSfxPreset, SFX_PRESETS, synthesizeSfxWav };
export type { SfxPresetId, SfxPresetSpec, SynthSfxOptions, SynthSfxResult };

export type AudioCueInput = {
	timeSec?: number;
	frame?: number;
	preset?: string;
	file?: string;
	gainDb?: number;
	pan?: number;
	durationSec?: number;
	pitch?: number;
	seed?: number;
	transition?: string;
};

export type AudioMixOptions = {
	outPath: string;
	voicePath?: string;
	bgmPath?: string;
	cuesPath?: string;
	cues?: AudioCueInput[];
	ambience?: string;
	durationSec?: number;
	fps?: number;
	bgmLevelDb?: number;
	duckLevelDb?: number;
	voiceOffsetSec?: number;
	bgmOffsetSec?: number;
	lufs?: number;
	tp?: number;
};

export type AudioMixResult = {
	ok: true;
	outPath: string;
	durationSec: number;
	tracks: {
		voice: boolean;
		bgm: boolean;
		cuesCount: number;
		ambience: string | null;
	};
	master: { lufs: number; tp: number; sampleRate: number };
};

async function probeAudioDuration(filePath: string): Promise<number> {
	const res = await runMediaCommand(
		["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", filePath],
		{ timeoutMs: 20_000 },
	);
	if (res.exitCode !== 0) return 0;
	const dur = Number(res.stdout.trim());
	return Number.isFinite(dur) && dur > 0 ? dur : 0;
}

export function parseMixCuesJson(rawText: string, fps: number): (AudioCueInput & { timeSec: number; gainDb: number })[] {
	const parsed = JSON.parse(rawText) as unknown;
	const list = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object"
			? ((parsed as Record<string, unknown>).cues ??
				(parsed as Record<string, unknown>).suggestedCues ??
				(parsed as Record<string, unknown>).suggestedSfxCues)
			: null;
	if (!Array.isArray(list)) {
		throw new Error("cues JSON은 배열이거나 { cues | suggestedCues | suggestedSfxCues } 형태여야 해요");
	}
	return list.map((entry, idx) => {
		if (!entry || typeof entry !== "object") {
			throw new Error(`cues[${idx}] 항목이 객체가 아니에요`);
		}
		const item = entry as AudioCueInput;
		const timeSec =
			item.timeSec !== undefined
				? Number(item.timeSec)
				: item.frame !== undefined
					? Number(item.frame) / fps
					: Number.NaN;
		if (!Number.isFinite(timeSec) || timeSec < 0) {
			throw new Error(`cues[${idx}]에 유효한 timeSec 또는 frame(>=0)이 필요해요`);
		}
		if (!item.preset && !item.file) {
			throw new Error(`cues[${idx}]에 preset 또는 file 중 하나가 필요해요`);
		}
		if (item.preset && !isSfxPreset(item.preset)) {
			throw new Error(`cues[${idx}]의 preset이 유효하지 않아요: "${item.preset}"`);
		}
		if (item.file && !existsSync(resolve(item.file))) {
			throw new Error(`cues[${idx}]의 오디오 파일을 찾을 수 없어요: ${item.file}`);
		}
		const gainDb = item.gainDb !== undefined ? Number(item.gainDb) : -6;
		if (!Number.isFinite(gainDb) || gainDb < -60 || gainDb > 18) {
			throw new Error(`cues[${idx}]의 gainDb가 유효 범위를 벗어났어요: ${item.gainDb}`);
		}
		return { ...item, timeSec, gainDb };
	});
}

export async function runAudioMix(opts: AudioMixOptions): Promise<AudioMixResult> {
	if (!opts.outPath?.trim()) throw new Error("mix requires --out <mix.wav|m4a>");
	const absOut = resolve(opts.outPath);
	const outExt = extname(absOut).toLowerCase();
	if (outExt !== ".wav" && outExt !== ".m4a") {
		throw new Error(`지원하지 않는 출력 확장자예요: "${outExt}" (.wav 또는 .m4a 사용)`);
	}

	const fps = opts.fps ?? 30;
	if (!Number.isFinite(fps) || fps <= 0) throw new Error(`유효하지 않은 --fps 값이에요: ${fps}`);

	const voicePath = opts.voicePath ? resolve(opts.voicePath) : undefined;
	const bgmPath = opts.bgmPath ? resolve(opts.bgmPath) : undefined;
	if (voicePath && !existsSync(voicePath)) throw new Error(`보이스 파일을 찾을 수 없어요: ${voicePath}`);
	if (bgmPath && !existsSync(bgmPath)) throw new Error(`BGM 파일을 찾을 수 없어요: ${bgmPath}`);

	const ambienceSpec = opts.ambience?.trim() || undefined;
	const ambienceIsSynth = ambienceSpec === "room_tone" || ambienceSpec === "vinyl_crackle";
	const ambienceFile = ambienceSpec && !ambienceIsSynth ? resolve(ambienceSpec) : undefined;
	if (ambienceFile && !existsSync(ambienceFile)) throw new Error(`앰비언스 파일을 찾을 수 없어요: ${ambienceFile}`);

	let cues: (AudioCueInput & { timeSec: number; gainDb: number })[] = [];
	if (opts.cuesPath) {
		const raw = opts.cuesPath === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(opts.cuesPath), "utf8");
		cues = parseMixCuesJson(raw, fps);
	} else if (opts.cues && opts.cues.length > 0) {
		cues = parseMixCuesJson(JSON.stringify(opts.cues), fps);
	}

	if (!voicePath && !bgmPath && cues.length === 0 && !ambienceSpec) {
		throw new Error("mix는 --voice, --bgm, --cues, --ambience 중 최소 1개 입력이 필요해요");
	}

	const bgmLevelDb = opts.bgmLevelDb ?? -12;
	const duckLevelDb = opts.duckLevelDb ?? -20;
	const voiceOffset = opts.voiceOffsetSec ?? 0;
	const bgmOffset = opts.bgmOffsetSec ?? 0;
	const lufs = opts.lufs ?? -14;
	const tp = opts.tp ?? -1.5;

	const extraPath = buildExtraPath();
	if (!Bun.which("ffmpeg", { PATH: extraPath })) {
		throw new Error("ffmpeg를 찾을 수 없어요 (brew install ffmpeg)");
	}

	const needsTmp = ambienceIsSynth || cues.some(c => Boolean(c.preset));
	const tmpDir = needsTmp ? mkdtempSync(join(tmpdir(), "dotz-video-mix-")) : null;
	mkdirSync(dirname(absOut), { recursive: true });
	const tmpOut = join(dirname(absOut), `.${Date.now()}.${process.pid}.mix.tmp${outExt}`);

	try {
		const cueFiles: { path: string; timeSec: number; gainDb: number; durSec: number }[] = [];
		for (let i = 0; i < cues.length; i++) {
			const c = cues[i]!;
			if (c.preset) {
				const wavPath = join(tmpDir!, `cue-${i}-${c.preset}.wav`);
				const syn = synthesizeSfxWav(c.preset as SfxPresetId, wavPath, {
					durationSec: c.durationSec,
					pitch: c.pitch,
					pan: c.pan,
					seed: c.seed ?? 100 + i,
				});
				cueFiles.push({ path: wavPath, timeSec: c.timeSec, gainDb: c.gainDb, durSec: syn.durationSec });
			} else {
				const fPath = resolve(c.file!);
				const fDur = await probeAudioDuration(fPath);
				cueFiles.push({ path: fPath, timeSec: c.timeSec, gainDb: c.gainDb, durSec: fDur });
			}
		}

		let targetDur = opts.durationSec ?? 0;
		if (!targetDur) {
			const voiceDur = voicePath ? (await probeAudioDuration(voicePath)) + Math.max(0, voiceOffset) : 0;
			const maxCueEnd = cueFiles.reduce((acc, c) => Math.max(acc, c.timeSec + c.durSec), 0);
			const bgmDur = bgmPath ? await probeAudioDuration(bgmPath) : 0;
			const ambDur = ambienceFile ? await probeAudioDuration(ambienceFile) : 0;
			targetDur = Math.max(voiceDur, maxCueEnd);
			if (targetDur <= 0) targetDur = Math.max(bgmDur, ambDur, 5);
		}
		targetDur = Number(Math.max(0.2, targetDur).toFixed(3));

		let resolvedAmbPath = ambienceFile;
		if (ambienceIsSynth && ambienceSpec) {
			resolvedAmbPath = join(tmpDir!, `${ambienceSpec}.wav`);
			synthesizeSfxWav(ambienceSpec as SfxPresetId, resolvedAmbPath, {
				durationSec: Math.min(8, Math.max(2, targetDur)),
				seed: 77,
			});
		}

		const inputs: string[] = [];
		const filters: string[] = [];
		const mixLabels: string[] = [];
		let idx = 0;

		let voiceScLabel: string | null = null;
		if (voicePath) {
			inputs.push("-i", voicePath);
			const vIdx = idx++;
			const chain: string[] = [
				`[${vIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo`,
				"highpass=f=80",
				"acompressor=threshold=-18dB:ratio=3:attack=10:release=120:makeup=2dB",
			];
			if (voiceOffset > 0) {
				const dMs = Math.round(voiceOffset * 1000);
				chain.push(`adelay=${dMs}|${dMs}`);
			} else if (voiceOffset < 0) {
				chain.push(`atrim=start=${Math.abs(voiceOffset).toFixed(3)}`, "asetpts=PTS-STARTPTS");
			}
			chain.push(`apad=whole_dur=${targetDur}`, `atrim=0:${targetDur}`, "asetpts=PTS-STARTPTS");
			if (bgmPath) {
				filters.push(`${chain.join(",")},asplit=2[v_mix][v_sc]`);
				voiceScLabel = "[v_sc]";
			} else {
				filters.push(`${chain.join(",")}[v_mix]`);
			}
			mixLabels.push("[v_mix]");
		}

		if (bgmPath) {
			inputs.push("-stream_loop", "-1", "-i", bgmPath);
			const bIdx = idx++;
			const fadeIn = Math.min(0.4, targetDur * 0.15);
			const fadeOut = Math.min(0.6, targetDur * 0.2);
			const fadeOutStart = Math.max(0, targetDur - fadeOut);
			const startTrim = Math.max(0, bgmOffset);
			const bgmBase = [
				`[${bIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo`,
				`atrim=start=${startTrim.toFixed(3)}:duration=${targetDur}`,
				"asetpts=PTS-STARTPTS",
				`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`,
				`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`,
				`volume=${bgmLevelDb}dB`,
			].join(",");
			if (voiceScLabel) {
				const duckSpan = Math.max(2, Math.abs(bgmLevelDb - duckLevelDb));
				const ratio = clampNum(Math.round(1 + duckSpan / 2.2), 2, 16);
				filters.push(`${bgmBase}[bgm_pre]`);
				filters.push(
					`[bgm_pre]${voiceScLabel}sidechaincompress=threshold=0.025:ratio=${ratio}:attack=20:release=260:knee=4:makeup=1[bgm_mix]`,
				);
			} else {
				filters.push(`${bgmBase}[bgm_mix]`);
			}
			mixLabels.push("[bgm_mix]");
		}

		if (cueFiles.length > 0) {
			const cueLabels: string[] = [];
			for (let i = 0; i < cueFiles.length; i++) {
				const cf = cueFiles[i]!;
				inputs.push("-i", cf.path);
				const cIdx = idx++;
				const delayMs = Math.max(0, Math.round(cf.timeSec * 1000));
				const lbl = `[cue_${i}]`;
				filters.push(
					`[${cIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${cf.gainDb}dB,adelay=${delayMs}|${delayMs},apad=whole_dur=${targetDur},atrim=0:${targetDur},asetpts=PTS-STARTPTS${lbl}`,
				);
				cueLabels.push(lbl);
			}
			if (cueLabels.length === 1) {
				mixLabels.push(cueLabels[0]!);
			} else {
				filters.push(`${cueLabels.join("")}amix=inputs=${cueLabels.length}:duration=longest:normalize=0[cues_mix]`);
				mixLabels.push("[cues_mix]");
			}
		}

		if (resolvedAmbPath) {
			inputs.push("-stream_loop", "-1", "-i", resolvedAmbPath);
			const aIdx = idx++;
			const ambGain = ambienceIsSynth ? -6 : -30;
			const fade = Math.min(0.25, targetDur * 0.1);
			filters.push(
				`[${aIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=0:${targetDur},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${fade.toFixed(3)},afade=t=out:st=${Math.max(0, targetDur - fade).toFixed(3)}:d=${fade.toFixed(3)},volume=${ambGain}dB[amb_mix]`,
			);
			mixLabels.push("[amb_mix]");
		}

		const combinedLabel = mixLabels.length === 1 ? mixLabels[0]! : "[pre_master]";
		if (mixLabels.length > 1) {
			filters.push(`${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=longest:normalize=0[pre_master]`);
		}
		const tpLinear = Math.min(0.89, Math.max(0.1, Number((10 ** ((tp - 0.3) / 20)).toFixed(4))));
		filters.push(
			`${combinedLabel}atrim=0:${targetDur},asetpts=PTS-STARTPTS,loudnorm=I=${lufs}:TP=${tp}:LRA=11,aresample=48000,alimiter=limit=${tpLinear}:level=false:attack=3:release=40[master]`,
		);

		const codecArgs = outExt === ".m4a" ? ["-c:a", "aac", "-b:a", "192k"] : ["-c:a", "pcm_s16le"];
		const cmd = [
			"ffmpeg",
			"-nostdin",
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			...inputs,
			"-filter_complex",
			filters.join(";"),
			"-map",
			"[master]",
			...codecArgs,
			"-ar",
			"48000",
			"-ac",
			"2",
			tmpOut,
		];

		const res = await runMediaCommand(cmd, { timeoutMs: 120_000 });
		if (res.exitCode !== 0) {
			throw new Error(`오디오 믹스 실패: ${res.stderr.trim().slice(-400) || `exit ${res.exitCode}`}`);
		}
		renameSync(tmpOut, absOut);

		return {
			ok: true,
			outPath: absOut,
			durationSec: targetDur,
			tracks: {
				voice: Boolean(voicePath),
				bgm: Boolean(bgmPath),
				cuesCount: cueFiles.length,
				ambience: ambienceSpec ?? null,
			},
			master: { lufs, tp, sampleRate: 48_000 },
		};
	} finally {
		rmSync(tmpOut, { force: true });
		if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
	}
}
