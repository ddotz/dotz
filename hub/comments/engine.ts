// The comment engine: collect (script only, no model), draft (a model call only on request or per-source auto-draft), send (only through
// the gate in contract.ts). Everything is injected (adapters, model, clock, tone, broadcast) so tests run without a network.
import { editFollower } from "./edited.ts";
import { ownerLint, type ReplyStyle } from "../reply-draft.ts";
import type { EditBundle, EditFiles, EditRecipients, Lesson, Part, RequestKind } from "../reply-types.ts";
import { absorbComments, mergeIgTwins } from "./absorb.ts";
import { failAuto, leaveQueue } from "./auto-queue.ts";
import { nextAutoWave, prefetchLinkedMail, type PrefetchedMail } from "./auto-prefetch.ts";
import { createDraftRun, dropRidingMail, earlierMailTo, editCommentBundle, type EditLessons, followMailDecision, learnSentParts, MAIL_SAME_ADDRESS_NOTE, mailJson, mailRefusal, POSTING_REASON, resolveLinkMailFiles, reviseRidingMail, syncMailNotes, tokenStats } from "./draft-run.ts";
import { createSendRecovery } from "./recover.ts";
import { patchSource, type SourcePatch } from "./source-patch.ts";
import { postTitleOf, templateText, templateWarnings } from "./template.ts";
import { replyPosted } from "./posted.ts";
import { type Comment, type CommentAdapter, dispatchReply, DM_THREAD, type GateResult, isUntitled, type Post, ruleAllows, type SourceConfig, type SourceKind, threadKey, watches } from "./contract.ts";
import { UNKNOWN_USER } from "../../features/youtube-instagram/lib/ig-owner.ts";
import { ATTACH_AS_IS_HINT, ATTACH_REFUSED, LINT_REFUSED, lintReasonCode, PAIR_NOTE, asksForFile, pairCheck, recipientCheck } from "../draft-approval.ts";
import { checkNoMail, commentIndex, extractEmails, EXTRA_NOTE, MAIL_FAILED_NOTE, MAIL_NO_APP_NOTE, mailPlanned, mineInThread, MULTI_EMAIL_NOTE, NO_MAIL_NOTE, NO_MAIL_REFUSED, NO_TITLE_NOTE, pendingCommentIds, postAsked, promisesMail, replyIds, streamComments, withAsk } from "./no-mail.ts";
import { buildClosedDraft, type ClosedReason, computeCommentNeeds, countThreadMails, createStore, detachMailFromPendingDrafts, type Draft, MAIL_EXTERNALLY_SENT_NOTE, type MailOutcome, refuseGoneMail, refuseUnsentMailClaim, type Reply, type Store } from "./store.ts";
import { type CommentNotice, sendFailedNotice, waitingNotice } from "./news.ts";
import { unrepliedFresh } from "../unreplied.ts";
import { connectionIssuesOf, sentTodayOf } from "./status.ts";
import { mapLimit } from "../map-limit.ts";
import type { MailQuery } from "./mail-match.ts";
import { createPastRefresh, type PastDeps } from "./past-refresh.ts";

// The mail that rides on a comment reply (hub/comments/mail-link.ts is the real one): written with the draft, shown in the same card, sent right
// after the reply is posted, revised or dropped with it.
// `request`: the writer's own words, for the install's narrow rule (hub/auto-attach.ts; see hub/mail-cli.ts composeMail).
export type MailSpec = { app: string; to: string; subject: string; body: string; attach?: string[]; fromLibrary?: string; preMatched?: { notes?: string[]; libraryMiss?: boolean }; request?: string; postTitle?: string; postLink?: string; commentId?: string };
export type MailView = { id: string; to: string; cc?: string[]; account?: string; accountHeld?: true; accounts?: string[]; subject?: string; body: string; attachments: { name: string; size?: number; digest?: string }[]; asksFile?: boolean; libraryMiss?: boolean; /** Warnings the owner reads before approving, shown with the mail. */ notes?: string[]; /** Where the mail's words and files disagree (flow.ts draftAttachIssues): the card's `첨부 확인` line. */ attachIssues?: string[]; /** The 자동 초안 규칙 (request kind) the mail met, in the mail app that holds it: a lesson taught on the card can hold for that kind, replies and mails alike. */ rule?: RequestKind };
/** What the mail text is written from: the comment, its author and post, the mail app of the source and the address the mail goes to. */
export type MailWrite = { app: string; to: string; author: string; text: string; postTitle: string; /** The source's own fixed mail text (SourceConfig.template): set up as a written mail is, but this text is the one that comes back. */ fixed?: string; files?: string[] };
export type MailLink = {
	match?: (spec: { app: string; to: string; fromLibrary: string; request?: string }) => Promise<{ files: { name: string; path: string }[]; notes?: string[]; libraryMiss?: boolean } | undefined>;
	/** The mail text in the owner's voice; undefined = none (the fixed text is used). */
	write?: (spec: MailWrite) => Promise<string | undefined>;
	/** What the rules of `app` ban (its tone's 금지), for a template saved on a source. */
	forbidden?: (app: string) => string[];
	/** `notes` (owner-facing "확인: ..." lines) and `libraryMiss` (no file of the library fits) are what composing said besides the id. */
	compose: (spec: MailSpec) => Promise<{ ok: true; id: string; notes?: string[]; libraryMiss?: boolean } | { ok: false; reason: string }>;
	/** The status of a mail draft whatever it is ("pending", "sent", ...); missing = only pending drafts are known (`view`). */
	state?: (id: string) => string | undefined;
	/** The mail draft whatever its state, sent included (`view` knows pending ones only): a sent reply's row shows the mail that went with it. Missing = none is known. */
	record?: (id: string) => MailView | undefined;
	/** A pending mail draft made for the comment `commentId` on its own (compose --origin comment:<id>). Missing = none is known. */
	pendingFor?: (commentId: string) => string | undefined;
	/** Sends the mail draft; the reply was just posted by the owner's pick, so no second pick is asked. A mail whose files disagree with its words is refused unless `asIs` (the owner picked 이대로 보내기). */
	send: (id: string, opts?: { asIs?: true; retry?: true }) => Promise<{ ok: boolean; text: string; sent?: "no" | "maybe"; code?: string }>;
	prepare?: (id: string) => void;
	pendingFiles?: (id: string) => string[];
	/** Where the mail draft's words and files disagree; checked before the reply is posted. Missing = nothing to check. */
	issues?: (id: string) => string[];
	/** What the mail's send-time lint would refuse (placeholder, forbidden expression, recipient), as the owner reads it; checked before the reply is posted, also for 이대로 보내기. Missing = nothing to check. */
	lint?: (id: string, opts?: { asIs?: true }) => string[];
	drop: (id: string) => void;
	markSent?: (id: string) => void;
	revise: (id: string, change: string, userChange?: string) => Promise<{ ok: true; id: string; lesson?: Lesson; prevNotes?: string[]; notes?: string[] } | { ok: false; reason: string }>;
	/** The owner's own text for the mail, saved as written (직접 수정); refused with the lint's lines. Missing = the mail cannot be edited here. */
	edit?: (id: string, text: string, subject?: string) => { ok: true; prevNotes?: string[]; notes?: string[] } | { ok: false; reason: string; code?: string; lint?: string[] };
	editBundle?: (id: string, bundle: { text?: string; subject?: string; account?: string; recipients?: EditRecipients; files?: EditFiles }) => Promise<{ ok: true; prevNotes?: string[]; notes?: string[] } | { ok: false; reason: string; code?: string; lint?: string[]; status?: number }>;
	retarget?: (id: string, to: string) => void;
	view: (id: string) => MailView | undefined;
};
export type ModelReply = { text: string; inputTokens?: number; outputTokens?: number };
export type DraftModel = (system: string, user: string, app?: string) => Promise<ModelReply>;
export type EngineDeps = {
	dir: string;
	now: () => number;
	collector: string;
	adapters: Partial<Record<SourceKind, CommentAdapter>>;
	model?: DraftModel;
	judge?: DraftModel;
	style?: (src: SourceConfig, authorId?: string, thread?: string) => ReplyStyle;
	edits?: EditLessons;
	broadcast?: (event: Record<string, unknown>) => void;
	/** A reply was posted (owner's 보내기 or an owner-enabled rule): the app instance and the send record. hub/followup.ts wakes the bot from here. */
	sent?: (app: string, reply: Reply) => void;
	/** The app instance (custom/apps.json id) a source belongs to: its threads, needs and reply model are the instance's. Default = the app (`appOf`). */
	owner?: (src: SourceConfig) => string;
	/** Whether an app feature is on (hub/app-feature-flags.ts featureEnabled); off = the engine drafts nothing for that app. Missing = on. */
	featureOn?: (app: string, id: string) => boolean;
	/** The mail that can ride on a reply. Missing = a draft with a mail is refused. */
	mail?: MailLink;
	/** Comment <-> mail matching for sources with `mailMatch` on (hub/comments/mail-match.ts): card lines `메일 대조:` / `근거:` / `초안 메모:`. Missing = no matching. */
	mailMatch?: (q: MailQuery) => Promise<string[]>;
	mailOwed?: (mailId: string) => void;
	answeredMailThread?: (mailThreadId: string, at: number) => void;
} & PastDeps;

