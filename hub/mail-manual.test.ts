import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerDrafts, draftViews, getDraft, listDrafts, paths } from "../features/reply-drafts/lib/store.ts";
import { setupEnv } from "../features/reply-drafts/test/helpers.ts";
import { mailDraftHandled } from "./draft-handled.ts";
import { mailByKey, recordMail, setMailFyi, setMailReply } from "./mail.ts";
import { manualDraft, replyDraft, setManualReplyHook } from "./mail-manual.ts";
import { resetOwnAddresses, setOwnAddresses } from "./mail-state.ts";

const env = setupEnv();
afterAll(env.cleanup);
beforeEach(() => {
	rmSync(join(env.dir, "custom"), { recursive: true, force: true });
	rmSync(join(env.dir, "reply-drafts.json"), { force: true });
	rmSync(join(env.dir, "mail-conversations.json"), { force: true });
	resetOwnAddresses();
	setManualReplyHook(undefined);
});

describe("직접 쓴 메일 초안의 길이", () => {
	test("a body of 20,001 characters is refused and no draft is made", () => {
		const r = manualDraft({ body: "가".repeat(20_001), to: "kim@example.com" });
		expect(r).toEqual({ ok: false, error: "내용이 너무 길어요. 20,000자까지 쓸 수 있어요", code: 400 });
		expect(listDrafts().length).toBe(0);
	});
	test("a to of 501 characters and a cc of 501 characters are refused", () => {
		const long = `${"a".repeat(489)}@example.com`;
		expect(long.length).toBe(501);
		expect(manualDraft({ body: "안녕하세요", to: long })).toEqual({ ok: false, error: "받는 사람이 너무 많아요. 500자까지 적을 수 있어요", code: 400 });
		expect(manualDraft({ body: "안녕하세요", to: "kim@example.com", cc: long })).toEqual({ ok: false, error: "참조가 너무 길어요. 500자까지 적을 수 있어요", code: 400 });
		expect(listDrafts().length).toBe(0);
	});
	test("exactly 20,000 and 500 characters are kept whole", () => {
		const to = `${"a".repeat(488)}@example.com`;
		expect(to.length).toBe(500);
		const r = manualDraft({ body: "가".repeat(20_000), to });
		expect(r.ok).toBe(true);
		if (r.ok) {
			expect(r.rec.body.length).toBe(20_000);
			expect(r.rec.to).toBe(to);
		}
	});
});

