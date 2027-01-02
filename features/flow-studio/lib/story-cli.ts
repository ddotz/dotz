import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
	CameraAngle,
	CameraLens,
	CinemaCameraMove,
	ClipSpeedEffect,
	ColorGradePreset,
	CommercialFormat,
	CommercialTransition,
	InFrameTextPolicy,
	OverlayPosition,
	OverlayStyle,
	PacingStyle,
	SceneContinuityAnchor,
	SceneMicroBeats,
	ShotSize,
} from "./cinema-spec.ts";
import { boolFlag, failBlockedOrError, finalizeGeneratedAssets, strFlag, type ReplResult } from "./cli-support.ts";
import { analyzeClipFrames, directCueFromFrames, summarizeWindowMetrics, type FrameDirectedCue, type SampledFrameMetrics } from "./frame-analyzer.ts";
import { renderKineticCueVideo } from "./kinetic-renderer.ts";
import type { AudioMode, ImageStyle } from "./meta-prompt.ts";
import { runChunkedGenerate } from "./repl-video.ts";
import { flowRoot } from "./store.ts";
import { buildAutoSfxEvents, collectStoryVoiceTracks, runStoryQc, runStoryVoiceover } from "./story-post-cli.ts";
import {
	approveStoryKeyframes,
	compileSceneKeyframePrompt,
	compileSceneVideoPrompt,
	deleteStory,
	formatStoryCard,
	getStory,
	listStories,
	planStory,
	runStoryAudit,
	saveStory,
	storyWorkspaceDir,
	updateStoryScene,
	type FlowStory,
	type SceneInputSpec,
	type SceneRenderMode,
	type StoryBeat,
} from "./storyboard.ts";
import { getCharacter } from "./studio-bible.ts";
import { configuredFlowModel, failStudioCli, splitCsvFlag } from "./studio-cli.ts";
import {
	buildStorySubtitleTrack,
	COMMERCIAL_KO_FONTS,
	exportSrtFile,
	installCommercialFonts,
	listInstalledFlowFonts,
	renderSubtitleCuePng,
	type SceneSubtitleCue,
	type SubtitleStylePreset,
} from "./subtitle-engine.ts";
import {
	assembleStoryClips,
	computeClipTimings,
	extractLastFrame,
	probeVideoStream,
	type AssembleClipInput,
	type TimedKineticOverlay,
	type TimedOverlayImage,
} from "./video-assemble.ts";
import {
	analyzeCrossCutContinuity,
	getVideoStyleBlueprint,
	isVideoStylePreset,
	listVideoStyleBlueprints,
	type VideoStylePreset,
} from "./video-styles.ts";
import { runSceneVisualQc } from "./visual-qc.ts";

function parseNumberList(raw: string | undefined): number[] {
	if (!raw) return [];
	return raw
		.split(",")
		.map(s => Number(s.trim()))
		.filter(n => Number.isFinite(n) && n > 0)
		.map(n => Math.round(n));
}

function loadScenesFromFlags(flags: Record<string, string | boolean>): SceneInputSpec[] | undefined {
	const rawInline = strFlag(flags, "scenes-json");
	const rawFile = strFlag(flags, "scenes-file");
	const raw = rawFile ? readFileSync(resolve(rawFile), "utf8") : rawInline;
	if (!raw) return undefined;
	const parsed = JSON.parse(raw) as unknown;
	if (!Array.isArray(parsed)) throw new Error("scenes JSON must be an array");
	return parsed as SceneInputSpec[];
}

