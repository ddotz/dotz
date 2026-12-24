// The draft life cycle shared by the gateway offer (offer.ts) and the CLI (bin/draft.ts): build -> ask -> revise | send | drop.
// Nothing here sends without the user's 1) 보내기 pick for exactly that draft id, read from the inbox log.
import { existsSync, statSync } from "node:fs";
import type { DraftRule } from "../../../hub/app-settings.ts";
import { linkedComment, mailComment } from "../../../hub/comments/linked.ts";
import { claimHolder, claimSend, claimToken, keepClaimToken } from "../../../hub/draft-claim.ts";
import { ownWords, withoutKindWords } from "../../../hub/attach-check.ts";
import { autoAttach, withFileWords } from "../../../hub/auto-attach.ts";
import { claimsAttachment, ownClaimText } from "../../../hub/attach-claim.ts";
import { ATTACH_AS_IS_HINT, ATTACH_REFUSED, LINT_REFUSED, approvalHash, asksForFile, briefLines, draftApprovalBlock, draftVerdict, type DraftVerdict, recipientCheck, SPENT_REFUSED, WAITING_REFUSED } from "../../../hub/draft-approval.ts";
import type { ReplyCall } from "../../../hub/reply-model.ts";
import { addressesOf, asksFileOff, asksRecipientChange, changeDirective, fileNameKey, generateChatReply, gmailKey, isAdditiveFileChange, learnedOf, NO_RECIPIENT, RECIPIENT_FAILURE, reviseReply, SENT_CLAIM_FAILURE, withSenderAddress, type LessonScope, type ModelCall, type Recipient, type ReplyItem, type ReplyKind, type ReplyStyle } from "../../../hub/reply-draft.ts";
import { lintCode, ownerWarning } from "./lint-findings.ts";
import { styleJudgeOn } from "../../../hub/config.ts";
import { judgeAsk, type JudgeAsk } from "../../../hub/style-judge.ts";
import { AUTO_ATTACH_ERR, isWithheld, listLibraries, matchLibrary, MIN_SCORE, narrowRuleOf, rankLibrary, type LibraryFile } from "./library.ts";
import { basename, relative, sep } from "node:path";
import { boxById, boxFolders } from "./box.ts";
import { checkDraft, checkText, readCheck } from "./check-draft.ts";
import { configConflicts, outgoingMail, ruleFilePath } from "./rules.ts";
import { appAccountOf, canAttach, checkExternalDuplicate, mailRepliedAlready, readMailBody, readWebmailSentPage1, sendsThroughZele, sendWith, settleAccount, threadMoved, type WebmailSentReader, webmailSite, zeleAccountOf, type Sent, type SendOutcome } from "./senders.ts";
import { carryStagedFiles, cloudPlaceholder, removeStagedFile, requestDownload, retryWanted, stagedFiles, stagedName, stageFiles, stageWanted, stageWantedSync, type StageOpts, type Want } from "./staged.ts";
import { dataDir, INSTALL, loadPairs, loadSettings, ownReplies, paths, recipientFile, recordForbidden, recordPattern, type ToneKey } from "./settings.ts";
import { draftRules, pairSource, type DraftRules } from "./draft-rules.ts";
import { COMPACT_TIMEOUT_MS, compactCorrections } from "./compact.ts";
import { learnLine, type LineLearned } from "./learn-line.ts";
import { flipLearnt, keysOf, learn, learningSettled, proposeLinePattern, refineAfterCorrection, revisePattern, shownLearnt, track, type PatternProposal } from "./learn.ts";
import { lessonOfEdit } from "./edit-lesson.ts";
import { defaultKakaoReader, defaultKakaoRooms, KAKAO_APP, kakaoOwnTexts, type OwnerReader, type RoomsReader } from "./kakao-tone.ts";
import { maybeRefine } from "./persona.ts";
import { addPair } from "./pairs.ts";
import { editDraftBundle, type BundleCtx, type BundleResult, type MailBundleInput } from "./edit-bundle.ts";
import { parseRecipients, recipientText } from "./recipients.ts";
import { addRevision, answerDraftById, claimEditLearned, claimFile, draftViews, getDraft, listDrafts, newId, patchDraft, type RevisionConflict, setStatus, type DraftRec } from "./store.ts";
import { realRunner, type Runner } from "./tone.ts";
import { draftAttachIssues, FILE_CHANGE_MISSED, FILE_CHANGE_NO_FOLDER, FILE_CHANGE_UNDECIDED, mailHash, mailView, notYetStaged, sendAccountOf, sortedNames, type MailOf } from "./view.ts";
import { reasonOf } from "../../../hub/reply-reasons.ts";
import { askWith, banHit, proposePattern, quotesWording } from "../../../hub/ban.ts";
import type { Lesson, Learnt } from "../../../hub/reply-types.ts";

export { realRunner };
// What hub/reply-mail.ts (the hub's single door into this feature) needs beside the flow itself.
export { boxOfOutgoing } from "./box-place.ts";
export { dataDir, validApp } from "./settings.ts";
export { appAccountOf, checkDraft, configConflicts, draftAttachIssues, draftRules, FILE_CHANGE_MISSED, FILE_CHANGE_NO_FOLDER, FILE_CHANGE_UNDECIDED, flipLearnt, learn, learningSettled, learnLine, lessonOfEdit, type LineLearned, mailView, notYetStaged, outgoingMail, ownerWarning, proposeLinePattern, type PatternProposal, readMailBody, readWebmailSentPage1, recordForbidden, refineAfterCorrection, revisePattern, sendAccountOf, shownLearnt, stageWantedSync, webmailSite, type MailOf };

// `analyze` = the model call of the identity sweep and its refinement (persona.ts); absent, no identity is analysed or refined.
export type FlowDeps = { /** Chooses among tied library files by name (stageForReply); the default is one short model call. */ pick?: (names: string[]) => Promise<string[]>; call?: ModelCall; judge?: ModelCall; /** The model calls of one draft and its overall budget (draftTrace); buildDraft makes one when absent. */ trace?: DraftTrace; analyze?: ModelCall; run?: Runner; now?: () => Date; send?: (rec: DraftRec) => Promise<SendOutcome>; /** Test hook for webmail page-1 sent check before sending. */ webmailSent?: WebmailSentReader; /** How library files are copied onto a draft (tests). */ stage?: StageOpts; /** Told where an approved send left the mail, right after the transport answered and before any bookkeeping write (bin/draft.ts prints its DOTZ_SEND line). */ onOutcome?: (o: Outcome) => void; learnCall?: (app: string) => ModelCall; kakaoReader?: (chatId: string) => Promise<OwnerReader>; kakaoRooms?: () => Promise<RoomsReader> };
/** Where a send left the mail and why (design 1.5, 2.2): what sendDraft tells `onOutcome` and carries on a Step that did not send. */
export type Outcome = { sent: Sent; code?: string; vars?: Record<string, string | number> };

/** The deps of a real send or revise outside a test: the identity model of the reply-drafts settings and the real tool runner. */
export const realFlowDeps = (): FlowDeps => ({ analyze: defaultCall(loadSettings().model), run: realRunner, learnCall: () => lookupCall(COMPACT_TIMEOUT_MS), kakaoReader: defaultKakaoReader, kakaoRooms: defaultKakaoRooms });

async function learnEditOf(id: string, deps: FlowDeps): Promise<void> {
	try {
		const d = getDraft(id), learnCall = deps.learnCall;
		if (!d || d.status !== "sent" || d.editedFrom === undefined || !learnCall || d.editedFrom.replace(/\s+/g, "") === d.body.replace(/\s+/g, "") || !claimEditLearned(id)) return;
		const keys = keysOf(draftRules(d, d.item), d);
		const taught = await lessonOfEdit({ before: d.editedFrom, after: d.body, received: d.item.text }, (system, user) => learnCall(keys.channel.app)(system, user)).catch(e => (console.error(`reply draft: what the edit of ${id} teaches was not read: ${(e as Error).message}`), undefined));
		await learn({ source: "edit", ref: id, keys, words: taught?.lesson ?? "", ...(taught?.everywhere ? { proposal: { scope: "everywhere" } } : {}) }, deps);
	} catch (e) {
		console.error(`reply draft: what the edit of ${id} teaches was not recorded: ${(e as Error).message}`);
	}
}

