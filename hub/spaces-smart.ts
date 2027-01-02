import { randomBytes } from "node:crypto";
import { preferenceSummaryForContext } from "./preference-graph.ts";
import type { SpaceArchetype } from "./spaces-archetypes.ts";
import type { GatherContextResult } from "./spaces-context.ts";

export type InferredSpaceArchetype = { archetype: SpaceArchetype; confidence: "high" | "medium" | "low"; reason: string; title: string };
type ContextMailLike = { key?: string; subject: string; from?: string; summary?: string; preview?: string; todo?: string | string[]; at?: string };
type ContextScheduleLike = { id?: string; name?: string; text: string; at?: string; paused?: boolean };
export type SpaceContextPacket =
	| (GatherContextResult & { dataDir?: string; mails?: ContextMailLike[]; schedules?: ContextScheduleLike[] })
	| { dataDir?: string; packet?: string; messages?: { role?: string; text: string; ts?: string }[]; ledgerItems?: { id?: string; what: string; due?: string; next?: string; state?: string }[]; relatedSpaces?: { id: string; title: string }[]; mails?: ContextMailLike[]; schedules?: ContextScheduleLike[] };
export type SmartSeedResult = { data: Record<string, unknown>; seededCount: number; needsEnrichment: boolean; seededFrom?: string[] };
export type SpaceHtmlRepairResult = { html: string; repairs: string[] };
export type SpaceItemAppendOp = { listKey?: string; item: Record<string, unknown> };
export type SpaceItemUpsertOp = { listKey?: string; id: string; fields: Record<string, unknown> };
export type SpaceItemRemoveOp = { listKey?: string; id: string };
export type SpaceItemToggleOp = { listKey?: string; id: string; field?: string };
export type SpaceItemPatchOps = { appendItem?: SpaceItemAppendOp; upsertItem?: SpaceItemUpsertOp; removeItem?: SpaceItemRemoveOp; toggleItem?: SpaceItemToggleOp };

const PROTO_BLOCK = new Set(["__proto__", "constructor", "prototype"]);
const URL_RE = /https?:\/\/[^\s<>"')\]}>]+/gi;
const MD_LINK_RE = /\[([^\]]{1,120})\]\((https?:\/\/[^\s)]+)\)/gi;
const BULLET_RE = /^(?:[-*•]|\d+[.)])\s+/;
const PRICE_RE = /(?:(?:\$|€|£|¥|₩)\s*\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?\s*(?:만\s*원|만원|천원|억원|억|원|엔|달러|USD|KRW)|\d+(?:\.\d+)?\s*(?:만\s*원|만원|천원|억원|억|원|엔|달러|USD|KRW))/i;
const SCORE_RE = /(\d+(?:\.\d+)?)\s*(?:점|\/\s*(?:5|10|100))/i;
const UNIT_PAT = "%|ms|s|초|건|명|억원|억|만원|만|천원|원|GB|MB|KB|req\\/s|rps";
const DELTA_METRIC_RE = new RegExp(`^([^:=\\n,;|]{1,36}?)\\s*[:=]?\\s*([+-]?[$₩€£¥]?\\d[\\d,.]*)\\s*(${UNIT_PAT})?\\s*(?:→|->)\\s*([+-]?[$₩€£¥]?\\d[\\d,.]*)\\s*(${UNIT_PAT})?(?:\\s*\\(([^)]{1,40})\\))?$`, "i");
const KV_METRIC_RE = new RegExp(`^([^:=\\n,;|]{1,36}?)\\s*[:=]\\s*([+-]?[$₩€£¥]?\\d[\\d,.]*)\\s*(${UNIT_PAT})?(?:\\s*\\(([^)]{1,40})\\))?$`, "i");
const SPOKEN_KO_CMP_RE = /[가-힣A-Za-z0-9][^\n,;.!?]{0,40}(?:이랑|랑|하고|와|과)\s+[가-힣A-Za-z0-9][^\n,;.!?]{0,40}\s+(?:둘\s*)?(?:중에서|중에|뭐가|어느\s*게|어떤\s*게|고민|골라|추천)/;
const SPOKEN_EN_CMP_RE = /\b(?:deciding\s+|choosing\s+|choose\s+|picking\s+|pick\s+|torn\s+)?between\s+[^\n,;.!?]{2,50}\s+and\s+[^\n,;.!?]{2,50}|\b[a-z0-9][^\n,;.!?]{1,40}\s+\bor\b\s+[a-z0-9][^\n,;.!?]{1,40}[,?\s]+which\b/i;
const ARCH_RULES: Record<SpaceArchetype, readonly [RegExp, number, string][]> = {
	compare: [[/\bvs\.?\b|\bversus\b|대비|비교표|비교\s*(?:해|분석|정리|보드)|후보\s*비교|장단점|pros\s*(?:and|&|\/)\s*cons|\bcompar(?:e|ison)\b|which\s+is\s+better/i, 6, "후보 비교/대조 의도가 감지되었어요"], [SPOKEN_KO_CMP_RE, 6, "후보 선택/비교 의도가 감지되었어요"], [SPOKEN_EN_CMP_RE, 6, "후보 선택/비교 의도가 감지되었어요"], [/후보|옵션|비교|견적|선택지|(?:숙소|호텔|리조트|제품|모델)\s*(?:골라|고르|추천)/i, 3, "비교/선택 키워드가 포함되어 있어요"]],
	deck: [[/피치\s*덱|슬라이드|발표\s*자료|발표용|프레젠테이션|키노트|\bpptx?\b|\bdeck\b|\bslides?\b|\bpitch\s*deck\b|\bpresentation\b|\bkeynote\b/i, 6, "발표/슬라이드 덱 의도가 감지되었어요"], [/발표|장표|스토리보드/i, 3, "발표 관련 키워드가 포함되어 있어요"]],
	report: [[/보고서|리포트|분석\s*보고|성과\s*보고|결과\s*보고|분기\s*보고|주간\s*보고|월간\s*보고|백서|제안서|기획서|\breport\b|\bwhitepaper\b|\bpostmortem\b|\bexecutive\s+summary\b/i, 6, "보고서/리포트 문서 의도가 감지되었어요"], [/\bbrief\b|\bmemo\b|문서\s*정리|인쇄용|요약\s*보고/i, 3, "문서 정리 키워드가 포함되어 있어요"]],
	planner: [[/\d+\s*박(?:\s*\d+\s*일)?|\d+\s*일차|\bday\s*\d+|여행\s*(?:계획|일정|코스)|일정표|계획표|타임테이블|시간표|플래너|스케줄|동선\s*(?:짜|잡아|정리)|맛집\s*코스|\bitinerary\b|\bplanner\b|\bschedule\b|\btimetable\b|\btrip\s+plan\b/i, 6, "일자별 일정/계획 의도가 감지되었어요"], [/여행|동선|코스|루트|출장\s*일정|\b\d{1,2}:\d{2}\b|(?:주말|담주|다음\s*주|휴가)[^\n]{0,20}(?:갈\s*건데|가려고|가는데|놀러)/i, 3, "시간/여행 키워드가 포함되어 있어요"]],
	dashboard: [[/대시보드|현황판|모니터링|\bkpi\b|\bdashboard\b|\bmetrics?\b|\bstatus\s*board\b|실시간\s*현황|지표\s*현황|성과\s*지표/i, 6, "지표/현황 대시보드 의도가 감지되었어요"], [/현황|가동률|응답\s*시간|에러율|트래픽/i, 3, "현황/지표 키워드가 포함되어 있어요"]],
	research: [[/리서치|링크\s*모음|자료\s*모음|참고\s*자료|논문\s*모음|북마크|조사\s*정리|레퍼런스|아카이브|노트\s*모음|자료\s*조사|\bresearch\b|\bbookmarks?\b|\breferences?\b|\breading\s*list\b/i, 6, "리서치/자료 수집 의도가 감지되었어요"], [/논문|링크|참고|아티클|\bpapers?\b|\blinks?\b|\bnotes?\b/i, 3, "자료/참고 키워드가 포함되어 있어요"]],
	tracker: [[/체크리스트|준비물|할\s*일|할일|투두|트래커|진행률|작업\s*목록|마감\s*관리|습관\s*(?:기록|만들기|관리|체크)|운동\s*(?:기록|루틴|체크|관리)|루틴(?:\s*관리)?|매일\s*체크|식단\s*(?:체크|관리|기록)|버킷리스트|\bchecklist\b|\btodo\b|\bto-do\b|\btracker\b|\bpacking\s*list\b|\btask\s*list\b|\bhabit\b|\broutine\b|\bdaily\s*check\b/i, 6, "체크리스트/할 일 관리 의도가 감지되었어요"], [/-\s*\[[ xX]\]|목록|챙길|준비|루틴|습관|체크(?!인)/i, 3, "항목 체크 패턴이 포함되어 있어요"]],
};

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const cleanUrl = (raw: string): string => raw.replace(/[.,;:!?)]+$/, "");
const colonTail = (text: string): string => { const idx = text.indexOf(":"); return idx < 2 || /^https?:/i.test(text.slice(0, idx + 1)) ? "" : text.slice(idx + 1).trim(); };
const KO_DIGITS: Record<string, number> = { 영: 0, 공: 0, 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 륙: 6, 칠: 7, 팔: 8, 구: 9 };
const KO_SMALL_UNITS: Record<string, number> = { 십: 10, 백: 100, 천: 1000 };
const parseKoreanNumeral = (raw: string): number | undefined => {
	const s = raw.replace(/[\s,]+/g, "");
	if (!s) return undefined;
	if (/^\d+(?:\.\d+)?$/.test(s)) { const n = Number(s); return Number.isFinite(n) && n >= 0 ? n : undefined; }
	let total = 0, cur = 0;
	for (const ch of s) { if (ch in KO_DIGITS) cur = cur * 10 + KO_DIGITS[ch]!; else if (ch in KO_SMALL_UNITS) { total += (cur || 1) * KO_SMALL_UNITS[ch]!; cur = 0; } else return undefined; }
	return total + cur;
};
const parseKrwAmount = (rawNum: string, unitRaw?: string): number | undefined => {
	const n = parseKoreanNumeral(rawNum);
	if (n === undefined || !Number.isFinite(n) || n < 0) return undefined;
	const u = (unitRaw ?? "").replace(/\s+/g, "");
	return Math.round(u === "억" || u === "억원" ? n * 100_000_000 : u === "만" || u === "만원" ? n * 10_000 : u === "천원" || u === "천" ? n * 1_000 : n);
};
const extractBudgetKrw = (prompt: string): number | undefined => {
	const byLabel = /예산(?:은|을|이|도)?\s*[:=]?\s*(?:(\d{1,3}(?:,\d{3})*|\d+(?:\.\d+)?)\s*(억\s*원|억원|억|만\s*원|만원|만|천\s*원|천원|원)?|([일이삼사오육칠팔구십백천]+)\s*(억\s*원|억원|억|만\s*원|만원|만|천\s*원|천원|원))/i.exec(prompt);
	if (byLabel) return parseKrwAmount(byLabel[1] ?? byLabel[3]!, byLabel[2] ?? byLabel[4]);
	const byCap = /(?:(\d{1,3}(?:,\d{3})*|\d+(?:\.\d+)?)|([일이삼사오육칠팔구십백천]+))\s*(억\s*원|억원|억|만\s*원|만원|만|천\s*원|천원|원)\s*(?:안쪽|이내|이하|선에서|정도|미만|까지|안으로|내로)/i.exec(prompt);
	return byCap ? parseKrwAmount(byCap[1] ?? byCap[2]!, byCap[3]) : undefined;
};
const NATURAL_CRITERIA_RULES: readonly [RegExp, string][] = [
	[/전기세|소비\s*전력|전력\s*효율|에너지\s*효율|절전|전성비|energy|power\s+efficiency/i, "전기세/전력효율"], [/조용|저소음|소음|시끄럽|quiet|silent|noise/i, "저소음/소음"],
	[/가볍|가벼|무게|경량|휴대성?|lightweight|\bweight\b|portab/i, "무게/휴대성"], [/배터리|오래\s*가|사용\s*시간|충전|battery/i, "배터리"],
	[/가성비|저렴|싸고|싼\s*거|가격|예산|비용|\bprice\b|\bcost\b|\bbudget\b|cheap/i, "가격/가성비"], [/냉방|시원|제습|바람|청정|cooling/i, "냉방 성능"],
	[/성능|빠르|빠른|속도|스펙|performance|\bfast\b|\bspeed\b/i, "성능"], [/화면|디스플레이|화질|해상도|주사율|display|\bscreen\b/i, "화면/화질"],
	[/카메라|사진|영상|camera/i, "카메라"], [/디자인|예쁘|예쁜|외관|마감|design/i, "디자인"], [/A\/S|\bAS\b|보증|수리|내구성|튼튼|warranty|durab/i, "A/S·내구성"],
	[/위치|접근성|교통|역세권|주차|location/i, "위치/접근성"], [/키보드|타건|발열|포트|확장성|keyboard|thermal/i, "사용성/발열"], [/연비|유지비|트렁크|승차감|mileage|comfort/i, "연비/승차감"],
];
const extractNaturalCriteria = (prompt: string): string[] => NATURAL_CRITERIA_RULES.filter(([re]) => re.test(prompt)).map(([, label]) => label).slice(0, 6);
const extractSpokenCompareSegments = (text: string): string[] => {
	for (const piv of text.matchAll(/\s+(?:둘\s*)?(?:중에서|중에|뭐가|어느\s*게|어떤\s*게|고민|골라|추천)/g)) {
		const head = text.slice(0, piv.index ?? 0).trim().replace(/^.*?(?:[가-힣]+(?:는데|건데|은데|인데|해서|라서|니까|려고|싶어|거든)|[,:;?!])\s+/, "").trim();
		const hasMain = /(?:이랑|랑|하고)\s+/.test(head);
		if (!hasMain && !/(?:와|과)\s+/.test(head)) continue;
		const parts = head.split(hasMain ? /(?:이랑|랑|하고)\s+|,\s*/ : /(?:와|과)\s+|,\s*/).map(s => s.trim()).filter(Boolean);
		if (parts.length >= 2) return parts;
	}
	const bet = /\bbetween\s+([^\n,;.!?]{1,50}?)\s+and\s+([^\n,;.!?]{1,50}?)(?:\s+(?:for|with|based\s+on|which|to|in|on|about)\b|[,.!?]|$)/i.exec(text);
	if (bet) return [bet[1]!.trim(), bet[2]!.trim()].filter(Boolean);
	const orM = /(?:^|[:\-,.]\s*|(?:buy|get|pick|choose|use|prefer)\s+)([A-Za-z0-9가-힣][A-Za-z0-9가-힣\s\-+]{0,36}?)\s+\bor\b\s+([A-Za-z0-9가-힣][A-Za-z0-9가-힣\s\-+]{0,36}?)(?:[,?\s]+(?:which|what)\b|\s+is\s+better)/i.exec(text);
	return orM ? [orM[1]!.trim(), orM[2]!.trim()].filter(Boolean) : [];
};
const inferTone = (text: string): "ok" | "warn" | "err" | undefined =>
	/경고|장애|오류|실패|다운|\berr(?:or)?\b|\bdown\b|\bcritical\b/i.test(text) ? "err"
		: /주의|지연|경계|\bwarn(?:ing)?\b|\bslow\b/i.test(text) ? "warn"
		: /정상|안정|양호|\bok\b|\bhealthy\b|\bup\b/i.test(text) ? "ok" : undefined;

