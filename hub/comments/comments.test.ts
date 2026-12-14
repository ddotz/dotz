import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli as commentsCli, run as runComments } from "../../features/comments/bin/comments.ts";
import { run as runWatch } from "../../features/comments/bin/watch.ts";
import { type Comment, type CommentAdapter, commentId, type RawComment, type SourceConfig } from "./contract.ts";
import { createEngine, type DraftModel, type Engine } from "./engine.ts";
import { approvalHash } from "../draft-approval.ts";
import { commentAdapter } from "./reply-adapter.ts";
import { instagramAdapter } from "./adapters/google-meta.ts";
import { bunExec, parseRss, websiteAdapter } from "./adapters/website.ts";
import { createCommentsWeb } from "./web.ts";
import { appendSealed } from "../approval-seal.ts";
import { reasonOf } from "../reply-reasons.ts";

const NOW = Date.parse("2026-10-23T00:00:00.000Z");
const shownHash = async (engine: Engine, code: string): Promise<string | undefined> => ((v => v && approvalHash(v))(await commentAdapter(engine).get(code)));
const reply = (body: string, extra: object = {}) => `\`\`\`json\n${JSON.stringify({ action: "draft", reason: "asks", to: "", body, questions: [], ...extra })}\n\`\`\``;
const raw = (native: string, o: Partial<RawComment> = {}): RawComment => ({ native, thread: "p1", author: "A", text: `question ${native}?`, postTitle: "Post one", at: NOW - 1000, ...o });
const src = (o: Partial<SourceConfig> = {}): SourceConfig => ({ key: "youtube", kind: "youtube", label: "유튜브 댓글", watch: ["*"], autoDraft: false, ...o });

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "comments-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(sources: SourceConfig[], opts: { model?: DraftModel; collector?: string; clock?: () => number; featureOn?: (app: string, id: string) => boolean; recheck?: CommentAdapter["recheck"] } = {}) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), JSON.stringify({ enabled: true, sources: Object.fromEntries(sources.map(s => [s.key, s])) }));
	const state = { pages: [] as RawComment[][], listCalls: 0, posted: [] as { id: string; text: string }[], failReply: undefined as string | undefined, hold: undefined as Promise<void> | undefined };
	const adapter: CommentAdapter = {
		kind: "youtube",
		async list() {
			state.listCalls++;
			return { comments: state.pages.shift() ?? [], cursor: String(state.listCalls) };
		},
		async reply(_s, c, text) {
			if (state.hold) await state.hold;
			if (state.failReply) return { ok: false, reason: state.failReply, code: "rejected", sent: "no" };
			state.posted.push({ id: c.id, text });
			return { ok: true, ref: "ref1" };
		},
		posts: async () => [{ id: "p1", title: "Post one" }],
		...(opts.recheck ? { recheck: opts.recheck } : {}),
	};
	const prompts: { system: string; user: string }[] = [];
	const model: DraftModel = opts.model ?? (async (system, user) => (prompts.push({ system, user }), { text: reply("고마워요, 곧 알려 드릴게요."), inputTokens: 900, outputTokens: 40 }));
	const events: Record<string, unknown>[] = [];
	const sent: { app: string; id: string }[] = [];
	const engine = createEngine({ dir, now: opts.clock ?? (() => NOW), collector: opts.collector ?? "mac-a", adapters: { youtube: adapter, website: adapter }, model, broadcast: e => events.push(e), featureOn: opts.featureOn, sent: (app, r) => sent.push({ app, id: r.id }) });
	return { engine, state, prompts, events, sent };
}

describe("comment ids and collection", () => {
	test("the id is the same on every machine and a second list of the same comments adds nothing", async () => {
		const a = setup([src()], { collector: "mac-a" });
		a.state.pages = [[raw("c1"), raw("c2")], [raw("c1"), raw("c2"), raw("c3")]];
		const first = await a.engine.collect({ force: true });
		const second = await a.engine.collect({ force: true });
		expect(first.added.map(c => c.id)).toEqual([commentId("youtube", "c1"), commentId("youtube", "c2")]);
		expect(second.added.map(c => c.id)).toEqual([commentId("youtube", "c3")]);
		expect(a.engine.store.comments()).toHaveLength(3);

		const dirB = mkdtempSync(join(tmpdir(), "comments-b-"));
		try {
			mkdirSync(dirB, { recursive: true });
			writeFileSync(join(dirB, "config.json"), JSON.stringify({ enabled: true, sources: { youtube: src() } }));
			const b = createEngine({ dir: dirB, now: () => NOW, collector: "mac-b", adapters: { youtube: { kind: "youtube", list: async () => ({ comments: [raw("c1")] }), reply: async () => ({ ok: true }) } } });
			await b.collect({ force: true });
			expect(b.store.comments().map(c => [c.id, c.collector])).toEqual([[commentId("youtube", "c1"), "mac-b"]]);
		} finally {
			rmSync(dirB, { recursive: true, force: true });
		}
	});

	test("a source the owner did not choose is never read, and an unchosen post is ignored", async () => {
		const t = setup([src({ watch: [] }), src({ key: "other", watch: ["p9"] })]);
		t.state.pages = [[raw("c1", { thread: "p1" }), raw("c2", { thread: "p9" })]];
		const r = await t.engine.collect({ force: true });
		expect(t.state.listCalls).toBe(1);
		expect(r.added.map(c => c.native)).toEqual(["c2"]);
		const off = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
		writeFileSync(join(dir, "config.json"), JSON.stringify({ ...off, enabled: false }));
		await t.engine.collect({ force: true });
		expect(t.state.listCalls).toBe(1);
	});

	test("a source is not read again before its interval", async () => {
		let now = NOW;
		const t = setup([src()], { clock: () => now });
		await t.engine.collect();
		await t.engine.collect();
		expect(t.state.listCalls).toBe(1);
		now += 6 * 60_000;
		await t.engine.collect();
		expect(t.state.listCalls).toBe(2);
	});

	test("a failing source records its reason and does not stop the others", async () => {
		const t = setup([src()]);
		t.engine.store.saveConfig({ enabled: true, sources: { youtube: src(), bad: src({ key: "bad" }) } });
		const r = await t.engine.collect({ force: true });
		expect(r.errors).toEqual({});
		const eng = createEngine({ dir, now: () => NOW, collector: "x", adapters: { youtube: { kind: "youtube", list: async () => { throw new Error("quota"); }, reply: async () => ({ ok: true }) } } });
		const bad = await eng.collect({ force: true });
		expect(Object.values(bad.errors)).toEqual(["quota", "quota"]);
		expect(eng.store.cursors().youtube?.error).toBe("quota");
	});
});

