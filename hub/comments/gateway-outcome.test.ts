import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import { routeApps } from "../routes-apps.ts";
import { addDraft, newId, setStatus } from "../../features/reply-drafts/lib/store.ts";
import { commentKeptMails, commentSendOutcome, notifyExternalRidingMail, onCommentMailOwed } from "./gateway.ts";
import { commentsDir, createStore } from "./store.ts";

const draftCode = `DGW${Date.now().toString(36).slice(-4).toUpperCase()}`;
const commentKey = `cm:youtube:${draftCode}`;
const mailId = newId();
const sentMailId = newId();
const extMailId = newId();

afterAll(() => {
	const store = createStore(commentsDir(DATA_DIR));
	store.saveConfig({ enabled: false, sources: {} });
	store.removeReply(`send:${commentKey}`);
	store.removeReply(`send:cm:youtube:sent-today`);
	store.removeReply(`send:cm:youtube:login-fail`);
	store.setDraftStatus(draftCode, "dropped");
	store.setDraftStatus("DLOGIN1", "dropped");
	store.setDraftStatus("DEXTMAIL1", "dropped");
	setStatus(mailId, "dropped");
	setStatus(sentMailId, "dropped");
	setStatus(extMailId, "dropped");
	onCommentMailOwed(() => {});
	rmSync(join(DATA_DIR, "custom", "sns"), { recursive: true, force: true });
});

test("commentSendOutcome uses imported mailOwed(engine, draft) and does not invoke owedHook or report sent while riding mail is failed and pending", () => {
	const owedCalls: string[] = [];
	onCommentMailOwed(id => owedCalls.push(id));
	addDraft({ id: mailId, kind: "mail", app: "mail", source: "zele", mailId: `compose-${mailId}`, ref: `compose-${mailId.toLowerCase()}`, compose: true, to: "fan@example.com", subject: "자료", body: "보내드립니다", status: "pending", created: new Date().toISOString(), changes: [], questions: [], item: { kind: "mail", app: "mail", from: "fan@example.com", text: "자료" } } as never);
	const store = createStore(commentsDir(DATA_DIR));
	store.putDraft({ code: draftCode, commentId: commentKey, source: "youtube", thread: "p1", text: "메일로 보내드렸어요", status: "sent", created: Date.now(), changes: [], clean: false, notes: [], mail: mailId, mailAt: Date.now() });
	store.putReply({ id: `send:${commentKey}`, commentId: commentKey, source: "youtube", thread: "p1", text: "메일로 보내드렸어요", state: "sent", at: Date.now(), draft: draftCode, via: "owner", collector: "m", mail: { state: "failed", text: "SMTP 거부", sent: "no" } });

	expect(commentSendOutcome(draftCode)).toEqual({ state: "failed", text: "SMTP 거부" });
	expect(owedCalls).toEqual([]);

	store.putReply({ id: `send:${commentKey}`, commentId: commentKey, source: "youtube", thread: "p1", text: "메일로 보내드렸어요", state: "sent", at: Date.now(), draft: draftCode, via: "owner", collector: "m", mail: { state: "failed", text: "연결 끊김", sent: "maybe" } });
	expect(commentSendOutcome(draftCode)).toBeUndefined();

	setStatus(mailId, "sent");
	expect(commentSendOutcome(draftCode)).toEqual({ state: "sent" });
	expect(owedCalls).toEqual([]);
});

