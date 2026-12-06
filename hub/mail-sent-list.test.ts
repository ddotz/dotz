import { afterAll, describe, expect, test } from "bun:test";
import { addDraft, getDraft, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { addStagedBytes } from "../features/reply-drafts/lib/staged.ts";
import { enable, seedRules, setupEnv } from "../features/reply-drafts/test/helpers.ts";
import { HUB_TOKEN } from "./config.ts";
import { afterSentSettled } from "./after-sent.ts";
import { onBroadcast } from "./events.ts";
import { setFollowupWake } from "./followup.ts";
import { composeMail, mailByKey, mailKey, mailTarget, postMail, recordMail, type MailDeps } from "./mail.ts";
import { sender } from "./reply-wire.ts";
import { makeRoute } from "./routes.ts";

// A mail the owner sent shows in the mail list (GET /api/conversations) as 내가 보냄: one the mailbox's sent folder reports, one dotz sent as an approved
// reply (listed at once, with its text and files, in the thread of the mail it answered) and a new mail composed in dotz.
const env = setupEnv();
afterAll(env.cleanup);
const call = (method: string, path: string, body?: object) => route(new Request(`http://hub.test${path}`, { method, headers: { "x-dotz-token": HUB_TOKEN, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
const route = makeRoute({ busyNow: () => [], restartGateway: () => "", restartGatewayNow: () => "", mailDeps: () => deps });
const rows = async () => ((await (await call("GET", "/api/conversations?all=1")).json()) as { items: Array<{ target: string; mail?: Record<string, any> }> }).items;
const rowOf = async (key: string) => (await rows()).find(i => i.target === `mail:${key}`)?.mail;

let seq = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${++seq}`;
const deps: MailDeps = { createThread: async () => ({ id: "143000000000000001" }), send: async () => undefined, mailChannel: async () => undefined, discordOn: false, emit: () => undefined, wake: () => undefined };
const draft = (id: string, ref: string, extra: Partial<DraftRec> = {}): DraftRec => ({ id, kind: "mail", app: "mail", source: "fx", mailId: "1", ref, to: "kim@example.com", subject: "Re: 견적 문의", body: "견적 보내 드려요.\n금요일에 뵐게요.", status: "pending", created: new Date().toISOString(), changes: [], questions: [], item: { kind: "mail", app: "mail", from: "kim@example.com", text: "견적 부탁해요" }, ...extra });

describe("보낸 메일 목록", () => {
	test("a mail the sent folder reports is listed as dir out with its recipient, time and a body preview", async () => {
		const r = await postMail({ source: "zele", id: uid("snt"), subject: "회의 자료", from: "Me <me@example.com>", to: "kim@example.com", body: "자료 첨부해요.\n확인 부탁해요.", folder: "SENT", at: "2030-05-01T09:00:00+09:00" }, deps);
		expect(r.direction).toBe("out");
		expect(await rowOf(r.key)).toMatchObject({ dir: "out", to: "kim@example.com", at: "2030-05-01T00:00:00.000Z", preview: "자료 첨부해요.\n확인 부탁해요.", html: true });
		const label = await postMail({ source: "zele", id: uid("snl"), subject: "라벨로 보냄", from: "Me <me@example.com>", to: "lee@example.com", labels: ["SENT"], summary: "한 줄 요약" }, deps);
		expect(await rowOf(label.key)).toMatchObject({ dir: "out", to: "lee@example.com", summary: "한 줄 요약" });
		// written in the mailbox itself, not through an approval card: no card mark
		expect([(await rowOf(r.key))!.card, (await rowOf(label.key))!.card]).toEqual([undefined, undefined]);
	});

	test("a reply dotz sent is listed at once with its text and files, in the thread of the mail it answered", async () => {
		const incoming = await postMail({ source: "fx", id: uid("inc"), subject: "견적 문의", from: "Kim <kim@example.com>", to: "me@example.com", body: "견적 부탁해요", needsReply: true }, deps);
		const id = `R${uid("S").toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12);
		addDraft(draft(id, incoming.key));
		addStagedBytes(id, "견적서.pdf", new Uint8Array([1, 2, 3, 4]));
		expect((await call("POST", "/api/followup", { app: "mail", kind: "mail", key: id, ids: { draft: id, mail: incoming.key } })).status).toBe(200);
		const list = await rows();
		const sent = list.find(i => i.mail?.dir === "out" && i.mail?.to === "kim@example.com" && i.mail?.subject === "Re: 견적 문의");
		expect(sent?.mail).toMatchObject({ dir: "out", preview: "견적 보내 드려요.\n금요일에 뵐게요.", html: true, attachments: [{ name: "견적서.pdf", size: 4 }] });
		expect(sent?.mail?.base).toBe((await rowOf(incoming.key))!.base);
		expect((await rowOf(incoming.key))!.reply).toBe("replied");
		expect(mailByKey(sent!.target.slice(5))!.attachments![0]!.file).toContain("견적서.pdf");
		// sent with the card's 보내기: the sent mail names the draft it came from and when it went out
		expect(mailByKey(sent!.target.slice(5))!.card?.draft).toBe(id);
		expect(sent?.mail?.card).toEqual({ draft: id, at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
		expect((await rowOf(incoming.key))!.card).toBeUndefined();
	});

	test("a card send recorded before the card mark existed still reads as sent with the card", async () => {
		const id = `R${uid("OLD").toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12);
		const key = mailKey("fx", `sent-${id}`);
		recordMail({ key, source: "fx", id: `sent-${id}`, subject: "Re: 예전 답장", from: "", to: "kim@example.com", at: "2030-04-01T01:00:00.000Z", dir: "out" });
		expect((await rowOf(key))!.card).toEqual({ draft: id, at: "2030-04-01T01:00:00.000Z" });
	});

	test("a new mail composed in dotz becomes the sent mail once it went out", async () => {
		const ref = uid("cmp");
		const id = `R${ref.toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12);
		const key = ((await (await call("POST", "/api/mail/compose", { ref: id, source: "zele", app: "mail", to: "park@example.com", subject: "새 제안" })).json()) as { key: string }).key;
		expect(await rowOf(key)).toMatchObject({ dir: "out", suggest: { state: "draft" } });
		addDraft(draft(id, `compose-${id.toLowerCase()}`, { compose: true, source: "zele", to: "park@example.com", subject: "새 제안", body: "제안드립니다." }));
		expect((await call("POST", "/api/mail/compose", { ref: id, source: "zele", state: "sent" })).status).toBe(200);
		expect(await rowOf(key)).toMatchObject({ dir: "out", to: "park@example.com", preview: "제안드립니다.", suggest: { state: "sent" } });
		expect(String((await rowOf(key))!.card?.draft).toLowerCase()).toBe(id.toLowerCase());
	});
});

// What follows an approved reply that went out is one function (hub/after-sent.ts): the CLI's report right after its send and the queue's late
// confirmation of a send that ended 확인 필요 both call it, so each step happens once per draft whichever comes first, or both.
describe("보낸 뒤 처리", () => {
	const RULE = "문서를 달라는 메일이면 문서를 메일로 보낸다";
	const marked: string[] = [];
	onBroadcast(e => void (e.kind === "mail_unreplied" && marked.push(String(e.target))));
	const prepare = async () => {
		enable(env);
		seedRules({ app: "mail" }, { followup: [RULE] });
		const turns: string[] = [];
		setFollowupWake(t => void turns.push(t));
		const incoming = await postMail({ source: "fx", id: uid("inc"), subject: "문의", from: "Kim <kim@example.com>", to: "me@example.com", body: "답 부탁해요", needsReply: true }, deps);
		const id = `R${uid("A").toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12), subject = uid("Re: 문의 ");
		addDraft(draft(id, incoming.key, { subject }));
		return { id, ref: incoming.key, subject, turns, marks: () => marked.filter(m => m === mailTarget(incoming.key)).length, listed: async () => (await rows()).filter(i => i.mail?.dir === "out" && i.mail?.subject === subject).length };
	};
	// The queue found the send sent after it had ended 확인 필요 (the owner's 나갔어요, a boot's look, a proof): its sent hook.
	const confirmed = (id: string) => sender.settle({ ref: id, conv: "mail:after-sent", action: "send", title: `답장 (${id})` }, "sent");
	// The reply CLI's report right after a send it saw succeed.
	const reported = (id: string, ref: string) => call("POST", "/api/followup", { app: "mail", kind: "mail", key: id, ids: { draft: id, mail: ref } });

	test("a send that ended 확인 필요 and was confirmed sent later is a sent mail and wakes the follow-up once", async () => {
		const p = await prepare();
		confirmed(p.id);
		await afterSentSettled();
		expect([await p.listed(), p.turns.length, (await rowOf(p.ref))!.reply, getDraft(p.id)?.status]).toEqual([1, 1, "replied", "sent"]);
	});

	for (const order of ["report first", "confirmation first"]) {
		test(`both paths for one draft (${order}): one sent record, one follow-up, one reply mark`, async () => {
			const p = await prepare();
			if (order === "report first") await reported(p.id, p.ref);
			else confirmed(p.id);
			await afterSentSettled();
			if (order === "report first") confirmed(p.id);
			else await reported(p.id, p.ref);
			await afterSentSettled();
			expect([await p.listed(), p.turns.length, p.marks()]).toEqual([1, 1, 1]);
		});
	}

	test("when a side-effect step throws, afterSent unclaims that stage so a retry completes it", async () => {
		const { spyOn } = await import("bun:test");
		const mailMod = await import("./mail.ts");
		const closedMod = await import("./answered-by-new-mail.ts");
		const { afterSent } = await import("./after-sent.ts");

		const p = await prepare();
		const s1 = spyOn(mailMod, "recordSentByDotz").mockRejectedValueOnce(new Error("temp io"));
		setFollowupWake(() => {
			throw new Error("wake failed");
		});
		try {
			await afterSent(getDraft(p.id)!);
			expect(getDraft(p.id)?.after ?? []).not.toContain("recorded");
			expect(getDraft(p.id)?.after ?? []).not.toContain("followup");
			expect(await p.listed()).toBe(0);
		} finally {
			s1.mockRestore();
		}

		// Reset followups fired record so retry fires again cleanly
		const { rmSync } = await import("node:fs");
		const { join } = await import("node:path");
		rmSync(join(env.dir, "followups.json"), { force: true });
		const turns: string[] = [];
		setFollowupWake(t => void turns.push(t));
		await afterSent(getDraft(p.id)!);
		expect(await p.listed()).toBe(1);
		expect(turns).toHaveLength(1);
		expect(getDraft(p.id)?.after).toContain("recorded");
		expect(getDraft(p.id)?.after).toContain("followup");

		const compId = `R${uid("CA").toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12);
		composeMail({ ref: compId, source: "fx", app: "mail", to: "kim@example.com", subject: "새 메일" }, deps);
		addDraft(draft(compId, `compose-${compId.toLowerCase()}`, { compose: true, source: "fx", to: "kim@example.com", subject: "새 메일", body: "완료 안내" }));
		const s2 = spyOn(closedMod, "closeAnsweredByNewMail").mockImplementationOnce(() => {
			throw new Error("temp answers fail");
		});
		try {
			await afterSent(getDraft(compId)!);
			expect(getDraft(compId)?.after ?? []).not.toContain("answers");
		} finally {
			s2.mockRestore();
		}
		await afterSent(getDraft(compId)!);
		expect(getDraft(compId)?.after).toContain("answers");
	});
});
