import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRestrictedSearchPath, searchTools } from "./search-tools.ts";

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function makeFixture(): { root: string; dataDir: string; home: string } {
	const root = mkdtempSync(join(tmpdir(), "dotz-search-test-"));
	roots.push(root);
	const dataDir = join(root, "dotz-data");
	const home = join(root, "home");
	mkdirSync(join(dataDir, "secrets"), { recursive: true });
	mkdirSync(join(home, ".ssh"), { recursive: true });
	mkdirSync(join(root, "repo", "hub"), { recursive: true });
	mkdirSync(join(root, "repo", "node_modules", "pkg"), { recursive: true });
	writeFileSync(join(dataDir, "secrets", "hub-token"), "SECRET_TOKEN_VALUE_12345\n");
	writeFileSync(join(home, ".ssh", "id_ed25519"), "PRIVATE_KEY_DATA\n");
	writeFileSync(join(root, "repo", ".env"), "API_SECRET=supersecret\n");
	writeFileSync(join(root, "repo", "hub", "apikey-policy.ts"), "export const POLICY_MARKER = 'allow-source-files';\n");
	writeFileSync(join(root, "repo", "hub", "main.ts"), "export function greet() { return 'hello-dotz'; }\n");
	writeFileSync(join(root, "repo", "node_modules", "pkg", "index.ts"), "export const POLICY_MARKER = 'skip-node-modules';\n");
	symlinkSync(join(dataDir, "secrets", "hub-token"), join(root, "repo", "hub", "leaked-link.txt"));
	return { root, dataDir, home };
}

test("isRestrictedSearchPath blocks real secret stores and credential files while allowing normal code named apikey/token", () => {
	const { root, dataDir, home } = makeFixture();
	expect(isRestrictedSearchPath(join(dataDir, "secrets"), dataDir, home)).toBe(true);
	expect(isRestrictedSearchPath(join(dataDir, "secrets", "hub-token"), dataDir, home)).toBe(true);
	expect(isRestrictedSearchPath(join(root, "repo", "hub", "leaked-link.txt"), dataDir, home)).toBe(true);
	expect(isRestrictedSearchPath(join(home, ".ssh", "id_ed25519"), dataDir, home)).toBe(true);
	expect(isRestrictedSearchPath(join(root, "repo", ".env"), dataDir, home)).toBe(true);
	expect(isRestrictedSearchPath(join(root, "repo", "hub", "apikey-policy.ts"), dataDir, home)).toBe(false);
	expect(isRestrictedSearchPath(join(root, "repo", "hub", "main.ts"), dataDir, home)).toBe(false);
});

test("dotz_search finds matches in normal source files including apikey-policy.ts and blocks secrets and symlinks", async () => {
	const { root, dataDir, home } = makeFixture();
	const tools = Object.fromEntries(searchTools(dataDir, home).map(t => [t.name, t]));
	const repo = join(root, "repo");

	const ok = await tools.dotz_search!.execute("1", { pattern: "POLICY_MARKER", path: repo });
	expect(ok.isError).toBeUndefined();
	expect(ok.content[0]!.text).toContain("hub/apikey-policy.ts:1:");
	expect(ok.content[0]!.text).not.toContain("node_modules");

	const leaked = await tools.dotz_search!.execute("2", { pattern: "SECRET_TOKEN_VALUE", path: repo });
	expect(leaked.content[0]!.text).toBe("no matches");

	const envHit = await tools.dotz_search!.execute("3", { pattern: "API_SECRET", path: repo });
	expect(envHit.content[0]!.text).toBe("no matches");

	const directSecret = await tools.dotz_search!.execute("4", { pattern: "SECRET", path: join(dataDir, "secrets") });
	expect(directSecret.isError).toBe(true);
	expect(directSecret.content[0]!.text).toContain("restricted secret path");

	const parentData = await tools.dotz_search!.execute("5", { pattern: "SECRET_TOKEN_VALUE", path: dataDir });
	expect(parentData.content[0]!.text).toBe("no matches");
});

