import { afterAll, afterEach, expect, test } from "bun:test";
import { advanceTimers, ev, fakeHub, inbox, json, on, run } from "./test-web.ts";

let statePayload: Record<string, unknown> = {
	name: "dotz",
	orchestrator: { status: "idle", model: "anthropic/claude-sonnet-4" },
	lanes: [],
	terminals: {},
	channels: { work: [] },
	discord: {},
	notices_unread: 0,
	runs: { main: { kind: "idle", reason: "", since: "", detail: "", todos: 0 } },
};
let stateHold: (() => void) | null = null;
let stateHoldNext = false;
let msgHold: (() => void) | null = null;
let msgHoldNext = false;
let msgMode: "ok" | "down" | "refuse" = "ok";
let noticesHold: (() => void) | null = null;
let noticesHoldNext = false;
let todoHold: (() => void) | null = null;
let todoHoldNext = false;
let noticesList: Record<string, unknown>[] = [];
let historyList: Record<string, unknown>[] = [];

const reqs = inbox<{ path: string; search: string; method: string }>();
const msgPosts = inbox<Record<string, unknown>>();

const hub = fakeHub({
	slowTimers: true,
	stream: "fake",
	api: async (req, url) => {
		reqs.push({ path: url.pathname, search: url.search, method: req.method });
		if (url.pathname === "/api/state") {
			if (stateHoldNext) {
				stateHoldNext = false;
				await new Promise<void>(resolve => { stateHold = resolve; });
			}
			return json(statePayload);
		}
		if (url.pathname === "/api/message" && req.method === "POST") {
			const b = (await req.json()) as Record<string, unknown>;
			msgPosts.push(b);
			if (msgHoldNext) {
				msgHoldNext = false;
				await new Promise<void>(resolve => { msgHold = resolve; });
			}
			if (msgMode === "down") return new Response("bad gateway", { status: 502 });
			if (msgMode === "refuse") return json({ error: "bad request" }, 400);
			return json({ ok: true });
		}
		if (url.pathname === "/api/history") {
			const after = url.searchParams.get("after");
			const list = after ? historyList.filter(e => String(e.ts ?? "") > after) : historyList;
			return json({ target: url.searchParams.get("target") || "main", events: list });
		}
		if (url.pathname === "/api/notices" && req.method === "GET") {
			if (noticesHoldNext) {
				noticesHoldNext = false;
				await new Promise<void>(resolve => { noticesHold = resolve; });
			}
			return json({ items: noticesList, unread: noticesList.filter(n => !n.read).length });
		}
		if (url.pathname.startsWith("/api/notices/") && url.pathname.endsWith("/answer") && req.method === "POST") {
			const id = url.pathname.split("/")[3];
			const found = noticesList.find(n => String(n.id) === id);
			if (found && found.decision && typeof found.decision === "object") {
				const dec = found.decision as Record<string, unknown>;
				const answered = { ...found, read: true, decision: { ...dec, state: "answered", answer: "1) 진행" } };
				noticesList = noticesList.map(n => (String(n.id) === id ? answered : n));
				return json({ item: answered, unread: 0 });
			}
			return json({ ok: true, unread: 0 });
		}
		if (url.pathname === "/api/todo") {
			if (todoHoldNext) {
				todoHoldNext = false;
				await new Promise<void>(resolve => { todoHold = resolve; });
			}
			return json({ phases: [] });
		}
		return undefined;
	},
});
afterEach(() => {
	stateHold?.(); stateHold = null; stateHoldNext = false;
	msgHold?.(); msgHold = null; msgHoldNext = false;
	noticesHold?.(); noticesHold = null; noticesHoldNext = false;
	todoHold?.(); todoHold = null; todoHoldNext = false;
});
afterAll(() => hub.stop());

const view = await hub.view({ width: 390, height: 844 });
const { waitFor } = on(view);
const evAsync = async <T>(expr: string): Promise<T> => JSON.parse((await view.evaluate(`(async () => JSON.stringify(await (${expr})))()`)) as string);

let navSeq = 0;
async function resetPage(hash = "#chat") {
	stateHold = null; stateHoldNext = false;
	msgHold = null; msgHoldNext = false; msgMode = "ok";
	noticesHold = null; noticesHoldNext = false;
	todoHold = null; todoHoldNext = false;
	noticesList = [];
	const recentTs = new Date(Date.now() - 10_000).toISOString();
	historyList = [
		{ ts: recentTs, kind: "message", source: "web", target: "web", mid: "m0", text: "이전 메시지" },
	];
	statePayload = {
		name: "dotz",
		orchestrator: { status: "idle", model: "anthropic/claude-sonnet-4" },
		lanes: [],
		terminals: {},
		channels: { work: [] },
		discord: {},
		notices_unread: 0,
		runs: { main: { kind: "idle", reason: "", since: "", detail: "", todos: 0 } },
	};
	reqs.length = 0;
	msgPosts.length = 0;
	await view.navigate(`${hub.origin}/?r=${++navSeq}${hash}`);
	await waitFor(`typeof sendChat === "function" && S && ts("main").hLoaded && CV.full`);
}

