import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cfg, CONFIG_FILE, DATA_DIR, HUB_TOKEN, setLanesSkillPacks } from "./config.ts";
import { featureCatalog } from "./features.ts";
import { loadProjects, saveProject } from "./projects.ts";
import { routeSkillPacks } from "./skill-packs-api.ts";

const PACKS_ROOT = join(DATA_DIR, "skill-packs");
const CORE_DIR = join(DATA_DIR, "dotz-core");
const PROJECTS_FILE = join(DATA_DIR, "projects.json");
const extras: string[] = [];
const savedLanes = { ...cfg.lanes };

function writeTree(root: string, files: Record<string, string>): void {
	for (const [rel, text] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, text);
	}
}

async function call(path: string, init: RequestInit = {}): Promise<{ status: number; json: any }> {
	const url = new URL(`http://127.0.0.1${path}`);
	const req = new Request(url, init);
	const res = await routeSkillPacks(req, url);
	expect(res).toBeDefined();
	return { status: res!.status, json: await res!.json() };
}

beforeEach(() => {
	rmSync(PACKS_ROOT, { recursive: true, force: true });
	rmSync(CORE_DIR, { recursive: true, force: true });
	rmSync(PROJECTS_FILE, { force: true });
	setLanesSkillPacks([]);
});

afterEach(() => {
	rmSync(PACKS_ROOT, { recursive: true, force: true });
	rmSync(CORE_DIR, { recursive: true, force: true });
	rmSync(PROJECTS_FILE, { force: true });
	for (const d of extras.splice(0)) rmSync(d, { recursive: true, force: true });
	cfg.lanes = { ...savedLanes };
});

