// When a new model appears, this install collects the published per-effort results itself and records the model's sweet spot (hub/effort-knee.ts).
// One tick looks at the connected providers' model list. The first tick only records the ids as the baseline: nothing is collected for the models
// that were already there. Later, an id that is not in the baseline and has no table row, and a model the config names that has neither a table
// row nor a recorded benchmark value, is collected: one model per tick, at most MAX_PER_DAY collections in 24 hours. A collection that finds no
// usable rows is recorded as provisional and tried again a day later for two weeks, then it waits until the model list changes.
// The fetch, the clock, the data folder and the lists are injected; hub/effort-collect.ts is the real collector.
import { benchmarkEffort, cleanRows } from "./effort-knee.ts";
import { cleanWeight, type EffortEntry, type EffortSource, httpsUrl, loadState, saveState, validId } from "./effort-store.ts";
import { bareId, sweetSpot, tableEffort } from "./model-effort.ts";

export type Collected = { rows: unknown; sources: Array<{ url: unknown }>; weight?: unknown };
export type LearnDeps = {
	dir: string;
	enabled: () => boolean;
	/** The model selectors of the connected providers. */
	listed: () => Promise<string[]>;
	/** The models config.json names (the three targets and their fallbacks). */
	named: () => string[];
	collect: (id: string) => Promise<Collected | undefined>;
	/** Optional single-fetch batch collector: when present, refreshes all missing/stale listed models together so cross-model comparisons share one benchmark snapshot. */
	collectBatch?: (ids: readonly string[]) => Promise<ReadonlyMap<string, Collected> | undefined>;
	/** Re-sync verified benchmark entries after this many ms when `collectBatch` is used (default REFRESH_DAYS). */
	refreshMs?: number;
	now: () => number;
	/** A benchmark value was recorded for a model that had none. */
	learned: (entry: EffortEntry) => void;
};

export const MAX_PER_DAY = 3;
export const RETRY_DAYS = 14;
export const REFRESH_DAYS = 7;
const DAY_MS = 24 * 3600_000;
const SYNTHETIC_MODEL_RE = /-orchestrator(?:-|$)/i;
const iso = (ms: number): string => new Date(ms).toISOString();
const idsOf = (selectors: readonly string[]): string[] => [...new Set(selectors.map(bareId).filter(validId))];
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every(x => b.includes(x));

function buildEntry(id: string, got: Collected | undefined, prev: EffortEntry | undefined, now: number): EffortEntry {
	const rows = cleanRows(got?.rows), effort = benchmarkEffort(rows);
	const sources: EffortSource[] = (got?.sources ?? []).flatMap(s => {
		const url = httpsUrl(s?.url);
		return url ? [{ url, at: iso(now) }] : [];
	});
	if (effort && sources.length) {
		const chosen = rows.find(r => r.effort === effort);
		const weight = cleanWeight({ ...(chosen ? { cost: chosen.cost, score: chosen.score } : {}), ...(cleanWeight(got?.weight) ?? {}) });
		return { id, effort, rows, sources, at: iso(now), status: "benchmark", ...(weight ? { weight } : {}) };
	}
	const first = prev?.first ?? iso(now), stopped = now - Date.parse(first) >= RETRY_DAYS * DAY_MS;
	return { id, effort: sweetSpot(id).effort, rows: [], sources: [], at: iso(now), status: "provisional", tries: (prev?.tries ?? 0) + 1, first, ...(stopped ? { stopped: true } : { next: iso(now + DAY_MS) }) };
}

/** One look at the model list; collects one model (or all due/stale models in a single board fetch when `collectBatch` is supplied). */
export async function learnTick(d: LearnDeps): Promise<EffortEntry | undefined> {
	if (!d.enabled()) return undefined;
	const ids = idsOf(await d.listed());
	if (!ids.length) return undefined;
	const now = d.now();
	const state = loadState(d.dir);
	if (d.collectBatch) {
		const listChanged = !state.listed || !sameSet(state.listed, ids);
		if (!state.baseline) state.baseline = ids;
		if (listChanged) {
			for (const e of Object.values(state.entries)) delete e.stopped;
			state.listed = ids;
			saveState(d.dir, state);
		}
		const refreshMs = d.refreshMs ?? REFRESH_DAYS * DAY_MS;
		const all = idsOf([...d.named(), ...ids]).filter(id => !SYNTHETIC_MODEL_RE.test(id));
		const due = (id: string): boolean => {
			const e = state.entries[id];
			if (!e) return true;
			if (e.status === "benchmark") return now - Date.parse(e.at) >= refreshMs;
			return !e.stopped && (!e.next || Date.parse(e.next) <= now);
		};
		const triggered = all.filter(due);
		const recent = state.attempts.filter(t => now - t < DAY_MS);
		if (!triggered.length || recent.length >= MAX_PER_DAY) return undefined;
		// Refresh every connected model in the same single fetch whenever any model triggers a fetch so all rows share one leaderboard version.
		const batch = all.filter(id => {
			const e = state.entries[id];
			return !e || e.status === "benchmark" || (!e.stopped && (!e.next || Date.parse(e.next) <= now));
		});
		let found: ReadonlyMap<string, Collected> | undefined;
		try {
			found = await d.collectBatch(batch);
		} catch {
			// A failed fetch leaves existing verified entries intact and counts toward the daily cap.
			found = undefined;
		}
		const latest = loadState(d.dir);
		latest.attempts = [...recent, now];
		latest.baseline ??= ids;
		latest.listed = ids;
		const updated: EffortEntry[] = [];
		const triggeredSet = new Set(triggered);
		for (const id of batch) {
			const prev = latest.entries[id];
			const got = found?.get(id);
			if (!got && prev?.status === "benchmark") continue;
			if (!got && !triggeredSet.has(id)) continue;
			const entry = buildEntry(id, got, prev, now);
			latest.entries[id] = entry;
			if (entry.status === "benchmark" && (prev?.status !== "benchmark" || prev.effort !== entry.effort)) updated.push(entry);
		}
		saveState(d.dir, latest);
		for (const entry of updated) d.learned(entry);
		return updated[0] ?? latest.entries[triggered[0]!];
	}
	if (!state.baseline) {
		saveState(d.dir, { ...state, baseline: ids, listed: ids });
		return undefined;
	}
	if (!sameSet(state.listed ?? [], ids)) {
		for (const e of Object.values(state.entries)) delete e.stopped;
		state.listed = ids;
		saveState(d.dir, state);
	}
	const baseline = new Set(state.baseline);
	const due = (id: string): boolean => {
		const e = state.entries[id];
		return !e || (e.status === "provisional" && !e.stopped && (!e.next || Date.parse(e.next) <= now));
	};
	const candidates = idsOf([...d.named(), ...ids.filter(id => !baseline.has(id))]).filter(id => tableEffort(id) === undefined && due(id));
	const recent = state.attempts.filter(t => now - t < DAY_MS);
	const id = candidates[0];
	if (!id || recent.length >= MAX_PER_DAY) return undefined;
	saveState(d.dir, { ...state, attempts: [...recent, now] });

	let got: Collected | undefined;
	try {
		got = await d.collect(id);
	} catch {
		// A failed fetch is the same as no rows found: the model stays provisional and is tried again tomorrow.
		got = undefined;
	}
	const latest = loadState(d.dir);
	const entry = buildEntry(id, got, latest.entries[id], now);
	saveState(d.dir, { ...latest, entries: { ...latest.entries, [id]: entry } });
	if (entry.status === "benchmark") d.learned(entry);
	return entry;
}
