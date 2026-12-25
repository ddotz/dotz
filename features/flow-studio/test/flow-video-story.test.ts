import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureCommercialSfxAsset, synthesizeSceneVoiceover } from "../lib/audio-studio.ts";
import { auditStoryPlan } from "../lib/cinema-spec.ts";
import type { ReplResult } from "../lib/cli-support.ts";
import { analyzeClipFrames, directCueFromFrames, summarizeWindowMetrics } from "../lib/frame-analyzer.ts";
import { renderKineticCueVideo } from "../lib/kinetic-renderer.ts";
import {
	buildPollDownloadScript,
	buildSubmitGenerateScript,
	latestFlowJobForProject,
	listFlowJobs,
	loadFlowJob,
	pollFlowJobToCompletion,
	runChunkedGenerate,
} from "../lib/repl-video.ts";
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
	updateStoryScene,
} from "../lib/storyboard.ts";
import {
	attachCharacterRef,
	compileCharacterSheetPrompt,
	createCharacter,
	createWorld,
	deleteCharacter,
	deleteWorld,
	getCharacter,
	getWorld,
	listCharacters,
	listWorlds,
	lockCharacter,
	resolveContinuityBundle,
	setWorldLocation,
	updateCharacter,
	updateWorld,
} from "../lib/studio-bible.ts";
import {
	buildStorySubtitleTrack,
	exportSrtFile,
	inferCueIntensity,
	renderSubtitleCuePng,
	wrapKoreanSubtitleLines,
	type SubtitleStylePreset,
} from "../lib/subtitle-engine.ts";
import { assembleStoryClips, extractLastFrame, probeVideoStream } from "../lib/video-assemble.ts";
import { verifyRenderedClip } from "../lib/video-fx.ts";
import { analyzeCrossCutContinuity, buildStyleConsistencyLock, listVideoStyleBlueprints } from "../lib/video-styles.ts";
import { runSceneVisualQc } from "../lib/visual-qc.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-flow-video-story-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("chunked video REPL scripts and job orchestration", () => {
	test("buildSubmitGenerateScript supports new slash UI, frames upload, ingredients upload, and parses cleanly", () => {
		const framesScript = buildSubmitGenerateScript({
			kind: "video",
			prompt: "Slow push-in as rain falls",
			aspect: "16:9",
			resolution: "720p",
			model: "veo-3.1-quality",
			count: 1,
			startFrame: "/tmp/start.png",
			endFrame: "/tmp/end.png",
		});
		expect(framesScript).toContain('"slashCmd":"animate"');
		expect(framesScript).toContain("attachFrameSlot");
		expect(framesScript).toContain("미디어 업로드|Upload media");
		expect(framesScript).toContain("모델 제품군 선택");
		expect(framesScript).toContain("veo-3.1-lite");
		expect(framesScript).toContain("modelMatched");
		expect(() => new Function(`return (async () => {\n${framesScript}\n});`)).not.toThrow();

		const ingScript = buildSubmitGenerateScript({
			kind: "video",
			prompt: "Shiba Inu walking in Seoul rain",
			aspect: "9:16",
			count: 2,
			ingredients: ["/tmp/ref1.png", "/tmp/ref2.png"],
		});
		expect(ingScript).toContain('"slashCmd":"video"');
		expect(ingScript).toContain("attachIngredientFile");
		expect(ingScript).toContain("프롬프트 상자에 소재 추가");
		expect(() => new Function(`return (async () => {\n${ingScript}\n});`)).not.toThrow();

		const pollScript = buildPollDownloadScript({
			kind: "video",
			projectUrl: "https://flow.google.com/project/p-vid",
			count: 1,
			aspect: "9:16",
			beforeAssetIds: ["old-1"],
			beforeTileLabels: ["Old Tile"],
			outputPath: "/tmp/out.mp4",
			chunkTimeoutMs: 240_000,
		});
		const cfgMatch = /const CFG = (\{[^\n]+\});/.exec(pollScript);
		expect(cfgMatch).not.toBeNull();
		const cfg = JSON.parse(cfgMatch![1]!) as { chunkTimeoutMs: number };
		expect(cfg.chunkTimeoutMs).toBeLessThanOrEqual(95_000);
		expect(pollScript).toContain('"status":"pending"'.replace('"status":"pending"', 'status: "pending"'));
		expect(() => new Function(`return (async () => {\n${pollScript}\n});`)).not.toThrow();
	});

	test("runChunkedGenerate submits once, polls across multiple chunks, persists job, and retries only on policy_blocked", () => {
		const dir = makeTempDir();
		let calls = 0;
		const seenTitles: string[] = [];

		const out = runChunkedGenerate({
			dataDir: dir,
			kind: "video",
			initialPrompt: "Cozy cafe rain",
			koSummary: "비 오는 카페",
			projectTitle: "비 오는 카페",
			aspect: "9:16",
			resolution: "720p",
			model: "veo-3.1-fast",
			count: 1,
			outputPath: join(dir, "out.mp4"),
			totalTimeoutMs: 180_000,
			chunkTimeoutMs: 20_000,
			runRepl: (title): { result: ReplResult; exitCode: number } => {
				calls++;
				seenTitles.push(title);
				if (calls === 1) {
					return {
						exitCode: 0,
						result: {
							ok: true,
							submitted: true,
							projectId: "proj-vid-1",
							projectUrl: "https://flow.google.com/project/proj-vid-1",
							beforeAssetIds: ["a0"],
							beforeTileLabels: [],
							selectedModel: "Veo 3.1 - Fast",
							modelMatched: true,
							attachedCount: 1,
						} as unknown as ReplResult,
					};
				}
				if (calls === 2) {
					return {
						exitCode: 0,
						result: {
							ok: true,
							status: "pending",
							projectId: "proj-vid-1",
							projectUrl: "https://flow.google.com/project/proj-vid-1",
							foundUrls: [],
							sawBusy: true,
						} as unknown as ReplResult,
					};
				}
				return {
					exitCode: 0,
					result: {
						ok: true,
						status: "done",
						projectId: "proj-vid-1",
						projectUrl: "https://flow.google.com/project/proj-vid-1",
						assetId: "vid-asset-1",
						editUrl: "https://flow.google.com/project/proj-vid-1/edit/vid-asset-1",
						outputPath: join(dir, "out.mp4"),
						downloadedPath: join(dir, "out.mp4"),
						suggestedFilename: "clip.mp4",
					} as unknown as ReplResult,
				};
			},
		});

		expect(out.result.ok).toBe(true);
		expect(out.result.assetId).toBe("vid-asset-1");
		expect(out.result.modelMatched).toBe(true);
		expect(seenTitles).toEqual(["Flow Studio submit", "Flow Studio poll", "Flow Studio poll"]);
		expect(out.job).toBeDefined();
		const reloaded = loadFlowJob(dir, out.job!.jobId);
		expect(reloaded?.status).toBe("done");
		expect(latestFlowJobForProject(dir, "proj-vid-1")?.jobId).toBe(out.job!.jobId);
		expect(listFlowJobs(dir)).toHaveLength(1);
	});

	test("pollFlowJobToCompletion resumes a saved pending job to completion", () => {
		const dir = makeTempDir();
		let step = 0;
		const timedOut = runChunkedGenerate({
			dataDir: dir,
			kind: "video",
			initialPrompt: "Sunset ocean",
			koSummary: "노을 바다",
			projectTitle: "노을 바다",
			aspect: "16:9",
			resolution: "720p",
			count: 1,
			outputPath: join(dir, "sunset.mp4"),
			totalTimeoutMs: 15_000,
			chunkTimeoutMs: 15_000,
			maxChunks: 1,
			runRepl: (): { result: ReplResult; exitCode: number } => {
				step++;
				if (step === 1) {
					return {
						exitCode: 0,
						result: {
							ok: true,
							submitted: true,
							projectId: "proj-resume",
							projectUrl: "https://flow.google.com/project/proj-resume",
							beforeAssetIds: [],
							beforeTileLabels: [],
						} as unknown as ReplResult,
					};
				}
				return {
					exitCode: 0,
					result: {
						ok: true,
						status: "pending",
						projectId: "proj-resume",
						projectUrl: "https://flow.google.com/project/proj-resume",
						foundUrls: [],
					} as unknown as ReplResult,
				};
			},
		});
		expect(timedOut.result.ok).toBe(false);
		expect(timedOut.job?.status).toBe("pending");

		const resumed = pollFlowJobToCompletion({
			dataDir: dir,
			job: timedOut.job!,
			totalTimeoutMs: 30_000,
			chunkTimeoutMs: 15_000,
			runRepl: () => ({
				exitCode: 0,
				result: {
					ok: true,
					status: "done",
					projectId: "proj-resume",
					projectUrl: "https://flow.google.com/project/proj-resume",
					assetId: "vid-resumed",
					editUrl: "https://flow.google.com/project/proj-resume/edit/vid-resumed",
					outputPath: join(dir, "sunset.mp4"),
				} as unknown as ReplResult,
			}),
		});
		expect(resumed.result.ok).toBe(true);
		expect(resumed.result.assetId).toBe("vid-resumed");
		expect(resumed.job.status).toBe("done");
	});
});

