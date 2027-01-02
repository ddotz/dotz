import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { getBible } from "./bible.ts";
import {
	getPlatformSpec,
	isPlatform,
	type CharacterModeId,
	type DesignFormatId,
	type PlatformId,
	type SafeMargins,
	type StackId,
} from "./catalog.ts";
import {
	buildSurgicalTargets,
	COMMERCIAL_VISUAL_CHECKLIST,
	compareQcReports,
	computePacingRhythm,
	computeQualityScorecard,
	computeShotContinuity,
	evaluateCommercialGate,
	evaluateQcChecks,
	NON_CHARACTER_VISUAL_CHECKLIST,
	parseCropDetect,
	parseSafeZoneEdgeActivity,
	parseSceneChanges,
	parseSignalStats,
	parseSignalStatsFrames,
	parseSilenceDetect,
	resolveVisualChecklist,
	selectEffectiveSceneChanges,
	type BlackInterval,
	type CommercialGate,
	type CropDetectSummary,
	type FreezeInterval,
	type LoudnormMetrics,
	type PacingRhythmSummary,
	type QcCheck,
	type QcCheckChange,
	type QcComparisonReport,
	type QcReportComparable,
	type QcStatus,
	type QcVisualSignals,
	type QualityGrade,
	type QualityScorecard,
	type SafeZoneEdgeSummary,
	type SceneChangeEvent,
	type ScorecardAxis,
	type ScorecardAxisId,
	type ShotContinuityJump,
	type ShotContinuitySummary,
	type SignalFrameSample,
	type SignalStatsSummary,
	type SilenceInterval,
	type SurgicalTarget,
	type VideoProbeMeta,
	type VisualChecklistContext,
	type VisualChecklistProfile,
} from "./qc-checks.ts";
import { buildExtraPath, readStreamBounded } from "./store.ts";

export type { BlackInterval, CommercialGate, CropDetectSummary, FreezeInterval, LoudnormMetrics, PacingRhythmSummary, QcCheck, QcCheckChange, QcComparisonReport, QcReportComparable, QcStatus, QcVisualSignals, QualityGrade, QualityScorecard, SafeZoneEdgeSummary, SceneChangeEvent, ScorecardAxis, ScorecardAxisId, ShotContinuityJump, ShotContinuitySummary, SignalFrameSample, SignalStatsSummary, SilenceInterval, SurgicalTarget, VideoProbeMeta, VisualChecklistContext, VisualChecklistProfile };
export { COMMERCIAL_VISUAL_CHECKLIST, NON_CHARACTER_VISUAL_CHECKLIST, compareQcReports, computePacingRhythm, computeQualityScorecard, computeShotContinuity, evaluateCommercialGate, parseCropDetect, parseSafeZoneEdgeActivity, parseSceneChanges, parseSignalStats, parseSignalStatsFrames, parseSilenceDetect, resolveVisualChecklist, selectEffectiveSceneChanges };

export type QcCommandResult = { exitCode: number; stdout: string; stderr: string; timedOut?: boolean };
export type QcRunner = (cmd: string[], opts?: { timeoutMs?: number }) => QcCommandResult | Promise<QcCommandResult>;

export type RunVideoQcOptions = {
	platform?: PlatformId;
	bibleSlug?: string;
	characterMode?: CharacterModeId;
	format?: DesignFormatId;
	stack?: StackId;
	dataDir?: string;
	outDir?: string;
	silentOk?: boolean;
	skipStrip?: boolean;
	stripFps?: number;
	runner?: QcRunner;
	whichFn?: (bin: string) => string | null;
};

export type QcArtifacts = {
	outDir: string;
	contactSheet?: string;
	startFrame?: string;
	midFrame?: string;
	endFrame?: string;
	stripFps?: number;
	stripTileCount?: number;
};

export type VideoQcReport = {
	ok: boolean;
	status: QcStatus;
	visualReviewStatus: "pending";
	videoPath: string;
	platform?: PlatformId;
	bibleSlug?: string;
	meta?: VideoProbeMeta;
	blackIntervals: BlackInterval[];
	freezeIntervals: FreezeInterval[];
	silenceIntervals: SilenceInterval[];
	loudness?: LoudnormMetrics;
	cropSummary?: CropDetectSummary;
	signalStats?: SignalStatsSummary;
	shotContinuity?: ShotContinuitySummary;
	pacingRhythm?: PacingRhythmSummary;
	safeZoneEdge?: SafeZoneEdgeSummary;
	scorecard?: QualityScorecard;
	commercialGate?: CommercialGate;
	checks: QcCheck[];
	fixHints: string[];
	surgicalTargets: SurgicalTarget[];
	flywheelNote?: string;
	artifacts?: QcArtifacts;
	error?: string;
	summaryLines: string[];
};

