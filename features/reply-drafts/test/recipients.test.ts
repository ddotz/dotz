// 답장 | 전체 답장 and the 받는 사람·참조 of a mail reply draft: the address math (features/reply-drafts/lib/recipients.ts) and what each
// sender gets of it (lib/senders.ts): zele --to / --cc, a webmail-no-api site refusing a 참조 or several recipients in Korean, a plugin's
// to / cc / all. No mail is sent: the runner is a fake.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { policyOf } from "../../../hub/reply-reasons.ts";
import { sendDraft } from "../lib/flow.ts";
import { replyArgv, sendArgv, sendWith } from "../lib/senders.ts";
import { parseRecipients, recipientList, recipientText, replyRecipients } from "../lib/recipients.ts";
import { paths } from "../lib/settings.ts";
import { addDraft, type DraftRec } from "../lib/store.ts";
import type { Runner } from "../lib/tone.ts";
import { enable, pick, setupEnv } from "./helpers.ts";

const env = setupEnv();
afterAll(env.cleanup);
beforeEach(() => {
	for (const p of [paths.config(), paths.drafts(), join(env.dir, "draft-files")]) rmSync(p, { force: true, recursive: true });
	enable(env);
});

const MAIL = { sender: "Kim <kim@example.com>", to: "Me <me@example.net>, Lee <lee@example.com>", cc: "Park <park@example.com>, Me <me@example.net>", self: ["me@example.net"] };

describe("답장 and 전체 답장", () => {
	test("답장 goes to the sender alone, with no 참조", () => {
		expect(replyRecipients(MAIL).reply).toEqual({ to: ["kim@example.com"], cc: [] });
	});

	test("전체 답장 adds the original's 받는 사람·참조 and leaves the owner's own addresses out", () => {
		expect(replyRecipients(MAIL).all).toEqual({ to: ["kim@example.com", "lee@example.com"], cc: ["park@example.com"] });
	});

	test("a 참조 that is already a 받는 사람 is not sent twice", () => {
		expect(replyRecipients({ sender: "kim@example.com", to: "lee@example.com", cc: "Lee <LEE@example.com>", self: [] }).all).toEqual({ to: ["kim@example.com", "lee@example.com"], cc: [] });
	});

	test("a sender the source names without an address stays as it is; a mail with no other people is the same answer either way", () => {
		expect(replyRecipients({ sender: "Kim", self: [] }).all).toEqual(replyRecipients({ sender: "Kim", self: [] }).reply);
		expect(recipientList("Kim")).toEqual(["Kim"]);
	});

	test("the stored form is the comma list every sender already takes", () => {
		expect(recipientText(["kim@example.com", "lee@example.com"])).toBe("kim@example.com, lee@example.com");
	});
});

describe("the addresses the owner types", () => {
	test("every entry must carry an address; a name with an address in it is read as the address", () => {
		expect(parseRecipients(["kim@example.com", "Lee <lee@example.com>"])).toEqual({ ok: true, list: ["kim@example.com", "lee@example.com"] });
		expect(parseRecipients(["lee"])).toEqual({ ok: false, error: "'lee'은(는) 메일 주소가 아니에요" });
	});

	test("the owner's own address is refused here, not at send time", () => {
		expect(parseRecipients(["Me <me@example.net>"], ["me@example.net"])).toEqual({ ok: false, error: "me@example.net은(는) 내 주소라서 받는 사람이 될 수 없어요" });
	});

	test("more than the cap is refused; nothing sent is an empty list", () => {
		expect(parseRecipients(Array.from({ length: 21 }, (_, i) => `a${i}@example.com`)).ok).toBe(false);
		expect(parseRecipients(undefined)).toEqual({ ok: true, list: [] });
	});
});

let seq = 0;
const rec = (patch: Partial<DraftRec> = {}): DraftRec => ({
	id: `R${++seq}`, kind: "mail", app: "mail", source: "zele", mailId: "42", ref: "zele-42", to: "kim@example.com", subject: "Re: 회의", body: "네, 확인했습니다.", status: "pending", created: new Date().toISOString(),
	changes: [], questions: [], item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], subject: "회의", text: "회의 일정 문의" }, mode: "reply", ...patch,
});
const fake = () => {
	const calls: string[][] = [];
	const run: Runner = async argv => (calls.push(argv), { code: 0, stdout: "ok", stderr: "" });
	return { calls, run };
};

