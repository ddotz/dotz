import { afterAll, describe, expect, test } from "bun:test";
import { ev, fakeHub, idleState, json, run, waitFor } from "./test-web.ts";

const NOW = Date.now();
const CAN = { send: true, revise: true, edit: true, drop: true, restore: false };

const hub = fakeHub({
	state: () => idleState({ lanes: [{ name: "가나", status: "working", live: true, session: "가나" }] }),
	api: (_req, url) => {
		const p = url.pathname;
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		if (p === "/api/reply/queue") return json({ items: [], counts: { waiting: 0, failed: 0, unsure: 0, sending: 0, sentToday: 0 }, triageMin: 1, undoSec: 10 });
		if (p === "/api/spaces/proactive") return json({ promotion: null, followups: [] });
		if (p === "/api/history") return json({ target: url.searchParams.get("target") ?? "main", events: [{ ts: new Date(NOW).toISOString(), kind: "out", source: "orchestrator", target: url.searchParams.get("target") ?? "main", text: "답변" }] });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations" || p === "/api/monitors") return json({ items: [] });
		if (p === "/api/apps") return json({ items: [], errors: [] });
		return undefined;
	},
});

afterAll(() => hub.stop());

const openView = async (width: number, height: number, hash = "/") => {
	const v = await hub.view({ width, height }, hash);
	await waitFor(v, `typeof hubRepaint === "function" && typeof fileItem === "function" && !!document.querySelector("#nav .ni")`);
	return v;
};

