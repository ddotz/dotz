import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { ev, fakeHub, json, run, waitFor, type View } from "./test-web.ts";

// The mailbox of the mail app (web/js/30-mail-box.js) in a headless browser against a fake hub: Gmail-like rows (checkbox, star, bold unread),
// the six folders, the actions on one mail and on a selection (optimistic, reverted on ok:false, disabled with one line without the capability),
// the floating 메일 쓰기 sheet and the inline reply with attachment chips. Nothing is sent: the fake hub only records the draft posts.
// MAIL_UI_SHOTS=<dir> also writes the bar and scratch-compose screenshots there.
const SHOTS = process.env.MAIL_UI_SHOTS ?? "";
const CAN = ["read", "unread", "archive", "unarchive", "trash", "star", "unstar"];
const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

type Mail = { key: string; subject: string; from: string; to?: string; cc?: string; at: string; summary: string; read: boolean; archived?: boolean; starred?: boolean; dir?: "out"; can?: string[]; trashOriginal?: boolean; reply?: string; unreplied?: true; attachments?: unknown[] };
const fresh = (): Mail[] => [
	{ key: "fx-a", subject: "월간 점검 보고서 확인 요청", from: "Alex Sender <alex@example.com>", to: "me@example.com, Park <park@example.com>", cc: "Choi <choi@example.com>", at: ago(1), summary: "요약\n- 이번 달 점검이 끝났어요.\n- 금요일까지 결과 확인이 필요해요.", read: false, starred: true, can: CAN, reply: "needs", attachments: [{ name: "점검보고서.pdf", type: "application/pdf", size: 482113 }] },
	{ key: "fx-b", subject: "회의 일정 변경", from: "Kim <kim@example.com>", at: ago(3), summary: "목요일 회의를 금요일 오후로 옮기려고 해요. 가능한지 알려 달라고 해요.", read: false, can: CAN },
	{ key: "fx-c", subject: "견적서 보내드립니다", from: "Lee <lee@example.com>", at: ago(26), summary: "견적서를 첨부했어요. 검토 후 말씀해 주세요.", read: true, can: CAN, reply: "replied" },
	{ key: "fx-d", subject: "배송 안내", from: "Shop <shop@example.com>", at: ago(50), summary: "주문하신 상품이 출발했어요.", read: true, archived: true, can: CAN },
	{ key: "fx-e", subject: "Re: 견적서 보내드립니다", from: "me@example.com", to: "Lee <lee@example.com>", at: ago(25), summary: "확인했어요. 금요일까지 답드릴게요.", read: true, dir: "out", can: CAN },
	{ key: "fx-fail", subject: "처리가 안 되는 메일", from: "Oh <oh@example.com>", at: ago(5), summary: "서버가 거절하는 메일이에요.", read: false, can: CAN },
	{ key: "fx-acme", subject: "회사 메일", from: "Work <work@example.com>", at: ago(6), summary: "회사 메일함은 can이 비어 있어요.", read: false, can: [] },
	{ key: "fx-old", subject: "읽음 표시를 못 하는 메일함", from: "Old <old@example.com>", at: ago(7), summary: "이 메일함은 can 정보가 없어요.", read: true },
];
let mails: Mail[] = fresh();
let posts: { path: string; body: any }[] = [];
let composeFails = false;
let pageOf = 0;
let holdPages: Promise<void> | null = null;   // the later pages wait for it (a test looks at the screen with the first page only)
// The hub's contract for a paged answer (hub/conversations-page.ts): the first page carries the newest 5 owed mails older than it, and the later pages are the plain cursor walk, so an owed mail comes twice.
const owes = (m: Mail) => m.dir !== "out" && !m.archived && (m.reply === "draft" || m.unreplied === true);
const conversationAsks: string[] = [];
const delivered: string[] = [];   // the targets of every row the paged answers sent, in order

const card = (m: Mail) => ({ subject: m.subject, from: m.from, to: m.to, cc: m.cc, source: "acme", at: m.at, summary: m.summary, dir: m.dir, read: m.read, archived: !!m.archived, starred: !!m.starred, trashOriginal: m.trashOriginal, can: m.can, reply: m.reply, unreplied: m.unreplied, attachments: m.attachments });
const history = (m: Mail) => [{ kind: "mail", ts: m.at, conv: `mail:${m.key}`, target: `mail:${m.key}`, mail: m.key, subject: m.subject, from: m.from, to: m.to, cc: m.cc, dir: m.dir, source: "acme", html: false, attachments: m.attachments, text: `[mail] ${m.subject}\n\n${m.summary}\n\n원문\n안녕하세요.\n점검 결과를 보내 드립니다.\n확인 부탁드립니다.` }];
const APPLY: Record<string, (m: Mail) => void> = {
	read: m => { m.read = true; }, unread: m => { m.read = false; }, archive: m => { m.archived = true; }, unarchive: m => { m.archived = false; },
	star: m => { m.starred = true; }, unstar: m => { m.starred = false; }, trash: m => { mails = mails.filter(x => x !== m); },
};
let fyiFails = false;
let gate: { p: Promise<void>; open: () => void } | null = null;   // while set, the hub reads a mail action and answers only when the test opens it
const hub = fakeHub({
	api: async (req, url) => {
		const p = url.pathname;
		if (p === "/api/mail/fyi" && req.method === "POST") {
			const body = (await req.json()) as { keys: string[]; on: boolean }; posts.push({ path: p, body });
			if (gate) await gate.p;
			if (fyiFails) return json({ error: "표시하지 못했어요" }, 500);
			for (const m of mails) if (body.keys.includes(m.key)) m.reply = body.on ? "fyi" : "needs";
			return json({ ok: true, results: body.keys.map(key => ({ key, ok: true })) });
		}
		if (p === "/api/notices") return json({ items: [], unread: 0 });
		if (p === "/api/integrations") return json({ items: [{ key: "mail", label: "메일", icon: "mail", kind: "app", conv: ["mail:"], notices: [], unread: mails.filter(m => !m.read).length, needs: { drafts: 0, unread: 0, sentToday: 0, unreplied: 0 } }], available: [] });
		if (p === "/api/conversations") {
			const row = (m: Mail) => ({ target: `mail:${m.key}`, unread: m.read || m.dir ? 0 : 1, read: null, mail: card(m), last: { ts: m.at, text: m.subject, from: "bot" } });
			if (!pageOf) return json({ items: mails.map(row) });
			const before = url.searchParams.get("before"), byAge = [...mails].sort((x, y) => (x.at < y.at ? 1 : -1)), from = before === null ? 0 : byAge.findIndex(m => `mail:${m.key}` === before.slice(before.indexOf("|") + 1)) + 1, shown = byAge.slice(from, from + pageOf), rest = byAge.slice(from + pageOf), more = rest.length > 0;
			conversationAsks.push(url.search);
			if (before !== null && holdPages) await holdPages;
			const sent = [...shown, ...(before === null ? rest.filter(owes).slice(0, 5) : [])];
			delivered.push(...sent.map(m => `mail:${m.key}`));
			return json({ items: sent.map(row), page: { limit: pageOf, more, ...(more ? { next: `${shown[shown.length - 1]!.at}|mail:${shown[shown.length - 1]!.key}` } : {}) } });
		}
		if (p === "/api/history") { const t = url.searchParams.get("target") ?? "", m = mails.find(x => `mail:${x.key}` === t); return json({ target: t, events: m ? history(m) : [] }); }
		if (p === "/api/read" && req.method === "POST") { const b = (await req.json()) as { target: string }; const m = mails.find(x => `mail:${x.key}` === b.target); if (m) m.read = true; return json({ ok: true, moved: true }); }
		if (p === "/api/upload" && req.method === "POST") { const f = (await req.formData()).get("file") as File; return json({ files: [{ name: f.name, path: `/uploads/${f.name}`, size: f.size, type: f.type }] }); }
		if (p === "/api/mail/compose" && req.method === "POST") {
			const body = await req.json(); posts.push({ path: p, body });
			return composeFails ? json({ error: "초안을 만들지 못했어요" }, 500) : json({ ok: true, ref: "d-1", key: "compose-1" });
		}
		const one = /^\/api\/mail\/([^/]+)\/action$/.exec(p);
		if (one && req.method === "POST") {
			const body = (await req.json()) as { action: string }; posts.push({ path: p, body });
			if (gate) await gate.p;
			if (one[1] === "fx-fail") return json({ ok: false, synced: false, note: "Gmail에 반영하지 못했어요" });
			const m = mails.find(x => x.key === one[1]); if (m) APPLY[body.action](m);
			if (m && Array.isArray(m.can) && !m.can.length) return json({ ok: true, synced: false });
			return json({ ok: true, synced: true });
		}
		if (p === "/api/mail/actions" && req.method === "POST") {
			const body = (await req.json()) as { keys: string[]; action: string }; posts.push({ path: p, body });
			if (gate) await gate.p;
			// The real hub: the action always lands in dotz; a mailbox with no capability list of its own answers synced:false and no note.
			return json({ ok: true, results: body.keys.map(k => { if (k === "fx-fail") return { key: k, ok: false, note: "Gmail에 반영하지 못했어요" }; const m = mails.find(x => x.key === k); if (m) APPLY[body.action](m); return { key: k, ok: true, synced: !!(m && m.can && m.can.length) }; }) });
		}
		if (p === "/api/mail/delete-original" && req.method === "POST") {
			const body = (await req.json()) as { keys: string[] }; posts.push({ path: p, body });
			if (gate) await gate.p;
			return json({ ok: true, results: body.keys.map(key => { if (key === "fx-fail") return { key, ok: false, note: "원본을 지우지 못해서 메일을 그대로 뒀어요" }; mails = mails.filter(m => m.key !== key); return { key, ok: true }; }) });
		}
		const del = /^\/api\/mail\/([^/]+)$/.exec(p);
		if (del && req.method === "DELETE") { posts.push({ path: p, body: null }); if (gate) await gate.p; mails = mails.filter(x => x.key !== del[1]); return json({ ok: true }); }
	},
});
afterAll(() => hub.stop());
beforeEach(() => { gate?.open(); gate = null; mails = fresh(); posts = []; composeFails = false; fyiFails = false; });