function parseOptionalJson<T>(raw: string | undefined, label: string): T | undefined {
	if (!raw) return undefined;
	try {
		return JSON.parse(raw) as T;
	} catch (err) {
		throw new Error(`${label} must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function runStoryKeyframes(story: FlowStory, flags: Record<string, string | boolean>, dataDir: string, asJson: boolean): void {
	const wantedNums = new Set(parseNumberList(strFlag(flags, "scene") ?? strFlag(flags, "scenes")));
	const force = boolFlag(flags, "force");
	const targets = story.scenes.filter(s => (wantedNums.size === 0 || wantedNums.has(s.sceneNumber)) && (force || !s.keyframe));
	const model = strFlag(flags, "model") ?? configuredFlowModel(dataDir, "image");
	const totalTimeoutMs = Number(strFlag(flags, "timeout") ?? 180_000) || 180_000;
	let current = story;
	const generated: Array<{ sceneNumber: number; deliveredPath: string; assetId: string }> = [];

	for (const scene of targets) {
		const compiled = compileSceneKeyframePrompt(dataDir, current, scene);
		const stagingPath = join(flowRoot(dataDir), "inbox", `story-${current.id}-s${scene.sceneNumber}-kf-${Date.now()}.png`);
		const run = runChunkedGenerate({
			dataDir,
			kind: "image",
			initialPrompt: compiled.prompt,
			koSummary: compiled.koSummary,
			projectUrl: current.flowProjectUrl,
			projectTitle: current.title,
			aspect: compiled.aspect,
			resolution: "2K",
			model,
			count: 1,
			ingredients: compiled.ingredientPaths,
			exportResolution: strFlag(flags, "export-resolution") ?? "2K",
			allowPaidExport: boolFlag(flags, "allow-paid-export"),
			outputPath: stagingPath,
			totalTimeoutMs,
		});
		if (!run.result.ok || !run.result.projectId || !run.result.assetId || !run.result.editUrl) {
			failBlockedOrError(run.result as ReplResult, run.result.reason === "policy_blocked" ? 4 : run.exitCode || 1, asJson);
		}
		const outcomes = finalizeGeneratedAssets({
			dataDir,
			result: run.result,
			kind: "image",
			stagingPath,
			title: current.title,
			prompt: run.finalPrompt,
			koSummary: compiled.koSummary,
			aspect: compiled.aspect,
			resolution: "2K",
		});
		const primary = outcomes[0]!;
		current = updateStoryScene(dataDir, current.id, scene.sceneNumber, {
			keyframe: {
				projectId: run.result.projectId,
				assetId: primary.asset.assetId,
				editUrl: primary.asset.editUrl,
				localPath: primary.asset.localPath,
				deliveredPath: primary.deliveredPath,
				approved: false,
				updatedAt: new Date().toISOString(),
			},
		});
		if (!current.flowProjectId) {
			current = saveStory(dataDir, {
				...current,
				flowProjectId: run.result.projectId,
				flowProjectUrl: run.result.projectUrl ?? `https://flow.google.com/project/${run.result.projectId}`,
			});
		}
		console.log(`[file] ${primary.deliveredPath}`);
		generated.push({ sceneNumber: scene.sceneNumber, deliveredPath: primary.deliveredPath, assetId: primary.asset.assetId });
	}
	console.log(JSON.stringify({ ok: true, storyId: current.id, generated, story: current }, null, 2));
}