export const appOf = (src: Pick<SourceConfig, "kind">): string => (src.kind === "website" ? "site" : src.kind);
// The mail's own send-time lint runs before the reply is posted too: a hit there would leave a posted reply and an unsent mail.
// The owner's 이대로 보내기 (`asIs`) lets an address the original mail never named through, as the mail's own send does.
function mailLintRefusal(mail: MailLink | undefined, mailId: string, asIs?: true): GateResult | undefined {
	const found = mail?.lint?.(mailId, asIs ? { asIs } : undefined) ?? [];
	return found.length ? { ok: false, code: lintReasonCode(found[0]!), reason: `${LINT_REFUSED} ${found.join(" · ")}. 답글도 올리지 않았어요.` } : undefined;
}
// After either part of a reply + mail card changed: the pair-check lines (draft-approval.ts pairCheck) of the draft `code` are replaced by fresh ones, so
// they never pile up and go once both agree. `hadMail`: the card carried a mail before this change (a line of an earlier check says so too).
function recheckPair(store: Store, view: (d: Draft) => MailView | undefined, emit: (e: Record<string, unknown>) => void, code: string, hadMail = false): Draft | undefined {
	const d = store.drafts().find(x => x.code === code && x.status === "pending");
	if (!d) return undefined;
	const kept = d.notes.filter(n => !PAIR_NOTE.test(n));
	const mail = view(d);
	const had = hadMail || !!d.mail || kept.length < d.notes.length;
	const found = d.mailExternallySent && !d.mail ? [] : mail || promisesMail(d.text) ? pairCheck(d.text, mail, had) : [];
	if ([...kept, ...found].join("\n") === d.notes.join("\n")) return d;
	const next: Draft = { ...d, notes: [...kept, ...found], ...(found.length ? { clean: false } : {}) };
	store.putDraft(next);
	emit({ kind: "comment_draft", source: d.source, thread: d.thread });
	return next;
}
export const OFF_REASON = "댓글 답글이 꺼져 있어요. 앱 설정에서 켜 주세요";
const MAX_AUTO_PER_RUN = 5;
const RECHECK_CAP = 200;
const RECHECK_EVERY_MS = 30 * 60_000;
const DRAFT_RECHECK_MS = 2 * 60_000;
export { MAIL_EXTERNALLY_SENT_NOTE };
export const MAIL_KEPT_NOTE = "확인: 댓글은 이미 답했어요. 메일은 따로 확인해 주세요";
const LIBRARY_MISS_NOTE = "확인: 첨부 파일 폴더에서 맞는 파일을 찾지 못했어요";
const MAIL_REVISING_REASON = "메일을 고치는 중이에요. 끝난 뒤에 다시 보내 주세요";
/** The linked mail of a comment as the item shows it: 메일 초안 작성됨 / 메일 보냄 / 메일 실패: <이유>. */
export type MailMark = { state: "drafted" | "sent" | "failed"; label: string };
export type SettledDraft = { code: string; source: string; thread: string };
// `merged`: Instagram reply rows stored twice that became one (issue #31); only when there were any.
export type ReconcileResult = { answered: number; gone: number; draftsClosed: number; settled?: SettledDraft[]; merged?: number; errors?: Record<string, string> };
const DEFAULT_EVERY_MIN = 5;
const SOURCE_CONCURRENCY = 3;
const SAMPLES = 5;
const CONTEXT_COMMENTS = 6;
const CLIP = 240;
const BASE32 = "abcdefghjkmnpqrstvwxyz23456789";
/** A new draft code, none of `taken`. */
export function newCommentCode(taken: ReadonlySet<string>): string {
	for (;;) {
		const c = `D${Array.from({ length: 6 }, () => BASE32[Math.floor(Math.random() * BASE32.length)]).join("")}`;
		if (!taken.has(c)) return c;
	}
}
/** The shape of a draft code newCommentCode() makes. */
export const COMMENT_CODE = new RegExp(`^D[${BASE32}]{6}$`);
const clip = (s: string, n = CLIP) => s.replace(/\s+/g, " ").trim().slice(0, n);
const thirdPartySub = (c: Comment, s: Comment[]): boolean => { if (!c.parent) return false; const root = s.find(x => x.native === c.parent); return !root?.mine && !(root && (c.authorId && root.authorId ? c.authorId === root.authorId : c.author !== UNKNOWN_USER && c.author === root.author)); };

/** `permanent`: asking again changes nothing (comment gone or mine, source off, the model chose to skip). */
export type Step = { ok: true; draft: Draft } | { ok: false; reason: string; permanent?: true };

// The options MailLink.send gets: only what is set, so a plain send stays a plain call.
const sendOpts = (o: { retry?: true; asIs?: true }): { asIs?: true; retry?: true } | undefined => (o.asIs || o.retry ? { ...(o.asIs ? { asIs: true as const } : {}), ...(o.retry ? { retry: true as const } : {}) } : undefined);

/**
 * 다시 보내기 of a combined card whose reply is posted while its mail failed (Reply.mail): that mail alone goes out, the reply is never posted twice.
 * Refused once the mail went out or its draft is gone.
 */
async function resendPostedMail(store: Store, mail: MailLink | undefined, d: Draft, opts: { retry?: true; asIs?: true }, emit: (e: Record<string, unknown>) => void): Promise<{ ok: boolean; text: string; sent?: "no" | "maybe"; code?: string }> {
	const rep = store.replies().filter(r => r.draft === d.code && r.state === "sent").at(-1);
	if (!d.mail || !mail) return { ok: false, text: "이 초안에는 함께 보낼 메일이 없어요", sent: "no", code: "mail_gone" };
	if (rep?.mail?.state !== "failed" || (mail.state?.(d.mail) ?? (mail.view(d.mail) ? "pending" : undefined)) !== "pending") return { ok: false, text: "함께 보낼 메일은 이미 나갔거나 초안이 없어요", sent: "no", code: "mail_gone" };
	const m = await mail.send(d.mail, sendOpts(opts)).catch(e => ({ ok: false, sent: "maybe" as const, code: "unknown", text: e instanceof Error && e.message ? e.message.slice(0, 160) : "메일을 보내는 중 오류가 났어요" }));
	if (m.ok) {
		store.putReply({ ...rep, mail: { state: "sent", text: m.text } });
		emit({ kind: "comment_send", source: rep.source, thread: rep.thread, id: rep.id, state: rep.state, mail: "sent" });
	}
	return m;
}

const everyMs = (src: SourceConfig): number => (src.everyMin ?? DEFAULT_EVERY_MIN) * 60_000;
const markWebsiteRecheck = (store: Store, src: SourceConfig, at: number): void => {
	if (src.kind === "website") { const key = `${src.key}#recheck`, prev = store.cursors()[key]; if (prev?.ranAt !== at) store.setCursor(key, { ...prev, ranAt: at }); }
};
function planCollectRecheck(store: Store, sources: readonly SourceConfig[], listed: ReadonlySet<string>, errors: Record<string, string>, now: number, force?: boolean): { recheck: boolean | "drafts"; skip: Set<string> } {
	const cursors = store.cursors(), skip = new Set(Object.keys(errors));
	if (!force) for (const s of sources) { const last = Math.max(cursors[s.key]?.ranAt ?? 0, cursors[`${s.key}#recheck`]?.ranAt ?? 0); if (s.kind === "website" && (listed.has(s.key) || (last > 0 && now - last < everyMs(s)))) skip.add(s.key); }
	if (!sources.some(s => s.watch.length > 0 && !skip.has(s.key))) return { recheck: false, skip };
	const fullLast = cursors.reconcile?.ranAt ?? 0, fullDue = force === true || now - fullLast >= RECHECK_EVERY_MS;
	const draftDue = !fullDue && store.drafts().some(d => d.status === "pending" && !skip.has(d.source)) && now - Math.max(fullLast, cursors["reconcile#drafts"]?.ranAt ?? 0) >= DRAFT_RECHECK_MS;
	if (fullDue || draftDue) store.setCursor(fullDue ? "reconcile" : "reconcile#drafts", { ranAt: now });
	return { recheck: fullDue ? true : draftDue ? "drafts" : false, skip };
}