const ANALYSIS_SCALE = "scale='if(gte(iw,ih),min(480,iw),-2)':'if(gte(iw,ih),-2,min(480,ih))':flags=fast_bilinear";
const SHEET_MAX_FRAMES = 24;
const STRIP_MAX_TILES = 36;
const FLYWHEEL_NOTE = "Flywheel 원칙: 동일 결함이 2회 이상 반복되면 개별 샷 수정 대신 시리즈 바이블·레퍼런스·프롬프트 규칙을 먼저 수리하세요.";
const SHEET_TILE_LONG = 224;
const SHOT_LONG = 720;
const JPEG_QUALITY = "5";
const STDERR_FILTER_LINE_RE =
	/black_start:|freeze_(?:start|duration|end):|silence_(?:start|end|duration):|\bcrop=\d+:\d+:\d+:\d+|lavfi\.scd\.time:|\[metadata@(?:sig|sztop|szbot|szright)\b.*(?:frame:|lavfi\.signalstats\.(?:YAVG|YLOW|YHIGH|SATAVG)=)/;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_FILTER_BYTES = 512 * 1024;
const MAX_TAIL_BYTES = 32 * 1024;

async function readBoundedStderr(stream: ReadableStream<Uint8Array> | null): Promise<string> {
	if (!stream) return "";
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const filterLines: string[] = [];
	const tailLines: string[] = [];
	let filterBytes = 0;
	let tailBytes = 0;
	let pending = "";

	const pushLine = (line: string) => {
		if (!line) return;
		const lineBytes = Buffer.byteLength(line, "utf8") + 1;
		if (STDERR_FILTER_LINE_RE.test(line)) {
			if (filterBytes + lineBytes <= MAX_FILTER_BYTES) {
				filterLines.push(line);
				filterBytes += lineBytes;
			}
			return;
		}
		tailLines.push(line);
		tailBytes += lineBytes;
		while (tailBytes > MAX_TAIL_BYTES && tailLines.length > 1) {
			const dropped = tailLines.shift()!;
			tailBytes -= Buffer.byteLength(dropped, "utf8") + 1;
		}
	};

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			pending += decoder.decode(value, { stream: true });
			const parts = pending.split(/\r?\n/);
			pending = parts.pop() ?? "";
			for (const line of parts) pushLine(line);
		}
		pending += decoder.decode();
		if (pending) pushLine(pending);
	} finally {
		reader.releaseLock();
	}

	const tail = tailLines.join("\n");
	if (filterLines.length === 0) return tail;
	return tail ? `${filterLines.join("\n")}\n${tail}` : filterLines.join("\n");
}

function createDefaultQcRunner(extraPath: string): QcRunner {
	return async (cmd: string[], opts: { timeoutMs?: number } = {}): Promise<QcCommandResult> => {
		const timeoutMs = opts.timeoutMs ?? 120_000;
		const proc = Bun.spawn(cmd, {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, PATH: extraPath },
			timeout: timeoutMs,
			killSignal: "SIGTERM",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			readStreamBounded(proc.stdout, MAX_STDOUT_BYTES),
			readBoundedStderr(proc.stderr),
			proc.exited,
		]);
		if (proc.signalCode === "SIGTERM") {
			const note = `명령 타임아웃 (${Math.round(timeoutMs / 1000)}초 초과, SIGTERM 종료)`;
			return { exitCode: exitCode || 124, stdout, stderr: stderr.trim() ? `${stderr.trim()}\n${note}` : note, timedOut: true };
		}
		return { exitCode, stdout, stderr };
	};
}

export function parseBlackDetect(stderr: string): BlackInterval[] {
	const out: BlackInterval[] = [];
	const re = /black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/g;
	for (const match of stderr.matchAll(re)) {
		const start = Number(match[1]);
		const end = Number(match[2]);
		const duration = Number(match[3]);
		if (Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(duration)) out.push({ start, end, duration });
	}
	return out;
}

export function parseFreezeDetect(stderr: string, fallbackDurationSec?: number): FreezeInterval[] {
	const out: FreezeInterval[] = [];
	let currentStart: number | null = null;
	let currentDuration: number | null = null;
	for (const line of stderr.split(/\r?\n/)) {
		const startMatch = /freeze_start:\s*([0-9.]+)/.exec(line);
		if (startMatch) {
			currentStart = Number(startMatch[1]);
			currentDuration = null;
			continue;
		}
		const durMatch = /freeze_duration:\s*([0-9.]+)/.exec(line);
		if (durMatch) {
			currentDuration = Number(durMatch[1]);
			continue;
		}
		const endMatch = /freeze_end:\s*([0-9.]+)/.exec(line);
		if (endMatch) {
			const end = Number(endMatch[1]);
			const start = currentStart ?? Math.max(0, end - (currentDuration ?? 0));
			const duration = currentDuration ?? Math.max(0, end - start);
			if (Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(duration)) out.push({ start, end, duration });
			currentStart = null;
			currentDuration = null;
		}
	}
	if (currentStart !== null && Number.isFinite(currentStart) && fallbackDurationSec && fallbackDurationSec > currentStart) {
		out.push({ start: currentStart, end: fallbackDurationSec, duration: Number((fallbackDurationSec - currentStart).toFixed(3)) });
	}
	return out;
}

