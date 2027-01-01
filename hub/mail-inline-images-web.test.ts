import { afterAll, describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { ev, fakeHub, json, run, waitFor } from "./test-web.ts";

function pngBytes(w: number, h: number, rgb: [number, number, number]): Uint8Array {
	const chunk = (type: string, data: Uint8Array) => {
		const b = new Uint8Array(12 + data.length);
		const dv = new DataView(b.buffer);
		dv.setUint32(0, data.length);
		b.set(new TextEncoder().encode(type), 4);
		b.set(data, 8);
		dv.setUint32(8 + data.length, Bun.hash.crc32(b.subarray(4, 8 + data.length)));
		return b;
	};
	const ihdr = new Uint8Array(13);
	const dv = new DataView(ihdr.buffer);
	dv.setUint32(0, w);
	dv.setUint32(4, h);
	ihdr.set([8, 2, 0, 0, 0], 8);
	const raw = new Uint8Array(h * (1 + w * 3));
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) raw.set(rgb, y * (1 + w * 3) + 1 + x * 3);
	}
	return Buffer.concat([
		new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", new Uint8Array()),
	]);
}

const PNG = pngBytes(180, 100, [48, 128, 220]);
const NOW = Date.now();
const ISO = new Date(NOW).toISOString();
const MAIL_KEY = "score-1a2985a0e7fecea6.3";
const MAIL_CONV = `mail:${MAIL_KEY}`;
const MAIL_RAW = "안녕하세요, 현장 사진 첨부드립니다.\n[image: IMG_1438.jpeg]\n확인 부탁드립니다.";
const BODY_HTML = `<p>안녕하세요, 현장 사진 첨부드립니다.</p><p><img src="/api/mail/${MAIL_KEY}/files/0" alt="IMG_1438.jpeg" width="180" height="100"></p><p>확인 부탁드립니다.</p>`;

const hits: string[] = [];

const hub = fakeHub({
	api: (_req, url) => {
		const p = url.pathname;
		hits.push(p);
		if (p === "/api/notices") return json({ items: [], unread: 0 });
		if (p === "/api/integrations") {
			return json({
				items: [
					{
						key: "mail",
						app: "mail",
						label: "개인 메일",
						icon: "mail",
						kind: "app",
						conv: ["mail:"],
						state: "connected",
						notices: [],
						unread: 1,
						needs: { drafts: 1, unread: 1, sentToday: 0, unreplied: 1 },
						account: "me@example.com",
					},
				],
				available: [],
			});
		}
		if (p === "/api/conversations") {
			return json({
				items: [
					{
						target: MAIL_CONV,
						unread: 1,
						read: null,
						mail: {
							subject: "현장 사진 확인 부탁드립니다",
							from: "Sender <sender@example.com>",
							to: "me@example.com",
							source: "score",
							at: ISO,
							summary: "현장 사진을 보냈어요.",
							preview: MAIL_RAW,
							read: false,
							can: [],
							attachments: [
								{ name: "IMG_1438.jpeg", type: "image/png", size: PNG.length, inline: true },
								{ name: "견적서.pdf", type: "application/pdf", size: 2048 },
							],
						},
						last: { ts: ISO, text: "현장 사진 확인 부탁드립니다", from: "bot" },
					},
				],
			});
		}
		if (p === "/api/history" && url.searchParams.get("target") === MAIL_CONV) {
			return json({
				target: MAIL_CONV,
				events: [
					{
						kind: "mail",
						ts: ISO,
						conv: MAIL_CONV,
						target: MAIL_CONV,
						mail: MAIL_KEY,
						subject: "현장 사진 확인 부탁드립니다",
						from: "Sender <sender@example.com>",
						to: "me@example.com",
						source: "score",
						attachments: [
							{ name: "IMG_1438.jpeg", type: "image/png", size: PNG.length, inline: true },
							{ name: "견적서.pdf", type: "application/pdf", size: 2048 },
						],
						text: `Sender <sender@example.com> · 현장 사진 확인 부탁드립니다\n\n현장 사진을 보냈어요.\n\n원문\n${MAIL_RAW}`,
					},
				],
			});
		}
		if (p === "/api/reply/queue") {
			return json({
				items: [
					{
						item: MAIL_CONV,
						ref: "RIMG01",
						kind: "mail",
						app: "mail",
						label: "메일",
						conv: MAIL_CONV,
						at: NOW,
						can: { send: true, revise: true, edit: true, drop: true, restore: false },
						draft: {
							state: "pending",
							toLabel: "받는이",
							to: "sender@example.com",
							subject: "Re: 현장 사진 확인 부탁드립니다",
							text: "사진 잘 받았습니다. 확인 후 다시 연락드리겠습니다.",
							hash: "RIMG01-v1",
						},
						original: { who: "Sender <sender@example.com>", text: MAIL_RAW },
					},
				],
				counts: {},
				triageMin: 1,
				undoSec: 10,
			});
		}
		if (p === "/api/drafts/RIMG01/original") {
			return json({
				kind: "mail",
				key: MAIL_KEY,
				from: "Sender <sender@example.com>",
				to: "me@example.com",
				date: ISO,
				subject: "현장 사진 확인 부탁드립니다",
				text: MAIL_RAW,
				html: false,
				attachments: [
					{ name: "IMG_1438.jpeg", type: "image/png", size: PNG.length, inline: true },
					{ name: "견적서.pdf", type: "application/pdf", size: 2048 },
				],
			});
		}
		if (p === "/api/drafts/RIMG01/files") {
			return json({ files: [], canAttach: false, library: false, editable: false });
		}
		if (p === `/api/mail/${MAIL_KEY}/body`) {
			return new Response(BODY_HTML, {
				headers: {
					"Content-Type": "text/html; charset=utf-8",
					"Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
					"X-Content-Type-Options": "nosniff",
				},
			});
		}
		if (/^\/api\/mail\/[^/]+\/body$/.test(p)) return json({ error: "메일 본문을 찾을 수 없어요" }, 404);
		if (p === `/api/mail/${MAIL_KEY}/files/0`) {
			return new Response(PNG, {
				headers: {
					"Content-Type": "image/png",
					"X-Content-Type-Options": "nosniff",
					"Cache-Control": "private, max-age=86400",
				},
			});
		}
		if (p === "/api/read") return json({ ok: true });
		return undefined;
	},
});

