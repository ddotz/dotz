import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachIssues } from "../../../hub/attach-check.ts";
import { realMailLink } from "../../../hub/comments/mail-link.ts";
import { claimsAttachment } from "../../../hub/attach-claim.ts";
import { asksForFile } from "../../../hub/draft-approval.ts";
import { keywords } from "../lib/library.ts";
import { stagedFiles } from "../lib/staged.ts";
import { enable, setupEnv } from "./helpers.ts";

const env = setupEnv();
const songs = mkdtempSync(join(tmpdir(), "rd-auto-attach-"));
afterAll(() => {
	env.cleanup();
	rmSync(songs, { recursive: true, force: true });
});
for (const [dir, name] of [["Orbit 오빗/문서", "Orbit 공개본.pdf"], ["Nova 노바/문서", "노바 공개본.pdf"], ["Nova 노바/문서", "노바 내부용.pdf".normalize("NFD")], ["Orbit 오빗/문서", "Orbit 내부용 brief.pdf"], ["Orbit 오빗/소리", "오빗Orbit_내부용.mp3"], ["Comet 혜성/소리", "혜성_내부용.mp3"]]) {
	mkdirSync(join(songs, dir!), { recursive: true });
	writeFileSync(join(songs, dir!, name!), "bytes");
}
const rulesFile = () => join(env.dir, "custom", "reply-drafts", "auto-attach.json");
const setRules = (rules: unknown) => writeFileSync(rulesFile(), typeof rules === "string" ? rules : JSON.stringify(rules));
beforeEach(() => {
	rmSync(rulesFile(), { force: true });
	enable(env, { attachFolders: { mail: songs } });
});

const spec = { app: "mail", to: "kim@example.com", subject: "자료 보내드려요", body: "안녕하세요. 자료 보내드립니다." };
const compose = async (more: { fromLibrary: string; request?: string }) => {
	const r = await realMailLink({}).compose({ ...spec, ...more });
	if (!r.ok) throw new Error(r.reason);
	return { names: stagedFiles(r.id).map(f => f.name).sort(), notes: r.notes, libraryMiss: r.libraryMiss };
};

describe("files withheld from automatic mail drafts", () => {
	test("a default install withholds nothing and narrows nothing", async () => {
		const { names } = await compose({ fromLibrary: "Orbit 오빗 내부용 brief 공개본", request: "샀어요" });
		expect(names).toEqual(["Orbit 내부용 brief.pdf"]);
	});

	test("a configured install withholds a file whose path matches; another pattern still lets the audio through", async () => {
		setRules({ withhold: ["내부용"] });
		expect((await compose({ fromLibrary: "Orbit 오빗 내부용 brief 공개본" })).names).toEqual(["Orbit 공개본.pdf"]);
		setRules({ withhold: ["^(?!.*\\.mp3$).*내부용"] });
		expect((await compose({ fromLibrary: "Orbit 오빗 내부용 brief 공개본" })).names).toEqual(["Orbit 공개본.pdf", "오빗Orbit_내부용.mp3"].sort());
	});

	test("the install's narrowing rule takes only its files of one work, or nothing and the install's own note", async () => {
		const narrow = { when: ["샀어요"], only: "\\.mp3$", note: "확인 필요: 소리 파일만 붙이는데 찾지 못했어요" };
		setRules({ narrow });
		expect((await compose({ fromLibrary: "Orbit 오빗 샀어요", request: "Orbit 샀어요" })).names).toEqual(["오빗Orbit_내부용.mp3"]);
		expect((await compose({ fromLibrary: "Orbit 오빗 샀어요" })).names.length).toBeGreaterThan(1);
		const unsure = await compose({ fromLibrary: "내부용 샀어요", request: "내부용 샀어요" });
		expect(unsure.names).toEqual([]);
		expect(unsure.notes).toEqual([narrow.note]);
		expect(unsure.libraryMiss).toBe(true);
	});

	test("a file name stored decomposed, as a Mac can, is matched like any other", async () => {
		setRules({ withhold: ["내부용"] });
		expect((await compose({ fromLibrary: "Nova 노바 내부용 공개본" })).names).toEqual(["노바 공개본.pdf"]);
	});

	test.each([["not json", "{"], ["a misspelled key", { withold: ["내부용"] }], ["a narrow of the wrong type", { narrow: 0 }], ["a bad pattern", { withhold: ["("] }], ["a wrong shape", { narrow: { when: "샀어요", only: "x" } }]])("%s attaches nothing and says so", async (_, bad) => {
		setRules(bad);
		const { names, notes, libraryMiss } = await compose({ fromLibrary: "Orbit 오빗 공개본" });
		expect(names).toEqual([]);
		expect(notes.join(" ")).toContain("auto-attach.json");
		expect(libraryMiss).toBeFalsy();
	});
});