test("dotz_find lists directories and files, honors glob and max_depth, and skips secrets and node_modules", async () => {
	const { root, dataDir, home } = makeFixture();
	const tools = Object.fromEntries(searchTools(dataDir, home).map(t => [t.name, t]));
	const repo = join(root, "repo");

	const top = await tools.dotz_find!.execute("1", { path: repo, max_depth: 1 });
	expect(top.isError).toBeUndefined();
	expect(top.content[0]!.text).toBe("hub/");

	const tsFiles = await tools.dotz_find!.execute("2", { path: repo, pattern: "*.ts", type: "file" });
	expect(tsFiles.content[0]!.text).toBe("hub/apikey-policy.ts\nhub/main.ts");

	const allRepo = await tools.dotz_find!.execute("3", { path: repo });
	expect(allRepo.content[0]!.text).not.toContain("leaked-link.txt");
	expect(allRepo.content[0]!.text).not.toContain(".env");
	expect(allRepo.content[0]!.text).not.toContain("node_modules");

	const refused = await tools.dotz_find!.execute("4", { path: join(dataDir, "secrets") });
	expect(refused.isError).toBe(true);
});

test("dotz_search supports context lines, max_results, and output size cap", async () => {
	const { root, dataDir, home } = makeFixture();
	const repo = join(root, "repo");
	const lines = [
		"line-1",
		"before-first",
		"NEEDLE alpha",
		"after-first",
		"middle-5",
		"middle-6",
		"middle-7",
		"middle-8",
		"before-second",
		"NEEDLE beta",
		"after-second",
		"line-12",
	];
	writeFileSync(join(repo, "hub", "multi-line.ts"), `${lines.join("\n")}\n`);
	const tools = Object.fromEntries(searchTools(dataDir, home).map(t => [t.name, t]));

	const props = (tools.dotz_search!.parameters as { properties: Record<string, unknown> }).properties;
	expect(Object.keys(props)).toEqual(expect.arrayContaining(["context", "files_only", "count", "paths"]));

	const withCtx = await tools.dotz_search!.execute("c1", { pattern: "NEEDLE", path: repo, context: 1 });
	expect(withCtx.isError).toBeUndefined();
	expect(withCtx.content[0]!.text).toBe([
		"hub/multi-line.ts-2-before-first",
		"hub/multi-line.ts:3:NEEDLE alpha",
		"hub/multi-line.ts-4-after-first",
		"--",
		"hub/multi-line.ts-9-before-second",
		"hub/multi-line.ts:10:NEEDLE beta",
		"hub/multi-line.ts-11-after-second",
	].join("\n"));

	const capped = await tools.dotz_search!.execute("c2", { pattern: "NEEDLE", path: repo, context: 1, max_results: 1 });
	expect(capped.isError).toBeUndefined();
	expect(capped.content[0]!.text).toContain("hub/multi-line.ts-2-before-first");
	expect(capped.content[0]!.text).toContain("hub/multi-line.ts:3:NEEDLE alpha");
	expect(capped.content[0]!.text).toContain("hub/multi-line.ts-4-after-first");
	expect(capped.content[0]!.text).not.toContain("NEEDLE beta");
	expect(capped.content[0]!.text).toContain("truncated");

	const hugeLines = Array.from({ length: 400 }, (_, i) => `row-${i} ${"x".repeat(80)} BIG_MATCH`).join("\n");
	writeFileSync(join(repo, "hub", "huge.ts"), `${hugeLines}\n`);
	const huge = await tools.dotz_search!.execute("c3", { pattern: "BIG_MATCH", path: repo, context: 10, max_results: 200 });
	expect(huge.isError).toBeUndefined();
	expect(huge.content[0]!.text.length).toBeLessThanOrEqual(8_200);
	expect(huge.content[0]!.text).toContain("truncated");
});

