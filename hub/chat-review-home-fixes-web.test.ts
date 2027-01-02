import { afterAll, beforeEach, expect, test } from "bun:test";
import { fakeHub, idleState, json, on, waitFor as waitOn } from "./test-web.ts";

const NOW = Date.now();
const can = { send: true, revise: true, edit: true, drop: true, restore: false };

let items: any[] = [];
let filesMap: Record<string, any> = {};
let actMode: "ok" | "changed" = "ok";
let changedItem: any = null;
const posts: { path: string; body: any }[] = [];

let onPost: (() => void) | null = null;
const nextPost = () => new Promise<void>(r => (onPost = r));

const hub = fakeHub({
	state: idleState(),
	api: async (req, url) => {
		if (url.pathname === "/api/reply/queue") return json({ items, counts: {}, triageMin: 1, undoSec: 10 });
		const f = /^\/api\/drafts\/([^/]+)\/files$/.exec(url.pathname);
		if (f && req.method === "GET") return json(filesMap[decodeURIComponent(f[1]!)] ?? { files: [], canAttach: true, library: false, editable: true, tracked: true, attachIssues: [] });
		if (url.pathname === "/api/reply/act" && req.method === "POST") {
			const body = await req.json();
			posts.push({ path: url.pathname, body });
			onPost?.(); onPost = null;
			if (actMode === "changed" && body.action === "edit") return json({ code: "changed", error: "다른 곳에서 먼저 고쳤어요", item: changedItem }, 409);
			return json({ ok: true });
		}
	},
});

const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { waitFor, ev, run } = on(view);

beforeEach(() => {
	posts.length = 0;
	actMode = "ok";
	changedItem = null;
	filesMap = {};
});

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof crvSync === "function" && typeof homeHubNode === "function" && RA.loaded`);

const dlgClick = async (label: string) => {
	await waitFor(`!!document.querySelector("dialog[open]:not([data-leaving])")`);
	await run(`[...document.querySelectorAll("dialog[open]:not([data-leaving]) button")].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
};

