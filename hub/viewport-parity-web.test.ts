import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readScreens } from "./screens-read.ts";
import { ev, fakeHub, idleState, json, on, type View } from "./test-web.ts";

const ALL_SCREENS = readScreens(readFileSync(join(import.meta.dir, "..", "web", "js", "03-screens.js"), "utf8")) ?? [];
const VIEWPORTS: [name: string, width: number, height: number][] = [
	["mobile", 390, 844],
	["desktop", 1280, 800],
];
const TS = "2026-11-05T01:00:00.000Z";
const KOREAN_LONG = "규칙과 한도에 따라 계정을 고르고, 쓰던 계정이 막히면 다음 단계로 넘어가요.";

const hub = fakeHub({
	state: idleState({
		lanes: [{ name: "demo", status: "working", goal: "작업 확인" }],
		notices_unread: 2,
	}),
	api: (req, url) => {
		if (url.pathname.startsWith("/vendor/")) return new Response(Bun.file(join(import.meta.dir, "..", "web", url.pathname)));
		if (url.pathname === "/api/conversations") {
			return json({ items: [{ target: "main", title: "dotz", kind: "main", preview: "안녕하세요", updated: TS }] });
		}
		if (url.pathname === "/api/history") {
			return json({
				target: url.searchParams.get("target") ?? "main",
				events: [{
					ts: TS,
					kind: "out",
					source: "orchestrator",
					target: "web",
					text: `정리했어요.\n\n\`\`\`js\nconst note = "${KOREAN_LONG}";\n\`\`\`\n\n인라인 \`${KOREAN_LONG}\` 확인 끝.`,
				}],
			});
		}
		if (url.pathname === "/api/activity") return json({ items: [], more: false, history: false });
		if (url.pathname === "/api/notices") {
			return json({ unread: 1, items: [{ id: "n1", kind: "worklog", title: "작업내역", text: "테스트 완료", at: TS, ts: TS }] });
		}
		if (url.pathname === "/api/projects" || url.pathname === "/api/custom") {
			return json({ projects: [{ key: "demo-proj", recordKey: "demo-proj", name: "데모 프로젝트", lanes: [] }] });
		}
		if (url.pathname === "/api/custom/project") {
			return json({ record: { title: "데모 프로젝트", note: KOREAN_LONG }, lanes: [], monitors: [], schedules: [] });
		}
		if (url.pathname === "/api/update") {
			return json({
				running: { commit: { short: "abc1234" }, version: "1.0.0" },
				disk: { commit: { short: "abc1234" }, version: "1.0.0" },
				settings: { auto_check: true, auto_apply: false },
				busy: [],
			});
		}
		if (url.pathname === "/api/pty/stream") {
			const enc = new TextEncoder();
			const payload = `event: reset\ndata: ${JSON.stringify({ alive: true, data: `$ echo ${KOREAN_LONG}\r\n${KOREAN_LONG}\r\n` })}\n\n`;
			let closed = false;
			const stream = new ReadableStream<Uint8Array>({
				start(c) {
					c.enqueue(enc.encode(payload));
					req.signal.addEventListener("abort", () => {
						if (closed) return;
						closed = true;
						c.close();
					}, { once: true });
				},
				cancel() {
					closed = true;
				},
			});
			return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
		}
		if (url.pathname === "/api/pty/resize" || url.pathname === "/api/pty/input") return json({ ok: true });
	},
});

