import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalHash } from "../../../hub/approval-send.ts";
import { realMailLink } from "../../../hub/comments/mail-link.ts";
import { parseDraftApproval } from "../../../hub/draft-approval.ts";
import { saveUpload } from "../../../hub/files.ts";
import { msg } from "../../../hub/i18n.ts";
import { composeMail, runMailCli } from "../../../hub/mail-cli.ts";
import { loadPlugins } from "../../../hub/plugins.ts";
import { reasonOf } from "../../../hub/reply-reasons.ts";
import { runDraft } from "../bin/draft.ts";
import { ACCOUNT_HELD, askText, reviseDraft, sendDraft } from "../lib/flow.ts";
import { offerMailDraft } from "../lib/offer.ts";
import { readArgv, readMailBody, replyArgv, sendArgv, sendReasonKey, sendWith, zeleAccountOf } from "../lib/senders.ts";
import { paths } from "../lib/settings.ts";
import { addStagedFile, stagedFiles, stagedName } from "../lib/staged.ts";
import { addDraft, answerDraftById, answerDrafts, getDraft, listDrafts, type DraftRec } from "../lib/store.ts";
import { mailHash, mailView } from "../lib/view.ts";
import type { Runner } from "../lib/tone.ts";
import { enable, fakeModel, goodReply, j, mailFixture, setupEnv } from "./helpers.ts";
import { sealLine } from "../../../hub/approval-seal.ts";

const env = setupEnv();
const lib = mkdtempSync(join(tmpdir(), "rd-acct-lib-"));
afterAll(() => {
	env.cleanup();
	rmSync(lib, { recursive: true, force: true });
});
writeFileSync(join(lib, "(마크추가) 신청_공유용.pdf"), "bytes");
beforeEach(() => {
	for (const p of [paths.config(), paths.drafts(), paths.inbox(), join(env.dir, "draft-files"), join(env.dir, "custom", "apps.json"), join(env.dir, "mail-conversations.json")]) rmSync(p, { force: true, recursive: true });
});

const A1 = "first.account@example.com";
const A2 = "second.account@school.example";
let seq = 0;
const rec = (patch: Partial<DraftRec> = {}): DraftRec => ({
	id: `RACCT${++seq}A`, kind: "mail", app: "mail", source: "zele", mailId: "T42", ref: "zele-t42", to: "kim@example.com", subject: "Re: 회의", body: "네, 확인했습니다.", status: "pending", created: new Date().toISOString(),
	changes: [], questions: [], item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], subject: "회의", text: "회의 일정 문의" }, mode: "reply", ...patch,
});
const fake = () => {
	const calls: string[][] = [];
	const run: Runner = async argv => (calls.push(argv), { code: 0, stdout: "ok", stderr: "" });
	return { calls, run };
};
const emitApproval = (id: string) => writeFileSync(paths.inbox(), `${sealLine(paths.inbox(), { ts: new Date(Date.now() + 1000).toISOString(), kind: "message", source: "web", channel: "mail:x", text: "1) 보내기", picks: [{ q: `이 답장 보낼까요? (${id})`, n: 1, label: "보내기", hash: mailHash(getDraft(id)!) }] })}\n`);
const sink = () => {
	const sent: string[] = [];
	return { sent, send: (_: string, text: string) => void sent.push(text) };
};

// Two accounts behind zele: `whoami` names them, and a thread opens only on the account that holds it.
const twoAccounts = (holders: string[] = []) => {
	const calls: string[][] = [];
	const run: Runner = async argv => {
		calls.push(argv);
		if (argv[1] === "whoami") return { code: 0, stdout: `${A1}\n${A2}\n`, stderr: "" };
		const at = argv.indexOf("--account");
		const found = argv[2] !== "read" || (at > 0 && holders.includes(argv[at + 1]!));
		return { code: found ? 0 : 1, stdout: found ? "ok" : "", stderr: found ? "" : "Multiple accounts matched" };
	};
	return { calls, run };
};
const stored = (rows: unknown[]) => writeFileSync(join(env.dir, "mail-conversations.json"), JSON.stringify(rows));

