import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { getBible } from "./bible.ts";
import { getPlatformSpec, isPlatform, type PlatformId, type SafeMargins } from "./catalog.ts";
import { buildExtraPath, shellQuote } from "./store.ts";

export type QcStatus = "pass" | "warn" | "fail";

export type QcCheck = { id: string; status: QcStatus; summary: string; detail?: string; fixHint?: string };
export type BlackInterval = { start: number; end: number; duration: number };
export type FreezeInterval = { start: number; end: number; duration: number };
export type LoudnormMetrics = { inputI: number | null; inputTp: number | null; inputLra: number | null; inputThresh?: number | null };

export type VideoProbeMeta = {
	codec: string;
	pixFmt: string;
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	rotation?: number;
	hasAudio: boolean;
	audioCodec?: string;
	sampleRate?: number;
	channels?: number;
};

export type QcCommandResult = { exitCode: number; stdout: string; stderr: string; timedOut?: boolean };
export type QcRunner = (cmd: string[], opts?: { timeoutMs?: number }) => QcCommandResult | Promise<QcCommandResult>;

export type RunVideoQcOptions = {
	platform?: PlatformId;
	bibleSlug?: string;
	dataDir?: string;
	outDir?: string;
	silentOk?: boolean;
	skipStrip?: boolean;
	runner?: QcRunner;
	whichFn?: (bin: string) => string | null;
};

export type QcArtifacts = {
	outDir: string;
	contactSheet?: string;
	startFrame?: string;
	midFrame?: string;
	endFrame?: string;
};

export type VideoQcReport = {
	ok: boolean;
	status: QcStatus;
	videoPath: string;
	platform?: PlatformId;
	bibleSlug?: string;
	meta?: VideoProbeMeta;
	blackIntervals: BlackInterval[];
	freezeIntervals: FreezeInterval[];
	loudness?: LoudnormMetrics;
	checks: QcCheck[];
	fixHints: string[];
	artifacts?: QcArtifacts;
	error?: string;
	summaryLines: string[];
};

const MODERN_ALT_CODECS = new Set(["hevc", "av1", "vp9"]);
const ANALYSIS_SCALE = "scale='if(gte(iw,ih),min(480,iw),-2)':'if(gte(iw,ih),-2,min(480,ih))':flags=fast_bilinear";
const SHEET_MAX_FRAMES = 24;
const SHEET_TILE_LONG = 224;
const SHOT_LONG = 720;
const JPEG_QUALITY = "5";
const STDERR_FILTER_LINE_RE = /black_start:|freeze_(?:start|duration|end):/;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_FILTER_BYTES = 256 * 1024;
const MAX_TAIL_BYTES = 32 * 1024;

async function readBoundedText(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
	if (!stream) return "";
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const parts: string[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			if (total < maxBytes) {
				const slice = total + value.byteLength > maxBytes ? value.subarray(0, maxBytes - total) : value;
				parts.push(decoder.decode(slice, { stream: true }));
				total += slice.byteLength;
			}
		}
		const tail = decoder.decode();
		if (tail && total < maxBytes) parts.push(tail);
	} finally {
		reader.releaseLock();
	}
	return parts.join("");
}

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
			readBoundedText(proc.stdout, MAX_STDOUT_BYTES),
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
		return {
			codec: String(video.codec_name ?? "unknown"),
			pixFmt: String(video.pix_fmt ?? "unknown"),
			width: swapped ? sarH : sarW,
			height: swapped ? sarW : sarH,
			fps,
			durationSec: validDur,
			...(rotation !== 0 ? { rotation } : {}),
			hasAudio: Boolean(audio),
			...(audio?.codec_name ? { audioCodec: String(audio.codec_name) } : {}),
			...(audio?.sample_rate ? { sampleRate: Number(audio.sample_rate) } : {}),
			...(audio?.channels ? { channels: Number(audio.channels) } : {}),
		};
	} catch {
		return null;
	}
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

