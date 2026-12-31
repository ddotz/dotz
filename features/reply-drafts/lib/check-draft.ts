// The one check a draft passes before its card (and again, without the model, when it is sent): bans (the tone files' literals, patterns and wording rules, the mailbox's 설정 금지),
// placeholders, the recipient, the length and the style judge with the owner's content bans. Every path that makes a draft (mail auto draft, compose, the mail riding on a comment
// reply, a revise) calls checkDraft once and keeps the result on the record (`rec.check`); the card and the send read it (flow.ts askText, draftAttachIssues, sendDraft).
// A recipient, length or placeholder finding refuses the send. A ban the text still holds after the one rewrite, and a judge note, are warnings: the owner sends the draft
// only by 이대로 보내기 (hub/draft-approval.ts), and no auto-send takes it.
import { lintReply, OWNER_MAX, ownerLint, styleConditions } from "../../../hub/reply-draft.ts";
import { type JudgeAsk, judgeStyle, STYLE_UNCHECKED_NOTE, styleWarnings } from "../../../hub/style-judge.ts";
import { draftRules } from "./draft-rules.ts";
import { type DraftCheck, type DraftRec, getDraft, patchDraft } from "./store.ts";

const BAN_FINDING = /^it uses the forbidden expression |^it breaks the owner's wording rule /;
const LENGTH_FINDING = /^the body is (\d+) characters; the limit is (\d+)$/;

/** The findings of `rec` now, with `judged` (the style judge's notes, kept from the check that asked the model) as they are: no model, so the send and the card read it as often as they like.
 *  `anyRecipient`: the owner confirmed this send's addresses (이대로 보내기), as when he set them himself. */
export function checkText(rec: DraftRec, judged: readonly string[], o: { anyRecipient?: true } = {}): DraftCheck {
	const found = (rec.editedFrom !== undefined ? ownerLint : lintReply)({ to: rec.to, cc: rec.cc, subject: rec.subject, body: rec.body }, rec.item, draftRules(rec, rec.item).checkStyle(), { anyRecipient: rec.ownerRecipients === true || o.anyRecipient === true, anyCc: rec.ownerCc === true, anySubject: rec.subjectEdited === true });
	const hardMax = OWNER_MAX[rec.item.kind];
	const refuse: string[] = [];
	const warn: string[] = [];
	let hasHardLength = false;
	for (const f of found) {
		if (BAN_FINDING.test(f)) {
			warn.push(f);
			continue;
		}
		const len = LENGTH_FINDING.exec(f);
		if (len) {
			const n = Number(len[1]);
			if (n > hardMax) {
				hasHardLength = true;
				refuse.push(`the body is ${n} characters; the limit is ${hardMax}`);
			} else {
				warn.push(f);
			}
			continue;
		}
		refuse.push(f);
	}
	if (!hasHardLength && rec.body.length > hardMax) {
		const n = [...rec.body].length;
		if (n > hardMax) refuse.push(`the body is ${n} characters; the limit is ${hardMax}`);
	}
	return { refuse, warn: [...warn, ...judged], judged: [...judged] };
}

/** The check as it was stored, its text-only part read again (an owner who set the recipients since changes what refuses). A draft with no stored check reads as unjudged. */
export const readCheck = (rec: DraftRec, o: { anyRecipient?: true } = {}): DraftCheck => checkText(rec, rec.check?.judged ?? [], o);

/** The one check before a card: `judged` = the notes the call that wrote the text already got from the style judge (none asked again); without it `judge` is asked once. Stored on `rec` (and in the store when `rec` is in it). */
export async function checkDraft(rec: DraftRec, judge: JudgeAsk | undefined, judged?: readonly string[]): Promise<DraftCheck> {
	const check = checkText(rec, judged ?? (await judgeNotes(rec, judge)));
	rec.check = check;
	if (getDraft(rec.id)) patchDraft(rec.id, { check });
	return check;
}

async function judgeNotes(rec: DraftRec, judge: JudgeAsk | undefined): Promise<string[]> {
	if (!judge) return [];
	const { standing, corrections, recipient, contentBans } = styleConditions(draftRules(rec, rec.item).checkStyle());
	const received = (rec.request ?? rec.item.text).trim();
	const checkStanding = received ? standing : [];
	const checkCorrections = received ? corrections : [];
	const checkRecipient = received ? recipient : undefined;
	if (!checkStanding.length && !checkCorrections.length && !checkRecipient?.length && !contentBans?.length) return [];
	let unchecked = false;
	const notes = styleWarnings(await judgeStyle({ standing: checkStanding, corrections: checkCorrections, ...(checkRecipient?.length ? { recipient: checkRecipient } : {}), ...(contentBans?.length ? { contentBans } : {}), received, draft: rec.body }, judge, () => { unchecked = true; }));
	return unchecked ? [...notes, STYLE_UNCHECKED_NOTE] : notes;
}
