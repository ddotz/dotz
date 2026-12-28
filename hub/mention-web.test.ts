// @ in the composer (web/js/14-slash-commands.js mnItems): the menu lists what runs now from /api/state (the assistant's background
// work, a conversation with its own session and its worker, live sessions), filters as typed, and a pick writes "@<title> " and sends
// {kind, id, label} with the message (hub/mentions.ts turns it into the turn's [지칭] line).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sseResponse } from "./events.ts";
import { waitFor } from "./test-web.ts";
import { appAsset, indexPage } from "./webapp.ts";

// MENTION_SHOTS names a folder for desktop and phone screenshots of the open menu.
const SHOTS = process.env.MENTION_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const ago = (min: number) => Date.now() - min * 60_000;
const WORK = [
	{ id: "st_mail", description: "메일 알림 마무리", status: "running", started_at: ago(4), model: "Opus 5.5 medium", folder: "/tmp/wt-mail" },
	{ id: "st_old", description: "끝난 요약", status: "done", started_at: ago(30), ended_at: ago(20) },
];
const CONVS = [{ target: "mail:abc", name: "견적 회신", work: [{ id: "st_conv", description: "견적서 정리", status: "running", started_at: ago(2) }] }];
const RUNS = { "mail:abc": { kind: "working", since: new Date(ago(2)).toISOString() } };
const LANES = [
	{ name: "fix", title: "기술부채 정리", status: "working", startedAt: new Date(ago(60)).toISOString(), model: "anthropic/claude-opus-5-5" },
	{ name: "gone", title: "끝난 세션", status: "exited", startedAt: new Date(ago(90)).toISOString() },
];
const SPACES = [
	{ id: "laptop-cmp", title: "노트북 비교", archetype: "compare", pinned: false, updatedAt: new Date(ago(120)).toISOString(), stateUpdatedAt: new Date(ago(120)).toISOString() },
	{ id: "tokyo-trip", title: "도쿄 여행", archetype: "tracker", pinned: false, updatedAt: new Date(ago(10)).toISOString(), stateUpdatedAt: new Date(ago(10)).toISOString() },
	{ id: "newlywed-home", title: "신혼집 계산기", archetype: "dashboard", pinned: true, updatedAt: new Date(ago(40)).toISOString(), stateUpdatedAt: new Date(ago(40)).toISOString() },
];
const HIST = [
	{ ts: new Date(ago(5)).toISOString(), kind: "message", source: "web", text: "#신혼집 계산기 금리 구간 업데이트해줘" },
	{ ts: new Date(ago(4)).toISOString(), kind: "out", source: "orchestrator", text: "# 신혼집 계산기\n#신혼집 계산기 반영 완료. 코드 `#신혼집 계산기` 유지." },
];
const sent: Record<string, unknown>[] = [];
const waiters: ((b: Record<string, unknown>) => void)[] = [];
const nextSent = () => new Promise<Record<string, unknown>>(res => waiters.push(res));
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
		if (req.method === "POST" && p === "/api/message") { const b = (await req.json()) as Record<string, unknown>; sent.push(b); waiters.shift()?.(b); return json({ ok: true }); }
		if (p === "/api/events") return sseResponse(req.headers.get("last-event-id") ?? url.searchParams.get("last"));
		if (p === "/api/state") return json({ name: "dotz", orchestrator: { status: "idle", lastText: "ok" }, lanes: LANES, terminals: {}, channels: { work: [] }, discord: {}, notices_unread: 0, work: WORK, convs: CONVS, work_now: Date.now(), runs: RUNS });
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		if (p === "/api/monitors") return json({ items: [] });
		if (p === "/api/spaces") return json({ items: SPACES, errors: [] });
		if (p.startsWith("/api/spaces/")) {
			const id = decodeURIComponent(p.slice("/api/spaces/".length));
			const sp = SPACES.find(x => x.id === id);
			return sp ? json({ meta: sp, state: { rev: 1, updatedAt: sp.updatedAt, updatedBy: "test", data: {} }, html: "<!doctype html><html><body>ok</body></html>", href: `/spaces/${sp.id}` }) : json({ error: "not found" });
		}
		if (p === "/api/history") return json({ target: url.searchParams.get("target"), events: HIST });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/todo") return json({ phases: [] });
		return p.startsWith("/api/") ? json({}) : new Response("not found", { status: 404 });
	},
});

