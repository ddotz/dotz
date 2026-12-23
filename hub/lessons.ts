import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DATA_DIR, writeAtomic } from "./config.ts";

export type LessonOutcome = "pending" | "helped" | "no-effect" | "harmful" | "encoded";
export type LessonScope = "global" | "repo";
export type LessonEntry = {
	id: string;
	text: string;
	scope: LessonScope;
	repo?: string;
	outcome: LessonOutcome;
	encodedIn?: string;
	createdAt: string;
	updatedAt: string;
};

export const GLOBAL_LESSON_CAP = 4;
export const REPO_LESSON_CAP = 8;
const LESSONS_FILE = "lessons.jsonl";
const ACTIVE_OUTCOMES = new Set<LessonOutcome>(["pending", "helped"]);
const ALL_OUTCOMES = new Set<LessonOutcome>(["pending", "helped", "no-effect", "harmful", "encoded"]);

export const lessonsPath = (dataDir = DATA_DIR): string => join(dataDir, LESSONS_FILE);

export function canonicalRepo(cwd: string): string {
	const abs = resolve(cwd);
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

function normalizeEntry(raw: unknown): LessonEntry | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const id = typeof r.id === "string" ? r.id.trim() : "";
	const text = typeof r.text === "string" ? r.text.replace(/\s+/g, " ").trim() : "";
	const scope: LessonScope | undefined = r.scope === "global" || r.scope === "repo" ? r.scope : undefined;
	const outcome: LessonOutcome = typeof r.outcome === "string" && ALL_OUTCOMES.has(r.outcome as LessonOutcome) ? (r.outcome as LessonOutcome) : "pending";
	if (!id || !text || !scope) return undefined;
	const repo = scope === "repo" && typeof r.repo === "string" && r.repo.trim() ? resolve(r.repo.trim()) : undefined;
	if (scope === "repo" && !repo) return undefined;
	const nowIso = new Date().toISOString();
	const createdAt = typeof r.createdAt === "string" && r.createdAt ? r.createdAt : nowIso;
	const updatedAt = typeof r.updatedAt === "string" && r.updatedAt ? r.updatedAt : createdAt;
	const encodedIn = typeof r.encodedIn === "string" && r.encodedIn.trim() ? r.encodedIn.trim() : undefined;
	return { id, text, scope, ...(repo ? { repo } : {}), outcome, ...(encodedIn ? { encodedIn } : {}), createdAt, updatedAt };
}

const lessonsCache = new Map<string, { stamp: string; entries: LessonEntry[] }>();

export function readLessons(dataDir = DATA_DIR): LessonEntry[] {
	const file = lessonsPath(dataDir);
	let stamp: string;
	try {
		const st = statSync(file);
		stamp = `${st.mtimeMs}:${st.size}`;
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			lessonsCache.delete(file);
			return [];
		}
		throw e;
	}
	const hit = lessonsCache.get(file);
	if (hit && hit.stamp === stamp) return hit.entries.map(e => ({ ...e }));
	const byId = new Map<string, LessonEntry>();
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const entry = normalizeEntry(JSON.parse(trimmed));
			if (entry) byId.set(entry.id, entry);
		} catch (e) {
			if (!(e instanceof SyntaxError)) throw e;
		}
	}
	const entries = [...byId.values()];
	if (lessonsCache.size >= 16) lessonsCache.delete(lessonsCache.keys().next().value!);
	lessonsCache.set(file, { stamp, entries });
	return entries.map(e => ({ ...e }));
}

function writeLessons(entries: readonly LessonEntry[], dataDir = DATA_DIR): void {
	const file = lessonsPath(dataDir);
	mkdirSync(dirname(file), { recursive: true });
	const body = entries.length ? `${entries.map(e => JSON.stringify(e)).join("\n")}\n` : "";
	writeAtomic(file, body);
	lessonsCache.delete(file);
}

const makeLessonId = (scope: LessonScope, repo: string | undefined, text: string): string =>
	createHash("sha256").update(`${scope}\0${repo ?? ""}\0${text.toLowerCase()}`).digest("hex").slice(0, 12);

