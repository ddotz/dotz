// A comment source's fixed reply / mail template (SourceConfig.template, off by default): the engine uses the text as is (the model never writes or rewrites it),
// the riding mail keeps what step 1 stores and passes the one check of step 3 (`rec.check`), a banned phrase in a template is a warning when it is saved.
// Everything is injected: nothing is posted or sent.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ACCOUNT_HELD } from "../../features/reply-drafts/lib/flow.ts";
import { toneFile } from "../../features/reply-drafts/lib/settings.ts";
import { getDraft } from "../../features/reply-drafts/lib/store.ts";
import { enable, fakeModel, j, setupEnv } from "../../features/reply-drafts/test/helpers.ts";
import { type CommentAdapter, type SourceConfig } from "./contract.ts";
import { createEngine } from "./engine.ts";
import { realMailLink } from "./mail-link.ts";

const env = setupEnv();
const lib = mkdtempSync(join(tmpdir(), "tpl-lib-"));
afterAll(() => {
	env.cleanup();
	rmSync(lib, { recursive: true, force: true });
});

const NOW = Date.parse("2026-11-26T00:00:00.000Z");
const ASKS = "문서 부탁드립니다. a@example.com 입니다";
const BOX_RULE = "메일함A는 두 줄로 답해요";
const TEMPLATE = { reply: "{author}님, 메일로 보내드릴게요", mail: "{author}님, {title} 자료 보내드려요" };
const mailJson = (body: string) => j({ action: "draft", reason: "asks", to: "a@example.com", subject: "자료", body, questions: [] });

let dirs: string[] = [];
beforeEach(() => {
	for (const p of [join(env.dir, "custom")]) rmSync(p, { force: true, recursive: true });
	enable(env, { attachFolders: { mail: lib } });
	mkdirSync(join(env.dir, "custom"), { recursive: true });
	writeFileSync(join(env.dir, "custom", "mailboxes.json"), JSON.stringify({ rev: 1, accounts: { mail: { boxes: [{ id: "base", name: "일반", base: true }, { id: "b-a", name: "메일함A", how: BOX_RULE, conds: { from: ["a@example.com"], subj: [], body: [], src: [] } }] } }, pins: {} }));
	for (const file of [toneFile({ app: "mail", room: "b-a" }), toneFile({ app: "mail" })]) {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "## 예시\n\n- 네 보내드렸어요\n\n## 금지\n\n- 무조건\n");
	}
});
afterEach(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
	dirs = [];
});

// One source of a fake platform with one material-request comment; the mail link is the real one (a compose draft of the reply-drafts store).
function world(template: SourceConfig["template"], mailBody = "자료 드려요", opts: { judge?: ReturnType<typeof fakeModel>; run?: () => Promise<{ code: number; stdout: string; stderr: string }> } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "tpl-"));
	dirs.push(dir);
	const source: SourceConfig = { key: "youtube", kind: "youtube", label: "유튜브 댓글", watch: ["*"], autoDraft: true, autoMail: true, mailApp: "mail", ...(template ? { template } : {}) };
	writeFileSync(join(dir, "config.json"), JSON.stringify({ enabled: true, sources: { youtube: source } }));
	const adapter: CommentAdapter = {
		kind: "youtube",
		list: async () => ({ comments: [{ native: "c1", thread: "p1", author: "팬", text: ASKS, postTitle: "글A", at: NOW - 1000 }], cursor: "1" }),
		reply: async () => ({ ok: true, ref: "r1" }),
		posts: async () => [],
	};
	const writer = fakeModel([mailJson(mailBody)]);
	const replier = fakeModel([j({ action: "draft", reason: "asks", to: "", body: "모델이 쓴 답글", questions: [] })]);
	const link = realMailLink({ call: writer.call, ...(opts.judge ? { judge: opts.judge.call } : {}), run: opts.run ?? (async () => ({ code: 1, stdout: "", stderr: "" })) });
	const engine = createEngine({ dir, now: () => NOW, collector: "mac-a", adapters: { youtube: adapter }, model: async (system, user) => ({ text: await replier.call(system, user) }), style: () => ({ rules: [], corrections: [], forbidden: ["무조건"], samples: [] }), mail: link });
	const drafted = async () => {
		await engine.collect({ force: true });
		const d = engine.store.drafts().find(x => x.status === "pending")!;
		return { d, mail: getDraft(d.mail!)! };
	};
	return { engine, link, writer, replier, drafted };
}

describe("a template-made riding mail", () => {
	test("revised, it keeps the request text, the post title and the mailbox rule of its first write", async () => {
		const t = world(TEMPLATE);
		const { d, mail } = await t.drafted();
		expect(mail.body).toBe("팬님, 글A 자료 보내드려요");
		expect(mail.box).toBe("b-a");
		const r = await t.engine.revise(d.code, "더 짧게", "mail");
		if (!r.ok) throw new Error(r.reason);
		const prompt = t.writer.calls.at(-1)!.user;
		for (const s of [ASKS, "글A", "무조건", "request for material"]) expect(prompt).toContain(s);
		const revised = getDraft(r.draft.mail!)!;
		expect(revised.box).toBe("b-a");
		expect(revised.request).toBe(ASKS);
	});
});

