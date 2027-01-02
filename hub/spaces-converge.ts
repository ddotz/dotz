import { randomBytes } from "node:crypto";
import { canUndoSpaceState, getSpace, getSpaceState, loadSpaces, patchSpaceState, SpaceError, withSpaceLock, type SpaceMeta, type SpaceState, type SpaceSummary } from "./spaces.ts";
import { broadcastSpaceState } from "./spaces-refresh.ts";
import {
	applySemanticOpToData, expandBilingualTokens, extractAmbientBundle, hasRealLifeCue, inspectOpTarget, isDuplicateSemanticOp, isTentativeSignal, shouldRunSemanticConverge,
	type AmbientLedgerCandidate, type AmbientPreferenceCandidate, type ConvergeContextMessage, type ConvergeModelCaller,
	type SemanticCertainty, type SemanticConvergeArch, type SemanticConvergeCandidate, type SemanticConvergeOp,
} from "./spaces-converge-llm.ts";
import { stripInternalSpaceKeys } from "./spaces-sync-core.ts";
import { canEditSpace, deliverPreparedSpaceOp, prepareLocalStateChange, readSpaceSharing, type PreparedSpaceOp } from "./spaces-sync.ts";

export type { AmbientLedgerCandidate, AmbientPreferenceCandidate, ConvergeContextMessage, ConvergeModelCaller, SemanticCertainty };
export type ConvergeSignal = {
	kind: "mail" | "message" | "watch" | "kakao"; key: string; subject?: string; from?: string; text: string; at?: string;
	trust?: "owner" | "external"; speaker?: "owner" | "other"; contextMessages?: ConvergeContextMessage[];
	skipSpaceIds?: ReadonlySet<string>; skipTier1?: boolean; allowSpaceless?: boolean;
};
export type ConvergeHit = { spaceId: string; title: string; archetype: string; summary: string; alert?: string };
export type PendingConvergeItem = {
	id: string; at: string; sigKey: string; sourceKind: string; from?: string; summary: string;
	confidence: number; certainty: SemanticCertainty;
	reason: "tentative" | "medium_confidence" | "external_destructive" | "external_signal" | "ambiguous_target" | "conflict";
	op: SemanticConvergeOp; ambiguousCandidates?: string[];
};
export type ConvergeRunResult = {
	hits: ConvergeHit[]; pending: { spaceId: string; title: string; item: PendingConvergeItem }[];
	ledger: AmbientLedgerCandidate[]; preferences: AmbientPreferenceCandidate[];
};
export type ConvergeSignalOptions = {
	dataDir: string; signal: ConvergeSignal; broadcast?: (ev: unknown) => void;
	onAlert?: (text: string, hit: ConvergeHit) => void; callModel?: ConvergeModelCaller; semanticTimeoutMs?: number;
};

type ConvergeLogEntry = { at: string; key: string; summary: string };
type ConvergeArch = SemanticConvergeArch;
type PatchPlan = { set: Record<string, unknown>; summary: string; alert?: string; ops: SemanticConvergeOp[] };
type PlannerDay = Record<string, unknown> & { id: string; label: string; items: unknown[] };

const CONVERGED_KEYS_MAX = 100, CONVERGE_LOG_MAX = 20, PENDING_CONVERGE_MAX = 10;

const CANCEL_RE = /(?:예약\s*취소|취소\s*(?:확정|완료|안내)|일정\s*취소|\bcancell?ed\b|\bcancellation\b)/i;
const RESCHEDULE_RE = /(?:일정\s*변경|시간\s*변경|예약\s*변경|날짜\s*변경|\brescheduled?\b|\btime\s+changed\b)/i;
const BOOKING_RE = /(?:예약\s*확정|항공권|체크인|숙소|호텔|티켓|booking\s*confirmed|reservation|check-?in)/i;
const QUOTE_RE = /(?:견적|제안가|단가|\bquote\b|\bestimate\b|\bproposal\b)/i;
const DEADLINE_RE = /(?:마감|제출|기한|\bdeadline\b|\bdue\b)/i;
const ANAPHORA_RE = /(?:그\s+|거기|저기|그거|그곳|아까|방금|둘째|첫째|셋째|\bthat\s+|\bthere\b|\bthe\s+(?:hotel|flight|place|option)\b)/i;
const SECONDARY_AMBIENT_RE = /(?:알레르기|알러지|못\s*먹|안\s*먹|선호|싫어|좋아해|잡지\s*마|피해|항상|가급적|되도록|비선호|채식|비건|창가|복도|치과|병원|진료|검진|세금|종소세|약속|미팅|회의|그리고|참,|맞다|참고로|근데|그런데|또한|게다가|\b(?:prefer|allergy|allergic|avoid|dentist|hospital|clinic|appointment|meeting|also|btw)\b)/i;
const MULTI_CLAUSE_RE = /(?:했고|하고|인데|는데|지만|이며|으며|[.!?]\s+\S|\n\s*\S)/;
const TIER1_AMENDMENT_CUE_RE = /(?:예산|취소|변경|교체|바꿔|바꾸|완료|끝냈|끝났|끝나|추가|삭제|제외|늘려|줄여|옮겼|옮겨|미뤘|연기|\b(?:budget|cancel(?:led|ed)?|replace|update|done|finished|complete(?:d)?|add|remove|delete|increase|decrease)\b)/i;
const BOOKING_CONFLICT_RE = /(?:취소|변경|교체|바꿔|바꾸|완료|끝냈|끝났|\b(?:cancel(?:led|ed)?|replace|update|done|finished)\b)/i;
const hasSecondaryAmbientCue = (gateText: string, bodyText: string): boolean =>
	SECONDARY_AMBIENT_RE.test(gateText) || (bodyText.length >= 28 && MULTI_CLAUSE_RE.test(bodyText));
const MAN_BOUND = "(?=$|[\\s,.;:!?~)에로으로까지짜리정도이상이하])";
const PRICE_RE = new RegExp(`(?:(?:\\$|€|£|¥|₩)\\s*\\d{1,3}(?:,\\d{3})*(?:\\.\\d+)?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?\\s*(?:만\\s*원|만원|만${MAN_BOUND}|천\\s*원|천원|억\\s*원|억원|억|원|엔|달러|USD|KRW)|\\d+(?:\\.\\d+)?\\s*(?:만\\s*원|만원|만${MAN_BOUND}|천\\s*원|천원|억\\s*원|억원|억|원|엔|달러|USD|KRW))`, "i");
const KRW_RE = new RegExp(`(?:₩\\s*(\\d{1,3}(?:,\\d{3})+|\\d+)|(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?)\\s*(만\\s*원|만원|만${MAN_BOUND}|천\\s*원|천원|억\\s*원|억원|억|원))`, "i");
const KR_SPOKEN_RE = new RegExp(`(?<![가-힣])([일이삼사오육칠팔구십백천]+)\\s*(억\\s*원|억원|억|만\\s*원|만원|만${MAN_BOUND}|천\\s*원|천원|원)`, "g");
const KR_DIGITS: Record<string, number> = { 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 칠: 7, 팔: 8, 구: 9 };
const KR_MULTS: Record<string, number> = { 십: 10, 백: 100, 천: 1000 };
const KR_TIME_RE = /(오전|오후|아침|새벽|점심|낮|저녁|밤)\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|\s*(반))?/;
const KR_TIME_RE_G = /(오전|오후|아침|새벽|점심|낮|저녁|밤)\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|\s*(반))?/g;