const rowJs = (title: string) => `[...document.querySelectorAll("#mon-tl > .mr")].find(r => r.querySelector(".rc-title").textContent === ${JSON.stringify(title)})`;
const chips = (v: View) => ev<string[]>(v, `[...document.querySelectorAll("#mon-tl .mr-f")].map(b => b.textContent)`);
const titles = (v: View) => ev<string[]>(v, `[...document.querySelectorAll("#mon-tl > .mr .rc-title")].map(t => t.textContent)`);
const folder = async (v: View, k: string) => { await run(v, `const at = x => document.querySelector('#mon-tl [data-filter="' + x + '"]'); if (!at(${JSON.stringify(k)})) at("in").click()`); await waitFor(v, `!!document.querySelector('#mon-tl [data-filter="${k}"]')`); await run(v, `document.querySelector('#mon-tl [data-filter="${k}"]').click()`); await waitFor(v, `document.querySelector('#mon-tl .mr-place .on:not([data-filter="in"]), #mon-tl .mr-f.on').dataset.filter === ${JSON.stringify(k)}`); };
const tick = (v: View, title: string) => run(v, `${rowJs(title)}.querySelector(".mr-chk").click()`);
const moreItem = (label: string) => `[...document.querySelectorAll(".menu .mi")].find(b => b.querySelector(".ml").firstChild.textContent.startsWith(${JSON.stringify(label)}))`;
const barAct = (label: string) => `[...document.querySelectorAll("#mbox-bar .mbox-b")].find(b => b.getAttribute("aria-label").startsWith(${JSON.stringify(label)}))`;
const pickBar = (v: View, label: string) => run(v, `${barAct(label)}.click()`);
const bar = (v: View, label: string) => `[...document.querySelectorAll("#mbox-bar .mbox-b")].find(b => b.getAttribute("aria-label") === ${JSON.stringify(label)})`;
const posted = (n: number) => waitForPosts(n);
const waitForPosts = async (n: number) => { const t0 = Date.now(); while (posts.length < n) { if (Date.now() - t0 > 8000) throw new Error(`timeout: ${posts.length}/${n} posts`); await new Promise(r => setImmediate(r)); } };

async function openList(width: number, height: number, theme: "light" | "dark" = "light"): Promise<View> {
	const v = await hub.view({ width, height });
	await v.navigate(`${hub.origin}/`);
	// NM.loaded too: the monitors answer is part of the list's signature, so one landing later repaints the list and the bar, and a button held busy comes back as a fresh one.
	await waitFor(v, `typeof NT !== "undefined" && NT.loaded && typeof NM !== "undefined" && NM.loaded && S && typeof INTG !== "undefined" && INTG.items.length === 1 && CONV.has("mail:fx-a")`);
	await run(v, `if (dotzTheme.get() !== ${JSON.stringify(theme)}) dotzTheme.toggle()`);
	await run(v, `MON.mailFilter = "all"; MON.land = "i:mail"; go("monitoring")`);
	await waitFor(v, `document.querySelector('#mon-side .cv-row[data-k="i:mail"]')`);
	await run(v, `document.querySelector('#mon-side .cv-row[data-k="i:mail"]').click()`);
	await waitFor(v, `document.querySelector("#mon-tl .mr") && document.querySelector("#mbox-bar")`);
	return v;
}
const openMail = async (v: View, title: string) => {
	await run(v, `${rowJs(title)}.click()`);
	await waitFor(v, `document.querySelector("#tl .mbox-reply")`);
};
const fill = (v: View, sel: string, value: string) => run(v, `const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("input", { bubbles: true }))`);
const attach = (v: View, scope: string, name: string, text: string) => run(v, `const i = document.querySelector(${JSON.stringify(`${scope} input[type=file]`)}), dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(text)}], ${JSON.stringify(name)})); i.files = dt.files; i.dispatchEvent(new Event("change"))`);
const shot = async (v: View, name: string) => { if (!SHOTS) return; mkdirSync(SHOTS, { recursive: true }); await Bun.write(`${SHOTS}/${name}.png`, await v.screenshot()); };

describe("the list", () => {
	test("five filters in 받은 메일, a checkbox without star on every row, the unread rows bold, the summary under the subject", async () => {
		const v = await openList(1280, 800);
		expect(await chips(v)).toEqual(["전체", "안 읽음4", "답장 필요1", "확인 대기", "답장함1"]);
		expect(await titles(v)).toEqual(["월간 점검 보고서 확인 요청", "회의 일정 변경", "처리가 안 되는 메일", "회사 메일", "읽음 표시를 못 하는 메일함", "견적서 보내드립니다"]);
		const got = await ev<any>(v, `(() => { const rows = [...document.querySelectorAll("#mon-tl > .mr")]; return rows.map(r => ({ w: parseInt(getComputedStyle(r.querySelector(".rc-title")).fontWeight), label: r.getAttribute("aria-label"), chk: !!r.querySelector("label.mr-lead > input.mr-chk"), star: !!r.querySelector(".mr-star"), sum: [...r.children].find(c => c.matches(".mr-sum, ul.mr-sum"))?.textContent || "" })); })()`);
		expect(got[0].w).toBeGreaterThanOrEqual(600);
		expect(got[4].w).toBeLessThan(600);
		expect(got[0].label).toStartWith("안 읽음, ");
		expect(got[4].label).not.toStartWith("안 읽음");
		expect(got.every((g: any) => g.chk && !g.star)).toBe(true);
		expect(got[0].sum).toContain("이번 달 점검이 끝났어요");
	}, 30_000);

	for (const [width, height] of [[390, 844], [1280, 800]] as const) {
		test(`generous checkbox hit area, smart row selection and shift range work at ${width}px`, async () => {
			const v = await openList(width, height);
			await waitFor(v, `!document.getAnimations().some(a => a.playState === "running" && a.effect.getTiming().iterations !== Infinity)`);
			const geom = await ev<{ hitW: number; hitH: number; aligned: boolean }>(v, `(() => {
				const lead = document.querySelector("#mon-tl > .mr .mr-lead");
				const b = lead.getBoundingClientRect(), cx = b.left + b.width / 2, cy = b.top + b.height / 2;
				const hit = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === lead || lead.contains(t)); };
				const reach = (dx, dy) => { let n = 0; while (n < 60 && hit(cx + dx * (n + 1), cy + dy * (n + 1))) n++; return n; };
				const chk = document.querySelector("#mon-tl > .mr .mr-chk").getBoundingClientRect();
				const all = document.querySelector("#mbox-bar .mbox-all").getBoundingClientRect();
				return { hitW: reach(-1, 0) + reach(1, 0) + 1, hitH: reach(0, -1) + reach(0, 1) + 1, aligned: Math.abs((chk.left + chk.width / 2) - (all.left + all.width / 2)) <= 1.5 };
			})()`);
			expect(geom.hitW).toBeGreaterThanOrEqual(44);
			expect(geom.hitH).toBeGreaterThanOrEqual(44);
			expect(geom.aligned).toBe(true);

			await run(v, `(() => {
				const row = ${rowJs("월간 점검 보고서 확인 요청")}, lr = row.querySelector(".mr-lead").getBoundingClientRect();
				row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: lr.right + 3, clientY: lr.top + lr.height / 2 }));
			})()`);
			await waitFor(v, `current === "monitoring" && document.querySelectorAll("#mon-tl .mr-chk:checked").length === 1`);
			expect(await ev<boolean>(v, `${rowJs("월간 점검 보고서 확인 요청")}.classList.contains("mr-sel")`)).toBe(true);

			await run(v, `(() => {
				const row = ${rowJs("회의 일정 변경")}, tr = row.querySelector(".rc-title").getBoundingClientRect();
				row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: tr.left + tr.width / 2, clientY: tr.top + tr.height / 2 }));
			})()`);
			await waitFor(v, `current === "monitoring" && document.querySelectorAll("#mon-tl .mr-chk:checked").length === 2`);

			await run(v, `(() => {
				const row = ${rowJs("회사 메일")}, tr = row.querySelector(".rc-title").getBoundingClientRect();
				row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true, clientX: tr.left + tr.width / 2, clientY: tr.top + tr.height / 2 }));
			})()`);
			await waitFor(v, `document.querySelectorAll("#mon-tl .mr-chk:checked").length === 4`);

			await run(v, `document.querySelector("#mbox-bar .mbox-pick").click()`);
			await waitFor(v, `document.querySelectorAll("#mon-tl .mr-chk:checked").length === 6`);
			await run(v, `document.querySelector("#mbox-bar .mbox-pick").click()`);
			await waitFor(v, `document.querySelectorAll("#mon-tl .mr-chk:checked").length === 0`);

			await openMail(v, "회의 일정 변경");
			expect(await ev<string>(v, `current`)).toBe("chat");
		}, 30_000);
	}

	test("보관함 and 보낸편지함 hold the archived and the sent mail", async () => {
		const v = await openList(1280, 800);
		await folder(v, "archived");
		expect(await titles(v)).toEqual(["배송 안내"]);
		await folder(v, "sent");
		expect(await titles(v)).toEqual(["Re: 견적서 보내드립니다"]);
		expect(await ev<string>(v, `document.querySelector("#mon-tl > .mr .rc-src").textContent`)).toBe("나 → Lee");
	}, 30_000);
});