test("Group 1: optSendBubble shows sending status, attachment chips, reply quote, .cont, and OPT_RUN updates runstate immediately", async () => {
	await resetPage();
	msgHoldNext = true;
	const res = await ev<{
		mt: string;
		hasFiles: boolean;
		hasQuote: boolean;
		hasCont: boolean;
		runStateText: string;
		runStateDot: string;
		workingVisible: boolean;
	}>(view, `(() => {
		RP.cur = { t: "main", id: "m0", author: "", content: "인용할 글", tone: "" };
		putAtt([{ id: "a1", no: "#1", file: { name: "doc.pdf", path: "/tmp/doc.pdf", size: 120 } }]);
		ta.value = "바로 보냅니다";
		window.__sending = sendChat();
		const opt = tl.querySelector(".um.opt-send");
		return {
			mt: opt ? opt.querySelector(".mt").textContent : "",
			hasFiles: !!(opt && opt.querySelector(".mfiles, .fatt")),
			hasQuote: !!(opt && opt.querySelector(".rpq")),
			hasCont: !!(opt && opt.classList.contains("cont")),
			runStateText: $("#runstate-tx").textContent,
			runStateDot: $("#runstate-dot").className,
			workingVisible: !$("#working").hidden,
		};
	})()`);
	expect(res.mt).toContain("보내는 중");
	expect(res.hasFiles).toBe(true);
	expect(res.hasQuote).toBe(true);
	expect(res.hasCont).toBe(true);
	expect(res.runStateText).not.toContain("쉬는 중");
	expect(res.runStateDot).toContain("pri");
	expect(res.workingVisible).toBe(true);

	await msgPosts.until(a => a.length >= 1);
	msgHold?.();
	await view.evaluate(`(async () => { await window.__sending; return 0; })()`);
	await advanceTimers(view, 8_500);
	const afterExpire = await ev<string>(view, `$("#runstate-tx").textContent`);
	expect(afterExpire).toContain("쉬는 중");
}, 30_000);

test("Group 1: onActivity turn_start and turn_end patch runstate/working immediately without waiting for /api/state", async () => {
	await resetPage();
	stateHoldNext = true;
	const startState = await ev<{ runTx: string; runDot: string; workingVisible: boolean }>(view, `(() => {
		onActivity({ ts: new Date().toISOString(), type: "turn_start", source: "orchestrator" });
		return {
			runTx: $("#runstate-tx").textContent,
			runDot: $("#runstate-dot").className,
			workingVisible: !$("#working").hidden,
		};
	})()`);
	expect(startState.runTx).toContain("작업 중");
	expect(startState.runDot).toContain("pri");
	expect(startState.workingVisible).toBe(true);

	const endState = await ev<{ runTx: string; workingVisible: boolean }>(view, `(() => {
		onActivity({ ts: new Date().toISOString(), type: "turn_end", source: "orchestrator" });
		return {
			runTx: $("#runstate-tx").textContent,
			workingVisible: !$("#working").hidden,
		};
	})()`);
	expect(endState.runTx).toContain("쉬는 중");
	expect(endState.workingVisible).toBe(false);
	stateHold?.();
}, 30_000);

test("Group 2: rapid identical sends get fresh unique cids, attachment-only shows opt-send, 20s expiry cleans ghost, offline never duplicates", async () => {
	await resetPage();
	msgHoldNext = true;
	await run(view, `ta.value = "응"; window.__s1 = sendChat(); ta.value = "응"; window.__s2 = sendChat();`);
	await msgPosts.until(a => a.length >= 2);
	expect(msgPosts[0]!.cid).toBeTruthy();
	expect(msgPosts[1]!.cid).toBeTruthy();
	expect(msgPosts[1]!.cid).not.toBe(msgPosts[0]!.cid);
	msgHold?.();
	await view.evaluate(`(async () => { await Promise.all([window.__s1, window.__s2]); return 0; })()`);

	await advanceTimers(view, 21_000);
	expect(await ev<number>(view, `tl.querySelectorAll(".um.opt-send").length`)).toBe(0);

	msgHoldNext = true;
	const attOnlyOpt = await ev<number>(view, `(() => {
		putAtt([{ id: "a2", no: "#1", file: { name: "img.png", path: "/tmp/img.png", size: 200 } }]);
		ta.value = "";
		window.__s3 = sendChat();
		return tl.querySelectorAll(".um.opt-send").length;
	})()`);
	expect(attOnlyOpt).toBe(1);
	await msgPosts.until(a => a.length >= 3);
	msgHold?.();
	await view.evaluate(`(async () => { await window.__s3; return 0; })()`);
	await advanceTimers(view, 21_000);

	msgMode = "down";
	const bothSeen = await evAsync<boolean>(`(async () => {
		let dup = false;
		const mo = new MutationObserver(() => {
			if (tl.querySelector(".um.opt-send") && tl.querySelector(".qd")) dup = true;
		});
		mo.observe(tl, { childList: true });
		try {
			ta.value = "오프라인 테스트";
			await sendChat();
		} finally {
			mo.disconnect();
		}
		return dup;
	})()`);
	expect(bothSeen).toBe(false);
	expect(await ev<number>(view, `tl.querySelectorAll(".um.opt-send").length`)).toBe(0);
	expect(await ev<number>(view, `tl.querySelectorAll(".qd").length`)).toBe(1);
}, 30_000);

