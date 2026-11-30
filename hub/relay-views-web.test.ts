import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fakeHub, json, on } from "./test-web.ts";

// 홈 / 프로젝트 / 모니터링 / 설정 while a messenger-only computer is the chosen one (web/js/44-relay-views.js), on the real page at 390px. The fake hub
// answers the relay's /status with a snapshot (or none) and the gateway's own routes with data that must never show while that computer is chosen.
const SELF = { name: "맥미니", self: true, online: true };
const WORK = { name: "work", url: "/#chat/relay:jandi:work", self: false, online: true, via: "jandi", key: "work", note: "잔디로 주고받아요" };
const RELAY = "/api/relay/jandi/work";
const OWN = "내 프로젝트";
const OWN_MON = "내 모니터";
// The project's chat tag (hub/relay-snapshot.ts chatTag) and the web target of that project's chat on that computer.
const CHAT = "a1b2c3d4";
const PROJ_T = `relay:jandi:work@${CHAT}`;
const PROJ_API = `${RELAY}%40${CHAT}`;
// A live session's chat tag (the sender tags `lane:<name>` the same way) and the address of that session's chat.
const SESS = "b2c3d4e5";
const SESS_T = `relay:jandi:work@${SESS}`;
const SESS_API = `${RELAY}%40${SESS}`;

const snapshot = () => ({
	at: Date.now() - 120_000,
	projects: [{ key: "dir:~/Code/site", name: "회사 사이트", note: "홈페이지를 고쳐요", live: 2, chat: CHAT }],
	sessions: [{ name: "build-1", title: "빌드 세션", status: "일하는 중", live: true, at: new Date(Date.now() - 300_000).toISOString() }, { name: "old-1", title: "끝난 세션", status: "끝남", live: false }],
	monitors: [{ name: "배포 확인", kind: "web", result: "ok", last: "10분 전", next: "20분 후", summary: "문제 없어요" }],
	todos: { open: 3, items: ["문서 정리", "테스트 추가"] },
	notices: [{ at: "09:10", tone: "ok", title: "배포가 끝났어요" }],
});

let snap: object | null;
let groups: object[];
let statusHits = 0;
let sent: Array<{ path: string; text: string }> = [];
const hub = fakeHub({
	api: async (req, url) => {
		const p = url.pathname;
		if (p === `${PROJ_API}/messages`) return json([{ id: 1, at: Date.now() - 60_000, me: false, text: "회사 사이트 배포 준비했어요" }]);
		if (p === `${SESS_API}/messages`) return json([{ id: 2, at: Date.now() - 60_000, me: false, text: "[done] 빌드가 끝났어요" }]);
		if (p.endsWith("/send") && req.method === "POST") { sent.push({ path: p, text: ((await req.json()) as { text: string }).text }); return json({ ok: true }); }
		if (p === "/api/peers") return json([{ ...SELF, url: hub.origin }, WORK]);
		if (p === `${RELAY}/status`) { statusHits++; return json(snap ? { snapshot: snap, received_at: Date.now() - 60_000 } : { snapshot: null }); }
		if (p === `${RELAY}/messages`) return json([]);
		if (p === "/api/custom") return json({ dir: "~/.dotz/custom", cards: [], routines: [], links: [], projects: [{ key: "dir:~/Code/own", name: OWN, pinned: true, lanes: [], record: { title: OWN, purpose: OWN, updated: "2026-10-25T09:00:00.000Z" } }] });
		if (p === "/api/custom/computers") return json(groups);
		if (p === "/api/monitors") return json({ items: [{ name: OWN_MON, watch: "own", kind: "web", last_run: new Date().toISOString(), last_result: "ok" }] });
		return undefined;
	},
});
const view = await hub.view({ width: 390, height: 844 });
const { waitFor, ev, run } = on(view);
afterAll(() => hub.stop());

beforeEach(() => {
	snap = snapshot();
	sent = [];
	groups = [{ name: "맥미니", self: true, online: true, keys: ["dir:~/Code/own"], remote: [] }];
});
afterEach(() => run("localStorage.clear()"));

