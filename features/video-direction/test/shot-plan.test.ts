import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBible, lockBible } from "../lib/bible.ts";
import { parseMixCuesJson } from "../lib/audio.ts";
import { AUDIO_PRESETS, MOTION_PRESETS } from "../lib/catalog.ts";
import { dispatchVideoCli } from "../lib/cli.ts";
import {
	buildPilotGate,
	deriveShotPlanTiming,
	lintShotPlan,
	type ShotPlan,
} from "../lib/shot-plan.ts";
import { analyzePcmFeatures, type SyncAnalysisResult } from "../lib/sync.ts";

const FEATURE = join(import.meta.dir, "..");
const REPO_ROOT = join(FEATURE, "..", "..");
const createdTmp: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dotz-test-shot-plan-"));
	createdTmp.push(dir);
	return dir;
}

afterEach(() => {
	while (createdTmp.length > 0) {
		rmSync(createdTmp.pop()!, { recursive: true, force: true });
	}
});

function makeSyncMapFixture(): SyncAnalysisResult {
	return {
		ok: true,
		inputPath: "/virtual/narration.wav",
		durationSec: 9.0,
		fps: 30,
		bpm: 120,
		onsetsSec: [0.5, 2.5, 5.5],
		onsetFrames: [15, 75, 165],
		beatsSec: [0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5, 8.0, 8.5, 9.0],
		beatFrames: [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225, 240, 255, 270],
		speechSegments: [
			{ startSec: 0.1, endSec: 2.3, startFrame: 3, endFrame: 69 },
			{ startSec: 2.6, endSec: 5.4, startFrame: 78, endFrame: 162 },
			{ startSec: 5.9, endSec: 8.8, startFrame: 177, endFrame: 264 },
		],
		silenceSegments: [
			{ startSec: 2.3, endSec: 2.6, startFrame: 69, endFrame: 78 },
			{ startSec: 5.4, endSec: 5.9, startFrame: 162, endFrame: 177 },
		],
		energyCurve: [0.2, 0.8, 0.4],
		energyCurveSmooth: [0.5, 0.467, 0.6],
		energyCurveHz: 30,
		suggestedShotBoundsSec: [2.45, 5.65],
		subtitleCues: [
			{ index: 1, startSec: 0.1, endSec: 2.3, startFrame: 3, endFrame: 69, text: "첫 번째 훅 문장" },
			{ index: 2, startSec: 2.62, endSec: 5.4, startFrame: 79, endFrame: 162, text: "두 번째 전개 문장" },
			{ index: 3, startSec: 5.88, endSec: 8.8, startFrame: 176, endFrame: 264, text: "세 번째 결론 문장" },
		],
		suggestedCues: [],
		syncNote: "test",
	};
}

