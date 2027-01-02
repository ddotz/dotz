import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featurePrompt, invalidateFeatureDirs, loadFeatureDirs } from "../../../hub/featuredirs.ts";
import { parseMixCuesJson, SFX_PRESETS } from "../lib/audio.ts";
import { dispatchVideoCli } from "../lib/cli.ts";
import { FX_KEN_BURNS_MODES, FX_LETTERBOX_MODES, FX_PRESETS, FX_TRANSITIONS, FX_TRANSITION_SPECS } from "../lib/fx.ts";
import { MOTION_CURVE_KINDS } from "../lib/motion-curves.ts";
import { computeQualityScorecard } from "../lib/qc-checks.ts";
import { ON_MODEL_EXPRESSION_PRESETS } from "../lib/unslop.ts";

const FEATURE = join(import.meta.dir, "..");
const REPO_ROOT = join(FEATURE, "..", "..");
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

test("feature.md 전체 450B·본문 360B 이하, SKILL.md는 6KB 이하예요", () => {
	const text = readFileSync(join(FEATURE, "feature.md"), "utf8");
	const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
	expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(450);
	expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(360);
	expect(body).toContain("워커 브리프");
	expect(Buffer.byteLength(readFileSync(join(FEATURE, "SKILL.md"), "utf8"), "utf8")).toBeLessThanOrEqual(6144);
});

test("orchestrator와 lanes 프롬프트에 영상 디렉팅과 SKILL.md 경로가 노출돼요", () => {
	const tmp = makeTempDir();
	invalidateFeatureDirs();
	const loaded = loadFeatureDirs(tmp);
	const feat = loaded.features.find(f => f.id === "video-direction");
	expect(feat).toBeDefined();
	expect(feat!.enabled).toBe(true);
	expect(feat!.appliesTo).toBe("all");
	expect(feat!.name).toBe("영상 디렉팅");

	const orchPrompt = featurePrompt(tmp, "orchestrator");
	const match = /(\/\S+features\/video-direction\/SKILL\.md)/.exec(orchPrompt)?.[1];
	expect(match && existsSync(match)).toBe(true);
	expect(orchPrompt).toContain("영상 디렉팅");

	const lanesPrompt = featurePrompt(tmp, "lanes");
	expect(lanesPrompt).toContain("features/video-direction/SKILL.md");
});

test("분리된 code-stacks 6종 및 레퍼런스가 모두 존재(<20KB)하고 금지 패턴이 없어요", () => {
	const codeStackFiles = [
		"INDEX.md",
		"python.md",
		"motion-canvas.md",
		"remotion.md",
		"threejs.md",
		"blender.md",
	];
	const refs = [
		join("references", "architecture-and-methods.md"),
		join("references", "craft-motion-audio-fx.md"),
		join("references", "formats-and-characters.md"),
		join("references", "pipelines.md"),
		...codeStackFiles.map(name => join("references", "code-stacks", name)),
	];
	const allTexts = [
		readFileSync(join(FEATURE, "feature.md"), "utf8"),
		readFileSync(join(FEATURE, "SKILL.md"), "utf8"),
	];
	for (const rel of refs) {
		const full = join(FEATURE, rel);
		expect(existsSync(full)).toBe(true);
		const content = readFileSync(full, "utf8");
		expect(content.trim().length).toBeGreaterThan(200);
		expect(Buffer.byteLength(content, "utf8")).toBeLessThan(20 * 1024);
		allTexts.push(content);
	}

	const indexText = readFileSync(join(FEATURE, "references", "code-stacks", "INDEX.md"), "utf8");
	expect(indexText).toContain("| 요소 | Python (페인터리) | Motion Canvas | Remotion | Three.js | Blender |");
	expect(readFileSync(join(FEATURE, "references", "code-stacks", "remotion.md"), "utf8")).toContain("browser-aside-only");
	expect(readFileSync(join(FEATURE, "references", "code-stacks", "threejs.md"), "utf8")).toContain("browser-aside-only");

	const combined = allTexts.join("\n");
	expect(combined).not.toMatch(/!\[[^\]]*\]\(frames\//);
	expect(combined).not.toMatch(/\/Users\/[a-z0-9._-]+\//i);
	expect(combined).not.toMatch(/@qjc\.ai/i);
	expect(combined).not.toMatch(/\bClaude\b/);
	expect(existsSync(join(FEATURE, "references", "code-stacks.md"))).toBe(false);
	expect(existsSync(join(FEATURE, "lib", "recommend.ts"))).toBe(false);
	expect(existsSync(join(FEATURE, "references", "stack-matrix.md"))).toBe(false);
	expect(existsSync(join(FEATURE, "references", "hybrid-pipelines.md"))).toBe(false);
});

test("feature->feature 정적 import가 0건이에요", () => {
	const dirs = [join(FEATURE, "lib"), join(FEATURE, "bin")];
	const transpiler = new Bun.Transpiler({ loader: "ts" });
	const violations: string[] = [];
	for (const dir of dirs) {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".ts")) continue;
			const src = readFileSync(join(dir, name), "utf8").replace(/^#!.*/, "");
			for (const imp of transpiler.scanImports(src)) {
				if (imp.path.includes("flow-studio") || imp.path.includes("reelforge") || /^\.\.\/\.\.\//.test(imp.path)) {
					violations.push(`${name} -> ${imp.path}`);
				}
			}
		}
	}
	expect(violations).toEqual([]);
});

