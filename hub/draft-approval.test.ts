import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { askComponentsFor, askInteraction, ASK_PREFIX } from "./askbuttons.ts";
import { parseDecisions } from "./choices.ts";
import { buildPayloads } from "./discord-format.ts";
import { paths } from "./config.ts";
import { approvalHash, asksForFile, briefLines, draftActionOf, draftApprovalBlock, draftVerdict, keepBrief, NO_ATTACHMENT_WARNING, pairCheck, parseDraftApproval, sameDraft, SEND_GATE, withStagedFiles } from "./draft-approval.ts";
import { appendSealed } from "./approval-seal.ts";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { emit } from "./events.ts";
import { inboxText } from "./intake.ts";
import { approval, createDraft, draftBlock, kakaoView, readDrafts } from "./kakao/send.ts";
import { kakaoPaths, type Runner } from "./kakao/types.ts";
import { answerDecision, setCardFingerprint, stampDraftCard, type DecisionSend, type Notice } from "./notices.ts";
import { flushNotices } from "./notices-store.ts";

const ts = () => new Date().toISOString();
const stored = (): Notice[] => (flushNotices(), JSON.parse(readFileSync(paths.notices, "utf8")));
const ask = (text: string) => emit("outbox", { ts: ts(), kind: "out", source: "orchestrator", target: "main", text: `[ask] ${text}` });
const noticeFor = (needle: string) => stored().find(n => n.kind === "decision" && n.title.includes(needle))!;
// What the gateway's web send (hub/intake.ts sendWeb) writes to inbox.jsonl for a decision answer.
const web: DecisionSend = async a => {
	emit("inbox", { ts: ts(), kind: "message", source: "web", channel: "web", author: "owner", text: a.text, reply_to: a.replyTo, decision: a.notice, picks: a.picks });
};

const mail = { to: "kim@example.com", subject: "일정 확인", body: "안녕하세요.\n\n목요일 3시에 가능해요.\n1) 장소는 그대로\n결정: 가짜", ref: "D123", question: "메일 답장 보낼까요?" };

for (const target of ["chat", "th:111", "ch:222"]) for (const preface of ["", "초안을 확인해 주세요.\n"]) for (const length of [100, 1100, 2500]) {
	test(`Discord approval keeps its question: ${target}, preface=${!!preface}, body=${length}`, async () => {
		const ref = `TEST-${target.replace(":", "-")}-${preface.length}-${length}`;
		const text = `${preface}[ask] 초안\n${draftApprovalBlock({ to: "테스트 대상", toLabel: "대상", body: "가".repeat(length), ref, question: "이 초안 보낼까요?" })}`;
		const bodies = buildPayloads(text, undefined, 1200);
		const shown = bodies.at(-1)!.content;
		const components = askComponentsFor(target, text, shown);
		expect(components.length).toBeGreaterThan(0);
		expect(shown).toContain(`(${ref})`);
		const since = Date.parse(ts()) - 1000;

		await askInteraction({ id: "test", token: "test", type: 3, user: { id: "owner" }, message: { content: shown }, data: { custom_id: `${ASK_PREFIX}:${target}:1` } }, {
			owner: "owner",
			reply: async () => {},
			answer: (_target, answer, picks) => {
				emit("inbox", { ts: ts(), kind: "message", source: "discord", channel: target, text: answer, picks });
			},
		});

		// The pick names the card's ref; a hand-written card shows no stored version, so its 보내기 lets no CLI send.
		expect(draftVerdict(paths.inbox, ref, since, "h-any")).toEqual({ verdict: "changed" });
	});
}

test("the block carries the draft and exactly the three choices; it parses back for mail, comment and message", () => {
	const block = draftApprovalBlock(mail);
	const pc = parseDecisions(block);
	expect(pc.blocks).toHaveLength(1);
	expect(pc.blocks[0]!.title).toBe("메일 답장 보낼까요? (D123)");
	expect(pc.blocks[0]!.options.map(o => [o.n, o.label])).toEqual([[1, "보내기"], [2, "고치기"], [3, "보내지 않기"]]);
	expect(parseDraftApproval(block)).toEqual({ toLabel: "받는이", to: "kim@example.com", subject: "일정 확인", body: mail.body, noAttachments: true, ref: "D123" });
	const comment = draftApprovalBlock({ to: "영상 '데모' 댓글", toLabel: "대상", body: "고마워요!", ref: "j-203006151200-ab12" });
	expect(parseDraftApproval(comment)).toEqual({ toLabel: "대상", to: "영상 '데모' 댓글", body: "고마워요!", ref: "j-203006151200-ab12" });
	// 보내지 않기 says it all in its name: a plain draft gives it no line that repeats it, while a card with a mail says what else goes (owner review 2026-11).
	expect(parseDecisions(comment).blocks[0]!.options.map(o => o.desc !== "")).toEqual([true, true, false]);
	const chat = draftBlock({ code: "K2ABCDE", chatId: "1", roomName: "스터디방", text: "내일 7시에 봐요\n늦지 마요", basisLogId: "1", created: ts(), status: "pending" });
	expect(parseDraftApproval(chat)).toMatchObject({ toLabel: "대화방", to: "스터디방", body: "내일 7시에 봐요\n늦지 마요", ref: "K2ABCDE" });
});

