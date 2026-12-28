import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	finalizeGeneratedAssets,
	isAsideConnectionError,
	runAsideRepl,
	type FinalizedGeneratedAsset,
	type ReplGeneratedAsset,
	type RunAsideReplDeps,
} from "../lib/cli-support.ts";
import {
	assessBrief,
	compileImagePrompt,
	compileObjectEditPrompt,
	compileTransformPrompt,
	compileVideoPrompt,
	loadPrefs,
	savePrefs,
	softenPromptForRetry,
	type AspectRatio,
	type AudioMode,
	type BriefAssessment,
	type CameraMove,
	type CompiledPrompt,
	type FlowObjectAction,
	type FlowPrefs,
	type FlowRegion,
	type FlowTransform,
	type ImageStyle,
	type MediaKind,
} from "../lib/meta-prompt.ts";
import { computeImageRectInCanvas, isPaidDownloadOption, pickDownloadMenuItem } from "../lib/repl-helpers.ts";
import {
	buildAnimateScript,
	buildEditScript,
	buildGenerateScript,
	buildInspectObjectsScript,
	buildLoginScript,
	deriveFlowProjectTitle,
	mapNormPointToBox,
} from "../lib/repl-scripts.ts";
import { runWithPolicyRetry, type PolicyRetryAttempt } from "../lib/retry.ts";
import {
	configurePlugin,
	createLocalPlugin,
	getPlugin,
	installPluginArchive,
	listPlugins,
	PLUGIN_SCHEMA_VERSION,
	pluginsRegistryPath,
	pluginsRoot,
	removePlugin,
	runAutoPostprocessPlugins,
	runPostprocessPlugin,
	setPluginEnabled,
	type CreateLocalPluginSpec,
	type FlowPluginCategory,
	type FlowPluginManifest,
	type FlowPluginTrigger,
	type InstalledFlowPlugin,
	type PostprocessPluginInput,
	type PostprocessPluginResult,
} from "../lib/plugins.ts";
import {
	deliveredAssetPath,
	flowRoot,
	getProject,
	listProjects,
	nextAssetHistoryIndex,
	nextAssetPath,
	projectDir,
	recordAsset,
	recordDeliveredVariant,
	resolveAssetHistoryIndex,
	updateAssetObjects,
	type FlowAsset,
	type FlowDeliveredVariant,
	type FlowDetectedObject,
	type FlowProject,
} from "../lib/store.ts";
import { runLayersPipeline } from "../lib/layers.ts";
import { encodeRgbaPng } from "../lib/png-codec.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-flow-studio-"));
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

describe("assessBrief", () => {
	test("flags vague Korean image request and emits valid dotz decision card with <= 3 axes", () => {
		const res: BriefAssessment = assessBrief({ kind: "image", text: "카페 이미지 만들어줘" });
		expect(res.needsClarification).toBe(true);
		expect(res.missingAxes.length).toBeGreaterThanOrEqual(2);
		expect(res.missingAxes.length).toBeLessThanOrEqual(3);
		expect(res.cardMarkdown).toContain("결정:");
		expect(res.cardMarkdown).toContain("**1)");
		expect(res.cardMarkdown).toContain("**2)");
		const cardCount = res.cardMarkdown.split("\n\n").filter(b => b.startsWith("결정:")).length;
		expect(cardCount).toBe(res.missingAxes.length);
	});

	test("flags vague Korean video request with aspect, camera, audio choices", () => {
		const res = assessBrief({ kind: "video", text: "비 오는 거리 영상 만들어줘" });
		expect(res.needsClarification).toBe(true);
		expect(res.missingAxes).toEqual(["aspect", "camera", "audio"]);
		expect(res.cardMarkdown).toContain("결정: 영상 비율");
		expect(res.cardMarkdown).toContain("결정: 카메라 움직임");
		expect(res.cardMarkdown).toContain("결정: 오디오 구성");
	});

	test("skips clarification when request specifies creative dimensions", () => {
		const img = assessBrief({
			kind: "image",
			text: "16:9 가로 따뜻한 노을빛 성수동 카페 실사 사진",
		});
		expect(img.needsClarification).toBe(false);
		expect(img.inferred.aspect).toBe("16:9");
		expect(img.inferred.style).toBe("photoreal");
		expect(img.cardMarkdown).toBe("");

		const vid = assessBrief({
			kind: "video",
			text: "9:16 세로 쇼츠, 핸드헬드 카메라로 비 오는 서울 골목 걷기, 빗소리 환경음",
		});
		expect(vid.needsClarification).toBe(false);
		expect(vid.inferred.aspect).toBe("9:16");
		expect(vid.inferred.camera).toBe("handheld");
		expect(vid.inferred.audio).toBe("ambient_sfx");
	});

	test("skips clarification when prompt is detailed (>= 90 chars)", () => {
		const longText =
			"아침 햇살이 창문으로 스며드는 우드 테이블 위에 김이 모락모락 나는 세라믹 머그컵과 펼쳐진 노트북, 크루아상이 놓여 있는 장면을 자연스럽게 구성해줘. 배경은 부드럽게 흐려지고 책장이 살짝 보이게 해줘.";
		const res = assessBrief({ kind: "image", text: longText });
		expect(res.needsClarification).toBe(false);
		expect(res.cardMarkdown).toBe("");
	});

	test("respects saved FlowPrefs to suppress redundant questions", () => {
		const prefs: FlowPrefs = {
			defaultImageAspect: "1:1",
			defaultStyle: "editorial",
			defaultResolution: "2K",
		};
		const res = assessBrief({ kind: "image", text: "향수 병 하나 만들어줘", prefs });
		expect(res.needsClarification).toBe(false);
		expect(res.inferred.aspect).toBe("1:1");
		expect(res.inferred.style).toBe("editorial");
		expect(res.inferred.resolution).toBe("2K");
	});
});

describe("prompt compilers", () => {
	test("compileImagePrompt outputs structured Nano Banana 3 prompt and Korean summary", () => {
		const aspect: AspectRatio = "3:4";
		const style: ImageStyle = "editorial";
		const out: CompiledPrompt = compileImagePrompt({
			subject: "성수동 브런치 테이블 위 라떼 아트",
			aspect,
			style,
			lighting: "Warm afternoon window light",
			resolution: "2K",
			avoid: ["logos"],
		});
		expect(out.aspect).toBe("3:4");
		expect(out.resolution).toBe("2K");
		expect(out.style).toBe("editorial");
		expect(out.prompt).toContain("Subject: 성수동 브런치 테이블 위 라떼 아트.");
		expect(out.prompt).toContain("3:4");
		expect(out.prompt).toContain("Warm afternoon window light");
		expect(out.prompt).toContain("garbled or misspelled text");
		expect(out.prompt).toContain("logos");
		expect(out.koSummary).toContain("3:4");
		expect(out.koSummary).toContain("에디토리얼");
	});

	test("compileVideoPrompt builds 3-beat motion timeline, camera, and audio cues", () => {
		const camera: CameraMove = "tracking";
		const audio: AudioMode = "dialogue";
		const out = compileVideoPrompt({
			subject: "네온 비 오는 골목을 걷는 주인공",
			aspect: "9:16",
			camera,
			audio,
			durationSec: 8,
			dialogue: "오늘 밤은 여기서 시작해요.",
		});
		expect(out.aspect).toBe("9:16");
		expect(out.durationSec).toBe(8);
		expect(out.prompt).toContain("0-3s:");
		expect(out.prompt).toContain("3-6s:");
		expect(out.prompt).toContain("6-8s:");
		expect(out.prompt).toContain("tracking shot");
		expect(out.prompt).toContain("오늘 밤은 여기서 시작해요.");
		expect(out.koSummary).toContain("트래킹 샷");
		expect(out.koSummary).toContain("대사");
	});

	test("compileObjectEditPrompt preserves untouched elements and encodes regions", () => {
		const regions: FlowRegion[] = [
			{ label: "머그컵", bbox: [320, 410, 540, 710] },
			{ label: "받침", polygon: [[300, 700], [560, 700], [540, 760]] },
		];
		const edited = compileObjectEditPrompt({
			instruction: "머그컵만 투명 유리잔으로 변경",
			regions,
			originalPrompt: "Subject: Cafe table with ceramic mug.",
			preserveRest: true,
		});
		expect(edited.prompt).toContain("Modify ONLY the selected region(s)");
		expect(edited.prompt).toContain("머그컵");
		expect(edited.prompt).toContain("[320, 410, 540, 710]");
		expect(edited.prompt).toContain("(300,700)->(560,700)->(540,760)");
		expect(edited.prompt).toContain("Preservation Lock");
		expect(edited.prompt).toContain("Source Context Reference");
		expect(edited.koSummary).toContain("머그컵");
		expect(edited.koSummary).toContain("나머지 조명·구도·배경 유지");
	});

	test("softenPromptForRetry progressively softens sensitive phrasing across attempts 1 and 2", () => {
		const raw = "Subject: A celebrity holding a bloody sword in a brutal Nike battlefield scene.";
		const first = softenPromptForRetry(raw, 1, "image", "safety policy violation");
		const second = softenPromptForRetry(raw, 2, "image", "safety policy violation");

		expect(first.length).toBeGreaterThan(0);
		expect(second.length).toBeGreaterThan(0);
		expect(first).not.toBe(raw);
		expect(second).not.toBe(raw);
		expect(second).not.toBe(first);

		expect(first).not.toMatch(/\b(bloody|sword|brutal|celebrity|nike|battlefield)\b/i);
		expect(first).toContain("Safe editorial and artistic visual depiction, PG-rated, fictional original characters and generic unbranded objects.");

		expect(second).not.toMatch(/\b(bloody|sword|brutal|celebrity|nike|battlefield)\b/i);
		expect(second).toContain("Calm, family-friendly");
		expect(second).toContain("Strictly PG-rated");

		const benign = "Warm sunlight on a ceramic teacup";
		expect(softenPromptForRetry(benign, 1, "video")).not.toBe(benign);
		expect(softenPromptForRetry(benign, 2, "video")).toContain("video depicting");
	});

	test("compileTransformPrompt compiles move_resize, move_resize + instruction, and delete prompts", () => {
		const transform: FlowTransform = {
			objectName: "Teapot",
			srcBbox: [400, 400, 600, 600],
			dstBbox: [200, 350, 450, 600],
			scale: 1.25,
			dx: -175,
			dy: -25,
		};
		const moveOnly = compileTransformPrompt({
			transform,
			action: "move_resize",
			originalPrompt: "Subject: Cozy tea table with ceramic teapot.",
		});
		expect(moveOnly.prompt).toContain("Teapot");
		expect(moveOnly.prompt).toContain("[400, 400, 600, 600]");
		expect(moveOnly.prompt).toContain("[200, 350, 450, 600]");
		expect(moveOnly.prompt).toContain("scale 1.25x");
		expect(moveOnly.prompt).toContain("dx=-175, dy=-25");
		expect(moveOnly.prompt).toContain("Preservation Lock");
		expect(moveOnly.koSummary).toBe("객체 이동·크기 조절: Teapot (배율 1.25x)");

		const moveWithInstruction = compileTransformPrompt({
			transform,
			action: "move_resize",
			instruction: "무광 청자 질감으로 변경",
		});
		expect(moveWithInstruction.prompt).toContain("Additional Change: 무광 청자 질감으로 변경.");
		expect(moveWithInstruction.koSummary).toContain("객체 이동·크기 조절: Teapot (배율 1.25x)");
		expect(moveWithInstruction.koSummary).toContain("무광 청자 질감으로 변경");

		const delAction: FlowObjectAction = "delete";
		const deleted = compileTransformPrompt({
			action: delAction,
			objectName: "Teapot",
			transform: { objectName: "Teapot", srcBbox: [400, 400, 600, 600], dstBbox: [400, 400, 600, 600] },
		});
		expect(deleted.prompt).toContain("Remove ONLY the target object: Teapot");
		expect(deleted.prompt).toContain("Background Inpainting");
		expect(deleted.prompt).toContain("Preservation Lock");
		expect(deleted.koSummary).toBe("객체 삭제: Teapot");
	});
});

