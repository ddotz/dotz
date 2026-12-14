// The web chat draws a gateway system line (an event with `system`, hub/outbound.ts systemNote) as one small centered line with no
// bubble or author (web/js/11-todo-strip.js sysLine): it shows its worker's state from /api/state `work`, updated in place, opens that
// worker when tapped, and is never unread.
import { afterAll, expect, test } from "bun:test";
import { sseResponse } from "./events.ts";
import { appAsset, indexPage } from "./webapp.ts";

const at = (min: number) => new Date(Date.UTC(2026, 10, 1, 6, min)).toISOString();
const SYS = { ts: at(2), kind: "out", source: "gateway", target: "web", text: "백그라운드 작업으로 맡겼어요: 홈 진행 중 목록 다듬기", system: "deferred", worker: "st_w1" };
const HISTORY = [
	{ ts: at(1), kind: "message", source: "web", channel: "web", text: "홈 진행 중 목록 좀 다듬어 줘", mid: "m1" },
	SYS,
	{ ts: at(3), kind: "out", source: "orchestrator", target: "web", text: "다듬었어요." },
];
let WORK: Record<string, unknown>[] = [{ id: "st_w1", status: "running", description: "홈 진행 중 목록 다듬기", target: "web", started_at: Date.now() - 60_000 }];
const json = (v: unknown) => Response.json(v);
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	fetch(req) {
		const url = new URL(req.url), p = url.pathname;
		if (p === "/") return indexPage(req);
		const asset = appAsset(req, p);
		if (asset) return asset;
		if (p === "/api/events") return sseResponse(req.headers.get("last-event-id") ?? url.searchParams.get("last"));
		if (p === "/api/state") return json({ name: "dotz", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {}, notices_unread: 0, work: WORK, work_now: Date.now(), runs: { main: { kind: "idle" } } });
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		if (p === "/api/conversations") return json({ items: [{ target: "main", unread: 0, read: null, last: null }] });
		if (p === "/api/history") return json({ target: url.searchParams.get("target"), events: url.searchParams.get("target") === "main" ? HISTORY : [] });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/todo") return json({ phases: [] });
		return p.startsWith("/api/") ? json({}) : new Response("not found", { status: 404 });
	},
});

type View = InstanceType<typeof Bun.WebView>;
const views: View[] = [];
afterAll(() => { for (const v of views) v.close(); server.stop(true); });
const waitFor = (v: View, expr: string, ms = 10_000) =>
	v.evaluate(`new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("timeout: " + ${JSON.stringify(expr)})), ${ms}); const tick = () => { let ok = false; try { ok = !!(${expr}); } catch {} if (ok) { clearTimeout(t); res(true); } else requestAnimationFrame(tick); }; tick(); })`);

test("a system event is a compact line with its worker's live state, opens the worker, and is not unread", async () => {
	const v = new Bun.WebView({ width: 390, height: 800 });
	views.push(v);
	await v.navigate(`http://127.0.0.1:${server.port}/?sys=1#chat`);
	await waitFor(v, `S && S.work && document.querySelector("#tl .cv-sys")`);
	const line = await v.evaluate(`(() => { const n = $("#tl .cv-sys"); return { tag: n.tagName, bubble: !!n.closest(".bm") || !!n.querySelector(".mn"), text: n.querySelector(".cv-sys-tx").textContent, st: n.querySelector(".cv-sys-st").hidden ? "" : n.querySelector(".cv-sys-st").textContent, bms: [...document.querySelectorAll("#tl .bm")].map(b => b.textContent).filter(t => t.includes("맡겼어요")).length }; })()`);
	expect(line).toEqual({ tag: "DIV", bubble: false, text: "홈 진행 중 목록 다듬기", st: "진행 중", bms: 0 });
	expect(await v.evaluate(`convIncoming(${JSON.stringify(SYS)})`)).toBe(false);
	WORK = [{ ...WORK[0], status: "done", ended_at: Date.now() }];
	await v.evaluate(`refreshState().then(() => true)`);
	await waitFor(v, `$("#tl .cv-sys .cv-sys-st").textContent === "완료"`);
	await v.evaluate(`($("#tl .cv-sys .ct-hd").click(), 0)`);
	await waitFor(v, `SUBD && SUBD.id === "st_w1"`);
}, 20_000);

