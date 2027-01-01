// 직접 수정 is verbatim (design 3.3) and a revise learns only after its new draft is stored (3.4).
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { askText, draftAttachIssues, draftLintFailures, editDraft, reviseDraft, saveDraftBundle, sendDraft } from "../lib/flow.ts";
import { checkText } from "../lib/check-draft.ts";
import { DRAFT_AS_IS } from "../../../hub/draft-approval.ts";
import { addStagedBytes, stagedFiles } from "../lib/staged.ts";
import { paths, toneFile } from "../lib/settings.ts";
import * as store from "../lib/store.ts";
import { addDraft, getDraft, type DraftRec } from "../lib/store.ts";
import { fakeModel, goodReply, j, pick, setupEnv } from "./helpers.ts";

const env = setupEnv();
afterAll(env.cleanup);
beforeEach(() => {
	for (const p of [paths.drafts(), paths.inbox(), join(env.dir, "custom", "reply-drafts")]) rmSync(p, { force: true, recursive: true });
	mkdirSync(join(env.dir, "custom", "reply-drafts"), { recursive: true });
	writeFileSync(join(env.dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true }));
	mkdirSync(dirname(toneFile("install")), { recursive: true });
	writeFileSync(toneFile("install"), "## 금지\n\n- 무조건\n");
});

const rec = (o: Partial<DraftRec> = {}): DraftRec =>
	({ id: "REDIT1", kind: "mail", app: "mail", source: "zele", mailId: "m1", ref: "k1", to: "kim@example.com", subject: "Re: 문의", body: "확인해 보고 말씀드릴게요.", status: "pending", created: new Date(Date.now() - 60_000).toISOString(), changes: [], questions: [], item: { kind: "mail", text: "문의드립니다", from: "Kim <kim@example.com>", subject: "문의" }, ...o }) as unknown as DraftRec;

test("the owner's text is stored byte for byte, and editedFrom keeps the model's text from before his first edit", () => {
	addDraft(rec());
	const mine = "김 팀장님,\n목요일 저녁까지 보내드릴게요.  감사합니다 :)";
	expect(editDraft("REDIT1", `${mine}\r\n`).ok).toBe(true);
	expect(getDraft("REDIT1")?.body).toBe(mine);
	expect(getDraft("REDIT1")?.editedFrom).toBe("확인해 보고 말씀드릴게요.");
	expect(editDraft("REDIT1", "두 번째 수정이에요").ok).toBe(true);
	expect(getDraft("REDIT1")?.editedFrom).toBe("확인해 보고 말씀드릴게요.");
});

test("a subject given with the text is saved too (trimmed); a subject alone changes no body and leaves editedFrom unset", () => {
	addDraft(rec());
	expect(editDraft("REDIT1", "확인해 보고 말씀드릴게요.", "  Re: 문의 드린 일정  ").ok).toBe(true);
	expect([getDraft("REDIT1")?.subject, getDraft("REDIT1")?.body, getDraft("REDIT1")?.editedFrom]).toEqual(["Re: 문의 드린 일정", "확인해 보고 말씀드릴게요.", undefined]);
	expect(editDraft("REDIT1", "목요일까지 보내드릴게요.").ok).toBe(true);
	expect([getDraft("REDIT1")?.subject, getDraft("REDIT1")?.body]).toEqual(["Re: 문의 드린 일정", "목요일까지 보내드릴게요."]);
});

test("the attachment check of an edit reads the subject he saved with it, not the old one", () => {
	addDraft(rec({ compose: true, subject: "문의", item: { kind: "mail", text: "문의드립니다", from: "Kim <kim@example.com>" } }));
	const promises = editDraft("REDIT1", "확인해 보고 말씀드릴게요.", "견적서 첨부드립니다");
	expect(promises.text).toContain("확인:");
	const plain = editDraft("REDIT1", "확인해 보고 말씀드릴게요.", "문의");
	expect(plain.text).toBe("초안 REDIT1을(를) 고친 글 그대로 저장했어요");
});

