import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchVideoCli } from "../lib/cli.ts";
import {
	DEPTH_MODEL_ID,
	ENGINE_IDS,
	FASTER_LIVE_PORTRAIT_MLX_REPO,
	formatEngineSetupCommand,
	isEngineId,
	JOYVASA_MODEL_ID,
	probeVideoEngines,
	resolveEnginePaths,
	setupVideoEngine,
	type EngineIo,
} from "../lib/engines.ts";
import { probeVideoEnv } from "../lib/env.ts";
import {
	animatePortrait,
	isPortraitBackend,
	isPortraitProfile,
	listPortraitBackends,
	planPortraitJob,
	PORTRAIT_ADAPTERS,
	PORTRAIT_BACKENDS,
	PORTRAIT_PROFILES,
	type PortraitRunRequest,
} from "../lib/portrait.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-video-3axis-a-"));
	createdTmp.push(dir);
	return dir;
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

function createVirtualEngineIo(opts: {
	dataDir: string;
	platform?: NodeJS.Platform;
	arch?: string;
	bins?: Record<string, string | null>;
	initialFiles?: Record<string, string>;
	failOnSubstring?: string;
}): {
	io: EngineIo;
	files: Map<string, string>;
	executed: string[][];
	logs: string[];
} {
	const files = new Map<string, string>(Object.entries(opts.initialFiles ?? {}));
	const executed: string[][] = [];
	const logs: string[] = [];
	const bins = opts.bins ?? { uv: "/opt/homebrew/bin/uv", python3: "/usr/bin/python3", git: "/usr/bin/git" };
	const paths = resolveEnginePaths(opts.dataDir);

	const io: EngineIo = {
		dataDir: opts.dataDir,
		repoRoot: REPO_ROOT,
		platform: opts.platform ?? "darwin",
		arch: opts.arch ?? "arm64",
		which: bin => bins[bin] ?? null,
		exists: p => files.has(p),
		read: p => files.get(p) ?? null,
		write: (p, content) => {
			files.set(p, content);
		},
		remove: p => {
			for (const k of [...files.keys()]) {
				if (k === p || k.startsWith(`${p}/`)) files.delete(k);
			}
		},
		say: line => {
			logs.push(line);
		},
		exec: async argv => {
			executed.push(argv);
			const joined = argv.join(" ");
			if (opts.failOnSubstring && joined.includes(opts.failOnSubstring)) {
				return { code: 1, stdout: "", stderr: "simulated failure", timedOut: false };
			}
			if (argv[0] === "uv" && argv[1] === "venv") {
				const venvDir = argv[2]!;
				files.set(join(venvDir, "bin", "python"), "");
				files.set(join(venvDir, "pyvenv.cfg"), "home = /usr/bin");
			}
			if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "venv") {
				const venvDir = argv[3]!;
				files.set(join(venvDir, "bin", "python"), "");
				files.set(join(venvDir, "bin", "pip"), "");
				files.set(join(venvDir, "pyvenv.cfg"), "home = /usr/bin");
			}
			if (argv[0] === "git" && argv[1] === "clone") {
				files.set(join(paths.portraitMlx.repoDir, ".git"), "");
				files.set(paths.portraitMlx.runScript, "print('ok')");
			}
			if (joined.includes(JOYVASA_MODEL_ID)) {
				files.set(paths.portraitMlx.joyvasaDir, "weights");
			}
			return { code: 0, stdout: "ok", stderr: "", timedOut: false };
		},
	};
	return { io, files, executed, logs };
}

