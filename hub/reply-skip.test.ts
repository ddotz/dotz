import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addDraft, getDraft, listDrafts, type DraftRec } from "../features/reply-drafts/lib/store.ts";
import { askText } from "../features/reply-drafts/lib/flow.ts";
import { createApprovalSender } from "./approval-send.ts";
import { DRAFT_SKIP, blockDraftRef, draftActionOf, draftApprovalBlock, parseDraftApproval, withAttachIssues } from "./draft-approval.ts";
import { parseDecisions } from "./choices.ts";
import { mailByKey, recordMail, sentReplyRefs, setMailNoReply, setMailReply, setMailSuggest, settleMailDrafts, unrepliedMails } from "./mail.ts";
import { replyOf } from "./mail-state.ts";
import { createReplyActions, type ReplyDeps } from "./reply-actions.ts";
import { cardLine, ownerPick } from "./reply-chat.ts";
import { mailAdapter } from "./reply-mail.ts";
import { commentAdapter } from "./comments/reply-adapter.ts";
import type { Engine } from "./comments/engine.ts";
import { kakaoAdapter } from "./kakao/reply-adapter.ts";
import { kakaoPaths } from "./kakao/types.ts";

const dir = mkdtempSync(join(tmpdir(), "reply-skip-"));
const before = process.env.DOTZ_DIR;
process.env.DOTZ_DIR = dir;
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
	if (before === undefined) delete process.env.DOTZ_DIR;
	else process.env.DOTZ_DIR = before;
});
beforeEach(() => {
	rmSync(join(dir, "custom"), { recursive: true, force: true });
	mkdirSync(join(dir, "custom", "reply-drafts"), { recursive: true });
	writeFileSync(join(dir, "custom", "reply-drafts", "config.json"), JSON.stringify({ enabled: true }));
});

const labels = (text: string) => parseDecisions(text).blocks[0]!.options.map(o => `${o.n}) ${o.label}`);
const resultOf = (text: string, label: string) => {
	const lines = text.split("\n"), i = lines.findIndex(l => l.includes(`) ${label}**`));
	return lines[i + 1];
};

test("a card that answers a received item offers 답장 안 함 last; 보내지 않기 keeps its number and says the item stays waiting; other cards are unchanged", () => {
	const plain = draftApprovalBlock({ to: "kim@example.com", body: "확인했어요.", ref: "RAAAAAA" });
	const skip = draftApprovalBlock({ to: "kim@example.com", body: "확인했어요.", ref: "RAAAAAA", skip: true });
	expect(labels(plain)).toEqual(["1) 보내기", "2) 고치기", "3) 보내지 않기"]);
	expect(labels(skip)).toEqual(["1) 보내기", "2) 고치기", "3) 보내지 않기", "4) 답장 안 함"]);
	expect(resultOf(skip, "보내지 않기")).toBe("초안만 버려요. 답장 필요로 남아요");
	expect(resultOf(skip, "답장 안 함")).toBe("초안을 버리고 답장 안 함으로 닫아요");
	expect(skip.startsWith(plain.split("\n**3)")[0]!)).toBe(true);
	expect(parseDraftApproval(skip)).toMatchObject({ ref: "RAAAAAA", body: "확인했어요." });
	expect(blockDraftRef("이 답장 보낼까요? (RAAAAAA)", ["보내기", "고치기", "보내지 않기", DRAFT_SKIP])).toBe("RAAAAAA");
	expect(parseDraftApproval(plain)).toMatchObject({ ref: "RAAAAAA" });
});

test("이대로 보내기 goes in before 답장 안 함 and comes out again, renumbering only what follows the third", () => {
	const skip = draftApprovalBlock({ to: "kim@example.com", body: "파일 보내드려요.", ref: "RAAAAAA", skip: true });
	const flagged = withAttachIssues(skip, ["첨부가 없어요"]);
	expect(labels(flagged)).toEqual(["1) 보내기", "2) 고치기", "3) 보내지 않기", "4) 이대로 보내기", "5) 답장 안 함"]);
	expect(flagged).toBe(draftApprovalBlock({ to: "kim@example.com", body: "파일 보내드려요.", ref: "RAAAAAA", skip: true, attachIssues: ["첨부가 없어요"] }));
	expect(labels(withAttachIssues(flagged, []))).toEqual(labels(skip));
});

