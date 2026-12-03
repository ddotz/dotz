// 직접 수정 is verbatim (design 3.3) and a revise learns only after its new draft is stored (3.4).
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { draftAttachIssues, draftLintFailures, editDraft, reviseDraft, saveDraftBundle } from "../lib/flow.ts";
import { addStagedBytes, stagedFiles } from "../lib/staged.ts";
import { paths, toneFile } from "../lib/settings.ts";
import * as store from "../lib/store.ts";
import { addDraft, getDraft, type DraftRec } from "../lib/store.ts";
import { fakeModel, goodReply, j, setupEnv } from "./helpers.ts";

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

	// Invalid recipient blocks text, subject, and file changes
	const badRcpt = await saveDraftBundle("RBNDL2", {
		text: "바뀌면 안 되는 본문",
		subject: "바뀌면 안 되는 제목",
		recipients: { to: ["not-an-email"] },
		files: { remove: [{ at: 0, name: "원본.pdf" }], library: ["존재.pdf"] },
	});
	expect(badRcpt).toMatchObject({ ok: false, code: "recipient_invalid", status: 400 });

	// Missing library file blocks text, subject, recipients, and file removal
	const missingLib = await saveDraftBundle("RBNDL2", {
		text: "바뀌면 안 되는 본문",
		recipients: { cc: ["park@example.com"] },
		files: { remove: [{ at: 0, name: "원본.pdf" }], library: ["없는파일.pdf"] },
	});
	expect(missingLib).toMatchObject({ ok: false, code: "attach_missing", status: 404 });

	// Hard lint refusal (placeholder) blocks recipients and file mutations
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