test("a soft check.warn (forbidden word) still allows direct owner edit to save and shows the warning; hard check.refuse (placeholder/empty) blocks save", () => {
	addDraft(rec());
	const warned = editDraft("REDIT1", "무조건 금요일에 드릴게요");
	expect(warned.ok).toBe(true);
	expect(warned.text).toContain("확인:");
	expect(warned.text).toContain("무조건");
	expect(getDraft("REDIT1")?.body).toBe("무조건 금요일에 드릴게요");
	expect(getDraft("REDIT1")?.editedFrom).toBe("확인해 보고 말씀드릴게요.");
	expect(draftAttachIssues(getDraft("REDIT1")!).join(" ")).toContain("무조건");

	const refused = editDraft("REDIT1", "[이름]님 금요일에 드릴게요");
	expect([refused.ok, refused.code]).toEqual([false, "placeholder"]);
	expect(getDraft("REDIT1")?.body).toBe("무조건 금요일에 드릴게요");

	const empty = editDraft("REDIT1", "   ");
	expect([empty.ok, empty.code]).toEqual([false, "empty"]);
	expect(getDraft("REDIT1")?.body).toBe("무조건 금요일에 드릴게요");
});

test("an edited body longer than the style's limit still passes the send-time lint: his length is not the style's", () => {
	writeFileSync(join(env.dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, maxChars: 20 }));
	addDraft(rec());
	const long = "안녕하세요. 문의 주신 견적은 목요일 저녁까지 정리해서 메일로 보내드리겠습니다. 감사합니다.";
	expect(editDraft("REDIT1", long).ok).toBe(true);
	expect(draftLintFailures(getDraft("REDIT1")!)).toEqual([]);
});

test("a revise whose new draft could not be stored records no lesson", async () => {
	addDraft(rec());
	const m = fakeModel([j({ ...goodReply, body: "목요일까지 보내드릴게요.", lesson: "마감은 넉넉히 잡아서 쓴다" })]);
	const write = spyOn(store, "addRevision").mockImplementation(() => { throw new Error("disk full"); });
	try {
		await expect(reviseDraft("REDIT1", "마감을 목요일로", { call: m.call })).rejects.toThrow("disk full");
	} finally {
		write.mockRestore();
	}
	for (const key of ["install", { app: "mail" }] as const) {
		const tone = Bun.file(toneFile(key));
		expect((await tone.exists()) ? await tone.text() : "").not.toContain("마감은 넉넉히");
	}
});

test("saveDraftBundle commits text, subject, recipients and staged files atomically in one save", async () => {
	const libDir = join(env.dir, "lib-docs");
	mkdirSync(libDir, { recursive: true });
	writeFileSync(join(libDir, "신규자료.pdf"), "pdf-new");
	writeFileSync(join(env.dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { mail: libDir } }));
	addDraft(rec({ id: "RBNDL1" }));
	addStagedBytes("RBNDL1", "구자료.pdf", Buffer.from("pdf-old"));

	const res = await saveDraftBundle("RBNDL1", {
		text: "새 자료로 교체해서 보내드립니다.",
		subject: "새 제목 안내",
		recipients: { to: ["lee@example.com"], cc: ["park@example.com"] },
		files: { remove: [{ at: 0, name: "구자료.pdf" }], library: ["신규자료.pdf"] },
	});
	expect(res).toEqual({ ok: true });
	const saved = getDraft("RBNDL1")!;
	expect(saved.body).toBe("새 자료로 교체해서 보내드립니다.");
	expect(saved.subject).toBe("새 제목 안내");
	expect(saved.subjectEdited).toBe(true);
	expect(saved.to).toBe("lee@example.com");
	expect(saved.cc).toEqual(["park@example.com"]);
	expect(saved.ownerRecipients).toBe(true);
	expect(stagedFiles("RBNDL1").map(f => f.name)).toEqual(["신규자료.pdf"]);
});

