import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileImagePrompt, compileVideoPrompt } from "../lib/meta-prompt.ts";
import {
	assembleSceneReferenceSlots,
	compileSceneKeyframePrompt,
	planStory,
	runStoryAudit,
	storyWorkspaceDir,
	updateStoryScene,
} from "../lib/storyboard.ts";
import {
	attachCharacterRef,
	buildCharacterLockPrompt,
	compileCharacterExpressionAssetPrompt,
	compileCharacterSheetPrompt,
	createCharacter,
	createWorld,
	lockCharacter,
	ON_MODEL_EXPRESSION_PRESETS,
	setWorldLocation,
	updateCharacter,
} from "../lib/studio-bible.ts";
import {
	auditCopyUnslop,
	auditTransitionRestraint,
	auditUnslopPrompt,
	buildUnslopNegativeBlock,
} from "../lib/unslop.ts";
import { buildStyleConsistencyLock, listVideoStyleBlueprints } from "../lib/video-styles.ts";
import { measureClipSignalStats, runSceneVisualQc, runStoryVisualContinuityQc } from "../lib/visual-qc.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-flow-unslop-"));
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

describe("AI unslop prompt, style negatives, copy, and transition restraint", () => {
	test("auditUnslopPrompt catches buzzwords, plastic sheen, text/hand/halo/expression risks, and missing grounding", () => {
		const sloppy =
			"Hyperrealistic 8k masterpiece trending on artstation, unreal engine volumetric godrays, flawless porcelain skin with neon purple and teal glow, glowing white outline around subject, exaggerated screaming jaw with bulging eyes, typing text on a phone screen text";
		const res = auditUnslopPrompt(sloppy);
		expect(res.clean).toBe(false);
		const codes = res.issues.map(i => i.code);
		expect(codes).toContain("AI_SLOP_BUZZWORDS");
		expect(codes).toContain("PLASTIC_SHEEN_RISK");
		expect(codes).toContain("IN_FRAME_TEXT_RISK");
		expect(codes).toContain("ANATOMY_HAND_RISK");
		expect(codes).toContain("STICKER_HALO_RISK");
		expect(codes).toContain("EXAGGERATED_EXPRESSION_BREAK");

		const ungrounded = auditUnslopPrompt("A small blue house standing alone in a quiet empty place");
		expect(ungrounded.hasPhysicalGrounding).toBe(false);
		expect(ungrounded.issues.some(i => i.code === "MISSING_PHYSICAL_GROUNDING")).toBe(true);

		const grounded = auditUnslopPrompt(
			"Medium shot on 50mm f/2.0 prime lens, afternoon window key light casting soft directional shadow across matte ceramic mug and woven linen tablecloth.",
		);
		expect(grounded.clean).toBe(true);
		expect(grounded.hasPhysicalGrounding).toBe(true);
		expect(grounded.score).toBe(100);
	});

	test("buildUnslopNegativeBlock tailors constraints by style and all compiled prompts & 10 style blueprints stay slop-free", () => {
		expect(buildUnslopNegativeBlock("photoreal")).toContain("waxy plastic skin");
		expect(buildUnslopNegativeBlock("photoreal")).toContain("over-smoothed pores");
		expect(buildUnslopNegativeBlock("anime_feature")).toContain("inconsistent line weight");
		expect(buildUnslopNegativeBlock("webtoon_motion")).toContain("garbled signs");
		expect(buildUnslopNegativeBlock("pixar_3d")).toContain("generic stock plastic shine");
		expect(buildUnslopNegativeBlock("clay_stopmotion")).toContain("floating limbs");

		const img = compileImagePrompt({ subject: "성수동 우드 테이블 위 세라믹 찻잔", style: "photoreal" });
		const imgAudit = auditUnslopPrompt(img.prompt);
		expect(imgAudit.issues.filter(i => i.code === "AI_SLOP_BUZZWORDS" || i.code === "PLASTIC_SHEEN_RISK")).toHaveLength(0);
		expect(img.prompt).toContain("waxy plastic skin");

		const vid = compileVideoPrompt({ subject: "아침 창가에서 커피를 내리는 바리스타", camera: "slow_zoom" });
		const vidAudit = auditUnslopPrompt(vid.prompt);
		expect(vidAudit.issues.filter(i => i.code === "AI_SLOP_BUZZWORDS" || i.code === "PLASTIC_SHEEN_RISK")).toHaveLength(0);

		for (const bp of listVideoStyleBlueprints()) {
			const lock = buildStyleConsistencyLock(bp.id);
			const bpAudit = auditUnslopPrompt(lock.lockBlock, { checkPhysicalGrounding: false });
			expect(bpAudit.issues.filter(i => i.code === "AI_SLOP_BUZZWORDS" || i.code === "PLASTIC_SHEEN_RISK")).toHaveLength(0);
			const trAudit = auditTransitionRestraint(
				bp.shotChoreography.map((slot, idx) => ({ sceneNumber: idx + 1, transition: slot.transition })),
			);
			expect(trAudit.passed).toBe(true);
			expect(trAudit.nonCutRatio).toBeLessThanOrEqual(0.35);
			expect(trAudit.maxNonCutRun).toBeLessThan(3);
		}
	});

	test("auditCopyUnslop detects Korean and English AI clichés and passes natural copy", () => {
		const bad = auditCopyUnslop([
			"혁신적인 기술로 미래를 여는 놀라운 여정을 지금 바로 만나보세요",
			"Unlock the power of this game-changer for a seamless journey",
		]);
		expect(bad.clean).toBe(false);
		expect(bad.findings).toHaveLength(2);
		expect(bad.findings[0]!.matchedPhrases).toContain("혁신적인");
		expect(bad.findings[0]!.matchedPhrases).toContain("지금 바로 만나보세요");
		expect(bad.findings[1]!.matchedPhrases.map(s => s.toLowerCase())).toContain("unlock the power");
		expect(bad.findings[1]!.matchedPhrases.map(s => s.toLowerCase())).toContain("game-changer");

		const good = auditCopyUnslop(["아침 7시, 오븐 문을 열자 버터 향이 골목까지 퍼졌다", "Fresh bread hits the cooling rack at dawn"]);
		expect(good.clean).toBe(true);
		expect(good.score).toBe(100);
	});

	test("auditTransitionRestraint flags >35% non-cut ratio and blocks 3 consecutive non-cut transitions", () => {
		const soup = auditTransitionRestraint([
			{ sceneNumber: 1, transition: "cut" },
			{ sceneNumber: 2, transition: "wipe_left" },
			{ sceneNumber: 3, transition: "slide_left" },
			{ sceneNumber: 4, transition: "dissolve" },
		]);
		expect(soup.passed).toBe(false);
		expect(soup.maxNonCutRun).toBe(3);
		expect(soup.nonCutRatio).toBe(1);
		expect(soup.issues.map(i => i.code)).toContain("TRANSITION_SOUP_STREAK");
		expect(soup.issues.map(i => i.code)).toContain("TRANSITION_SOUP_RATIO");
		expect(soup.issues.find(i => i.code === "TRANSITION_SOUP_STREAK")?.severity).toBe("error");

		const restrained = auditTransitionRestraint([
			{ sceneNumber: 1, transition: "cut" },
			{ sceneNumber: 2, transition: "cut" },
			{ sceneNumber: 3, transition: "match_frame" },
			{ sceneNumber: 4, transition: "dissolve" },
		]);
		expect(restrained.passed).toBe(true);
		expect(restrained.nonCutRatio).toBeLessThanOrEqual(0.35);
	});
});

