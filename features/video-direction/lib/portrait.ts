import { existsSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import {
	formatEngineSetupCommand,
	probeVideoEngines,
	resolveEnginePaths,
	type ProbeEnginesOptions,
} from "./engines.ts";
import { buildExtraPath, readStreamBounded, writeAtomic } from "./store.ts";

export const PORTRAIT_BACKENDS = ["faster-live-portrait-mlx", "live-portrait-onnx", "external-motion"] as const;
export type PortraitBackendId = (typeof PORTRAIT_BACKENDS)[number];

export const PORTRAIT_PROFILES = ["quality", "speed", "turbo", "ultra"] as const;
export type PortraitProfileId = (typeof PORTRAIT_PROFILES)[number];

export type PortraitDriveMode = "audio" | "driving";

export type PortraitAnimateInput = {
	source: string;
	audio?: string;
	driving?: string;
	out: string;
	backend?: PortraitBackendId;
	profile?: PortraitProfileId;
	animal?: boolean;
	retargetEyes?: boolean;
	retargetLip?: boolean;
	timeoutMs?: number;
};

export type PortraitAvailabilityContext = {
	dataDir: string;
	repoRoot: string;
	mode: PortraitDriveMode;
	envProbeOpts?: ProbeEnginesOptions;
	externalMotionCmd?: string;
};

export type PortraitBackendAvailability = {
	backend: PortraitBackendId;
	enabled: boolean;
	ready: boolean;
	localFree: boolean;
	reason?: string;
	setupCommand?: string;
};

export type PortraitJobPlan = {
	backend: PortraitBackendId;
	mode: PortraitDriveMode;
	sourcePath: string;
	audioPath?: string;
	drivingPath?: string;
	outPath: string;
	metaPath: string;
	profile: PortraitProfileId;
	animal: boolean;
	retargetEyes: boolean;
	retargetLip: boolean;
	timeoutMs: number;
	cwd?: string;
	availability: PortraitBackendAvailability;
	command: string[];
};

export type PortraitRunRequest = {
	plan: PortraitJobPlan;
	command: string[];
	cwd?: string;
	timeoutMs: number;
};

export type PortraitRunResult = {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
};

export type PortraitRunner = (req: PortraitRunRequest) => Promise<PortraitRunResult>;

export type PortraitBackendAdapter = {
	id: PortraitBackendId;
	nameKo: string;
	localFree: boolean;
	defaultEnabled: boolean;
	description: string;
	checkAvailability: (ctx: PortraitAvailabilityContext) => PortraitBackendAvailability;
	buildCommand: (job: Omit<PortraitJobPlan, "availability" | "command">, ctx: PortraitAvailabilityContext) => string[];
	resolveCwd?: (ctx: PortraitAvailabilityContext) => string | undefined;
};

export type PlanPortraitOptions = {
	dataDir: string;
	repoRoot: string;
	skipInputCheck?: boolean;
	envProbeOpts?: ProbeEnginesOptions;
	externalMotionCmd?: string;
};

export type AnimatePortraitOptions = PlanPortraitOptions & {
	dryRun?: boolean;
	runner?: PortraitRunner;
};

export type PortraitAnimateResult = {
	ok: boolean;
	dryRun: boolean;
	plan: PortraitJobPlan;
	outPath?: string;
	metaPath?: string;
	exitCode?: number;
	stderr?: string;
	error?: string;
	setupCommand?: string;
	summaryLines: string[];
};

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".flac", ".ogg"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".mkv", ".webm"]);

export function isPortraitBackend(value: string): value is PortraitBackendId {
	return (PORTRAIT_BACKENDS as readonly string[]).includes(value);
}

export function isPortraitProfile(value: string): value is PortraitProfileId {
	return (PORTRAIT_PROFILES as readonly string[]).includes(value);
}