test("video.ts CLI 스모크: env · catalog · help가 정상 종료해요", () => {
	const bin = join(FEATURE, "bin", "video.ts");
	const tmp = makeTempDir();
	const envRun = Bun.spawnSync(["bun", bin, "env", "--json"], {
		cwd: REPO_ROOT,
		env: { ...process.env, DOTZ_DIR: tmp },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 15_000,
	});
	expect(envRun.exitCode).toBe(0);
	const envJson = JSON.parse(Buffer.from(envRun.stdout).toString("utf8")) as Record<string, unknown>;
	expect(envJson.ok).toBe(true);
	expect(Array.isArray(envJson.readyStacks)).toBe(true);

	const catRun = Bun.spawnSync(["bun", bin, "catalog", "--json"], {
		cwd: REPO_ROOT,
		env: { ...process.env, DOTZ_DIR: tmp },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 15_000,
	});
	expect(catRun.exitCode).toBe(0);
	const catJson = JSON.parse(Buffer.from(catRun.stdout).toString("utf8")) as {
		ok: boolean;
		platforms: { id: string; safeMargins: { top: number; bottom: number; left: number; right: number } }[];
	};
	expect(catJson.ok).toBe(true);
	expect(catJson.platforms.find(p => p.id === "shorts")?.safeMargins).toEqual({
		top: 0.14,
		bottom: 0.22,
		left: 0.06,
		right: 0.15,
	});
});