test("Chat Review renders full linked mail, cc/account/subject/recipientWarning, empty [] staged files without stale fallback, and non-clobbering crvEdit", async () => {
	filesMap.RCRV1 = { files: [], canAttach: true, library: false, editable: true, tracked: true, attachIssues: [] };
	filesMap.RLM01 = { files: [{ name: "브로셔.pdf", size: "50KB" }], canAttach: true, library: false, editable: true, tracked: true, attachIssues: ["첨부파일이 맞는지 확인해 주세요"] };

	const crvComment = {
		item: "comment:RCRV1", ref: "RCRV1", kind: "comment", app: "instagram", label: "인스타그램", conv: "comment:ig:10", at: NOW, can,
		original: { who: "독자A", text: "브로셔 메일로 주세요" },
		draft: {
			state: "pending", toLabel: "대상", to: "독자A", cc: ["copy@example.com"], accountHeld: true, subject: "답글 제목",
			recipientWarning: "도메인 철자를 확인하세요", text: "메일로 보내드렸어요", hash: "h-crv-1",
			attachments: [{ name: "stale.pdf", size: "9KB" }],
			mail: {
				ref: "RLM01", to: "reader@example.com", cc: ["team@example.com"], account: "sales@example.com",
				subject: "브로셔 송부", text: "요청하신 브로셔를 보냅니다.", attachments: [{ name: "브로셔.pdf", size: "50KB" }],
				attachIssues: ["본문 언급 파일을 확인하세요"], recipientWarning: "메일 주소 확인 필요",
			},
		},
	};

	items = [crvComment];
	await view.evaluate(`(async () => { await loadChunk("chat-review"); await raLoad(); go("chat", MAIN); $("#v-chat").classList.remove("mail-open", "canvas-open", "in-pane", "pv-on"); CRV.ref = "RCRV1"; CRV.sig = ""; crvSync(true); })()`);
	await waitFor(`DRF.st.RCRV1 && DRF.st.RLM01`);
	await run(`CRV.sig = ""; crvSync(true)`);

	const desk = await ev<any>(`(() => {
		const p = document.querySelector("#chat-review-pane");
		const lm = p.querySelector(".dr-mailpart");
		return {
			meta: [...p.querySelectorAll(".crv-mrow")].map(r => r.textContent),
			warn: p.querySelector(".crv-warn")?.textContent || "",
			atts: p.querySelectorAll(".crv-att").length,
			lmText: lm?.textContent || "",
			lmWarn: [...(lm?.querySelectorAll(".dr-warn") || [])].map(w => w.textContent),
		};
	})()`);
	expect(desk.meta.join("|")).toContain("copy@example.com");
	expect(desk.meta.join("|")).toContain("계정이 아직 정해지지 않았어요");
	expect(desk.meta.join("|")).toContain("답글 제목");
	expect(desk.warn).toContain("도메인 철자를 확인하세요");
	expect(desk.atts).toBe(0);
	expect(desk.lmText).toContain("reader@example.com");
	expect(desk.lmText).toContain("team@example.com");
	expect(desk.lmText).toContain("sales@example.com");
	expect(desk.lmText).toContain("브로셔 송부");
	expect(desk.lmText).toContain("요청하신 브로셔를 보냅니다.");
	expect(desk.lmText).toContain("브로셔.pdf");
	expect(desk.lmWarn.join("|")).toContain("메일 주소 확인 필요");
	expect(desk.lmWarn.join("|")).toContain("첨부파일이 맞는지 확인해 주세요");

	// crvEdit preserves composer value & localStorage draft while opening inline fix controls
	await run(`(() => {
		localStorage.setItem("dotz_draft_main", "임시 작성글");
		ta.value = "사용자가 입력한 글";
		CRV.sig = ""; crvSync(true);
		document.querySelector('#chat-review-pane [data-k="crv-edit"]').click();
	})()`);
	await waitFor(`!!document.querySelector('#chat-review-pane [data-k="fix-text"]')`);
	expect(await ev(`[ta.value, localStorage.getItem("dotz_draft_main"), document.querySelector('#chat-review-pane [data-k="fix-text"]').value]`)).toEqual(["사용자가 입력한 글", "임시 작성글", "메일로 보내드렸어요"]);
	await run(`document.querySelector('#chat-review-pane [data-k="fix-close"]').click()`);
	await waitFor(`!document.querySelector('#chat-review-pane [data-k="fix-text"]')`);
});

