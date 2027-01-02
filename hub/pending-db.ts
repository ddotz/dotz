import { Database, type Statement } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeAtomic } from "./atomic.ts";
import type { Pending } from "./prompts-model.ts";
import type { LedgerEntry } from "./recall-parts.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pending_items(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS open_ledger(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);`;

const META_PENDING_SIG = "pending_json_sig";
const META_LEDGER_SIG = "ledger_json_sig";
const MAX_DB_HANDLES = 32;

interface StoredRow {
	seq: number;
	json: string;
}

interface PendingDbHandle {
	readonly dir: string;
	readonly dbPath: string;
	readonly db: Database;
	readonly upPending: Statement<unknown, [string, number, string]>;
	readonly delPending: Statement<unknown, [string]>;
	readonly allPending: Statement<{ id: string; seq: number; json: string }, []>;
	readonly upLedger: Statement<unknown, [string, number, string]>;
	readonly delLedger: Statement<unknown, [string]>;
	readonly allLedger: Statement<{ id: string; seq: number; json: string }, []>;
	readonly getMeta: Statement<{ v: string }, [string]>;
	readonly setMeta: Statement<unknown, [string, string]>;
	readonly delMeta: Statement<unknown, [string]>;
	readonly pendingRows: Map<string, StoredRow>;
	readonly ledgerRows: Map<string, StoredRow>;
	nextPendingSeq: number;
	nextLedgerSeq: number;
	pendingJsonSig: string | undefined;
	ledgerJsonSig: string | undefined;
	txDepth: number;
	txActive: boolean;
}

const handles = new Map<string, PendingDbHandle>();
let exitHooked = false;

export const pendingDbPath = (dataDir: string): string => join(resolve(dataDir), "pending.db");

function statFileSig(file: string): string | undefined {
	try {
		const st = statSync(file, { bigint: true });
		return st.isFile() ? `${st.ino}:${st.mtimeNs}:${st.size}` : undefined;
	} catch (err) {
		void err;
		return undefined;
	}
}

function basePendingId(item: Pending): string {
	if (item.handedId) return `h:${item.handedId}`;
	if (item.replyTo) return `r:${item.replyTo}`;
	if (item.run?.ids?.length) return `run:${item.run.sk}:${item.run.ids.join(",")}`;
	const digest = createHash("sha1").update(item.text).digest("hex").slice(0, 12);
	return `p:${item.target ?? ""}:${item.at ?? 0}:${digest}`;
}

export function pendingItemId(item: Pending, seen?: Set<string>): string {
	const base = basePendingId(item);
	if (!seen || !seen.has(base)) {
		seen?.add(base);
		return base;
	}
	let n = 2;
	while (seen.has(`${base}#${n}`)) n++;
	const unique = `${base}#${n}`;
	seen.add(unique);
	return unique;
}

function isLedgerEntry(v: unknown): v is LedgerEntry {
	return Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof (v as LedgerEntry).id === "string" && typeof (v as LedgerEntry).at === "number");
}

function parseRows<T>(rows: Map<string, StoredRow>, filter?: (v: unknown) => v is T): T[] {
	const ordered = [...rows.values()].sort((a, b) => a.seq - b.seq);
	const out: T[] = [];
	for (const r of ordered) {
		try {
			const parsed: unknown = JSON.parse(r.json);
			if (!filter || filter(parsed)) out.push(parsed as T);
		} catch (err) {
			void err;
		}
	}
	return out;
}

function reloadMemoryMaps(h: PendingDbHandle): void {
	h.pendingRows.clear();
	h.ledgerRows.clear();
	let maxP = 0;
	for (const r of h.allPending.all()) {
		h.pendingRows.set(r.id, { seq: r.seq, json: r.json });
		if (r.seq > maxP) maxP = r.seq;
	}
	h.nextPendingSeq = maxP;
	let maxL = 0;
	for (const r of h.allLedger.all()) {
		h.ledgerRows.set(r.id, { seq: r.seq, json: r.json });
		if (r.seq > maxL) maxL = r.seq;
	}
	h.nextLedgerSeq = maxL;
	h.pendingJsonSig = h.getMeta.get(META_PENDING_SIG)?.v;
	h.ledgerJsonSig = h.getMeta.get(META_LEDGER_SIG)?.v;
}

