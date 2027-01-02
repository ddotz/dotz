// The subscription's usage limit is over, and dotz acts on it without a restart or a new login. Two ways to know: the 리셋권 was just spent
// here (hub/claude-reset.ts), or the usage read dotz already has (one GET, no model call) shows the window that was full under its limit
// again while a session is paused on it: when the owner presses 재개 or restart, and every LIMIT_WATCH_MS while something is paused
// (hub/limit-watch.ts). Lifting is the same either way, mirroring Claude Code's /limit-reset: forget the recorded limit, then read the usage again.
//   1. dotz's own quota blocks on the subscription pools (hub/fallback.ts liftQuotaBlocks);
//   2. OmO's usage block on that account, with OmO's own command (omoUnblockAccount);
//   3. the paused orchestrator sessions and lanes go on, so held messages go out;
//   4. the usage is read again;
//   3b. what is still paused on a usage limit after that (a pause the lift could not count) or still holds messages goes on through the same call as the owner's 재개 (resumeNow, a lane's resume);
//   5. the owner is told once that the limit is over, when a pause alert of this episode (hub/limit-alert.ts) is still the latest word, and the saved pauses go.
//      The episode, not the counts of 1-3, decides: a session that ran on by itself leaves nothing to count, yet its alert still reads "paused until <date>".
// A try that fails anyway is not repeated for the same episode: the session pauses again for the time the server names.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, log, writeAtomic } from "./config.ts";
import { convs } from "./convsessions.ts";
import { liftQuotaBlocks } from "./fallback.ts";
import { msg } from "./i18n.ts";
import { liftLanePauses, limitPausedLanes, limitPausedModels, resumeByName, wakePausedLanes } from "./laneops.ts";
import { lanes } from "./lanestate.ts";
import { report } from "./lanereport.ts";
import { endLimitEpisodes } from "./limit-alert.ts";
import { alert } from "./outbound.ts";
import { LIMIT_WATCH_MS, setLimitWatch } from "./limit-watch.ts";
import { limitsUsable, main } from "./orchestrator.ts";
import { agyUsage } from "./agy-usage.ts";
import { anthropicUsage, forgetAccountUsage, refreshQuota } from "./providers.ts";
import { runningModelFor, runtimeForLane } from "./runtime/index.ts";
import { runtimeIdOf } from "./runtime/runtime-id.ts";
import { omoUnblockAccount } from "./runtime/omo-login.ts";
import { isAnthropicProvider, parseModelTarget, primaryLimitsFor } from "./usage-primary.ts";