const GENERAL_STOP = new Set([
	"그리고", "그래서", "그런데", "하지만", "그냥", "지금", "오늘", "내일", "어제", "이번", "저번", "안내", "알림", "요청", "확인", "정리",
	"스페이스", "space", "관련", "내용", "메일", "메시지", "the", "and", "for", "with", "that", "this", "from", "your", "have", "will", "into", "about",
]);
const ITEM_MATCH_STOP = new Set([
	...GENERAL_STOP, "예약", "일정", "취소", "변경", "확정", "완료", "시간", "날짜", "기한", "마감", "자동", "감지",
	"booking", "reservation", "schedule", "cancel", "cancelled", "canceled", "cancellation", "reschedule", "rescheduled", "change", "changed", "time", "date", "due", "deadline",
]);
const ARCH_GENERIC: Record<ConvergeArch, ReadonlySet<string>> = {
	planner: new Set(["여행", "일정", "일정표", "계획", "계획표", "플래너", "스케줄", "동선", "코스", "출장", "예약", "확정", "항공권", "항공", "체크인", "숙소", "호텔", "티켓", "예산", "trip", "travel", "plan", "planner", "schedule", "itinerary", "booking", "confirmed", "reservation", "hotel", "flight", "ticket", "check", "checkin"]),
	compare: new Set(["비교", "비교표", "후보", "옵션", "선택", "선택지", "견적", "견적서", "제안", "제안가", "단가", "가격", "장단점", "추천", "compare", "comparison", "option", "options", "quote", "estimate", "proposal", "price"]),
	tracker: new Set(["체크리스트", "할일", "목록", "트래커", "준비", "준비물", "작업", "업무", "마감", "제출", "기한", "checklist", "todo", "task", "tasks", "tracker", "deadline", "due"]),
	dashboard: new Set(["대시보드", "현황", "현황판", "지표", "모니터링", "kpi", "dashboard", "metrics", "status"]),
	research: new Set(["리서치", "조사", "노트", "자료", "참고", "아티클", "논문", "스크랩", "북마크", "메모", "요약", "research", "notes", "note", "reference", "bookmark", "article", "study"]),
};

const isObjRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const makeConvId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
const extractTokens = (text: string): string[] => [...new Set(text.toLowerCase().match(/[a-z0-9가-힣]{2,}/g) ?? [])];
const isDurationOrNumber = (tok: string): boolean => /^\d+$/.test(tok) || /^\d+박\d*일?$/.test(tok) || /^\d+일차?$/.test(tok) || /^day\d+$/.test(tok);
const tokenPresentIn = (hayLower: string, tok: string): boolean =>
	/^[a-z0-9]+$/.test(tok) ? new RegExp(`(?<![a-z0-9])${escapeRe(tok)}(?![a-z0-9])`, "i").test(hayLower) : hayLower.includes(tok);
const anyTokenPresent = (hayLower: string, tok: string): boolean => expandBilingualTokens([tok]).some(alias => tokenPresentIn(hayLower, alias));
const cleanSubject = (raw: string): string =>
	raw.replace(/^(?:(?:re|fw|fwd|답장|회신|전달)\s*[:：]\s*)+/gi, "").replace(/^\[[^\]]{1,24}\]\s*/g, "").replace(/\s+/g, " ").trim();
const firstLine = (text: string, max: number): string =>
	(text.split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "").slice(0, max);
const CLAUSE_SPLIT_RE = /(?:[.!?]\s+|,\s*(?:그리고|근데|그런데|참|맞다|또|참고로|다음\s*주|이번\s*주|오전|오후|나\s)|(?<=확정|완료|예약|잡았|바꿨|옮겼|결제)(?:했고|했는데|했어|했거든|하고|고)\s*[,·]?\s*)/;
const firstClause = (text: string, max: number): string => {
	const line = text.split(/\r?\n/).map(l => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
	const head = line.split(CLAUSE_SPLIT_RE)[0]?.replace(/[,·\s]+$/, "").trim() || line;
	return head.slice(0, max);
};
const opSummary = (op: SemanticConvergeOp): string => (op.op === "research_add" ? op.summaryText : op.summary);

function spaceContentText(arch: ConvergeArch, data?: Record<string, unknown>): string {
	if (!data) return "";
	const parts: string[] = [];
	if (arch === "planner" && Array.isArray(data.days)) {
		for (const d of data.days.slice(0, 14)) if (isObjRecord(d) && Array.isArray(d.items)) for (const it of d.items.slice(0, 12)) if (isObjRecord(it)) { if (typeof it.title === "string") parts.push(it.title); if (typeof it.place === "string") parts.push(it.place); }
	} else if (arch === "compare" && Array.isArray(data.options)) {
		for (const o of data.options.slice(0, 12)) if (isObjRecord(o) && typeof o.name === "string") parts.push(o.name);
	} else if (arch === "tracker" && Array.isArray(data.items)) {
		for (const it of data.items.slice(0, 20)) if (isObjRecord(it)) { if (typeof it.text === "string") parts.push(it.text); if (typeof it.title === "string") parts.push(it.title); }
	} else if (arch === "dashboard" && Array.isArray(data.metrics)) {
		for (const m of data.metrics.slice(0, 12)) if (isObjRecord(m) && typeof m.label === "string") parts.push(m.label);
	} else if (arch === "research" && Array.isArray(data.notes)) {
		for (const n of data.notes.slice(0, 12)) if (isObjRecord(n)) { if (typeof n.title === "string") parts.push(n.title); if (Array.isArray(n.tags)) parts.push(n.tags.filter((t): t is string => typeof t === "string").join(" ")); }
	} else {
		for (const [k, v] of Object.entries(data)) if (!k.startsWith("_") && Array.isArray(v)) for (const item of v.slice(0, 12)) if (isObjRecord(item)) for (const f of ["title", "name", "text", "label", "place"]) if (typeof item[f] === "string") parts.push(item[f] as string);
	}
	return parts.join(" ");
}

const isCustomSchemaSpace = (arch: ConvergeArch, data: Record<string, unknown>): boolean => {
	const std = arch === "planner" ? Array.isArray(data.days) : arch === "compare" ? Array.isArray(data.options) : arch === "tracker" ? Array.isArray(data.items) : arch === "dashboard" ? Array.isArray(data.metrics) || Array.isArray(data.items) : Array.isArray(data.notes);
	return !std && Object.keys(data).some(k => !k.startsWith("_"));
};

function topicMatchScore(space: SpaceSummary, arch: ConvergeArch, fullLower: string, data?: Record<string, unknown>): { matched: boolean; semanticMatched: boolean; score: number } {
	const metaTokens = extractTokens(`${space.title} ${space.description ?? ""} ${space.id.replace(/-/g, " ")}`).filter(t => !GENERAL_STOP.has(t));
	const generic = ARCH_GENERIC[arch];
	let specificHits = 0, totalHits = 0;
	for (const tok of metaTokens) {
		if (!anyTokenPresent(fullLower, tok)) continue;
		totalHits++;
		if (!generic.has(tok) && !isDurationOrNumber(tok)) specificHits++;
	}
	const metaSet = new Set(metaTokens);
	let contentHits = 0;
	for (const tok of extractTokens(spaceContentText(arch, data))) {
		if (metaSet.has(tok) || GENERAL_STOP.has(tok) || generic.has(tok) || isDurationOrNumber(tok)) continue;
		if (anyTokenPresent(fullLower, tok)) contentHits++;
	}
	const matched = specificHits >= 1 || totalHits >= 2;
	return { matched, semanticMatched: matched || contentHits >= 1, score: specificHits * 3 + contentHits * 2 + totalHits };
}

function inferArch(space: Pick<SpaceMeta, "archetype">, data: Record<string, unknown>): ConvergeArch | null {
	if (space.archetype === "planner" || space.archetype === "compare" || space.archetype === "tracker" || space.archetype === "dashboard" || space.archetype === "research") return space.archetype;
	if (space.archetype) return null;
	if (Array.isArray(data.days)) return "planner";
	if (Array.isArray(data.options)) return "compare";
	if (Array.isArray(data.metrics) && !Array.isArray(data.sections)) return "dashboard";
	if (Array.isArray(data.items) && !Array.isArray(data.metrics)) return "tracker";
	if (Array.isArray(data.notes)) return "research";
	return null;
}

function parseSinoKr(word: string): number | undefined {
	let total = 0, cur = 0;
	for (const ch of word) {
		if (ch in KR_DIGITS) cur = KR_DIGITS[ch]!;
		else if (ch in KR_MULTS) { total += (cur || 1) * KR_MULTS[ch]!; cur = 0; }
		else return undefined;
	}
	total += cur;
	return total > 0 ? total : undefined;
}

export function parseKrwCost(text: string): number | undefined {
	const m = KRW_RE.exec(text);
	if (m) {
		if (m[1]) {
			const n = Number(m[1].replace(/,/g, ""));
			return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
		}
		const rawNum = m[2], unit = (m[3] ?? "").replace(/\s+/g, "");
		if (rawNum) {
			const n = Number(rawNum.replace(/,/g, ""));
			if (Number.isFinite(n) && n >= 0) {
				if (unit === "억" || unit === "억원") return Math.round(n * 100_000_000);
				if (unit === "만" || unit === "만원") return Math.round(n * 10_000);
				return unit === "천원" ? Math.round(n * 1_000) : Math.round(n);
			}
		}
	}
	for (const sm of text.matchAll(KR_SPOKEN_RE)) {
		const prefix = sm[1] ?? "", unit = (sm[2] ?? "").replace(/\s+/g, "");
		if (unit === "원" && !/[십백천]/.test(prefix)) continue;
		const n = parseSinoKr(prefix);
		if (n === undefined) continue;
		if (unit === "억" || unit === "억원") return n * 100_000_000;
		if (unit === "만" || unit === "만원") return n * 10_000;
		return unit === "천원" ? n * 1_000 : n;
	}
	return undefined;
}

function formatKrTime(ap: string, rawH: string, rawM?: string, rawHalf?: string): string {
	const h0 = Number(rawH), min = rawHalf ? 30 : Number(rawM ?? 0);
	let h = h0;
	if (ap === "오후" || ap === "저녁" || ap === "밤") h = h0 < 12 ? h0 + 12 : ap === "밤" && h0 === 12 ? 0 : h0;
	else if (ap === "점심" || ap === "낮") h = h0 >= 1 && h0 <= 6 ? h0 + 12 : h0;
	else if (h0 === 12) h = 0;
	return h >= 0 && h <= 23 && min >= 0 && min <= 59 ? `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}` : "";
}

export function parseTime(text: string): string {
	const hm = /\b([01]?\d|2[0-3]):([0-5]\d)\b/.exec(text);
	if (hm) return `${hm[1]!.padStart(2, "0")}:${hm[2]!}`;
	const kr = KR_TIME_RE.exec(text);
	return kr ? formatKrTime(kr[1]!, kr[2]!, kr[3], kr[4]) : "";
}

function parseRescheduledTime(text: string): string {
	const arrow = /(?:→|->|에서|~|\bto\b)\s*(?:([01]?\d|2[0-3]):([0-5]\d)|(오전|오후|아침|새벽|점심|낮|저녁|밤)\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분|\s*(반))?)/i.exec(text);
	if (arrow) {
		if (arrow[1] && arrow[2]) return `${arrow[1].padStart(2, "0")}:${arrow[2]}`;
		if (arrow[3] && arrow[4]) return formatKrTime(arrow[3], arrow[4], arrow[5], arrow[6]);
	}
	const found: { idx: number; val: string }[] = [];
	for (const m of text.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g)) found.push({ idx: m.index ?? 0, val: `${m[1]!.padStart(2, "0")}:${m[2]!}` });
	for (const m of text.matchAll(KR_TIME_RE_G)) {
		const v = formatKrTime(m[1]!, m[2]!, m[3], m[4]);
		if (v) found.push({ idx: m.index ?? 0, val: v });
	}
	found.sort((a, b) => a.idx - b.idx);
	return found.at(-1)?.val ?? "";
}

