import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	canUndoSpaceState,
	createSpace,
	getSpace,
	getSpaceState,
	inspectSpace,
	listSpaceHistory,
	loadSpaces,
	patchSpaceState,
	removeSpace,
	restoreRemovedSpace,
	rollbackSpace,
	slugifySpaceId,
	SPACE_HISTORY_MAX,
	SPACE_HTML_MAX,
	SPACE_ID_RE,
	SPACE_ROUTE_ROOT,
	SPACE_STATE_MAX,
	SPACE_UNDO_MAX,
	SpaceConflictError,
	SpaceError,
	SPACES_DIR,
	SPACES_REMOVED_DIR,
	summarizeSpaceData,
	undoSpaceState,
	updateSpace,
	withSpaceLock,
} from "./spaces.ts";
import { exportSpaceAssetsAsDataUris, listSpaceAssets, resolveSpaceAsset, saveSpaceAsset } from "./spaces-assets.ts";
import { broadcastSpaceState, markSpaceRefreshed, matchingSpacesForWatch, notifySpacesForWatch } from "./spaces-refresh.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-spaces-test-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("slugifySpaceId handles English, Korean fallback, deduplication, and expanded reserved ids", () => {
	const en = slugifySpaceId("Weekly Budget Tracker!", new Set());
	expect(en).toBe("weekly-budget-tracker");
	expect(SPACE_ID_RE.test(en)).toBe(true);

	const dedup = slugifySpaceId("Weekly Budget Tracker!", new Set(["weekly-budget-tracker", "weekly-budget-tracker-2"]));
	expect(dedup).toBe("weekly-budget-tracker-3");

	const ko1 = slugifySpaceId("주간 할일 보드", new Set());
	expect(SPACE_ID_RE.test(ko1)).toBe(true);
	expect(ko1.startsWith("space-")).toBe(false);
	expect(ko1).toContain("todo");

	const koTrip = slugifySpaceId("제주 여행 숙소", new Set());
	expect(SPACE_ID_RE.test(koTrip)).toBe(true);
	expect(koTrip).toBe("jeju-trip-stay");

	const ko2 = slugifySpaceId("주간 할일 보드", new Set([ko1]));
	expect(ko2).not.toBe(ko1);
	expect(SPACE_ID_RE.test(ko2)).toBe(true);

	const reservedIds = [
		"new", "from-canvas", "from-report", "spaces", "space", "history", "state",
		"archetypes", "context", "proactive", "sharing", "share", "activity",
		"rollback", "assets", "restore", "verify",
	];
	for (const reserved of reservedIds) {
		const slug = slugifySpaceId(reserved, new Set());
		expect(slug).not.toBe(reserved);
		expect(SPACE_ID_RE.test(slug)).toBe(true);
		expect(() => createSpace(dir, { id: reserved, title: "Bad", html: "<p>x</p>" })).toThrow(SpaceError);
	}
});