const view: View = await hub.view({ width: 390, height: 844 }, "/");
afterAll(() => hub.stop());
const { waitFor, run } = on(view);
const painted = () => view.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))).then(() => 0)`);

await waitFor(`typeof go === "function" && typeof SCREENS === "object" && !!document.querySelector("#nav .ni")`);

type ScreenCheck = {
	screen: string;
	docOverflow: number;
	viewsOverflow: number;
	appbarOverflow: number;
	containerOverflow: number;
	appbarOk: boolean;
	titleOk: boolean;
	navOrBackOk: boolean;
	composerOk: boolean;
	polluted: string[];
};

async function measureScreen(screen: string, width: number, target?: string, chunk?: string): Promise<ScreenCheck> {
	const expectedView = screen === "activity" ? "chat" : screen === "projects" && width >= 1100 ? "project" : screen;
	await run(`go(${JSON.stringify(screen)}${target !== undefined ? `, ${JSON.stringify(target)}` : ""})`);
	if (chunk) await waitFor(`APP_CHUNKS_READY.has(${JSON.stringify(chunk)})`);
	await waitFor(`current === ${JSON.stringify(expectedView)} && !document.querySelector(${JSON.stringify(`#v-${expectedView}`)}).hidden`);
	await painted();
	return ev<ScreenCheck>(view, `(() => {
		const id = ${JSON.stringify(expectedView)};
		const v = document.querySelector("#v-" + id);
		const viewsEl = document.querySelector("#views");
		const appbar = document.querySelector("#appbar");
		const title = document.querySelector("#title");
		const nav = document.querySelector("#nav");
		const back = document.querySelector("#back");
		const vis = e => { if (!e || e.hidden) return false; const r = e.getBoundingClientRect(), s = getComputedStyle(e); return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= window.innerWidth + 1; };
		const ov = e => (e ? Math.max(0, e.scrollWidth - e.clientWidth) : 0);
		const docOverflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
		const viewsOverflow = ov(viewsEl);
		const appbarOverflow = ov(appbar);
		const visibleViews = [...document.querySelectorAll("#views > .view")].filter(n => !n.hidden);
		const inChatConv = id === "chat" && !v.classList.contains("cv-listing");
		const containerOverflow = inChatConv
			? Math.max(ov(document.querySelector("#timeline")), ov(document.querySelector("#composer")))
			: (visibleViews.length ? Math.max(...visibleViews.map(ov)) : 999);
		const composerOk = !inChatConv || (vis(document.querySelector("#composer")) && vis(document.querySelector("#composer textarea")));
		const polluted = [];
		for (const sel of [".xterm .wph", ".sh-term .wph", "style .wph", "pre .wph", "code .wph"]) {
			if (document.querySelector(sel)) polluted.push(sel);
		}
		return {
			screen: id,
			docOverflow,
			viewsOverflow,
			appbarOverflow,
			containerOverflow,
			appbarOk: vis(appbar),
			titleOk: vis(title),
			navOrBackOk: vis(nav) || vis(back),
			composerOk,
			polluted,
		};
	})()`);
}

describe("dual-viewport parity (390x844 and 1280x800)", () => {
	test("03-screens.js screen list matches the live page", async () => {
		const liveViews = await ev<string[]>(view, `views`);
		expect(ALL_SCREENS.length).toBeGreaterThan(20);
		expect(liveViews).toEqual(ALL_SCREENS.map(s => s.id));
	});

	for (const [label, width, height] of VIEWPORTS) {
		test(`${label} (${width}x${height}): every screen in 03-screens.js has no horizontal overflow, visible chrome, and clean phrase-wrap`, async () => {
			await view.resize(width, height);
			await painted();
			const problems: string[] = [];
			for (const row of ALL_SCREENS) {
				const tgt = row.id === "project" ? "demo-proj" : row.id === "chat" ? "main" : undefined;
				const res = await measureScreen(row.id, width, tgt, row.chunk);
				if (res.docOverflow > 1) problems.push(`${row.id}: docOverflow=${res.docOverflow}`);
				if (res.viewsOverflow > 1) problems.push(`${row.id}: viewsOverflow=${res.viewsOverflow}`);
				if (res.appbarOverflow > 1) problems.push(`${row.id}: appbarOverflow=${res.appbarOverflow}`);
				if (res.containerOverflow > 1) problems.push(`${row.id}: containerOverflow=${res.containerOverflow}`);
				if (!res.appbarOk) problems.push(`${row.id}: appbar not visible`);
				if (!res.titleOk) problems.push(`${row.id}: title not visible`);
				if (!res.navOrBackOk) problems.push(`${row.id}: neither nav nor back visible`);
				if (!res.composerOk) problems.push(`${row.id}: chat composer not visible`);
				if (res.polluted.length) problems.push(`${row.id}: phrase-wrap polluted ${res.polluted.join(",")}`);
			}
			if (width < 1100) {
				const listRes = await measureScreen("chat", width, "list");
				if (listRes.docOverflow > 1) problems.push(`chat/list: docOverflow=${listRes.docOverflow}`);
				if (listRes.viewsOverflow > 1) problems.push(`chat/list: viewsOverflow=${listRes.viewsOverflow}`);
				if (listRes.containerOverflow > 1) problems.push(`chat/list: containerOverflow=${listRes.containerOverflow}`);
				if (!listRes.appbarOk || !listRes.titleOk) problems.push("chat/list: header not visible");
			}
			expect(problems).toEqual([]);
		});
	}

	test("terminal sheet (.sh-term / xterm) fits without overflow and stays untouched by 01-phrase-wrap.js on both viewports", async () => {
		await run(`go("chat", "main")`);
		await waitFor(`current === "chat"`);
		await run(`openShell()`);
		await waitFor(`!!document.querySelector("dialog.dlg.shell[open] .sh-term .xterm-rows") && SH.alive`);

		try {
			for (const [label, width, height] of VIEWPORTS) {
				await view.resize(width, height);
				await painted();
				const res = await ev<{
					docOverflow: number;
					dlgOverflow: number;
					dlgRightOk: boolean;
					termW: number;
					termH: number;
					controlsOk: boolean;
					polluted: string[];
				}>(view, `(() => {
					const d = document.querySelector("dialog.dlg.shell[open]");
					const term = d.querySelector(".sh-term");
					const dr = d.getBoundingClientRect(), tr = term.getBoundingClientRect();
					const vis = s => { const e = d.querySelector(s); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right <= window.innerWidth + 1; };
					const polluted = [];
					for (const sel of [".sh-term .wph", ".xterm .wph", "style .wph", "pre .wph", "code .wph"]) {
						if (d.querySelector(sel)) polluted.push(sel);
					}
					return {
						docOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
						dlgOverflow: Math.max(0, d.scrollWidth - d.clientWidth),
						dlgRightOk: dr.left >= -1 && dr.right <= window.innerWidth + 1,
						termW: Math.round(tr.width),
						termH: Math.round(tr.height),
						controlsOk: vis(".fs-hd .dtitle") && vis(".fs-hd .fs-x") && vis(".sh-k-pw") && vis(".sh-more"),
						polluted,
					};
				})()`);
				expect(`${label}: docOverflow=${res.docOverflow}`).toBe(`${label}: docOverflow=0`);
				expect(`${label}: dlgOverflow=${res.dlgOverflow}`).toBe(`${label}: dlgOverflow=0`);
				expect(`${label}: dlgRightOk=${res.dlgRightOk}`).toBe(`${label}: dlgRightOk=true`);
				expect(res.termW).toBeGreaterThan(100);
				expect(res.termH).toBeGreaterThan(100);
				expect(`${label}: controlsOk=${res.controlsOk}`).toBe(`${label}: controlsOk=true`);
				expect(res.polluted).toEqual([]);
			}
		} finally {
			await run(`if (SH.dlg) SH.dlg.close(false)`);
			await waitFor(`!document.querySelector("dialog.dlg.shell[open]")`);
		}
	});

	test("dialog sheet wraps copy text while never polluting .xterm, style, pre, or code on both viewports", async () => {
		const styleCss = `/* ${KOREAN_LONG} */ .vp-probe-noop { color: inherit; }`;
		await run(`(() => {
			const wrap = el("div", { class: "vp-probe" });
			wrap.append(
				el("p", { class: "sup vp-copy", text: ${JSON.stringify(KOREAN_LONG)} }),
				el("style", { class: "vp-style", text: ${JSON.stringify(styleCss)} }),
				el("pre", { class: "vp-pre", text: ${JSON.stringify(KOREAN_LONG)} }),
				el("code", { class: "vp-code", text: ${JSON.stringify(KOREAN_LONG)} }),
				el("div", { class: "sh-term vp-term" }, el("div", { class: "xterm" }, el("span", { text: ${JSON.stringify(KOREAN_LONG)} }))),
			);
			window.__vpDlg = dialog({ title: "뷰포트 패리티 시트", body: wrap });
		})()`);
		await waitFor(`!!document.querySelector("dialog.dlg.fs-card[open] .vp-probe")`);

		try {
			for (const [label, width, height] of VIEWPORTS) {
				await view.resize(width, height);
				await painted();
				const res = await ev<{
					docOverflow: number;
					dlgOverflow: number;
					headerOk: boolean;
					copyWrapped: number;
					polluted: string[];
					styleIntact: boolean;
					preIntact: boolean;
					codeIntact: boolean;
				}>(view, `(() => {
					const d = document.querySelector("dialog.dlg.fs-card[open]");
					const vis = s => { const e = d.querySelector(s); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right <= window.innerWidth + 1; };
					const polluted = [];
					for (const sel of [".vp-term .wph", ".xterm .wph", ".vp-style .wph", ".vp-pre .wph", ".vp-code .wph"]) {
						if (d.querySelector(sel)) polluted.push(sel);
					}
					return {
						docOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
						dlgOverflow: Math.max(0, d.scrollWidth - d.clientWidth),
						headerOk: vis(".fs-hd .dtitle") && vis(".fs-hd .fs-x"),
						copyWrapped: d.querySelectorAll(".vp-copy .wph").length,
						polluted,
						styleIntact: d.querySelector(".vp-style").textContent === ${JSON.stringify(styleCss)},
						preIntact: d.querySelector(".vp-pre").textContent === ${JSON.stringify(KOREAN_LONG)},
						codeIntact: d.querySelector(".vp-code").textContent === ${JSON.stringify(KOREAN_LONG)},
					};
				})()`);
				expect(`${label}: docOverflow=${res.docOverflow}`).toBe(`${label}: docOverflow=0`);
				expect(`${label}: dlgOverflow=${res.dlgOverflow}`).toBe(`${label}: dlgOverflow=0`);
				expect(`${label}: headerOk=${res.headerOk}`).toBe(`${label}: headerOk=true`);
				expect(res.copyWrapped).toBeGreaterThan(0);
				expect(res.polluted).toEqual([]);
				expect(res.styleIntact).toBe(true);
				expect(res.preIntact).toBe(true);
				expect(res.codeIntact).toBe(true);
			}
		} finally {
			await run(`if (window.__vpDlg) { window.__vpDlg.close(false); delete window.__vpDlg; }`);
			await waitFor(`!document.querySelector("dialog.dlg.fs-card[open]")`);
		}
	});
});
