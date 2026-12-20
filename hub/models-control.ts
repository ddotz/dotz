import { cfg, entryId, entryOf, FALLBACK_MAX, type FallbackEntry, type FallbackTarget, fallbackChain, isPlain, lanesModel, modelRuntimes, orchestratorModel, parseSelector, pinnedModels, selectorOf, setFallbackChain, setModelRuntime, setPinnedModel, setRuntime, splitThinking, THINKING_LEVELS, updateModels, workerModel, workerRuntime } from "./config.ts";
import { describeCtx, type Ctx } from "./context.ts";
import { convs } from "./convsessions.ts";
import { isMailTarget } from "./conv-model.ts";
import { entryView, hubChain, keyFileOk, keyProviderOk, warmKeyedCatalogs } from "./fallback.ts";
import { laneModels, lanes, setLaneModel, setLaneWorkerModel } from "./lanes.ts";
import { laneWorkerModel } from "./lanestate.ts";
import { laneWorkersPick } from "./lanegates.ts";
import { keepsCacheOnEffort } from "./mid-effort.ts";
import { liveModelsInUse } from "./models-in-use.ts";
import { clampEffort, EFFORT_ORDER, type Effort, sweetSpot } from "./model-effort.ts";
import { noteModelChange } from "./model-guard.ts";
import { applyChainChange as applyOrchestratorChain, applyModelChange, orch, orchestratorPid } from "./orchestrator.ts";
import { isProjectTarget } from "./projectchat.ts";
import { availableModels, ControlError, listProviders, type ModelInfo } from "./providers.ts";
import { defaultForRole, effectiveRoleModel, modelChoices } from "./role-defaults.ts";
import { HARNESS_NAMES, resolveModelRuntime, runningModel, runningModelFor, runningParts, runningPartsFor, runsAs, runsAsFor, runtimeFor, runtimeForLane, runtimeForWorker, RUNTIME_PROVIDERS, runtimeSupportsModel, splitHyphenThinking } from "./runtime/index.ts";
import { DEFAULT_RUNTIME, parseRuntimeId, runtimeIdOf, workerRuntimeId } from "./runtime/runtime-id.ts";
import type { RuntimeId } from "./runtime/types.ts";
import { detectAll, lastReport, LOGIN_REFUSAL, loginView, refusalFor, runtimesView } from "./runtime/verify.ts";
import { MAIN, QUICK } from "./session-key.ts";
import { applyChainChange as applyLaneChain } from "./lanes.ts";

export const ORCHESTRATOR_NOTE =
	"모델이나 추론 강도를 바꿔도 같은 세션에서 바로 이어가요. 추론 강도만 바꾸면 캐시가 그대로고, 모델을 바꾸면 다음 응답 한 번은 캐시를 새로 써서 비용이 더 들어요.";
export const COMPACT_NOTE =
	"Compaction rewrites the conversation into a summary, so the prompt cache is re-written once on the next turn (about 2x the input cost for the new, shorter prefix).";
const FALLBACK_NOTE =
	"어시스턴트와 세션의 대체 모델 순서는 저장하면 바로 적용돼요: 기본 모델로 실행 중이면 그대로 바뀌고, 대체 모델로 실행 중이거나 한도로 멈춰 있으면 같은 세션으로 다시 시작해요(작업 중이면 끝난 뒤). 서브에이전트의 대체 모델은 다음 시작부터예요. 첫 번째 모델이 요청 단계에서 실패하면(사용량 한도, 장애) 순서대로 다음 모델로 넘어가요.";
const workersNote = () =>
	`Model of the task workers each lane delegates implementation, tests, renders and grind work to (models.workers, default ${defaultForRole("worker", "lane", workerRuntimeId())}). Running lanes follow a change too: their next task workers start on it.`;

const providerOf = (model: string) => model.split("/")[0];