describe("the head of the list", () => {
	const head = (v: View) => ev<{ tabs: string[][]; shown: string; sel: number; chips: string[] | null; fits: boolean | null }>(v, `(() => { const t = document.querySelector("#mon-tl > .mr-place"), f = document.querySelector("#mon-tl > .mr-filter");
		return { tabs: [...t.querySelectorAll('[role=tab]')].map(b => [b.dataset.filter, b.getAttribute("aria-selected"), b.querySelector(".mr-fn")?.textContent ?? ""]), shown: getComputedStyle(t).display, sel: t.querySelectorAll('[aria-selected=true]').length,
			chips: f ? [...f.querySelectorAll(".mr-f")].map(b => b.dataset.filter) : null, fits: f ? f.scrollWidth <= f.clientWidth : null }; })()`);
	for (const [width, height] of [[390, 844], [1280, 800]] as const) {
		test(`at ${width}px three place tabs sit over five filters that fit, the filters only in 받은 메일, and 받은 메일 brings back the last filter`, async () => {
			const v = await openList(width, height);
			expect(await head(v)).toEqual({ tabs: [["in", "true", ""], ["sent", "false", "1"], ["archived", "false", "1"]], shown: "flex", sel: 1, chips: ["all", "unread", "owed", "pending", "replied"], fits: true });
			await folder(v, "owed");
			await folder(v, "sent");
			expect(await head(v)).toEqual({ tabs: [["in", "false", ""], ["sent", "true", "1"], ["archived", "false", "1"]], shown: "flex", sel: 1, chips: null, fits: null });
			expect(await titles(v)).toEqual(["Re: 견적서 보내드립니다"]);
			await run(v, `document.querySelector('#mon-tl [data-filter="in"]').click()`);
			await waitFor(v, `document.querySelector('#mon-tl .mr-f.on')?.dataset.filter === "owed"`);
			expect((await head(v)).sel).toBe(1);
		}, 30_000);
	}
});

describe("the list in pages", () => {
	test("a hub that answers a page of mails at a time gets the next page asked for when the list reaches its end, and every mail shows", async () => {
		pageOf = 3; conversationAsks.length = 0;
		try {
			const v = await openList(1280, 800);
			await waitFor(v, `document.querySelectorAll("#mon-tl > .mr").length === 6`);
			expect(await titles(v)).toEqual(["월간 점검 보고서 확인 요청", "회의 일정 변경", "처리가 안 되는 메일", "회사 메일", "읽음 표시를 못 하는 메일함", "견적서 보내드립니다"]);
			expect(conversationAsks.some(q => q.includes("before="))).toBe(true);
		} finally { pageOf = 0; }
	}, 30_000);

	test("S6: a mail that owes a reply and is older than the first page is under the mail app's 답장 필요 filter before any later page arrives, and shows once after the later page sends it again", async () => {
		mails.push({ key: "fx-owed", subject: "오래된 답장 대기 메일", from: "Han <han@example.com>", at: ago(200), summary: "견적 답을 기다려요.", read: true, can: CAN, reply: "needs", unreplied: true });
		pageOf = 3; conversationAsks.length = 0; delivered.length = 0;
		let release!: () => void;
		holdPages = new Promise<void>(r => { release = r; });
		try {
			const v = await openList(1280, 800);
			await waitFor(v, `CONV.has("mail:fx-owed")`);
			await folder(v, "owed");
			await waitFor(v, `[...document.querySelectorAll("#mon-tl > .mr .rc-title")].some(n => n.textContent === "오래된 답장 대기 메일")`);
			expect(await titles(v)).toContain("오래된 답장 대기 메일");
			await ev<boolean>(v, `CVP.more === true`).then(more => expect(more).toBe(true));
			release();
			await folder(v, "all");
			await waitFor(v, `CVP.more === false && document.querySelectorAll("#mon-tl > .mr").length === 7`);
			expect(delivered.filter(t => t === "mail:fx-owed").length).toBeGreaterThanOrEqual(2);   // the first page's extra, and its own later page
			const shown = await titles(v);
			expect(shown.filter(t => t === "오래된 답장 대기 메일").length).toBe(1);
			expect(new Set(shown).size).toBe(shown.length);
		} finally { release(); holdPages = null; pageOf = 0; }
	}, 30_000);
});

describe("actions on a selection", () => {
	test("읽음 / 안읽음 / 완료 post one bulk action and move the rows at once", async () => {
		const v = await openList(1280, 800);
		await tick(v, "월간 점검 보고서 확인 요청"); await tick(v, "회의 일정 변경");
		expect(await ev<string>(v, `document.querySelector("#mbox-bar .mbox-n").textContent`)).toBe("2개");
		await run(v, `${bar(v, "읽음으로 표시")}.click()`);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/actions", body: { keys: ["fx-a", "fx-b"], action: "read" } });
		await waitFor(v, `document.querySelectorAll("#mon-tl > .mr.mr-new").length === 2`);
		expect(await chips(v)).toContain("안 읽음2");
		await tick(v, "월간 점검 보고서 확인 요청"); await tick(v, "회의 일정 변경");
		await pickBar(v, "안 읽음으로 표시");
		await posted(2);
		expect(posts[1].body.action).toBe("unread");
		await waitFor(v, `document.querySelectorAll("#mon-tl > .mr.mr-new").length === 4`);
		await tick(v, "월간 점검 보고서 확인 요청"); await tick(v, "회의 일정 변경");
		await run(v, `${bar(v, "보관")}.click()`);
		await posted(3);
		expect(posts[2].body).toEqual({ keys: ["fx-a", "fx-b"], action: "archive" });
		await waitFor(v, `document.querySelectorAll("#mon-tl > .mr").length === 4`);
		await folder(v, "archived");
		expect(await titles(v)).toEqual(["월간 점검 보고서 확인 요청", "회의 일정 변경", "배송 안내"]);
	}, 30_000);

	test("a refused action goes back and its note is told once", async () => {
		const v = await openList(1280, 800);
		await tick(v, "처리가 안 되는 메일");
		await run(v, `${bar(v, "읽음으로 표시")}.click()`);
		await posted(1);
		expect(posts[0].path).toBe("/api/mail/fx-fail/action");
		await waitFor(v, `document.querySelector(".toast, #toast, .snack")?.textContent.includes("Gmail에 반영하지 못했어요")`);
		expect(await ev<number>(v, `[...document.querySelectorAll("body *")].filter(e => e.children.length === 0 && e.textContent === "Gmail에 반영하지 못했어요").length`)).toBe(1);
		// the toast is drawn at once, the list repaint that puts the row back is scheduled (mbRefresh -> monSchedule): wait for it
		await waitFor(v, `${rowJs("처리가 안 되는 메일")}.classList.contains("mr-new")`);
	}, 30_000);

	test("a mailbox that will not follow still changes in dotz and shows the usual done toast with no notice line", async () => {
		const v = await openList(1280, 800);
		await tick(v, "회사 메일");
		// acme, a webmail site: the card says can: [], so the hub cannot follow, but the action still happens here. The action still lands in dotz and the hub answers synced:false with no note, so the usual done toast shows.
		expect(await ev<boolean>(v, `${bar(v, "읽음으로 표시")}.disabled`)).toBe(false);
		expect(await ev<boolean>(v, `${bar(v, "보관")}.disabled`)).toBe(false);
		await run(v, `${bar(v, "보관")}.click()`);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/fx-acme/action", body: { action: "archive" } });
		await waitFor(v, `!${rowJs("회사 메일")}`);
		await waitFor(v, `document.querySelector(".snack")?.textContent.includes("보관했어요")`);
		expect(await ev<boolean>(v, `document.body.textContent.includes("dotz에서만")`)).toBe(false);
	}, 30_000);

	test("삭제 asks first, then uses the old route for a mailbox with no capability list", async () => {
		const v = await openList(1280, 800);
		await tick(v, "읽음 표시를 못 하는 메일함");
		await pickBar(v, "삭제");
		await waitFor(v, `document.querySelector("dialog.cf[open] .btn.danger")`);
		await run(v, `document.querySelector("dialog[open] .btn.danger").click()`);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/fx-old", body: null });
		await waitFor(v, `!${rowJs("읽음 표시를 못 하는 메일함")}`);
	}, 30_000);

	test("삭제 into the mailbox trash asks nothing: 되돌리기 brings the row back and sends nothing, otherwise the trash is sent", async () => {
		const v = await openList(1280, 800);
		await tick(v, "회의 일정 변경");
		await pickBar(v, "삭제");
		await waitFor(v, `!${rowJs("회의 일정 변경")} && document.querySelector(".snack .sa")`);
		expect(await ev<boolean>(v, `!!document.querySelector("dialog[open]")`)).toBe(false);
		await run(v, `document.querySelector(".snack .sa").click()`);
		await waitFor(v, `${rowJs("회의 일정 변경")}`);
		expect(posts).toEqual([]);
		await tick(v, "회의 일정 변경");
		await pickBar(v, "삭제");
		await waitFor(v, `!${rowJs("회의 일정 변경")} && document.querySelector(".snack .sa")`);
		await run(v, `dispatchEvent(new Event("pagehide"))`);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/fx-b/action", body: { action: "trash" } });
	}, 30_000);
});