test("Chat Review runs drfSure on webmail, labels mail_claim_unsent with send_reply_only, and disables crv-edit when non-editable", async () => {
	filesMap.RWM01 = { files: [{ name: "안내.pdf", size: "12KB" }], canAttach: false, library: false, editable: true, tracked: true, attachIssues: [] };
	const crvWebmail = {
		item: "mail:RWM01", ref: "RWM01", kind: "webmail", app: "mail-web", label: "웹메일", conv: "mail:RWM01", at: NOW, can,
		draft: { state: "pending", toLabel: "받는이", to: "cust@example.com", subject: "웹메일 회신", text: "첨부 보냅니다", hash: "h-wm-1", attachments: [{ name: "안내.pdf", size: "12KB" }] },
	};
	const crvClaim = {
		item: "comment:RCLM2", ref: "RCLM2", kind: "comment", app: "site", label: "사이트", conv: "comment:site:1", at: NOW - 20,
		can: { send: true, revise: false, edit: false, drop: true, restore: false },
		draft: { state: "pending", toLabel: "대상", to: "독자B", text: "메일로 보냈습니다", hash: "h-clm-2" },
		send: { state: "failed", at: NOW, reason: { code: "mail_claim_unsent", text: "메일 초안 없음" }, safeToAuto: false, attempts: 1, actions: ["send", "send_as_is"] },
	};
	items = [crvWebmail, crvClaim];
	await view.evaluate(`(async () => { await raLoad(); go("chat", MAIN); $("#v-chat").classList.remove("mail-open", "canvas-open", "in-pane", "pv-on"); CRV.ref = "RWM01"; CRV.sig = ""; crvSync(true); })()`);
	await waitFor(`!!document.querySelector('#chat-review-pane [data-k="crv-send"]')`);

	await run(`document.querySelector('#chat-review-pane [data-k="crv-send"]').click()`);
	await dlgClick("취소");
	await waitFor(`!document.querySelector("dialog[open]") && !RA.confirming.has("RWM01")`);
	expect(posts).toHaveLength(0);

	await run(`document.querySelector('#chat-review-pane [data-k="crv-send"]').click()`);
	const sentWm = nextPost();
	await dlgClick("그래도 보내기");
	await sentWm;
	await waitFor(`!RA.busy.has("RWM01")`);
	expect(posts.at(-1)).toMatchObject({ path: "/api/reply/act", body: { ref: "RWM01", action: "send" } });

	// mail_claim_unsent uses TX("reply.send_reply_only") and sends reply-only; non-editable/revisable item disables crv-edit
	await run(`CRV.ref = "RCLM2"; CRV.sig = ""; crvSync(true)`);
	expect(await ev(`document.querySelector('#chat-review-pane [data-k="send-as-is"]').textContent`)).toBe("답글만 그대로 보내기");
	expect(await ev(`document.querySelector('#chat-review-pane [data-k="fix"]')?.disabled ?? false`)).toBe(false);
	await run(`document.querySelector('#chat-review-pane [data-k="send-as-is"]').click()`);
	await waitFor(`!RA.busy.has("RCLM2")`);
	expect(posts.at(-1)).toMatchObject({ path: "/api/reply/act", body: { ref: "RCLM2", action: "send", part: "reply", asIs: true } });

	// Non-editable + non-revisable item disables [data-k="crv-edit"]
	items = [{ item: "mail:RLOCK1", ref: "RLOCK1", kind: "mail", app: "mail", label: "메일", conv: "mail:RLOCK1", at: NOW, can: { send: true, revise: false, edit: false, drop: true, restore: false }, draft: { state: "pending", toLabel: "받는이", to: "a@example.com", text: "잠긴 초안" } }];
	await view.evaluate(`(async () => { await raLoad(); CRV.ref = "RLOCK1"; CRV.sig = ""; crvSync(true); })()`);
	expect(await ev(`document.querySelector('#chat-review-pane [data-k="crv-edit"]').disabled`)).toBe(true);
});

test("Chat Review mobile (390px) renders draft meta, empty [] staged files, and linked mail", async () => {
	filesMap.RCRV1 = { files: [], canAttach: true, library: false, editable: true, tracked: true, attachIssues: [] };
	filesMap.RLM01 = { files: [{ name: "브로셔.pdf", size: "50KB" }], canAttach: true, library: false, editable: true, tracked: true, attachIssues: ["첨부파일이 맞는지 확인해 주세요"] };
	items = [{
		item: "comment:RCRV1", ref: "RCRV1", kind: "comment", app: "instagram", label: "인스타그램", conv: "comment:ig:10", at: NOW, can,
		original: { who: "독자A", text: "브로셔 메일로 주세요" },
		draft: {
			state: "pending", toLabel: "대상", to: "독자A", cc: ["copy@example.com"], accountHeld: true, subject: "답글 제목",
			recipientWarning: "도메인 철자를 확인하세요", text: "메일로 보내드렸어요", hash: "h-crv-1",
			attachments: [{ name: "stale.pdf", size: "9KB" }],
			mail: { ref: "RLM01", to: "reader@example.com", cc: ["team@example.com"], account: "sales@example.com", subject: "브로셔 송부", text: "요청하신 브로셔를 보냅니다.", attachments: [{ name: "브로셔.pdf", size: "50KB" }] },
		},
	}];
	const vMob = await hub.view({ width: 390, height: 844 });
	await vMob.navigate(`${hub.origin}/`);
	await waitOn(vMob, `typeof crvSync === "function" && RA.loaded`);
	const mOn = on(vMob);
	await vMob.evaluate(`(async () => { await loadChunk("chat-review"); await raLoad(); go("chat", MAIN); $("#v-chat").classList.remove("mail-open", "canvas-open", "in-pane", "pv-on"); CRV.ref = "RCRV1"; CRV.sig = ""; crvSync(true); })()`);
	await mOn.waitFor(`DRF.st.RCRV1 && DRF.st.RLM01`);
	await mOn.run(`CRV.sig = ""; crvSync(true)`);
	const mob = await mOn.ev<any>(`(() => {
		const s = document.querySelector("#chat-review-sheet");
		return {
			meta: [...s.querySelectorAll(".crv-mrow")].map(r => r.textContent),
			atts: s.querySelectorAll(".crv-m-att").length,
			lmText: s.querySelector(".dr-mailpart")?.textContent || "",
		};
	})()`);
	expect(mob.meta.join("|")).toContain("copy@example.com");
	expect(mob.meta.join("|")).toContain("답글 제목");
	expect(mob.atts).toBe(0);
	expect(mob.lmText).toContain("team@example.com");
	expect(mob.lmText).toContain("요청하신 브로셔를 보냅니다.");
});

