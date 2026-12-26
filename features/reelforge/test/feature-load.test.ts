import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featurePrompt, INLINE_MAX, invalidateFeatureDirs, loadFeatureDirs } from "../../../hub/featuredirs.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const shippedFile = join(repoRoot, "features", "reelforge", "feature.md");

function makeTempDataDir(): string {
	return mkdtempSync(join(tmpdir(), "dotz-rf-feat-"));
}

test("loadFeatureDirs loads features/reelforge/feature.md as shipped default-off orchestrator feature", () => {
	const dataDir = makeTempDataDir();
	try {
		invalidateFeatureDirs();
		const loaded = loadFeatureDirs(dataDir);
		const feat = loaded.features.find(f => f.id === "reelforge");
		expect(feat).toBeDefined();
		expect(feat!.origin).toBe("shipped");
		expect(feat!.enabled).toBe(false);
		expect(feat!.appliesTo).toBe("orchestrator");
		expect(feat!.name).toBe("모션 영상 제작");
		expect(feat!.rawSetupLen).toBeLessThanOrEqual(INLINE_MAX);
		expect(feat!.setup).toContain(join(repoRoot, "features", "reelforge", "bin", "onboard.ts"));
		expect(feat!.setup).not.toContain("{repo}");

		const prompt = featurePrompt(dataDir, "orchestrator");
		expect(prompt).toContain("Off until the owner asks");
		expect(prompt).toContain(feat!.setup!);
		// Off feature body must not be injected into prompt (zero active token cost while off)
		expect(prompt).not.toContain("### 모션 영상 제작");
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("personal switch file enables reelforge without freezing shipped text", () => {
	const dataDir = makeTempDataDir();
	try {
		const shippedText = readFileSync(shippedFile, "utf8");
		const personalDir = join(dataDir, "features", "reelforge");
		mkdirSync(personalDir, { recursive: true });
		writeFileSync(join(personalDir, "feature.md"), shippedText.replace(/^enabled:\s*false$/m, "enabled: true"));

		invalidateFeatureDirs();
		const feat = loadFeatureDirs(dataDir).features.find(f => f.id === "reelforge");
		expect(feat).toBeDefined();
		expect(feat!.enabled).toBe(true);
		expect(feat!.origin).toBe("personal");
		expect(feat!.switchFile).toBe(join(personalDir, "feature.md"));
		expect(feat!.file).toBe(shippedFile);

		const prompt = featurePrompt(dataDir, "orchestrator");
		expect(prompt).toContain(`### 모션 영상 제작 (${shippedFile})`);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
