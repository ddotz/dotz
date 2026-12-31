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

test("analyzeAgyEfficiency separates one-time context/turn soft warns from real hook denials while keeping hard limits and post-warn explore blocks counted", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-audit-softwarn-"));
	try {
		const orchId = "55555555-5555-5555-5555-555555555555";
		const workerSoftId = "66666666-6666-6666-6666-666666666666";
		const workerHardId = "77777777-7777-7777-7777-777777777777";
		const errStep = (sec: number, reason: string) => ({
			type: "GENERIC",
			created_at: at(sec),
			status: "ERROR",
			content: `Encountered error in step execution: tool call denied by pre-tool hook: ${reason}`,
		});

		const workerSoftFile = writeTx(dir, workerSoftId, [
			{ type: "PLANNER_RESPONSE", created_at: at(0), input_tokens: 20_000, cache_read_tokens: 250_000, output_tokens: 200, tool_calls: [] },
			...Array.from({ length: 12 }, (_, i) =>
				errStep(10 + i, "서브에이전트 컨텍스트가 275K로 상한(260K)을 넘었어요. 새 탐색을 멈추고 지금까지의 수정·검증을 마무리하거나 현재 상태와 남은 일을 부모에게 보고한 뒤 새 워커로 넘기세요."),
			),
			...Array.from({ length: 4 }, (_, i) =>
				errStep(30 + i, "서브에이전트 턴 수가 60턴으로 경고 상한(60턴)을 넘었어요. 새 탐색을 멈추고 남은 수정·검증을 마무리해 부모에게 보고한 뒤 새 워커로 분할하세요."),
			),
			errStep(40, "백그라운드 작업이 끝나면 시스템이 자동으로 깨워 줍니다. manage_task status로 반복 폴링하지 말고 턴을 끝내 대기하거나 NotificationTimeoutSeconds를 사용하세요."),
		]);

		const softOnly = analyzeAgyEfficiency(
			[{ file: workerSoftFile, label: "워커 soft [agy]", child: true, runtime: "agy", parent: orchId }],
			T0 - 1000,
		)!;
		expect(softOnly.hookSoftWarns).toBe(16);
		expect(softOnly.hookSoftWarnReasons).toEqual({
			"워커 컨텍스트 경고 상한": 12,
			"워커 턴 경고 상한": 4,
		});
		expect(softOnly.hookDenials).toBe(1);
		expect(softOnly.hookDenialReasons).toEqual({ "manage_task status 반복 폴링": 1 });
		expect(agyAuditFindings(softOnly).find(f => f.kind === "훅 거부 반복")).toBeUndefined();
		const softMd = formatAgyEfficiencySection(softOnly).join("\n");
		expect(softMd).toContain("- 훅 거부: 1회 (manage_task status 반복 폴링 x1)");
		expect(softMd).toContain("- 워커 상한 1회 경고: 16회 (워커 컨텍스트 경고 상한 x12, 워커 턴 경고 상한 x4)");

		const workerHardFile = writeTx(dir, workerHardId, [
			{ type: "PLANNER_RESPONSE", created_at: at(0), input_tokens: 20_000, cache_read_tokens: 305_000, output_tokens: 200, tool_calls: [] },
			errStep(50, "서브에이전트 컨텍스트가 325K로 강제 상한(320K)에 도달했어요. 추가 실행·수정은 차단됩니다."),
			errStep(51, "서브에이전트 턴 수가 85턴으로 강제 상한(85턴)에 도달했어요. 추가 실행·수정·탐색은 차단됩니다."),
			errStep(52, "서브에이전트 컨텍스트 경고 이후 신규 탐색(read_file/search_web)은 차단됩니다."),
		]);

		const combined = analyzeAgyEfficiency(
			[
				{ file: workerSoftFile, label: "워커 soft [agy]", child: true, runtime: "agy", parent: orchId },
				{ file: workerHardFile, label: "워커 hard [agy]", child: true, runtime: "agy", parent: orchId },
			],
			T0 - 1000,
		)!;
		expect(combined.hookSoftWarns).toBe(16);
		expect(combined.hookDenials).toBe(4);
		expect(combined.hookDenialReasons).toEqual({
			"manage_task status 반복 폴링": 1,
			"워커 컨텍스트 강제 상한": 1,
			"워커 턴 강제 상한": 1,
			"워커 경고 후 탐색 차단": 1,
		});
		expect(agyAuditFindings(combined).find(f => f.kind === "훅 거부 반복")).toMatchObject({ flag: false, what: "PreToolUse 훅 거부 4회" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
