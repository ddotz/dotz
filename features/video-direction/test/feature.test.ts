import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featurePrompt, invalidateFeatureDirs, loadFeatureDirs } from "../../../hub/featuredirs.ts";

const FEATURE = join(import.meta.dir, "..");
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

test("feature.md 본문은 360바이트 이하, SKILL.md는 6KB 이하예요", () => {
	const text = readFileSync(join(FEATURE, "feature.md"), "utf8");
	const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
	expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(360);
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

test("온디맨드 레퍼런스 3종이 존재하고 깨진 로컬 이미지 링크나 개인 용어가 없어요", () => {
	const refs = [
		"formats-and-characters.md",
		"stack-matrix.md",
		"hybrid-pipelines.md",
	];
	const allTexts = [
		readFileSync(join(FEATURE, "feature.md"), "utf8"),
		readFileSync(join(FEATURE, "SKILL.md"), "utf8"),
	];
	for (const ref of refs) {
		const full = join(FEATURE, "references", ref);
		expect(existsSync(full)).toBe(true);
		const content = readFileSync(full, "utf8");
		expect(content.trim().length).toBeGreaterThan(200);
		allTexts.push(content);
	}
	const combined = allTexts.join("\n");
	expect(combined).not.toMatch(/!\[[^\]]*\]\(frames\//);
	expect(combined).not.toMatch(/\/Users\/[a-z0-9._-]+\//i);
});
