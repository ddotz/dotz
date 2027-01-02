import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { basename, join, resolve } from "node:path";
import { writeAtomic } from "./atomic.ts";
import type { SpaceArchetype } from "./spaces-archetypes.ts";
import { applySpaceItemOps, type SpaceItemPatchOps } from "./spaces-smart.ts";

export const SPACES_DIR = "spaces";
export const SPACES_REMOVED_DIR = "spaces-removed";
export const SPACE_ROUTE_ROOT = "/spaces";
export const SPACE_HTML_MAX = 512 * 1024;
export const SPACE_STATE_MAX = 512 * 1024;
export const SPACE_HISTORY_MAX = 20;
export const SPACE_UNDO_MAX = 10;
export const SPACE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

const RESERVED_IDS = new Set([
	"new", "from-canvas", "from-report", "smart-create", "undo", "spaces", "space", "history", "state",
	"archetypes", "context", "proactive", "sharing", "share", "activity",
	"rollback", "assets", "restore", "verify", "fetch",
]);
const STATE_UNDO_FILE = "state-undo.json";
const ARCHETYPE_NAMES = new Set<string>(["tracker", "planner", "compare", "research", "dashboard", "report", "deck"]);
const ICON_RE = /^[a-z0-9-]{1,40}$/;
const SNAP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REMOVED_NAME_RE = /^[A-Za-z0-9._-]{1,120}$/;
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ACTOR_MAX = 80;
const SOURCE_CANVAS_MAX = 512;

export type SpaceRefresh = { watch?: string; schedule?: string; intervalMin?: number; lastAt?: string; allowedHosts?: string[] };
export type SpaceMeta = {
	id: string;
	title: string;
	description?: string;
	icon?: string;
	archetype?: SpaceArchetype;
	pinned: boolean;
	uiRev: number;
	createdAt: string;
	updatedAt: string;
	refresh?: SpaceRefresh;
	sourceCanvas?: string;
};
export type SpaceState = { rev: number; updatedAt: string; updatedBy: string; data: Record<string, unknown> };
export type SpaceStatePatch = SpaceItemPatchOps & {
	baseRev?: number;
	set?: Record<string, unknown>;
	patch?: Record<string, unknown>;
	unset?: string[];
	replace?: Record<string, unknown>;
	actor?: string;
};
type StoredUndoEntry = { rev: number; at: string; actor: string; data: Record<string, unknown> };
export type SpaceSnapshot = { id: string; at: string; reason: string; uiRev: number; stateRev: number };
export type SpaceSummary = SpaceMeta & {
	stateRev: number;
	stateUpdatedAt: string;
	htmlBytes: number;
	href: string;
	summaryLine?: string;
	pendingConvergeCount?: number;
};
export type SpaceDetail = { meta: SpaceMeta; state: SpaceState; html: string; href: string };
export type SpaceInspection =
	| { kind: "ok"; detail: SpaceDetail }
	| { kind: "missing" }
	| { kind: "corrupt"; reason: string };

type StoredSnapshot = SpaceSnapshot & { meta: SpaceMeta; html: string; state: SpaceState };

export class SpaceError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
		this.name = "SpaceError";
	}
}

export class SpaceConflictError extends SpaceError {
	constructor(
		readonly current: SpaceState,
		message = "스페이스 상태가 먼저 바뀌었어요. 최신 상태를 확인한 뒤 다시 저장해 주세요",
	) {
		super(message, 409);
		this.name = "SpaceConflictError";
	}
}

let snapSeq = 0, stageSeq = 0;
const spaceLocks = new Map<string, Promise<unknown>>(), watchIndexCache = new Map<string, Map<string, SpaceSummary[]>>();
const spaceSummaryCache = new Map<string, Map<string, { sig: string; space: SpaceSummary }>>(), spaceIndexEpochs = new Map<string, number>();

export function withSpaceLock<T>(dataDir: string, id: string, fn: () => Promise<T> | T): Promise<T> {
	const key = `${resolve(dataDir)}::${id}`;
	const prev = spaceLocks.get(key) ?? Promise.resolve();
	const run = (): Promise<T> => Promise.resolve().then(fn);
	const next = prev.then(run, run);
	const tail = next.then(() => undefined, () => undefined);
	spaceLocks.set(key, tail);
	tail.finally(() => {
		if (spaceLocks.get(key) === tail) spaceLocks.delete(key);
	});
	return next;
}

export const spaceIndexEpoch = (dataDir: string): number => spaceIndexEpochs.get(resolve(dataDir)) ?? 0;
export function invalidateSpaceIndex(dataDir: string): void {
	const key = resolve(dataDir); watchIndexCache.delete(key); spaceIndexEpochs.set(key, (spaceIndexEpochs.get(key) ?? 0) + 1);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const parseJsonFile = (filePath: string): unknown => JSON.parse(readFileSync(filePath, "utf8"));
const spacesRoot = (dataDir: string): string => join(dataDir, SPACES_DIR);
const spaceDir = (dataDir: string, id: string): string => join(spacesRoot(dataDir), id);
const spaceHref = (id: string): string => `${SPACE_ROUTE_ROOT}/${id}`;
const isValidId = (id: string): boolean => SPACE_ID_RE.test(id) && !RESERVED_IDS.has(id);

function assertSafeValue(value: unknown): void {
	if (Array.isArray(value)) {
		for (const item of value) assertSafeValue(item);
		return;
	}
	if (!isPlainObject(value)) return;
	for (const key of Object.getOwnPropertyNames(value)) {
		if (PROTO_KEYS.has(key)) throw new SpaceError("허용되지 않는 상태 키예요", 400);
		assertSafeValue(value[key]);
	}
}

function cloneSafeObject(obj: Record<string, unknown>): Record<string, unknown> {
	assertSafeValue(obj);
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) out[k] = v;
	return out;
}

