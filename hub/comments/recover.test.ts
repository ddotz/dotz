// A reply cut off by a restart: nobody knows whether it went up. It is sent only on proof read back from the platform, otherwise it waits for the owner, and nothing posts it by itself.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommentAdapter, GateResult, RawComment, SourceConfig, SourceKind } from "./contract.ts";
import { claimSend } from "../draft-claim.ts";
import { createEngine } from "./engine.ts";
import { STALE_SENDING_MS } from "./recover.ts";
import type { Reply } from "./store.ts";
import { createCommentsWeb } from "./web.ts";

const NOW = Date.parse("2026-11-05T00:00:00.000Z");
const ID = "send:cm:s:c1";
let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "comments-recover-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const own = (o: Partial<RawComment> = {}): RawComment => ({ native: "r1", thread: "p1", parent: "c1", author: "me", text: "고마워요\n또 오세요", postTitle: "글", at: NOW, mine: true, ...o });

function world(kind: SourceKind, adapter: Partial<CommentAdapter>, o: { thread?: string; state?: Reply["state"]; autoSend?: boolean } = {}) {
	const thread = o.thread ?? "p1";
	const src: SourceConfig = { key: "s", kind, label: "출처", watch: ["*"], autoDraft: false, ...(o.autoSend ? { autoSend: { on: true, match: ["."], max_per_day: 9 } } : {}) };
	writeFileSync(join(dir, "config.json"), JSON.stringify({ enabled: true, sources: { s: src } }));
	const posted: string[] = [];
	const full: CommentAdapter = { kind, list: async () => ({ comments: [] }), reply: async (_s, _c, text) => (posted.push(text), { ok: true, ref: "new" }), ...adapter };
	const engine = createEngine({ dir, now: () => NOW, collector: "t", adapters: { [kind]: full }, model: async () => ({ text: "", inputTokens: 0, outputTokens: 0 }) });
	engine.store.addComments([{ id: "cm:s:c1", source: "s", native: "c1", thread, author: "A", text: "질문", postTitle: "글", at: NOW - 1000, mine: false, collector: "t" }]);
	engine.store.putDraft({ code: "D1", commentId: "cm:s:c1", source: "s", thread, text: "고마워요 또 오세요", status: "pending", created: NOW - 500, changes: [], clean: true, notes: [] });
	engine.store.putReply({ id: ID, commentId: "cm:s:c1", source: "s", thread, text: "고마워요 또 오세요", state: o.state ?? "sending", at: NOW - 100, draft: "D1", via: "owner", collector: "t" });
	const reply = () => engine.store.replies().find(r => r.id === ID)!;
	const draft = () => engine.store.drafts().find(d => d.code === "D1")!;
	return { engine, posted, reply, draft };
}

test("a reply left sending ends unsure, not sent, and no send goes through the gate by itself", () => {
	const w = world("youtube", {}, { autoSend: true });
	expect(w.engine.leaveUnsure()).toBe(1);
	expect(w.reply()).toMatchObject({ state: "unsure", code: "interrupted" });
	expect(w.reply().reason).toBeTruthy();
	expect(w.draft().status).toBe("pending");
	expect(w.engine.send("D1", { by: "owner" })).toMatchObject({ ok: false });
	expect(w.engine.send("D1", { by: "rule" })).toMatchObject({ ok: false });
	expect(w.posted).toEqual([]);
	expect(w.engine.leaveUnsure()).toBe(0);
});

