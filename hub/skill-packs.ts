import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { SkillPackSpec } from "./config.ts";

export type GateRulesConfig = { no_comments?: boolean; strict_forms?: boolean; mistakes?: boolean };

export type MaterializeOpts = {
	coreDir: string;
	dataDir: string;
	skillPacks: readonly SkillPackSpec[];
	gateRules?: GateRulesConfig;
	worktree?: string;
	home?: string;
	warn?: (message: string) => void;
};

export type MaterializedPacks = {
	dir: string;
	coreDir: string;
	fingerprint: string;
};

export type InstalledPackMeta = {
	name: string;
	dir: string;
	skills: Array<{ name: string; description: string }>;
	rules: string[];
	agents: string[];
	source?: Record<string, unknown>;
	adaptNotes?: string;
};

const COMPILED_DIR = "compiled-packs";
const READY_MARKER = ".READY";
const MAX_COMPILED_DIRS = 10;
const CORE_SYMLINKS = [
	{ name: "harness", type: "dir" as const },
	{ name: "extensions", type: "dir" as const },
	{ name: "adapters", type: "dir" as const },
	{ name: "SHIPPED_FROM", type: "file" as const },
];
const REPO_SKILL_OVERLAYS = [join(".agents", "skills"), join(".dotz", "skills")];
const DEFAULT_PLUGIN_DESCRIPTION = "The dotz-core coding harness: deterministic done gate, guard, and autonomous execution core.";

const CLAUDE_TOOLS: Record<string, string[]> = {
	read: ["Read"],
	grep: ["Grep"],
	glob: ["Glob"],
	find: ["Glob"],
	edit: ["Edit", "MultiEdit"],
	write: ["Write"],
	bash: ["Bash"],
	fetch: ["WebFetch"],
	web_search: ["WebSearch"],
};