async function open(hash = "") {
	await view.navigate("about:blank");
	await view.navigate(`${hub.origin}/${hash}`);
}
const pickRow = async (name: string) => {
	await run(`prOpen();`);
	await waitFor(`document.querySelectorAll(".pr-sheet .pr-row").length >= 2`);
	await run(`[...document.querySelectorAll(".pr-sheet .pr-row")].find(b => b.querySelector(".pr-t")?.textContent === ${JSON.stringify(name)}).click();`);
};
const relayOpen = async () => {
	await open();
	await waitFor(`PR.list.length === 2`);
	await pickRow("work");
	await waitFor(`target === "relay:jandi:work" && current === "chat"`);
};
const show = async (name: string) => {
	await run(`go(${JSON.stringify(name)})`);
	await waitFor(`current === ${JSON.stringify(name)} && document.querySelector("#v-${name} > .rv") && (${JSON.stringify(name)} === "settings" || RV.by[target]?.loaded)`);
	return ev<string>(`document.querySelector("#v-${name} > .rv").textContent`);
};
// This computer's own markup of the screen stays in place but must not be drawn under the snapshot.
const ownHidden = (name: string) => ev<boolean>(`[...document.querySelectorAll("#v-${name} > :not(.rv)")].every(n => getComputedStyle(n).display === "none") && getComputedStyle(document.querySelector("#v-${name} > .rv")).display !== "none"`);
// That project's chat is open: its own lines, its name as the title, the computer still the chosen one, no dialog over it.
const inProjectChat = `current === "chat" && target === ${JSON.stringify(PROJ_T)} && RELAY.cur === "relay:jandi:work" && !document.querySelector("dialog[open]") && tl.textContent.includes("배포 준비했어요")`;
const buttons = (name: string) => ev<string[]>(`[...document.querySelectorAll("#v-${name} > .rv button")].map(b => b.dataset.k)`);

describe("a relayed computer chosen, read-only screens", () => {
	test("the screens that read the snapshot again (채팅 and the four drawn from it) are named by the relay column of the SCREENS table", async () => {
		const want = ["chat", "home", "monitoring", "projects", "settings"];
		await open();
		await waitFor(`typeof SCREENS === "object" && RELAY_VIEWS.size > 0`);
		expect((await ev<string[]>(`Object.keys(SCREENS).filter(id => SCREENS[id].relay).sort()`))).toEqual(want);
		expect((await ev<string[]>(`[...RELAY_VIEWS].sort()`))).toEqual(want);
		expect((await ev<string[]>(`Object.keys(rvDraw()).sort()`))).toEqual(want);   // the redraw map is behaviour, kept in step with the column
	});
	test("홈 keeps the relay target and draws the snapshot: sessions, to-dos, notices, how old it is", async () => {
		await relayOpen();
		const text = await show("home");
		expect(await ev(`target`)).toBe("relay:jandi:work");
		for (const s of ["마지막 갱신", "빌드 세션", "문서 정리", "배포가 끝났어요", "읽기 전용이에요"]) expect(text).toContain(s);
		expect(await ev(`document.querySelector("#brand-name").textContent`)).toBe("work");
		expect(await buttons("home")).toEqual(["relay-chat"]);
		expect(await ownHidden("home")).toBe(true);
	});

	test("프로젝트 lists its projects, not this computer's, without create or edit controls", async () => {
		await relayOpen();
		const text = await show("projects");
		expect(await ev(`target`)).toBe("relay:jandi:work");
		expect(text).toContain("회사 사이트");
		expect(text).toContain("홈페이지를 고쳐요");
		expect(text).not.toContain(OWN);
		expect(await ev<string[]>(`[...document.querySelectorAll("#v-projects > .rv button:not(.pl-row)")].map(b => b.dataset.k)`)).toEqual(["relay-chat"]);   // its rows open a project, read-only
	});

	test("a tap on one of its projects goes straight into that project's chat, and what is written there goes to that project", async () => {
		await relayOpen();
		await show("projects");
		await run(`document.querySelector('#v-projects > .rv .pl-row[data-key="dir:~/Code/site"]').click()`);
		await waitFor(inProjectChat);
		expect(await ev(`targetName(target)`)).toBe("회사 사이트");
		await run(`window.__sent = false; relaySend("보고서 정리해 줘").then(() => { window.__sent = true; })`);
		await waitFor(`window.__sent`);
		expect(sent).toEqual([{ path: `${PROJ_API}/send`, text: "보고서 정리해 줘" }]);
	});

	test("a project whose computer cannot take a line for it yet (no chat tag in an older snapshot) opens that computer's chat", async () => {
		snap = { ...snapshot(), projects: [{ key: "dir:~/Code/site", name: "회사 사이트" }] };
		await relayOpen();
		await show("projects");
		await run(`document.querySelector('#v-projects > .rv .pl-row[data-key="dir:~/Code/site"]').click()`);
		await waitFor(`current === "chat" && target === "relay:jandi:work" && !document.querySelector("dialog[open]")`);
	});

	test("모니터링 lists its monitors, not this computer's, without run or pause buttons", async () => {
		await relayOpen();
		const text = await show("monitoring");
		expect(await ev(`target`)).toBe("relay:jandi:work");
		expect(text).toContain("배포 확인");
		expect(text).toContain("문제 없어요");
		expect(text).not.toContain(OWN_MON);
		expect(await buttons("monitoring")).toEqual(["relay-chat"]);
		expect(await ownHidden("monitoring")).toBe(true);
	});

	test("설정 gives way to a note, with the way back to this computer's settings", async () => {
		await relayOpen();
		const text = await show("settings");
		expect(text).toContain("채팅으로 요청해요");
		expect(await buttons("settings")).toEqual(["relay-chat", "relay-leave"]);
	});

	test("picking this computer again brings its own data back", async () => {
		await relayOpen();
		await show("home");
		await pickRow("맥미니");
		await waitFor(`target === "main" && !RELAY.cur`);
		await run(`go("projects")`);
		await waitFor(`document.querySelector("#v-projects .pl-row")`);
		expect(await ev<string>(`document.querySelector("#v-projects").textContent`)).toContain(OWN);
		expect(await ev(`!!document.querySelector(".rv")`)).toBe(false);
		await run(`go("home")`);
		await waitFor(`current === "home" && !document.querySelector("#v-home.rv-on")`);
	});

	test("a computer that has not sent its status yet shows how to turn it on", async () => {
		snap = null;
		await relayOpen();
		const text = await show("home");
		expect(text).toContain("아직 상태를 보내지 않았어요");
		expect(text).toContain("이 컴퓨터 상태를 잔디로 보내기");
		expect(text).not.toContain("마지막 갱신");
	});

	test("a relay computer's project in the 프로젝트 list opens that project's chat on it", async () => {
		groups = [
			{ name: "맥미니", self: true, online: true, keys: ["dir:~/Code/own"], remote: [] },
			{ name: "work", self: false, online: true, relay: "relay:jandi:work", status_at: Date.now() - 60_000, keys: [], remote: [{ key: "dir:~/Code/site", name: "회사 사이트", note: "홈페이지를 고쳐요" }] },
		];
		await open();
		await waitFor(`typeof S !== "undefined" && S`);
		await run(`go("projects")`);
		await waitFor(`document.querySelector("#pl-list .pl-pc")`);
		await waitFor(`[...document.querySelectorAll("#pl-list .pl-row .pl-n")].some(n => n.textContent === "회사 사이트")`);
		await run(`[...document.querySelectorAll("#pl-list .pl-row")].find(r => r.querySelector(".pl-n")?.textContent === "회사 사이트").click()`);
		await waitFor(inProjectChat);   // the project tapped is the one that opens, not the computer's own chat or its list
	});
});

