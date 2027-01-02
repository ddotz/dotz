import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { probeVideoStream } from "./video-assemble.ts";
import { verifyRenderedClip } from "./video-fx.ts";

export type SlopSheenRisk = "low" | "medium" | "high";

export type ClipSignalStats = {
	sampleCount: number;
	meanLuma: number;
	highLuma: number;
	meanU: number;
	meanV: number;
	colorTempDelta: number;
	meanSat: number;
	highSat: number;
	slopSheenScore: number;
	slopSheenRisk: SlopSheenRisk;
};

export type VisualQcResult = {
	passed: boolean;
	consistencyScore: number;
	keyframeMatchScore: number | null;
	internalStabilityScore: number;
	slopSheenRisk: SlopSheenRisk;
	slopSheenScore: number;
	signalStats?: ClipSignalStats;
	durationSec: number;
	blackSec: number;
	frozenSec: number;
	contactSheetPath?: string;
	warnings: string[];
};

export type SceneContinuityTransitionDrift = {
	fromScene: number;
	toScene: number;
	lumaDelta: number;
	satDelta: number;
	colorTempShift: number;
	drifted: boolean;
	reason: string;
};

export type StoryVisualContinuityQcResult = {
	passed: boolean;
	continuityScore: number;
	slopSheenRisk: SlopSheenRisk;
	driftedScenes: number[];
	rerenderCommands: string[];
	sceneMetrics: Array<{
		sceneNumber: number;
		stats: ClipSignalStats | null;
		slopSheenRisk: SlopSheenRisk;
		slopSheenScore: number;
		drifted: boolean;
		driftReasons: string[];
	}>;
	transitions: SceneContinuityTransitionDrift[];
	warnings: string[];
};

function runQcCmd(args: string[], timeoutMs = 30_000): { ok: boolean; stdout: Buffer; stderr: string } {
	const proc = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
	return {
		ok: proc.exitCode === 0,
		stdout: proc.stdout ? Buffer.from(proc.stdout) : Buffer.alloc(0),
		stderr: proc.stderr ? Buffer.from(proc.stderr).toString("utf8") : "",
	};
}

function readImageHistogram(imagePath: string): { hist: Float32Array; meanLuma: number } | null {
	const abs = resolve(imagePath);
	if (!existsSync(abs)) return null;
	const res = runQcCmd(
		["ffmpeg", "-v", "error", "-i", abs, "-frames:v", "1", "-vf", "scale=64:64:flags=bilinear", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
		15_000,
	);
	const expected = 64 * 64 * 3;
	if (!res.ok || res.stdout.length < expected) return null;
	const hist = new Float32Array(48);
	let lumaSum = 0;
	for (let i = 0; i < 64 * 64; i++) {
		const r = res.stdout[i * 3]!;
		const g = res.stdout[i * 3 + 1]!;
		const b = res.stdout[i * 3 + 2]!;
		lumaSum += 0.299 * r + 0.587 * g + 0.114 * b;
		hist[Math.min(15, r >> 4)] = (hist[Math.min(15, r >> 4)] ?? 0) + 1;
		hist[16 + Math.min(15, g >> 4)] = (hist[16 + Math.min(15, g >> 4)] ?? 0) + 1;
		hist[32 + Math.min(15, b >> 4)] = (hist[32 + Math.min(15, b >> 4)] ?? 0) + 1;
	}
	return { hist, meanLuma: lumaSum / (64 * 64) };
}

export function computeVisualSimilarityScore(imagePathA: string, imagePathB: string): number | null {
	const a = readImageHistogram(imagePathA);
	const b = readImageHistogram(imagePathB);
	if (!a || !b) return null;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.hist.length; i++) {
		dot += a.hist[i]! * b.hist[i]!;
		normA += a.hist[i]! * a.hist[i]!;
		normB += b.hist[i]! * b.hist[i]!;
	}
	const cos = normA > 0 && normB > 0 ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
	const lumaPenalty = Math.min(0.35, Math.abs(a.meanLuma - b.meanLuma) / 220);
	return Math.max(0, Math.min(100, Math.round((cos - lumaPenalty) * 100)));
}

export function extractInspectionStill(videoPath: string, seekSec: number, outPngPath: string): string | null {
	const absIn = resolve(videoPath);
	const absOut = resolve(outPngPath);
	if (!existsSync(absIn)) return null;
	mkdirSync(dirname(absOut), { recursive: true });
	const tmpOut = `${absOut}.${process.pid}.${Date.now()}.tmp.png`;
	const args = ["ffmpeg", "-y", "-v", "error"];
	if (seekSec >= 0) {
		args.push("-ss", seekSec.toFixed(2), "-i", absIn);
	} else {
		args.push("-sseof", seekSec.toFixed(2), "-i", absIn);
	}
	args.push("-update", "1", "-frames:v", "1", tmpOut);
	const res = runQcCmd(args, 20_000);
	if (!res.ok || !existsSync(tmpOut)) {
		try {
			if (existsSync(tmpOut)) unlinkSync(tmpOut);
		} catch (err) {
			void err;
		}
		return null;
	}
	renameSync(tmpOut, absOut);
	return absOut;
}

