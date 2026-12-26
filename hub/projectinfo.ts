// What a project stands at (docs/layers.md §4): summary, decisions, next steps, blockers, results, key files and the owner's preferences in that
// project, keyed by `ch:<id>`, kept current by the project's own turns. A turn ends its answer with a <project-info> block (MODE.md); the gateway
// takes the block out of the answer (hub/tone.ts) and merges it here, so no extra model call and no tool round trip, on every runtime.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DATA_DIR, log, now, writeAtomic } from "./config.ts";
import { maskSecrets } from "./public-scrub.ts";
import { PROJECT_INFO_BLOCK } from "./tone.ts";

type Item = { text: string; at: string };
export type ProjectInfo = {
	summary?: string;
	decided: Item[];
	next: string[];
	blocked: string[];
	results: Item[];
	files: { label: string; path: string; at: string }[];
	prefs: Item[];
	forbid_write?: string[];
	allow_write?: string[];
	verify?: string;
	updated: string;
};

export const MAX = { line: 200, summary: 240, decided: 30, next: 8, blocked: 8, results: 20, files: 12, prefs: 12, forbid_write: 20, allow_write: 20 };
// What a turn hands the next one, in characters: this goes into every message of the project.
const CONTEXT_MAX = { state: 600, prefs: 800, guards: 400 };
const TECH = /https?:\/\/|(?:^|[\s("'])~?\/[\w.-]+\/|\b[\w-]+\/[\w.-]+\.\w{1,5}\b|\b[\w-]+\.(?:md|ts|js|json|toml|ya?ml|sh|py|html|css)\b|`/i;
const HOME_PATH = /(?<=^|[\s("'])(?:~|\/(?:Users|home)\/[^/\s"'`]+)\/[^\s"'`)]*/g;
const EXTRA_TOKEN = /\b(?:Bearer\s+[A-Za-z0-9._-]{12,}|(?:token|secret|apikey|api_key|password)\s*[:=]\s*[^\s,;]+)/gi;

function scrubDecisionLine(value: string): string {
	const home = homedir();
	let s = home && home !== "/" ? value.split(home).join("~") : value;
	s = s.replace(HOME_PATH, "<path>");
	s = s.replace(EXTRA_TOKEN, "[REDACTED]");
	s = maskSecrets(s).text;
	return s.replace(/\s+/g, " ").trim();
}

// Preserves URLs, sheet IDs, and path/glob patterns for structured write guards while still redacting secrets/tokens.
function sanitizeGuardPattern(value: string): string {
	let s = value.replace(EXTRA_TOKEN, "[REDACTED]");
	s = maskSecrets(s).text;
	return s.replace(/\s+/g, " ").trim().slice(0, MAX.line);
}
const file = () => join(DATA_DIR, "project-info.json");

let projectInfoCache: { path: string; stamp: string; data: Record<string, ProjectInfo> } | undefined;

function readProjectInfoCached(): Record<string, ProjectInfo> {
	const p = file();
	let stamp: string;
	try {
		const st = statSync(p, { bigint: true });
		stamp = `${st.mtimeNs}:${st.size}`;
	} catch {
		projectInfoCache = undefined;
		return {};
	}
	if (projectInfoCache && projectInfoCache.path === p && projectInfoCache.stamp === stamp) {
		return projectInfoCache.data;
	}
	try {
		const j = JSON.parse(readFileSync(p, "utf8"));
		const data = j && typeof j === "object" ? (j as Record<string, ProjectInfo>) : {};
		projectInfoCache = { path: p, stamp, data };
		return data;
	} catch (e) {
		log(`project-info.json unreadable: ${(e as Error).message}`);
		projectInfoCache = undefined;
		return {};
	}
}

export function loadProjectInfo(): Record<string, ProjectInfo> {
	return structuredClone(readProjectInfoCached());
}
const save = (all: Record<string, ProjectInfo>) => {
	projectInfoCache = undefined;
	writeAtomic(file(), `${JSON.stringify(all, null, 2)}\n`);
};

const DAY = 24 * 3600_000;
export type Stalled = { key: string; line: string; days: number };
export function stalledBlocked(at: number, all = loadProjectInfo()): Stalled[] {
	return Object.entries(all).flatMap(([key, info]) => {
		const days = Math.floor((at - Date.parse(info.updated)) / DAY);
		return days === 3 || (days >= 7 && days % 7 === 0) ? info.blocked.map(line => ({ key, line, days })) : [];
	});
}

const EMPTY: Omit<ProjectInfo, "updated"> = { decided: [], next: [], blocked: [], results: [], files: [], prefs: [] };
const added = (list: Item[], text: string, at: string, max: number): Item[] => (list.some(x => x.text === text) ? list : [...list, { text, at }].slice(-max));

// One block merged into a project's info. summary replaces; decided, result, file and pref add; the block's next (or blocked) lines replace that
// list, and a bare `next:` empties it; drop takes back a decision or preference that no longer holds.
export function mergeProjectInfo(cur: ProjectInfo | undefined, body: string, at: string): ProjectInfo {
	const info: ProjectInfo = { ...EMPTY, ...cur, updated: cur?.updated ?? at };
	const replaced = new Set<"next" | "blocked">();
	for (const raw of body.split("\n")) {
		const m = /^\s*(?:[-*]\s+)?(summary|decided|next|blocked|result|file|pref|forbid_write|allow_write|verify|drop)\s*:\s*(.*)$/i.exec(raw);
		if (!m) continue;
		const field = m[1]!.toLowerCase(), value = m[2]!.trim();
		if (field === "file") {
			const [label, path] = value.includes("|") ? value.split("|").map(s => s.trim()) : [value.split("/").pop(), value];
			if (!label || !path || TECH.test(label) || !/^[~/]/.test(path)) { log(`project info: file line skipped: ${value.slice(0, 80)}`); continue; }
			const full = path.replace(/^~(?=\/)/, homedir());
			info.files = [...info.files.filter(f => f.path !== full), { label: label.slice(0, MAX.line), path: full, at }].slice(-MAX.files);
			continue;
		}
		if (field === "forbid_write" || field === "allow_write") {
			const pattern = sanitizeGuardPattern(value);
			if (!pattern) continue;
			const curList = info[field] ?? [];
			if (!curList.includes(pattern)) info[field] = [...curList, pattern].slice(-MAX[field]);
			continue;
		}
		if (field === "verify") {
			const cmd = sanitizeGuardPattern(value);
			if (cmd) info.verify = cmd;
			else delete info.verify;
			continue;
		}
		const cleaned = field === "decided" || field === "pref" || field === "drop" ? scrubDecisionLine(value) : value;
		if (field !== "decided" && field !== "pref" && field !== "drop" && TECH.test(value)) { log(`project info: ${field} line skipped: ${value.slice(0, 80)}`); continue; }
		const text = cleaned.slice(0, field === "summary" ? MAX.summary : MAX.line);
		if (field === "next" || field === "blocked") {
			if (!replaced.has(field)) { info[field] = []; replaced.add(field); }
			if (text) info[field] = [...info[field], text].slice(0, MAX[field]);
		} else if (!text) continue;
		else if (field === "summary") info.summary = text;
		else if (field === "decided") info.decided = added(info.decided, text, at, MAX.decided);
		else if (field === "result") info.results = added(info.results, text, at, MAX.results);
		else if (field === "pref") info.prefs = added(info.prefs, text, at, MAX.prefs);
		else {
			const rawPattern = sanitizeGuardPattern(value.replace(/^(?:forbid_write|allow_write)\s*:\s*/i, ""));
			info.decided = info.decided.filter(x => x.text !== text);
			info.prefs = info.prefs.filter(x => x.text !== text);
			if (info.forbid_write) {
				info.forbid_write = info.forbid_write.filter(x => x !== rawPattern && x !== text);
				if (!info.forbid_write.length) delete info.forbid_write;
			}
			if (info.allow_write) {
				info.allow_write = info.allow_write.filter(x => x !== rawPattern && x !== text);
				if (!info.allow_write.length) delete info.allow_write;
			}
		}
	}
	return info;
}

// Every <project-info> block of an answer merged into the project's info. True when the info changed (the same block twice changes nothing).
export function recordProjectInfo(key: string, text: string, at = now()): boolean {
	if (!text.includes("<project-info>")) return false;
	const all = loadProjectInfo(), cur = all[key];
	let next = cur;
	for (const m of text.matchAll(PROJECT_INFO_BLOCK)) next = mergeProjectInfo(next, m[1]!, at);
	const facts = (i?: ProjectInfo) => (i ? JSON.stringify({ ...i, updated: 0 }) : JSON.stringify({ ...EMPTY, updated: 0 }));
	if (facts(next) === facts(cur)) return false;
	all[key] = { ...next!, updated: at };
	save(all);
	return true;
}

// The owner's own list of next steps from the project screen (hub/projects.ts saveProject checks it): it replaces the list the turns kept.
export function setProjectNext(key: string, next: string[], at = now()): void {
	const all = loadProjectInfo();
	all[key] = { ...EMPTY, ...all[key], next, updated: at };
	save(all);
}

export function clearProjectBlocked(key: string, line?: string, at = now()): boolean {
	const all = loadProjectInfo();
	const cur = all[key];
	if (!cur || !cur.blocked.length) return false;
	const next = line === undefined ? [] : cur.blocked.filter(b => b !== line);
	if (next.length === cur.blocked.length) return false;
	all[key] = { ...cur, blocked: next, updated: at };
	save(all);
	return true;
}

// The key files the page opens: /api/file lets them out the way it does a file a message listed (the data dir's private folders stay shut).
export const projectFiles = (): string[] => Object.values(loadProjectInfo()).flatMap(i => i.files.map(f => f.path));

// A deleted project loses its info too (hub/projectdelete.ts).
export function removeProjectInfo(key: string): void {
	const all = loadProjectInfo();
	if (!(key in all)) return;
	delete all[key];
	save(all);
}

const fit = (lines: string[], max: number) => {
	let used = 0;
	return lines.filter(l => (used += l.length + 2) <= max);
};

// The lines every message of a project carries (hub/workchannels.ts channelContext): where it stands and what the owner wants, newest preference
// first, then the reminder to keep it current. This is how a preference reaches the next session, a compaction or a restart included.
export function projectInfoContext(key: string): string {
	const info = readProjectInfoCached()[key];
	const state = info ? fit([info.summary ? `now: ${info.summary}` : "", ...info.blocked.map(x => `blocked: ${x}`), ...info.next.map(x => `next: ${x}`)].filter(Boolean), CONTEXT_MAX.state) : [];
	const prefs = info ? fit(info.prefs.map(x => x.text).toReversed(), CONTEXT_MAX.prefs) : [];
	const guards = info
		? fit(
				[
					...(info.forbid_write?.length ? [`forbid_write: ${info.forbid_write.join(", ")}`] : []),
					...(info.allow_write?.length ? [`allow_write: ${info.allow_write.join(", ")}`] : []),
				],
				CONTEXT_MAX.guards,
			)
		: [];
	return [
		state.length ? `Project info: ${state.join("; ")}.` : "",
		prefs.length ? `Owner preferences here: ${prefs.join("; ")}.` : "",
		guards.length ? `Write guards (enforced): ${guards.join("; ")}.` : "",
		"If settled, end with <project-info> (stripped; plain owner language): summary:|decided:|next:|blocked:|result:|file: name|path|pref:|forbid_write:|allow_write:|verify:|drop:.",
		info?.blocked.length ? "Bare `blocked:` clears." : "",
	].filter(Boolean).join(" ");
}
