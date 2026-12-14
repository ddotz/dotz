import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CORRECTIONS_CAP, dropSection, EXTRA_MEMORY_CAP, renderExtraMemory, renderRecentCorrections, renderState, renderUrgentLedger, STATE_CAP, URGENT_LEDGER_CAP } from "./recall-parts.ts";

const PATH = "/data/state.json";

test("renderState: one line per open task, newest first, with next and lane, other keys by name only", () => {
	const raw = JSON.stringify({
		open_tasks: [
			{ id: "t1", what: "ship the port", since: "2026-10-20", next: "run the tests" },
			{ id: "t2", what: "review PR", lane: "pr-review", next: "wait for CI" },
			{ id: "t3", what: "idea" },
		],
		notes: { long: "x".repeat(5000) },
		last_seen: "2026-10-21",
	});
	expect(renderState(raw, PATH)).toBe(
		["open_tasks:", "- t3: idea", "- t2: review PR (next: wait for CI) [lane: pr-review]", "- t1: ship the port (next: run the tests)", "other keys: notes, last_seen"].join("\n"),
	);
});

test("renderState: an oversized state is cut at a line boundary under the cap, with a marker naming the file", () => {
	const open_tasks = Array.from({ length: 200 }, (_, i) => ({ id: `task-${i}`, what: `work item number ${i}`, next: "keep going" }));
	const out = renderState(JSON.stringify({ open_tasks }), PATH);
	expect(out.length).toBeLessThanOrEqual(STATE_CAP);
	const lines = out.split("\n");
	const shown = lines.filter(l => l.startsWith("- ")).length;
	expect(lines.at(-1)).toBe(`[... cut at ${STATE_CAP} characters: ${shown} of 200 tasks shown, ${200 - shown} cut, 0 older than 14 days; close the finished ones in ${PATH}]`);
	expect(lines.at(-2)).toMatch(/^- task-\d+: work item number \d+ \(next: keep going\)$/);
	expect(lines[1]).toMatch(/^- task-199:/);
	expect(out).not.toContain("task-0:");
});

test("renderState: the cut line counts the tasks older than 14 days, by their since or started date", () => {
	const now = Date.parse("2026-11-11T12:00:00Z");
	const open_tasks = Array.from({ length: 100 }, (_, i) => ({ id: `task-${i}`, what: `work item number ${i}`, next: "keep going", ...(i % 2 ? { since: "2026-10-01" } : { started: "2026-11-10" }) }));
	const lines = renderState(JSON.stringify({ open_tasks }), PATH, STATE_CAP, now).split("\n");
	expect(lines.at(-1)).toMatch(/ 50 older than 14 days; /);
});

test("renderState: invalid JSON (or a non-object) falls back to the raw 4000-character slice", () => {
	const broken = `{"open_tasks": [{"id": "t1", "what": "${"y".repeat(5000)}`;
	expect(renderState(broken, PATH)).toBe(broken.slice(0, 4000));
	expect(renderState("[1, 2]", PATH)).toBe("[1, 2]");
});

test("dropSection: removes from the heading to the next ## heading, keeps everything else", () => {
	const mode = ["## Intro", "hello", "", "## Mail and calendar (zele)", "mail rule", "more mail", "", "## Next", "keep"].join("\n");
	expect(dropSection(mode, "## Mail and calendar")).toBe(["## Intro", "hello", "", "## Next", "keep"].join("\n"));
	expect(dropSection("## Intro\n## Mail and calendar (zele)\nlast", "## Mail and calendar")).toBe("## Intro");
	expect(dropSection("## Intro\nno such section", "## Mail and calendar")).toBe("## Intro\nno such section");
});

test("renderExtraMemory truncates a 1.6KB file cleanly to remaining budget instead of dropping it", () => {
	const dir = mkdtempSync(join(tmpdir(), "extra-mem-"));
	try {
		const mem = join(dir, "memory");
		mkdirSync(mem, { recursive: true });
		const body = `# Design Guide\n${"important-note ".repeat(110)}`;
		expect(Buffer.byteLength(body)).toBeGreaterThan(EXTRA_MEMORY_CAP);
		expect(Buffer.byteLength(body)).toBeLessThan(2048);
		writeFileSync(join(mem, "design.md"), body);
		const out = renderExtraMemory(mem);
		expect(out).toContain("[memory/design.md]");
		expect(out).toContain("important-note");
		expect(out).toContain("[... read memory/design.md]");
		expect(out.length).toBeLessThanOrEqual(EXTRA_MEMORY_CAP);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("renderUrgentLedger and renderRecentCorrections format bounded urgent items and deduplicated today corrections", () => {
	const dir = mkdtempSync(join(tmpdir(), "parts-ctx-"));
	const now = Date.parse("2026-12-14T15:00:00+09:00");
	try {
		writeFileSync(join(dir, "ledger.json"), JSON.stringify([
			{ id: "1", what: "세금계산서 발행", due: "2026-12-13", state: "open", source: { kind: "mail" }, created: "2026-12-01T00:00:00Z" },
			{ id: "2", what: "디자인 시안 확정", due: "2026-12-16", next: "피드백 반영", state: "open", source: { kind: "conversation" }, created: "2026-12-02T00:00:00Z" },
			{ id: "3", what: "먼 미래 일정", due: "2026-12-30", state: "open", source: { kind: "conversation" }, created: "2026-12-03T00:00:00Z" },
		]));
		const ledgerOut = renderUrgentLedger(dir, now, URGENT_LEDGER_CAP, { tz: "Asia/Seoul" });
		expect(ledgerOut).toContain("OVERDUE 2026-12-13");
		expect(ledgerOut).toContain("디자인 시안 확정");
		expect(ledgerOut).not.toContain("먼 미래 일정");
		expect(ledgerOut.length).toBeLessThanOrEqual(URGENT_LEDGER_CAP);

		writeFileSync(join(dir, "corrections.jsonl"), [
			JSON.stringify({ ts: "2026-12-13T23:00:00+09:00", topic: "copy", conv: "main", text: "어제 실수" }),
			JSON.stringify({ ts: "2026-12-14T10:00:00+09:00", topic: "ui", conv: "main", text: "중복 실수" }),
			JSON.stringify({ ts: "2026-12-14T11:00:00+09:00", topic: "ui", conv: "main", text: "중복 실수" }),
			JSON.stringify({ ts: "2026-12-14T12:00:00+09:00", topic: "copy", conv: "main", text: "문구 간결하게" }),
		].join("\n") + "\n");
		const corrOut = renderRecentCorrections(dir, now, CORRECTIONS_CAP, { tz: "Asia/Seoul" });
		expect(corrOut).not.toContain("어제 실수");
		expect(corrOut).toContain("문구 간결하게");
		expect(corrOut.split("중복 실수")).toHaveLength(2);
		expect(corrOut.length).toBeLessThanOrEqual(CORRECTIONS_CAP);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