// The chat list (the side list at 1280px, the 채팅 list at 390px) while that computer is chosen: its conversations from its snapshot, never this computer's.
describe("a relayed computer chosen, the chat list", () => {
	test("on 채팅 the poll tick asks that computer's status again", async () => {
		await relayOpen();
		await waitFor(`RV.by[target]?.loaded && !RV.by[target].flight`);
		const before = statusHits;
		expect(await ev<boolean>(`(rvTick(), !!RV.by[target].flight)`)).toBe(true);
		await waitFor(`!RV.by[target].flight`);
		expect(statusHits).toBe(before + 1);
	});

	const listText = () => ev<string>(`document.querySelector("#chat-convo").textContent`);
	const ownRows = () => ev<string[]>(`[...document.querySelectorAll("#chat-convo .cv-row")].map(r => r.dataset.t).filter(t => t && !t.startsWith("relay:"))`);
	const atWidth = async (width: number, height: number, fn: () => Promise<void>) => {
		await view.resize(width, height);
		try { await fn(); } finally { await view.resize(390, 844); }
	};

	test("at 1280px the side list beside its chat is that computer's: its chat, its live sessions and its projects", async () => {
		await atWidth(1280, 800, async () => {
			await relayOpen();
			await waitFor(`RV.by[target]?.loaded && document.querySelector("#chat-convo").textContent.includes("빌드 세션")`);
			const text = await listText();
			for (const s of ["work", "빌드 세션", "회사 사이트"]) expect(text).toContain(s);
			expect(text).not.toContain("끝난 세션");
			expect(await ownRows()).toEqual([]);
			expect(await ev(`document.querySelector('#chat-convo .cv-row[data-t="relay:jandi:work"]').classList.contains("on")`)).toBe(true);
		});
	});

	test("at 390px the 채팅 list keeps the chosen computer and lists its conversations; a tap on its chat goes back into it", async () => {
		await relayOpen();
		await run(`go("chat", "list")`);
		await waitFor(`chatList && RV.by["relay:jandi:work"]?.loaded && document.querySelector("#chat-convo").textContent.includes("빌드 세션")`);
		expect(await ev(`RELAY.cur`)).toBe("relay:jandi:work");
		expect(await ownRows()).toEqual([]);
		expect(await listText()).toContain("회사 사이트");
		await run(`document.querySelector('#chat-convo .cv-row[data-k="rv:p:dir:~/Code/site"]').click()`);
		await waitFor(`!chatList && ${inProjectChat}`);   // its project row opens that project's chat
		await run(`go("chat", "list")`);
		await waitFor(`chatList && document.querySelector('#chat-convo .cv-row[data-t="relay:jandi:work"]')`);
		await run(`document.querySelector('#chat-convo .cv-row[data-t="relay:jandi:work"]').click()`);
		await waitFor(`!chatList && current === "chat" && target === "relay:jandi:work"`);
	});

	test("a live session in 진행 중 opens that session's chat, and what is written there goes to that session; one without a chat tag opens its 홈", async () => {
		const live = { name: "build-1", title: "빌드 세션", status: "일하는 중", live: true };
		snap = { ...snapshot(), sessions: [{ ...live, chat: SESS }] };
		await relayOpen();
		await run(`go("chat", "list")`);
		const row = `document.querySelector('#chat-convo .cv-row[data-k="rv:s:build-1"]')`;
		await waitFor(`chatList && RV.by["relay:jandi:work"]?.loaded && !!${row}`);
		expect(await ev(`${row}.dataset.t`)).toBe(SESS_T);
		await run(`${row}.click()`);
		await waitFor(`!chatList && current === "chat" && target === ${JSON.stringify(SESS_T)} && RELAY.cur === "relay:jandi:work" && tl.textContent.includes("빌드가 끝났어요")`);
		expect(await ev(`targetName(target)`)).toBe("빌드 세션");
		await run(`window.__sent = false; relaySend("테스트도 돌려 줘").then(() => { window.__sent = true; })`);
		await waitFor(`window.__sent`);
		expect(sent).toEqual([{ path: `${SESS_API}/send`, text: "테스트도 돌려 줘" }]);

		snap = { ...snapshot(), sessions: [live] };   // an older sender: no tag, so the row shows that computer's 홈
		await relayOpen();
		await run(`go("chat", "list")`);
		await waitFor(`chatList && RV.by["relay:jandi:work"]?.loaded && !!${row}`);
		await run(`${row}.click()`);
		await waitFor(`current === "home" && document.querySelector("#v-home > .rv")`);
	});

	test("at 1280px its project's row splits beside its chat, the way any conversation row does", async () => {
		await atWidth(1280, 800, async () => {
			await relayOpen();
			const row = `document.querySelector('#chat-convo .cv-row[data-k="rv:p:dir:~/Code/site"]')`;
			await waitFor(`!!${row}`);
			// the drop a drag of that row onto the right edge of the open chat makes (43-panes-drag.js)
			await run(`paneDrop(paneDragItem(${row}), { id: "", side: "right" })`);
			expect(await ev<string[]>(`paneList().map(p => p.t)`)).toEqual(["relay:jandi:work", PROJ_T]);
			await waitFor(`PNV.el && !PNV.el.hidden && PNV.el.querySelectorAll(".pane").length === 2 && ${inProjectChat}`);
		});
	});

	test("before its snapshot arrives the list says so in plain words, and still shows none of this computer's conversations", async () => {
		snap = null;
		await relayOpen();
		await run(`go("chat", "list")`);
		// The 불러오는 중 row is an empty-state card too, and the list repaints after the load settles: wait for the settled words themselves.
		await waitFor(`chatList && RV.by["relay:jandi:work"]?.loaded && (document.querySelector("#chat-convo .empty")?.textContent || "").includes("work 대화는 아직 받지 못했어요")`);
		expect(await listText()).toContain("work 대화는 아직 받지 못했어요");
		expect(await ownRows()).toEqual([]);
	});

	test("picking this computer again brings its own chat list back", async () => {
		await relayOpen();
		await pickRow("맥미니");
		await waitFor(`target === "main" && !RELAY.cur`);
		await run(`go("chat", "list")`);
		await waitFor(`chatList && document.querySelector('#chat-convo .cv-row[data-t="main"]')`);
		expect(await ev(`!!document.querySelector('#chat-convo .cv-row[data-t^="relay:"]')`)).toBe(false);
	});
});
