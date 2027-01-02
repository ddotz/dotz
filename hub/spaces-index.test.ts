import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpace, loadSpaces, patchSpaceState, removeSpace, restoreRemovedSpace, rollbackSpace, SPACES_DIR, updateSpace, watchSpacesFor } from "./spaces.ts";
import {
	buildSpaceSummary,
	closeSpaceIndex,
	compareSpaceSummary,
	getSpaceIndex,
	invalidateSpaceIndex,
	removeSpaceFromIndex,
	simulateSpaceWatcherErrorForTest,
	syncSpaceFromDisk,
	upsertSpaceInIndex,
} from "./spaces-index.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-spaces-index-"));
});

afterEach(() => {
	closeSpaceIndex(dir);
	rmSync(dir, { recursive: true, force: true });
});

function writeRawSpace(rootDir: string, id: string, title: string, opts: { description?: string; pinned?: boolean; updatedAt?: string; watch?: string } = {}): void {
	const d = join(rootDir, SPACES_DIR, id);
	mkdirSync(d, { recursive: true });
	const at = opts.updatedAt ?? new Date().toISOString();
	writeFileSync(join(d, "space.json"), JSON.stringify({
		id,
		title,
		...(opts.description ? { description: opts.description } : {}),
		pinned: Boolean(opts.pinned),
		uiRev: 1,
		createdAt: at,
		updatedAt: at,
		...(opts.watch ? { refresh: { watch: opts.watch } } : {}),
	}, null, 2));
	writeFileSync(join(d, "state.json"), JSON.stringify({ rev: 1, updatedAt: at, updatedBy: "owner", data: { items: [{ id: "1", done: false }] } }, null, 2));
	writeFileSync(join(d, "index.html"), "<html><body>raw</body></html>");
}

