import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { routeNetworkOwner, routeNetworkPublic, type NetworkRouteDeps } from "./routes-network.ts";
import { APP_CHUNKS, appAsset, bundle, chunkBundle, indexPage } from "./webapp.ts";

const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";

const ALICE_DIR = mkdtempSync(join(tmpdir(), "net-web-alice-"));
const BOB_DIR = mkdtempSync(join(tmpdir(), "net-web-bob-"));

const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
const enc = new TextEncoder();
let sseSeq = 1;

function broadcastAlice(ev: unknown) {
	const frame = enc.encode(`id: ${sseSeq++}\ndata: ${JSON.stringify(ev)}\n\n`);
	for (const ctrl of sseClients) {
		try {
			ctrl.enqueue(frame);
		} catch (err) {
			void err;
			sseClients.delete(ctrl);
		}
	}
}

const aliceDeps: NetworkRouteDeps = {
	dataDir: ALICE_DIR,
	broadcast: broadcastAlice,
	defaultName: "Alice",
};

const bobDeps: NetworkRouteDeps = {
	dataDir: BOB_DIR,
	broadcast: () => undefined,
	defaultName: "Bob",
};

const bobServer = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(req) {
		const url = new URL(req.url);
		const pub = await routeNetworkPublic(req, url, bobDeps);
		if (pub) return pub;
		const own = await routeNetworkOwner(req, url, bobDeps);
		if (own) return own;
		return new Response("not found", { status: 404 });
	},
});

const aliceServer = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		const url = new URL(req.url);
		const p = url.pathname;
		if (p === "/") return indexPage(req);
		const asset = appAsset(req, p);
		if (asset) return asset;
		if (p === "/api/events") {
			let ctrlRef: ReadableStreamDefaultController<Uint8Array> | null = null;
			const stream = new ReadableStream<Uint8Array>({
				start(ctrl) {
					ctrlRef = ctrl;
					sseClients.add(ctrl);
					ctrl.enqueue(enc.encode(`event: reset\nid: ${sseSeq++}\ndata: {}\n\n`));
				},
				cancel() {
					if (ctrlRef) sseClients.delete(ctrlRef);
				},
			});
			return new Response(stream, {
				headers: {
					"Content-Type": "text/event-stream",
					"Cache-Control": "no-cache",
					Connection: "keep-alive",
				},
			});
		}
		const pub = await routeNetworkPublic(req, url, aliceDeps);
		if (pub) return pub;
		const own = await routeNetworkOwner(req, url, aliceDeps);
		if (own) return own;
		if (p === "/api/state") {
			return Response.json({ name: "dotz", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {} });
		}
		if (p === "/api/spaces") return Response.json({ items: [], errors: [] });
		if (p === "/api/spaces/proactive") return Response.json({ promotion: null, followups: [] });
		if (p === "/api/history") return Response.json({ target: url.searchParams.get("target"), events: [] });
		if (p === "/api/activity") return Response.json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return Response.json({ items: [] });
		if (p === "/api/notices") return Response.json({ unread: 0, items: [] });
		if (p === "/api/apps") return Response.json({ items: [], errors: [] });
		return p.startsWith("/api/") ? Response.json({}) : new Response("not found", { status: 404 });
	},
});

const aliceBase = `http://127.0.0.1:${aliceServer.port}`;
const bobBase = `http://127.0.0.1:${bobServer.port}`;

async function apiJson(base: string, path: string, method = "GET", body?: unknown) {
	const res = await fetch(`${base}${path}`, {
		method,
		headers: body !== undefined ? { "content-type": "application/json" } : undefined,
		body: body !== undefined ? JSON.stringify(body) : undefined,
		signal: AbortSignal.timeout(5000),
	});
	return { status: res.status, data: (await res.json()) as Record<string, any> };
}

const views: InstanceType<typeof Bun.WebView>[] = [];
afterAll(() => {
	for (const v of views) v.close();
	for (const ctrl of sseClients) {
		try {
			ctrl.close();
		} catch (err) {
			void err;
		}
	}
	sseClients.clear();
	aliceServer.stop(true);
	bobServer.stop(true);
	rmSync(ALICE_DIR, { recursive: true, force: true });
	rmSync(BOB_DIR, { recursive: true, force: true });
	if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
	else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
});

const waitOn = (v: InstanceType<typeof Bun.WebView>, expr: string, ms = 10_000) =>
	v.evaluate(`new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("timeout: " + ${JSON.stringify(expr)})), ${ms}); const tick = () => { let ok = false; try { ok = !!(${expr}); } catch (e) { void e; } if (ok) { clearTimeout(t); res(true); } else requestAnimationFrame(tick); }; tick(); })`);