describe("read back", () => {
	test("YouTube: the owner's reply with the same words under the comment proves it, whatever the line breaks", async () => {
		const w = world("youtube", { recheck: async (_s, open) => (expect(open.map(c => c.native)).toEqual(["c1"]), { comments: [own()], gone: [] }) });
		w.engine.leaveUnsure();
		expect((await w.engine.proveSends()).proved).toEqual([ID]);
		expect(w.reply()).toMatchObject({ state: "sent" });
		expect(w.reply().reason).toBeUndefined();
		expect(w.reply().code).toBeUndefined();
		expect(w.draft().status).toBe("sent");
		expect(w.posted).toEqual([]);
	});

	test("Instagram: an owner's reply under a reply counts under its top comment", async () => {
		const w = world("instagram", { recheck: async () => ({ comments: [own({ parent: "top" })], gone: [] }) });
		const c = w.engine.store.comments()[0]!;
		w.engine.store.patchComments({ [c.id]: { parent: "top" } });
		w.engine.leaveUnsure();
		expect((await w.engine.proveSends()).proved).toEqual([ID]);
	});

	test("a website without a re-check is read through its list", async () => {
		const site = world("website", { list: async () => ({ comments: [own()] }) });
		site.engine.leaveUnsure();
		expect((await site.engine.proveSends()).proved).toEqual([ID]);
	});

	test("a private message is proved by its room", async () => {
		const dm = world("website", { list: async () => ({ comments: [own({ thread: "dm:r", parent: undefined })] }) }, { thread: "dm:r" });
		dm.engine.leaveUnsure();
		expect((await dm.engine.proveSends()).proved).toEqual([ID]);
	});

	test.each<[string, RawComment[]]>([["other words", [own({ text: "다른 답" })]], ["another comment", [own({ parent: "c2" })]], ["someone else's row", [own({ mine: false })]], ["nothing", []]])("%s proves nothing: it stays unsure", async (_name, comments) => {
		const w = world("youtube", { recheck: async () => ({ comments, gone: [] }) });
		w.engine.leaveUnsure();
		expect((await w.engine.proveSends()).proved).toEqual([]);
		expect(w.reply().state).toBe("unsure");
	});

	test("a private message older than the one it answers proves nothing", async () => {
		const old = world("website", { list: async () => ({ comments: [own({ thread: "dm:r", parent: undefined, at: NOW - 5000 })] }) }, { thread: "dm:r" });
		old.engine.leaveUnsure();
		expect((await old.engine.proveSends()).proved).toEqual([]);
	});

	test("a failed read proves nothing and posts nothing", async () => {
		const broken = world("youtube", { recheck: async () => { throw new Error("읽기 실패"); } });
		broken.engine.leaveUnsure();
		expect(await broken.engine.proveSends()).toMatchObject({ proved: [], errors: [expect.stringContaining("읽기 실패")] });
		expect(broken.reply().state).toBe("unsure");
		expect(broken.posted).toEqual([]);
	});
});

test("the watch's reconcile leaves a reply it cannot judge alone: the draft stays open for the owner", async () => {
	const w = world("youtube", { recheck: async () => ({ comments: [own({ text: "손으로 쓴 답" })], gone: [] }) }, { state: "unsure" });
	await w.engine.reconcile({ recheck: true });
	expect(w.draft().status).toBe("pending");
});

test("the owner's two choices: 다시 보내기 posts once, 완료 posts nothing; neither works on a reply that is not unsure", async () => {
	const again = world("youtube", {}, { state: "unsure" });
	const r = again.engine.retrySend(ID);
	expect(r.ok && (await r.done).state).toBe("sent");
	expect(again.posted).toEqual(["고마워요 또 오세요"]);
	expect(again.reply().attempts).toBe(2);

	const done = world("youtube", {}, { state: "unsure" });
	expect(done.engine.markPosted(ID)).toEqual({ ok: true });
	expect(done.reply().state).toBe("sent");
	expect(done.draft().status).toBe("sent");
	expect(done.posted).toEqual([]);
	expect(done.engine.markPosted(ID)).toMatchObject({ ok: false });
});

test("the record cannot be wiped: 지우기 would open the gate for a second post", () => {
	const w = world("youtube", {}, { state: "unsure" });
	expect(w.engine.dismissSend(ID)).toMatchObject({ ok: false });
	expect(w.reply().state).toBe("unsure");
});

