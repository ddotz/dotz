import { type BaseHookInput, logHookError, runHook } from "./lib/io.ts";
import { loadConversationState, pruneOldStateFiles, saveConversationState } from "./lib/state.ts";
import { inDotz } from "../../../harness/gate/host.ts";

interface SessionStartOutput {
	injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
}

await runHook<BaseHookInput, SessionStartOutput>("SessionStart", {}, async (input) => {
	pruneOldStateFiles();

	let driftNotice: string | undefined;
	if (!inDotz()) {
		try {
			const { syncPlugin } = await import("./sync.ts");
			const synced = syncPlugin();
			if (synced.driftedCoreFiles.length > 0) {
				driftNotice = `dotz-core sync: upstream core rules changed (${synced.driftedCoreFiles.join(", ")}). Review your plugin core rules for updates, then run \`gate-ctl.ts ack-core\`.`;
			}
		} catch (error) {
			logHookError("SessionStart sync", error);
		}
	}

	const convId = input.conversationId;
	if (convId && process.env.DONE_GATE_DISABLED !== "1") {
		const state = loadConversationState(convId);
		const candidates = [...new Set([...(input.workspacePaths ?? []), ...(input.cwd ? [input.cwd] : [])])];
		if (candidates.length > 0) {
			const { cachedGitRoot, ensureBaseline, findGitRoot } = await import("../../../harness/hosts/session.ts");
			const signal = AbortSignal.timeout(8_000);
			let changed = false;
			for (const dir of candidates) {
				const repo = cachedGitRoot(state.baselines, dir) ?? (await findGitRoot(dir, signal));
				if (!repo || state.baselines[repo]) continue;
				await ensureBaseline(state, repo, signal);
				changed = true;
			}
			if (changed) {
				state.closed = false;
				saveConversationState(state);
			}
		}
	}

	return driftNotice ? { injectSteps: [{ systemMessage: { systemMessage: driftNotice } }] } : {};
});
