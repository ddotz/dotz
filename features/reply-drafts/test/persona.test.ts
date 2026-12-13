// The writer identity (owner 2026-10-23): the first use of a source reads a whole batch of the user's own sent texts and analyses it into
// "## 정체성" of that profile; drafts are written as that person; corrections refine it every REFINE_EVERY. Separate per app and per room.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runOnboard } from "../bin/onboard.ts";
import { ensureKakaoRoom } from "../lib/kakao-tone.ts";
import { offerMailDraft } from "../lib/offer.ts";
import { COMMENT_TONE_VERSION, corpusFile, learnFirst, maybeRefine, REFINE_EVERY } from "../lib/persona.ts";
import { identityOf, loadStyle, markLearned, paths, recordCorrection, templatesOf, toneFile, writeAtomic, writeIdentity } from "../lib/settings.ts";
import { enable, fakeModel, goodReply, j, mailFixture, seedRules, setupEnv } from "./helpers.ts";

const env = setupEnv();
afterAll(env.cleanup);
beforeEach(() => {
	for (const p of [paths.config(), paths.drafts(), paths.toneDir(), paths.ledger(), paths.learned(), paths.corpusDir(), paths.personalFeature(), join(env.dir, "custom", "sns")]) rmSync(p, { force: true, recursive: true });
	enable(env);
});

const MAIL_ID = ["존댓말(해요체)로 짧게 쓴다", "인사 없이 바로 본론으로 들어간다", "끝은 '확인 부탁드려요.'로 맺는다"];
const sent = ["To: a@example.com\nSubject: 견적\n\n안녕하세요. 견적서 보내드려요.\n확인 부탁드려요.\n\n> 이전 메일 인용", "자료 첨부했어요. 확인 부탁드려요."];

test("the identity drops what could identify someone and keeps at most 12 lines", async () => {
	const analyze = fakeModel([j({ identity: ["해요체를 쓴다", "메일 끝에 kim@example.com을 적는다", "010-1234-5678로 연락을 받는다", "https://x.example 링크를 붙인다", ...Array.from({ length: 20 }, (_, i) => `습관 ${i}`)] })]);
	await offerMailDraft(mailFixture, { send: () => {}, call: fakeModel([j(goodReply)]).call, analyze: analyze.call, sentTexts: async () => sent });
	const out = identityOf({ app: "mail" });
	expect(out[0]).toBe("해요체를 쓴다");
	expect(out.some(l => /@|010-|https/.test(l))).toBe(false);
	expect(out).toHaveLength(12);
});

test("an analysis that is not JSON leaves no identity", async () => {
	await offerMailDraft(mailFixture, { send: () => {}, call: fakeModel([j(goodReply)]).call, analyze: fakeModel(["not json"]).call, sentTexts: async () => sent });
	expect(identityOf({ app: "mail" })).toEqual([]);
});

test("the first mail reads the sent mailbox once, analyses it into the mail identity, and the draft is written as that person", async () => {
	const analyze = fakeModel([j({ identity: MAIL_ID, templates: [{ when: "자료 요청", lines: ["{이름}님 안녕하세요.", "요청하신 {자료} 보내드려요.", "문의는 kim@example.com으로"] }] })]);
	const draft = fakeModel([j(goodReply)]);
	let reads = 0;
	const sentTexts = async () => (reads++, sent);
	expect(await offerMailDraft(mailFixture, { send: () => {}, call: draft.call, analyze: analyze.call, sentTexts })).toBe("offered");
	expect(reads).toBe(1);
	expect(analyze.calls[0]!.user).toContain("견적서 보내드려요.");
	expect(analyze.calls[0]!.user).toContain("(answering: 이전 메일 인용)");
	expect(analyze.calls[0]!.system).toContain("templates");
	expect(templatesOf({ app: "mail" })).toEqual(["자료 요청 => {이름}님 안녕하세요. | 요청하신 {자료} 보내드려요."]);
	expect(readFileSync(corpusFile({ app: "mail" }), "utf8")).toContain("견적서 보내드려요.");
	expect(identityOf({ app: "mail" })).toEqual(MAIL_ID);
	expect(readFileSync(toneFile({ app: "mail" }), "utf8")).toContain("- 확인 부탁드려요.");
	expect(draft.calls[0]!.user).toContain("- 존댓말(해요체)로 짧게 쓴다");
	expect(draft.calls[0]!.user).toContain("- 자료 요청 => {이름}님 안녕하세요.");

	expect(await offerMailDraft({ ...mailFixture, key: "m-2" }, { send: () => {}, call: draft.call, analyze: analyze.call, sentTexts })).toBe("offered");
	expect(reads).toBe(1);
	expect(analyze.calls).toHaveLength(1);
});