/** What sent mail draft `id` teaches when the owner wrote its text himself (직접 수정, design 3.4), started now and counted by `learningSettled`: read from the store (status sent, `editedFrom`), its `editLearned` mark claimed under the store's lock (store.ts claimEditLearned) before one `lessonOfEdit` call through `deps.learnCall` of its app, then `learnLine` into its profile (install when it holds everywhere) and a correction's refinement. Every caller may start it (sendDraft for the send CLI by hand, the gateway after its send queue ran the CLI with `--no-learn` or found the send sent later, the comment engine or the gateway for a mail that rode on a comment card); the mark lets one of them, in any process, learn a draft once. Nothing without a learnCall, a real edit or the mark; never rejects (a failure logs one line). */
export function learnSentEdit(id: string, deps: FlowDeps): Promise<void> {
	return track(learnEditOf(id, deps));
}

export type Meta = { /** The mailbox the mail is in and its mail app instance (box.ts boxCtx): set only for a mail in a box with settings. */ box?: string; instance?: string; source: string; mailId: string; ref: string; origAttachments?: number; /** The zele account the mail belongs to (its record's `account`); every zele call of the draft passes it. */ account?: string };
// "ask" (chat only): the message needs a decision only the user can make; `choices` are 2-4 short answers.
export type Built = { action: "skip"; reason: string } | { action: "draft"; rec: DraftRec; warnings: string[]; /** The candidates the model chose (ReplyResult.files); absent = it gave no choice. */ files?: string[] } | { action: "ask"; question: string; choices: string[] };

// The subscription-only model call of the gateway (hub/outlang.ts callModel), loaded on first use so nothing else pulls in the gateway config.
export function defaultCall(model?: string): ModelCall {
	return async (system, user) => {
		const { callModel } = await import("../../../hub/outlang.ts");
		return (await callModel(system, user, { model, timeoutMs: 120_000 })).text;
	};
}

// The same call for a reply draft, with the model of the app's 답장 모델 setting (hub/reply-model.ts). `conv` (a mail's key) picks the app instance; `call` is injected by tests.
export function replyCall(app: string, conv?: string, call?: ReplyCall): ModelCall {
	return async (system, user) => {
		const { callReplyModel } = await import("../../../hub/reply-model.ts");
		return (await callReplyModel(app, conv, system, user, call)).text;
	};
}

// Lightweight helper calls (rule matching, style judge, file pick, corrections compaction) route to the lookup role instead of the heavier reply model.
export function lookupCall(timeoutMs?: number): ModelCall {
	return async (system, user) => {
		const [{ callModel, lookupModel }, { DRAFT_TIMEOUT_MS }] = await Promise.all([import("../../../hub/outlang.ts"), import("../../../hub/reply-model.ts")]);
		return (await callModel(system, user, { model: lookupModel(), timeoutMs: timeoutMs ?? DRAFT_TIMEOUT_MS })).text;
	};
}

const LOOKUP_WHAT = new Set(["rule", "judge", "pick"]);

// One draft's model calls share one overall budget: each call gets the per-call limit or what is left of the budget, whichever is shorter, and
// a call with too little left is not started. Every call is recorded (what, ms, tokens when the real model reports them) for the draft's log line.
export const DRAFT_BUDGET_MS = 60_000;
const MIN_CALL_MS = 5_000;
export type CallStat = { what: string; ms: number; tokens?: { in: number; out: number }; error?: string };
export type DraftTrace = { deadline: number; calls: CallStat[] };
export const draftTrace = (budgetMs = DRAFT_BUDGET_MS): DraftTrace => ({ deadline: Date.now() + budgetMs, calls: [] });
/** "model calls 2: draft 9490ms 4866/863 tok, pick 820ms" - the one line that says what a draft spent on the model. */
export const traceLine = (t: DraftTrace): string => `model calls ${t.calls.length}${t.calls.length ? `: ${t.calls.map(c => `${c.what} ${c.ms}ms${c.tokens ? ` ${c.tokens.in}/${c.tokens.out} tok` : ""}${c.error ? ` (${c.error})` : ""}`).join(", ")}` : ""}`;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`model call timed out after ${Math.round(ms / 1000)}s`)), ms)));
	return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

function tracedCall(deps: FlowDeps, item: ReplyItem, conv: string | undefined, trace: DraftTrace, what: string): ModelCall {
	return async (system, user) => {
		const left = trace.deadline - Date.now();
		if (left < MIN_CALL_MS) throw new Error(`the draft's ${DRAFT_BUDGET_MS / 1000}s budget is spent`);
		const stat: CallStat = { what, ms: 0 };
		trace.calls.push(stat);
		const t0 = Date.now();
		try {
			const { callReplyModel, DRAFT_TIMEOUT_MS } = await import("../../../hub/reply-model.ts");
			if (deps.call) return await withTimeout(deps.call(system, user), Math.min(left, DRAFT_TIMEOUT_MS));
			const r = LOOKUP_WHAT.has(what)
				? await (async () => {
					const { callModel, lookupModel } = await import("../../../hub/outlang.ts");
					return callModel(system, user, { model: lookupModel(), timeoutMs: Math.min(left, DRAFT_TIMEOUT_MS) });
				})()
				: await callReplyModel(item.app ?? "mail", conv, system, user, undefined, { timeoutMs: left });
			stat.tokens = { in: r.inputTokens, out: r.outputTokens };
			return r.text;
		} catch (e) {
			stat.error = (e as Error).message;
			throw e;
		} finally {
			stat.ms = Date.now() - t0;
		}
	};
}

const modelConv = (item: ReplyItem, conv: string | undefined): string | undefined => (conv && item.kind === "mail" ? `mail:${conv.replace(/^(?:mail:)+/, "")}` : conv);
export const callOf = (deps: FlowDeps, item: ReplyItem, conv?: string, what = "draft"): ModelCall => (deps.trace ? tracedCall(deps, item, modelConv(item, conv), deps.trace, what) : deps.call ?? (LOOKUP_WHAT.has(what) ? lookupCall() : replyCall(item.app ?? "mail", modelConv(item, conv))));
/** The style judge of a draft (hub/style-judge.ts) on the mail rule matcher's call, traced as `judge`; none while config guard.style_judge is false. */
export const judgeOf = (deps: FlowDeps, item: ReplyItem, conv?: string): JudgeAsk | undefined => (styleJudgeOn() ? judgeAsk(callOf(deps.judge ? { ...deps, call: deps.judge } : deps, item, conv, "judge")) : undefined);
const nowOf = (deps: FlowDeps) => (deps.now ?? (() => new Date()))();
function toRec(item: ReplyItem, meta: Meta, r: { draft: { to: string; subject?: string; body: string }; questions: string[]; recipient?: Recipient; leftOut?: number }, changes: string[], deps: FlowDeps): DraftRec {
	// The candidates were for this one model call; a later revision builds its own.
	const { candidates: _candidates, ...kept } = item;
	const account = item.kind === "mail" ? meta.account || zeleAccountOf({ ...meta, app: item.app ?? "mail" }) : undefined;
	return { id: newId(), ...(r.recipient ? { recipient: r.recipient } : {}), ...(r.leftOut ? { leftOut: r.leftOut } : {}), kind: item.kind, app: item.app ?? "mail", ...(item.room !== undefined ? { room: item.room } : {}), ...(item.profile ? { profile: item.profile } : {}), ...meta, ...(account ? { account } : {}), to: stripControl(r.draft.to), ...(r.draft.subject ? { subject: stripControl(r.draft.subject) } : {}), body: stripControl(r.draft.body), status: "pending", created: nowOf(deps).toISOString(), changes, questions: r.questions, item: kept };
}

// The owner is asked once, with a complete draft (owner 2026-10-26): the one draft call already settles every open point it can from what it
// sees (hub/reply-draft.ts SYSTEM); what it still lists is what only the owner knows, asked inside the same approval card. A question a rule
// settles (the recipient's address: the sender's own, recovered from the text, or filled by the source's reply screen) is dropped, never sent
// back to the model.
const CALL_NOTES = [SENT_CLAIM_FAILURE, RECIPIENT_FAILURE];
function keepCallNotes(rec: DraftRec, warnings: readonly string[], carried: readonly string[] = []): void {
	const notes = [...carried.filter(n => !CALL_NOTES.includes(n)), ...warnings.filter(w => CALL_NOTES.includes(w))];
	if (notes.length) rec.notes = notes;
}

