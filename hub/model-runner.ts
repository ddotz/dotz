// The one-shot model calls of dotz (reply drafts, translations, summaries) and the provider readiness check in front of them.
//
// Every call used to spawn its own `omo -p --mode json ...` and pay the CLI's start and session setup each time (measured
// 2026-10-26: a trivial prompt on anthropic/claude-sonnet-5-5 took 6.5 s end to end, almost all of it startup). This module
// keeps that cost once: a warm `omo --mode rpc` process per model + system prompt + pinned account (a process's system
// prompt and account are fixed at launch), started lazily, answering one `prompt` frame per call and resetting its session
// afterwards so two calls never see each other's context. A process answers one call at a time: a second call of the same
// shape at the same moment gets its own process while the pool has room. The pool is capped, idle-killed, restarted after a
// crash, and a caller falls back to the one-shot spawn path when no warm process can be started or all are busy.
//
// A draft also used to sit up to 120 s on a Claude subscription whose 5-hour window was already spent (the provider is not
// ready, so the request waits and then fails). Before starting anything the selected subscription account is checked
// against what OmO itself records (auth.json accounts, credential-pool-state.json blocks, subscription-usage.json windows),
// cached for 30 s; when no account is usable the call fails at once with the reset time, or moves to another account the
// owner has logged in and that is not spent. The subscription-only rule stays: an API key is never a fallback here.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PIN_ENV } from "./account-sticky.ts";
import { ompEnv, withoutApiKeys } from "./apikey-policy.ts";
import { blockOf, subscriptionAccount } from "./usage-account.ts";
import { usageLast } from "./usage-last.ts";
import { cfg, DATA_DIR, log, OMP, TZ, writeAtomic } from "./config.ts";
import { killAgent, spawnAgent, writeQuietly } from "./runtime/agent-proc.ts";
import { OMO, recordStarted } from "./runtime/omo-hosts.ts";

export type Reply = { text: string; inputTokens: number; outputTokens: number; ms: number; firstTokenMs?: number };
/** The runtime a warm process and a one-shot call run on. */
export type Runtime = "omp" | "omo";
type OmpLimit = { id?: string; status?: string; amount?: { used?: number; limit?: number }; window?: { resetsAt?: number } };

/** Whether this process runs inside an ssh session (the only place the login keychain is probed, so a gateway started by launchd is never held back by the probe). */
export const overSsh = (env: Record<string, string | undefined> = process.env): boolean => Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);

// Tests swap `spawn` for a fake `omo`; nothing else starts a process.
export const runnerDeps = {
	spawn: (argv: string[], o: { cwd: string; env: Record<string, string | undefined> }) => spawnAgent(argv, { cwd: o.cwd, env: o.env, stderr: "ignore" }),
	now: () => Date.now(),
	// A draft process that has been quiet this long is stopped; the next call starts a fresh one.
	idleMs: 10 * 60_000,
	// keyed by model + system prompt + account: mail, kakao prompt shapes, and background voice learning stay warm side by side.
	maxRunners: 5,
	which: (bin: string): string | null => Bun.which(bin),
	usage: usageLast,
	loginReadable: (): boolean => {
		if (process.platform !== "darwin" || !overSsh()) return true;
		const r = spawnSync("/usr/bin/security", ["show-keychain-info", join(homedir(), "Library", "Keychains", "login.keychain-db")], { stdio: "ignore", timeout: 3000 });
		if (r.error || r.signal) return true;
		return r.status === 0;
	},
};

// ---------------------------------------------------------------------------------------------------------------
// Provider readiness: is the subscription the selected model runs on usable now, and which account is it on?

type Json = Record<string, any>;
const readJson = (file: string): Json | undefined => {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
};

const agentDir = () => process.env.OMO_CODING_AGENT_DIR ?? process.env.PI_AGENT_DIR ?? join(homedir(), ".omo", "agent");
const authPath = () => join(agentDir(), "auth.json");