describe("메일 쓰기", () => {
	test("the floating button opens a sheet; attachments are chips that can be removed; saving posts a draft, never a send", async () => {
		const v = await openList(1280, 800);
		expect(await ev<string>(v, `getComputedStyle(document.querySelector(".mbox-fab")).position`)).toBe("fixed");
		await run(v, `document.querySelector(".mbox-fab").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet")`);
		await fill(v, '.mbox-sheet [data-k="mail-to"]', "lee@example.com");
		await fill(v, '.mbox-sheet [data-k="mail-subject"]', "견적 문의");
		await fill(v, '.mbox-sheet [data-k="mail-body"]', "견적을 부탁드립니다.");
		await attach(v, ".mbox-sheet", "견적.txt", "hello");
		await waitFor(v, `document.querySelector('.mbox-sheet .mbox-chip[data-name="견적.txt"]')`);
		expect(await ev<string>(v, `document.querySelector('.mbox-sheet .mbox-chip[data-name="견적.txt"]').textContent`)).toContain("5B");
		await attach(v, ".mbox-sheet", "빼기.txt", "x");
		await waitFor(v, `document.querySelector('.mbox-sheet .mbox-chip[data-name="빼기.txt"] .mbox-cx')`);
		await run(v, `document.querySelector('.mbox-sheet .mbox-chip[data-name="빼기.txt"] .mbox-cx').click()`);
		expect(await ev<number>(v, `document.querySelectorAll(".mbox-sheet .mbox-chip").length`)).toBe(1);
		await shot(v, "scratch-compose");
		await run(v, `document.querySelector(".mbox-sheet .mbox-save").click()`);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/compose", body: { to: "lee@example.com", cc: "", subject: "견적 문의", body: "견적을 부탁드립니다.", attachments: [{ name: "견적.txt", path: "/uploads/견적.txt", size: 5 }] } });
		await waitFor(v, `!document.querySelector(".mbox-sheet")`);
	}, 30_000);

	test("minimize keeps what was typed", async () => {
		const v = await openList(1280, 800);
		await run(v, `document.querySelector(".mbox-fab").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet")`);
		await fill(v, '.mbox-sheet [data-k="mail-subject"]', "초안");
		await run(v, `document.querySelector(".mbox-sheet .mbox-min").click()`);
		expect(await ev<boolean>(v, `document.querySelector(".mbox-sheet").classList.contains("min")`)).toBe(true);
		expect(await ev<string>(v, `document.querySelector(".mbox-sheet .mbox-st").textContent`)).toBe("초안");   // folded, the bar names the mail
		await run(v, `document.querySelector(".mbox-fab").click()`);
		expect(await ev<string>(v, `document.querySelector('.mbox-sheet [data-k="mail-subject"]').value`)).toBe("초안");
	}, 30_000);

	test("a missing 받는 사람 is said under its row, not in a toast, and goes away when something is typed there", async () => {
		const v = await openList(1280, 800);
		await run(v, `document.querySelector(".mbox-fab").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet")`);
		await run(v, `document.querySelector(".mbox-sheet .mbox-save").click()`);
		expect(await ev<any>(v, `(() => { const e = document.querySelector(".mbox-sheet .mbox-err"); return { hidden: e.hidden, text: e.textContent, focus: document.activeElement === document.querySelector('.mbox-sheet [data-k="mail-to"]'), toast: !!document.querySelector(".snack") }; })()`)).toEqual({ hidden: false, text: "받는 사람을 적어 주세요", focus: true, toast: false });
		await fill(v, '.mbox-sheet [data-k="mail-to"]', "a@example.com");
		expect(await ev<boolean>(v, `document.querySelector(".mbox-sheet .mbox-err").hidden`)).toBe(true);
	}, 30_000);

	test("a body over 20,000 characters and recipients over 500 are refused with the reason under their field; nothing is posted and the text stays", async () => {
		const v = await openList(1280, 800);
		await run(v, `document.querySelector(".mbox-fab").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet")`);
		const err = (k: string) => ev<{ hidden: boolean; text: string }>(v, `(() => { const e = document.querySelector('.mbox-sheet [data-k="mail-err-${k}"]'); return { hidden: e.hidden, text: e.textContent }; })()`);
		const save = () => run(v, `document.querySelector(".mbox-sheet .mbox-save").click()`);
		await fill(v, '.mbox-sheet [data-k="mail-to"]', "lee@example.com");
		await fill(v, '.mbox-sheet [data-k="mail-body"]', "가".repeat(20_001));
		await save();
		await waitFor(v, `!document.querySelector('.mbox-sheet [data-k="mail-err-body"]').hidden`);
		expect(await err("body")).toEqual({ hidden: false, text: "내용이 너무 길어요. 20,000자까지 쓸 수 있어요" });
		expect(await ev<number>(v, `document.querySelector('.mbox-sheet [data-k="mail-body"]').value.length`)).toBe(20_001);
		await fill(v, '.mbox-sheet [data-k="mail-body"]', "가".repeat(20_000));
		expect((await err("body")).hidden).toBe(true);
		await fill(v, '.mbox-sheet [data-k="mail-to"]', `${"a".repeat(489)}@example.com`);
		await save();
		await waitFor(v, `!document.querySelector('.mbox-sheet [data-k="mail-err-to"]').hidden`);
		expect(await err("to")).toEqual({ hidden: false, text: "받는 사람이 너무 많아요. 500자까지 적을 수 있어요" });
		await fill(v, '.mbox-sheet [data-k="mail-to"]', "lee@example.com");
		await run(v, `document.querySelector(".mbox-sheet .mbox-cc").click()`);
		await fill(v, '.mbox-sheet [data-k="mail-cc"]', `${"b".repeat(489)}@example.com`);
		await save();
		await waitFor(v, `!document.querySelector('.mbox-sheet [data-k="mail-err-cc"]').hidden`);
		expect(await err("cc")).toEqual({ hidden: false, text: "참조가 너무 길어요. 500자까지 적을 수 있어요" });
		expect(posts).toEqual([]);
		await fill(v, '.mbox-sheet [data-k="mail-cc"]', "park@example.com");
		await save();
		await posted(1);
		expect(posts[0]!.body).toMatchObject({ to: "lee@example.com", cc: "park@example.com", body: "가".repeat(20_000) });
		expect(posts.length).toBe(1);
	}, 30_000);

	const photoInput = (scope: string) => `${scope} input[type=file][accept="image/*"]`;
	const attachAs = (v: View, sel: string, name: string, type: string, bytes: number[]) => run(v, `const i = document.querySelector(${JSON.stringify(sel)}), dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(${JSON.stringify(bytes)})], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} })); i.files = dt.files; i.dispatchEvent(new Event("change"))`);
	const photoOpens = (v: View, scope: string) => ev<boolean>(v, `(() => { const i = document.querySelector(${JSON.stringify(photoInput(scope))}); let hit = false; i.addEventListener("click", e => { hit = true; e.preventDefault(); }, { once: true }); document.querySelector(${JSON.stringify(`${scope} [data-k="mail-attach-photo"]`)}).click(); return hit; })()`);

	test("the compose sheet and the reply box each offer a photo picker next to the file picker", async () => {
		const v = await openList(1280, 800);
		await run(v, `document.querySelector(".mbox-fab").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet")`);
		expect(await ev<number>(v, `document.querySelectorAll('.mbox-sheet input[type=file]:not([accept])').length`)).toBe(1);
		expect(await photoOpens(v, ".mbox-sheet")).toBe(true);
		await attachAs(v, photoInput(".mbox-sheet"), "사진.jpg", "image/jpeg", [1, 2, 3]);
		await waitFor(v, `document.querySelector('.mbox-sheet .mbox-chip[data-name="사진.jpg"]')`);
		await openMail(v, "월간 점검 보고서 확인 요청");
		await run(v, `document.querySelector('#tl .mbox-mode[data-mode="reply"]').click()`);
		await waitFor(v, `document.querySelector("#tl .mbox-reply.open")`);
		expect(await ev<number>(v, `document.querySelectorAll('#tl .mbox-reply input[type=file]:not([accept])').length`)).toBe(1);
		expect(await photoOpens(v, "#tl .mbox-reply")).toBe(true);
		await attachAs(v, photoInput("#tl .mbox-reply"), "현장.png", "image/png", [4, 5]);
		await waitFor(v, `document.querySelector('#tl .mbox-chip[data-name="현장.png"]')`);
	}, 30_000);

	test("a pick with no extension is named by its type, or by its first bytes when the type is empty or generic; any other keeps its name", async () => {
		const v = await openList(390, 844);
		await run(v, `document.querySelector(".mbox-fab").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet")`);
		const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
		const picks: [string, string, number[], string][] = [
			["image:1234", "image/jpeg", [1, 2, 3], "image:1234.jpg"],
			["doc", "", PNG, "doc.png"],
			["raw", "application/octet-stream", [0xff, 0xd8, 0xff, 0xe0, 0, 0], "raw.jpg"],
			["memo", "application/octet-stream", [0x68, 0x69], "memo"],
			["IMG_0001.HEIC", "image/heic", [7], "IMG_0001.HEIC"],
		];
		for (const [name, type, bytes, shown] of picks) {
			await attachAs(v, ".mbox-sheet input[type=file]:not([accept])", name, type, bytes);
			await waitFor(v, `document.querySelector('.mbox-sheet .mbox-chip[data-name=${JSON.stringify(shown)}]')`);
		}
		expect(await ev<string[]>(v, `[...document.querySelectorAll(".mbox-sheet .mbox-chip")].map(c => c.dataset.name)`)).toEqual(picks.map(p => p[3]));
	}, 30_000);

	test("on a phone the folded bar sits above the tab bar, says 펼치기, and opens again with the text kept", async () => {
		const v = await openList(390, 844);
		await run(v, `document.querySelector(".mbox-fab").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet")`);
		await fill(v, '.mbox-sheet [data-k="mail-subject"]', "초안");
		await run(v, `document.querySelector(".mbox-sheet .mbox-min").click()`);
		const bar = `(() => { const s = document.querySelector(".mbox-sheet"), b = s.querySelector(".mbox-min"); return { min: s.classList.contains("min"), bottom: s.getBoundingClientRect().bottom, nav: document.querySelector("#nav").getBoundingClientRect().top, label: b.getAttribute("aria-label"), title: b.title, anim: s.getAnimations().length }; })()`;
		await waitFor(v, `${bar}.min && ${bar}.anim === 0`);
		const folded = await ev<{ bottom: number; nav: number; label: string; title: string }>(v, bar);
		expect(folded.nav).toBeLessThan(844);
		expect(folded.bottom).toBeLessThanOrEqual(folded.nav);
		expect([folded.label, folded.title]).toEqual(["펼치기", "펼치기"]);
		await run(v, `document.querySelector(".mbox-sheet .mbox-min").click()`);
		expect(await ev(v, `(() => { const s = document.querySelector(".mbox-sheet"); return [s.classList.contains("min"), s.querySelector(".mbox-min").getAttribute("aria-label"), s.querySelector('[data-k="mail-subject"]').value]; })()`)).toEqual([false, "최소화", "초안"]);
	}, 30_000);
});

