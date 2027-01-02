import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { broadcastEphemeral, onStateBroadcast, recentEvents, recentSeq, subscriberCount } from "./events.ts";
import { limitWaits } from "./limitwait.ts";
import { countOpenPendingThreads } from "./net-a2a.ts";
import { countPendingInContacts } from "./net-contacts.ts";
import { shownEvent } from "./owner-text.ts";
import { openMonitor, readTodo } from "./todo.ts";

export type StateSlice =
	| "orchestrator"
	| "lanes"
	| "runs"
	| "capacity"
	| "schedules"
	| "auth"
	| "notices_unread"
	| "networkPending"
	| "work"
	| "convs"
	| "waitlist"
	| "desk"
	| "terminals"
	| "discord"
	| "channels";

const ALL_SLICES: readonly StateSlice[] = [
	"discord",
	"channels",
	"orchestrator",
	"terminals",
	"lanes",
	"runs",
	"capacity",
	"schedules",
	"auth",
	"notices_unread",
	"networkPending",
	"work",
	"convs",
	"waitlist",
	"desk",
];

const SHARED_CTX_SLICES = new Set<StateSlice>(["lanes", "runs", "work", "convs", "waitlist"]);
const DISK_CACHE_MAX = 256;
const LIMIT_CACHE_MAX = 4;

export type StateDeltaEvent = {
	kind: "state_delta";
	ver: number;
	prev: number;
	patch: Record<string, unknown>;
	work_now: number;
};

export type StateProjectionDeps = {
	dataDir: string;
	staticFields: () => Record<string, unknown>;
	sharedContext: () => unknown;
	slices: Record<StateSlice, (ctx?: unknown) => unknown>;
	scalarSig: () => string;
	watchedPaths: () => string[];
	recentEvents?: (limit: number) => unknown[];
	recentSeq?: () => number;
	broadcastDelta?: (event: StateDeltaEvent) => void;
	hasSubscribers?: () => boolean;
	now?: () => number;
	subscribeBroadcast?: (fn: (event: Record<string, unknown>, slices: readonly string[]) => void) => () => void;
};

export type StateProjection = {
	version(): number;
	etag(limit?: number): string;
	markStateDirty(slices?: readonly StateSlice[], opts?: { force?: boolean }): void;
	bumpStateVersion(patch?: Record<string, unknown>): number;
	flush(): StateDeltaEvent | null;
	handleRequest(req: Request, url: URL): Response;
	resetForTest(): void;
	dispose(): void;
};

type StampEntry<T> = { stamp: string; value: T };

const limitWaitsCache = new Map<string, StampEntry<ReturnType<typeof limitWaits>>>();
const networkPendingCache = new Map<string, StampEntry<number>>();
const todoDiskCache = new Map<string, StampEntry<ReturnType<typeof readTodo>>>();
const monitorDiskCache = new Map<string, StampEntry<string | undefined>>();

const stringifyVal = (v: unknown): string => JSON.stringify(v) ?? "undefined";

export function readFileStamp(file: string): string {
	try {
		const st = statSync(file);
		return `${st.ino}:${st.mtimeMs}:${st.size}`;
	} catch (e) {
		return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "error";
	}
}

function putStampCache<T>(cache: Map<string, StampEntry<T>>, key: string, stamp: string, value: T): T {
	cache.delete(key);
	if (cache.size >= DISK_CACHE_MAX) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, { stamp, value });
	return value;
}

export function cachedLimitWaits(file: string): ReturnType<typeof limitWaits> {
	const key = resolve(file);
	const stamp = readFileStamp(key);
	const hit = limitWaitsCache.get(key);
	if (hit && hit.stamp === stamp) return hit.value;
	if (stamp === "missing") return putStampCache(limitWaitsCache, key, stamp, []);
	return putStampCache(limitWaitsCache, key, stamp, limitWaits(key));
}

