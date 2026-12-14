import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, expand, HOME, writeAtomic } from "./config.ts";
import { exec } from "./watch.ts";

const VIEWS = ["text", "stat", "list", "kv"] as const;
export type View = (typeof VIEWS)[number];
type CardAction = { label: string; command?: string; prompt?: string; confirm?: boolean };
type CardSpec = { title: string; note?: string; view: View; text?: string; command?: string; cwd?: string; every_minutes: number; timeout_seconds: number; link?: string; order: number; actions: CardAction[] };
export type CardEntry = { id: string; file: string; error: string } | { id: string; file: string; spec: CardSpec; renderFile?: string; rev: string };
export type CustomError = { file: string; error: string };
export type CardFile = { id: string; file: string; dir: boolean };

export const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_CARDS = 30;
const MAX_CARD_BYTES = 16 * 1024;
const MAX_ACTIONS = 4;
const CARD_KEYS = ["title", "note", "view", "text", "command", "cwd", "every_minutes", "timeout_seconds", "link", "order", "actions"] as const;
const ACTION_KEYS = ["label", "command", "prompt", "confirm"] as const;

export const customDir = () => join(DATA_DIR, "custom");
export const customDirLabel = () => (customDir().startsWith(`${HOME}/`) ? `~${customDir().slice(HOME.length)}` : customDir());
export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown, min: number, max: number): string | undefined => (typeof v === "string" && v.trim().length >= min && v.trim().length <= max ? v.trim() : undefined);
export const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function parseCard(raw: string): CardSpec | string {
	let j: unknown;
	try {
		j = JSON.parse(raw);
	} catch (e) {
		return `JSON을 읽을 수 없어요: ${msg(e)}`;
	}
	if (!isObj(j)) return "카드는 JSON 객체여야 해요";
	const title = str(j.title, 1, 40);
	if (!title) return "title은 1~40자여야 해요";
	const spec: CardSpec = { title, view: "text", every_minutes: 10, timeout_seconds: 10, order: 0, actions: [] };
	if (j.note !== undefined) {
		if (typeof j.note !== "string" || j.note.length > 120) return "note는 120자 이하 글이어야 해요";
		spec.note = j.note;
	}
	if (j.view !== undefined) {
		if (!(VIEWS as readonly unknown[]).includes(j.view)) return `view는 ${VIEWS.join(" | ")} 중 하나여야 해요`;
		spec.view = j.view as View;
	}
	for (const k of ["text", "command", "cwd"] as const) {
		if (j[k] === undefined) continue;
		if (typeof j[k] !== "string") return `${k}는 글이어야 해요`;
		if (k !== "text" && !(j[k] as string).trim()) return `${k}가 비어 있어요`;
		spec[k] = j[k] as string;
	}
	if (j.every_minutes !== undefined) {
		if (typeof j.every_minutes !== "number" || !(j.every_minutes >= 1)) return "every_minutes는 1 이상 숫자여야 해요";
		spec.every_minutes = j.every_minutes;
	}
	if (j.timeout_seconds !== undefined) {
		if (typeof j.timeout_seconds !== "number" || !(j.timeout_seconds >= 1 && j.timeout_seconds <= 60)) return "timeout_seconds는 1~60 사이 숫자여야 해요";
		spec.timeout_seconds = j.timeout_seconds;
	}
	if (j.link !== undefined) {
		if (typeof j.link !== "string" || !/^(https?:\/\/\S+|#\S+)$/.test(j.link)) return "link는 http(s) 주소나 #화면 이어야 해요";
		spec.link = j.link;
	}
	if (j.order !== undefined) {
		if (typeof j.order !== "number" || !Number.isFinite(j.order)) return "order는 숫자여야 해요";
		spec.order = j.order;
	}
	if (j.actions !== undefined) {
		if (!Array.isArray(j.actions) || j.actions.length > MAX_ACTIONS) return `actions는 ${MAX_ACTIONS}개까지 배열이어야 해요`;
		for (const [i, a] of j.actions.entries()) {
			const label = isObj(a) ? str(a.label, 1, 20) : undefined;
			if (!isObj(a) || !label) return `actions[${i}]: label은 1~20자여야 해요`;
			if ((a.command === undefined) === (a.prompt === undefined)) return `actions[${i}]: command나 prompt 중 하나만 써요`;
			if (a.command !== undefined && (typeof a.command !== "string" || !a.command.trim())) return `actions[${i}]: command가 비어 있어요`;
			if (a.prompt !== undefined && (typeof a.prompt !== "string" || !a.prompt.trim() || a.prompt.length > 4000)) return `actions[${i}]: prompt는 1~4000자여야 해요`;
			if (a.confirm !== undefined && typeof a.confirm !== "boolean") return `actions[${i}]: confirm은 true/false여야 해요`;
			spec.actions.push({ label, ...(a.command !== undefined ? { command: a.command as string } : { prompt: a.prompt as string }), ...(a.confirm ? { confirm: true } : {}) });
		}
	}
	return spec;
}

export function readCards(errors: CustomError[] = []): CardEntry[] {
	const dir = join(customDir(), "cards");
	let names: { name: string; dir: boolean }[];
	try {
		names = readdirSync(dir, { withFileTypes: true }).filter(d => !d.name.startsWith(".") && (d.isDirectory() || d.name.endsWith(".json"))).map(d => ({ name: d.name, dir: d.isDirectory() })).sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return [];
	}
	const out: CardEntry[] = [];
	const seen = new Set<string>();
	for (const n of names) {
		const id = n.dir ? n.name : n.name.slice(0, -5);
		const rel = n.dir ? `cards/${n.name}/card.json` : `cards/${n.name}`;
		if (out.length >= MAX_CARDS) {
			errors.push({ file: rel, error: `카드는 ${MAX_CARDS}개까지만 보여요` });
			continue;
		}
		if (!ID.test(id)) {
			out.push({ id, file: rel, error: "id는 영문 소문자·숫자·하이픈 40자 이하여야 해요" });
			continue;
		}
		if (seen.has(id)) {
			out.push({ id, file: rel, error: `id ${id}가 겹쳐요 (파일과 폴더 중 하나만 두세요)` });
			continue;
		}
		seen.add(id);
		const file = join(dir, n.dir ? join(n.name, "card.json") : n.name);
		let raw: string;
		try {
			if (statSync(file).size > MAX_CARD_BYTES) {
				out.push({ id, file: rel, error: "카드 파일이 16KB를 넘어요" });
				continue;
			}
			raw = readFileSync(file, "utf8");
		} catch (e) {
			out.push({ id, file: rel, error: n.dir ? "card.json을 읽을 수 없어요" : msg(e) });
			continue;
		}
		const spec = parseCard(raw);
		if (typeof spec === "string") {
			out.push({ id, file: rel, error: spec });
			continue;
		}
		const renderFile = n.dir && existsSync(join(dir, n.name, "render.js")) ? join(dir, n.name, "render.js") : undefined;
		out.push({ id, file: rel, spec, ...(renderFile ? { renderFile } : {}), rev: renderFile ? String(Math.floor(statSync(renderFile).mtimeMs)) : "0" });
	}
	return out;
}

export function cardFile(id: string): CardFile | undefined {
	if (!ID.test(id)) return undefined;
	const dir = join(customDir(), "cards");
	if (existsSync(join(dir, id, "card.json")) || (existsSync(join(dir, id)) && statSync(join(dir, id)).isDirectory())) return { id, file: join(dir, id, "card.json"), dir: true };
	if (existsSync(join(dir, `${id}.json`))) return { id, file: join(dir, `${id}.json`), dir: false };
	return undefined;
}

export function readCardFile(id: string): { id: string; file: string; spec?: Record<string, unknown>; raw?: string; error?: string } | undefined {
	const f = cardFile(id);
	if (!f) return undefined;
	const rel = f.dir ? `cards/${id}/card.json` : `cards/${id}.json`;
	let raw: string;
	try {
		raw = readFileSync(f.file, "utf8");
	} catch (e) {
		return { id, file: rel, error: msg(e) };
	}
	try {
		const j = JSON.parse(raw);
		return isObj(j) ? { id, file: rel, spec: j } : { id, file: rel, raw, error: "카드는 JSON 객체여야 해요" };
	} catch (e) {
		return { id, file: rel, raw, error: `JSON을 읽을 수 없어요: ${msg(e)}` };
	}
}

function cardFileBody(body: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const k of CARD_KEYS) {
		let v = body[k];
		if (v === undefined || v === null) continue;
		if (k === "actions") {
			if (!Array.isArray(v)) continue;
			const acts = v.map(a => {
				const o: Record<string, unknown> = {};
				if (isObj(a)) for (const ak of ACTION_KEYS) if (a[ak] !== undefined && a[ak] !== null && !(typeof a[ak] === "string" && !(a[ak] as string).trim() && ak !== "label")) o[ak] = a[ak];
				return o;
			});
			if (acts.length) out.actions = acts;
			continue;
		}
		if (typeof v === "string") {
			if (k === "every_minutes" || k === "timeout_seconds" || k === "order") {
				if (!v.trim()) continue;
				v = Number(v);
			} else if (!v.trim() && k !== "text") continue;
		}
		out[k] = v;
	}
	return out;
}

function freeCardId(title: string): string {
	const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
	const base = slug && /^[a-z0-9]/.test(slug) ? slug : "card";
	if (base !== "card" && !cardFile(base)) return base;
	for (let n = 1; ; n++) if (!cardFile(`${base}-${n}`)) return `${base}-${n}`;
}

type Entry = { hasData: boolean; data?: unknown; updated?: number; error?: string; ranAt: number; running?: Promise<void> };
const cache = new Map<string, Entry>();
const cacheKey = (id: string, s: CardSpec) => `${id}\0${s.command}\0${s.cwd ?? ""}`;
const parseOutput = (out: string): unknown => {
	try {
		return JSON.parse(out);
	} catch {
		return out.slice(0, 4000);
	}
};

export function saveCardFile(id: string | undefined, body: Record<string, unknown>, create: boolean): { ok: true; id: string } | { ok: false; status: number; error: string } {
	const content = cardFileBody(body);
	const spec = parseCard(JSON.stringify(content));
	if (typeof spec === "string") return { ok: false, status: 400, error: spec };
	if (id !== undefined && !ID.test(id)) return { ok: false, status: 400, error: "id는 영문 소문자·숫자·하이픈 40자 이하여야 해요" };
	const cur = id ? cardFile(id) : undefined;
	if (create && cur) return { ok: false, status: 409, error: `id ${id}는 이미 있어요` };
	if (!create && !cur) return { ok: false, status: 404, error: `card ${id} not found` };
	if (create && !id && readCards().length >= MAX_CARDS) return { ok: false, status: 400, error: `카드는 ${MAX_CARDS}개까지만 둘 수 있어요` };
	const finalId = id ?? freeCardId(spec.title);
	const file = cur ? cur.file : join(customDir(), "cards", `${finalId}.json`);
	mkdirSync(join(customDir(), "cards"), { recursive: true });
	writeAtomic(file, `${JSON.stringify(content, null, 2)}\n`);
	for (const k of [...cache.keys()]) if (k.startsWith(`${finalId}\0`)) cache.delete(k);
	return { ok: true, id: finalId };
}

export function deleteCardFile(id: string): boolean {
	const f = cardFile(id);
	if (!f) return false;
	rmSync(f.dir ? join(customDir(), "cards", id) : f.file, { recursive: true, force: true });
	for (const k of [...cache.keys()]) if (k.startsWith(`${id}\0`)) cache.delete(k);
	return true;
}

export async function runAction(command: string, spec: CardSpec): Promise<{ code: number; output: string; timedOut: boolean }> {
	try {
		return await exec(["/bin/sh", "-c", command], spec.cwd ? expand(spec.cwd) : undefined, spec.timeout_seconds * 1000, undefined, 500);
	} catch (err) {
		return { code: -1, output: msg(err).slice(-500), timedOut: false };
	}
}

function refresh(id: string, spec: CardSpec): Promise<void> {
	const key = cacheKey(id, spec);
	let e = cache.get(key);
	if (!e) cache.set(key, (e = { hasData: false, ranAt: 0 }));
	if (e.running) return e.running;
	const entry = e;
	entry.running = (async () => {
		let r: { code: number; output: string; timedOut: boolean };
		try {
			r = await exec(["/bin/sh", "-c", spec.command!], spec.cwd ? expand(spec.cwd) : undefined, spec.timeout_seconds * 1000, undefined, 4000);
		} catch (err) {
			r = { code: -1, output: msg(err), timedOut: false };
		}
		entry.ranAt = Date.now();
		if (r.code === 0 && !r.timedOut) {
			entry.data = parseOutput(r.output);
			entry.hasData = true;
			entry.updated = Date.now();
			entry.error = undefined;
		} else entry.error = r.output.slice(-500) || `종료 코드 ${r.code}`;
	})().finally(() => {
		entry.running = undefined;
	});
	return entry.running;
}

export const settleRefreshes = () => Promise.all([...cache.values()].map(e => e.running));

export async function cardView(c: Exclude<CardEntry, { error: string }>, force: boolean): Promise<Record<string, unknown>> {
	const { spec } = c;
	const base: Record<string, unknown> = { id: c.id, file: c.file, title: spec.title, ...(spec.note ? { note: spec.note } : {}), view: spec.view, ...(spec.link ? { link: spec.link } : {}), order: spec.order, render: Boolean(c.renderFile), rev: c.rev, actions: spec.actions.map(a => ({ label: a.label, kind: a.command !== undefined ? "command" : "prompt", ...(a.confirm ? { confirm: true } : {}) })) };
	if (!spec.command) return spec.text !== undefined ? { ...base, data: spec.text } : base;
	const key = cacheKey(c.id, spec);
	const e = cache.get(key);
	if (force) {
		await e?.running;
		await refresh(c.id, spec);
	} else if (!e || !e.ranAt) await refresh(c.id, spec);
	else if (!e.running && Date.now() - e.ranAt >= spec.every_minutes * 60_000) void refresh(c.id, spec);
	const cur = cache.get(key)!;
	return {
		...base,
		...(cur.hasData ? { data: cur.data, updated: new Date(cur.updated!).toISOString() } : {}),
		...(cur.error ? { error: cur.error, ...(cur.hasData ? { stale: true } : {}) } : {}),
	};
}
