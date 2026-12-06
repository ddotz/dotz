// The comment adapter of the one reply flow (the reply unification design, 1.8 column 3): the engine's drafts (YouTube, Instagram, site
// comments and site DMs) as the one view, and its revise, direct edit, drop, restore and read-back behind the adapter interface.
import { fileSizeText } from "../draft-approval.ts";
import { reasonOf } from "../reply-reasons.ts";
import { sinceMidnight } from "../reply-route.ts";
import type { DraftView, ReasonCode, ReplyAdapter, SentHow } from "../reply-types.ts";
import { commentAsk } from "./ask.ts";
import type { Comment, SourceConfig } from "./contract.ts";
import type { Engine } from "./engine.ts";
import { MAIL_LEFT } from "./recover.ts";
import type { Draft, Reply } from "./store.ts";

const STATE: Record<string, DraftView["draft"]["state"]> = { pending: "pending", dropped: "dropped", stale: "stale", sent: "sent", answered: "closed" };
const question = (d: Draft | undefined) => (d?.mail ? "이 답글을 올리고 메일도 보낼까요?" : "이 답글 올릴까요?");
// A comment draft's own place is its source (`comment:<source>`), not a conversation: until a card asks about it, nothing is posted there.
const PLACE = "comment:";
export const isCommentPlace = (conv: string): boolean => conv.startsWith(PLACE);
/** A posted reply whose bundled mail was tried and did not go out still owes that mail; a reply sent alone on purpose owes none. */
export const mailOwed = (engine: Engine, d: Draft): boolean => engine.store.replies().some(r => r.draft === d.code && r.mail?.state === "failed") && !!engine.mailView(d);

type Sends = { posted: Map<string, Reply>; mailed: Set<string>; mailFailed: Set<string> };
const NO_SENDS: Sends = { posted: new Map(), mailed: new Set(), mailFailed: new Set() };

