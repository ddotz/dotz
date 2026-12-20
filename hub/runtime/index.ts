// Which runtime runs a role: `orchestrator.runtime` / `lanes.runtime`, else the global `runtime`, else OmO (the default,
// owner 2026-10-19). A name no adapter answers to is logged once and falls back to OmO, so a typo in config.json never
// leaves the gateway without an agent; omp runs only when config.json names it.
import { homedir } from "node:os";
import { join } from "node:path";
import { log, modelRuntimeOf, parseSelector, splitThinking, workerRuntime } from "../config.ts";
import { ompAgentDir } from "../omp-dirs.ts";
import { agy } from "./agy.ts";
import { claude } from "./claude.ts";
import { omo } from "./omo.ts";
import { omp } from "./omp.ts";
import { configuredRuntime, DEFAULT_RUNTIME, RUNTIME_IDS, runtimeIdOf, setRuntimeIdResolver, workerRuntimeId } from "./runtime-id.ts";
import type { Role, RuntimeAdapter, RuntimeId } from "./types.ts";

export const adapters: Record<string, RuntimeAdapter> = { omo, omp, claude, agy };
setRuntimeIdResolver(name => (Object.hasOwn(adapters, name) ? adapters[name]!.id : undefined));
const warned = new Set<string>();

export function runtimeById(id: string | undefined): RuntimeAdapter {
	const name = id?.trim() || DEFAULT_RUNTIME;
	if (Object.hasOwn(adapters, name)) return adapters[name]!;
	if (!warned.has(`id:${name}`)) {
		warned.add(`id:${name}`);
		log(`unknown runtime "${name}"; using ${DEFAULT_RUNTIME}`);
	}
	return adapters[DEFAULT_RUNTIME]!;
}

export function runtimeFor(role: Role): RuntimeAdapter {
	const id = configuredRuntime(role);
	if (Object.hasOwn(adapters, id)) return adapters[id]!;
	if (!warned.has(`${role}:${id}`)) {
		warned.add(`${role}:${id}`);
		log(`unknown runtime "${id}" for the ${role}; using ${DEFAULT_RUNTIME}`);
	}
	return adapters[DEFAULT_RUNTIME]!;
}

export function runtimeForLane(lane?: { targetRuntime?: string }): RuntimeAdapter {
	const id = lane?.targetRuntime;
	return id && Object.hasOwn(adapters, id) ? adapters[id]! : runtimeFor("lane");
}

export function runtimeForWorker(lane?: { workerRuntime?: string; targetRuntime?: string }): RuntimeAdapter {
	const id = lane?.workerRuntime ?? workerRuntime();
	if (id && Object.hasOwn(adapters, id)) return adapters[id]!;
	return lane ? runtimeForLane(lane) : runtimeById(workerRuntimeId());
}

/** The model a specific runtime runs for a hub selector (RuntimeAdapter.runsOn). */
export const runningModelFor = (runtimeId: string, selector: string): string => (selector && runtimeById(runtimeId).runsOn?.(selector)) || selector;

/** The model a role's process runs for a hub selector (RuntimeAdapter.runsOn): what is shown and logged, never what is stored or chosen. */
export const runningModel = (role: Role, selector: string): string => (selector && runtimeFor(role).runsOn?.(selector)) || selector;
export const RUNTIME_PROVIDERS: Record<string, string[]> = { claude: ["anthropic"], agy: ["agy", "google"] };

/** Whether a runtime adapter can execute the given model selector. */
export function runtimeSupportsModel(runtimeId: string, selector: string): boolean {
	const id = runtimeById(runtimeId).id;
	const model = parseSelector(selector).model.trim();
	if (!model) return true;
	const provider = model.includes("/") ? model.split("/")[0]!.toLowerCase() : "";
	const normProvider = provider === "anthropic-subscription" || provider === "anthropic-apikey" ? "anthropic" : provider;
	if (id === "agy") return provider ? (normProvider === "agy" || normProvider === "google") : /^(gemini|neon|agy|antigravity)/i.test(model);
	if (id === "claude") return provider ? normProvider === "anthropic" : /^(claude|opus|sonnet|haiku)/i.test(model);
	if (normProvider === "agy") return false;
	return true;
}