test("engines: resolveEnginePaths · probeVideoEngines · arm64 가드 · 미설치 1줄 가이드를 검증해요", () => {
	expect(ENGINE_IDS).toEqual(["depth", "portrait-mlx", "rhythm-audio"]);
	expect(isEngineId("depth")).toBe(true);
	expect(isEngineId("portrait-mlx")).toBe(true);
	expect(isEngineId("rhythm-audio")).toBe(true);
	expect(isEngineId("unknown")).toBe(false);

	const dataDir = "/virtual/dotz";
	const paths = resolveEnginePaths(dataDir);
	expect(paths.root).toBe(join(dataDir, "video-engines"));
	expect(paths.depth.venvDir).toBe(join(dataDir, "video-engines", "depth", ".venv"));
	expect(paths.portraitMlx.dir).toBe(join(dataDir, "video-engines", "portrait-mlx"));
	expect(paths.rhythmAudio.venvDir).toBe(join(dataDir, "video-engines", "rhythm-audio", ".venv"));

	const armProbe = probeVideoEngines(dataDir, REPO_ROOT, {
		existsFn: () => false,
		readFileFn: () => null,
		platform: "darwin",
		arch: "arm64",
	});
	expect(armProbe.isAppleSilicon).toBe(true);
	expect(armProbe.depth.ready).toBe(false);
	expect(armProbe.depth.setupCommand).toBe(formatEngineSetupCommand(REPO_ROOT, "depth"));
	expect(armProbe.depth.reason).toContain("engines setup depth");
	expect(armProbe.portraitMlx.supported).toBe(true);
	expect(armProbe.portraitMlx.ready).toBe(false);
	expect(armProbe.portraitMlx.reason).toContain("engines setup portrait-mlx");

	const linuxProbe = probeVideoEngines(dataDir, REPO_ROOT, {
		existsFn: () => false,
		readFileFn: () => null,
		platform: "linux",
		arch: "x64",
	});
	expect(linuxProbe.isAppleSilicon).toBe(false);
	expect(linuxProbe.portraitMlx.supported).toBe(false);
	expect(linuxProbe.portraitMlx.ready).toBe(false);
	expect(linuxProbe.portraitMlx.reason).toContain("Apple Silicon");
	expect(linuxProbe.portraitMlx.reason).toContain("live-portrait-onnx");
});

test("engines: setupVideoEngine의 dry-run, uv/venv 폴백, portrait-mlx + JoyVASA, 비-arm64 차단을 검증해요", async () => {
	const dataDir = "/virtual/dotz";

	const dryDepth = createVirtualEngineIo({ dataDir });
	const dryRes = await setupVideoEngine("depth", dryDepth.io, { dryRun: true });
	expect(dryRes.ok).toBe(true);
	expect(dryRes.dryRun).toBe(true);
	expect(dryDepth.executed.length).toBe(0);
	expect(dryRes.plannedCommands.some(c => c[0] === "uv" && c.includes("mlx"))).toBe(true);

	const fallbackDepth = createVirtualEngineIo({
		dataDir,
		platform: "linux",
		arch: "x64",
		bins: { uv: null, python3: "/usr/bin/python3", git: "/usr/bin/git" },
	});
	const depthOk = await setupVideoEngine("depth", fallbackDepth.io);
	expect(depthOk.ok).toBe(true);
	expect(depthOk.installed).toBe(true);
	expect(depthOk.status.ready).toBe(true);
	expect(depthOk.status.savedState?.installer).toBe("venv");
	expect(depthOk.status.savedState?.modelId).toBe(DEPTH_MODEL_ID);
	expect(fallbackDepth.executed[0]?.slice(0, 3)).toEqual(["python3", "-m", "venv"]);

	const nonArmPortrait = createVirtualEngineIo({ dataDir, platform: "darwin", arch: "x64" });
	const blocked = await setupVideoEngine("portrait-mlx", nonArmPortrait.io);
	expect(blocked.ok).toBe(false);
	expect(blocked.error).toContain("Apple Silicon");
	expect(nonArmPortrait.executed.length).toBe(0);

	const armPortrait = createVirtualEngineIo({ dataDir, platform: "darwin", arch: "arm64" });
	const pOk = await setupVideoEngine("portrait-mlx", armPortrait.io, { withJoyvasa: true });
	expect(pOk.ok).toBe(true);
	expect(pOk.status.ready).toBe(true);
	expect(pOk.status.joyvasaInstalled).toBe(true);
	expect(pOk.status.savedState?.repoUrl).toBe(FASTER_LIVE_PORTRAIT_MLX_REPO);
	expect(armPortrait.executed.some(c => c.includes(FASTER_LIVE_PORTRAIT_MLX_REPO))).toBe(true);
	expect(armPortrait.executed.some(c => c.includes(JOYVASA_MODEL_ID))).toBe(true);

	const uvRhythm = createVirtualEngineIo({
		dataDir,
		bins: { uv: "/opt/homebrew/bin/uv", "python3.11": "/opt/homebrew/bin/python3.11", python3: "/opt/homebrew/bin/python3" },
	});
	const rDry = await setupVideoEngine("rhythm-audio", uvRhythm.io, { dryRun: true });
	expect(rDry.ok).toBe(true);
	expect(rDry.plannedCommands[0]).toEqual(["uv", "venv", "--python", "3.11", resolveEnginePaths(dataDir).rhythmAudio.venvDir]);
	expect(rDry.plannedCommands[2]?.[1]).toBe("-c");

	const py312Rhythm = createVirtualEngineIo({
		dataDir,
		bins: { uv: null, "python3.12": "/opt/homebrew/bin/python3.12", python3: "/opt/homebrew/bin/python3" },
	});
	const r312 = await setupVideoEngine("rhythm-audio", py312Rhythm.io, { dryRun: true });
	expect(r312.ok).toBe(true);
	expect(r312.plannedCommands[0]?.[0]).toBe("/opt/homebrew/bin/python3.12");

	const barePy3Rhythm = createVirtualEngineIo({
		dataDir,
		bins: { uv: null, python3: "/opt/homebrew/bin/python3" },
	});
	const rBlocked = await setupVideoEngine("rhythm-audio", barePy3Rhythm.io);
	expect(rBlocked.ok).toBe(false);
	expect(rBlocked.error).toContain("3.11");
});