describe("drafts only on request", () => {
	test("collecting makes no model call; a request makes exactly one, with a small context and measured tokens", async () => {
		const t = setup([src()]);
		t.state.pages = [[raw("c1"), raw("c2", { parent: "c1", author: "me", mine: true, text: "thanks!" })]];
		await t.engine.collect({ force: true });
		expect(t.prompts).toHaveLength(0);
		const step = await t.engine.makeDraft(commentId("youtube", "c1"));
		expect(step.ok).toBe(true);
		expect(t.prompts).toHaveLength(1);
		const user = t.prompts[0]!.user;
		expect(user).toContain("Post one");
		expect(user).toContain("question c1?");
		if (step.ok) expect(step.draft.tokens).toEqual({ in: 900, out: 40 });
		expect(t.engine.tokenStats()).toEqual({ drafts: 1, avgIn: 900, avgOut: 40 });
	});

	test("tokens are estimated and marked when the model reports none", async () => {
		const t = setup([src()], { model: async () => ({ text: reply("네, 감사합니다.") }) });
		t.state.pages = [[raw("c1")]];
		await t.engine.collect({ force: true });
		const step = await t.engine.makeDraft(commentId("youtube", "c1"));
		expect(step.ok && step.draft.tokens?.estimated).toBe(true);
		expect(step.ok && step.draft.tokens!.in).toBeGreaterThan(50);
	});

	test("per-source auto-draft drafts only new comments that need a reply, never the owner's own", async () => {
		const t = setup([src({ autoDraft: true, autoSince: NOW - 5000 })]);
		t.state.pages = [[raw("c1"), raw("c2", { mine: true }), raw("old", { at: NOW - 999999 })]];
		const r = await t.engine.collect({ force: true });
		expect(r.drafted.map(d => d.commentId)).toEqual([commentId("youtube", "c1")]);
		expect(t.prompts).toHaveLength(1);
	});

	test("a run drafts at most 5; the rest waits in the queue for the next run and nothing is drafted twice", async () => {
		const t = setup([src({ autoDraft: true, autoSince: 0 })]);
		t.state.pages = [Array.from({ length: 7 }, (_, i) => raw(`c${i}`))];
		const first = await t.engine.collect({ force: true });
		expect(first.drafted).toHaveLength(5);
		const queued = t.engine.store.cursors().youtube!.queue!;
		expect(queued).toEqual([commentId("youtube", "c5"), commentId("youtube", "c6")]);
		// A run killed after a draft was stored but before the queue was written: that comment is not drafted again.
		t.engine.store.setCursor("youtube", { ...t.engine.store.cursors().youtube, queue: [commentId("youtube", "c0"), ...queued] });
		const second = await t.engine.collect({ force: true });
		expect(second.drafted.map(d => d.commentId)).toEqual(queued);
		expect(t.engine.store.cursors().youtube!.queue).toBeUndefined();
		expect(new Set(t.engine.store.drafts().map(d => d.commentId)).size).toBe(7);
		expect(t.prompts).toHaveLength(7);
	});

	test("past the run's deadline nothing is read or drafted, and the queue is kept", async () => {
		let at = NOW;
		const t = setup([src({ autoDraft: true, autoSince: 0 })], { clock: () => at });
		expect((await t.engine.collect({ force: true, deadline: NOW - 1 })).added).toHaveLength(0);
		expect(t.state.listCalls).toBe(0);
		// The read itself runs past the deadline: the comment is stored and queued, no draft is started.
		t.state.pages = { shift: () => ((at = NOW + 10), [raw("c1")]) } as unknown as RawComment[][];
		const late = await t.engine.collect({ force: true, deadline: NOW + 5 });
		expect(late.added).toHaveLength(1);
		expect(late.drafted).toHaveLength(0);
		expect(t.engine.store.cursors().youtube!.queue).toEqual([commentId("youtube", "c1")]);
		// The next run drafts it from the queue even before the source is due to be read again.
		const next = await t.engine.collect({ deadline: NOW + 60_000 });
		expect(next.drafted.map(d => d.commentId)).toEqual([commentId("youtube", "c1")]);
		expect(t.state.listCalls).toBe(1);
	});

	test("a skip from the model makes no draft", async () => {
		const t = setup([src()], { model: async () => ({ text: `\`\`\`json\n${JSON.stringify({ action: "skip", reason: "spam", to: "", body: "", questions: [] })}\n\`\`\`` }) });
		t.state.pages = [[raw("c1")]];
		await t.engine.collect({ force: true });
		const step = await t.engine.makeDraft(commentId("youtube", "c1"));
		expect(step.ok).toBe(false);
		expect(t.engine.store.drafts()).toHaveLength(0);
	});
});

