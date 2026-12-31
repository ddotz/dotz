import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { learningSettled, type FlowDeps } from "../features/reply-drafts/lib/flow.ts";
import { draftRules } from "../features/reply-drafts/lib/draft-rules.ts";
import { HEADINGS, paths, profileBullets, toneFile } from "../features/reply-drafts/lib/settings.ts";
import { addDraft, getDraft, listDrafts, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { stagedFiles, stagedRoot } from "../features/reply-drafts/lib/staged.ts";
import { recordMail } from "./mail.ts";
import { mailHash } from "../features/reply-drafts/lib/view.ts";
import { appendSealed } from "./approval-seal.ts";
import { composeMail, runMailCli } from "./mail-cli.ts";

const dir = mkdtempSync(join(tmpdir(), "mail-cli-"));
const before = process.env.DOTZ_DIR;
process.env.DOTZ_DIR = dir;
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
	if (before === undefined) delete process.env.DOTZ_DIR;
	else process.env.DOTZ_DIR = before;
});

const LESSON = "일정을 알리는 메일 끝에는 '감사합니다'로 맺는다";
const composed = (id: string): DraftRec =>
	({ id, kind: "mail", app: "mail", source: "zele", mailId: `compose-${id}`, ref: `compose-${id.toLowerCase()}`, compose: true, to: "kim@example.com", subject: "Re: 다음 주 일정 안내", body: "다음 주 모임은 수요일 저녁이에요. 감사합니다.", editedFrom: "다음 주 모임은 수요일 저녁이에요.", status: "pending", created: new Date(Date.now() - 60_000).toISOString(), changes: [], questions: [], item: { kind: "mail", app: "mail", from: "kim@example.com", text: "", subject: "다음 주 일정 안내" } }) as unknown as DraftRec;

test("a compose mail the owner edited and sent by hand with mail-cli send --draft is learned once, through the learn call it is given", async () => {
	addDraft(composed("RCOMP01"));
	appendSealed(paths.inbox(), { ts: new Date(Date.now() + 5000).toISOString(), kind: "message", source: "web", text: "1) 보내기", picks: [{ q: "이 메일 보낼까요? (RCOMP01)", n: 1, label: "보내기", hash: mailHash(getDraft("RCOMP01")!) }] });
	const asked: string[] = [];
	const deps: FlowDeps & { hub: { post: () => Promise<{ status: number }> } } = {
		send: async () => ({ ok: true as const, message: "메일을 보냈어요" }),
		learnCall: app => async system => (asked.push(app), system.startsWith("You learn how") ? JSON.stringify({ lesson: LESSON, everywhere: false }) : JSON.stringify({ replaces: [] })),
		hub: { post: async () => ({ status: 200 }) },
	};
	const out = await runMailCli(["send", "--draft", "RCOMP01"], "", deps);
	expect(out.code).toBe(0);
	await learningSettled();
	expect(asked).toEqual(["mail"]);
	expect(profileBullets(draftRules(getDraft("RCOMP01")!, getDraft("RCOMP01")!.item).tone, HEADINGS.corrections)).toEqual([expect.stringMatching(new RegExp(`^\\d{4}-\\d{2}-\\d{2}: ${LESSON}$`))]);
});

test("mail-cli reply makes the store's reply draft of a received mail and prints its card; again on the same mail it is the same draft's new version", async () => {
	recordMail({ key: "zele-thread-r1", source: "zele", id: "thread-r1", subject: "자료 문의", from: "Fan <fan@example.com>", at: "2031-01-01T00:00:00Z" });
	const file = join(dir, "reply-body.txt");
	writeFileSync(file, "안녕하세요. 자료 보내드려요.\n");
	const out = await runMailCli(["reply", "zele-thread-r1", "--body-file", file], "");
	expect(out.code).toBe(0);
	const made = listDrafts().filter(d => d.ref === "zele-thread-r1" && d.status === "pending");
	expect(made.map(d => ({ source: d.source, to: d.to, subject: d.subject, body: d.body, compose: d.compose }))).toEqual([{ source: "zele", to: "Fan <fan@example.com>", subject: "Re: 자료 문의", body: "안녕하세요. 자료 보내드려요.", compose: undefined }]);
	expect(out.lines.join("\n")).toContain(made[0]!.id);
	writeFileSync(file, "안녕하세요. 자료를 다시 보내드려요.");
	const again = await runMailCli(["reply", "zele-thread-r1", "--body-file", file], "");
	expect(again.code).toBe(0);
	expect(listDrafts().filter(d => d.ref === "zele-thread-r1" && d.status === "pending").map(d => [d.id, d.body])).toEqual([[made[0]!.id, "안녕하세요. 자료를 다시 보내드려요."]]);
	expect((await runMailCli(["reply", "zele-thread-none", "--body-file", file], "")).code).toBe(2);
});