export function extractCleanTitle(prompt: string): string {
	const raw = String(prompt ?? "").trim();
	if (!raw) return "새 스페이스";
	let line = (raw.split(/\r?\n/).find(l => l.trim().length > 0) ?? raw).trim().replace(/^#{1,6}\s+/, "").replace(/^[-*•]\s+/, "");
	// 다문장 분리: 첫 문장만 추출 (단 URL이나 소수점 제외)
	const sentenceSplit = line.split(/(?<=[가-힣a-zA-Z0-9])[.!?]\s+/);
	if (sentenceSplit.length > 1 && sentenceSplit[0]!.trim().length >= 2) line = sentenceSplit[0]!.trim();
	const ci = line.indexOf(":");
	if (ci >= 2 && !/^https?:/i.test(line.slice(0, ci + 1)) && !/\d{1,2}:\d{2}/.test(line.slice(Math.max(0, ci - 2), ci + 3))) {
		const head = line.slice(0, ci).trim(), tail = line.slice(ci + 1).trim();
		if (head.length >= 2 && head.length <= 42 && (tail.includes(",") || tail.includes("http") || tail.length >= 8)) line = head;
	}
	line = line
		.replace(/^(?:please\s+)?(?:create|build|make|generate)\s+(?:me\s+)?(?:a\s+|an\s+|new\s+)?(?:dotz\s+)?(?:space\s+)?(?:for\s+|about\s+|of\s+)?/i, "")
		.replace(/^(?:새\s*)?스페이스(?:를|을|로)?\s*(?:하나\s*)?(?:만들어\s*줘요?|만들자|만들기)?\s*[:\-]?\s*/, "");
	for (let i = 0; i < 4; i++) {
		const next = line
			.replace(/\s*(?:를|을|으로|로)?\s*(?:스페이스(?:로|를|을)?\s*)?(?:하나\s*)?(?:만들어\s*주세요|만들어\s*줘요?|만들어주세요|만들어줘요?|만들어\s*봐줘요?|만들어\s*보자|만들자|만들래|만들고\s*싶어|만들어|작성해\s*주세요|작성해\s*줘요?|작성해주세요|작성해줘요?|정리해\s*주세요|정리해\s*줘요?|정리해주세요|정리해줘요?|정리해야함|표기해야함|생성해\s*주세요|생성해\s*줘요?|생성해줘요?|짜\s*주세요|짜\s*줘요?|짜주세요|짜줘요?|짜자|구성해\s*주세요|구성해\s*줘요?|구성해줘요?|보여\s*줘요?|보여줘요?|해\s*주세요|해\s*줘요?|해주세요|해줘요?|해야함|해야해|할거임|하자|부탁드립니다|부탁해요?)\s*[.!?~]*$/, "")
			.replace(/\s*(?:for\s+me|please)\s*[.!?~]*$/i, "")
			.replace(/\s+(?:스페이스로|스페이스|하나)\s*$/, "")
			.trim();
		if (next === line) break;
		line = next;
	}
	const noUrls = line.replace(URL_RE, "").replace(/\s+/g, " ").trim();
	if (noUrls.length >= 2) line = noUrls;
	// 구어체 긴 문장은 핵심 절로 압축 (영문 비교문 등 구조화 제목은 유지)
	if (line.length > 26 && /[가-힣]/.test(line) && !/\bvs\.?\b/i.test(line)) {
		const shortClause = line.split(/\s*(?:,|골라야|해야|표기해야|정리해야|다\s+표기|이런것|이런거)/)[0]?.trim();
		if (shortClause && shortClause.length >= 2) line = shortClause;
	}
	line = line.replace(/^[\s:;,.\-•*#]+|[\s:;,.\-!?~]+$/g, "").replace(/\s+/g, " ").trim();
	if (line) return line.length > 36 && /[가-힣]/.test(line) ? line.slice(0, 24).trim() : line.slice(0, 60);
	const firstUrl = raw.match(URL_RE)?.[0];
	if (firstUrl) { try { return new URL(cleanUrl(firstUrl)).hostname.replace(/^www\./, "").slice(0, 60); } catch (err) { void err; } }
	return "새 스페이스";
}
export function inferSpaceArchetype(prompt: string, contextText?: string): InferredSpaceArchetype {
	const p = String(prompt ?? "").trim(), ctx = String(contextText ?? "").trim();
	const scores: Record<SpaceArchetype, number> = { tracker: 0, planner: 0, compare: 0, research: 0, dashboard: 0, report: 0, deck: 0 };
	const reasons: Partial<Record<SpaceArchetype, string>> = {};
	for (const arch of Object.keys(ARCH_RULES) as SpaceArchetype[]) {
		for (const [re, weight, reason] of ARCH_RULES[arch]) {
			if (re.test(p)) { scores[arch] += weight; if (!reasons[arch]) reasons[arch] = reason; }
			else if (ctx && re.test(ctx)) { scores[arch] += Math.max(1, Math.floor(weight / 3)); if (!reasons[arch]) reasons[arch] = reason; }
		}
	}
	const urls = p.match(URL_RE) ?? [];
	if (urls.length >= 2) { scores.research += 6; reasons.research ||= "여러 참고 URL 링크가 포함되어 있어요"; }
	else if (urls.length === 1) { scores.research += 4; reasons.research ||= "참고 URL 링크가 포함되어 있어요"; }
	const metricHits = p.split(/(?:[\n;|]|,(?!\d{3}\b))+/).map(s => s.trim()).filter(s => DELTA_METRIC_RE.test(s) || KV_METRIC_RE.test(s)).length;
	if (metricHits >= 2 || /(?:→|->)\s*[+-]?[$₩€£¥]?\d/.test(p)) { scores.dashboard += 4; reasons.dashboard ||= "수치 지표/변화 데이터가 포함되어 있어요"; }
	if (/^##\s+/m.test(p) && scores.deck === 0) { scores.report += 3; reasons.report ||= "문서 섹션 구조가 포함되어 있어요"; }
	const ranked = (Object.entries(scores) as [SpaceArchetype, number][]).sort((a, b) => b[1] - a[1]);
	const [bestArch, bestScore] = ranked[0]!;
	const title = extractCleanTitle(p);
	if (bestScore <= 0) return { archetype: "tracker", confidence: "low", reason: "기본 체크리스트/트래커로 분류했어요", title };
	const confidence: "high" | "medium" | "low" = bestScore >= 5 && bestScore - (ranked[1]?.[1] ?? 0) >= 2 ? "high" : bestScore >= 3 ? "medium" : "low";
	return { archetype: bestArch, confidence, reason: reasons[bestArch] ?? "키워드 패턴으로 분류했어요", title };
}

type CollectedContext = { ledger: { what: string; due?: string; next?: string }[]; conv: string[]; urls: { url: string; line: string }[]; mail: { subject: string; from?: string; text: string; at?: string }[]; schedules: { text: string; at?: string }[] };
const withSources = (res: SmartSeedResult, src: Set<string>): SmartSeedResult => (src.size ? { ...res, seededFrom: [...src] } : res);
const TRAVEL_PROMPT_RE = /여행|출장|숙소|호텔|항공|투어|관광|\btrip\b|\btravel\b|\bitinerary\b|\bflight\b|\bhotel\b|\bvacation\b/i;
const BUDGET_TIER_DEFAULTS: readonly [string, number][] = [["알뜰 여행 예산대", 400_000], ["실속 여행 예산대", 1_000_000], ["여유 여행 예산대", 2_000_000], ["프리미엄 여행 예산대", 3_500_000]];

function collectContextLines(context?: SpaceContextPacket): CollectedContext {
	const ledger: CollectedContext["ledger"] = [], conv: string[] = [], urls: CollectedContext["urls"] = [], mail: CollectedContext["mail"] = [], schedules: CollectedContext["schedules"] = [];
	const pushUrls = (line: string) => { for (const m of line.matchAll(URL_RE)) urls.push({ url: cleanUrl(m[0]), line }); };
	if (!context) return { ledger, conv, urls, mail, schedules };
	if ("ledgerItems" in context && Array.isArray(context.ledgerItems))
		for (const x of context.ledgerItems) if (x && (!x.state || x.state === "open") && x.what?.trim()) ledger.push({ what: x.what.trim(), due: x.due?.trim() || undefined, next: x.next?.trim() || undefined });
	if ("messages" in context && Array.isArray(context.messages))
		for (const m of context.messages) if (m?.text?.trim()) { conv.push(m.text.trim()); pushUrls(m.text.trim()); }
	if ("mails" in context && Array.isArray(context.mails)) {
		for (const m of context.mails) {
			if (!m?.subject?.trim()) continue;
			const todo = Array.isArray(m.todo) ? m.todo.filter(Boolean).join("; ") : (m.todo ?? "");
			const text = [m.summary, m.preview, todo ? `[할일: ${todo}]` : ""].filter(s => typeof s === "string" && s.trim()).join(" ").trim() || m.subject.trim();
			mail.push({ subject: m.subject.trim(), ...(m.from?.trim() ? { from: m.from.trim() } : {}), text, ...(m.at?.trim() ? { at: m.at.trim() } : {}) });
			pushUrls(`${m.subject} ${text}`);
		}
	}
	if ("schedules" in context && Array.isArray(context.schedules)) {
		for (const s of context.schedules) {
			if (!s || s.paused || !s.text?.trim()) continue;
			const txt = s.name?.trim() && !s.text.includes(s.name.trim()) ? `${s.name.trim()}: ${s.text.trim()}` : s.text.trim();
			schedules.push({ text: txt, ...(s.at?.trim() ? { at: s.at.trim() } : {}) }); pushUrls(txt);
		}
	}
	if (typeof context.packet === "string" && context.packet) {
		let sec = "";
		for (const line of context.packet.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
			if (line.startsWith("[") && line.endsWith("]")) { sec = line; continue; }
			pushUrls(line);
			if (sec === "[Open Ledger]" && ledger.length < 12) {
				const m = /^-\s*(?:\[(\d{4}-\d{2}-\d{2})\]\s*)?(.+?)(?:\s*\(다음:\s*(.+?)\))?$/.exec(line);
				if (m?.[2] && !ledger.some(x => x.what === m[2]!.trim())) ledger.push({ what: m[2].trim(), due: m[1], next: m[3]?.trim() });
			} else if (sec === "[Conversation]" && conv.length < 12) {
				const cleaned = line.replace(/^-\s*\[[^\]]+\]\s*/, "").trim();
				if (cleaned && !conv.includes(cleaned)) conv.push(cleaned);
			} else if (sec === "[Related Mail]" && mail.length < 10) {
				const body = line.replace(/^-\s*/, ""), dm = /^\[(\d{4}-\d{2}-\d{2}|mail:[^\]]+)\]\s*/.exec(body);
				const at = dm?.[1] && /^\d{4}-\d{2}-\d{2}$/.test(dm[1]) ? dm[1] : undefined, rest = dm ? body.slice(dm[0].length) : body;
				const sep = rest.indexOf(" — "), head = (sep >= 0 ? rest.slice(0, sep) : rest).trim(), tail = sep >= 0 ? rest.slice(sep + 3).trim() : "";
				const fm = /^(.+?)\s+\(([^()]{2,60})\)$/.exec(head), subject = (fm ? fm[1]! : head).trim(), from = fm ? fm[2]!.trim() : undefined;
				if (subject && !mail.some(x => x.subject === subject)) mail.push({ subject, ...(from ? { from } : {}), text: tail || subject, ...(at ? { at } : {}) });
			} else if (sec === "[Upcoming Schedules]" && schedules.length < 10) {
				const m = /^-\s*(?:\[([^\]]{4,25})\]\s*)?(.+)$/.exec(line);
				if (m?.[2] && !schedules.some(x => x.text === m[2]!.trim())) schedules.push({ text: m[2].trim(), ...(m[1] ? { at: m[1].trim() } : {}) });
			}
		}
	}
	return { ledger, conv, urls, mail, schedules };
}

function readPreferenceLines(prompt: string, context?: SpaceContextPacket): string[] {
	const rawLines: string[] = [];
	let hadPacketPrefs = false;
	if (context && typeof context.packet === "string" && context.packet) {
		let inPrefs = false;
		for (const line of context.packet.split(/\r?\n/).map(l => l.trim())) {
			if (line.startsWith("[") && line.endsWith("]")) { inPrefs = line === "[Owner Preferences]"; if (inPrefs) hadPacketPrefs = true; continue; }
			if (inPrefs && line) rawLines.push(line);
		}
	}
	if (!hadPacketPrefs && context && "dataDir" in context && typeof context.dataDir === "string" && context.dataDir) {
		const summary = preferenceSummaryForContext(context.dataDir, prompt, 400);
		if (summary) rawLines.push(...summary.split(/\r?\n/));
	}
	return rawLines;
}

function extractPreferenceCriteria(prompt: string, context?: SpaceContextPacket): string[] {
	const out: string[] = [], seen = new Set<string>();
	for (const line of readPreferenceLines(prompt, context)) {
		const m = /^-\s*\[([^\]]+)\]\s*(.+)$/.exec(line.trim());
		if (!m || (m[1]!.trim() !== "비교 기준" && m[1]!.trim() !== "결정 습관")) continue;
		const cleaned = m[2]!.replace(/\s*\(고정\)\s*$/, "").replace(/^(?:선호\s*후보\s*기준|선호\s*가격대|선호\s*선택)\s*[:：]\s*/, "").trim();
		for (const part of cleaned.split(/[,/]+/).map(s => s.trim()).filter(Boolean)) {
			const token = part.slice(0, 28), key = token.toLowerCase();
			if (!token || seen.has(key)) continue;
			seen.add(key); out.push(token);
			if (out.length >= 4) return out;
		}
	}
	return out;
}

