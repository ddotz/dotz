// The mail and webmail adapter on a temp data dir (design 1.8): the store's statuses as the one view, and every action over the real flow.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addDraft, answerDraftById, getDraft, setStatus, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import type { Runner } from "../features/reply-drafts/lib/tone.ts";
import { localSentMatch, mailAdapter, proveZeleMail } from "./reply-mail.ts";

const dir = mkdtempSync(join(tmpdir(), "reply-mail-"));
const before = process.env.DOTZ_DIR;
process.env.DOTZ_DIR = dir;
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
	if (before === undefined) delete process.env.DOTZ_DIR;
	else process.env.DOTZ_DIR = before;
});
beforeEach(() => {
	rmSync(join(dir, "custom"), { recursive: true, force: true });
	mkdirSync(join(dir, "custom", "reply-drafts"), { recursive: true });
	writeFileSync(join(dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true }));
});

const rec = (o: Partial<DraftRec> = {}): DraftRec =>
	({ id: "RMAILAA", kind: "mail", app: "mail", source: "zele", account: "me@example.net", mailId: "m1", ref: "k1", to: "kim@example.com", subject: "Re: 문의", body: "확인해 보고 말씀드릴게요.", status: "pending", created: new Date(Date.now() - 60_000).toISOString(), changes: [], questions: [], item: { kind: "mail", text: "문의드립니다", from: "Kim <kim@example.com>", subject: "문의" }, ...o }) as unknown as DraftRec;
const reply = (body: string, lesson = "") => `\`\`\`json\n${JSON.stringify({ action: "draft", reason: "r", to: "kim@example.com", subject: "Re: 문의", body, questions: [], lesson })}\n\`\`\``;

test("get and list read the store's statuses as the one view; a ref of another kind is not this adapter's", async () => {
	const a = mailAdapter();
	addDraft(rec());
	addDraft(rec({ id: "RMAILBB", ref: "k2", source: "webmail:corp", status: "answered" }));
	expect(await a.get("RMAILAA")).toMatchObject({ item: "mail:k1", kind: "mail", conv: "mail:k1", draft: { state: "pending", text: "확인해 보고 말씀드릴게요." }, can: { send: true, restore: false } });
	expect(await a.get("RMAILBB")).toMatchObject({ kind: "webmail", draft: { state: "closed" } });
	expect((await a.list()).map(v => v.ref)).toEqual(["RMAILAA"]);
	expect(await a.get("Dabcdef")).toBeUndefined();
	expect(a.target("RMAILAA")).toEqual({ kind: "mail", lane: "mail:zele:me@example.net" });
	expect(a.target("RMAILBB")).toEqual({ kind: "mail", lane: "mail:corp" });
});

test("revise stores a new draft that names the one it replaced and returns the lesson without recording it", async () => {
	addDraft(rec());
	const a = mailAdapter(() => ({ call: async () => reply("목요일까지 보내드릴게요.", "마감은 넉넉히 잡아서 쓴다") }));
	const r = await a.revise("RMAILAA", "마감을 목요일로");
	expect(r).toMatchObject({ ok: true, replaces: "RMAILAA", lesson: { words: "마감을 목요일로", keys: { channel: { app: "mail" } } } });
	const next = r.ok ? await a.get(r.ref) : undefined;
	expect(next?.draft).toMatchObject({ state: "pending", text: "목요일까지 보내드릴게요.", replaces: { ref: "RMAILAA", text: "확인해 보고 말씀드릴게요." } });
	expect(getDraft("RMAILAA")?.status).toBe("stale");
	expect(await Bun.file(join(dir, "custom", "reply-drafts", "tone", "mail.md")).exists()).toBe(false);
});

test("edit stores the owner's text as written; drop then restore; markSent; prove says sent only for a sent or answered draft", async () => {
	const a = mailAdapter(() => ({ run: async () => ({ code: 0, stdout: "", stderr: "" }) }));
	addDraft(rec());
	expect(await a.edit("RMAILAA", "제가 쓴 그대로예요 :)")).toEqual({ ok: true });
	expect((await a.get("RMAILAA"))!.draft).toMatchObject({ text: "제가 쓴 그대로예요 :)", edited: true });
	expect(await a.prove!("RMAILAA")).toBe("unknown");
	expect(await a.drop("RMAILAA")).toEqual({ ok: true });
	expect((await a.get("RMAILAA"))!.draft.state).toBe("dropped");
	expect(await a.restore("RMAILAA")).toEqual({ ok: true });
	expect(await a.markSent("RMAILAA")).toEqual({ ok: true });
	expect(await a.prove!("RMAILAA")).toBe("sent");
	addDraft(rec({ id: "RMAILCC" }));
	setStatus("RMAILCC", "answered");
	expect(await a.prove!("RMAILCC")).toBe("sent");
});

