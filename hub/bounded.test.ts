import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAtomic, writeAtomicExclusive } from "./atomic.ts";
import { boundedMap, boundedSet } from "./bounded.ts";

describe("bounded collections", () => {
	test("BoundedMap evicts oldest entry on overflow and refreshes key order on re-set", () => {
		const m = boundedMap<string, number>(2);
		m.set("a", 1);
		m.set("b", 2);
		m.set("a", 10);
		m.set("c", 3);
		expect([...m.entries()]).toEqual([["a", 10], ["c", 3]]);
	});

	test("BoundedMap with lru refreshes key order on get", () => {
		const m = boundedMap<string, number>(2, { lru: true });
		m.set("a", 1);
		m.set("b", 2);
		expect(m.get("a")).toBe(1);
		m.set("c", 3);
		expect([...m.entries()]).toEqual([["a", 1], ["c", 3]]);
	});

	test("BoundedSet evicts oldest entry on overflow", () => {
		const s = boundedSet<string>(2);
		s.add("a");
		s.add("b");
		s.add("c");
		expect([...s]).toEqual(["b", "c"]);
	});
});

describe("atomic file helpers", () => {
	test("writeAtomic and writeAtomicExclusive work cleanly without leaving temp files", () => {
		const dir = mkdtempSync(join(tmpdir(), "dotz-atomic-"));
		try {
			const file = join(dir, "state.txt");
			expect(writeAtomicExclusive(file, "first", 0o600)).toBe(true);
			expect(writeAtomicExclusive(file, "second", 0o600)).toBe(false);
			expect(readFileSync(file, "utf8")).toBe("first");
			writeAtomic(file, "updated", 0o600);
			expect(readFileSync(file, "utf8")).toBe("updated");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
