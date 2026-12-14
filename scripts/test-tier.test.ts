import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classifyTests, mergeJunit, planTier } from "./test-tier.ts";

let root = "";
afterEach(() => {
	if (root) rmSync(root, { recursive: true, force: true });
	root = "";
});

const repo = (files: Record<string, string>): string => {
	root = mkdtempSync(join(tmpdir(), "test-tier-"));
	spawnSync("git", ["init", "-q"], { cwd: root, timeout: 10_000 });
	for (const [rel, body] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, body);
	}
	return root;
};

describe("classifyTests and planTier", () => {
	test("separates unit, web, e2e and non-web slow tests without overlap", () => {
		const r = repo({
			"scripts/slow-tests.txt": "hub/heavy.test.ts\nhub/a-web.test.ts\n",
			"hub/fast.test.ts": `import { test } from "bun:test";`,
			"hub/heavy.test.ts": `import { test } from "bun:test";`,
			"hub/a-web.test.ts": `import { fakeHub } from "./test-web.ts";`,
			"site/demo-lang.test.ts": `import { test } from "bun:test"; const v = new Bun.WebView();`,
			"hub/install-e2e.test.ts": `import { test } from "bun:test";`,
			"hub/web-golden-web.test.ts": `import { fakeHub } from "./test-web.ts";`,
			"hub/load-qa.test.ts": `import { test } from "bun:test";`,
			"hub/runtime/test-slot.test.ts": `import { test } from "bun:test";`,
		});
		const c = classifyTests(r);
		expect(c.unit).toEqual(["hub/fast.test.ts"]);
		expect(c.slowOther).toEqual(["hub/heavy.test.ts"]);
		expect(c.web).toEqual(["hub/a-web.test.ts", "site/demo-lang.test.ts"]);
		expect(c.e2e).toEqual(["hub/install-e2e.test.ts", "hub/load-qa.test.ts", "hub/runtime/test-slot.test.ts", "hub/web-golden-web.test.ts"]);
		expect(planTier(r, "unit")).toEqual([{ label: "unit", parallel: 4, files: ["hub/fast.test.ts"] }]);
		expect(planTier(r, "web")).toEqual([{ label: "web", parallel: 2, files: ["hub/a-web.test.ts", "site/demo-lang.test.ts"] }]);
		expect(planTier(r, "e2e")).toEqual([{ label: "e2e", parallel: 2, files: ["hub/install-e2e.test.ts", "hub/load-qa.test.ts", "hub/runtime/test-slot.test.ts", "hub/web-golden-web.test.ts"] }]);
		expect(planTier(r, "all")).toEqual([
			{ label: "fast", parallel: 4, files: ["hub/fast.test.ts", "hub/heavy.test.ts"] },
			{ label: "browser-e2e", parallel: 2, files: ["hub/a-web.test.ts", "hub/install-e2e.test.ts", "hub/load-qa.test.ts", "hub/runtime/test-slot.test.ts", "hub/web-golden-web.test.ts", "site/demo-lang.test.ts"] },
		]);
	});

	test("promotes pure static *-web tests and string/comment mentions to unit while keeping real WebView tests in web", () => {
		const r = repo({
			"hub/static-web.test.ts": `import { test } from "bun:test";\nimport { readFileSync } from "node:fs";\nexport const ok = readFileSync("a", "utf8");`,
			"hub/inbox-only.test.ts": `import { test } from "bun:test";\nimport { inbox } from "./test-web.ts";\nexport const q = inbox();`,
			"hub/string-mention.test.ts": `import { test } from "bun:test";\n// new Bun.WebView()\nexport const s = "const v = new Bun.WebView(); import { fakeHub } from './test-web.ts';";\nexport const t = \`new Bun.WebView()\`;`,
			"hub/direct-wv.test.ts": `import { test } from "bun:test";\nexport const open = () => new Bun.WebView({ width: 390, height: 844 });`,
			"hub/fakehub-web.test.ts": `import { fakeHub } from "./test-web.ts";\nexport const h = fakeHub();`,
			"hub/layout-web.test.ts": `import { openPage } from "./layout-measure.ts";\nexport const p = openPage;`,
			"hub/hangul-web.test.ts": `import { measure } from "./hangul-measure.ts";\nexport const m = measure;`,
			"hub/shots-web.test.ts": `import { snap } from "./site-shots.ts";\nexport const s = snap;`,
		});
		const c = classifyTests(r);
		expect(c.unit).toEqual(["hub/inbox-only.test.ts", "hub/static-web.test.ts", "hub/string-mention.test.ts"]);
		expect(c.web).toEqual([
			"hub/direct-wv.test.ts",
			"hub/fakehub-web.test.ts",
			"hub/hangul-web.test.ts",
			"hub/layout-web.test.ts",
			"hub/shots-web.test.ts",
		]);
		expect(c.slowOther).toEqual([]);
	});

	test("repo classification keeps real WebView tests in web and pure static tests in unit", () => {
		const repoRoot = join(import.meta.dir, "..");
		const c = classifyTests(repoRoot);
		const unit = new Set(c.unit);
		const web = new Set(c.web);
		for (const promoted of [
			"hub/decision-attach-web.test.ts",
			"hub/message-spec-web.test.ts",
			"hub/monitoring-split-web.test.ts",
			"hub/nav-tabs-web.test.ts",
			"hub/peers-public-web.test.ts",
			"hub/peers-web.test.ts",
			"hub/shortcuts-web.test.ts",
			"hub/usage-countdown-web.test.ts",
			"hub/web-structure-web.test.ts",
			"scripts/test-tier.test.ts",
		]) {
			expect(unit.has(promoted)).toBe(true);
			expect(web.has(promoted)).toBe(false);
		}
		for (const realWeb of [
			"hub/row-anatomy-web.test.ts",
			"hub/tap-targets-web.test.ts",
			"hub/appbar-touch-web.test.ts",
			"hub/accounts-harness-web.test.ts",
			"site/demo-lang.test.ts",
		]) {
			expect(web.has(realWeb)).toBe(true);
			expect(unit.has(realWeb)).toBe(false);
		}
	});

	test("mergeJunit combines testsuite elements from multiple runs", () => {
		const a = `<?xml version="1.0"?><testsuites><testsuite name="a" file="a.test.ts" failures="0"></testsuite></testsuites>`;
		const b = `<?xml version="1.0"?><testsuites><testsuite name="b" file="b.test.ts" failures="1"></testsuite></testsuites>`;
		const merged = mergeJunit([a, b]);
		expect(merged).toContain('file="a.test.ts"');
		expect(merged).toContain('file="b.test.ts"');
	});
});
