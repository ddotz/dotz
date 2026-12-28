// The one shape of "ask the owner before anything is sent": a mail reply or send, an SNS comment, reply or post, a chat message.
// The features build the asking message with draftApprovalBlock; the gateway reads it back with parseDraftApproval, so the bell shows
// the draft itself and the bottom sheet offers 1) send 2) change 3) do not send. A pick maps to an action with draftActionOf.
//
//   > 받는이: <recipient or target>          (label: 받는이 | 대상 | 대화방, one line; a mail's 받는 사람 may be a comma list)
//   > 참조: <addresses>                      (optional, a mail that goes to 참조 as well, one comma list)
//   > 제목: <subject>                        (optional)
//   > 첨부: <name> (<size>)                  (optional, one line per file that goes out; "> 첨부: 없음" = the mail it answers had files and this
//                                            reply carries none, so the owner sees they are not included)
//   > 본문: <first line of the body>         (a session may label the body instead of the blank ">" line; 첨부 and the other fields may follow it. splitDraft reads every order)
//   > 이어서: <what it follows> (<link>)  (optional, a draft made as a follow-up of an approved action, e.g. "댓글 답글에 이어서" + the comment's link)
//   > 규칙: <name>                         (optional, the 자동 초안 규칙 that drafted it: the card's badge)
//   >
//   > <body, every line quoted>
//   >                                       (optional second part, a mail that goes out with a comment reply and is approved by the same pick:)
//   > 함께 보낼 메일
//   > 받는이: <address>   > 제목: <subject>   > 첨부: <name> (<size>)   >   > <mail body, every line quoted>
//   결정: <question> (<ref>)                 (ref = the id the approve command takes: draft id, job id, draft code)
//   **1) 보내기**
//   <what happens>
//   **2) 고치기 …**   **3) 보내지 않기** ...
//
// 2) 고치기 is an option that needs detail (hub/choices.ts detailOf; the bot's own mark is a trailing " …" on the name): the web sheet and the
// Discord modal ask for the change first, and the answer is "2) 고치기 - <change>".
// The answer comes back as the owner's own inbox message with picks [{q: "<question> (<ref>)", n, label}] (hub/notices.ts answerDecision),
// which is what the per-feature approval checks read (hub/kakao/send.ts verdict, orchestrator turn "결정 답: ... → 1) 보내기").
import { isSealed, readSealKey } from "./approval-seal.ts";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { withFileWords } from "./auto-attach.ts";
import { ENGLISH_NOUN, FILE_NOUN, NO_CLAIM } from "./attach-claim.ts";
import { claimPlace, ownWords, promisesAttachment } from "./attach-check.ts";
import { mailLineText, type DraftBrief } from "./mail-lines.ts";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { DECISION_HEAD, issueBlock, parseDecisions } from "./choices.ts";
import type { DraftView, FileShown } from "./reply-types.ts";

export const DRAFT_SEND = "보내기";
export const DRAFT_EDIT = "고치기";
export const DRAFT_DROP = "보내지 않기";
// Send modes a card may add after the three (`sendModes`): send one part of a reply + mail card, or say in your own words how to send it.
// The numbers 1-3 never move; these come after, and the free-text one is marked ` …` so the web and Discord ask for the text.
export const DRAFT_ONLY_MAIN = "답글만 보내기";
export const DRAFT_ONLY_MAIN_AS_IS = "답글만 이대로 보내기";
export const DRAFT_ONLY_MAIL = "메일만 보내기";
export const DRAFT_ONLY_MAIL_AS_IS = "메일만 이대로 보내기";
export const DRAFT_OWN = "어떻게 보낼지 직접 입력";
// A mail whose words and files disagree (hub/attach-check.ts) is not sent by 1) 보내기; its card carries the finding on one line and this 4th option,
// which sends it as it is. The refused send starts its text with ATTACH_REFUSED.
export const DRAFT_AS_IS = "이대로 보내기";
export const DRAFT_SKIP = "답장 안 함";
/** Recorded by the gateway when the owner cancels inside the send window: the latest word, so the old 보내기 no longer lets a CLI send. */
export const DRAFT_UNDO = "보내기 취소";
/** Recorded by the gateway when the owner saves his own text (직접 고치기): a change like 고치기, so an older 보내기 no longer lets a CLI send. Not a card option. */
export const DRAFT_HAND_EDIT = "직접 고치기";
export const ATTACH_MARK = "-# ⚠️ 첨부 확인: ";
export const ACCOUNT_MARK = "-# 보내는 계정: ";
export const NO_SEND_MARK = "-# 보내기 없음: ";
export const ATTACH_REFUSED = "첨부를 확인해 주세요:";
// The send-time lint (placeholder, forbidden expression, recipient) refused the mail; the findings follow.
export const LINT_REFUSED = "보내기 직전 검사에서 걸려서 보내지 않았어요:";
// The refusal says how to go on from any screen: Discord's buttons are spent by the pick that was refused, a typed "이대로 보내" answers too (draftVerdict).
export const ATTACH_AS_IS_HINT = "그래도 보내려면 카드에서 '이대로 보내기'를 고르거나 '이대로 보내'라고 답해 주세요";
const ATTACH_HELD = ". 첨부가 맞을 때까지는 보내지 않아요";
const asIsResult = (withMail: boolean) => (withMail ? "첨부가 맞지 않아도 답글과 메일을 이대로 보내요" : "첨부가 맞지 않아도 이 글을 이대로 보내요");
export type DraftAction = "send" | "edit" | "drop" | "send-main" | "send-main-as-is" | "send-mail" | "send-mail-as-is" | "own" | "send-as-is" | "undo" | "skip";
export type DraftToLabel = "받는이" | "대상" | "대화방";
export const DRAFT_BODY_MAX = 6000;