afterAll(() => hub.stop());

describe("inline images hydrate and display immediately", () => {
	for (const [label, width, height] of [
		["desktop", 1280, 900],
		["mobile", 390, 844],
	] as const) {
		test(`${label}: mail detail hydrates non-html mail with [image:] and hides inline attachment from download list`, async () => {
			const v = await hub.view({ width, height });
			await v.navigate(`${hub.origin}/`);
			await waitFor(v, `NT.loaded && CONV.has(${JSON.stringify(MAIL_CONV)})`);
			await run(v, `go("monitoring", ${JSON.stringify(`c:${MAIL_CONV}`)})`);
			await waitFor(
				v,
				`(() => { const f = document.querySelector("#tl .mopen .mb-frame"); return !!f && f.srcdoc.includes('src="data:image/png;base64,') && f.offsetHeight > 80; })()`,
				12_000,
			);
			const state = await ev<{ files: string[]; overflow: boolean; hasImg: boolean }>(
				v,
				`(() => {
					const files = [...document.querySelectorAll("#tl .mopen .mr-fname")].map(e => e.textContent);
					const f = document.querySelector("#tl .mopen .mb-frame");
					return {
						files,
						overflow: document.documentElement.scrollWidth > innerWidth,
						hasImg: !!f && f.srcdoc.includes('src="data:image/png;base64,'),
					};
				})()`,
			);
			expect(state.hasImg).toBe(true);
			expect(state.files).toEqual(["견적서.pdf"]);
			expect(state.overflow).toBe(false);
		}, 30_000);

		test(`${label}: reply-draft card with [image:] auto-expands and shows inline image without clicking 원문 보기`, async () => {
			const v = await hub.view({ width, height });
			await v.navigate(`${hub.origin}/`);
			await waitFor(v, `typeof rqItemCard === "function" && RA.loaded && RA.items.has("RIMG01")`);
			await run(
				v,
				`(() => {
					const box = el("div", { id: "inline-card-host", style: "position:fixed;inset:8px;overflow:auto;z-index:9999;background:var(--bg);padding:8px" });
					document.body.append(box);
					box.append(rqItemCard(RA.items.get("RIMG01")));
				})()`,
			);
			await waitFor(
				v,
				`(() => { const f = document.querySelector("#inline-card-host .od-pane .mb-frame"); return !!f && f.srcdoc.includes('src="data:image/png;base64,') && f.offsetHeight > 80; })()`,
				12_000,
			);
			const res = await ev<{ paneVisible: boolean; overflow: boolean; files: string[] }>(
				v,
				`(() => {
					const pane = document.querySelector("#inline-card-host .od-pane");
					const files = [...document.querySelectorAll("#inline-card-host .od-files .dr-fn")].map(e => e.textContent);
					return {
						paneVisible: !!pane && !pane.hidden,
						overflow: document.documentElement.scrollWidth > innerWidth,
						files,
					};
				})()`,
			);
			expect(res.paneVisible).toBe(true);
			expect(res.overflow).toBe(false);
			expect(res.files).toEqual(["견적서.pdf"]);

			await run(v, `document.querySelector("#inline-card-host .rq-og").click()`);
			await waitFor(v, `document.querySelector("#inline-card-host .od-pane").hidden === true`);
		}, 30_000);
	}

	test("MB.cache enforces LRU eviction keeping recently accessed entries", async () => {
		const v = await hub.view({ width: 800, height: 600 });
		await v.navigate(`${hub.origin}/`);
		await waitFor(v, `typeof MB !== "undefined" && typeof mbPut === "function"`);
		const kept = await ev<{ hasFirst: boolean; hasSecond: boolean; size: number; max: number }>(
			v,
			`(() => {
				MB.cache.clear();
				const max = MB.max;
				for (let i = 0; i < max; i++) mbPut("k-" + i, { html: "<p>" + i + "</p>", remote: false, prep: new Map(), h: 0, w: 0 });
				mbGet("k-0");
				mbPut("k-new", { html: "<p>new</p>", remote: false, prep: new Map(), h: 0, w: 0 });
				return { hasFirst: MB.cache.has("k-0"), hasSecond: MB.cache.has("k-1"), size: MB.cache.size, max };
			})()`,
		);
		expect(kept.size).toBe(kept.max);
		expect(kept.hasFirst).toBe(true);
		expect(kept.hasSecond).toBe(false);
	}, 20_000);

	test("plain-only mail whose /body returns 404 keeps mailTextNode cleanly without error UI", async () => {
		const v = await hub.view({ width: 900, height: 700 });
		await v.navigate(`${hub.origin}/`);
		await waitFor(v, `typeof mailBodyNode === "function"`);
		await run(
			v,
			`(() => {
				const host = el("div", { id: "plain-fallback-host" });
				document.body.append(host);
				host.append(mailBodyNode("zele-abcdef1234567890", false, "텍스트만 있는 메일입니다.", "제목"));
			})()`,
		);
		await waitFor(v, `MB.miss.has("zele-abcdef1234567890")`);
		const txt = await ev<{ text: string; hasFrame: boolean; hasFail: boolean }>(
			v,
			`(() => {
				const h = document.querySelector("#plain-fallback-host");
				return { text: h.textContent, hasFrame: !!h.querySelector(".mb-frame"), hasFail: !!h.querySelector(".mb-fail") };
			})()`,
		);
		expect(txt.text).toContain("텍스트만 있는 메일입니다.");
		expect(txt.hasFrame).toBe(false);
		expect(txt.hasFail).toBe(false);
	}, 20_000);

	test("DRF originalHasInline auto-opens card even when MAILS preview is empty, and Chat Review renders inline images", async () => {
		const v = await hub.view({ width: 1280, height: 800 });
		await v.navigate(`${hub.origin}/`);
		await waitFor(v, `typeof rqOrigHasInlineImg === "function" && typeof crvOrigBodyNode === "function"`);
		const ok = await ev<{ autoByDrf: boolean; crvHasMailBox: boolean }>(
			v,
			`(() => {
				DRF.st["RDRF1"] = { files: [], editable: true, original: true, originalHasInline: true };
				const autoByDrf = rqOrigHasInlineImg({ ref: "RDRF1", t: "mail:no-preview-key", text: "Re: 자료 요청" });
				const node = crvOrigBodyNode({
					mail: { key: ${JSON.stringify(MAIL_KEY)}, html: false, text: "[image: sample_photo.jpeg]\\n이 버전이요", subject: "Re: 자료 요청", hydratable: true, hasInlineImages: true, attachments: [] },
				});
				document.body.append(node);
				return { autoByDrf, crvHasMailBox: node.classList.contains("crv-orig-mail") };
			})()`,
		);
		expect(ok.autoByDrf).toBe(true);
		expect(ok.crvHasMailBox).toBe(true);
		await waitFor(
			v,
			`(() => { const f = document.querySelector(".crv-orig-mail .mb-frame"); return !!f && f.srcdoc.includes('src="data:image/png;base64,'); })()`,
			12_000,
		);
	}, 30_000);
});
