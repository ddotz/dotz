import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ColorGradePreset, CommercialTransition } from "./cinema-spec.ts";
import type { ClipQualityMetrics } from "./storyboard.ts";

export function colorGradeFilter(preset: ColorGradePreset = "cinematic_film"): string {
	switch (preset) {
	case "warm_editorial":
		return "eq=contrast=1.05:saturation=1.04:brightness=0.02,colorbalance=rm=0.03:gm=0.01:bm=-0.02:rh=0.05:gh=0.02:bh=-0.03,unsharp=5:5:0.35:3:3:0.0,vignette=PI/7";
	case "clean_commercial":
		return "eq=contrast=1.06:saturation=1.08:brightness=0.02,unsharp=5:5:0.55:3:3:0.0";
	case "moody_noir":
		return "eq=contrast=1.14:saturation=0.86:brightness=-0.03,colorbalance=rs=-0.05:gs=-0.01:bs=0.06:rh=0.02:gh=0.0:bh=0.03,vignette=PI/4.5,noise=alls=5:allf=t+u";
	case "pastel_soft":
		return "eq=contrast=0.97:saturation=0.94:brightness=0.03:gamma=1.04,colorbalance=rh=0.03:gh=0.02:bh=0.01";
	case "vibrant_pop":
		return "eq=contrast=1.09:saturation=1.16:brightness=0.02,unsharp=5:5:0.5:3:3:0.0";
	case "cinematic_film":
	default:
		return "eq=contrast=1.08:saturation=1.06:brightness=0.01,colorbalance=rs=-0.03:gs=0.0:bs=0.04:rh=0.04:gh=0.02:bh=-0.03,unsharp=5:5:0.45:3:3:0.0,vignette=PI/6,noise=alls=4:allf=t+u";
	}
}

export function cinemaBarsFilter(width: number, height: number): string {
	if (width <= height) return "";
	const barH = Math.max(24, Math.round((height - width / 2.39) / 2));
	if (barH <= 0 || barH * 2 >= height * 0.4) return "";
	return `drawbox=x=0:y=0:w=${width}:h=${barH}:color=black:t=fill,drawbox=x=0:y=${height - barH}:w=${width}:h=${barH}:color=black:t=fill`;
}

export function xfadeNameForTransition(transition?: CommercialTransition): string | null {
	switch (transition) {
	case "fade":
		return "fade";
	case "dissolve":
		return "dissolve";
	case "dip_black":
		return "fadeblack";
	case "dip_white":
		return "fadewhite";
	case "wipe_left":
		return "wipeleft";
	case "slide_left":
		return "slideleft";
	case "smooth_left":
		return "smoothleft";
	case "whip_blur":
		return "hblur";
	case "cut":
	case "match_frame":
	default:
		return null;
	}
}

export function verifyRenderedClip(videoPath: string): ClipQualityMetrics {
	const abs = resolve(videoPath);
	if (!existsSync(abs)) {
		return { passed: false, durationSec: 0, blackSec: 0, frozenSec: 0, warnings: [`File not found: ${abs}`] };
	}
	const probe = Bun.spawnSync(
		["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", abs],
		{ stdout: "pipe", stderr: "pipe", timeout: 15_000 },
	);
	const durationSec = Number((probe.stdout ? Buffer.from(probe.stdout).toString("utf8") : "").trim());
	if (probe.exitCode !== 0 || !Number.isFinite(durationSec) || durationSec <= 0) {
		return { passed: false, durationSec: 0, blackSec: 0, frozenSec: 0, warnings: ["Corrupt or unreadable video stream"] };
	}

	const scan = Bun.spawnSync(
		[
			"ffmpeg",
			"-hide_banner",
			"-i",
			abs,
			"-vf",
			"blackdetect=d=0.3:pix_th=0.08,freezedetect=n=-55dB:d=0.6",
			"-f",
			"null",
			"-",
		],
		{ stdout: "pipe", stderr: "pipe", timeout: 30_000 },
	);
	const stderr = scan.stderr ? Buffer.from(scan.stderr).toString("utf8") : "";
	let blackSec = 0;
	for (const m of stderr.matchAll(/black_duration:([0-9.]+)/g)) {
		const v = Number(m[1]);
		if (Number.isFinite(v)) blackSec += v;
	}
	let frozenSec = 0;
	for (const m of stderr.matchAll(/freeze_duration:\s*([0-9.]+)/g)) {
		const v = Number(m[1]);
		if (Number.isFinite(v)) frozenSec += v;
	}

	const warnings: string[] = [];
	if (durationSec < 1.2) warnings.push(`클립 길이가 너무 짧아요 (${durationSec.toFixed(2)}초)`);
	if (blackSec > durationSec * 0.25) warnings.push(`검은 화면 구간이 과도해요 (${blackSec.toFixed(2)}초)`);
	if (frozenSec > durationSec * 0.5) warnings.push(`정지(프리즈) 구간이 길어요 (${frozenSec.toFixed(2)}초)`);

	return {
		passed: warnings.length === 0,
		durationSec: Math.round(durationSec * 100) / 100,
		blackSec: Math.round(blackSec * 100) / 100,
		frozenSec: Math.round(frozenSec * 100) / 100,
		warnings,
	};
}