function parseLoudField(raw: unknown): number | null | undefined {
	if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
	if (typeof raw === "string") {
		const trimmed = raw.trim().toLowerCase();
		if (trimmed === "-inf" || trimmed === "inf" || trimmed === "+inf") return null;
		const num = Number(trimmed);
		return Number.isFinite(num) ? num : undefined;
	}
	return undefined;
}

export function parseLoudnormJson(stderr: string): LoudnormMetrics | null {
	const matches = [...stderr.matchAll(/\{[^{}]*"input_i"[^{}]*\}/g)];
	if (matches.length === 0) return null;
	try {
		const parsed = JSON.parse(matches[matches.length - 1]![0]) as Record<string, unknown>;
		const inputI = parseLoudField(parsed.input_i);
		const inputTp = parseLoudField(parsed.input_tp);
		const inputLra = parseLoudField(parsed.input_lra);
		const inputThresh = parsed.input_thresh !== undefined ? parseLoudField(parsed.input_thresh) : undefined;
		if (inputI === undefined || inputTp === undefined || inputLra === undefined) return null;
		return { inputI, inputTp, inputLra, ...(inputThresh !== undefined ? { inputThresh } : {}) };
	} catch {
		return null;
	}
}

function parseFraction(raw: unknown): number {
	if (typeof raw !== "string" || !raw.includes("/")) return Number(raw) || 0;
	const [numStr, denStr] = raw.split("/");
	const num = Number(numStr);
	const den = Number(denStr);
	if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return 0;
	return Number((num / den).toFixed(3));
}

function extractRotation(video: Record<string, unknown>): number {
	const sideData = Array.isArray(video.side_data_list) ? (video.side_data_list as Record<string, unknown>[]) : [];
	for (const entry of sideData) {
		if (entry && entry.rotation !== undefined) {
			const rot = Number(entry.rotation);
			if (Number.isFinite(rot)) return rot;
		}
	}
	const tags = video.tags as Record<string, unknown> | undefined;
	if (tags && tags.rotate !== undefined) {
		const rot = Number(tags.rotate);
		if (Number.isFinite(rot)) return rot;
	}
	return 0;
}

function applySar(width: number, height: number, rawSar: unknown): [number, number] {
	if (typeof rawSar !== "string") return [width, height];
	const match = /^(\d+):(\d+)$/.exec(rawSar.trim());
	if (!match) return [width, height];
	const num = Number(match[1]);
	const den = Number(match[2]);
	if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0 || num === den) return [width, height];
	return [Math.round(width * (num / den)), height];
}