function validateId(id: unknown): string {
	if (typeof id !== "string" || !SPACE_ID_RE.test(id)) throw new SpaceError("스페이스 ID는 영문 소문자, 숫자, 하이픈(-)으로 1~40자여야 해요", 400);
	if (RESERVED_IDS.has(id)) throw new SpaceError("사용할 수 없는 스페이스 ID예요", 400);
	return id;
}

function validateTitle(title: unknown): string {
	const trimmed = typeof title === "string" ? title.trim() : "";
	if (!trimmed || trimmed.length > 60) throw new SpaceError("제목은 1~60자로 입력해 주세요", 400);
	return trimmed;
}

function validateDescription(description: unknown): string | undefined {
	if (description === undefined) return undefined;
	if (typeof description !== "string") throw new SpaceError("설명은 문자열이어야 해요", 400);
	const trimmed = description.trim();
	if (trimmed.length > 200) throw new SpaceError("설명은 200자 이하로 입력해 주세요", 400);
	return trimmed || undefined;
}

function validateIcon(icon: unknown): string | undefined {
	if (icon === undefined) return undefined;
	if (typeof icon !== "string") throw new SpaceError("아이콘 이름이 올바르지 않아요", 400);
	const trimmed = icon.trim();
	if (!trimmed) return undefined;
	if (!ICON_RE.test(trimmed)) throw new SpaceError("아이콘 이름이 올바르지 않아요", 400);
	return trimmed;
}

function validateArchetype(raw: unknown): SpaceArchetype | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	if (typeof raw !== "string" || !ARCHETYPE_NAMES.has(raw)) throw new SpaceError("지원하지 않는 스페이스 아키타입이에요", 400);
	return raw as SpaceArchetype;
}

function validateActor(actor: unknown): string {
	return (typeof actor === "string" ? actor.trim().slice(0, ACTOR_MAX) : "") || "owner";
}

function validateSourceCanvas(raw: unknown): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new SpaceError("원본 경로가 올바르지 않아요", 400);
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (trimmed.length > SOURCE_CANVAS_MAX) throw new SpaceError("원본 경로가 너무 길어요", 400);
	return trimmed;
}

function validateHtml(html: unknown): string {
	if (typeof html !== "string" || !html.trim()) throw new SpaceError("HTML 내용을 입력해 주세요", 400);
	if (Buffer.byteLength(html, "utf8") > SPACE_HTML_MAX) throw new SpaceError("HTML 크기가 최대 용량(512KB)을 넘었어요", 413);
	return html;
}

function validateStateData(data: unknown): Record<string, unknown> {
	if (!isPlainObject(data)) throw new SpaceError("상태 데이터는 객체여야 해요", 400);
	const clean = cloneSafeObject(data);
	let serialized: string;
	try {
		serialized = JSON.stringify(clean);
	} catch {
		throw new SpaceError("상태 데이터를 JSON으로 직렬화할 수 없어요", 400);
	}
	if (Buffer.byteLength(serialized, "utf8") > SPACE_STATE_MAX) throw new SpaceError("상태 데이터가 최대 용량(512KB)을 넘었어요", 413);
	return clean;
}

const HOST_LABEL_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export function normalizeAllowedHosts(raw: unknown): string[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw) || raw.length > 20) throw new SpaceError("allowedHosts는 최대 20개의 도메인 배열이어야 해요", 400);
	const out: string[] = [], seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry !== "string") throw new SpaceError("allowedHosts 항목은 문자열이어야 해요", 400);
		let h = entry.trim().toLowerCase();
		if (!h) continue;
		if (/^https?:\/\//.test(h)) { try { h = new URL(h).hostname.toLowerCase(); } catch { throw new SpaceError(`도메인 형식이 올바르지 않아요: ${entry}`, 400); } }
		h = h.replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/\.+$/, "");
		const bare = h.startsWith("*.") ? h.slice(2) : h;
		if (!HOST_LABEL_RE.test(h) || isIP(bare) !== 0 || bare === "localhost" || /\.(?:local|internal|ts\.net)$/.test(bare)) throw new SpaceError(`허용할 수 없는 도메인이에요: ${entry}`, 400);
		if (!seen.has(h)) { seen.add(h); out.push(h); }
	}
	return out;
}