describe("manualDraft & replyDraft validation, self/cc arrays, attach capability, and hooks", () => {
	test("new compose sets item.self, ownerRecipients, subjectEdited, comma-parsed cc, validates self/invalid, and fires onReply", () => {
		setOwnAddresses("config", ["al.ice@gmail.com"]);
		expect(manualDraft({ body: "안녕", to: "alice+work@googlemail.com" })).toMatchObject({ ok: false, code: 400 });
		expect(manualDraft({ body: "안녕", to: "not-an-email" })).toMatchObject({ ok: false, code: 400 });

		const notified: string[] = [];
		const r = manualDraft({ body: "새 메일입니다", to: "kim@example.com", cc: "Lee <lee@example.com>, park@example.com", subject: "직접 제목", onReply: ref => notified.push(ref) });
		expect(r.ok).toBe(true);
		if (r.ok) {
			expect(r.rec.ownerRecipients).toBe(true);
			expect(r.rec.subjectEdited).toBe(true);
			expect(r.rec.cc).toEqual(["lee@example.com", "park@example.com"]);
			expect(r.rec.item.self).toContain("alice@gmail.com");
			expect(notified).toEqual([r.rec.id]);
		}
	});

	test("manual reply stores string[] item.to/cc, enforces canManualAttach for webmail, and replyDraft checks sendHold/forget/notify", () => {
		mkdirSync(join(env.dir, "custom", "webmail", "corp"), { recursive: true });
		writeFileSync(join(env.dir, "custom", "webmail", "corp", "spec.json"), "{}");
		writeFileSync(join(env.dir, "custom", "apps.json"), JSON.stringify({ "mail-corp": { app: "mail", filter: { source: "webmail:corp" } } }));
		const fPath = join(env.dir, "attach.txt");
		writeFileSync(fPath, "hello");
		recordMail({ key: "corp-1", source: "webmail:corp", id: "1", subject: "문의", from: "Kim <kim@example.com>", to: "me@example.net, Lee <lee@example.com>", cc: "Park <park@example.com>", at: "2031-01-01T00:00:00Z" });
		expect(manualDraft({ replyTo: "corp-1", body: "파일 보냅니다", to: "kim@example.com", app: "mail-corp", files: [{ path: fPath }] })).toMatchObject({ ok: false, code: 409 });

		recordMail({ key: "zele-1", source: "zele", id: "z1", subject: "일정", from: "Kim <kim@example.com>", to: "me@example.net, Lee <lee@example.com>", cc: "Park <park@example.com>", account: "me@example.net", at: "2031-01-01T00:00:00Z" });
		const first = manualDraft({ replyTo: "zele-1", body: "확인했습니다", to: "kim@example.com", cc: "lee@example.com, park@example.com" });
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.rec.ownerRecipients).toBeUndefined();
		expect(first.rec.item.to).toEqual(["me@example.net", "lee@example.com"]);
		expect(first.rec.item.cc).toEqual(["park@example.com"]);
		expect(first.rec.item.self).toContain("me@example.net");

		const forgotten: string[] = [];
		const hooked: string[] = [];
		setManualReplyHook({ held: () => "already_sending", revising: () => false, forget: id => forgotten.push(id), notify: ref => hooked.push(ref) });
		expect(replyDraft("zele-1", { body: "재수정" })).toMatchObject({ ok: false, code: 409 });

		setManualReplyHook({ held: () => undefined, revising: () => false, forget: id => forgotten.push(id), notify: ref => hooked.push(ref) });
		const updated = replyDraft("zele-1", { body: "수정 본문", cc: "park@example.com, extra@example.com", subject: "다른 제목" });
		expect(updated.ok).toBe(true);
		if (updated.ok) {
			expect(updated.rec.cc).toEqual(["park@example.com", "extra@example.com"]);
			expect(updated.rec.subjectEdited).toBe(true);
			expect(forgotten).toEqual([first.rec.id]);
			expect(hooked).toEqual([first.rec.id]);
		}
	});

	test("replyDraft on an already fyi or replied mail creates a manual draft that stays unhandled until closed later", () => {
		recordMail({ key: "corp-fyi", source: "webmail:corp", id: "101", subject: "안내", from: "Kim <kim@example.com>", to: "me@example.net", at: "2026-01-01T00:00:00.000Z" });
		setMailFyi("corp-fyi", true);
		expect(mailByKey("corp-fyi")?.reply).toBe("fyi");

		const fyiDraft = replyDraft("corp-fyi", { body: "추가로 회신드립니다." });
		expect(fyiDraft.ok).toBe(true);
		if (!fyiDraft.ok) return;
		expect(fyiDraft.rec.manual).toBe(true);
		expect(mailDraftHandled(fyiDraft.rec.id, { drafts: draftViews, record: mailByKey })).toBe(false);

		recordMail({ key: "corp-rep", source: "webmail:corp", id: "102", subject: "문의", from: "Kim <kim@example.com>", to: "me@example.net", at: "2026-01-01T00:00:00.000Z" });
		setMailReply("corp-rep", "sent", "2026-01-01T01:00:00.000Z");
		expect(mailByKey("corp-rep")?.reply).toBe("replied");

		const repDraft = replyDraft("corp-rep", { body: "보충 답변드립니다." });
		expect(repDraft.ok).toBe(true);
		if (!repDraft.ok) return;
		expect(repDraft.rec.manual).toBe(true);
		expect(mailDraftHandled(repDraft.rec.id, { drafts: draftViews, record: mailByKey })).toBe(false);

		// A stale sentAt (before the manual draft) or empty at does not close the manual draft.
		expect(answerDrafts("corp-rep", { at: "2026-01-01T01:00:00.000Z", how: "external" })).toEqual([]);
		expect(answerDrafts("corp-rep", { at: "", how: "external" })).toEqual([]);
		expect(getDraft(repDraft.rec.id)?.status).toBe("pending");

		// An external reply AFTER the manual draft was created closes it.
		const future = new Date(Date.parse(repDraft.rec.created) + 60_000).toISOString();
		expect(answerDrafts("corp-rep", { at: future, how: "external" })).toEqual([repDraft.rec.id]);
		expect(getDraft(repDraft.rec.id)?.status).toBe("answered");
		expect(mailDraftHandled(repDraft.rec.id, { drafts: draftViews, record: mailByKey })).toBe(true);
	});
});
