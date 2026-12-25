// Stored project records (docs/layers.md §4): what the owner edited on a project page, keyed by the web's project key
// (`ch:<id>` or `dir:<path>`). A record overrides the derived title and purpose; no file means today's behaviour.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, now, type SkillPackSpec, splitThinking, THINKING_LEVELS, writeAtomic } from "./config.ts";
import * as discord from "./discord.ts";
import { titleProblem } from "./lanegates.ts";
import { MAX as INFO_MAX, setProjectNext } from "./projectinfo.ts";
import { availableModels, type ModelInfo } from "./providers.ts";
import { packSpecName, validateSkillPackSpecs } from "./skill-packs.ts";
import { clearChannel, setSetupPurpose, setupChannel } from "./workchannels.ts";

// A record saved before the project page lost its 단계 can still hold goal and milestones: they stay in the file, nothing reads them, and a write that sends them is ignored.
// pinned: set from the project screen, it wins over pins.json (hub/custom.ts).
export type ProjectRecord = {
	title?: string;
	purpose?: string;
	paused?: boolean;
	pinned?: boolean;
	hidden?: boolean;
	skill_packs?: SkillPackSpec[];
	forbid_write?: string[];
	allow_write?: string[];
	verify?: string;
	updated: string;
};

export const MAX_TITLE = 40;
const KEY = /^(ch:\d+|dir:.+)$/;
const MAX_PURPOSE = 500;
const file = () => join(DATA_DIR, "projects.json");

let projectsCache: { path: string; stamp: string; data: Record<string, ProjectRecord> } | undefined;

export function loadProjects(): Record<string, ProjectRecord> {
	const p = file();
	let stamp: string;
	try {
		const st = statSync(p, { bigint: true });
		stamp = `${st.mtimeNs}:${st.size}`;
	} catch {
		projectsCache = undefined;
		return {};
	}
	if (projectsCache && projectsCache.path === p && projectsCache.stamp === stamp) {
		return structuredClone(projectsCache.data);
	}
	try {
		const j = JSON.parse(readFileSync(p, "utf8"));
		const data = j && typeof j.projects === "object" && j.projects ? (j.projects as Record<string, ProjectRecord>) : {};
		projectsCache = { path: p, stamp, data };
		return structuredClone(data);
	} catch {
		projectsCache = undefined;
		return {};
	}
}

const text = (v: unknown, name: string, max: number): string => {
	if (typeof v !== "string") throw new Error(`${name} must be a string`);
	const t = v.trim();
	if (t.length > max) throw new Error(`${name} must be at most ${max} characters`);
	return t;
};

// A deleted project loses its record too (hub/projectdelete.ts). Returns whether there was one.
export function removeProject(key: string): boolean {
	const all = loadProjects();
	if (!(key in all)) return false;
	delete all[key];
	projectsCache = undefined;
	writeAtomic(file(), `${JSON.stringify({ projects: all }, null, 2)}\n`);
	return true;
}

/** Removes any references to a deleted skill pack from per-project `skill_packs` overrides in `projects.json`. */
export function scrubProjectSkillPack(packName: string): void {
	const all = loadProjects();
	let changed = false;
	for (const rec of Object.values(all)) {
		if (!Array.isArray(rec.skill_packs)) continue;
		const filtered = rec.skill_packs.filter(spec => packSpecName(spec) !== packName);
		if (filtered.length !== rec.skill_packs.length) {
			rec.skill_packs = filtered;
			rec.updated = now();
			changed = true;
		}
	}
	if (changed) {
		projectsCache = undefined;
		writeAtomic(file(), `${JSON.stringify({ projects: all }, null, 2)}\n`);
	}
}

// The project screen's list of next steps: kept in the project's info (hub/projectinfo.ts), which only a ch:<id> project has.
function nextSteps(key: string, v: unknown): string[] {
	if (!key.startsWith("ch:")) throw new Error("next needs a project with a work channel");
	if (!Array.isArray(v) || v.some(x => typeof x !== "string")) throw new Error("next must be a list of strings");
	const list = v.map(x => text(x, "next", INFO_MAX.line)).filter(Boolean);
	if (list.length > INFO_MAX.next) throw new Error(`next must be at most ${INFO_MAX.next} steps`);
	return list;
}

