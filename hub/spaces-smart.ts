import { randomBytes } from "node:crypto";
import type { SpaceArchetype } from "./spaces-archetypes.ts";
import type { GatherContextResult } from "./spaces-context.ts";

export type InferredSpaceArchetype = { archetype: SpaceArchetype; confidence: "high" | "medium" | "low"; reason: string; title: string };
export type SpaceContextPacket =
	| GatherContextResult
	| { packet?: string; messages?: { role?: string; text: string; ts?: string }[]; ledgerItems?: { id?: string; what: string; due?: string; next?: string; state?: string }[]; relatedSpaces?: { id: string; title: string }[] };
export type SmartSeedResult = { data: Record<string, unknown>; seededCount: number; needsEnrichment: boolean };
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
const ARCH_RULES: Record<SpaceArchetype, readonly [RegExp, number, string][]> = {
	compare: [[/\bvs\.?\b|\bversus\b|대비|비교표|비교\s*(?:해|분석|정리|보드)|후보\s*비교|장단점|pros\s*(?:and|&|\/)\s*cons|\bcompar(?:e|ison)\b|which\s+is\s+better/i, 6, "후보 비교/대조 의도가 감지되었어요"], [/후보|옵션|비교|견적|선택지/i, 3, "비교/선택 키워드가 포함되어 있어요"]],
	deck: [[/피치\s*덱|슬라이드|발표\s*자료|발표용|프레젠테이션|키노트|\bpptx?\b|\bdeck\b|\bslides?\b|\bpitch\s*deck\b|\bpresentation\b|\bkeynote\b/i, 6, "발표/슬라이드 덱 의도가 감지되었어요"], [/발표|장표|스토리보드/i, 3, "발표 관련 키워드가 포함되어 있어요"]],
	report: [[/보고서|리포트|분석\s*보고|성과\s*보고|결과\s*보고|분기\s*보고|주간\s*보고|월간\s*보고|백서|제안서|기획서|\breport\b|\bwhitepaper\b|\bpostmortem\b|\bexecutive\s+summary\b/i, 6, "보고서/리포트 문서 의도가 감지되었어요"], [/\bbrief\b|\bmemo\b|문서\s*정리|인쇄용|요약\s*보고/i, 3, "문서 정리 키워드가 포함되어 있어요"]],
	planner: [[/\d+\s*박\s*\d+\s*일|\d+\s*일차|\bday\s*\d+|여행\s*(?:계획|일정)|일정표|계획표|타임테이블|시간표|플래너|스케줄|\bitinerary\b|\bplanner\b|\bschedule\b|\btimetable\b|\btrip\s+plan\b/i, 6, "일자별 일정/계획 의도가 감지되었어요"], [/여행|동선|코스|루트|출장\s*일정|\b\d{1,2}:\d{2}\b/i, 3, "시간/여행 키워드가 포함되어 있어요"]],
	dashboard: [[/대시보드|현황판|모니터링|\bkpi\b|\bdashboard\b|\bmetrics?\b|\bstatus\s*board\b|실시간\s*현황|지표\s*현황|성과\s*지표/i, 6, "지표/현황 대시보드 의도가 감지되었어요"], [/현황|가동률|응답\s*시간|에러율|트래픽/i, 3, "현황/지표 키워드가 포함되어 있어요"]],
	research: [[/리서치|링크\s*모음|자료\s*모음|참고\s*자료|논문\s*모음|북마크|조사\s*정리|레퍼런스|아카이브|노트\s*모음|자료\s*조사|\bresearch\b|\bbookmarks?\b|\breferences?\b|\breading\s*list\b/i, 6, "리서치/자료 수집 의도가 감지되었어요"], [/논문|링크|참고|아티클|\bpapers?\b|\blinks?\b|\bnotes?\b/i, 3, "자료/참고 키워드가 포함되어 있어요"]],
	tracker: [[/체크리스트|준비물|할\s*일|할일|투두|트래커|진행률|작업\s*목록|마감\s*관리|습관\s*기록|운동\s*기록|버킷리스트|\bchecklist\b|\btodo\b|\bto-do\b|\btracker\b|\bpacking\s*list\b|\btask\s*list\b|\bhabit\b/i, 6, "체크리스트/할 일 관리 의도가 감지되었어요"], [/-\s*\[[ xX]\]|목록|챙길|준비/i, 3, "항목 체크 패턴이 포함되어 있어요"]],
};

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const cleanUrl = (raw: string): string => raw.replace(/[.,;:!?)]+$/, "");
const colonTail = (text: string): string => { const idx = text.indexOf(":"); return idx < 2 || /^https?:/i.test(text.slice(0, idx + 1)) ? "" : text.slice(idx + 1).trim(); };
const parseKrwAmount = (rawNum: string, unitRaw?: string): number | undefined => {
	const n = Number(rawNum.replace(/,/g, ""));
	if (!Number.isFinite(n) || n < 0) return undefined;
	const u = (unitRaw ?? "").replace(/\s+/g, "");
	return Math.round(u === "억" || u === "억원" ? n * 100_000_000 : u === "만" || u === "만원" ? n * 10_000 : u === "천원" ? n * 1_000 : n);
};
const inferTone = (text: string): "ok" | "warn" | "err" | undefined =>
	/경고|장애|오류|실패|다운|\berr(?:or)?\b|\bdown\b|\bcritical\b/i.test(text) ? "err"
		: /주의|지연|경계|\bwarn(?:ing)?\b|\bslow\b/i.test(text) ? "warn"
		: /정상|안정|양호|\bok\b|\bhealthy\b|\bup\b/i.test(text) ? "ok" : undefined;

