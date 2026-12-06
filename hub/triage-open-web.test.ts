// 빠른 처리 opens a card whole (owner 2026-12-01): the original under 원문 보기 and the whole draft show without a tap, and a mail's pictures, its own and the
// remote ones, load in that original at once; the next card's original and pictures are fetched while this one is read, and 원문 숨기기 / 접기 still fold them.
// Shots are written only when TRIAGE_SHOTS names a folder.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { fakeHub, json, on } from "./test-web.ts";

const SHOTS = process.env.TRIAGE_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

function png(w: number, h: number, rgb: [number, number, number]): Uint8Array {
	const chunk = (type: string, data: Uint8Array) => {
		const b = new Uint8Array(12 + data.length), dv = new DataView(b.buffer);
		dv.setUint32(0, data.length);
		b.set(new TextEncoder().encode(type), 4);
		b.set(data, 8);
		dv.setUint32(8 + data.length, Bun.hash.crc32(b.subarray(4, 8 + data.length)));
		return b;
	};
	const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
	dv.setUint32(0, w); dv.setUint32(4, h); ihdr.set([8, 2, 0, 0, 0], 8);
	const raw = new Uint8Array(h * (1 + w * 3));
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb.map(c => Math.round(c * (0.5 + (0.5 * x) / w))), y * (1 + w * 3) + 1 + x * 3);
	return Buffer.concat([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]);
}

const NOW = Date.now();
const LONG_ORIG = "안녕하세요, 지난주에 말씀드린 견적 건으로 다시 연락드려요. 첨부한 도면 기준으로 수량이 바뀌어서 단가를 한 번 더 확인하고 싶습니다.";
const LONG_DRAFT = ["안녕하세요, 연락 주셔서 감사합니다.", "", "보내주신 도면 기준으로 수량을 다시 계산해 봤어요.", "기존 300개에서 450개로 늘어나면 단가는 개당 1,200원으로 맞춰 드릴 수 있습니다.", "납기는 발주 후 3주 정도 걸리고, 급하시면 1차분 200개를 먼저 보내드릴게요.", "운송비는 저희가 부담하고, 포장은 지난번과 같은 방식으로 하겠습니다.", "견적서는 오늘 오후에 정리해서 다시 보내드릴게요.", "", "궁금한 점 있으시면 편하게 연락 주세요.", "감사합니다.", "김도현 드림"].join("\n");
const mailItem = (n: number) => ({ item: `mail:org-${n}`, ref: `ROPEN${n}`, kind: "mail", app: "mail", label: "메일", conv: `mail:org-${n}`, at: NOW - n * 1000,
	can: { send: true, revise: true, edit: true, drop: true, restore: false },
	draft: { state: "pending", toLabel: "받는이", to: "lee@example.com", subject: "Re: 견적 다시 부탁드려요", text: LONG_DRAFT, hash: `ROPEN${n}-v1` },
	original: { who: "이서준 <lee@example.com>", text: LONG_ORIG } });
const queue = [mailItem(1), mailItem(2)];
const bodyOf = (n: number, origin: string) => `<p>${LONG_ORIG}</p><p><img src="/api/mail/org-${n}/img" alt="도면" width="320" height="120"></p><p>아래는 지난번 납품 사진이에요.</p><p><img data-rsrc="${origin}/api/remote-${n}.png" alt="납품 사진" width="320" height="120"></p><p>확인 부탁드립니다.<br>이서준 드림</p>`;
const hits: string[] = [], waiters: [string, () => void][] = [];
const requested = (p: string) => hits.includes(p) ? Promise.resolve() : new Promise<void>((resolve, reject) => {
	waiters.push([p, resolve]);
	AbortSignal.timeout(10_000).addEventListener("abort", () => reject(new Error(`no request for ${p}`)));
});
const hub = fakeHub({
	api: (_req, url) => {
		const p = url.pathname;
		hits.push(p);
		for (const [w, r] of waiters) if (w === p) r();
		if (p === "/api/reply/queue") return json({ items: queue, counts: {}, triageMin: 1, undoSec: 10 });
		const org = /^\/api\/drafts\/ROPEN(\d)\/(original|files)$/.exec(p);
		if (org) return org[2] === "files" ? json({ files: [], canAttach: false, library: false, editable: false })
			: json({ key: `org-${org[1]}`, from: "이서준 <lee@example.com>", to: "kim@example.com", subject: "견적 다시 부탁드려요", date: new Date(NOW).toISOString(), text: LONG_ORIG, html: true, attachments: [] });
		const body = /^\/api\/mail\/org-(\d)\/body$/.exec(p);
		if (body) return new Response(bodyOf(Number(body[1]), url.origin), { headers: { "content-type": "text/html; charset=utf-8" } });
		if (/^\/api\/mail\/org-\d\/img$/.test(p)) return new Response(png(320, 120, [40, 110, 220]), { headers: { "content-type": "image/png" } });
		if (/^\/api\/remote-\d\.png$/.test(p)) return new Response(png(320, 120, [230, 120, 40]), { headers: { "content-type": "image/png" } });
	},
});
afterAll(() => hub.stop());

