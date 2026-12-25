// One card for a comment reply and the mail that follows it: the block shows both, one 보내기 posts the reply and then sends the mail,
// 고치기 changes either part, 보내지 않기 drops both. Everything is injected (adapter, model, mail link): nothing is posted or sent.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as runComments } from "../../features/comments/bin/comments.ts";
import { parseDecisions } from "../choices.ts";
import { LINT_REFUSED, PAIR_NOTE, parseDraftApproval } from "../draft-approval.ts";
import { commentAsk } from "./ask.ts";
import { type Comment, type CommentAdapter, commentId, type RawComment, type SourceConfig } from "./contract.ts";
import { outcomeOf } from "../approval-send.ts";
import { createEngine, type Engine, type MailLink, type MailView } from "./engine.ts";
import { approvalHash } from "../draft-approval.ts";
import { MAIL_LEFT, MAIL_UNKNOWN } from "./recover.ts";
import { commentAdapter, mailOwed } from "./reply-adapter.ts";
import { createCommentsWeb } from "./web.ts";
import { appendSealed } from "../approval-seal.ts";
import { reasonOf } from "../reply-reasons.ts";

const NOW = Date.parse("2026-10-23T00:00:00.000Z");
const shownHash = async (engine: Engine, code: string): Promise<string | undefined> => ((v => v && approvalHash(v))(await commentAdapter(engine).get(code)));
const raw = (native: string): RawComment => ({ native, thread: "p1", author: "팬", text: "문서 받을 수 있나요? fan@example.com", postTitle: "Post one", at: NOW - 1000 });
const source: SourceConfig = { key: "youtube", kind: "youtube", label: "유튜브 댓글", watch: ["*"], autoDraft: false };
const MAIL = { app: "mail", to: "fan@example.com", subject: "문서 보내드립니다", body: "안녕하세요.\n요청하신 문서를 보내드립니다.", attach: ["/files/brief.pdf"] };
const reply = (body: string) => `\`\`\`json\n${JSON.stringify({ action: "draft", reason: "asks", to: "", body, questions: [] })}\n\`\`\``;

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "combined-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// A mail link that only records: `log` is shared with the adapter so the order reply -> mail is visible.
function fakeMail(log: string[], o: { failSend?: string; failAs?: { sent: "no" | "maybe"; code: string }; issues?: string[]; lint?: string[] } = {}) {
	const drafts = new Map<string, MailView>();
	let n = 0;
	const link: MailLink = {
		compose: async spec => {
			const id = `M${++n}`;
			drafts.set(id, { id, to: spec.to, subject: spec.subject, body: spec.body, attachments: (spec.attach ?? []).map(p => ({ name: p.split("/").pop()!, size: 2048 })) });
			log.push(`compose ${id}`);
			return { ok: true, id };
		},
		issues: () => o.issues ?? [],
		lint: () => o.lint ?? [],
		send: async (id, opts) => (log.push(`send ${id}${opts?.asIs ? " as-is" : ""}${opts?.retry ? " retry" : ""}`), o.failSend ? { ok: false, text: o.failSend, ...o.failAs } : { ok: true, text: "메일을 보냈어요" }),
		drop: id => void (drafts.delete(id), log.push(`drop ${id}`)),
		revise: async (id, change) => {
			const v = drafts.get(id)!;
			const next = `M${++n}`;
			drafts.set(next, { ...v, id: next, body: `${v.body}\n(${change})` });
			log.push(`revise ${id} -> ${next}`);
			return { ok: true, id: next };
		},
		edit: (id, text) => {
			drafts.get(id)!.body = text;
			return { ok: true };
		},
		view: id => {
			const v = drafts.get(id);
			return v && o.issues?.length ? { ...v, attachIssues: o.issues } : v;
		},
	};
	return link;
}

function setup(o: { failSend?: string; failAs?: { sent: "no" | "maybe"; code: string }; issues?: string[]; lint?: string[]; noMail?: boolean; failReply?: string; sub?: string; answer?: string } = {}) {
	const root = o.sub ? join(dir, o.sub) : dir;
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "config.json"), JSON.stringify({ enabled: true, sources: { youtube: source } }));
	const log: string[] = [];
	const adapter: CommentAdapter = {
		kind: "youtube",
		list: async () => ({ comments: [raw("c1")], cursor: "1" }),
		reply: async (_s, _c, text) => (log.push("reply"), o.failReply ? { ok: false, reason: o.failReply } : (void text, { ok: true, ref: "r1" })),
		posts: async () => [],
	};
	const events: Record<string, unknown>[] = [];
	const woke: string[] = [];
	const mail = o.noMail ? undefined : fakeMail(log, o);
	const clock = { now: NOW };
	const engine = createEngine({
		dir: root,
		now: () => clock.now,
		collector: "mac-a",
		adapters: { youtube: adapter },
		model: async () => ({ text: reply(o.answer ?? "고쳐 쓴 답글이에요.") }),
		broadcast: e => events.push(e),
		sent: (app, r) => woke.push(`${app}:${r.id}`),
		...(mail ? { mail } : {}),
	});
	const id = commentId("youtube", "c1");
	return { engine, log, events, woke, id, mail, clock, inbox: join(root, "inbox.jsonl") };
}
type T = ReturnType<typeof setup>;

