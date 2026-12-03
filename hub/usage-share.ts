// What used the plan, for the usage screen: the sessions and models behind at least SHARE_MIN of the last day's spend, from the nightly
// token audit (hub/token-audit.ts writes them into token-audit.json). Opening the screen reads that small file (re-parsed only when it
// changed): no session scan and no model call on the request path.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.ts";

export const USE_FILE = join(DATA_DIR, "token-audit.json");
export const APPLIED_FILE = join(DATA_DIR, "state", "usage-fix-applied.json");

export const SHARE_MIN = 0.1;
// name: the lane name, the task name of a worker, the session id otherwise; model: the model that cost the session most.
export type ShareRow = { kind: "orchestrator" | "lane" | "worker" | "other"; name: string; model: string; cost: number; tokens: number; pct: number };
export type ModelShare = { model: string; cost: number; pct: number };
// One thing the screen offers to fix (hub/token-audit.ts fixesOf); "check" has no apply, only "check the cause". applied_at: the owner applied it after this audit.
export type FixRow = { id: string; fix: "watch" | "compact" | "worker" | "check"; who: { kind: ShareRow["kind"]; name: string }; cost: number; n?: number; target?: string; watch?: string; model?: string; applied_at?: number };
export type UseShare = { at: number; hours: number; cost: number; tokens: number; sessions: number; rows: ShareRow[]; models: ModelShare[]; rest: { sessions: number; pct: number }; fixes?: FixRow[] };
export type SessionUse = { kind: ShareRow["kind"]; name: string; models: Record<string, number>; modelTokens?: Record<string, number>; cost: number; tokens: number };

const round = (n: number, d = 2): number => Number(n.toFixed(d));
const top = (models: Record<string, number>, fallback: Record<string, number> | undefined, preferTokens: boolean): string => {
	const byTok = fallback ? Object.entries(fallback).sort((a, b) => b[1] - a[1]) : [];
	if (preferTokens && (byTok[0]?.[1] ?? 0) > 0) return byTok[0]![0];
	const byCost = Object.entries(models).sort((a, b) => b[1] - a[1]);
	if ((byCost[0]?.[1] ?? 0) > 0) return byCost[0]![0];
	return byTok[0]?.[0] ?? byCost[0]?.[0] ?? "";
};

export function sharesOf(list: SessionUse[], at: number, hours: number, min = SHARE_MIN): UseShare {
	const cost = list.reduce((a, s) => a + s.cost, 0), tokens = list.reduce((a, s) => a + s.tokens, 0);
	const unpricedTokens = list.reduce((a, s) => a + (s.cost === 0 && s.tokens > 0 ? s.tokens : 0), 0);
	const byTokens = cost <= 0 || (tokens > 0 && unpricedTokens / tokens >= SHARE_MIN);
	const part = (c: number, t: number): number => (byTokens ? (tokens > 0 ? t / tokens : 0) : cost > 0 ? c / cost : tokens > 0 ? t / tokens : 0);
	const rows = list
		.map((s): ShareRow => ({ kind: s.kind, name: s.name, model: top(s.models, s.modelTokens, byTokens), cost: round(s.cost), tokens: s.tokens, pct: round(part(s.cost, s.tokens) * 100, 1) }))
		.filter(r => r.pct >= min * 100)
		.sort((a, b) => b.pct - a.pct);
	const byModelCost: Record<string, number> = {};
	const byModelTok: Record<string, number> = {};
	for (const s of list) {
		for (const [m, c] of Object.entries(s.models)) byModelCost[m] = (byModelCost[m] ?? 0) + c;
		if (s.modelTokens) for (const [m, t] of Object.entries(s.modelTokens)) byModelTok[m] = (byModelTok[m] ?? 0) + t;
	}
	const modelKeys = new Set([...Object.keys(byModelCost), ...Object.keys(byModelTok)]);
	const modelTokTotal = Object.values(byModelTok).reduce((a, t) => a + t, 0);
	const models = [...modelKeys]
		.map(model => {
			const c = byModelCost[model] ?? 0;
			const t = byModelTok[model] ?? 0;
			const pct = byTokens && modelTokTotal > 0 ? (t / modelTokTotal) * 100 : cost > 0 ? (c / cost) * 100 : 0;
			return { model, cost: round(c), pct: round(pct, 1) };
		})
		.filter(m => m.pct >= min * 100)
		.sort((a, b) => b.pct - a.pct);
	const shown = rows.reduce((a, r) => a + r.pct, 0);
	return { at, hours, cost: round(cost), tokens, sessions: list.length, rows, models, rest: { sessions: list.length - rows.length, pct: round(Math.max(0, 100 - shown), 1) } };
}

// The `use` of the newest recorded audit day, or undefined when there is none yet.
let held: { stamp: string; value: UseShare | undefined } | undefined;
export function readUseShare(historyFile = USE_FILE): UseShare | undefined {
	let stamp: string;
	try {
		const s = statSync(historyFile);
		stamp = `${s.mtimeMs}:${s.size}`;
	} catch {
		return undefined;
	}
	if (held?.stamp === stamp) return held.value;
	let value: UseShare | undefined;
	try {
		value = (JSON.parse(readFileSync(historyFile, "utf8")).days ?? []).at(-1)?.use;
	} catch {
		value = undefined; // a file caught mid-write is read again on the next change
	}
	held = { stamp, value };
	return value;
}

// Fix id -> when the owner applied it (hub/usage-fix.ts writes it). A fix applied after the audit that listed it shows as done.
export function readApplied(file = APPLIED_FILE): Record<string, number> {
	try {
		return JSON.parse(readFileSync(file, "utf8")) ?? {};
	} catch {
		return {}; // nothing applied yet
	}
}
export const withApplied = (u: UseShare | undefined, applied: Record<string, number>): UseShare | undefined =>
	u?.fixes ? { ...u, fixes: u.fixes.map(f => ((applied[f.id] ?? 0) > u.at ? { ...f, applied_at: applied[f.id] } : f)) } : u;

// The usage screen's part of GET /api/quota: { use } when an audit recorded one, its fixes marked when the owner applied them since.
export function useField(): { use?: UseShare } {
	const use = withApplied(readUseShare(), readApplied());
	return use ? { use } : {};
}
