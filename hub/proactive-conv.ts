import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeAtomic } from "./atomic.ts";
import { getSpaceState, loadSpaces } from "./spaces.ts";
import type { SpaceArchetype } from "./spaces-archetypes.ts";

export type SpacePromotion = {
	key: string;
	conv: string;
	archetype: SpaceArchetype;
	title: string;
	reason: string;
	prompt: string;
	confidence: "high" | "medium";
};

export type SpaceFollowup = {
	key: string;
	spaceId: string;
	title: string;
	kind: "due_soon" | "stale_open" | "refreshed";
	summary: string;
	count: number;
	dueDate?: string;
	actionPrompt: string;
};

type ProactiveStore = {
	dismissed: Record<string, number>;
	dailyPromotions: Record<string, string[]>;
};

const STORE_FILE = "spaces-proactive.json";
const MAX_PROMOTIONS_PER_DAY = 3;
const DEFAULT_DISMISS_MS = 7 * 24 * 3600_000;
const DAY_MS = 86_400_000;

const sessionPromotions = new Map<string, Map<string, Set<string>>>();

const PROMO_STOP = new Set([
	"그리고", "그래서", "그런데", "하지만", "그냥", "지금", "오늘", "내일", "어제", "이번",
	"해줘", "해주세요", "좀", "같이", "정도", "추천", "정리", "만들어", "스페이스",
	"the", "and", "for", "with", "that", "this", "from", "have", "please",
]);

const GENERIC_SPACE_WORDS = new Set([
	"여행", "일정", "스케줄", "플래너", "트래커", "체크리스트", "준비물", "할일",
	"비교", "비교표", "후보", "선택지", "리서치", "조사", "자료", "노트", "메모",
	"대시보드", "현황", "지표", "모니터링", "계획", "예산", "가족", "타임라인", "목록",
	"보고서", "리포트", "제안서", "기획서", "발표자료", "발표", "슬라이드", "프레젠테이션", "피피티",
	"trip", "plan", "planner", "schedule", "tracker", "checklist", "compare", "research", "notes", "dashboard",
	"report", "deck", "slides", "presentation",
]);

const isSpecificToken = (t: string): boolean => !GENERIC_SPACE_WORDS.has(t) && !/^\d+박\d*일?$/.test(t);

type RuleDef = {
	archetype: SpaceArchetype;
	keywords: RegExp;
	strongStructure: RegExp;
	defaultTitle: string;
	reason: string;
};