async function withMail(t: T) {
	await t.engine.collect({ force: true });
	const s = await t.engine.addDraft(t.id, "문서는 메일로 보내 드릴게요", undefined, MAIL);
	if (!s.ok) throw new Error(s.reason);
	return s.draft;
}
// A pick names the version the card shows now (hub/reply-actions.ts records its approvalHash): a later change voids it for the CLI.
const pick = async (t: T, code: string, n: 1 | 2 | 3, ts = NOW + 5000, source = "web") => {
	const label = ["보내기", "고치기", "보내지 않기"][n - 1]!;
	const hash = await shownHash(t.engine, code);
	appendSealed(t.inbox, { ts: new Date(ts).toISOString(), kind: "message", source, text: `${n}) ${label}`, picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${code})`, n, label, ...(hash ? { hash } : {}) }] });
};

describe("the combined card", () => {
	test("shows the reply, then the mail with 받는이, 제목, 첨부 and body, in one approval block", async () => {
		const t = setup();
		const d = await withMail(t);
		expect(d).toMatchObject({ status: "pending", mail: "M1", clean: false });
		const c = t.engine.store.comments()[0]! as Comment;
		const text = commentAsk(source, c, d, "댓글 답글과 이어서 보낼 메일 초안을 만들었어요", t.engine.mailView(d));
		const block = text.slice(text.indexOf("> 대상:"));
		expect(block.indexOf("> 대상: 팬 댓글")).toBeLessThan(block.indexOf("> 함께 보낼 메일"));
		expect(block.indexOf("> 함께 보낼 메일")).toBeLessThan(block.indexOf("> 받는이: fan@example.com"));
		const card = parseDraftApproval(text);
		expect(card).toMatchObject({ toLabel: "대상", to: "팬 댓글", body: "문서는 메일로 보내 드릴게요", ref: d.code });
		expect(card?.mail).toMatchObject({ toLabel: "받는이", to: "fan@example.com", subject: "문서 보내드립니다", body: "안녕하세요.\n요청하신 문서를 보내드립니다.", attachments: [{ name: "brief.pdf", size: "2KB" }] });
		expect(card?.mail?.warning).toBeUndefined();
		expect(card?.mail?.ref).toBe("M1");   // the mail draft id its files are staged under: the card opens them at /api/drafts/M1/files/<n>
		// The split send of `comments.ts send --only` is on the card itself: 4) 답글만 보내기, 5) 메일만 보내기, 6) 직접 입력 after the three.
		expect(parseDecisions(text).blocks[0]!.options.map(o => o.label)).toEqual(["보내기", "고치기", "보내지 않기", "답글만 보내기", "메일만 보내기", "어떻게 보낼지 직접 입력", "답장 안 함"]);
	});

	test("a reply without a mail keeps the single-part block", async () => {
		const t = setup();
		await t.engine.collect({ force: true });
		const s = await t.engine.addDraft(t.id, "답글만");
		if (!s.ok) throw new Error(s.reason);
		const text = commentAsk(source, t.engine.store.comments()[0]!, s.draft);
		expect(parseDraftApproval(text)?.mail).toBeUndefined();
		expect(parseDecisions(text).blocks[0]!.options.map(o => o.label)).toEqual(["보내기", "고치기", "보내지 않기", "답장 안 함"]);
	});

	test("보내기 posts the reply and then sends the mail, once", async () => {
		const t = setup();
		const d = await withMail(t);
		await pick(t, d.code, 1);
		const out = await runComments(["send", d.code], t.engine, t.inbox);
		expect(out.code).toBe(0);
		expect(t.log).toEqual(["compose M1", "reply", "send M1"]);
		expect(t.engine.store.replies()[0]).toMatchObject({ state: "sent", mail: { state: "sent" } });
		expect((await runComments(["send", d.code], t.engine, t.inbox)).code).toBe(1);
		expect(t.log.filter(l => l === "send M1")).toHaveLength(1);
	});

	test("the send is refused without the owner's pick for this card: nothing is posted, nothing is sent", async () => {
		const t = setup();
		const d = await withMail(t);
		expect((await runComments(["send", d.code], t.engine, t.inbox)).code).toBe(1);
		await pick(t, "Dother00", 1);
		await pick(t, d.code, 1, NOW + 5000, "lane_message");
		await pick(t, d.code, 3);
		expect((await runComments(["send", d.code], t.engine, t.inbox)).code).toBe(1);
		// a 보내기 given on a card that did not show the mail yet does not approve it
		await pick(t, d.code, 1, NOW - 1000);
		expect((await runComments(["send", d.code], t.engine, t.inbox)).code).toBe(1);
		expect(t.log).toEqual(["compose M1"]);
	});

	test("a failed mail says so and leaves the reply posted; a failed reply sends no mail", async () => {
		const t = setup({ failSend: "SMTP 거부" });
		const d = await withMail(t);
		await pick(t, d.code, 1);
		const out = await runComments(["send", d.code], t.engine, t.inbox);
		expect(out.code).toBe(1);
		expect(out.lines[0]).toContain("SMTP 거부");
		expect(t.log).toEqual(["compose M1", "reply", "send M1"]);
		expect(t.engine.store.replies()[0]).toMatchObject({ state: "sent", mail: { state: "failed", text: "SMTP 거부" } });
		expect(t.engine.store.drafts()[0]!.status).toBe("sent");
		expect(t.events.at(-1)).toMatchObject({ kind: "comment_send", state: "sent", mail: "failed", mailReason: "SMTP 거부" });

		const f = setup({ failReply: "quota", sub: "b" });
		const d2 = await withMail(f);
		await pick(f, d2.code, 1);
		const out2 = await runComments(["send", d2.code], f.engine, f.inbox);
		expect(out2.code).toBe(1);
		expect(f.log).toEqual(["compose M1", "reply"]);
	});

	test("under the gateway the send prints the mail's own reason, and the queue's outcome carries it (CM-7)", async () => {
		const t = setup({ failSend: "SMTP 거부" });
		const d = await withMail(t);
		await pick(t, d.code, 1);
		process.env.DOTZ_GATEWAY_SEND = "1";
		try {
			const out = await runComments(["send", d.code], t.engine, t.inbox);
			expect(outcomeOf({ code: out.code, out: out.lines.join("\n") })).toMatchObject({ sent: "partial", rest: "maybe", mail: "SMTP 거부" });
		} finally {
			delete process.env.DOTZ_GATEWAY_SEND;
		}
	});

	test("a mail that surely did not go out (its login is gone) is told as not sent, so the queue can send that part again by itself", async () => {
		const t = setup({ failSend: "로그인이 풀렸어요", failAs: { sent: "no", code: "login_expired" } });
		const d = await withMail(t);
		await pick(t, d.code, 1);
		process.env.DOTZ_GATEWAY_SEND = "1";
		try {
			const out = await runComments(["send", d.code], t.engine, t.inbox);
			expect(outcomeOf({ code: out.code, out: out.lines.join("\n") })).toMatchObject({ sent: "partial", rest: "no", code: "login_expired" });
			expect(t.engine.store.replies()[0]!.mail).toEqual({ state: "failed", text: "로그인이 풀렸어요", sent: "no", code: "login_expired" });
		} finally {
			delete process.env.DOTZ_GATEWAY_SEND;
		}
	});

	test("a mail whose files disagree with its words is refused before the reply is posted; the card shows why and offers 이대로 보내기", async () => {
		const why = "본문에 문서 파일을 보낸다고 썼지만 첨부파일이 없어요";
		const t = setup({ issues: [why] });
		const d = await withMail(t);
		const text = commentAsk(source, t.engine.store.comments()[0]!, d, undefined, t.engine.mailView(d));
		expect(text).toContain(`-# ⚠️ 첨부 확인: ${why}`);
		expect(parseDraftApproval(text)?.attachIssues).toEqual([why]);
		expect(parseDecisions(text).blocks[0]!.options.map(o => o.label)).toEqual(["보내기", "고치기", "보내지 않기", "이대로 보내기", "답글만 보내기", "메일만 보내기", "어떻게 보낼지 직접 입력", "답장 안 함"]);

		await pick(t, d.code, 1);
		const refused = await runComments(["send", d.code], t.engine, t.inbox);
		expect(refused.code).toBe(1);
		expect(refused.lines[0]).toStartWith("첨부를 확인해 주세요:");
		expect(t.log).toEqual(["compose M1"]);   // no "reply": a posted reply would say the mail was sent
		expect(t.engine.store.drafts()[0]!.status).toBe("pending");
		// --as-is without the owner's 이대로 보내기 pick sends nothing either
		expect((await runComments(["send", d.code, "--as-is"], t.engine, t.inbox)).code).toBe(1);
		expect(t.log).toEqual(["compose M1"]);

		appendSealed(t.inbox, { ts: new Date(NOW + 6000).toISOString(), kind: "message", source: "web", text: "4) 이대로 보내기", picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${d.code})`, n: 4, label: "이대로 보내기", hash: await shownHash(t.engine, d.code) }] });
		const out = await runComments(["send", d.code, "--as-is"], t.engine, t.inbox);
		expect(out.code).toBe(0);
		expect(t.log).toEqual(["compose M1", "reply", "send M1 as-is"]);
	});

	test("a mail the send-time lint refuses is refused before the reply is posted, also with 이대로 보내기; 답글만 보내기 skips it", async () => {
		const t = setup({ lint: ["채워 넣지 않은 자리표시가 있어요"] });
		const d = await withMail(t);
		await pick(t, d.code, 1);
		const refused = await runComments(["send", d.code], t.engine, t.inbox);
		expect(refused.code).toBe(1);
		expect(refused.lines[0]).toStartWith(LINT_REFUSED);
		expect(t.log).toEqual(["compose M1"]);   // no "reply": a posted reply beside an unsent mail
		expect(t.engine.store.drafts()[0]!.status).toBe("pending");
		appendSealed(t.inbox, { ts: new Date(NOW + 6000).toISOString(), kind: "message", source: "web", text: "4) 이대로 보내기", picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${d.code})`, n: 4, label: "이대로 보내기", hash: await shownHash(t.engine, d.code) }] });
		expect((await runComments(["send", d.code, "--as-is"], t.engine, t.inbox)).code).toBe(1);
		expect(t.log).toEqual(["compose M1"]);
		const only = await runComments(["send", d.code, "--only", "reply"], t.engine, t.inbox);
		expect(only.code).toBe(0);
		expect(t.log).toEqual(["compose M1", "reply"]);
	});

	test("고치기 changes the mail alone (same card code), or the reply with its riding mail shown the words too (mail stays attached)", async () => {
		const t = setup();
		const d = await withMail(t);
		const m = await t.engine.revise(d.code, "제목에 곡 이름을 넣어 줘", "mail");
		if (!m.ok) throw new Error(m.reason);
		expect(m.draft).toMatchObject({ code: d.code, text: d.text, mail: "M2", status: "pending" });
		expect(t.log).toContain("revise M1 -> M2");
		expect(t.engine.mailView(m.draft)?.body).toContain("(제목에 곡 이름을 넣어 줘)");

		const r = await t.engine.revise(d.code, "더 짧게", "reply");
		if (!r.ok) throw new Error(r.reason);
		expect(r.draft.code).not.toBe(d.code);
		expect(r.draft).toMatchObject({ text: "고쳐 쓴 답글이에요.", mail: "M2", clean: false });
		expect(t.log).not.toContain("revise M2 -> M3");
		expect(t.engine.store.drafts().find(x => x.code === d.code)!.status).toBe("stale");

		const rMail = await t.engine.revise(r.draft.code, "메일 인사도 더 짧게", "reply");
		if (!rMail.ok) throw new Error(rMail.reason);
		expect(rMail.draft).toMatchObject({ text: "고쳐 쓴 답글이에요.", mail: "M3", clean: false });
		expect(t.log).toContain("revise M2 -> M3");

		const plain = setup({ sub: "b" });
		await plain.engine.collect({ force: true });
		const only = await plain.engine.addDraft(plain.id, "답글만");
		if (!only.ok) throw new Error(only.reason);
		expect(await plain.engine.revise(only.draft.code, "메일 고쳐", "mail")).toMatchObject({ ok: false });
	});

	test("the CLI revise takes --part and prints the combined card again", async () => {
		const t = setup();
		const d = await withMail(t);
		const out = await runComments(["revise", d.code, "--change", "인사말을 줄여 줘", "--part", "mail"], t.engine, t.inbox);
		expect(out.code).toBe(0);
		expect(parseDraftApproval(out.lines[0]!)?.mail?.body).toContain("(인사말을 줄여 줘)");
		expect((await runComments(["revise", d.code, "--change", "x", "--part", "both"], t.engine, t.inbox)).code).toBe(1);
	});

	test("a reply revise leaves a mail that is no longer pending behind: the card and the send are the reply alone", async () => {
		const t = setup();
		const d = await withMail(t);
		t.mail!.drop("M1");
		const out = await runComments(["revise", d.code, "--change", "더 짧게"], t.engine, t.inbox);
		expect(out.code).toBe(0);
		expect(parseDraftApproval(out.lines[0]!)?.mail).toBeUndefined();
		const next = t.engine.store.drafts().find(x => x.status === "pending")!;
		expect(next.mail).toBeUndefined();
		await pick(t, next.code, 1);
		expect((await runComments(["send", next.code], t.engine, t.inbox)).code).toBe(0);
		expect(t.log).toEqual(["compose M1", "drop M1", "reply"]);
	});

	test("a mail gone after the pick: mail and mailAt are stripped, plain 보내기 refuses a reply promising a mail, and 이대로 보내기 posts it", async () => {
		const t = setup();
		const d = await withMail(t);
		await pick(t, d.code, 1);
		t.mail!.drop("M1");
		t.clock.now = NOW + 9000;
		const out = await runComments(["send", d.code], t.engine, t.inbox);
		expect(out.code).toBe(1);
		// The pick named the version with the mail: refused `changed`, and both `mail` and `mailAt` leave the draft.
		expect(out.lines.join("\n")).toContain(reasonOf("changed").text);
		expect(t.log).toEqual(["compose M1", "drop M1"]);
		const stripped = t.engine.store.drafts().find(x => x.code === d.code)!;
		expect(stripped.mail).toBeUndefined();
		expect(stripped.mailAt).toBeUndefined();
		expect((await runComments(["send", d.code], t.engine, t.inbox)).code).toBe(1);
		expect(t.log).toEqual(["compose M1", "drop M1"]);
		// Plain 보내기 refuses because the reply promises a mail whose draft disappeared (mailCovered is false without mailAt).
		await pick(t, d.code, 1, NOW + 10000);
		const refusedNoMail = await runComments(["send", d.code], t.engine, t.inbox);
		expect(refusedNoMail.code).toBe(1);
		expect(t.log).toEqual(["compose M1", "drop M1"]);
		// 이대로 보내기 posts the reply alone.
		const hash = await shownHash(t.engine, d.code);
		appendSealed(t.inbox, { ts: new Date(NOW + 11000).toISOString(), kind: "message", source: "web", text: "4) 이대로 보내기", picks: [{ q: `이 답글 올릴까요? (${d.code})`, n: 4, label: "이대로 보내기", ...(hash ? { hash } : {}) }] });
		expect((await runComments(["send", d.code, "--as-is"], t.engine, t.inbox)).code).toBe(0);
		expect(t.log).toEqual(["compose M1", "drop M1", "reply"]);
	});

	test("C1: mail_claim_unsent with 답글만 이대로 보내기 (--only reply --as-is) posts reply only and never touches the riding mail", async () => {
		const t = setup();
		await t.engine.collect({ force: true });
		const s = await t.engine.addDraft(t.id, "메일로 보내드렸습니다!", undefined, MAIL);
		if (!s.ok) throw new Error(s.reason);
		const d = s.draft;
		const hash = await shownHash(t.engine, d.code);
		// Plain 답글만 보내기 is refused as mail_claim_unsent while the riding mail is unsent.
		appendSealed(t.inbox, { ts: new Date(NOW + 5000).toISOString(), kind: "message", source: "web", text: "4) 답글만 보내기", picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${d.code})`, n: 4, label: "답글만 보내기", ...(hash ? { hash } : {}) }] });
		const held = await runComments(["send", d.code, "--only", "reply"], t.engine, t.inbox);
		expect(held.code).toBe(1);
		expect(t.log).toEqual(["compose M1"]);
		// 답글만 이대로 보내기 (--only reply --as-is) bypasses mail_claim_unsent and posts reply ONLY (M1 is NEVER sent).
		appendSealed(t.inbox, { ts: new Date(NOW + 6000).toISOString(), kind: "message", source: "web", text: "4) 답글만 이대로 보내기", picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${d.code})`, n: 4, label: "답글만 이대로 보내기", ...(hash ? { hash } : {}) }] });
		const ok = await runComments(["send", d.code, "--only", "reply", "--as-is"], t.engine, t.inbox);
		expect(ok.code).toBe(0);
		expect(t.log).toEqual(["compose M1", "reply"]);
		expect(t.mail!.view("M1")).toBeDefined();
	});

	test("sending a draft already sent again leaves its record alone", async () => {
		const t = setup();
		const d = await withMail(t);
		await pick(t, d.code, 1);
		expect((await runComments(["send", d.code], t.engine, t.inbox)).code).toBe(0);
		t.mail!.drop("M1");
		expect((await runComments(["send", d.code], t.engine, t.inbox)).lines.join("\n")).not.toContain("메일 초안이 더 이상 없어요");
		expect(t.engine.store.drafts().find(x => x.code === d.code)!.mail).toBe("M1");
	});

	test("revise --no-mail keeps the reply alone and drops its mail; it does not go with --part mail", async () => {
		const t = setup();
		const d = await withMail(t);
		expect((await runComments(["revise", d.code, "--change", "메일은 빼고", "--part", "mail", "--no-mail"], t.engine, t.inbox)).code).toBe(1);
		expect(t.log).not.toContain("drop M1");
		const out = await runComments(["revise", d.code, "--change", "메일은 빼고", "--no-mail"], t.engine, t.inbox);
		expect(out.code).toBe(0);
		expect(parseDraftApproval(out.lines[0]!)?.mail).toBeUndefined();
		expect(t.engine.store.drafts().find(x => x.status === "pending")!.mail).toBeUndefined();
		expect(t.log).toContain("drop M1");
	});

	test("보내지 않기 drops the reply and the mail, and neither can be sent afterwards", async () => {
		const t = setup();
		const d = await withMail(t);
		expect((await runComments(["drop", d.code], t.engine, t.inbox)).code).toBe(0);
		expect(t.log).toContain("drop M1");
		expect(t.engine.store.drafts()[0]!.status).toBe("dropped");
		expect(t.engine.send(d.code, { by: "owner" })).toMatchObject({ ok: false });
		expect(t.log.filter(l => l.startsWith("send"))).toEqual([]);
	});

	test("mailGoneRefusal strips both mail and mailAt so mailCovered becomes false and plain send re-enforces promisesMail", async () => {
		const t = setup();
		const d = await withMail(t);
		t.mail!.drop("M1");
		const first = t.engine.send(d.code, { by: "owner" });
		expect(first).toMatchObject({ ok: false, reason: expect.stringContaining("메일 초안이 더 이상 없어요") });
		const after = t.engine.store.drafts().find(x => x.code === d.code)!;
		expect(after.mail).toBeUndefined();
		expect(after.mailAt).toBeUndefined();
		expect(t.engine.send(d.code, { by: "owner" })).toMatchObject({ ok: false, code: "attach_mismatch" });
		const forced = t.engine.send(d.code, { by: "owner", asIs: true });
		expect(forced.ok && (await forced.done).state).toBe("sent");
	});

	test("addDraft superseding a pending draft drops its old riding mail", async () => {
		const t = setup();
		const first = await withMail(t);
		const second = await t.engine.addDraft(t.id, "새 답글이에요");
		if (!second.ok) throw new Error(second.reason);
		expect(t.engine.store.drafts().find(x => x.code === first.code)!.status).toBe("stale");
		expect(t.log).toContain("drop M1");
	});
});