test("Home Hub renders metadata & linked mail details, guards sends with drfSure, resets 409 state cleanly, opens inline pick_account/files, and labels mail_claim_unsent", async () => {
	filesMap.RHH1 = { files: [{ name: "계약서.pdf", size: "80KB" }], canAttach: false, library: false, editable: true, tracked: true, attachIssues: [] };
	filesMap.RHL1 = { files: [{ name: "요청.pdf", size: "20KB" }], canAttach: true, library: false, editable: true, tracked: true, attachIssues: ["첨부 누락 위험"] };
	filesMap.RHH2 = { files: [], canAttach: true, library: false, editable: true, tracked: true, attachIssues: [] };

	const hhWebmail = {
		item: "mail:RHH1", ref: "RHH1", kind: "webmail", app: "mail-web", label: "웹메일", conv: "mail:RHH1", at: NOW, can,
		draft: {
			state: "pending", toLabel: "받는이", to: "ceo@example.com", cc: ["cfo@example.com"], account: "biz@example.com", accounts: ["biz@example.com", "alt@example.com"],
			recipientWarning: "수신자 오타 의심", text: "계약서 확인 부탁드립니다", hash: "hh-1", attachments: [{ name: "계약서.pdf", size: "80KB" }],
		},
	};
	const hhLinked = {
		item: "comment:DHH2", ref: "DHH2", kind: "comment", app: "youtube", label: "유튜브", conv: "comment:yt:1", at: NOW - 10, can,
		draft: {
			state: "pending", toLabel: "대상", to: "구독자", cc: ["cc1@example.com"], accountHeld: true, recipientWarning: "댓글 수신자 주의",
			text: "자료 보냈습니다", hash: "hh-2",
			mail: {
				ref: "RHL1", to: "sub@example.com", cc: ["helper@example.com"], account: "ytmail@example.com",
				subject: "유튜브 자료", text: "자료 전달드려요", attachments: [{ name: "요청.pdf", size: "20KB" }],
				attachIssues: ["첨부 누락 위험"], recipientWarning: "메일 수신자 주의",
			},
		},
	};
	const hhClaim = {
		item: "comment:DHHCLM", ref: "DHHCLM", kind: "comment", app: "site", label: "인디사이트", conv: "comment:s:1", at: NOW - 20, can,
		draft: { state: "pending", toLabel: "대상", to: "독자C", text: "메일 발송 완료", hash: "hh-3" },
		send: { state: "failed", at: NOW, reason: { code: "mail_claim_unsent", text: "메일 미발송" }, safeToAuto: false, attempts: 1, actions: ["send", "send_as_is"] },
	};

	items = [hhWebmail, hhLinked, hhClaim];
	await view.evaluate(`(async () => { await raLoad(); go("home"); HUB.filter = "approval"; HUB.selectedId = "ap:|RHH1"; hubRepaint(true); })()`);
	await waitFor(`DRF.st.RHH1`);

	const rhhText = await ev<string>(`document.querySelector("#home-hub .hub-detail")?.textContent || ""`);
	expect(rhhText).toContain("cfo@example.com");
	expect(rhhText).toContain("biz@example.com");
	expect(rhhText).toContain("수신자 오타 의심");

	// Sending webmail with !canAttach + recipientWarning prompts confirmation dialogs
	await run(`document.querySelector("#home-hub .hub-btn-send").click()`);
	await dlgClick("취소");
	expect(posts).toHaveLength(0);

	// 409 changed resets HUB.draftText & HUB.draftHash cleanly to fresh server draft
	await run(`document.querySelector("#home-hub .hub-btn-edit").click()`);
	await waitFor(`!!document.querySelector("#hub-draft-editor") && !!document.querySelector('#home-hub [data-k="pick-account"]')`);
	// inline recipient + account picker (selectButton) and file attach controls are present inside Home Hub edit mode
	expect(await ev(`!!document.querySelector('#home-hub .dr-recv') && !!document.querySelector('#home-hub [data-row="cc"] .dr-rc-add') && !!document.querySelector('#home-hub .dr-files')`)).toBe(true);

	actMode = "changed";
	changedItem = { ...hhWebmail, draft: { ...hhWebmail.draft, text: "서버에서 바뀐 최신 글", hash: "hh-1-v2" } };
	await run(`const ed = document.querySelector("#hub-draft-editor"); ed.value = "로컬에서 쓰던 글"; ed.dispatchEvent(new Event("input")); document.querySelector("#home-hub .hub-btn-save").click()`);
	await waitFor(`!HUB.busyId && HUB.draftHash === "hh-1-v2"`);
	expect(await ev(`[HUB.draftText, document.querySelector("#hub-draft-editor").value]`)).toEqual(["서버에서 바뀐 최신 글", "서버에서 바뀐 최신 글"]);
	actMode = "ok";

	// Inline pick-account change posts recipients.account in edit save
	await run(`document.querySelector('#home-hub [data-k="pick-account"]').click()`);
	await waitFor(`document.querySelectorAll(".menu .mi").length >= 2`);
	await run(`[...document.querySelectorAll(".menu .mi")].find(b => b.textContent.includes("alt@example.com")).click()`);
	await run(`document.querySelector("#home-hub .hub-btn-save").click()`);
	await waitFor(`!HUB.busyId && !HUB.editingId`);
	expect(posts.at(-1)).toMatchObject({ path: "/api/reply/act", body: { ref: "RHH1", action: "edit", recipients: { account: "alt@example.com" }, hash: "hh-1-v2" } });

	// Linked mail card shows cc, account, attachIssues, recipientWarning and prompts on send
	await run(`HUB.selectedId = "ap:|DHH2"; hubRepaint(true)`);
	await waitFor(`!!document.querySelector("#home-hub .hub-linked-mail")`);
	const dhhText = await ev<string>(`document.querySelector("#home-hub .hub-detail")?.textContent || ""`);
	expect(dhhText).toContain("cc1@example.com");
	expect(dhhText).toContain("댓글 수신자 주의");
	expect(dhhText).toContain("helper@example.com");
	expect(dhhText).toContain("ytmail@example.com");
	expect(dhhText).toContain("메일 수신자 주의");
	expect(dhhText).toContain("첨부 누락 위험");

	// mail_claim_unsent button label on Home Hub
	await run(`HUB.selectedId = "ap:|DHHCLM"; hubRepaint(true)`);
	expect(await ev(`document.querySelector('#home-hub button[data-k="send-as-is"]').textContent`)).toBe("답글만 그대로 보내기");
});