test("GET /api/integrations reports sentToday from mail drafts and comments and surfaces comment connection issues as disconnected", async () => {
	const now = Date.now();
	mkdirSync(join(DATA_DIR, "custom", "sns"), { recursive: true });
	writeFileSync(join(DATA_DIR, "custom", "sns", "config.json"), JSON.stringify({ youtube: { channel_id: "UC1" } }));
	const store = createStore(commentsDir(DATA_DIR));
	store.saveConfig({
		enabled: true,
		sources: {
			youtube: { key: "youtube", kind: "youtube", label: "유튜브 댓글", watch: ["*"], autoDraft: false },
			"site-blog": { key: "site-blog", kind: "website", label: "웹사이트", watch: ["*"], autoDraft: false },
		},
	});
	store.putReply({ id: "send:cm:youtube:sent-today", commentId: "cm:youtube:sent-today", source: "youtube", thread: "p1", text: "감사합니다", state: "sent", at: now, draft: "DSENT1", via: "owner", collector: "m" });
	store.putDraft({ code: "DLOGIN1", commentId: "cm:youtube:login-fail", source: "youtube", thread: "p1", text: "답", status: "pending", created: now, changes: [], clean: true, notes: [] });
	store.putReply({ id: "send:cm:youtube:login-fail", commentId: "cm:youtube:login-fail", source: "youtube", thread: "p1", text: "답", state: "failed", code: "login_expired", reason: "유튜브 로그인이 풀렸어요", at: now, draft: "DLOGIN1", via: "owner", collector: "m" });
	store.setCursor("site-blog", { ranAt: now, error: "502 bad gateway" });
	addDraft({ id: sentMailId, kind: "mail", app: "mail", source: "zele", mailId: `compose-${sentMailId}`, ref: `compose-${sentMailId.toLowerCase()}`, compose: true, to: "a@example.com", subject: "안내", body: "보냅니다", status: "pending", created: new Date(now).toISOString(), changes: [], questions: [], item: { kind: "mail", app: "mail", from: "a@example.com", text: "안내" } } as never);
	setStatus(sentMailId, "sent");

	const url = new URL("http://local/api/integrations");
	const res = await routeApps(new Request(url, { method: "GET" }), url, () => []);
	expect(res?.status).toBe(200);
	const body = (await res!.json()) as { items: Array<{ key: string; state: string; hint?: string; needs: { sentToday: number } }> };
	const yt = body.items.find(i => i.key === "youtube")!;
	const site = body.items.find(i => i.key === "site")!;
	expect(yt.state).toBe("disconnected");
	expect(yt.hint).toContain("다시 로그인 필요");
	expect(yt.needs.sentToday).toBeGreaterThanOrEqual(1);
	expect(site.state).toBe("disconnected");
	expect(site.hint).toContain("확인이 계속 실패해요");
	const mail = body.items.find(i => i.key === "mail");
	if (mail) expect(mail.needs.sentToday).toBeGreaterThanOrEqual(1);
});

test("notifyExternalRidingMail detaches riding mail onto mailExternallySent without triggering mailKept duplicate card", () => {
	const extAt = Date.now();
	addDraft({ id: extMailId, kind: "mail", app: "mail", source: "zele", mailId: `compose-${extMailId}`, ref: `compose-${extMailId.toLowerCase()}`, compose: true, to: "fan@example.com", subject: "자료 발송", body: "보내드립니다", status: "pending", created: new Date(extAt).toISOString(), changes: [], questions: [], item: { kind: "mail", app: "mail", from: "fan@example.com", text: "자료" } } as never);
	const store = createStore(commentsDir(DATA_DIR));
	store.putDraft({ code: "DEXTMAIL1", commentId: "cm:youtube:extmail", source: "youtube", thread: "p1", text: "답글", status: "pending", created: extAt, changes: [], clean: true, notes: [], mail: extMailId, mailAt: extAt });

	expect(notifyExternalRidingMail(extMailId, extAt, "자료 발송")).toBe(1);
	const updated = store.drafts().find(d => d.code === "DEXTMAIL1")!;
	expect(updated.mail).toBeUndefined();
	expect(updated.mailKept).toBeUndefined();
	expect(updated.mailExternallySent).toEqual({ id: extMailId, at: extAt, subject: "자료 발송" });
	expect(updated.notes).toContain("확인: 메일은 외부에서 이미 보냈어요");
	expect(commentKeptMails().some(x => x.code === "DEXTMAIL1")).toBe(false);
});