type View = InstanceType<typeof Bun.WebView>;
const views: View[] = [];
afterAll(() => { for (const v of views) v.close(); server.stop(true); });
let load = 0;
const q = async <T>(v: View, body: string): Promise<T> => JSON.parse(String(await v.evaluate(`JSON.stringify((() => { ${body} })())`))) as T;
const boot = async (width: number, height: number) => {
	const v = new Bun.WebView({ width, height });
	views.push(v);
	await v.navigate(`http://127.0.0.1:${server.port}/?load=${++load}#chat`);
	await waitFor(v, `S && S.runs && S.work && typeof target === "string" && current === "chat" && !$("#text").disabled`);
	return v;
};
const type = (v: View, text: string) => v.evaluate(`(() => { const t = $("#text"); t.focus(); t.value = ${JSON.stringify(text)}; t.setSelectionRange(t.value.length, t.value.length); t.dispatchEvent(new Event("input")); })()`);
const key = (v: View, k: string) => v.evaluate(`$("#text").dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true }))`);
const menu = (v: View) => q<string[]>(v, `return $("#hints").hidden ? [] : [...document.querySelectorAll("#hints .sl-i")].map(n => n.textContent.replace(/\\s+/g, " ").trim());`);
const shot = async (v: View, name: string) => {
	if (!SHOTS) return;
	await v.evaluate(`(document.fonts ? document.fonts.ready : Promise.resolve()).then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(0)))))`);
	await Bun.write(join(SHOTS, name), await v.screenshot());
};

test("@ lists what runs now, filters as typed, Enter writes the token that the sent message names by id, and a mail address opens nothing", async () => {
	const v = await boot(1280, 800);
	await type(v, "@");
	await waitFor(v, `!$("#hints").hidden`);
	const all = await menu(v);
	expect(all.map(r => r.split(" ")[0])).toEqual(["@메일", "@견적", "@견적서", "@기술부채"]);
	expect(all[0]).toContain("백그라운드 작업 · Opus 5.5 medium");
	expect(all.join("|")).not.toContain("끝난");
	await shot(v, "desktop-1280x800.png");
	await type(v, "이거 @기술");
	await waitFor(v, `document.querySelectorAll("#hints .sl-i").length === 1`);
	await key(v, "Escape");
	await waitFor(v, `$("#hints").hidden`);
	await type(v, "@견적");
	await waitFor(v, `document.querySelectorAll("#hints .sl-i").length === 2`);
	await key(v, "ArrowDown");
	await key(v, "Enter");
	expect(await v.evaluate(`$("#text").value`)).toBe("@견적서 정리 ");
	await v.evaluate(`(() => { const t = $("#text"); t.value += "이거 상태?"; t.dispatchEvent(new Event("input")); })()`);
	const got = nextSent();
	await key(v, "Enter");
	const body = await got;
	expect(body.text).toBe("@견적서 정리 이거 상태?");
	expect(body.refs).toEqual([{ kind: "task", id: "st_conv", label: "견적서 정리" }]);
	await type(v, "me@x.com");
	expect(await menu(v)).toEqual([]);
}, 30_000);

test("phone: a tap on a row picks it and keeps the keyboard's focus; a deleted token sends no reference", async () => {
	const v = await boot(390, 844);
	await type(v, "확인 @");
	await waitFor(v, `!$("#hints").hidden`);
	await shot(v, "phone-390x844.png");
	await v.evaluate(`[...document.querySelectorAll("#hints .sl-i")].find(n => n.textContent.includes("기술부채")).click()`);
	expect(await q<[string, boolean]>(v, `return [$("#text").value, document.activeElement === $("#text")];`)).toEqual(["확인 @기술부채 정리 ", true]);
	const first = nextSent();
	await key(v, "Enter");
	expect((await first).refs).toEqual([{ kind: "lane", id: "fix", label: "기술부채 정리" }]);
	await type(v, "@");
	await waitFor(v, `!$("#hints").hidden`);
	await key(v, "Enter");
	await type(v, "그냥 글");
	const second = nextSent();
	await key(v, "Enter");
	const b = await second;
	expect(b.text).toBe("그냥 글");
	expect(b.refs).toBeUndefined();
}, 30_000);

