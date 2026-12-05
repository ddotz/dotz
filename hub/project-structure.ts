// Per-project structure and safe instruction preview API (/api/project-structure and /api/project-structure/file).
// Never returns raw file content in /api/project-structure; previews are served only through the allowlisted, symlink-safe /file endpoint.
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { cfg, DATA_DIR, HOME, lanesModel, lanesSkillPacks, type SkillPackSpec, splitThinking } from "./config.ts";
import { projectsView, readPins } from "./custom.ts";
import * as discord from "./discord.ts";
import { denyLines } from "./harnessprojects.ts";
import { type Lane, laneRunning, lanes, laneSummary } from "./lanes.ts";
import { laneMode } from "./lanestate.ts";
import { withHomes } from "./laneviews.ts";
import { loadProjects } from "./projects.ts";
import { json } from "./routes-util.ts";
import { listSchedules } from "./schedule.ts";
import { activePackSkills, dotzCoreStatus, normalizePackSpec, parseSkillMeta } from "./skill-packs.ts";
import { allWatches } from "./watch.ts";
import { getSetup } from "./workchannels.ts";

const INSTRUCTIONS = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".cursorrules", "CONVENTIONS.md", ".github/copilot-instructions.md"] as const;
const OMP_ALLOWED_FILE = /^\.omp\/(?!\.)[^/\\\0]+\.(?:md|mdc|txt)$/i;
const REPO_SKILL_DIRS = [".dotz/skills", ".agents/skills", ".omp/skills", ".claude/skills"] as const;
const MAX_PREVIEW_BYTES = 200 * 1024;
const HEADING_READ_BYTES = 4096;

const isDir = (p: string): boolean => Boolean(statSync(p, { throwIfNoEntry: false })?.isDirectory());
const expandHome = (p: string, home: string): string => p.replace(/^~(?=\/|$)/, home);
const withinDir = (candidate: string, root: string): boolean => candidate === root || candidate.startsWith(`${root}/`);

export type ProjectStructureDeps = {
	dataDir?: string;
	home?: string;
	tmpDirs?: string[];
};

function isAllowedInstructionFile(rel: string): boolean {
	if (!rel || rel.includes("\0") || rel.includes("\\") || rel.startsWith("/") || rel.split("/").includes("..")) return false;
	return (INSTRUCTIONS as readonly string[]).includes(rel) || OMP_ALLOWED_FILE.test(rel);
}

function safeFileInRoot(root: string, rel: string): { ok: true; full: string; size: number; mtimeIso: string } | { ok: false; status: number; error: string } {
	if (!isAllowedInstructionFile(rel)) return { ok: false, status: 403, error: "file not allowed" };
	let realRoot: string;
	try {
		realRoot = realpathSync(root);
	} catch {
		// unreadable or missing project root cannot serve files
		return { ok: false, status: 404, error: "project root not found" };
	}
	const segments = rel.split("/");
	let cur = root;
	for (let i = 0; i < segments.length; i++) {
		cur = join(cur, segments[i]!);
		const st = lstatSync(cur, { throwIfNoEntry: false });
		if (!st) return { ok: false, status: 404, error: "file not found" };
		if (st.isSymbolicLink()) return { ok: false, status: 403, error: "symlinks are not allowed" };
		if (i < segments.length - 1 && !st.isDirectory()) return { ok: false, status: 403, error: "not a directory" };
		if (i === segments.length - 1 && !st.isFile()) return { ok: false, status: 403, error: "not a regular file" };
	}
	let realFile: string;
	try {
		realFile = realpathSync(cur);
	} catch {
		// unreadable target path is refused
		return { ok: false, status: 403, error: "file cannot be resolved" };
	}
	if (!realFile.startsWith(`${realRoot}${sep}`)) return { ok: false, status: 403, error: "path escapes project root" };
	const st = statSync(cur);
	return { ok: true, full: cur, size: st.size, mtimeIso: st.mtime.toISOString() };
}

function readBoundedUtf8(file: string, maxBytes: number): { content: string; truncated: boolean } {
	const st = statSync(file);
	const toRead = Math.min(st.size, maxBytes);
	const buf = Buffer.alloc(toRead);
	const fd = openSync(file, "r");
	try {
		let offset = 0;
		while (offset < toRead) {
			const n = readSync(fd, buf, offset, toRead - offset, offset);
			if (n <= 0) break;
			offset += n;
		}
		return { content: buf.subarray(0, offset).toString("utf8"), truncated: st.size > maxBytes };
	} finally {
		closeSync(fd);
	}
}

