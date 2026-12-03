import { afterAll, afterEach, expect, test } from "bun:test";
import { ev, fakeHub, json, run, waitFor, type View } from "./test-web.ts";
import { withPrimaryQuota } from "./usage-primary.ts";

const lim = (id: string, label: string, window: string, remaining: number, extra: object = {}) => ({
	id, label, window, used: 100 - remaining, limit: 100, remaining, unit: "percent", resets_at: null, status: remaining <= 0 ? "exhausted" : "ok", ...extra,
});
const AGY = {
	provider: "agy",
	name: "Antigravity",
	limits: [
		lim("agy:gemini:5h", "Gemini 5시간 한도", "5h", 31),
		lim("agy:gemini:7d", "Gemini 7일 한도", "7d", 35),
		lim("agy:claude-and-gpt:5h", "Claude and GPT 5시간 한도", "5h", 100),
		lim("agy:claude-and-gpt:7d", "Claude and GPT 7일 한도", "7d", 90),
	],
};
const ANTHROPIC = {
	provider: "anthropic",
	name: "Claude 구독",
	limits: [
		lim("anthropic:5h", "Claude 5 Hour", "5h", 62),
		lim("anthropic:7d", "Claude 7 Day", "7d", 0),
	],
};
const BUDGET = { fetched_at: 1, source: "estimate", month: "2026-12", spent_usd: 0, limit_usd: null, pct: null, resets_at: 1798729200000 };

let quotaBody: object = {};
let providersBody: object = { providers: [{ id: "anthropic", name: "Claude 구독", auth: "oauth", account: "me@example.com" }] };
let accountsBody: object = { mode: "auto", chosen: null, accounts: [], rules: {}, rules_text: [], providers: [] };
const hub = fakeHub({
	stream: "fake",
	api: (_req, url) => {
		const p = url.pathname;
		if (p === "/api/quota") return json(quotaBody);
		if (p === "/api/providers") return json(providersBody);
		if (p === "/api/api-budget") return json({ monthly_usd: null, admin_key: { present: false } });
		if (p === "/api/accounts") return json(accountsBody);
		if (p === "/api/notices") return json({ unread: 0, items: [] });
		if (p === "/api/conversations" || p === "/api/monitors" || p === "/api/integrations" || p === "/api/messengers" || p === "/api/devices") return json({ items: [] });
		if (p === "/api/runtimes" || p === "/api/update" || p === "/api/web-access") return json({ error: "stub" }, 500);
	},
});
afterEach(() => {
	providersBody = { providers: [{ id: "anthropic", name: "Claude 구독", auth: "oauth", account: "me@example.com" }] };
	accountsBody = { mode: "auto", chosen: null, accounts: [], rules: {}, rules_text: [], providers: [] };
	hub.release();
});
afterAll(() => hub.stop());

async function open(width: number, body: object, screen = "usage"): Promise<View> {
	quotaBody = { fetched_at: Date.now(), ...body };
	const v = await hub.view({ width, height: 844 });
	const opened = hub.nextStream();
	await v.navigate(`${hub.origin}/#${screen}`);
	await opened;
	await waitFor(v, `typeof go === "function" && typeof S !== "undefined" && S`);
	await run(v, `go(${JSON.stringify(screen)})`);
	return v;
}

test("on agy Gemini, the strip, sidebar, settings row and 사용량 card all lead with Antigravity Gemini instead of Claude 0%", async () => {
	const q = { ...withPrimaryQuota({ providers: [ANTHROPIC, AGY], unavailable: [] }, "agy/gemini-4-neon-high"), budget: BUDGET };
	const v = await open(1280, q, "usage");
	await waitFor(v, `document.querySelectorAll("#usage .card").length >= 3 && !document.querySelector("#sf-usage").hidden`);
	expect(await ev<string>(v, `document.querySelector("#ustrip .ulab").textContent`)).toContain("5시간 31%");
	expect(await ev<string>(v, `document.querySelector("#sf-usage .sf-v").textContent`)).toBe("5시간 31%");
	expect(await ev<string[]>(v, `[...document.querySelectorAll("#usage .card h3")].map(h => h.textContent)`)).toEqual(["Antigravity", "Claude 구독", "API 월 한도"]);
	expect(await ev<string[]>(v, `[...document.querySelector("#usage .card").querySelectorAll(".lim .k")].map(k => k.textContent)`)).toEqual(["Gemini 5시간 한도", "Gemini 7일 한도", "Claude and GPT 5시간 한도", "Claude and GPT 7일 한도"]);
	await run(v, `go("settings")`);
	await waitFor(v, `document.querySelector("#settings .list")`);
	expect(await ev<string>(v, `stUsageSub()`)).toBe("Gemini 5시간 한도 31% 남음");
});