describe("the open mail", () => {
	test("답장 / 전체답장 / 전달 at the bottom: quoted original collapsed, chips survive a failed save, the draft names the mail and the mode", async () => {
		const v = await openList(1280, 800);
		await openMail(v, "월간 점검 보고서 확인 요청");
		// 답장 / 전체답장 / 전달 are icons in the mail's top bar (the name is the label); nothing waits under the mail
		expect(await ev<string[]>(v, `[...document.querySelectorAll("#tl .mtop .mbox-mode")].map(b => b.getAttribute("aria-label") + "|" + b.textContent)`)).toEqual(["답장|", "전체답장|", "전달|"]);
		expect(await ev<boolean>(v, `!!document.querySelector("#tl .mbox-reply:not(.open) button")`)).toBe(false);
		await run(v, `document.querySelector('#tl .mbox-mode[data-mode="reply"]').click()`);
		await waitFor(v, `document.querySelector("#tl .mbox-reply.open")`);
		expect(await ev<string>(v, `document.querySelector('#tl [data-k="mail-to"]').value`)).toBe("alex@example.com");
		expect(await ev<string>(v, `document.querySelector('#tl [data-k="mail-subject"]').value`)).toBe("Re: 월간 점검 보고서 확인 요청");
		expect(await ev<boolean>(v, `document.querySelector("#tl .mbox-quote").open`)).toBe(false);
		expect(await ev<string>(v, `document.querySelector("#tl .mbox-qt").textContent`)).toContain("점검 결과를 보내 드립니다");
		await fill(v, '#tl [data-k="mail-body"]', "확인했어요.");
		await attach(v, "#tl .mbox-reply", "결과.txt", "abc");
		await waitFor(v, `document.querySelector('#tl .mbox-chip[data-name="결과.txt"]')`);
		composeFails = true;
		await run(v, `document.querySelector('#tl [data-k="mail-reply-save"]').click()`);
		await posted(1);
		await waitFor(v, `document.querySelector('#tl [data-k="mail-reply-save"]') && !document.querySelector('#tl [data-k="mail-reply-save"]').disabled`);
		expect(await ev<number>(v, `document.querySelectorAll('#tl .mbox-chip[data-name="결과.txt"]').length`)).toBe(1);
		expect(await ev<string>(v, `document.querySelector('#tl [data-k="mail-body"]').value`)).toBe("확인했어요.");
		composeFails = false;
		await run(v, `document.querySelector('#tl [data-k="mail-reply-save"]').click()`);
		await posted(2);
		expect(posts[1].body).toEqual({ to: "alex@example.com", cc: "", subject: "Re: 월간 점검 보고서 확인 요청", body: "확인했어요.", attachments: [{ name: "결과.txt", path: "/uploads/결과.txt", size: 3 }], reply_to: "fx-a", mode: "reply" });
		await waitFor(v, `!document.querySelector("#tl .mbox-reply.open")`);
	}, 30_000);

	test("전체답장 adds the other recipients and 전달 starts empty with Fwd:", async () => {
		const v = await openList(1280, 800);
		await openMail(v, "월간 점검 보고서 확인 요청");
		await run(v, `document.querySelector('#tl .mbox-mode[data-mode="all"]').click()`);
		await waitFor(v, `document.querySelector('#tl [data-k="mail-cc"]')`);
		const cc = await ev<string>(v, `document.querySelector('#tl [data-k="mail-cc"]').value`);
		expect(cc).toContain("park@example.com");
		expect(cc).toContain("choi@example.com");
		await run(v, `document.querySelector('#tl .mbox-mode[data-mode="forward"]').click()`);
		await waitFor(v, `document.querySelector('#tl [data-k="mail-subject"]').value.startsWith("Fwd: ")`);
		expect(await ev<string>(v, `document.querySelector('#tl [data-k="mail-to"]').value`)).toBe("");
	}, 30_000);

	test("보관 in the open mail posts one action and goes back to the list", async () => {
		const v = await openList(1280, 800);
		await openMail(v, "월간 점검 보고서 확인 요청");
		await run(v, `document.querySelector('#tl [data-k="mail-open-archive"]').click()`);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/fx-a/action", body: { action: "archive" } });
		await waitFor(v, `document.querySelector("#mon-tl .mr") && !${rowJs("월간 점검 보고서 확인 요청")}`);
	}, 30_000);
});