describe("다시 보내기 of a reply that may already be up", () => {
	const resend = (w: { engine: { retrySend: (id: string) => GateResult } }) => {
		const r = w.engine.retrySend(ID);
		if (!r.ok) throw new Error(r.reason);
		return r.done;
	};

	test("the platform shows this very reply: it is recorded sent and nothing is posted again", async () => {
		const w = world("youtube", { recheck: async () => ({ comments: [own()], gone: [] }) }, { state: "unsure" });
		expect(await resend(w)).toMatchObject({ state: "sent" });
		expect(w.posted).toEqual([]);
		expect(w.reply().state).toBe("sent");
		expect(w.reply().reason).toBeUndefined();
		expect(w.reply().code).toBeUndefined();
		expect(w.draft().status).toBe("sent");
	});

	test("the platform shows another reply of the owner: refused as already answered, nothing is posted, and the record stays unsure", async () => {
		const w = world("youtube", { recheck: async () => ({ comments: [own({ text: "다른 답" })], gone: [] }) }, { state: "unsure" });
		const before = w.reply();
		const done = await resend(w);
		expect(done.state).not.toBe("failed");
		expect(done.reason).toBe("이미 답했어요");
		expect(w.posted).toEqual([]);
		expect(w.reply()).toEqual(before);
		expect(w.draft().status).toBe("pending");
	});
});


