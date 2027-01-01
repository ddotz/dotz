import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { ev, fakeHub, idleState, json, run, waitFor } from "./test-web.ts";

const MP4_1920X1080 = gunzipSync(Buffer.from(
	"H4sICCm5N2sCA3Rlc3QtMTkyMHgxMDgwLm1wNADtVD+PHDUU996FCwVCFIc4nQ7JEUFccbs3M/uH48REwBGxBUg0pEBIg9f23IzWHvts795uqhQpolSp+A4UUIIUKVIKCiK+ACfRIAECIQHfYHmezbJ7CSAalMbWb+z3/H7v+fm9mUEI4dxNdWmVRGgN+RWehIxpLHUnRmh9Uyo1RggJOS4YOjfWf4ZpFzWQx3I0zrMe1d9A/zrWAFecIUOQP3LD+sz1v4m2+5jnfzj34g2ELhzU6mXOnIV1hwvrVjx2l76NLyQrCQhYskfvntSpfvBVrTQLJszCMi4ZX2VeA131ScUE95wGkWWVg7A5lnXQ1TQvs7lthxmeryT1zMgIPJcbl6wbCJDvWWfZCucz37R/KAVcHK7dB6G/YDz/LvB7SSs5aMVRhEU5mCS9zorL1mwGcxtYR4237u/Ovkfbx7CeocnaKz/ef9t35YKfvn794we4gTaKb27wPagvek4Tqx8m4Z/NgTPzCm/eXTR/y7q6+mjJW/PyDlyKnt9fxgHb9blp+9Zyj6olfx3SQoMRc75rH0per35cWu0QdNUQrcVqgZrl/DV4+VOnfMAXGamd60pCqXIoVZz4UoH+dG449Hj7jgQWZG42nprNqu+u/nLvp7P+l5/sfYvPXvrtd19P3MRUGY7jXhebdpIkeNDu9qIuAUO/BYT9996/+k6zg9+8dgRMxikYjpSeCp47nERRu5lESRc2C+f04f7+6elpy79hSpCqpczxvj+lVTgpgKO0K1VlDzElA0LTCMNblLYx4wOh6DCND6PDCJOKiKnlaTQBfRLHMZY8LfgE29EApFexttM09nNmWBq3InCCCctywlnmI3qPzJDqmKdxD9PCKEkycI2xM1yI0oJ0MDlg1EEK9ETCzDhh11XF0yTegxNzYl2m7bDUQH0Y4ERnKs8td2kzwa4w4AGBulgoNSQFaNliM8FWlJQvNyJcmfoQWkrifCJl5bgRBEiwPxAjQ6YZVVKTOiWoEfxhygpCANEQz8kNkdyHOuXlceE0SEM+BXOadBdiBp8uqNhSXnE6cmknwnUAXxbDbeFLTrO/MvZ2Q1NqcizhI+A+M1DSLlQVn/h80qjVA1H7wPVKJmnvNRCs4zrt4FJDoaGp0AeIRU6gh74jCL6zrWf5rZsvPLiNNn54MuPXz+8GBAQEBAQEBAQEBAQEBAQEBAQEBAQEBPyv+ONPFd1DKswdAAA=",
	"base64",
));

