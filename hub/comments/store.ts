// Files of the comment feature, all under <dataDir>/custom/comments/ (per install, never in the repo): config.json (the owner's choices),
// comments.json, drafts.json, replies.json (send records), cursors.json, reads.json, dismissed.json (comment id -> time of 답장 안 함), authors.json (Instagram
// reply id -> who wrote it; an author never changes, so an entry is kept for good). Every write is atomic and private (0600).
import { chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { log } from "../config.ts";
import { claimLearned } from "../edit-learned.ts";
import { withLock } from "../file-lock.ts";
import { readState, stateIntact } from "../statefile.ts";
import type { Comment, CommentsConfig, SourceConfig } from "./contract.ts";

// "answered": the comment stopped waiting without this draft (the owner answered on the platform, it was deleted, 답장 안 함); see closedReason.
export type DraftStatus = "pending" | "sent" | "dropped" | "stale" | "answered";
export type ClosedReason = "answered-on-platform" | "deleted" | "dismissed";
export type Author = { username?: string; fromId?: string };
export type Tokens = { in: number; out: number; estimated?: true };
// `mail`: the id of the mail draft (features/reply-drafts, hub/mail-cli.ts compose) that goes out right after this reply, approved by the same pick;
// `mailAt`: when it was attached, so a pick made on a card that did not show the mail does not approve it. Such a draft is never clean (no rule sends it).
export type Draft = { code: string; commentId: string; source: string; thread: string; text: string; status: DraftStatus; created: number; changes: string[]; clean: boolean; notes: string[]; tokens?: Tokens; mail?: string; mailAt?: number; closedReason?: ClosedReason;
	/** Epoch ms when the draft closed externally (platform answer); undefined unless closed via external reply. */
	closedAt?: number;
	/** Marker when closed via external owner reply on platform (`"external"`). */
	closedHow?: "external";
	/** Detached riding mail when sent externally before the comment reply (`d.mail` moved here, never opened as standalone card). */
	mailExternallySent?: { id: string; at: number; subject?: string };
	/** The mail draft that was linked to this draft and left on its own (the reply was answered elsewhere, or 메일만 보내기 sent it): the comment keeps showing its state. */
	mailKept?: string;
	mailThread?: { id: string; answered?: boolean };
	mailCarded?: true;
	/** The draft code this draft replaced (set by revise). */
	replaces?: string;
	/** The model's text before the owner's first direct edit (set by edit, never overwritten). */
	editedFrom?: string };
export const MAIL_EXTERNALLY_SENT_NOTE = "확인: 메일은 외부에서 이미 보냈어요";
/** `sent`, `code`: a failed mail as its sender told it (surely not sent, or maybe), absent when the sender did not say. */
export type MailOutcome = { state: "sent" | "failed"; text: string; sent?: "no" | "maybe"; code?: string };
export type Reply = { id: string; commentId: string; source: string; thread: string; text: string; state: "sending" | "sent" | "failed" | "unsure"; reason?: string; at: number; draft: string; via: "owner" | "rule"; collector: string; ref?: string; mail?: MailOutcome;
	/** The mail draft that rides on this send (one pick approved both): while it is set and `mail` is not, the mail's outcome is not known yet. */
	mailWith?: string;
	/** Which try this is, set when a failed send is sent again (absent = the first). */
	attempts?: number;
	/** Why it is failed or unsure: a reason code of hub/reply-reasons.ts. */
	code?: string };
/** `queue`: ids of new comments waiting for an auto-draft (engine.ts collect), left for the next run when one run's cap or budget is reached. `tries`: failed draft attempts per queued id (auto-queue.ts). */
export type Cursor = { cursor?: string; ranAt?: number; error?: string; queue?: string[]; tries?: Record<string, number> };

const MAX_COMMENTS = 3000;
const MAX_DRAFTS = 300;
const MAX_REPLIES = 300;
const EMPTY: CommentsConfig = { enabled: false, sources: {} };

export const commentsDir = (dataDir: string): string => join(dataDir, "custom", "comments");

function readStateOr<T>(file: string, fallback: T): T {
	const read = readState(file, log);
	return read.state === "ok" ? (read.value as T) : fallback;
}

const KEPT_MAX = 64;
const keptFiles = new Map<string, { id: string; value: unknown }>();
function readCached<T>(file: string, fallback: T): T {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		keptFiles.delete(file);
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return fallback;
		return readStateOr(file, fallback);
	}
	const id = `${st.ino}|${st.mtimeMs}|${st.size}`;
	const kept = keptFiles.get(file);
	if (kept?.id === id) return kept.value as T;
	const read = readState(file, log);
	if (read.state !== "ok") {
		keptFiles.delete(file);
		return fallback;
	}
	if (keptFiles.size >= KEPT_MAX) keptFiles.delete(keptFiles.keys().next().value!);
	keptFiles.set(file, { id, value: read.value });
	return read.value as T;
}

