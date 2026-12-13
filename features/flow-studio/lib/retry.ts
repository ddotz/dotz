import { softenPromptForRetry, type MediaKind } from "./meta-prompt.ts";

export type PolicyRetryAttempt = {
	attempt: number;
	prompt: string;
	ok: boolean;
	reason?: string;
	message?: string;
};

export function runWithPolicyRetry<T extends { ok: boolean; reason?: string; message?: string }>(opts: {
	initialPrompt: string;
	kind: MediaKind;
	maxPolicyRetries?: number;
	runAttempt: (prompt: string, attemptIndex: number) => { result: T; exitCode: number };
}): {
	result: T;
	exitCode: number;
	finalPrompt: string;
	attempts: PolicyRetryAttempt[];
} {
	const maxRetries = Math.max(0, Math.min(2, opts.maxPolicyRetries ?? 2));
	const attempts: PolicyRetryAttempt[] = [];
	let currentPrompt = opts.initialPrompt;
	let lastRun = opts.runAttempt(currentPrompt, 0);

	attempts.push({
		attempt: 1,
		prompt: currentPrompt,
		ok: lastRun.result.ok,
		...(lastRun.result.reason ? { reason: lastRun.result.reason } : {}),
		...(lastRun.result.message ? { message: lastRun.result.message } : {}),
	});

	for (let retry = 1; retry <= maxRetries; retry++) {
		if (lastRun.result.ok || lastRun.result.reason !== "policy_blocked") {
			break;
		}
		const retryStage: 1 | 2 = retry === 1 ? 1 : 2;
		currentPrompt = softenPromptForRetry(opts.initialPrompt, retryStage, opts.kind, lastRun.result.message);
		lastRun = opts.runAttempt(currentPrompt, retry);
		attempts.push({
			attempt: retry + 1,
			prompt: currentPrompt,
			ok: lastRun.result.ok,
			...(lastRun.result.reason ? { reason: lastRun.result.reason } : {}),
			...(lastRun.result.message ? { message: lastRun.result.message } : {}),
		});
	}

	return {
		result: lastRun.result,
		exitCode: lastRun.exitCode,
		finalPrompt: currentPrompt,
		attempts,
	};
}
