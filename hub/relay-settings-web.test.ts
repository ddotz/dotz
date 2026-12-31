import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fakeHub, json, on } from "./test-web.ts";

// 설정 while a messenger-only computer is the chosen one (web/js/44-relay-settings.js), on the real page. The fake hub is this computer's gateway: its own
// settings carry values that must never show, every write to them is recorded, and the other computer is the relay's /settings with the answers a test lets it give.
const T = "relay:jandi:work", RELAY = "/api/relay/jandi/work";
const WORK = { name: "컴퓨터A", url: "/#chat/relay:jandi:work", self: false, online: true, via: "jandi", key: "work", note: "" };
const OWN_MODEL = "Home Only 9";
const SHOTS = process.env.RELAY_SETTINGS_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const NAMED = (...ids: string[]) => ids.map(id => ({ id, name: id.toUpperCase() }));
const there = () => ({
	v: 1, at: Date.now(), re: "00000000", version: "v1.2.3",
	models: { orchestrator: { model: "acme/one", thinking: "high" }, lanes: { model: "acme/one", thinking: "medium" }, workers: { model: "acme/two", thinking: "low" } },
	choices: [["acme/one", "One 1.0", "One", 0, 0], ["acme/two", "Two 2.0", "Two", 0, 0]],
	levels: [["low", "medium", "high"]],
	media: { config: { provider: "google-flow", flowImageModel: "img-a", flowVideoModel: "vid-a", gptImageModel: "gpt-a" }, providers: NAMED("google-flow"), flowImageModels: NAMED("img-a", "img-b"), flowVideoModels: NAMED("vid-a"), gptImageModels: NAMED("gpt-a") },
	notify: { ask: true, alert: true, result: true, news: false, conv: true, log: false },
	update: { auto_check: true, auto_apply: false },
});
type Ask = { op: string; key?: string; value?: any; id: string };
let answer: (ReturnType<typeof there> & { error?: string; force?: number }) | null, supported: boolean, asked: Ask | undefined, asks: Ask[], writes: string[], n = 0;
/** That computer answers the last request: `set` changes its values first, `refused` says why it did not. */
const reply = (set?: (v: ReturnType<typeof there>) => void, refused: { error?: string; force?: number } = {}) => {
	const v = answer ?? there();
	set?.(v);
	const { error: _e, force: _f, ...kept } = v;
	answer = { ...kept, at: Date.now(), re: asked!.id, ...refused };
	asked = undefined;
};
const OWN_MODELS = { orchestrator: { model: "home/nine", thinking: "low" }, lanes_default: { model: "home/nine", thinking: "low" }, workers: { model: "home/nine", thinking: "low" }, lanes: [], thinking_levels: ["low"], available: [{ selector: "home/nine", name: OWN_MODEL, provider: "home" }], pickable: [{ selector: "home/nine", name: OWN_MODEL, provider: "home" }] };
const hub = fakeHub({
	api: async (req, url) => {
		const p = url.pathname;
		if (p === `${RELAY}/settings`) {
			if (req.method === "GET") return json({ settings: answer, supported, known: true, ...(asked ? { asked_at: Date.now(), waiting: true } : {}) });
			const ask = { ...((await req.json()) as Omit<Ask, "id">), id: String(++n).padStart(8, "0") };
			asks.push(ask);
			asked = ask;
			return json({ sent: true, id: ask.id });
		}
		if (p.startsWith(RELAY)) return json(p.endsWith("/status") ? { snapshot: null } : []);
		if (req.method !== "GET" && !p.startsWith("/api/push/presence")) writes.push(`${req.method} ${p}`);
		if (p === "/api/peers") return json([{ name: "컴퓨터B", self: true, online: true, url: hub.origin }, WORK]);
		if (p === "/api/models") return json(OWN_MODELS);
		if (p === "/api/push/classes") return json({ classes: { ask: false, alert: false, result: false, news: true, conv: false, log: true } });
		if (p === "/api/update") return json({ boot: "1", running: { release: "9.9.9", commit: { short: "abc" } }, disk: { release: "9.9.9", commit: { short: "abc" } }, lastCheck: null, job: null, busy: [], settings: { auto_check: false, auto_apply: true } });
		return undefined;
	},
});
const view = await hub.view({ width: 390, height: 844 });
const { waitFor, ev, run } = on(view);
afterAll(() => hub.stop());
beforeEach(() => {
	[answer, supported, asked, asks, writes] = [there(), true, undefined, [], []];
});
afterEach(() => run("localStorage.clear(); sessionStorage.clear()"));