function providersInUse(): Set<string> {
	const fb = (t: FallbackTarget, role: "orchestrator" | "lane") => {
		const ok = RUNTIME_PROVIDERS[t === "workers" ? workerRuntimeId() : runtimeFor(role).id];
		return fallbackChain(t).map(e => parseSelector(e.model).model).filter(m => !ok || ok.includes(providerOf(m)));
	};
	return new Set([
		runningParts("orchestrator", selectorOf(orchestratorModel())).model,
		runningParts("lane", selectorOf(lanesModel())).model,
		parseSelector(effectiveRoleModel(workerModel(), "worker", "lane", workerRuntimeId())).model,
		...laneModels().map(l => runningPartsFor(l.runtime, l.active_model || l.model).model),
		...fb("orchestrator", "orchestrator"),
		...fb("lanes", "lane"),
		...fb("workers", "lane"),
	].map(providerOf));
}

const primaryDown = (model: string) => {
	const v = entryView({ model: parseSelector(model).model });
	return v.down ? { down: v.down, until: v.until } : undefined;
};

export const roleOfTarget = (target: string): "orchestrator" | "lane" => (target === "lanes" || target === "workers" || target.startsWith("lane:") ? "lane" : "orchestrator");

export async function runtimeModels(role: "orchestrator" | "lane", rtIdOverride?: string): Promise<ModelInfo[]> {
	const all = await availableModels();
	const allowed = RUNTIME_PROVIDERS[rtIdOverride ?? runtimeFor(role).id];
	if (!allowed) return all;
	const scoped = all.filter(m => allowed.includes(m.provider));
	return scoped.length ? scoped : all;
}

function fallbacksView() {
	const running = laneModels().filter(l => l.running);
	const ids = (list: Array<string | undefined>) => [...new Set(list.filter((s): s is string => Boolean(s)).map(s => parseSelector(s).model))];
	const harness = (id: string) => ({
		harness: { id, name: HARNESS_NAMES[id] ?? id },
		conditions: !RUNTIME_PROVIDERS[id],
		...(RUNTIME_PROVIDERS[id] ? { providers: RUNTIME_PROVIDERS[id] } : {}),
	});
	const orchRt = runtimeFor("orchestrator").id;
	const lanesRt = runtimeFor("lane").id;
	const workersRt = workerRuntimeId();
	return {
		max: FALLBACK_MAX,
		orchestrator: { chain: fallbackChain("orchestrator").map(entryView), hub_driven: Boolean(hubChain(orchRt, fallbackChain("orchestrator"))), active: orch.status === "stopped" ? [] : ids([runningModel("orchestrator", orch.activeModel)]), primary_down: primaryDown(runningParts("orchestrator", selectorOf(orchestratorModel())).model), ...harness(orchRt) },
		lanes: { chain: fallbackChain("lanes").map(entryView), hub_driven: Boolean(hubChain(lanesRt, fallbackChain("lanes"))), active: ids(running.map(l => (l.active_model ? runningModelFor(l.runtime, l.active_model) : undefined))), primary_down: primaryDown(runningParts("lane", selectorOf(lanesModel())).model), ...harness(lanesRt) },
		workers: { chain: fallbackChain("workers").map(entryView), hub_driven: false, active: ids(running.map(l => l.active_worker_model)), ...harness(workersRt) },
	};
}

export const modelConv = (target: string) => isProjectTarget(target) || isMailTarget(target) || target === QUICK;
export const projectOf = (target: string) => (modelConv(target) && convs.keyOf(target) === target ? target : undefined);
export const convOf = (target: string) => {
	const key = lanes.has(target) ? MAIN : convs.keyOf(target);
	return key === MAIN ? undefined : key;
};
export const ownModelOf = (key: string) => convs.get(key)?.meta.ownModel;
export const convModel = (key: string) => {
	const picked = ownModelOf(key) ?? convs.kindModel(key);
	return picked ? parseSelector(picked) : orchestratorModel();
};
export const sessionModel = (key: string): string => {
	const clean = key.startsWith("conv:") ? key.slice(5) : key;
	if (clean.startsWith("lane:")) {
		const lane = lanes.get(clean.slice(5));
		return lane ? runningModelFor(runtimeForLane(lane).id, lane.model) : runningModel("lane", selectorOf(lanesModel()));
	}
	return runningModel("orchestrator", selectorOf(clean === MAIN ? orchestratorModel() : convModel(clean)));
};

