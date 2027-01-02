import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_FILE, takeRecoveries } from "./config.ts";
import { closeNoticesDb, deleteIds, exportJsonSnapshot, markReadIds, noticesDbPath, openAndLoadNotices, replaceAll, upsertMany, upsertRow } from "./notices-db.ts";
import type { Notice } from "./notices-types.ts";

const makeNotice = (id: string, extra: Partial<Notice> = {}): Notice => ({
	id,
	ts: "2026-10-20T01:00:00.000Z",
	updated: "2026-10-20T01:00:00.000Z",
	kind: "worklog",
	tone: "done",
	title: "작업내역",
	text: `내용 ${id}`,
	open: "worklog",
	src: "worklog",
	read: false,
	...extra,
});

const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

test("migrates notices.json into 0600 WAL notices.db with schema, indexes, and exact order preservation", () => {
	const dir = tempDir("dotz-ndb-mig-");
	const jsonPath = join(dir, "notices.json");
	const dbPath = noticesDbPath(jsonPath);
	try {
		const seed = [
			makeNotice("n5", { updated: "2026-10-20T05:00:00.000Z", key: "k5" }),
			makeNotice("n1", { updated: "2026-10-20T01:00:00.000Z", kind: "alert", tone: "fail", read: true }),
			makeNotice("n3", { updated: "2026-10-20T03:00:00.000Z", kind: "decision", tone: "ask", decision: { options: [{ n: 1, label: "네", desc: "" }], to: "main", group: 1, state: "open" } }),
			makeNotice("n2", { updated: "2026-10-20T02:00:00.000Z", kind: "watch", watch: "w1", dismissed: true }),
			makeNotice("n4", { updated: "2026-10-20T04:00:00.000Z" }),
		];
		writeFileSync(jsonPath, JSON.stringify(seed));
		const first = openAndLoadNotices(jsonPath);
		expect(first.map(n => n.id)).toEqual(["n5", "n1", "n3", "n2", "n4"]);
		expect(existsSync(dbPath)).toBe(true);
		expect(statSync(dbPath).mode & 0o777).toBe(0o600);

		const inspect = new Database(dbPath, { readonly: true });
		try {
			const mode = inspect.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
			expect(mode?.journal_mode.toLowerCase()).toBe("wal");
			const ver = inspect.query<{ v: string }, []>("SELECT v FROM meta WHERE k = 'schema_ver'").get()?.v;
			expect(ver).toBe("1");
			const st = statSync(jsonPath);
			const sig = inspect.query<{ v: string }, []>("SELECT v FROM meta WHERE k = 'imported_json_sig'").get()?.v;
			expect(sig).toBe(`${st.mtimeMs}:${st.size}`);
			const indexes = inspect.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notices'").all().map(r => r.name);
			for (const idx of ["idx_notices_seq", "idx_notices_updated", "idx_notices_key", "idx_notices_unread"]) expect(indexes).toContain(idx);
		} finally {
			inspect.close();
		}

		closeNoticesDb(jsonPath);
		const reloaded = openAndLoadNotices(jsonPath);
		expect(reloaded.map(n => n.id)).toEqual(["n5", "n1", "n3", "n2", "n4"]);
		expect(reloaded[1]!.read).toBe(true);
		expect(reloaded[2]!.decision?.state).toBe("open");
	} finally {
		closeNoticesDb(jsonPath);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("quarantines corrupt notices.json to .corrupt-* and clears stale rows", () => {
	const dir = tempDir("dotz-ndb-corrupt-");
	const jsonPath = join(dir, "notices.json");
	try {
		replaceAll(jsonPath, [makeNotice("stale1")]);
		closeNoticesDb(jsonPath);
		writeFileSync(jsonPath, '[{"id":"broken","text":"cut"');
		expect(openAndLoadNotices(jsonPath)).toEqual([]);
		const corruptFiles = readdirSync(dir).filter(f => f.startsWith("notices.json.corrupt-"));
		expect(corruptFiles).toHaveLength(1);
		expect(takeRecoveries().map(r => r.file)).toContain(jsonPath);
		closeNoticesDb(jsonPath);
		expect(openAndLoadNotices(jsonPath)).toEqual([]);
	} finally {
		closeNoticesDb(jsonPath);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("detects external notices.json re-seeding by mtime and size signature", () => {
	const dir = tempDir("dotz-ndb-reseed-");
	const jsonPath = join(dir, "notices.json");
	try {
		writeFileSync(jsonPath, JSON.stringify([makeNotice("a1")]));
		expect(openAndLoadNotices(jsonPath).map(n => n.id)).toEqual(["a1"]);
		upsertRow(jsonPath, makeNotice("a2"), 1);
		closeNoticesDb(jsonPath);

		writeFileSync(jsonPath, JSON.stringify([makeNotice("b1"), makeNotice("b2")]));
		const reloaded = openAndLoadNotices(jsonPath);
		expect(reloaded.map(n => n.id)).toEqual(["b1", "b2"]);
	} finally {
		closeNoticesDb(jsonPath);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("reloads durably from notices.db after crash/restart without notices.json", () => {
	const dir = tempDir("dotz-ndb-crash-");
	const jsonPath = join(dir, "notices.json");
	try {
		expect(openAndLoadNotices(jsonPath)).toEqual([]);
		expect(existsSync(noticesDbPath(jsonPath))).toBe(false);

		const withHold = makeNotice("c1", {
			kind: "decision",
			tone: "ask",
			decision: { options: [{ n: 1, label: "네", desc: "" }], to: "main", group: 1, state: "open" },
		});
		Object.defineProperty(withHold.decision!, "hold", { configurable: true, enumerable: true, value: { state: "held", label: "1) 네", until: 999, left: 999 } });

		upsertRow(jsonPath, withHold, 0);
		upsertMany(jsonPath, [
			{ notice: makeNotice("c2"), seq: 1 },
			{ notice: makeNotice("c3"), seq: 2 },
			{ notice: makeNotice("c4"), seq: 3 },
		]);
		markReadIds(jsonPath, [{ id: "c2", read: true }]);
		deleteIds(jsonPath, ["c3"]);
		expect(existsSync(jsonPath)).toBe(false);

		closeNoticesDb(jsonPath);
		const reloaded = openAndLoadNotices(jsonPath);
		expect(reloaded.map(n => n.id)).toEqual(["c1", "c2", "c4"]);
		expect(reloaded[0]!.decision?.hold).toBeUndefined();
		expect(reloaded[1]!.read).toBe(true);
		expect(reloaded[2]!.read).toBe(false);
	} finally {
		closeNoticesDb(jsonPath);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh subprocess reloads WAL mutations even when notices.json was never exported", () => {
	const dir = tempDir("dotz-ndb-sub-");
	copyFileSync(CONFIG_FILE, join(dir, "config.json"));
	const jsonPath = join(dir, "notices.json");
	try {
		upsertRow(jsonPath, makeNotice("sub1", { title: "재시작 테스트", text: "WAL 보존 확인" }), 0);
		markReadIds(jsonPath, [{ id: "sub1", read: true }]);
		expect(existsSync(jsonPath)).toBe(false);

		const script = `import { allNotices } from "./hub/notices.ts"; console.log(JSON.stringify(allNotices().map(n => ({ id: n.id, read: n.read, text: n.text })))); process.exit(0);`;
		const run = Bun.spawnSync([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { ...process.env, DOTZ_DIR: dir } });
		expect(run.exitCode).toBe(0);
		const rows = JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!) as { id: string; read: boolean; text: string }[];
		expect(rows).toEqual([{ id: "sub1", read: true, text: "WAL 보존 확인" }]);
	} finally {
		closeNoticesDb(jsonPath);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isolates multiple DATA_DIR handles independently and exportJsonSnapshot prevents stale re-import", () => {
	const dirA = tempDir("dotz-ndb-iso-a-");
	const dirB = tempDir("dotz-ndb-iso-b-");
	const jsonA = join(dirA, "notices.json");
	const jsonB = join(dirB, "notices.json");
	try {
		const itemA = makeNotice("isoA", { text: "A 전용" });
		const itemB = makeNotice("isoB", { text: "B 전용" });
		upsertRow(jsonA, itemA, 0);
		upsertRow(jsonB, itemB, 0);
		exportJsonSnapshot(jsonA, [itemA]);
		markReadIds(jsonA, [{ id: "isoA", read: true }]);

		closeNoticesDb(jsonA);
		expect(openAndLoadNotices(jsonB).map(n => n.id)).toEqual(["isoB"]);

		const reloadedA = openAndLoadNotices(jsonA);
		expect(reloadedA).toHaveLength(1);
		expect(reloadedA[0]!.id).toBe("isoA");
		expect(reloadedA[0]!.read).toBe(true);
		expect((JSON.parse(readFileSync(jsonA, "utf8")) as Notice[])[0]!.read).toBe(false);
	} finally {
		closeNoticesDb(jsonA);
		closeNoticesDb(jsonB);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("quarantines corrupt notices.db (+ wal/shm) and rebuilds from notices.json or empty DB", () => {
	const dir = tempDir("dotz-ndb-corrupt-db-");
	const jsonPath = join(dir, "notices.json");
	const dbPath = noticesDbPath(jsonPath);
	try {
		writeFileSync(jsonPath, JSON.stringify([makeNotice("recover1", { text: "복구 알림" })]));
		writeFileSync(dbPath, "not a sqlite database!!!");
		writeFileSync(`${dbPath}-wal`, "garbage-wal");
		writeFileSync(`${dbPath}-shm`, "garbage-shm");

		const recovered = openAndLoadNotices(jsonPath);
		expect(recovered.map(n => n.id)).toEqual(["recover1"]);
		expect(statSync(dbPath).mode & 0o777).toBe(0o600);
		const files = readdirSync(dir);
		expect(files.some(f => f.startsWith("notices.db.corrupt-"))).toBe(true);
		expect(files.some(f => f.startsWith("notices.db-wal.corrupt-"))).toBe(true);
		expect(files.some(f => f.startsWith("notices.db-shm.corrupt-"))).toBe(true);

		closeNoticesDb(jsonPath);
		rmSync(jsonPath, { force: true });
		writeFileSync(dbPath, "corrupted again without json");
		expect(openAndLoadNotices(jsonPath)).toEqual([]);
		upsertRow(jsonPath, makeNotice("fresh1"), 0);
		closeNoticesDb(jsonPath);
		expect(openAndLoadNotices(jsonPath).map(n => n.id)).toEqual(["fresh1"]);
	} finally {
		closeNoticesDb(jsonPath);
		rmSync(dir, { recursive: true, force: true });
	}
});