describe("a mail of an install with several accounts", () => {
	test("a draft of app mail takes the account of the instance of its source; the plain zele source is no instance", () => {
		mkdirSync(join(env.dir, "custom"), { recursive: true });
		writeFileSync(join(env.dir, "custom", "apps.json"), JSON.stringify({ "mail-orders": { app: "mail", filter: { source: "orders", account: A1 } }, "mail-all": { app: "mail", filter: { source: "zele", account: A2 } } }));
		expect(zeleAccountOf(rec({ source: "orders", ref: "order-t42" }))).toBe(A1);
		expect(zeleAccountOf(rec())).toBeUndefined();
	});

	test("a new mail with an origin goes through the account of the origin mail", () => {
		stored([{ key: "zele-t42", account: A2 }]);
		expect(zeleAccountOf(rec({ compose: true, ref: "compose-x", origin: { kind: "mail", id: "zele-t42", text: "메일 답장에 이어서" } }))).toBe(A2);
	});

	test("a waiting draft with no account on record: the account the stored mail was addressed to is recorded and the send is refused `changed` with nothing sent; the next send goes out from it", async () => {
		stored([{ key: "zele-t42", to: `Owner <${A2}>` }]);
		const draft = rec();
		addDraft(draft);
		const shown = mailView(getDraft(draft.id)!);
		const f = twoAccounts([A2]);
		expect(await sendWith(getDraft(draft.id)!, f.run)).toMatchObject({ ok: false, sent: "no", code: "changed" });
		expect(f.calls.some(c => c[2] === "reply")).toBe(false);
		const card = mailView(getDraft(draft.id)!);
		expect([shown.draft.account, card.draft.account]).toEqual([undefined, A2]);
		expect(mailHash(getDraft(draft.id)!)).not.toBe(approvalHash(shown));
		f.calls.length = 0;
		expect((await sendWith(getDraft(draft.id)!, f.run)).ok).toBe(true);
		expect(f.calls.find(c => c[2] === "reply")!.slice(0, 6)).toEqual(["zele", "mail", "reply", "T42", "--account", A2]);
	});

	test("with nothing stored, the one account that opens the thread is recorded and the send is refused `changed`; the next send goes out from it", async () => {
		const draft = rec({ source: "zele", mailId: "T42" });
		addDraft(draft);
		const f = twoAccounts([A2]);
		expect(await sendWith(getDraft(draft.id)!, f.run)).toMatchObject({ ok: false, sent: "no", code: "changed" });
		expect(f.calls.some(c => c[2] === "reply")).toBe(false);
		expect(mailView(getDraft(draft.id)!).draft.account).toBe(A2);
		expect((await sendWith(getDraft(draft.id)!, f.run)).ok).toBe(true);
		expect(f.calls.at(-1)!.slice(0, 6)).toEqual(["zele", "mail", "reply", "T42", "--account", A2]);
	});

	test("the approval text names the account the send goes out from", () => {
		expect(askText(rec({ account: A2 }), []).split("\n")).toContain(`-# 보내는 계정: ${A2}`);
		expect(askText(rec({ account: undefined }), []).includes("보내는 계정")).toBe(false);
	});

	test("no account or both accounts open the thread: nothing is sent and the refusal names the accounts", async () => {
		for (const holders of [[], [A1, A2]]) {
			const f = twoAccounts(holders);
			const out = await sendWith(rec(), f.run);
			expect(out.ok).toBe(false);
			expect(out.message).toContain(A1);
			expect(out.message).toContain(A2);
			expect(f.calls.some(c => c[2] === "reply")).toBe(false);
		}
	});

	test("a new mail with no account to go by is refused; it has no thread to look for", async () => {
		const f = twoAccounts();
		const out = await sendWith(rec({ compose: true, ref: "compose-y" }), f.run);
		expect(out.ok).toBe(false);
		expect(out.message).toContain(A2);
		expect(f.calls.map(c => c[1])).toEqual(["whoami"]);
	});

	test("one account: no probing and no --account", async () => {
		const calls: string[][] = [];
		const run: Runner = async argv => (calls.push(argv), { code: 0, stdout: argv[1] === "whoami" ? A1 : "ok", stderr: "" });
		expect((await sendWith(rec(), run)).ok).toBe(true);
		expect(calls.map(c => c.includes("--account"))).toEqual([false, false, false]);
	});

	test("a failed send says so, for the CLI to tell the owner", async () => {
		addDraft(rec({ id: "RFAILED1" }));
		const f = twoAccounts();
		emitApproval("RFAILED1");
		expect(await sendDraft("RFAILED1", { run: f.run })).toMatchObject({ ok: false, sendFailed: true });
	});
});