test("on agy Claude-and-GPT, the strip shows that bucket (90%) rather than Gemini (31%) or Claude subscription (0%)", async () => {
	const q = withPrimaryQuota({ providers: [ANTHROPIC, AGY], unavailable: [] }, "agy/claude-opus-4-6");
	const v = await open(390, q, "usage");
	await waitFor(v, `document.querySelector("#ustrip .ulab") && !document.querySelector("#ustrip").hidden`);
	expect(await ev<string>(v, `document.querySelector("#ustrip .ulab").textContent`)).toContain("7일 90%");
	expect(await ev<string>(v, `document.querySelector("#sf-usage .sf-v").textContent`)).toBe("7일 90%");
});

test("on Claude subscription, the strip and 사용량 card lead with Claude", async () => {
	const claudeOk = { provider: "anthropic", name: "Claude 구독", limits: [lim("anthropic:5h", "Claude 5 Hour", "5h", 62), lim("anthropic:7d", "Claude 7 Day", "7d", 80)] };
	const q = { ...withPrimaryQuota({ providers: [AGY, claudeOk], unavailable: [] }, "anthropic/claude-opus-5-5:medium"), budget: BUDGET };
	const v = await open(1280, q, "usage");
	await waitFor(v, `document.querySelectorAll("#usage .card").length >= 3`);
	expect(await ev<string>(v, `document.querySelector("#sf-usage .sf-v").textContent`)).toBe("5시간 62%");
	expect(await ev<string[]>(v, `[...document.querySelectorAll("#usage .card h3")].map(h => h.textContent)`)).toEqual(["Claude 구독", "Antigravity", "API 월 한도"]);
});

test("when the active provider has no readable limits, the strip stays hidden instead of showing another provider", async () => {
	const q = withPrimaryQuota({ providers: [ANTHROPIC], unavailable: [{ provider: "agy", name: "Antigravity", reason: "읽기 실패" }] }, "agy/gemini-4-neon-high");
	const v = await open(1280, q, "usage");
	await waitFor(v, `document.querySelector("#usage .card") && typeof SQ !== "undefined" && SQ`);
	expect(await ev<boolean>(v, `document.querySelector("#ustrip").hidden`)).toBe(true);
	expect(await ev<boolean>(v, `document.querySelector("#sf-usage").hidden`)).toBe(true);
	expect(await ev<string>(v, `stUsageSub()`)).toBe("");
});

test("on an API-key model, 사용량 leads with the API 월 한도 card", async () => {
	const q = { ...withPrimaryQuota({ providers: [ANTHROPIC], unavailable: [] }, "anthropic-apikey/claude-sonnet-5-5:high"), budget: BUDGET };
	const v = await open(1280, q, "usage");
	await waitFor(v, `document.querySelectorAll("#usage .card").length >= 2`);
	expect(await ev<string[]>(v, `[...document.querySelectorAll("#usage .card h3")].map(h => h.textContent)`)).toEqual(["API 월 한도", "Claude 구독"]);
});

test("on an own-login agy install, settings account summary and home account card show Antigravity and usage omits unrelated API budget row", async () => {
	providersBody = { providers: [], harnesses: [{ id: "agy", name: "Antigravity", roles: ["orchestrator", "lanes"], kind: "own", login: { checked: true, ready: true, command: "agy login" } }] };
	accountsBody = { mode: "auto", chosen: null, accounts: [{ name: "stale-claude", label: "stale-claude", current: true }], rules: {}, rules_text: [], providers: [] };
	const q = withPrimaryQuota({ providers: [AGY], unavailable: [] }, "agy/gemini-4-neon-high");
	const v = await open(1280, q, "usage");
	await waitFor(v, `document.querySelectorAll("#usage .card").length === 1 && P && P.harnesses && P.harnesses.length === 1`);
	expect(await ev<boolean>(v, `!!document.querySelector("#usage .budget-row")`)).toBe(false);
	await run(v, `go("settings")`);
	await waitFor(v, `document.querySelector("#settings .list")`);
	expect(await ev<string>(v, `stAccountSub()`)).toBe("Antigravity · 로그인됨");
	await run(v, `go("home")`);
	await waitFor(v, `document.querySelector("#home-cards .card")`);
	expect(await ev<string>(v, `document.querySelector("#home-cards").textContent`)).toContain("Antigravity");
});