// What the owner sees: the clock of their own timezone ("오전 1:20").
export function resetClock(ms: number, timeZone = TZ): string {
	try {
		return new Intl.DateTimeFormat("ko-KR", { timeZone, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(ms));
	} catch {
		return new Date(ms).toISOString().slice(11, 16);
	}
}

export type Health = { ok: true; account?: string } | { ok: false; reason: string; resetAt?: number };

/** The subscription cannot run a call now. `resetAt` (ms) is when its usage limit ends, when the state files name it: a caller waits until then instead of retrying. */
export class ProviderBlockedError extends Error {
	constructor(reason: string, readonly resetAt?: number) {
		super(reason);
	}
}

const HEALTH_TTL_MS = 30_000;
const KEYCHAIN_LOCKED = "이 접속에서는 맥의 로그인 저장소를 읽을 수 없어요 (ssh 같은 원격 접속이에요) · 이 명령은 맥 본체에서 직접 실행해 주세요";
let healthCache: { key: string; at: number; value: Health } | undefined;
export function invalidateHealth(): void {
	healthCache = undefined;
}

type Blocked = { until?: number; reason: string };

// OmO's records for one subscription account: a block (auth.json entry and/or its pool slot) or a spent usage window.
function blockedAt(account: Json, slot: Json | undefined, usage: Json | undefined, now: number): Blocked | undefined {
	const block = blockOf(account, slot, now);
	if (block) return block;
	const windows: Json[] = Array.isArray(usage?.windows) ? usage.windows : [];
	let until: number | undefined;
	for (const w of windows) {
		const used = typeof w?.usedPercent === "number" ? w.usedPercent : 0;
		if (used < 100) continue;
		const resets = typeof w?.resetsAt === "string" ? Date.parse(w.resetsAt) : Number.NaN;
		// A window whose reset already passed is over, whatever the last sample said.
		if (Number.isNaN(resets) || resets <= now) continue;
		until = until === undefined ? resets : Math.min(until, resets);
	}
	return until === undefined ? undefined : { until, reason: "limit" };
}

// Pure: the subscription account to run on now. The one OmO would use first when it is usable; otherwise another logged-in
// account that is neither blocked nor spent. Nothing usable: the earliest reset time, so the owner knows when to try again.
export function subscriptionHealth(now = Date.now(), file = authPath()): { account?: string; resetAt?: number; reason?: string } {
	const sub = readJson(file)?.["anthropic-subscription"];
	// OmO 2026.10.31+ logins hold no token in auth.json: the Claude CLI keeps it in the account's own dir (store "claude-cli")
	const accounts: Json[] = Array.isArray(sub?.accounts) ? sub.accounts.filter((a: Json) => typeof a?.name === "string" && ((typeof a?.access === "string" && a.access) || a.store === "claude-cli")) : [];
	if (!accounts.length) return { reason: "구독 로그인이 없어요 · OmO에서 Claude 구독으로 로그인해 주세요" };
	const slots: Json = readJson(join(agentDir(), "credential-pool-state.json"))?.providers?.["anthropic-subscription"]?.lanes?.stored?.slots ?? {};
	const usage: Json = readJson(join(agentDir(), "subscription-usage.json"))?.accounts ?? {};
	const stateOf = (name: string) => blockedAt(accounts.find(a => a.name === name), slots[name], usage[`anthropic-subscription/${name}`], now);
	const first = subscriptionAccount(file, now);
	const rest = accounts
		.map(a => a.name as string)
		.filter(n => n !== first?.name)
		.sort((a, b) => Number(slots[b]?.lastSuccessAt ?? 0) - Number(slots[a]?.lastSuccessAt ?? 0));
	let resetAt: number | undefined;
	let authBlocked = false;
	for (const name of [...(first ? [first.name] : []), ...rest]) {
		const blocked = stateOf(name);
		if (!blocked) return { account: name };
		if (blocked.until !== undefined) resetAt = resetAt === undefined ? blocked.until : Math.min(resetAt, blocked.until);
		else authBlocked = true;
	}
	if (resetAt !== undefined) return { resetAt, reason: `구독 한도에 걸렸어요 · ${resetClock(resetAt)}에 풀려요` };
	return { reason: authBlocked ? "구독 계정을 지금 쓸 수 없어요 · OmO에서 다시 로그인해 주세요" : "구독 계정을 지금 쓸 수 없어요 · OmO에서 계정 상태를 확인해 주세요" };
}

// Is `model` (an OmO selector) runnable now? Only a Claude subscription model is gated; anything else is left to the
// runtime. Cached for 30 s so a burst of drafts reads the state files once.
export function ensureProvider(model: string, now = runnerDeps.now()): void {
	if (!model.startsWith("anthropic-subscription/")) return;
	const key = `${agentDir()}|${model}`;
	if (healthCache && healthCache.key === key && now - healthCache.at < HEALTH_TTL_MS) {
		if (healthCache.value.ok === false) throw new ProviderBlockedError(healthCache.value.reason, healthCache.value.resetAt);
		return;
	}
	const h = subscriptionHealth(now);
	const store = h.account ? (readJson(authPath())?.["anthropic-subscription"]?.accounts as Json[] | undefined)?.find(a => a?.name === h.account)?.store : undefined;
	const locked = store === "claude-cli" && !runnerDeps.loginReadable();
	let value: Health = h.account ? { ok: true, account: h.account } : { ok: false, reason: h.reason ?? "구독 계정을 지금 쓸 수 없어요", resetAt: h.resetAt };
	if (value.ok && locked) value = { ok: false, reason: KEYCHAIN_LOCKED };
	healthCache = { key, at: now, value };
	if (!value.ok) throw new ProviderBlockedError(value.reason, value.resetAt);
}

// The account a warm process (or one call) should pin, as the readiness check just chose it.
export function readyAccount(now = runnerDeps.now()): string | undefined {
	if (!healthCache || now - healthCache.at >= HEALTH_TTL_MS) return subscriptionHealth(now).account;
	return healthCache.value.ok ? healthCache.value.account : undefined;
}

/**
 * Is the Claude subscription omp runs an `anthropic/` model on usable now? omp rotates between the Anthropic logins it holds, so the subscription
 * is refused only when EVERY login in the usage store (`omp:anthropic:<email|accountId>`, one key per login) has its 5-hour or 7-day window spent
 * and not yet reset; the reset time reported is when the first login frees (a login with both windows spent frees when the later one does).
 * A login with no spent window, no stored login, and another provider's model all leave the call to the runtime.
 */
export function ensureOmpProvider(model: string, now = runnerDeps.now()): void {
	if (!model.startsWith("anthropic/")) return;
	let resetAt: number | undefined;
	let logins = 0;
	for (const key of runnerDeps.usage.keys("omp:anthropic:")) {
		const limits = runnerDeps.usage.get<{ limits?: OmpLimit[] }>(key)?.report.limits ?? [];
		logins++;
		let freesAt: number | undefined;
		for (const l of limits) {
			if (l.id !== "anthropic:5h" && l.id !== "anthropic:7d") continue;
			const spent = l.status === "exhausted" || (typeof l.amount?.used === "number" && typeof l.amount?.limit === "number" && l.amount.used >= l.amount.limit);
			const resets = l.window?.resetsAt;
			if (!spent || typeof resets !== "number" || resets <= now) continue;
			freesAt = freesAt === undefined ? resets : Math.max(freesAt, resets);
		}
		if (freesAt === undefined) return;
		resetAt = resetAt === undefined ? freesAt : Math.min(resetAt, freesAt);
	}
	if (logins > 0 && resetAt !== undefined) throw new ProviderBlockedError(`구독 한도에 걸렸어요 · ${resetClock(resetAt)}에 풀려요`, resetAt);
}

// ---------------------------------------------------------------------------------------------------------------
// The warm process.

export { PIN_ENV };

/**
 * What every omp one-shot and warm call turns off: session, tools, extensions, skills, rules, context files, LSP and the title
 * call; the overlay pins memory, advisor, keyword magic, usage-reset waiting, model fallback and the update check off.
 */
export const ompFlags = (): string[] => [`--config=${ompOverlay()}`, "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-title"];

/** What every OmO one-shot and warm call turns off: session, tools, extensions, skills, context files, prompt templates, memory and model fallback. */
export const OMO_FLAGS = ["--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--omo-senpi-memory-disabled", "--no-model-fallback"];

const OVERLAY_YAML = `memory:
  backend: "off"
advisor:
  enabled: false
magicKeywords:
  enabled: false
retry:
  waitForUsageReset: false
  modelFallback: false
startup:
  checkUpdate: false
`;

/** The settings file omp one-shot calls load (DATA_DIR/outlang-overlay.yml), rewritten whenever its content differs from the pins above so an install gets new pins; returns its path. */
export function ompOverlay(): string {
	const file = join(DATA_DIR, "outlang-overlay.yml");
	let current: string | undefined;
	try {
		current = readFileSync(file, "utf8");
	} catch {
		current = undefined;
	}
	if (current !== OVERLAY_YAML) writeAtomic(file, OVERLAY_YAML);
	return file;
}

// The rpc form of outlang.ts modelArgv: same limits (no tools, skills, extensions, context files, memory, fallback), but
// long-lived and fed prompts over stdin.
export function warmArgv(system: string, model: string, thinking: string): string[] {
	return [OMO, "--mode", "rpc", ...OMO_FLAGS, "--thinking", thinking, "--model", model, "--system-prompt", system];
}

/** The rpc argv of an omp warm process: the one-shot limits of ompFlags, the system prompt and thinking level fixed at launch. */
export const ompWarmArgv = (system: string, model: string, thinking: string): string[] => [OMP, "--mode", "rpc", ...ompFlags(), "--thinking", thinking, "--model", model, "--system-prompt", system];

function ompErrorText(e: unknown): string | undefined {
	if (typeof e === "string") return e;
	if (e && typeof e === "object" && "message" in e && typeof e.message === "string") return e.message;
}

type Frame = { type?: string; id?: string; command?: string; success?: boolean; message?: Json; assistantMessageEvent?: { type?: string }; errorMessage?: string; [k: string]: unknown };
/** Whether an rpc or json event is the model's first text or thinking output of a turn. */
export const isTextEvent = (f: { assistantMessageEvent?: { type?: string } }): boolean => /^(text|thinking)_(start|delta)$/.test(String(f.assistantMessageEvent?.type ?? ""));
const textOf = (m: Json): string => (Array.isArray(m?.content) ? m.content.filter((b: Json) => b?.type === "text").map((b: Json) => b.text ?? "").join("") : "").trim();

class WarmRunner {
	private buf = "";
	private seq = 0;
	private pending?: { frame: (f: Frame) => boolean; fail: (e: Error) => void };
	// The session reset after each answer (new_session) must be finished before the next prompt goes in: OmO drops a prompt that arrives
	// while it replaces the session (no response, no turn), so the second call on a warm process used to hang until its timeout.
	private ready: Promise<void> = Promise.resolve();
	private resetDone?: () => void;
	// Calls handed to this process and not settled yet (counted when handed out, so two callers never pick the same idle process).
	private inUse = 0;
	get busy(): boolean {
		return this.inUse > 0;
	}
	private timer?: ReturnType<typeof setTimeout>;
	private stopped = false;
	// Any prompt written to a dead process must not be trusted, so liveness is the process' own exit code, not a flag the
	// exit callback sets a tick later.
	get alive(): boolean {
		return !this.stopped && this.proc?.exitCode === null;
	}
	lastUsed = runnerDeps.now();
	private readonly proc: any;
	private readonly exited: Promise<number>;

	constructor(readonly key: string, readonly shape: string, readonly model: string, readonly system: string, private readonly thinking: string, readonly account?: string, readonly runtime: Runtime = "omo") {
		const omp = runtime === "omp";
		this.proc = runnerDeps.spawn(omp ? ompWarmArgv(system, model, thinking) : warmArgv(system, model, thinking), {
			cwd: DATA_DIR,
			env: (omp ? ompEnv : withoutApiKeys)({ ...process.env, PI_CACHE_RETENTION: "long", ...(account && !omp ? { [PIN_ENV]: account } : {}) }),
		});
		if (!omp) recordStarted(this.proc.pid);
		this.exited = this.proc.exited;
		void this.exited.then(code => {
			pool.delete(this);
			this.pending?.fail(new Error(`warm model process exited ${code}`));
		});
		this.read();
		this.armIdle();
	}

	private async read(): Promise<void> {
		const dec = new TextDecoder();
		try {
			for await (const chunk of this.proc.stdout) {
				this.buf += dec.decode(chunk as Uint8Array, { stream: true });
				for (let i = this.buf.indexOf("\n"); i >= 0; i = this.buf.indexOf("\n")) {
					const line = this.buf.slice(0, i).trim();
					this.buf = this.buf.slice(i + 1);
					if (!line.startsWith("{")) continue;
					let f: Frame;
					try {
						f = JSON.parse(line);
					} catch {
						continue;
					}
					if (f.type === "response" && f.command === "new_session") {
						this.resetDone?.();
						this.resetDone = undefined;
						continue;
					}
					if (this.pending?.frame(f)) this.pending = undefined;
				}
			}
		} catch {
			// the process went away; `exited` reports it
		}
	}

	private write(frame: Json): string {
		const id = `d-${++this.seq}`;
		writeQuietly(this.proc.stdin, `${JSON.stringify({ id, ...frame })}\n`);
		return id;
	}

	private armIdle(): void {
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			if (this.busy) return this.armIdle();
			this.stop();
		}, runnerDeps.idleMs);
		this.timer.unref?.();
	}

	// A gateway that exits must leave no warm process behind, and an exit handler cannot wait for a rejection to settle.
	killNow(): void {
		this.stopped = true;
		try {
			killAgent(this.proc);
		} catch {}
	}

	stop(): void {
		this.stopped = true;
		pool.delete(this);
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.pending?.fail(new Error("warm model process stopped"));
		this.pending = undefined;
		try {
			killAgent(this.proc);
		} catch {}
	}

	// One prompt on this process, after the turn before it (prompt frames are processed in order). The session is reset
	// once the answer is in, so the next prompt starts from the system prompt alone.
	call(text: string, timeoutMs: number): Promise<Reply> {
		this.lastUsed = runnerDeps.now();
		this.armIdle();
		this.inUse++;
		const job = this.queue.then(() => this.turn(text, timeoutMs));
		const done = () => {
			this.inUse--;
			this.lastUsed = runnerDeps.now();
		};
		this.queue = job.then(done, done);
		return job;
	}
	private queue: Promise<unknown> = Promise.resolve();

	private turn(text: string, timeoutMs: number): Promise<Reply> {
		if (!this.alive) return Promise.reject(new Error("warm model process is not running"));
		const started = runnerDeps.now();
		// The clock of the caller (Date.now in the hub, the fake clock in tests) keeps one bound for both.
		return new Promise<Reply>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending = undefined;
				this.stop();
				reject(new Error(`model call timed out after ${Math.round(timeoutMs / 1000)}s`));
			}, timeoutMs);
			let firstTokenMs: number | undefined;
			let promptId: string | undefined;
			let last: Json | undefined;
			const settle = (fn: () => void) => {
				clearTimeout(timer);
				this.ready = new Promise<void>(r => (this.resetDone = r));
				this.write({ type: "new_session" });
				fn();
				return true;
			};
			const finish = (m: Json | undefined, failure?: string): boolean => {
				if (failure) return settle(() => reject(new Error(failure)));
				if (m?.stopReason === "error") return settle(() => reject(new Error(String(m.errorMessage || "model call failed"))));
				const out = m ? textOf(m) : "";
				if (!m || !out) return settle(() => reject(new Error("empty reply")));
				const u = m.usage ?? {};
				const inputTokens = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
				const leaked = inputTokens > Math.max(25_000, text.length * 2 + 15_000);
				return settle(() => {
					if (leaked) this.stop();
					resolve({ text: out, inputTokens, outputTokens: u.output ?? 0, ms: runnerDeps.now() - started, ...(firstTokenMs !== undefined ? { firstTokenMs } : {}) });
				});
			};
			const omp = this.runtime === "omp";
			this.pending = {
				fail: e => {
					clearTimeout(timer);
					reject(e);
				},
				frame: f => {
					if (f.type === "message_update" && firstTokenMs === undefined && isTextEvent(f)) firstTokenMs = runnerDeps.now() - started;
					if (f.type === "message_end" && f.message?.role === "assistant") {
						last = f.message;
						return omp ? false : finish(f.message);
					}
					if (!omp || promptId === undefined || f.id !== promptId) return false;
					if (f.type === "response" && f.command === "prompt" && f.success === false) return finish(undefined, ompErrorText(f.error) ?? "prompt refused");
					if (f.type !== "prompt_result") return false;
					return finish(last, f.status === "error" ? (ompErrorText(f.error) ?? "model call failed") : undefined);
				},
			};
			void this.ready.then(() => {
				promptId = this.write({ type: "prompt", message: text });
			});
		});
	}
}