// After either part of the card changes, the reply is checked against the mail (no model call): a disagreement is a "확인:" line, never a refusal.
describe("the reply and its mail checked against each other", () => {
	const pairNotes = (t: T) => t.engine.store.drafts().find(x => x.status === "pending")!.notes.filter(n => PAIR_NOTE.test(n));
	const added = async (t: T, text: string, mail = MAIL) => {
		await t.engine.collect({ force: true });
		const s = await t.engine.addDraft(t.id, text, undefined, mail);
		if (!s.ok) throw new Error(s.reason);
		return s.draft;
	};

	test("a consistent pair has no pair-check note", async () => {
		const t = setup();
		await added(t, "fan@example.com 으로 brief.pdf 파일을 메일로 보내 드릴게요");
		expect(pairNotes(t)).toEqual([]);
	});

	test("a reply that says a file goes while the mail attaches none", async () => {
		const t = setup();
		const { attach: _attach, ...bare } = MAIL;
		const d = await added(t, "메일로 자료 첨부했어요", bare);
		expect(d.notes.filter(n => PAIR_NOTE.test(n))).toHaveLength(1);
		expect(d.clean).toBe(false);
		expect(t.engine.send(d.code, { by: "owner" }).ok).toBe(true);   // a line on the card, never a refusal
	});

	test("a reply that names another address than the mail's recipient", async () => {
		const t = setup();
		await added(t, "other@example.com 으로 문서 보내 드릴게요");
		expect(pairNotes(t)).toHaveLength(1);
	});

	test("a reply that names a file the mail does not attach", async () => {
		const t = setup();
		await added(t, "brief.pdf와 notes.hwp를 보내 드릴게요");
		expect(pairNotes(t)).toHaveLength(1);
	});

	test("a reply revised with --no-mail that still promises a mail; a later reply edit without the promise clears it", async () => {
		const t = setup({ answer: "메일로 보내드릴게요" });
		const d = await added(t, "문서는 메일로 보내 드릴게요");
		const r = await t.engine.revise(d.code, "짧게", "reply", true);
		if (!r.ok) throw new Error(r.reason);
		expect(r.draft.mail).toBeUndefined();
		expect(pairNotes(t)).toHaveLength(1);
		expect(t.engine.edit(r.draft.code, "댓글 고마워요")).toEqual({ ok: true });
		expect(pairNotes(t)).toEqual([]);
	});

	test("a mail-only change re-checks the card, and fixing the mail clears the note", async () => {
		const t = setup();
		const d = await added(t, "brief.pdf 보내 드릴게요");
		expect(pairNotes(t)).toEqual([]);
		const shown = t.mail!.view("M1")!;
		const files = shown.attachments;
		shown.attachments = [];
		expect(t.engine.edit(d.code, "안녕하세요.", "mail")).toEqual({ ok: true });
		expect(pairNotes(t)).toHaveLength(1);
		shown.attachments = files;
		expect(t.engine.edit(d.code, "안녕하세요!", "mail")).toEqual({ ok: true });
		expect(pairNotes(t)).toEqual([]);
	});

	test("a mail revise re-checks the card too", async () => {
		const t = setup();
		const d = await added(t, "other@example.com 으로 보내 드릴게요");
		const r = await t.engine.revise(d.code, "인사 추가", "mail");
		if (!r.ok) throw new Error(r.reason);
		expect(r.draft.notes.filter(n => PAIR_NOTE.test(n))).toHaveLength(1);
		expect(pairNotes(t)).toHaveLength(1);   // replaced, not piled up
	});
});