function validateRefresh(refresh: unknown): SpaceRefresh | undefined {
	if (refresh === undefined) return undefined;
	if (!isPlainObject(refresh)) throw new SpaceError("새로고침 설정이 올바르지 않아요", 400);
	const out: SpaceRefresh = {};
	const strOpt = (v: unknown, max: number, msg: string) => { if (typeof v !== "string" || v.trim().length > max) throw new SpaceError(msg, 400); return v.trim(); };
	if (refresh.watch !== undefined) { const v = strOpt(refresh.watch, 80, "watch 설정이 올바르지 않아요"); if (v) out.watch = v; }
	if (refresh.schedule !== undefined) { const v = strOpt(refresh.schedule, 80, "schedule 설정이 올바르지 않아요"); if (v) out.schedule = v; }
	if (refresh.intervalMin !== undefined) {
		if (typeof refresh.intervalMin !== "number" || !Number.isFinite(refresh.intervalMin) || refresh.intervalMin < 1 || refresh.intervalMin > 10080) throw new SpaceError("intervalMin은 1~10080 사이 숫자여야 해요", 400);
		out.intervalMin = Math.trunc(refresh.intervalMin);
	}
	if (refresh.lastAt !== undefined) { const v = strOpt(refresh.lastAt, 64, "lastAt 값이 올바르지 않아요"); if (v) out.lastAt = v; }
	if (refresh.allowedHosts !== undefined) { const hosts = normalizeAllowedHosts(refresh.allowedHosts); if (hosts.length) out.allowedHosts = hosts; }
	return Object.keys(out).length ? out : undefined;
}

function inferArchetype(metaArch: SpaceArchetype | undefined, data: Record<string, unknown>): SpaceArchetype | undefined {
	if (metaArch) return metaArch;
	if (Array.isArray(data.slides)) return "deck";
	if (Array.isArray(data.sections)) return "report";
	if (Array.isArray(data.days)) return "planner";
	if (Array.isArray(data.options)) return "compare";
	if (Array.isArray(data.notes)) return "research";
	if (Array.isArray(data.metrics)) return "dashboard";
	if (Array.isArray(data.items)) return "tracker";
	return undefined;
}

export function summarizeSpaceData(data: Record<string, unknown>, archetype?: SpaceArchetype): string | undefined {
	if (Array.isArray(data.slides)) return `슬라이드 ${data.slides.length}장`;
	if (Array.isArray(data.sections)) return `섹션 ${data.sections.length}개`;
	if (Array.isArray(data.days)) {
		let total = 0;
		for (const day of data.days) if (isPlainObject(day) && Array.isArray(day.items)) total += day.items.length;
		return total > 0 ? `${data.days.length}일 · 일정 ${total}건` : `${data.days.length}일`;
	}
	if (Array.isArray(data.options)) {
		const picked = data.options.filter(x => isPlainObject(x) && x.picked === true).length;
		return picked > 0 ? `후보 ${data.options.length}개 · ${picked}개 선택` : `후보 ${data.options.length}개`;
	}
	if (Array.isArray(data.notes)) {
		const pinned = data.notes.filter(x => isPlainObject(x) && x.pinned === true).length;
		return pinned > 0 ? `노트 ${data.notes.length}개 · 고정 ${pinned}` : `노트 ${data.notes.length}개`;
	}
	if (Array.isArray(data.metrics)) {
		const itemsLen = Array.isArray(data.items) ? data.items.length : 0;
		return itemsLen > 0 ? `지표 ${data.metrics.length}개 · 항목 ${itemsLen}건` : `지표 ${data.metrics.length}개`;
	}
	if (Array.isArray(data.items)) {
		const objs = data.items.filter(isPlainObject);
		if (archetype === "tracker" || objs.some(x => typeof x.done === "boolean")) {
			return `${objs.filter(x => x.done === true).length}/${data.items.length} 완료`;
		}
		return `항목 ${data.items.length}건`;
	}
	return undefined;
}

function parseMeta(raw: unknown, expectedId: string): SpaceMeta {
	if (!isPlainObject(raw)) throw new Error("invalid space.json");
	if (raw.id !== expectedId) throw new Error("space id mismatch");
	if (typeof raw.title !== "string" || !raw.title.trim()) throw new Error("missing title");
	if (typeof raw.uiRev !== "number" || !Number.isInteger(raw.uiRev) || raw.uiRev < 1) throw new Error("invalid uiRev");
	if (typeof raw.createdAt !== "string" || typeof raw.updatedAt !== "string") throw new Error("invalid timestamps");
	const meta: SpaceMeta = {
		id: expectedId,
		title: raw.title,
		pinned: Boolean(raw.pinned),
		uiRev: raw.uiRev,
		createdAt: raw.createdAt,
		updatedAt: raw.updatedAt,
	};
	if (typeof raw.description === "string" && raw.description) meta.description = raw.description;
	if (typeof raw.icon === "string" && raw.icon) meta.icon = raw.icon;
	if (typeof raw.archetype === "string" && ARCHETYPE_NAMES.has(raw.archetype)) meta.archetype = raw.archetype as SpaceArchetype;
	if (isPlainObject(raw.refresh)) meta.refresh = raw.refresh as SpaceRefresh;
	if (typeof raw.sourceCanvas === "string" && raw.sourceCanvas) meta.sourceCanvas = raw.sourceCanvas;
	return meta;
}