export function parseProbeJson(stdout: string): VideoProbeMeta | null {
	try {
		const parsed = JSON.parse(stdout) as { streams?: Record<string, unknown>[]; format?: Record<string, unknown> };
		const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
		const isAttached = (s: Record<string, unknown>) =>
			Boolean((s.disposition as Record<string, unknown> | undefined)?.attached_pic);
		const video =
			streams.find(s => s.codec_type === "video" && !isAttached(s) && s.codec_name !== "mjpeg" && s.codec_name !== "png") ??
			streams.find(s => s.codec_type === "video" && !isAttached(s)) ??
			streams.find(s => s.codec_type === "video");
		if (!video) return null;
		const audio = streams.find(s => s.codec_type === "audio");
		const formatDur = Number(parsed.format?.duration ?? 0);
		const streamDur = Number(video.duration ?? 0);
		const audioDur = Number(audio?.duration ?? 0);
		const durationSec = Number((Number.isFinite(formatDur) && formatDur > 0 ? formatDur : streamDur).toFixed(3));
		const validDur = Number.isFinite(durationSec) ? durationSec : 0;

		let fps = parseFraction(video.avg_frame_rate);
		if (!fps) {
			const rFps = parseFraction(video.r_frame_rate);
			if (rFps > 0 && rFps <= 240) {
				fps = rFps;
			} else {
				const nbFrames = Number(video.nb_frames ?? 0);
				fps = Number.isFinite(nbFrames) && nbFrames > 0 && validDur > 0 ? Number((nbFrames / validDur).toFixed(3)) : 0;
			}
		}

		const [sarW, sarH] = applySar(Number(video.width ?? 0), Number(video.height ?? 0), video.sample_aspect_ratio);
		const rotation = extractRotation(video);
		const swapped = Math.abs(Math.round(rotation)) % 180 === 90;
		const width = swapped ? sarH : sarW;
		const height = swapped ? sarW : sarH;

		const rawVideoBps = Number(video.bit_rate ?? 0);
		const videoBitrateBps = Number.isFinite(rawVideoBps) && rawVideoBps > 0 ? Math.round(rawVideoBps) : undefined;
		const rawFormatBps = Number(parsed.format?.bit_rate ?? 0);
		const rawFormatSize = Number(parsed.format?.size ?? 0);
		const formatBitrateBps =
			Number.isFinite(rawFormatBps) && rawFormatBps > 0
				? Math.round(rawFormatBps)
				: Number.isFinite(rawFormatSize) && rawFormatSize > 0 && validDur > 0
					? Math.round((rawFormatSize * 8) / validDur)
					: undefined;
		const rawAudioBps = Number(audio?.bit_rate ?? 0);
		const audioBps = Number.isFinite(rawAudioBps) && rawAudioBps > 0 ? rawAudioBps : 0;
		const effectiveVideoBps =
			videoBitrateBps ??
			(formatBitrateBps !== undefined
				? formatBitrateBps > audioBps
					? formatBitrateBps - audioBps
					: formatBitrateBps
				: undefined);
		const bitsPerPixel =
			effectiveVideoBps !== undefined && width > 0 && height > 0 && fps > 0
				? Number((effectiveVideoBps / (width * height * fps)).toFixed(4))
				: undefined;

		return {
			codec: String(video.codec_name ?? "unknown"),
			pixFmt: String(video.pix_fmt ?? "unknown"),
			width,
			height,
			fps,
			durationSec: validDur,
			...(Number.isFinite(streamDur) && streamDur > 0 ? { videoDurationSec: Number(streamDur.toFixed(3)) } : {}),
			...(Number.isFinite(audioDur) && audioDur > 0 ? { audioDurationSec: Number(audioDur.toFixed(3)) } : {}),
			...(rotation !== 0 ? { rotation } : {}),
			hasAudio: Boolean(audio),
			...(audio?.codec_name ? { audioCodec: String(audio.codec_name) } : {}),
			...(audio?.sample_rate ? { sampleRate: Number(audio.sample_rate) } : {}),
			...(audio?.channels ? { channels: Number(audio.channels) } : {}),
			...(videoBitrateBps !== undefined ? { videoBitrateBps } : {}),
			...(formatBitrateBps !== undefined ? { formatBitrateBps } : {}),
			...(bitsPerPixel !== undefined ? { bitsPerPixel } : {}),
		};
	} catch {
		return null;
	}
}

function computeAnalysisDims(width: number, height: number): { width: number; height: number } {
	if (width <= 0 || height <= 0) return { width: 0, height: 0 };
	if (width >= height) {
		const w = Math.min(480, width);
		const h = Math.max(2, Math.round(((height * w) / width) / 2) * 2);
		return { width: w, height: h };
	}
	const h = Math.min(480, height);
	const w = Math.max(2, Math.round(((width * h) / height) / 2) * 2);
	return { width: w, height: h };
}

function buildAnalysisFilterComplex(
	meta: VideoProbeMeta,
	platform: PlatformId | undefined,
	sheetFilter: string | null,
): { filterComplex: string; nullMaps: string[] } {
	const isSubSecond = meta.durationSec < 1;
	const sigSampler = isSubSecond
		? "select='eq(n,0)'"
		: `fps=${meta.durationSec > 60 ? Number(Math.max(0.25, 60 / meta.durationSec).toFixed(4)) : 2}`;
	const edgeSampler = isSubSecond
		? "select='eq(n,0)'"
		: `fps=${meta.durationSec > 30 ? Number(Math.max(0.2, 30 / meta.durationSec).toFixed(4)) : 1}`;
	const splits: string[] = ["[va]", "[vm]"];
	if (platform) splits.push("[ve]");
	if (sheetFilter) splits.push("[vs]");

	const chains: string[] = [
		`[0:V:0]${ANALYSIS_SCALE},format=yuv420p,split=${splits.length}${splits.join("")}`,
		`[va]blackdetect=d=0.25:pix_th=0.10,freezedetect=n=-60dB:d=1.0,scdet=t=5[vnull]`,
		`[vm]${sigSampler},cropdetect=limit=24:round=2:reset=0:skip=0,signalstats,metadata@sig=mode=print[vsig]`,
	];
	const nullMaps = ["[vnull]", "[vsig]"];

	if (platform) {
		const m = getPlatformSpec(platform).safeMargins;
		const topH = `min(ih\\,max(4\\,trunc(ih*${m.top}/2)*2))`;
		const botH = `min(ih\\,max(4\\,trunc(ih*${m.bottom}/2)*2))`;
		const rightW = `min(iw\\,max(4\\,trunc(iw*${m.right}/2)*2))`;
		chains.push(
			`[ve]${edgeSampler},format=gray,split=3[zt][zb][zr]`,
			`[zt]crop=iw:${topH}:0:0,edgedetect=low=0.1:high=0.3,signalstats,metadata@sztop=mode=print:key=lavfi.signalstats.YAVG[ot]`,
			`[zb]crop=iw:${botH}:0:ih-${botH},edgedetect=low=0.1:high=0.3,signalstats,metadata@szbot=mode=print:key=lavfi.signalstats.YAVG[ob]`,
			`[zr]crop=${rightW}:ih:iw-${rightW}:0,edgedetect=low=0.1:high=0.3,signalstats,metadata@szright=mode=print:key=lavfi.signalstats.YAVG[or]`,
		);
		nullMaps.push("[ot]", "[ob]", "[or]");
	}

	if (sheetFilter) {
		chains.push(`[vs]${sheetFilter}[sheet]`);
	}

	return { filterComplex: chains.join(";"), nullMaps };
}