function writeAtomic(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, file);
	keptFiles.delete(file);
}

const locked = <T>(file: string, fn: () => T): T => withLock(file, "댓글 저장소", fn);

export function createStore(dir: string) {
	const f = (name: string) => join(dir, name);
	const config = (): CommentsConfig => {
		const c = readCached<Partial<CommentsConfig>>(f("config.json"), EMPTY);
		return { enabled: c.enabled === true, sources: c.sources && typeof c.sources === "object" ? c.sources : {} };
	};
	const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
	const asRecord = <T>(v: unknown): Record<string, T> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, T>) : {});
	const comments = (): Comment[] => asArray<Comment>(readCached<unknown>(f("comments.json"), []));
	const drafts = (): Draft[] => asArray<Draft>(readCached<unknown>(f("drafts.json"), []));
	const replies = (): Reply[] => asArray<Reply>(readCached<unknown>(f("replies.json"), []));
	const cursors = (): Record<string, Cursor> => asRecord<Cursor>(readCached<unknown>(f("cursors.json"), {}));
	const reads = (): Record<string, number> => asRecord<number>(readCached<unknown>(f("reads.json"), {}));
	const dismissed = (): Record<string, number> => asRecord<number>(readCached<unknown>(f("dismissed.json"), {}));
	const authors = (): Record<string, Author> => asRecord<Author>(readCached<unknown>(f("authors.json"), {}));
	// Only closed items count against `cap` and are trimmed (oldest first): an item still waiting (`open`) is never dropped silently.
	const upsert = <T extends { [k: string]: any }>(list: T[], item: T, key: keyof T, cap: number, open: (x: T) => boolean): T[] => {
		const all = [...list.filter(x => x[key] !== item[key]), item];
		let skip = all.reduce((n, x) => n + (open(x) ? 0 : 1), 0) - cap;
		return skip > 0 ? all.filter(x => open(x) || skip-- <= 0) : all;
	};
	return {
		dir,
		config,
		saveConfig: (c: CommentsConfig) => locked(f("config.json"), () => writeAtomic(f("config.json"), c)),
		setSource: (src: SourceConfig) => locked(f("config.json"), () => writeAtomic(f("config.json"), { ...config(), sources: { ...config().sources, [src.key]: src } })),
		comments,
		// Adds the comments whose id is not stored yet; returns the new ones. A stored copy is never replaced, except that it learns its parent
		// when it was stored as a top-level comment and is now seen as a reply (Instagram shows a reply both ways).
		addComments: (list: Comment[]): Comment[] =>
			locked(f("comments.json"), () => {
				const have = [...comments()];
				const idx = new Map(have.map((c, i) => [c.id, i]));
				const fresh: Comment[] = [];
				let linked = false;
				for (const c of list) {
					const at = idx.get(c.id);
					if (at === undefined) {
						idx.set(c.id, -1);
						fresh.push(c);
					} else if (at >= 0 && c.parent && !have[at]!.parent) {
						have[at] = { ...have[at]!, parent: c.parent };
						linked = true;
					}
				}
				if (fresh.length || linked) writeAtomic(f("comments.json"), [...have, ...fresh].sort((a, b) => a.at - b.at).slice(-MAX_COMMENTS));
				return fresh;
			}),
		// Changes fields of stored comments by id (the owner's reply resolved later, `gone`); writes only when something differs.
		patchComments: (patch: Record<string, Partial<Comment>>) =>
			locked(f("comments.json"), () => {
				const have = comments();
				let changed = false;
				const next = have.map(c => {
					const p = patch[c.id];
					if (!p || !Object.entries(p).some(([k, v]) => (c as Record<string, unknown>)[k] !== v)) return c;
					changed = true;
					return { ...c, ...p };
				});
				if (changed) writeAtomic(f("comments.json"), next);
			}),
		// Replaces stored comments by re-keyed copies (Instagram replies were keyed `<comment>.<index>`, now by their real id) and moves everything that points
		// at the old id: drafts, send records (`send:<id>`) and 답장 안 함. A stored comment that already has the new id is dropped as the duplicate.
		replaceComments: (pairs: { from: string; to: Comment }[]) => {
			if (!pairs.length) return;
			const moved = new Map(pairs.map(p => [p.from, p.to.id]));
			const copy = new Map(pairs.map(p => [p.from, p.to]));
			const targets = new Set(moved.values());
			locked(f("comments.json"), () => writeAtomic(f("comments.json"), comments().filter(c => copy.has(c.id) || !targets.has(c.id)).map(c => copy.get(c.id) ?? c).sort((a, b) => a.at - b.at)));
			locked(f("drafts.json"), () => {
				const d = drafts();
				if (d.some(x => moved.has(x.commentId))) writeAtomic(f("drafts.json"), d.map(x => (moved.has(x.commentId) ? { ...x, commentId: moved.get(x.commentId)! } : x)));
			});
			locked(f("replies.json"), () => {
				const r = replies();
				if (r.some(x => moved.has(x.commentId))) writeAtomic(f("replies.json"), r.map(x => (moved.has(x.commentId) ? { ...x, commentId: moved.get(x.commentId)!, id: x.id === `send:${x.commentId}` ? `send:${moved.get(x.commentId)}` : x.id } : x)));
			});
			locked(f("dismissed.json"), () => {
				const dis = dismissed();
				if (Object.keys(dis).some(k => moved.has(k))) writeAtomic(f("dismissed.json"), Object.fromEntries(Object.entries(dis).map(([k, v]) => [moved.get(k) ?? k, v])));
			});
		},
		authors,
		putAuthors: (entries: Record<string, Author>) => {
			if (Object.keys(entries).length) locked(f("authors.json"), () => writeAtomic(f("authors.json"), { ...authors(), ...entries }));
		},
		// Gives the stored comments of one post their title / link / thumbnail (the only change ever made to a stored comment).
		retitle: (source: string, thread: string, p: { postTitle: string; postLink?: string; thumb?: string }) =>
			locked(f("comments.json"), () => {
				const have = comments();
				if (!have.some(c => c.source === source && c.thread === thread)) return;
				writeAtomic(f("comments.json"), have.map(c => (c.source === source && c.thread === thread ? { ...c, postTitle: p.postTitle, ...(p.postLink ? { postLink: p.postLink } : {}), ...(p.thumb ? { thumb: p.thumb } : {}) } : c)));
			}),
		drafts,
		draftsIntact: () => stateIntact(f("drafts.json")),
		putDraft: (d: Draft) => locked(f("drafts.json"), () => writeAtomic(f("drafts.json"), upsert(drafts(), d, "code", MAX_DRAFTS, x => x.status === "pending"))),
		patchDraft: (code: string, patch: Partial<Draft>) => locked(f("drafts.json"), () => writeAtomic(f("drafts.json"), drafts().map(d => (d.code === code ? { ...d, ...patch } : d)))),
		setDraftStatus: (code: string, status: DraftStatus) => locked(f("drafts.json"), () => writeAtomic(f("drafts.json"), drafts().map(d => (d.code === code ? { ...d, status } : d)))),
		claimEditLearned: (code: string): boolean => {
			const d = drafts().find(x => x.code === code);
			return d?.status === "sent" && locked(f("edit-learned.json"), () => claimLearned(f("edit-learned.json"), `${d.code}:${d.created}`, marks => writeAtomic(f("edit-learned.json"), marks)));
		},
		replies,
		putReply: (r: Reply) => locked(f("replies.json"), () => writeAtomic(f("replies.json"), upsert(replies(), r, "id", MAX_REPLIES, x => x.state !== "sent"))),
		removeReply: (id: string) => locked(f("replies.json"), () => writeAtomic(f("replies.json"), replies().filter(r => r.id !== id))),
		cursors,
		setCursor: (key: string, c: Cursor) => locked(f("cursors.json"), () => writeAtomic(f("cursors.json"), { ...cursors(), [key]: c })),
		dismissed,
		dismiss: (id: string, at: number, on = true) =>
			locked(f("dismissed.json"), () => {
				const { [id]: _old, ...rest } = dismissed();
				writeAtomic(f("dismissed.json"), on ? { ...rest, [id]: at } : rest);
			}),
		reads,
		markRead: (key: string, at: number) =>
			locked(f("reads.json"), () => {
				const r = reads();
				if (!r[key] || at > r[key]!) writeAtomic(f("reads.json"), { ...r, [key]: at });
			}),
	};
}
export type Store = ReturnType<typeof createStore>;

