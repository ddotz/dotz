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

	test("mergeJunit combines testsuite elements from multiple runs", () => {
		const a = `<?xml version="1.0"?><testsuites><testsuite name="a" file="a.test.ts" failures="0"></testsuite></testsuites>`;
		const b = `<?xml version="1.0"?><testsuites><testsuite name="b" file="b.test.ts" failures="1"></testsuite></testsuites>`;
		const merged = mergeJunit([a, b]);
		expect(merged).toContain('file="a.test.ts"');
		expect(merged).toContain('file="b.test.ts"');
	});
});
