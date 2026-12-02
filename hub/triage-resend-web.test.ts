// 빠른 처리's 진행 follows the latest outcome of a send: a first 보내기 the hub refused marks the row failed, and once the draft went out on a later send
// (another surface, another computer) and the queue reads it as sent, the row says 보냈어요, not 보내지 못했어요.
import { afterAll, expect, test } from "bun:test";
import { fakeHub, json, on } from "./test-web.ts";

const NOW = Date.now();
const item = (ref: string, state = "pending") => ({ item: `mail:${ref}`, ref, kind: "mail", app: "mail", label: "메일", conv: `mail:${ref}`, at: NOW, can: { send: true, revise: true, edit: true, drop: true, restore: false }, draft: { state, toLabel: "받는이", to: "a@example.com", text: `초안 ${ref}`, hash: `${ref}-v1` }, original: { who: "메일A", text: "자료 되나요?" } });
let queue = [item("RAAAAA1"), item("RBBBBB2")];
const hub = fakeHub({
	api: async (req, url) => {
		if (url.pathname === "/api/reply/queue") return json({ items: queue, counts: {}, triageMin: 1, undoSec: 10 });
		if (req.method === "POST" && url.pathname === "/api/reply/act") return json({ ok: false, code: "already_sending", error: "보내는 중이에요" }, 409);
	},
});
const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { waitFor, ev, run } = on(view);

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof tqOpen === "function" && RA.loaded`);
await run(`go("monitoring", "replies")`);

test("a send that failed first and went out on a later send reads 보냈어요 in 진행", async () => {
	await run(`tqOpen()`);
	await waitFor(`TQ.h && TQ.items.length === 2`);
	await run(`tqSend(tqItem("RAAAAA1"))`);
	await waitFor(`TQ.bad.has("RAAAAA1")`);
	expect(await ev(`tqStateOf("RAAAAA1")`)).toBe("failed");
	queue = [item("RAAAAA1", "sent"), item("RBBBBB2")];
	await run(`raLoad()`);
	await waitFor(`RA.items.get("RAAAAA1").draft.state === "sent"`);
	await run(`TQ.i = TQ.items.length; tqPaint()`);
	await waitFor(`!!document.querySelector(".tq-r[data-ref=RAAAAA1] .tq-st")`);
	expect(await ev(`document.querySelector(".tq-r[data-ref=RAAAAA1] .tq-st").textContent`)).toBe("보냈어요");
	expect(await ev(`document.querySelector(".tq-r[data-ref=RAAAAA1]").classList.contains("bad")`)).toBe(false);
});