export const NO_ATTACHMENT_WARNING = "본문에 파일을 보낸다고 썼지만 첨부파일이 없어요";
const SUBJECT_WARNING = "제목에 파일을 보낸다고 썼지만 첨부파일이 없어요";
export const LIBRARY_MISS = "첨부 파일 폴더에서 맞는 파일을 찾지 못했어요";
// A mail sent through a source that cannot carry files (a webmail-no-api site): the 첨부 row says so and names the files that stay behind.
export const CANNOT_ATTACH = "이 메일은 파일을 붙여 보낼 수 없어요";
export const CANNOT_ATTACH_WARNING = `${CANNOT_ATTACH}. 파일은 직접 보내야 해요`;
const NOTE_BODY = "본문에는 보낸다고 썼어요";
const NOTE_SUBJECT = "제목에는 보낸다고 썼어요";
const claimNote = (subject: string | undefined, body: string): string | undefined => ({ 본문: NOTE_BODY, 제목: NOTE_SUBJECT, none: undefined })[claimPlace(subject, body) ?? "none"];
const NOTE_ASKED = "받은 메일이 파일을 요청했어요";
const ASKED_WARNING = "받은 메일이 파일을 요청했는데 첨부가 없어요";
const MAIL_ACCOUNT = "함께 보낼 메일은 ";
const ACCOUNT_HELD = "계정이 아직 정해지지 않았어요";
const ACCOUNT_LINE = /^\s*-#\s*보내는 계정\s*[:：]\s*(.+?)\s*$/;
// An outgoing file: size in bytes when building a block, as the block shows it ("340KB") once parsed.
export type DraftFileIn = { name: string; size?: number };
export type DraftFile = { name: string; size?: string };
export type DraftOrigin = { text: string; link?: string };
const BRIEF_LINE_MAX = 400;
const BRIEF_LINE = /^\s*(보낸이|요약|할 일|직접 답할 것)\s*[:：]\s*(.+?)\s*$/;
const briefLine = (label: string, text: string): string => `${label}: ${text.replace(/\s+/g, " ").trim().slice(0, BRIEF_LINE_MAX)}`;
export const briefLines = (b: DraftBrief | undefined): string[] => (b ? [...(b.from ? [briefLine("보낸이", b.from)] : []), ...(b.summary?.trim() ? [briefLine("요약", b.summary)] : []), ...mailLineText({ todo: b.todo, questions: b.questions }).map(l => l.slice(0, BRIEF_LINE_MAX + 10))] : []);
// The labelled lines above a card's quoted draft.
function briefRows(text: string): { i: number; label: string; value: string; line: string }[] {
	const lines = text.split("\n"), rows: { i: number; label: string; value: string; line: string }[] = [];
	for (let i = 0; i < lines.length && !/^\s*(?:>|```)/.test(lines[i]!); i++) {
		const m = BRIEF_LINE.exec(lines[i]!);
		if (m) rows.push({ i, label: m[1]!, value: m[2]!, line: lines[i]! });
	}
	return rows;
}
function parseBrief(text: string): DraftBrief | undefined {
	const rows = briefRows(text);
	const all = (label: string) => rows.filter(r => r.label === label).map(r => r.value);
	const from = all("보낸이")[0], summary = all("요약").join(" "), todo = all("할 일"), questions = all("직접 답할 것").flatMap(q => q.split(/\s+\/\s+/));
	return rows.length ? { ...(from ? { from } : {}), ...(summary ? { summary } : {}), ...(todo.length ? { todo } : {}), ...(questions.length ? { questions } : {}) } : undefined;
}
// A card that replaces an open card of the same item (a draft over the card the mail came with): the new text keeps the labelled lines only the old one had.
export function keepBrief(old: string, next: string): string {
	const rows = briefRows(next), have = new Set(rows.map(r => r.label));
	const lost = briefRows(old).filter(r => !have.has(r.label)).map(r => r.line);
	if (!lost.length) return next;
	const lines = next.split("\n");
	lines.splice((rows.at(-1)?.i ?? 0) + 1, 0, ...lost);
	return lines.join("\n");
}

export type DraftApproval = { /** The mail behind the draft, read from the lines above it. */ brief?: DraftBrief; toLabel: string; to: string; /** What only the owner can decide, one point each (the card's 정할 것 list). */ decide?: string[]; cc?: string[]; account?: string; accountHeld?: true; mode?: "reply" | "all"; subject?: string; body: string; ref?: string; attachments?: DraftFile[]; noAttachments?: true; warning?: string; note?: string; origin?: DraftOrigin; rule?: string; mail?: DraftApproval; /** recipientCheck's finding against the quoted source above the draft. */ recipientWarning?: string; /** The card's `첨부 확인` line: where the words and the files disagree. */ attachIssues?: string[] };

// The recipient of a reply is the address the source wrote, copied as is (2026-10-31: a comment's "reader2@hannail.net" and the owner
// having to say "hanmail.net 으로 주소 고쳐서 다시 보내"). recipientCheck compares a draft's recipient with the addresses in the source text
// (the comment or mail it answers): an address the source does not have is a mismatch; one copied as is whose domain is one letter away
// (edit distance 1-2) from a common mail domain is named as a likely typo with the corrected address, so the owner decides before 보내기.
// The address is never changed here. Undefined when nothing is off.
const ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
export const addressesIn = (text: string): string[] => [...new Set((text.replace(INVISIBLE, "").match(ADDRESS) ?? []).map(a => a.toLowerCase()))];

export function lintReasonCode(raw: string): string {
	if (/보낼 메일 계정을|어느 계정|account_needed/.test(raw)) return "account_needed";
	if (/내 주소|user's own address/.test(raw)) return "recipient_self";
	if (/원래 메일의 보낸 사람|not the sender, reply-to or a cc/.test(raw)) return "recipient_not_on_mail";
	if (/주소를 찾지 못했어요|no recipient address/.test(raw)) return "recipient_missing";
	if (/한 명에게만 보낼 수 있어요|one recipient only/.test(raw)) return "webmail_recipients";
	if (/올바르지 않아요|not valid/.test(raw)) return "recipient_invalid";
	if (/자리표시|placeholder/.test(raw)) return "placeholder";
	if (/쓰지 않기로 한 표현|forbidden expression/.test(raw)) return "forbidden_word";
	if (/표현 규칙|wording rule/.test(raw)) return "wording_rule";
	if (/본문이 비어|body is empty/.test(raw)) return "empty";
	if (/최대|limit is/.test(raw)) return "too_long";
	if (/Re:로 시작|must start with 'Re:'/.test(raw)) return "subject_re";
	return "tool_before_send";
}
const MAIL_DOMAINS = ["hanmail.net", "naver.com", "gmail.com", "daum.net", "kakao.com", "nate.com", "outlook.com", "hotmail.com", "icloud.com", "yahoo.com", "me.com", "live.com", "korea.com"];
// Levenshtein distance with adjacent swaps counted as one edit, stopping early past 2.
function distance(a: string, b: string): number {
	if (Math.abs(a.length - b.length) > 2) return 3;
	const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)));
	for (let i = 1; i <= a.length; i++)
		for (let j = 1; j <= b.length; j++) {
			d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
		}
	return d[a.length]![b.length]!;
}
/** The common mail domain `domain` is likely a typo of (1-2 edits away, not itself), if any. */
export function domainTypo(domain: string): string | undefined {
	const d = domain.toLowerCase();
	if (MAIL_DOMAINS.includes(d)) return undefined;
	let best: string | undefined, min = 3;
	for (const k of MAIL_DOMAINS) {
		const n = distance(d, k);
		if (n < min) (best = k), (min = n);
	}
	return best;
}
export function recipientCheck(to: string, source: string): string | undefined {
	const have = addressesIn(source), want = addressesIn(to);
	if (!want.length) return undefined;
	const missing = have.length ? want.filter(a => !have.includes(a)) : [];
	const typo = want.flatMap(a => {
		const [user, d] = a.split("@") as [string, string], near = domainTypo(d);
		return near ? [`${a} → ${user}@${near}?`] : [];
	});
	const out = [
		...(missing.length ? [`${missing.join(", ")}는 원문에 적힌 주소(${have.join(", ")})에 없어요`] : []),
		...(typo.length ? [`도메인 오타 같아요: ${typo.join(", ")}`] : []),
	];
	return out.length ? out.join(" · ") : undefined;
}
// Every mail recipient a card names (each "받는이:" / "참조:" line, quoted or not: a bot-written comment + mail card may carry the mail's
// 받는이 inside the quoted reply) checked against its source: the "원문:" lines it quotes and the quote above the draft (`above`).
const SOURCE_LINE = /^\s*>?\s*(?:[①-⑳]\s*)?(?:댓글\s*|메일\s*)?원문[^:：\n]{0,20}[:：]\s*(.*)$/;
const TO_LINE = /^\s*>?\s*(?:받는이|받는 사람|참조)\s*[:：]\s*(.+)$/;
export function cardRecipientCheck(text: string, above = ""): string | undefined {
	const lines = text.split("\n");
	const to = lines.flatMap(l => TO_LINE.exec(l)?.[1] ?? []).join(", ");
	const source = [above, ...lines.flatMap(l => SOURCE_LINE.exec(l)?.[1] ?? [])].join("\n");
	return recipientCheck(to, source);
}
/** The line a card shows its recipient finding on, right under its first line (Discord and the notice show the card's text). */
export const RECIPIENT_MARK = "-# ⚠️ 받는이 확인: ";
/** A send-approval card with its recipient finding as one line under the first line (none when nothing is off). */
export function withRecipientMark(text: string): string {
	const lines = text.split("\n").filter(l => !l.trim().startsWith(RECIPIENT_MARK.trim()));
	const w = parseDraftApproval(lines.join("\n"))?.recipientWarning;
	if (w) lines.splice(1, 0, `${RECIPIENT_MARK}${w}`);
	return lines.join("\n");
}
// One part of a card: the reply (or the mail) with its recipient line, files and body.
export type DraftPart = { /** The mail draft id its files are staged under: the "함께 보낼 메일 (<id>)" line, so the card can open them. */ id?: string; origin?: DraftOrigin; rule?: string; to: string; toLabel?: DraftToLabel; cc?: string[]; account?: string; accountHeld?: true; subject?: string; body: string; attachments?: DraftFileIn[]; attachmentsNone?: boolean; asksFile?: boolean; libraryMiss?: boolean; /** The source cannot send files: the names of the files staged for it (they do not go out), [] when none. */ cannotAttach?: string[]; /** Where this part's words and files disagree (flow.ts draftAttachIssues): the card's `첨부 확인` line and its 4th option. */ attachIssues?: string[] };
// `mail`: the mail that goes out right after this comment reply, shown below it in the same card (hub/comments).
export type DraftInput = DraftPart & { ref: string; noSend?: string; question?: string; /** What only the owner can decide: a "정할 것:" list above the 결정 line, one "- " line each. */ decide?: string[]; sendResult?: string; mail?: DraftPart; sendModes?: boolean; skip?: boolean };
export const MAIL_MARK = "함께 보낼 메일";
const MAIL_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$/;
const MAIL_LINE = /^함께 보낼 메일(?: \(([A-Za-z0-9][A-Za-z0-9_.-]{1,63})\))?$/;

export function fileSizeText(b: number): string {
	return b >= 1073741824 ? `${(b / 1073741824).toFixed(1)}GB` : b >= 1048576 ? `${(b / 1048576).toFixed(1)}MB` : b >= 1024 ? `${Math.round(b / 1024)}KB` : `${Math.max(0, Math.round(b))}B`;
}

const fileWords = withFileWords(({ document, audio, english: own }) => {
	const noun = `${FILE_NOUN}${document}${audio}`;
	const english = `${ENGLISH_NOUN}${own}`;
	return { noun: new RegExp(noun, "i"), askEn: new RegExp(`\\b(?:please|could you|can you|would you)\\b[^.\\n]{0,40}\\b(?:send|share|attach|forward)\\b[^.\\n]{0,40}\\b(?:${english}|copy)s?\\b`, "i") };
});
const ASK = /요청(?!\s*(?:서류|자료|파일|문서|양식|서식|건|사항|내용|하신|하셨|주신|주셨|드린|드렸|받은|받았|한|해\s*주신|해\s*주셨))|신청(?!서)|받을 수|받고 싶|부탁|보내\s*주(?!신(?!다면)|셨|셔서|었|어서)|보내\s*줘|보내\s*달|(?:공유|전달)\s*해?\s*(?:주(?!신(?!다면)|셨|셔서|었|어서)|달)|주세요|주시면|주실 수|주실래/;
const NON_FILE_ASK = /(?:참고|검토|확인|양해|이해|협조|연락|회신|답변|답장|주의|유념)\s*(?:을\s*|를\s*)?부탁|(?:확인|검토|참고|말씀|회신|답변|답장|연락|이해|양해|체크|고려|수정|반영)\s*해\s*(?:주(?:세요|시면|실\s*수|실래)|줘)|(?:알려|봐|보아|살펴봐?)\s*(?:주(?:세요|시면|실\s*수|실래)|줘)/g;

// A comment reply and the mail that rides on its card (hub/comments/engine.ts) are checked against each other after either one changes, without a
// model: what the reply says about the mail (a file goes, an address, a file name, a mail at all) must be what the mail does. Each finding is one
// "확인:" line naming the side to look at; PAIR_NOTE finds the lines of an earlier check so a re-check replaces them. Never a refusal.
export const PAIR_NOTE = /^확인: 답글과 메일이 달라요 - /;
export const MAIL_PROMISE = /(?:메일|e-?mail)[^.!?\n]{0,20}(?:보내|보냈|발송|전달|드릴|드렸|드려)|\be-?mail(?:ed|ing)?\b[^.!?\n]{0,20}\b(?:send|sent)\b|\b(?:send|sent)\b[^.!?\n]{0,20}\be-?mail\b/i;
const FILE_NAMED = /[^\s"'`“”‘’「」『』<>()[\]@,]+\.(?:pdf|hwpx?|docx?|xlsx?|pptx?|zip|txt|csv|jpe?g|png|mp3|mp4|wav)\b/gi;
/** `mail`: the linked mail as it is now, undefined when the card has none; `hadMail`: the card carried one (so a reply still promising it is off). */
export function pairCheck(reply: string, mail: { to: string; attachments: { name: string }[] } | undefined, hadMail = false): string[] {
	const note = (s: string) => `확인: 답글과 메일이 달라요 - ${s}`;
	if (!mail) return hadMail && (MAIL_PROMISE.test(reply) || promisesAttachment(undefined, reply)) && !NO_CLAIM.test(reply) ? [note("답글은 메일을 보낸다고 하는데 함께 보낼 메일이 없으니 답글을 고쳐 주세요")] : [];
	const names = mail.attachments.map(f => f.name.toLowerCase());
	const others = addressesIn(reply).filter(a => a !== mail.to.trim().toLowerCase());
	const unknown = [...new Set((reply.match(FILE_NAMED) ?? []).map(n => n.split("/").pop()!))].filter(n => !names.some(a => a === n.toLowerCase() || a.endsWith(n.toLowerCase())));
	return [
		...(!names.length && promisesAttachment(undefined, reply) ? [note("답글은 파일을 보낸다고 하는데 메일에 첨부가 없으니 메일 첨부를 확인해 주세요")] : []),
		...(others.length ? [note(`답글에 적힌 주소 ${others.join(", ")}가 메일 받는이 ${mail.to}와 달라서 받는이나 답글을 확인해 주세요`)] : []),
		...(names.length && unknown.length ? [note(`답글에 적힌 파일 ${unknown.join(", ")}이 메일 첨부에 없으니 메일 첨부를 확인해 주세요`)] : []),
	];
}
// The mail being answered asks for a file ("문서 부탁드립니다", "견적서 보내주세요").
export const asksForFile = (text: string): boolean => {
	const own = ownWords(text);
	return fileWords().askEn.test(own) || own.split(/[.!?\n]+/).some(sentence => fileWords().noun.test(sentence) && ASK.test(sentence.replace(NON_FILE_ASK, " ")));
};

const quote = (s: string) => s.split("\n").map(l => (l ? `> ${l}` : ">"));

const fileLine = (f: DraftFileIn) => `> 첨부: ${f.name.replace(/\s+/g, " ").trim()}${f.size !== undefined ? ` (${fileSizeText(f.size)})` : ""}`;

function partLines(d: DraftPart): string[] {
	const files = (d.attachments ?? []).map(fileLine);
	const note = files.length ? "" : (d.toLabel ?? "받는이") !== "받는이" ? "" : (claimNote(d.subject, d.body) ?? (d.asksFile ? NOTE_ASKED : ""));
	// A mail always says what goes with it, files or 없음, so a missing file is seen before 보내기 (owner 2026-10-26).
	const mail = (d.toLabel ?? "받는이") === "받는이";
	const left = (d.cannotAttach ?? []).map(n => n.replace(/\s+/g, " ").trim());
	const reasons = [...(d.cannotAttach && (left.length || note) ? [CANNOT_ATTACH] : []), ...(left.length ? [`빠진 파일: ${left.join(", ")}`] : []), ...(note ? [note] : []), ...(note && d.libraryMiss ? [LIBRARY_MISS] : [])];
	const none = reasons.length ? `> 첨부: 없음 (${reasons.join(" · ")})` : d.attachmentsNone || mail ? "> 첨부: 없음" : "";
	const cc = (d.cc ?? []).map(a => a.replace(/\s+/g, " ").trim()).filter(Boolean);
	const head = [`> ${d.toLabel ?? "받는이"}: ${d.to.replace(/\s+/g, " ").trim()}`, ...(cc.length ? [`> 참조: ${cc.join(", ")}`] : []), ...(d.subject ? [`> 제목: ${d.subject.replace(/\s+/g, " ").trim()}`] : []), ...(files.length ? files : none ? [none] : []), ...(d.origin ? [`> 이어서: ${d.origin.text.replace(/\s+/g, " ").trim()}${d.origin.link ? ` (${d.origin.link.replace(/\s+/g, "")})` : ""}`] : []), ...(d.rule ? [`> 규칙: ${d.rule.replace(/\s+/g, " ").trim()}`] : []), ">"];
	return [...head, ...quote(d.body.replace(/\r\n?/g, "\n").trim())];
}

export function draftApprovalBlock(d: DraftInput): string {
	const issues = [...(d.attachIssues ?? []), ...(d.mail?.attachIssues ?? [])].map(s => s.replace(/\s+/g, " ").trim()).filter(Boolean);
	const options = [
		...(d.noSend ? [] : [{ name: DRAFT_SEND, result: `${d.sendResult ?? `${d.to.replace(/\s+/g, " ").trim()}에 이 글을 그대로 보내요`}${issues.length ? ATTACH_HELD : ""}` }]),
		{ name: `${DRAFT_EDIT} …`, result: d.mail ? "답글과 메일 중 어느 쪽을 어떻게 고칠지 알려 주면 고쳐서 다시 물어봐요" : "어떻게 고칠지 알려 주면 고쳐서 다시 물어봐요" },
		{ name: DRAFT_DROP, result: d.skip ? `${d.mail ? "답글과 메일을 모두 버려요" : "초안만 버려요"}. 답장 필요로 남아요` : d.mail ? "답글과 메일을 모두 버려요" : "" },
		...(issues.length && !d.noSend ? [{ name: DRAFT_AS_IS, result: asIsResult(!!d.mail) }] : []),
		...(d.sendModes && d.mail
			? [
					{ name: DRAFT_ONLY_MAIN, result: "답글만 올리고 메일은 보내지 않아요" },
					{ name: DRAFT_ONLY_MAIL, result: "메일만 보내고 답글은 나중에 올려요" },
				]
			: []),
		...(d.sendModes ? [{ name: `${DRAFT_OWN} …`, result: "어떻게 보낼지 적어 주면 그대로 해요" }] : []),
		...(d.skip ? [{ name: DRAFT_SKIP, result: d.mail ? "답글과 메일을 버리고 답장 안 함으로 닫아요" : "초안을 버리고 답장 안 함으로 닫아요" }] : []),
	];
	const mail = d.mail ? [">", `> ${MAIL_MARK}${d.mail.id && MAIL_ID.test(d.mail.id) ? ` (${d.mail.id})` : ""}`, ...partLines({ ...d.mail, toLabel: "받는이" })] : [];
	const decide = (d.decide ?? []).map(oneLine).filter(Boolean);
	const account = (p: DraftPart, label: string): string[] => (p.accountHeld ? [`${ACCOUNT_MARK}${label}${ACCOUNT_HELD}`] : p.account ? [`${ACCOUNT_MARK}${label}${p.account}`] : []);
	return [...(issues.length ? [`${ATTACH_MARK}${issues.join(" · ")}`] : []), ...account(d, ""), ...(d.mail ? account(d.mail, MAIL_ACCOUNT) : []), ...(d.noSend ? [`${NO_SEND_MARK}${oneLine(d.noSend)}`] : []), ...partLines(d), ...mail, ...(decide.length ? [DECIDE_MARK, ...decide.map(q => `- ${q}`)] : []), issueBlock(`${d.question ?? "보낼까요?"} (${d.ref})`, options)].join("\n");
}

// The points only the owner can decide sit on their own lines above the 결정 line, so the question stays one short line (its "(<ref>)" is what
// the answer is matched by) and each point reads on its own (owner 2026-11-02). A card made before that kept them in the question,
// "<question> 정할 것: a., b." joined by ", ": decideOf reads both.
const DECIDE_MARK = "정할 것:";
const DECIDE_HEAD = /^\s*정할 것\s*[:：]\s*$/;
const DECIDE_ITEM = /^\s*-\s+(.*\S)\s*$/;
const DECIDE_OLD = /\s정할 것\s*[:：]\s*(.+?)\s*(?:\([A-Za-z0-9][A-Za-z0-9_.:-]{1,63}\))?$/;
// Parentheses would read as the card's "(<ref>)"; line breaks would end the item.
const oneLine = (q: string) => q.replace(/[()]/g, " ").replace(/\s+/g, " ").trim();
export function decideOf(text: string): string[] {
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (DECIDE_HEAD.test(lines[i]!)) {
			const out: string[] = [];
			for (let j = i + 1; j < lines.length; j++) {
				const m = DECIDE_ITEM.exec(lines[j]!);
				if (!m) break;
				out.push(m[1]!);
			}
			if (out.length) return out;
		}
		const h = DECISION_HEAD.exec(lines[i]!);
		const old = h ? DECIDE_OLD.exec(` ${h[1]}`) : null;
		if (old) return old[1]!.split(/(?<=[.!?])\s*,\s+/).map(s => s.trim()).filter(Boolean);
	}
	return [];
}

// The card text with its `첨부 확인` line and 4th option set to `issues` (none = both go): the same card draftApprovalBlock would write now, so a card
// whose files changed after it was posted follows them. The options after the third are renumbered; unchanged text when nothing differs.
const OPTION = /^(\*\*)(\d+)\)\s*(.*?)(\*\*)\s*$/;
export function withAttachIssues(text: string, issues: readonly string[]): string {
	const now = issues.map(s => s.replace(/\s+/g, " ").trim()).filter(Boolean);
	const lines = text.split("\n").filter(l => !l.trim().startsWith(ATTACH_MARK.trim()));
	const at = now.length ? lines.findIndex(l => /^\s*>/.test(l)) : -1;
	if (at >= 0) lines.splice(at, 0, `${ATTACH_MARK}${now.join(" · ")}`);
	const head = lines.findIndex(l => DECISION_HEAD.test(l));
	const opts = () => lines.flatMap((l, i) => (i > head && OPTION.test(l.trim()) ? [{ at: i, name: OPTION.exec(l.trim())![3]!.trim() }] : []));
	let o = head < 0 ? [] : opts();
	if (o.length >= 3 && o[0]!.name === DRAFT_SEND) {
		const own = o.find(x => x.name === DRAFT_AS_IS);
		if (own) lines.splice(own.at, 2);
		o = opts();
		if (now.length) lines.splice(o[3]?.at ?? o[2]!.at + 2, 0, `**4) ${DRAFT_AS_IS}**`, asIsResult(text.includes(`> ${MAIL_MARK}`)));
		o = opts();
		o.forEach((x, i) => (lines[x.at] = lines[x.at]!.replace(/\d+\)/, `${i + 1})`)));
		const held = lines[o[0]!.at + 1];
		if (held !== undefined) lines[o[0]!.at + 1] = `${held.endsWith(ATTACH_HELD) ? held.slice(0, -ATTACH_HELD.length) : held}${now.length ? ATTACH_HELD : ""}`;
	}
	return lines.join("\n");
}

