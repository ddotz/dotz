import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedger } from "./open-ledger.ts";
import {
	checkpointPendingDb,
	closePendingDb,
	deleteLedger,
	deletePending,
	flushPendingDb,
	loadLedger as loadLedgerFromDb,
	loadPending,
	pendingDbPath,
	pendingItemId,
	readLedgerForFile,
	replaceLedger,
	replacePending,
	snapshotPendingJson,
	upsertLedger,
	upsertPending,
	withPendingTx,
} from "./pending-db.ts";
import type { Pending } from "./prompts-model.ts";
import { ledgerIn, loadLedger, type LedgerEntry } from "./recall-parts.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-pending-db-"));
});

afterEach(() => {
	closePendingDb(dir);
	rmSync(dir, { recursive: true, force: true });
});

describe("pending-db SQLite WAL store", () => {
	test("persists pending and ledger point writes immediately across close/reopen with 0600 permissions", () => {
		const p1: Pending = { text: "첫 번째 요청", at: 1000, target: "web", replyTo: "m1" };
		const p2: Pending = { text: "두 번째 요청", at: 2000, target: "web", replyTo: "m2", deferred: true };
		const l1: LedgerEntry = { id: "m1", target: "web", at: 1000, text: "첫 번째 요청", state: "queued" };
		const l2: LedgerEntry = { id: "m2", target: "web", at: 2000, text: "두 번째 요청", state: "deferred", workers: ["w1"] };

		upsertPending(dir, pendingItemId(p1), p1);
		upsertPending(dir, pendingItemId(p2), p2);
		upsertLedger(dir, l1.id, l1);
		upsertLedger(dir, l2.id, l2);

		const mode = statSync(pendingDbPath(dir)).mode & 0o777;
		expect(mode).toBe(0o600);

		closePendingDb(dir);

		expect(loadPending(dir)).toEqual([p1, p2]);
		expect(loadLedgerFromDb(dir)).toEqual([l1, l2]);
		expect(loadLedger(ledgerIn(dir))).toEqual([l1, l2]);

		deletePending(dir, pendingItemId(p1));
		deleteLedger(dir, l1.id);
		closePendingDb(dir);

		expect(loadPending(dir)).toEqual([p2]);
		expect(loadLedgerFromDb(dir)).toEqual([l2]);
		expect(readLedgerForFile(ledgerIn(dir))).toEqual([l2]);
	});

	test("replacePending and replaceLedger preserve order on append, front-pop, reorder, and rollback atomically on error", () => {
		const items: Pending[] = [
			{ text: "a", at: 1, target: "web", replyTo: "r1" },
			{ text: "b", at: 2, target: "web", replyTo: "r2" },
			{ text: "c", at: 3, target: "web", replyTo: "r3" },
		];
		replacePending(dir, items);
		expect(loadPending(dir).map(p => p.replyTo)).toEqual(["r1", "r2", "r3"]);

		replacePending(dir, [items[1]!, items[2]!, { text: "d", at: 4, target: "web", replyTo: "r4" }]);
		expect(loadPending(dir).map(p => p.replyTo)).toEqual(["r2", "r3", "r4"]);

		replacePending(dir, [{ text: "z", at: 0, target: "web", replyTo: "r0" }, items[2]!, items[1]!]);
		expect(loadPending(dir).map(p => p.replyTo)).toEqual(["r0", "r3", "r2"]);

		expect(() =>
			withPendingTx(dir, () => {
				replacePending(dir, [{ text: "rollback-me", at: 99, target: "web", replyTo: "rb" }]);
				replaceLedger(dir, [{ id: "rb", target: "web", at: 99, text: "rollback-me", state: "queued" }]);
				throw new Error("boom");
			}),
		).toThrow("boom");

		expect(loadPending(dir).map(p => p.replyTo)).toEqual(["r0", "r3", "r2"]);
		expect(loadLedgerFromDb(dir)).toEqual([]);
	});

	test("migrates legacy pending.json and pending-ledger.json cleanly and quarantines corrupt pending.json", () => {
		const legacyPending: Pending[] = [{ text: "legacy prompt", at: 500, target: "web", replyTo: "leg1" }];
		const legacyLedger: LedgerEntry[] = [{ id: "leg1", target: "web", at: 500, text: "legacy prompt", state: "queued" }];
		writeFileSync(join(dir, "pending.json"), JSON.stringify(legacyPending));
		writeFileSync(ledgerIn(dir), JSON.stringify(legacyLedger));

		expect(loadPending(dir)).toEqual(legacyPending);
		expect(loadLedgerFromDb(dir)).toEqual(legacyLedger);

		replacePending(dir, []);
		replaceLedger(dir, []);
		closePendingDb(dir);

		expect(loadPending(dir)).toEqual([]);
		expect(loadLedgerFromDb(dir)).toEqual([]);

		writeFileSync(join(dir, "pending.json"), "{corrupt json");
		expect(loadPending(dir)).toEqual([]);
		expect(readdirSync(dir).some(f => f.startsWith("pending.json.corrupt-"))).toBe(true);
	});

	test("integrates with createLedger without custom write, supports cross-process readLedgerForFile, and snapshots on flushPendingDb", () => {
		const ledger = createLedger(ledgerIn(dir), { isAnswered: () => false, log: () => {}, now: () => 5000 });
		ledger.sync([{ text: "질문입니다", at: 5000, target: "web", replyTo: "q1" }], []);
		expect(existsSync(ledgerIn(dir))).toBe(false);
		expect(loadLedger(ledgerIn(dir)).map(e => e.id)).toEqual(["q1"]);

		closePendingDb(dir);
		expect(loadLedger(ledgerIn(dir)).map(e => e.id)).toEqual(["q1"]);

		replacePending(dir, [{ text: "질문입니다", at: 5000, target: "web", replyTo: "q1" }]);
		checkpointPendingDb(dir);
		snapshotPendingJson(dir);
		flushPendingDb(dir);

		const snapPending = JSON.parse(readFileSync(join(dir, "pending.json"), "utf8")) as Pending[];
		const snapLedger = JSON.parse(readFileSync(ledgerIn(dir), "utf8")) as LedgerEntry[];
		expect(snapPending.map(p => p.replyTo)).toEqual(["q1"]);
		expect(snapLedger.map(e => e.id)).toEqual(["q1"]);
	});

	test("snapshotPendingJson after empty clear keeps pending sig in sync so future writes are never wiped", () => {
		const initial: Pending = { text: "이전 대기", at: 100, target: "web", replyTo: "old1" };
		writeFileSync(join(dir, "pending.json"), JSON.stringify([initial]));
		expect(loadPending(dir)).toEqual([initial]);

		replacePending(dir, []);
		snapshotPendingJson(dir);
		closePendingDb(dir);

		const added: Pending = { text: "재활성화 후 새 요청", at: 200, target: "web", replyTo: "new1" };
		upsertPending(dir, pendingItemId(added), added);
		closePendingDb(dir);

		expect(loadPending(dir)).toEqual([added]);
	});

	test("quarantines corrupt pending.db (+ wal/shm) and rebuilds cleanly from legacy JSON or empty", () => {
		const legacy: Pending[] = [{ text: "백업 복구", at: 700, target: "web", replyTo: "rec1" }];
		const dbPath = pendingDbPath(dir);
		writeFileSync(join(dir, "pending.json"), JSON.stringify(legacy));
		writeFileSync(dbPath, "not a sqlite file!");
		writeFileSync(`${dbPath}-wal`, "bad-wal");
		writeFileSync(`${dbPath}-shm`, "bad-shm");

		expect(loadPending(dir)).toEqual(legacy);
		expect(statSync(dbPath).mode & 0o777).toBe(0o600);
		const files = readdirSync(dir);
		expect(files.some(f => f.startsWith("pending.db.corrupt-"))).toBe(true);
		expect(files.some(f => f.startsWith("pending.db-wal.corrupt-"))).toBe(true);
		expect(files.some(f => f.startsWith("pending.db-shm.corrupt-"))).toBe(true);

		closePendingDb(dir);
		rmSync(join(dir, "pending.json"), { force: true });
		writeFileSync(dbPath, "corrupted without json");
		expect(loadPending(dir)).toEqual([]);
		const p: Pending = { text: "신규", at: 800, target: "web", replyTo: "ok1" };
		upsertPending(dir, pendingItemId(p), p);
		closePendingDb(dir);
		expect(loadPending(dir)).toEqual([p]);
	});
});