test("VD-PLAN-001 ~ VD-PLAN-007 모든 린트 규칙을 red -> green으로 검증해요", () => {
	const dir = makeTempDir();
	createBible(dir, {
		slug: "series-a",
		name: "테스트 시리즈",
		platform: "shorts",
		format: "kinetic-infographic",
		characterMode: "hybrid-ai-code",
		stack: "hybrid-flow-remotion",
		motionPreset: "energetic_shorts",
		audioPreset: "shorts_punchy",
		fxPreset: "anime_pop",
	});
	const lockedBible = lockBible(dir, "series-a", true);

	const badPlan: ShotPlan = {
		title: "결함 모음 플랜",
		platform: "youtube",
		mode: "audio-first",
		fps: 30,
		directionFreeze: {
			motionPreset: "cinematic_drift",
			audioPreset: "podcast_crisp",
			fxPreset: "vintage_16mm",
		},
		shots: [
			{
				id: "s01",
				beat: "opening",
				layerMode: "ai-plate",
				durationSec: 5.0,
				onScreenText: "AI가 직접 그리면 깨지는 한글",
				dataChart: { type: "bar", values: [10, 20] },
			},
			{
				id: "s02",
				beat: "mid-1",
				layerMode: "hybrid-3plane",
				durationSec: 9.0,
			},
			{
				id: "s03",
				beat: "mid-2",
				layerMode: "code-overlay",
				durationSec: 1.0,
				motionBeat: "zoom-in",
				sfxCues: [{ preset: "pop" }, { preset: "whoosh" }, { preset: "impact" }],
			},
			{
				id: "s04",
				beat: "silent-1",
				layerMode: "code-overlay",
				durationSec: 2.0,
				motionBeat: "slide",
			},
			{
				id: "s05",
				beat: "silent-2",
				layerMode: "code-overlay",
				durationSec: 2.0,
				motionBeat: "slide",
			},
			{
				id: "s06",
				beat: "silent-3",
				layerMode: "code-overlay",
				durationSec: 2.0,
				motionBeat: "slide",
			},
		],
	};

	const redReport = lintShotPlan(badPlan, { bible: lockedBible });
	expect(redReport.ok).toBe(false);
	expect(redReport.status).toBe("fail");
	const codes = new Set(redReport.issues.map(i => i.code));
	expect(codes.has("VD-PLAN-001")).toBe(true);
	expect(codes.has("VD-PLAN-002")).toBe(true);
	expect(codes.has("VD-PLAN-003")).toBe(true);
	expect(codes.has("VD-PLAN-004")).toBe(true);
	expect(codes.has("VD-PLAN-005")).toBe(true);
	expect(codes.has("VD-PLAN-006")).toBe(true);
	expect(codes.has("VD-PLAN-007")).toBe(true);
	expect(redReport.issues.find(i => i.code === "VD-PLAN-004")?.severity).toBe("fail");
	expect(redReport.issues.find(i => i.code === "VD-PLAN-007")?.severity).toBe("fail");
	expect(redReport.issues.filter(i => i.code === "VD-PLAN-006").length).toBe(2);

	const shortsPlanStatic: ShotPlan = {
		platform: "shorts",
		mode: "storyboard-first",
		shots: [
			{ id: "sh1", beat: "hook", layerMode: "code-overlay", durationSec: 2.0, visualHook: "zoom flash", audioRef: "v1.wav" },
			{ id: "sh2", beat: "hold", layerMode: "code-overlay", durationSec: 4.8, audioRef: "v2.wav" },
		],
	};
	expect(lintShotPlan(shortsPlanStatic).issues.some(i => i.code === "VD-PLAN-003" && i.shotId === "sh2")).toBe(true);

	const cleanPlan: ShotPlan = {
		title: "정상 플랜",
		platform: "shorts",
		mode: "audio-first",
		fps: 30,
		timingDerivedFrom: "/virtual/sync-map.json",
		directionFreeze: {
			palette: "navy, coral, cream",
			motionPreset: "energetic_shorts",
			audioPreset: "shorts_punchy",
			fxPreset: "anime_pop",
		},
		shots: [
			{
				id: "s01",
				beat: "hook",
				layerMode: "hybrid-3plane",
				durationSec: 2.5,
				subtitleIndex: 1,
				visualHook: "0.2s 타이틀 팝 + 줌인",
				motionBeat: "scale-pop",
				onScreenText: "핵심 숫자 3가지",
				sfxCues: [{ preset: "pop", offsetSec: 0.1 }],
			},
			{
				id: "s02",
				beat: "body",
				layerMode: "ai-plate",
				durationSec: 3.0,
				subtitleIndex: 2,
				cameraMove: "slow-push-in",
				continuityAnchor: "prev-last-frame",
				sfxCues: [{ preset: "whoosh", offsetSec: 0 }],
			},
			{
				id: "s03",
				beat: "cta",
				layerMode: "code-overlay",
				durationSec: 3.5,
				subtitleIndex: 3,
				motionBeat: "counter-roll",
				dataChart: { type: "line", values: [1, 4, 9] },
				sfxCues: [{ preset: "chime", offsetSec: 0.2 }],
			},
		],
	};

	const greenReport = lintShotPlan(cleanPlan, { bible: lockedBible });
	expect(greenReport.ok).toBe(true);
	expect(greenReport.status).toBe("pass");
	expect(greenReport.issues).toEqual([]);
});

test("plan derive-timing이 자막·발화·비트 스냅(±0.20s)·J-cut 정수 프레임을 정확히 산출해요", () => {
	const dir = makeTempDir();
	const syncMap = makeSyncMapFixture();
	const basePlan: ShotPlan = {
		title: "타이밍 파생 테스트",
		platform: "shorts",
		mode: "audio-first",
		shots: [
			{ id: "s01", beat: "hook", layerMode: "code-overlay", subtitleIndex: 1, visualHook: "pop", motionBeat: "pop" },
			{ id: "s02", beat: "mid", layerMode: "code-overlay", subtitleIndex: 2, motionBeat: "slide" },
			{ id: "s03", beat: "end", layerMode: "code-overlay", subtitleIndex: 3, motionBeat: "reveal" },
		],
	};

	const outPath = join(dir, "timed-plan.json");
	const derived = deriveShotPlanTiming(basePlan, syncMap, {
		fps: 30,
		beatSnap: true,
		jcutSec: 0.25,
		syncPath: join(dir, "sync-map.json"),
		outPath,
	});

	expect(derived.ok).toBe(true);
	expect(derived.totalFrames).toBe(270);
	expect(derived.beatSnappedCount).toBe(2);
	expect(existsSync(outPath)).toBe(true);

	const [s1, s2, s3] = derived.plan.shots;
	expect(s1!.startFrame).toBe(0);
	expect(s1!.endFrame).toBe(75);
	expect(s1!.durationFrames).toBe(75);
	expect(s1!.durationSec).toBe(2.5);
	expect(s1!.audioLeadInSec).toBe(0);

	expect(s2!.startFrame).toBe(75);
	expect(s2!.endFrame).toBe(180);
	expect(s2!.durationFrames).toBe(105);
	expect(s2!.startSec).toBe(2.5);
	expect(s2!.endSec).toBe(6.0);
	expect(s2!.audioLeadInSec).toBe(0.25);

	expect(s3!.startFrame).toBe(180);
	expect(s3!.endFrame).toBe(270);
	expect(s3!.durationFrames).toBe(90);
	expect(s3!.audioLeadInSec).toBe(0.25);

	const lintAfterDerive = lintShotPlan(derived.plan);
	expect(lintAfterDerive.issues.some(i => i.code === "VD-PLAN-001")).toBe(false);

	const speechOnlySync: SyncAnalysisResult = { ...syncMap, subtitleCues: undefined };
	const speechDerived = deriveShotPlanTiming(
		{
			mode: "audio-first",
			shots: [
				{ id: "a", beat: "1", layerMode: "code-overlay" },
				{ id: "b", beat: "2", layerMode: "code-overlay" },
				{ id: "c", beat: "3", layerMode: "code-overlay" },
			],
		},
		speechOnlySync,
		{ fps: 30, beatSnap: false, jcutSec: 0 },
	);
	expect(speechDerived.plan.shots[1]!.startSec).toBe(2.6);
	expect(speechDerived.plan.shots[2]!.startSec).toBe(5.9);
	expect(speechDerived.plan.shots[1]!.audioLeadInSec).toBe(0);
});

