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
	convCooldowns?: Record<string, number>;
};

type ConvCooldown = {
	key: string;
	at: number;
};

const STORE_FILE = "spaces-proactive.json";
const MAX_PROMOTIONS_PER_DAY = 1;
const DEFAULT_DISMISS_MS = 14 * 24 * 3600_000;
const CONV_COOLDOWN_MS = 24 * 3600_000;
const DAY_MS = 86_400_000;
const MIN_OWNER_CHARS = 15;
const MIN_COMBINED_CHARS = 160;
const MIN_COMBINED_BYTES = 240;

const sessionPromotions = new Map<string, Map<string, Set<string>>>();
const sessionConvCooldowns = new Map<string, Map<string, ConvCooldown>>();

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

const NEGATIVE_DOMAIN_PATTERNS: readonly RegExp[] = [
	/\b(?:git\s+(?:status|diff|commit|push|pull|rebase|merge|checkout|branch|stash|log|reset|cherry-pick)|force\s+push|pull\s+request|merge\s+conflict|stack\s*trace|traceback|typescript|javascript|eslint|biome|tsc|bunx?|npm|pnpm|yarn|pytest|jest|vitest|dockerfile|kubernetes|kubectl|systemd|launchctl|systemctl|stdout|stderr|exit\s+code|segfault|typeerror|referenceerror|syntaxerror|refactor(?:ing)?|cherry-pick|hotfix|ci\/cd|cli|daemon|webhook|localhost|127\.0\.0\.1|debugging|bug\s*fix|unit\s+tests?)\b/i,
	/\b(?:git|commit|rebase)\b|(?:^|[\s(])PR\s*#?\d+|\bPR\s*(?:리뷰|머지|생성|올려|확인|체크|코멘트)|\b(?:fix\s+(?:the\s+)?(?:bug|error|test|build)|run\s+(?:tests?|build)|build\s+(?:failed|error|broken)|deploy(?:ment)?\s+(?:failed|error|pipeline|script)|hook\s+(?:failed|blocked|error|script)|push\s+to\s+(?:main|master|origin|remote)|(?:new|feature)\s+branch)\b/i,
	/커밋|리베이스|브랜치|푸시\s*해|풀\s*리퀘스트|스택\s*트레이스|디버깅|디버그|리팩토링|타입\s*에러|린트|컴파일|dotz\s*게이트웨이|(?:dotz\s*)?게이트웨이\s*(?:재시작|로그|중단|오류|버그|죽|멈춤|설치|설정|포트|restart|crash|log|status)|데몬|워커\s*세션|서브에이전트|하네스/i,
	/(?:버그|에러|오류)\s*(?:수정|고쳐|찾아|원인|해결|발생|로그|메시지|리포트|나|떠|떴|재현)|(?:코드|함수|모듈)\s*(?:수정|리뷰|변경|확인|분석|리팩토링)|(?:로그|훅|hook)\s*(?:확인|분석|봐줘|출력|실행|오류)|(?:테스트|빌드|배포)\s*(?:돌려|실행|통과|실패|깨|수정|추가|작성|오류|에러|확인|파이프라인|스크립트|해\s*줘|해줘|완료)/i,
	/(?:^|\s)(?:hub|web|src|lib|packages|extension|features)\/[a-z0-9._/-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|sh)\b|```(?:ts|tsx|typescript|js|jsx|javascript|sh|bash|zsh|diff|py|python|go|rust|sql)\b|\bat\s+\S+\s*\([^)]+:\d+:\d+\)/im,
	/(?:메일|이메일|카톡|카카오톡|댓글|문자|슬랙|디스코드)\s*(?:답장|회신|초안|보내|발송|확인|읽어|정리|검색|달아)|답장\s*(?:초안|보내|써\s*줘|작성|해\s*줘|문구)|\b(?:reply\s+draft|draft\s+(?:a\s+)?(?:mail|email|reply)|zele\s+(?:mail|cal))\b/i,
	/(?:오늘|내일|이번\s*주)\s*(?:날씨|일정\s*(?:알려|확인|뭐|있어)|몇\s*시)|날씨\s*(?:알려|어때|확인|예보)|지금\s*몇\s*시|현재\s*시각|캘린더\s*(?:확인|조회|알려)|\b(?:weather\s+(?:forecast|today|tomorrow)|what\s+time\s+is\s+it)\b/i,
	/(?:로그인|인증)\s*(?:해줘|확인|실패|끊|다시|세션|토큰|만료|코드|2차)|토큰\s*(?:발급|갱신|만료|확인|사용량|감사|오류)|(?:앱|시스템|계정|보안|알림|dotz|게이트웨이|환경|oauth)\s*설정\s*(?:변경|바꿔|확인|초기화|파일)|설정\s*(?:파일|초기화|값\s*변경)|환경\s*변수|비밀번호|패스워드|api\s*키|\b(?:oauth|2fa|otp|jwt|apikey|api_key|dotenv|settings\.json|config\.json|token[- ]audit|(?:update|edit|check|change)\s+(?:the\s+)?(?:settings|config)|(?:login|auth|token)\s+(?:expired|failed|error|refresh|broken))\b/i,
	/\[dotz\s+(?:reflect|doctor|watch|keepalive|token-audit)\]|\[(?:alert|watch|doctor|reflect|keepalive)\]|\b(?:dotz_watch|dotz_auth|dotz_lane|dotz_channel|dotz_ledger|dotz_recall|dotz\s+(?:doctor|reflect|watch|restart|status)|watch\s+alerts?|health\s*check)\b|모니터링\s*\d+\s*건\s*(?:정상|이상\s*없|오류\s*없|알림)|워치\s*(?:알림|상태|확인|정상)|정상\s*작동|이상\s*없음|헬스\s*체크/i,
];

function isExcludedDomain(text: string): boolean {
	for (const re of NEGATIVE_DOMAIN_PATTERNS) {
		re.lastIndex = 0;
		if (re.test(text)) return true;
	}
	return false;
}

function collectListItems(text: string): Set<string> {
	const items = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const m = /^\s*(?:[-*•]\s+(?:\[\s*[xX ]?\s*\]\s+)?|\[\s*[xX ]?\s*\]\s+|\d+[.)]\s+)(.+)$/.exec(line);
		if (!m) continue;
		const body = m[1]!.trim().toLowerCase();
		if (body.length >= 2) items.add(body);
	}
	return items;
}

function collectHeadings(text: string): Set<string> {
	const headings = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const m = /^\s*#{1,4}\s+(.+)$/.exec(line);
		if (!m) continue;
		const body = m[1]!.trim().toLowerCase();
		if (body.length >= 2) headings.add(body);
	}
	return headings;
}

function hasDeckStructure(text: string): boolean {
	const slides = new Set(
		(text.match(/(?:슬라이드|장표|slide)\s*#?\s*\d+/gi) ?? []).map(x => x.toLowerCase().replace(/\s+/g, "")),
	);
	if (slides.size >= 2) return true;
	const pageMarkers = new Set((text.match(/(?:^|\n)\s*\d+\s*장\s*[:：-]/gm) ?? []).map(x => x.trim()));
	if (pageMarkers.size >= 2) return true;
	return collectHeadings(text).size >= 2 || collectListItems(text).size >= 2;
}

function hasReportStructure(text: string): boolean {
	if (collectHeadings(text).size >= 2) return true;
	const sections = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const m = /^\s*(?:\d+[.)]\s+\*\*[^*]{2,}\*\*|(?:요약|배경|분석|현황|원인|결론|제언|시사점|권고안|로드맵|실행\s*계획|executive\s+summary|background|analysis|conclusion|recommendations?)\s*[:：])/i.exec(line);
		if (m) sections.add(m[0].trim().toLowerCase());
	}
	return sections.size >= 2 || collectListItems(text).size >= 3;
}

function hasPlannerStructure(text: string): boolean {
	const koDays = new Set((text.match(/\d+\s*일차/g) ?? []).map(x => x.replace(/\s+/g, "")));
	const enDays = new Set((text.match(/\bday\s*\d+\b/gi) ?? []).map(x => x.toLowerCase().replace(/\s+/g, "")));
	const times = new Set(text.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g) ?? []);
	const multiNight = /(?:^|[^\d])([1-9]\d*)\s*박\s*([2-9]\d*)\s*일/.test(text);
	const listCount = collectListItems(text).size;
	return (
		koDays.size >= 2 ||
		enDays.size >= 2 ||
		times.size >= 3 ||
		(multiNight && (times.size >= 2 || listCount >= 3 || koDays.size >= 1 || enDays.size >= 1))
	);
}

function hasCompareStructure(text: string): boolean {
	const hasVs = /\S+\s+\bvs\.?\b\s+\S+/i.test(text);
	const candMatches = text.match(/(?:후보|옵션|모델|안)\s*[A-Za-z0-9가-힣]/g) ?? [];
	const distinctCands = new Set(candMatches.map(x => x.replace(/\s+/g, "").toLowerCase()));
	const hasProsAndCons = /(?:장점|\bpros\b)/i.test(text) && /(?:단점|\bcons\b)/i.test(text);
	const priceOrScore = text.match(/(?:\d[\d,.]*\s*(?:만원|억원|원|달러|엔|유로|점|\/10|\/5)|\$\s*\d[\d,.]*)/gi) ?? [];
	const distinctPrices = new Set(priceOrScore.map(x => x.replace(/\s+/g, "").toLowerCase()));
	const listCount = collectListItems(text).size;
	const tableRows = text
		.split(/\r?\n/)
		.filter(line => /^\s*\|.+\|.+\|\s*$/.test(line) && !/^\s*\|[\s:-]+(?:\|[\s:-]+)+\|\s*$/.test(line)).length;
	return (
		tableRows >= 3 ||
		(listCount >= 3 && distinctPrices.size >= 2) ||
		(hasVs && (hasProsAndCons || distinctPrices.size >= 2 || distinctCands.size >= 2 || listCount >= 2)) ||
		(distinctCands.size >= 2 && (hasProsAndCons || distinctPrices.size >= 2 || listCount >= 2)) ||
		(hasProsAndCons && distinctPrices.size >= 2)
	);
}

function hasTrackerStructure(text: string): boolean {
	if (collectListItems(text).size >= 3) return true;
	const priced = new Set<string>();
	for (const m of text.matchAll(/(?:^|[\s,;/·(])([가-힣A-Za-z][가-힣A-Za-z0-9]{0,16})\s*[:：]?\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(?:만\s*원|만원|만|천원|원|달러|USD|\$)/gi)) {
		const label = m[1]!.trim().toLowerCase();
		if (label.length >= 2 && !/^(?:총|합계|예산|매월|월|총합)$/.test(label)) priced.add(label);
	}
	return priced.size >= 3;
}

function hasResearchStructure(text: string): boolean {
	const urls = new Set(
		(text.match(/https?:\/\/[^\s)>"'\]`]+/gi) ?? []).map(u => u.replace(/[.,;:!?]+$/, "").toLowerCase()),
	);
	if (urls.size >= 2) return true;
	const titledRefs = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const m = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/.exec(line);
		if (!m) continue;
		const body = m[1]!.trim();
		if (body.length >= 8 && /(?::|：|\s[-—–]\s|출처|참고|논문|기사|벤치마크|보고서|https?:\/\/|\[.+\])/.test(body)) {
			titledRefs.add(body.toLowerCase());
		}
	}
	return titledRefs.size >= 3;
}

