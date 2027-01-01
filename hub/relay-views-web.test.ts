import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fakeHub, json, on } from "./test-web.ts";

// 홈 / 프로젝트 / 모니터링 while a messenger-only computer is the chosen one (web/js/44-relay-views.js), on the real page at 390px. The fake hub
// answers the relay's /status with a snapshot (or none) and the gateway's own routes with data that must never show while that computer is chosen.
const SELF = { name: "맥미니", self: true, online: true };
const WORK = { name: "work", url: "/#chat/relay:jandi:work", self: false, online: true, via: "jandi", key: "work", note: "잔디로 주고받아요" };
const LAB = { name: "lab", url: "/#chat/relay:jandi:lab", self: false, online: true, via: "jandi", key: "lab", note: "잔디로 주고받아요" };
const RELAY = "/api/relay/jandi/work";
const LAB_RELAY = "/api/relay/jandi/lab";
const OWN = "내 프로젝트";
const OWN_MON = "내 모니터";
// The project's chat tag (hub/relay-snapshot.ts chatTag) and the web target of that project's chat on that computer.
const CHAT = "a1b2c3d4";
const PROJ_T = `relay:jandi:work@${CHAT}`;
const PROJ_API = `${RELAY}%40${CHAT}`;
const SESS = "b2c3d4e5";
const SESS_T = `relay:jandi:work@${SESS}`;
const SESS_API = `${RELAY}%40${SESS}`;
const TX_PIN = "고정하기";
const PTAG = "c3d4e5f6";
const PTAG_T = `relay:jandi:work@${PTAG}`;
const PTAG_API = `${RELAY}%40${PTAG}`;

const snapshot = () => ({
	at: Date.now() - 120_000,
	projects: [{ key: "dir:~/Code/site", name: "회사 사이트", note: "홈페이지를 고쳐요", live: 2, chat: CHAT }],
	sessions: [{ name: "build-1", title: "빌드 세션", status: "일하는 중", live: true, at: new Date(Date.now() - 300_000).toISOString() }, { name: "old-1", title: "끝난 세션", status: "끝남", live: false }],
	monitors: [{ name: "배포 확인", kind: "web", result: "ok", last: "10분 전", next: "20분 후", summary: "문제 없어요" }],
	todos: { open: 3, items: ["문서 정리", "테스트 추가"] },
	notices: [{ at: "09:10", tone: "ok", title: "배포가 끝났어요" }],
	detail: true,
});
// What that computer answers about the project (hub/relay-project.ts), as GET .../project serves it.
const iso = (ago: number) => new Date(Date.now() - ago).toISOString();
const projectDetail = () => ({
	v: 1, at: Date.now() - 60_000, name: "회사 사이트", purpose: "홈페이지를 고쳐요", state: "ask", summary: "메인 페이지 개편 중", next: ["배너 교체"], blocked: ["디자인 시안 대기"],
	sessions: [{ name: "build-1", title: "빌드 세션", status: "working", live: true, waiting: true, ask: "배포할까요?", line: "빌드 중" }, { name: "old-1", title: "끝난 세션", status: "idle", live: false, line: "정리 끝", tone: "done", at: iso(3_600_000) }],
	reports: [{ lane: "old-1", at: iso(3_600_000), tone: "done", title: "정리 끝" }],
	threads: [{ name: "배포 논의" }],
});