function ensureTx(h: PendingDbHandle): void {
	if (h.txDepth > 0 && !h.txActive) {
		h.db.exec("BEGIN IMMEDIATE");
		h.txActive = true;
	}
}

function runInHandleTx<T>(h: PendingDbHandle, fn: () => T): T {
	h.txDepth++;
	try {
		const res = fn();
		if (h.txDepth === 1 && h.txActive) {
			h.db.exec("COMMIT");
			h.txActive = false;
		}
		return res;
	} catch (err) {
		if (h.txDepth === 1 && h.txActive) {
			try { h.db.exec("ROLLBACK"); } catch (rbErr) { void rbErr; }
			h.txActive = false;
			reloadMemoryMaps(h);
		}
		throw err;
	} finally {
		h.txDepth--;
	}
}

function applyRowDiff(
	h: PendingDbHandle,
	rows: Map<string, StoredRow>,
	desired: { id: string; json: string }[],
	upStmt: Statement<unknown, [string, number, string]>,
	delStmt: Statement<unknown, [string]>,
	getNextSeq: () => number,
	setNextSeq: (n: number) => void,
): void {
	let preserveExistingSeq = true;
	let sawNew = false;
	let lastExistingSeq = -Infinity;
	for (const d of desired) {
		const prev = rows.get(d.id);
		if (prev) {
			if (sawNew || prev.seq <= lastExistingSeq) {
				preserveExistingSeq = false;
				break;
			}
			lastExistingSeq = prev.seq;
		} else {
			sawNew = true;
		}
	}

	const toUpsert: { id: string; seq: number; json: string }[] = [];
	const desiredIds = new Set<string>();
	let nextSeq = getNextSeq();
	if (preserveExistingSeq) {
		for (const d of desired) {
			desiredIds.add(d.id);
			const prev = rows.get(d.id);
			if (!prev) {
				nextSeq += 1;
				toUpsert.push({ id: d.id, seq: nextSeq, json: d.json });
			} else if (prev.json !== d.json) {
				toUpsert.push({ id: d.id, seq: prev.seq, json: d.json });
			}
		}
	} else {
		nextSeq = desired.length;
		for (let i = 0; i < desired.length; i++) {
			const d = desired[i]!;
			const seq = i + 1;
			desiredIds.add(d.id);
			const prev = rows.get(d.id);
			if (!prev || prev.seq !== seq || prev.json !== d.json) {
				toUpsert.push({ id: d.id, seq, json: d.json });
			}
		}
	}

	const toDelete: string[] = [];
	for (const id of rows.keys()) {
		if (!desiredIds.has(id)) toDelete.push(id);
	}

	const totalOps = toUpsert.length + toDelete.length;
	if (totalOps === 0) return;

	const execOps = () => {
		ensureTx(h);
		for (const u of toUpsert) {
			upStmt.run(u.id, u.seq, u.json);
			rows.set(u.id, { seq: u.seq, json: u.json });
		}
		for (const id of toDelete) {
			delStmt.run(id);
			rows.delete(id);
		}
		setNextSeq(nextSeq);
	};

	if (h.txDepth > 0 || totalOps === 1) {
		execOps();
	} else {
		runInHandleTx(h, execOps);
	}
}

function syncLegacyPendingIfNeeded(h: PendingDbHandle): void {
	const file = join(h.dir, "pending.json");
	const sig = statFileSig(file);
	if (!sig || sig === h.pendingJsonSig) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		void err;
		try { renameSync(file, `${file}.corrupt-${Date.now()}`); } catch (renErr) { void renErr; }
		h.delMeta.run(META_PENDING_SIG);
		h.pendingJsonSig = undefined;
		return;
	}
	const items: Pending[] = Array.isArray(parsed) ? (parsed as Pending[]) : [];
	const seen = new Set<string>();
	const desired = items.map(item => ({ id: pendingItemId(item, seen), json: JSON.stringify(item) }));
	runInHandleTx(h, () => {
		applyRowDiff(h, h.pendingRows, desired, h.upPending, h.delPending, () => h.nextPendingSeq, n => { h.nextPendingSeq = n; });
		ensureTx(h);
		h.setMeta.run(META_PENDING_SIG, sig);
		h.pendingJsonSig = sig;
	});
}