type Role = "orchestrator" | "lane";
type Session = { liftLimit: () => boolean; limitPaused: () => boolean; limitModel: () => string };
// What the check after a lift reads of a session (the Orchestrator has all of it).
export type Rest = { orch: { status: string; pauseKind: string; resuming: boolean; error?: unknown; ctx: { compaction: { state?: string } } }; heldCount: () => number; resumeNow: (why: string) => unknown };
export type Resumed = { sessions: number; lanes: number };
// Swapped by the tests; nothing else reads it.
export const liftEnv = {
	usage: async (role: Role, models: string[] = [], runtimeOverride?: string): Promise<{ account: string; omo: boolean; usable: boolean; spentScopes: string[] } | undefined> => {
		const rtId = runtimeOverride ?? runtimeIdOf(role);
		if (rtId === "agy") {
			const r = await agyUsage(Date.now(), undefined, true)?.catch(e => {
				log(`agy usage check failed: ${(e as Error).message}`);
				return undefined;
			});
			if (r?.kind !== "read" || !r.usage.limits.length) return undefined;
			const targets = models.length ? models.map(m => parseModelTarget(runningModelFor("agy", m)).model) : [""];
			const active = targets.flatMap(m => primaryLimitsFor("agy", r.usage.limits, m));
			const usable = active.length > 0 && active.every(l => (l.remaining ?? 0) >= 1);
			return { account: "agy", omo: false, usable, spentScopes: [] };
		}
		if (models.length && !models.some(m => isAnthropicProvider(parseModelTarget(runningModelFor(rtId, m)).provider))) return undefined;
		const r = await anthropicUsage(role, rtId, true).catch(() => {
			// an unreadable report lifts nothing: undefined means "no word"
			return undefined;
		});
		if (!r || r.problem || !r.limits.length) return undefined;
		return { account: r.account, omo: r.via !== "omp", usable: limitsUsable(r.limits), spentScopes: r.limits.filter(l => l.scope && l.amount.remaining < 1).map(l => l.scope!.toLowerCase()) };
	},
	unblock: (account: string): Promise<string> => omoUnblockAccount(account),
	sessions: (): Session[] => [main, ...convs.conversations().map(c => c.o)],
	lanes: { paused: (): number => limitPausedLanes().length, models: limitPausedModels, lift: liftLanePauses },
	// What the check after a lift reads and takes the owner's 재개 path for: every session, and the lanes marked as paused on a usage limit whose
	// process is gone (liftLanePauses only sees lanes that still have one).
	left: {
		sessions: (): Rest[] => [main, ...convs.conversations().map(c => c.o)],
		lanes: (): string[] => [...lanes.values()].filter(l => !l.proc && !l.pausing && l.status === "rate-limited" && l.limitPause).map(l => l.name),
		resumeLane: (name: string): void => resumeByName(name, msg().laneRate), // told what restartPaused tells: the limit is over, not that the owner resumed it
	},
	// Where each session keeps its saved pause (orchestrator.ts: main's file is DATA_DIR/orchestrator.json, convsessions.ts: <dir>/state.json).
	stateFiles: (): string[] => [join(DATA_DIR, "orchestrator.json"), ...convs.conversations().flatMap(c => (c.dir ? [join(c.dir, "state.json")] : []))],
	// The line goes where the pause alert went: the lane's channel for a lane, the alert conversation otherwise.
	tell: (agent: string, text: string): void => {
		const lane = agent.startsWith("lane:") ? lanes.get(agent.slice(5)) : undefined;
		if (lane) report(lane, text, "pause");
		else alert(text);
	},
	refresh: (account?: string): void => {
		if (account) forgetAccountUsage(account);
		void refreshQuota().catch(e => log(`usage refresh failed: ${(e as Error).message}`));
	},
	switchWake: {
		sessions: (): { orch: { status: string }; applyAccountPin: () => unknown }[] => (runtimeIdOf("orchestrator") === "omo" ? convs.conversations().map(c => c.o) : []),
		lanes: () => wakePausedLanes("omo"),
	},
};

// A restart must not read a usage-limit pause again after the lift (orchestrator.ts start()): the saved pause goes. A billing/auth pause stays.
function clearSavedPauses(): number {
	let cleared = 0;
	for (const file of liftEnv.stateFiles()) {
		if (!existsSync(file)) continue;
		try {
			const s = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
			if (typeof s.pausedUntil !== "string" || s.pausedKind === "owner") continue;
			const { pausedUntil: _u, pausedKind: _k, pausedCause: _c, pausedProvider: _p, pausedAuth: _a, ...rest } = s;
			writeAtomic(file, `${JSON.stringify(rest, null, 2)}\n`);
			cleared++;
		} catch (e) {
			log(`saved pause in ${file} not cleared: ${(e as Error).message}`);
		}
	}
	return cleared;
}

const pausedOnLimit = (o: Rest): boolean => o.orch.status === "rate-limited" && o.orch.pauseKind === "rate";
// A session the lift left behind: still paused on a usage limit, or (when it was paused before the lift) idle with held messages and nothing
// under way that would send them (no retry in flight, no error, no compaction).
export const stuckAfterLift = (o: Rest, wasPaused: boolean): boolean =>
	pausedOnLimit(o) || (wasPaused && o.orch.status === "idle" && !o.orch.resuming && !o.orch.error && o.orch.ctx.compaction.state !== "compacting" && o.heldCount() > 0);

const matchesScope = (rtId: string, rtScope?: string): boolean => !rtScope || (rtScope === "agy" ? rtId === "agy" : rtId !== "agy");