describe("/api/skill-packs", () => {
	test("GET returns dotzCore status, active specs, and installed packs with per-skill enabled state", async () => {
		writeTree(CORE_DIR, { SHIPPED_FROM: "abc12345\n" });
		writeTree(join(PACKS_ROOT, "alpha"), {
			"skills/s1/SKILL.md": "---\nname: s1\ndescription: Skill one\n---\n",
			"skills/s2/SKILL.md": "---\nname: s2\ndescription: Skill two\n---\n",
			"rules/r1.md": "rule\n",
			"agents/reviewer.md": "agent\n",
			"source.json": '{"repo":"owner/alpha"}\n',
			"adapt-notes.md": "# Notes\n",
		});
		writeTree(join(PACKS_ROOT, "beta"), {
			"skills/b1/SKILL.md": "---\nname: b1\ndescription: Beta skill\n---\n",
		});
		setLanesSkillPacks([{ pack: "alpha", disabled: ["s2"] }]);

		const res = await call("/api/skill-packs");
		expect(res.status).toBe(200);
		expect(res.json.dotzCore).toEqual({ installed: true, commit: "abc12345" });
		expect(res.json.active).toEqual([{ pack: "alpha", disabled: ["s2"] }]);
		expect(res.json.packs).toHaveLength(2);
		expect(res.json.packs[0]).toMatchObject({
			name: "alpha",
			enabled: true,
			activeSkills: ["s1"],
			skills: [
				{ name: "s1", description: "Skill one", enabled: true },
				{ name: "s2", description: "Skill two", enabled: false },
			],
			rules: ["r1.md"],
			agents: ["reviewer.md"],
			source: { repo: "owner/alpha" },
			adaptNotes: "# Notes\n",
		});
		expect(res.json.packs[1]).toMatchObject({
			name: "beta",
			enabled: false,
			activeSkills: [],
			skills: [{ name: "b1", description: "Beta skill", enabled: false }],
		});
	});

	test("PUT validates active specs, persists atomically to config.json, updates cfg, and rejects invalid input", async () => {
		writeTree(join(PACKS_ROOT, "p1"), {
			"skills/a/SKILL.md": "---\nname: a\ndescription: A\n---\n",
			"skills/b/SKILL.md": "---\nname: b\ndescription: B\n---\n",
		});

		const put = await call("/api/skill-packs", {
			method: "PUT",
			body: JSON.stringify({ active: [{ pack: "p1", only: ["a"] }] }),
		});
		expect(put.status).toBe(200);
		expect(put.json.active).toEqual([{ pack: "p1", only: ["a"] }]);
		expect(put.json.packs[0].activeSkills).toEqual(["a"]);
		expect(cfg.lanes.skill_packs).toEqual([{ pack: "p1", only: ["a"] }]);
		const disk = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
		expect(disk.lanes.skill_packs).toEqual([{ pack: "p1", only: ["a"] }]);

		for (const badBody of [
			{ active: "p1" },
			{ active: [""] },
			{ active: ["../escape"] },
			{ active: ["~/../escape"] },
			{ active: [{ pack: "p1", only: "a" }] },
			{ active: [{ pack: "p1", disabled: ["../x"] }] },
		]) {
			const bad = await call("/api/skill-packs", { method: "PUT", body: JSON.stringify(badBody) });
			expect(bad.status).toBe(400);
		}
	});

	test("DELETE blocks agent token, rejects invalid names and symlinks, removes real pack, and scrubs config.json + projects.json", async () => {
		writeTree(join(PACKS_ROOT, "victim"), { "skills/x/SKILL.md": "---\nname: x\ndescription: X\n---\n" });
		writeTree(join(PACKS_ROOT, "keeper"), { "skills/k/SKILL.md": "---\nname: k\ndescription: K\n---\n" });
		const outside = mkdtempSync(join(tmpdir(), "dotz-outside-pack-"));
		extras.push(outside);
		writeTree(outside, { "skills/out/SKILL.md": "outside\n" });
		symlinkSync(outside, join(PACKS_ROOT, "linked"));

		setLanesSkillPacks([{ pack: "victim", disabled: ["x"] }, "keeper"]);
		saveProject({ key: "ch:42", skill_packs: ["victim", "keeper"] });

		// Agent token blocked with 403.
		const agentDel = await call("/api/skill-packs/victim", {
			method: "DELETE",
			headers: { "x-dotz-token": HUB_TOKEN },
		});
		expect(agentDel.status).toBe(403);
		expect(existsSync(join(PACKS_ROOT, "victim"))).toBe(true);

		// Invalid names rejected with 400.
		for (const bad of ["..%2Fetc", "Upper", ".hidden", "bad.name"]) {
			const res = await call(`/api/skill-packs/${bad}`, { method: "DELETE" });
			expect(res.status).toBe(400);
		}

		// Symlink directory rejected with 400 and outside target stays intact.
		const symRes = await call("/api/skill-packs/linked", { method: "DELETE" });
		expect(symRes.status).toBe(400);
		expect(existsSync(outside)).toBe(true);

		// Nonexistent returns 404.
		const missing = await call("/api/skill-packs/ghost", { method: "DELETE" });
		expect(missing.status).toBe(404);

		// Owner DELETE removes directory and scrubs both config.json and projects.json.
		const ok = await call("/api/skill-packs/victim", { method: "DELETE" });
		expect(ok.status).toBe(200);
		expect(existsSync(join(PACKS_ROOT, "victim"))).toBe(false);
		expect(ok.json.active).toEqual(["keeper"]);
		expect(JSON.parse(readFileSync(CONFIG_FILE, "utf8")).lanes.skill_packs).toEqual(["keeper"]);
		expect(loadProjects()["ch:42"]?.skill_packs).toEqual(["keeper"]);
	});

	test("featureCatalog surfaces active skill-pack skills with pack field, lanes stage, personal origin, and deduplication", async () => {
		writeTree(join(PACKS_ROOT, "custom-pack"), {
			"skills/unique-skill-z/SKILL.md": "---\nname: unique-skill-z\ndescription: Pack skill Z.\n---\n",
			"skills/muted-skill-z/SKILL.md": "---\nname: muted-skill-z\ndescription: Disabled skill.\n---\n",
		});
		setLanesSkillPacks([{ pack: "custom-pack", disabled: ["muted-skill-z"] }]);

		const cat = await featureCatalog();
		const hit = cat.features.find(f => f.name === "unique-skill-z");
		expect(hit).toMatchObject({
			form: "스킬",
			origin: "personal",
			stage: "lanes",
			strength: "advisory",
			pack: "custom-pack",
		});
		expect(cat.features.some(f => f.name === "muted-skill-z")).toBe(false);
	});
});