export async function buildDraft(item: ReplyItem, meta: Meta, deps: FlowDeps): Promise<Built> {
	const trace = deps.trace ?? draftTrace();
	const style = await draftRules({ ...item, ...meta }, item).examples(), traced = { ...deps, trace }, call = callOf(traced, item, meta.ref);
	const r = await generateChatReply(item, style, call, judgeOf(traced, item, meta.ref));
	if (r.action !== "draft") return r;
	const questions = item.kind === "mail" ? r.questions.filter(q => !ADDRESS_ASK.test(q)) : r.questions;
	const rec = toRec(item, meta, { ...r, questions }, [], deps);
	await checkDraft(rec, undefined, r.judged ?? []);
	keepCallNotes(rec, r.warnings);
	return { action: "draft", rec, warnings: r.warnings, ...(r.files ? { files: r.files } : {}) };
}


// A mail draft whose recipient is a name only (made before the sender's address was recovered, or from a source that shows names): the
// address the original's own text names, else the draft as it is.
export function withRecipient(rec: DraftRec): DraftRec {
	if (rec.kind !== "mail" || addressesOf(rec.to).length) return rec;
	const from = withSenderAddress(rec.item.from, rec.item.text, rec.item.self);
	if (!addressesOf(from).length) return rec;
	// The open point "what is the address" is settled now: it leaves the card's question.
	const questions = (rec.questions ?? []).filter(q => !ADDRESS_ASK.test(q));
	return { ...rec, to: from, item: { ...rec.item, from }, questions };
}
const ADDRESS_ASK = /e-?mail address|(?:이)?메일\s*주소|recipient|받는\s*(?:사람|분|이)|수신자/i;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;
/** `text` without control characters (all of C0 but tab, newline and carriage return), bidi marks, overrides and isolates, and zero-width spaces: none of them may reach a saved draft or a send. The zero-width joiner and non-joiner stay: emoji sequences and scripts are built with them. */
export const stripControl = (text: string): string => text.replace(CONTROL, "");

// A question the model wrote because it could not see any file to attach ("첨부 폴더를 볼 수 없어 파일을 붙이지 못했습니다"). Once files are on the draft it is false and only confuses the card.
const FILE_WORD = "파일|첨부|attach|file";
const fileWord = withFileWords(({ document }) => new RegExp(`${FILE_WORD}${document}`, "i"));
const CANNOT = /못|없|불가|can'?not|can'?t|unable|not able|no access|don'?t have|do not have/i;
export const claimsNoFile = (q: string): boolean => fileWord().test(q) && CANNOT.test(q);
// The owner's change is about the files of the draft (not its wording): the model then chooses the files again.
const fileChange = withFileWords(({ document, audio }) => new RegExp(`${FILE_WORD}|음원|자료|사진${document}${audio}`, "i"));
const FILE_MENTION = /문서|가사|영상|pdf|mp3|wav/i;
const ADDS_FILE = /붙[여이]|동봉|(?:같이|함께)\s*(?:보내|넣)/;
type Revision = { lib: LibraryFile[]; names: string[]; hasFolder: boolean; changeHits: boolean };

async function revisionCandidates(old: DraftRec, change: string): Promise<Revision | undefined> {
	if (old.kind !== "mail" || !canAttach(old.source)) return undefined;
	const roots = await attachFolders(old);
	const staged = stagedFiles(old.id).map(f => f.name);
	const wanted = (old.wantFiles ?? []).map(w => stagedName(w.name)).filter(n => !staged.includes(n));
	const held = [...staged, ...wanted];
	const rules = autoAttach();
	const library = roots.length && !rules.error ? listLibraries(roots).filter(f => !isWithheld(f.rel, rules)) : [];
	const seen = new Set(held);
	const lib: LibraryFile[] = [];
	const add = (f: LibraryFile) => {
		const name = stagedName(basename(f.path));
		if (held.length + lib.length >= CANDIDATE_MAX || seen.has(name) || lib.some(x => x.path === f.path)) return;
		lib.push(f);
	};
	const narrow = narrowRuleOf([change, old.request, old.subject, old.item.subject, old.item.text].filter(Boolean).join("\n"), rules);
	const rankFor = (q: { subject: string; text: string }) => {
		const raw = rankLibrary(library, q).filter(r => r.score > 0);
		return narrow ? raw.filter(r => narrow.only.test(r.file.rel.normalize("NFC"))) : raw;
	};
	const fromChange = library.length ? [...rankFor({ subject: withoutKindWords(change), text: withoutKindWords(change) }), ...rankFor({ subject: change, text: change })] : [];
	const changeHits = fromChange.some(r => r.score >= MIN_SCORE) || held.some(h => { const stem = h.replace(/\.[^.]+$/, "").toLowerCase(); return stem.length >= 2 && change.toLowerCase().includes(stem); });
	for (const r of fromChange) add(r.file);
	if (library.length) {
		const subj = [old.subject, old.item.subject, old.item.context].filter(Boolean).join(" ");
		const body = [old.request, old.item.text].filter(Boolean).join("\n");
		for (const r of [...rankFor({ subject: withoutKindWords(subj), text: withoutKindWords(body) }), ...rankFor({ subject: subj, text: body })]) add(r.file);
	}
	const names = [...held, ...lib.map(f => f.rel)];
	return names.length || roots.length ? { lib, names, hasFolder: roots.length > 0, changeHits } : undefined;
}
export const withoutNoFileClaims = (rec: DraftRec): string[] => {
	const all = rec.questions ?? [];
	return stagedFiles(rec.id).length ? all.filter(q => !claimsNoFile(q)) : all;
};

// The files on a draft and those chosen for it that are still downloading: what a 고치기 about the files is expected to change.
const heldAndWanted = (rec: DraftRec): string => sortedNames([...stagedFiles(rec.id).map(f => f.name), ...(rec.wantFiles ?? []).map(f => stagedName(f.name))]);

// What the stored check holds against a draft (check-draft.ts), as the owner reads it: refusals first, then the notes that need his 이대로 보내기.
export const draftLintFailures = (d: DraftRec): string[] => {
	const check = readCheck(d);
	return [...check.refuse, ...check.warn].map(ownerWarning);
};
// The findings that refuse the send whatever the owner picks. The comment engine runs it before a combined card's reply is posted (hub/comments/engine.ts), so a hit never leaves a posted reply beside an unsent mail.
export const draftRefusals = (d: DraftRec, o: { anyRecipient?: true } = {}): string[] => readCheck(d, o).refuse.map(ownerWarning);

// 직접 수정 (design 3.3): the owner's text is saved as it is under the same id; only line ends are normalized and the ends trimmed. No model call.
export function editDraft(id: string, text: string, subject?: string): Step & { lint?: string[] } {
	const d = getDraft(id);
	if (!d) return { ok: false, text: `초안 ${id}을(를) 찾지 못했어요`, code: "gone" };
	if (d.status !== "pending") return { ok: false, text: `초안 ${id}은(는) 이미 ${d.status} 상태라 고칠 수 없어요`, code: "not_pending" };
	const body = stripControl(text).replace(/\r\n?/g, "\n").trim();
	const subj = subject === undefined ? d.subject : stripControl(subject).replace(/\s+/g, " ").trim();
	const subjChanged = subj !== d.subject;
	const check = checkText({ ...withRecipient(d), subject: subj, ...(subjChanged ? { subjectEdited: true as const } : {}), body, editedFrom: d.editedFrom ?? d.body }, []);
	const found = check.refuse;
	if (found.length) {
		const lint = found.map(ownerWarning);
		return { ok: false, text: `${LINT_REFUSED} ${lint.join(" · ")}`, ...lintCode(found[0]!), lint };
	}
	if (body !== d.body || subjChanged) patchDraft(id, { ...(subjChanged ? { subject: subj, subjectEdited: true as const } : {}), ...(body !== d.body ? { body, questions: [], ...(d.editedFrom === undefined ? { editedFrom: d.body } : {}) } : {}), check });
	const issues = draftAttachIssues({ ...d, body, subject: subj, ...(subjChanged ? { subjectEdited: true as const } : {}), ...(body !== d.body || subjChanged ? { check } : {}) });
	return { ok: true, text: `초안 ${id}을(를) 고친 글 그대로 저장했어요${issues.length ? `. 확인: ${issues.join(" · ")}` : ""}` };
}

export const saveDraftBundle = (id: string, input: MailBundleInput, ctx: Pick<BundleCtx, "ownAddresses" | "origMail" | "resolveUpload"> = {}): Promise<BundleResult> =>
	editDraftBundle(id, input, { attachFolders, withRecipient, stripControl, ...ctx });