test("dotz_search supports files_only and count modes and rejects combining both", async () => {
	const { root, dataDir, home } = makeFixture();
	const repo = join(root, "repo");
	writeFileSync(join(repo, "hub", "count-a.ts"), "HIT one\nother\nHIT two\n");
	writeFileSync(join(repo, "hub", "count-b.ts"), "HIT single\n");
	writeFileSync(join(repo, "node_modules", "pkg", "hit.ts"), "HIT skipped\n");
	const tools = Object.fromEntries(searchTools(dataDir, home).map(t => [t.name, t]));

	const filesOnly = await tools.dotz_search!.execute("f1", { pattern: "HIT", path: repo, files_only: true });
	expect(filesOnly.isError).toBeUndefined();
	expect(filesOnly.content[0]!.text.split("\n").sort()).toEqual(["hub/count-a.ts", "hub/count-b.ts"]);

	const counts = await tools.dotz_search!.execute("f2", { pattern: "HIT", path: repo, count: true });
	expect(counts.isError).toBeUndefined();
	expect(counts.content[0]!.text.split("\n").sort()).toEqual(["hub/count-a.ts:2", "hub/count-b.ts:1"]);

	const limited = await tools.dotz_search!.execute("f3", { pattern: "HIT", path: repo, files_only: true, max_results: 1 });
	expect(limited.isError).toBeUndefined();
	expect(limited.content[0]!.text).toContain("truncated");

	const conflict = await tools.dotz_search!.execute("f4", { pattern: "HIT", path: repo, files_only: true, count: true });
	expect(conflict.isError).toBe(true);
});

test("dotz_search supports multiple paths with security filtering across every path", async () => {
	const { root, dataDir, home } = makeFixture();
	const repo = join(root, "repo");
	mkdirSync(join(repo, "pkg-a"), { recursive: true });
	mkdirSync(join(repo, "pkg-b"), { recursive: true });
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFileSync(join(repo, "pkg-a", "a.ts"), "export const MULTI_TOKEN = 'from-a';\n");
	writeFileSync(join(repo, "pkg-b", "b.ts"), "export const MULTI_TOKEN = 'from-b';\n");
	writeFileSync(join(repo, ".git", "config"), "MULTI_TOKEN=inside-git\n");
	writeFileSync(join(repo, "node_modules", "pkg", "m.ts"), "export const MULTI_TOKEN = 'from-nm';\n");
	const tools = Object.fromEntries(searchTools(dataDir, home).map(t => [t.name, t]));

	const multi = await tools.dotz_search!.execute("m1", { pattern: "MULTI_TOKEN", paths: [join(repo, "pkg-a"), join(repo, "pkg-b")] });
	expect(multi.isError).toBeUndefined();
	expect(multi.content[0]!.text.split("\n").sort()).toEqual([
		"pkg-a/a.ts:1:export const MULTI_TOKEN = 'from-a';",
		"pkg-b/b.ts:1:export const MULTI_TOKEN = 'from-b';",
	]);

	const skipNm = await tools.dotz_search!.execute("m2", { pattern: "MULTI_TOKEN", paths: [join(repo, "pkg-a"), join(repo, "node_modules")] });
	expect(skipNm.isError).toBeUndefined();
	expect(skipNm.content[0]!.text).toContain("pkg-a/a.ts:1:");
	expect(skipNm.content[0]!.text).not.toContain("node_modules");

	const blockSecret = await tools.dotz_search!.execute("m3", { pattern: "SECRET", paths: [join(repo, "pkg-a"), join(dataDir, "secrets")] });
	expect(blockSecret.isError).toBe(true);
	expect(blockSecret.content[0]!.text).toContain("restricted secret path");

	const blockSymlink = await tools.dotz_search!.execute("m4", { pattern: "SECRET", paths: [join(repo, "pkg-a"), join(repo, "hub", "leaked-link.txt")] });
	expect(blockSymlink.isError).toBe(true);
	expect(blockSymlink.content[0]!.text).toContain("restricted secret path");

	const blockGit = await tools.dotz_search!.execute("m5", { pattern: "MULTI_TOKEN", paths: [join(repo, "pkg-a"), join(repo, ".git")] });
	expect(blockGit.isError).toBe(true);
	expect(blockGit.content[0]!.text).toContain("restricted secret path");

	const emptyPaths = await tools.dotz_search!.execute("m6", { pattern: "MULTI_TOKEN", paths: [] });
	expect(emptyPaths.isError).toBe(true);
});