/** An omp agent file as a Claude Code agent: its tools mapped to Claude Code's, and no `model` (an omp model role such as `@plan` is no Claude model; the agent inherits the session's). Throws on a tool with no mapping. */
export function claudeAgent(text: string, file: string): string {
	const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
	if (!front) throw new Error(`agent ${file} has no frontmatter`);
	const lines = front[1]!.split("\n").filter(l => !/^model:/.test(l));
	const at = lines.findIndex(l => /^tools:/.test(l));
	if (at >= 0) {
		const tools = lines[at]!.replace(/^tools:\s*/, "").split(",").map(t => t.trim()).filter(Boolean);
		const unknown = tools.filter(t => !CLAUDE_TOOLS[t]);
		if (unknown.length) throw new Error(`agent ${file} names tools Claude Code has no counterpart for: ${unknown.join(", ")}`);
		lines[at] = `tools: ${[...new Set(tools.flatMap(t => CLAUDE_TOOLS[t]!))].join(", ")}`;
	}
	return `---\n${lines.join("\n")}\n---\n${text.slice(front[0].length)}`;
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const isDir = (path: string): boolean => Boolean(statSync(path, { throwIfNoEntry: false })?.isDirectory());
const isFile = (path: string): boolean => Boolean(statSync(path, { throwIfNoEntry: false })?.isFile());

/** True when `skillsDir` exists and holds at least one `<name>/SKILL.md` skill directory. */
export function hasSkills(skillsDir: string): boolean {
	if (!isDir(skillsDir)) return false;
	try {
		return readdirSync(skillsDir).some(name => !name.startsWith(".") && isDir(join(skillsDir, name)) && isFile(join(skillsDir, name, "SKILL.md")));
	} catch {
		// unreadable skills dir is treated as empty
		return false;
	}
}

/** Persistent `<coreDir>` for a payload dir: follows the `<compiled>/harness` symlink back to `<coreDir>`, or returns `dir` unchanged when it is already a standalone payload. */
export function resolveHarnessHome(dir: string): string {
	const link = join(dir, "harness");
	try {
		if (lstatSync(link).isSymbolicLink()) return dirname(resolve(dir, readlinkSync(link)));
	} catch {
		// missing or non-symlink harness falls back to dir itself
	}
	return dir;
}

const PACK_SHORT_NAME = /^[a-zA-Z0-9._-]+$/;
const SKILL_NAME_RE = /^[^/\\\0]+$/;

const cleanFilterNames = (list: readonly string[] | undefined): string[] | undefined => {
	if (!Array.isArray(list)) return undefined;
	const out = [...new Set(list.filter((s): s is string => typeof s === "string").map(s => s.trim()).filter(Boolean))].sort(byCodePoint);
	return out.length > 0 ? out : undefined;
};

/** Returns the trimmed pack identifier of a `SkillPackSpec` (string or `{ pack, only?, disabled? }`). */
export function packSpecName(spec: SkillPackSpec): string {
	return (typeof spec === "string" ? spec : spec.pack).trim();
}

/** Normalizes a `SkillPackSpec` into `{ pack, only?, disabled? }` with sorted, deduplicated skill filters. */
export function normalizePackSpec(spec: SkillPackSpec): { pack: string; only?: string[]; disabled?: string[] } {
	if (typeof spec === "string") return { pack: spec.trim() };
	const only = cleanFilterNames(spec.only);
	const disabled = cleanFilterNames(spec.disabled);
	return {
		pack: String(spec.pack ?? "").trim(),
		...(only ? { only } : {}),
		...(disabled ? { disabled } : {}),
	};
}

function validatePackName(raw: string): string {
	const name = raw.trim();
	if (!name || name === "." || name === "..") throw new Error("skill_packs entry pack name must not be empty");
	if (name.includes("\0") || name.includes("\\")) throw new Error(`invalid skill pack name: ${name}`);
	if (name.startsWith("/") || name === "~" || name.startsWith("~/")) {
		if (name.split("/").some(s => s === "..")) throw new Error(`path traversal is not allowed in skill pack: ${name}`);
		return name;
	}
	if (name.includes("/") || !PACK_SHORT_NAME.test(name)) {
		throw new Error(`invalid skill pack name: ${name}`);
	}
	return name;
}

function validateSkillFilterList(raw: unknown, field: "only" | "disabled"): string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new Error(`skill_packs ${field} must be an array of strings`);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") throw new Error(`skill_packs ${field} entries must be strings`);
		const name = item.trim();
		if (!name || name === "." || name === ".." || !SKILL_NAME_RE.test(name)) {
			throw new Error(`invalid skill name in ${field}: ${String(item)}`);
		}
		if (!seen.has(name)) {
			seen.add(name);
			out.push(name);
		}
	}
	return out.length > 0 ? out : undefined;
}

/** Validates and normalizes an untrusted `skill_packs` array for `PUT /api/skill-packs` and `PUT /api/projects`. */
export function validateSkillPackSpecs(input: unknown): SkillPackSpec[] {
	if (!Array.isArray(input)) throw new Error("skill_packs must be an array");
	const out: SkillPackSpec[] = [];
	const seen = new Set<string>();
	for (const entry of input) {
		if (typeof entry === "string") {
			const pack = validatePackName(entry);
			if (seen.has(pack)) continue;
			seen.add(pack);
			out.push(pack);
			continue;
		}
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new Error("each skill_packs entry must be a string or { pack, only?, disabled? }");
		}
		const obj = entry as Record<string, unknown>;
		if (typeof obj.pack !== "string") throw new Error("skill_packs object entry requires a string pack");
		const pack = validatePackName(obj.pack);
		const only = validateSkillFilterList(obj.only, "only");
		const disabled = validateSkillFilterList(obj.disabled, "disabled");
		if (seen.has(pack)) continue;
		seen.add(pack);
		out.push(only || disabled ? { pack, ...(only ? { only } : {}), ...(disabled ? { disabled } : {}) } : pack);
	}
	return out;
}