function parseState(raw: unknown): SpaceState {
	if (!isPlainObject(raw)) throw new Error("invalid state.json");
	if (typeof raw.rev !== "number" || !Number.isInteger(raw.rev) || raw.rev < 1) throw new Error("invalid rev");
	if (typeof raw.updatedAt !== "string" || typeof raw.updatedBy !== "string") throw new Error("invalid state metadata");
	if (!isPlainObject(raw.data)) throw new Error("invalid state data");
	return { rev: raw.rev, updatedAt: raw.updatedAt, updatedBy: raw.updatedBy, data: raw.data };
}

function makeSnapshotId(now: Date): string {
	const stamp = now.toISOString().replace(/[-:.]/g, "").replace("T", "_").replace("Z", "");
	return `${stamp}-${String(++snapSeq).padStart(4, "0")}-${randomBytes(2).toString("hex")}`;
}

function writeSnapshot(dir: string, detail: { meta: SpaceMeta; html: string; state: SpaceState }, reason: string): SpaceSnapshot {
	const histDir = join(dir, "history");
	mkdirSync(histDir, { recursive: true });
	const now = new Date();
	const snap: StoredSnapshot = {
		id: makeSnapshotId(now),
		at: now.toISOString(),
		reason,
		uiRev: detail.meta.uiRev,
		stateRev: detail.state.rev,
		meta: detail.meta,
		html: detail.html,
		state: detail.state,
	};
	writeAtomic(join(histDir, `${snap.id}.json`), JSON.stringify(snap));
	const files = readdirSync(histDir).filter(f => f.endsWith(".json")).sort();
	if (files.length > SPACE_HISTORY_MAX) {
		for (const stale of files.slice(0, files.length - SPACE_HISTORY_MAX)) rmSync(join(histDir, stale), { force: true });
	}
	return { id: snap.id, at: snap.at, reason: snap.reason, uiRev: snap.uiRev, stateRev: snap.stateRev };
}

function updateWatchIndex(dataDir: string, spaces: SpaceSummary[]): void {
	const byWatch = new Map<string, SpaceSummary[]>();
	for (const sp of spaces) {
		const watch = sp.refresh?.watch?.trim();
		if (!watch) continue;
		const list = byWatch.get(watch);
		if (list) list.push(sp);
		else byWatch.set(watch, [sp]);
	}
	watchIndexCache.set(resolve(dataDir), byWatch);
}

export function watchSpacesFor(dataDir: string, watchName: string): SpaceSummary[] {
	const target = watchName.trim();
	if (!target) return [];
	const key = resolve(dataDir);
	let byWatch = watchIndexCache.get(key);
	if (!byWatch) {
		loadSpaces(dataDir);
		byWatch = watchIndexCache.get(key);
	}
	return byWatch?.get(target) ? [...byWatch.get(target)!] : [];
}

const KO_CHO = ["g","kk","n","d","tt","r","m","b","pp","s","ss","","j","jj","ch","k","t","p","h"] as const;
const KO_JUNG = ["a","ae","ya","yae","eo","e","yeo","ye","o","wa","wae","oe","yo","u","wo","we","wi","yu","eu","ui","i"] as const;
const KO_JONG = ["","k","k","k","n","n","n","t","l","l","l","l","l","l","l","l","m","p","p","t","t","ng","t","t","k","t","p","t"] as const;
const KO_SLUG_WORDS: readonly [string, string][] = [["오사카","osaka"],["도쿄","tokyo"],["제주도","jeju"],["제주","jeju"],["여행","trip"],["출장","biztrip"],["숙소","stay"],["호텔","hotel"],["리조트","resort"],["항공권","flight"],["비교표","compare"],["비교","compare"],["체크리스트","checklist"],["준비물","packing"],["할일","todo"],["일정표","plan"],["일정","plan"],["계획표","plan"],["계획","plan"],["예산","budget"],["대시보드","dashboard"],["보고서","report"],["리포트","report"],["리서치","research"],["슬라이드","deck"],["발표","deck"]];

function romanizeKorean(input: string): string {
	let text = input;
	for (const [ko, en] of KO_SLUG_WORDS) if (text.includes(ko)) text = text.replaceAll(ko, ` ${en} `);
	let out = "";
	for (const ch of text) {
		const code = ch.charCodeAt(0);
		if (code >= 0xac00 && code <= 0xd7a3) { const idx = code - 0xac00; out += `${KO_CHO[Math.floor(idx / 588)]}${KO_JUNG[Math.floor((idx % 588) / 28)]}${KO_JONG[idx % 28]}`; }
		else out += ch;
	}
	return out;
}

export function slugifySpaceId(title: string, taken: ReadonlySet<string>): string {
	const raw = String(title || ""), source = /[가-힣]/.test(raw) ? romanizeKorean(raw) : raw;
	const normalized = source.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-");
	const base = (normalized || "space").slice(0, 40).replace(/-+$/g, "") || "space";
	if (!taken.has(base) && isValidId(base)) return base;
	for (let n = 2; n < 10_000; n++) {
		const suffix = `-${n}`, candidate = `${base.slice(0, 40 - suffix.length).replace(/-+$/g, "") || "space"}${suffix}`;
		if (!taken.has(candidate) && isValidId(candidate)) return candidate;
	}
	return `space-${Date.now().toString(36)}`;
}