describe("layout audit regressions", () => {
	test("P0-1: html file chip keeps download and space buttons separated in chat and ans-files", async () => {
		const v = await openView(375, 812, "/#chat");
		await waitFor(v, `!document.querySelector("#v-chat").hidden`);
		const m = await ev<{
			chat: { dlPos: string; dlRightIn: boolean; noBtnOverlap: boolean; noMetaOverlap: boolean };
			ans: { dlPos: string; dlRightIn: boolean; noBtnOverlap: boolean; noMetaOverlap: boolean; dlCentered: boolean; spCentered: boolean };
		}>(v, `(() => {
			const host = document.createElement("div");
			host.style.cssText = "width:340px;position:fixed;top:0;left:0;z-index:9999;background:var(--bg);padding:8px;";
			const f = { path: "/tmp/quarterly-report-summary.html", name: "quarterly-report-summary.html", size: 24576 };
			const chatWrap = document.createElement("div");
			chatWrap.className = "mfiles";
			chatWrap.append(fileItem(f));
			const ansWrap = document.createElement("div");
			ansWrap.className = "bm";
			const ansCard = document.createElement("div");
			ansCard.className = "ans-card mfiles ans-files";
			ansCard.append(fileItem(f));
			ansWrap.append(ansCard);
			host.append(chatWrap, ansWrap);
			document.body.append(host);
			const measure = (root) => {
				const box = root.querySelector(".fbox").getBoundingClientRect();
				const dl = root.querySelector(".fdl");
				const sp = root.querySelector(".fspace");
				const meta = root.querySelector(".fi-m");
				const dlR = dl.getBoundingClientRect();
				const spR = sp.getBoundingClientRect();
				const mR = meta.getBoundingClientRect();
				const boxMid = (box.top + box.bottom) / 2;
				return {
					dlPos: getComputedStyle(dl).position,
					dlRightIn: dlR.right <= box.right + 1 && dlR.left > box.left + box.width / 2,
					noBtnOverlap: spR.right <= dlR.left + 0.5,
					noMetaOverlap: mR.right <= spR.left + 0.5,
					dlCentered: Math.abs((dlR.top + dlR.bottom) / 2 - boxMid) <= 2,
					spCentered: Math.abs((spR.top + spR.bottom) / 2 - boxMid) <= 2,
				};
			};
			const out = { chat: measure(chatWrap), ans: measure(ansCard) };
			host.remove();
			return out;
		})()`);
		expect(m.chat.dlPos).toBe("absolute");
		expect(m.chat.dlRightIn).toBe(true);
		expect(m.chat.noBtnOverlap).toBe(true);
		expect(m.chat.noMetaOverlap).toBe(true);
		expect(m.ans.dlPos).toBe("absolute");
		expect(m.ans.dlRightIn).toBe(true);
		expect(m.ans.noBtnOverlap).toBe(true);
		expect(m.ans.noMetaOverlap).toBe(true);
		expect(m.ans.dlCentered).toBe(true);
		expect(m.ans.spCentered).toBe(true);
	});

	test("P0-2: mobile deck viewer header beats canvas specificity at <= 760px", async () => {
		const v = await openView(375, 812, "/#chat");
		await waitFor(v, `!document.querySelector("#v-chat").hidden`);
		await v.evaluate(`loadChunk("visual").then(() => 0)`);
		const res = await ev<{ gap: string; hbW: number; revBelow: boolean; headW: number }>(v, `(() => {
			const vc = document.querySelector("#v-chat");
			const pane = document.querySelector("#canvas");
			const prevCls = vc.className;
			const prevHidden = pane.hidden;
			const prevHtml = pane.innerHTML;
			vc.classList.add("canvas-open");
			pane.hidden = false;
			pane.innerHTML = '<header class="apps-hd dk-hd">'
				+ '<button class="ib" type="button">B</button>'
				+ '<span class="cv-av app-av"></span>'
				+ '<div class="apps-hb"><h2 class="apps-n">2026 Q4 전략 발표 자료</h2><p class="apps-p">1 / 12</p></div>'
				+ '<button class="btn tonal sm dk-revise" type="button">슬라이드 수정</button>'
				+ '<button class="ib" type="button">1</button><button class="ib" type="button">2</button>'
				+ '<button class="ib" type="button">3</button><button class="ib" type="button">4</button>'
				+ '<button class="ib" type="button">5</button><button class="ib" type="button">6</button>'
				+ '</header>';
			const hd = pane.querySelector(".dk-hd");
			const hb = hd.querySelector(".apps-hb");
			const rev = hd.querySelector(".dk-revise");
			const out = {
				gap: getComputedStyle(hd).columnGap,
				hbW: hb.getBoundingClientRect().width,
				revBelow: rev.getBoundingClientRect().top >= hb.getBoundingClientRect().bottom - 1,
				headW: hd.getBoundingClientRect().width,
			};
			pane.innerHTML = prevHtml;
			pane.hidden = prevHidden;
			vc.className = prevCls;
			return out;
		})()`);
		expect(res.gap).toBe("4px");
		expect(res.hbW).toBeGreaterThan(res.headW * 0.7);
		expect(res.revBelow).toBe(true);
	});

	test("P0-3 & P1-5: home hub inline edit footer and detail header wrap cleanly on mobile and desktop", async () => {
		const v = await openView(375, 812, "/#home");
		await run(v, `go("home")`);
		await waitFor(v, `RA.loaded && NT.loaded && !!document.querySelector("#home-hub")`);
		const measureFoot = async (withRevise: boolean) => {
			await run(v, `(() => {
				RA.items = [{
					item: "mail:EDIT1", ref: "EDIT1", kind: "mail", app: "mail", label: "메일", conv: "mail:t1", at: ${NOW},
					can: ${JSON.stringify({ ...CAN, revise: withRevise })},
					draft: { state: "pending", toLabel: "받는이", to: "kim@example.com", subject: "긴 제목 확인 요청", text: "답장 초안입니다." },
					original: { who: "김팀장", text: "확인 부탁드립니다." },
				}];
				HUB.filter = "all"; HUB.selectedId = ""; HUB.editingId = "";
				hubRepaint(true);
			})()`);
			await waitFor(v, `!!document.querySelector("#home-hub .hub-btn-edit")`);
			await run(v, `document.querySelector("#home-hub .hub-btn-edit").click()`);
			await waitFor(v, `!!document.querySelector("#home-hub .hub-foot-edit")`);
			return ev<{
				footW: number;
				cancel: { x: number; y: number; w: number; r: number; b: number };
				save: { x: number; y: number; w: number; r: number; b: number };
				send: { x: number; y: number; w: number; r: number; b: number };
				revise: { x: number; y: number; w: number; r: number; b: number } | null;
				quietDisplay: string;
				headWrap: string;
				headTopWrap: string;
				badgeMinW: string;
				headTopOverflow: boolean;
			}>(v, `(() => {
				const r = el => { const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, r: b.right, b: b.bottom }; };
				const foot = document.querySelector("#home-hub .hub-foot-edit");
				const quiet = foot.querySelector(".hub-foot-quiet");
				const cancel = foot.querySelector(".hub-btn-cancel");
				const save = foot.querySelector(".hub-btn-save");
				const send = foot.querySelector(".hub-btn-send-edit");
				const revise = foot.querySelector(".hub-btn-revise");
				const head = document.querySelector("#home-hub .hub-head");
				const headTop = document.querySelector("#home-hub .hub-head-top");
				const badge = document.querySelector("#home-hub .hub-badge");
				return {
					footW: foot.getBoundingClientRect().width,
					cancel: r(cancel),
					save: r(save),
					send: r(send),
					revise: revise ? r(revise) : null,
					quietDisplay: getComputedStyle(quiet).display,
					headWrap: getComputedStyle(head).flexWrap,
					headTopWrap: getComputedStyle(headTop).flexWrap,
					badgeMinW: getComputedStyle(badge).minWidth,
					headTopOverflow: headTop.scrollWidth > headTop.clientWidth + 1,
				};
			})()`);
		};

		const mobWith = await measureFoot(true);
		expect(mobWith.quietDisplay).toBe("contents");
		expect(Math.abs(mobWith.cancel.y - mobWith.save.y)).toBeLessThanOrEqual(2);
		expect(Math.abs(mobWith.cancel.w - mobWith.save.w)).toBeLessThanOrEqual(2);
		expect(mobWith.cancel.r).toBeLessThan(mobWith.save.x);
		expect(mobWith.send.y).toBeGreaterThanOrEqual(mobWith.cancel.b - 1);
		expect(Math.abs(mobWith.send.w - mobWith.footW)).toBeLessThanOrEqual(2);
		expect(mobWith.revise).not.toBeNull();
		expect(mobWith.revise!.y).toBeGreaterThanOrEqual(mobWith.send.b - 1);
		expect(Math.abs(mobWith.revise!.w - mobWith.footW)).toBeLessThanOrEqual(2);
		expect(mobWith.headWrap).toBe("wrap");
		expect(mobWith.headTopWrap).toBe("wrap");
		expect(mobWith.badgeMinW).toBe("0px");
		expect(mobWith.headTopOverflow).toBe(false);

		const mobWithout = await measureFoot(false);
		expect(Math.abs(mobWithout.cancel.y - mobWithout.save.y)).toBeLessThanOrEqual(2);
		expect(Math.abs(mobWithout.cancel.w - mobWithout.save.w)).toBeLessThanOrEqual(2);
		expect(mobWithout.send.y).toBeGreaterThanOrEqual(mobWithout.cancel.b - 1);
		expect(Math.abs(mobWithout.send.w - mobWithout.footW)).toBeLessThanOrEqual(2);
		expect(mobWithout.revise).toBeNull();

		await v.resize?.(1280, 800);
		const desk = await measureFoot(true);
		expect(desk.quietDisplay).toBe("flex");
		expect(Math.abs(desk.cancel.y - desk.revise!.y)).toBeLessThanOrEqual(2);
		expect(Math.abs(desk.cancel.y - desk.save.y)).toBeLessThanOrEqual(2);
		expect(Math.abs(desk.cancel.y - desk.send.y)).toBeLessThanOrEqual(2);
		expect(desk.revise!.x).toBeGreaterThan(desk.cancel.r - 1);
		expect(desk.save.x).toBeGreaterThan(desk.revise!.r - 1);
		expect(desk.send.x).toBeGreaterThan(desk.save.r - 1);
	});

	test("P1-1 & P1-2: mobile mention picker truncates long space names and crv-has spaces promo/ctx margins", async () => {
		const v = await openView(375, 812, "/#chat");
		await waitFor(v, `!document.querySelector("#v-chat").hidden`);
		const res = await ev<{
			hintInsetL: number;
			hintInsetR: number;
			hintMaxH: string;
			longOverflow: boolean;
			longCShare: number;
			longDW: number;
			shortDW: number;
			promoML: string;
			promoMR: string;
			promoMT: string;
			ctxML: string;
			ctxMR: string;
			ctxMT: string;
		}>(v, `(() => {
			const vc = document.querySelector("#v-chat");
			const cmp = document.querySelector("#composer");
			const hints = document.querySelector("#hints");
			const promo = document.querySelector("#sp-promo");
			const ctx = document.querySelector("#sp-ctx-pill");
			const prevVvh = document.documentElement.style.getPropertyValue("--vvh");
			document.documentElement.style.setProperty("--vvh", "400px");
			vc.classList.remove("cv-listing");
			vc.classList.add("crv-has");
			hints.hidden = false;
			hints.innerHTML = '<div class="sl-list">'
				+ '<button class="sl-i" id="t-long" type="button"><span class="c">#신혼집 매수·네고 및 대출 조건 비교 플레이북 아주 긴 이름 테스트</span><span class="d">트래커 · home-buy</span></button>'
				+ '<button class="sl-i" id="t-short" type="button"><span class="c">/help</span><span class="d">도움말을 보여줍니다</span></button>'
				+ '</div>';
			promo.hidden = false;
			promo.textContent = "스페이스 제안";
			ctx.hidden = false;
			ctx.textContent = "현재 스페이스";
			const cmpR = cmp.getBoundingClientRect();
			const hintR = hints.getBoundingClientRect();
			const longRow = hints.querySelector("#t-long");
			const longC = longRow.querySelector(".c").getBoundingClientRect();
			const longD = longRow.querySelector(".d").getBoundingClientRect();
			const shortD = hints.querySelector("#t-short .d").getBoundingClientRect();
			const ps = getComputedStyle(promo);
			const cs = getComputedStyle(ctx);
			const out = {
				hintInsetL: Math.round(hintR.left - cmpR.left),
				hintInsetR: Math.round(cmpR.right - hintR.right),
				hintMaxH: getComputedStyle(hints).maxHeight,
				longOverflow: longRow.scrollWidth > longRow.clientWidth + 1,
				longCShare: longC.width / longRow.getBoundingClientRect().width,
				longDW: longD.width,
				shortDW: shortD.width,
				promoML: ps.marginLeft,
				promoMR: ps.marginRight,
				promoMT: ps.marginTop,
				ctxML: cs.marginLeft,
				ctxMR: cs.marginRight,
				ctxMT: cs.marginTop,
			};
			hints.hidden = true; hints.innerHTML = "";
			promo.hidden = true; promo.textContent = "";
			ctx.hidden = true; ctx.textContent = "";
			vc.classList.remove("crv-has");
			if (prevVvh) document.documentElement.style.setProperty("--vvh", prevVvh);
			else document.documentElement.style.removeProperty("--vvh");
			return out;
		})()`);
		expect(res.hintInsetL).toBe(8);
		expect(res.hintInsetR).toBe(8);
		expect(res.hintMaxH).toBe("180px");
		expect(res.longOverflow).toBe(false);
		expect(res.longCShare).toBeLessThanOrEqual(0.7);
		expect(res.longDW).toBeGreaterThanOrEqual(40);
		expect(res.shortDW).toBeGreaterThanOrEqual(80);
		expect(res.promoML).toBe("12px");
		expect(res.promoMR).toBe("12px");
		expect(res.promoMT).toBe("8px");
		expect(res.ctxML).toBe("12px");
		expect(res.ctxMR).toBe("12px");
		expect(res.ctxMT).toBe("8px");
	});

	test("P1-3: split-pane mirror composer strips #sp-promo and #sp-ctx-pill", async () => {
		const v = await openView(1280, 800, "/#chat");
		await waitFor(v, `target === "main" && CV.placed`);
		await run(v, `(() => {
			const promo = document.querySelector("#sp-promo");
			const ctx = document.querySelector("#sp-ctx-pill");
			promo.hidden = false; promo.textContent = "스페이스 제안";
			ctx.hidden = false; ctx.textContent = "스페이스 컨텍스트";
			paneSplit("lane:가나", "chat", "right");
		})()`);
		await waitFor(v, `document.querySelectorAll("#split .pane").length === 2`);
		const counts = await ev<{ mirrorPromo: number; mirrorCtx: number }>(v, `(() => {
			const mir = document.querySelector("#split .pane:not(.on) .composer");
			return {
				mirrorPromo: mir ? mir.querySelectorAll(".sp-promo").length : -1,
				mirrorCtx: mir ? mir.querySelectorAll(".sp-ctx").length : -1,
			};
		})()`);
		expect(counts.mirrorPromo).toBe(0);
		expect(counts.mirrorCtx).toBe(0);
	});

	test("P1-4 & P1-6: network cards, space share rows wrap without clipping and role chips align cleanly", async () => {
		const v = await openView(375, 812, "/");
		await v.evaluate(`Promise.all([loadChunk("network"), loadChunk("spaces")]).then(() => 0)`);
		const res = await ev<{
			linkOverflow: boolean;
			invOverflow: boolean;
			crowOverflow: boolean;
			polOverflow: boolean;
			safetyWrap: string;
			spShareOverflow: boolean;
			rolesPadTop: string;
			rolesPadBottom: string;
			rolesAlignDiff: number;
			rolesHeightDiff: number;
		}>(v, `(() => {
			const host = document.createElement("div");
			host.style.cssText = "width:320px;position:fixed;top:0;left:0;z-index:9999;background:var(--bg);padding:8px;";
			const longName = "VeryLongUnbrokenWorkspaceOrContactDisplayNameForOverflowCheck2026";
			host.innerHTML = ''
				+ '<div class="col net-link-card" id="t-link"><div class="row net-link-head"><span class="net-av">A</span><div class="tx"><div class="heads"><div class="hd net-link-name">' + longName + '</div><span class="tag pri">스페이스</span><span class="tag">편집 가능</span></div></div></div></div>'
				+ '<div class="col net-inv-card" id="t-inv"><div class="row net-inv-head"><span class="net-av">A</span><div class="net-inv-head-tx"><div class="heads"><div class="net-inv-title">' + longName + '</div><span class="tag pri">편집 가능</span></div></div></div></div>'
				+ '<div class="li net-crow" id="t-crow"><span class="tx"><div class="heads"><span class="hd">' + longName + '</span><span class="tag pri">연결됨</span></div></span></div>'
				+ '<div class="li net-pol-sp-row" id="t-pol"><span class="tx"><div class="heads"><span class="hd">' + longName + '</span><span class="tag pri">편집 가능</span></div></span></div>'
				+ '<div class="net-safety-box" id="t-safe"><div class="row"><button class="btn pri sm">연결</button><button class="btn tonal sm">동기화</button><button class="btn text sm">해제</button></div></div>'
				+ '<div class="li sp-sh-row" id="t-spsh"><span class="tx"><div class="heads"><span class="hd">' + longName + '</span><span class="tag pri">편집 가능</span></div></span></div>'
				+ '<div class="row sp-sh-inv-bar" id="t-bar"><div class="chips sp-sh-inv-roles"><button class="chip on" type="button">편집</button><button class="chip" type="button">보기</button></div><button class="btn pri sm" id="t-invbtn" type="button">초대</button></div>';
			document.body.append(host);
			const over = id => { const e = host.querySelector(id); return e.scrollWidth > e.clientWidth + 1; };
			const roles = host.querySelector(".sp-sh-inv-roles");
			const btn = host.querySelector("#t-invbtn");
			const rR = roles.getBoundingClientRect();
			const bR = btn.getBoundingClientRect();
			const rs = getComputedStyle(roles);
			const out = {
				linkOverflow: over("#t-link"),
				invOverflow: over("#t-inv"),
				crowOverflow: over("#t-crow"),
				polOverflow: over("#t-pol"),
				safetyWrap: getComputedStyle(host.querySelector("#t-safe > .row")).flexWrap,
				spShareOverflow: over("#t-spsh"),
				rolesPadTop: rs.paddingTop,
				rolesPadBottom: rs.paddingBottom,
				rolesAlignDiff: Math.abs((rR.top + rR.bottom) / 2 - (bR.top + bR.bottom) / 2),
				rolesHeightDiff: Math.abs(rR.height - bR.height),
			};
			host.remove();
			return out;
		})()`);
		expect(res.linkOverflow).toBe(false);
		expect(res.invOverflow).toBe(false);
		expect(res.crowOverflow).toBe(false);
		expect(res.polOverflow).toBe(false);
		expect(res.safetyWrap).toBe("wrap");
		expect(res.spShareOverflow).toBe(false);
		expect(res.rolesPadBottom).toBe(res.rolesPadTop);
		expect(res.rolesAlignDiff).toBeLessThanOrEqual(2);
		expect(res.rolesHeightDiff).toBeLessThanOrEqual(2);
	});
});
