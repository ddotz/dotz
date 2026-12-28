import { afterAll, describe, expect, test } from "bun:test";
import { ev, fakeHub, idleState, json, on, type View } from "./test-web.ts";

const PNG_DATA = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SVG_IMG = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600"><rect width="800" height="600" fill="#e2e8f0"/><rect x="40" y="40" width="720" height="520" fill="#ffffff" stroke="#334155" stroke-width="6"/></svg>`;
const NO_VP_HTML = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>Report</title><style>body{margin:0;padding:16px;font:14px/1.6 sans-serif}</style></head><body><h1>모바일 캔버스</h1><p>뷰포트 메타 없는 문서</p></body></html>`;
const LONG_MD = `# 한글 보고서 작성 가이드\n\n## 1. 개요\n\n이 문서는 표준 보고서 작성 규칙을 정리해요.\n\n## 2. 계층 구조\n\n- 첫 번째 항목\n- 두 번째 항목\n\n### 2.1 세부 규칙\n\n본문 내용이 충분히 길게 이어집니다.\n`.repeat(3);
const ITEMS = [
	{ path: "/tmp/flow-watermark-cleaner-be63a39a-sample2-short-agent.preview.svg", name: "flow-watermark-cleaner-be63a39a-sample2-short-agent.preview.svg" },
	{ path: "/tmp/flow-watermark-cleaner-d6b3b7bc-sample3-long.preview.svg", name: "flow-watermark-cleaner-d6b3b7bc-sample3-long.preview.svg" },
	{ path: "/tmp/flow-watermark-cleaner-1b3c3351-sample1-short-full.preview.svg", name: "flow-watermark-cleaner-1b3c3351-sample1-short-full.preview.svg" },
];