describe("senders", () => {
	test("zele 답장 passes --to, and --cc only when the draft has 참조", () => {
		expect(replyArgv("42", "kim@example.com", "body")).toEqual(["zele", "mail", "reply", "42", "--to", "kim@example.com", "--body", "body"]);
		expect(replyArgv("42", "kim@example.com, lee@example.com", "body", [], ["park@example.com"])).toEqual(["zele", "mail", "reply", "42", "--to", "kim@example.com, lee@example.com", "--cc", "park@example.com", "--body", "body"]);
		expect(sendArgv("a@example.com", "제목", "body")).not.toContain("--cc");
	});

	test("zele gets bare addresses only: a display name (even a non-ASCII or comma-bearing one) never reaches --to or --cc", async () => {
		const to = (argv: string[]) => argv[argv.indexOf("--to") + 1];
		const cc = (argv: string[]) => argv[argv.indexOf("--cc") + 1];
		expect(to(replyArgv("42", "홍길동 <a@example.com>", "body"))).toBe("a@example.com");
		expect(to(replyArgv("42", '"홍, 길동" <a@example.com>', "body"))).toBe("a@example.com");
		expect(to(replyArgv("42", '"홍, 길동" <a@example.com>, Lee <lee@example.com>, c@example.com', "body"))).toBe("a@example.com, lee@example.com, c@example.com");
		expect(cc(replyArgv("42", "a@example.com", "body", [], ["홍길동 <b@example.com>", '"박, 서연" <c@example.com>']))).toBe("b@example.com, c@example.com");
		expect(to(sendArgv("홍길동 <a@example.com>", "제목", "body"))).toBe("a@example.com");
		expect(cc(sendArgv("a@example.com", "제목", "body", [], ["홍길동 <b@example.com>"]))).toBe("b@example.com");
		// already bare (a comma list without a space, an uppercase letter) or a name with no address: left as written
		expect(to(replyArgv("42", "Kim@Example.com,lee@example.com", "body"))).toBe("Kim@Example.com,lee@example.com");
		expect(to(replyArgv("42", "홍길동", "body"))).toBe("홍길동");
	});

	test("a draft whose 받는이 shows a name still sends to the bare address, in the reply and the new mail path", async () => {
		const f = fake();
		await sendWith(rec({ to: "홍길동 <a@example.com>", cc: ["박서연 <b@example.com>"] }), f.run);
		expect(f.calls.at(-1)).toEqual(["zele", "mail", "reply", "42", "--to", "a@example.com", "--cc", "b@example.com", "--body", "네, 확인했습니다."]);
		await sendWith(rec({ compose: true, to: "홍길동 <a@example.com>" }), f.run);
		expect(f.calls.at(-1)!.slice(0, 5)).toEqual(["zele", "mail", "send", "--to", "a@example.com"]);
	});

	test("전체 답장 reaches zele as the comma 받는 사람 list plus --cc", async () => {
		const f = fake();
		const out = await sendWith(rec({ to: "kim@example.com, lee@example.com", cc: ["park@example.com"], mode: "all" }), f.run);
		expect(out.ok).toBe(true);
		expect(f.calls.at(-1)).toEqual(["zele", "mail", "reply", "42", "--to", "kim@example.com, lee@example.com", "--cc", "park@example.com", "--body", "네, 확인했습니다."]);
	});

	test("a webmail-no-api site refuses 참조 and several 받는 사람 with a Korean line instead of dropping them", async () => {
		const f = fake();
		const cc = await sendWith(rec({ source: "webmail:corp", cc: ["park@example.com"] }), f.run);
		expect(cc).toEqual({ ok: false, message: "이 웹메일은 참조나 여러 받는 사람에게 보낼 수 없어요. 받는 사람을 한 명만 남기고 참조를 비우면 보내요", sent: "no", code: "webmail_recipients" });
		const many = await sendWith(rec({ source: "webmail:corp", to: "kim@example.com, lee@example.com" }), f.run);
		expect(many.ok).toBe(false);
		expect(f.calls).toEqual([]);
	});
});

