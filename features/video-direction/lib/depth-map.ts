import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { buildExtraPath, resolveDataDir, runMediaCommand, writeAtomicBuffer } from "./store.ts";

export const DEPTH_ANYTHING_DEFAULT_MODEL = "depth-anything/Depth-Anything-V2-Small-hf";

export type DepthEstimateMode = "auto" | "depth-anything" | "layered";

export type DepthRunnerInput = {
	pythonPath: string;
	scriptPath: string;
	inputPath: string;
	outputPath: string;
	modelId: string;
	device: "auto" | "mps" | "cpu";
	cacheSig: string;
	timeoutMs: number;
};

export type DepthRunnerResult = {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut?: boolean;
};

export type DepthRunner = (input: DepthRunnerInput) => Promise<DepthRunnerResult>;

export type DepthEngineProbeResult = {
	available: boolean;
	pythonPath: string;
	backends: string[];
	mps: boolean;
	reason?: string;
	setupHint: string;
};

export type LayeredDepthOptions = {
	maxDimension?: number;
	preserveSize?: boolean;
	cacheSig?: string;
};

export type EstimateDepthMapOptions = {
	inputPath: string;
	outputPath: string;
	mode?: DepthEstimateMode;
	modelId?: string;
	device?: "auto" | "mps" | "cpu";
	dataDir?: string;
	pythonPath?: string;
	force?: boolean;
	strict?: boolean;
	timeoutMs?: number;
	maxDimension?: number;
	preserveSize?: boolean;
	runner?: DepthRunner;
	probeFn?: (pythonPath: string) => Promise<DepthEngineProbeResult>;
};

export type DepthMapResult = {
	ok: true;
	inputPath: string;
	outputPath: string;
	requestedMode: DepthEstimateMode;
	usedMode: "depth-anything" | "layered";
	cached: boolean;
	fallbackUsed: boolean;
	width: number;
	height: number;
	minDepth: number;
	maxDepth: number;
	meanDepth: number;
	backend: string;
	warnings: string[];
};

const DEPTH_SCRIPT_PATH = join(import.meta.dir, "depth-estimate.py");
const DEPTH_SETUP_HINT = "video.ts engines setup depth";
const PNG_MAGIC = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CACHE_KEYWORD = "dotz_depth_cache";