describe("the bar above the list", () => {
	const place = `(() => { const y = s => Math.round(document.querySelector(s).getBoundingClientRect().top * 100) / 100; return { row: y("#mon-tl > .mr"), box: y("#mon-tl > .mr .mr-chk"), all: y(".mbox-all"), bar: document.querySelector("#mbox-bar").getBoundingClientRect().height }; })()`;
	type Place = { row: number; box: number; all: number; bar: number };
	for (const [width, height] of [[412, 915], [1280, 800]]) test(`selecting moves nothing at ${width}`, async () => {
		const v = await openList(width, height);
		// The list rises in as it opens; measure where it comes to rest.
		await waitFor(v, `!document.getAnimations().some(a => a.playState === "running" && a.effect.getTiming().iterations !== Infinity)`);
		const idle = await ev<Place>(v, place);
		await shot(v, `bar-${width}-idle`);
		// A mail that owes a reply beside one whose mailbox cannot follow: the fullest bar there is.
		await tick(v, "월간 점검 보고서 확인 요청");
		await tick(v, "회사 메일");
		// every action stands in the bar, none behind a ⋯; 삭제 in the danger tone and apart from the ×
		expect(await ev<string[]>(v, `[...document.querySelectorAll("#mbox-bar .mbox-b")].map(b => b.getAttribute("aria-label") + (b.classList.contains("danger") ? "!" : ""))`)).toEqual(["선택 해제", "읽음으로 표시", "안 읽음으로 표시", "보관", "답장 안 함", "메일함 옮기기", "삭제!"]);
		expect(await ev<boolean>(v, `!!document.querySelector('#mbox-bar [data-k="mail-more"]')`)).toBe(false);
		expect(await ev<Place>(v, place)).toEqual(idle);
		// One line: the bar holds every control on one row, nothing dropped below it.
		expect(await ev<number>(v, `new Set([...document.querySelector("#mbox-bar").children].map(c => { const r = c.getBoundingClientRect(); return Math.round(r.top + r.height / 2); })).size`)).toBe(1);
		await shot(v, `bar-${width}-selected`);
		await run(v, `document.querySelector("#mbox-bar .mbox-x").click()`);
		expect(await ev<Place>(v, place)).toEqual(idle);
		// The 답장 필요 folder's idle bar carries a button of its own and still keeps the height.
		await run(v, `document.querySelector('#mon-tl [data-filter="owed"]').click()`);
		await waitFor(v, `document.querySelector('#mbox-bar [data-k="mail-fyi-all"]')`);
		const owed = await ev<Place>(v, place);
		expect(owed.bar).toBe(idle.bar);
		await run(v, `document.querySelector("#mon-tl > .mr .mr-chk").click()`);
		expect(await ev<Place>(v, place)).toEqual(owed);
	}, 30_000);

	const ticked = (v: View) => ev<[number, number, boolean, boolean]>(v, `[[...document.querySelectorAll("#mon-tl .mr-chk")].filter(c => c.checked).length, document.querySelectorAll("#mon-tl > .mr.mr-sel").length, document.querySelector("#mbox-bar .mbox-all").checked, document.querySelector("#mbox-bar .mbox-all").indeterminate]`);
	test("a bulk 읽음 on two ticked mails clears every tick and the select-all box; a refused one keeps its tick", async () => {
		const v = await openList(1280, 800);
		await tick(v, "월간 점검 보고서 확인 요청"); await tick(v, "회의 일정 변경");
		expect(await ticked(v)).toEqual([2, 2, false, true]);
		await run(v, `${bar(v, "읽음으로 표시")}.click()`);
		await posted(1);
		await waitFor(v, `document.querySelectorAll("#mon-tl > .mr.mr-new").length === 2 && document.querySelector(".snack")?.textContent.includes("읽음")`);
		expect(await ticked(v)).toEqual([0, 0, false, false]);
		expect(await ev<boolean>(v, `document.querySelector("#mbox-bar").classList.contains("on")`)).toBe(false);
		await tick(v, "처리가 안 되는 메일");
		await run(v, `${bar(v, "읽음으로 표시")}.click()`);
		await posted(2);
		await waitFor(v, `document.querySelector(".snack")?.textContent.includes("Gmail")`);
		expect(await ticked(v)).toEqual([1, 1, false, true]);
	}, 30_000);

	test("at 360 the selection bar shows all six slots on one line and nothing runs past its edge", async () => {
		const v = await openList(360, 800);
		await tick(v, "월간 점검 보고서 확인 요청"); await tick(v, "회의 일정 변경");
		await shot(v, "bar-360-selected");
		expect(await ev<string[]>(v, `[...document.querySelectorAll("#mbox-bar .mbox-b[data-k]")].map(b => b.dataset.k)`)).toEqual(["mail-read", "mail-unread", "mail-archive", "mail-fyi", "mail-move", "mail-trash"]);
		expect(await ev<boolean>(v, `document.querySelector('#mbox-bar [data-k="mail-trash"]').classList.contains("danger")`)).toBe(true);
		expect(await ev<boolean[]>(v, `(() => { const b = document.querySelector("#mbox-bar"), r = b.getBoundingClientRect(), kids = [...b.children].map(c => c.getBoundingClientRect());
			return [b.scrollWidth <= b.clientWidth, kids.every(q => q.left >= r.left - 0.5 && q.right <= r.right + 0.5), new Set(kids.map(q => Math.round(q.top + q.height / 2))).size === 1, document.documentElement.scrollWidth <= innerWidth]; })()`)).toEqual([true, true, true, true]);
	}, 30_000);
});

describe("the line about a mailbox that does not follow", () => {
	const note = (v: View) => ev<string | null>(v, `document.querySelector("#mon-tl .mbox-note")?.textContent ?? null`);
	const only = (can: string[]) => { mails = mails.filter(m => m.key !== "fx-old"); for (const m of mails) m.can = can; };

	test("a list with nothing to say draws no stray text between the filter and the rows", async () => {
		only(CAN);
		const v = await openList(1280, 800);
		expect(await ev<string[]>(v, `[...document.querySelector("#mon-tl").childNodes].filter(n => n.nodeType === 3).map(n => n.textContent)`)).toEqual([]);
	}, 30_000);
});

describe("삭제하면 원본도 삭제", () => {
	const on = (...keys: string[]) => { for (const m of mails) if (keys.includes(m.key)) m.trashOriginal = true; };
	const confirm = (v: View) => ev<string>(v, `document.querySelector("dialog[open]").textContent`);
	const yes = (v: View) => run(v, `document.querySelector("dialog[open] .btn.danger").click()`);

	test("one mail: the confirm says the original goes, once; no undo window; one post; the row leaves when the hub says so", async () => {
		on("fx-b");
		const v = await openList(1280, 800);
		await tick(v, "회의 일정 변경");
		await pickBar(v, "삭제");
		await waitFor(v, `document.querySelector("dialog[open]")`);
		expect((await confirm(v)).match(/원본/g)?.length).toBe(1);
		expect(await confirm(v)).toContain("휴지통");
		expect(posts).toEqual([]);
		await yes(v);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/delete-original", body: { keys: ["fx-b"] } });
		await waitFor(v, `!${rowJs("회의 일정 변경")}`);
		expect(posts.length).toBe(1);
	}, 30_000);

	test("no on the confirm sends nothing and keeps the row", async () => {
		on("fx-b");
		const v = await openList(1280, 800);
		await tick(v, "회의 일정 변경");
		await pickBar(v, "삭제");
		await waitFor(v, `document.querySelector("dialog[open]")`);
		await run(v, `document.querySelector("dialog[open]").close()`);
		await waitFor(v, `!document.querySelector("dialog[open]")`);
		expect(posts).toEqual([]);
		expect(await ev<boolean>(v, `!!${rowJs("회의 일정 변경")}`)).toBe(true);
	}, 30_000);

	test("a selection: the confirm says the count; only the mails under the switch go to the original route, the rest stay in dotz", async () => {
		on("fx-a", "fx-b");
		const v = await openList(1280, 800);
		await tick(v, "월간 점검 보고서 확인 요청"); await tick(v, "회의 일정 변경"); await tick(v, "회사 메일");
		await pickBar(v, "삭제");
		await waitFor(v, `document.querySelector("dialog[open]")`);
		expect(await confirm(v)).toContain("메일 3개");
		expect(await confirm(v)).toContain("그중 2개는 원본");
		await yes(v);
		await posted(2);
		expect(posts).toEqual([{ path: "/api/mail/delete-original", body: { keys: ["fx-a", "fx-b"] } }, { path: "/api/mail/fx-acme/action", body: { action: "trash" } }]);
	}, 30_000);

	test("a failure keeps the mail, is told, and 다시 시도 asks again", async () => {
		on("fx-fail");
		const v = await openList(1280, 800);
		await tick(v, "처리가 안 되는 메일");
		await pickBar(v, "삭제");
		await waitFor(v, `document.querySelector("dialog[open]")`);
		await yes(v);
		await waitFor(v, `document.querySelector(".snack.bad .sa")`);
		expect(await ev<string>(v, `document.querySelector(".snack.bad").textContent`)).toContain("그대로 뒀어요");
		expect(await ev<boolean>(v, `!!${rowJs("처리가 안 되는 메일")}`)).toBe(true);
		await run(v, `document.querySelector(".snack .sa").click()`);
		await waitFor(v, `document.querySelector("dialog[open]")`);
	}, 30_000);

	test("the ⋯ 삭제 of a mail under the switch takes the same way; off it stays the plain dotz delete", async () => {
		on("fx-b");
		const v = await openList(1280, 800);
		await run(v, `mailDelete("mail:fx-b")`);
		await waitFor(v, `document.querySelector("dialog[open]")`);
		expect(await confirm(v)).toContain("원본도");
		await yes(v);
		await posted(1);
		expect(posts[0]!.path).toBe("/api/mail/delete-original");
		await run(v, `mailDelete("mail:fx-c")`);
		await waitFor(v, `document.querySelector("dialog[open]")`);
		expect(await confirm(v)).toContain("이 메일을 목록에서 지워요.");
		expect(await confirm(v)).not.toContain("메일함에는");
		await yes(v);
		await posted(2);
		expect(posts[1]).toEqual({ path: "/api/mail/fx-c", body: null });
	}, 30_000);
});