function evaluateAudioCheck(
	qIn: string,
	outDir: string,
	stem: string,
	meta: VideoProbeMeta,
	loudness: LoudnormMetrics | null,
	silentOk: boolean,
): QcCheck {
	const loudOut = shellQuote(join(outDir, `${stem}-loudnorm.mp4`));
	const audioOut = shellQuote(join(outDir, `${stem}-audio.mp4`));
	const loudFix = `ffmpeg -y -i ${qIn} -c:v copy -af "loudnorm=I=-14:TP=-1.5:LRA=11" -ar 48000 -c:a aac -b:a 192k ${loudOut}`;

	if (!meta.hasAudio) {
		return {
			id: "audio_loudness",
			status: silentOk ? "pass" : "warn",
			summary: silentOk ? "오디오 트랙 없음 (--silent-ok 허용)" : "오디오 트랙이 없어요 (의도된 무음이면 --silent-ok 사용)",
			...(!silentOk
				? { fixHint: `ffmpeg -y -i ${qIn} -i <audio.wav> -map 0:V:0 -map 1:a:0 -c:v copy -ar 48000 -c:a aac -b:a 192k -shortest ${audioOut} (의도된 무음이면 --silent-ok 사용)` }
				: {}),
		};
	}
	if (!loudness) {
		return { id: "audio_loudness", status: "fail", summary: "오디오 음압 측정 결과를 읽지 못했어요", fixHint: loudFix };
	}
	if (loudness.inputI === null) {
		if (silentOk) return { id: "audio_loudness", status: "pass", summary: "완전 무음 오디오 트랙 (--silent-ok 허용)" };
		if (meta.durationSec < 0.5 && loudness.inputTp !== null && loudness.inputTp > -60) {
			return {
				id: "audio_loudness",
				status: "warn",
				summary: `영상이 짧아(<0.5s) EBU R128 400ms 게이팅 통합 음압을 측정할 수 없어요 (TP ${loudness.inputTp} dBTP)`,
			};
		}
		return {
			id: "audio_loudness",
			status: "fail",
			summary: "완전 무음 오디오 트랙이에요 (통합 음압 측정 불가)",
			fixHint: `BGM·나레이션 오디오를 합성하거나 의도된 무음이면 --silent-ok로 재검수하세요 (예: ffmpeg -y -i ${qIn} -i <audio.wav> -map 0:V:0 -map 1:a:0 -c:v copy -ar 48000 -c:a aac -b:a 192k -shortest ${audioOut})`,
		};
	}
	if (loudness.inputTp !== null && loudness.inputTp > 0.0) {
		return {
			id: "audio_loudness",
			status: "fail",
			summary: `오디오 디지털 클리핑 탐지 (${loudness.inputI} LUFS, TP ${loudness.inputTp} dBTP > 0.0 dBTP)`,
			fixHint: loudFix,
		};
	}
	if (loudness.inputI < -24 || loudness.inputI > -8) {
		return {
			id: "audio_loudness",
			status: "fail",
			summary: `통합 음압 범위 이탈 (${loudness.inputI} LUFS, TP ${loudness.inputTp ?? "N/A"} dBTP; 목표 -14 LUFS)`,
			fixHint: loudFix,
		};
	}
	if (loudness.inputI < -16.5 || loudness.inputI > -11.5 || (loudness.inputTp !== null && loudness.inputTp > -1.0)) {
		return {
			id: "audio_loudness",
			status: "warn",
			summary: `통합 음압 권장 범위 벗어남 (${loudness.inputI} LUFS, TP ${loudness.inputTp ?? "N/A"} dBTP; 목표 -14 LUFS / TP <= -1.0)`,
			fixHint: loudFix,
		};
	}
	return { id: "audio_loudness", status: "pass", summary: `오디오 음압 정상 (${loudness.inputI} LUFS, TP ${loudness.inputTp ?? "N/A"} dBTP)` };
}