/**
 * Unified 5-level runtime resolver for a model selector:
 * 1. explicit runtime (from chat / UI override)
 * 2. per-model default binding (`models.model_runtimes[model]`)
 * 3. lane's target runtime (when operating on a lane)
 * 4. role's configured default runtime
 * 5. first compatible runtime in `availableRuntimes` or `RUNTIME_IDS`
 */
export function resolveModelRuntime(
	selector: string,
	opts: { explicit?: string; explicitModel?: boolean; laneRuntime?: string; role?: Role | "worker"; availableRuntimes?: readonly string[] } = {},
): RuntimeId {
	const adapterId = (id: string | undefined): RuntimeId | undefined => (id && Object.hasOwn(adapters, id) ? adapters[id]!.id : undefined);
	const explicit = adapterId(opts.explicit);
	if (explicit) return explicit;
	const preferred: RuntimeId =
		adapterId(opts.laneRuntime) ??
		(opts.role === "worker" ? workerRuntimeId() : runtimeIdOf(opts.role ?? "orchestrator"));
	if (!opts.explicitModel) return preferred;
	const avail = opts.availableRuntimes;
	const ok = (id: string | undefined): id is RuntimeId => Boolean(id && Object.hasOwn(adapters, id) && runtimeSupportsModel(id, selector));
	const bound = adapterId(modelRuntimeOf(selector));
	if (ok(bound) && (!avail || avail.includes(bound))) return bound;
	if (ok(preferred)) return preferred;
	const pool = avail?.length ? avail : RUNTIME_IDS;
	const picked = pool.find(id => ok(id));
	return picked ? adapterId(picked) ?? preferred : preferred;
}

const HYPHEN_THINKING = /^(.+)-(low|medium|high|xhigh|max)$/i;

export function splitHyphenThinking(raw: string): { model: string; thinking: string } {
	const split = splitThinking(raw);
	if (split.thinking) return { model: split.model, thinking: split.thinking };
	const m = HYPHEN_THINKING.exec(split.model);
	return m ? { model: m[1]!, thinking: m[2]!.toLowerCase() } : { model: split.model, thinking: "" };
}

/** Running model + thinking split for a specific runtime/selector, decomposing agy's `<id>-<effort>` suffix when present. */
export function runningPartsFor(runtimeId: string, sel: string): { model: string; thinking: string } {
	const runs = runningModelFor(runtimeId, sel);
	const split = splitThinking(runs);
	if (split.thinking) return { model: split.model, thinking: split.thinking };
	const h = splitHyphenThinking(runs);
	return h.thinking && /^(?:agy|google)\//.test(h.model) ? h : parseSelector(runs);
}

/** Running model + thinking split for a role/selector, decomposing agy's `<id>-<effort>` suffix when present. */
export function runningParts(role: Role, sel: string): { model: string; thinking: string } {
	return runningPartsFor(runtimeFor(role).id, sel);
}

export function runsAsFor(runtimeId: string, configured: string, active?: string): { runs_as?: string; active_model?: string } {
	const runs = runningModelFor(runtimeId, configured);
	return { ...(runs !== configured ? { runs_as: runs } : {}), ...(active === undefined ? {} : { active_model: runningModelFor(runtimeId, active) }) };
}

/** A model view's fields for a target: `runs_as`, its configured selector as the runtime runs it when that differs (agy), and
 * `active_model`, its running process's model shown the same way (left out when `active` is undefined: a lane with no process). */
export function runsAs(role: Role, configured: string, active?: string): { runs_as?: string; active_model?: string } {
	return runsAsFor(runtimeFor(role).id, configured, active);
}

// The harness that actually runs dotz's agents (orchestrator and lanes; usually one), by display name, and the folder each
// one auto-loads extensions from (dotz's own extension rides on every OmO and omp process through --extension).
export const HARNESS_NAMES: Record<string, string> = { omo: "OmO", omp: "omp", claude: "Claude Code", agy: "Antigravity" };
export function activeHarness(): { ids: string[]; name: string } {
	const ids = [...new Set([runtimeFor("orchestrator").id, runtimeFor("lane").id, workerRuntimeId()])];
	return { ids, name: ids.map(i => HARNESS_NAMES[i] ?? i).join(" · ") };
}
const home = () => process.env.HOME ?? homedir();
export const EXTENSION_DIRS: Record<string, () => string> = {
	omo: () => join(process.env.OMO_CODING_AGENT_DIR || join(home(), ".omo", "agent"), "extensions"),
	omp: () => join(ompAgentDir(process.env, home()), "extensions"),
};