export function loadSpaces(dataDir: string): { spaces: SpaceSummary[]; errors: { id: string; dir: string; reason: string }[] } {
	const root = spacesRoot(dataDir), rootKey = resolve(dataDir);
	if (!existsSync(root)) { spaceSummaryCache.delete(rootKey); updateWatchIndex(dataDir, []); return { spaces: [], errors: [] }; }
	let cache = spaceSummaryCache.get(rootKey);
	if (!cache) { if (spaceSummaryCache.size >= 16) spaceSummaryCache.clear(); spaceSummaryCache.set(rootKey, (cache = new Map())); }
	const spaces: SpaceSummary[] = [], errors: { id: string; dir: string; reason: string }[] = [], seen = new Set<string>();
	const cloneSummary = (sp: SpaceSummary): SpaceSummary => ({ ...sp, ...(sp.refresh ? { refresh: { ...sp.refresh } } : {}) });
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name.startsWith(".tmp-")) continue;
		const id = entry.name, dir = join(root, id);
		if (!isValidId(id)) { errors.push({ id, dir, reason: "invalid space id" }); continue; }
		try {
			const stM = statSync(join(dir, "space.json"), { bigint: true }), stS = statSync(join(dir, "state.json"), { bigint: true }), stH = statSync(join(dir, "index.html"), { bigint: true });
			if (!stH.isFile()) throw new Error("missing index.html");
			const sig = `${stM.ino}:${stM.mtimeNs}:${stM.size}|${stS.ino}:${stS.mtimeNs}:${stS.size}|${stH.ino}:${stH.mtimeNs}:${stH.size}`;
			seen.add(id);
			const hit = cache.get(id);
			if (hit && hit.sig === sig) { spaces.push(cloneSummary(hit.space)); continue; }
			const meta = parseMeta(parseJsonFile(join(dir, "space.json")), id);
			const state = parseState(parseJsonFile(join(dir, "state.json")));
			const archetype = inferArchetype(meta.archetype, state.data);
			const summaryLine = summarizeSpaceData(state.data, archetype);
			const pendingConvergeCount = Array.isArray(state.data._pendingConverge) ? state.data._pendingConverge.length : 0;
			const summary: SpaceSummary = {
				...meta, ...(archetype ? { archetype } : {}), ...(summaryLine ? { summaryLine } : {}),
				...(pendingConvergeCount > 0 ? { pendingConvergeCount } : {}),
				stateRev: state.rev, stateUpdatedAt: state.updatedAt, htmlBytes: Number(stH.size), href: spaceHref(id),
			};
			cache.set(id, { sig, space: summary });
			spaces.push(cloneSummary(summary));
		} catch (err) {
			cache.delete(id);
			errors.push({ id, dir, reason: err instanceof Error ? err.message : "corrupt space" });
		}
	}
	for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
	spaces.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : a.updatedAt !== b.updatedAt ? b.updatedAt.localeCompare(a.updatedAt) : a.title.localeCompare(b.title, "ko")));
	updateWatchIndex(dataDir, spaces);
	return { spaces, errors };
}

export function inspectSpace(dataDir: string, id: string): SpaceInspection {
	if (!isValidId(id)) return { kind: "missing" };
	const dir = spaceDir(dataDir, id);
	if (!existsSync(dir)) return { kind: "missing" };
	try {
		if (!statSync(dir).isDirectory()) return { kind: "missing" };
	} catch (err) {
		void err;
		return { kind: "missing" };
	}
	try {
		const meta = parseMeta(parseJsonFile(join(dir, "space.json")), id);
		const state = parseState(parseJsonFile(join(dir, "state.json")));
		const html = readFileSync(join(dir, "index.html"), "utf8");
		return { kind: "ok", detail: { meta, state, html, href: spaceHref(id) } };
	} catch (err) {
		return { kind: "corrupt", reason: err instanceof Error ? err.message : "corrupt space" };
	}
}

export function getSpace(dataDir: string, id: string): SpaceDetail | undefined {
	const res = inspectSpace(dataDir, id);
	return res.kind === "ok" ? res.detail : undefined;
}

export function getSpaceState(dataDir: string, id: string): SpaceState | undefined {
	if (!isValidId(id)) return undefined;
	const dir = spaceDir(dataDir, id);
	if (!existsSync(dir)) return undefined;
	try {
		parseMeta(parseJsonFile(join(dir, "space.json")), id);
		return parseState(parseJsonFile(join(dir, "state.json")));
	} catch (err) {
		void err;
		return undefined;
	}
}

