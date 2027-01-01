import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSettings } from "../../../hub/app-settings.ts";
import { asksForFile } from "../../../hub/draft-approval.ts";
import { realMailLink } from "../../../hub/comments/mail-link.ts";
import { composeMail } from "../../../hub/mail-cli.ts";
import { buildPrompt, generateReply, type ReplyItem, type ReplyStyle } from "../../../hub/reply-draft.ts";
import { advance } from "../../../hub/runtime/test-clock.ts";
import { candidatesFor, CANDIDATE_MAX, draftAttachIssues, FILE_CHANGE_MISSED, FILE_CHANGE_NO_FOLDER, FILE_CHANGE_UNDECIDED, reviseDraft } from "../lib/flow.ts";
import * as library from "../lib/library.ts";
import { matchLibrary } from "../lib/library.ts";
import { offerMailDraft } from "../lib/offer.ts";
import { paths } from "../lib/settings.ts";
import { addStagedFile, brctlArgv, EVICTED_LATER, resumeWantedFiles, stageFiles, stagedFiles, type Want } from "../lib/staged.ts";
import { addDraft, getDraft, listDrafts, type DraftRec } from "../lib/store.ts";
import { enable, fakeModel, j, mailFixture, setupEnv } from "./helpers.ts";

// What a mail asks for decides the files on its draft: the model chooses among candidates, a file that is slow to download is not lost. Made-up data.
const env = setupEnv();
const lib = mkdtempSync(join(tmpdir(), "rd-choice-lib-"));
afterAll(() => {
	env.cleanup();
	rmSync(lib, { recursive: true, force: true });
});
for (const f of ["봄노래_문서.pdf", "봄노래_음원.mp3", "여름노래_문서.pdf", "시리즈_1부.pdf", "시리즈_2부.pdf", "시리즈_3부.pdf", "고정.pdf", "봄노래_독서_문서.pdf"]) writeFileSync(join(lib, f), `bytes of ${f}`);
beforeEach(() => {
	for (const p of [paths.config(), paths.drafts(), paths.inbox(), join(env.dir, "draft-files")]) rmSync(p, { force: true, recursive: true });
});

const sink = () => {
	const sent: string[] = [];
	return { sent, send: (_: string, text: string) => void sent.push(text) };
};
const springMail = { ...mailFixture, key: "c-1", subject: "봄노래 문서 부탁드립니다", from: "Kim <kim@example.com>", body: "봄노래 문서 부탁드립니다." };
const answer = (extra: object = {}) => ({ action: "draft", reason: "asks for a brief", to: "kim@example.com", subject: "Re: 봄노래 문서 부탁드립니다", body: "봄노래 문서 보내드립니다.", questions: [], ...extra });
const names = (id: string) => stagedFiles(id).map(f => f.name);

describe("(a) the model chooses among the candidates", () => {
	test("only the chosen file is staged, not every file that matched", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const model = fakeModel([j(answer({ files: ["봄노래_문서.pdf"] }))]);
		expect(await offerMailDraft(springMail, { send: sink().send, call: model.call })).toBe("offered");
		expect(model.calls).toHaveLength(1);
		expect(names(listDrafts()[0]!.id)).toEqual(["봄노래_문서.pdf"]);
		expect(model.calls[0]!.user).toContain('"봄노래_음원.mp3"');
		expect(model.calls[0]!.user).not.toContain('"여름노래_문서.pdf"');
	});
	test("a name outside the candidates is dropped; [] chooses none; no key is no choice", async () => {
		const item: ReplyItem = { kind: "mail", from: "Kim <kim@example.com>", subject: "봄노래", text: "봄노래 문서 부탁드립니다", candidates: ["봄노래_문서.pdf", "봄노래_음원.mp3"] };
		const style: ReplyStyle = { samples: [], rules: [], corrections: [], forbidden: [] };
		const chose = async (files?: string[]) => (await generateReply(item, style, fakeModel([j(answer({ body: "확인했어요.", ...(files ? { files } : {}) }))]).call)).files;
		expect(await chose(["봄노래_문서.pdf", "없는 파일.pdf", "봄노래_문서.pdf"])).toEqual(["봄노래_문서.pdf"]);
		expect(await chose([])).toEqual([]);
		expect(await chose()).toBeUndefined();
	});
	test("a name the model answers in NFC, or with ' for the \" the prompt rewrote, still names its candidate", async () => {
		const nfd = "봄노래_문서.pdf".normalize("NFD"), quoted = '봄노래 "단독" 문서.pdf';
		const item: ReplyItem = { kind: "mail", from: "Kim <kim@example.com>", subject: "봄노래", text: "봄노래 문서 부탁드립니다", candidates: [nfd, quoted] };
		const style: ReplyStyle = { samples: [], rules: [], corrections: [], forbidden: [] };
		const chose = async (files: string[]) => (await generateReply(item, style, fakeModel([j(answer({ body: "확인했어요.", files }))]).call)).files;
		expect(await chose(["봄노래_문서.pdf".normalize("NFC")])).toEqual([nfd]);
		expect(await chose(["봄노래 '단독' 문서.pdf"])).toEqual([quoted]);
		expect(await chose([quoted])).toEqual([quoted]);
	});
	test("a library file with a decomposed Korean name or a quote in it is staged when the model chooses it", async () => {
		const odd = mkdtempSync(join(tmpdir(), "rd-choice-odd-"));
		writeFileSync(join(odd, "봄노래_문서.pdf".normalize("NFD")), "nfd");
		writeFileSync(join(odd, '봄노래 "단독" 문서.pdf'), "quoted");
		enable(env, { attachFolders: { mail: odd } });
		const model = fakeModel([j(answer({ files: ["봄노래_문서.pdf".normalize("NFC"), "봄노래 '단독' 문서.pdf"] }))]);
		expect(await offerMailDraft(springMail, { send: sink().send, call: model.call })).toBe("offered");
		expect(model.calls).toHaveLength(1);
		expect(names(listDrafts()[0]!.id).sort()).toEqual(['봄노래 "단독" 문서.pdf', "봄노래_문서.pdf".normalize("NFC")].sort());
		rmSync(odd, { recursive: true, force: true });
	});
	test("a body that promises a file when none is chosen is rewritten once", async () => {
		const item: ReplyItem = { kind: "mail", from: "Kim <kim@example.com>", subject: "봄노래", text: "봄노래 문서 부탁드립니다", candidates: ["봄노래_문서.pdf"] };
		const style: ReplyStyle = { samples: [], rules: [], corrections: [], forbidden: [] };
		const model = fakeModel([j(answer({ files: [] })), j(answer({ files: [], body: "어떤 곡인지 알려 주세요." }))]);
		const r = await generateReply(item, style, model.call);
		expect(model.calls).toHaveLength(2);
		expect(r).toMatchObject({ tries: 2, files: [], draft: { body: "어떤 곡인지 알려 주세요." } });
		expect(buildPrompt(item, style).user).toContain('"봄노래_문서.pdf"');
	});
	test("an empty pick from the tie-break means no files", async () => {
		const tie = mkdtempSync(join(tmpdir(), "rd-choice-tie-"));
		for (const n of ["a", "b", "c", "d", "e"]) writeFileSync(join(tie, `캐논_${n}.pdf`), n);
		expect(await matchLibrary(tie, { subject: "캐논 문서", text: "" }, async () => [])).toEqual([]);
		expect(await matchLibrary(tie, { subject: "캐논 문서", text: "" })).toEqual([]);
		rmSync(tie, { recursive: true, force: true });
	});
});

