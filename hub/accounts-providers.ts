// 계정 groups for every provider OmO keeps an account pool for, not just the Claude subscription. Read-only over OmO's own store: <agent dir>/auth.json holds one entry per provider,
// and a provider whose sign-in can hold several logins keeps them in `accounts` ([{name, access, ...}]) with `pinned` naming the
// one OmO prefers. `credential-pool-state.json` records each account's block per provider
// (`providers.<id>.lanes.stored.slots.<name>`), and `subscription-usage.json` the usage windows per
// `<provider>/<account>`. Verified 2026-10-26 with a throwaway agent dir: `omo auth check --provider chatgpt-subscription --json`
// lists two accounts of a hand-made pool and `--provider google` one account of an API key, i.e. the pool is not Anthropic-only.
// Here a group shows its accounts and lets the owner pin one in OmO; dotz's switching rules (hub/account-rules.ts) reach every
// pooled provider but Claude through the same pin (applyProviderPick), which OmO re-reads on each request and serves first while it
// is usable (verified 2026-11-16, ~/.dotz/logs/model-account-audit-20261116/repro/omo-pinned-verify.txt). The order, the manual
// pick, the script and the Claude pin env stay Claude-only.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { accountsDir } from "./account-alias.ts";
import { authFile } from "./apikey-policy.ts";
import { log, writeAtomic } from "./config.ts";
import { lock } from "./file-lock.ts";

const SUBSCRIPTION = "anthropic-subscription";
// OmO's `anthropic-subscription` is the Claude login, which dotz (like omp) calls `anthropic`; its own `anthropic` entry is the
// API-key provider and stays out of the way while a subscription login exists (providers.ts omoSelector maps back).
const dotzProvider = (id: string): string => (id === SUBSCRIPTION ? "anthropic" : id);
const omoProvider = (id: string): string => (id === "anthropic" ? SUBSCRIPTION : id);

// Product names the owner reads, keyed by dotz provider id. Anything else falls back to OmO's catalog name, then the raw id.
const NAMES: Record<string, string> = {
	anthropic: "Claude 구독", "chatgpt-subscription": "ChatGPT 구독", agy: "Antigravity", google: "Gemini", openai: "OpenAI", openrouter: "OpenRouter",
	"github-copilot": "GitHub Copilot", cursor: "Cursor", "cursor-cli-oauth": "Cursor CLI", xai: "xAI", "kimi-coding": "Kimi",
	devin: "Devin", meta: "Meta", radius: "Radius", opengateway: "OpenGateway",
};
export const providerLabel = (id: string, catalog: { id: string; name: string }[] = []): string =>
	NAMES[id] ?? catalog.find(p => p.id === id)?.name ?? id;

type Json = Record<string, any>;
const readJson = (file: string): Json | undefined => {
	try {
		const j = JSON.parse(readFileSync(file, "utf8"));
		return j && typeof j === "object" ? j : undefined;
	} catch {
		return undefined;
	}
};

export type GenericWindow = { id: string; label: string; left: number; resets_at: number | null };
// pinned: the owner's own pin (고정); picked: the pin a dotz rule set (applyProviderPick).
export type GenericAccount = { name: string; label: string; order: number; current: boolean; pinned: boolean; picked: boolean; blocked: string | null; blocked_until: string | null; blocked_tag: string | null; windows: GenericWindow[] };
export type ProviderGroup = { id: string; name: string; auth: "oauth" | "api_key"; multi: boolean; can_add: boolean; can_pin: boolean; can_delete: boolean; accounts: GenericAccount[] };
export type LoginProviderRow = { id: string; name: string; configured: boolean };
type Item = { name: string; access?: string; source?: string; blockedUntil?: number; blockReason?: string };