test("plan pilot과 CLI 라우팅(plan lint | derive-timing | pilot)을 검증해요", async () => {
	const dir = makeTempDir();
	const deps = { dataDir: dir, repoRoot: REPO_ROOT };
	createBible(dir, {
		slug: "pilot-bible",
		name: "파일럿 바이블",
		platform: "shorts",
		format: "kinetic-infographic",
		characterMode: "none",
		stack: "reelforge",
		motionPreset: "snappy_pop",
		audioPreset: "shorts_punchy",
		fxPreset: "clean_motion",
	});

	const planPath = join(dir, "plan.json");
	const syncPath = join(dir, "sync.json");
	const timedPath = join(dir, "timed.json");
	writeFileSync(
		planPath,
		JSON.stringify({
			title: "CLI 파일럿 플랜",
			platform: "shorts",
			mode: "audio-first",
			directionFreeze: {
				palette: "ink, amber",
				motionPreset: "snappy_pop",
				audioPreset: "shorts_punchy",
				fxPreset: "clean_motion",
			},
			shots: [
				{ id: "sh1", beat: "hook", layerMode: "code-overlay", subtitleIndex: 1, visualHook: "키네틱 팝", motionBeat: "pop" },
				{ id: "sh2", beat: "detail", layerMode: "hybrid-3plane", subtitleIndex: 2, cameraMove: "push-in", onScreenText: "핵심 지표" },
				{ id: "sh3", beat: "outro", layerMode: "code-overlay", subtitleIndex: 3, motionBeat: "slide" },
			],
		}),
		"utf8",
	);
	writeFileSync(syncPath, JSON.stringify(makeSyncMapFixture()), "utf8");

	const deriveCli = await dispatchVideoCli(
		["plan", "derive-timing", planPath, "--sync", syncPath, "--out", timedPath, "--fps", "30", "--beat-snap", "--jcut", "0.25", "--json"],
		deps,
	);
	expect(deriveCli.code).toBe(0);
	expect(existsSync(timedPath)).toBe(true);

	const lintCli = await dispatchVideoCli(
		["plan", "lint", timedPath, "--bible", "pilot-bible", "--json"],
		deps,
	);
	expect(lintCli.code).toBe(0);
	expect(lintCli.json.status).toBe("pass");

	const pilotDefault = buildPilotGate(JSON.parse(readFileSync(timedPath, "utf8")) as ShotPlan);
	expect(pilotDefault.pilotShot.id).toBe("sh1");
	expect(pilotDefault.checklist.map(c => c.id)).toEqual([
		"safe_zone",
		"style_consistency",
		"motion_grammar",
		"av_sync",
	]);

	const pilotCli = await dispatchVideoCli(["plan", "pilot", timedPath, "--shot", "sh2", "--json"], deps);
	expect(pilotCli.code).toBe(0);
	expect((pilotCli.json.pilotShot as { id: string }).id).toBe("sh2");

	const badPilot = await dispatchVideoCli(["plan", "pilot", timedPath, "--shot", "missing", "--json"], deps);
	expect(badPilot.code).toBe(1);
});