function firstHeadingOf(file: string): string | undefined {
	try {
		const { content } = readBoundedUtf8(file, HEADING_READ_BYTES);
		return /^#{1,3}\s+(.+?)\s*#*\s*$/m.exec(content)?.[1]?.slice(0, 80);
	} catch {
		// heading extraction is best-effort metadata only
		return undefined;
	}
}

function resolveProject(key: string, deps: ProjectStructureDeps = {}) {
	const home = deps.home ?? HOME;
	const { pins } = readPins({ sync: false });
	const records = loadProjects();
	const laneRows = withHomes(laneSummary(), discord.channels);
	const all = projectsView({
		lanes: laneRows,
		channels: discord.channels,
		pins,
		records,
		home,
		...(deps.tmpDirs !== undefined ? { tmpDirs: deps.tmpDirs } : {}),
	});
	const project = all.find(p => p.key === key) ?? all.find(p => p.recordKey === key);
	if (!project) return undefined;
	const projLanes = project.lanes.map(pl => lanes.get(pl.name)).filter((l): l is Lane => Boolean(l));
	const primaryLane = projLanes.find(l => laneRunning(l)) ?? projLanes[0];
	const rawCwd = project.path ? expandHome(project.path, home) : primaryLane ? (primaryLane.worktree?.repo ?? primaryLane.cwd) : undefined;
	return { project, projLanes, primaryLane, cwd: rawCwd ?? null, home };
}

function scanRepoSkills(root: string): Array<{ name: string; description: string; source: string }> {
	const out: Array<{ name: string; description: string; source: string }> = [];
	const seen = new Set<string>();
	for (const rel of REPO_SKILL_DIRS) {
		const dir = join(root, rel);
		if (!isDir(dir)) continue;
		let entries: string[];
		try {
			entries = readdirSync(dir).filter(n => !n.startsWith(".")).sort();
		} catch {
			// unreadable repo skills folder is skipped
			continue;
		}
		for (const entry of entries) {
			const skillMd = join(dir, entry, "SKILL.md");
			if (!statSync(skillMd, { throwIfNoEntry: false })?.isFile()) continue;
			const meta = parseSkillMeta(skillMd, entry);
			if (seen.has(meta.name)) continue;
			seen.add(meta.name);
			out.push({ name: meta.name, description: meta.description, source: rel });
		}
	}
	return out;
}