const SVG_PIC = (fill: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="1200" height="800" fill="${fill}"/></svg>`;

function serveVideo(req: Request): Response {
	const total = MP4_1920X1080.length;
	const base = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes" };
	if (req.method === "HEAD") return new Response(null, { status: 200, headers: { ...base, "Content-Length": String(total) } });
	const range = req.headers.get("range");
	const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
	if (m) {
		const start = Number(m[1]);
		const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
		const slice = MP4_1920X1080.subarray(start, end + 1);
		return new Response(slice, {
			status: 206,
			headers: { ...base, "Content-Length": String(slice.length), "Content-Range": `bytes ${start}-${end}/${total}` },
		});
	}
	return new Response(MP4_1920X1080, { status: 200, headers: { ...base, "Content-Length": String(total) } });
}

let history: Record<string, unknown>[] = [];
const hub = fakeHub({
	state: () => idleState(),
	api(req, url) {
		if (url.pathname === "/api/history") return json({ target: url.searchParams.get("target") ?? "main", events: history });
		if (url.pathname === "/api/file") {
			const fp = url.searchParams.get("path") ?? "";
			if (fp.endsWith(".mp4")) return serveVideo(req);
			const fill = fp.includes("img-b") ? "#3a7" : fp.includes("img-c") ? "#67b" : "#e96";
			return new Response(SVG_PIC(fill), { headers: { "Content-Type": "image/svg+xml" } });
		}
		if (url.pathname === "/api/items" || url.pathname === "/api/activity" || url.pathname === "/api/notices" || url.pathname === "/api/monitors" || url.pathname === "/api/integrations" || url.pathname === "/api/conversations") {
			return json({ items: [] });
		}
		return undefined;
	},
});

afterEach(() => hub.release());
afterAll(() => hub.stop());

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
type BtnMetrics = Box & { position: string; bg: string; color: string; whiteSpace: string };
type GridMetrics = {
	chunkLoaded: boolean;
	videoWidth: number;
	videoHeight: number;
	docOverflow: boolean;
	tlOverflow: boolean;
	grid: Box;
	thumbs: Box[];
	vItem: Box;
	vBox: Box;
	vWrap: Box;
	vEl: Box;
	vActs: Box & { position: string };
	imgEdits: BtnMetrics[];
	vidEdit: BtnMetrics;
	vExp: BtnMetrics;
	vDl: BtnMetrics;
};

const MEASURE_GRID = `(() => {
	const r = el => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
	const btn = el => { const s = getComputedStyle(el); return { ...r(el), position: s.position, bg: s.backgroundColor, color: s.color, whiteSpace: s.whiteSpace }; };
	const grid = document.querySelector("#timeline .mfiles-grid .mfiles-grid-in");
	const vBox = grid.querySelector(".fbox.has-vid");
	const vItem = vBox.closest(".fitem");
	const vWrap = vBox.querySelector(".vwrap");
	const vEl = vBox.querySelector("video.vthumb");
	const vActs = vBox.querySelector(".vacts");
	const tl = document.querySelector("#timeline");
	return {
		chunkLoaded: APP_CHUNKS_READY.has("flow-director"),
		videoWidth: vEl.videoWidth,
		videoHeight: vEl.videoHeight,
		docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
		tlOverflow: tl.scrollWidth > tl.clientWidth + 1,
		grid: r(grid),
		thumbs: [...grid.querySelectorAll(".thumb")].map(r),
		vItem: r(vItem),
		vBox: r(vBox),
		vWrap: r(vWrap),
		vEl: r(vEl),
		vActs: { ...r(vActs), position: getComputedStyle(vActs).position },
		imgEdits: [...grid.querySelectorAll(".fbox:not(.has-vid) .fedit")].map(btn),
		vidEdit: btn(vActs.querySelector(".fedit")),
		vExp: btn(vActs.querySelector(".vexp")),
		vDl: btn(vActs.querySelector(".fdl")),
	};
})()`;

const intersects = (a: Box, b: Box) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
const inside = (inner: Box, outer: Box) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1 && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
const isDarkScrim = (bg: string) => /^rgba\(\s*0,\s*0,\s*0,\s*0\.[4-9]\d*\)$/.test(bg);

describe("chat media attachments without loading flow-director chunk", () => {
	test("desktop 1280x860: mixed grid keeps 1920x1080 video inside its grid cell and styles .fedit/.vacts", async () => {
		history = [
			{
				ts: "2027-01-01T00:00:01Z",
				kind: "message",
				source: "web",
				author: "owner",
				text: "이미지와 영상 첨부 테스트",
				files: [
					{ path: "/uploads/img-a.png", name: "img-a.png", type: "image/png" },
					{ path: "/uploads/img-b.png", name: "img-b.png", type: "image/png" },
					{ path: "/uploads/clip-1080p.mp4", name: "clip-1080p.mp4", type: "video/mp4" },
				],
			},
		];
		const v = await hub.view({ width: 1280, height: 860 }, "/#chat/main");
		await waitFor(v, `(() => { const el = document.querySelector("#timeline .mfiles-grid video.vthumb"); return !!el && el.videoWidth === 1920 && el.videoHeight === 1080; })()`);

		const m = await ev<GridMetrics>(v, MEASURE_GRID);
		expect(m.chunkLoaded).toBe(false);
		expect(m.videoWidth).toBe(1920);
		expect(m.videoHeight).toBe(1080);
		expect(m.docOverflow).toBe(false);
		expect(m.tlOverflow).toBe(false);

		expect(inside(m.vItem, m.grid)).toBe(true);
		expect(inside(m.vBox, m.vItem)).toBe(true);
		expect(inside(m.vWrap, m.vBox)).toBe(true);
		expect(inside(m.vEl, m.vWrap)).toBe(true);

		const refThumb = m.thumbs[0]!;
		expect(Math.abs(m.vEl.width - refThumb.width)).toBeLessThanOrEqual(2);
		expect(Math.abs(m.vEl.height - refThumb.height)).toBeLessThanOrEqual(2);
		for (const th of m.thumbs) expect(intersects(m.vEl, th)).toBe(false);

		expect(m.vActs.position).toBe("absolute");
		expect(inside(m.vActs, m.vBox)).toBe(true);

		expect(m.imgEdits).toHaveLength(2);
		for (const ed of m.imgEdits) {
			expect(ed.position).toBe("absolute");
			expect(isDarkScrim(ed.bg)).toBe(true);
			expect(ed.color).toBe("rgb(255, 255, 255)");
			expect(ed.height).toBeLessThanOrEqual(32);
			expect(ed.width).toBeGreaterThan(ed.height);
		}
		expect(isDarkScrim(m.vidEdit.bg)).toBe(true);
		expect(m.vidEdit.color).toBe("rgb(255, 255, 255)");
		expect(m.vidEdit.height).toBeLessThanOrEqual(36);
		expect(m.vidEdit.width).toBeGreaterThan(m.vidEdit.height);
		expect(isDarkScrim(m.vExp.bg)).toBe(true);
		expect(isDarkScrim(m.vDl.bg)).toBe(true);
	});

	test("mobile 390x844 (light & dark): mixed 3-image + 1920x1080 video grid stays within viewport and cells", async () => {
		history = [
			{
				ts: "2027-01-01T00:00:02Z",
				kind: "out",
				text: "결과물이에요.\n\n[file] /uploads/img-a.png\n[file] /uploads/img-b.png\n[file] /uploads/img-c.png\n[file] /uploads/clip-1080p.mp4",
			},
		];
		const v = await hub.view({ width: 390, height: 844 }, "/#chat/main");
		await waitFor(v, `(() => { const el = document.querySelector("#timeline .mfiles-grid video.vthumb"); return !!el && el.videoWidth === 1920 && el.videoHeight === 1080; })()`);

		for (const theme of ["light", "dark"] as const) {
			await run(v, `document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
			const m = await ev<GridMetrics>(v, MEASURE_GRID);
			expect(m.chunkLoaded).toBe(false);
			expect(m.docOverflow).toBe(false);
			expect(m.tlOverflow).toBe(false);
			expect(m.grid.right).toBeLessThanOrEqual(390);
			expect(inside(m.vItem, m.grid)).toBe(true);
			expect(inside(m.vEl, m.vWrap)).toBe(true);
			expect(inside(m.vActs, m.vBox)).toBe(true);
			const refThumb = m.thumbs[0]!;
			expect(Math.abs(m.vEl.width - refThumb.width)).toBeLessThanOrEqual(2);
			expect(Math.abs(m.vEl.height - refThumb.height)).toBeLessThanOrEqual(2);
			for (const th of m.thumbs) expect(intersects(m.vEl, th)).toBe(false);
			for (const ed of m.imgEdits) {
				expect(ed.position).toBe("absolute");
				expect(isDarkScrim(ed.bg)).toBe(true);
				expect(ed.width).toBeGreaterThan(ed.height);
			}
			expect(isDarkScrim(m.vidEdit.bg)).toBe(true);
			expect(m.vidEdit.width).toBeGreaterThan(m.vidEdit.height);
		}
	});

	test("standalone 1920x1080 video outside grid stays bounded on desktop and 390px mobile", async () => {
		history = [
			{
				ts: "2027-01-01T00:00:03Z",
				kind: "message",
				source: "web",
				author: "owner",
				text: "단일 영상",
				files: [{ path: "/uploads/clip-1080p.mp4", name: "clip-1080p.mp4", type: "video/mp4" }],
			},
		];
		for (const width of [1280, 390]) {
			const v = await hub.view({ width, height: 844 }, "/#chat/main");
			await waitFor(v, `(() => { const el = document.querySelector("#timeline video.vthumb"); return !!el && el.videoWidth === 1920 && el.videoHeight === 1080; })()`);
			const m = await ev<{
				chunkLoaded: boolean;
				docOverflow: boolean;
				tlOverflow: boolean;
				vBox: Box;
				vWrap: Box;
				vEl: Box;
				vActs: Box & { position: string };
				vidEdit: BtnMetrics;
			}>(v, `(() => {
				const r = el => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
				const btn = el => { const s = getComputedStyle(el); return { ...r(el), position: s.position, bg: s.backgroundColor, color: s.color, whiteSpace: s.whiteSpace }; };
				const vBox = document.querySelector("#timeline .fbox.has-vid");
				const vWrap = vBox.querySelector(".vwrap");
				const vEl = vBox.querySelector("video.vthumb");
				const vActs = vBox.querySelector(".vacts");
				const tl = document.querySelector("#timeline");
				return {
					chunkLoaded: APP_CHUNKS_READY.has("flow-director"),
					docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
					tlOverflow: tl.scrollWidth > tl.clientWidth + 1,
					vBox: r(vBox),
					vWrap: r(vWrap),
					vEl: r(vEl),
					vActs: { ...r(vActs), position: getComputedStyle(vActs).position },
					vidEdit: btn(vActs.querySelector(".fedit")),
				};
			})()`);
			expect(m.chunkLoaded).toBe(false);
			expect(m.docOverflow).toBe(false);
			expect(m.tlOverflow).toBe(false);
			expect(m.vBox.width).toBeLessThanOrEqual(321);
			expect(m.vBox.right).toBeLessThanOrEqual(width);
			expect(m.vEl.height).toBeLessThanOrEqual(241);
			expect(inside(m.vEl, m.vWrap)).toBe(true);
			expect(m.vActs.position).toBe("absolute");
			expect(inside(m.vActs, m.vBox)).toBe(true);
			expect(isDarkScrim(m.vidEdit.bg)).toBe(true);
			expect(m.vidEdit.width).toBeGreaterThan(m.vidEdit.height);
			hub.release();
		}
	});
});