/** Detaches `d.mail` onto `mailExternallySent` and records the confirmation note after stripping stale missing/pair notes. */
export function detachExternalMailDraft(d: Draft, mailId: string, at: number, subject: string | undefined, staleNote: (n: string) => boolean): Draft {
	const { mail: _mail, mailAt: _mailAt, ...rest } = d;
	const kept = rest.notes.filter(n => !staleNote(n));
	const notes = kept.includes(MAIL_EXTERNALLY_SENT_NOTE) ? kept : [...kept, MAIL_EXTERNALLY_SENT_NOTE];
	return { ...rest, clean: false, notes, mailExternallySent: { id: mailId, at, ...(subject ? { subject } : {}) } };
}

/** Closes one pending draft as answered (`deleted`, `dismissed`, or `answered-on-platform`), keeping/dropping any pending riding mail. */
export function buildClosedDraft(d: Draft, reason: ClosedReason, opts: { now: number; external: boolean; pendingMail?: string; keptNote: string }): Draft {
	const { mail, mailAt: _mailAt, ...rest } = d;
	const dropMail = reason === "deleted" ? opts.pendingMail : undefined;
	return {
		...rest,
		status: "answered",
		closedReason: reason,
		...(opts.external ? { closedAt: opts.now, closedHow: "external" as const } : {}),
		...(mail && !dropMail ? { notes: [...rest.notes, opts.keptNote], mailKept: mail } : {}),
	};
}