describe("(c) compose --from-library", () => {
	test("takes the best-matching song only, not the next best ones", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const made = await composeMail({ app: "mail", to: ["kim@example.com"], subject: "문서 보내드려요", body: "안녕하세요. 문서 보내드립니다.", fromLibrary: "봄노래 독서 여름노래", notify: false });
		if (!made.ok) throw new Error(made.error);
		expect(names(made.rec.id)).toEqual(["봄노래_독서_문서.pdf"]);
	});
});

describe("(d) a rule's files are candidates, not a replacement", () => {
	const rule = { name: "고정", when: "문서를 보내 달라는 메일", how: "짧게 답해요", files: ["고정.pdf"] };
	const seriesMail = { ...mailFixture, key: "c-2", subject: "시리즈 1부 2부 3부 문서 부탁드립니다", from: "Kim <kim@example.com>", body: "시리즈 1부 2부 3부 문서 부탁드립니다." };
	test("the rule's file comes first, then the matches, capped", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const c = await candidatesFor({ kind: "mail", from: "x", subject: seriesMail.subject, text: seriesMail.body }, { source: "zele", ref: "c-2" }, { id: "r1", ...rule, on: true });
		expect(c!.files.map(f => f.rel).slice(0, 4)).toEqual(["고정.pdf", "시리즈_1부.pdf", "시리즈_2부.pdf", "시리즈_3부.pdf"]);
		const wide = mkdtempSync(join(tmpdir(), "rd-choice-wide-"));
		for (let n = 0; n < 20; n++) writeFileSync(join(wide, `봄노래_${n}.pdf`), "x");
		enable(env, { attachFolders: { mail: wide } });
		expect((await candidatesFor({ kind: "mail", from: "x", subject: "봄노래", text: "봄노래 문서" }, { source: "zele", ref: "c-2" }))!.files).toHaveLength(CANDIDATE_MAX);
		rmSync(wide, { recursive: true, force: true });
	});
	test("a mail that quotes earlier works: the work its sender asks for stays on the list", async () => {
		const wide = mkdtempSync(join(tmpdir(), "rd-choice-quote-"));
		const quoted = Array.from({ length: 20 }, (_, n) => `지난곡 ${n}`);
		for (const name of quoted) writeFileSync(join(wide, `${name}.pdf`), "x");
		writeFileSync(join(wide, "가을노래.pdf"), "x");
		enable(env, { attachFolders: { mail: wide } });
		const text = `가을노래도 부탁드립니다.\n\n-----Original Message-----\n${quoted.join("\n")} 보내드립니다.`;
		const c = await candidatesFor({ kind: "mail", from: "x", subject: `Re: ${quoted.slice(0, 12).join(" ")}`, text }, { source: "zele", ref: "c-3" });
		expect(c!.files.map(f => f.rel)).toContain("가을노래.pdf");
		rmSync(wide, { recursive: true, force: true });
	});
	test("words that say the kind of file do not fill the list: the asked song's brief stays on it", async () => {
		const wide = mkdtempSync(join(tmpdir(), "rd-choice-kinds-"));
		for (let n = 0; n < 20; n++) writeFileSync(join(wide, `노래${n}_음원.mp3`), "x");
		writeFileSync(join(wide, "봄노래_음원.mp3"), "x");
		writeFileSync(join(wide, "봄노래_문서.pdf"), "x");
		enable(env, { attachFolders: { mail: wide } });
		const c = await candidatesFor({ kind: "mail", from: "x", subject: "문서 음원 부탁드려요", text: "봄노래 문서와 음원 부탁드립니다" }, { source: "zele", ref: "c-3" });
		expect(c!.files.map(f => f.rel)).toEqual(expect.arrayContaining(["봄노래_음원.mp3", "봄노래_문서.pdf"]));
		expect(c!.files).toHaveLength(CANDIDATE_MAX);
		rmSync(wide, { recursive: true, force: true });
	});
	test("an ask in the subject alone still lets the model choose among the candidates", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const model = fakeModel([j(answer({ body: "시리즈 1부, 2부 보내드립니다.", files: ["시리즈_1부.pdf", "시리즈_2부.pdf"] }))]);
		await offerMailDraft({ ...mailFixture, key: "c-4", subject: "시리즈 문서 요청드립니다", from: "Kim <kim@example.com>", body: "1부, 2부 다 받을 수 있을까요?" }, { send: sink().send, call: model.call });
		expect(names(listDrafts()[0]!.id)).toEqual(["시리즈_1부.pdf", "시리즈_2부.pdf"]);
	});
	test("a mail that asks for three parts gets the three parts the model chose, not the rule's one file", async () => {
		enable(env, { apps: { mail: { auto: false } }, attachFolders: { mail: lib } });
		writeSettings(env.dir, "mail", { draft_rules: [rule], draft_default: "" });
		const model = fakeModel(["1", j(answer({ body: "1부, 2부, 3부 문서 보내드립니다.", files: ["시리즈_1부.pdf", "시리즈_2부.pdf", "시리즈_3부.pdf"] }))]);
		expect(await offerMailDraft(seriesMail, { send: sink().send, call: model.call })).toBe("offered");
		expect(names(listDrafts()[0]!.id)).toEqual(["시리즈_1부.pdf", "시리즈_2부.pdf", "시리즈_3부.pdf"]);
	});
});

