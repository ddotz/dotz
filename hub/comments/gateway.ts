// Real wiring of the comment routes inside the gateway (hub/routes.ts imports this). The watch itself is a dotz_watch script
// (features/comments/bin/watch.ts), so the gateway holds no timer and a quiet install costs nothing.
import { hostname } from "node:os";
import { join } from "node:path";
import { MAY_HAVE_GONE_OUT, type SendLook } from "../approval-send.ts";
import { cfg, DATA_DIR, log } from "../config.ts";
import { sentReplyRefs } from "../mail.ts";
import { claimHolder } from "../draft-claim.ts";
import { claimFile, listDrafts, unlessUnreadable } from "../reply-mail.ts";
import { broadcast } from "../events.ts";
import { resolveName } from "../machine-name.ts";
import { settleSoon } from "../notices-drafts.ts";
import { triggerFollowup } from "../followup.ts";
import { commentOriginal } from "./original.ts";
import { mailAnsweredLookup, markCommentReplied, matchedMailKey } from "./mail-mark.ts";
import { realEngine } from "./real.ts";
import { POST_UNKNOWN } from "./recover.ts";
import { COMMENT_CODE } from "./engine.ts";
import { commentAdapter, mailOwed } from "./reply-adapter.ts";
import { commentsDir } from "./store.ts";
import { createCommentsWeb } from "./web.ts";

let owedHook: (mailId: string) => void = () => {};
export const onCommentMailOwed = (hook: (mailId: string) => void): void => void (owedHook = hook);
const notifyMailOwed = (mailId: string): void => owedHook(mailId);
let answeredHook: (mailKey: string) => void = () => {};
/** Called with the key of a mail that was just marked 댓글로 이미 답했어요 (CM-13), so the surfaces that show it are drawn again. */
export const onCommentAnsweredMail = (hook: (mailKey: string) => void): void => void (answeredHook = hook);
const markMail = (thread: string, at: number): boolean => {
	const m = markCommentReplied(thread, new Date(at).toISOString());
	if (m?.fresh) answeredHook(m.key);
	return m !== undefined;
};
const answeredMailThread = (thread: string, at: number): void => {
	if (!markMail(thread, at)) log(`comments: matched mail thread ${thread} is not a recorded mail; no 댓글로 이미 답했어요 mark`);
};
// An approved reply that was posted starts the app's 이어서 할 일 check (hub/followup.ts), once per send record.
const engine = realEngine(DATA_DIR, {
	broadcast,
	collector: resolveName(cfg.web?.machine_name, hostname()),
	sent: (app, r) => triggerFollowup({ app, kind: "comment", key: r.id, ids: { comment: r.commentId, source: r.source, thread: r.thread.replace(/\s+/g, "_"), draft: r.draft } }),
	mailOwed: notifyMailOwed,
	answeredMailThread,
});
const web = createCommentsWeb({ engine, broadcast, mailOwed: notifyMailOwed, posted: codes => commentMarkMails(codes), onSettled: settleSoon });
// Once at start (also the migration of an install that has stale open comments / pending drafts): re-read the open comments, close what is answered or deleted.
void engine.reconcile({ recheck: true }).then(
	r => {
		if (r.settled?.length) settleSoon();
		log(`comments reconcile: ${JSON.stringify({ answered: r.answered, gone: r.gone, draftsClosed: r.draftsClosed, ...(r.merged ? { merged: r.merged } : {}) })}${r.errors ? ` errors=${JSON.stringify(r.errors)}` : ""}`);
	},
	e => log(`comments reconcile failed: ${e instanceof Error ? e.message : String(e)}`),
);

export const commentsRoute = web.route;
// The comment adapter of the one reply flow (hub/reply-wire.ts), over this engine.
export const commentReply = commentAdapter(engine, () => mailAnsweredLookup(() => unlessUnreadable(() => sentReplyRefs(listDrafts()), new Set<string>(), line => log(`comments: sent mail replies not read for 메일로 이미 답했어요: ${line}`))));
/** The comment drafts `codes` whose reply was posted by another process (the send CLI, the watch's rule): the mail matched to each one's writer is
 *  marked 댓글로 이미 답했어요 with the time of its send record (CM-13). The gateway owns the mail list, so the mark is written here only. */