const fasterLivePortraitAdapter: PortraitBackendAdapter = {
	id: "faster-live-portrait-mlx",
	nameKo: "FasterLivePortrait-MLX (로컬 무료 · Apple Silicon)",
	localFree: true,
	defaultEnabled: true,
	description: "Apple Silicon MLX 기반 실시간 표정·립싱크 엔진 (JoyVASA 오디오 구동 및 드라이빙 영상 구동 지원, 추가 구독 0원)",
	checkAvailability(ctx) {
		const engines = probeVideoEngines(ctx.dataDir, ctx.repoRoot, ctx.envProbeOpts);
		const st = engines.portraitMlx;
		if (!st.supported) {
			return {
				backend: "faster-live-portrait-mlx",
				enabled: true,
				ready: false,
				localFree: true,
				reason: st.reason,
			};
		}
		if (!st.installed) {
			const setupCommand = formatEngineSetupCommand(ctx.repoRoot, "portrait-mlx", {
				withJoyvasa: ctx.mode === "audio",
			});
			return {
				backend: "faster-live-portrait-mlx",
				enabled: true,
				ready: false,
				localFree: true,
				reason: `FasterLivePortrait-MLX 엔진이 설치되지 않았어요. 먼저 설치하세요: ${setupCommand}`,
				setupCommand,
			};
		}
		if (ctx.mode === "audio" && !st.joyvasaInstalled) {
			const setupCommand = formatEngineSetupCommand(ctx.repoRoot, "portrait-mlx", { withJoyvasa: true });
			return {
				backend: "faster-live-portrait-mlx",
				enabled: true,
				ready: false,
				localFree: true,
				reason: `오디오 구동(--audio) 립싱크를 위해 JoyVASA 가중치가 필요해요. 설치 명령: ${setupCommand}`,
				setupCommand,
			};
		}
		return {
			backend: "faster-live-portrait-mlx",
			enabled: true,
			ready: true,
			localFree: true,
		};
	},
	resolveCwd(ctx) {
		return resolveEnginePaths(ctx.dataDir).portraitMlx.repoDir;
	},
	buildCommand(job, ctx) {
		const paths = resolveEnginePaths(ctx.dataDir).portraitMlx;
		const cmd = [
			paths.pythonBin,
			paths.runScript,
			"--source",
			job.sourcePath,
			...(job.mode === "audio" && job.audioPath ? ["--audio", job.audioPath] : []),
			...(job.mode === "driving" && job.drivingPath ? ["--driving", job.drivingPath] : []),
			"--output",
			job.outPath,
			"--profile",
			job.profile,
		];
		if (job.animal) cmd.push("--animal");
		if (job.retargetEyes) cmd.push("--retarget-eyes");
		if (job.retargetLip) cmd.push("--retarget-lip");
		return cmd;
	},
};

const livePortraitOnnxAdapter: PortraitBackendAdapter = {
	id: "live-portrait-onnx",
	nameKo: "LivePortrait-ONNX (크로스플랫폼 로컬 폴백)",
	localFree: true,
	defaultEnabled: true,
	description: "비-Apple Silicon(x86_64/Linux/Windows) 환경을 위한 로컬 ONNX Runtime 폴백 어댑터 명세",
	checkAvailability(ctx) {
		const whichFn = ctx.envProbeOpts?.whichFn ?? (bin => Bun.which(bin, { PATH: buildExtraPath() }) ?? null);
		const existsFn = ctx.envProbeOpts?.existsFn ?? existsSync;
		const onnxBin = whichFn("live-portrait-onnx");
		const localScript = resolve(ctx.dataDir, "video-engines", "live-portrait-onnx", "run.py");
		const ready = Boolean(onnxBin) || existsFn(localScript);
		return {
			backend: "live-portrait-onnx",
			enabled: true,
			ready,
			localFree: true,
			...(!ready
				? {
					reason: `live-portrait-onnx 실행기를 찾을 수 없어요 (PATH의 live-portrait-onnx 또는 ${localScript} 배치 필요)`,
				}
				: {}),
		};
	},
	buildCommand(job, ctx) {
		const whichFn = ctx.envProbeOpts?.whichFn ?? (bin => Bun.which(bin, { PATH: buildExtraPath() }) ?? null);
		const onnxBin = whichFn("live-portrait-onnx");
		const base = onnxBin
			? [onnxBin]
			: ["python3", resolve(ctx.dataDir, "video-engines", "live-portrait-onnx", "run.py")];
		return [
			...base,
			"--source",
			job.sourcePath,
			...(job.mode === "audio" && job.audioPath ? ["--audio", job.audioPath] : []),
			...(job.mode === "driving" && job.drivingPath ? ["--driving", job.drivingPath] : []),
			"--output",
			job.outPath,
			"--profile",
			job.profile,
			...(job.animal ? ["--animal"] : []),
			...(job.retargetEyes ? ["--retarget-eyes"] : []),
			...(job.retargetLip ? ["--retarget-lip"] : []),
		];
	},
};