describe("(e) 고치기 about the files", () => {
	const draft = (): DraftRec => {
		const rec: DraftRec = { id: "RCHOICE1", kind: "mail", app: "mail", source: "zele", mailId: "T1", ref: "zele-t1", to: "kim@example.com", subject: "Re: 봄노래 문서", body: "문서 보내드립니다.", status: "pending", created: new Date().toISOString(), changes: [], questions: [], item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], subject: "봄노래 문서", text: "봄노래 문서 부탁드립니다" } };
		addDraft(rec);
		addStagedFile(rec.id, join(lib, "봄노래_문서.pdf"));
		addStagedFile(rec.id, join(lib, "봄노래_음원.mp3"));
		return rec;
	};
	test("'one file only' leaves the file the model chose", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const rec = draft();
		const step = await reviseDraft(rec.id, "첨부파일 하나만 보내", { call: fakeModel([j(answer({ body: "문서 보내드립니다.", files: ["봄노래_문서.pdf"] }))]).call });
		expect(step.ok).toBe(true);
		expect(names(step.id!)).toEqual(["봄노래_문서.pdf"]);
		expect(draftAttachIssues(getDraft(step.id!)!)).not.toContain(FILE_CHANGE_MISSED);
	});
	test("a change about the files that leaves them as they were says so on the card and in the result, until the files change", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const rec = draft();
		const step = await reviseDraft(rec.id, "곡A 전체 음원 파일로 바꿔 줘", { call: fakeModel([j(answer({ body: "전체 음원은 따로 보내드리겠습니다.", files: ["봄노래_문서.pdf", "봄노래_음원.mp3"] }))]).call });
		expect(step.ok).toBe(true);
		expect(names(step.id!)).toEqual(["봄노래_문서.pdf", "봄노래_음원.mp3"]);
		expect(draftAttachIssues(getDraft(step.id!)!)).toContain(FILE_CHANGE_MISSED);
		expect(step.text).toContain(FILE_CHANGE_MISSED);
		addStagedFile(step.id!, join(lib, "여름노래_문서.pdf"));
		expect(draftAttachIssues(getDraft(step.id!)!)).not.toContain(FILE_CHANGE_MISSED);
	});
	test("with no 첨부 파일 폴더 set, a 고치기 that takes an unrelated file off still chooses among the files on the draft", async () => {
		enable(env);
		const rec = draft();
		const model = fakeModel([j(answer({ body: "문서 보내드립니다.", files: ["봄노래_문서.pdf"] }))]);
		const step = await reviseDraft(rec.id, "음원은 상관없는 파일이니 빼 줘", { call: model.call });
		expect(step.ok).toBe(true);
		expect(model.calls[0]!.user).toContain('"봄노래_음원.mp3"');
		expect(names(step.id!)).toEqual(["봄노래_문서.pdf"]);
		expect(draftAttachIssues(getDraft(step.id!)!)).toEqual([]);
	});
	test("with no 첨부 파일 폴더 set, a 고치기 that asks for another file says the folder is not set, not that the folder lacks it", async () => {
		enable(env);
		const rec = draft();
		const step = await reviseDraft(rec.id, "여름노래 문서 파일로 바꿔 줘", { call: fakeModel([j(answer({ body: "문서 보내드립니다.", files: ["봄노래_문서.pdf", "봄노래_음원.mp3"] }))]).call });
		const issues = draftAttachIssues(getDraft(step.id!)!);
		expect(issues).toContain(FILE_CHANGE_NO_FOLDER);
		expect(issues).not.toContain(FILE_CHANGE_MISSED);
	});
	test("a 고치기 that takes a file off gets no silent keep: a model that names no files is asked once", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const asked = fakeModel([j(answer({ body: "문서 보내드립니다." })), j(answer({ body: "문서 보내드립니다.", files: ["봄노래_문서.pdf"] }))]);
		const fixed = await reviseDraft(draft().id, "음원 파일은 빼 줘", { call: asked.call });
		expect(asked.calls[1]!.user).toContain("takes a file off");
		expect(names(fixed.id!)).toEqual(["봄노래_문서.pdf"]);
	});
	test("a 고치기 that takes a file off, answered twice with no files, keeps them and the card says the model did not settle them", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const mute = fakeModel([j(answer({ body: "문서 보내드립니다." })), j(answer({ body: "문서 보내드립니다." }))]);
		const kept = await reviseDraft(draft().id, "음원 파일은 빼 줘", { call: mute.call });
		const issues = draftAttachIssues(getDraft(kept.id!)!);
		expect(issues).toContain(FILE_CHANGE_UNDECIDED);
		expect(issues).not.toContain(FILE_CHANGE_MISSED);
		expect(kept.text).toContain(FILE_CHANGE_UNDECIDED);
	});
	test("a change about wording keeps the files whatever the model says", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const rec = draft();
		const step = await reviseDraft(rec.id, "더 짧게", { call: fakeModel([j(answer({ body: "문서 보내드립니다.", files: ["봄노래_문서.pdf"] }))]).call });
		expect(names(step.id!)).toEqual(["봄노래_문서.pdf", "봄노래_음원.mp3"]);
	});
	test("the mail riding on a comment reply, composed by a mail app of its own, swaps the wrong file on 고치기 and its card shows the new one", async () => {
		const apps = join(env.dir, "custom", "apps.json");
		mkdirSync(join(env.dir, "custom"), { recursive: true });
		writeFileSync(apps, JSON.stringify({ "mail-2": { app: "mail", label: "학교", filter: { source: "zele" } } }));
		try {
			enable(env, { attachFolders: { "mail-2": lib } });
			const model = fakeModel([j(answer({ to: "kim@example.com", subject: "봄노래 자료", body: "여름노래 문서 보내드립니다.", files: ["여름노래_문서.pdf"] }))]);
			const link = realMailLink({ call: model.call });
			const made = await link.compose({ app: "mail-2", to: "kim@example.com", subject: "봄노래 자료", body: "자료 보내드립니다.", fromLibrary: "봄노래 음원" });
			if (!made.ok) throw new Error(made.reason);
			expect(names(made.id)).toEqual(["봄노래_음원.mp3"]);
			const r = await link.revise(made.id, "음원 말고 여름노래 문서 파일로 바꿔 줘");
			if (!r.ok) throw new Error(r.reason);
			expect(model.calls.some(c => c.user.includes('"여름노래_문서.pdf"'))).toBe(true);
			expect(names(r.id)).toEqual(["여름노래_문서.pdf"]);
			const card = link.view(r.id)!;
			expect(card.attachments.map(a => a.name)).toEqual(["여름노래_문서.pdf"]);
			expect(card.attachIssues ?? []).not.toContain(FILE_CHANGE_MISSED);
		} finally {
			rmSync(apps, { force: true });
		}
	});
	test("without file keywords ('여름노래로 바꿔줘'), candidates are still surfaced and attach/detach swaps the file", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const rec = draft();
		const model = fakeModel([j(answer({ body: "여름노래로 보내드립니다.", attach: ["여름노래_문서.pdf"], detach: ["봄노래_문서.pdf", "봄노래_음원.mp3"] }))]);
		const step = await reviseDraft(rec.id, "여름노래로 바꿔줘", { call: model.call });
		expect(step.ok).toBe(true);
		expect(model.calls[0]!.user).toContain('"여름노래_문서.pdf"');
		expect(names(step.id!)).toEqual(["여름노래_문서.pdf"]);
	});
	test("'첨부 다시 골라줘' searches across original subject/request/postTitle so candidates are surfaced even with no title in change", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const rec: DraftRec = { id: "RREPICK1", kind: "mail", app: "mail", source: "zele", mailId: "T2", ref: "zele-t2", to: "kim@example.com", subject: "여름노래 자료", body: "자료 보내드립니다.", status: "pending", created: new Date().toISOString(), changes: [], questions: [], compose: true, request: "여름노래 부탁드립니다", item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], context: "여름노래", text: "자료 보내드립니다." } };
		addDraft(rec);
		const model = fakeModel([j(answer({ body: "여름노래 문서 보내드립니다.", attach: ["여름노래_문서.pdf"] }))]);
		const step = await reviseDraft(rec.id, "첨부 다시 골라줘", { call: model.call });
		expect(step.ok).toBe(true);
		expect(model.calls[0]!.user).toContain('"여름노래_문서.pdf"');
		expect(names(step.id!)).toEqual(["여름노래_문서.pdf"]);
	});
	test("restageForRevision preserves pending iCloud wantFiles unless explicitly removed", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const rec = draft();
		const cloudPath = join(lib, "고정.pdf");
		const withWant: DraftRec = { ...rec, id: "RWANT01", ref: "zele-w1", wantFiles: [{ name: "고정.pdf", path: cloudPath }] };
		addDraft(withWant);
		addStagedFile(withWant.id, join(lib, "봄노래_문서.pdf"));
		const model = fakeModel([j(answer({ body: "여름노래도 같이 보내드립니다.", attach: ["여름노래_문서.pdf"] }))]);
		const step = await reviseDraft(withWant.id, "여름노래 파일도 붙여줘", { call: model.call });
		expect(step.ok).toBe(true);
		expect(getDraft(step.id!)?.wantFiles?.map(w => w.name)).toEqual(["고정.pdf"]);
		expect(names(step.id!).sort()).toEqual(["봄노래_문서.pdf", "여름노래_문서.pdf"].sort());

		const dropWant = await reviseDraft(step.id!, "고정 파일은 빼줘", { call: fakeModel([j(answer({ body: "봄노래와 여름노래만 보내드립니다.", detach: ["고정.pdf"] }))]).call });
		expect(dropWant.ok).toBe(true);
		expect(getDraft(dropWant.id!)?.wantFiles).toBeUndefined();
	});
	test("when library has no match, revise tells the model the folder was searched and surfaces missingFiles", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const rec: DraftRec = { id: "RMISS01", kind: "mail", app: "mail", source: "zele", mailId: "T8", ref: "zele-t8", to: "kim@example.com", subject: "문의", body: "확인했습니다.", status: "pending", created: new Date().toISOString(), changes: [], questions: [], item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], subject: "문의", text: "별도 문서 있나요?" } };
		addDraft(rec);
		const model = fakeModel([j(answer({ body: "별도 문서는 폴더에 없어 보내드리기 어렵습니다.", missingFiles: ["별도 문서"] }))]);
		const step = await reviseDraft(rec.id, "별도 문서 있는지 확인해 봐", { call: model.call });
		expect(step.ok).toBe(true);
		expect(model.calls[0]!.user).toContain("attachment folder was searched");
		expect(step.text).toContain("별도 문서");
	});
	test("ADDS_FILE fallback handles >3 tied candidates via pick instead of returning empty", async () => {
		const tie = mkdtempSync(join(tmpdir(), "rd-tie-revise-"));
		for (const n of ["1", "2", "3", "4", "5"]) writeFileSync(join(tie, `캐논_${n}.pdf`), n);
		try {
			enable(env, { attachFolders: { mail: tie } });
			const rec: DraftRec = { id: "RTIE01", kind: "mail", app: "mail", source: "zele", mailId: "T9", ref: "zele-t9", to: "kim@example.com", subject: "Re: 문의", body: "확인했습니다.", status: "pending", created: new Date().toISOString(), changes: [], questions: [], item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], subject: "문의", text: "문의드립니다" } };
			addDraft(rec);
			const model = fakeModel([j(answer({ body: "캐논 자료 같이 보내드립니다." }))]);
			const step = await reviseDraft(rec.id, "캐논 같이 보내줘", { call: model.call, pick: async all => [all[0]!] });
			expect(step.ok).toBe(true);
			expect(names(step.id!)).toEqual(["캐논_1.pdf"]);
		} finally {
			rmSync(tie, { recursive: true, force: true });
		}
	});
	test("body-only verbatim and line-break revisions mentioning file nouns attach nothing, skip library scan, and emit no fileChangeMissed", async () => {
		const extraLib = mkdtempSync(join(tmpdir(), "rd-body-only-"));
		const autoAttachPath = join(env.dir, "custom", "reply-drafts", "auto-attach.json");
		writeFileSync(join(extraLib, "문서A_공용_2부_도면.pdf"), "unrelated");
		mkdirSync(join(env.dir, "custom", "reply-drafts"), { recursive: true });
		writeFileSync(autoAttachPath, JSON.stringify({ fileWords: ["도면"] }));
		const scan = spyOn(library, "listLibraries");
		try {
			enable(env, { attachFolders: { mail: extraLib } });
			const rec: DraftRec = {
				id: "RBODY01",
				kind: "mail",
				app: "mail",
				source: "zele",
				mailId: "TB1",
				ref: "zele-tb1",
				to: "kim@example.com",
				subject: "Re: 자료 문의",
				body: "죄송하지만 어렵습니다.",
				status: "pending",
				created: new Date().toISOString(),
				changes: [],
				questions: [],
				item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], subject: "자료 문의", text: "문서A 2부 도면 부탁드립니다." },
			};
			addDraft(rec);
			const verbatimBody = "안녕하세요. 원본이 다른 분의 도면여서 그 도면을 제가 임의로 수정하는 것은 어렵습니다. 2부로 바꾸는 작업은 진행하기 어렵습니다.";
			const m1 = fakeModel([j(answer({ subject: "Re: 자료 문의", body: verbatimBody }))]);
			const s1 = await reviseDraft(rec.id, `본문을 아래 글 그대로 통째로 바꿔(한 글자도 바꾸지 말 것):\n${verbatimBody}`, { call: m1.call });
			expect(s1.ok).toBe(true);
			expect(names(s1.id!)).toEqual([]);
			expect(draftAttachIssues(getDraft(s1.id!)!)).toEqual([]);
			expect(scan).toHaveBeenCalledTimes(0);
			expect(m1.calls[0]!.user).not.toContain("문서A_공용_2부_도면.pdf");

			const spacedBody = "안녕하세요.\n\n원본이 다른 분의 도면여서 수정은 어렵습니다. 관련 파일은 보내드리지 않습니다.";
			const m2 = fakeModel([j(answer({ subject: "Re: 자료 문의", body: spacedBody }))]);
			const s2 = await reviseDraft(s1.id!, `글자는 그대로 두고 줄바꿈만 아래처럼 맞춰(문단 사이 빈 줄):\n${spacedBody}`, { call: m2.call });
			expect(s2.ok).toBe(true);
			expect(names(s2.id!)).toEqual([]);
			expect(draftAttachIssues(getDraft(s2.id!)!)).toEqual([]);
			expect(scan).toHaveBeenCalledTimes(0);
		} finally {
			scan.mockRestore();
			rmSync(autoAttachPath, { force: true });
			rmSync(extraLib, { recursive: true, force: true });
		}
	});
	test("single-line refusal revision mentioning file nouns does not bypass model decision via matchLibrary or libraryFor", async () => {
		const extraLib = mkdtempSync(join(tmpdir(), "rd-refusal-only-"));
		const autoAttachPath = join(env.dir, "custom", "reply-drafts", "auto-attach.json");
		writeFileSync(join(extraLib, "문서A_공용_2부_도면.pdf"), "unrelated");
		mkdirSync(join(env.dir, "custom", "reply-drafts"), { recursive: true });
		writeFileSync(autoAttachPath, JSON.stringify({ fileWords: ["도면"] }));
		try {
			enable(env, { attachFolders: { mail: extraLib } });
			const rec: DraftRec = {
				id: "RREFUSAL1",
				kind: "mail",
				app: "mail",
				source: "zele",
				mailId: "TB2",
				ref: "zele-tb2",
				to: "kim@example.com",
				subject: "Re: 자료 문의",
				body: "확인했습니다.",
				status: "pending",
				created: new Date().toISOString(),
				changes: [],
				questions: [],
				item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], subject: "자료 문의", text: "문서A 공용 2부 도면 부탁드립니다." },
			};
			addDraft(rec);
			const m1 = fakeModel([j(answer({ subject: "Re: 자료 문의", body: "죄송하지만 문서A 2부 도면은 수정이 어렵습니다." }))]);
			const s1 = await reviseDraft(rec.id, "문서A 공용 2부 도면은 수정이 어렵다고 정중히 거절해줘", { call: m1.call });
			expect(s1.ok).toBe(true);
			expect(names(s1.id!)).toEqual([]);

			const m2 = fakeModel([j(answer({ subject: "Re: 자료 문의", body: "죄송하지만 문서A 2부 도면은 보내드리기 어렵습니다.", fileAction: "keep" }))]);
			const s2 = await reviseDraft(s1.id!, "문서A 도면은 보내드리기 어렵다고 문구를 조금 더 부드럽게", { call: m2.call });
			expect(s2.ok).toBe(true);
			expect(names(s2.id!)).toEqual([]);
			expect(draftAttachIssues(getDraft(s2.id!)!)).toEqual([]);
		} finally {
			rmSync(autoAttachPath, { force: true });
			rmSync(extraLib, { recursive: true, force: true });
		}
	});
});