describe("runWithPolicyRetry", () => {
	test("retries once with softened prompt and succeeds on attempt 2 after policy_blocked", () => {
		const seenPrompts: string[] = [];
		const out = runWithPolicyRetry({
			initialPrompt: "Subject: Dramatic sword duel in neon rain.",
			kind: "image",
			runAttempt: (prompt, idx) => {
				seenPrompts.push(prompt);
				if (idx === 0) {
					return {
						exitCode: 4,
						result: { ok: false, reason: "policy_blocked", message: "Violates safety policy" },
					};
				}
				return {
					exitCode: 0,
					result: { ok: true, message: "generated" },
				};
			},
		});

		expect(out.result.ok).toBe(true);
		expect(out.exitCode).toBe(0);
		expect(out.attempts).toHaveLength(2);
		expect(seenPrompts).toHaveLength(2);
		expect(seenPrompts[1]).not.toBe(seenPrompts[0]);
		expect(out.finalPrompt).toBe(seenPrompts[1]);
	});

	test("exhausts after 2 retries (3 total attempts) on persistent policy_blocked", () => {
		const out = runWithPolicyRetry({
			initialPrompt: "Subject: Graphic violent explosion in downtown.",
			kind: "video",
			runAttempt: () => ({
				exitCode: 4,
				result: { ok: false, reason: "policy_blocked", message: "안전 필터에 의해 차단되었습니다." },
			}),
		});

		const attempts: PolicyRetryAttempt[] = out.attempts;
		expect(out.result.ok).toBe(false);
		expect(out.result.reason).toBe("policy_blocked");
		expect(attempts).toHaveLength(3);
		expect(new Set(attempts.map(a => a.prompt)).size).toBe(3);
		expect(attempts.map(a => a.attempt)).toEqual([1, 2, 3]);
	});

	test("does not retry on login_required, captcha_required, or timeout", () => {
		for (const reason of ["login_required", "captcha_required", "timeout"] as const) {
			let calls = 0;
			const out = runWithPolicyRetry({
				initialPrompt: "Subject: Calm harbor sunrise.",
				kind: "image",
				runAttempt: () => {
					calls++;
					return { exitCode: reason === "timeout" ? 1 : 3, result: { ok: false, reason } };
				},
			});
			expect(calls).toBe(1);
			expect(out.attempts).toHaveLength(1);
			expect(out.result.reason).toBe(reason);
		}
	});
});

describe("preferences and project/asset store", () => {
	test("loadPrefs and savePrefs persist atomically", () => {
		const dir = makeTempDir();
		expect(loadPrefs(dir)).toEqual({});
		const saved = savePrefs(dir, { defaultImageAspect: "9:16", defaultStyle: "3d", defaultResolution: "1K" });
		expect(saved.defaultImageAspect).toBe("9:16");
		expect(loadPrefs(dir)).toEqual(saved);
		const merged = savePrefs(dir, { defaultAudio: "music" });
		expect(merged).toEqual({
			defaultImageAspect: "9:16",
			defaultStyle: "3d",
			defaultResolution: "1K",
			defaultAudio: "music",
		});
	});

	test("store auto-versions assets, preserves parent lineage, and lists projects", () => {
		const dir = makeTempDir();
		const kind: MediaKind = "image";
		expect(flowRoot(dir)).toBe(join(dir, "flow"));
		expect(projectDir(dir, "proj-1")).toBe(join(dir, "flow", "projects", "proj-1"));

		const p1Path = nextAssetPath(dir, "proj-1", kind, 1);
		expect(p1Path).toBe(join(dir, "flow", "projects", "proj-1", "v1-image.png"));

		const v1: FlowAsset = recordAsset(
			dir,
			{ projectId: "proj-1", projectUrl: "https://flow.google.com/project/proj-1", title: "Cafe shoot" },
			{
				assetId: "asset-a",
				kind: "image",
				prompt: "prompt v1",
				editUrl: "https://flow.google.com/project/proj-1/edit/asset-a",
				localPath: p1Path,
				createdAt: "2026-12-13T08:00:00.000Z",
			},
		);
		expect(v1.version).toBe(1);

		const p2Path = nextAssetPath(dir, "proj-1", "video", 2);
		expect(p2Path).toBe(join(dir, "flow", "projects", "proj-1", "v2-video.mp4"));

		const v2 = recordAsset(
			dir,
			{ projectId: "proj-1", projectUrl: "https://flow.google.com/project/proj-1" },
			{
				assetId: "asset-b",
				kind: "video",
				parentAssetId: "asset-a",
				prompt: "animate v2",
				editUrl: "https://flow.google.com/project/proj-1/edit/asset-b",
				localPath: p2Path,
				createdAt: "2026-12-13T08:05:00.000Z",
			},
		);
		expect(v2.version).toBe(2);
		expect(v2.parentAssetId).toBe("asset-a");

		recordAsset(
			dir,
			{ projectId: "proj-2", projectUrl: "https://flow.google.com/project/proj-2", title: "Older" },
			{
				assetId: "asset-z",
				kind: "image",
				prompt: "old",
				editUrl: "https://flow.google.com/project/proj-2/edit/asset-z",
				localPath: nextAssetPath(dir, "proj-2", "image", 1),
				createdAt: "2026-12-13T07:00:00.000Z",
			},
		);

		const fetched: FlowProject | null = getProject(dir, "proj-1");
		expect(fetched?.assets).toHaveLength(2);
		expect(fetched?.title).toBe("Cafe shoot");

		const all = listProjects(dir);
		expect(all.map(p => p.projectId)).toEqual(["proj-1", "proj-2"]);
	});

	test("recordAsset and updateAssetObjects persist detected objects atomically", () => {
		const dir = makeTempDir();
		const initialObjects: FlowDetectedObject[] = [
			{ name: "Teapot", bbox: [380, 420, 560, 680] },
			{ name: "Window", bbox: [600, 40, 960, 520] },
		];
		const v1 = recordAsset(
			dir,
			{ projectId: "proj-obj", projectUrl: "https://flow.google.com/project/proj-obj", title: "Tea Room" },
			{
				assetId: "asset-1",
				kind: "image",
				prompt: "tea table",
				editUrl: "https://flow.google.com/project/proj-obj/edit/asset-1",
				localPath: nextAssetPath(dir, "proj-obj", "image", 1),
				aspect: "16:9",
				objects: initialObjects,
			},
		);
		expect(v1.objects).toEqual(initialObjects);

		const refreshedObjects: FlowDetectedObject[] = [
			{ name: "Teapot", bbox: [220, 400, 445, 725] },
			{ name: "Stack of books", bbox: [620, 510, 810, 740] },
		];
		const updated = updateAssetObjects(dir, "proj-obj", { version: 1 }, refreshedObjects);
		expect(updated?.objects).toEqual(refreshedObjects);
		expect(getProject(dir, "proj-obj")?.assets[0]?.objects).toEqual(refreshedObjects);

		const byAsset = updateAssetObjects(dir, "proj-obj", { assetId: "asset-1" }, initialObjects);
		expect(byAsset?.objects).toEqual(initialObjects);
		expect(updateAssetObjects(dir, "missing-proj", { version: 1 }, initialObjects)).toBeNull();
		expect(updateAssetObjects(dir, "proj-obj", { version: 99 }, initialObjects)).toBeNull();
	});
});

