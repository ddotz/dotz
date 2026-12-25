import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { routeSpaces } from "./routes-spaces.ts";
import { createSpace } from "./spaces.ts";
import { renderArchetypeSpace } from "./spaces-archetypes.ts";
import { APP_CHUNKS, appAsset, bundle, chunkBundle, indexPage } from "./webapp.ts";

const DATA_DIR = mkdtempSync(join(tmpdir(), "spaces-web-"));
const tracker = renderArchetypeSpace("tracker", {
	title: "도쿄 여행",
	subtitle: "준비물과 일정",
	data: {
		items: [
			{ id: "i1", text: "여권 챙기기", done: false, due: "2026-12-24" },
			{ id: "i2", text: "항공권 확인", done: true },
		],
	},
});
createSpace(DATA_DIR, {
	id: "tokyo-trip",
	title: "도쿄 여행",
	description: "준비물과 일정",
	html: tracker.html,
	state: tracker.state,
	actor: "test",
});

const mockShareState = {
	shared: true,
	sharing: {
		spaceId: "tokyo-trip",
		sharedId: "sh_demo",
		ownerId: "dotz:me",
		role: "owner",
		keyVersion: 1,
		lamport: 2,
		members: [
			{ userId: "dotz:me", displayName: "나", role: "owner", joinedAt: new Date().toISOString() },
		],
		activity: [],
	},
	activity: [
		{
			id: "act-1",
			at: new Date().toISOString(),
			authorId: "dotz:me",
			authorName: "나",
			authorKind: "human",
			kind: "share",
			summary: "민수님과 공유 (편집 가능)",
		},
		{
			id: "act-2",
			at: new Date().toISOString(),
			authorId: "dotz:bob",
			authorName: "민수",
			authorKind: "agent",
			kind: "state",
			summary: "항목 수정 (items)",
		},
	],
};

const sentMessages: Record<string, unknown>[] = [];
const dismissedKeys: Record<string, unknown>[] = [];
let onDismissed: (() => void) | null = null;
let onMessageSent: (() => void) | null = null;
let promoEnabled = true;

const HIST = [
	{
		ts: new Date(Date.now() - 60_000).toISOString(),
		kind: "out",
		source: "orchestrator",
		text: "[done] 여행 스페이스를 만들었어요.\n[space:tokyo-trip]\n```\n[space:in-fence]\n```",
	},
];

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		const url = new URL(req.url);
		const p = url.pathname;
		if (p === "/") return indexPage(req);
		const asset = appAsset(req, p);
		if (asset) return asset;
		if (p === "/api/spaces/proactive" && req.method === "GET") {
			const all = url.searchParams.get("all") === "1";
			return Response.json({
				promotion: promoEnabled && !all
					? {
						key: "promo:main:planner:tokyo",
						conv: "main",
						archetype: "planner",
						title: "오사카 일정",
						reason: "일자별 정리에 좋아요",
						prompt: "dotz_space 도구로 오사카 일정 스페이스를 만들어 주세요",
						confidence: "high",
					}
					: null,
				followups: [
					{
						key: "fu:tokyo-trip:due_soon",
						spaceId: "tokyo-trip",
						title: "도쿄 여행",
						kind: "due_soon",
						summary: "마감 임박 1건 (여권 챙기기)",
						count: 1,
						dueDate: "2026-12-24",
						actionPrompt: "도쿄 여행 마감 항목을 정리해 주세요",
					},
				],
			});
		}
		if (p === "/api/spaces/proactive/dismiss" && req.method === "POST") {
			dismissedKeys.push(await req.json() as Record<string, unknown>);
			promoEnabled = false;
			if (onDismissed) {
				onDismissed();
				onDismissed = null;
			}
			return Response.json({ ok: true });
		}
		if (p === "/api/spaces/tokyo-trip/sharing" && req.method === "GET") {
			return Response.json(mockShareState);
		}
		if (p === "/api/spaces/tokyo-trip/activity" && req.method === "GET") {
			return Response.json({ items: mockShareState.activity });
		}
		if (p === "/api/network/contacts" && req.method === "GET") {
			return Response.json({
				items: [
					{ userId: "dotz:bob", displayName: "민수", status: "active" },
				],
			});
		}
		const sp = await routeSpaces(req, url, {
			dataDir: DATA_DIR,
			broadcast: () => undefined,
			fileRoots: () => [],
			listedFiles: () => new Set(),
			actor: "test",
		});
		if (sp) return sp;
		if (p === "/api/message" && req.method === "POST") {
			sentMessages.push(await req.json() as Record<string, unknown>);
			if (onMessageSent) {
				onMessageSent();
				onMessageSent = null;
			}
			return Response.json({ ok: true });
		}
		if (p === "/api/state") {
			return Response.json({ name: "dotz", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {} });
		}
		if (p === "/api/history") return Response.json({ target: url.searchParams.get("target"), events: HIST });
		if (p === "/api/activity") return Response.json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return Response.json({ items: [] });
		if (p === "/api/notices") return Response.json({ unread: 0, items: [] });
		if (p === "/api/apps") return Response.json({ items: [], errors: [] });
		return p.startsWith("/api/") ? Response.json({}) : new Response("not found", { status: 404 });
	},
});