describe("(f) a file that is slow to download is not lost", () => {
	test("brctl gets the real path of a symlinked folder", () => {
		const real = mkdtempSync(join(tmpdir(), "rd-choice-real-"));
		const link = join(tmpdir(), `rd-choice-link-${process.pid}`);
		writeFileSync(join(real, "곡.pdf"), "x");
		symlinkSync(real, link);
		expect(brctlArgv(join(link, "곡.pdf"))).toEqual(["/usr/bin/brctl", "download", join(realpathSync(real), "곡.pdf")]);
		expect(brctlArgv(join(real, "없음.pdf"))).toEqual(["/usr/bin/brctl", "download", join(real, "없음.pdf")]);
		rmSync(link);
		rmSync(real, { recursive: true, force: true });
	});
	const evicted = () => Object.assign(new Error("EDEADLK: resource deadlock avoided, copyfile"), { code: "EDEADLK" });
	test("the card is posted with the file in wantFiles; the background retry stages it, clears wantFiles and calls changed", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const out = sink();
		let away = true;
		const copy = (src: string, to: string) => {
			if (away) throw evicted();
			copyFileSync(src, to);
		};
		let changed = 0;
		const stage = { copy, download: () => undefined, tries: 0, changed: () => void changed++ };
		expect(await offerMailDraft(springMail, { send: out.send, call: fakeModel([j(answer({ files: ["봄노래_문서.pdf"] }))]).call, stage })).toBe("offered");
		const id = listDrafts()[0]!.id;
		expect(out.sent[0]).toContain(EVICTED_LATER("봄노래_문서.pdf"));
		expect(getDraft(id)!.wantFiles?.map(w => w.name)).toEqual(["봄노래_문서.pdf"]);
		expect(names(id)).toEqual([]);
		await advance(30_000);   // still away: nothing lands, the retry goes on
		expect([names(id), changed]).toEqual([[], 0]);
		away = false;
		await advance(30_000);
		expect(changed).toBe(1);
		expect(names(id)).toEqual(["봄노래_문서.pdf"]);
		expect(getDraft(id)!.wantFiles ?? []).toEqual([]);
	});
	test("a failure that is not an eviction is kept in wantFiles too", async () => {
		const want: Want[] = [];
		const why = await stageFiles("RCHOICE2", [join(lib, "고정.pdf")], want, { copy: () => { throw new Error("boom"); }, tries: 0 });
		expect(why).toEqual(["boom"]);
		expect(want.map(w => w.name)).toEqual(["고정.pdf"]);
	});
	test("a pending draft with wantFiles left by another process gets the same retry", async () => {
		enable(env);
		const rec: DraftRec = { id: "RCHOICE3", kind: "mail", app: "mail", source: "zele", mailId: "T3", ref: "zele-t3", to: "kim@example.com", body: "x", status: "pending", created: new Date().toISOString(), changes: [], questions: [], wantFiles: [{ name: "고정.pdf", path: join(lib, "고정.pdf") }], item: { kind: "mail", from: "Kim <kim@example.com>", text: "x" } };
		addDraft(rec);
		let changed = 0;
		resumeWantedFiles({ changed: () => void changed++ });
		await advance(30_000);
		expect(changed).toBe(1);
		expect(names(rec.id)).toEqual(["고정.pdf"]);
		expect(getDraft(rec.id)!.wantFiles ?? []).toEqual([]);
	});
	test("a retry that ran out is not started again when the cards are read", async () => {
		enable(env);
		const rec: DraftRec = { id: "RCHOICE4", kind: "mail", app: "mail", source: "zele", mailId: "T4", ref: "zele-t4", to: "kim@example.com", body: "x", status: "pending", created: new Date().toISOString(), changes: [], questions: [], wantFiles: [{ name: "고정.pdf", path: join(lib, "고정.pdf") }], item: { kind: "mail", from: "Kim <kim@example.com>", text: "x" } };
		addDraft(rec);
		let tries = 0;
		const opts = { copy: () => { tries++; throw new Error("boom"); } };
		resumeWantedFiles(opts);
		for (let n = 0; n < 10; n++) await advance(30_000);
		expect(tries).toBe(10);
		resumeWantedFiles(opts);
		await advance(30_000);
		expect(tries).toBe(10);
		expect(getDraft(rec.id)!.wantFiles?.map(w => w.name)).toEqual(["고정.pdf"]);
	});
});

