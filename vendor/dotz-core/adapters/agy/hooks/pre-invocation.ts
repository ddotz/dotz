import { existsSync } from "node:fs";
import { type PreInvocationInput, runHook } from "./lib/io.ts";
import { loadConversationState, saveConversationState, stateFilePath } from "./lib/state.ts";

interface PreInvocationOutput {
	injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
}

function shouldSkipPreInvocation(input: PreInvocationInput): boolean {
	const convId = input.conversationId;
	return !convId || !existsSync(stateFilePath(convId));
}

await runHook<PreInvocationInput, PreInvocationOutput>(
	"PreInvocation",
	{},
	(input) => {
		const convId = input.conversationId;
		if (!convId) return {};
		const state = loadConversationState(convId);
		if (state.pendingFeedback.length === 0) return {};
		const combined = state.pendingFeedback.join("\n\n");
		state.pendingFeedback = [];
		saveConversationState(state);
		return {
			injectSteps: [
				{
					systemMessage: {
						systemMessage: combined,
					},
				},
			],
		};
	},
	shouldSkipPreInvocation,
);