function runStoryRender(story: FlowStory, flags: Record<string, string | boolean>, dataDir: string, asJson: boolean): void {
	const force = boolFlag(flags, "force");
	const audit = runStoryAudit(story, dataDir);
	if (!audit.ready && !force) {
		const errSummary = audit.issues
			.filter(i => i.severity === "error")
			.map(i => `${i.sceneNumber ? `[씬 ${i.sceneNumber}] ` : ""}${i.message} (${i.fix})`)
			.join("; ");
		failStudioCli(`사전 QA 차단 오류가 있어 렌더를 중단했어요: ${errSummary} (--force로 무시 가능)`, asJson);
	}
	const wantedNums = new Set(parseNumberList(strFlag(flags, "scene") ?? strFlag(flags, "scenes")));
	const modeOverride = strFlag(flags, "mode") as SceneRenderMode | undefined;
	const targets = story.scenes.filter(s => (wantedNums.size === 0 || wantedNums.has(s.sceneNumber)) && (force || s.clip?.status !== "done"));
	const model = strFlag(flags, "model") ?? story.videoModel ?? configuredFlowModel(dataDir, "video");
	const totalTimeoutMs = Number(strFlag(flags, "timeout") ?? 360_000) || 360_000;
	let current = story;
	const rendered: Array<{ sceneNumber: number; deliveredPath: string; assetId: string; mode: SceneRenderMode; qualityPassed: boolean }> = [];

	for (const scene of targets) {
		const effectiveMode: SceneRenderMode = modeOverride ?? scene.renderMode ?? current.defaultRenderMode;
		let startFrame: string | undefined;
		let endFrame: string | undefined = scene.endFramePath && existsSync(scene.endFramePath) ? scene.endFramePath : undefined;
		let ingredients: string[] | undefined;

		if (effectiveMode === "chain_last_frame" || (scene.transition === "match_frame" && scene.sceneNumber > 1 && !scene.keyframe)) {
			const prev = current.scenes.find(s => s.sceneNumber === scene.sceneNumber - 1);
			const prevClip = prev?.clip?.deliveredPath ?? prev?.clip?.localPath;
			if (!prevClip || !existsSync(prevClip)) {
				failStudioCli(`Scene #${scene.sceneNumber} requires previous scene #${scene.sceneNumber - 1} clip to chain last frame`, asJson);
			}
			const frameOut = join(storyWorkspaceDir(dataDir, current.id), `chain-from-s${scene.sceneNumber - 1}.png`);
			const extracted = extractLastFrame(prevClip, frameOut);
			if (!extracted.ok) failStudioCli(extracted.error, asJson);
			startFrame = extracted.outputPath;
		} else if (effectiveMode === "keyframe_i2v" || effectiveMode === "bridge_keyframes") {
			const kfPath = scene.keyframe?.deliveredPath ?? scene.keyframe?.localPath;
			if (!kfPath || !existsSync(kfPath)) {
				failStudioCli(
					`Scene #${scene.sceneNumber} has no keyframe image yet. Run \`story keyframes ${current.id}\` first or pass --mode ingredients_t2v`,
					asJson,
				);
			}
			if (!scene.keyframe?.approved && !force) {
				failStudioCli(
					`Scene #${scene.sceneNumber} keyframe is not approved yet. Run \`story approve ${current.id}\` (or pass --force)`,
					asJson,
				);
			}
			startFrame = kfPath;
			if (effectiveMode === "bridge_keyframes" || boolFlag(flags, "bridge-next")) {
				const nextScene = current.scenes.find(s => s.sceneNumber === scene.sceneNumber + 1);
				const nextKf = nextScene?.keyframe?.deliveredPath ?? nextScene?.keyframe?.localPath;
				if (nextKf && existsSync(nextKf)) {
					endFrame = nextKf;
				}
			}
		}

		const compiled = compileSceneVideoPrompt(dataDir, current, scene, effectiveMode);
		if (!startFrame) {
			ingredients = compiled.ingredientPaths;
			endFrame = undefined;
		}
		const stagingPath = join(flowRoot(dataDir), "inbox", `story-${current.id}-s${scene.sceneNumber}-clip-${Date.now()}.mp4`);
		const run = runChunkedGenerate({
			dataDir,
			kind: "video",
			initialPrompt: compiled.prompt,
			koSummary: compiled.koSummary,
			projectUrl: current.flowProjectUrl,
			projectTitle: current.title,
			aspect: compiled.aspect,
			resolution: strFlag(flags, "resolution") ?? "720p",
			model,
			count: 1,
			videoMode: startFrame ? "frames" : "ingredients",
			startFrame,
			endFrame,
			ingredients,
			exportResolution: strFlag(flags, "export-resolution"),
			allowPaidExport: boolFlag(flags, "allow-paid-export"),
			outputPath: stagingPath,
			totalTimeoutMs,
		});
		if (!run.result.ok || !run.result.projectId || !run.result.assetId || !run.result.editUrl) {
			current = updateStoryScene(dataDir, current.id, scene.sceneNumber, {
				clip: {
					status: "failed",
					...(run.job?.jobId ? { jobId: run.job.jobId } : {}),
					error: run.result.message ?? run.result.reason ?? "render failed",
					updatedAt: new Date().toISOString(),
				},
			});
			failBlockedOrError(run.result as ReplResult, run.result.reason === "policy_blocked" ? 4 : run.exitCode || 1, asJson);
		}
		const outcomes = finalizeGeneratedAssets({
			dataDir,
			result: run.result,
			kind: "video",
			stagingPath,
			title: current.title,
			prompt: run.finalPrompt,
			koSummary: compiled.koSummary,
			aspect: compiled.aspect,
			resolution: strFlag(flags, "resolution") ?? "720p",
		});
		const primary = outcomes[0]!;
		const charId = scene.characterIds[0] ?? current.characterIds[0];
		const char = charId ? getCharacter(dataDir, charId) : null;
		const quality = runSceneVisualQc({
			clipPath: primary.deliveredPath,
			qcDir: join(storyWorkspaceDir(dataDir, current.id), "qc"),
			sceneNumber: scene.sceneNumber,
			keyframePath: scene.keyframe?.deliveredPath ?? scene.keyframe?.localPath,
			characterRefPath: char?.refs.heroPortrait ?? char?.refs.turnaround,
		});
		current = updateStoryScene(dataDir, current.id, scene.sceneNumber, {
			clip: {
				projectId: run.result.projectId,
				assetId: primary.asset.assetId,
				editUrl: primary.asset.editUrl,
				localPath: primary.asset.localPath,
				deliveredPath: primary.deliveredPath,
				...(run.job?.jobId ? { jobId: run.job.jobId } : {}),
				status: "done",
				quality,
				updatedAt: new Date().toISOString(),
			},
		});
		if (!current.flowProjectId) {
			current = saveStory(dataDir, {
				...current,
				flowProjectId: run.result.projectId,
				flowProjectUrl: run.result.projectUrl ?? `https://flow.google.com/project/${run.result.projectId}`,
			});
		}
		console.log(`[file] ${primary.deliveredPath}`);
		rendered.push({
			sceneNumber: scene.sceneNumber,
			deliveredPath: primary.deliveredPath,
			assetId: primary.asset.assetId,
			mode: effectiveMode,
			qualityPassed: quality.passed,
		});
	}
	console.log(JSON.stringify({ ok: true, storyId: current.id, rendered, story: current }, null, 2));
}

