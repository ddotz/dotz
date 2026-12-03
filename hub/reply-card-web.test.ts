// The one reply card (design 4.3, lane U1) in the real page against a fake hub: every send state draws its foot, one press is one POST, a
// revise's `next` swaps the card in place, a refused direct edit keeps the typed text, and the undo count changes in place.
import { afterAll, expect, test } from "bun:test";
import { advanceTimers, fakeHub, fixPageNow, json, on } from "./test-web.ts";

const NOW = Date.now();
const item = (ref: string, o: Record<string, unknown> = {}) => ({ item: `mail:${ref}`, ref, kind: "mail", app: "mail", label: "메일", conv: `mail:${ref}`, at: NOW, can: { send: true, revise: true, edit: true, drop: true, restore: false }, draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", text: "확인해 보고 말씀드릴게요." }, original: { who: "김팀장", text: "자료 금요일까지 되나요?" }, ...o });
const posts: Record<string, unknown>[] = [];
let answer: (b: Record<string, unknown>) => Response = () => json({ ok: true });
let release: () => void = () => undefined;
// Resolves when the page's next POST /api/reply/act has reached the fake hub (and waits there until `release`).
let arrived: () => void = () => undefined;
const nextPost = () => new Promise<void>(r => (arrived = r));
const hub = fakeHub({
	stream: "fake",
	slowTimers: true,
	api: async (req, url) => {
		if (url.pathname === "/api/drafts/RFILES1/files") return json({ files: [{ name: "견적서.pdf", size: "120KB" }], canAttach: true, library: false, editable: true, tracked: true, original: true, attachIssues: [] });
		if (url.pathname === "/api/drafts/RFILES1/recipients") return json({ to: ["kim@example.com"], cc: [], mode: "reply", editable: true, reply: true });
		if (url.pathname === "/api/drafts/RBOOT23/files") return json({ files: [{ name: "문서A.pdf", size: "40KB" }], canAttach: true, library: false, editable: true, tracked: true, original: true, attachIssues: [] });
		if (url.pathname === "/api/drafts/RBOOT23/recipients") return json({ to: ["kim@example.com"], cc: [], mode: "reply", editable: true, reply: true });
		if (url.pathname === "/api/drafts/RBOOT24/files") return json({ files: [{ name: "문서B.pdf", size: "15KB" }], canAttach: true, library: false, editable: true, tracked: true, original: true, attachIssues: [] });
		if (url.pathname === "/api/drafts/RBOOT24/recipients") return json({ to: ["fan@example.com"], cc: [], mode: "reply", editable: true, reply: true });
		if (url.pathname === "/api/notices" && req.method === "GET") return json({ unread: 0, items: [] });
		if (url.pathname === "/api/reply/queue") return json({ items: [item("RAAAAAA"), item("RBBBBBB")], counts: { waiting: 2, failed: 0, unsure: 0, sending: 0, sentToday: 0 }, triageMin: 1, undoSec: 10 });
		if (url.pathname === "/api/reply/act" && req.method === "POST") {
			const b = (await req.json()) as Record<string, unknown>;
			posts.push(b);
			const held = new Promise<void>(r => (release = r));
			arrived();
			await held;
			return answer(b);
		}
	},
});
const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { waitFor } = on(view);
const ev = async <T>(expr: string): Promise<T> => JSON.parse((await view.evaluate(`JSON.stringify(${expr})`)) as string) as T;
const mount = (code: string) => view.evaluate(`(() => { const box = document.getElementById("ra-test") || document.body.appendChild(Object.assign(document.createElement("div"), { id: "ra-test" })); box.replaceChildren(); ${code}; return 0; })()`);

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof rqItemCard === "function" && RA.loaded`);

test("the lead card's 보내기 is filled, the others tonal; one press makes one POST and a second press while it waits makes none", async () => {
	await mount(`box.append(rqItemCard(RA.items.get("RAAAAAA"), { lead: true }), rqItemCard(RA.items.get("RBBBBBB")))`);
	expect(await ev(`[...document.querySelectorAll("#ra-test [data-k=send]")].map(b => b.classList.contains("tonal"))`)).toEqual([false, true]);
	expect(await ev(`raCounts()`)).toEqual({ waiting: 2, failed: 0, unsure: 0, sending: 0 });
	answer = () => json({ ok: true, item: item("RAAAAAA", { send: { state: "undo", at: NOW, until: Date.now() + 9000, actions: [] } }) });
	const first = nextPost();
	await view.evaluate(`document.querySelector("#ra-test [data-ref=RAAAAAA] [data-k=send]").click(), 0`);
	await first;
	await waitFor(`document.querySelector("#ra-test [data-ref=RAAAAAA] [data-k=send]").disabled`);
	await view.evaluate(`document.querySelector("#ra-test [data-ref=RAAAAAA] [data-k=send]").click(), 0`);
	release();
	await waitFor(`!!document.querySelector("#ra-test [data-ref=RAAAAAA] .rq-send.undo")`);
	expect(posts.filter(p => p.ref === "RAAAAAA")).toEqual([{ ref: "RAAAAAA", action: "send" }]);
	expect(await ev(`document.querySelector("#ra-test [data-ref=RAAAAAA] .rq-send.undo").textContent`)).toMatch(/\d+초 후 보내요/);
});

test("the undo count changes in place, without drawing the card again", async () => {
	const before = await ev<string>(`document.querySelector("#ra-test [data-ref=RAAAAAA] [data-until]").textContent`);
	await view.evaluate(`window.__card = document.querySelector("#ra-test [data-ref=RAAAAAA]"), 0`);
	// The page's clock moves 3 s on, then its 1 s tick (a virtual slow timer) runs.
	await fixPageNow(view, Date.now() + 3000);
	await advanceTimers(view, 1000);
	await waitFor(`document.querySelector("#ra-test [data-ref=RAAAAAA] [data-until]").textContent !== ${JSON.stringify(before)}`);
	expect(await ev(`window.__card === document.querySelector("#ra-test [data-ref=RAAAAAA]")`)).toBe(true);
});

test("every send state draws its own foot with the server's buttons", async () => {
	const r = { code: "net_cut", text: "보내는 중에 연결이 끊겼어요" };
	await view.evaluate(`(() => {
		const st = ${JSON.stringify({
			sending: { state: "sending", at: NOW, attempt: 1, actions: [] },
			sent: { state: "sent", at: NOW, how: "owner", actions: [] },
			auto: { state: "failed", at: NOW, reason: { code: "offline", text: "인터넷에 연결되지 않았어요" }, safeToAuto: true, attempts: 1, auto: { attempt: 1, max: 3, nextAt: NOW }, actions: ["retry"] },
			failed: { state: "failed", at: NOW, reason: { code: "rejected", text: "메일에서 이 글을 받지 않았어요" }, safeToAuto: false, attempts: 1, actions: ["retry", "drop"] },
			unsure: { state: "unsure", at: NOW, reason: r, attempts: 1, actions: ["resolve_sent", "open_channel", "resolve_retry"] },
		})};
		const box = document.getElementById("ra-test"); box.replaceChildren();
		for (const [k, s] of Object.entries(st)) { RA.items.set("S" + k, { ...RA.items.get("RBBBBBB"), ref: "S" + k, item: "mail:S" + k, send: s }); box.append(rqItemCard(RA.items.get("S" + k))); }
	})(), 0`);
	const foot = (k: string) => ev<{ cls: string; text: string; keys: string[] }>(`(() => { const f = document.querySelector('[data-ref="S${k}"] .rq-send, [data-ref="S${k}"] .rq-sent'); return { cls: f.className, text: f.textContent, keys: [...f.querySelectorAll("[data-k]")].map(b => b.dataset.k) }; })()`);
	expect((await foot("sending")).cls).toContain("sending");
	expect((await foot("sent")).cls).toContain("rq-sent");
	expect((await foot("auto")).text).toContain("(1/3)");
	expect(await foot("failed")).toMatchObject({ cls: "rq-send failed", keys: ["retry", "fix", "drop"] });
	expect((await foot("failed")).text).toContain("보내지 못했어요 - 메일에서 이 글을 받지 않았어요");
	expect(await foot("unsure")).toMatchObject({ cls: "rq-send unsure", keys: ["resolve-sent", "open", "resolve-retry"] });
	expect((await foot("unsure")).text).toContain("자동으로 다시 보내지 않아요");
});

test("a revise's next swaps the card in place; a refused direct edit keeps the typed text and shows the causes", async () => {
	await mount(`box.append(rqItemCard(RA.items.get("RBBBBBB")))`);
	await view.evaluate(`raLive({ kind: "reply", ref: "RBBBBBB", next: "RCCCCCC", item: ${JSON.stringify(item("RCCCCCC", { draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", text: "목요일까지 보내드릴게요.", replaces: { ref: "RBBBBBB", text: "확인해 보고 말씀드릴게요." } } }))} }), 0`);
	expect(await ev(`[...document.querySelectorAll("#ra-test .ra-card")].map(c => c.dataset.ref)`)).toEqual(["RCCCCCC"]);
	expect(await ev(`document.querySelector("#ra-test .ra-card").textContent.includes("목요일까지 보내드릴게요.")`)).toBe(true);

	answer = () => json({ ok: false, code: "forbidden_word", error: "쓰지 않기로 한 표현이 들어 있어요 ('무조건')", lint: ["쓰지 않기로 한 표현 '무조건'이(가) 있어요"] }, 422);
	await view.evaluate(`document.querySelector("#ra-test [data-k=fix]").click(), 0`);
	await waitFor(`!!document.querySelector("#ra-test [data-k=fix-text]")`);
	const edit = nextPost();
	await view.evaluate(`(() => { const a = document.querySelector("#ra-test [data-k=fix-text]"); a.value = "무조건 목요일!"; a.dispatchEvent(new Event("input")); document.querySelector("#ra-test [data-k=fix-apply]").click(); })(), 0`);
	await edit;
	release();
	await waitFor(`!!document.querySelector("#ra-test .ra-lint")`);
	expect(await ev(`document.querySelector("#ra-test [data-k=fix-text]").value`)).toBe("무조건 목요일!");
	expect(await ev(`document.querySelector("#ra-test .ra-lint").textContent`)).toContain("무조건");
	expect(posts.at(-1)).toEqual({ ref: "RCCCCCC", action: "edit", text: "무조건 목요일!" });
});

test("a comment reply with its mail shows the mail in the same card, and 보내기 / 답글만 / 메일만 each post one send", async () => {
	const mail = { ref: "RMAIL01", to: "fan@example.com", subject: "자료 보내드려요", text: "첨부한 파일 확인해 주세요.", attachments: [{ name: "자료.pdf", size: "2KB" }] };
	const cm = item("DCMAIL1", { item: "comment:c1", kind: "comment", app: "youtube", label: "유튜브 댓글", conv: "comment:youtube", can: { send: true, revise: true, edit: true, drop: true, restore: false, sends: ["send", "send-main", "send-mail"] }, draft: { state: "pending", toLabel: "대상", to: "팬 댓글", text: "메일로 보내드렸어요!", mail }, original: { who: "팬", text: "자료 받을 수 있을까요?" } });
	await mount(`RA.items.set("DCMAIL1", ${JSON.stringify(cm)}); box.append(rqItemCard(RA.items.get("DCMAIL1"), { lead: true }))`);
	const q = (s: string) => ev<string>(`document.querySelector("#ra-test [data-ref=DCMAIL1] ${s}").textContent`);
	expect(await q(".dr-mailpart")).toContain("fan@example.com");
	expect(await q(".dr-mailpart")).toContain("자료 보내드려요");
	expect(await q(".dr-mailpart .dr-fn")).toBe("자료.pdf");
	expect(await q(".dr-mailpart .dr-fm")).toContain("2KB");
	expect(await q(".dr-mailpart .dc-dr-b")).toContain("첨부한 파일 확인해 주세요.");
	expect(await ev(`[...document.querySelectorAll("#ra-test [data-ref=DCMAIL1] .rq-acts [data-k]")].map(b => b.dataset.k)`)).toEqual(["send", "send-main", "send-mail", "fix", "drop"]);
	answer = () => json({ ok: true });
	for (const k of ["send-main", "send-mail", "send"]) {
		const p = nextPost();
		await view.evaluate(`document.querySelector("#ra-test [data-ref=DCMAIL1] [data-k=${k}]").click(), 0`);
		await p;
		release();
		await waitFor(`!RA.busy.has("DCMAIL1")`);
	}
	expect(posts.filter(p => p.ref === "DCMAIL1")).toEqual([{ ref: "DCMAIL1", action: "send", part: "reply" }, { ref: "DCMAIL1", action: "send", part: "mail" }, { ref: "DCMAIL1", action: "send" }]);
});

test("a mail card quotes its original with 원문 보기 and lists the files staged on the draft", async () => {
	await mount(`RA.items.set("RFILES1", { ...RA.items.get("RBBBBBB"), ref: "RFILES1", item: "mail:RFILES1", conv: "mail:RFILES1", original: { who: "김팀장 <kim@example.com>", text: "견적서 보내주세요" } }); box.append(rqItemCard(RA.items.get("RFILES1")))`);
	await waitFor(`!!document.querySelector("#ra-test [data-ref=RFILES1] .dr-files .dr-fn")`);
	expect(await ev(`document.querySelector("#ra-test [data-ref=RFILES1] .dr-files .dr-fn").textContent`)).toBe("견적서.pdf");
	expect(await ev(`document.querySelector("#ra-test [data-ref=RFILES1] .rq-ot").textContent`)).toBe("견적서 보내주세요");
	expect(await ev(`!!document.querySelector("#ra-test [data-ref=RFILES1] .rq-og")`)).toBe(true);
});

test("a draft's body shows line for line as it goes out: numbered items keep their numbers and the dash and dot lines stay as written", async () => {
	const body = "안녕하세요.\n\n1. 첫 항목\n - 첫 줄\n  · 세부 줄\n\n2. 둘째 항목\n - 둘째 줄";
	await mount(`box.append(draftBodyNode(${JSON.stringify(body)}, "dc-dr-b"))`);
	expect(await ev(`(n => [n.textContent, n.querySelectorAll("ol, ul, li").length, getComputedStyle(n).whiteSpace])(document.querySelector("#ra-test .dc-dr-b"))`)).toEqual([body, 0, "pre-wrap"]);
});

test("partial failure keeps send-mail on the card and failed-card 닫기 posts forget", async () => {
	const mail = { ref: "RMAIL02", to: "fan@example.com", subject: "자료 보내드려요", text: "첨부 확인해 주세요." };
	const partial = item("DPART01", {
		item: "comment:c2", kind: "comment", app: "youtube", label: "유튜브 댓글", conv: "comment:youtube",
		can: { send: false, revise: false, edit: false, drop: false, restore: false, sends: ["send-mail"] },
		draft: { state: "sent", toLabel: "대상", to: "팬 댓글", text: "메일로 보내드렸어요!", mail },
		send: { state: "failed", at: NOW, reason: { code: "rejected", text: "답글은 올렸고 메일은 못 보냈어요: SMTP 거부" }, safeToAuto: false, attempts: 1, actions: ["send-mail"] },
	});
	await mount(`RA.items.set("DPART01", ${JSON.stringify(partial)}); box.append(rqItemCard(RA.items.get("DPART01")))`);
	expect(await ev(`[...document.querySelectorAll("#ra-test [data-ref=DPART01] .rq-acts [data-k]")].map(b => b.dataset.k)`)).toContain("send-mail");
	answer = () => json({ ok: true });
	const sendMail = nextPost();
	await view.evaluate(`document.querySelector("#ra-test [data-ref=DPART01] [data-k=send-mail]").click(), 0`);
	await sendMail;
	release();
	await waitFor(`!RA.busy.has("DPART01")`);
	expect(posts.at(-1)).toEqual({ ref: "DPART01", action: "send", part: "mail" });

	const stuck = item("RSTUCK1", {
		can: { send: false, revise: false, edit: false, drop: false, restore: false },
		draft: { state: "sent", toLabel: "받는이", to: "kim@example.com", text: "완료" },
		send: { state: "failed", at: NOW, reason: { code: "rejected", text: "실패" }, safeToAuto: false, attempts: 1, actions: [] },
	});
	await mount(`RA.items.set("RSTUCK1", ${JSON.stringify(stuck)}); box.append(rqItemCard(RA.items.get("RSTUCK1")))`);
	answer = () => json({ ok: true, item: { ...stuck, send: undefined } });
	const closePost = nextPost();
	await view.evaluate(`document.querySelector("#ra-test [data-ref=RSTUCK1] [data-k=close]").click(), 0`);
	await closePost;
	release();
	await waitFor(`!RA.busy.has("RSTUCK1")`);
	expect(posts.at(-1)).toEqual({ ref: "RSTUCK1", action: "forget" });
});

test("inline editor save posts one atomic edit with text + subject + recipients + files, and skips revise when save fails", async () => {
	const it = item("RFILES1", { draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", subject: "Re: 자료", text: "기존 본문", hash: "RFILES1-v1", attachments: [{ name: "견적서.pdf", size: "120KB" }] } });
	await mount(`RA.items.set("RFILES1", ${JSON.stringify(it)}); box.append(rqItemCard(RA.items.get("RFILES1")))`);
	await view.evaluate(`document.querySelector("#ra-test [data-ref=RFILES1] [data-k=fix]").click(), 0`);
	await waitFor(`!!document.querySelector("#ra-test [data-ref=RFILES1] .dr-recv [data-row=cc] .dr-rc-add") && !!document.querySelector("#ra-test [data-ref=RFILES1] .dr-files .dr-x")`);
	await view.evaluate(`(() => {
		const c = document.querySelector("#ra-test [data-ref=RFILES1]");
		const t = c.querySelector("[data-k=fix-text]"); t.value = "원자 수정 본문"; t.dispatchEvent(new Event("input"));
		const s = c.querySelector("[data-k=fix-subject]"); s.value = "새 제목"; s.dispatchEvent(new Event("input"));
		c.querySelector(".dr-files .dr-x").click();
		c.querySelector(".dr-recv [data-row=cc] .dr-rc-add").click();
	})(), 0`);
	await waitFor(`!!document.querySelector("#ra-test [data-ref=RFILES1] .dr-recv [data-row=cc] .dr-rc-in")`);
	await view.evaluate(`(() => {
		const c = document.querySelector("#ra-test [data-ref=RFILES1]");
		const i = c.querySelector(".dr-recv [data-row=cc] .dr-rc-in"); i.value = "cc@example.com"; i.dispatchEvent(new Event("input"));
		c.querySelector(".dr-recv [data-row=cc] .dr-rc-go").click();
		const n = c.querySelector("[data-k=fix-note]"); n.value = "더 정중하게"; n.dispatchEvent(new Event("input"));
	})(), 0`);
	answer = () => json({ ok: false, code: "recipient_invalid", error: "잘못된 메일 주소예요" }, 422);
	const p = nextPost();
	await view.evaluate(`document.querySelector("#ra-test [data-ref=RFILES1] [data-k=fix-apply]").click(), 0`);
	await p;
	release();
	await waitFor(`!RA.busy.has("RFILES1") && !!document.querySelector("#ra-test [data-ref=RFILES1] .ra-lint")`);
	expect(posts.filter(x => x.ref === "RFILES1")).toEqual([{
		ref: "RFILES1",
		action: "edit",
		hash: "RFILES1-v1",
		text: "원자 수정 본문",
		subject: "새 제목",
		recipients: { cc: ["cc@example.com"] },
		files: { remove: [{ at: 0, name: "견적서.pdf" }] },
	}]);
});

test("fallback notice sheet and docked decision card open the direct inline editor on 고치기 for reply/comment drafts", async () => {
	const notice = {
		id: "n-boot-1",
		kind: "decision",
		title: "이 답장 보낼까요? (RBOOT23)",
		ts: new Date(NOW).toISOString(),
		text: "",
		decision: {
			to: "mail:RBOOT23",
			state: "open",
			hash: "RBOOT23-v1",
			options: [{ n: 1, label: "보내기" }, { n: 2, label: "고치기" }, { n: 3, label: "보내지 않기" }],
			draft: { ref: "RBOOT23", toLabel: "받는이", to: "kim@example.com", subject: "Re: 문서", body: "문서 보내드립니다.", attachments: [{ name: "문서A.pdf", size: "40KB" }] },
		},
	};
	// 1. Fallback draft sheet (DK via ntDraftSheet)
	await view.evaluate(`(() => { NT.items = [${JSON.stringify(notice)}]; ntDraftSheet(NT.items[0]); })(), 0`);
	await waitFor(`!!document.querySelector(".fs-ft .rq-acts .btn.tonal")`);
	await view.evaluate(`document.querySelector(".fs-ft .rq-acts .btn.tonal").click(), 0`);
	await waitFor(`!!document.querySelector(".fs-card [data-k=fix-text]")`);
	expect(await ev(`!!document.querySelector(".fs-card [data-k=fix-subject]")`)).toBe(true);
	expect(await ev(`!!document.querySelector(".fs-card [data-k=fix-note]")`)).toBe(true);
	expect(await ev(`!!document.querySelector(".fs-card .dr-recv")`)).toBe(true);
	expect(await ev(`!!document.querySelector(".fs-card .dr-files")`)).toBe(true);
	expect(await ev(`!!document.querySelector(".fs-card .dc-note")`)).toBe(false);
	await view.evaluate(`document.querySelector(".fs-card [data-k=fix-close]").click(), 0`);
	await waitFor(`!document.querySelector(".fs-card [data-k=fix-text]") && !!document.querySelector(".fs-ft .rq-acts .btn.tonal")`);
	await view.evaluate(`dkClose(false), 0`);

	// 2. Fallback notice sheet (NS via ntSheetShow) for a comment+mail draft
	const cmNotice = {
		id: "n-boot-2",
		kind: "decision",
		title: "이 답글을 올리고 메일도 보낼까요? (Dcomm23)",
		ts: new Date(NOW).toISOString(),
		text: "",
		decision: {
			to: "comment:youtube",
			state: "open",
			hash: "Dcomm23-v1",
			options: [{ n: 1, label: "보내기" }, { n: 2, label: "고치기" }, { n: 3, label: "보내지 않기" }],
			draft: {
				ref: "Dcomm23",
				toLabel: "대상",
				to: "팬 댓글",
				body: "메일로 보내드렸어요!",
				mail: { ref: "RBOOT24", to: "fan@example.com", subject: "자료 보내드려요", body: "첨부 확인해 주세요.", attachments: [{ name: "문서B.pdf", size: "15KB" }] },
			},
		},
	};
	await view.evaluate(`(() => { NT.items = [${JSON.stringify(cmNotice)}]; ntSheetShow("n-boot-2", null, null); })(), 0`);
	await waitFor(`!!document.querySelector(".fs-ft [data-k=o2]")`);
	await view.evaluate(`document.querySelector(".fs-ft [data-k=o2]").click(), 0`);
	await waitFor(`!!document.querySelector(".fs-card [data-k=fix-text]")`);
	expect(await ev(`!!document.querySelector(".fs-card [data-k=part-mail]")`)).toBe(true);
	expect(await ev(`!!document.querySelector(".fs-card [data-k=fix-subject]")`)).toBe(true);
	expect(await ev(`!!document.querySelector(".fs-card .dr-mailpart .dr-recv")`)).toBe(true);
	expect(await ev(`!!document.querySelector(".fs-card .dr-mailpart .dr-files")`)).toBe(true);
	expect(await ev(`!!document.querySelector(".fs-card [data-k=fix-note]")`)).toBe(true);
	expect(await ev(`!!document.querySelector(".fs-card .dc-note")`)).toBe(false);
	await view.evaluate(`ntSheetClose(false), 0`);

	// 3. Docked decision card (DC via renderDecision)
	const dcObj = {
		key: "mail:RBOOT23|dock",
		t: "mail:RBOOT23",
		sig: "dock",
		at: new Date(NOW).toISOString(),
		question: "이 답장 보낼까요? (RBOOT23)",
		blocks: [{ title: "이 답장 보낼까요? (RBOOT23)", options: [{ n: 1, label: "보내기" }, { n: 2, label: "고치기" }, { n: 3, label: "보내지 않기" }] }],
		draft: notice.decision.draft,
	};
	await mount(`window.__dockDc = ${JSON.stringify(dcObj)}; DC.edit[window.__dockDc.key] = { bi: 0, opt: window.__dockDc.blocks[0].options[1] }; renderDecision(box, window.__dockDc, [], 0);`);
	expect(await ev(`!!document.querySelector("#ra-test [data-k=fix-text]")`)).toBe(true);
	expect(await ev(`!!document.querySelector("#ra-test [data-k=fix-subject]")`)).toBe(true);
	expect(await ev(`!!document.querySelector("#ra-test .dr-recv")`)).toBe(true);
	expect(await ev(`!!document.querySelector("#ra-test .dr-files")`)).toBe(true);
	expect(await ev(`!!document.querySelector("#ra-test [data-k=fix-note]")`)).toBe(true);
	expect(await ev(`!!document.querySelector("#ra-test .dc-note")`)).toBe(false);
});