const externalMotionAdapter: PortraitBackendAdapter = {
	id: "external-motion",
	nameKo: "외부 모션 API 어댑터 (기본 비활성 · 선택형)",
	localFree: false,
	defaultEnabled: false,
	description: "Kling/Runway/Grok Imagine 등 외부 모션 API용 선택형 슬롯 (기본 비활성 — 추가 구독을 요구하지 않음)",
	checkAvailability(ctx) {
		const configured = (ctx.externalMotionCmd ?? process.env.DOTZ_EXTERNAL_MOTION_CMD ?? "").trim();
		if (!configured) {
			return {
				backend: "external-motion",
				enabled: false,
				ready: false,
				localFree: false,
				reason: "기본 비활성 선택 어댑터예요 (추가 구독 불필요 — 기본 로컬 엔진 faster-live-portrait-mlx를 사용하세요). 외부 어댑터를 명시 연결하려면 DOTZ_EXTERNAL_MOTION_CMD를 설정하세요.",
			};
		}
		return {
			backend: "external-motion",
			enabled: true,
			ready: true,
			localFree: false,
		};
	},
	buildCommand(job, ctx) {
		const configured = (ctx.externalMotionCmd ?? process.env.DOTZ_EXTERNAL_MOTION_CMD ?? "").trim();
		const bin = configured || "external-motion-disabled";
		return [
			bin,
			"--source",
			job.sourcePath,
			...(job.mode === "audio" && job.audioPath ? ["--audio", job.audioPath] : []),
			...(job.mode === "driving" && job.drivingPath ? ["--driving", job.drivingPath] : []),
			"--out",
			job.outPath,
		];
	},
};

export const PORTRAIT_ADAPTERS: Record<PortraitBackendId, PortraitBackendAdapter> = {
	"faster-live-portrait-mlx": fasterLivePortraitAdapter,
	"live-portrait-onnx": livePortraitOnnxAdapter,
	"external-motion": externalMotionAdapter,
};

export function listPortraitBackends(
	dataDir: string,
	repoRoot: string,
	opts: { envProbeOpts?: ProbeEnginesOptions; externalMotionCmd?: string } = {},
): Array<{
	id: PortraitBackendId;
	nameKo: string;
	localFree: boolean;
	defaultEnabled: boolean;
	description: string;
	availability: PortraitBackendAvailability;
}> {
	return PORTRAIT_BACKENDS.map(id => {
		const adapter = PORTRAIT_ADAPTERS[id];
		return {
			id,
			nameKo: adapter.nameKo,
			localFree: adapter.localFree,
			defaultEnabled: adapter.defaultEnabled,
			description: adapter.description,
			availability: adapter.checkAvailability({
				dataDir,
				repoRoot,
				mode: "driving",
				envProbeOpts: opts.envProbeOpts,
				externalMotionCmd: opts.externalMotionCmd,
			}),
		};
	});
}