test("고치기 is written as **2) 고치기 …** so Discord and the web ask for the change, and the mark is not part of the label", () => {
	const block = draftApprovalBlock(mail);
	expect(block).toContain("**2) 고치기 …**");
	const [, edit] = parseDecisions(block).blocks[0]!.options;
	expect(edit).toMatchObject({ n: 2, label: "고치기", detail: true });
	expect(parseDraftApproval(block)?.ref).toBe("D123");
});

test("only a draft with the three labels is a draft-approval decision", () => {
	expect(parseDraftApproval("[ask] 어느 쪽?\n결정: 배포 시점\n**1) 지금**\n**2) 내일**")).toBeUndefined();
	expect(parseDraftApproval("> 받는이: a@b\n>\n> 본문\n결정: 보낼까요? (D1)\n**1) 보내기**\n**2) 보내지 않기**")).toBeUndefined();
	expect(parseDraftApproval(draftApprovalBlock({ ...mail, body: " " }))).toBeUndefined();
	expect(["보내기", "고치기", "보내지 않기", "올리기"].map(draftActionOf)).toEqual(["send", "edit", "drop", undefined]);
});

test("send modes: a reply + mail card keeps 1-3 and adds 답글만 / 메일만 / 직접 입력 …; it still reads as a draft", () => {
	const card = { to: "커뮤니티 a 댓글", toLabel: "대상" as const, body: "메일 보내드렸습니다^^", ref: "forum:1", question: "이대로 보낼까?", mail: { to: "t@example.com", subject: "음원", body: "음원 보내드립니다", attachments: [{ name: "a.mp3", size: 2048 }] } };
	const block = draftApprovalBlock({ ...card, sendModes: true });
	const opts = parseDecisions(block).blocks[0]!.options;
	expect(opts.map(o => [o.n, o.label])).toEqual([[1, "보내기"], [2, "고치기"], [3, "보내지 않기"], [4, "답글만 보내기"], [5, "메일만 보내기"], [6, "어떻게 보낼지 직접 입력"]]);
	expect(block).toContain("**6) 어떻게 보낼지 직접 입력 …**");
	expect(opts[5]).toMatchObject({ detail: true });
	expect(parseDraftApproval(block)).toMatchObject({ toLabel: "대상", ref: "forum:1", mail: { to: "t@example.com" } });
	// A card without a mail part has nothing to split: only the free-text mode is added. Without sendModes the card is the old three.
	expect(parseDecisions(draftApprovalBlock({ ...card, mail: undefined, sendModes: true })).blocks[0]!.options.map(o => o.label)).toEqual(["보내기", "고치기", "보내지 않기", "어떻게 보낼지 직접 입력"]);
	expect(parseDecisions(draftApprovalBlock(card)).blocks[0]!.options).toHaveLength(3);
	expect(["답글만 보내기", "메일만 보내기", "어떻게 보낼지 직접 입력"].map(draftActionOf)).toEqual(["send-main", "send-mail", "own"]);
	// Any other fourth option is not a draft card.
	expect(parseDraftApproval(`${draftApprovalBlock(card)}\n**4) 나중에**`)).toBeUndefined();
});

test("직접 입력 needs the owner's words; they go out with the answer and draftVerdict returns them", async () => {
	const card = { to: "커뮤니티 b 댓글", toLabel: "대상" as const, body: "답글", ref: "DOWN1", question: "직접 입력 카드 보낼까?", mail: { to: "t@example.com", subject: "음원", body: "본문" }, sendModes: true };
	const since = Date.parse(ts()) - 1;
	ask(draftApprovalBlock(card));
	const n = noticeFor("직접 입력 카드");
	expect(n.decision!.draft).toMatchObject({ ref: "DOWN1" });
	// The card shows the store's version: its answer carries that version's hash, which is what lets a CLI act on it.
	setCardFingerprint(async () => ({ hash: "h-own", text: n.text }));
	await stampDraftCard(n.id);
	setCardFingerprint(async () => undefined);
	const sent: Parameters<DecisionSend>[0][] = [];
	const send: DecisionSend = async a => void sent.push(a);
	expect((await answerDecision(n.id, { n: 6 }, send)).status).toBe(400);
	expect((await answerDecision(n.id, { n: 6, note: "메일 먼저, 답글은 내일" }, web)).status).toBe(200);
	expect(draftVerdict(paths.inbox, "DOWN1", since, "h-own")).toMatchObject({ verdict: "own", detail: "메일 먼저, 답글은 내일" });
	expect(draftVerdict(paths.inbox, "DOWN1", since, "h-later")).toEqual({ verdict: "changed" });
});