describe("repl-scripts", () => {
	test("computeImageRectInCanvas computes letterbox, pillarbox, square, and fallback rects", () => {
		expect(computeImageRectInCanvas({ x: 100, y: 40, width: 931.2, height: 626 }, "16:9")).toEqual({
			x: 100,
			y: 91.1,
			width: 931.2,
			height: 523.8,
		});
		expect(computeImageRectInCanvas({ x: 0, y: 0, width: 931.2, height: 626 }, "9:16")).toEqual({
			x: 289.54,
			y: 0,
			width: 352.13,
			height: 626,
		});
		expect(computeImageRectInCanvas({ x: 10, y: 20, width: 800, height: 600 }, "1:1")).toEqual({
			x: 110,
			y: 20,
			width: 600,
			height: 600,
		});
		expect(computeImageRectInCanvas({ x: 10, y: 20, width: 800, height: 600 })).toEqual({
			x: 10,
			y: 20,
			width: 800,
			height: 600,
		});
		expect(computeImageRectInCanvas({ x: 10, y: 20, width: 800, height: 600 }, "invalid")).toEqual({
			x: 10,
			y: 20,
			width: 800,
			height: 600,
		});
	});
	test("mapNormPointToBox maps and clamps normalized 0..1000 points into canvas pixels", () => {
		const box = { x: 100, y: 50, width: 931, height: 626 };
		expect(mapNormPointToBox([0, 0], box)).toEqual({ x: 100, y: 50 });
		expect(mapNormPointToBox([1000, 1000], box)).toEqual({ x: 1031, y: 676 });
		expect(mapNormPointToBox([500, 250], box)).toEqual({ x: 565.5, y: 206.5 });
		expect(mapNormPointToBox([-40, 1500], box)).toEqual({ x: 100, y: 676 });
	});

	test("buildGenerateScript includes verified Flow selectors, auth/captcha bailout, and closeTab cleanup", () => {
		const script = buildGenerateScript({
			kind: "image",
			prompt: "Warm sunlit cafe table",
			aspect: "16:9",
			resolution: "2K",
			thinking: "high",
			count: 2,
			outputPath: "/tmp/out.png",
		});
		expect(script).toContain("https://flow.google.com/");
		expect(script).toContain("새 프로젝트|New project");
		expect(script).toContain("설정 트리거|Settings");
		expect(script).toContain("무엇을 만들고 싶으신가요|What would you like to create");
		expect(script).toContain("생성 시작|Generate|Create");
		expect(script).toContain("미디어 다운로드|Download");
		expect(script).toContain("login_required");
		expect(script).toContain("captcha_required");
		expect(script).toContain("detectPolicyRefusal");
		expect(script).toContain("collectTileSignatures");
		expect(script).toContain("policy_blocked");
		expect(script).toContain("FLOW_RESULT_JSON:");
		expect(script).toContain("finally");
		expect(script).toContain("await closeTab(tab)");

		const capped = buildGenerateScript({
			kind: "video",
			prompt: "Ocean waves",
			aspect: "16:9",
			count: 1,
			outputPath: "/tmp/out.mp4",
			timeoutMs: 240_000,
		});
		const cfgMatch = /const CFG = (\{[^\n]+\});/.exec(capped);
		expect(cfgMatch).not.toBeNull();
		const cfg = JSON.parse(cfgMatch![1]!) as { timeoutMs: number };
		expect(cfg.timeoutMs).toBeLessThanOrEqual(105_000);
	});

	test("buildEditScript handles image canvas edit, history N-th edit detection, policy check, and timeout cap", () => {
		const imgScript = buildEditScript({
			editUrl: "https://flow.google.com/project/p1/edit/a1",
			kind: "image",
			prompt: "Change mug to glass",
			region: { label: "mug", bbox: [300, 400, 500, 700] },
			outputPath: "/tmp/edit.png",
			timeoutMs: 200_000,
		});
		expect(imgScript).toContain("hasText: /수정|Edit/i");
		expect(imgScript).toContain("hasNotText: /완료|Done/i");
		expect(imgScript).toContain("fillFlowTextbox");
		expect(imgScript).toContain("{ force: true }");
		expect(imgScript).toContain("^선택$|^Select$");
		expect(imgScript).toContain("어떤 내용을 변경하려 하시나요|What would you like to change");
		expect(imgScript).not.toContain("const doneEditBtn =");
		expect(imgScript).toContain("detectPolicyRefusal");
		expect(imgScript).toContain("collectTileSignatures");
		expect(imgScript).toContain("collectHistoryCount");
		expect(imgScript).toContain("기록");
		expect(imgScript).toContain("History");
		expect(imgScript).toContain("policy_blocked");
		expect(imgScript).toContain("await closeTab(tab)");
		const cfgMatch = /const CFG = (\{[^\n]+\});/.exec(imgScript);
		expect(cfgMatch).not.toBeNull();
		expect((JSON.parse(cfgMatch![1]!) as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(105_000);

		const vidScript = buildEditScript({
			editUrl: "https://flow.google.com/project/p1/edit/v1",
			kind: "video",
			prompt: "Make the rain heavier",
			outputPath: "/tmp/edit.mp4",
		});
		expect(vidScript).toContain("이 동영상을 어떻게 수정할지 설명하세요|Describe how to edit this video");
		expect(vidScript).toContain("captcha_required");
	});

	test("buildAnimateScript checks tiles, policy refusal, timeout cap, and closes tab", () => {
		const script = buildAnimateScript({
			editUrl: "https://flow.google.com/project/p1/edit/a1",
			prompt: "Slow zoom into coffee steam",
			outputPath: "/tmp/anim.mp4",
			timeoutMs: 240_000,
		});
		expect(script).toContain("hasText: /애니메이션|Animate/i");
		expect(script).toContain("fillFlowTextbox");
		expect(script).toContain("{ force: true }");
		expect(script).toContain("미디어 다운로드|Download");
		expect(script).toContain("detectPolicyRefusal");
		expect(script).toContain("collectTileSignatures");
		expect(script).toContain("policy_blocked");
		expect(script).toContain("login_required");
		expect(script).toContain("await closeTab(tab)");
		const cfgMatch = /const CFG = (\{[^\n]+\});/.exec(script);
		expect(cfgMatch).not.toBeNull();
		expect((JSON.parse(cfgMatch![1]!) as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(105_000);
	});

	test("buildLoginScript uses opaque secret() handles with no plaintext credentials and handles CAPTCHA/MFA safely", () => {
		const script = buildLoginScript({
			emailSecretName: "email",
			passwordSecretName: "pw",
			timeoutMs: 180_000,
		});
		expect(script).toContain("secret(CFG.emailSecretName)");
		expect(script).toContain("secret(CFG.passwordSecretName)");
		expect(script).toContain("alreadySignedIn");
		expect(script).toContain("captcha_required");
		expect(script).toContain("mfa_required");
		expect(script).toContain("invalid_credentials");
		expect(script).toContain("keepTabOpen = true");
		expect(script).toContain("if (tab && !keepTabOpen)");
		expect(script).not.toContain("@gmail.com");
		expect(script).not.toMatch(/solve.*captcha|bypass.*captcha/i);
		const cfgMatch = /const CFG = (\{[^\n]+\});/.exec(script);
		expect(cfgMatch).not.toBeNull();
		expect((JSON.parse(cfgMatch![1]!) as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(105_000);
	});

	test("buildEditScript supports native move_resize transform and delete action, and buildInspectObjectsScript collects objects", () => {
		const moveScript = buildEditScript({
			editUrl: "https://flow.google.com/project/p1/edit/a1",
			kind: "image",
			prompt: "Move teapot",
			aspect: "16:9",
			transform: {
				objectName: "Teapot",
				srcBbox: [400, 400, 600, 600],
				dstBbox: [200, 350, 450, 600],
				scale: 1.25,
				dx: -175,
				dy: -25,
			},
			objectAction: "move_resize",
			hasUserInstruction: false,
			outputPath: "/tmp/moved.png",
		});
		expect(moveScript).toContain("replayObjectTransform");
		expect(moveScript).toContain("collectDetectedObjects");
		expect(moveScript).toContain("nwse-resize");
		expect(moveScript).toContain('aria-label*="이동"');
		expect(moveScript).toContain('button:not([aria-label="수정 완료"])');
		expect(moveScript).toContain("transformApplied");

		const delScript = buildEditScript({
			editUrl: "https://flow.google.com/project/p1/edit/a1",
			kind: "image",
			prompt: "Delete teapot",
			aspect: "16:9",
			transform: {
				objectName: "Teapot",
				srcBbox: [400, 400, 600, 600],
				dstBbox: [400, 400, 600, 600],
			},
			objectAction: "delete",
			hasUserInstruction: false,
			outputPath: "/tmp/deleted.png",
		});
		expect(delScript).toContain('button[aria-label="삭제"], button[aria-label="Delete" i]');
		expect(delScript).toContain('"objectAction":"delete"');

		const inspectScript = buildInspectObjectsScript({
			editUrl: "https://flow.google.com/project/p1/edit/a1",
			aspect: "16:9",
			timeoutMs: 90_000,
		});
		expect(inspectScript).toContain("detectFlowGate");
		expect(inspectScript).toContain("collectDetectedObjects");
		expect(inspectScript).toContain("emitResult({ ok: true, objects, url: tab.url() })");
		expect(inspectScript).toContain("await closeTab(tab)");
	});

	test("all generated REPL scripts parse cleanly as valid async JavaScript", () => {
		const scripts = [
			buildGenerateScript({
				kind: "image",
				prompt: "Tea table",
				aspect: "16:9",
				count: 1,
				outputPath: "/tmp/g.png",
			}),
			buildEditScript({
				editUrl: "https://flow.google.com/project/p1/edit/a1",
				kind: "image",
				prompt: "Change teapot color",
				region: { label: "Teapot", bbox: [300, 400, 500, 600] },
				aspect: "16:9",
				outputPath: "/tmp/e1.png",
			}),
			buildEditScript({
				editUrl: "https://flow.google.com/project/p1/edit/a1",
				kind: "image",
				prompt: "Move teapot",
				aspect: "16:9",
				transform: { objectName: "Teapot", srcBbox: [400, 400, 600, 600], dstBbox: [200, 350, 450, 600] },
				objectAction: "move_resize",
				hasUserInstruction: true,
				outputPath: "/tmp/e2.png",
			}),
			buildEditScript({
				editUrl: "https://flow.google.com/project/p1/edit/a1",
				kind: "image",
				prompt: "Delete teapot",
				aspect: "16:9",
				transform: { objectName: "Teapot", srcBbox: [400, 400, 600, 600], dstBbox: [400, 400, 600, 600] },
				objectAction: "delete",
				outputPath: "/tmp/e3.png",
			}),
			buildEditScript({
				editUrl: "https://flow.google.com/project/p1/edit/v1",
				kind: "video",
				prompt: "Add rain",
				outputPath: "/tmp/e4.mp4",
			}),
			buildAnimateScript({
				editUrl: "https://flow.google.com/project/p1/edit/a1",
				prompt: "Slow zoom",
				outputPath: "/tmp/a.mp4",
			}),
			buildLoginScript({ emailSecretName: "email", passwordSecretName: "pw" }),
			buildInspectObjectsScript({ editUrl: "https://flow.google.com/project/p1/edit/a1", aspect: "16:9" }),
		];
		for (const script of scripts) {
			expect(() => new Function(`return (async () => {\n${script}\n});`)).not.toThrow();
		}
	});
});

describe("CLI smoke tests", () => {
	const cliPath = join(import.meta.dir, "..", "bin", "flow.ts");

	test("brief --kind image --json returns clarification card for vague input", () => {
		const dir = makeTempDir();
		const proc = Bun.spawnSync(
			["bun", cliPath, "brief", "--kind", "image", "--text", "카페 이미지 만들어줘", "--data-dir", dir, "--json"],
			{
				stdout: "pipe",
				stderr: "pipe",
				timeout: 15_000,
				env: { ...process.env, DOTZ_DIR: dir },
			},
		);
		expect(proc.exitCode).toBe(0);
		const parsed = JSON.parse(Buffer.from(proc.stdout).toString("utf8")) as {
			assessment: BriefAssessment;
			compiled: CompiledPrompt;
		};
		expect(parsed.assessment.needsClarification).toBe(true);
		expect(parsed.assessment.cardMarkdown).toContain("결정:");
		expect(parsed.compiled.prompt).toContain("카페 이미지 만들어줘");
	});

	test("projects and prefs CLI round-trip against isolated temp data dir", () => {
		const dir = makeTempDir();
		const setProc = Bun.spawnSync(
			["bun", cliPath, "prefs", "set", "--aspect", "9:16", "--style", "minimal", "--data-dir", dir],
			{
				stdout: "pipe",
				stderr: "pipe",
				timeout: 15_000,
				env: { ...process.env, DOTZ_DIR: dir },
			},
		);
		expect(setProc.exitCode).toBe(0);
		const prefsOut = JSON.parse(Buffer.from(setProc.stdout).toString("utf8")) as FlowPrefs;
		expect(prefsOut.defaultImageAspect).toBe("9:16");
		expect(prefsOut.defaultStyle).toBe("minimal");

		const projProc = Bun.spawnSync(["bun", cliPath, "projects", "--data-dir", dir, "--json"], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
			env: { ...process.env, DOTZ_DIR: dir },
		});
		expect(projProc.exitCode).toBe(0);
		const projOut = JSON.parse(Buffer.from(projProc.stdout).toString("utf8")) as { projects: FlowProject[] };
		expect(projOut.projects).toEqual([]);
	});

	test("help lists login and inspect commands and login --stdin-json validates missing credentials without echoing input", () => {
		const helpProc = Bun.spawnSync(["bun", cliPath, "--help"], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
		});
		expect(helpProc.exitCode).toBe(0);
		const helpText = Buffer.from(helpProc.stdout).toString("utf8");
		expect(helpText).toContain("login");
		expect(helpText).toContain("inspect");
		expect(helpText).toContain("--move");
		expect(helpText).toContain("--delete-object");
		expect(helpText).toContain("plugin");
		expect(helpText).toContain("postprocess");
		expect(helpText.toLowerCase()).not.toContain("finalize");
		expect(helpText.toLowerCase()).not.toContain("logo");

		const sentinel = "SUPER_SECRET_PASSWORD_999";
		const loginProc = Bun.spawnSync(["bun", cliPath, "login", "--stdin-json"], {
			stdin: Buffer.from(JSON.stringify({ password: sentinel })),
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
		});
		expect(loginProc.exitCode).toBe(1);
		const combined = Buffer.from(loginProc.stdout).toString("utf8") + Buffer.from(loginProc.stderr).toString("utf8");
		expect(combined).not.toContain(sentinel);
	});
});

function crc32(buf: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		crc ^= buf[i]!;
		for (let j = 0; j < 8; j++) {
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries: Array<{ name: string; content: string }>): Uint8Array {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, "utf8");
		const dataBuf = Buffer.from(entry.content, "utf8");
		const sum = crc32(dataBuf);

		const localHeader = Buffer.alloc(30);
		localHeader.writeUInt32LE(0x04034b50, 0);
		localHeader.writeUInt16LE(20, 4);
		localHeader.writeUInt16LE(0, 6);
		localHeader.writeUInt16LE(0, 8);
		localHeader.writeUInt16LE(0, 10);
		localHeader.writeUInt16LE(0, 12);
		localHeader.writeUInt32LE(sum, 14);
		localHeader.writeUInt32LE(dataBuf.length, 18);
		localHeader.writeUInt32LE(dataBuf.length, 22);
		localHeader.writeUInt16LE(nameBuf.length, 26);
		localHeader.writeUInt16LE(0, 28);
		localParts.push(localHeader, nameBuf, dataBuf);

		const centralHeader = Buffer.alloc(46);
		centralHeader.writeUInt32LE(0x02014b50, 0);
		centralHeader.writeUInt16LE(20, 4);
		centralHeader.writeUInt16LE(20, 6);
		centralHeader.writeUInt16LE(0, 8);
		centralHeader.writeUInt16LE(0, 10);
		centralHeader.writeUInt16LE(0, 12);
		centralHeader.writeUInt16LE(0, 14);
		centralHeader.writeUInt32LE(sum, 16);
		centralHeader.writeUInt32LE(dataBuf.length, 20);
		centralHeader.writeUInt32LE(dataBuf.length, 24);
		centralHeader.writeUInt16LE(nameBuf.length, 28);
		centralHeader.writeUInt16LE(0, 30);
		centralHeader.writeUInt16LE(0, 32);
		centralHeader.writeUInt16LE(0, 34);
		centralHeader.writeUInt16LE(0, 36);
		centralHeader.writeUInt32LE(0, 38);
		centralHeader.writeUInt32LE(offset, 42);
		centralParts.push(centralHeader, nameBuf);

		offset += localHeader.length + nameBuf.length + dataBuf.length;
	}

	const centralBuf = Buffer.concat(centralParts);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);

	return Buffer.concat([...localParts, centralBuf, eocd]);
}

function createZipPluginArchive(
	workDir: string,
	archiveName: string,
	manifest: Record<string, unknown> & { entry: string },
	entrySource: string,
	wrapperDir?: string,
): string {
	const srcRoot = join(workDir, "src");
	const pluginDir = wrapperDir ? join(srcRoot, wrapperDir) : srcRoot;
	mkdirSync(pluginDir, { recursive: true });
	writeFileSync(join(pluginDir, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	writeFileSync(join(pluginDir, manifest.entry), entrySource, "utf8");
	const zipPath = join(workDir, archiveName);
	const proc = Bun.spawnSync(["zip", "-q", "-r", zipPath, "."], {
		cwd: srcRoot,
		stdout: "pipe",
		stderr: "pipe",
		timeout: 15_000,
	});
	expect(proc.exitCode).toBe(0);
	return zipPath;
}

describe("postprocess plugins", () => {
	const cliPath = join(import.meta.dir, "..", "bin", "flow.ts");

	test("deliveredAssetPath prefixes pluginId inside projectDir and recordDeliveredVariant updates per plugin", () => {
		const dir = makeTempDir();
		const src = join(dir, "flow", "projects", "p1", "v3-image.jpg");
		expect(deliveredAssetPath(dir, "p1", "color-grade", src)).toBe(
			join(dir, "flow", "projects", "p1", "color-grade-v3-image.jpg"),
		);

		const project = { projectId: "p1", projectUrl: "u", title: "t" };
		recordAsset(dir, project, {
			assetId: "a1",
			kind: "image",
			version: 1,
			prompt: "p",
			editUrl: "e",
			localPath: "/x/v1-image.jpg",
		});
		recordAsset(dir, project, {
			assetId: "a1",
			kind: "video",
			version: 2,
			prompt: "p",
			editUrl: "e",
			localPath: "/x/v2-video.mp4",
		});

		const v1: FlowDeliveredVariant = {
			pluginId: "color-grade",
			localPath: "/x/color-grade-v2-video.mp4",
			meta: { lut: "warm" },
			createdAt: "2026-12-13T00:00:00.000Z",
		};
		const updated = recordDeliveredVariant(dir, "p1", { version: 2 }, v1);
		expect(updated?.version).toBe(2);
		expect(updated?.delivered).toHaveLength(1);
		expect(updated?.delivered?.[0]?.localPath).toBe("/x/color-grade-v2-video.mp4");

		const v1Replaced: FlowDeliveredVariant = {
			pluginId: "color-grade",
			localPath: "/x/color-grade-v2-video-new.mp4",
			meta: { lut: "cool" },
			createdAt: "2026-12-13T01:00:00.000Z",
		};
		recordDeliveredVariant(dir, "p1", { version: 2 }, v1Replaced);

		const stored = getProject(dir, "p1");
		expect(stored?.assets[0]?.delivered).toBeUndefined();
		expect(stored?.assets[1]?.delivered).toHaveLength(1);
		expect(stored?.assets[1]?.delivered?.[0]?.meta).toEqual({ lut: "cool" });
	});

	test("installs valid .zip plugin archive and supports lifecycle operations", () => {
		const dataDir = makeTempDir();
		const workDir = makeTempDir();
		const manifest = {
			schemaVersion: PLUGIN_SCHEMA_VERSION,
			id: "warm-lut",
			name: "Warm Film LUT",
			version: "1.0.0",
			category: "postprocess" as FlowPluginCategory,
			usedIn: ["Flow 스튜디오"],
			description: "Adds warm color metadata",
			kinds: ["image", "video"] as ("image" | "video")[],
			trigger: "manual" as FlowPluginTrigger,
			entry: "run.ts",
			runtime: "bun" as const,
			autoDeliver: false,
			config: { strength: 0.7 },
		} satisfies FlowPluginManifest;
		const zipPath = createZipPluginArchive(
			workDir,
			"warm-lut.zip",
			manifest,
			"console.log(JSON.stringify({ ok: true }));\n",
			"warm-lut-pkg",
		);

		const installed: InstalledFlowPlugin = installPluginArchive(dataDir, zipPath);
		expect(installed.id).toBe("warm-lut");
		expect(installed.enabled).toBe(true);
		expect(installed.installDir).toBe(join(pluginsRoot(dataDir), "warm-lut"));
		expect(existsSync(pluginsRegistryPath(dataDir))).toBe(true);
		expect(listPlugins(dataDir)).toHaveLength(1);
		expect(getPlugin(dataDir, "warm-lut")?.version).toBe("1.0.0");

		const configured = configurePlugin(dataDir, "warm-lut", { strength: 0.9, preset: "sunset" });
		expect(configured.config).toEqual({ strength: 0.9, preset: "sunset" });

		const disabled = setPluginEnabled(dataDir, "warm-lut", false);
		expect(disabled.enabled).toBe(false);

		const upgradedZip = createZipPluginArchive(
			makeTempDir(),
			"warm-lut-v2.zip",
			{ ...manifest, version: "1.1.0", config: { strength: 0.5, extra: true } },
			"console.log(JSON.stringify({ ok: true }));\n",
		);
		const reinstalled = installPluginArchive(dataDir, upgradedZip);
		expect(reinstalled.version).toBe("1.1.0");
		expect(reinstalled.enabled).toBe(false);
		expect(reinstalled.config).toEqual({ strength: 0.9, preset: "sunset", extra: true });

		expect(removePlugin(dataDir, "warm-lut")).toBe(true);
		expect(removePlugin(dataDir, "warm-lut")).toBe(false);
		expect(listPlugins(dataDir)).toEqual([]);
		expect(existsSync(join(pluginsRoot(dataDir), "warm-lut"))).toBe(false);
	});

	test("rejects zip-slip traversal archive cleanly without writing outside plugins directory", () => {
		const dataDir = makeTempDir();
		const workDir = makeTempDir();
		const maliciousZip = join(workDir, "evil.zip");
		const zipBytes = buildStoredZip([
			{ name: "../evil.txt", content: "pwned" },
			{
				name: "plugin.json",
				content: JSON.stringify({
					id: "evil",
					name: "Evil",
					version: "1.0.0",
					kinds: ["image"],
					entry: "run.ts",
				}),
			},
			{ name: "run.ts", content: "console.log('{}');" },
		]);
		writeFileSync(maliciousZip, zipBytes);

		expect(() => installPluginArchive(dataDir, maliciousZip)).toThrow(/Unsafe archive entry/i);
		expect(existsSync(join(flowRoot(dataDir), "evil.txt"))).toBe(false);
		expect(existsSync(join(dataDir, "evil.txt"))).toBe(false);
		expect(listPlugins(dataDir)).toEqual([]);
		if (existsSync(pluginsRoot(dataDir))) {
			expect(readdirSync(pluginsRoot(dataDir))).toEqual([]);
		}
	});

	test("runs postprocess plugin via API and CLI end-to-end and records delivered variant", () => {
		const dataDir = makeTempDir();
		const workDir = makeTempDir();
		const script = [
			'import { readFileSync, writeFileSync } from "node:fs";',
			'const req = JSON.parse(readFileSync(0, "utf8"));',
			'const src = readFileSync(req.sourcePath, "utf8");',
			'const tag = String(req.config?.tag ?? "graded");',
			'writeFileSync(req.outputPath, `${src}:${tag}`, "utf8");',
			'console.log(JSON.stringify({ ok: true, outputPath: req.outputPath, meta: { tag, kind: req.kind } }));',
			"",
		].join("\n");
		const zipPath = createZipPluginArchive(
			workDir,
			"tagger.zip",
			{
				id: "tagger",
				name: "Asset Tagger",
				version: "1.0.0",
				kinds: ["image"],
				entry: "run.ts",
				runtime: "bun",
				config: { tag: "v1" },
			},
			script,
		);

		const projId = "proj-pp";
		const srcPath = nextAssetPath(dataDir, projId, "image", 1, "png");
		mkdirSync(projectDir(dataDir, projId), { recursive: true });
		writeFileSync(srcPath, "IMG_DATA", "utf8");
		recordAsset(
			dataDir,
			{ projectId: projId, projectUrl: "https://flow.google.com/project/proj-pp", title: "Postprocess Test" },
			{
				assetId: "asset-pp-1",
				kind: "image",
				version: 1,
				prompt: "test prompt",
				editUrl: "https://flow.google.com/project/proj-pp/edit/asset-pp-1",
				localPath: srcPath,
				aspect: "16:9",
				resolution: "2K",
			},
		);

		const emptyProc = Bun.spawnSync(["bun", cliPath, "postprocess", "--data-dir", dataDir, "--project", projId], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
		});
		expect(emptyProc.exitCode).toBe(0);
		expect(Buffer.from(emptyProc.stdout).toString("utf8")).toContain("활성 후처리 플러그인이 없습니다");

		const installProc = Bun.spawnSync(["bun", cliPath, "plugin", "install", zipPath, "--data-dir", dataDir, "--json"], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
		});
		expect(installProc.exitCode).toBe(0);
		const installOut = JSON.parse(Buffer.from(installProc.stdout).toString("utf8")) as {
			ok: boolean;
			plugin: InstalledFlowPlugin;
		};
		expect(installOut.ok).toBe(true);
		expect(installOut.plugin.id).toBe("tagger");

		const cfgProc = Bun.spawnSync(
			["bun", cliPath, "plugin", "config", "tagger", "--set", '{"tag":"cinema"}', "--data-dir", dataDir, "--json"],
			{ stdout: "pipe", stderr: "pipe", timeout: 15_000 },
		);
		expect(cfgProc.exitCode).toBe(0);

		const ppProc = Bun.spawnSync(
			["bun", cliPath, "postprocess", "--data-dir", dataDir, "--project", projId, "--json"],
			{ stdout: "pipe", stderr: "pipe", timeout: 15_000 },
		);
		expect(ppProc.exitCode).toBe(0);
		const ppStdout = Buffer.from(ppProc.stdout).toString("utf8");
		const expectedOut = deliveredAssetPath(dataDir, projId, "tagger", srcPath);
		expect(ppStdout).toContain(`[file] ${expectedOut}`);
		expect(existsSync(expectedOut)).toBe(true);
		expect(readFileSync(expectedOut, "utf8")).toBe("IMG_DATA:cinema");

		const stored = getProject(dataDir, projId);
		expect(stored?.assets[0]?.delivered).toHaveLength(1);
		expect(stored?.assets[0]?.delivered?.[0]?.pluginId).toBe("tagger");
		expect(stored?.assets[0]?.delivered?.[0]?.localPath).toBe(expectedOut);
		expect(stored?.assets[0]?.delivered?.[0]?.meta).toEqual({ tag: "cinema", kind: "image" });

		const directInput: PostprocessPluginInput = {
			dataDir,
			pluginId: "tagger",
			sourcePath: srcPath,
			outputPath: expectedOut,
			kind: "image",
			projectId: projId,
			assetId: "asset-pp-1",
			version: 1,
			configOverride: { tag: "direct" },
		};
		const directRes: PostprocessPluginResult = runPostprocessPlugin(directInput);
		expect(directRes.ok).toBe(true);
		if (directRes.ok) {
			expect(readFileSync(directRes.localPath, "utf8")).toBe("IMG_DATA:direct");
		}
	});

	test("rejects plugin outputPath escaping expected project directory", () => {
		const dataDir = makeTempDir();
		const workDir = makeTempDir();
		const outsideFile = join(workDir, "escaped.png");
		writeFileSync(outsideFile, "OUTSIDE", "utf8");
		const escapeScript = [
			'import { readFileSync } from "node:fs";',
			'const req = JSON.parse(readFileSync(0, "utf8"));',
			`console.log(JSON.stringify({ ok: true, outputPath: ${JSON.stringify(outsideFile)} }));`,
			"",
		].join("\n");
		const zipPath = createZipPluginArchive(
			workDir,
			"escaper.zip",
			{
				id: "escaper",
				name: "Escaper",
				version: "1.0.0",
				kinds: ["image"],
				entry: "run.ts",
			},
			escapeScript,
		);
		installPluginArchive(dataDir, zipPath);

		const projId = "proj-esc";
		const srcPath = nextAssetPath(dataDir, projId, "image", 1, "png");
		mkdirSync(projectDir(dataDir, projId), { recursive: true });
		writeFileSync(srcPath, "IMG", "utf8");

		const res = runPostprocessPlugin({
			dataDir,
			pluginId: "escaper",
			sourcePath: srcPath,
			outputPath: deliveredAssetPath(dataDir, projId, "escaper", srcPath),
			kind: "image",
			projectId: projId,
			assetId: "a1",
			version: 1,
		});
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain("escapes target directory");
		}
	});

	test("createLocalPlugin writes schemaVersion 1 plugin.json and runnable starter script", () => {
		const dataDir = makeTempDir();
		const spec: CreateLocalPluginSpec = {
			id: "social-crop",
			name: "소셜 비율 크롭",
			summary: "에셋을 소셜 미디어 비율에 맞게 정리해요",
			description: "생성된 에셋을 복사하고 메타데이터를 기록하는 스타터 플러그인입니다.",
			usedIn: ["Flow 스튜디오", "소셜 배포"],
			kinds: ["image"],
			category: "export",
			trigger: "auto",
			tags: ["crop", "social"],
		};
		const created = createLocalPlugin(dataDir, spec);
		expect(created.schemaVersion).toBe(PLUGIN_SCHEMA_VERSION);
		expect(created.id).toBe("social-crop");
		expect(created.category).toBe("export");
		expect(created.trigger).toBe("auto");
		expect(created.autoDeliver).toBe(true);
		expect(created.author).toBe("dotz");
		expect(created.usedIn).toEqual(["Flow 스튜디오", "소셜 배포"]);
		expect(created.tags).toEqual(["crop", "social"]);
		expect(created.enabled).toBe(true);

		const onDisk = JSON.parse(readFileSync(join(created.installDir, "plugin.json"), "utf8")) as FlowPluginManifest;
		expect(onDisk.schemaVersion).toBe(1);
		expect(onDisk.summary).toBe(spec.summary);
		expect(onDisk.usedIn).toEqual(["Flow 스튜디오", "소셜 배포"]);

		expect(() => createLocalPlugin(dataDir, spec)).toThrow(/already exists/i);
		const overwritten = createLocalPlugin(dataDir, { ...spec, version: "1.2.0", overwrite: true });
		expect(overwritten.version).toBe("1.2.0");

		const projId = "proj-starter";
		const srcPath = nextAssetPath(dataDir, projId, "image", 1, "png");
		mkdirSync(projectDir(dataDir, projId), { recursive: true });
		writeFileSync(srcPath, "STARTER_IMG", "utf8");
		const outPath = deliveredAssetPath(dataDir, projId, "social-crop", srcPath);

		const runRes = runPostprocessPlugin({
			dataDir,
			pluginId: "social-crop",
			sourcePath: srcPath,
			outputPath: outPath,
			kind: "image",
			projectId: projId,
			assetId: "a-starter",
			version: 1,
		});
		expect(runRes.ok).toBe(true);
		if (runRes.ok) {
			expect(readFileSync(runRes.localPath, "utf8")).toBe("STARTER_IMG");
			expect(runRes.meta).toEqual({ pluginId: "social-crop", schemaVersion: 1 });
		}
	});

	test("plugin create CLI scaffolds and registers standardized schemaVersion 1 plugin", () => {
		const dataDir = makeTempDir();
		const proc = Bun.spawnSync(
			[
				"bun",
				cliPath,
				"plugin",
				"create",
				"--data-dir",
				dataDir,
				"--id",
				"warm-preset",
				"--name",
				"웜 필름 프리셋",
				"--summary",
				"따뜻한 색감 프리셋 적용",
				"--description",
				"이미지와 영상에 필름 톤 프리셋을 적용합니다.",
				"--used-in",
				"Flow 스튜디오,영상 제작",
				"--kinds",
				"image,video",
				"--category",
				"postprocess",
				"--trigger",
				"manual",
				"--tags",
				"lut,warm",
				"--author",
				"dotz",
				"--entry",
				"run.ts",
				"--runtime",
				"bun",
				"--json",
			],
			{ stdout: "pipe", stderr: "pipe", timeout: 15_000 },
		);
		expect(proc.exitCode).toBe(0);
		const out = JSON.parse(Buffer.from(proc.stdout).toString("utf8")) as {
			ok: boolean;
			plugin: InstalledFlowPlugin;
		};
		expect(out.ok).toBe(true);
		expect(out.plugin.schemaVersion).toBe(1);
		expect(out.plugin.id).toBe("warm-preset");
		expect(out.plugin.usedIn).toEqual(["Flow 스튜디오", "영상 제작"]);
		expect(out.plugin.category).toBe("postprocess");
		expect(out.plugin.trigger).toBe("manual");
		expect(out.plugin.autoDeliver).toBe(false);
		expect(out.plugin.tags).toEqual(["lut", "warm"]);
		expect(getPlugin(dataDir, "warm-preset")?.summary).toBe("따뜻한 색감 프리셋 적용");
	});

	test("normalizes legacy plugin.json to schemaVersion 1 with plugin.original.json backup without breaking execution", () => {
		const dataDir = makeTempDir();
		const workDir = makeTempDir();
		const originalScript = [
			'import { readFileSync, writeFileSync } from "node:fs";',
			'const req = JSON.parse(readFileSync(0, "utf8"));',
			'writeFileSync(req.outputPath, `${readFileSync(req.sourcePath, "utf8")}:legacy`, "utf8");',
			'console.log(JSON.stringify({ ok: true, outputPath: req.outputPath, meta: { legacy: true } }));',
			"",
		].join("\n");
		const legacyManifest = {
			id: "legacy-grade",
			name: "Legacy Grade",
			version: "0.9.0",
			description: "First line summary\nSecond line details",
			kinds: ["image"],
			entry: "run.ts",
		};
		const zipPath = createZipPluginArchive(workDir, "legacy-grade.zip", legacyManifest, originalScript);

		const installed = installPluginArchive(dataDir, zipPath);
		expect(installed.schemaVersion).toBe(1);
		expect(installed.category).toBe("postprocess");
		expect(installed.usedIn).toEqual(["Flow 스튜디오"]);
		expect(installed.trigger).toBe("manual");
		expect(installed.autoDeliver).toBe(false);
		expect(installed.summary).toBe("First line summary");
		expect(installed.author).toBe("external");
		expect(installed.convertedFrom).toBe("legacy-plugin-json");

		const backupPath = join(installed.installDir, "plugin.original.json");
		expect(existsSync(backupPath)).toBe(true);
		const backupJson = JSON.parse(readFileSync(backupPath, "utf8")) as Record<string, unknown>;
		expect(backupJson.schemaVersion).toBeUndefined();
		expect(backupJson.id).toBe("legacy-grade");

		const convertedJson = JSON.parse(
			readFileSync(join(installed.installDir, "plugin.json"), "utf8"),
		) as FlowPluginManifest;
		expect(convertedJson.schemaVersion).toBe(1);
		expect(convertedJson.convertedFrom).toBe("legacy-plugin-json");
		expect(readFileSync(join(installed.installDir, "run.ts"), "utf8")).toBe(originalScript);

		const projId = "proj-legacy";
		const srcPath = nextAssetPath(dataDir, projId, "image", 1, "png");
		mkdirSync(projectDir(dataDir, projId), { recursive: true });
		writeFileSync(srcPath, "RAW", "utf8");
		const res = runPostprocessPlugin({
			dataDir,
			pluginId: "legacy-grade",
			sourcePath: srcPath,
			outputPath: deliveredAssetPath(dataDir, projId, "legacy-grade", srcPath),
			kind: "image",
			projectId: projId,
			assetId: "a-leg",
			version: 1,
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(readFileSync(res.localPath, "utf8")).toBe("RAW:legacy");
		}

		const futureZip = createZipPluginArchive(
			makeTempDir(),
			"future.zip",
			{ ...legacyManifest, id: "future-plug", schemaVersion: 99 },
			originalScript,
		);
		expect(() => installPluginArchive(dataDir, futureZip)).toThrow(/Unsupported plugin\.json schemaVersion/i);
	});

	test("converts external archive with package.json + README.md + index.ts non-destructively and executes cleanly", () => {
		const dataDir = makeTempDir();
		const workDir = makeTempDir();
		const srcRoot = join(workDir, "pkg-src", "cool-filter-repo");
		mkdirSync(srcRoot, { recursive: true });

		const indexScript = [
			'import { readFileSync, writeFileSync } from "node:fs";',
			'const req = JSON.parse(readFileSync(0, "utf8"));',
			'writeFileSync(req.outputPath, `${readFileSync(req.sourcePath, "utf8")}:pkg-ext`, "utf8");',
			'console.log(JSON.stringify({ ok: true, outputPath: req.outputPath, meta: { ext: "pkg" } }));',
			"",
		].join("\n");
		writeFileSync(
			join(srcRoot, "package.json"),
			`${JSON.stringify(
				{
					name: "@acme/Cool_Filter",
					version: "2.1.0",
					description: "Applies external cool cinema tone to assets",
					main: "index.ts",
					author: { name: "Acme Labs" },
					keywords: ["filter", "cinema"],
				},
				null,
				2,
			)}\n`,
			"utf8",
		);
		writeFileSync(join(srcRoot, "README.md"), "# Cool Filter\n\nExternal cool tone filter for Flow.\n", "utf8");
		writeFileSync(join(srcRoot, "index.ts"), indexScript, "utf8");

		const zipPath = join(workDir, "cool-filter.zip");
		const zipProc = Bun.spawnSync(["zip", "-q", "-r", zipPath, "."], {
			cwd: join(workDir, "pkg-src"),
			stdout: "pipe",
			stderr: "pipe",
			timeout: 15_000,
		});
		expect(zipProc.exitCode).toBe(0);

		const installed = installPluginArchive(dataDir, zipPath);
		expect(installed.schemaVersion).toBe(1);
		expect(installed.id).toBe("cool_filter");
		expect(installed.name).toBe("@acme/Cool_Filter");
		expect(installed.version).toBe("2.1.0");
		expect(installed.entry).toBe("index.ts");
		expect(installed.runtime).toBe("bun");
		expect(installed.kinds).toEqual(["image", "video"]);
		expect(installed.category).toBe("postprocess");
		expect(installed.usedIn).toEqual(["Flow 스튜디오"]);
		expect(installed.trigger).toBe("manual");
		expect(installed.author).toBe("Acme Labs");
		expect(installed.tags).toEqual(["filter", "cinema"]);
		expect(installed.convertedFrom).toBe("package-json");
		expect(readFileSync(join(installed.installDir, "index.ts"), "utf8")).toBe(indexScript);
		expect(existsSync(join(installed.installDir, "plugin.json"))).toBe(true);

		const projId = "proj-ext";
		const srcPath = nextAssetPath(dataDir, projId, "image", 1, "png");
		mkdirSync(projectDir(dataDir, projId), { recursive: true });
		writeFileSync(srcPath, "IMG", "utf8");
		const res = runPostprocessPlugin({
			dataDir,
			pluginId: installed.id,
			sourcePath: srcPath,
			outputPath: deliveredAssetPath(dataDir, projId, installed.id, srcPath),
			kind: "image",
			projectId: projId,
			assetId: "a-ext",
			version: 1,
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(readFileSync(res.localPath, "utf8")).toBe("IMG:pkg-ext");
			expect(res.meta).toEqual({ ext: "pkg" });
		}

		const noEntryZip = join(workDir, "no-entry.zip");
		writeFileSync(noEntryZip, buildStoredZip([{ name: "notes.txt", content: "just text" }]));
		expect(() => installPluginArchive(dataDir, noEntryZip)).toThrow(/No valid runnable entrypoint/i);
	});

	test("runAutoPostprocessPlugins chains enabled trigger=auto plugins and skips manual/disabled plugins", () => {
		const dataDir = makeTempDir();
		const autoP = createLocalPlugin(dataDir, {
			id: "auto-clean",
			name: "Auto Clean",
			summary: "Runs automatically",
			kinds: ["image"],
			trigger: "auto",
		});
		createLocalPlugin(dataDir, {
			id: "manual-only",
			name: "Manual Only",
			summary: "Manual plugin",
			kinds: ["image"],
			trigger: "manual",
		});
		writeFileSync(
			join(autoP.installDir, autoP.entry),
			`import { readFileSync, writeFileSync } from "node:fs";
const p = JSON.parse(await new Response(Bun.stdin).text());
writeFileSync(p.outputPath, readFileSync(p.sourcePath, "utf8") + ":auto", "utf8");
console.log(JSON.stringify({ ok: true, outputPath: p.outputPath, meta: { autoRan: true } }));
`,
		);
		const projId = "proj-auto";
		const srcPath = nextAssetPath(dataDir, projId, "image", 1, "png");
		mkdirSync(projectDir(dataDir, projId), { recursive: true });
		writeFileSync(srcPath, "RAW", "utf8");
		const asset = recordAsset(
			dataDir,
			{ projectId: projId, projectUrl: `https://flow.google.com/project/${projId}`, title: "Auto test" },
			{ assetId: "a1", kind: "image", version: 1, prompt: "p", editUrl: `https://flow.google.com/project/${projId}/edit/a1`, localPath: srcPath },
		);

		const out = runAutoPostprocessPlugins(dataDir, projId, asset);
		expect(out.results.length).toBe(1);
		expect(out.results[0]?.ok).toBe(true);
		expect(out.deliveredPath).not.toBe(srcPath);
		expect(readFileSync(srcPath, "utf8")).toBe("RAW");
		expect(readFileSync(out.deliveredPath, "utf8")).toBe("RAW:auto");
		expect(out.asset.delivered?.length).toBe(1);
		expect(out.asset.delivered?.[0]?.pluginId).toBe("auto-clean");
	});
});

describe("download menu export policy", () => {
	test("picks highest free resolution by default and never selects credit-consuming options unless requested", () => {
		const videoMenu = [
			{ text: "270p 애니메이션 GIF" },
			{ text: "720p 원본 크기" },
			{ text: "1080p 업스케일링됨" },
			{ text: "4K 업스케일 · 50크레딧" },
		];
		expect(isPaidDownloadOption("1080p 업스케일링됨")).toBe(false);
		expect(isPaidDownloadOption("4K 업스케일 · 50크레딧")).toBe(true);
		expect(isPaidDownloadOption("4K Upscale · 50 credits")).toBe(true);
		expect(isPaidDownloadOption("2K · 0크레딧")).toBe(false);

		// Default: picks 1080p (highest free), skips 4K 50크레딧
		expect(pickDownloadMenuItem(videoMenu)).toBe(2);
		// Explicit 4K request: selects 4K 50크레딧
		expect(pickDownloadMenuItem(videoMenu, { exportResolution: "4K" })).toBe(3);
		// Explicit allowPaidExport: selects highest overall (4K)
		expect(pickDownloadMenuItem(videoMenu, { allowPaidExport: true })).toBe(3);

		const imageMenu = [
			{ text: "2K 원본 크기(2K)" },
			{ text: "4K 업스케일링됨" },
			{ text: "8K 업스케일링됨" },
		];
		expect(pickDownloadMenuItem(imageMenu)).toBe(2);

		const paidUpscaleImageMenu = [
			{ text: "1K 원본 크기" },
			{ text: "2K 업스케일 · 10크레딧" },
			{ text: "4K 업스케일 · 25크레딧" },
		];
		expect(pickDownloadMenuItem(paidUpscaleImageMenu)).toBe(0);
		expect(pickDownloadMenuItem(paidUpscaleImageMenu, { exportResolution: "2K" })).toBe(1);
	});

	test("generate script dismisses cookie banners, focuses ProseMirror directly, avoids slow delay, and passes model", () => {
		const script = buildGenerateScript({
			kind: "image",
			prompt: "A red-brown Shiba Inu eating a chocolate cookie",
			aspect: "1:1",
			resolution: "2K",
			model: "imagen-4",
			count: 1,
			outputPath: "/tmp/shiba.png",
		});
		expect(script).toContain("dismissFlowOverlays");
		expect(script).toContain("동의함|나중에");
		expect(script).toContain("el.focus()");
		expect(script).toContain('execCommand("insertText"');
		expect(script).toContain("delay: 0");
		expect(script).not.toContain("delay: 8");
		expect(script).toContain('"model":"imagen-4"');
		expect(script).toContain("await pickModel(CFG.model)");
	});

	test("listPlugins recovers registry entries missing installDir by falling back to pluginsRoot/id", () => {
		const dir = mkdtempSync(join(tmpdir(), "flow-plg-missing-dir-"));
		try {
			const flowDir = join(dir, "flow");
			const plgDir = join(flowDir, "plugins", "legacy-clean");
			mkdirSync(plgDir, { recursive: true });
			writeFileSync(join(plgDir, "run.ts"), "console.log('{}');\n");
			writeFileSync(
				join(flowDir, "plugins.json"),
				JSON.stringify({
					plugins: [
						{
							schemaVersion: 1,
							id: "legacy-clean",
							name: "Legacy Clean",
							version: "1.0.0",
							category: "postprocess",
							usedIn: ["flow-studio"],
							kinds: ["image"],
							trigger: "auto",
							entry: "run.ts",
							enabled: true,
						},
					],
				}),
			);
			const list = listPlugins(dir);
			expect(list).toHaveLength(1);
			expect(list[0]!.id).toBe("legacy-clean");
			expect(list[0]!.installDir).toBe(plgDir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Aside connection recovery, Enter fallback, multi-count batch, and standalone postprocess", () => {
	const cliPath = join(import.meta.dir, "..", "bin", "flow.ts");

	test("isAsideConnectionError detects Aside connection refusal patterns and ignores unrelated text", () => {
		expect(isAsideConnectionError("Error: Could not connect to Aside at http://127.0.0.1:21420")).toBe(true);
		expect(isAsideConnectionError("connect ECONNREFUSED 127.0.0.1:21420")).toBe(true);
		expect(isAsideConnectionError("dial tcp 127.0.0.1:21420: connection refused")).toBe(true);
		expect(isAsideConnectionError("aside: command not found")).toBe(false);
		expect(isAsideConnectionError("FLOW_RESULT_JSON:{\"ok\":true}")).toBe(false);
	});

	test("runAsideRepl auto-launches Aside and retries once on 127.0.0.1:21420 refusal on macOS, but never retries aside_missing", () => {
		let spawnCalls = 0;
		let launchCalls = 0;
		let portChecks = 0;
		const sleeps: number[] = [];
		const deps: RunAsideReplDeps = {
			platform: "darwin",
			spawnRepl: () => {
				spawnCalls++;
				if (spawnCalls === 1) {
					return {
						exitCode: 1,
						stdout: "",
						stderr: "Could not connect to Aside at http://127.0.0.1:21420",
					};
				}
				return {
					exitCode: 0,
					stdout: 'FLOW_RESULT_JSON:{"ok":true,"projectId":"p-rec","assetId":"a-rec"}',
					stderr: "",
				};
			},
			launchAside: () => {
				launchCalls++;
			},
			checkAsidePort: () => {
				portChecks++;
				return portChecks >= 2;
			},
			sleepMs: (ms) => {
				sleeps.push(ms);
			},
			maxWaitAttempts: 5,
			pollIntervalMs: 100,
		};

		const recovered = runAsideRepl("test-recover", "console.log(1);", 30_000, undefined, deps);
		expect(recovered.exitCode).toBe(0);
		expect(recovered.result.ok).toBe(true);
		expect(recovered.result.projectId).toBe("p-rec");
		expect(spawnCalls).toBe(2);
		expect(launchCalls).toBe(1);
		expect(portChecks).toBe(2);
		expect(sleeps).toEqual([100]);

		let failSpawnCalls = 0;
		let failLaunchCalls = 0;
		const stillDown = runAsideRepl("test-still-down", "console.log(1);", 30_000, undefined, {
			platform: "darwin",
			spawnRepl: () => {
				failSpawnCalls++;
				return { exitCode: 1, stdout: "", stderr: "ECONNREFUSED 127.0.0.1:21420" };
			},
			launchAside: () => {
				failLaunchCalls++;
			},
			checkAsidePort: () => false,
			sleepMs: () => {},
			maxWaitAttempts: 2,
			pollIntervalMs: 50,
		});
		expect(stillDown.exitCode).toBe(1);
		expect(stillDown.result.ok).toBe(false);
		expect(stillDown.result.reason).toBe("repl_error");
		expect(failSpawnCalls).toBe(2);
		expect(failLaunchCalls).toBe(1);

		let missingSpawns = 0;
		let missingLaunches = 0;
		const missing = runAsideRepl("test-missing", "console.log(1);", 30_000, undefined, {
			platform: "darwin",
			spawnRepl: () => {
				missingSpawns++;
				return { exitCode: 127, stdout: "", stderr: "aside: command not found (127.0.0.1:21420)" };
			},
			launchAside: () => {
				missingLaunches++;
			},
			checkAsidePort: () => true,
			sleepMs: () => {},
		});
		expect(missing.exitCode).toBe(2);
		expect(missing.result.reason).toBe("aside_missing");
		expect(missingSpawns).toBe(1);
		expect(missingLaunches).toBe(0);
	});

	test("buildGenerateScript includes Enter/Meta+Enter fallback and multi-count batch download as valid async JS", () => {
		const multiScript = buildGenerateScript({
			kind: "image",
			prompt: "Studio product photography of ceramic mug",
			aspect: "16:9",
			resolution: "2K",
			count: 2,
			outputPath: "/tmp/batch/out.png",
		});
		expect(() => new Function(`return (async () => {\n${multiScript}\n});`)).not.toThrow();
		expect(multiScript).toContain('keyboard.press("Enter")');
		expect(multiScript).toContain('keyboard.press("Meta+Enter")');
		expect(multiScript).toContain("genBtn.click({ force: true })");
		expect(multiScript).toContain("indexedOutputPath");
		expect(multiScript).toContain("foundByAsset");
		expect(multiScript).toContain("assets: items");
		expect(multiScript).toContain('"count":2');

		const singleScript = buildGenerateScript({
			kind: "image",
			prompt: "Minimalist vase",
			aspect: "1:1",
			count: 1,
			outputPath: "/tmp/single/out.png",
		});
		expect(() => new Function(`return (async () => {\n${singleScript}\n});`)).not.toThrow();
		expect(singleScript).toContain('"count":1');
	});

	test("finalizeGeneratedAssets moves, records v1/v2, and auto-postprocesses every item in multi-count result.assets", () => {
		const dataDir = makeTempDir();
		const autoP = createLocalPlugin(dataDir, {
			id: "batch-clean",
			name: "Batch Clean",
			summary: "Appends clean tag",
			kinds: ["image"],
			trigger: "auto",
		});
		writeFileSync(
			join(autoP.installDir, autoP.entry),
			`import { readFileSync, writeFileSync } from "node:fs";
const p = JSON.parse(await new Response(Bun.stdin).text());
writeFileSync(p.outputPath, readFileSync(p.sourcePath, "utf8") + ":cleaned", "utf8");
console.log(JSON.stringify({ ok: true, outputPath: p.outputPath, meta: { plugin: "batch-clean" } }));
`,
		);

		const inboxDir = join(flowRoot(dataDir), "inbox");
		mkdirSync(inboxDir, { recursive: true });
		const dl1 = join(inboxDir, "raw-1.png");
		const dl2 = join(inboxDir, "raw-2.png");
		writeFileSync(dl1, "IMG_ONE", "utf8");
		writeFileSync(dl2, "IMG_TWO", "utf8");

		const assets: ReplGeneratedAsset[] = [
			{
				assetId: "asset-1",
				editUrl: "https://flow.google.com/project/proj-batch/edit/asset-1",
				outputPath: dl1,
				downloadedPath: dl1,
				objects: [{ name: "Cup", bbox: [100, 100, 300, 300] }],
			},
			{
				assetId: "asset-2",
				editUrl: "https://flow.google.com/project/proj-batch/edit/asset-2",
				outputPath: dl2,
				downloadedPath: dl2,
				objects: [{ name: "Plate", bbox: [400, 400, 700, 700] }],
			},
		];

		const outcomes: FinalizedGeneratedAsset[] = finalizeGeneratedAssets({
			dataDir,
			result: {
				ok: true,
				projectId: "proj-batch",
				projectUrl: "https://flow.google.com/project/proj-batch",
				assetId: "asset-1",
				editUrl: assets[0]!.editUrl,
				outputPath: dl1,
				downloadedPath: dl1,
				objects: assets[0]!.objects,
				assets,
			},
			kind: "image",
			stagingPath: dl1,
			title: "Batch test",
			prompt: "prompt",
			koSummary: "배치 테스트",
			aspect: "16:9",
			resolution: "2K",
		});

		expect(outcomes).toHaveLength(2);
		expect(outcomes[0]!.asset.version).toBe(1);
		expect(outcomes[1]!.asset.version).toBe(2);
		expect(readFileSync(outcomes[0]!.asset.localPath, "utf8")).toBe("IMG_ONE");
		expect(readFileSync(outcomes[1]!.asset.localPath, "utf8")).toBe("IMG_TWO");
		expect(readFileSync(outcomes[0]!.deliveredPath, "utf8")).toBe("IMG_ONE:cleaned");
		expect(readFileSync(outcomes[1]!.deliveredPath, "utf8")).toBe("IMG_TWO:cleaned");
		const stored = getProject(dataDir, "proj-batch");
		expect(stored?.assets).toHaveLength(2);
		expect(stored?.assets[0]?.delivered?.[0]?.pluginId).toBe("batch-clean");
		expect(stored?.assets[1]?.delivered?.[0]?.pluginId).toBe("batch-clean");
	});

	test("flow.ts postprocess --file runs explicit plugin and auto chain without mutating source file", () => {
		const dataDir = makeTempDir();
		const workDir = makeTempDir();
		const srcFile = join(workDir, "thumb-composite.png");
		writeFileSync(srcFile, "COMPOSITE_ORIGINAL", "utf8");

		const p1 = createLocalPlugin(dataDir, {
			id: "auto-step-a",
			name: "Auto Step A",
			summary: "First auto step",
			kinds: ["image"],
			trigger: "auto",
		});
		writeFileSync(
			join(p1.installDir, p1.entry),
			`import { readFileSync, writeFileSync } from "node:fs";
const p = JSON.parse(await new Response(Bun.stdin).text());
writeFileSync(p.outputPath, readFileSync(p.sourcePath, "utf8") + ":A", "utf8");
console.log(JSON.stringify({ ok: true, outputPath: p.outputPath, meta: { step: "A" } }));
`,
		);

		const p2 = createLocalPlugin(dataDir, {
			id: "auto-step-b",
			name: "Auto Step B",
			summary: "Second auto step",
			kinds: ["image"],
			trigger: "auto",
		});
		writeFileSync(
			join(p2.installDir, p2.entry),
			`import { readFileSync, writeFileSync } from "node:fs";
const p = JSON.parse(await new Response(Bun.stdin).text());
writeFileSync(p.outputPath, readFileSync(p.sourcePath, "utf8") + ":B", "utf8");
console.log(JSON.stringify({ ok: true, outputPath: p.outputPath, meta: { step: "B" } }));
`,
		);

		const manualP = createLocalPlugin(dataDir, {
			id: "manual-only",
			name: "Manual Only",
			summary: "Manual standalone plugin",
			kinds: ["image"],
			trigger: "manual",
		});
		writeFileSync(
			join(manualP.installDir, manualP.entry),
			`import { readFileSync, writeFileSync } from "node:fs";
const p = JSON.parse(await new Response(Bun.stdin).text());
writeFileSync(p.outputPath, readFileSync(p.sourcePath, "utf8") + ":M", "utf8");
console.log(JSON.stringify({ ok: true, outputPath: p.outputPath, meta: { step: "M" } }));
`,
		);

		const autoProc = Bun.spawnSync(
			["bun", cliPath, "postprocess", "--file", srcFile, "--data-dir", dataDir, "--json"],
			{ stdout: "pipe", stderr: "pipe", timeout: 15_000, env: { ...process.env, DOTZ_DIR: dataDir } },
		);
		expect(autoProc.exitCode).toBe(0);
		const autoOut = JSON.parse(Buffer.from(autoProc.stdout).toString("utf8")) as {
			ok: boolean;
			sourcePath: string;
			deliveredPath: string;
			applied: boolean;
			runs: PostprocessPluginResult[];
		};
		expect(autoOut.ok).toBe(true);
		expect(autoOut.applied).toBe(true);
		expect(autoOut.sourcePath).toBe(srcFile);
		expect(autoOut.deliveredPath.startsWith(join(dataDir, "flow", "postprocessed"))).toBe(true);
		expect(autoOut.runs).toHaveLength(2);
		expect(readFileSync(autoOut.deliveredPath, "utf8")).toBe("COMPOSITE_ORIGINAL:A:B");
		expect(readFileSync(srcFile, "utf8")).toBe("COMPOSITE_ORIGINAL");

		const customOutPath = join(workDir, "explicit-out.png");
		const explicitProc = Bun.spawnSync(
			[
				"bun",
				cliPath,
				"postprocess",
				"--file",
				srcFile,
				"--plugin",
				"manual-only",
				"--output",
				customOutPath,
				"--data-dir",
				dataDir,
				"--json",
			],
			{ stdout: "pipe", stderr: "pipe", timeout: 15_000, env: { ...process.env, DOTZ_DIR: dataDir } },
		);
		expect(explicitProc.exitCode).toBe(0);
		const explicitOut = JSON.parse(Buffer.from(explicitProc.stdout).toString("utf8")) as {
			ok: boolean;
			sourcePath: string;
			deliveredPath: string;
			applied: boolean;
			runs: PostprocessPluginResult[];
		};
		expect(explicitOut.ok).toBe(true);
		expect(explicitOut.applied).toBe(true);
		expect(explicitOut.deliveredPath).toBe(customOutPath);
		expect(explicitOut.runs).toHaveLength(1);
		expect(readFileSync(customOutPath, "utf8")).toBe("COMPOSITE_ORIGINAL:M");
		expect(readFileSync(srcFile, "utf8")).toBe("COMPOSITE_ORIGINAL");

		const textProc = Bun.spawnSync(
			["bun", cliPath, "postprocess", "--file", srcFile, "--plugin", "manual-only", "--data-dir", dataDir],
			{ stdout: "pipe", stderr: "pipe", timeout: 15_000, env: { ...process.env, DOTZ_DIR: dataDir } },
		);
		expect(textProc.exitCode).toBe(0);
		expect(Buffer.from(textProc.stdout).toString("utf8").trim()).toMatch(/^\[file\] .+\/flow\/postprocessed\/manual-only-/);

		const overwriteRefused = Bun.spawnSync(
			[
				"bun",
				cliPath,
				"postprocess",
				"--file",
				srcFile,
				"--plugin",
				"manual-only",
				"--output",
				srcFile,
				"--data-dir",
				dataDir,
				"--json",
			],
			{ stdout: "pipe", stderr: "pipe", timeout: 15_000, env: { ...process.env, DOTZ_DIR: dataDir } },
		);
		expect(overwriteRefused.exitCode).toBe(1);
		expect(readFileSync(srcFile, "utf8")).toBe("COMPOSITE_ORIGINAL");
	});

	test("deriveFlowProjectTitle generates concise descriptive titles and buildGenerateScript wires project rename", () => {
		expect(deriveFlowProjectTitle({ explicit: "  시바견 아침 4컷 만화  ", text: "ignored", kind: "image" })).toBe("시바견 아침 4컷 만화");
		expect(deriveFlowProjectTitle({ text: "성수동 카페 라떼 아트 이미지 만들어줘!", kind: "image" })).toBe("성수동 카페 라떼 아트");
		expect(deriveFlowProjectTitle({ prompt: "Create an image of cozy autumn coffee shop", kind: "image" })).toBe("cozy autumn coffee shop");
		expect(deriveFlowProjectTitle({ kind: "video" })).toBe("Flow 영상 프로젝트");

		const script = buildGenerateScript({
			kind: "image",
			prompt: "cute shiba comic",
			projectTitle: "시바견 아침 4컷 만화",
			aspect: "1:1",
			count: 1,
			outputPath: "/tmp/out.png",
		});
		expect(script).toContain("시바견 아침 4컷 만화");
		expect(script).toContain("renameProjectTitle");
		const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => unknown;
		expect(() => new AsyncFunction(script)).not.toThrow();
	});
});

describe("asset-local historyIndex resolution and out-of-range failure", () => {
	test("multi-asset project computes asset-local historyIndex instead of global version - 1", () => {
		const dir = makeTempDir();
		const proj = { projectId: "proj-multi", projectUrl: "https://flow.google.com/project/proj-multi", title: "Multi Asset" };

		for (let v = 1; v <= 4; v++) {
			recordAsset(dir, proj, {
				assetId: `other-${v}`,
				kind: "image",
				version: v,
				prompt: `other ${v}`,
				editUrl: `https://flow.google.com/project/proj-multi/edit/other-${v}`,
				localPath: nextAssetPath(dir, "proj-multi", "image", v),
			});
		}
		const v5 = recordAsset(dir, proj, {
			assetId: "assetA",
			kind: "image",
			version: 5,
			prompt: "assetA original",
			editUrl: "https://flow.google.com/project/proj-multi/edit/assetA",
			localPath: nextAssetPath(dir, "proj-multi", "image", 5),
		});
		for (let v = 6; v <= 11; v++) {
			recordAsset(dir, proj, {
				assetId: `other-${v}`,
				kind: "image",
				version: v,
				prompt: `other ${v}`,
				editUrl: `https://flow.google.com/project/proj-multi/edit/other-${v}`,
				localPath: nextAssetPath(dir, "proj-multi", "image", v),
			});
		}
		const v12 = recordAsset(dir, proj, {
			assetId: "assetA",
			kind: "image",
			version: 12,
			parentAssetId: "assetA",
			prompt: "assetA edit 1",
			editUrl: "https://flow.google.com/project/proj-multi/edit/assetA",
			localPath: nextAssetPath(dir, "proj-multi", "image", 12),
		});

		const stored = getProject(dir, "proj-multi")!;
		expect(resolveAssetHistoryIndex(stored, v5)).toBe(0);
		expect(resolveAssetHistoryIndex(stored, v12)).toBe(1);
		expect(nextAssetHistoryIndex(stored, "assetA")).toBe(2);
		expect(nextAssetHistoryIndex(stored, "assetA", 4)).toBe(4);
		expect(nextAssetHistoryIndex(stored, "brand-new")).toBe(0);

		const v13 = recordAsset(dir, proj, {
			assetId: "assetA",
			kind: "image",
			version: 13,
			historyIndex: 4,
			parentAssetId: "assetA",
			prompt: "assetA edit with explicit historyIndex",
			editUrl: "https://flow.google.com/project/proj-multi/edit/assetA",
			localPath: nextAssetPath(dir, "proj-multi", "image", 13),
		});
		const updated = getProject(dir, "proj-multi")!;
		expect(v13.historyIndex).toBe(4);
		expect(resolveAssetHistoryIndex(updated, v13)).toBe(4);
		expect(nextAssetHistoryIndex(updated, "assetA")).toBe(5);
	});

	test("buildEditScript fails explicitly when historyIndex is out of range instead of silently skipping", async () => {
		const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
			...args: string[]
		) => (...fnArgs: unknown[]) => Promise<void>;

		const runMockEdit = async (opts: {
			historyIndex: number;
			historyVisible: boolean;
			tileCount: number;
		}) => {
			const script = buildEditScript({
				editUrl: "https://flow.google.com/project/p1/edit/assetA",
				kind: "image",
				prompt: "Resize earrings smaller",
				historyIndex: opts.historyIndex,
				outputPath: "/tmp/mock-edit.png",
			});

			let closed = false;
			const clickedTiles: number[] = [];
			let editClicked = false;
			let generated = false;
			let historyCountNow = opts.tileCount;
			const emitted: Record<string, unknown>[] = [];

			const makeNoopLoc = (visible = false, overrides: Record<string, unknown> = {}) => {
				const loc: Record<string, unknown> = {
					first: () => loc,
					last: () => loc,
					filter: () => loc,
					locator: () => loc,
					nth: () => loc,
					count: async () => 0,
					isVisible: async () => visible,
					isDisabled: async () => false,
					waitFor: async () => {
						if (!visible) throw new Error("not visible");
					},
					click: async () => {},
					hover: async () => {},
					getAttribute: async () => "",
					boundingBox: async () => ({ x: 0, y: 0, width: 800, height: 600 }),
					evaluate: async () => "ok",
					evaluateAll: async () => [],
					pressSequentially: async () => {},
					...overrides,
				};
				return loc;
			};

			const mockTiles = {
				count: async () => historyCountNow,
				nth: (idx: number) => ({
					click: async () => {
						clickedTiles.push(idx);
					},
				}),
			};

			const mockHistoryRegion = {
				first: () => mockHistoryRegion,
				isVisible: async () => opts.historyVisible,
				locator: (sel: string) => (sel.includes("타일") ? mockTiles : makeNoopLoc()),
			};

			const mockEditBox = makeNoopLoc(true, {
				evaluate: async () => "Resize earrings smaller",
			});

			const mockGenBtn = makeNoopLoc(true, {
				isDisabled: async () => false,
				click: async () => {
					generated = true;
					historyCountNow = opts.tileCount + 1;
				},
			});

			const mockDlBtn = makeNoopLoc(true, {
				isDisabled: async () => false,
				getAttribute: async () => "",
				click: async () => {},
			});

			const mockTab = {
				url: () => "https://flow.google.com/project/p1/edit/assetA",
				getByRole: (role: string, rOpts?: { name?: RegExp }) => {
					const nameStr = rOpts?.name ? String(rOpts.name) : "";
					if (role === "region" && /History|기록/.test(nameStr)) return mockHistoryRegion;
					if (role === "textbox") return mockEditBox;
					if (role === "button" && /생성 시작|Generate/.test(nameStr)) return mockGenBtn;
					if (role === "button" && /다운로드|Download/.test(nameStr)) return mockDlBtn;
					return makeNoopLoc();
				},
				locator: (sel: string) => {
					if (sel === "canvas") return makeNoopLoc(true);
					if (sel === "button") {
						return {
							filter: (fOpts?: { hasText?: RegExp }) => {
								const txt = fOpts?.hasText ? String(fOpts.hasText) : "";
								if (/수정|Edit/.test(txt)) {
									return {
										...makeNoopLoc(true),
										filter: () => ({
											...makeNoopLoc(true),
											click: async () => {
												editClicked = true;
											},
										}),
									};
								}
								return makeNoopLoc();
							},
						};
					}
					return makeNoopLoc();
				},
				evaluate: async (fn: unknown) => {
					const src = String(fn);
					if (src.includes("tileImgs")) return historyCountNow;
					if (src.includes("toDataURL")) return generated ? "after-sig" : "before-sig";
					if (src.includes("policyRe")) return { blocked: false, message: "" };
					if (src.includes("recaptcha")) return "";
					return [];
				},
				keyboard: {
					press: async () => {},
					insertText: async () => {},
				},
				waitForEvent: async () => ({
					suggestedFilename: () => "edited.png",
					path: async () => "/tmp/mock-edit.png",
				}),
			};

			const mockConsole = {
				log: (line: string) => {
					const idx = String(line).indexOf("FLOW_RESULT_JSON:");
					if (idx >= 0) {
						emitted.push(JSON.parse(String(line).slice(idx + "FLOW_RESULT_JSON:".length)) as Record<string, unknown>);
					}
				},
			};

			const runner = new AsyncFunction("openTab", "closeTab", "sleep", "console", "fs", script);
			await runner(
				async () => mockTab,
				async () => {
					closed = true;
				},
				async () => {},
				mockConsole,
				{ mkdir: async () => {}, stat: async () => ({ size: 1024 }) },
			);

			return { result: emitted.at(-1), clickedTiles, editClicked, generated, closed };
		};

		const outOfRange = await runMockEdit({ historyIndex: 11, historyVisible: true, tileCount: 2 });
		expect(outOfRange.result?.ok).toBe(false);
		expect(outOfRange.result?.reason).toBe("history_index_out_of_range");
		expect(outOfRange.result?.requestedHistoryIndex).toBe(11);
		expect(outOfRange.result?.historyCount).toBe(2);
		expect(outOfRange.clickedTiles).toEqual([]);
		expect(outOfRange.editClicked).toBe(false);
		expect(outOfRange.generated).toBe(false);
		expect(outOfRange.closed).toBe(true);

		const hiddenNonZero = await runMockEdit({ historyIndex: 1, historyVisible: false, tileCount: 0 });
		expect(hiddenNonZero.result?.ok).toBe(false);
		expect(hiddenNonZero.result?.reason).toBe("history_index_out_of_range");
		expect(hiddenNonZero.result?.historyCount).toBe(0);
		expect(hiddenNonZero.generated).toBe(false);

		const inRange = await runMockEdit({ historyIndex: 1, historyVisible: true, tileCount: 2 });
		expect(inRange.result?.ok).toBe(true);
		expect(inRange.clickedTiles).toEqual([1]);
		expect(inRange.generated).toBe(true);
		expect(inRange.result?.selectedHistoryIndex).toBe(1);
		expect(inRange.result?.historyIndex).toBe(2);
		expect(inRange.result?.historyCount).toBe(3);

		const freshZero = await runMockEdit({ historyIndex: 0, historyVisible: false, tileCount: 0 });
		expect(freshZero.result?.ok).toBe(true);
		expect(freshZero.generated).toBe(true);
		expect(freshZero.result?.selectedHistoryIndex).toBe(0);
	});

	test("runLayersPipeline passes asset-local historyIndex in a multi-asset project", () => {
		const dir = makeTempDir();
		const proj = { projectId: "proj-layers-multi", projectUrl: "https://flow.google.com/project/proj-layers-multi", title: "Layers Multi" };
		const rgba = Buffer.alloc(16 * 16 * 4, 255);
		const samplePng = encodeRgbaPng(16, 16, rgba);
		const srcV5 = join(dir, "v5.png");
		const srcV12 = join(dir, "v12.png");
		writeFileSync(srcV5, samplePng);
		writeFileSync(srcV12, samplePng);

		for (let v = 1; v <= 4; v++) {
			recordAsset(dir, proj, {
				assetId: `other-${v}`,
				kind: "image",
				version: v,
				prompt: `other ${v}`,
				editUrl: `https://flow.google.com/project/proj-layers-multi/edit/other-${v}`,
				localPath: srcV5,
			});
		}
		recordAsset(dir, proj, {
			assetId: "assetA",
			kind: "image",
			version: 5,
			prompt: "assetA original",
			editUrl: "https://flow.google.com/project/proj-layers-multi/edit/assetA",
			localPath: srcV5,
			objects: [{ name: "Earring", bbox: [200, 200, 500, 500] }],
		});
		for (let v = 6; v <= 11; v++) {
			recordAsset(dir, proj, {
				assetId: `other-${v}`,
				kind: "image",
				version: v,
				prompt: `other ${v}`,
				editUrl: `https://flow.google.com/project/proj-layers-multi/edit/other-${v}`,
				localPath: srcV5,
			});
		}
		recordAsset(dir, proj, {
			assetId: "assetA",
			kind: "image",
			version: 12,
			parentAssetId: "assetA",
			prompt: "assetA edit 1",
			editUrl: "https://flow.google.com/project/proj-layers-multi/edit/assetA",
			localPath: srcV12,
			objects: [{ name: "Earring", bbox: [220, 220, 480, 480] }],
		});

		const seenDeleteHistoryIdx: Array<number | undefined> = [];
		const out = runLayersPipeline(
			{ dataDir: dir, projectId: "proj-layers-multi", version: 12, objects: ["Earring"], outDir: join(dir, "layers-v12") },
			{
				alphaEngine: "pure",
				extractObjectLayer: ({ outputPath }) => {
					writeFileSync(outputPath, samplePng);
					return { ok: true, filePath: outputPath };
				},
				deleteObjectFromAsset: ({ editUrl, historyIndex, outputPath }) => {
					seenDeleteHistoryIdx.push(historyIndex);
					writeFileSync(outputPath, samplePng);
					return { ok: true, filePath: outputPath, editUrl };
				},
			},
		);
		expect(out.ok).toBe(true);
		expect(seenDeleteHistoryIdx).toEqual([1]);
	});
});
