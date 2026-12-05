// HTTP routes for managing installed skill packs and global `lanes.skill_packs` activation (/api/skill-packs).
import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { DATA_DIR, lanesSkillPacks, setLanesSkillPacks, type SkillPackSpec } from "./config.ts";
import { isAgentRequest } from "./model-guard.ts";
import { scrubProjectSkillPack } from "./projects.ts";
import { body, json } from "./routes-util.ts";
import { dotzCoreStatus, listInstalledPacks, normalizePackSpec, packSpecName, validateSkillPackSpecs } from "./skill-packs.ts";

const SAFE_PACK_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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
