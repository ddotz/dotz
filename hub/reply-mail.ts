// The mail and webmail adapter of the one reply flow (the reply unification design, 1.8 columns 1 and 2) and the one learning
// implementation ("record, then refine"). It is the hub's single door into the reply-drafts feature: it imports exactly flow.ts and store.ts,
// and re-exports what the gateway's other modules read of it, so no other hub file needs a feature edge for them.
import { appAccountOf, askText, defaultCall, draftRules, dropDraft, editDraft, flipLearnt, learn, learningSettled, learnSentEdit, lessonOfEdit, mailView, readMailBody, readWebmailSentPage1, realFlowDeps, restoreDraft, reviseDraft, saveDraftBundle, sendAccountOf, shownLearnt, type FlowDeps, type MailOf, webmailSite } from "../features/reply-drafts/lib/flow.ts";
import { answerDraftById, answerDrafts, claimAfter, claimFile, DRAFT_ID, draftStoreIntact, draftViews, getDraft, getDraftView, listDrafts, patchDraft, setStatus, unlessUnreadable, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { pairedMails, ridingMails } from "./comments/linked.ts";
import type { MailItem } from "./comments/mail-match.ts";
import { messageFiles } from "./files.ts";
import { mailByKey, mailRecords, type MailRecord } from "./mail.ts";
import { addressKey, ownAddresses, subjectKey } from "./mail-state.ts";
import { addressesOf } from "./reply-draft.ts";
import { sinceMidnight } from "./reply-route.ts";
import { reasonOf } from "./reply-reasons.ts";
import type { DraftView, EditBundle, LearnFlip, LearnInput, ReasonCode, ReplyAdapter } from "./reply-types.ts";

export { dataDir, validApp } from "../features/reply-drafts/lib/flow.ts";
export { answerDraftById, answerDrafts, appAccountOf, claimAfter, claimFile, defaultCall, DRAFT_ID, draftRules, draftStoreIntact, draftViews, getDraft, getDraftView, learningSettled, lessonOfEdit, listDrafts, patchDraft, readMailBody, readWebmailSentPage1, sendAccountOf, setStatus, unlessUnreadable, webmailSite };
export type { DraftRec };

/** What the owner's edit of sent mail draft `id` teaches, learned with `deps` (the real flow deps by default; flow.ts learnSentEdit, counted by `learningSettled`): the mail that rode on a comment card, which the comment engine learns (hub/comments/real.ts). Never rejects. */
export const learnMailEdit = (id: string, deps: () => FlowDeps = realFlowDeps): Promise<void> => learnSentEdit(id, deps());

const known = (ref: string): DraftRec | undefined => {
	const rec = getDraftView(ref);
	return rec?.kind === "mail" ? rec : undefined;
};
const done = (r: { ok: boolean; text: string }, code: ReasonCode = "not_pending") => (r.ok ? { ok: true as const } : { ok: false as const, reason: { code, text: r.text } });
/** The lane a pending mail draft is sent in: a webmail site's own, else its source and sending account. */
export const mailLane = (rec: DraftRec): string => {
	const site = webmailSite(rec.source);
	return site ? `mail:${site}` : `mail:${rec.source}:${rec.account ?? ""}`;
};
const sentInfoOf = (rec: DraftRec): { at: number; how: "owner" | "external" } | undefined => {
	if (rec.status === "sent" && rec.sentAt) {
		const at = Date.parse(rec.sentAt);
		return Number.isFinite(at) ? { at, how: "owner" } : undefined;
	}
	if (rec.status === "answered" && rec.closedHow === "external" && rec.closedAt) {
		const at = Date.parse(rec.closedAt);
		return Number.isFinite(at) ? { at, how: "external" } : undefined;
	}
	return undefined;
};

const AGO_UNIT = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const AGO_AGE = /^(?:(just now)|(\d{1,3})([mhd]) ago)$/i;
function sentTimeAfter(date: string | undefined, sinceMs: number, now: number): number | undefined {
	if (!date?.trim()) return undefined;
	const t = date.trim();
	const ago = AGO_AGE.exec(t);
	const ms = ago ? (ago[1] ? now : now - Number(ago[2]) * AGO_UNIT[ago[3]!.toLowerCase() as keyof typeof AGO_UNIT]) : Date.parse(t);
	return Number.isFinite(ms) && ms >= sinceMs - 60_000 ? ms : undefined;
}
/** Checks whether `search` (in:sent) shows a sent mail matching `rec` after `rec.created` and returns `{ state: "sent", at }` or `{ state: "unknown" }`. */
export async function proveZeleDetail(
	rec: Pick<DraftRec, "source" | "compose" | "mailId" | "to" | "subject" | "created" | "account">,
	search: (query: string, account?: string) => Promise<Pick<MailItem, "id" | "subject" | "date">[]>,
	now: number = Date.now(),
): Promise<{ state: "sent"; at?: number } | { state: "unknown" }> {
	if (rec.source !== "zele") return { state: "unknown" };
	const addr = addressesOf(rec.to)[0];
	const createdMs = Date.parse(rec.created);
	if (!addr || !Number.isFinite(createdMs)) return { state: "unknown" };
	const wantSubj = subjectKey(rec.subject ?? "");
	if (rec.compose && (!wantSubj || wantSubj === "(제목 없음)")) return { state: "unknown" };
	const after = new Date(createdMs - 86_400_000).toISOString().slice(0, 10).replaceAll("-", "/");
	const items = await search(`in:sent to:${addr} after:${after}`, rec.account);
	for (const m of items) {
		const at = sentTimeAfter(m.date, createdMs, now);
		if (at !== undefined && ((!rec.compose && m.id === rec.mailId) || (!!wantSubj && subjectKey(m.subject) === wantSubj))) return { state: "sent", at };
	}
	return { state: "unknown" };
}
/** Checks whether `search` (in:sent) shows a sent mail matching `rec` after `rec.created` (tight thread-id or subject + recipient match). */
export async function proveZeleMail(
	rec: Pick<DraftRec, "source" | "compose" | "mailId" | "to" | "subject" | "created" | "account">,
	search: (query: string, account?: string) => Promise<Pick<MailItem, "id" | "subject" | "date">[]>,
	now: number = Date.now(),
): Promise<"sent" | "unknown"> {
	return (await proveZeleDetail(rec, search, now)).state;
}
/** Checks local `mail-conversations.json` outgoing records (`dir === "out"`) for a sent match after `rec.created`. */
export function localSentMatch(
	rec: Pick<DraftRec, "id" | "ref" | "mailId" | "compose" | "to" | "cc" | "subject" | "created" | "item">,
	records: readonly MailRecord[],
	mailOf: MailOf = () => undefined,
): { at: number } | undefined {
	const createdMs = Date.parse(rec.created);
	if (!Number.isFinite(createdMs)) return undefined;
	const cutoff = Math.floor(createdMs / 1000) * 1000;
	const orig = !rec.compose ? mailOf(rec.ref) : undefined;
	const rawTo = rec.to?.trim() ? rec.to : orig?.from ?? rec.item?.from ?? "";
	const rcpts = new Set([...addressesOf(rawTo), ...(rec.cc ?? []).flatMap(addressesOf)].map(addressKey).filter(Boolean));
	const rawSubj = rec.subject ?? orig?.subject ?? rec.item?.subject ?? "";
	const subKey = subjectKey(rawSubj);
	const wantSubj = subKey && subKey !== "(제목 없음)" ? subKey : "";
	for (const r of records) {
		if (r.dir !== "out" || (r.id.startsWith("compose-") && !r.card)) continue;
		const rAt = Date.parse(r.at);
		if (!Number.isFinite(rAt) || rAt < cutoff) continue;
		if (!rec.compose && (r.key === rec.ref || r.id === rec.mailId)) return { at: rAt };
		const rAddrs = [...addressesOf(r.to ?? ""), ...addressesOf(r.cc ?? "")].map(addressKey).filter(Boolean);
		if (rcpts.size && rAddrs.some(a => rcpts.has(a)) && wantSubj && subjectKey(r.subject) === wantSubj) return { at: rAt };
	}
	return undefined;
}
export type ProveSentResult = "sent" | "unknown" | { state: "sent"; at?: number };
export type ProveSent = (rec: DraftRec) => Promise<ProveSentResult>;
export type ExternalAnsweredHook = (rec: DraftRec, atIso: string) => void;

/** The mail and webmail adapter over the reply-drafts store; `deps` gives the model and tool runner of a revise (the real ones by default), `mailOf` the mail records. */
export function mailAdapter(deps: () => FlowDeps = realFlowDeps, mailOf: MailOf = () => undefined, markNoReply?: (key: string, on: boolean) => boolean, proveSent?: ProveSent, onExternal?: ExternalAnsweredHook): ReplyAdapter {
	const answersMail = (rec: DraftRec): boolean => !!markNoReply && !rec.compose && mailOf(rec.ref) !== undefined;
	const viewOf = (rec: DraftRec): DraftView => {
		const sent = sentInfoOf(rec), view = mailView(rec, mailOf);
		const shown = rec.status === "pending" && answersMail(rec) ? { ...view, can: { ...view.can, skip: true } } : view;
		return sent === undefined ? shown : { ...shown, sent };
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
			return draftViews().filter(d => d.kind === "mail" && ((d.status === "pending" && !riding.has(d.id)) || (!paired.has(d.id) && sinceMidnight(sentInfoOf(d)?.at ?? Number.NEGATIVE_INFINITY)))).map(viewOf);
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
				...(bundle.account !== undefined ? { account: bundle.account } : {}),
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
		// Proof can say "sent", never "not sent": the draft itself, the mail answered since, local outgoing history, or an injected sent-folder lookup.
		prove: async (ref, opts) => {
			const rec = known(ref);
			if (!rec) return "unknown";
			if (rec.status === "sent" || rec.status === "answered") return "sent";
			let foundAt: number | undefined;
			const orig = !rec.compose ? mailOf(rec.ref) : undefined;
			if (orig?.reply === "replied") {
				const sat = Date.parse((orig as { sentAt?: string }).sentAt ?? "");
				foundAt = Number.isFinite(sat) ? sat : Date.now();
			} else {
				const local = localSentMatch(rec, mailRecords(), mailOf);
				if (local) foundAt = local.at;
				else if (proveSent) {
					try {
						const p = await proveSent(rec);
						if (p === "sent") foundAt = Date.now();
						else if (p && typeof p === "object" && p.state === "sent") foundAt = p.at ?? Date.now();
					} catch {
						// Best-effort read-back: a lookup failure leaves the send unknown, never throws.
					}
				}
			}
			if (foundAt === undefined) return "unknown";
			if (rec.status === "pending" || rec.status === "held") {
				const atIso = new Date(foundAt).toISOString();
				if (opts?.unsure) setStatus(ref, "sent");
				else {
					answerDraftById(rec.id, { at: atIso, how: "external" });
					onExternal?.(rec, atIso);
				}
			}
			return "sent";
		},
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