const projectModels = (): Record<string, { own: string; active: string; kind?: string; runs_as?: string }> => {
	const out = Object.fromEntries(convs.conversations().filter(c => modelConv(c.key) && (c.meta.ownModel || convs.kindModel(c.key) || convs.live(c))).map(c => [c.key, { own: c.meta.ownModel ?? "", active: convs.live(c) ? runningModel("orchestrator", c.o.orch.activeModel) : "", ...(convs.kindModel(c.key) ? { kind: convs.kindModel(c.key) } : {}), ...runsAs("orchestrator", selectorOf(convModel(c.key))) }]));
	const quick = convs.ownKinds().includes(QUICK) ? convs.kindModel(QUICK) : undefined;
	if (quick && !out[QUICK]) out[QUICK] = { own: "", active: "", kind: quick, ...runsAs("orchestrator", quick) };
	return out;
};

const withEffort = <T extends { selector: string; thinking?: string[] }>(list: T[]) => list.map(m => ({ ...m, effort: sweetSpot(m.selector, m.thinking).effort }));

export class VerifyRequired extends ControlError {
	constructor(message: string, readonly runtime: string, readonly loginRequired: boolean, readonly command?: string) {
		super(message, 409);
	}
}

export class ForceRequired extends ControlError {
	constructor(message: string, readonly contextTokens: number) {
		super(message, 409);
	}
}

const isActiveRoleRuntime = (id: string): boolean => runtimeIdOf("orchestrator") === id || runtimeIdOf("lane") === id || workerRuntimeId() === id;

export async function ensureRuntimeReady(runtimeId: string, _explicit = false): Promise<void> {
	const detected = (await detectAll(false)).find(d => d.id === runtimeId);
	const login = detected?.installed && detected.hasAdapter ? await loginView(runtimeId as never, false) : undefined;
	if (!detected?.installed || !detected.hasAdapter) {
		throw new VerifyRequired(refusalFor(runtimeId, detected, lastReport(runtimeId), login) ?? "설치되어 있지 않아요", runtimeId, false);
	}
	const active = isActiveRoleRuntime(runtimeId);
	if (login?.checked && !login.ready && (runtimeId !== DEFAULT_RUNTIME || !active)) {
		throw new VerifyRequired(LOGIN_REFUSAL, runtimeId, true, login.command);
	}
	if (active) return;
	const reason = refusalFor(runtimeId, detected, lastReport(runtimeId), login);
	if (reason) throw new VerifyRequired(reason, runtimeId, Boolean(login?.checked && !login.ready), login?.command);
}

export async function setModelBinding(modelInput: string, opts: { runtime?: string | null; pinned?: boolean }) {
	const raw = modelInput.trim();
	if (!raw) throw new ControlError("model is required");
	const available = await availableModels();
	const model = available.length ? resolveModel(splitThinking(raw).model, available) : splitThinking(raw).model;
	if (opts.runtime !== undefined) {
		if (opts.runtime === null || opts.runtime.trim() === "") {
			setModelRuntime(model, null);
		} else {
			const rtId = parseRuntimeId(opts.runtime);
			if (!rtId) throw new ControlError(`unknown runtime "${opts.runtime}"`);
			if (!runtimeSupportsModel(rtId, model)) throw new ControlError(`${HARNESS_NAMES[rtId] ?? rtId} does not support model "${model}"`);
			setModelRuntime(model, rtId);
		}
	}
	if (typeof opts.pinned === "boolean") setPinnedModel(model, opts.pinned);
	const bindings = modelRuntimes();
	const pinned = pinnedModels();
	return { ok: true as const, model, runtime: bindings[model] ?? null, pinned: pinned.includes(model), model_runtimes: bindings, pinned_models: pinned };
}