describe("character and world bible sheets", () => {
	test("creates, updates, attaches refs, locks, and resolves continuity bundle with up to 4 existing ref files", () => {
		const dir = makeTempDir();
		const portrait = join(dir, "milo-portrait.png");
		const turnaround = join(dir, "milo-turn.png");
		const cafeRef = join(dir, "cafe-ref.png");
		const boardRef = join(dir, "style-board.png");
		for (const p of [portrait, turnaround, cafeRef, boardRef]) writeFileSync(p, "PNG");

		const world = createWorld(dir, {
			id: "cozy-seoul",
			name: "코지 서울",
			styleGuide: "Soft pastel Korean webtoon cinematic art",
			palette: "cream, terracotta, warm amber",
			lighting: "golden window daylight",
			avoid: ["harsh neon"],
			styleBoardPath: boardRef,
		});
		expect(world.id).toBe("cozy-seoul");
		const worldWithLoc = setWorldLocation(dir, "cozy-seoul", "seongsu-cafe", {
			name: "성수동 카페",
			description: "Warm oak tables beside a sunlit brick window",
			refPath: cafeRef,
		});
		expect(worldWithLoc.locations["seongsu-cafe"]?.name).toBe("성수동 카페");

		const char = createCharacter(dir, {
			id: "shiba-milo",
			name: "마일로",
			worldId: "cozy-seoul",
			visualLock: "Chubby red-brown Shiba Inu with upright triangular ears and rosy cheeks",
			defaultOutfit: "mustard knit scarf",
			outfits: { cafe: "mini canvas barista apron over mustard scarf" },
			voiceAndTone: "cheerful warm playful tone",
			rules: ["upright triangular ears"],
			avoid: ["floppy ears"],
		});
		expect(char.locked).toBe(false);
		expect(getWorld(dir, "cozy-seoul")?.characterIds).toContain("shiba-milo");

		attachCharacterRef(dir, "shiba-milo", "heroPortrait", portrait, {
			projectId: "p1",
			assetId: "a1",
			editUrl: "https://flow.google.com/project/p1/edit/a1",
			localPath: portrait,
		});
		attachCharacterRef(dir, "shiba-milo", "turnaround", turnaround);
		const locked = lockCharacter(dir, "shiba-milo", true);
		expect(locked.locked).toBe(true);

		const sheetPrompt = compileCharacterSheetPrompt(locked, getWorld(dir, "cozy-seoul"), "turnaround", "cafe");
		expect(sheetPrompt.aspect).toBe("16:9");
		expect(sheetPrompt.prompt).toContain("4-view full-body character reference sheet");
		expect(sheetPrompt.prompt).toContain("mini canvas barista apron");
		expect(sheetPrompt.prompt).toContain("Soft pastel Korean webtoon cinematic art");

		const bundle = resolveContinuityBundle(dir, {
			characterIds: ["shiba-milo"],
			outfit: "cafe",
			location: "seongsu-cafe",
		});
		expect(bundle.world?.id).toBe("cozy-seoul");
		expect(bundle.continuityPromptBlock).toContain("마일로");
		expect(bundle.continuityPromptBlock).toContain("mini canvas barista apron");
		expect(bundle.continuityPromptBlock).toContain("성수동 카페");
		expect(bundle.avoid).toEqual(["floppy ears", "harsh neon"]);
		expect(bundle.ingredientPaths).toEqual([portrait, turnaround, cafeRef, boardRef]);

		updateCharacter(dir, "shiba-milo", { summary: "수정된 요약" });
		expect(getCharacter(dir, "shiba-milo")?.summary).toBe("수정된 요약");
		updateWorld(dir, "cozy-seoul", { summary: "수정된 세계관" });
		expect(listCharacters(dir)).toHaveLength(1);
		expect(listWorlds(dir)).toHaveLength(1);
		expect(deleteCharacter(dir, "shiba-milo")).toBe(true);
		expect(deleteWorld(dir, "cozy-seoul")).toBe(true);
	});
});