describe("sending what the card chose", () => {
	test("전체 답장 sends: a co-recipient of the original is not mistaken for the owner's own address", async () => {
		const f = fake();
		const d = rec({ to: "kim@example.com, lee@example.com", cc: ["park@example.com"], mode: "all", item: { kind: "mail", from: "Kim <kim@example.com>", self: ["me@example.net"], to: ["me@example.net", "lee@example.com"], cc: ["park@example.com"], subject: "회의", text: "회의 일정 문의" } });
		addDraft(d);
		pick(env, d.id, 1);
		expect(await sendDraft(d.id, { run: f.run })).toEqual({ ok: true, text: "kim@example.com, lee@example.com에게 답장을 보냈어요" });
	});

	test("an address the owner added himself is sent, though the original never named it", async () => {
		const f = fake();
		const d = rec({ to: "kim@example.com, new@example.org", ownerRecipients: true });
		addDraft(d);
		pick(env, d.id, 1);
		expect((await sendDraft(d.id, { run: f.run })).ok).toBe(true);
		// Without his own edit the same address is still refused: the rule keeps the model from inventing people.
		const guessed = rec({ to: "kim@example.com, stranger@example.org" });
		addDraft(guessed);
		pick(env, guessed.id, 1);
		const refused = await sendDraft(guessed.id, { run: f.run });
		expect(refused.ok).toBe(false);
		expect(refused.text).toContain("stranger@example.org");
	});

	test("an address the original never named goes out only on the owner's 이대로 보내기: his plain 보내기, a send with no pick and a linked send without it are refused", async () => {
		const f = fake();
		const d = rec({ to: "colleague@example.org" });
		addDraft(d);
		expect(policyOf("recipient_not_on_mail")).toMatchObject({ actions: ["fix_recipient", "send_as_is"], reopen: true });
		expect(await sendDraft(d.id, { run: f.run })).toMatchObject({ ok: false, code: "not_approved" });
		expect(await sendDraft(d.id, { run: f.run }, { withReply: true })).toMatchObject({ ok: false, code: "recipient_not_on_mail" });
		pick(env, d.id, 1);
		expect(await sendDraft(d.id, { run: f.run })).toMatchObject({ ok: false, code: "recipient_not_on_mail" });
		pick(env, d.id, 4);
		expect((await sendDraft(d.id, { run: f.run })).ok).toBe(true);
	});

	test("the mail riding on a comment reply goes to a new address with the owner's as-is pick", async () => {
		const f = fake();
		const d = rec({ to: "colleague@example.org" });
		addDraft(d);
		expect((await sendDraft(d.id, { run: f.run }, { withReply: true, asIs: true })).ok).toBe(true);
	});
});

describe("Gmail dots/googlemail normalization, CLI flag safety, and exact addressedLogin match", () => {
	test("Gmail dots, +tags, and googlemail.com aliases count as self in replyRecipients and parseRecipients", () => {
		const self = ["alice.kim@gmail.com"];
		expect(replyRecipients({ sender: "bob@example.com", to: "alicekim+work@googlemail.com, carol@example.com", cc: "al.ice.kim@googlemail.com", self }).all).toEqual({ to: ["bob@example.com", "carol@example.com"], cc: [] });
		expect(parseRecipients(["alicekim+test@googlemail.com"], self)).toEqual({ ok: false, error: "alicekim+test@googlemail.com은(는) 내 주소라서 받는 사람이 될 수 없어요" });
	});

	test("replyArgv and sendArgv isolate leading-hyphen values and guard leading-hyphen mailId without altering normal 2-arg form", async () => {
		const { readArgv } = await import("../lib/senders.ts");
		expect(replyArgv("-id123", "-to@example.com", "-body", ["-att.pdf"], ["-cc@example.com"], "-acct@example.com")).toEqual([
			"zele", "mail", "reply", "--", "-id123", "--account=-acct@example.com", "--to=-to@example.com", "--cc=-cc@example.com", "--body=-body", "--attach=-att.pdf",
		]);
		expect(sendArgv("-to@example.com", "-subj", "-body", ["-att.pdf"], ["-cc@example.com"], "-acct@example.com")).toEqual([
			"zele", "mail", "send", "--account=-acct@example.com", "--to=-to@example.com", "--subject=-subj", "--cc=-cc@example.com", "--body=-body", "--attach=-att.pdf",
		]);
		expect(readArgv("-id123", "-acct@example.com")).toEqual(["zele", "mail", "read", "--", "-id123", "--account=-acct@example.com"]);
	});

	test("settleAccount addressedLogin matches parsed addressKey strictly rather than substrings", async () => {
		const { writeFileSync } = await import("node:fs");
		const { settleAccount } = await import("../lib/senders.ts");
		writeFileSync(join(env.dir, "mail-conversations.json"), JSON.stringify([{ key: "zele-sub-1", source: "zele", to: "Senior Manager <team.a@example.com>" }]));
		const f = async (argv: string[]) => {
			if (argv[1] === "whoami") return { code: 0, stdout: "a@example.com\nmanager+tag@example.com\n", stderr: "" };
			return { code: 1, stdout: "", stderr: "not found" };
		};
		const res = await settleAccount(rec({ ref: "zele-sub-1", account: undefined }), f);
		expect(res.found).toBeUndefined();
		expect(res.several).toEqual(["a@example.com", "manager+tag@example.com"]);
	});
});
