import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	defaultPacksDir,
	detectDotzFriction,
	detectLicenseId,
	detectOverlaps,
	discoverSkills,
	importSkills,
	normalizeSkillMarkdown,
	parseCliArgs,
	parseFrontmatter,
	scanHygiene,
	type SourceProvenance,
} from "./import-skills.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
}

function initGitRepo(root: string): string {
	const env = {
		...process.env,
		GIT_AUTHOR_NAME: "Test Author",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test Author",
		GIT_COMMITTER_EMAIL: "test@example.com",
	};
	const run = (args: string[]) => {
		const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env, timeout: 30_000 });
		if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
		return r.stdout.trim();
	};
	run(["init", "-q"]);
	run(["add", "-A"]);
	run(["commit", "-q", "-m", "initial commit"]);
	return run(["rev-parse", "HEAD"]);
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("discoverSkills & frontmatter normalization", () => {
	test("discovers skills in repo skills/ layout and direct <name>/SKILL.md layout", () => {
		const repoDir = makeTempDir("dotz-disc-repo-");
		writeFiles(repoDir, {
			"LICENSE": "MIT License\n\nPermission is hereby granted, free of charge...",
			"skills/alpha/SKILL.md": "---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n",
			"skills/beta/SKILL.md": "---\ndescription: >\n  Folded beta\n  description\n---\n# Beta\n",
			"skills/broken/SKILL.md": "# No frontmatter here\n",
			"rules/strict.md": "# Rule\n",
			"agents/reviewer.md": "# Agent\n",
		});

		const found = discoverSkills(repoDir);
		expect(found.skills.map(s => s.name)).toEqual(["alpha", "beta"]);
		expect(found.skills[1]?.missingName).toBe(true);
		expect(found.skills[1]?.description).toBe("Folded beta description");
		expect(found.invalid.length).toBe(1);
		expect(found.availableRules.length).toBe(1);
		expect(found.availableAgents.length).toBe(1);
		expect(detectLicenseId(found.licenseFile)).toBe("MIT");

		const flatDir = makeTempDir("dotz-disc-flat-");
		writeFiles(flatDir, {
			"gamma/SKILL.md": "---\nname: gamma\ndescription: Gamma skill\n---\n# Gamma\n",
		});
		expect(discoverSkills(flatDir).skills.map(s => s.name)).toEqual(["gamma"]);
	});

	test("normalizes missing name and strips alwaysApply: true with warning", () => {
		const raw = "---\ndescription: Domain guide\nalwaysApply: true\n---\nBody text\n";
		const norm = normalizeSkillMarkdown(raw, "domain-guide");
		expect(norm.warnings.length).toBe(1);
		expect(norm.warnings[0]).toContain("alwaysApply: true");
		const parsed = parseFrontmatter(norm.content);
		expect(parsed?.frontmatter.name).toBe("domain-guide");
		expect(parsed?.frontmatter.alwaysApply).toBeUndefined();
		expect(norm.content).toContain("Body text");
	});
});