const hub = fakeHub({
	state: idleState(),
	api: (req, url) => {
		const p = url.pathname;
		if (p === "/api/conversations") {
			return json({ items: [{ target: "ch:1576866839747633182", title: "회사용-dotz", kind: "work", preview: "프리뷰 확인", updated: "2026-12-28T07:50:00Z" }] });
		}
		if (p === "/api/history") return json({ target: url.searchParams.get("target") ?? "main", events: [] });
		if (p === "/api/file") {
			const fp = url.searchParams.get("path") ?? "";
			if (req.method === "HEAD") return new Response(null, { status: 200, headers: { "Content-Length": "12345" } });
			if (fp.endsWith(".svg")) return new Response(SVG_IMG, { headers: { "Content-Type": "image/svg+xml" } });
			if (fp.endsWith(".md")) return new Response(LONG_MD, { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
			if (fp.endsWith(".txt")) return new Response("line 1\n".repeat(30) + "very_long_token_without_spaces_".repeat(5), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
			return new Response(PNG_DATA, { headers: { "Content-Type": "image/png" } });
		}
		if (p === "/api/canvas") return new Response(NO_VP_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
		if (p === "/api/flow/asset") return json({ ok: false });
		if (p === "/api/doc/pages") return json({ pages: [{ url: "/api/file?path=/tmp/p1.svg" }, { url: "/api/file?path=/tmp/p2.svg" }] });
		if (p === "/api/deck/preview") {
			return json({
				slideCount: 3,
				slides: [
					{ index: 1, title: "표지 슬라이드 제목이 아주 길게 들어가는 경우", subtitle: "부제목", bullets: ["첫 번째 포인트", "두 번째 포인트"], notes: "발표 노트 내용" },
					{ index: 2, title: "핵심 지표", bullets: ["지표 A", "지표 B"], notes: "" },
					{ index: 3, title: "결론", bullets: ["다음 단계"], notes: "" },
				],
			});
		}
	},
});

afterAll(() => hub.stop());

type Box = { l: number; t: number; r: number; b: number; w: number; h: number; sw: number; cw: number };
type BtnBox = Box & { txt: string; cls: string };

const settled = (v: View) =>
	v.evaluate(`Promise.all(document.getAnimations().map(a => a.finished.catch(() => 0))).then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))).then(() => 0)`);

async function setupView(w: number, h: number): Promise<View> {
	const v = await hub.view({ width: w, height: h }, "/");
	const { waitFor, run } = on(v);
	await waitFor(`typeof go === "function" && typeof lightbox === "function" && typeof canvasOpen === "function" && typeof openDeckViewer === "function" && typeof openReportViewer === "function"`);
	await run(`go("chat", "ch:1576866839747633182")`);
	await waitFor(`current === "chat" && !document.querySelector("#v-chat").classList.contains("cv-listing")`);
	await run(`loadChunk("visual")`);
	await waitFor(`typeof lightboxProOpen === "function" && typeof reportViewerOpen === "function" && typeof deckViewerOpen === "function"`);
	return v;
}

const BOX_JS = `(e => {
	if (!e) return null;
	const r = e.getBoundingClientRect();
	return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), sw: e.scrollWidth, cw: e.clientWidth };
})`;

const HEADER_BTNS_JS = `(rootSel) => {
	const root = document.querySelector(rootSel);
	if (!root) return [];
	return [...root.querySelectorAll("button, a")].filter(el => {
		const s = getComputedStyle(el);
		return !el.hidden && s.display !== "none" && s.visibility !== "hidden";
	}).map(el => {
		const r = el.getBoundingClientRect();
		return {
			txt: (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24),
			cls: String(el.className || "").slice(0, 40),
			l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom),
			w: Math.round(r.width), h: Math.round(r.height), sw: el.scrollWidth, cw: el.clientWidth,
		};
	});
}`;

function assertButtonsInView(btns: BtnBox[], vw: number, vh: number) {
	expect(btns.length).toBeGreaterThan(0);
	for (const b of btns) {
		expect(b.w).toBeGreaterThan(0);
		expect(b.h).toBeGreaterThan(0);
		expect(b.h).toBeLessThanOrEqual(48);
		expect(b.l).toBeGreaterThanOrEqual(-1);
		expect(b.r).toBeLessThanOrEqual(vw + 1);
		expect(b.t).toBeGreaterThanOrEqual(-1);
		expect(b.b).toBeLessThanOrEqual(vh + 1);
	}
}

const VIEWPORTS: [label: string, w: number, h: number, mobile: boolean][] = [
	["mobile-390", 390, 844, true],
	["mobile-360", 360, 800, true],
	["desktop-1280", 1280, 800, false],
];

describe("preview surfaces mobile and desktop layout", () => {
	test("canvasDoc injects viewport meta once when missing and avoids duplicates", async () => {
		const v = await setupView(390, 844);
		const res = await ev<{ added: number; addedContent: string; kept: number; upperKept: number }>(v, `(() => {
			const p = new DOMParser();
			const d1 = p.parseFromString(canvasDoc("<!doctype html><html><head><title>A</title></head><body>Hi</body></html>"), "text/html");
			const m1 = [...d1.querySelectorAll("meta[name]")].filter(m => /^viewport$/i.test(m.getAttribute("name") || ""));
			const d2 = p.parseFromString(canvasDoc('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"></head><body>Hi</body></html>'), "text/html");
			const m2 = [...d2.querySelectorAll("meta[name]")].filter(m => /^viewport$/i.test(m.getAttribute("name") || ""));
			const d3 = p.parseFromString(canvasDoc('<!doctype html><html><head><meta NAME="VIEWPORT" content="width=device-width"></head><body>Hi</body></html>'), "text/html");
			const m3 = [...d3.querySelectorAll("meta[name]")].filter(m => /^viewport$/i.test(m.getAttribute("name") || ""));
			return { added: m1.length, addedContent: m1[0]?.getAttribute("content") || "", kept: m2.length, upperKept: m3.length };
		})()`);
		expect(res).toEqual({
			added: 1,
			addedContent: "width=device-width, initial-scale=1",
			kept: 1,
			upperKept: 1,
		});
		hub.release();
	}, 20_000);

	for (const [label, vw, vh, mobile] of VIEWPORTS) {
		test(`${label}: lightbox pro single, multi, drawer, split, side and fallback`, async () => {
			const v = await setupView(vw, vh);
			const { waitFor, run } = on(v);

			await run(`lightboxProOpen(${JSON.stringify([ITEMS[0]])}, 0)`);
			await waitFor(`document.querySelector("dialog.lbox.lb-pro[open]")`);
			await settled(v);
			const single = await ev<{ docOv: number; dlg: Box; bar: Box; n: Box; acts: Box; x: Box; priBg: string; ic: Box }>(v, `(() => {
				const B = ${BOX_JS};
				const pri = document.querySelector("dialog.lbox.lb-pro .lbp-act.pri");
				return {
					docOv: Math.max(0, document.documentElement.scrollWidth - innerWidth),
					dlg: B(document.querySelector("dialog.lbox.lb-pro")),
					bar: B(document.querySelector("dialog.lbox.lb-pro .lb-bar")),
					n: B(document.querySelector("dialog.lbox.lb-pro .lb-n")),
					acts: B(document.querySelector("dialog.lbox.lb-pro .lbp-acts")),
					x: B(document.querySelector("dialog.lbox.lb-pro .lb-bar .x")),
					priBg: pri ? getComputedStyle(pri).backgroundColor : "",
					ic: B(document.querySelector("dialog.lbox.lb-pro .lbp-act.lbp-ic")),
				};
			})()`);
			expect(single.docOv).toBe(0);
			expect(single.dlg.sw).toBeLessThanOrEqual(single.dlg.cw + 1);
			expect(single.bar.sw).toBeLessThanOrEqual(single.bar.cw + 1);
			expect(single.bar.r).toBeLessThanOrEqual(vw + 1);
			expect(single.n.w).toBeGreaterThanOrEqual(100);
			expect(single.acts.l).toBeGreaterThanOrEqual(-1);
			expect(single.acts.r).toBeLessThanOrEqual(vw + 1);
			expect(single.x.l).toBeGreaterThanOrEqual(0);
			expect(single.x.r).toBeLessThanOrEqual(vw + 1);
			expect(single.priBg).not.toBe("rgba(255, 255, 255, 0.12)");
			expect(single.ic.w).toBe(single.ic.h);
			await run(`document.querySelector("dialog.lbox.lb-pro").close()`);
			await waitFor(`!document.querySelector("dialog.lbox.lb-pro")`);

			await run(`lightboxProOpen(${JSON.stringify(ITEMS)}, 0)`);
			await waitFor(`document.querySelector("dialog.lbox.lb-pro[open] .lbp-strip")`);
			await settled(v);
			const multi = await ev<{ dlg: Box; prev: Box; next: Box; strip: Box; bar: Box }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					dlg: B(document.querySelector("dialog.lbox.lb-pro")),
					prev: B(document.querySelector("dialog.lbox.lb-pro .lb-nav.prev")),
					next: B(document.querySelector("dialog.lbox.lb-pro .lb-nav.next")),
					strip: B(document.querySelector("dialog.lbox.lb-pro .lbp-strip")),
					bar: B(document.querySelector("dialog.lbox.lb-pro .lb-bar")),
				};
			})()`);
			expect(multi.dlg.sw).toBeLessThanOrEqual(multi.dlg.cw + 1);
			expect(multi.bar.sw).toBeLessThanOrEqual(multi.bar.cw + 1);
			expect(multi.prev.l).toBeGreaterThanOrEqual(0);
			expect(multi.next.r).toBeLessThanOrEqual(vw + 1);
			expect(multi.strip.l).toBeGreaterThanOrEqual(0);
			expect(multi.strip.r).toBeLessThanOrEqual(vw + 1);

			await run(`[...document.querySelectorAll("dialog.lbox.lb-pro .lbp-acts button")].find(b => (b.getAttribute("aria-label") || "").includes("정보"))?.click()`);
			await waitFor(`!document.querySelector("dialog.lbox.lb-pro .lbp-drawer").hidden`);
			await settled(v);
			const dr = await ev<{ dlg: Box; body: Box; stage: Box; drawer: Box }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					dlg: B(document.querySelector("dialog.lbox.lb-pro")),
					body: B(document.querySelector("dialog.lbox.lb-pro .lbp-body")),
					stage: B(document.querySelector("dialog.lbox.lb-pro .lb-img")),
					drawer: B(document.querySelector("dialog.lbox.lb-pro .lbp-drawer")),
				};
			})()`);
			expect(dr.dlg.sw).toBeLessThanOrEqual(dr.dlg.cw + 1);
			expect(dr.drawer.l).toBeGreaterThanOrEqual(-1);
			expect(dr.drawer.r).toBeLessThanOrEqual(vw + 1);
			expect(dr.drawer.b).toBeLessThanOrEqual(vh + 1);
			if (mobile) {
				expect(dr.stage.w).toBeGreaterThanOrEqual(vw - 2);
				expect(dr.drawer.w).toBeGreaterThanOrEqual(vw - 2);
				expect(dr.drawer.h).toBeLessThanOrEqual(Math.ceil(dr.body.h * 0.6) + 2);
			} else {
				expect(dr.drawer.l).toBeGreaterThanOrEqual(dr.stage.r - 1);
				expect(dr.drawer.w).toBeLessThanOrEqual(320);
			}
			await run(`document.querySelector("dialog.lbox.lb-pro").close()`);
			await waitFor(`!document.querySelector("dialog.lbox.lb-pro")`);

			await run(`lightboxProOpen(${JSON.stringify(ITEMS)}, 0, { compare: "split" })`);
			await waitFor(`document.querySelector("dialog.lbox.lb-pro .lbp-curtain")`);
			await settled(v);
			const split = await ev<{ dlg: Box; body: Box; curtain: Box }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					dlg: B(document.querySelector("dialog.lbox.lb-pro")),
					body: B(document.querySelector("dialog.lbox.lb-pro .lbp-body")),
					curtain: B(document.querySelector("dialog.lbox.lb-pro .lbp-curtain")),
				};
			})()`);
			expect(split.dlg.sw).toBeLessThanOrEqual(split.dlg.cw + 1);
			expect(split.body.sw).toBeLessThanOrEqual(split.body.cw + 1);
			expect(split.curtain.sw).toBeLessThanOrEqual(split.curtain.cw + 1);
			expect(split.curtain.l).toBeGreaterThanOrEqual(-1);
			expect(split.curtain.r).toBeLessThanOrEqual(vw + 1);
			await run(`document.querySelector("dialog.lbox.lb-pro").close()`);
			await waitFor(`!document.querySelector("dialog.lbox.lb-pro")`);

			await run(`lightboxProOpen(${JSON.stringify(ITEMS)}, 0, { compare: "side" })`);
			await waitFor(`document.querySelector("dialog.lbox.lb-pro .lbp-side-grid")`);
			await settled(v);
			const side = await ev<{ dlg: Box; body: Box; grid: Box; panes: Box[] }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					dlg: B(document.querySelector("dialog.lbox.lb-pro")),
					body: B(document.querySelector("dialog.lbox.lb-pro .lbp-body")),
					grid: B(document.querySelector("dialog.lbox.lb-pro .lbp-side-grid")),
					panes: [...document.querySelectorAll("dialog.lbox.lb-pro .lbp-side-pane")].map(B),
				};
			})()`);
			expect(side.dlg.sw).toBeLessThanOrEqual(side.dlg.cw + 1);
			expect(side.body.sw).toBeLessThanOrEqual(side.body.cw + 1);
			expect(side.grid.sw).toBeLessThanOrEqual(side.grid.cw + 1);
			expect(side.panes).toHaveLength(2);
			for (const pane of side.panes) {
				expect(pane.l).toBeGreaterThanOrEqual(-1);
				expect(pane.r).toBeLessThanOrEqual(vw + 1);
				expect(pane.b).toBeLessThanOrEqual(vh + 1);
			}
			if (mobile) {
				expect(side.panes[1]!.t).toBeGreaterThanOrEqual(side.panes[0]!.b - 2);
			} else {
				expect(side.panes[1]!.l).toBeGreaterThanOrEqual(side.panes[0]!.r - 2);
			}
			await run(`document.querySelector("dialog.lbox.lb-pro").close()`);
			await waitFor(`!document.querySelector("dialog.lbox.lb-pro")`);

			await run(`lightboxAt(${JSON.stringify(ITEMS)}, 0)`);
			await waitFor(`document.querySelector("dialog.lbox:not(.lb-pro)[open]")`);
			await settled(v);
			const fb = await ev<{ docOv: number; dlg: Box; bar: Box; n: Box; prev: Box; next: Box; btns: BtnBox[] }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					docOv: Math.max(0, document.documentElement.scrollWidth - innerWidth),
					dlg: B(document.querySelector("dialog.lbox")),
					bar: B(document.querySelector("dialog.lbox .lb-bar")),
					n: B(document.querySelector("dialog.lbox .lb-n")),
					prev: B(document.querySelector("dialog.lbox .lb-nav.prev")),
					next: B(document.querySelector("dialog.lbox .lb-nav.next")),
					btns: (${HEADER_BTNS_JS})("dialog.lbox .lb-bar"),
				};
			})()`);
			expect(fb.docOv).toBe(0);
			expect(fb.dlg.sw).toBeLessThanOrEqual(fb.dlg.cw + 1);
			expect(fb.bar.sw).toBeLessThanOrEqual(fb.bar.cw + 1);
			expect(fb.n.w).toBeGreaterThanOrEqual(100);
			expect(fb.prev.l).toBeGreaterThanOrEqual(0);
			expect(fb.next.r).toBeLessThanOrEqual(vw + 1);
			assertButtonsInView(fb.btns, vw, vh);
			await run(`document.querySelector("dialog.lbox").close()`);
			await waitFor(`!document.querySelector("dialog.lbox")`);
			hub.release();
		}, 30_000);

		test(`${label}: deck viewer, report viewer (md & pdf), html canvas, and text viewer`, async () => {
			const v = await setupView(vw, vh);
			const { waitFor, run } = on(v);

			await run(`openDeckViewer("/tmp/deck.pptx", "company-quarterly-deck-2026-long-name.pptx", "")`);
			await waitFor(`document.querySelector("#canvas .dk-frame")`);
			await settled(v);
			const dk = await ev<{ docOv: number; pane: Box; hd: Box; n: Box; frame: Box; btns: BtnBox[] }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					docOv: Math.max(0, document.documentElement.scrollWidth - innerWidth),
					pane: B(document.querySelector("#canvas")),
					hd: B(document.querySelector("#canvas .dk-hd")),
					n: B(document.querySelector("#canvas .dk-hd .apps-n")),
					frame: B(document.querySelector("#canvas .dk-frame")),
					btns: (${HEADER_BTNS_JS})("#canvas .dk-hd"),
				};
			})()`);
			expect(dk.docOv).toBe(0);
			expect(dk.pane.sw).toBeLessThanOrEqual(dk.pane.cw + 1);
			expect(dk.hd.sw).toBeLessThanOrEqual(dk.hd.cw + 1);
			expect(dk.n.w).toBeGreaterThanOrEqual(80);
			expect(dk.frame.r).toBeLessThanOrEqual(vw + 1);
			assertButtonsInView(dk.btns, vw, vh);

			await run(`document.querySelectorAll("#canvas .dk-hd .dk-tog")[2]?.click()`);
			await waitFor(`document.querySelector("#canvas").classList.contains("dk-full")`);
			await settled(v);
			const dkFull = await ev<{ pane: Box; hd: Box; n: Box; btns: BtnBox[] }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					pane: B(document.querySelector("#canvas.dk-full")),
					hd: B(document.querySelector("#canvas.dk-full .dk-hd")),
					n: B(document.querySelector("#canvas.dk-full .dk-hd .apps-n")),
					btns: (${HEADER_BTNS_JS})("#canvas.dk-full .dk-hd"),
				};
			})()`);
			expect([dkFull.pane.l, dkFull.pane.t, dkFull.pane.w, dkFull.pane.h]).toEqual([0, 0, vw, vh]);
			expect(dkFull.pane.sw).toBeLessThanOrEqual(dkFull.pane.cw + 1);
			expect(dkFull.hd.sw).toBeLessThanOrEqual(dkFull.hd.cw + 1);
			expect(dkFull.n.w).toBeGreaterThanOrEqual(80);
			assertButtonsInView(dkFull.btns, vw, vh);
			await run(`canvasClose()`);
			await waitFor(`document.querySelector("#canvas").hidden`);

			await run(`openReportViewer("/tmp/SKILL.md", "hwp-exec-brief-template-guide.SKILL.md", "", { kind: "md" })`);
			await waitFor(`document.querySelector("#canvas .rv-article")`);
			await settled(v);
			const rvMd = await ev<{ docOv: number; pane: Box; hd: Box; n: Box; btns: BtnBox[] }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					docOv: Math.max(0, document.documentElement.scrollWidth - innerWidth),
					pane: B(document.querySelector("#canvas")),
					hd: B(document.querySelector("#canvas .rv-hd")),
					n: B(document.querySelector("#canvas .rv-hd .apps-n")),
					btns: (${HEADER_BTNS_JS})("#canvas .rv-hd"),
				};
			})()`);
			expect(rvMd.docOv).toBe(0);
			expect(rvMd.pane.sw).toBeLessThanOrEqual(rvMd.pane.cw + 1);
			expect(rvMd.hd.sw).toBeLessThanOrEqual(rvMd.hd.cw + 1);
			expect(rvMd.n.w).toBeGreaterThanOrEqual(80);
			assertButtonsInView(rvMd.btns, vw, vh);
			await run(`canvasClose()`);
			await waitFor(`document.querySelector("#canvas").hidden`);

			await run(`openReportViewer("/tmp/report.pdf", "company-standard-quarterly-report.pdf", "", { kind: "pdf" })`);
			await waitFor(`document.querySelector("#canvas .rv-pdf-body")`);
			await settled(v);
			const rvPdf = await ev<{ docOv: number; pane: Box; hd: Box; n: Box; btns: BtnBox[] }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					docOv: Math.max(0, document.documentElement.scrollWidth - innerWidth),
					pane: B(document.querySelector("#canvas")),
					hd: B(document.querySelector("#canvas .rv-hd")),
					n: B(document.querySelector("#canvas .rv-hd .apps-n")),
					btns: (${HEADER_BTNS_JS})("#canvas .rv-hd"),
				};
			})()`);
			expect(rvPdf.docOv).toBe(0);
			expect(rvPdf.pane.sw).toBeLessThanOrEqual(rvPdf.pane.cw + 1);
			expect(rvPdf.hd.sw).toBeLessThanOrEqual(rvPdf.hd.cw + 1);
			expect(rvPdf.n.w).toBeGreaterThanOrEqual(80);
			assertButtonsInView(rvPdf.btns, vw, vh);
			await run(`canvasClose()`);
			await waitFor(`document.querySelector("#canvas").hidden`);

			await run(`canvasOpen("/tmp/sample.preview.html", "sample-long-report-preview.html")`);
			await waitFor(`(() => { const f = document.querySelector("#canvas iframe"); return !document.querySelector("#canvas").hidden && !!f && !!f.contentDocument && f.contentDocument.body && f.contentDocument.body.textContent.includes("모바일 캔버스"); })()`);
			await settled(v);
			const cvs = await ev<{ docOv: number; pane: Box; hd: Box; n: Box; btns: BtnBox[]; hasVp: boolean }>(v, `(() => {
				const B = ${BOX_JS};
				const idoc = document.querySelector("#canvas iframe").contentDocument;
				const hasVp = [...idoc.querySelectorAll("meta[name]")].some(m => /^viewport$/i.test(m.getAttribute("name") || ""));
				return {
					docOv: Math.max(0, document.documentElement.scrollWidth - innerWidth),
					pane: B(document.querySelector("#canvas")),
					hd: B(document.querySelector("#canvas .apps-hd")),
					n: B(document.querySelector("#canvas .apps-hd .apps-n")),
					btns: (${HEADER_BTNS_JS})("#canvas .apps-hd"),
					hasVp,
				};
			})()`);
			expect(cvs.docOv).toBe(0);
			expect(cvs.pane.sw).toBeLessThanOrEqual(cvs.pane.cw + 1);
			expect(cvs.hd.sw).toBeLessThanOrEqual(cvs.hd.cw + 1);
			expect(cvs.n.w).toBeGreaterThanOrEqual(80);
			expect(cvs.hasVp).toBe(true);
			assertButtonsInView(cvs.btns, vw, vh);
			await run(`canvasClose()`);
			await waitFor(`document.querySelector("#canvas").hidden`);

			await run(`viewerShow("/tmp/xml_anatomy.txt", "xml_anatomy_super_long_filename_test.txt", "", ${JSON.stringify("line 1\n".repeat(20) + "very_long_token_without_spaces_".repeat(5))}, false)`);
			await waitFor(`document.querySelector("dialog.tbox[open]")`);
			await settled(v);
			const tb = await ev<{ docOv: number; dlg: Box; hd: Box; n: Box; body: Box; btns: BtnBox[] }>(v, `(() => {
				const B = ${BOX_JS};
				return {
					docOv: Math.max(0, document.documentElement.scrollWidth - innerWidth),
					dlg: B(document.querySelector("dialog.tbox")),
					hd: B(document.querySelector("dialog.tbox .fs-hd")),
					n: B(document.querySelector("dialog.tbox .tv-n")),
					body: B(document.querySelector("dialog.tbox .tv-body")),
					btns: (${HEADER_BTNS_JS})("dialog.tbox .fs-hd"),
				};
			})()`);
			expect(tb.docOv).toBe(0);
			expect(tb.dlg.sw).toBeLessThanOrEqual(tb.dlg.cw + 1);
			expect(tb.hd.sw).toBeLessThanOrEqual(tb.hd.cw + 1);
			expect(tb.n.w).toBeGreaterThanOrEqual(80);
			expect(tb.body.sw).toBeLessThanOrEqual(tb.body.cw + 1);
			assertButtonsInView(tb.btns, vw, vh);
			await run(`document.querySelector("dialog.tbox").close()`);
			await waitFor(`!document.querySelector("dialog.tbox")`);
			hub.release();
		}, 30_000);
	}
});