describe("the send gate", () => {
	async function drafted(o: Partial<SourceConfig> = {}) {
		const t = setup([src(o)]);
		t.state.pages = [[raw("c1")]];
		await t.engine.collect({ force: true });
		const step = await t.engine.makeDraft(commentId("youtube", "c1"));
		if (!step.ok) throw new Error(step.reason);
		return { ...t, code: step.draft.code };
	}

	test("posts after the owner's 보내기, goes sending -> sent, and a second send is refused", async () => {
		const t = await drafted();
		const first = t.engine.send(t.code, { by: "owner" });
		expect(first.ok && first.reply.state).toBe("sending");
		const dup = t.engine.send(t.code, { by: "owner" });
		expect(dup).toMatchObject({ ok: false });
		if (first.ok) expect((await first.done).state).toBe("sent");
		expect(t.state.posted).toEqual([{ id: commentId("youtube", "c1"), text: "고마워요, 곧 알려 드릴게요." }]);
		expect(t.engine.send(t.code, { by: "owner" }).ok).toBe(false);
		expect(t.state.posted).toHaveLength(1);
		expect(t.events.some(e => e.kind === "comment_send" && e.state === "sent")).toBe(true);
	});

	test("the follow-up hook fires once per posted reply, not for a draft, a refusal or a failed post", async () => {
		const t = await drafted();
		expect(t.sent).toEqual([]);
		expect(t.engine.send(t.code, { by: "rule" }).ok).toBe(false);
		expect(t.sent).toEqual([]);
		t.state.failReply = "403 forbidden";
		const failed = t.engine.send(t.code, { by: "owner" });
		if (failed.ok) await failed.done;
		expect(t.sent).toEqual([]);
		t.state.failReply = undefined;
		const first = t.engine.send(t.code, { by: "owner" });
		if (first.ok) await first.done;
		expect(t.engine.send(t.code, { by: "owner" }).ok).toBe(false);
		expect(t.sent).toEqual([{ app: "youtube", id: expect.any(String) }]);
	});

	test("a failed post shows the reason and may be tried again once", async () => {
		const t = await drafted();
		t.state.failReply = "403 forbidden";
		const first = t.engine.send(t.code, { by: "owner" });
		expect(first.ok && (await first.done)).toMatchObject({ state: "failed", reason: "403 forbidden" });
		expect(t.engine.store.drafts()[0]!.status).toBe("pending");
		t.state.failReply = undefined;
		const again = t.engine.send(t.code, { by: "owner" });
		expect(again.ok && (await again.done).state).toBe("sent");
		expect(t.state.posted).toHaveLength(1);
	});

	test("a rule send needs the owner's per-source rule, a matching comment and a clean draft", async () => {
		const off = await drafted();
		expect(off.engine.send(off.code, { by: "rule" })).toMatchObject({ ok: false });
		expect(off.state.posted).toHaveLength(0);
		const on = await drafted({ autoSend: { on: true, match: ["question"], max_per_day: 1 } });
		const r = on.engine.send(on.code, { by: "rule" });
		expect(r.ok && (await r.done).via).toBe("rule");
		const other = await drafted({ autoSend: { on: true, match: ["nothing-matches"], max_per_day: 5 } });
		expect(other.engine.send(other.code, { by: "rule" }).ok).toBe(false);
	});

	test("auto-send in a collect run goes through the gate and respects the daily cap", async () => {
		const t = setup([src({ autoDraft: true, autoSince: 0, autoSend: { on: true, match: ["question"], max_per_day: 1 } })]);
		t.state.pages = [[raw("c1"), raw("c2")]];
		const r = await t.engine.collect({ force: true });
		expect(r.sent).toHaveLength(1);
		expect(t.state.posted).toHaveLength(1);
		expect(r.drafted).toHaveLength(2);
	});

	test("the CLI sends only for the owner's pick of exactly that draft code, once", async () => {
		const t = await drafted();
		const inbox = join(dir, "inbox.jsonl");
		const refused = await runComments(["send", t.code], t.engine, inbox);
		expect(refused.code).toBe(1);
		expect(t.state.posted).toHaveLength(0);
		const hash = await shownHash(t.engine, t.code);
		const pick = (id: string, label: string, source = "web", named = hash) => appendSealed(inbox, { ts: new Date(NOW + 5000).toISOString(), kind: "message", source, text: `1) ${label}`, picks: [{ q: `이 답글 올릴까요? (${id})`, n: 1, label, ...(named ? { hash: named } : {}) }] });
		pick("Dother00", "보내기");
		expect((await runComments(["send", t.code], t.engine, inbox)).code).toBe(1);
		pick(t.code, "보내기", "lane_message");
		expect((await runComments(["send", t.code], t.engine, inbox)).code).toBe(1);
		// A 보내기 that names no version, or another one, is refused `changed` (qa-clean-3 H1).
		for (const named of ["", "0000000000000000"]) {
			pick(t.code, "보내기", "web", named);
			const r = await runComments(["send", t.code], t.engine, inbox);
			expect([r.code, r.lines[0]]).toEqual([1, reasonOf("changed").text]);
		}
		expect(t.state.posted).toHaveLength(0);
		pick(t.code, "보내기");
		const ok = await runComments(["send", t.code], t.engine, inbox);
		expect([ok.code, ok.posted]).toEqual([0, t.code]);
		const again = await runComments(["send", t.code], t.engine, inbox);
		expect([again.code, again.posted, refused.posted]).toEqual([1, undefined, undefined]);
		expect(t.state.posted).toHaveLength(1);
	});

	test("a dropped or revised draft cannot be sent", async () => {
		const t = await drafted();
		expect(t.engine.drop(t.code).ok).toBe(true);
		expect(t.engine.send(t.code, { by: "owner" })).toMatchObject({ ok: false });
		const t2 = await drafted();
		const revised = await t2.engine.revise(t2.code, "더 짧게");
		expect(revised.ok).toBe(true);
		expect(t2.engine.send(t2.code, { by: "owner" }).ok).toBe(false);
		expect(t2.engine.store.drafts().filter(d => d.status === "pending")).toHaveLength(1);
	});
});

