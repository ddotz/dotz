import { CONDITION_END, claimsAttachment, NO_CLAIM } from "../attach-claim.ts";
import { MAIL_PROMISE, PAIR_NOTE, asksForFile } from "../draft-approval.ts";
import { type Comment, isUntitled, type SourceConfig } from "./contract.ts";
import type { Draft, Reply, Store } from "./store.ts";

/** The card line of a comment whose mail app is not set, so no mail draft was written. */
export const MAIL_NO_APP_NOTE = "확인: 메일 앱이 정해지지 않아 메일 초안은 만들지 않았어요";
/** The card line of a linked mail whose compose failed; the reason follows after " - ". */
export const MAIL_FAILED_NOTE = "확인: 메일 초안을 만들지 못했어요";
/** The card line of a linked mail whose post title was not readable: the post names what is asked for, so without it no file is picked. */
export const NO_TITLE_NOTE = "확인 필요: 글 제목을 읽지 못해 어떤 자료인지 알 수 없어요. 첨부는 비워 뒀어요";
/** The line the reply prompt gets for a comment that asks for a file on a titled post: the post's work is what is asked for, so the reply never asks which one. */
export const postAsked = (c: Comment): string[] => (!isUntitled(c) && asksForFile(c.text) ? ["이 댓글이 요청하는 자료는 이 글의 곡(자료)이에요. 어떤 곡인지 되묻지 마세요."] : []);
/** The card line prefix of a task the owner does beside the reply (the model's extra), which covers what the reply promises. */
export const EXTRA_NOTE = "함께 할 일: ";
/** The send refusal of a reply that promises a mail or a file no mail carries. */
export const NO_MAIL_REFUSED = "답글은 메일이나 파일을 보낸다고 하는데 함께 보낼 메일이 없어요";
/** A mail address as a comment writes it. */
export const ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
/** Strips invisible formatting/directional marks before parsing an address from text. */
export const stripInvisible = (text: string): string => text.replace(INVISIBLE, "");
export const MULTI_EMAIL_NOTE = "확인: 댓글에 이메일이 여러 개 있어요";
/** Extracts unique email addresses (case-insensitive) from `text` after removing invisible unicode chars. */
export function extractEmails(text: string): string[] {
	const seen = new Set<string>(), out: string[] = [];
	for (const a of stripInvisible(text).match(new RegExp(ADDRESS.source, "g")) ?? []) {
		const k = a.toLowerCase();
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(a);
	}
	return out;
}
export type CommentIndex = { byId: Map<string, Comment>; byStream: Map<string, Comment[]>; mineByThread: Map<string, Comment[]> };
const EMPTY_COMMENTS: Comment[] = [];
const commentCache = new WeakMap<readonly Comment[], CommentIndex>();
const streamKey = (source: string, thread: string, root: string) => `${source}\0${thread}\0${root}`;
const mineThreadKey = (source: string, thread: string) => `${source}\0${thread}`;
/** Builds per-snapshot lookup indexes keyed by `store.comments()` reference so O(C^2) scans run in O(C). */
export function commentIndex(list: readonly Comment[]): CommentIndex {
	let hit = commentCache.get(list);
	if (hit) return hit;
	const byId = new Map<string, Comment>(), byStream = new Map<string, Comment[]>(), mineByThread = new Map<string, Comment[]>();
	for (const c of list) {
		byId.set(c.id, c);
		const sk = streamKey(c.source, c.thread, c.parent ?? c.native);
		let sb = byStream.get(sk);
		if (!sb) byStream.set(sk, (sb = []));
		sb.push(c);
		if (c.mine) {
			const mk = mineThreadKey(c.source, c.thread);
			let mb = mineByThread.get(mk);
			if (!mb) mineByThread.set(mk, (mb = []));
			mb.push(c);
		}
	}
	hit = { byId, byStream, mineByThread };
	commentCache.set(list, hit);
	return hit;
}
export const streamComments = (list: readonly Comment[], c: Comment): Comment[] => commentIndex(list).byStream.get(streamKey(c.source, c.thread, c.parent ?? c.native)) ?? EMPTY_COMMENTS;
export const mineInThread = (list: readonly Comment[], c: Comment): Comment[] => commentIndex(list).mineByThread.get(mineThreadKey(c.source, c.thread)) ?? EMPTY_COMMENTS;
const replyCache = new WeakMap<readonly Reply[], { sent: Set<string>; active: Set<string> }>();
export function replyIds(replies: readonly Reply[]): { sent: Set<string>; active: Set<string> } {
	let hit = replyCache.get(replies);
	if (hit) return hit;
	const sent = new Set<string>(), active = new Set<string>();
	for (const r of replies) {
		if (r.state === "sent") sent.add(r.commentId);
		if (r.state !== "failed") active.add(r.commentId);
	}
	hit = { sent, active };
	replyCache.set(replies, hit);
	return hit;
}
const pendingCache = new WeakMap<readonly Draft[], Set<string>>();
export function pendingCommentIds(drafts: readonly Draft[]): Set<string> {
	let hit = pendingCache.get(drafts);
	if (hit) return hit;
	hit = new Set(drafts.filter(d => d.status === "pending").map(d => d.commentId));
	pendingCache.set(drafts, hit);
	return hit;
}
export const NO_MAIL_NOTE = "확인: 메일 초안이 없어요";
const CONDITION_WORD = new RegExp(`${CONDITION_END},?$|^(?:if|once|when|unless),?$`, "i");
const EARLIER_MAIL = /(?:보내\s*드린|보내\s*드렸던|보낸|보냈던)\s*\S+|보내\s*주(?:신|셨던)\s*\S+/g;
const ASKING_THEM = /(?:보내|전달해|발송해|전송해)\s*(?:주세요|주시|주십|주실|줘|줄래|달라)\S*/g;
const DECLINING = /어려|어렵|힘들|곤란|불가|수\s*없|못\s*(?:보내|드리)|드리지\s*못|지\s*않|안\s*(?:돼|됩)|\b(?:can'?t|cannot|won'?t|unable|not)\b|n't\b/i;
const EMAILS_THEM = /\be-?mail(?:ed|ing)?\s+(?:you|it|them|that|this|these|those|the|your|a|an|over|out|across|back)\b/i;
const ASKS_IN_ENGLISH = /\b(?:please|pls|kindly|could you|can you|would you|will you)\b|\byou(?:'ve|\s+have|\s+just)?\s+e-?mailed\b|\bfor\s+e-?mail(?:ing|ed)\b/i;

const beforeCondition = (sentence: string): string => {
	const words = sentence.split(/\s+/);
	const at = words.findIndex(w => CONDITION_WORD.test(w));
	return at < 0 ? sentence : words.slice(0, at).join(" ");
};
const promisesInSentence = (sentence: string): boolean => {
	const head = beforeCondition(sentence).replace(EARLIER_MAIL, " ").replace(ASKING_THEM, " ");
	if (DECLINING.test(head) || NO_CLAIM.test(head)) return false;
	return MAIL_PROMISE.test(head) || claimsAttachment(head) || (EMAILS_THEM.test(head) && !ASKS_IN_ENGLISH.test(head));
};
/** Whether some sentence of a reply promises a mail or a file; a condition, a refusal, an ask back or a mail sent earlier promises nothing. */
export const promisesMail = (text: string): boolean => text.split(/(?<=[.!?。])\s+|\n+/).some(promisesInSentence);

/** A comment that only names an address carries the same writer's earlier ask for a file on that post after its own text. */
export function withAsk(c: Comment, all: () => readonly Comment[]): Comment {
	if (c.mine || asksForFile(c.text) || !extractEmails(c.text).length) return c;
	const who = (x: Comment) => x.authorId ?? x.author;
	const ask = all().filter(x => !x.mine && !x.gone && x.source === c.source && x.thread === c.thread && who(x) === who(c) && x.at <= c.at && asksForFile(x.text)).sort((a, b) => b.at - a.at)[0];
	return ask ? { ...c, text: `${c.text}\n${ask.text}` } : c;
}

/** Whether writing the reply to `c` also writes its linked mail draft (engine.ts linkMail): the comment asks for a file and names an address. */
export const mailPlanned = (c: Comment, src: SourceConfig, mailOn: boolean): boolean => mailOn && !!src.autoMail && !!src.mailApp && asksForFile(c.text) && extractEmails(c.text).length > 0;

function noMailReason(c: Comment, src: SourceConfig, mailOn: boolean): string {
	if (!src.autoMail) return "이 출처는 메일 자동 초안이 꺼져 있어요";
	if (!mailOn) return "메일을 쓸 수 없어요";
	if (!asksForFile(c.text)) return "파일 요청이 아니에요";
	if (!extractEmails(c.text).length) return "주소가 없어요";
	if (!src.mailApp) return "메일 앱이 정해지지 않았어요";
	return "메일을 만들지 못했어요";
}

/** What the no-mail check reads: the engine's store and lookups, `covered` (a mail goes or went with the draft) and whether mail can be written at all. */
export type NoMailCtx = { store: Store; emit: (e: Record<string, unknown>) => void; find: (id: string) => Comment | undefined; sourceOf: (key: string) => SourceConfig | undefined; covered: (d: Draft) => boolean; mailOn: boolean };

/** Sets the "메일 초안이 없어요" line of the pending draft `code` fresh: there while its reply promises a mail none covers and no other line says why, gone otherwise. */
export function checkNoMail(ctx: NoMailCtx, code: string): Draft | undefined {
	const d = ctx.store.drafts().find(x => x.code === code && x.status === "pending");
	if (!d) return undefined;
	const own = ctx.find(d.commentId), c = own && withAsk(own, ctx.store.comments);
	const src = ctx.sourceOf(d.source);
	const kept = d.notes.filter(n => !n.startsWith(NO_MAIL_NOTE));
	const explained = kept.some(n => n === MAIL_NO_APP_NOTE || n.startsWith(MAIL_FAILED_NOTE) || PAIR_NOTE.test(n));
	const added = c && src && !explained && !ctx.covered(d) && promisesMail(d.text) ? [`${NO_MAIL_NOTE} (${noMailReason(c, src, ctx.mailOn)})`] : [];
	const notes = [...kept, ...added];
	if (notes.join("\n") === d.notes.join("\n")) return d;
	const next: Draft = { ...d, notes, ...(added.length ? { clean: false } : {}) };
	ctx.store.putDraft(next);
	ctx.emit({ kind: "comment_draft", source: d.source, thread: d.thread });
	return next;
}
