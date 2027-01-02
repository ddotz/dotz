import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	FX_TRANSITIONS,
	getFxTransitionSpec,
	isFxTransition,
	probeClip,
	round3,
	type ClipProbe,
	type FxTransitionId,
} from "./fx-specs.ts";
import { buildExtraPath, runMediaCommand } from "./store.ts";

export type FxBoundarySpec = {
	transition?: FxTransitionId;
	durationSec?: number;
	jcutSec?: number;
	lcutSec?: number;
};

export type SuggestedSfxCue = {
	timeSec: number;
	preset: string;
	gainDb: number;
	transition: FxTransitionId;
};

export type FxBoundarySummary = {
	index: number;
	transition: FxTransitionId;
	durationSec: number;
	timeSec: number;
	jcutSec: number;
	lcutSec: number;
};

export type FxConcatOptions = {
	outPath: string;
	transition?: FxTransitionId;
	transitionDurSec?: number;
	transitions?: readonly FxTransitionId[];
	transitionDurs?: readonly number[];
	boundarySpecs?: readonly FxBoundarySpec[];
	audioFadeSec?: number;
	jcutSec?: number;
	lcutSec?: number;
	emitSfxCues?: boolean;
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
	lcutSec: number;
	hasAudio: boolean;
	estimatedDurationSec: number;
	boundaries: FxBoundarySummary[];
	suggestedSfxCues: SuggestedSfxCue[];
};

const TRANSITION_ALIASES: Record<string, FxTransitionId> = {
	hard_cut: "cut",
	hardcut: "cut",
	none: "cut",
	whip: "whip_left",
	whipleft: "whip_left",
	whipright: "whip_right",
	whipup: "whip_up",
	whipdown: "whip_down",
	flash: "flash_white",
	white_flash: "flash_white",
	fadewhite: "flash_white",
	warmflash: "warm_flash",
	film_flash: "warm_flash",
	dip_to_black: "dip_black",
	fadeblack: "dip_black",
	black_dip: "dip_black",
	crossfade: "fade",
	cross_dissolve: "dissolve",
	crossblur: "cross_blur",
	blur: "cross_blur",
	zoom: "zoom_in",
};

function normalizePlanTransition(raw: unknown): FxTransitionId {
	if (typeof raw !== "string") return "cut";
	const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
	if (isFxTransition(cleaned)) return cleaned;
	return TRANSITION_ALIASES[cleaned] ?? "cut";
}

