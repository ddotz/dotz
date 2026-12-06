import { afterAll, expect, test } from "bun:test";
import { ev, fakeHub, json, on, run } from "./test-web.ts";

// Stitch v2 desktop shell: top breadcrumb bar holds #brand (logo + gateway name + chevron) which opens the gateway dropdown popover,
// a 56px slim left icon rail holds the four tabs (with 6px dot badges) and a 28x28 circular SVG weekly quota ring at its foot.
let peers: object[] = [];
const hub = fakeHub({ api: (_req, url) => (url.pathname === "/api/peers" ? json(peers) : undefined) });
const v = await hub.view({ width: 1280, height: 800 });
const { waitFor } = on(v);
afterAll(() => hub.stop());
const self = { name: "맥미니", url: "http://a.test", self: true, online: true };
const other = { name: "맥북", url: "http://b.test", self: false, online: true };
const load = async (list: object[], ready: string) => {
	peers = list;
	await v.navigate(`${hub.origin}/`);
	await run(v, "localStorage.removeItem('dotz-peers'); prLoad()");
	await waitFor(ready);
};
const brand = () => ev<{ width: number; chev: boolean; rows: number; dot: boolean; nameRight: number; chevLeft: number; inBar: boolean }>(v, `(() => {
	const b = document.querySelector("#brand"), c = document.querySelector("#brand-c"), n = document.querySelector("#brand-name");
	return { width: b.scrollWidth, chev: !!c.offsetParent, rows: document.querySelectorAll("#gwpick").length, dot: getComputedStyle(c, "::after").content !== "none", nameRight: n.getBoundingClientRect().right, chevLeft: c.getBoundingClientRect().left, inBar: !!b.closest("#appbar") };
})()`);

test("one computer: desktop top-left brand shows chevron and opens the gateway dropdown", async () => {
	await load([self], "PR.list.length === 1");
	const b = await brand();
	expect(b.rows).toBe(0);
	expect(b.inBar).toBe(true);
	expect(b.chev).toBe(true);
	await run(v, `document.querySelector("#brand").click()`);
	await waitFor("PR.node");
	const rows = await ev<string[]>(v, `[...PR.node.querySelectorAll(".pr-row:not(.pr-manage)")].map(r => r.textContent)`);
	expect(rows.length).toBe(1);
	expect(rows[0]).toContain("맥미니");
	await run(v, `prClose(false)`);
});

test("several computers: the row opens the list under it with the current one marked, and a dot follows the other computer's unread", async () => {
	await load([self, other, { ...other, name: "서버", url: "http://c.test", online: false }], "PR.list.length === 3");
	const b = await brand();
	expect(b.chev).toBe(true);
	expect(b.dot).toBe(false);
	expect(b.chevLeft - b.nameRight).toBeLessThanOrEqual(12);
	await run(v, `document.querySelector("#brand").click()`);
	await waitFor("PR.node");
	const menu = await ev<{ anchored: boolean; current: string; rows: string[]; below: boolean }>(v, `(() => {
		const sheet = PR.node.firstElementChild;
		return { anchored: PR.node.classList.contains("anch"), current: PR.node.querySelector('.pr-row[aria-current="true"]').textContent, rows: [...PR.node.querySelectorAll(".pr-row:not(.pr-manage)")].map(r => r.textContent), below: parseFloat(sheet.style.top) >= document.querySelector("#brand").getBoundingClientRect().bottom };
	})()`);
	expect(menu.anchored).toBe(true);
	expect(menu.below).toBe(true);
	expect(menu.current).toContain("맥미니");
	expect(menu.rows.some(r => r.includes("서버") && r.includes("연결 안 됨"))).toBe(true);
	await run(v, `prClose(false); PR.list.find(p => p.name === "맥북").unread = 2; prPaint()`);
	expect((await brand()).dot).toBe(true);
	await run(v, `PR.list.find(p => p.name === "맥북").unread = 0; prPaint()`);
	expect((await brand()).dot).toBe(false);
});

test("desktop left rail stays 56px slim with icon tabs, readable aria-labels, and 6px dot badges", async () => {
	await load([self, other], "PR.list.length === 2");
	const rail = await ev<{ side: number; barH: number; label: string | null; textW: number; overflow: boolean }>(v, `(() => ({
		side: document.querySelector(".side").offsetWidth,
		barH: document.querySelector("#appbar").offsetHeight,
		label: document.querySelector('.ni[data-view="monitoring"]').getAttribute("aria-label"),
		textW: document.querySelector('.ni[data-view="monitoring"] .nl').offsetWidth,
		overflow: document.documentElement.scrollWidth > innerWidth }))()`);
	expect(rail).toEqual({ side: 56, barH: 48, label: "연동", textW: 0, overflow: false });
	await run(v, `ts(MAIN).unread = 3; paintAttn()`);
	const dot = await ev<{ text: string; w: number; label: string | null }>(v, `(() => {
		const b = document.querySelector("#nav-att"), s = getComputedStyle(b);
		return { text: s.fontSize, w: b.offsetWidth, label: b.parentElement.getAttribute("aria-label") };
	})()`);
	expect(dot).toEqual({ text: "0px", w: 6, label: "채팅, 읽지 않은 대화 1개" });
	await run(v, `ts(MAIN).unread = 0; paintAttn()`);
	expect(await ev(v, `document.querySelector("#nav-att").getBoundingClientRect().width`)).toBe(0);
});

test("the slim rail usage footer is a 28px circular SVG ring with live value, warning color, and click to 사용량", async () => {
	const quota = (remaining: number) => `noteQuota({ providers: [{ provider: "anthropic", limits: [{ id: "7d", window: "7d", label: "7d", limit: 100, remaining: ${remaining} }] }] })`;
	const row = () => ev<{ shown: string; n: string; p: string; color: string; title: string; label: string | null; h: number; hasSvg: boolean }>(v, `(() => {
		const s = document.querySelector("#sf-usage"), r = s.querySelector(".sf-ring"), c = getComputedStyle(r);
		return { shown: c.display, n: r.querySelector(".sf-ring-n").textContent, p: r.style.getPropertyValue("--p"), color: c.color, title: s.title, label: s.getAttribute("aria-label"), h: Math.round(r.getBoundingClientRect().height), hasSvg: !!r.querySelector("svg circle.sf-ring-arc") };
	})()`);
	await run(v, quota(24));
	const warn = await row();
	expect(warn).toMatchObject({ shown: "grid", n: "24", p: "24", title: "사용량 · 7일 24% 남음", label: "사용량 · 7일 24% 남음", h: 28, hasSvg: true });
	await run(v, quota(80));
	await waitFor(`document.querySelector("#sf-usage .sf-ring-n").textContent === "80"`);
	const calm = await row();
	expect(calm.n).toBe("80");
	expect(calm.color).not.toBe(warn.color);
	await run(v, `document.querySelector("#sf-usage").click()`);
	await waitFor(`current === "usage"`);
	await run(v, `go("home")`);
});