function computeCrc32(parts: readonly Uint8Array[]): number {
	let crc = 0xffffffff;
	for (const part of parts) {
		for (let i = 0; i < part.length; i++) {
			crc ^= part[i]!;
			for (let bit = 0; bit < 8; bit++) {
				crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
			}
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function packChunk(chunkType: string, payload: Uint8Array): Buffer {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(payload.length, 0);
	head.write(chunkType, 4, 4, "ascii");
	const tail = Buffer.alloc(4);
	tail.writeUInt32BE(computeCrc32([head.subarray(4, 8), payload]), 0);
	return Buffer.concat([head, payload, tail]);
}

function encodeGrayscale8Png(width: number, height: number, pixels: Uint8Array, cacheSig?: string): Buffer {
	const raw = Buffer.allocUnsafe((width + 1) * height);
	for (let y = 0; y < height; y++) {
		const dst = y * (width + 1);
		raw[dst] = 0;
		raw.set(pixels.subarray(y * width, (y + 1) * width), dst + 1);
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 0;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	const chunks: Buffer[] = [Buffer.from(PNG_MAGIC), packChunk("IHDR", ihdr)];
	if (cacheSig) {
		chunks.push(packChunk("tEXt", Buffer.from(`${CACHE_KEYWORD}\0${cacheSig}`, "latin1")));
	}
	chunks.push(packChunk("IDAT", deflateSync(raw, { level: 6 })), packChunk("IEND", Buffer.alloc(0)));
	return Buffer.concat(chunks);
}

function readPngHeaderAndCacheSig(filePath: string): { width: number; height: number; colorType: number; cacheSig: string | null } | null {
	if (!existsSync(filePath)) return null;
	const buf = readFileSync(filePath);
	if (buf.length < 33) return null;
	for (let i = 0; i < 8; i++) {
		if (buf[i] !== PNG_MAGIC[i]) return null;
	}
	let offset = 8;
	let width = 0;
	let height = 0;
	let colorType = -1;
	let cacheSig: string | null = null;
	while (offset + 12 <= buf.length) {
		const len = buf.readUInt32BE(offset);
		const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
		const start = offset + 8;
		const end = start + len;
		if (end + 4 > buf.length) break;
		if (type === "IHDR" && len >= 13) {
			width = buf.readUInt32BE(start);
			height = buf.readUInt32BE(start + 4);
			colorType = buf[start + 9]!;
		} else if (type === "tEXt") {
			const zero = buf.indexOf(0, start);
			if (zero > start && zero < end) {
				const key = buf.subarray(start, zero).toString("latin1");
				if (key === CACHE_KEYWORD) {
					cacheSig = buf.subarray(zero + 1, end).toString("latin1");
				}
			}
		} else if (type === "IEND") {
			break;
		}
		offset = end + 4;
	}
	if (width <= 0 || height <= 0) return null;
	return { width, height, colorType, cacheSig };
}

function detectImageSize(buf: Buffer, ext: string): { width: number; height: number } {
	if (ext === ".png" && buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
		return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
	}
	if ((ext === ".jpg" || ext === ".jpeg") && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
		let off = 2;
		while (off + 9 < buf.length && buf[off] === 0xff) {
			const m = buf[off + 1]!;
			const seg = buf.readUInt16BE(off + 2);
			if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
				return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
			}
			if (seg < 2) break;
			off += 2 + seg;
		}
	}
	return { width: 640, height: 360 };
}

function mimeTypeForImage(ext: string): string {
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
	if (ext === ".webp") return "image/webp";
	return "image/png";
}

function buildCacheSignature(inputPath: string, mode: string, modelId: string): string {
	const st = statSync(inputPath);
	return `v1|${mode}|${modelId}|${st.size}|${Math.trunc(st.mtimeMs)}`;
}

export function resolveDepthEngineVenvDir(dataDir?: string): string {
	return join(dataDir ? resolve(dataDir) : resolveDataDir(), "video-engines", "depth", ".venv");
}

export function resolveDepthPythonPath(dataDir?: string): string {
	const venvPython = join(resolveDepthEngineVenvDir(dataDir), "bin", "python");
	if (existsSync(venvPython)) return venvPython;
	const found = Bun.which("python3", { PATH: buildExtraPath() });
	return found ?? "python3";
}

export async function probeDepthEngine(opts: {
	dataDir?: string;
	pythonPath?: string;
	timeoutMs?: number;
} = {}): Promise<DepthEngineProbeResult> {
	const pythonPath = opts.pythonPath ? resolve(opts.pythonPath) : resolveDepthPythonPath(opts.dataDir);
	if (pythonPath.includes("/") && !existsSync(pythonPath)) {
		return {
			available: false,
			pythonPath,
			backends: [],
			mps: false,
			reason: `Python 실행 파일을 찾을 수 없어요: ${pythonPath}`,
			setupHint: DEPTH_SETUP_HINT,
		};
	}
	let res: Awaited<ReturnType<typeof runMediaCommand>>;
	try {
		res = await runMediaCommand(
			[pythonPath, DEPTH_SCRIPT_PATH, "--input", "probe", "--output", "probe", "--probe"],
			{ timeoutMs: opts.timeoutMs ?? 12_000 },
		);
	} catch (err) {
		return {
			available: false,
			pythonPath,
			backends: [],
			mps: false,
			reason: err instanceof Error ? err.message : String(err),
			setupHint: DEPTH_SETUP_HINT,
		};
	}
	if (res.exitCode === 0) {
		try {
			const parsed = JSON.parse(res.stdout.trim()) as { ok?: boolean; backends?: string[]; mps?: boolean };
			if (parsed.ok) {
				return {
					available: true,
					pythonPath,
					backends: parsed.backends ?? [],
					mps: Boolean(parsed.mps),
					setupHint: DEPTH_SETUP_HINT,
				};
			}
		} catch (err) {
			return {
				available: false,
				pythonPath,
				backends: [],
				mps: false,
				reason: `깊이 엔진 프로브 응답 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
				setupHint: DEPTH_SETUP_HINT,
			};
		}
	}
	let reason = res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
	try {
		const parsedErr = JSON.parse(reason) as { error?: string };
		if (parsedErr.error) reason = parsedErr.error;
	} catch {
		reason = reason.slice(0, 240);
	}
	return {
		available: false,
		pythonPath,
		backends: [],
		mps: false,
		reason,
		setupHint: DEPTH_SETUP_HINT,
	};
}

export async function generateLayeredDepthMap(
	inputPath: string,
	outputPath: string,
	opts: LayeredDepthOptions = {},
): Promise<DepthMapResult> {
	const absIn = resolve(inputPath);
	const absOut = resolve(outputPath);
	if (!existsSync(absIn)) {
		throw new Error(`깊이맵 입력 이미지를 찾을 수 없어요: ${absIn}`);
	}

	const rawBuf = readFileSync(absIn);
	const ext = extname(absIn).toLowerCase();
	const orig = detectImageSize(rawBuf, ext);
	const maxDim = Math.max(32, Math.trunc(opts.maxDimension ?? 1024));
	const scale = opts.preserveSize ? 1 : Math.min(1, maxDim / Math.max(orig.width, orig.height));
	const width = Math.max(2, Math.round(orig.width * scale));
	const height = Math.max(2, Math.round(orig.height * scale));

	const dataUri = `data:${mimeTypeForImage(ext)};base64,${rawBuf.toString("base64")}`;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><image href="${dataUri}" width="${width}" height="${height}" preserveAspectRatio="none"/></svg>`;
	const { Resvg } = await import("@resvg/resvg-js");
	const rgba = new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().pixels;

	const totalPixels = width * height;
	let transparentCount = 0;
	for (let i = 0; i < totalPixels; i++) {
		if (rgba[i * 4 + 3]! < 240) transparentCount++;
	}
	const isCutout = transparentCount / Math.max(1, totalPixels) > 0.05;

	const depth = new Uint8Array(totalPixels);
	let minDepth = 255;
	let maxDepth = 0;
	let sumDepth = 0;

	for (let y = 0; y < height; y++) {
		const yNorm = height > 1 ? y / (height - 1) : 0.5;
		const perspBase = 0.1 + 0.72 * Math.pow(yNorm, 1.15);
		for (let x = 0; x < width; x++) {
			const idx = y * width + x;
			const p = idx * 4;
			const r = rgba[p]!;
			const g = rgba[p + 1]!;
			const b = rgba[p + 2]!;
			const a = rgba[p + 3]!;
			const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
			let val: number;
			if (isCutout) {
				if (a < 16) {
					val = Math.round(18 * yNorm);
				} else {
					const alphaBoost = (a / 255) * 20;
					val = Math.round(164 + 62 * yNorm + 14 * luma + alphaBoost);
				}
			} else {
				const xNorm = width > 1 ? x / (width - 1) : 0.5;
				const centerBias = 0.08 * Math.max(0, 1 - Math.abs(xNorm - 0.5) * 1.6) * yNorm;
				val = Math.round((perspBase + centerBias + 0.1 * luma) * 255);
			}
			const clamped = val < 0 ? 0 : val > 255 ? 255 : val;
			depth[idx] = clamped;
			if (clamped < minDepth) minDepth = clamped;
			if (clamped > maxDepth) maxDepth = clamped;
			sumDepth += clamped;
		}
	}

	const pngBuf = encodeGrayscale8Png(width, height, depth, opts.cacheSig);
	writeAtomicBuffer(absOut, pngBuf);

	return {
		ok: true,
		inputPath: absIn,
		outputPath: absOut,
		requestedMode: "layered",
		usedMode: "layered",
		cached: false,
		fallbackUsed: false,
		width,
		height,
		minDepth,
		maxDepth,
		meanDepth: Number((sumDepth / Math.max(1, totalPixels)).toFixed(2)),
		backend: "ts-layered-heuristic",
		warnings: [],
	};
}

const defaultDepthRunner: DepthRunner = async input => {
	const res = await runMediaCommand(
		[
			input.pythonPath,
			input.scriptPath,
			"--input",
			input.inputPath,
			"--output",
			input.outputPath,
			"--model",
			input.modelId,
			"--device",
			input.device,
			"--cache-sig",
			input.cacheSig,
		],
		{ timeoutMs: input.timeoutMs },
	);
	return {
		exitCode: res.exitCode,
		stdout: res.stdout,
		stderr: res.stderr,
		timedOut: res.timedOut,
	};
};

export async function estimateDepthMap(opts: EstimateDepthMapOptions): Promise<DepthMapResult> {
	const absIn = resolve(opts.inputPath);
	const absOut = resolve(opts.outputPath);
	if (!existsSync(absIn)) {
		throw new Error(`깊이맵 입력 이미지를 찾을 수 없어요: ${absIn}`);
	}

	const requestedMode: DepthEstimateMode = opts.mode ?? "auto";
	const modelId = opts.modelId ?? DEPTH_ANYTHING_DEFAULT_MODEL;
	const device = opts.device ?? "auto";
	const timeoutMs = opts.timeoutMs ?? 120_000;
	const warnings: string[] = [];

	const checkCache = (modeKey: "depth-anything" | "layered"): DepthMapResult | null => {
		if (opts.force) return null;
		const sig = buildCacheSignature(absIn, modeKey, modeKey === "layered" ? "layered" : modelId);
		const existing = readPngHeaderAndCacheSig(absOut);
		if (!existing || existing.cacheSig !== sig) return null;
		return {
			ok: true,
			inputPath: absIn,
			outputPath: absOut,
			requestedMode,
			usedMode: modeKey,
			cached: true,
			fallbackUsed: requestedMode === "auto" && modeKey === "layered",
			width: existing.width,
			height: existing.height,
			minDepth: 0,
			maxDepth: 255,
			meanDepth: 128,
			backend: modeKey === "layered" ? "ts-layered-cache" : "depth-anything-cache",
			warnings,
		};
	};

	if (requestedMode === "layered") {
		const hit = checkCache("layered");
		if (hit) return hit;
		const sig = buildCacheSignature(absIn, "layered", "layered");
		const res = await generateLayeredDepthMap(absIn, absOut, {
			maxDimension: opts.maxDimension,
			preserveSize: opts.preserveSize,
			cacheSig: sig,
		});
		return { ...res, requestedMode };
	}

	const pythonPath = opts.pythonPath ? resolve(opts.pythonPath) : resolveDepthPythonPath(opts.dataDir);
	const probe = opts.probeFn
		? await opts.probeFn(pythonPath)
		: opts.runner
			? { available: true, pythonPath, backends: ["custom-runner"], mps: false, setupHint: DEPTH_SETUP_HINT }
			: await probeDepthEngine({ dataDir: opts.dataDir, pythonPath, timeoutMs: Math.min(timeoutMs, 15_000) });

	if (!probe.available) {
		if (requestedMode === "depth-anything" || opts.strict) {
			throw new Error(
				`로컬 Depth Anything V2 환경이 준비되지 않았어요 (${probe.reason ?? "의존성 미설치"}). ` +
					`'${DEPTH_SETUP_HINT}' 명령으로 설치하거나 --mode layered 옵션을 사용하세요`,
			);
		}
		warnings.push(
			`로컬 Depth Anything V2 미설치(${probe.reason ?? "의존성 누락"})로 layered 결정론 깊이맵 폴백을 사용했어요 (설치: ${DEPTH_SETUP_HINT})`,
		);
		const hit = checkCache("layered");
		if (hit) return { ...hit, warnings };
		const sig = buildCacheSignature(absIn, "layered", "layered");
		const res = await generateLayeredDepthMap(absIn, absOut, {
			maxDimension: opts.maxDimension,
			preserveSize: opts.preserveSize,
			cacheSig: sig,
		});
		return { ...res, requestedMode, fallbackUsed: true, warnings };
	}

	const daCache = checkCache("depth-anything");
	if (daCache) return daCache;

	const runner = opts.runner ?? defaultDepthRunner;
	const cacheSig = buildCacheSignature(absIn, "depth-anything", modelId);
	const runRes = await runner({
		pythonPath,
		scriptPath: DEPTH_SCRIPT_PATH,
		inputPath: absIn,
		outputPath: absOut,
		modelId,
		device,
		cacheSig,
		timeoutMs,
	});

	if (runRes.exitCode !== 0) {
		let errText = runRes.stderr.trim() || runRes.stdout.trim() || `exit ${runRes.exitCode}`;
		try {
			const parsedErr = JSON.parse(errText) as { error?: string };
			if (parsedErr.error) errText = parsedErr.error;
		} catch {
			errText = errText.slice(0, 300);
		}
		if (requestedMode === "depth-anything" || opts.strict) {
			throw new Error(`Depth Anything V2 깊이맵 생성 실패: ${errText} (설치/모델 준비: ${DEPTH_SETUP_HINT})`);
		}
		warnings.push(`Depth Anything V2 실행 실패(${errText})로 layered 결정론 깊이맵으로 폴백했어요`);
		const layeredSig = buildCacheSignature(absIn, "layered", "layered");
		const fallbackRes = await generateLayeredDepthMap(absIn, absOut, {
			maxDimension: opts.maxDimension,
			preserveSize: opts.preserveSize,
			cacheSig: layeredSig,
		});
		return { ...fallbackRes, requestedMode, fallbackUsed: true, warnings };
	}

	const header = readPngHeaderAndCacheSig(absOut);
	if (!header) {
		throw new Error(`Depth Anything V2 출력 PNG를 읽을 수 없어요: ${absOut}`);
	}

	let backend = "depth-anything-v2";
	try {
		const meta = JSON.parse(runRes.stdout.trim()) as { backend?: string };
		if (meta.backend) backend = meta.backend;
	} catch {
		backend = "depth-anything-v2";
	}

	return {
		ok: true,
		inputPath: absIn,
		outputPath: absOut,
		requestedMode,
		usedMode: "depth-anything",
		cached: false,
		fallbackUsed: false,
		width: header.width,
		height: header.height,
		minDepth: 0,
		maxDepth: 255,
		meanDepth: 128,
		backend,
		warnings,
	};
}