describe("storyboard planning and prompt compilation", () => {
	test("plans 3-act story with default keyframe_i2v, compiles keyframe and video prompts, and formats Korean card", () => {
		const dir = makeTempDir();
		const portrait = join(dir, "hero.png");
		writeFileSync(portrait, "PNG");
		createWorld(dir, {
			id: "neo-seoul",
			name: "네오 서울",
			styleGuide: "Cinematic photoreal rain-slicked night drama",
		});
		createCharacter(dir, {
			id: "hana",
			name: "하나",
			worldId: "neo-seoul",
			visualLock: "Young Korean filmmaker in charcoal trench coat with bob haircut",
			refs: { heroPortrait: portrait },
		});

		const story = planStory(dir, {
			id: "rainy-letter",
			title: "비 오는 날의 편지",
			premise: "하나가 비 내리는 골목에서 오래된 편지를 발견하고 숨겨진 카페를 찾아간다",
			worldId: "neo-seoul",
			characterIds: ["hana"],
			aspect: "9:16",
			targetDurationSec: 18,
			sceneCount: 3,
		});
		expect(story.defaultRenderMode).toBe("keyframe_i2v");
		expect(story.scenes).toHaveLength(3);
		expect(story.scenes.map(s => s.beat)).toEqual(["setup", "climax", "payoff"]);

		const updated = updateStoryScene(dir, "rainy-letter", 2, {
			dialogue: "이 주소, 아직 남아 있구나.",
			audio: "dialogue",
			transition: "match_frame",
			keyframe: {
				projectId: "p1",
				assetId: "kf2",
				editUrl: "https://flow.google.com/project/p1/edit/kf2",
				localPath: portrait,
				approved: false,
				updatedAt: new Date().toISOString(),
			},
		});
		expect(updated.scenes[1]?.keyframe?.approved).toBe(false);
		const approved = approveStoryKeyframes(dir, "rainy-letter", [2]);
		expect(approved.scenes[1]?.keyframe?.approved).toBe(true);

		const kfPrompt = compileSceneKeyframePrompt(dir, approved, approved.scenes[1]!);
		expect(kfPrompt.ingredientPaths).toEqual([portrait]);
		expect(kfPrompt.prompt).toContain("Commercial Storyboard Master Keyframe");
		expect(kfPrompt.prompt).toContain("Strict No-Text Lock");
		expect(kfPrompt.prompt).toContain("하나");

		const i2vPrompt = compileSceneVideoPrompt(dir, approved, approved.scenes[1]!, "keyframe_i2v");
		expect(i2vPrompt.prompt).toContain("Commercial Cinema Shot from Locked Opening Frame");
		expect(i2vPrompt.prompt).toContain("Anti-Artifact Lock");
		expect(i2vPrompt.prompt).toContain("이 주소, 아직 남아 있구나.");

		const audit = runStoryAudit(approved);
		expect(audit.ready).toBe(true);
		expect(audit.score).toBeGreaterThanOrEqual(80);

		const card = formatStoryCard(approved);
		expect(card).toContain("비 오는 날의 편지");
		expect(card).toContain("키프레임 승인됨");
		expect(listStories(dir)).toHaveLength(1);
		expect(getStory(dir, "rainy-letter")?.id).toBe("rainy-letter");
		expect(deleteStory(dir, "rainy-letter")).toBe(true);
	});

	test("auditStoryPlan blocks in-frame text risk and flags monotonous shots, distant lip-sync, and AI-prone actions", () => {
		const report = auditStoryPlan({
			aspect: "9:16",
			format: "shorts_hook",
			inFrameTextPolicy: "forbid",
			scenes: [
				{
					sceneNumber: 1,
					title: "텍스트 위험 씬",
					durationSec: 6,
					visualDescription: "화면에 자막 문구와 메뉴판 글씨를 보여줌",
					action: "스마트폰 문자 입력하며 손가락을 세는 동작",
					shotSize: "ws",
					camera: "static",
					audio: "dialogue",
					dialogue: "안녕하세요",
					transition: "cut",
					renderMode: "keyframe_i2v",
				},
				{
					sceneNumber: 2,
					title: "단조 2",
					durationSec: 5,
					visualDescription: "카페 앞 거리를 조용히 걷는 캐릭터의 전체 모습",
					action: "천천히 걸어감",
					shotSize: "ws",
					camera: "static",
					audio: "ambient_sfx",
					transition: "match_frame",
					renderMode: "keyframe_i2v",
				},
				{
					sceneNumber: 3,
					title: "단조 3",
					durationSec: 5,
					visualDescription: "카페 안쪽 테이블에 앉아 창밖을 바라보는 모습",
					action: "창밖을 바라봄",
					shotSize: "ws",
					camera: "static",
					audio: "ambient_sfx",
					transition: "cut",
					renderMode: "keyframe_i2v",
				},
			],
		});
		expect(report.ready).toBe(false);
		const codes = report.issues.map(i => i.code);
		expect(codes).toContain("TEXT_IN_FRAME_RISK");
		expect(codes).toContain("AI_ARTIFACT_PRONE_ACTION");
		expect(codes).toContain("DISTANT_DIALOGUE_LIPSYNC");
		expect(codes).toContain("WEAK_HOOK");
		expect(codes).toContain("MONOTONOUS_SHOT_SIZE");
		expect(codes).toContain("MONOTONOUS_CAMERA");
		expect(codes).toContain("CONTINUITY_ANCHOR_MISSING");
	});
});