test("a mail reply's card offers 답장 안 함; a mail the owner composes does not", () => {
	const rec = (o: Partial<DraftRec>) => ({ id: "RMAILAA", kind: "mail", app: "mail", source: "zele", account: "me@example.net", mailId: "m1", ref: "k1", to: "kim@example.com", subject: "Re: 문의", body: "확인해 보고 말씀드릴게요.", status: "pending", created: new Date(Date.now()).toISOString(), changes: [], questions: [], item: { kind: "mail", text: "문의드립니다", from: "kim@example.com", subject: "문의" }, ...o }) as unknown as DraftRec;
	expect(labels(askText(rec({}), []))).toContain("4) 답장 안 함");
	expect(labels(askText(rec({ compose: true }), []))).not.toContain("4) 답장 안 함");
});

test("the label maps to the skip action, which is no send for the CLIs; a typed answer with or without its number picks it", () => {
	expect(draftActionOf("답장 안 함")).toBe("skip");
	expect(draftActionOf("보내지 않기")).toBe("drop");
	for (const t of ["답장 안 함", "4) 답장 안 함", "5) 답장 안 함"]) expect(ownerPick(t)).toEqual({ act: "skip" });
	expect(ownerPick("3) 답장 안 함")).toBeUndefined();
	expect(ownerPick("3) 보내지 않기")).toEqual({ act: "drop" });
	expect(cardLine("skip", { draft: { state: "dropped", toLabel: "받는이", to: "kim@example.com", text: "확인했어요." } }, 0)).toBe('답장 안 함으로 닫을게요 - 받는이 kim@example.com: "확인했어요."');
});

function mailWorld(key: string, id: string) {
	recordMail({ key, source: "zele", id: key, subject: "문의", from: "kim@example.com", at: new Date(Date.now()).toISOString() });
	setMailReply(key, "need");
	setMailSuggest(key, { kind: "reply-draft", label: "메일 초안", ref: id });
	addDraft({ id, kind: "mail", app: "mail", source: "zele", account: "me@example.net", mailId: key, ref: key, to: "kim@example.com", subject: "Re: 문의", body: "확인해 보고 말씀드릴게요.", status: "pending", created: new Date(Date.now()).toISOString(), changes: [], questions: [], item: { kind: "mail", text: "문의드립니다", from: "kim@example.com", subject: "문의" } } as unknown as DraftRec);
	const picks: string[] = [];
	const deps: ReplyDeps = {
		adapters: [mailAdapter(undefined, mailByKey, setMailNoReply)],
		sender: createApprovalSender({ kind: () => undefined, run: async () => ({ code: 0, out: "" }), report: () => undefined, log: () => undefined }),
		recordPick: p => void picks.push(`${p.n}) ${p.label}`),
		learning: { learn: async () => { throw new Error("nothing to learn"); }, shown: () => undefined, flip: async () => undefined },
		cards: { open: () => [], replace: () => undefined, rewrite: () => undefined, repost: async () => undefined, close: () => undefined },
		toBot: async () => undefined,
		emit: () => undefined,
		log: () => undefined,
	};
	const owed = () => unrepliedMails(sentReplyRefs([])).some(m => m.key === key);
	return { replies: createReplyActions(deps), picks, state: () => replyOf(mailByKey(key)!), owed };
}