export function recordLesson(
	input: { id?: string; text: string; scope: LessonScope; repo?: string; outcome?: LessonOutcome; encodedIn?: string; now?: string },
	dataDir = DATA_DIR,
): LessonEntry {
	const text = input.text.replace(/\s+/g, " ").trim();
	if (!text) throw new Error("lesson text is required");
	const repo = input.scope === "repo" ? (input.repo?.trim() ? canonicalRepo(input.repo.trim()) : undefined) : undefined;
	if (input.scope === "repo" && !repo) throw new Error("repo-scoped lesson requires a repo path");
	const outcome: LessonOutcome = input.outcome && ALL_OUTCOMES.has(input.outcome) ? input.outcome : "pending";
	const id = input.id?.trim() || makeLessonId(input.scope, repo, text);
	const ts = input.now ?? new Date().toISOString();
	const entries = readLessons(dataDir);
	const idx = entries.findIndex(e => e.id === id);
	const prev = idx >= 0 ? entries[idx] : undefined;
	const entry: LessonEntry = {
		id,
		text,
		scope: input.scope,
		...(repo ? { repo } : {}),
		outcome,
		...(input.encodedIn?.trim() ? { encodedIn: input.encodedIn.trim() } : prev?.encodedIn ? { encodedIn: prev.encodedIn } : {}),
		createdAt: prev?.createdAt ?? ts,
		updatedAt: ts,
	};
	if (idx >= 0) entries[idx] = entry;
	else entries.push(entry);
	writeLessons(entries, dataDir);
	return entry;
}

export function setLessonOutcome(id: string, outcome: LessonOutcome, encodedIn?: string, dataDir = DATA_DIR, now?: string): LessonEntry | undefined {
	if (!ALL_OUTCOMES.has(outcome)) throw new Error(`unknown lesson outcome: ${outcome}`);
	const entries = readLessons(dataDir);
	const idx = entries.findIndex(e => e.id === id);
	if (idx < 0) return undefined;
	const prev = entries[idx]!;
	const next: LessonEntry = {
		...prev,
		outcome,
		...(encodedIn?.trim() ? { encodedIn: encodedIn.trim() } : prev.encodedIn ? { encodedIn: prev.encodedIn } : {}),
		updatedAt: now ?? new Date().toISOString(),
	};
	entries[idx] = next;
	writeLessons(entries, dataDir);
	return next;
}

const byPriority = (a: LessonEntry, b: LessonEntry): number => {
	const rank = (o: LessonOutcome) => (o === "helped" ? 0 : 1);
	return rank(a.outcome) - rank(b.outcome) || b.updatedAt.localeCompare(a.updatedAt);
};

export function selectLessons(entries: readonly LessonEntry[], repoCwd?: string): { global: LessonEntry[]; repo: LessonEntry[] } {
	const active = entries.filter(e => ACTIVE_OUTCOMES.has(e.outcome));
	const global = active.filter(e => e.scope === "global").sort(byPriority).slice(0, GLOBAL_LESSON_CAP);
	const target = repoCwd ? canonicalRepo(repoCwd) : undefined;
	const repo = target ? active.filter(e => e.scope === "repo" && e.repo === target).sort(byPriority).slice(0, REPO_LESSON_CAP) : [];
	return { global, repo };
}

export function renderLaneLessons(dataDir = DATA_DIR, repoCwd?: string, maxChars = 1200): string {
	const { global, repo } = selectLessons(readLessons(dataDir), repoCwd);
	if (!global.length && !repo.length) return "";
	const lines: string[] = [];
	const pushSection = (title: string, items: readonly LessonEntry[]) => {
		if (!items.length) return;
		lines.push(title);
		for (const item of items) lines.push(`- [${item.outcome}] ${item.text}`);
	};
	pushSection("Active repo lessons:", repo);
	pushSection("Active global lessons:", global);
	let out = "";
	for (const line of lines) {
		const next = out ? `${out}\n${line}` : line;
		if (next.length > maxChars) break;
		out = next;
	}
	return out;
}

export function lessonsGraduationNote(dataDir = DATA_DIR): string {
	const entries = readLessons(dataDir);
	const active = entries.filter(e => ACTIVE_OUTCOMES.has(e.outcome));
	if (!active.length) return "";
	const preview = active.slice(0, 12).map(e => `- ${e.id} (${e.scope}${e.repo ? `:${e.repo}` : ""}, ${e.outcome}): ${e.text.slice(0, 120)}`);
	return `\n\nStructured lessons review (${lessonsPath(dataDir)} — ${active.length} active): mark each lesson's outcome as helped, no-effect, harmful, or encoded (once enforced in code/lint/test so it graduates out of prompt context):\n${preview.join("\n")}`;
}