describe("character detailSpec, on-model expressions, reference priority, and story consistency audit", () => {
	test("persists detailSpec and expressionRange, injects immutable tokens and on-model head-anchor rules into sheets and swap assets", () => {
		const dir = makeTempDir();
		const world = createWorld(dir, {
			id: "warm-studio",
			name: "따뜻한 스튜디오",
			stylePreset: "webtoon_motion",
			styleGuide: "Cozy matte gouache 2D character art with uniform dark-brown outline",
		});

		const created = createCharacter(dir, {
			id: "tori",
			name: "토리",
			worldId: "warm-studio",
			visualLock: "Cheerful young ceramicist character with round warm face",
			detailSpec: {
				proportions: "3-head stylized proportion, compact shoulders",
				hair: "chestnut bob cut, 6:4 side part, soft wispy bangs",
				eyes: "almond dark-brown iris, calm gentle upper lash",
				skinOrSurface: "warm fair matte gouache skin tone, soft peach cheek",
				outfitDetails: "cream linen apron over sage knit sweater, brown leather loafers",
				signatureProps: "brass hairpin on left bangs",
				lineworkOrRender: "uniform 2px dark-brown ink outline, flat two-tone cel shade",
			},
			expressionRange: "natural",
		});
		expect(created.detailSpec?.hair).toContain("6:4 side part");
		expect(created.expressionRange).toBe("natural");

		const updated = updateCharacter(dir, "tori", {
			detailSpec: { signatureProps: "brass hairpin on left bangs and ceramic mug" },
			expressionRange: "subtle",
		});
		expect(updated.detailSpec?.hair).toContain("6:4 side part");
		expect(updated.detailSpec?.signatureProps).toContain("ceramic mug");
		expect(updated.expressionRange).toBe("subtle");

		const lockPrompt = buildCharacterLockPrompt(updated);
		expect(lockPrompt).toContain("Proportions: 3-head stylized proportion");
		expect(lockPrompt).toContain("Hair: chestnut bob cut");
		expect(lockPrompt).toContain("Eyes: almond dark-brown iris");
		expect(lockPrompt).toContain("Linework/Render: uniform 2px dark-brown ink outline");
		expect(lockPrompt).toContain("On-Model Expression Lock (subtle)");

		const exprSheet = compileCharacterSheetPrompt(updated, world, "expressions");
		expect(exprSheet.prompt).toContain("Character On-Model Expression Sheet");
		expect(exprSheet.prompt).toContain("Head Anchor Alignment for Swap Assets");
		expect(exprSheet.prompt).toContain("locked horizontal eye-line height");
		expect(exprSheet.prompt).toContain("exaggerated screaming jaw");
		expect(exprSheet.prompt).toContain("bulging eyes");
		expect(Object.keys(ON_MODEL_EXPRESSION_PRESETS)).toEqual([
			"neutral",
			"warm_smile",
			"gentle_laugh",
			"singing_open",
			"curious_focus",
			"soft_surprise",
			"eyes_closed_blink",
		]);

		const swapAsset = compileCharacterExpressionAssetPrompt(updated, world, "singing_open", { transparent: true });
		expect(swapAsset.aspect).toBe("1:1");
		expect(swapAsset.prompt).toContain("Single On-Model Expression Swap Asset");
		expect(swapAsset.prompt).toContain("singing_open");
		expect(swapAsset.prompt).toContain("fixed horizontal eye-line alignment");
		expect(swapAsset.prompt).toContain("clean alpha cutout edges");
	});

	test("prioritizes turnaround > portrait > expressions > prev last frame / location deterministically without duplicates", () => {
		const dir = makeTempDir();
		const turnaround = join(dir, "turnaround.png");
		const portrait = join(dir, "portrait.png");
		const expressions = join(dir, "expressions.png");
		const locRef = join(dir, "loc.png");
		const board = join(dir, "board.png");
		for (const p of [turnaround, portrait, expressions, locRef, board]) writeFileSync(p, "PNG");

		const world = createWorld(dir, {
			id: "w1",
			name: "월드1",
			styleGuide: "Matte 2D editorial art",
			styleBoardPath: board,
		});
		const worldWithLoc = setWorldLocation(dir, "w1", "bakery", {
			name: "빵집",
			description: "Sunlit wooden bakery counter",
			refPath: locRef,
		});
		const char = createCharacter(dir, {
			id: "momo",
			name: "모모",
			worldId: "w1",
			visualLock: "Short-haired cat baker",
			refs: { heroPortrait: portrait, turnaround, expressions },
		});

		const story = planStory(dir, {
			id: "bakery-ep",
			title: "모모의 아침",
			premise: "모모가 따뜻한 빵을 굽고 손님을 맞이한다",
			worldId: "w1",
			characterIds: ["momo"],
			sceneCount: 2,
		});
		const chainFrame = join(storyWorkspaceDir(dir, "bakery-ep"), "chain-from-s1.png");
		writeFileSync(chainFrame, "PNG");
		const updated = updateStoryScene(dir, "bakery-ep", 2, { location: "bakery" });

		const slots = assembleSceneReferenceSlots({
			characters: [char],
			world: worldWithLoc,
			location: "bakery",
			prevLastFramePath: chainFrame,
			prevKeyframePath: portrait,
			maxSlots: 4,
		});
		expect(slots).toEqual([turnaround, portrait, expressions, chainFrame]);

		const slots5 = assembleSceneReferenceSlots({
			characters: [char],
			world: worldWithLoc,
			location: "bakery",
			prevLastFramePath: chainFrame,
			prevKeyframePath: portrait,
			maxSlots: 5,
		});
		expect(slots5).toEqual([turnaround, portrait, expressions, chainFrame, locRef]);

		const kfCompiled = compileSceneKeyframePrompt(dir, updated, updated.scenes[1]!);
		expect(kfCompiled.ingredientPaths).toEqual([turnaround, portrait, expressions, chainFrame]);
		expect(world.id).toBe("w1");
	});

	test("runStoryAudit catches locked character without sheets, >6s unanchored scene, outfit/lighting jumps, copy slop, expression break, and transition soup", () => {
		const dir = makeTempDir();
		createCharacter(dir, {
			id: "hana",
			name: "하나",
			visualLock: "Korean barista with navy apron",
			outfits: { work: "navy apron", casual: "beige trench coat" },
		});
		lockCharacter(dir, "hana", true);

		const story = planStory(dir, {
			id: "audit-fail-ep",
			title: "혁신적인 커피의 놀라운 여정",
			premise: "하나가 카페에서 커피를 내린다",
			characterIds: ["hana"],
			scenes: [
				{
					title: "1씬",
					durationSec: 8,
					characterIds: ["hana"],
					outfit: "work",
					location: "cafe",
					lighting: "Warm golden afternoon window sunlight",
					visualDescription: "하나가 창가에서 커피를 내리며 exaggerated screaming jaw와 bulging eyes로 웃는다",
					action: "에스프레소를 추출한다",
					shotSize: "mcu",
					camera: "dolly_in",
					transition: "cut",
					beats: { opening: "입장", action: "추출", settle: "정지" },
				},
				{
					title: "2씬",
					durationSec: 5,
					characterIds: ["hana"],
					outfit: "casual",
					location: "cafe",
					lighting: "Cold blue neon midnight fluorescent lighting",
					visualDescription: "하나가 hyperrealistic 8k masterpiece 느낌으로 잔을 건넨다",
					action: "잔을 테이블에 올린다",
					dialogue: "지금 바로 만나보세요",
					shotSize: "cu",
					camera: "orbit",
					transition: "wipe_left",
					beats: { opening: "다가감", action: "전달", settle: "미소" },
				},
				{
					title: "3씬",
					durationSec: 5,
					characterIds: ["hana"],
					outfit: "casual",
					location: "cafe",
					lighting: "Cold blue neon midnight fluorescent lighting",
					visualDescription: "하나가 따뜻한 미소로 고개를 끄덕이며 손님을 바라본다",
					action: "인사한다",
					shotSize: "ms",
					camera: "pan",
					transition: "slide_left",
					beats: { opening: "시선", action: "인사", settle: "여운" },
				},
				{
					title: "4씬",
					durationSec: 5,
					characterIds: ["hana"],
					outfit: "casual",
					location: "cafe",
					lighting: "Cold blue neon midnight fluorescent lighting",
					visualDescription: "하나가 카운터 정리 후 창밖을 바라보며 마무리한다",
					action: "마무리",
					shotSize: "ws",
					camera: "dolly_out",
					transition: "dissolve",
					beats: { opening: "정리", action: "시선", settle: "엔딩" },
				},
			],
		});

		const report = runStoryAudit(story, dir);
		expect(report.ready).toBe(false);
		const codes = report.issues.map(i => i.code);
		expect(codes).toContain("LOCKED_CHARACTER_NO_SHEETS");
		expect(codes).toContain("LONG_CHARACTER_SCENE_NO_ANCHOR");
		expect(codes).toContain("CHARACTER_OUTFIT_JUMP");
		expect(codes).toContain("SCENE_LIGHTING_JUMP");
		expect(codes).toContain("AI_COPY_SLOP");
		expect(codes).toContain("AI_SLOP_BUZZWORDS");
		expect(codes).toContain("EXAGGERATED_EXPRESSION_BREAK");
		expect(codes).toContain("TRANSITION_SOUP_STREAK");
		expect(codes).toContain("TRANSITION_SOUP_RATIO");

		const portrait = join(dir, "hana-portrait.png");
		const turnaround = join(dir, "hana-turn.png");
		writeFileSync(portrait, "PNG");
		writeFileSync(turnaround, "PNG");
		attachCharacterRef(dir, "hana", "heroPortrait", portrait);
		attachCharacterRef(dir, "hana", "turnaround", turnaround);
		const cleanStory = planStory(dir, {
			id: "audit-pass-ep",
			title: "오후 세 시의 드립 커피",
			premise: "하나가 성수동 창가에서 핸드드립을 내린다",
			characterIds: ["hana"],
			scenes: [
				{
					title: "오프닝",
					durationSec: 7,
					characterIds: ["hana"],
					outfit: "work",
					location: "cafe",
					lighting: "Warm afternoon window sunlight",
					visualDescription: "하나가 주전자로 천천히 물을 붓고 원두가 부풀어 오른다",
					action: "핸드드립 추출",
					shotSize: "mcu",
					camera: "dolly_in",
					transition: "cut",
					renderMode: "chain_last_frame",
					continuityAnchor: { eyeLine: "left_to_right", lightingMatch: "Warm window light" },
					beats: { opening: "주전자 들기", action: "물 붓기", settle: "호흡" },
				},
				{
					title: "마무리",
					durationSec: 5,
					characterIds: ["hana"],
					outfit: "work",
					location: "cafe",
					lighting: "Warm afternoon window sunlight",
					visualDescription: "하나가 머그컵을 우드 테이블에 내려놓고 잔잔히 미소 짓는다",
					action: "컵 내려놓기",
					shotSize: "cu",
					camera: "slow_zoom",
					transition: "cut",
					beats: { opening: "컵 이동", action: "내려놓기", settle: "미소" },
				},
			],
		});
		const cleanReport = runStoryAudit(cleanStory, dir);
		expect(cleanReport.ready).toBe(true);
		expect(cleanReport.issues.filter(i => i.code === "LONG_CHARACTER_SCENE_NO_ANCHOR")).toHaveLength(0);
		expect(cleanReport.issues.filter(i => i.code === "LOCKED_CHARACTER_NO_SHEETS")).toHaveLength(0);
	});

	test("CLI character create supports --detail-json and --expression-range flags", () => {
		const dir = makeTempDir();
		const cliPath = join(import.meta.dir, "..", "bin", "flow.ts");
		const proc = Bun.spawnSync(
			[
				"bun",
				cliPath,
				"character",
				"create",
				"sora",
				"--name",
				"소라",
				"--visual-lock",
				"Korean illustrator in olive cardigan",
				"--detail-json",
				JSON.stringify({ hair: "black low bun", eyes: "dark espresso eyes" }),
				"--props",
				"tortoiseshell glasses",
				"--expression-range",
				"subtle",
				"--data-dir",
				dir,
				"--json",
			],
			{ stdout: "pipe", stderr: "pipe", timeout: 15_000, env: { ...process.env, DOTZ_DIR: dir } },
		);
		expect(proc.exitCode).toBe(0);
		const parsed = JSON.parse(Buffer.from(proc.stdout).toString("utf8")) as {
			ok: boolean;
			character: { detailSpec?: Record<string, string>; expressionRange?: string };
		};
		expect(parsed.ok).toBe(true);
		expect(parsed.character.detailSpec?.hair).toBe("black low bun");
		expect(parsed.character.detailSpec?.signatureProps).toBe("tortoiseshell glasses");
		expect(parsed.character.expressionRange).toBe("subtle");
	});
});

