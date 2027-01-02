import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	fail,
	getBool,
	getStr,
	parseDurationFlag,
	parseOptionalNumber,
	type FlagMap,
	type VideoCliOutcome,
} from "./cli-media.ts";
import {
	initMotionCanvasProject,
	isMotionCanvasPlatform,
	isMotionCanvasPreset,
	MOTION_CANVAS_PLATFORMS,
	MOTION_CANVAS_PRESETS,
	type MotionCanvasPlatformId,
	type MotionCanvasPresetId,
} from "./motion-canvas-scaffold.ts";
import {
	estimateDepthMap,
	probeDepthEngine,
	type DepthEstimateMode,
	type DepthRunner,
} from "./depth-map.ts";
import {
	createDefaultEngineIo,
	ENGINE_IDS,
	isEngineId,
	probeVideoEngines,
	setupVideoEngine,
	type EngineIo,
	type ProbeEnginesOptions,
} from "./engines.ts";
import {
	buildFlf2vBridgePlan,
	buildThreeAxisAssembly,
	loadFlf2vBridgePlan,
	loadShotPlanForFlf2v,
	runFlf2vPlan,
	verifyFlf2vContinuity,
	type Flf2vRunner,
	type FrameRgbLoader,
	type ThreeAxisSegment,
} from "./flf2v.ts";
import {
	animatePortrait,
	isPortraitBackend,
	isPortraitProfile,
	listPortraitBackends,
	PORTRAIT_BACKENDS,
	PORTRAIT_PROFILES,
	type PortraitBackendId,
	type PortraitProfileId,
	type PortraitRunner,
} from "./portrait.ts";
import {
	buildContactSheet,
	checkVideoBeatAlignment,
	type BeatCheckRunner,
	type ContactSheetRunner,
} from "./vision-critique.ts";

export type ThreeAxisCliDeps = {
	dataDir: string;
	repoRoot: string;
	envProbeOpts?: ProbeEnginesOptions;
	engineIo?: EngineIo;
	portraitRunner?: PortraitRunner;
	flf2vRunner?: Flf2vRunner;
	flf2vFrameLoader?: FrameRgbLoader;
	contactSheetRunner?: ContactSheetRunner;
	beatCheckRunner?: BeatCheckRunner;
	depthRunner?: DepthRunner;
};

function splitCsv(raw: string | undefined): string[] {
	if (!raw) return [];
	return raw
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
}