function extractCleanTitle(prompt: string): string {
	const raw = String(prompt ?? "").trim();
	if (!raw) return "새 스페이스";
	let line = (raw.split(/\r?\n/).find(l => l.trim().length > 0) ?? raw).trim().replace(/^#{1,6}\s+/, "").replace(/^[-*•]\s+/, "");
	const ci = line.indexOf(":");
	if (ci >= 2 && !/^https?:/i.test(line.slice(0, ci + 1)) && !/\d{1,2}:\d{2}/.test(line.slice(Math.max(0, ci - 2), ci + 3))) {
		const head = line.slice(0, ci).trim(), tail = line.slice(ci + 1).trim();
		if (head.length >= 2 && head.length <= 42 && (tail.includes(",") || tail.includes("http") || tail.length >= 8)) line = head;
	}
	line = line
		.replace(/^(?:please\s+)?(?:create|build|make|generate)\s+(?:me\s+)?(?:a\s+|an\s+|new\s+)?(?:dotz\s+)?(?:space\s+)?(?:for\s+|about\s+|of\s+)?/i, "")
		.replace(/^(?:새\s*)?스페이스(?:를|을|로)?\s*(?:만들어\s*줘요?|만들기)?\s*[:\-]?\s*/, "");
	for (let i = 0; i < 3; i++) {
		const next = line
			.replace(/\s*(?:를|을|으로|로)?\s*(?:스페이스로\s*)?(?:만들어\s*주세요|만들어\s*줘요?|만들어주세요|만들어줘요?|만들어\s*봐줘요?|만들어|작성해\s*주세요|작성해\s*줘요?|작성해주세요|작성해줘요?|정리해\s*주세요|정리해\s*줘요?|정리해주세요|정리해줘요?|생성해\s*주세요|생성해\s*줘요?|생성해줘요?|짜\s*주세요|짜\s*줘요?|짜주세요|짜줘요?|구성해\s*주세요|구성해\s*줘요?|구성해줘요?|보여\s*줘요?|보여줘요?|해\s*주세요|해\s*줘요?|해주세요|해줘요?|부탁드립니다|부탁해요?)\s*[.!?~]*$/, "")
			.replace(/\s*(?:for\s+me|please)\s*[.!?~]*$/i, "")
			.replace(/\s+(?:스페이스로|스페이스)\s*$/, "")
			.trim();
		if (next === line) break;
		line = next;
	}
	const noUrls = line.replace(URL_RE, "").replace(/\s+/g, " ").trim();
	if (noUrls.length >= 2) line = noUrls;
	line = line.replace(/^[\s:;,.\-•*#]+|[\s:;,.\-!?~]+$/g, "").replace(/\s+/g, " ").trim();
	if (line) return line.slice(0, 60);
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

function collectContextLines(context?: SpaceContextPacket): { ledger: { what: string; due?: string; next?: string }[]; conv: string[]; urls: { url: string; line: string }[] } {
	const ledger: { what: string; due?: string; next?: string }[] = [], conv: string[] = [], urls: { url: string; line: string }[] = [];
	const pushUrls = (line: string) => { for (const m of line.matchAll(URL_RE)) urls.push({ url: cleanUrl(m[0]), line }); };
	if (!context) return { ledger, conv, urls };
	if ("ledgerItems" in context && Array.isArray(context.ledgerItems)) {
		for (const x of context.ledgerItems) if (x && (!x.state || x.state === "open") && x.what?.trim()) ledger.push({ what: x.what.trim(), due: x.due?.trim() || undefined, next: x.next?.trim() || undefined });
	}
	if ("messages" in context && Array.isArray(context.messages)) {
		for (const m of context.messages) if (m?.text?.trim()) { conv.push(m.text.trim()); pushUrls(m.text.trim()); }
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
			}
		}
	}
	return { ledger, conv, urls };
}

function seedCompare(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	let body = prompt.trim(), criteria: string[] = [];
	const critM = /(?:기준|criteria)\s*[:=]\s*([^\n]+)/i.exec(body);
	if (critM) { criteria = critM[1]!.split(/[,/|·]+/).map(s => s.trim()).filter(Boolean).slice(0, 8); body = body.replace(critM[0], "").trim(); }
	const parseSegs = (text: string): string[] => {
		const cleaned = text.replace(/^[^:\n]{2,30}:\s*/, "");
		if (/(?:\bvs\.?\b|\bversus\b|대비)/i.test(cleaned)) return cleaned.split(/\s*(?:\bvs\.?\b|\bversus\b|대비)\s*/i).map(s => s.trim()).filter(Boolean);
		const bullets = text.split(/\r?\n/).map(l => l.trim()).filter(l => BULLET_RE.test(l)).map(l => l.replace(BULLET_RE, "").trim());
		if (bullets.length >= 2) return bullets;
		const tail = colonTail(text);
		return tail ? tail.split(/(?:[/|]|,(?!\d{3}\b))+/).map(s => s.trim()).filter(Boolean) : [];
	};
	let segments = parseSegs(body);
	if (segments.length < 2) { for (const line of collectContextLines(context).conv) { const found = parseSegs(line); if (found.length >= 2) { segments = found; break; } } }
	const seen = new Set<string>(), options: Record<string, unknown>[] = [];
	for (const seg of segments) {
		let work = seg.replace(/\s*(?:비교표|비교\s*분석|비교\s*정리|비교해\s*줘요?|비교해줘|비교|추천해\s*줘요?|추천|만들어\s*줘요?|만들어줘|정리해\s*줘요?|정리해줘|중에.*$)\s*[.!?~]*$/i, "").trim();
		const priceM = PRICE_RE.exec(work), price = priceM ? priceM[0].replace(/\s+/g, "") : undefined;
		if (priceM) work = work.replace(priceM[0], " ");
		const scoreM = SCORE_RE.exec(work), score = scoreM ? Number(scoreM[1]) : undefined;
		if (scoreM) work = work.replace(scoreM[0], " ");
		const parenM = /\(([^()]{2,80})\)/.exec(work), note = parenM ? parenM[1]!.trim() : undefined;
		if (parenM) work = work.replace(parenM[0], " ");
		const name = work.replace(/^[-*•\s]+|[-*•:;,.\s]+$/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
		if (!name || seen.has(name.toLowerCase())) continue;
		seen.add(name.toLowerCase());
		options.push({ id: `opt-${options.length + 1}`, name, ...(price ? { price } : {}), ...(score !== undefined && Number.isFinite(score) ? { score } : {}), ...(note ? { note } : {}), picked: false });
		if (options.length >= 12) break;
	}
	if (!criteria.length && options.length) {
		criteria = /노트북|맥북|씽크패드|그램|폰|아이폰|갤럭시|태블릿|모니터|키보드|laptop|phone|pc/i.test(prompt) ? ["가격", "성능", "휴대성", "배터리"]
			: /호텔|숙소|리조트|에어비앤비|항공|hotel|flight|stay/i.test(prompt) ? ["가격", "위치", "후기", "편의시설"]
			: /요금제|플랜|서비스|툴|도구|클라우드|모델|saas|plan|tool|api/i.test(prompt) ? ["가격", "핵심 기능", "확장성", "지원"]
			: ["가격", "장점", "단점", "종합 평가"];
	}
	const hasDetails = options.some(o => Boolean(o.price || o.note || o.score !== undefined));
	return { data: { options, ...(criteria.length ? { criteria } : {}) }, seededCount: options.length, needsEnrichment: options.length < 2 || !hasDetails };
}
function parsePlanItem(raw: string, id: string): Record<string, unknown> | null {
	let work = raw.replace(BULLET_RE, "").trim(), time = "";
	if (!work) return null;
	const hm = /\b(\d{1,2}:\d{2})\b/.exec(work), kr = !hm ? /(오전|오후)\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분)?/.exec(work) : null;
	if (hm) { time = hm[1]!.padStart(5, "0"); work = work.replace(hm[0], " "); }
	else if (kr) {
		const h = Number(kr[2]) + (kr[1] === "오후" && Number(kr[2]) < 12 ? 12 : kr[1] === "오전" && Number(kr[2]) === 12 ? -12 : 0);
		time = `${String(h).padStart(2, "0")}:${String(Number(kr[3] ?? 0)).padStart(2, "0")}`;
		work = work.replace(kr[0], " ");
	}
	const costM = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(만\s*원|만원|천원|억원|억|원)/.exec(work), cost = costM ? parseKrwAmount(costM[1]!, costM[2]) : undefined;
	if (costM) work = work.replace(costM[0], " ");
	const atM = /@([^\s,()]{2,32})/.exec(work) ?? /\(([^()]{2,36})\)/.exec(work), place = atM ? atM[1]!.trim() : undefined;
	if (atM) work = work.replace(atM[0], " ");
	const title = work.replace(/^[\s:;,.\-]+|[\s:;,.\-]+$/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
	return title ? { id, time, title, ...(place ? { place } : {}), ...(cost !== undefined ? { cost } : {}), done: false } : null;
}
function seedPlanner(prompt: string): SmartSeedResult {
	const bm = /예산\s*[:=]?\s*(\d{1,3}(?:,\d{3})*|\d+(?:\.\d+)?)\s*(만\s*원|만원|천원|억|원)?/i.exec(prompt);
	const budget = bm ? parseKrwAmount(bm[1]!, bm[2]) : undefined;
	const stayM = /(\d+)\s*박\s*(\d+)\s*일/.exec(prompt), nightM = /(\d+)\s*박/.exec(prompt), dayM = /(\d+)\s*(?:일\s*(?:여행|일정|코스|계획)|-?days?\b)/i.exec(prompt);
	const wantedDays = Math.min(14, Math.max(0, stayM ? Number(stayM[2]) : nightM ? Number(nightM[1]) + 1 : dayM ? Number(dayM[1]) : 0));
	const dayMap = new Map<number, { id: string; label: string; items: Record<string, unknown>[] }>();
	const ensureDay = (num: number) => dayMap.get(num) ?? (dayMap.set(num, { id: `day-${num}`, label: `${num}일차`, items: [] }), dayMap.get(num)!);
	const markers = [...prompt.matchAll(/(?:^|[\s/;|,])(?:(\d+)\s*일차|day\s*(\d+))\s*[:\-]?\s*/gi)];
	if (markers.length) {
		for (let i = 0; i < markers.length; i++) {
			const cur = markers[i]!, num = Math.min(14, Math.max(1, Number(cur[1] ?? cur[2]))), day = ensureDay(num);
			const chunk = prompt.slice((cur.index ?? 0) + cur[0].length, i + 1 < markers.length ? (markers[i + 1]!.index ?? prompt.length) : prompt.length).trim();
			for (const part of chunk.split(/(?:\n|;|\/|→|->|,(?!\d{3}\b))/)) { const item = parsePlanItem(part, `p-${num}-${day.items.length + 1}`); if (item) day.items.push(item); }
		}
	} else {
		const lines = prompt.split(/\r?\n/).map(l => l.trim()).filter(l => /^(?:[-*•]|\d+[.)]|\d{1,2}:\d{2}|오전|오후)/.test(l));
		if (lines.length) { const d1 = ensureDay(1); for (const l of lines) { const item = parsePlanItem(l, `p-1-${d1.items.length + 1}`); if (item) d1.items.push(item); } }
	}
	const days = Array.from({ length: Math.max(1, wantedDays, ...dayMap.keys()) }, (_, idx) => ensureDay(idx + 1));
	const seededCount = days.reduce((sum, d) => sum + d.items.length, 0);
	return { data: { days, ...(budget !== undefined ? { budget } : {}) }, seededCount, needsEnrichment: seededCount < 2 };
}
function seedTracker(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const rawItems = prompt.split(/\r?\n/).map(l => l.trim()).filter(l => /^(?:[-*•]|\d+[.)]|\[[ xX✓]\])\s*/.test(l));
	if (!rawItems.length) { const tail = colonTail(prompt); if (tail) { const p = tail.split(/(?:[;\n]|,(?!\d{3}\b))+/).map(s => s.trim()).filter(Boolean); if (p.length >= 2) rawItems.push(...p); } }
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
		seen.add(text.toLowerCase());
		items.push({ id: `t-${items.length + 1}`, text, done, ...(tag ? { tag } : {}), ...(due ? { due } : {}) });
		if (items.length >= 30) break;
	}
	if (!items.length) {
		for (const e of collectContextLines(context).ledger) {
			if (seen.has(e.what.toLowerCase())) continue;
			seen.add(e.what.toLowerCase());
			items.push({ id: `t-${items.length + 1}`, text: e.what.slice(0, 140), done: false, ...(e.due ? { due: e.due } : {}), ...(e.next ? { note: e.next.slice(0, 120) } : {}) });
			if (items.length >= 15) break;
		}
	}
	return { data: { items }, seededCount: items.length, needsEnrichment: items.length < 2 };
}
function domainTagOf(url: string): string {
	try { const p = new URL(url).hostname.replace(/^www\./, "").split(".").filter(Boolean); return (p.length >= 2 ? (p[0] === "docs" || p[0] === "blog" ? p[1]! : p[0]!) : p[0] ?? "link").slice(0, 20); }
	catch (err) { void err; return "link"; }
}
function seedResearch(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const notes: Record<string, unknown>[] = [], seenUrl = new Set<string>(), seenTitle = new Set<string>();
	const addUrl = (url: string, labelHint: string, lineHint: string) => {
		const norm = cleanUrl(url);
		if (seenUrl.has(norm)) return;
		seenUrl.add(norm);
		const tag = domainTagOf(norm);
		const stripped = lineHint.replace(MD_LINK_RE, "$1").replace(URL_RE, "").replace(BULLET_RE, "").replace(/^[\s:,\-|]+|[\s:,\-|]+$/g, "").trim();
		let title = labelHint.trim() || stripped;
		if (!title) {
			try { const u = new URL(norm), seg = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? ""); title = seg ? `${u.hostname.replace(/^www\./, "")} / ${seg}` : u.hostname.replace(/^www\./, ""); }
			catch (err) { void err; title = norm; }
		}
		notes.push({ id: `n-${notes.length + 1}`, title: title.slice(0, 100), summary: labelHint && stripped && stripped !== labelHint ? stripped.slice(0, 220) : `${tag} 참고 자료`, url: norm, tags: [tag], pinned: false });
	};
	let promptHits = 0;
	for (const line of prompt.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
		let hitUrl = false;
		for (const m of line.matchAll(MD_LINK_RE)) { addUrl(m[2]!, m[1]!, line); hitUrl = true; promptHits++; }
		for (const m of line.matchAll(URL_RE)) { addUrl(m[0], "", line); hitUrl = true; promptHits++; }
		if (!hitUrl && BULLET_RE.test(line)) {
			const clean = line.replace(BULLET_RE, "").trim(), sep = clean.indexOf(":");
			const title = (sep > 1 && sep < 50 ? clean.slice(0, sep) : clean).trim().slice(0, 100);
			const summary = sep > 1 && sep < 50 ? clean.slice(sep + 1).trim().slice(0, 220) : clean.slice(0, 220);
			if (title && !seenTitle.has(title.toLowerCase())) { seenTitle.add(title.toLowerCase()); notes.push({ id: `n-${notes.length + 1}`, title, summary, pinned: false }); promptHits++; }
		}
	}
	for (const entry of collectContextLines(context).urls) { if (notes.length >= 25) break; addUrl(entry.url, "", entry.line); }
	return { data: { notes }, seededCount: notes.length, needsEnrichment: notes.length === 0 || (promptHits === 0 && notes.length < 2) };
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
	const parsed = parseMetricsAndItems(prompt);
	if (!parsed.metrics.length && !parsed.items.length) {
		const ctx = collectContextLines(context);
		for (const l of ctx.conv) { const sub = parseMetricsAndItems(l); parsed.metrics.push(...sub.metrics); parsed.items.push(...sub.items); }
		for (const item of ctx.ledger.slice(0, 6)) parsed.items.push({ id: `d-${parsed.items.length + 1}`, title: item.what.slice(0, 80), detail: item.next ?? (item.due ? `마감 ${item.due}` : "진행 중"), status: item.due ? "warn" : "ok" });
	}
	const seededCount = parsed.metrics.length + parsed.items.length;
	return { data: { metrics: parsed.metrics.slice(0, 12), items: parsed.items.slice(0, 20) }, seededCount, needsEnrichment: seededCount < 2 };
}
function seedReport(prompt: string, context?: SpaceContextPacket): SmartSeedResult {
	const date = new Date().toISOString().slice(0, 10), { metrics } = parseMetricsAndItems(prompt);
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
	const ctx = collectContextLines(context);
	if (ctx.conv.length || ctx.ledger.length) {
		const bullets = [...ctx.ledger.slice(0, 4).map(x => `- ${x.what}${x.due ? ` (${x.due})` : ""}`), ...ctx.conv.slice(-3).map(c => `- ${c.slice(0, 140)}`)];
		if (bullets.length) sections.push({ id: `sec-${sections.length + 1}`, heading: "관련 맥락 및 현황", body: bullets.join("\n") });
	}
	const title = extractCleanTitle(prompt), summary = sections.length ? `${title} 핵심 구성 (${sections.map(s => s.heading).slice(0, 4).join(", ")})` : undefined;
	const rich = sections.filter(s => s.body.trim().length > 0).length;
	return { data: { date, ...(summary ? { summary } : {}), metrics, sections, sources, theme: "clean" }, seededCount: sections.length + metrics.length + sources.length, needsEnrichment: rich < 2 && metrics.length < 2 };
}
function seedDeck(prompt: string): SmartSeedResult {
	const title = extractCleanTitle(prompt), { metrics } = parseMetricsAndItems(prompt);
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
	if (metrics.length) slides.push({ id: `s-${slides.length + 1}`, layout: "stats", title: "핵심 지표", kpis: metrics.slice(0, 4).map(m => ({ label: String(m.label), value: String(m.value), ...(m.unit ? { unit: String(m.unit) } : {}) })) });
	if (slides.length >= 3) slides.push({ id: `s-${slides.length + 1}`, layout: "section", title: "다음 단계 및 Q&A" });
	const rich = slides.filter(s => (Array.isArray(s.bullets) && s.bullets.length > 0) || (Array.isArray(s.kpis) && s.kpis.length > 0)).length;
	return { data: { theme: "clean", slides }, seededCount: Math.max(0, slides.length - 1), needsEnrichment: rich < 2 };
}
export function extractSmartSeed(prompt: string, archetype: SpaceArchetype, context?: SpaceContextPacket): SmartSeedResult {
	const c = String(prompt ?? "").trim();
	const map: Record<SpaceArchetype, () => SmartSeedResult> = {
		compare: () => seedCompare(c, context), planner: () => seedPlanner(c), research: () => seedResearch(c, context),
		dashboard: () => seedDashboard(c, context), report: () => seedReport(c, context), deck: () => seedDeck(c), tracker: () => seedTracker(c, context),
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
		list[idx] = { ...(list[idx] as Record<string, unknown>), [field]: !(list[idx] as Record<string, unknown>)[field] };
		next[key] = list; touched.add(key);
	}
	return { data: next, touchedKeys: [...touched] };
}
