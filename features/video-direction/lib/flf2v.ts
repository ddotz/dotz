import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseFlowJson } from "./lookbook.ts";
import { loadShotPlan, type ShotPlan, type ShotSpec } from "./shot-plan.ts";
import { buildExtraPath, readStreamBounded, resolveRepoRoot, writeAtomic } from "./store.ts";

export const THREE_AXIS_KINDS = ["25d-depth", "portrait-mlx", "flf2v", "code-overlay"] as const;
export type ThreeAxisKind = (typeof THREE_AXIS_KINDS)[number];

export type CameraMoveAuditResult = {
	ok: boolean;
	shotId?: string;
	detectedMoves: string[];
	conflicts: string[];
	warning?: string;
};

export type Flf2vShotInput = Partial<ShotSpec> & {
	id: string;
	startFrame?: string;
	endFrame?: string;
	keyframe?: string;
	prompt?: string;
};

export type Flf2vBridge = {
	index: number;
	id: string;
	startFrame: string;
	endFrame: string;
	prompt: string;
	aspect: "16:9" | "9:16";
	durationSec?: number;
	videoStyle?: string;
	outputPath: string;
	deliveredPath?: string;
	status: "pending" | "rendered" | "skipped" | "failed";
	projectId?: string;
	assetId?: string;
	error?: string;
	cameraAudit: CameraMoveAuditResult;
	command: string[];
};

export type Flf2vBridgePlan = {
	version: 1;
	createdAt: string;
	updatedAt: string;
	aspect: "16:9" | "9:16";
	outDir: string;
	chainLocked: boolean;
	bridges: Flf2vBridge[];
	cameraWarnings: string[];
	outPath?: string;
};

export type BuildFlf2vPlanInput = {
	keyframes?: readonly string[];
	prompts?: readonly string[];
	plan?: ShotPlan & { shots: Flf2vShotInput[] };
	aspect?: "16:9" | "9:16";
	videoStyle?: string;
	projectId?: string;
	model?: string;
	resolution?: string;
	outDir?: string;
	outPath?: string;
	timeoutMs?: number;
};

export type BuildFlf2vPlanOptions = { repoRoot?: string };
export type Flf2vRunRequest = { bridge: Flf2vBridge; command: string[]; timeoutMs: number };
export type Flf2vRunResult = {
	ok: boolean;
	deliveredPath?: string;
	projectId?: string;
	assetId?: string;
	exitCode?: number;
	error?: string;
};
export type Flf2vRunner = (req: Flf2vRunRequest) => Promise<Flf2vRunResult>;

export type RunFlf2vOptions = {
	dataDir: string;
	dryRun?: boolean;
	force?: boolean;
	timeoutMs?: number;
	manifestPath?: string;
	runner?: Flf2vRunner;
};

export type Flf2vRenderResult = {
	ok: boolean;
	dryRun: boolean;
	plan: Flf2vBridgePlan;
	renderedCount: number;
	skippedCount: number;
	failedCount: number;
	commands: string[][];
	files: string[];
	summaryLines: string[];
};

export type FrameRgbKind = "image" | "first" | "last";
export type FrameRgbLoader = (mediaPath: string, kind: FrameRgbKind, size: number) => Promise<Uint8Array>;

export type BridgeContinuityItem = {
	id: string;
	clipPath: string;
	startFrame: string;
	endFrame: string;
	startMad: number;
	startSimilarity: number;
	endMad: number;
	endSimilarity: number;
	passed: boolean;
	driftReasons: string[];
};

export type Flf2vContinuityReport = {
	ok: boolean;
	chainLocked: boolean;
	chainErrors: string[];
	maxMad: number;
	sampleSize: number;
	checkedCount: number;
	passedCount: number;
	failedCount: number;
	items: BridgeContinuityItem[];
	summaryLines: string[];
};

export type VerifyContinuityOptions = {
	maxMad?: number;
	sampleSize?: number;
	frameLoader?: FrameRgbLoader;
};