test("문서 <-> 코드 드리프트 방지: SFX 20종 · FX 전환 20종 · VD-FLOW-001~004 · scorecard · stacks · motion curve", () => {
	const skillDoc = readFileSync(join(FEATURE, "SKILL.md"), "utf8");
	const craftDoc = readFileSync(join(FEATURE, "references", "craft-motion-audio-fx.md"), "utf8");
	const archDoc = readFileSync(join(FEATURE, "references", "architecture-and-methods.md"), "utf8");
	const pipeDoc = readFileSync(join(FEATURE, "references", "pipelines.md"), "utf8");

	expect(SFX_PRESETS.length).toBe(20);
	for (const preset of SFX_PRESETS) {
		expect(craftDoc).toContain(`\`${preset.id}\``);
	}

	expect(FX_TRANSITIONS.length).toBe(20);
	expect(FX_TRANSITION_SPECS.length).toBe(20);
	for (const tr of FX_TRANSITIONS) {
		expect(craftDoc).toContain(`\`${tr}\``);
	}

	for (const kind of MOTION_CURVE_KINDS) {
		expect(craftDoc).toContain(`\`${kind}\``);
	}
	expect(skillDoc).toContain("motion curve");

	for (const code of ["VD-FLOW-001", "VD-FLOW-002", "VD-FLOW-003", "VD-FLOW-004"]) {
		expect(archDoc).toContain(code);
	}
	for (const code of ["VD-CHAR-001", "VD-CHAR-002", "VD-CHAR-003", "VD-UNSLOP-001", "VD-UNSLOP-002", "VD-UNSLOP-003"]) {
		expect(archDoc).toContain(code);
	}

	const formatDoc = readFileSync(join(FEATURE, "references", "formats-and-characters.md"), "utf8");
	expect(formatDoc).toContain("3-Tier");
	expect(formatDoc).toContain("layered-rig");
	expect(formatDoc).toContain("ai-acting-cutin");
	expect(formatDoc).toContain("3d-rig");
	expect(Object.keys(ON_MODEL_EXPRESSION_PRESETS).length).toBe(7);
	for (const presetId of Object.keys(ON_MODEL_EXPRESSION_PRESETS)) {
		expect(formatDoc).toContain(`\`${presetId}\``);
	}

	for (const axis of ["technical", "audio", "visual", "pacing", "platformReadiness"]) {
		expect(pipeDoc).toContain(`\`${axis}\``);
		expect(archDoc).toContain(`\`${axis}\``);
	}
	for (const token of ["scorecard", "qc compare", "shot_continuity", "ai_slop_sheen", "commercialGate"]) {
		expect(skillDoc).toContain(token);
		expect(pipeDoc).toContain(token);
		expect(archDoc).toContain(token);
	}

	expect(skillDoc).toContain("stacks");
	expect(pipeDoc).toContain("video.ts stacks");
	expect(archDoc).toContain("video.ts stacks");
});