function buildSafeZoneFilter(margins: SafeMargins): string {
	const midH = Number((1 - margins.top - margins.bottom).toFixed(4));
	const safeW = Number((1 - margins.left - margins.right).toFixed(4));
	const bottomY = Number((1 - margins.bottom).toFixed(4));
	const rightX = Number((1 - margins.right).toFixed(4));
	return [
		`drawbox=x=0:y=0:w=iw:h=ih*${margins.top}:color=red@0.28:t=fill`,
		`drawbox=x=0:y=ih*${bottomY}:w=iw:h=ih*${margins.bottom}:color=red@0.28:t=fill`,
		`drawbox=x=0:y=ih*${margins.top}:w=iw*${margins.left}:h=ih*${midH}:color=orange@0.32:t=fill`,
		`drawbox=x=iw*${rightX}:y=ih*${margins.top}:w=iw*${margins.right}:h=ih*${midH}:color=orange@0.32:t=fill`,
		`drawbox=x=iw*${margins.left}:y=ih*${margins.top}:w=iw*${safeW}:h=ih*${midH}:color=black@0.75:t=max(4\\,round(ih/200))`,
		`drawbox=x=iw*${margins.left}:y=ih*${margins.top}:w=iw*${safeW}:h=ih*${midH}:color=lime@0.9:t=max(2\\,round(ih/400))`,
	].join(",");
}

function buildContactSheetFilter(
	meta: VideoProbeMeta,
	safeBox: string,
	stripFps?: number,
): { filter: string; tileCount: number; effectiveFps: number } {
	const actualDur = Math.max(0.001, meta.durationSec);
	const isSubSecond = actualDur < 1;
	let sampleFpsStr: string;
	let frameCount: number;
	let effectiveFps: number;

	if (stripFps !== undefined) {
		const desired = isSubSecond ? 1 : Math.max(1, Math.ceil(actualDur * stripFps));
		frameCount = Math.min(STRIP_MAX_TILES, desired);
		effectiveFps = desired > STRIP_MAX_TILES ? Number((STRIP_MAX_TILES / actualDur).toFixed(6)) : stripFps;
		sampleFpsStr = String(effectiveFps);
	} else {
		sampleFpsStr = actualDur > SHEET_MAX_FRAMES ? Math.max(1e-6, SHEET_MAX_FRAMES / actualDur).toFixed(6) : "1";
		effectiveFps = Number(sampleFpsStr);
		frameCount = isSubSecond ? 1 : Math.max(1, Math.min(SHEET_MAX_FRAMES, Math.ceil(actualDur * effectiveFps)));
	}

	const cols = frameCount >= 20 ? 6 : Math.min(6, Math.max(1, Math.ceil(Math.sqrt(frameCount))));
	const rows = Math.max(1, Math.ceil(frameCount / cols));
	const filter = [
		isSubSecond ? "select='eq(n,0)'" : `fps=${sampleFpsStr}`,
		`scale='if(gte(iw,ih),${SHEET_TILE_LONG},-2)':'if(gte(iw,ih),-2,${SHEET_TILE_LONG})'`,
		...(safeBox ? [safeBox] : []),
		`tile=${cols}x${rows}:padding=4:color=black`,
	].join(",");
	return { filter, tileCount: frameCount, effectiveFps };
}