test("dotz_search falls back to git grep in git repos and fast non-symlink walkFiles outside git while blocking secret symlinks", async () => {
	const { root, dataDir, home } = makeFixture();
	const repo = join(root, "repo");
	// Fallback JS walkFiles (no rg, no git) still finds source matches and blocks symlinked secrets + .env + node_modules.
	const walkTools = Object.fromEntries(searchTools(dataDir, home, { rgBin: null, gitBin: null }).map(t => [t.name, t]));
	const walkHit = await walkTools.dotz_search!.execute("w1", { pattern: "POLICY_MARKER", path: repo });
	expect(walkHit.isError).toBeUndefined();
	expect(walkHit.content[0]!.text).toBe("hub/apikey-policy.ts:1:export const POLICY_MARKER = 'allow-source-files';");
	expect((await walkTools.dotz_search!.execute("w2", { pattern: "SECRET_TOKEN_VALUE", path: repo })).content[0]!.text).toBe("no matches");
	expect((await walkTools.dotz_search!.execute("w3", { pattern: "API_SECRET", path: repo })).content[0]!.text).toBe("no matches");

	// With git initialized and rg absent, git grep handles normal, files_only, count, and context queries cleanly.
	Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
	const gitTools = Object.fromEntries(searchTools(dataDir, home, { rgBin: null }).map(t => [t.name, t]));
	const gitHit = await gitTools.dotz_search!.execute("g1", { pattern: "POLICY_MARKER", path: repo });
	expect(gitHit.isError).toBeUndefined();
	expect(gitHit.content[0]!.text).toBe("hub/apikey-policy.ts:1:export const POLICY_MARKER = 'allow-source-files';");
	const gitFiles = await gitTools.dotz_search!.execute("g2", { pattern: "POLICY_MARKER", path: repo, files_only: true });
	expect(gitFiles.content[0]!.text).toBe("hub/apikey-policy.ts");
	const gitCount = await gitTools.dotz_search!.execute("g3", { pattern: "POLICY_MARKER", path: repo, count: true });
	expect(gitCount.content[0]!.text).toBe("hub/apikey-policy.ts:1");
	expect((await gitTools.dotz_search!.execute("g4", { pattern: "SECRET_TOKEN_VALUE", path: repo })).content[0]!.text).toBe("no matches");
	expect((await gitTools.dotz_search!.execute("g5", { pattern: "API_SECRET", path: repo })).content[0]!.text).toBe("no matches");
});