describe("restore reads the mail's thread through the runner it was given", () => {
	const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toUTCString();
	const block = (from: string, ago: number) => `From: ${from}\nTo: someone@example.org\nDate: ${minutesAgo(ago)}\n\n본문\n`;
	const thread = (...blocks: string[]) => `Thread: 문의\n${blocks.join("────────────\n")}`;
	const dropped = async (stdout: string) => {
		const reads: string[][] = [];
		const run: Runner = async argv => {
			if (argv[1] === "whoami") return { code: 0, stdout: "me@example.net\n", stderr: "" };
			if (argv[2] === "read") reads.push(argv);
			return { code: 0, stdout, stderr: "" };
		};
		addDraft(rec({ created: new Date(Date.now() - 60 * 60_000).toISOString() }));
		const a = mailAdapter(() => ({ run }));
		expect(await a.drop("RMAILAA")).toEqual({ ok: true });
		return { a, reads };
	};

	test("a mail nobody answered since: its thread is read for the draft's own account and the draft comes back", async () => {
		const { a, reads } = await dropped(thread(block("Kim <kim@example.com>", 120)));
		expect(await a.restore("RMAILAA")).toEqual({ ok: true });
		expect(reads).toEqual([["zele", "mail", "read", "m1", "--account", "me@example.net"]]);
		expect(getDraft("RMAILAA")?.status).toBe("pending");
	});

	test("the owner answered the mail outside dotz: the draft stays dropped and the refusal is the stale one", async () => {
		const { a } = await dropped(thread(block("Kim <kim@example.com>", 120), block("Me <me@example.net>", 30)));
		expect(await a.restore("RMAILAA")).toMatchObject({ ok: false, reason: { code: "stale" } });
		expect(getDraft("RMAILAA")?.status).toBe("dropped");
	});
});

test("repair adds Re: to a subject without it and leaves a login to the owner; the card question names the ref", async () => {
	const a = mailAdapter();
	addDraft(rec({ subject: "문의" }));
	expect(await a.repair!("RMAILAA", "subject_re")).toBe("fixed");
	expect(getDraft("RMAILAA")?.subject).toBe("Re: 문의");
	expect(await a.repair!("RMAILAA", "login_expired")).toBe("needs_owner");
	expect(a.question("RMAILAA")).toBe("이 답장 보낼까요? (RMAILAA)");
	expect(await a.ask("RMAILAA")).toContain("(RMAILAA)");
});

test("a reply that kept no text of the mail it answers quotes that mail from the mail record, as a comment quotes its comment", async () => {
	// The reply the owner writes under an open mail (hub/mail-manual.ts) stores the sender and no text of the mail.
	const mails: Record<string, { from: string; subject: string; summary?: string; preview?: string }> = { k1: { from: "Kim <kim@example.com>", subject: "문의", summary: "자료 요청", preview: "자료 금요일까지 되나요?" } };
	const a = mailAdapter(undefined, key => mails[key]);
	addDraft(rec({ item: { kind: "mail", from: "Kim <kim@example.com>", text: "" } as DraftRec["item"] }));
	expect((await a.get("RMAILAA"))!.original).toEqual({ who: "Kim <kim@example.com>", text: "자료 금요일까지 되나요?", subject: "문의" });
	// A draft that carries the mail's text keeps it; a mail without a preview falls back to its summary, then its subject.
	addDraft(rec({ id: "RMAILBB", ref: "k2" }));
	expect((await a.get("RMAILBB"))!.original).toEqual({ who: "Kim <kim@example.com>", text: "문의드립니다", subject: "문의" });
	mails.k3 = { from: "Lee <lee@example.com>", subject: "일정" };
	addDraft(rec({ id: "RMAILCC", ref: "k3", item: { kind: "mail", from: "", text: "" } as DraftRec["item"] }));
	expect((await a.get("RMAILCC"))!.original).toEqual({ who: "Lee <lee@example.com>", text: "일정", subject: "일정" });
});

