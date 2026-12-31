import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type FakeJandi, fakeJandi, type Gateway, seedProjects, SELF_CHAT_A, SELF_CHAT_B, startGateway, tailnetProxy } from "./test/relay-pair.ts";
import { on, type View } from "./test-web.ts";

// 컴퓨터A, reached only through the JANDI room, used from 컴퓨터B's web app: two real gateways, a fake JANDI between them, the real page (hub/test/relay-pair.ts).
// What a screen shows is compared with what 컴퓨터A itself answers, and every change is read back from 컴퓨터A.
const T = "relay:jandi:pca";
const SHOTS = process.env.RELAY_PAIR_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let jandi: FakeJandi, a: Gateway, b: Gateway, front: ReturnType<typeof tailnetProxy>, view: View, page: ReturnType<typeof on>;
type Own = { key: string; name: string; purpose?: string; record?: { title?: string; purpose?: string; pinned?: boolean } };
/** 컴퓨터A's projects as its own screen lists them. */
let own: Array<{ key: string; name: string }> = [];
const ownOf = async (): Promise<Own[]> => (await a.api<{ projects: Own[] }>("/api/custom")).projects.filter(p => !p.key.startsWith("builtin:"));
const onA = async (key: string) => (await ownOf()).find(p => p.key === key)!;

beforeAll(async () => {
	jandi = fakeJandi();
	[a, b] = await Promise.all([
		startGateway({ name: "pca", jandi, selfChat: SELF_CHAT_A, seed: data => seedProjects(data, { channel: 28, pinned: 4, session: 4 }) }),
		startGateway({ name: "pcb", jandi, selfChat: SELF_CHAT_B }),
	]);
	own = (await ownOf()).map(p => ({ key: p.key, name: p.record?.title || p.name }));
	front = tailnetProxy(b);
	view = new Bun.WebView({ width: 1280, height: 900 });
	page = on(view);
	await jandi.line(l => l.startsWith("[pca] #dotz-status.v1"), "컴퓨터A's first status");
	await view.navigate(`${front.url}/`);
	await page.waitFor(`typeof PR === "object" && PR.list.some(p => p.key === "pca")`, 15_000);
}, 60_000);
afterAll(async () => {
	view?.close();
	await Promise.all([a?.stop(), b?.stop()]);
	front?.stop();
	jandi?.stop();
});

