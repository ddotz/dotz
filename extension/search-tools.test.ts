import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
