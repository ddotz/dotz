// A mail draft as the one reply flow shows it (hub/reply-types.ts DraftView), and the approval fingerprint of that view. The gateway's mail
// adapter (hub/reply-mail.ts) draws its cards from it and the send CLI's gate (flow.ts sendDraft) hashes it, so the version the owner approved
// and the version a CLI would send are read the same way in both processes.
import { attachIssues } from "../../../hub/attach-check.ts";
import { approvalHash, fileSizeText } from "../../../hub/draft-approval.ts";
import { leftOutNote } from "../../../hub/reply-draft.ts";
import type { DraftView, ReplyKind } from "../../../hub/reply-types.ts";
import { readCheck } from "./check-draft.ts";
import { ownerWarning } from "./lint-findings.ts";
import { canAttach, webmailSite, zeleAccountOf } from "./senders.ts";
import { fileDigest, stagedFiles, stagedName } from "./staged.ts";
import { getDraftView, type DraftRec } from "./store.ts";

const STATE: Record<DraftRec["status"], DraftView["draft"]["state"]> = { pending: "pending", dropped: "dropped", stale: "stale", sent: "sent", answered: "closed", held: "closed" };
const kindOf = (rec: DraftRec): ReplyKind => (webmailSite(rec.source) ? "webmail" : "mail");

/** The mail record a draft answers (hub/mail.ts mailByKey): its text, read only for a draft that kept none, and its 댓글로 이미 답했어요 mark (CM-13). */
export type MailOf = (key: string) => { from?: string; subject?: string; summary?: string; preview?: string; commentReplyAt?: string; reply?: string } | undefined;

function answeredByComment(rec: DraftRec, mailOf: MailOf): Pick<DraftView, "answeredElsewhere"> {
	const mark = rec.compose ? undefined : mailOf(rec.ref)?.commentReplyAt;
	if (!mark) return {};
	const at = Date.parse(mark);
	return { answeredElsewhere: { via: "comment", ...(Number.isFinite(at) ? { at } : {}) } };
}

// What the draft answers, quoted on its card. The reply the owner writes under an open mail (hub/mail-manual.ts) keeps no text of that mail,
// so the card reads the mail record instead: its first lines, else its summary, else its subject.
function originalOf(rec: DraftRec, mailOf: MailOf): NonNullable<DraftView["original"]> {
	const m = rec.item.text.trim() ? undefined : mailOf(rec.ref), subject = rec.item.subject || m?.subject;
	return { who: rec.item.from || m?.from || "", text: m ? m.preview || m.summary || subject || "" : rec.item.text, ...(subject ? { subject } : {}) };
}

/** The account a send of `rec` goes out from (senders.ts zeleAccountOf; a send that would settle one from the logins records it and is refused `changed`, so no mail leaves from an account no card showed), and `held` when several accounts are logged in and none is chosen, so it is not sent yet. A webmail site has only the account its record names. */
export function sendAccountOf(rec: DraftRec): { account?: string; held?: true } {
	if (webmailSite(rec.source)) return rec.account ? { account: rec.account } : {};
	const account = zeleAccountOf(rec);
	return account ? { account } : rec.accounts ? { held: true } : {};
}

/** A 고치기 asked for other files and the files stayed as they were, as the card says why (store.ts fileChangeWhy): what it asked for is not in the 첨부 파일 폴더, no folder is set for its mail app, or it takes a file off and the model, asked once more, still named no files. */
export const FILE_CHANGE_MISSED = "고쳐 달라고 한 파일을 첨부 파일 폴더에서 찾지 못해서 첨부는 그대로예요", FILE_CHANGE_NO_FOLDER = "메일 앱에 첨부 파일 폴더가 정해져 있지 않아 다른 파일을 찾지 못했고 첨부는 그대로예요", FILE_CHANGE_UNDECIDED = "뺄 파일을 정하지 못해서 첨부는 그대로예요. 뺄 파일 이름을 적어 다시 고쳐 주세요";

