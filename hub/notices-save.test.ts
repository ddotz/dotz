import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paths, takeRecoveries } from "./config.ts";
import { emit } from "./events.ts";
import { resetNoticesForTest, type Notice } from "./notices.ts";
import { closeNoticesDb, noticesDbPath } from "./notices-db.ts";
import { loadNotices, readStoredNotices } from "./notices-file.ts";
import { flushNotices } from "./notices-store.ts";

const post = (n: number) => emit("outbox", { ts: new Date().toISOString(), kind: "out", source: "orchestrator", target: "worklog", text: `[done] 일 ${n} 끝났어요`, update_key: `lane:save${n}` });
const written = () => statSync(paths.notices).ino;
const onDisk = (): Notice[] => JSON.parse(readFileSync(paths.notices, "utf8"));

test("mutations persist immediately to notices.db WAL without rewriting notices.json", () => {
	resetNoticesForTest();
	const idle = written();
	for (let n = 0; n < 10; n++) post(n);
	expect(written()).toBe(idle);
	expect(existsSync(noticesDbPath(paths.notices))).toBe(true);
	const loaded = readStoredNotices(paths.notices);
	expect(loaded.filter(i => i.text.includes("끝났어요"))).toHaveLength(10);
});

test("flushNotices writes notices.json snapshot when dirty, and skips when clean", () => {
	resetNoticesForTest();
	post(30);
	expect(onDisk().filter(i => i.text.includes("끝났어요"))).toHaveLength(0);
	expect(readStoredNotices(paths.notices).filter(i => i.text.includes("끝났어요"))).toHaveLength(1);
	flushNotices();
	expect(onDisk().filter(i => i.text.includes("끝났어요"))).toHaveLength(1);
	const flushed = written();
	flushNotices();
	expect(written()).toBe(flushed);
});

test("seeded notices.json migrates cleanly into notices.db on load", () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-save-mig-"));
	const file = join(dir, "notices.json");
	try {
		const seed: Notice[] = [
			{ id: "m0000001", ts: "2026-10-20T01:00:00.000Z", updated: "2026-10-20T01:00:00.000Z", kind: "worklog", tone: "done", title: "작업내역", text: "첫 항목", open: "worklog", read: false },
			{ id: "m0000002", ts: "2026-10-20T02:00:00.000Z", updated: "2026-10-20T02:00:00.000Z", kind: "alert", tone: "fail", title: "알림", text: "둘째 항목", open: "alert", read: true },
		];
		const raw = JSON.stringify(seed);
		writeFileSync(file, raw);
		const loaded = readStoredNotices(file);
		expect(loaded.map(n => n.id)).toEqual(["m0000001", "m0000002"]);
		expect(existsSync(noticesDbPath(file))).toBe(true);
		expect(readFileSync(file, "utf8")).toBe(raw);
	} finally {
		closeNoticesDb(file);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an unreadable notices.json is set aside under a .corrupt name and reported, not overwritten by the next save", () => {
	writeFileSync(paths.notices, '[{"id":"open1","text":"x","kind":"decision"}, CUT');
	expect(loadNotices()).toEqual([]);
	const kept = readdirSync(dirname(paths.notices)).filter(f => f.startsWith("notices.json.corrupt-"));
	expect(kept).toHaveLength(1);
	expect(readFileSync(join(dirname(paths.notices), kept[0]!), "utf8")).toContain("open1");
	expect(takeRecoveries().map(r => r.file)).toContain(paths.notices);
	rmSync(join(dirname(paths.notices), kept[0]!));
	resetNoticesForTest();
});