describe("saving a template", () => {
	test("with a phrase the target's rules ban warns, and a clean one does not", () => {
		const t = world(undefined);
		t.engine.update("youtube", { template: { reply: "무조건 보내드려요", mail: "{author}님, 무조건 드려요" } });
		expect(t.engine.templateWarnings("youtube")).toEqual(["답글 틀에 금지 표현이 있어요: 무조건", "메일 틀에 금지 표현이 있어요: 무조건"]);
		t.engine.update("youtube", { template: TEMPLATE });
		expect(t.engine.templateWarnings("youtube")).toEqual([]);
	});
});

describe("a template-made draft and a model-made draft", () => {
	test("leave the same check result, and no model call writes the template text", async () => {
		const banned = { reply: "{author}님, 무조건 보내드려요", mail: "{author}님, 무조건 드려요" };
		const fixed = world(banned);
		const made = await fixed.drafted();
		const written = world(undefined, "팬님, 무조건 드려요");
		const model = await written.drafted();
		expect(made.mail.check).toEqual({ refuse: [], warn: ["it uses the forbidden expression '무조건'"], judged: [] });
		expect(made.mail.check).toEqual(model.mail.check);
		expect(made.mail.body).toBe("팬님, 무조건 드려요");
		expect(made.d.text).toBe("팬님, 무조건 보내드려요");
		expect(made.d.notes.filter(n => n.includes("무조건"))).toHaveLength(2);
		expect(fixed.writer.calls).toEqual([]);
		expect(fixed.replier.calls).toEqual([]);
		expect(written.writer.calls.length).toBeGreaterThan(0);
	});

	test("when a fixed reply template is active, draftRun skips pairs.load similarity scan while preserving styleOf", async () => {
		const { spyOn } = await import("bun:test");
		const pastMod = await import("./past.ts");
		let pairLoads = 0;
		const spy = spyOn(pastMod, "loadCommentPairs").mockImplementation((() => (pairLoads++, [])) as never);
		try {
			const t = world({ reply: "{author}님, 무조건 보내드릴게요" });
			const made = await t.drafted();
			expect(pairLoads).toBe(0);
			expect(made.d.notes.some(n => n.includes("무조건"))).toBe(true);
		} finally {
			spy.mockRestore();
		}
	});

	test("fixed mail template skips style-judge even when mailbox tone has standing rules while preserving deterministic bans, attachment checks, and account hold", async () => {
		const rule = "신분이 애매하면 중립형으로 쓴다";
		for (const file of [toneFile({ app: "mail", room: "b-a" }), toneFile({ app: "mail" })]) {
			writeFileSync(file, `## 말투\n\n- ${rule}\n\n## 예시\n\n- 네 보내드렸어요\n\n## 금지\n\n- 무조건\n`);
		}
		const judgeViolation = j({ violations: [{ rule: 1, quote: "선생님 안녕하세요:)", why: "중립형 아님" }] });
		const judge = fakeModel([judgeViolation]);
		const clean = world({ reply: "{author}님, 보내드릴게요", mail: "선생님 안녕하세요:)\n\n요청주신 {title} 자료 파일 보내드려요" }, "자료 드려요", { judge, run: async () => ({ code: 0, stdout: "one@example.com\ntwo@example.com\n", stderr: "" }) });
		const made = await clean.drafted();
		expect(judge.calls).toEqual([]);
		expect(clean.writer.calls).toEqual([]);
		expect(made.mail.check).toEqual({ refuse: [], warn: [], judged: [] });
		expect(made.d.notes.some(n => n.includes("말투 조건과 달라 보여요"))).toBe(false);
		expect(made.mail.libraryMiss).toBe(true);
		expect(clean.link.issues!(made.mail.id).length).toBeGreaterThan(0);
		expect(clean.link.lint!(made.mail.id).join("\n")).toContain(ACCOUNT_HELD);
		expect(clean.link.view(made.mail.id)?.notes?.join("\n")).toContain(ACCOUNT_HELD);

		const banJudge = fakeModel([judgeViolation]);
		const banned = world({ reply: "{author}님, 보내드릴게요", mail: "선생님 안녕하세요:)\n\n무조건 {title} 자료 보내드려요" }, "자료 드려요", { judge: banJudge });
		const bannedMade = await banned.drafted();
		expect(banJudge.calls).toEqual([]);
		expect(banned.writer.calls).toEqual([]);
		expect(bannedMade.mail.check).toEqual({ refuse: [], warn: ["it uses the forbidden expression '무조건'"], judged: [] });
		expect(bannedMade.d.notes.some(n => n.includes("무조건"))).toBe(true);
		expect(bannedMade.d.notes.some(n => n.includes("말투 조건과 달라 보여요"))).toBe(false);

		const directJudge = fakeModel([judgeViolation]);
		const directLink = realMailLink({ judge: directJudge.call, run: async () => ({ code: 1, stdout: "", stderr: "" }) });
		const direct = await directLink.compose({ app: "mail", to: "a@example.com", subject: "글A 자료 보내드립니다", body: "선생님 안녕하세요:)\n\n요청주신 글A 자료 보내드려요", request: ASKS, postTitle: "글A" });
		if (!direct.ok) throw new Error(direct.reason);
		expect(directJudge.calls).toHaveLength(1);
		expect(getDraft(direct.id)!.check!.judged).toEqual([`말투 조건과 달라 보여요: ${rule}`]);
	});

	test("engine.addDraft with linked mail skips style-judge when no request is given while preserving deterministic checks", async () => {
		const rule = "신분이 애매하면 중립형으로 쓴다";
		for (const file of [toneFile({ app: "mail", room: "b-a" }), toneFile({ app: "mail" })]) {
			writeFileSync(file, `## 말투\n\n- ${rule}\n\n## 예시\n\n- 네 보내드렸어요\n\n## 금지\n\n- 무조건\n`);
		}
		const judgeViolation = j({ violations: [{ rule: 1, quote: "선생님 안녕하세요:)", why: "중립형 아님" }] });
		const judge = fakeModel([judgeViolation]);
		const t = world(undefined, "자료 드려요", { judge });
		await t.engine.collect({ force: true });
		const comment = t.engine.store.comments()[0]!;
		const clean = await t.engine.addDraft(comment.id, "메일로 보내드려요", undefined, { app: "mail", to: "a@example.com", subject: "곡A 자료", body: "선생님 안녕하세요:)\n\n곡A 자료 보내드려요" });
		if (!clean.ok) throw new Error(clean.reason);
		expect(judge.calls).toEqual([]);
		const mailRec = getDraft(clean.draft.mail!)!;
		expect(mailRec.item.text).toBe("");
		expect(mailRec.check).toEqual({ refuse: [], warn: [], judged: [] });

		const banned = await t.engine.addDraft(comment.id, "메일로 보내드려요", undefined, { app: "mail", to: "a@example.com", subject: "곡A 자료", body: "선생님 안녕하세요:)\n\n무조건 곡A 자료 보내드려요" });
		if (!banned.ok) throw new Error(banned.reason);
		expect(judge.calls).toEqual([]);
		expect(getDraft(banned.draft.mail!)!.check).toEqual({ refuse: [], warn: ["it uses the forbidden expression '무조건'"], judged: [] });
	});

	test("a riding mail past 1200 chars blocks comment autoSend, warns on the card, and still sends via asIs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tpl-len-"));
		dirs.push(dir);
		const longBody = "가".repeat(1243);
		const source: SourceConfig = { key: "youtube", kind: "youtube", label: "유튜브 댓글", watch: ["*"], autoDraft: true, autoMail: true, mailApp: "mail", autoSend: { on: true, match: ["."], max_per_day: 5 }, template: { reply: "{author}님, 메일로 보내드릴게요", mail: longBody } };
		writeFileSync(join(dir, "config.json"), JSON.stringify({ enabled: true, sources: { youtube: source } }));
		let posted = 0;
		const adapter: CommentAdapter = {
			kind: "youtube",
			list: async () => ({ comments: [{ native: "c1", thread: "p1", author: "팬", text: ASKS, postTitle: "글A", at: NOW - 1000 }], cursor: "1" }),
			reply: async () => (++posted, { ok: true, ref: "r1" }),
			posts: async () => [],
		};
		let mailed = 0;
		const link = realMailLink({ send: async () => (++mailed, { ok: true, message: "메일을 보냈어요" }), run: async () => ({ code: 1, stdout: "", stderr: "" }) });
		const engine = createEngine({ dir, now: () => NOW, collector: "mac-a", adapters: { youtube: adapter }, style: () => ({ rules: [], corrections: [], forbidden: [], samples: [] }), mail: link });
		const out = await engine.collect({ force: true });
		expect(out.sent).toEqual([]);
		expect(posted).toBe(0);
		expect(mailed).toBe(0);
		const d = engine.store.drafts().find(x => x.status === "pending")!;
		expect(d.clean).toBe(false);
		expect(d.notes).toContain("확인: 본문이 1243자예요 (최대 1200자)");
		expect(link.issues!(d.mail!)).toContain("본문이 1243자예요 (최대 1200자)");
		expect(link.lint!(d.mail!)).toEqual([]);

		const held = engine.send(d.code, { by: "owner" });
		expect(held).toMatchObject({ ok: false, code: "attach_mismatch" });
		expect(posted).toBe(0);

		const sent = engine.send(d.code, { by: "owner", asIs: true });
		expect(sent.ok).toBe(true);
		if (sent.ok) {
			const rep = await sent.done;
			expect(rep.state).toBe("sent");
			expect(rep.mail?.state).toBe("sent");
		}
		expect(posted).toBe(1);
		expect(mailed).toBe(1);
	});
});
