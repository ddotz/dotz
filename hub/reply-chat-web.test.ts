// A send approval in a conversation is the one reply card in the message itself (design 4.4, lane U4): the dock holds no draft, and a decision that
// is not a send approval keeps its own card.
import { afterAll, expect, test } from "bun:test";
import { draftApprovalBlock } from "./draft-approval.ts";
import { fakeHub, json, on } from "./test-web.ts";

const NOW = Date.now();
const REF = "RQCHAT1";
const item = { item: `mail:${REF}`, ref: REF, kind: "mail", app: "mail", label: "메일", conv: "web", at: NOW, can: { send: true, revise: true, edit: true, drop: true, restore: false }, draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", text: "자료는 금요일까지 드릴게요.", hash: `${REF}-v1` }, original: { who: "김팀장", text: "자료 되나요?" } };
const posts: { path: string; body: Record<string, unknown> }[] = [];
const draftMsg = { ts: new Date(NOW - 2000).toISOString(), kind: "out", source: "orchestrator", target: "web", text: `[ask] 메일 답장 초안이에요\n${draftApprovalBlock({ to: "kim@example.com", toLabel: "받는이", body: "자료는 금요일까지 드릴게요.", ref: REF, question: "이 답장 보낼까요?" })}` };
const history: unknown[] = [draftMsg];
const queue: unknown[] = [item];
const mailItem = (ref: string) => ({ ...item, ref, item: `mail:${ref}` });
const block = (ref: string) => draftApprovalBlock({ to: "kim@example.com", toLabel: "받는이", body: "자료는 금요일까지 드릴게요.", ref, question: "이 답장 보낼까요?" });
const hub = fakeHub({
	api: async (req, url) => {
		if (req.method === "POST" && (url.pathname === "/api/reply/act" || url.pathname === "/api/message")) {
			posts.push({ path: url.pathname, body: (await req.json()) as Record<string, unknown> });
			return json({ ok: true, item });
		}
		if (url.pathname === "/api/state") return json({ name: "땅콩", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {}, notices_unread: 0 });
		if (url.pathname === "/api/reply/queue") return json({ items: queue, counts: {}, triageMin: 3, undoSec: 10 });
		if (url.pathname === "/api/history") return json({ target: url.searchParams.get("target"), events: url.searchParams.get("target") === "main" ? history : [] });
	},
});
const view = await hub.view({ width: 1280, height: 900, console: () => undefined });
afterAll(() => hub.stop());
const { waitFor, ev, run } = on(view);
const open = async () => {
	await view.navigate(`${hub.origin}/`);
	await waitFor(`typeof openTarget === "function" && S && RA.loaded`);
	await run(`openTarget("main", "chat")`);
};

// qa-clean-3 M4: with no decision notice for the message, the dock used to show the old question (2 고치기 "어떻게 고칠지 알려 주면…") and its 보내기
// posted /api/message with no hash. The queue holds the draft, so the only surface is its card: three buttons, and a 보내기 that names the version.
test("a draft message draws the one card in the message, the dock holds no draft, and its 보내기 carries the version's hash", async () => {
	await open();
	await waitFor(`!!document.querySelector("#timeline .ra-inl .ra-card")`);
	expect(await ev(`document.querySelector("#timeline .ra-inl .ra-card").dataset.ref`)).toBe(REF);
	expect(await ev(`[document.querySelector("#dcard").hidden, document.querySelectorAll("#dcard .dc-row").length, DC.cur]`)).toEqual([true, 0, null]);
	expect(await ev(`(m => [m.querySelector(".md > p").offsetHeight > 0, [...m.querySelectorAll(".md > blockquote")].map(q => q.offsetHeight)])(document.querySelector("#timeline .ra-inl").closest(".bm"))`)).toEqual([true, [0]]);
	expect(await ev(`[...document.querySelectorAll("#timeline .ra-inl .rq-acts [data-k]")].map(b => b.dataset.k)`)).toEqual(["send", "fix", "drop"]);
	await run(`document.querySelector("#timeline .ra-inl [data-k=send]").click()`);
	await waitFor(`!RA.busy.has(${JSON.stringify(REF)})`);
	expect(posts).toEqual([{ path: "/api/reply/act", body: { ref: REF, action: "send", hash: `${REF}-v1` } }]);
});

test("a decision that is not a send approval keeps its own card", async () => {
	expect(await ev(`raInline([{ title: "어느 쪽으로 할까요?", options: [{ n: 1, label: "오전" }, { n: 2, label: "오후" }] }], () => null).length`)).toBe(0);
	expect(await ev(`raInline([{ title: "이 답장 보낼까요? (${REF})", options: ["보내기", "고치기", "보내지 않기"].map((label, i) => ({ n: i + 1, label })) }], () => null)[0][1].querySelector(".ra-card").dataset.ref`)).toBe(REF);
});

test("a message with two send blocks shows one card per block the queue holds", async () => {
	queue.splice(0, queue.length, item, mailItem("RQCHAT2"));
	history.splice(0, history.length, { ...draftMsg, text: `[ask] 답장 초안 두 개예요\n${block(REF)}\n\n${block("RQCHAT2")}` });
	await open();
	await waitFor(`document.querySelectorAll("#timeline .ra-card").length === 2`);
	expect(await ev(`[...document.querySelectorAll("#timeline .ra-card")].map(n => n.dataset.ref)`)).toEqual([REF, "RQCHAT2"]);
	expect(await ev(`document.querySelectorAll("#timeline .dc-inl").length`)).toBe(0);
});

test("a card message drawn before the queue knows its ref becomes the card once it does", async () => {
	queue.splice(0, queue.length, item);
	history.splice(0, history.length, { ...draftMsg, text: `[ask] 메일 답장 초안이에요\n${block("RQLATE1")}` });
	await open();
	await waitFor(`!!document.querySelector("#timeline .dc-inl")`);
	expect(await ev(`!!document.querySelector("#timeline .ra-card")`)).toBe(false);
	await run(`raLive({ kind: "reply", ref: "RQLATE1", item: ${JSON.stringify(mailItem("RQLATE1"))} })`);
	await waitFor(`!!document.querySelector('#timeline .ra-card[data-ref="RQLATE1"]')`);
	expect(await ev(`document.querySelectorAll("#timeline .dc-inl").length`)).toBe(0);
});