export function cachedNetworkPending(dataDir: string): number {
	const key = resolve(dataDir);
	const netDir = join(key, "network");
	const dirStamp = readFileStamp(netDir);
	if (dirStamp === "missing") {
		const hit = networkPendingCache.get(key);
		if (hit && hit.stamp === "missing") return hit.value;
		return putStampCache(networkPendingCache, key, "missing", 0);
	}
	const contactsStamp = readFileStamp(join(netDir, "contacts.json"));
	const threadsStamp = readFileStamp(join(netDir, "threads"));
	const stamp = `${dirStamp}|${contactsStamp}|${threadsStamp}`;
	const hit = networkPendingCache.get(key);
	if (hit && hit.stamp === stamp) return hit.value;
	const total = countPendingInContacts(key) + countOpenPendingThreads(key);
	return putStampCache(networkPendingCache, key, stamp, total);
}

export function cachedReadTodo(file: string | undefined): ReturnType<typeof readTodo> {
	if (!file) return { phases: [] };
	const key = resolve(file);
	const stamp = readFileStamp(key);
	const hit = todoDiskCache.get(key);
	if (hit && hit.stamp === stamp) return hit.value;
	if (stamp === "missing") return putStampCache(todoDiskCache, key, stamp, { phases: [] });
	return putStampCache(todoDiskCache, key, stamp, readTodo(key));
}

export function cachedOpenMonitor(file: string | undefined): string | undefined {
	if (!file) return undefined;
	const key = resolve(file);
	const stamp = readFileStamp(key);
	const hit = monitorDiskCache.get(key);
	if (hit && hit.stamp === stamp) return hit.value;
	if (stamp === "missing") return putStampCache(monitorDiskCache, key, stamp, undefined);
	return putStampCache(monitorDiskCache, key, stamp, openMonitor(key));
}

export function resetStateDiskCachesForTest(dataDir?: string): void {
	if (!dataDir) {
		limitWaitsCache.clear();
		networkPendingCache.clear();
		todoDiskCache.clear();
		monitorDiskCache.clear();
		return;
	}
	const prefix = resolve(dataDir);
	for (const cache of [limitWaitsCache, networkPendingCache, todoDiskCache, monitorDiskCache] as const) {
		for (const k of cache.keys()) if (k === prefix || k.startsWith(`${prefix}/`) || k.startsWith(`${prefix}\\`)) cache.delete(k);
	}
}

export function routeStateSlices(method: string, pathname: string): readonly StateSlice[] | null {
	if (method === "GET" || method === "HEAD") return null;
	if (pathname === "/api/attach") return ["terminals"];
	if (pathname === "/api/auth" || pathname.startsWith("/api/auth/")) return ["auth", "runs"];
	if (pathname.startsWith("/api/desk/")) return ["desk"];
	if (pathname === "/api/target") return ["orchestrator", "lanes", "runs", "convs"];
	if (pathname.startsWith("/api/workers/")) return ["work", "runs", "waitlist", "convs"];
	if (pathname === "/api/schedules" || pathname.startsWith("/api/schedules/")) return ["schedules"];
	if (pathname.startsWith("/api/orchestrator/")) return ["orchestrator", "runs", "convs"];
	if (pathname === "/api/lanes" || pathname.startsWith("/api/lanes/")) return ["lanes", "capacity", "runs", "waitlist"];
	if (pathname.startsWith("/api/models") || pathname.startsWith("/api/fallbacks") || pathname.startsWith("/api/apikeys") || pathname.startsWith("/api/settings")) {
		return ["orchestrator", "lanes"];
	}
	return null;
}