async function generateShotArtifacts(
	videoPath: string,
	meta: VideoProbeMeta,
	safeBox: string,
	outDir: string,
	contactSheet: string,
	runner: QcRunner,
): Promise<{ artifacts: QcArtifacts; failedNames: string[] }> {
	const actualDur = Math.max(0.001, meta.durationSec);
	const safeEndCap = Math.max(0, actualDur - Math.min(0.1, actualDur * 0.15));
	const frameFilter = [
		`scale='if(gte(iw,ih),min(${SHOT_LONG},iw),-2)':'if(gte(iw,ih),-2,min(${SHOT_LONG},ih))'`,
		...(safeBox ? [safeBox] : []),
	].join(",");
	const shots: { key: "startFrame" | "midFrame" | "endFrame"; name: string; ts: number }[] = [
		{ key: "startFrame", name: "qc-start.jpg", ts: Math.min(actualDur * 0.05, safeEndCap) },
		{ key: "midFrame", name: "qc-mid.jpg", ts: Math.min(actualDur * 0.5, safeEndCap) },
		{ key: "endFrame", name: "qc-end.jpg", ts: Math.max(0, Math.min(actualDur * 0.9, safeEndCap)) },
	];

	const shotsCmd = [
		"ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		...shots.flatMap(shot => ["-threads", "1", "-ss", shot.ts.toFixed(3), "-i", videoPath]),
		...shots.flatMap((shot, idx) => [
			"-map", `${idx}:V:0`, "-vf", frameFilter, "-frames:v", "1", "-q:v", JPEG_QUALITY, join(outDir, shot.name),
		]),
	];
	const shotsRes = await runner(shotsCmd, { timeoutMs: 45_000 });

	const failedNames: string[] = [];
	const artifacts: QcArtifacts = { outDir };
	if (existsSync(contactSheet)) artifacts.contactSheet = contactSheet;
	else failedNames.push("qc-contact-sheet.jpg");

	for (const shot of shots) {
		const target = join(outDir, shot.name);
		if (shotsRes.exitCode === 0 && existsSync(target)) artifacts[shot.key] = target;
		else failedNames.push(shot.name);
	}
	return { artifacts, failedNames };
}

function overallStatus(checks: readonly QcCheck[]): QcStatus {
	if (checks.some(c => c.status === "fail")) return "fail";
	if (checks.some(c => c.status === "warn")) return "warn";
	return "pass";
}

function errorReport(
	videoPath: string,
	error: string,
	fixHints: string[] = [],
	visualCtx?: VisualChecklistContext,
): VideoQcReport {
	const resolvedChecklist = resolveVisualChecklist(visualCtx);
	return {
		ok: false,
		status: "fail",
		visualReviewStatus: "pending",
		videoPath,
		blackIntervals: [],
		freezeIntervals: [],
		silenceIntervals: [],
		commercialGate: {
			scope: "technical-hygiene",
			visualReviewStatus: "pending",
			ready: false,
			minScore: 85,
			score: 0,
			grade: "F",
			blockers: [error],
			visualChecklistProfile: resolvedChecklist.profile,
			visualChecklist: resolvedChecklist.items,
		},
		checks: [],
		fixHints,
		surgicalTargets: [],
		flywheelNote: FLYWHEEL_NOTE,
		error,
		summaryLines: [`QC 실패: ${error}`, ...fixHints.map(h => `조치: ${h}`)],
	};
}

