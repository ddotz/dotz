import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildExtraPath, readStreamBounded, writeAtomic } from "./store.ts";

export const ENGINE_IDS = ["depth", "portrait-mlx", "rhythm-audio"] as const;
export type EngineId = (typeof ENGINE_IDS)[number];

export const FASTER_LIVE_PORTRAIT_MLX_REPO = "https://github.com/ivanfioravanti/FasterLivePortrait-MLX.git";
export const DEPTH_MODEL_ID = "depth-anything/Depth-Anything-V2-Small-hf";
export const JOYVASA_MODEL_ID = "jdh-algo/JoyVASA";
export const RHYTHM_AUDIO_MODEL_ID = "htdemucs";
export const RHYTHM_AUDIO_PACKAGES = ["numpy", "soundfile", "librosa", "torch", "torchaudio", "demucs"] as const;

export type EngineExecOpts = {
	cwd?: string;
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
};

export type EngineExecResult = {
	code: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
};

export type EngineIo = {
	dataDir: string;
	repoRoot: string;
	platform: NodeJS.Platform;
	arch: string;
	exec: (argv: string[], opts?: EngineExecOpts) => Promise<EngineExecResult>;
	which: (bin: string) => string | null;
	exists: (path: string) => boolean;
	read: (path: string) => string | null;
	write: (path: string, content: string) => void;
	remove: (path: string) => void;
	say: (line: string) => void;
};

export type EnginePaths = {
	root: string;
	depth: {
		dir: string;
		venvDir: string;
		pythonBin: string;
		pipBin: string;
		pyvenvCfg: string;
		stateFile: string;
	};
	portraitMlx: {
		dir: string;
		repoDir: string;
		venvDir: string;
		pythonBin: string;
		pipBin: string;
		runScript: string;
		joyvasaDir: string;
		stateFile: string;
	};
	rhythmAudio: {
		dir: string;
		venvDir: string;
		pythonBin: string;
		pipBin: string;
		pyvenvCfg: string;
		stateFile: string;
	};
};

export type EngineSavedState = {
	ok: boolean;
	engine: EngineId;
	installedAt: string;
	installer: "uv" | "venv";
	withJoyvasa?: boolean;
	withMlx?: boolean;
	modelId?: string;
	repoUrl?: string;
};

export type EngineStatus = {
	id: EngineId;
	installed: boolean;
	ready: boolean;
	supported: boolean;
	dir: string;
	pythonBin: string;
	stateFile: string;
	runScript?: string;
	joyvasaDir?: string;
	joyvasaInstalled?: boolean;
	reason?: string;
	setupCommand: string;
	savedState: EngineSavedState | null;
};

export type VideoEnginesProbe = {
	rootDir: string;
	platform: NodeJS.Platform;
	arch: string;
	isAppleSilicon: boolean;
	depth: EngineStatus;
	portraitMlx: EngineStatus;
	rhythmAudio: EngineStatus;
	summaryLine: string;
};

export type ProbeEnginesOptions = {
	whichFn?: (bin: string) => string | null;
	existsFn?: (path: string) => boolean;
	readFileFn?: (path: string) => string | null;
	platform?: NodeJS.Platform;
	arch?: string;
};

export type SetupEngineOptions = {
	withJoyvasa?: boolean;
	dryRun?: boolean;
	rebuild?: boolean;
};

export type SetupEngineResult = {
	ok: boolean;
	engine: EngineId;
	dryRun: boolean;
	installed: boolean;
	plannedCommands: string[][];
	executedCommands: string[][];
	warnings: string[];
	status: EngineStatus;
	error?: string;
	summaryLines: string[];
};

export function isEngineId(value: string): value is EngineId {
	return (ENGINE_IDS as readonly string[]).includes(value);
}