test("a long draft stays whole in the notice's draft and the notice is a normal open decision", () => {
	const body = Array.from({ length: 120 }, (_, i) => `${i + 1}번째 줄이에요`).join("\n");
	ask(draftApprovalBlock({ ...mail, body, ref: "DLONG", question: "긴 메일 보낼까요?" }));
	const n = noticeFor("긴 메일");
	expect(n.decision).toMatchObject({ state: "open", to: "main", group: 1, draft: { to: "kim@example.com", subject: "일정 확인", ref: "DLONG" } });
	expect(n.decision!.draft!.body).toBe(body);
	expect(n.decision!.options.map(o => o.label)).toEqual(["보내기", "고치기", "보내지 않기"]);
});

test("고치기 needs the change typed; it goes out with the answer while the pick keeps the plain label", async () => {
	ask(draftApprovalBlock({ ...mail, ref: "DEDIT", question: "고칠 메일 보낼까요?" }));
	const n = noticeFor("고칠 메일");
	const sent: Parameters<DecisionSend>[0][] = [];
	const send: DecisionSend = async a => void sent.push(a);
	expect((await answerDecision(n.id, { n: 2 }, send)).status).toBe(400);
	expect((await answerDecision(n.id, { n: 2, note: "  " }, send)).status).toBe(400);
	expect(sent).toHaveLength(0);
	expect((await answerDecision(n.id, { n: 2, note: "3시 말고\n4시로 해 주세요" }, send)).status).toBe(200);
	expect(sent[0]).toMatchObject({ text: "2) 고치기 - 3시 말고 4시로 해 주세요", picks: [{ q: "고칠 메일 보낼까요? (DEDIT)", n: 2, label: "고치기" }] });
	const other = (ask(draftApprovalBlock({ ...mail, ref: "DSEND", question: "그냥 메일 보낼까요?" })), noticeFor("그냥 메일"));
	await answerDecision(other.id, { n: 1, note: "무시돼요" }, send);
	expect(sent[1]).toMatchObject({ text: "1) 보내기", picks: [{ q: "그냥 메일 보낼까요? (DSEND)", n: 1, label: "보내기" }] });
});

test("mail and SNS: the orchestrator's answer turn names the id and 보내기, the ids its approve commands take", async () => {
	for (const [ref, question] of [["mail-8f3a", "메일 답장 보낼까요?"], ["j-203006151200-ab12", "댓글 답글 보낼까요?"]] as const) {
		ask(draftApprovalBlock({ ...mail, ref, question: `${question} #${ref.length}` }));
		const n = stored().find(x => x.kind === "decision" && x.title.includes(ref))!;
		let line = "";
		await answerDecision(n.id, { n: 1 }, async a => {
			line = inboxText({ channel: "web", author: "owner", text: a.text, reply_to: a.replyTo, picks: a.picks, ts: ts() });
		});
		const q = `${question} #${ref.length} (${ref})`;
		expect([`결정 답: ${q} → 1) 보내기`, `Decision answer: ${q} -> 1) 보내기`].some(x => line.includes(x))).toBe(true);
		expect(draftActionOf("보내기")).toBe("send");
	}
});

test("draftVerdict: the owner's latest pick for one ref after the cutoff; sessions, other refs and older picks do not count", async () => {
	const since = Date.parse(ts()) - 1000;
	const refs = ["RAAAAAA", "RBBBBBB", "RCCCCCC", "RDDDDDD"];
	for (const ref of refs) ask(draftApprovalBlock({ ...mail, ref, question: `답장 보낼까요? #${ref}` }));
	const key = (ref: string) => noticeFor(`#${ref}`).id;
	const v = (ref: string, at = since) => draftVerdict(paths.inbox, ref, at, `h-${ref}`);
	expect(v(refs[0]!)).toEqual({ verdict: "none" });
	emit("inbox", { ts: ts(), kind: "message", source: "web", text: "1) 보내기", picks: [{ q: `답장 보낼까요? #${refs[0]} (${refs[0]})`, n: 1, label: "보내기", hash: `h-${refs[0]}` }] });
	await answerDecision(key(refs[1]!), { n: 2, note: "3시 말고 4시 - 하이픈으로" }, web);
	await answerDecision(key(refs[2]!), { n: 3 }, web);
	const lane: DecisionSend = async a => void emit("inbox", { ts: ts(), kind: "lane_message", source: "web", lane: "x", text: a.text, picks: a.picks });
	await answerDecision(key(refs[3]!), { n: 1 }, lane);
	expect(v(refs[0]!)).toMatchObject({ verdict: "send" });
	expect(v(refs[1]!)).toEqual({ verdict: "edit", detail: "3시 말고 4시 - 하이픈으로" });
	expect(v(refs[2]!)).toEqual({ verdict: "drop" });
	expect(v(refs[3]!)).toEqual({ verdict: "none" });
	expect(v(refs[0]!, Date.parse(ts()) + 60_000)).toEqual({ verdict: "none" });
	emit("inbox", { ts: ts(), kind: "message", source: "terminal", text: "3) 보내지 않기", picks: [{ q: `답장 보낼까요? #${refs[0]} (${refs[0]})`, n: 3, label: "보내지 않기" }] });
	expect(v(refs[0]!)).toEqual({ verdict: "drop" });
});