/** Counts per-comment mail states in a thread using only comments that carry or carried a mail. */
export function countThreadMails<S extends string>(replies: Reply[], drafts: Draft[], stateOf: (commentId: string) => S | undefined, list: { id: string }[]): { mails?: Record<"drafted" | "sent" | "failed", number> } {
	const mailed = new Set([...replies.filter(r => r.mail), ...drafts.filter(d => d.mail || d.mailKept || d.mailExternallySent)].map(x => x.commentId));
	const states = list.flatMap(c => (mailed.has(c.id) ? [stateOf(c.id)] : [])).filter((s): s is S => !!s);
	if (!states.length) return {};
	const n = (s: string) => states.filter(x => x === s).length;
	return { mails: { drafted: n("drafted"), sent: n("sent"), failed: n("failed") } };
}

/** Detaches pending riding mails matching `mailId` in store and returns the updated drafts. */
export function detachMailFromPendingDrafts(store: Store, mailId: string, at: number, subject: string | undefined, staleNote: (n: string) => boolean): Draft[] {
	const updated: Draft[] = [];
	for (const d of store.drafts()) {
		if (d.status !== "pending" || d.mail !== mailId) continue;
		const next = detachExternalMailDraft(d, mailId, at, subject, staleNote);
		store.putDraft(next);
		updated.push(next);
	}
	return updated;
}