const pool = new Set<WarmRunner>();

process.on("exit", () => {
	for (const r of pool) r.killNow();
});

/** The errors of a spent or refused subscription or provider: a warm process stays pinned to that account, so it is stopped (the next call starts on the account the readiness check moves to). */
export const LIMIT_ERROR = /\b429\b|rate[ _-]?limit|usage[ _-]?limit|\bquota\b|limit (reached|exceeded)|(account|credential|subscription)\w*\W.{0,60}\bblocked\b|not_ready|구독/i;

// The least recently used idle runner is stopped to make room; a busy one is never stopped (that would fail its call).
// Returns false when every runner is busy.
function evictOne(): boolean {
	const idle = [...pool].filter(r => !r.busy).sort((a, b) => a.lastUsed - b.lastUsed);
	idle[0]?.stop();
	return idle.length > 0;
}

// One call on a warm process, started on first use and reused afterwards. Throws when no warm process can answer; the
// caller then takes the one-shot spawn path.
export async function callWarm(system: string, text: string, opts: { model: string; thinking?: string; timeoutMs: number; account?: string; runtime?: Runtime }): Promise<Reply> {
	const thinking = opts.thinking ?? "off";
	const shape = `${opts.runtime ?? "omo"}\u0000${opts.model}\u0000${thinking}\u0000${system}`;
	const key = `${shape}\u0000${opts.account ?? ""}`;
	for (const r of [...pool]) if (!r.alive) pool.delete(r);
	let warm = [...pool].find(r => r.key === key && !r.busy);
	const reused = warm !== undefined;
	if (!warm) warm = start(key, shape, opts, system, thinking);
	try {
		return await warm.call(text, opts.timeoutMs);
	} catch (e) {
		const why = (e as Error).message;
		if (LIMIT_ERROR.test(why)) {
			warm.stop();
			throw e;
		}
		// A warm process that died between the pool check and the prompt is replaced once; the prompt is idempotent. A
		// runner that never started is left to the caller (the one-shot path), which is the faster way out.
		if (!reused || !/not running|exited/.test(why)) throw e;
		pool.delete(warm);
		return start(key, shape, opts, system, thinking).call(text, opts.timeoutMs);
	}
}

function start(key: string, shape: string, opts: { model: string; account?: string; runtime?: Runtime }, system: string, thinking: string): WarmRunner {
	// A process of the same shape pinned to another account is left from before the readiness check moved accounts: stopped
	// once idle, it would only hold a slot.
	for (const r of [...pool]) if (r.shape === shape && r.key !== key && !r.busy) r.stop();
	if (pool.size >= runnerDeps.maxRunners && !evictOne()) throw new Error("warm model processes are all busy");
	const warm = new WarmRunner(key, shape, opts.model, system, thinking, opts.account, opts.runtime);
	pool.add(warm);
	return warm;
}
