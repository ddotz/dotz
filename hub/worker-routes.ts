import { DATA_DIR, orchestratorModel, lanesModel, selectorOf, splitThinking, workerModel } from "./config.ts";
import { REFRESH_DAYS } from "./effort-learn.ts";
import { shippedRows } from "./effort-points.ts";
import { workerRoutes, type WorkerRoutes } from "./effort-route.ts";
import { loadState } from "./effort-store.ts";
import { lookupModel } from "./lanegates.ts";
import { bareId, capEffort, EFFORT_ORDER, type Effort, learnedRowsOf } from "./model-effort.ts";
import { ownerOnlyModel } from "./model-guard.ts";
import { heldModels, heldQuota, type ModelInfo } from "./providers.ts";
import { type QuotaPressure, quotaPressureForModel } from "./usage-primary.ts";

const providerOf = (model: string): string => model.slice(0, Math.max(0, model.indexOf("/")));

const isEffort = (level: string | undefined): level is Effort => (EFFORT_ORDER as readonly (string | undefined)[]).includes(level);
const AGY_PARTNER_RE = /(?:^|\/)(?:claude|gpt|codex|o[134])(?:-|$)/i;
const MAX_AUTO_XHIGH_COST = 5;

const sameAgyBucket = (anchorModel: string, candidateModel: string): boolean => AGY_PARTNER_RE.test(anchorModel) === AGY_PARTNER_RE.test(candidateModel);

function onePerModel(models: readonly string[]): string[] {
	const spelled = new Map<string, string>();
	for (const model of models) if (!spelled.has(bareId(model))) spelled.set(bareId(model), model);
	return [...spelled.values()];
}

/**
 * The three routes (light, standard, hard) of a task subagent whose configured worker selector is `anchor`. Candidates are the models of the
 * anchor's provider (and same quota bucket on agy) only, so an API-key anchor never routes back onto the subscription and Gemini never
 * crosses into Claude/GPT quota. Rows prefer live-learned benchmarks (staying on one index version as new models arrive) before falling back
 * to shipped rows. Active account quota pressure shifts standard/hard down along the Pareto frontier automatically.
 */
export function workerRoutesOf(anchor: string, pressureOverride?: QuotaPressure, modelsOverride?: readonly ModelInfo[]): WorkerRoutes {
	const anchorParsed = splitThinking(anchor);
	const anchorModel = anchorParsed.model;
	const held = modelsOverride ?? heldModels();
	const provider = providerOf(anchorModel);
	const roleModels = [selectorOf(orchestratorModel()), selectorOf(lanesModel()), workerModel(), lookupModel()].map(s => splitThinking(s).model).filter(m => m.includes("/"));
	const listed = held?.map(m => m.selector) ?? [];
	const levels = new Map(held?.flatMap(m => (m.thinking ? [[m.selector, m.thinking] as const] : [])));
	const collected = loadState(DATA_DIR).entries;
	const sameProvider = (m: string): boolean => providerOf(m) === provider && (provider !== "agy" || sameAgyBucket(anchorModel, m));
	const staleMs = REFRESH_DAYS * 24 * 3600_000;
	const now = Date.now();
	const rowsFor = (model: string) => {
		const live = learnedRowsOf(model);
		if (live?.length) return live;
		const shipped = shippedRows(model);
		const entry = collected[bareId(model)];
		if (entry?.status === "benchmark" && entry.rows.length) {
			const fresh = Number.isFinite(Date.parse(entry.at)) && now - Date.parse(entry.at) < staleMs;
			if (fresh || !shipped.length) return entry.rows;
		}
		return shipped;
	};
	const anchorCost = rowsFor(anchorModel).find(r => r.effort === anchorParsed.thinking)?.cost;
	const pressure = pressureOverride ?? quotaPressureForModel(heldQuota(), anchor);
	return workerRoutes({
		anchor,
		candidates: onePerModel([anchorModel, ...[...roleModels, ...listed].filter(sameProvider)]),
		rowsOf: rowsFor,
		ownerOnly: selector => {
			const ownerBlock = ownerOnlyModel(selector);
			if (ownerBlock) return ownerBlock;
			const { model, thinking } = splitThinking(selector);
			if (isEffort(thinking) && capEffort(thinking) !== thinking) {
				if (thinking === "max") return "above the automatic effort ceiling";
				const row = rowsFor(model).find(r => r.effort === thinking);
				if (!row || anchorCost === undefined || row.cost > Math.min(MAX_AUTO_XHIGH_COST, Math.max(anchorCost * 1.25, MAX_AUTO_XHIGH_COST))) return "above the automatic effort ceiling";
			}
			return undefined;
		},
		...(held ? { levelsOf: (model: string) => levels.get(model) } : {}),
		pressure,
	});
}
