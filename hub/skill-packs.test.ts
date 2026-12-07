import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { codingHarnessEnv, codingHarnessFiles, harnessInstructions } from "./done-gate.ts";
import { agyAgent, HARNESS_PLUGIN, installHarnessPlugin } from "./runtime/agy-home.ts";
import { ompArgv } from "./runtime/omp.ts";
import type { SpawnOpts } from "./runtime/types.ts";
import { claudeAgent, hasSkills, listInstalledPacks, materializeSkillPacks, normalizePackSpec, packSpecName, resetSkillPackWarningsForTest, resolveHarnessHome, resolveLaneSkillPacks, resolvePackPath, validateSkillPackSpecs } from "./skill-packs.ts";

const roots: string[] = [];
const VENDOR_CORE = join(import.meta.dir, "..", "vendor", "dotz-core");

afterEach(() => {
	resetSkillPackWarningsForTest();
	for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function makeRoot(prefix = "dotz-skill-packs-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

function writeTree(root: string, files: Record<string, string>): void {
	for (const [rel, text] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, text);
	}
}

function makeCore(dir: string, extra: Record<string, string> = {}): string {
	writeTree(dir, {
		SHIPPED_FROM: "deadbeef12345678\n",
		".payload-stamp": "stamp-v1\n",
		"AGENTS.md": "# Core Agents\n",
		"rules/harness-rules.md": '---\ndescription: "core"\nalwaysApply: true\n---\n# Core Rules\n',
		"rules/typescript.md": "---\nscope: ts\n---\nTS rules.\n",
		"extensions/done-gate.ts": "",
		"extensions/orchestrator-guard.ts": "",
		"extensions/harness-tools.ts": "",
		"harness/gate/bootstrap.ts": "",
		"adapters/claude/hooks.json": '{ "hooks": {} }\n',
		"adapters/agy/plugin.json": '{ "name": "dotz-core" }\n',
		"adapters/agy/hooks.json": '{ "dotz-core": { "SessionStart": [{ "type": "command", "command": "bun ./hooks/session-start.ts" }] } }\n',
		"adapters/agy/hooks/session-start.ts": "console.log('{}');\n",
		".claude-plugin/plugin.json": JSON.stringify({ name: "dotz-core", version: "0.0.0+deadbeef", description: "Core", hooks: "./adapters/claude/hooks.json" }),
		...extra,
	});
	return dir;
}

describe("resolvePackPath", () => {
	test("resolves short names, ~/ paths, absolute paths, and rejects empty or traversal entries", () => {
		expect(resolvePackPath("pstack", "/data", "/home/user")).toBe("/data/skill-packs/pstack");
		expect(resolvePackPath("  pocock ", "/data", "/home/user")).toBe("/data/skill-packs/pocock");
		expect(resolvePackPath("~/custom-pack", "/data", "/home/user")).toBe("/home/user/custom-pack");
		expect(resolvePackPath("~", "/data", "/home/user")).toBe("/home/user");
		expect(resolvePackPath("/opt/packs/my-pack", "/data", "/home/user")).toBe("/opt/packs/my-pack");
		expect(resolvePackPath("", "/data", "/home/user")).toBeUndefined();
		expect(resolvePackPath(".", "/data", "/home/user")).toBeUndefined();
		expect(resolvePackPath("..", "/data", "/home/user")).toBeUndefined();
	});
});

describe("materializeSkillPacks", () => {
	test("fast path returns coreDir without creating compiled-packs when no packs or repo-local skills exist", () => {
		const root = makeRoot();
		const dataDir = join(root, "data");
		const coreDir = makeCore(join(dataDir, "dotz-core"));
		const worktree = join(root, "repo");
		mkdirSync(worktree, { recursive: true });

		const res = materializeSkillPacks({ coreDir, dataDir, skillPacks: [], worktree });
		expect(res.dir).toBe(coreDir);
		expect(res.coreDir).toBe(coreDir);
		expect(res.fingerprint).toMatch(/^[0-9a-f]{16}$/);
		expect(existsSync(join(dataDir, "compiled-packs"))).toBe(false);
	});

	test("missing packs log a clear warning once and skip without crashing", () => {
		const root = makeRoot();
		const dataDir = join(root, "data");
		const coreDir = makeCore(join(dataDir, "dotz-core"));
		const warnings: string[] = [];

		const first = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["nope", "/does/not/exist"], warn: m => warnings.push(m) });
		const second = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["nope", "/does/not/exist"], warn: m => warnings.push(m) });

		expect(first.dir).toBe(coreDir);
		expect(second.dir).toBe(coreDir);
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain('pack "nope"');
		expect(warnings[0]).toContain(join(dataDir, "skill-packs", "nope"));
		expect(warnings[1]).toContain("/does/not/exist");
	});

	test("fingerprint is deterministic and changes on core stamp, gate_rules, pack contents, pack order, and repo-local skills", () => {
		const root = makeRoot();
		const dataDir = join(root, "data");
		const coreDir = makeCore(join(dataDir, "dotz-core"));
		const packA = join(dataDir, "skill-packs", "a");
		const packB = join(dataDir, "skill-packs", "b");
		writeTree(packA, { "skills/shared/SKILL.md": "from A\n" });
		writeTree(packB, { "skills/shared/SKILL.md": "from B\n" });
		const worktree = join(root, "repo");
		mkdirSync(worktree, { recursive: true });

		const fpBase = materializeSkillPacks({ coreDir, dataDir, skillPacks: [] }).fingerprint;
		const fpFalse = materializeSkillPacks({ coreDir, dataDir, skillPacks: [], gateRules: { no_comments: false, strict_forms: false, mistakes: false } }).fingerprint;
		expect(fpFalse).toBe(fpBase);

		const fpRule = materializeSkillPacks({ coreDir, dataDir, skillPacks: [], gateRules: { no_comments: true } }).fingerprint;
		expect(fpRule).not.toBe(fpBase);

		const fpAB = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["a", "b"] }).fingerprint;
		const fpBA = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["b", "a"] }).fingerprint;
		expect(fpAB).not.toBe(fpBase);
		expect(fpAB).not.toBe(fpBA);

		// Mutate core stamp -> fingerprint changes.
		writeFileSync(join(coreDir, ".payload-stamp"), "stamp-v2\n");
		const fpCore2 = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["a", "b"] }).fingerprint;
		expect(fpCore2).not.toBe(fpAB);

		// Add repo-local skill -> fingerprint changes.
		writeTree(worktree, { ".agents/skills/local/SKILL.md": "local v1\n" });
		const fpRepo1 = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["a", "b"], worktree }).fingerprint;
		expect(fpRepo1).not.toBe(fpCore2);
		writeTree(worktree, { ".agents/skills/local/SKILL.md": "local v2\n" });
		const fpRepo2 = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["a", "b"], worktree }).fingerprint;
		expect(fpRepo2).not.toBe(fpRepo1);
	});

	test("merges skills, rules, agents, AGENTS.md with collision precedence, bare skills dir fallback, repo-local overlay, and Claude plugin files", () => {
		const root = makeRoot();
		const dataDir = join(root, "data");
		const coreDir = makeCore(join(dataDir, "dotz-core"));

		// Pack 1 (short name): standard layout with metadata files that must not leak into prompts.
		const pack1 = join(dataDir, "skill-packs", "alpha");
		writeTree(pack1, {
			"skills/s1/SKILL.md": "s1 from alpha\n",
			"skills/s1/references/ref.md": "ref\n",
			"skills/common/SKILL.md": "common from alpha\n",
			"rules/r1.md": "---\nalwaysApply: true\n---\nRule 1 from alpha\n",
			"rules/shared.md": "---\nalwaysApply: true\n---\nShared from alpha\n",
			"agents/reviewer.md": '---\nname: reviewer\ndescription: Alpha reviewer\ntools: read, grep\nmodel: "@task"\n---\nAlpha body.\n',
			"AGENTS.md": "# Alpha Agents\n",
			"source.json": '{"repo":"alpha"}\n',
			"adapt-notes.md": "# Internal adaptation notes\n",
		});

		// Pack 2 (~/ path): standard layout overriding common skill & shared rule & adding another agent.
		const fakeHome = join(root, "home");
		const pack2 = join(fakeHome, "beta-pack");
		writeTree(pack2, {
			"skills/common/SKILL.md": "common from beta\n",
			"rules/shared.md": "---\nalwaysApply: true\n---\nShared from beta\n",
			"agents/judge.md": '---\nname: judge\ndescription: Beta judge\nmodel: "@plan"\n---\nJudge body.\n',
			"AGENTS.md": "# Beta Agents\n",
		});

		// Pack 3 (absolute path): bare skills dir fallback (no skills/ subdir, directly <name>/SKILL.md).
		const barePack = join(root, "bare-skills");
		writeTree(barePack, {
			"bare-one/SKILL.md": "bare skill\n",
			"not-a-skill/README.md": "ignored\n",
		});

		// Repo-local overlays (.dotz/skills beats .agents/skills beats packs).
		const worktree = join(root, "worktree");
		writeTree(worktree, {
			".agents/skills/common/SKILL.md": "common from .agents\n",
			".agents/skills/repo-only/SKILL.md": "repo from .agents\n",
			".dotz/skills/common/SKILL.md": "common from .dotz\n",
		});

		const res = materializeSkillPacks({
			coreDir,
			dataDir,
			home: fakeHome,
			skillPacks: ["alpha", "~/beta-pack", barePack],
			worktree,
		});

		expect(res.dir).toBe(join(dataDir, "compiled-packs", res.fingerprint));
		expect(res.coreDir).toBe(coreDir);
		expect(existsSync(join(res.dir, ".READY"))).toBe(true);

		// Symlinks to coreDir; coreDir untouched.
		for (const link of ["harness", "extensions", "adapters", "SHIPPED_FROM"]) {
			expect(lstatSync(join(res.dir, link)).isSymbolicLink()).toBe(true);
			expect(readlinkSync(join(res.dir, link))).toBe(resolve(coreDir, link));
		}
		expect(resolveHarnessHome(res.dir)).toBe(resolve(coreDir));
		expect(existsSync(join(coreDir, "skills"))).toBe(false);
		expect(existsSync(join(coreDir, "agents"))).toBe(false);

		// Merged skills with precedence.
		expect(readdirSync(join(res.dir, "skills")).sort()).toEqual(["bare-one", "common", "repo-only", "s1"]);
		expect(readFileSync(join(res.dir, "skills", "common", "SKILL.md"), "utf8")).toBe("common from .dotz\n");
		expect(readFileSync(join(res.dir, "skills", "repo-only", "SKILL.md"), "utf8")).toBe("repo from .agents\n");
		expect(readFileSync(join(res.dir, "skills", "s1", "references", "ref.md"), "utf8")).toBe("ref\n");
		expect(existsSync(join(res.dir, "skills", "not-a-skill"))).toBe(false);

		// Merged rules with later pack winning.
		expect(readdirSync(join(res.dir, "rules")).sort()).toEqual(["harness-rules.md", "r1.md", "shared.md", "typescript.md"]);
		expect(readFileSync(join(res.dir, "rules", "shared.md"), "utf8")).toContain("Shared from beta");

		// Merged AGENTS.md; metadata files excluded.
		const agentsMd = readFileSync(join(res.dir, "AGENTS.md"), "utf8");
		expect(agentsMd).toBe("# Core Agents\n\n# Alpha Agents\n\n# Beta Agents\n");
		expect(existsSync(join(res.dir, "source.json"))).toBe(false);
		expect(existsSync(join(res.dir, "adapt-notes.md"))).toBe(false);

		// Instructions include AGENTS.md + harness-rules.md + extra alwaysApply rules, never adapt-notes/source.json/non-alwaysApply.
		const instructions = harnessInstructions(res.dir);
		expect(instructions).toContain("# Core Agents");
		expect(instructions).toContain("# Alpha Agents");
		expect(instructions).toContain("# Beta Agents");
		expect(instructions).toContain("# Core Rules");
		expect(instructions).toContain("Rule 1 from alpha");
		expect(instructions).toContain("Shared from beta");
		expect(instructions).not.toContain("TS rules.");
		expect(instructions).not.toContain("Internal adaptation notes");
		expect(instructions).not.toContain("alwaysApply");
		expect(instructions.split("skill://<name>").length - 1).toBe(2); // appears twice in the single note sentence

		// Claude Code plugin manifest & converted agents.
		const manifest = JSON.parse(readFileSync(join(res.dir, ".claude-plugin", "plugin.json"), "utf8"));
		expect(manifest).toMatchObject({
			name: "dotz-core",
			hooks: "./adapters/claude/hooks.json",
			agents: ["./claude-agents/judge.md", "./claude-agents/reviewer.md"],
		});
		const claudeReviewer = readFileSync(join(res.dir, "claude-agents", "reviewer.md"), "utf8");
		expect(claudeReviewer).toContain("tools: Read, Grep");
		expect(claudeReviewer).not.toContain("model:");
		const claudeJudge = readFileSync(join(res.dir, "claude-agents", "judge.md"), "utf8");
		expect(claudeJudge).not.toContain("model:");

		// Idempotent reuse on second call.
		const second = materializeSkillPacks({
			coreDir,
			dataDir,
			home: fakeHome,
			skillPacks: ["alpha", "~/beta-pack", barePack],
			worktree,
		});
		expect(second).toEqual(res);

		// Worktree untouched (read-only overlay).
		expect(readdirSync(worktree).sort()).toEqual([".agents", ".dotz"]);
	});

	test("omits agents field in Claude plugin manifest when no agents exist", () => {
		const root = makeRoot();
		const dataDir = join(root, "data");
		const coreDir = makeCore(join(dataDir, "dotz-core"));
		writeTree(join(dataDir, "skill-packs", "only-skill"), { "skills/x/SKILL.md": "hello\n" });

		const res = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["only-skill"] });
		const manifest = JSON.parse(readFileSync(join(res.dir, ".claude-plugin", "plugin.json"), "utf8"));
		expect(manifest.name).toBe("dotz-core");
		expect(manifest.hooks).toBe("./adapters/claude/hooks.json");
		expect("agents" in manifest).toBe(false);
		expect(existsSync(join(res.dir, "claude-agents"))).toBe(false);
	});

	test("prunes stale compiled-packs directories beyond the most recent 10 by mtime", () => {
		const root = makeRoot();
		const dataDir = join(root, "data");
		const coreDir = makeCore(join(dataDir, "dotz-core"));
		const compiledRoot = join(dataDir, "compiled-packs");
		mkdirSync(compiledRoot, { recursive: true });

		// Seed 11 old compiled dirs with deterministic increasing mtimes.
		for (let i = 0; i < 11; i++) {
			const d = join(compiledRoot, `old-${String(i).padStart(2, "0")}`);
			mkdirSync(d, { recursive: true });
			writeFileSync(join(d, ".READY"), "old\n");
			const t = new Date(1_700_000_000_000 + i * 60_000);
			utimesSync(d, t, t);
		}
		writeTree(join(dataDir, "skill-packs", "fresh"), { "skills/f/SKILL.md": "fresh\n" });
		const res = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["fresh"] });

		const remaining = readdirSync(compiledRoot).sort();
		expect(remaining).toHaveLength(10);
		expect(remaining).toContain(res.fingerprint);
		// The 2 oldest (old-00 and old-01) were pruned; old-02..old-10 remain.
		expect(remaining).not.toContain("old-00");
		expect(remaining).not.toContain("old-01");
		expect(remaining).toContain("old-02");
		expect(remaining).toContain("old-10");
	});

	test("claudeAgent maps tools and strips model, throwing on unknown tools", () => {
		const out = claudeAgent('---\nname: a\ndescription: x\ntools: read, grep, find, edit, write, bash, fetch, web_search\nmodel: "@task"\n---\nBody.\n', "a.md");
		expect(out).toBe("---\nname: a\ndescription: x\ntools: Read, Grep, Glob, Edit, MultiEdit, Write, Bash, WebFetch, WebSearch\n---\nBody.\n");
		expect(() => claudeAgent("---\nname: bad\ntools: read, lsp\n---\nBody.\n", "bad.md")).toThrow("names tools Claude Code has no counterpart for: lsp");
	});

	test("hasSkills distinguishes empty skills dirs from non-empty ones", () => {
		const root = makeRoot();
		const empty = join(root, "empty");
		mkdirSync(empty, { recursive: true });
		expect(hasSkills(empty)).toBe(false);
		mkdirSync(join(empty, "no-skill-md"), { recursive: true });
		expect(hasSkills(empty)).toBe(false);
		writeFileSync(join(empty, "no-skill-md", "SKILL.md"), "ok\n");
		expect(hasSkills(empty)).toBe(true);
	});

	test("per-skill only/disabled filtering updates materialized skills and v2 fingerprint deterministically", () => {
		const root = makeRoot();
		const dataDir = join(root, "data");
		const coreDir = makeCore(join(dataDir, "dotz-core"));
		const packDir = join(dataDir, "skill-packs", "suite");
		writeTree(packDir, {
			"skills/a/SKILL.md": "---\nname: a\ndescription: Skill A\n---\nA\n",
			"skills/b/SKILL.md": "---\nname: b\ndescription: Skill B\n---\nB\n",
			"skills/c/SKILL.md": "---\nname: c\ndescription: Skill C\n---\nC\n",
		});

		expect(packSpecName("  suite ")).toBe("suite");
		expect(packSpecName({ pack: " suite ", disabled: ["b"] })).toBe("suite");
		expect(normalizePackSpec({ pack: "suite", only: ["c", "a", "a"], disabled: ["c"] })).toEqual({ pack: "suite", only: ["a", "c"], disabled: ["c"] });

		const all = materializeSkillPacks({ coreDir, dataDir, skillPacks: ["suite"] });
		expect(readdirSync(join(all.dir, "skills")).sort()).toEqual(["a", "b", "c"]);

		const emptyOnly = materializeSkillPacks({ coreDir, dataDir, skillPacks: [{ pack: "suite", only: [] }] });
		expect(emptyOnly.fingerprint).toBe(all.fingerprint);
		expect(readdirSync(join(emptyOnly.dir, "skills")).sort()).toEqual(["a", "b", "c"]);

		const onlyAC = materializeSkillPacks({ coreDir, dataDir, skillPacks: [{ pack: "suite", only: ["c", "a"] }] });
		const onlyCA = materializeSkillPacks({ coreDir, dataDir, skillPacks: [{ pack: "suite", only: ["a", "c"] }] });
		expect(onlyAC.fingerprint).toBe(onlyCA.fingerprint);
		expect(onlyAC.fingerprint).not.toBe(all.fingerprint);
		expect(readdirSync(join(onlyAC.dir, "skills")).sort()).toEqual(["a", "c"]);

		const disabledB = materializeSkillPacks({ coreDir, dataDir, skillPacks: [{ pack: "suite", disabled: ["b"] }] });
		expect(disabledB.fingerprint).not.toBe(all.fingerprint);
		expect(disabledB.fingerprint).not.toBe(onlyAC.fingerprint);
		expect(readdirSync(join(disabledB.dir, "skills")).sort()).toEqual(["a", "c"]);

		const combined = materializeSkillPacks({ coreDir, dataDir, skillPacks: [{ pack: "suite", only: ["a", "b"], disabled: ["b"] }] });
		expect(readdirSync(join(combined.dir, "skills")).sort()).toEqual(["a"]);
		expect(combined.fingerprint).not.toBe(disabledB.fingerprint);
	});

	test("listInstalledPacks returns skills with descriptions, rules, agents, source.json, and adapt-notes.md", () => {
		const root = makeRoot();
		const dataDir = join(root, "data");
		writeTree(join(dataDir, "skill-packs", "alpha"), {
			"skills/s1/SKILL.md": '---\nname: s1\ndescription: "First skill"\n---\nBody\n',
			"skills/s2/SKILL.md": "---\nname: s2\ndescription: >\n  Second\n  skill\n---\nBody\n",
			"rules/r1.md": "rule\n",
			"agents/a1.md": "agent\n",
			"source.json": '{"repo":"owner/repo","commit":"abc123"}\n',
			"adapt-notes.md": "# Notes\nAdapted.\n",
		});
		writeTree(join(dataDir, "skill-packs", ".hidden"), { "skills/x/SKILL.md": "x\n" });

		const list = listInstalledPacks(dataDir);
		expect(list).toHaveLength(1);
		expect(list[0]).toEqual({
			name: "alpha",
			dir: join(dataDir, "skill-packs", "alpha"),
			skills: [
				{ name: "s1", description: "First skill" },
				{ name: "s2", description: "Second skill" },
			],
			rules: ["r1.md"],
			agents: ["a1.md"],
			source: { repo: "owner/repo", commit: "abc123" },
			adaptNotes: "# Notes\nAdapted.\n",
		});
	});

	test("resolveLaneSkillPacks resolves ch:<home> first, then dir:<norm(repo??cwd)>, respecting [] override and global fallback", () => {
		const home = "/Users/user";
		const records = {
			"ch:10": { skill_packs: ["ch-pack"] },
			"ch:20": { skill_packs: [] },
			"ch:30": {},
			"dir:~/code/app": { skill_packs: [{ pack: "dir-pack", disabled: ["noisy"] }] },
		};
		const globalPacks = ["global-pack"];

		expect(resolveLaneSkillPacks({ name: "l1", cwd: "/Users/user/code/app", home: "ch:10" }, records, {}, globalPacks, home)).toEqual(["ch-pack"]);
		expect(resolveLaneSkillPacks({ name: "l2", cwd: "/Users/user/code/app" }, records, { homes: { l2: "20" } }, globalPacks, home)).toEqual([]);
		expect(resolveLaneSkillPacks({ name: "l3", cwd: "/Users/user/code/app", home: "ch:30" }, records, {}, globalPacks, home)).toEqual(["global-pack"]);
		expect(resolveLaneSkillPacks({ name: "l4", cwd: "/tmp/wt", worktree: { repo: "/Users/user/code/app" } }, records, {}, globalPacks, home)).toEqual([{ pack: "dir-pack", disabled: ["noisy"] }]);
		expect(resolveLaneSkillPacks({ name: "l5", cwd: "/Users/user/code/other" }, records, {}, globalPacks, home)).toEqual(["global-pack"]);
	});

	test("validateSkillPackSpecs validates string/object shapes and rejects path traversal", () => {
		expect(validateSkillPackSpecs(["pstack", { pack: "other", only: ["a"], disabled: ["b"] }, { pack: "clean", disabled: [] }])).toEqual([
			"pstack",
			{ pack: "other", only: ["a"], disabled: ["b"] },
			"clean",
		]);
		for (const bad of ["not-array", [""], ["../etc"], ["~/../etc"], ["/a/../b"], ["a/b"], [{ pack: "" }], [{ pack: "ok", only: "x" }], [{ pack: "ok", disabled: ["../x"] }]]) {
			expect(() => validateSkillPackSpecs(bad)).toThrow();
		}
	});
});