describe("(g) phrases that ask for or promise a file", () => {
	test.each(["문서 요청드립니다", "문서 신청해요", "문서집 받고 싶어요"])("%s asks for a file", t => {
		expect(asksForFile(t)).toBe(true);
	});
	test.each(["Mr. Kim 잘 부탁드립니다", "회의 신청해요"])("%s does not", t => {
		expect(asksForFile(t)).toBe(false);
	});
});

describe("(h) follow-up thread candidates and file removal revisions", () => {
	test("a Re: follow-up in a file-request thread surfaces candidates to the model and never auto-stages ambiguous series folders", async () => {
		const seriesDir = mkdtempSync(join(tmpdir(), "rd-choice-series-"));
		try {
			for (const [d, name] of [
				["곡A 1탄/문서", "곡A_1탄.pdf"],
				["곡A 2탄/문서", "곡A_2탄.pdf"],
				["곡A 3탄/문서", "곡A_3탄.pdf"],
			] as const) {
				mkdirSync(join(seriesDir, d), { recursive: true });
				writeFileSync(join(seriesDir, d, name), "bytes");
			}
			enable(env, { attachFolders: { mail: seriesDir } });
			const followMail = {
				...mailFixture,
				key: "c-follow-1",
				subject: "Re: 곡A 문서 요청드립니다",
				from: "Kim <kim@example.com>",
				body: "[image: IMG_0001.jpeg]\n이 버전이요! 감사합니다\n\n-----Original Message-----\n곡A가 여러 버전이 있어서 어떤 문서를 원하시는지 알려주세요.",
			};
			const m1 = fakeModel([j(answer({ subject: "Re: 곡A 문서 요청드립니다", body: "어느 버전인지 알려주시면 보내드리겠습니다.", files: [], questions: ["이미지 버전 확인 필요"] }))]);
			expect(await offerMailDraft(followMail, { send: sink().send, call: m1.call })).toBe("offered");
			expect(m1.calls.filter(c => c.user.includes('"곡A 1탄/문서/곡A_1탄.pdf"'))).toHaveLength(1);
			expect(m1.calls[0]!.user).toContain('"곡A 2탄/문서/곡A_2탄.pdf"');
			expect(names(listDrafts().at(-1)!.id)).toEqual([]);

			const m2 = fakeModel([j(answer({ subject: "Re: 곡A 문서 요청드립니다", body: "요청주신 곡A 문서 보내드립니다." }))]);
			expect(await offerMailDraft({ ...followMail, key: "c-follow-2" }, { send: sink().send, call: m2.call })).toBe("offered");
			expect(names(listDrafts().at(-1)!.id)).toEqual([]);

			const thanksMail = {
				...mailFixture,
				key: "c-thanks-1",
				subject: "Re: 곡A 문서 요청드립니다",
				from: "Kim <kim@example.com>",
				body: "지난 번 공유해 주신 문서로 잘 마쳤습니다. 감사합니다!",
			};
			const m3 = fakeModel([j(answer({ subject: "Re: 곡A 문서 요청드립니다", body: "잘 활용하셨다니 기쁩니다!", files: [] }))]);
			expect(await offerMailDraft(thanksMail, { send: sink().send, call: m3.call })).toBe("offered");
			const thanksRec = listDrafts().at(-1)!;
			expect(names(thanksRec.id)).toEqual([]);
			expect(thanksRec.asksFile).toBeUndefined();
			expect(thanksRec.libraryMiss).toBeUndefined();
		} finally {
			rmSync(seriesDir, { recursive: true, force: true });
		}
	});

	test("reviseDraft on '상관없는 첨부파일은 삭제' retries when model responds fileAction:keep, detaches on files:[], and warns undecided if still kept", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const makeDraft = (id: string) => {
			const rec: DraftRec = {
				id,
				kind: "mail",
				app: "mail",
				source: "zele",
				mailId: id,
				ref: `zele-${id}`,
				to: "kim@example.com",
				subject: "Re: 시리즈 문서 요청",
				body: "요청주신 시리즈 문서 보내드립니다.",
				status: "pending",
				created: new Date().toISOString(),
				changes: [],
				questions: [],
				item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], subject: "Re: 시리즈 문서 요청", text: "[image: IMG_0001.jpeg]\n이 버전이요!" },
			};
			addDraft(rec);
			addStagedFile(rec.id, join(lib, "시리즈_1부.pdf"));
			addStagedFile(rec.id, join(lib, "시리즈_2부.pdf"));
			addStagedFile(rec.id, join(lib, "시리즈_3부.pdf"));
			return rec;
		};

		const d1 = makeDraft("RDEL01");
		const m1 = fakeModel([
			j(answer({ body: "요청주신 시리즈 문서 보내드립니다.", fileAction: "keep" })),
			j(answer({ body: "이미지 확인 후 맞는 문서로 보내드리겠습니다.", files: [], questions: ["이미지 버전 확인 필요"] })),
		]);
		const r1 = await reviseDraft(d1.id, "상관없는 첨부파일은 삭제. 잘 모르겠으면 나한테 이미지 보여줘", { call: m1.call });
		expect(r1.ok).toBe(true);
		expect(m1.calls).toHaveLength(2);
		expect(names(r1.id!)).toEqual([]);

		const d2 = makeDraft("RDEL02");
		const m2 = fakeModel([
			j(answer({ body: "요청주신 시리즈 문서 보내드립니다.", fileAction: "keep" })),
			j(answer({ body: "요청주신 시리즈 문서 보내드립니다.", fileAction: "keep" })),
		]);
		const r2 = await reviseDraft(d2.id, "첨부파일 삭제해줘", { call: m2.call });
		expect(r2.ok).toBe(true);
		expect(m2.calls).toHaveLength(2);
		expect(draftAttachIssues(getDraft(r2.id!)!)).toContain(FILE_CHANGE_UNDECIDED);
	});

	test("3-PDF keep-only repro keeps only selected index, skips library scan, matches partial stem without '첨부', emits undecided when unchanged, and clears libraryMiss on drop-all", async () => {
		const seriesDir = mkdtempSync(join(tmpdir(), "rd-choice-winter-"));
		const pdfs = [
			"(마크 추가)겨울모음_난이도중_공유용 (1).pdf",
			"(마크 추가)겨울모음2탄_자료집(공유).pdf",
			"(마크추가)겨울모음 3탄(감성편)_공유용.pdf",
		];
		for (const f of pdfs) writeFileSync(join(seriesDir, f), `bytes-${f}`);
		const scan = spyOn(library, "listLibraries");
		try {
			enable(env, { attachFolders: { mail: seriesDir } });
			const seedDraft = (id: string, extra: Partial<DraftRec> = {}) => {
				const rec: DraftRec = {
					id,
					kind: "mail",
					app: "mail",
					source: "zele",
					mailId: id,
					ref: `zele-${id}`,
					to: "kim@example.com",
					subject: "Re: 겨울모음 자료집 부탁드립니다",
					body: "겨울모음 자료집 보내드립니다.",
					status: "pending",
					created: new Date().toISOString(),
					changes: [],
					questions: [],
					item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], subject: "겨울모음 자료집 부탁드립니다", text: "겨울모음 자료집 부탁드립니다." },
					...extra,
				};
				addDraft(rec);
				for (const f of pdfs) addStagedFile(rec.id, join(seriesDir, f));
				return rec;
			};

			const d1 = seedDraft("RWINT1");
			const m1 = fakeModel([j(answer({ subject: "Re: 겨울모음 자료집 부탁드립니다", body: "겨울모음 2탄 자료집 보내드립니다.", files: [pdfs[1]!] }))]);
			const r1 = await reviseDraft(d1.id, "겨울모음2탄만 첨부로 넣으면 됨.", { call: m1.call });
			expect(r1.ok).toBe(true);
			expect(names(r1.id!)).toEqual([pdfs[1]!]);
			expect(draftAttachIssues(getDraft(r1.id!)!)).toEqual([]);
			expect(scan).toHaveBeenCalledTimes(0);

			const d2 = seedDraft("RWINT2");
			const m2 = fakeModel([j(answer({ subject: "Re: 겨울모음 자료집 부탁드립니다", body: "겨울모음 2탄 자료집 보내드립니다.", files: [pdfs[1]!] }))]);
			const r2 = await reviseDraft(d2.id, "겨울모음2탄만 보내줘", { call: m2.call });
			expect(r2.ok).toBe(true);
			expect(names(r2.id!)).toEqual([pdfs[1]!]);
			expect(draftAttachIssues(getDraft(r2.id!)!)).toEqual([]);
			expect(scan).toHaveBeenCalledTimes(0);

			const d3 = seedDraft("RWINT3");
			const m3 = fakeModel([j(answer({ subject: "Re: 겨울모음 자료집 부탁드립니다", body: "겨울모음 자료집 보내드립니다.", files: pdfs }))]);
			const r3 = await reviseDraft(d3.id, "겨울모음2탄만 첨부로 넣으면 됨.", { call: m3.call });
			expect(r3.ok).toBe(true);
			const issues3 = draftAttachIssues(getDraft(r3.id!)!);
			expect(issues3).toContain(FILE_CHANGE_UNDECIDED);
			expect(issues3).not.toContain(FILE_CHANGE_MISSED);

			const d4 = seedDraft("RWINT4", { libraryMiss: true });
			const m4 = fakeModel([j(answer({ subject: "Re: 겨울모음 자료집 부탁드립니다", body: "확인했습니다.", files: [] }))]);
			const r4 = await reviseDraft(d4.id, "첨부파일 다 빼줘", { call: m4.call });
			expect(r4.ok).toBe(true);
			expect(names(r4.id!)).toEqual([]);
			expect(getDraft(r4.id!)?.libraryMiss).toBeUndefined();
		} finally {
			scan.mockRestore();
			rmSync(seriesDir, { recursive: true, force: true });
		}
	});
});