export type ThreeAxisSegment = {
	id: string;
	axis: ThreeAxisKind;
	clipPath: string;
	durationSec?: number;
	transitionIn?: string;
	transitionDurSec?: number;
	notes?: string;
};

export type ThreeAxisAssemblyManifest = {
	version: 1;
	createdAt: string;
	outVideoPath: string;
	segments: ThreeAxisSegment[];
	concatClips: string[];
	transitions: string[];
	axisCounts: Record<ThreeAxisKind, number>;
	estimatedDurationSec: number;
	concatCommand: string[];
	outPath?: string;
	summaryLines: string[];
};

export type ThreeAxisAssemblyOptions = { outVideoPath: string; repoRoot?: string; outPath?: string };

const CAMERA_MOVE_RULES: readonly { family: string; pattern: RegExp }[] = [
	{ family: "pan", pattern: /\b(?:pan(?:ning)?(?:\s+(?:left|right))?|swish\s+pan)\b|패닝|좌우\s*팬/i },
	{ family: "tilt", pattern: /\b(?:tilt(?:ing)?(?:\s+(?:up|down))?)\b|틸트/i },
	{ family: "dolly", pattern: /\b(?:dolly(?:\s+(?:in|out|back|forward))?|push[\s-]?in|pull[\s-]?(?:out|back))\b|달리\s*(?:인|아웃)?/i },
	{ family: "zoom", pattern: /\b(?:zoom(?:ing)?(?:\s+(?:in|out))?|crash\s+zoom)\b|줌\s*(?:인|아웃)/i },
	{ family: "orbit", pattern: /\b(?:orbit(?:ing|al)?|arc\s+shot|360[\s-]?degree\s+(?:spin|rotation|pan))\b|오빗|선회/i },
	{ family: "crane", pattern: /\b(?:crane(?:\s+(?:up|down))?|jib(?:\s+(?:up|down))?|boom\s+(?:up|down))\b|크레인/i },
	{ family: "tracking", pattern: /\b(?:tracking\s+shot|follow\s+cam(?:era)?|truck(?:ing)?\s+(?:left|right)|lateral\s+track)\b|트래킹/i },
	{ family: "whip", pattern: /\b(?:whip\s+pan|whip\s+tilt|snap\s+zoom)\b|휩\s*팬/i },
	{ family: "handheld", pattern: /\b(?:handheld(?:\s+shake)?|shaky\s+cam)\b|핸드헬드/i },
	{ family: "static", pattern: /\b(?:static\s+(?:camera|shot|frame)|locked[\s-]?off\s+camera|tripod\s+lock)\b|고정\s*카메라/i },
];

const OPPOSING_DIRECTION_RULES: readonly { label: string; a: RegExp; b: RegExp }[] = [
	{ label: "pan left ↔ pan right", a: /\bpan(?:ning)?\s+left\b/i, b: /\bpan(?:ning)?\s+right\b/i },
	{ label: "tilt up ↔ tilt down", a: /\btilt(?:ing)?\s+up\b/i, b: /\btilt(?:ing)?\s+down\b/i },
	{ label: "zoom in ↔ zoom out", a: /\bzoom(?:ing)?\s+in\b/i, b: /\bzoom(?:ing)?\s+out\b/i },
	{ label: "dolly in ↔ dolly out", a: /\b(?:dolly\s+in|push[\s-]?in)\b/i, b: /\b(?:dolly\s+(?:out|back)|pull[\s-]?(?:out|back))\b/i },
];

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export function auditSingleCameraMove(prompt: string, shotId?: string): CameraMoveAuditResult {
	const text = prompt.trim();
	const detectedMoves = CAMERA_MOVE_RULES.filter(r => r.pattern.test(text)).map(r => r.family);
	const conflicts = OPPOSING_DIRECTION_RULES.filter(p => p.a.test(text) && p.b.test(text)).map(p => p.label);
	if (detectedMoves.length > 1) conflicts.push(`다중 카메라 무브 혼재(${detectedMoves.join(" + ")})`);
	const ok = conflicts.length === 0;
	const prefix = shotId ? `[${shotId}] ` : "";
	const warning = ok
		? undefined
		: `${prefix}단일 I2V/FLF2V 샷에 충돌하는 카메라 무브(${conflicts.join("; ")})가 섞여 있어 얼굴·손 붕괴 위험이 커요. 샷당 1개 주 카메라 무브만 남기세요.`;
	return { ok, ...(shotId ? { shotId } : {}), detectedMoves, conflicts, ...(warning ? { warning } : {}) };
}