test("createSpace, getSpace, updateSpace, loadSpaces enrichment, and actor/sourceCanvas bounds", () => {
	const a = createSpace(dir, {
		id: "alpha",
		title: "나 보드",
		description: "설명",
		icon: "calendar",
		archetype: "tracker",
		html: "<html><body><h1>A</h1></body></html>",
		state: { items: [{ id: "1", text: "a", done: true }, { id: "2", text: "b", done: false }] },
		refresh: { watch: "mail-watch", intervalMin: 30 },
		actor: "agent-".repeat(20),
	});
	expect(a.meta.id).toBe("alpha");
	expect(a.meta.uiRev).toBe(1);
	expect(a.state.rev).toBe(1);
	expect(a.state.updatedBy.length).toBeLessThanOrEqual(80);
	expect(a.href).toBe(`${SPACE_ROUTE_ROOT}/alpha`);

	expect(() =>
		createSpace(dir, { id: "too-long-src", title: "T", html: "<p>x</p>", sourceCanvas: "/a".repeat(300) }),
	).toThrow(SpaceError);

	const b = createSpace(dir, {
		id: "beta",
		title: "가 보드",
		html: "<html><body><h1>B</h1></body></html>",
		state: { slides: [{ id: "s1", title: "표지" }, { id: "s2", title: "본문" }] },
		pinned: true,
	});
	expect(b.meta.pinned).toBe(true);
	expect(b.meta.archetype).toBe("deck");

	const loaded = loadSpaces(dir);
	expect(loaded.errors).toEqual([]);
	expect(loaded.spaces.map(s => s.id)).toEqual(["beta", "alpha"]);
	expect(loaded.spaces[0]?.archetype).toBe("deck");
	expect(loaded.spaces[0]?.summaryLine).toBe("슬라이드 2장");
	expect(loaded.spaces[1]?.archetype).toBe("tracker");
	expect(loaded.spaces[1]?.summaryLine).toBe("1/2 완료");
	expect(loaded.spaces[1]?.htmlBytes).toBeGreaterThan(0);

	expect(summarizeSpaceData({ sections: [{ id: "1" }, { id: "2" }, { id: "3" }] })).toBe("섹션 3개");
	expect(summarizeSpaceData({ items: [{ id: "1" }, { id: "2" }] })).toBe("항목 2건");

	expect(() => createSpace(dir, { id: "alpha", title: "Dup", html: "<p>x</p>" })).toThrow(SpaceError);
	try {
		createSpace(dir, { id: "alpha", title: "Dup", html: "<p>x</p>" });
	} catch (err) {
		expect((err as SpaceError).status).toBe(409);
	}

	const updated = updateSpace(dir, "alpha", {
		title: "수정된 보드",
		description: null,
		icon: null,
		pinned: true,
		html: "<html><body><h1>A v2</h1></body></html>",
		reason: "ui refresh",
	});
	expect(updated.meta.title).toBe("수정된 보드");
	expect(updated.meta.description).toBeUndefined();
	expect(updated.meta.icon).toBeUndefined();
	expect(updated.meta.uiRev).toBe(2);
	expect(getSpace(dir, "alpha")?.html).toContain("A v2");

	const sameHtml = updateSpace(dir, "alpha", { html: "<html><body><h1>A v2</h1></body></html>" });
	expect(sameHtml.meta.uiRev).toBe(2);
});

test("withSpaceLock serializes concurrent async mutations on the same space", async () => {
	const order: string[] = [];
	let markStarted!: () => void;
	const started = new Promise<void>(resolve => {
		markStarted = resolve;
	});
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>(resolve => {
		releaseFirst = resolve;
	});
	const p1 = withSpaceLock(dir, "serial", async () => {
		order.push("start-1");
		markStarted();
		await firstGate;
		order.push("end-1");
		return 1;
	});
	const p2 = withSpaceLock(dir, "serial", async () => {
		order.push("start-2");
		order.push("end-2");
		return 2;
	});
	await started;
	expect(order).toEqual(["start-1"]);
	releaseFirst();
	const [r1, r2] = await Promise.all([p1, p2]);
	expect([r1, r2]).toEqual([1, 2]);
	expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
});

test("patchSpaceState handles set, patch, unset, replace, and 409 baseRev conflict", () => {
	createSpace(dir, { id: "todo", title: "Todo", html: "<p>todo</p>", state: { a: 1, b: 2 } });

	const s2 = patchSpaceState(dir, "todo", { baseRev: 1, set: { c: 3 }, patch: { b: 20 }, unset: ["a"], actor: "web" });
	expect(s2.rev).toBe(2);
	expect(s2.updatedBy).toBe("web");
	expect(s2.data).toEqual({ b: 20, c: 3 });
	expect(getSpaceState(dir, "todo")?.rev).toBe(2);

	const s3 = patchSpaceState(dir, "todo", { baseRev: 2, replace: { only: true } });
	expect(s3.rev).toBe(3);
	expect(s3.data).toEqual({ only: true });

	let caught: unknown;
	try {
		patchSpaceState(dir, "todo", { baseRev: 2, set: { stale: true } });
	} catch (err) {
		caught = err;
	}
	expect(caught).toBeInstanceOf(SpaceConflictError);
	const conflict = caught as SpaceConflictError;
	expect(conflict.status).toBe(409);
	expect(conflict.current.rev).toBe(3);
	expect(conflict.current.data).toEqual({ only: true });
});

