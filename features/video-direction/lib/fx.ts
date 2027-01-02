import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
	loadConcatBoundariesFromPlan,
	runFxConcat,
	type FxBoundarySpec,
	type FxBoundarySummary,
	type FxConcatOptions,
	type FxConcatResult,
	type SuggestedSfxCue,
} from "./fx-concat.ts";
import {
	assertUnitRange,
	escapeFilterPath,
	FX_KEN_BURNS_MODES,
	FX_LETTERBOX_MODES,
	FX_PRESETS,
	FX_TRANSITIONS,
	FX_TRANSITION_SPECS,
	getFxPresetSpec,
	getFxTransitionSpec,
	isFxKenBurnsMode,
	isFxLetterboxMode,
	isFxPreset,
	isFxTransition,
	probeClip,
	type ClipProbe,
	type FxKenBurnsMode,
	type FxLetterboxMode,
	type FxPresetId,
	type FxPresetSpec,
	type FxTransitionId,
	type FxTransitionSpec,
} from "./fx-specs.ts";
import { buildExtraPath, runMediaCommand } from "./store.ts";

export {
	FX_KEN_BURNS_MODES,
	FX_LETTERBOX_MODES,
	FX_PRESETS,
	FX_TRANSITIONS,
	FX_TRANSITION_SPECS,
	getFxTransitionSpec,
	isFxKenBurnsMode,
	isFxLetterboxMode,
	isFxPreset,
	isFxTransition,
	loadConcatBoundariesFromPlan,
	runFxConcat,
};
export type {
	FxBoundarySpec,
	FxBoundarySummary,
	FxConcatOptions,
	FxConcatResult,
	FxKenBurnsMode,
	FxLetterboxMode,
	FxPresetId,
	FxPresetSpec,
	FxTransitionId,
	FxTransitionSpec,
	SuggestedSfxCue,
};