test("보내지 않기 drops the draft and the mail still waits for a reply", async () => {
	const w = mailWorld("skip-k1", "RSKIPAA");
	expect((await w.replies.act({ ref: "RSKIPAA", action: "drop" }, { surface: "web" })).status).toBe(200);
	expect(getDraft("RSKIPAA")?.status).toBe("dropped");
	settleMailDrafts(listDrafts());
	expect(w.state()).toBe("needs");
	expect(w.owed()).toBe(true);
	expect(w.picks).toEqual(["3) 보내지 않기"]);
});

test("답장 안 함 drops the draft and closes the mail; a later own reply makes it 답장함", async () => {
	const w = mailWorld("skip-k2", "RSKIPBB");
	expect((await w.replies.act({ ref: "RSKIPBB", action: "skip" }, { surface: "web" })).status).toBe(200);
	expect(getDraft("RSKIPBB")?.status).toBe("dropped");
	settleMailDrafts(listDrafts());
	expect(w.state()).toBe("skipped");
	expect(w.owed()).toBe(false);
	expect(w.picks).toEqual(["0) 답장 안 함"]);
	setMailReply("skip-k2", "sent");
	expect(w.state()).toBe("replied");
});

test("undo of 답장 안 함 brings the draft back and the mail waits for a reply again", async () => {
	const w = mailWorld("skip-k3", "RSKIPCC");
	await w.replies.act({ ref: "RSKIPCC", action: "skip" }, { surface: "web" });
	expect((await w.replies.act({ ref: "RSKIPCC", action: "restore", reopen: true }, { surface: "web" })).status).toBe(200);
	expect(getDraft("RSKIPCC")?.status).toBe("pending");
	expect(w.state()).toBe("needs");
	expect(w.owed()).toBe(true);
});

test("a compose draft refuses 답장 안 함 and stays pending", async () => {
	const w = mailWorld("skip-k4", "RSKIPDD");
	const rec = getDraft("RSKIPDD")!;
	addDraft({ ...rec, id: "RSKIPEE", compose: true } as DraftRec);
	expect((await w.replies.act({ ref: "RSKIPEE", action: "skip" }, { surface: "web" })).body).toMatchObject({ ok: false, code: "not_supported" });
	expect(getDraft("RSKIPEE")?.status).toBe("pending");
});

test("a comment draft's 답장 안 함 marks its comment and undo clears the mark", async () => {
	const marks: [string, boolean][] = [];
	const draft = { code: "DSKIPAA", commentId: "c1", source: "s", status: "pending", mail: undefined };
	const engine = { store: { drafts: () => [draft] }, noReply: (id: string, on: boolean) => (marks.push([id, on]), true) } as unknown as Engine;
	const a = commentAdapter(engine);
	expect(await a.skip!("DSKIPAA", true)).toEqual({ ok: true });
	expect(await a.skip!("DSKIPAA", false)).toEqual({ ok: true });
	expect(marks).toEqual([["c1", true], ["c1", false]]);
});

test("a KakaoTalk draft's 답장 안 함 waves its room off through the kit; a kit without it cannot", async () => {
	const paths = kakaoPaths(dir);
	mkdirSync(join(dir, "kakao"), { recursive: true });
	writeFileSync(paths.drafts, JSON.stringify([{ code: "K2SKIPA", chatId: "77", roomName: "스터디방", text: "좋아요", basisLogId: "1", created: new Date(Date.now()).toISOString(), status: "pending" }]));
	const waved: [string, boolean][] = [];
	const a = kakaoAdapter({ paths, revise: async () => ({ ok: false, error: "x" }), sendDeps: async () => { throw new Error("no send"); }, noReply: async (chatId, on) => (waved.push([chatId, on]), true) });
	expect((await a.get("K2SKIPA"))?.can.skip).toBe(true);
	expect(await a.skip!("K2SKIPA", true)).toEqual({ ok: true });
	expect(waved).toEqual([["77", true]]);
	const bare = kakaoAdapter({ paths, revise: async () => ({ ok: false, error: "x" }), sendDeps: async () => { throw new Error("no send"); } });
	expect((await bare.get("K2SKIPA"))?.can.skip).toBeUndefined();
});
