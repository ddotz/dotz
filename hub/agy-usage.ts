import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, log, writeAtomic } from "./config.ts";
import { runLimited } from "./run-limited.ts";
import { agyBin } from "./runtime/detect.ts";
import { rolesOn } from "./runtime/runtime-id.ts";
import type { QuotaLimit } from "./usage-account.ts";
import { parseModelTarget, primaryLimitsFor } from "./usage-primary.ts";

const FRESH_MS = 2 * 60_000;
const RUN_MS = 30_000;
const WINDOWS: Record<string, { id: string; label: string }> = { "Five Hour Limit Remaining": { id: "5h", label: "5시간 한도" }, "Weekly Limit Remaining": { id: "7d", label: "7일 한도" } };

export type AgyUsage = { provider: "agy"; name: "Antigravity"; limits: QuotaLimit[] };
type Read = { kind: "read"; usage: AgyUsage } | { kind: "failed" };

export function agyLimits(out: string): QuotaLimit[] {
	const rows = out.split("\n").flatMap(line => {
		const [group, name, left, reset] = line.split("\t");
		const window = WINDOWS[name ?? ""];
		const remaining = Number.parseFloat(left ?? "");
		return group && window && !Number.isNaN(remaining) ? [{ group: group.replace(/\s+models$/i, ""), window, remaining, resetsAt: Date.parse(reset ?? "") }] : [];
	});
	const groups = [...new Set(rows.map(r => r.group))];
	return rows
		.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group) || a.window.id.localeCompare(b.window.id))
		.map(r => ({ id: `agy:${r.group.toLowerCase().replace(/\W+/g, "-")}:${r.window.id}`, label: `${r.group} ${r.window.label}`, window: r.window.id, used: 100 - r.remaining, limit: 100, remaining: r.remaining, unit: "percent", resets_at: r.resetsAt > 0 ? r.resetsAt : null, status: r.remaining <= 0 ? "exhausted" : "ok" }));
}

let last: { at: number; read: Promise<Read> } | undefined;
export function agyUsage(now = Date.now(), run: (argv: string[], limitMs: number) => Promise<{ code: number; stdout: string }> = runLimited, force = false): Promise<Read> | undefined {
	if (!rolesOn("agy")) return undefined;
	if (force || !last || now - last.at >= FRESH_MS)
		last = {
			at: now,
			read: run([agyBin(), "usage"], RUN_MS).then((r): Read => {
				const limits = r.code === 0 ? agyLimits(r.stdout) : [];
				if (limits.length) return { kind: "read", usage: { provider: "agy", name: "Antigravity", limits } };
				log(`agy: usage read failed (code ${r.code})`);
				return { kind: "failed" };
			}),
		};
	return last.read;
}
export function resetsInMs(err: string): number | undefined {
	const m = /\bresets\s+in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?!s))?\s*(?:(\d+)\s*s)?/i.exec(err);
	if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) return undefined;
	const ms = (Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0)) * 1000;
	return ms > 0 ? ms : undefined;
}

export async function agyRateLimits(model: string): Promise<QuotaLimit[]> {
	const agy = await agyUsage(Date.now(), undefined, true);
	return agy?.kind === "read" ? primaryLimitsFor("agy", agy.usage.limits, parseModelTarget(model).model) : [];
}

export const resetAgyUsageForTest = (): void => void (last = undefined);

const AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const AGY_MODEL_LINE = /^([a-z0-9][a-z0-9._-]{1,80})(?:\t+|\s{2,})(.+)$/;
const AGY_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;
const AGY_NAME_EFFORT = /\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i;

export type AgyModelInfo = { selector: string; name: string; provider: "agy"; reasoning: boolean; thinking: string[] };

export function parseAgyModels(out: string): AgyModelInfo[] {
	const grouped = new Map<string, { name: string; levels: Set<string>; order: number }>();
	let seq = 0;
	for (const raw of out.split("\n")) {
		const line = raw.split("\r").at(-1)?.trim() ?? "";
		const m = AGY_MODEL_LINE.exec(line);
		if (!m) continue;
		const id = m[1]!;
		const label = m[2]!.trim();
		const eff = AGY_EFFORT_SUFFIX.exec(id)?.[1];
		const base = eff ? id.slice(0, -(eff.length + 1)) : id;
		const name = eff ? label.replace(AGY_NAME_EFFORT, "").trim() : label;
		const entry = grouped.get(base) ?? { name, levels: new Set<string>(), order: seq++ };
		if (eff) entry.levels.add(eff);
		grouped.set(base, entry);
	}
	return [...grouped.entries()]
		.sort((a, b) => a[1].order - b[1].order)
		.map(([base, info]) => {
			const thinking = AGY_EFFORTS.filter(l => info.levels.has(l));
			return { selector: `agy/${base}`, name: info.name, provider: "agy", reasoning: thinking.length > 0, thinking };
		});
}

const AGY_MODELS_CACHE_FILE = () => join(DATA_DIR, "cache", "agy-models.json");

export function cachedAgyModels(file = AGY_MODELS_CACHE_FILE()): AgyModelInfo[] | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (!Array.isArray(raw) || !raw.length) return undefined;
		const valid = raw.filter(
			(m): m is AgyModelInfo =>
				Boolean(m) &&
				typeof m === "object" &&
				typeof (m as AgyModelInfo).selector === "string" &&
				typeof (m as AgyModelInfo).name === "string" &&
				(m as AgyModelInfo).provider === "agy" &&
				Array.isArray((m as AgyModelInfo).thinking),
		);
		return valid.length ? valid : undefined;
	} catch {
		return undefined;
	}
}

export async function agyModels(run: (argv: string[], limitMs: number) => Promise<{ code: number; stdout: string }> = runLimited, force = false): Promise<AgyModelInfo[] | undefined> {
	if (!force && !rolesOn("agy")) return [];
	const r = await run([agyBin(), "models"], RUN_MS);
	if (r.code !== 0) return undefined;
	const list = parseAgyModels(r.stdout);
	if (list.length && run === runLimited) {
		try {
			const file = AGY_MODELS_CACHE_FILE();
			mkdirSync(join(DATA_DIR, "cache"), { recursive: true });
			writeAtomic(file, `${JSON.stringify(list)}\n`);
		} catch (err) {
			void err;
		}
	}
	return list.length ? list : undefined;
}

type Built = { providers: { provider: string; limits: QuotaLimit[] }[]; unavailable: { provider: string; reason: string }[] };
export function withAgy<B extends Built>(b: B, agy: Read | undefined) {
	return {
		providers: [...(agy?.kind === "read" ? [agy.usage] : []), ...b.providers],
		unavailable: [...b.unavailable, ...(agy?.kind === "failed" ? [{ provider: "agy", name: "Antigravity", reason: "사용량을 읽지 못했어요. 조금 뒤 다시 읽어요" }] : [])],
	};
}
