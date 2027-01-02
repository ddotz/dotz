import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileEpisodeBrief, createBible, deleteBible, getBible, listBibles, lockBible, updateBible } from "../lib/bible.ts";
import { TECH_STACKS } from "../lib/catalog.ts";
import { dispatchVideoCli, parseVideoArgs } from "../lib/cli.ts";
import { buildStackComparison, probeVideoEnv } from "../lib/env.ts";
import {
	buildLookbookDecisionCard,
	createLookbook,
	getLookbook,
	inspectLookbookPrompt,
	parseFlowJson,
	renderLookbook,
	type LookbookRenderRequest,
} from "../lib/lookbook.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-video-direction-"));
	createdTmp.push(dir);
	return dir;
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

test("probeVideoEnv가 featuredirs 호환 개인 feature.md 토글·reelforge 엔진·aside/node/manim을 정확히 판정해요", () => {
	const dataDir = "/virtual/dotz";
	const repoRoot = "/virtual/repo";
	const validShippedFlow = [
		"---",
		"name: Flow 스튜디오",
		"what: 영상 생성",
		"trigger: 메시지 도착",
		"stage: orchestrator",
		"enabled: true",
		"---",
		"본문",
	].join("\n");
	const validShippedRf = [
		"---",
		"name: ReelForge",
		"what: HTML 모션",
		"trigger: 메시지 도착",
		"stage: orchestrator",
		"enabled: false",
		"---",
		"본문",
	].join("\n");
	const personalDisableFlowQuoted = [
		"---",
		"name: Flow 스튜디오",
		"what: 영상 생성",
		"trigger: 메시지 도착",
		"stage: orchestrator",
		'enabled: "false"',
		"---",
	].join("\n");
	const personalEnableRfOmitted = [
		"---",
		"name: ReelForge",
		"what: HTML 모션",
		"trigger: 메시지 도착",
		"stage: orchestrator",
		"---",
	].join("\n");

	const existing = new Set([
		join(repoRoot, "features", "flow-studio", "bin", "flow.ts"),
		join(repoRoot, "features", "flow-studio", "feature.md"),
		join(repoRoot, "features", "reelforge", "bin", "reelforge.ts"),
		join(repoRoot, "features", "reelforge", "feature.md"),
		join(dataDir, "features", "flow-studio", "feature.md"),
		join(dataDir, "features", "reelforge", "feature.md"),
		join(dataDir, "reelforge", "engine", "bin", "vf"),
		join(dataDir, "reelforge", "engine", "node_modules", ".bin", "hyperframes"),
	]);
	const files: Record<string, string> = {
		[join(repoRoot, "features", "flow-studio", "feature.md")]: validShippedFlow,
		[join(repoRoot, "features", "reelforge", "feature.md")]: validShippedRf,
		[join(dataDir, "features", "flow-studio", "feature.md")]: personalDisableFlowQuoted,
		[join(dataDir, "features", "reelforge", "feature.md")]: personalEnableRfOmitted,
	};
	const bins: Record<string, string | null> = {
		ffmpeg: "/usr/bin/ffmpeg",
		ffprobe: "/usr/bin/ffprobe",
		python3: "/usr/bin/python3",
		bun: "/usr/bin/bun",
		node: "/usr/bin/node",
		npx: "/usr/bin/npx",
		aside: "/usr/bin/aside",
		blender: null,
		manim: "/usr/bin/manim",
	};

	const env = probeVideoEnv(dataDir, repoRoot, {
		whichFn: bin => bins[bin] ?? null,
		existsFn: p => existing.has(p),
		readFileFn: p => files[p] ?? null,
	});

	expect(env.features.flowStudio.enabled).toBe(false);
	expect(env.features.flowStudio.ready).toBe(false);
	expect(env.features.reelforge.enabled).toBe(true);
	expect(env.features.reelforge.installed).toBe(true);
	expect(env.features.reelforge.ready).toBe(true);
	expect(env.readyStacks).toContain("reelforge");
	expect(env.readyStacks).toContain("code-python");
	expect(env.readyStacks).not.toContain("flow-studio");
	expect(env.stackNotes["code-python"]).toContain("Manim CLI 준비됨");
	expect(env.summaryLines.some(l => l.includes("Manim CLI 준비됨"))).toBe(true);

	const brokenPersonalFlow = "---\nname: BrokenOnly\nenabled: false\n---\n";
	const partialRfExisting = new Set([
		join(repoRoot, "features", "flow-studio", "bin", "flow.ts"),
		join(repoRoot, "features", "flow-studio", "feature.md"),
		join(repoRoot, "features", "reelforge", "bin", "reelforge.ts"),
		join(repoRoot, "features", "reelforge", "feature.md"),
		join(dataDir, "features", "flow-studio", "feature.md"),
		join(dataDir, "features", "reelforge", "feature.md"),
		join(dataDir, "reelforge", "onboard.json"),
	]);
	const envFallback = probeVideoEnv(dataDir, repoRoot, {
		whichFn: bin => (bin === "aside" ? null : bins[bin] ?? null),
		existsFn: p => partialRfExisting.has(p),
		readFileFn: p =>
			p === join(dataDir, "features", "flow-studio", "feature.md") ? brokenPersonalFlow : files[p] ?? null,
	});
	expect(envFallback.features.flowStudio.enabled).toBe(true);
	expect(envFallback.features.flowStudio.ready).toBe(true);
	expect(envFallback.features.flowStudio.reason).toBeUndefined();
	expect(envFallback.features.flowStudio.note).toContain("첫 실행 전");
	expect(envFallback.features.reelforge.installed).toBe(false);
	expect(envFallback.features.reelforge.ready).toBe(false);
	expect(envFallback.readyStacks).not.toContain("flow-studio");
	expect(envFallback.setupNeededStacks.find(s => s.stack === "flow-studio")?.reasons).toContain("aside CLI 미설치");
});

