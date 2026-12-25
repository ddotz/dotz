// Per-project write guard (`forbid_write` / `allow_write`): blocks shell, eval, and file-edit write attempts targeting
// protected URLs, spreadsheet IDs, or path patterns for the active project, across all runtimes (omo, omp, agy, Claude Code).
// Pure fs + path + codeguard helpers (no hub/config.ts import) so PreToolUse hooks stay fast and lightweight.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type ProjectWriteRules = {
	forbid_write: string[];
	allow_write: string[];
};

type CheckOpts = {
	tool: string;
	input: unknown;
	cwd?: string;
	dataDir: string;
	conv?: string;
	lane?: string;
	project?: string;
};

const EDIT_TOOL_NAMES = new Set([
	"write",
	"edit",
	"multiedit",
	"notebookedit",
	"notebook_edit",
	"apply_patch",
	"ast_edit",
	"write_file",
	"edit_file",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
]);
const SHELL_TOOL_NAMES = new Set(["bash", "eval", "run_command"]);
const AGY_PATH_KEYS = ["TargetFile", "AbsolutePath", "FilePath", "Path", "path", "file_path"];

const SHELL_WRITE_INTENT =
	/(?:^|[^=<>&\d-])\d?>>?\|?\s*\S|(?:^|[\s;&|(`"'])(?:tee|cp|mv|rm|truncate|mkdir|touch|chmod|chown|install)\b|(?:^|[\s;&|(`"'])sed\s+[^\n;&|]*-[a-zA-Z]*i|\b(?:Bun\.write|(?:writeFile|appendFile)(?:Sync)?|writeAtomic|renameSync|unlinkSync|rmSync|write_text|write_bytes)\s*\(|\bopen\s*\([^)\n]*,\s*["'][rbt]*[wax+]|\bcurl\b[^|;&\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)\b|--request\s+(?:POST|PUT|PATCH|DELETE)\b|--data(?:-\w+)?\b|\s-d\s|--json\b|--form\b|-F\s)|\b(?:fetch|axios)\s*\([^)\n]*(?:POST|PUT|PATCH|DELETE)\b|\b(?:update|append|write|set|put|post|delete|clear|batchUpdate|batch-update|upload|publish|push|insert|create|modify|replace|sync|overwrite|remove|drop|patch)\b/i;

const jsonFileCache = new Map<string, { stamp: string; value: Record<string, unknown> | undefined }>();

function readJsonSafe(file: string): Record<string, unknown> | undefined {
	let stamp: string;
	try {
		const st = statSync(file, { bigint: true });
		stamp = `${st.mtimeNs}:${st.size}`;
	} catch {
		jsonFileCache.delete(file);
		return undefined;
	}
	const hit = jsonFileCache.get(file);
	if (hit && hit.stamp === stamp) return hit.value;
	let value: Record<string, unknown> | undefined;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		value = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
	} catch {
		value = undefined;
	}
	if (jsonFileCache.size >= 128) jsonFileCache.clear();
	jsonFileCache.set(file, { stamp, value });
	return value;
}

function stringList(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map(x => x.trim());
}

function normalizeProjectKey(raw: string | undefined): string | undefined {
	const t = raw?.trim();
	if (!t) return undefined;
	if (/^(?:ch:|dir:)/.test(t)) return t;
	if (/^\d+$/.test(t)) return `ch:${t}`;
	return t;
}

/** Resolves candidate project keys (`ch:<id>`, `dir:<path>`) for the active session/lane/cwd. */
export function resolveProjectKeys(opts: { dataDir: string; cwd?: string; conv?: string; lane?: string; project?: string }): string[] {
	const keys = new Set<string>();
	const explicit = normalizeProjectKey(opts.project ?? opts.conv);
	if (explicit) keys.add(explicit);
	if (opts.lane) {
		const laneFile = join(opts.dataDir, "lanes", opts.lane, "lane.json");
		const lane = readJsonSafe(laneFile);
		const home = typeof lane?.home === "string" ? normalizeProjectKey(lane.home) : undefined;
		if (home) keys.add(home);
		if (typeof lane?.cwd === "string" && lane.cwd.trim()) keys.add(`dir:${resolve(lane.cwd.trim())}`);
	}
	if (opts.cwd) keys.add(`dir:${resolve(opts.cwd)}`);
	return [...keys];
}

function collectFromEntry(entry: unknown, forbid: Set<string>, allow: Set<string>): void {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
	const obj = entry as Record<string, unknown>;
	for (const p of stringList(obj.forbid_write)) forbid.add(p);
	for (const p of stringList(obj.allow_write)) allow.add(p);
}

/** Loads merged `forbid_write` and `allow_write` patterns for the active project from project-info.json, projects.json, and channels.json. */
export function loadProjectWriteRules(opts: { dataDir: string; cwd?: string; conv?: string; lane?: string; project?: string }): { key?: string; rules: ProjectWriteRules } {
	const keys = resolveProjectKeys(opts);
	if (!keys.length) return { rules: { forbid_write: [], allow_write: [] } };
	const forbid = new Set<string>();
	const allow = new Set<string>();
	let matchedKey: string | undefined;

	const mark = (k: string, before: number) => {
		if (!matchedKey && (forbid.size > before || allow.size > 0)) matchedKey = k;
	};

	const infoAll = readJsonSafe(join(opts.dataDir, "project-info.json"));
	if (infoAll) {
		for (const k of keys) {
			const before = forbid.size;
			collectFromEntry(infoAll[k], forbid, allow);
			mark(k, before);
		}
	}

	const projectsAll = readJsonSafe(join(opts.dataDir, "projects.json"));
	const projects = projectsAll?.projects && typeof projectsAll.projects === "object" && !Array.isArray(projectsAll.projects) ? (projectsAll.projects as Record<string, unknown>) : undefined;
	if (projects) {
		for (const k of keys) {
			const before = forbid.size;
			collectFromEntry(projects[k], forbid, allow);
			mark(k, before);
		}
	}

	const channelsAll = readJsonSafe(join(opts.dataDir, "channels.json"));
	if (channelsAll) {
		const guards = channelsAll.guards && typeof channelsAll.guards === "object" && !Array.isArray(channelsAll.guards) ? (channelsAll.guards as Record<string, unknown>) : undefined;
		for (const k of keys) {
			const bare = k.startsWith("ch:") ? k.slice(3) : k;
			const before = forbid.size;
			if (guards) {
				collectFromEntry(guards[k], forbid, allow);
				if (bare !== k) collectFromEntry(guards[bare], forbid, allow);
			}
			collectFromEntry(channelsAll[k], forbid, allow);
			mark(k, before);
		}
	}

	return { key: matchedKey ?? keys[0], rules: { forbid_write: [...forbid], allow_write: [...allow] } };
}

const expandTilde = (p: string): string => (p.startsWith("~/") || p === "~" ? join(homedir(), p.slice(2)) : p);

function isPathPattern(pattern: string): boolean {
	return /^(?:~\/|\/|\.{1,2}\/)/.test(pattern) || (/[/*?]/.test(pattern) && !/^https?:\/\//i.test(pattern));
}

const globReCache = new Map<string, RegExp>();

function globToRegExp(glob: string): RegExp {
	let re = globReCache.get(glob);
	if (!re) {
		const escaped = glob
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "\0GLOBSTAR\0")
			.replace(/\*/g, "[^/]*")
			.replace(/\?/g, "[^/]")
			.replace(/\0GLOBSTAR\0/g, ".*");
		re = new RegExp(`^${escaped}$`);
		if (globReCache.size >= 256) globReCache.clear();
		globReCache.set(glob, re);
	}
	return re;
}

function matchPathPattern(targetPath: string, pattern: string, cwd: string): boolean {
	if (!isPathPattern(pattern)) return targetPath.includes(pattern);
	const normTarget = resolve(cwd, expandTilde(targetPath));
	const expandedPattern = expandTilde(pattern);
	const normPattern = isAbsolute(expandedPattern) ? expandedPattern : resolve(cwd, expandedPattern);
	if (/[*?]/.test(normPattern)) return globToRegExp(normPattern).test(normTarget);
	const cleanPat = normPattern.replace(/\/+$/, "");
	return normTarget === cleanPat || normTarget.startsWith(`${cleanPat}/`);
}

function matchCommandPattern(command: string, pattern: string, cwd: string): boolean {
	const trimmed = pattern.trim();
	if (!trimmed) return false;
	if (!isPathPattern(trimmed)) return command.includes(trimmed);
	const expanded = expandTilde(trimmed);
	const absPattern = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
	const home = homedir();
	const variants = new Set<string>([trimmed, expanded, absPattern]);
	if (home && home !== "/" && absPattern.startsWith(`${home}/`)) variants.add(`~${absPattern.slice(home.length)}`);
	for (const v of variants) {
		const prefix = v.replace(/\/?\*\*.*$/, "").replace(/[*?].*$/, "").replace(/\/+$/, "");
		if (prefix && command.includes(prefix)) {
			if (!/[*?]/.test(v)) return true;
			const tokens = command.match(/(?:~\/|\/|\.{1,2}\/)[^\s"'`;|&<>()]+/g) ?? [];
			if (tokens.some(tok => matchPathPattern(tok, trimmed, cwd))) return true;
		}
	}
	return false;
}

const PATCH_FILE_LINE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to|Edit File):[ \t]*(.+?)(?: all)?[ \t]*$/;
const HASHLINE_SECTION = /^\[([^\]\n]+?)(?:#[^\]\n]*)?\][ \t]*$/;
const HASHLINE_MV = /^MV[ \t]+(\S.*?)[ \t]*$/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function extractEditTargets(_tool: string, input: unknown, cwd: string): string[] {
	const targets = new Set<string>();
	const addPath = (raw: unknown) => {
		if (typeof raw !== "string") return;
		const trimmed = raw.trim().replace(/^(["'])(.*)\1$/, "$2");
		if (!trimmed || URL_SCHEME_RE.test(trimmed)) return;
		targets.add(resolve(cwd, expandTilde(trimmed)));
	};
	if (input && typeof input === "object" && !Array.isArray(input)) {
		const rec = input as Record<string, unknown>;
		for (const key of [...AGY_PATH_KEYS, "notebook_path"]) addPath(rec[key]);
		if (Array.isArray(rec.paths)) for (const p of rec.paths) addPath(p);
		if (Array.isArray(rec.edits)) {
			for (const edit of rec.edits) addPath((edit as { rename?: unknown } | null)?.rename);
		}
		if (typeof rec.input === "string") {
			for (const line of rec.input.split("\n")) {
				const clean = line.replace(/\r$/, "");
				const named = HASHLINE_SECTION.exec(clean)?.[1] ?? PATCH_FILE_LINE.exec(clean)?.[1] ?? HASHLINE_MV.exec(clean)?.[1];
				if (named) addPath(named);
			}
		}
	}
	return [...targets];
}

function extractShellCommand(input: unknown): string {
	if (!input || typeof input !== "object" || Array.isArray(input)) return "";
	const rec = input as Record<string, unknown>;
	return String(rec.command ?? rec.CommandLine ?? rec.code ?? "");
}

function formatDenyReason(projectKey: string | undefined, pattern: string, allowList: string[]): string {
	const scope = projectKey ? `(${projectKey})` : "";
	const allowHint = allowList.length ? ` 허용된 쓰기 대상: ${allowList.slice(0, 3).join(", ")}${allowList.length > 3 ? " …" : ""}.` : "";
	return `Blocked by dotz (project forbid_write): 현재 프로젝트${scope}에서 쓰기가 금지된 대상("${pattern}")에 대한 쓰기 시도가 차단되었어요.${allowHint} 우회하지 말고 오너에게 확인하거나 허용된 대상을 사용하세요.`;
}

/**
 * Checks whether a tool call violates the active project's `forbid_write` / `allow_write` guard.
 * Returns a clear refusal reason when blocked, or undefined when allowed (or when no guard is configured).
 */
export function projectWriteBlock(opts: CheckOpts): string | undefined {
	const name = opts.tool.toLowerCase();
	const isEdit = EDIT_TOOL_NAMES.has(name);
	const isShell = SHELL_TOOL_NAMES.has(name);
	if (!isEdit && !isShell) return undefined;

	const cwd = opts.cwd ?? process.cwd();
	const { key, rules } = loadProjectWriteRules({
		dataDir: opts.dataDir,
		cwd,
		conv: opts.conv ?? process.env.DOTZ_CONV,
		lane: opts.lane ?? process.env.DOTZ_LANE,
		project: opts.project ?? process.env.DOTZ_PROJECT,
	});
	if (!rules.forbid_write.length) return undefined;

	if (isEdit) {
		const targets = extractEditTargets(opts.tool, opts.input, cwd);
		for (const target of targets) {
			const forbidden = rules.forbid_write.find(p => matchPathPattern(target, p, cwd));
			if (!forbidden) continue;
			const allowed = rules.allow_write.some(p => matchPathPattern(target, p, cwd));
			if (!allowed) return formatDenyReason(key, forbidden, rules.allow_write);
		}
		return undefined;
	}

	const command = extractShellCommand(opts.input);
	if (!command || !SHELL_WRITE_INTENT.test(command)) return undefined;
	const forbidden = rules.forbid_write.find(p => matchCommandPattern(command, p, cwd));
	if (!forbidden) return undefined;
	const allowed = rules.allow_write.some(p => matchCommandPattern(command, p, cwd));
	if (allowed) return undefined;
	return formatDenyReason(key, forbidden, rules.allow_write);
}
