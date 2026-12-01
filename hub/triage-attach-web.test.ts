// 빠른 처리 and a mail draft whose words say it sends a file that is not on it: the queue item carries the attachment check (draft.attachIssues), the one-card
// view and the list row warn of it as the decision card does (첨부 확인), and 보내기 asks first; 그래도 보내기 sends it as it is, 취소 sends nothing.
import { afterAll, expect, test } from "bun:test";
import { fakeHub, json, on } from "./test-web.ts";

const NOW = Date.now();
const ISSUE = "본문에 문서 파일을 보낸다고 썼지만 첨부파일이 없어요";
const mailItem = (ref: string, at: number) => ({ item: `mail:${ref}`, ref, kind: "mail", app: "mail", label: "메일", conv: `mail:${ref}`, at,
	can: { send: true, revise: true, edit: true, drop: true, restore: false },
	draft: { state: "pending", toLabel: "받는이", to: "viewer@example.com", subject: "Re: 자료 부탁드려요", text: "요청하신 문서 보내드립니다.", hash: `${ref}-v1`, attachIssues: [ISSUE] },
	original: { who: "viewer@example.com", text: "자료 부탁드려요" } });
const queue = [mailItem("RATT001", NOW - 1000), mailItem("RATT002", NOW - 2000)];
const posts: Record<string, unknown>[] = [];
let posted: () => void = () => undefined;
const hub = fakeHub({
	api: async (req, url) => {
		if (url.pathname === "/api/reply/queue") return json({ items: queue, counts: {}, triageMin: 1, undoSec: 10 });
		if (/^\/api\/drafts\/RATT00\d\/files$/.test(url.pathname)) return json({ files: [], canAttach: true, library: false, editable: true, tracked: true, attachIssues: [ISSUE] });
		if (req.method === "POST" && url.pathname === "/api/reply/act") {
			const b = (await req.json()) as Record<string, unknown>;
			posts.push(b);
			posted();
			return json({ ok: true, item: { ...queue.find(i => i.ref === b.ref), send: { state: "undo", at: NOW, until: Date.now() + 10_000, actions: [] } } });
		}
	},
});
const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { waitFor, ev, run } = on(view);
const nextPost = () => new Promise<void>(r => (posted = r));
const dlgOpen = `!!document.querySelector("dialog[open]:not([data-leaving])")`;
const press = (label: string) => run(`[...document.querySelectorAll("dialog[open]:not([data-leaving]) button")].find(b => b.textContent.trim() === "${label}").click()`);
const enter = () => run(`document.body.focus(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof tqOpen === "function" && RA.loaded`);
await run(`go("monitoring", "replies")`);
await waitFor(`document.querySelector(".rq-fast") && !document.querySelector(".rq-fast").hidden`);

test("the one-card view warns of the attachment check the queue item carries", async () => {
	await run(`document.querySelector(".rq-fast").click()`);
	await waitFor(`TQ.h && document.querySelector(".tq-body .ra-card[data-ref=RATT001] .dr-warn")`);
	expect(await ev(`document.querySelector(".tq-body .ra-card .dr-warn").textContent`)).toBe(`첨부 확인${ISSUE}`);
});

test("Enter asks before it sends: 취소 sends nothing, 그래도 보내기 sends it as it is and moves on", async () => {
	await enter();
	await waitFor(dlgOpen);
	expect(await ev(`document.querySelector("dialog[open]").textContent`)).toContain(ISSUE);
	await press("취소");
	await waitFor(`!document.querySelector("dialog[open]") && !document.querySelector(".tq-body .ra-card .rq-acts [data-k=send]").disabled`);
	expect(posts).toHaveLength(0);
	await enter();
	await waitFor(dlgOpen);
	const p = nextPost();
	await press("그래도 보내기");
	await p;
	expect(posts).toEqual([{ ref: "RATT001", action: "send", asIs: true, hash: "RATT001-v1" }]);
	await waitFor(`document.querySelector(".tr-pos").textContent === "빠른 처리 2 / 2"`);
});

test("a list row warns of it too, and picking its 보내기 asks first and posts it as it is", async () => {
	await run(`document.querySelector(".tr-tog").click()`);
	await waitFor(`document.querySelectorAll(".tq-row").length === 2`);
	expect(await ev(`document.querySelector(".tq-row[data-ref=RATT002] .dr-warn").textContent`)).toBe(`첨부 확인${ISSUE}`);
	await run(`document.querySelector(".tq-row[data-ref=RATT002] [data-k=send]").click()`);
	await waitFor(dlgOpen);
	await press("그래도 보내기");
	await waitFor(`!${dlgOpen} && document.querySelector(".tq-row[data-ref=RATT002] [data-k=send]").getAttribute("aria-pressed") === "true"`);
	const p = nextPost();
	await run(`document.querySelector("[data-k=go-picked]").click()`);
	await p;
	expect(posts.at(-1)).toEqual({ ref: "RATT002", action: "send", asIs: true, hash: "RATT002-v1" });
});