test("probeVideoEnv 실제 로컬 실행이 도구와 dotz 기능을 탐지해요", () => {
	const dataDir = makeTempDir();
	const env = probeVideoEnv(dataDir, REPO_ROOT);
	expect(env.tools.bun.available).toBe(true);
	expect(env.features.flowStudio.cliExists).toBe(true);
	expect(env.features.flowStudio.enabled).toBe(true);
	expect(env.features.flowStudio.reason).toBeUndefined();
	expect(env.features.reelforge.cliExists).toBe(true);
	expect(env.features.reelforge.ready).toBe(false);
});

test("bible CRUD, 잠금 삭제 보호, codeStyle·flow-studio·reelforge·hybrid 브리프 계약을 검증해요", () => {
	const dataDir = makeTempDir();

	const hybrid = createBible(dataDir, {
		slug: "Kids_Song",
		name: "동요 캐릭터 시리즈",
		platform: "youtube",
		format: "character-story-mv",
		characterMode: "hybrid-ai-code",
		stack: "hybrid-flow-remotion",
		flowCharacter: "milo",
		flowWorld: "pastel-town",
		flowStyle: "anime_feature",
		palette: "warm cream, sky blue",
		subtitleStyle: "variety_pop",
		lookbookRef: "kids-song-v1",
		notes: "가사 박자 정확히 맞추기",
	});
	expect(hybrid.slug).toBe("kids_song");
	expect(listBibles(dataDir).length).toBe(1);

	const locked = lockBible(dataDir, "kids_song", true);
	expect(() => updateBible(dataDir, "kids_song", { notes: "차단되어야 함" })).toThrow();
	expect(() => deleteBible(dataDir, "kids_song")).toThrow(/잠긴 바이블은 삭제/);

	const hybridBrief = compileEpisodeBrief(locked, { episode: "2화 별빛 기차", durationSec: 90, repoRoot: REPO_ROOT });
	expect(hybridBrief.commandHints[0]).toContain("--character milo");
	expect(hybridBrief.commandHints[0]).toContain("--world pastel-town");
	expect(hybridBrief.commandHints[0]).toContain("--video-style anime_feature");
	expect(hybridBrief.qcCommand).toBe(
		`bun ${REPO_ROOT}/features/video-direction/bin/video.ts qc <out.mp4> --platform youtube --bible kids_song --json`,
	);
	expect(hybridBrief.briefMarkdown).toContain("<stem>.qc/qc-contact-sheet.jpg");

	expect(() => compileEpisodeBrief(locked, { episode: "2화", durationSec: 0 })).toThrow(/--duration/);
	expect(() => compileEpisodeBrief(locked, { episode: "2화", durationSec: Number.NaN })).toThrow(/--duration/);

	expect(deleteBible(dataDir, "kids_song", { force: true })).toBe(true);
	expect(getBible(dataDir, "kids_song")).toBeNull();

	const flowSquare = createBible(dataDir, {
		slug: "square-story",
		name: "정방 스토리",
		platform: "square",
		format: "character-story-mv",
		characterMode: "ai-keyframe-i2v",
		stack: "flow-studio",
		flowStyle: "pixar_3d",
	});
	const fsBrief1 = compileEpisodeBrief(flowSquare, { episode: '1화 "우주" $탐험', durationSec: 30, repoRoot: REPO_ROOT });
	const fsBrief2 = compileEpisodeBrief(flowSquare, { episode: "2화 바다 탐험", durationSec: 30, repoRoot: REPO_ROOT });
	expect(fsBrief1.commandHints.some(h => h.includes("1:1 미지원"))).toBe(true);
	const plan1 = fsBrief1.commandHints.find(h => h.startsWith("bun ") && h.includes("story plan"))!;
	const plan2 = fsBrief2.commandHints.find(h => h.startsWith("bun ") && h.includes("story plan"))!;
	expect(plan1).toContain('--premise "<에피소드 1문장 줄거리>"');
	expect(plan1).toContain(`'1화 "우주" $탐험'`);
	expect(plan1.split("story plan ")[1]?.split(" ")[0]).not.toBe(plan2.split("story plan ")[1]?.split(" ")[0]);
	expect(fsBrief1.commandHints.some(h => h.includes("story audit") && h.includes("story keyframes") && h.includes("story approve") && h.includes("story render"))).toBe(true);

	const rfBible = createBible(dataDir, {
		slug: "rf-news",
		name: "뉴스 쇼츠",
		platform: "shorts",
		format: "kinetic-infographic",
		characterMode: "none",
		stack: "reelforge",
	});
	const rfBrief = compileEpisodeBrief(rfBible, { episode: "1화", repoRoot: REPO_ROOT });
	expect(rfBrief.commandHints.some(h => h.includes("reelforge.ts lint <projectDir>"))).toBe(true);

	const codeBible = createBible(dataDir, {
		slug: "math-manim",
		name: "칠판 수식 시리즈",
		platform: "youtube",
		format: "kinetic-infographic",
		characterMode: "none",
		stack: "code-python",
		codeStyle: "manim-community",
	});
	const codeBrief = compileEpisodeBrief(codeBible, { episode: "푸리에 변환", repoRoot: REPO_ROOT });
	expect(codeBrief.briefMarkdown).toContain("manim-community");
	expect(codeBrief.briefMarkdown).toContain(`${REPO_ROOT}/features/video-direction/references/code-stacks/python.md`);

	const brokenPath = join(dataDir, "video-direction", "bibles", "broken-json.json");
	mkdirSync(join(dataDir, "video-direction", "bibles"), { recursive: true });
	writeFileSync(brokenPath, "{ invalid json", "utf8");
	expect(deleteBible(dataDir, "broken-json")).toBe(true);
});