const get = async <T>(v: InstanceType<typeof Bun.WebView>, body: string): Promise<T> =>
	JSON.parse((await v.evaluate(`JSON.stringify((() => { ${body} })())`)) as string) as T;

describe("network bundle & lazy chunk", () => {
	test("main bundle stays under gzip budgets and network chunk builds cleanly", () => {
		const jsGzip = gzipSync(Buffer.from(bundle("js").text)).byteLength;
		const cssGzip = gzipSync(Buffer.from(bundle("css").text)).byteLength;
		expect(jsGzip).toBeLessThanOrEqual(500 * 1024);
		expect(cssGzip).toBeLessThanOrEqual(100 * 1024);
		expect(APP_CHUNKS.network).toEqual({
			js: ["30-network.js", "30-network-views.js"],
			css: ["28-network.css"],
		});
		const netJs = chunkBundle("network", "js");
		const netCss = chunkBundle("network", "css");
		expect(netJs?.text).toContain("netLive");
		expect(netJs?.text).toContain("netApprovalCard");
		expect(netCss?.text).toContain(".net-approval.att");
	});
});

describe("network UI E2E in headless WebView", () => {
	test("desktop 1280px: safety number approval, policy sheet, A2A transcript, inline approval, intervention, SSE live update", async () => {
		const aMe = await apiJson(aliceBase, "/api/network/me", "PATCH", { displayName: "Alice", directUrl: aliceBase });
		expect(aMe.status).toBe(200);
		const bMe = await apiJson(bobBase, "/api/network/me", "PATCH", { displayName: "Bob", directUrl: bobBase });
		expect(bMe.status).toBe(200);

		const inv = await apiJson(aliceBase, "/api/network/invites", "POST", { note: "테스트 초대" });
		expect(inv.status).toBe(201);
		const acc = await apiJson(bobBase, "/api/network/invites/accept", "POST", { code: inv.data.code });
		expect(acc.status).toBe(201);
		expect(acc.data.delivery).toEqual({ ok: true, via: "direct" });

		const v = new Bun.WebView({ width: 1280, height: 900 });
		views.push(v);
		await v.navigate(`${aliceBase}/#spaces`);
		await waitOn(v, `current === "spaces" && !!document.querySelector("#v-spaces .sp-net-btn")`);
		await v.evaluate(`(document.querySelector("#v-spaces .sp-net-btn").click(), 0)`);
		await waitOn(v, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded`);

		await v.evaluate(`(document.querySelector('[data-net-tab="contacts"]').click(), 0)`);
		await waitOn(v, `document.querySelectorAll(".net-pending-row").length === 1`);

		const pendingInfo = await get<{ name: string; safety: string }>(
			v,
			`const row = document.querySelector(".net-pending-row");
			return {
				name: row.querySelector(".hd").textContent,
				safety: row.querySelector(".net-safety-code").textContent,
			};`,
		);
		expect(pendingInfo.name).toBe("Bob");
		expect(pendingInfo.safety).toMatch(/^\d{4}(-\d{4}){5}$/);

		await v.evaluate(`(document.querySelector('.net-pending-row [data-net-act="approve-contact"]').click(), 0)`);
		await waitOn(v, `document.querySelectorAll(".net-list-active .net-crow").length === 1 && document.querySelectorAll(".net-pending-row").length === 0`);

		await v.evaluate(`(document.querySelector('.net-list-active [data-net-act="open-policy"]').click(), 0)`);
		await waitOn(v, `!!document.querySelector('dialog[open] .net-safety-num')`);
		const policySafety = await get<string>(v, `return document.querySelector('dialog[open] .net-safety-num').textContent;`);
		expect(policySafety).toBe(pendingInfo.safety);
		await v.evaluate(`(document.querySelector('dialog[open] [data-k="net-scope:preferences"]').click(), 0)`);
		await v.evaluate(`(document.querySelector('dialog[open] .dact .btn.pri').click(), 0)`);
		await waitOn(v, `!document.querySelector('dialog[open]') && NET.contacts[0].policy.preferences === true`);

		await v.evaluate(`(document.querySelector('.net-list-active [data-net-act="start-chat"]').click(), 0)`);
		await waitOn(v, `!!document.querySelector('dialog[open] input.fi')`);
		await v.evaluate(`(() => {
			const d = document.querySelector('dialog[open]');
			d.querySelector('input.fi').value = "주말 저녁 약속";
			d.querySelector('textarea.fi').value = "토요일 저녁 7시 가능할까요?";
			d.querySelector('.dact .btn.pri').click();
		})()`);
		await waitOn(v, `!document.querySelector('dialog[open]') && !!document.querySelector('.net-detail-card')`);

		const threadId = await get<string>(v, `return NET.selThread;`);
		expect(threadId).toBeTruthy();

		const bobSend = await apiJson(bobBase, `/api/network/threads/${encodeURIComponent(threadId)}/send`, "POST", {
			text: "토요일 오후 7시 강남역으로 확정할까요?",
			kind: "proposal",
		});
		expect(bobSend.status).toBe(200);

		await waitOn(v, `!!document.querySelector('.net-approval.att') && document.querySelectorAll('.net-msg-peer').length === 1`);
		const approvalInfo = await get<{ summary: string; draft: string }>(
			v,
			`const card = document.querySelector('.net-approval.att');
			return {
				summary: card.querySelector('.net-apr-sum').textContent,
				draft: card.querySelector('.net-apr-ta').value,
			};`,
		);
		expect(approvalInfo.summary).toContain("강남역");
		expect(approvalInfo.draft).toBe("");

		await v.evaluate(`(() => {
			const ta = document.querySelector('.net-approval.att .net-apr-ta');
			ta.value = "좋아요, 토요일 7시 강남역 10번 출구에서 봬요!";
			ta.dispatchEvent(new Event("input", { bubbles: true }));
			document.querySelector('[data-net-act="approve-send"]').click();
		})()`);
		await waitOn(v, `!document.querySelector('.net-approval.att') && NET.detail.status === "active"`);

		await v.evaluate(`(() => {
			const inp = document.querySelector('.net-compose-in');
			inp.value = "혹시 채식 메뉴도 있는지 확인 부탁해요";
			inp.dispatchEvent(new Event("input", { bubbles: true }));
			document.querySelector('[data-net-act="send-intervention"]').click();
		})()`);
		await waitOn(v, `[...document.querySelectorAll('.net-msg-owner .net-msg-body')].some(n => n.textContent.includes("채식 메뉴"))`);

		await v.evaluate(`(document.querySelector('[data-net-act="thread-pause"]').click(), 0)`);
		await waitOn(v, `NET.detail.status === "paused" && !!document.querySelector('[data-net-act="thread-resume"]')`);
		await v.evaluate(`(document.querySelector('[data-net-act="thread-resume"]').click(), 0)`);
		await waitOn(v, `NET.detail.status === "active" && !!document.querySelector('[data-net-act="thread-pause"]')`);

		const bobLive = await apiJson(bobBase, `/api/network/threads/${encodeURIComponent(threadId)}/send`, "POST", {
			text: "채식 메뉴 있는 곳으로 알아봤어요!",
			kind: "message",
		});
		expect(bobLive.status).toBe(200);
		await waitOn(v, `[...document.querySelectorAll('.net-msg-peer .net-msg-body')].some(n => n.textContent.includes("채식 메뉴"))`);
	}, 30_000);

	test("mobile 390px: thread list -> tap row opens transcript -> back returns to list", async () => {
		const v = new Bun.WebView({ width: 390, height: 844 });
		views.push(v);
		await v.navigate(`${aliceBase}/#network`);
		await waitOn(v, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded && document.querySelectorAll('.net-trow').length >= 1`);

		const initial = await get<{ openAttr: string; listVisible: boolean; detailVisible: boolean }>(
			v,
			`const split = document.querySelector('.net-split');
			return {
				openAttr: split.dataset.open,
				listVisible: getComputedStyle(document.querySelector('.net-tlist-pane')).display !== "none",
				detailVisible: getComputedStyle(document.querySelector('.net-detail-pane')).display !== "none",
			};`,
		);
		expect(initial).toEqual({ openAttr: "0", listVisible: true, detailVisible: false });

		await v.evaluate(`(document.querySelector('.net-trow').click(), 0)`);
		await waitOn(v, `document.querySelector('.net-split')?.dataset.open === "1" && !!document.querySelector('.net-detail-card')`);

		const opened = await get<{ listVisible: boolean; detailVisible: boolean; backVisible: boolean }>(
			v,
			`return {
				listVisible: getComputedStyle(document.querySelector('.net-tlist-pane')).display !== "none",
				detailVisible: getComputedStyle(document.querySelector('.net-detail-pane')).display !== "none",
				backVisible: getComputedStyle(document.querySelector('.net-back-btn')).display !== "none",
			};`,
		);
		expect(opened).toEqual({ listVisible: false, detailVisible: true, backVisible: true });

		await v.evaluate(`(document.querySelector('.net-back-btn').click(), 0)`);
		await waitOn(v, `document.querySelector('.net-split')?.dataset.open === "0"`);
	}, 30_000);
});