export async function modelsView(refresh = false) {
	const available = await availableModels();
	const rtView = await runtimesView(refresh).catch(() => undefined);
	const orchM = orchestratorModel();
	const lanesM = lanesModel();
	const workersM = parseSelector(workerModel());
	const orchRt = runtimeFor("orchestrator").id;
	const lanesRt = runtimeFor("lane").id;
	const workersRt = resolveModelRuntime(workerModel(), { explicit: workerRuntime(), explicitModel: false, role: "worker" });
	const laneList = laneModels();
	const inUse = liveModelsInUse();
	const pinned = pinnedModels();
	const inUseModels = new Set<string>([
		parseSelector(orchM.model).model,
		parseSelector(lanesM.model).model,
		workersM.model,
		...laneList.flatMap(l => [parseSelector(l.model).model, ...(l.active_model ? [parseSelector(l.active_model).model] : [])]),
		...(Array.isArray(inUse) ? inUse : []).map(r => parseSelector(r.model).model),
	].filter(Boolean));
	const keepSet = new Set<string>([...inUseModels, ...pinned]);
	return {
		orchestrator: { ...orchM, runtime: orchRt, ...runsAsFor(orchRt, selectorOf(orchM)) },
		lanes_default: { ...lanesM, runtime: lanesRt, ...runsAsFor(lanesRt, selectorOf(lanesM)) },
		workers: { ...workersM, runtime: workersRt, ...runsAsFor(workersRt, workerModel()) },
		lanes: laneList.map(l => ({ ...l, ...runsAsFor(l.runtime, selectorOf(l), l.active_model) })),
		conversations: projectModels(),
		thinking_levels: [...THINKING_LEVELS],
		available: withEffort(available),
		pickable: withEffort(modelChoices(available, keepSet)),
		runtimes: rtView?.runtimes ?? [],
		model_runtimes: modelRuntimes(),
		pinned_models: pinned,
		in_use_models: [...inUseModels],
		notes: { orchestrator: ORCHESTRATOR_NOTE, workers: workersNote(), fallback: FALLBACK_NOTE },
		fallbacks: fallbacksView(),
		in_use: inUse,
		replies: await (await import("./reply-model-choices.ts")).replyDefaultView(available),
	};
}

export const providersView = async () => listProviders(providersInUse());

export function resolveModel(input: string, available: ModelInfo[]): string {
	const q = input.trim().toLowerCase();
	if (!available.length) return input.trim();
	const exact = available.find(m => m.selector.toLowerCase() === q);
	if (exact) return exact.selector;
	const hits = available.filter(m => m.selector.toLowerCase().includes(q) || m.name.toLowerCase().includes(q));
	if (hits.length === 1) return hits[0].selector;
	if (!hits.length) throw new ControlError(`unknown model "${input}" (see GET /api/models or /model)`);
	throw new ControlError(`"${input}" matches ${hits.length} models: ${hits.slice(0, 8).map(m => m.selector).join(", ")}${hits.length > 8 ? ", ..." : ""}`);
}

function resolveRuntimeInput(rawModel: string | undefined, rawThinking: string | undefined, available: ModelInfo[]): { model?: string; thinking?: string } {
	let model = rawModel;
	let thinking = rawThinking;
	if (model && !available.some(m => m.selector.toLowerCase() === model!.toLowerCase())) {
		const h = splitHyphenThinking(model);
		if (h.thinking && available.some(a => a.selector.toLowerCase() === h.model.toLowerCase() || a.selector.toLowerCase() === `agy/${h.model.toLowerCase()}`)) {
			model = h.model;
			thinking ??= h.thinking;
		}
	}
	return { model: model ? resolveModel(model, available) : undefined, thinking };
}

function resolveScopedModel(
	model: string | undefined,
	thinking: string | undefined,
	allAvailable: ModelInfo[],
	targetRtId: string,
	allowFallback: boolean,
): { model?: string; thinking?: string } {
	if (!model || !allAvailable.length) return resolveRuntimeInput(model, thinking, allAvailable);
	const owned = allAvailable.filter(m => m.runtimes?.includes(targetRtId));
	const compat = allAvailable.filter(m => runtimeSupportsModel(targetRtId, m.selector));
	const pools: ModelInfo[][] = [];
	if (owned.length) pools.push(owned);
	if (compat.length && compat.length !== owned.length) pools.push(compat);
	if (allowFallback || !pools.length) pools.push(allAvailable);
	for (let i = 0; i < pools.length; i++) {
		try {
			return resolveRuntimeInput(model, thinking, pools[i]!);
		} catch (e) {
			if (i === pools.length - 1 || !(e instanceof ControlError) || !e.message.startsWith("unknown model ")) throw e;
		}
	}
	return resolveRuntimeInput(model, thinking, allAvailable);
}