describe("the draft API", () => {
	const call = async (t: T, path: string, body: object) => {
		const web = createCommentsWeb({ engine: t.engine, broadcast: () => {} });
		const url = new URL(`http://x${path}`);
		const res = await web.route(new Request(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), url, url.pathname.split("/").filter(Boolean));
		return { status: res!.status, json: (await res!.json()) as any, web };
	};
	const path = (t: T, tail = "draft") => `/api/comments/comment/${encodeURIComponent(t.id)}/${tail}`;

	test("extra.mail becomes a mail draft on the same card and the thread view shows it", async () => {
		const t = setup();
		await t.engine.collect({ force: true });
		const ok = await call(t, path(t), { text: "문서는 메일로 보내 드릴게요", extra: { note: "문서 메일", mail: MAIL } });
		expect(ok.status).toBe(200);
		expect(t.engine.store.drafts()[0]).toMatchObject({ code: ok.json.code, mail: "M1", clean: false, notes: [expect.stringContaining("문서 메일")] });
		const view = t.engine.threadView("youtube", "p1")!;
		expect(view.drafts[0]!.mail).toEqual({ id: "M1", to: "fan@example.com", subject: "문서 보내드립니다", body: MAIL.body, attachments: [{ name: "brief.pdf", size: "2KB" }] });
	});

	test("a string extra stays a note; a bad mail or a missing mail link is refused", async () => {
		const t = setup();
		await t.engine.collect({ force: true });
		expect((await call(t, path(t), { text: "글", extra: "메일로 문서" })).status).toBe(200);
		expect(t.engine.store.drafts()[0]).toMatchObject({ notes: [expect.stringContaining("메일로 문서")] });
		expect(t.engine.store.drafts()[0]!.mail).toBeUndefined();
		expect((await call(t, path(t), { text: "글", extra: { mail: { ...MAIL, subject: "" } } })).status).toBe(400);
		expect((await call(t, path(t), { text: "글", extra: { mail: { ...MAIL, attach: "x" } } })).status).toBe(400);
		expect((await call(t, path(t), { text: "글", extra: { note: "메일 없음" } })).status).toBe(400);
		const none = setup({ noMail: true, sub: "b" });
		await none.engine.collect({ force: true });
		expect(await call(none, path(none), { text: "글", extra: { mail: MAIL } }).then(r => r.status)).toBe(409);
		expect(none.engine.store.drafts()).toHaveLength(0);
	});

	test("보내기 posts the reply, then sends the mail, and a revise takes a part", async () => {
		const t = setup();
		await t.engine.collect({ force: true });
		const made = await call(t, path(t), { text: "문서는 메일로 보내 드릴게요", extra: { mail: MAIL } });
		const code = made.json.code as string;
		expect((await t.engine.revise(code, "제목을 바꿔", "mail")).ok).toBe(true);
		expect(t.engine.send(code, { by: "owner" }).ok).toBe(true);
		await t.engine.idle();
		expect(t.log).toEqual(["compose M1", "revise M1 -> M2", "reply", "send M2"]);
		// the mail it carries is part of this card: no 이어서 할 일 rule wakes for a reply that brought its mail
		expect(t.woke).toEqual([]);
	});

	test("a reply without a mail still wakes the 이어서 할 일 rule", async () => {
		const t = setup();
		await t.engine.collect({ force: true });
		const s = await t.engine.addDraft(t.id, "답글만");
		if (!s.ok) throw new Error(s.reason);
		const r = t.engine.send(s.draft.code, { by: "owner" });
		expect(r.ok && (await r.done).state).toBe("sent");
		expect(t.woke).toHaveLength(1);
	});
});