test("prototype keys are rejected and 413 is thrown on size limits", () => {
	createSpace(dir, { id: "guard", title: "Guard", html: "<p>ok</p>" });

	for (const payload of [
		JSON.parse('{"__proto__":{"polluted":true}}'),
		{ constructor: { bad: 1 } },
		{ prototype: { bad: 1 } },
		{ nested: JSON.parse('{"__proto__":{"x":1}}') },
	]) {
		expect(() => patchSpaceState(dir, "guard", { set: payload })).toThrow(SpaceError);
		expect(() => patchSpaceState(dir, "guard", { replace: payload })).toThrow(SpaceError);
	}
	expect(() => patchSpaceState(dir, "guard", { unset: ["__proto__"] })).toThrow(SpaceError);
	expect(({} as Record<string, unknown>).polluted).toBeUndefined();

	try {
		createSpace(dir, { id: "big-html", title: "Big", html: "x".repeat(SPACE_HTML_MAX + 1) });
		expect.unreachable();
	} catch (err) {
		expect(err).toBeInstanceOf(SpaceError);
		expect((err as SpaceError).status).toBe(413);
	}

	try {
		patchSpaceState(dir, "guard", { replace: { blob: "y".repeat(SPACE_STATE_MAX + 1) } });
		expect.unreachable();
	} catch (err) {
		expect(err).toBeInstanceOf(SpaceError);
		expect((err as SpaceError).status).toBe(413);
	}
});

test("history snapshots prune, rollback restores metadata and recovers corrupt spaces", () => {
	createSpace(dir, { id: "hist", title: "원래 제목", description: "원래 설명", icon: "star", html: "<p>v1</p>", state: { step: 1 } });
	patchSpaceState(dir, "hist", { set: { step: 2 } });

	updateSpace(dir, "hist", { title: "변경 제목", description: "변경 설명", icon: "check", html: "<p>v2</p>", reason: "rev-2" });
	const firstSnap = listSpaceHistory(dir, "hist")[0]!;
	expect(firstSnap.id).toMatch(/^\d{8}_\d{9}-\d{4}-[0-9a-f]{4}$/);

	const restoredMeta = rollbackSpace(dir, "hist", firstSnap.id, "owner");
	expect(restoredMeta.meta.title).toBe("원래 제목");
	expect(restoredMeta.meta.description).toBe("원래 설명");
	expect(restoredMeta.meta.icon).toBe("star");
	expect(restoredMeta.html).toBe("<p>v1</p>");

	writeFileSync(join(dir, SPACES_DIR, "hist", "space.json"), "{corrupt");
	expect(inspectSpace(dir, "hist").kind).toBe("corrupt");
	expect(listSpaceHistory(dir, "hist").length).toBeGreaterThanOrEqual(2);
	const recovered = rollbackSpace(dir, "hist", firstSnap.id, "owner");
	expect(recovered.meta.title).toBe("원래 제목");
	expect(inspectSpace(dir, "hist").kind).toBe("ok");

	for (let i = 1; i <= SPACE_HISTORY_MAX + 4; i++) {
		updateSpace(dir, "hist", { html: `<p>loop-${i}</p>`, reason: `loop-${i}` });
	}
	const list = listSpaceHistory(dir, "hist");
	expect(list.length).toBe(SPACE_HISTORY_MAX);
	expect(list[0]?.reason).toBe(`loop-${SPACE_HISTORY_MAX + 4}`);
	expect(() => rollbackSpace(dir, "hist", "../escape")).toThrow(SpaceError);
});