describe("답장 안 함 on many mails", () => {
	const owe = () => { for (const m of mails) if (["fx-a", "fx-b", "fx-fail", "fx-acme", "fx-old", "fx-d"].includes(m.key)) { m.reply = "needs"; m.archived = false; } };
	const toastAct = (v: View) => run(v, `[...document.querySelectorAll(".snack button")].find(b => b.textContent === "되돌리기").click()`);

	test("a selection is one post, skips the mails that owe nothing, changes no read state, and 되돌리기 is one post too", async () => {
		owe();
		const v = await openList(1280, 800);
		await tick(v, "월간 점검 보고서 확인 요청"); await tick(v, "회의 일정 변경"); await tick(v, "견적서 보내드립니다");
		await pickBar(v, "답장 안 함");
		await waitFor(v, `document.querySelector(".snack")?.textContent.startsWith("2개를")`);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/fyi", body: { keys: ["fx-a", "fx-b"], on: true } });
		await waitFor(v, `${rowJs("회의 일정 변경")}.querySelector('.mr-state[data-state="답장 안 함"]')`);
		// the action went through, so the whole choice clears, the mail that owed nothing too
		await waitFor(v, `document.querySelectorAll("#mon-tl .mr-chk:checked").length === 0`);
		await toastAct(v);
		await posted(2);
		expect(posts[1]).toEqual({ path: "/api/mail/fyi", body: { keys: ["fx-a", "fx-b"], on: false } });
		expect(posts.length).toBe(2);
		expect(mails.find(m => m.key === "fx-b")!.read).toBe(false);
	}, 30_000);

	test("이 목록 전부 asks first above five mails, and a refused batch puts the rows back", async () => {
		owe(); fyiFails = true;
		const v = await openList(1280, 800), all = `document.querySelector('#mbox-bar [data-k="mail-fyi-all"]')`;
		await folder(v, "owed");
		await waitFor(v, all);
		await run(v, `${all}.click()`);
		await waitFor(v, `document.querySelector(".dact .btn:last-child")`);
		expect(posts.length).toBe(0);
		await run(v, `document.querySelector(".dact .btn:last-child").click()`);
		await posted(1);
		expect(posts[0].body.keys.length).toBe(6);
		await waitFor(v, `document.querySelectorAll("#mon-tl > .mr").length === 6`);
		fyiFails = false;
		await run(v, `${all}.click()`);
		await waitFor(v, `document.querySelector(".dact .btn:last-child")`);
		await run(v, `document.querySelector(".dact .btn:last-child").click()`);
		await posted(2);
		await waitFor(v, `document.querySelectorAll("#mon-tl > .mr").length === 0`);
		expect(await chips(v)).toContain("답장 필요");
	}, 30_000);
});

// A row an action takes out of the list stays until the hub has answered (the test holds the answer and lets it go), then folds away; a refusal leaves it where it was.
describe("a row leaves only after the hub answered", () => {
	const hold = () => { let open!: () => void; const p = new Promise<void>(r => { open = r; }); gate = { p, open }; return gate; };
	// in the list, not fading or folding, and its mail card not changed yet
	const still = (v: View, title: string) => ev<boolean>(v, `(() => { const r = ${rowJs(title)}; return !!r && !r.dataset.gone && r.getAnimations().length === 0; })()`);
	const archivedOf = (v: View, key: string) => ev<boolean | null>(v, `MAILS.has("mail:${key}") ? !!MAILS.get("mail:${key}").archived : null`);
	const confirmYes = async (v: View) => { await waitFor(v, `document.querySelector("dialog[open] .btn.danger")`); await run(v, `document.querySelector("dialog[open] .btn.danger").click()`); };

	test("보관: the row stays, the button waits, nothing is changed until the hub answers; then the row folds away", async () => {
		const g = hold();
		const v = await openList(1280, 800);
		await tick(v, "회의 일정 변경");
		await run(v, `${bar(v, "보관")}.click()`);
		await posted(1);
		expect(await still(v, "회의 일정 변경")).toBe(true);
		expect(await archivedOf(v, "fx-b")).toBe(false);
		expect(await ev<unknown[]>(v, `[${bar(v, "보관")}.disabled, ${bar(v, "보관")}.getAttribute("aria-busy")]`)).toEqual([true, "true"]);
		g.open();
		await waitFor(v, `!${rowJs("회의 일정 변경")}`);
		expect(await archivedOf(v, "fx-b")).toBe(true);
	}, 30_000);

	test("a refused 보관 keeps the row and loses none, the button comes back, the note shows once", async () => {
		const g = hold();
		const v = await openList(1280, 800), before = await titles(v);
		await tick(v, "처리가 안 되는 메일");
		await run(v, `${bar(v, "보관")}.click()`);
		await posted(1);
		expect(await still(v, "처리가 안 되는 메일")).toBe(true);
		g.open();
		await waitFor(v, `document.querySelector(".snack.bad")?.textContent.includes("Gmail에 반영하지 못했어요")`);
		await waitFor(v, `!${bar(v, "보관")}.disabled`);
		expect(await still(v, "처리가 안 되는 메일")).toBe(true);
		expect(await titles(v)).toEqual(before);
		expect(await archivedOf(v, "fx-fail")).toBe(false);
	}, 30_000);

	test("a selection of several: every row stays before the answer; after it the accepted rows fold away and the refused one stays", async () => {
		const g = hold();
		const v = await openList(1280, 800), before = await titles(v);
		await tick(v, "회의 일정 변경"); await tick(v, "처리가 안 되는 메일");
		await run(v, `${bar(v, "보관")}.click()`);
		await posted(1);
		expect(posts[0]!.path).toBe("/api/mail/actions");
		expect(await still(v, "회의 일정 변경")).toBe(true);
		expect(await still(v, "처리가 안 되는 메일")).toBe(true);
		expect(await titles(v)).toEqual(before);
		g.open();
		await waitFor(v, `!${rowJs("회의 일정 변경")}`);
		await waitFor(v, `document.querySelector(".snack.bad")`);
		await waitFor(v, `!document.getAnimations().some(a => a.playState === "running" && a.effect.getTiming().iterations !== Infinity)`);
		expect(await titles(v)).toEqual(before.filter(t => t !== "회의 일정 변경"));
		expect(await still(v, "처리가 안 되는 메일")).toBe(true);
	}, 30_000);

	test("삭제 with the original: the row stays while the hub works, then folds away", async () => {
		for (const m of mails) if (m.key === "fx-b") m.trashOriginal = true;
		const g = hold();
		const v = await openList(1280, 800);
		await tick(v, "회의 일정 변경");
		await pickBar(v, "삭제");
		await confirmYes(v);
		await posted(1);
		expect(posts[0]!.path).toBe("/api/mail/delete-original");
		expect(await still(v, "회의 일정 변경")).toBe(true);
		expect(await ev<unknown[]>(v, `[document.querySelector('#mbox-bar [data-k="mail-trash"]').disabled, document.querySelector('#mbox-bar [data-k="mail-trash"]').getAttribute("aria-busy")]`)).toEqual([true, "true"]);
		g.open();
		await waitFor(v, `!${rowJs("회의 일정 변경")}`);
	}, 30_000);

	test("삭제 in dotz only (a mailbox that cannot trash): the row stays until the hub answers, then folds away", async () => {
		const g = hold();
		const v = await openList(1280, 800);
		await tick(v, "회사 메일");
		await pickBar(v, "삭제");
		await confirmYes(v);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/fx-acme/action", body: { action: "trash" } });
		expect(await still(v, "회사 메일")).toBe(true);
		expect(await ev<boolean>(v, `MAILS.has("mail:fx-acme")`)).toBe(true);
		g.open();
		await waitFor(v, `!${rowJs("회사 메일")}`);
	}, 30_000);

	test("the ⋯ 삭제 of one row: the row stays and says it is busy until the hub deleted the mail, then folds away", async () => {
		const g = hold();
		const v = await openList(1280, 800);
		await run(v, `mailDelete("mail:fx-c")`);
		await confirmYes(v);
		await posted(1);
		expect(posts[0]).toEqual({ path: "/api/mail/fx-c", body: null });
		expect(await still(v, "견적서 보내드립니다")).toBe(true);
		expect(await ev<boolean>(v, `${rowJs("견적서 보내드립니다")}.getAttribute("aria-busy") === "true" && MAILS.has("mail:fx-c")`)).toBe(true);
		g.open();
		await waitFor(v, `!${rowJs("견적서 보내드립니다")}`);
	}, 30_000);

	describe("a button held busy stays busy when the list repaints before the hub answers", () => {
		let arrived = 0;
		// A real cause of a repaint: the next read of the hub brings another mail (and, with `change`, a new card for a mail already shown), so the signature of the list moves.
		const repaint = async (v: View, change?: (m: Mail[]) => void) => {
			const title = `새로 온 메일 ${++arrived}`;
			change?.(mails);
			mails.unshift({ key: `fx-new${arrived}`, subject: title, from: "New <new@example.com>", at: ago(0.1), summary: "방금 온 메일이에요.", read: false, can: CAN });
			await run(v, `convLoad()`);
			await waitFor(v, `!!${rowJs(title)}`);
		};
		// Counts the page's own writes to /api/mail/…, so a second press is seen at the moment it leaves the page, not when the hub gets to it.
		const countWrites = (v: View) => run(v, `window.__writes = 0; const f = window.fetch; window.fetch = (u, o) => { if (o && o.method && o.method !== "GET" && String(u).startsWith("/api/mail/")) window.__writes++; return f(u, o); }`);
		const writes = (v: View) => ev<number>(v, `window.__writes`);
		const busyOf = (v: View, js: string) => ev<unknown[]>(v, `[${js}.disabled, ${js}.getAttribute("aria-busy")]`);

		test("the bar's 보관: the list draws again, the new button is busy too, a second press sends nothing", async () => {
			const g = hold();
			const v = await openList(1280, 800);
			await tick(v, "회의 일정 변경");
			await countWrites(v);
			await run(v, `${bar(v, "보관")}.click()`);
			await posted(1);
			await run(v, `window.__was = ${bar(v, "보관")}`);
			await repaint(v);
			expect(await ev<boolean>(v, `${bar(v, "보관")} !== window.__was`)).toBe(true);
			expect(await busyOf(v, bar(v, "보관"))).toEqual([true, "true"]);
			await run(v, `${bar(v, "보관")}.click()`);
			expect(await writes(v)).toBe(1);
			g.open();
			await waitFor(v, `!${rowJs("회의 일정 변경")}`);
			expect(await archivedOf(v, "fx-b")).toBe(true);
			expect(posts.length).toBe(1);
			expect(await ev<number>(v, `document.querySelectorAll("#mbox-bar [aria-busy]").length`)).toBe(0);
		}, 30_000);

		test("the bar's 삭제 during a 삭제 with the original: the new button is busy, a second press asks nothing, and it comes back when the hub answered", async () => {
			for (const m of mails) if (m.key === "fx-b" || m.key === "fx-c") m.trashOriginal = true;
			const g = hold();
			const v = await openList(1280, 800);
			const del = `document.querySelector('#mbox-bar [data-k="mail-trash"]')`;
			await tick(v, "회의 일정 변경"); await tick(v, "견적서 보내드립니다");
			await pickBar(v, "삭제");
			await confirmYes(v);
			await posted(1);
			await run(v, `window.__was = ${del}`);
			await repaint(v);
			expect(await ev<boolean>(v, `${del} !== window.__was`)).toBe(true);
			expect(await busyOf(v, del)).toEqual([true, "true"]);
			await run(v, `${del}.click()`);
			expect(await ev<boolean>(v, `!!document.querySelector("dialog[open]")`)).toBe(false);
			g.open();
			await waitFor(v, `!${rowJs("회의 일정 변경")} && !${rowJs("견적서 보내드립니다")}`);
			expect(posts.map(p => p.path)).toEqual(["/api/mail/delete-original"]);
			expect(await ev<number>(v, `document.querySelectorAll("#mbox-bar [aria-busy]").length`)).toBe(0);
		}, 30_000);

		test("a row's ⋯ 삭제: the row drawn again is busy, its ⋯ takes no second press, and both come back when the hub answered", async () => {
			const g = hold();
			const v = await openList(1280, 800);
			const row = rowJs("견적서 보내드립니다"), more = `${row}.querySelector('[data-k="mail-menu"]')`;
			await countWrites(v);
			await run(v, `${more}.click()`);
			await waitFor(v, `document.querySelector(".menu .mi")`);
			await run(v, `${moreItem("삭제")}.click()`);
			await confirmYes(v);
			await posted(1);
			expect(await busyOf(v, more)).toEqual([true, "true"]);
			await run(v, `window.__was = ${row}`);
			await repaint(v, all => { for (const m of all) if (m.key === "fx-c") m.summary = "견적서를 다시 보냈어요. 검토 후 말씀해 주세요."; });
			expect(await ev<boolean>(v, `${row} !== window.__was`)).toBe(true);
			expect(await ev<string | null>(v, `${row}.getAttribute("aria-busy")`)).toBe("true");
			expect(await busyOf(v, more)).toEqual([true, "true"]);
			await run(v, `${more}.click()`);
			expect(await ev<boolean>(v, `!!document.querySelector(".menu .mi")`)).toBe(false);
			expect(await writes(v)).toBe(1);
			g.open();
			await waitFor(v, `!${row}`);
			expect(posts.length).toBe(1);
		}, 30_000);
	});

	describe("답장 안 함 in 답장 필요", () => {
		const owe = () => { for (const m of mails) if (["fx-a", "fx-b", "fx-fail"].includes(m.key)) { m.reply = "needs"; m.archived = false; } };
		const replyOf = (v: View, key: string) => ev<string>(v, `MAILS.get("mail:${key}").reply`);

		test("the row stays until the hub answers, then folds away", async () => {
			owe();
			const g = hold();
			const v = await openList(1280, 800);
			await folder(v, "owed");
			await tick(v, "회의 일정 변경");
			await pickBar(v, "답장 안 함");
			await posted(1);
			expect(posts[0]!.path).toBe("/api/mail/fyi");
			expect(await still(v, "회의 일정 변경")).toBe(true);
			expect(await replyOf(v, "fx-b")).toBe("needs");
			g.open();
			await waitFor(v, `!${rowJs("회의 일정 변경")}`);
			expect(await replyOf(v, "fx-b")).toBe("fyi");
		}, 30_000);

		test("a refusal keeps the row and loses none", async () => {
			owe(); fyiFails = true;
			const g = hold();
			const v = await openList(1280, 800);
			await folder(v, "owed");
			const before = await titles(v);
			await tick(v, "회의 일정 변경");
			await pickBar(v, "답장 안 함");
			await posted(1);
			expect(await still(v, "회의 일정 변경")).toBe(true);
			g.open();
			await waitFor(v, `document.querySelector(".snack.bad")`);
			expect(await still(v, "회의 일정 변경")).toBe(true);
			expect(await titles(v)).toEqual(before);
			expect(await replyOf(v, "fx-b")).toBe("needs");
		}, 30_000);
	});
});