// The account of a new draft that goes out through zele (senders.ts sendsThroughZele), settled before its card is shown: the owner hears here, not after he pressed 보내기, that it cannot go out as it is.
// sendWith settles again and refuses without touching the mail, so a run that fails here (logged) loses nothing. No `run`: left to the send.
export async function settleDraft(rec: DraftRec, run: Runner | undefined): Promise<void> {
	if (!run || rec.kind !== "mail" || rec.account) return;
	try {
		if (!(await sendsThroughZele(rec.source))) return;
		const settled = await settleAccount(rec, run);
		if (settled.account) rec.account = settled.account;
		if (settled.several) rec.accounts = settled.several;
	} catch (e) {
		console.error(`reply draft: account of draft ${rec.id} not settled: ${(e as Error).message}`);
	}
}

export const ACCOUNT_HELD = "보낼 메일 계정을 메일 앱 설정에서 정하기 전에는 보내지 않아요";
/** Why this draft cannot go out yet: several accounts were logged in when it was made and none has been set since. */
export const accountHold = (rec: DraftRec): string | undefined => (rec.accounts && !zeleAccountOf(rec) ? `메일 계정이 ${rec.accounts.join(", ")} 여러 개인데 이 메일이 어느 계정 것인지 알 수 없어요. ${ACCOUNT_HELD}` : undefined);

// The [ask] message of one draft; the notes line carries lint warnings, the card's question what only the user can decide.
export function askText(draft: DraftRec, warnings: string[], headline = draft.compose ? "새 메일 초안을 만들었어요" : "답장 초안을 만들었어요"): string {
	const rec = withRecipient(draft);
	if (rec !== draft) warnings = warnings.filter(w => w !== NO_RECIPIENT);
	const check = readCheck(rec);
	const rcptSource = rec.ownerRecipients ? "" : [rec.item.from, rec.item.replyTo, ...(rec.item.to ?? []), ...(rec.item.cc ?? []), rec.item.text, rec.request].filter(Boolean).join("\n");
	const rcptWarn = rec.kind === "mail" ? recipientCheck([rec.to, ...(rec.cc ?? [])].filter(Boolean).join(", "), rcptSource) : undefined;
	warnings = [...new Set([...check.refuse, ...check.warn, ...(rec.editedFrom === undefined ? (rec.notes ?? []) : []), ...(rcptWarn ? [rcptWarn] : []), ...warnings])];
	// An account set in the meantime answers it: the send finds that one.
	const hold = accountHold(rec);
	if (hold) warnings = [...warnings, hold];
	const notes = warnings.map(w => `확인: ${ownerWarning(w)}`.replace(/\s+/g, " ")).join(" / ");
	const staged = stagedFiles(rec.id).map(f => ({ name: f.name, size: f.size }));
	// A webmail site sends text only (senders.ts canAttach): its files are listed as the ones that stay behind, and a send that holds them is refused.
	const noFiles = rec.kind === "mail" && !!webmailSite(rec.source);
	const attachments = noFiles ? [] : staged;
	const issues = draftAttachIssues(rec);
	const keptBack = noFiles && staged.length ? { sendResult: "파일이 붙어 있어 보내지 않아요. 파일을 빼면 본문만 보내요" } : {};
	const from = sendAccountOf(rec);
	const empty = !rec.body.trim();
	const block = draftApprovalBlock({ to: rec.to, toLabel: "받는이", ...(rec.cc?.length ? { cc: rec.cc } : {}), ...(from.account ? { account: from.account } : {}), ...(from.held ? { accountHeld: true as const } : {}), ...(rec.subject ? { subject: rec.subject } : {}), body: rec.body, ref: rec.id, question: empty ? "이 초안을 어떻게 할까요?" : rec.compose ? "이 메일 보낼까요?" : "이 답장 보낼까요?", ...(empty ? { noSend: "본문이 비어 있어서 보낼 수 없어요. 고치기로 내용을 알려 주세요" } : {}), decide: withoutNoFileClaims(rec), ...(rec.compose ? { sendResult: `${rec.to}에게 이 메일을 보내요` } : {}), ...(rec.kind === "mail" && !rec.compose ? { skip: true } : {}), ...keptBack, ...(hold ? { sendResult: ACCOUNT_HELD } : {}), ...(noFiles ? { cannotAttach: staged.map(f => f.name) } : {}), ...(rec.origin ? { origin: { text: rec.origin.text, ...(rec.origin.link ? { link: rec.origin.link } : {}) } } : {}), ...(attachments.length ? { attachments } : {}), ...((rec.origAttachments ?? 0) > 0 ? { attachmentsNone: true } : {}), ...(rec.asksFile ? { asksFile: true } : {}), ...(rec.libraryMiss ? { libraryMiss: true } : {}), ...(rec.rule ? { rule: rec.rule.name } : {}), ...(issues.length ? { attachIssues: issues } : {}) });
	return [`[ask] ${headline}`, ...briefLines(rec.brief), ...(notes ? [`-# ${notes}`] : []), block].join("\n");
}

// The 첨부 파일 폴더 of the mail app instance that owns the mail `ref` (app setting attach_folder), or undefined. A new mail (compose, e.g. one riding on a comment reply) is claimed by no instance filter: the instance that wrote it is its own app, as composing read the folder (hub/mail-cli.ts).
export async function attachFolder(at: string | Pick<DraftRec, "ref" | "app" | "compose">): Promise<string | undefined> {
	if (typeof at !== "string" && at.compose) return loadSettings().attachFolders?.[at.app];
	const ref = typeof at === "string" ? at : at.ref;
	try {
		const { instanceOf } = await import("../../../hub/reply-model.ts");
		const { appEntries } = await import("../../../hub/integrations.ts");
		return loadSettings().attachFolders?.[instanceOf(appEntries(dataDir()), "mail", `mail:${ref}`)];
	} catch {
		return undefined;
	}
}

export async function attachFolders(at: string | Pick<DraftRec, "ref" | "app" | "compose" | "box" | "instance">, extra: { folders?: string[]; alone?: boolean } = {}): Promise<string[]> {
	const box = typeof at !== "string" && at.box ? boxById(at.instance ?? at.app, at.box) : undefined;
	const folders = extra.folders ?? boxFolders(box);
	const alone = extra.alone ?? box?.alone ?? false;
	const app = alone ? undefined : await attachFolder(at);
	return [...new Set([...folders, ...(app ? [app] : [])])];
}

const PICK_TEXT_MAX = 600;
function pickByModel(item: ReplyItem, ref: string, deps: FlowDeps): (names: string[]) => Promise<string[]> {
	return async names => {
		const text = await callOf(deps, item, ref, "pick")("파일 이름만 보고 메일에 보낼 파일을 고릅니다. 고른 파일 이름을 한 줄에 하나씩, 최대 3개만 적습니다. 다른 말은 쓰지 않습니다.", `메일 제목: ${item.subject ?? ""}\n\n메일 내용(앞부분):\n${item.text.trim().slice(0, PICK_TEXT_MAX)}\n\n파일 이름:\n${names.map(n => `- ${n}`).join("\n")}`);
		return text.split("\n").map(l => l.replace(/^[-*\d.)\s]+/, "").trim()).filter(Boolean);
	};
}

// The 첨부 파일 폴더 files for a mail, matched by name in plain code; undefined when the source cannot send files or has no folder. It needs only the
// mail (subject, text, names), so offer.ts starts it beside the draft call: a tie is broken by the model only for a mail that asks for a file, and
// then concurrently with the draft, never after it. Any other tie takes the best-ranked files without a model call.
export async function libraryFor(item: ReplyItem, meta: { source: string; ref: string; app?: string; compose?: boolean; box?: string; instance?: string; request?: string }, deps: FlowDeps, notes?: string[]): Promise<LibraryFile[] | undefined> {
	if (item.kind !== "mail" || !canAttach(meta.source)) return undefined;
	const roots = await attachFolders(meta.app ? { ref: meta.ref, app: meta.app, compose: meta.compose, box: meta.box, instance: meta.instance } : meta.ref);
	if (!roots.length) return undefined;
	const pick = asksForFile(item.text) ? deps.pick ?? pickByModel(item, meta.ref, deps) : undefined;
	return matchLibrary(roots, { subject: item.subject ?? "", text: item.text }, pick, { request: [meta.request, item.subject, item.text].filter(Boolean).join("\n"), ...(notes ? { notes } : {}) });
}

export const CANDIDATE_MAX = 12;
export type Candidates = { files: LibraryFile[]; /** Rule entries that name no file. */ missing: string[] };