export function buildSceneQcContactSheet(opts: {
	referencePaths: string[];
	stillPaths: string[];
	outputPath: string;
}): string | null {
	const tiles = [...opts.referencePaths, ...opts.stillPaths].filter(p => p && existsSync(p)).slice(0, 4);
	if (tiles.length === 0) return null;
	while (tiles.length < 4) tiles.push(tiles[tiles.length - 1]!);

	const absOut = resolve(opts.outputPath);
	mkdirSync(dirname(absOut), { recursive: true });
	const tmpOut = `${absOut}.${process.pid}.${Date.now()}.tmp.png`;
	const inputs: string[] = [];
	for (const t of tiles) inputs.push("-i", t);

	const filter = [
		"[0:v]scale=480:360:force_original_aspect_ratio=decrease,pad=480:360:(ow-iw)/2:(oh-ih)/2:color=0x111318[t0]",
		"[1:v]scale=480:360:force_original_aspect_ratio=decrease,pad=480:360:(ow-iw)/2:(oh-ih)/2:color=0x111318[t1]",
		"[2:v]scale=480:360:force_original_aspect_ratio=decrease,pad=480:360:(ow-iw)/2:(oh-ih)/2:color=0x111318[t2]",
		"[3:v]scale=480:360:force_original_aspect_ratio=decrease,pad=480:360:(ow-iw)/2:(oh-ih)/2:color=0x111318[t3]",
		"[t0][t1]hstack=inputs=2[top]",
		"[t2][t3]hstack=inputs=2[bot]",
		"[top][bot]vstack=inputs=2[sheet]",
	].join(";");

	const res = runQcCmd(
		["ffmpeg", "-y", "-v", "error", ...inputs, "-filter_complex", filter, "-map", "[sheet]", "-frames:v", "1", tmpOut],
		25_000,
	);
	if (!res.ok || !existsSync(tmpOut)) {
		try {
			if (existsSync(tmpOut)) unlinkSync(tmpOut);
		} catch (err) {
			void err;
		}
		return null;
	}
	renameSync(tmpOut, absOut);
	return absOut;
}

function classifySlopSheen(meanSat: number, highSat: number, highLuma: number): { score: number; risk: SlopSheenRisk } {
	const satComponent = Math.max(0, Math.min(70, ((meanSat - 28) / 58) * 70));
	const highSatBoost = highSat >= 82 ? Math.min(20, ((highSat - 82) / 35) * 20) : 0;
	const specularBoost = highLuma >= 205 && meanSat >= 48 ? Math.min(20, ((highLuma - 205) / 40) * 20) : 0;
	const score = Math.max(0, Math.min(100, Math.round(satComponent + highSatBoost + specularBoost)));
	const risk: SlopSheenRisk =
		meanSat >= 72 || (highSat >= 95 && highLuma >= 210) || (meanSat >= 58 && highLuma >= 225) || score >= 65
			? "high"
			: meanSat >= 55 || (highSat >= 82 && highLuma >= 200) || score >= 40
				? "medium"
				: "low";
	return { score, risk };
}

export function measureClipSignalStats(videoPath: string, sampleFps = 2): ClipSignalStats | null {
	const abs = resolve(videoPath);
	if (!existsSync(abs)) return null;
	const fps = Math.max(0.5, Math.min(4, sampleFps));
	const res = runQcCmd(
		[
			"ffmpeg",
			"-v",
			"error",
			"-i",
			abs,
			"-vf",
			`fps=${fps},scale=160:-2:flags=bilinear,signalstats,metadata=print:file=-`,
			"-f",
			"null",
			"-",
		],
		25_000,
	);
	if (!res.ok) return null;
	const raw = res.stdout.toString("utf8");
	const readAll = (key: string): number[] => {
		const re = new RegExp(`lavfi\\.signalstats\\.${key}=([0-9.+-]+)`, "g");
		const vals: number[] = [];
		let m: RegExpExecArray | null;
		while ((m = re.exec(raw)) !== null) {
			const n = Number(m[1]);
			if (Number.isFinite(n)) vals.push(n);
		}
		return vals;
	};

	const yAvg = readAll("YAVG");
	const yHigh = readAll("YHIGH");
	const uAvg = readAll("UAVG");
	const vAvg = readAll("VAVG");
	const satAvg = readAll("SATAVG");
	const satHigh = readAll("SATHIGH");
	if (yAvg.length === 0 || satAvg.length === 0) return null;

	const avg = (arr: number[], fallback: number): number =>
		arr.length > 0 ? arr.reduce((s, v) => s + v, 0) / arr.length : fallback;

	const meanLuma = Number(avg(yAvg, 128).toFixed(1));
	const highLuma = Number(avg(yHigh, meanLuma).toFixed(1));
	const meanU = Number(avg(uAvg, 128).toFixed(1));
	const meanV = Number(avg(vAvg, 128).toFixed(1));
	const colorTempDelta = Number((meanV - meanU).toFixed(1));
	const meanSat = Number(avg(satAvg, 0).toFixed(1));
	const highSat = Number(avg(satHigh, meanSat).toFixed(1));
	const sheen = classifySlopSheen(meanSat, highSat, highLuma);

	return {
		sampleCount: yAvg.length,
		meanLuma,
		highLuma,
		meanU,
		meanV,
		colorTempDelta,
		meanSat,
		highSat,
		slopSheenScore: sheen.score,
		slopSheenRisk: sheen.risk,
	};
}