describe("visual-qc ffmpeg signalstats continuity, sheen risk, and drifted scene detection", () => {
	function makeColorClip(outPath: string, hexColor: string): void {
		const res = Bun.spawnSync(
			[
				"ffmpeg",
				"-y",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				`color=c=${hexColor}:s=320x180:d=1.0:r=24`,
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				outPath,
			],
			{ timeout: 20_000 },
		);
		expect(res.exitCode).toBe(0);
	}

	test("measureClipSignalStats and runStoryVisualContinuityQc score continuity, detect oversaturated AI sheen, and emit exact rerender commands", () => {
		const dir = makeTempDir();
		const warm1 = join(dir, "s1-warm.mp4");
		const warm2 = join(dir, "s2-warm.mp4");
		const coolDark = join(dir, "s3-cool-dark.mp4");
		const neonSlop = join(dir, "s4-neon-slop.mp4");

		makeColorClip(warm1, "0xC8A88C");
		makeColorClip(warm2, "0xC2A286");
		makeColorClip(coolDark, "0x263B59");
		makeColorClip(neonSlop, "0xCC22FF");

		const statsWarm = measureClipSignalStats(warm1);
		const statsNeon = measureClipSignalStats(neonSlop);
		expect(statsWarm).not.toBeNull();
		expect(statsNeon).not.toBeNull();
		expect(statsWarm!.slopSheenRisk).toBe("low");
		expect(statsNeon!.slopSheenRisk).toBe("high");

		const neonSceneQc = runSceneVisualQc({ clipPath: neonSlop, qcDir: join(dir, "qc-neon"), sceneNumber: 4 });
		expect(neonSceneQc.slopSheenRisk).toBe("high");
		expect(neonSceneQc.warnings.some(w => w.includes("과포화 AI 광택"))).toBe(true);

		const consistent = runStoryVisualContinuityQc({
			storySlug: "cozy-morning",
			scenes: [
				{ sceneNumber: 1, clipPath: warm1 },
				{ sceneNumber: 2, clipPath: warm2 },
			],
		});
		expect(consistent.passed).toBe(true);
		expect(consistent.continuityScore).toBeGreaterThanOrEqual(90);
		expect(consistent.slopSheenRisk).toBe("low");
		expect(consistent.driftedScenes).toEqual([]);
		expect(consistent.rerenderCommands).toEqual([]);

		const drifted = runStoryVisualContinuityQc({
			storySlug: "cozy-morning",
			scenes: [
				{ sceneNumber: 1, clipPath: warm1 },
				{ sceneNumber: 2, clipPath: warm2 },
				{ sceneNumber: 3, clipPath: coolDark },
				{ sceneNumber: 4, clipPath: neonSlop },
			],
		});
		expect(drifted.passed).toBe(false);
		expect(drifted.continuityScore).toBeLessThan(70);
		expect(drifted.slopSheenRisk).toBe("high");
		expect(drifted.driftedScenes).toContain(3);
		expect(drifted.driftedScenes).toContain(4);
		expect(drifted.rerenderCommands).toContain("story render cozy-morning --scene 3 --force");
		expect(drifted.rerenderCommands).toContain("story render cozy-morning --scene 4 --force");
	});
});