// The files the model may choose from for a mail, before the draft is written: the matched rule's files (resolved) first, then the library files that
// share a word with the mail, CANDIDATE_MAX in all. Plain code, no model call; the model sees their names. undefined: this mail has no folder to choose from.
// `folders`: the mailbox's own folders, in front of the app's 첨부 파일 폴더 (box.ts boxFolders), or instead of it for an `alone` box; empty = the single folder as before.
export async function candidatesFor(item: ReplyItem, meta: { source: string; ref: string; box?: string; instance?: string }, rule?: DraftRule, folders: string[] = [], alone = false): Promise<Candidates | undefined> {
	if (item.kind !== "mail" || !canAttach(meta.source)) return undefined;
	const roots = await attachFolders(meta.box ? { ref: meta.ref, app: item.app ?? "mail", box: meta.box, instance: meta.instance } : meta.ref, { ...(folders.length || alone ? { folders, alone } : {}) });
	if (!roots.length) return undefined;
	const rules = autoAttach();
	if (rules.error) return { files: [], missing: [] };
	const library = listLibraries(roots).filter(f => !isWithheld(f.rel, rules));
	const narrow = narrowRuleOf(`${item.subject ?? ""}\n${item.text}`, rules);
	const files: LibraryFile[] = [], missing: string[] = [];
	const add = (f: LibraryFile) => void (files.length < CANDIDATE_MAX && !files.some(x => x.path === f.path) && files.push(f));
	for (const entry of rule?.files ?? []) {
		const found = roots.map(r => {
			const p = ruleFilePath(entry, r);
			return p ? { rel: relative(r, p).split(sep).join("/"), path: p } : undefined;
		}).find(Boolean);
		if (!found) missing.push(entry);
		else if (!isWithheld(found.rel, rules) && (!narrow || narrow.only.test(found.rel.normalize("NFC")))) {
			add(library.find(f => f.path === found.path) ?? { rel: basename(found.path), path: found.path, size: statSync(found.path).size });
		}
	}
	// The words that name the work first: "음원" alone would fill the list with every song's audio and leave the asked song's score off it.
	const q = { subject: item.subject ?? "", text: item.text };
	const work = { subject: withoutKindWords(q.subject), text: withoutKindWords(q.text) };
	// A mail that quotes the earlier mail: the works its sender names himself go first, or the works of the quote fill the list and the asked one's files fall off it.
	const own = ownWords(item.text);
	const rankQuery = (qq: { subject: string; text: string }) => {
		const raw = rankLibrary(library, qq).filter(r => r.score > 0);
		return narrow ? raw.filter(r => narrow.only.test(r.file.rel.normalize("NFC"))) : raw;
	};
	const asked = own === item.text ? [] : rankQuery({ subject: "", text: withoutKindWords(own) });
	const ctx = item.context ? rankQuery({ subject: "", text: withoutKindWords(item.context) }) : [];
	for (const r of [...asked, ...rankQuery(work), ...rankQuery(q), ...ctx]) add(r.file);
	return { files, missing };
}

// What the model chose among the candidates (ReplyResult.files); undefined = it made no choice, so the caller keeps today's matching.
export const chosenFrom = (c: Candidates | undefined, names: string[] | undefined): LibraryFile[] | undefined => (c ? (c.files.length ? (names ? c.files.filter(f => names.some(n => fileNameKey(n) === fileNameKey(f.rel))) : undefined) : []) : undefined);

// Whether the mail asks for a file: the ask is often in its subject alone ("문서 요청드립니다", then "1탄, 2탄 다 받을 수 있을까요?").
export const mailAsksFile = (item: Pick<ReplyItem, "subject" | "text">): boolean => asksForFile(ownClaimText(item.subject, item.text));

// A reply that promises a file or answers a mail that asks for one: the best matches of the 첨부 파일 폴더 are staged for the owner to confirm
// (they go out only with the owner's 보내기). Nothing fits -> the approval carries the warning and says so. A source that cannot send files gets neither.
// `files`: the files already chosen (the model's choice among candidatesFor, or libraryFor's match); only those are staged. A file that cannot be copied
// (an iCloud file still away) is kept in rec.wantFiles, never lost. Returns why a chosen file is not on the draft (one line each), for the card;
// one file that cannot be copied never keeps the others off.
export async function stageForReply(rec: DraftRec, deps: FlowDeps, files?: Promise<LibraryFile[] | undefined>): Promise<string[]> {
	if (rec.kind !== "mail") return [];
	rec.asksFile = mailAsksFile(rec.item) || undefined;
	const wants = !!rec.asksFile || claimsAttachment(ownClaimText(rec.subject, rec.body));
	const attachNotes: string[] = [];
	const found = files ? await files : wants ? await libraryFor(rec.item, rec, deps, attachNotes) : undefined;
	const attachErr = autoAttach().error;
	if (attachErr) {
		const note = AUTO_ATTACH_ERR(attachErr);
		if (!rec.notes?.includes(note)) rec.notes = [...(rec.notes ?? []), note];
		return [];
	}
	for (const n of attachNotes) if (!rec.notes?.includes(n)) rec.notes = [...(rec.notes ?? []), n];
	if (!found || (!found.length && !wants)) return [];
	if (!found.length) rec.libraryMiss = true;
	// Together, not one by one: each evicted iCloud file may wait for its download, and the offer queue waits on this draft.
	const want = rec.wantFiles ?? [];
	const failed = await stageFiles(rec.id, found.map(f => f.path), want, deps.stage);
	if (want.length) rec.wantFiles = want;
	// Files are on the draft now: a model question that says no file can be attached is false.
	if (stagedFiles(rec.id).length) rec.questions = withoutNoFileClaims(rec);
	return failed;
}

// A revised draft looks for files again with the same library pick (the first one ran before the words existed): when the owner's change names a file,
// those matches are added; else when the draft asks for a file or promises one and none is staged, the mail's own pick runs. Files already on the draft
// (the owner's own, or an earlier pick) stay. Returns why a matched file is not on the draft.
async function restageForRevision(rec: DraftRec, change: string, deps: FlowDeps, choice?: { rev: Revision; chosen: string[]; detached?: string[]; delta?: boolean; additive?: boolean }, skipLibraryScan = false, notesOut?: string[]): Promise<string[]> {
	if (rec.kind !== "mail" || !canAttach(rec.source)) return [];
	if (choice) {
		const have = stagedFiles(rec.id);
		const chosenKeys = new Set(choice.chosen.map(fileNameKey));
		if (!choice.additive) {
			for (let i = have.length - 1; i >= 0; i--) if (!chosenKeys.has(fileNameKey(have[i]!.name))) removeStagedFile(rec.id, i);
		}
		const add = choice.rev.lib.filter(f => chosenKeys.has(fileNameKey(f.rel)) && !have.some(h => h.name === stagedName(basename(f.path))));
		const keptWant = (rec.wantFiles ?? []).filter(w => {
			if (choice.additive) return true;
			if (choice.delta) return !(choice.detached ?? []).some(d => fileNameKey(d) === fileNameKey(w.name) || fileNameKey(d) === fileNameKey(stagedName(w.name)));
			return chosenKeys.has(fileNameKey(w.name)) || chosenKeys.has(fileNameKey(stagedName(w.name)));
		});
		const download = deps.stage?.download ?? requestDownload;
		for (const w of keptWant) if (deps.stage?.download || !existsSync(w.path) || existsSync(cloudPlaceholder(w.path))) download(w.path);
		const want: Want[] = [...keptWant];
		const toStage = add.filter(f => !want.some(w => w.path === f.path));
		const failed = await stageFiles(rec.id, toStage.map(f => f.path), want, deps.stage);
		if (want.length) rec.wantFiles = want;
		else delete rec.wantFiles;
		if (stagedFiles(rec.id).length) {
			delete rec.libraryMiss;
			rec.questions = withoutNoFileClaims(rec);
		}
		return failed;
	}
	if (skipLibraryScan) {
		if (stagedFiles(rec.id).length) {
			delete rec.libraryMiss;
			rec.questions = withoutNoFileClaims(rec);
		}
		return [];
	}
	const rules = autoAttach();
	if (rules.error) {
		notesOut?.push(AUTO_ATTACH_ERR(rules.error));
		return [];
	}
	const roots = await attachFolders(rec);
	if (!roots.length) return [];
	const have = () => new Set(stagedFiles(rec.id).map(f => f.name));
	const directive = changeDirective(change);
	const reqText = [directive, rec.request, rec.item.subject, rec.item.text].filter(Boolean).join("\n");
	const pick = deps.pick ?? pickByModel({ ...rec.item, subject: directive, text: `${directive}\n${rec.request ?? rec.item.text}` }, rec.ref, deps);
	const named = ADDS_FILE.test(directive) && !asksFileOff(change) ? await matchLibrary(roots, { subject: directive, text: directive }, pick, { request: reqText, ...(notesOut ? { notes: notesOut } : {}) }) : [];
	let found = named.filter(f => !have().has(stagedName(basename(f.path))));
	const wants = claimsAttachment(ownClaimText(rec.subject, rec.body));
	let missed = false;
	if (!named.length && !have().size && wants) {
		found = (await libraryFor(rec.item, rec, deps, notesOut)) ?? [];
		missed = !found.length && !autoAttach().error;
	}
	const want = rec.wantFiles ?? [];
	const failed = await stageFiles(rec.id, found.map(f => f.path), want, deps.stage);
	if (want.length) rec.wantFiles = want;
	if (stagedFiles(rec.id).length) {
		delete rec.libraryMiss;
		rec.questions = withoutNoFileClaims(rec);
	} else if (missed) rec.libraryMiss = true;
	return failed;
}

