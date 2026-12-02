import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLAUDE_AGENTS, PLUGIN_MANIFEST, syncCodingHarness } from "../scripts/sync-coding-harness.ts";
import { harnessInstructions } from "./done-gate.ts";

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
	"agent/agents/reviewer.md": '---\nname: reviewer\ndescription: Reads.\ntools: read, grep, glob, find\nmodel: "@plan"\n---\nBody.\n',
	"agent/agents/doer.md": "---\nname: doer\ndescription: Does.\n---\nBody.\n",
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
	expect(files("adapters")).toEqual(["adapters/agy/hooks.json", "adapters/agy/hooks/lib/paths.ts", "adapters/claude/agents/doer.md", "adapters/claude/agents/reviewer.md", "adapters/claude/done-gate.ts", "adapters/claude/hooks.json", "adapters/claude/log.ts"]);
	expect(readFileSync(join(dest, CLAUDE_AGENTS, "reviewer.md"), "utf8")).toBe("---\nname: reviewer\ndescription: Reads.\ntools: Read, Grep, Glob\n---\nBody.\n");
	expect(readFileSync(join(dest, CLAUDE_AGENTS, "doer.md"), "utf8")).toBe(ADAPTERS["agent/agents/doer.md"]!);
	expect(readFileSync(join(dest, "agents", "reviewer.md"), "utf8")).toBe(ADAPTERS["agent/agents/reviewer.md"]!);
	expect(readFileSync(join(dest, "adapters", "claude", "log.ts"), "utf8")).toBe(ADAPTERS["adapters/claude/log.ts"]!);
	const gate = readFileSync(join(dest, "adapters", "claude", "done-gate.ts"), "utf8");
	expect(gate).toContain('from "../../harness/gate/host.ts"');
	expect(gate).toContain('join(import.meta.dir, "../..")');
	const paths = readFileSync(join(dest, "adapters", "agy", "hooks", "lib", "paths.ts"), "utf8");
	expect(paths).toContain('from "../../../../harness/gate/host.ts"');
	expect(paths).toContain('resolve(import.meta.dir, "../../../../harness")');
	expect(existsSync(join(dest, "harness", "gate", "host.ts"))).toBe(true);
	expect(JSON.parse(readFileSync(join(dest, PLUGIN_MANIFEST), "utf8"))).toEqual({ name: "harness-foundation", version: `0.0.0+${commit.slice(0, 12)}`, description: expect.any(String), hooks: "./adapters/claude/hooks.json", agents: ["./adapters/claude/agents/doer.md", "./adapters/claude/agents/reviewer.md"] });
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

test("an agent naming a tool Claude Code has no counterpart for fails the sync and leaves the old copy", async () => {
	const { checkout, dest } = fixture({ ...ADAPTERS, "agent/agents/odd.md": "---\nname: odd\ndescription: x\ntools: read, lsp\n---\nBody.\n" });
	await expect(syncCodingHarness({ checkout, dest })).rejects.toThrow("agent odd.md names tools Claude Code has no counterpart for: lsp");
	untouched(dest);
});

// What Claude Code can run of the payload dotz ships: its plugin agents use Claude Code's own tool names and no omp model role, the omp-format
// originals in agents/ are not what it loads, and its standing instructions say where the skill:// files are when the skill tool cannot load them.
test("the vendored payload delivers Claude Code only agents it can spawn and the instructions name its skills' files", () => {
	const payload = join(import.meta.dir, "..", "vendor", "coding-harness");
	const manifest = JSON.parse(readFileSync(join(payload, PLUGIN_MANIFEST), "utf8"));
	const omp = readdirSync(join(payload, "agents")).filter(f => f.endsWith(".md")).sort();
	expect(manifest.agents).toEqual(omp.map(f => `./${CLAUDE_AGENTS}/${f}`));
	const CLAUDE_CODE_TOOLS = new Set(["Agent", "Bash", "Edit", "Glob", "Grep", "MultiEdit", "NotebookEdit", "Read", "Skill", "TodoWrite", "WebFetch", "WebSearch", "Write"]);
	for (const path of manifest.agents as string[]) {
		const front = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(join(payload, path), "utf8"))![1]!;
		const tools = front.match(/^tools:\s*(.*)$/m)?.[1]?.split(",").map((t: string) => t.trim()) ?? [];
		expect({ path, unknown: tools.filter((t: string) => !CLAUDE_CODE_TOOLS.has(t)) }).toEqual({ path, unknown: [] });
		expect({ path, model: front.match(/^model:\s*(.*)$/m)?.[1] }).toEqual({ path, model: undefined });
	}
	const hidden = readdirSync(join(payload, "skills")).filter(n => existsSync(join(payload, "skills", n, "SKILL.md")) && /^disable-model-invocation:\s*true/m.test(readFileSync(join(payload, "skills", n, "SKILL.md"), "utf8")));
	expect(hidden.length).toBeGreaterThan(0);
	expect(harnessInstructions(payload)).toContain(`\`skill://<name>\` are the file \`${join(payload, "skills")}/<name>/SKILL.md\``);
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