function syncLegacyLedgerIfNeeded(h: PendingDbHandle): boolean {
	const file = join(h.dir, "pending-ledger.json");
	const sig = statFileSig(file);
	if (!sig || sig === h.ledgerJsonSig) return true;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		void err;
		return false;
	}
	const entries = Array.isArray(parsed) ? parsed.filter(isLedgerEntry) : [];
	const desired = entries.map(entry => ({ id: entry.id, json: JSON.stringify(entry) }));
	runInHandleTx(h, () => {
		applyRowDiff(h, h.ledgerRows, desired, h.upLedger, h.delLedger, () => h.nextLedgerSeq, n => { h.nextLedgerSeq = n; });
		ensureTx(h);
		h.setMeta.run(META_LEDGER_SIG, sig);
		h.ledgerJsonSig = sig;
	});
	return true;
}

function finalizeHandle(h: PendingDbHandle): void {
	for (const s of [h.upPending, h.delPending, h.allPending, h.upLedger, h.delLedger, h.allLedger, h.getMeta, h.setMeta, h.delMeta]) {
		try { s.finalize(); } catch (err) { void err; }
	}
	try { h.db.close(); } catch (err) { void err; }
}

export function isSqliteCorruption(err: unknown): boolean {
	const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
	if (/^SQLITE_(?:CORRUPT|NOTADB|CANTOPEN_ISDIR|FORMAT)/i.test(code)) return true;
	const msg = err instanceof Error ? err.message : String(err);
	return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database|malformed/i.test(msg);
}

export function quarantineCorruptDb(dbPath: string): void {
	const stamp = Date.now();
	for (const suffix of ["", "-wal", "-shm"]) {
		const src = `${dbPath}${suffix}`;
		if (existsSync(src)) {
			try { renameSync(src, `${src}.corrupt-${stamp}`); } catch (err) { void err; }
		}
	}
}

export function chmodDbFiles(dbPath: string): void {
	for (const suffix of ["", "-wal", "-shm"]) {
		const p = `${dbPath}${suffix}`;
		if (existsSync(p)) {
			try { chmodSync(p, 0o600); } catch (err) { void err; }
		}
	}
}

function initPendingHandle(dir: string, dbPath: string): PendingDbHandle {
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { create: true });
		chmodDbFiles(dbPath);
		db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000");
		db.exec(SCHEMA);
		const h: PendingDbHandle = {
			dir,
			dbPath,
			db,
			upPending: db.prepare("INSERT OR REPLACE INTO pending_items(id, seq, json) VALUES (?, ?, ?)"),
			delPending: db.prepare("DELETE FROM pending_items WHERE id = ?"),
			allPending: db.prepare("SELECT id, seq, json FROM pending_items ORDER BY seq ASC, id ASC"),
			upLedger: db.prepare("INSERT OR REPLACE INTO open_ledger(id, seq, json) VALUES (?, ?, ?)"),
			delLedger: db.prepare("DELETE FROM open_ledger WHERE id = ?"),
			allLedger: db.prepare("SELECT id, seq, json FROM open_ledger ORDER BY seq ASC, id ASC"),
			getMeta: db.prepare("SELECT v FROM meta WHERE k = ?"),
			setMeta: db.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)"),
			delMeta: db.prepare("DELETE FROM meta WHERE k = ?"),
			pendingRows: new Map(),
			ledgerRows: new Map(),
			nextPendingSeq: 0,
			nextLedgerSeq: 0,
			pendingJsonSig: undefined,
			ledgerJsonSig: undefined,
			txDepth: 0,
			txActive: false,
		};
		reloadMemoryMaps(h);
		chmodDbFiles(dbPath);
		return h;
	} catch (err) {
		if (db) {
			try { db.close(); } catch (closeErr) { void closeErr; }
		}
		throw err;
	}
}

