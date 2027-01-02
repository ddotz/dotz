import { afterAll, beforeEach, expect, test } from "bun:test";
import { fakeHub, idleState, json, on, waitFor as waitOn } from "./test-web.ts";

const NOW = Date.now();
const can = { send: true, revise: true, edit: true, drop: true, restore: false };

let items: any[] = [];
let filesMap: Record<string, any> = {};
let rcptMap: Record<string, any> = {};
const posts: { path: string; body: any }[] = [];
let onPost: (() => void) | null = null;
const nextPost = () => new Promise<void>(r => (onPost = r));

const hub = fakeHub({
	state: idleState(),
	api: async (req, url) => {
		if (url.pathname === "/api/reply/queue") return json({ items, counts: {}, triageMin: 1, undoSec: 10 });
		const f = /^\/api\/drafts\/([^/]+)\/files$/.exec(url.pathname);
		if (f) return json(filesMap[decodeURIComponent(f[1]!)] ?? { files: [], canAttach: true, library: false, editable: true, tracked: true, attachIssues: [] });
		const rc = /^\/api\/drafts\/([^/]+)\/recipients$/.exec(url.pathname);
		if (rc) {
			const ref = decodeURIComponent(rc[1]!);
			const cur = rcptMap[ref] ?? { to: ["to@example.com"], cc: [], mode: "reply", reply: false, editable: true, accounts: ["main@example.com", "sales@example.com"], account: "main@example.com" };
			if (req.method === "POST") {
				const b = await req.json();
				posts.push({ path: url.pathname, body: b });
				onPost?.(); onPost = null;
				const next = { ...cur, ...b, accountHeld: false };
				rcptMap[ref] = next;
				return json(next);
			}
			return json(cur);
		}
		if (url.pathname === "/api/reply/act" && req.method === "POST") {
			const b = await req.json();
			posts.push({ path: url.pathname, body: b });
			onPost?.(); onPost = null;
			return json({ ok: true });
		}
	},
});

const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { waitFor, ev, run } = on(view);

beforeEach(() => {
	posts.length = 0;
	filesMap = {};
	rcptMap = {};
});

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof draftToNode === "function" && typeof tqOpen === "function" && RA.loaded`);

const dlgClick = async (label: string) => {
	await waitFor(`!!document.querySelector("dialog[open]:not([data-leaving])")`);
	await run(`[...document.querySelectorAll("dialog[open]:not([data-leaving]) button")].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
};

test("draftToNode renders empty CC add row on non-reply compose draft and selectButton pick-account posts recipients", async () => {
	rcptMap.RCOMP1 = { to: ["lead@example.com"], cc: [], mode: "compose", reply: false, editable: true, accountHeld: true, accounts: ["main@example.com", "sales@example.com"] };
	await run(`(() => {
		const box = document.getElementById("ws-t3") || document.body.appendChild(Object.assign(document.createElement("div"), { id: "ws-t3" }));
		const n = draftToNode({ ref: "RCOMP1", toLabel: "받는이", to: "lead@example.com", hash: "hc-1" }, { edit: true });
		box.replaceChildren(n);
	})()`);
	await waitFor(`!!document.querySelector('#ws-t3 [data-row="cc"] .dr-rc-add') && !!document.querySelector('#ws-t3 [data-k="pick-account"]')`);
	expect(await ev(`document.querySelectorAll('#ws-t3 [data-row="cc"] .dr-rc-add').length`)).toBe(1);

	await run(`document.querySelector('#ws-t3 [data-k="pick-account"]').click()`);
	await waitFor(`document.querySelectorAll(".menu .mi").length === 2`);
	const postedAcc = nextPost();
	await run(`[...document.querySelectorAll(".menu .mi")].find(b => b.textContent.includes("sales@example.com")).click()`);
	await postedAcc;
	await waitFor(`DRR.st.RCOMP1 && DRR.st.RCOMP1.account === "sales@example.com"`);
	expect(posts.at(-1)).toEqual({ path: "/api/drafts/RCOMP1/recipients", body: { account: "sales@example.com" } });
});