test("saveDraftBundle leaves draft and staged files untouched when any part fails validation", async () => {
	const libDir = join(env.dir, "lib-docs");
	mkdirSync(libDir, { recursive: true });
	writeFileSync(join(libDir, "존재.pdf"), "pdf-ok");
	writeFileSync(join(env.dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { mail: libDir } }));
	addDraft(rec({ id: "RBNDL2" }));
	addStagedBytes("RBNDL2", "원본.pdf", Buffer.from("pdf-orig"));

	const badRcpt = await saveDraftBundle("RBNDL2", {
		text: "바뀌면 안 되는 본문",
		subject: "바뀌면 안 되는 제목",
		recipients: { to: ["not-an-email"] },
		files: { remove: [{ at: 0, name: "원본.pdf" }], library: ["존재.pdf"] },
	});
	expect(badRcpt).toMatchObject({ ok: false, code: "recipient_invalid", status: 400 });

	const missingLib = await saveDraftBundle("RBNDL2", {
		text: "바뀌면 안 되는 본문",
		recipients: { cc: ["park@example.com"] },
		files: { remove: [{ at: 0, name: "원본.pdf" }], library: ["없는파일.pdf"] },
	});
	expect(missingLib).toMatchObject({ ok: false, code: "attach_missing", status: 404 });

	const badText = await saveDraftBundle("RBNDL2", {
		text: "[이름]님께 보내드립니다.",
		recipients: { cc: ["park@example.com"] },
		files: { remove: [{ at: 0, name: "원본.pdf" }], library: ["존재.pdf"] },
	});
	expect(badText).toMatchObject({ ok: false, code: "placeholder", status: 422 });

	const untouched = getDraft("RBNDL2")!;
	expect(untouched.body).toBe("확인해 보고 말씀드릴게요.");
	expect(untouched.subject).toBe("Re: 문의");
	expect(untouched.to).toBe("kim@example.com");
	expect(untouched.cc).toBeUndefined();
	expect(stagedFiles("RBNDL2").map(f => f.name)).toEqual(["원본.pdf"]);
});

test("reviseDraft ignores unrequested model recipient edits, keeps detach when files omitted, preserves uploads on additive revise, and re-downloads carried wantFiles", async () => {
	const libDir = join(env.dir, "lib-rev");
	mkdirSync(libDir, { recursive: true });
	writeFileSync(join(libDir, "신규.pdf"), "new-bytes");
	writeFileSync(join(env.dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { mail: libDir } }));

	// 1) Wording-only change: unsolicited setTo/setCc from model does NOT mutate recipients or stamp ownerRecipients.
	addDraft(rec({ id: "RREV_R1", item: { kind: "mail", text: "문의드립니다", from: "Kim <kim@example.com>", subject: "문의", self: ["me@example.net"] } }));
	const sneaky = fakeModel([j({ ...goodReply, setTo: ["stranger@example.org"], setCc: ["cc@example.org"], body: "더 공손하게 답변드립니다." })]);
	const r1 = await reviseDraft("RREV_R1", "더 공손하게 고쳐줘", { call: sneaky.call });
	expect(r1.ok).toBe(true);
	const d1 = getDraft(r1.id!)!;
	expect(d1.to).toBe("kim@example.com");
	expect(d1.cc).toBeUndefined();
	expect(d1.ownerRecipients).toBeUndefined();

	// Explicit recipient change: allowed and stamps ownerRecipients for newly typed external address.
	const expl = fakeModel([j({ ...goodReply, setTo: ["other@example.org"], body: "전달드립니다." })]);
	const r1b = await reviseDraft(r1.id!, "받는이를 other@example.org 로 바꿔줘", { call: expl.call });
	expect(r1b.ok).toBe(true);
	expect(getDraft(r1b.id!)!.to).toBe("other@example.org");
	expect(getDraft(r1b.id!)!.ownerRecipients).toBe(true);

	// 2) detach without r.files must drop detached file and preserve non-detached staged uploads + re-trigger wantFiles download.
	const cloudPath = join(libDir, "cloud-only.pdf");
	writeFileSync(join(libDir, ".cloud-only.pdf.icloud"), "placeholder");
	const downloads: string[] = [];
	addDraft(rec({ id: "RREV_F1", wantFiles: [{ name: "cloud-only.pdf", path: cloudPath }] }));
	addStagedBytes("RREV_F1", "manual-upload.pdf", Buffer.from("upload"));
	addStagedBytes("RREV_F1", "drop-me.pdf", Buffer.from("drop"));
	const det = fakeModel([j({ ...goodReply, detach: ["drop-me.pdf"], body: "불필요한 파일은 뺐습니다." })]);
	const r2 = await reviseDraft("RREV_F1", "drop-me 파일 빼줘", { call: det.call, stage: { download: p => downloads.push(p), retry: false } });
	expect(r2.ok).toBe(true);
	expect(stagedFiles(r2.id!).map(f => f.name)).toEqual(["manual-upload.pdf"]);
	expect(downloads).toContain(cloudPath);

	// 3) Additive revise ("신규 파일도 같이 보내줘") preserves manual-upload.pdf alongside 신규.pdf.
	const addCall = fakeModel([j({ ...goodReply, files: ["신규.pdf"], body: "신규 파일도 함께 보내드립니다." })]);
	const r3 = await reviseDraft(r2.id!, "신규 파일도 추가로 같이 보내줘", { call: addCall.call, stage: { download: p => downloads.push(p), retry: false } });
	expect(r3.ok).toBe(true);
	expect(stagedFiles(r3.id!).map(f => f.name)).toEqual(["manual-upload.pdf", "신규.pdf"]);
});

