import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { authFile } from "./apikey-policy.ts";
import { accountHistoryDays, DATA_DIR, log, writeAtomic } from "./config.ts";
import { readJson } from "./json-update.ts";
import { blockOf } from "./usage-account.ts";

export const PIN_ENV = "SENPI_CLAUDE_SDK_OAUTH_PINNED_ACCOUNT";
export const FALLBACK_ENV = "SENPI_CLAUDE_SDK_OAUTH_ACCOUNT_FALLBACK";
export type SwitchKind = "start" | "limit" | "owner" | "gone" | "rule" | "script" | "manual";
export type AccountSwitch = { at: string; from?: string; to: string; kind: SwitchKind; reason: string; rule?: string };
export type Pool = { names: string[]; order?: string[]; pinned?: string; blocked: Record<string, { until?: number; reason: string }>; lastSuccess: Record<string, number> };
export type UsedChange = { at: string; from: string; to: string; cause: "limit" | "auth_error" | "gone" | "switch" | "restored"; switchKind?: SwitchKind; rule?: string; until?: number };

export const MAX_LOG_LINES = 20;
export const switchesFile = () => join(DATA_DIR, "account-switches.jsonl");

export function dropNoops(list: AccountSwitch[]): AccountSwitch[] {
	const out: AccountSwitch[] = [];
	let prev: string | undefined;
	for (const s of list) {
		if (s.to === (s.from ?? prev)) continue;
		out.push(s);
		prev = s.to;
	}
	return out;
}

const writeSwitches = (list: AccountSwitch[]): void => writeAtomic(switchesFile(), list.length ? `${list.map(x => JSON.stringify(x)).join("\n")}\n` : "");

export function readSwitches(now = Date.now()): AccountSwitch[] {
	let text: string;
	try {
		text = readFileSync(switchesFile(), "utf8");
	} catch {
		return [];
	}
	const all = text.split("\n").flatMap(l => {
		try {
			return l.trim() ? [JSON.parse(l) as AccountSwitch] : [];
		} catch {
			return [];
		}
	});
	const cutoff = now - accountHistoryDays() * 86_400_000;
	const kept = all.filter(s => Date.parse(s.at) >= cutoff);
	if (kept.length < all.length) {
		try {
			writeSwitches(kept);
		} catch (e) {
			log(`account switch log prune failed: ${(e as Error).message}`);
		}
	}
	return dropNoops(kept);
}

export function deleteSwitch(at: string, now = Date.now()): number {
	const list = readSwitches(now);
	const kept = list.filter(s => s.at !== at);
	if (kept.length < list.length) writeSwitches(kept);
	return list.length - kept.length;
}

export function clearSwitches(now = Date.now()): number {
	const n = readSwitches(now).length;
	if (n) writeSwitches([]);
	return n;
}

export function readPool(file = authFile(), now = Date.now(), provider = "anthropic"): Pool | undefined {
	const key = provider === "anthropic" ? "anthropic-subscription" : provider;
	const sub = readJson(file)?.[key];
	const entries: any[] = Array.isArray(sub?.accounts) ? sub.accounts.filter((a: any) => typeof a?.name === "string" && (key !== "anthropic-subscription" || a.access || a.store === "claude-cli")) : [];
	const names: string[] = entries.map(a => a.name);
	if (!names.length) return undefined;
	const slots = readJson(join(dirname(file), "credential-pool-state.json"))?.providers?.[key]?.lanes?.stored?.slots ?? {};
	const blocked: Pool["blocked"] = {};
	const lastSuccess: Pool["lastSuccess"] = {};
	for (const n of names) {
		const s = slots[n];
		if (typeof s?.lastSuccessAt === "number") lastSuccess[n] = s.lastSuccessAt;
		const b = blockOf(entries.find(a => a.name === n), s, now);
		if (b) blocked[n] = b;
	}
	return { names, ...(typeof sub.pinned === "string" && names.includes(sub.pinned) ? { pinned: sub.pinned } : {}), blocked, lastSuccess };
}

const rank = (order: string[] | undefined, n: string) => {
	const i = order?.indexOf(n) ?? -1;
	return i < 0 ? (order?.length ?? 0) : i;
};
export const inOrder = (names: string[], order?: string[]): string[] => [...names].sort((a, b) => rank(order, a) - rank(order, b));
const usableFirst = (p: Pool) => [...p.names].sort((a, b) => Number(Boolean(p.blocked[a])) - Number(Boolean(p.blocked[b])) || rank(p.order, a) - rank(p.order, b) || (p.lastSuccess[b] ?? 0) - (p.lastSuccess[a] ?? 0));
const blockText = (p: Pool, n: string) => {
	const b = p.blocked[n];
	return `${n} blocked (${b.reason}${b.until ? `, until ${new Date(b.until).toISOString()}` : ""})`;
};

export function decide(current: string | undefined, p: Pool | undefined, now = Date.now()): { account?: string; change?: Omit<AccountSwitch, "at"> } {
	if (!p) return { account: current };
	if (p.pinned) {
		if (p.pinned === current) return { account: current };
		return { account: p.pinned, change: { ...(current ? { from: current } : {}), to: p.pinned, kind: current ? "owner" : "start", reason: `the owner pinned ${p.pinned} in OmO` } };
	}
	if (current && p.names.includes(current) && !p.blocked[current]) return { account: current };
	const pick = usableFirst(p).find(n => n !== current && !p.blocked[n]);
	if (current && p.names.includes(current)) {
		if (!pick) return { account: current };
		return { account: pick, change: { from: current, to: pick, kind: "limit", reason: `${blockText(p, current)}; ${pick} is usable` } };
	}
	const to = pick ?? usableFirst(p)[0];
	if (current) return { account: to, change: { from: current, to, kind: "gone", reason: `${current} is no longer in OmO's account pool` } };
	return { account: to, change: { to, kind: "start", reason: "first account dotz runs on (OmO's last successful, unblocked)" } };
}