export function planPortraitJob(input: PortraitAnimateInput, opts: PlanPortraitOptions): PortraitJobPlan {
	const backend: PortraitBackendId = input.backend ?? "faster-live-portrait-mlx";
	if (!isPortraitBackend(backend)) {
		throw new Error(`지원하지 않는 portrait backend예요: "${String(backend)}" (${PORTRAIT_BACKENDS.join(" | ")})`);
	}
	const profile: PortraitProfileId = input.profile ?? "speed";
	if (!isPortraitProfile(profile)) {
		throw new Error(`지원하지 않는 portrait profile이에요: "${String(profile)}" (${PORTRAIT_PROFILES.join(" | ")})`);
	}
	if (!input.source || !input.source.trim()) {
		throw new Error("portrait animate requires --source <image.png>");
	}
	if (!input.out || !input.out.trim()) {
		throw new Error("portrait animate requires --out <out.mp4>");
	}
	const hasAudio = Boolean(input.audio && input.audio.trim());
	const hasDriving = Boolean(input.driving && input.driving.trim());
	if (!hasAudio && !hasDriving) {
		throw new Error("portrait animate requires --audio <wav|mp3> 또는 --driving <mp4> 중 하나");
	}
	if (hasAudio && hasDriving) {
		throw new Error("--audio와 --driving은 동시에 지정할 수 없어요 (오디오 구동 또는 드라이빙 영상 구동 중 하나 선택)");
	}

	const existsFn = opts.envProbeOpts?.existsFn ?? existsSync;
	const sourcePath = resolve(input.source);
	const sourceExt = extname(sourcePath).toLowerCase();
	if (!IMAGE_EXTS.has(sourceExt)) {
		throw new Error(`지원하지 않는 --source 이미지 확장자예요: "${sourceExt}" (${[...IMAGE_EXTS].join(", ")})`);
	}
	if (!opts.skipInputCheck && !existsFn(sourcePath)) {
		throw new Error(`--source 이미지 파일을 찾을 수 없어요: ${sourcePath}`);
	}

	let mode: PortraitDriveMode;
	let audioPath: string | undefined;
	let drivingPath: string | undefined;
	if (hasAudio) {
		mode = "audio";
		audioPath = resolve(input.audio!);
		const audioExt = extname(audioPath).toLowerCase();
		if (!AUDIO_EXTS.has(audioExt)) {
			throw new Error(`지원하지 않는 --audio 확장자예요: "${audioExt}" (${[...AUDIO_EXTS].join(", ")})`);
		}
		if (!opts.skipInputCheck && !existsFn(audioPath)) {
			throw new Error(`--audio 파일을 찾을 수 없어요: ${audioPath}`);
		}
	} else {
		mode = "driving";
		drivingPath = resolve(input.driving!);
		const drivingExt = extname(drivingPath).toLowerCase();
		if (!VIDEO_EXTS.has(drivingExt)) {
			throw new Error(`지원하지 않는 --driving 영상 확장자예요: "${drivingExt}" (${[...VIDEO_EXTS].join(", ")})`);
		}
		if (!opts.skipInputCheck && !existsFn(drivingPath)) {
			throw new Error(`--driving 영상 파일을 찾을 수 없어요: ${drivingPath}`);
		}
	}

	const outPath = resolve(input.out);
	const outExt = extname(outPath).toLowerCase();
	if (outExt !== ".mp4" && outExt !== ".mov") {
		throw new Error(`--out 출력 파일은 .mp4 또는 .mov 확장자여야 해요: "${outPath}"`);
	}
	const metaPath = `${outPath.slice(0, -outExt.length)}.portrait.json`;
	const rawTimeout = input.timeoutMs ?? 300_000;
	if (!Number.isFinite(rawTimeout) || rawTimeout < 5_000 || rawTimeout > 1_800_000) {
		throw new Error(`유효하지 않은 timeoutMs 값이에요: ${rawTimeout} (5000~1800000ms)`);
	}

	const adapter = PORTRAIT_ADAPTERS[backend];
	const ctx: PortraitAvailabilityContext = {
		dataDir: opts.dataDir,
		repoRoot: opts.repoRoot,
		mode,
		envProbeOpts: opts.envProbeOpts,
		externalMotionCmd: opts.externalMotionCmd,
	};
	const availability = adapter.checkAvailability(ctx);
	const baseJob = {
		backend,
		mode,
		sourcePath,
		...(audioPath ? { audioPath } : {}),
		...(drivingPath ? { drivingPath } : {}),
		outPath,
		metaPath,
		profile,
		animal: Boolean(input.animal),
		retargetEyes: Boolean(input.retargetEyes),
		retargetLip: Boolean(input.retargetLip),
		timeoutMs: Math.round(rawTimeout),
		cwd: adapter.resolveCwd ? adapter.resolveCwd(ctx) : undefined,
	};
	const command = adapter.buildCommand(baseJob, ctx);

	return {
		...baseJob,
		availability,
		command,
	};
}

