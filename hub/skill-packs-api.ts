// HTTP routes for managing installed skill packs and global `lanes.skill_packs` activation (/api/skill-packs).
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { DATA_DIR, lanesSkillPacks, setLanesSkillPacks, type SkillPackSpec } from "./config.ts";
import { cleanupPath, isWithinRoot, parseImportBody, resolveCanonical, slugifyImportName, stageImportPayload } from "./import-stage.ts";
import { isAgentRequest } from "./model-guard.ts";
import { scrubProjectSkillPack } from "./projects.ts";
import { body, json } from "./routes-util.ts";
import { dotzCoreStatus, hasSkills, listInstalledPacks, normalizePackSpec, packSpecName, validateSkillPackSpecs } from "./skill-packs.ts";

const SAFE_PACK_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const INVALID_PACK_ERROR = "유효한 스킬 팩이 아닙니다 (SKILL.md, rules/, agents/, AGENTS.md 중 하나가 필요해요)";

export type InstalledPackInfo = {
	name: string;
	dir: string;
	enabled: boolean;
	activeSkills: string[];
	skills: Array<{ name: string; description: string; enabled: boolean }>;
	rules: string[];
	agents: string[];
	source?: Record<string, unknown>;
	adaptNotes?: string;
};

export type SkillPacksView = {
	dotzCore: { installed: boolean; commit?: string };
	active: SkillPackSpec[];
	packs: InstalledPackInfo[];
};

/** Builds the `GET /api/skill-packs` payload from `<dataDir>/dotz-core`, `<dataDir>/skill-packs`, and `lanes.skill_packs`. */
export function skillPacksView(dataDir = DATA_DIR): SkillPacksView {
	const active = lanesSkillPacks();
	const activeByName = new Map(active.map(spec => [packSpecName(spec), normalizePackSpec(spec)]));
	const packs: InstalledPackInfo[] = listInstalledPacks(dataDir).map(pack => {
		const spec = activeByName.get(pack.name);
		const enabled = Boolean(spec);
		const only = spec?.only ? new Set(spec.only) : undefined;
		const disabled = spec?.disabled ? new Set(spec.disabled) : undefined;
		const skills = pack.skills.map(skill => ({
			name: skill.name,
			description: skill.description,
			enabled: enabled && (!only || only.has(skill.name)) && (!disabled || !disabled.has(skill.name)),
		}));
		return {
			name: pack.name,
			dir: pack.dir,
			enabled,
			activeSkills: skills.filter(s => s.enabled).map(s => s.name),
			skills,
			rules: pack.rules,
			agents: pack.agents,
			...(pack.source ? { source: pack.source } : {}),
			...(pack.adaptNotes !== undefined ? { adaptNotes: pack.adaptNotes } : {}),
		};
	});
	return {
		dotzCore: dotzCoreStatus(dataDir),
		active,
		packs,
	};
}

function isRegularFile(path: string): boolean {
	return Boolean(lstatSync(path, { throwIfNoEntry: false })?.isFile());
}

function isRealDir(path: string): boolean {
	const st = lstatSync(path, { throwIfNoEntry: false });
	return Boolean(st && st.isDirectory() && !st.isSymbolicLink());
}

function hasMdFiles(dir: string): boolean {
	if (!isRealDir(dir)) return false;
	try {
		return readdirSync(dir).some(name => name.endsWith(".md") && isRegularFile(join(dir, name)));
	} catch (err) {
		void err;
		return false;
	}
}

function readSourceName(dir: string): string {
	const file = join(dir, "source.json");
	if (!isRegularFile(file)) return "";
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const rec = parsed as Record<string, unknown>;
			if (typeof rec.name === "string" && rec.name.trim()) return rec.name.trim();
		}
	} catch (err) {
		void err;
	}
	return "";
}