// The card text with one part's `> 첨부:` rows set to the files staged for it now ("main" = the reply, "mail" = the 함께 보낼 메일 part), so a file
// attached after the card was posted shows on it and its "no file" warning goes (owner 2026-11-02). Every other line stays as it is.
// Unchanged text when the rows already name these files, or when nothing is staged and the card names no file.
export function withStagedFiles(text: string, files: DraftFileIn[], part: "main" | "mail" = "main"): string {
	const lines = text.split("\n");
	const quoted = (l: string) => /^\s*>\s?(.*)$/.exec(l)?.[1];
	const cut = lines.findIndex(l => MAIL_LINE.test(quoted(l) ?? ""));
	if (part === "mail" && cut < 0) return text;
	const [from, to] = part === "main" ? [0, cut < 0 ? lines.length : cut] : [cut + 1, lines.length];
	let head = -1;
	for (let i = from; i < to && head < 0; i++) if (HEADER.test(quoted(lines[i]!) ?? "")) head = i;
	if (head < 0) return text;
	const rows: number[] = [];
	let at = -1;
	let end = head + 1;
	for (; end < to; end++) {
		const q = quoted(lines[end]!);
		if (q === undefined) break;
		if (ATTACH.test(q)) rows.push(end);
		else if (ORIGIN.test(q) || RULE.test(q)) at = at < 0 ? end : at;
		else if (!CC.test(q) && !SUBJECT.test(q)) break;
	}
	const old = rows.map(i => lines[i]!);
	let next = files.map(fileLine);
	if (!next.length) {
		if (old.every(l => /^\s*>\s?첨부\s*[:：]\s*없음/.test(l))) return text;
		const d = parseQuotedDraft(text);
		const p = part === "main" ? d : d?.mail;
		const said = p && p.toLabel === "받는이" ? claimNote(p.subject, p.body) : undefined;
		next = [said ? `> 첨부: 없음 (${said})` : "> 첨부: 없음"];
	}
	if (next.join("\n") === old.join("\n")) return text;
	const place = rows[0] ?? (at >= 0 ? at : end);
	const out = lines.flatMap((l, i) => (rows.includes(i) ? [] : [l]));
	const shift = rows.filter(i => i < place).length;
	out.splice(place - shift, 0, ...next);
	return out.join("\n");
}