test("Chat Review (desktop & mobile) and Home Hub allow direct attachment removal and attachment-only edit when body is unchanged", async () => {
	filesMap.RATT1 = {
		files: [
			{ name: "a.pdf", size: "10KB", bytes: 10240 },
			{ name: "b.pdf", size: "20KB", bytes: 20480 },
		],
		canAttach: true,
		library: false,
		editable: true,
		tracked: true,
		attachIssues: [],
	};
	const mailDraft = {
		item: "mail:RATT1",
		ref: "RATT1",
		kind: "mail",
		app: "mail",
		label: "메일",
		conv: "mail:RATT1",
		at: NOW,
		can,
		draft: {
			state: "pending",
			toLabel: "받는이",
			to: "kim@example.com",
			subject: "Re: 자료",
			text: "자료 보내드립니다.",
			hash: "h-att-1",
			attachments: [{ name: "a.pdf", size: "10KB" }, { name: "b.pdf", size: "20KB" }],
		},
	};
	items = [mailDraft];
	await view.evaluate(`(async () => { await raLoad(); go("chat", MAIN); $("#v-chat").classList.remove("mail-open", "canvas-open", "in-pane", "pv-on"); CRV.ref = "RATT1"; CRV.sig = ""; crvSync(true); })()`);
	await waitFor(`DRF.st.RATT1 && document.querySelectorAll('#chat-review-pane [data-k="crv-att-remove"]').length === 2`);

	const pDesk = nextPost();
	await run(`document.querySelector('#chat-review-pane [data-k="crv-att-remove"]').click()`);
	await pDesk;
	await waitFor(`!RA.busy.has("RATT1")`);
	expect(posts.at(-1)).toMatchObject({
		path: "/api/reply/act",
		body: { ref: "RATT1", action: "edit", files: { remove: [{ at: 0, name: "a.pdf", size: 10240 }] }, hash: "h-att-1" },
	});
	expect(posts.at(-1)!.body.text).toBeUndefined();

	const vMob = await hub.view({ width: 390, height: 844 });
	await vMob.navigate(`${hub.origin}/`);
	await waitOn(vMob, `typeof crvSync === "function" && RA.loaded`);
	const mOn = on(vMob);
	await vMob.evaluate(`(async () => { await raLoad(); go("chat", MAIN); $("#v-chat").classList.remove("mail-open", "canvas-open", "in-pane", "pv-on"); CRV.ref = "RATT1"; CRV.sig = ""; crvSync(true); })()`);
	await mOn.waitFor(`DRF.st.RATT1 && document.querySelectorAll('#chat-review-sheet [data-k="crv-att-remove"]').length === 2`);
	const pMob = nextPost();
	await mOn.run(`document.querySelector('#chat-review-sheet [data-k="crv-att-remove"]').click()`);
	await pMob;
	expect(posts.at(-1)).toMatchObject({
		path: "/api/reply/act",
		body: { ref: "RATT1", action: "edit", files: { remove: [{ at: 0, name: "a.pdf", size: 10240 }] }, hash: "h-att-1" },
	});

	items = [{ ...mailDraft, draft: { ...mailDraft.draft, text: "" } }];
	await view.evaluate(`(async () => { await raLoad(); go("home"); HUB.filter = "approval"; HUB.selectedId = "ap:|RATT1"; hubRepaint(true); })()`);
	await waitFor(`DRF.st.RATT1 && !!document.querySelector("#home-hub .hub-btn-edit")`);
	await run(`document.querySelector("#home-hub .hub-btn-edit").click()`);
	await waitFor(`document.querySelectorAll("#home-hub .dr-x").length === 2`);
	await run(`document.querySelector("#home-hub .dr-x").click()`);
	expect(await ev(`document.querySelector("#home-hub .hub-btn-save").disabled`)).toBe(false);
	const pHome = nextPost();
	await run(`document.querySelector("#home-hub .hub-btn-save").click()`);
	await pHome;
	expect(posts.at(-1)).toMatchObject({
		path: "/api/reply/act",
		body: { ref: "RATT1", action: "edit", files: { remove: [{ at: 0, name: "a.pdf", size: 10240 }] }, hash: "h-att-1" },
	});
	expect(posts.at(-1)!.body.text).toBeUndefined();
});
