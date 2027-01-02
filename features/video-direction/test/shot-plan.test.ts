import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBible, lockBible } from "../lib/bible.ts";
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
