// A send card the session writes by hand becomes a draft of the reply store: the card the owner reads, the text the store keeps and the text the
// sender gets are one text (hub/approval-queue.ts storeCard, on the post path of every send-approval card).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import fc from "fast-check";
import { setupEnv } from "../features/reply-drafts/test/helpers.ts";
import { runDraft } from "../features/reply-drafts/bin/draft.ts";
import { paths } from "../features/reply-drafts/lib/settings.ts";
import { stagedFiles, stagedName } from "../features/reply-drafts/lib/staged.ts";
import { getDraft, listDrafts } from "../features/reply-drafts/lib/store.ts";
import { mailHash } from "../features/reply-drafts/lib/view.ts";
import { storeCard } from "./approval-queue.ts";
import { approvalHash } from "./approval-send.ts";
import { appendSealed } from "./approval-seal.ts";
import { draftApprovalBlock, parseDraftApproval } from "./draft-approval.ts";
import { HOME } from "./config.ts";
import { emit } from "./events.ts";
import { postMail, type MailDeps } from "./mail.ts";
import { listNotices } from "./notices.ts";
import { out } from "./outbound.ts";
import { createReplyActions, type OpenCard, type ReplyDeps } from "./reply-actions.ts";
import type { DraftView, ReplyAdapter } from "./reply-types.ts";

const env = setupEnv();
afterAll(env.cleanup);

const mailDeps: MailDeps = { createThread: async () => ({ id: "143000000000000001" }), send: async () => undefined, mailChannel: async () => undefined, discordOn: false, emit: e => emit("inbox", e as Parameters<typeof emit>[1]), wake: () => undefined };
let seq = 0;
const incoming = async () => (await postMail({ source: "zele", id: `msc${++seq}`, subject: "점검 결과 부탁드립니다", from: "Kim <kim@example.com>", to: "me@example.com", account: "me@example.com", body: "점검 결과 보내 주세요" }, mailDeps)).key;
const SUBJECT = "Re: 점검 결과 부탁드립니다";
const handCard = (ref: string, body: string, to = "kim@example.com", subject = SUBJECT) => `[ask] 답장 초안이에요\n${draftApprovalBlock({ to, toLabel: "받는이", subject, body, ref, question: "이 답장 보낼까요?" })}`;
const openCards = (conv: string) => listNotices(500).items.filter((n: any) => n.decision?.state === "open" && n.decision.to === conv);

test("(a) a hand-written card in a mail conversation becomes a store draft and the card posted is the store's block", async () => {
	const key = await incoming();
	const conv = `mail:${key}`;
	await out(conv, handCard("mail:hand1", "확인해 보고 말씀드릴게요.\n감사합니다."));
	const drafts = listDrafts().filter(d => d.ref === key);
	expect(drafts).toHaveLength(1);
	const rec = drafts[0]!;
	expect([rec.kind, rec.status, rec.compose ?? false, rec.source, rec.mailId.startsWith("compose-"), rec.account, rec.to, rec.subject, rec.body]).toEqual(["mail", "pending", false, "zele", false, "me@example.com", "kim@example.com", SUBJECT, "확인해 보고 말씀드릴게요.\n감사합니다."]);
	const open = openCards(conv);
	expect(open).toHaveLength(1);
	expect(open[0]!.decision!.draft!.ref).toBe(rec.id);
	expect(open[0]!.text).toContain(`(${rec.id})`);
	expect(open[0]!.text).not.toContain("mail:hand1");
});

test("(a2) a hand-written card on a plugin source's mail becomes a draft that answers through that source", async () => {
	const key = (await postMail({ source: "acme", id: "p1", subject: "일정 문의", from: "Park <park@example.com>", body: "일정 알려 주세요" }, mailDeps)).key;
	const conv = `mail:${key}`;
	await out(conv, handCard("mail:hand-p", "다음 주 화요일에 가능합니다.", "park@example.com", "Re: 일정 문의"));
	const rec = listDrafts().find(d => d.ref === key)!;
	expect([rec.source, rec.mailId, rec.compose ?? false, rec.body]).toEqual(["acme", "p1", false, "다음 주 화요일에 가능합니다."]);
	expect(openCards(conv)[0]!.decision!.draft!.ref).toBe(rec.id);
});