test("a mailbox with nothing to read yet is asked again a day later, not with every mail; a failed read still lets the draft go out", async () => {
	let reads = 0;
	const draft = fakeModel([j(goodReply)]);
	const empty = async () => (reads++, [] as string[]);
	await offerMailDraft({ ...mailFixture, key: "e-1" }, { send: () => {}, call: draft.call, analyze: fakeModel(["x"]).call, sentTexts: empty });
	await offerMailDraft({ ...mailFixture, key: "e-2" }, { send: () => {}, call: draft.call, analyze: fakeModel(["x"]).call, sentTexts: empty });
	expect(reads).toBe(1);
	markLearned(["mail~empty-logged"], new Date(new Date().getTime() - 2 * 86_400_000));
	const failing = async () => Promise.reject(new Error("zele down"));
	const logs: string[] = [];
	expect(await offerMailDraft({ ...mailFixture, key: "e-3" }, { send: () => {}, call: draft.call, analyze: fakeModel(["x"]).call, sentTexts: failing, log: l => void logs.push(l) })).toBe("offered");
	expect(logs.join("\n")).toContain("zele down");
});

test("a kakao room is swept from its history into its own identity; another room keeps its own; the app identity is the fallback", async () => {
	const reader = (lines: string[]) => async () => ({ messages: async () => lines.map((text, i) => ({ fromMe: true, type: 1, text, id: i }) as any) });
	await ensureKakaoRoom("101", reader(["ㅇㅋ 내일 봐"]), fakeModel([j({ identity: ["반말로 짧게 말한다"] })]).call);
	await ensureKakaoRoom("102", reader(["네 확인했습니다."]), fakeModel([j({ identity: ["합니다체로 답한다"] })]).call);
	expect(identityOf({ app: "kakao", room: "101" })).toEqual(["반말로 짧게 말한다"]);
	expect(identityOf({ app: "kakao", room: "102" })).toEqual(["합니다체로 답한다"]);
	writeIdentity({ app: "kakao" }, ["카톡 기본 말투"]);
	expect(loadStyle({ app: "kakao", room: "101" }).identity).toEqual(["반말로 짧게 말한다"]);
	expect(loadStyle({ app: "kakao", room: "999" }).identity).toEqual(["카톡 기본 말투"]);
});

test(`every ${REFINE_EVERY} corrections fold into the identity; a reply that is not an identity keeps the old one`, async () => {
	writeIdentity({ app: "mail" }, MAIL_ID);
	const refine = fakeModel([j({ identity: [...MAIL_ID, "날짜는 숫자로 쓴다"] })]);
	for (let i = 1; i < REFINE_EVERY; i++) {
		recordCorrection({ app: "mail" }, `고침 ${i}`, new Date("2030-01-01"));
		expect(await maybeRefine({ app: "mail" }, refine.call)).toBe(false);
	}
	recordCorrection({ app: "mail" }, "날짜는 숫자로 써 줘", new Date("2030-01-01"));
	expect(await maybeRefine({ app: "mail" }, refine.call)).toBe(true);
	expect(refine.calls[0]!.user).toContain("날짜는 숫자로 써 줘");
	expect(identityOf({ app: "mail" }).at(-1)).toBe("날짜는 숫자로 쓴다");
	for (let i = 0; i < REFINE_EVERY; i++) recordCorrection({ app: "mail" }, `또 ${i}`, new Date("2030-01-02"));
	expect(await maybeRefine({ app: "mail" }, fakeModel(["모르겠어요"]).call)).toBe(false);
	expect(identityOf({ app: "mail" }).at(-1)).toBe("날짜는 숫자로 쓴다");
});

test("onboard on --app youtube reads the past replies and saves the identity with the examples", async () => {
	mkdirSync(join(env.dir, "custom", "sns"), { recursive: true });
	writeFileSync(join(env.dir, "custom", "sns", "config.json"), JSON.stringify({ youtube: { channel_id: "UC0" } }));
	const sns = { connected: () => true, ownTexts: async () => ["영상 봐 주셔서 고마워요.", "다음 영상도 기대해 주세요!"] };
	const out = await runOnboard(["on", "--app", "youtube"], async () => ({ code: 1, stdout: "", stderr: "" }), false, sns, fakeModel([j({ identity: ["밝고 다정하게 답한다"] })]).call);
	expect(out.code).toBe(0);
	expect(identityOf({ app: "youtube" })).toEqual(["밝고 다정하게 답한다"]);
	expect(readFileSync(toneFile({ app: "youtube" }), "utf8")).toContain("- 영상 봐 주셔서 고마워요.");
});