export function commentMarkMails(codes: readonly string[]): void {
	for (const code of codes) {
		const thread = engine.store.drafts().find(d => d.code === code)?.mailThread;
		const posted = thread && engine.store.replies().filter(r => r.draft === code && r.state === "sent").at(-1);
		if (thread && posted) markMail(thread.id, posted.at);
	}
}
/** The pending comment drafts whose writer's matched mail is `key`: their cards follow that mail's reply state (메일로 이미 답했어요). */
export const commentDraftsOnMail = (key: string): string[] => engine.store.drafts().flatMap(d => (d.status === "pending" && d.mailThread && matchedMailKey(d.mailThread.id) === key ? [d.code] : []));
// The comment a draft of the comment engine answers (hub/draft-attach.ts: GET /api/drafts/<code>/original).
export const commentOriginalOf = (code: string) => commentOriginal(engine.store, code);
// What waits per integration key ("youtube", "instagram", "site") and whether a website source exists; read by GET /api/integrations.
export const commentNeeds = () => engine.needs();
export const commentSentToday = (now?: number) => engine.sentToday(now);
export const commentConnectionIssues = (timeZone?: string) => engine.connectionIssues(timeZone);
export const commentSettleSending = (): number => engine.leaveUnsure({ live: r => claimHolder(commentClaimFile(r.draft)) === "live" || (!!r.mailWith && claimHolder(claimFile(r.mailWith)) === "live"), boot: true });
export const commentClaimFile = (draft: string): string => join(commentsDir(DATA_DIR), "sending", draft);
export const commentSettleStale = (live: (draft: string) => boolean): number => engine.leaveUnsure({ live: r => live(r.draft) });
export const commentProveSends = () => engine.proveSends();
export function commentSendOutcome(code: string): Exclude<SendLook, { state: "alive" }> | undefined {
	const reply = engine.store.replies().filter(r => r.draft === code).at(-1);
	const draft = engine.store.drafts().find(d => d.code === code);
	if ((reply?.state === "sent" || draft?.status === "sent") && !(draft && mailOwed(engine, draft))) return { state: "sent" };
	if (reply?.state === "sent" && reply.mail?.state === "failed" && reply.mail.sent === "no") return { state: "failed", text: reply.mail.text || MAY_HAVE_GONE_OUT };
	if (reply?.state === "unsure") return { state: "unsure", text: reply.reason ?? POST_UNKNOWN };
	return reply?.state === "failed" ? { state: "failed", text: reply.reason ?? MAY_HAVE_GONE_OUT } : undefined;
}
export const commentDraftFacts = {
	drafts: () => engine.store.drafts().map(d => ({ code: d.code, commentId: d.commentId, status: d.status, created: d.created })),
	idShape: COMMENT_CODE,
	intact: () => engine.store.draftsIntact(),
	waiting: (commentId: string): boolean | undefined => {
		const c = engine.store.comments().find(x => x.id === commentId);
		return c ? engine.unreplied(c) : undefined;
	},
};
// A pending comment draft (hub/draft-attach.ts: whether the sheet's 원문 보기 has something to show).
export const commentDraftOf = (code: string) => engine.store.drafts().find(d => d.code === code && d.status === "pending");
/** The comment draft `code` whose reply is already posted (a combined card whose mail may still be owed). */
export const commentPostedOf = (code: string) => engine.store.drafts().find(d => d.code === code && d.status === "sent");
/** The linked mail id of comment draft `code` (active `mail` or detached `mailKept`), whatever its status. */
export const commentMailIdOf = (code: string): string | undefined => {
	const d = engine.store.drafts().find(x => x.code === code);
	return d?.mail ?? d?.mailKept;
};
export const commentKeptMails = (): { code: string; mail: string }[] => engine.store.drafts().flatMap(d => (d.status === "answered" && d.closedReason === "answered-on-platform" && d.mailKept && !d.mailCarded ? [{ code: d.code, mail: d.mailKept }] : []));
export const commentMailCarded = (code: string): void => {
	const d = engine.store.drafts().find(x => x.code === code);
	if (d) engine.store.putDraft({ ...d, mailCarded: true });
};
/** Detaches a riding mail on pending comment draft(s) when that mail was sent outside dotz, so only the reply sends and no duplicate mail card opens. */
export const notifyExternalRidingMail = (mailId: string, at: number, subject?: string): number => engine.onExternalMailSent(mailId, at, subject);
export const commentFlags = (): string[] => (Object.values(engine.store.config().sources).some(s => s.kind === "website") && engine.store.config().enabled ? ["comments-site"] : []);