function hasDashboardStructure(text: string): boolean {
	const metrics = new Set<string>();
	for (const m of text.matchAll(/(?:\d+(?:\.\d+)?%?\s*(?:→|->)\s*\d+(?:\.\d+)?%?|\d+(?:,\d{3})*(?:\.\d+)?\s*(?:%|ms|초|건|명|원|만원|억원|배|회|req\/s|rps|qps))/gi)) {
		metrics.add(m[0].toLowerCase().replace(/\s+/g, ""));
	}
	return metrics.size >= 3;
}

type RuleDef = {
	archetype: SpaceArchetype;
	ownerIntent: RegExp;
	hasStructure: (text: string) => boolean;
	defaultTitle: string;
	reason: string;
};

const RULES: readonly RuleDef[] = [
	{
		archetype: "deck",
		ownerIntent: /발표\s*자료|발표자료|슬라이드|피피티|프레젠테이션|피치\s*덱|피치덱|\bpptx?\b|\bslide\s*deck\b|\bpitch\s*deck\b|\bpresentation\b/gi,
		hasStructure: hasDeckStructure,
		defaultTitle: "발표 슬라이드",
		reason: "장표별 핵심 내용과 발표자 노트를 슬라이드 덱 스페이스로 깔끔하게 구성할 수 있어요",
	},
	{
		archetype: "report",
		ownerIntent: /(?:분석|결과|경영|분기|월간|주간|시장|비용|기술|조사|최종)\s*보고서|보고서\s*(?:작성|만들|정리|써|초안|구성)|(?:분석|결과|경영|분기|월간|주간|시장|비용|기술|조사|최종)\s*리포트|리포트\s*(?:작성|만들|정리|써|초안|구성)|기획서|제안서|백서|\b(?:whitepaper|proposal|analysis\s+report|executive\s+report)\b/gi,
		hasStructure: hasReportStructure,
		defaultTitle: "분석 리포트",
		reason: "구조화된 보고서를 리포트 스페이스로 정리하면 목차와 차트, 인쇄까지 한 번에 볼 수 있어요",
	},
	{
		archetype: "planner",
		ownerIntent: /여행\s*(?:일정|계획표|일정표)|일정표|출장\s*일정표|\bitinerary\b|\btrip\s+plan\b|\btravel\s+(?:plan|itinerary)\b/gi,
		hasStructure: hasPlannerStructure,
		defaultTitle: "일정 플래너",
		reason: "일자별 일정과 동선을 스페이스로 정리하면 수정과 체크가 훨씬 편해요",
	},
	{
		archetype: "compare",
		ownerIntent: /비교표|가격\s*비교표|후보\s*비교|표로\s*비교|비교해서\s*(?:고르|결정|선택|정하)|\bcomparison\s*(?:table|chart|matrix)\b/gi,
		hasStructure: hasCompareStructure,
		defaultTitle: "후보 비교표",
		reason: "후보별 가격과 장단점을 비교표 스페이스로 모아두면 결정하기 쉬워요",
	},
	{
		archetype: "tracker",
		ownerIntent: /체크\s*리스트|체크리스트|준비물|패킹\s*리스트|트래커|(?:지출|비용|고정비|구독|가계부|예산)\s*(?:추적|트래킹|관리)(?:\s*(?:할래|하고\s*싶|해\s*줘|해줘|표|보드))|\b(?:checklist|packing\s+list|(?:task|expense|budget|subscription|habit|spending)\s+tracker)\b/gi,
		hasStructure: hasTrackerStructure,
		defaultTitle: "체크리스트",
		reason: "항목별 완료 여부와 기한을 체크리스트 스페이스에서 바로 관리할 수 있어요",
	},
	{
		archetype: "research",
		ownerIntent: /리서치\s*(?:정리|자료|노트|스페이스)|\bresearch\s+(?:notes?|collection|summary)\b/gi,
		hasStructure: hasResearchStructure,
		defaultTitle: "리서치 노트",
		reason: "조사한 자료와 출처를 태그별 리서치 스페이스로 모아두면 다시 찾기 쉬워요",
	},
	{
		archetype: "dashboard",
		ownerIntent: /대시보드|\bdashboard\b/gi,
		hasStructure: hasDashboardStructure,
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
	if (!existsSync(p)) return { dismissed: {}, dailyPromotions: {}, convCooldowns: {} };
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
		const convCooldowns: Record<string, number> = {};
		if (raw.convCooldowns && typeof raw.convCooldowns === "object") {
			for (const [k, v] of Object.entries(raw.convCooldowns)) {
				if (typeof v === "number" && Number.isFinite(v) && v > nowMs) convCooldowns[k] = v;
			}
		}
		return { dismissed, dailyPromotions, convCooldowns };
	} catch (err) {
		void err;
		return { dismissed: {}, dailyPromotions: {}, convCooldowns: {} };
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

function sessionConvMap(dataDir: string): Map<string, ConvCooldown> {
	const rootKey = resolve(dataDir);
	let byConv = sessionConvCooldowns.get(rootKey);
	if (!byConv) {
		byConv = new Map();
		sessionConvCooldowns.set(rootKey, byConv);
	}
	return byConv;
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
	const ownerMsg = (rule ? owners.find(m => { rule.ownerIntent.lastIndex = 0; return rule.ownerIntent.test(m.text); }) : undefined) ?? owners[0];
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
	enabled?: boolean;
}): SpacePromotion | null {
	if (opts.enabled === false) return null;
	const nowMs = opts.now ?? Date.now();
	const nonEmpty = (opts.messages ?? []).filter(m => typeof m.text === "string" && m.text.trim().length > 0);
	if (nonEmpty.length < 2) return null;

	const recent = nonEmpty.slice(-10);
	const cleanMsgs = recent.filter(m => !/\[space:[a-z0-9][a-z0-9-]{0,39}\]/i.test(m.text));
	const scope = cleanMsgs.length >= 2 ? cleanMsgs : recent;
	if (scope.length < 2) return null;

	const ownerMsgs = scope.filter(m => m.role === "owner" || m.role === "user").slice(-4);
	if (!ownerMsgs.some(m => stripSpaceMarkers(m.text).length >= MIN_OWNER_CHARS)) return null;

	const ownerCombined = ownerMsgs.map(m => stripSpaceMarkers(m.text)).filter(Boolean).join("\n");
	const combined = scope.map(m => stripSpaceMarkers(m.text)).filter(Boolean).join("\n");
	if (combined.length < MIN_COMBINED_CHARS || Buffer.byteLength(combined) < MIN_COMBINED_BYTES) return null;
	if (isExcludedDomain(combined)) return null;

	let best: { rule: RuleDef; score: number } | null = null;
	for (const rule of RULES) {
		rule.ownerIntent.lastIndex = 0;
		const intentMatches = ownerCombined.match(rule.ownerIntent) ?? [];
		const uniqueIntent = new Set(intentMatches.map(x => x.trim().toLowerCase())).size;
		if (uniqueIntent === 0) continue;
		if (!rule.hasStructure(combined)) continue;
		const score = uniqueIntent * 3;
		if (!best || score > best.score) best = { rule, score };
	}
	if (!best) return null;

	const matchedText = scope
		.filter(m => {
			best!.rule.ownerIntent.lastIndex = 0;
			return best!.rule.ownerIntent.test(m.text) || best!.rule.hasStructure(m.text);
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
	if ((store.convCooldowns?.[opts.conv] ?? 0) > nowMs) return null;

	const convMap = sessionConvMap(opts.dataDir);
	const prevConv = convMap.get(opts.conv);
	if (prevConv && nowMs >= prevConv.at && nowMs - prevConv.at < CONV_COOLDOWN_MS && prevConv.key !== key) {
		return null;
	}

	const day = localDayKey(nowMs);
	const persistedToday = store.dailyPromotions[day] ?? [];
	const memSet = sessionDaySet(opts.dataDir, day);
	const merged = new Set([...persistedToday, ...memSet]);
	if (!merged.has(key)) {
		if (merged.size >= MAX_PROMOTIONS_PER_DAY) return null;
		memSet.add(key);
	}
	if (!prevConv || prevConv.key !== key || nowMs < prevConv.at || nowMs - prevConv.at >= CONV_COOLDOWN_MS) {
		convMap.set(opts.conv, { key, at: nowMs });
	}

	return {
		key,
		conv: opts.conv,
		archetype: best.rule.archetype,
		title,
		reason: best.rule.reason,
		prompt: `방금 나눈 대화를 바탕으로 "${title}" ${best.rule.archetype} 스페이스를 만들어 주세요.`,
		confidence: "high",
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
	const promoMatch = /^promote:(.+):(?:planner|compare|tracker|research|dashboard|report|deck):[^:]+$/.exec(cleanKey);
	if (promoMatch) {
		const conv = promoMatch[1]!;
		store.convCooldowns ??= {};
		const cooldownUntil = nowMs + Math.min(durationMs, CONV_COOLDOWN_MS);
		store.convCooldowns[conv] = Math.max(store.convCooldowns[conv] ?? 0, cooldownUntil);
	}
	saveStore(dataDir, store);
}
