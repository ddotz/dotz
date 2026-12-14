// The orchestrator stopped working on errors (its automatic retries gave up): what the owner is told, how the owner's
// answer is read, and the one automatic resume once the model is reachable again. Detection itself is in orchestrator.ts
// (orch.error); this file has no model calls. The web banner reads orch.error from /api/state (web/js/40-orch-error.js).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cardAnswer, cardsEn, cardsKo, fitSubject } from "./card-text.ts";
import { cardBlock } from "./choices.ts";
import { DATA_DIR, TZ, writeAtomic } from "./config.ts";
import { msg } from "./i18n.ts";
import { parseModelTarget } from "./usage-primary.ts";

export type OrchError = { since: string; kind: "timeout" | "dns" | "network" | "overload" | "crash" | "other"; text: string; raw: string; waiting?: boolean; probed?: boolean; probeAttempts?: number; probeNextAt?: number };

// The last raw error as one plain Korean line (a provider's error strings mean nothing to the owner).
export function plainError(raw: string): Pick<OrchError, "kind" | "text"> {
	if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|\bdns\b/i.test(raw)) return { kind: "dns", text: "네트워크(DNS)가 안 돼요" };
	if (/timed? ?out|timeout|ETIMEDOUT/i.test(raw)) return { kind: "timeout", text: "모델 연결이 계속 시간 초과로 끊겨요" };
	if (/ECONN|fetch failed|network|socket|other side closed|connection|terminated/i.test(raw)) return { kind: "network", text: "네트워크 연결이 계속 끊겨요" };
	if (/overload|\b5\d\d\b|server error|bad gateway|unavailable/i.test(raw)) return { kind: "overload", text: "모델 서버가 계속 바빠요" };
	if (/exited repeatedly/i.test(raw)) return { kind: "crash", text: "어시스턴트 프로세스가 계속 죽어요" };
	return { kind: "other", text: "모델 오류가 계속돼요" };
}

const hm = (iso: string) => new Date(iso).toLocaleTimeString("ko-KR", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });

// The one [ask] per error episode: Discord shows buttons for the choice block, the web a decision card, push the ask kind.
export function errorAsk(name: string, e: OrchError): string {
	const t = msg().orchError, who = name.trim() || t.assistant;
	const card = cardBlock({ subject: fitSubject(who, t.question), question: t.question, evidence: [t.what(e), t.since(hm(e.since)), t.retried], options: [{ name: t.restart, result: t.restartResult }, { name: t.wait, result: t.waitResult }] });
	return `${t.lead(who)}\n${card}`;
}

// The ask waits (owner 2026-10-29: "장애 알림이 너무 자주 와요"; 7 of 9 asks in a week ended on their own, 3 of them within 20
// minutes): the error watch below resumes by itself, so an episode that ends inside the hold leaves one worklog line and no
// alert. A new episode within ERROR_ASK_COOLDOWN_MS of the last ask sent waits longer: the owner already knows the model is flaky.
export const ERROR_ASK_HOLD_MS = 20 * 60_000;
export const ERROR_ASK_REPEAT_HOLD_MS = 60 * 60_000;
export const ERROR_ASK_COOLDOWN_MS = 6 * 3600_000;
export const errorAskFile = () => join(DATA_DIR, "error-ask.json");
export function errorAskHold(now = Date.now()): number {
	let last = 0;
	try {
		last = Number(JSON.parse(readFileSync(errorAskFile(), "utf8")).at) || 0;
	} catch {}
	return now - last < ERROR_ASK_COOLDOWN_MS ? ERROR_ASK_REPEAT_HOLD_MS : ERROR_ASK_HOLD_MS;
}
export const noteErrorAsked = (at = Date.now()): void => writeAtomic(errorAskFile(), `${JSON.stringify({ at })}\n`);

// The owner's answer to that ask (a Discord button click or the web card types it); only read while an error is on.
export function errorAnswer(text: string): "restart" | "wait" | undefined {
	const n = cardAnswer(text, [msg().orchError, cardsKo.orchError, cardsEn.orchError].map(t => [t.restart, t.wait]));
	return n === 1 ? "restart" : n === 2 ? "wait" : undefined;
}