test("rqItemCard pick_account button opens account selectButton picker and mail_claim_unsent renders 답글만 그대로 보내기", async () => {
	rcptMap.RPICK1 = { to: ["u@example.com"], cc: [], mode: "compose", reply: false, editable: true, accountHeld: true, accounts: ["a@example.com", "work@example.com"] };
	const pickItem = {
		item: "mail:RPICK1", ref: "RPICK1", kind: "mail", app: "mail", label: "메일", conv: "mail:RPICK1", at: NOW, can,
		draft: { state: "pending", toLabel: "받는이", to: "u@example.com", accountHeld: true, accounts: ["a@example.com", "work@example.com"], text: "안내", hash: "hp-1" },
		send: { state: "failed", at: NOW, reason: { code: "account_needed", text: "보내는 계정을 골라 주세요" }, safeToAuto: false, attempts: 1, actions: ["pick_account", "retry"] },
	};
	const claimItem = {
		item: "comment:DQCLM", ref: "DQCLM", kind: "comment", app: "site", label: "사이트", conv: "comment:site:2", at: NOW - 10, can,
		draft: { state: "pending", toLabel: "대상", to: "독자", text: "메일로 보냈어요", hash: "hq-2" },
		send: { state: "failed", at: NOW, reason: { code: "mail_claim_unsent", text: "메일 미발송" }, safeToAuto: false, attempts: 1, actions: ["send", "send_as_is"] },
	};
	items = [pickItem, claimItem];
	await run(`(() => {
		RA.items = new Map(${JSON.stringify(items)}.map(i => [i.ref, i]));
		const box = document.getElementById("ws-t3") || document.body.appendChild(Object.assign(document.createElement("div"), { id: "ws-t3" }));
		box.replaceChildren(rqItemCard(RA.items.get("RPICK1")), rqItemCard(RA.items.get("DQCLM")));
	})()`);
	expect(await ev(`document.querySelector('#ws-t3 [data-ref="DQCLM"] [data-k="send-as-is"]').textContent`)).toBe("답글만 그대로 보내기");

	await run(`document.querySelector('#ws-t3 [data-ref="RPICK1"] [data-k="pick-account"]').click()`);
	await waitFor(`!!document.querySelector('#ws-t3 [data-ref="RPICK1"] [data-k="pick-account"].sel')`);
	await run(`document.querySelector('#ws-t3 [data-ref="RPICK1"] [data-k="pick-account"].sel').click()`);
	await waitFor(`document.querySelectorAll(".menu .mi").length >= 2`);
	await run(`[...document.querySelectorAll(".menu .mi")].find(b => b.textContent.includes("work@example.com")).click()`);
	await run(`document.querySelector('#ws-t3 [data-ref="RPICK1"] [data-k="fix-apply"]').click()`);
	await waitFor(`!RA.busy.has("RPICK1")`);
	expect(posts.at(-1)).toMatchObject({ path: "/api/reply/act", body: { ref: "RPICK1", action: "edit", recipients: { account: "work@example.com" }, hash: "hp-1" } });
});