describe("pstack-shaped pack materialization across omp, Claude Code, and agy", () => {
	test("compiles pack cleanly with skills, rules/routines.md, and agents/{comment-sicko,deep-reviewer}.md", () => {
		const root = makeRoot("dotz-pstack-");
		const dataDir = join(root, "data");
		const fakeHome = join(root, "home");
		const fakeAgent = join(root, "omp-agent");
		const packDir = join(root, "pstack-fixture");
		writeTree(packDir, {
			"skills/ulw/SKILL.md": "---\nname: ulw\ndescription: Autonomous execution\n---\nBody.\n",
			"skills/no-comments/SKILL.md": "---\nname: no-comments\ndescription: Comment hygiene\n---\nBody.\n",
			"skills/tdd/SKILL.md": "---\nname: tdd\ndescription: Test-driven development\n---\nBody.\n",
			"rules/routines.md": "---\nalwaysApply: true\n---\nRoutines by request: use matching skills.\n",
			"agents/comment-sicko.md": '---\nname: comment-sicko\ndescription: Comment reviewer\ntools: read, grep, find\nmodel: "@task"\n---\nReview comments.\n',
			"agents/deep-reviewer.md": '---\nname: deep-reviewer\ndescription: Deep reviewer\nmodel: "@plan"\n---\nReview hard calls.\n',
		});
		const savedEnv = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
		process.env.HOME = fakeHome;
		process.env.PI_CODING_AGENT_DIR = fakeAgent;

		try {
			writeTree(fakeAgent, {
				"rules/routines.md": "user routines\n",
				"rules/owner-only.md": "owner only\n",
				"agents/comment-sicko.md": "user sicko\n",
				"agents/deep-reviewer.md": "user deep\n",
				"agents/owner-agent.md": "owner agent\n",
			});

			const res = materializeSkillPacks({
				coreDir: VENDOR_CORE,
				dataDir,
				skillPacks: [packDir],
			});

			expect(res.dir).toBe(join(dataDir, "compiled-packs", res.fingerprint));
			expect(res.coreDir).toBe(VENDOR_CORE);

			const skillNames = readdirSync(join(res.dir, "skills")).sort();
			expect(skillNames).toEqual(["no-comments", "tdd", "ulw"]);
			expect(readdirSync(join(res.dir, "rules")).sort()).toContain("routines.md");
			expect(readdirSync(join(res.dir, "agents")).sort()).toEqual(["comment-sicko.md", "deep-reviewer.md"]);

			// 1. omp: extensions from coreDir, payload dir is compiled, overlay exempts pack rules & agents, HARNESS_AGENT_HOME = coreDir.
			const coding = codingHarnessFiles(res.dir)!;
			expect(coding.dir).toBe(res.dir);
			expect(coding.coreDir).toBe(VENDOR_CORE);
			expect(coding.skills).toBe(join(res.dir, "skills"));
			expect(coding.plugin).toBe(res.dir);
			expect(coding.agyPlugin).toBe(join(res.dir, "adapters", "agy"));

			const ompOpts: SpawnOpts = {
				role: "lane",
				cwd: join(root, "work"),
				model: "anthropic/claude-opus-5-5:medium",
				env: { DOTZ_LANE: "pstack-lane" },
				lane: { name: "pstack-lane", dir: join(dataDir, "lanes", "pstack-lane"), workerModel: "anthropic/claude-sonnet-5-5:high", compactAt: 300_000, keepRecent: 30_000 },
				codingHarness: res.dir,
				codingHarnessHome: res.coreDir,
			};
			const argv = ompArgv(ompOpts);
			expect(argv).toContain(join(VENDOR_CORE, "extensions", "done-gate.ts"));
			expect(argv).toContain(res.dir);
			const overlayPath = argv.find(a => a.startsWith("--config="))!.slice("--config=".length);
			const overlay = Bun.YAML.parse(readFileSync(overlayPath, "utf8")) as {
				skills?: { customDirectories?: string[] };
				workspace?: { additionalDirectories?: string[] };
				disabledExtensions?: string[];
				task?: { disabledAgents?: string[] };
			};
			expect(overlay.skills?.customDirectories).toEqual([join(res.dir, "skills")]);
			expect(overlay.workspace?.additionalDirectories).toEqual([res.dir]);
			expect(overlay.disabledExtensions).not.toContain("rule:routines");
			expect(overlay.disabledExtensions).toContain("rule:owner-only");
			expect(overlay.task?.disabledAgents).toEqual(["owner-agent"]);
			expect(codingHarnessEnv(res.dir, res.coreDir)).toMatchObject({
				HARNESS_AGENT_HOME: VENDOR_CORE,
				DOTZ_CODING_HARNESS: res.dir,
			});

			// 2. Claude Code: plugin manifest, claude-agents, standing instructions.
			const manifest = JSON.parse(readFileSync(join(res.dir, ".claude-plugin", "plugin.json"), "utf8"));
			expect(manifest).toMatchObject({
				name: "dotz-core",
				hooks: "./adapters/claude/hooks.json",
				agents: ["./claude-agents/comment-sicko.md", "./claude-agents/deep-reviewer.md"],
			});
			const sicko = readFileSync(join(res.dir, "claude-agents", "comment-sicko.md"), "utf8");
			expect(sicko).toContain("tools: Read, Grep, Glob");
			expect(sicko).not.toContain("model:");
			const deep = readFileSync(join(res.dir, "claude-agents", "deep-reviewer.md"), "utf8");
			expect(deep).not.toContain("model:");

			const instructions = harnessInstructions(res.dir);
			expect(instructions).toContain("# Autonomous Execution");
			expect(instructions).toContain("# Orchestrator rules");
			expect(instructions).toContain("Routines by request:");
			expect(instructions).not.toContain("alwaysApply:");
			expect(instructions).toContain(`\`${join(res.dir, "skills")}/<name>/SKILL.md\``);

			const gem = join(dataDir, "lanes", "pstack-lane", "agy");
			installHarnessPlugin(res.dir, gem);
			const plugin = join(gem, "config", "plugins", HARNESS_PLUGIN);
			expect(lstatSync(join(plugin, "skills")).isSymbolicLink()).toBe(true);
			expect(readdirSync(join(plugin, "skills")).sort()).toEqual(["no-comments", "tdd", "ulw"]);
			expect(readdirSync(join(plugin, "agents")).sort()).toEqual(["comment-sicko.md", "deep-reviewer.md"]);
			for (const file of ["comment-sicko.md", "deep-reviewer.md"]) {
				const text = readFileSync(join(plugin, "agents", file), "utf8");
				const parsed = Bun.YAML.parse(/^---\n([\s\S]*?)\n---\n/.exec(text)![1]!) as { name: string; subagent: boolean; mainAgent: boolean; tools: string[] };
				expect(parsed.subagent).toBe(true);
				expect(parsed.mainAgent).toBe(false);
				expect(Array.isArray(parsed.tools)).toBe(true);
			}
			const agySicko = agyAgent(readFileSync(join(res.dir, "agents", "comment-sicko.md"), "utf8"));
			expect(agySicko).toContain("tools: [read_file]");
			const agyRules = readFileSync(join(plugin, "rules", "AGENTS.md"), "utf8");
			expect(agyRules).toContain("Routines by request:");
			expect(agyRules).toContain(`\`${join(res.dir, "skills")}/<name>/SKILL.md\``);
			const agyHooks = JSON.parse(readFileSync(join(plugin, "hooks.json"), "utf8"))[HARNESS_PLUGIN];
			expect(agyHooks.SessionStart[0].command).toContain(join(VENDOR_CORE, "adapters", "agy", "hooks", "session-start.ts"));
			expect(agyHooks.SessionStart[0].command).not.toContain("compiled-packs");
		} finally {
			if (savedEnv.HOME === undefined) delete process.env.HOME;
			else process.env.HOME = savedEnv.HOME;
			if (savedEnv.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedEnv.PI_CODING_AGENT_DIR;
		}
	});

	test("listInstalledPacks prefers localized source.json descriptions while keeping SKILL.md English for prompts", () => {
		const root = makeRoot();
		const dataDir = join(root, "data");
		writeTree(join(dataDir, "skill-packs", "loc-pack"), {
			"skills/tdd/SKILL.md": "---\nname: tdd\ndescription: Test-driven development workflow\n---\nWrite tests first.\n",
			"skills/raw/SKILL.md": "---\nname: raw\ndescription: Original English description\n---\nBody.\n",
			"source.json": JSON.stringify({
				repo: "example/skills",
				summary: "테스트 중심 개발 스킬 묶음",
				descriptions: { tdd: "구현 전 테스트를 먼저 작성하는 TDD 워크플로" },
			}),
		});
		const packs = listInstalledPacks(dataDir);
		expect(packs).toHaveLength(1);
		expect(packs[0]!.source?.summary).toBe("테스트 중심 개발 스킬 묶음");
		expect(packs[0]!.skills).toEqual([
			{ name: "raw", description: "Original English description" },
			{ name: "tdd", description: "구현 전 테스트를 먼저 작성하는 TDD 워크플로" },
		]);
	});
});