describe("the install's own file words", () => {
	test("a default install does not know them; a configured one treats them as a document", () => {
		const check = { subject: "Re: 문의", body: "쿼크본 보내드립니다.", files: [] };
		expect(asksForFile("쿼크본 부탁드립니다")).toBe(false);
		expect(claimsAttachment("쿼크본 보내드립니다")).toBe(false);
		expect(attachIssues(check)).toEqual([]);
		setRules({ fileWords: ["쿼크본"] });
		expect(asksForFile("쿼크본 부탁드립니다")).toBe(true);
		expect(claimsAttachment("쿼크본 보내드립니다")).toBe(true);
		expect(attachIssues(check).map(i => i.kind)).toEqual(["missing"]);
	});

	test("a file word in a name ties the file to nothing", () => {
		const check = { subject: "자료", body: "쿼크본 보내드립니다.", files: ["쿼크본 alpha.pdf", "other beta.pdf"] };
		expect(attachIssues(check).map(i => i.kind)).toEqual(["unrelated"]);
		setRules({ fileWords: ["쿼크본"] });
		expect(attachIssues(check)).toEqual([]);
	});

	test("a sound word of the install counts as audio, and a default install knows it as nothing", () => {
		const check = { subject: "자료", body: "쿼크음 보내드립니다.", files: ["쿼크음.pdf"] };
		expect(asksForFile("쿼크음 부탁드립니다")).toBe(false);
		expect(attachIssues(check)).toEqual([]);
		setRules({ audioWords: ["쿼크음"] });
		expect(asksForFile("쿼크음 부탁드립니다")).toBe(true);
		expect(attachIssues(check).map(i => i.kind)).toContain("partial");
	});

	test("a Latin word matches whole, at a sentence end too; a two-letter one stays clear of an abbreviation", () => {
		expect(asksForFile("Could you send the zine.")).toBe(false);
		setRules({ fileWords: ["zine"], audioWords: ["qx"] });
		expect(asksForFile("Could you send the zine.")).toBe(true);
		expect(asksForFile("Could you send the zines?")).toBe(true);
		expect(claimsAttachment("I'm sending the zines")).toBe(true);
		expect(asksForFile("magazines 부탁드립니다")).toBe(false);
		expect(claimsAttachment("Qx 보내드립니다")).toBe(true);
		expect(claimsAttachment("Qx. Kim 보내드립니다")).toBe(false);
		expect(claimsAttachment("Here's Qx Kim's address")).toBe(false);
	});

	test("a noise word in a name ties the file to nothing, and it is no file word", () => {
		const check = { subject: "자료", body: "쿼크회 파일 보내드립니다.", files: ["쿼크회 alpha.pdf", "other beta.pdf"] };
		expect(attachIssues(check).map(i => i.kind)).toEqual(["unrelated"]);
		setRules({ noiseWords: ["쿼크회"] });
		expect(attachIssues(check)).toEqual([]);
		expect(asksForFile("쿼크회 부탁드립니다")).toBe(false);
	});

	test("a compound filename whose suffix is in the install's noise or audio words matches the title without letting another title pass", () => {
		setRules({ noiseWords: ["키보드"], audioWords: ["배경트랙"] });
		const draft = { subject: "달빛 소나타", body: "달빛 소나타 음원 보내드립니다." };
		expect(attachIssues({ ...draft, files: ["달빛소나타키보드배경트랙_작업실_작성자.mp3"] })).toEqual([]);
		expect(attachIssues({ ...draft, files: ["겨울동화키보드배경트랙_작업실_작성자.mp3"] }).map(i => i.kind)).toEqual(["unrelated"]);
	});

	test("a generic word of the install ranks no library file", async () => {
		expect(keywords("쿼크본 alpha")).toEqual(["쿼크본", "alpha"]);
		setRules({ genericWords: ["쿼크본"] });
		expect(keywords("쿼크본 alpha")).toEqual(["alpha"]);
		const { scoreOf } = await import("../lib/library.ts");
		expect(scoreOf({ rel: "곡A/쿼크본/곡A.pdf", path: "/x/곡A/쿼크본/곡A.pdf", size: 10 }, { subject: "", text: "어떤 쿼크본을 원하시는지" })).toBe(0);
	});
});

