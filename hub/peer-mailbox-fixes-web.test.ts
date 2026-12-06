import { afterAll, beforeEach, expect, test } from "bun:test";
import { fakeHub, idleState, json, on } from "./test-web.ts";

const PEER_URL = "http://mini.peer.test";
const PEER = { name: "작업맥", url: PEER_URL };
const ago = new Date(Date.now() - 60_000).toISOString();

const fyiState = new Map<string, { reply: string; unreplied: boolean }>([["mail:m1", { reply: "needs", unreplied: true }], ["mail:m2", { reply: "needs", unreplied: true }]]);
const localFyiBody: any[] = [];
const peerActs: any[] = [];
let onPeerAct: (() => void) | null = null;
const nextPeerAct = () => new Promise<void>(r => (onPeerAct = r));

const hub = fakeHub({
	state: idleState(),
	api: async (req, url) => {
		if (url.pathname === "/api/notices") return json({ items: [], unread: 0 });
		if (url.pathname === "/api/reply/queue") return json({ items: [], counts: {}, triageMin: 1, undoSec: 10 });
		if (url.pathname === "/api/monitors") return json({ items: [] });
		if (url.pathname === "/api/peers") return json([{ name: "로컬", url: hub.origin, self: true, online: true }, { name: PEER.name, url: PEER_URL, self: false, online: true }]);
		if (url.pathname === "/api/machine") return json({ name: "로컬", custom: "", default: "로컬" });
		if (url.pathname === "/api/integrations") return json({ items: [{ key: "mail", app: "mail", label: "메일", icon: "mail", kind: "app", conv: ["mail:"], needs: { drafts: 0, unread: 2, sentToday: 0 } }] });
		if (url.pathname === "/api/monitoring/peers") {
			return json([{
				name: PEER.name, url: PEER.url, online: true, stale: false,
				items: {
					monitors: [], notices: [],
					integrations: [{ key: "mail", app: "mail", label: "메일", icon: "mail", kind: "app", conv: ["mail:"], needs: { drafts: 0, unread: 1, sentToday: 0 } }],
					conversations: [{ target: "mail:p1", unread: 1, read: null, mail: { subject: "피어 메일 제목", from: "Alice <alice@example.com>", to: "me@example.com, Kim <kim@example.com>", cc: "Park <park@example.com>", source: "acme", at: ago, summary: "요약", read: false, can: [] }, last: { ts: ago, text: "피어 메일 제목", from: "bot" } }],
				},
			}]);
		}
		if (url.pathname === "/api/conversations") {
			return json({
				items: ["mail:m1", "mail:m2"].map(t => ({
					target: t, unread: 1, read: null,
					mail: { subject: `메일 ${t}`, from: "a@example.com", at: ago, summary: "s", read: false, ...(fyiState.get(t)!) },
					last: { ts: ago, text: `메일 ${t}`, from: "bot" },
				})),
			});
		}
		if (url.pathname === "/api/mail/fyi" && req.method === "POST") {
			const b = await req.json();
			localFyiBody.push(b);
			fyiState.set("mail:m2", { reply: b.on === false ? "needs" : "fyi", unreplied: b.on === false });
			// Server returns already-prefixed key "mail:m1" for failed entry to test non-double-prefixing
			return json({ ok: true, results: [{ key: "mail:m1", ok: false }, { key: "m2", ok: true }] });
		}
		if (url.pathname === "/api/peer/proxy" && req.method === "POST") {
			const b = await req.json();
			peerActs.push({ url: url.searchParams.get("pc"), p: url.searchParams.get("p"), body: b });
			onPeerAct?.(); onPeerAct = null;
			if (b.action === "upload") return json({ files: [{ name: "peer-doc.txt", path: "/peer-uploads/peer-doc.txt", size: 5, type: "text/plain" }] });
			return json({ ok: true, ref: "d-peer-1", key: "compose-peer-1" });
		}
		if (url.pathname === "/api/peer/proxy" && req.method === "GET") {
			const p = url.searchParams.get("p") || "";
			if (p.startsWith("/api/history")) return json({ target: "mail:p1", events: [{ kind: "mail", ts: ago, mail: "p1", conv: "mail:p1", subject: "피어 메일 제목", from: "Alice <alice@example.com>", to: "me@example.com", text: "[mail] 피어 메일 제목\n\n원문\n확인해 주세요." }] });
			return json({});
		}
	},
});

const view = await hub.view({ width: 1280, height: 900 });
afterAll(() => hub.stop());
const { waitFor, ev, run } = on(view);

beforeEach(() => {
	localFyiBody.length = 0;
	peerActs.length = 0;
});

await view.navigate(`${hub.origin}/`);
await waitFor(`typeof mbFyi === "function" && typeof pqAct === "function" && NM.loaded && CONV.has("mail:m1")`);