describe("web routes", () => {
	test("threads, status counts, draft on request, send once, read clears unread", async () => {
		const t = setup([src()]);
		t.state.pages = [[raw("c1"), raw("c2", { thread: "p2", postTitle: "Post two" })]];
		await t.engine.collect({ force: true });
		const web = createCommentsWeb({ engine: t.engine, broadcast: e => t.events.push(e) });
		const call = async (method: string, path: string, body?: object) => {
			const url = new URL(`http://x${path}`);
			const res = await web.route(new Request(url, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), url, url.pathname.split("/").filter(Boolean));
			return { status: res!.status, json: (await res!.json()) as any };
		};
		const threads = await call("GET", "/api/comments/threads?app=youtube");
		expect(threads.json.threads.map((x: any) => [x.thread, x.unread]).sort()).toEqual([["p1", 1], ["p2", 1]]);
		expect(t.engine.needs()).toEqual({ youtube: { drafts: 0, unread: 2, unreplied: 2 } });

		const id = commentId("youtube", "c1");
		expect((await call("POST", `/api/comments/comment/${encodeURIComponent(id)}/draft`)).status).toBe(202);
		await web.idle();
		const view = await call("GET", "/api/comments/thread/youtube/p1");
		expect(view.json.drafts).toHaveLength(1);
		expect(t.engine.needs().youtube).toEqual({ drafts: 1, unread: 2, unreplied: 2 });
		const code = view.json.drafts[0].code;
		expect(t.engine.send(code, { by: "owner", text: "고친 글이에요" }).ok).toBe(true);
		expect(t.engine.send(code, { by: "owner" }).ok).toBe(false);
		await web.idle();
		expect(t.state.posted).toEqual([{ id, text: "고친 글이에요" }]);
		expect((await call("GET", "/api/comments/thread/youtube/p1")).json.sends[0]).toMatchObject({ state: "sent" });
		expect((await call("POST", "/api/comments/thread/youtube/p1/read")).status).toBe(200);
		expect(t.engine.needs().youtube!.unread).toBe(1);
		expect((await call("GET", "/api/comments/thread/youtube/p404")).status).toBe(404);
	});

	test("a draft written outside is stored as pending with its note, and a bad body is refused", async () => {
		const t = setup([src()]);
		t.state.pages = [[raw("c1"), raw("c2", { mine: true })]];
		await t.engine.collect({ force: true });
		const web = createCommentsWeb({ engine: t.engine, broadcast: e => t.events.push(e) });
		const call = async (path: string, body: object) => {
			const url = new URL(`http://x${path}`);
			const res = await web.route(new Request(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), url, url.pathname.split("/").filter(Boolean));
			return { status: res!.status, json: (await res!.json()) as any };
		};
		const path = (n: string) => `/api/comments/comment/${encodeURIComponent(commentId("youtube", n))}/draft`;
		const ok = await call(path("c1"), { text: "문서를 메일로 보냈어요", extra: "메일로 문서 첨부" });
		expect(ok.status).toBe(200);
		expect(t.prompts).toHaveLength(0);
		expect(t.engine.store.drafts()).toMatchObject([{ code: ok.json.code, status: "pending", text: "문서를 메일로 보냈어요", clean: false, notes: [expect.stringContaining("메일로 문서 첨부")] }]);
		const again = await call(path("c1"), { text: "다시 썼어요" });
		expect(t.engine.store.drafts().map(d => d.status)).toEqual(["stale", "pending"]);
		expect(t.engine.store.drafts()[1]).toMatchObject({ clean: true, notes: [] });
		expect(again.status).toBe(200);
		expect((await call(path("c1"), { text: "  " })).status).toBe(400);
		expect((await call(path("c1"), { extra: "글 없이" })).status).toBe(400);
		expect((await call(path("c2"), { text: "내 댓글" })).status).toBe(409);
		expect((await call(path("zz"), { text: "없는 댓글" })).status).toBe(404);
	});

	test("everything is refused while the feature is off", async () => {
		const t = setup([src()]);
		t.engine.store.saveConfig({ enabled: false, sources: { youtube: src() } });
		const web = createCommentsWeb({ engine: t.engine, broadcast: () => {} });
		const url = new URL("http://x/api/comments/threads?app=youtube");
		const res = await web.route(new Request(url), url, ["api", "comments", "threads"]);
		expect(res!.status).toBe(409);
	});
});

