import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featurePrompt, INLINE_MAX, loadFeatureDirs } from "./featuredirs.ts";

// A personal folder with a shipped id switches the shipped feature on or off; it does not freeze the shipped text (onboarding and
// app-off write such copies, and an update must still reach them). `custom: true` keeps an owner's own text.
const shippedText = readFileSync(join(import.meta.dir, "..", "features", "kakao", "feature.md"), "utf8");
const data = () => {
	const d = mkdtempSync(join(tmpdir(), "dotz-feat-"));
	mkdirSync(join(d, "features", "kakao"), { recursive: true });
	return d;
};
const oldCopy = (enabled: boolean, extra = "") => shippedText.replace(/^enabled:\s*\w+\s*$/m, `enabled: ${enabled}${extra}`).replace(/\n---[ \t]*\n[\s\S]*$/, "\n---\n이전 버전의 본문이에요.\n");

test.each(["output-design", "publish-voice"])("%s is a shipped feature and switched on", id => {
	const f = loadFeatureDirs(mkdtempSync(join(tmpdir(), "dotz-feat-"))).features.find(x => x.id === id);
	expect(f).toMatchObject({ enabled: true, origin: "shipped" });
});

test("an old personal copy turns the shipped feature on, and the text is the shipped one of this version", () => {
	const d = data();
	writeFileSync(join(d, "features", "kakao", "feature.md"), oldCopy(true));
	const f = loadFeatureDirs(d).features.find(x => x.id === "kakao")!;
	expect(f.enabled).toBe(true);
	expect(f.origin).toBe("personal");
	expect(f.body).not.toContain("이전 버전의 본문이에요");
	expect(f.body.length).toBeGreaterThan(50);
});

test("a switch copy is told apart from the owner's own, and the prompt still names the shipped file", () => {
	const d = data();
	const copy = join(d, "features", "kakao", "feature.md");
	writeFileSync(copy, oldCopy(true));
	const f = loadFeatureDirs(d).features.find(x => x.id === "kakao")!;
	expect(f.switchFile).toBe(copy);
	expect(f.file).toBe(join(import.meta.dir, "..", "features", "kakao", "feature.md"));
	expect(featurePrompt(d, f.appliesTo === "lanes" ? "lanes" : "orchestrator")).toContain(`(${f.file}`);
});

test("custom: true keeps the owner's own text", () => {
	const d = data();
	writeFileSync(join(d, "features", "kakao", "feature.md"), oldCopy(true, "\ncustom: true"));
	const f = loadFeatureDirs(d).features.find(x => x.id === "kakao")!;
	expect(f.body).toContain("이전 버전의 본문이에요");
	expect(f.switchFile).toBeUndefined();
});

test("a long feature body costs one line and its path in the prompt; a short one goes in whole", () => {
	const d = mkdtempSync(join(tmpdir(), "dotz-feat-"));
	const write = (id: string, body: string) => {
		mkdirSync(join(d, "features", id), { recursive: true });
		writeFileSync(join(d, "features", id, "feature.md"), `---\nname: ${id}\nwhat: does ${id}\ntrigger: 메시지 도착\nstage: s\napplies_to: orchestrator\ncustom: true\n---\n${body}\n`);
	};
	write("zz-long", "L".repeat(INLINE_MAX + 1));
	write("zz-short", "short body");
	const prompt = featurePrompt(d, "orchestrator");
	expect(prompt).not.toContain("L".repeat(INLINE_MAX + 1));
	expect(prompt).toContain(join(d, "features", "zz-long", "feature.md"));
	expect(prompt).toContain("does zz-long.");
	expect(prompt).toContain("short body");
});

test("shipped off features expose their inline setup in the orchestrator prompt even with a long checkout path", () => {
	const d = mkdtempSync(join(tmpdir(), "dotz-feat-"));
	const shipped = loadFeatureDirs(d).features.filter(f => f.origin === "shipped" && f.setup);
	expect(shipped.length).toBeGreaterThanOrEqual(6);
	for (const f of shipped) expect(f.rawSetupLen!).toBeLessThanOrEqual(INLINE_MAX);
	const prompt = featurePrompt(d, "orchestrator");
	expect(prompt).toContain("features/remote-desktop/bin/onboard.ts");
	expect(prompt).toContain("features/webmail-no-api/bin/onboard.ts");
	expect(prompt).toContain("features/comments/bin/onboard.ts");
	expect(prompt).toContain("hub/kakao/cli.ts setup");
	expect(prompt).not.toContain("the setup line of ");
	// A feature whose pre-{repo} setup is <= INLINE_MAX stays inline even when {repo} expands past INLINE_MAX.
	const pad = "x".repeat(INLINE_MAX - 10);
	mkdirSync(join(d, "features", "zz-repo-pad"), { recursive: true });
	writeFileSync(join(d, "features", "zz-repo-pad", "feature.md"), `---\nname: zz-repo-pad\nwhat: test\ntrigger: 메시지 도착\nstage: s\nenabled: false\napplies_to: orchestrator\ncustom: true\nsetup: ${pad} {repo}\n---\nbody\n`);
	const loaded = loadFeatureDirs(d).features.find(f => f.id === "zz-repo-pad")!;
	expect(loaded.rawSetupLen).toBeLessThanOrEqual(INLINE_MAX);
	expect(loaded.setup!.length).toBeGreaterThan(INLINE_MAX);
	expect(featurePrompt(d, "orchestrator")).toContain(loaded.setup!);
});

test("featurePrompt options keep off and recipes on by default, selectively omit offText/recipeIndex while keeping custom features, and sort equal-mtime recipes deterministically", () => {
	const d = mkdtempSync(join(tmpdir(), "dotz-feat-opts-"));
	mkdirSync(join(d, "features", "f-on"), { recursive: true });
	mkdirSync(join(d, "custom", "recipes", "b-rec"), { recursive: true });
	mkdirSync(join(d, "custom", "recipes", "a-rec"), { recursive: true });
	writeFileSync(join(d, "features", "f-on", "feature.md"), "---\nname: f-on\nwhat: custom active\ntrigger: 메시지 도착\nstage: s\napplies_to: orchestrator\ncustom: true\n---\ncustom-body-keep\n");
	const recA = join(d, "custom", "recipes", "a-rec", "recipe.md"), recB = join(d, "custom", "recipes", "b-rec", "recipe.md");
	writeFileSync(recB, "---\nname: B Recipe\nwhen: second\n---\nb\n");
	writeFileSync(recA, "---\nname: A Recipe\nwhen: first\n---\na\n");
	const same = new Date("2026-10-01T00:00:00Z");
	utimesSync(recA, same, same);
	utimesSync(recB, same, same);

	const def = featurePrompt(d, "orchestrator");
	expect(def).toContain("Off until the owner asks");
	expect(def).toContain("custom-body-keep");
	expect(def.indexOf("a-rec")).toBeLessThan(def.indexOf("b-rec"));

	const noOff = featurePrompt(d, "orchestrator", undefined, undefined, { off: false });
	expect(noOff).not.toContain("Off until the owner asks");
	expect(noOff).toContain("custom-body-keep");
	expect(noOff).toContain("## Saved recipes");

	const slim = featurePrompt(d, "orchestrator", undefined, undefined, { off: false, recipes: false });
	expect(slim).toContain("custom-body-keep");
	expect(slim).not.toContain("Off until the owner asks");
	expect(slim).not.toContain("## Saved recipes");
});
