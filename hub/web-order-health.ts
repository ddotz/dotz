import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { maskSecrets } from "./public-scrub.ts";

export type WebOrderBlockKind = "captcha" | "login" | "2fa" | "waf" | "app_only" | "dom_changed" | "sold_out" | "timeout";

export const WEB_ORDER_BLOCK_KINDS: readonly WebOrderBlockKind[] = [
	"captcha", "login", "2fa", "waf", "app_only", "dom_changed", "sold_out", "timeout",
];

export type OrderSiteOutcome = { at: string; outcome: "ok" | "blocked" | "failed"; reasonKind?: WebOrderBlockKind; detail?: string };

export type OrderSiteHealthAssessment = {
	key: string;
	status: "healthy" | "cooldown" | "degraded";
	cooldownActive: boolean;
	cooldownUntil?: string;
	cooldownReason?: WebOrderBlockKind;
	degraded: boolean;
	degradedReasons: string[];
	localNote?: string;
	recentOutcomes: OrderSiteOutcome[];
	recommendedAction: "proceed" | "handoff_human" | "pivot_or_manual";
	guidance: string;
};

type HealthEntry = {
	key: string;
	outcomes: OrderSiteOutcome[];
	cooldownUntil?: string;
	cooldownReason?: WebOrderBlockKind;
	localNote?: string;
	updatedAt: string;
};

type HealthStore = { version: 1; entries: Record<string, HealthEntry> };

const BLOCK_KIND_SET = new Set<WebOrderBlockKind>(WEB_ORDER_BLOCK_KINDS);
const HEALTH_FILE = "order-site-health.json";
const MAX_ENTRIES = 200;
const MAX_OUTCOMES = 10;
const MAX_LOCAL_NOTE = 160;
const COOLDOWN_FIRST_MS = 15 * 60_000;
const COOLDOWN_REPEAT_MS = 30 * 60_000;
const STALE_PLAYBOOK_MS = 90 * 24 * 60 * 60 * 1000;

const GUIDANCE_COOLDOWN = "봇/CAPTCHA 보호 쿨다운 중입니다. 자동 재시도를 중단하고 주인에게 브라우저 통과를 인계하거나 대체 채널로 전환하세요.";
const GUIDANCE_PIVOT = "사이트 구조 변경 또는 앱 전용 제약이 감지되었습니다. 공식 대체 웹 채널을 확인하거나 직행 링크 카드로 인계하세요.";
const GUIDANCE_PROCEED = "정상 진행 가능합니다. 차단·인증 화면이 나오면 즉시 dotz_order block으로 멈추세요.";
const STATUS_RANK: Record<OrderSiteHealthAssessment["status"], number> = { cooldown: 0, degraded: 1, healthy: 2 };

export function isWebOrderBlockKind(v: unknown): v is WebOrderBlockKind {
	return typeof v === "string" && BLOCK_KIND_SET.has(v as WebOrderBlockKind);
}

const normalizeKey = (value?: string): string | undefined => value?.trim().toLowerCase() || undefined;
const isBotKind = (kind?: WebOrderBlockKind): kind is "captcha" | "waf" => kind === "captcha" || kind === "waf";
const healthPath = (dataDir: string): string => join(dataDir, HEALTH_FILE);

function sanitize(value: string | undefined, maxLen?: number): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = maskSecrets(value).text.trim();
	if (!trimmed) return undefined;
	return maxLen !== undefined ? trimmed.slice(0, maxLen) : trimmed;
}

function quarantineHealth(dataDir: string, file: string): void {
	try {
		renameSync(file, join(dataDir, `${HEALTH_FILE}.corrupt-${Date.now()}`));
	} catch (err) {
		void err;
	}
}

function loadHealthStore(dataDir: string): HealthStore {
	const file = healthPath(dataDir);
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, entries: {} };
		throw err;
	}
	if (!raw.trim()) return { version: 1, entries: {} };
	try {
		const parsed = JSON.parse(raw) as { entries?: unknown };
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)) {
			return { version: 1, entries: parsed.entries as Record<string, HealthEntry> };
		}
		quarantineHealth(dataDir, file);
		return { version: 1, entries: {} };
	} catch (err) {
		void err;
		quarantineHealth(dataDir, file);
		return { version: 1, entries: {} };
	}
}