// The hub pushes a job's first state on its next sweep, seconds after the row: a row that just arrived starts as running, in the same task that draws it.
test("a work card that arrives live has its running badge before the page can paint; a replayed old one claims nothing", async () => {
	const v = new Bun.WebView({ width: 390, height: 800 });
	views.push(v);
	await v.navigate(`http://127.0.0.1:${server.port}/?sys=2#chat`);
	await waitFor(v, `S && S.work && document.querySelector("#tl .cv-sys")`);
	const arrive = (worker: string, ts: string) => v.evaluate(`new Promise(res => {
		ingestMsg({ ...${JSON.stringify({ ...SYS, worker })}, ts: ${ts} });
		queueMicrotask(() => { const c = [...document.querySelectorAll("#tl .cv-task")].at(-1), p = c.querySelector(".cv-sys-st"); res({ hidden: p.hidden, text: p.textContent, tone: p.classList.contains("pri") }); });
	})`);
	expect(await arrive("st_new", "new Date().toISOString()")).toEqual({ hidden: false, text: "진행 중", tone: true });
	expect((await arrive("st_old", "new Date(Date.now() - 3600000).toISOString()") as { hidden: boolean }).hidden).toBe(true);
}, 20_000);

test("a subagent spawn card renders in the task grid, updates live to done, and opens its own source log sheet", async () => {
	const v = new Bun.WebView({ width: 760, height: 800 });
	views.push(v);
	await v.navigate(`http://127.0.0.1:${server.port}/?sys=3#chat`);
	await waitFor(v, `S && document.querySelector("#tl .cv-sys")`);
	const sub1 = { ts: new Date().toISOString(), kind: "out", source: "gateway", target: "web", text: "서브에이전트를 시작했어요: 코드베이스 조사", system: "subagent", worker: "tc-sub1", subSource: "conv:ch:99" };
	const sub2 = { ts: new Date().toISOString(), kind: "out", source: "gateway", target: "web", text: "서브에이전트를 시작했어요: 테스트 검증", system: "subagent", worker: "tc-sub2", subSource: "conv:ch:99" };
	expect(await v.evaluate(`convIncoming(${JSON.stringify(sub1)})`)).toBe(false);
	await v.evaluate(`(ingestMsg(${JSON.stringify(sub1)}), ingestMsg(${JSON.stringify(sub2)}), 0)`);
	await waitFor(v, `document.querySelectorAll("#tl .cv-tasks:last-child .cv-task").length === 2`);
	const before = await v.evaluate(`(() => { const cs = [...document.querySelectorAll("#tl .cv-tasks:last-child .cv-task")]; return cs.map(c => ({ kind: c.querySelector(".ct-kind").textContent, title: c.querySelector(".ct-t").textContent, st: c.querySelector(".cv-sys-st").textContent })); })()`);
	expect(before).toEqual([
		{ kind: "서브에이전트 · ", title: "코드베이스 조사", st: "진행 중" },
		{ kind: "서브에이전트 · ", title: "테스트 검증", st: "진행 중" },
	]);
	await v.evaluate(`(workRowsLive({ at: Date.now() + 1000, items: [{ id: "tc-sub1", status: "done", result_at: ${JSON.stringify(at(3))}, result_conv: "main" }] }), 0)`);
	await waitFor(v, `document.querySelector("#tl .cv-tasks:last-child .cv-task .cv-sys-st").textContent === "완료"`);
	expect(await v.evaluate(`!!document.querySelector("#tl .cv-tasks:last-child .cv-task .ct-bar")`)).toBe(true);
	await v.evaluate(`(document.querySelector("#tl .cv-tasks:last-child .cv-task .ct-hd").click(), 0)`);
	await waitFor(v, `SUBD && SUBD.id === "tc-sub1" && SUBD.source === "conv:ch:99"`);
}, 20_000);