const CARD = ".tq-body .ra-card";
async function openAt(width: number) {
	const view = await hub.view({ width, height: 900 });
	const h = on(view);
	await view.navigate(`${hub.origin}/`);
	await h.waitFor(`typeof tqOpen === "function" && RA.loaded`);
	await h.run(`document.documentElement.dataset.theme = "light"`);
	await h.run(`go("monitoring", "replies")`);
	await h.waitFor(`document.querySelector(".rq-fast") && !document.querySelector(".rq-fast").hidden`);
	await h.run(`document.querySelector(".rq-fast").click()`);
	await h.waitFor(`TQ.h && document.querySelector("${CARD}")`);
	return { view, ...h };
}
const shown = `(() => { const c = document.querySelector("${CARD}"), cmp = c.querySelector(".rq-cmp"), origCol = c.querySelector(".rq-col-orig"), draftCol = c.querySelector(".rq-col-draft"), og = c.querySelector(".rq-og"), pane = c.querySelector(".rq-og-wrap .od-pane"), body = c.querySelector(".rq-body"), more = c.querySelector(".rq-more"), f = c.querySelector(".mb-frame");
	const origRect = origCol && origCol.getBoundingClientRect(), draftRect = draftCol && draftCol.getBoundingClientRect();
	const paneStyle = pane ? getComputedStyle(pane) : null;
	return { ref: c.dataset.ref, split: c.classList.contains("rq-split"), cmp: !!cmp, origCol: !!origCol, draftCol: !!draftCol,
		sideBySide: !!(origRect && draftRect && draftRect.left >= origRect.right - 1),
		stacked: !!(origRect && draftRect && draftRect.top >= origRect.bottom - 1),
		og: !!og, pane: !!pane && !pane.hidden, paneOv: paneStyle ? paneStyle.overflowY : "", paneMaxH: paneStyle ? paneStyle.maxHeight : "",
		clamp: body.classList.contains("clamp"), more: !!more,
		full: body.scrollHeight <= body.clientHeight + 1, frame: f ? f.offsetHeight : 0, inline: !!f && f.srcdoc.includes('src="data:image/png'), remote: !!f && f.srcdoc.includes('/api/remote-'), note: (c.querySelector(".mb-note") || { textContent: "" }).textContent }; })()`;
const framed = `(() => { const f = document.querySelector("${CARD} .mb-frame"); return !!f && f.offsetHeight > 150 && f.srcdoc.includes("/api/remote-"); })()`;

for (const width of [390, 1280]) {
	describe(`빠른 처리 at ${width}px`, async () => {
		const { view, waitFor, ev, run } = await openAt(width);
		test("the card opens side-by-side on desktop (stacked on mobile) with unfolded original & draft, no 펼치기 clamp, and no nested scroll", async () => {
			const loaded = await waitFor(framed, 8_000).then(() => true, () => false);
			if (SHOTS) {
				await waitFor(`document.getAnimations().every(a => a.playState !== "running")`);
				await Bun.write(join(SHOTS, `triage-${width}.png`), await view.screenshot());
				await run(`document.querySelector("${CARD} .rq-og-wrap").scrollIntoView()`);
				await Bun.write(join(SHOTS, `triage-${width}-original.png`), await view.screenshot());
				await run(`document.querySelector("${CARD} .rq-body").scrollIntoView()`);
				await Bun.write(join(SHOTS, `triage-${width}-draft.png`), await view.screenshot());
				await run(`document.querySelector(".tq-body").scrollTop = 0`);
			}
			expect(loaded).toBe(true);
			expect(await ev(shown)).toMatchObject({
				ref: "ROPEN1", split: true, cmp: true, origCol: true, draftCol: true,
				sideBySide: width >= 1024, stacked: width < 1024,
				og: false, pane: true, paneOv: "visible", paneMaxH: "none",
				clamp: false, more: false, full: true, inline: true, remote: true, note: "바깥 이미지를 보고 있어요",
			});
			expect(hits).toContain("/api/remote-1.png");
		}, 30_000);
		if (width === 1280) {
			test("the next card's original and pictures are fetched while this one is read, so → shows it whole side-by-side", async () => {
				await Promise.all(["/api/drafts/ROPEN2/original", "/api/mail/org-2/body", "/api/mail/org-2/img", "/api/remote-2.png"].map(requested));
				await run(`document.body.focus(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
				await waitFor(`document.querySelector("${CARD}").dataset.ref === "ROPEN2"`);
				await waitFor(framed);
				expect(await ev(shown)).toMatchObject({ ref: "ROPEN2", split: true, cmp: true, sideBySide: true, og: false, pane: true, paneOv: "visible", clamp: false, more: false, full: true });
			}, 30_000);
		}
	});
}