function evaluateChecks(
	videoPath: string,
	meta: VideoProbeMeta,
	platform: PlatformId | undefined,
	blackIntervals: BlackInterval[],
	freezeIntervals: FreezeInterval[],
	loudness: LoudnormMetrics | null,
	silentOk: boolean,
): QcCheck[] {
	const videoDir = dirname(videoPath);
	const stem = basename(videoPath, extname(videoPath));
	const qIn = shellQuote(videoPath);
	const audioArgs = meta.hasAudio ? (meta.audioCodec === "aac" ? "-c:a copy" : "-c:a aac -b:a 192k") : "-an";
	const checks: QcCheck[] = [];

	if (!platform) {
		checks.push({
			id: "platform_unset",
			status: "warn",
			summary: "플랫폼(--platform)과 바이블(--bible)이 미지정돼 비율·세이프존 기준 검사를 건너뛰었어요",
			fixHint: "--platform youtube|shorts|reels|square 또는 --bible <slug>를 지정해 재검수하세요",
		});
	}

	const h264Out = shellQuote(join(videoDir, `${stem}-h264-yuv420p.mp4`));
	const h264Fix = `ffmpeg -y -i ${qIn} -c:v libx264 -pix_fmt yuv420p -crf 18 ${audioArgs} ${h264Out}`;
	if (meta.pixFmt !== "yuv420p") {
		checks.push({
			id: "codec_pixel_format",
			status: "fail",
			summary: `픽셀 포맷이 ${meta.pixFmt}예요 (모바일·SNS 호환을 위해 yuv420p 필요)`,
			detail: `codec=${meta.codec}, pix_fmt=${meta.pixFmt}`,
			fixHint: h264Fix,
		});
	} else if (meta.codec === "h264") {
		checks.push({ id: "codec_pixel_format", status: "pass", summary: `코덱·픽셀 포맷 정상 (${meta.codec}, ${meta.pixFmt})` });
	} else if (MODERN_ALT_CODECS.has(meta.codec)) {
		checks.push({
			id: "codec_pixel_format",
			status: "warn",
			summary: `코덱 호환성 주의 (${meta.codec}, ${meta.pixFmt} — 범용 호환은 h264 권장)`,
			detail: `codec=${meta.codec}, pix_fmt=${meta.pixFmt}`,
			fixHint: h264Fix,
		});
	} else {
		checks.push({
			id: "codec_pixel_format",
			status: "fail",
			summary: `비표준 코덱이에요 (${meta.codec}, ${meta.pixFmt} — 범용 호환을 위해 h264 필요)`,
			detail: `codec=${meta.codec}, pix_fmt=${meta.pixFmt}`,
			fixHint: h264Fix,
		});
	}

	if (meta.width <= 0 || meta.height <= 0) {
		checks.push({ id: "aspect_resolution", status: "fail", summary: "비디오 해상도를 확인할 수 없어요" });
	} else if (platform) {
		const spec = getPlatformSpec(platform);
		const ratioDiff = Math.abs(meta.width / meta.height - spec.width / spec.height) / (spec.width / spec.height);
		if (ratioDiff > 0.03) {
			const fitOut = shellQuote(join(videoDir, `${stem}-${platform}.mp4`));
			checks.push({
				id: "aspect_resolution",
				status: "fail",
				summary: `비율 불일치 (${meta.width}x${meta.height}, 기대 ${spec.aspect} ${spec.width}x${spec.height})`,
				fixHint: `ffmpeg -y -i ${qIn} -vf "scale=${spec.width}:${spec.height}:force_original_aspect_ratio=decrease,pad=${spec.width}:${spec.height}:(ow-iw)/2:(oh-ih)/2:black" -c:v libx264 -pix_fmt yuv420p ${audioArgs} ${fitOut}`,
			});
		} else if (Math.min(meta.width, meta.height) < 720) {
			checks.push({
				id: "aspect_resolution",
				status: "warn",
				summary: `해상도가 낮아요 (${meta.width}x${meta.height}, 짧은 변 720px 이상 권장)`,
				fixHint: `${spec.width}x${spec.height} 해상도로 재렌더를 권장해요`,
			});
		} else {
			checks.push({
				id: "aspect_resolution",
				status: "pass",
				summary: `해상도·비율 정상 (${meta.width}x${meta.height}, ${spec.aspect}${meta.rotation ? `, rotation=${meta.rotation}` : ""})`,
			});
		}
	} else if (Math.min(meta.width, meta.height) < 720) {
		checks.push({ id: "aspect_resolution", status: "warn", summary: `해상도가 낮아요 (${meta.width}x${meta.height}, 짧은 변 720px 이상 권장)` });
	} else {
		checks.push({ id: "aspect_resolution", status: "pass", summary: `해상도 정상 (${meta.width}x${meta.height})` });
	}

	checks.push(
		meta.durationSec <= 0
			? { id: "duration_fps", status: "fail", summary: `영상 길이가 유효하지 않아요 (${meta.durationSec}s)` }
			: { id: "duration_fps", status: "pass", summary: `길이 ${meta.durationSec}초 · ${meta.fps}fps` },
	);

	checks.push(evaluateAudioCheck(qIn, videoDir, stem, meta, loudness, silentOk));

	const openingBlack = blackIntervals.find(b => b.start <= 0.5 && b.duration >= 0.4);
	const longBlack = blackIntervals.find(b => b.duration >= 1.0);
	if (openingBlack || longBlack) {
		const target = openingBlack ?? longBlack!;
		const canTrimOpening = Boolean(openingBlack && openingBlack.end + 0.04 < meta.durationSec - 0.1);
		const trimmedOut = shellQuote(join(videoDir, `${stem}-trimmed.mp4`));
		const trimFix = canTrimOpening
			? `ffmpeg -y -ss ${(openingBlack!.end + 0.04).toFixed(2)} -i ${qIn} -c:v libx264 -pix_fmt yuv420p ${audioArgs} ${trimmedOut}`
			: openingBlack
				? "영상 대부분이 블랙 구간이에요 — 소스 렌더 파이프라인을 점검한 뒤 재렌더하세요"
				: `블랙 구간(${target.start.toFixed(2)}s~${target.end.toFixed(2)}s, ${target.duration.toFixed(2)}s)을 재렌더 또는 컷 편집으로 제거하세요`;
		checks.push({
			id: "black_frames",
			status: "fail",
			summary: openingBlack
				? `시작부 블랙 프레임 탐지 (${openingBlack.start.toFixed(2)}s~${openingBlack.end.toFixed(2)}s, ${openingBlack.duration.toFixed(2)}s)`
				: `장시간 블랙 프레임 탐지 (${target.start.toFixed(2)}s~${target.end.toFixed(2)}s, ${target.duration.toFixed(2)}s)`,
			fixHint: trimFix,
		});
	} else if (blackIntervals.length > 0) {
		checks.push({
			id: "black_frames",
			status: "warn",
			summary: `짧은 블랙 프레임 ${blackIntervals.length}건 탐지 (최대 ${Math.max(...blackIntervals.map(b => b.duration)).toFixed(2)}s)`,
		});
	} else {
		checks.push({ id: "black_frames", status: "pass", summary: "블랙 프레임 없음" });
	}

	const openingFreeze = freezeIntervals.find(f => f.start <= 0.5 && f.duration >= 1.5);
	const longFreeze = freezeIntervals.find(f => f.duration >= 3.0);
	if (openingFreeze || longFreeze) {
		const target = openingFreeze ?? longFreeze!;
		checks.push({
			id: "freeze_frames",
			status: "fail",
			summary: openingFreeze
				? `시작부 정지 화면 탐지 (${openingFreeze.start.toFixed(2)}s~${openingFreeze.end.toFixed(2)}s, ${openingFreeze.duration.toFixed(2)}s)`
				: `장시간 정지 화면 탐지 (${target.start.toFixed(2)}s~${target.end.toFixed(2)}s, ${target.duration.toFixed(2)}s)`,
			fixHint: `정지 구간(${target.start.toFixed(2)}s~${target.end.toFixed(2)}s)에 모션 이벤트를 추가하거나 해당 구간을 컷 편집하세요`,
		});
	} else if (freezeIntervals.length > 0) {
		checks.push({
			id: "freeze_frames",
			status: "warn",
			summary: `정지 구간 ${freezeIntervals.length}건 탐지 (최대 ${Math.max(...freezeIntervals.map(f => f.duration)).toFixed(2)}s)`,
		});
	} else {
		checks.push({ id: "freeze_frames", status: "pass", summary: "정지(프리즈) 프레임 없음" });
	}

	return checks;
}