test("a comment source's first sweep keeps the reply templates the user wrote, once; a tuned profile is left as it is", async () => {
	const key = { app: "youtube" };
	writeAtomic(toneFile(key), "## 답장 틀\n- 감사 => 고마워요 {이름}님\n");
	const model = fakeModel([j({ identity: ["밝고 다정하게 답한다"], templates: [{ when: "질문", lines: ["링크는 설명란에 있어요."] }] })]);
	const texts = async () => ["링크는 설명란에 있어요.\n> 어디서 받나요?"];
	expect(await learnFirst(key, texts, "유튜브 댓글", model.call, new Date(), COMMENT_TONE_VERSION)).toBe("learned");
	expect(identityOf(key)).toEqual(["밝고 다정하게 답한다"]);
	expect(templatesOf(key)).toEqual(["감사 => 고마워요 {이름}님"]);
	expect(await learnFirst(key, texts, "유튜브 댓글", model.call, new Date(), COMMENT_TONE_VERSION)).toBe("known");
	expect(model.calls).toHaveLength(1);

	const tuned = { app: "tuned" };
	writeAtomic(toneFile(tuned), "## 정체성\n- 짧게 답한다\n");
	seedRules(tuned, { correction: ["2030-01-01: 존댓말로"] });
	const before = readFileSync(toneFile(tuned), "utf8");
	expect(await learnFirst(tuned, texts, "유튜브 댓글", model.call, new Date(), COMMENT_TONE_VERSION)).toBe("known");
	expect(readFileSync(toneFile(tuned), "utf8")).toBe(before);
	expect(model.calls).toHaveLength(1);
});

test("maybeRefine rejects template overwrites that newly truncate sentences with ellipsis and keeps existing templates", async () => {
	const existingTemplates = [
		"자료 요청 => {이름}님 안녕하세요. | 안내 문구 A는 무료로 공유해 드리고 있습니다. | 문단 B도 함께 확인해 주세요.",
		"보류 안내 => 죄송해요... 지금은 어렵습니다.",
	];
	writeIdentity({ app: "mail" }, MAIL_ID, existingTemplates);
	const truncated = fakeModel([
		j({
			identity: [...MAIL_ID, "문단 사이에 빈 줄을 둔다"],
			templates: [
				{ when: "자료 요청", lines: ["{이름}님 안녕하세요.", "안내 문구 A는 ... 무료로 공유해 드리고 있습니다..."] },
				{ when: "보류 안내", lines: ["죄송해요... 지금은 어렵습니다."] },
			],
		}),
	]);
	for (let i = 0; i < REFINE_EVERY; i++) recordCorrection({ app: "mail" }, `교정 ${i}`, new Date("2030-01-01"));
	expect(await maybeRefine({ app: "mail" }, truncated.call)).toBe(true);
	expect(truncated.calls[0]!.system).toMatch(/\.\.\.|…/);
	expect(identityOf({ app: "mail" }).at(-1)).toBe("문단 사이에 빈 줄을 둔다");
	expect(templatesOf({ app: "mail" })).toEqual(existingTemplates);

	const unicodeEllipsis = fakeModel([
		j({
			identity: [...MAIL_ID, "문단 사이에 빈 줄을 둔다"],
			templates: [{ when: "자료 요청", lines: ["안내 문구 A는 무료로 공유해 드리고 있습니다…"] }],
		}),
	]);
	for (let i = 0; i < REFINE_EVERY; i++) recordCorrection({ app: "mail" }, `유니코드 ${i}`, new Date("2030-01-02"));
	expect(await maybeRefine({ app: "mail" }, unicodeEllipsis.call)).toBe(true);
	expect(templatesOf({ app: "mail" })).toEqual(existingTemplates);

	const cleanUpdate = fakeModel([
		j({
			identity: [...MAIL_ID, "문단 사이에 빈 줄을 둔다"],
			templates: [
				{ when: "자료 요청", lines: ["{이름}님 안녕하세요.", "안내 문구 A는 무료로 공유해 드리고 있습니다.", "문단 B도 함께 확인해 주세요."] },
				{ when: "보류 안내", lines: ["죄송해요... 지금은 어렵습니다."] },
			],
		}),
	]);
	for (let i = 0; i < REFINE_EVERY; i++) recordCorrection({ app: "mail" }, `정상 ${i}`, new Date("2030-01-03"));
	expect(await maybeRefine({ app: "mail" }, cleanUpdate.call)).toBe(true);
	expect(templatesOf({ app: "mail" })).toEqual(existingTemplates);
});