test("editDraftBundle triggers download for missing iCloud placeholder and updates optional account", async () => {
	const libDir = join(env.dir, "lib-bndl");
	mkdirSync(libDir, { recursive: true });
	const cloudTarget = join(libDir, "remote.pdf");
	writeFileSync(join(libDir, ".remote.pdf.icloud"), "stub");
	writeFileSync(join(env.dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { mail: libDir } }));
	addDraft(rec({ id: "RBNDL_DL" }));

	const { editDraftBundle } = await import("../lib/edit-bundle.ts");
	const { withRecipient } = await import("../lib/flow.ts");
	const { stripControl } = await import("../../../hub/reply-draft.ts");
	const downloaded: string[] = [];
	const miss = await editDraftBundle("RBNDL_DL", { files: { library: ["remote.pdf"] } }, {
		attachFolders: async () => [libDir],
		withRecipient,
		stripControl,
		download: p => downloaded.push(p),
	});
	expect(miss).toMatchObject({ ok: false, code: "attach_missing", status: 404 });
	const { realpathSync } = await import("node:fs");
	expect(downloaded).toEqual([join(realpathSync(libDir), "remote.pdf")]);

	const okAcc = await editDraftBundle("RBNDL_DL", { recipients: { account: "Work <work@example.net>" } }, {
		attachFolders: async () => [libDir],
		withRecipient,
		stripControl,
	});
	expect(okAcc).toEqual({ ok: true });
	expect(getDraft("RBNDL_DL")?.account).toBe("work@example.net");
});

test("askText wires recipientCheck for native mail drafts while skipping ownerRecipients", async () => {
	const { askText } = await import("../lib/flow.ts");
	const typoRec = rec({
		id: "RASK_TYPO",
		to: "reader@gmial.com",
		item: { kind: "mail", from: "Reader <reader@gmial.com>", text: "reader@gmial.com 으로 부탁드려요", subject: "문의" },
	});
	expect(askText(typoRec, [])).toContain("reader@gmail.com?");

	const ownerRec = rec({
		id: "RASK_OWN",
		to: "friend@example.org",
		ownerRecipients: true,
		item: { kind: "mail", from: "Reader <reader@gmail.com>", text: "reader@gmail.com 으로 부탁드려요", subject: "문의" },
	});
	expect(askText(ownerRec, [])).not.toContain("원문에 적힌 주소");
});

