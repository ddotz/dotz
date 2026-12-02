import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PLUGIN_MANIFEST, syncCodingHarness } from "../scripts/sync-coding-harness.ts";

const roots: string[] = [];
afterEach(() => {
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const SHIP = `import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const MARK = "PERSONAL" + "-VALUE";
const walk = (root, dir = "") => readdirSync(join(root, dir), { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(root, join(dir, e.name)) : [join(dir, e.name)]));
export const relativeImports = text => [...text.matchAll(/from\\s*["'](\\.[^"']+)["']/g)].map(m => m[1]);
export function personalHits(dir) {
	const hits = [];
	for (const file of walk(dir)) readFileSync(join(dir, file), "utf8").split("\\n").forEach((text, i) => text.includes(MARK) && hits.push({ file, line: i + 1, pattern: "mark", text }));
	return { hits };
}
if (import.meta.main) {
	if (process.env.SHIP_FAILS) {
		console.error("personal value found");
		process.exit(1);
	}
	const [out, , rev = "HEAD"] = process.argv.slice(2);
	mkdirSync(out, { recursive: true });
	const commit = spawnSync("git", ["rev-parse", rev], { encoding: "utf8" }).stdout.trim();
	spawnSync("sh", ["-c", 'git archive "$1" agent | tar -x -C "$2" --strip-components=1', "sh", commit, out]);
	writeFileSync(join(out, "SHIPPED_FROM"), commit + "\\n");
	console.log("shipped from " + commit);
}
`;

const ADAPTERS: Record<string, string> = {
	"agent/harness/ship.ts": SHIP,
	"agent/harness/gate/host.ts": "export const inDotz = () => true;\n",
	"agent/AGENTS.md": "# rules\n",
	"adapters/claude/done-gate.ts": 'import { inDotz } from "../../agent/harness/gate/host.ts";\nimport { log } from "./log.ts";\nprocess.env.HARNESS_AGENT_HOME ||= join(import.meta.dir, "../../agent");\n',
	"adapters/claude/log.ts": "export const log = () => {};\n",
	"adapters/claude/hooks.json": '{ "hooks": {} }\n',
	"adapters/claude/done-gate.test.ts": 'import "./done-gate.ts";\n',
	"adapters/agy/hooks/lib/paths.ts": 'import { inDotz } from "../../../../agent/harness/gate/host.ts";\nexport const HARNESS_ROOT = resolve(import.meta.dir, "../../../../agent/harness");\n',
	"adapters/agy/hooks/tests/hooks.test.ts": "",
	"adapters/agy/hooks.json": "{}\n",
	"adapters/install.ts": "",
	"adapters/launcher.ts": "",
	"adapters/tsconfig.json": "{}\n",
};

function run(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
	if (r.exitCode !== 0) throw new Error(r.stderr.toString());
	return r.stdout.toString().trim();
}

function fixture(files: Record<string, string> = ADAPTERS): { checkout: string; dest: string; commit: string } {
	const root = mkdtempSync(join(tmpdir(), "coding-sync-"));
	roots.push(root);
	const checkout = join(root, "harness-foundation");
	for (const [f, text] of Object.entries(files)) {
		mkdirSync(dirname(join(checkout, f)), { recursive: true });
		writeFileSync(join(checkout, f), text);
	}
	run(checkout, "init", "-q");
	run(checkout, "add", "-A");
	run(checkout, "commit", "-qm", "one");
	const dest = join(root, "coding-harness");
	mkdirSync(dest);
	writeFileSync(join(dest, "SHIPPED_FROM"), "old\n");
	return { checkout, dest, commit: run(checkout, "rev-parse", "HEAD") };
}

const untouched = (dest: string) => {
	expect(readdirSync(dest)).toEqual(["SHIPPED_FROM"]);
	expect(readdirSync(join(dest, "..")).sort()).toEqual(["coding-harness", "harness-foundation"]);
};

test("the payload gets the commit's adapter runtime files with their agent/ paths rewritten, and a Claude Code plugin manifest", async () => {
	const { checkout, dest, commit } = fixture();
	writeFileSync(join(checkout, "adapters", "claude", "log.ts"), "working tree only\n");
	expect(await syncCodingHarness({ checkout, dest })).toBe(`shipped from ${commit}`);
	expect(readFileSync(join(dest, "SHIPPED_FROM"), "utf8")).toBe(`${commit}\n`);
	const files = (dir: string): string[] => readdirSync(join(dest, dir), { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name).slice(dest.length + 1)).sort();
	expect(files("adapters")).toEqual(["adapters/agy/hooks.json", "adapters/agy/hooks/lib/paths.ts", "adapters/claude/done-gate.ts", "adapters/claude/hooks.json", "adapters/claude/log.ts"]);
	expect(readFileSync(join(dest, "adapters", "claude", "log.ts"), "utf8")).toBe(ADAPTERS["adapters/claude/log.ts"]!);
	const gate = readFileSync(join(dest, "adapters", "claude", "done-gate.ts"), "utf8");
	expect(gate).toContain('from "../../harness/gate/host.ts"');
	expect(gate).toContain('join(import.meta.dir, "../..")');
	const paths = readFileSync(join(dest, "adapters", "agy", "hooks", "lib", "paths.ts"), "utf8");
	expect(paths).toContain('from "../../../../harness/gate/host.ts"');
	expect(paths).toContain('resolve(import.meta.dir, "../../../../harness")');
	expect(existsSync(join(dest, "harness", "gate", "host.ts"))).toBe(true);
	expect(JSON.parse(readFileSync(join(dest, PLUGIN_MANIFEST), "utf8"))).toEqual({ name: "harness-foundation", version: `0.0.0+${commit.slice(0, 12)}`, description: expect.any(String), hooks: "./adapters/claude/hooks.json" });
	expect(readdirSync(join(dest, "..")).sort()).toEqual(["coding-harness", "harness-foundation"]);
});

test("an adapter import that resolves to no file in the payload fails the sync and leaves the old copy", async () => {
	const { checkout, dest } = fixture({ ...ADAPTERS, "adapters/claude/log.ts": 'import { x } from "../../agent/harness/gone.ts";\n' });
	await expect(syncCodingHarness({ checkout, dest })).rejects.toThrow("adapters/claude/log.ts -> ../../harness/gone.ts");
	untouched(dest);
});

test("an adapter import that leaves the payload fails the sync", async () => {
	const { checkout, dest } = fixture({ ...ADAPTERS, "adapters/claude/log.ts": 'import { x } from "../../../outside.ts";\n' });
	await expect(syncCodingHarness({ checkout, dest })).rejects.toThrow("-> ../../../outside.ts");
	untouched(dest);
});

test("a personal value in an adapter file fails the sync and leaves the old copy", async () => {
	const { checkout, dest } = fixture({ ...ADAPTERS, "adapters/claude/log.ts": `// ${"PERSONAL"}-VALUE\n` });
	await expect(syncCodingHarness({ checkout, dest })).rejects.toThrow("adapters/claude/log.ts:1: mark");
	untouched(dest);
});

test("a commit without the Claude Code hook list, or with a symlink in adapters/, is refused", async () => {
	const noHooks = fixture(Object.fromEntries(Object.entries(ADAPTERS).filter(([f]) => f !== "adapters/claude/hooks.json")));
	await expect(syncCodingHarness(noHooks)).rejects.toThrow("has no adapters/claude/hooks.json");
	const linked = fixture();
	symlinkSync("log.ts", join(linked.checkout, "adapters", "claude", "link.ts"));
	run(linked.checkout, "add", "-A");
	run(linked.checkout, "commit", "-qm", "link");
	await expect(syncCodingHarness(linked)).rejects.toThrow("symbolic link in the adapters: adapters/claude/link.ts");
	untouched(noHooks.dest);
	untouched(linked.dest);
});

test("a failed ship leaves the old copy and no leftover folder", async () => {
	const { checkout, dest } = fixture();
	process.env.SHIP_FAILS = "1";
	try {
		await expect(syncCodingHarness({ checkout, dest })).rejects.toThrow("personal value found");
	} finally {
		delete process.env.SHIP_FAILS;
	}
	untouched(dest);
});

test("a checkout without ship.ts is refused before anything is touched", async () => {
	const { dest } = fixture();
	await expect(syncCodingHarness({ checkout: join(dest, ".."), dest })).rejects.toThrow("no agent/harness/ship.ts");
	expect(readFileSync(join(dest, "SHIPPED_FROM"), "utf8")).toBe("old\n");
});