test("# lists spaces sorted pinned-first, filters by title and id, sends space refs, and renders .sp-mn badges", async () => {
	const v = await boot(1280, 800);
	await type(v, "#");
	await waitFor(v, `!$("#hints").hidden && document.querySelectorAll("#hints .sl-i").length === 3`);
	const header = await v.evaluate(`$("#hints .sl-hd").textContent.trim()`);
	expect(header).toBe("스페이스");
	const rows = await q<[string, string][]>(v, `return [...document.querySelectorAll("#hints .sl-i")].map(n => [n.querySelector(".c").textContent, n.querySelector(".d").textContent]);`);
	expect(rows).toEqual([
		["#신혼집 계산기", "대시보드 · newlywed-home"],
		["#도쿄 여행", "체크리스트 · tokyo-trip"],
		["#노트북 비교", "비교표 · laptop-cmp"],
	]);
	await shot(v, "space-desktop-1280x800.png");
	if (SHOTS) {
		await v.evaluate(`document.documentElement.dataset.theme = "light"`);
		await shot(v, "space-desktop-1280x800-light.png");
		await v.evaluate(`document.documentElement.dataset.theme = "dark"`);
	}

	await type(v, "수정 #도쿄");
	await waitFor(v, `document.querySelectorAll("#hints .sl-i").length === 1`);
	expect(await q<[string, string][]>(v, `return [...document.querySelectorAll("#hints .sl-i")].map(n => [n.querySelector(".c").textContent, n.querySelector(".d").textContent]);`)).toEqual([["#도쿄 여행", "체크리스트 · tokyo-trip"]]);

	await type(v, "#newlywed");
	await waitFor(v, `document.querySelectorAll("#hints .sl-i").length === 1`);
	await key(v, "Enter");
	expect(await v.evaluate(`$("#text").value`)).toBe("#신혼집 계산기 ");
	await v.evaluate(`(() => { const t = $("#text"); t.value += "이자율 바꿔줘"; t.dispatchEvent(new Event("input")); })()`);
	const first = nextSent();
	await key(v, "Enter");
	const b1 = await first;
	expect(b1.text).toBe("#신혼집 계산기 이자율 바꿔줘");
	expect(b1.refs).toEqual([{ kind: "space", id: "newlywed-home", label: "신혼집 계산기" }]);

	await type(v, "foo#bar");
	expect(await menu(v)).toEqual([]);
	await type(v, "https://example.com#newlywed");
	expect(await menu(v)).toEqual([]);

	await type(v, "#");
	await waitFor(v, `!$("#hints").hidden`);
	await key(v, "Enter");
	await type(v, "지운 메시지");
	const second = nextSent();
	await key(v, "Enter");
	const b2 = await second;
	expect(b2.text).toBe("지운 메시지");
	expect(b2.refs).toBeUndefined();

	await waitFor(v, `document.querySelectorAll("#timeline .ub a.sp-mn").length === 1 && document.querySelectorAll("#timeline .bm .md a.sp-mn").length === 1`);
	const badges = await q<{ ubHref: string; ubText: string; bmCount: number; bmHref: string; bmText: string; codeUnchanged: boolean }>(v, `
		const ubLink = document.querySelector("#timeline .ub a.sp-mn");
		const bmLinks = [...document.querySelectorAll("#timeline .bm .md a.sp-mn")];
		const codeEl = document.querySelector("#timeline .bm .md code");
		return {
			ubHref: ubLink ? ubLink.getAttribute("href") : "",
			ubText: ubLink ? ubLink.textContent : "",
			bmCount: bmLinks.length,
			bmHref: bmLinks[0] ? bmLinks[0].getAttribute("href") : "",
			bmText: bmLinks[0] ? bmLinks[0].textContent : "",
			codeUnchanged: !!codeEl && codeEl.textContent === "#신혼집 계산기" && !codeEl.querySelector("a.sp-mn"),
		};
	`);
	expect(badges).toEqual({
		ubHref: "#space/newlywed-home",
		ubText: "#신혼집 계산기",
		bmCount: 1,
		bmHref: "#space/newlywed-home",
		bmText: "#신혼집 계산기",
		codeUnchanged: true,
	});

	await v.evaluate(`loadChunk("spaces").then(() => { spEditWithAgent({ id: "tokyo-trip", title: "도쿄 여행" }); })`);
	await waitFor(v, `$("#text").value === "#도쿄 여행 "`);
	expect(await v.evaluate(`$("#text").value`)).not.toContain("[Space:");
	await v.evaluate(`(() => { const t = $("#text"); t.value += "숙소 추가"; t.dispatchEvent(new Event("input")); })()`);
	const third = nextSent();
	await key(v, "Enter");
	const b3 = await third;
	expect(b3.text).toBe("#도쿄 여행 숙소 추가");
	expect(b3.refs).toEqual([{ kind: "space", id: "tokyo-trip", label: "도쿄 여행" }]);

	await v.evaluate(`document.querySelector("#timeline .ub a.sp-mn").click()`);
	await waitFor(v, `current === "space" && SP.cur === "newlywed-home"`);
}, 30_000);

test("phone 390px: # space picker tap keeps focus and sends space ref", async () => {
	const v = await boot(390, 844);
	await type(v, "확인 #");
	await waitFor(v, `!$("#hints").hidden && document.querySelectorAll("#hints .sl-i").length === 3`);
	await shot(v, "space-phone-390x844.png");
	if (SHOTS) {
		await v.evaluate(`document.documentElement.dataset.theme = "light"`);
		await shot(v, "space-phone-390x844-light.png");
		await v.evaluate(`document.documentElement.dataset.theme = "dark"`);
	}
	await v.evaluate(`[...document.querySelectorAll("#hints .sl-i")].find(n => n.textContent.includes("도쿄 여행")).click()`);
	expect(await q<[string, boolean]>(v, `return [$("#text").value, document.activeElement === $("#text")];`)).toEqual(["확인 #도쿄 여행 ", true]);
	const got = nextSent();
	await key(v, "Enter");
	expect((await got).refs).toEqual([{ kind: "space", id: "tokyo-trip", label: "도쿄 여행" }]);
}, 30_000);