export async function setLaneWorker(target: string, input: string, byLane: boolean, by: string) {
	const name = target.startsWith("lane:") ? target.slice(5) : "";
	const lane = lanes.get(name);
	if (!lane) throw new ControlError(`worker_model needs target "workers" or "lane:<name>" of an existing lane (got "${target}")`);
	const split = splitThinking(input);
	const resolved = resolveRuntimeInput(split.model, split.thinking || undefined, await runtimeModels("lane", runtimeForWorker(lane).id));
	const thinking = resolved.thinking || parseSelector(laneWorkerModel(lane)).thinking;
	if (!(THINKING_LEVELS as readonly string[]).includes(thinking)) throw new ControlError(`thinking must be one of ${THINKING_LEVELS.join(", ")}`);
	const selector = selectorOf({ model: resolved.model!, thinking });
	noteModelChange(laneWorkersPick(name), laneWorkerModel(lane), selector, by);
	const applied = setLaneWorkerModel(name, selector, byLane);
	return { ok: true as const, target, worker_model: selector, applied, note: applied === "live" ? `Lane ${name} starts its next task workers on ${selector}.` : `Saved. Lane ${name} runs its task workers on ${selector} when it is next resumed.` };
}

export type ModelChange = { ok: true; target: string; model: string; thinking: string; runtime?: string; applied: "live" | "restarted" | "next-start" | "next-turn"; note: string };
const PROJECT_NOTE = "Only this conversation changes.";
const projectApplied = (applied: "live" | "restarted" | "next-start") => (applied === "next-start" ? "next-turn" : applied);

const CACHE_WARN_TOKENS = 30_000;

function cacheWarning(who: string, ctx: Ctx, modelChanged: boolean, runtimeChanged = false): ForceRequired {
	const what = runtimeChanged ? "its runtime" : modelChanged ? "its model" : "its effort";
	return new ForceRequired(
		`${who} is running with a context of ${describeCtx(ctx)}. Changing ${what} starts its prompt cache over, so the next turn re-writes that whole context into the cache (about 2x the input price). Nothing was changed. To confirm, repeat the command with --force (API: "force": true).`,
		ctx.tokens,
	);
}

function askBeforeRewrite(who: string, ctx: Ctx | undefined, from: { model: string; thinking: string }, to: { model: string; thinking: string }, force: boolean, runtimeChanged = false, rtId = runtimeFor("orchestrator").id): void {
	if (force || !ctx || ctx.tokens < CACHE_WARN_TOKENS) return;
	const modelChanged = to.model !== from.model;
	if (!runtimeChanged && !modelChanged && (to.thinking === from.thinking || keepsCacheOnEffort(rtId, to.model))) return;
	throw cacheWarning(who, ctx, modelChanged, runtimeChanged);
}

const liveCtxOf = (key: string): Ctx | undefined => {
	const c = convs.get(key);
	return c && convs.live(c) ? c.o.orch.ctx : undefined;
};

export function inheritMain(key: string, force: boolean, by = "owner"): ModelChange {
	const own = Boolean(ownModelOf(key)), back = convs.kindModel(key);
	const before = convModel(key);
	if (own) askBeforeRewrite(`Conversation ${key}`, liveCtxOf(key), before, back ? parseSelector(back) : orchestratorModel(), force);
	const applied = own ? projectApplied(convs.setOwnModel(key, undefined)) : "live";
	if (own) noteModelChange(key, selectorOf(before), selectorOf(convModel(key)), by);
	return { ok: true, target: key, ...convModel(key), applied, note: own ? PROJECT_NOTE : "unchanged" };
}