export type Step = { ok: boolean; text: string; /** The id of the draft a revision made. */ id?: string; /** The approved send itself failed (not the approval gate): the owner has to hear it. */ sendFailed?: true;
	/** A send that did not go out: whether it surely did not or may have, and the reason code (absent on success, where the mail went out). */ sent?: Exclude<Sent, "yes">; code?: string; vars?: Record<string, string | number>;
	/** A revision: the draft it replaced, and the lesson it recorded (none when the change was only about that draft). */ replaces?: string; lesson?: Lesson };

// The change stays verbatim in the draft's own `changes`.
// `learn: false`: the caller hands the returned lesson to the entry itself (hub/reply-actions.ts, which shows the result on the card).
async function reviseClaimed(id: string, change: string, deps: FlowDeps, opts: { learn?: false; ask?: string }): Promise<Step> {
	const found = getDraft(id);
	const old = found && withRecipient(found);
	if (!old) return { ok: false, text: `초안 ${id}을(를) 찾지 못했어요` };
	if (old.status !== "pending") return { ok: false, text: `초안 ${id}은(는) 이미 ${old.status} 상태라 고칠 수 없어요` };
	if (!change.trim()) return { ok: false, text: "무엇을 고칠지 적어 주세요 (--change)" };
	const trace = deps.trace ?? draftTrace();
	const traced: FlowDeps = { ...deps, trace };
	// The words are rewritten knowing which files ride on the draft now.
	const held = stagedFiles(old.id).map(f => f.name);
	const before = heldAndWanted(old);
	const directive = changeDirective(change);
	const mentionsHeld = held.some(h => {
		const stem = h.replace(/\.[^.]+$/, "").toLowerCase();
		return stem.length >= 2 && directive.toLowerCase().includes(stem);
	});
	const hasFileChange = fileChange().test(directive);
	const hasAddsFile = ADDS_FILE.test(directive);
	const hasFileOff = asksFileOff(change);
	const hasMissingFile = !held.length && (Boolean(old.libraryMiss) || claimsAttachment(ownClaimText(old.subject, old.body)));
	const wantsCandidates = hasFileChange || FILE_MENTION.test(directive) || hasAddsFile || hasFileOff || mentionsHeld || hasMissingFile;
	const rev = wantsCandidates ? await revisionCandidates(old, directive) : undefined;
	const asked = old.request === undefined ? old.item : { ...old.item, text: old.request };
	const item = rev
		? { ...asked, ...(held.length ? { files: held } : {}), ...(rev.names.length ? { candidates: rev.names } : {}), ...(rev.hasFolder ? { librarySearched: true } : {}) }
		: held.length
			? { ...asked, files: held }
			: asked;
	const rules = draftRules(old, asked);
	const r = await reviseReply(item, rules.style(), { to: old.to, ...(old.cc?.length ? { cc: old.cc } : {}), subject: old.subject, body: old.body }, opts.ask ?? change, callOf(traced, old.item, old.ref, "revise"));
	if (r.action === "skip") return { ok: false, text: `고친 초안을 만들지 못했어요: ${r.reason}` };
	const rec = toRec(old.item, { ...(old.box && old.instance ? { box: old.box, instance: old.instance } : {}), source: old.source, mailId: old.mailId, ref: old.ref, ...(old.account ? { account: old.account } : {}), ...(old.origAttachments ? { origAttachments: old.origAttachments } : {}) }, r, [...old.changes, change], traced);
	if (r.edits?.subject) {
		rec.subject = stripControl(r.edits.subject).replace(/\s+/g, " ").trim();
		rec.subjectEdited = true;
	} else if (old.subjectEdited) {
		rec.subjectEdited = true;
		if (old.subject !== undefined) rec.subject = old.subject;
	}
	const edited = getDraft(id);
	const kept = edited?.status === "pending" ? withRecipient(edited) : old;
	const selfAddrs = old.item.self ?? [];
	const asksRcpt = asksRecipientChange(change);
	const changeAddrs = new Set(addressesOf(change).map(gmailKey));
	const allowed = new Set([old.item.from, old.item.replyTo ?? "", ...(old.item.cc ?? []), ...(old.item.to ?? [])].flatMap(addressesOf).map(gmailKey));
	const parsedTo = asksRcpt && r.edits?.to?.length ? parseRecipients(r.edits.to, selfAddrs) : undefined;
	if (parsedTo?.ok && parsedTo.list.length) {
		rec.to = recipientText(parsedTo.list);
		const allExplicit = parsedTo.list.every(a => allowed.has(gmailKey(a)) || changeAddrs.has(gmailKey(a)));
		if (allExplicit && (parsedTo.list.some(a => !allowed.has(gmailKey(a))) || kept.ownerRecipients)) rec.ownerRecipients = true;
	} else {
		rec.to = kept.to;
		if (kept.ownerRecipients) rec.ownerRecipients = true;
	}
	const parsedCc = asksRcpt && r.edits?.cc !== undefined ? parseRecipients(r.edits.cc, selfAddrs) : undefined;
	if (parsedCc?.ok) {
		if (parsedCc.list.length) {
			rec.cc = parsedCc.list;
			const ccExplicit = parsedCc.list.every(a => allowed.has(gmailKey(a)) || changeAddrs.has(gmailKey(a)));
			if (ccExplicit && parsedCc.list.some(a => !allowed.has(gmailKey(a)))) rec.ownerCc = true;
		} else delete rec.cc;
	} else if (kept.cc?.length) rec.cc = kept.cc;
	rec.replaces = old.id;
	if (!rec.recipient && old.recipient) rec.recipient = old.recipient;
	if (old.brief) rec.brief = old.brief;
	if (kept.mode) rec.mode = kept.mode;
	if (old.asksFile) rec.asksFile = true;
	if (old.wantFiles?.length) rec.wantFiles = old.wantFiles;
	if (old.libraryMiss) rec.libraryMiss = true;
	if (old.compose) rec.compose = true;
	if (old.manual) rec.manual = true;
	if (old.request !== undefined) rec.request = old.request;
	if (old.accounts) rec.accounts = old.accounts;
	if (old.origin) rec.origin = old.origin;
	if (old.rule) rec.rule = old.rule;
	carryStagedFiles(old.id, rec.id);
	const explicitDelta = !!(r.edits?.attach?.length || r.edits?.detach?.length);
	const wantsFileEdit = explicitDelta || hasFileChange || hasAddsFile || Boolean(rev?.changeHits && (hasFileOff || r.files));
	const additive = !explicitDelta && !!r.files && isAdditiveFileChange(change);
	const detachKeys = new Set((r.edits?.detach ?? []).map(fileNameKey));
	const chosen = r.files ?? [...held.filter(h => !detachKeys.has(fileNameKey(h))), ...(r.edits?.attach ?? [])];
	const fileChoice = rev && wantsFileEdit && (r.files || explicitDelta) ? { rev, chosen, ...(explicitDelta ? { delta: true, detached: r.edits?.detach } : {}), ...(additive ? { additive: true } : {}) } : undefined;
	const keptFiles = r.edits?.fileAction === "keep" || !!r.edits?.missingFiles?.length;
	const needsClaimedFile = !stagedFiles(rec.id).length && claimsAttachment(ownClaimText(rec.subject, rec.body)) && !keptFiles;
	const fallbackAdds = !fileChoice && !keptFiles && hasAddsFile && !hasFileOff;
	const skipLibraryScan = !fileChoice && !fallbackAdds && !needsClaimedFile;
	const restageNotes: string[] = [];
	const notStaged = await restageForRevision(rec, change, traced, fileChoice, skipLibraryScan, restageNotes).catch(e => [(e as Error).message]);
	if (r.edits?.missingFiles?.length) notStaged.push(`첨부 파일 폴더에서 찾지 못했어요: ${r.edits.missingFiles.join(", ")}`);
	if (rec.kind === "mail" && canAttach(rec.source) && ((hasFileChange && (r.edits?.fileAction !== "keep" || (hasFileOff && held.length > 0))) || !!r.edits?.missingFiles?.length) && heldAndWanted(rec) === before) Object.assign(rec, { fileChangeMissed: stagedFiles(rec.id).map(f => f.name) }, rev && !r.files && hasFileOff ? { fileChangeWhy: "undecided" } : (await attachFolders(old)).length ? {} : { fileChangeWhy: "no_folder" });
	await checkDraft(rec, undefined, r.judged ?? []);
	keepCallNotes(rec, r.warnings, old.notes);
	for (const n of restageNotes) if (!rec.notes?.includes(n)) rec.notes = [...(rec.notes ?? []), n];
	const conflict = addRevision(rec, old.id);
	if (conflict) {
		for (let n = stagedFiles(rec.id).length; n > 0; n--) removeStagedFile(rec.id, n - 1);
		return { ok: false, text: revisionRefused(id, conflict) };
	}
	if (rec.wantFiles?.length) retryWanted(rec.id, traced.stage);
	// Learned only once the new draft is stored: a revise that failed teaches nothing.
	const learnt = learnedOf(r, change);
	const lesson: Lesson = { keys: keysOf(rules, rec), words: learnt.line, proposal: { once: learnt.once, scope: learnt.scope, forbid: learnt.forbid }, evidence: { draft: old.body, change } };
	const said: Learnt | undefined = opts.learn === false ? undefined : await learn({ source: "revise", ref: rec.id, ...lesson }, traced);
	return { ok: true, text: askText(rec, [...r.warnings, ...notStaged], said ? `답장 초안을 고쳤어요. ${said.text}` : "답장 초안을 고쳤어요"), id: rec.id, replaces: old.id, lesson };
}

