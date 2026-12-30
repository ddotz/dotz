import { expect, test } from "bun:test";
import { failsOver } from "./fallback.ts";
import { classifyProviderError } from "./provider-errors.ts";

test("classifyProviderError returns undefined for context exhaustion even when mixed with 5xx or internal error", () => {
	const cases = [
		"500 internal error: context_length_exceeded",
		"500: prompt is too long: 215000 tokens > 200000 maximum",
		"Internal server error: maximum context length is 128000 tokens",
		"503 service unavailable: input is too long for this model",
		"500 internal error: request exceeds the context window",
		"server error: input length and max_tokens exceed context limit",
		"The provider rejected this turn because its input exceeds the provider size or context limit.",
	];
	for (const err of cases) {
		const kind = classifyProviderError(err);
		expect([err, kind]).toEqual([err, undefined]);
		expect(failsOver(kind)).toBe(false);
	}
});

test("classifyProviderError returns undefined for explicit policy refusal even when mixed with 5xx or internal error", () => {
	const cases = [
		"500 internal error: content_policy_violation",
		"500 server error: blocked by safety filter",
		"internal error: model returned refusal",
		"500: Output blocked by content filtering policy",
		"500 internal error: PROHIBITED_CONTENT",
		"server error: violates our safety policy",
	];
	for (const err of cases) {
		const kind = classifyProviderError(err);
		expect([err, kind]).toEqual([err, undefined]);
		expect(failsOver(kind)).toBe(false);
	}
});

test("classifyProviderError preserves transient, rate, and owner classifications", () => {
	const cases: [string, ReturnType<typeof classifyProviderError>][] = [
		["500 Internal Server Error", "transient"],
		["503 Service Unavailable", "transient"],
		["ECONNREFUSED 127.0.0.1:443", "transient"],
		["connect ETIMEDOUT", "transient"],
		["overloaded_error", "transient"],
		["429 Too Many Requests", "rate"],
		["402 payment required", "owner"],
		["401 invalid_api_key", "owner"],
	];
	for (const [err, expected] of cases) {
		expect([err, classifyProviderError(err)]).toEqual([err, expected]);
	}
});