export type HubScalarInput = {
	orch: { status: string; activeModel: string; lastText: string; sessionFile: string; rateLimitedUntil: string; pauseKind: string; pauseCause?: string; pauseProvider?: string; stoppedBy: string; resuming: boolean; error?: { since?: string; text?: string }; ctx: { compaction: { state: string } } };
	lanes: Iterable<{ name: string; status: string; waiting?: string; pendingAsk?: { at?: string }; resuming?: boolean; lastText: string; sessionFile?: string; ctx: { compaction: { state: string } }; proc?: { awaitingAsync?: () => boolean } }>;
	convs: readonly { key: string; status: string; works: number; deferred: number; held: number }[];
	works: readonly { id: string; status: string; queued?: boolean; handled?: boolean }[];
	held: number;
	terminals: number;
	unread: number;
	auth: number;
	deferred: number;
	discordConnected: boolean;
	discordWork: number;
	desk?: { on?: boolean; running?: boolean; viewers?: unknown[] };
	webBuild: string;
};

export function hubScalarSig(i: HubScalarInput): string {
	let laneSig = "";
	for (const l of i.lanes) laneSig += `${l.name}:${l.status}:${l.waiting ?? ""}:${l.pendingAsk?.at ?? ""}:${l.resuming ? 1 : 0}:${l.lastText.length}:${l.sessionFile ?? ""}:${l.ctx.compaction.state}:${l.proc?.awaitingAsync?.() ? 1 : 0},`;
	let convSig = "";
	for (const c of i.convs) convSig += `${c.key}:${c.status}:${c.works}:${c.deferred}:${c.held},`;
	let workSig = "";
	for (const w of i.works) workSig += `${w.id}:${w.status}:${w.queued ? 1 : 0}:${w.handled ? 1 : 0},`;
	const o = i.orch;
	return `${o.status}|${o.activeModel}|${o.lastText.length}|${o.lastText.slice(0, 24)}|${o.sessionFile}|${o.rateLimitedUntil}|${o.pauseKind}|${o.pauseCause ?? ""}|${o.pauseProvider ?? ""}|${o.stoppedBy}|${o.resuming ? 1 : 0}|${o.error?.since ?? ""}|${o.error?.text ?? ""}|${o.ctx.compaction.state}|${i.held}|${i.terminals}|${i.unread}|${i.auth}|${i.deferred}|${i.discordConnected ? 1 : 0}|${i.discordWork}|${i.desk?.on ? 1 : 0}:${i.desk?.running ? 1 : 0}:${i.desk?.viewers?.length ?? 0}|${i.webBuild}|${laneSig}|${convSig}|${workSig}`;
}