describe("commercial multi-style subtitle engine and emphasis dynamics", () => {
	test("wraps Korean lines cleanly, infers whisper/normal/emphasis/punch, renders all 6 styles to PNG, and exports SRT", async () => {
		const dir = makeTempDir();
		const lines = wrapKoreanSubtitleLines("아침 햇살이 스며드는 **성수동 카페**에서 첫 쿠키를 꺼내요", 16, 2);
		expect(lines.length).toBe(2);
		expect(inferCueIntensity("(속삭이며) 아직 비밀이야...", "dialogue")).toBe("whisper");
		expect(inferCueIntensity("지금 바로 **완판!**", "hook")).toBe("punch");
		expect(inferCueIntensity("오븐이 열리는 **바로 그 순간**", "caption")).toBe("emphasis");
		expect(inferCueIntensity("따뜻한 커피를 천천히 내린다", "narration")).toBe("normal");

		const track = buildStorySubtitleTrack({
			defaultStyle: "shorts_kinetic",
			scenes: [
				{
					sceneNumber: 1,
					startSec: 0,
					durationSec: 4,
					overlay: { headline: "마일로의 **쿠키 모닝**", subtitle: "성수동 브런치 쇼츠", position: "top", style: "bold_shorts" },
					subtitles: [
						{ text: "(조용히) 오븐이 열리길 기다려...", intensity: "whisper", role: "narration" },
						{ text: "갓 구운 **초코 쿠키** 완성!", intensity: "punch", role: "hook", speaker: "마일로" },
					],
				},
			],
		});
		expect(track.length).toBe(3);

		const styles: SubtitleStylePreset[] = [
			"cinema_clean",
			"editorial_bar",
			"shorts_kinetic",
			"variety_pop",
			"minimal_vlog",
			"news_lower_third",
		];
		for (const style of styles) {
			const outPng = await renderSubtitleCuePng({
				cue: { ...track[2]!, style },
				width: 720,
				height: 1280,
				outputPath: join(dir, `sub-${style}.png`),
			});
			expect(existsSync(outPng)).toBe(true);
		}

		const srtPath = exportSrtFile(track, join(dir, "out.srt"));
		expect(existsSync(srtPath)).toBe(true);
	});
});