const views: InstanceType<typeof Bun.WebView>[] = [];
afterAll(() => {
	for (const v of views) v.close();
	server.stop(true);
	rmSync(DATA_DIR, { recursive: true, force: true });
});

const waitOn = (v: InstanceType<typeof Bun.WebView>, expr: string, ms = 10_000) =>
	v.evaluate(`new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("timeout: " + ${JSON.stringify(expr)})), ${ms}); const tick = () => { let ok = false; try { ok = !!(${expr}); } catch (e) { void e; } if (ok) { clearTimeout(t); res(true); } else requestAnimationFrame(tick); }; tick(); })`);

const get = async <T>(v: InstanceType<typeof Bun.WebView>, body: string): Promise<T> =>
	JSON.parse(await v.evaluate(`JSON.stringify((() => { ${body} })())`) as string) as T;

describe("spaces bundle & parser", () => {
	test("main bundle stays under gzip budgets and spaces chunk includes side module", () => {
		const jsGzip = gzipSync(Buffer.from(bundle("js").text)).byteLength;
		const cssGzip = gzipSync(Buffer.from(bundle("css").text)).byteLength;
		expect(jsGzip).toBeLessThanOrEqual(500 * 1024);
		expect(cssGzip).toBeLessThanOrEqual(100 * 1024);
		expect(APP_CHUNKS.spaces).toEqual({
			js: ["30-spaces.js", "30-spaces-side.js", "30-spaces-share.js"],
			css: ["27-spaces.css"],
		});
		const spJs = chunkBundle("spaces", "js");
		const spCss = chunkBundle("spaces", "css");
		expect(spJs?.text).toContain("spaceSideOpen");
		expect(spJs?.text).toContain("spArchCreate");
		expect(spJs?.text).toContain("spShareDialog");
		expect(spJs?.text).toContain("spActivityDialog");
		expect(spCss?.text).toContain(".sp-archs");
		expect(spCss?.text).toContain(".sp-sh-box");
	});

	test("spaceLines parses standalone [space:<id>] outside fences and preserves fenced text", () => {
		const src = readFileSync(join(import.meta.dir, "..", "web", "js", "30-spaces-chat.js"), "utf8");
		const fn = new Function(`${src}\nreturn spaceLines;`)() as (t: string) => { text: string; spaces: string[] };
		const res = fn("안녕\n[space:tokyo-trip]\n[space:tokyo-trip]\n```\n[space:foo]\n```\n[space:budget-2026]\n끝");
		expect(res.spaces).toEqual(["tokyo-trip", "budget-2026"]);
		expect(res.text).toContain("[space:foo]");
		expect(res.text).not.toContain("[space:tokyo-trip]");
	});
});