function buildContactSheetFilter(meta: VideoProbeMeta, safeBox: string): string {
	const actualDur = Math.max(0.001, meta.durationSec);
	const isSubSecond = actualDur < 1;
	const sampleFpsStr = actualDur > SHEET_MAX_FRAMES ? Math.max(1e-6, SHEET_MAX_FRAMES / actualDur).toFixed(6) : "1";
	const frameCount = isSubSecond ? 1 : Math.max(1, Math.min(SHEET_MAX_FRAMES, Math.ceil(actualDur * Number(sampleFpsStr))));
	const cols = frameCount >= 20 ? 6 : Math.min(6, Math.max(1, Math.ceil(Math.sqrt(frameCount))));
	const rows = Math.max(1, Math.ceil(frameCount / cols));
	return [
		isSubSecond ? "select='eq(n,0)'" : `fps=${sampleFpsStr}`,
		`scale='if(gte(iw,ih),${SHEET_TILE_LONG},-2)':'if(gte(iw,ih),-2,${SHEET_TILE_LONG})'`,
		...(safeBox ? [safeBox] : []),
		`tile=${cols}x${rows}:padding=4:color=black`,
	].join(",");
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

function errorReport(videoPath: string, error: string, fixHints: string[] = []): VideoQcReport {
	return {
		ok: false,
		status: "fail",
		videoPath,
		blackIntervals: [],
		freezeIntervals: [],
		checks: [],
		fixHints,
		error,
		summaryLines: [`QC 실패: ${error}`, ...fixHints.map(h => `조치: ${h}`)],
	};
}

export async function runVideoQc(videoPath: string, opts: RunVideoQcOptions = {}): Promise<VideoQcReport> {
	const absVideo = resolve(videoPath);
	const extraPath = buildExtraPath();
	const whichFn = opts.whichFn ?? (bin => Bun.which(bin, { PATH: extraPath }));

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
	if (opts.bibleSlug) {
		if (!opts.dataDir) return errorReport(absVideo, `바이블(${opts.bibleSlug}) 조회를 위한 dataDir이 없어요`);
		const bible = getBible(opts.dataDir, opts.bibleSlug);
		if (!bible) return errorReport(absVideo, `바이블을 찾을 수 없어요: ${opts.bibleSlug}`);
		if (platform && platform !== bible.platform) {
			return errorReport(absVideo, `플랫폼 불일치: --platform ${platform}와 바이블(${bible.slug})의 platform ${bible.platform}이(가) 달라요`);
		}
		if (!platform && isPlatform(bible.platform)) platform = bible.platform;
	}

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

	const analysisTimeoutMs = Math.max(120_000, Math.min(600_000, Math.ceil(meta.durationSec * 1500)));
	const analysisCmd = opts.skipStrip
		? [
			"ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-threads", "4", "-i", absVideo,
			"-map", "0:V:0", ...(meta.hasAudio ? ["-map", "0:a:0"] : []),
			"-vf", `${ANALYSIS_SCALE},blackdetect=d=0.25:pix_th=0.10,freezedetect=n=-60dB:d=1.5`,
			...(meta.hasAudio ? ["-af", "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json"] : ["-an"]),
			"-f", "null", "-",
		]
		: [
			"ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-y", "-threads", "4", "-i", absVideo,
			"-filter_complex",
			`[0:V:0]${ANALYSIS_SCALE},split=2[va][vs];[va]blackdetect=d=0.25:pix_th=0.10,freezedetect=n=-60dB:d=1.5[vnull];[vs]${buildContactSheetFilter(meta, safeBox)}[sheet]`,
			"-map", "[vnull]", ...(meta.hasAudio ? ["-map", "0:a:0", "-af", "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json"] : ["-an"]),
			"-f", "null", "-",
			"-map", "[sheet]", "-frames:v", "1", "-q:v", JPEG_QUALITY, contactSheet,
		];
	const analysisRes = await runner(analysisCmd, { timeoutMs: analysisTimeoutMs });
	if (analysisRes.exitCode !== 0) {
		const reason = analysisRes.timedOut ? analysisRes.stderr.trim() : analysisRes.stderr.trim().slice(-400) || `exit ${analysisRes.exitCode}`;
		return errorReport(absVideo, `ffmpeg 실측 분석 실패: ${reason}`);
	}

	const blackIntervals = parseBlackDetect(analysisRes.stderr);
	const freezeIntervals = parseFreezeDetect(analysisRes.stderr, meta.durationSec);
	const loudness = meta.hasAudio ? parseLoudnormJson(analysisRes.stderr) : null;
	const checks = evaluateChecks(absVideo, meta, platform, blackIntervals, freezeIntervals, loudness, Boolean(opts.silentOk));

	let artifacts: QcArtifacts | undefined;
	if (!opts.skipStrip) {
		const generated = await generateShotArtifacts(absVideo, meta, safeBox, outDir, contactSheet, runner);
		artifacts = generated.artifacts;
		if (generated.failedNames.length > 0) {
			checks.push({
				id: "visual_artifacts",
				status: "warn",
				summary: `일부 육안 검수 이미지 생성 실패: ${generated.failedNames.join(", ")}`,
				fixHint: "ffmpeg 디코딩 오류나 출력 폴더 권한을 확인한 뒤 qc를 다시 실행하세요",
			});
		}
	}

	const status = overallStatus(checks);
	const fixHints = [...new Set(checks.map(c => c.fixHint).filter((v): v is string => Boolean(v)))];
	const summaryLines: string[] = [
		`QC 판정: ${status.toUpperCase()} | ${basename(absVideo)}${platform ? ` (${platform})` : ""} | ${meta.width}x${meta.height} ${meta.fps}fps ${meta.durationSec}s ${meta.pixFmt}`,
		...checks.map(c => `  [${c.status.toUpperCase()}] ${c.id}: ${c.summary}`),
		...(artifacts?.contactSheet ? [`[file] ${artifacts.contactSheet}`] : []),
		...(fixHints.length > 0 ? ["수정 힌트:", ...fixHints.map(h => `  - ${h}`)] : []),
	];

	return {
		ok: status !== "fail",
		status,
		videoPath: absVideo,
		...(platform ? { platform } : {}),
		...(opts.bibleSlug ? { bibleSlug: opts.bibleSlug } : {}),
		meta,
		blackIntervals,
		freezeIntervals,
		...(loudness ? { loudness } : {}),
		checks,
		fixHints,
		...(artifacts ? { artifacts } : {}),
		summaryLines,
	};
}