test("H1: prove checks mailOf reply state and injected sent-folder lookup (proveZeleMail) with tight recipient/subject/time match", async () => {
	const created = "2026-12-06T10:00:00.000Z";
	const now = Date.parse("2026-12-06T10:05:00.000Z");
	const d = rec({ id: "RPROVE1", ref: "k-replied", mailId: "T99", to: "Kim <kim@example.com>", subject: "Re: 자료 요청", created });
	addDraft(d);
	// mailOf says mail is already replied -> proved sent without calling proveSent
	let called = 0;
	const a1 = mailAdapter(undefined, key => (key === "k-replied" ? { reply: "replied" } : undefined), undefined, async () => (called++, "unknown"));
	expect(await a1.prove!("RPROVE1")).toBe("sent");
	expect(called).toBe(0);

	// proveZeleMail matches sent item after created (same thread or normalized subject), rejects older or mismatched items
	const queries: string[] = [];
	expect(await proveZeleMail(d, async q => (queries.push(q), [{ id: "T99", subject: "자료 요청", date: "2026-12-06T10:01:00.000Z" }]), now)).toBe("sent");
	expect(queries[0]).toContain("in:sent to:kim@example.com");
	expect(await proveZeleMail(d, async () => [{ id: "T99", subject: "자료 요청", date: "2026-12-06T09:50:00.000Z" }], now)).toBe("unknown");
	expect(await proveZeleMail({ ...d, compose: true }, async () => [{ id: "X1", subject: "다른 제목", date: "2026-12-06T10:02:00.000Z" }], now)).toBe("unknown");
	expect(await proveZeleMail({ ...d, compose: true }, async () => [{ id: "X1", subject: "Re: 자료 요청", date: "just now" }], now)).toBe("sent");
	expect(await proveZeleMail({ ...d, source: "webmail:naver" }, async () => [{ id: "T99", subject: "자료 요청", date: "just now" }], now)).toBe("unknown");

	// Injected proveSent swallows errors safely, marks pending draft answered/external by default, and marks unsure draft sent
	addDraft(rec({ id: "RPROVE2", ref: "k-open", mailId: "T100", to: "Kim <kim@example.com>", subject: "Re: 자료 요청", created }));
	const a2 = mailAdapter(undefined, () => undefined, undefined, async () => { throw new Error("zele blocked"); });
	expect(await a2.prove!("RPROVE2")).toBe("unknown");
	expect(getDraft("RPROVE2")?.status).toBe("pending");
	const a3 = mailAdapter(undefined, () => undefined, undefined, async () => ({ state: "sent", at: now }));
	expect(await a3.prove!("RPROVE2")).toBe("sent");
	expect(getDraft("RPROVE2")).toMatchObject({ status: "answered", closedHow: "external" });
	addDraft(rec({ id: "RPROVE3", ref: "k-unsure", mailId: "T101", to: "Kim <kim@example.com>", subject: "Re: 자료 요청", created }));
	expect(await a3.prove!("RPROVE3", { unsure: true })).toBe("sent");
	expect(getDraft("RPROVE3")?.status).toBe("sent");
});

test("list and get include today's externally answered mail drafts as closed with sent.how external, and localSentMatch closes open pending draft on prove", async () => {
	const a = mailAdapter();
	const nowIso = new Date(Date.now()).toISOString();
	const yesterdayIso = new Date(Date.now() - 2 * 86_400_000).toISOString();
	addDraft(rec({ id: "REXTTODAY", ref: "k-ext-1", compose: true, status: "pending", created: nowIso }));
	addDraft(rec({ id: "REXTYEST", ref: "k-ext-2", compose: true, status: "pending", created: yesterdayIso }));
	addDraft(rec({ id: "RFUPONLY", ref: "k-fup-1", status: "pending", created: nowIso }));
	answerDraftById("REXTTODAY", { at: nowIso, how: "external" });
	answerDraftById("REXTYEST", { at: yesterdayIso, how: "external" });
	setStatus("RFUPONLY", "answered"); // e.g. unansweredWatch recipient replied (no closedHow: "external")

	expect(await a.get("REXTTODAY")).toMatchObject({ draft: { state: "closed" }, sent: { at: Date.parse(nowIso), how: "external" } });
	expect(await a.get("RFUPONLY")).toMatchObject({ draft: { state: "closed" } });
	expect((await a.get("RFUPONLY"))?.sent).toBeUndefined();
	expect((await a.list()).map(v => v.ref)).toEqual(["REXTTODAY"]);

	// localSentMatch skips unsent compose placeholders and matches real outgoing record
	const created = "2026-12-06T10:00:00.000Z";
	const openRec = rec({ id: "RLOCAL1", ref: "compose-rlocal1", compose: true, to: "Kim <kim@example.com>", subject: "자료 보내드립니다", created });
	expect(localSentMatch(openRec, [
		{ key: "zele-compose-rlocal1", source: "zele", id: "compose-RLOCAL1", subject: "자료 보내드립니다", from: "", to: "kim@example.com", at: "2026-12-06T10:02:00.000Z", dir: "out", suggest: { kind: "reply-draft", label: "메일 초안", ref: "RLOCAL1", state: "draft" } },
	])).toBeUndefined();
	expect(localSentMatch(openRec, [
		{ key: "zele-out99", source: "zele", id: "out99", subject: "Re: 자료 보내드립니다", from: "me@example.net", to: "kim@example.com", at: "2026-12-06T10:05:00.000Z", dir: "out" },
	])).toEqual({ at: Date.parse("2026-12-06T10:05:00.000Z") });
});