const box = (id = "settings") => `document.querySelector("#v-${id}")`;
const text = (id?: string) => ev<string>(`${box(id)}.textContent`);
/** The page reads that computer's answer now, not at its next poll. */
const read = () => run(`rvsRead(${JSON.stringify(T)})`);
const reload = async () => {
	await run(`window.beforeReload = true`);
	await view.reload();
	for (const end = Date.now() + 10_000; Date.now() < end; ) {
		if (await view.evaluate("!window.beforeReload").catch(() => false)) return;
		await new Promise(r => setImmediate(r));
	}
	throw new Error("reload timeout");
};
async function choose(width = 390) {
	await view.navigate("about:blank");
	await view.navigate(`${hub.origin}/`);
	await view.resize(width, width < 1000 ? 844 : 900);
	await waitFor(`PR.list.length === 2`);
	await run(`relayShow(${JSON.stringify(T)}, "컴퓨터A", "home")`);
	await waitFor(`current === "home" && relayCur() === ${JSON.stringify(T)}`);
}
const settle = async () => {
	await waitFor(`${box()}.textContent.includes("컴퓨터A 설정")`);
	if (asked) reply();
	await read();
	await waitFor(`${box()}.querySelector("[data-role=lanes]")`);
};
const openSettings = async (width?: number) => {
	await choose(width);
	await run(`document.querySelector("#nav [data-view=settings]").click()`);
	await waitFor(`current === "settings" && typeof rvsRead === "function"`);
	await waitFor(`rvsOf(${JSON.stringify(T)}).asked > 0`);
	await settle();
};
const pick = async (sel: string, label: string) => {
	await run(`document.querySelector(${JSON.stringify(sel)}).click()`);
	await waitFor(`document.querySelector(".menu")`);
	await run(`[...document.querySelectorAll(".menu .mi")].find(m => m.textContent.trim().startsWith(${JSON.stringify(label)})).click()`);
};
const waiting = () => waitFor(`!!document.querySelector(".view:not([hidden]) .note[role=status]")`);
const LANE_LEVEL = `#v-settings [data-role=lanes] .st2-ctl-row:nth-child(2) .sel`;

describe("every way into 설정 while another computer is chosen", () => {
	const PAGES = ["harness", "models", "accounts", "usage", "context", "discord", "jandi", "slack", "telegram", "messengers", "devices", "webaccess", "skills", "plugins", "runtime", "schedules", "custom"];
	test("the tab, each settings page, a typed address and a reload all open that computer's settings, never this one's", async () => {
		await openSettings();
		const mine = async (id = "settings") => {
			const t = await text(id);
			expect([id, t.includes("컴퓨터A 설정"), t.includes(OWN_MODEL), t.includes("9.9.9")]).toEqual([id, true, false, false]);
		};
		await mine();
		for (const page of PAGES) {
			await run(`go("home"); go(${JSON.stringify(page)})`);
			expect(await ev<string>(`[current, location.hash].join()`)).toBe("settings,#settings");
			await mine();
		}
		for (const page of ["notifications", "update", "display"]) {
			await run(`go(${JSON.stringify(page)})`);
			await waitFor(`current === ${JSON.stringify(page)}`);
			await mine(page);
		}
		await run(`location.hash = "#accounts"`);
		await waitFor(`current === "settings"`);
		await mine();
		await reload();
		await waitFor(`typeof rvsRead === "function" && current === "settings" && PR.list.length === 2 && ${box()}.querySelector("[data-role=lanes]")`);
		await mine();
		expect(await ev<string>(`document.querySelector("#brand-name").textContent`)).toBe("컴퓨터A");
		expect(writes).toEqual([]);
	});

	test("picking this computer again shows and keeps its own settings, after a reload too", async () => {
		await openSettings();
		await run(`document.querySelector('#v-settings [data-k="relay-leave"]').click()`);
		await waitFor(`!relayCur() && ${box()}.textContent.includes(${JSON.stringify(OWN_MODEL)})`);
		expect(await text()).not.toContain("컴퓨터A");
		await reload();
		await waitFor(`typeof PR === "object" && PR.list.length === 2 && current === "settings" && ${box()}.textContent.includes(${JSON.stringify(OWN_MODEL)})`);
		expect(await ev<string>(`relayCur()`)).toBe("");
	});
});