export function hubWatchedPaths(dataDir: string, orchFile: string, lanes: Iterable<{ sessionFile?: string; status: string }>, convFiles: Iterable<string>): string[] {
	const netDir = join(dataDir, "network");
	const out = [join(dataDir, "state.json"), join(dataDir, "schedules.json"), netDir];
	if (readFileStamp(netDir) !== "missing") out.push(join(netDir, "contacts.json"), join(netDir, "threads"));
	if (orchFile) out.push(orchFile);
	for (const l of lanes) if (l.sessionFile && l.status !== "exited") out.push(l.sessionFile);
	for (const f of convFiles) if (f) out.push(f);
	return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function shallowObjDiff(prev: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> | null {
	const diff: Record<string, unknown> = {};
	let changed = false;
	for (const k of Object.keys(next)) {
		const nv = next[k];
		const pv = prev[k];
		if (nv === pv) continue;
		if (nv !== null && pv !== null && typeof nv === "object" && typeof pv === "object" && stringifyVal(nv) === stringifyVal(pv)) continue;
		diff[k] = nv === undefined ? null : nv;
		changed = true;
	}
	for (const k of Object.keys(prev)) {
		if ((!(k in next) || next[k] === undefined) && prev[k] !== undefined) {
			diff[k] = null;
			changed = true;
		}
	}
	return changed ? diff : null;
}

function diffLanes(prev: unknown, next: unknown): { changed: boolean; key?: "lanes" | "lanes_patch"; value?: unknown } {
	if (!Array.isArray(prev) || !Array.isArray(next)) {
		return stringifyVal(prev) === stringifyVal(next) ? { changed: false } : { changed: true, key: "lanes", value: next };
	}
	if (prev.length !== next.length) return { changed: true, key: "lanes", value: next };
	if (prev.length === 0) return { changed: false };
	const lanesPatch: Record<string, Record<string, unknown>> = {};
	let anyDiff = false;
	for (let i = 0; i < next.length; i++) {
		const a = prev[i];
		const b = next[i];
		if (!isPlainObject(a) || !isPlainObject(b) || typeof a.name !== "string" || a.name !== b.name) {
			return { changed: true, key: "lanes", value: next };
		}
		const d = shallowObjDiff(a, b);
		if (d) {
			lanesPatch[a.name] = d;
			anyDiff = true;
		}
	}
	if (!anyDiff) return { changed: false };
	return stringifyVal(lanesPatch).length < stringifyVal(next).length
		? { changed: true, key: "lanes_patch", value: lanesPatch }
		: { changed: true, key: "lanes", value: next };
}

function mergePatchObjects(base: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...base };
	for (const [k, v] of Object.entries(incoming)) {
		if ((k === "orchestrator" || k === "runs") && isPlainObject(out[k]) && isPlainObject(v)) {
			out[k] = { ...(out[k] as Record<string, unknown>), ...v };
		} else if (k === "lanes_patch" && isPlainObject(out[k]) && isPlainObject(v)) {
			const merged: Record<string, unknown> = { ...(out[k] as Record<string, unknown>) };
			for (const [lane, fields] of Object.entries(v)) {
				merged[lane] = isPlainObject(merged[lane]) && isPlainObject(fields) ? { ...(merged[lane] as Record<string, unknown>), ...fields } : fields;
			}
			out[k] = merged;
		} else {
			out[k] = v;
		}
	}
	return out;
}

function applyPatchToSnap(snap: Record<string, unknown>, sliceJson: Map<StateSlice, string>, patch: Record<string, unknown>): void {
	for (const [k, v] of Object.entries(patch)) {
		if (k === "orchestrator" && isPlainObject(v)) {
			const next = { ...(isPlainObject(snap.orchestrator) ? (snap.orchestrator as Record<string, unknown>) : {}), ...v };
			for (const fk of Object.keys(v)) if (v[fk] === null) delete next[fk];
			snap.orchestrator = next;
			sliceJson.set("orchestrator", stringifyVal(next));
		} else if (k === "runs" && isPlainObject(v)) {
			const next = { ...(isPlainObject(snap.runs) ? (snap.runs as Record<string, unknown>) : {}) };
			for (const [rk, rv] of Object.entries(v)) {
				if (rv === null) delete next[rk];
				else next[rk] = rv;
			}
			snap.runs = next;
			sliceJson.set("runs", stringifyVal(next));
		} else if (k === "lanes_patch" && isPlainObject(v) && Array.isArray(snap.lanes)) {
			const next = (snap.lanes as Record<string, unknown>[]).map(row => {
				const f = typeof row.name === "string" ? v[row.name] : undefined;
				if (!isPlainObject(f)) return row;
				const copy = { ...row, ...f };
				for (const fk of Object.keys(f)) if (f[fk] === null) delete copy[fk];
				return copy;
			});
			snap.lanes = next;
			sliceJson.set("lanes", stringifyVal(next));
		} else if (ALL_SLICES.includes(k as StateSlice)) {
			snap[k] = v;
			sliceJson.set(k as StateSlice, stringifyVal(v));
		}
	}
}

function computeSliceDiff(
	deps: StateProjectionDeps,
	snap: Record<string, unknown>,
	sliceJson: Map<StateSlice, string>,
	slices: Iterable<StateSlice>,
): Record<string, unknown> {
	const list = [...slices];
	const ctx = list.some(s => SHARED_CTX_SLICES.has(s)) ? deps.sharedContext() : undefined;
	const patch: Record<string, unknown> = {};
	for (const slice of list) {
		const nextVal = deps.slices[slice](ctx);
		if (slice === "orchestrator" && isPlainObject(snap.orchestrator) && isPlainObject(nextVal)) {
			const d = shallowObjDiff(snap.orchestrator, nextVal);
			if (d) {
				snap.orchestrator = nextVal;
				sliceJson.set("orchestrator", stringifyVal(nextVal));
				patch.orchestrator = d;
			}
		} else if (slice === "runs" && isPlainObject(snap.runs) && isPlainObject(nextVal)) {
			const d = shallowObjDiff(snap.runs, nextVal);
			if (d) {
				snap.runs = nextVal;
				sliceJson.set("runs", stringifyVal(nextVal));
				patch.runs = d;
			}
		} else if (slice === "lanes" && "lanes" in snap) {
			const ld = diffLanes(snap.lanes, nextVal);
			if (ld.changed && ld.key) {
				snap.lanes = nextVal;
				sliceJson.set("lanes", stringifyVal(nextVal));
				patch[ld.key] = ld.value;
			}
		} else {
			const nextStr = stringifyVal(nextVal);
			if (nextStr !== sliceJson.get(slice)) {
				snap[slice] = nextVal;
				sliceJson.set(slice, nextStr);
				patch[slice] = nextVal === undefined ? null : nextVal;
			}
		}
	}
	return patch;
}

function etagMatches(inm: string | null, etag: string): boolean {
	if (!inm) return false;
	const strong = etag.startsWith("W/") ? etag.slice(2) : etag;
	for (const raw of inm.split(",")) {
		const t = raw.trim();
		if (t === "*" || t === etag || t === strong || (t.startsWith("W/") && t.slice(2) === strong)) return true;
	}
	return false;
}

function shallowStaticEqual(a: Record<string, unknown> | null, b: Record<string, unknown>): boolean {
	if (!a) return false;
	const ak = Object.keys(a);
	const bk = Object.keys(b);
	if (ak.length !== bk.length) return false;
	for (const k of ak) {
		const av = a[k];
		const bv = b[k];
		if (av === bv) continue;
		if (av !== null && bv !== null && typeof av === "object" && typeof bv === "object" && stringifyVal(av) === stringifyVal(bv)) continue;
		return false;
	}
	return true;
}

function parseLimit(raw: string | null): number {
	if (raw === null || raw.trim() === "") return 100;
	const n = Number(raw);
	if (!Number.isFinite(n)) return 100;
	return n <= 0 ? 0 : Math.floor(n);
}

export function createStateProjection(deps: StateProjectionDeps): StateProjection {
	const getRecent = deps.recentEvents ?? ((limit: number) => recentEvents(limit).map(shownEvent));
	const getRecentSeq = deps.recentSeq ?? recentSeq;
	const sendDelta = deps.broadcastDelta ?? ((ev: StateDeltaEvent) => broadcastEphemeral(ev));
	const hasSubs = deps.hasSubscribers ?? (() => subscriberCount() > 0);
	const nowFn = deps.now ?? Date.now;
	const subBroadcast = deps.subscribeBroadcast ?? onStateBroadcast;

	let ver = 1;
	let lastEmittedVer = 1;
	let verBaseEventsSeq = getRecentSeq();
	let snap: Record<string, unknown> | null = null;
	const sliceJson = new Map<StateSlice, string>();
	let baseJson0: string | null = null;
	const limitCache = new Map<number, { ver: number; eventsSeq: number; baseJson: string; etag: string }>();
	const dirtySlices = new Set<StateSlice>();
	let pendingExplicitPatch: Record<string, unknown> | null = null;
	let forceBump = false;
	let flushQueued = false;
	let lastScalarSig = "";
	let lastStatic: Record<string, unknown> | null = null;
	const watchedDisk = new Map<string, string>();
	let disposed = false;

	const captureWatchedDisk = (): void => {
		watchedDisk.clear();
		for (const p of deps.watchedPaths()) if (p) watchedDisk.set(p, readFileStamp(p));
	};

	const diskStampsChanged = (): boolean => {
		for (const [p, prev] of watchedDisk) if (readFileStamp(p) !== prev) return true;
		return false;
	};

	const clearEncodedCaches = (): void => {
		baseJson0 = null;
		limitCache.clear();
	};

	const advanceVersion = (): number => {
		const prev = lastEmittedVer;
		ver++;
		verBaseEventsSeq = getRecentSeq();
		lastEmittedVer = ver;
		clearEncodedCaches();
		return prev;
	};

	const buildFullSnap = (): Record<string, unknown> => {
		const ctx = deps.sharedContext();
		const next: Record<string, unknown> = {};
		sliceJson.clear();
		for (const slice of ALL_SLICES) {
			const val = deps.slices[slice](ctx);
			next[slice] = val;
			sliceJson.set(slice, stringifyVal(val));
		}
		snap = next;
		lastScalarSig = deps.scalarSig();
		lastStatic = { ...deps.staticFields() };
		captureWatchedDisk();
		return next;
	};

	const scheduleFlush = (): void => {
		if (flushQueued || disposed) return;
		flushQueued = true;
		queueMicrotask(() => {
			if (!disposed && flushQueued) flush();
		});
	};

	const markStateDirty = (slices?: readonly StateSlice[], opts?: { force?: boolean }): void => {
		if (disposed) return;
		for (const s of slices && slices.length ? slices : ALL_SLICES) dirtySlices.add(s);
		if (opts?.force) forceBump = true;
		scheduleFlush();
	};

	const bumpStateVersion = (patch?: Record<string, unknown>): number => {
		ver++;
		verBaseEventsSeq = getRecentSeq();
		clearEncodedCaches();
		if (patch && Object.keys(patch).length > 0) {
			if (snap) applyPatchToSnap(snap, sliceJson, patch);
			pendingExplicitPatch = pendingExplicitPatch ? mergePatchObjects(pendingExplicitPatch, patch) : { ...patch };
			scheduleFlush();
		} else {
			lastEmittedVer = ver;
		}
		return ver;
	};

	const emitDelta = (prev: number, patch: Record<string, unknown>, forceSend = false): StateDeltaEvent | null => {
		if (ver <= prev || Object.keys(patch).length === 0) return null;
		const delta: StateDeltaEvent = { kind: "state_delta", ver, prev, patch, work_now: nowFn() };
		if (forceSend || hasSubs()) sendDelta(delta);
		return delta;
	};

	const flush = (): StateDeltaEvent | null => {
		flushQueued = false;
		const explicit = pendingExplicitPatch;
		pendingExplicitPatch = null;
		const dirty = new Set(dirtySlices);
		dirtySlices.clear();
		const forced = forceBump;
		forceBump = false;

		if (explicit) {
			const derived = dirty.size > 0 && snap ? computeSliceDiff(deps, snap, sliceJson, dirty) : {};
			const merged = Object.keys(derived).length > 0 ? mergePatchObjects(explicit, derived) : explicit;
			const prev = lastEmittedVer;
			lastEmittedVer = ver;
			if (snap) {
				lastScalarSig = deps.scalarSig();
				captureWatchedDisk();
			}
			return emitDelta(prev, merged);
		}
		if (dirty.size === 0 && !forced) return null;
		if (snap === null) {
			if (!hasSubs()) {
				advanceVersion();
				return null;
			}
			const built = buildFullSnap();
			const patch: Record<string, unknown> = {};
			for (const s of dirty) patch[s] = built[s];
			const prev = advanceVersion();
			return emitDelta(prev, patch, true);
		}
		const patch = computeSliceDiff(deps, snap, sliceJson, dirty);
		lastScalarSig = deps.scalarSig();
		captureWatchedDisk();
		if (Object.keys(patch).length === 0 && !forced) return null;
		const prev = advanceVersion();
		return emitDelta(prev, patch);
	};

	const syncExternalChanges = (): void => {
		if (snap === null) return;
		const nextScalar = deps.scalarSig();
		const nextStatic = deps.staticFields();
		const staticChanged = !shallowStaticEqual(lastStatic, nextStatic);
		if (!staticChanged && nextScalar === lastScalarSig && !diskStampsChanged()) return;
		const patch = computeSliceDiff(deps, snap, sliceJson, ALL_SLICES);
		lastScalarSig = nextScalar;
		lastStatic = { ...nextStatic };
		captureWatchedDisk();
		if (staticChanged || Object.keys(patch).length > 0) advanceVersion();
	};

	const etagOf = (limit = 0): string => {
		const lim = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
		if (lim <= 0) return `W/"v${ver}"`;
		const evDelta = getRecentSeq() - verBaseEventsSeq;
		return evDelta === 0 ? `W/"v${ver}-${lim}"` : `W/"v${ver}-${lim}.${evDelta}"`;
	};

	const encodeState = (limit: number): { baseJson: string; etag: string } => {
		if (snap === null) buildFullSnap();
		const tag = etagOf(limit);
		if (limit <= 0) {
			if (!baseJson0) baseJson0 = JSON.stringify({ ...deps.staticFields(), ...snap, events: [] });
			return { baseJson: baseJson0, etag: tag };
		}
		const seqNow = getRecentSeq();
		const hit = limitCache.get(limit);
		if (hit && hit.ver === ver && hit.eventsSeq === seqNow) return { baseJson: hit.baseJson, etag: hit.etag };
		const baseJson = JSON.stringify({ ...deps.staticFields(), ...snap, events: getRecent(limit) });
		limitCache.delete(limit);
		if (limitCache.size >= LIMIT_CACHE_MAX) {
			const oldest = limitCache.keys().next().value;
			if (oldest !== undefined) limitCache.delete(oldest);
		}
		limitCache.set(limit, { ver, eventsSeq: seqNow, baseJson, etag: tag });
		return { baseJson, etag: tag };
	};

	const handleRequest = (req: Request, url: URL): Response => {
		if (flushQueued) flush();
		syncExternalChanges();
		const limit = parseLimit(url.searchParams.get("limit"));
		const tag = etagOf(limit);
		if (snap !== null && etagMatches(req.headers.get("if-none-match"), tag)) {
			return new Response(null, { status: 304, headers: { ETag: tag, "X-State-Version": String(ver), "Cache-Control": "no-cache" } });
		}
		const { baseJson, etag } = encodeState(limit);
		return new Response(`${baseJson.slice(0, -1)},"work_now":${nowFn()}}`, {
			status: 200,
			headers: { "Content-Type": "application/json", ETag: etag, "X-State-Version": String(ver), "Cache-Control": "no-cache" },
		});
	};

	const unsub = subBroadcast((event, slices) => {
		const valid = slices.filter((s): s is StateSlice => ALL_SLICES.includes(s as StateSlice));
		if (valid.length) markStateDirty(valid, { force: event.kind === "status" });
	});

	const resetForTest = (): void => {
		ver = 1;
		lastEmittedVer = 1;
		verBaseEventsSeq = getRecentSeq();
		snap = null;
		sliceJson.clear();
		clearEncodedCaches();
		dirtySlices.clear();
		pendingExplicitPatch = null;
		forceBump = false;
		flushQueued = false;
		lastScalarSig = "";
		lastStatic = null;
		watchedDisk.clear();
		resetStateDiskCachesForTest(deps.dataDir);
	};

	return {
		version: () => ver,
		etag: etagOf,
		markStateDirty,
		bumpStateVersion,
		flush,
		handleRequest,
		resetForTest,
		dispose: () => {
			disposed = true;
			unsub();
		},
	};
}
