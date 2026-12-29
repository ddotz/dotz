import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { fileRoute } from "./files.ts";
import { flowAssetRoute } from "./flow-asset.ts";
import { flowPluginsRoute } from "./flow-plugins.ts";
import { appAsset, indexPage } from "./webapp.ts";

const TMP = realpathSync(mkdtempSync(join(tmpdir(), "flow-director-web-")));
const PROJ_ID = "proj-demo";
const PROJ_DIR = join(TMP, "flow", "projects", PROJ_ID);
const PROJ_OBJ_ID = "proj-objects";
const PROJ_OBJ_DIR = join(TMP, "flow", "projects", PROJ_OBJ_ID);
const PROJ_DELIVERED_ID = "proj-delivered";
const PROJ_DELIVERED_DIR = join(TMP, "flow", "projects", PROJ_DELIVERED_ID);
const PROJ_DUP_ID = "proj-dup-objects";
const PROJ_DUP_DIR = join(TMP, "flow", "projects", PROJ_DUP_ID);
mkdirSync(PROJ_DIR, { recursive: true });
mkdirSync(PROJ_OBJ_DIR, { recursive: true });
mkdirSync(PROJ_DELIVERED_DIR, { recursive: true });
mkdirSync(PROJ_DUP_DIR, { recursive: true });
mkdirSync(join(TMP, "uploads"), { recursive: true });

