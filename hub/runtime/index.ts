// Which runtime runs a role: `orchestrator.runtime` / `lanes.runtime`, else the global `runtime`, else OmO (the default,
// owner 2026-10-19). A name no adapter answers to is logged once and falls back to OmO, so a typo in config.json never
// leaves the gateway without an agent; omp runs only when config.json names it.
import { homedir } from "node:os";
import { join } from "node:path";
import { log, parseSelector, splitThinking } from "../config.ts";
import { ompAgentDir } from "../omp-dirs.ts";
import { agy } from "./agy.ts";
import { claude } from "./claude.ts";
import { omo } from "./omo.ts";
import { omp } from "./omp.ts";
import { configuredRuntime, DEFAULT_RUNTIME, setRuntimeIdResolver } from "./runtime-id.ts";
import type { Role, RuntimeAdapter } from "./types.ts";

export const adapters: Record<string, RuntimeAdapter> = { omo, omp, claude, agy };
setRuntimeIdResolver(name => (Object.hasOwn(adapters, name) ? adapters[name]!.id : undefined));
const warned = new Set<string>();

export function runtimeFor(role: Role): RuntimeAdapter {
	const id = configuredRuntime(role);
	if (Object.hasOwn(adapters, id)) return adapters[id];
	if (!warned.has(`${role}:${id}`)) {
		warned.add(`${role}:${id}`);
		log(`unknown runtime "${id}" for the ${role}; using ${DEFAULT_RUNTIME}`);
	}
	return adapters[DEFAULT_RUNTIME];
}

/** The model a role's process runs for a hub selector (RuntimeAdapter.runsOn): what is shown and logged, never what is stored or chosen. */
export const runningModel = (role: Role, selector: string): string => (selector && runtimeFor(role).runsOn?.(selector)) || selector;
export const RUNTIME_PROVIDERS: Record<string, string[]> = { claude: ["anthropic"], agy: ["agy", "google"] };

/** Running model + thinking split for a role/selector, decomposing agy's `<id>-<effort>` suffix when present. */
export function runningParts(role: Role, sel: string): { model: string; thinking: string } {
	const runs = runningModel(role, sel);
	const split = splitThinking(runs);
	if (split.thinking) return { model: split.model, thinking: split.thinking };
	const m = /^(.+)-(low|medium|high|xhigh|max)$/.exec(split.model);
	return m && /^(?:agy|google)\//.test(m[1]!) ? { model: m[1]!, thinking: m[2]! } : parseSelector(runs);
}

/** A model view's fields for a target: `runs_as`, its configured selector as the runtime runs it when that differs (agy), and
 * `active_model`, its running process's model shown the same way (left out when `active` is undefined: a lane with no process). */
export function runsAs(role: Role, configured: string, active?: string): { runs_as?: string; active_model?: string } {
	const runs = runningModel(role, configured);
	return { ...(runs !== configured ? { runs_as: runs } : {}), ...(active === undefined ? {} : { active_model: runningModel(role, active) }) };
}

// The harness that actually runs dotz's agents (orchestrator and lanes; usually one), by display name, and the folder each
// one auto-loads extensions from (dotz's own extension rides on every OmO and omp process through --extension).
export const HARNESS_NAMES: Record<string, string> = { omo: "OmO", omp: "omp", claude: "Claude Code", agy: "Antigravity" };
export function activeHarness(): { ids: string[]; name: string } {
	const ids = [...new Set([runtimeFor("orchestrator").id, runtimeFor("lane").id])];
	return { ids, name: ids.map(i => HARNESS_NAMES[i] ?? i).join(" · ") };
}
const home = () => process.env.HOME ?? homedir();
export const EXTENSION_DIRS: Record<string, () => string> = {
	omo: () => join(process.env.OMO_CODING_AGENT_DIR || join(home(), ".omo", "agent"), "extensions"),
	omp: () => join(ompAgentDir(process.env, home()), "extensions"),
};
