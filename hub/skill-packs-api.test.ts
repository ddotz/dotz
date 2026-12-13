import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cfg, CONFIG_FILE, DATA_DIR, HUB_TOKEN, setLanesSkillPacks } from "./config.ts";
import { featureCatalog } from "./features.ts";
import { loadProjects, saveProject } from "./projects.ts";
import { routeSkillPacks } from "./skill-packs-api.ts";

function buildZip(files: Record<string, string>): Buffer {
	const stage = realpathSync(mkdtempSync(join(tmpdir(), "skp-zip-src-")));
	const outZip = join(tmpdir(), `skp-zip-out-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.zip`);
	try {
		for (const [rel, content] of Object.entries(files)) {
			const full = join(stage, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		}
		const proc = Bun.spawnSync(["zip", "-r", "-q", outZip, "."], { cwd: stage, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
		if (proc.exitCode !== 0) throw new Error(`zip failed: ${proc.stderr.toString("utf8")}`);
		return readFileSync(outZip);
	} finally {
		rmSync(stage, { recursive: true, force: true });
		rmSync(outZip, { force: true });
	}
}

function makeRawZip(entries: Array<{ name: string; content: string }>): Buffer {
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		crcTable[n] = c >>> 0;
	}
	const crc32 = (buf: Buffer): number => {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const nameBuf = Buffer.from(e.name, "utf8");
		const dataBuf = Buffer.from(e.content, "utf8");
		const crc = crc32(dataBuf);
		const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(dataBuf.length, 18);
		local.writeUInt32LE(dataBuf.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		nameBuf.copy(local, 30);
		dataBuf.copy(local, 30 + nameBuf.length);
		locals.push(local);

		const cd = Buffer.alloc(46 + nameBuf.length);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(dataBuf.length, 20);
		cd.writeUInt32LE(dataBuf.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt32LE(offset, 42);
		nameBuf.copy(cd, 46);
		centrals.push(cd);
		offset += local.length;
	}
	const cdBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cdBuf, eocd]);
}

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

	test("POST /api/skill-packs/import installs a .zip full skill pack, auto-enables it, and preserves active spec on update", async () => {
		const zip = buildZip({
			"my-pack/source.json": JSON.stringify({ name: "studio-kit", repo: "owner/studio-kit" }),
			"my-pack/skills/palette/SKILL.md": "---\nname: palette\ndescription: Color palette helper\n---\n# Palette\n",
			"my-pack/skills/motion/SKILL.md": "---\nname: motion\ndescription: Motion helper\n---\n# Motion\n",
			"my-pack/rules/style.md": "# Style rule\n",
		});

		const res = await call("/api/skill-packs/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "my-pack.zip", dataBase64: zip.toString("base64") }),
		});
		expect(res.status).toBe(200);
		expect(res.json.ok).toBe(true);
		expect(res.json.pack).toBe("studio-kit");
		expect(res.json.active).toEqual(["studio-kit"]);
		expect(res.json.packs).toHaveLength(1);
		expect(res.json.packs[0]).toMatchObject({
			name: "studio-kit",
			enabled: true,
			activeSkills: ["motion", "palette"],
			rules: ["style.md"],
		});

		setLanesSkillPacks([{ pack: "studio-kit", only: ["palette"] }]);
		const updateRes = await call("/api/skill-packs/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "my-pack.zip", dataBase64: zip.toString("base64") }),
		});
		expect(updateRes.status).toBe(200);
		expect(updateRes.json.active).toEqual([{ pack: "studio-kit", only: ["palette"] }]);
		expect(updateRes.json.packs[0].activeSkills).toEqual(["palette"]);
	});

	test("POST /api/skill-packs/import auto-wraps a single root SKILL.md folder payload into skills/<name>/SKILL.md", async () => {
		const skillMd = "---\nname: quick-audit\ndescription: Audits code quickly\n---\n# Quick Audit\n";
		const res = await call("/api/skill-packs/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				folderName: "Quick Audit Folder",
				files: [
					{ path: ".DS_Store", dataBase64: Buffer.from("junk").toString("base64") },
					{ path: "__MACOSX/SKILL.md", dataBase64: Buffer.from("junk").toString("base64") },
					{ path: "SKILL.md", dataBase64: Buffer.from(skillMd).toString("base64") },
					{ path: "scripts/check.sh", dataBase64: Buffer.from("#!/bin/sh\nexit 0\n").toString("base64") },
				],
			}),
		});
		expect(res.status).toBe(200);
		expect(res.json.ok).toBe(true);
		expect(res.json.pack).toBe("quick-audit");
		expect(res.json.active).toEqual(["quick-audit"]);
		expect(existsSync(join(PACKS_ROOT, "quick-audit", "skills", "quick-audit", "SKILL.md"))).toBe(true);
		expect(existsSync(join(PACKS_ROOT, "quick-audit", "skills", "quick-audit", "scripts", "check.sh"))).toBe(true);
		expect(res.json.packs[0]).toMatchObject({
			name: "quick-audit",
			enabled: true,
			skills: [{ name: "quick-audit", description: "Audits code quickly", enabled: true }],
		});
	});

	test("POST /api/skill-packs/import rejects zip-slip/traversal, agent token, and invalid pack layout", async () => {
		const validSkill = Buffer.from("---\nname: ok-skill\ndescription: ok\n---\n").toString("base64");

		const agentRes = await call("/api/skill-packs/import", {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-dotz-token": HUB_TOKEN },
			body: JSON.stringify({ folderName: "ok-skill", files: [{ path: "SKILL.md", dataBase64: validSkill }] }),
		});
		expect(agentRes.status).toBe(403);

		const badZip = makeRawZip([
			{ name: "../escaped.md", content: "bad" },
			{ name: "SKILL.md", content: "---\nname: evil\n---\n" },
		]);
		const slipZipRes = await call("/api/skill-packs/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "evil.zip", dataBase64: badZip.toString("base64") }),
		});
		expect(slipZipRes.status).toBe(400);
		expect(existsSync(join(DATA_DIR, "escaped.md"))).toBe(false);

		const slipFolderRes = await call("/api/skill-packs/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				folderName: "evil-folder",
				files: [{ path: "../escaped.md", dataBase64: validSkill }],
			}),
		});
		expect(slipFolderRes.status).toBe(400);

		const invalidRes = await call("/api/skill-packs/import", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				folderName: "random-notes",
				files: [{ path: "README.md", dataBase64: Buffer.from("just a readme").toString("base64") }],
			}),
		});
		expect(invalidRes.status).toBe(400);
		expect(invalidRes.json.error).toContain("유효한 스킬 팩이 아닙니다");
	});
});