test("문서 <-> 코드 스키마 드리프트 방지: craft-motion-audio-fx.md와 SKILL.md가 실제 출력 키·CLI와 일치해요", () => {
	const hops = 600;
	const hopRms = new Array<number>(hops).fill(0.01);
	const hopFlux = new Array<number>(hops).fill(0.005);
	for (let h = 20; h < hops; h += 50) {
		hopRms[h] = 0.85;
		hopFlux[h] = 0.8;
	}
	const syncOut = analyzePcmFeatures(hopRms, hopFlux, {
		inputPath: "/virtual/check.wav",
		fps: 30,
		minGapSec: 0.18,
		subtitleCues: [{ index: 1, startSec: 0.2, endSec: 1.5, startFrame: 6, endFrame: 45, text: "체크" }],
	}).full;

	const syncKeys = new Set(Object.keys(syncOut));
	const craftDoc = readFileSync(join(FEATURE, "references", "craft-motion-audio-fx.md"), "utf8");
	const requiredSyncDocKeys = [
		"energyCurve",
		"energyCurveHz",
		"energyCurveSmooth",
		"beatsSec",
		"beatFrames",
		"onsetsSec",
		"onsetFrames",
		"speechSegments",
		"silenceSegments",
		"subtitleCues",
		"suggestedCues",
		"suggestedShotBoundsSec",
	];
	for (const key of requiredSyncDocKeys) {
		expect(syncKeys.has(key)).toBe(true);
		expect(craftDoc).toContain(`\`${key}\``);
	}
	expect(craftDoc).not.toContain("amplitudeCurve");
	expect(craftDoc).not.toContain("`beats[]`");
	expect(craftDoc).not.toContain("`onsets[]`");

	for (const preset of MOTION_PRESETS) {
		expect(craftDoc).toContain(`\`${preset.id}\``);
	}
	for (const preset of AUDIO_PRESETS) {
		expect(craftDoc).toContain(`\`${preset.id}\``);
	}

	const skillDoc = readFileSync(join(FEATURE, "SKILL.md"), "utf8");
	expect(skillDoc).toContain("plan lint");
	expect(skillDoc).toContain("plan derive-timing");
	expect(skillDoc).toContain("plan pilot");
	expect(skillDoc).toContain("--strip-fps");
	expect(skillDoc).toContain("references/architecture-and-methods.md");
	expect(existsSync(join(FEATURE, "references", "architecture-and-methods.md"))).toBe(true);

	const archDoc = readFileSync(join(FEATURE, "references", "architecture-and-methods.md"), "utf8");
	const archBytes = Buffer.byteLength(archDoc, "utf8");
	expect(archBytes).toBeGreaterThanOrEqual(12 * 1024);
	expect(archBytes).toBeLessThan(20 * 1024);
	for (const code of ["VD-PLAN-001", "VD-PLAN-002", "VD-PLAN-003", "VD-PLAN-004", "VD-PLAN-005", "VD-PLAN-006", "VD-PLAN-007"]) {
		expect(archDoc).toContain(code);
	}
});