test("revise past default limit (1243 chars) warns on card and sends via 이대로 보내기, while >6000 chars hard-refuses as too_long", async () => {
	const initial = "가".repeat(988);
	const body1243 = "가".repeat(1243);
	const body6001 = "가".repeat(6001);
	addDraft(rec({ id: "RLEN1", body: initial }));
	const m1 = fakeModel([j({ ...goodReply, body: body1243 }), j({ ...goodReply, body: body1243 })]);
	const r1 = await reviseDraft("RLEN1", "4번 항목 추가해줘", { call: m1.call });
	expect(r1.ok).toBe(true);
	const d1 = getDraft(r1.id!)!;
	expect(d1.check).toEqual({ refuse: [], warn: ["the body is 1243 characters; the limit is 1200"], judged: [] });
	expect(draftAttachIssues(d1)).toEqual(["본문이 1243자예요 (최대 1200자)"]);
	const card1 = askText(d1, []);
	expect(card1).toContain("본문이 1243자예요 (최대 1200자)");
	expect(card1).toContain(DRAFT_AS_IS);

	let sends = 0;
	pick(env, d1.id, 1);
	const held = await sendDraft(d1.id, { send: async () => (++sends, { ok: true, message: "보냈어요" }) });
	expect(held).toMatchObject({ ok: false, code: "attach_mismatch" });
	expect(sends).toBe(0);

	pick(env, d1.id, 4);
	const sent = await sendDraft(d1.id, { send: async () => (++sends, { ok: true, message: "보냈어요" }) });
	expect(sent.ok).toBe(true);
	expect(sends).toBe(1);

	addDraft(rec({ id: "RLEN2", body: initial }));
	const m2 = fakeModel([j({ ...goodReply, body: body6001 }), j({ ...goodReply, body: body6001 })]);
	const r2 = await reviseDraft("RLEN2", "아주 길게 써줘", { call: m2.call });
	expect(r2.ok).toBe(true);
	const d2 = getDraft(r2.id!)!;
	expect(d2.check).toEqual({ refuse: ["the body is 6001 characters; the limit is 6000"], warn: [], judged: [] });
	pick(env, d2.id, 4);
	const refused = await sendDraft(d2.id, { send: async () => (++sends, { ok: true, message: "보냈어요" }) });
	expect(refused).toMatchObject({ ok: false, code: "too_long" });
	expect(sends).toBe(1);

	const commentWarn = checkText(rec({ kind: "comment", body: "가".repeat(350), item: { kind: "comment", from: "viewer", text: "문의" } }), []);
	expect(commentWarn).toEqual({ refuse: [], warn: ["the body is 350 characters; the limit is 300"], judged: [] });
	const commentRefuse = checkText(rec({ kind: "comment", body: "가".repeat(2001), item: { kind: "comment", from: "viewer", text: "문의" } }), []);
	expect(commentRefuse).toEqual({ refuse: ["the body is 2001 characters; the limit is 2000"], warn: [], judged: [] });
	const chatWarn = checkText(rec({ kind: "chat", body: "가".repeat(350), item: { kind: "chat", from: "peer", text: "문의" } }), []);
	expect(chatWarn).toEqual({ refuse: [], warn: ["the body is 350 characters; the limit is 300"], judged: [] });
	const chatRefuse = checkText(rec({ kind: "chat", body: "가".repeat(3001), item: { kind: "chat", from: "peer", text: "문의" } }), []);
	expect(chatRefuse).toEqual({ refuse: ["the body is 3001 characters; the limit is 3000"], warn: [], judged: [] });
});

test("file-only saveDraftBundle succeeds even when body triggers checkText refusal and clears stale fileChangeMissed, fileChangeWhy, libraryMiss, and no-file questions", async () => {
	const libDir = join(env.dir, "lib-file-only");
	mkdirSync(libDir, { recursive: true });
	writeFileSync(join(libDir, "새자료.pdf"), "pdf-new");
	writeFileSync(join(env.dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { mail: libDir } }));

	addDraft(rec({
		id: "RFONLY1",
		body: "[이름]님께 자료 보내드립니다.",
		fileChangeMissed: ["기존A.pdf", "기존B.pdf"],
		fileChangeWhy: "undecided",
		libraryMiss: true,
		questions: ["첨부 폴더를 볼 수 없어 파일을 붙이지 못했습니다", "일정은 언제인가요?"],
	}));
	addStagedBytes("RFONLY1", "기존A.pdf", Buffer.from("a"));
	addStagedBytes("RFONLY1", "기존B.pdf", Buffer.from("b"));

	const removed = await saveDraftBundle("RFONLY1", { files: { remove: [{ at: 0, name: "기존A.pdf" }] } });
	expect(removed).toEqual({ ok: true });
	expect(stagedFiles("RFONLY1").map(f => f.name)).toEqual(["기존B.pdf"]);
	const afterRemove = getDraft("RFONLY1")!;
	expect(afterRemove.fileChangeMissed).toBeUndefined();
	expect(afterRemove.fileChangeWhy).toBeUndefined();
	expect(afterRemove.body).toBe("[이름]님께 자료 보내드립니다.");

	const added = await saveDraftBundle("RFONLY1", { files: { library: ["새자료.pdf"] } });
	expect(added).toEqual({ ok: true });
	expect(stagedFiles("RFONLY1").map(f => f.name)).toEqual(["기존B.pdf", "새자료.pdf"]);
	const afterAdd = getDraft("RFONLY1")!;
	expect(afterAdd.libraryMiss).toBeUndefined();
	expect(afterAdd.questions).toEqual(["일정은 언제인가요?"]);
});