test("Group 2: failed POST merges newly typed draft instead of overwriting, does not scroll-yank, and guards IME", async () => {
	await resetPage();
	msgMode = "refuse";
	msgHoldNext = true;
	await run(view, `ta.value = "실패할 원문"; window.__fail1 = sendChat(); ta.value = "새로 입력한 글";`);
	await msgPosts.until(a => a.length >= 1);
	msgHold?.();
	await view.evaluate(`(async () => { await window.__fail1; return 0; })()`);
	expect(await ev<string>(view, `ta.value`)).toBe("실패할 원문\n새로 입력한 글");

	msgMode = "ok";
	msgHoldNext = true;
	await run(view, `(() => {
		window.__forcedAfterResolve = false;
		ta.value = "스크롤 테스트";
		window.__scrollPromise = sendChat();
		window.__origScroll = scrollChat;
		scrollChat = (force, top) => { if (force) window.__forcedAfterResolve = true; return window.__origScroll(force, top); };
	})()`);
	await msgPosts.until(a => a.length >= 2);
	msgHold?.();
	const wasYanked = await evAsync<boolean>(`(async () => {
		try {
			await window.__scrollPromise;
			return window.__forcedAfterResolve;
		} finally {
			scrollChat = window.__origScroll;
		}
	})()`);
	expect(wasYanked).toBe(false);

	const imeRes = await ev<{ afterSubmit: string; afterGhostEnd: string }>(view, `(() => {
		ta.value = "안녕";
		ta.dispatchEvent(new CompositionEvent("compositionstart", { data: "녕" }));
		$("#send").dispatchEvent(new Event("submit", { cancelable: true }));
		const afterSubmit = ta.value;
		ta.value = "녕";
		ta.dispatchEvent(new CompositionEvent("compositionend", { data: "녕" }));
		return { afterSubmit, afterGhostEnd: ta.value };
	})()`);
	expect(imeRes.afterSubmit).toBe("");
	expect(imeRes.afterGhostEnd).toBe("");
}, 30_000);

test("Group 3: refreshState trailing rerun, gated /api/context, deduplicated paneStrips, coalesced wake, and incremental history", async () => {
	await resetPage();
	await waitFor(`!stateInflight`);
	reqs.length = 0;

	stateHoldNext = true;
	await run(view, `window.__r1 = refreshState(); refreshState();`);
	await reqs.until(a => a.filter(r => r.path === "/api/state").length === 1);
	statePayload = {
		...statePayload,
		orchestrator: { status: "working", model: "anthropic/claude-sonnet-4" },
		runs: { main: { kind: "working", reason: "", since: new Date().toISOString(), detail: "", todos: 0 } },
	};
	stateHold?.();
	await reqs.until(a => a.filter(r => r.path === "/api/state").length >= 2, 5000, "trailing refreshState");
	await waitFor(`S.orchestrator.status === "working"`);

	reqs.length = 0;
	await view.evaluate(`(async () => { await refreshState(); return 0; })()`);
	expect(reqs.filter(r => r.path === "/api/context").length).toBe(0);

	const paneCalls = await evAsync<number>(`(async () => {
		let n = 0;
		const orig = paneStrips;
		paneStrips = (...a) => { n++; return orig(...a); };
		try {
			await refreshState();
			return n;
		} finally {
			paneStrips = orig;
		}
	})()`);
	expect(paneCalls).toBe(1);

	reqs.length = 0;
	await run(view, `resync(); resync();`);
	await reqs.until(a => a.some(r => r.path === "/api/history") && a.some(r => r.path === "/api/conversations"));
	expect(reqs.filter(r => r.path === "/api/conversations").length).toBe(1);
	expect(reqs.filter(r => r.path === "/api/history").length).toBe(1);
	expect(reqs.find(r => r.path === "/api/history")?.search).toContain("after=");

	const firstTs = String(historyList[0]!.ts);
	const newTs = new Date(Date.now() + 60_000).toISOString();
	historyList = [
		...historyList,
		{ ts: newTs, kind: "out", source: "orchestrator", target: "main", text: "증분 응답이에요" },
	];
	const preserved = await evAsync<boolean>(`(async () => {
		const first = tl.querySelector('[data-ts="${firstTs}"]');
		await loadTarget("main", true, true);
		const same = tl.querySelector('[data-ts="${firstTs}"]') === first;
		const hasNew = !!tl.querySelector('[data-ts="${newTs}"]');
		return same && hasNew;
	})()`);
	expect(preserved).toBe(true);
}, 30_000);

