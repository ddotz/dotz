import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildExtraPath, runMediaCommand } from "./store.ts";

export type FxPresetId =
	| "clean_motion"
	| "cinema_warm"
	| "anime_pop"
	| "neon_cyber"
	| "vintage_16mm"
	| "editorial_clean";

export type FxTransitionId =
	| "cut"
	| "fade"
	| "dissolve"
	| "wipeleft"
	| "wiperight"
	| "slideleft"
	| "slideright"
	| "smoothleft"
	| "smoothright"
	| "zoomin"
	| "circleopen";

export type FxPresetSpec = {
	id: FxPresetId;
	nameKo: string;
	description: string;
	gradeFilters: string[];
	defaults: {
		grain: number;
		vignette: number;
		bloom: number;
		chromatic: number;
	};
};

export const FX_PRESETS: readonly FxPresetSpec[] = [
	{
		id: "clean_motion",
		nameKo: "클린 모션",
		description: "선명한 대비·미세 샤프닝·깔끔한 모션그래픽 마감",
		gradeFilters: ["eq=contrast=1.04:saturation=1.05:brightness=0.01", "unsharp=5:5:0.4:5:5:0.0"],
		defaults: { grain: 0, vignette: 0.08, bloom: 0, chromatic: 0 },
	},
	{
		id: "cinema_warm",
		nameKo: "시네마 웜",
		description: "따뜻한 하이라이트·틸 섀도우·은은한 필름 그레인·비네팅",
		gradeFilters: [
			"colorbalance=rs=0.04:gs=0.01:bs=-0.04:rm=0.03:gm=0.01:bm=-0.02:rh=0.05:gh=0.02:bh=-0.03",
			"eq=contrast=1.08:saturation=1.06:gamma=0.97",
		],
		defaults: { grain: 0.22, vignette: 0.35, bloom: 0.18, chromatic: 0 },
	},
	{
		id: "anime_pop",
		nameKo: "애니 팝",
		description: "채도·하이라이트 블룸·선명한 윤곽 강조",
		gradeFilters: ["eq=contrast=1.09:saturation=1.22:brightness=0.015", "unsharp=5:5:0.55:5:5:0.0"],
		defaults: { grain: 0.05, vignette: 0.12, bloom: 0.28, chromatic: 0.08 },
	},
	{
		id: "neon_cyber",
		nameKo: "네온 사이버",
		description: "고대비 시안·마젠타 글로우·색수차·야간 네온 톤",
		gradeFilters: [
			"colorbalance=rs=-0.04:gs=0.01:bs=0.08:rm=0.02:gm=-0.02:bm=0.06:rh=0.08:gh=-0.02:bh=0.05",
			"eq=contrast=1.14:saturation=1.24:brightness=-0.02",
		],
		defaults: { grain: 0.15, vignette: 0.4, bloom: 0.4, chromatic: 0.32 },
	},
	{
		id: "vintage_16mm",
		nameKo: "빈티지 16mm",
		description: "따뜻한 필름 감마·입자 그레인·부드러운 색수차·비네팅",
		gradeFilters: [
			"colorbalance=rs=0.06:gs=0.03:bs=-0.05:rm=0.03:gm=0.02:bm=-0.04:rh=0.07:gh=0.04:bh=-0.05",
			"eq=contrast=0.96:saturation=0.86:brightness=0.02:gamma=1.04",
		],
		defaults: { grain: 0.45, vignette: 0.48, bloom: 0.22, chromatic: 0.18 },
	},
	{
		id: "editorial_clean",
		nameKo: "에디토리얼 클린",
		description: "절제된 채도·차분한 다큐/매거진 톤·가벼운 비네팅",
		gradeFilters: [
			"colorbalance=rs=-0.01:gs=0.0:bs=0.01:rh=0.01:gh=0.01:bh=0.0",
			"eq=contrast=1.06:saturation=0.94",
			"unsharp=5:5:0.35:5:5:0.0",
		],
		defaults: { grain: 0.1, vignette: 0.18, bloom: 0, chromatic: 0 },
	},
];