test("(b) outside a mail thread a card to one plain address becomes a new mail draft; any other card stays as written with one 확인 line", async () => {
	const posted: unknown[] = [];
	const deps = { hub: { post: async (path: string, body: unknown) => (posted.push([path, body]), { status: 200 }) } };
	const card = handCard("hand-new", "견적서 보내 드립니다.\n\n  - 항목 하나", "lee@example.com", "견적 문의");
	const stored = await storeCard("main", card, deps as never);
	const rec = listDrafts().find(d => d.compose && d.to === "lee@example.com")!;
	expect([rec.kind, rec.status, rec.app, rec.subject, rec.body]).toEqual(["mail", "pending", "mail", "견적 문의", "견적서 보내 드립니다.\n\n  - 항목 하나"]);
	expect(parseDraftApproval(stored)).toMatchObject({ ref: rec.id, body: rec.body });
	expect(posted).toHaveLength(1);
	// The same card again (a revised text) is the same draft.
	await storeCard("main", handCard("hand-new-2", "견적서를 다시 보내 드립니다.", "lee@example.com", "견적 문의"), deps as never);
	expect(listDrafts().filter(d => d.compose && d.to === "lee@example.com").map(d => [d.id, d.body])).toEqual([[rec.id, "견적서를 다시 보내 드립니다."]]);
	// Two recipients, or a mail the hub does not know: the card goes out as written, with the reason on one line.
	const before = listDrafts().length;
	const several = handCard("hand-two", "안녕하세요.", "a@example.com, b@example.com", "공지");
	const noted = await storeCard("main", several, deps as never);
	expect(noted.split("\n").filter(l => l.includes("확인:"))).toHaveLength(1);
	expect(noted.replace(/^-# 확인:.*\n/m, "")).toBe(several);
	const unknown = await storeCard("mail:zele-nope", handCard("hand-lost", "안녕하세요."), deps as never);
	expect(unknown).toContain("확인:");
	expect(listDrafts()).toHaveLength(before);
});

test("(c) a send is refused card_mismatch when the open card shows another body than the stored draft, and nothing is sent", async () => {
	const stored = "저장된 글이에요.\n둘째 줄";
	const view: DraftView = { item: "mail:k1", ref: "RAAAAAA", kind: "mail", app: "mail", label: "메일", conv: "mail:k1", at: 0, can: { send: true, revise: true, edit: true, drop: true, restore: true }, draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", text: stored } };
	const adapter: ReplyAdapter = { kind: "mail", get: async ref => (ref === view.ref ? view : undefined), list: async () => [view], target: () => ({ kind: "mail", lane: "mail:x" }), revise: async () => ({ ok: false, reason: { code: "revise_failed", text: "" } }), edit: async () => ({ ok: true }), drop: async () => ({ ok: true }), restore: async () => ({ ok: true }), markSent: async () => ({ ok: true }), ask: async ref => `[ask] 카드 (${ref})`, question: ref => `이 답장 보낼까요? (${ref})` };
	let sends = 0;
	const shown = (body: string): OpenCard => ({ ref: view.ref, conv: "mail:k1", notice: "n1", title: "t", hash: approvalHash(view), draft: { toLabel: "받는이", to: "kim@example.com", body } });
	let card = shown("카드에 보인 다른 글이에요.\n둘째 줄");
	const deps = {
		adapters: [adapter],
		sender: { enqueue: () => (sends++, true), cancel: () => "none", settle: () => undefined, forget: () => false, results: () => [] },
		recordPick: () => undefined,
		learning: { learn: async i => ({ ref: i.ref, state: "once", line: "", scope: "channel", scopeLabel: "이 앱", scopes: ["channel"], text: "이번만 반영했어요" }), shown: () => undefined, flip: async () => undefined },
		cards: { open: () => [card], replace: () => undefined, rewrite: () => undefined, repost: async () => undefined, close: () => undefined },
		toBot: async () => undefined,
		emit: () => undefined,
		log: () => undefined,
	} as unknown as ReplyDeps;
	const replies = createReplyActions(deps);
	const send = () => replies.act({ ref: view.ref, action: "send", hash: approvalHash(view) }, { surface: "web", login: "me" });
	const no = await send();
	expect(no.status).toBe(409);
	expect(no.body).toMatchObject({ ok: false, code: "card_mismatch" });
	expect(sends).toBe(0);
	card = shown(stored);
	expect((await send()).status).toBe(200);
	expect(sends).toBe(1);
});

test("(d) a revised hand-written card is the same store draft and the one open card, not a second", async () => {
	const key = await incoming();
	const conv = `mail:${key}`;
	await out(conv, handCard("mail:hand2", "처음 쓴 글이에요."));
	const first = listDrafts().find(d => d.ref === key)!;
	await out(conv, handCard("mail:hand2b", "고친 글이에요.\n하나 더 고쳤어요."));
	expect(listDrafts().filter(d => d.ref === key).map(d => [d.id, d.body, d.status])).toEqual([[first.id, "고친 글이에요.\n하나 더 고쳤어요.", "pending"]]);
	const open = openCards(conv);
	expect(open).toHaveLength(1);
	expect(open[0]!.decision!.draft!.ref).toBe(first.id);
	expect(open[0]!.text).toContain("고친 글이에요.");
	expect(open[0]!.text).not.toContain("처음 쓴 글이에요.");
});

test("(e) indentation, blank lines and a line with leading spaces are the same in the card, the store and the body the sender gets", async () => {
	const key = await incoming();
	const conv = `mail:${key}`;
	const body = "첫 줄이에요.\n\n둘째 문단이에요.\n  - 항목 하나\n    - 하위 항목\n\n끝이에요.";
	await out(conv, handCard("mail:hand3", body));
	const rec = listDrafts().find(d => d.ref === key)!;
	expect(rec.body).toBe(body);
	expect(parseDraftApproval(openCards(conv)[0]!.text)?.body).toBe(body);
	appendSealed(paths.inbox(), { ts: new Date(Date.now() + 5000).toISOString(), kind: "message", source: "web", channel: conv, author: "owner", text: "보내기", picks: [{ q: `이 답장 보낼까요? (${rec.id})`, n: 1, label: "보내기", hash: mailHash(getDraft(rec.id)!) }] });
	const sent: string[] = [];
	const r = await runDraft(["send", rec.id], "", { send: async (d: { body: string }) => (sent.push(d.body), { ok: true as const, message: "sent (fake)" }), hub: { post: async () => ({ status: 200 }) } } as never);
	expect(r.code).toBe(0);
	expect(sent).toEqual([body]);
});

const fileDir = join(mkdtempSync(join(tmpdir(), "dotz-card-files-")), "교실수업&연습 자료집,음원");
mkdirSync(fileDir, { recursive: true });
afterAll(() => rmSync(dirname(fileDir), { recursive: true, force: true }));
const fileAt = (name: string, bytes = "pdf bytes") => (writeFileSync(join(fileDir, name), bytes), join(fileDir, name));
const SCORE = "(표시 추가)겨울노래2탄_자료집(별도).pdf";
const fileCard = (ref: string, to: string, subject: string, files: string[], body = "요청하신 자료 보내 드립니다.") => `[ask] 메일 초안이에요\n${draftApprovalBlock({ to, toLabel: "받는이", subject, body, attachments: files.map(name => ({ name, size: 2429508 })), ref, question: "이대로 보낼까?" })}`;
const hubDeps = { hub: { post: async () => ({ status: 200 }) } } as never;

test("(f) the files a hand-written card names in 첨부 and [file] lines are on its new mail draft, and the stored card lists them", async () => {
	const path = fileAt(SCORE);
	const stored = await storeCard("ch:100200300400500600", `${fileCard("mail:1a2b3c4d5e6f7a8b.1", "yu@example.com", "겨울노래 2탄 자료", [SCORE])}\n[file] ${path}`, hubDeps);
	const rec = listDrafts().find(d => d.compose && d.to === "yu@example.com")!;
	expect(stagedFiles(rec.id).map(f => [f.name, f.size])).toEqual([[SCORE, 9]]);
	expect(parseDraftApproval(stored)).toMatchObject({ ref: rec.id, attachments: [{ name: SCORE }] });
	expect(stored).not.toContain("확인: 저장소 초안으로");
	// The card written again with a second file: the same draft, the first file once and the new one beside it.
	const mr = fileAt("바다 노래 MR(부분)_새버전.mp3", "mp3");
	await storeCard("ch:100200300400500600", `${fileCard("mail:again", "yu@example.com", "겨울노래 2탄 자료", [SCORE, basename(mr)], "MR도 같이 보내 드립니다.")}\n[file] ${path}\n[file] ${mr}`, hubDeps);
	expect(listDrafts().filter(d => d.compose && d.to === "yu@example.com").map(d => d.id)).toEqual([rec.id]);
	expect(stagedFiles(rec.id).map(f => f.name)).toEqual([SCORE, basename(mr)]);
});

test("(f2) a file written again under its name with other bytes replaces the earlier one; a secret-looking, empty or too large file makes no draft", async () => {
	const path = fileAt("개정 자료.pdf", "v1");
	const card = (ref: string) => `${fileCard(ref, "rev@example.com", "개정 자료", [basename(path)])}\n[file] ${path}`;
	await storeCard("main", card("mail:v1"), hubDeps);
	const rec = listDrafts().find(d => d.compose && d.to === "rev@example.com")!;
	await storeCard("main", card("mail:v1-again"), hubDeps);
	expect(stagedFiles(rec.id).map(f => [f.name, readFileSync(f.path, "utf8")])).toEqual([["개정 자료.pdf", "v1"]]);
	writeFileSync(path, "version 2");
	await storeCard("main", card("mail:v2"), hubDeps);
	expect(stagedFiles(rec.id).map(f => [f.name, readFileSync(f.path, "utf8")])).toEqual([["개정 자료.pdf", "version 2"]]);
	const before = listDrafts().length;
	const bad = [fileAt("api_key 목록.pdf"), fileAt("빈 파일.pdf", ""), fileAt("너무 큰 파일.zip", "x".repeat(26 * 1024 * 1024))];
	for (const [i, file] of bad.entries()) {
		const kept = await storeCard("main", `${fileCard(`mail:bad-${i}`, `bad${i}@example.com`, "자료", [basename(file)])}\n[file] ${file}`, hubDeps);
		expect(kept).toContain("확인: 저장소 초안으로");
		expect(kept).toContain(`[file] ${file}`);
	}
	expect(listDrafts()).toHaveLength(before);
});

test("(g) in a mail conversation the named files go on the reply draft, new or already pending", async () => {
	const key = await incoming();
	const conv = `mail:${key}`;
	const path = fileAt("점검 결과, 최종(2).pdf");
	await out(conv, `${fileCard("mail:files-1", "kim@example.com", SUBJECT, [basename(path)])}\n[file] ${path}`);
	const rec = listDrafts().find(d => d.ref === key)!;
	expect(stagedFiles(rec.id).map(f => f.name)).toEqual([basename(path)]);
	expect(parseDraftApproval(openCards(conv)[0]!.text)?.attachments?.map(f => f.name)).toEqual([basename(path)]);
	const more = fileAt("부록 & 사진.zip");
	await out(conv, `${fileCard("mail:files-2", "kim@example.com", SUBJECT, [basename(path), basename(more)], "부록도 함께 보내 드립니다.")}\n[file] ${path}\n[file] ${more}`);
	expect(listDrafts().filter(d => d.ref === key).map(d => d.id)).toEqual([rec.id]);
	expect(stagedFiles(rec.id).map(f => f.name)).toEqual([basename(path), basename(more)]);
});

test("(h) a named file with no [file] line, or one that is not there, makes no draft: the card stays as written and says why", async () => {
	const before = listDrafts().length;
	const bare = fileCard("mail:no-line", "noline@example.com", "자료", [SCORE]);
	const noted = await storeCard("main", bare, hubDeps);
	expect(noted.split("\n").filter(l => l.includes("확인: 저장소 초안으로"))).toHaveLength(1);
	expect(noted).toContain(SCORE);
	const gone = await storeCard("main", `${fileCard("mail:gone", "gone@example.com", "자료", ["없는 파일.pdf"])}\n[file] ${join(fileDir, "없는 파일.pdf")}`, hubDeps);
	expect(gone).toContain("확인: 저장소 초안으로");
	const key = await incoming();
	expect(await storeCard(`mail:${key}`, fileCard("mail:no-line-reply", "kim@example.com", SUBJECT, [SCORE]), hubDeps)).toContain("확인: 저장소 초안으로");
	expect(listDrafts()).toHaveLength(before);
});

test("(f3) a file whose name holds two blanks in a row is still found behind the one-blank name its card line shows", async () => {
	const path = fileAt("겨울노래  자료.pdf");
	const stored = await storeCard("main", `${fileCard("mail:blanks", "blanks@example.com", "자료", [basename(path)])}\n[file] ${path}`, hubDeps);
	expect(stored).not.toContain("확인: 저장소 초안으로");
	expect(stagedFiles(listDrafts().find(d => d.compose && d.to === "blanks@example.com")!.id).map(f => f.name)).toEqual(["겨울노래 자료.pdf"]);
});

// File names as they sit in a library folder: Korean in either Unicode form, spaces, and the marks a shell or the card grammar could trip on.
const PIECES = ["겨울노래", "자료집", "MR", "v2", " ", "  ", "&", ",", ", ", "(", ")", "(2)", "~", "'", "#", "+", "[", "]", ".", "-", "_", "`"];
const nameArb = fc.tuple(fc.array(fc.constantFrom(...PIECES), { minLength: 1, maxLength: 8 }), fc.constantFrom("pdf", "mp3", "zip", "PDF")).map(([p, ext]) => `${p.join("")}.${ext}`);
// One 첨부 line names several files when every comma-separated part looks like a file name (draft-approval.ts fileNames), so a single name of that
// shape cannot be told from a list: only "no draft, card kept with its reason" is promised for it.
const listLike = (name: string) => ((p: string[]) => p.length > 1 && p.every(x => /\.[A-Za-z0-9]{1,5}(?:\s+\([^()]+\))?$/.test(x)))(name.split(/\s*,\s+/));
const cloudRoot = join(dirname(fileDir), "Library", "Mobile Documents", "com~apple~CloudDocs");
let run = 0;

test("(p) property: every file a hand-written card names is on its draft under its name with its bytes, or there is no draft and the card says why", async () => {
	const fileArb = fc.record({ name: nameArb, size: fc.option(fc.integer({ min: 1, max: 4_000_000_000 }), { nil: undefined }), diskNfd: fc.boolean(), cardNfd: fc.boolean(), line: fc.constantFrom("plain", "tick", "home") });
	await fc.assert(
		fc.asyncProperty(fc.uniqueArray(fileArb, { minLength: 1, maxLength: 3, selector: f => stagedName(f.name).toLowerCase() }), nameArb, fc.constantFrom("main", "ch:100200300400500600"), fc.boolean(), async (files, folder, conv, reversed) => {
			const n = ++run;
			const to = `prop${n}@example.com`;
			const dir = join(cloudRoot, `${n}`, folder);
			mkdirSync(dir, { recursive: true });
			const made = files.map((f, i) => {
				const path = join(dir, f.name.normalize(f.diskNfd ? "NFD" : "NFC"));
				writeFileSync(path, `bytes ${n}.${i}`);
				return { path, line: `[file] ${f.line === "home" ? `~/${relative(HOME, path)}` : f.line === "tick" ? `\`${path}\`` : path}` };
			});
			const lines = (reversed ? made.toReversed() : made).map(m => m.line).join("\n");
			const block = (body: string) => draftApprovalBlock({ to, toLabel: "받는이", subject: "요청하신 자료", body, attachments: files.map(f => ({ name: f.name.normalize(f.cardNfd ? "NFD" : "NFC"), ...(f.size ? { size: f.size } : {}) })), ref: `mail:prop-${n}`, question: "이대로 보낼까?" });
			const stored = await storeCard(conv, `[ask] 메일 초안이에요\n${block("요청하신 자료 보내 드립니다.")}\n${lines}`, hubDeps);
			const drafts = () => listDrafts().filter(d => d.compose && d.to === to);
			if (!drafts().length && files.some(f => listLike(f.name))) {
				expect(stored).toContain("확인: 저장소 초안으로");
				for (const m of made) expect(stored).toContain(m.line);
				return;
			}
			expect(stored).not.toContain("확인: 저장소 초안으로");
			expect(drafts()).toHaveLength(1);
			const id = drafts()[0]!.id;
			const want = files.map((f, i) => [stagedName(f.name), `bytes ${n}.${i}`]);
			const held = () => stagedFiles(id).map(f => [f.name, readFileSync(f.path, "utf8")]);
			expect(held()).toEqual(want);
			expect(parseDraftApproval(stored)?.attachments?.map(f => f.name)).toEqual(want.map(w => w[0]!));
			// The card written again with another body: the same draft, each file once.
			await storeCard(conv, `[ask] 메일 초안이에요\n${block("다시 정리해서 보내 드립니다.")}\n${made.map(m => m.line).join("\n")}`, hubDeps);
			expect(drafts().map(d => d.id)).toEqual([id]);
			expect(held()).toEqual(want);
		}),
		{ numRuns: 200 },
	);
});
