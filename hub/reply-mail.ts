// The mail and webmail adapter of the one reply flow (the reply unification design, 1.8 columns 1 and 2) and the one learning
// implementation ("record, then refine"). It is the hub's single door into the reply-drafts feature: it imports exactly flow.ts and store.ts,
// and re-exports what the gateway's other modules read of it, so no other hub file needs a feature edge for them.
import { askText, defaultCall, draftRules, dropDraft, editDraft, flipLearnt, learn, learningSettled, learnSentEdit, lessonOfEdit, mailView, realFlowDeps, restoreDraft, reviseDraft, saveDraftBundle, shownLearnt, type FlowDeps, type MailOf, webmailSite } from "../features/reply-drafts/lib/flow.ts";
import { claimAfter, claimFile, DRAFT_ID, draftStoreIntact, getDraft, listDrafts, patchDraft, setStatus, unlessUnreadable, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { pairedMails, ridingMails } from "./comments/linked.ts";
import { messageFiles } from "./files.ts";
import { mailByKey } from "./mail.ts";
import { ownAddresses } from "./mail-state.ts";
import { sinceMidnight } from "./reply-route.ts";
import { reasonOf } from "./reply-reasons.ts";
import type { DraftView, EditBundle, LearnFlip, LearnInput, ReasonCode, ReplyAdapter } from "./reply-types.ts";

export { dataDir, validApp } from "../features/reply-drafts/lib/flow.ts";
export { claimAfter, claimFile, defaultCall, DRAFT_ID, draftRules, draftStoreIntact, getDraft, learningSettled, lessonOfEdit, listDrafts, patchDraft, setStatus, unlessUnreadable, webmailSite };

/** What the owner's edit of sent mail draft `id` teaches, learned with `deps` (the real flow deps by default; flow.ts learnSentEdit, counted by `learningSettled`): the mail that rode on a comment card, which the comment engine learns (hub/comments/real.ts). Never rejects. */
export const learnMailEdit = (id: string, deps: () => FlowDeps = realFlowDeps): Promise<void> => learnSentEdit(id, deps());

const known = (ref: string): DraftRec | undefined => {
	const rec = getDraft(ref);
	return rec?.kind === "mail" ? rec : undefined;
};
const done = (r: { ok: boolean; text: string }, code: ReasonCode = "not_pending") => (r.ok ? { ok: true as const } : { ok: false as const, reason: { code, text: r.text } });
/** The lane a pending mail draft is sent in: a webmail site's own, else its source and sending account. */
export const mailLane = (rec: DraftRec): string => {
	const site = webmailSite(rec.source);
	return site ? `mail:${site}` : `mail:${rec.source}:${rec.account ?? ""}`;
};
const sentAtOf = (rec: DraftRec): number | undefined => {
	const at = rec.status === "sent" && rec.sentAt ? Date.parse(rec.sentAt) : Number.NaN;
	return Number.isFinite(at) ? at : undefined;
};

/** The mail and webmail adapter over the reply-drafts store; `deps` gives the model and tool runner of a revise (the real ones by default), `mailOf` the mail records. */
export function mailAdapter(deps: () => FlowDeps = realFlowDeps, mailOf: MailOf = () => undefined, markNoReply?: (key: string, on: boolean) => boolean): ReplyAdapter {
	const answersMail = (rec: DraftRec): boolean => !!markNoReply && !rec.compose && mailOf(rec.ref) !== undefined;
	const viewOf = (rec: DraftRec): DraftView => {
		const at = sentAtOf(rec), view = mailView(rec, mailOf);
		const shown = rec.status === "pending" && answersMail(rec) ? { ...view, can: { ...view.can, skip: true } } : view;
		return at === undefined ? shown : { ...shown, sent: { at, how: "owner" } };
	};
	return {
		kind: "mail",
		get: async ref => {
			const rec = known(ref);
			// The same view the send CLI's gate hashes (features/reply-drafts/lib/view.ts).
			return rec ? viewOf(rec) : undefined;
		},
		// A mail riding on a waiting comment reply is part of that reply's card (one item, one 보내기); once the reply is gone it is listed on its own.
		list: async () => {
			const riding = ridingMails(), paired = pairedMails();
			return listDrafts().filter(d => d.kind === "mail" && ((d.status === "pending" && !riding.has(d.id)) || (!paired.has(d.id) && sinceMidnight(sentAtOf(d) ?? Number.NEGATIVE_INFINITY)))).map(viewOf);
		},
		target: ref => {
			const rec = known(ref);
			if (!rec) return undefined;
			return { kind: "mail", lane: mailLane(rec) };
		},
		learnSent: ref => {
			const rec = known(ref);
			if (rec) void learnSentEdit(rec.id, deps());
		},
		revise: async (ref, change) => {
			const r = await reviseDraft(ref, change, deps(), { learn: false });
			if (!r.ok || !r.id) return { ok: false, reason: { code: "revise_failed", text: r.text || reasonOf("revise_failed").text } };
			return { ok: true, ref: r.id, replaces: ref, ...(r.lesson ? { lesson: r.lesson } : {}) };
		},
		edit: async (ref, text, _part, subject) => {
			const r = editDraft(ref, text, subject);
			if (r.ok) return { ok: true };
			return { ok: false, reason: { code: (r.code as ReasonCode | undefined) ?? "not_pending", text: r.text }, ...(r.lint ? { lint: r.lint } : {}) };
		},
		editBundle: async (ref, bundle: EditBundle) => {
			const main = bundle.edits?.find(e => !e.part || e.part === "reply" || e.part === "mail");
			const r = await saveDraftBundle(ref, {
				...(main?.text !== undefined ? { text: main.text } : {}),
				...(main?.subject !== undefined ? { subject: main.subject } : {}),
				...(bundle.recipients ? { recipients: bundle.recipients } : {}),
				...(bundle.files ? { files: bundle.files } : {}),
			}, {
				ownAddresses: () => [...ownAddresses()],
				origMail: key => mailByKey(key),
				resolveUpload: u => { const up = messageFiles([u])[0]; return up ? { path: up.path, name: up.original ?? up.name } : undefined; },
			});
			if (r.ok) return { ok: true };
			return { ok: false, reason: { code: (r.code === "bad_request" ? "not_pending" : r.code) as ReasonCode, text: r.text }, ...(r.lint ? { lint: r.lint } : {}), ...(r.status ? { status: r.status } : {}) };
		},
		drop: async (ref, reason) => done(dropDraft(ref, reason?.trim() ? { reason, deps: deps() } : undefined)),
		restore: async ref => {
			const r = await restoreDraft(ref, deps());
			return done(r, r.code ?? "not_pending");
		},
		skip: async (ref, on) => {
			const rec = known(ref);
			if (!rec || !markNoReply || !answersMail(rec)) return { ok: false, reason: reasonOf("not_supported") };
			return markNoReply(rec.ref, on) ? { ok: true } : { ok: false, reason: reasonOf("gone") };
		},
		markSent: async ref => {
			const rec = known(ref);
			if (!rec) return { ok: false, reason: reasonOf("gone") };
			if (rec.status === "pending") setStatus(ref, "sent");
			else if (rec.status !== "sent") return { ok: false, reason: reasonOf("not_pending") };
			return { ok: true };
		},
		// Proof can say "sent", never "not sent": the draft itself, or the mail answered since.
		prove: async ref => (["sent", "answered"].includes(known(ref)?.status ?? "") ? "sent" : "unknown"),
		repair: async (ref, code) => {
			const rec = known(ref);
			if (!rec) return "failed";
			if (code === "subject_re" && rec.status === "pending" && rec.subject !== undefined && !/^re\s*:/i.test(rec.subject.trim())) {
				patchDraft(ref, { subject: `Re: ${rec.subject.trim()}` });
				return "fixed";
			}
			// A rejected mail login (zele, or a webmail with no kept login) needs the owner.
			return "needs_owner";
		},
		ask: async (ref, headline) => {
			const rec = known(ref);
			return rec ? askText(rec, [], headline) : undefined;
		},
		question: ref => `${known(ref)?.compose ? "이 메일 보낼까요?" : "이 답장 보낼까요?"} (${ref})`,
	};
}

/** The one learning entry for the hub (features/reply-drafts/lib/learn.ts): `learn` stores what the owner's correction from any source teaches and says remembered or once, `shown` reads what was said of a ref, `flip` turns it to another scope, once or kept. A stored correction's refinement runs on in the background (`learningSettled`). */
export function replyLearning(deps: () => FlowDeps = realFlowDeps) {
	return {
		learn: (input: LearnInput) => learn(input, { ...deps(), deferRefine: true }),
		shown: shownLearnt,
		flip: (ref: string, to: LearnFlip) => flipLearnt(ref, to, deps()),
	};
}