function readSkillFrontmatterName(skillMdPath: string): string {
	let text: string;
	try {
		text = readFileSync(skillMdPath, "utf8");
	} catch (err) {
		void err;
		return "";
	}
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
	if (!fm) return "";
	try {
		const parsed = Bun.YAML.parse(fm) as Record<string, unknown> | null;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			if (typeof parsed.name === "string" && parsed.name.trim()) return parsed.name.trim();
			if (typeof parsed.displayName === "string" && parsed.displayName.trim()) return parsed.displayName.trim();
		}
	} catch (err) {
		void err;
	}
	const match = /^(?:name|displayName):\s*(.+)$/m.exec(fm);
	return match ? match[1]!.trim().replace(/^["']|["']$/g, "") : "";
}

async function importPack(req: Request, dataDir: string): Promise<Response> {
	const payload = await parseImportBody(req);
	if (!payload.ok) return json({ error: payload.error }, payload.status);

	const packsRoot = join(dataDir, "skill-packs");
	const staged = stageImportPayload(payload, packsRoot);
	if (!staged.ok) return json({ error: staged.error }, staged.status);

	const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
	const tmpWrapDir = join(packsRoot, `.wrap-${stamp}`);
	const tmpBackupDir = join(packsRoot, `.backup-${stamp}`);
	try {
		const src = staged.canonicalSource;
		const isFullPack = hasSkills(join(src, "skills"))
			|| hasSkills(src)
			|| hasMdFiles(join(src, "rules"))
			|| hasMdFiles(join(src, "agents"))
			|| isRegularFile(join(src, "AGENTS.md"));
		const rootSkillMd = join(src, "SKILL.md");
		const isSingleSkill = !isFullPack && isRegularFile(rootSkillMd);
		if (!isFullPack && !isSingleSkill) return json({ error: INVALID_PACK_ERROR }, 400);

		const fmName = isSingleSkill ? readSkillFrontmatterName(rootSkillMd) : "";
		const candidates = [readSourceName(src), ...(isSingleSkill ? [fmName] : []), staged.displayName];
		let packName = "";
		for (const raw of candidates) {
			if (!raw) continue;
			const slug = slugifyImportName(raw, "", 64);
			if (slug && SAFE_PACK_NAME.test(slug)) {
				packName = slug;
				break;
			}
		}
		if (!packName) return json({ error: "invalid skill pack name" }, 400);

		let installSource = staged.sourceDir;
		if (isSingleSkill) {
			const skillSlug = slugifyImportName(fmName || staged.displayName, packName, 64);
			const skillsDir = join(tmpWrapDir, "skills");
			mkdirSync(skillsDir, { recursive: true });
			renameSync(staged.sourceDir, join(skillsDir, skillSlug));
			installSource = tmpWrapDir;
		}

		mkdirSync(packsRoot, { recursive: true });
		const realRoot = resolveCanonical(packsRoot);
		if (!realRoot) return json({ error: "failed to resolve skill-packs directory" }, 500);
		const destDir = join(realRoot, packName);
		if (!isWithinRoot(destDir, realRoot) || destDir === realRoot) {
			return json({ error: "pack path escapes skill-packs directory" }, 400);
		}
		const existingSt = lstatSync(destDir, { throwIfNoEntry: false });
		if (existingSt && (existingSt.isSymbolicLink() || !existingSt.isDirectory())) {
			return json({ error: "pack target must be a real directory" }, 400);
		}
		const hadExisting = Boolean(existingSt);
		if (hadExisting) renameSync(destDir, tmpBackupDir);
		try {
			renameSync(installSource, destDir);
		} catch (err) {
			if (hadExisting && existsSync(tmpBackupDir) && !existsSync(destDir)) {
				renameSync(tmpBackupDir, destDir);
			}
			return json({ error: err instanceof Error ? err.message : "failed to install skill pack" }, 500);
		}
		const realDest = resolveCanonical(destDir);
		if (!realDest || !isWithinRoot(realDest, realRoot) || realDest === realRoot) {
			cleanupPath(destDir);
			return json({ error: "pack path escapes skill-packs directory" }, 400);
		}

		if (!hadExisting) {
			const current = lanesSkillPacks();
			if (!current.some(spec => packSpecName(spec) === packName)) {
				setLanesSkillPacks([...current, packName]);
			}
		}
		return json({ ok: true, pack: packName, ...skillPacksView(dataDir) });
	} finally {
		staged.cleanup();
		cleanupPath(tmpWrapDir);
		cleanupPath(tmpBackupDir);
	}
}

function deletePack(name: string, dataDir: string): Response {
	if (!SAFE_PACK_NAME.test(name)) return json({ error: "invalid pack name" }, 400);
	const packsRoot = join(dataDir, "skill-packs");
	if (!existsSync(packsRoot)) return json({ error: "pack not found" }, 404);
	const target = join(packsRoot, name);
	const st = lstatSync(target, { throwIfNoEntry: false });
	if (!st) return json({ error: "pack not found" }, 404);
	if (st.isSymbolicLink() || !st.isDirectory()) return json({ error: "pack target must be a real directory" }, 400);
	const realRoot = realpathSync(packsRoot);
	const realTarget = realpathSync(target);
	if (realTarget === realRoot || !realTarget.startsWith(`${realRoot}${sep}`)) {
		return json({ error: "pack path escapes skill-packs directory" }, 400);
	}
	rmSync(target, { recursive: true, force: true });
	const current = lanesSkillPacks();
	const remaining = current.filter(spec => packSpecName(spec) !== name);
	if (remaining.length !== current.length) setLanesSkillPacks(remaining);
	scrubProjectSkillPack(name);
	return json(skillPacksView(dataDir));
}

/** Handles `GET /api/skill-packs`, `PUT /api/skill-packs`, and `DELETE /api/skill-packs/:name`. */
export async function routeSkillPacks(req: Request, url: URL, dataDir = DATA_DIR): Promise<Response | undefined> {
	if (url.pathname === "/api/skill-packs") {
		if (req.method === "GET") return json(skillPacksView(dataDir));
		if (req.method === "PUT") {
			const b = await body(req);
			try {
				const validated = validateSkillPackSpecs(b.active);
				setLanesSkillPacks(validated);
				return json(skillPacksView(dataDir));
			} catch (error) {
				return json({ error: (error as Error).message }, 400);
			}
		}
		return json({ error: "method not allowed" }, 405);
	}
	if (url.pathname === "/api/skill-packs/import") {
		if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
		if (isAgentRequest(req)) return json({ error: "owner only" }, 403);
		return importPack(req, dataDir);
	}
	const delMatch = /^\/api\/skill-packs\/([^/]+)$/.exec(url.pathname);
	if (!delMatch) return undefined;
	if (req.method !== "DELETE") return json({ error: "method not allowed" }, 405);
	if (isAgentRequest(req)) return json({ error: "owner only" }, 403);
	let name: string;
	try {
		name = decodeURIComponent(delMatch[1]!);
	} catch {
		// malformed percent-encoding in pack name is rejected as 400
		return json({ error: "invalid pack name" }, 400);
	}
	return deletePack(name, dataDir);
}