export function resolveEnginePaths(dataDir: string): EnginePaths {
	const root = join(dataDir, "video-engines");
	const depthDir = join(root, "depth");
	const depthVenv = join(depthDir, ".venv");
	const portraitDir = join(root, "portrait-mlx");
	const portraitRepo = join(portraitDir, "repo");
	const portraitVenv = join(portraitDir, ".venv");
	const rhythmDir = join(root, "rhythm-audio");
	const rhythmVenv = join(rhythmDir, ".venv");
	return {
		root,
		depth: {
			dir: depthDir,
			venvDir: depthVenv,
			pythonBin: join(depthVenv, "bin", "python"),
			pipBin: join(depthVenv, "bin", "pip"),
			pyvenvCfg: join(depthVenv, "pyvenv.cfg"),
			stateFile: join(depthDir, "state.json"),
		},
		portraitMlx: {
			dir: portraitDir,
			repoDir: portraitRepo,
			venvDir: portraitVenv,
			pythonBin: join(portraitVenv, "bin", "python"),
			pipBin: join(portraitVenv, "bin", "pip"),
			runScript: join(portraitRepo, "run.py"),
			joyvasaDir: join(portraitDir, "checkpoints", "JoyVASA"),
			stateFile: join(portraitDir, "state.json"),
		},
		rhythmAudio: {
			dir: rhythmDir,
			venvDir: rhythmVenv,
			pythonBin: join(rhythmVenv, "bin", "python"),
			pipBin: join(rhythmVenv, "bin", "pip"),
			pyvenvCfg: join(rhythmVenv, "pyvenv.cfg"),
			stateFile: join(rhythmDir, "state.json"),
		},
	};
}

export function formatEngineSetupCommand(
	repoRoot: string,
	engine: EngineId,
	opts: { withJoyvasa?: boolean } = {},
): string {
	const suffix = engine === "portrait-mlx" && opts.withJoyvasa ? " --with-joyvasa" : "";
	return `bun ${repoRoot}/features/video-direction/bin/video.ts engines setup ${engine}${suffix}`;
}

function parseSavedState(raw: string | null): EngineSavedState | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<EngineSavedState>;
		if (!parsed || typeof parsed !== "object" || typeof parsed.ok !== "boolean") return null;
		if (typeof parsed.engine !== "string" || !isEngineId(parsed.engine)) return null;
		return {
			ok: parsed.ok,
			engine: parsed.engine,
			installedAt: typeof parsed.installedAt === "string" ? parsed.installedAt : "",
			installer: parsed.installer === "uv" ? "uv" : "venv",
			...(typeof parsed.withJoyvasa === "boolean" ? { withJoyvasa: parsed.withJoyvasa } : {}),
			...(typeof parsed.withMlx === "boolean" ? { withMlx: parsed.withMlx } : {}),
			...(typeof parsed.modelId === "string" ? { modelId: parsed.modelId } : {}),
			...(typeof parsed.repoUrl === "string" ? { repoUrl: parsed.repoUrl } : {}),
		};
	} catch {
		return null;
	}
}

