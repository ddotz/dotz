import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ev, fakeHub, inbox, json, run, waitFor, type View } from "./test-web.ts";

const SHOTS = process.env.ACCOUNTS_HARNESS_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

type Harness = { id: string; name: string; roles: string[]; kind: "store" } | { id: string; name: string; roles: string[]; kind: "own"; login: { checked: boolean; ready: boolean; accounts: number; command: string } };
const BOTH = ["orchestrator", "lanes"];
const agy = (ready: boolean): Harness => ({ id: "agy", name: "Antigravity", roles: BOTH, kind: "own", login: { checked: true, ready, accounts: ready ? 1 : 0, command: "agy" } });
const store = (id: string, name: string, roles: string[]): Harness => ({ id, name, roles, kind: "store" });
const claudeLogin = (via: string) => ({ id: "anthropic", name: "Claude 구독", auth: "oauth", account: "me@example.com", models: 3, in_use: false, can_login: true, can_add_account: true, can_logout: true, via });
const openaiKey = (via: string) => ({ id: "openai", name: "OpenAI", auth: "api_key", masked: "sk-…abcd", models: 2, in_use: false, can_login: false, can_logout: true, via });
const ompAccounts = { mode: "auto", chosen: null, accounts: [], rules: {}, rules_text: [], script: { path: null, timeout_ms: 5000, every_minutes: 5, last: null },
	providers: [{ id: "anthropic", name: "Claude 구독", auth: "oauth", multi: true, can_add: true, can_pin: false, can_delete: false, accounts: [{ name: "me@example.com", label: "me@example.com", order: 1, current: true, pinned: false, picked: false, blocked: null, blocked_until: null, blocked_tag: null, windows: [] }] }] };

const limit = (group: string, window: string, label: string, remaining: number) => ({ id: `agy:${group}:${window}`, label: `${group} ${label}`, window, used: 100 - remaining, limit: 100, remaining, unit: "percent", resets_at: null, status: "ok" });
const claudeCode: Harness = { id: "claude", name: "Claude Code", roles: BOTH, kind: "own", login: { checked: true, ready: true, accounts: 1, command: "claude auth login" } };
const claudeLimit = { id: "anthropic:5h", label: "Claude 5 Hour", window: "5h", used: 38, limit: 100, remaining: 62, unit: "percent", resets_at: null, status: "ok" };
const quota = { fetched_at: 1, providers: [{ provider: "anthropic", account: "me@example.com", limits: [claudeLimit] }, { provider: "agy", name: "Antigravity", limits: [limit("Gemini", "5h", "5시간 한도", 81), limit("Gemini", "7d", "7일 한도", 91)] }], unavailable: [] };
let loginVia = "omp";
let harnesses: Harness[] | undefined;
let providers: object[] = [];
const calls = inbox<[string, string]>();
const hub = fakeHub({
	stream: "fake",
	api: (req, url) => {
		const p = url.pathname;
		if (p === "/api/history") return json({ target: url.searchParams.get("target"), events: [] });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations" || p === "/api/monitors" || p === "/api/integrations") return json({ items: [] });
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		if (p === "/api/runtimes/agy/login") {
			calls.push([req.method, p]);
			harnesses = [agy(true), store("omp", "omp", [])];
			return json({ id: "agy", checked: true, ready: true, accounts: 1, command: "agy" });
		}
		if (p === "/api/update" || p === "/api/runtimes") return json({ error: "stub" }, 500);
		if (p === "/api/providers") return json({ providers, ...(harnesses ? { harnesses, login_via: loginVia } : {}) });
		if (p === "/api/quota") return json(quota);
		if (p === "/api/accounts") return json(ompAccounts);
	},
});
afterEach(() => hub.release());
afterAll(() => hub.stop());

async function open(width: number, hs: Harness[] | undefined, provs: object[], screen = "accounts"): Promise<View> {
	harnesses = hs;
	providers = provs;
	calls.length = 0;
	const v = await hub.view({ width, height: 844 });
	const opened = hub.nextStream();
	await v.navigate(`${hub.origin}/`);
	await opened;
	await waitFor(v, `typeof NT !== "undefined" && NT.loaded && S`);
	await run(v, `if (dotzTheme.get() === "dark") dotzTheme.toggle(); go(${JSON.stringify(screen)})`);
	if (screen === "accounts") await waitFor(v, `current === "accounts" && ACC && P && document.querySelector("#accounts .list")`);
	return v;
}
const shot = async (v: View, name: string) => {
	if (!SHOTS) return;
	await waitFor(v, `document.getAnimations().every(a => a.playState !== "running")`);
	await Bun.write(join(SHOTS, name), await v.screenshot());
};
const HEADS = `[...document.querySelectorAll("#accounts [data-harness]")].map(n => [n.dataset.harness, n.querySelector(".hd").textContent, n.querySelector(".sup").textContent])`;
const OWN = `document.querySelector('#accounts [data-harness="agy"]')`;
const groupOf = (prov: string) => `(() => { let n = document.querySelector('#accounts [data-prov-conn="${prov}"]'); while (n && !n.dataset.harness) n = n.previousElementSibling || n.parentElement; return n && n.dataset.harness; })()`;

