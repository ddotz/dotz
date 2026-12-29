import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { setQuickTunnelForTest, stopQuickTunnel } from "./net-auto-tunnel.ts";
import { resolveEffectiveNetSettings, saveNetSettings } from "./net-contacts.ts";
import { routeNetworkOwner, routeNetworkPublic, type NetworkRouteDeps } from "./routes-network.ts";
import { createSpace, loadSpaces } from "./spaces.ts";
import { readSpaceSharing, writeSpaceSharing } from "./spaces-sync-core.ts";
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
		await waitOn(v, `!!document.querySelector('dialog[open] details.net-adv')`);
		await v.evaluate(`(document.querySelector('dialog[open] details.net-adv summary').click(), 0)`);
		await waitOn(v, `!!document.querySelector('dialog[open] details.net-adv[open] .net-safety-num')`);
		const policySafety = await get<string>(v, `return document.querySelector('dialog[open] .net-safety-num').textContent;`);
		expect(policySafety).toBe(pendingInfo.safety);
		const meshCheck = await get<{ exists: boolean; familyOn: boolean; friendOff: boolean; toggledOn: boolean }>(
			v,
			`const d = document.querySelector('dialog[open]');
			const sw = () => d.querySelector('[data-k="net-scope:meshRelay"]');
			const exists = !!sw();
			const chips = [...d.querySelectorAll('.net-dlg-chips [role="radio"]')];
			chips[0].click();
			const familyOn = sw().getAttribute("aria-checked") === "true";
			chips[1].click();
			const friendOff = sw().getAttribute("aria-checked") === "false";
			sw().click();
			const toggledOn = sw().getAttribute("aria-checked") === "true";
			return { exists, familyOn, friendOff, toggledOn };`,
		);
		expect(meshCheck).toEqual({ exists: true, familyOn: true, friendOff: true, toggledOn: true });
		await v.evaluate(`(document.querySelector('dialog[open] [data-k="net-scope:preferences"]').click(), 0)`);
		await v.evaluate(`(document.querySelector('dialog[open] .dact .btn.pri').click(), 0)`);
		await waitOn(v, `!document.querySelector('dialog[open]') && NET.contacts[0].policy.preferences === true && !!document.querySelector('[data-net-mesh-pull="1"]')`);
		const desktopPill = await get<{ ready: string; method: string; hasOkDot: boolean; text: string }>(
			v,
			`const p = document.querySelector('[data-net-act="transport-pill"]');
			return { ready: p.dataset.netReady, method: p.dataset.netMethod, hasOkDot: !!p.querySelector('.dot.ok'), text: p.textContent.trim() };`,
		);
		expect(desktopPill).toEqual({ ready: "1", method: "direct", hasOkDot: true, text: "연결됨" });

		const meshBtnDesktop = await get<{ text: string; docOverflow: boolean; viewOverflow: boolean; fits: boolean }>(
			v,
			`const b = document.querySelector('[data-net-mesh-pull="1"]');
			const view = document.querySelector('#v-network');
			return {
				text: b.textContent.trim(),
				docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				viewOverflow: view.scrollWidth > view.clientWidth,
				fits: b.getBoundingClientRect().right <= window.innerWidth + 1,
			};`,
		);
		expect(meshBtnDesktop).toEqual({ text: "새 메시지 확인", docOverflow: false, viewOverflow: false, fits: true });
		await v.evaluate(`(document.querySelector('[data-net-mesh-pull="1"]').click(), 0)`);
		await waitOn(v, `document.querySelector('.snack')?.textContent?.includes("새 메시지가 없어요")`);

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

		const initial = await get<{
			openAttr: string;
			listVisible: boolean;
			detailVisible: boolean;
			meshBtn: boolean;
			docOverflow: boolean;
			viewOverflow: boolean;
			meshFits: boolean;
		}>(
			v,
			`const split = document.querySelector('.net-split');
			const btn = document.querySelector('[data-net-mesh-pull="1"]');
			const view = document.querySelector('#v-network');
			return {
				openAttr: split.dataset.open,
				listVisible: getComputedStyle(document.querySelector('.net-tlist-pane')).display !== "none",
				detailVisible: getComputedStyle(document.querySelector('.net-detail-pane')).display !== "none",
				meshBtn: !!btn && btn.textContent.trim() === "새 메시지 확인",
				docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				viewOverflow: view.scrollWidth > view.clientWidth,
				meshFits: !!btn && btn.getBoundingClientRect().right <= window.innerWidth + 1,
			};`,
		);
		expect(initial).toEqual({
			openAttr: "0",
			listVisible: true,
			detailVisible: false,
			meshBtn: true,
			docOverflow: false,
			viewOverflow: false,
			meshFits: true,
		});

		await v.evaluate(`(document.querySelector('.net-trow').click(), 0)`);
		await waitOn(v, `document.querySelector('.net-split')?.dataset.open === "1" && !!document.querySelector('.net-detail-card')`);

		const opened = await get<{
			listVisible: boolean;
			detailVisible: boolean;
			backVisible: boolean;
			tabHs: number[];
			pillH: number;
			actHs: number[];
			actHitHs: number[];
			composeInH: number;
			composeBtnH: number;
			composeBtnHitH: number;
		}>(
			v,
			`const hitH = e => {
				const b = e.getBoundingClientRect();
				const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
				const hit = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === e || e.contains(t)); };
				const reach = dy => { let n = 0; while (n < 60 && hit(cx, cy + dy * (n + 1))) n++; return n; };
				return reach(-1) + reach(1) + 1;
			};
			const h = e => Math.round(e.getBoundingClientRect().height);
			const tabs = [...document.querySelectorAll('.net-tab')];
			const acts = [...document.querySelectorAll('.net-top-acts .btn')];
			const cIn = document.querySelector('.net-compose-in');
			const cBtn = document.querySelector('.net-compose-btn');
			const actHitHs = acts.map(hitH);
			cBtn.scrollIntoView({ block: "center" });
			return {
				listVisible: getComputedStyle(document.querySelector('.net-tlist-pane')).display !== "none",
				detailVisible: getComputedStyle(document.querySelector('.net-detail-pane')).display !== "none",
				backVisible: getComputedStyle(document.querySelector('.net-back-btn')).display !== "none",
				tabHs: tabs.map(h),
				pillH: h(document.querySelector('.net-conn-pill')),
				actHs: acts.map(h),
				actHitHs,
				composeInH: h(cIn),
				composeBtnH: h(cBtn),
				composeBtnHitH: hitH(cBtn),
			};`,
		);
		expect(opened.listVisible).toBe(false);
		expect(opened.detailVisible).toBe(true);
		expect(opened.backVisible).toBe(true);
		expect(opened.tabHs).toEqual([32, 32]);
		expect(opened.pillH).toBe(32);
		expect(opened.actHs.every(x => x === 32)).toBe(true);
		expect(opened.actHitHs.every(x => x >= 44)).toBe(true);
		expect(opened.composeInH).toBe(40);
		expect(opened.composeBtnH).toBe(40);
		expect(opened.composeBtnHitH).toBeGreaterThanOrEqual(44);

		await v.evaluate(`(document.querySelector('.net-back-btn').click(), 0)`);
		await waitOn(v, `document.querySelector('.net-split')?.dataset.open === "0"`);
	}, 30_000);

	test("zero-friction UX: #connect= prefill, 1-click zero-account auto-connect, QR invite card, and advanced offline relay", async () => {
		const carolDir = mkdtempSync(join(tmpdir(), "net-web-carol-"));
		let allowAutoConnect = false;
		let allowProvision = false;
		let loginCalls = 0;
		const carolDeps: NetworkRouteDeps = {
			dataDir: carolDir,
			broadcast: () => undefined,
			defaultName: "Carol",
			autoConnector: async () => {
				if (!allowAutoConnect) {
					return { ok: false, status: 412, code: "tunnel_tool_missing", error: "cloudflared가 필요해요", installHint: "brew install cloudflared" };
				}
				const url = "https://calm-leaf-7788.trycloudflare.com";
				setQuickTunnelForTest(url);
				return { ok: true, status: 200, url, method: "quick_tunnel" };
			},
			relayProvisioner: {
				status: () => ({ available: true, authenticated: allowProvision, authSource: allowProvision ? "wrangler" : "none" }),
				provision: async dataDir => {
					if (!allowProvision) {
						return { ok: false, status: 412, code: "cf_auth_required", error: "Cloudflare 계정에 먼저 로그인해 주세요", loginHint: "bunx wrangler login" };
					}
					const relayUrl = "https://dotz-net-relay.demo-acct.workers.dev";
					const settings = saveNetSettings(dataDir, { relayUrl, relayOrigin: "auto" });
					return { ok: true, status: 200, relayUrl, settings, effective: resolveEffectiveNetSettings(dataDir) };
				},
				login: async () => {
					loginCalls++;
					return { ok: true, status: 200, started: true, loginHint: "bunx wrangler login" };
				},
			},
		};
		const carolServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const url = new URL(req.url);
				const p = url.pathname;
				if (p === "/") return indexPage(req);
				const asset = appAsset(req, p);
				if (asset) return asset;
				if (p === "/api/events") {
					const stream = new ReadableStream<Uint8Array>({
						start(ctrl) {
							ctrl.enqueue(enc.encode(`event: reset\nid: 1\ndata: {}\n\n`));
						},
					});
					return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
				}
				const pub = await routeNetworkPublic(req, url, carolDeps);
				if (pub) return pub;
				const own = await routeNetworkOwner(req, url, carolDeps);
				if (own) return own;
				if (p === "/api/state") {
					return Response.json({ name: "dotz", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {} });
				}
				if (p === "/api/history") return Response.json({ target: url.searchParams.get("target"), events: [] });
				if (p === "/api/activity") return Response.json({ items: [], more: false, history: false });
				if (p === "/api/conversations") return Response.json({ items: [] });
				if (p === "/api/notices") return Response.json({ unread: 0, items: [] });
				if (p === "/api/apps") return Response.json({ items: [], errors: [] });
				return p.startsWith("/api/") ? Response.json({}) : new Response("not found", { status: 404 });
			},
		});
		const carolBase = `http://127.0.0.1:${carolServer.port}`;
		const bobInv = await apiJson(bobBase, "/api/network/invites", "POST", { note: "해시 테스트" });
		expect(bobInv.status).toBe(201);
		const bobCode = String(bobInv.data.code);

		try {
			const v = new Bun.WebView({ width: 1280, height: 900 });
			views.push(v);
			await v.navigate(`${carolBase}/#connect=${encodeURIComponent(bobCode)}`);
			await waitOn(v, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded && !!document.querySelector('dialog[open] [data-net-preview="1"]')`);

			const previewed = await get<{ name: string; note: string; hasRawTa: boolean; priText: string; hash: string }>(
				v,
				`const d = document.querySelector('dialog[open]');
				return {
					name: d.querySelector('.net-link-name')?.textContent ?? "",
					note: d.querySelector('.net-link-note')?.textContent ?? "",
					hasRawTa: !!d.querySelector('textarea.fi'),
					priText: d.querySelector('.dact .btn.pri')?.textContent?.trim() ?? "",
					hash: location.hash,
				};`,
			);
			expect(previewed).toEqual({
				name: "Bob",
				note: "해시 테스트",
				hasRawTa: false,
				priText: "바로 연결하기",
				hash: "#network",
			});

			await v.evaluate(`(document.querySelector('dialog[open] .dact .btn:not(.pri)').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]')`);

			const onboardDesktop = await get<{
				hasCard: boolean;
				hasQrBtn: boolean;
				hasPasteBtn: boolean;
				pillReady: string;
				pillMethod: string;
				pillWarnDot: boolean;
				pillText: string;
				hasMeshBtn: boolean;
				docOverflow: boolean;
				viewOverflow: boolean;
			}>(
				v,
				`const card = document.querySelector('[data-net-onboard="1"]');
				const pill = document.querySelector('[data-net-act="transport-pill"]');
				const view = document.querySelector('#v-network');
				return {
					hasCard: !!card,
					hasQrBtn: !!card?.querySelector('[data-net-act="onboard-invite-create"]'),
					hasPasteBtn: !!card?.querySelector('[data-net-act="onboard-invite-accept"]'),
					pillReady: pill?.dataset.netReady ?? "",
					pillMethod: pill?.dataset.netMethod ?? "",
					pillWarnDot: !!pill?.querySelector('.dot.warn'),
					pillText: pill?.textContent.trim() ?? "",
					hasMeshBtn: !!document.querySelector('[data-net-mesh-pull="1"]'),
					docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
					viewOverflow: view.scrollWidth > view.clientWidth,
				};`,
			);
			expect(onboardDesktop).toEqual({
				hasCard: true,
				hasQrBtn: true,
				hasPasteBtn: true,
				pillReady: "0",
				pillMethod: "none",
				pillWarnDot: true,
				pillText: "연결 꺼짐",
				hasMeshBtn: false,
				docOverflow: false,
				viewOverflow: false,
			});

			await v.evaluate(`(document.querySelector('[data-net-tab="contacts"]').click(), 0)`);
			await waitOn(v, `NET.tab === "contacts" && !!document.querySelector('[data-net-onboard="1"]')`);

			const mv = new Bun.WebView({ width: 390, height: 844 });
			views.push(mv);
			await mv.navigate(`${carolBase}/#network`);
			await waitOn(mv, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded && !!document.querySelector('[data-net-onboard="1"]')`);
			const onboardMobile = await get<{ hasCard: boolean; docOverflow: boolean; viewOverflow: boolean; cardFits: boolean }>(
				mv,
				`const card = document.querySelector('[data-net-onboard="1"]');
				const view = document.querySelector('#v-network');
				return {
					hasCard: !!card,
					docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
					viewOverflow: view.scrollWidth > view.clientWidth,
					cardFits: card.getBoundingClientRect().right <= window.innerWidth + 1,
				};`,
			);
			expect(onboardMobile).toEqual({ hasCard: true, docOverflow: false, viewOverflow: false, cardFits: true });

			await v.evaluate(`(document.querySelector('[data-net-act="profile"]').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] [data-net-conn-card="1"]')`);
			const prof = await get<{ hasAdv: boolean; advOpen: boolean; hasAutoConnect: boolean; hasProvisionInAdv: boolean }>(
				v,
				`const d = document.querySelector('dialog[open]');
				const det = d.querySelector('details.net-adv');
				return {
					hasAdv: !!det,
					advOpen: !!det?.open,
					hasAutoConnect: !!d.querySelector('[data-net-act="auto-connect"]'),
					hasProvisionInAdv: !!det?.querySelector('[data-net-act="provision-relay"]'),
				};`,
			);
			expect(prof).toEqual({ hasAdv: true, advOpen: false, hasAutoConnect: true, hasProvisionInAdv: true });
			await v.evaluate(`(document.querySelector('dialog[open] details.net-adv summary').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] details.net-adv[open] [data-net-act="provision-relay"]')`);
			await v.evaluate(`(document.querySelector('dialog[open] [data-net-act="provision-relay"]').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] [data-net-act="relay-login"]')`);
			await v.evaluate(`(document.querySelector('dialog[open] [data-net-act="relay-login"]').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open] [data-net-act="relay-login"]').disabled`);
			expect(loginCalls).toBe(1);
			await v.evaluate(`(document.querySelector('dialog[open] .dact .btn:not(.pri)').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]')`);

			await v.evaluate(`(document.querySelector('[data-net-act="invite-create"]').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] .net-dlg-chips [role="radio"]')`);
			const beforeConn = await get<{ disabled: boolean; ttlLabels: string[]; defaultNever: boolean }>(
				v,
				`const d = document.querySelector('dialog[open]');
				const radios = [...d.querySelectorAll('.net-dlg-chips [role="radio"]')];
				return {
					disabled: d.querySelector('.dact .btn.pri').disabled,
					ttlLabels: radios.map(el => el.textContent.trim()),
					defaultNever: radios[3]?.getAttribute("aria-checked") === "true",
				};`,
			);
			expect(beforeConn).toEqual({ disabled: false, ttlLabels: ["24시간", "3일", "7일", "영구"], defaultNever: true });

			// First click while auto-connect fails shows install hint cleanly
			await v.evaluate(`(document.querySelector('dialog[open] .dact .btn.pri').click(), 0)`);
			await waitOn(v, `document.querySelector('dialog[open]').innerText.includes("brew install cloudflared")`);

			// Once auto-connect works, clicking Generate connects and creates the permanent QR invite in 1 click
			allowAutoConnect = true;
			await v.evaluate(`(document.querySelector('dialog[open] .dact .btn.pri').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] .net-qr-wrap svg') && !!document.querySelector('dialog[open] [data-net-act="copy-invite-msg"]')`);
			const invOut = await get<{ hasSvg: boolean; rawOpen: boolean; code: string; hasCodeCopy: boolean; neverText: boolean }>(
				v,
				`const d = document.querySelector('dialog[open]');
				const det = d.querySelector('details.net-inv-raw');
				return {
					hasSvg: !!d.querySelector('.net-qr-wrap svg path'),
					rawOpen: !!det?.open,
					code: d.querySelector('.net-code').textContent,
					hasCodeCopy: !!d.querySelector('[data-net-act="copy-invite-code"]'),
					neverText: d.innerText.includes("만료 없음"),
				};`,
			);
			expect(invOut.hasSvg).toBe(true);
			expect(invOut.rawOpen).toBe(false);
			expect(invOut.code.startsWith("dotz-invite:v1:")).toBe(true);
			expect(invOut.hasCodeCopy).toBe(true);
			expect(invOut.neverText).toBe(true);

			await v.evaluate(`(document.querySelector('dialog[open] .dact .btn').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]')`);
			const readyState = await get<{ pillReady: string; pillMethod: string; hasOkDot: boolean; pillText: string }>(
				v,
				`const p = document.querySelector('[data-net-act="transport-pill"]');
				return {
					pillReady: p.dataset.netReady,
					pillMethod: p.dataset.netMethod,
					hasOkDot: !!p.querySelector('.dot.ok'),
					pillText: p.textContent.trim(),
				};`,
			);
			expect(readyState).toEqual({
				pillReady: "1",
				pillMethod: "quick_tunnel",
				hasOkDot: true,
				pillText: "연결됨",
			});

			await v.evaluate(`(document.querySelector('[data-net-act="transport-pill"]').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] [data-net-conn-card="1"]')`);

			// Set a relay URL and verify 1-click disconnect clears it
			saveNetSettings(carolDir, { relayUrl: "https://dotz-net-relay.carol.workers.dev", relayOrigin: "auto" });
			await v.evaluate(`(document.querySelector('dialog[open] .dact button').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]')`);
			await v.evaluate(`(netLoadAll(true), 0)`);
			await waitOn(v, `NET.effective?.effectiveRelayUrl === "https://dotz-net-relay.carol.workers.dev"`);
			await v.evaluate(`(document.querySelector('[data-net-act="profile"]').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] [data-net-act="relay-disconnect"]')`);
			await v.evaluate(`(document.querySelector('dialog[open] [data-net-act="relay-disconnect"]').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open] [data-net-act="relay-disconnect"]') && !NET.effective?.effectiveRelayUrl`);
			expect(resolveEffectiveNetSettings(carolDir).effectiveRelayUrl).toBeUndefined();
			await v.evaluate(`(document.querySelector('dialog[open] .dact button').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]')`);

			const hardening = await get<{
				hasScript: boolean;
				hasForeign: boolean;
				hasOnload: boolean;
				hasOnclick: boolean;
				badFillKept: boolean;
				hasPath: boolean;
				hasRect: boolean;
				clearedOnError: boolean;
			}>(
				v,
				`const svg = netParseQrSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)"><script>alert(2)</script><foreignObject><img src="x" onerror="alert(3)"/></foreignObject><rect x="0" y="0" width="10" height="10" fill="url(javascript:alert(4))" onclick="alert(5)"/><path d="M0 0h1v1z" fill="#000" onmouseover="alert(6)"/></svg>');
				netLive({ event: "auto_reply_started", threadId: "thr_x" });
				const started = NET.replying.has("thr_x");
				netLive({ event: "auto_reply_error", threadId: "thr_x" });
				const cleared = started && !NET.replying.has("thr_x");
				return {
					hasScript: !!svg.querySelector("script"),
					hasForeign: !!svg.querySelector("foreignObject"),
					hasOnload: svg.hasAttribute("onload"),
					hasOnclick: !!svg.querySelector("rect")?.hasAttribute("onclick"),
					badFillKept: !!svg.querySelector("rect")?.hasAttribute("fill"),
					hasPath: svg.querySelector("path")?.getAttribute("d") === "M0 0h1v1z",
					hasRect: !!svg.querySelector("rect"),
					clearedOnError: cleared,
				};`,
			);
			expect(hardening).toEqual({
				hasScript: false,
				hasForeign: false,
				hasOnload: false,
				hasOnclick: false,
				badFillKept: false,
				hasPath: true,
				hasRect: true,
				clearedOnError: true,
			});

			const refreshChecked = await v.evaluate(`(async () => {
				let loaded = 0;
				const orig = netLoadAll;
				netLoadAll = async () => { loaded++; };
				try {
					netLive({ event: "settings_updated" });
				} finally {
					netLoadAll = orig;
				}
				return loaded;
			})()`);
			expect(refreshChecked).toBe(1);

			const staleChecked = JSON.parse((await v.evaluate(`(async () => {
				let toasted = 0;
				const origApi = api;
				const origToast = toast;
				let rejectFirst;
				api = path => path.includes("thr_stale_a")
					? new Promise((_res, rej) => { rejectFirst = rej; })
					: new Promise(() => {});
				toast = () => { toasted++; };
				try {
					const p1 = netSelectThread("thr_stale_a");
					netSelectThread("thr_stale_b");
					rejectFirst(new Error("stale fail"));
					await p1;
					return JSON.stringify({ loadingStillTrue: NET.loading === true, toasted });
				} finally {
					api = origApi;
					toast = origToast;
					NET.selThread = "";
					NET.loading = false;
				}
			})()`)) as string) as { loadingStillTrue: boolean; toasted: number };
			expect(staleChecked).toEqual({ loadingStillTrue: true, toasted: 0 });
		} finally {
			await stopQuickTunnel();
			carolServer.stop(true);
			rmSync(carolDir, { recursive: true, force: true });
		}
	}, 30_000);

	test("issued invites management, ?invite= 1-click accept, contact shared spaces UI, and site/invite/index.html", async () => {
		const daveDir = mkdtempSync(join(tmpdir(), "net-web-dave-"));
		const daveDeps: NetworkRouteDeps = { dataDir: daveDir, broadcast: () => undefined, defaultName: "Dave" };
		const siteInviteHtml = readFileSync(join(import.meta.dir, "..", "site", "invite", "index.html"), "utf8");
		let injectedShortCode = "";
		const daveServer = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const url = new URL(req.url);
				const p = url.pathname;
				if (p === "/invite" || p === "/invite/") return new Response(siteInviteHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
				if (p === "/i/Valid123") {
					const html = siteInviteHtml.replace("</head>", `<script id="dotz-invite-data" type="application/json">${JSON.stringify({ code: injectedShortCode })}</script></head>`);
					return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
				}
				if (p === "/i/Gone1234") {
					const html = siteInviteHtml.replace("</head>", `<script id="dotz-invite-data" type="application/json">{"expired":true}</script></head>`);
					return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
				}
				if (p === "/") return indexPage(req);
				const asset = appAsset(req, p);
				if (asset) return asset;
				if (p === "/api/events") return new Response("event: reset\nid: 1\ndata: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
				const pub = await routeNetworkPublic(req, url, daveDeps);
				if (pub) return pub;
				const own = await routeNetworkOwner(req, url, daveDeps);
				if (own) return own;
				if (p === "/api/spaces" && req.method === "GET") {
					const items = loadSpaces(daveDir).spaces.map(s => ({ id: s.id, title: s.title, icon: s.icon }));
					return Response.json({ items, errors: [] });
				}
				const shareAdd = /^\/api\/spaces\/([^/]+)\/share$/.exec(p);
				if (shareAdd && req.method === "POST") {
					const sid = decodeURIComponent(shareAdd[1]!);
					const b = (await req.json()) as { contactId: string; role?: string };
					const me = (await apiJson(daveBase, "/api/network/me")).data.identity;
					const ct = (await apiJson(daveBase, "/api/network/contacts")).data.items.find((c: any) => c.userId === b.contactId);
					const cur = readSpaceSharing(daveDir, sid);
					const role = b.role === "viewer" ? "viewer" : "editor";
					const baseMembers = cur ? cur.members.filter(m => m.userId !== b.contactId) : [{ userId: me.userId, displayName: me.displayName, role: "owner" as const, joinedAt: new Date().toISOString() }];
					writeSpaceSharing(daveDir, {
						spaceId: sid,
						sharedId: cur?.sharedId ?? `sh_${sid}`,
						ownerId: cur?.ownerId ?? me.userId,
						role: "owner",
						keyVersion: cur?.keyVersion ?? 1,
						spaceKey: cur?.spaceKey ?? "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
						lamport: (cur?.lamport ?? 0) + 1,
						members: [...baseMembers, { userId: b.contactId, displayName: ct?.displayName ?? "Peer", role, joinedAt: new Date().toISOString() }],
						keyClocks: {},
						itemClocks: {},
						seenOps: [],
						activity: [],
					});
					return Response.json({ ok: true });
				}
				const shareRm = /^\/api\/spaces\/([^/]+)\/share\/([^/]+)$/.exec(p);
				if (shareRm && req.method === "DELETE") {
					const sid = decodeURIComponent(shareRm[1]!);
					const uid = decodeURIComponent(shareRm[2]!);
					const cur = readSpaceSharing(daveDir, sid);
					if (cur) writeSpaceSharing(daveDir, { ...cur, members: cur.members.filter(m => m.userId !== uid) });
					return Response.json({ ok: true });
				}
				if (p === "/api/state") return Response.json({ name: "dotz", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {} });
				if (p === "/api/history") return Response.json({ target: url.searchParams.get("target"), events: [] });
				if (p === "/api/activity") return Response.json({ items: [], more: false, history: false });
				if (p === "/api/conversations") return Response.json({ items: [] });
				if (p === "/api/notices") return Response.json({ unread: 0, items: [] });
				if (p === "/api/apps") return Response.json({ items: [], errors: [] });
				return p.startsWith("/api/") ? Response.json({}) : new Response("not found", { status: 404 });
			},
		});
		const daveBase = `http://127.0.0.1:${daveServer.port}`;
		try {
			await apiJson(daveBase, "/api/network/me", "PATCH", { displayName: "Dave", directUrl: daveBase });
			await apiJson(bobBase, "/api/network/me", "PATCH", { displayName: "Bob", directUrl: bobBase });
			const bobInv = await apiJson(bobBase, "/api/network/invites", "POST", { note: "원클릭 초대 테스트" });
			expect(bobInv.status).toBe(201);
			const bobCode = String(bobInv.data.code);
			injectedShortCode = bobCode;

			const v = new Bun.WebView({ width: 1280, height: 900 });
			views.push(v);

			const protoParam = encodeURIComponent(`web+dotz://connect/${encodeURIComponent(bobCode)}`);
			await v.navigate(`${daveBase}/?invite=${protoParam}`);
			await waitOn(v, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded && !!document.querySelector('dialog[open] [data-net-preview="1"]')`);
			const linkState = await get<{ search: string; name: string; note: string; hasTextarea: boolean }>(
				v,
				`const d = document.querySelector('dialog[open]');
				return {
					search: location.search,
					name: d.querySelector('.net-link-name')?.textContent ?? "",
					note: d.querySelector('.net-link-note')?.textContent ?? "",
					hasTextarea: !!d.querySelector('textarea.fi'),
				};`,
			);
			expect(linkState).toEqual({ search: "", name: "Bob", note: "원클릭 초대 테스트", hasTextarea: false });

			await v.evaluate(`(document.querySelector('dialog[open] .dact .btn.pri').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]') && NET.tab === "contacts" && NET.contacts.length === 1`);

			const daveId = (await apiJson(daveBase, "/api/network/me")).data.identity.userId as string;
			const bobId = (await apiJson(bobBase, "/api/network/me")).data.identity.userId as string;
			await apiJson(bobBase, `/api/network/contacts/${encodeURIComponent(daveId)}/approve`, "POST", {});
			await apiJson(daveBase, `/api/network/contacts/${encodeURIComponent(bobId)}/approve`, "POST", {});

			const issued = await apiJson(daveBase, "/api/network/invites", "POST", { note: "가족용 초대", ttlHours: 0 });
			expect(issued.status).toBe(201);

			createSpace(daveDir, { id: "home-buy", title: "신혼집 매수·네고 플레이북", description: "테스트", html: "<!doctype html><html><body>ok</body></html>" });
			createSpace(daveDir, { id: "trip-plan", title: "도쿄 여행 일정", description: "테스트", html: "<!doctype html><html><body>ok</body></html>" });
			writeSpaceSharing(daveDir, {
				spaceId: "home-buy",
				sharedId: "sh_home_buy",
				ownerId: daveId,
				role: "owner",
				keyVersion: 1,
				spaceKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
				lamport: 1,
				members: [
					{ userId: daveId, displayName: "Dave", role: "owner", joinedAt: new Date().toISOString() },
					{ userId: bobId, displayName: "Bob", role: "editor", joinedAt: new Date().toISOString() },
				],
				keyClocks: {},
				itemClocks: {},
				seenOps: [],
				activity: [],
			});

			await v.evaluate(`(netLoadAll(true), 0)`);
			await waitOn(v, `document.querySelectorAll('.net-list-spaces .net-sh-row').length === 1 && document.querySelectorAll('.net-list-invites .net-inv-row').length === 1`);

			const contactsUi = await get<{ sub: string; spaceTitle: string; invNote: string; invStatus: string; docOverflow: boolean }>(
				v,
				`return {
					sub: document.querySelector('.net-list-active .net-crow-sub')?.textContent?.trim() ?? "",
					spaceTitle: document.querySelector('.net-list-spaces .net-sh-row .hd')?.textContent?.trim() ?? "",
					invNote: document.querySelector('.net-list-invites .net-inv-row .hd')?.textContent?.trim() ?? "",
					invStatus: document.querySelector('.net-list-invites .net-inv-row')?.dataset.inviteStatus ?? "",
					docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				};`,
			);
			expect(contactsUi).toEqual({
				sub: "신혼집 매수·네고 플레이북 공유 중",
				spaceTitle: "신혼집 매수·네고 플레이북",
				invNote: "가족용 초대",
				invStatus: "active",
				docOverflow: false,
			});

			await v.evaluate(`(document.querySelector('.net-list-invites [data-net-act="show-issued-qr"]').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] [data-net-act="copy-invite-link"]') && !!document.querySelector('dialog[open] .net-qr-wrap svg')`);
			const invCardSurface = await get<{ rawOpen: boolean; visibleText: string }>(
				v,
				`const d = document.querySelector('dialog[open]');
				return { rawOpen: !!d.querySelector('details.net-inv-raw')?.open, visibleText: d.innerText };`,
			);
			expect(invCardSurface.rawOpen).toBe(false);
			expect(invCardSurface.visibleText).not.toContain("dotz-1fv.pages.dev");
			expect(invCardSurface.visibleText).not.toContain("dotz-invite:v1:");
			await v.evaluate(`(document.querySelector('dialog[open] .dact .btn').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]')`);

			await v.evaluate(`(document.querySelector('.net-list-invites [data-net-act="revoke-invite"]').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] .dact .btn.danger')`);
			await v.evaluate(`(document.querySelector('dialog[open] .dact .btn.danger').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]') && document.querySelectorAll('.net-list-invites .net-inv-row').length === 0`);

			await v.evaluate(`(document.querySelector('.net-list-active [data-net-act="open-policy"]').click(), 0)`);
			await waitOn(v, `document.querySelectorAll('dialog[open] .net-pol-sp-row').length === 1 && !!document.querySelector('dialog[open] [data-net-act="pol-share-add"]')`);

			await v.evaluate(`(document.querySelector('dialog[open] [data-net-act="pol-share-add"]').click(), 0)`);
			await waitOn(v, `document.querySelectorAll('dialog[open] .net-pol-sp-row').length === 2`);

			await v.evaluate(`(document.querySelector('dialog[open] .net-pol-sp-row[data-pol-space-id="trip-plan"] [data-net-act="pol-unshare"]').click(), 0)`);
			await waitOn(v, `document.querySelectorAll('dialog[open] .net-pol-sp-row').length === 1`);
			await v.evaluate(`(document.querySelector('dialog[open] .dact .btn:not(.pri)').click(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]')`);

			await v.evaluate(`(document.querySelector('[data-net-act="profile"]').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] details.net-adv')`);
			await v.evaluate(`(document.querySelector('dialog[open] details.net-adv summary').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] [data-net-field="inviteUrlBase"]')`);
			const invBaseField = await get<{ placeholder: string; value: string; hasRawDefault: boolean }>(
				v,
				`const d = document.querySelector('dialog[open]');
				const inp = d.querySelector('[data-net-field="inviteUrlBase"]');
				return { placeholder: inp.placeholder, value: inp.value, hasRawDefault: d.innerText.includes("dotz-1fv.pages.dev") };`,
			);
			expect(invBaseField).toEqual({ placeholder: "https://example.com/invite/", value: "", hasRawDefault: false });
			await v.evaluate(`(() => {
				const inp = document.querySelector('dialog[open] [data-net-field="inviteUrlBase"]');
				inp.value = "https://custom-inv.example/join";
				document.querySelector('dialog[open] .dact .btn.pri').click();
			})()`);
			await waitOn(v, `!document.querySelector('dialog[open]') && NET.settings?.inviteUrlBase === "https://custom-inv.example/join/" && NET.effective?.effectiveInviteUrlBase === "https://custom-inv.example/join/"`);
			const customInv = await apiJson(daveBase, "/api/network/invites", "POST", { note: "custom-ui" });
			expect(customInv.status).toBe(201);
			expect(customInv.data.inviteUrl).toBe(`https://custom-inv.example/join/#v1.${customInv.data.code.slice("dotz-invite:v1:".length)}`);

			await v.evaluate(`(netProfileDialog(true), 0)`);
			await waitOn(v, `document.querySelector('dialog[open] [data-net-field="inviteUrlBase"]')?.value === "https://custom-inv.example/join/"`);
			await v.evaluate(`(() => {
				document.querySelector('dialog[open] [data-net-field="inviteUrlBase"]').value = "";
				document.querySelector('dialog[open] .dact .btn.pri').click();
			})()`);
			await waitOn(v, `!document.querySelector('dialog[open]') && !NET.settings?.inviteUrlBase && NET.effective?.effectiveInviteUrlBase === "https://dotz-1fv.pages.dev/invite/"`);

			const bobV1 = `v1.${bobCode.slice("dotz-invite:v1:".length)}`;
			const chatPill = await get<{
				pillCode: string;
				pillText: string;
				hasMark: boolean;
				v1PillCode: string;
				shortPillAttr: string;
				otherShortNotPill: boolean;
				docsV1NotPill: boolean;
				bareTokenPill: boolean;
				codeKeptRaw: boolean;
				mdLinkCode: string;
				sharePayload: { title?: string; text?: string; url?: string } | null;
			}>(
				v,
				`const host = document.createElement("div");
				host.id = "inv-pill-qa";
				const urlMsg = mdNode(${JSON.stringify(`초대 링크예요:\nhttps://dotz-1fv.pages.dev/invite/#${bobCode}`)});
				const v1Msg = mdNode(${JSON.stringify(`콜론 없는 링크:\nhttps://dotz-1fv.pages.dev/invite/#${bobV1}`)});
				const shortMsg = mdNode("짧은 링크:\\nhttps://dotz-1fv.pages.dev/i/Ab3xK9mQ");
				const otherShortMsg = mdNode("다른 도메인:\\nhttps://example.com/i/Ab3xK9mQ");
				const docsV1Msg = mdNode("문서 앵커:\\nhttps://example.com/docs#v1.2");
				const bareMsg = mdNode(${JSON.stringify(`직접 코드: ${bobCode}`)});
				const codeMsg = mdNode(${JSON.stringify(`인라인 코드: \`${bobCode}\``)});
				const mdLinkMsg = mdNode(${JSON.stringify(`[Bob 초대](https://dotz-1fv.pages.dev/invite/#${bobV1})`)});
				host.append(urlMsg, v1Msg, shortMsg, otherShortMsg, docsV1Msg, bareMsg, codeMsg, mdLinkMsg);
				document.body.append(host);
				let capturedShare = null;
				const prevShare = navigator.share;
				navigator.share = async payload => { capturedShare = payload; };
				const card = netInviteResultNode({ code: ${JSON.stringify(bobCode)}, inviteUrl: "https://dotz-1fv.pages.dev/i/Ab3xK9mQ", shareText: "Bob님의 초대\\nhttps://dotz-1fv.pages.dev/i/Ab3xK9mQ", invite: { expiresAt: "", note: "테스트" } });
				card.querySelector('[data-net-act="share-invite"]')?.click();
				navigator.share = prevShare;
				const pill = urlMsg.querySelector("a.inv-pill[data-dotz-invite]");
				return {
					pillCode: pill?.getAttribute("data-dotz-invite") ?? "",
					pillText: pill?.textContent?.trim() ?? "",
					hasMark: !!pill?.querySelector("svg.inv-pill-mark"),
					v1PillCode: v1Msg.querySelector("a.inv-pill[data-dotz-invite]")?.getAttribute("data-dotz-invite") ?? "",
					shortPillAttr: shortMsg.querySelector("a.inv-pill[data-dotz-invite]")?.getAttribute("data-dotz-invite") ?? "",
					otherShortNotPill: !otherShortMsg.querySelector("a.inv-pill"),
					docsV1NotPill: !docsV1Msg.querySelector("a.inv-pill"),
					bareTokenPill: !!bareMsg.querySelector("a.inv-pill[data-dotz-invite]"),
					codeKeptRaw: !codeMsg.querySelector("a.inv-pill") && (codeMsg.querySelector("code")?.textContent ?? "") === ${JSON.stringify(bobCode)},
					mdLinkCode: mdLinkMsg.querySelector("a[data-dotz-invite]")?.getAttribute("data-dotz-invite") ?? "",
					sharePayload: capturedShare,
				};`,
			);
			expect(chatPill.pillCode).toBe(bobCode);
			expect(chatPill.pillText).toContain("Bob");
			expect(chatPill.pillText).toContain("원클릭 초대 테스트");
			expect(chatPill.pillText).not.toContain("dotz-1fv.pages.dev");
			expect(chatPill.pillText).not.toContain("dotz-invite:v1:");
			expect(chatPill.hasMark).toBe(true);
			expect(chatPill.v1PillCode).toBe(bobCode);
			expect(chatPill.shortPillAttr).toBe("https://dotz-1fv.pages.dev/i/Ab3xK9mQ");
			expect(chatPill.otherShortNotPill).toBe(true);
			expect(chatPill.docsV1NotPill).toBe(true);
			expect(chatPill.bareTokenPill).toBe(true);
			expect(chatPill.codeKeptRaw).toBe(true);
			expect(chatPill.mdLinkCode).toBe(bobCode);
			expect(chatPill.sharePayload?.url).toBe("https://dotz-1fv.pages.dev/i/Ab3xK9mQ");
			expect(chatPill.sharePayload?.text ?? "").not.toContain("https://dotz-1fv.pages.dev/i/Ab3xK9mQ");

			await v.evaluate(`(document.querySelector('#inv-pill-qa a.inv-pill[data-dotz-invite]').click(), 0)`);
			await waitOn(v, `!!document.querySelector('dialog[open] [data-net-preview="1"]')`);
			const modalFromPill = await get<string>(v, `return document.querySelector('dialog[open] .net-link-name')?.textContent ?? "";`);
			expect(modalFromPill).toBe("Bob");
			await v.evaluate(`(document.querySelector('dialog[open] .dact button').click(), document.getElementById('inv-pill-qa')?.remove(), 0)`);
			await waitOn(v, `!document.querySelector('dialog[open]')`);

			const ogPath = join(import.meta.dir, "..", "site", "invite", "og.png");
			expect(existsSync(ogPath)).toBe(true);
			const ogBytes = readFileSync(ogPath);
			expect(ogBytes.subarray(0, 4).toString("hex")).toBe("89504e47");

			const sv = new Bun.WebView({ width: 420, height: 800 });
			views.push(sv);
			await sv.navigate(`${daveBase}/invite/#${bobV1}`);
			await waitOn(sv, `!!window.__dotzInvite && !!document.querySelector('[data-act="save-open"]')`);
			const siteCheck = await get<{
				heading: string;
				note: string;
				hasLocalBtn: boolean;
				hasProtoBtn: boolean;
				hasCopyBtn: boolean;
				hashAfter: string;
				pathnameAfter: string;
				sessionCode: string;
				ogImage: string;
				ogTitle: string;
				twitterCard: string;
				hasBrandMark: boolean;
				badJs: string;
				badData: string;
				badFile: string;
				badCred: string;
				goodLocal: string;
				goodBareLocal: string;
				goodBareTs: string;
				goodHttps: string;
				overflow: boolean;
			}>(
				sv,
				`const api = window.__dotzInvite;
				return {
					heading: document.querySelector('h1')?.textContent ?? "",
					note: document.querySelector('.note')?.textContent ?? "",
					hasLocalBtn: !!document.querySelector('[data-act="open-local"]'),
					hasProtoBtn: !!document.querySelector('[data-act="open-proto"]'),
					hasCopyBtn: !!document.querySelector('[data-act="copy-code"]'),
					hashAfter: location.hash,
					pathnameAfter: location.pathname,
					sessionCode: sessionStorage.getItem("dotz_invite_code") ?? "",
					ogImage: document.querySelector('meta[property="og:image"]')?.getAttribute('content') ?? "",
					ogTitle: document.querySelector('meta[property="og:title"]')?.getAttribute('content') ?? "",
					twitterCard: document.querySelector('meta[name="twitter:card"]')?.getAttribute('content') ?? "",
					hasBrandMark: document.querySelectorAll('svg.brand-mark circle').length === 4,
					badJs: api.normalizeAppUrl("javascript:alert(1)"),
					badData: api.normalizeAppUrl("data:text/html,<script>1</script>"),
					badFile: api.normalizeAppUrl("file:///etc/passwd"),
					badCred: api.normalizeAppUrl("https://user:pass@example.com"),
					goodLocal: api.normalizeAppUrl("http://127.0.0.1:7420/"),
					goodBareLocal: api.normalizeAppUrl("127.0.0.1:7420"),
					goodBareTs: api.normalizeAppUrl("my-mac.tail1234.ts.net/"),
					goodHttps: api.normalizeAppUrl("https://dotz.example.com/app/"),
					overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				};`,
			);
			expect(siteCheck.heading).toContain("Bob");
			expect(siteCheck.note).toBe("원클릭 초대 테스트");
			expect(siteCheck.hasLocalBtn).toBe(false);
			expect(siteCheck.hasProtoBtn).toBe(false);
			expect(siteCheck.hasCopyBtn).toBe(true);
			expect(siteCheck.hashAfter).toBe("");
			expect(siteCheck.pathnameAfter).toBe("/invite/");
			expect(siteCheck.sessionCode).toBe(bobCode);
			expect(siteCheck.ogImage).toBe("https://dotz-1fv.pages.dev/invite/og.png");
			expect(siteCheck.ogTitle).toBe("dotz 초대");
			expect(siteCheck.twitterCard).toBe("summary_large_image");
			expect(siteCheck.hasBrandMark).toBe(true);
			expect(siteCheck.badJs).toBe("");
			expect(siteCheck.badData).toBe("");
			expect(siteCheck.badFile).toBe("");
			expect(siteCheck.badCred).toBe("");
			expect(siteCheck.goodLocal).toBe("http://127.0.0.1:7420");
			expect(siteCheck.goodBareLocal).toBe("http://127.0.0.1:7420");
			expect(siteCheck.goodBareTs).toBe("https://my-mac.tail1234.ts.net");
			expect(siteCheck.goodHttps).toBe("https://dotz.example.com/app");
			expect(siteCheck.overflow).toBe(false);

			await sv.navigate(`${daveBase}/invite/`);
			await waitOn(sv, `!!document.querySelector('[data-act="save-open"]') && (document.querySelector('h1')?.textContent ?? "").includes("Bob")`);
			const reloadCheck = await get<{ heading: string; note: string }>(
				sv,
				`return { heading: document.querySelector('h1')?.textContent ?? "", note: document.querySelector('.note')?.textContent ?? "" };`,
			);
			expect(reloadCheck.heading).toContain("Bob");
			expect(reloadCheck.note).toBe("원클릭 초대 테스트");

			await sv.evaluate(`(() => {
				const inp = document.querySelector('#dotz-url-in');
				inp.value = "javascript:alert(1)";
				document.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
			})()`);
			await waitOn(sv, `!document.querySelector('.err').hidden`);

			await sv.evaluate(`(localStorage.setItem("dotz_app_url", "https://dotz.example.com"), 0)`);
			await sv.navigate(`${daveBase}/invite/?edit=1#${bobCode}`);
			await waitOn(sv, `document.querySelector('#dotz-url-in')?.value === "https://dotz.example.com"`);

			await sv.evaluate(`(localStorage.removeItem("dotz_app_url"), sessionStorage.clear(), 0)`);
			await sv.navigate(`${daveBase}/i/Valid123`);
			await waitOn(sv, `!!document.querySelector('[data-act="save-open"]') && (document.querySelector('h1')?.textContent ?? "").includes("Bob")`);
			const shortPageCheck = await get<{ pathname: string; heading: string; note: string }>(
				sv,
				`return { pathname: location.pathname, heading: document.querySelector('h1')?.textContent ?? "", note: document.querySelector('.note')?.textContent ?? "" };`,
			);
			expect(shortPageCheck).toEqual({ pathname: "/i/Valid123", heading: "Bob님의 초대", note: "원클릭 초대 테스트" });

			await sv.navigate(`${daveBase}/i/Gone1234`);
			await waitOn(sv, `!document.querySelector('[data-act="save-open"]') && !!(document.querySelector('h1')?.textContent ?? "")`);
			const expiredPageCheck = await get<{ heading: string; hasGoHome: boolean }>(
				sv,
				`return { heading: document.querySelector('h1')?.textContent ?? "", hasGoHome: document.querySelector('a.btn-pri')?.getAttribute('href') === "/" };`,
			);
			expect(expiredPageCheck.heading).toContain("만료");
			expect(expiredPageCheck.hasGoHome).toBe(true);
		} finally {
			daveServer.stop(true);
			rmSync(daveDir, { recursive: true, force: true });
		}
	}, 30_000);

	test("space invite UI: spShareDialog zero-contact link, netInviteCreateDialog space picker, preview/pill/pending-in/landing without person name", async () => {
		const hostDir = mkdtempSync(join(tmpdir(), "net-web-space-host-"));
		const guestDir = mkdtempSync(join(tmpdir(), "net-web-space-guest-"));
		const hostDeps: NetworkRouteDeps = { dataDir: hostDir, broadcast: () => undefined, defaultName: "HiddenHostName" };
		const guestDeps: NetworkRouteDeps = { dataDir: guestDir, broadcast: () => undefined, defaultName: "GuestUser" };
		const siteInviteHtml = readFileSync(join(import.meta.dir, "..", "site", "invite", "index.html"), "utf8");
		let injectedSpaceCode = "";

		const makeServer = (dir: string, deps: NetworkRouteDeps) =>
			Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				async fetch(req) {
					const url = new URL(req.url);
					const p = url.pathname;
					if (p === "/invite" || p === "/invite/") return new Response(siteInviteHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
					if (p === "/i/Space123") {
						const html = siteInviteHtml.replace("</head>", `<script id="dotz-invite-data" type="application/json">${JSON.stringify({ code: injectedSpaceCode })}</script></head>`);
						return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
					}
					if (p === "/") return indexPage(req);
					const asset = appAsset(req, p);
					if (asset) return asset;
					if (p === "/api/events") return new Response("event: reset\nid: 1\ndata: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
					const pub = await routeNetworkPublic(req, url, deps);
					if (pub) return pub;
					const own = await routeNetworkOwner(req, url, deps);
					if (own) return own;
					if (p === "/api/spaces" && req.method === "GET") {
						const items = loadSpaces(dir).spaces.map(s => ({ id: s.id, title: s.title, icon: s.icon }));
						return Response.json({ items, errors: [] });
					}
					const shGet = /^\/api\/spaces\/([^/]+)\/sharing$/.exec(p);
					if (shGet && req.method === "GET") {
						const sid = decodeURIComponent(shGet[1]!);
						const raw = readSpaceSharing(dir, sid);
						return Response.json({ shared: Boolean(raw), sharing: raw ?? null, activity: [] });
					}
					if (p === "/api/state") return Response.json({ name: "dotz", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {} });
					if (p === "/api/history") return Response.json({ target: url.searchParams.get("target"), events: [] });
					if (p === "/api/activity") return Response.json({ items: [], more: false, history: false });
					if (p === "/api/conversations") return Response.json({ items: [] });
					if (p === "/api/notices") return Response.json({ unread: 0, items: [] });
					if (p === "/api/apps") return Response.json({ items: [], errors: [] });
					return p.startsWith("/api/") ? Response.json({}) : new Response("not found", { status: 404 });
				},
			});

		const hostSrv = makeServer(hostDir, hostDeps);
		const guestSrv = makeServer(guestDir, guestDeps);
		const hostBase = `http://127.0.0.1:${hostSrv.port}`;
		const guestBase = `http://127.0.0.1:${guestSrv.port}`;
		try {
			await apiJson(hostBase, "/api/network/me", "PATCH", { displayName: "HiddenHostName", directUrl: hostBase });
			await apiJson(guestBase, "/api/network/me", "PATCH", { displayName: "GuestUser", directUrl: guestBase });
			createSpace(hostDir, { id: "tokyo-trip", title: "도쿄 여행", description: "여행 일정", html: "<!doctype html><html><body>tokyo</body></html>" });

			const hv = new Bun.WebView({ width: 1280, height: 900 });
			views.push(hv);
			await hv.navigate(`${hostBase}/#spaces`);
			await waitOn(hv, `current === "spaces" && typeof spShareDialog === "function"`);
			await hv.evaluate(`(spShareDialog({ id: "tokyo-trip", title: "도쿄 여행" }), 0)`);
			await waitOn(hv, `!!document.querySelector('dialog[open] [data-sp-share-invite="1"]')`);

			await hv.evaluate(`(document.querySelector('dialog[open] [data-sp-invite-role="viewer"]').click(), 0)`);
			await hv.evaluate(`(document.querySelector('dialog[open] [data-sp-share-invite="1"]').click(), 0)`);
			await waitOn(hv, `!!document.querySelector('dialog[open] .sp-sh-inv-out .net-inv-card[data-invite-space="tokyo-trip"]')`);

			const shareDlgCard = await get<{ title: string; text: string; hasQr: boolean; code: string }>(
				hv,
				`const card = document.querySelector('dialog[open] .sp-sh-inv-out .net-inv-card');
				return {
					title: card.querySelector('.net-inv-title')?.textContent?.trim() ?? "",
					text: card.innerText,
					hasQr: !!card.querySelector('.net-qr-wrap svg'),
					code: card.querySelector('.net-code')?.textContent?.trim() ?? "",
				};`,
			);
			expect(shareDlgCard.title).toContain("도쿄 여행");
			expect(shareDlgCard.text).toContain("보기");
			expect(shareDlgCard.text).not.toContain("HiddenHostName");
			expect(shareDlgCard.hasQr).toBe(true);
			expect(shareDlgCard.code).toStartWith("dotz-invite:v1:");
			injectedSpaceCode = shareDlgCard.code;

			await hv.evaluate(`(document.querySelector('dialog[open]').close(), go("network"), 0)`);
			await waitOn(hv, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded`);
			await hv.evaluate(`(netSetTab("contacts"), 0)`);
			await waitOn(hv, `!!document.querySelector('.net-list-invites .net-inv-row[data-invite-space="tokyo-trip"]')`);
			const issuedRowText = await get<string>(
				hv,
				`return document.querySelector('.net-list-invites .net-inv-row[data-invite-space="tokyo-trip"]')?.innerText ?? "";`,
			);
			expect(issuedRowText).toContain("도쿄 여행");
			expect(issuedRowText).toContain("스페이스");

			await hv.evaluate(`(netInviteCreateDialog(), 0)`);
			await waitOn(hv, `!!document.querySelector('dialog[open] [data-net-inv-space="1"]')`);
			const hasSpaceSelect = await get<boolean>(hv, `return !!document.querySelector('dialog[open] [data-net-inv-space="1"]');`);
			expect(hasSpaceSelect).toBe(true);
			await hv.evaluate(`(document.querySelector('dialog[open] .dact button').click(), 0)`);
			await waitOn(hv, `!document.querySelector('dialog[open]')`);

			const gv = new Bun.WebView({ width: 1280, height: 900 });
			views.push(gv);
			await gv.navigate(`${guestBase}/#network`);
			await waitOn(gv, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded`);

			const pillInfo = await get<{ text: string; cta: string }>(
				gv,
				`const node = mdNode(${JSON.stringify(`링크:\nhttps://dotz-1fv.pages.dev/invite/#${shareDlgCard.code}`)});
				const pill = node.querySelector('a.inv-pill[data-dotz-invite]');
				return { text: pill?.textContent?.trim() ?? "", cta: pill?.querySelector('.inv-pill-cta')?.textContent?.trim() ?? "" };`,
			);
			expect(pillInfo.text).toContain("도쿄 여행");
			expect(pillInfo.text).not.toContain("HiddenHostName");
			expect(pillInfo.cta).toBe("참여하기");

			await gv.evaluate(`(netInviteLinkDialog(${JSON.stringify(shareDlgCard.code)}), 0)`);
			await waitOn(gv, `!!document.querySelector('dialog[open] [data-preview-space="tokyo-trip"]')`);
			const previewCheck = await get<{ name: string; text: string; priBtn: string }>(
				gv,
				`const d = document.querySelector('dialog[open]');
				return {
					name: d.querySelector('.net-link-name')?.textContent?.trim() ?? "",
					text: d.innerText,
					priBtn: d.querySelector('.dact .btn.pri')?.textContent?.trim() ?? "",
				};`,
			);
			expect(previewCheck.name).toBe("도쿄 여행");
			expect(previewCheck.text).toContain("스페이스 초대");
			expect(previewCheck.text).not.toContain("HiddenHostName");
			expect(previewCheck.priBtn).toBe("스페이스 참여하기");

			await gv.evaluate(`(document.querySelector('dialog[open] .dact .btn.pri').click(), 0)`);
			await waitOn(gv, `!document.querySelector('dialog[open]') && NET.contacts.length === 1`);

			await hv.evaluate(`(netLoadAll(true), 0)`);
			await waitOn(hv, `!!document.querySelector('.net-list-pending [data-pending-space="tokyo-trip"]')`);
			const pendingText = await get<string>(
				hv,
				`return document.querySelector('.net-list-pending [data-pending-space="tokyo-trip"]')?.textContent?.trim() ?? "";`,
			);
			expect(pendingText).toContain("도쿄 여행");
			expect(pendingText).toContain("자동 공유");

			const sv = new Bun.WebView({ width: 420, height: 800 });
			views.push(sv);
			await sv.navigate(`${hostBase}/i/Space123`);
			await waitOn(sv, `!!document.querySelector('[data-invite-space="tokyo-trip"]')`);
			const landingCheck = await get<{ title: string; heading: string; role: string; bodyText: string; overflow: boolean }>(
				sv,
				`return {
					title: document.title,
					heading: document.querySelector('h1')?.textContent?.trim() ?? "",
					role: document.querySelector('[data-space-role]')?.textContent?.trim() ?? "",
					bodyText: document.body.innerText,
					overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				};`,
			);
			expect(landingCheck.title).toBe("도쿄 여행 · dotz 초대");
			expect(landingCheck.heading).toBe("도쿄 여행");
			expect(landingCheck.role).toBe("보기만");
			expect(landingCheck.bodyText).not.toContain("HiddenHostName");
			expect(landingCheck.overflow).toBe(false);
		} finally {
			hostSrv.stop(true);
			guestSrv.stop(true);
			rmSync(hostDir, { recursive: true, force: true });
			rmSync(guestDir, { recursive: true, force: true });
		}
	}, 30_000);

	test("network layout stability across 390x844, 360x800, 480x900, 1280x800: empty vs space invite vs active contact", async () => {
		const layDir = mkdtempSync(join(tmpdir(), "net-web-layout-"));
		const peerDir = mkdtempSync(join(tmpdir(), "net-web-layout-peer-"));
		const layDeps: NetworkRouteDeps = { dataDir: layDir, broadcast: () => undefined, defaultName: "LayoutHost" };
		const peerDeps: NetworkRouteDeps = { dataDir: peerDir, broadcast: () => undefined, defaultName: "LayoutPeer" };

		const makeSrv = (dir: string, deps: NetworkRouteDeps) =>
			Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				async fetch(req) {
					const url = new URL(req.url);
					const p = url.pathname;
					if (p === "/") return indexPage(req);
					const asset = appAsset(req, p);
					if (asset) return asset;
					if (p === "/api/events") return new Response("event: reset\nid: 1\ndata: {}\n\n", { headers: { "Content-Type": "text/event-stream" } });
					const pub = await routeNetworkPublic(req, url, deps);
					if (pub) return pub;
					const own = await routeNetworkOwner(req, url, deps);
					if (own) return own;
					if (p === "/api/spaces" && req.method === "GET") {
						const items = loadSpaces(dir).spaces.map(s => ({ id: s.id, title: s.title, icon: s.icon }));
						return Response.json({ items, errors: [] });
					}
					if (p === "/api/state") return Response.json({ name: "dotz", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {} });
					if (p === "/api/history") return Response.json({ target: url.searchParams.get("target"), events: [] });
					if (p === "/api/activity") return Response.json({ items: [], more: false, history: false });
					if (p === "/api/conversations") return Response.json({ items: [] });
					if (p === "/api/notices") return Response.json({ unread: 0, items: [] });
					if (p === "/api/apps") return Response.json({ items: [], errors: [] });
					return p.startsWith("/api/") ? Response.json({}) : new Response("not found", { status: 404 });
				},
			});

		const laySrv = makeSrv(layDir, layDeps);
		const peerSrv = makeSrv(peerDir, peerDeps);
		const layBase = `http://127.0.0.1:${laySrv.port}`;
		const peerBase = `http://127.0.0.1:${peerSrv.port}`;

		type Rect = { x: number; y: number; w: number; h: number; right: number; bottom: number };
		type LayoutSnap = {
			docOverflow: boolean;
			viewOverflow: boolean;
			appbar: Rect | null;
			netTop: Rect | null;
			netTopHead: Rect | null;
			netTopActs: Rect | null;
			netTabs: Rect | null;
			netPill: Rect | null;
			netOnboard: Rect | null;
			netListInvites: Rect | null;
			netListActive: Rect | null;
			netListSpaces: Rect | null;
			invSecTop: number | null;
			topFits: boolean;
		};

		const measureLayout = async (v: InstanceType<typeof Bun.WebView>) =>
			get<LayoutSnap>(
				v,
				`const r = e => {
					if (!e) return null;
					const b = e.getBoundingClientRect();
					return { x: b.left, y: b.top, w: b.width, h: b.height, right: b.right, bottom: b.bottom };
				};
				const view = document.querySelector("#v-network");
				const topBtns = [...document.querySelectorAll(".net-top button")];
				const sec = document.querySelector(".net-contacts > .sec");
				return {
					docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
					viewOverflow: !!view && view.scrollWidth > view.clientWidth,
					appbar: r(document.querySelector(".appbar")),
					netTop: r(document.querySelector(".net-top")),
					netTopHead: r(document.querySelector(".net-top-head")),
					netTopActs: r(document.querySelector(".net-top-acts")),
					netTabs: r(document.querySelector(".net-tabs")),
					netPill: r(document.querySelector(".net-conn-pill")),
					netOnboard: r(document.querySelector(".net-onboard")),
					netListInvites: r(document.querySelector(".net-list-invites")),
					netListActive: r(document.querySelector(".net-list-active")),
					netListSpaces: r(document.querySelector(".net-list-spaces")),
					invSecTop: sec ? sec.getBoundingClientRect().top : null,
					topFits: topBtns.every(b => b.getBoundingClientRect().right <= window.innerWidth + 1),
				};`,
			);

		const expectClose = (a: number, b: number, tol = 1.5) => {
			expect(Math.abs(a - b)).toBeLessThanOrEqual(tol);
		};

		const expectSameRect = (a: Rect | null, b: Rect | null) => {
			expect(a).not.toBeNull();
			expect(b).not.toBeNull();
			expectClose(a!.x, b!.x);
			expectClose(a!.y, b!.y);
			expectClose(a!.w, b!.w);
			expectClose(a!.h, b!.h);
		};

		try {
			await apiJson(layBase, "/api/network/me", "PATCH", { displayName: "LayoutHost", directUrl: layBase });
			await apiJson(peerBase, "/api/network/me", "PATCH", { displayName: "LayoutPeer", directUrl: peerBase });

			const sizes: ReadonlyArray<readonly [number, number]> = [
				[390, 844],
				[360, 800],
				[480, 900],
				[1280, 800],
			];
			const emptySnaps = new Map<string, LayoutSnap>();

			for (const [w, h] of sizes) {
				const v = new Bun.WebView({ width: w, height: h });
				views.push(v);
				await v.navigate(`${layBase}/#network`);
				await waitOn(v, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded`);
				await v.evaluate(`(netSetTab("contacts"), 0)`);
				await waitOn(v, `NET.tab === "contacts" && !!document.querySelector(".net-onboard")`);
				const snap = await measureLayout(v);
				expect(snap.docOverflow).toBe(false);
				expect(snap.viewOverflow).toBe(false);
				expect(snap.topFits).toBe(true);
				expect(snap.netOnboard).not.toBeNull();
				expect(snap.netTop).not.toBeNull();
				expectClose(snap.netOnboard!.w, Math.min(snap.netTop!.w, 760));
				expectClose(snap.netOnboard!.x + snap.netOnboard!.w / 2, snap.netTop!.x + snap.netTop!.w / 2);
				emptySnaps.set(`${w}x${h}`, snap);
			}

			createSpace(layDir, { id: "home-buy", title: "신혼집 매수·네고 플레이북", description: "테스트", html: "<!doctype html><html><body>ok</body></html>" });
			const invRes = await apiJson(layBase, "/api/network/invites", "POST", {
				note: "신혼집 매수/네고",
				ttlHours: 0,
				spaceId: "home-buy",
				spaceRole: "editor",
			});
			expect(invRes.status).toBe(201);

			for (const [w, h] of sizes) {
				const key = `${w}x${h}`;
				const prev = emptySnaps.get(key)!;
				const v = new Bun.WebView({ width: w, height: h });
				views.push(v);
				await v.navigate(`${layBase}/#network`);
				await waitOn(v, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded`);
				await v.evaluate(`(netSetTab("contacts"), 0)`);
				await waitOn(v, `NET.tab === "contacts" && !!document.querySelector(".net-list-invites")`);
				const snap = await measureLayout(v);
				expect(snap.docOverflow).toBe(false);
				expect(snap.viewOverflow).toBe(false);
				expect(snap.topFits).toBe(true);
				expectSameRect(snap.appbar, prev.appbar);
				expectSameRect(snap.netTop, prev.netTop);
				expectSameRect(snap.netTopHead, prev.netTopHead);
				expectSameRect(snap.netTopActs, prev.netTopActs);
				expectSameRect(snap.netTabs, prev.netTabs);
				expectSameRect(snap.netPill, prev.netPill);
				expectSameRect(snap.netOnboard, prev.netOnboard);
				expect(snap.netListInvites).not.toBeNull();
				expectClose(snap.netListInvites!.x, snap.netTop!.x);
				expectClose(snap.netListInvites!.w, snap.netTop!.w);
				expectClose(snap.netListInvites!.right, snap.netTop!.right);
				expect(snap.invSecTop).not.toBeNull();
				expectClose(snap.invSecTop! - snap.netOnboard!.bottom, 24);
			}

			const accRes = await apiJson(peerBase, "/api/network/invites/accept", "POST", { code: invRes.data.code });
			expect(accRes.status).toBe(201);
			const peerId = (await apiJson(peerBase, "/api/network/me")).data.identity.userId as string;
			const apprRes = await apiJson(layBase, `/api/network/contacts/${encodeURIComponent(peerId)}/approve`, "POST", {});
			expect(apprRes.status).toBe(200);

			for (const [w, h] of sizes) {
				const v = new Bun.WebView({ width: w, height: h });
				views.push(v);
				await v.navigate(`${layBase}/#network`);
				await waitOn(v, `current === "network" && APP_CHUNKS_READY.has("network") && NET.loaded`);
				await v.evaluate(`(netSetTab("contacts"), 0)`);
				await waitOn(v, `NET.tab === "contacts" && !!document.querySelector(".net-list-active") && !!document.querySelector(".net-list-spaces") && !!document.querySelector(".net-list-invites")`);
				const snap = await measureLayout(v);
				expect(snap.docOverflow).toBe(false);
				expect(snap.viewOverflow).toBe(false);
				expect(snap.topFits).toBe(true);
				expect(snap.netOnboard).toBeNull();
				expect(snap.netTop).not.toBeNull();
				expectClose(snap.netListActive!.x, snap.netTop!.x);
				expectClose(snap.netListActive!.w, snap.netTop!.w);
				expectClose(snap.netListSpaces!.x, snap.netTop!.x);
				expectClose(snap.netListSpaces!.w, snap.netTop!.w);
				expectClose(snap.netListInvites!.x, snap.netTop!.x);
				expectClose(snap.netListInvites!.w, snap.netTop!.w);
			}
		} finally {
			laySrv.stop(true);
			peerSrv.stop(true);
			rmSync(layDir, { recursive: true, force: true });
			rmSync(peerDir, { recursive: true, force: true });
		}
	}, 30_000);
});