describe("website adapter", () => {
	const fixtureDir = () => {
		const read = join(dir, "read.ts");
		const post = join(dir, "post.ts");
		writeFileSync(read, `const i = process.argv.indexOf("--since"); const since = i > 0 ? Number(process.argv[i + 1]) : 0;
const all = [{ id: "1", thread: "post-7", author: "Kim", text: "첫 댓글이에요?", postTitle: "Hello", postLink: "https://site.example/p7", at: "2026-10-22T10:00:00Z" }, { id: "2", thread: "post-7", parent: "1", author: "Owner", mine: true, text: "네!", at: "2026-10-22T11:00:00Z" }, { id: "3", thread: "post-8", author: "Lee", text: "질문 있어요?", postTitle: "Other", at: "2026-10-22T12:00:00Z" }];
console.log(JSON.stringify({ comments: all.filter(c => Number(c.id) > since), cursor: "3" }));\n`);
		writeFileSync(post, `const body = await Bun.stdin.text(); await Bun.write(${JSON.stringify(join(dir, "posted.jsonl"))}, (await Bun.file(${JSON.stringify(join(dir, "posted.jsonl"))}).exists() ? await Bun.file(${JSON.stringify(join(dir, "posted.jsonl"))}).text() : "") + body + "\\n"); console.log(JSON.stringify({ ok: true, ref: "r9" }));\n`);
		return { read, post };
	};
	const site = (read: string, post: string): SourceConfig => ({ key: "site-blog", kind: "website", label: "웹사이트 댓글 (blog)", watch: ["*"], autoDraft: false, site: { read: { kind: "script", command: ["bun", read] }, post: { kind: "script", command: ["bun", post] } } });

	test("a script whose helper keeps its output open, or that runs too long, does not hold the run", async () => {
		const helper = ["sh", "-c", 'sleep 30 & echo \'{"comments":[]}\''];
		// Both sleep 30 s: a hang would fail this test at its 15 s limit.
		const r = await bunExec(helper);
		expect(r).toMatchObject({ code: 0, stdout: '{"comments":[]}\n' });
		const slow = await bunExec(["sh", "-c", "sleep 30"], undefined, 300);
		expect(slow.code).not.toBe(0);
	}, 30_000);

	test("reads through a fixture script with a cursor, drafts, and posts through the post script once", async () => {
		const { read, post } = fixtureDir();
		const adapter = websiteAdapter({ exec: bunExec, fetch, secretsDir: dir, siteDir: dir });
		const s = site(read, post);
		writeFileSync(join(dir, "config.json"), JSON.stringify({ enabled: true, sources: { [s.key]: s } }));
		const engine = createEngine({ dir, now: () => NOW, collector: "mac-a", adapters: { website: adapter }, model: async () => ({ text: reply("답해 드릴게요."), inputTokens: 500, outputTokens: 20 }) });
		const first = await engine.collect({ force: true });
		expect(first.added.map(c => c.id).sort()).toEqual(["cm:site-blog:1", "cm:site-blog:2", "cm:site-blog:3"]);
		expect((await engine.collect({ force: true })).added).toHaveLength(0);
		expect(engine.needsReply(engine.store.comments().find(c => c.native === "1")!)).toBe(false);
		expect(engine.needsReply(engine.store.comments().find(c => c.native === "3")!)).toBe(true);
		expect(engine.threads("site").map(t => t.thread).sort()).toEqual(["post-7", "post-8"]);
		const step = await engine.makeDraft("cm:site-blog:3");
		if (!step.ok) throw new Error(step.reason);
		const r = engine.send(step.draft.code, { by: "owner" });
		expect(r.ok && (await r.done).state).toBe("sent");
		expect(engine.send(step.draft.code, { by: "owner" }).ok).toBe(false);
		const posted = readFileSync(join(dir, "posted.jsonl"), "utf8").trim().split("\n");
		expect(posted).toHaveLength(1);
		expect(JSON.parse(posted[0]!)).toMatchObject({ commentId: "3", thread: "post-8", text: "답해 드릴게요." });
	}, 30_000);

	test("a post script that exits non-zero without saying sent: no may have posted: unsure, its output kept for the log only", async () => {
		const { read } = fixtureDir();
		const bad = join(dir, "bad.ts");
		writeFileSync(bad, `console.error("login expired"); process.exit(2);\n`);
		const adapter = websiteAdapter({ exec: bunExec, fetch, secretsDir: dir, siteDir: dir });
		const s = site(read, bad);
		const out = await adapter.reply(s, { id: "cm:site-blog:3", source: s.key, native: "3", thread: "post-8", author: "Lee", text: "?", postTitle: "x", at: 0, mine: false, collector: "m" } as Comment, "hi", "send:1");
		expect(out).toEqual({ ok: false, code: "unknown", sent: "maybe", reason: "보내다가 문제가 생겼어요", detail: "login expired" });
	}, 30_000);

	test("an RSS comment feed and a webhook with a bearer secret", async () => {
		const xml = `<rss xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><item><title>Comment on Hello World by Kim</title><link>https://site.example/hello/#comment-5</link><dc:creator><![CDATA[Kim]]></dc:creator><pubDate>Thu, 22 Oct 2026 10:00:00 +0000</pubDate><guid isPermaLink="false">https://site.example/?c=5</guid><description><![CDATA[<p>좋은 글 &amp; 감사해요?</p>]]></description></item></channel></rss>`;
		expect(parseRss(xml)).toEqual([{ native: "https://site.example/?c=5", thread: "https://site.example/hello/", author: "Kim", text: "좋은 글 & 감사해요?", postTitle: "Hello World", postLink: "https://site.example/hello/", at: Date.parse("2026-10-22T10:00:00Z") }]);
		mkdirSync(join(dir, "s"), { recursive: true });
		writeFileSync(join(dir, "s", "blog-token"), "tok123\n");
		const seen: { url: string; auth: string | null; body: string }[] = [];
		const fakeFetch = (async (u: URL | string, init?: RequestInit) => {
			seen.push({ url: String(u), auth: new Headers(init?.headers).get("authorization"), body: String(init?.body ?? "") });
			return String(u).endsWith("/feed") ? new Response(xml) : Response.json({ ref: "w1" });
		}) as typeof fetch;
		const adapter = websiteAdapter({ exec: bunExec, fetch: fakeFetch, secretsDir: join(dir, "s"), siteDir: dir });
		const s: SourceConfig = { key: "site-blog", kind: "website", label: "w", watch: ["*"], autoDraft: false, site: { read: { kind: "rss", url: "https://site.example/feed" }, post: { kind: "webhook", url: "https://site.example/hook", secret: "blog-token" } } };
		const listed = await adapter.list(s, undefined);
		expect(listed.comments).toHaveLength(1);
		expect((await adapter.list(s, listed.cursor)).comments).toHaveLength(0);
		const out = await adapter.reply(s, { id: "x", source: s.key, native: "5", thread: "t", author: "Kim", text: "?", postTitle: "x", at: 0, mine: false, collector: "m" }, "감사합니다", "send:x");
		expect(out).toEqual({ ok: true, ref: "w1" });
		const hook = seen.find(x => x.url.endsWith("/hook"))!;
		expect(hook.auth).toBe("Bearer tok123");
		expect(JSON.parse(hook.body)).toMatchObject({ sendId: "send:x", commentId: "5", text: "감사합니다" });
	});
});

describe("instagram adapter", () => {
	test("a comment without username does not fail the read", async () => {
		const bad = { id: "k2", text: "x", timestamp: "2030-06-02T00:00:00+0000", replies: [{ text: "y" }] } as never;
		const adapter = instagramAdapter(() => ({
			username: () => "Owner_IG",
			media: async () => [{ id: "m1", caption: "c", comments_count: 4, timestamp: "2030-06-01T00:00:00+0000" }],
			comments: async () => [
				{ id: "k1", text: "hi", username: "fan", timestamp: "2030-06-02T00:00:00+0000", replies: [{ username: "owner_ig", text: "yo" }] },
				bad as never,
				{ id: "k3", text: "z", timestamp: "2030-06-03T00:00:00+0000" } as never,
			],
			reply: async () => "r1",
		}));
		const out = await adapter.list(src({ key: "instagram", kind: "instagram" }), undefined);
		const byNative = Object.fromEntries(out.comments.map(c => [c.native, c]));
		expect(Object.keys(byNative).sort()).toEqual(["k1", "k1.0", "k2", "k2.0", "k3"]);
		expect(byNative["k1.0"].mine).toBe(true);
		expect(byNative.k2.author).toBeTruthy();
		expect(byNative.k3.mine).toBe(false);
	});
});

describe("댓글 답글 switch (hub/app-feature-flags.ts)", () => {
	test("off: auto draft makes none, a manual draft and a revise say why, the model is never called; on again it drafts", async () => {
		let on = false;
		const t = setup([src({ kind: "website", key: "site", autoDraft: true, autoSince: 0 })], { featureOn: (app, id) => (app === "site" && id === "comment_reply" ? on : true) });
		t.state.pages = [[raw("c1")], [raw("c1")]];
		const first = await t.engine.collect({ force: true });
		expect(first.added).toHaveLength(1);
		expect(t.prompts).toHaveLength(0);
		expect(t.engine.store.drafts()).toHaveLength(0);
		expect(await t.engine.makeDraft(first.added[0]!.id)).toMatchObject({ ok: false });
		expect(t.prompts).toHaveLength(0);
		on = true;
		expect((await t.engine.makeDraft(first.added[0]!.id)).ok).toBe(true);
		expect(t.prompts).toHaveLength(1);
	});
});