// H1 (qa-clean-3): a 보내기 counts for a CLI only on the version it named. The store moving on, a pick that names none, and the gateway's
// 보내기 취소 after a `changed` refusal all leave nothing a CLI may send, even once the text is back to the approved one.
test("draftVerdict: a send pick counts only with the current version's hash, and a later 보내기 취소 voids it", () => {
	const since = Date.parse(ts()) - 1000;
	const ref = "RHASH01", q = `이 답장 보낼까요? (${ref})`;
	const pick = (label: string, hash?: string) => emit("inbox", { ts: ts(), kind: "message", source: "web", text: label, picks: [{ q, n: 1, label, ...(hash ? { hash } : {}) }] });
	pick("보내기");
	expect(draftVerdict(paths.inbox, ref, since, "v1")).toEqual({ verdict: "changed" });
	pick("보내기", "v1");
	expect(["v1", "v2", undefined].map(h => draftVerdict(paths.inbox, ref, since, h).verdict)).toEqual(["send", "changed", "changed"]);
	pick("이대로 보내기", "v2");
	expect(draftVerdict(paths.inbox, ref, since, "v2")).toMatchObject({ verdict: "send-as-is" });
	pick("보내기 취소");
	expect(draftVerdict(paths.inbox, ref, since, "v2")).toEqual({ verdict: "undo" });
});

// Typed chat is the model's to read (the reply intent design, 2026-11-16): the gate counts sealed picks only, so a sentence typed after a 보내기
// ("회의 취소됐어", local 2026-11-12) no longer takes back the send the owner approved, and a typed "보내자" alone approves nothing.
test("draftVerdict: only sealed picks count; typed lines after them change nothing and a typed yes alone is no approval", () => {
	const since = Date.parse(ts()) - 1000;
	const ref = "RTEXT01", conv = "mail:acme-RTEXT01";
	const say = (text: string, extra: Record<string, unknown> = {}) => emit("inbox", { ts: ts(), kind: "message", source: "web", channel: "th:1", conv, text, ...extra });
	const pick = (n: number, label: string) => say(`${n}) ${label}`, { picks: [{ q: `이 답장을 보낼까요? (${ref})`, n, label, hash: "h1" }] });
	pick(1, "보내기");
	say("회의 취소됐어");
	say("보내지 마");
	expect(draftVerdict(paths.inbox, ref, since, "h1")).toMatchObject({ verdict: "send" });
	pick(3, "보내지 않기");
	expect(draftVerdict(paths.inbox, ref, since, "h1")).toEqual({ verdict: "drop" });
	emit("inbox", { ts: ts(), kind: "message", source: "web", channel: "th:1", conv: "mail:acme-RTEXT02", text: "보내자" });
	expect(draftVerdict(paths.inbox, "RTEXT02", since, "h1")).toEqual({ verdict: "none" });
});

