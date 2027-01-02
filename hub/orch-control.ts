import { statusActivity } from "./activity.ts";
import { chainAfter, fallbackChain, log, parseSelector, selectorOf } from "./config.ts";
import { Chain, hubChain } from "./fallback.ts";
import { msg } from "./i18n.ts";
import type { OrchRecovery } from "./orch-recovery.ts";
import { KEEPALIVE_MAX, type OrchOpts, type OrchState, type Saved } from "./orch-state.ts";
import { runtimeFor, runtimeSupportsModel } from "./runtime/index.ts";
import { writeOrchestratorProfile } from "./runtime/omo.ts";

export type OrchControlDeps = {
	opts: OrchOpts;
	who: string;
	s: OrchState;
	chosen: () => { model: string; thinking: string };
	workersFor: (model: string) => string;
	compacting: () => boolean;
	save: (patch: Saved) => void;
	restartWhenFree: (why: string) => boolean;
	recovery: () => OrchRecovery;
};

export function createOrchControl(deps: OrchControlDeps) {
	const { opts, who, s, chosen, workersFor, compacting, save, restartWhenFree, recovery } = deps;
	const { orch } = s;

	function workersFollow(model: string): void {
		if (s.adapter?.id === "omo" && !opts.model?.()) writeOrchestratorProfile(undefined, model);
	}

	function settleRevert(idle: boolean): void {
		if (!s.proc?.setModel || s.chain || orch.status === "working" || orch.status === "rate-limited" || (idle && orch.status !== "idle")) return;
		const to = s.reverter.take(idle);
		if (!to) return;
		s.proc.setModel(to);
		workersFollow(to);
		orch.activeModel = to;
		const line = msg().modelReverted(parseSelector(to).model);
		log(`${who} ${line}`);
		s.onAlert(line);
	}

	function switchInPlace(): boolean {
		if (!s.proc?.setModel || !s.adapter || s.chained || orch.status !== "idle" || (s.chain && s.chain.active !== 0)) return false;
		if (s.adapter.id !== runtimeFor("orchestrator").id) return false;
		const model = selectorOf(chosen());
		if (s.adapter.id === "omp" && parseSelector(workersFor(model)).model !== parseSelector(s.spawnWorkers).model) return false;
		const driven = hubChain(s.adapter.id, chainAfter(model, fallbackChain("orchestrator")).filter(e => runtimeSupportsModel(s.adapter!.id, e.model)));
		const next = driven ? new Chain(model, driven, chosen().thinking) : undefined;
		if (next && next.initial() !== 0) return false;
		s.proc.setModel(model);
		workersFollow(model);
		s.chain = next;
		s.capped = undefined;
		s.currentModel = s.startedModel = orch.activeModel = model;
		s.reverter.reset();
		if (orch.sessionFile) save({ sessionFile: orch.sessionFile, model, runtime: s.adapter.id });
		log(`${who} switched in place to ${model}`);
		statusActivity(opts.source, `orchestrator switched to ${model} on its session`);
		return true;
	}

	function applyModelChange(): "live" | "restarted" | "next-start" {
		if (!s.proc) return "next-start";
		if (orch.status === "working" || compacting()) {
			s.pendingModel = true;
			return "next-start";
		}
		if (switchInPlace()) return "live";
		return restartWhenFree("model or effort change") ? "restarted" : "next-start";
	}

	function applyChainChange(): "updated" | "restarted" | "after-turn" | "next-start" {
		const paused = orch.status === "rate-limited";
		if (!s.proc && !paused) return "next-start";
		const model = s.currentModel || selectorOf(chosen());
		const driven = s.adapter ? hubChain(s.adapter.id, chainAfter(model, fallbackChain("orchestrator")).filter(e => runtimeSupportsModel(s.adapter!.id, e.model))) : undefined;
		const fresh = () => (driven ? new Chain(model, driven, chosen().thinking) : undefined);
		if (paused) {
			const until = Date.parse(orch.rateLimitedUntil ?? "");
			const next = fresh();
			if (next && orch.pauseKind === "rate" && until > Date.now() && !next.down(0)) next.fail("quota", until);
			recovery().clearResume();
			recovery().setPauseAlerted(false);
			orch.pauseCause = undefined;
			orch.pauseProvider = undefined;
			s.pausedAuth = undefined;
			save({ pausedUntil: undefined, pausedKind: undefined, pausedCause: undefined, pausedProvider: undefined, pausedAuth: undefined });
			s.continueAfterSwitch = Boolean(s.proc);
			return restartWhenFree("model chain changed") ? "restarted" : "after-turn";
		}
		if (s.adapter?.id === "omo" && (!s.chain || s.chain.active === 0)) {
			s.chain = fresh();
			s.capped = undefined;
			return "updated";
		}
		if (orch.status === "working") {
			s.pendingRestart = "model chain changed";
			return "after-turn";
		}
		return restartWhenFree("model chain changed") ? "restarted" : "after-turn";
	}

	function applyAccountChange(): void {
		s.keepalives = KEEPALIVE_MAX;
	}

	function applyAccountPin(): "restarted" | "after-turn" | "not-running" {
		if (!s.proc) return "not-running";
		if (orch.status === "working" || compacting()) {
			s.pendingRestart = "account pin changed";
			return "after-turn";
		}
		if (orch.status === "rate-limited") {
			recovery().clearResume();
			orch.pauseCause = undefined;
			orch.pauseProvider = undefined;
			s.pausedAuth = undefined;
			save({ pausedUntil: undefined, pausedKind: undefined, pausedCause: undefined, pausedProvider: undefined, pausedAuth: undefined });
			orch.status = "idle";
		}
		return restartWhenFree("account pin changed") ? "restarted" : "after-turn";
	}

	return {
		settleRevert,
		switchInPlace,
		applyModelChange,
		applyChainChange,
		applyAccountChange,
		applyAccountPin,
	};
}