// An empty string clears title/purpose (the derived value shows again); fields not given are kept.
export function saveProject(input: Record<string, unknown>): { key: string; record: ProjectRecord } {
	const key = typeof input.key === "string" ? input.key.trim() : "";
	if (!KEY.test(key)) throw new Error("key must be ch:<id> or dir:<path>");
	const steps = input.next === undefined ? undefined : nextSteps(key, input.next);
	const all = loadProjects();
	const next: ProjectRecord = { ...all[key], updated: now() };
	for (const [name, max] of [["title", MAX_TITLE], ["purpose", MAX_PURPOSE]] as const) {
		if (input[name] === undefined) continue;
		const t = text(input[name], name, max);
		if (t) next[name] = t;
		else delete next[name];
	}
	if (input.paused !== undefined) {
		if (typeof input.paused !== "boolean") throw new Error("paused must be true or false");
		next.paused = input.paused;
	}
	if (input.pinned !== undefined) {
		if (typeof input.pinned !== "boolean") throw new Error("pinned must be true or false");
		next.pinned = input.pinned;
		if (input.pinned) delete next.hidden;
	}
	if (input.hidden !== undefined) {
		if (typeof input.hidden !== "boolean") throw new Error("hidden must be true or false");
		if (input.hidden && key.startsWith("ch:")) throw new Error("hidden is only for projects without a work channel");
		if (input.hidden) {
			next.hidden = true;
			delete next.pinned;
		} else delete next.hidden;
	}
	if (input.skill_packs !== undefined) {
		if (input.skill_packs === null) delete next.skill_packs;
		else next.skill_packs = validateSkillPackSpecs(input.skill_packs);
	}
	for (const fieldName of ["forbid_write", "allow_write"] as const) {
		if (input[fieldName] === undefined) continue;
		if (input[fieldName] === null) {
			delete next[fieldName];
			continue;
		}
		if (!Array.isArray(input[fieldName]) || (input[fieldName] as unknown[]).some(x => typeof x !== "string")) {
			throw new Error(`${fieldName} must be a list of strings`);
		}
		const patterns = [...new Set((input[fieldName] as string[]).map(x => text(x, fieldName, INFO_MAX.line)).filter(Boolean))];
		if (patterns.length > INFO_MAX[fieldName]) throw new Error(`${fieldName} must be at most ${INFO_MAX[fieldName]} entries`);
		if (patterns.length) next[fieldName] = patterns;
		else delete next[fieldName];
	}
	if (input.verify !== undefined) {
		if (input.verify === null) delete next.verify;
		else {
			const cmd = text(input.verify, "verify", INFO_MAX.line);
			if (cmd) next.verify = cmd;
			else delete next.verify;
		}
	}
	all[key] = next;
	projectsCache = undefined;
	writeAtomic(file(), `${JSON.stringify({ projects: all }, null, 2)}\n`);
	if (steps) setProjectNext(key, steps);
	if (key.startsWith("ch:") && next.purpose) setSetupPurpose(key.slice(3), next.purpose);
	return { key, record: next };
}

export class ProjectCreateError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

export type CreateDeps = {
	createChannel: (name: string) => Promise<{ id: string; name: string }>;
	removeChannel: (id: string) => Promise<void>;
	models: () => Promise<ModelInfo[]>;
	resolveModel: (input: string, available: ModelInfo[]) => string;
	applyModel: (key: string, model: string) => Promise<unknown>;
};

export const createDeps = (applyModel: CreateDeps["applyModel"], resolveModel: CreateDeps["resolveModel"]): CreateDeps => ({ createChannel: discord.createWorkChannel, removeChannel: discord.deleteWorkChannel, models: availableModels, resolveModel, applyModel });

