import { inDotz } from "../../../harness/gate/host.ts";
import { type StopInput, logHookError, runHook } from "./lib/io.ts";
import { rulesDir } from "./lib/paths.ts";
import { hasSessionOwned, hydrateConversationTexts, loadConversationState, saveConversationState } from "./lib/state.ts";

interface StopOutput {
	decision?: "continue" | "allow";
	reason?: string;
}

const STOP_TIMEOUT_MS = 70_000;

function formatAgyAskRefusal(lines: string[]): string {
	return [
		"Your last reply asks the user to decide or answer something in its text. Every question or decision for the user goes through the `ask_question` tool as a form, never in the reply. Lines that ask:",
		...lines.slice(0, 5),
		...(lines.length > 5 ? [`... and ${lines.length - 5} more`] : []),
		"Call the `ask_question` tool now: one form that holds every open question, each with its options and the recommended option first with `(Recommended)`. Then write the final report again without the question.",
	].join("\n");
}

function shouldSkipStop(input: StopInput): boolean {
	if (process.env.DONE_GATE_DISABLED === "1") return true;
	if (input.fullyIdle === false) return true;
	if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return true;
	if (inDotz() && !process.env.DOTZ_LANE) return true;
	return false;
}

await runHook<StopInput, StopOutput>(
	"Stop",
	{},
	async (input) => {
		const convId = input.conversationId || "default";
		const state = loadConversationState(convId, false);
		if (!state.waiver && hasSessionOwned(state)) hydrateConversationTexts(state);
		const [{ judgeStop }, { pinnedScript }, { readTranscriptSummary }] = await Promise.all([
			import("../../../harness/hosts/stop.ts"),
			import("../../../harness/gate/report.ts"),
			import("./lib/transcript.ts"),
		]);
		const pinned = pinnedScript(rulesDir());
		const needUserScript = !inDotz() && pinned === undefined;
		const transcript = readTranscriptSummary(input.transcriptPath, input.lastUserInput, { needUserScript });
		const verdict = await judgeStop({
			state,
			conversationId: convId,
			turnKey: transcript.turnKey,
			reply: transcript.lastReply,
			userScript: pinned ?? transcript.userScript,
			askRefusal: formatAgyAskRefusal,
			signal: AbortSignal.timeout(STOP_TIMEOUT_MS),
		});
		if (verdict.kind === "allow") {
			state.closed = true;
			state.shellProbes = {};
			state.shellProbeAt = {};
			state.shellProbeCwd = {};
			state.shellProbeStashes = undefined;
		}
		saveConversationState(state, false);
		if (verdict.kind === "refuse") return { decision: "continue", reason: verdict.reason };
		if (verdict.notice) logHookError("Stop notice", verdict.notice);
		return {};
	},
	shouldSkipStop,
);