export async function handleEngines(
	pos: string[],
	flags: FlagMap,
	deps: ThreeAxisCliDeps,
	asJson: boolean,
): Promise<VideoCliOutcome> {
	const sub = pos[1];
	if (sub === "status") {
		const probe = probeVideoEngines(deps.dataDir, deps.repoRoot, deps.envProbeOpts);
		const lines = [
			probe.summaryLine,
			`  depth: ${probe.depth.ready ? `준비됨 (${probe.depth.dir})` : probe.depth.reason ?? "미설치"}`,
			`  portrait-mlx: ${probe.portraitMlx.ready ? `준비됨 (${probe.portraitMlx.dir}, joyvasa=${Boolean(probe.portraitMlx.joyvasaInstalled)})` : probe.portraitMlx.reason ?? "미설치"}`,
			`  rhythm-audio: ${probe.rhythmAudio.ready ? `준비됨 (${probe.rhythmAudio.dir})` : probe.rhythmAudio.reason ?? "미설치"}`,
		];
		return { code: 0, asJson, json: { ok: true, ...probe }, lines };
	}
	if (sub === "setup") {
		const rawEngine = pos[2] ?? getStr(flags, "engine");
		if (!rawEngine || !isEngineId(rawEngine)) {
			return fail(`engines setup requires <${ENGINE_IDS.join("|")}>`, asJson);
		}
		const io = deps.engineIo ?? createDefaultEngineIo(deps.dataDir, deps.repoRoot);
		const res = await setupVideoEngine(rawEngine, io, {
			withJoyvasa: getBool(flags, "with-joyvasa"),
			dryRun: getBool(flags, "dry-run"),
			rebuild: getBool(flags, "rebuild"),
		});
		const { summaryLines, ...jsonRes } = res;
		return {
			code: res.ok ? 0 : 1,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	return fail(`engines 하위 명령은 status | setup <${ENGINE_IDS.join("|")}> 중 하나여야 해요`, asJson);
}

export async function handlePortrait(
	pos: string[],
	flags: FlagMap,
	deps: ThreeAxisCliDeps,
	asJson: boolean,
): Promise<VideoCliOutcome> {
	const sub = pos[1];
	if (sub === "backends") {
		const backends = listPortraitBackends(deps.dataDir, deps.repoRoot, {
			envProbeOpts: deps.envProbeOpts,
		});
		const lines = [
			`포트레이트 애니메이션 백엔드 (${backends.length}종):`,
			...backends.map(
				b =>
					`  ${b.id} (${b.nameKo}) — ready=${b.availability.ready}, enabled=${b.availability.enabled}${b.availability.reason ? ` · ${b.availability.reason}` : ""}`,
			),
		];
		return { code: 0, asJson, json: { ok: true, backends }, lines };
	}
	if (sub === "animate") {
		const source = getStr(flags, "source");
		if (!source) return fail("portrait animate requires --source <img.png>", asJson);
		const out = getStr(flags, "out");
		if (!out) return fail("portrait animate requires --out <out.mp4>", asJson);
		const audio = getStr(flags, "audio");
		const driving = getStr(flags, "driving");
		if (!audio && !driving) {
			return fail("portrait animate requires --audio <wav|mp3> 또는 --driving <mp4>", asJson);
		}
		const rawBackend = getStr(flags, "backend");
		if (rawBackend && !isPortraitBackend(rawBackend)) {
			return fail(`지원하지 않는 --backend 값이에요: "${rawBackend}" (${PORTRAIT_BACKENDS.join(" | ")})`, asJson);
		}
		const rawProfile = getStr(flags, "profile");
		if (rawProfile && !isPortraitProfile(rawProfile)) {
			return fail(`지원하지 않는 --profile 값이에요: "${rawProfile}" (${PORTRAIT_PROFILES.join(" | ")})`, asJson);
		}
		const res = await animatePortrait(
			{
				source,
				audio,
				driving,
				out,
				backend: rawBackend as PortraitBackendId | undefined,
				profile: rawProfile as PortraitProfileId | undefined,
				animal: getBool(flags, "animal"),
				retargetEyes: getBool(flags, "retarget-eyes"),
				retargetLip: getBool(flags, "retarget-lip"),
				timeoutMs: parseOptionalNumber(flags, "timeout"),
			},
			{
				dataDir: deps.dataDir,
				repoRoot: deps.repoRoot,
				dryRun: getBool(flags, "dry-run"),
				envProbeOpts: deps.envProbeOpts,
				runner: deps.portraitRunner,
			},
		);
		const { summaryLines, ...jsonRes } = res;
		return {
			code: res.ok ? 0 : 1,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	return fail("portrait 하위 명령은 animate | backends 중 하나여야 해요", asJson);
}

export async function handleFlf2v(
	pos: string[],
	flags: FlagMap,
	deps: ThreeAxisCliDeps,
	asJson: boolean,
): Promise<VideoCliOutcome> {
	const sub = pos[1];
	if (sub === "plan") {
		const keyframes = splitCsv(getStr(flags, "keyframes"));
		const shotPlanPath = getStr(flags, "plan");
		if (keyframes.length === 0 && !shotPlanPath) {
			return fail("flf2v plan requires --keyframes <a.png,b.png,...> 또는 --plan <plan.json>", asJson);
		}
		const rawAspect = getStr(flags, "aspect");
		if (rawAspect && rawAspect !== "16:9" && rawAspect !== "9:16") {
			return fail(`지원하지 않는 --aspect 값이에요: "${rawAspect}" (16:9 | 9:16)`, asJson);
		}
		const rawPrompts = getStr(flags, "prompts");
		const prompts = rawPrompts ? rawPrompts.split("|").map(s => s.trim()) : undefined;
		const manifest = buildFlf2vBridgePlan(
			{
				...(keyframes.length > 0 ? { keyframes } : {}),
				...(shotPlanPath ? { plan: loadShotPlanForFlf2v(shotPlanPath) } : {}),
				...(prompts ? { prompts } : {}),
				aspect: rawAspect as "16:9" | "9:16" | undefined,
				videoStyle: getStr(flags, "video-style"),
				projectId: getStr(flags, "project"),
				model: getStr(flags, "model"),
				resolution: getStr(flags, "resolution"),
				outDir: getStr(flags, "out-dir"),
				outPath: getStr(flags, "out"),
				timeoutMs: parseOptionalNumber(flags, "timeout"),
			},
			{ repoRoot: deps.repoRoot },
		);
		const lines = [
			`FLF2V 브리지 플랜 생성: ${manifest.bridges.length}컷 (체인잠금=${manifest.chainLocked}, aspect=${manifest.aspect})`,
			...manifest.bridges.map(b => `  #${b.index} ${b.id}: ${b.startFrame} -> ${b.endFrame}`),
			...manifest.cameraWarnings.map(w => `  [카메라 경고] ${w}`),
			...(manifest.outPath ? [`[file] ${manifest.outPath}`] : []),
		];
		return { code: 0, asJson, json: { ok: true, plan: manifest }, lines };
	}
	if (sub === "render") {
		const planPath = pos[2] ?? getStr(flags, "plan");
		if (!planPath) return fail("flf2v render requires <flf2v-plan.json>", asJson);
		const loaded = loadFlf2vBridgePlan(planPath);
		const res = await runFlf2vPlan(loaded, {
			dataDir: deps.dataDir,
			dryRun: getBool(flags, "dry-run"),
			force: getBool(flags, "force"),
			timeoutMs: parseOptionalNumber(flags, "timeout"),
			manifestPath: loaded.outPath,
			runner: deps.flf2vRunner,
		});
		const { summaryLines, ...jsonRes } = res;
		return {
			code: res.ok ? 0 : 1,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	if (sub === "verify") {
		const planPath = pos[2] ?? getStr(flags, "plan");
		if (!planPath) return fail("flf2v verify requires <flf2v-plan.json>", asJson);
		const loaded = loadFlf2vBridgePlan(planPath);
		const report = await verifyFlf2vContinuity(loaded, {
			maxMad: parseOptionalNumber(flags, "max-mad"),
			sampleSize: parseOptionalNumber(flags, "sample-size"),
			frameLoader: deps.flf2vFrameLoader,
		});
		const { summaryLines, ...jsonRes } = report;
		return {
			code: report.ok ? 0 : 1,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	if (sub === "assemble") {
		const segPath = pos[2] ?? getStr(flags, "segments");
		if (!segPath) return fail("flf2v assemble requires <segments.json>", asJson);
		const outVideo = getStr(flags, "out-video") ?? getStr(flags, "out");
		if (!outVideo) return fail("flf2v assemble requires --out <out.mp4>", asJson);
		const absSeg = resolve(segPath);
		if (!existsSync(absSeg)) return fail(`세그먼트 JSON 파일을 찾을 수 없어요: ${absSeg}`, asJson);
		const parsed = JSON.parse(readFileSync(absSeg, "utf8")) as unknown;
		const list = Array.isArray(parsed)
			? parsed
			: parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).segments)
				? (parsed as Record<string, unknown>).segments
				: null;
		if (!Array.isArray(list)) {
			return fail("segments JSON은 배열 또는 { segments: [...] } 객체여야 해요", asJson);
		}
		const manifest = buildThreeAxisAssembly(list as ThreeAxisSegment[], {
			outVideoPath: outVideo,
			repoRoot: deps.repoRoot,
			outPath: getStr(flags, "manifest"),
		});
		const { summaryLines, ...jsonRes } = manifest;
		return { code: 0, asJson, json: { ok: true, ...jsonRes }, lines: summaryLines };
	}
	return fail("flf2v 하위 명령은 plan | render | verify | assemble 중 하나여야 해요", asJson);
}

export async function handleCritique(
	pos: string[],
	flags: FlagMap,
	deps: ThreeAxisCliDeps,
	asJson: boolean,
): Promise<VideoCliOutcome> {
	const sub = pos[1];
	if (sub === "contact-sheet") {
		const inputs = splitCsv(getStr(flags, "inputs"));
		const outPath = getStr(flags, "out");
		if (inputs.length < 2) {
			return fail("critique contact-sheet requires --inputs <a.png,b.png,...> (2~9장)", asJson);
		}
		if (!outPath) {
			return fail("critique contact-sheet requires --out <sheet.png>", asJson);
		}
		const res = await buildContactSheet(
			{
				inputs,
				outPath,
				cols: parseOptionalNumber(flags, "cols"),
				cellWidth: parseOptionalNumber(flags, "width"),
				cellHeight: parseOptionalNumber(flags, "height"),
				padding: parseOptionalNumber(flags, "padding"),
				margin: parseOptionalNumber(flags, "margin"),
				bgColor: getStr(flags, "bg"),
			},
			{
				runner: deps.contactSheetRunner,
			},
		);
		const { summaryLines, ...jsonRes } = res;
		return {
			code: res.ok ? 0 : 1,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	if (sub === "beat-check") {
		const syncPath = getStr(flags, "sync");
		const videoPath = getStr(flags, "video");
		if (!syncPath) return fail("critique beat-check requires --sync <sync.json>", asJson);
		if (!videoPath) return fail("critique beat-check requires --video <clip.mp4>", asJson);
		const report = await checkVideoBeatAlignment(videoPath, syncPath, {
			toleranceMs: parseOptionalNumber(flags, "tolerance-ms"),
			threshold: parseOptionalNumber(flags, "threshold"),
			minHitRatio: parseOptionalNumber(flags, "min-hit-ratio"),
			runner: deps.beatCheckRunner,
		});
		const { summaryLines, ...jsonRes } = report;
		return {
			code: report.ok ? 0 : 1,
			asJson,
			json: jsonRes as unknown as Record<string, unknown>,
			lines: summaryLines,
		};
	}
	return fail("critique 하위 명령은 contact-sheet | beat-check 중 하나여야 해요", asJson);
}

const DEPTH_MODES = new Set<DepthEstimateMode>(["auto", "depth-anything", "layered"]);

export async function handleDepth(
	pos: string[],
	flags: FlagMap,
	deps: ThreeAxisCliDeps,
	asJson: boolean,
): Promise<VideoCliOutcome> {
	const sub = pos[1];
	if (sub === "probe") {
		const status = await probeDepthEngine({
			dataDir: deps.dataDir,
			pythonPath: getStr(flags, "python"),
			timeoutMs: parseOptionalNumber(flags, "timeout"),
		});
		const lines = [
			`깊이맵 엔진 상태: available=${status.available}, backends=[${status.backends.join(", ")}], mps=${status.mps} (python=${status.pythonPath})`,
			...(status.reason ? [`  사유: ${status.reason}`] : []),
			...(!status.available ? [`  설치 안내: ${status.setupHint}`] : []),
		];
		return { code: 0, asJson, json: { ok: true, ...status }, lines };
	}
	if (sub === "estimate") {
		const inputPath = getStr(flags, "in") ?? pos[2];
		const outputPath = getStr(flags, "out") ?? pos[3];
		if (!inputPath) return fail("depth estimate requires --in <image.png>", asJson);
		if (!outputPath) return fail("depth estimate requires --out <depth.png>", asJson);
		const rawMode = getStr(flags, "mode");
		if (rawMode && !DEPTH_MODES.has(rawMode as DepthEstimateMode)) {
			return fail(`지원하지 않는 --mode 값이에요: "${rawMode}" (auto | depth-anything | layered)`, asJson);
		}
		const rawDevice = getStr(flags, "device");
		if (rawDevice && rawDevice !== "auto" && rawDevice !== "mps" && rawDevice !== "cpu") {
			return fail(`지원하지 않는 --device 값이에요: "${rawDevice}" (auto | mps | cpu)`, asJson);
		}
		const res = await estimateDepthMap({
			inputPath,
			outputPath,
			mode: (rawMode as DepthEstimateMode | undefined) ?? "auto",
			modelId: getStr(flags, "model"),
			device: rawDevice as "auto" | "mps" | "cpu" | undefined,
			dataDir: deps.dataDir,
			pythonPath: getStr(flags, "python"),
			force: getBool(flags, "force"),
			strict: getBool(flags, "strict"),
			timeoutMs: parseOptionalNumber(flags, "timeout"),
			runner: deps.depthRunner,
		});
		const lines = [
			`깊이맵 생성 완료: ${res.usedMode} (${res.width}x${res.height}, range=${res.minDepth}..${res.maxDepth}, cached=${res.cached})`,
			...res.warnings.map(w => `  [경고] ${w}`),
			`[file] ${res.outputPath}`,
		];
		return {
			code: 0,
			asJson,
			json: res as unknown as Record<string, unknown>,
			lines,
		};
	}
	return fail("depth 하위 명령은 probe | estimate 중 하나여야 해요", asJson);
}

export function handleMotionCanvas(pos: string[], flags: FlagMap, asJson: boolean): VideoCliOutcome {
	const sub = pos[1];
	if (sub !== "init") {
		return fail("mc 하위 명령은 init만 지원해요 (mc init <outDir> [--preset comic-music|editorial-promo] [--platform youtube|reels|shorts])", asJson);
	}
	const outDir = pos[2] ?? getStr(flags, "out");
	if (!outDir) {
		return fail("mc init requires <outDir>", asJson);
	}
	const rawPreset = getStr(flags, "preset");
	if (rawPreset && !isMotionCanvasPreset(rawPreset)) {
		return fail(`지원하지 않는 --preset 값이에요: "${rawPreset}" (${MOTION_CANVAS_PRESETS.join(" | ")})`, asJson);
	}
	const rawPlatform = getStr(flags, "platform");
	if (rawPlatform && !isMotionCanvasPlatform(rawPlatform)) {
		return fail(`지원하지 않는 --platform 값이에요: "${rawPlatform}" (${MOTION_CANVAS_PLATFORMS.join(" | ")})`, asJson);
	}
	const res = initMotionCanvasProject(outDir, {
		preset: rawPreset as MotionCanvasPresetId | undefined,
		platform: rawPlatform as MotionCanvasPlatformId | undefined,
		title: getStr(flags, "title"),
		subtitle: getStr(flags, "subtitle"),
		artist: getStr(flags, "artist"),
		audioPath: getStr(flags, "audio"),
		syncPath: getStr(flags, "sync"),
		fps: parseOptionalNumber(flags, "fps"),
		durationSec: parseDurationFlag(flags),
		force: getBool(flags, "force") || getBool(flags, "overwrite"),
	});
	const { summaryLines, ...jsonRes } = res;
	return {
		code: 0,
		asJson,
		json: jsonRes as unknown as Record<string, unknown>,
		lines: summaryLines,
	};
}