function openHandle(dataDir: string): PendingDbHandle {
	const dir = resolve(dataDir);
	const cached = handles.get(dir);
	if (cached) return cached;
	if (!exitHooked) {
		exitHooked = true;
		process.on("exit", () => closePendingDb());
	}
	if (handles.size >= MAX_DB_HANDLES) {
		const oldest = handles.keys().next().value;
		if (oldest !== undefined) closePendingDb(oldest);
	}
	mkdirSync(dir, { recursive: true });
	const dbPath = pendingDbPath(dir);
	let h: PendingDbHandle;
	try {
		h = initPendingHandle(dir, dbPath);
	} catch (err) {
		if (!isSqliteCorruption(err)) throw err;
		quarantineCorruptDb(dbPath);
		h = initPendingHandle(dir, dbPath);
	}
	handles.set(dir, h);
	syncLegacyPendingIfNeeded(h);
	syncLegacyLedgerIfNeeded(h);
	chmodDbFiles(dbPath);
	return h;
}

export function withPendingTx<T>(dataDir: string, fn: () => T): T {
	return runInHandleTx(openHandle(dataDir), fn);
}

export function upsertPending(dataDir: string, id: string, item: Pending, seq?: number): void {
	const h = openHandle(dataDir);
	const prev = h.pendingRows.get(id);
	const targetSeq = seq ?? prev?.seq ?? h.nextPendingSeq + 1;
	const json = JSON.stringify(item);
	if (prev && prev.seq === targetSeq && prev.json === json) return;
	ensureTx(h);
	h.upPending.run(id, targetSeq, json);
	h.pendingRows.set(id, { seq: targetSeq, json });
	if (targetSeq > h.nextPendingSeq) h.nextPendingSeq = targetSeq;
}

export function deletePending(dataDir: string, id: string): void {
	const h = openHandle(dataDir);
	if (!h.pendingRows.has(id)) return;
	ensureTx(h);
	h.delPending.run(id);
	h.pendingRows.delete(id);
}

export function replacePending(dataDir: string, items: readonly Pending[]): void {
	const h = openHandle(dataDir);
	const seen = new Set<string>();
	const desired = items.map(item => ({ id: pendingItemId(item, seen), json: JSON.stringify(item) }));
	applyRowDiff(h, h.pendingRows, desired, h.upPending, h.delPending, () => h.nextPendingSeq, n => { h.nextPendingSeq = n; });
}

export function loadPending(dataDir: string): Pending[] {
	const dir = resolve(dataDir);
	if (!handles.has(dir) && !existsSync(pendingDbPath(dir)) && !existsSync(join(dir, "pending.json"))) return [];
	const h = openHandle(dir);
	syncLegacyPendingIfNeeded(h);
	return parseRows<Pending>(h.pendingRows);
}

export function upsertLedger(dataDir: string, id: string, entry: LedgerEntry, seq?: number): void {
	const h = openHandle(dataDir);
	const prev = h.ledgerRows.get(id);
	const targetSeq = seq ?? prev?.seq ?? h.nextLedgerSeq + 1;
	const json = JSON.stringify(entry);
	if (prev && prev.seq === targetSeq && prev.json === json) return;
	ensureTx(h);
	h.upLedger.run(id, targetSeq, json);
	h.ledgerRows.set(id, { seq: targetSeq, json });
	if (targetSeq > h.nextLedgerSeq) h.nextLedgerSeq = targetSeq;
}

export function deleteLedger(dataDir: string, id: string): void {
	const h = openHandle(dataDir);
	if (!h.ledgerRows.has(id)) return;
	ensureTx(h);
	h.delLedger.run(id);
	h.ledgerRows.delete(id);
}

export function replaceLedger(dataDir: string, entries: readonly LedgerEntry[]): void {
	const h = openHandle(dataDir);
	const desired = entries.map(entry => ({ id: entry.id, json: JSON.stringify(entry) }));
	applyRowDiff(h, h.ledgerRows, desired, h.upLedger, h.delLedger, () => h.nextLedgerSeq, n => { h.nextLedgerSeq = n; });
}

export function loadLedger(dataDir: string): LedgerEntry[] {
	const dir = resolve(dataDir);
	if (!handles.has(dir) && !existsSync(pendingDbPath(dir)) && !existsSync(join(dir, "pending-ledger.json"))) return [];
	const h = openHandle(dir);
	if (!syncLegacyLedgerIfNeeded(h)) return [];
	return parseRows<LedgerEntry>(h.ledgerRows, isLedgerEntry);
}