function makePng(w: number, h: number, rgb: [number, number, number]): Buffer {
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[n] = c >>> 0;
	}
	const crc32 = (buf: Buffer) => {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type: string, data: Buffer) => {
		const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
		const t = Buffer.from(type, "ascii");
		const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
		return Buffer.concat([len, t, data, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
	const raw = Buffer.alloc((w * 3 + 1) * h);
	for (let y = 0; y < h; y++) {
		const row = y * (w * 3 + 1);
		raw[row] = 0;
		for (let x = 0; x < w; x++) {
			raw[row + 1 + x * 3] = rgb[0];
			raw[row + 2 + x * 3] = rgb[1];
			raw[row + 3 + x * 3] = rgb[2];
		}
	}
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
const PNG_V1 = makePng(320, 240, [64, 128, 220]);
const PNG_V2 = makePng(320, 240, [220, 120, 64]);
const V1_IMG = join(PROJ_DIR, "v1-image.png");
const V2_IMG = join(PROJ_DIR, "v2-image.png");
const V3_VID = join(PROJ_DIR, "v3-video.mp4");
const OBJ_IMG = join(PROJ_OBJ_DIR, "scene-objects.png");
const DELIV_ORIG_IMG = join(PROJ_DELIVERED_DIR, "v1-image.png");
const DELIV_ALT_IMG = join(PROJ_DELIVERED_DIR, "tone-lut-v1-image.png");
const DELIV_CLEAN_IMG = join(PROJ_DELIVERED_DIR, "flow-watermark-cleaner-v1-image.png");
const DUP_IMG = join(PROJ_DUP_DIR, "comic-4panel.png");
const PLAIN_IMG = join(TMP, "uploads", "normal.png");
const A4_IMG = join(TMP, "uploads", "a4-preview.png");
const WIDE_IMG = join(TMP, "uploads", "wide-16x9.png");
const SQ_IMG = join(TMP, "uploads", "square-1000.png");
const OUTSIDE = join(TMP, "outside.txt");
const ESCAPE_LINK = join(PROJ_DIR, "escape.png");

writeFileSync(V1_IMG, PNG_V1);
writeFileSync(V2_IMG, PNG_V2);
writeFileSync(V3_VID, Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex"));
writeFileSync(OBJ_IMG, PNG_V1);
writeFileSync(DELIV_ORIG_IMG, PNG_V1);
writeFileSync(DELIV_ALT_IMG, PNG_V2);
writeFileSync(DELIV_CLEAN_IMG, PNG_V2);
writeFileSync(DUP_IMG, PNG_V1);
writeFileSync(PLAIN_IMG, PNG_V1);
writeFileSync(A4_IMG, makePng(1240, 1754, [90, 130, 210]));
writeFileSync(WIDE_IMG, makePng(1920, 1080, [110, 170, 130]));
writeFileSync(SQ_IMG, makePng(1000, 1000, [180, 120, 160]));
writeFileSync(OUTSIDE, "secret");
symlinkSync(OUTSIDE, ESCAPE_LINK);

const META = {
	projectId: PROJ_ID,
	projectUrl: `https://flow.google.com/project/${PROJ_ID}`,
	title: "Flow Demo Project",
	createdAt: "2026-12-13T00:00:00Z",
	updatedAt: "2026-12-13T01:00:00Z",
	assets: [
		{
			assetId: "asset-v1",
			kind: "image",
			version: 1,
			prompt: "first shot",
			editUrl: `https://flow.google.com/project/${PROJ_ID}/asset/asset-v1`,
			localPath: V1_IMG,
			createdAt: "2026-12-13T00:00:00Z",
		},
		{
			assetId: "asset-v2",
			kind: "image",
			version: 2,
			parentAssetId: "asset-v1",
			prompt: "second shot",
			editUrl: `https://flow.google.com/project/${PROJ_ID}/asset/asset-v2`,
			localPath: V2_IMG,
			createdAt: "2026-12-13T00:30:00Z",
		},
		{
			assetId: "asset-v3",
			kind: "video",
			version: 3,
			parentAssetId: "asset-v2",
			prompt: "motion clip",
			editUrl: `https://flow.google.com/project/${PROJ_ID}/asset/asset-v3`,
			localPath: V3_VID,
			createdAt: "2026-12-13T01:00:00Z",
		},
	],
};
writeFileSync(join(PROJ_DIR, "meta.json"), JSON.stringify(META, null, 2));

const OBJ_META = {
	projectId: PROJ_OBJ_ID,
	projectUrl: `https://flow.google.com/project/${PROJ_OBJ_ID}`,
	title: "Flow Objects Project",
	createdAt: "2026-12-13T02:00:00Z",
	updatedAt: "2026-12-13T02:00:00Z",
	assets: [
		{
			assetId: "asset-obj-v1",
			kind: "image",
			version: 1,
			prompt: "tabletop still life",
			editUrl: `https://flow.google.com/project/${PROJ_OBJ_ID}/asset/asset-obj-v1`,
			localPath: OBJ_IMG,
			objects: [
				{ name: "Teapot", bbox: [180, 420, 400, 720] },
				{ name: "Stack of books", bbox: [600, 440, 880, 760] },
				{ name: "Wooden table", bbox: [100, 380, 920, 880] },
			],
			createdAt: "2026-12-13T02:00:00Z",
		},
	],
};
writeFileSync(join(PROJ_OBJ_DIR, "meta.json"), JSON.stringify(OBJ_META, null, 2));

const DELIV_META = {
	projectId: PROJ_DELIVERED_ID,
	projectUrl: `https://flow.google.com/project/${PROJ_DELIVERED_ID}`,
	title: "Flow Delivered Project",
	createdAt: "2026-12-13T03:00:00Z",
	updatedAt: "2026-12-13T03:05:00Z",
	assets: [
		{
			assetId: "asset-deliv-v1",
			kind: "image",
			version: 1,
			prompt: "studio product shot",
			editUrl: `https://flow.google.com/project/${PROJ_DELIVERED_ID}/asset/asset-deliv-v1`,
			localPath: DELIV_ORIG_IMG,
			objects: [
				{ name: "Ceramic mug", bbox: [150, 350, 420, 740] },
				{ name: "Notebook", bbox: [520, 420, 860, 780] },
			],
			delivered: [
				{ pluginId: "tone-lut", localPath: DELIV_ALT_IMG, createdAt: "2026-12-13T03:01:00Z" },
				{ pluginId: "flow-watermark-cleaner", localPath: DELIV_CLEAN_IMG, createdAt: "2026-12-13T03:02:00Z" },
			],
			createdAt: "2026-12-13T03:00:00Z",
		},
	],
};
writeFileSync(join(PROJ_DELIVERED_DIR, "meta.json"), JSON.stringify(DELIV_META, null, 2));

const DUP_META = {
	projectId: PROJ_DUP_ID,
	projectUrl: `https://flow.google.com/project/${PROJ_DUP_ID}`,
	title: "Flow Duplicate Objects Comic",
	createdAt: "2026-12-13T04:00:00Z",
	updatedAt: "2026-12-13T04:00:00Z",
	assets: [
		{
			assetId: "asset-dup-v1",
			kind: "image",
			version: 1,
			prompt: "4-panel dog comic",
			editUrl: `https://flow.google.com/project/${PROJ_DUP_ID}/asset/asset-dup-v1`,
			localPath: DUP_IMG,
			objects: [
				{ name: "Panel", bbox: [20, 520, 480, 960] },
				{ name: "Panel", bbox: [520, 20, 980, 480] },
				{ name: "Dog", bbox: [80, 80, 380, 420] },
				{ name: "Dog", bbox: [580, 560, 880, 900] },
				{ name: "Ear", bbox: [120, 100, 190, 180] },
			],
			createdAt: "2026-12-13T04:00:00Z",
		},
	],
};
writeFileSync(join(PROJ_DUP_DIR, "meta.json"), JSON.stringify(DUP_META, null, 2));

let sentBodies: Array<{ text?: string; elements?: Array<{ n: number; tag: string; sel: string; text: string; html: string; view: string; title: string }> }> = [];
let onSent: () => void = () => {};
beforeEach(() => { sentBodies = []; onSent = () => {}; });

const HIST = [
	{
		ts: new Date(Date.now() - 60_000).toISOString(),
		kind: "out",
		source: "orchestrator",
		text: `[done] Flow 에셋을 만들었어요\n[file] ${V1_IMG}\n[file] ${V3_VID}`,
	},
];

const json = (v: unknown) => Response.json(v);
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		const url = new URL(req.url), p = url.pathname;
		if (p === "/") return indexPage(req);
		const asset = appAsset(req, p);
		if (asset) return asset;
		if (p === "/api/file") return fileRoute(req, url, [PROJ_DIR, PROJ_OBJ_DIR, PROJ_DELIVERED_DIR, PROJ_DUP_DIR, join(TMP, "uploads")], new Set([V1_IMG, V2_IMG, V3_VID, OBJ_IMG, DELIV_ORIG_IMG, DELIV_ALT_IMG, DELIV_CLEAN_IMG, DUP_IMG, PLAIN_IMG, A4_IMG, WIDE_IMG, SQ_IMG]));
		if (p === "/api/flow/asset") return flowAssetRoute(url, TMP);
		if (p.startsWith("/api/flow/plugins")) { const r = await flowPluginsRoute(req, url, TMP); if (r) return r; }
		if (p === "/api/message" && req.method === "POST") {
			sentBodies.push(await req.json());
			onSent();
			return json({ ok: true });
		}
		if (p === "/api/state") return json({ name: "dotz", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {} });
		if (p === "/api/history") return json({ target: url.searchParams.get("target"), events: HIST });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return json({ items: [] });
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		if (p === "/api/apps") return json({ items: [], errors: [] });
		return p.startsWith("/api/") ? json({}) : new Response("not found", { status: 404 });
	},
});

type View = InstanceType<typeof Bun.WebView>;
const views: View[] = [];
afterAll(() => {
	for (const v of views) v.close();
	server.stop(true);
	rmSync(TMP, { recursive: true, force: true });
});

const waitOn = (v: View, expr: string, ms = 10_000) =>
	v.evaluate(`new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("timeout: " + ${JSON.stringify(expr)})), ${ms}); const tick = () => { let ok = false; try { ok = !!(${expr}); } catch {} if (ok) { clearTimeout(t); res(true); } else requestAnimationFrame(tick); }; tick(); })`);
const get = async <T = unknown>(v: View, body: string): Promise<T> =>
	JSON.parse((await v.evaluate(`JSON.stringify((() => { ${body} })())`)) as string) as T;

describe("flowAssetRoute", () => {
	test("returns Flow project metadata and version list for a valid Flow asset", async () => {
		const res = flowAssetRoute(new URL(`http://x/api/flow/asset?path=${encodeURIComponent(V1_IMG)}`), TMP);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.ok).toBe(true);
		expect(body.flow).toBe(true);
		expect(body.projectId).toBe(PROJ_ID);
		expect(body.title).toBe("Flow Demo Project");
		expect(body.asset.assetId).toBe("asset-v1");
		expect(body.versions).toHaveLength(3);
	});

	test("returns { ok: true, flow: false } for a regular non-Flow file", async () => {
		const res = flowAssetRoute(new URL(`http://x/api/flow/asset?path=${encodeURIComponent(PLAIN_IMG)}`), TMP);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, flow: false });
	});

	test("returns asset.objects and versions[i].objects when present", async () => {
		const res = flowAssetRoute(new URL(`http://x/api/flow/asset?path=${encodeURIComponent(OBJ_IMG)}`), TMP);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.ok).toBe(true);
		expect(body.flow).toBe(true);
		expect(body.asset.objects).toEqual([
			{ name: "Teapot", bbox: [180, 420, 400, 720] },
			{ name: "Stack of books", bbox: [600, 440, 880, 760] },
			{ name: "Wooden table", bbox: [100, 380, 920, 880] },
		]);
		expect(body.versions[0].objects).toEqual(body.asset.objects);
	});

	test("recognizes delivered postprocessed Flow asset path and exposes objects and originalPath", async () => {
		const res = flowAssetRoute(new URL(`http://x/api/flow/asset?path=${encodeURIComponent(DELIV_CLEAN_IMG)}`), TMP);
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.ok).toBe(true);
		expect(body.flow).toBe(true);
		expect(body.projectId).toBe(PROJ_DELIVERED_ID);
		expect(body.asset.assetId).toBe("asset-deliv-v1");
		expect(body.asset.localPath).toBe(DELIV_CLEAN_IMG);
		expect(body.asset.originalPath).toBe(DELIV_ORIG_IMG);
		expect(body.asset.objects).toEqual([
			{ name: "Ceramic mug", bbox: [150, 350, 420, 740] },
			{ name: "Notebook", bbox: [520, 420, 860, 780] },
		]);
		expect(body.versions[0].localPath).toBe(DELIV_CLEAN_IMG);
		expect(body.versions[0].originalPath).toBe(DELIV_ORIG_IMG);
		expect(body.versions[0].objects).toEqual(body.asset.objects);

		const altRes = flowAssetRoute(new URL(`http://x/api/flow/asset?path=${encodeURIComponent(DELIV_ALT_IMG)}`), TMP);
		expect(altRes.status).toBe(200);
		const altBody = await altRes.json();
		expect(altBody.flow).toBe(true);
		expect(altBody.asset.localPath).toBe(DELIV_ALT_IMG);
		expect(altBody.asset.originalPath).toBe(DELIV_ORIG_IMG);
		expect(altBody.versions[0].localPath).toBe(DELIV_ALT_IMG);
	});

	test("rejects traversal and symlink escape outside flow/projects", async () => {
		const trav = flowAssetRoute(new URL(`http://x/api/flow/asset?path=${encodeURIComponent(`${PROJ_DIR}/../../outside.txt`)}`), TMP);
		expect(trav.status).toBe(403);
		const sym = flowAssetRoute(new URL(`http://x/api/flow/asset?path=${encodeURIComponent(ESCAPE_LINK)}`), TMP);
		expect(sym.status).toBe(403);
		const empty = flowAssetRoute(new URL("http://x/api/flow/asset"), TMP);
		expect(empty.status).toBe(400);
	});
});

