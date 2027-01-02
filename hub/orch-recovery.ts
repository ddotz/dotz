import { pinnedLimitNotice } from "./accounts-api.ts";
import { statusActivity } from "./activity.ts";
import { log, now, TZ, tzLabel } from "./config.ts";
import { atTime, type Chain, ErrorStreak, failsOver, failureReason, type Move, quotaResetAt } from "./fallback.ts";
import { isNote, msg } from "./i18n.ts";
import { authStamp, blockText, limitAccount, limitKind, markTold, noteBlock, ownerRetryMs, providerOf, watchAuth } from "./limit-alert.ts";
import { limitPauseState } from "./limit-watch.ts";
import type { OrchState, Saved } from "./orch-state.ts";
import { type ProviderErrorKind, rateLimitDelay, TRANSIENT_RETRIES, transientBackoff } from "./providers.ts";
import { runningModel } from "./runtime/index.ts";
import type { AgentError } from "./runtime/types.ts";

export type OrchRecoveryDeps = {
	who: string;
	source: string;
	s: OrchState;
	saved: () => Saved;
	save: (patch: Saved) => void;
	taskCount: () => number;
	settleRevert: (idle: boolean) => void;
	armWatchdog: () => void;
	restart: (why: string, snapshot?: boolean) => void;
	restartSafe: (why: string) => void;
	restartWhenFree: (why: string) => boolean;
	markError: (text: string) => void;
};