const windowText = (minutes: number): string => (minutes >= 1440 ? `${Math.round(minutes / 1440)}일` : minutes >= 60 ? `${Math.round(minutes / 60)}시간` : `${minutes}분`);
// OmO writes `resetsAt` as an ISO string (Claude) or epoch ms (older readings); either is ms here.
const resetMs = (v: unknown): number | null => {
	const ms = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : Number.NaN;
	return Number.isFinite(ms) ? ms : null;
};
// "7d fable" -> "Fable": a model-scoped window keeps its name next to the duration, so it is not a second "7일".
const scopeOf = (label: unknown): string => {
	const s = typeof label === "string" ? label.replace(/^\s*\d+\s*[mhdw]\b/i, "").trim() : "";
	return s.charAt(0).toUpperCase() + s.slice(1);
};
// One provider's usage windows from subscription-usage.json (`<provider>/<account>` key), newest read only.
export function windowsOf(usage: Json | undefined, omoId: string, account: string): GenericWindow[] {
	const w = usage?.accounts?.[`${omoId}/${account}`]?.windows;
	if (!Array.isArray(w)) return [];
	return w.flatMap((x: Json): GenericWindow[] => {
		const used = typeof x?.usedPercent === "number" && Number.isFinite(x.usedPercent) ? x.usedPercent : undefined;
		const minutes = typeof x?.windowMinutes === "number" ? x.windowMinutes : 0;
		if (used === undefined) return [];
		const scope = scopeOf(x.label);
		return [{ id: String(x.id ?? x.label ?? ""), label: scope ? `${windowText(minutes)} ${scope}` : windowText(minutes), left: Math.round((100 - Math.min(100, Math.max(0, used))) * 10) / 10, resets_at: resetMs(x.resetsAt) }];
	});
}

// Pure: the account groups OmO's store describes, Claude's subscription excluded (accounts-api.ts composes that group from the
// account pool it already reads). `catalog` is the login providers this install offers; an entry there can gain accounts.
export function providerGroups(input: { auth: Json | undefined; pool?: Json; usage?: Json; aliases?: Record<string, string>; own?: Record<string, string>; catalog: { id: string; name: string }[]; now: number }): { providers: ProviderGroup[]; login_providers: LoginProviderRow[] } {
	const auth = input.auth ?? {};
	const catalog = input.catalog;
	const ids = new Set(catalog.map(p => p.id));
	const configured = new Set(Object.keys(auth).filter(id => !(id === "anthropic" && SUBSCRIPTION in auth)).map(dotzProvider));
	const providers: ProviderGroup[] = [];
	for (const [omoId, raw] of Object.entries(auth)) {
		if (!raw || typeof raw !== "object") continue;
		if (omoId === SUBSCRIPTION) continue; // the Claude group is accounts-api.ts's own pool
		if (omoId === "anthropic" && SUBSCRIPTION in auth) continue; // shadowed by the subscription login
		const c = raw as Json;
		const id = dotzProvider(omoId);
		const accounts: Json[] = Array.isArray(c.accounts) ? c.accounts.filter((a: Json) => a && typeof a === "object") : [];
		// older stores keep one login on the entry itself (`access`), which `omo auth check` reports as an account named default
		const items: Item[] = accounts.length
			? accounts.map(a => a as Item)
			: typeof c.access === "string" && c.access
				? [{ name: "default", access: c.access }]
				: typeof c.key === "string" && c.key
					? [{ name: "default" }]
					: [];
		const oauth = c.type !== "api_key" && (c.type === "oauth" || items.length > 0);
		const slots = input.pool?.providers?.[omoId]?.lanes?.stored?.slots ?? {};
		const pinnedName = typeof c.pinned === "string" ? c.pinned : undefined;
		const state = (it: Item) => {
			const slot = slots[it.name];
			const untils = [slot?.blockedUntil, it.blockedUntil].filter((n): n is number => typeof n === "number" && n > input.now);
			const reason = typeof it.blockReason === "string" ? it.blockReason : typeof slot?.blockReason === "string" ? slot.blockReason : undefined;
			if (!reason) return null;
			if (typeof slot?.blockedUntil === "number" || typeof it.blockedUntil === "number") {
				const until = untils.sort((a, b) => b - a)[0];
				return until ? { blocked: reason, until } : null;
			}
			return { blocked: reason, until: undefined }; // an auth block lasts until the owner logs in again
		};
		const usable = (it: Item) => !state(it);
		const wanted = items.find(it => it.name === pinnedName) ?? items.find(it => usable(it)) ?? items[0];
		providers.push({
			id,
			name: id === "anthropic" && !oauth ? "Claude API 키" : providerLabel(id, catalog),
			auth: oauth ? "oauth" : "api_key",
			multi: oauth,
			can_add: ids.has(id) && oauth,
			can_pin: oauth && items.length > 0,
			can_delete: oauth && items.length > 1,
			accounts: items.map((it, i) => {
				const st = state(it);
				// aliases are kept per provider (`<provider>:<slot>`): two pools can hold an account named "default".
				return {
					name: it.name,
					label: input.aliases?.[`${id}:${it.name}`] ?? (oauth ? it.name : "API 키"),
					order: i + 1,
					current: it === wanted,
					pinned: pinnedName === it.name && input.own?.[id] !== it.name,
					picked: pinnedName === it.name && input.own?.[id] === it.name,
					blocked: st?.blocked ?? null,
					blocked_until: st?.until !== undefined ? new Date(st.until).toISOString() : null,
					blocked_tag: null,
					windows: windowsOf(input.usage, omoId, it.name),
				};
			}),
		});
	}
	providers.sort((a, b) => a.name.localeCompare(b.name));
	const login_providers = catalog.map(p => ({ id: p.id, name: providerLabel(p.id, catalog), configured: configured.has(p.id) }));
	return { providers, login_providers };
}