export type FxFinishOptions = {
	outPath: string;
	preset?: FxPresetId;
	grain?: number;
	vignette?: number;
	bloom?: number;
	chromatic?: number;
	shakeAt?: number[];
	kenBurns?: FxKenBurnsMode;
	punchAt?: readonly number[];
	punchStrength?: number;
	punchDurSec?: number;
	scrimBottom?: number;
	letterbox?: FxLetterboxMode;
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
		kenBurns: FxKenBurnsMode;
		punchAt: number[];
		punchStrength: number;
		punchDurSec: number;
		scrimBottom: number;
		letterbox: FxLetterboxMode;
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

export function parsePunchAtList(raw: string | undefined): number[] {
	if (!raw || !raw.trim()) return [];
	const vals = raw
		.split(",")
		.map(s => Number(s.trim()))
		.filter(n => Number.isFinite(n) && n >= 0);
	if (vals.length === 0) throw new Error(`유효하지 않은 --punch-at 값이에요: "${raw}" (초 단위 쉼표 구분)`);
	return vals;
}

function buildMotionZoompanFilter(
	clip: ClipProbe,
	kenBurns: FxKenBurnsMode,
	punchAt: readonly number[],
	punchStrength: number,
	punchDurSec: number,
): string[] {
	if (kenBurns === "none" && punchAt.length === 0) return [];

	const maxDim = Math.max(clip.width, clip.height);
	const upScale = Math.max(1, Math.min(2, 3840 / Math.max(1, maxDim)));
	const upW = Math.max(clip.width, Math.floor((clip.width * upScale) / 2) * 2);
	const upH = Math.max(clip.height, Math.floor((clip.height * upScale) / 2) * 2);
	const totalFrames = Math.max(2, Math.round(clip.durationSec * clip.fps));
	const fpsStr = clip.fps.toFixed(3);
	const smoothU = `(0.5-0.5*cos(PI*min(1\\,on/${totalFrames})))`;

	let baseZ = "1";
	let xExpr = "iw/2-(iw/zoom/2)";
	let yExpr = "ih/2-(ih/zoom/2)";

	if (kenBurns === "slow_in") {
		baseZ = `1+0.04*${smoothU}`;
	} else if (kenBurns === "slow_out") {
		baseZ = `1.04-0.04*${smoothU}`;
	} else if (kenBurns === "drift_right") {
		baseZ = "1.04";
		xExpr = `(iw-iw/zoom)*${smoothU}`;
	} else if (kenBurns === "drift_left") {
		baseZ = "1.04";
		xExpr = `(iw-iw/zoom)*(1-${smoothU})`;
	} else if (kenBurns === "breathe") {
		const tExpr = `(on/${fpsStr})`;
		baseZ = `1.02+0.018*(0.78*sin(2*PI*${tExpr}/4.2)+0.22*sin(4*PI*${tExpr}/4.2-0.7854))`;
	}

	let zExpr = baseZ;
	if (punchAt.length > 0 && punchStrength > 0) {
		const d = punchDurSec.toFixed(3);
		const s = (punchStrength * 1.453).toFixed(4);
		const terms = punchAt.map(ts => {
			const t0 = ts.toFixed(3);
			const t1 = (ts + punchDurSec).toFixed(3);
			const uExpr = `clip((on/${fpsStr}-${t0})/${d}\\,0\\,1)`;
			return `between(on/${fpsStr}\\,${t0}\\,${t1})*${s}*sin(PI*pow(${uExpr}\\,0.55))*exp(-1.6*${uExpr})`;
		});
		zExpr = `${baseZ}+${terms.join("+")}`;
	}

	return [
		`fps=${fpsStr}`,
		`scale=${upW}:${upH}:flags=lanczos`,
		`zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=1:s=${clip.width}x${clip.height}:fps=${fpsStr}`,
		"setsar=1",
		"setpts=PTS-STARTPTS",
	];
}

function buildScrimBottomFilters(scrimBottom: number): string[] {
	if (scrimBottom <= 0) return [];
	const bands = 8;
	const targetMax = Math.min(0.85, scrimBottom * 0.72);
	const perBandAlpha = 1 - Math.pow(1 - targetMax, 1 / bands);
	const alphaStr = perBandAlpha.toFixed(4);
	const out: string[] = [];
	for (let k = 0; k < bands; k++) {
		const yFrac = 0.64 + 0.36 * (k / bands);
		const hFrac = 1 - yFrac;
		out.push(`drawbox=x=0:y=ih*${yFrac.toFixed(4)}:w=iw:h=ih*${hFrac.toFixed(4)}:color=black@${alphaStr}:t=fill`);
	}
	return out;
}

function buildLetterboxFilters(clip: ClipProbe, mode: FxLetterboxMode): string[] {
	if (mode === "none") return [];
	const targetAspect = mode === "cinema_239" ? 2.39 : 2.0;
	const currentAspect = clip.width / Math.max(1, clip.height);
	if (currentAspect >= targetAspect - 0.01) return [];
	const activeH = Math.max(2, Math.floor(clip.width / targetAspect / 2) * 2);
	const barH = Math.max(2, Math.floor((clip.height - activeH) / 2));
	return [
		`drawbox=x=0:y=0:w=iw:h=${barH}:color=black:t=fill`,
		`drawbox=x=0:y=ih-${barH}:w=iw:h=${barH}:color=black:t=fill`,
	];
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
	const scrimBottom = assertUnitRange(opts.scrimBottom, "scrim-bottom") ?? 0;
	const shakeAt = (opts.shakeAt ?? []).filter(t => Number.isFinite(t) && t >= 0);

	const kenBurns: FxKenBurnsMode = opts.kenBurns ?? "none";
	if (!isFxKenBurnsMode(kenBurns)) {
		throw new Error(`지원하지 않는 --ken-burns 모드예요: "${kenBurns}" (${FX_KEN_BURNS_MODES.join(" | ")})`);
	}
	const letterbox: FxLetterboxMode = opts.letterbox ?? "none";
	if (!isFxLetterboxMode(letterbox)) {
		throw new Error(`지원하지 않는 --letterbox 모드예요: "${letterbox}" (${FX_LETTERBOX_MODES.join(" | ")})`);
	}

	const punchAt = (opts.punchAt ?? []).filter(t => Number.isFinite(t) && t >= 0);
	const punchStrength = opts.punchStrength ?? 0.035;
	if (!Number.isFinite(punchStrength) || punchStrength < 0 || punchStrength > 0.25) {
		throw new Error(`유효하지 않은 --punch-strength 값이에요: ${punchStrength} (0..0.25)`);
	}
	const punchDurSec = opts.punchDurSec ?? 0.28;
	if (!Number.isFinite(punchDurSec) || punchDurSec < 0.05 || punchDurSec > 2.0) {
		throw new Error(`유효하지 않은 --punch-dur 값이에요: ${punchDurSec} (0.05..2.0)`);
	}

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
		const halation = spec.warmHalation ? ",colorbalance=rs=0.06:gs=0.01:bs=-0.04:rh=0.10:gh=0.02:bh=-0.06" : "";
		const out = nextLabel();
		graphParts.push(
			`${cur}split[b_main][b_src];` +
				`[b_src]eq=brightness=-0.32:contrast=2.2,scale=${halfW}:${halfH}:flags=fast_bilinear,format=rgb24,gblur=sigma=${sigma}${halation},scale=${clip.width}:${clip.height}:flags=bilinear[b_glow];` +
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

	const motionFilters = buildMotionZoompanFilter(clip, kenBurns, punchAt, punchStrength, punchDurSec);
	if (motionFilters.length > 0) {
		const out = nextLabel();
		graphParts.push(`${cur}${motionFilters.join(",")}${out}`);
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
	postChain.push(...buildScrimBottomFilters(scrimBottom));
	postChain.push(...buildLetterboxFilters(clip, letterbox));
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
				kenBurns,
				punchAt: [...punchAt],
				punchStrength,
				punchDurSec,
				scrimBottom,
				letterbox,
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
