import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSettings, writeSettings } from "../../../hub/app-settings.ts";
import { parseDraftApproval } from "../../../hub/draft-approval.ts";
import { reviseDraft } from "../lib/flow.ts";
import { readLedger } from "../lib/ledger.ts";
import { offerMailDraft, normalizeUrls, requestMailDraft } from "../lib/offer.ts";
import { replyLearning } from "../../../hub/reply-mail.ts";
import { configConflicts, matchMail, matchRule, ruleInstruction } from "../lib/rules.ts";
import { runRules } from "../bin/rules.ts";
import { paths, setApp } from "../lib/settings.ts";
import { stagedFiles } from "../lib/staged.ts";
import { getDraft, listDrafts } from "../lib/store.ts";
import { enable, fakeModel, j, mailFixture, setupEnv } from "./helpers.ts";

// 자동 초안 규칙 (lib/rules.ts): the store behind the settings schema, the one matching call, and an offer drafted by a rule. Names are placeholders.
const env = setupEnv();
const lib = mkdtempSync(join(tmpdir(), "rd-rules-lib-"));
afterAll(() => {
	env.cleanup();
	rmSync(lib, { recursive: true, force: true });
});
mkdirSync(join(lib, "forms"), { recursive: true });
writeFileSync(join(lib, "forms", "신청서.pdf"), "form bytes");
writeFileSync(join(lib, "안내문.pdf"), "guide bytes");
beforeEach(() => {
	for (const p of [paths.config(), paths.drafts(), paths.inbox(), paths.ledger(), paths.toneDir(), join(env.dir, "draft-files")]) rmSync(p, { force: true, recursive: true });
});

const RULE = { name: "자료 요청", when: "신청서를 보내 달라는 메일", how: "신청서를 첨부하고 짧게 인사해요", files: ["forms/신청서.pdf"] };
const other = { name: "견학 문의", when: "견학 날짜를 묻는 메일", how: "가능한 날짜를 물어요" };
const askMail = { ...mailFixture, key: "r-1", subject: "신청서 부탁드립니다", from: "Parent <parent@example.com>", body: "신청서 양식을 보내 주실 수 있을까요?" };
const reply = { action: "draft", reason: "asks for a form", to: "parent@example.com", subject: "Re: 신청서 부탁드립니다", body: "안녕하세요. 신청서 첨부해 드립니다.", questions: [] };
const sink = () => {
	const sent: { target: string; text: string }[] = [];
	const suggested: { key: string; s: unknown }[] = [];
	return { sent, suggested, send: (target: string, text: string) => void sent.push({ target, text }), suggest: (key: string, s: unknown) => void suggested.push({ key, s }) };
};
// The mail app's 자동 초안 switch off, the rules and the 기본 규칙 written through the settings schema like the settings screen does.
function rulesOff(rules: object[], base = "") {
	enable(env, { apps: { mail: { auto: false } }, attachFolders: { mail: lib } });
	writeSettings(env.dir, "mail", { draft_default: base });
	writeSettings(env.dir, "mail", { draft_rules: rules });
}

