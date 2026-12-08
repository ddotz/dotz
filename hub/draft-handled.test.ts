import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paths } from "../features/reply-drafts/lib/settings.ts";
import { addDraft, DRAFT_ID, draftHeads, draftStoreIntact, newId, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { COMMENT_CODE, newCommentCode } from "./comments/engine.ts";
import { createStore } from "./comments/store.ts";
import { draftApprovalBlock } from "./draft-approval.ts";
import { commentDraftHandled, draftHandled, kakaoDraftHandled, mailDraftHandled, mailItemKey, mailRefHandled, type CommentFacts, type KakaoFacts, type MailFacts, type AllFacts } from "./draft-handled.ts";
import { broadcast, emit } from "./events.ts";
import { msg } from "./i18n.ts";
import { createDraft, KAKAO_CODE, listDrafts as listKakaoDrafts } from "./kakao/send.ts";
import type { KakaoPaths } from "./kakao/types.ts";
import { type ClosedCard, confirmGroup, listNotices, markDraftPosted, markDraftSend, onDecisionClosed, resetNoticesForTest, setAppLabelResolver, setAppResolver, setDraftHandled, settleHandledDrafts, unreadCount } from "./notices.ts";
import { decisionPush } from "./push.ts";
import { stateIntact } from "./statefile.ts";

const mail = (id: string, ref: string, status = "pending", created = "2026-10-01T00:00:00.000Z") => ({ id, ref, status, created });
const noMail: MailFacts = { drafts: () => [], record: () => undefined, idShape: DRAFT_ID, intact: () => true };
const noComment: CommentFacts = { drafts: () => [], waiting: () => undefined, idShape: COMMENT_CODE, intact: () => true };
const noKakao: KakaoFacts = { drafts: async () => [], waiting: async () => undefined, idShape: KAKAO_CODE, intact: () => true };
type Over = { mail?: Partial<MailFacts>; comment?: Partial<CommentFacts>; kakao?: Partial<KakaoFacts> };
const facts = (over: Over): AllFacts => ({ mail: { ...noMail, ...over.mail }, comment: { ...noComment, ...over.comment }, kakao: { ...noKakao, ...over.kakao } });

test("a mail draft is handled once it was sent, dropped, replaced, answered from his own client, marked 답장 안 함 or deleted at the source", () => {
	const rec = (r?: { reply?: string; noReply?: boolean; suggest?: { state?: string } } | undefined) => ({ drafts: () => [mail("d1", "m1")], record: () => r });
	expect(mailDraftHandled("d1", rec({}))).toBe(false);
	expect(mailDraftHandled("d1", rec({ suggest: { state: "draft" } }))).toBe(false);
	expect(mailDraftHandled("d1", rec({ suggest: { state: "sent" } }))).toBe(true);
	expect(mailDraftHandled("d1", rec({ noReply: true }))).toBe(true);
	expect(mailDraftHandled("d1", rec(undefined))).toBe(true);
	for (const status of ["sent", "dropped", "stale"]) expect(mailDraftHandled("d1", { drafts: () => [mail("d1", "m1", status)], record: () => ({}) })).toBe(true);
	const revised = { drafts: () => [mail("d1", "m1"), mail("d2", "m1", "pending", "2026-10-02T00:00:00.000Z")], record: () => ({}) };
	expect(mailDraftHandled("d1", revised)).toBe(true);
	expect(mailDraftHandled("d2", revised)).toBe(false);
	expect(mailDraftHandled("zz", rec({}))).toBeUndefined();
	// He answered from his own client: the mail is marked replied.
	expect(mailDraftHandled("d1", rec({ reply: "replied" }))).toBe(true);
});

// The bot's manual card for a mail: ref `mail:<mailId>` in the conversation `mail:<instance>-<mailId>`.
test("a mail:<id> card is handled when its mail is answered, skipped, gone or a draft of it went out; a pending app draft keeps it open", () => {
	const conv = "mail:score-1a16.1";
	const f = (r: Record<string, unknown> | undefined, drafts = [mail("RQN7IC4", "score-1a16.1")]) => ({ drafts: () => drafts, record: () => r });
	expect(mailRefHandled("mail:1a16.1", conv, f({}))).toBe(false);
	expect(mailRefHandled("mail:1a16.1", conv, f({ reply: "needs" }))).toBe(false);
	expect(mailRefHandled("mail:1a16.1", conv, f({ reply: "replied" }))).toBe(true);
	expect(mailRefHandled("mail:1a16.1", conv, f({ reply: "skipped" }))).toBe(true);
	expect(mailRefHandled("mail:1a16.1", conv, f({ reply: "fyi" }))).toBe(true);
	expect(mailRefHandled("mail:1a16.1", conv, f({ noReply: true }))).toBe(true);
	expect(mailRefHandled("mail:1a16.1", conv, f({ suggest: { state: "sent" } }))).toBe(true);
	expect(mailRefHandled("mail:1a16.1", conv, f(undefined))).toBe(true);
	expect(mailRefHandled("mail:1a16.1", conv, f({}, [mail("RQN7IC4", "score-1a16.1", "sent")]))).toBe(true);
	// The conversation is not that mail's (or not a mail conversation): the app cannot say, nothing is guessed.
	expect(mailRefHandled("mail:1a16.1", "mail:score-other.2", f(undefined))).toBeUndefined();
	expect(mailRefHandled("mail:1a16.1", "main", f(undefined))).toBeUndefined();
	expect(mailRefHandled("mail:1a16.1", undefined, f(undefined))).toBeUndefined();
});

test("the bot's mail:<id> card and the app's reply draft of that mail are one item", () => {
	const conv = "mail:score-1a16.1", drafts = () => [mail("RQN7IC4", "score-1a16.1")];
	expect(mailItemKey("mail:1a16.1", conv, drafts)).toBe("mail:score-1a16.1");
	expect(mailItemKey("RQN7IC4", conv, drafts)).toBe("mail:score-1a16.1");
	expect(mailItemKey("cm-A", conv, drafts)).toBe("cm-A");
	expect(mailItemKey("mail:1a16.1", "main", drafts)).toBe("mail:1a16.1");
});

test("a comment draft is handled when the comment no longer waits or the draft was replaced; a gone comment closes it", () => {
	const make = (waiting: boolean | undefined, status = "pending") => ({ drafts: () => [{ code: "C1", commentId: "c1", status, created: 1 }], waiting: () => waiting });
	expect(commentDraftHandled("C1", make(true))).toBe(false);
	expect(commentDraftHandled("C1", make(false))).toBe(true);
	expect(commentDraftHandled("C1", make(undefined))).toBe(true);
	expect(commentDraftHandled("C1", make(true, "sent"))).toBe(true);
	const revised = { drafts: () => [{ code: "C1", commentId: "c1", status: "pending", created: 1 }, { code: "C2", commentId: "c1", status: "pending", created: 2 }], waiting: () => true };
	expect(commentDraftHandled("C1", revised)).toBe(true);
	expect(commentDraftHandled("C2", revised)).toBe(false);
});

test("a KakaoTalk draft is handled when his own message ended the wait; an unwatched room stays open", async () => {
	const make = (waiting: boolean | undefined, status = "pending") => ({ drafts: async () => [{ code: "K1", chatId: "r1", status, created: "2026-10-01T00:00:00.000Z" }], waiting: async () => waiting });
	expect(await kakaoDraftHandled("K1", make(true))).toBe(false);
	expect(await kakaoDraftHandled("K1", make(false))).toBe(true);
	expect(await kakaoDraftHandled("K1", make(undefined))).toBe(false);
	expect(await kakaoDraftHandled("K1", make(true, "dropped"))).toBe(true);
	expect(await draftHandled("K1", facts({ kakao: make(false) }))).toBe(true);
	expect(await draftHandled("unknown", facts({}))).toBe(false);
});

test("kakaoDraftHandled keeps unanswered own/intent drafts open, checks fresh waiting, and closes when hasOwnMessageAfter confirms external fromMe", async () => {
	const freshFlags: boolean[] = [];
	let ownAnswered = false;
	const baseFacts = (extra: { own?: true; intent?: string } = {}): Omit<KakaoFacts, "idShape" | "intact"> => ({
		drafts: async () => [{ code: "KOWN1", chatId: "r1", status: "pending", created: "2026-10-01T00:00:00.000Z", basisLogId: "10", ...extra }],
		waiting: async (_chatId, opts) => {
			freshFlags.push(opts?.fresh === true);
			return false;
		},
		hasOwnMessageAfter: async () => ownAnswered,
	});

	expect(await kakaoDraftHandled("KOWN1", baseFacts({ own: true }))).toBe(false);
	expect(await kakaoDraftHandled("KOWN1", baseFacts({ intent: "먼저 보내기" }))).toBe(false);
	expect(await kakaoDraftHandled("KOWN1", baseFacts({}))).toBe(true);
	expect(freshFlags).toEqual([true]);

	ownAnswered = true;
	expect(await kakaoDraftHandled("KOWN1", baseFacts({ own: true }))).toBe(true);
	expect(await kakaoDraftHandled("KOWN1", baseFacts({ intent: "먼저 보내기" }))).toBe(true);
});

const ask = (to: string, ref: string, who: string) => `[ask] 답장 초안을 만들었어요\n${draftApprovalBlock({ to: who, toLabel: "받는이", subject: "Re: 샘플", body: "샘플 답장입니다", ref, question: "이 답장 보낼까요?" })}`;
const post = (to: string, ref: string, who: string) => emit("outbox", { ts: new Date().toISOString(), kind: "out", source: "orchestrator", target: to, text: ask(to, ref, who) });
const open = () => listNotices(100).items.filter(i => i.decision?.state === "open" && i.decision.draft);
const handled = new Set<string>();
const wiredHandled = setDraftHandled(() => false);
afterAll(() => setDraftHandled(wiredHandled));

beforeEach(() => {
	resetNoticesForTest();
	handled.clear();
	setDraftHandled((_d, _n, ref) => handled.has(ref));
	setAppResolver(n => (n.decision?.draft ? "mail" : undefined));
	setAppLabelResolver(() => "메일");
});

test("a send from 모니터링 closes its card at once, without waiting for the sweep; a burst of events settles it once", async () => {
	post("mail:sample-1", "d1", "a@example.com");
	post("mail:sample-2", "d2", "b@example.com");
	handled.add("d1");
	const closed = new Promise<string | undefined>(resolve => onDecisionClosed((_to, ref) => resolve(ref)));
	for (let i = 0; i < 5; i++) broadcast({ kind: "comment_send", source: "s", thread: "t", id: "1", state: "sending" });
	const ref = await Promise.race([closed, new Promise<never>((_, no) => AbortSignal.timeout(2000).addEventListener("abort", () => no(new Error("the card stayed open"))))]);
	expect(ref).toBe("d1");
	expect(open().map(i => i.decision!.draft!.ref)).toEqual(["d2"]);
});

test("the sweep closes each approval whose draft was handled elsewhere, keeps the rest, and is idempotent", async () => {
	post("mail:sample-1", "d1", "a@example.com");
	post("mail:sample-2", "d2", "b@example.com");
	post("mail:sample-3", "d3", "c@example.com");
	expect(open()).toHaveLength(3);
	const before = unreadCount();
	handled.add("d1");
	handled.add("d3");
	expect(await settleHandledDrafts()).toBe(2);
	expect(open().map(i => i.decision!.draft!.ref)).toEqual(["d2"]);
	const closed = listNotices(100).items.filter(i => i.decision?.draft && i.decision.state === "answered");
	expect(closed).toHaveLength(2);
	for (const i of closed) expect(i).toMatchObject({ read: true, decision: { resolved: true } });
	expect(unreadCount()).toBe(before - 2);
	expect(await settleHandledDrafts()).toBe(0);
});

test("a startup sweep cleans approvals that went stale while the hub was down, and a failing check keeps the notice", async () => {
	post("mail:sample-1", "d1", "a@example.com");
	post("mail:sample-2", "d2", "b@example.com");
	setDraftHandled(d => {
		if (d.draft!.ref === "d1") throw new Error("store unreadable");
		return true;
	});
	expect(await settleHandledDrafts()).toBe(1);
	expect(open().map(i => i.decision!.draft!.ref)).toEqual(["d1"]);
});

test("one message asking about several drafts: a failed send shows on its own block", () => {
	const block = (ref: string) => draftApprovalBlock({ to: "유튜브 댓글", toLabel: "대상", body: `답글 ${ref}`, ref, question: "이 답글 올릴까?" });
	emit("outbox", { ts: new Date().toISOString(), kind: "out", source: "orchestrator", target: "ch:9", text: `[ask] 댓글 답글 초안이에요\n\n${["f1", "f2"].map(block).join("\n\n")}` });
	markDraftSend("ch:9", "f2", "failed", "보내지 못했어요");
	expect(listNotices(100).items.filter(i => i.decision?.to === "ch:9" && i.decision.send).map(i => [i.title, i.decision!.send!.state])).toEqual([["이 답글 올릴까? (f2)", "failed"]]);
});

test("one message asking about several drafts: every block closes at once to be posted again one card per message, and a plain several-decision question is never asked about", async () => {
	const block = (ref: string) => draftApprovalBlock({ to: "유튜브 댓글", toLabel: "대상", body: `답글 ${ref}`, ref, question: "이 답글 올릴까?" });
	emit("outbox", { ts: new Date().toISOString(), kind: "out", source: "orchestrator", target: "ch:1", text: `[ask] 댓글 답글 초안이에요\n\n${["c1", "c2", "c3"].map(block).join("\n\n")}` });
	const blocks = () => listNotices(100).items.filter(i => i.decision?.to === "ch:1");
	// The blocks of one message are not read as drafts (a card per message), so each closes at once with the reason and goes back to be posted again (issue #7).
	expect(blocks().map(i => [i.decision!.group, !!i.decision!.draft, i.decision!.state, i.decision!.answer])).toEqual(["c1", "c2", "c3"].map(() => [3, false, "answered", msg().draftCardRedo]));
	// A plain several-decision question (no draft options) is never asked about.
	emit("outbox", { ts: new Date().toISOString(), kind: "out", source: "orchestrator", target: "ch:2", text: "[ask] 두 가지\n\n결정: 어느 쪽? (c1)\n1) 가\n2) 나\n\n결정: 언제? (c3)\n1) 오늘\n2) 내일" });
	handled.add("c1");
	handled.add("c3");
	expect(await settleHandledDrafts()).toBe(0);
	expect(listNotices(100).items.filter(i => i.decision?.to === "ch:2" && i.decision.state === "open")).toHaveLength(2);
});

test("draftHandled answers a mail:<id> ref from the conversation it was asked in", async () => {
	const gone = facts({ mail: { drafts: () => [], record: () => undefined } });
	expect(await draftHandled("mail:1a16.1", gone, "mail:score-1a16.1")).toBe(true);
	expect(await draftHandled("mail:1a16.1", gone)).toBe(false);
});

test("a ref shaped like a store's id is handled once that store was read and lacks it; a hand-written ref or an unreadable store is not", async () => {
	expect(await draftHandled("RZZZZZZ", facts({}))).toBe(true);
	expect(await draftHandled("KZZZZ", facts({}))).toBe(true);
	expect(await draftHandled("Dzzzzzz", facts({}))).toBe(true);
	expect(await draftHandled("DZZZZZZ", facts({}))).toBe(false);
	expect(await draftHandled("RZZZZZZ", facts({ mail: { drafts: () => [mail("RZZZZZZ", "m1")], record: () => ({}) } }))).toBe(false);
	expect(await draftHandled("handwritten-x1", facts({}))).toBe(false);
	const unreadable = { drafts: () => { throw new Error("EACCES: permission denied"); }, record: () => undefined, intact: () => false };
	await expect(draftHandled("RZZZZZZ", facts({ mail: unreadable }))).rejects.toThrow("EACCES");
});

const silenced = async <T>(fn: () => Promise<T>): Promise<T> => {
	const error = console.error;
	console.error = () => undefined;
	try {
		return await fn();
	} finally {
		console.error = error;
	}
};

test("a real mail draft id closes when the store lacks it, and stays open once the store was damaged and quarantined", async () => {
	const pending = [newId(new Set()), newId(new Set()), newId(new Set())];
	const mailFacts = facts({ mail: { drafts: draftHeads, record: () => ({ reply: "needs" }), intact: draftStoreIntact } });
	const dir = dirname(paths.drafts());
	try {
		pending.forEach((id, i) => addDraft({ id, kind: "mail", app: "mail", source: "zele", mailId: `q${i}`, ref: `quarantine-${i}`, to: "a@example.com", body: "b", status: "pending", created: "2026-11-01T00:00:00.000Z", changes: [], questions: [], item: { kind: "mail", from: "a@example.com", text: "t" } } as DraftRec));
		const gone = newId(new Set(pending));
		expect(await draftHandled(gone, mailFacts)).toBe(true);
		expect(await Promise.all(pending.map(id => draftHandled(id, mailFacts)))).toEqual([false, false, false]);
		const good = readFileSync(paths.drafts(), "utf8");
		writeFileSync(paths.drafts(), good.slice(0, good.length - 30));
		expect(await silenced(() => Promise.all(pending.map(id => draftHandled(id, mailFacts))))).toEqual([false, false, false]);
		expect(readdirSync(dir).some(n => n.startsWith("drafts.json.corrupt-"))).toBe(true);
		expect(await draftHandled(gone, mailFacts)).toBe(false);
	} finally {
		for (const n of readdirSync(dir)) if (n.startsWith("drafts.json")) rmSync(join(dir, n), { recursive: true, force: true });
	}
});

test("a real comment draft code closes when its store lacks it, and stays open while the store is damaged or set aside", async () => {
	const dir = mkdtempSync(join(tmpdir(), "draft-handled-comments-"));
	try {
		const store = createStore(dir);
		const waiting = newCommentCode(new Set());
		store.putDraft({ code: waiting, commentId: "c1", status: "pending", created: 1, text: "hi" } as Parameters<typeof store.putDraft>[0]);
		const comment = { drafts: () => store.drafts().map(d => ({ code: d.code, commentId: d.commentId, status: d.status, created: d.created })), waiting: () => true, intact: store.draftsIntact };
		const gone = newCommentCode(new Set([waiting]));
		expect(await draftHandled(waiting, facts({ comment }))).toBe(false);
		expect(await draftHandled(gone, facts({ comment }))).toBe(true);
		writeFileSync(join(dir, "drafts.json"), `[{"code":"${waiting}","commentId":"c1","sta`);
		expect(store.draftsIntact()).toBe(false);
		expect(await draftHandled(waiting, facts({ comment }))).toBe(false);
		expect(readdirSync(dir).some(n => n.startsWith("drafts.json.bad-"))).toBe(true);
		expect(await draftHandled(waiting, facts({ comment }))).toBe(false);
		expect(await draftHandled(gone, facts({ comment }))).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a real KakaoTalk draft code closes when its store lacks it, and stays open while the store is damaged or set aside", async () => {
	const dir = mkdtempSync(join(tmpdir(), "draft-handled-kakao-"));
	try {
		mkdirSync(join(dir, "kakao"));
		const kpaths = { dataDir: dir, drafts: join(dir, "kakao", "drafts.json") } as KakaoPaths;
		const d = await createDraft({ chatId: "r1", roomName: "친구", text: "안녕하세요", basisLogId: "1" }, { paths: kpaths });
		const kakao = { drafts: async () => (await listKakaoDrafts({ paths: kpaths })).map(x => ({ code: x.code, chatId: x.chatId, status: x.status, created: x.created })), waiting: async () => true, intact: () => stateIntact(kpaths.drafts) };
		const gone = (await createDraft({ chatId: "r2", roomName: "동료", text: "네", basisLogId: "2" }, { paths: { dataDir: dir, drafts: join(dir, "other.json") } as KakaoPaths })).code;
		expect(gone).not.toBe(d.code);
		expect(await draftHandled(d.code, facts({ kakao }))).toBe(false);
		expect(await draftHandled(gone, facts({ kakao }))).toBe(true);
		writeFileSync(kpaths.drafts, `[{"code":"${d.code}","chatId":"r1"`);
		expect(await draftHandled(d.code, facts({ kakao }))).toBe(false);
		expect(readdirSync(join(dir, "kakao")).some(n => n.startsWith("drafts.json.bad-"))).toBe(true);
		expect(await draftHandled(gone, facts({ kakao }))).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the sweep closes a card whose draft the mail store lacks, keeps a hand-written card, and keeps it while the store cannot be read", async () => {
	setDraftHandled((d, _n, ref) => draftHandled(ref, facts({ mail: { drafts: draftHeads, record: () => ({ reply: "needs" }), intact: draftStoreIntact } }), d.to));
	addDraft({ id: "RKEPT01", kind: "mail", app: "mail", source: "zele", mailId: "k1", ref: "kept-1", to: "a@example.com", body: "b", status: "pending", created: "2026-11-01T00:00:00.000Z", changes: [], questions: [], item: { kind: "mail", from: "a@example.com", text: "t" } } as DraftRec);
	post("mail:sample-1", "RZZZZZZ", "a@example.com");
	post("mail:sample-2", "handwritten-x1", "b@example.com");
	try {
		chmodSync(paths.drafts(), 0o000);
		expect(await settleHandledDrafts()).toBe(0);
		chmodSync(paths.drafts(), 0o600);
		expect(await settleHandledDrafts()).toBe(1);
		expect(open().map(i => i.decision!.draft!.ref)).toEqual(["handwritten-x1"]);
	} finally {
		rmSync(paths.drafts(), { force: true });
	}
});

test("a closing send approval hands the hook what closes its Discord message: where it went, and how it ended", async () => {
	const closed: { ref?: string; card?: ClosedCard }[] = [];
	onDecisionClosed((_to, ref, card) => void closed.push({ ref, card }));
	post("mail:sample-1", "d1", "a@example.com");
	post("mail:sample-2", "d2", "b@example.com");
	markDraftPosted("mail:sample-1", "d1", "mail:sample-1", ["111"]);
	handled.add("d1");
	expect(await settleHandledDrafts()).toBe(1);
	expect(closed).toHaveLength(1);
	expect(closed[0]).toMatchObject({ ref: "d1", card: { how: "resolved", target: "mail:sample-1", ids: ["111"] } });
	// The ids are on the stored notice, so a restart still finds the message.
	expect(listNotices(100).items.find(i => i.decision?.draft?.ref === "d1")?.decision?.card).toEqual({ target: "mail:sample-1", ids: ["111"], shows: expect.any(String) });
	// A card that never reached Discord closes with no ids.
	handled.add("d2");
	expect(await settleHandledDrafts()).toBe(1);
	expect(closed[1]!.card?.ids).toBeUndefined();
});

test("send approvals of one app push as one evolving notification with the item count", () => {
	post("mail:sample-1", "d1", "a@example.com");
	const [one] = open();
	expect(decisionPush(one!)).toMatchObject({ tag: `decision:${one!.id}` });
	post("mail:sample-2", "d2", "b@example.com");
	post("mail:sample-3", "d3", "c@example.com");
	const [first, , third] = open();
	expect(confirmGroup(first!)).toEqual({ key: "mail", label: "메일 답장 확인", count: 3 });
	const a = decisionPush(first!), c = decisionPush(third!);
	expect(a).toMatchObject({ body: "메일 답장 확인 3건", tag: "decision-group:mail" });
	expect(c.tag).toBe(a.tag);
	expect(a.actions).toBeUndefined();
});

test("a pending new-mail draft (ref compose-<id>) has no mail record and is not handled until its status says so", () => {
	const compose = (status: string) => ({ drafts: () => [mail("c1", "compose-c1", status)], record: () => undefined });
	expect(mailDraftHandled("c1", compose("pending"))).toBe(false);
	for (const status of ["sent", "dropped", "stale"]) expect(mailDraftHandled("c1", compose(status))).toBe(true);
	expect(mailDraftHandled("d1", { drafts: () => [mail("d1", "m1")], record: () => undefined })).toBe(true);
});

test("a manual pending reply draft on an already-ended mail stays open until handled after creation", () => {
	const created = "2026-10-02T00:00:00.000Z";
	const before = "2026-10-01T00:00:00.000Z";
	const later = "2026-10-03T00:00:00.000Z";
	const manual = (id = "d1", status = "pending", at = created) => ({ id, ref: "m1", status, created: at, manual: true as const });
	const rec = (r?: { reply?: string; noReply?: boolean; suggest?: { state?: string; at?: string }; reply_at?: string; sentAt?: string }) => ({ drafts: () => [manual()], record: () => r });

	// Already ended before the manual draft was created -> stays open.
	expect(mailDraftHandled("d1", rec({ reply: "fyi", reply_at: before }))).toBe(false);
	expect(mailDraftHandled("d1", rec({ reply: "fyi" }))).toBe(false);
	expect(mailDraftHandled("d1", rec({ reply: "skipped", reply_at: before }))).toBe(false);
	expect(mailDraftHandled("d1", rec({ reply: "replied", sentAt: before }))).toBe(false);
	expect(mailDraftHandled("d1", rec({ reply: "replied" }))).toBe(false);
	expect(mailDraftHandled("d1", rec({ noReply: true }))).toBe(false);
	expect(mailDraftHandled("d1", rec({ suggest: { state: "sent", at: before } }))).toBe(false);

	// Handled AFTER the manual draft was created -> closed.
	expect(mailDraftHandled("d1", rec({ reply: "fyi", reply_at: later }))).toBe(true);
	expect(mailDraftHandled("d1", rec({ reply: "skipped", reply_at: later }))).toBe(true);
	expect(mailDraftHandled("d1", rec({ reply: "replied", sentAt: later }))).toBe(true);
	expect(mailDraftHandled("d1", rec({ suggest: { state: "sent", at: later } }))).toBe(true);
	expect(mailDraftHandled("d1", rec(undefined))).toBe(true);
	for (const status of ["sent", "dropped", "stale", "held", "answered"]) {
		expect(mailDraftHandled("d1", { drafts: () => [manual("d1", status)], record: () => ({ reply: "fyi" }) })).toBe(true);
	}
	const replaced = { drafts: () => [manual("d1", "pending", created), manual("d2", "pending", later)], record: () => ({ reply: "fyi" }) };
	expect(mailDraftHandled("d1", replaced)).toBe(true);
	expect(mailDraftHandled("d2", replaced)).toBe(false);
});