export async function setModel(target: string, modelInput?: string, thinkingInput?: string, force = false, by = "owner", runtimeInput?: string): Promise<ModelChange> {
	const split = modelInput ? splitThinking(modelInput) : undefined;
	const model = split?.model;
	const thinking = thinkingInput ?? split?.thinking;
	const explicitRuntime = runtimeInput?.trim() ? parseRuntimeId(runtimeInput.trim()) : undefined;
	if (runtimeInput?.trim() && !explicitRuntime) throw new ControlError(`unknown runtime "${runtimeInput.trim()}"`);
	if (!model && !thinking && !explicitRuntime) throw new ControlError("model, thinking or runtime required");
	if (thinking && !(THINKING_LEVELS as readonly string[]).includes(thinking)) throw new ControlError(`thinking must be one of ${THINKING_LEVELS.join(", ")}`);
	let current: { model: string; thinking: string };
	if (target === "orchestrator") current = orchestratorModel();
	else if (target === "lanes") current = lanesModel();
	else if (target === "workers") current = parseSelector(workerModel());
	else if (target.startsWith("lane:") && lanes.has(target.slice(5))) current = parseSelector(lanes.get(target.slice(5))!.model);
	else if (projectOf(target)) current = convModel(target);
	else throw new ControlError(`target must be "orchestrator", "lanes", "workers" or "lane:<name>" of an existing lane (got "${target}")`);
	const role = roleOfTarget(target);
	const curLane = target.startsWith("lane:") ? lanes.get(target.slice(5)) : undefined;
	const curRtId = curLane ? runtimeForLane(curLane).id : target === "workers" ? resolveModelRuntime(workerModel(), { explicit: workerRuntime(), explicitModel: false, role: "worker" }) : runtimeFor(role).id;
	const isConv = Boolean(projectOf(target));
	if (isConv && explicitRuntime && explicitRuntime !== curRtId) {
		throw new ControlError("per-conversation runtime override is not supported; switch orchestrator runtime instead");
	}
	const allAvailable = await availableModels();
	const resolved = resolveScopedModel(model, thinking, allAvailable, explicitRuntime ?? curRtId, !explicitRuntime && !isConv);
	const curRunning = runningPartsFor(curRtId, selectorOf(current));
	const from = curRunning.model ? curRunning : current;
	let picked = resolved.model ?? from.model;
	let availableRuntimes: RuntimeId[] | undefined;
	if (!isConv && !explicitRuntime && resolved.model) {
		const detectedList = await detectAll(false);
		const readyChecks = await Promise.all(
			detectedList.map(async d => {
				if (!d.installed || !d.hasAdapter) return undefined;
				const login = await loginView(d.id as never, false).catch(() => undefined);
				const active = isActiveRoleRuntime(d.id);
				if (login?.checked && !login.ready && (d.id !== DEFAULT_RUNTIME || !active)) return undefined;
				return active || d.id === DEFAULT_RUNTIME || !refusalFor(d.id, d, lastReport(d.id), login) ? d.id : undefined;
			}),
		);
		const avail = readyChecks.filter((id): id is RuntimeId => Boolean(id));
		if (avail.length) availableRuntimes = avail;
	}
	const nextRtId = isConv
		? curRtId
		: explicitRuntime ?? (resolved.model ? resolveModelRuntime(picked, { laneRuntime: curLane ? curRtId : undefined, role: target === "workers" ? "worker" : role, explicitModel: true, availableRuntimes }) : curRtId);
	if (!model && explicitRuntime && !runtimeSupportsModel(nextRtId, picked)) {
		picked = splitThinking(defaultForRole(target === "workers" ? "worker" : "primary", role, nextRtId)).model;
	}
	if (!runtimeSupportsModel(nextRtId, picked)) throw new ControlError(`${HARNESS_NAMES[nextRtId] ?? nextRtId} does not support model "${picked}"`);
	const runtimeChanged = nextRtId !== curRtId;
	if (runtimeChanged && (allAvailable.length > 0 || explicitRuntime)) await ensureRuntimeReady(nextRtId, Boolean(explicitRuntime));
	const levels = allAvailable.find(m => m.selector === picked)?.thinking;
	const levelIsOwners = ["orchestrator", "lanes", "workers"].includes(target) ? Boolean(cfg.models?.[target as FallbackTarget]?.thinking) : (!isConv || Boolean(ownModelOf(target))) && current.thinking !== sweetSpot(current.model, allAvailable.find(m => m.selector === current.model)?.thinking).effort;
	const ownerLevelOnNewModel = levels && from.thinking !== "off" && (EFFORT_ORDER as readonly string[]).includes(from.thinking) ? clampEffort(from.thinking as Effort, levels) : from.thinking;
	const levelAfterModelChange = picked === from.model ? from.thinking : levelIsOwners ? ownerLevelOnNewModel : sweetSpot(picked, levels).effort;
	const chosenLevel = resolved.thinking ?? levelAfterModelChange;
	const validLevel = levels?.length && (picked.startsWith("agy/") || nextRtId === "agy") && !levels.includes(chosenLevel) ? clampEffort((EFFORT_ORDER as readonly string[]).includes(chosenLevel) ? (chosenLevel as Effort) : "medium", levels) : chosenLevel;
	const next = { model: picked, thinking: validLevel };
	const storedBase = { model: picked, thinking: resolved.thinking ? validLevel : (levelIsOwners ? next.thinking : undefined) };
	const stored = target === "workers" && (explicitRuntime || runtimeChanged || cfg.models?.workers?.runtime) ? { ...storedBase, runtime: nextRtId } : storedBase;
	const done = (applied: ModelChange["applied"], note: string): ModelChange => {
		noteModelChange(target, selectorOf(current), selectorOf(next), by);
		return { ok: true, target, ...next, runtime: nextRtId, applied, note };
	};
	if (!runtimeChanged && next.model === current.model && next.thinking === current.thinking && target !== "workers" && (!isConv || ownModelOf(target))) return { ok: true, target, ...next, runtime: nextRtId, applied: "live", note: "unchanged" };
	if (isConv) {
		askBeforeRewrite(`Conversation ${target}`, liveCtxOf(target), from, next, force, runtimeChanged, curRtId);
		return done(projectApplied(convs.setOwnModel(target, selectorOf(next))), PROJECT_NOTE);
	}
	if (target === "orchestrator") {
		askBeforeRewrite("The orchestrator", orchestratorPid() === undefined ? undefined : orch.ctx, from, next, force, runtimeChanged, curRtId);
		if (explicitRuntime || runtimeChanged) setRuntime(["orchestrator"], nextRtId);
		updateModels("orchestrator", stored);
		const applied = applyModelChange();
		convs.followMain(runtimeChanged);
		const rtNote = runtimeChanged ? ` (${HARNESS_NAMES[nextRtId] ?? nextRtId})` : "";
		return done(applied, applied === "live" ? `Orchestrator switched to ${selectorOf(next)}${rtNote} on its session. ${ORCHESTRATOR_NOTE}` : applied === "restarted" ? `Orchestrator restarting on ${selectorOf(next)}${rtNote}. ${ORCHESTRATOR_NOTE}` : `Saved. The orchestrator switches to ${selectorOf(next)}${rtNote} when its current turn ends (or on its next start). ${ORCHESTRATOR_NOTE}`);
	}
	if (target === "lanes") {
		if (explicitRuntime || runtimeChanged) setRuntime(["lanes"], nextRtId);
		updateModels("lanes", stored);
		return done("next-start", "Saved. Lanes launched from now on use it; running lanes keep their model (change one with a lane target).");
	}
	if (target === "workers") {
		updateModels("workers", stored);
		const running = [...lanes.values()].filter(l => l.proc).map(l => l.name);
		for (const name of running) setLaneWorkerModel(name, undefined);
		return done(running.length ? "live" : "next-start", `Saved as models.workers. Lanes run their task workers on ${selectorOf(next)} (${HARNESS_NAMES[nextRtId] ?? nextRtId}) from now on${running.length ? ` (running: ${running.join(", ")} start their next workers on it)` : ""}.`);
	}
	const name = target.slice(5);
	const lane = lanes.get(name)!;
	askBeforeRewrite(`Lane ${name}`, lane.proc ? lane.ctx : undefined, from, next, force, runtimeChanged, curRtId);
	const applied = await setLaneModel(name, selectorOf(next), explicitRuntime || runtimeChanged ? nextRtId : undefined);
	return done(applied, applied === "live" ? `Lane ${name} switched to ${selectorOf(next)} on its session.` : applied === "restarted" ? `Lane ${name} restarted on ${selectorOf(next)} (${HARNESS_NAMES[nextRtId] ?? nextRtId}), resuming its session.` : `Saved. Lane ${name} uses it when it is next resumed.`);
}