test("VD-FLOW-001 ~ VD-FLOW-004 영상 구성 자연스러움 린트를 red -> green으로 검증해요", () => {
	const unnaturalPlan: ShotPlan = {
		title: "단조로운 구성 플랜",
		platform: "youtube",
		mode: "storyboard-first",
		shots: [
			{
				id: "f01",
				beat: "hook",
				layerMode: "code-overlay",
				durationSec: 3.0,
				visualHook: "타이틀 등장",
				motionBeat: "pop",
				audioRef: "v1.wav",
				shotScale: "ms",
				layoutPattern: "center-card",
				cameraMove: "static",
				subtitleText: "첫 번째 줄 자막\n두 번째 줄 자막\n세 번째 줄 초과 자막입니다",
			},
			{
				id: "f02",
				beat: "p2",
				layerMode: "code-overlay",
				durationSec: 3.0,
				motionBeat: "slide",
				audioRef: "v2.wav",
				shotScale: "ms",
				layoutPattern: "center-card",
				cameraMove: "static",
				subtitleText: "이 자막은 3초 동안 읽기엔 글자 수가 서른두 자를 훨씬 넘어가서 시청자 피로가 높아집니다",
			},
			{
				id: "f03",
				beat: "p3",
				layerMode: "code-overlay",
				durationSec: 3.0,
				motionBeat: "slide",
				audioRef: "v3.wav",
				shotScale: "ms",
				layoutPattern: "center-card",
				cameraMove: "pan-left",
				subtitleText: "짧은 문장",
			},
			{
				id: "f04",
				beat: "p4",
				layerMode: "code-overlay",
				durationSec: 3.0,
				motionBeat: "slide",
				audioRef: "v4.wav",
				shotScale: "cu",
				layoutPattern: "split-left",
				cameraMove: "pan-right",
			},
			{
				id: "f05",
				beat: "p5",
				layerMode: "code-overlay",
				durationSec: 3.0,
				motionBeat: "slide",
				audioRef: "v5.wav",
				shotScale: "insert",
				layoutPattern: "full-bleed",
				cameraMove: "pan-left",
			},
			{
				id: "f06",
				beat: "long-static",
				layerMode: "code-overlay",
				durationSec: 14.0,
				audioRef: "v6.wav",
				shotScale: "ws",
				layoutPattern: "grid-3x3",
				cameraMove: "static",
			},
		],
	};

	const red = lintShotPlan(unnaturalPlan);
	const codes = new Set(red.issues.map(i => i.code));
	expect(codes.has("VD-FLOW-001")).toBe(true);
	expect(codes.has("VD-FLOW-002")).toBe(true);
	expect(codes.has("VD-FLOW-003")).toBe(true);
	expect(codes.has("VD-FLOW-004")).toBe(true);
	expect(red.issues.filter(i => i.code === "VD-FLOW-001").length).toBe(2);
	expect(red.issues.filter(i => i.code === "VD-FLOW-002").length).toBe(2);
	expect(red.issues.filter(i => i.code === "VD-FLOW-003").length).toBe(2);
	expect(red.issues.filter(i => i.code === "VD-FLOW-004").length).toBe(2);
	expect(red.issues.filter(i => i.code.startsWith("VD-FLOW-")).every(i => i.severity === "warn")).toBe(true);

	const naturalPlan: ShotPlan = {
		title: "자연스러운 완급 플랜",
		platform: "youtube",
		mode: "storyboard-first",
		shots: [
			{
				id: "n01",
				beat: "hook",
				layerMode: "code-overlay",
				durationSec: 2.2,
				visualHook: "0.2s 임팩트 타이틀",
				motionBeat: "pop",
				audioRef: "v1.wav",
				shotScale: "cu",
				layoutPattern: "full-bleed",
				cameraMove: "push-in",
				energyLevel: "high",
				subtitleText: "3분 만에 정리해요",
			},
			{
				id: "n02",
				beat: "context",
				layerMode: "code-overlay",
				durationSec: 4.8,
				motionBeat: "slide",
				audioRef: "v2.wav",
				shotScale: "ws",
				layoutPattern: "split-left",
				cameraMove: "drift",
				energyLevel: "medium",
				subtitleText: "핵심 원리는 세 단계로 나뉘어요",
			},
			{
				id: "n03",
				beat: "detail",
				layerMode: "code-overlay",
				durationSec: 3.1,
				motionBeat: "highlight",
				audioRef: "v3.wav",
				shotScale: "insert",
				layoutPattern: "center-card",
				cameraMove: "static",
				energyLevel: "medium",
				subtitleText: "먼저 수치를 비교해 보세요",
			},
			{
				id: "n04",
				beat: "payoff",
				layerMode: "code-overlay",
				durationSec: 5.5,
				motionBeat: "reveal",
				audioRef: "v4.wav",
				shotScale: "mcu",
				layoutPattern: "grid-3x3",
				cameraMove: "pull-out",
				energyLevel: "peak",
				subtitleText: "결과는 한눈에 드러납니다",
			},
		],
	};

	const green = lintShotPlan(naturalPlan);
	expect(green.ok).toBe(true);
	expect(green.status).toBe("pass");
	expect(green.issues).toEqual([]);
});

test("deriveShotPlanTiming이 L-cut/J-cut 교차, 오프닝 훅 3초 제한, 아웃트로 여운, 전환 SFX 큐를 산출해요", () => {
	const syncMap = makeSyncMapFixture();
	const plan: ShotPlan = {
		title: "전환 SFX + L-cut 플랜",
		platform: "shorts",
		mode: "audio-first",
		shots: [
			{ id: "s01", beat: "hook", layerMode: "code-overlay", subtitleIndex: 1, visualHook: "pop", motionBeat: "pop" },
			{
				id: "s02",
				beat: "mid",
				layerMode: "code-overlay",
				subtitleIndex: 2,
				motionBeat: "slide",
				transitionIn: "slideleft",
				transitionDurSec: 0.3,
				energyLevel: "high",
			},
			{
				id: "s03",
				beat: "outro",
				layerMode: "code-overlay",
				subtitleIndex: 3,
				motionBeat: "reveal",
				transitionIn: "dissolve",
				transitionDurSec: 0.4,
				energyLevel: "low",
			},
		],
	};

	const derived = deriveShotPlanTiming(plan, syncMap, {
		fps: 30,
		beatSnap: true,
		jcutSec: 0.25,
		lcutSec: 0.3,
	});
	expect(derived.lcutSec).toBe(0.3);
	expect(derived.openingHookSec).toBeLessThanOrEqual(3.0);
	expect(derived.outroBreathingSec).toBeCloseTo(0.2, 2);

	const [s1, s2, s3] = derived.plan.shots;
	expect(s1!.audioLeadInSec).toBe(0);
	expect(s2!.audioLeadInSec).toBe(0.25);
	expect(s2!.audioLeadOutSec).toBe(0.3);
	expect(s3!.audioLeadInSec).toBe(0);

	expect(derived.transitionSfxCues.length).toBe(2);
	expect(derived.transitionSfxCues[0]!.preset).toBe("swish");
	expect(derived.transitionSfxCues[0]!.timeSec).toBeCloseTo(2.35, 2);
	expect(derived.transitionSfxCues[1]!.preset).toBe("chime");
	expect(derived.transitionSfxCues[1]!.timeSec).toBeCloseTo(5.8, 2);

	const longUniformSync: SyncAnalysisResult = {
		...syncMap,
		durationSec: 15.0,
		subtitleCues: undefined,
		speechSegments: [],
		suggestedShotBoundsSec: [],
	};
	const hookBounded = deriveShotPlanTiming(
		{
			mode: "audio-first",
			shots: [
				{ id: "h1", beat: "hook", layerMode: "code-overlay", visualHook: "flash" },
				{ id: "h2", beat: "body", layerMode: "code-overlay", transitionIn: "cut" },
				{ id: "h3", beat: "end", layerMode: "code-overlay", transitionIn: "zoomin", energyLevel: "peak" },
			],
		},
		longUniformSync,
		{ fps: 30, jcutSec: 0, lcutSec: 0.2 },
	);
	expect(hookBounded.openingHookSec).toBeLessThanOrEqual(3.0);
	expect(hookBounded.outroBreathingSec).toBeGreaterThan(0);
	expect(hookBounded.plan.shots[0]!.audioLeadOutSec).toBe(0.2);
	expect(hookBounded.plan.shots[1]!.audioLeadOutSec).toBe(0.2);
	expect(hookBounded.plan.shots[2]!.audioLeadOutSec).toBeUndefined();
	expect(hookBounded.transitionSfxCues.length).toBe(1);
	expect(hookBounded.transitionSfxCues[0]!.preset).toBe("whoosh_heavy");
});