describe("SpaceIndex", () => {
	test("hydrates lazily, preserves exact sort order, pre-tokenizes terms, and maintains watch buckets", () => {
		expect(getSpaceIndex(dir).list).toEqual([]);

		createSpace(dir, {
			id: "osaka-stay",
			title: "오사카 숙소 비교",
			description: "난바 역세권 호텔 료칸",
			html: "<p>a</p>",
			refresh: { watch: "travel-watch" },
		});
		createSpace(dir, {
			id: "pinned-alpha",
			title: "고정 보드",
			html: "<p>b</p>",
			pinned: true,
			refresh: { watch: "travel-watch" },
		});

		const idx = getSpaceIndex(dir);
		expect(idx.list.map(s => s.id)).toEqual(["pinned-alpha", "osaka-stay"]);
		expect(idx.byId.get("osaka-stay")?.title).toBe("오사카 숙소 비교");
		expect(idx.tokens.get("osaka-stay")?.titleTokens.has("오사카")).toBe(true);
		expect(idx.tokens.get("osaka-stay")?.descTokens.has("난바")).toBe(true);
		expect(watchSpacesFor(dir, "travel-watch").map(s => s.id)).toEqual(["pinned-alpha", "osaka-stay"]);

		updateSpace(dir, "osaka-stay", { title: "교토 료칸 정리", refresh: { watch: "kyoto-watch" } });
		expect(idx.tokens.get("osaka-stay")?.titleTokens.has("교토")).toBe(true);
		expect(idx.tokens.get("osaka-stay")?.titleTokens.has("오사카")).toBe(false);
		expect(watchSpacesFor(dir, "travel-watch").map(s => s.id)).toEqual(["pinned-alpha"]);
		expect(watchSpacesFor(dir, "kyoto-watch").map(s => s.id)).toEqual(["osaka-stay"]);

		patchSpaceState(dir, "osaka-stay", { set: { items: [{ id: "1", done: true }] } });
		expect(getSpaceIndex(dir).byId.get("osaka-stay")?.stateRev).toBe(2);
		expect(getSpaceIndex(dir).byId.get("osaka-stay")?.summaryLine).toBe("1/1 완료");
	});

	test("reflects external directory creations, deletions, corrupt folders, and rollback with 0 ms staleness", () => {
		createSpace(dir, { id: "base-sp", title: "기본 스페이스", html: "<p>v1</p>" });
		expect(loadSpaces(dir).spaces.map(s => s.id)).toEqual(["base-sp"]);

		writeRawSpace(dir, "ext-tokyo", "도쿄 출장 일정", { description: "시부야 미팅", pinned: true, watch: "ext-watch" });
		const afterAdd = getSpaceIndex(dir);
		expect(afterAdd.list.map(s => s.id)).toEqual(["ext-tokyo", "base-sp"]);
		expect(afterAdd.tokens.get("ext-tokyo")?.titleTokens.has("도쿄")).toBe(true);
		expect(watchSpacesFor(dir, "ext-watch").map(s => s.id)).toEqual(["ext-tokyo"]);

		const badDir = join(dir, SPACES_DIR, "broken-ext");
		mkdirSync(badDir, { recursive: true });
		writeFileSync(join(badDir, "space.json"), "{bad");
		const withErr = loadSpaces(dir);
		expect(withErr.errors.map(e => e.id)).toEqual(["broken-ext"]);

		rmSync(join(dir, SPACES_DIR, "ext-tokyo"), { recursive: true, force: true });
		rmSync(badDir, { recursive: true, force: true });
		const afterDel = loadSpaces(dir);
		expect(afterDel.spaces.map(s => s.id)).toEqual(["base-sp"]);
		expect(afterDel.errors).toEqual([]);
		expect(watchSpacesFor(dir, "ext-watch")).toEqual([]);

		updateSpace(dir, "base-sp", { html: "<p>v2</p>", title: "변경됨", reason: "v2" });
		const removed = removeSpace(dir, "base-sp");
		expect(getSpaceIndex(dir).list).toEqual([]);
		restoreRemovedSpace(dir, removed!.removedName);
		expect(getSpaceIndex(dir).byId.get("base-sp")?.title).toBe("변경됨");

		const snap = (loadSpaces(dir).spaces[0]);
		expect(snap?.uiRev).toBe(2);
		const histFiles = join(dir, SPACES_DIR, "base-sp", "history");
		const snapId = require("node:fs").readdirSync(histFiles)[0].replace(/\.json$/, "");
		rollbackSpace(dir, "base-sp", snapId, "owner");
		expect(getSpaceIndex(dir).byId.get("base-sp")?.title).toBe("기본 스페이스");
	});

	test("supports direct incremental upsert, remove, syncSpaceFromDisk, invalidateSpaceIndex, and closeSpaceIndex", () => {
		const hydrated = getSpaceIndex(dir);
		expect(hydrated.list).toEqual([]);

		const s1 = buildSpaceSummary(
			{ id: "sp-a", title: "알파", pinned: false, uiRev: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
			{ rev: 1, updatedAt: "2026-01-01T00:00:00.000Z", updatedBy: "owner", data: {} },
			10,
		);
		const s2 = buildSpaceSummary(
			{ id: "sp-b", title: "베타", pinned: true, uiRev: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
			{ rev: 1, updatedAt: "2026-01-01T00:00:00.000Z", updatedBy: "owner", data: {} },
			10,
		);
		expect(compareSpaceSummary(s2, s1)).toBeLessThan(0);

		upsertSpaceInIndex(dir, s1);
		upsertSpaceInIndex(dir, s2);
		expect(getSpaceIndex(dir).list.map(s => s.id)).toEqual(["sp-b", "sp-a"]);

		removeSpaceFromIndex(dir, "sp-b");
		expect(getSpaceIndex(dir).list.map(s => s.id)).toEqual(["sp-a"]);

		writeRawSpace(dir, "disk-sync", "디스크 동기화");
		const synced = syncSpaceFromDisk(dir, "disk-sync");
		expect(synced?.title).toBe("디스크 동기화");
		expect(getSpaceIndex(dir).byId.get("disk-sync")?.title).toBe("디스크 동기화");

		writeRawSpace(dir, "disk-sync", "갱신된 제목");
		invalidateSpaceIndex(dir);
		expect(getSpaceIndex(dir).byId.get("disk-sync")?.title).toBe("갱신된 제목");

		closeSpaceIndex(dir);
		expect(getSpaceIndex(dir).byId.get("disk-sync")?.title).toBe("갱신된 제목");
	});

	test("recovers from fs.watch error by marking dirtyAll, re-scanning subdirectories, and re-attaching watcher", () => {
		writeRawSpace(dir, "watch-rec", "초기 제목");
		expect(getSpaceIndex(dir).byId.get("watch-rec")?.title).toBe("초기 제목");

		expect(simulateSpaceWatcherErrorForTest(dir)).toBe(true);
		writeRawSpace(dir, "watch-rec", "에러 후 복구 제목");

		expect(getSpaceIndex(dir).byId.get("watch-rec")?.title).toBe("에러 후 복구 제목");
		expect(simulateSpaceWatcherErrorForTest(dir)).toBe(true);
	});
});