test("mbFyi handles already-prefixed mail: keys in results without double prefixing", async () => {
	const done = JSON.parse((await view.evaluate(`(async () => JSON.stringify(await mbFyi(["mail:m1", "mail:m2"], true)))()`)) as string);
	expect(done).toEqual(["mail:m2"]);
	// mail:m1 rolled back cleanly to "needs" / unreplied: true; mail:m2 stayed marked fyi
	expect(await ev(`[MAILS.get("mail:m1").reply, MAILS.get("mail:m1").unreplied, MAILS.get("mail:m2").reply, MAILS.get("mail:m2").unreplied]`)).toEqual(["needs", true, "fyi", false]);
});

test("peer mailbox compose, inline reply, and upload route through pqProxy & pqAct mail-compose instead of local gateway", async () => {
	await view.evaluate(`(async () => { await pqLoad(); go("monitoring", ${JSON.stringify(`p:${PEER_URL}|i:mail`)}); })()`);
	await waitFor(`PQ.loaded && typeof MX !== "undefined" && !!MX.it && !!MX.it.pc`);

	// Compose dialog opened in peer mailbox uploads files to peer & submits via mail-compose
	await run(`mbCompose({});`);
	await waitFor(`document.querySelector(".mbox-sheet [data-k=mail-to]")`);
	await run(`(() => {
		const f = document.querySelector(".mbox-sheet [data-k=mail-to]"); f.value = "dest@example.com"; f.dispatchEvent(new Event("input", { bubbles: true }));
		const i = document.querySelector(".mbox-sheet input[type=file]"), dt = new DataTransfer();
		dt.items.add(new File(["hello"], "peer-doc.txt", { type: "text/plain" }));
		i.files = dt.files; i.dispatchEvent(new Event("change"));
	})()`);
	await waitFor(`!!document.querySelector(".mbox-sheet .mbox-chip:not(.wait)")`);
	const compPosted = nextPeerAct();
	await run(`document.querySelector('.mbox-sheet [data-k="mail-compose-save"]').click()`);
	await compPosted;
	await waitFor(`!document.querySelector(".mbox-sheet")`);

	const upAct = peerActs.find(a => a.body.action === "upload");
	const compAct = peerActs.find(a => a.body.action === "mail-compose");
	expect(upAct?.url).toBe(PEER_URL);
	expect(compAct?.url).toBe(PEER_URL);
	expect(compAct?.body.args).toMatchObject({ to: "dest@example.com", attachments: [{ name: "peer-doc.txt", path: "/peer-uploads/peer-doc.txt" }] });

	// Inline reply-all on peer mail routes through mail-compose with reply_to
	peerActs.length = 0;
	await run(`go("monitoring", "c:mail:p1")`);
	await waitFor(`current === "chat" && monCtx === "mail:p1" && !!document.querySelector("#tl .mhd-wrap")`);
	await run(`mbOpenReply("mail:p1", "all")`);
	await waitFor(`document.querySelector('#tl .mbox-reply [data-k="mail-reply-save"]')`);
	const repPosted = nextPeerAct();
	await run(`document.querySelector('#tl .mbox-reply [data-k="mail-reply-save"]').click()`);
	await repPosted;
	expect(peerActs.at(-1)).toMatchObject({
		url: PEER_URL,
		p: "/api/peer/act",
		body: { action: "mail-compose", args: { reply_to: "p1", mode: "all" } },
	});
});

test("pqAct forwards autoMail/mailApp/template for peer comment sources and intent/known for peer Kakao drafts", async () => {
	const routed = JSON.parse((await view.evaluate(`(async () => {
		await loadChunk("comments");
		await loadChunk("kakao");
		const origCm = CM.pc, origKk = KK.pc;
		const peer = ${JSON.stringify(PEER)};
		let cmRes, kkIntent, kkKnownTrue, kkKnownFalse;
		try {
			CM.pc = peer;
			cmRes = pqAct("/api/comments/sources/yt-1", { watch: ["*"], autoDraft: true, autoMail: true, mailApp: "mail-2", template: { reply: "감사", mail: "자료" } });
			KK.pc = peer;
			kkIntent = pqAct("/api/kakao/chat/r1/draft", { intent: "일정 물어봐 줘" });
			kkKnownTrue = pqAct("/api/kakao/chat/r1/draft", { known: true });
			kkKnownFalse = pqAct("/api/kakao/chat/r1/draft", { known: false });
		} finally {
			CM.pc = origCm;
			KK.pc = origKk;
		}
		return JSON.stringify({ cmRes, kkIntent, kkKnownTrue, kkKnownFalse });
	})()`)) as string);

	expect(routed.cmRes).toEqual({
		pc: PEER,
		action: "comments",
		args: { op: "source", key: "yt-1", watch: ["*"], autoDraft: true, autoMail: true, mailApp: "mail-2", template: { reply: "감사", mail: "자료" } },
	});
	expect(routed.kkIntent).toEqual({ pc: PEER, action: "kakao", args: { op: "draft", chatId: "r1", intent: "일정 물어봐 줘" } });
	expect(routed.kkKnownTrue).toEqual({ pc: PEER, action: "kakao", args: { op: "draft", chatId: "r1", known: true } });
	expect(routed.kkKnownFalse).toEqual({ pc: PEER, action: "kakao", args: { op: "draft", chatId: "r1", known: false } });
});