async function runStoryAssemble(story: FlowStory, flags: Record<string, string | boolean>, dataDir: string, asJson: boolean): Promise<void> {
	let activeStory = story;
	if (boolFlag(flags, "with-voiceover")) {
		activeStory = await runStoryVoiceover(activeStory, { ...flags, quiet: true }, dataDir, asJson);
	}
	const readyScenes = activeStory.scenes
		.map(s => ({
			scene: s,
			path: s.clip?.deliveredPath ?? s.clip?.localPath ?? "",
		}))
		.filter(item => item.path && existsSync(item.path));
	if (readyScenes.length === 0) failStudioCli("No rendered clips available to assemble", asJson);

	const trimHeadSec = strFlag(flags, "trim-head") !== undefined ? Number(strFlag(flags, "trim-head")) : activeStory.trimHeadSec ?? 0.15;
	const trimTailSec = strFlag(flags, "trim-tail") !== undefined ? Number(strFlag(flags, "trim-tail")) : activeStory.trimTailSec ?? 0.1;
	const fadeSec = strFlag(flags, "fade") !== undefined ? Number(strFlag(flags, "fade")) : 0.35;
	const continuity = analyzeCrossCutContinuity(readyScenes.map(r => r.path));
	const applyColorMatch = !boolFlag(flags, "no-color-match");
	const styleBp = activeStory.stylePreset ? getVideoStyleBlueprint(activeStory.stylePreset) : null;
	const clipInputs: AssembleClipInput[] = readyScenes.map(({ scene, path }, idx) => {
		const adj = applyColorMatch ? continuity.adjustments[idx] : undefined;
		return {
			path,
			transition: scene.transition,
			trimHeadSec,
			trimTailSec,
			speedEffect: scene.speedEffect,
			...(adj ? { brightnessOffset: adj.brightnessOffset, saturationMultiplier: adj.saturationMultiplier } : {}),
		};
	});
	const infos = clipInputs.map(c => probeVideoStream(c.path));
	const { timings } = computeClipTimings(clipInputs, infos, fadeSec);
	const voiceTracks = collectStoryVoiceTracks(readyScenes, timings);
	const voiceByScene = new Map(voiceTracks.map(v => [v.sceneNumber, v]));

	const targetW = activeStory.aspect === "9:16" ? 720 : 1280;
	const targetH = activeStory.aspect === "9:16" ? 1280 : 720;
	const subStyle = (strFlag(flags, "subtitle-style") as SubtitleStylePreset | undefined) ?? activeStory.subtitleStyle ?? (activeStory.aspect === "9:16" ? "shorts_kinetic" : "editorial_bar");
	const skipSubtitles = boolFlag(flags, "no-subtitles");
	const useStaticSubtitles = boolFlag(flags, "static-subtitles");
	const allowAutoPlace = !boolFlag(flags, "lock-subtitle-pos");
	const overlays: TimedOverlayImage[] = [];
	const kineticOverlays: TimedKineticOverlay[] = [];
	const directedCues: FrameDirectedCue[] = [];
	const subtitleDirections: Array<{ id: string; sceneNumber: number; band: string; motion: string; accent: string; reason: string }> = [];
	let srtPath: string | undefined;

	if (!skipSubtitles) {
		const track = buildStorySubtitleTrack({
			defaultStyle: subStyle,
			scenes: readyScenes.map(({ scene }, idx) => ({
				sceneNumber: scene.sceneNumber,
				startSec: timings[idx]!.startSec,
				durationSec: timings[idx]!.durationSec,
				dialogue: scene.dialogue,
				overlay: scene.overlay,
				subtitles: scene.subtitles,
			})),
		});
		if (track.length > 0) {
			const ovDir = join(storyWorkspaceDir(dataDir, activeStory.id), "overlays");
			mkdirSync(ovDir, { recursive: true });
			const fontFiles = listInstalledFlowFonts(dataDir);
			const sceneFramesByNum = new Map<number, { startSec: number; frames: SampledFrameMetrics[] }>();
			for (let idx = 0; idx < readyScenes.length; idx++) {
				const item = readyScenes[idx]!;
				sceneFramesByNum.set(item.scene.sceneNumber, {
					startSec: timings[idx]!.startSec,
					frames: analyzeClipFrames(item.path, { sampleFps: 2 }),
				});
			}

			const bandZone = (b: FrameDirectedCue["resolvedBand"]): "top" | "center" | "bottom" =>
				b === "top" || b === "upper_mid" ? "top" : b === "center" ? "center" : "bottom";

			for (const cue of track) {
				const isTitleCard = cue.id.endsWith("-ov");
				const sceneInfo = sceneFramesByNum.get(cue.sceneNumber);
				const relStart = Math.max(0, cue.globalStartSec - (sceneInfo?.startSec ?? 0));
				const relEnd = Math.max(relStart + 0.2, cue.globalEndSec - (sceneInfo?.startSec ?? 0));
				const winSummary = sceneInfo ? summarizeWindowMetrics(sceneInfo.frames, relStart, relEnd) : null;
				const directed = directCueFromFrames(cue, winSummary, {
					allowAutoPlace: isTitleCard ? false : allowAutoPlace,
				});
				const sceneVo = voiceByScene.get(cue.sceneNumber);
				if (!isTitleCard && sceneVo && cue.role !== "caption" && sceneVo.wordTimings.length > 0) {
					const matchingWords = sceneVo.wordTimings.filter(
						wt => wt.endSec >= directed.globalStartSec - 0.15 && wt.startSec <= directed.globalEndSec + 0.2,
					);
					if (matchingWords.length > 0) {
						directed.wordTimings = matchingWords;
						directed.globalStartSec = matchingWords[0]!.startSec;
						directed.globalEndSec = Math.max(directed.globalStartSec + 0.45, matchingWords[matchingWords.length - 1]!.endSec);
					}
				}
				const overlappingZones = new Set(
					directedCues
						.filter(prev => prev.globalStartSec < directed.globalEndSec && directed.globalStartSec < prev.globalEndSec)
						.map(prev => bandZone(prev.resolvedBand)),
				);
				if (overlappingZones.has(bandZone(directed.resolvedBand))) {
					const candidates: Array<{ band: FrameDirectedCue["resolvedBand"]; zone: "top" | "center" | "bottom"; pos: "top" | "center" | "bottom" }> = [
						{ band: "bottom", zone: "bottom", pos: "bottom" },
						{ band: "top", zone: "top", pos: "top" },
						{ band: "center", zone: "center", pos: "center" },
					];
					const free = candidates.find(c => !overlappingZones.has(c.zone));
					if (free) {
						directed.resolvedBand = free.band;
						directed.position = free.pos;
						directed.directionReason = `${directed.directionReason} · 동시 자막 영역 충돌 회피(${free.band})`;
					}
				}
				directedCues.push(directed);
				subtitleDirections.push({
					id: directed.id,
					sceneNumber: directed.sceneNumber,
					band: directed.resolvedBand,
					motion: directed.motionPreset,
					accent: directed.accentColor,
					reason: directed.directionReason,
				});

				if (useStaticSubtitles) {
					const pngPath = await renderSubtitleCuePng({
						cue: directed,
						width: targetW,
						height: targetH,
						outputPath: join(ovDir, `${directed.id}.png`),
						fontFiles,
					});
					overlays.push({
						imagePath: pngPath,
						startSec: directed.globalStartSec,
						endSec: directed.globalEndSec,
						fadeInSec: directed.intensity === "punch" ? 0.08 : 0.14,
						fadeOutSec: 0.14,
					});
				} else {
					const rendered = await renderKineticCueVideo({
						cue: directed,
						videoWidth: targetW,
						videoHeight: targetH,
						outputPath: join(ovDir, `${directed.id}.mov`),
						fontFiles,
						fps: 20,
					});
					kineticOverlays.push({
						videoPath: rendered.videoPath,
						x: rendered.x,
						y: rendered.y,
						startSec: rendered.startSec,
						endSec: rendered.endSec,
					});
				}
			}
			srtPath = exportSrtFile(directedCues, join(storyWorkspaceDir(dataDir, activeStory.id), `${activeStory.id}-final.srt`));
		}
	}

	const sfxEvents = boolFlag(flags, "no-sfx") ? [] : buildAutoSfxEvents(dataDir, readyScenes, timings, directedCues);
	const outPath = strFlag(flags, "output") ?? join(storyWorkspaceDir(dataDir, activeStory.id), `${activeStory.id}-final.mp4`);
	const colorGrade = boolFlag(flags, "no-grade")
		? undefined
		: ((strFlag(flags, "color-grade") as ColorGradePreset | undefined) ?? activeStory.colorGrade ?? "cinematic_film");
	const res = assembleStoryClips({
		clips: clipInputs,
		outputPath: outPath,
		aspect: activeStory.aspect,
		fadeSec,
		targetFps: strFlag(flags, "fps") ? Number(strFlag(flags, "fps")) : styleBp?.targetFps ?? 30,
		colorGrade,
		cinemaBars: boolFlag(flags, "cinema-bars") || Boolean(activeStory.cinemaBars),
		overlays,
		kineticOverlays,
		voiceTracks,
		sfxEvents,
		bgmPath: strFlag(flags, "bgm"),
		bgmVolume: strFlag(flags, "bgm-volume") ? Number(strFlag(flags, "bgm-volume")) : 0.16,
		duckBgm: !boolFlag(flags, "no-duck-bgm"),
		normalizeAudio: !boolFlag(flags, "no-normalize-audio"),
	});
	if (!res.ok) failStudioCli(res.error, asJson);
	const updated = saveStory(dataDir, { ...activeStory, assembledPath: res.outputPath, ...(srtPath ? { srtPath } : {}) });
	console.log(`[file] ${res.outputPath}`);
	if (srtPath) console.log(`[file] ${srtPath}`);
	console.log(
		JSON.stringify(
			{
				...res,
				...(srtPath ? { srtPath } : {}),
				voiceTrackCount: voiceTracks.length,
				sfxCount: sfxEvents.length,
				continuity,
				...(subtitleDirections.length ? { subtitleDirections } : {}),
				story: updated,
			},
			null,
			2,
		),
	);
}