test("Group 4: loadNotices race fix, non-notice answerDecision feedback, dcHold ResizeObserver, chatReady unblocked, and memory caps", async () => {
	await resetPage();
	noticesList = [{
		id: "n-race-1",
		kind: "decision",
		read: false,
		ts: "2026-11-10T01:00:00.000Z",
		title: "계속 진행할까요?",
		decision: { to: "main", reply_to: "2026-11-10T01:00:00.000Z", group: 1, state: "open", options: [{ n: 1, label: "진행" }, { n: 2, label: "취소" }] },
	}];
	await view.evaluate(`(async () => { await loadNotices(); return 0; })()`);
	noticesHoldNext = true;
	await run(view, `window.__ln = loadNotices();`);
	await reqs.until(a => a.some(r => r.path === "/api/notices" && r.method === "GET"));
	await view.evaluate(`(async () => { await ntPost(NT.items[0], 1, undefined, undefined, "진행"); return 0; })()`);
	noticesHold?.();
	await view.evaluate(`(async () => { await window.__ln; return 0; })()`);
	await waitFor(`NT.items[0].decision.state === "answered"`);
	expect(await ev<string>(view, `NT.items[0].decision.state`)).toBe("answered");

	const nonNoticeRes = await evAsync<{ optActive: boolean; sched150: boolean }>(`(async () => {
		let sched150 = false;
		const origST = window.setTimeout;
		window.setTimeout = (fn, ms, ...a) => { if (ms === 150) sched150 = true; return origST(fn, ms, ...a); };
		try {
			await answerDecision({ t: "main", key: "k-nn", blocks: [{ title: "선택", options: [] }], at: "2026-11-10T01:00:00.000Z", question: "선택" }, "1) 진행", null);
			return { optActive: typeof optRunActive === "function" && !!optRunActive("main"), sched150 };
		} finally {
			window.setTimeout = origST;
		}
	})()`);
	expect(nonNoticeRes.optActive).toBe(true);
	expect(nonNoticeRes.sched150).toBe(true);

	const rafLoopCount = await ev<number>(view, `(() => {
		let rafCalls = 0;
		const origRaf = window.requestAnimationFrame;
		window.requestAnimationFrame = fn => { rafCalls++; return origRaf(fn); };
		const box = document.createElement("div");
		box.style.height = "60px";
		document.body.append(box);
		try {
			dcHold(box, true);
			dcHold(box, false);
			return rafCalls;
		} finally {
			box.remove();
			window.requestAnimationFrame = origRaf;
		}
	})()`);
	expect(rafLoopCount).toBe(0);

	const chatReadyWithoutTodo = await ev<boolean>(view, `(() => {
		delete TD.by.main;
		CV.key = "main";
		CV.jump = "";
		CV.seeded = false;
		CV.loaded = true;
		CV.openAt = 1e12;
		ts("main").hLoaded = true;
		return chatReady();
	})()`);
	expect(chatReadyWithoutTodo).toBe(true);

	const scrollCoalesced = await ev<number>(view, `(() => {
		let n = 0;
		const orig = window.requestAnimationFrame;
		chatScrollRaf = 0;
		window.requestAnimationFrame = fn => { n++; return 123; };
		try {
			scrollChat(true);
			scrollChat(true);
			scrollChat(true);
			return n;
		} finally {
			window.requestAnimationFrame = orig;
			chatScrollRaf = 0;
		}
	})()`);
	expect(scrollCoalesced).toBe(1);

	const caps = await ev<Record<string, number>>(view, `(() => {
		for (let i = 0; i < 600; i++) {
			streamIn(document.createElement("div"), "k" + i, new Date().toISOString());
			ntClean({ kind: "alert", title: "quoted-" + i, text: "quoted", quoted: true });
		}
		return { streamed: STREAMED.size };
	})()`);
	expect(caps.streamed).toBeLessThanOrEqual(500);
}, 30_000);