describe("zele argv with several accounts", () => {
	test("read, reply and send pass --account when the account is known and nothing when it is not", () => {
		expect(readArgv("T42", A2)).toEqual(["zele", "mail", "read", "T42", "--account", A2]);
		expect(readArgv("T42")).toEqual(["zele", "mail", "read", "T42"]);
		expect(replyArgv("T42", "kim@example.com", "body", [], [], A2)).toEqual(["zele", "mail", "reply", "T42", "--account", A2, "--to", "kim@example.com", "--body", "body"]);
		expect(sendArgv("a@example.com", "제목", "body", [], [], A1)).toEqual(["zele", "mail", "send", "--account", A1, "--to", "a@example.com", "--subject", "제목", "--body", "body"]);
	});

	test("a reply goes through the account the draft recorded, for the read and the reply alike", async () => {
		const f = fake();
		expect((await sendWith(rec({ account: A2 }), f.run)).ok).toBe(true);
		expect(f.calls.map(c => c.slice(0, 6))).toEqual([["zele", "mail", "read", "T42", "--account", A2], ["zele", "mail", "reply", "T42", "--account", A2]]);
	});

	test("a failed send gives a short reason, not zele's English error or the runtime warning printed before it", async () => {
		const stderr = "(node:72075) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\nMultiple accounts matched\n";
		const out = await sendWith(rec({ compose: true, mailId: "compose-x", ref: "compose-x" }), async argv => ({ code: argv[1] === "whoami" ? 0 : 1, stdout: "", stderr: argv[1] === "whoami" ? "" : stderr }));
		expect(out).toMatchObject({ ok: false, message: `보내지 못했어요: ${msg().sendFail.other}` });
	});

	test("a plugin's failure that wraps its tool's stderr reads as the real error, not the runtime warning before it (RDZ4EAK)", async () => {
		const said = "보내지 못했어요: (node:8498) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\nAPI call failed: Error: Invalid ";
		mkdirSync(join(env.dir, "custom", "plugins"), { recursive: true });
		const plugin = join(env.dir, "custom", "plugins", "warned.ts");
		writeFileSync(plugin, `export default { reply: async () => ({ ok: false, message: ${JSON.stringify(said)} }) };`);
		await loadPlugins(env.dir);
		const out = await sendWith(rec({ source: "orders", ref: "order-t42" }), fake().run);
		rmSync(plugin);
		await loadPlugins(env.dir);
		expect(out).toEqual({ ok: false, message: "보내지 못했어요: API call failed: Error: Invalid", sent: "no", code: "rejected", vars: { said: "보내지 못했어요: API call failed: Error: Invalid" } });
	});

	test("plugin failures without sent: \"no\" classify pre-send auth/offline/account/tool/invalid-thread errors as not sent and keep ambiguous ones unsure", async () => {
		const cases: [string, { sent: "no" | "maybe"; code: string }][] = [
			["API call failed: Error: Invalid threadId", { sent: "no", code: "rejected" }],
			["API call failed: Error: Invalid id value", { sent: "no", code: "rejected" }],
			["API call failed: Error: Invalid", { sent: "no", code: "rejected" }],
			["invalid_grant: token expired", { sent: "no", code: "login_expired" }],
			["connect ECONNREFUSED 127.0.0.1:443", { sent: "no", code: "offline" }],
			["Multiple accounts matched", { sent: "no", code: "account_needed" }],
			["Module not found: ./missing.ts", { sent: "no", code: "tool_before_send" }],
			["Invalid recipient address", { sent: "maybe", code: "unknown" }],
			["400 Bad Request", { sent: "maybe", code: "unknown" }],
			["404 Not Found", { sent: "maybe", code: "unknown" }],
			["보내지 못했어요: unexpected error", { sent: "maybe", code: "unknown" }],
			["TypeError: boom\n    at send (/app/plugin.js:400:12)", { sent: "maybe", code: "unknown" }],
		];
		mkdirSync(join(env.dir, "custom", "plugins"), { recursive: true });
		const plugin = join(env.dir, "custom", "plugins", "classify.ts");
		writeFileSync(plugin, `export default { reply: async () => ({ ok: false, message: process.env.TEST_PLUGIN_MSG ?? "" }) };`);
		await loadPlugins(env.dir);
		try {
			for (const [message, want] of cases) {
				process.env.TEST_PLUGIN_MSG = message;
				const out = await sendWith(rec({ source: "orders", ref: "order-classify" }), fake().run);
				expect({ ok: out.ok, sent: out.sent, code: out.code }).toEqual({ ok: false, ...want });
			}
		} finally {
			delete process.env.TEST_PLUGIN_MSG;
			rmSync(plugin, { force: true });
			await loadPlugins(env.dir);
		}
	});

	test("plugin failures with explicit sent: \"maybe\" are never overwritten even when message matches invalid-thread pattern", async () => {
		mkdirSync(join(env.dir, "custom", "plugins"), { recursive: true });
		const plugin = join(env.dir, "custom", "plugins", "explicit-maybe.ts");
		writeFileSync(plugin, `export default { reply: async () => ({ ok: false, sent: "maybe", message: "API call failed: Error: Invalid threadId" }) };`);
		await loadPlugins(env.dir);
		try {
			const out = await sendWith(rec({ source: "orders", ref: "order-maybe" }), fake().run);
			expect({ ok: out.ok, sent: out.sent, code: out.code }).toEqual({ ok: false, sent: "maybe", code: "unknown" });
		} finally {
			rmSync(plugin, { force: true });
			await loadPlugins(env.dir);
		}
	});

	test("a plugin that says nothing left (sent: \"no\") ends as a failed send whose card carries the plugin's own words; without it the send stays unsure", async () => {
		const said = "보내지 못했어요: API call failed: Error: Invalid id value";
		mkdirSync(join(env.dir, "custom", "plugins"), { recursive: true });
		const plugin = join(env.dir, "custom", "plugins", "refused.ts");
		writeFileSync(plugin, `export default { reply: async () => ({ ok: false, sent: "no", message: ${JSON.stringify(said)} }) };`);
		await loadPlugins(env.dir);
		const out = await sendWith(rec({ source: "orders", ref: "order-t43" }), fake().run);
		rmSync(plugin);
		await loadPlugins(env.dir);
		expect(out).toEqual({ ok: false, message: said, sent: "no", code: "rejected", vars: { said } });
		expect(reasonOf("rejected", { app: "메일", ...out.vars }).text).toBe(`메일에서 이 글을 받지 않았어요 (${said})`);
	});

	test("an expired login or a lost connection is told as its own short reason, never with the tool's stack lines", async () => {
		const stack = "Error: invalid_grant: Token has been expired or revoked.\n    at refresh (file:///opt/zele/dist/auth.js:88:11)";
		const out = await sendWith(rec({ compose: true, mailId: "compose-x", ref: "compose-x" }), async argv => ({ code: argv[1] === "whoami" ? 0 : 1, stdout: "", stderr: argv[1] === "whoami" ? "" : stack }));
		expect(out).toEqual({ ok: false, message: `보내지 못했어요: ${msg().sendFail.login}`, sent: "no", code: "login_expired" });
		expect(["Error: invalid_grant: Token expired", "fetch failed", "connect ECONNREFUSED 1.2.3.4:443", "boom"].map(sendReasonKey)).toEqual(["login", "offline", "offline", "other"]);
	});

	test("an older draft without an account takes the account of its stored mail", async () => {
		writeFileSync(join(env.dir, "mail-conversations.json"), JSON.stringify([{ key: "zele-t42", account: A2 }, { key: "zele-t43", account: A1 }]));
		const f = fake();
		await sendWith(rec(), f.run);
		expect(f.calls.every(c => c.includes("--account") && c[c.indexOf("--account") + 1] === A2)).toBe(true);
	});

	test("a new mail goes through the account of its mail app instance", async () => {
		mkdirSync(join(env.dir, "custom"), { recursive: true });
		writeFileSync(join(env.dir, "custom", "apps.json"), JSON.stringify({ "mail-2": { app: "mail", label: "학교", filter: { account: A2 } } }));
		const f = fake();
		await sendWith(rec({ app: "mail-2", compose: true, mailId: "compose-x", ref: "compose-x" }), f.run);
		expect(f.calls.map(c => c.slice(0, 3))).toEqual([["zele", "mail", "search"], ["zele", "mail", "send"]]);
		expect(f.calls.at(-1)).toEqual(["zele", "mail", "send", "--account", A2, "--to", "kim@example.com", "--subject", "Re: 회의", "--body", "네, 확인했습니다."]);
	});

	test("a category instance (filter.source score) composes a new mail through zele, on its account", async () => {
		mkdirSync(join(env.dir, "custom"), { recursive: true });
		writeFileSync(join(env.dir, "custom", "apps.json"), JSON.stringify({ "mail-orders": { app: "mail", label: "문서 요청", filter: { source: "orders", account: A1 } } }));
		enable(env, {});
		const r = await realMailLink({}).compose({ app: "mail-orders", to: "kim@example.com", subject: "문서 보내드려요", body: "안녕하세요. 문서 보내드립니다." });
		if (!r.ok) throw new Error(r.reason);
		const made = getDraft(r.id)!;
		expect(made).toMatchObject({ app: "mail-orders", source: "zele", compose: true });
		const f = fake();
		await sendWith(made, f.run);
		expect(f.calls.at(-1)!.slice(0, 5)).toEqual(["zele", "mail", "send", "--account", A1]);
	});

	describe("a new mail of a category instance that names no account", () => {
		const apps = (more: object = {}) => {
			mkdirSync(join(env.dir, "custom"), { recursive: true });
			writeFileSync(join(env.dir, "custom", "apps.json"), JSON.stringify({ "mail-orders": { app: "mail", label: "문서 요청", filter: { source: "orders" } }, ...more }));
			enable(env, {});
		};
		const compose = async () => {
			const r = await composeMail({ app: "mail-orders", to: ["kim@example.com"], subject: "문서 보내드려요", body: "안녕하세요. 문서 보내드립니다.", notify: false }, { run: twoAccounts().run });
			if (!r.ok) throw new Error(r.error);
			return r.rec;
		};

		test("takes the one account its stored mails came to, over the mailbox app", async () => {
			apps({ mail: { filter: { account: A1 } } });
			stored([{ key: "orders-a", source: "orders", account: A2 }, { key: "other-b", source: "zele", account: A1 }]);
			expect(await compose()).toMatchObject({ account: A2 });
		});

		test("takes the account of the one mailbox it was split from", async () => {
			apps({ mail: { filter: { account: A1 } }, "mail-other": { app: "mail", filter: { source: "other", account: A2 } } });
			expect(await compose()).toMatchObject({ account: A1 });
		});

		test("never guesses: stored mails on two accounts, or two mailboxes, stay undecided", async () => {
			apps({ mail: { filter: { account: A1 } } });
			stored([{ key: "orders-a", source: "orders", account: A1 }, { key: "orders-b", source: "orders", account: A2 }]);
			expect(await compose()).toMatchObject({ accounts: [A1, A2] });
			rmSync(join(env.dir, "mail-conversations.json"));
			apps({ mail: { filter: { account: A1 } }, "mail-2": { app: "mail", filter: { account: A2 } } });
			const held = await compose();
			expect(held.account).toBeUndefined();
			expect(held.accounts).toEqual([A1, A2]);
			apps({ "mail-work": { app: "mail", filter: { account: A1 } } });
			const covered = await compose();
			expect(covered.account).toBeUndefined();
			expect(covered.accounts).toEqual([A1, A2]);
			apps({ mail: { filter: { account: A1 } } });
			writeFileSync(join(env.dir, "mail-conversations.json"), "{ not json");
			expect((await compose()).account).toBeUndefined();
			writeFileSync(join(env.dir, "mail-conversations.json"), "{}");
			expect((await compose()).account).toBeUndefined();
			rmSync(join(env.dir, "mail-conversations.json"));
		});

		test("a received mail of the category is not settled from the mailbox app", () => {
			apps({ mail: { filter: { account: A1 } } });
			expect(zeleAccountOf(rec({ app: "mail-orders", source: "orders", ref: "orders-a" }))).toBeUndefined();
		});

		test("compose --account records a logged-in account and refuses any other", async () => {
			apps();
			const args = ["compose", "--app", "mail-orders", "--to", "kim@example.com", "--subject", "문서 보내드려요"];
			const deps = { run: twoAccounts().run, hub: { post: async () => ({ status: 200 }) } };
			expect((await runMailCli([...args, "--account", A2], "안녕하세요. 문서 보내드립니다.", deps)).code).toBe(0);
			expect(listDrafts().at(-1)).toMatchObject({ account: A2 });
			const before = listDrafts().length;
			expect((await runMailCli([...args, "--account", "nobody@example.com"], "안녕하세요. 문서 보내드립니다.", deps)).code).toBe(2);
			expect(listDrafts()).toHaveLength(before);
		});
	});

	test("the body read at offer time uses the mail's account", async () => {
		const f = fake();
		await readMailBody("zele", "T42", f.run, A2);
		expect(f.calls).toEqual([["zele", "mail", "read", "T42", "--account", A2]]);
	});
});