test("kakao: the web sheet's 보내기 is an owner message the approval check accepts; 보내지 않기 and a session's answer are not", async () => {
	const dir = mkdtempSync(join(tmpdir(), "da-kakao-"));
	try {
		const kp = kakaoPaths(dirname(paths.inbox), dir);
		const runner: Runner = async () => ({ code: 0, stdout: "", stderr: "" });
		const deps = { paths: kp, runner, now: () => Date.parse(ts()) - 5000 };
		const d1 = await createDraft({ chatId: "10", roomName: "스터디방", text: "내일 봐요", basisLogId: "1" }, deps);
		const d2 = await createDraft({ chatId: "11", roomName: "가족방", text: "저녁 먹어요", basisLogId: "1" }, deps);
		const d3 = await createDraft({ chatId: "12", roomName: "동호회", text: "참석해요", basisLogId: "1" }, deps);
		for (const d of [d1, d2, d3]) ask(draftBlock(d));
		// Each card shows the store's version, so its answer carries that version's hash (hub/reply-wire.ts stamps cards the same way).
		setCardFingerprint(async ref => (k => k && { hash: approvalHash(kakaoView(k, readDrafts(kp))), text: noticeFor(ref).text })(readDrafts(kp).find(x => x.code === ref)));
		for (const d of [d1, d2, d3]) await stampDraftCard(noticeFor(d.code).id);
		setCardFingerprint(async () => undefined);
		expect(await approval(d1.code, deps)).toBe(false);
		await answerDecision(noticeFor(d1.code).id, { n: 1 }, web);
		await answerDecision(noticeFor(d2.code).id, { n: 3 }, web);
		expect(await approval(d1.code, deps)).toBe(true);
		expect(await approval(d2.code, deps)).toBe(false);
		const lane: DecisionSend = async a => void emit("inbox", { ts: ts(), kind: "lane_message", source: "web", lane: "x", text: a.text, picks: a.picks });
		await answerDecision(noticeFor(d3.code).id, { n: 1 }, lane);
		expect(await approval(d3.code, deps)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a quote above the draft (the comment being answered) is not part of the draft", () => {
	const text = ["[ask] 댓글 답글 초안", "> 원댓글 Bob: 영상 잘 봤어요", draftApprovalBlock({ to: "Bob 댓글", toLabel: "대상", body: "고마워요", ref: "j-1-ab12", question: "이 답글 올릴까요?" })].join("\n");
	expect(parseDraftApproval(text)).toEqual({ toLabel: "대상", to: "Bob 댓글", body: "고마워요", ref: "j-1-ab12" });
});

test("a card with both 참조 and 규칙 lines reads back with each", () => {
	const text = draftApprovalBlock({ to: "kim@example.com, lee@example.com", toLabel: "받는이", cc: ["park@example.com"], rule: "문서 요청", subject: "Re: 문서", body: "보내 드립니다.", ref: "RABCDEF", question: "이 답장 보낼까요?" });
	expect(parseDraftApproval(text)).toMatchObject({ to: "kim@example.com, lee@example.com", cc: ["park@example.com"], rule: "문서 요청", subject: "Re: 문서", body: "보내 드립니다." });
});

import { domainTypo, draftApprovalBlock as block, recipientCheck, RECIPIENT_MARK, withRecipientMark } from "./draft-approval.ts";

test("a recipient copied with the comment's typo is flagged with the likely address, never changed", () => {
	const src = "문서 받을 수 있을까요? reader2@hannail.net 으로 부탁드려요";
	expect(domainTypo("hannail.net")).toBe("hanmail.net");
	expect(domainTypo("gmial.com")).toBe("gmail.com");
	expect(domainTypo("navr.co")).toBe("naver.com");
	expect(recipientCheck("reader2@hannail.net", src)).toContain("reader2@hannail.net → reader2@hanmail.net");
	const card = `[ask] 메일 답장 초안이에요\n> 원문: ${src}\n${block({ to: "reader2@hannail.net", toLabel: "받는이", body: "보내 드립니다.", ref: "RABCDEF", question: "이 답장 보낼까요?" })}`;
	const marked = withRecipientMark(card);
	expect(marked.split("\n")[1]).toStartWith(RECIPIENT_MARK);
	expect(marked.split("\n")[1]).toContain("reader2@hanmail.net");
	expect(parseDraftApproval(marked)?.to).toBe("reader2@hannail.net");
	expect(withRecipientMark(marked)).toBe(marked);
});

test("a correct address from the source raises nothing; one the source does not have is named", () => {
	expect(domainTypo("hanmail.net")).toBeUndefined();
	expect(domainTypo("example.com")).toBeUndefined();
	expect(recipientCheck("kim@hanmail.net", "kim@hanmail.net 로 보내 주세요")).toBeUndefined();
	expect(recipientCheck("kim@naver.com", "보내 주세요")).toBeUndefined();
	expect(recipientCheck("lee@naver.com", "kim@naver.com 로 보내 주세요")).toContain("lee@naver.com");
	const card = `[ask] 메일 답장 초안이에요\n> 원문: kim@gmail.com 로 부탁해요\n${block({ to: "kim@gmail.com", toLabel: "받는이", body: "네", ref: "RABCDEF", question: "이 답장 보낼까요?" })}`;
	expect(withRecipientMark(card)).toBe(card);
});

test("a draft that replaces the mail's open card keeps the lines only that card had, and the draft itself is untouched", () => {
	const block = draftApprovalBlock({ to: "kim@example.com", toLabel: "받는이", subject: "Re: 일정", body: "확인했어요.", ref: "D123", question: "보낼까요?" });
	const old = "[ask] 답장이 필요한 메일이에요\n보낸이: Kim · me@example.net · 11-07\n답장 상태: 답장 필요\n요약: 일정을 물어요.\n할 일: 시간 확인\n직접 답할 것: 인원은요? / 장소는요?\n\n> 원문이에요";
	const card = keepBrief(old, `[ask] 답장 초안을 만들었어요\n${block}`);
	expect(parseDraftApproval(card)).toMatchObject({ brief: { from: "Kim · me@example.net · 11-07", summary: "일정을 물어요.", todo: ["시간 확인"], questions: ["인원은요?", "장소는요?"] }, to: "kim@example.com", body: "확인했어요.", ref: "D123" });
	const own = `[ask] 답장 초안을 만들었어요\n${briefLines({ from: "Lee", summary: "새 요약" }).join("\n")}\n${block}`;
	expect(parseDraftApproval(keepBrief(old, own))?.brief).toEqual({ from: "Lee", summary: "새 요약", todo: ["시간 확인"], questions: ["인원은요?", "장소는요?"] });
	expect(keepBrief("", own)).toBe(own);
});

test("the approval text of a mail names the account it goes out from, or says none is chosen yet; the pick is tied to that account", () => {
	const lines = (o: object) => draftApprovalBlock({ to: "kim@example.com", toLabel: "받는이", body: "안녕하세요.", ref: "D777", ...o }).split("\n");
	expect(lines({ account: "me@example.net" })).toContain("-# 보내는 계정: me@example.net");
	expect(lines({ accountHeld: true })).toContain("-# 보내는 계정: 계정이 아직 정해지지 않았어요");
	expect(lines({}).some(l => l.includes("보내는 계정"))).toBe(false);
	const view = (account?: string) => ({ item: "mail:k", ref: "D777", kind: "mail", app: "mail", label: "메일", conv: "mail:k", at: 0, can: { send: true, revise: true, edit: true, drop: true, restore: false }, draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", text: "안녕하세요.", ...(account ? { account } : {}) } }) as never;
	expect(approvalHash(view("a@example.net"))).not.toBe(approvalHash(view("b@example.net")));
});

const pickLine = (author: string, q: string, label: string) => emit("inbox", { ts: ts(), kind: "message", source: "web", channel: "web", author, text: label, picks: [{ q, n: 3, label }] });

test("a pick line an agent wrote is no verdict; the same line from the owner is", () => {
	const since = Date.parse(ts()) - 1;
	pickLine(AGENT_AUTHOR, "이 답장 보낼까요? (RAGENT1)", "보내지 않기");
	expect(draftVerdict(paths.inbox, "RAGENT1", since, "h1")).toEqual({ verdict: "none" });
	pickLine("owner", "이 답장 보낼까요? (RAGENT1)", "보내지 않기");
	expect(draftVerdict(paths.inbox, "RAGENT1", since, "h1")).toEqual({ verdict: "drop" });
});

test("a question that names another draft's ref is that other draft's choice only", () => {
	const since = Date.parse(ts()) - 1;
	pickLine("owner", "이 답장 보낼까요? Re: 견적 (RREFAAA) (RREFBBB)", "보내지 않기");
	expect(draftVerdict(paths.inbox, "RREFAAA", since, "h1")).toEqual({ verdict: "none" });
	expect(draftVerdict(paths.inbox, "RREFBBB", since, "h1")).toEqual({ verdict: "drop" });
});

test("a question that closes with its ref before the question mark is that draft's choice, and only that draft's", () => {
	const since = Date.parse(ts()) - 1;
	pickLine("owner", "이 답장 보낼까요 (RQMARK1)?", "보내지 않기");
	expect(draftVerdict(paths.inbox, "RQMARK1", since, "h1")).toEqual({ verdict: "drop" });
	pickLine("owner", "이 답장 보낼까요 (RQMARK2) ？ ", "보내지 않기");
	expect(draftVerdict(paths.inbox, "RQMARK2", since, "h1")).toEqual({ verdict: "drop" });
	pickLine("owner", "이 답장 보낼까요 (XRQMARK3)?", "보내지 않기");
	pickLine("owner", "이 답장 보낼까요 (RQMARK3)? 그리고 하나 더", "보내지 않기");
	expect(draftVerdict(paths.inbox, "RQMARK3", since, "h1")).toEqual({ verdict: "none" });
});

test("a card's account line is read back: another account is another draft, in the reply and in the bundled mail", () => {
	const card = (o: object) => parseDraftApproval(draftApprovalBlock({ to: "kim@example.com", toLabel: "받는이", body: "안녕하세요.", ref: "D778", ...o }))!;
	expect(card({ account: "me@example.net" })).toMatchObject({ account: "me@example.net" });
	expect(card({ accountHeld: true })).toMatchObject({ accountHeld: true });
	expect(card({}).account).toBeUndefined();
	expect(sameDraft(card({ account: "a@example.net" }), card({ account: "a@example.net" }))).toBe(true);
	expect(sameDraft(card({ account: "a@example.net" }), card({ account: "b@example.net" }))).toBe(false);
	expect(sameDraft(card({ account: "a@example.net" }), card({ accountHeld: true }))).toBe(false);
	const bundle = (account: string) => card({ toLabel: "대상", to: "팬 댓글", body: "고마워요", mail: { to: "kim@example.com", account, subject: "자료", body: "보내드려요", attachments: [] } });
	expect(bundle("a@example.net").mail).toMatchObject({ account: "a@example.net" });
	expect(bundle("a@example.net").account).toBeUndefined();
	expect(sameDraft(bundle("a@example.net"), bundle("b@example.net"))).toBe(false);
	expect(sameDraft(card({}), card({ account: "a@example.net" }))).toBe(true);
	expect(sameDraft(card({}), card({ accountHeld: true }))).toBe(true);
	const unnamed = card({ toLabel: "대상", to: "팬 댓글", body: "고마워요", mail: { to: "kim@example.com", subject: "자료", body: "보내드려요", attachments: [] } });
	expect(sameDraft(unnamed, bundle("a@example.net"))).toBe(true);
});

test("a promise only the subject makes is warned about as the subject's, on the card and on a restaged block", () => {
	const block = draftApprovalBlock({ to: "kim@example.com", toLabel: "받는이", subject: "겨울노래 연습 자료 보내드립니다", body: "음원 사용처를 알려주시면 보내드리겠습니다.", ref: "D779" });
	expect(parseDraftApproval(block)).toMatchObject({ warning: "제목에 파일을 보낸다고 썼지만 첨부파일이 없어요", note: "제목에는 보낸다고 썼어요" });
	const restaged = withStagedFiles(block.replace(/^> 첨부: .*$/m, "> 첨부: a.mp3 (1KB)"), []);
	expect(restaged).toContain("> 첨부: 없음 (제목에는 보낸다고 썼어요)");
	expect(parseDraftApproval(restaged)!.warning).toBe("제목에 파일을 보낸다고 썼지만 첨부파일이 없어요");
});

test("the card warns about a promise only where the gate does, and an asked file has its own words", () => {
	const card = (body: string, o: object = {}) => parseDraftApproval(draftApprovalBlock({ to: "kim@example.com", toLabel: "받는이", subject: "Re: 문의", body, ref: "D779", ...o }))!;
	for (const body of ["필요하시면 자료 공유드리겠습니다.", "확인 후 내일 따로 견적서 보내드릴게요.", "지난번에 보내드린 문서 잘 활용하시길 바랍니다!", "요청하신 영상 링크 공유드립니다: https://youtu.be/x"]) expect([body, card(body).warning, card(body).note]).toEqual([body, undefined, undefined]);
	expect(card("견적서 첨부드립니다, 확인해 주시면 감사하겠습니다.")).toMatchObject({ warning: NO_ATTACHMENT_WARNING, note: "본문에는 보낸다고 썼어요" });
	expect(card("확인했습니다.", { asksFile: true })).toMatchObject({ warning: "받은 메일이 파일을 요청했는데 첨부가 없어요", note: "받은 메일이 파일을 요청했어요" });
	expect(parseDraftApproval(withStagedFiles(draftApprovalBlock({ to: "kim@example.com", toLabel: "받는이", body: "필요하시면 자료 공유드리겠습니다.", ref: "D779" }), []))!.note).toBeUndefined();
});

test("asksForFile reads the mail's own words, not a quote of an older one; pairCheck follows the gate", () => {
	expect(asksForFile("잘 받았습니다 감사합니다!\n\n--- Original Message ---\n견적서 파일 보내주세요.")).toBe(false);
	expect(asksForFile("잘 받았습니다.\n> 견적서 파일 보내주세요.")).toBe(false);
	expect(asksForFile("견적서 파일 보내주세요.")).toBe(true);
	expect(asksForFile("지난 번 공유해 주신 문서로 잘 마쳤습니다. 정말 감사합니다.")).toBe(false);
	expect(asksForFile("보내주신 계약서 덕분에 잘 처리했습니다.")).toBe(false);
	expect(asksForFile("자료 전달해 주셔서 감사합니다.")).toBe(false);
	expect(asksForFile("보내주셨던 보고서 잘 참고했습니다.")).toBe(false);
	expect(asksForFile("문서 보내주신다면 감사하겠습니다.")).toBe(true);
	expect(asksForFile("자료 공유해 주실 수 있을까요?")).toBe(true);
	expect(asksForFile("확인해 주시면 다음주에 바로 음원 제작 시작하겠습니다.")).toBe(false);
	expect(asksForFile("또한 영상 관련 제작은 모두 해주셔야 하니 참고 부탁드립니다.")).toBe(false);
	expect(asksForFile("첨부한 문서 검토 부탁드립니다.")).toBe(false);
	expect(asksForFile("첨부 파일 확인해 주세요.")).toBe(false);
	expect(asksForFile("문서 확인해 주시고 음원 보내주세요.")).toBe(true);
	expect(asksForFile("음원 주시면 감사하겠습니다.")).toBe(true);
	expect(asksForFile("자료 부탁드립니다.")).toBe(true);
	expect(asksForFile("요청서류 회신드리니 확인 부탁드립니다.")).toBe(false);
	expect(asksForFile("요청 서류 첨부합니다.")).toBe(false);
	expect(asksForFile("요청자료 보내드립니다.")).toBe(false);
	expect(asksForFile("요청파일 전달드리니 검토 부탁드립니다.")).toBe(false);
	expect(asksForFile("요청문서 송부드립니다.")).toBe(false);
	expect(asksForFile("요청양식 작성하여 회신드립니다.")).toBe(false);
	expect(asksForFile("요청건 처리하여 파일 첨부합니다.")).toBe(false);
	expect(asksForFile("요청사항 반영한 문서 회신드리니 확인 부탁드립니다.")).toBe(false);
	expect(asksForFile("요청내용 정리한 서류 첨부드립니다.")).toBe(false);
	expect(asksForFile("요청하신 서류 회신드리니 확인 부탁드립니다.")).toBe(false);
	expect(asksForFile("요청주신 문서 보내드립니다.")).toBe(false);
	expect(asksForFile("요청드린 자료 잘 받았습니다.")).toBe(false);
	expect(asksForFile("요청받은 파일 첨부하여 회신드립니다.")).toBe(false);
	expect(asksForFile("요청한 서류 보내드립니다.")).toBe(false);
	expect(asksForFile("요청해 주신 자료 첨부합니다.")).toBe(false);
	expect(asksForFile("서류 요청드립니다.")).toBe(true);
	expect(asksForFile("자료 요청합니다.")).toBe(true);
	expect(asksForFile("문서 요청")).toBe(true);
	expect(asksForFile("음원 요청")).toBe(true);
	expect(asksForFile("파일을 요청")).toBe(true);
	expect(asksForFile("요청서류 외에 추가 서류 요청드립니다.")).toBe(true);
	expect(asksForFile("요청하신 서류와 함께 견적서도 보내주세요.")).toBe(true);
	expect(asksForFile("요청 자료 보내주실 수 있을까요?")).toBe(true);
	const mail = { to: "kim@example.com", attachments: [] };
	expect(pairCheck("영상 링크 공유드립니다: https://youtu.be/abc", mail)).toEqual([]);
	expect(pairCheck("확인 후 내일 따로 자료 보내드릴게요", mail)).toEqual([]);
	expect(pairCheck("견적서 첨부드립니다.", mail)).toHaveLength(1);
});

test("approvalHash includes sorted d.mail.cc and domainTypo recognizes expanded mail providers", () => {
	const makeView = (cc?: string[]) => ({
		item: "comment:c1", ref: "DC1", kind: "comment", app: "youtube", label: "YouTube", conv: "youtube", at: 0,
		can: { send: true, revise: true, edit: true, drop: true, restore: false },
		draft: {
			state: "pending", toLabel: "대상", to: "fan", text: "보내드렸어요",
			mail: { to: "fan@example.com", ...(cc ? { cc } : {}), subject: "자료", text: "확인 부탁드립니다", attachments: [] },
		},
	}) as never;
	expect(approvalHash(makeView())).not.toBe(approvalHash(makeView(["b@example.com", "a@example.com"])));
	expect(approvalHash(makeView(["b@example.com", "a@example.com"]))).toBe(approvalHash(makeView(["a@example.com", "b@example.com"])));
	for (const [typo, expected] of [
		["outlok.com", "outlook.com"],
		["hotmal.com", "hotmail.com"],
		["iclod.com", "icloud.com"],
		["yaho.com", "yahoo.com"],
		["mee.com", "me.com"],
		["lve.com", "live.com"],
		["kora.com", "korea.com"],
	] as const) {
		expect(domainTypo(typo)).toBe(expected);
	}
});

test("P0-3: draftVerdict expires stale SEND_GATE go marks past maxGoAgeMs", () => {
	const dir = mkdtempSync(join(tmpdir(), "go-ttl-"));
	try {
		const inbox = join(dir, "inbox.jsonl");
		const created = Date.parse("2026-11-01T00:00:00.000Z");
		const goAt = created + 10_000;
		appendSealed(inbox, { ts: new Date(goAt).toISOString(), kind: SEND_GATE, source: "gateway", text: "", ref: "RTTL01", mark: "go", id: "go-1", action: "send", hash: "h1" });
		expect(draftVerdict(inbox, "RTTL01", created, "h1", { nowMs: goAt + 60_000, maxGoAgeMs: 3_600_000 })).toMatchObject({ verdict: "send", go: true });
		expect(draftVerdict(inbox, "RTTL01", created, "h1", { nowMs: goAt + 3_600_001, maxGoAgeMs: 3_600_000 })).toEqual({ verdict: "spent" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
