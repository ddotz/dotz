// A send card in the chat (web/js/11-todo-strip.js, its [ask] message) once the owner answered it and the mail went out: the message says only what
// happened (the card's 질문 · 답 line), never 확인 필요 beside it, while a card still waiting keeps its tag (owner 2026-11-30: "both at once").
import { afterAll, expect, test } from "bun:test";
import { classOfNotice } from "./notice-class.ts";
import type { Notice } from "./notices-types.ts";
import { fakeHub, idleState, json, on } from "./test-web.ts";

const SENT_AT = "2026-11-30T06:10:57.341Z", OPEN_AT = "2026-11-30T06:20:00.000Z";
const block = (ref: string) => `[ask] 새 메일 초안을 만들었어요\n> 받는이: cs@example.com\n> 제목: A/S 문의\n>\n> 정식 A/S를 받을 수 있는지 문의드립니다.\n결정: 이 메일 보낼까요? (${ref})\n**1) 보내기**\ncs@example.com에게 이 메일을 보내요\n**2) 고치기 …**\n어떻게 고칠지 알려 주면 고쳐서 다시 물어봐요\n**3) 보내지 않기**`;
const options = [{ n: 1, label: "보내기", desc: "cs@example.com에게 이 메일을 보내요" }, { n: 2, label: "고치기", desc: "어떻게 고칠지 알려 주면 고쳐서 다시 물어봐요", detail: true }, { n: 3, label: "보내지 않기", desc: "" }];
const draft = (ref: string) => ({ toLabel: "받는이", to: "cs@example.com", subject: "A/S 문의", body: "정식 A/S를 받을 수 있는지 문의드립니다.", noAttachments: true, ref });
const card = (id: string, ref: string, at: string, done: boolean): Notice => {
	const n = { id, ts: at, updated: at, at, kind: "decision", tone: "ask", title: `이 메일 보낼까요? (${ref})`, text: block(ref).replace(/^\[ask\] /, ""), open: "main", src: "main", by: "orchestrator", read: done, decision: { options, kind: "send", to: "main", reply_to: at, group: 1, place: 0, draft: draft(ref), state: done ? "answered" : "open", ...(done ? { answer: "1) 보내기", answered_at: at, send: { state: "sent", at } } : {}) } } as unknown as Notice;
	return { ...n, cls: classOfNotice(n).cls } as Notice;
};
const notices = [card("sent1", "RAAAAAA", SENT_AT, true), card("open1", "RBBBBBB", OPEN_AT, false)];
const events = [
	{ ts: SENT_AT, kind: "out", source: "orchestrator", target: "main", text: block("RAAAAAA") },
	{ ts: "2026-11-30T06:11:03.996Z", kind: "message", source: "web", channel: "main", target: "main", author: "owner", text: "1) 보내기", decision: "sent1", picks: [{ q: "이 메일 보낼까요? (RAAAAAA)", n: 1, label: "보내기" }] },
	{ ts: OPEN_AT, kind: "out", source: "orchestrator", target: "main", text: block("RBBBBBB") },
];
const hub = fakeHub({
	state: () => idleState({ notices_unread: 1 }),
	api: async (req, url) => {
		const p = url.pathname;
		if (p === "/api/history") return json({ target: url.searchParams.get("target"), events: url.searchParams.get("target") === "main" ? events : [] });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return json({ items: [] });
		if (p === "/api/notices" && req.method === "GET") return json({ items: notices, unread: 1, gone: [] });
		return undefined;
	},
});
afterAll(() => hub.stop());

test("an answered and sent send card says no 확인 필요; the card still waiting keeps it", async () => {
	const v = await hub.view({ width: 390, height: 844 });
	const q = on(v);
	await v.navigate(`${hub.origin}/#chat/main`);
	await q.waitFor(`typeof NT !== "undefined" && NT.loaded && document.querySelectorAll("#tl .bm[data-ts]").length === 2`);
	const tags = await q.ev<[string, string[]][]>(`[...document.querySelectorAll("#tl .bm[data-ts]")].map(b => [b.dataset.ts, [...b.querySelectorAll(".st-tag")].map(t => t.textContent)])`);
	expect(tags).toEqual([[SENT_AT, []], [OPEN_AT, ["확인 필요"]]]);
});
