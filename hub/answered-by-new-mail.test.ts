import { afterAll, beforeEach, expect, test } from "bun:test";
import { addDraft, getDraft, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { setupEnv } from "../features/reply-drafts/test/helpers.ts";
import { afterSent } from "./after-sent.ts";
import { ANSWERED_NOTE, answeredNumbers, answersPrompt, closeAnsweredByNewMail, gatewayAnswerJudge, MAX_WAITING_CANDIDATES, setAnswerJudge, triggerOutgoingCheck, waitingFrom } from "./answered-by-new-mail.ts";
import { onBroadcast } from "./events.ts";
import { cfg } from "./config.ts";
import { mailByKey, mailKey, mailTarget, postMail, type MailDeps } from "./mail.ts";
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

test("H4: closeAnsweredByNewMail immediately closes pending reply drafts of the answered mail as answered", async () => {
	const who = `${uid("park")}@example.com`;
	const key = await waiting(`Park <${who}>`, "자료D 요청", "자료D 보내 주세요");
	const pendingId = `R${uid("P").toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12);
	addDraft({ id: pendingId, kind: "mail", app: "mail", source: "fx", mailId: "1", ref: key, to: who, subject: "Re: 자료D 요청", body: "자료D 보내드립니다.", status: "pending", created: new Date().toISOString(), changes: [], questions: [], item: { kind: "mail", app: "mail", from: who, subject: "자료D 요청", text: "자료D 보내 주세요" } } as DraftRec);
	judge("1");
	expect(await closeAnsweredByNewMail(sentNow(who, "자료D 보내드립니다"))).toEqual([key]);
	expect(mailByKey(key)!.reply).toBe("replied");
	expect(getDraft(pendingId)?.status).toBe("answered");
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

test("answersPrompt and closeAnsweredByNewMail trim quoted threads and tracking URLs via trimSummaryBody while keeping summary/todo", async () => {
	const direct = answersPrompt(
		{ to: "kim@example.com", subject: "Re", body: "핵심 답장입니다.\n\nOn Tue Kim wrote:\n> 긴 인용문\n\n--\n서명 블록", at: new Date().toISOString() },
		[{ subject: "문의", text: "요약 유지" }],
	);
	expect(direct).toContain("핵심 답장입니다.");
	expect(direct).not.toContain("긴 인용문");
	expect(direct).not.toContain("서명 블록");

	const who = `${uid("trim")}@example.com`;
	const html = "<p>본문 첫 줄</p><p>https://track.example.com/p?utm_source=long&id=1</p><p>--</p><p>긴 회사 서명</p>";
	const key = (await postMail({ source: "fx", id: uid("in"), subject: "계약 확인", from: `Trim <${who}>`, to: "me@example.com", body: "본문 첫 줄", html, needsReply: true, at: new Date(new Date().getTime() - 3600_000).toISOString() }, deps)).key;
	mailByKey(key)!.summary = "> 인용 모양 요약 유지";
	mailByKey(key)!.todo = ["할 일 유지"];
	judge("0");
	await closeAnsweredByNewMail({ to: who, subject: "확인", body: "알겠습니다.\n\nOn Mon wrote:\n> 오래된 스레드", at: new Date().toISOString() });
	expect(asked[0]).toContain("> 인용 모양 요약 유지");
	expect(asked[0]).toContain("할 일 유지");
	expect(asked[0]).toContain("본문 첫 줄");
	expect(asked[0]).toContain("[URL]");
	expect(asked[0]).not.toContain("긴 회사 서명");
	expect(asked[0]).not.toContain("오래된 스레드");
});

test("closeAnsweredByNewMail fast-closes matching compose drafts with zero LLM calls and routes ambiguous ones through batch LLM with onComposeAnswered + reply SSE", async () => {
	const who = `${uid("comp")}@example.com`;
	const at = "2026-12-06T12:00:00.000Z";
	const fastId = `R${uid("FAST").toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12);
	const batchId = `R${uid("BAT").toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12);
	const futureId = `R${uid("FUT").toUpperCase().replace(/[^A-Z0-9]/g, "")}`.slice(0, 12);
	addDraft({ id: fastId, kind: "mail", app: "mail", source: "zele", mailId: "c1", ref: `compose-${fastId.toLowerCase()}`, compose: true, to: who, subject: "견적서 송부", body: "견적서 보내드립니다", status: "pending", created: "2026-12-06T11:50:00.000Z", changes: [], questions: [], item: { kind: "mail", from: "", text: "" } } as DraftRec);
	addDraft({ id: batchId, kind: "mail", app: "mail", source: "zele", mailId: "c2", ref: `compose-${batchId.toLowerCase()}`, compose: true, to: who, subject: "다른 안내 제목", body: "12월 일정 안내드립니다", status: "pending", created: "2026-12-06T11:51:00.000Z", changes: [], questions: [], item: { kind: "mail", from: "", text: "" } } as DraftRec);
	addDraft({ id: futureId, kind: "mail", app: "mail", source: "zele", mailId: "c3", ref: `compose-${futureId.toLowerCase()}`, compose: true, to: who, subject: "견적서 송부", body: "미래 초안", status: "pending", created: "2026-12-06T12:10:00.000Z", changes: [], questions: [], item: { kind: "mail", from: "", text: "" } } as DraftRec);

	const emitted: string[] = [], composed: [string, number, string | undefined][] = [];
	let listening = true;
	onBroadcast(e => void (listening && e.kind === "reply" && typeof e.ref === "string" && emitted.push(e.ref)));
	try {
		// Fast zero-LLM match even without judge
		setAnswerJudge(undefined);
		const fastClosed = await closeAnsweredByNewMail({ to: who, subject: "Re: 견적서 송부", body: "견적서 전달합니다.", at }, { onComposeAnswered: (id, ts, s) => composed.push([id, ts, s]) });
		expect(fastClosed).toEqual([fastId]);
		expect(getDraft(fastId)).toMatchObject({ status: "answered", closedHow: "external", closedAt: at });
		expect(composed).toEqual([[fastId, Date.parse(at), "Re: 견적서 송부"]]);
		expect(emitted).toContain(fastId);
		expect(getDraft(futureId)?.status).toBe("pending");

		// Ambiguous subject compose draft checked via batch LLM judge
		judge("1");
		const batchClosed = await closeAnsweredByNewMail({ to: who, subject: "미팅 공지", body: "12월 일정 알려드립니다.", at }, { onComposeAnswered: (id, ts, s) => composed.push([id, ts, s]) });
		expect(batchClosed).toEqual([batchId]);
		expect(getDraft(batchId)).toMatchObject({ status: "answered", closedHow: "external", closedAt: at });
		expect(asked).toHaveLength(1);
		expect(asked[0]).toContain("다른 안내 제목");
		expect(emitted).toContain(batchId);
	} finally {
		listening = false;
	}
});

test("closeAnsweredByNewMail fast-closes waiting mails matching baseSubject with zero LLM calls and caps remaining waiting candidates to MAX_WAITING_CANDIDATES most recent", async () => {
	const who = `${uid("fastwait")}@example.com`;
	const matched = await waiting(`Kim <${who}>`, "자료E 요청", "자료E 주세요");
	judge("0");
	const fastResult = await closeAnsweredByNewMail(sentNow(who, "Re: 자료E 요청"));
	expect(fastResult).toEqual([matched]);
	expect(mailByKey(matched)!.reply).toBe("replied");
	expect(asked).toHaveLength(0);

	const manyWho = `${uid("many")}@example.com`;
	const baseMs = new Date().getTime() - 20 * 60_000;
	for (let i = 1; i <= 10; i++) {
		const at = new Date(baseMs + i * 60_000).toISOString();
		await postMail({ source: "fx", id: uid(`m${i}`), subject: `다른 주제 ${i}`, from: `Many <${manyWho}>`, to: "me@example.com", body: `내용 ${i}`, needsReply: true, at }, { ...deps, now: () => at });
	}
	judge("0");
	await closeAnsweredByNewMail(sentNow(manyWho, "별도 안내"));
	expect(asked).toHaveLength(1);
	expect(asked[0]).toContain("Subject: 다른 주제 10");
	expect(asked[0]).toContain(`Subject: 다른 주제 ${11 - MAX_WAITING_CANDIDATES}`);
	expect(asked[0]).not.toContain("Subject: 다른 주제 1\n");
	expect(asked[0]).not.toContain("Subject: 다른 주제 2\n");

	const triggerWho = `${uid("trig")}@example.com`;
	const trigKey = await waiting(`Trig <${triggerWho}>`, "일정 확인", "언제 되나요?");
	let sentRefsCalls = 0;
	const done = Promise.withResolvers<void>();
	setAnswerJudge({
		call: async (_s, u) => (asked.push(u), "1"),
		sentRefs: () => (sentRefsCalls++, new Set()),
		tell: () => done.resolve(),
	});
	triggerOutgoingCheck({ key: "fx:out1", source: "fx", id: "out1", subject: "Re: 일정 확인", to: triggerWho, at: new Date().toISOString(), body: "내일 됩니다" }, async () => undefined);
	await done.promise;
	expect(sentRefsCalls).toBe(1);
	expect(mailByKey(trigKey)!.reply).toBe("replied");
});

test("waitingFrom normalizes addresses with addressKey and compares timestamps across timezones", async () => {
	const id = uid("tz");
	await postMail(
		{ source: "fx", id, subject: "시차 문의", from: "Alice <a.lice+tag@gmail.com>", needsReply: true, at: "2026-10-24T10:00:00+09:00" },
		deps,
	);
	const key = mailKey("fx", id);
	const found = waitingFrom({ to: "alice@googlemail.com", at: "2026-10-24T02:00:00Z" }, new Set());
	expect(found.map(r => r.key)).toContain(key);
	const earlier = waitingFrom({ to: "alice@gmail.com", at: "2026-10-24T00:30:00Z" }, new Set());
	expect(earlier.map(r => r.key)).not.toContain(key);
});
