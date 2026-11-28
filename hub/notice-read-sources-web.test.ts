import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { conversationList } from "./conversations.ts";
import { emit } from "./events.ts";
import { listNotices, readNoticesByOwner, resetNoticesForTest, unreadCount } from "./notices.ts";
import { fakeHub, idleState, json, on, type View } from "./test-web.ts";

const hub = fakeHub({
	state: () => idleState({ notices_unread: unreadCount() }),
	api: async (req, url) => {
		const p = url.pathname;
		if (p === "/api/history") return json({ target: url.searchParams.get("target"), events: [] });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return json({ items: conversationList() });
		if (p === "/api/notices" && req.method === "GET") return json(listNotices(300, true));
	},
});
let view!: View;
const waitFor = (expr: string, ms?: number) => on(view).waitFor(expr, ms);
const ev = <T = unknown>(expr: string) => on(view).ev<T>(expr);
afterAll(() => {
	hub.stop();
	resetNoticesForTest();
});
afterEach(() => hub.release());
beforeEach(async () => {
	resetNoticesForTest();
	emit("outbox", { ts: new Date(Date.now() + 60_000).toISOString(), kind: "out", source: "orchestrator", target: "web", text: "[done] 다른 기기에서 읽을 답이에요" });
	view = await hub.view({ width: 390, height: 844 });
	await view.navigate(`${hub.origin}/#home`);
	await waitFor(`typeof paintBell === "function" && S && NT.loaded && NT.items.some(n => n.key === "msg:main" && !n.read)`);
}, 20_000);

const BADGES = `({ chat: document.querySelector("#nav-att").hidden ? "" : document.querySelector("#nav-att").textContent, bell: document.querySelector("#bell-n").hidden ? "" : document.querySelector("#bell-n").textContent, title: document.title.startsWith("("), app: window.__app })`;

test("a main answer read in the bell on another device clears the 채팅 badge, the page title, the bell and the app icon badge here", async () => {
	await on(view).run(`window.__app = "untouched"; navigator.setAppBadge = n => { window.__app = n; return Promise.resolve(); }; navigator.clearAppBadge = () => { window.__app = 0; return Promise.resolve(); }; paintBell()`);
	await waitFor(`!document.querySelector("#nav-att").hidden`);
	expect(await ev(BADGES)).toEqual({ chat: "1", bell: "1", title: true, app: 1 });
	readNoticesByOwner({ ids: [listNotices(300).items.find(n => n.key === "msg:main")!.id] });
	await waitFor(`document.querySelector("#nav-att").hidden && document.querySelector("#bell-n").hidden`);
	expect(await ev(BADGES)).toEqual({ chat: "", bell: "", title: false, app: 0 });
});