function buildFlowBridgeCommand(opts: {
	repoRoot: string;
	startFrame: string;
	endFrame: string;
	prompt: string;
	aspect: "16:9" | "9:16";
	videoStyle?: string;
	projectId?: string;
	model?: string;
	resolution?: string;
	timeoutMs: number;
}): string[] {
	const cmd = [
		"bun",
		join(opts.repoRoot, "features", "flow-studio", "bin", "flow.ts"),
		"generate",
		"--kind",
		"video",
		"--start-frame",
		opts.startFrame,
		"--end-frame",
		opts.endFrame,
		"--text",
		opts.prompt,
		"--aspect",
		opts.aspect,
		"--timeout",
		String(opts.timeoutMs),
		"--json",
	];
	if (opts.videoStyle) cmd.push("--video-style", opts.videoStyle);
	if (opts.projectId) cmd.push("--project", opts.projectId);
	if (opts.model) cmd.push("--model", opts.model);
	if (opts.resolution) cmd.push("--resolution", opts.resolution);
	return cmd;
}

type RawBridgeSpec = { id: string; startFrame: string; endFrame: string; prompt: string; durationSec?: number };

function extractRawBridges(input: BuildFlf2vPlanInput): RawBridgeSpec[] {
	if (input.keyframes && input.keyframes.length > 0) {
		if (input.keyframes.length < 2) throw new Error("FLF2V 브리지 플랜에는 최소 2장의 키프레임 이미지가 필요해요");
		const frames = input.keyframes.map(f => resolve(f));
		return frames.slice(0, -1).map((startFrame, i) => ({
			id: `bridge-${String(i + 1).padStart(2, "0")}`,
			startFrame,
			endFrame: frames[i + 1]!,
			prompt:
				input.prompts?.[i]?.trim() ||
				`Smooth natural transition from keyframe ${i + 1} to keyframe ${i + 2}, gentle slow push-in, maintain character and lighting continuity`,
		}));
	}
	if (!input.plan || !Array.isArray(input.plan.shots) || input.plan.shots.length === 0) {
		throw new Error("buildFlf2vBridgePlan requires keyframes(2장 이상) 또는 plan.shots");
	}
	const shots = input.plan.shots;
	const keyed = shots.map(s => ({
		shot: s,
		start: s.startFrame ? resolve(s.startFrame) : s.keyframe ? resolve(s.keyframe) : undefined,
		end: s.endFrame ? resolve(s.endFrame) : undefined,
	}));
	const promptFor = (s: Flf2vShotInput, fallback: string) => {
		const cam = s.cameraMove ? `Camera: ${s.cameraMove}. ` : "";
		return (s.visualPrompt ?? s.prompt)?.trim() || `${cam}${s.beat || fallback}`;
	};
	if (keyed.some(k => Boolean(k.start && k.end))) {
		const out: RawBridgeSpec[] = [];
		for (let i = 0; i < keyed.length; i++) {
			const cur = keyed[i]!;
			const startFrame = (i > 0 ? out[i - 1]?.endFrame : undefined) ?? cur.start;
			const endFrame = cur.end ?? keyed[i + 1]?.start;
			if (!startFrame || !endFrame) throw new Error(`샷 ${cur.shot.id}에 startFrame/endFrame 키프레임 경로가 필요해요`);
			out.push({
				id: cur.shot.id,
				startFrame,
				endFrame,
				prompt: promptFor(cur.shot, `Shot ${cur.shot.id}`),
				...(typeof cur.shot.durationSec === "number" ? { durationSec: cur.shot.durationSec } : {}),
			});
		}
		return out;
	}
	const frames = keyed.map(k => k.start).filter((x): x is string => Boolean(x));
	if (frames.length < 2) throw new Error("plan.shots에서 최소 2개의 keyframe/startFrame 경로를 찾을 수 없어요");
	return frames.slice(0, -1).map((startFrame, i) => ({
		id: shots[i]!.id,
		startFrame,
		endFrame: frames[i + 1]!,
		prompt: promptFor(shots[i]!, `Bridge ${i + 1}`),
		...(typeof shots[i]!.durationSec === "number" ? { durationSec: shots[i]!.durationSec } : {}),
	}));
}