describe("Media Director WebView", () => {
	test("desktop 1280x860: inline video, box & lasso selection, send payload, version switching, and zero overflow", async () => {
		const v = new Bun.WebView({ width: 1280, height: 860 });
		views.push(v);
		await v.navigate(`http://127.0.0.1:${server.port}/#chat`);
		await waitOn(v, `typeof openFlowDirector === "function" && !!document.querySelector("#timeline video.vthumb") && !!document.querySelector("#timeline .fedit")`);

		const inlineState = await get<{ hasVideo: boolean; videoSrc: string; editCount: number; overflow: boolean }>(v, `
			const vid = document.querySelector("#timeline video.vthumb");
			return {
				hasVideo: !!vid,
				videoSrc: vid ? (vid.getAttribute("src") || "") : "",
				editCount: document.querySelectorAll("#timeline .fedit").length,
				overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
			};
		`);
		expect(inlineState.hasVideo).toBe(true);
		expect(inlineState.videoSrc).toContain("v3-video.mp4");
		expect(inlineState.editCount).toBeGreaterThanOrEqual(2);
		expect(inlineState.overflow).toBe(false);

		await v.evaluate(`(document.querySelector("#timeline .fbox:not(.has-vid) .fedit").click(), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && document.querySelectorAll("#canvas .fd-ver").length === 3 && !!document.querySelector("#canvas .fd-svg") && document.querySelector("#canvas .fd-svg").getBoundingClientRect().width > 50`);

		const openState = await get<{ modes: string[]; vers: string[]; hasFlowLink: boolean; overflow: boolean }>(v, `
			return {
				modes: [...document.querySelectorAll("#canvas .fd-mode")].map(b => b.textContent),
				vers: [...document.querySelectorAll("#canvas .fd-ver")].map(b => b.textContent),
				hasFlowLink: !!document.querySelector("#canvas .fd-flow-link"),
				overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
			};
		`);
		expect(openState.modes).toEqual(["박스", "올가미"]);
		expect(openState.vers).toEqual(["v1", "v2", "v3"]);
		expect(openState.hasFlowLink).toBe(true);
		expect(openState.overflow).toBe(false);

		await v.evaluate(`(() => {
			const svg = document.querySelector("#canvas .fd-svg");
			const r = svg.getBoundingClientRect();
			const pt = (fx, fy) => ({ pointerId: 1, pointerType: "mouse", button: 0, clientX: r.left + r.width * fx, clientY: r.top + r.height * fy, bubbles: true, cancelable: true });
			svg.dispatchEvent(new PointerEvent("pointerdown", pt(0.1, 0.2)));
			svg.dispatchEvent(new PointerEvent("pointermove", pt(0.5, 0.6)));
			svg.dispatchEvent(new PointerEvent("pointerup", pt(0.5, 0.6)));
			return 1;
		})()`);
		await waitOn(v, `document.querySelectorAll("#atray .pk-chip").length === 1 && document.querySelectorAll("#canvas .fd-svg rect.fd-done").length === 1`);

		await v.evaluate(`(document.querySelector('#canvas .fd-mode[data-mode="lasso"]').click(), 0)`);
		await v.evaluate(`(() => {
			const svg = document.querySelector("#canvas .fd-svg");
			const r = svg.getBoundingClientRect();
			const pt = (fx, fy) => ({ pointerId: 2, pointerType: "mouse", button: 0, clientX: r.left + r.width * fx, clientY: r.top + r.height * fy, bubbles: true, cancelable: true });
			svg.dispatchEvent(new PointerEvent("pointerdown", pt(0.2, 0.2)));
			svg.dispatchEvent(new PointerEvent("pointermove", pt(0.7, 0.2)));
			svg.dispatchEvent(new PointerEvent("pointermove", pt(0.7, 0.7)));
			svg.dispatchEvent(new PointerEvent("pointermove", pt(0.2, 0.7)));
			svg.dispatchEvent(new PointerEvent("pointerup", pt(0.25, 0.3)));
			return 1;
		})()`);
		await waitOn(v, `document.querySelectorAll("#atray .pk-chip").length === 2 && document.querySelectorAll("#canvas .fd-svg polygon.fd-done").length === 1 && document.querySelectorAll("#canvas .fd-badge").length === 2`);

		const preSend = await get<{ badges: string[]; chips: string[] }>(v, `
			return {
				badges: [...document.querySelectorAll("#canvas .fd-badge")].map(b => b.textContent),
				chips: [...document.querySelectorAll("#atray .pk-chip .pk-n")].map(b => b.textContent),
			};
		`);
		expect(preSend.badges).toEqual(["1", "2"]);
		expect(preSend.chips).toEqual(["1", "2"]);

		const sent = new Promise<void>(res => { onSent = res; });
		await v.evaluate(`(ta.value = "배경만 따뜻하게 바꿔줘", sendChat(), 0)`);
		await Promise.all([
			sent,
			waitOn(v, `document.querySelectorAll("#atray .pk-chip").length === 0 && document.querySelectorAll("#canvas .fd-svg .fd-done").length === 0 && document.querySelectorAll("#canvas .fd-badge").length === 0`),
		]);

		expect(sentBodies).toHaveLength(1);
		const els = sentBodies[0]!.elements!;
		expect(els).toHaveLength(2);
		expect(els[0]!.view).toBe(`flow:${PROJ_ID}/asset-v1`);
		expect(els[0]!.tag).toBe("region");
		expect(els[0]!.sel).toMatch(/^bbox=\d+,\d+,\d+,\d+$/);
		expect(els[1]!.view).toBe(`flow:${PROJ_ID}/asset-v1`);
		expect(els[1]!.sel).toMatch(/^polygon=\d+,\d+(?:;\d+,\d+){2,}$/);

		await v.evaluate(`(document.querySelector('#canvas .fd-ver[data-asset="asset-v2"]').click(), 0)`);
		await waitOn(v, `document.querySelector("#canvas .fd-img").getAttribute("src").includes("v2-image.png") && document.querySelector('#canvas .fd-ver[data-asset="asset-v2"]').classList.contains("on") && document.querySelector("#canvas .fd-svg").getBoundingClientRect().width > 50`);

		await v.evaluate(`(() => {
			document.querySelector('#canvas .fd-mode[data-mode="box"]').click();
			const svg = document.querySelector("#canvas .fd-svg");
			const r = svg.getBoundingClientRect();
			const pt = (fx, fy) => ({ pointerId: 3, pointerType: "mouse", button: 0, clientX: r.left + r.width * fx, clientY: r.top + r.height * fy, bubbles: true, cancelable: true });
			svg.dispatchEvent(new PointerEvent("pointerdown", pt(0.2, 0.2)));
			svg.dispatchEvent(new PointerEvent("pointermove", pt(0.6, 0.6)));
			svg.dispatchEvent(new PointerEvent("pointerup", pt(0.6, 0.6)));
			return 1;
		})()`);
		await waitOn(v, `pkItems().length === 1`);
		const v2Pick = await get<{ view: string; overflow: boolean }>(v, `return { view: pkItems()[0].view, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };`);
		expect(v2Pick.view).toBe(`flow:${PROJ_ID}/asset-v2`);
		expect(v2Pick.overflow).toBe(false);

		await v.evaluate(`(document.querySelector("#canvas .fd-cmp").click(), 0)`);
		await waitOn(v, `document.querySelector("#canvas .fd-img").getAttribute("src").includes("v1-image.png") && document.querySelector("#canvas .fd-cmp").classList.contains("on")`);
		const cmpOnState = await get<{ svgKids: number; badges: number; drawing: boolean }>(v, `
			return {
				svgKids: document.querySelector("#canvas .fd-svg").children.length,
				badges: document.querySelectorAll("#canvas .fd-badge").length,
				drawing: document.querySelector("#canvas .fd-media").classList.contains("drawing"),
			};
		`);
		expect(cmpOnState.svgKids).toBe(0);
		expect(cmpOnState.badges).toBe(0);
		expect(cmpOnState.drawing).toBe(false);

		await v.evaluate(`(document.querySelector("#canvas .fd-cmp").click(), 0)`);
		await waitOn(v, `document.querySelector("#canvas .fd-img").getAttribute("src").includes("v2-image.png") && document.querySelectorAll("#canvas .fd-svg .fd-done").length === 1`);
		const cmpOffState = await get<{ done: number; badges: number; drawing: boolean }>(v, `
			return {
				done: document.querySelectorAll("#canvas .fd-svg .fd-done").length,
				badges: document.querySelectorAll("#canvas .fd-badge").length,
				drawing: document.querySelector("#canvas .fd-media").classList.contains("drawing"),
			};
		`);
		expect(cmpOffState.done).toBe(1);
		expect(cmpOffState.badges).toBe(1);
		expect(cmpOffState.drawing).toBe(true);
	}, 30_000);

	test("mobile 390x844: inline video and Media Director open with zero horizontal overflow", async () => {
		const v = new Bun.WebView({ width: 390, height: 844 });
		views.push(v);
		await v.navigate(`http://127.0.0.1:${server.port}/#chat`);
		await waitOn(v, `typeof openFlowDirector === "function" && !!document.querySelector("#timeline video.vthumb")`);

		const beforeOpen = await get<{ overflow: boolean; hasVideo: boolean }>(v, `
			return {
				overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
				hasVideo: !!document.querySelector("#timeline video.vthumb"),
			};
		`);
		expect(beforeOpen.hasVideo).toBe(true);
		expect(beforeOpen.overflow).toBe(false);

		await v.evaluate(`(document.querySelector("#timeline .fbox:not(.has-vid) .fedit").click(), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && document.querySelectorAll("#canvas .fd-ver").length === 3`);

		const afterOpen = await get<{ overflow: boolean; canvasW: number }>(v, `
			const r = document.querySelector("#canvas").getBoundingClientRect();
			return {
				overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
				canvasW: Math.round(r.width),
			};
		`);
		expect(afterOpen.overflow).toBe(false);
		expect(afterOpen.canvasW).toBeLessThanOrEqual(390);
	}, 30_000);

	test("object mode: select, drag-move, aspect-locked corner resize, send payload, delete object, and zero overflow", async () => {
		const v = new Bun.WebView({ width: 1280, height: 860 });
		views.push(v);
		await v.navigate(`http://127.0.0.1:${server.port}/#chat`);
		await waitOn(v, `typeof openFlowDirector === "function"`);

		await v.evaluate(`(openFlowDirector(${JSON.stringify(OBJ_IMG)}, "scene-objects.png"), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && document.querySelectorAll("#canvas .fd-obj").length === 3 && document.querySelector('#canvas .fd-mode[data-mode="object"].on') && document.querySelector("#canvas .fd-svg").getBoundingClientRect().width > 50`);

		const initial = await get<{ modes: string[]; activeMode: string; objs: string[]; hitTop: string; obarInStage: boolean; obarInBar: boolean; barH: number; overflow: boolean }>(v, `
			const onBtn = document.querySelector("#canvas .fd-mode.on");
			const svg = document.querySelector("#canvas .fd-svg");
			const sr = svg.getBoundingClientRect();
			const hit = document.elementFromPoint(sr.left + sr.width * 0.29, sr.top + sr.height * 0.57);
			return {
				modes: [...document.querySelectorAll("#canvas .fd-mode")].map(b => b.textContent),
				activeMode: onBtn ? onBtn.dataset.mode : "",
				objs: [...document.querySelectorAll("#canvas .fd-obj")].map(r => r.dataset.obj),
				hitTop: hit && hit.dataset ? (hit.dataset.obj || "") : "",
				obarInStage: !!document.querySelector("#canvas .fd-stage > .fd-obar"),
				obarInBar: !!document.querySelector("#canvas .fd-bar .fd-obar"),
				barH: Math.round(document.querySelector("#canvas .fd-bar").getBoundingClientRect().height),
				overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
			};
		`);
		expect(initial.modes).toEqual(["객체", "박스", "올가미"]);
		expect(initial.activeMode).toBe("object");
		expect(initial.objs).toEqual(["Wooden table", "Stack of books", "Teapot"]);
		expect(initial.hitTop).toBe("Teapot");
		expect(initial.obarInStage).toBe(true);
		expect(initial.obarInBar).toBe(false);
		expect(initial.overflow).toBe(false);

		await v.evaluate(`(() => {
			const obj = document.querySelector('#canvas .fd-obj[data-obj="Teapot"]');
			const r = obj.getBoundingClientRect();
			const ev = { pointerId: 10, pointerType: "mouse", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
			obj.dispatchEvent(new PointerEvent("pointerdown", ev));
			obj.dispatchEvent(new PointerEvent("pointerup", ev));
			return 1;
		})()`);
		await waitOn(v, `!!document.querySelector("#canvas .fd-xform-box") && document.querySelectorAll("#canvas .fd-handle").length === 4 && document.querySelectorAll("#atray .pk-chip").length === 1 && !document.querySelector("#canvas .fd-obar").hidden`);
		const barHSelected = await get<number>(v, `return Math.round(document.querySelector("#canvas .fd-bar").getBoundingClientRect().height);`);
		expect(barHSelected).toBe(initial.barH);

		await v.evaluate(`(() => {
			const svg = document.querySelector("#canvas .fd-svg");
			const box = document.querySelector("#canvas .fd-xform-box");
			const sr = svg.getBoundingClientRect();
			const pt = (fx, fy) => ({ pointerId: 11, pointerType: "mouse", button: 0, clientX: sr.left + sr.width * fx, clientY: sr.top + sr.height * fy, bubbles: true, cancelable: true });
			box.dispatchEvent(new PointerEvent("pointerdown", pt(0.29, 0.57)));
			box.dispatchEvent(new PointerEvent("pointermove", pt(0.41, 0.47)));
			box.dispatchEvent(new PointerEvent("pointerup", pt(0.41, 0.47)));
			return 1;
		})()`);
		await waitOn(v, `pkItems().length === 1 && pkItems()[0].tag === "transform"`);

		const afterMove = await get<{ chipCount: number; dst: number[]; src: number[]; hasGhost: boolean; hasFrost: boolean; hasCutout: boolean; hasReveal: boolean }>(v, `
			const p = pkItems()[0];
			const meta = JSON.parse(p.html);
			return {
				chipCount: document.querySelectorAll("#atray .pk-chip").length,
				src: meta.srcBbox,
				dst: meta.dstBbox,
				hasGhost: !!document.querySelector("#canvas .fd-src-ghost"),
				hasFrost: !!document.querySelector("#canvas .fd-src-frost"),
				hasCutout: !!document.querySelector("#canvas .fd-cutout img.fd-cutout-img"),
				hasReveal: !!document.querySelector("#canvas .fd-img.fd-reveal"),
			};
		`);
		expect(afterMove.chipCount).toBe(1);
		expect(afterMove.dst[0]).toBeGreaterThan(afterMove.src[0] + 60);
		expect(afterMove.dst[1]).toBeLessThan(afterMove.src[1] - 60);
		expect(afterMove.hasGhost).toBe(true);
		expect(afterMove.hasFrost).toBe(true);
		expect(afterMove.hasCutout).toBe(true);
		expect(afterMove.hasReveal).toBe(true);

		const ratioBefore = (afterMove.src[2]! - afterMove.src[0]!) / (afterMove.src[3]! - afterMove.src[1]!);

		await v.evaluate(`(() => {
			const svg = document.querySelector("#canvas .fd-svg");
			const handle = document.querySelector('#canvas .fd-handle[data-handle="se"]');
			const sr = svg.getBoundingClientRect();
			const hr = handle.getBoundingClientRect();
			const start = { pointerId: 12, pointerType: "mouse", button: 0, clientX: hr.left + hr.width / 2, clientY: hr.top + hr.height / 2, bubbles: true, cancelable: true };
			const end = { pointerId: 12, pointerType: "mouse", button: 0, clientX: sr.left + sr.width * 0.68, clientY: sr.top + sr.height * 0.85, bubbles: true, cancelable: true };
			handle.dispatchEvent(new PointerEvent("pointerdown", start));
			handle.dispatchEvent(new PointerEvent("pointermove", end));
			handle.dispatchEvent(new PointerEvent("pointerup", end));
			return 1;
		})()`);
		await waitOn(v, `pkItems().length === 1 && JSON.parse(pkItems()[0].html).scale > 1.1`);

		const afterResize = await get<{ chipCount: number; hasGhost: boolean; dst: number[]; scale: number }>(v, `
			const meta = JSON.parse(pkItems()[0].html);
			return {
				chipCount: document.querySelectorAll("#atray .pk-chip").length,
				hasGhost: !!document.querySelector("#canvas .fd-src-ghost"),
				dst: meta.dstBbox,
				scale: meta.scale,
			};
		`);
		expect(afterResize.chipCount).toBe(1);
		expect(afterResize.hasGhost).toBe(true);
		expect(afterResize.scale).toBeGreaterThan(1.1);
		const ratioAfter = (afterResize.dst[2]! - afterResize.dst[0]!) / (afterResize.dst[3]! - afterResize.dst[1]!);
		expect(Math.abs(ratioAfter - ratioBefore)).toBeLessThan(0.08);

		const sent = new Promise<void>(res => { onSent = res; });
		await v.evaluate(`(ta.value = "주전자 위치랑 크기 반영해줘", sendChat(), 0)`);
		await Promise.all([
			sent,
			waitOn(v, `document.querySelectorAll("#atray .pk-chip").length === 0`),
		]);

		expect(sentBodies).toHaveLength(1);
		const el0 = sentBodies[0]!.elements![0]!;
		expect(el0.tag).toBe("transform");
		expect(el0.sel).toMatch(/^object=Teapot src=\d+,\d+,\d+,\d+ dst=\d+,\d+,\d+,\d+ scale=[\d.]+$/);
		const el0Meta = JSON.parse(el0.html) as { objectName: string; srcBbox: number[]; dstBbox: number[]; scale: number };
		expect(el0Meta.objectName).toBe("Teapot");
		expect(el0Meta.srcBbox).toEqual([180, 420, 400, 720]);
		expect(el0Meta.dstBbox).toEqual(afterResize.dst);
		expect(el0Meta.scale).toBeGreaterThan(1.1);

		await v.evaluate(`(() => {
			const tap = (sel, pid) => {
				const n = document.querySelector(sel);
				const r = n.getBoundingClientRect();
				const ev = { pointerId: pid, pointerType: "mouse", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
				n.dispatchEvent(new PointerEvent("pointerdown", ev));
				n.dispatchEvent(new PointerEvent("pointerup", ev));
			};
			tap('#canvas .fd-obj[data-obj="Teapot"]', 14);
			tap('#canvas .fd-obj[data-obj="Stack of books"]', 15);
			tap('#canvas .fd-obj[data-obj="Teapot"]', 16);
			const svg = document.querySelector("#canvas .fd-svg");
			const box = document.querySelector("#canvas .fd-xform-box");
			const sr = svg.getBoundingClientRect();
			const pt = (fx, fy) => ({ pointerId: 17, pointerType: "mouse", button: 0, clientX: sr.left + sr.width * fx, clientY: sr.top + sr.height * fy, bubbles: true, cancelable: true });
			box.dispatchEvent(new PointerEvent("pointerdown", pt(0.29, 0.57)));
			box.dispatchEvent(new PointerEvent("pointermove", pt(0.36, 0.50)));
			box.dispatchEvent(new PointerEvent("pointerup", pt(0.36, 0.50)));
			return 1;
		})()`);
		await waitOn(v, `pkItems().length === 2 && pkItems()[0].tag === "transform"`);
		const stableChips = await get<{ nums: string[]; names: string[] }>(v, `
			return {
				nums: [...document.querySelectorAll("#atray .pk-chip .pk-n")].map(n => n.textContent),
				names: pkItems().map(p => JSON.parse(p.html).objectName),
			};
		`);
		expect(stableChips.nums).toEqual(["1", "2"]);
		expect(stableChips.names).toEqual(["Teapot", "Stack of books"]);
		await v.evaluate(`(document.querySelector("#canvas .fd-clear").click(), 0)`);
		await waitOn(v, `pkItems().length === 0`);

		await v.evaluate(`(() => {
			const obj = document.querySelector('#canvas .fd-obj[data-obj="Stack of books"]');
			const r = obj.getBoundingClientRect();
			const ev = { pointerId: 13, pointerType: "mouse", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
			obj.dispatchEvent(new PointerEvent("pointerdown", ev));
			obj.dispatchEvent(new PointerEvent("pointerup", ev));
			return 1;
		})()`);
		await waitOn(v, `pkItems().length === 1 && !document.querySelector("#canvas .fd-obar").hidden`);
		await v.evaluate(`(document.querySelector("#canvas .fd-obj-del").click(), 0)`);
		await waitOn(v, `pkItems().length === 1 && pkItems()[0].sel.includes("action=delete")`);

		const delState = await get<{ sel: string; overflow: boolean }>(v, `
			return {
				sel: pkItems()[0].sel,
				overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
			};
		`);
		expect(delState.sel).toBe("object=Stack of books action=delete bbox=600,440,880,760");
		expect(delState.overflow).toBe(false);

		const vm = new Bun.WebView({ width: 390, height: 844 });
		views.push(vm);
		await vm.navigate(`http://127.0.0.1:${server.port}/#chat`);
		await waitOn(vm, `typeof openFlowDirector === "function"`);
		await vm.evaluate(`(openFlowDirector(${JSON.stringify(OBJ_IMG)}, "scene-objects.png"), 0)`);
		await waitOn(vm, `!document.querySelector("#canvas").hidden && document.querySelectorAll("#canvas .fd-obj").length === 3`);
		await vm.evaluate(`(() => {
			const obj = document.querySelector('#canvas .fd-obj[data-obj="Teapot"]');
			const r = obj.getBoundingClientRect();
			const ev = { pointerId: 20, pointerType: "touch", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
			obj.dispatchEvent(new PointerEvent("pointerdown", ev));
			obj.dispatchEvent(new PointerEvent("pointerup", ev));
			return 1;
		})()`);
		await waitOn(vm, `!document.querySelector("#canvas .fd-done-btn").hidden`);
		const mobState = await get<{ overflow: boolean; doneVisible: boolean }>(vm, `
			return {
				overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
				doneVisible: !document.querySelector("#canvas .fd-done-btn").hidden,
			};
		`);
		expect(mobState.overflow).toBe(false);
		expect(mobState.doneVisible).toBe(true);
	}, 30_000);

	test("object mode activates and renders object outlines on a postprocessed delivered Flow image", async () => {
		const v = new Bun.WebView({ width: 1280, height: 860 });
		views.push(v);
		await v.navigate(`http://127.0.0.1:${server.port}/#chat`);
		await waitOn(v, `typeof openFlowDirector === "function"`);

		await v.evaluate(`(openFlowDirector(${JSON.stringify(DELIV_CLEAN_IMG)}, "flow-watermark-cleaner-v1-image.png"), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && document.querySelectorAll("#canvas .fd-obj").length === 2 && !!document.querySelector('#canvas .fd-mode[data-mode="object"].on') && !!document.querySelector('#canvas .fd-ver[data-asset="asset-deliv-v1"].on')`);

		const state = await get<{ modes: string[]; activeMode: string; objs: string[]; activeVer: string; imgSrc: string }>(v, `
			const onBtn = document.querySelector("#canvas .fd-mode.on");
			const verOn = document.querySelector("#canvas .fd-ver.on");
			const img = document.querySelector("#canvas .fd-img");
			return {
				modes: [...document.querySelectorAll("#canvas .fd-mode")].map(b => b.textContent),
				activeMode: onBtn ? onBtn.dataset.mode : "",
				objs: [...document.querySelectorAll("#canvas .fd-obj")].map(r => r.dataset.obj),
				activeVer: verOn ? verOn.dataset.asset : "",
				imgSrc: img ? (img.getAttribute("src") || "") : "",
			};
		`);
		expect(state.modes).toEqual(["객체", "박스", "올가미"]);
		expect(state.activeMode).toBe("object");
		expect(state.objs).toEqual(["Notebook", "Ceramic mug"]);
		expect(state.activeVer).toBe("asset-deliv-v1");
		expect(state.imgSrc).toContain("flow-watermark-cleaner-v1-image.png");
	}, 30_000);

	test("duplicate object names: isolated selection, clean frost/cutout counts, picked layering, multi-select, and click-again toggle-deselect", async () => {
		const v = new Bun.WebView({ width: 1280, height: 860 });
		views.push(v);
		await v.navigate(`http://127.0.0.1:${server.port}/#chat`);
		await waitOn(v, `typeof openFlowDirector === "function"`);

		await v.evaluate(`(openFlowDirector(${JSON.stringify(DUP_IMG)}, "comic-4panel.png"), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && document.querySelectorAll("#canvas .fd-obj").length === 5 && !!document.querySelector('#canvas .fd-mode[data-mode="object"].on') && document.querySelector("#canvas .fd-svg").getBoundingClientRect().width > 50`);

		const dog1Id = "2:80,80,380,420";
		const dog2Id = "3:580,560,880,900";
		const panel2Id = "1:520,20,980,480";

		const initIds = await get<string[]>(v, `return [...document.querySelectorAll("#canvas .fd-obj")].map(n => n.dataset.objId);`);
		expect(new Set(initIds).size).toBe(5);
		expect(initIds).toContain(dog1Id);
		expect(initIds).toContain(dog2Id);
		expect(initIds).toContain(panel2Id);

		await v.evaluate(`(() => {
			const tap = (sel, pid) => {
				const n = document.querySelector(sel);
				const r = n.getBoundingClientRect();
				const ev = { pointerId: pid, pointerType: "mouse", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
				n.dispatchEvent(new PointerEvent("pointerdown", ev));
				n.dispatchEvent(new PointerEvent("pointerup", ev));
			};
			tap('#canvas .fd-obj[data-obj-id=${JSON.stringify(dog1Id)}]', 31);
			return 1;
		})()`);
		await waitOn(v, `pkItems().length === 1 && !!document.querySelector("#canvas .fd-xform-box")`);

		const chipMetaAbsent = await get<boolean>(v, `const c = document.querySelector("#atray .pk-chip"); return !!c && !c.querySelector(".fi-m");`);
		expect(chipMetaAbsent).toBe(true);

		await v.evaluate(`(() => {
			const svg = document.querySelector("#canvas .fd-svg");
			const r = svg.getBoundingClientRect();
			const ev = { pointerId: 32, pointerType: "mouse", button: 0, clientX: r.left + 2, clientY: r.top + 2, bubbles: true, cancelable: true };
			svg.dispatchEvent(new PointerEvent("pointerdown", ev));
			svg.dispatchEvent(new PointerEvent("pointerup", ev));
			return 1;
		})()`);
		await waitOn(v, `!document.querySelector("#canvas .fd-xform-box") && document.querySelectorAll("#canvas .fd-obj.is-picked").length === 1`);

		const unmovedState = await get<{ pickedIds: string[]; frostCount: number; cutoutCount: number; pickedAfterUnpicked: boolean }>(v, `
			const objs = [...document.querySelectorAll("#canvas .fd-obj")];
			const firstPickedIdx = objs.findIndex(n => n.classList.contains("is-picked"));
			const lastUnpickedIdx = objs.map(n => n.classList.contains("is-picked")).lastIndexOf(false);
			return {
				pickedIds: objs.filter(n => n.classList.contains("is-picked")).map(n => n.dataset.objId),
				frostCount: document.querySelectorAll("#canvas .fd-src-frost").length,
				cutoutCount: document.querySelectorAll("#canvas .fd-cutout").length,
				pickedAfterUnpicked: firstPickedIdx > lastUnpickedIdx,
			};
		`);
		expect(unmovedState.pickedIds).toEqual([dog1Id]);
		expect(unmovedState.frostCount).toBe(0);
		expect(unmovedState.cutoutCount).toBe(0);
		expect(unmovedState.pickedAfterUnpicked).toBe(true);

		await v.evaluate(`(() => {
			const n = document.querySelector('#canvas .fd-obj[data-obj-id=${JSON.stringify(dog1Id)}]');
			const r = n.getBoundingClientRect();
			const ev = { pointerId: 33, pointerType: "mouse", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
			n.dispatchEvent(new PointerEvent("pointerdown", ev));
			n.dispatchEvent(new PointerEvent("pointerup", ev));
			const svg = document.querySelector("#canvas .fd-svg");
			const box = document.querySelector("#canvas .fd-xform-box");
			const sr = svg.getBoundingClientRect();
			const pt = (fx, fy) => ({ pointerId: 34, pointerType: "mouse", button: 0, clientX: sr.left + sr.width * fx, clientY: sr.top + sr.height * fy, bubbles: true, cancelable: true });
			box.dispatchEvent(new PointerEvent("pointerdown", pt(0.23, 0.25)));
			box.dispatchEvent(new PointerEvent("pointermove", pt(0.30, 0.20)));
			box.dispatchEvent(new PointerEvent("pointerup", pt(0.30, 0.20)));
			const empty = { pointerId: 35, pointerType: "mouse", button: 0, clientX: sr.left + 2, clientY: sr.top + 2, bubbles: true, cancelable: true };
			svg.dispatchEvent(new PointerEvent("pointerdown", empty));
			svg.dispatchEvent(new PointerEvent("pointerup", empty));
			return 1;
		})()`);
		await waitOn(v, `!document.querySelector("#canvas .fd-xform-box") && document.querySelectorAll("#canvas .fd-src-frost").length === 1`);

		const movedState = await get<{ pickedIds: string[]; frostIds: string[]; cutoutCount: number; pickedAfterUnpicked: boolean }>(v, `
			const objs = [...document.querySelectorAll("#canvas .fd-obj")];
			const firstPickedIdx = objs.findIndex(n => n.classList.contains("is-picked"));
			const lastUnpickedIdx = objs.map(n => n.classList.contains("is-picked")).lastIndexOf(false);
			return {
				pickedIds: objs.filter(n => n.classList.contains("is-picked")).map(n => n.dataset.objId),
				frostIds: [...document.querySelectorAll("#canvas .fd-src-frost")].map(n => n.dataset.objId || ""),
				cutoutCount: document.querySelectorAll("#canvas .fd-cutout").length,
				pickedAfterUnpicked: firstPickedIdx > lastUnpickedIdx,
			};
		`);
		expect(movedState.pickedIds).toEqual([dog1Id]);
		expect(movedState.frostIds).toEqual([dog1Id]);
		expect(movedState.cutoutCount).toBe(1);
		expect(movedState.pickedAfterUnpicked).toBe(true);

		await v.evaluate(`(() => {
			const tap = (sel, pid) => {
				const n = document.querySelector(sel);
				const r = n.getBoundingClientRect();
				const ev = { pointerId: pid, pointerType: "mouse", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
				n.dispatchEvent(new PointerEvent("pointerdown", ev));
				n.dispatchEvent(new PointerEvent("pointerup", ev));
			};
			tap('#canvas .fd-obj[data-obj-id=${JSON.stringify(dog2Id)}]', 36);
			tap('#canvas .fd-obj[data-obj-id=${JSON.stringify(panel2Id)}]', 37);
			return 1;
		})()`);
		await waitOn(v, `pkItems().length === 3`);

		const multi = await get<Array<{ objectId: string; objectName: string; srcBbox: number[] }>>(v, `
			return pkItems().map(p => {
				const m = JSON.parse(p.html);
				return { objectId: m.objectId, objectName: m.objectName, srcBbox: m.srcBbox };
			});
		`);
		expect(multi).toEqual([
			{ objectId: dog1Id, objectName: "Dog", srcBbox: [80, 80, 380, 420] },
			{ objectId: dog2Id, objectName: "Dog", srcBbox: [580, 560, 880, 900] },
			{ objectId: panel2Id, objectName: "Panel", srcBbox: [520, 20, 980, 480] },
		]);

		await v.evaluate(`(() => {
			const n = document.querySelector('#canvas .fd-obj[data-obj-id=${JSON.stringify(dog1Id)}]');
			const r = n.getBoundingClientRect();
			const ev = { pointerId: 38, pointerType: "mouse", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
			n.dispatchEvent(new PointerEvent("pointerdown", ev));
			n.dispatchEvent(new PointerEvent("pointerup", ev));
			const box = document.querySelector("#canvas .fd-xform-box");
			const br = box.getBoundingClientRect();
			const ev2 = { pointerId: 39, pointerType: "mouse", button: 0, clientX: br.left + br.width / 2, clientY: br.top + br.height / 2, bubbles: true, cancelable: true };
			box.dispatchEvent(new PointerEvent("pointerdown", ev2));
			box.dispatchEvent(new PointerEvent("pointerup", ev2));
			box.dispatchEvent(new MouseEvent("click", ev2));
			return 1;
		})()`);
		await waitOn(v, `pkItems().length === 2 && !document.querySelector("#canvas .fd-xform-box")`);

		const afterToggle = await get<string[]>(v, `return pkItems().map(p => JSON.parse(p.html).objectId);`);
		expect(afterToggle).toEqual([dog2Id, panel2Id]);

		await v.evaluate(`(() => {
			const n = document.querySelector('#canvas .fd-obj[data-obj-id=${JSON.stringify(dog2Id)}]');
			const r = n.getBoundingClientRect();
			const ev = { pointerId: 40, pointerType: "mouse", button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true };
			n.dispatchEvent(new PointerEvent("pointerdown", ev));
			n.dispatchEvent(new PointerEvent("pointerup", ev));
			document.querySelector("#canvas .fd-obj-del").click();
			const box = document.querySelector("#canvas .fd-xform-box.danger");
			const br = box.getBoundingClientRect();
			const ev2 = { pointerId: 41, pointerType: "mouse", button: 0, clientX: br.left + br.width / 2, clientY: br.top + br.height / 2, bubbles: true, cancelable: true };
			box.dispatchEvent(new PointerEvent("pointerdown", ev2));
			box.dispatchEvent(new PointerEvent("pointerup", ev2));
			return 1;
		})()`);
		await waitOn(v, `pkItems().length === 1 && !document.querySelector("#canvas .fd-xform-box")`);

		const afterDelToggle = await get<string[]>(v, `return pkItems().map(p => JSON.parse(p.html).objectId);`);
		expect(afterDelToggle).toEqual([panel2Id]);
	}, 30_000);

	test("region selection aligns pointer drag, rendered SVG, and stored bbox across A4/16:9/square on desktop 1280x800 and mobile 390x844", async () => {
		const cases = [
			{ label: "a4", path: A4_IMG, w: 1240, h: 1754 },
			{ label: "wide", path: WIDE_IMG, w: 1920, h: 1080 },
			{ label: "square", path: SQ_IMG, w: 1000, h: 1000 },
		];
		const viewports = [
			{ name: "desktop", width: 1280, height: 800 },
			{ name: "mobile", width: 390, height: 844 },
		];
		for (const vp of viewports) {
			const v = new Bun.WebView({ width: vp.width, height: vp.height });
			views.push(v);
			await v.navigate(`http://127.0.0.1:${server.port}/#chat`);
			await waitOn(v, `typeof openFlowDirector === "function"`);
			for (const c of cases) {
				await v.evaluate(`(pkClear(), openFlowDirector(${JSON.stringify(c.path)}, ${JSON.stringify(`${c.label}.png`)}), 0)`);
				await waitOn(v, `(() => { const img = document.querySelector("#canvas .fd-img"); const svg = document.querySelector("#canvas .fd-svg"); return !!img && img.complete && img.naturalWidth === ${c.w} && !!svg && svg.getBoundingClientRect().width > 50; })()`);

				const res = await get<{
					availW: number; availH: number;
					mr: { l: number; t: number; w: number; h: number };
					ir: { l: number; t: number; w: number; h: number };
					svgr: { l: number; t: number; w: number; h: number };
					fxr: { l: number; t: number; w: number; h: number };
					bdr: { l: number; t: number; w: number; h: number };
					boxDrag: { x1: number; y1: number; x2: number; y2: number };
					boxPrev: { l: number; t: number; r: number; b: number };
					boxDone: { l: number; t: number; r: number; b: number };
					boxBbox: number[];
					lassoDrag: { x1: number; y1: number; x2: number; y2: number };
					lassoDone: { l: number; t: number; r: number; b: number };
					lassoBbox: number[];
					overflow: boolean;
				}>(v, `
					const stage = document.querySelector("#canvas .fd-stage");
					const media = document.querySelector("#canvas .fd-media");
					const img = document.querySelector("#canvas .fd-img");
					const svg = document.querySelector("#canvas .fd-svg");
					const fx = document.querySelector("#canvas .fd-fx");
					const bd = document.querySelector("#canvas .fd-badges");
					const cs = getComputedStyle(stage);
					const sr = stage.getBoundingClientRect();
					const availW = sr.width - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
					const availH = sr.height - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
					const pack = r => ({ l: r.left, t: r.top, w: r.width, h: r.height });
					const mr = pack(media.getBoundingClientRect());
					const ir = pack(img.getBoundingClientRect());
					const svgr = pack(svg.getBoundingClientRect());
					const fxr = pack(fx.getBoundingClientRect());
					const bdr = pack(bd.getBoundingClientRect());
					const x1 = ir.l + ir.w * 0.2, y1 = ir.t + ir.h * 0.2;
					const x2 = ir.l + ir.w * 0.8, y2 = ir.t + ir.h * 0.8;
					const pt = (id, x, y) => ({ pointerId: id, pointerType: "mouse", button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true });
					svg.dispatchEvent(new PointerEvent("pointerdown", pt(51, x1, y1)));
					svg.dispatchEvent(new PointerEvent("pointermove", pt(51, x2, y2)));
					const bp = svg.querySelector(".fd-preview").getBoundingClientRect();
					svg.dispatchEvent(new PointerEvent("pointerup", pt(51, x2, y2)));
					const bdone = svg.querySelector("rect.fd-done").getBoundingClientRect();
					const boxBbox = JSON.parse(pkItems()[0].html).bbox;

					document.querySelector('#canvas .fd-mode[data-mode="lasso"]').click();
					const ir2 = img.getBoundingClientRect();
					const lx1 = ir2.left + ir2.width * 0.15, ly1 = ir2.top + ir2.height * 0.25;
					const lx2 = ir2.left + ir2.width * 0.75, ly2 = ir2.top + ir2.height * 0.75;
					svg.dispatchEvent(new PointerEvent("pointerdown", pt(52, lx1, ly1)));
					svg.dispatchEvent(new PointerEvent("pointermove", pt(52, lx2, ly1)));
					svg.dispatchEvent(new PointerEvent("pointermove", pt(52, lx2, ly2)));
					svg.dispatchEvent(new PointerEvent("pointermove", pt(52, lx1, ly2)));
					svg.dispatchEvent(new PointerEvent("pointerup", pt(52, lx1, ly1)));
					const ldone = svg.querySelector("polygon.fd-done").getBoundingClientRect();
					const lassoBbox = JSON.parse(pkItems()[1].html).bbox;

					return {
						availW, availH, mr, ir, svgr, fxr, bdr,
						boxDrag: { x1, y1, x2, y2 },
						boxPrev: { l: bp.left, t: bp.top, r: bp.right, b: bp.bottom },
						boxDone: { l: bdone.left, t: bdone.top, r: bdone.right, b: bdone.bottom },
						boxBbox,
						lassoDrag: { x1: lx1, y1: ly1, x2: lx2, y2: ly2 },
						lassoDone: { l: ldone.left, t: ldone.top, r: ldone.right, b: ldone.bottom },
						lassoBbox,
						overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
					};
				`);

				expect(res.overflow).toBe(false);
				expect(res.ir.w).toBeLessThanOrEqual(res.availW + 1);
				expect(res.ir.h).toBeLessThanOrEqual(res.availH + 1);
				expect(Math.abs(res.ir.w / res.ir.h - c.w / c.h)).toBeLessThan(0.01);
				for (const layer of [res.mr, res.svgr, res.fxr, res.bdr]) {
					expect(Math.abs(layer.l - res.ir.l)).toBeLessThanOrEqual(1);
					expect(Math.abs(layer.t - res.ir.t)).toBeLessThanOrEqual(1);
					expect(Math.abs(layer.w - res.ir.w)).toBeLessThanOrEqual(1);
					expect(Math.abs(layer.h - res.ir.h)).toBeLessThanOrEqual(1);
				}
				expect(Math.abs(res.boxPrev.l - res.boxDrag.x1)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.boxPrev.t - res.boxDrag.y1)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.boxPrev.r - res.boxDrag.x2)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.boxPrev.b - res.boxDrag.y2)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.boxDone.l - res.boxDrag.x1)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.boxDone.t - res.boxDrag.y1)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.boxDone.r - res.boxDrag.x2)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.boxDone.b - res.boxDrag.y2)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.boxBbox[0]! - 200)).toBeLessThanOrEqual(3);
				expect(Math.abs(res.boxBbox[1]! - 200)).toBeLessThanOrEqual(3);
				expect(Math.abs(res.boxBbox[2]! - 800)).toBeLessThanOrEqual(3);
				expect(Math.abs(res.boxBbox[3]! - 800)).toBeLessThanOrEqual(3);

				expect(Math.abs(res.lassoDone.l - res.lassoDrag.x1)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.lassoDone.t - res.lassoDrag.y1)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.lassoDone.r - res.lassoDrag.x2)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.lassoDone.b - res.lassoDrag.y2)).toBeLessThanOrEqual(1.5);
				expect(Math.abs(res.lassoBbox[0]! - 150)).toBeLessThanOrEqual(3);
				expect(Math.abs(res.lassoBbox[1]! - 250)).toBeLessThanOrEqual(3);
				expect(Math.abs(res.lassoBbox[2]! - 750)).toBeLessThanOrEqual(3);
				expect(Math.abs(res.lassoBbox[3]! - 750)).toBeLessThanOrEqual(3);
			}
			await v.evaluate(`(pkClear(), openFlowDirector(${JSON.stringify(A4_IMG)}, "a4-resize.png"), 0)`);
			await waitOn(v, `(() => { const img = document.querySelector("#canvas .fd-img"); return !!img && img.complete && img.naturalWidth === 1240; })()`);
			await v.evaluate(`(() => { const s = document.querySelector("#canvas .fd-stage"); s.style.flex = "none"; s.style.height = "320px"; return 1; })()`);
			await waitOn(v, `(() => { const m = document.querySelector("#canvas .fd-media"); const r = m && m.getBoundingClientRect(); return !!r && r.height > 100 && r.height <= 306 && Math.abs(r.width / r.height - 1240 / 1754) < 0.01; })()`);
			const resized = await get<{ mw: number; mh: number; iw: number; ih: number; sw: number; sh: number }>(v, `
				const mr = document.querySelector("#canvas .fd-media").getBoundingClientRect();
				const ir = document.querySelector("#canvas .fd-img").getBoundingClientRect();
				const sr = document.querySelector("#canvas .fd-svg").getBoundingClientRect();
				return { mw: mr.width, mh: mr.height, iw: ir.width, ih: ir.height, sw: sr.width, sh: sr.height };
			`);
			expect(Math.abs(resized.mw - resized.iw)).toBeLessThanOrEqual(1);
			expect(Math.abs(resized.mh - resized.ih)).toBeLessThanOrEqual(1);
			expect(Math.abs(resized.sw - resized.iw)).toBeLessThanOrEqual(1);
			expect(Math.abs(resized.sh - resized.ih)).toBeLessThanOrEqual(1);
			expect(Math.abs(resized.iw / resized.ih - 1240 / 1754)).toBeLessThan(0.01);
		}
	}, 30_000);
});