// The same path as the owner's 재개: POST /api/orchestrator/resume (resumeNow) and POST /api/lanes/:name/resume (resumeByName).
function resumeLeft(was: Rest[], rtScope?: string, liftOrch = true): Resumed {
	const out = { sessions: 0, lanes: 0 };
	if (liftOrch) {
		for (const o of liftEnv.left.sessions()) {
			if (!stuckAfterLift(o, was.includes(o))) continue;
			try {
				o.resumeNow("usage limit lifted");
				out.sessions++;
			} catch (e) {
				log(`session still held after the usage limit lifted, resume failed: ${(e as Error).message}`);
			}
		}
	}
	for (const name of liftEnv.left.lanes()) {
		const lane = lanes.get(name);
		if (rtScope && lane && !matchesScope(runtimeForLane(lane).id, rtScope)) continue;
		try {
			liftEnv.left.resumeLane(name);
			out.lanes++;
		} catch (e) {
			log(`lane ${name} still paused after the usage limit lifted, resume failed: ${(e as Error).message}`);
		}
	}
	return out;
}

// `resume` false: the caller restarts the session itself (the owner's 재개), so only the recorded limits are forgotten.
// `spentReset`: the lift is the owner's 리셋권 spent here, which the notice says.
// Returns what went on (counted by the lift and found left behind after it).
export async function liftUsageLimit(account: string | undefined, why: string, resume = true, spentReset = false, rtScope?: string): Promise<Resumed> {
	const liftOrch = matchesScope(runtimeIdOf("orchestrator"), rtScope);
	const was = resume && liftOrch ? liftEnv.left.sessions().filter(pausedOnLimit) : [];
	const chain = rtScope === "agy" ? 0 : liftQuotaBlocks();
	const omo = account ? await liftEnv.unblock(account).catch(() => "failed") : "-";
	const sessions = resume && liftOrch ? liftEnv.sessions().filter(s => s.liftLimit()).length : 0;
	const liftedLanes = resume ? liftEnv.lanes.lift(rtScope) : 0;
	const left = resume ? resumeLeft(was, rtScope, liftOrch) : { sessions: 0, lanes: 0 };
	liftEnv.refresh(account);
	const saved = liftOrch ? clearSavedPauses() : 0;
	// Ending the episode and telling happen in one synchronous step, so the reset path and the usage-report path never both tell it.
	const told = endLimitEpisodes();
	if (told) liftEnv.tell(told, spentReset ? msg().limitLiftedReset : msg().limitLifted);
	log(`usage limit lifted (${why}): chain blocks ${chain}, omo ${omo}, orchestrator sessions ${sessions}, lanes ${liftedLanes}, found left behind: sessions ${left.sessions}, lanes ${left.lanes}, saved pauses cleared ${saved}, owner ${told ? `told (${told})` : "not told"}`);
	return { sessions: sessions + left.sessions, lanes: liftedLanes + left.lanes };
}

/**
 * An account switch needs no restart for idle and working sessions (they pin the account at their next turn), but a conversation session or lane
 * paused on a limit or a billing/auth error waits for its timer, up to the next usage check. Those go on now on the new account.
 */
export function wakeAfterAccountSwitch(): Resumed {
	let sessions = 0;
	for (const o of liftEnv.switchWake.sessions()) {
		if (o.orch.status !== "rate-limited") continue;
		try {
			o.applyAccountPin();
			sessions++;
		} catch (e) {
			log(`paused conversation session not woken after the account switch: ${(e as Error).message}`);
		}
	}
	const lanes = liftEnv.switchWake.lanes();
	if (sessions || lanes) log(`account switch woke paused sessions ${sessions}, lanes ${lanes}`);
	return { sessions, lanes };
}

// Per role: when a lift went out and whether a later tick has seen the session paused again (the try failed). One lift per episode.
const TRY_WINDOW_MS = 2 * 60_000;
const tried = new Map<string, { at: number; retried: boolean }>();
export const resetLiftMemory = (): void => tried.clear();