/** `mailAnswered`: one lookup per view pass, whether the mail matched to a comment's writer was answered by mail since (메일로 이미 답했어요). */
export function commentAdapter(engine: Engine, mailAnswered: () => (thread: string) => boolean = () => () => false): ReplyAdapter {
	// By the store, not the ref's shape: older and seeded codes do not all follow D + 6.
	const draftOf = (ref: string): Draft | undefined => engine.store.drafts().find(d => d.code === ref);
	const sendsOf = (): Sends => {
		const posted = new Map<string, Reply>(), mailed = new Set<string>(), mailFailed = new Set<string>();
		for (const r of engine.store.replies()) {
			if (r.state === "sent") posted.set(r.draft, r);
			if (r.mail?.state === "sent") mailed.add(r.draft);
			if (r.mail?.state === "failed") mailFailed.add(r.draft);
		}
		return { posted, mailed, mailFailed };
	};
	const sentOf = (d: Draft, sends: Sends): DraftView["sent"] => {
		if (d.status === "answered" && d.closedHow === "external" && typeof d.closedAt === "number") return { at: d.closedAt, how: "external" as SentHow };
		const r = d.status === "sent" ? sends.posted.get(d.code) : undefined;
		return r && { at: r.at, how: r.via === "rule" ? "rule" : "owner" };
	};
	type Snap = { sources: Record<string, SourceConfig>; commentsById: Map<string, Comment>; draftsByCode: Map<string, Draft> };
	const viewOf = (d: Draft, sends: Sends, answered: (thread: string) => boolean, snap?: Snap): DraftView | undefined => {
		const src = snap ? snap.sources[d.source] : engine.store.config().sources[d.source];
		const c = snap ? snap.commentsById.get(d.commentId) : engine.store.comments().find(x => x.id === d.commentId);
		if (!src || !c) return undefined;
		const pending = d.status === "pending";
		const mail = d.status !== "sent" ? engine.mailView(d) : sends.mailed.has(d.code) ? (engine.mailView(d) ?? engine.mailRecord(d)) : sends.mailFailed.has(d.code) ? engine.mailView(d) : undefined;
		const before = d.replaces ? (snap ? snap.draftsByCode.get(d.replaces) : draftOf(d.replaces)) : undefined;
		const sent = sentOf(d, sends);
		const mailLeft = d.status === "sent" && sends.mailFailed.has(d.code) && !!mail;
		return {
			...(sent ? { sent } : {}),
			...(mailLeft ? { mailLeft: true as const } : {}),
			item: `comment:${d.commentId}`,
			ref: d.code,
			kind: "comment",
			app: engine.ownerOf(src),
			label: src.label,
			conv: `${PLACE}${d.source}`,
			at: d.created,
			can: { send: pending, revise: pending, edit: pending, drop: pending, restore: d.status === "dropped" && !d.mail, ...(pending ? { skip: true } : {}), ...(pending && mail ? { sends: ["send", "send-main", "send-mail"] as ("send" | "send-main" | "send-mail")[] } : mailLeft ? { sends: ["send-mail" as const] } : {}) },
			draft: {
				state: STATE[d.status] ?? "closed",
				toLabel: "대상",
				to: `${c.author} 댓글`,
				text: d.text,
				...(d.notes.length ? { notes: d.notes } : {}),
				...(mail ? { mail: { ref: mail.id, to: mail.to, ...(mail.cc?.length ? { cc: mail.cc } : {}), ...(mail.account ? { account: mail.account } : {}), ...(mail.accountHeld ? { accountHeld: true as const } : {}), ...(mail.accounts?.length ? { accounts: mail.accounts } : {}), ...(mail.subject ? { subject: mail.subject } : {}), text: mail.body, ...(mail.attachments.length ? { attachments: mail.attachments.map(f => ({ name: f.name, ...(f.size !== undefined ? { size: fileSizeText(f.size) } : {}), ...(f.digest ? { digest: f.digest } : {}) })) } : {}), ...(mail.attachIssues?.length ? { attachIssues: mail.attachIssues } : {}) } as DraftView["draft"]["mail"] } : {}),
				...(before ? { replaces: { ref: before.code, text: before.text } } : {}),
				...(d.editedFrom !== undefined ? { edited: true as const } : {}),
			},
			original: { who: c.author, text: c.text, at: c.at, ...(c.postTitle ? { post: c.postTitle } : {}) },
			...(d.mailThread && (d.mailThread.answered === true || (pending && answered(d.mailThread.id))) ? { answeredElsewhere: { via: "mail" as const } } : {}),
		};
	};
	const reason = (text: string | undefined, code: ReasonCode = "not_pending") => ({ code, text: text ?? reasonOf(code).text });
	const done = (r: { ok: boolean; reason?: string }) => (r.ok ? { ok: true as const } : { ok: false as const, reason: reason(r.reason) });

	return {
		kind: "comment",
		get: async ref => {
			const d = draftOf(ref);
			return d ? viewOf(d, d.status === "sent" ? sendsOf() : NO_SENDS, mailAnswered()) : undefined;
		},
		list: async () => {
			const sends = sendsOf(), answered = mailAnswered();
			const allDrafts = engine.store.drafts();
			const wanted = allDrafts.filter(
				d => d.status === "pending"
					|| (d.status === "answered" && d.closedHow === "external" && sinceMidnight(d.closedAt ?? Number.NEGATIVE_INFINITY))
					|| sinceMidnight(sentOf(d, sends)?.at ?? Number.NEGATIVE_INFINITY)
					|| (d.status === "sent" && sends.mailFailed.has(d.code) && !!engine.mailView(d)),
			);
			if (!wanted.length) return [];
			const snap: Snap = {
				sources: engine.store.config().sources,
				commentsById: new Map(engine.store.comments().map(c => [c.id, c])),
				draftsByCode: new Map(allDrafts.map(d => [d.code, d])),
			};
			return wanted.flatMap(d => viewOf(d, sends, answered, snap) ?? []);
		},
		target: ref => {
			const d = draftOf(ref);
			return d ? { kind: "comment", lane: `comment:${d.source}` } : undefined;
		},
		learnSent: (ref, part) => void engine.learnSent(ref, part),
		revise: async (ref, change, part, opts) => {
			const r = await engine.revise(ref, change, part ?? "reply", opts?.noMail === true);
			if (!r.ok) return { ok: false, reason: reason(r.reason, "revise_failed") };
			return { ok: true, ref: r.draft.code, replaces: ref, ...(r.lesson ? { lesson: r.lesson } : {}) };
		},
		edit: async (ref, text, part, subject) => {
			const r = engine.edit(ref, text, part ?? "reply", subject);
			return r.ok ? { ok: true } : { ok: false, reason: reason(r.reason, (r.code as ReasonCode | undefined) ?? "not_pending"), ...(r.lint ? { lint: r.lint } : {}) };
		},
		editBundle: async (ref, bundle) => {
			const r = await engine.editBundle(ref, bundle);
			return r.ok ? { ok: true } : { ok: false, reason: reason(r.reason, (r.code as ReasonCode | undefined) ?? "not_pending"), ...(r.lint ? { lint: r.lint } : {}), ...(r.status ? { status: r.status } : {}) };
		},
		drop: async (ref, _reason, part) => done(part === "mail" ? engine.dropMail(ref) : engine.drop(ref)),
		restore: async ref => done(engine.restore(ref)),
		skip: async (ref, on) => {
			const d = draftOf(ref);
			return d && engine.noReply(d.commentId, on) ? { ok: true } : { ok: false, reason: reasonOf("gone") };
		},
		markSent: async ref => {
			const d = draftOf(ref);
			const r = engine.store.replies().filter(x => x.draft === ref).at(-1);
			if (d?.status === "sent" && mailOwed(engine, d) && d.mail && r) {
				engine.markMailSent(d.mail);
				engine.store.putReply({ ...r, mail: { state: "sent", text: "보냈어요" } });
				return { ok: true };
			}
			if (r?.state === "unsure") return done(engine.markPosted(r.id));
			if (r?.state === "sending" && engine.markPosted(r.id).ok) return { ok: true };
			if (d?.status !== "pending") return { ok: false, reason: reasonOf("gone") };
			engine.store.putReply({ id: `send:${d.commentId}`, commentId: d.commentId, source: d.source, thread: d.thread, text: d.text, state: "sent", at: Date.now(), draft: d.code, via: "owner", collector: "owner", ...(d.mail && engine.mailView(d) ? { mailWith: d.mail, mail: { state: "failed", text: MAIL_LEFT, sent: "no" } } : {}) });
			engine.store.setDraftStatus(ref, "sent");
			return { ok: true };
		},
		// Proof read back from the platform: an unsure reply whose words show there becomes sent, or a pending draft answered externally closes as external.
		prove: async ref => {
			const proved = (): "sent" | "unknown" => {
				const d = draftOf(ref);
				if (d?.status === "answered" && d.closedHow === "external") return "sent";
				return d?.status === "sent" && !mailOwed(engine, d) ? "sent" : "unknown";
			};
			if (proved() === "sent") return "sent";
			const cur = draftOf(ref);
			const unsure = cur && engine.store.replies().some(r => r.draft === ref && r.state === "unsure");
			if (unsure || cur?.status !== "pending") {
				await engine.proveSends();
				return proved();
			}
			await engine.recheckComment(cur.commentId);
			return proved();
		},
		ask: async (ref, headline) => {
			const d = draftOf(ref);
			const src = d && engine.store.config().sources[d.source];
			const c = d && engine.store.comments().find(x => x.id === d.commentId);
			if (!d || !src || !c) return undefined;
			const mail = engine.mailView(d);
			return commentAsk(src, c, d, headline, mail ? { to: mail.to, ...(mail.cc?.length ? { cc: mail.cc } : {}), ...(mail.account ? { account: mail.account } : {}), ...(mail.accountHeld ? { accountHeld: true as const } : {}), ...(mail.subject ? { subject: mail.subject } : {}), body: mail.body, id: mail.id, ...(mail.attachments.length ? { attachments: mail.attachments.map(f => ({ name: f.name, ...(f.size !== undefined ? { size: f.size } : {}) })) } : {}), ...(mail.attachIssues?.length ? { attachIssues: mail.attachIssues } : {}), ...(mail.asksFile ? { asksFile: true } : {}), ...(mail.libraryMiss ? { libraryMiss: true } : {}), ...(mail.notes ? { notes: mail.notes } : {}) } : undefined);
		},
		question: ref => `${question(draftOf(ref))} (${ref})`,
	};
}