test("lookbook의 reelforge 분류, --style 매핑, --overwrite, parseFlowJson, 캐시 파일 검증을 확인해요", async () => {
	const dataDir = makeTempDir();

	const jargonWarnings = inspectLookbookPrompt("flow-studio hyperframes WebGL GLSL bpy EEVEE GSAP Nano Banana Veo 1fps LaTeX");
	expect(jargonWarnings.some(w => w.includes("스택·기술 용어"))).toBe(true);
	expect(jargonWarnings.some(w => w.includes("MISSING_PHYSICAL_GROUNDING"))).toBe(true);

	const slopWarnings = inspectLookbookPrompt("hyperrealistic 8k masterpiece with bulging eyes and chibi distortion");
	expect(slopWarnings.some(w => w.includes("AI_SLOP_BUZZWORDS"))).toBe(true);
	expect(slopWarnings.some(w => w.includes("EXAGGERATED_EXPRESSION_BREAK"))).toBe(true);

	const cleanWarnings = inspectLookbookPrompt("Warm daylight through studio window, matte linen fabric texture, 50mm eye-level medium shot, no text");
	expect(cleanWarnings).toEqual([]);

	const rawWithBrace = [
		"[file] /tmp/dir/{bracket}/out.png",
		'{"ok":true,"deliveredPath":"/tmp/dir/{bracket}/out.png","projectId":"p1"}',
	].join("\n");
	expect(parseFlowJson(rawWithBrace)?.deliveredPath).toBe("/tmp/dir/{bracket}/out.png");

	expect(() =>
		createLookbook(dataDir, {
			slug: "bad-mode",
			topic: "테스트",
			platform: "shorts",
			frames: [
				{
					label: "잘못된 모드",
					format: "kinetic-infographic",
					characterMode: "none",
					stack: "reelforge",
					previewMode: "invalid-mode" as "flow-image",
					prompt: "x",
				},
			],
		}),
	).toThrow(/previewMode/);

	const created = createLookbook(dataDir, {
		slug: "mix-lb",
		topic: "수학 해설",
		platform: "shorts",
		durationSec: 45,
		frames: [
			{
				label: "애니 시안",
				format: "character-story-mv",
				characterMode: "hybrid-ai-code",
				stack: "hybrid-flow-remotion",
				flowStyle: "anime_feature",
				prompt: "Warm pastel 2D animated owl in sunlit classroom, clean bottom margin, no text",
			},
			{
				label: "3D 시안",
				format: "character-story-mv",
				characterMode: "ai-keyframe-i2v",
				stack: "flow-studio",
				flowStyle: "pixar_3d",
				prompt: "Stylized playful 3D clay-soft character on cozy desk, soft key light, no text",
			},
			{
				label: "HTML 모션",
				format: "kinetic-infographic",
				characterMode: "none",
				stack: "reelforge",
				prompt: "Clean editorial motion graphics",
			},
		],
	});

	expect(created.lookbook.frames[0]!.previewMode).toBe("flow-image");
	expect(created.lookbook.frames[1]!.previewMode).toBe("flow-image");
	expect(created.lookbook.frames[2]!.previewMode).toBe("code-preview");

	expect(() =>
		createLookbook(dataDir, {
			slug: "mix-lb",
			topic: "중복",
			platform: "shorts",
			frames: created.lookbook.frames.map(f => ({
				label: f.label,
				format: f.format,
				characterMode: f.characterMode,
				stack: f.stack,
				prompt: f.prompt,
			})),
		}),
	).toThrow(/--overwrite/);

	const dry = await renderLookbook(dataDir, "mix-lb", { dryRun: true, repoRoot: REPO_ROOT });
	expect(dry.commands.length).toBe(2);
	expect(dry.commands[0]).toContain("--style");
	expect(dry.commands[0]![dry.commands[0]!.indexOf("--style") + 1]).toBe("illustration");
	expect(dry.commands[1]![dry.commands[1]!.indexOf("--style") + 1]).toBe("3d");
	expect(dry.skippedCodeFrames.map(s => s.index)).toEqual([3]);

	const fakeImg = join(dataDir, "frame-1.png");
	writeFileSync(fakeImg, "png", "utf8");
	let runCalls = 0;
	const first = await renderLookbook(dataDir, "mix-lb", {
		frame: 1,
		repoRoot: REPO_ROOT,
		runner: async (_req: LookbookRenderRequest) => {
			runCalls++;
			return { ok: true, imagePath: fakeImg, projectId: "p1", assetId: "a1" };
		},
	});
	expect(first.ok).toBe(true);
	expect(runCalls).toBe(1);

	const cached = await renderLookbook(dataDir, "mix-lb", {
		frame: 1,
		repoRoot: REPO_ROOT,
		runner: async () => {
			runCalls++;
			return { ok: true, imagePath: fakeImg };
		},
	});
	expect(cached.commands).toEqual([]);
	expect(runCalls).toBe(1);

	rmSync(fakeImg, { force: true });
	const reRendered = await renderLookbook(dataDir, "mix-lb", {
		frame: 1,
		repoRoot: REPO_ROOT,
		runner: async () => {
			runCalls++;
			writeFileSync(fakeImg, "png2", "utf8");
			return { ok: true, imagePath: fakeImg };
		},
	});
	expect(reRendered.ok).toBe(true);
	expect(runCalls).toBe(2);
	expect(getLookbook(dataDir, "mix-lb")?.frames[0]!.status).toBe("rendered");
});