// A model-scoped weekly window (7 Day (<model>)) used up keeps the session on that model paused although the unscoped windows are fine:
// it counts as over only when no spent scope belongs to a model a paused session of the role runs. Models unreadable: any spent scope blocks.
// A scope display name can hold several words ("Claude Sonnet 5.5"): it belongs to a model when any word of 3+ letters other than "claude" is in the model id.
// A scope with no such word blocks, like an empty model id.
const scopeWords = (scope: string): string[] =>
	scope.toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 3 && w !== "claude");
export const scopeBlocksModels = (spent: string[], models: string[]): boolean =>
	spent.some(s => {
		const words = scopeWords(s);
		return !models.length || !words.length || models.some(m => !m || words.some(w => m.toLowerCase().includes(w)));
	});

function pruneTried(prefix: string, active: Set<string>): void {
	for (const [key, t] of tried) {
		if (key !== prefix && !key.startsWith(`${prefix}:`)) continue;
		if (active.has(key)) continue;
		if (t.retried || Date.now() - t.at > TRY_WINDOW_MS) tried.delete(key);
	}
}

async function checkRole(role: Role, paused: boolean, resume: boolean, models: string[], runtimeOverride?: string): Promise<boolean> {
	const key = runtimeOverride ? `${role}:${runtimeOverride}` : role;
	const t = tried.get(key);
	if (!paused) {
		if (t && (t.retried || Date.now() - t.at > TRY_WINDOW_MS)) tried.delete(key);
		return false;
	}
	if (t) {
		t.retried = true;
		return false;
	}
	const u = await (runtimeOverride ? liftEnv.usage(role, models, runtimeOverride) : liftEnv.usage(role, models));
	if (!u?.usable || scopeBlocksModels(u.spentScopes, models)) return false;
	tried.set(key, { at: Date.now(), retried: false });
	await liftUsageLimit(u.omo ? u.account : undefined, `${role} usage report`, resume, false, runtimeOverride ?? runtimeIdOf(role));
	return true;
}

async function checkLanes(resume: boolean): Promise<boolean> {
	if (!resume) return false;
	if (liftEnv.lanes.paused() <= 0) {
		pruneTried("lane", new Set());
		return false;
	}
	const pausedLanes = [...lanes.values()].filter(l => l.status === "rate-limited" && l.limitPause);
	if (!pausedLanes.length) {
		pruneTried("lane", new Set(["lane"]));
		return checkRole("lane", true, resume, liftEnv.lanes.models());
	}
	const groups = new Map<string, string[]>();
	for (const l of pausedLanes) {
		const rtId = runtimeForLane(l).id;
		const list = groups.get(rtId) ?? [];
		list.push(l.activeModel || l.model);
		groups.set(rtId, list);
	}
	pruneTried("lane", new Set([...groups.keys()].map(rtId => `lane:${rtId}`)));
	let lifted = false;
	for (const [rtId, models] of groups) {
		if (await checkRole("lane", true, resume, models, rtId)) lifted = true;
	}
	return lifted;
}

// Asks the usage read for the roles that are paused on a usage limit and lifts where the limit is over. True: something was lifted.
export async function checkUsageLimit(resume = true): Promise<boolean> {
	const pausedSessions = liftEnv.sessions().filter(s => s.limitPaused());
	const orch = pausedSessions.length > 0;
	const a = await checkRole("orchestrator", orch, resume, pausedSessions.map(s => s.limitModel()));
	const b = await checkLanes(resume);
	return a || b;
}

setLimitWatch({
	paused: () => liftEnv.sessions().filter(s => s.limitPaused()).length + liftEnv.lanes.paused(),
	tick: async () => void (await checkUsageLimit()),
});
export { LIMIT_WATCH_MS };

// The owner's restart button: when the check lifted a usage limit, the session comes back through the same path as 재개 (which also clears
// the saved pause, else the new process would read it and wait again); otherwise a plain restart.
export async function restartChecked(restart: () => unknown, resume: () => unknown): Promise<void> {
	const lifted = await checkUsageLimit(false).catch(() => false);
	if (lifted) resume();
	else restart();
}