// What the owner confirms before this draft goes, as he reads it on the card and in the refused send (a pick of 이대로 보내기 lets it through): what its words and its files
// disagree on (hub/attach-check.ts), the files chosen for it that are not on it yet (mail only; a source that cannot carry files has none), and what the stored check warns
// of (check-draft.ts: a ban the text still holds, the style judge's notes).
export function draftAttachIssues(rec: DraftRec, staged?: readonly { name: string }[]): string[] {
	const held = readCheck(rec).warn.map(ownerWarning);
	if (rec.kind !== "mail" || !canAttach(rec.source)) return held;
	const files = (staged ?? stagedFiles(rec.id)).map(f => f.name);
	const want = notYetStaged(rec, files);
	const found = files.length || !want.length ? attachIssues({ subject: rec.subject, body: rec.body, files, request: rec.compose ? rec.request : rec.item.text }).map(i => i.text) : [];
	if (rec.fileChangeMissed && sortedNames(rec.fileChangeMissed) === sortedNames(files)) found.push(rec.fileChangeWhy === "no_folder" ? FILE_CHANGE_NO_FOLDER : rec.fileChangeWhy === "undecided" ? FILE_CHANGE_UNDECIDED : FILE_CHANGE_MISSED);
	return [...found, ...(want.length ? [`아직 못 붙인 파일: ${want.join(", ")}`] : []), ...held];
}
export const sortedNames = (names: readonly string[]): string => [...names].sort().join("\n");
export const notYetStaged = (rec: DraftRec, fileNames?: readonly string[]): string[] => {
	const files = fileNames ?? stagedFiles(rec.id).map(f => f.name);
	return (rec.wantFiles ?? []).map(f => f.name).filter(n => !files.includes(stagedName(n)));
};

export function mailView(rec: DraftRec, mailOf: MailOf = () => undefined): DraftView {
	const pending = rec.status === "pending";
	const before = rec.replaces ? getDraftView(rec.replaces) : undefined;
	const staged = stagedFiles(rec.id);
	const attachments = staged.map(f => ({ name: f.name, size: fileSizeText(f.size), digest: fileDigest(f.path) }));
	const sendsFrom = sendAccountOf(rec);
	const issues = pending ? draftAttachIssues(rec, staged) : [];
	return {
		item: `mail:${rec.ref}`,
		ref: rec.id,
		kind: kindOf(rec),
		app: rec.profile ?? rec.app,
		label: rec.compose ? "새 메일" : "메일",
		conv: `mail:${rec.ref}`,
		at: Date.parse(rec.created) || 0,
		can: { send: pending, revise: pending, edit: pending, drop: pending, restore: rec.status === "dropped" },
		draft: {
			state: STATE[rec.status],
			toLabel: "받는이",
			to: rec.to,
			...(rec.cc?.length ? { cc: rec.cc } : {}),
			...(sendsFrom.account ? { account: sendsFrom.account } : {}),
			...(sendsFrom.held ? { accountHeld: true as const } : {}),
			...(rec.accounts?.length ? { accounts: rec.accounts } : {}),
			...(rec.subject ? { subject: rec.subject } : {}),
			text: rec.body,
			...(attachments.length ? { attachments } : {}),
			...(issues.length ? { attachIssues: issues } : {}),
			...(rec.leftOut ? { notes: [leftOutNote(rec.leftOut)] } : {}),
			...(rec.rule ? { rule: rec.rule.name } : {}),
			...(before ? { replaces: { ref: before.id, text: before.body } } : {}),
			...(rec.editedFrom !== undefined ? { edited: true as const } : {}),
		},
		...(rec.compose ? {} : { original: originalOf(rec, mailOf) }),
		...answeredByComment(rec, mailOf),
	};
}

/** The approvalHash of mail draft `rec` as it is stored now (the original it answers is not part of it). */
export const mailHash = (rec: DraftRec): string => approvalHash(mailView(rec));