// A card made before a change to how drafts are read (the always-shown 첨부 row, 2026-10-26) re-read from its own text with the current
// rules: the head (recipient, subject, files, warning, origin) is replaced, the body and ref stay (the stored text may be cut shorter).
const HEAD_KEYS = ["brief", "toLabel", "to", "decide", "cc", "account", "accountHeld", "subject", "attachments", "noAttachments", "warning", "note", "origin", "rule", "recipientWarning", "attachIssues"] as const;
export function refreshDraft(old: DraftApproval, text: string): DraftApproval {
	const fresh = parseQuotedDraft(text);
	if (!fresh) return old;
	const head = (o: DraftApproval, f: DraftApproval): DraftApproval => {
		const out: Record<string, unknown> = { ...o };
		for (const k of HEAD_KEYS) {
			if (f[k] === undefined) delete out[k];
			else out[k] = f[k];
		}
		// A card stored before splitDraft read 본문 as a field kept the label and the file line in its body.
		if (BODY_LABEL.test(o.body)) out.body = f.body;
		return out as DraftApproval;
	};
	const next = head(old, fresh);
	if (old.mail && fresh.mail) next.mail = { ...head(old.mail, fresh.mail), ...(fresh.mail.ref ? { ref: fresh.mail.ref } : {}) };
	return next;
}