describe("the rule store (hub/app-settings.ts draft_rules)", () => {
	test("rules get stable ids, default on, and read back the same; the 기본 규칙 is empty by default", () => {
		enable(env);
		const before = readSettings(env.dir, "mail");
		expect(before.find(f => f.key === "draft_default")).toMatchObject({ value: "", placeholder: expect.stringContaining("비워 두면") });
		expect(before.find(f => f.key === "draft_rules")?.value).toEqual([]);
		writeSettings(env.dir, "mail", { draft_rules: [RULE, { ...other, on: false }] });
		const rules = readSettings(env.dir, "mail").find(f => f.key === "draft_rules")?.value;
		expect(rules).toEqual([{ id: "r1", ...RULE, on: true }, { id: "r2", ...other, files: [], on: false }]);
		// a new rule beside kept ids takes the first free one; a duplicate id is renumbered
		writeSettings(env.dir, "mail", { draft_rules: [{ id: "r2", ...other }, { ...RULE, name: "새 규칙" }, { id: "r2", ...RULE }] });
		expect((readSettings(env.dir, "mail").find(f => f.key === "draft_rules")?.value as { id: string }[]).map(r => r.id)).toEqual(["r2", "r1", "r3"]);
	});
	test("a rule without a name or a condition, or with a bad file list, is refused as a whole", () => {
		enable(env);
		expect(() => writeSettings(env.dir, "mail", { draft_rules: [{ when: "x" }] })).toThrow(/이름/);
		expect(() => writeSettings(env.dir, "mail", { draft_rules: [{ name: "x", when: " " }] })).toThrow(/조건/);
		expect(() => writeSettings(env.dir, "mail", { draft_rules: [{ name: "x", when: "y", files: [""] }] })).toThrow(/파일/);
		expect(() => writeSettings(env.dir, "mail", { draft_rules: "x" })).toThrow(/규칙 목록/);
	});
	test("switching another setting of the feature keeps the rules and the 기본 규칙", () => {
		rulesOff([RULE], "존댓말로 짧게");
		setApp("youtube", true);
		const raw = JSON.parse(readFileSync(paths.config(), "utf8"));
		expect(raw.draftRules.mail[0]).toMatchObject({ name: "자료 요청", how: "" });
		expect(raw.draftDefaults).toBeUndefined();
		expect(readSettings(env.dir, "mail").find(f => f.key === "draft_default")?.value).toBe("존댓말로 짧게");
		expect((readSettings(env.dir, "mail").find(f => f.key === "draft_rules")?.value as { how: string }[])[0]!.how).toBe(RULE.how);
		expect(readLedger().filter(r => r.state === "on").map(({ kind, text, scope }) => ({ kind, text, scope }))).toEqual([
			{ kind: "instruction", text: "존댓말로 짧게", scope: { app: "mail" } },
			{ kind: "request", text: RULE.how, scope: { app: "mail", request: "r1" } },
		]);
	});
});

describe("matching", () => {
	const rules = [{ id: "r1", ...other, files: [], on: true }, { id: "r2", ...RULE, on: false }, { id: "r3", ...RULE, on: true }];
	test("no rule on: no model call at all", async () => {
		const m = fakeModel(["1"]);
		expect(await matchRule({ subject: "s", text: "t" }, rules.map(r => ({ ...r, on: false })), m.call)).toBeUndefined();
		expect(m.calls).toHaveLength(0);
	});
	test("one call numbers only the rules that are on; its answer picks the rule, 0 or nonsense picks none", async () => {
		const m = fakeModel(["2", "0", "9", "rule two"]);
		expect((await matchRule({ subject: askMail.subject, text: askMail.body }, rules, m.call))?.id).toBe("r3");
		expect(m.calls[0]!.user).toContain(`1. ${other.when}\n2. ${RULE.when}`);
		expect(m.calls[0]!.user).toContain(askMail.body);
		for (let i = 0; i < 3; i++) expect(await matchRule({ subject: "s", text: "t" }, rules, m.call)).toBeUndefined();
	});
	test("the instruction is the 기본 규칙, the mailbox's lines and the rule's 어떻게, in that order", () => {
		expect(ruleInstruction("존댓말로", { id: "r1", ...RULE, on: true })).toBe(`존댓말로\n${RULE.how}`);
		expect(ruleInstruction("", undefined)).toBeUndefined();
	});
	test("past 2000 characters the rule's 어떻게 stays whole, the mailbox's 어떻게 is cut and its greeting and bans stay", () => {
		const how = "규칙의 어떻게 ".repeat(40);
		const box = ["박스어떻게".repeat(600), '이 보낸 사람(김)에게는 "안녕하세요"(으)로 인사해요.', "쓰지 않을 표현: 귀하."];
		const out = ruleInstruction("기본 규칙 ".repeat(300), { id: "r1", ...RULE, how, on: true }, box)!;
		expect(out.length).toBeLessThanOrEqual(2000);
		expect(out.endsWith(how.trim())).toBe(true);
		for (const kept of box.slice(1)) expect(out).toContain(kept);
		expect(out).not.toContain("기본 규칙");
	});
});