test("CLI 파서 및 디스패처가 하이픈 값, --frame -1 거부, --notes='' 초기화를 정확히 처리해요", async () => {
	const parsed = parseVideoArgs(["bible", "create", "s1", "--notes", "-14 LUFS 확인", "--json"]);
	expect(parsed.flags.notes).toBe("-14 LUFS 확인");
	expect(parsed.flags.json).toBe(true);
	expect(parsed.pos).toEqual(["bible", "create", "s1"]);

	expect(() => parseVideoArgs(["lookbook", "render", "lb1", "--frame", "--json"])).toThrow(/값이 필요/);

	const dataDir = makeTempDir();
	const framesFile = join(dataDir, "frames.json");
	writeFileSync(
		framesFile,
		JSON.stringify([
			{
				label: "클린 시안",
				format: "kinetic-infographic",
				characterMode: "hybrid-ai-code",
				stack: "hybrid-flow-reelforge",
				prompt: "Bold editorial geometric infographic hero sculpture on dark slate backdrop, crisp studio lighting, no text",
			},
		]),
		"utf8",
	);

	let called = 0;
	const deps = {
		dataDir,
		repoRoot: REPO_ROOT,
		lookbookRunner: async (req: LookbookRenderRequest) => {
			called++;
			return { ok: true, imagePath: join(dataDir, `cli-${req.frame.index}.png`) };
		},
	};

	const lc = await dispatchVideoCli([
		"lookbook",
		"create",
		"econ-v1",
		"--topic",
		"60초 경제 쇼츠",
		"--platform",
		"shorts",
		"--frames-file",
		framesFile,
	], deps);
	expect(lc.code).toBe(0);

	for (const bad of ["-1", "0", "abc"]) {
		const res = await dispatchVideoCli(["lookbook", "render", "econ-v1", "--frame", bad, "--json"], deps);
		expect(res.code).toBe(1);
		expect(res.asJson).toBe(true);
	}
	const missingFrameVal = await dispatchVideoCli(["lookbook", "render", "econ-v1", "--frame", "--json"], deps);
	expect(missingFrameVal.code).toBe(1);
	expect(called).toBe(0);

	const bc = await dispatchVideoCli([
		"bible",
		"create",
		"econ-shorts",
		"--name",
		"경제 쇼츠",
		"--platform",
		"shorts",
		"--format",
		"kinetic-infographic",
		"--character-mode",
		"none",
		"--stack",
		"code-python",
		"--code-style",
		"matplotlib",
		"--notes",
		"-14 LUFS 확인",
	], deps);
	expect(bc.code).toBe(0);
	expect(getBible(dataDir, "econ-shorts")?.notes).toBe("-14 LUFS 확인");
	expect(getBible(dataDir, "econ-shorts")?.codeStyle).toBe("matplotlib");

	const cleared = await dispatchVideoCli(["bible", "update", "econ-shorts", "--notes=", "--code-style="], deps);
	expect(cleared.code).toBe(0);
	expect(getBible(dataDir, "econ-shorts")?.notes).toBeUndefined();
	expect(getBible(dataDir, "econ-shorts")?.codeStyle).toBeUndefined();

	const craftBible = await dispatchVideoCli([
		"bible",
		"create",
		"craft-series",
		"--name",
		"크래프트 시리즈",
		"--platform",
		"shorts",
		"--format",
		"kinetic-infographic",
		"--character-mode",
		"none",
		"--stack",
		"code-remotion",
		"--motion-preset",
		"energetic_shorts",
		"--audio-preset",
		"shorts_punchy",
		"--fx-preset",
		"anime_pop",
		"--json",
	], deps);
	expect(craftBible.code).toBe(0);
	const savedCraft = getBible(dataDir, "craft-series")!;
	expect(savedCraft.motionPreset).toBe("energetic_shorts");
	expect(savedCraft.audioPreset).toBe("shorts_punchy");
	expect(savedCraft.fxPreset).toBe("anime_pop");

	const craftBrief = compileEpisodeBrief(savedCraft, { episode: "1화 리듬 컷", durationSec: 45, repoRoot: REPO_ROOT });
	expect(craftBrief.craft.motionPreset).toBe("energetic_shorts");
	expect(craftBrief.craft.audioPreset).toBe("shorts_punchy");
	expect(craftBrief.craft.fxPreset).toBe("anime_pop");
	expect(craftBrief.briefMarkdown).toContain("크래프트 파이프라인");
	expect(craftBrief.briefMarkdown).toContain("--preset anime_pop");

	const badCraft = await dispatchVideoCli([
		"bible",
		"update",
		"craft-series",
		"--fx-preset",
		"nonexistent_fx",
		"--json",
	], deps);
	expect(badCraft.code).toBe(1);

	const clearedCraft = await dispatchVideoCli([
		"bible",
		"update",
		"craft-series",
		"--motion-preset=",
		"--audio-preset=",
		"--fx-preset=",
	], deps);
	expect(clearedCraft.code).toBe(0);
	expect(getBible(dataDir, "craft-series")?.fxPreset).toBeUndefined();

	const exprBible = await dispatchVideoCli([
		"bible",
		"create",
		"char-series",
		"--name",
		"캐릭터 시리즈",
		"--platform",
		"youtube",
		"--format",
		"character-story-mv",
		"--character-mode",
		"hybrid-ai-code",
		"--stack",
		"hybrid-flow-remotion",
		"--expression-range",
		"subtle",
		"--character-detail",
		"6등신, 갈색 웨이브 숏컷, 호박색 눈, 옐로우 니트 가디건, 2D 균일 선화",
		"--json",
	], deps);
	expect(exprBible.code).toBe(0);
	const savedChar = getBible(dataDir, "char-series")!;
	expect(savedChar.expressionRange).toBe("subtle");
	expect(savedChar.characterDetail).toContain("옐로우 니트 가디건");

	const defaultExpr = createBible(dataDir, {
		slug: "default-expr-series",
		name: "기본 표정 시리즈",
		platform: "shorts",
		format: "host-explainer",
		characterMode: "mascot-overlay",
		stack: "hybrid-flow-remotion",
	});
	expect(defaultExpr.expressionRange).toBe("natural");

	const updatedExpr = await dispatchVideoCli([
		"bible",
		"update",
		"char-series",
		"--expression-range",
		"expressive",
		"--json",
	], deps);
	expect(updatedExpr.code).toBe(0);
	expect(getBible(dataDir, "char-series")?.expressionRange).toBe("expressive");

	const badExpr = await dispatchVideoCli([
		"bible",
		"update",
		"char-series",
		"--expression-range",
		"extreme_cartoon",
		"--json",
	], deps);
	expect(badExpr.code).toBe(1);

	const charBrief = compileEpisodeBrief(getBible(dataDir, "char-series")!, { episode: "1화 인사", repoRoot: REPO_ROOT });
	expect(charBrief.briefMarkdown).toContain("On-Model 표정 (expressive)");
	expect(charBrief.briefMarkdown).toContain("옐로우 니트 가디건");
	expect(charBrief.briefMarkdown).toContain("AI Unslop");
	expect(charBrief.briefMarkdown).toContain("3-Tier 합성");
});

