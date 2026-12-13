// The handover into a fresh session: the previous session's last compaction summary comes first, the recent exchanges fill what is left, the whole is cut at its budget.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfg } from "./config.ts";
import { SUMMARY_MAX_CHARS } from "./compact-instructions.ts";
import { msg } from "./i18n.ts";
import { LANE_HANDOVER_MAX_CHARS, laneHandoverBlock } from "./lanerun.ts";
import { dir as laneDir } from "./lanestate.ts";
import { HANDOVER_MAX_CHARS, handover } from "./orchestrator-parts.ts";
import { adapters } from "./runtime/index.ts";
import { omo } from "./runtime/omo.ts";
import { lastCompactionSummary, summaryStale } from "./runtime/omo-summary.ts";
import type { RuntimeAdapter } from "./runtime/types.ts";

const runtime = (exchanges: string | undefined, summary?: string): RuntimeAdapter => ({ recentExchanges: () => exchanges, lastCompactionSummary: summary === undefined ? undefined : () => summary }) as unknown as RuntimeAdapter;
const turns = (n: number) => Array.from({ length: n }, (_, i) => `${i % 2 ? "YOU" : "IN"}: turn ${String(i).padStart(3, "0")} ${"x".repeat(180)}`).join("\n\n");

test("the summary of the last compaction is read from the session file, the newest entry wins, and text that only looks like an entry is not one", () => {
	const dir = mkdtempSync(join(tmpdir(), "summary-"));
	const file = join(dir, "s.jsonl");
	const line = (o: unknown) => `${JSON.stringify(o)}\n`;
	writeFileSync(file, line({ type: "message", message: { role: "user", content: '{"type":"compaction","summary":"FAKE"}' } }) + line({ type: "compaction", summary: "first summary" }) + line({ type: "message", message: { role: "assistant", content: "ok" } }) + line({ type: "compaction", summary: "second summary" }) + line({ type: "message", message: { role: "user", content: "after" } }));
	expect(lastCompactionSummary(file)).toBe("second summary");
	expect(omo.lastCompactionSummary?.(file)).toBe("second summary");
	writeFileSync(file, line({ type: "message", message: { role: "user", content: '{"type":"compaction","summary":"FAKE"}' } }));
	expect(lastCompactionSummary(file)).toBeUndefined();
	expect(lastCompactionSummary(join(dir, "missing.jsonl"))).toBeUndefined();
	rmSync(dir, { recursive: true, force: true });
});

test("the handover carries the summary, then the recent exchanges, and a runtime without a summary reader leaves it out", () => {
	const text = handover(runtime("IN: hello\n\nYOU: hi", "THE-SUMMARY"), "/prev.jsonl");
	expect(text).toContain("THE-SUMMARY");
	expect(text.indexOf("THE-SUMMARY")).toBeLessThan(text.indexOf("IN: hello"));
	const plain = handover(runtime("IN: hello\n\nYOU: hi"), "/prev.jsonl");
	expect(plain).toContain("IN: hello");
	expect(plain).not.toContain("THE-SUMMARY");
	expect(handover(runtime(undefined, "THE-SUMMARY"), "/prev.jsonl")).toBe("");
});

test("a summary longer than the compaction cap is cut at the cap, and the whole handover is cut at its budget keeping the newest exchanges whole", () => {
	const summary = `HEAD${"s".repeat(SUMMARY_MAX_CHARS * 2)}TAIL`;
	const text = handover(runtime(turns(120), summary), "/prev.jsonl");
	expect(text.length).toBeLessThanOrEqual(HANDOVER_MAX_CHARS);
	expect(text).toContain("HEAD");
	expect(text).not.toContain("TAIL");
	expect(text.match(/s+/g)!.reduce((n, m) => Math.max(n, m.length), 0)).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
	expect(text).toContain("turn 119");
	expect(text).not.toContain("turn 000");
	const first = text.match(/(IN|YOU): turn (\d{3})/g)![0];
	expect(first.startsWith("IN: ") || first.startsWith("YOU: ")).toBe(true);
	expect(text.match(/(?:IN|YOU): turn \d{3} x{180}/g)!.length).toBe(text.match(/turn \d{3}/g)!.length);
});

