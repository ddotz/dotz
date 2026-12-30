import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Src } from "./session-sources.ts";
import { agyAuditFindings, analyzeAgyEfficiency, formatAgyEfficiencySection } from "./token-audit-agy.ts";

const T0 = Date.UTC(2026, 11, 30, 10, 0, 0);
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

function writeTx(dir: string, id: string, lines: Record<string, unknown>[]): string {
	const file = join(dir, "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl");
	mkdirSync(join(dir, "antigravity-cli", "brain", id, ".system_generated", "logs"), { recursive: true });
	writeFileSync(file, `${lines.map(l => JSON.stringify(l)).join("\n")}\n`);
	return file;
}

test("analyzeAgyEfficiency separates dotz vs vanilla agy, tracks hook denials, worker dup reads, and subagent model distribution", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-audit-eff-"));
	try {
		const orchId = "11111111-1111-1111-1111-111111111111";
		const workerId = "22222222-2222-2222-2222-222222222222";
		const vanillaId = "33333333-3333-3333-3333-333333333333";

		const orchFile = writeTx(dir, orchId, [
			{
				type: "PLANNER_RESPONSE",
				created_at: at(0),
				input_tokens: 45_000,
				cache_read_tokens: 0,
				output_tokens: 800,
				tool_calls: [
					{ name: "invoke_subagent", args: { TypeName: '"dotz-worker"', Model: '"Gemini Neon (High)"' } },
					{ name: "invoke_subagent", args: { TypeName: '"research"', Model: '"Gemini Helium (High)"' } },
				],
			},
			...Array.from({ length: 10 }, (_, i) => ({
				type: "GENERIC",
				created_at: at(10 + i),
				status: "ERROR",
				content: `Created At: ${at(10 + i)}\nEncountered error in step execution: tool call denied by pre-tool hook: 단독 셸 검색 명령(rg) 대신 mcp_dotz_dotz_search 도구를 사용하세요.`,
			})),
			{
				type: "PLANNER_RESPONSE",
				created_at: at(30),
				input_tokens: 2_000,
				cache_read_tokens: 48_000,
				output_tokens: 500,
				tool_calls: [],
			},
		]);

		const orchFile2 = writeTx(dir, "44444444-4444-4444-4444-444444444444", [
			{
				type: "PLANNER_RESPONSE",
				created_at: at(40),
				input_tokens: 43_000,
				cache_read_tokens: 0,
				output_tokens: 400,
				tool_calls: [],
			},
		]);

		const workerFile = writeTx(dir, workerId, [
			{
				type: "PLANNER_RESPONSE",
				created_at: at(5),
				input_tokens: 12_000,
				cache_read_tokens: 0,
				output_tokens: 300,
				tool_calls: [{ name: "read_file", args: { Path: '"/repo/a.ts"', StartLine: 1, EndLine: 100 } }],
			},
			{
				type: "PLANNER_RESPONSE",
				created_at: at(15),
				input_tokens: 2_000,
				cache_read_tokens: 14_000,
				output_tokens: 300,
				tool_calls: [{ name: "read_file", args: { Path: '"/repo/a.ts"', StartLine: 10, EndLine: 50 } }],
			},
			{
				type: "PLANNER_RESPONSE",
				created_at: at(25),
				input_tokens: 2_000,
				cache_read_tokens: 16_000,
				output_tokens: 300,
				tool_calls: [{ name: "read_file", args: { Path: '"/repo/a.ts"', StartLine: 80, EndLine: 150 } }],
			},
			{
				type: "PLANNER_RESPONSE",
				created_at: at(35),
				input_tokens: 2_000,
				cache_read_tokens: 18_000,
				output_tokens: 300,
				tool_calls: [
					{ name: "edit_file", args: { Path: '"/repo/a.ts"' } },
					{ name: "read_file", args: { Path: '"/repo/a.ts"', StartLine: 1, EndLine: 100 } },
				],
			},
		]);

		const vanillaFile = writeTx(dir, vanillaId, [
			{
				type: "PLANNER_RESPONSE",
				created_at: at(0),
				input_tokens: 12_000,
				cache_read_tokens: 0,
				output_tokens: 500,
				tool_calls: [],
			},
			{
				type: "PLANNER_RESPONSE",
				created_at: at(20),
				input_tokens: 1_000,
				cache_read_tokens: 13_000,
				output_tokens: 500,
				tool_calls: [],
			},
		]);

		const srcs: Src[] = [
			{ file: orchFile, label: "오케스트레이터 11111111 [agy]", child: false, runtime: "agy", target: "orchestrator" },
			{ file: orchFile2, label: "오케스트레이터 44444444 [agy]", child: false, runtime: "agy", target: "orchestrator" },
			{ file: workerFile, label: "워커 22222222 [agy]", child: true, runtime: "agy", parent: orchId },
			{ file: vanillaFile, label: "agy 33333333 [agy]", child: false, runtime: "agy" },
		];

		const eff = analyzeAgyEfficiency(srcs, T0 - 1000)!;
		expect(eff.groups["dotz:orch"].sessions).toBe(2);
		expect(eff.groups["dotz:orch"].turn1Ctx).toEqual([45_000, 43_000]);
		expect(eff.groups["dotz:worker"].sessions).toBe(1);
		expect(eff.groups["vanilla:agy"].sessions).toBe(1);
		expect(eff.groups["vanilla:agy"].turn1Ctx).toEqual([12_000]);
		expect(eff.hookDenials).toBe(10);
		expect(eff.hookDenialReasons["단독 셸 검색(rg/grep) -> dotz_search"]).toBe(10);
		expect(eff.workerSingleTurns).toBe(3);
		expect(eff.workerMultiTurns).toBe(1);
		expect(eff.workerTotalReads).toBe(4);
		expect(eff.workerExactDupReads).toBe(1);
		expect(eff.workerOverlapDupReads).toBe(1);
		expect(eff.invokeModels).toEqual({ "Gemini Neon (High)": 1, "Gemini Helium (High)": 1 });

		const findings = agyAuditFindings(eff);
		expect(findings.find(f => f.kind === "훅 거부 반복")).toMatchObject({ flag: true });
		expect(findings.find(f => f.kind === "초기 컨텍스트 증가")).toMatchObject({ flag: false });

		const md = formatAgyEfficiencySection(eff).join("\n");
		expect(md).toContain("## agy 효율 계기판 (dotz vs 바닐라)");
		expect(md).toContain("dotz 오케스트레이터");
		expect(md).toContain("바닐라 agy");
		expect(md).toContain("훅 거부: 10회");
		expect(md).toContain("Gemini Helium (High) 1회");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