export async function reviseDraft(id: string, change: string, deps: FlowDeps, opts: { learn?: false; ask?: string } = {}): Promise<Step> {
	const release = claimSend(`${claimFile(id)}.revise`, true);
	if (!release) return { ok: false, text: `초안 ${id}은(는) 지금 고치는 중이라 한 번 더 고치지 않았어요` };
	try {
		return await reviseClaimed(id, change, deps, opts);
	} finally {
		release();
	}
}

const revisionRefused = (id: string, c: RevisionConflict): string => {
	const why = c.kind === "gone" ? `초안 ${id}이(가) 고치는 동안 사라졌어요` : c.kind === "closed" ? `초안 ${id}은(는) 고치는 동안 ${c.status} 상태가 되었어요` : `이 메일에 더 새 초안 ${c.id}이(가) 기다리고 있어요`;
	return `${why}. 고친 초안은 저장하지 않았어요`;
};

/** 보내지 않기: the draft is dropped. `why`: the reason the owner gave with it ("3) 보내지 않기 - <reason>", the card's note), learned through the one entry (learn.ts, counted by `learningSettled`); no reason, nothing learned. */
export function dropDraft(id: string, why?: { reason: string; deps: FlowDeps }): Step {
	const d = getDraft(id);
	if (!d) return { ok: false, text: `초안 ${id}을(를) 찾지 못했어요` };
	if (d.status !== "pending" && d.status !== "held") return { ok: false, text: `초안 ${id}은(는) 이미 ${d.status} 상태예요` };
	setStatus(id, "dropped");
	if (why?.reason.trim()) void learnDropReason(d, why.reason, why.deps);
	return { ok: true, text: `초안 ${id}을(를) 버렸어요` };
}

const learnDropReason = (d: DraftRec, reason: string, deps: FlowDeps): Promise<void> =>
	track(
		learn({ source: "drop", ref: d.id, keys: keysOf(draftRules(d, d.item), d), words: reason }, deps).then(
			() => undefined,
			e => console.error(`reply draft: why ${d.id} was not sent was not recorded: ${(e as Error).message}`),
		),
	);

/** 되돌리기 after the owner's 보내지 기: a dropped draft waits for approval again. A sent or replaced (stale) draft stays as it is, and so does one
 * whose mail already has a newer draft waiting, so a mail never has two drafts pending. With `deps.run` a zele reply's thread is read as a send reads
 * it (senders.ts threadMoved): answered outside dotz or followed by a newer mail stays dropped; a thread that cannot be read does not block it. */
export async function restoreDraft(ref: string, deps: Pick<FlowDeps, "run"> = {}): Promise<{ ok: boolean; text: string; code?: "stale" }> {
	const d = getDraft(ref);
	if (!d) return { ok: false, text: `초안 ${ref}을(를) 찾지 못했어요` };
	if (d.status === "pending") return { ok: true, text: `초안 ${ref}은(는) 이미 기다리는 중이에요` };
	if (d.status !== "dropped") return { ok: false, text: `초안 ${ref}은(는) 이미 ${d.status} 상태라 되돌릴 수 없어요` };
	if (draftViews().some(x => x.id !== d.id && x.ref === d.ref && x.status === "pending")) return { ok: false, text: `같은 메일에 새 초안이 있어서 초안 ${ref}은(는) 되돌리지 않았어요` };
	if (draftViews().some(x => x.id !== d.id && x.ref === d.ref && x.created > d.created && (x.status === "sent" || x.status === "answered"))) return { ok: false, text: `이미 답한 메일이라 초안 ${ref}은(는) 되돌리지 않았어요` };
	if (deps.run && d.source === "zele" && !d.compose) {
		const seen = await threadMoved(d, deps.run, zeleAccountOf(d));
		if (seen.unread) console.error(`reply draft: ${ref} restored without reading its thread: ${seen.unread.stderr.trim() || `exit ${seen.unread.code}`}`);
		if (seen.moved === "answered") return { ok: false, code: "stale", text: `이미 이 메일에 답했어요. 초안 ${ref}은(는) 되돌리지 않았어요` };
		if (seen.moved === "newer") return { ok: false, code: "stale", text: `그사이 새 메일이 와서 초안 ${ref}은(는) 낡았어요. 되돌리지 않았어요` };
	}
	setStatus(ref, "pending");
	return { ok: true, text: `초안 ${ref}을(를) 되돌렸어요` };
}