function defaultReadText(filePath: string): string | null {
	try {
		return readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
}

export function probeVideoEngines(
	dataDir: string,
	repoRoot: string,
	opts: ProbeEnginesOptions = {},
): VideoEnginesProbe {
	const existsFn = opts.existsFn ?? existsSync;
	const readFileFn = opts.readFileFn ?? defaultReadText;
	const platform = opts.platform ?? process.platform;
	const arch = opts.arch ?? process.arch;
	const isAppleSilicon = platform === "darwin" && arch === "arm64";
	const paths = resolveEnginePaths(dataDir);

	const depthSaved = parseSavedState(readFileFn(paths.depth.stateFile));
	const depthInstalled =
		existsFn(paths.depth.pythonBin) &&
		(depthSaved?.ok === true || existsFn(paths.depth.pyvenvCfg));
	const depthSetupCmd = formatEngineSetupCommand(repoRoot, "depth");
	const depthStatus: EngineStatus = {
		id: "depth",
		installed: depthInstalled,
		ready: depthInstalled,
		supported: true,
		dir: paths.depth.dir,
		pythonBin: paths.depth.pythonBin,
		stateFile: paths.depth.stateFile,
		setupCommand: depthSetupCmd,
		savedState: depthSaved,
		...(!depthInstalled ? { reason: `미설치 — 설치 명령: ${depthSetupCmd}` } : {}),
	};

	const portraitSaved = parseSavedState(readFileFn(paths.portraitMlx.stateFile));
	const portraitInstalled =
		existsFn(paths.portraitMlx.pythonBin) &&
		(existsFn(paths.portraitMlx.runScript) || portraitSaved?.ok === true);
	const joyvasaInstalled =
		existsFn(paths.portraitMlx.joyvasaDir) || portraitSaved?.withJoyvasa === true;
	const portraitSetupCmd = formatEngineSetupCommand(repoRoot, "portrait-mlx");
	const portraitReady = isAppleSilicon && portraitInstalled;
	const portraitReason = !isAppleSilicon
		? `Apple Silicon macOS(darwin/arm64) 전용이에요 (현재 ${platform}/${arch}). 비-Apple Silicon 환경에서는 live-portrait-onnx 폴백을 사용하세요.`
		: !portraitInstalled
			? `미설치 — 설치 명령: ${portraitSetupCmd}`
			: undefined;

	const portraitStatus: EngineStatus = {
		id: "portrait-mlx",
		installed: portraitInstalled,
		ready: portraitReady,
		supported: isAppleSilicon,
		dir: paths.portraitMlx.dir,
		pythonBin: paths.portraitMlx.pythonBin,
		stateFile: paths.portraitMlx.stateFile,
		runScript: paths.portraitMlx.runScript,
		joyvasaDir: paths.portraitMlx.joyvasaDir,
		joyvasaInstalled,
		setupCommand: portraitSetupCmd,
		savedState: portraitSaved,
		...(portraitReason ? { reason: portraitReason } : {}),
	};

	const rhythmSaved = parseSavedState(readFileFn(paths.rhythmAudio.stateFile));
	const rhythmInstalled =
		existsFn(paths.rhythmAudio.pythonBin) &&
		(rhythmSaved?.ok === true || existsFn(paths.rhythmAudio.pyvenvCfg));
	const rhythmSetupCmd = formatEngineSetupCommand(repoRoot, "rhythm-audio");
	const rhythmStatus: EngineStatus = {
		id: "rhythm-audio",
		installed: rhythmInstalled,
		ready: rhythmInstalled,
		supported: true,
		dir: paths.rhythmAudio.dir,
		pythonBin: paths.rhythmAudio.pythonBin,
		stateFile: paths.rhythmAudio.stateFile,
		setupCommand: rhythmSetupCmd,
		savedState: rhythmSaved,
		...(!rhythmInstalled ? { reason: `미설치 — 설치 명령: ${rhythmSetupCmd}` } : {}),
	};

	const portraitLabel = portraitReady
		? `준비됨${joyvasaInstalled ? "(+JoyVASA)" : ""}`
		: isAppleSilicon
			? "미설치"
			: `미지원(${platform}/${arch})`;
	const summaryLine = `로컬 영상 엔진: depth=${depthStatus.ready ? "준비됨" : "미설치"} · portrait-mlx=${portraitLabel} · rhythm-audio=${rhythmStatus.ready ? "준비됨" : "미설치"}`;

	return {
		rootDir: paths.root,
		platform,
		arch,
		isAppleSilicon,
		depth: depthStatus,
		portraitMlx: portraitStatus,
		rhythmAudio: rhythmStatus,
		summaryLine,
	};
}

async function execEngineCommand(argv: string[], opts: EngineExecOpts = {}): Promise<EngineExecResult> {
	const timeoutMs = opts.timeoutMs ?? 300_000;
	const extraPath = buildExtraPath();
	const proc = Bun.spawn(argv, {
		cwd: opts.cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, PATH: extraPath, ...(opts.env ?? {}) },
		timeout: timeoutMs,
		killSignal: "SIGTERM",
	});
	const [stdout, stderr, code] = await Promise.all([
		readStreamBounded(proc.stdout, 512 * 1024),
		readStreamBounded(proc.stderr, 256 * 1024),
		proc.exited,
	]);
	const timedOut = proc.signalCode === "SIGTERM";
	return { code: timedOut ? code || 124 : code, stdout, stderr, timedOut };
}

export function createDefaultEngineIo(
	dataDir: string,
	repoRoot: string,
	say: (line: string) => void = () => {},
): EngineIo {
	const extraPath = buildExtraPath();
	return {
		dataDir,
		repoRoot,
		platform: process.platform,
		arch: process.arch,
		exec: execEngineCommand,
		which: bin => Bun.which(bin, { PATH: extraPath }) ?? null,
		exists: existsSync,
		read: defaultReadText,
		write: writeAtomic,
		remove: target => rmSync(target, { recursive: true, force: true }),
		say,
	};
}