function asPositiveNumber(val: unknown): number | undefined {
	const n = Number(val);
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function loadConcatBoundariesFromPlan(planPath: string): FxBoundarySpec[] {
	const abs = resolve(planPath);
	if (!existsSync(abs)) {
		throw new Error(`샷 플랜 파일을 찾을 수 없어요: ${abs}`);
	}
	const parsed = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
	const shots = Array.isArray(parsed?.shots) ? (parsed.shots as Record<string, unknown>[]) : null;
	if (!shots) {
		throw new Error(`샷 플랜 JSON에 shots 배열이 없어요: ${abs}`);
	}
	if (shots.length < 2) return [];

	const boundaries: FxBoundarySpec[] = [];
	for (let i = 1; i < shots.length; i++) {
		const shot = shots[i] ?? {};
		const prevShot = shots[i - 1] ?? {};
		const rawTr = shot.transitionIn ?? shot.transition;
		let transition: FxTransitionId = "cut";
		let durationSec: number | undefined;
		let jcutSec: number | undefined;
		let lcutSec: number | undefined;

		if (rawTr && typeof rawTr === "object" && !Array.isArray(rawTr)) {
			const obj = rawTr as Record<string, unknown>;
			transition = normalizePlanTransition(obj.id ?? obj.type ?? obj.transition);
			durationSec = asPositiveNumber(obj.durationSec ?? obj.duration);
			jcutSec = asPositiveNumber(obj.jcutSec);
			lcutSec = asPositiveNumber(obj.lcutSec);
		} else {
			transition = normalizePlanTransition(rawTr);
		}

		if (durationSec === undefined) {
			durationSec = asPositiveNumber(shot.transitionDurSec ?? shot.transitionDurationSec);
		}
		if (jcutSec === undefined) {
			jcutSec = asPositiveNumber(shot.jcutSec ?? shot.audioLeadInSec);
		}
		if (lcutSec === undefined) {
			lcutSec = asPositiveNumber(shot.lcutSec ?? prevShot.audioTailOutSec);
		}

		const spec: FxBoundarySpec = { transition };
		if (durationSec !== undefined) spec.durationSec = durationSec;
		if (jcutSec !== undefined && jcutSec > 0) spec.jcutSec = jcutSec;
		if (lcutSec !== undefined && lcutSec > 0) spec.lcutSec = lcutSec;
		boundaries.push(spec);
	}
	return boundaries;
}

type ResolvedBoundary = {
	index: number;
	transition: FxTransitionId;
	durationSec: number;
	jcutSec: number;
	lcutSec: number;
};

type TimelineLayout = {
	clipVideoDurs: number[];
	vStarts: number[];
	boundaries: FxBoundarySummary[];
	totalVideoDur: number;
	suggestedSfxCues: SuggestedSfxCue[];
};

function resolveBoundaries(clips: readonly ClipProbe[], opts: FxConcatOptions): ResolvedBoundary[] {
	const defaultTransition: FxTransitionId = opts.transition ?? "cut";
	if (!isFxTransition(defaultTransition)) {
		throw new Error(`지원하지 않는 transition이에요: "${defaultTransition}" (${FX_TRANSITIONS.join(" | ")})`);
	}
	const defaultDur = opts.transitionDurSec;
	if (defaultDur !== undefined && (!Number.isFinite(defaultDur) || defaultDur < 0)) {
		throw new Error(`유효하지 않은 --transition-dur 값이에요: ${defaultDur}`);
	}
	const defaultJcut = opts.jcutSec ?? 0;
	if (!Number.isFinite(defaultJcut) || defaultJcut < 0) {
		throw new Error(`유효하지 않은 --jcut 값이에요: ${defaultJcut}`);
	}
	const defaultLcut = opts.lcutSec ?? 0;
	if (!Number.isFinite(defaultLcut) || defaultLcut < 0) {
		throw new Error(`유효하지 않은 --lcut 값이에요: ${defaultLcut}`);
	}

	const count = clips.length - 1;
	const resolved: ResolvedBoundary[] = [];
	for (let b = 0; b < count; b++) {
		const bSpec = opts.boundarySpecs?.[b];
		const tr = bSpec?.transition ?? opts.transitions?.[b] ?? defaultTransition;
		if (!isFxTransition(tr)) {
			throw new Error(`boundaries[${b}]의 transition이 유효하지 않아요: "${tr}" (${FX_TRANSITIONS.join(" | ")})`);
		}
		const trSpec = getFxTransitionSpec(tr);
		const leftDur = clips[b]!.durationSec;
		const rightDur = clips[b + 1]!.durationSec;
		const pairMin = Math.min(leftDur, rightDur);

		const reqDur = bSpec?.durationSec ?? opts.transitionDurs?.[b] ?? defaultDur ?? trSpec.defaultDurationSec;
		if (!Number.isFinite(reqDur) || reqDur < 0) {
			throw new Error(`boundaries[${b}]의 durationSec가 유효하지 않아요: ${reqDur}`);
		}
		const effDur = tr === "cut" ? 0 : round3(Math.min(reqDur, pairMin * 0.42));

		const reqJ = bSpec?.jcutSec ?? defaultJcut;
		const reqL = bSpec?.lcutSec ?? defaultLcut;
		if (!Number.isFinite(reqJ) || reqJ < 0) {
			throw new Error(`boundaries[${b}]의 jcutSec가 유효하지 않아요: ${reqJ}`);
		}
		if (!Number.isFinite(reqL) || reqL < 0) {
			throw new Error(`boundaries[${b}]의 lcutSec가 유효하지 않아요: ${reqL}`);
		}
		const effJ = round3(Math.min(reqJ, pairMin * 0.4));
		const effL = round3(Math.min(reqL, pairMin * 0.35));

		resolved.push({
			index: b,
			transition: tr,
			durationSec: effDur,
			jcutSec: effJ,
			lcutSec: effL,
		});
	}
	return resolved;
}

function computeTimeline(
	clips: readonly ClipProbe[],
	resolved: readonly ResolvedBoundary[],
	emitSfxCues: boolean,
): TimelineLayout {
	const clipVideoDurs = clips.map((c, i) => {
		const outB = i < resolved.length ? resolved[i] : undefined;
		const trimForLcut = outB && outB.durationSec <= 0 && outB.lcutSec > 0 ? outB.lcutSec : 0;
		return round3(Math.max(0.1, c.durationSec - trimForLcut));
	});

	const vStarts: number[] = [0];
	const boundaries: FxBoundarySummary[] = [];
	const suggestedSfxCues: SuggestedSfxCue[] = [];
	let curEnd = clipVideoDurs[0]!;

	for (let b = 0; b < resolved.length; b++) {
		const rb = resolved[b]!;
		const nextClipDur = clipVideoDurs[b + 1]!;
		let timeSec: number;
		if (rb.transition === "cut" || rb.durationSec <= 0) {
			timeSec = round3(curEnd);
			vStarts.push(timeSec);
			curEnd = round3(curEnd + nextClipDur);
		} else {
			const maxAllowed = round3(Math.min(rb.durationSec, Math.max(0.02, curEnd - vStarts[b]! - 0.04), nextClipDur * 0.45));
			const safeDur = Math.max(0, maxAllowed);
			const offset = round3(Math.max(0, curEnd - safeDur));
			timeSec = offset;
			vStarts.push(offset);
			curEnd = round3(offset + nextClipDur);
		}

		boundaries.push({
			index: b,
			transition: rb.transition,
			durationSec: rb.durationSec,
			timeSec,
			jcutSec: rb.jcutSec,
			lcutSec: rb.lcutSec,
		});

		if (emitSfxCues && rb.transition !== "cut") {
			const trSpec = getFxTransitionSpec(rb.transition);
			if (trSpec.suggestedSfx) {
				suggestedSfxCues.push({
					timeSec: round3(Math.max(0, timeSec - trSpec.sfxLeadSec)),
					preset: trSpec.suggestedSfx,
					gainDb: trSpec.suggestedSfxGainDb,
					transition: rb.transition,
				});
			}
		}
	}

	return {
		clipVideoDurs,
		vStarts,
		boundaries,
		totalVideoDur: round3(curEnd),
		suggestedSfxCues,
	};
}

function buildTransitionPulseFilter(
	b: FxBoundarySummary,
	targetW: number,
	targetH: number,
): string | null {
	if (b.durationSec <= 0) return null;
	const pStart = round3(b.timeSec + b.durationSec * 0.1).toFixed(3);
	const pEnd = round3(b.timeSec + b.durationSec * 0.9).toFixed(3);
	const fStart = round3(b.timeSec).toFixed(3);
	const fEnd = round3(b.timeSec + b.durationSec).toFixed(3);

	if (b.transition === "whip_left" || b.transition === "whip_right") {
		const sizeX = Math.max(8, Math.min(48, Math.round(targetW * 0.025)));
		return `avgblur=sizeX=${sizeX}:sizeY=1:enable='between(t,${pStart},${pEnd})'`;
	}
	if (b.transition === "whip_up" || b.transition === "whip_down") {
		const sizeY = Math.max(8, Math.min(48, Math.round(targetH * 0.025)));
		return `avgblur=sizeX=1:sizeY=${sizeY}:enable='between(t,${pStart},${pEnd})'`;
	}
	if (b.transition === "warm_flash") {
		return `colorbalance=rs=0.24:gs=0.09:bs=-0.16:rm=0.30:gm=0.11:bm=-0.20:rh=0.36:gh=0.15:bh=-0.22:enable='between(t,${fStart},${fEnd})'`;
	}
	if (b.transition === "cross_blur") {
		const r = Math.max(6, Math.min(24, Math.round(Math.min(targetW, targetH) * 0.014)));
		return `avgblur=sizeX=${r}:sizeY=${r}:enable='between(t,${pStart},${pEnd})'`;
	}
	return null;
}

async function renderConcatBatch(params: {
	clips: readonly ClipProbe[];
	resolved: readonly ResolvedBoundary[];
	targetW: number;
	targetH: number;
	targetFps: number;
	anyAudio: boolean;
	audioFadeSec: number;
	crf: number;
	preset?: string;
	outPath: string;
	pcmAudio?: boolean;
}): Promise<TimelineLayout> {
	const { clips, resolved, targetW, targetH, targetFps, anyAudio, audioFadeSec, crf, outPath, pcmAudio } = params;
	const layout = computeTimeline(clips, resolved, true);
	const { clipVideoDurs, vStarts, boundaries, totalVideoDur } = layout;

	const inputs: string[] = [];
	const filters: string[] = [];

	for (let i = 0; i < clips.length; i++) {
		const c = clips[i]!;
		inputs.push("-i", c.path);
		const vDur = clipVideoDurs[i]!;
		const vTrim = vDur < c.durationSec - 0.005 ? `,trim=0:${vDur.toFixed(3)}` : "";
		filters.push(
			`[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${targetFps},settb=AVTB,format=yuv420p${vTrim},setpts=PTS-STARTPTS[v${i}]`,
		);
		if (anyAudio) {
			if (c.hasAudio) {
				filters.push(
					`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:${c.durationSec.toFixed(3)},apad=whole_dur=${c.durationSec.toFixed(3)},atrim=0:${c.durationSec.toFixed(3)},asetpts=PTS-STARTPTS[a${i}]`,
				);
			} else {
				filters.push(
					`anullsrc=r=48000:cl=stereo:d=${c.durationSec.toFixed(3)},aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`,
				);
			}
		}
	}

	const allHardCut = boundaries.every(b => b.transition === "cut" || b.durationSec <= 0);
	const joinedVLabel = "[v_joined]";

	if (allHardCut) {
		const vConcatIn = clips.map((_, i) => `[v${i}]`).join("");
		filters.push(`${vConcatIn}concat=n=${clips.length}:v=1:a=0,settb=AVTB,setpts=PTS-STARTPTS${joinedVLabel}`);
	} else {
		let prevV = "[v0]";
		for (let i = 1; i < clips.length; i++) {
			const b = boundaries[i - 1]!;
			const outLbl = i === clips.length - 1 ? joinedVLabel : `[vx${i}]`;
			if (b.transition === "cut" || b.durationSec <= 0) {
				filters.push(`${prevV}[v${i}]concat=n=2:v=1:a=0,settb=AVTB,setpts=PTS-STARTPTS${outLbl}`);
			} else {
				const xfadeName = getFxTransitionSpec(b.transition).xfadeName ?? "fade";
				filters.push(
					`${prevV}[v${i}]xfade=transition=${xfadeName}:duration=${b.durationSec.toFixed(3)}:offset=${b.timeSec.toFixed(3)},settb=AVTB,setpts=PTS-STARTPTS${outLbl}`,
				);
			}
			prevV = outLbl;
		}
	}

	const pulseFilters: string[] = [];
	for (const b of boundaries) {
		const pf = buildTransitionPulseFilter(b, targetW, targetH);
		if (pf) pulseFilters.push(pf);
	}
	if (pulseFilters.length > 0) {
		filters.push(`${joinedVLabel}${pulseFilters.join(",")},format=yuv420p[vout]`);
	} else {
		filters.push(`${joinedVLabel}format=yuv420p[vout]`);
	}

	if (anyAudio) {
		const anyOverlap = boundaries.some(b => b.durationSec > 0 || b.jcutSec > 0 || b.lcutSec > 0);
		if (!anyOverlap) {
			const minClipDur = Math.min(...clips.map(c => c.durationSec));
			const edgeFade = Math.min(audioFadeSec * 0.5, minClipDur * 0.2);
			const shaped: string[] = [];
			for (let i = 0; i < clips.length; i++) {
				const c = clips[i]!;
				if (edgeFade > 0.01) {
					const parts: string[] = [];
					if (i > 0) parts.push(`afade=t=in:st=0:d=${edgeFade.toFixed(3)}`);
					if (i < clips.length - 1) {
						parts.push(`afade=t=out:st=${Math.max(0, c.durationSec - edgeFade).toFixed(3)}:d=${edgeFade.toFixed(3)}`);
					}
					const lbl = `[ac${i}]`;
					filters.push(`[a${i}]${parts.join(",")}${lbl}`);
					shaped.push(lbl);
				} else {
					shaped.push(`[a${i}]`);
				}
			}
			filters.push(`${shaped.join("")}concat=n=${clips.length}:v=0:a=1,atrim=0:${totalVideoDur.toFixed(3)},asetpts=PTS-STARTPTS[aout]`);
		} else {
			const aTracks: string[] = [];
			for (let i = 0; i < clips.length; i++) {
				const c = clips[i]!;
				const prevB = i > 0 ? boundaries[i - 1] : undefined;
				const nextB = i < boundaries.length ? boundaries[i] : undefined;

				const aStart = i === 0 ? 0 : Math.max(0, round3(vStarts[i]! - (prevB?.jcutSec ?? 0)));
				const nextVStart = i < clips.length - 1 ? vStarts[i + 1]! : totalVideoDur;

				let aEnd: number;
				if (i === clips.length - 1) {
					aEnd = totalVideoDur;
				} else if (nextB && nextB.durationSec > 0) {
					aEnd = nextVStart + nextB.durationSec;
				} else if (nextB && nextB.lcutSec > 0) {
					aEnd = nextVStart + nextB.lcutSec;
				} else {
					aEnd = nextVStart;
				}

				const clipWindow = round3(Math.max(0.05, Math.min(c.durationSec, aEnd - aStart)));
				const inFadeBase = prevB
					? prevB.jcutSec > 0
						? Math.min(audioFadeSec > 0 ? audioFadeSec : 0.15, prevB.jcutSec, 0.4)
						: prevB.durationSec > 0
							? Math.min(audioFadeSec > 0 ? audioFadeSec : prevB.durationSec, prevB.durationSec)
							: prevB.lcutSec > 0
								? Math.min(audioFadeSec > 0 ? audioFadeSec : 0.15, prevB.lcutSec, 0.4)
								: Math.min(audioFadeSec * 0.5, 0.08)
					: 0;
				const outFadeBase = nextB
					? nextB.lcutSec > 0
						? Math.min(audioFadeSec > 0 ? audioFadeSec : 0.15, nextB.lcutSec, 0.4)
						: nextB.jcutSec > 0
							? Math.min(audioFadeSec > 0 ? audioFadeSec : 0.15, nextB.jcutSec, 0.4)
							: nextB.durationSec > 0
								? Math.min(audioFadeSec > 0 ? audioFadeSec : nextB.durationSec, nextB.durationSec)
								: Math.min(audioFadeSec * 0.5, 0.08)
					: 0;

				const chain: string[] = [`[a${i}]atrim=0:${clipWindow.toFixed(3)}`, "asetpts=PTS-STARTPTS"];
				const inFade = Math.min(inFadeBase, clipWindow * 0.4);
				const outFade = Math.min(outFadeBase, clipWindow * 0.4);
				if (i > 0 && inFade > 0.01) {
					chain.push(`afade=t=in:st=0:d=${inFade.toFixed(3)}`);
				}
				if (i < clips.length - 1 && outFade > 0.01) {
					const outSt = Math.max(0, clipWindow - outFade);
					chain.push(`afade=t=out:st=${outSt.toFixed(3)}:d=${outFade.toFixed(3)}`);
				}
				if (aStart > 0) {
					const ms = Math.round(aStart * 1000);
					chain.push(`adelay=${ms}|${ms}`);
				}
				const lbl = `[am${i}]`;
				filters.push(`${chain.join(",")}${lbl}`);
				aTracks.push(lbl);
			}
			filters.push(
				`${aTracks.join("")}amix=inputs=${aTracks.length}:duration=longest:normalize=0,atrim=0:${totalVideoDur.toFixed(3)},asetpts=PTS-STARTPTS[aout]`,
			);
		}
	}

	const audioArgs = anyAudio
		? pcmAudio
			? ["-map", "[aout]", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2"]
			: ["-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]
		: ["-an"];

	const presetArgs = params.preset ? ["-preset", params.preset] : [];
	const movFlags = pcmAudio ? [] : ["-movflags", "+faststart"];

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
		...audioArgs,
		"-c:v",
		"libx264",
		...presetArgs,
		"-pix_fmt",
		"yuv420p",
		"-crf",
		String(crf),
		...movFlags,
		outPath,
	];
	const res = await runMediaCommand(cmd, { timeoutMs: 240_000 });
	if (res.exitCode !== 0) {
		throw new Error(`fx concat 실패: ${res.stderr.trim().slice(-400) || `exit ${res.exitCode}`}`);
	}
	return layout;
}

const MAX_SINGLE_PASS_CLIPS = 8;
const CHUNK_SIZE = 6;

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

	const reqAudioFade = opts.audioFadeSec ?? 0.25;
	if (!Number.isFinite(reqAudioFade) || reqAudioFade < 0) {
		throw new Error(`유효하지 않은 --audio-fade 값이에요: ${reqAudioFade}`);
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
	const resolved = resolveBoundaries(clips, opts);
	const emitSfxCues = opts.emitSfxCues !== false;
	const fullLayout = computeTimeline(clips, resolved, emitSfxCues);

	mkdirSync(dirname(absOut), { recursive: true });
	const tmpOut = join(dirname(absOut), `.${Date.now()}.${process.pid}.fx-concat.tmp.mp4`);
	const chunkTmpDir = clips.length > MAX_SINGLE_PASS_CLIPS ? mkdtempSync(join(tmpdir(), "dotz-fx-chunks-")) : null;

	try {
		if (clips.length <= MAX_SINGLE_PASS_CLIPS) {
			await renderConcatBatch({
				clips,
				resolved,
				targetW,
				targetH,
				targetFps,
				anyAudio,
				audioFadeSec: reqAudioFade,
				crf,
				outPath: tmpOut,
			});
		} else {
			let curClips: ClipProbe[] = clips;
			let curBoundaries: ResolvedBoundary[] = resolved;
			let passIdx = 0;

			while (curClips.length > MAX_SINGLE_PASS_CLIPS) {
				const nextClips: ClipProbe[] = [];
				const nextBoundaries: ResolvedBoundary[] = [];
				for (let start = 0; start < curClips.length; start += CHUNK_SIZE) {
					const end = Math.min(curClips.length, start + CHUNK_SIZE);
					const sliceClips = curClips.slice(start, end);
					if (sliceClips.length === 1) {
						nextClips.push(sliceClips[0]!);
					} else {
						const sliceBounds = curBoundaries.slice(start, end - 1).map((b, idx) => ({ ...b, index: idx }));
						const chunkPath = join(chunkTmpDir!, `chunk-p${passIdx}-${start}.mov`);
						await renderConcatBatch({
							clips: sliceClips,
							resolved: sliceBounds,
							targetW,
							targetH,
							targetFps,
							anyAudio,
							audioFadeSec: reqAudioFade,
							crf: Math.min(crf, 14),
							preset: "veryfast",
							outPath: chunkPath,
							pcmAudio: true,
						});
						nextClips.push(await probeClip(chunkPath));
					}
					if (end < curClips.length) {
						nextBoundaries.push({ ...curBoundaries[end - 1]!, index: nextBoundaries.length });
					}
				}
				curClips = nextClips;
				curBoundaries = nextBoundaries;
				passIdx++;
			}

			await renderConcatBatch({
				clips: curClips,
				resolved: curBoundaries,
				targetW,
				targetH,
				targetFps,
				anyAudio,
				audioFadeSec: reqAudioFade,
				crf,
				outPath: tmpOut,
			});
		}

		renameSync(tmpOut, absOut);
		const firstB = fullLayout.boundaries[0];
		const summaryTransition: FxTransitionId = opts.transition ?? firstB?.transition ?? "cut";
		const summaryTransDur = firstB?.durationSec ?? 0;
		const summaryJcut = firstB?.jcutSec ?? 0;
		const summaryLcut = firstB?.lcutSec ?? 0;

		return {
			ok: true,
			outPath: absOut,
			clipCount: clips.length,
			resolution: `${targetW}x${targetH}`,
			fps: targetFps,
			transition: summaryTransition,
			transitionDurSec: summaryTransDur,
			audioFadeSec: reqAudioFade,
			jcutSec: summaryJcut,
			lcutSec: summaryLcut,
			hasAudio: anyAudio,
			estimatedDurationSec: fullLayout.totalVideoDur,
			boundaries: fullLayout.boundaries,
			suggestedSfxCues: fullLayout.suggestedSfxCues,
		};
	} finally {
		rmSync(tmpOut, { force: true });
		if (chunkTmpDir) rmSync(chunkTmpDir, { recursive: true, force: true });
	}
}
