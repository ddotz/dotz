import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Src } from "./session-sources.ts";
import { analyzeRuntimeTools, formatRuntimeToolsSection, runtimeToolFindings } from "./token-audit-tools.ts";

describe("token-audit-tools", () => {
	test("aggregates OmO, omp, and Claude tool metrics, duplicate reads, and findings", () => {
		const dir = mkdtempSync(join(tmpdir(), "dotz-audit-tools-"));
		try {
			const now = Date.now();
			const omoFile = join(dir, "omo.jsonl");
			const omoLines: string[] = [];
			omoLines.push(
				JSON.stringify({
					timestamp: now,
					message: {
						role: "assistant",
						content: [
							{ type: "toolCall", id: "r1", name: "read", arguments: { path: "/repo/a.ts", offset: 1, limit: 50 } },
							{ type: "toolCall", id: "r2", name: "read", arguments: { path: "/repo/a.ts", offset: 1, limit: 50 } },
						],
					},
				}),
			);
			for (let i = 0; i < 10; i++) {
				omoLines.push(
					JSON.stringify({
						timestamp: now,
						message: { role: "assistant", content: [{ type: "toolCall", id: `e${i}`, name: "eval", arguments: { code: "git push | tail" } }] },
					}),
					JSON.stringify({
						timestamp: now,
						message: {
							role: "toolResult",
							toolCallId: `e${i}`,
							toolName: "eval",
							isError: true,
							content: [{ type: "text", text: "orchestrator-guard: in `git push ... | tail` the status is the last command's" }],
						},
					}),
				);
			}
			writeFileSync(omoFile, `${omoLines.join("\n")}\n`);

			const claudeFile = join(dir, "claude.jsonl");
			writeFileSync(
				claudeFile,
				[
					JSON.stringify({
						timestamp: new Date(now).toISOString(),
						message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "echo hi" } }] },
					}),
					JSON.stringify({
						timestamp: new Date(now).toISOString(),
						message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "x".repeat(25_000) }] },
					}),
				].join("\n") + "\n",
			);

			const srcs: Src[] = [
				{ file: omoFile, label: "OmO 오케스트레이터", child: false, runtime: "omo" },
				{ file: claudeFile, label: "Claude 오케스트레이터", child: false, runtime: "claude" },
			];
			const summary = analyzeRuntimeTools(srcs, now - 60_000);
			expect(summary).toBeDefined();
			expect(summary!.omo.toolCalls).toBe(12);
			expect(summary!.omo.readCalls).toBe(2);
			expect(summary!.omo.dupExactReads).toBe(1);
			expect(summary!.omo.guardBlocks).toBe(10);
			expect(summary!.claude.toolCalls).toBe(1);
			expect(summary!.claude.oversizedOut).toBe(1);

			const section = formatRuntimeToolsSection(summary).join("\n");
			expect(section).toContain("## 런타임별 툴콜 효율 (OmO · omp · Claude)");
			expect(section).toContain("파이프 종료코드 은폐");

			const findings = runtimeToolFindings(summary);
			expect(findings.some(f => f.kind === "가드 차단" && f.flag === true)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
