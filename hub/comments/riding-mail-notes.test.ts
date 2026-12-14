import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { toneFile } from "../../features/reply-drafts/lib/settings.ts";
import { getDraft, patchDraft } from "../../features/reply-drafts/lib/store.ts";
import { enable, fakeModel, j, setupEnv } from "../../features/reply-drafts/test/helpers.ts";
import { type CommentAdapter, type SourceConfig } from "./contract.ts";
import { createEngine } from "./engine.ts";
import { realMailLink } from "./mail-link.ts";

const env = setupEnv();
const lib = mkdtempSync(join(tmpdir(), "mail-notes-lib-"));
afterAll(() => {
	env.cleanup();
	rmSync(lib, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-15T00:00:00.000Z");
const ASKS = "자료 부탁드립니다. fan@example.com 입니다";
const mailJson = (body: string) => j({ action: "draft", reason: "asks", to: "fan@example.com", subject: "자료 보내드립니다", body, questions: [] });
const replyJson = (body: string) => j({ action: "draft", reason: "asks", to: "", body, questions: [] });

let dirs: string[] = [];
beforeEach(() => {
	for (const p of [join(env.dir, "custom")]) rmSync(p, { force: true, recursive: true });
	enable(env, { attachFolders: { mail: lib } });
	mkdirSync(join(env.dir, "custom"), { recursive: true });
	const file = toneFile({ app: "mail" });
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "## 예시\n\n- 안녕하세요, 자료 보내드립니다.\n\n## 금지\n\n- 무조건\n- 절대\n");
});
afterEach(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
	dirs = [];
});

function setupWorld(mailResponses: string[], replyBody = "자료 보내드려요 😊") {
	const dir = mkdtempSync(join(tmpdir(), "mail-notes-"));
	dirs.push(dir);
	const source: SourceConfig = { key: "youtube", kind: "youtube", label: "댓글", watch: ["*"], autoDraft: true, autoMail: true, mailApp: "mail" };
	writeFileSync(join(dir, "config.json"), JSON.stringify({ enabled: true, sources: { youtube: source } }));
	const adapter: CommentAdapter = {
		kind: "youtube",
		list: async () => ({ comments: [{ native: "c1", thread: "p1", author: "팬", text: ASKS, postTitle: "글A", at: NOW - 1000 }], cursor: "1" }),
		reply: async () => ({ ok: true, ref: "r1" }),
		posts: async () => [],
	};
	const writer = fakeModel(mailResponses.map(mailJson));
	const replier = fakeModel([replyJson(replyBody), replyJson(replyBody)]);
	const link = realMailLink({ call: writer.call, run: async () => ({ code: 1, stdout: "", stderr: "" }) });
	const engine = createEngine({
		dir,
		now: () => NOW,
		collector: "mac-a",
		adapters: { youtube: adapter },
		model: async (system, user) => ({ text: await replier.call(system, user) }),
		judge: async () => ({ text: JSON.stringify({ violations: [{ rule: 1, quote: replyBody, why: "이모지" }] }) }),
		style: () => ({ standing: ["감사 댓글에는 이모지를 붙이지 않는다"], rules: [], corrections: [], forbidden: [], samples: [] }),
		mail: link,
	});
	return { engine, link };
}

describe("riding-mail check warnings on parent comment draft", () => {
	test("revising the riding mail removes stale mail style/check warning while preserving reply-originated warning", async () => {
		const t = setupWorld(["무조건 보내드립니다.", "무조건 보내드립니다.", "안녕하세요.\n\n요청하신 자료 보내드립니다."]);
		await t.engine.collect({ force: true });
		const d = t.engine.store.drafts().find(x => x.status === "pending")!;
		const mailRec = getDraft(d.mail!)!;
		const styleWarn = "말투 조건과 달라 보여요: 문단마다 빈 줄을 넣어야 해요";
		patchDraft(mailRec.id, { check: { refuse: [], warn: [...(mailRec.check?.warn ?? []), styleWarn], judged: [styleWarn] } });
		t.engine.store.putDraft({ ...d, notes: [...d.notes, `확인: ${styleWarn}`] });

		const before = t.engine.store.drafts().find(x => x.code === d.code)!;
		expect(before.notes).toContain("확인: 말투 조건과 달라 보여요: 감사 댓글에는 이모지를 붙이지 않는다");
		expect(before.notes.some(n => n.includes("무조건"))).toBe(true);
		expect(before.notes).toContain(`확인: ${styleWarn}`);

		const r = await t.engine.revise(d.code, "빈 줄 넣고 깔끔하게 고쳐줘", "mail");
		if (!r.ok) throw new Error(r.reason);
		expect(r.draft.notes).toContain("확인: 말투 조건과 달라 보여요: 감사 댓글에는 이모지를 붙이지 않는다");
		expect(r.draft.notes.some(n => n.includes("무조건"))).toBe(false);
		expect(r.draft.notes).not.toContain(`확인: ${styleWarn}`);
	});

	test("revising the riding mail replaces an old mail warning with a newly introduced mail warning", async () => {
		const t = setupWorld(["무조건 보내드립니다.", "무조건 보내드립니다.", "절대 잊지 말고 확인해 주세요.", "절대 잊지 말고 확인해 주세요."]);
		await t.engine.collect({ force: true });
		const d = t.engine.store.drafts().find(x => x.status === "pending")!;
		expect(d.notes.some(n => n.includes("무조건"))).toBe(true);
		expect(d.notes.some(n => n.includes("절대"))).toBe(false);

		const r = await t.engine.revise(d.code, "다시 써줘", "mail");
		if (!r.ok) throw new Error(r.reason);
		expect(r.draft.notes.some(n => n.includes("무조건"))).toBe(false);
		expect(r.draft.notes.some(n => n.includes("절대"))).toBe(true);
		expect(r.draft.notes).toContain("확인: 말투 조건과 달라 보여요: 감사 댓글에는 이모지를 붙이지 않는다");
	});

	test("direct mail edit via edit and editBundle removes stale mail warning while keeping reply warning", async () => {
		const t1 = setupWorld(["무조건 보내드립니다."]);
		await t1.engine.collect({ force: true });
		const d1 = t1.engine.store.drafts().find(x => x.status === "pending")!;
		expect(d1.notes.some(n => n.includes("무조건"))).toBe(true);

		const e1 = t1.engine.edit(d1.code, "안녕하세요.\n\n자료 보내드립니다.", "mail");
		expect(e1.ok).toBe(true);
		const after1 = t1.engine.store.drafts().find(x => x.code === d1.code)!;
		expect(after1.notes.some(n => n.includes("무조건"))).toBe(false);
		expect(after1.notes).toContain("확인: 말투 조건과 달라 보여요: 감사 댓글에는 이모지를 붙이지 않는다");

		const t2 = setupWorld(["무조건 보내드립니다."]);
		await t2.engine.collect({ force: true });
		const d2 = t2.engine.store.drafts().find(x => x.status === "pending")!;
		expect(d2.notes.some(n => n.includes("무조건"))).toBe(true);

		const e2 = await t2.engine.editBundle(d2.code, { edits: [{ part: "mail", text: "안녕하세요.\n\n자료 보내드립니다." }] });
		expect(e2.ok).toBe(true);
		const after2 = t2.engine.store.drafts().find(x => x.code === d2.code)!;
		expect(after2.notes.some(n => n.includes("무조건"))).toBe(false);
		expect(after2.notes).toContain("확인: 말투 조건과 달라 보여요: 감사 댓글에는 이모지를 붙이지 않는다");
	});
});