test("스택 능력 매트릭스·buildStackComparison·lookbook --decision-card 보강을 검증해요", async () => {
	for (const stack of TECH_STACKS) {
		expect(stack.notFor.length).toBeGreaterThanOrEqual(2);
		expect(stack.visualCeiling.trim().length).toBeGreaterThan(5);
		expect(stack.motionProfile.trim().length).toBeGreaterThan(5);
		expect(["frame-exact", "beat-approx", "cut-level"]).toContain(stack.syncPrecision);
		expect(["fast", "medium", "heavy"]).toContain(stack.turnaround);
		expect(["flow-lookbook", "pilot-3frame", "style-compare"]).toContain(stack.previewStrategy);
	}
	expect(TECH_STACKS.find(s => s.id === "flow-studio")?.notFor.some(n => n.includes("한글"))).toBe(true);
	expect(TECH_STACKS.find(s => s.id === "flow-studio")?.upgradeTo).toBe("hybrid-flow-remotion");

	const dataDir = "/virtual/dotz-compare";
	const repoRoot = "/virtual/repo-compare";
	const enabledMd = "---\nname: F\nwhat: W\ntrigger: 메시지 도착\nstage: orchestrator\nenabled: true\n---\n";
	const existing = new Set([
		join(repoRoot, "features", "flow-studio", "bin", "flow.ts"),
		join(repoRoot, "features", "flow-studio", "feature.md"),
		join(repoRoot, "features", "reelforge", "bin", "reelforge.ts"),
		join(repoRoot, "features", "reelforge", "feature.md"),
	]);
	const bins: Record<string, string | null> = {
		ffmpeg: "/usr/bin/ffmpeg",
		ffprobe: "/usr/bin/ffprobe",
		python3: "/usr/bin/python3",
		bun: "/usr/bin/bun",
		node: "/usr/bin/node",
		npx: "/usr/bin/npx",
		aside: "/usr/bin/aside",
		blender: null,
		manim: null,
	};
	const env = probeVideoEnv(dataDir, repoRoot, {
		whichFn: bin => bins[bin] ?? null,
		existsFn: p => existing.has(p),
		readFileFn: p => (existing.has(p) ? enabledMd : null),
	});

	const infoComp = buildStackComparison(env, {
		format: "kinetic-infographic",
		characterMode: "none",
		platform: "shorts",
		includeSetupNeeded: true,
		maxOptions: 3,
	});
	expect(infoComp.options.length).toBe(3);
	expect(infoComp.recommended?.ready).toBe(true);
	expect(infoComp.recommended?.role).toBe("recommended");
	expect(infoComp.alternatives.length).toBe(2);
	const families = new Set(infoComp.options.map(o => o.family));
	expect(families.size).toBeGreaterThanOrEqual(2);
	expect(infoComp.decisionCardLines.some(l => l.includes("1순위 추천"))).toBe(true);
	expect(infoComp.decisionCardLines.some(l => l.includes("강점 vs 한계"))).toBe(true);

	const readyOnly = buildStackComparison(env, {
		format: "kinetic-infographic",
		characterMode: "none",
		includeSetupNeeded: false,
		maxOptions: 3,
	});
	expect(readyOnly.options.every(o => o.ready)).toBe(true);

	const cgComp = buildStackComparison(env, {
		format: "character-story-mv",
		characterMode: "3d-cg",
		platform: "youtube",
		includeSetupNeeded: true,
		maxOptions: 3,
	});
	expect(cgComp.recommended?.ready).toBe(true);
	const blenderOpt = cgComp.options.find(o => o.stack === "code-blender");
	if (blenderOpt) {
		expect(blenderOpt.ready).toBe(false);
		expect(blenderOpt.setupCommand).toContain("blender");
		expect(blenderOpt.setupEstimate).toContain("분");
	}

	const tmpDir = makeTempDir();
	const created = createLookbook(tmpDir, {
		slug: "card-enriched",
		topic: "경제 요약 쇼츠",
		platform: "shorts",
		decisionCardMarkdown: "## 후보 비교 메모",
		env,
		frames: [
			{
				label: "하이브리드 안",
				format: "host-explainer",
				characterMode: "hybrid-ai-code",
				stack: "hybrid-flow-remotion",
				flowStyle: "webtoon_motion",
				prompt: "Clean editorial studio host desk, bright soft lighting, no text",
			},
			{
				label: "HTML 모션 안",
				format: "kinetic-infographic",
				characterMode: "none",
				stack: "reelforge",
				prompt: "Minimal typography cards",
			},
		],
	});
	const card = created.lookbook.decisionCardMarkdown ?? "";
	expect(card).toContain("## 후보 비교 메모");
	expect(card).toContain("#1 하이브리드 안");
	expect(card).toContain("즉시 실행 가능");
	expect(card).toContain("#2 HTML 모션 안");
	expect(card).toContain("설치 필요");
	expect(card).toContain("한계:");

	const standaloneCard = buildLookbookDecisionCard(created.lookbook.frames, { topic: "경제 요약 쇼츠", platform: "shorts" });
	expect(standaloneCard).toContain("Flow 시안 즉시 생성");
	expect(standaloneCard).toContain("코드 3프레임 사전 렌더");

	// Option 1 overhaul: Flow image/layer assets + 2.5D compositing is 1st-priority default for story/host/essay/live
	for (const fmt of ["character-story-mv", "host-explainer", "illustrated-essay", "live-motion-overlay"] as const) {
		const comp = buildStackComparison(env, { format: fmt, platform: "youtube", maxOptions: 3 });
		expect(comp.recommended?.stack).toBe("hybrid-flow-remotion");
		expect(comp.recommended?.stack).not.toBe("flow-studio");
		expect(comp.recommended?.stack).not.toBe("code-blender");
	}
	expect(env.stackNotes["code-blender"]).toContain("프리미티브 모델링 금지");
	expect(env.stackNotes["hybrid-flow-remotion"]).toContain("video.ts compose");
});
