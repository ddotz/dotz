import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cfg, DATA_DIR, lanesModel, setLanesSkillPacks } from "./config.ts";
import * as discord from "./discord.ts";
import { lanes, type Lane } from "./lanes.ts";
import { resetLaneStateForTest } from "./lanestate.ts";
import { routeProjectStructure } from "./project-structure.ts";
import { saveProject } from "./projects.ts";

const PACKS_ROOT = join(DATA_DIR, "skill-packs");
const CORE_DIR = join(DATA_DIR, "dotz-core");
const PROJECTS_FILE = join(DATA_DIR, "projects.json");
const dirs: string[] = [];
const savedLanes = { ...cfg.lanes };

function makeDir(prefix = "dotz-ps-"): string {
	const d = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(d);
	return d;
}

function writeTree(root: string, files: Record<string, string>): void {
	for (const [rel, text] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, text);
	}
}

const makeLane = (name: string, cwd: string, extra: Partial<Lane> = {}): Lane => ({
	name,
	cwd,
	model: `${lanesModel().model}:${lanesModel().thinking}`,
	status: "idle",
	startedAt: "2026-12-01T00:00:00.000Z",
	reports: 0,
	ctx: {} as Lane["ctx"],
	lastText: "",
	proc: {} as Lane["proc"],
	...extra,
});

async function call(path: string, method = "GET"): Promise<{ status: number; json: any }> {
	const url = new URL(`http://127.0.0.1${path}`);
	const req = new Request(url, { method });
	const res = routeProjectStructure(req, url, { tmpDirs: [] });
	expect(res).toBeDefined();
	return { status: res!.status, json: await res!.json() };
}

beforeEach(() => {
	resetLaneStateForTest();
	for (const k of ["lanes", "homes", "work", "threads"] as const) discord.channels[k] = {};
	rmSync(PACKS_ROOT, { recursive: true, force: true });
	rmSync(CORE_DIR, { recursive: true, force: true });
	rmSync(PROJECTS_FILE, { force: true });
	setLanesSkillPacks([]);
});

afterEach(() => {
	resetLaneStateForTest();
	for (const k of ["lanes", "homes", "work", "threads"] as const) discord.channels[k] = {};
	rmSync(PACKS_ROOT, { recursive: true, force: true });
	rmSync(CORE_DIR, { recursive: true, force: true });
	rmSync(PROJECTS_FILE, { force: true });
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	cfg.lanes = { ...savedLanes };
});