export function createSpace(
	dataDir: string,
	input: {
		id?: string;
		title: string;
		description?: string;
		icon?: string;
		archetype?: SpaceArchetype;
		html: string;
		state?: Record<string, unknown>;
		pinned?: boolean;
		refresh?: SpaceRefresh;
		sourceCanvas?: string;
		actor?: string;
	},
): SpaceDetail {
	const title = validateTitle(input.title);
	const description = validateDescription(input.description);
	const icon = validateIcon(input.icon);
	const archetype = validateArchetype(input.archetype);
	const html = validateHtml(input.html);
	const stateData = validateStateData(input.state ?? {});
	const refresh = validateRefresh(input.refresh);
	const sourceCanvas = validateSourceCanvas(input.sourceCanvas);
	const actor = validateActor(input.actor);
	const root = spacesRoot(dataDir);
	let id: string;
	if (input.id !== undefined && input.id !== "") {
		id = validateId(input.id);
		if (existsSync(spaceDir(dataDir, id))) throw new SpaceError("같은 ID의 스페이스가 이미 있어요", 409);
	} else {
		id = slugifySpaceId(title, new Set<string>(existsSync(root) ? readdirSync(root) : []));
	}
	const now = new Date().toISOString();
	const inferred = inferArchetype(archetype, stateData);
	const meta: SpaceMeta = {
		id,
		title,
		...(description ? { description } : {}),
		...(icon ? { icon } : {}),
		...(inferred ? { archetype: inferred } : {}),
		pinned: Boolean(input.pinned),
		uiRev: 1,
		createdAt: now,
		updatedAt: now,
		...(refresh ? { refresh } : {}),
		...(sourceCanvas ? { sourceCanvas } : {}),
	};
	const state: SpaceState = { rev: 1, updatedAt: now, updatedBy: actor, data: stateData };
	mkdirSync(root, { recursive: true });
	const dir = spaceDir(dataDir, id);
	const stageDir = join(root, `.tmp-${id}-${process.pid}-${++stageSeq}-${randomBytes(2).toString("hex")}`);
	mkdirSync(stageDir, { recursive: true });
	try {
		writeAtomic(join(stageDir, "space.json"), JSON.stringify(meta, null, 2));
		writeAtomic(join(stageDir, "index.html"), html);
		writeAtomic(join(stageDir, "state.json"), JSON.stringify(state, null, 2));
		if (existsSync(dir)) throw new SpaceError("같은 ID의 스페이스가 이미 있어요", 409);
		renameSync(stageDir, dir);
	} catch (err) {
		rmSync(stageDir, { recursive: true, force: true });
		throw err;
	}
	invalidateSpaceIndex(dataDir);
	return { meta, state, html, href: spaceHref(id) };
}

export function updateSpace(
	dataDir: string,
	id: string,
	patch: {
		title?: string;
		description?: string | null;
		icon?: string | null;
		pinned?: boolean;
		html?: string;
		refresh?: SpaceRefresh | null;
		actor?: string;
		reason?: string;
	},
): SpaceDetail {
	const current = getSpace(dataDir, id);
	if (!current) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const nextMeta: SpaceMeta = { ...current.meta };
	if (patch.title !== undefined) nextMeta.title = validateTitle(patch.title);
	if (patch.description === null) delete nextMeta.description;
	else if (patch.description !== undefined) {
		const desc = validateDescription(patch.description);
		if (desc) nextMeta.description = desc;
		else delete nextMeta.description;
	}
	if (patch.icon === null) delete nextMeta.icon;
	else if (patch.icon !== undefined) {
		const icon = validateIcon(patch.icon);
		if (icon) nextMeta.icon = icon;
		else delete nextMeta.icon;
	}
	if (patch.pinned !== undefined) nextMeta.pinned = Boolean(patch.pinned);
	if (patch.refresh === null) delete nextMeta.refresh;
	else if (patch.refresh !== undefined) {
		const refresh = validateRefresh(patch.refresh);
		if (refresh) nextMeta.refresh = refresh;
		else delete nextMeta.refresh;
	}
	let nextHtml = current.html;
	const dir = spaceDir(dataDir, id);
	if (patch.html !== undefined) {
		const validatedHtml = validateHtml(patch.html);
		if (validatedHtml !== current.html) {
			writeSnapshot(dir, current, patch.reason?.trim() || "update");
			nextMeta.uiRev = current.meta.uiRev + 1;
			nextHtml = validatedHtml;
			writeAtomic(join(dir, "index.html"), nextHtml);
		}
	}
	nextMeta.updatedAt = new Date().toISOString();
	writeAtomic(join(dir, "space.json"), JSON.stringify(nextMeta, null, 2));
	invalidateSpaceIndex(dataDir);
	return { meta: nextMeta, state: current.state, html: nextHtml, href: spaceHref(id) };
}

function readUndoStack(dir: string): StoredUndoEntry[] {
	const filePath = join(dir, STATE_UNDO_FILE);
	if (!existsSync(filePath)) return [];
	try {
		const raw = parseJsonFile(filePath);
		return Array.isArray(raw) ? raw.filter((e): e is StoredUndoEntry => isPlainObject(e) && isPlainObject(e.data) && typeof e.rev === "number" && typeof e.at === "string" && typeof e.actor === "string") : [];
	} catch (err) { console.warn("space undo stack read failed:", err instanceof Error ? err.message : String(err)); return []; }
}

function pushUndoSnapshot(dir: string, prevState: SpaceState): void {
	const stack = readUndoStack(dir);
	stack.push({ rev: prevState.rev, at: prevState.updatedAt, actor: prevState.updatedBy, data: prevState.data });
	writeAtomic(join(dir, STATE_UNDO_FILE), JSON.stringify(stack.slice(-SPACE_UNDO_MAX)));
}

export function canUndoSpaceState(dataDir: string, id: string): boolean {
	if (!isValidId(id)) return false;
	const dir = spaceDir(dataDir, id);
	return existsSync(dir) && readUndoStack(dir).length > 0;
}