test("portrait: 어댑터 3종(faster-live-portrait-mlx 기본, onnx 폴백, external-motion 비활성)과 모드 검증을 확인해요", async () => {
	const dir = makeTempDir();
	const sourcePng = join(dir, "char.png");
	const voiceWav = join(dir, "voice.wav");
	const drivingMp4 = join(dir, "drive.mp4");
	const outMp4 = join(dir, "talk.mp4");
	writeFileSync(sourcePng, "fake-png");
	writeFileSync(voiceWav, "fake-wav");
	writeFileSync(drivingMp4, "fake-mp4");

	expect(PORTRAIT_BACKENDS).toEqual(["faster-live-portrait-mlx", "live-portrait-onnx", "external-motion"]);
	expect(PORTRAIT_PROFILES).toEqual(["quality", "speed", "turbo", "ultra"]);
	expect(isPortraitBackend("faster-live-portrait-mlx")).toBe(true);
	expect(isPortraitProfile("turbo")).toBe(true);
	expect(PORTRAIT_ADAPTERS["external-motion"].defaultEnabled).toBe(false);

	expect(() =>
		planPortraitJob({ source: sourcePng, out: outMp4 }, { dataDir: dir, repoRoot: REPO_ROOT }),
	).toThrow(/--audio.*--driving/);
	expect(() =>
		planPortraitJob(
			{ source: sourcePng, audio: voiceWav, driving: drivingMp4, out: outMp4 },
			{ dataDir: dir, repoRoot: REPO_ROOT },
		),
	).toThrow(/동시에 지정할 수 없어요/);

	const backends = listPortraitBackends(dir, REPO_ROOT, {
		envProbeOpts: { existsFn: () => false, whichFn: () => null, platform: "darwin", arch: "arm64" },
	});
	const extBackend = backends.find(b => b.id === "external-motion")!;
	expect(extBackend.availability.enabled).toBe(false);
	expect(extBackend.availability.ready).toBe(false);
	expect(extBackend.availability.reason).toContain("구독 불필요");

	const missingRes = await animatePortrait(
		{ source: sourcePng, audio: voiceWav, out: outMp4, profile: "speed" },
		{
			dataDir: dir,
			repoRoot: REPO_ROOT,
			envProbeOpts: {
				existsFn: p => p === sourcePng || p === voiceWav,
				readFileFn: () => null,
				platform: "darwin",
				arch: "arm64",
			},
		},
	);
	expect(missingRes.ok).toBe(false);
	expect(missingRes.setupCommand).toContain("engines setup portrait-mlx --with-joyvasa");

	const paths = resolveEnginePaths(dir);
	const noJoyvasa = await animatePortrait(
		{ source: sourcePng, audio: voiceWav, out: outMp4 },
		{
			dataDir: dir,
			repoRoot: REPO_ROOT,
			envProbeOpts: {
				existsFn: p =>
					p === sourcePng || p === voiceWav || p === paths.portraitMlx.pythonBin || p === paths.portraitMlx.runScript,
				readFileFn: () => null,
				platform: "darwin",
				arch: "arm64",
			},
		},
	);
	expect(noJoyvasa.ok).toBe(false);
	expect(noJoyvasa.error).toContain("JoyVASA");
	expect(noJoyvasa.setupCommand).toContain("--with-joyvasa");

	const seenReqs: PortraitRunRequest[] = [];
	const okRes = await animatePortrait(
		{
			source: sourcePng,
			audio: voiceWav,
			out: outMp4,
			profile: "turbo",
			animal: true,
			retargetEyes: true,
			retargetLip: true,
		},
		{
			dataDir: dir,
			repoRoot: REPO_ROOT,
			envProbeOpts: {
				existsFn: p =>
					p === sourcePng ||
					p === voiceWav ||
					p === paths.portraitMlx.pythonBin ||
					p === paths.portraitMlx.runScript ||
					p === paths.portraitMlx.joyvasaDir,
				readFileFn: () => null,
				platform: "darwin",
				arch: "arm64",
			},
			runner: async req => {
				seenReqs.push(req);
				writeFileSync(req.plan.outPath, "fake-mp4");
				return { exitCode: 0, stdout: "done", stderr: "", timedOut: false };
			},
		},
	);
	expect(okRes.ok).toBe(true);
	expect(seenReqs.length).toBe(1);
	expect(seenReqs[0]!.command).toContain("--audio");
	expect(seenReqs[0]!.command).toContain("--profile");
	expect(seenReqs[0]!.command).toContain("turbo");
	expect(seenReqs[0]!.command).toContain("--animal");
	expect(seenReqs[0]!.command).toContain("--retarget-eyes");
	expect(seenReqs[0]!.command).toContain("--retarget-lip");
	expect(okRes.metaPath && existsSync(okRes.metaPath)).toBe(true);
	const savedMeta = JSON.parse(readFileSync(okRes.metaPath!, "utf8")) as Record<string, unknown>;
	expect(savedMeta.ok).toBe(true);
	expect(savedMeta.mode).toBe("audio");
	expect(savedMeta.animal).toBe(true);
});