describe("a learned correction against the configured instruction", () => {
	const overrides = (line: string) => async (_system: string, user: string) => (user.includes(line) ? JSON.stringify({ replaces: [{ id: "R1", why: "overridden" }] }) : JSON.stringify({ replaces: [] }));
	test("the 기본 규칙 or a rule's 어떻게 it contradicts is named; nothing configured costs no call", async () => {
		const asked: string[] = [];
		const ask = (line: string) => (system: string, user: string) => (asked.push(user), overrides(line)(system, user));
		expect(await configConflicts({ app: "mail" }, "반말로 짧게", ask("격식체"))).toEqual({ settings: [], other: [] });
		expect(asked).toHaveLength(0);
		rulesOff([RULE], "격식체로 길게 써요");
		const conflict = await configConflicts({ app: "mail" }, "반말로 짧게", ask("격식체"));
		expect(conflict.settings.map(r => [r.kind, r.text])).toEqual([["instruction", "격식체로 길게 써요"]]);
		expect(conflict.other).toEqual([]);
		expect(asked.at(-1)).toContain(RULE.how);
		expect(await configConflicts({ app: "mail" }, "반말로 짧게", ask("없는 줄"))).toEqual({ settings: [], other: [] });
	});
	test("the learning result names the setting the correction replaced; that setting goes off into the correction's record", async () => {
		rulesOff([], "격식체로 길게 써요");
		const learned = await replyLearning(() => ({ learnCall: () => overrides("격식체") })).learn({ source: "revise", ref: "R1", keys: { channel: { app: "mail" } }, words: "반말로 짧게", proposal: {} });
		expect(learned).toMatchObject({ state: "remembered", line: "반말로 짧게" });
		expect(learned.text).toContain('설정을 고쳤어요: "격식체로 길게 써요" → "반말로 짧게"');
		const ledger = readLedger();
		const correction = ledger.find(r => r.kind === "correction" && r.text.endsWith("반말로 짧게"))!;
		expect(correction.state).toBe("on");
		expect(ledger.find(r => r.kind === "instruction")).toMatchObject({ text: "격식체로 길게 써요", state: "off", into: correction.id });
		expect(readSettings(env.dir, "mail").find(f => f.key === "draft_default")?.value).toBe("");
	});
	test("a mailbox's own 어떻게 it contradicts is rewritten to the correction, the line before kept, and box-undo puts it back", async () => {
		rulesOff([]);
		const file = join(env.dir, "custom", "mailboxes.json");
		rmSync(join(env.dir, "mailbox-fixes.jsonl"), { force: true });
		writeFileSync(file, JSON.stringify({ accounts: { mail: { boxes: [{ id: "base", name: "일반", base: true }, { id: "b-work", name: "업무", how: "격식체로 길게 써요" }] } }, pins: {} }));
		const howOf = () => (JSON.parse(readFileSync(file, "utf8")).accounts.mail.boxes as { id: string; how: string }[]).find(b => b.id === "b-work")!.how;
		const learned = await replyLearning(() => ({ learnCall: () => overrides("격식체") })).learn({ source: "revise", ref: "R2", keys: { channel: { app: "mail", room: "b-work" } }, words: "반말로 짧게", proposal: {} });
		expect(learned.text).toContain('설정을 고쳤어요: "격식체로 길게 써요" → "반말로 짧게" (되돌리기: rules.ts box-undo 1)');
		expect(learned.text).not.toContain("설정은 그대로");
		expect(howOf()).toBe("반말로 짧게");
		expect(runRules(["box-undo"], env.dir).lines[0]).toContain('"격식체로 길게 써요" → "반말로 짧게"');
		expect(runRules(["box-undo", "1"], env.dir).code).toBe(0);
		expect(howOf()).toBe("격식체로 길게 써요");
		expect(runRules(["box-undo", "1"], env.dir).code).toBe(1);
	});
});