describe("the mail column's corner on a wide screen", () => {
	const rect = (sel: string) => `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; })()`;
	const still = (v: View) => waitFor(v, `document.getAnimations().length === 0`);

	test("at 1280 the round button, the folded bar and the open sheet end at the list column's right edge; the sheet's bottom is the bar's", async () => {
		const v = await openList(1280, 420);
		await still(v);
		const col = await ev<any>(v, rect("#mon-tl"));
		const fab = await ev<any>(v, rect(".mbox-fab"));
		expect(Math.abs(fab.r - col.r)).toBeLessThanOrEqual(1);
		await run(v, `const t = document.querySelector("#mon-timeline"); t.scrollTop = t.scrollHeight`);
		const last = await ev<number>(v, `(() => { const rs = [...document.querySelectorAll("#mon-tl > .mr")]; return rs[rs.length - 1].getBoundingClientRect().bottom; })()`);
		expect(last).toBeLessThanOrEqual(fab.t);   // at the list's end the button covers no row
		await run(v, `document.querySelector(".mbox-fab").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet")`);
		await still(v);
		const open = await ev<any>(v, rect(".mbox-sheet"));
		await run(v, `document.querySelector(".mbox-sheet .mbox-min").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet").classList.contains("min")`);
		await still(v);
		const bar = await ev<any>(v, rect(".mbox-sheet"));
		expect(Math.abs(open.r - bar.r)).toBeLessThanOrEqual(1);
		expect(Math.abs(open.b - bar.b)).toBeLessThanOrEqual(1);
		expect(Math.abs(bar.r - col.r)).toBeLessThanOrEqual(1);
	}, 30_000);

	test("at 1280 the 확인 대기 view draws no round button over its draft cards", async () => {
		const v = await openList(1280, 800);
		await folder(v, "pending");
		expect(await ev(v, `[document.querySelectorAll(".mbox-fab").length, document.querySelectorAll(".mbox-fab-gap").length]`)).toEqual([0, 0]);
	}, 30_000);

	test("at 390 the round button, the folded bar and the open sheet are where they were", async () => {
		const v = await openList(390, 844);
		await still(v);
		expect((await ev<any>(v, rect(".mbox-fab"))).r).toBe(390 - 16);
		await run(v, `document.querySelector(".mbox-fab").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet")`);
		await still(v);
		const open = await ev<any>(v, rect(".mbox-sheet"));
		expect([open.l, open.r, open.t, open.b]).toEqual([0, 390, 0, 844]);
		await run(v, `document.querySelector(".mbox-sheet .mbox-min").click()`);
		await waitFor(v, `document.querySelector(".mbox-sheet").classList.contains("min")`);
		await still(v);
		const bar = await ev<any>(v, rect(".mbox-sheet"));
		expect([bar.l, bar.r]).toEqual([0, 360]);
	}, 30_000);

	test("at 1280 an open mail's conversation column is the list's column, and its text sits as far inside as in the general chat", async () => {
		const v = await openList(1280, 800);
		await still(v);
		const col = await ev<any>(v, rect("#mon-tl"));
		await openMail(v, "회의 일정 변경");
		await still(v);
		const box = await ev<any>(v, rect("#v-chat .chatbox"));
		expect([box.l, box.r]).toEqual([col.l, col.r]);   // the column itself stays where the list's column is
		const inset = (b: any, t: any) => [t.l - b.l, b.r - t.r];
		const mail = inset(box, await ev<any>(v, rect("#tl")));
		const g = await hub.view({ width: 1280, height: 800 });
		await g.navigate(`${hub.origin}/#chat`);
		await waitFor(g, `typeof go === "function" && current === "chat" && document.querySelector("#tl") && document.querySelector("#v-chat .chatbox")`);
		await still(g);
		const chat = inset(await ev<any>(g, rect("#v-chat .chatbox")), await ev<any>(g, rect("#tl")));
		expect(mail).toEqual(chat);
	}, 30_000);
});