test("draftMailNode renders cc/account/attachIssues/recipientWarning and rqItemCard & drfSure guard recipientWarning, mail.attachIssues, and webmail !canAttach", async () => {
	filesMap.RWM2 = { files: [{ name: "file.pdf", size: "1KB" }], canAttach: false, library: false, editable: true, tracked: true, attachIssues: ["첨부 경고"] };
	filesMap.RLM2 = { files: [{ name: "sub.pdf", size: "2KB" }], canAttach: true, library: false, editable: true, tracked: true, attachIssues: ["메일 첨부 확인"] };

	const webmailCustomLabel = {
		item: "mail:RWM2", ref: "RWM2", kind: "webmail", app: "mail-web", label: "웹메일", conv: "mail:RWM2", at: NOW, can,
		draft: { state: "pending", toLabel: "수신", to: "cust@example.com", recipientWarning: "도메인 오타", text: "첨부 확인", hash: "hw-2", attachIssues: ["첨부 경고"] },
	};
	const commentWithMailIssues = {
		item: "comment:DCM2", ref: "DCM2", kind: "comment", app: "instagram", label: "인스타", conv: "comment:ig:2", at: NOW - 10, can,
		draft: {
			state: "pending", toLabel: "대상", to: "회원", text: "답글", hash: "hc-2",
			mail: {
				ref: "RLM2", to: "m@example.com", cc: ["boss@example.com"], account: "info@example.com",
				subject: "전달", body: "메일 본문", text: "메일 본문", attachments: [{ name: "sub.pdf", size: "2KB" }],
				attachIssues: ["메일 첨부 확인"], recipientWarning: "메일 오타 확인",
			},
		},
	};
	items = [webmailCustomLabel, commentWithMailIssues];
	await run(`(() => {
		RA.items = new Map(${JSON.stringify(items)}.map(i => [i.ref, i]));
		const box = document.getElementById("ws-t3") || document.body.appendChild(Object.assign(document.createElement("div"), { id: "ws-t3" }));
		box.replaceChildren(rqItemCard(RA.items.get("RWM2")), rqItemCard(RA.items.get("DCM2")));
	})()`);
	await waitFor(`DRF.st.RWM2 && DRF.st.RLM2`);

	// draftMailNode renders cc, account, attachIssues, recipientWarning
	const cmText = await ev<string>(`document.querySelector('#ws-t3 [data-ref="DCM2"] .dr-mailpart').textContent`);
	expect(cmText).toContain("boss@example.com");
	expect(cmText).toContain("info@example.com");
	expect(cmText).toContain("메일 오타 확인");
	expect(cmText).toContain("메일 첨부 확인");

	// Sending DCM2 (default rqItemCard send without caller opts.sure) runs rqAsIsAsk -> drfSure(recipientWarning) -> sends with asIs: true
	const p1 = nextPost();
	await run(`document.querySelector('#ws-t3 [data-ref="DCM2"] [data-k="send"]').click()`);
	await dlgClick("그래도 보내기");
	await dlgClick("그래도 보내기");
	await p1;
	await waitFor(`!RA.busy.has("DCM2")`);
	expect(posts.at(-1)).toMatchObject({ path: "/api/reply/act", body: { ref: "DCM2", action: "send", asIs: true } });

	// Webmail with non-"받는이" toLabel + attachIssues + !canAttach prompts all 3 guards cleanly (asIs, recipientWarning, without_attach)
	posts.length = 0;
	const p2 = nextPost();
	await run(`document.querySelector('#ws-t3 [data-ref="RWM2"] [data-k="send"]').click()`);
	await dlgClick("그래도 보내기");
	await dlgClick("그래도 보내기");
	await dlgClick("그래도 보내기");
	await p2;
	await waitFor(`!RA.busy.has("RWM2")`);
	expect(posts.at(-1)).toMatchObject({ path: "/api/reply/act", body: { ref: "RWM2", action: "send", asIs: true } });
});