type PlannedStep = {
	label: string;
	cmd: string[];
	cwd?: string;
	timeoutMs: number;
};

function buildDepthSteps(io: EngineIo, paths: EnginePaths, isAppleSilicon: boolean): {
	installer: "uv" | "venv";
	steps: PlannedStep[];
	error?: string;
} {
	const hasUv = Boolean(io.which("uv"));
	const hasPy = Boolean(io.which("python3"));
	if (!hasUv && !hasPy) {
		return {
			installer: "venv",
			steps: [],
			error: "uv 또는 python3가 필요해요. `brew install uv` 또는 `brew install python` 후 다시 실행하세요.",
		};
	}
	const packages = ["numpy", "pillow", "transformers", "torch", ...(isAppleSilicon ? ["mlx"] : [])];
	if (hasUv) {
		return {
			installer: "uv",
			steps: [
				{ label: "uv venv 생성", cmd: ["uv", "venv", paths.depth.venvDir], timeoutMs: 120_000 },
				{
					label: "Depth Anything V2 의존성 설치 (uv)",
					cmd: ["uv", "pip", "install", "--python", paths.depth.pythonBin, ...packages],
					timeoutMs: 600_000,
				},
			],
		};
	}
	return {
		installer: "venv",
		steps: [
			{ label: "python3 venv 생성", cmd: ["python3", "-m", "venv", paths.depth.venvDir], timeoutMs: 180_000 },
			{
				label: "Depth Anything V2 의존성 설치 (pip)",
				cmd: [paths.depth.pipBin, "install", ...packages],
				timeoutMs: 600_000,
			},
		],
	};
}

function buildPortraitMlxSteps(
	io: EngineIo,
	paths: EnginePaths,
	opts: SetupEngineOptions,
): {
	installer: "uv" | "venv";
	steps: PlannedStep[];
	error?: string;
} {
	if (io.platform !== "darwin" || io.arch !== "arm64") {
		return {
			installer: "venv",
			steps: [],
			error: `portrait-mlx(FasterLivePortrait-MLX)는 Apple Silicon macOS(darwin/arm64)에서만 지원해요 (현재 ${io.platform}/${io.arch}). 비-Apple Silicon 환경에서는 live-portrait-onnx 폴백 어댑터를 사용하세요.`,
		};
	}
	if (!io.which("git")) {
		return {
			installer: "venv",
			steps: [],
			error: "git이 필요해요. Xcode Command Line Tools 또는 git을 설치한 뒤 다시 실행하세요.",
		};
	}
	const hasUv = Boolean(io.which("uv"));
	const hasPy = Boolean(io.which("python3"));
	if (!hasUv && !hasPy) {
		return {
			installer: "venv",
			steps: [],
			error: "uv 또는 python3가 필요해요. `brew install uv` 또는 `brew install python` 후 다시 실행하세요.",
		};
	}

	const steps: PlannedStep[] = [];
	const repoExists = io.exists(join(paths.portraitMlx.repoDir, ".git"));
	if (!repoExists || opts.rebuild) {
		steps.push({
			label: "FasterLivePortrait-MLX 저장소 클론",
			cmd: ["git", "clone", "--depth", "1", FASTER_LIVE_PORTRAIT_MLX_REPO, paths.portraitMlx.repoDir],
			timeoutMs: 300_000,
		});
	} else {
		steps.push({
			label: "FasterLivePortrait-MLX 저장소 최신화",
			cmd: ["git", "-C", paths.portraitMlx.repoDir, "pull", "--ff-only"],
			timeoutMs: 180_000,
		});
	}

	const reqPath = join(paths.portraitMlx.repoDir, "requirements.txt");
	const installer: "uv" | "venv" = hasUv ? "uv" : "venv";
	if (hasUv) {
		steps.push({ label: "uv venv 생성", cmd: ["uv", "venv", paths.portraitMlx.venvDir], timeoutMs: 120_000 });
		steps.push({
			label: "FasterLivePortrait-MLX 의존성 설치 (uv)",
			cmd: ["uv", "pip", "install", "--python", paths.portraitMlx.pythonBin, "-r", reqPath],
			timeoutMs: 600_000,
		});
	} else {
		steps.push({ label: "python3 venv 생성", cmd: ["python3", "-m", "venv", paths.portraitMlx.venvDir], timeoutMs: 180_000 });
		steps.push({
			label: "FasterLivePortrait-MLX 의존성 설치 (pip)",
			cmd: [paths.portraitMlx.pipBin, "install", "-r", reqPath],
			timeoutMs: 600_000,
		});
	}

	if (opts.withJoyvasa) {
		if (hasUv) {
			steps.push({
				label: "huggingface_hub 설치 (uv)",
				cmd: ["uv", "pip", "install", "--python", paths.portraitMlx.pythonBin, "huggingface_hub"],
				timeoutMs: 300_000,
			});
		} else {
			steps.push({
				label: "huggingface_hub 설치 (pip)",
				cmd: [paths.portraitMlx.pipBin, "install", "huggingface_hub"],
				timeoutMs: 300_000,
			});
		}
		steps.push({
			label: "JoyVASA 오디오 립싱크 가중치 다운로드",
			cmd: [
				paths.portraitMlx.pythonBin,
				"-c",
				"import sys; from huggingface_hub import snapshot_download; snapshot_download(sys.argv[1], local_dir=sys.argv[2])",
				JOYVASA_MODEL_ID,
				paths.portraitMlx.joyvasaDir,
			],
			timeoutMs: 900_000,
		});
	}

	return { installer, steps };
}

