import { createHash } from "node:crypto";
import { logHookError, type PostToolUseInput, runHook } from "./lib/io.ts";
import { addSkillRead, loadConversationState, queueFeedback, saveConversationState } from "./lib/state.ts";
import { classifyTool, commandOf, extractSkillReads, isNonEvidenceAgyTool, targetPathOf, toOmpToolCall } from "./lib/tool-map.ts";
import { inDotz } from "../../../harness/gate/host.ts";
import { FAILURE_HISTORY, FAILURE_NO_NEXT } from "../../../harness/guard/failures.ts";
import { failureStreak } from "../../../harness/guard/loops.ts";
import { repeatArgsDigest } from "../../../harness/guard/repeat.ts";
import { isReadOnlyShell } from "../../../harness/hosts/readonly.ts";

const NON_EVIDENCE_CALL = { tool: "read", input: {} };
const MAX_HISTORY_TEXT = 512;

function parseExitCode(errorText: string | undefined): number {
	if (!errorText?.trim()) return 0;
	const match = /exit(?:\s+status|\s+code)?\s+(\d+)/i.exec(errorText);
	return match ? Number(match[1]) : 1;
}

function shouldSkipPost(input: PostToolUseInput): boolean {
	const toolName = input.toolCall?.name ?? "";
	if (!toolName) return true;
	const kind = classifyTool(toolName);
	if (kind === "shell") {
		const cmd = commandOf(input.toolCall?.args) ?? "";
		return !(input.error?.trim()) && isReadOnlyShell(cmd);
	}
	if (kind === "edit" || kind === "write" || kind === "subagent" || kind === "swarm") return false;
	if (kind === "read") return inDotz() || extractSkillReads(toolName, input.toolCall?.args).length === 0;
	return kind === "search" || isNonEvidenceAgyTool(toolName);
}

await runHook<PostToolUseInput, Record<string, unknown>>("PostToolUse", {}, async (input) => {
	const toolName = input.toolCall?.name ?? "";
	const args = input.toolCall?.args ?? {};
	const cwd = input.cwd || input.workspacePaths?.[0] || process.cwd();
	const convId = input.conversationId || "default";
	const kind = classifyTool(toolName);
	const omp = toOmpToolCall(toolName, args);
	const hasError = Boolean(input.error?.trim());
	const gateDisabled = process.env.DONE_GATE_DISABLED === "1";
	const needsTexts = !gateDisabled && !inDotz() && (kind === "edit" || kind === "write") && !hasError;

	const state = loadConversationState(convId, needsTexts);
	const { baselineTextAt, cachedGitRoot, ensureBaseline, findGitRoot, recordShellWrites, recordToolCall, repoRelativePath } = await import("../../../harness/hosts/session.ts");
	let editedSource: { repo: string; rel: string } | undefined;
	if (!gateDisabled && (kind === "edit" || kind === "write") && !hasError) {
		const absPath = targetPathOf(args, cwd);
		const signal = AbortSignal.timeout(8_000);
		const repo = absPath ? (cachedGitRoot(state.baselines, absPath) ?? (await findGitRoot(absPath, signal))) : undefined;
		const rel = repo && absPath ? repoRelativePath(repo, absPath) : undefined;
		if (repo && rel) {
			await ensureBaseline(state, repo, signal);
			editedSource = { repo, rel };
		}
	}
	recordToolCall(state, isNonEvidenceAgyTool(toolName) ? NON_EVIDENCE_CALL : omp, editedSource);

	const callId = String(input.toolCall?.id ?? "");
	const digest = repeatArgsDigest(toolName, args);
	const matched = [...state.repeat.calls].reverse().find((c) => (callId ? c.id === callId : !c.result && c.tool === toolName && c.args === digest));
	if (matched) {
		const sig = hasError ? `err:${input.error}` : "ok";
		matched.result = createHash("sha256").update(sig).digest("hex").slice(0, 16);
	}

	for (const skill of extractSkillReads(toolName, args)) {
		addSkillRead(state, skill);
	}

	if (kind === "shell") {
		const cmd = commandOf(args) ?? "";
		if (!gateDisabled && callId) {
			const passed = !hasError && cmd ? cmd : undefined;
			const failures = await recordShellWrites(state, callId, AbortSignal.timeout(4_000), passed);
			if (failures.length > 0) logHookError("PostToolUse shell writes", failures.join("; "));
		}
		if (cmd) {
			const exitCode = parseExitCode(input.error);
			const firstErrorLine = (input.error ?? "").split("\n").find((l) => l.trim().length > 0) ?? "";
			state.failures.history = [
				...state.failures.history,
				{ command: cmd.slice(0, MAX_HISTORY_TEXT), exitCode, firstErrorLine: firstErrorLine.slice(0, MAX_HISTORY_TEXT) },
			].slice(-FAILURE_HISTORY);
			const streak = failureStreak(state.failures.history, FAILURE_NO_NEXT);
			if (!streak.notice) {
				state.failures.blocked = false;
				state.failures.told = false;
			} else if (!state.failures.told) {
				state.failures.told = true;
				queueFeedback(state, `dotz-core: ${streak.notice}`);
			}
		}
	}

	if (editedSource && !inDotz() && !gateDisabled) {
		const { repo, rel } = editedSource;
		const baseline = state.baselines[repo];
		const [{ acceptedTextAt }, { baseRef }, { realStages, runStages }] = await Promise.all([
			import("../../../harness/gate/accepted-gate.ts"),
			import("../../../harness/gate/snapshot.ts"),
			import("../../../harness/gate/stages.ts"),
		]);
		const run = await runStages(
			realStages,
			{
				repo,
				base: baseRef(baseline.snapshot),
				files: [rel],
				baseText: baselineTextAt(baseline, repo),
				toolEdited: new Set([rel]),
				acceptedText: acceptedTextAt(repo),
			},
			AbortSignal.timeout(8_000),
		);
		const findings = [...run.escape, ...run.rules, ...run.defaults];
		if (findings.length > 0) {
			const lines = findings.slice(0, 6).map((f) => `- [${f.stage}:${f.class}] ${f.message}`);
			if (findings.length > 6) lines.push(`- ... and ${findings.length - 6} more`);
			queueFeedback(state, `done-gate edit feedback on ${rel}:\n${lines.join("\n")}\nFix these before finishing.`);
		}
	}

	saveConversationState(state, false);
	return {};
}, shouldSkipPost);