function makeZip(entries: Array<{ name: string; content: string }>): Buffer {
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[n] = c >>> 0;
	}
	const crc32 = (buf: Buffer) => {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const nameBuf = Buffer.from(e.name, "utf8");
		const dataBuf = Buffer.from(e.content, "utf8");
		const crc = crc32(dataBuf);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(dataBuf.length, 18);
		local.writeUInt32LE(dataBuf.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		local.writeUInt16LE(0, 28);
		locals.push(local, nameBuf, dataBuf);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(dataBuf.length, 20);
		central.writeUInt32LE(dataBuf.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE(0, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, nameBuf);
		offset += local.length + nameBuf.length + dataBuf.length;
	}
	const cdBuf = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cdBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);
	return Buffer.concat([...locals, cdBuf, eocd]);
}

describe("flowPluginsRoute", () => {
	test("imports zip via base64, lists, exports, re-imports preserving state, patches, and deletes", async () => {
		const pluginTmp = realpathSync(mkdtempSync(join(tmpdir(), "flow-plugins-api-")));
		try {
			const zipBuf = makeZip([
				{
					name: "plugin.json",
					content: JSON.stringify({
						id: "tone-lut",
						name: "Tone LUT",
						version: "1.0.0",
						description: "Applies warm color tone curve",
						kinds: ["image", "video"],
						entry: "index.ts",
						runtime: "bun",
						config: { strength: 0.5 },
					}),
				},
				{ name: "index.ts", content: "console.log('ok');\n" },
			]);

			const impReq = new Request("http://x/api/flow/plugins/import", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "tone-lut.zip", dataBase64: zipBuf.toString("base64") }),
			});
			const impRes = await flowPluginsRoute(impReq, new URL(impReq.url), pluginTmp);
			expect(impRes!.status).toBe(200);
			const impBody = await impRes!.json();
			expect(impBody.ok).toBe(true);
			expect(impBody.plugin.id).toBe("tone-lut");
			expect(impBody.plugin.enabled).toBe(true);
			expect(impBody.plugins).toHaveLength(1);

			const listRes = await flowPluginsRoute(new Request("http://x/api/flow/plugins"), new URL("http://x/api/flow/plugins"), pluginTmp);
			expect(listRes!.status).toBe(200);
			const listBody = await listRes!.json();
			expect(listBody.plugins).toHaveLength(1);
			expect(listBody.plugins[0].name).toBe("Tone LUT");

			const expRes = await flowPluginsRoute(new Request("http://x/api/flow/plugins/tone-lut/export"), new URL("http://x/api/flow/plugins/tone-lut/export"), pluginTmp);
			expect(expRes!.status).toBe(200);
			expect(expRes!.headers.get("content-type")).toBe("application/zip");
			expect(expRes!.headers.get("content-disposition")).toContain("tone-lut-1.0.0.zip");
			const expBytes = Buffer.from(await expRes!.arrayBuffer());
			expect(expBytes[0]).toBe(0x50);
			expect(expBytes[1]).toBe(0x4b);

			const bundleRes = await flowPluginsRoute(new Request("http://x/api/flow/plugins/export"), new URL("http://x/api/flow/plugins/export"), pluginTmp);
			expect(bundleRes!.status).toBe(200);
			const bundleBytes = Buffer.from(await bundleRes!.arrayBuffer());
			expect(bundleBytes[0]).toBe(0x50);
			expect(bundleBytes[1]).toBe(0x4b);

			const patchReq = new Request("http://x/api/flow/plugins/tone-lut", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: false, config: { strength: 0.8 } }),
			});
			const patchRes = await flowPluginsRoute(patchReq, new URL(patchReq.url), pluginTmp);
			expect(patchRes!.status).toBe(200);
			const patchBody = await patchRes!.json();
			expect(patchBody.plugin.enabled).toBe(false);
			expect(patchBody.plugin.config).toEqual({ strength: 0.8 });

			const reimpReq = new Request("http://x/api/flow/plugins/import", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "tone-lut-1.0.0.zip", dataBase64: expBytes.toString("base64") }),
			});
			const reimpRes = await flowPluginsRoute(reimpReq, new URL(reimpReq.url), pluginTmp);
			expect(reimpRes!.status).toBe(200);
			const reimpBody = await reimpRes!.json();
			expect(reimpBody.plugin.enabled).toBe(false);
			expect(reimpBody.plugin.config).toEqual({ strength: 0.8 });

			const delRes = await flowPluginsRoute(new Request("http://x/api/flow/plugins/tone-lut", { method: "DELETE" }), new URL("http://x/api/flow/plugins/tone-lut"), pluginTmp);
			expect(delRes!.status).toBe(200);
			const delBody = await delRes!.json();
			expect(delBody.plugins).toHaveLength(0);
			expect(existsSync(join(pluginTmp, "flow", "plugins", "tone-lut"))).toBe(false);

			const emptyExp = await flowPluginsRoute(new Request("http://x/api/flow/plugins/export"), new URL("http://x/api/flow/plugins/export"), pluginTmp);
			expect(emptyExp!.status).toBe(404);
		} finally {
			rmSync(pluginTmp, { recursive: true, force: true });
		}
	});

	test("rejects zip-slip traversal archive with 400 and leaves plugins dir clean", async () => {
		const pluginTmp = realpathSync(mkdtempSync(join(tmpdir(), "flow-plugins-slip-")));
		try {
			const badZip = makeZip([
				{ name: "../escaped.txt", content: "nope" },
				{
					name: "plugin.json",
					content: JSON.stringify({ id: "bad-plug", name: "Bad", version: "1.0.0", kinds: ["image"], entry: "run.sh" }),
				},
			]);
			const req = new Request("http://x/api/flow/plugins/import", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "bad.zip", dataBase64: badZip.toString("base64") }),
			});
			const res = await flowPluginsRoute(req, new URL(req.url), pluginTmp);
			expect(res!.status).toBe(400);
			const body = await res!.json();
			expect(body.ok).toBe(false);
			const pluginsDir = join(pluginTmp, "flow", "plugins");
			const remaining = existsSync(pluginsDir) ? readdirSync(pluginsDir) : [];
			expect(remaining).toEqual([]);
			expect(existsSync(join(pluginTmp, "flow", "escaped.txt"))).toBe(false);
		} finally {
			rmSync(pluginTmp, { recursive: true, force: true });
		}
	});
});
