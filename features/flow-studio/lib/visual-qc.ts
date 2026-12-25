import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { probeVideoStream } from "./video-assemble.ts";
import { verifyRenderedClip } from "./video-fx.ts";

export type VisualQcResult = {
	passed: boolean;
	consistencyScore: number;
	keyframeMatchScore: number | null;
	internalStabilityScore: number;
	durationSec: number;
	blackSec: number;
	frozenSec: number;
	contactSheetPath?: string;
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

	const warnings = [...basic.warnings];
	if (keyframeMatchScore !== null && keyframeMatchScore < 58) {
		warnings.push(`키프레임 대비 오프닝 일치도가 낮아요 (${keyframeMatchScore}/100 — 화풍·조명 드리프트 의심)`);
	}
	if (internalStabilityScore < 52) {
		warnings.push(`씬 시작↔종료 간 톤/구도 급변 감지 (${internalStabilityScore}/100)`);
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
		durationSec: basic.durationSec,
		blackSec: basic.blackSec,
		frozenSec: basic.frozenSec,
		...(contactSheetPath ? { contactSheetPath } : {}),
		warnings,
	};
}