function buildRhythmAudioSteps(io: EngineIo, paths: EnginePaths): {
	installer: "uv" | "venv";
	steps: PlannedStep[];
	error?: string;
} {
	const hasUv = Boolean(io.which("uv"));
	const verifyStep: PlannedStep = {
		label: "rhythm-audio 패키지 import 검증",
		cmd: [paths.rhythmAudio.pythonBin, "-c", "import demucs, librosa, soundfile, numpy, torch; print('ok')"],
		timeoutMs: 120_000,
	};
	if (hasUv) {
		const pyTarget = io.which("python3.11") ? "3.11" : io.which("python3.12") ? "3.12" : "3.11";
		return {
			installer: "uv",
			steps: [
				{
					label: `uv venv 생성 (Python ${pyTarget})`,
					cmd: ["uv", "venv", "--python", pyTarget, paths.rhythmAudio.venvDir],
					timeoutMs: 120_000,
				},
				{
					label: "Demucs + librosa 의존성 설치 (uv)",
					cmd: ["uv", "pip", "install", "--python", paths.rhythmAudio.pythonBin, ...RHYTHM_AUDIO_PACKAGES],
					timeoutMs: 900_000,
				},
				verifyStep,
			],
		};
	}
	const py311 = io.which("python3.11");
	const py312 = io.which("python3.12");
	const pyBin = py311 ?? py312;
	if (!pyBin) {
		return {
			installer: "venv",
			steps: [],
			error: "rhythm-audio는 Python 3.11 또는 3.12가 필요해요 (Python 3.13+는 PyTorch/Demucs 휠 미지원). `brew install uv` 또는 `brew install python@3.11` 후 다시 실행하세요.",
		};
	}
	return {
		installer: "venv",
		steps: [
			{ label: "Python 3.11/3.12 venv 생성", cmd: [pyBin, "-m", "venv", paths.rhythmAudio.venvDir], timeoutMs: 180_000 },
			{
				label: "Demucs + librosa 의존성 설치 (pip)",
				cmd: [paths.rhythmAudio.pipBin, "install", ...RHYTHM_AUDIO_PACKAGES],
				timeoutMs: 900_000,
			},
			verifyStep,
		],
	};
}