export async function runVideoQc(videoPath: string, opts: RunVideoQcOptions = {}): Promise<VideoQcReport> {
	const absVideo = resolve(videoPath);
	const extraPath = buildExtraPath();
	const whichFn = opts.whichFn ?? (bin => Bun.which(bin, { PATH: extraPath }));

	if (opts.stripFps !== undefined && (!Number.isFinite(opts.stripFps) || opts.stripFps <= 0 || opts.stripFps > 10)) {
		return errorReport(absVideo, `유효하지 않은 --strip-fps 값이에요: ${opts.stripFps} (0 < N <= 10 필요)`);
	}

	if (!opts.runner) {
		const hasFfprobe = Boolean(whichFn("ffprobe"));
		const hasFfmpeg = Boolean(whichFn("ffmpeg"));
		if (!hasFfprobe || !hasFfmpeg) {
			const missing = [!hasFfprobe ? "ffprobe" : "", !hasFfmpeg ? "ffmpeg" : ""].filter(Boolean).join(", ");
			return errorReport(absVideo, `영상 실측 QC에 필요한 도구가 없어요: ${missing} 미설치`, ["brew install ffmpeg"]);
		}
		if (!existsSync(absVideo)) return errorReport(absVideo, `영상 파일을 찾을 수 없어요: ${absVideo}`);
	}

	let platform = opts.platform;
	let characterMode = opts.characterMode;
	let format = opts.format;
	let stack = opts.stack;
	if (opts.bibleSlug) {
		if (!opts.dataDir) return errorReport(absVideo, `바이블(${opts.bibleSlug}) 조회를 위한 dataDir이 없어요`);
		const bible = getBible(opts.dataDir, opts.bibleSlug);
		if (!bible) return errorReport(absVideo, `바이블을 찾을 수 없어요: ${opts.bibleSlug}`);
		if (platform && platform !== bible.platform) {
			return errorReport(absVideo, `플랫폼 불일치: --platform ${platform}와 바이블(${bible.slug})의 platform ${bible.platform}이(가) 달라요`);
		}
		if (!platform && isPlatform(bible.platform)) platform = bible.platform;
		if (!characterMode) characterMode = bible.characterMode;
		if (!format) format = bible.format;
		if (!stack) stack = bible.stack;
	}
	const visualCtx: VisualChecklistContext = {
		...(characterMode !== undefined ? { characterMode } : {}),
		...(format !== undefined ? { format } : {}),
		...(stack !== undefined ? { stack } : {}),
	};

	const runner = opts.runner ?? createDefaultQcRunner(extraPath);
	const probeRes = await runner(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", absVideo], { timeoutMs: 30_000 });
	if (probeRes.exitCode !== 0) {
		return errorReport(absVideo, `ffprobe 실행 실패: ${probeRes.stderr.trim() || `exit ${probeRes.exitCode}`}`);
	}
	const meta = parseProbeJson(probeRes.stdout);
	if (!meta) return errorReport(absVideo, "ffprobe 출력에서 비디오 스트림 메타데이터를 읽지 못했어요");

	const safeBox = platform ? buildSafeZoneFilter(getPlatformSpec(platform).safeMargins) : "";
	const stem = basename(absVideo, extname(absVideo));
	const outDir = opts.outDir ? resolve(opts.outDir) : join(dirname(absVideo), `${stem}.qc`);
	const contactSheet = join(outDir, "qc-contact-sheet.jpg");
	if (!opts.skipStrip) mkdirSync(outDir, { recursive: true });

	const audioFilter = "silencedetect=noise=-42dB:d=1.2,loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json";
	const analysisTimeoutMs = Math.max(120_000, Math.min(600_000, Math.ceil(meta.durationSec * 1500)));
	const sheetSpec = !opts.skipStrip ? buildContactSheetFilter(meta, safeBox, opts.stripFps) : null;
	const { filterComplex, nullMaps } = buildAnalysisFilterComplex(meta, platform, sheetSpec ? sheetSpec.filter : null);
	const analysisCmd = [
		"ffmpeg", "-nostdin", "-hide_banner", "-nostats",
		...(!opts.skipStrip ? ["-y"] : []),
		"-threads", "4", "-i", absVideo,
		"-filter_complex", filterComplex,
		...nullMaps.flatMap(label => ["-map", label]),
		...(meta.hasAudio ? ["-map", "0:a:0", "-af", audioFilter] : ["-an"]),
		"-f", "null", "-",
		...(!opts.skipStrip ? ["-map", "[sheet]", "-frames:v", "1", "-q:v", JPEG_QUALITY, contactSheet] : []),
	];
	const analysisRes = await runner(analysisCmd, { timeoutMs: analysisTimeoutMs });
	if (analysisRes.exitCode !== 0) {
		const reason = analysisRes.timedOut ? analysisRes.stderr.trim() : analysisRes.stderr.trim().slice(-400) || `exit ${analysisRes.exitCode}`;
		return errorReport(absVideo, `ffmpeg 실측 분석 실패: ${reason}`);
	}

	const analysisDims = computeAnalysisDims(meta.width, meta.height);
	const blackIntervals = parseBlackDetect(analysisRes.stderr);
	const freezeIntervals = parseFreezeDetect(analysisRes.stderr, meta.durationSec);
	const silenceIntervals = meta.hasAudio ? parseSilenceDetect(analysisRes.stderr, meta.durationSec) : [];
	const loudness = meta.hasAudio ? parseLoudnormJson(analysisRes.stderr) : null;
	const cropSummary = parseCropDetect(analysisRes.stderr, analysisDims.width, analysisDims.height);
	const signalFrames = parseSignalStatsFrames(analysisRes.stderr);
	const signalStats = parseSignalStats(analysisRes.stderr);
	const rawSceneChanges = parseSceneChanges(analysisRes.stderr);
	const effectiveScenes = selectEffectiveSceneChanges(rawSceneChanges, signalStats, meta.durationSec);
	const sceneChanges = effectiveScenes.events;
	const shotContinuity = computeShotContinuity(signalFrames, sceneChanges);
	const safeZoneEdge = platform ? parseSafeZoneEdgeActivity(analysisRes.stderr) : null;
	const pacingRhythm = computePacingRhythm(meta, platform, sceneChanges, {
		thresholdUsed: effectiveScenes.thresholdUsed,
		darkFallbackApplied: effectiveScenes.darkFallbackApplied,
	});
	const checks = evaluateQcChecks(absVideo, meta, platform, blackIntervals, freezeIntervals, silenceIntervals, loudness, Boolean(opts.silentOk), {
		cropSummary,
		signalStats,
		signalFrames,
		shotContinuity,
		sceneChanges,
		sceneChangeThresholdUsed: effectiveScenes.thresholdUsed,
		darkSceneFallbackApplied: effectiveScenes.darkFallbackApplied,
		safeZoneEdge,
	});
	const surgicalTargets = buildSurgicalTargets(meta, checks, blackIntervals, freezeIntervals, silenceIntervals, loudness, shotContinuity);

	let artifacts: QcArtifacts | undefined;
	if (!opts.skipStrip) {
		const generated = await generateShotArtifacts(absVideo, meta, safeBox, outDir, contactSheet, runner);
		artifacts = {
			...generated.artifacts,
			...(sheetSpec ? { stripFps: sheetSpec.effectiveFps, stripTileCount: sheetSpec.tileCount } : {}),
		};
		if (generated.failedNames.length > 0) {
			checks.push({
				id: "visual_artifacts",
				status: "warn",
				summary: `일부 육안 검수 이미지 생성 실패: ${generated.failedNames.join(", ")}`,
				fixHint: "ffmpeg 디코딩 오류나 출력 폴더 권한을 확인한 뒤 qc를 다시 실행하세요",
			});
		}
	}

	const scorecard = computeQualityScorecard({
		meta,
		checks,
		loudness,
		blackIntervals,
		freezeIntervals,
		silenceIntervals,
		cropSummary,
		signalStats,
		pacingRhythm,
		safeZoneEdge,
	});
	const commercialGate = evaluateCommercialGate(scorecard, checks, visualCtx);
	const resolvedChecklist = resolveVisualChecklist(visualCtx);

	const status = overallStatus(checks);
	const fixHints = [...new Set(checks.map(c => c.fixHint).filter((v): v is string => Boolean(v)))];
	const flywheelNote = status === "fail" ? FLYWHEEL_NOTE : undefined;
	const axisSummary = `기술 ${scorecard.axes.technical.score}/20 · 오디오 ${scorecard.axes.audio.score}/20 · 시각 ${scorecard.axes.visual.score}/20 · 페이싱 ${scorecard.axes.pacing.score}/20 · 플랫폼 ${scorecard.axes.platformReadiness.score}/20`;
	const gateLine = `  상용 게이트: ${commercialGate.ready ? "READY" : "NOT READY"} (${commercialGate.score}/${commercialGate.minScore}, ${commercialGate.grade}, 기술 위생 전용 · 육안 검수 ${commercialGate.visualReviewStatus}${commercialGate.blockers.length > 0 ? ` · 차단 ${commercialGate.blockers.length}건` : ""})`;
	const summaryLines: string[] = [
		`QC 판정: ${status.toUpperCase()} | 기술 위생 점수 ${scorecard.totalScore}/100 (${scorecard.grade}${scorecard.cappedByFail ? ", fail 상한" : ""}) · 아트 디렉션·연출 육안 검수 별도 필요 | ${basename(absVideo)}${platform ? ` (${platform})` : ""} | ${meta.width}x${meta.height} ${meta.fps}fps ${meta.durationSec}s ${meta.pixFmt}`,
		`  5축 점수: ${axisSummary}`,
		gateLine,
		...commercialGate.blockers.map(b => `    - 차단: ${b}`),
		...checks.map(c => `  [${c.status.toUpperCase()}] ${c.id}: ${c.summary}`),
		...(artifacts?.contactSheet ? [`[file] ${artifacts.contactSheet}`] : []),
		`  육안 체크리스트 (${commercialGate.visualChecklist.length}항목 · ${resolvedChecklist.summaryLabel})`,
		...(surgicalTargets.length > 0
			? [
				`국소 재렌더 대상 (${surgicalTargets.length}건):`,
				...surgicalTargets.map(t => `  - [${t.severity.toUpperCase()}] ${t.startSec}s~${t.endSec}s (${t.checkId}): ${t.action}`),
			]
			: []),
		...(fixHints.length > 0 ? ["수정 힌트:", ...fixHints.map(h => `  - ${h}`)] : []),
		...(flywheelNote ? [flywheelNote] : []),
	];

	return {
		ok: status !== "fail",
		status,
		visualReviewStatus: "pending",
		videoPath: absVideo,
		...(platform ? { platform } : {}),
		...(opts.bibleSlug ? { bibleSlug: opts.bibleSlug } : {}),
		meta,
		blackIntervals,
		freezeIntervals,
		silenceIntervals,
		...(loudness ? { loudness } : {}),
		...(cropSummary ? { cropSummary } : {}),
		...(signalStats ? { signalStats } : {}),
		shotContinuity,
		pacingRhythm,
		...(safeZoneEdge ? { safeZoneEdge } : {}),
		scorecard,
		commercialGate,
		checks,
		fixHints,
		surgicalTargets,
		...(flywheelNote ? { flywheelNote } : {}),
		...(artifacts ? { artifacts } : {}),
		summaryLines,
	};
}