describe("files are picked before the words are written", () => {
	const askMail = { ...mailFixture, key: "a-1", subject: "신청 문서 부탁드립니다", from: "Student <stu@example.com>", body: "선생님 신청 문서 보내 주세요." };
	const claimed = { action: "draft", reason: "asks for a brief", to: "stu@example.com", subject: "Re: 신청 문서 부탁드립니다", body: "문서 보내드립니다.", questions: ["첨부 폴더를 볼 수 없어 파일을 붙이지 못했습니다", "수업은 언제가 좋으세요?"] };

	test("a model text that says no file can be attached is dropped when a file is attached; other questions stay", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const model = fakeModel([j(claimed)]);
		const out = sink();
		expect(await offerMailDraft(askMail, { send: out.send, call: model.call })).toBe("offered");
		expect(model.calls[0]!.user).toContain('"(마크추가) 신청_공유용.pdf"');
		const card = parseDraftApproval(out.sent[0]!)!;
		expect(card.attachments?.map(a => a.name)).toEqual(["(마크추가) 신청_공유용.pdf"]);
		expect(card.decide).toEqual(["수업은 언제가 좋으세요?"]);
		expect(listDrafts()[0]!.questions).toEqual(["수업은 언제가 좋으세요?"]);
	});

	test("a folder with nothing that fits tells the model so, and the question stays", async () => {
		const empty = mkdtempSync(join(tmpdir(), "rd-acct-empty-"));
		enable(env, { attachFolders: { mail: empty } });
		const model = fakeModel([j(claimed)]);
		const out = sink();
		await offerMailDraft(askMail, { send: out.send, call: model.call });
		rmSync(empty, { recursive: true, force: true });
		expect(model.calls[0]!.user).toContain("No file in the attachment folder fits");
		expect(parseDraftApproval(out.sent[0]!)?.decide).toHaveLength(2);
	});

	test("revising looks for files again: the owner's change names a piece", async () => {
		const other = mkdtempSync(join(tmpdir(), "rd-acct-other-"));
		writeFileSync(join(other, "신청_공유용.pdf"), "bytes");
		enable(env, { attachFolders: { mail: other } });
		const plain = { ...mailFixture, key: "a-2", subject: "회의 일정 문의", body: "다음 주 회의 일정을 알려 주실 수 있을까요?" };
		await offerMailDraft(plain, { send: sink().send, call: fakeModel([j({ action: "draft", reason: "r", to: "kim@example.com", subject: "Re: 회의 일정 문의", body: "확인해 보고 말씀드릴게요.", questions: [] })]).call });
		const first = listDrafts()[0]!;
		expect(stagedFiles(first.id)).toHaveLength(0);
		const step = await reviseDraft(first.id, "신청 문서도 같이 붙여 주세요", { call: fakeModel([j({ action: "draft", reason: "r", to: "kim@example.com", subject: "Re: 회의 일정 문의", body: "확인해 보고 말씀드릴게요. 신청 문서도 보내드립니다.", questions: [] })]).call });
		rmSync(other, { recursive: true, force: true });
		expect(step.ok).toBe(true);
		expect(stagedFiles(step.id!).map(f => f.name)).toEqual(["신청_공유용.pdf"]);
	});

	test("revising keeps files the owner attached by hand and does not add a second copy", async () => {
		enable(env, { attachFolders: { mail: lib } });
		await offerMailDraft(askMail, { send: sink().send, call: fakeModel([j({ ...claimed, questions: [] })]).call });
		const first = listDrafts()[0]!;
		writeFileSync(join(env.dir, "mine.txt"), "mine");
		addStagedFile(first.id, join(env.dir, "mine.txt"));
		const step = await reviseDraft(first.id, "더 짧게", { call: fakeModel([j({ ...claimed, questions: [], body: "문서 보내드립니다. 감사합니다." })]).call });
		expect(stagedFiles(step.id!).map(f => f.name)).toEqual(["(마크추가) 신청_공유용.pdf", "mine.txt"]);
	});

	test("revising a draft that promises a file but has none picks from the library", async () => {
		const empty = mkdtempSync(join(tmpdir(), "rd-acct-late-"));
		enable(env, { attachFolders: { mail: empty } });
		await offerMailDraft(askMail, { send: sink().send, call: fakeModel([j({ ...claimed, questions: [] })]).call });
		const first = listDrafts()[0]!;
		expect(first.libraryMiss).toBe(true);
		writeFileSync(join(empty, "신청_공유용.pdf"), "bytes");
		const step = await reviseDraft(first.id, "더 짧게", { call: fakeModel([j({ ...claimed, questions: [], body: "문서 보내드립니다." })]).call });
		rmSync(empty, { recursive: true, force: true });
		expect(stagedFiles(step.id!).map(f => f.name)).toEqual(["신청_공유용.pdf"]);
		expect(getDraft(step.id!)!.libraryMiss).toBeUndefined();
	});
});