test("CLI: plan derive-timing --lcut --emit-sfx-cues가 mix 호환 SFX 큐시트를 저장해요", async () => {
	const dir = makeTempDir();
	const deps = { dataDir: dir, repoRoot: REPO_ROOT };
	const planPath = join(dir, "plan-lcut.json");
	const syncPath = join(dir, "sync-lcut.json");
	const timedPath = join(dir, "timed-lcut.json");
	const cuesPath = join(dir, "derived-cues.json");

	writeFileSync(
		planPath,
		JSON.stringify({
			title: "LCut CLI 테스트",
			platform: "shorts",
			mode: "audio-first",
			shots: [
				{ id: "sh1", beat: "hook", layerMode: "code-overlay", subtitleIndex: 1, visualHook: "pop", motionBeat: "pop" },
				{ id: "sh2", beat: "body", layerMode: "code-overlay", subtitleIndex: 2, motionBeat: "slide", transitionIn: "slideleft" },
				{ id: "sh3", beat: "outro", layerMode: "code-overlay", subtitleIndex: 3, motionBeat: "reveal", transitionIn: "dissolve" },
			],
		}),
	);
	writeFileSync(
		syncPath,
		JSON.stringify({
			ok: true,
			inputPath: "/virtual/voice.wav",
			durationSec: 7.5,
			fps: 30,
			bpm: 120,
			beatsSec: [0.5, 1.0, 2.0, 2.5, 5.0, 5.5],
			beatFrames: [15, 30, 60, 75, 150, 165],
			onsetsSec: [0.5, 2.4, 5.1],
			onsetFrames: [15, 72, 153],
			speechSegments: [
				{ startSec: 0.1, endSec: 2.2, startFrame: 3, endFrame: 66 },
				{ startSec: 2.4, endSec: 4.9, startFrame: 72, endFrame: 147 },
				{ startSec: 5.1, endSec: 7.2, startFrame: 153, endFrame: 216 },
			],
			silenceSegments: [],
			energyCurve: [0.1, 0.7, 0.5],
			energyCurveHz: 30,
			energyCurveSmooth: [0.1, 0.6, 0.5],
			subtitleCues: [
				{ index: 1, startSec: 0.1, endSec: 2.2, startFrame: 3, endFrame: 66, text: "첫 줄" },
				{ index: 2, startSec: 2.4, endSec: 4.9, startFrame: 72, endFrame: 147, text: "둘째 줄" },
				{ index: 3, startSec: 5.1, endSec: 7.2, startFrame: 153, endFrame: 216, text: "마지막 줄" },
			],
			suggestedCues: [],
			suggestedShotBoundsSec: [2.4, 5.1],
		}),
	);

	const res = await dispatchVideoCli(
		[
			"plan", "derive-timing", planPath,
			"--sync", syncPath,
			"--out", timedPath,
			"--fps", "30",
			"--beat-snap",
			"--jcut", "0.25",
			"--lcut", "0.2",
			"--emit-sfx-cues", cuesPath,
			"--json",
		],
		deps,
	);
	expect(res.code).toBe(0);
	expect(res.json.lcutSec).toBe(0.2);
	expect(existsSync(timedPath)).toBe(true);
	expect(existsSync(cuesPath)).toBe(true);
	const rawCues = JSON.parse(readFileSync(cuesPath, "utf8")) as { suggestedSfxCues: unknown[] };
	expect(Array.isArray(rawCues.suggestedSfxCues)).toBe(true);
	expect(rawCues.suggestedSfxCues.length).toBe(2);
	const mixParsed = parseMixCuesJson(readFileSync(cuesPath, "utf8"), 30);
	expect(mixParsed.length).toBe(2);
});