describe("importSkills — local, single-file, and git sources", () => {
	test("imports local directory preserving sibling references/ and scripts/, skipping rules/agents by default", () => {
		const src = makeTempDir("dotz-local-src-");
		const dest = makeTempDir("dotz-local-dest-");
		writeFiles(src, {
			"skills/grill-me/SKILL.md": "---\nname: grill-me\ndescription: Interview the user on design choices\n---\n# Grill Me\n",
			"skills/grill-me/references/questions.md": "# Questions\n",
			"skills/grill-me/scripts/helper.sh": "#!/bin/sh\necho hi\n",
			"rules/always-on.md": "# Should not be imported by default\n",
			"agents/custom.md": "# Should not be imported by default\n",
		});

		const res = importSkills({ source: src, name: "local-pack", dest });
		expect(res.packName).toBe("local-pack");
		expect(res.provenance.skills).toEqual(["grill-me"]);
		expect(res.provenance.rules).toEqual([]);
		expect(res.provenance.agents).toEqual([]);
		expect(res.skippedRules).toEqual(["always-on.md"]);
		expect(res.skippedAgents).toEqual(["custom.md"]);

		expect(existsSync(join(res.destDir, "skills/grill-me/SKILL.md"))).toBe(true);
		expect(existsSync(join(res.destDir, "skills/grill-me/references/questions.md"))).toBe(true);
		expect(existsSync(join(res.destDir, "skills/grill-me/scripts/helper.sh"))).toBe(true);
		expect(existsSync(join(res.destDir, "rules"))).toBe(false);
		expect(existsSync(join(res.destDir, "agents"))).toBe(false);
		expect(existsSync(join(res.destDir, "source.json"))).toBe(true);
		expect(existsSync(join(res.destDir, "adapt-notes.md"))).toBe(true);
	});

	test("imports a single SKILL.md file and fills missing name frontmatter", () => {
		const parent = makeTempDir("dotz-single-src-");
		const skillDir = join(parent, "solo-skill");
		const dest = makeTempDir("dotz-single-dest-");
		writeFiles(skillDir, {
			"SKILL.md": "---\ndescription: Solo skill\nalwaysApply: true\n---\n# Solo\n",
			"unrelated.txt": "must not be copied for single-file import\n",
		});

		const res = importSkills({ source: join(skillDir, "SKILL.md"), dest });
		expect(res.packName).toBe("solo-skill");
		expect(res.provenance.skills).toEqual(["solo-skill"]);
		expect(res.warnings.some(w => w.includes("alwaysApply"))).toBe(true);

		const importedMd = readFileSync(join(res.destDir, "skills/solo-skill/SKILL.md"), "utf8");
		expect(importedMd).toContain("name: solo-skill");
		expect(importedMd).not.toContain("alwaysApply");
		expect(existsSync(join(res.destDir, "skills/solo-skill/unrelated.txt"))).toBe(false);
	});

	test("imports real local git init repo via file:// URL, records commit SHA, preserves LICENSE, and supports --include-rules/--include-agents", () => {
		const repo = makeTempDir("dotz-git-repo-");
		const dest = makeTempDir("dotz-git-dest-");
		writeFiles(repo, {
			"LICENSE": "MIT License\n\nCopyright (c) 2026 Example\n\nPermission is hereby granted, free of charge...\n",
			"skills/tdd/SKILL.md": "---\nname: tdd\ndescription: Red-green-refactor workflow\n---\n# TDD\n",
			"rules/testing.md": "# Testing rule\n",
			"agents/tdd-coach.md": "---\nname: tdd-coach\n---\n# Coach\n",
		});
		const commit = initGitRepo(repo);

		const res = importSkills({
			source: `file://${repo}`,
			name: "git-pack",
			dest,
			includeRules: true,
			includeAgents: true,
		});

		expect(res.provenance.commit).toBe(commit);
		expect(res.provenance.license).toBe("MIT");
		expect(res.provenance.skills).toEqual(["tdd"]);
		expect(res.provenance.rules).toEqual(["testing.md"]);
		expect(res.provenance.agents).toEqual(["tdd-coach.md"]);

		const sourceJson = JSON.parse(readFileSync(join(res.destDir, "source.json"), "utf8")) as SourceProvenance;
		expect(sourceJson.commit).toBe(commit);
		expect(sourceJson.license).toBe("MIT");
		expect(existsSync(join(res.destDir, "LICENSE"))).toBe(true);
		expect(existsSync(join(res.destDir, "rules/testing.md"))).toBe(true);
		expect(existsSync(join(res.destDir, "agents/tdd-coach.md"))).toBe(true);

		// Add a second commit and verify --ref pins to the earlier commit
		writeFiles(repo, {
			"skills/extra/SKILL.md": "---\nname: extra\ndescription: Added in second commit\n---\n# Extra\n",
		});
		const env = {
			...process.env,
			GIT_AUTHOR_NAME: "Test Author",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test Author",
			GIT_COMMITTER_EMAIL: "test@example.com",
		};
		expect(spawnSync("git", ["add", "-A"], { cwd: repo, env, timeout: 30_000 }).status).toBe(0);
		expect(spawnSync("git", ["commit", "-q", "-m", "second commit"], { cwd: repo, env, timeout: 30_000 }).status).toBe(0);

		const pinned = importSkills({ source: `file://${repo}`, name: "git-pinned", ref: commit, dest });
		expect(pinned.provenance.commit).toBe(commit);
		expect(pinned.provenance.skills).toEqual(["tdd"]);
	});
});

