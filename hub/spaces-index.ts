import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { join, resolve } from "node:path";
import type { SpaceArchetype } from "./spaces-archetypes.ts";
import type { SpaceMeta, SpaceRefresh, SpaceState, SpaceSummary } from "./spaces.ts";

export const SPACES_DIR = "spaces";
export const SPACE_ROUTE_ROOT = "/spaces";
export const SPACE_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const RESERVED_SPACE_IDS = new Set([
	"new", "from-canvas", "from-report", "smart-create", "undo", "spaces", "space", "history", "state",
	"archetypes", "context", "proactive", "sharing", "share", "activity",
	"rollback", "assets", "restore", "verify", "fetch",
]);

export const ARCHETYPE_NAMES = new Set<string>(["tracker", "planner", "compare", "research", "dashboard", "report", "deck"]);

export const STOPWORDS = new Set([
	"그리고", "그래서", "그런데", "하지만", "그냥", "지금", "오늘", "내일", "어제", "이번", "저번", "여기", "거기", "저기",
	"이거", "그거", "저거", "이것", "그것", "저것", "좀", "해줘", "해주세요", "해줘요", "알려줘", "알려주세요", "보여줘",
	"확인해", "확인", "부탁", "다시", "한번", "있어", "있나요", "없어", "어때", "어떻게", "무엇", "what", "when", "where",
	"which", "with", "from", "that", "this", "have", "please", "about", "into", "your", "just", "also", "then", "than",
]);

const FTS_GENERIC_WORDS = new Set([
	"일정", "확인", "정리", "수정", "작업", "문제", "부분", "기능", "관련", "내용", "진행", "요청", "테스트", "상태",
	"메일", "채팅", "시간", "파일", "결과", "필요", "가능", "정도", "사용", "처리", "변경", "추가", "삭제", "생성",
	"예정", "체크", "확인해줘", "알려줘", "정리해줘", "수정해줘", "보여줘", "해줘",
	"check", "update", "status", "summary", "plan", "mail", "email", "list", "test", "file", "time", "work",
	"issue", "fix", "task", "note", "for", "the", "and",
]);

const PROACTIVE_GENERIC_EXTRA = new Set([
	"비교", "예산", "계약", "메시지", "스페이스", "계획", "조사", "할일", "문의", "답장", "회신", "예약", "견적",
	"검토", "준비", "완료", "업데이트", "초안", "발송", "연락", "안내", "메모", "목록", "리스트", "최종", "대조",
	"compare", "budget", "schedule", "contract", "request", "message", "space", "research", "todo", "memo",
	"draft", "reply", "quote", "booking", "reservation", "inquiry", "pending", "waiting", "confirm", "send",
]);

const FTS_WORDS = /([\uAC00-\uD7A3\u4E00-\u9FFF\u3040-\u30FF]+)|((?:(?![\uAC00-\uD7A3\u4E00-\u9FFF\u3040-\u30FF])[\p{L}\p{N}])+)/gu;
const FTS_LONG_SUFFIX = /^([\uAC00-\uD7A3]{2,}?)(에서는|으로는|이라도|이나마|해주세요|해줘요|할까요|할게요|해볼까|해봐요|이랑|에서|으로|부터|까지|처럼|만큼|보다|하고|한테|에게|인지|인가|해줘|할래|할게|하는|했어|했다|됐어|인가요|인데요|거든요|잖아요|네요|해요)$/;
const FTS_SHORT_SUFFIX = /^([\uAC00-\uD7A3]{2,}?)(은|는|이|가|을|를|의|에|도|만|로|와|과)$/;

export interface FtsConcept {
	readonly primary: string;
	readonly forms: readonly string[];
}

export interface SpaceTokens {
	readonly titleTokens: ReadonlySet<string>;
	readonly descTokens: ReadonlySet<string>;
}

export interface SpaceLoadError {
	readonly id: string;
	readonly dir: string;
	readonly reason: string;
}