let snap: object | null;
let groups: object[];
let statusHits = 0;
let sent: Array<{ path: string; text: string }> = [];
let detail: Record<string, unknown> | null;
let asks: unknown[] = [];
let made: unknown[] = [];
let askedAt = 0;
let waiting = false;   // the hub's word that the last request has no newer answer yet
let askError = "";
let relayLive: Record<string, Record<string, unknown> | undefined> = {};
let relayNotices: Record<string, Record<string, unknown> | undefined> = {};
let relayActs: Array<{ pc: string; body: Record<string, unknown> }> = [];
let relayActWaiters: Array<() => void> = [];
let relayActSeq = 0;
let localNoticesGate: Promise<void> | null = null;
let localNoticesItems: unknown[] = [];
const hub = fakeHub({
	api: async (req, url) => {
		const p = url.pathname;
		if (p === "/api/notices" && localNoticesGate) {
			await localNoticesGate;
			return json({ items: localNoticesItems, unread: localNoticesItems.filter((x: any) => !x.read).length });
		}
		if ((p === `${RELAY}/act` || p === `${LAB_RELAY}/act`) && req.method === "POST") {
			const pc = p === `${RELAY}/act` ? "work" : "lab";
			const body = (await req.json()) as Record<string, unknown>;
			const id = (++relayActSeq).toString(16).padStart(8, "0");
			relayActs.push({ pc, body });
			for (const w of relayActWaiters.splice(0)) w();
			const cur = (relayLive[pc] || { v: 1, at: Date.now(), runs: [], cards: [], plans: [], done: [] }) as { done?: unknown[] };
			relayLive[pc] = { ...cur, at: Date.now(), done: [...(cur.done || []), { re: id }] };
			return json({ sent: true, id });
		}
		if (p === `${RELAY}/project` && req.method === "POST") { made.push(await req.json()); return json({ sent: true }); }
		if (p === `${PROJ_API}/project` && req.method === "POST") { if (askError) return json({ error: askError }, 409); asks.push(await req.json()); askedAt = Date.now(); return json({ sent: true }); }
		if (p === `${PTAG_API}/project` && req.method === "POST") { asks.push({ tag: PTAG, ...(await req.json()) }); askedAt = Date.now(); return json({ sent: true }); }
		if (p === `${PROJ_API}/project` || p === `${PTAG_API}/project`) return json({ detail, ...(detail ? { received_at: Date.now() - 1000 } : {}), ...(askedAt ? { asked_at: askedAt } : {}), ...(waiting ? { waiting } : {}), supported: !!(snap && (snap as { detail?: boolean }).detail) });
		if (p === `${PROJ_API}/messages`) return json([{ id: 1, at: Date.now() - 60_000, me: false, text: "회사 사이트 배포 준비했어요" }]);
		if (p === `${SESS_API}/messages`) return json([{ id: 2, at: Date.now() - 60_000, me: false, text: "[done] 빌드가 끝났어요" }]);
		if (p.endsWith("/send") && req.method === "POST") { sent.push({ path: p, text: ((await req.json()) as { text: string }).text }); return json({ ok: true }); }
		if (p === "/api/peers") return json([{ ...SELF, url: hub.origin }, WORK, ...(relayNotices.lab ? [LAB] : [])]);
		if (p === `${RELAY}/status`) { statusHits++; return json(snap ? { snapshot: snap, received_at: Date.now() - 60_000, ...(relayLive.work ? { live: relayLive.work, live_at: Date.now() } : {}), ...(relayNotices.work ? { notices: relayNotices.work } : {}) } : { snapshot: null }); }
		if (p === `${LAB_RELAY}/status`) return json({ snapshot: snap, received_at: Date.now() - 60_000, ...(relayLive.lab ? { live: relayLive.lab, live_at: Date.now() } : {}), ...(relayNotices.lab ? { notices: relayNotices.lab } : {}) });
		if (p === `${RELAY}/messages` || p === `${LAB_RELAY}/messages`) return json([]);
		if (p === "/api/custom") return json({ dir: "~/.dotz/custom", cards: [], routines: [], links: [], projects: [{ key: "dir:~/Code/own", name: OWN, pinned: true, lanes: [], record: { title: OWN, purpose: OWN, updated: "2026-10-25T09:00:00.000Z" } }] });
		if (p === "/api/custom/computers") return json(groups);
		if (p === "/api/monitors") return json({ items: [{ name: OWN_MON, watch: "own", kind: "web", last_run: new Date().toISOString(), last_result: "ok" }] });
		if (p === "/api/accounts") return json({ accounts: [{ name: "local-secret-acct", label: "로컬 계정" }] });
		if (p === "/api/providers") return json({ providers: [{ id: "local-prov", name: "로컬 제공사" }] });
		return undefined;
	},
});
const view = await hub.view({ width: 390, height: 844 });
const { waitFor, ev, run } = on(view);
afterAll(() => hub.stop());

beforeEach(() => {
	snap = snapshot();
	detail = projectDetail();
	asks = [];
	made = [];
	askedAt = 0;
	waiting = false;
	askError = "";
	relayLive = {};
	relayNotices = {};
	relayActs = [];
	relayActWaiters = [];
	relayActSeq = 0;
	localNoticesGate = null;
	localNoticesItems = [];
	sent = [];
	groups = [{ name: "맥미니", self: true, online: true, keys: ["dir:~/Code/own"], remote: [] }];
});
afterEach(() => run("localStorage.clear(); sessionStorage.clear()"));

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
	const box = name === "projects" ? "#v-projects" : `#v-${name} > .rv`;
	await waitFor(`current === ${JSON.stringify(name)} && document.querySelector(${JSON.stringify(box)}) && RV.by[target]?.loaded`);
	return ev<string>(`document.querySelector(${JSON.stringify(box)}).textContent`);
};
// A row of 프로젝트 by its name: the list is this app's own, whichever computer it is of.
const rowOf = (name: string) => `[...document.querySelectorAll("#pl-list .pl-row")].find(r => r.querySelector(".pl-n").textContent === ${JSON.stringify(name)})`;
// This computer's own markup of the screen stays in place but must not be drawn under the snapshot.
const ownHidden = (name: string) => ev<boolean>(`[...document.querySelectorAll("#v-${name} > :not(.rv)")].every(n => getComputedStyle(n).display === "none") && getComputedStyle(document.querySelector("#v-${name} > .rv")).display !== "none"`);
// That project's chat is open: its own lines, its name as the title, the computer still the chosen one, no dialog over it.
const inProjectChat = `current === "chat" && target === ${JSON.stringify(PROJ_T)} && RELAY.cur === "relay:jandi:work" && !document.querySelector("dialog[open]") && tl.textContent.includes("배포 준비했어요")`;
// That project's screen is open, the line `s` drawn on it, no dialog over it.
const onScreen = (s: string) => `current === "project" && PM.key === ${JSON.stringify(PROJ_T)} && !document.querySelector("dialog[open]") && document.querySelector("#v-project").textContent.includes(${JSON.stringify(s)})`;
const buttons = (name: string) => ev<string[]>(`[...document.querySelectorAll("#v-${name} > .rv button")].map(b => b.dataset.k)`);