function scanInstructionsAndDeny(root: string): {
	instructions: Array<{ file: string; label: string; bytes: number; modified: string; heading?: string }>;
	denyRules: Array<{ pattern: string; reason: string; file: string }>;
} {
	const candidates: string[] = [...INSTRUCTIONS];
	const ompDir = join(root, ".omp");
	if (isDir(ompDir) && !lstatSync(ompDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
		try {
			for (const entry of readdirSync(ompDir).filter(n => !n.startsWith(".")).sort()) {
				const rel = `.omp/${entry}`;
				if (OMP_ALLOWED_FILE.test(rel)) candidates.push(rel);
			}
		} catch {
			// unreadable .omp directory is skipped
		}
	}
	const instructions: Array<{ file: string; label: string; bytes: number; modified: string; heading?: string }> = [];
	const denyRules: Array<{ pattern: string; reason: string; file: string }> = [];
	for (const rel of candidates) {
		const checked = safeFileInRoot(root, rel);
		if (!checked.ok) continue;
		const heading = firstHeadingOf(checked.full);
		instructions.push({
			file: rel,
			label: rel.startsWith(".omp/") ? basename(rel) : rel,
			bytes: checked.size,
			modified: checked.mtimeIso,
			...(heading ? { heading } : {}),
		});
		if ((INSTRUCTIONS as readonly string[]).includes(rel) && checked.size <= MAX_PREVIEW_BYTES && denyRules.length < 20) {
			try {
				const text = readFileSync(checked.full, "utf8");
				for (const m of denyLines(text).slice(0, 10)) {
					if (denyRules.length >= 20) break;
					denyRules.push({ pattern: m[1]!, reason: m[2]!, file: rel });
				}
			} catch {
				// unreadable instruction file skips deny-line extraction
			}
		}
	}
	return { instructions, denyRules };
}

/** Builds the structured metadata view for `GET /api/project-structure?key=<projectKey>`. */
export function buildProjectStructure(key: string, deps: ProjectStructureDeps = {}) {
	const resolved = resolveProject(key, deps);
	if (!resolved) return undefined;
	const { project, projLanes, primaryLane, cwd, home } = resolved;
	const dataDir = deps.dataDir ?? DATA_DIR;

	const isCoding = projLanes.length > 0 ? projLanes.some(l => laneMode(l) === "coding") : Boolean(cwd && existsSync(join(cwd, ".git")));
	const runtimeGlobal = String(cfg.lanes?.runtime ?? cfg.runtime ?? "omo");
	const ownRuntime = primaryLane?.runtime && typeof primaryLane.runtime === "string" ? primaryLane.runtime : undefined;
	const lm = lanesModel();
	const ownSel = primaryLane ? splitThinking(primaryLane.model) : undefined;

	const globalPacks = lanesSkillPacks();
	const override = project.record?.skill_packs !== undefined ? project.record.skill_packs : null;
	const effectiveSpecs: SkillPackSpec[] = override !== null ? override : globalPacks;
	const effectivePacks = effectiveSpecs.map(spec => {
		const norm = normalizePackSpec(spec);
		const active = activePackSkills(spec, dataDir, home);
		return {
			name: norm.pack,
			activeSkills: active.skills.map(s => s.name),
			totalSkills: active.totalSkills,
			...(active.missing ? { missing: true } : {}),
			...(norm.only ? { only: norm.only } : {}),
			...(norm.disabled ? { disabled: norm.disabled } : {}),
		};
	});

	const hasRoot = Boolean(cwd && isDir(cwd));
	const repoSkills = hasRoot ? scanRepoSkills(cwd!) : [];
	const { instructions, denyRules } = hasRoot ? scanInstructionsAndDeny(cwd!) : { instructions: [], denyRules: [] };

	const purpose = project.record?.purpose || (project.channel ? getSetup(project.channel.id)?.purpose : undefined);
	const channelId = project.channel?.id;
	const watches = allWatches()
		.filter(w => (channelId && w.channels?.includes(channelId)) || (cwd && w.cwd && withinDir(expandHome(w.cwd, home), cwd)))
		.map(w => ({ id: w.id, name: w.name, every_minutes: w.every_minutes, on: w.on, paused: Boolean(w.paused) }));
	const laneNames = new Set(project.lanes.map(l => l.name));
	const chTarget = channelId ? `ch:${channelId}` : undefined;
	const schedules = listSchedules()
		.filter(s => (chTarget && s.text.includes(chTarget)) || [...laneNames].some(n => s.text.includes(`lane:${n}`)))
		.map(s => ({
			id: s.id,
			...(s.name ? { name: s.name } : {}),
			text: s.text.split("\n")[0]!.slice(0, 120),
			at: s.at,
			...(s.every_minutes ? { every_minutes: s.every_minutes } : {}),
			...(s.paused ? { paused: true } : {}),
		}));

	return {
		key: project.key,
		recordKey: project.recordKey ?? project.key,
		title: project.name,
		cwd,
		isCoding,
		dotzCore: dotzCoreStatus(dataDir),
		runtime: { effective: ownRuntime ?? runtimeGlobal, global: runtimeGlobal, overridden: Boolean(ownRuntime && ownRuntime !== runtimeGlobal) },
		model: { effective: ownSel?.model ?? lm.model, global: lm.model, overridden: Boolean(ownSel?.model && ownSel.model !== lm.model) },
		effort: { effective: ownSel?.thinking ?? lm.thinking, global: lm.thinking, overridden: Boolean(ownSel?.thinking && ownSel.thinking !== lm.thinking) },
		skills: {
			inherited: override === null,
			override,
			effectivePacks,
			repoSkills,
		},
		instructions,
		denyRules,
		automation: {
			...(purpose ? { purpose } : {}),
			watches,
			schedules,
		},
		chatTarget: channelId ? `ch:${channelId}` : "main",
	};
}

/** Handles `GET /api/project-structure` and `GET /api/project-structure/file`. */
export function routeProjectStructure(req: Request, url: URL, deps: ProjectStructureDeps = {}): Response | undefined {
	if (url.pathname === "/api/project-structure") {
		if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
		const key = url.searchParams.get("key")?.trim() ?? "";
		if (!key) return json({ error: "key required" }, 400);
		const view = buildProjectStructure(key, deps);
		return view ? json(view) : json({ error: "project not found" }, 404);
	}
	if (url.pathname === "/api/project-structure/file") {
		if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
		const key = url.searchParams.get("key")?.trim() ?? "";
		const file = url.searchParams.get("file")?.trim() ?? "";
		if (!key || !file) return json({ error: "key and file required" }, 400);
		const resolved = resolveProject(key, deps);
		if (!resolved || !resolved.cwd || !isDir(resolved.cwd)) return json({ error: "project not found" }, 404);
		const checked = safeFileInRoot(resolved.cwd, file);
		if (!checked.ok) return json({ error: checked.error }, checked.status);
		const { content, truncated } = readBoundedUtf8(checked.full, MAX_PREVIEW_BYTES);
		return json({ file, content, truncated });
	}
	return undefined;
}
