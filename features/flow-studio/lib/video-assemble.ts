import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { TimedSfxEvent, TimedVoiceTrack } from "./audio-studio.ts";
import type { ClipSpeedEffect, ColorGradePreset, CommercialTransition } from "./cinema-spec.ts";
import { cinemaBarsFilter, colorGradeFilter, xfadeNameForTransition } from "./video-fx.ts";

export type VideoStreamInfo = {
	width: number;
	height: number;
	durationSec: number;
	hasAudio: boolean;
};

export type AssembleClipInput = {
	path: string;
	transition?: CommercialTransition;
	trimHeadSec?: number;
	trimTailSec?: number;
	speedEffect?: ClipSpeedEffect;
	brightnessOffset?: number;
	saturationMultiplier?: number;
};

export type TimedOverlayImage = {
	imagePath: string;
	startSec: number;
	endSec: number;
	fadeInSec?: number;
	fadeOutSec?: number;
};

export type TimedKineticOverlay = {
	videoPath: string;
	x: number;
	y: number;
	startSec: number;
	endSec: number;
};

export type ComputedClipTiming = {
	index: number;
	startSec: number;
	durationSec: number;
};

export type AssembleClipsResult =
	| {
		ok: true;
		outputPath: string;
		clipCount: number;
		durationSec: number;
		usedTransitions: boolean;
		overlayCount: number;
		timings: ComputedClipTiming[];
	}
	| { ok: false; error: string };

function runFfmpegSync(
	args: string[],
	timeoutMs = 180_000,
): { ok: boolean; stdout: string; stderr: string; exitCode: number | null } {
	const proc = Bun.spawnSync(args, {
		stdout: "pipe",
		stderr: "pipe",
		timeout: timeoutMs,
	});
	return {
		ok: proc.exitCode === 0,
		stdout: proc.stdout ? Buffer.from(proc.stdout).toString("utf8") : "",
		stderr: proc.stderr ? Buffer.from(proc.stderr).toString("utf8") : "",
		exitCode: proc.exitCode,
	};
}