test("the summary is stale when a real exchange follows the latest compaction entry, or exchanges exist and there is no entry; keepalive pings and silent answers do not count", () => {
	const dir = mkdtempSync(join(tmpdir(), "stale-"));
	const file = join(dir, "s.jsonl");
	const line = (o: unknown) => `${JSON.stringify(o)}\n`;
	const msg = (role: "user" | "assistant", text: string) => line({ type: "message", message: { role, content: role === "user" ? text : [{ type: "text", text }], stopReason: role === "assistant" ? "stop" : undefined } });
	const check = (body: string) => {
		writeFileSync(file, body);
		return [summaryStale(file), omo.summaryStale?.(file)];
	};
	const compaction = line({ type: "compaction", summary: "summary" });
	expect(check(msg("user", "hello") + msg("assistant", "hi"))).toEqual([true, true]);
	expect(check(msg("user", "hello") + compaction)).toEqual([false, false]);
	expect(check(msg("user", "hello") + compaction + msg("user", "after") + msg("assistant", "done"))).toEqual([true, true]);
	expect(check(msg("user", "hello") + compaction + msg("user", "[keepalive] ping") + msg("assistant", "ok") + msg("assistant", "-") + msg("assistant", "[later]"))[0]).toBe(false);
	expect(check(msg("user", "hello") + line({ type: "compaction", summary: "old" }) + msg("user", "mid") + compaction)[0]).toBe(false);
	expect(check("")[0]).toBe(false);
	expect(summaryStale(join(dir, "missing.jsonl"))).toBe(false);
	rmSync(dir, { recursive: true, force: true });
});

test("laneHandoverBlock returns empty when previous is missing, includes summary + capped report.md + trimmed exchanges within 10K with one retainNudge", () => {
	expect(laneHandoverBlock("missing-lane", undefined)).toBe("");

	const laneName = "handover-block-budget";
	const ldir = laneDir(laneName);
	mkdirSync(ldir, { recursive: true });
	const reportText = `REPORT_HEAD ${"r".repeat(3000)} REPORT_TAIL`;
	writeFileSync(join(ldir, "report.md"), reportText);

	const tmp = mkdtempSync(join(tmpdir(), "lane-ho-"));
	const prev = join(tmp, "prev.jsonl");
	writeFileSync(prev, "{}\n");

	const savedLanes = cfg.lanes;
	const longSummary = `SUM_HEAD ${"s".repeat(6000)} SUM_TAIL`;
	adapters.fakeLaneHo = runtime(turns(120), longSummary);
	cfg.lanes = { ...cfg.lanes, runtime: "fakeLaneHo" };
	try {
		const out = laneHandoverBlock(laneName, prev);
		expect(out.length).toBeLessThanOrEqual(LANE_HANDOVER_MAX_CHARS);
		expect(out).toContain(`[handover] The previous conversation (${prev}) was rotated.`);
		expect(out).toContain("SUM_HEAD");
		expect(out).toContain("SUM_TAIL");
		expect(out).toContain("REPORT_HEAD");
		expect(out).toContain("REPORT_TAIL");
		const repStart = out.indexOf("REPORT_HEAD");
		const repEnd = out.indexOf("REPORT_TAIL") + "REPORT_TAIL".length;
		expect(repEnd - repStart).toBeLessThanOrEqual(1_500);
		expect(out).toContain("turn 119");
		expect(out).not.toContain("turn 000");
		expect(out.split(msg().retainNudge).length - 1).toBe(1);
	} finally {
		delete adapters.fakeLaneHo;
		cfg.lanes = savedLanes;
		rmSync(ldir, { recursive: true, force: true });
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("laneHandoverBlock reads cross-runtime omp session via source adapter when target runtime is agy", () => {
	const laneName = "handover-cross-rt";
	const tmp = mkdtempSync(join(tmpdir(), "lane-cross-"));
	const prev = join(tmp, "omp-session.jsonl");
	const line = (o: unknown) => `${JSON.stringify(o)}\n`;
	writeFileSync(
		prev,
		line({ type: "compaction", summary: "OMP_COMPACT_SUMMARY" }) +
			line({ type: "message", message: { role: "user", content: "cross runtime question" } }) +
			line({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "cross runtime answer" }] } }),
	);
	const savedLanes = cfg.lanes;
	cfg.lanes = { ...cfg.lanes, runtime: "agy" };
	try {
		const out = laneHandoverBlock(laneName, prev, "omp");
		expect(out).toContain("OMP_COMPACT_SUMMARY");
		expect(out).toContain("IN: cross runtime question");
		expect(out).toContain("YOU: cross runtime answer");
		expect(out.split(msg().retainNudge).length - 1).toBe(1);
	} finally {
		cfg.lanes = savedLanes;
		rmSync(tmp, { recursive: true, force: true });
	}
});