test("VD-CHAR-001~003 & VD-UNSLOP-001~003 캐릭터 일관성·표정·AI Unslop 린트를 red -> green으로 검증해요", () => {
	const dir = makeTempDir();
	const charBible = createBible(dir, {
		slug: "mv-series",
		name: "캐릭터 뮤비",
		platform: "youtube",
		format: "character-story-mv",
		characterMode: "ai-keyframe-i2v",
		stack: "flow-studio",
		expressionRange: "natural",
		characterDetail: "6등신, 숏컷 흑발, 크림 셔츠",
	});

	const badPlan: ShotPlan = {
		title: "미래를 여는 혁신적인 캐릭터 영상",
		platform: "youtube",
		mode: "storyboard-first",
		shots: [
			{
				id: "c01",
				beat: "hook",
				layerMode: "ai-plate",
				actingTier: "ai-acting-cutin",
				durationSec: 2.5,
				visualHook: "인물 클로즈업",
				cameraMove: "push-in",
				audioRef: "v1.wav",
				subtitleText: "지금 바로 만나보세요 놀라운 여정",
				visualPrompt: "hyperrealistic 8k masterpiece character with exaggerated screaming jaw and plastic skin",
			},
			{
				id: "c02",
				beat: "long-ai",
				layerMode: "ai-plate",
				actingTier: "ai-acting-cutin",
				characterId: "milo",
				durationSec: 7.5,
				cameraMove: "drift",
				continuityAnchor: "world-bible",
				transitionIn: "whip_left",
				audioRef: "v2.wav",
				visualPrompt: "warm sunlight on matte cotton shirt, 50mm close-up shot",
			},
			{
				id: "c03",
				beat: "rig-ungrounded",
				layerMode: "code-overlay",
				actingTier: "layered-rig",
				characterId: "milo",
				durationSec: 3.0,
				motionBeat: "blink",
				transitionIn: "warm_flash",
				audioRef: "v3.wav",
				subtitleText: "This is a game-changer",
			},
			{
				id: "c04",
				beat: "soup-3",
				layerMode: "code-overlay",
				durationSec: 3.2,
				motionBeat: "slide",
				transitionIn: "zoom_in",
				audioRef: "v4.wav",
				visualPrompt: "plain abstract futuristic city vibe",
			},
		],
	};

	const red = lintShotPlan(badPlan, { bible: charBible });
	expect(red.ok).toBe(false);
	const codes = new Set(red.issues.map(i => i.code));
	expect(codes.has("VD-CHAR-001")).toBe(true);
	expect(codes.has("VD-CHAR-002")).toBe(true);
	expect(codes.has("VD-CHAR-003")).toBe(true);
	expect(codes.has("VD-UNSLOP-001")).toBe(true);
	expect(codes.has("VD-UNSLOP-002")).toBe(true);
	expect(codes.has("VD-UNSLOP-003")).toBe(true);
	expect(red.issues.find(i => i.code === "VD-CHAR-001")?.severity).toBe("fail");
	expect(red.issues.find(i => i.code === "VD-CHAR-002" && i.shotId === "c02")?.severity).toBe("warn");
	expect(red.issues.filter(i => i.code === "VD-CHAR-003").length).toBeGreaterThanOrEqual(2);
	expect(red.issues.some(i => i.code === "VD-UNSLOP-002" && i.severity === "fail")).toBe(true);
	expect(red.issues.some(i => i.code === "VD-UNSLOP-002" && i.severity === "warn")).toBe(true);
	expect(red.issues.filter(i => i.code === "VD-UNSLOP-003").length).toBeGreaterThanOrEqual(2);

	const cleanPlan: ShotPlan = {
		title: "겨울 창가의 첫인사",
		platform: "youtube",
		mode: "storyboard-first",
		shots: [
			{
				id: "g01",
				beat: "hook",
				layerMode: "ai-plate",
				actingTier: "ai-acting-cutin",
				characterId: "milo",
				expressionPreset: "warm_smile",
				expressionRange: "natural",
				durationSec: 2.5,
				visualHook: "0.2s 창가 눈빛 클로즈업",
				shotScale: "cu",
				cameraMove: "push-in",
				audioRef: "v1.wav",
				subtitleText: "창문 너머로 첫눈이 내려요",
				visualPrompt: "Soft morning window light on matte wool sweater, 50mm eye-level close-up portrait of character milo",
			},
			{
				id: "g02",
				beat: "long-anchored",
				layerMode: "ai-plate",
				actingTier: "ai-acting-cutin",
				characterId: "milo",
				expressionPreset: "gentle_laugh",
				expressionRange: "natural",
				durationSec: 6.5,
				shotScale: "ms",
				cameraMove: "drift",
				continuityAnchor: "first-last-frame",
				transitionIn: "cut",
				audioRef: "v2.wav",
				subtitleText: "따뜻한 머그컵을 두 손으로 감싸요",
				visualPrompt: "Warm tungsten desk lamp, matte ceramic mug texture, 35mm medium shot of character milo",
			},
			{
				id: "g03",
				beat: "rig-grounded",
				layerMode: "code-overlay",
				actingTier: "layered-rig",
				characterId: "milo",
				expressionPreset: "singing_open",
				expressionRange: "natural",
				grounding: { headAnchorLocked: true, shadow: true, rimLightMatch: true },
				durationSec: 3.4,
				shotScale: "mcu",
				motionBeat: "viseme-sync",
				transitionIn: "cut",
				audioRef: "v3.wav",
				subtitleText: "오늘의 세 가지 포인트를 짚어볼게요",
			},
			{
				id: "g04",
				beat: "outro",
				layerMode: "code-overlay",
				durationSec: 4.1,
				shotScale: "ws",
				cameraMove: "pull-out",
				transitionIn: "dissolve",
				audioRef: "v4.wav",
				subtitleText: "다음 화에서 이어서 만나요",
			},
		],
	};

	const green = lintShotPlan(cleanPlan, { bible: charBible });
	expect(green.ok).toBe(true);
	expect(green.status).toBe("pass");
	expect(green.issues).toEqual([]);
});