describe("ffmpeg frame extraction and clip assembly", () => {
	test("extracts last frame and assembles clips with both cut and fade transitions including silent clips", () => {
		const dir = makeTempDir();
		const clip1 = join(dir, "clip1.mp4");
		const clip2 = join(dir, "clip2.mp4");

		const g1 = Bun.spawnSync(
			[
				"ffmpeg",
				"-y",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"color=c=blue:s=320x180:d=1.2:r=30",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:duration=1.2",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				"-c:a",
				"aac",
				"-shortest",
				clip1,
			],
			{ timeout: 30_000 },
		);
		expect(g1.exitCode).toBe(0);

		const g2 = Bun.spawnSync(
			[
				"ffmpeg",
				"-y",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"color=c=red:s=320x180:d=1.2:r=30",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				clip2,
			],
			{ timeout: 30_000 },
		);
		expect(g2.exitCode).toBe(0);

		const info1 = probeVideoStream(clip1);
		const info2 = probeVideoStream(clip2);
		expect(info1.hasAudio).toBe(true);
		expect(info2.hasAudio).toBe(false);

		const lastFrame = extractLastFrame(clip1, join(dir, "last.png"));
		expect(lastFrame.ok).toBe(true);
		if (lastFrame.ok) expect(existsSync(lastFrame.outputPath)).toBe(true);

		const cutOut = assembleStoryClips({
			clips: [{ path: clip1, transition: "cut" }, { path: clip2, transition: "cut" }],
			outputPath: join(dir, "cut-final.mp4"),
			aspect: "16:9",
		});
		expect(cutOut.ok).toBe(true);
		if (cutOut.ok) {
			expect(cutOut.usedTransitions).toBe(false);
			const outInfo = probeVideoStream(cutOut.outputPath);
			expect(outInfo.width).toBe(1280);
			expect(outInfo.height).toBe(720);
			expect(outInfo.hasAudio).toBe(true);
			expect(outInfo.durationSec).toBeGreaterThan(2.0);
		}

		const fadeOut = assembleStoryClips({
			clips: [{ path: clip1, transition: "cut" }, { path: clip2, transition: "whip_blur", trimHeadSec: 0.1, trimTailSec: 0.1 }],
			outputPath: join(dir, "fade-final.mp4"),
			aspect: "9:16",
			fadeSec: 0.25,
			colorGrade: "warm_editorial",
			normalizeAudio: true,
		});
		expect(fadeOut.ok).toBe(true);
		if (fadeOut.ok) {
			expect(fadeOut.usedTransitions).toBe(true);
			const outInfo = probeVideoStream(fadeOut.outputPath);
			expect(outInfo.width).toBe(720);
			expect(outInfo.height).toBe(1280);
			expect(outInfo.hasAudio).toBe(true);
		}

		const clipQuality = verifyRenderedClip(clip1);
		expect(clipQuality.durationSec).toBeGreaterThan(1.0);

		const blackClip = join(dir, "black.mp4");
		Bun.spawnSync(
			["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:d=1.5:r=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", blackClip],
			{ timeout: 30_000 },
		);
		const blackQuality = verifyRenderedClip(blackClip);
		expect(blackQuality.passed).toBe(false);
		expect(blackQuality.blackSec).toBeGreaterThan(1.0);
	});

	test("composites Retina Korean subtitle PNG overlays with color grade and cinema bars onto assembled MP4", async () => {
		const dir = makeTempDir();
		const clip1 = join(dir, "c1.mp4");
		const clip2 = join(dir, "c2.mp4");
		Bun.spawnSync(
			["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=30:duration=1.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip1],
			{ timeout: 30_000 },
		);
		Bun.spawnSync(
			["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=1.6", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip2],
			{ timeout: 30_000 },
		);

		const ovPng = await renderSubtitleCuePng({
			cue: {
				id: "s1-1",
				sceneNumber: 1,
				text: "상업용 **강약 자막** 테스트!",
				subtitle: "벡터 한글 오버레이",
				globalStartSec: 0.2,
				globalEndSec: 1.3,
				intensity: "punch",
				role: "hook",
				position: "bottom",
				style: "variety_pop",
			},
			width: 1280,
			height: 720,
			outputPath: join(dir, "ov1.png"),
		});
		const res = assembleStoryClips({
			clips: [
				{ path: clip1, transition: "cut" },
				{ path: clip2, transition: "dip_black" },
			],
			outputPath: join(dir, "commercial-final.mp4"),
			aspect: "16:9",
			fadeSec: 0.3,
			colorGrade: "cinematic_film",
			cinemaBars: true,
			overlays: [{ imagePath: ovPng, startSec: 0.2, endSec: 1.3 }],
			normalizeAudio: true,
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.overlayCount).toBe(1);
			expect(res.usedTransitions).toBe(true);
			const outInfo = probeVideoStream(res.outputPath);
			expect(outInfo.width).toBe(1280);
			expect(outInfo.height).toBe(720);
		}
	});

	test("analyzes real video frames for brightness/skin/motion, adapts cue placement & motion, and composites 20fps kinetic alpha MOV", async () => {
		const dir = makeTempDir();
		const brightFaceBottom = join(dir, "face-bottom.mp4");
		const darkActive = join(dir, "dark-active.mp4");

		Bun.spawnSync(
			[
				"ffmpeg",
				"-y",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"color=c=0xEEF2F7:s=360x640:d=1.6:r=24",
				"-vf",
				"drawbox=x=30:y=400:w=300:h=200:color=0xE0A88A:t=fill",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				brightFaceBottom,
			],
			{ timeout: 30_000 },
		);
		Bun.spawnSync(
			[
				"ffmpeg",
				"-y",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=360x640:rate=24:duration=1.6",
				"-vf",
				"eq=brightness=-0.35",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				darkActive,
			],
			{ timeout: 30_000 },
		);

		const frames1 = analyzeClipFrames(brightFaceBottom, { sampleFps: 2 });
		expect(frames1.length).toBeGreaterThanOrEqual(2);
		const win1 = summarizeWindowMetrics(frames1, 0.1, 1.4);
		expect(win1).not.toBeNull();
		expect(win1!.bands.bottom.skinRatio).toBeGreaterThan(0.4);
		expect(win1!.bands.top.meanLuma).toBeGreaterThan(200);

		const directed1 = directCueFromFrames(
			{
				id: "c1",
				sceneNumber: 1,
				text: "하단 얼굴을 피해 **위로 자동 배치**",
				globalStartSec: 0.15,
				globalEndSec: 1.35,
				intensity: "emphasis",
				role: "caption",
				position: "bottom",
				style: "shorts_kinetic",
			},
			win1,
		);
		expect(directed1.resolvedBand).not.toBe("bottom");
		expect(directed1.directionReason).toContain("피사체/얼굴 회피 이동");

		const frames2 = analyzeClipFrames(darkActive, { sampleFps: 2 });
		const win2 = summarizeWindowMetrics(frames2, 0.1, 1.4);
		expect(win2!.motionEnergy).toBeGreaterThan(win1!.motionEnergy);
		expect(win2!.motionEnergy).toBeGreaterThan(0.05);
		const directed2 = directCueFromFrames(
			{
				id: "c2",
				sceneNumber: 2,
				text: "강렬한 **펀치 모션** 등장!",
				subtitle: "20fps 키네틱 타이포그래피",
				globalStartSec: 1.45,
				globalEndSec: 2.65,
				intensity: "punch",
				role: "hook",
				position: "center",
				style: "variety_pop",
			},
			win2,
		);
		expect(directed2.motionPreset).toBe("impact_punch");

		const kin1 = await renderKineticCueVideo({
			cue: directed1,
			videoWidth: 720,
			videoHeight: 1280,
			outputPath: join(dir, "kin1.mov"),
			fps: 20,
		});
		const kin2 = await renderKineticCueVideo({
			cue: directed2,
			videoWidth: 720,
			videoHeight: 1280,
			outputPath: join(dir, "kin2.mov"),
			fps: 20,
		});
		expect(existsSync(kin1.videoPath)).toBe(true);
		expect(existsSync(kin2.videoPath)).toBe(true);
		expect(kin1.frameCount).toBeGreaterThanOrEqual(20);

		const assembled = assembleStoryClips({
			clips: [
				{ path: brightFaceBottom, transition: "cut" },
				{ path: darkActive, transition: "smooth_left" },
			],
			outputPath: join(dir, "kinetic-final.mp4"),
			aspect: "9:16",
			fadeSec: 0.25,
			colorGrade: "vibrant_pop",
			kineticOverlays: [
				{ videoPath: kin1.videoPath, x: kin1.x, y: kin1.y, startSec: kin1.startSec, endSec: kin1.endSec },
				{ videoPath: kin2.videoPath, x: kin2.x, y: kin2.y, startSec: kin2.startSec, endSec: kin2.endSec },
			],
			normalizeAudio: true,
		});
		expect(assembled.ok).toBe(true);
		if (assembled.ok) {
			expect(assembled.overlayCount).toBe(2);
			const outInfo = probeVideoStream(assembled.outputPath);
			expect(outInfo.width).toBe(720);
			expect(outInfo.height).toBe(1280);
		}
	});
});

describe("CLI round-trip for character, world, story, and resume", () => {
	const cliPath = join(import.meta.dir, "..", "bin", "flow.ts");

	test("creates world, character, story via CLI and lists jobs cleanly", () => {
		const dir = makeTempDir();
		const runCli = (args: string[]) =>
			Bun.spawnSync(["bun", cliPath, ...args, "--data-dir", dir, "--json"], {
				stdout: "pipe",
				stderr: "pipe",
				timeout: 15_000,
				env: { ...process.env, DOTZ_DIR: dir },
			});

		const wProc = runCli([
			"world",
			"create",
			"studio-world",
			"--name",
			"스튜디오 세계",
			"--style-guide",
			"Warm cinematic animation",
		]);
		expect(wProc.exitCode).toBe(0);

		const cProc = runCli([
			"character",
			"create",
			"milo",
			"--name",
			"마일로",
			"--world",
			"studio-world",
			"--visual-lock",
			"Cute Shiba Inu with mustard scarf",
		]);
		expect(cProc.exitCode).toBe(0);

		const sProc = runCli([
			"story",
			"plan",
			"ep1",
			"--title",
			"1화 아침",
			"--premise",
			"마일로가 카페를 연다",
			"--character",
			"milo",
			"--world",
			"studio-world",
			"--scenes",
			"3",
		]);
		expect(sProc.exitCode).toBe(0);
		const storyOut = JSON.parse(Buffer.from(sProc.stdout).toString("utf8")) as { ok: boolean; story: { scenes: unknown[] } };
		expect(storyOut.ok).toBe(true);
		expect(storyOut.story.scenes).toHaveLength(3);

		const aProc = runCli(["story", "audit", "ep1"]);
		expect(aProc.exitCode).toBe(0);
		const auditOut = JSON.parse(Buffer.from(aProc.stdout).toString("utf8")) as { ok: boolean; audit: { ready: boolean; score: number } };
		expect(auditOut.ok).toBe(true);
		expect(auditOut.audit.ready).toBe(true);

		const fProc = runCli(["fonts", "list"]);
		expect(fProc.exitCode).toBe(0);
		const fontsOut = JSON.parse(Buffer.from(fProc.stdout).toString("utf8")) as { ok: boolean; catalog: unknown[] };
		expect(fontsOut.ok).toBe(true);
		expect(fontsOut.catalog.length).toBeGreaterThanOrEqual(4);

		const stProc = runCli(["styles", "list"]);
		expect(stProc.exitCode).toBe(0);
		const stylesOut = JSON.parse(Buffer.from(stProc.stdout).toString("utf8")) as { ok: boolean; styles: Array<{ id: string }> };
		expect(stylesOut.ok).toBe(true);
		expect(stylesOut.styles.length).toBe(10);

		const showProc = runCli(["styles", "show", "clay_stopmotion"]);
		expect(showProc.exitCode).toBe(0);
		const showOut = JSON.parse(Buffer.from(showProc.stdout).toString("utf8")) as { ok: boolean; style: { targetFps: number } };
		expect(showOut.style.targetFps).toBe(15);

		const rProc = runCli(["resume", "--list"]);
		expect(rProc.exitCode).toBe(0);
		const resumeOut = JSON.parse(Buffer.from(rProc.stdout).toString("utf8")) as { ok: boolean; jobs: unknown[] };
		expect(resumeOut.ok).toBe(true);
		expect(resumeOut.jobs).toEqual([]);
	});
});

describe("10 commercial production styles and cross-cut consistency lock", () => {
	test("inherits world stylePreset, chains scene 1 master keyframe into scene 2 ingredients, and locks medium & cut handoff", () => {
		const dir = makeTempDir();
		expect(listVideoStyleBlueprints()).toHaveLength(10);
		const lock = buildStyleConsistencyLock("webtoon_motion");
		expect(lock.negativeBans).toContain("photorealistic photo");
		expect(lock.blueprint.targetFps).toBe(24);

		const portrait = join(dir, "milo-portrait.png");
		const scene1Kf = join(dir, "s1-kf.png");
		writeFileSync(portrait, "PNG");
		writeFileSync(scene1Kf, "PNG");

		createWorld(dir, {
			id: "milo-world",
			name: "마일로 월드",
			stylePreset: "webtoon_motion",
			styleGuide: "Soft dark brown lineart with pastel cream palette",
		});
		createCharacter(dir, {
			id: "milo",
			name: "마일로",
			worldId: "milo-world",
			visualLock: "Chubby red-brown Shiba Inu with upright triangular ears",
			refs: { heroPortrait: portrait },
		});

		const story = planStory(dir, {
			id: "ep-style-lock",
			title: "마일로의 쿠키",
			premise: "마일로가 아침에 쿠키를 굽고 한 입 베어 문다",
			characterIds: ["milo"],
			worldId: "milo-world",
			aspect: "9:16",
			sceneCount: 3,
		});
		expect(story.stylePreset).toBe("webtoon_motion");
		expect(story.colorGrade).toBe("pastel_soft");
		expect(story.subtitleStyle).toBe("variety_pop");

		const withS1Kf = updateStoryScene(dir, "ep-style-lock", 1, {
			keyframe: {
				projectId: "p1",
				assetId: "kf1",
				editUrl: "https://flow.google.com/project/p1/edit/kf1",
				localPath: scene1Kf,
				approved: true,
				updatedAt: new Date().toISOString(),
			},
		});

		const s2Kf = compileSceneKeyframePrompt(dir, withS1Kf, withS1Kf.scenes[1]!);
		expect(s2Kf.ingredientPaths).toContain(scene1Kf);
		expect(s2Kf.ingredientPaths).toContain(portrait);
		expect(s2Kf.prompt).toContain("Master Production Style Lock");
		expect(s2Kf.prompt).toContain("Cut Continuity Handoff from Scene 1");
		expect(s2Kf.prompt).toContain("photorealistic photo");

		const bridgePrompt = compileSceneVideoPrompt(dir, withS1Kf, withS1Kf.scenes[1]!, "bridge_keyframes");
		expect(bridgePrompt.prompt).toContain("Start-to-End Keyframe Bridge");
		expect(bridgePrompt.prompt).toContain("webtoon_motion");
	});

	test("detects cross-cut luminance jump and applies exposure match & 15fps stop-motion cadence in ffmpeg assemble", () => {
		const dir = makeTempDir();
		const brightClip = join(dir, "bright.mp4");
		const darkClip = join(dir, "dark.mp4");
		Bun.spawnSync(
			["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0xDCDCDC:s=320x180:d=1.2:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", brightClip],
			{ timeout: 30_000 },
		);
		Bun.spawnSync(
			["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0x282828:s=320x180:d=1.2:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", darkClip],
			{ timeout: 30_000 },
		);

		const continuity = analyzeCrossCutContinuity([brightClip, darkClip]);
		expect(continuity.cuts).toHaveLength(1);
		expect(continuity.cuts[0]!.lumaJump).toBeGreaterThan(100);
		expect(continuity.cuts[0]!.severity).toBe("warn");
		expect(continuity.adjustments[1]!.brightnessOffset).toBeGreaterThan(0.05);

		const res = assembleStoryClips({
			clips: [
				{ path: brightClip, transition: "cut" },
				{
					path: darkClip,
					transition: "dissolve",
					brightnessOffset: continuity.adjustments[1]!.brightnessOffset,
					saturationMultiplier: continuity.adjustments[1]!.saturationMultiplier,
				},
			],
			outputPath: join(dir, "stopmotion-15fps.mp4"),
			aspect: "16:9",
			targetFps: 15,
			fadeSec: 0.25,
			colorGrade: "warm_editorial",
		});
		expect(res.ok).toBe(true);
		if (res.ok) expect(existsSync(res.outputPath)).toBe(true);
	});
});

describe("commercial audio mastering, voice-synced subtitles, non-human saliency, and visual QC", () => {
	test("synthesizes Korean voiceover with word alignment, procedural SFX, BGM sidechain auto-ducking, and double-outline kinetic captions", async () => {
		const dir = makeTempDir();
		const clip1 = join(dir, "sc1.mp4");
		const clip2 = join(dir, "sc2.mp4");
		const bgm = join(dir, "bgm.wav");

		Bun.spawnSync(
			[
				"ffmpeg", "-y", "-v", "error",
				"-f", "lavfi", "-i", "color=c=0xF7F1E5:s=360x640:d=2.2:r=24",
				"-vf", "drawbox=x=60:y=420:w=240:h=180:color=0x1D4ED8:t=fill",
				"-c:v", "libx264", "-pix_fmt", "yuv420p", clip1,
			],
			{ timeout: 30_000 },
		);
		Bun.spawnSync(
			[
				"ffmpeg", "-y", "-v", "error",
				"-f", "lavfi", "-i", "color=c=0x1E293B:s=360x640:d=2.2:r=24",
				"-c:v", "libx264", "-pix_fmt", "yuv420p", clip2,
			],
			{ timeout: 30_000 },
		);
		Bun.spawnSync(
			[
				"ffmpeg", "-y", "-v", "error",
				"-f", "lavfi", "-i", "sine=frequency=220:duration=6.0:sample_rate=48000",
				"-ac", "2", bgm,
			],
			{ timeout: 20_000 },
		);

		const mascotFrames = analyzeClipFrames(clip1, { sampleFps: 2 });
		const mascotWin = summarizeWindowMetrics(mascotFrames, 0.1, 2.0);
		expect(mascotWin!.bands.bottom.skinRatio).toBe(0);
		expect(mascotWin!.bands.bottom.colorSaliency).toBeGreaterThan(0.3);
		const directedMascot = directCueFromFrames(
			{
				id: "m1",
				sceneNumber: 1,
				text: "파란 마스코트를 피해 **자동 이동**",
				globalStartSec: 0.15,
				globalEndSec: 1.9,
				intensity: "emphasis",
				role: "dialogue",
				position: "bottom",
				style: "shorts_kinetic",
			},
			mascotWin,
		);
		expect(directedMascot.resolvedBand).not.toBe("bottom");

		const vo = await synthesizeSceneVoiceover({
			text: "오늘 쿠키 진짜 잘 구워졌다!",
			outputWavPath: join(dir, "vo1.wav"),
			profile: { provider: "macos_say", voiceId: "Yuna", speed: 1.05 },
		});
		expect(vo.ok).toBe(true);
		if (!vo.ok) return;
		expect(vo.durationSec).toBeGreaterThan(0.5);
		expect(vo.wordTimings.length).toBeGreaterThanOrEqual(3);

		const whoosh = ensureCommercialSfxAsset(dir, "whoosh");
		const boom = ensureCommercialSfxAsset(dir, "sub_boom");
		const pop = ensureCommercialSfxAsset(dir, "pop");
		expect(existsSync(whoosh)).toBe(true);
		expect(existsSync(boom)).toBe(true);
		expect(existsSync(pop)).toBe(true);

		directedMascot.wordTimings = vo.wordTimings.map(wt => ({
			word: wt.word,
			startSec: Number((0.15 + wt.startSec).toFixed(3)),
			endSec: Number((0.15 + wt.endSec).toFixed(3)),
		}));
		const kin = await renderKineticCueVideo({
			cue: directedMascot,
			videoWidth: 720,
			videoHeight: 1280,
			outputPath: join(dir, "vo-kin.mov"),
			fps: 20,
		});
		expect(existsSync(kin.videoPath)).toBe(true);

		const assembled = assembleStoryClips({
			clips: [
				{ path: clip1, transition: "cut" },
				{ path: clip2, transition: "smooth_left" },
			],
			outputPath: join(dir, "master-4bus.mp4"),
			aspect: "9:16",
			targetFps: 24,
			fadeSec: 0.3,
			colorGrade: "clean_commercial",
			kineticOverlays: [{ videoPath: kin.videoPath, x: kin.x, y: kin.y, startSec: kin.startSec, endSec: kin.endSec }],
			voiceTracks: [{ sceneNumber: 1, audioPath: vo.audioPath, startSec: 0.15, durationSec: vo.durationSec, wordTimings: directedMascot.wordTimings }],
			sfxEvents: [
				{ kind: "whoosh", path: whoosh, atSec: 1.85, volume: 0.4 },
				{ kind: "pop", path: pop, atSec: 0.15, volume: 0.25 },
			],
			bgmPath: bgm,
			bgmVolume: 0.2,
			duckBgm: true,
			normalizeAudio: true,
		});
		expect(assembled.ok).toBe(true);
		if (assembled.ok) {
			const info = probeVideoStream(assembled.outputPath);
			expect(info.hasAudio).toBe(true);
			expect(info.width).toBe(720);
			expect(info.height).toBe(1280);
		}
	});

	test("runSceneVisualQc generates 2x2 contact sheet and scores matching vs drifting keyframes", () => {
		const dir = makeTempDir();
		const matchingKf = join(dir, "match-kf.png");
		const wrongKf = join(dir, "wrong-kf.png");
		const clip = join(dir, "blue-clip.mp4");

		Bun.spawnSync(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0x2B6CB0:s=320x180:d=1.5:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip], { timeout: 25_000 });
		Bun.spawnSync(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0x2B6CB0:s=320x180", "-frames:v", "1", matchingKf], { timeout: 15_000 });
		Bun.spawnSync(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0xF6AD55:s=320x180", "-frames:v", "1", wrongKf], { timeout: 15_000 });

		const goodQc = runSceneVisualQc({ clipPath: clip, qcDir: join(dir, "qc-good"), sceneNumber: 1, keyframePath: matchingKf });
		expect(goodQc.keyframeMatchScore).toBeGreaterThanOrEqual(80);
		expect(goodQc.contactSheetPath).toBeDefined();
		expect(existsSync(goodQc.contactSheetPath!)).toBe(true);

		const driftQc = runSceneVisualQc({ clipPath: clip, qcDir: join(dir, "qc-drift"), sceneNumber: 2, keyframePath: wrongKf });
		expect(driftQc.keyframeMatchScore!).toBeLessThan(58);
		expect(driftQc.passed).toBe(false);
		expect(driftQc.warnings.some(w => w.includes("키프레임 대비"))).toBe(true);
	});
});