describe("spaces muse ux in headless WebView", () => {
	test("inline card opens side panel, prepends active space context on send, and proactive bar works", async () => {
		const v = new Bun.WebView({ width: 1280, height: 900 });
		views.push(v);
		await v.navigate(`http://127.0.0.1:${server.port}/#chat`);
		await waitOn(v, `document.querySelector('.sp-chat-card[data-space-id="tokyo-trip"] .sp-cc-t')?.textContent === "도쿄 여행"`);

		const cardInfo = await get<{ title: string; meta: string; leaked: boolean; fenced: boolean }>(
			v,
			`const bm = document.querySelector("#timeline .bm");
			const card = bm.querySelector('.sp-chat-card[data-space-id="tokyo-trip"]');
			const textOnly = [...bm.querySelectorAll(".md p")].map(p => p.textContent).join(" ");
			const codeText = [...bm.querySelectorAll("code")].map(c => c.textContent).join(" ");
			return {
				title: card.querySelector(".sp-cc-t").textContent,
				meta: card.querySelector(".sp-cc-m").textContent,
				leaked: textOnly.includes("[space:tokyo-trip]"),
				fenced: codeText.includes("[space:in-fence]"),
			};`,
		);
		expect(cardInfo).toEqual({
			title: "도쿄 여행",
			meta: "1/2 완료",
			leaked: false,
			fenced: true,
		});

		await waitOn(v, `!document.querySelector("#sp-promo").hidden`);
		const promoText = await get<string>(v, `return document.querySelector("#sp-promo .sp-promo-tx").textContent;`);
		expect(promoText).toContain("오사카 일정");

		const dismissedPromise = new Promise<void>(resolve => { onDismissed = resolve; });
		await v.evaluate(`(document.querySelector("#sp-promo .sp-promo-x").click(), 0)`);
		await Promise.all([waitOn(v, `document.querySelector("#sp-promo").hidden`), dismissedPromise]);
		expect(dismissedKeys.some(k => k.key === "promo:main:planner:tokyo")).toBe(true);

		await v.evaluate(`(document.querySelector('.sp-chat-card[data-space-id="tokyo-trip"]').click(), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && !!document.querySelector("#canvas .sp-side-frame")`);

		const side = await get<{ open: boolean; src: string; title: string; metaId: string }>(
			v,
			`const f = document.querySelector("#canvas .sp-side-frame");
			return {
				open: document.querySelector("#v-chat").classList.contains("canvas-open"),
				src: f.getAttribute("src") || "",
				title: document.querySelector("#canvas .apps-n").textContent,
				metaId: spSideMeta().id,
			};`,
		);
		expect(side.open).toBe(true);
		expect(side.title).toBe("도쿄 여행");
		expect(side.metaId).toBe("tokyo-trip");
		expect(side.src).toContain("/spaces/tokyo-trip/?pick=1&theme=");

		sentMessages.length = 0;
		const sentPromise = new Promise<void>(resolve => { onMessageSent = resolve; });
		await v.evaluate(`(ta.value = "숙소 체크리스트 항목 추가해줘", sendChat(), 0)`);
		await Promise.all([waitOn(v, `ta.value === ""`), sentPromise]);
		expect(sentMessages.length).toBeGreaterThanOrEqual(1);
		expect(String(sentMessages[0]?.text)).toBe("숙소 체크리스트 항목 추가해줘");
		expect(sentMessages[0]?.activeSpace).toEqual({ id: "tokyo-trip", title: "도쿄 여행" });

		await v.evaluate(`(spaceSideClose(), 0)`);
		await waitOn(v, `document.querySelector("#canvas").hidden && spSideMeta().id === ""`);

		await v.evaluate(`(go("spaces"), 0)`);
		await waitOn(v, `current === "spaces" && document.querySelectorAll("#v-spaces .sp-fu-row").length > 0 && document.querySelectorAll("#v-spaces .sp-archs .chip").length === 7`);
		const listInfo = await get<{ followups: number; archs: number; filters: string[] }>(
			v,
			`return {
				followups: document.querySelectorAll("#v-spaces .sp-fu-row").length,
				archs: document.querySelectorAll("#v-spaces .sp-archs .chip").length,
				filters: [...document.querySelectorAll("#v-spaces .sp-filters .chip")].map(b => b.getAttribute("data-sp-filter")),
			};`,
		);
		expect(listInfo).toEqual({ followups: 1, archs: 7, filters: ["all", "mine", "shared", "pinned"] });

		await v.evaluate(`(go("space", "tokyo-trip"), 0)`);
		await waitOn(v, `current === "space" && !!document.querySelector('#v-space [data-sp-act="share"]')`);

		await v.evaluate(`(document.querySelector('#v-space [data-sp-act="share"]').click(), 0)`);
		await waitOn(v, `!!document.querySelector('dialog[open] [data-sp-share-contact="dotz:bob"]')`);
		const shareDlg = await get<{ members: number; hasBobChip: boolean }>(
			v,
			`const d = document.querySelector("dialog[open]");
			return {
				members: d.querySelectorAll(".sp-sh-row").length,
				hasBobChip: !!d.querySelector('[data-sp-share-contact="dotz:bob"]'),
			};`,
		);
		expect(shareDlg).toEqual({ members: 1, hasBobChip: true });
		await v.evaluate(`(document.querySelector("dialog[open]").close(), 0)`);
		await waitOn(v, `!document.querySelector("dialog[open]")`);

		await v.evaluate(`(spActivityDialog({ id: "tokyo-trip", title: "도쿄 여행" }), 0)`);
		await waitOn(v, `document.querySelectorAll("dialog[open] .sp-act-row").length === 2`);
		const actDlg = await get<{ count: number; text: string }>(
			v,
			`const box = document.querySelector("dialog[open] .sp-act-box");
			return {
				count: box ? box.querySelectorAll(".sp-act-row").length : 0,
				text: box ? box.textContent || "" : "",
			};`,
		);
		expect(actDlg.count).toBe(2);
		expect(actDlg.text).toContain("에이전트");
		expect(actDlg.text).toContain("사람");
		await v.evaluate(`(document.querySelector("dialog[open]").close(), 0)`);

		await v.evaluate(`(go("spaces"), 0)`);
		await waitOn(v, `current === "spaces" && !!document.querySelector("#v-spaces .sp-create-in")`);
		const autoPill = await get<{ visible: boolean; text: string; arch: string; hiddenWhenChipOn: boolean }>(
			v,
			`const inp = document.querySelector("#v-spaces .sp-create-in");
			const pill = document.querySelector("#v-spaces .sp-auto-pill");
			inp.value = "맥북 프로 280만원 vs 씽크패드 240만원 비교표";
			inp.dispatchEvent(new Event("input", { bubbles: true }));
			const visible = !pill.hidden;
			const text = pill.textContent || "";
			const arch = pill.dataset.spAuto || "";
			document.querySelector('#v-spaces .sp-archs .chip[data-sp-arch="tracker"]').click();
			const hiddenWhenChipOn = !!pill.hidden;
			document.querySelector('#v-spaces .sp-archs .chip[data-sp-arch="tracker"]').click();
			return { visible, text, arch, hiddenWhenChipOn };`,
		);
		expect(autoPill).toEqual({ visible: true, text: "자동: 비교표", arch: "compare", hiddenWhenChipOn: true });

		sentMessages.length = 0;
		await v.evaluate(`(document.querySelector("#v-spaces .sp-create .sp-create-btn").click(), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && spSideMeta().id && spSideMeta().id !== "tokyo-trip"`);
		const createdSideId = await get<string>(v, `return spSideMeta().id;`);
		expect(sentMessages.length).toBe(0);

		await v.evaluate(`api("/api/spaces/" + enc(${JSON.stringify(createdSideId)}) + "/state", "PATCH", { appendItem: { listKey: "options", item: { id: "opt-extra", name: "그램", price: "190만원" } } })`);
		await v.evaluate(`(go("space", ${JSON.stringify(createdSideId)}), 0)`);
		await waitOn(v, `current === "space" && !!document.querySelector('#v-space [data-sp-act="undo"]:not([disabled])')`);
		await v.evaluate(`(document.querySelector('#v-space [data-sp-act="undo"]').click(), 0)`);
		await waitOn(v, `SP.detail && SP.detail.state && SP.detail.state.data && Array.isArray(SP.detail.state.data.options) && SP.detail.state.data.options.length === 2 && !!document.querySelector('#v-space [data-sp-act="undo"][disabled]')`);
		const afterUndo = await get<number>(v, `return (SP.detail && SP.detail.state && SP.detail.state.data && SP.detail.state.data.options ? SP.detail.state.data.options.length : -1);`);
		expect(afterUndo).toBe(2);
	}, 30_000);
});