export async function handleStory(positionals: string[], flags: Record<string, string | boolean>, dataDir: string): Promise<void> {
	const sub = positionals[0] ?? "list";
	const asJson = boolFlag(flags, "json");
	try {
		if (sub === "list") {
			const stories = listStories(dataDir);
			if (asJson) return console.log(JSON.stringify({ ok: true, stories }, null, 2));
			if (stories.length === 0) return console.log("저장된 스토리보드가 없습니다.");
			for (const s of stories) {
				const doneCount = s.scenes.filter(sc => sc.clip?.status === "done").length;
				console.log(`${s.id} | ${s.title} | ${s.aspect} | ${s.colorGrade} | ${doneCount}/${s.scenes.length} clips`);
			}
			return;
		}
		if (sub === "plan") {
			const id = positionals[1] ?? strFlag(flags, "id") ?? `story-${Date.now().toString(36)}`;
			const story = planStory(dataDir, {
				id,
				title: strFlag(flags, "title") ?? "",
				premise: strFlag(flags, "premise") ?? strFlag(flags, "text") ?? "",
				worldId: strFlag(flags, "world"),
				characterIds: splitCsvFlag(flags, "character").length ? splitCsvFlag(flags, "character") : splitCsvFlag(flags, "characters"),
				aspect: strFlag(flags, "aspect") === "9:16" ? "9:16" : "16:9",
				targetDurationSec: strFlag(flags, "duration") ? Number(strFlag(flags, "duration")) : undefined,
				sceneCount: strFlag(flags, "scenes") ? Number(strFlag(flags, "scenes")) : undefined,
				stylePreset: strFlag(flags, "video-style") as VideoStylePreset | undefined,
				format: strFlag(flags, "format") as CommercialFormat | undefined,
				colorGrade: strFlag(flags, "color-grade") as ColorGradePreset | undefined,
				pacing: strFlag(flags, "pacing") as PacingStyle | undefined,
				inFrameTextPolicy: strFlag(flags, "in-frame-text") as InFrameTextPolicy | undefined,
				subtitleStyle: strFlag(flags, "subtitle-style") as SubtitleStylePreset | undefined,
				hookStrategy: strFlag(flags, "hook"),
				cinemaBars: boolFlag(flags, "cinema-bars"),
				defaultRenderMode: strFlag(flags, "mode") === "ingredients_t2v" ? "ingredients_t2v" : "keyframe_i2v",
				videoModel: strFlag(flags, "model"),
				imageStyle: strFlag(flags, "style") as ImageStyle | undefined,
				audio: strFlag(flags, "audio") as AudioMode | undefined,
				acts: { act1: strFlag(flags, "act1"), act2: strFlag(flags, "act2"), act3: strFlag(flags, "act3") },
				scenes: loadScenesFromFlags(flags),
				overwrite: boolFlag(flags, "overwrite"),
			});
			const audit = runStoryAudit(story, dataDir);
			if (asJson) console.log(JSON.stringify({ ok: true, story, audit, card: formatStoryCard(story, dataDir) }, null, 2));
			else console.log(formatStoryCard(story, dataDir));
			return;
		}
		const id = positionals[1] ?? strFlag(flags, "id");
		if (!id) failStudioCli(`story ${sub} requires <id>`, asJson);
		const story = getStory(dataDir, id);
		if (!story) failStudioCli(`Story not found: ${id}`, asJson);

		if (sub === "get") {
			const audit = runStoryAudit(story, dataDir);
			if (asJson) console.log(JSON.stringify({ ok: true, story, audit, card: formatStoryCard(story, dataDir) }, null, 2));
			else console.log(formatStoryCard(story, dataDir));
			return;
		}
		if (sub === "audit") {
			const audit = runStoryAudit(story, dataDir);
			if (asJson) console.log(JSON.stringify({ ok: true, storyId: story.id, audit }, null, 2));
			else {
				console.log(audit.summary);
				for (const issue of audit.issues) {
					console.log(`- [${issue.severity.toUpperCase()}]${issue.sceneNumber ? ` 씬 ${issue.sceneNumber}` : ""} ${issue.message} → ${issue.fix}`);
				}
			}
			return;
		}
		if (sub === "update-scene") {
			const sceneNum = Number(strFlag(flags, "scene") ?? positionals[2]);
			if (!Number.isFinite(sceneNum) || sceneNum <= 0) failStudioCli("story update-scene requires --scene <n>", asJson);
			const chars = splitCsvFlag(flags, "character");
			const ovHead = strFlag(flags, "overlay-headline");
			const ovSub = strFlag(flags, "overlay-subtitle");
			const ovBadge = strFlag(flags, "overlay-badge");
			const ovStyle = strFlag(flags, "overlay-style") as OverlayStyle | undefined;
			const ovPos = strFlag(flags, "overlay-pos") as OverlayPosition | undefined;
			const hasOverlay = Boolean(ovHead || ovSub || ovBadge || ovStyle || ovPos);
			const existingScene = story.scenes.find(s => s.sceneNumber === Math.round(sceneNum));
			const updated = updateStoryScene(dataDir, id, Math.round(sceneNum), {
				...(strFlag(flags, "title") ? { title: strFlag(flags, "title") } : {}),
				...(strFlag(flags, "beat") ? { beat: strFlag(flags, "beat") as StoryBeat } : {}),
				...(strFlag(flags, "duration") ? { durationSec: Math.max(4, Math.min(8, Number(strFlag(flags, "duration")))) } : {}),
				...(chars.length ? { characterIds: chars } : {}),
				...(strFlag(flags, "outfit") ? { outfit: strFlag(flags, "outfit") } : {}),
				...(strFlag(flags, "location") ? { location: strFlag(flags, "location") } : {}),
				...(strFlag(flags, "visual") ? { visualDescription: strFlag(flags, "visual") } : {}),
				...(strFlag(flags, "action") ? { action: strFlag(flags, "action") } : {}),
				...(strFlag(flags, "shot-size") ? { shotSize: strFlag(flags, "shot-size") as ShotSize } : {}),
				...(strFlag(flags, "lens") ? { lens: strFlag(flags, "lens") as CameraLens } : {}),
				...(strFlag(flags, "angle") ? { cameraAngle: strFlag(flags, "angle") as CameraAngle } : {}),
				...(strFlag(flags, "camera") ? { camera: strFlag(flags, "camera") as CinemaCameraMove } : {}),
				...(strFlag(flags, "lighting") ? { lighting: strFlag(flags, "lighting") } : {}),
				...(strFlag(flags, "audio") ? { audio: strFlag(flags, "audio") as AudioMode } : {}),
				...(strFlag(flags, "dialogue") ? { dialogue: strFlag(flags, "dialogue") } : {}),
				...(strFlag(flags, "sfx") ? { sfx: strFlag(flags, "sfx") } : {}),
				...(strFlag(flags, "mood") ? { mood: strFlag(flags, "mood") } : {}),
				...(strFlag(flags, "beats-json") ? { beats: parseOptionalJson<SceneMicroBeats>(strFlag(flags, "beats-json"), "--beats-json") } : {}),
				...(strFlag(flags, "continuity-json") ? { continuityAnchor: parseOptionalJson<SceneContinuityAnchor>(strFlag(flags, "continuity-json"), "--continuity-json") } : {}),
				...(strFlag(flags, "subtitles-json") ? { subtitles: parseOptionalJson<SceneSubtitleCue[]>(strFlag(flags, "subtitles-json"), "--subtitles-json") } : {}),
				...(hasOverlay
					? {
						overlay: {
							...(existingScene?.overlay ?? {}),
							...(ovHead ? { headline: ovHead } : {}),
							...(ovSub ? { subtitle: ovSub } : {}),
							...(ovBadge ? { badge: ovBadge } : {}),
							...(ovStyle ? { style: ovStyle } : {}),
							...(ovPos ? { position: ovPos } : {}),
						},
					}
					: {}),
				...(strFlag(flags, "transition") ? { transition: strFlag(flags, "transition") as CommercialTransition } : {}),
				...(strFlag(flags, "speed") ? { speedEffect: strFlag(flags, "speed") as ClipSpeedEffect } : {}),
				...(strFlag(flags, "end-frame") ? { endFramePath: resolve(strFlag(flags, "end-frame")!) } : {}),
				...(strFlag(flags, "mode") ? { renderMode: strFlag(flags, "mode") as SceneRenderMode } : {}),
			});
			console.log(JSON.stringify({ ok: true, story: updated, audit: runStoryAudit(updated, dataDir) }, null, 2));
			return;
		}
		if (sub === "approve") {
			const nums = parseNumberList(strFlag(flags, "scene") ?? strFlag(flags, "scenes"));
			const updated = approveStoryKeyframes(dataDir, id, nums.length > 0 ? nums : undefined);
			console.log(JSON.stringify({ ok: true, story: updated }, null, 2));
			return;
		}
		if (sub === "keyframes") {
			runStoryKeyframes(story, flags, dataDir, asJson);
			return;
		}
		if (sub === "render") {
			runStoryRender(story, flags, dataDir, asJson);
			return;
		}
		if (sub === "voiceover") {
			await runStoryVoiceover(story, flags, dataDir, asJson);
			return;
		}
		if (sub === "qc") {
			runStoryQc(story, flags, dataDir);
			return;
		}
		if (sub === "assemble") {
			await runStoryAssemble(story, flags, dataDir, asJson);
			return;
		}
		if (sub === "delete") {
			if (!deleteStory(dataDir, id)) failStudioCli(`Story not found: ${id}`, asJson);
			console.log(JSON.stringify({ ok: true, deleted: true, id }, null, 2));
			return;
		}
		failStudioCli(`Unknown story subcommand: ${sub}`, asJson);
	} catch (err) {
		failStudioCli(err instanceof Error ? err.message : String(err), asJson);
	}
}