export function patchSpaceState(dataDir: string, id: string, input: SpaceStatePatch): SpaceState {
	const current = getSpace(dataDir, id);
	if (!current) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	if (input.baseRev !== undefined) {
		if (typeof input.baseRev !== "number" || !Number.isInteger(input.baseRev)) throw new SpaceError("baseRev 값이 올바르지 않아요", 400);
		if (input.baseRev !== current.state.rev) throw new SpaceConflictError(current.state);
	}
	let working: Record<string, unknown>;
	if (input.replace !== undefined) {
		working = validateStateData(input.replace);
	} else {
		const merged: Record<string, unknown> = { ...current.state.data };
		for (const [label, src] of [["patch", input.patch], ["set", input.set]] as const) {
			if (src === undefined) continue;
			if (!isPlainObject(src)) throw new SpaceError(`${label}는 객체여야 해요`, 400);
			assertSafeValue(src);
			for (const [k, v] of Object.entries(src)) merged[k] = v;
		}
		if (input.unset !== undefined) {
			if (!Array.isArray(input.unset)) throw new SpaceError("unset은 문자열 배열이어야 해요", 400);
			for (const key of input.unset) {
				if (typeof key !== "string" || PROTO_KEYS.has(key)) throw new SpaceError("허용되지 않는 상태 키예요", 400);
				delete merged[key];
			}
		}
		working = merged;
	}
	if (input.appendItem !== undefined || input.upsertItem !== undefined || input.removeItem !== undefined || input.toggleItem !== undefined) {
		working = applySpaceItemOps(working, input, assertSafeValue, PROTO_KEYS, (msg, status) => {
			throw new SpaceError(msg, status);
		}).data;
	}
	const nextData = validateStateData(working);
	const prevSerialized = JSON.stringify(current.state.data);
	const nextSerialized = JSON.stringify(nextData);
	if (prevSerialized === nextSerialized) return current.state;
	const now = new Date().toISOString();
	const nextState: SpaceState = { rev: current.state.rev + 1, updatedAt: now, updatedBy: validateActor(input.actor), data: nextData };
	const dir = spaceDir(dataDir, id);
	pushUndoSnapshot(dir, current.state);
	writeAtomic(join(dir, "state.json"), JSON.stringify(nextState));
	writeAtomic(join(dir, "space.json"), JSON.stringify({ ...current.meta, updatedAt: now }, null, 2));
	invalidateSpaceIndex(dataDir);
	return nextState;
}

export function undoSpaceState(dataDir: string, id: string, actor?: string): { state: SpaceState; canUndo: boolean } {
	const current = getSpace(dataDir, id);
	if (!current) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const dir = spaceDir(dataDir, id);
	const stack = readUndoStack(dir);
	const entry = stack.pop();
	if (!entry) throw new SpaceError("되돌릴 이전 상태가 없어요", 409);
	const nextData = validateStateData(entry.data);
	const now = new Date().toISOString();
	const nextState: SpaceState = { rev: current.state.rev + 1, updatedAt: now, updatedBy: validateActor(actor), data: nextData };
	writeAtomic(join(dir, STATE_UNDO_FILE), JSON.stringify(stack, null, 2));
	writeAtomic(join(dir, "state.json"), JSON.stringify(nextState, null, 2));
	writeAtomic(join(dir, "space.json"), JSON.stringify({ ...current.meta, updatedAt: now }, null, 2));
	invalidateSpaceIndex(dataDir);
	return { state: nextState, canUndo: stack.length > 0 };
}

export function listSpaceHistory(dataDir: string, id: string): SpaceSnapshot[] {
	if (!isValidId(id)) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const dir = spaceDir(dataDir, id);
	if (!existsSync(dir)) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const histDir = join(dir, "history");
	if (!existsSync(histDir)) return [];
	const items: SpaceSnapshot[] = [];
	for (const file of readdirSync(histDir)) {
		if (!file.endsWith(".json")) continue;
		try {
			const parsed = parseJsonFile(join(histDir, file));
			if (!isPlainObject(parsed)) continue;
			if (typeof parsed.id !== "string" || typeof parsed.at !== "string" || typeof parsed.reason !== "string") continue;
			if (typeof parsed.uiRev !== "number" || typeof parsed.stateRev !== "number") continue;
			items.push({ id: parsed.id, at: parsed.at, reason: parsed.reason, uiRev: parsed.uiRev, stateRev: parsed.stateRev });
		} catch (err) {
			void err;
		}
	}
	items.sort((a, b) => (b.at !== a.at ? b.at.localeCompare(a.at) : b.id.localeCompare(a.id)));
	return items;
}

function parseSnapshotMeta(rawMeta: unknown, id: string, fallback: SpaceMeta): SpaceMeta {
	if (!isPlainObject(rawMeta)) return fallback;
	const next: SpaceMeta = { ...fallback, id };
	if (typeof rawMeta.title === "string" && rawMeta.title.trim()) next.title = rawMeta.title.trim().slice(0, 60);
	if (typeof rawMeta.description === "string" && rawMeta.description.trim()) next.description = rawMeta.description.trim().slice(0, 200);
	else delete next.description;
	if (typeof rawMeta.icon === "string" && ICON_RE.test(rawMeta.icon.trim())) next.icon = rawMeta.icon.trim();
	else delete next.icon;
	if (typeof rawMeta.archetype === "string" && ARCHETYPE_NAMES.has(rawMeta.archetype)) next.archetype = rawMeta.archetype as SpaceArchetype;
	return next;
}