export async function setFallback(target: string, chain: unknown[]) {
	if (target !== "orchestrator" && target !== "lanes" && target !== "workers") throw new ControlError(`target must be "orchestrator", "lanes" or "workers" (got "${target}")`);
	if (chain.length > FALLBACK_MAX) throw new ControlError(`at most ${FALLBACK_MAX} fallback models per chain (got ${chain.length})`);
	const role = roleOfTarget(target);
	const rtId = target === "workers" ? workerRuntimeId() : runtimeFor(role).id;
	const available = await runtimeModels(role, rtId);
	const primary = runningPartsFor(rtId, target === "orchestrator" ? selectorOf(orchestratorModel()) : target === "lanes" ? selectorOf(lanesModel()) : workerModel()).model;
	const seen = new Set<string>();
	const known = new Set(fallbackChain(target as FallbackTarget).map(entryId));
	const clean: FallbackEntry[] = [];
	const allowed = RUNTIME_PROVIDERS[rtId];
	for (const input of chain) {
		const entry = entryOf(input);
		if (!entry) throw new ControlError("each fallback entry needs a model");
		const split = splitThinking(entry.model);
		if (split.thinking && !(THINKING_LEVELS as readonly string[]).includes(split.thinking)) throw new ControlError(`thinking must be one of ${THINKING_LEVELS.join(", ")}`);
		const model = resolveModel(split.model, available);
		const next: FallbackEntry = { ...entry, model: split.thinking ? `${model}:${split.thinking}` : model };
		if (target === "workers" && !next.key_file && !isPlain(next)) throw new ControlError("the task workers' chain takes bare models and API-key entries only (a condition, cap or revert needs a key_file there)");
		if (target === "workers") delete next.workers;
		if (allowed && !isPlain(next)) throw new ControlError(`${HARNESS_NAMES[rtId] ?? rtId} takes a plain fallback list: no conditions, caps, revert or API keys`);
		if (allowed && !allowed.includes(providerOf(model))) throw new ControlError(`${HARNESS_NAMES[rtId] ?? rtId} runs ${allowed.join("/")} models only (got ${model})`);
		if (next.key_file && !keyFileOk(next.key_file)) throw new ControlError(`key_file "${next.key_file}" must name an existing file in <data dir>/secrets/ whose name contains "api-key" or "api_key" (for example anthropic-api-key)`);
		if (next.key_file && !keyProviderOk(next)) throw new ControlError("API-key entries support anthropic, openai and openrouter models, and the key goes over https only to the provider's own API host or a host listed in config.json key_hosts (set base_url and api on the entry for another provider)");
		if (next.key_file && next.enabled === undefined && !known.has(entryId(next))) next.enabled = false;
		if (!next.key_file && next.model === primary) continue;
		if (seen.has(entryId(next))) continue;
		seen.add(entryId(next));
		clean.push(next);
	}
	const changed = JSON.stringify(fallbackChain(target as FallbackTarget)) !== JSON.stringify(clean);
	setFallbackChain(target as FallbackTarget, clean);
	warmKeyedCatalogs(clean);
	const applied = !changed || target === "workers" ? "next-start" : target === "orchestrator" ? applyOrchestratorChain() : (applyLaneChain(), "updated");
	return { ok: true, target, chain: clean.map(entryView), applied, note: FALLBACK_NOTE };
}