describe("changing a setting there", () => {
	test("a level is sent to that computer, reads as sent and keeps the old value until that computer says it is made; this computer's API gets nothing", async () => {
		await openSettings();
		await pick(LANE_LEVEL, "높음");
		await waiting();
		expect(asks.at(-1)).toMatchObject({ op: "set", key: "model", value: { target: "lanes", thinking: "high" } });
		expect(await ev<string>(`document.querySelector(${JSON.stringify(LANE_LEVEL)}).value`)).toBe("medium");
		expect(await ev<number>(`document.querySelectorAll("body > .snack").length`)).toBe(0);
		reply(v => (v.models.lanes.thinking = "high"));
		await read();
		await waitFor(`document.querySelector(${JSON.stringify(LANE_LEVEL)}).value === "high" && !document.querySelector("#v-settings .note")`);
		await waitFor(`document.querySelector("body > .snack")?.textContent.includes("컴퓨터A에서 바꿨어요")`);
		expect(writes).toEqual([]);
	});

	test("앱 알림 and 업데이트 switches and the image model go the same way", async () => {
		await openSettings();
		await run(`go("notifications")`);
		await waitFor(`document.querySelector('#v-notifications [data-notify=news] .hs-sw')`);
		await run(`document.querySelector('#v-notifications [data-notify=news] .hs-sw').click()`);
		await waiting();
		expect(asks.at(-1)).toMatchObject({ key: "notify", value: { news: true } });
		reply(v => (v.notify.news = true));
		await read();
		await waitFor(`document.querySelector('#v-notifications [data-notify=news] .hs-sw').getAttribute("aria-checked") === "true"`);
		await run(`go("update")`);
		await waitFor(`current === "update" && document.querySelectorAll("#v-update .hs-sw").length === 2`);
		await run(`document.querySelectorAll("#v-update .hs-sw")[1].click()`);
		await waiting();
		expect(asks.at(-1)).toMatchObject({ key: "update", value: { auto_apply: true } });
		reply(v => (v.update.auto_apply = true));
		await read();
		await waitFor(`document.querySelectorAll("#v-update .hs-sw")[1].getAttribute("aria-checked") === "true"`);
		await run(`go("settings")`);
		await waitFor(`current === "settings" && document.querySelector('#v-settings [data-media-picker="flow-image"]')`);
		await pick(`#v-settings [data-media-picker="flow-image"]`, "IMG-B");
		await waiting();
		expect(asks.at(-1)).toMatchObject({ key: "media", value: { flowImageModel: "img-b" } });
		expect(writes).toEqual([]);
	});

	test("a refusal shows that computer's reason as an error and the value it still has", async () => {
		await openSettings();
		await pick(LANE_LEVEL, "높음");
		await waiting();
		reply(undefined, { error: "그 모델은 쓸 수 없어요" });
		await read();
		await waitFor(`document.querySelector("#v-settings .note.err")?.textContent.includes("그 모델은 쓸 수 없어요")`);
		expect(await ev<string>(`document.querySelector(${JSON.stringify(LANE_LEVEL)}).value`)).toBe("medium");
		expect(await ev<boolean>(`[...document.querySelectorAll("body > .snack")].some(n => n.textContent.includes("바꿨어요"))`)).toBe(false);
	});

	test("with no answer in two minutes it says so as an error, never as saved", async () => {
		await openSettings();
		await pick(LANE_LEVEL, "높음");
		await waiting();
		await run(`{ const now = Date.now; Date.now = () => now() + 121_000; }`);
		await read();
		await waitFor(`document.querySelector("#v-settings .note.err")?.textContent.includes("답이 없어서")`);
		expect(await ev<string>(`document.querySelector(${JSON.stringify(LANE_LEVEL)}).value`)).toBe("medium");
		reply(v => (v.models.lanes.thinking = "high"));   // its answer comes after all
		await read();
		await waitFor(`document.querySelector(${JSON.stringify(LANE_LEVEL)}).value === "high" && !document.querySelector("#v-settings .note.err")`);
	});

	test("a model switch that computer calls costly asks the owner here, and goes again with his yes", async () => {
		await openSettings();
		await pick(`#v-settings [data-role=orchestrator] .sel`, "Two 2.0");
		await waitFor(`document.querySelector("dialog[open]")`);
		const yes = () => run(`document.querySelector("dialog[open] .dact .btn:last-child").click()`);
		await yes();
		await waiting();
		reply(undefined, { error: "big", force: 120_000 });
		await read();
		await waitFor(`document.querySelector("dialog[open]")?.textContent.includes("120")`);
		await yes();
		await waiting();
		expect(asks.at(-1)).toMatchObject({ key: "model", value: { target: "orchestrator", model: "acme/two", force: true } });
		expect(writes).toEqual([]);
	});
});

describe("what it does not carry", () => {
	test("logins, messengers, web access, devices and the rest keep their place and name the computer to change them on", async () => {
		for (const width of [390, 1280]) {
			await openSettings(width);
			const rows = await ev<string[]>(`[...document.querySelectorAll("#v-settings [data-there]")].map(r => r.querySelector(".hd").textContent)`);
			expect(rows).toEqual(expect.arrayContaining(["계정", "사용량과 월 한도", "컴퓨터 이름", "메신저", "웹 접속", "연결된 기기", "화면 공유", "작업 프로그램"]));
			expect(await ev<boolean>(`[...document.querySelectorAll("#v-settings [data-there]")].every(r => r.textContent.includes("컴퓨터A에서 직접 바꿔요") && !r.querySelector("button"))`)).toBe(true);
			if (SHOTS) for (const tab of width === 390 ? [""] : ["model", "approval", "alerts", "security", "system"]) {
				if (tab) await run(`ST2.tab = ${JSON.stringify(tab)}; renderSettings()`);
				await Bun.write(join(SHOTS, `settings-${width}${tab && `-${tab}`}.png`), await view.screenshot());
			}
		}
	});

	test("a computer on an older version says it needs an update and is asked nothing", async () => {
		[supported, answer] = [false, null];
		await choose();
		await run(`go("settings")`);
		await waitFor(`${box()}.textContent.includes("예전 버전이라")`);
		expect(await text()).toContain("업데이트하면");
		expect(await text()).not.toContain(OWN_MODEL);
		expect(await ev<string[]>(`[...${box()}.querySelectorAll("button")].map(b => b.dataset.k)`)).toEqual(["relay-leave", "relay-chat"]);
		expect([asks, writes]).toEqual([[], []]);
	});
});