const files = mkdtempSync(join(tmpdir(), "mail-cli-files-"));
afterAll(() => rmSync(files, { recursive: true, force: true }));
const compose = (more: object) => composeMail({ app: "mail", to: ["kim@example.com"], subject: "자료 보내드려요", body: "안녕하세요. 자료 보내드립니다.", notify: false, ...more });

test("a webmail mail app cannot carry files: attach and from-library are refused before anything is staged", async () => {
	writeFileSync(join(files, "ok.pdf"), "bytes");
	mkdirSync(join(dir, "custom", "webmail", "corp"), { recursive: true });
	writeFileSync(join(dir, "custom", "webmail", "corp", "spec.json"), "{}");
	writeFileSync(join(dir, "custom", "apps.json"), JSON.stringify({ "mail-corp": { app: "mail", label: "회사", filter: { source: "webmail:corp" } } }));
	mkdirSync(join(dir, "custom", "reply-drafts"), { recursive: true });
	writeFileSync(join(dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { "mail-corp": files } }));
	for (const more of [{ attach: [join(files, "ok.pdf")] }, { fromLibrary: "ok" }]) {
		const made = await compose({ app: "mail-corp", ...more });
		expect(made).toMatchObject({ ok: false, error: expect.stringContaining("파일을 붙여 보낼 수 없어요") });
	}
	expect((await compose({ app: "mail-corp" })).ok).toBe(true);
	expect(existsSync(stagedRoot()) ? readdirSync(stagedRoot()) : []).toEqual([]);
});

test("the install's narrow rule reads a request typed decomposed (NFD) like the composed word it lists", async () => {
	const songs = mkdtempSync(join(tmpdir(), "mail-cli-songs-"));
	for (const [d, name] of [["Orbit 오빗/문서", "Orbit 공개본.pdf"], ["Orbit 오빗/소리", "오빗Orbit_내부용.mp3"], ["Orbit 오빗/문서", "Orbit 내부용 brief.pdf"]] as const) {
		mkdirSync(join(songs, d), { recursive: true });
		writeFileSync(join(songs, d, name), "bytes");
	}
	writeFileSync(join(dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { mail: songs } }));
	writeFileSync(join(dir, "custom", "reply-drafts", "auto-attach.json"), JSON.stringify({ narrow: { when: ["샀어요"], only: "\\.mp3$" } }));
	const names = async (request: string) => {
		const made = await compose({ fromLibrary: "Orbit 오빗 샀어요", request });
		if (!made.ok) throw new Error(made.error);
		return stagedFiles(made.rec.id).map(f => f.name);
	};
	expect(await names("Orbit 샀어요")).toEqual(["오빗Orbit_내부용.mp3"]);
	expect(await names("Orbit 샀어요".normalize("NFD"))).toEqual(["오빗Orbit_내부용.mp3"]);
	rmSync(songs, { recursive: true, force: true });
});

test("composeMail populates item.self from configured app account so recipient_self is enforced", async () => {
	writeFileSync(join(dir, "custom", "apps.json"), JSON.stringify({ mail: { app: "mail", filter: { account: "owner@example.net" } } }));
	const made = await composeMail({ app: "mail", to: ["kim@example.com"], subject: "안내", body: "안녕하세요.", notify: false });
	expect(made.ok).toBe(true);
	if (made.ok) expect(made.rec.item.self).toContain("owner@example.net");
});