// A computer whose snapshot says it makes, hides and deletes its projects on request (hub/relay-snapshot.ts manage): its 프로젝트 and project screen
// offer what this computer's own do, and each goes to that computer over the room.
describe("a relayed computer that takes project changes", () => {
	const still = () => ({ ...projectDetail(), channel: true, sessions: projectDetail().sessions.map(s => ({ ...s, live: false, waiting: undefined })) });
	beforeEach(() => {
		snap = { ...snapshot(), manage: true };
		detail = still();
	});
	const menu = async () => {
		await run(`document.querySelector("#v-project .pmv-more").click()`);
		await waitFor(`document.querySelector(".menu .mi")`);
		return ev<string[]>(`[...document.querySelectorAll(".menu .mi")].map(m => m.textContent.trim())`);
	};
	const pick = (label: string) => run(`[...document.querySelectorAll(".menu .mi")].find(m => m.textContent.trim() === ${JSON.stringify(label)}).click()`);

	test("the chat list offers 새 프로젝트 where this computer's own does, and the name and purpose typed go to that computer as a create on its own key", async () => {
		await relayOpen();
		await run(`go("chat", "list")`);
		await waitFor(`chatList && document.querySelector('#chat-convo [data-k="new-project"]')`);
		await run(`document.querySelector('#chat-convo [data-k="new-project"]').click()`);
		await waitFor(`document.querySelector("[data-np=name]")`);
		expect(await ev(`!!document.querySelector(".np .sel, .np select")`)).toBe(false);   // no model of this computer's to pick for that one
		await run(`(() => { document.querySelector("[data-np=name]").value = "프로젝트A"; document.querySelector("[data-np=purpose]").value = "정리"; document.querySelector("dialog[open] .dact .btn.pri").click(); })()`);
		await waitFor(`!document.querySelector("dialog[open]")`);
		expect(made).toEqual([{ op: "create", title: "프로젝트A", purpose: "정리" }]);
		expect(asks.filter(a => (a as { op: string }).op !== "get")).toEqual([]);
		expect(await ev(`target`)).toBe("relay:jandi:work");
	});

	test("its project's menu offers 삭제; the sheet says it is deleted on that computer, and 삭제 sends the delete there", async () => {
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("메인 페이지 개편 중"));
		expect(await ev(`[...document.querySelector("#v-project").childNodes].some(n => n.nodeType === 3 && n.textContent === "null")`)).toBe(false);   // nothing left over where this computer's structure entry would go
		expect(await menu()).toEqual([TX_PIN, "프로젝트 수정", "프로젝트 삭제"]);
		await pick("프로젝트 삭제");
		await waitFor(`document.querySelector(".pmd [data-k=delete], .pmd-ft [data-k=delete]")`);
		expect(await ev<string>(`document.querySelector(".pmd").textContent`)).toContain("work에서");
		await run(`document.querySelector("[data-k=drop-archive]").closest(".li").click(); document.querySelector(".pmd-ft [data-k=delete]").click()`);
		await waitFor(`current === "projects"`);
		expect(asks).toContainEqual({ op: "delete", archive: false });
	});

	test("with a live session there the delete sheet holds 삭제, as this computer's own does", async () => {
		detail = { ...projectDetail(), channel: true };
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("메인 페이지 개편 중"));
		expect(await menu()).toEqual([TX_PIN, "프로젝트 수정", "프로젝트 삭제"]);
		await pick("프로젝트 삭제");
		await waitFor(`document.querySelector(".pmd-ft [data-k=delete]")`);
		expect(await ev(`document.querySelector(".pmd-ft [data-k=delete]").disabled`)).toBe(true);
		expect(await ev<string>(`document.querySelector(".pmd").textContent`)).toContain("빌드 세션");
	});

	test("a project without a work channel there offers 목록에서 숨기기 instead, which sends a hide there", async () => {
		detail = { ...still(), channel: undefined };
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("메인 페이지 개편 중"));
		expect(await menu()).toEqual([TX_PIN, "프로젝트 수정", "목록에서 숨기기"]);
		await pick("목록에서 숨기기");
		await waitFor(`current === "projects"`);
		expect(asks).toContainEqual({ op: "set", field: "hidden", value: true });
	});
});