export function createEngine(deps: EngineDeps) {
	const store = createStore(deps.dir);
	const inflight = new Set<string>();
	const pending = new Set<Promise<unknown>>();
	const track = <T>(p: Promise<T>): Promise<T> => (pending.add(p), void p.finally(() => pending.delete(p)), p);
	const learnSent = (draftCode: string, part?: Part): Promise<unknown> => track(learnSentParts(store, draftCode, part, deps, ownerOf));
	const emit = (e: Record<string, unknown>) => deps.broadcast?.(e);
	const replyOn = (src: SourceConfig): boolean => deps.featureOn?.(ownerOf(src), "comment_reply") ?? true;
	const gate = { store, adapters: deps.adapters, now: deps.now, collector: deps.collector, inflight, claimFile: (draft: string) => `${deps.dir}/sending/${draft}`, onAnswered: (code: string) => { const d = store.drafts().find(x => x.code === code && x.status === "pending"); if (d) closeDraft(d, "answered-on-platform", store.replies()); }, onState: (r: Reply) => {
		emit({ kind: "comment_send", source: r.source, thread: r.thread, id: r.id, state: r.state, ...(r.reason ? { reason: r.reason } : {}) });
		const src = store.config().sources[r.source];
		// A reply that carries a mail wakes no 이어서 할 일 rule: the mail it would draft is already in the card.
		if (r.state === "sent") {
			replyPosted(deps, store, r, src && ownerOf(src));
			void learnSent(r.draft, "reply");
		}
	} };

	const ownerOf = (src: SourceConfig): string => deps.owner?.(src) ?? appOf(src);
	const sourceOf = (id: string): SourceConfig | undefined => store.config().sources[id];
	const find = (id: string): Comment | undefined => commentIndex(store.comments()).byId.get(id);
	const stream = (c: Comment): Comment[] => streamComments(store.comments(), c);
	const posting = (commentId: string): boolean => inflight.has(`send:${commentId}`) || store.replies().some(r => r.commentId === commentId && r.state === "sending");
	const revisingMail = new Map<string, number>();
	const mailRevising = (code: string): boolean => store.drafts().some(x => x.code === code && x.status === "pending" && revisingMail.has(x.commentId));
	const answeredOnPlatform = (c: Comment): boolean => {
		const src = sourceOf(c.source);
		const check = src && deps.adapters[src.kind]?.answered;
		return check ? check(c, mineInThread(store.comments(), c)) : false;
	};
	// A comment needs the owner's reply when it starts a stream, is not his own, and nobody of his (or a sent reply) answered it yet.
	const needsReply = (c: Comment): boolean =>
		!c.mine && !c.gone && !c.parent && !store.dismissed()[c.id] && !stream(c).some(x => x.mine && x.parent === c.native) && !replyIds(store.replies()).active.has(c.id) && !pendingCommentIds(store.drafts()).has(c.id) && !answeredOnPlatform(c);

	// 미답장 (hub/unreplied.ts): someone else's comment stays open until a reply was sent for it, a comment of his own came after it in the same
	// stream (he answered on the platform), or he tapped 답장 안 함. Reading it changes nothing.
	const unrepliedWith = (c: Comment, replies: Reply[], dismissed: Record<string, number>): boolean =>
		!c.mine && !c.gone && !thirdPartySub(c, stream(c)) && unrepliedFresh(c.at, deps.now()) && !dismissed[c.id] && !replyIds(replies).active.has(c.id) && !stream(c).some(x => x.mine && x.at >= c.at) && !answeredOnPlatform(c);
	const unreplied = (c: Comment): boolean => unrepliedWith(c, store.replies(), store.dismissed());

	const contextOf = (c: Comment): string => {
		const lines = stream(c).slice(-CONTEXT_COMMENTS).map(x => `- ${x.mine ? "나" : x.author}: ${clip(x.text)}`);
		return [`글: ${clip(c.postTitle, 120)}${c.postLink ? ` (${c.postLink})` : ""}`, ...postAsked(withAsk(c, store.comments)), "같은 댓글 줄기:", ...lines].join("\n");
	};
	const styleOf = (src: SourceConfig, authorId?: string, thread?: string): ReplyStyle => {
		const s = deps.style?.(src, authorId, thread) ?? { rules: [], corrections: [], forbidden: [], samples: [] };
		return { ...s, samples: s.samples.slice(0, SAMPLES) };
	};
	const code = (): string => newCommentCode(new Set(store.drafts().map(d => d.code)));

	const run = createDraftRun({ deps, store, ownerOf, styleOf, contextOf, code, emit, mailView: d => mailView(d), mailPlanned: (c, src) => mailPlanned(c, src, !!deps.mail), posting });
	const noMailChecked = (code: string) => checkNoMail({ store, emit, find, sourceOf, covered: mailCovered, mailOn: !!deps.mail }, code);
	const paired = (code: string, hadMail = false) => noMailChecked(recheckPair(store, mailView, emit, code, hadMail)?.code ?? code);

	function makeDraft(commentId: string): Promise<Step> {
		const c = find(commentId);
		const src = c && sourceOf(c.source);
		if (!c || !src) return Promise.resolve({ ok: false, reason: "원댓글을 찾지 못했어요", permanent: true });
		if (!replyOn(src)) return Promise.resolve({ ok: false, reason: OFF_REASON, permanent: true });
		if (c.mine) return Promise.resolve({ ok: false, reason: "내가 쓴 댓글에는 답글 초안을 만들지 않아요", permanent: true });
		const pre = prefetchLinkedMail(c, src, deps.mail, store.comments);
		return run(c, src).then(async (step): Promise<Step> => {
			if (!step.ok) { await pre; return step; }
			if (src.autoMail) await linkMail(step.draft.code, pre ? await pre : undefined);
			return { ok: true, draft: noMailChecked(step.draft.code) ?? step.draft };
		}).catch(e => ({ ok: false as const, reason: e instanceof Error && e.message ? clip(e.message, 160) : "초안을 만들지 못했어요. 잠시 뒤에 다시 눌러 주세요" }));
	}

	// Linked mail for a comment that asks for a file and names an address: the pending reply draft `code` gets a compose mail draft (template text, files
	// chosen from the library by the post title alone, never other words of the comment; no title, no files: NO_TITLE_NOTE), shown in the same card and sent only with the owner's 보내기. Idempotent: a draft that
	// already has its pending mail keeps it. A skip is told back as the reason; a missing mail app or a failed compose is also a "확인:" line on the card.
	const linking = new Set<string>();
	async function linkMail(code: string, prefetched?: PrefetchedMail): Promise<{ ok: true; mail: string; existing?: true } | { ok: false; reason: string }> {
		const d = store.drafts().find(x => x.code === code);
		const c = d && find(d.commentId);
		const src = d && sourceOf(d.source);
		if (!d || !c || !src) return { ok: false, reason: "그 초안을 찾지 못했어요" };
		if (d.status !== "pending") return { ok: false, reason: "이 초안은 이미 처리됐어요" };
		if (d.mail && mailView(d)) return { ok: true, mail: d.mail, existing: true };
		if (!deps.mail) return { ok: false, reason: "메일 초안을 쓸 수 없어요" };
		const asked = withAsk(c, store.comments);
		if (!asksForFile(asked.text)) return { ok: false, reason: "파일을 요청한 댓글이 아니에요" };
		const emails = extractEmails(c.text), to = emails[0];
		if (!to) return { ok: false, reason: "댓글에 메일 주소가 없어요" };
		if (linking.has(code)) return { ok: false, reason: "메일 초안을 만드는 중이에요" };
		const addNote = (note: string): void => {
			const cur = store.drafts().find(x => x.code === code)!;
			if (!cur.notes.includes(note)) store.putDraft({ ...cur, clean: false, notes: [...cur.notes, note] });
			emit({ kind: "comment_draft", source: d.source, thread: d.thread });
		};
		if (!src.mailApp) {
			addNote(MAIL_NO_APP_NOTE);
			return { ok: false, reason: "이 출처에 메일 앱이 정해져 있지 않아요" };
		}
		linking.add(code);
		try {
			const title = postTitleOf(c), fixed = templateText(src, asked, "mail");
			const matched = prefetched ? prefetched.matched : await resolveLinkMailFiles(deps.mail, src.mailApp, to, title, asked.text);
			if (prefetched?.writeNote) addNote(prefetched.writeNote);
			const wrote = prefetched?.wroteBody
				? prefetched.body
				: (await deps.mail.write?.({ app: src.mailApp, to, author: c.author, text: asked.text, postTitle: title, ...(fixed ? { fixed } : {}), ...(matched ? { files: matched.files.map(f => f.name) } : {}) }).catch(e => (addNote(`확인: 메일 본문을 쓰지 못해 기본 문구로 했어요 - ${e instanceof Error && e.message ? clip(e.message, 160) : "알 수 없는 이유"}`), undefined)))?.trim();
			const subjectTitle = title.length > 80 ? title.slice(0, 80).trim() : title;
			const made = await deps.mail.compose({
				app: src.mailApp,
				to,
				subject: subjectTitle ? `${subjectTitle} 자료 보내드립니다` : "요청하신 자료 보내드립니다",
				body: wrote || fixed || `안녕하세요, ${c.author}님.\n\n댓글로 요청하신 자료를 보내드립니다. 확인 후 부족한 점이 있으면 편하게 말씀해 주세요.\n\n감사합니다.`,
				...(matched ? { ...(matched.files.length ? { attach: matched.files.map(f => f.path) } : {}), ...(matched.notes?.length || matched.libraryMiss ? { preMatched: { notes: matched.notes, libraryMiss: matched.libraryMiss } } : {}), ...(title ? { postTitle: title } : {}) } : title ? { fromLibrary: title, postTitle: title } : {}),
				request: asked.text, commentId: c.id, ...(c.postLink ? { postLink: c.postLink } : {}),
			}).catch((e): { ok: false; reason: string } => ({ ok: false, reason: e instanceof Error && e.message ? clip(e.message, 160) : "메일 초안을 만들지 못했어요" }));
			if (!made.ok) {
				addNote(`${MAIL_FAILED_NOTE} - ${made.reason}`);
				return { ok: false, reason: made.reason };
			}
			// The draft may have changed while the mail was written (revised, dropped): the mail rides on the draft as it is now, or is dropped again.
			const cur = store.drafts().find(x => x.code === code);
			if (!cur || cur.status !== "pending") {
				deps.mail.drop(made.id);
				return { ok: false, reason: "이 초안은 이미 처리됐어요" };
			}
			if (cur.mail && cur.mail !== made.id) deps.mail.drop(cur.mail);
			const check = recipientCheck(to, c.text);
			const earlier = earlierMailTo({ store, mail: deps.mail, now: deps.now(), to, commentId: c.id, mailId: made.id });
			const found = [...(title || matched?.files.length ? [] : [NO_TITLE_NOTE]), ...(made.notes ?? []), ...(made.libraryMiss && !made.notes?.some(n => n.includes("찾지 못했어요")) ? [LIBRARY_MISS_NOTE] : []), ...(check ? [`확인: ${check}`] : []), ...(emails.length > 1 ? [MULTI_EMAIL_NOTE] : []), ...(earlier ? [`${MAIL_SAME_ADDRESS_NOTE} (${earlier})`] : [])];
			const notes = [...cur.notes.filter(n => n !== MAIL_NO_APP_NOTE), ...found.filter((n, i) => !cur.notes.includes(n) && found.indexOf(n) === i)];
			store.putDraft({ ...cur, mail: made.id, mailAt: deps.now(), clean: false, notes });
			emit({ kind: "comment_draft", source: d.source, thread: d.thread });
			paired(code);
			return { ok: true, mail: made.id };
		} finally {
			linking.delete(code);
		}
	}

	async function addDraft(commentId: string, text: string, extra?: string, mail?: MailSpec): Promise<Step> {
		const c = find(commentId);
		const src = c && sourceOf(c.source);
		if (!c || !src) return { ok: false, reason: "원댓글을 찾지 못했어요" };
		if (c.mine) return { ok: false, reason: "내가 쓴 댓글에는 답글 초안을 만들지 않아요" };
		if (mail && !deps.mail) return { ok: false, reason: "메일 초안을 쓸 수 없어요" };
		const made = mail ? await deps.mail!.compose({ ...mail, commentId: mail.commentId ?? c.id, ...(mail.postLink ?? c.postLink ? { postLink: mail.postLink ?? c.postLink } : {}) }).catch((e): { ok: false; reason: string } => ({ ok: false, reason: e instanceof Error && e.message ? clip(e.message, 160) : "메일 초안을 만들지 못했어요" })) : undefined;
		if (made && !made.ok) return { ok: false, reason: made.reason };
		// The mail goes to the address the comment wrote, as written: one that differs (or looks like the writer's typo) is a line on the card.
		const toCheck = mail ? recipientCheck(mail.to, c.text) : undefined;
		const notes = [...(extra ? [`${EXTRA_NOTE}${extra}`] : []), ...(toCheck ? [`확인: ${toCheck}`] : []), ...(extractEmails(c.text).length > 1 ? [MULTI_EMAIL_NOTE] : [])];
		for (const d of store.drafts()) if (d.commentId === c.id && d.status === "pending") { store.setDraftStatus(d.code, "stale"); if (d.mail && d.mail !== made?.id) deps.mail?.drop?.(d.mail); }
		const draft: Draft = { code: code(), commentId: c.id, source: src.key, thread: c.thread, text, status: "pending", created: deps.now(), changes: [], clean: !notes.length && !made, notes, ...(made ? { mail: made.id, mailAt: deps.now() } : {}) };
		store.putDraft(draft);
		emit({ kind: "comment_draft", source: src.key, thread: c.thread });
		return { ok: true, draft: (made ? paired : noMailChecked)(draft.code) ?? draft };
	}

	// The reply goes through the gate (contract.ts); only when it was posted does the mail of the same card go out, so a refused or failed reply
	// sends no mail. A failed mail leaves the reply posted and says so in the send record (Reply.mail) and the event.
	// `only: "reply"` posts the reply and leaves the mail draft on its own (no longer linked once the reply draft is sent, so it is asked and sent
	// by itself: hub/mail-cli.ts ask/send).
	function send(codeOrId: string, opts: { text?: string; by: "owner" | "rule"; only?: "reply"; asIs?: true; resend?: true; token?: string }): GateResult {
		if (mailRevising(codeOrId)) return { ok: false, code: "already_sending", reason: MAIL_REVISING_REASON };
		const linked = opts.by === "owner" && opts.only !== "reply" ? store.drafts().find(d => d.code === codeOrId) : undefined;
		if (linked?.status === "pending" && linked.mail && !mailView(linked)) return refuseGoneMail(store, linked);
		const mailId = linked?.mail;
		const d = store.drafts().find(x => x.code === codeOrId && x.status === "pending");
		const owed = d && !mailId ? (d.mail && mailView(d) ? d.mail : deps.mail?.pendingFor?.(d.commentId)) : undefined;
		const held = d && (opts.by === "rule" || !opts.asIs) ? refuseUnsentMailClaim(opts.text ?? d.text, owed) : undefined;
		if (held) return held;
		if (d && !mailCovered(d) && (opts.by === "rule" || !opts.asIs) && promisesMail(opts.text ?? d.text)) return opts.by === "rule" ? { ok: false, code: "not_approved", reason: `${NO_MAIL_REFUSED}. 자동으로는 올리지 않아요` } : { ok: false, code: "attach_mismatch", reason: `${ATTACH_REFUSED} ${NO_MAIL_REFUSED}. 답글도 올리지 않았어요. ${ATTACH_AS_IS_HINT}` };
		const r = (mailId ? mailLintRefusal(deps.mail, mailId, opts.asIs) : undefined) ?? (mailId && !opts.asIs ? mailRefusal(deps.mail, mailId) : undefined) ?? dispatchReply({ code: codeOrId, approval: { by: opts.by }, ...(opts.text !== undefined ? { text: opts.text } : {}), ...(opts.resend ? { resend: true as const } : {}), ...(mailId ? { mail: mailId } : {}), ...(opts.token ? { token: opts.token } : {}) }, gate);
		if (!r.ok) return r;
		const done = mailId ? r.done.then(rep => sendMail(rep, mailId, opts.asIs)) : r.done;
		track(done);
		return { ...r, done };
	}

	async function sendMail(rep: Reply, mailId: string, asIs?: true): Promise<Reply> {
		if (rep.state !== "sent") return rep;
		let mail: MailOutcome;
		try {
			const m = deps.mail ? await deps.mail.send(mailId, asIs ? { asIs } : undefined) : { ok: false, text: "메일 보내기를 쓸 수 없어요" };
			mail = { state: m.ok ? "sent" : "failed", text: m.text, ...(!m.ok && m.sent ? { sent: m.sent, ...(m.code ? { code: m.code } : {}) } : {}) };
		} catch (e) {
			mail = { state: "failed", text: e instanceof Error && e.message ? clip(e.message, 160) : "메일을 보내는 중 오류가 났어요" };
		}
		const final: Reply = { ...rep, mail };
		store.putReply(final);
		emit({ kind: "comment_send", source: rep.source, thread: rep.thread, id: rep.id, state: rep.state, mail: mail.state, ...(mail.state === "failed" ? { mailReason: mail.text } : {}) });
		return final;
	}

	// 메일만 보내기 (owner only): the mail of a reply + mail card goes out now; the reply draft stays pending alone and is asked again.
	async function sendMailOnly(draftCode: string, opts: { retry?: true; asIs?: true } = {}): Promise<{ ok: boolean; text: string; sent?: "no" | "maybe"; code?: string }> {
		const d = store.drafts().find(x => x.code === draftCode);
		if (!d || d.status !== "pending") return d?.status === "sent" ? resendPostedMail(store, deps.mail, d, opts, emit) : { ok: false, text: "그 초안을 찾지 못했거나 이미 처리됐어요", sent: "no", code: "gone" };
		if (mailRevising(draftCode)) return { ok: false, text: MAIL_REVISING_REASON, sent: "no", code: "already_sending" };
		if (!d.mail || !deps.mail) return { ok: false, text: "이 초안에는 함께 보낼 메일이 없어요", sent: "no", code: "mail_gone" };
		const m = await deps.mail.send(d.mail, sendOpts(opts)).catch(e => ({ ok: false, sent: "maybe" as const, code: "unknown", text: e instanceof Error && e.message ? clip(e.message, 160) : "메일을 보내는 중 오류가 났어요" }));
		if (m.ok) {
			const { mail: _mail, mailAt: _mailAt, ...rest } = d;
			store.putDraft({ ...rest, clean: !rest.notes.length, mailKept: d.mail });
			emit({ kind: "comment_draft", source: d.source, thread: d.thread });
		}
		return m;
	}

	const mailView = (d: Draft): MailView | undefined => (d.mail ? deps.mail?.view(d.mail) : undefined);
	const mailRecord = (d: Draft): MailView | undefined => (d.mail ? deps.mail?.record?.(d.mail) : undefined);
	const mailCovered = (d: Draft): boolean => !!mailView(d) || d.mailAt !== undefined || d.mailKept !== undefined || d.mailExternallySent !== undefined || d.notes.some(n => n.startsWith(EXTRA_NOTE)) || !!deps.mail?.pendingFor?.(d.commentId);

	// The linked mail of a comment, from the send record (the mail went out or failed after the reply) or from its draft: the mail draft that rides on a
	// pending reply, or one left on its own (reply answered elsewhere, 답글만/메일만 보내기). A mail draft that is gone shows nothing.
	function mailMarkOf(commentId: string, replies: Reply[] = store.replies(), drafts: Draft[] = store.drafts()): MailMark | undefined {
		const rep = replies.filter(r => r.commentId === commentId && r.mail).at(-1);
		if (rep?.mail) return rep.mail.state === "sent" ? { state: "sent", label: "메일 보냄" } : { state: "failed", label: `메일 실패: ${clip(rep.mail.text, 80)}` };
		for (const d of drafts.filter(x => x.commentId === commentId).reverse()) {
			if (d.mailExternallySent) return { state: "sent", label: "메일 보냄" };
			const id = d.status === "pending" ? d.mail : d.mailKept ?? (d.status === "sent" ? d.mail : undefined);
			if (!id) continue;
			const st = deps.mail?.state?.(id) ?? (deps.mail?.view(id) ? "pending" : undefined);
			if (st === "pending") return { state: "drafted", label: "메일 초안 작성됨" };
			if (st === "sent") return { state: "sent", label: "메일 보냄" };
		}
		return undefined;
	}

	// Whether the owner has answered a comment, whatever the platform or the app was the place: a comment of his under it, a reply sent from here, or the
	// adapter's own sign (Instagram: he @mentioned the author).
	const answeredBy = (c: Comment, replies: Reply[]): boolean => stream(c).some(x => x.mine && x.at >= c.at) || answeredOnPlatform(c) || replyIds(replies).sent.has(c.id);

	// Why a pending draft of comment `c` no longer waits (settle closes it; needs never counts it), or undefined while it still waits.
	const closing = (c: Comment, replies: Reply[], dismissed: Record<string, unknown>): ClosedReason | undefined => (c.gone ? "deleted" : dismissed[c.id] ? "dismissed" : answeredBy(c, replies) ? "answered-on-platform" : undefined);

	// A pending draft whose comment stopped waiting (answered on the platform, deleted, 답장 안 함) is closed as "answered" with the reason. A mail that rode
	// on it is detached, as 메일만 보내기 does: it stays a pending mail draft of its own, and the closed draft says so. Closed drafts are never reopened.

	function closeDraft(d: Draft, reason: ClosedReason, replies: Reply[]): SettledDraft | undefined {
		const pendingMail = d.mail && mailView(d) ? d.mail : undefined;
		if ((reason === "deleted" || reason === "dismissed") && pendingMail) deps.mail?.drop(pendingMail);
		const external = reason === "answered-on-platform" && !replyIds(replies).sent.has(d.commentId);
		const closed = buildClosedDraft(d, reason, { now: deps.now(), external, pendingMail, keptNote: MAIL_KEPT_NOTE });
		if (reason === "dismissed" && pendingMail) {
			const { mailKept: _k, ...withoutKept } = closed;
			store.putDraft({ ...withoutKept, notes: d.notes });
		} else store.putDraft(closed);
		if (pendingMail && reason === "answered-on-platform") deps.mailOwed?.(pendingMail);
		emit({ kind: "comment_draft", source: d.source, thread: d.thread });
		if (!external) return undefined;
		emit({ kind: "reply", ref: d.code });
		return { code: d.code, source: d.source, thread: d.thread };
	}

	function settle(): { closed: number; settled: SettledDraft[] } {
		const replies = store.replies(), dismissed = store.dismissed(), settled: SettledDraft[] = [];
		let closed = 0;
		for (const d of store.drafts()) {
			if (d.status !== "pending") continue;
			const c = find(d.commentId);
			if (!c || replies.some(r => r.commentId === c.id && (r.state === "sending" || r.state === "unsure"))) continue;
			const reason = closing(c, replies, dismissed);
			if (!reason) continue;
			const ext = closeDraft(d, reason, replies);
			if (ext) settled.push(ext);
			closed++;
		}
		return { closed, settled };
	}

	// The still-open comments of a source, for adapter.recheck: open/drafted comments (including child comments with pending drafts) and unnamed IG replies.
	function recheckBatch(src: SourceConfig, draftsOnly = false): Comment[] {
		const drafted = pendingCommentIds(store.drafts());
		const all = store.comments().filter(c => c.source === src.key && !c.mine && !c.gone && watches(src, c.thread) && (draftsOnly ? drafted.has(c.id) : c.parent ? c.author === UNKNOWN_USER || drafted.has(c.id) : (!c.thread.startsWith(DM_THREAD) && unreplied(c)) || drafted.has(c.id))).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
		if (draftsOnly || all.length <= RECHECK_CAP) return all;
		const key = `${src.key}#recheck`;
		const from = Number(store.cursors()[key]?.cursor) || 0;
		const start = from < all.length ? from : 0;
		store.setCursor(key, { ...store.cursors()[key], cursor: String((start + RECHECK_CAP) % all.length) });
		return [...all, ...all].slice(start, start + RECHECK_CAP);
	}

	async function reconcile(opts: { recheck?: boolean | "drafts"; skip?: ReadonlySet<string> } = {}): Promise<ReconcileResult> {
		const out: ReconcileResult = { answered: 0, gone: 0, draftsClosed: 0 };
		const cfg = store.config();
		if (!cfg.enabled) return out;
		let merged = 0;
		for (let i = 0, n = mergeIgTwins(store, UNKNOWN_USER); n && i < 5; i++, n = mergeIgTwins(store, UNKNOWN_USER)) merged += n;
		if (merged) out.merged = merged;
		if (opts.recheck) {
			const draftsOnly = opts.recheck === "drafts";
			await mapLimit(Object.values(cfg.sources), SOURCE_CONCURRENCY, async src => {
				const adapter = deps.adapters[src.kind];
				if (!adapter?.recheck || !src.watch.length || opts.skip?.has(src.key)) return;
				const parentsKey = `${src.key}#parents`;
				const orphans = !draftsOnly && src.kind === "instagram" && !store.cursors()[parentsKey] ? store.comments().filter(c => c.source === src.key && c.mine && !c.parent && !c.gone && watches(src, c.thread)) : [];
				const open = recheckBatch(src, draftsOnly);
				const batch = [...open, ...orphans.filter(o => !open.some(c => c.id === o.id))];
				if (!batch.length) return;
				const replies = store.replies(), drafted = pendingCommentIds(store.drafts());
				const waiting = batch.filter(c => (!c.parent || drafted.has(c.id)) && !c.mine && !answeredBy(c, replies));
				try {
					const res = await adapter.recheck(src, batch);
					absorbComments(store, deps.collector, UNKNOWN_USER, src, Array.isArray(res?.comments) ? res.comments : [], editFollower(store, deps.mail, emit));
					const at = deps.now(), gone = new Set(Array.isArray(res?.gone) ? res.gone : []);
					if (orphans.length) store.setCursor(parentsKey, { ranAt: at });
					const marks = Object.fromEntries(batch.filter(c => (!c.parent || drafted.has(c.id)) && !c.mine && gone.has(c.native)).map(c => [c.id, { gone: at }]));
					store.patchComments(marks);
					out.gone += Object.keys(marks).length;
					const now = store.replies();
					out.answered += waiting.filter(c => { const cur = find(c.id); return !!cur && !cur.gone && answeredBy(cur, now); }).length;
				} catch (e) {
					(out.errors ??= {})[src.key] = e instanceof Error ? clip(e.message, 160) : "다시 확인하지 못했어요";
				} finally { markWebsiteRecheck(store, src, deps.now()); }
			});
		}
		const { closed, settled } = settle();
		out.draftsClosed = closed;
		if (settled.length) out.settled = settled;
		return out;
	}

	async function recheckComment(commentId: string): Promise<void> {
		const c = find(commentId), src = c && sourceOf(c.source), adapter = src && deps.adapters[src.kind];
		if (!c || !src || !adapter?.recheck || c.mine || c.gone) { settle(); return; }
		const res = await adapter.recheck(src, [c]);
		absorbComments(store, deps.collector, UNKNOWN_USER, src, Array.isArray(res?.comments) ? res.comments : [], editFollower(store, deps.mail, emit));
		if ((!c.parent || pendingCommentIds(store.drafts()).has(c.id)) && Array.isArray(res?.gone) && res.gone.includes(c.native)) store.patchComments({ [c.id]: { gone: deps.now() } });
		settle();
	}

	function onExternalMailSent(mailId: string, at: number, subject?: string): number {
		const updated = detachMailFromPendingDrafts(store, mailId, at, subject, n => PAIR_NOTE.test(n) || n.startsWith(NO_MAIL_NOTE));
		for (const d of updated) { emit({ kind: "comment_draft", source: d.source, thread: d.thread }); emit({ kind: "reply", ref: d.code }); }
		return updated.length;
	}

	async function collect(opts: { force?: boolean; deadline?: number } = {}): Promise<{ added: Comment[]; drafted: Draft[]; sent: Reply[]; notices: CommentNotice[]; errors: Record<string, string>; settled: SettledDraft[] }> {
		const out = { added: [] as Comment[], drafted: [] as Draft[], sent: [] as Reply[], notices: [] as CommentNotice[], errors: {} as Record<string, string>, settled: [] as SettledDraft[] };
		const cfg = store.config();
		if (!cfg.enabled) return out;
		const late = () => opts.deadline !== undefined && deps.now() >= opts.deadline, listed = new Set<string>();
		await mapLimit(Object.values(cfg.sources), SOURCE_CONCURRENCY, async src => {
			const adapter = deps.adapters[src.kind];
			if (!adapter || !src.watch.length || late()) return;
			const prior = store.cursors()[src.key] ?? {};
			if (!opts.force && prior.ranAt && deps.now() - prior.ranAt < everyMs(src)) {
				await autoDrafts(src, out, late);
				return;
			}
			let fresh: Comment[];
			try {
				const res = await adapter.list(src, prior.cursor);
				// A time after the read (a source's clock or a misparsed stamp, issue #31) is the read time: a comment from the future would sort above
				// everything that comes later and never age out of the unreplied list.
				const now = deps.now();
				fresh = absorbComments(store, deps.collector, UNKNOWN_USER, src, res.comments.map(r => (r.at > now ? { ...r, at: now } : r)), editFollower(store, deps.mail, emit));
				const wanted = src.autoDraft && replyOn(src) ? fresh.filter(c => c.at >= (src.autoSince ?? 0) && needsReply(c)).map(c => c.id) : [];
				// Not capped: a waiting comment is never dropped silently. It is bounded anyway: only stored comments (MAX_COMMENTS) are queued, and a queue entry whose comment is gone or answered is settled without a model call.
				const queue = [...new Set([...(Array.isArray(prior.queue) ? prior.queue : []), ...wanted])];
				listed.add(src.key);
				store.setCursor(src.key, { cursor: res.cursor ?? prior.cursor, ranAt: deps.now(), ...(res.error ? { error: clip(res.error, 160) } : {}), ...(queue.length ? { queue } : {}), ...(prior.tries ? { tries: prior.tries } : {}) });
				if (res.error) out.errors[src.key] = clip(res.error, 160);
			} catch (e) {
				const reason = e instanceof Error ? clip(e.message, 160) : "읽지 못했어요";
				out.errors[src.key] = reason;
				store.setCursor(src.key, { ...prior, ranAt: deps.now(), error: reason });
				return;
			}
			await retitle(src, adapter);
			out.added.push(...fresh);
			for (const t of new Set(fresh.map(c => c.thread))) emit({ kind: "comment", source: src.key, thread: t });
			await autoDrafts(src, out, late);
			const queued = new Set(Array.isArray(store.cursors()[src.key]?.queue) ? store.cursors()[src.key]!.queue : []), carded = new Set(store.drafts().map(d => d.commentId));
			const waiting = prior.ranAt && replyOn(src) ? waitingNotice(src, fresh.filter(c => needsReply(c) && !queued.has(c.id) && !carded.has(c.id))) : undefined;
			if (waiting) out.notices.push(waiting);
		});
		const rec = await reconcile(planCollectRecheck(store, Object.values(cfg.sources), listed, out.errors, deps.now(), opts.force));
		for (const [k, v] of Object.entries(rec.errors ?? {})) out.errors[`${k}#recheck`] = v;
		if (rec.settled?.length) out.settled = rec.settled;
		return out;
	}

	async function autoDrafts(src: SourceConfig, out: { drafted: Draft[]; sent: Reply[]; notices: CommentNotice[]; errors: Record<string, string> }, late: () => boolean): Promise<void> {
		if (!src.autoDraft || !replyOn(src)) return;
		const eligible: Comment[] = [];
		for (const id of Array.isArray(store.cursors()[src.key]?.queue) ? store.cursors()[src.key]!.queue! : []) {
			if (eligible.length >= MAX_AUTO_PER_RUN || late()) break;
			const c = find(id);
			if (!c || store.drafts().some(d => d.commentId === id) || !needsReply(c)) { leaveQueue(store, src.key, id); continue; }
			eligible.push(c);
		}
		for (let i = 0; i < eligible.length && !late();) {
			const wave = nextAutoWave(eligible, i, 2, src.autoMail);
			i += wave.length;
			const steps = await Promise.all(wave.map(c => makeDraft(c.id)));
			for (let j = 0; j < wave.length; j++) {
				const c = wave[j]!, step = steps[j]!;
				if (!step.ok) { if (step.permanent) leaveQueue(store, src.key, c.id); else failAuto(store, src.key, c.id, step.reason, out.errors); continue; }
				leaveQueue(store, src.key, c.id);
				out.drafted.push(step.draft);
				if (ruleAllows(src, c.text)) { const r = send(step.draft.code, { by: "rule" }); if (r.ok) { const rep = await r.done; if (rep.state === "sent") out.sent.push(rep); else out.notices.push(sendFailedNotice(src, c, rep)); } }
			}
		}
	}

	// Stored comments that were collected without a post title (the title was not readable then) get it now; a failure leaves them for the next poll.
	async function retitle(src: SourceConfig, adapter: CommentAdapter): Promise<void> {
		if (!adapter.retitle) return;
		const stale = [...new Set(store.comments().filter(c => c.source === src.key && isUntitled(c)).map(c => c.thread))];
		if (!stale.length) return;
		try {
			for (const [thread, p] of Object.entries(await adapter.retitle(src, stale))) store.retitle(src.key, thread, { postTitle: p.title, postLink: p.link, thumb: p.thumb });
		} catch {}
	}

	function drop(draftCode: string): { ok: boolean; reason?: string } {
		const d = store.drafts().find(x => x.code === draftCode);
		if (!d) return { ok: false, reason: "그 초안을 찾지 못했어요" };
		if (d.status !== "pending") return { ok: false, reason: "이 초안은 이미 처리됐어요" };
		if (posting(d.commentId)) return { ok: false, reason: POSTING_REASON };
		store.setDraftStatus(draftCode, "dropped");
		if (d.mail) deps.mail?.drop(d.mail);
		emit({ kind: "comment_draft", source: d.source, thread: d.thread });
		return { ok: true };
	}

	// 되돌리기 after 보내지 않기: the dropped draft waits again, unless a newer draft of the same comment came meanwhile. A draft whose mail was dropped
	// with it cannot come back (the mail draft is gone).
	function restore(draftCode: string): { ok: boolean; reason?: string } {
		const d = store.drafts().find(x => x.code === draftCode);
		if (!d) return { ok: false, reason: "그 초안을 찾지 못했어요" };
		if (d.status !== "dropped") return { ok: false, reason: "보내지 않기로 한 초안만 되돌릴 수 있어요" };
		if (d.mail) return { ok: false, reason: "함께 보낼 메일이 있는 초안은 되돌릴 수 없어요" };
		if (store.drafts().some(x => x.commentId === d.commentId && x.code !== d.code && x.status === "pending")) return { ok: false, reason: "그사이 새 초안이 와서 되돌리지 않았어요" };
		store.setDraftStatus(draftCode, "pending");
		emit({ kind: "comment_draft", source: d.source, thread: d.thread });
		return { ok: true };
	}

	// A failed send: 다시 보내기 sends the same text through the gate again (its draft is still pending after a failure, contract.ts), 지우기 forgets the
	// record (the draft stays, so the reply can still be sent or dropped from its card).
	function retrySend(id: string): GateResult {
		const r = store.replies().find(x => x.id === id);
		if (!r) return { ok: false, reason: "그 보낸 기록을 찾지 못했어요" };
		if (r.state !== "failed" && r.state !== "unsure") return { ok: false, reason: "실패한 답글만 다시 보낼 수 있어요" };
		return send(r.draft, { by: "owner", text: r.text, ...(r.state === "unsure" ? { resend: true as const } : {}) });
	}
	function dismissSend(id: string): { ok: boolean; reason?: string } {
		const r = store.replies().find(x => x.id === id);
		if (!r) return { ok: false, reason: "그 보낸 기록을 찾지 못했어요" };
		if (r.state !== "failed") return { ok: false, reason: "실패한 답글만 지울 수 있어요" };
		store.removeReply(id);
		emit({ kind: "comment_send", source: r.source, thread: r.thread, id: r.id, state: "removed" });
		return { ok: true };
	}

	// Every pending reply draft of the sources he chose, for the one 답장 확인 queue (GET /api/comments/drafts): the draft, where it goes and the comment it answers.
	function pendingDrafts() {
		const cfg = store.config();
		if (!cfg.enabled) return [];
		const { byId } = commentIndex(store.comments()), replies = store.replies(), all = store.drafts();
		return all.filter(d => d.status === "pending" && cfg.sources[d.source]).map(d => {
			const src = cfg.sources[d.source]!, c = byId.get(d.commentId);
			// A comment reply goes out as text only, so its card always says so (첨부: 없음 · 파일을 붙일 수 없는 곳): a file goes only with the mail that rides along,
			// and those files are the mail's own (mailJson).
			return { code: d.code, app: ownerOf(src), kind: src.kind, source: src.key, sourceLabel: src.label, thread: d.thread, commentId: d.commentId, title: c?.postTitle ?? "", link: c?.postLink ?? null, to: c?.author ?? "", text: d.text, notes: d.notes, created: d.created, attachmentsNone: true, cannotAttach: [],
				...(c ? { original: { who: c.author, text: clip(c.text, 200), at: c.at } } : {}), ...mailJson(d, mailView), ...(d.mail && mailView(d) ? { mailMark: mailMarkOf(d.commentId, replies, all) } : {}) };
		});
	}

	const mailCtx = (mail: MailLink) => ({ store, mail, now: deps.now, posting, emit, busy: revisingMail });
	async function revise(draftCode: string, change: string, part: "reply" | "mail" = "reply", noMail = false): Promise<Step & { lesson?: Lesson }> {
		const d = store.drafts().find(x => x.code === draftCode);
		const c = d && find(d.commentId);
		const src = d && sourceOf(d.source);
		if (!d || !c || !src) return { ok: false, reason: "그 초안을 찾지 못했어요" };
		if (!replyOn(src)) return { ok: false, reason: OFF_REASON };
		if (d.status !== "pending") return { ok: false, reason: "이 초안은 이미 처리됐어요" };
		if (posting(d.commentId)) return { ok: false, reason: POSTING_REASON };
		if (!change.trim()) return { ok: false, reason: "무엇을 고칠지 적어 주세요" };
		if (part === "mail") {
			if (!d.mail || !deps.mail) return { ok: false, reason: "이 초안에는 함께 보낼 메일이 없어요" };
			const r = await reviseRidingMail(mailCtx(deps.mail), d, d.mail, change.trim());
			return r.ok ? { ok: true, draft: paired(r.draft.code) ?? r.draft, ...(r.lesson ? { lesson: r.lesson } : {}) } : r;
		}
		const { mail: _mail, mailAt: _mailAt, ...replyOnly } = d;
		return run(c, src, noMail ? replyOnly : d, change.trim())
			.then(async step => {
				if (step.ok && noMail && d.mail) deps.mail?.drop(d.mail);
				if (!step.ok) return step;
				const base = d.mailExternallySent ? { ...step.draft, clean: false, notes: [...step.draft.notes, MAIL_EXTERNALLY_SENT_NOTE], mailExternallySent: d.mailExternallySent } : step.draft;
				if (d.mailExternallySent) store.putDraft(base);
				const draft = !noMail && deps.mail ? await followMailDecision(mailCtx(deps.mail), base, change.trim(), d.text, { mailAction: step.mailAction, mailChange: step.mailChange }, linkMail) : base;
				return { ...step, draft: paired(draft.code, !!d.mail || d.notes.some(n => PAIR_NOTE.test(n))) ?? draft };
			})
			.catch(e => ({ ok: false as const, reason: e instanceof Error && e.message ? clip(e.message, 160) : "고친 초안을 만들지 못했어요" }));
	}
	const dropMail = (draftCode: string): { ok: boolean; reason?: string } => {
		const r = deps.mail ? dropRidingMail(mailCtx(deps.mail), draftCode) : { ok: false as const, reason: "이 초안에는 함께 보낼 메일이 없어요" };
		if (r.ok) paired(r.draft.code, true);
		return r.ok ? { ok: true } : r;
	};

	// 직접 수정 (design 3.3): the owner's text under the same code, no model call. An edited draft is never `clean`, so no rule sends it by itself.
	function edit(draftCode: string, text: string, part: "reply" | "mail" = "reply", subject?: string): { ok: true } | { ok: false; reason: string; code?: string; lint?: string[] } {
		const d = store.drafts().find(x => x.code === draftCode);
		const src = d && sourceOf(d.source);
		if (!d || !src) return { ok: false, reason: "그 초안을 찾지 못했어요", code: "gone" };
		if (d.status !== "pending") return { ok: false, reason: "이 초안은 이미 처리됐어요", code: "not_pending" };
		if (posting(d.commentId)) return { ok: false, reason: POSTING_REASON, code: "already_sending" };
		if (part === "mail") {
			const r = d.mail && deps.mail?.edit ? deps.mail.edit(d.mail, text, subject) : { ok: false as const, reason: "이 초안에는 함께 보낼 메일이 없어요", code: "not_supported" };
			if (r.ok) {
				const nextNotes = syncMailNotes(d.notes, r.prevNotes, r.notes);
				if (nextNotes.length !== d.notes.length || nextNotes.some((n, i) => n !== d.notes[i])) {
					store.putDraft({ ...d, notes: nextNotes });
					emit({ kind: "comment_draft", source: d.source, thread: d.thread });
				}
				paired(d.code);
			}
			return r;
		}
		const body = text.replace(/\r\n?/g, "\n").trim();
		const c = find(d.commentId), found = ownerLint({ to: "", body }, { kind: "comment", app: src.key, from: c?.author ?? "", text: "" }, styleOf(src, c?.authorId, c?.thread));
		if (found.length) return { ok: false, reason: `${LINT_REFUSED} ${found.join(" · ")}`, code: found[0]!.startsWith("it uses the forbidden") ? "forbidden_word" : found[0]!.startsWith("it breaks the owner's wording rule") ? "wording_rule" : found[0]!.startsWith("the body is empty") ? "empty" : found[0]!.startsWith("the body is") ? "too_long" : "placeholder", lint: found };
		store.putDraft({ ...d, text: body, clean: false, ...(d.editedFrom === undefined ? { editedFrom: d.text } : {}) });
		emit({ kind: "comment_draft", source: d.source, thread: d.thread });
		paired(d.code);
		return { ok: true };
	}

	function update(key: string, patch: SourcePatch): SourceConfig | undefined {
		const src = sourceOf(key);
		if (!src) return undefined;
		const next = patchSource(src, patch, deps.now());
		store.setSource(next);
		emit({ kind: "comment_sources" });
		return next;
	}

	// The banned phrases a source's templates hold, by the rules of the reply's source and of the mail's app.
	const templateWarned = (key: string): string[] => {
		const src = sourceOf(key);
		return src ? templateWarnings(src, src.template?.reply ? styleOf(src) : undefined, src.mailApp ? deps.mail?.forbidden?.(src.mailApp) : undefined) : [];
	};

	// A comment he already answered on the platform (his reply came after it) is not unread, even when a read stores it only now.
	const unreadOf = (c: Comment, reads: Record<string, number>) => !c.mine && !c.gone && c.at > (reads[threadKey(c.source, c.thread)] ?? 0) && !stream(c).some(x => x.mine && x.at >= c.at);

	function threads(app: string) {
		const cfg = store.config();
		const mine = new Set(Object.values(cfg.sources).filter(s => ownerOf(s) === app).map(s => s.key));
		const reads = store.reads(), replies = store.replies(), dismissed = store.dismissed(), allDrafts = store.drafts();
		const draftCounts = new Map<string, number>();
		for (const d of allDrafts) if (d.status === "pending") { const k = threadKey(d.source, d.thread); draftCounts.set(k, (draftCounts.get(k) ?? 0) + 1); }
		const mailState = (id: string) => mailMarkOf(id, replies, allDrafts)?.state;
		const by = new Map<string, Comment[]>();
		for (const c of store.comments()) if (mine.has(c.source) && watches(cfg.sources[c.source]!, c.thread)) {
			const k = threadKey(c.source, c.thread);
			let bucket = by.get(k);
			if (!bucket) by.set(k, (bucket = []));
			bucket.push(c);
		}
		return [...by.values()].map(list => {
			const last = list[list.length - 1]!, k = threadKey(last.source, last.thread);
			return { source: last.source, thread: last.thread, kind: cfg.sources[last.source]!.kind, title: last.postTitle, link: last.postLink ?? null, thumb: last.thumb ?? null, lastAt: last.at, lastText: clip(last.text, 80), lastAuthor: last.mine ? "나" : last.author, unread: list.filter(c => unreadOf(c, reads)).length, drafts: draftCounts.get(k) ?? 0, unreplied: list.filter(c => unrepliedWith(c, replies, dismissed)).length, ...countThreadMails(replies, allDrafts, mailState, list) };
		}).sort((a, b) => b.lastAt - a.lastAt);
	}

	function threadView(source: string, thread: string) {
		const src = sourceOf(source);
		if (!src || !watches(src, thread)) return undefined;
		const list = store.comments().filter(c => c.source === source && c.thread === thread);
		if (!list.length) return undefined;
		const since = deps.now() - 24 * 3600 * 1000;
		const first = list[0]!;
		const replies = store.replies(), allDrafts = store.drafts();
		const mailMarks = new Map(list.map(c => [c.id, mailMarkOf(c.id, replies, allDrafts)] as const));
		return {
			source: { key: src.key, kind: src.kind, label: src.label },
			thread: { id: thread, title: list[list.length - 1]!.postTitle, link: list[list.length - 1]!.postLink ?? first.postLink ?? null, thumb: list[list.length - 1]!.thumb ?? first.thumb ?? null },
			comments: list.map(c => ({ id: c.id, parent: c.parent ?? null, author: c.author, text: c.text, at: c.at, mine: c.mine, ...(c.gone ? { gone: true } : {}), needsReply: needsReply(c), unreplied: unreplied(c), ...(mailMarks.get(c.id) ? { mail: mailMarks.get(c.id) } : {}) })),
			read: store.reads()[threadKey(source, thread)] ?? null,
			drafts: store.drafts().filter(d => d.source === source && d.thread === thread && d.status === "pending").map(d => ({ code: d.code, commentId: d.commentId, text: d.text, notes: d.notes, clean: d.clean, created: d.created, ...(d.tokens ? { tokens: d.tokens } : {}), ...mailJson(d, mailView), ...(mailMarks.get(d.commentId) ? { mailMark: mailMarks.get(d.commentId) } : {}) })),
			sends: replies.filter(r => r.source === source && r.thread === thread && r.at >= since).map(({ id, commentId, text, state, reason, at, via, mail }) => ({ id, commentId, text, state, ...(reason ? { reason } : {}), at, via, ...(mail ? { mail } : {}) })),
		};
	}

	function markRead(source: string, thread: string): void {
		const at = Math.max(0, ...store.comments().filter(c => c.source === source && c.thread === thread).map(c => c.at));
		if (at) store.markRead(threadKey(source, thread), at);
	}

	// What waits on the owner per app (the 모니터링 status line): pending drafts and unread comments of the sources he chose.
	const needs = () => computeCommentNeeds(store, { ownerOf, watches, isClosed: closing, isUnread: unreadOf, isUnreplied: unrepliedWith, byId: commentIndex(store.comments()).byId });

	// 답장 안 함 (or undone with `on` false): the owner's mark that this comment needs no reply. false = no such comment.
	function noReply(id: string, on = true): boolean {
		const c = find(id);
		if (!c || !sourceOf(c.source)) return false;
		store.dismiss(id, deps.now(), on);
		emit({ kind: "comment", source: c.source, thread: c.thread });
		return true;
	}

	const posts = async (key: string): Promise<Post[]> => {
		const src = sourceOf(key);
		const adapter = src && deps.adapters[src.kind];
		return src && adapter?.posts ? adapter.posts(src) : [];
	};
	const ownReplies = async (key: string): Promise<string[]> => {
		const src = sourceOf(key);
		const adapter = src && deps.adapters[src.kind];
		return src && adapter?.ownReplies ? adapter.ownReplies(src, 30) : [];
	};
	const idle = async () => {
		while (pending.size) await Promise.all([...pending]);
	};
	const editBundle = (draftCode: string, bundle: EditBundle) => editCommentBundle({ store, mail: deps.mail, find, sourceOf, styleOf, posting, emit, paired }, draftCode, bundle);
	return { store, claimFile: gate.claimFile, ownerOf, ...createSendRecovery({ store, adapters: deps.adapters, onState: gate.onState, now: deps.now, inflight }), collect, refreshPast: createPastRefresh(store, deps, ownerOf), reconcile, recheckComment, onExternalMailSent, makeDraft, revise, edit, editBundle, drop, dropMail, restore, retrySend, dismissSend, pendingDrafts, send, sendMailOnly, update, templateWarnings: templateWarned, threads, threadView, markRead, addDraft, linkMail, mailView, mailRecord, mailMarkOf, mailState: (id: string) => deps.mail?.state?.(id), markMailSent: (id: string) => deps.mail?.markSent?.(id), needs, sentToday: (now = deps.now()) => sentTodayOf(store, ownerOf, now), connectionIssues: (timeZone?: string) => connectionIssuesOf(store, ownerOf, timeZone), noReply, unreplied, tokenStats: () => tokenStats(store), posts, ownReplies, idle, learnSent, needsReply };
}
export type Engine = ReturnType<typeof createEngine>;