export function readLedgerForFile(file: string): LedgerEntry[] | undefined {
	if (basename(file) !== "pending-ledger.json") return undefined;
	const dir = resolve(dirname(file));
	const cached = handles.get(dir);
	if (cached) {
		const sig = statFileSig(file);
		if (sig && sig !== cached.ledgerJsonSig) return undefined;
		return parseRows<LedgerEntry>(cached.ledgerRows, isLedgerEntry);
	}
	const dbPath = pendingDbPath(dir);
	if (!existsSync(dbPath)) return undefined;
	let ro: Database | undefined;
	try {
		ro = new Database(dbPath, { readonly: true });
		ro.exec("PRAGMA busy_timeout = 5000");
		const storedSig = ro.query<{ v: string }, [string]>("SELECT v FROM meta WHERE k = ?").get(META_LEDGER_SIG)?.v;
		const sig = statFileSig(file);
		if (sig && sig !== storedSig) return undefined;
		const rows = ro.query<{ json: string }, []>("SELECT json FROM open_ledger ORDER BY seq ASC, id ASC").all();
		const out: LedgerEntry[] = [];
		for (const r of rows) {
			try {
				const parsed: unknown = JSON.parse(r.json);
				if (isLedgerEntry(parsed)) out.push(parsed);
			} catch (err) {
				void err;
			}
		}
		return out;
	} catch (err) {
		void err;
		return undefined;
	} finally {
		if (ro) {
			try { ro.close(); } catch (closeErr) { void closeErr; }
		}
	}
}

export function checkpointPendingDb(dataDir?: string): void {
	if (dataDir !== undefined) {
		const h = handles.get(resolve(dataDir));
		if (!h) return;
		try { h.db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch (err) { void err; }
		return;
	}
	for (const h of handles.values()) {
		try { h.db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch (err) { void err; }
	}
}

export function snapshotPendingJson(dataDir: string): void {
	const dir = resolve(dataDir);
	if (!existsSync(dir)) {
		closePendingDb(dir);
		return;
	}
	const h = handles.get(dir) ?? (existsSync(pendingDbPath(dir)) ? openHandle(dir) : undefined);
	if (!h) return;
	const pendingFile = join(dir, "pending.json");
	const items = parseRows<Pending>(h.pendingRows);
	writeAtomic(pendingFile, `${JSON.stringify(items, null, 2)}\n`);
	const pSig = statFileSig(pendingFile);
	if (pSig) {
		h.setMeta.run(META_PENDING_SIG, pSig);
		h.pendingJsonSig = pSig;
	}
	const ledgerFile = join(dir, "pending-ledger.json");
	if (h.ledgerRows.size > 0 || existsSync(ledgerFile)) {
		const entries = parseRows<LedgerEntry>(h.ledgerRows, isLedgerEntry);
		writeAtomic(ledgerFile, `${JSON.stringify(entries)}\n`);
		const lSig = statFileSig(ledgerFile);
		if (lSig) {
			h.setMeta.run(META_LEDGER_SIG, lSig);
			h.ledgerJsonSig = lSig;
		}
	}
}

export function flushPendingDb(dataDir?: string): void {
	if (dataDir !== undefined) {
		if (!existsSync(resolve(dataDir))) {
			closePendingDb(dataDir);
			return;
		}
		checkpointPendingDb(dataDir);
		snapshotPendingJson(dataDir);
		return;
	}
	for (const dir of [...handles.keys()]) {
		if (!existsSync(dir)) {
			closePendingDb(dir);
			continue;
		}
		checkpointPendingDb(dir);
		snapshotPendingJson(dir);
	}
}

export function closePendingDb(dataDir?: string): void {
	if (dataDir !== undefined) {
		const dir = resolve(dataDir);
		const h = handles.get(dir);
		if (!h) return;
		handles.delete(dir);
		finalizeHandle(h);
		return;
	}
	for (const h of handles.values()) finalizeHandle(h);
	handles.clear();
}