describe("답장 확인: a failed reply, a dropped draft and the pending list", () => {
	async function drafted() {
		const t = setup([src()]);
		t.state.pages = [[raw("c1", { author: "가나", text: "자막 언제 나와요?" })]];
		await t.engine.collect({ force: true });
		const step = await t.engine.makeDraft(commentId("youtube", "c1"));
		if (!step.ok) throw new Error(step.reason);
		const web = createCommentsWeb({ engine: t.engine, broadcast: () => {} });
		const call = async (method: string, path: string, body?: unknown) => {
			const url = new URL(`http://local${path}`);
			const res = await web.route(new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), url, url.pathname.split("/").filter(Boolean));
			return { status: res!.status, json: (await res!.json()) as any };
		};
		return { ...t, code: step.draft.code, call };
	}

	test("the pending list carries where the reply goes and the comment it answers", async () => {
		const t = await drafted();
		const items = (await t.call("GET", "/api/comments/drafts")).json.items;
		expect(items).toEqual([expect.objectContaining({ code: t.code, app: "youtube", kind: "youtube", source: "youtube", sourceLabel: "유튜브 댓글", thread: "p1", title: "Post one", to: "가나", text: "고마워요, 곧 알려 드릴게요.", original: { who: "가나", text: "자막 언제 나와요?", at: NOW - 1000 } })]);
	});

	test("다시 보내기 of a failed reply posts it once; a sent one is neither retried nor dismissed", async () => {
		const t = await drafted();
		t.state.failReply = "403 forbidden";
		const first = t.engine.send(t.code, { by: "owner" });
		if (first.ok) await first.done;
		const id = first.ok ? first.reply.id : "";
		t.state.failReply = undefined;
		expect(t.engine.retrySend(id).ok).toBe(true);
		await t.engine.idle();
		expect(t.state.posted).toHaveLength(1);
		expect(t.engine.retrySend(id).ok).toBe(false);
		expect(t.engine.dismissSend(id).ok).toBe(false);
		expect(t.state.posted).toHaveLength(1);
	});

	test("지우기 of a failed reply forgets the record and keeps its draft waiting", async () => {
		const u = await drafted();
		u.state.failReply = "timeout";
		const f = u.engine.send(u.code, { by: "owner" });
		if (f.ok) await f.done;
		const fid = f.ok ? f.reply.id : "";
		expect(u.engine.dismissSend(fid)).toEqual({ ok: true });
		expect(u.engine.store.replies()).toEqual([]);
		expect(u.engine.store.drafts().find(d => d.code === u.code)!.status).toBe("pending");
		expect(u.events.some(e => e.kind === "comment_send" && e.state === "removed")).toBe(true);
	});

	test("되돌리기 after 보내지 않기 makes the draft wait again, once", async () => {
		const t = await drafted();
		expect(t.engine.restore(t.code).ok).toBe(false);
		expect(t.engine.drop(t.code).ok).toBe(true);
		expect((await t.call("GET", "/api/comments/drafts")).json.items).toEqual([]);
		expect(t.engine.restore(t.code)).toEqual({ ok: true });
		expect((await t.call("GET", "/api/comments/drafts")).json.items.map((d: any) => d.code)).toEqual([t.code]);
		expect(t.engine.restore(t.code).ok).toBe(false);
	});
});

describe("the send gate looks at the platform before it posts (CM-4)", () => {
	const owner = (native: string, parent: string): RawComment => raw(native, { parent, author: "나", mine: true, text: "이미 답했어요", at: NOW - 500 });
	async function waiting(recheck?: CommentAdapter["recheck"]) {
		let armed = false;
		const t = setup([src()], recheck ? { recheck: (s, open) => (armed ? recheck(s, open) : Promise.resolve({ comments: [], gone: [] })) } : {});
		t.state.pages = [[raw("c1")]];
		await t.engine.collect({ force: true });
		const step = await t.engine.addDraft(commentId("youtube", "c1"), "중복 답글");
		if (!step.ok) throw new Error(step.reason);
		armed = true;
		return { ...t, code: step.draft.code, id: commentId("youtube", "c1") };
	}

	test("D4: the owner's own reply is already stored: refused as already answered, nothing is posted", async () => {
		const t = setup([src()]);
		t.state.pages = [[raw("c1"), owner("c2", "c1")]];
		await t.engine.collect({ force: true });
		const step = await t.engine.addDraft(commentId("youtube", "c1"), "중복 답글");
		if (!step.ok) throw new Error(step.reason);
		const r = t.engine.send(step.draft.code, { by: "owner" });
		expect(r).toMatchObject({ ok: false, code: "stale", reason: "이미 답했어요" });
		expect(t.state.posted).toEqual([]);
		expect(t.engine.store.replies()).toEqual([]);
	});

	test("a comment found deleted (gone) is refused as the original gone, nothing is posted", async () => {
		const t = await waiting();
		t.engine.store.patchComments({ [t.id]: { gone: NOW } });
		expect(t.engine.send(t.code, { by: "owner" })).toMatchObject({ ok: false, code: "original_gone" });
		expect(t.state.posted).toEqual([]);
	});

	test("the owner answered on the platform since the last read: the one recheck finds it and nothing is posted", async () => {
		const asked: string[][] = [];
		const t = await waiting(async (_s, open) => (asked.push(open.map(c => c.native)), { comments: [owner("c2", "c1")], gone: [] }));
		const r = t.engine.send(t.code, { by: "owner" });
		if (!r.ok) throw new Error(r.reason);
		expect(await r.done).toMatchObject({ state: "failed", code: "stale", reason: "이미 답했어요" });
		expect(asked).toEqual([["c1"]]);
		expect(t.state.posted).toEqual([]);
		expect(t.engine.store.drafts().find(d => d.code === t.code)).toMatchObject({ status: "answered", closedReason: "answered-on-platform", closedAt: NOW, closedHow: "external" });
	});

	test("the recheck finds the comment deleted: not posted, and the comment is marked gone", async () => {
		const t = await waiting(async () => ({ comments: [], gone: ["c1"] }));
		const r = t.engine.send(t.code, { by: "owner" });
		if (!r.ok) throw new Error(r.reason);
		expect(await r.done).toMatchObject({ state: "failed", code: "original_gone" });
		expect(t.state.posted).toEqual([]);
		expect(t.engine.store.comments().find(c => c.id === t.id)!.gone).toBe(NOW);
	});

	test("nothing new on the platform, or a recheck that cannot be read: the reply is posted", async () => {
		const quiet = await waiting(async () => ({ comments: [], gone: [] }));
		const a = quiet.engine.send(quiet.code, { by: "owner" });
		expect(a.ok && (await a.done).state).toBe("sent");
		expect(quiet.state.posted.map(p => p.text)).toEqual(["중복 답글"]);
		rmSync(dir, { recursive: true, force: true });
		const down = await waiting(async () => { throw new Error("ENOTFOUND www.googleapis.com"); });
		const b = down.engine.send(down.code, { by: "owner" });
		expect(b.ok && (await b.done).state).toBe("sent");
		expect(down.state.posted.map(p => p.text)).toEqual(["중복 답글"]);
	});
});

