import { afterEach, describe, expect, test } from "bun:test";
import { drain, enqueue, queueItems, restore, take } from "./queue.ts";

afterEach(() => {
	for (const item of [...queueItems()]) take(item.id);
});

describe("web message queue", () => {
	test("enqueue deduplicates by cid while preserving distinct or cid-less items", () => {
		const a = enqueue("main", "첫 메시지", "owner", "cid-dup-1");
		const b = enqueue("main", "첫 메시지", "owner", "cid-dup-1");
		expect(b.id).toBe(a.id);
		expect(queueItems().filter(i => i.cid === "cid-dup-1")).toHaveLength(1);

		const c = enqueue("main", "두 번째", "owner", "cid-dup-2");
		const d = enqueue("main", "cid 없음", "owner");
		const e = enqueue("main", "cid 없음", "owner");
		expect(new Set([a.id, c.id, d.id, e.id]).size).toBe(4);
		expect(drain("main").map(i => i.id)).toEqual([a.id, c.id, d.id, e.id]);
		expect(queueItems()).toEqual([]);

		restore([{ ...c, ts: "2026-01-02T00:00:00.000Z" }, { ...a, ts: "2026-01-01T00:00:00.000Z" }]);
		expect(queueItems().map(i => i.id)).toEqual([a.id, c.id]);
	});
});