export async function setupVideoEngine(
	engine: EngineId,
	io: EngineIo,
	opts: SetupEngineOptions = {},
): Promise<SetupEngineResult> {
	const paths = resolveEnginePaths(io.dataDir);
	const isAppleSilicon = io.platform === "darwin" && io.arch === "arm64";
	const plan =
		engine === "depth"
			? buildDepthSteps(io, paths, isAppleSilicon)
			: engine === "portrait-mlx"
				? buildPortraitMlxSteps(io, paths, opts)
				: buildRhythmAudioSteps(io, paths);

	const probeNow = () => {
		const probed = probeVideoEngines(io.dataDir, io.repoRoot, {
			existsFn: io.exists,
			readFileFn: io.read,
			whichFn: io.which,
			platform: io.platform,
			arch: io.arch,
		});
		return engine === "depth"
			? probed.depth
			: engine === "portrait-mlx"
				? probed.portraitMlx
				: probed.rhythmAudio;
	};

	if (plan.error) {
		const status = probeNow();
		return {
			ok: false,
			engine,
			dryRun: Boolean(opts.dryRun),
			installed: status.installed,
			plannedCommands: [],
			executedCommands: [],
			warnings: [],
			status,
			error: plan.error,
			summaryLines: [`엔진 셋업 불가(${engine}): ${plan.error}`],
		};
	}

	const plannedCommands = plan.steps.map(s => s.cmd);
	if (opts.dryRun) {
		const status = probeNow();
		return {
			ok: true,
			engine,
			dryRun: true,
			installed: status.installed,
			plannedCommands,
			executedCommands: [],
			warnings: [],
			status,
			summaryLines: [
				`[dry-run] ${engine} 엔진 셋업 예정 (${plannedCommands.length}단계, installer=${plan.installer})`,
				...plannedCommands.map((cmd, idx) => `  #${idx + 1}: ${cmd.join(" ")}`),
			],
		};
	}

	if (opts.rebuild) {
		const targetDir =
			engine === "depth"
				? paths.depth.dir
				: engine === "portrait-mlx"
					? paths.portraitMlx.dir
					: paths.rhythmAudio.dir;
		if (io.exists(targetDir)) io.remove(targetDir);
	}

	const executedCommands: string[][] = [];
	const warnings: string[] = [];
	for (const step of plan.steps) {
		io.say(`[${engine}] ${step.label}`);
		const res = await io.exec(step.cmd, { cwd: step.cwd, timeoutMs: step.timeoutMs });
		executedCommands.push(step.cmd);
		if (res.code !== 0) {
			const tail = (res.stderr || res.stdout).trim().slice(-300);
			const reason = res.timedOut
				? `${step.label} 타임아웃 (${Math.round(step.timeoutMs / 1000)}초 초과)`
				: `${step.label} 실패 (exit ${res.code}): ${tail || "출력 없음"}`;
			const status = probeNow();
			return {
				ok: false,
				engine,
				dryRun: false,
				installed: status.installed,
				plannedCommands,
				executedCommands,
				warnings,
				status,
				error: reason,
				summaryLines: [`엔진 셋업 실패(${engine}): ${reason}`],
			};
		}
	}

	const savedState: EngineSavedState = {
		ok: true,
		engine,
		installedAt: new Date().toISOString(),
		installer: plan.installer,
		...(engine === "depth" ? { withMlx: isAppleSilicon, modelId: DEPTH_MODEL_ID } : {}),
		...(engine === "portrait-mlx"
			? { withJoyvasa: Boolean(opts.withJoyvasa), repoUrl: FASTER_LIVE_PORTRAIT_MLX_REPO }
			: {}),
		...(engine === "rhythm-audio" ? { modelId: RHYTHM_AUDIO_MODEL_ID } : {}),
	};
	const statePath =
		engine === "depth"
			? paths.depth.stateFile
			: engine === "portrait-mlx"
				? paths.portraitMlx.stateFile
				: paths.rhythmAudio.stateFile;
	io.write(statePath, `${JSON.stringify(savedState, null, 2)}\n`);

	const status = probeNow();
	return {
		ok: true,
		engine,
		dryRun: false,
		installed: status.installed,
		plannedCommands,
		executedCommands,
		warnings,
		status,
		summaryLines: [
			`${engine} 엔진 셋업을 완료했어요 (${status.dir})`,
			`상태: ready=${status.ready}${engine === "portrait-mlx" ? ` · joyvasa=${Boolean(status.joyvasaInstalled)}` : ""}`,
		],
	};
}
