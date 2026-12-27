import { askFault, type AskFault, bareAsk, normalizeAsk, unreadQuestions } from "./ask-normalize.ts";
import { attachNote } from "./attach-lines.ts";
import { msg } from "./i18n.ts";
import { asksLimitStopInChat } from "./limit-ask.ts";
import { asksPersonalInChat } from "./personal-ask.ts";
import type { TurnFacts } from "./orch-state.ts";
import { parseTone } from "./tone.ts";
import { autoReplaceBanned, bannedHits, bannedNote } from "./word-ban.ts";

const returnedAsks = new Set<string>();
const RETURNED_MAX = 500;

const UNCOLLECTED_CUE_RE =
	/(?:미수집|미확인|확인\s*불가|접근\s*불가|봇\s*차단|로그인\s*필요|403\s*(?:차단|오류|에러)|503\s*(?:점검|오류|에러)|\buncollected\b|could\s+not\s+verify|\bbot\s*block)/i;
const DEFINITIVE_CLAIM_RE =
	/(?:확정\s*(?:최저가|결론|최적안)|최저가\s*확정|무조건\s*최저가|guaranteed\s+lowest|definitive\s+(?:lowest|verdict))/gi;
const NEGATION_NEAR_RE =
	/(?:아니|없|불가|어렵|금지|피하|못\s*하|못해|않|아닙|단정[^\n.!?]{0,12}(?:없|금지|불가|않|피)|cannot|can't|never|without|\bno\s+guaranteed|\bnot\s+(?:a\s+)?(?:guaranteed|definitive))/i;
const QUESTION_BOMB_EXEMPT_RE =
	/(?:^|\n)\s*(?:결정\s*:|근거\s*:|>\s*(?:제목|받는이|대상)\s*:)|\[(?:ask|done|fail)\]|\[space:[a-z0-9-]+\]|\[file\]|```/i;
const FIRST_PASS_WORK_RE =
	/(?:정한\s*것\s*:|적용\s*가정|기본\s*가정|비교\s*기준|1일차|1안\b|추천안|초안|총액|견적|검산|1차\s*안|가정\s*기준|first\s+pass|draft|assumed|recommendation)/i;
const QUESTION_LINE_RE =
	/^\s*(?:[-*•]|\d+[.)])?\s*[^\n]{4,160}(?:[?？]|(?:나요|까요|신가요|인지요|알려\s*주세요|말씀해\s*주세요)[.!]?)\s*$/;
const CODE_ANSWER_RE =
	/(?:\.(?:[cm]?[jt]sx?|py|go|rs)\b|\b(?:git\s+(?:diff|commit|push|rebase|merge)|bun\s+test|tsc|PR\s*#?\d+|refactor|stack\s*trace)\b|커밋|머지|테스트\s*통과|리팩토링)/i;
const HUMAN_ONLY_WALL_RE =
	/(?:2FA|OTP|CAPTCHA|본인\s*인증|본인\s*확인|인증\s*(?:번호|단계|을)|직접\s*로그인|로그인\s*필요|결제|송금|이체|서명|신분증|여권|카드\s*번호|열어\s*둔\s*탭|handOff|전화\s*문의|직접\s*방문|\b(?:2fa|otp|captcha|pay|sign|login\s+required)\b)/i;
const IRREVERSIBLE_BOUNDARY_RE =
	/(?:발송|전송|회신|보낼|보내|결제|송금|이체|구매|주문|예약\s*(?:확정|진행|완료|할)|확정|삭제|취소|제출|서명|계약\s*(?:체결|서명|진행|확정)|2FA|본인\s*인증|본인\s*확인|인증\s*(?:번호|단계|을)|로그인|OTP|CAPTCHA|전화|여권|카드\s*번호|신분증|열어\s*둔\s*탭|handOff|\b(?:send|submit|pay|purchase|delete|cancel|confirm\s+booking|sign|login|2fa|otp|captcha)\b)/i;
const DELIVERED_EVIDENCE_RE =
	/(?:https?:\/\/|\n\|[\s:|-]+\||\[space:[a-z0-9-]+\]|\[file\]|\[(?:done|fail)\]|(?:^|\n)\s*(?:근거\s*:|>\s*(?:제목|받는이|대상)\s*:))/i;
const DECISION_CARD_RE = /(?:^|\n)\s*결정\s*:/;
const REFORMAT_FOLLOWUP_PROMPT_RE =
	/(?:위에서|아까|방금|앞에서|이전\s*(?:답변|결과|내용|표)|정리해|요약|추려|표로|다시\s*(?:정리|요약|보여|써|뽑)|한\s*눈에|\b(?:summarize|reformat|as\s+a\s+table|into\s+a\s+table|from\s+above|earlier)\b)/i;
const REVERSIBLE_PERM_BEG_RE =
	/(?:조회|검색|조사|비교|탐색|확인|찾아|알아봐|계산|검산|정리|작성|준비|초안)[^\n.!?]{0,28}(?:해\s*볼까요|해\s*드릴까요|할까요|시작할까요|진행할까요|먼저\s*볼까요|부터\s*볼까요|봐\s*드릴까요)|(?:shall|should)\s+i\s+(?:first\s+)?(?:search|look\s*up|check|compare|research|calculate|draft|start)/i;
const LAZY_BUCK_PASS_RE =
	/(?:공식\s*(?:홈페이지|사이트)|홈페이지|사이트|앱|스카이스캐너|항공사|국가법령정보센터|정부24|포털|링크)[^\n.!?]{0,28}직접\s*(?:확인|검색|조회|알아보|방문|비교|찾아|들어가)|직접\s*(?:검색해\s*보|조회해\s*보|확인해\s*보|알아보시|비교해\s*보)(?:세요|시길|시기|면\s*됩니다|셔야)/i;
const CODE_PROMPT_RE =
	/(?:\.(?:[cm]?[jt]sx?|py|go|rs|sql|sh)\b|\b(?:git\s+(?:diff|commit|push|rebase|merge|status|branch)|bun\s+(?:test|run)|tsc|eslint|PR\s*#?\d+|pull\s+request|stack\s*trace|dotz_lane|lane:[a-z0-9_-]+)\b|커밋|푸시|머지|브랜치|리팩토링|테스트\s*(?:실행|고쳐|추가|통과)|코드\s*(?:수정|리뷰|작성|분석)|버그\s*(?:수정|고쳐))/i;
const HOUSEKEEPING_TOOLS = new Set(["todo", "todowrite", "todoread", "dotz_send", "mcp__dotz__dotz_send"]);
const ESTIMATE_CAVEAT_RE =
	/(?:추정치|대략적|기억\s*기준|개략|참고용\s*예시|별도\s*(?:조회|확인)\s*필요|미확인\s*추정|\b(?:rough\s+estimate|from\s+memory|unverified\s+estimate|illustrative\s+only)\b)/i;
const CLAIMED_LIVE_CHECK_RE =
	/(?:(?:직접\s*)?(?:확인|조회|검색)\s*(?:해\s*본|한)?\s*결과|공식\s*(?:사이트|홈페이지|안내)\s*(?:확인|조회)\s*결과|실시간\s*(?:가격|요금|운임|환율|좌석|잔여)|현재\s*최저가|조문\s*(?:확인|조회)\s*결과|메일\s*(?:확인|조회)\s*결과|일정\s*(?:확인|조회)\s*결과|\b(?:checked\s+the\s+(?:official|latest|live)|verified\s+(?:online|on\s+the\s+official))\b)/i;
const LIVE_LOOKUP_PROMPT_RE =
	/(?:확인|조회|비교|검색|최신|현재|올해|20\d{2}|견적|최저가|요금|가격|환율|세액공제|소득공제|법령|조문|항공|호텔|숙소|일정|메일|\b(?:verify|check|latest|current|compare|quote|fare|price|rate|tax|law|schedule|mail)\b)/i;
const CALC_VERDICT_RE =
	/(?:총\s*(?:비용|금액|주거비|예산|지출)|순\s*비용|실질\s*(?:비용|총비용|부담)|세후\s*(?:총|순|실질|차액|유리)|월\s*상환|실수령|총액|합계|차액|유리합니다|저렴합니다|\b(?:net\s+cost|total\s+cost|after-tax\s+(?:total|cost|savings))\b)/i;
const AMOUNT_TOKEN_RE =
	/(?:(?:₩|\$|€|£|¥)\s*\d[\d,.]*|\d[\d,.]*\s*(?:억\s*원|억원|억|만\s*원|만원|천\s*원|천원|원|엔|달러|유로|%|KRW|USD|JPY|EUR))/gi;
const PREMATURE_SURRENDER_RE =
	/(?:확인할\s*수\s*없|확인\s*불가|접근(?:이|을)?\s*(?:제한|차단|불가)|조회할\s*수\s*없|조회\s*불가|찾을\s*수\s*없|알아볼\s*수\s*없|가져올\s*수\s*없|추후\s*다시\s*시도|\b(?:unable\s+to\s+(?:verify|access|fetch|check)|cannot\s+(?:access|verify|retrieve))\b)/i;

function countDistinctAmounts(text: string): number {
	const seen = new Set<string>();
	for (const m of text.matchAll(AMOUNT_TOKEN_RE)) {
		seen.add(m[0].replace(/\s+/g, "").toLowerCase());
	}
	return seen.size;
}

function isReformatOrPastedDataPrompt(promptText?: string): boolean {
	if (!promptText) return false;
	if (REFORMAT_FOLLOWUP_PROMPT_RE.test(promptText)) return true;
	if (/\n\|[\s:|-]+\|/.test(promptText)) return true;
	return countDistinctAmounts(promptText) >= 3;
}

function hasMultiRowNumericTable(text: string): boolean {
	if (!/\n\|[\s:|-]+\|/.test(text)) return false;
	let dataRows = 0;
	for (const line of text.split(/\r?\n/)) {
		if (!/^\s*\|.*\|\s*$/.test(line)) continue;
		if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
		if (AMOUNT_TOKEN_RE.test(line)) dataRows++;
		AMOUNT_TOKEN_RE.lastIndex = 0;
	}
	return dataRows >= 3;
}

/**
 * High-precision orchestrator final-answer guard for non-coding missions: catches (1) claiming a definitive lowest/final
 * verdict in the same answer that admits uncollected/unverified sources, (2) zero-work question bombs (4+ questions),
 * (3) asking permission (even via a decision card) to execute reversible research/lookup/draft steps, (4) handing
 * reversible web/doc lookups back to the owner ('직접 확인해 보세요') without evidence or a real blocker, and when
 * turn execution telemetry (`facts`) is supplied: (5) zero-tool fabricated live verification or multi-number math totals,
 * and (6) giving up after only 1 failed tool attempt without pivoting.
 * Never triggers on coding answers/prompts, worker-woken synthesis, negated caveats, or genuine irreversible/human-only gates.
 */
export function nonCodingAnswerNote(text: string, facts?: TurnFacts): string | undefined {
	if (CODE_ANSWER_RE.test(text)) return undefined;
	if (facts?.promptText && CODE_PROMPT_RE.test(facts.promptText)) return undefined;
	const plain = text.replace(/```[\s\S]*?```/g, " ").replace(/^\s*>.*$/gm, " ");
	if (UNCOLLECTED_CUE_RE.test(plain)) {
		for (const m of plain.matchAll(DEFINITIVE_CLAIM_RE)) {
			const idx = m.index ?? 0;
			const start = Math.max(0, plain.lastIndexOf("\n", idx) + 1, idx - 48);
			const nextNl = plain.indexOf("\n", idx + m[0].length);
			const end = Math.min(plain.length, nextNl >= 0 ? nextNl : plain.length, idx + m[0].length + 48);
			const clause = plain.slice(start, end);
			if (!NEGATION_NEAR_RE.test(clause)) {
				return "[dotz gateway] Your answer cites uncollected/unverified sources while also claiming a definitive lowest/final verdict. That answer was held back and not delivered: replace the definitive claim with a provisional verdict naming the uncollected sources and send the answer again.";
			}
		}
	}
	if (
		!IRREVERSIBLE_BOUNDARY_RE.test(text) &&
		!FIRST_PASS_WORK_RE.test(text) &&
		!DELIVERED_EVIDENCE_RE.test(text) &&
		!DECISION_CARD_RE.test(text) &&
		REVERSIBLE_PERM_BEG_RE.test(plain)
	) {
		return "[dotz gateway] Your answer asks permission to run reversible research, lookup, comparison, calculation, or draft work without delivering results first. That answer was held back and not delivered: do the reversible work now with your tools and return the completed result; pause only at irreversible external actions (send, pay, book, delete, 2FA).";
	}
	if (
		!HUMAN_ONLY_WALL_RE.test(text) &&
		!UNCOLLECTED_CUE_RE.test(plain) &&
		!DELIVERED_EVIDENCE_RE.test(text) &&
		!FIRST_PASS_WORK_RE.test(text) &&
		LAZY_BUCK_PASS_RE.test(plain)
	) {
		return "[dotz gateway] Your answer hands a reversible public/web lookup back to the owner ('직접 확인/검색') without first verifying it with tools or naming a real human-only blocker. That answer was held back and not delivered: fetch and verify the primary source yourself (web_search, aside repl, zele, bun -e) and return the actual findings, or report the exact blocker after trying.";
	}
	if (facts && !facts.workerSpawned) {
		const noSubstantiveTool = facts.toolCalls === 0 || facts.tools.every(t => HOUSEKEEPING_TOOLS.has(t));
		if (noSubstantiveTool && !UNCOLLECTED_CUE_RE.test(plain) && !ESTIMATE_CAVEAT_RE.test(plain)) {
			const wantsLive = !facts.promptText || LIVE_LOOKUP_PROMPT_RE.test(facts.promptText);
			const reformatFollowup = isReformatOrPastedDataPrompt(facts.promptText);
			if (CLAIMED_LIVE_CHECK_RE.test(plain) || (wantsLive && !reformatFollowup && hasMultiRowNumericTable(text))) {
				return "[dotz gateway] You ran no verification tool in this turn, yet your answer presents checked live results or a multi-row numeric comparison table. That answer was held back and not delivered: verify the primary sources with tools now (web_search, aside repl, zele, read, bun -e) and answer from real observations, or explicitly mark unverified estimates.";
			}
			if (facts.toolCalls === 0 && !reformatFollowup && CALC_VERDICT_RE.test(plain) && countDistinctAmounts(plain) >= 4) {
				return "[dotz gateway] You ran no calculation tool in this turn, yet your answer reports multi-item financial/numeric totals. That answer was held back and not delivered: verify the arithmetic with a short `bun -e` or `eval` script now and return the verified numbers.";
			}
		}
		if (
			facts.toolCalls === 1 &&
			facts.toolErrors >= 1 &&
			!HUMAN_ONLY_WALL_RE.test(text) &&
			!DELIVERED_EVIDENCE_RE.test(text) &&
			!FIRST_PASS_WORK_RE.test(text) &&
			PREMATURE_SURRENDER_RE.test(plain)
		) {
			return "[dotz gateway] Only 1 tool attempt ran and errored before giving up. That answer was held back and not delivered: pivot to at least 1-2 alternative routes (alternate query, official page via `aside repl`, API/PDF, or another source) and report what each route returned before concluding blocked.";
		}
	}
	if (!QUESTION_BOMB_EXEMPT_RE.test(text) && !FIRST_PASS_WORK_RE.test(text)) {
		let qLines = 0;
		for (const line of text.split(/\r?\n/)) {
			if (QUESTION_LINE_RE.test(line)) qLines++;
		}
		if (qLines >= 4) {
			return "[dotz gateway] Your answer asks 4+ questions without delivering a first pass. That answer was held back and not delivered: make explicit reasonable assumptions from memory/mail/calendar, deliver a concrete first-pass result or draft now, and surface only the 1-2 decision-flipping forks.";
		}
	}
	return undefined;
}

export function askFaultNote(fault: AskFault, text: string): string {
	switch (fault.kind) {
		case "unread":
			return msg().askUnread(fault.questions, text);
		case "broken":
			return msg().askBrokenRefused(fault.heads, text);
		case "title":
			return msg().askTitleRefused(fault.title, text);
		case "long":
			return msg().askLongTitleRefused(fault.title, text);
		case "lead":
			return msg().askLeadRefused(fault.cards, text);
		case "packed":
			return msg().askPackedRefused(fault.label, text);
		case "prose":
			return msg().askProseRefused(fault.line, text);
	}
}

export function askReviewNote(text: string): string | undefined {
	const normalized = normalizeAsk(text);
	const body = parseTone(normalized).text;
	if (bareAsk(normalized)) {
		const unread = unreadQuestions(normalized);
		return unread.length ? msg().askUnread(unread, body) : msg().askAnswerRefused(body);
	}
	const fault = askFault(normalized);
	return fault ? askFaultNote(fault, body) : undefined;
}

export function askSendNote(text: string): string | undefined {
	const normalized = normalizeAsk(text);
	const body = parseTone(normalized).text;
	let note: string | undefined;
	if (bareAsk(normalized)) {
		const unread = unreadQuestions(normalized);
		note = unread.length ? msg().askUnread(unread, body) : msg().askAnswerRefused(body);
	} else {
		const fault = askFault(normalized);
		if (fault && (fault.kind === "unread" || fault.kind === "broken" || fault.kind === "prose")) note = askFaultNote(fault, body);
	}
	if (!note) return undefined;
	const key = `${text.length}:${text.trim().slice(0, 200)}`;
	if (returnedAsks.has(key)) return undefined;
	returnedAsks.add(key);
	if (returnedAsks.size > RETURNED_MAX) returnedAsks.delete(returnedAsks.values().next().value!);
	return note;
}

export function answerReview(
	canTake: () => boolean,
	turnFacts?: () => TurnFacts | undefined,
): (text: string, target?: string, askOnly?: boolean) => string | undefined {
	return (text, target, askOnly = false) => {
		if (!canTake()) return undefined;
		if (!askOnly) {
			const fixed = autoReplaceBanned(text);
			const hits = fixed.remaining.length ? fixed.remaining : (fixed.replaced.length ? [] : bannedHits(text));
			if (hits.length) return `[dotz gateway] ${bannedNote(hits)} That answer was held back and not delivered: send the whole answer again with only those words changed.`;
			if (asksPersonalInChat(text)) return `${msg().personalAskNote} That answer was held back and not delivered: ask through dotz_auth instead of chat.`;
			if (asksLimitStopInChat(text)) return `${msg().limitStopAskNote} That answer was held back and not delivered: remove the limit-stop question and send the answer again.`;
			const missingAttach = attachNote(text);
			if (missingAttach) return missingAttach;
		}
		if (target === "worklog") return undefined;
		if (!askOnly) {
			const nonCoding = nonCodingAnswerNote(text, turnFacts?.());
			if (nonCoding) return nonCoding;
		}
		return askReviewNote(text);
	};
}