export function providerEndpoint(providerOrModel?: string): string {
	const raw = providerOrModel?.trim();
	if (raw && /^https?:\/\//i.test(raw)) return raw;
	const parsed = raw ? parseModelTarget(raw) : { provider: "", model: "" };
	const p = (parsed.provider || raw || "").toLowerCase().replace(/-apikey$/, "");
	if (p === "openai" || p === "codex" || p === "openai-codex") return process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
	if (p === "google" || p === "google-gemini-cli" || p === "gemini" || p === "agy") return process.env.GOOGLE_BASE_URL || "https://generativelanguage.googleapis.com";
	if (p === "openrouter") return process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1";
	return process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
}

export async function modelReachable(providerOrUrl?: string): Promise<boolean> {
	const url = providerEndpoint(providerOrUrl);
	try {
		await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(5000) });
		return true;
	} catch {
		return false;
	}
}

export const PROBE_EVERY_MS = 30_000;
export const PROBE_BACKOFF_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000] as const;

export function startErrorWatch(deps: { error: () => OrchError | undefined; provider?: () => string | undefined; reachable?: (provider?: string) => Promise<boolean>; resume: () => void; log: (s: string) => void; ready?: () => boolean; every?: number }): ReturnType<typeof setInterval> {
	let busy = false;
	return setInterval(async () => {
		const e = deps.error();
		if (!e || busy) return;
		busy = true;
		try {
			const target = deps.provider?.();
			const up = await (deps.reachable ? deps.reachable(target) : modelReachable(target));
			if (deps.error() !== e) return;
			const now = Date.now();
			if (!up) {
				e.probed = false;
				e.probeNextAt = undefined;
				return;
			}
			if (e.probed && e.probeNextAt !== undefined && now >= e.probeNextAt) e.probed = false;
			if (e.probed || deps.ready?.() === false) return;
			const attempts = e.probeAttempts ?? 0;
			const backoff = PROBE_BACKOFF_MS[Math.min(attempts, PROBE_BACKOFF_MS.length - 1)]!;
			e.probed = true;
			e.probeAttempts = attempts + 1;
			e.probeNextAt = now + backoff;
			deps.log("orchestrator error: the model host answers again; one automatic resume");
			deps.resume();
		} finally {
			busy = false;
		}
	}, deps.every ?? PROBE_EVERY_MS);
}

export type WatchedSession = { key: string; o: { orch: { error?: OrchError; activeModel?: string }; canResume: () => boolean; resumeAfterError: () => void } };
export const watchSession = (c: WatchedSession, wake: (key: string) => void, log: (s: string) => void, reachable?: (provider?: string) => Promise<boolean>, every?: number): ReturnType<typeof setInterval> =>
	startErrorWatch({
		error: () => c.o.orch.error,
		provider: () => c.o.orch.activeModel,
		ready: c.o.canResume,
		resume: () => {
			wake(c.key);
			c.o.resumeAfterError();
		},
		log: line => log(`${c.key}: ${line}`),
		reachable,
		every,
	});

export type Interrupted = { key: string; provider?: string; due: () => boolean; resume: () => void; rearm: () => void };
export function startResumeWatch(deps: { interrupted: () => Interrupted[]; reachable?: (provider?: string) => Promise<boolean>; log: (s: string) => void; every?: number }): ReturnType<typeof setInterval> {
	let busy = false;
	return setInterval(async () => {
		const list = deps.interrupted();
		if (busy || !list.length) return;
		busy = true;
		try {
			const probed = new Map<string, boolean>();
			for (const i of list) {
				const endpoint = deps.reachable ? (i.provider ?? "") : providerEndpoint(i.provider);
				let up = probed.get(endpoint);
				if (up === undefined) {
					up = await (deps.reachable ? deps.reachable(i.provider) : modelReachable(i.provider));
					probed.set(endpoint, up);
				}
				if (!up) i.rearm();
				else if (i.due()) {
					deps.log(`${i.key}: the model host answers again; one automatic resume`);
					try {
						i.resume();
					} catch (e) {
						deps.log(`${i.key}: automatic resume failed: ${(e as Error).message}`);
					}
				}
			}
		} finally {
			busy = false;
		}
	}, deps.every ?? PROBE_EVERY_MS);
}