async function defaultPortraitRunner(req: PortraitRunRequest): Promise<PortraitRunResult> {
	const extraPath = buildExtraPath();
	const cwd = req.cwd && existsSync(req.cwd) ? req.cwd : dirname(req.plan.outPath);
	const proc = Bun.spawn(req.command, {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, PATH: extraPath },
		timeout: req.timeoutMs,
		killSignal: "SIGTERM",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		readStreamBounded(proc.stdout, 512 * 1024),
		readStreamBounded(proc.stderr, 256 * 1024),
		proc.exited,
	]);
	const timedOut = proc.signalCode === "SIGTERM";
	return { exitCode: timedOut ? exitCode || 124 : exitCode, stdout, stderr, timedOut };
}

export async function animatePortrait(
	input: PortraitAnimateInput,
	opts: AnimatePortraitOptions,
): Promise<PortraitAnimateResult> {
	const plan = planPortraitJob(input, opts);

	if (opts.dryRun) {
		const lines = [
			`[dry-run] 포트레이트 애니메이션 계획 (${plan.backend} · ${plan.mode} · profile=${plan.profile})`,
			`  source: ${plan.sourcePath}`,
			`  drive: ${plan.audioPath ?? plan.drivingPath}`,
			`  out: ${plan.outPath}`,
			`  cmd: ${plan.command.join(" ")}`,
			...(!plan.availability.ready && plan.availability.reason ? [`  주의: ${plan.availability.reason}`] : []),
		];
		return {
			ok: true,
			dryRun: true,
			plan,
			...(plan.availability.setupCommand ? { setupCommand: plan.availability.setupCommand } : {}),
			summaryLines: lines,
		};
	}

	if (!plan.availability.ready) {
		const error = plan.availability.reason ?? `${plan.backend} 백엔드가 준비되지 않았어요`;
		return {
			ok: false,
			dryRun: false,
			plan,
			error,
			...(plan.availability.setupCommand ? { setupCommand: plan.availability.setupCommand } : {}),
			summaryLines: [
				`포트레이트 애니메이션 실행 불가 (${plan.backend}): ${error}`,
				...(plan.availability.setupCommand ? [`설치 명령: ${plan.availability.setupCommand}`] : []),
			],
		};
	}

	const runner = opts.runner ?? defaultPortraitRunner;
	const run = await runner({
		plan,
		command: plan.command,
		cwd: plan.cwd,
		timeoutMs: plan.timeoutMs,
	});
	if (run.exitCode !== 0) {
		const errText = run.timedOut
			? `포트레이트 애니메이션 타임아웃 (${Math.round(plan.timeoutMs / 1000)}초 초과)`
			: (run.stderr || run.stdout).trim().slice(-300) || `exit code ${run.exitCode}`;
		return {
			ok: false,
			dryRun: false,
			plan,
			exitCode: run.exitCode,
			stderr: run.stderr,
			error: errText,
			summaryLines: [`포트레이트 애니메이션 실패 (${plan.backend}): ${errText}`],
		};
	}

	const metaPayload = {
		ok: true,
		backend: plan.backend,
		mode: plan.mode,
		profile: plan.profile,
		sourcePath: plan.sourcePath,
		...(plan.audioPath ? { audioPath: plan.audioPath } : {}),
		...(plan.drivingPath ? { drivingPath: plan.drivingPath } : {}),
		outPath: plan.outPath,
		animal: plan.animal,
		retargetEyes: plan.retargetEyes,
		retargetLip: plan.retargetLip,
		command: plan.command,
		createdAt: new Date().toISOString(),
	};
	writeAtomic(plan.metaPath, `${JSON.stringify(metaPayload, null, 2)}\n`);

	return {
		ok: true,
		dryRun: false,
		plan,
		outPath: plan.outPath,
		metaPath: plan.metaPath,
		exitCode: run.exitCode,
		summaryLines: [
			`[file] ${plan.outPath}`,
			`[file] ${plan.metaPath}`,
			`포트레이트 애니메이션 완료: ${plan.backend} (${plan.mode}, profile=${plan.profile})`,
		],
	};
}