export function buildFlf2vBridgePlan(input: BuildFlf2vPlanInput, opts: BuildFlf2vPlanOptions = {}): Flf2vBridgePlan {
	const repoRoot = opts.repoRoot ?? resolveRepoRoot(import.meta.dir);
	const aspect: "16:9" | "9:16" =
		input.aspect ?? (input.plan?.platform === "shorts" || input.plan?.platform === "reels" ? "9:16" : "16:9");
	const outDir = resolve(input.outDir ?? (input.outPath ? dirname(resolve(input.outPath)) : process.cwd()));
	const timeoutMs = input.timeoutMs ?? 360_000;
	const now = new Date().toISOString();
	const rawBridges = extractRawBridges(input);

	const cameraWarnings: string[] = [];
	const bridges: Flf2vBridge[] = rawBridges.map((rb, idx) => {
		const audit = auditSingleCameraMove(rb.prompt, rb.id);
		if (audit.warning) cameraWarnings.push(audit.warning);
		return {
			index: idx + 1,
			id: rb.id,
			startFrame: rb.startFrame,
			endFrame: rb.endFrame,
			prompt: rb.prompt,
			aspect,
			...(rb.durationSec !== undefined ? { durationSec: rb.durationSec } : {}),
			...(input.videoStyle ? { videoStyle: input.videoStyle } : {}),
			outputPath: join(outDir, `${rb.id}.mp4`),
			status: "pending",
			cameraAudit: audit,
			command: buildFlowBridgeCommand({
				repoRoot,
				startFrame: rb.startFrame,
				endFrame: rb.endFrame,
				prompt: rb.prompt,
				aspect,
				videoStyle: input.videoStyle,
				projectId: input.projectId,
				model: input.model,
				resolution: input.resolution,
				timeoutMs,
			}),
		};
	});

	const chainLocked = bridges.every((b, i) => i === bridges.length - 1 || b.endFrame === bridges[i + 1]!.startFrame);
	const absOutPath = input.outPath ? resolve(input.outPath) : undefined;
	const manifest: Flf2vBridgePlan = {
		version: 1,
		createdAt: now,
		updatedAt: now,
		aspect,
		outDir,
		chainLocked,
		bridges,
		cameraWarnings,
		...(absOutPath ? { outPath: absOutPath } : {}),
	};
	if (absOutPath) writeAtomic(absOutPath, `${JSON.stringify(manifest, null, 2)}\n`);
	return manifest;
}

export function loadFlf2vBridgePlan(planPath: string): Flf2vBridgePlan {
	const abs = resolve(planPath);
	if (!existsSync(abs)) throw new Error(`FLF2V 브리지 플랜 파일을 찾을 수 없어요: ${abs}`);
	const parsed = JSON.parse(readFileSync(abs, "utf8")) as Partial<Flf2vBridgePlan>;
	if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.bridges) || parsed.bridges.length === 0) {
		throw new Error(`유효한 FLF2V 브리지 플랜 JSON이 아니에요 (bridges 배열 필요): ${abs}`);
	}
	return { ...(parsed as Flf2vBridgePlan), outPath: abs };
}