describe("a send that never reached the platform leaves no record (CM-4)", () => {
	test("while the platform is read nothing is stored, so a restart then finds nothing to call unsure; a second tap is still refused", async () => {
		const gate = Promise.withResolvers<{ comments: RawComment[]; gone: string[] }>();
		let armed = false;
		const t = setup([src()], { recheck: () => (armed ? gate.promise : Promise.resolve({ comments: [], gone: [] })) });
		t.state.pages = [[raw("c1")]];
		await t.engine.collect({ force: true });
		const step = await t.engine.addDraft(commentId("youtube", "c1"), "중복 답글");
		if (!step.ok) throw new Error(step.reason);
		armed = true;
		const first = t.engine.send(step.draft.code, { by: "owner" });
		if (!first.ok) throw new Error(first.reason);
		expect(t.engine.store.replies()).toEqual([]);
		expect(t.engine.leaveUnsure()).toBe(0);
		expect(t.engine.send(step.draft.code, { by: "owner" })).toMatchObject({ ok: false, code: "already_sending" });
		gate.resolve({ comments: [], gone: [] });
		expect((await first.done).state).toBe("sent");
		expect(t.state.posted.map(p => p.text)).toEqual(["중복 답글"]);
	});
});

describe("comments.ts draft from the CLI", () => {
	test("a draft it makes is told to the gateway, so the open screen shows it", async () => {
		const a = setup([src()]);
		a.state.pages = [[raw("c1")]];
		await a.engine.collect({ force: true });
		const posts: { path: string; body?: unknown }[] = [];
		const exit = await commentsCli(["draft", commentId("youtube", "c1")], { engineOf: () => a.engine, inbox: join(dir, "inbox.jsonl"), print: () => undefined, hub: { post: async (path, body) => (posts.push({ path, body }), { status: 200 }) } });
		expect(exit).toBe(0);
		expect(posts).toEqual([{ path: "/api/comments/changed", body: { threads: [{ source: "youtube", thread: "p1" }], mails: [], sent: [] } }]);
	});
});

describe("cross-process store locking", () => {
	test("concurrent child processes writing drafts, replies and comments lose no records", async () => {
		const storeMod = join(import.meta.dir, "store.ts");
		const script = `
			import { createStore } from ${JSON.stringify(storeMod)};
			const [dir, tag] = process.argv.slice(1);
			const s = createStore(dir);
			for (let i = 0; i < 20; i++) {
				const id = tag + "-" + i;
				s.addComments([{ id: "cm:youtube:" + id, source: "youtube", native: id, thread: "p1", author: "A", text: "hi " + id, postTitle: "P", at: i + 1, mine: false, collector: tag }]);
				s.putDraft({ code: "D" + id, commentId: "cm:youtube:" + id, source: "youtube", thread: "p1", text: "t " + id, status: "pending", created: i + 1, changes: [], clean: true, notes: [] });
				s.putReply({ id: "send:cm:youtube:" + id, commentId: "cm:youtube:" + id, source: "youtube", thread: "p1", text: "t " + id, state: "sent", at: i + 1, draft: "D" + id, via: "owner", collector: tag });
			}
		`;
		const run = (tag: string) => Bun.spawn([process.execPath, "-e", script, dir, tag], { env: { ...process.env, DOTZ_DIR: dir }, stdout: "pipe", stderr: "pipe" });
		const [a, b] = [run("a"), run("b")];
		expect(await Promise.all([a.exited, b.exited])).toEqual([0, 0]);
		const t = setup([src()]);
		expect(t.engine.store.comments()).toHaveLength(40);
		expect(t.engine.store.drafts()).toHaveLength(40);
		expect(t.engine.store.replies()).toHaveLength(40);
	}, 60_000);
});