function parsePlace(text: string): string | undefined {
	const labeled = /(?:장소|위치|숙소|호텔|공항|터미널|location|venue|hotel)\s*[:：]\s*([^\n,;|]{2,40})/i.exec(text);
	if (labeled?.[1]) return labeled[1].trim().slice(0, 40);
	const named = /([가-힣A-Za-z0-9][가-힣A-Za-z0-9\s-]{1,26}(?:호텔|리조트|공항|터미널|역|타워|Hotel|Resort|Airport|Station))/.exec(text);
	return named?.[1] ? named[1].replace(/\s+/g, " ").trim().slice(0, 40) : undefined;
}

function parseAllDates(text: string, refAt?: string): string[] {
	const refYear = refAt && /^\d{4}/.test(refAt) ? Number(refAt.slice(0, 4)) : new Date().getFullYear();
	const found: { idx: number; val: string }[] = [];
	const pushValid = (idx: number, y: number, m: number, d: number) => {
		if (m >= 1 && m <= 12 && d >= 1 && d <= 31) found.push({ idx, val: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` });
	};
	for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) pushValid(m.index ?? 0, Number(m[1]), Number(m[2]), Number(m[3]));
	for (const m of text.matchAll(/(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/g)) pushValid(m.index ?? 0, refYear, Number(m[1]), Number(m[2]));
	for (const m of text.matchAll(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) pushValid(m.index ?? 0, refYear, Number(m[1]), Number(m[2]));
	found.sort((a, b) => a.idx - b.idx);
	return found.map(x => x.val);
}

const parseDueDate = (text: string, refAt?: string): string | undefined => parseAllDates(text, refAt)[0];
const parseRescheduledDate = (text: string, refAt?: string): string | undefined => parseAllDates(text, refAt).at(-1);
const spaceTopicTokens = (space: SpaceSummary): Set<string> =>
	new Set(extractTokens(`${space.title} ${space.id.replace(/-/g, " ")}`).filter(t => !GENERAL_STOP.has(t) && !isDurationOrNumber(t)));

function scoreItemMatch(itemText: string, sigText: string, sigLower: string, arch: ConvergeArch, topicToks: ReadonlySet<string>, place?: string): number {
	const itemLower = itemText.toLowerCase();
	const itemToks = extractTokens(itemText).filter(t => !ITEM_MATCH_STOP.has(t) && !isDurationOrNumber(t));
	const sigToks = extractTokens(sigText).filter(t => !ITEM_MATCH_STOP.has(t) && !isDurationOrNumber(t));
	const generic = ARCH_GENERIC[arch];
	let score = 0;
	for (const tok of itemToks) if (tokenPresentIn(sigLower, tok)) score += topicToks.has(tok) ? 0.5 : generic.has(tok) ? 1 : 3;
	for (const stok of sigToks) if (!itemToks.includes(stok) && tokenPresentIn(itemLower, stok)) score += topicToks.has(stok) ? 0.5 : generic.has(stok) ? 1 : 2;
	if (place && itemLower.includes(place.toLowerCase())) score += 4;
	return score;
}

function normalizePlannerDays(data: Record<string, unknown>): PlannerDay[] {
	const rawDays = Array.isArray(data.days) ? data.days.filter(isObjRecord) : [];
	return rawDays.length
		? rawDays.map((d, idx) => ({ ...d, id: typeof d.id === "string" && d.id ? d.id : `day-${idx + 1}`, label: typeof d.label === "string" && d.label ? d.label : `${idx + 1}일차`, items: Array.isArray(d.items) ? [...d.items] : [] }))
		: [{ id: "day-1", label: "1일차", items: [] }];
}

function findPlannerDayIdx(days: readonly PlannerDay[], text: string, dateHint?: string, takeLast = false): number | undefined {
	const dayNums = [...text.matchAll(/(?:(\d+)\s*일차|\bday\s*(\d+)\b)/gi)].map(m => Number(m[1] ?? m[2])).filter(n => n >= 1 && n <= days.length);
	if (dayNums.length) return (takeLast ? dayNums.at(-1)! : dayNums[0]!) - 1;
	if (dateHint) {
		const shortMd = `${Number(dateHint.slice(5, 7))}/${Number(dateHint.slice(8, 10))}`;
		const foundIdx = days.findIndex(d => d.label.includes(dateHint) || d.label.includes(shortMd));
		if (foundIdx >= 0) return foundIdx;
	}
	return undefined;
}

function findMatchingPlannerItem(days: readonly PlannerDay[], sigText: string, topicToks: ReadonlySet<string>, place?: string): { di: number; ii: number } | null {
	const sigLower = sigText.toLowerCase();
	let best: { di: number; ii: number; score: number; active: boolean } | null = null;
	for (let di = 0; di < days.length; di++) {
		const items = days[di]!.items;
		for (let ii = 0; ii < items.length; ii++) {
			const it = items[ii];
			if (!isObjRecord(it)) continue;
			const itemText = `${typeof it.title === "string" ? it.title : ""} ${typeof it.place === "string" ? it.place : ""}`.trim();
			if (!itemText) continue;
			const score = scoreItemMatch(itemText, sigText, sigLower, "planner", topicToks, place);
			if (score < 1) continue;
			const active = it.cancelled !== true;
			if (!best || score > best.score || (score === best.score && active && !best.active)) best = { di, ii, score, active };
		}
	}
	return best ? { di: best.di, ii: best.ii } : null;
}

function buildPlannerPatch(data: Record<string, unknown>, signal: ConvergeSignal, fullText: string, space: SpaceSummary, deferBookingToLlm: boolean): PatchPlan | null {
	const place = parsePlace(fullText), topicToks = spaceTopicTokens(space);

	if (CANCEL_RE.test(fullText)) {
		const days = normalizePlannerDays(data), match = findMatchingPlannerItem(days, fullText, topicToks, place);
		if (match) {
			const prev = days[match.di]!.items[match.ii] as Record<string, unknown>;
			const title = String(prev.title || cleanSubject(signal.subject ?? "") || firstLine(signal.text, 72) || "예약 항목").slice(0, 72);
			const summary = `예약 취소 반영 (${days[match.di]!.label}): ${title}`;
			days[match.di]!.items[match.ii] = { ...prev, cancelled: true, note: "자동 감지: 예약 취소" };
			return { set: { days }, summary, alert: `예약 취소 감지: ${title}`, ops: [{ spaceId: space.id, op: "planner_cancel", ...(typeof prev.id === "string" && prev.id ? { itemId: prev.id } : {}), match: title, confidence: 0.95, certainty: "confirmed", summary }] };
		}
		const targetIdx = findPlannerDayIdx(days, fullText, parseDueDate(fullText, signal.at), false) ?? 0;
		const time = parseTime(fullText), title = (cleanSubject(signal.subject ?? "") || firstLine(signal.text, 72) || "취소된 예약").slice(0, 72);
		const summary = `예약 취소 기록 (${days[targetIdx]!.label}): ${title}`;
		days[targetIdx]!.items.push({ id: makeConvId("cv"), time, title, ...(place ? { place } : {}), done: false, cancelled: true, note: "자동 감지: 예약 취소", source: signal.key });
		return { set: { days }, summary, alert: `예약 취소 감지: ${title}`, ops: [{ spaceId: space.id, op: "planner_add", day: targetIdx + 1, title, ...(time ? { time } : {}), ...(place ? { place } : {}), cancelled: true, confidence: 0.95, certainty: "confirmed", summary }] };
	}

	if (RESCHEDULE_RE.test(fullText)) {
		const newTime = parseRescheduledTime(fullText), newDate = parseRescheduledDate(fullText, signal.at);
		const days = normalizePlannerDays(data), targetIdx = findPlannerDayIdx(days, fullText, newDate, true);
		if (!newTime && targetIdx === undefined && !newDate) return null;
		const match = findMatchingPlannerItem(days, fullText, topicToks, place);
		if (!match) return null;
		const prev = days[match.di]!.items[match.ii] as Record<string, unknown>, prevTime = typeof prev.time === "string" ? prev.time : "";
		const destIdx = targetIdx !== undefined ? targetIdx : match.di, movedDay = destIdx !== match.di, nextTime = newTime || prevTime;
		const histBits = [movedDay ? `${days[match.di]!.label}→${days[destIdx]!.label}` : newDate ? `날짜 ${newDate}` : "", newTime && newTime !== prevTime ? (prevTime ? `${prevTime}→${newTime}` : newTime) : ""].filter(Boolean);
		const changeNote = `자동 감지: 일정 변경 (${histBits.join(", ") || newTime || newDate || days[destIdx]!.label})`;
		const prevNote = typeof prev.note === "string" && prev.note.trim() ? prev.note.trim() : "";
		const updated = { ...prev, ...(nextTime ? { time: nextTime } : {}), note: prevNote ? `${prevNote} · ${changeNote}` : changeNote };
		if (movedDay) { days[match.di]!.items.splice(match.ii, 1); days[destIdx]!.items.push(updated); }
		else days[match.di]!.items[match.ii] = updated;
		const title = String(prev.title || cleanSubject(signal.subject ?? "") || "일정").slice(0, 72);
		const whenDesc = [movedDay ? days[destIdx]!.label : newDate ?? "", newTime].filter(Boolean).join(" ") || days[destIdx]!.label;
		const summary = `일정 변경 반영 (${days[destIdx]!.label}): ${title} (${whenDesc})`;
		return { set: { days }, summary, alert: `일정 변경 감지: ${title} (${whenDesc})`, ops: [{ spaceId: space.id, op: "planner_update", ...(typeof prev.id === "string" && prev.id ? { itemId: prev.id } : {}), match: title, newDay: destIdx + 1, ...(newTime ? { newTime } : {}), confidence: 0.95, certainty: "confirmed", summary }] };
	}

	if (!BOOKING_RE.test(fullText) || /(?:취소|\bcancel)/i.test(fullText)) return null;
	const time = parseTime(fullText), cost = parseKrwCost(fullText), hasAnyPrice = PRICE_RE.test(fullText), dateHint = parseDueDate(fullText, signal.at);
	if (!time && !place && cost === undefined && !hasAnyPrice && !dateHint) return null;

	const days = normalizePlannerDays(data);
	if (deferBookingToLlm && BOOKING_CONFLICT_RE.test(fullText) && findMatchingPlannerItem(days, fullText, topicToks, place)) return null;
	const targetIdx = findPlannerDayIdx(days, fullText, dateHint, false) ?? 0;
	const title = (cleanSubject(signal.subject ?? "") || firstClause(signal.text, 72) || "예약 확정 일정").slice(0, 72);
	days[targetIdx]!.items.push({ id: makeConvId("cv"), time, title, ...(place ? { place } : {}), ...(cost !== undefined ? { cost } : {}), done: false, source: signal.key });

	let totalCost = 0;
	for (const d of days) for (const it of d.items) if (isObjRecord(it) && it.cancelled !== true && typeof it.cost === "number" && Number.isFinite(it.cost)) totalCost += it.cost;
	const budget = typeof data.budget === "number" && Number.isFinite(data.budget) && data.budget > 0 ? data.budget : null;
	const alert = budget !== null && totalCost > budget
		? `예산 초과: 누적 ${totalCost.toLocaleString("ko-KR")}원 (예산 ${budget.toLocaleString("ko-KR")}원 대비 ${(totalCost - budget).toLocaleString("ko-KR")}원 초과)`
		: undefined;
	const summary = `일정 자동 추가 (${days[targetIdx]!.label}): ${title}${cost !== undefined ? ` · ${cost.toLocaleString("ko-KR")}원` : ""}`;
	return { set: { days }, summary, ...(alert ? { alert } : {}), ops: [{ spaceId: space.id, op: "planner_add", day: targetIdx + 1, title, ...(time ? { time } : {}), ...(place ? { place } : {}), ...(cost !== undefined ? { cost } : {}), confidence: 0.95, certainty: "confirmed", summary }] };
}

function buildComparePatch(data: Record<string, unknown>, signal: ConvergeSignal, fullText: string, spaceId: string): PatchPlan | null {
	if (!QUOTE_RE.test(fullText)) return null;
	const priceM = PRICE_RE.exec(fullText);
	if (!priceM) return null;
	const price = priceM[0].replace(/\s+/g, "");
	let name = cleanSubject(signal.subject ?? "").replace(PRICE_RE, "").replace(/\s*(?:견적서|견적\s*안내|견적|제안가|제안서|단가|quote|estimate|proposal)\s*/gi, " ").replace(/\s+/g, " ").trim();
	const fromName = signal.from ? signal.from.replace(/<[^>]*>/g, "").replace(/["']/g, "").trim() : "";
	if (!name && fromName) name = fromName;
	if (!name) name = firstLine(signal.text, 50).replace(PRICE_RE, "").trim() || "자동수집 후보";
	name = name.slice(0, 60);
	const note = [fromName && !name.includes(fromName) ? fromName : "", firstLine(signal.text, 100)].filter(Boolean).join(" · ").slice(0, 120);
	const options = Array.isArray(data.options) ? [...data.options] : [];
	options.push({ id: makeConvId("cv"), name, price, ...(note ? { note } : {}), picked: false, source: signal.key });
	const summary = `견적 후보 추가: ${name} (${price})`;
	return { set: { options }, summary, ops: [{ spaceId, op: "compare_add", name, price, ...(note ? { note } : {}), confidence: 0.95, certainty: "confirmed", summary }] };
}

function findMatchingTrackerIdx(items: readonly unknown[], sigText: string, topicToks: ReadonlySet<string>): number {
	const sigLower = sigText.toLowerCase();
	let best: { idx: number; score: number; open: boolean } | null = null;
	for (let i = 0; i < items.length; i++) {
		const it = items[i];
		if (!isObjRecord(it)) continue;
		const itemText = `${typeof it.text === "string" ? it.text : ""} ${typeof it.tag === "string" ? it.tag : ""}`.trim();
		if (!itemText) continue;
		const score = scoreItemMatch(itemText, sigText, sigLower, "tracker", topicToks);
		if (score < 1) continue;
		const open = it.done !== true && it.status !== "done";
		if (!best || score > best.score || (score === best.score && open && !best.open)) best = { idx: i, score, open };
	}
	return best ? best.idx : -1;
}

function buildTrackerPatch(data: Record<string, unknown>, signal: ConvergeSignal, fullText: string, space: SpaceSummary): PatchPlan | null {
	const items = Array.isArray(data.items) ? [...data.items] : [], topicToks = spaceTopicTokens(space);

	if (CANCEL_RE.test(fullText)) {
		const idx = findMatchingTrackerIdx(items, fullText, topicToks);
		if (idx < 0) return null;
		const prev = items[idx] as Record<string, unknown>, prevNote = typeof prev.note === "string" && prev.note.trim() ? prev.note.trim() : "";
		const note = prevNote ? (prevNote.includes("[취소됨]") ? prevNote : `${prevNote} · [취소됨]`) : "[취소됨]";
		items[idx] = { ...prev, done: true, status: "done", note };
		const title = String(prev.text || cleanSubject(signal.subject ?? "") || "항목").slice(0, 80);
		const summary = `일정 취소 반영: ${title}`;
		return { set: { items }, summary, alert: `일정 취소 감지: ${title}`, ops: [{ spaceId: space.id, op: "tracker_cancel", ...(typeof prev.id === "string" && prev.id ? { itemId: prev.id } : {}), match: title, confidence: 0.95, certainty: "confirmed", summary }] };
	}

	if (RESCHEDULE_RE.test(fullText)) {
		const newDue = parseRescheduledDate(fullText, signal.at);
		if (!newDue) return null;
		const idx = findMatchingTrackerIdx(items, fullText, topicToks);
		if (idx < 0) return null;
		const prev = items[idx] as Record<string, unknown>, prevDue = typeof prev.due === "string" ? prev.due : "";
		const prevNote = typeof prev.note === "string" && prev.note.trim() ? prev.note.trim() : "";
		const changeNote = prevDue && prevDue !== newDue ? `일정 변경(${prevDue}→${newDue})` : `일정 변경(${newDue})`;
		items[idx] = { ...prev, due: newDue, note: prevNote ? `${prevNote} · ${changeNote}` : changeNote };
		const title = String(prev.text || cleanSubject(signal.subject ?? "") || "항목").slice(0, 80);
		const summary = `일정 변경 반영: ${title} (${newDue})`;
		return { set: { items }, summary, alert: `일정 변경 감지: ${title} (${newDue})`, ops: [{ spaceId: space.id, op: "tracker_reschedule", ...(typeof prev.id === "string" && prev.id ? { itemId: prev.id } : {}), match: title, due: newDue, confidence: 0.95, certainty: "confirmed", summary }] };
	}

	if (!DEADLINE_RE.test(fullText)) return null;
	const due = parseDueDate(fullText, signal.at);
	if (!due) return null;
	const text = (cleanSubject(signal.subject ?? "") || firstClause(signal.text, 120) || "마감 일정 확인").slice(0, 120);
	items.push({ id: makeConvId("cv"), text, due, tag: "자동수집", done: false, status: "todo", source: signal.key });
	const summary = `마감 항목 추가: ${text} (${due})`;
	return { set: { items }, summary, ops: [{ spaceId: space.id, op: "tracker_add", text, due, tag: "자동수집", confidence: 0.95, certainty: "confirmed", summary }] };
}

function extractMetricValue(lines: readonly string[], label: string): { value: string; unit?: string } | null {
	const esc = escapeRe(label.trim());
	const pat = new RegExp(`(?:^|[\\s,;|(\\[])(${esc})(?:[ \\t:=→>-]{1,10}|(?:은|는|이|가|을|를)[ \\t:=→>-]{0,4})([+-]?(?:[$₩€£¥][ \\t]*)?\\d[\\d,.]*)(%|ms|req\\/s|rps|GB|MB|KB|초|건|명|억원|억|만원|만|천원|원)?(?:[ \\t]*(?:→|->)[ \\t]*([+-]?(?:[$₩€£¥][ \\t]*)?\\d[\\d,.]*)(%|ms|req\\/s|rps|GB|MB|KB|초|건|명|억원|억|만원|만|천원|원)?)?`, "i");
	for (const line of lines) {
		const m = pat.exec(line);
		if (!m) continue;
		const val = (m[4] ?? m[2] ?? "").replace(/\s+/g, "");
		if (!val) continue;
		return { value: val, unit: (m[5] ?? m[3])?.trim() || undefined };
	}
	return null;
}

function buildDashboardPatch(data: Record<string, unknown>, fullText: string, spaceId: string): PatchPlan | null {
	if (!Array.isArray(data.metrics) || !data.metrics.length) return null;
	const lines = fullText.split(/(?:[\r\n;|]|,(?!\d{3}\b))+/).map(l => l.trim()).filter(Boolean);
	const updatedDesc: string[] = [], ops: SemanticConvergeOp[] = [];
	let changed = false;
	const metrics = data.metrics.map(raw => {
		if (!isObjRecord(raw) || typeof raw.label !== "string" || raw.label.trim().length < 2) return raw;
		const found = extractMetricValue(lines, raw.label);
		if (!found) return raw;
		const oldVal = raw.value !== undefined && raw.value !== null ? String(raw.value) : undefined;
		changed = true;
		const desc = oldVal ? `${raw.label} ${oldVal} → ${found.value}` : `${raw.label} ${found.value}`;
		updatedDesc.push(desc);
		ops.push({ spaceId, op: "dashboard_metric", label: raw.label, value: found.value, ...(found.unit && !raw.unit ? { unit: found.unit } : {}), confidence: 0.95, certainty: "confirmed", summary: `지표 업데이트: ${desc}` });
		return { ...raw, ...(oldVal !== undefined ? { prev: oldVal } : {}), value: found.value, ...(found.unit && !raw.unit ? { unit: found.unit } : {}) };
	});
	return changed ? { set: { metrics }, summary: `지표 업데이트: ${updatedDesc.join(", ")}`, ops } : null;
}

function emitConvergeResult(opts: ConvergeSignalOptions, space: SpaceSummary, applied: { nextState: SpaceState; hit: ConvergeHit }, nowAt: string): void {
	if (opts.broadcast) {
		broadcastSpaceState(opts.broadcast, space.id, applied.nextState);
		opts.broadcast({ kind: "space_converged", id: space.id, title: space.title, summary: applied.hit.summary, ...(applied.hit.alert ? { alert: applied.hit.alert } : {}), ts: nowAt });
	}
	if (applied.hit.alert && opts.onAlert) {
		try { opts.onAlert(`[스페이스 · ${applied.hit.title}] ${applied.hit.alert}`, applied.hit); } catch (err) { void err; }
	}
}

const readSeenKeys = (data: Record<string, unknown>): string[] =>
	Array.isArray(data._convergedKeys) ? data._convergedKeys.filter((x): x is string => typeof x === "string") : [];

const readConvergeLog = (data: Record<string, unknown>): ConvergeLogEntry[] =>
	Array.isArray(data._convergeLog)
		? data._convergeLog.filter((x): x is ConvergeLogEntry => isObjRecord(x) && typeof x.at === "string" && typeof x.key === "string" && typeof x.summary === "string")
		: [];

const readPendingConverge = (data: Record<string, unknown>): PendingConvergeItem[] =>
	Array.isArray(data._pendingConverge)
		? data._pendingConverge.filter((x): x is PendingConvergeItem => isObjRecord(x) && typeof x.id === "string" && typeof x.sigKey === "string" && typeof x.summary === "string" && isObjRecord(x.op))
		: [];

function tryPrepareSync(
	dataDir: string, spaceId: string, set: Record<string, unknown>, prevData: Record<string, unknown>,
	nextData: Record<string, unknown>, authorKind: "human" | "agent", summary: string,
): PreparedSpaceOp | undefined {
	if (!readSpaceSharing(dataDir, spaceId)) return undefined;
	const cleanSet = stripInternalSpaceKeys(set);
	if (!Object.keys(cleanSet).length) return undefined;
	try { return prepareLocalStateChange(dataDir, { spaceId, patch: { set: cleanSet }, prevData, nextData, authorKind, summary }); } catch { return undefined; }
}

const fireSyncOp = (dataDir: string, prepared?: PreparedSpaceOp): void => {
	if (prepared) void deliverPreparedSpaceOp(dataDir, prepared).catch(err => { void err; });
};

function classifyOpLane(
	op: SemanticConvergeOp, trust: "owner" | "external", space?: { arch: ConvergeArch; data: Record<string, unknown> }, signalText?: string,
): { lane: "auto" } | { lane: "pending"; reason: PendingConvergeItem["reason"]; summary?: string; ambiguousCandidates?: string[] } {
	const target = space ? inspectOpTarget(space.arch, space.data, op, signalText) : undefined;
	if (target?.ambiguousCandidates?.length) {
		return { lane: "pending", reason: "ambiguous_target", summary: `어느 항목인지 확인 필요: ${target.ambiguousCandidates.join(" / ")}`, ambiguousCandidates: target.ambiguousCandidates };
	}
	if (op.certainty === "tentative") return { lane: "pending", reason: "tentative" };
	if (trust === "external") {
		if (op.op === "compare_remove" || op.op === "planner_cancel" || op.op === "tracker_cancel") return { lane: "pending", reason: "external_destructive" };
		return { lane: "pending", reason: op.confidence < 0.85 ? "medium_confidence" : "external_signal" };
	}
	if ((op.op === "planner_cancel" || op.op === "tracker_cancel") && target?.targetDone) return { lane: "pending", reason: "conflict" };
	if (op.op === "planner_budget" && target?.oldBudget && Math.abs(op.budget - target.oldBudget) / target.oldBudget >= 0.5) return { lane: "pending", reason: "conflict" };
	return op.confidence < 0.85 ? { lane: "pending", reason: "medium_confidence" } : { lane: "auto" };
}

type PendingSpec = { op: SemanticConvergeOp; reason: PendingConvergeItem["reason"]; summary?: string; ambiguousCandidates?: string[] };

function stagePendingSpecs(
	curPending: readonly PendingConvergeItem[], specs: readonly PendingSpec[],
	signal: ConvergeSignal, sigKey: string, nowAt: string,
): { bounded: PendingConvergeItem[]; staged: PendingConvergeItem[] } {
	const nextPending = [...curPending], staged: PendingConvergeItem[] = [];
	for (const spec of specs) {
		const sum = spec.summary || opSummary(spec.op);
		if (nextPending.some(p => p.sigKey === sigKey && p.op.op === spec.op.op && p.summary === sum)) continue;
		const item: PendingConvergeItem = {
			id: makeConvId("pnd"), at: nowAt, sigKey, sourceKind: signal.kind, ...(signal.from ? { from: signal.from } : {}),
			summary: sum, confidence: spec.op.confidence, certainty: spec.op.certainty, reason: spec.reason, op: spec.op,
			...(spec.ambiguousCandidates?.length ? { ambiguousCandidates: spec.ambiguousCandidates } : {}),
		};
		nextPending.push(item);
		staged.push(item);
	}
	return { bounded: nextPending.slice(-PENDING_CONVERGE_MAX), staged };
}

function emitPendingResult(
	opts: ConvergeSignalOptions, space: SpaceSummary, nextState: SpaceState, staged: readonly PendingConvergeItem[],
	pendingCount: number | undefined, pendingOut: ConvergeRunResult["pending"], nowAt: string, skipStateBroadcast = false,
): void {
	for (const item of staged) pendingOut.push({ spaceId: space.id, title: space.title, item });
	if (!opts.broadcast) return;
	if (!skipStateBroadcast) broadcastSpaceState(opts.broadcast, space.id, nextState);
	opts.broadcast({ kind: "space_converged", id: space.id, title: space.title, pending: true, pendingCount, summary: staged.map(s => s.summary).join(" · "), ts: nowAt });
}

export async function convergeSignalDetailed(opts: ConvergeSignalOptions): Promise<ConvergeRunResult> {
	const empty: ConvergeRunResult = { hits: [], pending: [], ledger: [], preferences: [] };
	const sigKey = String(opts.signal?.key ?? "").trim();
	const rawText = String(opts.signal?.text ?? "").trim();
	const rawSubject = String(opts.signal?.subject ?? "").trim();
	if (!sigKey || (!rawText && !rawSubject)) return empty;

	const fullText = [rawSubject, opts.signal.from?.trim() ?? "", rawText].filter(Boolean).join("\n");
	const semanticGateText = [rawSubject, rawText].filter(Boolean).join("\n");
	const fullLower = fullText.toLowerCase();
	const contextText = (opts.signal.contextMessages ?? []).slice(-5).map(m => m.text).filter(Boolean).join("\n");
	const needsContextLink = Boolean(contextText) && (ANAPHORA_RE.test(semanticGateText) || TIER1_AMENDMENT_CUE_RE.test(semanticGateText) || semanticGateText.length <= 40);
	const semanticText = needsContextLink ? `${semanticGateText}\n${contextText}` : semanticGateText;
	const semanticLower = needsContextLink ? `${fullLower}\n${contextText.toLowerCase()}` : fullLower;
	const tentativeSignal = isTentativeSignal(semanticGateText);
	const nowAt = opts.signal.at && !Number.isNaN(Date.parse(opts.signal.at)) ? opts.signal.at : new Date().toISOString();
	const trust: "owner" | "external" = opts.signal.trust ?? (opts.signal.speaker === "other" || opts.signal.kind === "mail" || opts.signal.kind === "watch" || (opts.signal.kind === "kakao" && opts.signal.speaker !== "owner") ? "external" : "owner");
	const hasAmendmentCue = Boolean(opts.callModel) && TIER1_AMENDMENT_CUE_RE.test(semanticGateText);

	const { spaces } = loadSpaces(opts.dataDir);
	const hits: ConvergeHit[] = [];
	const pending: ConvergeRunResult["pending"] = [];
	const ledger: AmbientLedgerCandidate[] = [];
	const preferences: AmbientPreferenceCandidate[] = [];
	type CandidateEntry = { space: SpaceSummary; arch: ConvergeArch; data: Record<string, unknown>; score: number; updatedAt: string };
	const topicCandidates: CandidateEntry[] = [];
	const fallbackCandidates: CandidateEntry[] = [];
	const tier1HitIds = new Set<string>();
	const tier1OpsBySpace = new Map<string, SemanticConvergeOp[]>();
	let alreadySeenInAnySpace = false;

	for (const space of spaces) {
		if (opts.signal.skipSpaceIds?.has(space.id)) continue;
		if (!canEditSpace(opts.dataDir, space.id)) continue;
		const previewState = getSpaceState(opts.dataDir, space.id);
		if (!previewState) continue;
		const arch = inferArch(space, previewState.data);
		if (!arch) continue;
		if (isCustomSchemaSpace(arch, previewState.data)) continue;
		if (readSeenKeys(previewState.data).includes(sigKey)) { alreadySeenInAnySpace = true; continue; }

		const tm = topicMatchScore(space, arch, fullLower, previewState.data);
		const runTier1 = !opts.signal.skipTier1 && !tentativeSignal && arch !== "research" && (arch === "dashboard" || tm.matched);
		let applied: { nextState: SpaceState; hit?: ConvergeHit; staged?: PendingConvergeItem[]; pendingCount?: number; preparedSync?: PreparedSpaceOp; ops: SemanticConvergeOp[] } | null = null;

		if (runTier1) {
			applied = await withSpaceLock(opts.dataDir, space.id, () => {
				if (!canEditSpace(opts.dataDir, space.id)) return null;
				const cur = getSpaceState(opts.dataDir, space.id);
				if (!cur) return null;
				const seenKeys = readSeenKeys(cur.data);
				if (seenKeys.includes(sigKey)) return null;
				let plan: PatchPlan | null = null;
				if (arch === "planner") plan = buildPlannerPatch(cur.data, opts.signal, fullText, space, Boolean(opts.callModel));
				else if (arch === "compare") plan = buildComparePatch(cur.data, opts.signal, fullText, space.id);
				else if (arch === "tracker") plan = buildTrackerPatch(cur.data, opts.signal, fullText, space);
				else if (arch === "dashboard") plan = buildDashboardPatch(cur.data, fullText, space.id);
				if (!plan) return null;
				const nextKeys = [...seenKeys, sigKey].slice(-CONVERGED_KEYS_MAX);
				const pendingSpecs: PendingSpec[] = [];
				for (const op of plan.ops) {
					const cls = classifyOpLane(op, trust, { arch, data: cur.data }, semanticText);
					if (cls.lane === "pending") pendingSpecs.push({ op, reason: cls.reason, summary: cls.summary, ambiguousCandidates: cls.ambiguousCandidates });
					else if (trust === "external") pendingSpecs.push({ op, reason: "external_signal" });
				}
				if (pendingSpecs.length) {
					const { bounded, staged } = stagePendingSpecs(readPendingConverge(cur.data), pendingSpecs, opts.signal, sigKey, nowAt);
					if (!staged.length) return null;
					const nextState = patchSpaceState(opts.dataDir, space.id, { set: { _convergedKeys: nextKeys, _pendingConverge: bounded }, actor: `converge:${opts.signal.kind}` });
					return { nextState, staged, pendingCount: bounded.length, ops: plan.ops };
				}
				const nextLog = [...readConvergeLog(cur.data), { at: nowAt, key: sigKey, summary: plan.summary }].slice(-CONVERGE_LOG_MAX);
				const setPatch = { ...plan.set, _convergedKeys: nextKeys, _convergeLog: nextLog };
				const nextState = patchSpaceState(opts.dataDir, space.id, { set: setPatch, actor: `converge:${opts.signal.kind}` });
				const preparedSync = tryPrepareSync(opts.dataDir, space.id, setPatch, cur.data, nextState.data, "agent", plan.summary);
				const hit: ConvergeHit = { spaceId: space.id, title: space.title, archetype: arch, summary: plan.summary, ...(plan.alert ? { alert: plan.alert } : {}) };
				return { nextState, hit, preparedSync, ops: plan.ops };
			});
		}

		if (applied) {
			fireSyncOp(opts.dataDir, applied.preparedSync);
			if (applied.hit) { emitConvergeResult(opts, space, { nextState: applied.nextState, hit: applied.hit }, nowAt); hits.push(applied.hit); }
			if (applied.staged?.length) emitPendingResult(opts, space, applied.nextState, applied.staged, applied.pendingCount, pending, nowAt);
			tier1HitIds.add(space.id);
			tier1OpsBySpace.set(space.id, applied.ops);
			if (!hasAmendmentCue) continue;
		}

		const curData = applied ? applied.nextState.data : previewState.data;
		const tmSem = needsContextLink ? topicMatchScore(space, arch, semanticLower, curData) : tm;
		const entry: CandidateEntry = { space, arch, data: curData, score: tmSem.score, updatedAt: space.stateUpdatedAt || space.updatedAt || "" };
		if (tmSem.semanticMatched || applied) topicCandidates.push(entry);
		fallbackCandidates.push(entry);
	}

	const hasCue = hasRealLifeCue(semanticGateText, needsContextLink ? contextText : undefined);
	if (opts.callModel && shouldRunSemanticConverge(semanticGateText, needsContextLink) && (topicCandidates.length > 0 || hasCue)) {
		topicCandidates.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
		let selected: CandidateEntry[] = topicCandidates.slice(0, 3);
		let shouldCall = selected.length > 0;
		if (!selected.length) {
			if (tier1HitIds.size > 0) {
				shouldCall = !alreadySeenInAnySpace && opts.signal.allowSpaceless !== false && hasCue && hasSecondaryAmbientCue(semanticGateText, rawText);
			} else {
				if (ANAPHORA_RE.test(semanticGateText) || (needsContextLink && hasCue)) {
					fallbackCandidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
					selected = fallbackCandidates.slice(0, 2);
				}
				shouldCall = selected.length > 0 || (!alreadySeenInAnySpace && opts.signal.allowSpaceless !== false);
			}
		}

		if (shouldCall) {
			const semCandidates: SemanticConvergeCandidate[] = selected.map(c => ({
				spaceId: c.space.id, title: c.space.title, ...(c.space.description ? { description: c.space.description } : {}), archetype: c.arch, data: c.data,
			}));
			const bundle = await extractAmbientBundle({ signal: opts.signal, candidates: semCandidates, callModel: opts.callModel, timeoutMs: opts.semanticTimeoutMs });
			ledger.push(...bundle.ledger);
			preferences.push(...bundle.preferences);

			const bySpace = new Map<string, SemanticConvergeOp[]>();
			for (const op of bundle.spaceOps) {
				const list = bySpace.get(op.spaceId);
				if (list) list.push(op); else bySpace.set(op.spaceId, [op]);
			}
			const selectedById = new Map(selected.map(c => [c.space.id, c]));

			for (const [spaceId, rawSpaceOps] of bySpace) {
				const target = selectedById.get(spaceId);
				if (!target) continue;
				const priorTier1 = tier1OpsBySpace.get(spaceId);
				const spaceOps = priorTier1 ? rawSpaceOps.filter(op => !isDuplicateSemanticOp(op, priorTier1)) : rawSpaceOps;
				if (!spaceOps.length) continue;
				const result = await withSpaceLock(opts.dataDir, spaceId, () => {
					if (!canEditSpace(opts.dataDir, spaceId)) return null;
					const cur = getSpaceState(opts.dataDir, spaceId);
					if (!cur) return null;
					const seenKeys = readSeenKeys(cur.data);
					if (seenKeys.includes(sigKey) && !tier1HitIds.has(spaceId)) return null;

					let workingData: Record<string, unknown> = { ...cur.data };
					const mergedSet: Record<string, unknown> = {}, summaries: string[] = [], alerts: string[] = [];
					const pendingSpecs: PendingSpec[] = [];
					for (const op of spaceOps) {
						const cls = classifyOpLane(op, trust, { arch: target.arch, data: workingData }, semanticText);
						if (cls.lane === "pending") { pendingSpecs.push({ op, reason: cls.reason, summary: cls.summary, ambiguousCandidates: cls.ambiguousCandidates }); continue; }
						const res = applySemanticOpToData(target.arch, workingData, op, sigKey, makeConvId);
						if (!res) continue;
						Object.assign(mergedSet, res.set);
						workingData = { ...workingData, ...res.set };
						summaries.push(res.summary);
						if (res.alert) alerts.push(res.alert);
					}

					const { bounded: boundedPending, staged } = stagePendingSpecs(readPendingConverge(cur.data), pendingSpecs, opts.signal, sigKey, nowAt);
					if (!summaries.length && !staged.length) return null;

					const nextKeys = seenKeys.includes(sigKey) ? seenKeys : [...seenKeys, sigKey].slice(-CONVERGED_KEYS_MAX);
					const setPatch: Record<string, unknown> = { ...mergedSet, _convergedKeys: nextKeys };
					const summary = summaries.join(" · "), alert = alerts.length ? alerts.join(" · ") : undefined;
					if (summaries.length) setPatch._convergeLog = [...readConvergeLog(cur.data), { at: nowAt, key: sigKey, summary }].slice(-CONVERGE_LOG_MAX);
					if (staged.length) setPatch._pendingConverge = boundedPending;

					const nextState = patchSpaceState(opts.dataDir, spaceId, { set: setPatch, actor: "converge:semantic" });
					const preparedSync = summaries.length ? tryPrepareSync(opts.dataDir, spaceId, setPatch, cur.data, nextState.data, "agent", summary) : undefined;
					const hit: ConvergeHit | undefined = summaries.length ? { spaceId: target.space.id, title: target.space.title, archetype: target.arch, summary, ...(alert ? { alert } : {}) } : undefined;
					return { nextState, hit, staged, pendingCount: boundedPending.length, preparedSync };
				});

				if (!result) continue;
				fireSyncOp(opts.dataDir, result.preparedSync);
				if (result.hit) { emitConvergeResult(opts, target.space, { nextState: result.nextState, hit: result.hit }, nowAt); hits.push(result.hit); }
				if (result.staged.length) emitPendingResult(opts, target.space, result.nextState, result.staged, result.pendingCount, pending, nowAt, Boolean(result.hit));
			}
		}
	}

	return { hits, pending, ledger, preferences };
}

export async function convergeSignalToSpaces(opts: ConvergeSignalOptions): Promise<ConvergeHit[]> {
	return (await convergeSignalDetailed(opts)).hits;
}

export async function convergeSignalSafely(opts: ConvergeSignalOptions & { log?: (msg: string) => void }): Promise<ConvergeHit[]> {
	try { return await convergeSignalToSpaces(opts); } catch (err) {
		opts.log?.(`space converge failed (${opts.signal?.kind ?? "signal"}:${opts.signal?.key ?? ""}): ${err instanceof Error ? err.message : String(err)}`);
		return [];
	}
}

function withTargetItemId(arch: ConvergeArch, data: Record<string, unknown>, op: SemanticConvergeOp, targetItemId?: string): SemanticConvergeOp {
	const norm = (v: unknown) => typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
	const t = norm(targetItemId);
	if (!t || !("match" in op)) return op;
	const low = t.toLowerCase();
	const raw: Record<string, unknown>[] = arch === "planner"
		? normalizePlannerDays(data).flatMap(d => d.items.filter(isObjRecord))
		: arch === "compare" && Array.isArray(data.options) ? data.options.filter(isObjRecord)
		: arch === "tracker" && Array.isArray(data.items) ? data.items.filter(isObjRecord) : [];
	const items = arch === "planner" ? [...raw.filter(it => it.cancelled !== true), ...raw.filter(it => it.cancelled === true)] : raw;
	const byId = items.find(it => typeof it.id === "string" && it.id.trim().toLowerCase() === low);
	if (byId) return { ...op, itemId: (byId.id as string).trim() };
	const labelOf = (it: Record<string, unknown>) => arch === "planner" ? (norm(it.title) || norm(it.label) || norm(it.place)) : arch === "compare" ? norm(it.name) : norm(it.text);
	const byTitle = items.find(it => { const lbl = labelOf(it).toLowerCase(); return lbl === low || lbl.slice(0, 48).trim() === low; });
	if (byTitle) return { ...op, ...(typeof byTitle.id === "string" && byTitle.id.trim() ? { itemId: byTitle.id.trim() } : { itemId: undefined }), match: labelOf(byTitle) };
	return { ...op, itemId: undefined, match: t };
}

export async function resolvePendingConverge(opts: {
	dataDir: string; spaceId: string; pendingId: string; action: "apply" | "dismiss"; actor: string; targetItemId?: string;
	broadcast?: (ev: unknown) => void; onAlert?: (text: string, hit: ConvergeHit) => void;
}): Promise<{ ok: true; action: "apply" | "dismiss"; state: SpaceState; canUndo: boolean; summary?: string; alert?: string }> {
	if (!canEditSpace(opts.dataDir, opts.spaceId)) throw new SpaceError("보기 전용 공유 스페이스예요", 403);
	const locked = await withSpaceLock(opts.dataDir, opts.spaceId, () => {
		if (!canEditSpace(opts.dataDir, opts.spaceId)) throw new SpaceError("보기 전용 공유 스페이스예요", 403);
		const detail = getSpace(opts.dataDir, opts.spaceId);
		if (!detail) throw new SpaceError("스페이스를 찾지 못했어요", 404);
		const cur = detail.state, list = readPendingConverge(cur.data), item = list.find(p => p.id === opts.pendingId);
		if (!item) throw new SpaceError("처리할 자동 반영 제안을 찾지 못했어요", 404);
		const nextPending = list.filter(p => p.id !== opts.pendingId);
		if (opts.action === "dismiss") {
			const nextState = patchSpaceState(opts.dataDir, opts.spaceId, { set: { _pendingConverge: nextPending }, actor: opts.actor });
			return { meta: detail.meta, nextState, canUndo: canUndoSpaceState(opts.dataDir, opts.spaceId) };
		}
		const arch = inferArch(detail.meta, cur.data);
		const opToApply = arch ? withTargetItemId(arch, cur.data, item.op, opts.targetItemId) : item.op;
		const res = arch ? applySemanticOpToData(arch, cur.data, opToApply, item.sigKey, makeConvId) : null;
		if (!arch || !res) throw new SpaceError("현재 스페이스 상태에서 제안을 적용할 수 없어요", 409);
		const nowIso = new Date().toISOString();
		const nextLog = [...readConvergeLog(cur.data), { at: nowIso, key: item.sigKey, summary: res.summary }].slice(-CONVERGE_LOG_MAX);
		const setPatch = { ...res.set, _pendingConverge: nextPending, _convergeLog: nextLog };
		const nextState = patchSpaceState(opts.dataDir, opts.spaceId, { set: setPatch, actor: opts.actor });
		const preparedSync = tryPrepareSync(opts.dataDir, opts.spaceId, setPatch, cur.data, nextState.data, "human", res.summary);
		const hit: ConvergeHit = { spaceId: detail.meta.id, title: detail.meta.title, archetype: arch, summary: res.summary, ...(res.alert ? { alert: res.alert } : {}) };
		return { meta: detail.meta, nextState, canUndo: true, summary: res.summary, alert: res.alert, hit, preparedSync, nowIso };
	});
	fireSyncOp(opts.dataDir, locked.preparedSync);
	if (opts.broadcast) {
		broadcastSpaceState(opts.broadcast, opts.spaceId, locked.nextState);
		if (opts.action === "apply" && locked.hit) {
			opts.broadcast({ kind: "space_converged", id: locked.meta.id, title: locked.meta.title, summary: locked.hit.summary, ...(locked.hit.alert ? { alert: locked.hit.alert } : {}), ts: locked.nowIso });
		}
	}
	if (opts.action === "apply" && locked.hit?.alert && opts.onAlert) {
		try { opts.onAlert(`[스페이스 · ${locked.hit.title}] ${locked.hit.alert}`, locked.hit); } catch (err) { void err; }
	}
	return { ok: true, action: opts.action, state: locked.nextState, canUndo: locked.canUndo, ...(locked.summary ? { summary: locked.summary } : {}), ...(locked.alert ? { alert: locked.alert } : {}) };
}