describe("a sender that died outside a boot", () => {
	const older = (w: ReturnType<typeof world>, ms: number) => w.engine.store.putReply({ ...w.reply(), at: NOW - ms });
	const dead = () => false;

	test("the sweep leaves a stale sending record unsure, and then 다시 보내기 and 완료 work", async () => {
		const w = world("youtube", {});
		older(w, STALE_SENDING_MS + 1);
		expect(w.engine.send("D1", { by: "owner" })).toMatchObject({ ok: false, code: "already_sending" });
		expect(w.engine.retrySend(ID)).toMatchObject({ ok: false });
		expect(w.engine.leaveUnsure({ live: dead })).toBe(1);
		expect(w.reply()).toMatchObject({ state: "unsure", code: "interrupted" });
		const r = w.engine.retrySend(ID);
		if (!r.ok) throw new Error(r.reason);
		expect(await r.done).toMatchObject({ state: "sent" });
		expect(w.posted).toEqual(["고마워요 또 오세요"]);
	});

	test("a record younger than the limit, a live claim and an in-flight send are left alone", () => {
		const fresh = world("youtube", {});
		older(fresh, STALE_SENDING_MS - 1000);
		expect(fresh.engine.leaveUnsure({ live: dead })).toBe(0);
		expect(fresh.reply().state).toBe("sending");
		const claimed = world("youtube", {});
		older(claimed, STALE_SENDING_MS + 1);
		expect(claimed.engine.leaveUnsure({ live: () => true })).toBe(0);
		expect(claimed.reply().state).toBe("sending");
	});

	test("완료 closes a stale sending record as sent and refuses a fresh one", () => {
		const stale = world("youtube", {});
		older(stale, STALE_SENDING_MS + 1);
		expect(stale.engine.markPosted(ID)).toEqual({ ok: true });
		expect(stale.reply().state).toBe("sent");
		expect(stale.draft().status).toBe("sent");
		const fresh = world("youtube", {});
		expect(fresh.engine.markPosted(ID)).toMatchObject({ ok: false });
		expect(fresh.reply().state).toBe("sending");
	});

	test("a sender that died holding the claim: its sending record ends unsure, nothing but the owner's resend posts, and the resend takes the dead claim over and frees it", async () => {
		const w = world("youtube", {});
		older(w, STALE_SENDING_MS + 1);
		mkdirSync(join(dir, "sending"), { recursive: true });
		writeFileSync(join(dir, "sending", "D1"), `${process.pid} Mon Jan  1 00:00:00 2001`);
		expect(w.engine.leaveUnsure({ live: dead })).toBe(1);
		expect(w.engine.send("D1", { by: "owner" })).toMatchObject({ ok: false, code: "needs_resolve" });
		expect(w.posted).toEqual([]);
		const r = w.engine.retrySend(ID);
		if (!r.ok) throw new Error(r.reason);
		expect(await r.done).toMatchObject({ state: "sent" });
		expect(w.posted).toEqual(["고마워요 또 오세요"]);
		expect(existsSync(join(dir, "sending", "D1"))).toBe(false);
	});

	test("a live sender's claim holds even the owner's resend of an unsure reply", () => {
		const w = world("youtube", {}, { state: "unsure" });
		const other = claimSend(join(dir, "sending", "D1"))!;
		expect(w.engine.retrySend(ID)).toMatchObject({ ok: false, code: "already_sending" });
		expect(w.posted).toEqual([]);
		expect(w.reply().state).toBe("unsure");
		other();
	});

	test("P1-7: boot leaveUnsure settles dead sending immediately while keeping live-claimed sending", () => {
		const live = world("youtube", {});
		expect(live.engine.leaveUnsure({ live: () => true, boot: true })).toBe(0);
		expect(live.reply().state).toBe("sending");

		const gone = world("youtube", {});
		expect(gone.engine.leaveUnsure({ live: () => false, boot: true })).toBe(1);
		expect(gone.reply()).toMatchObject({ state: "unsure", code: "interrupted" });
	});

	test("P1-8: POST /api/comments/comment/:id/no-reply enforces isAgent, refuses 409 on sending, and cancels undo", async () => {
		const w = world("youtube", {}, { state: "failed" });
		const cancelled: string[] = [];
		let state: "undo" | "sending" | undefined = "sending";
		const fakeReplies = (() => ({
			sendState: (ref: string) => (ref === "D1" ? state : undefined),
			cancel: (ref: string) => (cancelled.push(ref), "cancelled" as const),
			forget: () => false,
		})) as never;
		const web = createCommentsWeb({
			engine: w.engine,
			broadcast: () => {},
			replies: fakeReplies,
		});
		const path = `/api/comments/comment/${encodeURIComponent("cm:s:c1")}/no-reply`;
		const url = new URL(`http://hub.test${path}`);
		const parts = url.pathname.split("/").filter(Boolean);
		const agentRes = await web.route(new Request(url, { method: "POST" }), url, parts, true);
		expect(agentRes!.status).toBe(403);
		const blocked = await web.route(new Request(url, { method: "POST" }), url, parts, false);
		expect(blocked!.status).toBe(409);
		expect(w.draft().status).toBe("pending");

		state = "undo";
		const ok = await web.route(new Request(url, { method: "POST" }), url, parts, false);
		expect(ok!.status).toBe(200);
		expect(cancelled).toEqual(["D1"]);
		expect(w.draft().status).toBe("answered");
	});

	test("P1-10: editBundle re-reads fresh draft after async mail.editBundle and refuses if draft stopped being pending", async () => {
		let release!: () => void;
		const gate = new Promise<void>(r => (release = r));
		writeFileSync(join(dir, "config.json"), JSON.stringify({ enabled: true, sources: { s: { key: "s", kind: "youtube", label: "출처", watch: ["*"], autoDraft: false } } }));
		const engine = createEngine({
			dir,
			now: () => NOW,
			collector: "t",
			adapters: { youtube: { kind: "youtube", list: async () => ({ comments: [] }), reply: async () => ({ ok: true, ref: "r1" }) } },
			model: async () => ({ text: "", inputTokens: 0, outputTokens: 0 }),
			mail: {
				compose: async () => ({ ok: true, id: "M1" }),
				send: async () => ({ ok: true, text: "보냈어요" }),
				drop: () => {},
				revise: async () => ({ ok: true, id: "M2" }),
				view: () => ({ id: "M1", to: "a@example.com", subject: "제목", body: "메일 본문", attachments: [] }),
				editBundle: async () => {
					await gate;
					return { ok: true };
				},
			},
		});
		engine.store.addComments([{ id: "cm:s:c1", source: "s", native: "c1", thread: "p1", author: "A", text: "질문", postTitle: "글", at: NOW - 1000, mine: false, collector: "t" }]);
		engine.store.putDraft({ code: "D1", commentId: "cm:s:c1", source: "s", thread: "p1", text: "원래 답글", status: "pending", created: NOW - 500, changes: [], clean: true, notes: [], mail: "M1" });

		const editing = engine.editBundle("D1", { edits: [{ part: "reply", text: "바꾼 답글" }, { part: "mail", text: "새 메일" }] });
		engine.store.putDraft({ ...engine.store.drafts()[0]!, status: "sent" });
		release();
		const res = await editing;
		expect(res.ok).toBe(false);
		expect(engine.store.drafts()[0]?.status).toBe("sent");
		expect(engine.store.drafts()[0]?.text).toBe("원래 답글");
	});
});