export function loadShotPlanForFlf2v(planPath: string): ShotPlan & { shots: Flf2vShotInput[] } {
	return loadShotPlan(planPath) as ShotPlan & { shots: Flf2vShotInput[] };
}

function createDefaultFlf2vRunner(dataDir: string): Flf2vRunner {
	const extraPath = buildExtraPath();
	return async req => {
		const proc = Bun.spawn(req.command, {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, DOTZ_DIR: dataDir, PATH: extraPath },
			timeout: req.timeoutMs,
			killSignal: "SIGTERM",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			readStreamBounded(proc.stdout, 512 * 1024),
			readStreamBounded(proc.stderr, 128 * 1024),
			proc.exited,
		]);
		if (proc.signalCode === "SIGTERM") {
			return { ok: false, exitCode: exitCode || 124, error: `FLF2V flow.ts 타임아웃 (${Math.round(req.timeoutMs / 1000)}초 초과)` };
		}
		const parsed = parseFlowJson(stdout);
		if (exitCode === 0 && parsed && parsed.ok === true && typeof parsed.deliveredPath === "string") {
			const assetObj = parsed.asset && typeof parsed.asset === "object" ? (parsed.asset as Record<string, unknown>) : null;
			return {
				ok: true,
				deliveredPath: parsed.deliveredPath,
				projectId: typeof parsed.projectId === "string" ? parsed.projectId : undefined,
				assetId: assetObj && typeof assetObj.assetId === "string" ? assetObj.assetId : undefined,
				exitCode,
			};
		}
		const errMsg =
			(parsed && typeof parsed.error === "string" ? parsed.error : undefined) ??
			(parsed && typeof parsed.message === "string" ? parsed.message : undefined) ??
			(stderr.trim() || stdout.trim() || `flow.ts exited with code ${exitCode}`);
		return { ok: false, exitCode, error: errMsg };
	};
}

function hasNonEmptyFile(filePath: string): boolean {
	if (!existsSync(filePath)) return false;
	try {
		return statSync(filePath).size > 0;
	} catch {
		return false;
	}
}