// Sends the check refused on a partner install (2026-11-05..13), with that install's own words: each case's draft, files and received mail as they
// were at the refusal, and the verdict it should have had.
describe("real refusals of the attach check", () => {
	const real = JSON.parse(readFileSync(join(import.meta.dir, "attach-refusals.fixture.json"), "utf8")) as { rules: unknown; cases: (Parameters<typeof attachIssues>[0] & { id: string; verdict: string[] })[] };
	const byId = (id: string) => real.cases.find(c => c.id === id)!;

	for (const c of real.cases)
		test(`${c.id}: ${c.verdict.join(", ") || "sent"}`, () => {
			setRules(real.rules);
			expect(attachIssues(c).map(i => i.kind)).toEqual(c.verdict);
		});

	test("the same drafts without the file their words promise still refuse", () => {
		setRules(real.rules);
		const mr = byId("R4HJZKL"), parts = byId("RPHEZPT");
		expect(attachIssues({ ...mr, files: mr.files.filter(f => !f.endsWith(".mp3")) }).map(i => i.kind)).toEqual(["partial"]);
		expect(attachIssues({ ...parts, files: parts.files.filter(f => !f.endsWith(".mp3")) }).map(i => i.kind)).toEqual(["partial"]);
		expect(attachIssues({ ...parts, files: [...parts.files, "다른곡 배경 MR.mp3"] }).map(i => i.kind)).toEqual(["unrelated"]);
	});
});