const field = (v: unknown, name: string, max: number): string => {
	if (v === undefined) return "";
	if (typeof v !== "string") throw new ProjectCreateError(400, `${name}은 글자로 보내 주세요`);
	const t = v.trim();
	if (t.length > max) throw new ProjectCreateError(400, `${name}은 ${max}자까지 쓸 수 있어요`);
	return t;
};

async function modelProblem(input: string, deps: CreateDeps): Promise<string | undefined> {
	const { model, thinking } = splitThinking(input);
	if (thinking && !(THINKING_LEVELS as readonly string[]).includes(thinking)) return `생각 수준은 ${THINKING_LEVELS.join(", ")} 중 하나여야 해요`;
	try {
		deps.resolveModel(model, await deps.models());
		return undefined;
	} catch (error) {
		return `쓸 수 없는 모델이에요: ${(error as Error).message}`;
	}
}

const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF\u3164\u115F\u1160]/g;
const nameKey = (s: string): string => s.normalize("NFKC").replace(INVISIBLE, "").replace(/[\s-]+/g, "").toLowerCase();
const creating = new Set<string>();

/**
 * A new project, the way `dotz_channel create` makes one: a work channel (a web-only local one with Discord off), its setup (so the purpose reaches the
 * project's conversation) and its record. Everything is checked before the channel exists; the model, applied last, is undone with the rest if it fails.
 * `byAgent` holds an agent's call to the plain-words title rule (hub/lanegates.ts titleProblem); the owner names a project as they like.
 */
export async function createProject(input: Record<string, unknown>, deps: CreateDeps, byAgent = true): Promise<{ key: string; title: string }> {
	const title = field(input.title, "이름", MAX_TITLE);
	if (!title) throw new ProjectCreateError(400, "프로젝트 이름을 적어 주세요");
	if (byAgent && titleProblem(title)) throw new ProjectCreateError(400, "이름이 코드명 같아요. 하려는 일을 쉬운 말 2~4개로 적어 주세요 (예: 디스코드 설정)");
	const records = loadProjects(), wanted = nameKey(title);
	if (!wanted) throw new ProjectCreateError(400, "프로젝트 이름을 적어 주세요");
	const names = (id: string, name: string): string[] => (discord.isLocalChannel(id) ? [records[`ch:${id}`]?.title || name] : [name, records[`ch:${id}`]?.title ?? ""]);
	const taken = creating.has(wanted) || Object.entries(discord.channels.work).some(([id, name]) => names(id, name).some(n => nameKey(n) === wanted));
	if (taken) throw new ProjectCreateError(409, "같은 이름의 프로젝트가 이미 있어요. 다른 이름을 적어 주세요");
	creating.add(wanted);
	try {
		return await createChecked(input, title, deps);
	} finally {
		creating.delete(wanted);
	}
}

async function createChecked(input: Record<string, unknown>, title: string, deps: CreateDeps): Promise<{ key: string; title: string }> {
	const purpose = field(input.purpose, "목적", MAX_PURPOSE);
	const model = field(input.model, "모델", 200);
	if (discord.status.enabled && !discord.channels.workCategory) throw new ProjectCreateError(409, "디스코드 작업 카테고리가 아직 없어요. 설정에서 디스코드 연결을 마치거나, 디스코드를 끄고 다시 만들어 주세요");
	const bad = model ? await modelProblem(model, deps) : undefined;
	if (bad) throw new ProjectCreateError(400, bad);
	const channel = await deps.createChannel(title).catch((e: Error) => {
		throw new ProjectCreateError(/discord not configured/.test(e.message) ? 409 : 502, `채널을 만들지 못했어요: ${e.message}`);
	});
	const key = `ch:${channel.id}`;
	try {
		if (purpose) setupChannel({ channel: key, purpose }, channel.name, "");
		saveProject({ key, title, ...(purpose ? { purpose } : {}) });
		if (model) await deps.applyModel(key, model);
	} catch (error) {
		removeProject(key);
		clearChannel(key);
		await deps.removeChannel(channel.id).catch(e => {
			throw new ProjectCreateError(500, `${(error as Error).message}. 만든 채널도 지우지 못했어요(${(e as Error).message}): ${key}`);
		});
		throw error;
	}
	return { key, title };
}