export function runSceneVisualQc(opts: {
	clipPath: string;
	qcDir: string;
	sceneNumber: number;
	keyframePath?: string;
	characterRefPath?: string;
}): VisualQcResult {
	const basic = verifyRenderedClip(opts.clipPath);
	if (!existsSync(resolve(opts.clipPath)) || basic.durationSec <= 0) {
		return {
			passed: false,
			consistencyScore: 0,
			keyframeMatchScore: null,
			internalStabilityScore: 0,
			slopSheenRisk: "low",
			slopSheenScore: 0,
			durationSec: basic.durationSec,
			blackSec: basic.blackSec,
			frozenSec: basic.frozenSec,
			warnings: basic.warnings,
		};
	}

	let dur = basic.durationSec;
	try {
		dur = probeVideoStream(opts.clipPath).durationSec || dur;
	} catch (err) {
		void err;
	}

	mkdirSync(resolve(opts.qcDir), { recursive: true });
	const openStill = extractInspectionStill(opts.clipPath, Math.min(0.25, dur * 0.15), join(opts.qcDir, `s${opts.sceneNumber}-open.png`));
	const midStill = extractInspectionStill(opts.clipPath, dur * 0.5, join(opts.qcDir, `s${opts.sceneNumber}-mid.png`));
	const endStill = extractInspectionStill(opts.clipPath, -Math.min(0.25, dur * 0.15), join(opts.qcDir, `s${opts.sceneNumber}-end.png`));

	const keyframeMatchScore =
		opts.keyframePath && openStill && existsSync(opts.keyframePath)
			? computeVisualSimilarityScore(opts.keyframePath, openStill)
			: null;
	const internalStabilityScore =
		openStill && endStill ? (computeVisualSimilarityScore(openStill, endStill) ?? 80) : 80;
	const signalStats = measureClipSignalStats(opts.clipPath) ?? undefined;
	const slopSheenRisk: SlopSheenRisk = signalStats?.slopSheenRisk ?? "low";
	const slopSheenScore = signalStats?.slopSheenScore ?? 0;

	const warnings = [...basic.warnings];
	if (keyframeMatchScore !== null && keyframeMatchScore < 58) {
		warnings.push(`키프레임 대비 오프닝 일치도가 낮아요 (${keyframeMatchScore}/100 — 화풍·조명 드리프트 의심)`);
	}
	if (internalStabilityScore < 52) {
		warnings.push(`씬 시작↔종료 간 톤/구도 급변 감지 (${internalStabilityScore}/100)`);
	}
	if (slopSheenRisk === "high" && signalStats) {
		warnings.push(
			`과포화 AI 광택(slop sheen) 위험 높음 (SATAVG=${signalStats.meanSat}, YHIGH=${signalStats.highLuma}, 점수 ${slopSheenScore}/100)`,
		);
	}

	const refs = [opts.characterRefPath, opts.keyframePath].filter((p): p is string => Boolean(p && existsSync(p)));
	const stills = [openStill, midStill, endStill].filter((p): p is string => Boolean(p));
	const contactSheetPath =
		buildSceneQcContactSheet({
			referencePaths: refs.slice(0, 1),
			stillPaths: stills,
			outputPath: join(opts.qcDir, `s${opts.sceneNumber}-qc.png`),
		}) ?? undefined;

	const consistencyScore =
		keyframeMatchScore !== null
			? Math.round(keyframeMatchScore * 0.55 + internalStabilityScore * 0.45)
			: internalStabilityScore;

	return {
		passed: warnings.length === 0 && consistencyScore >= 60,
		consistencyScore,
		keyframeMatchScore,
		internalStabilityScore,
		slopSheenRisk,
		slopSheenScore,
		...(signalStats ? { signalStats } : {}),
		durationSec: basic.durationSec,
		blackSec: basic.blackSec,
		frozenSec: basic.frozenSec,
		...(contactSheetPath ? { contactSheetPath } : {}),
		warnings,
	};
}