// The stored asking message of a card whose 받는 사람·참조 changed (hub/draft-recipients.ts): its 받는이 line and 참조 line become the new ones,
// everything else (제목, 첨부, 이어서, body) stays, so the card is re-read as the same card after a restart.
export function rewriteDraftTo(text: string, to: string, cc: readonly string[]): string {
	const lines = text.split("\n");
	const head = lines.findIndex(l => /^>\s*받는이\s*[:：]/.test(l));
	if (head < 0) return text;
	const out = [...lines.slice(0, head), `> 받는이: ${to.replace(/\s+/g, " ").trim()}`, ...(cc.length ? [`> 참조: ${cc.join(", ")}`] : [])];
	let i = head + 1;
	for (; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^>\s*참조\s*[:：]/.test(line)) continue;
		if (!/^>\s*(?:제목|첨부|이어서)\s*[:：]/.test(line)) break;
		out.push(line);
	}
	return [...out, ...lines.slice(i)].join("\n");
}

const HEADER = /^(받는이|대상|대화방)\s*[:：]\s*(.*)$/;
const FIELD = /^(받는이|대상|대화방|참조|제목|첨부|이어서|규칙)\s*[:：]/;
const BODY_LABEL = /^본문\s*[:：][ \t]*/;
const CC = /^참조\s*[:：]\s*(.*)$/;
const SUBJECT = /^제목\s*[:：]\s*(.*)$/;
const ATTACH = /^첨부\s*[:：]\s*(.*)$/;
const ORIGIN = /^이어서\s*[:：]\s*(.*?)(?:\s+\(((?:https?:\/\/|#|\/)\S*)\))?$/;
const RULE = /^규칙\s*[:：]\s*(.+)$/;
const NONE_NOTE = /^없음\s*\((.+)\)$/;
// "a.pdf (352KB)", also with a note after the size as a session writes it by hand ("a.pdf (352KB, 3쪽)").
const FILE_SIZE = /^(.*\S)\s+\((\d+(?:\.\d+)?(?:B|KB|MB|GB))(?:\s*[,·][^()]*)?\)$/;
/** A draft ref as a card's question names it ("RAAAAAA", "mail:<id>", "indi:57259637"). */
export const REF_ID = "[A-Za-z0-9][A-Za-z0-9_.:-]{1,63}";
const REF = new RegExp(`\\((${REF_ID})\\)\\s*$`);
const QUESTION_REF = new RegExp(`\\((${REF_ID})\\)\\s*[?？]?\\s*$`);
/** The draft ref a card's question closes with: "(<ref>)", a question mark after it allowed (hub/ask-options.ts REF_END reads the same). */
export const questionRef = (question: string): string | undefined => QUESTION_REF.exec(question)?.[1];

const DRAFT_MODES = new Set([DRAFT_AS_IS, DRAFT_ONLY_MAIN, DRAFT_ONLY_MAIL, DRAFT_OWN, DRAFT_SKIP]);
const ATTACH_LINE = /^\s*-#\s*⚠️\s*첨부 확인\s*[:：]\s*(.+?)\s*$/m;
// The draft a message asks approval for; undefined when the message is not a draft-approval decision (one block whose options are
// 보내기 / 고치기 / 보내지 않기, then only send modes and 답장 안 함, with a quoted draft above it).
export function parseDraftApproval(text: string): DraftApproval | undefined {
	const pc = parseDecisions(text);
	const block = pc.blocks.length === 1 ? pc.blocks[0]! : undefined;
	const labels = block?.options.map(o => o.label) ?? [];
	const noSend = text.split("\n").some(l => l.trim().startsWith(NO_SEND_MARK.trim()));
	const lead = noSend ? [DRAFT_EDIT, DRAFT_DROP] : [DRAFT_SEND, DRAFT_EDIT, DRAFT_DROP];
	if (!block || labels.slice(0, lead.length).join("|") !== lead.join("|") || !labels.slice(lead.length).every(l => DRAFT_MODES.has(l))) return undefined;
	const draft = parseQuotedDraft(text);
	const ref = REF.exec(block.title)?.[1];
	return draft && ref ? { ...draft, ref } : draft;
}
/** Whether two cards show the same draft going out: recipients, subject, body, files and the bundled mail's, as their texts show them; the sending
 * account too when both name one (a card drawn before the account was known names none). */
export function sameDraft(a: DraftApproval, b: DraftApproval): boolean {
	const sender = (d: DraftApproval): string | undefined => (d.accountHeld ? ACCOUNT_HELD : d.account);
	const agree = (x: DraftApproval | undefined, y: DraftApproval | undefined): boolean => !x || !y || sender(x) === undefined || sender(y) === undefined || sender(x) === sender(y);
	const key = (d: DraftApproval | undefined): unknown[] => (d ? [d.to, [...(d.cc ?? [])].sort(), d.subject ?? "", d.body.trim(), (d.attachments ?? []).map(f => `${f.name} ${f.size ?? ""}`), key(d.mail)] : []);
	return JSON.stringify(key(a)) === JSON.stringify(key(b)) && agree(a, b) && agree(a.mail, b.mail);
}
/** The mail a hand-written card is about, one key for every card of it: its conversation, label, the set of addresses in `to` (the trimmed `to` when it has
 * none) and its subject. Undefined when the card has no subject, so it is no mail's. */
export function handMailKey(conv: string, d: DraftApproval | undefined): string | undefined {
	const subject = d?.subject?.trim();
	if (!d || !subject) return undefined;
	const to = addressesIn(d.to).sort();
	return JSON.stringify([conv, d.toLabel, to.length ? to : d.to.trim(), subject]);
}

// One block of a message that asks about several drafts at once ("<question> (<ref>)" over 보내기 / 고치기 / 보내지 않기): its notice carries no
// `draft` (parseDraftApproval reads a one-block message only), yet the draft behind it can be sent or dropped elsewhere (the 모니터링 queue),
// so hub/notices.ts settleHandledDrafts asks for it by this ref.
export function blockDraftRef(title: string, labels: string[]): string | undefined {
	const lead = labels[0] === DRAFT_EDIT ? [DRAFT_EDIT, DRAFT_DROP] : [DRAFT_SEND, DRAFT_EDIT, DRAFT_DROP];
	if (labels.slice(0, lead.length).join("|") !== lead.join("|") || !labels.slice(lead.length).every(l => DRAFT_MODES.has(l))) return undefined;
	return REF.exec(title)?.[1];
}

type Sender = { account?: string; accountHeld?: true };
function sendersOf(text: string): { main: Sender; mail: Sender } {
	const out: { main: Sender; mail: Sender } = { main: {}, mail: {} };
	for (const line of text.split("\n")) {
		const v = ACCOUNT_LINE.exec(line)?.[1];
		if (v === undefined) continue;
		const mail = v.startsWith(MAIL_ACCOUNT), rest = mail ? v.slice(MAIL_ACCOUNT.length) : v;
		out[mail ? "mail" : "main"] = rest === ACCOUNT_HELD ? { accountHeld: true } : { account: rest };
	}
	return out;
}
// The quoted draft of a message as a draft (recipient line, optional subject, body), whatever the options below it are; undefined when the
// message quotes none. Blank lines in the body are collapsed to one (a mail quoted with doubled breaks reads as normal paragraphs).
export function parseQuotedDraft(text: string): DraftApproval | undefined {
	let fence = false;
	const quoted: string[] = [];
	for (const line of text.split("\n")) {
		if (/^\s*```/.test(line)) fence = !fence;
		const m = fence ? null : /^\s*>\s?(.*)$/.exec(line);
		if (m) quoted.push(m[1]!);
	}
	if (!quoted.length) return undefined;
	const first = quoted.findIndex(opensDraft);
	// A quote above the draft (the comment being answered) is not part of it; it is the source its recipient is checked against.
	const above = first > 0 ? quoted.splice(0, first) : [];
	const decide = decideOf(text);
	const brief = parseBrief(text);
	const issues = ATTACH_LINE.exec(text)?.[1]?.split(" · ").map(s => s.trim()).filter(Boolean) ?? [];
	const from = sendersOf(text);
	const checked = (d: DraftApproval | undefined): DraftApproval | undefined => {
		const w = d ? cardRecipientCheck(text, above.join("\n")) : undefined;
		return d ? { ...d, ...from.main, ...(brief ? { brief } : {}), ...(decide.length ? { decide } : {}), ...(w ? { recipientWarning: w } : {}), ...(issues.length ? { attachIssues: issues } : {}) } : d;
	};
	const cut = quoted.findIndex(l => MAIL_LINE.test(l));
	if (cut < 0) return checked(parseDraftLines(quoted));
	const id = MAIL_LINE.exec(quoted[cut]!)?.[1];
	const mail = parseDraftLines(quoted.slice(cut + 1));
	const main = checked(parseDraftLines(quoted.slice(0, cut)));
	return main && mail ? { ...main, mail: id ? { ...mail, ...from.mail, ref: id } : { ...mail, ...from.mail } } : main;
}

const opensDraft = (line: string) => HEADER.test(line.trimStart());
// The one reading of a block's quoted lines: which are its fields and which its body. draftApprovalBlock writes the fields, a blank ">" and the body;
// a session may label the body ("본문: ...", on one line or many) and put 첨부 or another field after it (2026-11-05, MODE.md gave no shape for them).
// Without the label only 첨부 counts below the body, and only when the head has no 첨부 row: a built mail always has one, so its own words stay its words.
// `moved`: the block was not in the built shape, so canonicalDraft rewrites it.
function splitDraft(quoted: string[]): { head: string[]; body: string[]; moved: boolean } {
	const seen = new Set<string>();
	const field = (line: string): boolean => {
		const m = FIELD.exec(line.trim());
		const key = m && (HEADER.test(line.trim()) ? "to" : m[1]!);
		if (!key || (key !== "첨부" && seen.has(key))) return false;
		seen.add(key);
		return true;
	};
	let i = 0;
	while (opensDraft(quoted[0] ?? "") && i < quoted.length && field(quoted[i]!)) i++;
	const rest = quoted.slice(i), first = rest.findIndex(l => l.trim());
	const label = first < 0 ? null : BODY_LABEL.exec(rest[first]!.trim());
	if (label) rest[first] = rest[first]!.trim().slice(label[0].length);
	const filed = seen.has("첨부");
	let end = rest.length;
	for (let j = rest.length - 1; j > first; j--) {
		if (!rest[j]!.trim()) continue;
		if (label ? !field(rest[j]!) : filed || !ATTACH.test(rest[j]!.trim())) break;
		end = j;
	}
	return { head: [...quoted.slice(0, i), ...rest.slice(end).filter(l => l.trim())].map(l => l.trim()), body: rest.slice(0, end), moved: !!label || end < rest.length };
}

// A message's hand-written blocks in the shape draftApprovalBlock writes, so the chat, Discord and every other reader of the text show the fields as
// fields and no label in the body (hub/owner-text.ts). A built block, and a reply + mail card, stay as they are.
const QUOTE_LINE = /^\s*>\s?(.*)$/;
// A quote in a message whose decisions ask something else (none of them 보내기 / 고치기 / 보내지 않기) is a quote, not a draft: it stays as written.
export function canonicalDraft(text: string): string {
	if (!/본문|첨부/.test(text)) return text;
	const blocks = parseDecisions(text).blocks;
	if (blocks.length && !blocks.some(b => b.options.slice(0, 3).map(o => o.label).join("|") === [DRAFT_SEND, DRAFT_EDIT, DRAFT_DROP].join("|"))) return text;
	const lines = text.split("\n"), out: string[] = [];
	let fence = false;
	for (let i = 0; i < lines.length; i++) {
		if (/^\s*```/.test(lines[i]!)) fence = !fence;
		if (fence || !opensDraft(QUOTE_LINE.exec(lines[i]!)?.[1] ?? "")) {
			out.push(lines[i]!);
			continue;
		}
		let end = i;
		while (end < lines.length && QUOTE_LINE.test(lines[end]!)) end++;
		const run = lines.slice(i, end).map(l => QUOTE_LINE.exec(l)![1]!);
		const s = run.some(l => MAIL_LINE.test(l)) ? undefined : splitDraft(run);
		out.push(...(s?.moved ? [...s.head.map(l => `> ${l}`), ">", ...quote(s.body.join("\n").replace(/^\n+|\s+$/g, ""))] : lines.slice(i, end)));
		i = end - 1;
	}
	return out.join("\n");
}

// "a.pdf / b.xlsx" or "a.pdf, b.xlsx": one line naming several files by hand is one file per name; a name may hold a comma itself.
const FILE_NAME = /\.[A-Za-z0-9]{1,5}(?:\s+\([^()]+\))?$/;
function fileNames(v: string): DraftFile[] {
	const names = [/\s+\/\s+/, /\s*,\s+/].map(sep => v.split(sep)).find(p => p.length > 1 && p.every(x => FILE_NAME.test(x))) ?? [v];
	return names.map(x => {
		const m = FILE_SIZE.exec(x);
		return m ? { name: m[1]!, size: m[2]! } : { name: x };
	});
}

// One part (the reply or the mail) from its quoted lines: recipient line, optional subject / files / origin, then the body.
function parseDraftLines(quoted: string[]): DraftApproval | undefined {
	let toLabel = "받는이";
	let to = "";
	let subject: string | undefined;
	let cc: string[] = [];
	const attachments: DraftFile[] = [];
	let none = false;
	let note: string | undefined;
	let origin: DraftOrigin | undefined;
	let rule: string | undefined;
	const { head, body: lines } = splitDraft(quoted);
	for (const line of head) {
		const h = HEADER.exec(line) ?? undefined;
		const c = to && !cc.length ? CC.exec(line) : null;
		const s = SUBJECT.exec(line);
		const a = to ? ATTACH.exec(line) : null;
		const o = to && !origin ? ORIGIN.exec(line) : null;
		const r = to && rule === undefined ? RULE.exec(line) : null;
		if (h && !to) {
			toLabel = h[1]!;
			to = h[2]!.trim();
		} else if (c) cc = c[1]!.split(/\s*,\s*/).map(a => a.trim()).filter(Boolean);
		else if (s && subject === undefined) subject = s[1]!.trim();
		else if (r) rule = r[1]!.trim();
		else if (o && o[1]!.trim()) origin = { text: o[1]!.trim(), ...(o[2] ? { link: o[2] } : {}) };
		else if (a) {
			const v = a[1]!.trim();
			const nn = NONE_NOTE.exec(v);
			if (v === "없음") none = true;
			else if (nn) note = nn[1]!.trim();
			else if (v) attachments.push(...fileNames(v));
		}
	}
	const body = lines.join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\s+$/g, "");
	if (!body) return undefined;
	const clipped = body.slice(0, DRAFT_BODY_MAX);
	const warn = toLabel === "받는이" && !attachments.length && (!!note || promisesAttachment(subject, clipped));
	return { toLabel, to, ...(cc.length ? { cc } : {}), ...(subject ? { subject } : {}), body: clipped, ...(attachments.length ? { attachments } : none || toLabel === "받는이" ? { noAttachments: true as const } : {}), ...(warn ? { warning: note?.startsWith(CANNOT_ATTACH) ? CANNOT_ATTACH_WARNING : note?.startsWith(NOTE_ASKED) ? ASKED_WARNING : claimPlace(subject, clipped) === "제목" ? SUBJECT_WARNING : NO_ATTACHMENT_WARNING } : {}), ...(note ? { note } : {}), ...(origin ? { origin } : {}), ...(rule ? { rule } : {}) };
}

// The quoted draft of a message (recipient line first, as draftApprovalBlock writes it), as standard "> " lines; undefined when the message
// quotes no draft (a quote that does not start with the recipient line is something else, e.g. the mail being answered).
export function quotedDraft(text: string): string | undefined {
	let fence = false;
	let out: string[] | undefined;
	for (const line of text.split("\n")) {
		if (/^\s*```/.test(line)) fence = !fence;
		const m = fence ? null : /^\s*>\s?(.*)$/.exec(line);
		if (!m) {
			if (out) break;
			continue;
		}
		if (!out && !opensDraft(m[1]!)) continue;
		(out ??= []).push(m[1]! ? `> ${m[1]}` : ">");
	}
	return out?.join("\n").replace(/(?:\n>)+$/, "");
}

const ACTIONS: Record<string, DraftAction> = { [DRAFT_SEND]: "send", [DRAFT_EDIT]: "edit", [DRAFT_DROP]: "drop", [DRAFT_ONLY_MAIN]: "send-main", [DRAFT_ONLY_MAIN_AS_IS]: "send-main-as-is", [DRAFT_ONLY_MAIL]: "send-mail", [DRAFT_ONLY_MAIL_AS_IS]: "send-mail-as-is", [DRAFT_OWN]: "own", [DRAFT_AS_IS]: "send-as-is", [DRAFT_UNDO]: "undo", [DRAFT_HAND_EDIT]: "edit", [DRAFT_SKIP]: "skip" };
// What a picked label means; anything else (a label outside the three and the send modes) is not a draft answer.
export function draftActionOf(label: string): DraftAction | undefined {
	return Object.hasOwn(ACTIONS, label) ? ACTIONS[label] : undefined;
}
// The draft answers that carry the owner's text: 2) 고치기 - <change>, 어떻게 보낼지 직접 입력 - <how>.
export const draftNeedsText = (label: string): boolean => {
	const a = draftActionOf(label);
	return a === "edit" || a === "own";
};

/** The fingerprint of what a send would carry: recipients, the account it goes out from, subject, text, parts, files (name, size and, for a file held locally, its content) and a
 * bundled mail (with the account that mail goes out from). Display fields (labels, notes, state) are not in it. The one definition: the gateway's gate (hub/approval-send.ts), every act's
 * pick and the CLIs' draftVerdict all compare this. Kept here, beside draftVerdict, so a CLI computes it without loading the gateway. */
export function approvalHash(view: DraftView): string {
	const d = view.draft;
	const files = (list?: FileShown[]) => (list ?? []).map(f => `${f.name}\n${f.size ?? ""}\n${f.digest ?? ""}`).sort();
	const mailCc = (d.mail as { cc?: string[] } | undefined)?.cc;
	const mail = d.mail ? { to: d.mail.to, cc: [...(mailCc ?? [])].sort(), ...(d.mail.account ? { account: d.mail.account } : {}), subject: d.mail.subject ?? "", text: d.mail.text, attachments: files(d.mail.attachments) } : null;
	const body = { to: d.to, cc: [...(d.cc ?? [])].sort(), ...(d.account ? { account: d.account } : {}), subject: d.subject ?? "", text: d.text, parts: d.parts ?? [], attachments: files(d.attachments), mail };
	return createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
}

/** `changed`: the owner's latest word is a send, but of another version than the store holds now (or a pick that names none). `waiting`: his
 * 보내기 is held by the gateway and its sender has not started it (inside the undo window, or the gateway is down). `spent`: the gateway already
 * tried that 보내기 and it did not go out; only his 다시 보내기 (a new pick) sends again. Every CLI refuses all three. `token`: the seal of the
 * line that lets a send through (the gateway's `go` mark, or a pick held by no gateway), so a CLI lets one run through per approval; `go`: it is a mark. */
export type DraftVerdict = { verdict: DraftAction | "none" | "changed" | "waiting" | "spent"; detail?: string; token?: string; go?: true };
/** The CLIs' lines for a `waiting` and a `spent` verdict. */
export const WAITING_REFUSED = "사용자가 보내기를 눌렀지만 게이트웨이가 아직 보내기 시작하지 않아서(되돌리기 시간 중이거나 게이트웨이가 꺼져 있어요) 보내지 않았어요. 게이트웨이가 보내요. 직접 보내지 마세요";
export const SPENT_REFUSED = "이 보내기로 보낸 시도가 이미 끝났고 나가지 않았어요. 다시 보내려면 사용자가 카드에서 다시 보내기를 눌러야 해요";
/** The inbox kind of the gateway sender's marks on a 보내기 (hub/approval-send.ts `mark`): `go` right before its sender runs it, `spent` after a
 * run of it did not go out. */
export const SEND_GATE = "send_gate";
// The picks that let a CLI send: each must name the version it approved (its approvalHash).
const SENDING = new Set<DraftAction>(["send", "send-main", "send-main-as-is", "send-mail", "send-mail-as-is", "send-as-is", "own"]);
const OWNER_SOURCES = new Set(["web", "discord", "terminal"]);
const TAIL_BYTES = 2 * 1024 * 1024;
const GO_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function tailLines(path: string): string[] {
	if (!existsSync(path)) return [];
	const size = statSync(path).size;
	const start = Math.max(0, size - TAIL_BYTES);
	const buf = Buffer.alloc(size - start);
	const fd = openSync(path, "r");
	try {
		readSync(fd, buf, 0, buf.length, start);
	} finally {
		closeSync(fd);
	}
	const lines = buf.toString("utf8").split("\n");
	if (start > 0) lines.shift();
	return lines;
}
const parsedLine = <T>(line: string): T | undefined => {
	try {
		return JSON.parse(line) as T;
	} catch {
		return undefined;
	}
};

// What the owner decided for the draft `ref` (the id in the question's trailing "(<ref>)") after `sinceMs`, read from the inbox log: his latest pick
// on its card wins. Only a line the gateway sealed counts, from the owner's own surfaces (web, discord, terminal; not a session's lane_message). Typed
// chat is never read here (the reply intent design, 2026-11-16): the model reads it, and every send the hub queues follows a pick it sealed. For
// 고치기 the detail is the change the owner typed ("2) 고치기 - <change>"), for 직접 입력 how to send it.
// `current`: the approvalHash of the draft as its store holds it now, computed by the caller from the same view the gateway reads. A send pick
// counts only when it carries that very hash (owner rule 2026-11-16: what goes out is the version he saw when he pressed 보내기); a pick with
// another hash, or none, is `changed`. A send the gateway refused `changed` or he took back is followed by 보내기 취소 (undo), so it never counts again.
// The gateway's own start (qa-clean-7 N13, qa-clean-8 N14/N15): a 보내기 the gateway holds carries the end of its undo window (`until`), and it
// is `waiting` until the gateway's sender seals a `go` mark right before it runs the job: not the clock, so a gateway that is down across the
// window's end lets no CLI send (its restart takes the job back, as it always did). After a run failed (or may have gone out) the sender seals
// `spent`; each later run of the gateway (다시 보내기, code's own retry) seals a new `go` first. Both marks are sealed lines in this one inbox, so
// every process reads one record; the `token` (the granting line's seal) lets a CLI hold one approval to one run (features/reply-drafts/lib/flow.ts).
export function draftVerdict(inboxPath: string, ref: string, sinceMs: number, current: string | undefined, opts?: { nowMs?: number; maxGoAgeMs?: number }): DraftVerdict {
	type Entry = { ts?: unknown; kind?: unknown; source?: unknown; author?: unknown; text?: unknown; picks?: unknown; ref?: unknown; mark?: unknown; action?: unknown; hash?: unknown; seal?: unknown };
	const key = readSealKey(inboxPath);
	const nowMs = opts?.nowMs ?? Date.now();
	const maxGoAgeMs = opts?.maxGoAgeMs ?? GO_MAX_AGE_MS;
	let out: DraftVerdict = { verdict: "none" };
	for (const line of tailLines(inboxPath)) {
		const e = parsedLine<Entry>(line);
		if (e?.kind === SEND_GATE && e.ref === ref && typeof e.ts === "string" && Date.parse(e.ts) > sinceMs && isSealed(key, e)) {
			const at = Date.parse(e.ts);
			if (e.mark === "spent" && (out.verdict === "waiting" || SENDING.has(out.verdict as DraftAction))) out = { verdict: "spent" };
			else if (e.mark === "go" && typeof e.action === "string" && SENDING.has(e.action as DraftAction)) {
				if (nowMs - at > maxGoAgeMs) out = { verdict: "spent" };
				else out = current && e.hash === current ? { verdict: e.action as DraftAction, token: String(e.seal), go: true } : { verdict: "changed" };
			}
			continue;
		}
		if (!e || e.kind !== "message" || typeof e.source !== "string" || !OWNER_SOURCES.has(e.source) || typeof e.ts !== "string" || !(Date.parse(e.ts) > sinceMs) || !Array.isArray(e.picks) || e.author === AGENT_AUTHOR || !isSealed(key, e)) continue;
		for (const p of e.picks as { q?: unknown; label?: unknown; hash?: unknown; until?: unknown }[]) {
			if (typeof p?.q !== "string" || questionRef(p.q) !== ref || typeof p.label !== "string" || !draftActionOf(p.label)) continue;
			if (SENDING.has(draftActionOf(p.label)!) && (!current || p.hash !== current)) {
				out = { verdict: "changed" };
				continue;
			}
			if (SENDING.has(draftActionOf(p.label)!) && typeof p.until === "number") {
				out = { verdict: "waiting" };
				continue;
			}
			const detail = (draftNeedsText(p.label) || draftActionOf(p.label) === "drop" || draftActionOf(p.label) === "skip") && typeof e.text === "string" ? e.text.split(" - ").slice(1).join(" - ").trim() : "";
			out = { verdict: draftActionOf(p.label)!, ...(detail ? { detail } : {}), ...(SENDING.has(draftActionOf(p.label)!) ? { token: String(e.seal) } : {}) };
		}
	}
	return out;
}