export async function runFlf2vPlan(plan: Flf2vBridgePlan, opts: RunFlf2vOptions): Promise<Flf2vRenderResult> {
	const timeoutMs = opts.timeoutMs ?? 360_000;
	const commands = plan.bridges.map(b => b.command);
	if (opts.dryRun) {
		return {
			ok: true,
			dryRun: true,
			plan,
			renderedCount: 0,
			skippedCount: 0,
			failedCount: 0,
			commands,
			files: [],
			summaryLines: [
				`[dry-run] FLF2V 브리지 ${plan.bridges.length}컷 렌더 예정 (체인 잠금=${plan.chainLocked})`,
				...plan.bridges.map(b => `  #${b.index} ${b.id}: ${b.command.join(" ")}`),
				...plan.cameraWarnings.map(w => `  [카메라 경고] ${w}`),
			],
		};
	}

	const runner = opts.runner ?? createDefaultFlf2vRunner(opts.dataDir);
	const nextBridges: Flf2vBridge[] = plan.bridges.map(b => ({ ...b }));
	const files: string[] = [];
	let renderedCount = 0;
	let skippedCount = 0;
	let failedCount = 0;

	const persist = (): Flf2vBridgePlan => {
		const updated: Flf2vBridgePlan = { ...plan, bridges: nextBridges, updatedAt: new Date().toISOString() };
		const savePath = opts.manifestPath ?? plan.outPath;
		if (savePath) writeAtomic(resolve(savePath), `${JSON.stringify(updated, null, 2)}\n`);
		return updated;
	};

	for (let i = 0; i < nextBridges.length; i++) {
		const bridge = nextBridges[i]!;
		const existingClip =
			bridge.deliveredPath && hasNonEmptyFile(bridge.deliveredPath)
				? bridge.deliveredPath
				: hasNonEmptyFile(bridge.outputPath)
					? bridge.outputPath
					: null;
		if (!opts.force && existingClip) {
			nextBridges[i] = { ...bridge, deliveredPath: existingClip, status: "skipped", error: undefined };
			files.push(existingClip);
			skippedCount++;
			persist();
			continue;
		}
		const res = await runner({ bridge, command: bridge.command, timeoutMs });
		if (res.ok && res.deliveredPath) {
			let finalClip = res.deliveredPath;
			if (res.deliveredPath !== bridge.outputPath && hasNonEmptyFile(res.deliveredPath)) {
				mkdirSync(dirname(bridge.outputPath), { recursive: true });
				copyFileSync(res.deliveredPath, bridge.outputPath);
				finalClip = bridge.outputPath;
			}
			nextBridges[i] = {
				...bridge,
				deliveredPath: finalClip,
				status: "rendered",
				...(res.projectId ? { projectId: res.projectId } : {}),
				...(res.assetId ? { assetId: res.assetId } : {}),
				error: undefined,
			};
			files.push(finalClip);
			renderedCount++;
		} else {
			nextBridges[i] = { ...bridge, status: "failed", error: res.error ?? "FLF2V bridge render failed" };
			failedCount++;
		}
		persist();
	}

	const finalPlan = persist();
	return {
		ok: failedCount === 0,
		dryRun: false,
		plan: finalPlan,
		renderedCount,
		skippedCount,
		failedCount,
		commands,
		files,
		summaryLines: [
			...files.map(f => `[file] ${f}`),
			`FLF2V 브리지 렌더 완료: 생성 ${renderedCount}건 · 스킵 ${skippedCount}건 · 실패 ${failedCount}건`,
		],
	};
}

export function computeRgbMad(a: Uint8Array, b: Uint8Array): { mad: number; similarity: number } {
	if (a.byteLength === 0 || b.byteLength === 0 || a.byteLength !== b.byteLength) {
		throw new Error(`RGB 프레임 버퍼 길이가 일치하지 않아요 (${a.byteLength} vs ${b.byteLength})`);
	}
	let sum = 0;
	for (let i = 0; i < a.byteLength; i++) sum += Math.abs(a[i]! - b[i]!);
	const mad = round4(sum / (a.byteLength * 255));
	return { mad, similarity: round4(Math.max(0, 1 - mad)) };
}

async function readBinaryStream(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
	if (!stream) return new Uint8Array(0);
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			chunks.push(value);
			total += value.byteLength;
			if (total > maxBytes) break;
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(Math.min(total, maxBytes));
	let offset = 0;
	for (const chunk of chunks) {
		const take = Math.min(chunk.byteLength, out.byteLength - offset);
		if (take <= 0) break;
		out.set(chunk.subarray(0, take), offset);
		offset += take;
	}
	return out;
}

async function runFfmpegRgbFrame(args: string[], expectedBytes: number, pickLast: boolean): Promise<Uint8Array> {
	const proc = Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, PATH: buildExtraPath() },
		timeout: 30_000,
		killSignal: "SIGTERM",
	});
	const [raw, stderr, exitCode] = await Promise.all([
		readBinaryStream(proc.stdout, pickLast ? expectedBytes * 48 : expectedBytes * 2),
		readStreamBounded(proc.stderr, 32 * 1024),
		proc.exited,
	]);
	if (exitCode !== 0 || raw.byteLength < expectedBytes) {
		throw new Error(`ffmpeg 프레임 추출 실패 (exit=${exitCode}, bytes=${raw.byteLength}): ${stderr.trim()}`);
	}
	if (pickLast) {
		const start = (Math.floor(raw.byteLength / expectedBytes) - 1) * expectedBytes;
		return raw.subarray(start, start + expectedBytes);
	}
	return raw.subarray(0, expectedBytes);
}