test("removeSpace soft-deletes, restoreRemovedSpace restores it, and loadSpaces isolates corrupt folders", () => {
	createSpace(dir, { id: "good", title: "Good", html: "<p>ok</p>" });
	const badDir = join(dir, SPACES_DIR, "corrupt-one");
	mkdirSync(badDir, { recursive: true });
	writeFileSync(join(badDir, "space.json"), "{broken json");

	const loaded = loadSpaces(dir);
	expect(loaded.spaces.map(s => s.id)).toEqual(["good"]);
	expect(loaded.errors.length).toBe(1);
	expect(loaded.errors[0]?.id).toBe("corrupt-one");

	const removed = removeSpace(dir, "good");
	expect(removed?.removed).toBe("good");
	expect(removed?.kept.includes(SPACES_REMOVED_DIR)).toBe(true);
	expect(removed?.removedName).toContain("good");
	expect(existsSync(removed!.kept)).toBe(true);
	expect(getSpace(dir, "good")).toBeUndefined();
	expect(removeSpace(dir, "good")).toBeUndefined();

	const restored = restoreRemovedSpace(dir, removed!.removedName);
	expect(restored.meta.id).toBe("good");
	expect(restored.meta.title).toBe("Good");
	expect(getSpace(dir, "good")?.meta.title).toBe("Good");
	expect(() => restoreRemovedSpace(dir, "../escape")).toThrow(SpaceError);
	expect(() => restoreRemovedSpace(dir, "nonexistent-name")).toThrow(SpaceError);
});

test("watch index, markSpaceRefreshed, and slim SSE broadcast for large states", () => {
	createSpace(dir, { id: "watched", title: "Watched", html: "<p>w</p>", refresh: { watch: "stocks", intervalMin: 15 } });
	createSpace(dir, { id: "plain", title: "Plain", html: "<p>p</p>" });

	expect(matchingSpacesForWatch(dir, "stocks").map(s => s.id)).toEqual(["watched"]);
	expect(matchingSpacesForWatch(dir, "other")).toEqual([]);

	const events: Record<string, unknown>[] = [];
	const ts = "2026-12-23T14:00:00.000Z";
	const ids = notifySpacesForWatch(dir, "stocks", ev => events.push(ev as Record<string, unknown>), ts);
	expect(ids).toEqual(["watched"]);
	expect(events[0]?.kind).toBe("space_changed");
	const stored = JSON.parse(readFileSync(join(dir, SPACES_DIR, "watched", "space.json"), "utf8"));
	expect(stored.refresh.lastAt).toBe(ts);
	expect(markSpaceRefreshed(dir, "missing", ts)).toBeUndefined();

	const sse: Record<string, unknown>[] = [];
	broadcastSpaceState(ev => sse.push(ev as Record<string, unknown>), "watched", {
		rev: 2,
		updatedAt: ts,
		updatedBy: "owner",
		data: { small: true },
	});
	expect(sse[0]?.kind).toBe("space_state");

	broadcastSpaceState(ev => sse.push(ev as Record<string, unknown>), "watched", {
		rev: 3,
		updatedAt: ts,
		updatedBy: "owner",
		data: { big: "a".repeat(24 * 1024) },
	});
	expect(sse[1]?.kind).toBe("space_state_rev");
	expect(sse[1]?.rev).toBe(3);
	expect(sse[1]?.state).toBeUndefined();
});

test("spaces-assets stores images atomically, resolves safely, and exports bounded data URIs", async () => {
	createSpace(dir, { id: "media-sp", title: "Media", html: "<p>m</p>" });
	const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#2762d4"/></svg>');
	const saved = saveSpaceAsset(dir, "media-sp", { name: "../Chart Logo!.svg", bytes: svgBytes, mime: "image/svg+xml" });
	expect(saved.ref.startsWith("asset:")).toBe(true);
	expect(saved.mime).toBe("image/svg+xml");
	expect(saved.bytes).toBe(svgBytes.byteLength);

	const resolved = resolveSpaceAsset(dir, "media-sp", saved.file);
	expect(resolved?.mime).toBe("image/svg+xml");
	expect(resolveSpaceAsset(dir, "media-sp", "../secret.svg")).toBeUndefined();
	expect(listSpaceAssets(dir, "media-sp").length).toBe(1);

	const exported = await exportSpaceAssetsAsDataUris(dir, "media-sp");
	expect(exported.map[saved.ref]?.startsWith("data:image/svg+xml;base64,")).toBe(true);
	expect(exported.totalBytes).toBe(svgBytes.byteLength);
	expect(exported.skipped).toEqual([]);

	expect(() => saveSpaceAsset(dir, "media-sp", { name: "bad.exe", bytes: new Uint8Array([1, 2]) })).toThrow(SpaceError);
});