export function handleStyles(positionals: string[], flags: Record<string, string | boolean>): void {
	const sub = positionals[0] ?? "list";
	const asJson = boolFlag(flags, "json");
	if (sub === "show") {
		const id = positionals[1] ?? strFlag(flags, "id") ?? "";
		if (!isVideoStylePreset(id)) failStudioCli(`Unknown video style preset: ${id}`, asJson);
		const style = getVideoStyleBlueprint(id);
		if (asJson) return console.log(JSON.stringify({ ok: true, style }, null, 2));
		console.log(`${style.id} | ${style.nameKo} (${style.category}) · ${style.targetFps}fps · 자막:${style.defaultSubtitleStyle} · 그레이드:${style.defaultColorGrade}`);
		console.log(`수익화 적합: ${style.monetizationFit}`);
		console.log(`매체 락: ${style.mediumLockEn}`);
		return;
	}
	const styles = listVideoStyleBlueprints();
	if (asJson) return console.log(JSON.stringify({ ok: true, styles }, null, 2));
	for (const s of styles) {
		console.log(`${s.id} | ${s.nameKo} | ${s.category} | ${s.targetFps}fps | 자막:${s.defaultSubtitleStyle} | ${s.monetizationFit}`);
	}
}

export async function handleFonts(positionals: string[], flags: Record<string, string | boolean>, dataDir: string): Promise<void> {
	const sub = positionals[0] ?? "list";
	const asJson = boolFlag(flags, "json");
	try {
		if (sub === "list") {
			const installed = listInstalledFlowFonts(dataDir);
			if (asJson) return console.log(JSON.stringify({ ok: true, installed, catalog: COMMERCIAL_KO_FONTS }, null, 2));
			console.log(`설치된 상업용 폰트 (${installed.length}개): ${installed.length ? installed.join(", ") : "없음 (macOS 기본 Apple SD Gothic Neo / AppleMyungjo 사용)"}`);
			for (const f of COMMERCIAL_KO_FONTS) {
				console.log(`- ${f.id} | ${f.family} (${f.category}) | ${f.license}`);
			}
			return;
		}
		if (sub === "install") {
			const ids = splitCsvFlag(flags, "id").length ? splitCsvFlag(flags, "id") : positionals.slice(1);
			const res = await installCommercialFonts(dataDir, ids.length ? ids : undefined);
			console.log(JSON.stringify({ ok: res.failed.length === 0, ...res }, null, 2));
			return;
		}
		failStudioCli(`Unknown fonts subcommand: ${sub} (expected list | install)`, asJson);
	} catch (err) {
		failStudioCli(err instanceof Error ? err.message : String(err), asJson);
	}
}