describe("sending one part of the card (send --only)", () => {
	test("--only reply posts the reply and leaves the mail draft on its own, unsent", async () => {
		const t = setup();
		const d = await withMail(t);
		await pick(t, d.code, 1);
		const r = await runComments(["send", d.code, "--only", "reply"], t.engine, t.inbox);
		expect(r.code).toBe(0);
		expect(r.lines.join("\n")).toContain("mail-cli.ts ask --draft M1");
		expect(t.log).toEqual(["compose M1", "reply"]);
		expect(t.engine.store.drafts().find(x => x.code === d.code)!.status).toBe("sent");
	});

	test("--only mail refused for its files keeps the refusal's first words, the reply and the mail stay pending", async () => {
		const t = setup({ failSend: "첨부를 확인해 주세요: 본문에 쓴 파일이 안 붙었어요" });
		const d = await withMail(t);
		await pick(t, d.code, 1);
		const r = await runComments(["send", d.code, "--only", "mail"], t.engine, t.inbox);
		expect(r.code).toBe(1);
		expect(r.lines[0]).toStartWith("첨부를 확인해 주세요:");
		expect(t.engine.store.drafts()[0]).toMatchObject({ status: "pending", mail: "M1" });
	});

	test("--only mail sends the mail; the reply waits alone and its card no longer carries the mail", async () => {
		const t = setup();
		const d = await withMail(t);
		await pick(t, d.code, 1);
		const r = await runComments(["send", d.code, "--only", "mail"], t.engine, t.inbox);
		expect(r.code).toBe(0);
		expect(t.log).toEqual(["compose M1", "send M1"]);
		const after = t.engine.store.drafts().find(x => x.code === d.code)!;
		expect(after.status).toBe("pending");
		expect(after.mail).toBeUndefined();
		expect(r.lines.join("\n")).toContain("이 답글 올릴까요?");
	});

	test("a reply + mail send whose reply is confirmed only later (완료, or read back) still owes its mail: the card is not sent, and the mail alone goes out once", async () => {
		const t = setup({ failReply: "연결이 끊겼어요" });
		const d = await withMail(t);
		const r = t.engine.send(d.code, { by: "owner" });
		if (!r.ok) throw new Error(r.reason);
		expect((await r.done).state).toBe("unsure");
		expect(t.engine.markPosted(t.engine.store.replies()[0]!.id).ok).toBe(true);
		const posted = t.engine.store.drafts().find(x => x.code === d.code)!;
		expect([posted.status, t.engine.store.replies()[0]!.mail, mailOwed(t.engine, posted)]).toEqual(["sent", { state: "failed", text: MAIL_LEFT, sent: "no" }, true]);
		expect((await t.engine.sendMailOnly(d.code)).ok).toBe(true);
		expect([t.log, t.engine.store.replies()[0]!.mail?.state]).toEqual([["compose M1", "reply", "send M1"], "sent"]);
	});

	test("a reply recorded posted by a sender that stopped before its mail's outcome: on start the mail is told as unknown, never as sent", async () => {
		const t = setup({ failReply: "연결이 끊겼어요" });
		const d = await withMail(t);
		const r = t.engine.send(d.code, { by: "owner" });
		if (!r.ok) throw new Error(r.reason);
		const { reason: _r, code: _c, ...cut } = await r.done;
		t.engine.store.putReply({ ...cut, state: "sent" });
		t.engine.store.setDraftStatus(d.code, "sent");
		const told = t.events.length;
		t.engine.leaveUnsure();
		expect(t.events.length).toBe(told);
		expect([t.engine.store.replies()[0]!.mail, mailOwed(t.engine, t.engine.store.drafts().find(x => x.code === d.code)!)]).toEqual([{ state: "failed", text: MAIL_UNKNOWN, sent: "maybe" }, true]);
	});

	test("a posted reply whose mail failed: --only mail --retry sends just the mail, once, and never posts the reply again", async () => {
		const o: { failSend?: string } = { failSend: "SMTP 거부" };
		const t = setup(o);
		const d = await withMail(t);
		await pick(t, d.code, 1);
		expect((await runComments(["send", d.code], t.engine, t.inbox)).code).toBe(1);
		delete o.failSend;
		const again = ["send", d.code, "--only", "mail", "--retry"];
		expect((await runComments(again, t.engine, t.inbox)).code).toBe(1);
		await pick(t, d.code, 1, NOW + 6000);
		const r = await runComments(again, t.engine, t.inbox);
		expect(r.code).toBe(0);
		expect(t.log).toEqual(["compose M1", "reply", "send M1", "send M1 retry"]);
		expect(t.engine.store.replies()[0]).toMatchObject({ state: "sent", mail: { state: "sent" } });
		expect((await runComments(again, t.engine, t.inbox)).code).toBe(1);
		expect(t.log).toHaveLength(4);
	});

	test("a posted reply picked as 이대로 보내기 whose mail failed: the retry goes out as-is; a plain 보내기 pick keeps the attach check", async () => {
		const o: { failSend?: string } = { failSend: "SMTP 거부" };
		const t = setup({ ...o, issues: ["본문에 파일을 보낸다고 썼지만 첨부파일이 없어요"] });
		const d = await withMail(t);
		appendSealed(t.inbox, { ts: new Date(NOW + 6000).toISOString(), kind: "message", source: "web", text: "4) 이대로 보내기", picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${d.code})`, n: 4, label: "이대로 보내기", hash: await shownHash(t.engine, d.code) }] });
		expect((await runComments(["send", d.code, "--as-is"], t.engine, t.inbox)).code).toBe(1);
		appendSealed(t.inbox, { ts: new Date(NOW + 7000).toISOString(), kind: "message", source: "web", text: "4) 이대로 보내기", picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${d.code})`, n: 4, label: "이대로 보내기", hash: await shownHash(t.engine, d.code) }] });
		const r = await runComments(["send", d.code, "--only", "mail", "--retry"], t.engine, t.inbox);
		expect(r.code).toBe(1);
		expect(t.log).toEqual(["compose M1", "reply", "send M1 as-is", "send M1 as-is retry"]);
	});

	test("a posted reply picked as 메일만 이대로 보내기 sends only the mail with --as-is", async () => {
		const t = setup({ issues: ["본문에 파일을 보낸다고 썼지만 첨부파일이 없어요"] });
		const d = await withMail(t);
		appendSealed(t.inbox, { ts: new Date(NOW + 6000).toISOString(), kind: "message", source: "web", text: "메일만 이대로 보내기", picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${d.code})`, n: 0, label: "메일만 이대로 보내기", hash: await shownHash(t.engine, d.code) }] });
		const r = await runComments(["send", d.code, "--only", "mail", "--as-is"], t.engine, t.inbox);
		expect(r.code).toBe(0);
		expect(t.log).toEqual(["compose M1", "send M1 as-is"]);
	});

	test("a posted reply picked as plain 보내기 whose mail failed: the retry sends without as-is", async () => {
		const t = setup({ failSend: "SMTP 거부" });
		const d = await withMail(t);
		await pick(t, d.code, 1);
		expect((await runComments(["send", d.code], t.engine, t.inbox)).code).toBe(1);
		await pick(t, d.code, 1, NOW + 6000);
		expect((await runComments(["send", d.code, "--only", "mail", "--retry"], t.engine, t.inbox)).code).toBe(1);
		expect(t.log).toEqual(["compose M1", "reply", "send M1", "send M1 retry"]);
	});

	test("without the owner's pick nothing goes out, and --only takes reply or mail only", async () => {
		const t = setup();
		const d = await withMail(t);
		expect((await runComments(["send", d.code, "--only", "mail"], t.engine, t.inbox)).code).toBe(1);
		await pick(t, d.code, 3);
		expect((await runComments(["send", d.code, "--only", "reply"], t.engine, t.inbox)).code).toBe(1);
		expect((await runComments(["send", d.code, "--only", "both"], t.engine, t.inbox)).lines[0]).toBe("--only는 reply 또는 mail이에요");
		expect(t.log).toEqual(["compose M1"]);
	});

	test("retrying an unsure comment reply with --retry passes resend: true instead of looping on needs_resolve", async () => {
		const o: { failReply?: string } = { failReply: "연결이 끊겼어요" };
		const t = setup(o);
		await t.engine.collect({ force: true });
		const s = await t.engine.addDraft(t.id, "다시 시도할 답글");
		if (!s.ok) throw new Error(s.reason);
		const d = s.draft;
		await pick(t, d.code, 1);
		const first = await runComments(["send", d.code], t.engine, t.inbox);
		expect(first.code).toBe(1);
		expect(t.engine.store.replies()[0]?.state).toBe("unsure");
		delete o.failReply;
		process.env.DOTZ_GATEWAY_SEND = "1";
		try {
			expect((await runComments(["send", d.code, "--retry"], t.engine, t.inbox)).code).toBe(1);
			await pick(t, d.code, 1, NOW + 6000);
			const retried = await runComments(["send", d.code, "--retry"], t.engine, t.inbox);
			expect(retried.code).toBe(0);
			expect(outcomeOf({ code: retried.code, out: retried.lines.join("\n") })).toEqual({ sent: "yes" });
			expect(t.engine.store.replies()[0]?.state).toBe("sent");
		} finally {
			delete process.env.DOTZ_GATEWAY_SEND;
		}
	});

	test("send calls prepare (stageWanted) before mailRefusal and preserves file_pending instead of collapsing to attach_mismatch", async () => {
		const calls: string[] = [];
		let pending = true;
		const mail: MailLink = {
			compose: async spec => ({ ok: true, id: "M1" }),
			prepare: () => void calls.push("prepare"),
			issues: () => (calls.push("issues"), pending ? ["아직 못 붙인 파일: 문서A.pdf"] : []),
			pendingFiles: () => (pending ? ["문서A.pdf"] : []),
			send: async () => ({ ok: false, text: "첨부를 확인해 주세요: 아직 못 붙인 파일: 문서A.pdf", sent: "no", code: "file_pending" }),
			drop: () => undefined,
			revise: async id => ({ ok: true, id }),
			view: () => ({ id: "M1", to: "fan@example.com", subject: "자료", body: "보내드려요", attachments: [] }),
		};
		const t = setup();
		await t.engine.collect({ force: true });
		const engine = createEngine({ dir, now: () => NOW, collector: "mac-a", adapters: { youtube: { kind: "youtube", list: async () => ({ comments: [], cursor: "1" }), reply: async () => ({ ok: true, ref: "r1" }) } }, mail });
		const s = await engine.addDraft(t.id, "메일로 보내드릴게요", undefined, MAIL);
		if (!s.ok) throw new Error(s.reason);
		const d = s.draft;
		appendSealed(t.inbox, { ts: new Date(NOW + 5000).toISOString(), kind: "message", source: "web", text: "1) 보내기", picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${d.code})`, n: 1, label: "보내기", hash: await shownHash(engine, d.code) }] });
		process.env.DOTZ_GATEWAY_SEND = "1";
		try {
			const refused = await runComments(["send", d.code], engine, t.inbox);
			expect(refused.code).toBe(1);
			expect(calls).toEqual(["prepare", "issues"]);
			expect(outcomeOf({ code: refused.code, out: refused.lines.join("\n") })).toMatchObject({ sent: "no", code: "file_pending" });
			const mailOnly = await runComments(["send", d.code, "--only", "mail"], engine, t.inbox);
			expect(mailOnly.code).toBe(1);
			expect(outcomeOf({ code: mailOnly.code, out: mailOnly.lines.join("\n") })).toMatchObject({ sent: "no", code: "file_pending" });
			pending = false;
			calls.length = 0;
			const ok = engine.send(d.code, { by: "owner" });
			expect(ok.ok).toBe(true);
			expect(calls).toEqual(["prepare", "issues"]);
		} finally {
			delete process.env.DOTZ_GATEWAY_SEND;
		}
	});

	test("resendPostedMail and sendMailOnly return typed sent/code on refusals and exceptions", async () => {
		const t = setup();
		const d = await withMail(t);
		expect(await t.engine.sendMailOnly("NOPE")).toMatchObject({ ok: false, sent: "no", code: "gone" });

		t.engine.store.putDraft({ ...t.engine.store.drafts().find(x => x.code === d.code)!, status: "sent", mail: undefined });
		expect(await t.engine.sendMailOnly(d.code)).toMatchObject({ ok: false, sent: "no", code: "mail_gone" });

		const throwMail: MailLink = {
			compose: async () => ({ ok: true, id: "MT1" }),
			send: async () => { throw new Error("smtp socket dropped"); },
			drop: () => undefined,
			revise: async id => ({ ok: true, id }),
			view: () => ({ id: "MT1", to: "fan@example.com", subject: "자료", body: "보내드려요", attachments: [] }),
		};
		const dir2 = mkdtempSync(join(tmpdir(), "combined-throw-"));
		try {
			writeFileSync(join(dir2, "config.json"), JSON.stringify({ enabled: true, sources: { youtube: source } }));
			const e2 = createEngine({ dir: dir2, now: () => NOW, collector: "mac-a", adapters: { youtube: { kind: "youtube", list: async () => ({ comments: [raw("c1")], cursor: "1" }), reply: async () => ({ ok: true, ref: "r1" }) } }, mail: throwMail });
			await e2.collect({ force: true });
			const added = await e2.addDraft(commentId("youtube", "c1"), "메일 드려요", undefined, MAIL);
			if (!added.ok) throw new Error(added.reason);
			expect(await e2.sendMailOnly(added.draft.code)).toMatchObject({ ok: false, sent: "maybe", code: "unknown" });

			e2.store.putReply({ id: "send:" + commentId("youtube", "c1"), commentId: commentId("youtube", "c1"), source: "youtube", thread: "p1", text: "메일 드려요", state: "sent", at: NOW, draft: added.draft.code, via: "owner", collector: "mac-a", mail: { state: "failed", text: "SMTP 오류", sent: "no" } });
			e2.store.setDraftStatus(added.draft.code, "sent");
			expect(await e2.sendMailOnly(added.draft.code)).toMatchObject({ ok: false, sent: "maybe", code: "unknown" });
		} finally {
			rmSync(dir2, { recursive: true, force: true });
		}
	});

	test("mailLintRefusal and CLI comments send preserve lint codes and route sent+send-as-is to sendMailOnly({ asIs: true })", async () => {
		process.env.DOTZ_GATEWAY_SEND = "1";
		try {
			for (const [idx, [lintMsg, expectedCode]] of ([
				["메일 계정이 여러 개예요 (account_needed)", "account_needed"],
				["'stranger@example.org' is not the sender, reply-to or a cc of the original", "recipient_not_on_mail"],
				["the text contains a placeholder", "placeholder"],
			] as const).entries()) {
				const t = setup({ sub: `lint-${idx}`, lint: [lintMsg] });
				const d = await withMail(t);
				await pick(t, d.code, 1);
				const res = await runComments(["send", d.code], t.engine, t.inbox);
				expect(res.code).toBe(1);
				expect(outcomeOf({ code: res.code, out: res.lines.join("\n") })).toMatchObject({ sent: "no", code: expectedCode });
			}
		} finally {
			delete process.env.DOTZ_GATEWAY_SEND;
		}

		// When reply already sent + mail left owed, picking 4) 이대로 보내기 on CLI routes through sendMailOnly({ asIs: true })
		const opts: Parameters<typeof setup>[0] = { failSend: "SMTP 거부", sub: "as-is-cli", issues: ["본문에 파일을 보낸다고 썼지만 첨부파일이 없어요"] };
		const t = setup(opts);
		const d = await withMail(t);
		const h1 = await shownHash(t.engine, d.code);
		appendSealed(t.inbox, { ts: new Date(NOW + 5000).toISOString(), kind: "message", source: "web", text: "4) 이대로 보내기", picks: [{ q: `이 답글을 올리고 메일도 보낼까요? (${d.code})`, n: 4, label: "이대로 보내기", ...(h1 ? { hash: h1 } : {}) }] });
		expect((await runComments(["send", d.code, "--as-is"], t.engine, t.inbox)).code).toBe(1);
		delete opts.failSend;
		const h2 = await shownHash(t.engine, d.code);
		appendSealed(t.inbox, { ts: new Date(NOW + 9000).toISOString(), kind: "message", source: "web", text: "4) 이대로 보내기", picks: [{ q: `보내지 못한 메일만 보낼까요? (${d.code})`, n: 4, label: "이대로 보내기", ...(h2 ? { hash: h2 } : {}) }] });
		const asIsRetry = await runComments(["send", d.code], t.engine, t.inbox);
		expect(asIsRetry.code).toBe(0);
		expect(t.log).toEqual(["compose M1", "reply", "send M1 as-is", "send M1 as-is"]);
	});
});