test("env.ts 신규 engines 프로브 및 CLI engines/portrait 라우팅을 검증해요", async () => {
	const dir = makeTempDir();
	const paths = resolveEnginePaths(dir);
	const env = probeVideoEnv(dir, REPO_ROOT, {
		whichFn: bin => (bin === "ffmpeg" || bin === "bun" ? `/usr/bin/${bin}` : null),
		existsFn: p =>
			p === paths.depth.pythonBin ||
			p === paths.depth.pyvenvCfg ||
			p === paths.portraitMlx.pythonBin ||
			p === paths.portraitMlx.runScript ||
			p === paths.portraitMlx.joyvasaDir,
		readFileFn: () => null,
		platform: "darwin",
		arch: "arm64",
	});
	expect(env.engines.depth.ready).toBe(true);
	expect(env.engines.portraitMlx.ready).toBe(true);
	expect(env.engines.portraitMlx.joyvasaInstalled).toBe(true);
	expect(env.engines.rhythmAudio.ready).toBe(false);
	expect(env.summaryLines.some(l => l.includes("로컬 영상 엔진:") && l.includes("depth=준비됨") && l.includes("+JoyVASA") && l.includes("rhythm-audio="))).toBe(true);

	const { io } = createVirtualEngineIo({ dataDir: dir });
	const deps = {
		dataDir: dir,
		repoRoot: REPO_ROOT,
		engineIo: io,
		envProbeOpts: {
			existsFn: io.exists,
			readFileFn: io.read,
			whichFn: io.which,
			platform: "darwin" as const,
			arch: "arm64",
		},
	};

	const stOut = await dispatchVideoCli(["engines", "status", "--json"], deps);
	expect(stOut.code).toBe(0);
	expect((stOut.json.depth as { ready: boolean }).ready).toBe(false);

	const setupDry = await dispatchVideoCli(["engines", "setup", "portrait-mlx", "--with-joyvasa", "--dry-run", "--json"], deps);
	expect(setupDry.code).toBe(0);
	expect(setupDry.json.dryRun).toBe(true);
	expect((setupDry.json.plannedCommands as string[][]).some(c => c.includes(JOYVASA_MODEL_ID))).toBe(true);

	const srcPng = join(dir, "face.png");
	const drvMp4 = join(dir, "drv.mp4");
	writeFileSync(srcPng, "png");
	writeFileSync(drvMp4, "mp4");
	const pDry = await dispatchVideoCli(
		["portrait", "animate", "--source", srcPng, "--driving", drvMp4, "--out", join(dir, "out.mp4"), "--profile", "speed", "--dry-run", "--json"],
		{
			...deps,
			envProbeOpts: {
				existsFn: p => p === srcPng || p === drvMp4,
				readFileFn: () => null,
				platform: "darwin",
				arch: "arm64",
			},
		},
	);
	expect(pDry.code).toBe(0);
	expect(pDry.json.dryRun).toBe(true);
	expect((pDry.json.plan as { mode: string }).mode).toBe("driving");
});