describe("cherry-picking (--only), --dry-run, and --force protection", () => {
	test("cherry-picks with --only and errors loudly listing available skills when missing", () => {
		const src = makeTempDir("dotz-only-src-");
		const dest = makeTempDir("dotz-only-dest-");
		writeFiles(src, {
			"skills/one/SKILL.md": "---\nname: one\ndescription: First\n---\n# One\n",
			"skills/two/SKILL.md": "---\nname: two\ndescription: Second\n---\n# Two\n",
			"skills/three/SKILL.md": "---\nname: three\ndescription: Third\n---\n# Three\n",
		});

		const res = importSkills({ source: src, name: "picked", only: ["one", "three"], dest });
		expect(res.provenance.only).toEqual(["one", "three"]);
		expect(res.provenance.skills).toEqual(["one", "three"]);
		expect(existsSync(join(res.destDir, "skills/one/SKILL.md"))).toBe(true);
		expect(existsSync(join(res.destDir, "skills/two/SKILL.md"))).toBe(false);
		expect(existsSync(join(res.destDir, "skills/three/SKILL.md"))).toBe(true);

		expect(() => importSkills({ source: src, name: "bad", only: ["one", "nonexistent"], dest })).toThrow(
			/nonexistent.*Available skills: one, three, two/,
		);
	});

	test("--dry-run validates and reports without creating destination", () => {
		const src = makeTempDir("dotz-dry-src-");
		const dest = join(makeTempDir("dotz-dry-dest-"), "packs-not-created");
		writeFiles(src, {
			"skills/clean/SKILL.md": "---\nname: clean\ndescription: Clean skill\n---\n# Clean\n",
		});

		const res = importSkills({ source: src, name: "preview", dest, dryRun: true });
		expect(res.dryRun).toBe(true);
		expect(res.provenance.skills).toEqual(["clean"]);
		expect(existsSync(dest)).toBe(false);
	});

	test("refuses to overwrite existing pack without --force and replaces atomically with --force", () => {
		const src = makeTempDir("dotz-force-src-");
		const dest = makeTempDir("dotz-force-dest-");
		writeFiles(src, {
			"skills/v1/SKILL.md": "---\nname: v1\ndescription: Version 1\n---\n# V1\n",
		});

		importSkills({ source: src, name: "my-pack", dest });
		expect(() => importSkills({ source: src, name: "my-pack", dest })).toThrow(/already exists.*--force/i);

		writeFiles(src, {
			"skills/v2/SKILL.md": "---\nname: v2\ndescription: Version 2\n---\n# V2\n",
		});
		const updated = importSkills({ source: src, name: "my-pack", only: ["v2"], dest, force: true });
		expect(updated.provenance.skills).toEqual(["v2"]);
		expect(existsSync(join(dest, "my-pack/skills/v1"))).toBe(false);
		expect(existsSync(join(dest, "my-pack/skills/v2/SKILL.md"))).toBe(true);
	});
});