describe("library matching precision, root narrow, kind words and compose request", () => {
	test("exact full-term match outscores truncated wordVariants (푸른숲 beats 푸른별/푸른달)", async () => {
		const root = mkdtempSync(join(tmpdir(), "rd-exact-"));
		try {
			for (const f of ["푸른숲.pdf", "푸른별.pdf", "푸른달.pdf", "Rock&Roll!.pdf"]) writeFileSync(join(root, f), "bytes");
			const { matchLibrary } = await import("../lib/library.ts");
			expect((await matchLibrary(root, { subject: "푸른숲", text: "" })).map(f => f.rel)).toEqual(["푸른숲.pdf"]);
			expect((await matchLibrary(root, { subject: "", text: "푸른숲 보내주세요" })).map(f => f.rel)).toEqual(["푸른숲.pdf"]);
			expect((await matchLibrary(root, { subject: "RockRoll", text: "" })).map(f => f.rel)).toEqual(["Rock&Roll!.pdf"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("composeMail strips kind words (withoutKindWords) and handles narrow for root-level files", async () => {
		const root = mkdtempSync(join(tmpdir(), "rd-root-narrow-"));
		try {
			for (const f of ["푸른숲_1.mp3", "푸른숲_2.mp3", "다른파일_음원.mp3"]) writeFileSync(join(root, f), "bytes");
			enable(env, { attachFolders: { mail: root } });
			setRules({ narrow: { when: ["샀어요"], only: "\\.mp3$" } });
			const res = await compose({ fromLibrary: "푸른숲 음원", request: "푸른숲 샀어요" });
			expect(res.names).toEqual(["푸른숲_1.mp3", "푸른숲_2.mp3"]);
			const miss = await compose({ fromLibrary: "없는작품 음원" });
			expect(miss.names).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("draftAttachIssues passes rec.request for compose mails that carry a comment request", async () => {
		const { draftAttachIssues } = await import("../lib/view.ts");
		const doc = join(songs, "Orbit 오빗/문서/Orbit 공개본.pdf");
		const r = await realMailLink({}).compose({ app: "mail", to: "fan@example.com", subject: "Orbit 자료 보내드려요", body: "안녕하세요. Orbit 요청하신 자료 보내드립니다.", attach: [doc], request: "Orbit 음원 부탁드립니다 fan@example.com" });
		if (!r.ok) throw new Error(r.reason);
		const { getDraft } = await import("../lib/store.ts");
		const rec = getDraft(r.id)!;
		const issues = draftAttachIssues(rec);
		expect(issues.join(" ")).toContain("음원");
	});
});

describe("withhold, narrow, and fail-closed auto-attach enforcement in flow.ts", () => {
	test("candidatesFor and libraryFor exclude withheld files, obey narrow, and fail closed on invalid rules", async () => {
		const { candidatesFor, libraryFor } = await import("../lib/flow.ts");
		const rule = { id: "paid", name: "paid", on: true, when: "샀어요", how: "", files: ["Orbit 오빗/문서/Orbit 내부용 brief.pdf", "Orbit 오빗/문서/Orbit 공개본.pdf", "Orbit 오빗/소리/오빗Orbit_내부용.mp3"] } as unknown as Parameters<typeof candidatesFor>[2];
		const item = { kind: "mail" as const, from: "fan@example.com", subject: "Orbit 자료 문의", text: "Orbit 샀어요 파일 부탁드려요" };
		const meta = { source: "zele", ref: "zele-withhold-1", app: "mail", request: "Orbit 샀어요" };

		setRules({ withhold: ["내부용"], narrow: { when: ["샀어요"], only: "\\.(pdf|mp3)$", note: "특수 필터" } });
		const cand = await candidatesFor(item, meta, rule);
		expect(cand?.files.map(f => f.rel)).toEqual(["Orbit 오빗/문서/Orbit 공개본.pdf"]);

		const notes: string[] = [];
		const lib = await libraryFor(item, meta, {}, notes);
		expect(lib?.map(f => f.rel)).toEqual(["Orbit 오빗/문서/Orbit 공개본.pdf"]);

		setRules({ withhold: ["("] });
		expect(await candidatesFor(item, meta, rule)).toEqual({ files: [], missing: [] });
		const errNotes: string[] = [];
		expect(await libraryFor(item, meta, {}, errNotes)).toEqual([]);
		expect(errNotes.join(" ")).toContain("auto-attach.json");
	});

	test("reviseDraft / restageForRevision enforces withhold, narrow, and auto-attach error without leaking withheld files", async () => {
		const { addDraft, getDraft } = await import("../lib/store.ts");
		const { reviseDraft } = await import("../lib/flow.ts");
		const { fakeModel, goodReply, j } = await import("./helpers.ts");
		addDraft({
			id: "RWH01",
			kind: "mail",
			app: "mail",
			source: "zele",
			mailId: "m-wh-1",
			ref: "zele-wh-1",
			to: "fan@example.com",
			subject: "Re: Orbit",
			body: "안녕하세요.",
			request: "Orbit 샀어요",
			status: "pending",
			created: new Date(Date.now() - 60_000).toISOString(),
			changes: [],
			questions: [],
			item: { kind: "mail", app: "mail", from: "fan@example.com", subject: "Orbit", text: "Orbit 샀어요 자료 보내주세요" },
		});
		setRules({ withhold: ["내부용"], narrow: { when: ["샀어요"], only: "\\.pdf$" } });
		const prompts: string[] = [];
		const m = fakeModel([j({ ...goodReply, body: "Orbit 공개본 첨부드립니다.", files: ["Orbit 오빗/문서/Orbit 내부용 brief.pdf", "Orbit 오빗/문서/Orbit 공개본.pdf"] })]);
		const r = await reviseDraft("RWH01", "Orbit 파일 붙여줘", {
			call: async (sys, usr) => {
				prompts.push(usr);
				return m.call(sys, usr);
			},
		});
		expect(r.ok).toBe(true);
		expect(prompts[0]).not.toContain("Orbit 내부용 brief.pdf");
		expect(prompts[0]).not.toContain("오빗Orbit_내부용.mp3");
		expect(stagedFiles(r.id!).map(f => f.name)).toEqual(["Orbit 공개본.pdf"]);

		setRules("{broken");
		const badCall = fakeModel([j({ ...goodReply, body: "Orbit 파일 보내드립니다." })]);
		const r2 = await reviseDraft(r.id!, "다른 Orbit 파일 붙여줘", { call: badCall.call });
		expect(r2.ok).toBe(true);
		expect(getDraft(r2.id!)?.notes?.join(" ")).toContain("auto-attach.json");
	});

	test("candidatesFor keeps lower-ranked and tied narrow.only files instead of collapsing to one top score", async () => {
		const { candidatesFor } = await import("../lib/flow.ts");
		const root = mkdtempSync(join(tmpdir(), "rd-narrow-cands-"));
		try {
			mkdirSync(join(root, "항목A/소리"), { recursive: true });
			mkdirSync(join(root, "항목B/소리"), { recursive: true });
			mkdirSync(join(root, "항목B/문서"), { recursive: true });
			writeFileSync(join(root, "항목A/소리/항목A_샘플_안내.mp3"), "bytes");
			writeFileSync(join(root, "항목B/소리/항목B_트랙.mp3"), "bytes");
			writeFileSync(join(root, "항목B/문서/항목B_문서.pdf"), "bytes");
			enable(env, { attachFolders: { mail: root } });
			setRules({ narrow: { when: ["샀어요"], only: "\\.mp3$" } });
			const item = { kind: "mail" as const, from: "fan@example.com", subject: "Re: 샘플 음원 요청", text: "항목B 음원 부탁드립니다\n\n이전에 문서를 샀어요 샘플 음원 부탁드려요 안내" };
			const cand = await candidatesFor(item, { source: "zele", ref: "zele-narrow-cands" });
			const rels = cand?.files.map(f => f.rel) ?? [];
			expect(rels).toContain("항목B/소리/항목B_트랙.mp3");
			expect(rels).not.toContain("항목B/문서/항목B_문서.pdf");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