describe("a lesson of a request kind (같은 요청 종류 규칙은 양쪽에)", () => {
	test("taught on a comment card whose mail met rule r1, it is one rules.json record that the rule's 어떻게 and so the mail drafts read; flipping it to the app takes it out", async () => {
		rulesOff([RULE]);
		const request = { app: "mail", id: "r1", name: RULE.name };
		const learned = await replyLearning(() => ({})).learn({ source: "revise", ref: "C1", keys: { channel: { app: "youtube" }, request }, words: "용도는 묻지 말기", proposal: { scope: "request" } });
		expect(learned).toMatchObject({ state: "remembered", scope: "request", scopes: ["channel", "request", "everywhere"] });
		expect(learned.text).toContain("같은 요청(자료 요청)의 댓글·메일");
		expect(readLedger().filter(r => r.state === "on" && r.text === "용도는 묻지 말기").map(r => [r.kind, r.scope])).toEqual([["request", { app: "mail", request: "r1" }]]);
		const how = (readSettings(env.dir, "mail").find(f => f.key === "draft_rules")?.value as { how: string }[])[0]!.how;
		expect(how).toBe(`${RULE.how}\n용도는 묻지 말기`);
		expect(ruleInstruction("", { id: "r1", ...RULE, how, on: true }, [])).toContain("용도는 묻지 말기");
		const back = await replyLearning(() => ({})).flip("C1", { scope: "channel" });
		expect(back?.scope).toBe("channel");
		expect(readLedger().some(r => r.state === "on" && r.kind === "request" && r.text === "용도는 묻지 말기")).toBe(false);
	});
	test("without a request kind on the draft, a request scope stays the app's own", async () => {
		rulesOff([RULE]);
		const learned = await replyLearning(() => ({})).learn({ source: "revise", ref: "C2", keys: { channel: { app: "mail" } }, words: "용도는 묻지 말기", proposal: { scope: "request" } });
		expect(learned).toMatchObject({ scope: "channel", scopes: ["channel", "everywhere"] });
		expect(readLedger().some(r => r.kind === "request" && r.text === "용도는 묻지 말기")).toBe(false);
	});
});