export function ompProviderGroups(input: { credentials: { provider: string; type: string; label?: string }[]; aliases?: Record<string, string>; catalog: { id: string; name: string }[] }): { providers: ProviderGroup[]; login_providers: LoginProviderRow[] } {
	const catalog = input.catalog;
	const ids = new Set(catalog.map(p => p.id));
	const byProvider = Map.groupBy(input.credentials, c => c.provider);
	const providers = [...byProvider].map(([id, creds]): ProviderGroup => {
		const oauth = creds.some(c => c.type === "oauth");
		const shown = oauth ? creds.filter(c => c.type === "oauth") : creds;
		return {
			id,
			name: id === "anthropic" && !oauth ? "Claude API 키" : providerLabel(id, catalog),
			auth: oauth ? "oauth" : "api_key",
			multi: oauth,
			can_add: ids.has(id) && oauth,
			can_pin: false,
			can_delete: false,
			accounts: shown.map((c, i) => {
				const name = c.label ?? "default";
				return { name, label: input.aliases?.[`${id}:${name}`] ?? (oauth ? name : "API 키"), order: i + 1, current: i === 0, pinned: false, picked: false, blocked: null, blocked_until: null, blocked_tag: null, windows: [] };
			}),
		};
	});
	providers.sort((a, b) => a.name.localeCompare(b.name));
	return { providers, login_providers: catalog.map(p => ({ id: p.id, name: providerLabel(p.id, catalog), configured: byProvider.has(p.id) })) };
}

// The two usage numbers rules read (hub/account-rules.ts Usage), per account of one provider: what is left of its 5-hour and 7-day
// windows (a model-scoped window like "7d fable" is not the account's own). A window whose reset time passed is an old reading.
export function usageLeft(usage: Json | undefined, provider: string, names: string[], now: number): Record<string, { five_hour_left?: number; seven_day_left?: number }> {
	const out: Record<string, { five_hour_left?: number; seven_day_left?: number }> = {};
	for (const n of names) {
		const w = usage?.accounts?.[`${omoProvider(provider)}/${n}`]?.windows;
		if (!Array.isArray(w)) continue;
		for (const x of w as Json[]) {
			const reset = resetMs(x?.resetsAt);
			if (typeof x?.usedPercent !== "number" || scopeOf(x.label) || (reset !== null && reset <= now)) continue;
			const left = Math.round((100 - Math.min(100, Math.max(0, x.usedPercent))) * 10) / 10;
			if (x.windowMinutes === 300) out[n] = { ...out[n], five_hour_left: left };
			if (x.windowMinutes === 10_080) out[n] = { ...out[n], seven_day_left: left };
		}
	}
	return out;
}
export const providerUsage = (provider: string, names: string[], now: number) => usageLeft(readJson(join(dirname(authFile()), "subscription-usage.json")), provider, names, now);