function saveHealthStore(dataDir: string, store: HealthStore): void {
	mkdirSync(dataDir, { recursive: true });
	const list = Object.entries(store.entries);
	const entries =
		list.length <= MAX_ENTRIES
			? store.entries
			: Object.fromEntries(list.sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt) || a[0].localeCompare(b[0])).slice(0, MAX_ENTRIES));
	const file = healthPath(dataDir);
	const tmp = join(dataDir, `.order-site-health.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2), { mode: 0o600 });
	renameSync(tmp, file);
}

function countConsecutiveBotHits(outcomes: readonly OrderSiteOutcome[]): number {
	let count = 0;
	for (let i = outcomes.length - 1; i >= 0; i--) {
		const item = outcomes[i]!;
		if (item.outcome !== "ok" && isBotKind(item.reasonKind)) count += 1;
		else break;
	}
	return count;
}

export function recordOrderOutcome(
	dataDir: string,
	input: {
		domain?: string;
		playbookId?: string;
		outcome: "ok" | "blocked" | "failed";
		reasonKind?: WebOrderBlockKind;
		detail?: string;
		localNote?: string;
		nowMs?: number;
	},
): void {
	const domainKey = normalizeKey(input.domain);
	const playbookKey = normalizeKey(input.playbookId);
	const keys = [domainKey, playbookKey && playbookKey !== domainKey ? playbookKey : undefined].filter((k): k is string => Boolean(k));
	if (keys.length === 0) return;

	const nowMs = input.nowMs ?? Date.now();
	const at = new Date(nowMs).toISOString();
	const detail = sanitize(input.detail);
	const localNote = sanitize(input.localNote, MAX_LOCAL_NOTE);
	const reasonKind = input.reasonKind && isWebOrderBlockKind(input.reasonKind) ? input.reasonKind : undefined;
	const item: OrderSiteOutcome = { at, outcome: input.outcome, ...(reasonKind ? { reasonKind } : {}), ...(detail ? { detail } : {}) };

	const store = loadHealthStore(dataDir);
	for (const key of keys) {
		const entry: HealthEntry = store.entries[key] ?? { key, outcomes: [], updatedAt: at };
		entry.outcomes = [...entry.outcomes, item].slice(-MAX_OUTCOMES);
		entry.updatedAt = at;
		if (localNote !== undefined) entry.localNote = localNote;
		if (item.outcome === "ok") {
			delete entry.cooldownUntil;
			delete entry.cooldownReason;
		} else if (isBotKind(item.reasonKind)) {
			const cooldownMs = countConsecutiveBotHits(entry.outcomes) >= 2 ? COOLDOWN_REPEAT_MS : COOLDOWN_FIRST_MS;
			entry.cooldownUntil = new Date(nowMs + cooldownMs).toISOString();
			entry.cooldownReason = item.reasonKind;
		}
		store.entries[key] = entry;
	}
	saveHealthStore(dataDir, store);
}

export function clearOrderDomainCooldown(dataDir: string, domainOrPlaybook?: string): void {
	const key = normalizeKey(domainOrPlaybook);
	if (!key) return;
	const store = loadHealthStore(dataDir);
	const entry = store.entries[key];
	if (!entry || (entry.cooldownUntil === undefined && entry.cooldownReason === undefined)) return;
	delete entry.cooldownUntil;
	delete entry.cooldownReason;
	entry.updatedAt = new Date().toISOString();
	saveHealthStore(dataDir, store);
}

function buildAssessment(
	key: string,
	primary: HealthEntry | undefined,
	fallback: HealthEntry | undefined,
	verifiedAt: string | undefined,
	nowMs: number,
): OrderSiteHealthAssessment {
	const source = primary ?? fallback;
	const recentOutcomes = source ? [...source.outcomes] : [];
	const localNote = primary?.localNote ?? fallback?.localNote;
	const rawUntil = source?.cooldownUntil;
	const untilMs = rawUntil ? Date.parse(rawUntil) : Number.NaN;
	const cooldownActive = Number.isFinite(untilMs) && untilMs > nowMs;

	const degradedReasons: string[] = [];
	const structuralHits = recentOutcomes.slice(-3).filter(o => o.reasonKind === "dom_changed" || o.reasonKind === "app_only").length;
	if (structuralHits >= 2) degradedReasons.push("최근 절차 변경/앱 전용 차단 반복");
	const verifiedMs = verifiedAt ? Date.parse(verifiedAt) : Number.NaN;
	if (Number.isFinite(verifiedMs) && nowMs - verifiedMs > STALE_PLAYBOOK_MS) degradedReasons.push("플레이북 검증 후 90일 이상 경과");

	const degraded = degradedReasons.length > 0;
	const status: OrderSiteHealthAssessment["status"] = cooldownActive ? "cooldown" : degraded ? "degraded" : "healthy";
	const pivot = !cooldownActive && (recentOutcomes.at(-1)?.reasonKind === "app_only" || degraded);
	const recommendedAction: OrderSiteHealthAssessment["recommendedAction"] = cooldownActive ? "handoff_human" : pivot ? "pivot_or_manual" : "proceed";
	const guidance = cooldownActive ? GUIDANCE_COOLDOWN : pivot ? GUIDANCE_PIVOT : GUIDANCE_PROCEED;

	return {
		key,
		status,
		cooldownActive,
		...(cooldownActive && rawUntil ? { cooldownUntil: rawUntil } : {}),
		...(cooldownActive && source?.cooldownReason ? { cooldownReason: source.cooldownReason } : {}),
		degraded,
		degradedReasons,
		...(localNote ? { localNote } : {}),
		recentOutcomes,
		recommendedAction,
		guidance,
	};
}

export function assessOrderSiteHealth(
	dataDir: string,
	input: { domain?: string; playbookId?: string; verifiedAt?: string; nowMs?: number },
): OrderSiteHealthAssessment {
	const nowMs = input.nowMs ?? Date.now();
	const domainKey = normalizeKey(input.domain);
	const playbookKey = normalizeKey(input.playbookId);
	const store = loadHealthStore(dataDir);
	const domainEntry = domainKey ? store.entries[domainKey] : undefined;
	const playbookEntry = playbookKey && playbookKey !== domainKey ? store.entries[playbookKey] : undefined;
	return buildAssessment(domainKey ?? playbookKey ?? "unknown", domainEntry, playbookEntry, input.verifiedAt, nowMs);
}

export function listOrderSiteHealth(dataDir: string, nowMs?: number): OrderSiteHealthAssessment[] {
	const ts = nowMs ?? Date.now();
	const store = loadHealthStore(dataDir);
	return Object.values(store.entries)
		.map(entry => ({ updatedAt: entry.updatedAt, assessment: buildAssessment(entry.key, entry, undefined, undefined, ts) }))
		.sort((a, b) => STATUS_RANK[a.assessment.status] - STATUS_RANK[b.assessment.status] || b.updatedAt.localeCompare(a.updatedAt) || a.assessment.key.localeCompare(b.assessment.key))
		.map(item => item.assessment);
}