test("invoke_subagent stays merged in one work group before its subagent cards across live stream and re-render", async () => {
	const v = new Bun.WebView({ width: 760, height: 800 });
	views.push(v);
	await v.navigate(`http://127.0.0.1:${server.port}/?sys=4#chat`);
	await waitFor(v, `S && document.querySelector("#tl .cv-sys")`);
	const now = Date.now();
	const t0 = new Date(now - 4000).toISOString();
	const t1 = new Date(now - 3000).toISOString();
	const t2 = new Date(now - 2000).toISOString();
	const t3 = new Date(now - 1000).toISOString();
	const t4 = new Date(now).toISOString();
	const call1 = { ts: t1, kind: "activity", source: "orchestrator", type: "tool_call", tool: "invoke_subagent", call_id: "tc-audit", text: "Run invoke_subagent", intent: "Run invoke_subagent" };
	const card1 = { ts: t1, kind: "out", source: "gateway", target: "web", text: "서브에이전트를 시작했어요: Dotz Tech Debt Auditor", system: "subagent", worker: "tc-audit", subSource: "orchestrator" };
	const res1 = { ts: t2, kind: "activity", source: "orchestrator", type: "tool_result", tool: "invoke_subagent", call_id: "tc-audit", text: '{"conversationId":"sub-1"}' };
	const call2 = { ts: t2, kind: "activity", source: "orchestrator", type: "tool_call", tool: "invoke_subagent", call_id: "tc-test", text: "Run invoke_subagent", intent: "Run invoke_subagent" };
	const card2 = { ts: t2, kind: "out", source: "gateway", target: "web", text: "서브에이전트를 시작했어요: Test Verifier", system: "subagent", worker: "tc-test", subSource: "orchestrator" };
	const res2 = { ts: t3, kind: "activity", source: "orchestrator", type: "tool_result", tool: "invoke_subagent", call_id: "tc-test", text: '{"conversationId":"sub-2"}' };
	const think = { ts: t0, kind: "activity", source: "orchestrator", type: "thinking", text: "생각을 정리하는 중" };
	const reply = { ts: t4, kind: "out", source: "orchestrator", target: "web", text: "서브에이전트 두 개를 시작했어요." };

	const inspect = `(() => {
		const kids = [...document.querySelectorAll("#tl > :not(#tl-top):not(.a-div)")];
		const tail = kids.slice(-3);
		const works = [...document.querySelectorAll("#tl > details.work")];
		const taskGrids = [...document.querySelectorAll("#tl > .cv-tasks")];
		for (const w of works) if (!w.open) w.querySelector("summary").click();
		const rows = works.map(w => [...w.querySelectorAll(".lr")].map(r => ({
			label: r.querySelector(".lr-l")?.textContent,
			ok: !!r.querySelector(".dot.ok"),
			pri: !!r.querySelector(".dot.pri"),
		})));
		return {
			workCount: works.length,
			tailClasses: tail.map(n => n.tagName === "DETAILS" ? "work" : n.classList.contains("cv-tasks") ? "cv-tasks" : n.classList.contains("bm") ? "bm" : n.className),
			cardCount: taskGrids.at(-1)?.querySelectorAll(".cv-task").length ?? 0,
			rows,
		};
	})()`;

	await v.evaluate(`(
		S.orchestrator.status = "working",
		ingestAct(${JSON.stringify(think)}),
		ingestAct(${JSON.stringify(call1)}),
		document.querySelector("#tl > details.work:last-of-type > summary").click(),
		ingestMsg(${JSON.stringify(card1)}),
		ingestAct(${JSON.stringify(res1)}),
		0
	)`);
	const midLive = await v.evaluate(`(() => {
		const w = [...document.querySelectorAll("#tl > details.work")].at(-1);
		const tasks = [...document.querySelectorAll("#tl > .cv-tasks")].at(-1);
		return {
			live: w.classList.contains("live"),
			workBeforeCards: !!(w.compareDocumentPosition(tasks) & Node.DOCUMENT_POSITION_FOLLOWING),
			workCount: document.querySelectorAll("#tl > details.work").length,
		};
	})()`);
	expect(midLive).toEqual({ live: true, workBeforeCards: true, workCount: 1 });

	await v.evaluate(`(
		ingestAct(${JSON.stringify(call2)}),
		ingestMsg(${JSON.stringify(card2)}),
		ingestAct(${JSON.stringify(res2)}),
		S.orchestrator.status = "idle",
		ingestMsg(${JSON.stringify(reply)}),
		0
	)`);
	const expected = {
		workCount: 1,
		tailClasses: ["work", "cv-tasks", "bm"],
		cardCount: 2,
		rows: [[
			{ label: "Run invoke_subagent", ok: true, pri: false },
			{ label: "Run invoke_subagent", ok: true, pri: false },
		]],
	};
	expect(await v.evaluate(inspect)).toEqual(expected);

	await v.resize(390, 800);
	await v.evaluate(`(renderAll(true), 0)`);
	expect(await v.evaluate(inspect)).toEqual(expected);

	await v.evaluate(`(() => {
		const s = ts("main");
		s.acts = [${JSON.stringify(call1)}, ${JSON.stringify(res1)}];
		s.msgs = [${JSON.stringify(HISTORY[0])}, ${JSON.stringify(card1)}, ${JSON.stringify(reply)}];
		renderAll(true);
	})()`);
	expect(await v.evaluate(inspect)).toEqual({
		workCount: 1,
		tailClasses: ["work", "cv-tasks", "bm"],
		cardCount: 1,
		rows: [[{ label: "Run invoke_subagent", ok: true, pri: false }]],
	});
}, 20_000);
