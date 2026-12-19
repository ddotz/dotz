import { cleanRows, type EffortRow } from "./effort-knee.ts";
import { capEffort, EFFORT_ORDER, type Effort } from "./model-effort.ts";
import type { QuotaPressure } from "./usage-primary.ts";

export type Difficulty = "light" | "standard" | "hard";
export type Route = { selector: string; basis: "configured" | "benchmark" | "ladder"; score?: number; cost?: number };
export type WorkerRoutes = Record<Difficulty, Route>;

/** The least score a hard route must gain over the configured level. */
export const ROUTE_MIN_GAIN = 1;
const SYNTHETIC_MODEL_RE = /-orchestrator(?:-|$)/i;
const TIGHT_HARD_COST_CAP = 1.5;

const LADDER: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];
const isLevel = (v: string): boolean => (EFFORT_ORDER as readonly string[]).includes(v) || v === "none" || v === "auto";

type Point = { model: string; selector: string; effort: Effort; score: number; cost: number; minutes?: number };
type Anchor = { selector: string; model: string; level: string };
type Better = (a: Point, b: Point) => number;

const splitSelector = (selector: string): { model: string; level: string } => {
	const s = selector.trim();
	const i = s.lastIndexOf(":");
	const level = i > 0 ? s.slice(i + 1).toLowerCase() : "";
	return i > 0 && isLevel(level) ? { model: s.slice(0, i), level } : { model: s, level: "" };
};
const bySelector = (a: Point, b: Point): number => (a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0);
const descending = (a: number, b: number): number => (a > b ? -1 : a < b ? 1 : 0);
const first = (points: readonly Point[], better: Better): Point | undefined => points.reduce<Point | undefined>((best, p) => (best && better(best, p) <= 0 ? best : p), undefined);

/** Keeps only non-dominated (score, cost, minutes) points across all candidate models and efforts. */
export function paretoFrontier<T extends { score: number; cost: number; minutes?: number }>(points: readonly T[]): T[] {
	return points.filter((a, i) =>
		!points.some((b, j) => {
			if (i === j) return false;
			if (b.score < a.score || b.cost > a.cost) return false;
			const bothTime = a.minutes !== undefined && b.minutes !== undefined;
			if (bothTime && b.minutes! > a.minutes!) return false;
			if (a.minutes !== undefined && b.minutes === undefined) return false;
			return b.score > a.score || b.cost < a.cost || (bothTime && b.minutes! < a.minutes!);
		}),
	);
}

/**
 * Routes a task subagent by difficulty. Standard is the configured worker selector (or shifted down on the Pareto frontier under
 * tight/critical account quota pressure). Hard and light move to the allowed non-dominated benchmark point with the best
 * price-performance trade above or below the anchor; without a row for the anchor they step one level up or down the same model.
 * A light point never exceeds `high` effort and never takes longer than the anchor (when both times are known). Candidates are
 * `provider/id` selectors: the same id under two providers is two models.
 */
export function workerRoutes(i: {
	anchor: string;
	candidates: readonly string[];
	rowsOf: (model: string) => readonly EffortRow[];
	ownerOnly: (selector: string) => string | undefined;
	levelsOf?: (model: string) => readonly string[] | undefined;
	pressure?: QuotaPressure;
}): WorkerRoutes {
	const parsed = splitSelector(i.anchor);
	const anchor: Anchor = { selector: i.anchor, ...parsed };
	const pressure: QuotaPressure = i.pressure ?? "normal";
	const anchorRow = cleanRows(i.rowsOf(anchor.model)).find(r => r.effort === anchor.level);
	const configured: Route = { selector: anchor.selector, basis: "configured", ...(anchorRow ? { score: anchorRow.score, cost: anchorRow.cost } : {}) };
	const listed = (model: string, level: string): boolean => i.levelsOf?.(model)?.includes(level) ?? true;
	const open = (model: string, level: string): boolean => listed(model, level) && !i.ownerOnly(`${model}:${level}`);

	if (!anchorRow) {
		const at = LADDER.indexOf(anchor.level as Effort);
		const step = (levels: readonly Effort[], cap = false): Route => {
			const level = levels.find(l => (!cap || capEffort(l) === l) && open(anchor.model, l));
			return level ? { selector: `${anchor.model}:${level}`, basis: "ladder" } : configured;
		};
		if (at < 0) return { light: configured, standard: configured, hard: configured };
		const light = step(LADDER.slice(0, at).reverse(), true);
		const standard = pressure === "critical" ? light : configured;
		const hard = pressure === "critical" ? standard : step(LADDER.slice(at + 1), true);
		return { light, standard, hard };
	}

	const models = new Set([anchor.model, ...i.candidates.map(c => splitSelector(c).model).filter(m => m === anchor.model || !SYNTHETIC_MODEL_RE.test(m))]);
	const allPoints: Point[] = [...models].flatMap(model =>
		cleanRows(i.rowsOf(model)).flatMap(r => (LADDER.includes(r.effort) && open(model, r.effort) ? [{ model, selector: `${model}:${r.effort}`, effort: r.effort, score: r.score, cost: r.cost, ...(r.minutes !== undefined ? { minutes: r.minutes } : {}) }] : [])),
	).sort(bySelector);
	const points = paretoFrontier(allPoints);

	const route = (p: Point | undefined, fallback: Route = configured): Route => {
		if (!p || (p.model === anchor.model && p.effort === anchor.level)) return fallback;
		return { selector: p.selector, basis: "benchmark", score: p.score, cost: p.cost };
	};
	const gain = (p: Point): number => (p.score - anchorRow.score) / (p.cost - anchorRow.cost);
	const saving = (p: Point): number => (anchorRow.cost - p.cost) / Math.max(anchorRow.score - p.score, ROUTE_MIN_GAIN);
	const cheaper: Better = (a, b) => a.cost - b.cost || bySelector(a, b);
	const slower = (p: Point): boolean => p.minutes !== undefined && anchorRow.minutes !== undefined && p.minutes > anchorRow.minutes;

	const light = first(
		points.filter(p => p.cost < anchorRow.cost && !slower(p) && capEffort(p.effort) === p.effort),
		(a, b) => descending(saving(a), saving(b)) || descending(a.score, b.score) || bySelector(a, b),
	);
	const lightRoute = route(light);

	let standard = configured;
	if (pressure === "critical") {
		standard = lightRoute;
	} else if (pressure === "tight") {
		const tightStd = first(
			points.filter(p => p.cost < anchorRow.cost && p.score >= anchorRow.score - 2 && !slower(p) && capEffort(p.effort) === p.effort),
			(a, b) => descending(a.score, b.score) || cheaper(a, b),
		);
		standard = route(tightStd);
	}

	const above = points.filter(p => p.score >= anchorRow.score + ROUTE_MIN_GAIN);
	const free = above.filter(p => p.cost <= anchorRow.cost);
	let hardPoint: Point | undefined;
	if (pressure === "critical") {
		hardPoint = first(free, (a, b) => descending(a.score, b.score) || cheaper(a, b));
	} else if (free.length) {
		hardPoint = first(free, (a, b) => descending(a.score, b.score) || cheaper(a, b));
	} else {
		const eligible = pressure === "tight" ? above.filter(p => p.cost <= anchorRow.cost * TIGHT_HARD_COST_CAP) : above;
		hardPoint = first(eligible, (a, b) => descending(gain(a), gain(b)) || cheaper(a, b));
	}
	return { light: lightRoute, standard, hard: route(hardPoint, standard) };
}