export interface SpaceIndexView {
	readonly byId: ReadonlyMap<string, SpaceSummary>;
	readonly list: readonly SpaceSummary[];
	readonly byWatch: ReadonlyMap<string, readonly SpaceSummary[]>;
	readonly tokens: ReadonlyMap<string, SpaceTokens>;
	readonly errors: readonly SpaceLoadError[];
}

export function extractFtsConcepts(text: string): FtsConcept[] {
	const seen = new Set<string>();
	const out: FtsConcept[] = [];
	for (const m of text.toLowerCase().matchAll(FTS_WORDS)) {
		const cjk = m[1];
		if (cjk === undefined) {
			const w = m[2] ?? "";
			if (w.length < 2 || w.length > 40 || STOPWORDS.has(w) || FTS_GENERIC_WORDS.has(w) || seen.has(w)) continue;
			seen.add(w);
			out.push({ primary: w, forms: [w] });
			continue;
		}
		if (cjk.length < 2 || STOPWORDS.has(cjk) || FTS_GENERIC_WORDS.has(cjk)) continue;
		let primary = cjk;
		let forms: string[] = [cjk];
		const lm = FTS_LONG_SUFFIX.exec(cjk);
		if (lm) {
			const base = lm[1]!;
			if (STOPWORDS.has(base) || FTS_GENERIC_WORDS.has(base)) continue;
			primary = base;
			forms = [base, cjk];
		} else {
			const sm = FTS_SHORT_SUFFIX.exec(cjk);
			if (sm) {
				const base = sm[1]!;
				if (STOPWORDS.has(base) || FTS_GENERIC_WORDS.has(base)) continue;
				primary = base;
				forms = [base, cjk];
			}
		}
		if (seen.has(primary)) continue;
		seen.add(primary);
		out.push({ primary, forms });
	}
	return out;
}

export const specificTopicTokens = (text: string): string[] =>
	extractFtsConcepts(text).map(c => c.primary).filter(w => !PROACTIVE_GENERIC_EXTRA.has(w));

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const parseJsonFile = (filePath: string): unknown => JSON.parse(readFileSync(filePath, "utf8"));
const spaceHref = (id: string): string => `${SPACE_ROUTE_ROOT}/${id}`;

export const isValidSpaceId = (id: string): boolean => SPACE_ID_RE.test(id) && !RESERVED_SPACE_IDS.has(id);

