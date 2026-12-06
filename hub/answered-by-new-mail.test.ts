import { afterAll, beforeEach, expect, test } from "bun:test";
import { addDraft, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { setupEnv } from "../features/reply-drafts/test/helpers.ts";
import { afterSent } from "./after-sent.ts";
import { ANSWERED_NOTE, answeredNumbers, closeAnsweredByNewMail, gatewayAnswerJudge, setAnswerJudge } from "./answered-by-new-mail.ts";
import { cfg } from "./config.ts";
import { mailByKey, mailTarget, postMail, type MailDeps } from "./mail.ts";
import { modelDeps } from "./outlang.ts";

const env = setupEnv();
afterAll(() => (setAnswerJudge(undefined), env.cleanup()));
const deps: MailDeps = { createThread: async () => ({ id: "143000000000000002" }), send: async () => undefined, mailChannel: async () => undefined, discordOn: false, emit: () => undefined, wake: () => undefined };
let seq = 0;
const uid = (p: string) => `${p}${Date.now().toString(36)}${++seq}`;
const waiting = async (from: string, subject: string, body: string) => (await postMail({ source: "fx", id: uid("in"), subject, from, to: "me@example.com", body, needsReply: true, at: new Date(new Date().getTime() - 3600_000).toISOString() }, deps)).key;
const sentNow = (to: string, subject: string) => ({ to, subject, body: "요청하신 자료 보내드립니다.", files: ["자료A.pdf"], at: new Date().toISOString() });

let asked: string[] = [], told: { target: string; text: string }[] = [];
const judge = (answer: string) => setAnswerJudge({ call: async (_system, user) => (asked.push(user), answer), sentRefs: () => new Set(), tell: (target, text) => void told.push({ target, text }) });
beforeEach(() => {
	asked = [];
	told = [];
});

test("a new mail the model says answers one waiting mail of its recipient makes that mail 답장함, tells him there, and leaves the other waiting", async () => {
	const who = `${uid("kim")}@example.com`;
	const first = await waiting(`Kim <${who}>`, "자료A 요청", "자료A 보내 주세요"), second = await waiting(`Kim <${who}>`, "다음 주 일정", "다음 주 언제 되세요?");
	await waiting(`Lee <${uid("lee")}@example.com>`, "다른 사람의 요청", "자료B 부탁해요");
	judge("1");
	expect(await closeAnsweredByNewMail(sentNow(who, "자료A 보내드립니다"))).toEqual([first]);
	expect([mailByKey(first)!.reply, mailByKey(second)!.reply]).toEqual(["replied", "needs"]);
	expect(told).toEqual([{ target: mailTarget(first), text: ANSWERED_NOTE("자료A 보내드립니다") }]);
	expect(asked).toHaveLength(1);
	expect(asked[0]).toContain("1.\n<<<\nSubject: 자료A 요청");
	expect(asked[0]).toContain("2.\n<<<\nSubject: 다음 주 일정");
	expect(asked[0]).not.toContain("다른 사람의 요청");
});

test("an answer of 0, words, or a number that names no listed mail closes nothing", async () => {
	for (const answer of ["0", "1 and 2", "3", "1, 0", ""]) {
		const who = `${uid("park")}@example.com`;
		const key = await waiting(`Park <${who}>`, "문의", "답 부탁해요");
		judge(answer);
		expect(await closeAnsweredByNewMail(sentNow(who, "안내"))).toEqual([]);
		expect(mailByKey(key)!.reply).toBe("needs");
	}
	expect(told).toEqual([]);
	expect(answeredNumbers("2, 1", 2)).toEqual([2, 1]);
});

test("the model is not asked when the recipient has no mail waiting, and nothing happens with no judge set", async () => {
	judge("1");
	expect(await closeAnsweredByNewMail(sentNow(`${uid("new")}@example.com`, "안녕하세요"))).toEqual([]);
	expect(asked).toEqual([]);
	const who = `${uid("choi")}@example.com`;
	const key = await waiting(`Choi <${who}>`, "문의", "답 부탁해요");
	setAnswerJudge(undefined);
	expect(await closeAnsweredByNewMail(sentNow(who, "안내"))).toEqual([]);
	expect(mailByKey(key)!.reply).toBe("needs");
});

test("a mail he composed and sent through dotz is checked once, however often its after-send steps run", async () => {
	const who = `${uid("han")}@example.com`;
	const key = await waiting(`Han <${who}>`, "자료C 요청", "자료C 보내 주세요");
	judge("1");
	const id = `R${uid("C").toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12);
	const draft: DraftRec = { id, kind: "mail", app: "mail", source: "fx", mailId: "1", ref: `compose-${id}`, to: who, subject: "자료C 보내드립니다", body: "자료C 보내드립니다.", status: "sent", created: new Date().toISOString(), compose: true } as DraftRec;
	addDraft(draft);
	await afterSent(draft);
	await afterSent(draft);
	expect(mailByKey(key)!.reply).toBe("replied");
	expect(asked).toHaveLength(1);
});

test("gatewayAnswerJudge routes classification through lookupModel instead of heavy reply model", async () => {
	const savedOrch = cfg.orchestrator;
	const realSpawn = modelDeps.spawn;
	let captured: string[] = [];
	cfg.orchestrator = { runtime: "agy" };
	modelDeps.spawn = ((argv: string[]) => {
		captured = argv;
		const payload = JSON.stringify({ status: "SUCCESS", response: "0", usage: { input_tokens: 50, output_tokens: 1, cache_read_tokens: 0 } });
		return {
			stdout: new Response(`${payload}\n`).body,
			stderr: new Response("").body,
			exited: Promise.resolve(0),
			signalCode: null,
		} as unknown as ReturnType<typeof Bun.spawn>;
	}) as typeof modelDeps.spawn;
	try {
		const j = gatewayAnswerJudge(() => undefined);
		expect(await j.call("sys", "user")).toBe("0");
		expect(captured).toContain("gemini-4-hydrogen-low");
	} finally {
		cfg.orchestrator = savedOrch;
		modelDeps.spawn = realSpawn;
	}
});