test("CLI 통합: stacks · lookbook --decision-card · motion curve · fx presets · qc compare", async () => {
	const dir = makeTempDir();
	const enabledMd = "---\nname: F\nwhat: W\ntrigger: 메시지 도착\nstage: orchestrator\nenabled: true\n---\n";
	const existing = new Set([
		join(REPO_ROOT, "features", "flow-studio", "bin", "flow.ts"),
		join(REPO_ROOT, "features", "flow-studio", "feature.md"),
		join(REPO_ROOT, "features", "reelforge", "bin", "reelforge.ts"),
		join(REPO_ROOT, "features", "reelforge", "feature.md"),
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
	const deps = {
		dataDir: dir,
		repoRoot: REPO_ROOT,
		envProbeOpts: {
			whichFn: (bin: string) => bins[bin] ?? null,
			existsFn: (p: string) => existing.has(p),
			readFileFn: (p: string) => (existing.has(p) ? enabledMd : null),
		},
	};

	const stacksJson = await dispatchVideoCli(
		["stacks", "--format", "kinetic-infographic", "--character-mode", "none", "--platform", "shorts", "--max", "3", "--include-setup", "--json"],
		deps,
	);
	expect(stacksJson.code).toBe(0);
	expect(stacksJson.json.ok).toBe(true);
	expect((stacksJson.json.options as unknown[]).length).toBe(3);
	expect((stacksJson.json.recommended as { ready: boolean }).ready).toBe(true);

	const stacksText = await dispatchVideoCli(
		["stacks", "--format", "character-story-mv", "--platform", "youtube", "--include-setup=false"],
		deps,
	);
	expect(stacksText.code).toBe(0);
	expect(stacksText.lines.some(l => l.includes("1순위 추천"))).toBe(true);
	expect((stacksText.json.options as { ready: boolean }[]).every(o => o.ready)).toBe(true);

	const badStacks = await dispatchVideoCli(["stacks", "--format", "bad-fmt", "--json"], deps);
	expect(badStacks.code).toBe(1);

	const lbRes = await dispatchVideoCli(
		[
			"lookbook",
			"create",
			"card-cli",
			"--topic",
			"쇼츠 카드",
			"--platform",
			"shorts",
			"--decision-card",
			"--frames-json",
			JSON.stringify([
				{
					label: "안 A",
					format: "kinetic-infographic",
					characterMode: "none",
					stack: "code-remotion",
					prompt: "clean editorial motion graphic frame",
				},
				{
					label: "안 B",
					format: "character-story-mv",
					characterMode: "3d-cg",
					stack: "code-blender",
					prompt: "3d stylized diorama",
				},
			]),
		],
		deps,
	);
	expect(lbRes.code).toBe(0);
	const lbCard = (lbRes.json.lookbook as { decisionCardMarkdown?: string }).decisionCardMarkdown ?? "";
	expect(lbCard).toContain("즉시 실행 가능");
	expect(lbCard).toContain("설치 필요");
	expect(lbRes.lines.some(l => l.includes("안 A"))).toBe(true);

	const springOutPath = join(dir, "spring.json");
	const springCli = await dispatchVideoCli(
		["motion", "curve", "spring", "--fps", "30", "--stiffness", "180", "--damping", "18", "--mass", "1", "--from", "0", "--to", "1", "--out", springOutPath, "--json"],
		deps,
	);
	expect(springCli.code).toBe(0);
	expect(existsSync(springOutPath)).toBe(true);
	expect(springCli.json.kind).toBe("spring");
	expect(Array.isArray(springCli.json.values)).toBe(true);
	expect(typeof springCli.json.settleSec).toBe("number");

	const staggerCli = await dispatchVideoCli(
		["motion", "curve", "stagger", "--fps", "30", "--count", "5", "--step", "0.08", "--stagger-curve", "ease-out", "--json"],
		deps,
	);
	expect(staggerCli.code).toBe(0);
	expect((staggerCli.json.staggerSec as number[]).length).toBe(5);
	expect((staggerCli.json.staggerFrames as number[]).length).toBe(5);

	const badMotion = await dispatchVideoCli(["motion", "curve", "unknown", "--json"], deps);
	expect(badMotion.code).toBe(1);

	const fxPresets = await dispatchVideoCli(["fx", "presets", "--json"], deps);
	expect(fxPresets.code).toBe(0);
	expect((fxPresets.json.presets as unknown[]).length).toBe(FX_PRESETS.length);
	expect((fxPresets.json.transitions as { id: string }[]).length).toBe(FX_TRANSITION_SPECS.length);
	expect((fxPresets.json.transitions as { id: string }[])[0]!.id).toBe("cut");
	expect(fxPresets.json.kenBurnsModes).toEqual(FX_KEN_BURNS_MODES);
	expect(fxPresets.json.letterboxModes).toEqual(FX_LETTERBOX_MODES);

	const beforeJson = join(dir, "before-qc.json");
	const afterJson = join(dir, "after-qc.json");
	const beforeChecks = [
		{ id: "codec_pixel_format", status: "pass" as const, summary: "ok" },
		{ id: "audio_loudness", status: "fail" as const, summary: "too quiet" },
		{ id: "visual_exposure_contrast", status: "warn" as const, summary: "dark" },
	];
	const afterChecks = [
		{ id: "codec_pixel_format", status: "pass" as const, summary: "ok" },
		{ id: "audio_loudness", status: "pass" as const, summary: "-14 LUFS" },
		{ id: "visual_exposure_contrast", status: "pass" as const, summary: "balanced" },
	];
	writeFileSync(beforeJson, JSON.stringify({ checks: beforeChecks, scorecard: computeQualityScorecard({ checks: beforeChecks }) }));
	writeFileSync(afterJson, JSON.stringify({ checks: afterChecks, scorecard: computeQualityScorecard({ checks: afterChecks }) }));

	const cmpCli = await dispatchVideoCli(["qc", "compare", beforeJson, afterJson, "--json"], deps);
	expect(cmpCli.code).toBe(0);
	expect(cmpCli.json.improved).toBe(true);
	expect(Number(cmpCli.json.totalDelta)).toBeGreaterThan(0);
	expect((cmpCli.json.resolved as unknown[]).length).toBe(2);
	expect((cmpCli.json.regressed as unknown[]).length).toBe(0);

	const helpCli = await dispatchVideoCli(["help"], deps);
	expect(helpCli.code).toBe(0);
	const helpText = helpCli.lines.join("\n");
	expect(helpText).toContain("stacks ");
	expect(helpText).toContain("motion curve");
	expect(helpText).toContain("qc compare");
});

test("CLI ffmpeg E2E: fx concat(--transitions/--plan/--emit-sfx-cues) · fx finish(--ken-burns/--scrim-bottom) · qc compare(mp4)", async () => {
	const dir = makeTempDir();
	const deps = { dataDir: dir, repoRoot: REPO_ROOT };

	const clip1 = join(dir, "c1.mp4");
	const clip2 = join(dir, "c2.mp4");
	const makeClip = (out: string, size: string, color: string, withAudio: boolean) => {
		const args = [
			"ffmpeg", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=${size}:r=24:d=1.4`,
			...(withAudio ? ["-f", "lavfi", "-i", "sine=frequency=440:duration=1.4"] : []),
			"-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "24",
			...(withAudio ? ["-c:a", "aac", "-ar", "48000", "-ac", "2"] : ["-an"]),
			"-shortest", out,
		];
		const r = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
		expect(r.exitCode).toBe(0);
	};
	makeClip(clip1, "360x640", "0x203555", true);
	makeClip(clip2, "270x480", "0x553020", false);

	const joined = join(dir, "joined.mp4");
	const cuesOut = join(dir, "fx-cues.json");
	const concatRes = await dispatchVideoCli(
		[
			"fx", "concat", clip1, clip2,
			"--out", joined,
			"--transitions", "whip_left",
			"--transition-durs", "0.24",
			"--jcut", "0.2",
			"--lcut", "0.15",
			"--emit-sfx-cues", cuesOut,
			"--json",
		],
		deps,
	);
	expect(concatRes.code).toBe(0);
	expect(existsSync(joined)).toBe(true);
	expect(existsSync(cuesOut)).toBe(true);
	const parsedCues = parseMixCuesJson(readFileSync(cuesOut, "utf8"), 24);
	expect(parsedCues.length).toBe(1);
	expect(parsedCues[0]!.preset).toBe("whip_whoosh");

	const planPath = join(dir, "concat-plan.json");
	writeFileSync(
		planPath,
		JSON.stringify({
			shots: [
				{ id: "s1", beat: "a" },
				{ id: "s2", beat: "b", transitionIn: "warm_flash", transitionDurSec: 0.3 },
			],
		}),
	);
	const planJoined = join(dir, "plan-joined.mp4");
	const planConcatRes = await dispatchVideoCli(
		["fx", "concat", clip1, clip2, "--out", planJoined, "--plan", planPath, "--json"],
		deps,
	);
	expect(planConcatRes.code).toBe(0);
	expect(existsSync(planJoined)).toBe(true);
	expect((planConcatRes.json.boundaries as { transition: string }[])[0]!.transition).toBe("warm_flash");

	const finished = join(dir, "finished.mp4");
	const finishRes = await dispatchVideoCli(
		[
			"fx", "finish", joined,
			"--out", finished,
			"--preset", "anime_pop",
			"--ken-burns", "breathe",
			"--scrim-bottom", "0.4",
			"--json",
		],
		deps,
	);
	expect(finishRes.code).toBe(0);
	expect(existsSync(finished)).toBe(true);

	const qcText = await dispatchVideoCli(["qc", finished, "--platform", "reels", "--no-strip"], deps);
	expect(qcText.lines.some(l => l.includes("5축 점수:"))).toBe(true);
	expect(qcText.lines.some(l => /점수 \d+\/100/.test(l))).toBe(true);

	const cmpMp4 = await dispatchVideoCli(["qc", "compare", clip1, finished, "--platform", "reels", "--json"], deps);
	expect(cmpMp4.code).toBe(0);
	expect(typeof cmpMp4.json.beforeTotal).toBe("number");
	expect(typeof cmpMp4.json.afterTotal).toBe("number");
	expect(typeof cmpMp4.json.totalDelta).toBe("number");
}, 30_000);