describe("hygiene scan, sibling overlaps, and dotz friction heuristics", () => {
	test("scanHygiene detects personal paths, emails, 32-hex Cloudflare IDs, and private keys while ignoring placeholders", () => {
		const hits = scanHygiene([
			{
				file: "skills/dirty/SKILL.md",
				text: [
					`mac: ${["", "Users", "jdoe", "code", "app"].join("/")}`,
					`linux: ${["", "home", "jdoe", ".config"].join("/")}`,
					"win: C:\\Users\\jdoe\\Documents",
					`email: ${["jane", "realcompany.io"].join("@")}`,
					"cf: 9f86d081884c7d659a2feaa0c55ad015",
					"key: -----BEGIN RSA PRIVATE KEY-----",
					"safe-mac: /Users/<user>/project",
					"safe-linux: /home/example/project",
					"safe-email: dev@example.com",
					`safe-ssh: ${["git", "github.com:org/repo.git"].join("@")}`,
					"safe-sha: 0123456789abcdef0123456789abcdef01234567",
				].join("\n"),
			},
		]);

		const patterns = hits.map(h => h.pattern);
		expect(patterns).toEqual([
			"personal-path-macos",
			"personal-path-linux",
			"personal-path-windows",
			"personal-email",
			"cloudflare-or-32hex-id",
			"private-key-header",
		]);
	});

	test("hygiene scan blocks import leaving destination untouched unless --allow-personal is passed", () => {
		const src = makeTempDir("dotz-hyg-src-");
		const dest = makeTempDir("dotz-hyg-dest-");
		writeFiles(src, {
			"skills/leaked/SKILL.md": `---\nname: leaked\ndescription: Has personal path\n---\nSee ${["", "Users", "secretperson", "notes.md"].join("/")}\n`,
		});

		expect(() => importSkills({ source: src, name: "leaked-pack", dest })).toThrow(/Hygiene scan failed/);
		expect(existsSync(join(dest, "leaked-pack"))).toBe(false);

		const allowed = importSkills({ source: src, name: "leaked-pack", dest, allowPersonal: true });
		expect(allowed.hygieneHits.length).toBe(1);
		expect(allowed.warnings.some(w => w.includes("--allow-personal"))).toBe(true);
		expect(existsSync(join(dest, "leaked-pack/skills/leaked/SKILL.md"))).toBe(true);
	});

	test("detects sibling-pack overlaps and emits clear warnings without merging into sibling pack", () => {
		const srcA = makeTempDir("dotz-ov-a-");
		const srcB = makeTempDir("dotz-ov-b-");
		const dest = makeTempDir("dotz-ov-dest-");
		writeFiles(srcA, {
			"skills/shared-skill/SKILL.md": "---\nname: shared-skill\ndescription: From pack A\n---\n# A\n",
		});
		writeFiles(srcB, {
			"skills/shared-skill/SKILL.md": "---\nname: shared-skill\ndescription: From pack B\n---\n# B\n",
			"skills/unique-b/SKILL.md": "---\nname: unique-b\ndescription: Only in B\n---\n# Unique\n",
		});

		importSkills({ source: srcA, name: "pack-a", dest });
		const directOverlaps = detectOverlaps(dest, "pack-b", ["shared-skill", "unique-b"]);
		expect(directOverlaps.length).toBe(1);
		expect(directOverlaps[0]?.existingPack).toBe("pack-a");

		const resB = importSkills({ source: srcB, name: "pack-b", dest });
		expect(resB.overlaps.length).toBe(1);
		expect(resB.warnings.some(w => w.includes('skill "shared-skill"') && w.includes('pack "pack-a"'))).toBe(true);
		expect(readFileSync(join(dest, "pack-a/skills/shared-skill/SKILL.md"), "utf8")).toContain("# A");
		expect(readFileSync(join(dest, "pack-b/skills/shared-skill/SKILL.md"), "utf8")).toContain("# B");
		expect(readFileSync(join(dest, "pack-b/adapt-notes.md"), "utf8")).toContain("pack-a");
	});

	test("detectDotzFriction flags git push, gh pr create, ~/.claude, TodoWrite, .cursorrules, model names, and confirmation loops, and records them in adapt-notes.md", () => {
		const sample = [
			"---",
			"name: noisy-skill",
			"description: Skill with dotz friction",
			"---",
			"1. Always ask the user before every step.",
			"2. Track work with TodoWrite and edit .cursorrules.",
			"3. Store state under ~/.claude/skills.",
			"4. Use claude-sonnet-4-20250514 for planning.",
			"5. Finish by running `git push` and `gh pr create`.",
		].join("\n");

		const findings = detectDotzFriction([{ file: "skills/noisy-skill/SKILL.md", text: sample }]);
		const rules = new Set(findings.map(f => f.rule));
		expect(rules.has("ask-before-every-step")).toBe(true);
		expect(rules.has("claude-or-cursor-tool")).toBe(true);
		expect(rules.has("claude-home-path")).toBe(true);
		expect(rules.has("hardcoded-model-name")).toBe(true);
		expect(rules.has("git-push")).toBe(true);
		expect(rules.has("gh-pr-create")).toBe(true);

		const src = makeTempDir("dotz-fric-src-");
		const dest = makeTempDir("dotz-fric-dest-");
		writeFiles(src, { "skills/noisy-skill/SKILL.md": sample });
		const res = importSkills({ source: src, name: "noisy-pack", dest });
		const notes = readFileSync(join(res.destDir, "adapt-notes.md"), "utf8");
		expect(notes).toContain("git push");
		expect(notes).toContain("gh pr create");
		expect(notes).toContain("TodoWrite");
		expect(notes).toContain("~/.claude");
		expect(notes).toContain("dotz 5-Point Optimization Checklist");
	});
});

describe("CLI parsing & help", () => {
	test("parseCliArgs handles all flags and defaultPacksDir respects DOTZ_DIR", () => {
		expect(parseCliArgs(["--help"])).toEqual({ help: true });
		const parsed = parseCliArgs([
			"mattpocock/skills",
			"--name", "mp",
			"--only", "grill-me,tdd",
			"--ref", "main",
			"--dest", "/tmp/packs",
			"--include-rules",
			"--include-agents",
			"--allow-personal",
			"--dry-run",
			"--force",
		]);
		expect(parsed.help).toBe(false);
		if (!parsed.help) {
			expect(parsed.options).toEqual({
				source: "mattpocock/skills",
				name: "mp",
				only: ["grill-me", "tdd"],
				ref: "main",
				dest: "/tmp/packs",
				includeRules: true,
				includeAgents: true,
				allowPersonal: true,
				dryRun: true,
				force: true,
			});
		}
		expect(defaultPacksDir()).toContain("skill-packs");
	});

	test("CLI --help exits 0 and prints usage", () => {
		const r = spawnSync(process.execPath, ["scripts/import-skills.ts", "--help"], {
			cwd: join(import.meta.dir, ".."),
			encoding: "utf8",
			timeout: 15_000,
		});
		expect(r.status).toBe(0);
		expect(r.stdout).toContain("bun scripts/import-skills.ts <source>");
		expect(r.stdout).toContain("--only");
	});
});
