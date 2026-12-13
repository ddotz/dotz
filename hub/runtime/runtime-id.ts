import { cfg } from "../config.ts";
import type { Role } from "./types.ts";

export const DEFAULT_RUNTIME = "omo";
/** The runtimes dotz has an adapter for; hub/runtime/index.ts holds exactly one adapter per name. */
export const RUNTIME_IDS = ["omo", "omp", "claude", "agy"];

export const configuredRuntime = (role: Role): string =>
	(role === "orchestrator" ? cfg.orchestrator?.runtime ?? cfg.models?.orchestrator?.runtime : cfg.lanes?.runtime ?? cfg.models?.lanes?.runtime) ?? cfg.runtime ?? DEFAULT_RUNTIME;

let resolveAdapterId: ((name: string) => string | undefined) | undefined;

export const setRuntimeIdResolver = (fn: (name: string) => string | undefined): void => {
	resolveAdapterId = fn;
};

export const parseRuntimeId = (id: string | undefined | null): string | undefined => {
	const name = id?.trim();
	if (!name) return undefined;
	return resolveAdapterId ? resolveAdapterId(name) : RUNTIME_IDS.includes(name) ? name : undefined;
};

export const resolveRuntimeId = (id: string | undefined): string => parseRuntimeId(id) ?? DEFAULT_RUNTIME;

/** The runtime that runs a role, as hub/runtime/index.ts runtimeFor decides it: the configured name when an adapter answers to it, else the default. */
export const runtimeIdOf = (role: Role): string => resolveRuntimeId(configuredRuntime(role));

/** The runtime configured for task workers / cross-runtime subagents (models.workers.runtime, else lanes runtime). */
export const workerRuntimeId = (): string => resolveRuntimeId(cfg.models?.workers?.runtime ?? configuredRuntime("lane"));

/** Whether the orchestrator, lanes, workers, or any per-model binding uses this runtime. */
export const rolesOn = (id: string): boolean =>
	runtimeIdOf("orchestrator") === id ||
	runtimeIdOf("lane") === id ||
	workerRuntimeId() === id ||
	Object.values(cfg.models?.model_runtimes ?? {}).some(r => resolveRuntimeId(r) === id);
