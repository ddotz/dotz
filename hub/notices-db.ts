import { Database, type Statement } from "bun:sqlite";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeAtomic } from "./atomic.ts";
import { readJsonOrQuarantine } from "./config.ts";
import { restored } from "./notices-schedule.ts";
import type { Notice } from "./notices-types.ts";
import { chmodDbFiles, isSqliteCorruption, quarantineCorruptDb } from "./pending-db.ts";
import { dropClaim } from "./tone.ts";

const SCHEMA_VER = "1";
const META_SCHEMA_VER = "schema_ver";
const META_JSON_SIG = "imported_json_sig";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS notices(
	id TEXT PRIMARY KEY,
	seq INTEGER NOT NULL,
	key TEXT,
	kind TEXT NOT NULL,
	tone TEXT NOT NULL,
	updated TEXT NOT NULL,
	read INTEGER NOT NULL,
	dismissed INTEGER NOT NULL,
	decision_state TEXT,
	open TEXT NOT NULL,
	src TEXT,
	watch TEXT,
	json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notices_seq ON notices(seq);
CREATE INDEX IF NOT EXISTS idx_notices_updated ON notices(updated DESC);
CREATE INDEX IF NOT EXISTS idx_notices_key ON notices(key);
CREATE INDEX IF NOT EXISTS idx_notices_unread ON notices(read, dismissed, kind);
`;

type UpsertArgs = [string, number, string | null, string, string, string, number, number, string | null, string, string | null, string | null, string];

type Handle = {
	db: Database;
	dbPath: string;
	getMeta: Statement<{ v: string }, [string]>;
	setMeta: Statement<unknown, [string, string]>;
	delMeta: Statement<unknown, [string]>;
	selectAll: Statement<{ json: string; read: number }, []>;
	upsert: Statement<unknown, UpsertArgs>;
	markReadOnly: Statement<unknown, [number, string]>;
	markReadJson: Statement<unknown, [number, string, string]>;
	deleteById: Statement<unknown, [string]>;
	clearAll: Statement<unknown, []>;
	beginImm: Statement<unknown, []>;
	commit: Statement<unknown, []>;
	rollback: Statement<unknown, []>;
};

export type NoticeIndexState = {
	byId: Map<string, Notice>;
	byKey: Map<string, Notice>;
	seqById: Map<string, number>;
	lastJsonById: Map<string, string>;
	nextSeq: number;
};

export type NoticeReadUpdate = { id: string; read: boolean; json?: string };

const handles = new Map<string, Handle>();
const stripHold = (k: string, v: unknown) => (k === "hold" ? undefined : v);

export const noticesDbPath = (noticesJsonPath: string): string => join(dirname(resolve(noticesJsonPath)), "notices.db");

export const serializeNotice = (n: Notice): string =>
	n.decision && "hold" in n.decision ? JSON.stringify(n, stripHold) : JSON.stringify(n);

function jsonFileSig(jsonPath: string): string | undefined {
	if (!existsSync(jsonPath)) return undefined;
	const st = statSync(jsonPath);
	return `${st.mtimeMs}:${st.size}`;
}

function normalizeNotices(parsed: unknown): Notice[] {
	if (!Array.isArray(parsed)) return [];
	const out: Notice[] = [];
	for (const raw of parsed) {
		if (!raw || typeof raw !== "object") continue;
		const n = raw as Notice;
		if (typeof n.id !== "string" || typeof n.text !== "string") continue;
		out.push({ ...n, text: restored({ ...n, text: dropClaim(n.text) }) });
	}
	return out;
}

function runTx<T>(h: Handle, fn: () => T): T {
	h.beginImm.run();
	try {
		const res = fn();
		h.commit.run();
		return res;
	} catch (err) {
		h.rollback.run();
		throw err;
	}
}

function initHandle(jsonPath: string, dbPath: string): Handle {
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { create: true });
		chmodDbFiles(dbPath);
		db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
		db.exec(SCHEMA);
		const h: Handle = {
			db,
			dbPath,
			getMeta: db.prepare<{ v: string }, [string]>("SELECT v FROM meta WHERE k = ?"),
			setMeta: db.prepare<unknown, [string, string]>("INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)"),
			delMeta: db.prepare<unknown, [string]>("DELETE FROM meta WHERE k = ?"),
			selectAll: db.prepare<{ json: string; read: number }, []>("SELECT json, read FROM notices ORDER BY seq ASC"),
			upsert: db.prepare<unknown, UpsertArgs>(
				"INSERT INTO notices(id, seq, key, kind, tone, updated, read, dismissed, decision_state, open, src, watch, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET seq=excluded.seq, key=excluded.key, kind=excluded.kind, tone=excluded.tone, updated=excluded.updated, read=excluded.read, dismissed=excluded.dismissed, decision_state=excluded.decision_state, open=excluded.open, src=excluded.src, watch=excluded.watch, json=excluded.json",
			),
			markReadOnly: db.prepare<unknown, [number, string]>("UPDATE notices SET read = ? WHERE id = ?"),
			markReadJson: db.prepare<unknown, [number, string, string]>("UPDATE notices SET read = ?, json = ? WHERE id = ?"),
			deleteById: db.prepare<unknown, [string]>("DELETE FROM notices WHERE id = ?"),
			clearAll: db.prepare<unknown, []>("DELETE FROM notices"),
			beginImm: db.prepare<unknown, []>("BEGIN IMMEDIATE"),
			commit: db.prepare<unknown, []>("COMMIT"),
			rollback: db.prepare<unknown, []>("ROLLBACK"),
		};
		if (h.getMeta.get(META_SCHEMA_VER)?.v !== SCHEMA_VER) h.setMeta.run(META_SCHEMA_VER, SCHEMA_VER);
		chmodDbFiles(dbPath);
		handles.set(jsonPath, h);
		return h;
	} catch (err) {
		if (db) {
			try { db.close(); } catch (closeErr) { void closeErr; }
		}
		throw err;
	}
}

function openHandle(jsonPath: string): Handle {
	const dbPath = noticesDbPath(jsonPath);
	const dir = dirname(dbPath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	try {
		return initHandle(jsonPath, dbPath);
	} catch (err) {
		if (!isSqliteCorruption(err)) throw err;
		quarantineCorruptDb(dbPath);
		return initHandle(jsonPath, dbPath);
	}
}

function getHandle(noticesJsonPath: string): Handle {
	const key = resolve(noticesJsonPath);
	return handles.get(key) ?? openHandle(key);
}

function runUpsert(h: Handle, notice: Notice, seq: number, json: string): void {
	h.upsert.run(
		notice.id,
		seq,
		notice.key ?? null,
		notice.kind,
		notice.tone ?? "",
		notice.updated ?? notice.ts ?? "",
		notice.read ? 1 : 0,
		notice.dismissed ? 1 : 0,
		notice.decision?.state ?? null,
		notice.open ?? "",
		notice.src ?? null,
		notice.watch ?? null,
		json,
	);
}

function loadNoticesAttempt(jsonPath: string, allowRetry: boolean): Notice[] {
	const dbPath = noticesDbPath(jsonPath);
	const jsonExists = existsSync(jsonPath);
	const dbExists = existsSync(dbPath);
	if (!dbExists && handles.has(jsonPath)) closeNoticesDb(jsonPath);
	if (!jsonExists && !dbExists) return [];
	try {
		if (jsonExists) {
			const sig = jsonFileSig(jsonPath)!;
			const existingSig = dbExists ? getHandle(jsonPath).getMeta.get(META_JSON_SIG)?.v : undefined;
			if (!dbExists || existingSig !== sig) {
				const parsed = readJsonOrQuarantine<unknown>(jsonPath, () => [], { keepGood: false });
				if (!existsSync(jsonPath)) {
					if (dbExists) {
						const h = getHandle(jsonPath);
						runTx(h, () => {
							h.clearAll.run();
							h.delMeta.run(META_JSON_SIG);
						});
					}
					return [];
				}
				const list = normalizeNotices(parsed);
				const h = getHandle(jsonPath);
				runTx(h, () => {
					h.clearAll.run();
					for (let seq = 0; seq < list.length; seq++) {
						const n = list[seq]!;
						runUpsert(h, n, seq, serializeNotice(n));
					}
					h.setMeta.run(META_JSON_SIG, sig);
				});
				chmodDbFiles(dbPath);
				return list;
			}
		}
		const h = getHandle(jsonPath);
		const rows = h.selectAll.all();
		const out: Notice[] = [];
		for (const row of rows) {
			const n = JSON.parse(row.json) as Notice;
			if (!n || typeof n.id !== "string" || typeof n.text !== "string") continue;
			n.read = row.read === 1;
			n.text = restored({ ...n, text: dropClaim(n.text) });
			out.push(n);
		}
		return out;
	} catch (err) {
		if (!allowRetry || !isSqliteCorruption(err)) throw err;
		closeNoticesDb(jsonPath);
		quarantineCorruptDb(dbPath);
		return loadNoticesAttempt(jsonPath, false);
	}
}

export function openAndLoadNotices(noticesJsonPath: string): Notice[] {
	return loadNoticesAttempt(resolve(noticesJsonPath), true);
}

export function upsertRow(noticesJsonPath: string, notice: Notice, seq: number, preSerialized?: string): string {
	const json = preSerialized ?? serializeNotice(notice);
	runUpsert(getHandle(noticesJsonPath), notice, seq, json);
	return json;
}

export function upsertMany(noticesJsonPath: string, rows: readonly { notice: Notice; seq: number; json?: string }[]): void {
	if (!rows.length) return;
	const h = getHandle(noticesJsonPath);
	if (rows.length === 1) {
		const r = rows[0]!;
		runUpsert(h, r.notice, r.seq, r.json ?? serializeNotice(r.notice));
		return;
	}
	runTx(h, () => {
		for (const r of rows) runUpsert(h, r.notice, r.seq, r.json ?? serializeNotice(r.notice));
	});
}

export function markReadIds(noticesJsonPath: string, updates: readonly NoticeReadUpdate[]): void {
	if (!updates.length) return;
	const h = getHandle(noticesJsonPath);
	const apply = (u: NoticeReadUpdate) => {
		const r = u.read ? 1 : 0;
		if (u.json !== undefined) h.markReadJson.run(r, u.json, u.id);
		else h.markReadOnly.run(r, u.id);
	};
	if (updates.length === 1) {
		apply(updates[0]!);
		return;
	}
	runTx(h, () => {
		for (const u of updates) apply(u);
	});
}

export function deleteIds(noticesJsonPath: string, ids: readonly string[]): void {
	if (!ids.length) return;
	const h = getHandle(noticesJsonPath);
	if (ids.length === 1) {
		h.deleteById.run(ids[0]!);
		return;
	}
	runTx(h, () => {
		for (const id of ids) h.deleteById.run(id);
	});
}

export function replaceAll(noticesJsonPath: string, items: readonly Notice[]): Map<string, string> {
	const h = getHandle(noticesJsonPath);
	const jsons = new Map<string, string>();
	runTx(h, () => {
		h.clearAll.run();
		for (let seq = 0; seq < items.length; seq++) {
			const n = items[seq]!;
			const json = serializeNotice(n);
			runUpsert(h, n, seq, json);
			jsons.set(n.id, json);
		}
	});
	return jsons;
}

export function createIndexState(items: readonly Notice[]): NoticeIndexState {
	const byId = new Map<string, Notice>(), byKey = new Map<string, Notice>(), seqById = new Map<string, number>(), lastJsonById = new Map<string, string>();
	for (let seq = 0; seq < items.length; seq++) {
		const n = items[seq]!;
		byId.set(n.id, n);
		if (n.key && !byKey.has(n.key)) byKey.set(n.key, n);
		seqById.set(n.id, seq);
		lastJsonById.set(n.id, serializeNotice(n));
	}
	return { byId, byKey, seqById, lastJsonById, nextSeq: items.length };
}

export function indexAdd(state: NoticeIndexState, n: Notice): number {
	const seq = state.seqById.get(n.id) ?? state.nextSeq++;
	state.seqById.set(n.id, seq);
	state.byId.set(n.id, n);
	if (n.key && !state.byKey.has(n.key)) state.byKey.set(n.key, n);
	return seq;
}

export function indexSetKey(state: NoticeIndexState, n: Notice, nextKey: string | undefined): void {
	if (n.key && state.byKey.get(n.key) === n) state.byKey.delete(n.key);
	if (nextKey) {
		n.key = nextKey;
		if (!state.byKey.has(nextKey)) state.byKey.set(nextKey, n);
	} else {
		delete n.key;
	}
}

export function indexDrop(state: NoticeIndexState, ids: readonly string[]): void {
	for (const id of ids) {
		const old = state.byId.get(id);
		if (old?.key && state.byKey.get(old.key) === old) state.byKey.delete(old.key);
		state.byId.delete(id);
		state.seqById.delete(id);
		state.lastJsonById.delete(id);
	}
}

export function syncNotices(noticesJsonPath: string, items: readonly Notice[], state: NoticeIndexState): boolean {
	const seen = new Set<string>();
	const dirty: { notice: Notice; seq: number; json: string }[] = [];
	for (const n of items) {
		seen.add(n.id);
		let seq = state.seqById.get(n.id);
		if (seq === undefined) {
			seq = state.nextSeq++;
			state.seqById.set(n.id, seq);
			state.byId.set(n.id, n);
			if (n.key && !state.byKey.has(n.key)) state.byKey.set(n.key, n);
		}
		const json = serializeNotice(n);
		if (state.lastJsonById.get(n.id) !== json) {
			state.lastJsonById.set(n.id, json);
			dirty.push({ notice: n, seq, json });
		}
	}
	const removed: string[] = [];
	for (const id of state.seqById.keys()) {
		if (!seen.has(id)) removed.push(id);
	}
	if (removed.length) {
		indexDrop(state, removed);
		deleteIds(noticesJsonPath, removed);
	}
	if (dirty.length) upsertMany(noticesJsonPath, dirty);
	return removed.length > 0 || dirty.length > 0;
}

export type NoticeSync = {
	readonly byId: Map<string, Notice>;
	readonly byKey: Map<string, Notice>;
	add(item: Notice): void;
	setKey(item: Notice, nextKey: string | undefined): void;
	drop(dropped: ReadonlySet<Notice>, replaying: boolean): void;
	dropMissing(prev: readonly Notice[], kept: readonly Notice[], replaying: boolean): void;
	row(item: Notice): void;
	rows(list: readonly Notice[]): void;
	markRead(hit: readonly Notice[], needsHandled: (n: Notice) => boolean): void;
	all(): void;
	save(changed?: readonly Notice[]): void;
	flush(force?: boolean): void;
	reset(): void;
};

export function createNoticesSync(noticesJsonPath: string, initial: readonly Notice[], getItems: () => readonly Notice[], opts?: { ephemeral?: boolean; onError?: (err: unknown) => void }): NoticeSync {
	let state = createIndexState(initial);
	let jsonDirty = false;
	const api: NoticeSync = {
		get byId() { return state.byId; },
		get byKey() { return state.byKey; },
		add(item) { indexAdd(state, item); },
		setKey(item, nextKey) { indexSetKey(state, item, nextKey); },
		drop(dropped, replaying) {
			const ids = [...dropped].map(n => n.id);
			indexDrop(state, ids);
			if (!replaying && ids.length) {
				deleteIds(noticesJsonPath, ids);
				jsonDirty = true;
			}
		},
		dropMissing(prev, kept, replaying) {
			const keptSet = new Set(kept), ids = prev.filter(n => !keptSet.has(n)).map(n => n.id);
			indexDrop(state, ids);
			if (!replaying && ids.length) {
				deleteIds(noticesJsonPath, ids);
				jsonDirty = true;
			}
		},
		row(item) {
			const seq = indexAdd(state, item);
			state.lastJsonById.set(item.id, upsertRow(noticesJsonPath, item, seq));
			jsonDirty = true;
		},
		rows(list) {
			if (!list.length) return;
			const rows = list.map(n => {
				const seq = indexAdd(state, n), json = serializeNotice(n);
				state.lastJsonById.set(n.id, json);
				return { notice: n, seq, json };
			});
			upsertMany(noticesJsonPath, rows);
			jsonDirty = true;
		},
		markRead(hit, needsHandled) {
			const updates: NoticeReadUpdate[] = [];
			for (const i of hit) {
				const setHandled = needsHandled(i);
				if (setHandled) i.handled = null;
				i.read = true;
				if (setHandled) {
					const json = serializeNotice(i);
					state.lastJsonById.set(i.id, json);
					updates.push({ id: i.id, read: true, json });
				} else {
					state.lastJsonById.delete(i.id);
					updates.push({ id: i.id, read: true });
				}
			}
			markReadIds(noticesJsonPath, updates);
			jsonDirty = true;
		},
		all() {
			const list = getItems();
			state = createIndexState(list);
			state.lastJsonById = replaceAll(noticesJsonPath, list);
			jsonDirty = true;
		},
		save(changed) {
			if (changed) {
				api.rows(changed);
				return;
			}
			if (syncNotices(noticesJsonPath, getItems(), state)) jsonDirty = true;
		},
		flush(force = false) {
			if (!jsonDirty && !force) return;
			exportJsonSnapshot(noticesJsonPath, getItems());
			jsonDirty = false;
		},
		reset() {
			const list = getItems();
			state = createIndexState(list);
			state.lastJsonById = replaceAll(noticesJsonPath, list);
			exportJsonSnapshot(noticesJsonPath, list);
			jsonDirty = false;
			closeNoticesDb(noticesJsonPath);
		},
	};
	if (!opts?.ephemeral) {
		process.prependListener("exit", () => {
			try {
				if (jsonDirty) api.flush();
			} catch (err) {
				opts?.onError?.(err);
			}
			closeNoticesDb(noticesJsonPath);
		});
	}
	return api;
}

export function exportJsonSnapshot(noticesJsonPath: string, items: readonly Notice[]): void {
	const jsonPath = resolve(noticesJsonPath);
	const hasHold = items.some(i => i.decision !== undefined && "hold" in i.decision);
	const body = hasHold ? `${JSON.stringify(items, stripHold, 1)}\n` : `${JSON.stringify(items, null, 1)}\n`;
	writeAtomic(jsonPath, body);
	const dbPath = noticesDbPath(jsonPath);
	if (handles.has(jsonPath) || existsSync(dbPath)) {
		const h = getHandle(jsonPath);
		h.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
		const sig = jsonFileSig(jsonPath);
		if (sig) h.setMeta.run(META_JSON_SIG, sig);
	}
}

function finalizeHandle(h: Handle): void {
	for (const s of [h.getMeta, h.setMeta, h.delMeta, h.selectAll, h.upsert, h.markReadOnly, h.markReadJson, h.deleteById, h.clearAll, h.beginImm, h.commit, h.rollback]) {
		try { s.finalize(); } catch (err) { void err; }
	}
	try { h.db.close(); } catch (err) { void err; }
}

export function closeNoticesDb(noticesJsonPath?: string): void {
	if (noticesJsonPath !== undefined) {
		const key = resolve(noticesJsonPath);
		const h = handles.get(key);
		if (!h) return;
		handles.delete(key);
		finalizeHandle(h);
		return;
	}
	for (const h of handles.values()) finalizeHandle(h);
	handles.clear();
}

process.on("exit", () => closeNoticesDb());