async function defaultFrameRgbLoader(mediaPath: string, kind: FrameRgbKind, size: number): Promise<Uint8Array> {
	const abs = resolve(mediaPath);
	if (!existsSync(abs)) throw new Error(`프레임 검증 대상 파일이 없어요: ${abs}`);
	const expectedBytes = size * size * 3;
	const vf = `scale=${size}:${size}:flags=bilinear`;
	if (kind === "image" || kind === "first") {
		return await runFfmpegRgbFrame(["-i", abs, "-frames:v", "1", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], expectedBytes, false);
	}
	try {
		return await runFfmpegRgbFrame(["-sseof", "-0.4", "-i", abs, "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], expectedBytes, true);
	} catch {
		return await runFfmpegRgbFrame(["-i", abs, "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], expectedBytes, true);
	}
}

export async function verifyFlf2vContinuity(
	plan: Flf2vBridgePlan,
	opts: VerifyContinuityOptions = {},
): Promise<Flf2vContinuityReport> {
	const maxMad = opts.maxMad ?? 0.15;
	const sampleSize = Math.max(16, Math.min(256, Math.round(opts.sampleSize ?? 64)));
	const loader = opts.frameLoader ?? defaultFrameRgbLoader;

	const chainErrors: string[] = [];
	for (let i = 0; i < plan.bridges.length - 1; i++) {
		const a = plan.bridges[i]!;
		const b = plan.bridges[i + 1]!;
		if (resolve(a.endFrame) !== resolve(b.startFrame)) {
			chainErrors.push(`${a.id}.endFrame(${a.endFrame}) !== ${b.id}.startFrame(${b.startFrame})`);
		}
	}

	const items: BridgeContinuityItem[] = [];
	for (const bridge of plan.bridges) {
		const clipPath = bridge.deliveredPath ?? bridge.outputPath;
		const [anchorStart, clipFirst, anchorEnd, clipLast] = await Promise.all([
			loader(bridge.startFrame, "image", sampleSize),
			loader(clipPath, "first", sampleSize),
			loader(bridge.endFrame, "image", sampleSize),
			loader(clipPath, "last", sampleSize),
		]);
		const startDiff = computeRgbMad(anchorStart, clipFirst);
		const endDiff = computeRgbMad(anchorEnd, clipLast);
		const driftReasons: string[] = [];
		if (startDiff.mad > maxMad) {
			driftReasons.push(`시작 프레임 드리프트 (MAD=${startDiff.mad} > ${maxMad}, 유사도=${Math.round(startDiff.similarity * 100)}%)`);
		}
		if (endDiff.mad > maxMad) {
			driftReasons.push(`끝 프레임 드리프트 (MAD=${endDiff.mad} > ${maxMad}, 유사도=${Math.round(endDiff.similarity * 100)}%)`);
		}
		items.push({
			id: bridge.id,
			clipPath,
			startFrame: bridge.startFrame,
			endFrame: bridge.endFrame,
			startMad: startDiff.mad,
			startSimilarity: startDiff.similarity,
			endMad: endDiff.mad,
			endSimilarity: endDiff.similarity,
			passed: driftReasons.length === 0,
			driftReasons,
		});
	}

	const passedCount = items.filter(i => i.passed).length;
	const failedCount = items.length - passedCount;
	const chainLocked = chainErrors.length === 0;
	const ok = chainLocked && failedCount === 0;
	const summaryLines = [
		`FLF2V 프레임 연속성 검증: ${ok ? "통과" : "드리프트 감지"} (체인잠금=${chainLocked}, 통과 ${passedCount}/${items.length}, maxMAD=${maxMad})`,
		...chainErrors.map(e => `  [체인 불일치] ${e}`),
		...items.map(
			item =>
				`  ${item.passed ? "PASS" : "FAIL"} ${item.id}: startMAD=${item.startMad}(sim ${Math.round(item.startSimilarity * 100)}%) · endMAD=${item.endMad}(sim ${Math.round(item.endSimilarity * 100)}%)${item.driftReasons.length > 0 ? ` — ${item.driftReasons.join("; ")}` : ""}`,
		),
	];

	return { ok, chainLocked, chainErrors, maxMad, sampleSize, checkedCount: items.length, passedCount, failedCount, items, summaryLines };
}

export function isThreeAxisKind(value: string): value is ThreeAxisKind {
	return (THREE_AXIS_KINDS as readonly string[]).includes(value);
}

export function buildThreeAxisAssembly(
	segments: readonly ThreeAxisSegment[],
	opts: ThreeAxisAssemblyOptions,
): ThreeAxisAssemblyManifest {
	if (!Array.isArray(segments) || segments.length === 0) {
		throw new Error("3축 타임라인 조립에는 최소 1개 이상의 세그먼트가 필요해요");
	}
	const repoRoot = opts.repoRoot ?? resolveRepoRoot(import.meta.dir);
	const outVideoPath = resolve(opts.outVideoPath);
	const seenIds = new Set<string>();
	const axisCounts: Record<ThreeAxisKind, number> = { "25d-depth": 0, "portrait-mlx": 0, flf2v: 0, "code-overlay": 0 };

	const normalized = segments.map((seg, idx) => {
		if (!seg.id || !seg.id.trim()) throw new Error(`segments[${idx}]에 id가 필요해요`);
		if (seenIds.has(seg.id)) throw new Error(`중복된 세그먼트 id예요: "${seg.id}"`);
		seenIds.add(seg.id);
		if (!isThreeAxisKind(seg.axis)) {
			throw new Error(`지원하지 않는 3축 axis예요: "${String(seg.axis)}" (${THREE_AXIS_KINDS.join(" | ")})`);
		}
		if (!seg.clipPath || !seg.clipPath.trim()) throw new Error(`세그먼트 ${seg.id}에 clipPath가 필요해요`);
		axisCounts[seg.axis]++;
		return { ...seg, clipPath: resolve(seg.clipPath) };
	});

	const concatClips = normalized.map(s => s.clipPath);
	const transitions = normalized.slice(1).map(s => (s.transitionIn && s.transitionIn.trim() ? s.transitionIn.trim() : "cut"));
	const estimatedDurationSec = Math.round(normalized.reduce((acc, s) => acc + (s.durationSec ?? 0), 0) * 1000) / 1000;
	const concatCommand = [
		"bun",
		join(repoRoot, "features", "video-direction", "bin", "video.ts"),
		"fx",
		"concat",
		...concatClips,
		"--out",
		outVideoPath,
		...(transitions.length > 0 ? ["--transitions", transitions.join(",")] : []),
		"--json",
	];

	const absOutPath = opts.outPath ? resolve(opts.outPath) : undefined;
	const summaryLines = [
		`3축 통합 타임라인 매니페스트: 총 ${normalized.length}클립 (25d-depth=${axisCounts["25d-depth"]}, portrait-mlx=${axisCounts["portrait-mlx"]}, flf2v=${axisCounts.flf2v}, code-overlay=${axisCounts["code-overlay"]})`,
		`출력 대상: ${outVideoPath}`,
		...(absOutPath ? [`[file] ${absOutPath}`] : []),
	];
	const manifest: ThreeAxisAssemblyManifest = {
		version: 1,
		createdAt: new Date().toISOString(),
		outVideoPath,
		segments: normalized,
		concatClips,
		transitions,
		axisCounts,
		estimatedDurationSec,
		concatCommand,
		...(absOutPath ? { outPath: absOutPath } : {}),
		summaryLines,
	};
	if (absOutPath) writeAtomic(absOutPath, `${JSON.stringify(manifest, null, 2)}\n`);
	return manifest;
}