export function runStoryVisualContinuityQc(opts: {
	storySlug: string;
	scenes: Array<{ sceneNumber: number; clipPath: string }>;
	lumaDriftThreshold?: number;
	satDriftThreshold?: number;
	tempDriftThreshold?: number;
}): StoryVisualContinuityQcResult {
	const lumaThresh = opts.lumaDriftThreshold ?? 42;
	const satThresh = opts.satDriftThreshold ?? 28;
	const tempThresh = opts.tempDriftThreshold ?? 34;

	const sorted = [...opts.scenes].sort((a, b) => a.sceneNumber - b.sceneNumber);
	const sceneMetrics = sorted.map(item => {
		const stats = measureClipSignalStats(item.clipPath);
		const risk: SlopSheenRisk = stats?.slopSheenRisk ?? "low";
		const score = stats?.slopSheenScore ?? 0;
		const driftReasons: string[] = [];
		if (risk === "high" && stats) {
			driftReasons.push(`과포화 AI 광택 위험 (SATAVG=${stats.meanSat}, YHIGH=${stats.highLuma})`);
		}
		return {
			sceneNumber: item.sceneNumber,
			stats,
			slopSheenRisk: risk,
			slopSheenScore: score,
			drifted: risk === "high",
			driftReasons,
		};
	});

	const transitions: SceneContinuityTransitionDrift[] = [];
	const warnings: string[] = [];
	let continuityScore = 100;

	for (const m of sceneMetrics) {
		if (m.slopSheenRisk === "high") {
			continuityScore -= 14;
			warnings.push(`씬 ${m.sceneNumber}: ${m.driftReasons[0]}`);
		} else if (m.slopSheenRisk === "medium") {
			continuityScore -= 5;
		}
	}

	for (let i = 0; i < sceneMetrics.length - 1; i++) {
		const prev = sceneMetrics[i]!;
		const curr = sceneMetrics[i + 1]!;
		if (!prev.stats || !curr.stats) continue;

		const lumaDelta = Number(Math.abs(prev.stats.meanLuma - curr.stats.meanLuma).toFixed(1));
		const satDelta = Number(Math.abs(prev.stats.meanSat - curr.stats.meanSat).toFixed(1));
		const colorTempShift = Number(Math.abs(prev.stats.colorTempDelta - curr.stats.colorTempDelta).toFixed(1));

		const reasons: string[] = [];
		if (lumaDelta >= lumaThresh) {
			reasons.push(`휘도 급변 ΔY=${lumaDelta}`);
			continuityScore -= 16;
		}
		if (satDelta >= satThresh) {
			reasons.push(`채도 급변 ΔSAT=${satDelta}`);
			continuityScore -= 12;
		}
		if (colorTempShift >= tempThresh) {
			reasons.push(`색온도 드리프트 Δ(V-U)=${colorTempShift}`);
			continuityScore -= 14;
		}

		const drifted = reasons.length > 0;
		const reason = drifted ? reasons.join(" · ") : "노출·채도·색온도 연속성 양호";
		transitions.push({
			fromScene: prev.sceneNumber,
			toScene: curr.sceneNumber,
			lumaDelta,
			satDelta,
			colorTempShift,
			drifted,
			reason,
		});

		if (drifted) {
			curr.drifted = true;
			curr.driftReasons.push(`씬 ${prev.sceneNumber}→${curr.sceneNumber} ${reason}`);
			warnings.push(`씬 ${prev.sceneNumber}→${curr.sceneNumber} 드리프트 감지: ${reason}`);
		}
	}

	const driftedScenes = sceneMetrics.filter(m => m.drifted).map(m => m.sceneNumber);
	const rerenderCommands = driftedScenes.map(n => `story render ${opts.storySlug} --scene ${n} --force`);
	const worstSheen: SlopSheenRisk = sceneMetrics.some(m => m.slopSheenRisk === "high")
		? "high"
		: sceneMetrics.some(m => m.slopSheenRisk === "medium")
			? "medium"
			: "low";
	const finalScore = Math.max(0, Math.min(100, continuityScore));

	return {
		passed: driftedScenes.length === 0 && finalScore >= 70,
		continuityScore: finalScore,
		slopSheenRisk: worstSheen,
		driftedScenes,
		rerenderCommands,
		sceneMetrics,
		transitions,
		warnings,
	};
}