const shot = async (name: string) => { if (SHOTS) await Bun.write(join(SHOTS, `${name}.png`), await view.screenshot()); };
const names = () => page.ev<string[]>(`[...document.querySelectorAll("#v-projects .pl-row .pl-n")].map(n => n.textContent)`);
/** 프로젝트 of 컴퓨터A, every page of the list unfolded. */
async function openList(): Promise<void> {
	await page.run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "projects")`);
	await page.waitFor(`current === "projects" && relayCur() === ${JSON.stringify(T)} && document.querySelector("#v-projects .pl-row")`, 15_000);
	await page.run(`if (typeof PJ === "object") { PJ.more = 999; PJ.view = "all"; PJ.q = ""; } renderProjects();`);
}
const openProject = async (name: string) => {
	await openList();
	await page.run(`[...document.querySelectorAll("#v-projects .pl-row")].find(r => r.querySelector(".pl-n").textContent === ${JSON.stringify(name)}).click()`);
	await page.waitFor(`current === "project" && PM.D && PM.D.record && PM.D.record.title === ${JSON.stringify(name)}`, 12_000);
};

describe("컴퓨터A's projects on 컴퓨터B", () => {
	test("all of them are listed: work channels, pinned folders, folders a session worked in, more than one line or thirty rows hold", async () => {
		expect(own.length).toBe(36);
		for (const kind of ["ch:", "/pinned-", "/worked-", "/homed"]) expect(own.some(p => p.key.includes(kind))).toBe(true);
		await openList();
		await page.waitFor(`document.querySelectorAll("#v-projects .pl-row").length >= ${own.length}`, 15_000).catch(() => {});   // the comparison below names what is missing
		const shown = new Set(await names());
		expect(own.filter(p => !shown.has(p.name)).map(p => p.name)).toEqual([]);
		await shot("list-1280");
	}, 40_000);

	test("each one opens its own project screen with what 컴퓨터A says about it, and nothing is asked of 컴퓨터B's own projects", async () => {
		const failed: string[] = [];
		front.seen.length = 0;
		for (const p of own) await openProject(p.name).catch(() => failed.push(`${p.key}: ${p.name}`));
		expect(failed).toEqual([]);
		expect(front.seen.filter(s => /^GET \/api\/(custom\/project|projects)/.test(s))).toEqual([]);
		await shot("project-1280");
	}, 300_000);

	test("the list has this computer's own search and filters, and neither it nor a project screen names the messenger", async () => {
		await openList();
		await page.run(`{ const q = document.querySelector("#pl-q"); q.value = "고정 폴더 2"; q.dispatchEvent(new Event("input")); }`);
		expect(await names()).toEqual(["고정 폴더 2"]);
		expect(await page.ev<string[]>(`[...document.querySelectorAll("#pl-chips [data-view]")].map(b => b.dataset.view)`)).toEqual(["all", "run", "need"]);
		await openProject("고정 폴더 2");
		expect(await page.ev<string>(`document.body.innerText`)).not.toMatch(/잔디|JANDI|읽기 전용/);
		expect(await page.ev<string>(`document.querySelector("#brand-name").textContent`)).toBe("컴퓨터A");
	}, 30_000);

	test("on a phone, after a reload, 컴퓨터A is still the chosen computer and its projects still open", async () => {
		await openList();
		await view.resize(390, 844);
		await page.run(`window.beforeReload = true`);
		await view.reload();
		for (const end = Date.now() + 15_000; Date.now() < end; ) {
			if (await view.evaluate("!window.beforeReload").catch(() => false)) break;
			await new Promise(r => setImmediate(r));
		}
		await page.waitFor(`typeof RELAY === "object" && relayCur() === ${JSON.stringify(T)}`, 15_000);
		await openProject(own.at(-1)!.name);
		await shot("project-390");
		await openList();
		await shot("list-390");
		await view.resize(1280, 900);
	}, 60_000);
});

describe("a change made on 컴퓨터B", () => {
	test("a description typed on the project screen is what 컴퓨터A then has, and the list shows it without waiting for the half-hourly status", async () => {
		const p = own.find(x => x.key.includes("/pinned-"))!;
		await openProject(p.name);
		await page.run(`rvpAsk(PM.key, { op: "set", field: "purpose", value: "컴퓨터B에서 고친 설명이에요" }).then(pmLoad)`);
		await page.waitFor(`PM.D.record.purpose === "컴퓨터B에서 고친 설명이에요"`, 15_000);
		expect((await onA(p.key)).record?.purpose).toBe("컴퓨터B에서 고친 설명이에요");
		await openList();
		await page.waitFor(`[...document.querySelectorAll("#v-projects .pl-row")].some(r => r.textContent.includes("컴퓨터B에서 고친 설명이에요"))`, 20_000);
	}, 60_000);

	test("while the room swallows the request the screen says it was sent and keeps saying the old value, never that it is done", async () => {
		const p = own.find(x => x.key.includes("/worked-"))!;
		await openProject(p.name);
		jandi.state.lost = true;
		await page.run(`rvpAsk(PM.key, { op: "set", field: "purpose", value: "사라진 요청" }).then(pmLoad)`);
		await page.waitFor(`document.querySelector("#v-project").textContent.includes(TX("relay.write_sent", { pc: "컴퓨터A" }))`, 10_000);
		expect(await page.ev<string>(`PM.D.record.purpose || ""`)).not.toBe("사라진 요청");
		expect((await onA(p.key)).record?.purpose).toBeUndefined();
		jandi.state.lost = false;
	}, 40_000);
});

describe("a change made on 컴퓨터A", () => {
	test("reaches the list open on 컴퓨터B within a couple of minutes, not half an hour", async () => {
		await openList();
		await page.waitFor(`document.querySelectorAll("#v-projects .pl-row").length >= ${own.length}`, 15_000);
		await a.api("/api/projects", { method: "PUT", body: JSON.stringify({ key: "ch:900003", title: "컴퓨터A에서 바꾼 이름" }) });
		await page.waitFor(`[...document.querySelectorAll("#v-projects .pl-n")].some(n => n.textContent === "컴퓨터A에서 바꾼 이름")`, 110_000);
	}, 120_000);
});

describe("컴퓨터A's settings on 컴퓨터B", () => {
	test("설정 opens 컴퓨터A's and an alert switch turned there is turned on 컴퓨터A, not on 컴퓨터B", async () => {
		const classes = async (g: Gateway) => (await g.api<{ classes: Record<string, boolean> }>("/api/push/classes")).classes;
		const [wasA, wasB] = [await classes(a), await classes(b)];
		await page.run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "notifications")`);
		await page.waitFor(`current === "notifications" && document.querySelector('#v-notifications [data-notify=news] .hs-sw') && document.querySelector("#v-notifications").textContent.includes("컴퓨터A 설정")`, 20_000);
		await page.run(`document.querySelector('#v-notifications [data-notify=news] .hs-sw').click()`);
		await page.waitFor(`document.querySelector('#v-notifications [data-notify=news] .hs-sw').getAttribute("aria-checked") === "${!wasA.news}"`, 15_000);
		expect(await classes(a)).toEqual({ ...wasA, news: !wasA.news });
		expect(await classes(b)).toEqual(wasB);
	}, 60_000);
});