describe("staged file names", () => {
	test("parentheses and brackets stay; only slashes, control characters and leading dots change", () => {
		expect(stagedName("(마크추가) 신청 (1)[a].pdf")).toBe("(마크추가) 신청 (1)[a].pdf");
		expect(stagedName("dir/sub\\문서.pdf")).toBe("문서.pdf");
		expect(stagedName(".hidden.pdf")).toBe("hidden.pdf");
		expect(stagedName("a\u0000b.pdf")).toBe("a_b.pdf");
	});

	test("a second file of the same name gets (2) so the receiver can tell them apart", () => {
		writeFileSync(join(env.dir, "x.pdf"), "x");
		const a = addStagedFile("RDUPNAME1", join(env.dir, "x.pdf"));
		const b = addStagedFile("RDUPNAME1", join(env.dir, "x.pdf"));
		expect([a.name, b.name]).toEqual(["x.pdf", "x (2).pdf"]);
	});
});

describe("an upload named by its path", () => {
	const uploads = () => join(env.dir, "uploads");
	const draft = () => {
		const made = rec();
		addDraft(made);
		return made.id;
	};

	test("draft.ts attach keeps the name it came with, not the stored one", async () => {
		const id = draft();
		for (const name of ["(마크추가) 신청.pdf", "plain.pdf"]) {
			const up = await saveUpload(new File(["x"], name), uploads());
			expect((await runDraft(["attach", id, up.path], "")).code).toBe(0);
		}
		expect(stagedFiles(id).map(f => f.name)).toEqual(["(마크추가) 신청.pdf", "plain.pdf"]);
	});

	test("a new mail's --attach does too", async () => {
		const up = await saveUpload(new File(["x"], "(마크추가) 문서.pdf"), uploads());
		const made = await composeMail({ app: "mail", to: ["kim@example.com"], subject: "안내", body: "안녕하세요. 문서 보내드립니다.", attach: [up.path], notify: false }, {});
		if (!made.ok) throw new Error(made.error);
		expect(stagedFiles(made.rec.id).map(f => f.name)).toEqual(["(마크추가) 문서.pdf"]);
	});

	test("an upload stored before the name was kept loses its stored prefix; a file outside uploads keeps its name", async () => {
		const id = draft();
		const day = join(uploads(), "2026-11-01");
		mkdirSync(day, { recursive: true });
		writeFileSync(join(day, "mhf3k2a1b2c3-_마크추가_ 문서.pdf"), "x");
		writeFileSync(join(env.dir, "mhf3k2a1b2c3-report.pdf"), "x");
		await runDraft(["attach", id, join(day, "mhf3k2a1b2c3-_마크추가_ 문서.pdf")], "");
		await runDraft(["attach", id, join(env.dir, "mhf3k2a1b2c3-report.pdf")], "");
		expect(stagedFiles(id).map(f => f.name)).toEqual(["_마크추가_ 문서.pdf", "mhf3k2a1b2c3-report.pdf"]);
	});
});