export function createOrchRecovery(deps: OrchRecoveryDeps) {
	const { who, source, s, saved, save, taskCount, settleRevert, armWatchdog, restart, restartSafe, restartWhenFree, markError } = deps;
	const { orch } = s;

	const isResumeNote = (t: string) => isNote(t, "rateLead") || isNote(t, "providerLead") || isNote(t, "transientLead");
	let resumeTimer: Timer | undefined;
	const clearResume = (): void => void (clearTimeout(resumeTimer), (resumeTimer = undefined));
	let pausing = false;
	let holdId = 0;
	let pauseAlerted = false;
	const lp = limitPauseState();
	let returning: Move | undefined;
	let transientTries = 0;
	const errorStreak = new ErrorStreak();
	let streakAlerted = false;
	let transientTimer: Timer | undefined;

	function clearTransientTimer(): void {
		clearTimeout(transientTimer);
		transientTimer = undefined;
	}

	function noteResuming(): void {
		orch.status = "idle";
		orch.resuming = true;
		statusActivity(source, "한도가 풀려서 작업을 이어가요");
	}

	function handleError(e: AgentError): void {
		const retryLimit = s.chain && s.chain.next(s.chain.active, "error") !== undefined ? 1 : TRANSIENT_RETRIES;
		if (s.chain && failsOver(e.kind) && !(e.kind === "transient" && transientTries < retryLimit)) {
			void failOver(e).then(moved => !moved && legacyError(e));
		} else {
			legacyError(e);
		}
	}

	function legacyError(e: AgentError): void {
		if (e.kind === "rate" || e.kind === "owner") void scheduleResume(e.text, e.kind);
		else if (e.kind === "transient") retryTransient(e.text);
	}

	async function failOver(e: AgentError): Promise<boolean> {
		const active = s.chain;
		if (!active) return false;
		const reason = failureReason({ kind: e.kind, text: e.text });
		const until = reason === "quota" ? await quotaResetAt(e.text, active.selector(active.active), "orchestrator") : undefined;
		if (s.chain !== active) return false;
		const move = active.fail(reason, until);
		if (!move) return false;
		return switchTo(move, true);
	}

	function switchTo(move: Move, again: boolean): boolean {
		if (!s.chain || s.restarting) return false;
		const quiet = move.why === "revert" || (returning !== undefined && move.why === "quota");
		returning = move.why === "revert" ? move : undefined;
		if (!quiet) {
			const reset = move.why === "quota" ? s.chain.down(move.from)?.until : undefined;
			const back = reset ? `${new Date(reset).toLocaleString("ko-KR", { timeZone: TZ, month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" })} (${tzLabel()})` : undefined;
			const line = msg().fallbackMove(s.chain.label(move.from), s.chain.label(move.to), move.why, back);
			log(`${who} ${line}`);
			s.onNotice(line);
			if (!s.chain.list[move.to].key_file && !saved().apiSince && (move.why === "quota" || move.why === "error")) s.onAlert(line);
		}
		const keyed = Boolean(s.chain.list[move.to].key_file);
		if (keyed && !saved().apiSince) {
			save({ apiSince: now() });
			s.onAlert(msg().apiStart(s.chain.label(move.to)));
		}
		transientTries = 0;
		s.freshSwitch = { again };
		s.continueAfterSwitch = again;
		restartSafe(`model chain moved to ${s.chain.label(move.to)}`);
		return true;
	}

	function settleChain(): boolean {
		if (!s.chain || orch.status !== "idle" || taskCount() > 0) return false;
		if (s.capped) {
			const reached = s.capped;
			s.capped = undefined;
			if (reached.move) switchTo(reached.move, false);
			else pauseExhausted(s.chain, s.chain.exhaustedUntil() ?? s.chain.down(s.chain.active)?.until ?? Date.now() + 3_600_000);
			return true;
		}
		const onKey = Boolean(s.chain.list[s.chain.active].key_file);
		if (onKey && s.usable === false) return false;
		const back = s.chain.revertTarget(undefined, onKey && s.usable === true);
		if (!back) return false;
		switchTo(back, false);
		return true;
	}

	function pauseExhausted(c: Chain, until: number): void {
		orch.status = "rate-limited";
		orch.pauseKind = "rate";
		orch.pauseCause = undefined;
		orch.pauseProvider = undefined;
		s.pausedAuth = undefined;
		orch.rateLimitedUntil = new Date(until).toISOString();
		const at = new Date(until).toLocaleString("ko-KR", { timeZone: TZ, month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
		const line = msg().fallbackExhausted(c.label(c.active), at);
		log(`${who} ${line}`);
		s.onNotice(line);
		if (noteBlock("orchestrator", c.label(c.active), "limit").alert) s.onAlert(line);
		pauseAlerted = true;
		lp.clear();
		clearTimeout(resumeTimer);
		atTime(until, t => (resumeTimer = t), () => {
			resumeTimer = undefined;
			pauseAlerted = false;
			noteResuming();
			restartWhenFree("pause timer ended");
		});
	}

	async function scheduleResume(err: string, kind: ProviderErrorKind): Promise<void> {
		if (resumeTimer || (pausing && orch.status === "rate-limited")) return;
		const id = ++holdId;
		pausing = true;
		try {
			orch.resuming = false;
			orch.status = "rate-limited";
			orch.rateLimitedUntil = "";
			const owner = kind === "owner";
			const lk = limitKind(err, kind);
			const effective = runningModel("orchestrator", limitModel());
			const account = limitAccount(err, effective);
			const provider = providerOf(effective);
			log(`${who} blocked (${lk}, ${account}): ${err.replace(/\s+/g, " ").slice(0, 300)}`);
			let note = owner ? noteBlock("orchestrator", account, lk, Date.now(), false, provider) : undefined;
			const { ms: retry, reset } = owner ? { ms: ownerRetryMs(note!.failures), reset: false } : await rateLimitDelay(err, effective, "orchestrator");
			if (holdId !== id || orch.status !== "rate-limited") return;
			note ??= noteBlock("orchestrator", account, lk, Date.now(), true, provider);
			const until = new Date(Date.now() + retry);
			orch.rateLimitedUntil = until.toISOString();
			const at = until.toLocaleString("ko-KR", { timeZone: TZ, month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
			orch.pauseKind = owner ? "owner" : "rate";
			const cause = owner ? (lk === "billing" ? "billing" : "auth") : undefined;
			const pauseProvider = owner && provider && provider !== "unknown" ? provider : undefined;
			orch.pauseCause = cause;
			orch.pauseProvider = pauseProvider;
			const authSince = authStamp();
			s.pausedAuth = owner ? authSince : undefined;
			save({ pausedUntil: orch.rateLimitedUntil, pausedKind: owner ? "owner" : undefined, pausedCause: cause, pausedProvider: pauseProvider, pausedAuth: owner ? authSince : undefined });
			if (note.alert) {
				if (owner) s.onAlert(blockText(lk as "auth" | "billing", account, provider, retry));
				else {
					const pinned = await pinnedLimitNotice(until.getTime());
					if (holdId !== id || orch.status !== "rate-limited") return;
					s.onAlert(pinned ?? `사용량 한도에 걸려서 멈췄어요. ${reset ? `한도 리셋 직후인 ${at}` : `${at}쯤`}부터 다시 시도하고, 그동안 온 메시지는 모아뒀다가 순서대로 처리해요.`);
				}
			}
			markTold("orchestrator");
			pauseAlerted = true;
			armResume(retry, owner, authSince);
		} finally {
			if (holdId === id) pausing = false;
		}
	}

	const limitPaused = (): boolean => orch.status === "rate-limited" && (pausing || (lp.armed() && Boolean(resumeTimer)));
	const limitModel = (): string => orch.activeModel || s.currentModel;
	const over = (): void => log(`${who} usage limit is over; resuming now`);
	const liftLimit = (): boolean => limitPaused() && (pausing ? (holdId++, (pausing = false), over(), resumeHold(false), true) : lp.lift(over));

	function resumeHold(owner: boolean, restartWhy?: string): void {
		clearResume();
		orch.pauseCause = undefined;
		orch.pauseProvider = undefined;
		s.pausedAuth = undefined;
		save({ pausedUntil: undefined, pausedKind: undefined, pausedCause: undefined, pausedProvider: undefined, pausedAuth: undefined });
		noteResuming();
		if (restartWhy && s.proc) return restart(restartWhy);
		settleRevert(false);
		const m = msg();
		const stalled = owner ? "" : s.resumeExtra();
		s.proc?.send(owner ? m.orchProvider(s.held.length) : `${m.orchRate(s.held.length)}${stalled ? `\n\n${stalled}` : ""}`, "followUp");
		armWatchdog();
	}

	function armResume(retry: number, owner: boolean, authSince: number): void {
		const fire = () => resumeHold(owner);
		const mine = (resumeTimer = setTimeout(fire, retry));
		lp.set(!owner, fire);
		if (owner) {
			watchAuth(authSince, () => resumeTimer === mine, () => {
				log(`${who} login store changed; restarting it on the new login and retrying the held prompts`);
				resumeHold(true, "login store changed");
			});
		}
	}

	function retryTransient(err: string): void {
		if (transientTimer) return;
		if (transientTries >= TRANSIENT_RETRIES) {
			transientTries = 0;
			markError(err);
			return;
		}
		const wait = transientBackoff(transientTries++);
		log(`${who} provider error (${err.slice(0, 120)}); retry ${transientTries}/${TRANSIENT_RETRIES} in ${Math.round(wait / 1000)}s`);
		transientTimer = setTimeout(() => {
			transientTimer = undefined;
			if (orch.status !== "idle") return;
			settleRevert(false);
			s.proc?.send(msg().orchTransient, "followUp");
			armWatchdog();
		}, wait);
	}

	return {
		isResumeNote,
		clearResume,
		clearTransientTimer,
		handleError,
		settleChain,
		pauseExhausted,
		limitPaused,
		limitModel,
		liftLimit,
		armResume,
		lp,
		errorStreak,
		hasResumeTimer: () => Boolean(resumeTimer),
		getPauseAlerted: () => pauseAlerted,
		setPauseAlerted: (v: boolean) => { pauseAlerted = v; },
		getReturning: () => returning,
		clearReturning: () => { returning = undefined; },
		resetErrorState: () => {
			transientTries = 0;
			errorStreak.ok();
			streakAlerted = false;
		},
		getStreakAlerted: () => streakAlerted,
		setStreakAlerted: (v: boolean) => { streakAlerted = v; },
	};
}

export type OrchRecovery = ReturnType<typeof createOrchRecovery>;