test("SpaceError and SpaceConflictError set explicit error names", () => {
	const err = new SpaceError("forbidden", 403);
	expect(err.name).toBe("SpaceError");
	expect(err.status).toBe(403);
	const conflict = new SpaceConflictError({ rev: 2, updatedAt: "2026-01-01T00:00:00.000Z", updatedBy: "owner", data: {} });
	expect(conflict.name).toBe("SpaceConflictError");
	expect(conflict.status).toBe(409);
});

test("patchSpaceState atomic item ops and persistent server-side undo stack capped at SPACE_UNDO_MAX", () => {
	createSpace(dir, {
		id: "atomic-sp",
		title: "Atomic",
		html: "<p>a</p>",
		state: { items: [{ id: "i1", text: "first", done: false }], sections: [{ id: "s1", heading: "Intro" }] },
	});
	expect(canUndoSpaceState(dir, "atomic-sp")).toBe(false);

	const s2 = patchSpaceState(dir, "atomic-sp", { appendItem: { item: { text: "second", done: false } } });
	expect((s2.data.items as Record<string, unknown>[]).length).toBe(2);
	const newId = String((s2.data.items as Record<string, unknown>[])[1]!.id);
	expect(newId.length).toBeGreaterThan(0);
	expect(canUndoSpaceState(dir, "atomic-sp")).toBe(true);

	const s3 = patchSpaceState(dir, "atomic-sp", { upsertItem: { id: "i1", fields: { text: "first-updated" } } });
	expect((s3.data.items as Record<string, unknown>[])[0]).toMatchObject({ id: "i1", text: "first-updated", done: false });

	const s4 = patchSpaceState(dir, "atomic-sp", { toggleItem: { id: "i1", field: "done" } });
	expect((s4.data.items as Record<string, unknown>[])[0]).toMatchObject({ id: "i1", done: true });

	const s5 = patchSpaceState(dir, "atomic-sp", { appendItem: { listKey: "sections", item: { id: "s2", heading: "Next" } } });
	expect((s5.data.sections as unknown[]).length).toBe(2);

	const s6 = patchSpaceState(dir, "atomic-sp", { removeItem: { id: newId } });
	expect((s6.data.items as Record<string, unknown>[]).map(x => x.id)).toEqual(["i1"]);

	const u1 = undoSpaceState(dir, "atomic-sp", "owner");
	expect((u1.state.data.items as Record<string, unknown>[]).map(x => x.id)).toEqual(["i1", newId]);
	expect(u1.canUndo).toBe(true);

	for (let i = 0; i < SPACE_UNDO_MAX + 5; i++) {
		patchSpaceState(dir, "atomic-sp", { set: { step: i } });
	}
	const undoFile = JSON.parse(readFileSync(join(dir, SPACES_DIR, "atomic-sp", "state-undo.json"), "utf8"));
	expect(undoFile.length).toBe(SPACE_UNDO_MAX);

	for (let i = 0; i < SPACE_UNDO_MAX; i++) {
		const res = undoSpaceState(dir, "atomic-sp");
		expect(res.canUndo).toBe(i < SPACE_UNDO_MAX - 1);
	}
	expect(canUndoSpaceState(dir, "atomic-sp")).toBe(false);
	expect(() => undoSpaceState(dir, "atomic-sp")).toThrow(SpaceError);
	expect(() => createSpace(dir, { id: "smart-create", title: "Bad", html: "<p>x</p>" })).toThrow(SpaceError);
	expect(() => createSpace(dir, { id: "undo", title: "Bad", html: "<p>x</p>" })).toThrow(SpaceError);
});