const MAIL_SENT_CLAIM = /(메일|e-?mail)[^.!?\n]{0,15}(보내\s?드렸|보냈|발송\s?(해\s?드렸|했|하였|됐|되었))|\be-?mailed\b|\bsent\b[^.!?\n]{0,20}\be-?mail\b/i;

/** Removes gone riding mail from a draft and returns the owner-facing refusal payload. */
export function refuseGoneMail(store: { putDraft: (d: Draft) => void }, d: Draft): { ok: false; reason: string } {
	const { mail: _gone, mailAt: _at, ...rest } = d;
	store.putDraft(rest);
	return { ok: false, reason: "이 답글에 붙어 있던 메일 초안이 더 이상 없어요. 답글도 올리지 않았어요. 답글만 올리려면 다시 승인해 주세요." };
}

/** Refuses posting a reply that claims a still-pending mail already went out. */
export function refuseUnsentMailClaim(text: string, mailId: string | undefined): { ok: false; code: string; reason: string } | undefined {
	return mailId && MAIL_SENT_CLAIM.test(text) ? { ok: false, code: "mail_claim_unsent", reason: `답글에 메일을 보냈다고 썼는데 그 메일(${mailId})은 아직 나가지 않았어요. 답글도 올리지 않았어요. 답글과 메일을 함께 보내려면 한 카드에서 1) 보내기를, 답글만 올리려면 답글을 고쳐 주세요.` } : undefined;
}

/** Computes per-app counts of pending drafts, unread comments, and unreplied comments. */
export function computeCommentNeeds(
	store: Store,
	opts: { ownerOf: (src: SourceConfig) => string; watches: (src: SourceConfig, thread: string) => boolean; isClosed: (c: Comment, replies: Reply[], dismissed: Record<string, number>) => unknown; isUnread: (c: Comment, reads: Record<string, number>) => boolean; isUnreplied: (c: Comment, replies: Reply[], dismissed: Record<string, number>) => boolean; byId: Map<string, Comment> },
): Record<string, { drafts: number; unread: number; unreplied: number }> {
	const cfg = store.config();
	const out: Record<string, { drafts: number; unread: number; unreplied: number }> = {};
	if (!cfg.enabled) return out;
	const reads = store.reads(), replies = store.replies(), dismissed = store.dismissed();
	for (const src of Object.values(cfg.sources)) out[opts.ownerOf(src)] ??= { drafts: 0, unread: 0, unreplied: 0 };
	for (const d of store.drafts()) {
		const s = cfg.sources[d.source];
		const c = s && d.status === "pending" ? opts.byId.get(d.commentId) : undefined;
		if (s && c && !opts.isClosed(c, replies, dismissed)) out[opts.ownerOf(s)]!.drafts++;
	}
	for (const c of store.comments()) {
		const s = cfg.sources[c.source];
		if (s && opts.watches(s, c.thread) && opts.isUnread(c, reads)) out[opts.ownerOf(s)]!.unread++;
		if (s && opts.watches(s, c.thread) && opts.isUnreplied(c, replies, dismissed)) out[opts.ownerOf(s)]!.unreplied++;
	}
	return out;
}