test("VD-BLENDER-001: 빈 씬 bpy 프리미티브·에셋 미명시 code-blender 샷 경고(warn) 및 승인 에셋(GLB/2.5D 투영/CAD) 경고 없음(pass)", () => {
	const dir = makeTempDir();
	const blenderBible = createBible(dir, {
		slug: "blender-product",
		name: "블렌더 제품 턴테이블",
		platform: "youtube",
		format: "character-story-mv",
		characterMode: "3d-cg",
		stack: "code-blender",
	});

	const proceduralScenePlan: ShotPlan = {
		title: "절차적 블렌더 경고 테스트",
		platform: "youtube",
		mode: "storyboard-first",
		shots: [
			{
				id: "b01",
				beat: "hook",
				layerMode: "3d-cg",
				stack: "code-blender",
				durationSec: 2.5,
				visualHook: "3D 캐릭터 등장",
				cameraMove: "orbit",
				audioRef: "v1.wav",
				visualPrompt: "빈 장면에서 시작해 metaball 구름과 bpy.ops.mesh.primitive_uv_sphere_add로 캐릭터 생성",
			},
			{
				id: "b02",
				beat: "no-asset",
				layerMode: "3d-cg",
				stack: "code-blender",
				durationSec: 3.5,
				cameraMove: "push-in",
				audioRef: "v2.wav",
				visualPrompt: "Warm studio lighting, matte ceramic surface, 50mm shot",
			},
		],
	};

	const warnReport = lintShotPlan(proceduralScenePlan, { bible: blenderBible });
	expect(warnReport.ok).toBe(true);
	expect(warnReport.status).toBe("warn");
	expect(warnReport.failCount).toBe(0);
	expect(warnReport.warnCount).toBeGreaterThanOrEqual(2);
	const blenderIssues = warnReport.issues.filter(i => i.code === "VD-BLENDER-001");
	expect(blenderIssues.length).toBe(2);
	expect(blenderIssues.every(i => i.severity === "warn")).toBe(true);
	expect(blenderIssues.every(i => i.fixHint.includes("3프레임"))).toBe(true);

	const approvedBlenderPlan: ShotPlan = {
		title: "승인 에셋 기반 블렌더 플랜",
		platform: "youtube",
		mode: "storyboard-first",
		shots: [
			{
				id: "g01",
				beat: "glb-hero",
				layerMode: "3d-cg",
				stack: "code-blender",
				assetSource: "image-to-3d-glb",
				assetPath: "assets/hero-mascot.glb",
				durationSec: 2.5,
				visualHook: "GLB 턴테이블 림라이트 스윕",
				cameraMove: "orbit",
				audioRef: "v1.wav",
				visualPrompt: "Soft 3-point studio area light on matte clay shader, 85mm lens",
			},
			{
				id: "g02",
				beat: "projection-bg",
				layerMode: "3d-cg",
				stack: "code-blender",
				assetSource: "25d-projection",
				assetPath: "assets/layers/background.png",
				durationSec: 4.0,
				cameraMove: "push-in",
				audioRef: "v2.wav",
				visualPrompt: "Afternoon sunlit room depth projection, 35mm dolly-in",
			},
		],
	};

	const green = lintShotPlan(approvedBlenderPlan, { bible: blenderBible });
	expect(green.ok).toBe(true);
	expect(green.issues.filter(i => i.code === "VD-BLENDER-001")).toEqual([]);
});