// The pins dotz itself wrote for a provider's pool (a rule's pick), so the owner's own pin is never taken for one and a rule never
// moves it: <DATA_DIR>/accounts/provider-pins.json { "<provider>": "<slot>" }.
export const providerPinsFile = () => join(accountsDir(), "provider-pins.json");
export function ownProviderPins(): Record<string, string> {
	const j = readJson(providerPinsFile()) ?? {};
	return Object.fromEntries(Object.entries(j).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
}
function setOwnProviderPin(provider: string, account: string | undefined): void {
	const next = ownProviderPins();
	if (next[provider] === account) return;
	if (account === undefined) delete next[provider];
	else next[provider] = account;
	mkdirSync(accountsDir(), { recursive: true });
	writeAtomic(providerPinsFile(), `${JSON.stringify(next, null, 2)}\n`);
}
// The owner pinned or unpinned in the web: whatever stands now is his, not a rule's.
export const forgetOwnProviderPin = (provider: string): void => setOwnProviderPin(provider, undefined);

// A rule's pick for a provider other than Claude, as OmO's own pin; undefined hands the choice back to OmO. A pin dotz did not
// write (the owner's 고정) stands: "owner", nothing written.
export function applyProviderPick(provider: string, account: string | undefined, now = Date.now()): "written" | "unchanged" | "owner" | "missing" {
	const auth = readJson(authFile());
	const entry = auth?.[authKeyOf(auth ?? {}, provider) ?? ""];
	if (!entry) return "missing";
	const pinned = typeof entry.pinned === "string" ? entry.pinned : undefined;
	const own = ownProviderPins()[provider];
	if (pinned && pinned !== own) return "owner";
	// recorded before the file changes, so the change is never read as the owner's
	setOwnProviderPin(provider, account);
	return pinned === account ? "unchanged" : writeProviderPin(provider, account, now);
}

// The three files OmO's store is made of, read fresh (they are small and change on a login).
export function readProviderStore() {
	return {
		auth: readJson(authFile()),
		pool: readJson(join(dirname(authFile()), "credential-pool-state.json")),
		usage: readJson(join(dirname(authFile()), "subscription-usage.json")),
	};
}

// The entry of the provider the owner named, as auth.json keys it: `anthropic` is the subscription when there is one.
const authKeyOf = (auth: Json, provider: string): string | undefined => (provider === "anthropic" && SUBSCRIPTION in auth ? SUBSCRIPTION : provider in auth ? provider : undefined);

// Writes auth.json the way OmO does (JSON.stringify(..., null, 2), the file's own mode, a copy kept first) for one change.
const dayStamp = (now: number): string => new Date(now).toISOString().slice(0, 10);

function rewriteAuth(provider: string, change: (entry: Json, auth: Json) => void, now: number): "written" | "unchanged" | "missing" {
	const file = authFile();
	if (!existsSync(file)) return "missing";
	const release = lock(file);
	try {
		const text = readFileSync(file, "utf8");
		const auth = JSON.parse(text) as Json;
		const key = authKeyOf(auth, provider);
		if (!key || !auth[key] || typeof auth[key] !== "object") return "missing";
		const before = JSON.stringify(auth);
		change(auth[key], auth);
		if (JSON.stringify(auth) === before) return "unchanged";
		// one copy per change-day, of the bytes before the day's first change (as omo-pin.ts)
		const backup = `${file}.dotz-account-backup-${dayStamp(now)}`;
		if (!existsSync(backup)) {
			copyFileSync(file, backup);
			chmodSync(backup, 0o600);
		}
		const tmp = `${file}.${process.pid}.tmp`;
		try {
			writeFileSync(tmp, `${JSON.stringify(auth, null, 2)}${text.endsWith("\n") ? "\n" : ""}`, { mode: 0o600 });
			chmodSync(tmp, statSync(file).mode & 0o777);
			renameSync(tmp, file);
		} catch (e) {
			rmSync(tmp, { force: true });
			throw e;
		}
		return "written";
	} finally {
		release();
	}
}

// OmO's own pin for a provider's account pool (`pinned`), or cleared with undefined. OmO honours it when it picks an account.
export function writeProviderPin(provider: string, account: string | undefined, now = Date.now()): "written" | "unchanged" | "missing" {
	try {
		const file = authFile();
		if (!existsSync(file)) return "missing";
		const before = readJson(file)?.[authKeyOf(readJson(file) ?? {}, provider) ?? ""];
		if (!before) return "missing";
		if ((before.pinned ?? undefined) === account) return "unchanged";
		if (account !== undefined && !(Array.isArray(before.accounts) && before.accounts.some((a: Json) => a?.name === account))) return "missing";
		const r = rewriteAuth(provider, entry => {
			if (account === undefined) delete entry.pinned;
			else entry.pinned = account;
		}, now);
		if (r === "written") log(`OmO pin (${provider}): ${account ?? "(cleared)"}`);
		return r;
	} catch (e) {
		log(`OmO pin (${provider}) failed: ${(e as Error).message}`);
		throw e;
	}
}

// A login of an account the pool already holds, stored by OmO under a fresh slot: the older slot takes the fresh login and keeps its
// name, display name and model blocks, as OmO's own re-login of a named account does (signedInSlot), so the pin and dotz's order and
// alias stay valid. The copy goes, or two slots of one account would share its limits and 자동 전환 would switch to the same account.
const SLOT_KEEPS = ["name", "displayName", "modelBlocks"];
export function mergeSameAccount(provider: string, keep: string, copy: string, now = Date.now()): boolean {
	let merged = false;
	rewriteAuth(provider, entry => {
		const accounts: Json[] = Array.isArray(entry.accounts) ? entry.accounts : [];
		const old = accounts.find(a => a?.name === keep), fresh = accounts.find(a => a?.name === copy);
		if (!old || !fresh) return;
		const kept: Json = { ...fresh };
		for (const k of SLOT_KEEPS) {
			if (k in old) kept[k] = old[k];
			else delete kept[k];
		}
		entry.accounts = accounts.filter(a => a !== fresh).map(a => (a === old ? kept : a));
		if (entry.pinned === copy) entry.pinned = keep;
		if (Array.isArray(entry.order)) entry.order = entry.order.filter((n: unknown) => n !== copy);
		merged = true;
	}, now);
	if (merged) log(`OmO account merged (${provider}): ${copy} into ${keep}`);
	return merged;
}

// Drops one account from a provider's pool. The last account is a sign-out (계정 → 로그아웃), not a removal, and an older
// single-login entry holds nothing to drop, so both report without writing.
export function deletePoolAccount(provider: string, name: string, now = Date.now()): "deleted" | "missing" | "last" {
	const file = authFile();
	if (!existsSync(file)) return "missing";
	let outcome: "deleted" | "missing" | "last" = "missing";
	rewriteAuth(provider, entry => {
		const accounts: Json[] = Array.isArray(entry.accounts) ? entry.accounts : [];
		if (!accounts.some(a => a?.name === name)) return;
		if (accounts.length <= 1) {
			outcome = "last";
			return;
		}
		entry.accounts = accounts.filter(a => a?.name !== name);
		if (entry.pinned === name) delete entry.pinned;
		outcome = "deleted";
	}, now);
	if (outcome === "deleted") log(`OmO account deleted (${provider}): ${name}`);
	return outcome;
}