test("30-triage.js shows cc, account, recipientWarning, and mail details in list view within 390px and guards with tqSure", async () => {
	const v2 = await hub.view({ width: 390, height: 844 });
	await v2.navigate(`${hub.origin}/`);
	await waitOn(v2, `typeof tqOpen === "function" && RA.loaded`);
	filesMap.RTR1 = { files: [], canAttach: true, library: false, editable: true, tracked: true, attachIssues: [] };
	filesMap.RTRM = { files: [], canAttach: true, library: false, editable: true, tracked: true, attachIssues: ["파일 미첨부"] };
	items = [{
		item: "comment:RTR1", ref: "RTR1", kind: "comment", app: "site", label: "인디사이트", conv: "comment:s:9", at: NOW, can,
		draft: {
			state: "pending", toLabel: "대상", to: "독자T", cc: ["c@example.com"], account: "rep@example.com", recipientWarning: "댓글 수신자 주의",
			text: "답글 내용", hash: "ht-1",
			mail: { ref: "RTRM", to: "r@example.com", cc: ["mc@example.com"], account: "macc@example.com", subject: "메일 제목", text: "함께 보낼 메일 본문입니다", attachIssues: ["파일 미첨부"] },
		},
	}];
	const q2 = on(v2);
	await q2.run(`RA.items = new Map(${JSON.stringify(items)}.map(i => [i.ref, i])); tqOpen();`);
	await q2.waitFor(`APP_CHUNKS_READY.has("triage") && typeof tqPaint === "function"`);
	await q2.run(`TQ.list = true; tqPaint();`);
	await q2.waitFor(`document.querySelectorAll(".tq-row").length === 1`);
	const info = await q2.ev<any>(`(() => {
		const row = document.querySelector(".tq-row");
		return {
			text: row.textContent,
			mailText: row.querySelector('[data-k="mail-text"]')?.textContent || "",
			fits: row.scrollWidth <= row.clientWidth && row.getBoundingClientRect().right <= innerWidth,
		};
	})()`);
	expect(info.text).toContain("c@example.com");
	expect(info.text).toContain("rep@example.com");
	expect(info.text).toContain("댓글 수신자 주의");
	expect(info.text).toContain("mc@example.com");
	expect(info.text).toContain("macc@example.com");
	expect(info.text).toContain("파일 미첨부");
	expect(info.mailText).toBe("함께 보낼 메일 본문입니다");
	expect(info.fits).toBe(true);

	await q2.run(`document.querySelector('.tq-row [data-k="send"]').click()`);
	await q2.waitFor(`!!document.querySelector("dialog[open]:not([data-leaving]), .fs-card .dact")`);
	await q2.run(`[...document.querySelectorAll("dialog[open]:not([data-leaving]) button, .fs-card .dact button")].find(b => b.textContent.trim() === "취소").click()`);
	await q2.waitFor(`!document.querySelector("dialog[open], .fs-card .dact")`);
	expect(await q2.ev(`document.querySelector('.tq-row [data-k="send"]').getAttribute("aria-pressed")`)).toBe("false");
	await q2.run(`if (TQ.h) TQ.h.close(false)`);
});

test("10-reply-actions.js network-drop recovery handles hash mutation and failed retry attempts accurately", async () => {
	await run(`(() => {
		window.__origFetchNet = window.fetch;
		window.__dropPost = true;
		window.fetch = (p, o) => {
			if (window.__dropPost && o && o.method === "POST" && String(p).includes("/api/reply/act")) return Promise.reject(new TypeError("Load failed"));
			return window.__origFetchNet(p, o);
		};
	})()`);
	// Case 1: send dropped, server now has different hash while still pending -> returns false with code "changed"
	const it1 = { item: "mail:RN1", ref: "RN1", kind: "mail", app: "mail", label: "메일", conv: "mail:RN1", at: NOW, can, draft: { state: "pending", toLabel: "받는이", to: "n@example.com", text: "글 1", hash: "hn-1" } };
	items = [{ ...it1, draft: { ...it1.draft, text: "수정된 글", hash: "hn-2" } }];
	const r1 = JSON.parse((await view.evaluate(`(async () => { const ok = await raAct(${JSON.stringify(it1)}, "send"); return JSON.stringify({ ok, fail: RA.fail.get("RN1") }); })()`)) as string);
	expect(r1.ok).toBe(false);
	expect(r1.fail.code).toBe("changed");

	// Case 2: retry dropped, server now has failed send with attempts incremented (2 > 1) -> returns false and records failed message (not misclassified as true)
	const it2 = { item: "mail:RN2", ref: "RN2", kind: "mail", app: "mail", label: "메일", conv: "mail:RN2", at: NOW, can, draft: { state: "pending", toLabel: "받는이", to: "n2@example.com", text: "글 2", hash: "hn2-1" }, send: { state: "failed", attempts: 1, at: NOW - 1000, reason: { code: "temp", text: "일시 오류" }, actions: ["retry"] } };
	items = [{ ...it2, send: { state: "failed", attempts: 2, at: NOW, reason: { code: "temp", text: "여전히 전송 실패" }, actions: ["retry"] } }];
	const r2 = JSON.parse((await view.evaluate(`(async () => { const ok = await raAct(${JSON.stringify(it2)}, "retry"); return JSON.stringify({ ok, fail: RA.fail.get("RN2") }); })()`)) as string);
	expect(r2.ok).toBe(false);
	expect(r2.fail.text).toContain("여전히 전송 실패");

	await run(`window.__dropPost = false; window.fetch = window.__origFetchNet; delete window.__origFetchNet;`);
});