export function rollbackSpace(dataDir: string, id: string, snapId: string, actor?: string): SpaceDetail {
	if (typeof snapId !== "string" || !SNAP_ID_RE.test(snapId)) throw new SpaceError("스냅샷 ID가 올바르지 않아요", 400);
	if (!isValidId(id)) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const dir = spaceDir(dataDir, id);
	if (!existsSync(dir)) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const snapPath = join(dir, "history", `${snapId}.json`);
	if (!existsSync(snapPath)) throw new SpaceError("스냅샷을 찾지 못했어요", 404);
	const inspected = inspectSpace(dataDir, id);
	const current = inspected.kind === "ok" ? inspected.detail : undefined;
	const now = new Date().toISOString();
	let snap: StoredSnapshot;
	try {
		const raw = parseJsonFile(snapPath);
		if (!isPlainObject(raw) || typeof raw.html !== "string" || !isPlainObject(raw.state)) throw new Error("invalid snapshot");
		const state = parseState(raw.state);
		const baseMeta: SpaceMeta = current?.meta ?? { id, title: id, pinned: false, uiRev: Math.max(1, Number(raw.uiRev ?? 1)), createdAt: now, updatedAt: now };
		snap = {
			id: snapId,
			at: String(raw.at ?? ""),
			reason: String(raw.reason ?? ""),
			uiRev: Number(raw.uiRev ?? 1),
			stateRev: state.rev,
			meta: parseSnapshotMeta(raw.meta, id, baseMeta),
			html: validateHtml(raw.html),
			state,
		};
	} catch (err) {
		if (err instanceof SpaceError) throw err;
		throw new SpaceError("스냅샷 파일이 손상되어 복원할 수 없어요", 400);
	}
	if (current) writeSnapshot(dir, current, "before-rollback");
	const nextMeta: SpaceMeta = { ...snap.meta, uiRev: (current?.meta.uiRev ?? snap.uiRev) + 1, updatedAt: now };
	const nextState: SpaceState = { rev: (current?.state.rev ?? snap.stateRev) + 1, updatedAt: now, updatedBy: validateActor(actor), data: validateStateData(snap.state.data) };
	writeAtomic(join(dir, "index.html"), snap.html);
	writeAtomic(join(dir, "state.json"), JSON.stringify(nextState, null, 2));
	writeAtomic(join(dir, "space.json"), JSON.stringify(nextMeta, null, 2));
	invalidateSpaceIndex(dataDir);
	return { meta: nextMeta, state: nextState, html: snap.html, href: spaceHref(id) };
}

export function removeSpace(dataDir: string, id: string): { removed: string; kept: string; removedName: string } | undefined {
	if (!isValidId(id)) return undefined;
	const src = spaceDir(dataDir, id);
	if (!existsSync(src)) return undefined;
	try {
		if (!statSync(src).isDirectory()) return undefined;
	} catch (err) {
		void err;
		return undefined;
	}
	const removedRoot = join(dataDir, SPACES_REMOVED_DIR);
	mkdirSync(removedRoot, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	let dest = join(removedRoot, `${stamp}-${id}`);
	if (existsSync(dest)) dest = join(removedRoot, `${stamp}-${randomBytes(2).toString("hex")}-${id}`);
	renameSync(src, dest);
	invalidateSpaceIndex(dataDir);
	return { removed: id, kept: dest, removedName: basename(dest) };
}

export function restoreRemovedSpace(dataDir: string, removedName: string): SpaceDetail {
	if (typeof removedName !== "string" || !REMOVED_NAME_RE.test(removedName) || removedName.includes("..")) {
		throw new SpaceError("복원 이름이 올바르지 않아요", 400);
	}
	const src = join(dataDir, SPACES_REMOVED_DIR, removedName);
	if (!existsSync(src)) throw new SpaceError("복원할 삭제된 스페이스를 찾지 못했어요", 404);
	try {
		if (!statSync(src).isDirectory()) throw new SpaceError("복원할 삭제된 스페이스를 찾지 못했어요", 404);
	} catch (err) {
		if (err instanceof SpaceError) throw err;
		throw new SpaceError("복원할 삭제된 스페이스를 찾지 못했어요", 404);
	}
	let id = "";
	try {
		const raw = parseJsonFile(join(src, "space.json"));
		if (isPlainObject(raw) && typeof raw.id === "string") id = raw.id;
	} catch (err) {
		void err;
	}
	id = validateId(id);
	const root = spacesRoot(dataDir);
	mkdirSync(root, { recursive: true });
	const dest = spaceDir(dataDir, id);
	if (existsSync(dest)) throw new SpaceError("같은 ID의 스페이스가 이미 있어요", 409);
	renameSync(src, dest);
	invalidateSpaceIndex(dataDir);
	const restored = getSpace(dataDir, id);
	if (!restored) throw new SpaceError("복원된 스페이스를 읽지 못했어요", 500);
	return restored;
}