/** Parses `name` and `description` from a `SKILL.md` frontmatter block, falling back cleanly when unreadable or unparsed. */
export function parseSkillMeta(skillMdPath: string, fallbackName: string): { name: string; description: string } {
	let text: string;
	try {
		text = readFileSync(skillMdPath, "utf8");
	} catch {
		// unreadable SKILL.md falls back to folder name and empty description
		return { name: fallbackName, description: "" };
	}
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
	if (!fm) return { name: fallbackName, description: "" };
	try {
		const parsed = Bun.YAML.parse(fm) as Record<string, unknown> | null;
		if (parsed && typeof parsed === "object") {
			const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : fallbackName;
			const description = typeof parsed.description === "string" ? parsed.description.replace(/\s+/g, " ").trim() : "";
			return { name, description };
		}
	} catch {
		// fall back to regex parsing when YAML frontmatter has non-standard quoting
	}
	const name = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim().replace(/^["']|["']$/g, "") || fallbackName;
	const description = (/^description:\s*(.+)$/m.exec(fm)?.[1] ?? "").trim().replace(/^["']|["']$/g, "");
	return { name, description };
}

/** Installation status of `<dataDir>/dotz-core` (`SHIPPED_FROM` present and no in-progress `INSTALLING` marker). */
export function dotzCoreStatus(dataDir: string): { installed: boolean; commit?: string } {
	const coreDir = join(dataDir, "dotz-core");
	const shipped = join(coreDir, "SHIPPED_FROM");
	const installing = join(coreDir, "INSTALLING");
	if (!isFile(shipped) || existsSync(installing)) return { installed: false };
	try {
		const commit = readFileSync(shipped, "utf8").trim();
		return { installed: true, ...(commit ? { commit } : {}) };
	} catch {
		// unreadable SHIPPED_FROM treated as not installed
		return { installed: false };
	}
}

/** Resolves one `lanes.skill_packs` entry to a filesystem path: short name -> `<dataDir>/skill-packs/<name>`, `~/` -> home dir, absolute -> as-is. */
export function resolvePackPath(entry: string, dataDir: string, home = homedir()): string | undefined {
	const trimmed = entry.trim();
	if (!trimmed) return undefined;
	if (trimmed === "~" || trimmed.startsWith("~/")) return trimmed.replace(/^~(?=\/|$)/, home);
	if (isAbsolute(trimmed)) return trimmed;
	if (!trimmed.includes("/")) {
		if (trimmed === "." || trimmed === "..") return undefined;
		return join(dataDir, "skill-packs", trimmed);
	}
	return resolve(trimmed);
}

const warnedMissing = new Set<string>();
const MAX_FINGERPRINT_CACHE = 256;
const fingerprintCache = new Map<string, string>();

/** Resets the warn-once missing-pack tracker for unit tests. */
export function resetSkillPackWarningsForTest(): void {
	warnedMissing.clear();
	fingerprintCache.clear();
}

function collectSkillEntries(root: string): Array<[name: string, dir: string]> {
	if (!isDir(root)) return [];
	const out: Array<[string, string]> = [];
	for (const name of readdirSync(root).sort(byCodePoint)) {
		if (name.startsWith(".")) continue;
		const full = join(root, name);
		if (isDir(full) && isFile(join(full, "SKILL.md"))) out.push([name, full]);
	}
	return out;
}

function collectMdFiles(dir: string): Array<[name: string, file: string]> {
	if (!isDir(dir)) return [];
	const out: Array<[string, string]> = [];
	for (const name of readdirSync(dir).sort(byCodePoint)) {
		if (!name.endsWith(".md")) continue;
		const full = join(dir, name);
		if (isFile(full)) out.push([name, full]);
	}
	return out;
}

function statDirectoryTree(parts: string[], root: string, prefix: string): void {
	const visited = new Set<string>();
	const visit = (dir: string, relDir: string) => {
		let real: string;
		try {
			real = realpathSync(dir);
		} catch {
			// broken symlink target cannot be statted
			return;
		}
		if (visited.has(real)) return;
		visited.add(real);
		let names: string[];
		try {
			names = readdirSync(dir).sort(byCodePoint);
		} catch {
			// unreadable directory is skipped
			return;
		}
		for (const name of names) {
			const full = join(dir, name);
			const rel = relDir ? `${relDir}/${name}` : name;
			const st = statSync(full, { throwIfNoEntry: false, bigint: true });
			if (!st) continue;
			if (st.isDirectory()) visit(full, rel);
			else if (st.isFile()) parts.push(`F\0${prefix}\0${rel}\0${st.size}\0${st.mtimeNs}\0${st.ctimeNs}\0${st.ino}`);
		}
	};
	visit(root, "");
}

function hashDirectoryTree(hash: ReturnType<typeof createHash>, root: string, prefix: string): void {
	const visited = new Set<string>();
	const visit = (dir: string, relDir: string) => {
		let real: string;
		try {
			real = realpathSync(dir);
		} catch {
			// broken symlink target cannot be hashed
			return;
		}
		if (visited.has(real)) return;
		visited.add(real);
		let names: string[];
		try {
			names = readdirSync(dir).sort(byCodePoint);
		} catch {
			// unreadable directory is skipped
			return;
		}
		for (const name of names) {
			const full = join(dir, name);
			const rel = relDir ? `${relDir}/${name}` : name;
			const st = statSync(full, { throwIfNoEntry: false });
			if (!st) continue;
			if (st.isDirectory()) visit(full, rel);
			else if (st.isFile()) {
				hash.update(`F\0${prefix}\0${rel}\0`);
				hash.update(readFileSync(full));
				hash.update("\0");
			}
		}
	};
	visit(root, "");
}

function coreStampOf(coreDir: string): string {
	for (const name of [".payload-stamp", "SHIPPED_FROM"]) {
		const file = join(coreDir, name);
		if (isFile(file)) return `${name}:${readFileSync(file, "utf8").trim()}`;
	}
	return "";
}

type ResolvedPack = {
	dir: string;
	only?: string[];
	disabled?: string[];
	skills: Array<[name: string, dir: string]>;
	rules: Array<[name: string, file: string]>;
	agents: Array<[name: string, file: string]>;
	agentsMd?: string;
};

function inspectPack(packDir: string, filter?: { only?: readonly string[]; disabled?: readonly string[] }): ResolvedPack {
	const skillsSub = join(packDir, "skills");
	let skills = isDir(skillsSub) ? collectSkillEntries(skillsSub) : collectSkillEntries(packDir);
	const only = cleanFilterNames(filter?.only);
	const disabled = cleanFilterNames(filter?.disabled);
	if (only && only.length > 0) {
		const allow = new Set(only);
		skills = skills.filter(([name]) => allow.has(name));
	}
	if (disabled && disabled.length > 0) {
		const deny = new Set(disabled);
		skills = skills.filter(([name]) => !deny.has(name));
	}
	const rules = collectMdFiles(join(packDir, "rules"));
	const agents = collectMdFiles(join(packDir, "agents"));
	const agentsMdFile = join(packDir, "AGENTS.md");
	return { dir: packDir, ...(only ? { only } : {}), ...(disabled ? { disabled } : {}), skills, rules, agents, agentsMd: isFile(agentsMdFile) ? agentsMdFile : undefined };
}

/** Lists rich metadata for every installed pack folder under `<dataDir>/skill-packs/`. */
export function listInstalledPacks(dataDir: string): InstalledPackMeta[] {
	const packsRoot = join(dataDir, "skill-packs");
	if (!isDir(packsRoot)) return [];
	let entries: string[];
	try {
		entries = readdirSync(packsRoot).sort(byCodePoint);
	} catch {
		// unreadable skill-packs folder returns empty list
		return [];
	}
	const out: InstalledPackMeta[] = [];
	for (const name of entries) {
		if (name.startsWith(".")) continue;
		const dir = join(packsRoot, name);
		if (!isDir(dir)) continue;
		const resolved = inspectPack(dir);
		let source: Record<string, unknown> | undefined;
		const sourceFile = join(dir, "source.json");
		if (isFile(sourceFile)) {
			try {
				const parsed = JSON.parse(readFileSync(sourceFile, "utf8"));
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) source = parsed as Record<string, unknown>;
			} catch {
				// malformed source.json is omitted rather than failing pack listing
			}
		}
		const localized = source && typeof source.descriptions === "object" && source.descriptions && !Array.isArray(source.descriptions)
			? (source.descriptions as Record<string, unknown>)
			: undefined;
		const skills = resolved.skills.map(([skillName, skillDir]) => {
			const custom = typeof localized?.[skillName] === "string" ? localized[skillName].trim() : "";
			return {
				name: skillName,
				description: custom || parseSkillMeta(join(skillDir, "SKILL.md"), skillName).description,
			};
		});
		let adaptNotes: string | undefined;
		const notesFile = join(dir, "adapt-notes.md");
		if (isFile(notesFile)) {
			try {
				adaptNotes = readFileSync(notesFile, "utf8");
			} catch {
				// unreadable adapt-notes.md is omitted rather than failing pack listing
			}
		}
		out.push({
			name,
			dir,
			skills,
			rules: resolved.rules.map(([ruleName]) => ruleName),
			agents: resolved.agents.map(([agentName]) => agentName),
			...(source ? { source } : {}),
			...(adaptNotes !== undefined ? { adaptNotes } : {}),
		});
	}
	return out;
}

/** Resolves one `SkillPackSpec` into its active (filtered) skills with descriptions and file paths. */
export function activePackSkills(
	spec: SkillPackSpec,
	dataDir: string,
	home = homedir(),
): { pack: string; dir?: string; skills: Array<{ name: string; dir: string; file: string; description: string }>; totalSkills: number; missing: boolean } {
	const norm = normalizePackSpec(spec);
	const packPath = resolvePackPath(norm.pack, dataDir, home);
	if (!packPath || !isDir(packPath)) return { pack: norm.pack, skills: [], totalSkills: 0, missing: true };
	const full = inspectPack(packPath);
	const filtered = inspectPack(packPath, { only: norm.only, disabled: norm.disabled });
	return {
		pack: norm.pack,
		dir: packPath,
		totalSkills: full.skills.length,
		missing: false,
		skills: filtered.skills.map(([name, skillDir]) => {
			const file = join(skillDir, "SKILL.md");
			return { name, dir: skillDir, file, description: parseSkillMeta(file, name).description };
		}),
	};
}

/**
 * Single source of truth for a lane's effective skill packs, matching `hub/custom.ts`'s project key rule:
 * `ch:<homeChannel>` first when tied to a channel, else `dir:<norm(lane.worktree?.repo ?? lane.cwd)>`.
 * If the matched project record sets `skill_packs` (even `[]`), that override wins; otherwise `globalPacks` applies.
 */
export function resolveLaneSkillPacks(
	lane: { name: string; cwd: string; home?: string; worktree?: { repo?: string } },
	projectRecords: Record<string, { skill_packs?: SkillPackSpec[] }>,
	channels: { homes?: Record<string, string> },
	globalPacks: readonly SkillPackSpec[],
	home = homedir(),
): SkillPackSpec[] {
	const norm = (p: string): string => {
		const full = p.replace(/^~(?=\/|$)/, home).replace(/(.)\/+$/, "$1");
		return full === home ? "~" : full.startsWith(`${home}/`) ? `~${full.slice(home.length)}` : full;
	};
	const homeId = channels.homes?.[lane.name] ?? (typeof lane.home === "string" && lane.home ? lane.home.replace(/^ch:/, "") : undefined);
	const chKey = homeId ? `ch:${homeId}` : undefined;
	const baseDir = lane.worktree?.repo || lane.cwd;
	const dirKey = baseDir ? `dir:${norm(baseDir)}` : undefined;
	const record = (chKey ? projectRecords[chKey] : undefined) ?? (dirKey ? projectRecords[dirKey] : undefined);
	return record?.skill_packs !== undefined ? [...record.skill_packs] : [...globalPacks];
}

function computeFingerprint(coreDir: string, gateRules: GateRulesConfig | undefined, packs: readonly ResolvedPack[], repoSkills: readonly (readonly [string, string])[]): string {
	const coreStamp = coreStampOf(coreDir);
	const rulesStamp = `${Boolean(gateRules?.no_comments)}:${Boolean(gateRules?.strict_forms)}:${Boolean(gateRules?.mistakes)}`;
	const sigParts = [`v2\0core:${coreStamp}\0gate_rules:${rulesStamp}`];
	packs.forEach((pack, i) => {
		const activeSkills = pack.skills.map(([name]) => name).sort(byCodePoint);
		sigParts.push(`pack:${i}\0${pack.dir}\0only:${(pack.only ?? []).join(",")}\0disabled:${(pack.disabled ?? []).join(",")}\0active:${activeSkills.join(",")}`);
		statDirectoryTree(sigParts, pack.dir, `p${i}`);
	});
	repoSkills.forEach(([name, skillDir], i) => {
		sigParts.push(`repo:${i}:${name}\0${skillDir}`);
		statDirectoryTree(sigParts, skillDir, `r${i}/${name}`);
	});
	const sig = sigParts.join("\n");
	const cached = fingerprintCache.get(sig);
	if (cached) return cached;

	const h = createHash("sha256");
	h.update("v2\0");
	h.update(`core:${coreStamp}\0`);
	h.update(`gate_rules:${rulesStamp}\0`);
	packs.forEach((pack, i) => {
		const activeSkills = pack.skills.map(([name]) => name).sort(byCodePoint);
		h.update(`pack:${i}\0`);
		h.update(`only:${(pack.only ?? []).join(",")}\0`);
		h.update(`disabled:${(pack.disabled ?? []).join(",")}\0`);
		h.update(`active:${activeSkills.join(",")}\0`);
		hashDirectoryTree(h, pack.dir, `p${i}`);
	});
	repoSkills.forEach(([name, skillDir], i) => {
		h.update(`repo:${i}:${name}\0`);
		hashDirectoryTree(h, skillDir, `r${i}/${name}`);
	});
	const fp = h.digest("hex").slice(0, 16);
	if (fingerprintCache.size >= MAX_FINGERPRINT_CACHE) fingerprintCache.delete(fingerprintCache.keys().next().value!);
	fingerprintCache.set(sig, fp);
	return fp;
}

function readCoreManifestMeta(coreDir: string, fingerprint: string): { version: string; description: string } {
	const file = join(coreDir, ".claude-plugin", "plugin.json");
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; description?: unknown };
		return {
			version: typeof raw.version === "string" && raw.version ? raw.version : `0.0.0+${fingerprint.slice(0, 12)}`,
			description: typeof raw.description === "string" && raw.description ? raw.description : DEFAULT_PLUGIN_DESCRIPTION,
		};
	} catch {
		// missing or invalid core manifest falls back to defaults
		return { version: `0.0.0+${fingerprint.slice(0, 12)}`, description: DEFAULT_PLUGIN_DESCRIPTION };
	}
}

function pruneCompiledPacks(compiledRoot: string, keepName: string): void {
	let entries: string[];
	try {
		entries = readdirSync(compiledRoot);
	} catch {
		// compiledRoot does not exist or cannot be read
		return;
	}
	const others: Array<{ name: string; full: string; mtimeMs: number }> = [];
	for (const name of entries) {
		if (name === keepName || name.endsWith(".tmp")) continue;
		const full = join(compiledRoot, name);
		const st = lstatSync(full, { throwIfNoEntry: false });
		if (!st?.isDirectory()) continue;
		others.push({ name, full, mtimeMs: st.mtimeMs });
	}
	others.sort((a, b) => b.mtimeMs - a.mtimeMs || byCodePoint(a.name, b.name));
	const keepOthers = Math.max(0, MAX_COMPILED_DIRS - 1);
	for (const stale of others.slice(keepOthers)) {
		try {
			rmSync(stale.full, { recursive: true, force: true });
		} catch {
			// best-effort cleanup of stale compiled pack
		}
	}
}

function buildCompiledDir(tmpDir: string, coreDir: string, fingerprint: string, packs: readonly ResolvedPack[], repoSkills: readonly (readonly [string, string])[], warn: (msg: string) => void): void {
	mkdirSync(tmpDir, { recursive: true });
	for (const { name, type } of CORE_SYMLINKS) {
		const target = resolve(coreDir, name);
		if (existsSync(target)) symlinkSync(target, join(tmpDir, name), type);
	}

	const mergedSkills = new Map<string, string>();
	for (const [name, dir] of collectSkillEntries(join(coreDir, "skills"))) mergedSkills.set(name, dir);
	for (const pack of packs) for (const [name, dir] of pack.skills) mergedSkills.set(name, dir);
	for (const [name, dir] of repoSkills) mergedSkills.set(name, dir);
	if (mergedSkills.size > 0) {
		const skillsOut = join(tmpDir, "skills");
		mkdirSync(skillsOut, { recursive: true });
		for (const name of [...mergedSkills.keys()].sort(byCodePoint)) {
			symlinkSync(resolve(mergedSkills.get(name)!), join(skillsOut, name), "dir");
		}
	}

	const mergedRules = new Map<string, string>();
	for (const [name, file] of collectMdFiles(join(coreDir, "rules"))) mergedRules.set(name, file);
	for (const pack of packs) for (const [name, file] of pack.rules) mergedRules.set(name, file);
	if (mergedRules.size > 0) {
		const rulesOut = join(tmpDir, "rules");
		mkdirSync(rulesOut, { recursive: true });
		for (const name of [...mergedRules.keys()].sort(byCodePoint)) {
			cpSync(mergedRules.get(name)!, join(rulesOut, name));
		}
	}

	const mergedAgents = new Map<string, string>();
	for (const [name, file] of collectMdFiles(join(coreDir, "agents"))) mergedAgents.set(name, file);
	for (const pack of packs) for (const [name, file] of pack.agents) mergedAgents.set(name, file);
	const claudeAgentNames: string[] = [];
	if (mergedAgents.size > 0) {
		mkdirSync(join(tmpDir, "agents"), { recursive: true });
		for (const name of [...mergedAgents.keys()].sort(byCodePoint)) {
			const src = mergedAgents.get(name)!;
			const raw = readFileSync(src, "utf8");
			writeFileSync(join(tmpDir, "agents", name), raw);
			try {
				const converted = claudeAgent(raw, name);
				mkdirSync(join(tmpDir, "claude-agents"), { recursive: true });
				writeFileSync(join(tmpDir, "claude-agents", name), converted);
				claudeAgentNames.push(name);
			} catch (e) {
				warn(`skill-packs: skipping Claude Code agent ${name}: ${(e as Error).message}`);
			}
		}
	}

	const agentsMdParts: string[] = [];
	const coreAgentsMd = join(coreDir, "AGENTS.md");
	if (isFile(coreAgentsMd)) {
		const body = readFileSync(coreAgentsMd, "utf8").trim();
		if (body) agentsMdParts.push(body);
	}
	for (const pack of packs) {
		if (!pack.agentsMd) continue;
		const body = readFileSync(pack.agentsMd, "utf8").trim();
		if (body) agentsMdParts.push(body);
	}
	if (agentsMdParts.length > 0) writeFileSync(join(tmpDir, "AGENTS.md"), `${agentsMdParts.join("\n\n")}\n`);

	const meta = readCoreManifestMeta(coreDir, fingerprint);
	const manifest = {
		name: "dotz-core",
		version: meta.version,
		description: meta.description,
		hooks: "./adapters/claude/hooks.json",
		...(claudeAgentNames.length ? { agents: claudeAgentNames.map(f => `./claude-agents/${f}`) } : {}),
	};
	mkdirSync(join(tmpDir, ".claude-plugin"), { recursive: true });
	writeFileSync(join(tmpDir, ".claude-plugin", "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	writeFileSync(join(tmpDir, READY_MARKER), `${fingerprint}\n`);
}

/**
 * Materializes `skillPacks` and optional repo-local skill overlays on top of `coreDir` into `<dataDir>/compiled-packs/<fingerprint>/`.
 * Fast path: when no pack resolves and no repo-local skill is present, returns `{ dir: coreDir, coreDir, fingerprint }` without creating a compiled dir.
 */
export function materializeSkillPacks(opts: MaterializeOpts): MaterializedPacks {
	const warn = opts.warn ?? (() => {});
	const home = opts.home ?? homedir();
	const resolvedPacks: ResolvedPack[] = [];
	for (const spec of opts.skillPacks) {
		const norm = normalizePackSpec(spec);
		const packPath = resolvePackPath(norm.pack, opts.dataDir, home);
		if (!packPath || !isDir(packPath)) {
			const key = `${norm.pack}\0${packPath ?? ""}`;
			if (!warnedMissing.has(key)) {
				warnedMissing.add(key);
				warn(`skill-packs: pack "${norm.pack}" not found at ${packPath ?? norm.pack}; skipping`);
			}
			continue;
		}
		resolvedPacks.push(inspectPack(packPath, { only: norm.only, disabled: norm.disabled }));
	}

	const repoSkills: Array<[name: string, dir: string]> = [];
	if (opts.worktree && isDir(opts.worktree)) {
		for (const rel of REPO_SKILL_OVERLAYS) {
			const overlayDir = join(opts.worktree, rel);
			for (const pair of collectSkillEntries(overlayDir)) repoSkills.push(pair);
		}
	}

	const fingerprint = computeFingerprint(opts.coreDir, opts.gateRules, resolvedPacks, repoSkills);
	if (resolvedPacks.length === 0 && repoSkills.length === 0) {
		return { dir: opts.coreDir, coreDir: opts.coreDir, fingerprint };
	}

	const compiledRoot = join(opts.dataDir, COMPILED_DIR);
	const destDir = join(compiledRoot, fingerprint);
	const ready = join(destDir, READY_MARKER);
	if (isFile(ready)) {
		try {
			const now = new Date();
			utimesSync(destDir, now, now);
		} catch {
			// best-effort mtime bump for LRU retention
		}
		return { dir: destDir, coreDir: opts.coreDir, fingerprint };
	}

	mkdirSync(compiledRoot, { recursive: true });
	const tmpDir = join(compiledRoot, `${fingerprint}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
	try {
		buildCompiledDir(tmpDir, opts.coreDir, fingerprint, resolvedPacks, repoSkills, warn);
		try {
			renameSync(tmpDir, destDir);
		} catch {
			if (isFile(ready)) {
				// another process materialized the same fingerprint concurrently
			} else {
				rmSync(destDir, { recursive: true, force: true });
				renameSync(tmpDir, destDir);
			}
		}
		pruneCompiledPacks(compiledRoot, fingerprint);
	} finally {
		if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
	}
	return { dir: destDir, coreDir: opts.coreDir, fingerprint };
}