describe("mail ridden on a comment reply", () => {
	test("compose carries the library notes and libraryMiss; the view carries the warning", async () => {
		enable(env, { attachFolders: { mail: lib } });
		const link = realMailLink({});
		const r = await link.compose({ app: "mail", to: "kim@example.com", subject: "문서 보내드려요", body: "안녕하세요. 문서 보내드립니다.", fromLibrary: "zzqqxx" });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.libraryMiss).toBe(true);
		expect(r.notes.join(" ")).toContain("찾지 못했어요");
		expect(link.view(r.id)?.notes?.join(" ")).toContain("찾지 못했어요");
	});
});

describe("the account of a draft is settled when the draft is made", () => {
	const offer = async (key: string, run?: Runner) => {
		enable(env, {});
		const out = sink();
		expect(await offerMailDraft({ ...mailFixture, key, id: "T42" }, { send: out.send, call: fakeModel([j(goodReply)]).call, run })).toBe("offered");
		return { card: out.sent[0]!, made: listDrafts().find(d => d.ref === key)! };
	};

	test("the draft records the account its stored mail came to", async () => {
		stored([{ key: "acct-stored", account: A2 }]);
		expect((await offer("acct-stored")).made.account).toBe(A2);
	});

	test("the card names the account the reply goes out from, and a 보내기 approved on one account does not hold for another", () => {
		const one = rec({ account: A1 }), other = { ...one, account: A2 };
		expect(mailView(one).draft.account).toBe(A1);
		expect(mailHash(other)).not.toBe(mailHash(one));
	});

	test("the draft records the one account that opens the thread, and the card stays quiet", async () => {
		const { made, card } = await offer("acct-probe", twoAccounts([A2]).run);
		expect(made.account).toBe(A2);
		expect(card).not.toContain(A1);
	});

	test("undecided among several accounts: the card names them and says it will not send, until an account is set", async () => {
		const { made, card } = await offer("acct-none", twoAccounts().run);
		expect(made.accounts).toEqual([A1, A2]);
		expect(card).toContain(`${A1}, ${A2}`);
		expect(card).toContain(ACCOUNT_HELD);
		mkdirSync(join(env.dir, "custom"), { recursive: true });
		writeFileSync(join(env.dir, "custom", "apps.json"), JSON.stringify({ mail: { app: "mail", filter: { account: A1 } } }));
		expect(askText(made, [])).not.toContain(ACCOUNT_HELD);
	});

	test("draft.ts new settles the account too", async () => {
		enable(env, {});
		const out = await runDraft(["new", "--mail", "zele-t77", "--from", "kim@example.com", "--source", "zele", "--id", "T77"], "회의 일정 알려 주세요", { call: fakeModel([j(goodReply)]).call, run: twoAccounts().run });
		expect(out.lines[0]).toContain(ACCOUNT_HELD);
	});

	test("a new mail composed by the CLI says so too", async () => {
		const made = await composeMail({ app: "mail", to: ["kim@example.com"], subject: "안내", body: "안녕하세요. 안내드립니다.", notify: false }, { run: twoAccounts().run });
		if (!made.ok) throw new Error(made.error);
		expect(askText(made.rec, [])).toContain(ACCOUNT_HELD);
	});

	test("a revised draft keeps saying so", async () => {
		const { made } = await offer("acct-rev", twoAccounts().run);
		const step = await reviseDraft(made.id, "더 짧게", { call: fakeModel([j(goodReply)]).call });
		expect(step.text).toContain(ACCOUNT_HELD);
	});

	test("an older stored mail with no account: a plugin mailer gets the one account it was addressed to", async () => {
		stored([{ key: "order-t42", to: `Owner <${A2}>` }]);
		mkdirSync(join(env.dir, "custom", "plugins"), { recursive: true });
		const plugin = join(env.dir, "custom", "plugins", "acct.ts");
		writeFileSync(plugin, `export default { reply: async d => (globalThis.__acctGot = d.account, { ok: true, message: "보냈어요" }) };`);
		await loadPlugins(env.dir);
		const got = globalThis as { __acctGot?: string };
		expect((await sendWith(rec({ source: "orders", ref: "order-t42" }), twoAccounts().run)).ok).toBe(true);
		expect(got.__acctGot).toBe(A2);
		delete got.__acctGot;
		rmSync(plugin);
		await loadPlugins(env.dir);
	});

	describe("a plugin mailer", () => {
		const plugin = async (name: string, hooks: string) => {
			mkdirSync(join(env.dir, "custom", "plugins"), { recursive: true });
			const file = join(env.dir, "custom", "plugins", `${name}.ts`);
			writeFileSync(file, `export default { reply: async d => (globalThis.__acctSent = [d.account], { ok: true, message: "보냈어요" }), ${hooks} };`);
			await loadPlugins(env.dir);
			return async () => {
				rmSync(file);
				await loadPlugins(env.dir);
			};
		};
		const got = globalThis as { __acctSent?: unknown[] };
		const offerOrder = async (key: string, run: Runner) => {
			enable(env, {});
			const out = sink();
			expect(await offerMailDraft({ ...mailFixture, key, id: "T42.3", source: "orders" }, { send: out.send, call: fakeModel([j(goodReply)]).call, run })).toBe("offered");
			return { card: out.sent[0]!, made: listDrafts().find(d => d.ref === key)! };
		};
		beforeEach(() => void delete got.__acctSent);

		test("one that sends through zele, undecided: same card and same refusal as zele, and the plugin is never called", async () => {
			const done = await plugin("zele-way", `needsAccount: source => source === "orders"`);
			const f = twoAccounts();
			const { card, made } = await offerOrder("brief-none", f.run);
			expect(made.accounts).toEqual([A1, A2]);
			expect(card).toContain(ACCOUNT_HELD);
			const out = await sendWith(made, f.run);
			await done();
			expect(out.ok).toBe(false);
			expect(out.message).toContain(A2);
			expect(got.__acctSent).toBeUndefined();
		});

		test("one that sends through zele gets the one account that opens the thread", async () => {
			const done = await plugin("zele-way2", `needsAccount: source => source === "orders"`);
			const f = twoAccounts([A2]);
			const { card, made } = await offerOrder("brief-probe", f.run);
			expect(made.account).toBe(A2);
			expect(card).not.toContain(ACCOUNT_HELD);
			expect(f.calls.at(-1)).toEqual(["zele", "mail", "read", "T42", "--account", A2]);
			expect((await sendWith(made, f.run)).ok).toBe(true);
			await done();
			expect(got.__acctSent).toEqual([A2]);
		});

		test("one that sends through zele with one account is not held", async () => {
			const done = await plugin("zele-way3", `needsAccount: source => source === "orders"`);
			const run: Runner = async () => ({ code: 0, stdout: A1, stderr: "" });
			const { card, made } = await offerOrder("brief-one", run);
			expect(card).not.toContain(ACCOUNT_HELD);
			expect((await sendWith(made, run)).ok).toBe(true);
			await done();
		});

		test("one with its own mailbox is never held by the zele accounts of the install", async () => {
			const done = await plugin("own-box", "");
			const f = twoAccounts();
			const { card, made } = await offerOrder("brief-own", f.run);
			expect(made.accounts).toBeUndefined();
			expect(card).not.toContain(ACCOUNT_HELD);
			expect((await sendWith(made, f.run)).ok).toBe(true);
			await done();
			expect(got.__acctSent).toEqual([undefined]);
		});
	});

	test("a mailer that cannot even start is a failed send: the reason is reported and the draft stays unsent", async () => {
		addDraft(rec({ id: "RTHROWN1", account: A1 }));
		emitApproval("RTHROWN1");
		const out = await sendDraft("RTHROWN1", { run: async () => { throw new Error("zele not found"); } });
		expect(out).toMatchObject({ ok: false, sendFailed: true });
		expect(out.text).toContain("zele not found");
		expect(getDraft("RTHROWN1")!.status).toBe("pending");
	});
});