export function probeVideoStream(videoPath: string): VideoStreamInfo {
	const abs = resolve(videoPath);
	if (!existsSync(abs)) throw new Error(`Video file not found: ${abs}`);
	const res = runFfmpegSync(
		[
			"ffprobe",
			"-v",
			"error",
			"-show_entries",
			"stream=codec_type,width,height:format=duration",
			"-of",
			"json",
			abs,
		],
		20_000,
	);
	if (!res.ok) {
		throw new Error(`ffprobe failed for ${abs}: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
	}
	const parsed = JSON.parse(res.stdout) as {
		streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
		format?: { duration?: string };
	};
	const streams = parsed.streams ?? [];
	const vStream = streams.find(s => s.codec_type === "video");
	const hasAudio = streams.some(s => s.codec_type === "audio");
	const width = Number(vStream?.width ?? 0);
	const height = Number(vStream?.height ?? 0);
	const durationSec = Number(parsed.format?.duration ?? 0);
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
		throw new Error(`No valid video stream in ${abs}`);
	}
	return {
		width,
		height,
		durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0,
		hasAudio,
	};
}

export function extractLastFrame(
	videoPath: string,
	outputImagePath: string,
): { ok: true; outputPath: string } | { ok: false; error: string } {
	const absIn = resolve(videoPath);
	const absOut = resolve(outputImagePath);
	if (!existsSync(absIn)) {
		return { ok: false, error: `Source video not found: ${absIn}` };
	}
	mkdirSync(dirname(absOut), { recursive: true });
	const tmpOut = `${absOut}.${process.pid}.${Date.now()}.tmp.png`;
	const primary = runFfmpegSync(
		["ffmpeg", "-y", "-v", "error", "-sseof", "-0.12", "-i", absIn, "-update", "1", "-frames:v", "1", tmpOut],
		45_000,
	);
	if (!primary.ok || !existsSync(tmpOut)) {
		const fallback = runFfmpegSync(
			["ffmpeg", "-y", "-v", "error", "-i", absIn, "-vf", "select='eq(n\\,0)'", "-frames:v", "1", tmpOut],
			45_000,
		);
		if (!fallback.ok || !existsSync(tmpOut)) {
			try {
				if (existsSync(tmpOut)) unlinkSync(tmpOut);
			} catch (err) {
				void err;
			}
			return { ok: false, error: primary.stderr.trim() || fallback.stderr.trim() || "Failed to extract last frame" };
		}
	}
	renameSync(tmpOut, absOut);
	return { ok: true, outputPath: absOut };
}

export function computeClipTimings(
	clips: AssembleClipInput[],
	infos: VideoStreamInfo[],
	fadeSec: number,
): { timings: ComputedClipTiming[]; useTransitions: boolean; effectiveDurations: number[]; trimWindows: Array<{ start: number; end: number }> } {
	const trimWindows: Array<{ start: number; end: number }> = [];
	const effectiveDurations: number[] = [];
	for (let i = 0; i < clips.length; i++) {
		const c = clips[i]!;
		const rawDur = Math.max(0.4, infos[i]!.durationSec || 4);
		const head = Math.max(0, Math.min(c.trimHeadSec ?? 0, rawDur * 0.2));
		const tail = Math.max(0, Math.min(c.trimTailSec ?? 0, rawDur * 0.2));
		const trimDur = Math.max(0.4, rawDur - head - tail);
		const speedFactor = c.speedEffect === "slow_mo_80" ? 1.25 : 1.0;
		trimWindows.push({ start: head, end: head + trimDur });
		effectiveDurations.push(trimDur * speedFactor);
	}

	const useTransitions =
		clips.length > 1 &&
		fadeSec > 0 &&
		clips.slice(1).some(c => xfadeNameForTransition(c.transition) !== null) &&
		effectiveDurations.every(d => d > fadeSec * 2.1);

	const timings: ComputedClipTiming[] = [];
	let cursor = 0;
	for (let i = 0; i < clips.length; i++) {
		const dur = effectiveDurations[i]!;
		if (i > 0 && useTransitions) {
			const overlap = xfadeNameForTransition(clips[i]!.transition) ? fadeSec : 0;
			cursor = Math.max(0, cursor - overlap);
		}
		timings.push({ index: i, startSec: Number(cursor.toFixed(3)), durationSec: Number(dur.toFixed(3)) });
		cursor += dur;
	}

	return { timings, useTransitions, effectiveDurations, trimWindows };
}

export function assembleStoryClips(opts: {
	clips: AssembleClipInput[];
	outputPath: string;
	aspect?: "16:9" | "9:16";
	fadeSec?: number;
	targetFps?: number;
	colorGrade?: ColorGradePreset;
	cinemaBars?: boolean;
	overlays?: TimedOverlayImage[];
	kineticOverlays?: TimedKineticOverlay[];
	voiceTracks?: TimedVoiceTrack[];
	sfxEvents?: TimedSfxEvent[];
	bgmPath?: string;
	bgmVolume?: number;
	duckBgm?: boolean;
	normalizeAudio?: boolean;
}): AssembleClipsResult {
	if (opts.clips.length === 0) {
		return { ok: false, error: "At least one clip is required to assemble" };
	}
	const resolvedClips = opts.clips.map(c => ({ ...c, path: resolve(c.path) }));
	for (const c of resolvedClips) {
		if (!existsSync(c.path)) return { ok: false, error: `Clip not found: ${c.path}` };
	}
	let infos: VideoStreamInfo[];
	try {
		infos = resolvedClips.map(c => probeVideoStream(c.path));
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}

	const firstInfo = infos[0]!;
	const targetW = opts.aspect === "9:16" ? 720 : opts.aspect === "16:9" ? 1280 : firstInfo.width;
	const targetH = opts.aspect === "9:16" ? 1280 : opts.aspect === "16:9" ? 720 : firstInfo.height;
	const fadeSec = Math.max(0, Math.min(1.5, opts.fadeSec ?? 0.35));
	const { timings, useTransitions, effectiveDurations, trimWindows } = computeClipTimings(resolvedClips, infos, fadeSec);

	const hasBgm = Boolean(opts.bgmPath && existsSync(resolve(opts.bgmPath)));
	const bgmAbs = hasBgm ? resolve(opts.bgmPath!) : "";
	const bgmVol = Math.max(0.02, Math.min(1, opts.bgmVolume ?? 0.16));
	const validOverlays = (opts.overlays ?? [])
		.map(o => ({ ...o, imagePath: resolve(o.imagePath) }))
		.filter(o => existsSync(o.imagePath) && o.endSec > o.startSec + 0.1);
	const validKinetic = (opts.kineticOverlays ?? [])
		.map(o => ({ ...o, videoPath: resolve(o.videoPath) }))
		.filter(o => existsSync(o.videoPath) && o.endSec > o.startSec + 0.1);
	const validVoices = (opts.voiceTracks ?? [])
		.map(v => ({ ...v, audioPath: resolve(v.audioPath) }))
		.filter(v => existsSync(v.audioPath) && v.durationSec > 0.05);
	const validSfx = (opts.sfxEvents ?? [])
		.map(s => ({ ...s, path: resolve(s.path) }))
		.filter(s => existsSync(s.path) && s.atSec >= 0);

	const inputs: string[] = [];
	for (const c of resolvedClips) inputs.push("-i", c.path);
	const bgmIdx = hasBgm ? resolvedClips.length : -1;
	if (hasBgm) inputs.push("-stream_loop", "-1", "-i", bgmAbs);
	const overlayStartIdx = resolvedClips.length + (hasBgm ? 1 : 0);
	for (const ov of validOverlays) {
		const dur = Math.max(0.2, ov.endSec - ov.startSec);
		inputs.push("-loop", "1", "-t", dur.toFixed(3), "-i", ov.imagePath);
	}
	const kineticStartIdx = overlayStartIdx + validOverlays.length;
	for (const ko of validKinetic) inputs.push("-i", ko.videoPath);
	const voiceStartIdx = kineticStartIdx + validKinetic.length;
	for (const vo of validVoices) inputs.push("-i", vo.audioPath);
	const sfxStartIdx = voiceStartIdx + validVoices.length;
	for (const sfx of validSfx) inputs.push("-i", sfx.path);

	const targetFps = Math.max(12, Math.min(30, Math.round(opts.targetFps ?? 30)));
	const filters: string[] = [];
	const n = resolvedClips.length;
	for (let i = 0; i < n; i++) {
		const info = infos[i]!;
		const c = resolvedClips[i]!;
		const win = trimWindows[i]!;
		const dur = effectiveDurations[i]!;
		const speedV = c.speedEffect === "slow_mo_80" ? ",setpts=1.25*PTS" : "";
		const speedA = c.speedEffect === "slow_mo_80" ? ",atempo=0.8" : "";
		const bOff = typeof c.brightnessOffset === "number" && Math.abs(c.brightnessOffset) >= 0.005 ? c.brightnessOffset : 0;
		const sMul = typeof c.saturationMultiplier === "number" && Math.abs(c.saturationMultiplier - 1) >= 0.01 ? c.saturationMultiplier : 1;
		const matchEq = bOff !== 0 || sMul !== 1 ? `,eq=brightness=${bOff.toFixed(3)}:saturation=${sMul.toFixed(3)}` : "";
		filters.push(
			`[${i}:v]trim=start=${win.start.toFixed(3)}:end=${win.end.toFixed(3)},setpts=PTS-STARTPTS${speedV},scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${targetFps},settb=1/${targetFps}${matchEq},format=yuv420p[v${i}]`,
		);
		if (info.hasAudio) {
			filters.push(
				`[${i}:a]atrim=start=${win.start.toFixed(3)}:end=${win.end.toFixed(3)},asetpts=PTS-STARTPTS${speedA},aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${i}]`,
			);
		} else {
			filters.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${dur.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`);
		}
	}

	let vOut = "[v0]";
	let aOut = "[a0]";
	if (n > 1 && !useTransitions) {
		const pairs = Array.from({ length: n }, (_, i) => `[v${i}][a${i}]`).join("");
		filters.push(`${pairs}concat=n=${n}:v=1:a=1[vcat][acat]`);
		vOut = "[vcat]";
		aOut = "[acat]";
	} else if (n > 1 && useTransitions) {
		let curV = "v0";
		let curA = "a0";
		let offset = effectiveDurations[0]!;
		for (let i = 1; i < n; i++) {
			const xf = xfadeNameForTransition(resolvedClips[i]!.transition);
			const nextV = i === n - 1 ? "vcat" : `vx${i}`;
			const nextA = i === n - 1 ? "acat" : `ax${i}`;
			if (xf) {
				const clipFade = Math.max(fadeSec, Number((2 / targetFps).toFixed(3)));
				const startOffset = Math.max(0, offset - clipFade);
				filters.push(`[${curV}][v${i}]xfade=transition=${xf}:duration=${clipFade.toFixed(3)}:offset=${startOffset.toFixed(3)},settb=1/${targetFps}[${nextV}]`);
				filters.push(`[${curA}][a${i}]acrossfade=d=${clipFade.toFixed(3)}:c1=tri:c2=tri[${nextA}]`);
				offset = startOffset + effectiveDurations[i]!;
			} else {
				filters.push(`[${curV}][v${i}]concat=n=2:v=1:a=0,fps=${targetFps},settb=1/${targetFps}[${nextV}]`);
				filters.push(`[${curA}][a${i}]concat=n=2:v=0:a=1[${nextA}]`);
				offset += effectiveDurations[i]!;
			}
			curV = nextV;
			curA = nextA;
		}
		vOut = "[vcat]";
		aOut = "[acat]";
	}

	const postVideoChains: string[] = [];
	if (opts.colorGrade) postVideoChains.push(colorGradeFilter(opts.colorGrade));
	if (opts.cinemaBars) {
		const bars = cinemaBarsFilter(targetW, targetH);
		if (bars) postVideoChains.push(bars);
	}
	if (postVideoChains.length > 0) {
		filters.push(`${vOut}${postVideoChains.join(",")},format=yuv420p[vgrade]`);
		vOut = "[vgrade]";
	}

	for (let k = 0; k < validOverlays.length; k++) {
		const ov = validOverlays[k]!;
		const inIdx = overlayStartIdx + k;
		const dur = Math.max(0.2, ov.endSec - ov.startSec);
		const fin = Math.min(ov.fadeInSec ?? 0.14, dur * 0.3);
		const fout = Math.min(ov.fadeOutSec ?? 0.16, dur * 0.3);
		const foutStart = Math.max(0, dur - fout);
		filters.push(
			`[${inIdx}:v]format=rgba,fade=t=in:st=0:d=${fin.toFixed(3)}:alpha=1,fade=t=out:st=${foutStart.toFixed(3)}:d=${fout.toFixed(3)}:alpha=1,setpts=PTS+${ov.startSec.toFixed(3)}/TB[ov${k}]`,
		);
		const nextV = `vov${k}`;
		filters.push(
			`${vOut}[ov${k}]overlay=0:0:eof_action=pass:enable='between(t,${ov.startSec.toFixed(3)},${ov.endSec.toFixed(3)})'[${nextV}]`,
		);
		vOut = `[${nextV}]`;
	}

	for (let k = 0; k < validKinetic.length; k++) {
		const ko = validKinetic[k]!;
		const inIdx = kineticStartIdx + k;
		filters.push(`[${inIdx}:v]format=rgba,setpts=PTS+${ko.startSec.toFixed(3)}/TB[kov${k}]`);
		const nextV = `vkov${k}`;
		filters.push(
			`${vOut}[kov${k}]overlay=x=${Math.round(ko.x)}:y=${Math.round(ko.y)}:eof_action=pass:enable='between(t,${ko.startSec.toFixed(3)},${ko.endSec.toFixed(3)})'[${nextV}]`,
		);
		vOut = `[${nextV}]`;
	}

	const lastTiming = timings[timings.length - 1]!;
	const estTotalDur = Math.max(0.5, lastTiming.startSec + lastTiming.durationSec);

	const audioMixInputs: string[] = [];
	if (validVoices.length > 0) {
		filters.push(`${aOut}volume=0.28[amb]`);
		audioMixInputs.push("[amb]");
	} else {
		audioMixInputs.push(aOut);
	}

	let hasVocalBus = false;
	if (validVoices.length > 0) {
		hasVocalBus = true;
		const voLabels: string[] = [];
		for (let i = 0; i < validVoices.length; i++) {
			const vo = validVoices[i]!;
			const inIdx = voiceStartIdx + i;
			const delayMs = Math.max(0, Math.round(vo.startSec * 1000));
			filters.push(
				`[${inIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,highpass=f=85,acompressor=threshold=-18dB:ratio=3:attack=8:release=120,adelay=${delayMs}|${delayMs},apad=whole_dur=${estTotalDur.toFixed(3)},atrim=duration=${estTotalDur.toFixed(3)}[vo${i}]`,
			);
			voLabels.push(`[vo${i}]`);
		}
		if (voLabels.length === 1) {
			filters.push(`${voLabels[0]}acopy[vobus]`);
		} else {
			filters.push(`${voLabels.join("")}amix=inputs=${voLabels.length}:duration=longest:normalize=0[vobus]`);
		}
		if (hasBgm && opts.duckBgm !== false) {
			filters.push(`[vobus]asplit=2[vomain][vosc]`);
			audioMixInputs.push("[vomain]");
		} else {
			audioMixInputs.push("[vobus]");
		}
	}

	if (validSfx.length > 0) {
		const sfxLabels: string[] = [];
		for (let i = 0; i < validSfx.length; i++) {
			const sfx = validSfx[i]!;
			const inIdx = sfxStartIdx + i;
			const delayMs = Math.max(0, Math.round(sfx.atSec * 1000));
			const vol = Math.max(0.05, Math.min(1.0, sfx.volume ?? 0.42));
			filters.push(
				`[${inIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=${vol.toFixed(2)},adelay=${delayMs}|${delayMs},apad=whole_dur=${estTotalDur.toFixed(3)},atrim=duration=${estTotalDur.toFixed(3)}[sfx${i}]`,
			);
			sfxLabels.push(`[sfx${i}]`);
		}
		if (sfxLabels.length === 1) {
			audioMixInputs.push(sfxLabels[0]!);
		} else {
			filters.push(`${sfxLabels.join("")}amix=inputs=${sfxLabels.length}:duration=longest:normalize=0[sfxbus]`);
			audioMixInputs.push("[sfxbus]");
		}
	}

	if (hasBgm && bgmIdx >= 0) {
		filters.push(
			`[${bgmIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=duration=${estTotalDur.toFixed(3)},volume=${bgmVol.toFixed(2)}[bgmraw]`,
		);
		if (hasVocalBus && opts.duckBgm !== false) {
			filters.push(`[bgmraw][vosc]sidechaincompress=threshold=0.025:ratio=6:attack=25:release=320:makeup=1[bgmduck]`);
			audioMixInputs.push("[bgmduck]");
		} else {
			audioMixInputs.push("[bgmraw]");
		}
	}

	if (audioMixInputs.length > 1) {
		filters.push(`${audioMixInputs.join("")}amix=inputs=${audioMixInputs.length}:duration=first:dropout_transition=2:normalize=0[amix]`);
		aOut = "[amix]";
	} else {
		aOut = audioMixInputs[0]!;
	}

	const tailFadeStart = Math.max(0, estTotalDur - 0.35);
	filters.push(`${aOut}afade=t=in:st=0:d=0.15,afade=t=out:st=${tailFadeStart.toFixed(3)}:d=0.35[afaded]`);
	aOut = "[afaded]";

	const hasAnyRealAudio = hasBgm || validVoices.length > 0 || validSfx.length > 0 || infos.some(i => i.hasAudio);
	if (opts.normalizeAudio && hasAnyRealAudio) {
		filters.push(`${aOut}loudnorm=I=-14:TP=-1.0:LRA=9[anorm]`);
		aOut = "[anorm]";
	}

	const absOut = resolve(opts.outputPath);
	mkdirSync(dirname(absOut), { recursive: true });
	const tmpOut = `${absOut}.${process.pid}.${Date.now()}.tmp.mp4`;
	const cmd = [
		"ffmpeg",
		"-y",
		"-v",
		"error",
		...inputs,
		"-filter_complex",
		filters.join(";"),
		"-map",
		vOut,
		"-map",
		aOut,
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-crf",
		"19",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-b:a",
		"192k",
		"-movflags",
		"+faststart",
		tmpOut,
	];

	const run = runFfmpegSync(cmd, 300_000);
	if (!run.ok || !existsSync(tmpOut)) {
		try {
			if (existsSync(tmpOut)) unlinkSync(tmpOut);
		} catch (err) {
			void err;
		}
		return { ok: false, error: `ffmpeg assemble failed: ${run.stderr.trim() || `exit ${run.exitCode}`}` };
	}

	renameSync(tmpOut, absOut);
	let finalDur = estTotalDur;
	try {
		finalDur = probeVideoStream(absOut).durationSec || finalDur;
	} catch (err) {
		void err;
	}
	return {
		ok: true,
		outputPath: absOut,
		clipCount: n,
		durationSec: Math.round(finalDur * 100) / 100,
		usedTransitions: useTransitions,
		overlayCount: validOverlays.length + validKinetic.length,
		timings,
	};
}