describe("corrupted non-array store JSON and status helpers", () => {
	test("non-array JSON in comments/drafts/replies and non-array cursor queue degrade safely without throwing", async () => {
		const t = setup([src({ autoDraft: true, autoSince: 0 })]);
		writeFileSync(join(dir, "comments.json"), JSON.stringify({ broken: true }));
		writeFileSync(join(dir, "drafts.json"), JSON.stringify({ broken: true }));
		writeFileSync(join(dir, "replies.json"), JSON.stringify("not-an-array"));
		writeFileSync(join(dir, "cursors.json"), JSON.stringify({ youtube: { queue: "bad-queue" } }));
		expect(t.engine.store.comments()).toEqual([]);
		expect(t.engine.store.drafts()).toEqual([]);
		expect(t.engine.store.replies()).toEqual([]);
		t.state.pages = [[raw("c1")]];
		const out = await t.engine.collect({ force: true });
		expect(out.added).toHaveLength(1);
		expect(out.drafted).toHaveLength(1);
	});

	test("sentToday counts today's sent replies per app and ignores older or failed replies", async () => {
		const today = Date.parse("2026-10-23T14:00:00+09:00");
		const t = setup([src(), src({ key: "site-blog", kind: "website", label: "블로그" })], { clock: () => today });
		t.engine.store.putReply({ id: "r1", commentId: "cm:youtube:c1", source: "youtube", thread: "p1", text: "ok", state: "sent", at: Date.parse("2026-10-23T09:00:00+09:00"), draft: "D1", via: "owner", collector: "m" });
		t.engine.store.putReply({ id: "r2", commentId: "cm:youtube:c2", source: "youtube", thread: "p1", text: "old", state: "sent", at: Date.parse("2026-10-22T23:59:00+09:00"), draft: "D2", via: "owner", collector: "m" });
		t.engine.store.putReply({ id: "r3", commentId: "cm:youtube:c3", source: "youtube", thread: "p1", text: "fail", state: "failed", at: Date.parse("2026-10-23T10:00:00+09:00"), draft: "D3", via: "owner", collector: "m" });
		t.engine.store.putReply({ id: "r4", commentId: "cm:site-blog:c4", source: "site-blog", thread: "p1", text: "ok", state: "sent", at: Date.parse("2026-10-23T11:00:00+09:00"), draft: "D4", via: "rule", collector: "m" });
		expect(t.engine.sentToday(today)).toEqual({ youtube: 1, site: 1 });
	});

	test("connectionIssues detects login-expired pending replies and cursor errors on watched sources", () => {
		const t = setup([src(), src({ key: "site-blog", kind: "website", label: "블로그" }), src({ key: "site-off", kind: "website", label: "안봄", watch: [] })]);
		t.engine.store.putDraft({ code: "DYT1", commentId: "cm:youtube:c1", source: "youtube", thread: "p1", text: "답", status: "pending", created: NOW, changes: [], clean: true, notes: [] });
		t.engine.store.putReply({ id: "send:cm:youtube:c1", commentId: "cm:youtube:c1", source: "youtube", thread: "p1", text: "답", state: "failed", code: "login_expired", reason: "유튜브 로그인이 풀렸어요", at: NOW, draft: "DYT1", via: "owner", collector: "m" });
		t.engine.store.setCursor("site-blog", { ranAt: NOW, error: "502 bad gateway" });
		t.engine.store.setCursor("site-off", { ranAt: NOW, error: "401 unauthorized" });
		const issues = t.engine.connectionIssues("Asia/Seoul");
		expect(issues.youtube).toMatchObject({ reason: "login", since: new Date(NOW).toISOString() });
		expect(issues.youtube!.hint).toContain("다시 로그인 필요");
		expect(issues.site).toMatchObject({ reason: "check", since: new Date(NOW).toISOString() });
		expect(issues.site!.hint).toContain("확인이 계속 실패해요");
		expect(Object.keys(issues).sort()).toEqual(["site", "youtube"]);

		// H6: a newer successful send on the same source auto-clears the older login_expired issue
		t.engine.store.putReply({ id: "send:cm:youtube:c2", commentId: "cm:youtube:c2", source: "youtube", thread: "p1", text: "답2", state: "sent", at: NOW + 10_000, draft: "DYT2", via: "owner", collector: "m" });
		const after = t.engine.connectionIssues("Asia/Seoul");
		expect(after.youtube).toBeUndefined();
		expect(Object.keys(after)).toEqual(["site"]);

		// A login_expired failure newer than the latest successful send still reports
		t.engine.store.putDraft({ code: "DYT3", commentId: "cm:youtube:c3", source: "youtube", thread: "p1", text: "답3", status: "pending", created: NOW + 20_000, changes: [], clean: true, notes: [] });
		t.engine.store.putReply({ id: "send:cm:youtube:c3", commentId: "cm:youtube:c3", source: "youtube", thread: "p1", text: "답3", state: "failed", code: "login_expired", reason: "유튜브 로그인이 풀렸어요", at: NOW + 20_000, draft: "DYT3", via: "owner", collector: "m" });
		expect(t.engine.connectionIssues("Asia/Seoul").youtube).toMatchObject({ reason: "login", since: new Date(NOW + 20_000).toISOString() });
	});
});

describe("watch-to-gateway settled sync & child platformStop", () => {
	test("watch run() forwards settled draft codes & draftThreads to POST /api/comments/changed, which broadcasts comment_draft, reply, and invokes onSettled", async () => {
		let now = NOW;
		const recheckReplies: RawComment[] = [];
		const t = setup([src({ everyMin: 1 })], { clock: () => now, recheck: async () => ({ comments: recheckReplies, gone: [] }) });
		t.state.pages = [[raw("c1", { at: NOW - 2000 })]];
		await t.engine.collect({ force: true });
		const added = await t.engine.addDraft(commentId("youtube", "c1"), "감사합니다");
		if (!added.ok) throw new Error(added.reason);

		now += 3 * 60_000;
		recheckReplies.push(raw("c1.own", { parent: "c1", author: "나", mine: true, text: "직접 답글", at: NOW - 1000 }));
		const posted: { threads: unknown[]; mails: string[]; sent: string[]; settled: string[]; draftThreads: unknown[] }[] = [];
		await runWatch(dir, t.engine, async (threads, mails, sent, settled, draftThreads) => {
			posted.push({ threads, mails, sent, settled, draftThreads });
		});
		expect(posted).toHaveLength(1);
		expect(posted[0]!).toMatchObject({ settled: [added.draft.code], draftThreads: [{ source: "youtube", thread: "p1" }] });

		const webEvents: Record<string, unknown>[] = [];
		let settledHits = 0;
		const web = createCommentsWeb({ engine: t.engine, broadcast: e => void webEvents.push(e), onSettled: () => void settledHits++ });
		const res = await web.route(new Request("http://local/api/comments/changed", { method: "POST", body: JSON.stringify(posted[0]) }), new URL("http://local/api/comments/changed"), ["api", "comments", "changed"]);
		expect(res?.status).toBe(200);
		expect(settledHits).toBe(1);
		expect(webEvents).toContainEqual({ kind: "comment_draft", source: "youtube", thread: "p1" });
		expect(webEvents).toContainEqual({ kind: "reply", ref: added.draft.code });
	});

	test("platformStop on a child YouTube comment settles the pending draft to external answered immediately", async () => {
		let armed = false;
		const t = setup([src()], { recheck: async () => (armed ? { comments: [raw("r_own", { parent: "top1", author: "나", mine: true, text: "직접 달았어요", at: NOW })], gone: [] } : { comments: [], gone: [] }) });
		t.state.pages = [[raw("top1", { at: NOW - 5000 }), raw("child1", { parent: "top1", at: NOW - 1000 })]];
		await t.engine.collect({ force: true });
		const added = await t.engine.addDraft(commentId("youtube", "child1"), "답글 초안");
		if (!added.ok) throw new Error(added.reason);
		armed = true;
		const s = t.engine.send(added.draft.code, { by: "owner" });
		if (!s.ok) throw new Error(s.reason);
		expect(await s.done).toMatchObject({ state: "failed", code: "stale" });
		expect(t.state.posted).toEqual([]);
		expect(t.engine.store.drafts().find(d => d.code === added.draft.code)).toMatchObject({ status: "answered", closedReason: "answered-on-platform", closedAt: NOW, closedHow: "external" });
	});
});