for (const width of [390, 1280]) {
	test(`${width}px: on agy the 계정 screen leads with agy's own login, and the Claude login sits under omp, named as the helper store`, async () => {
		const v = await open(width, [agy(true), store("omp", "omp", [])], [claudeLogin("omp")]);
		await shot(v, `agy-${width}.png`);
		expect(await ev(v, HEADS)).toEqual([["agy", "Antigravity", "어시스턴트·세션 사용 중"], ["omp", "omp", "요약이나 번역 같은 짧은 작업에 써요"]]);
		expect(await ev(v, `[...${OWN}.querySelectorAll(".tag")].map(t => t.textContent)`)).toEqual(["로그인됨"]);
		expect(await ev(v, groupOf("anthropic"))).toBe("omp");
		await waitFor(v, `${OWN}.querySelectorAll(".prow-lim").length === 2`);
		expect(await ev(v, `[...${OWN}.querySelectorAll(".prow-lim")].map(n => [n.querySelector(".k").textContent, n.querySelector(".v").textContent])`)).toEqual([["Gemini 5시간 한도", "81% 남음"], ["Gemini 7일 한도", "91% 남음"]]);
		expect(await ev(v, `[...document.querySelectorAll("#accounts [data-prov-add]")].map(b => b.closest("[data-harness]")?.dataset.harness ?? "bar")`)).toEqual(["omp"]);
		expect(await ev(v, `document.querySelector("#accounts .tools-bar .sup").textContent`)).toBe("2개 연결");
		expect(await ev(v, `document.documentElement.scrollWidth <= innerWidth`)).toBe(true);
	});
}

test("a signed-out agy says 로그인 필요, 로그인 opens the terminal with its login command, and 로그인 확인 reads the login again", async () => {
	const v = await open(390, [agy(false), store("omp", "omp", [])], [claudeLogin("omp")]);
	await shot(v, "agy-signed-out-390.png");
	expect(await ev(v, `[...${OWN}.querySelectorAll(".tag")].map(t => [t.textContent, t.classList.contains("warn")])`)).toEqual([["로그인 필요", true]]);
	expect(await ev(v, `[...${OWN}.querySelectorAll("button")].map(b => b.textContent || b.getAttribute("aria-label"))`)).toEqual(["로그인", "로그인 확인"]);
	await run(v, `window.__shell = []; openShell = o => { __shell.push(o.command); }; ${OWN}.querySelectorAll("button")[0].click()`);
	expect(await ev(v, `__shell`)).toEqual(["agy"]);
	await run(v, `${OWN}.querySelectorAll("button")[1].click()`);
	await waitFor(v, `${OWN}.querySelector(".tag").textContent === "로그인됨"`);
	expect(calls.some(([m, p]) => m === "GET" && p === "/api/runtimes/agy/login")).toBe(true);
});

test("Claude Code's card shows the Claude limits the usage read already holds", async () => {
	const v = await open(390, [claudeCode, store("omp", "omp", [])], [claudeLogin("omp")]);
	const CARD = `document.querySelector('#accounts [data-harness="claude"]')`;
	await waitFor(v, `${CARD}.querySelectorAll(".prow-lim").length === 1`);
	await shot(v, "claude-390.png");
	expect(await ev(v, `[...${CARD}.querySelectorAll(".prow-lim")].map(n => [n.querySelector(".k").textContent, n.querySelector(".v").textContent])`)).toEqual([["5시간", "62% 남음"]]);
	expect(await ev(v, `[...${CARD}.querySelectorAll(".tag")].map(t => t.textContent)`)).toEqual(["로그인됨"]);
});

test("a harness that keeps the logins itself heads its own providers: OmO for the assistant, omp for the sessions", async () => {
	const v = await open(390, [store("omo", "OmO", ["orchestrator"]), store("omp", "omp", ["lanes"])], [claudeLogin("omo"), openaiKey("omp")]);
	await shot(v, "mixed-390.png");
	expect(await ev(v, HEADS)).toEqual([["omo", "OmO", "어시스턴트 사용 중"], ["omp", "omp", "세션 사용 중"]]);
	expect(await ev(v, groupOf("anthropic"))).toBe("omo");
	expect(await ev(v, groupOf("openai"))).toBe("omp");
});


test("a gateway that names no harness draws the providers as before, with no harness head", async () => {
	const v = await open(390, undefined, [claudeLogin("omp")]);
	expect(await ev(v, HEADS)).toEqual([]);
	expect(await ev(v, `!!document.querySelector("#accounts .tools-bar [data-prov-add]")`)).toBe(true);
	expect(await ev(v, `!!document.querySelector('#accounts [data-prov-conn="anthropic"]')`)).toBe(true);
});

test("홈 does not ask for an account while the harness's own login is signed in, and asks once it is not", async () => {
	const signedIn = await open(390, [agy(true)], [], "home");
	await waitFor(signedIn, `!!P`);
	expect(await ev(signedIn, `!!acctConnectRow()`)).toBe(false);
	hub.release();
	const signedOut = await open(390, [agy(false)], [], "home");
	await waitFor(signedOut, `!!P`);
	expect(await ev(signedOut, `!!acctConnectRow()`)).toBe(true);
});