test("dotz_find uses non-blocking rg --files when rgBin is available, enforces max_depth/pattern/limit/security, and falls back to async walk on failure", async () => {
	const { root, dataDir, home } = makeFixture();
	const repo = join(root, "repo");
	mkdirSync(join(repo, "hub", "deep"), { recursive: true });
	writeFileSync(join(repo, "hub", "deep", "nested.ts"), "export const x = 1;\n");
	writeFileSync(join(repo, "hub", "extra.ts"), "export const y = 2;\n");

	const fakeRg = join(root, "fake-rg.sh");
	const argsLog = join(root, "rg-args.txt");
	writeFileSync(
		fakeRg,
		`#!/bin/sh
printf '%s\\n' "$@" > "${argsLog}"
printf 'hub/apikey-policy.ts\\nhub/deep/nested.ts\\nhub/extra.ts\\nhub/leaked-link.txt\\nhub/main.ts\\n.env\\n'
`,
	);
	chmodSync(fakeRg, 0o755);

	const rgTools = Object.fromEntries(searchTools(dataDir, home, { rgBin: fakeRg }).map(t => [t.name, t]));
	const depth2 = await rgTools.dotz_find!.execute("r1", { path: repo, type: "file", pattern: "*.ts", max_depth: 2 });
	expect(depth2.isError).toBeUndefined();
	expect(depth2.content[0]!.text).toBe("hub/apikey-policy.ts\nhub/extra.ts\nhub/main.ts");
	const passedArgs = await Bun.file(argsLog).text();
	expect(passedArgs).toContain("--files");
	expect(passedArgs).toContain("--max-depth\n2");

	const limited = await rgTools.dotz_find!.execute("r2", { path: repo, type: "file", max_results: 2 });
	expect(limited.content[0]!.text).toContain("hub/apikey-policy.ts\nhub/deep/nested.ts");
	expect(limited.content[0]!.text).toContain("truncated");
	expect(limited.content[0]!.text).not.toContain("leaked-link.txt");
	expect(limited.content[0]!.text).not.toContain(".env");

	const badRg = join(root, "bad-rg.sh");
	writeFileSync(badRg, "#!/bin/sh\nexit 2\n");
	chmodSync(badRg, 0o755);
	const fallbackTools = Object.fromEntries(searchTools(dataDir, home, { rgBin: badRg }).map(t => [t.name, t]));
	const fb = await fallbackTools.dotz_find!.execute("r3", { path: repo, type: "file", pattern: "*.ts", max_depth: 2 });
	expect(fb.isError).toBeUndefined();
	expect(fb.content[0]!.text).toBe("hub/apikey-policy.ts\nhub/extra.ts\nhub/main.ts");

	const walkTools = Object.fromEntries(searchTools(dataDir, home, { rgBin: null }).map(t => [t.name, t]));
	const dirs = await walkTools.dotz_find!.execute("r4", { path: repo, type: "dir", max_depth: 2 });
	expect(dirs.content[0]!.text).toBe("hub/\nhub/deep/");
	const walkLimited = await walkTools.dotz_find!.execute("r5", { path: repo, type: "file", max_results: 1 });
	expect(walkLimited.content[0]!.text).toContain("hub/apikey-policy.ts");
	expect(walkLimited.content[0]!.text).toContain("truncated");

	let yielded = false;
	const pending = walkTools.dotz_find!.execute("r6", { path: repo, type: "file" });
	await Promise.resolve().then(() => { yielded = true; });
	const asyncRes = await pending;
	expect(yielded).toBe(true);
	expect(asyncRes.content[0]!.text).toContain("hub/main.ts");
});

test("dotz_find traverses symlinked root directories and still blocks symlinks to restricted paths", async () => {
	const { root, dataDir, home } = makeFixture();
	const repo = join(root, "repo");
	const linkDir = join(root, "repo-link");
	symlinkSync(repo, linkDir);
	const secretLinkDir = join(root, "secret-link");
	symlinkSync(join(dataDir, "secrets"), secretLinkDir);

	const walkTools = Object.fromEntries(searchTools(dataDir, home, { rgBin: null }).map(t => [t.name, t]));
	const listedAll = await walkTools.dotz_find!.execute("s1", { path: linkDir });
	expect(listedAll.isError).toBeUndefined();
	expect(listedAll.content[0]!.text).toContain("hub/");
	expect(listedAll.content[0]!.text).toContain("hub/main.ts");
	expect(listedAll.content[0]!.text).not.toContain(".env");
	expect(listedAll.content[0]!.text).not.toContain("leaked-link.txt");

	const listedFiles = await walkTools.dotz_find!.execute("s2", { path: linkDir, type: "file", pattern: "*.ts" });
	expect(listedFiles.isError).toBeUndefined();
	expect(listedFiles.content[0]!.text).toBe("hub/apikey-policy.ts\nhub/main.ts");

	const blocked = await walkTools.dotz_find!.execute("s3", { path: secretLinkDir });
	expect(blocked.isError).toBe(true);
	expect(blocked.content[0]!.text).toContain("restricted secret path");
});