test("composeMail --from-library does not auto-attach tied files across multiple top-level work directories", async () => {
	const works = mkdtempSync(join(tmpdir(), "mail-cli-ambig-"));
	try {
		for (const [d, name] of [
			["곡A 1탄/문서", "곡A_1탄.pdf"],
			["곡A 2탄/문서", "곡A_2탄.pdf"],
			["곡A 3탄/문서", "곡A_3탄.pdf"],
		] as const) {
			mkdirSync(join(works, d), { recursive: true });
			writeFileSync(join(works, d, name), "bytes");
		}
		writeFileSync(join(dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true, attachFolders: { mail: works } }));
		const made = await compose({ fromLibrary: "곡A" });
		expect(made.ok).toBe(true);
		if (made.ok) {
			expect(stagedFiles(made.rec.id)).toEqual([]);
			expect(made.rec.libraryMiss).toBe(true);
		}
	} finally {
		rmSync(works, { recursive: true, force: true });
	}
});

test("composeMail allows 1201..6000 char body as a warning and hard-refuses >6000 chars as too_long", async () => {
	const ok1243 = await compose({ body: "가".repeat(1243) });
	expect(ok1243.ok).toBe(true);
	if (ok1243.ok) {
		expect(ok1243.rec.check?.refuse).toEqual([]);
		expect(ok1243.rec.check?.warn).toContain("the body is 1243 characters; the limit is 1200");
		expect(ok1243.notes).toContain("확인: 본문이 1243자예요 (최대 1200자)");
	}
	const ok6000 = await compose({ body: "가".repeat(6000) });
	expect(ok6000.ok).toBe(true);
	if (ok6000.ok) expect(ok6000.rec.check?.refuse).toEqual([]);
	const over = await compose({ body: "가".repeat(6001) });
	expect(over).toMatchObject({ ok: false, code: 1, error: expect.stringContaining("the body is 6001 characters; the limit is 6000") });
});

test("composeMail without request keeps item.text empty and skips style-judge for standing/corrections rules while preserving deterministic bans and contentBans", async () => {
	const tf = toneFile({ app: "mail" });
	mkdirSync(join(dir, "custom", "reply-drafts", "tone"), { recursive: true });
	writeFileSync(tf, "## 말투\n\n- 업체·기관 담당자에게는 격식체로 쓴다\n\n## 고친 점\n\n- 2030-03-01: 신분이 애매하면 중립형으로 쓴다\n\n## 금지\n\n- 무조건\n");
	const judgeCalls: { system: string; user: string }[] = [];
	const judge = async (system: string, user: string) => {
		judgeCalls.push({ system, user });
		return JSON.stringify({ violations: [{ rule: 1, about: "content", quote: "어디에 쓰실", why: "용도" }] });
	};
	const clean = await composeMail({ app: "mail", to: ["kim@example.com"], subject: "업무 안내", body: "안녕하세요. 업체A 담당자님께 업무 안내드립니다.", notify: false }, { judge });
	expect(clean.ok).toBe(true);
	if (clean.ok) {
		expect(clean.rec.item.text).toBe("");
		expect(clean.rec.check).toEqual({ refuse: [], warn: [], judged: [] });
	}
	expect(judgeCalls).toHaveLength(0);

	const banned = await composeMail({ app: "mail", to: ["kim@example.com"], subject: "업무 안내", body: "무조건 내일까지 보내드립니다.", notify: false }, { judge });
	expect(banned.ok).toBe(true);
	if (banned.ok) expect(banned.rec.check).toEqual({ refuse: [], warn: ["it uses the forbidden expression '무조건'"], judged: [] });
	expect(judgeCalls).toHaveLength(0);

	writeFileSync(tf, "## 말투\n\n- 업체·기관 담당자에게는 격식체로 쓴다\n\n## 금지\n\n- 내용: 용도를 묻지 않기\n");
	const contentHit = await composeMail({ app: "mail", to: ["kim@example.com"], subject: "업무 안내", body: "어디에 쓰실 예정인지 알려주세요.", notify: false }, { judge });
	expect(contentHit.ok).toBe(true);
	expect(judgeCalls).toHaveLength(1);
	expect(judgeCalls[0]!.user).toContain("용도를 묻지 않기");
	expect(judgeCalls[0]!.user).not.toContain("업체·기관 담당자");
	expect(judgeCalls[0]!.user).toContain("<<<MESSAGE\n\nMESSAGE>>>");
	if (contentHit.ok) expect(contentHit.rec.check?.judged).toEqual(["쓰지 않기로 한 내용이 들어 있어요: 용도를 묻지 않기"]);
});