describe("answered drafts", () => {
	test("answerDrafts closes the pending and held drafts of a mail as answered, once", () => {
		addDraft(rec({ id: "RANSWER1", ref: "zele-ans" }));
		expect(answerDrafts("zele-ans")).toEqual(["RANSWER1"]);
		expect(getDraft("RANSWER1")).toMatchObject({ status: "answered", closedHow: "external", closedAt: expect.any(String) });
		expect(answerDrafts("zele-ans")).toEqual([]);
	});

	test("answerDraftById closes one pending or held draft by id with closedAt/closedHow and leaves closed ones untouched", () => {
		const at = "2026-12-06T12:00:00.000Z";
		addDraft(rec({ id: "RBYID01", ref: "compose-1", compose: true, status: "pending" }));
		addDraft(rec({ id: "RBYID02", ref: "compose-2", compose: true, status: "sent" }));
		expect(answerDraftById("RBYID01", { at, how: "external" })).toBe(true);
		expect(getDraft("RBYID01")).toMatchObject({ status: "answered", closedAt: at, closedHow: "external" });
		expect(answerDraftById("RBYID01")).toBe(false);
		expect(answerDraftById("RBYID02")).toBe(false);
	});

	test("H4: sendDraft refuses a non-compose mail draft as stale when mail-conversations.json marks the mail replied (webmail/plugin guard)", async () => {
		stored([{ key: "naver-replied-1", source: "naver", reply: "replied" }]);
		addDraft(rec({ id: "RSTALE01", source: "naver", ref: "naver-replied-1" }));
		emitApproval("RSTALE01");
		let sentCalled = false;
		const out = await sendDraft("RSTALE01", { send: async () => (sentCalled = true, { ok: true, message: "sent", sent: "yes" }) });
		expect(out).toMatchObject({ ok: false, sent: "no", code: "stale", text: "이미 이 메일에 답했어요. 이 초안은 보내지 않았어요" });
		expect(sentCalled).toBe(false);
		expect(getDraft("RSTALE01")!.status).toBe("pending");
	});

	test("sendDraft allows a manual reply draft on a mail already replied before it, and refuses if replied after it", async () => {
		const before = "2026-01-01T00:00:00.000Z";
		const created = "2026-01-02T00:00:00.000Z";
		const later = "2026-01-03T00:00:00.000Z";
		stored([{ key: "naver-replied-2", source: "naver", reply: "replied", sentAt: before }]);
		addDraft(rec({ id: "RMAN0001", source: "naver", ref: "naver-replied-2", manual: true, created }));
		emitApproval("RMAN0001");
		let sentCalled = false;
		const ok = await sendDraft("RMAN0001", { send: async () => (sentCalled = true, { ok: true, message: "sent", sent: "yes" }) });
		expect(ok).toMatchObject({ ok: true });
		expect(sentCalled).toBe(true);
		expect(getDraft("RMAN0001")!.status).toBe("sent");

		stored([{ key: "naver-replied-3", source: "naver", reply: "replied", sentAt: later }]);
		addDraft(rec({ id: "RMAN0002", source: "naver", ref: "naver-replied-3", manual: true, created }));
		emitApproval("RMAN0002");
		let laterSent = false;
		const refused = await sendDraft("RMAN0002", { send: async () => (laterSent = true, { ok: true, message: "sent", sent: "yes" }) });
		expect(refused).toMatchObject({ ok: false, sent: "no", code: "stale" });
		expect(laterSent).toBe(false);
	});

	test("L2: realMailLink.compose forwards postLink into draft origin.link", async () => {
		enable(env, {});
		const r = await realMailLink({}).compose({ app: "mail", to: "kim@example.com", subject: "자료", body: "자료 보내드립니다.", commentId: "cm:youtube:c1", postLink: "https://www.youtube.com/watch?v=abc123" });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(getDraft(r.id)?.origin).toEqual({ kind: "comment", id: "cm:youtube:c1", text: "댓글 답글에 이어서", link: "https://www.youtube.com/watch?v=abc123" });
	});
});