function inferTravelBudgetFromPrefs(prompt: string, context?: SpaceContextPacket): number | undefined {
	if (!TRAVEL_PROMPT_RE.test(prompt)) return undefined;
	const text = readPreferenceLines(prompt, context).join("\n");
	return BUDGET_TIER_DEFAULTS.find(([label]) => text.includes(label))?.[1];
}

function seedCompare(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const src = new Set<string>(), ctx = collectContextLines(context);
	let body = prompt.trim(), criteria: string[] = [];
	const critM = /(?:기준|criteria)\s*[:=]\s*([^\n]+)/i.exec(body);
	if (critM) { criteria = critM[1]!.split(/[,/|·]+/).map(s => s.trim()).filter(Boolean).slice(0, 8); body = body.replace(critM[0], "").trim(); src.add("prompt"); }
	const parseSegs = (text: string): string[] => {
		const cleaned = text.replace(/^[^:\n]{2,30}:\s*/, "");
		if (/(?:\bvs\.?\b|\bversus\b|대비)/i.test(cleaned)) return cleaned.split(/\s*(?:\bvs\.?\b|\bversus\b|대비)\s*/i).map(s => s.trim()).filter(Boolean);
		const spoken = extractSpokenCompareSegments(text);
		if (spoken.length >= 2) return spoken;
		const bullets = text.split(/\r?\n/).map(l => l.trim()).filter(l => BULLET_RE.test(l)).map(l => l.replace(BULLET_RE, "").trim());
		if (bullets.length >= 2) return bullets;
		const tail = colonTail(text);
		return tail ? tail.split(/(?:[/|]|,(?!\d{3}\b))+/).map(s => s.trim()).filter(Boolean) : [];
	};
	let segments = parseSegs(body);
	if (segments.length >= 2) src.add("prompt");
	else { for (const line of ctx.conv) { const found = parseSegs(line); if (found.length >= 2) { segments = found; src.add("conversation"); break; } } }
	const seen = new Set<string>(), options: Record<string, unknown>[] = [];
	const pushOption = (seg: string, fallbackNote?: string): boolean => {
		let work = seg.replace(/\s*(?:비교표|비교\s*분석|비교\s*정리|비교해\s*줘요?|비교해줘|비교|추천해\s*줘요?|추천|만들어\s*줘요?|만들어줘|정리해\s*줘요?|정리해줘|중에.*$)\s*[.!?~]*$/i, "").trim();
		const priceM = PRICE_RE.exec(work), price = priceM ? priceM[0].replace(/\s+/g, "") : undefined;
		if (priceM) work = work.replace(priceM[0], " ");
		const scoreM = SCORE_RE.exec(work), score = scoreM ? Number(scoreM[1]) : undefined;
		if (scoreM) work = work.replace(scoreM[0], " ");
		const parenM = /\(([^()]{2,80})\)/.exec(work), note = parenM ? parenM[1]!.trim() : fallbackNote;
		if (parenM) work = work.replace(parenM[0], " ");
		const name = work.replace(/^[-*•\s]+|[-*•:;,.\s]+$/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
		if (!name || seen.has(name.toLowerCase()) || options.length >= 12) return false;
		seen.add(name.toLowerCase());
		options.push({ id: `opt-${options.length + 1}`, name, ...(price ? { price } : {}), ...(score !== undefined && Number.isFinite(score) ? { score } : {}), ...(note ? { note } : {}), picked: false });
		return true;
	};
	for (const seg of segments) pushOption(seg);
	if (ctx.mail.length && (options.length < 2 || options.some(o => !o.price))) {
		for (const opt of options) {
			if (opt.price) continue;
			const target = String(opt.name).toLowerCase();
			for (const m of ctx.mail) {
				const combined = `${m.subject} ${m.text}`;
				if (!combined.toLowerCase().includes(target)) continue;
				const pm = PRICE_RE.exec(combined.split(/(?:[\n;|]|,(?!\d{3}\b))+/).find(s => s.toLowerCase().includes(target) && PRICE_RE.test(s)) ?? combined);
				if (pm) { opt.price = pm[0].replace(/\s+/g, ""); if (!opt.note && m.text) opt.note = m.text.slice(0, 80); src.add("mail"); break; }
			}
		}
		if (options.length < 2) {
			for (const m of ctx.mail) {
				const combined = `${m.subject} ${m.text}`;
				if (!PRICE_RE.test(combined)) continue;
				const parts = m.text.split(/(?:[\n;|]|,(?!\d{3}\b))+/).map(s => s.trim()).filter(s => PRICE_RE.test(s));
				if (parts.length >= 2) { for (const part of parts) if (pushOption(part)) src.add("mail"); continue; }
				const pm = PRICE_RE.exec(combined)!;
				const cleanSubj = m.subject.replace(/^(?:re|fwd?)\s*:\s*/i, "").replace(PRICE_RE, " ").replace(/(?:\s*(?:견적서|견적|안내|회신|송부|제안서|가격표|quote|estimate|proposal))+\s*$/i, "").trim();
				const candName = (cleanSubj || m.from || m.subject).slice(0, 60);
				const note = m.text !== m.subject ? m.text.replace(pm[0], "").replace(/^[\s:,\-—]+|[\s:,\-—]+$/g, "").slice(0, 80) : undefined;
				if (candName && !seen.has(candName.toLowerCase()) && options.length < 12) {
					seen.add(candName.toLowerCase());
					options.push({ id: `opt-${options.length + 1}`, name: candName, price: pm[0].replace(/\s+/g, ""), ...(note ? { note } : {}), picked: false });
					src.add("mail");
				}
			}
		}
	}
	if (!criteria.length) {
		const natural = extractNaturalCriteria(prompt);
		if (natural.length) src.add("prompt");
		const learned = extractPreferenceCriteria(prompt, context);
		if (learned.length) src.add("preferences");
		const defaults = options.length
			? (/노트북|맥북|씽크패드|그램|폰|아이폰|갤럭시|태블릿|모니터|키보드|laptop|phone|pc/i.test(prompt) ? ["가격", "성능", "휴대성", "배터리"]
				: /호텔|숙소|리조트|에어비앤비|항공|hotel|flight|stay/i.test(prompt) ? ["가격", "위치", "후기", "편의시설"]
				: /요금제|플랜|서비스|툴|도구|클라우드|모델|saas|plan|tool|api/i.test(prompt) ? ["가격", "핵심 기능", "확장성", "지원"]
				: ["가격", "장점", "단점", "종합 평가"])
			: [];
		const merged: string[] = [];
		for (const item of [...natural, ...learned, ...defaults]) {
			const low = item.toLowerCase();
			if (!merged.some(m => m.toLowerCase() === low || m.toLowerCase().includes(low) || low.includes(m.toLowerCase())) && merged.length < 6) merged.push(item);
		}
		criteria = merged;
	}
	const hasDetails = options.some(o => Boolean(o.price || o.note || o.score !== undefined));
	return withSources({ data: { options, ...(criteria.length ? { criteria } : {}) }, seededCount: options.length, needsEnrichment: options.length < 2 || !hasDetails }, src);
}
function parsePlanItem(raw: string, id: string): Record<string, unknown> | null {
	let work = raw.replace(BULLET_RE, "").trim(), time = "";
	if (!work) return null;
	const hm = /\b(\d{1,2}:\d{2})\b/.exec(work), kr = !hm ? /(오전|오후)\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분)?/.exec(work) : null;
	if (hm) { time = hm[1]!.padStart(5, "0"); work = work.replace(hm[0], " "); }
	else if (kr) {
		const h = Number(kr[2]) + (kr[1] === "오후" && Number(kr[2]) < 12 ? 12 : kr[1] === "오전" && Number(kr[2]) === 12 ? -12 : 0);
		time = `${String(h).padStart(2, "0")}:${String(Number(kr[3] ?? 0)).padStart(2, "0")}`; work = work.replace(kr[0], " ");
	}
	const costM = /(?:(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)|([일이삼사오육칠팔구십백천]+))\s*(만\s*원|만원|만(?=$|[\s,;/·)])|천\s*원|천원|억\s*원|억원|억|원)/.exec(work), cost = costM ? parseKrwAmount(costM[1] ?? costM[2]!, costM[3]) : undefined;
	if (costM) work = work.replace(costM[0], " ");
	const atM = /(?:^|\s)@([^\s,()@]{2,32})/.exec(work) ?? /\(([^()]{2,36})\)/.exec(work);
	const rawPlace = atM ? atM[1]!.trim() : undefined;
	const place = rawPlace && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(rawPlace) && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(rawPlace) ? rawPlace : undefined;
	if (atM && place) work = work.replace(atM[0], " ");
	const title = work.replace(/^[\s:;,.\-]+|[\s:;,.\-]+$/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
	return title ? { id, time, title, ...(place ? { place } : {}), ...(cost !== undefined ? { cost } : {}), done: false } : null;
}
function extractSpokenPlannerHints(prompt: string): string[] {
	const cleaned = prompt
		.replace(/예산(?:은|을|이|도)?\s*[:=]?\s*(?:\d[\d,.]*|[일이삼사오육칠팔구십백천]+)\s*(?:억\s*원|억원|억|만\s*원|만원|만|천\s*원|천원|원)?(?:\s*(?:안쪽|이내|이하|선에서|정도|미만|까지|안으로|내로)(?:으로|로)?)?/gi, " ")
		.replace(/\s+/g, " ").trim();
	const focusM = /(?:(?:갈\s*건데|가는데|가려고|가서|에서)\s+|^\s*)([^\n?!.]{3,90}?)\s*(?:위주로|중심으로|위주|가고\s*싶|가보고\s*싶|먹고\s*싶|들르고\s*싶|보러|코스(?:\s|$))/.exec(cleaned);
	if (!focusM) return [];
	let span = focusM[1]!.replace(/^.*?(?:[가-힣]+(?:는데|건데|은데|인데|해서|라서|니까|려고)|[,:;])\s+/, "").trim();
	span = span.replace(/^(?:(?:담주|다음\s*주|이번\s*주말|주말|휴가)(?:에|로)?\s+)?(?:[가-힣]{2,10}(?:도|시|군)?\s+)?\d+\s*박(?:\s*\d+\s*일)?\s*/, "").trim();
	if (!span) return [];
	const hasMain = /(?:이랑|랑|하고)\s+/.test(span);
	return span.split(hasMain ? /(?:이랑|랑|하고)\s+|,\s*/ : /(?:와|과)\s+|,\s*/).map(s => s.replace(/\s*(?:도|은|는|을|를|이|가)\s*$/, "").trim()).filter(s => s.length >= 2 && s.length <= 40 && !/^(?:여행|일정|계획|동선|코스|플래너|주말|담주|다음주|이번주|예산)$/.test(s)).slice(0, 8);
}
const KO_WEEKDAYS = ["월", "화", "수", "목", "금", "토", "일"] as const;
const FACET_STOP_RE = /^(?:여행|일정|계획|동선|코스|플래너|보고서|리포트|슬라이드|덱|대시보드|리서치|포함|정리|예산|주말|담주|다음주|이번주|발표|자료)$/i;
const PLAN_EXP_SKIP_RE = /^(?:예산|총액|총|합계|최대|최소|약|이내|이하|안쪽|인당|1인|하루|budget|total|under|max|\d+박|\d+일차?)$/i;
function extractBriefTopic(prompt: string, extraStripRe?: RegExp): string {
	const firstLine = (prompt.split(/\r?\n/).find(l => l.trim().length > 0) ?? prompt).trim();
	let topic = extractCleanTitle(firstLine.split(/\s*[,;]\s*/)[0]?.trim() || firstLine);
	if (extraStripRe) for (let i = 0; i < 4; i++) { const next = topic.replace(extraStripRe, "").replace(/^[\s:;,.\-•*#]+|[\s:;,.\-!?~]+$/g, "").trim(); if (next === topic || next.length < 2) break; topic = next; }
	return (topic.length >= 2 ? topic : extractCleanTitle(prompt)).slice(0, 48);
}
function extractInlineFacets(prompt: string): string[] {
	const out: string[] = [], seen = new Set<string>();
	const pushSpan = (span: string) => {
		const cleaned = span.replace(/^.*?(?:(?:짜\s*줘요?|만들어\s*줘요?|정리해\s*줘요?|작성해\s*줘요?|구성해\s*줘요?|보고서|리포트|대시보드|리서치|일정표?|계획표?|슬라이드|덱)\s*[,:;]?\s*)/i, "").trim();
		for (const raw of cleaned.split(/[·•/]|\s*(?:이랑|랑|하고|및)\s+|,\s*|\s+(?:and|&)\s+/i)) {
			const tok = raw.replace(/(?:을|를|까지|\s+등)\s*$/, "").replace(/^[\s:;,.\-•*]+|[\s:;,.\-!?~]+$/g, "").trim(), key = tok.toLowerCase();
			if (tok.length < 2 || tok.length > 40 || FACET_STOP_RE.test(tok) || seen.has(key)) continue;
			seen.add(key); out.push(tok); if (out.length >= 8) return;
		}
	};
	for (const clause of prompt.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean)) {
		const koM = /^(.{2,80}?)\s*(?:을|를|도)?\s*(?:포함(?:해|해서|하여)?|중심(?:으로)?|위주(?:로)?|방문|들르|꼭\s*넣|넣어|반영)\s*(?:해\s*줘요?|해줘요?|해서|하고)?\s*[.!?~]*$/.exec(clause);
		if (koM) { pushSpan(koM[1]!); continue; }
		const enM = /(?:including|covering|featuring|focusing\s+on|with)\s+([^\n;.!?]{2,80})/i.exec(clause);
		if (enM) pushSpan(enM[1]!);
	}
	return out;
}
function extractWeekdayLabels(prompt: string): string[] {
	const m = /(?:^|[\s,(])([월화수목금토일])\s*[~\-–]\s*([월화수목금토일])(?=$|[\s,.)])/.exec(prompt);
	if (!m) return [];
	const s = KO_WEEKDAYS.indexOf(m[1] as (typeof KO_WEEKDAYS)[number]), e = KO_WEEKDAYS.indexOf(m[2] as (typeof KO_WEEKDAYS)[number]), len = ((e - s + 7) % 7) + 1;
	return s >= 0 && e >= 0 && len >= 2 && len <= 7 ? Array.from({ length: len }, (_, i) => KO_WEEKDAYS[(s + i) % 7]!) : [];
}
function extractInlinePlanExpenses(prompt: string): { title: string; cost: number }[] {
	const out: { title: string; cost: number }[] = [], seen = new Set<string>();
	for (const m of prompt.matchAll(/(?:^|[\s,;/·(])([가-힣A-Za-z][가-힣A-Za-z0-9]{0,14})\s*[:=]?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(만\s*원|만원|만|천\s*원|천원|억\s*원|억원|억|원)(?=$|[\s,;/·)])/g)) {
		if (/^\s*(?:안쪽|이내|이하|선에서|정도|미만|까지|안으로|내로)/.test(prompt.slice((m.index ?? 0) + m[0].length))) continue;
		const title = m[1]!.replace(/(?:은|는|이|가|을|를|도)$/, "").trim(), cost = parseKrwAmount(m[2]!, m[3]);
		if (title.length < 2 || PLAN_EXP_SKIP_RE.test(title) || /박$|일차?$/.test(title) || !cost || seen.has(title.toLowerCase())) continue;
		seen.add(title.toLowerCase()); out.push({ title, cost }); if (out.length >= 10) break;
	}
	return out;
}
function seedPlanner(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const src = new Set<string>();
	let budget = extractBudgetKrw(prompt);
	if (budget !== undefined) src.add("prompt");
	else { const prefBudget = inferTravelBudgetFromPrefs(prompt, context); if (prefBudget !== undefined) { budget = prefBudget; src.add("preferences"); } }
	const stayM = /(\d+)\s*박\s*(\d+)\s*일/.exec(prompt), nightM = /(\d+)\s*박/.exec(prompt), dayM = /(\d+)\s*(?:일\s*(?:여행|일정|코스|계획)|-?days?\b)/i.exec(prompt), wdLabels = extractWeekdayLabels(prompt);
	const wantedDays = Math.min(14, Math.max(0, stayM ? Number(stayM[2]) : nightM ? Number(nightM[1]) + 1 : dayM ? Number(dayM[1]) : wdLabels.length));
	const dayMap = new Map<number, { id: string; label: string; items: Record<string, unknown>[] }>();
	const ensureDay = (num: number) => dayMap.get(num) ?? (dayMap.set(num, { id: `day-${num}`, label: wdLabels[num - 1] ? `${num}일차 (${wdLabels[num - 1]})` : `${num}일차`, items: [] }), dayMap.get(num)!);
	const markers = [...prompt.matchAll(/(?:^|[\s/;|,])(?:(\d+)\s*일차|day\s*(\d+))\s*[:\-]?\s*/gi)];
	let usedSpokenHints = false;
	if (markers.length) {
		for (let i = 0; i < markers.length; i++) {
			const cur = markers[i]!, num = Math.min(14, Math.max(1, Number(cur[1] ?? cur[2]))), day = ensureDay(num);
			const chunk = prompt.slice((cur.index ?? 0) + cur[0].length, i + 1 < markers.length ? (markers[i + 1]!.index ?? prompt.length) : prompt.length).trim();
			for (const part of chunk.split(/(?:\n|;|\/|→|->|,(?!\d{3}\b))/)) { const item = parsePlanItem(part, `p-${num}-${day.items.length + 1}`); if (item) { day.items.push(item); src.add("prompt"); } }
		}
	} else {
		const lines = prompt.split(/\r?\n/).map(l => l.trim()).filter(l => /^(?:[-*•]|\d+[.)]|\d{1,2}:\d{2}|오전|오후)/.test(l));
		if (lines.length) { const d1 = ensureDay(1); for (const l of lines) { const item = parsePlanItem(l, `p-1-${d1.items.length + 1}`); if (item) { d1.items.push(item); src.add("prompt"); } } }
		else {
			const seenHint = new Set<string>(), hints = extractSpokenPlannerHints(prompt), expenses = extractInlinePlanExpenses(prompt);
			if (hints.length) {
				const d1 = ensureDay(1);
				for (const h of hints) { const areaM = /^([가-힣]{2,10})쪽\s+/.exec(h); seenHint.add(h.toLowerCase()); d1.items.push({ id: `p-1-${d1.items.length + 1}`, time: "", title: h.slice(0, 80), ...(areaM ? { place: areaM[1]! } : {}), done: false }); src.add("prompt"); }
				usedSpokenHints = true;
			}
			if (expenses.length) {
				const d1 = ensureDay(1);
				let sum = 0;
				for (const ex of expenses) { sum += ex.cost; if (!seenHint.has(ex.title.toLowerCase())) { seenHint.add(ex.title.toLowerCase()); d1.items.push({ id: `p-1-${d1.items.length + 1}`, time: "", title: ex.title.slice(0, 80), cost: ex.cost, done: false }); src.add("prompt"); } }
				if (budget === undefined && sum > 0) budget = sum;
				usedSpokenHints = true;
			}
			const spots = extractInlineFacets(prompt).filter(s => !seenHint.has(s.toLowerCase()));
			if (spots.length) {
				const spanDays = Math.max(1, wantedDays), offset = spanDays >= 2 && (dayMap.get(1)?.items.length ?? 0) > 0 ? 1 : 0;
				for (let i = 0; i < spots.length; i++) { const spot = spots[i]!, dNum = ((i + offset) % spanDays) + 1, day = ensureDay(dNum); seenHint.add(spot.toLowerCase()); day.items.push({ id: `p-${dNum}-${day.items.length + 1}`, time: "", title: spot.slice(0, 80), place: spot.slice(0, 40), done: false }); src.add("prompt"); }
				usedSpokenHints = true;
			}
		}
	}
	if ((usedSpokenHints || [...dayMap.values()].reduce((sum, d) => sum + d.items.length, 0) < 2) && context) {
		const ctx = collectContextLines(context), seenTitles = new Set([...dayMap.values()].flatMap(d => d.items.map(i => String(i.title ?? "").toLowerCase())));
		const dateOf = (s: string): string | undefined => { const iso = /(\d{4}-\d{2}-\d{2})/.exec(s); if (iso) return iso[1]; const md = /\b(\d{1,2})\/(\d{1,2})\b/.exec(s); return md ? `${new Date().getFullYear()}-${md[1]!.padStart(2, "0")}-${md[2]!.padStart(2, "0")}` : undefined; };
		const extras: { dateKey?: string; raw: string; source: string }[] = [
			...ctx.mail.map(m => { const j = `${m.subject}${m.text && m.text !== m.subject ? ` ${m.text}` : ""}`; return { dateKey: dateOf(j), raw: j.replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\b/g, " "), source: "mail" }; }),
			...ctx.schedules.map(s => { const tm = s.at ? /(\d{2}:\d{2})/.exec(s.at)?.[1] : undefined; return { dateKey: s.at ? dateOf(s.at) : undefined, raw: tm && !/\d{1,2}:\d{2}|오전|오후/.test(s.text) ? `${tm} ${s.text}` : s.text, source: "schedules" }; }),
			...ctx.ledger.map(l => ({ dateKey: l.due, raw: `${l.what}${l.next ? ` (${l.next})` : ""}`, source: "ledger" })),
			...ctx.conv.filter(c => /\b\d{1,2}:\d{2}\b|오전|오후|예약|체크인|출발|도착|항공|호텔|숙소|미팅|방문|투어|check-?in|flight|hotel/i.test(c) && !/^예산(?:은|을|이)?\s*\d/.test(c)).map(c => ({ dateKey: dateOf(c), raw: c.replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\b/g, " "), source: "conversation" })),
		];
		const uniqueDates = [...new Set(extras.map(e => e.dateKey).filter((d): d is string => Boolean(d)))].sort();
		let added = 0;
		for (const ex of extras) {
			if (added >= 12) break;
			const dIdx = ex.dateKey ? Math.min(14, uniqueDates.indexOf(ex.dateKey) + 1) : 1, day = ensureDay(Math.max(1, dIdx));
			const item = parsePlanItem(ex.raw, `p-${dIdx}-${day.items.length + 1}`);
			if (!item || seenTitles.has(String(item.title).toLowerCase())) continue;
			seenTitles.add(String(item.title).toLowerCase()); day.items.push(item); src.add(ex.source); added++;
		}
	}
	const days = Array.from({ length: Math.max(1, wantedDays, ...dayMap.keys()) }, (_, idx) => ensureDay(idx + 1));
	const seededCount = days.reduce((sum, d) => sum + d.items.length, 0);
	return withSources({ data: { days, ...(budget !== undefined ? { budget } : {}) }, seededCount, needsEnrichment: seededCount < 2 || (usedSpokenHints && seededCount < Math.max(3, wantedDays)) }, src);
}
function extractSpokenTrackerHints(prompt: string): string[] {
	const m = /([^\n?!.]{3,90}?)\s*(?:루틴(?:\s*관리)?|습관\s*(?:만들기|관리|기록|체크)|매일\s*체크|관리할래|관리하고\s*싶|체크할래)/.exec(prompt)
		?? (/체크\s*$/.test(prompt.trim()) ? /([^\n?!.]{3,90})/.exec(prompt.trim()) : null);
	if (!m) return [];
	const span = m[1]!.replace(/^.*?(?:[가-힣]+(?:는데|건데|은데|인데|해서|쪄서|라서|어서|아서|니까|려고)|[,:;])\s+/, "").trim();
	if (!span || !/(?:이랑|랑|하고)\s+/.test(span)) return [];
	return span.split(/(?:이랑|랑|하고)\s+|,\s*/).map(s => s.trim()).filter(s => s.length >= 2 && s.length <= 60).slice(0, 10);
}
function seedTracker(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const src = new Set<string>(), rawItems = prompt.split(/\r?\n/).map(l => l.trim()).filter(l => /^(?:[-*•]|\d+[.)]|\[[ xX✓]\])\s*/.test(l));
	let usedSpokenHints = false;
	if (!rawItems.length) { const tail = colonTail(prompt); if (tail) { const p = tail.split(/(?:[;\n]|,(?!\d{3}\b))+/).map(s => s.trim()).filter(Boolean); if (p.length >= 2) rawItems.push(...p); } }
	if (!rawItems.length) { const hints = extractSpokenTrackerHints(prompt); if (hints.length) { rawItems.push(...hints); usedSpokenHints = true; } }
	const items: Record<string, unknown>[] = [], seen = new Set<string>(), year = new Date().getFullYear();
	for (const raw of rawItems) {
		let work = raw.replace(BULLET_RE, "").trim();
		const cb = /^\[([ xX✓])\]\s*/.exec(work), done = cb ? cb[1] !== " " : false;
		if (cb) work = work.slice(cb[0].length);
		const iso = /(\d{4}-\d{2}-\d{2})/.exec(work), md = !iso ? /~?(\d{1,2})\/(\d{1,2})\b/.exec(work) : null;
		const due = iso ? iso[1] : md ? `${year}-${md[1]!.padStart(2, "0")}-${md[2]!.padStart(2, "0")}` : undefined;
		if (iso) work = work.replace(iso[0], " "); else if (md) work = work.replace(md[0], " ");
		const tagM = /#([a-zA-Z0-9가-힣_-]{1,20})/.exec(work) ?? /^\[([^\]]{1,20})\]\s*/.exec(work), tag = tagM ? tagM[1]!.trim() : undefined;
		if (tagM) work = work.replace(tagM[0], " ");
		const text = work.replace(/\s+/g, " ").trim().slice(0, 140);
		if (!text || seen.has(text.toLowerCase())) continue;
		seen.add(text.toLowerCase()); items.push({ id: `t-${items.length + 1}`, text, done, ...(tag ? { tag } : {}), ...(due ? { due } : {}) }); src.add("prompt");
		if (items.length >= 30) break;
	}
	if (!items.length) {
		const ctx = collectContextLines(context);
		const addCtxItem = (text: string, tag: string | undefined, due: string | undefined, note: string | undefined, sTag: string) => {
			const k = text.toLowerCase();
			if (!text || seen.has(k) || items.length >= 15) return;
			seen.add(k); items.push({ id: `t-${items.length + 1}`, text: text.slice(0, 140), done: false, ...(tag ? { tag } : {}), ...(due ? { due } : {}), ...(note ? { note: note.slice(0, 120) } : {}) }); src.add(sTag);
		};
		for (const e of ctx.ledger) addCtxItem(e.what, undefined, e.due, e.next, "ledger");
		for (const s of ctx.schedules) addCtxItem(s.text, "일정", s.at && /^\d{4}-\d{2}-\d{2}/.test(s.at) ? s.at.slice(0, 10) : undefined, undefined, "schedules");
		for (const m of ctx.mail) {
			const todoM = /\[할일:\s*([^\]]+)\]/.exec(m.text), due = /(\d{4}-\d{2}-\d{2})/.exec(m.text)?.[1];
			if (todoM) { for (const t of todoM[1]!.split(/[;,]+/).map(x => x.trim()).filter(Boolean)) addCtxItem(t, "메일", due, undefined, "mail"); }
			else if (/할\s*일|확인|회신|답장|제출|결제|발송|예약|준비|마감|검토|승인|요청|todo|action|reply|submit|due|confirm/i.test(`${m.subject} ${m.text}`))
				addCtxItem(`${m.subject}${m.text && m.text !== m.subject ? `: ${m.text.slice(0, 80)}` : ""}`, "메일", due, undefined, "mail");
		}
	}
	return withSources({ data: { items }, seededCount: items.length, needsEnrichment: items.length < 2 || usedSpokenHints }, src);
}
function domainTagOf(url: string): string {
	try { const p = new URL(url).hostname.replace(/^www\./, "").split(".").filter(Boolean); return (p.length >= 2 ? (p[0] === "docs" || p[0] === "blog" ? p[1]! : p[0]!) : p[0] ?? "link").slice(0, 20); }
	catch (err) { void err; return "link"; }
}
function seedResearch(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const src = new Set<string>(), notes: Record<string, unknown>[] = [], seenUrl = new Set<string>(), seenTitle = new Set<string>();
	const addUrl = (url: string, labelHint: string, lineHint: string): boolean => {
		const norm = cleanUrl(url);
		if (seenUrl.has(norm)) return false;
		seenUrl.add(norm);
		const tag = domainTagOf(norm), stripped = lineHint.replace(MD_LINK_RE, "$1").replace(URL_RE, "").replace(BULLET_RE, "").replace(/^[\s:,\-|]+|[\s:,\-|]+$/g, "").trim();
		let title = labelHint.trim() || stripped;
		if (!title) {
			try { const u = new URL(norm), seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? ""); title = seg ? `${u.hostname.replace(/^www\./, "")} / ${seg}` : u.hostname.replace(/^www\./, ""); }
			catch (err) { void err; title = norm; }
		}
		notes.push({ id: `n-${notes.length + 1}`, title: title.slice(0, 100), summary: labelHint && stripped && stripped !== labelHint ? stripped.slice(0, 220) : `${tag} 참고 자료`, url: norm, tags: [tag], pinned: false });
		return true;
	};
	let promptHits = 0;
	for (const line of prompt.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
		let hitUrl = false;
		for (const m of line.matchAll(MD_LINK_RE)) { if (addUrl(m[2]!, m[1]!, line)) src.add("prompt"); hitUrl = true; promptHits++; }
		for (const m of line.matchAll(URL_RE)) { if (addUrl(m[0], "", line)) src.add("prompt"); hitUrl = true; promptHits++; }
		if (!hitUrl && BULLET_RE.test(line)) {
			const clean = line.replace(BULLET_RE, "").trim(), sep = clean.indexOf(":");
			const title = (sep > 1 && sep < 50 ? clean.slice(0, sep) : clean).trim().slice(0, 100), summary = sep > 1 && sep < 50 ? clean.slice(sep + 1).trim().slice(0, 220) : clean.slice(0, 220);
			if (title && !seenTitle.has(title.toLowerCase())) { seenTitle.add(title.toLowerCase()); notes.push({ id: `n-${notes.length + 1}`, title, summary, pinned: false }); promptHits++; src.add("prompt"); }
		}
	}
	for (const entry of collectContextLines(context).urls) { if (notes.length >= 25) break; if (addUrl(entry.url, "", entry.line)) src.add("conversation"); }
	let synthesizedBare = false;
	if (!notes.length && prompt.length >= 2) {
		const topic = extractBriefTopic(prompt, /\s*(?:자료\s*모음|링크\s*모음|참고\s*자료|조사\s*정리|리서치|대시보드|노트\s*모음|아카이브|research|bookmarks?|references?)\s*$/i);
		const tags = topic.split(/\s+/).filter(w => w.length >= 2).slice(0, 2).map(w => w.slice(0, 16)), baseTags = tags.length ? tags : ["리서치"];
		for (const f of extractInlineFacets(prompt)) if (!seenTitle.has(f.toLowerCase()) && notes.length < 6) { seenTitle.add(f.toLowerCase()); notes.push({ id: `n-${notes.length + 1}`, title: `${topic} — ${f}`.slice(0, 100), summary: `${topic}에서 ${f} 관점의 핵심 자료와 비교 포인트를 정리해요.`, tags: baseTags, pinned: false }); }
		for (const [s, sum] of [["개요 및 분류", `${topic}의 핵심 개념, 분류 체계, 주요 조사 범위를 정리해요.`], ["주요 사례 및 비교", `${topic}의 대표 도구·사례별 특징과 장단점을 비교해요.`], ["핵심 인사이트 및 후속 조사", `${topic} 조사에서 도출된 시사점과 추가 검증 주제를 기록해요.`]] as const) if (notes.length < 3) notes.push({ id: `n-${notes.length + 1}`, title: `${topic} ${s}`.slice(0, 100), summary: sum, tags: baseTags, pinned: false });
		if (notes.length) { src.add("prompt"); synthesizedBare = true; }
	}
	return withSources({ data: { notes }, seededCount: notes.length, needsEnrichment: synthesizedBare || notes.length === 0 || (promptHits === 0 && notes.length < 2) }, src);
}
function parseMetricsAndItems(text: string): { metrics: Record<string, unknown>[]; items: Record<string, unknown>[] } {
	const metrics: Record<string, unknown>[] = [], items: Record<string, unknown>[] = [];
	const body = /^(?:[^:\n]{2,36}(?:대시보드|현황|지표|KPI|dashboard|metrics?))\s*:\s*/i.test(text) ? text.replace(/^[^:\n]{2,36}:\s*/, "") : text;
	for (const rawSeg of body.split(/(?:[\n;|]|,(?!\d{3}\b))+/)) {
		const seg = rawSeg.replace(BULLET_RE, "").trim();
		if (!seg) continue;
		const dm = DELTA_METRIC_RE.exec(seg);
		if (dm) { const unit = (dm[5] ?? dm[3] ?? "").trim(), tone = inferTone(dm[6] ?? seg); metrics.push({ id: `m-${metrics.length + 1}`, label: dm[1]!.trim(), prev: dm[2]!.trim(), value: dm[4]!.trim(), ...(unit ? { unit } : {}), ...(tone ? { tone } : {}) }); continue; }
		const km = KV_METRIC_RE.exec(seg);
		if (km) { const unit = (km[3] ?? "").trim(), tone = inferTone(km[4] ?? seg); metrics.push({ id: `m-${metrics.length + 1}`, label: km[1]!.trim(), value: km[2]!.trim(), ...(unit ? { unit } : {}), ...(tone ? { tone } : {}) }); continue; }
		const stM = /^([^:\n]{2,40}):\s*(.+)$/.exec(seg);
		if (stM && !/^https?$/i.test(stM[1]!.trim())) { const status = inferTone(stM[2]!); items.push({ id: `d-${items.length + 1}`, title: stM[1]!.trim(), detail: stM[2]!.trim().slice(0, 140), ...(status ? { status } : {}) }); }
	}
	return { metrics: metrics.slice(0, 12), items: items.slice(0, 20) };
}
function seedDashboard(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const src = new Set<string>(), parsed = parseMetricsAndItems(prompt);
	let synthesizedBare = false;
	if (parsed.metrics.length || parsed.items.length) src.add("prompt");
	else {
		const ctx = collectContextLines(context);
		for (const l of ctx.conv) { const sub = parseMetricsAndItems(l); if (sub.metrics.length || sub.items.length) { parsed.metrics.push(...sub.metrics); parsed.items.push(...sub.items); src.add("conversation"); } }
		for (const item of ctx.ledger.slice(0, 6)) { parsed.items.push({ id: `d-${parsed.items.length + 1}`, title: item.what.slice(0, 80), detail: item.next ?? (item.due ? `마감 ${item.due}` : "진행 중"), status: item.due ? "warn" : "ok" }); src.add("ledger"); }
	}
	if (!parsed.metrics.length && !parsed.items.length && prompt.length >= 2) {
		const topic = extractBriefTopic(prompt, /\s*(?:리서치|조사|현황|모니터링|지표|kpi|대시보드|현황판|dashboard|status\s*board)\s*$/i);
		for (const f of extractInlineFacets(prompt)) parsed.items.push({ id: `d-${parsed.items.length + 1}`, title: `${topic} — ${f}`.slice(0, 80), detail: `${topic}의 ${f} 현황과 주요 변화를 추적해요.`, status: "ok" });
		const tracks = /리서치|생태계|프레임워크|시장|트렌드|기술|비교|경쟁|\becosystem\b|\bresearch\b|\bframework\b|\bmarket\b/i.test(prompt)
			? [["핵심 영역 분류", `${topic}의 주요 구성 요소와 분류 기준을 정리해요.`], ["주요 프로젝트·도구 비교", `${topic} 내 핵심 플레이어별 강점과 특징을 비교해요.`], ["최신 동향 및 채택 포인트", `${topic}의 최근 변화, 성숙도, 실무 적용 시사점을 추적해요.`]]
			: [["핵심 지표 현황", `${topic}의 주요 성과 지표와 목표 달성 추이를 확인해요.`], ["운영 상태 점검", `${topic}의 정상 동작 여부와 이상 징후를 모니터링해요.`], ["우선 개선 과제", `${topic}에서 즉시 조치가 필요한 항목을 관리해요.`]];
		for (const [s, detail] of tracks) if (parsed.items.length < 3) parsed.items.push({ id: `d-${parsed.items.length + 1}`, title: `${topic} ${s}`.slice(0, 80), detail, status: "ok" });
		if (parsed.items.length) { src.add("prompt"); synthesizedBare = true; }
	}
	const seededCount = parsed.metrics.length + parsed.items.length;
	return withSources({ data: { metrics: parsed.metrics.slice(0, 12), items: parsed.items.slice(0, 20) }, seededCount, needsEnrichment: synthesizedBare || seededCount < 2 }, src);
}
function seedReport(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const src = new Set<string>(), date = new Date().toISOString().slice(0, 10), { metrics } = parseMetricsAndItems(prompt);
	if (metrics.length) src.add("prompt");
	const sources = (seedResearch(prompt, context).data.notes as Record<string, unknown>[]).filter(n => typeof n.url === "string").map(n => ({ title: String(n.title), url: String(n.url) }));
	const sections: { id: string; heading: string; body: string }[] = [];
	let curHead = "", curBody: string[] = [];
	const flush = () => { if (!curHead) return; sections.push({ id: `sec-${sections.length + 1}`, heading: curHead.slice(0, 80), body: curBody.join("\n").trim() }); curHead = ""; curBody = []; };
	for (const line of prompt.split(/\r?\n/).map(l => l.trim())) {
		if (/^#\s+/.test(line)) continue;
		const hm = /^#{2,3}\s+(.+)$/.exec(line);
		if (hm) { flush(); curHead = hm[1]!.trim(); continue; }
		if (curHead) { if (line) curBody.push(line); continue; }
		if (BULLET_RE.test(line)) {
			const txt = line.replace(BULLET_RE, "").trim(), sep = txt.indexOf(":");
			sections.push(sep > 1 && sep < 40 ? { id: `sec-${sections.length + 1}`, heading: txt.slice(0, sep).trim(), body: txt.slice(sep + 1).trim() } : { id: `sec-${sections.length + 1}`, heading: txt.slice(0, 60), body: "" });
		}
	}
	flush();
	if (!sections.length) for (const topic of colonTail(prompt).split(/[,;]+/).map(s => s.trim()).filter(Boolean).slice(0, 8)) sections.push({ id: `sec-${sections.length + 1}`, heading: topic.slice(0, 60), body: "" });
	let synthesizedBare = false;
	if (!sections.length && prompt.length >= 2) {
		const topic = extractBriefTopic(prompt, /\s*(?:보고서|리포트|제안서|기획서|백서|문서|report|whitepaper|brief|memo)\s*$/i), facets = extractInlineFacets(prompt), seenHead = new Set<string>();
		const pushSec = (heading: string, body: string) => { const k = heading.toLowerCase(); if (!seenHead.has(k)) { seenHead.add(k); sections.push({ id: `sec-${sections.length + 1}`, heading: heading.slice(0, 80), body }); } };
		if (!facets.some(f => /요약|개요|현황|summary|overview/i.test(f))) pushSec(`${topic} 현황 요약`, `${topic}의 배경, 현재 상태, 핵심 관찰 포인트를 정리해요.`);
		for (const f of facets) pushSec(f, /지표|수치|성과|데이터|metric|kpi/i.test(f) ? `${topic}의 핵심 지표와 전 기간 대비 변화를 정리해요.` : /개선|전략|실행|대안|로드맵|제언|action|plan|recommend/i.test(f) ? `${topic} 결과를 바탕으로 우선 적용할 개선 과제와 실행 순서를 정리해요.` : /원인|리스크|문제|이슈|위험|risk|cause/i.test(f) ? `${topic}에서 확인된 주요 원인과 리스크 요인을 점검해요.` : `${topic} 관점에서 ${f} 관련 핵심 내용을 정리해요.`);
		for (const [h, b, r] of [["주요 분석 및 원인", `${topic}의 핵심 동인과 세부 분석 결과를 정리해요.`, /원인|분석|지표/i], ["개선안 및 다음 단계", `${topic} 결과를 바탕으로 실행할 우선 과제와 후속 조치를 정리해요.`, /개선|전략|로드맵|제언/i]] as const) if (sections.length < 3 && !sections.some(s => r.test(s.heading))) pushSec(h, b);
		synthesizedBare = sections.length > 0;
	}
	if (sections.length) src.add("prompt");
	const ctx = collectContextLines(context);
	if (ctx.conv.length || ctx.ledger.length || ctx.mail.length) {
		const bullets = [...ctx.ledger.slice(0, 4).map(x => `- ${x.what}${x.due ? ` (${x.due})` : ""}`), ...ctx.mail.slice(0, 3).map(m => `- [메일] ${m.subject}${m.text && m.text !== m.subject ? ` — ${m.text.slice(0, 80)}` : ""}`), ...ctx.conv.slice(-3).map(c => `- ${c.slice(0, 140)}`)];
		if (ctx.ledger.length) src.add("ledger");
		if (ctx.mail.length) src.add("mail");
		if (ctx.conv.length) src.add("conversation");
		if (bullets.length) sections.push({ id: `sec-${sections.length + 1}`, heading: "관련 맥락 및 현황", body: bullets.join("\n") });
	}
	const title = extractCleanTitle(prompt), summary = sections.length ? `${title} 핵심 구성 (${sections.map(s => s.heading).slice(0, 4).join(", ")})` : undefined;
	const rich = sections.filter(s => s.body.trim().length > 0).length;
	return withSources({ data: { date, ...(summary ? { summary } : {}), metrics, sections, sources, theme: "clean" }, seededCount: sections.length + metrics.length + sources.length, needsEnrichment: synthesizedBare || (rich < 2 && metrics.length < 2) }, src);
}
function seedDeck(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const src = new Set<string>(), title = extractCleanTitle(prompt), { metrics } = parseMetricsAndItems(prompt);
	const slides: Record<string, unknown>[] = [{ id: "s-1", layout: "cover", title, subtitle: new Date().toISOString().slice(0, 10) }];
	for (const line of prompt.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
		const sm = /^(?:(?:슬라이드|slide)\s*\d+\s*[:.\-]|#{2,3}|[-*•]|\d+[.)])\s*(.+)$/i.exec(line);
		if (!sm) continue;
		const txt = sm[1]!.trim(), sep = txt.search(/[:\-–]/);
		if (sep > 1 && sep < 40) {
			const bullets = txt.slice(sep + 1).split(/[,;/]+/).map(s => s.trim()).filter(Boolean).slice(0, 6);
			slides.push({ id: `s-${slides.length + 1}`, layout: bullets.length ? "bullets" : "section", title: txt.slice(0, sep).trim(), ...(bullets.length ? { bullets } : {}) });
		} else slides.push({ id: `s-${slides.length + 1}`, layout: "section", title: txt.slice(0, 60) });
	}
	if (slides.length === 1) for (const topic of colonTail(prompt).split(/[,;]+/).map(s => s.trim()).filter(Boolean).slice(0, 8)) slides.push({ id: `s-${slides.length + 1}`, layout: "section", title: topic.slice(0, 60) });
	if (slides.length > 1 || metrics.length) src.add("prompt");
	const promptRich = slides.filter(s => Array.isArray(s.bullets) && s.bullets.length > 0).length;
	if (context && (slides.length <= 2 || promptRich < 2)) {
		const ctx = collectContextLines(context), seenMetric = new Set(metrics.map(m => String(m.label ?? "").toLowerCase()));
		const addMetrics = (lines: string[], tag: string) => {
			for (const l of lines) for (const m of parseMetricsAndItems(l).metrics) {
				const k = String(m.label ?? "").toLowerCase();
				if (k && !seenMetric.has(k) && metrics.length < 6) { seenMetric.add(k); metrics.push(m); src.add(tag); }
			}
		};
		if (metrics.length < 4) { addMetrics(ctx.conv, "conversation"); addMetrics(ctx.mail.map(m => m.text), "mail"); }
		if (ctx.ledger.length) { slides.push({ id: `s-${slides.length + 1}`, layout: "bullets", title: "주요 진행 과제 및 마감", bullets: ctx.ledger.slice(0, 5).map(x => `${x.what}${x.due ? ` (${x.due})` : ""}${x.next ? ` — ${x.next}` : ""}`) }); src.add("ledger"); }
		if (ctx.mail.length) { slides.push({ id: `s-${slides.length + 1}`, layout: "bullets", title: "최근 관련 메일 요약", bullets: ctx.mail.slice(0, 5).map(m => `${m.subject}${m.text && m.text !== m.subject ? ` — ${m.text.slice(0, 70)}` : ""}`) }); src.add("mail"); }
		if (ctx.conv.length) { slides.push({ id: `s-${slides.length + 1}`, layout: "bullets", title: "핵심 논의 및 배경", bullets: ctx.conv.slice(-5).map(c => c.slice(0, 90)) }); src.add("conversation"); }
	}
	if (metrics.length) slides.push({ id: `s-${slides.length + 1}`, layout: "stats", title: "핵심 지표", kpis: metrics.slice(0, 4).map(m => ({ label: String(m.label), value: String(m.value), ...(m.unit ? { unit: String(m.unit) } : {}) })) });
	let synthesizedBare = false;
	if (slides.length === 1 && prompt.length >= 2) {
		const countM = /(\d{1,2})\s*(?:장|매|페이지|슬라이드|slides?|pages?)/i.exec(prompt), targetTotal = countM ? Math.min(12, Math.max(3, Number(countM[1]))) : 4;
		const topic = extractBriefTopic(prompt, /\s*(?:\d{1,2}\s*(?:장|매|페이지|슬라이드|slides?|pages?)|발표\s*자료|발표\s*슬라이드|슬라이드\s*덱|피치\s*덱|프레젠테이션|키노트|발표|슬라이드|덱|pptx?|pitch\s*deck|slide\s*deck|presentation|slides?|deck)\s*$/i);
		const pool: readonly [string, string[]][] = /투자|시드|시리즈|피치|펀딩|\bIR\b|\bseed\b|\bpitch\b|\binvestor\b|\bfunding\b/i.test(prompt)
			? [["문제 정의", [`${topic}에서 해결하려는 핵심 시장 과제`, "기존 대안의 한계와 전환 필요성"]], ["솔루션 및 차별점", [`${topic}의 핵심 가치와 작동 방식`, "경쟁 대비 구조적 우위 요소"]], ["시장 기회 및 비즈니스 모델", ["목표 시장 규모와 초기 진입 전략", "수익 모델 및 확장 경로"]], ["마일스톤 및 자금 계획", ["단기 핵심 마일스톤과 실행 일정", "투자금 활용 계획 및 기대 성과"]], ["핵심 지표 및 트랙션", ["초기 사용자 반응과 성장 추이", "목표 달성 기준 지표"]], ["경쟁 구도 및 해자", ["주요 대안 대비 포지셔닝", "지속 가능한 경쟁 우위"]], ["팀 역량 및 실행력", ["핵심 팀 구성과 도메인 전문성", "주요 검증 이력"]], ["고투마켓 전략", ["초기 고객 확보 채널과 전환 전략", "파트너십 및 확산 계획"]], ["재무 전망", ["핵심 비용 구조와 매출 목표", "손익 분기 시나리오"]], ["리스크 및 대응", ["주요 실행 리스크 점검", "단계별 완화 전략"]], ["다음 단계 및 Q&A", ["후속 미팅 및 검토 자료 안내", "핵심 질의응답 포인트"]]]
			: [["배경 및 목표", [`${topic} 추진 배경과 핵심 목표`, "기대하는 변화와 성과 기준"]], ["현황 분석", [`${topic} 관련 현재 상태 진단`, "주요 기회와 병목 요인"]], ["핵심 전략 및 제안", [`${topic} 실행 방향과 우선 과제`, "차별화 포인트 정리"]], ["실행 로드맵", ["단계별 추진 일정과 마일스톤", "담당 영역 및 협업 체계"]], ["주요 지표 및 근거", ["핵심 성과 지표와 측정 기준", "근거 데이터 요약"]], ["기대 효과", ["정량·정성적 기대 성과", "중장기 파급 효과"]], ["리스크 및 대응", ["예상 제약 요인 점검", "선제적 대응 방안"]], ["리소스 및 예산", ["필요 역량과 투입 계획", "효율화 방안"]], ["핵심 요약", ["결정 사항과 핵심 메시지", "주요 검토 포인트"]], ["협업 및 역할", ["팀별 역할과 의사결정 체계", "커뮤니케이션 주기"]], ["다음 단계 및 Q&A", ["즉시 실행할 후속 액션", "질의응답 및 피드백 수렴"]]];
		const seenSl = new Set<string>();
		for (const f of extractInlineFacets(prompt)) if (slides.length < targetTotal && !seenSl.has(f.toLowerCase())) { seenSl.add(f.toLowerCase()); slides.push({ id: `s-${slides.length + 1}`, layout: "bullets", title: `${topic} — ${f}`.slice(0, 60), bullets: [`${topic}의 ${f} 핵심 포인트 정리`, `${f} 실행 기준 및 검토 사항`] }); }
		for (const [h, bullets] of pool) if (slides.length < targetTotal && !seenSl.has(h.toLowerCase())) { seenSl.add(h.toLowerCase()); slides.push({ id: `s-${slides.length + 1}`, layout: "bullets", title: `${topic} ${h}`.slice(0, 60), bullets }); }
		if (slides.length > 1) { src.add("prompt"); synthesizedBare = true; }
	}
	if (!synthesizedBare && slides.length >= 3) slides.push({ id: `s-${slides.length + 1}`, layout: "section", title: "다음 단계 및 Q&A" });
	const rich = slides.filter(s => (Array.isArray(s.bullets) && s.bullets.length > 0) || (Array.isArray(s.kpis) && s.kpis.length > 0)).length;
	return withSources({ data: { theme: "clean", slides }, seededCount: Math.max(0, slides.length - 1), needsEnrichment: synthesizedBare || rich < 2 }, src);
}
export function extractSmartSeed(prompt: string, archetype: SpaceArchetype, context?: SpaceContextPacket): SmartSeedResult {
	const c = String(prompt ?? "").trim();
	const map: Record<SpaceArchetype, () => SmartSeedResult> = {
		compare: () => seedCompare(c, context), planner: () => seedPlanner(c, context), research: () => seedResearch(c, context),
		dashboard: () => seedDashboard(c, context), report: () => seedReport(c, context), deck: () => seedDeck(c, context), tracker: () => seedTracker(c, context),
	};
	return map[archetype]();
}

export function countSeededDataItems(archetype: SpaceArchetype, data: Record<string, unknown>): number {
	const len = (k: string) => (Array.isArray(data[k]) ? (data[k] as unknown[]).length : 0);
	if (archetype === "compare") return len("options");
	if (archetype === "research") return len("notes");
	if (archetype === "planner") return Array.isArray(data.days) ? data.days.reduce((s, d) => s + (isObj(d) && Array.isArray(d.items) ? d.items.length : 0), 0) : 0;
	if (archetype === "dashboard") return len("metrics") + len("items");
	if (archetype === "report") return len("sections") + len("metrics") + len("sources");
	return archetype === "deck" ? Math.max(0, len("slides") - 1) : len("items");
}

const DZ_FILE_HYDRATOR = `<script>(function(){var S=window.dotzSpace;if(!S||typeof S.loadImage!=="function")return;function run(){var imgs=document.querySelectorAll("img[data-dz-file]");for(var i=0;i<imgs.length;i++){(function(el){if(el.dataset.dzLoaded)return;el.dataset.dzLoaded="1";var ref=el.getAttribute("data-dz-file");if(!ref)return;S.loadImage(ref).then(function(u){if(u)el.src=u;},function(err){void err;});})(imgs[i]);}}if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",run);else run();})();</script>`;
const EMPTY_TOKEN_RE = /\{\{[A-Z0-9_\s-]{2,40}\}\}|\[DATA\s+NEEDED\]|\[PLACEHOLDER\]|\[TBD\]|\[INSERT\s+[^\]]+\]/gi;

export function repairSpaceHtml(html: string): SpaceHtmlRepairResult {
	let out = String(html ?? ""), convertedImg = false, strippedToken = false;
	const repairs: string[] = [];
	if (!/<meta\b[^>]*\bname\s*=\s*["']viewport["']/i.test(out)) {
		const metaTag = `<meta name="viewport" content="width=device-width,initial-scale=1">`;
		out = /<head\b[^>]*>/i.test(out) ? out.replace(/<head\b[^>]*>/i, m => `${m}${metaTag}`) : /<html\b[^>]*>/i.test(out) ? out.replace(/<html\b[^>]*>/i, m => `${m}<head>${metaTag}</head>`) : `${metaTag}${out}`;
		repairs.push("viewport");
	}
	out = out.replace(/<img\b([^>]*?)\bsrc\s*=\s*(["'])(\/api\/file\?[^"']+)\2([^>]*)>/gi, (_m, pre: string, q: string, src: string, post: string) => { convertedImg = true; return `<img${pre}data-dz-file=${q}${src}${q}${post}>`; });
	if (convertedImg) {
		repairs.push("dz-file-img");
		if (!out.includes("img[data-dz-file]")) out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${DZ_FILE_HYDRATOR}</body>`) : `${out}${DZ_FILE_HYDRATOR}`;
	}
	out = out.split(/(<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>)/gi).map((seg, idx) => idx % 2 === 1 ? seg : seg.replace(EMPTY_TOKEN_RE, () => { strippedToken = true; return ""; })).join("");
	if (strippedToken) repairs.push("placeholders");
	return { html: out, repairs };
}
export function deepMergeSpaceData(base: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...base };
	for (const [k, v] of Object.entries(extra)) if (!PROTO_BLOCK.has(k) && v !== undefined) out[k] = isObj(v) && isObj(out[k]) ? deepMergeSpaceData(out[k] as Record<string, unknown>, v) : v;
	return out;
}
function resolveListKey(raw: unknown, protoKeys: ReadonlySet<string>, onError: (msg: string, status: number) => never): string {
	if (raw === undefined || raw === null || raw === "") return "items";
	if (typeof raw !== "string" || !raw.trim() || protoKeys.has(raw.trim())) onError("허용되지 않는 목록 키예요", 400);
	return raw.trim();
}

export function applySpaceItemOps(
	base: Record<string, unknown>, ops: SpaceItemPatchOps, assertSafe: (v: unknown) => void, protoKeys: ReadonlySet<string>, onError: (msg: string, status: number) => never,
): { data: Record<string, unknown>; touchedKeys: string[] } {
	const next: Record<string, unknown> = { ...base }, touched = new Set<string>();
	const cloneList = (k: string) => (Array.isArray(next[k]) ? [...(next[k] as unknown[])] : []);
	const reqId = (raw: unknown, msg: string) => { if (typeof raw !== "string" || !raw.trim()) onError(msg, 400); return raw.trim(); };
	if (ops.appendItem !== undefined) {
		if (!isObj(ops.appendItem) || !isObj(ops.appendItem.item)) onError("appendItem.item은 객체여야 해요", 400);
		assertSafe(ops.appendItem.item);
		const key = resolveListKey(ops.appendItem.listKey, protoKeys, onError), list = cloneList(key), used = new Set(list.filter(isObj).map(x => String(x.id ?? "")));
		let id = typeof ops.appendItem.item.id === "string" && ops.appendItem.item.id.trim() ? ops.appendItem.item.id.trim() : "";
		while (!id || used.has(id)) id = `it-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
		list.push({ ...ops.appendItem.item, id });
		next[key] = list; touched.add(key);
	}
	if (ops.upsertItem !== undefined) {
		if (!isObj(ops.upsertItem) || !isObj(ops.upsertItem.fields)) onError("upsertItem은 id와 fields 객체가 필요해요", 400);
		const id = reqId(ops.upsertItem.id, "upsertItem은 id와 fields 객체가 필요해요");
		assertSafe(ops.upsertItem.fields);
		const key = resolveListKey(ops.upsertItem.listKey, protoKeys, onError), list = cloneList(key), idx = list.findIndex(x => isObj(x) && x.id === id);
		if (idx >= 0) list[idx] = { ...(list[idx] as Record<string, unknown>), ...ops.upsertItem.fields, id };
		else list.push({ ...ops.upsertItem.fields, id });
		next[key] = list; touched.add(key);
	}
	if (ops.removeItem !== undefined) {
		if (!isObj(ops.removeItem)) onError("removeItem은 id 문자열이 필요해요", 400);
		const key = resolveListKey(ops.removeItem.listKey, protoKeys, onError), id = reqId(ops.removeItem.id, "removeItem은 id 문자열이 필요해요");
		next[key] = cloneList(key).filter(x => !(isObj(x) && x.id === id));
		touched.add(key);
	}
	if (ops.toggleItem !== undefined) {
		if (!isObj(ops.toggleItem)) onError("toggleItem은 id 문자열이 필요해요", 400);
		const key = resolveListKey(ops.toggleItem.listKey, protoKeys, onError), id = reqId(ops.toggleItem.id, "toggleItem은 id 문자열이 필요해요");
		const field = typeof ops.toggleItem.field === "string" && ops.toggleItem.field.trim() ? ops.toggleItem.field.trim() : "done";
		if (protoKeys.has(field)) onError("허용되지 않는 상태 키예요", 400);
		const list = cloneList(key), idx = list.findIndex(x => isObj(x) && x.id === id);
		if (idx < 0) onError("토글할 항목을 찾지 못했어요", 404);
		const prev = list[idx] as Record<string, unknown>;
		const curVal = field === "done" && prev.done === undefined && typeof prev.status === "string" ? prev.status === "done" : Boolean(prev[field]);
		const nextVal = !curVal;
		const syncStatus = field === "done" && (typeof prev.status === "string" || key === "items");
		list[idx] = { ...prev, [field]: nextVal, ...(syncStatus ? { status: nextVal ? "done" : "todo" } : {}) };
		next[key] = list; touched.add(key);
	}
	return { data: next, touchedKeys: [...touched] };
}