describe("a relayed computer chosen, read-only screens", () => {
	test("the screens that read the snapshot again (채팅, the four tabs and the settings pages it has data for) are named by the relay column of the SCREENS table", async () => {
		const want = ["chat", "display", "home", "monitoring", "notices", "notifications", "projects", "settings", "update"];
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

	test("프로젝트 lists its projects, not this computer's, in this app's own list: its search and filters, no note and no button of its own", async () => {
		await relayOpen();
		const text = await show("projects");
		expect(await ev(`target`)).toBe("relay:jandi:work");
		expect(text).toContain("회사 사이트");
		expect(text).toContain("홈페이지를 고쳐요");
		expect(text).not.toContain(OWN);
		expect(await ev(`!!document.querySelector("#pl-q") && document.querySelectorAll("#pl-chips [data-view]").length === 3 && !document.querySelector("#v-projects .rv, #v-projects .rv-foot")`)).toBe(true);
	});

	test("a tap on one of its projects opens the same project screen, marked with that computer, drawn from what that computer answers", async () => {
		await relayOpen();
		await show("projects");
		await run(`${rowOf("회사 사이트")}.click()`);
		await waitFor(onScreen("메인 페이지 개편 중"));
		const text = await ev<string>(`document.querySelector("#v-project").textContent`);
		for (const s of ["회사 사이트", "홈페이지를 고쳐요", "배너 교체", "디자인 시안 대기", "빌드 세션", "배포할까요?", "정리 끝", "배포 논의"]) expect(text).toContain(s);
		expect(await ev(`document.querySelector("#v-project [data-k=pc]").textContent`)).toBe("work");
		expect(asks).toEqual([{ op: "get" }]);
		await run(`document.querySelector("#v-project .pmv-more").click()`);
		await waitFor(`document.querySelector(".menu .mi")`);
		expect(await ev<string[]>(`[...document.querySelectorAll(".menu .mi")].map(m => m.textContent.trim())`)).toEqual([TX_PIN, "프로젝트 수정"]);   // no delete: that computer's project is deleted there
		await run(`closeMenu()`);
		await waitFor(`!document.querySelector(".menu .mi")`);
		await run(`document.querySelector("#v-project [data-k=chat]").click()`);
		await waitFor(inProjectChat);
		await run(`window.__sent = false; relaySend("보고서 정리해 줘").then(() => { window.__sent = true; })`);
		await waitFor(`window.__sent`);
		expect(sent).toEqual([{ path: `${PROJ_API}/send`, text: "보고서 정리해 줘" }]);
	});

	test("while the screen is open it asks again only a few minutes apart, and its session rows open that project's chat, not a session of this computer", async () => {
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("빌드 세션"));
		const settled = `!latestOut("project:${PROJ_T}") && !RVP.out[${JSON.stringify(PROJ_T)}]`;
		await waitFor(settled);
		await run(`pmLoad()`);
		await waitFor(settled);
		expect(asks).toHaveLength(1);
		await run(`RVP.asked[${JSON.stringify(PROJ_T)}] -= RVP_ASK_MS + 1; pmLoad()`);
		await waitFor(`Date.now() - RVP.asked[${JSON.stringify(PROJ_T)}] < RVP_ASK_MS`);
		await waitFor(settled);
		expect(asks).toHaveLength(2);
		await run(`[...document.querySelectorAll("#v-project .li.tap")].find(b => b.textContent.includes("빌드 세션")).click()`);
		await waitFor(inProjectChat);
	});

	test("a name typed on the screen goes to that computer as a write, and the screen shows what it answers", async () => {
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("메인 페이지 개편 중"));
		await run(`document.querySelector("#v-project .pmv-title").click()`);
		await waitFor(`document.querySelector("#v-project .pmv-ed input")`);
		detail = { ...projectDetail(), name: "새 사이트" };
		await run(`(() => { const f = document.querySelector("#v-project .pmv-ed input"); f.value = "새 사이트"; [...document.querySelectorAll("#v-project .pmv-acts .btn")].at(-1).click(); })()`);
		await waitFor(`document.querySelector("#v-project .pmv-title")?.textContent === "새 사이트"`);
		expect(asks).toContainEqual({ op: "set", field: "title", value: "새 사이트" });
	});

	test("고정 in its menu pins it on that computer, and the menu then offers to unpin", async () => {
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("메인 페이지 개편 중"));
		detail = { ...projectDetail(), pinned: true };
		await run(`document.querySelector("#v-project .pmv-more").click()`);
		await waitFor(`document.querySelector(".menu .mi")`);
		await run(`[...document.querySelectorAll(".menu .mi")].find(m => m.textContent.trim() === ${JSON.stringify(TX_PIN)}).click()`);
		await waitFor(`PM.D && PM.D.record && PM.D.record.pinned === true`);
		expect(asks).toContainEqual({ op: "set", field: "pinned", value: true });
		await run(`document.querySelector("#v-project .pmv-more").click()`);
		await waitFor(`document.querySelector(".menu .mi")`);
		expect(await ev<string>(`document.querySelector(".menu .mi").textContent.trim()`)).toBe("고정 풀기");
	});

	test("its next steps are edited on the 지금 상황 page, one per line, and go to that computer as one write", async () => {
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("메인 페이지 개편 중"));
		await run(`pmSheet("info")`);
		await waitFor(`document.querySelector(".pdv .pmv-next")`);
		await run(`document.querySelector(".pdv .pmv-next").click()`);
		await waitFor(`document.querySelector(".pdv .pmv-ed textarea")`);
		expect(await ev(`document.querySelector(".pdv .pmv-ed textarea").value`)).toBe("배너 교체");
		detail = { ...projectDetail(), next: ["배너 교체", "문구 고치기"] };
		await run(`(() => { const f = document.querySelector(".pdv .pmv-ed textarea"); f.value = "배너 교체\\n\\n 문구 고치기 "; [...document.querySelectorAll(".pdv .pmv-acts .btn")].at(-1).click(); })()`);
		await waitFor(`document.querySelector(".pdv .pmv-next")?.textContent.includes("문구 고치기")`);
		expect(asks).toContainEqual({ op: "set", field: "next", value: ["배너 교체", "문구 고치기"] });
	});

	test("a write not answered yet says it was sent, and says so plainly when no answer comes", async () => {
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("메인 페이지 개편 중"));
		waiting = true;
		await run(`document.querySelector("#v-project .pmv-title").click()`);
		await waitFor(`document.querySelector("#v-project .pmv-ed input")`);
		await run(`(() => { document.querySelector("#v-project .pmv-ed input").value = "새 사이트"; [...document.querySelectorAll("#v-project .pmv-acts .btn")].at(-1).click(); })()`);
		await waitFor(`document.querySelector("#v-project").textContent.includes(TX("relay.write_sent", { pc: "work" }))`);
		askedAt = 1;   // long ago on the page's clock too
		await run("pmLoad()");
		await waitFor(`document.querySelector("#v-project").textContent.includes(TX("relay.write_silent", { pc: "work" }))`);
		askError = "그 컴퓨터가 마지막으로 보낸 목록에 없는 프로젝트예요";
		await run(`document.querySelector("#v-project .empty .btn").click()`);
		await waitFor(`document.querySelector("#v-project").textContent.includes("목록에 없는 프로젝트예요")`);
	});

	test("a project without a work channel there does not offer next steps it cannot take", async () => {
		snap = { ...snapshot(), manage: true };
		detail = { ...projectDetail(), channel: true };
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("메인 페이지 개편 중"));
		expect(await ev("pmCanNext()")).toBe(true);
		detail = projectDetail();
		await run("pmLoad()");
		await waitFor("!PM.D.relay.channel");
		expect(await ev("pmCanNext()")).toBe(false);
	});

	test("a write that computer refused shows its reason", async () => {
		detail = { ...projectDetail(), error: "이름은 40자까지 쓸 수 있어요" };
		await relayOpen();
		await run(`go("project", ${JSON.stringify(PROJ_T)})`);
		await waitFor(onScreen("이름은 40자까지 쓸 수 있어요"));
	});

	test("a computer whose dotz does not answer yet says it needs a newer version, asks nothing, and keeps the chat button", async () => {
		snap = { ...snapshot(), detail: undefined };
		detail = null;
		await relayOpen();
		await show("projects");
		await run(`${rowOf("회사 사이트")}.click()`);
		await waitFor(`current === "project" && document.querySelector("#v-project").textContent.includes(TX("relay.project_old"))`);
		expect(await ev(`document.querySelector("#v-project .pmv-title")?.textContent || document.querySelector("#title").textContent`)).toContain("회사 사이트");
		expect(asks).toEqual([]);
		expect(await ev(`!!document.querySelector("#v-project .pmv-more")`)).toBe(false);   // nothing to send a pin to
		await run(`document.querySelector("#v-project [data-k=chat]").click()`);
		await waitFor(inProjectChat);
	});

	test("a project whose computer cannot take a line for it yet (no chat tag in an older snapshot) opens that computer's chat", async () => {
		snap = { ...snapshot(), projects: [{ key: "dir:~/Code/site", name: "회사 사이트" }] };
		await relayOpen();
		await show("projects");
		await run(`${rowOf("회사 사이트")}.click()`);
		await waitFor(`current === "chat" && target === "relay:jandi:work" && !document.querySelector("dialog[open]")`);
	});

	test("a project with no conversation there still opens its own project screen, asked by its project tag, and its chat button opens that computer's chat", async () => {
		snap = { ...snapshot(), projects: [{ key: "dir:~/Code/site", name: "회사 사이트", tag: PTAG }] };
		await relayOpen();
		await show("projects");
		await run(`${rowOf("회사 사이트")}.click()`);
		await waitFor(`current === "project" && PM.key === ${JSON.stringify(PTAG_T)} && document.querySelector("#v-project").textContent.includes("메인 페이지 개편 중")`);
		expect(asks).toEqual([{ tag: PTAG, op: "get" }]);
		await run(`document.querySelector("#v-project [data-k=chat]").click()`);
		await waitFor(`current === "chat" && target === "relay:jandi:work" && !document.querySelector("dialog[open]")`);
	});

	test("opening a project screen directly by its project tag shows the project name from the snapshot before detail arrives", async () => {
		snap = { ...snapshot(), projects: [{ key: "dir:~/Code/site", name: "회사 사이트", tag: PTAG }] };
		detail = null;
		await open();
		await waitFor(`typeof S !== "undefined" && S`);
		await run(`go("project", ${JSON.stringify(PTAG_T)})`);
		await waitFor(`current === "project" && PM.key === ${JSON.stringify(PTAG_T)} && RV.by["relay:jandi:work"]?.loaded && document.querySelector("#v-project .pmv-title")?.textContent === "회사 사이트"`);
		expect(await ev<string>(`document.querySelector("#v-project .pmv-title")?.textContent`)).toBe("회사 사이트");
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

	test("a relay computer's project in the 프로젝트 list opens its project screen", async () => {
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
		await waitFor(onScreen("메인 페이지 개편 중"));   // the project tapped is the one that opens, on the project screen, not the computer's own chat or its list
	});

	test("from the 프로젝트 list a project of a newer computer opens by its project tag: a name typed goes there, and its chat button opens that project's chat", async () => {
		snap = { ...snapshot(), manage: true, projects: [{ ...snapshot().projects[0], tag: PTAG }] };
		groups = [
			{ name: "맥미니", self: true, online: true, keys: ["dir:~/Code/own"], remote: [] },
			{ name: "work", self: false, online: true, relay: "relay:jandi:work", status_at: Date.now() - 60_000, keys: [], remote: [{ key: "dir:~/Code/site", name: "회사 사이트", note: "홈페이지를 고쳐요" }] },
		];
		await open();
		await waitFor(`typeof S !== "undefined" && S`);
		await run(`go("projects")`);
		await waitFor(`[...document.querySelectorAll("#pl-list .pl-row .pl-n")].some(n => n.textContent === "회사 사이트")`);
		await run(`[...document.querySelectorAll("#pl-list .pl-row")].find(r => r.querySelector(".pl-n")?.textContent === "회사 사이트").click()`);
		await waitFor(`current === "project" && PM.key === ${JSON.stringify(PTAG_T)} && document.querySelector("#v-project .pmv-title")?.textContent === "회사 사이트"`);
		await run(`document.querySelector("#v-project .pmv-title").click()`);
		await waitFor(`document.querySelector("#v-project .pmv-ed input")`);
		detail = { ...projectDetail(), name: "새 사이트" };
		await run(`(() => { const f = document.querySelector("#v-project .pmv-ed input"); f.value = "새 사이트"; [...document.querySelectorAll("#v-project .pmv-acts .btn")].at(-1).click(); })()`);
		await waitFor(`document.querySelector("#v-project .pmv-title")?.textContent === "새 사이트"`);
		expect(asks).toContainEqual({ tag: PTAG, op: "set", field: "title", value: "새 사이트" });
		await run(`document.querySelector("#v-project [data-k=chat]").click()`);
		await waitFor(inProjectChat);
	});

	test("each row says why it is in the list, a pin kept here for that computer's project is one row with it, and the projects left out are counted", async () => {
		groups = [
			{ name: "맥미니", self: true, online: true, keys: [], remote: [] },
			{ name: "work", self: false, online: true, relay: "relay:jandi:work", status_at: Date.now() - 60_000, more: 4, keys: ["dir:~/Code/own"], remote: [
				{ key: "dir:[path]", name: OWN, note: "설명", tag: PTAG, from: "pin" }, { key: "ch:1", name: "채널 것", from: "ch" }, { key: "dir:~/Code/f", name: "폴더 것", from: "dir" }, { key: "dir:~/Code/old", name: "예전 것" }] },
		];
		await open();
		await waitFor(`typeof S !== "undefined" && S`);
		await run(`go("projects")`);
		await waitFor(`document.querySelectorAll("#pl-list .pl-row").length >= 4`);
		const rows = await ev<string[][]>(`[...document.querySelectorAll("#pl-list .pl-row")].map(r => [r.querySelector(".pl-n").textContent, r.querySelector(".pl-s")?.textContent || ""])`);
		const word = (k: string) => ev<string>(`TX("project.from.${k}")`);
		expect(rows).toEqual([[OWN, `${await word("pin")} · 설명`], ["채널 것", await word("ch")], ["폴더 것", await word("dir")], ["예전 것", ""]]);
		expect(await ev(`document.querySelector("#pl-list").textContent.includes(TX("relay.more_projects", { n: 4 }))`)).toBe(true);
	});

	test("a relay computer's project row shows the state word its computer sent, the way this computer's own row does; an older sender's row keeps its arrow", async () => {
		groups = [
			{ name: "맥미니", self: true, online: true, keys: ["dir:~/Code/own"], remote: [] },
			{ name: "work", self: false, online: true, relay: "relay:jandi:work", status_at: Date.now() - 60_000, keys: [], remote: [{ key: "dir:~/Code/site", name: "회사 사이트", state: "ask" }, { key: "dir:~/Code/old", name: "예전 프로젝트" }] },
		];
		snap = { ...snapshot(), projects: [{ key: "dir:~/Code/site", name: "회사 사이트", chat: CHAT, state: "run" }] };
		await open();
		await waitFor(`typeof S !== "undefined" && S`);
		await run(`go("projects")`);
		await waitFor(`document.querySelector('#pl-list .pl-row[data-key="dir:~/Code/old"]')`);
		const end = (key: string) => ev<[string, string, boolean]>(`(() => { const e = document.querySelector('#pl-list .pl-row[data-key="${key}"] .li-end'), t = e.querySelector(".tag"); return [t ? t.className : "", t ? t.textContent : "", !!e.querySelector(".chev")]; })()`);
		expect(await end("dir:~/Code/site")).toEqual(["tag warn", await ev<string>(`TX("project.word.asks")`), false]);
		expect(await end("dir:~/Code/old")).toEqual(["", "", true]);
		await relayOpen();
		await show("projects");
		expect(await ev<string[]>(`[...document.querySelectorAll('#v-projects .pl-row .tag')].map(t => t.className + "|" + t.textContent)`)).toEqual([`tag pri|${await ev<string>(`SESSION_WORD.run[0]`)}`]);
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

	test("in the chat list a project with a project tag and no conversation opens its project screen", async () => {
		snap = { ...snapshot(), projects: [{ key: "dir:~/Code/site", name: "회사 사이트", tag: PTAG }] };
		await relayOpen();
		await run(`go("chat", "list")`);
		const row = `document.querySelector('#chat-convo .cv-row[data-k="rv:p:dir:~/Code/site"]')`;
		await waitFor(`chatList && RV.by["relay:jandi:work"]?.loaded && !!${row}`);
		expect(await ev<boolean>(`!!${row}.dataset.t`)).toBe(false);
		await run(`${row}.click()`);
		await waitFor(`current === "project" && PM.key === ${JSON.stringify(PTAG_T)} && document.querySelector("#v-project").textContent.includes("메인 페이지 개편 중")`);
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

		snap = { ...snapshot(), sessions: [live] };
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

describe("relayed notices edge cases", () => {
	const at = "2026-10-25T09:00:00.000Z";

	test("an in-flight local loadNotices never overwrites the chosen relayed computer's notices", async () => {
		snap = { ...snapshot(), live: true };
		relayNotices.work = { v: 1, at: Date.now(), items: [{ id: "rn1", kind: "alert", cls: "alert", at, title: "원격 알림이에요", c: "alert", text: "원격 내용" }] };
		localNoticesItems = [{ id: "loc1", kind: "alert", cls: "alert", ts: at, at, title: "로컬 알림이에요", text: "로컬 내용", read: false }];
		let release!: () => void;
		localNoticesGate = new Promise<void>(r => { release = r; });
		await open();
		await waitFor(`PR.list.length === 2`);
		await run(`loadNotices()`);
		await pickRow("work");
		await run(`go("notices")`);
		await waitFor(`current === "notices" && document.querySelector("#v-notices").textContent.includes("원격 알림이에요")`);
		release();
		await waitFor(`ntLoads === 0`);
		expect(await ev<string>(`document.querySelector("#v-notices").textContent`)).toContain("원격 알림이에요");
		expect(await ev<string>(`document.querySelector("#v-notices").textContent`)).not.toContain("로컬 알림이에요");
		expect(await ev<string[]>(`NT.items.map(n => n.id)`)).toEqual(["rn1"]);
	});

	test("dismissing a past relayed notice and clicking undo restores it without crashing", async () => {
		snap = { ...snapshot(), live: true };
		relayLive.work = { v: 1, at: Date.now(), runs: [], cards: [], plans: [], done: [] };
		relayNotices.work = { v: 1, at: Date.now(), items: [{ id: "old1", kind: "alert", cls: "alert", at, title: "지난 알림이에요", c: "alert", text: "지울 알림", read: true }] };
		await relayOpen();
		await run(`go("notices")`);
		await waitFor(`current === "notices" && document.querySelector('#v-notices .nsc-r[data-nid="old1"]')`);
		await run(`document.querySelector('#v-notices .nsc-r[data-nid="old1"] .nsc-x').click()`);
		await waitFor(`!document.querySelector('#v-notices .nsc-r[data-nid="old1"]') && !!document.querySelector(".snack button")`, 10_000);
		await run(`document.querySelector(".snack button").click()`);
		await waitFor(`!!document.querySelector('#v-notices .nsc-r[data-nid="old1"]')`, 10_000);
		expect(relayActs.map(a => a.body)).toEqual([
			{ action: "notice", c: "main", op: "dismiss", ids: ["old1"] },
			{ action: "notice", c: "main", op: "undismiss", ids: ["old1"] },
		]);
	}, 20_000);

	test("ignoring a non-decision ask notice does not attach a malformed decision object", async () => {
		snap = { ...snapshot(), live: true };
		relayLive.work = { v: 1, at: Date.now(), runs: [], cards: [], plans: [], done: [] };
		relayNotices.work = { v: 1, at: Date.now(), items: [{ id: "ask1", kind: "alert", cls: "ask", tone: "ask", at, title: "확인해 주세요", c: "alert", text: "간단한 질문" }] };
		await relayOpen();
		await run(`go("notices")`);
		await waitFor(`NT.items.some(n => n.id === "ask1")`);
		await run(`window.__ign = null; ntCall("ask1/ignore").then(r => { window.__ign = r.item; })`);
		await waitFor(`!!window.__ign`, 10_000);
		expect(await ev<boolean>(`"decision" in window.__ign`)).toBe(false);
		expect(await ev<boolean>(`"decision" in rvnItems("relay:jandi:work").find(n => n.id === "ask1")`)).toBe(false);
	}, 15_000);

	test("read batches stay isolated per relayed computer when switching within the debounce window", async () => {
		snap = { ...snapshot(), live: true };
		relayLive.work = { v: 1, at: Date.now(), runs: [], cards: [], plans: [], done: [] };
		relayLive.lab = { v: 1, at: Date.now(), runs: [], cards: [], plans: [], done: [] };
		relayNotices.work = { v: 1, at: Date.now(), items: [{ id: "w1", kind: "alert", cls: "alert", at, title: "work 알림", c: "alert", text: "w" }] };
		relayNotices.lab = { v: 1, at: Date.now(), items: [{ id: "l1", kind: "alert", cls: "alert", at, title: "lab 알림", c: "alert", text: "l" }] };
		await open();
		await waitFor(`PR.list.length === 3`);
		await run(`relayShow("relay:jandi:work", "work", "notices")`);
		await waitFor(`current === "notices" && NT.items.some(n => n.id === "w1")`);
		await run(`ntCall("read", { ids: ["w1"] })`);
		await run(`relayShow("relay:jandi:lab", "lab", "notices")`);
		await waitFor(`NT.items.some(n => n.id === "l1")`);
		await run(`ntCall("read", { ids: ["l1"] })`);
		while (relayActs.length < 2) await new Promise<void>(r => relayActWaiters.push(r));
		expect(relayActs).toContainEqual({ pc: "work", body: { action: "notice", c: "main", op: "read", ids: ["w1"] } });
		expect(relayActs).toContainEqual({ pc: "lab", body: { action: "notice", c: "main", op: "read", ids: ["l1"] } });
	}, 15_000);

	test("a remote here-only sensitive decision card offers no ignore or direct-answer button in home or the decision sheet", async () => {
		snap = { ...snapshot(), live: true };
		relayLive.work = { v: 1, at: Date.now(), runs: [], cards: [{ id: "send1", c: "main", at, title: "이 답장을 보낼까요? (mail-1)", options: [{ n: 1, label: "보내기" }], here: true }], plans: [], done: [] };
		relayNotices.work = { v: 1, at: Date.now(), items: [{ id: "send1", kind: "decision", cls: "ask", tone: "ask", at, title: "이 답장을 보낼까요? (mail-1)", c: "main", state: "open", text: "초안" }] };
		await relayOpen();
		await run(`go("home")`);
		await waitFor(`current === "home" && document.querySelector('.hneeds')?.textContent.includes("이 답장을 보낼까요?")`);
		expect(await ev<number>(`document.querySelectorAll('.hneeds .nt-x').length`)).toBe(0);
		await run(`noticeSheetOpen("send1")`);
		await waitFor(`!!document.querySelector(".fs-body #ds-t")`);
		expect(await ev<number>(`document.querySelectorAll('.fs-hd [aria-label*="무시"], .fs-ft [data-k="direct"]').length`)).toBe(0);
	});
});

describe("relayed command palette guards", () => {
	test("typing disallowed command arguments while a relayed computer is chosen does not list local accounts or providers", async () => {
		snap = { ...snapshot(), live: true };
		relayLive.work = { v: 1, at: Date.now(), runs: [], cards: [], plans: [], done: [] };
		await relayOpen();
		await run(`ACC = { accounts: [{ name: "local-secret-acct", label: "로컬 계정" }] }; P = { providers: [{ id: "local-prov", name: "로컬 제공사" }] };`);
		try {
			await run(`openPalette(); { const i = document.querySelector(".pal-in"); i.value = "/account "; i.dispatchEvent(new Event("input")); }`);
			expect(await ev<string>(`document.querySelector(".pal-list").textContent`)).not.toContain("local-secret-acct");
			await run(`{ const i = document.querySelector(".pal-in"); i.value = "/login "; i.dispatchEvent(new Event("input")); }`);
			expect(await ev<string>(`document.querySelector(".pal-list").textContent`)).not.toContain("local-prov");
		} finally {
			await run(`document.querySelector("dialog.pal")?.close()`);
		}
	});

	test("command palette stays bound to the relayed computer it opened for even if the chosen computer changes", async () => {
		snap = { ...snapshot(), live: true };
		relayLive.work = { v: 1, at: Date.now(), runs: [], cards: [], plans: [], done: [] };
		await relayOpen();
		try {
			await run(`openPalette(); { const i = document.querySelector(".pal-in"); i.value = "/lanes"; i.dispatchEvent(new Event("input")); }`);
			await run(`RELAY.cur = ""; target = "main";`);
			await run(`document.querySelector(".pal-in").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`);
			await waitFor(`!!document.querySelector(".pal-out .pal-res .tag, .pal-out .pal-res.err")`, 10_000);
			expect(relayActs).toContainEqual({ pc: "work", body: { action: "command", c: "main", text: "/lanes" } });
		} finally {
			await run(`document.querySelector("dialog.pal")?.close()`);
		}
	}, 15_000);
});
