import { resetsInMs } from "./agy-usage.ts";
import type { QuotaLimit } from "./usage-account.ts";
import { parseModelTarget, primaryLimitsFor } from "./usage-primary.ts";

export class ControlError extends Error {
	constructor(message: string, readonly status = 400) {
		super(message);
	}
}

const RESUME_MARGIN_MS = 60_000;
const RESUME_MAX_MS = 8 * 24 * 3600_000;

export function poolRetryAt(err: string): number | undefined {
	const t = Date.parse(err.match(/(?:automatic retry:|blocked \(rate limit\) until)\s*(\d{4}-\d\d-\d\dT[\d:.]+Z)/i)?.[1] ?? "");
	return Number.isFinite(t) ? t : undefined;
}

export function resumeDelay(err: string, limits: QuotaLimit[], at: number, model?: string): { ms: number; reset: boolean } {
	const pool = poolRetryAt(err);
	if (pool !== undefined && pool > at) return { ms: Math.min(pool - at, RESUME_MAX_MS) + RESUME_MARGIN_MS, reset: true };
	const inMs = resetsInMs(err);
	if (inMs !== undefined) return { ms: Math.min(inMs, RESUME_MAX_MS) + RESUME_MARGIN_MS, reset: true };
	const scoped = model !== undefined ? (() => {
		const parsed = parseModelTarget(model);
		return primaryLimitsFor(parsed.provider, limits, parsed.model);
	})() : limits;
	const resets = scoped
		.filter(l => (l.remaining !== null && l.remaining <= 0) || (l.used !== null && l.limit !== null && l.used >= l.limit) || /exhaust|exceed|blocked/i.test(l.status))
		.flatMap(l => (l.resets_at !== null && l.resets_at > at ? [l.resets_at] : []));
	const hint = Number(err.match(/retry-after-ms:\s*(\d+)/)?.[1] ?? Number.NaN);
	const base = resets.length ? Math.max(...resets) - at : Number.isFinite(hint) ? hint : 10 * 60_000;
	return { ms: Math.min(base, RESUME_MAX_MS) + RESUME_MARGIN_MS, reset: resets.length > 0 };
}

export type ProviderErrorKind = "rate" | "owner" | "transient";
const OWNER_ERR_RE = /credit balance|provider is (?:not configured|disabled)|insufficient[_ ]?(?:quota|funds|credits?)|out of credits|requires more credits|billing|payment required|\b402\b|exceeded your current quota|\b401\b|\b403\b|unauthorized|forbidden|authentication[_ ](?:error|failed)|invalid[_ ]?api[_ ]?key|invalid x-api-key|no api key|oauth token|oauth refresh failed|token (?:has )?(?:expired|been revoked)|not logged in|\/login|not a valid model id|model is not supported when using/i;
const RATE_ERR_RE = /429|rate_limit|usage limit|session limit|(?:individual\s+)?quota\s+reached/i;
const POOL_BLOCKED_RE = /accounts? for [\w-]+ (?:are|is) currently blocked \(rate limit|account '[^']+' for [\w-]+ is blocked \(rate limit\)|no credential slots available/i;
const CONTEXT_EXHAUSTED_RE = /context[_ ]length[_ ]exceeded|context[_ ]window[_ ]exceeded|prompt is too long|maximum context length|input is too long|too many (?:input )?tokens|exceeds? (?:the )?(?:provider )?(?:size or )?(?:context|token) (?:limit|window)|input length and [^\n]{0,40} exceed context limit|max(?:imum)? (?:input )?token(?:s| count)? exceeded/i;
const POLICY_REFUSAL_RE = /\brefusal\b|content[_ ]policy(?:[_ ]violation)?|safety[_ ]filter|content[_ ]filter(?:ing)?(?:[_ ]policy)?|prohibited[_ ]content|blocked by (?:safety|content)|violat(?:es?|ing) (?:our )?(?:usage|content|safety) polic(?:y|ies)|model refused (?:the request|to )/i;
const TRANSIENT_ERR_RE = /overloaded|\b5(?:00|02|03|04|29)\b|server error|internal error|bad gateway|service unavailable|gateway time-?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket hang up|other side closed|connection (?:error|reset|closed|lost|ended)|websocket (?:error|closed)|error injected into sse stream|timed? ?out|terminated|invalid (?:native tool call|assistant content) event order/i;

export function classifyProviderError(err: string): ProviderErrorKind | undefined {
	if (POOL_BLOCKED_RE.test(err)) return "rate";
	if (OWNER_ERR_RE.test(err)) return "owner";
	if (RATE_ERR_RE.test(err)) return "rate";
	if (CONTEXT_EXHAUSTED_RE.test(err) || POLICY_REFUSAL_RE.test(err)) return undefined;
	if (TRANSIENT_ERR_RE.test(err)) return "transient";
	return undefined;
}

export const TRANSIENT_RETRIES = 4;
export const transientBackoff = (attempt: number): number => Number(process.env.DOTZ_RETRY_BASE_MS ?? 5000) * 3 ** attempt;
export const OWNER_RETRY_MS = Number(process.env.DOTZ_OWNER_RETRY_MS ?? 30 * 60_000);
