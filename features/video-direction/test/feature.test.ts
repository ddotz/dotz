import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featurePrompt, invalidateFeatureDirs, loadFeatureDirs } from "../../../hub/featuredirs.ts";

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