export const FX_TRANSITIONS: readonly FxTransitionId[] = [
	"cut",
	"fade",
	"dissolve",
	"wipeleft",
	"wiperight",
	"slideleft",
	"slideright",
	"smoothleft",
	"smoothright",
	"zoomin",
	"circleopen",
];

export function isFxPreset(v: string | undefined): v is FxPresetId {
	return Boolean(v && FX_PRESETS.some(p => p.id === v));
}

export function isFxTransition(v: string | undefined): v is FxTransitionId {
	return Boolean(v && FX_TRANSITIONS.includes(v as FxTransitionId));
}

function getFxPresetSpec(id: FxPresetId): FxPresetSpec {
	return FX_PRESETS.find(p => p.id === id)!;
}

type ClipProbe = {
	path: string;
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	hasAudio: boolean;
};

function parseFpsFraction(raw: unknown): number {
	if (typeof raw !== "string" || !raw.includes("/")) return Number(raw) || 30;
	const [nStr, dStr] = raw.split("/");
	const n = Number(nStr);
	const d = Number(dStr);
	if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return 30;
	const fps = n / d;
	return fps > 0 && fps <= 240 ? Number(fps.toFixed(3)) : 30;
}

async function probeClip(filePath: string): Promise<ClipProbe> {
	const res = await runMediaCommand(
		["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
		{ timeoutMs: 25_000 },
	);
	if (res.exitCode !== 0) {
		throw new Error(`ffprobe 실패(${filePath}): ${res.stderr.trim() || `exit ${res.exitCode}`}`);
	}
	const parsed = JSON.parse(res.stdout) as { streams?: Record<string, unknown>[]; format?: Record<string, unknown> };
	const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
	const video = streams.find(s => s.codec_type === "video" && !(s.disposition as Record<string, unknown> | undefined)?.attached_pic);
	if (!video) throw new Error(`비디오 스트림을 찾을 수 없어요: ${filePath}`);
	const audio = streams.find(s => s.codec_type === "audio");
	const fmtDur = Number(parsed.format?.duration ?? 0);
	const vDur = Number(video.duration ?? 0);
	const durationSec = Number((Number.isFinite(vDur) && vDur > 0 ? vDur : fmtDur).toFixed(3));
	const width = Math.max(2, Math.floor(Number(video.width ?? 0) / 2) * 2);
	const height = Math.max(2, Math.floor(Number(video.height ?? 0) / 2) * 2);
	return {
		path: filePath,
		width,
		height,
		fps: parseFpsFraction(video.avg_frame_rate ?? video.r_frame_rate),
		durationSec: Math.max(0.05, durationSec),
		hasAudio: Boolean(audio),
	};
}

function assertUnitRange(val: number | undefined, name: string): number | undefined {
	if (val === undefined) return undefined;
	if (!Number.isFinite(val) || val < 0 || val > 1) {
		throw new Error(`유효하지 않은 --${name} 값이에요: ${val} (0..1)`);
	}
	return val;
}

function escapeFilterPath(p: string): string {
	return p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

export type FxFinishOptions = {
	outPath: string;
	preset?: FxPresetId;
	grain?: number;
	vignette?: number;
	bloom?: number;
	chromatic?: number;
	shakeAt?: number[];
	fadeInSec?: number;
	fadeOutSec?: number;
	lutPath?: string;
	crf?: number;
};

export type FxFinishResult = {
	ok: true;
	inPath: string;
	outPath: string;
	preset: FxPresetId;
	applied: {
		grain: number;
		vignette: number;
		bloom: number;
		chromatic: number;
		shakeAt: number[];
		fadeInSec: number;
		fadeOutSec: number;
		lut: string | null;
		crf: number;
	};
	audioMode: "copy" | "aac" | "none";
};

export function parseShakeAtList(raw: string | undefined): number[] {
	if (!raw || !raw.trim()) return [];
	const vals = raw
		.split(",")
		.map(s => Number(s.trim()))
		.filter(n => Number.isFinite(n) && n >= 0);
	if (vals.length === 0) throw new Error(`유효하지 않은 --shake-at 값이에요: "${raw}" (초 단위 쉼표 구분)`);
	return vals;
}

export async function runFxFinish(inPath: string, opts: FxFinishOptions): Promise<FxFinishResult> {
	const absIn = resolve(inPath);
	if (!existsSync(absIn)) throw new Error(`입력 영상 파일을 찾을 수 없어요: ${absIn}`);
	if (!opts.outPath?.trim()) throw new Error("fx finish requires --out <out.mp4>");
	const absOut = resolve(opts.outPath);

	const presetId: FxPresetId = opts.preset ?? "clean_motion";
	if (!isFxPreset(presetId)) {
		throw new Error(`지원하지 않는 fx preset이에요: "${presetId}" (${FX_PRESETS.map(p => p.id).join(" | ")})`);
	}
	const spec = getFxPresetSpec(presetId);

	const grain = assertUnitRange(opts.grain, "grain") ?? spec.defaults.grain;
	const vignette = assertUnitRange(opts.vignette, "vignette") ?? spec.defaults.vignette;
	const bloom = assertUnitRange(opts.bloom, "bloom") ?? spec.defaults.bloom;
	const chromatic = assertUnitRange(opts.chromatic, "chromatic") ?? spec.defaults.chromatic;
	const shakeAt = (opts.shakeAt ?? []).filter(t => Number.isFinite(t) && t >= 0);
	const fadeInSec = opts.fadeInSec ?? 0;
	const fadeOutSec = opts.fadeOutSec ?? 0;
	if (!Number.isFinite(fadeInSec) || fadeInSec < 0) throw new Error(`유효하지 않은 --fade-in 값이에요: ${fadeInSec}`);
	if (!Number.isFinite(fadeOutSec) || fadeOutSec < 0) throw new Error(`유효하지 않은 --fade-out 값이에요: ${fadeOutSec}`);
	const crf = opts.crf ?? 18;
	if (!Number.isFinite(crf) || crf < 0 || crf > 51) throw new Error(`유효하지 않은 --crf 값이에요: ${crf} (0..51)`);

	const lutPath = opts.lutPath ? resolve(opts.lutPath) : undefined;
	if (lutPath && !existsSync(lutPath)) throw new Error(`LUT 파일을 찾을 수 없어요: ${lutPath}`);

	const extraPath = buildExtraPath();
	if (!Bun.which("ffmpeg", { PATH: extraPath }) || !Bun.which("ffprobe", { PATH: extraPath })) {
		throw new Error("ffmpeg/ffprobe를 찾을 수 없어요 (brew install ffmpeg)");
	}

	const clip = await probeClip(absIn);
	const graphParts: string[] = [];
	let cur = "[0:v]";
	let stepIdx = 0;
	const nextLabel = () => `[v${++stepIdx}]`;

	const preChain: string[] = [];
	if (lutPath) preChain.push(`lut3d=file='${escapeFilterPath(lutPath)}'`);
	preChain.push(...spec.gradeFilters);
	if (preChain.length > 0) {
		const out = nextLabel();
		graphParts.push(`${cur}${preChain.join(",")}${out}`);
		cur = out;
	}

	if (bloom > 0) {
		const halfW = Math.max(2, Math.floor(clip.width / 4) * 2);
		const halfH = Math.max(2, Math.floor(clip.height / 4) * 2);
		const sigma = (3 + bloom * 7).toFixed(2);
		const opacity = (0.14 + bloom * 0.34).toFixed(3);
		const out = nextLabel();
		graphParts.push(
			`${cur}split[b_main][b_src];` +
				`[b_src]eq=brightness=-0.32:contrast=2.2,scale=${halfW}:${halfH}:flags=fast_bilinear,format=rgb24,gblur=sigma=${sigma},scale=${clip.width}:${clip.height}:flags=bilinear[b_glow];` +
				`[b_main]format=rgb24[b_rgb];` +
				`[b_rgb][b_glow]blend=all_mode=screen:all_opacity=${opacity},format=yuv420p${out}`,
		);
		cur = out;
	}

	if (chromatic > 0) {
		const shiftPx = Math.max(1, Math.round(chromatic * 6));
		const out = nextLabel();
		graphParts.push(`${cur}format=rgba,rgbashift=rh=${shiftPx}:bh=${-shiftPx}:edge=smear,format=yuv420p${out}`);
		cur = out;
	}

	const postChain: string[] = [];
	if (grain > 0) {
		const strength = Math.max(1, Math.round(grain * 18));
		postChain.push(`noise=alls=${strength}:allf=t+u`);
	}
	if (vignette > 0) {
		const divisor = (5.5 - vignette * 2.4).toFixed(3);
		postChain.push(`vignette=angle=PI/${divisor}`);
	}
	if (shakeAt.length > 0) {
		const cropW = Math.max(2, Math.floor((clip.width * 0.94) / 2) * 2);
		const cropH = Math.max(2, Math.floor((clip.height * 0.94) / 2) * 2);
		const maxX = Math.max(2, Math.floor((clip.width - cropW) * 0.44));
		const maxY = Math.max(2, Math.floor((clip.height - cropH) * 0.44));
		const dxTerms = shakeAt.map(
			ts => `between(t\\,${ts.toFixed(3)}\\,${(ts + 0.35).toFixed(3)})*exp(-11*(t-${ts.toFixed(3)}))*sin(52*(t-${ts.toFixed(3)}))*${maxX}`,
		);
		const dyTerms = shakeAt.map(
			ts => `between(t\\,${ts.toFixed(3)}\\,${(ts + 0.35).toFixed(3)})*exp(-11*(t-${ts.toFixed(3)}))*cos(67*(t-${ts.toFixed(3)}))*${maxY}`,
		);
		postChain.push(
			`crop=w=${cropW}:h=${cropH}:x='clip((iw-ow)/2+${dxTerms.join("+")}\\,0\\,iw-ow)':y='clip((ih-oh)/2+${dyTerms.join("+")}\\,0\\,ih-oh)'`,
			`scale=${clip.width}:${clip.height}:flags=lanczos`,
		);
	}
	if (fadeInSec > 0) {
		postChain.push(`fade=t=in:st=0:d=${fadeInSec.toFixed(3)}`);
	}
	if (fadeOutSec > 0) {
		const start = Math.max(0, clip.durationSec - fadeOutSec);
		postChain.push(`fade=t=out:st=${start.toFixed(3)}:d=${fadeOutSec.toFixed(3)}`);
	}
	postChain.push("format=yuv420p");

	const finalV = "[vout]";
	graphParts.push(`${cur}${postChain.join(",")}${finalV}`);

	let audioMode: "copy" | "aac" | "none" = "none";
	const audioArgs: string[] = [];
	if (clip.hasAudio) {
		if (fadeInSec > 0 || fadeOutSec > 0) {
			const aParts: string[] = [];
			if (fadeInSec > 0) aParts.push(`afade=t=in:st=0:d=${fadeInSec.toFixed(3)}`);
			if (fadeOutSec > 0) {
				const aStart = Math.max(0, clip.durationSec - fadeOutSec);
				aParts.push(`afade=t=out:st=${aStart.toFixed(3)}:d=${fadeOutSec.toFixed(3)}`);
			}
			graphParts.push(`[0:a]${aParts.join(",")}[aout]`);
			audioArgs.push("-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000");
			audioMode = "aac";
		} else {
			audioArgs.push("-map", "0:a:0", "-c:a", "copy");
			audioMode = "copy";
		}
	} else {
		audioArgs.push("-an");
	}

	mkdirSync(dirname(absOut), { recursive: true });
	const tmpOut = join(dirname(absOut), `.${Date.now()}.${process.pid}.fx-finish.tmp.mp4`);
	try {
		const cmd = [
			"ffmpeg",
			"-nostdin",
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-i",
			absIn,
			"-filter_complex",
			graphParts.join(";"),
			"-map",
			finalV,
			...audioArgs,
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-crf",
			String(crf),
			"-movflags",
			"+faststart",
			tmpOut,
		];
		const res = await runMediaCommand(cmd, { timeoutMs: 180_000 });
		if (res.exitCode !== 0) {
			throw new Error(`fx finish 실패: ${res.stderr.trim().slice(-400) || `exit ${res.exitCode}`}`);
		}
		renameSync(tmpOut, absOut);
		return {
			ok: true,
			inPath: absIn,
			outPath: absOut,
			preset: presetId,
			applied: {
				grain,
				vignette,
				bloom,
				chromatic,
				shakeAt,
				fadeInSec,
				fadeOutSec,
				lut: lutPath ?? null,
				crf,
			},
			audioMode,
		};
	} finally {
		rmSync(tmpOut, { force: true });
	}
}

export type FxConcatOptions = {
	outPath: string;
	transition?: FxTransitionId;
	transitionDurSec?: number;
	audioFadeSec?: number;
	jcutSec?: number;
	crf?: number;
};

export type FxConcatResult = {
	ok: true;
	outPath: string;
	clipCount: number;
	resolution: string;
	fps: number;
	transition: FxTransitionId;
	transitionDurSec: number;
	audioFadeSec: number;
	jcutSec: number;
	hasAudio: boolean;
	estimatedDurationSec: number;
};

export async function runFxConcat(clipPaths: readonly string[], opts: FxConcatOptions): Promise<FxConcatResult> {
	if (clipPaths.length < 2) {
		throw new Error("fx concat requires at least 2 input clips (<clip1.mp4> <clip2.mp4> [...])");
	}
	if (!opts.outPath?.trim()) throw new Error("fx concat requires --out <out.mp4>");
	const absOut = resolve(opts.outPath);
	const absClips = clipPaths.map(p => resolve(p));
	for (const p of absClips) {
		if (!existsSync(p)) throw new Error(`입력 클립을 찾을 수 없어요: ${p}`);
	}

	const transition: FxTransitionId = opts.transition ?? "cut";
	if (!isFxTransition(transition)) {
		throw new Error(`지원하지 않는 transition이에요: "${transition}" (${FX_TRANSITIONS.join(" | ")})`);
	}
	const reqTransDur = opts.transitionDurSec ?? 0.35;
	if (!Number.isFinite(reqTransDur) || reqTransDur < 0) {
		throw new Error(`유효하지 않은 --transition-dur 값이에요: ${reqTransDur}`);
	}
	const reqAudioFade = opts.audioFadeSec ?? 0.25;
	if (!Number.isFinite(reqAudioFade) || reqAudioFade < 0) {
		throw new Error(`유효하지 않은 --audio-fade 값이에요: ${reqAudioFade}`);
	}
	const jcutSec = opts.jcutSec ?? 0;
	if (!Number.isFinite(jcutSec) || jcutSec < 0) {
		throw new Error(`유효하지 않은 --jcut 값이에요: ${jcutSec}`);
	}
	const crf = opts.crf ?? 18;
	if (!Number.isFinite(crf) || crf < 0 || crf > 51) {
		throw new Error(`유효하지 않은 --crf 값이에요: ${crf} (0..51)`);
	}

	const extraPath = buildExtraPath();
	if (!Bun.which("ffmpeg", { PATH: extraPath }) || !Bun.which("ffprobe", { PATH: extraPath })) {
		throw new Error("ffmpeg/ffprobe를 찾을 수 없어요 (brew install ffmpeg)");
	}

	const clips: ClipProbe[] = [];
	for (const p of absClips) clips.push(await probeClip(p));

	const targetW = clips[0]!.width;
	const targetH = clips[0]!.height;
	const targetFps = clips[0]!.fps;
	const anyAudio = clips.some(c => c.hasAudio);
	const minClipDur = Math.min(...clips.map(c => c.durationSec));
	const tDur = transition === "cut" ? 0 : Math.min(reqTransDur, Number((minClipDur * 0.45).toFixed(3)));
	const effectiveJcut = Math.min(jcutSec, Number((minClipDur * 0.4).toFixed(3)));

	const inputs: string[] = [];
	const filters: string[] = [];

	for (let i = 0; i < clips.length; i++) {
		const c = clips[i]!;
		inputs.push("-i", c.path);
		filters.push(
			`[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black,fps=${targetFps},setsar=1,format=yuv420p,settb=AVTB,setpts=PTS-STARTPTS[v${i}]`,
		);
		if (anyAudio) {
			if (c.hasAudio) {
				filters.push(
					`[${i}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=0:${c.durationSec.toFixed(3)},apad=whole_dur=${c.durationSec.toFixed(3)},atrim=0:${c.durationSec.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`,
				);
			} else {
				filters.push(`anullsrc=r=48000:cl=stereo:d=${c.durationSec.toFixed(3)}[a${i}]`);
			}
		}
	}

	const vStarts: number[] = [0];
	let totalVideoDur = clips[0]!.durationSec;

	if (transition === "cut" || tDur <= 0) {
		for (let i = 1; i < clips.length; i++) {
			vStarts.push(Number(totalVideoDur.toFixed(3)));
			totalVideoDur += clips[i]!.durationSec;
		}
		const vConcatIn = clips.map((_, i) => `[v${i}]`).join("");
		filters.push(`${vConcatIn}concat=n=${clips.length}:v=1:a=0[vout]`);
	} else {
		let prevV = "[v0]";
		for (let i = 1; i < clips.length; i++) {
			const offset = Math.max(0, Number((totalVideoDur - tDur).toFixed(3)));
			vStarts.push(offset);
			const outLbl = i === clips.length - 1 ? "[vout]" : `[vx${i}]`;
			filters.push(`${prevV}[v${i}]xfade=transition=${transition}:duration=${tDur.toFixed(3)}:offset=${offset.toFixed(3)}${outLbl}`);
			prevV = outLbl;
			totalVideoDur = offset + clips[i]!.durationSec;
		}
	}
	totalVideoDur = Number(totalVideoDur.toFixed(3));

	if (anyAudio) {
		if (effectiveJcut > 0) {
			const fade = Math.min(reqAudioFade > 0 ? reqAudioFade : 0.15, effectiveJcut, 0.4);
			const aTracks: string[] = [];
			for (let i = 0; i < clips.length; i++) {
				const c = clips[i]!;
				const aStart = i === 0 ? 0 : Math.max(0, vStarts[i]! - effectiveJcut);
				const nextBoundary = i < clips.length - 1 ? Math.max(aStart + 0.05, vStarts[i + 1]! - effectiveJcut) : totalVideoDur;
				const clipWindow = Math.max(0.05, Math.min(c.durationSec, nextBoundary + (i < clips.length - 1 ? fade : 0) - aStart));
				const chain: string[] = [`[a${i}]atrim=0:${clipWindow.toFixed(3)}`, "asetpts=PTS-STARTPTS"];
				if (i > 0 && fade > 0.01) {
					chain.push(`afade=t=in:st=0:d=${Math.min(fade, clipWindow * 0.4).toFixed(3)}`);
				}
				if (i < clips.length - 1 && fade > 0.01) {
					const outSt = Math.max(0, clipWindow - fade);
					chain.push(`afade=t=out:st=${outSt.toFixed(3)}:d=${Math.min(fade, clipWindow * 0.4).toFixed(3)}`);
				}
				if (aStart > 0) {
					const ms = Math.round(aStart * 1000);
					chain.push(`adelay=${ms}|${ms}`);
				}
				const lbl = `[aj${i}]`;
				filters.push(`${chain.join(",")}${lbl}`);
				aTracks.push(lbl);
			}
			filters.push(
				`${aTracks.join("")}amix=inputs=${aTracks.length}:duration=longest:normalize=0,atrim=0:${totalVideoDur.toFixed(3)},asetpts=PTS-STARTPTS[aout]`,
			);
		} else if (transition === "cut" || tDur <= 0) {
			const edgeFade = Math.min(reqAudioFade * 0.5, minClipDur * 0.2);
			const shaped: string[] = [];
			for (let i = 0; i < clips.length; i++) {
				const c = clips[i]!;
				if (edgeFade > 0.01) {
					const chain: string[] = [`[a${i}]`];
					const parts: string[] = [];
					if (i > 0) parts.push(`afade=t=in:st=0:d=${edgeFade.toFixed(3)}`);
					if (i < clips.length - 1) parts.push(`afade=t=out:st=${Math.max(0, c.durationSec - edgeFade).toFixed(3)}:d=${edgeFade.toFixed(3)}`);
					const lbl = `[ac${i}]`;
					filters.push(`${chain[0]}${parts.join(",")}${lbl}`);
					shaped.push(lbl);
				} else {
					shaped.push(`[a${i}]`);
				}
			}
			filters.push(`${shaped.join("")}concat=n=${clips.length}:v=0:a=1[aout]`);
		} else {
			const aFade = Math.min(reqAudioFade > 0 ? reqAudioFade : tDur, tDur);
			const trimTail = Math.max(0, Number((tDur - aFade).toFixed(3)));
			const prepped: string[] = [];
			for (let i = 0; i < clips.length; i++) {
				if (trimTail > 0.005 && i < clips.length - 1) {
					const trimmedDur = Math.max(aFade + 0.05, clips[i]!.durationSec - trimTail);
					const lbl = `[at${i}]`;
					filters.push(`[a${i}]atrim=0:${trimmedDur.toFixed(3)},asetpts=PTS-STARTPTS${lbl}`);
					prepped.push(lbl);
				} else {
					prepped.push(`[a${i}]`);
				}
			}
			let prevA = prepped[0]!;
			for (let i = 1; i < clips.length; i++) {
				const outLbl = i === clips.length - 1 ? "[aout]" : `[ax${i}]`;
				filters.push(`${prevA}${prepped[i]!}acrossfade=d=${aFade.toFixed(3)}:c1=tri:c2=tri${outLbl}`);
				prevA = outLbl;
			}
		}
	}

	mkdirSync(dirname(absOut), { recursive: true });
	const tmpOut = join(dirname(absOut), `.${Date.now()}.${process.pid}.fx-concat.tmp.mp4`);
	try {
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
			"[vout]",
			...(anyAudio ? ["-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000"] : ["-an"]),
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-crf",
			String(crf),
			"-movflags",
			"+faststart",
			tmpOut,
		];
		const res = await runMediaCommand(cmd, { timeoutMs: 240_000 });
		if (res.exitCode !== 0) {
			throw new Error(`fx concat 실패: ${res.stderr.trim().slice(-400) || `exit ${res.exitCode}`}`);
		}
		renameSync(tmpOut, absOut);
		return {
			ok: true,
			outPath: absOut,
			clipCount: clips.length,
			resolution: `${targetW}x${targetH}`,
			fps: targetFps,
			transition,
			transitionDurSec: tDur,
			audioFadeSec: reqAudioFade,
			jcutSec: effectiveJcut,
			hasAudio: anyAudio,
			estimatedDurationSec: totalVideoDur,
		};
	} finally {
		rmSync(tmpOut, { force: true });
	}
}
