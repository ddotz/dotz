// The sweet-spot rule as one pure function: from a model's published per-effort results (score, cost per task) to its default effort.
// Lower efforts strictly dominated by a higher effort (worse or equal score at higher or equal cost) are dropped first. Among the
// remaining steps, each step's marginal return is `Δscore / Δcost` (points per dollar). The knee is the interior effort right before
// the sharpest drop in marginal return (`sIn / sOut`), ignoring steps whose incoming return already collapsed below MIN_INCOMING_SHARE
// of the curve's peak return. This is invariant to price scale and unaffected by whether the model lists an extreme `max` tier.
// `benchmarkEffort` evaluates cliffs at or below `high` first (falling back to the capped full-curve knee when gains keep accelerating
// past `high`), so an extreme `xhigh -> max` drop never overrides an earlier diminishing-returns cliff at `medium`.
import { capEffort, EFFORT_ORDER, type Effort } from "./model-effort.ts";

export type EffortRow = { effort: Effort; score: number; cost: number; minutes?: number };
const MIN_ROWS = 3;
const MIN_INCOMING_SHARE = 0.15;

const finite = (v: unknown, max: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max;
const isEffort = (v: unknown): v is Effort => typeof v === "string" && (EFFORT_ORDER as readonly string[]).includes(v);

/** Keeps the rows that are numbers in range with an effort from the fixed list; one row per effort, the first wins. Anything else is dropped. */
export function cleanRows(raw: unknown): EffortRow[] {
	const out = new Map<Effort, EffortRow>();
	for (const r of Array.isArray(raw) ? raw : []) {
		if (!r || typeof r !== "object" || !isEffort(r.effort) || !finite(r.score, 100) || !finite(r.cost, 100_000) || out.has(r.effort)) continue;
		out.set(r.effort, { effort: r.effort, score: r.score, cost: r.cost, ...(finite(r.minutes, 100_000) ? { minutes: r.minutes } : {}) });
	}
	return [...out.values()].sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
}

function dropDominatedLower(rows: readonly EffortRow[]): EffortRow[] {
	return rows.filter((a, i) => !rows.slice(i + 1).some(b => b.score >= a.score && b.cost <= a.cost && (b.score > a.score || b.cost < a.cost)));
}

function marginalSlope(a: EffortRow, b: EffortRow): number {
	const ds = b.score - a.score, dc = b.cost - a.cost;
	if (ds <= 0) return 0;
	if (dc <= 0) return Number.POSITIVE_INFINITY;
	return ds / dc;
}

function pickKnee(rows: readonly EffortRow[], preferCapped: boolean): Effort | undefined {
	const cleaned = cleanRows(rows);
	if (cleaned.length < MIN_ROWS) return undefined;
	const scores = cleaned.map(x => x.score), costs = cleaned.map(x => x.cost);
	if (Math.max(...scores) === Math.min(...scores) || Math.max(...costs) === Math.min(...costs)) return undefined;
	const r = dropDominatedLower(cleaned);
	if (r.length < MIN_ROWS) return r[0]?.effort;
	const slopes = r.slice(1).map((x, i) => marginalSlope(r[i]!, x));
	const sMax = Math.max(...slopes.filter(Number.isFinite), 0);
	if (sMax <= 0) return undefined;
	const interior = r.map((_, i) => i).filter(i => i >= 1 && i <= r.length - 2);
	const minIn = MIN_INCOMING_SHARE * sMax;
	const sharpest = (indices: readonly number[]): Effort | undefined => {
		const cliffs = indices.filter(i => slopes[i - 1]! >= minIn && slopes[i - 1]! > slopes[i]!);
		if (!cliffs.length) return undefined;
		let bestI = cliffs[0]!, bestDrop = -1;
		for (const i of cliffs) {
			const sIn = slopes[i - 1]!, sOut = slopes[i]!;
			const drop = sOut <= 0 ? Number.POSITIVE_INFINITY : sIn / sOut;
			if (drop > bestDrop) {
				bestDrop = drop;
				bestI = i;
			}
		}
		return r[bestI]!.effort;
	};
	if (preferCapped) {
		const withinCap = sharpest(interior.filter(i => capEffort(r[i]!.effort) === r[i]!.effort));
		if (withinCap) return withinCap;
	}
	return sharpest(interior) ?? r[r.length - 1]!.effort;
}

/** The knee of the curve, or undefined when the rows cannot show one (fewer than three efforts, or a flat score or cost). */
export const kneeEffort = (rows: readonly EffortRow[]): Effort | undefined => pickKnee(rows, false);

/** The effort to store for a model: the sharpest diminishing-returns knee at or below high. Clamping to the model's levels happens where it is read (sweetSpot). */
export const benchmarkEffort = (rows: readonly EffortRow[]): Effort | undefined => {
	const knee = pickKnee(rows, true);
	return knee && capEffort(knee);
};