describe("an offer drafted by a rule", () => {
	test("with 자동 초안 off, a matching mail is drafted with the rule's instruction, its file staged and its badge on the card and the mail", async () => {
		rulesOff([other, RULE], "존댓말로 짧게");
		const m = fakeModel(["2", j(reply)]);
		const out = sink();
		expect(await offerMailDraft({ ...askMail, key: "r-self", source: "acme" }, { send: out.send, call: fakeModel([]).call, own: s => (s === "acme" ? ["parent@example.com"] : []) })).toBe("skipped");
		expect(out.sent).toEqual([]);
		expect(await offerMailDraft(askMail, { send: out.send, suggest: out.suggest, call: m.call })).toBe("offered");
		expect(m.calls).toHaveLength(2);
		expect(m.calls[1]!.user).toContain(`존댓말로 짧게 ${RULE.how}`);
		const d = listDrafts()[0]!;
		expect(d.rule).toEqual({ id: "r2", name: "자료 요청", app: "mail" });
		expect(stagedFiles(d.id).map(f => [f.name, readFileSync(f.path, "utf8")])).toEqual([["신청서.pdf", "form bytes"]]);
		expect(parseDraftApproval(out.sent[0]!.text)).toMatchObject({ rule: "자료 요청", attachments: [{ name: "신청서.pdf" }] });
		expect(out.suggested).toEqual([{ key: "r-1", s: { kind: "reply-draft", label: "답장 초안", ref: d.id, rule: "자료 요청" } }]);
	});
	test("a revision keeps the rule and its files", async () => {
		rulesOff([RULE]);
		const out = sink();
		await offerMailDraft({ ...askMail, key: "r-2" }, { send: out.send, call: fakeModel(["1", j(reply)]).call });
		const first = listDrafts()[0]!;
		const r = await reviseDraft(first.id, "더 짧게", { call: fakeModel([j({ ...reply, body: "신청서 첨부해 드립니다." })]).call });
		expect(r.ok).toBe(true);
		expect(getDraft(r.id!)?.rule).toEqual(first.rule);
		expect(parseDraftApproval(r.text)).toMatchObject({ rule: "자료 요청", attachments: [{ name: "신청서.pdf" }] });
	});
	test("with 자동 초안 off, a mail no rule meets is looked at once and not drafted", async () => {
		rulesOff([RULE]);
		const m = fakeModel(["0", j(reply)]);
		const out = sink();
		expect(await offerMailDraft({ ...askMail, key: "r-3" }, { send: out.send, call: m.call })).toBe("skipped");
		expect(m.calls).toHaveLength(1);
		expect(out.sent).toEqual([]);
		expect(await offerMailDraft({ ...askMail, key: "r-3" }, { send: out.send, call: m.call })).toBe("skipped");
		expect(m.calls).toHaveLength(1);
	});
	test("with 자동 초안 off and no rule on, nothing is called", async () => {
		rulesOff([{ ...RULE, on: false }]);
		const m = fakeModel([j(reply)]);
		expect(await offerMailDraft({ ...askMail, key: "r-4" }, { send: () => {}, call: m.call })).toBe("off");
		expect(m.calls).toHaveLength(0);
	});
	test("with 자동 초안 on, a mail no rule meets is drafted as usual (the 기본 규칙 still applies), with no badge", async () => {
		rulesOff([RULE], "존댓말로 짧게");
		enable(env, { apps: { mail: { auto: true } }, draftRules: { mail: [{ id: "r1", ...RULE, how: "", on: true }] } });
		const m = fakeModel(["0", j(reply)]);
		const out = sink();
		expect(await offerMailDraft({ ...askMail, key: "r-5" }, { send: out.send, call: m.call })).toBe("offered");
		expect(m.calls[1]!.user).toContain("존댓말로 짧게");
		expect(listDrafts()[0]!.rule).toBeUndefined();
		expect(parseDraftApproval(out.sent[0]!.text)?.rule).toBeUndefined();
	});
	test("a mail the gateway judged needs no reply (needs: false) is not auto-drafted, but a rule on still looks at it", async () => {
		enable(env, { apps: { mail: { auto: true } } });
		const m = fakeModel([j(reply)]);
		expect(await offerMailDraft({ ...askMail, key: "r-8", needs: false }, { send: () => {}, call: m.call })).toBe("off");
		expect(m.calls).toHaveLength(0);
		rulesOff([RULE]);
		const r = fakeModel(["1", j(reply)]);
		expect(await offerMailDraft({ ...askMail, key: "r-9", needs: false }, { send: sink().send, call: r.call })).toBe("offered");
	});
	test("with 자동 초안 on and a rule on, a needs: false mail that matches no rule skips without drafting, while a matching one is offered", async () => {
		enable(env, { apps: { mail: { auto: true } }, draftRules: { mail: [{ id: "r1", ...RULE, on: true }] } });
		const noHit = fakeModel(["0", j(reply)]);
		const out = sink();
		expect(await offerMailDraft({ ...askMail, key: "r-10", needs: false }, { send: out.send, call: noHit.call })).toBe("skipped");
		expect(noHit.calls).toHaveLength(1);
		expect(out.sent).toEqual([]);
		const hit = fakeModel(["1", j(reply)]);
		expect(await offerMailDraft({ ...askMail, key: "r-11", needs: false }, { send: out.send, call: hit.call })).toBe("offered");
		expect(hit.calls).toHaveLength(2);
	});
	test("a rule file that is not there is named on the card", async () => {
		rulesOff([{ ...RULE, files: ["없는 파일.pdf"] }]);
		const out = sink();
		expect(await offerMailDraft({ ...askMail, key: "r-6" }, { send: out.send, call: fakeModel(["1", j(reply)]).call })).toBe("offered");
		expect(out.sent[0]!.text).toContain("규칙에 적힌 파일을 찾지 못했어요: 없는 파일.pdf");
	});
	test("the feature switched off for the whole install: rules draft nothing", async () => {
		enable(env, { enabled: false, draftRules: { mail: [{ id: "r1", ...RULE, on: true }] } });
		const m = fakeModel(["1", j(reply)]);
		expect(await offerMailDraft({ ...askMail, key: "r-7" }, { send: () => {}, call: m.call })).toBe("off");
		expect(m.calls).toHaveLength(0);
	});
	test("a mailing list (list: true) skips with 0 tokens even when draft rules are on, unless explicitly requested", async () => {
		rulesOff([RULE]);
		const m = fakeModel(["1", j(reply)]);
		expect(await offerMailDraft({ ...askMail, key: "r-list-1", list: true, needs: false }, { send: () => {}, call: m.call })).toBe("skipped");
		expect(m.calls).toHaveLength(0);
		expect(await requestMailDraft({ ...askMail, key: "r-list-2", list: true }, { send: sink().send, call: fakeModel(["0", j(reply)]).call })).toBe("offered");
	});
	test("matchMail SKIP skips promotional mails when not requested and needs !== true, but never overrides requested or needs: true", async () => {
		const r1 = [{ id: "r1", ...RULE, on: true }];
		expect(await matchMail({ subject: "Sale", text: "50% off" }, r1, [], fakeModel(["SKIP"]).call)).toEqual({ skip: true });
		enable(env, { apps: { mail: { auto: true } }, draftRules: { mail: r1 } });
		const skipAuto = fakeModel(["SKIP", j(reply)]);
		expect(await offerMailDraft({ ...askMail, key: "r-skip-1", needs: false }, { send: () => {}, call: skipAuto.call })).toBe("skipped");
		expect(skipAuto.calls).toHaveLength(1);
		const keepNeeds = fakeModel(["SKIP", j(reply)]);
		expect(await offerMailDraft({ ...askMail, key: "r-skip-2", needs: true }, { send: sink().send, call: keepNeeds.call })).toBe("offered");
		expect(keepNeeds.calls).toHaveLength(2);
		const keepReq = fakeModel(["SKIP", j(reply)]);
		expect(await requestMailDraft({ ...askMail, key: "r-skip-3", needs: false }, { send: sink().send, call: keepReq.call })).toBe("offered");
		expect(keepReq.calls).toHaveLength(2);
	});
	test("matchMail instructs the model not to match a request rule from an inherited Re:/Fwd: subject alone", async () => {
		const m = fakeModel(["0"]);
		await matchMail({ subject: "Re: 문서 부탁드립니다", text: "지난번 자료 감사합니다!" }, [{ id: "r1", ...RULE, on: true }], [], m.call);
		expect(m.calls[0]!.system).toContain("Re:/Fwd:");
	});
	test("normalizeUrls replaces long and tracking-query URLs with [URL] before slicing while keeping short links intact", async () => {
		const shortUrl = "https://example.com/docs/v2";
		const utmUrl = "https://example.com/p?utm_source=mail";
		const clickUrl = "https://go.example.com/r?click_id=99";
		const trackUrl = "https://go.example.com/t?track=abc";
		const redirUrl = "https://go.example.com/r?redirect=1";
		const longUrl = `https://example.com/${"a".repeat(70)}`;
		expect(normalizeUrls(`See ${shortUrl}, ${utmUrl}, ${clickUrl}, ${trackUrl}, ${redirUrl}, ${longUrl}`)).toBe(`See ${shortUrl}, [URL], [URL], [URL], [URL], [URL]`);
		enable(env);
		const m = fakeModel([j(reply)]);
		const huge = `${`https://track.example.com/${"x".repeat(100)} `.repeat(90)}\n중요한 질문: 다음 주 화요일 가능하세요?`;
		expect(await offerMailDraft({ ...askMail, key: "r-url-1", body: huge }, { send: sink().send, call: m.call })).toBe("offered");
		expect(m.calls[0]!.user).toContain("중요한 질문: 다음 주 화요일 가능하세요?");
		expect(m.calls[0]!.user).toContain("[URL]");
	});
});