const RULES: readonly RuleDef[] = [
	{
		archetype: "deck",
		keywords: /발표\s*자료|발표자료|슬라이드|피피티|프레젠테이션|피치덱|\bpptx?\b|slides?|deck|presentation|keynote/gi,
		strongStructure: /(?:슬라이드\s*\d+|\d+\s*장|표지|장표|발표\s*구성|slide\s*\d+)/i,
		defaultTitle: "발표 슬라이드",
		reason: "장표별 핵심 내용과 발표자 노트를 슬라이드 덱 스페이스로 깔끔하게 구성할 수 있어요",
	},
	{
		archetype: "report",
		keywords: /보고서|리포트|분석\s*보고|기획서|제안서|백서|경영\s*보고|whitepaper|briefing|proposal|report/gi,
		strongStructure: /(?:(?:^|\n)#{1,3}\s+\S|요약|결론|배경|제언|시사점|executive\s+summary)/im,
		defaultTitle: "분석 리포트",
		reason: "구조화된 보고서를 리포트 스페이스로 정리하면 목차와 차트, 인쇄까지 한 번에 볼 수 있어요",
	},
	{
		archetype: "planner",
		keywords: /여행|일정|스케줄|코스|숙소|항공|체크인|1일차|2일차|박\s*\d+일|itinerary|trip|schedule|day\s*[1-9]/gi,
		strongStructure: /(?:\d{1,2}\s*:\s*\d{2}|\d+일차|\d+박\s*\d+일|day\s*[1-9]|예산|budget)/i,
		defaultTitle: "일정 플래너",
		reason: "일자별 일정과 동선을 스페이스로 정리하면 수정과 체크가 훨씬 편해요",
	},
	{
		archetype: "compare",
		keywords: /비교|후보|장단점|견적|가격|어느\s*게|고르|선택지|\bvs\b|versus|pros|cons|compare|option/gi,
		strongStructure: /(?:\bvs\b|장점|단점|\d+[\d,]*\s*(?:원|만원|달러|\$)|점수|후보\s*[A-Z1-9가-힣])/i,
		defaultTitle: "후보 비교표",
		reason: "후보별 가격과 장단점을 비교표 스페이스로 모아두면 결정하기 쉬워요",
	},
	{
		archetype: "tracker",
		keywords: /체크리스트|준비물|할\s*일|할일|패킹|진행\s*상황|마감|완료\s*여부|checklist|todo|tasks|tracker|packing/gi,
		strongStructure: /(?:^\s*[-*•]\s+|\[\s*[xX ]?\s*\]|\d+\.\s+\S|까지|마감)/m,
		defaultTitle: "체크리스트",
		reason: "항목별 완료 여부와 기한을 체크리스트 스페이스에서 바로 관리할 수 있어요",
	},
	{
		archetype: "research",
		keywords: /리서치|조사|자료|참고|논문|기사|링크|벤치마크|요약\s*정리|research|sources|references|benchmark/gi,
		strongStructure: /(?:https?:\/\/|참고|출처|요약|^\s*[-*•]\s+)/m,
		defaultTitle: "리서치 노트",
		reason: "조사한 자료와 출처를 태그별 리서치 스페이스로 모아두면 다시 찾기 쉬워요",
	},
	{
		archetype: "dashboard",
		keywords: /대시보드|현황|지표|모니터링|추이|매출|트래픽|상태판|\bkpi\b|dashboard|metrics|monitor/gi,
		strongStructure: /(?:\d+(?:\.\d+)?\s*(?:%|건|명|원|ms|배)|전월|전주|대비|→)/i,
		defaultTitle: "현황 대시보드",
		reason: "핵심 지표와 상태 변화를 대시보드 스페이스로 한눈에 추적할 수 있어요",
	},
];

function localDayKey(nowMs: number): string {
	const d = new Date(nowMs);
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${m}-${day}`;
}

export function isQuietHours(now = Date.now()): boolean {
	const h = new Date(now).getHours();
	return h >= 23 || h < 7;
}

function storePath(dataDir: string): string {
	return join(dataDir, STORE_FILE);
}

function loadStore(dataDir: string, nowMs: number): ProactiveStore {
	const p = storePath(dataDir);
	if (!existsSync(p)) return { dismissed: {}, dailyPromotions: {} };
	try {
		const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<ProactiveStore>;
		const dismissed: Record<string, number> = {};
		if (raw.dismissed && typeof raw.dismissed === "object") {
			for (const [k, v] of Object.entries(raw.dismissed)) {
				if (typeof v === "number" && Number.isFinite(v) && v > nowMs) dismissed[k] = v;
			}
		}
		const dailyPromotions: Record<string, string[]> = {};
		const today = localDayKey(nowMs);
		if (raw.dailyPromotions && typeof raw.dailyPromotions === "object") {
			const todayList = raw.dailyPromotions[today];
			if (Array.isArray(todayList)) {
				dailyPromotions[today] = todayList.filter((x): x is string => typeof x === "string");
			}
		}
		return { dismissed, dailyPromotions };
	} catch (err) {
		void err;
		return { dismissed: {}, dailyPromotions: {} };
	}
}

function saveStore(dataDir: string, store: ProactiveStore): void {
	mkdirSync(dataDir, { recursive: true });
	writeAtomic(storePath(dataDir), `${JSON.stringify(store, null, 2)}\n`);
}

function sessionDaySet(dataDir: string, day: string): Set<string> {
	const rootKey = resolve(dataDir);
	let byDay = sessionPromotions.get(rootKey);
	if (!byDay) {
		byDay = new Map();
		sessionPromotions.set(rootKey, byDay);
	}
	for (const k of byDay.keys()) {
		if (k !== day) byDay.delete(k);
	}
	let set = byDay.get(day);
	if (!set) {
		set = new Set();
		byDay.set(day, set);
	}
	return set;
}

function topicTokens(text: string): string[] {
	const found = text.toLowerCase().match(/[a-z0-9가-힣]{2,}/g) ?? [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const t of found) {
		if (PROMO_STOP.has(t) || /^\d+$/.test(t) || seen.has(t)) continue;
		seen.add(t);
		out.push(t);
	}
	return out;
}

const SPACE_MARKER_LINE = /^\s*\[space:[a-z0-9][a-z0-9-]{0,39}\]\s*$/gim;

function stripSpaceMarkers(text: string): string {
	return text.replace(SPACE_MARKER_LINE, "").trim();
}

const LEADING_FILLER_RE = /^(?:안녕(?:하세요)?|혹시|저기|지금|오늘|그냥|좀)\s+/i;
const TRAILING_REQ_RE = /\s*(?:좀\s*)?(?:만들어\s*줘|만들어\s*주세요|정리해\s*줘|정리해\s*주세요|정리해야\s*해|짜\s*줘|짜고\s*싶어|도와\s*줘|도와주세요|모아\s*줘|모아주세요|작성해\s*줘|작성해\s*주세요|알려\s*줘|해\s*줘|해주세요|부탁해(?:요)?|싶어(?:요)?|필요해(?:요)?)\s*$/i;

function deriveTitle(messages: { role: string; text: string }[], fallback: string, rule?: RuleDef): string {
	const owners = [...messages].reverse().filter(m => m.role === "owner" || m.role === "user");
	const ownerMsg = (rule ? owners.find(m => { rule.keywords.lastIndex = 0; return rule.keywords.test(m.text); }) : undefined) ?? owners[0];
	const rawLine = (ownerMsg?.text ?? messages[0]?.text ?? "").split(/[\n.?!]/)[0] ?? "";
	let cleaned = rawLine
		.replace(/https?:\/\/\S+/g, "")
		.replace(/[^\p{L}\p{N}\s-]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	cleaned = cleaned.replace(LEADING_FILLER_RE, "").replace(TRAILING_REQ_RE, "").replace(/\s+좀$/i, "").trim();
	if (cleaned.length >= 4 && cleaned.length <= 28) return cleaned;
	if (cleaned.length > 28) {
		const cut = cleaned.slice(0, 26);
		const lastSpace = cut.lastIndexOf(" ");
		const base = lastSpace >= 10 ? cut.slice(0, lastSpace) : cut;
		return `${base.trim()}…`;
	}
	return fallback;
}

function hasMatchingSpace(dataDir: string, candidateTitle: string, candidateText: string): boolean {
	const titleLower = candidateTitle.trim().toLowerCase();
	const candTokens = new Set(topicTokens(`${candidateTitle} ${candidateText}`));
	const candSpecific = new Set([...candTokens].filter(isSpecificToken));
	try {
		for (const space of loadSpaces(dataDir).spaces) {
			const spaceTitle = space.title.trim().toLowerCase();
			if (spaceTitle.length >= 2 && (titleLower.includes(spaceTitle) || spaceTitle.includes(titleLower))) return true;
			const titleToks = topicTokens(space.title);
			const specificToks = topicTokens(`${space.title} ${space.description ?? ""}`).filter(isSpecificToken);
			let specificOverlap = 0;
			for (const t of specificToks) if (candSpecific.has(t)) specificOverlap++;
			if (specificOverlap >= 2) return true;
			if (titleToks.length >= 2) {
				let titleHits = 0;
				let hasSpecificHit = false;
				for (const t of titleToks) {
					if (candTokens.has(t)) {
						titleHits++;
						if (isSpecificToken(t)) hasSpecificHit = true;
					}
				}
				if (hasSpecificHit && titleHits / titleToks.length >= 0.6) return true;
			}
		}
	} catch (err) {
		void err;
	}
	return false;
}

export function detectSpacePromotion(opts: {
	dataDir: string;
	conv: string;
	messages: { role: string; text: string; ts?: string }[];
	now?: number;
}): SpacePromotion | null {
	const nowMs = opts.now ?? Date.now();
	const nonEmpty = (opts.messages ?? []).filter(m => typeof m.text === "string" && m.text.trim().length > 0);
	if (nonEmpty.length < 2) return null;
	if (!nonEmpty.some(m => m.role === "owner" || m.role === "user")) return null;

	const recent = nonEmpty.slice(-10);
	const cleanMsgs = recent.filter(m => !/\[space:[a-z0-9][a-z0-9-]{0,39}\]/i.test(m.text));
	const scope = cleanMsgs.length >= 2 ? cleanMsgs : recent;
	const combined = scope.map(m => stripSpaceMarkers(m.text)).filter(Boolean).join("\n");
	if (combined.length < 160) return null;

	const hasList = /(?:^|\n)\s*(?:[-*•]|\d+[.)])\s+\S/.test(combined);
	let best: { rule: RuleDef; score: number } | null = null;
	for (const rule of RULES) {
		rule.keywords.lastIndex = 0;
		const kwMatches = combined.match(rule.keywords) ?? [];
		const uniqueKw = new Set(kwMatches.map(x => x.toLowerCase())).size;
		if (uniqueKw === 0) continue;
		const structHit = rule.strongStructure.test(combined) ? 2 : 0;
		const listBonus = hasList ? 1 : 0;
		const score = uniqueKw * 2 + structHit + listBonus;
		if (score < 3) continue;
		if (!best || score > best.score) best = { rule, score };
	}
	if (!best) return null;

	const matchedText = scope
		.filter(m => {
			best!.rule.keywords.lastIndex = 0;
			return best!.rule.keywords.test(m.text) || best!.rule.strongStructure.test(m.text);
		})
		.map(m => stripSpaceMarkers(m.text))
		.join("\n") || combined;
	const title = deriveTitle(scope, best.rule.defaultTitle, best.rule);
	if (hasMatchingSpace(opts.dataDir, title, matchedText)) return null;

	const tokens = topicTokens(`${title} ${matchedText}`);
	const topicSlug = tokens.slice(0, 3).join("-") || best.rule.archetype;
	const key = `promote:${opts.conv}:${best.rule.archetype}:${topicSlug}`;
	const store = loadStore(opts.dataDir, nowMs);
	if ((store.dismissed[key] ?? 0) > nowMs) return null;

	const day = localDayKey(nowMs);
	const persistedToday = store.dailyPromotions[day] ?? [];
	const memSet = sessionDaySet(opts.dataDir, day);
	const merged = new Set([...persistedToday, ...memSet]);
	if (!merged.has(key)) {
		if (merged.size >= MAX_PROMOTIONS_PER_DAY) return null;
		memSet.add(key);
	}

	const confidence: "high" | "medium" = best.score >= 5 ? "high" : "medium";
	return {
		key,
		conv: opts.conv,
		archetype: best.rule.archetype,
		title,
		reason: best.rule.reason,
		prompt: `방금 나눈 대화를 바탕으로 "${title}" ${best.rule.archetype} 스페이스를 만들어 주세요.`,
		confidence,
	};
}

export const detectPromotion = detectSpacePromotion;

function collectStateItems(data: Record<string, unknown>): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const key of ["items", "tasks", "options", "notes"] as const) {
		const arr = data[key];
		if (Array.isArray(arr)) {
			for (const x of arr) if (x && typeof x === "object") out.push(x as Record<string, unknown>);
		}
	}
	if (Array.isArray(data.days)) {
		for (const day of data.days) {
			if (day && typeof day === "object" && Array.isArray((day as Record<string, unknown>).items)) {
				for (const it of (day as Record<string, unknown>).items as unknown[]) {
					if (it && typeof it === "object") out.push(it as Record<string, unknown>);
				}
			}
		}
	}
	return out;
}

function parseDueMs(raw: unknown): { ms: number; label: string } | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
	if (ymd) {
		const dt = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), 23, 59, 59);
		return Number.isNaN(dt.getTime()) ? null : { ms: dt.getTime(), label: trimmed };
	}
	const parsed = Date.parse(trimmed);
	if (Number.isNaN(parsed)) return null;
	return { ms: parsed, label: trimmed.slice(0, 10) };
}

export function scanSpaceFollowups(
	dataDir: string,
	now?: number,
	opts?: { ignoreQuiet?: boolean },
): SpaceFollowup[] {
	const nowMs = now ?? Date.now();
	if (!opts?.ignoreQuiet && isQuietHours(nowMs)) return [];
	const store = loadStore(dataDir, nowMs);
	const isDismissed = (k: string) => (store.dismissed[k] ?? 0) > nowMs;

	const dueSoon: SpaceFollowup[] = [];
	const refreshed: SpaceFollowup[] = [];
	const staleOpen: SpaceFollowup[] = [];

	const { spaces } = loadSpaces(dataDir);
	for (const space of spaces) {
		const state = getSpaceState(dataDir, space.id);
		const items = state ? collectStateItems(state.data) : [];

		let dueCount = 0;
		let earliestDue: { ms: number; label: string } | null = null;
		let openCount = 0;
		for (const item of items) {
			const isDone = item.done === true;
			if ("done" in item && !isDone) openCount++;
			if (isDone) continue;
			const due = parseDueMs(item.due ?? item.dueAt ?? item.date);
			if (!due) continue;
			const diff = due.ms - nowMs;
			if (diff >= -3 * DAY_MS && diff <= 2 * DAY_MS) {
				dueCount++;
				if (!earliestDue || due.ms < earliestDue.ms) earliestDue = due;
			}
		}

		if (dueCount > 0) {
			const key = `followup:${space.id}:due_soon`;
			if (!isDismissed(key)) {
				dueSoon.push({
					key,
					spaceId: space.id,
					title: space.title,
					kind: "due_soon",
					summary: `${space.title}에 기한이 임박한 항목이 ${dueCount}건 있어요`,
					count: dueCount,
					dueDate: earliestDue?.label,
					actionPrompt: `"${space.title}" 스페이스에서 기한이 가까운 항목을 확인하고 우선순위를 정리해 주세요.`,
				});
			}
		}

		if (space.refresh?.lastAt) {
			const refMs = Date.parse(space.refresh.lastAt);
			const stateMs = Date.parse(space.stateUpdatedAt);
			const isNewer = !Number.isNaN(refMs) && (!Number.isNaN(stateMs) ? refMs > stateMs : true);
			const isRecent = !Number.isNaN(refMs) && nowMs - refMs >= 0 && nowMs - refMs <= DAY_MS;
			if (isNewer || isRecent) {
				const key = `followup:${space.id}:refreshed`;
				if (!isDismissed(key)) {
					refreshed.push({
						key,
						spaceId: space.id,
						title: space.title,
						kind: "refreshed",
						summary: `${space.title} 스페이스가 새로고침되어 새 내용을 확인할 수 있어요`,
						count: 1,
						actionPrompt: `"${space.title}" 스페이스의 최신 변경 사항을 요약해 주세요.`,
					});
				}
			}
		}

		const stateUpdatedMs = Date.parse(space.stateUpdatedAt);
		if (openCount > 0 && !Number.isNaN(stateUpdatedMs) && nowMs - stateUpdatedMs >= 3 * DAY_MS) {
			const key = `followup:${space.id}:stale_open`;
			if (!isDismissed(key)) {
				staleOpen.push({
					key,
					spaceId: space.id,
					title: space.title,
					kind: "stale_open",
					summary: `${space.title}에 미완료 항목 ${openCount}건이 3일 이상 남아 있어요`,
					count: openCount,
					actionPrompt: `"${space.title}" 스페이스의 남은 항목들을 다시 점검해 주세요.`,
				});
			}
		}
	}

	return [...dueSoon, ...refreshed, ...staleOpen];
}

export const listFollowups = scanSpaceFollowups;

export function dismissProactive(dataDir: string, key: string, snoozeHours?: number, now?: number): void {
	const cleanKey = String(key ?? "").trim();
	if (!cleanKey) return;
	const nowMs = now ?? Date.now();
	const durationMs =
		typeof snoozeHours === "number" && Number.isFinite(snoozeHours) && snoozeHours > 0
			? snoozeHours * 3600_000
			: DEFAULT_DISMISS_MS;
	const store = loadStore(dataDir, nowMs);
	store.dismissed[cleanKey] = nowMs + durationMs;
	saveStore(dataDir, store);
}