// Refuses unless the user's latest pick for this exact draft id, made after the draft was created, is 1) 보내기 of the version stored now (its
// approvalHash, view.ts mailHash, read before the recipient fill below like the gateway's own gate reads it; hub/draft-approval.ts draftVerdict:
// typed chat is never read there); lints again first.
// `withReply`: the mail rides on a comment reply (hub/comments/linked.ts) and the caller is that reply's send, which has already passed the
// reply's gate (the owner's pick on the one card, or the owner's own click); a linked mail is refused without it.
// `asIs`: with `withReply`, the owner picked 이대로 보내기 on the card (without it the verdict says so). A mail whose files disagree with its words, or that goes to
// an address the original mail never named, is refused before it goes out unless he did; the draft stays pending so the card can still be answered.
// `retry`: the owner pressed 다시 보내기 on purpose; only then is a claim left by a sender that died (the mail may have gone out) taken over.
export async function sendDraft(id: string, deps: FlowDeps, opts: { withReply?: true; asIs?: true; retry?: true; learn?: false } = {}): Promise<Step> {
	const stored = getDraft(id);
	const d = stored && withRecipient(stored);
	if (!d) return { ok: false, text: `초안 ${id}을(를) 찾지 못했어요`, sent: "no", code: "gone" };
	if (d.status !== "pending") return { ok: false, text: `초안 ${id}은(는) 이미 ${d.status} 상태라 보내지 않았어요`, sent: "no", code: "gone" };
	const card = opts.withReply ? undefined : linkedComment(id);
	if (card) return { ok: false, text: `이 메일은 댓글 답글(${card})과 한 장으로 승인해요. 그 카드에서 사용자가 보내기를 누르면 답글과 함께 나가요`, sent: "no", code: "not_approved" };
	const approved = opts.withReply ? undefined : mailHash(stored ?? d);
	const v: DraftVerdict = opts.withReply ? { verdict: opts.asIs ? "send-as-is" : "send" } : draftVerdict(paths.inbox(), d.id, Date.parse(d.created), approved);
	if (v.verdict === "changed") return { ok: false, text: reasonOf("changed").text, sent: "no", code: "changed" };
	if (v.verdict === "waiting" || v.verdict === "spent") return { ok: false, text: v.verdict === "waiting" ? WAITING_REFUSED : SPENT_REFUSED, sent: "no", code: "not_approved" };
	if (v.verdict === "drop" || v.verdict === "skip") {
		dropDraft(id, v.detail ? { reason: v.detail, deps } : undefined);
		return { ok: false, text: "보내지 않기로 한 초안이에요", sent: "no", code: "not_approved" };
	}
	if (v.verdict === "edit") return { ok: false, text: `고치기를 골랐어요${v.detail ? ` (${v.detail})` : ""}. revise로 고친 뒤 다시 물어봐 주세요`, sent: "no", code: "not_approved" };
	if (v.verdict !== "send" && v.verdict !== "send-as-is") return { ok: false, text: "아직 보내도 된다는 답을 받지 못했어요", sent: "no", code: "not_approved" };
	// A chosen file that was still downloading (iCloud) is tried once more here: the send takes it as soon as its bytes are on this computer.
	const heldBefore = stagedFiles(id).map(f => f.name);
	const chosen = (d.wantFiles ?? []).map(w => stagedName(w.name)).filter(name => !heldBefore.includes(name));
	if (d.wantFiles?.length && (await stageWanted(id, deps.stage))) d.wantFiles = getDraft(id)?.wantFiles;
	const pendingFiles = notYetStaged(d);
	if (pendingFiles.length && v.verdict === "send-as-is") {
		return { ok: false, text: `${ATTACH_REFUSED} 아직 못 붙인 파일: ${pendingFiles.join(", ")}`, sent: "no", code: "file_pending" };
	}
	const attachWarn = draftAttachIssues(d);
	const issues = v.verdict === "send" ? attachWarn : [];
	const owned = v.verdict === "send-as-is" && attachWarn.length === 0 && !d.libraryMiss ? { anyRecipient: true as const } : {};
	// Only a chosen file still on its way (and nothing else wrong) is `file_pending`, which code may retry; any other mismatch waits for the owner.
	if (issues.length) return { ok: false, text: `${ATTACH_REFUSED} ${issues.join(" · ")}. ${ATTACH_AS_IS_HINT}`, sent: "no", ...(issues.length === 1 && pendingFiles.length ? { code: "file_pending" } : { code: "attach_mismatch", vars: { issues: issues.join(" · ") } }) };
	const found = readCheck(d, owned).refuse;
	if (found.length) return { ok: false, text: `${LINT_REFUSED} ${found.map(ownerWarning).join(" · ")}`, sent: "no", ...lintCode(found[0]!) };
	if (!d.compose && d.kind === "mail" && mailRepliedAlready(d.ref, d.manual ? d.created : undefined)) return { ok: false, text: "이미 이 메일에 답했어요. 이 초안은 보내지 않았어요", sent: "no", code: "stale" };
	const extDup = await checkExternalDuplicate(d, { run: deps.run, skipChannel: !deps.send || (!deps.run && !deps.webmailSent), webmailSent: deps.webmailSent });
	if (extDup) {
		answerDraftById(d.id, { at: extDup.at, how: "external" });
		return { ok: false, text: "이미 외부에서 보낸 메일이에요", sent: "no", code: "stale" };
	}
	// One approval, one run (qa-clean-8 N15): the run that took the claim under this token (the gateway's `go`, or a pick no gateway holds) used it
	// up, even one killed mid-send; a takeover (`--retry`) or a second run under it needs a new `go` or the owner's new pick.
	if (v.token && (v.go || opts.retry) && claimToken(claimFile(id)) === v.token) return { ok: false, text: SPENT_REFUSED, sent: "no", code: "not_approved" };
	// A second send of the same draft (a double tap, a replayed answer, the CLI beside the gateway) waits for no one: it is refused.
	if (!opts.retry && claimHolder(claimFile(id)) === "dead") return { ok: false, text: `초안 ${id}은(는) 지난번에 보내다가 멈춰서 메일이 이미 나갔을 수 있어요. 보낸편지함을 확인하고, 안 나갔을 때만 다시 보내기를 눌러 주세요`, sent: "maybe", code: "interrupted" };
	const release = claimSend(claimFile(id), opts.retry === true);
	if (!release) return { ok: false, text: `초안 ${id}은(는) 지금 보내는 중이라 한 번 더 보내지 않았어요`, sent: "no", code: "already_sending" };
	if (v.token) keepClaimToken(claimFile(id), v.token);
	let keepClaim = false;
	try {
		const now = getDraft(id);
		if (now?.status !== "pending") return { ok: false, text: `초안 ${id}은(는) 이미 ${now?.status ?? "없는"} 상태라 보내지 않았어요`, sent: "no", code: "gone" };
		const view = mailView(now);
		const alike = !approved || approvalHash(view) === approved || approvalHash({ ...view, draft: { ...view.draft, attachments: view.draft.attachments?.filter(f => !chosen.includes(f.name)) } }) === approved;
		const fresh = withRecipient(now);
		if (!alike || (v.verdict === "send" && draftAttachIssues(fresh).length) || readCheck(fresh, owned).refuse.length) return { ok: false, text: reasonOf("changed").text, sent: "no", code: "changed" };
		let out: SendOutcome;
		try {
			out = await (deps.send ?? (rec => sendWith(rec, deps.run ?? realRunner, { precheckedLocal: true, webmailSent: deps.webmailSent })))(withRecipient(now));
		} catch (e) {
			console.error(`reply draft: sending ${id} threw: ${(e as Error).stack ?? (e as Error).message}`);
			out = { ok: false, message: `보내지 못했어요: ${(e as Error).message}`, sent: "maybe", code: "unknown" };
		}
		// Told right after the transport answered and before any bookkeeping write: a status write that throws after the mail left cannot turn it into a failure.
		// A sender that does not say where the mail is: out when it says ok, else it may have gone out.
		const where: Outcome = out.ok ? { sent: out.sent ?? "yes" } : { sent: out.sent ?? "maybe", code: out.code ?? "unknown", ...(out.vars ? { vars: out.vars } : {}) };
		deps.onOutcome?.(where);
		if (!out.ok) return { ok: false, text: out.message, sendFailed: true, sent: where.sent === "no" ? "no" : "maybe", code: where.code, ...(where.vars ? { vars: where.vars } : {}) };
		try {
			setStatus(id, "sent");
		} catch (e) {
			keepClaim = true;
			console.error(`reply draft: ${id} went out but its status was not saved: ${(e as Error).message}`);
			return { ok: true, text: `${out.message} 다만 초안 상태를 저장하지 못해서 초안이 아직 대기 중으로 보일 수 있어요. 다시 보내지는 않아요` };
		}
		const filled = withRecipient(now);
		if (filled !== now) {
			try {
				patchDraft(id, { to: filled.to, item: filled.item, questions: filled.questions });
			} catch (e) {
				console.error(`reply draft: the address filled in for ${id} was not saved: ${(e as Error).message}`);
			}
		}
		// A text the owner wrote himself (직접 수정) teaches what he changed, in the profile of that draft, once it went out (design 3.4).
		const edited = now.editedFrom !== undefined && now.editedFrom.replace(/\s+/g, "") !== now.body.replace(/\s+/g, "");
		if (edited && opts.learn !== false) void learnSentEdit(id, deps);
		// A draft the owner changed is his own wording now: it joins his past replies. An unchanged bot draft never does. A new mail answers no mail,
		// except one that rode on a comment reply: it answers that comment, and is kept tagged with the comment's source.
		const comment = now.kind === "mail" && now.compose && opts.withReply ? mailComment(id) : undefined;
		const received = now.compose ? (comment?.text ?? "") : now.item.text;
		if (now.kind === "mail" && (now.changes.length > 0 || edited) && received.trim()) {
			try {
				const source = pairSource(now.source);
				addPair("mail", { received, reply: now.body, at: nowOf(deps).getTime(), edited: true, ...(addressesOf(now.item.from)[0] ? { from: addressesOf(now.item.from)[0] } : {}), ...(source !== "zele" ? { source } : {}), ...(comment ? { via: `comment:${comment.source}` } : {}) });
			} catch (e) {
				console.error(`reply draft: sent draft ${id} not kept as a past reply: ${(e as Error).message}`);
			}
		}
		return { ok: true, text: out.message };
	} finally {
		if (!keepClaim) release();
	}
}

export const kindOf = (v: string | undefined): ReplyKind => (v === "comment" || v === "chat" ? v : "mail");