describe("/api/project-structure", () => {
	test("returns structured metadata without file content, respects overrides, repoSkills, denyRules, and chatTarget", async () => {
		const repo = makeDir("dotz-ps-repo-");
		writeTree(CORE_DIR, { SHIPPED_FROM: "deadbeef\n" });
		writeTree(join(PACKS_ROOT, "p1"), {
			"skills/s1/SKILL.md": "---\nname: s1\ndescription: S1\n---\n",
			"skills/s2/SKILL.md": "---\nname: s2\ndescription: S2\n---\n",
		});
		writeTree(repo, {
			"AGENTS.md": "# Project Guide\nTOP-SECRET-INSTRUCTION-BODY\n\n## Blocked commands\n- deny: rm\\s+-rf | never wipe\n",
			".github/copilot-instructions.md": "## Copilot Rules\nCOPILOT-SECRET\n",
			".omp/notes.md": "# OMP Note\nOMP-SECRET\n",
			".omp/sub/nested.md": "ignored nested\n",
			".dotz/skills/local-a/SKILL.md": "---\nname: local-a\ndescription: Local A\n---\n",
			".agents/skills/local-b/SKILL.md": "---\nname: local-b\ndescription: Local B\n---\n",
			".claude/skills/local-a/SKILL.md": "---\nname: local-a\ndescription: Dup ignored\n---\n",
		});
		cfg.lanes = { ...cfg.lanes, runtime: "omp" };
		setLanesSkillPacks(["p1"]);

		lanes.set("api-lane", makeLane("api-lane", repo, { mode: "coding", home: "ch:101", runtime: "claude", model: "anthropic/custom-model:high" }));
		discord.channels.work = { "101": "api" };
		discord.channels.homes = { "api-lane": "101" };

		// Inherited global skill_packs
		const inherited = await call("/api/project-structure?key=ch:101");
		expect(inherited.status).toBe(200);
		expect(JSON.stringify(inherited.json)).not.toContain("TOP-SECRET-INSTRUCTION-BODY");
		expect(JSON.stringify(inherited.json)).not.toContain("COPILOT-SECRET");
		expect(JSON.stringify(inherited.json)).not.toContain("OMP-SECRET");
		expect(inherited.json).toMatchObject({
			recordKey: "ch:101",
			title: "api",
			cwd: repo,
			isCoding: true,
			dotzCore: { installed: true, commit: "deadbeef" },
			runtime: { effective: "claude", global: "omp", overridden: true },
			model: { effective: "anthropic/custom-model", overridden: true },
			effort: { effective: "high", overridden: true },
			chatTarget: "ch:101",
		});
		expect(inherited.json.skills.inherited).toBe(true);
		expect(inherited.json.skills.override).toBeNull();
		expect(inherited.json.skills.effectivePacks).toEqual([{ name: "p1", activeSkills: ["s1", "s2"], totalSkills: 2 }]);
		expect(inherited.json.skills.repoSkills).toEqual([
			{ name: "local-a", description: "Local A", source: ".dotz/skills" },
			{ name: "local-b", description: "Local B", source: ".agents/skills" },
		]);
		expect(inherited.json.instructions.map((i: { file: string }) => i.file)).toEqual([
			"AGENTS.md",
			".github/copilot-instructions.md",
			".omp/notes.md",
		]);
		expect(inherited.json.instructions[0]).toMatchObject({ file: "AGENTS.md", heading: "Project Guide" });
		expect(inherited.json.denyRules).toEqual([{ pattern: "rm\\s+-rf", reason: "never wipe", file: "AGENTS.md" }]);

		// Per-project override with disabled skill
		saveProject({ key: "ch:101", skill_packs: [{ pack: "p1", disabled: ["s2"] }], purpose: "API 서비스" });
		const overridden = await call("/api/project-structure?key=ch:101");
		expect(overridden.status).toBe(200);
		expect(overridden.json.skills.inherited).toBe(false);
		expect(overridden.json.skills.override).toEqual([{ pack: "p1", disabled: ["s2"] }]);
		expect(overridden.json.skills.effectivePacks).toEqual([{ name: "p1", activeSkills: ["s1"], totalSkills: 2, disabled: ["s2"] }]);
		expect(overridden.json.automation.purpose).toBe("API 서비스");

		// Folder-only project gets chatTarget = "main"
		const folderOnly = makeDir("dotz-ps-folder-");
		lanes.set("solo-lane", makeLane("solo-lane", folderOnly, { mode: "assistant" }));
		const solo = await call(`/api/project-structure?key=${encodeURIComponent(`dir:${folderOnly}`)}`);
		expect(solo.status).toBe(200);
		expect(solo.json.chatTarget).toBe("main");
		expect(solo.json.isCoding).toBe(false);

		expect((await call("/api/project-structure")).status).toBe(400);
		expect((await call("/api/project-structure?key=ch:999999")).status).toBe(404);
	});

	test("/file serves allowlisted files with 200KB cap and rejects traversal, disallowed paths, and symlinks", async () => {
		const repo = makeDir("dotz-ps-file-");
		const outside = makeDir("dotz-ps-outside-");
		writeTree(outside, { "secret.md": "OUTSIDE-SECRET\n" });
		const big = "x".repeat(210 * 1024);
		writeTree(repo, {
			"AGENTS.md": "# Hello\nBody text.\n",
			".github/copilot-instructions.md": "Copilot body\n",
			".omp/notes.md": "OMP body\n",
			".omp/big.txt": big,
			".omp/script.ts": "console.log(1)\n",
			".omp/sub/deep.md": "nested\n",
			".omp/.hidden.md": "hidden\n",
			".env": "SECRET=1\n",
			"package.json": "{}\n",
		});
		symlinkSync(join(outside, "secret.md"), join(repo, "CLAUDE.md"));
		symlinkSync(join(outside, "secret.md"), join(repo, ".omp", "link.md"));

		lanes.set("file-lane", makeLane("file-lane", repo, { home: "ch:202" }));
		discord.channels.work = { "202": "files" };
		discord.channels.homes = { "file-lane": "202" };

		// Allowlisted root, .github, and .omp files work.
		const agents = await call("/api/project-structure/file?key=ch:202&file=AGENTS.md");
		expect(agents).toEqual({ status: 200, json: { file: "AGENTS.md", content: "# Hello\nBody text.\n", truncated: false } });

		const copilot = await call("/api/project-structure/file?key=ch:202&file=.github/copilot-instructions.md");
		expect(copilot).toEqual({ status: 200, json: { file: ".github/copilot-instructions.md", content: "Copilot body\n", truncated: false } });

		const ompNote = await call("/api/project-structure/file?key=ch:202&file=.omp/notes.md");
		expect(ompNote).toEqual({ status: 200, json: { file: ".omp/notes.md", content: "OMP body\n", truncated: false } });

		// 200KB cap truncates cleanly.
		const truncated = await call("/api/project-structure/file?key=ch:202&file=.omp/big.txt");
		expect(truncated.status).toBe(200);
		expect(truncated.json.truncated).toBe(true);
		expect(Buffer.byteLength(truncated.json.content)).toBe(200 * 1024);

		// Symlinks, traversal, and disallowed files are all blocked with 403.
		for (const bad of [
			"CLAUDE.md",
			".omp/link.md",
			"../outside/secret.md",
			".omp/../AGENTS.md",
			".omp/sub/deep.md",
			".omp/.hidden.md",
			".omp/script.ts",
			".env",
			"package.json",
			"/etc/passwd",
			".omp\\notes.md",
		]) {
			const res = await call(`/api/project-structure/file?key=ch:202&file=${encodeURIComponent(bad)}`);
			expect(res.status).toBe(403);
		}

		// Missing allowlisted file returns 404; missing params return 400; unknown project returns 404.
		expect((await call("/api/project-structure/file?key=ch:202&file=GEMINI.md")).status).toBe(404);
		expect((await call("/api/project-structure/file?key=ch:202")).status).toBe(400);
		expect((await call("/api/project-structure/file?key=ch:999&file=AGENTS.md")).status).toBe(404);
	});
});