export function inferSpaceArchetype(metaArch: SpaceArchetype | undefined, data: Record<string, unknown>): SpaceArchetype | undefined {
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

export function parseSpaceMeta(raw: unknown, expectedId: string): SpaceMeta {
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

export function parseSpaceState(raw: unknown): SpaceState {
	if (!isPlainObject(raw)) throw new Error("invalid state.json");
	if (typeof raw.rev !== "number" || !Number.isInteger(raw.rev) || raw.rev < 1) throw new Error("invalid rev");
	if (typeof raw.updatedAt !== "string" || typeof raw.updatedBy !== "string") throw new Error("invalid state metadata");
	if (!isPlainObject(raw.data)) throw new Error("invalid state data");
	return { rev: raw.rev, updatedAt: raw.updatedAt, updatedBy: raw.updatedBy, data: raw.data };
}

export function buildSpaceSummary(meta: SpaceMeta, state: SpaceState, htmlBytes: number): SpaceSummary {
	const archetype = inferSpaceArchetype(meta.archetype, state.data);
	const summaryLine = summarizeSpaceData(state.data, archetype);
	const pendingConvergeCount = Array.isArray(state.data._pendingConverge) ? state.data._pendingConverge.length : 0;
	return {
		...meta,
		...(archetype ? { archetype } : {}),
		...(summaryLine ? { summaryLine } : {}),
		...(pendingConvergeCount > 0 ? { pendingConvergeCount } : {}),
		stateRev: state.rev,
		stateUpdatedAt: state.updatedAt,
		htmlBytes,
		href: spaceHref(meta.id),
	};
}

export function compareSpaceSummary(a: SpaceSummary, b: SpaceSummary): number {
	return a.pinned !== b.pinned
		? (a.pinned ? -1 : 1)
		: a.updatedAt !== b.updatedAt
			? b.updatedAt.localeCompare(a.updatedAt)
			: a.title.localeCompare(b.title, "ko");
}

const cloneSummary = (sp: SpaceSummary): SpaceSummary => ({ ...sp, ...(sp.refresh ? { refresh: { ...sp.refresh } } : {}) });

const computeSpaceTokens = (sp: SpaceSummary): SpaceTokens => ({
	titleTokens: new Set(specificTopicTokens(`${sp.id.replace(/-/g, " ")} ${sp.title}`)),
	descTokens: new Set(specificTopicTokens(sp.description ?? "")),
});

function statRootSig(root: string): string {
	try {
		const st = statSync(root, { bigint: true });
		return st.isDirectory() ? `${st.ino}:${st.mtimeNs}:${st.size}:${st.nlink}` : "-";
	} catch (err) {
		void err;
		return "-";
	}
}

const rootInoOf = (sig: string): string => sig.slice(0, sig.indexOf(":"));

function statSpaceFiles(dir: string): { sig: string; htmlBytes: number } | undefined {
	try {
		const stM = statSync(join(dir, "space.json"), { bigint: true });
		const stS = statSync(join(dir, "state.json"), { bigint: true });
		const stH = statSync(join(dir, "index.html"), { bigint: true });
		if (!stH.isFile()) return undefined;
		return {
			sig: `${stM.ino}:${stM.mtimeNs}:${stM.size}|${stS.ino}:${stS.mtimeNs}:${stS.size}|${stH.ino}:${stH.mtimeNs}:${stH.size}`,
			htmlBytes: Number(stH.size),
		};
	} catch (err) {
		void err;
		return undefined;
	}
}

interface SpaceIndexEntry {
	readonly rootKey: string;
	readonly root: string;
	readonly byId: Map<string, SpaceSummary>;
	readonly list: SpaceSummary[];
	readonly byWatch: Map<string, SpaceSummary[]>;
	readonly tokens: Map<string, SpaceTokens>;
	readonly errors: Map<string, SpaceLoadError>;
	readonly errorList: SpaceLoadError[];
	readonly fileSigs: Map<string, string>;
	readonly dirtyIds: Set<string>;
	readonly view: SpaceIndexView;
	rootSig: string;
	dirtyAll: boolean;
	watcher: FSWatcher | null;
}

const MAX_INDEX_ENTRIES = 16;
const indices = new Map<string, SpaceIndexEntry>();
let exitHooked = false;

function closeWatcher(entry: SpaceIndexEntry): void {
	if (!entry.watcher) return;
	const w = entry.watcher;
	entry.watcher = null;
	try { w.close(); } catch (err) { void err; }
}

function syncErrorList(entry: SpaceIndexEntry): void {
	entry.errorList.length = 0;
	for (const err of entry.errors.values()) entry.errorList.push(err);
}

function removeFromWatchBucket(entry: SpaceIndexEntry, watchName: string, id: string): void {
	if (!watchName) return;
	const bucket = entry.byWatch.get(watchName);
	if (!bucket) return;
	const idx = bucket.findIndex(s => s.id === id);
	if (idx >= 0) bucket.splice(idx, 1);
	if (bucket.length === 0) entry.byWatch.delete(watchName);
}

function putInWatchBucket(entry: SpaceIndexEntry, watchName: string, summary: SpaceSummary, sortBucket: boolean): void {
	if (!watchName) return;
	let bucket = entry.byWatch.get(watchName);
	if (!bucket) {
		entry.byWatch.set(watchName, [summary]);
		return;
	}
	const idx = bucket.findIndex(s => s.id === summary.id);
	if (idx >= 0) bucket[idx] = summary;
	else bucket.push(summary);
	if (sortBucket && bucket.length > 1) bucket.sort(compareSpaceSummary);
}

function applyUpsert(entry: SpaceIndexEntry, summary: SpaceSummary, fileSig?: string): void {
	const id = summary.id;
	const prev = entry.byId.get(id);
	const sortChanged = !prev || prev.pinned !== summary.pinned || prev.updatedAt !== summary.updatedAt || prev.title !== summary.title;
	const tokenChanged = !prev || prev.title !== summary.title || prev.description !== summary.description;
	const prevWatch = prev?.refresh?.watch?.trim() ?? "";
	const nextWatch = summary.refresh?.watch?.trim() ?? "";
	entry.byId.set(id, summary);
	if (entry.errors.delete(id)) syncErrorList(entry);
	if (tokenChanged) entry.tokens.set(id, computeSpaceTokens(summary));
	if (fileSig !== undefined) entry.fileSigs.set(id, fileSig);
	else entry.fileSigs.delete(id);
	if (!prev) {
		entry.list.push(summary);
		if (entry.list.length > 1) entry.list.sort(compareSpaceSummary);
	} else {
		const idx = entry.list.findIndex(s => s.id === id);
		if (idx >= 0) entry.list[idx] = summary;
		else entry.list.push(summary);
		if (sortChanged && entry.list.length > 1) entry.list.sort(compareSpaceSummary);
	}
	if (prevWatch && prevWatch !== nextWatch) removeFromWatchBucket(entry, prevWatch, id);
	if (nextWatch) putInWatchBucket(entry, nextWatch, summary, sortChanged || prevWatch !== nextWatch);
}

function applyRemove(entry: SpaceIndexEntry, id: string): void {
	const prev = entry.byId.get(id);
	if (prev) {
		entry.byId.delete(id);
		entry.tokens.delete(id);
		const idx = entry.list.findIndex(s => s.id === id);
		if (idx >= 0) entry.list.splice(idx, 1);
		const prevWatch = prev.refresh?.watch?.trim() ?? "";
		if (prevWatch) removeFromWatchBucket(entry, prevWatch, id);
	}
	entry.fileSigs.delete(id);
	if (entry.errors.delete(id)) syncErrorList(entry);
}

function applyError(entry: SpaceIndexEntry, err: SpaceLoadError): void {
	applyRemove(entry, err.id);
	entry.errors.set(err.id, err);
	syncErrorList(entry);
}

function readSpaceEntryFromDisk(entry: SpaceIndexEntry, id: string): SpaceSummary | undefined {
	const dir = join(entry.root, id);
	if (!existsSync(dir)) {
		applyRemove(entry, id);
		return undefined;
	}
	try {
		if (!statSync(dir).isDirectory()) {
			applyRemove(entry, id);
			return undefined;
		}
	} catch (err) {
		void err;
		applyRemove(entry, id);
		return undefined;
	}
	if (!isValidSpaceId(id)) {
		applyError(entry, { id, dir, reason: "invalid space id" });
		return undefined;
	}
	const files = statSpaceFiles(dir);
	if (files && entry.fileSigs.get(id) === files.sig) {
		const hit = entry.byId.get(id);
		if (hit) return hit;
	}
	try {
		if (!files) {
			const stH = statSync(join(dir, "index.html"), { bigint: true });
			if (!stH.isFile()) throw new Error("missing index.html");
		}
		const meta = parseSpaceMeta(parseJsonFile(join(dir, "space.json")), id);
		const state = parseSpaceState(parseJsonFile(join(dir, "state.json")));
		const htmlBytes = files ? files.htmlBytes : Number(statSync(join(dir, "index.html"), { bigint: true }).size);
		const summary = buildSpaceSummary(meta, state, htmlBytes);
		applyUpsert(entry, summary, files?.sig);
		return summary;
	} catch (err) {
		applyError(entry, { id, dir, reason: err instanceof Error ? err.message : "corrupt space" });
		return undefined;
	}
}

function clearEntry(entry: SpaceIndexEntry): void {
	closeWatcher(entry);
	entry.byId.clear();
	entry.list.length = 0;
	entry.byWatch.clear();
	entry.tokens.clear();
	entry.errors.clear();
	entry.errorList.length = 0;
	entry.fileSigs.clear();
	entry.dirtyIds.clear();
	entry.dirtyAll = false;
	entry.rootSig = "-";
}

function attachWatcher(entry: SpaceIndexEntry): void {
	if (entry.watcher || entry.rootSig === "-") return;
	const onEvent = (_ev: string, filename: string | Buffer | null) => {
		const raw = typeof filename === "string" ? filename : filename ? filename.toString("utf8") : "";
		if (!raw) {
			entry.dirtyAll = true;
			return;
		}
		const top = raw.split(/[\\/]/)[0] ?? "";
		if (!top || top.startsWith(".tmp-")) return;
		const nextRootSig = statRootSig(entry.root);
		if (nextRootSig === "-") {
			clearEntry(entry);
			return;
		}
		readSpaceEntryFromDisk(entry, top);
		entry.rootSig = nextRootSig;
	};
	let w: FSWatcher | null = null;
	try {
		w = watch(entry.root, { persistent: false, recursive: true }, onEvent);
	} catch (err) {
		void err;
		try {
			w = watch(entry.root, { persistent: false }, onEvent);
		} catch (fallbackErr) {
			void fallbackErr;
			w = null;
		}
	}
	if (!w) return;
	w.unref?.();
	w.on("error", () => {
		closeWatcher(entry);
	});
	entry.watcher = w;
}

function fullHydrate(entry: SpaceIndexEntry, rootSig: string): void {
	if (rootSig === "-") {
		clearEntry(entry);
		return;
	}
	const seen = new Set<string>();
	let dirents: ReturnType<typeof readdirSync>;
	try {
		dirents = readdirSync(entry.root, { withFileTypes: true });
	} catch (err) {
		void err;
		clearEntry(entry);
		return;
	}
	for (const d of dirents) {
		if (!d.isDirectory() || d.name.startsWith(".tmp-")) continue;
		seen.add(d.name);
		readSpaceEntryFromDisk(entry, d.name);
	}
	for (const id of [...entry.byId.keys()]) if (!seen.has(id)) applyRemove(entry, id);
	for (const id of [...entry.errors.keys()]) if (!seen.has(id)) applyRemove(entry, id);
	entry.dirtyIds.clear();
	entry.dirtyAll = false;
	entry.rootSig = rootSig;
	attachWatcher(entry);
}

function reconcileRootDirs(entry: SpaceIndexEntry, rootSig: string): void {
	const diskIds = new Set<string>();
	let dirents: ReturnType<typeof readdirSync>;
	try {
		dirents = readdirSync(entry.root, { withFileTypes: true });
	} catch (err) {
		void err;
		clearEntry(entry);
		return;
	}
	for (const d of dirents) {
		if (!d.isDirectory() || d.name.startsWith(".tmp-")) continue;
		diskIds.add(d.name);
	}
	for (const id of [...entry.byId.keys()]) if (!diskIds.has(id)) applyRemove(entry, id);
	for (const id of [...entry.errors.keys()]) if (!diskIds.has(id)) applyRemove(entry, id);
	for (const id of diskIds) {
		if (!entry.byId.has(id)) readSpaceEntryFromDisk(entry, id);
	}
	entry.rootSig = rootSig;
	attachWatcher(entry);
}

function createEntry(dataDir: string): SpaceIndexEntry {
	const rootKey = resolve(dataDir);
	const byId = new Map<string, SpaceSummary>();
	const list: SpaceSummary[] = [];
	const byWatch = new Map<string, SpaceSummary[]>();
	const tokens = new Map<string, SpaceTokens>();
	const errors = new Map<string, SpaceLoadError>();
	const errorList: SpaceLoadError[] = [];
	const view: SpaceIndexView = { byId, list, byWatch, tokens, errors: errorList };
	return {
		rootKey,
		root: join(rootKey, SPACES_DIR),
		byId,
		list,
		byWatch,
		tokens,
		errors,
		errorList,
		fileSigs: new Map(),
		dirtyIds: new Set(),
		view,
		rootSig: "-",
		dirtyAll: false,
		watcher: null,
	};
}

function ensureEntry(dataDir: string): SpaceIndexEntry {
	const rootKey = resolve(dataDir);
	let entry = indices.get(rootKey);
	if (!entry) {
		if (!exitHooked) {
			exitHooked = true;
			process.on("exit", () => closeSpaceIndex());
		}
		if (indices.size >= MAX_INDEX_ENTRIES) {
			const oldest = indices.keys().next().value;
			if (oldest !== undefined) closeSpaceIndex(oldest);
		}
		entry = createEntry(rootKey);
		indices.set(rootKey, entry);
		fullHydrate(entry, statRootSig(entry.root));
		return entry;
	}
	const rootSig = statRootSig(entry.root);
	if (!entry.dirtyAll && entry.dirtyIds.size === 0 && rootSig === entry.rootSig) return entry;
	if (rootSig === "-") {
		clearEntry(entry);
		return entry;
	}
	if (entry.dirtyAll || entry.rootSig === "-") {
		fullHydrate(entry, rootSig);
		return entry;
	}
	if (rootSig !== entry.rootSig) {
		if (rootInoOf(entry.rootSig) !== rootInoOf(rootSig)) {
			closeWatcher(entry);
			fullHydrate(entry, rootSig);
		} else {
			reconcileRootDirs(entry, rootSig);
		}
	}
	if (entry.dirtyIds.size > 0) {
		const ids = [...entry.dirtyIds];
		entry.dirtyIds.clear();
		for (const id of ids) readSpaceEntryFromDisk(entry, id);
	}
	return entry;
}

export function getSpaceIndex(dataDir: string): SpaceIndexView {
	return ensureEntry(dataDir).view;
}

export function loadSpacesFromIndex(dataDir: string): { spaces: SpaceSummary[]; errors: SpaceLoadError[] } {
	const entry = ensureEntry(dataDir);
	return {
		spaces: entry.list.map(cloneSummary),
		errors: entry.errorList.map(e => ({ ...e })),
	};
}

export function watchSpacesFromIndex(dataDir: string, watchName: string): SpaceSummary[] {
	const target = watchName.trim();
	if (!target) return [];
	const bucket = ensureEntry(dataDir).byWatch.get(target);
	return bucket ? bucket.map(cloneSummary) : [];
}

export function upsertSpaceInIndex(dataDir: string, summary: SpaceSummary): void {
	const entry = indices.get(resolve(dataDir));
	if (!entry) return;
	const files = statSpaceFiles(join(entry.root, summary.id));
	applyUpsert(entry, cloneSummary(summary), files?.sig);
	entry.rootSig = statRootSig(entry.root);
	attachWatcher(entry);
}

export function removeSpaceFromIndex(dataDir: string, id: string): void {
	const entry = indices.get(resolve(dataDir));
	if (!entry) return;
	applyRemove(entry, id);
	entry.rootSig = statRootSig(entry.root);
}

export function syncSpaceFromDisk(dataDir: string, id: string): SpaceSummary | undefined {
	const entry = indices.get(resolve(dataDir));
	if (!entry) return undefined;
	const nextRootSig = statRootSig(entry.root);
	if (nextRootSig === "-") {
		clearEntry(entry);
		return undefined;
	}
	const updated = readSpaceEntryFromDisk(entry, id);
	entry.rootSig = nextRootSig;
	attachWatcher(entry);
	return updated ? cloneSummary(updated) : undefined;
}

export function invalidateSpaceIndex(dataDir: string): void {
	const entry = indices.get(resolve(dataDir));
	if (entry) entry.dirtyAll = true;
}

export function closeSpaceIndex(dataDir?: string): void {
	if (dataDir !== undefined) {
		const rootKey = resolve(dataDir);
		const entry = indices.get(rootKey);
		if (!entry) return;
		closeWatcher(entry);
		indices.delete(rootKey);
		return;
	}
	for (const entry of indices.values()) closeWatcher(entry);
	indices.clear();
}
