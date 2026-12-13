import { afterAll, describe, expect, test } from "bun:test";
import { sseResponse } from "./events.ts";
import { modelsInUse } from "./models-in-use.ts";
import { replyModelChoices } from "./reply-model-choices.ts";
import { REPLY_DEFAULT } from "./reply-model.ts";
import { appAsset, indexPage } from "./webapp.ts";

const OPUS = "anthropic/claude-opus-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const GPT = "openai-codex/gpt-5.4";
const GEMINI = "agy/gemini-4-neon";
const LEGACY_SONNET = "anthropic/claude-sonnet-4-0";
const LEGACY_HAIKU = "anthropic/claude-haiku-4-0";
const NO_EFFORT = "agy/gemini-4-flash";

const AVAILABLE = [
	{ provider: "agy", selector: GEMINI, name: "Gemini 4 Neon", reasoning: true, family: "Gemini", thinking: ["low", "medium", "high"], effort: "high", older: false, runtimes: ["agy"] },
	{ provider: "agy", selector: NO_EFFORT, name: "Gemini 4 Flash", reasoning: false, family: "Gemini", thinking: ["off"], effort: "off", older: false, runtimes: ["agy"] },
	{ provider: "anthropic", selector: OPUS, name: "Claude Opus 5.5", reasoning: true, family: "Claude", thinking: ["off", "low", "medium", "high"], effort: "high", older: false, runtimes: ["omo", "omp", "claude"] },
	{ provider: "anthropic", selector: SONNET, name: "Claude Sonnet 5.5", reasoning: true, family: "Claude", thinking: ["off", "low", "medium", "high"], effort: "medium", older: false, runtimes: ["omo", "omp", "claude"] },
	{ provider: "openai-codex", selector: GPT, name: "GPT-5.4", reasoning: true, family: "GPT", thinking: ["low", "medium", "high"], effort: "medium", older: false, runtimes: ["omo", "omp"] },
	{ provider: "anthropic", selector: LEGACY_SONNET, name: "Claude Sonnet 4.0", reasoning: true, family: "Claude", thinking: ["off", "low", "medium", "high"], effort: "medium", older: true, runtimes: ["omo", "omp", "claude"] },
	{ provider: "anthropic", selector: LEGACY_HAIKU, name: "Claude Haiku 4.0", reasoning: true, family: "Claude", thinking: ["off", "low", "medium", "high"], effort: "low", older: true, runtimes: ["omo", "omp"] },
];

const RUNTIMES = [
	{ id: "omo", label: "OmO", version: "1.4.2", installed: true, hasAdapter: true, usable: true, switchable: true, refusal: null, roles: ["lanes"], login: { checked: true, ready: true, broken: false, accounts: ["owner@example.com", "team@example.com"] } },
	{ id: "omp", label: "omp", version: "0.9.8", installed: true, hasAdapter: true, usable: true, switchable: true, refusal: null, roles: [], login: { checked: true, ready: true, broken: false, accounts: ["dev@example.com"] } },
	{ id: "claude", label: "Claude Code", version: "2.1.0", installed: true, hasAdapter: true, usable: true, switchable: false, refusal: "로그인이 안 돼 있어요. 먼저 로그인해 주세요", roles: [], login: { checked: true, ready: false, broken: false, accounts: [], command: "claude login" } },
	{ id: "agy", label: "Antigravity", version: "3.0.1", installed: true, hasAdapter: true, usable: true, switchable: true, refusal: null, roles: ["orchestrator"], login: { checked: true, ready: true, broken: false, accounts: ["agy-user@example.com"] } },
];

const replyChoices = replyModelChoices(AVAILABLE);
let modelRuntimes: Record<string, string> = {
	[OPUS]: "omp",
	[SONNET]: "omo",
	[GPT]: "omo",
	[LEGACY_SONNET]: "omo",
	[LEGACY_HAIKU]: "omo",
};
let pinnedModels: string[] = [];
let refreshHits = 0;
let contextHits = 0;
let contextTokens = 45200;
let rtUseRequireForce = false;
let rtUseCalls: { roles?: string[]; force?: boolean }[] = [];
let targetPutVerifyRuntime: string | null = null;
let targetPutCalls: Record<string, unknown>[] = [];

function makeModels() {
	const pinnedSet = new Set(pinnedModels);
	const pickable = AVAILABLE.map(a => ({ ...a, promoted: pinnedSet.has(a.selector) }));
	return {
		orchestrator: { model: OPUS, thinking: "high", runtime: "agy", runs_as: `${GEMINI}:high` },
		lanes_default: { model: OPUS, thinking: "high", runtime: "omo" },
		workers: { model: SONNET, thinking: "medium", runtime: "omp" },
		lanes: [{ name: "pay", title: "결제", model: SONNET, thinking: "medium", runtime: "omo", status: "idle", live: true, running: true }],
		thinking_levels: ["off", "low", "medium", "high"],
		available: AVAILABLE,
		pickable,
		runtimes: RUNTIMES,
		model_runtimes: { ...modelRuntimes },
		pinned_models: [...pinnedModels],
		in_use_models: [GEMINI, OPUS, SONNET],
		notes: {},
		fallbacks: {
			max: 6,
			orchestrator: { chain: [{ model: `${GEMINI}:medium`, enabled: true, id: "g1" }], hub_driven: true, active: [], harness: { id: "agy", name: "Antigravity" }, providers: ["agy", "google"], conditions: true },
			lanes: { chain: [], hub_driven: true, active: [], harness: { id: "omo", name: "OmO" }, conditions: true },
			workers: { chain: [], hub_driven: false, active: [], harness: { id: "omp", name: "omp" }, conditions: true },
		},
		conversations: {},
		in_use: modelsInUse({
			orchestrator: { configured: `${GEMINI}:high`, active: `${GEMINI}:high` },
			lanesDefault: `${OPUS}:high`,
			lookups: `${SONNET}:medium`,
			workers: `${SONNET}:medium`,
			lanes: [{ name: "pay", title: "결제", configured: `${SONNET}:medium`, active: `${SONNET}:medium`, worker: `${SONNET}:medium` }],
			replyDefault: REPLY_DEFAULT,
			replies: [{ key: "mail", label: "메일", model: `${OPUS}:low` }],
			outlang: SONNET,
		}),
		replies: { value: "", model: REPLY_DEFAULT, default: REPLY_DEFAULT, default_label: "기본값 · Sonnet 5.5 · 높음", options: replyChoices.options, labels: replyChoices.labels },
	};
}

const STATE = {
	name: "dotz",
	orchestrator: { status: "idle", activeModel: `${GEMINI}:high` },
	lanes: [{ name: "pay", title: "결제", model: `${SONNET}:medium`, worker_model: `${SONNET}:medium`, status: "idle", live: true, reports: [], context: {} }],
	terminals: {},
	channels: { work: [] },
	discord: {},
	notices_unread: 0,
};

const json = (v: unknown, status = 200) => Response.json(v, { status });

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		const url = new URL(req.url), p = url.pathname;
		if (p === "/") return indexPage(req);
		const asset = appAsset(req, p);
		if (asset) return asset;
		if (p === "/api/events") return sseResponse(req.headers.get("last-event-id") ?? url.searchParams.get("last"));
		if (p === "/api/state") return json(STATE);
		if (p === "/api/context") {
			contextHits++;
			return json({
				processes: [
					{ name: "orchestrator", kind: "orchestrator", running: true, tokens: contextTokens, window: 200000, model: `${GEMINI}:high` },
					{ name: "pay", kind: "lane", running: true, tokens: 12000, window: 200000, model: `${SONNET}:medium` },
				],
				conversations: [],
			});
		}
		if (p === "/api/models/binding" && req.method === "PUT") {
			const body = (await req.json()) as { model: string; runtime?: string; pinned?: boolean };
			if (body.runtime) modelRuntimes = { ...modelRuntimes, [body.model]: body.runtime };
			if (typeof body.pinned === "boolean") {
				const set = new Set(pinnedModels);
				if (body.pinned) set.add(body.model);
				else set.delete(body.model);
				pinnedModels = [...set];
			}
			return json({ ok: true, model: body.model, runtime: modelRuntimes[body.model] ?? null, pinned: pinnedModels.includes(body.model), model_runtimes: { ...modelRuntimes }, pinned_models: [...pinnedModels] });
		}
		if (p === "/api/models" && req.method === "PUT") return json({ applied: "live" });
		if (p === "/api/models") {
			if (url.searchParams.get("refresh") === "1") refreshHits++;
			return json(makeModels());
		}
		if (p === "/api/runtimes") return json({ runtimes: RUNTIMES, current: { orchestrator: "agy", lanes: "omo" }, pending: { orchestrator: "agy", lanes: "omo" }, restart_needed: false });
		if (p === "/api/runtimes/omp/use" && req.method === "POST") {
			const body = (await req.json()) as { roles?: string[]; force?: boolean };
			rtUseCalls.push(body);
			if (rtUseRequireForce && !body.force) {
				return json({ error: "cache rewrite", requires_force: true, context_tokens: 52300 }, 409);
			}
			return json({ ok: true, runtime: "omp", roles: body.roles ?? ["orchestrator", "lanes"], applies: "바로 적용했어요" });
		}
		if (p === "/api/runtimes/omp") {
			return json({
				report: { at: Date.now(), version: "2.1.0", verdict: "ok", items: [{ id: "turn", label: "스트림", core: true, result: "ok" }] },
				state: null,
				switchable: true,
				refusal: null,
				version: "2.1.3",
				login: { checked: true, ready: true, broken: false, accounts: ["dev@example.com"] },
			});
		}
		if (p === "/api/runtimes/claude") {
			return json({
				report: null,
				state: null,
				switchable: false,
				refusal: "로그인이 안 돼 있어요. 먼저 로그인해 주세요",
				version: "2.1.0",
				login: { checked: true, ready: false, broken: false, accounts: [], command: "claude login" },
			});
		}
		if (p === "/api/target" && req.method === "GET") {
			const t = url.searchParams.get("target") ?? "main";
			if (t === "lane:pay") {
				return json({
					target: "lane:pay",
					key: "lane:pay",
					model: GEMINI,
					thinking: "high",
					runs_as: `${GEMINI}:high`,
					running: true,
					busy: false,
					context: { tokens: 12000, window: 200000, percent: 6 },
					models: AVAILABLE.filter(a => a.provider === "agy"),
					worker_models: AVAILABLE.filter(a => a.runtimes.includes("omo") && !a.older),
					thinking_levels: ["off", "low", "medium", "high"],
					note: "",
				});
			}
			return json({
				target: t,
				key: "orchestrator",
				model: GEMINI,
				thinking: "high",
				runs_as: `${GEMINI}:high`,
				running: true,
				busy: false,
				context: { tokens: contextTokens, window: 200000, percent: 22 },
				models: AVAILABLE.filter(a => a.provider === "agy"),
				thinking_levels: ["off", "low", "medium", "high"],
				note: "",
			});
		}
		if (p === "/api/target" && req.method === "PUT") {
			const body = (await req.json()) as Record<string, unknown>;
			targetPutCalls.push(body);
			if (targetPutVerifyRuntime) {
				return json({
					error: "로그인이 안 돼 있어요. 먼저 로그인해 주세요",
					verify_required: true,
					login_required: true,
					runtime: targetPutVerifyRuntime,
					command: "claude login",
				}, 409);
			}
			return json({ ok: true, applied: "live" });
		}
		if (p === "/api/peers") return json([]);
		return p.startsWith("/api/") ? json({}) : new Response("not found", { status: 404 });
	},
});

type View = InstanceType<typeof Bun.WebView>;
const views: View[] = [];
afterAll(() => { for (const v of views) v.close(); server.stop(true); });

const waitFor = (v: View, expr: string, ms = 10_000) =>
	v.evaluate(`new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("timeout: " + ${JSON.stringify(expr)})), ${ms}); const tick = () => { let ok = false; try { ok = !!(${expr}); } catch {} if (ok) { clearTimeout(t); res(true); } else requestAnimationFrame(tick); }; tick(); })`);
const q = async <T = unknown>(v: View, code: string): Promise<T> => JSON.parse((await v.evaluate(`JSON.stringify((() => { ${code} })())`)) as string) as T;
const run = (v: View, code: string) => v.evaluate(`(() => { ${code} })(), 0`);
const painted = (v: View) => v.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))).then(() => 0)`);

async function openModelsView(width: number, height: number, theme: "light" | "dark" = "light"): Promise<View> {
	const v = new Bun.WebView({ width, height });
	views.push(v);
	await v.navigate(`http://127.0.0.1:${server.port}/`);
	await waitFor(v, `S && M && M.runtimes && M.runtimes.length > 0`);
	await run(v, `document.documentElement.dataset.theme = ${JSON.stringify(theme)}; modelsOpen = ""; mrBindOpen = false; mrOtherOpen = false; mrOtherQuery = ""; bindingProviderFilter = ""; go("models")`);
	await waitFor(v, `document.querySelector('#models [data-mr-tier="runtimes"]') && document.querySelector('#models .mt-use-row') && document.querySelector('#models [data-mr-tier="bindings"]')`);
	await painted(v);
	return v;
}

describe("multi-runtime #models UI", () => {
	test("renders 3 tiers in owner-confirmed order with Tier 3 collapsed by default and multi-runtime models only when expanded", async () => {
		const v = await openModelsView(1280, 900, "light");
		const layout = await q<{
			tiers: string[];
			rtIds: string[];
			legacyPills: number;
			nativeTags: number;
			bindExpanded: string | null;
			bindCardCollapsed: boolean;
			bindCount: string;
		}>(v, `
			const col = document.querySelector("#models > .col.mt");
			const tiers = [...col.children].map(el => el.dataset.mrTier || (el.classList.contains("mt-card") ? "targets:" + el.getAttribute("aria-label") : el.className));
			const toggle = document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-toggle');
			return {
				tiers,
				rtIds: [...document.querySelectorAll("#models [data-mr-rt]")].map(n => n.dataset.mrRt),
				legacyPills: document.querySelectorAll("#models .mr-st-pill, #models .mr-rt-pill, #models .mr-badge").length,
				nativeTags: document.querySelectorAll('#models [data-mr-tier="runtimes"] .tag').length,
				bindExpanded: toggle ? toggle.getAttribute("aria-expanded") : null,
				bindCardCollapsed: !document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-card'),
				bindCount: document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-count')?.textContent?.trim() || "",
			};
		`);
		const rtIdx = layout.tiers.indexOf("runtimes");
		const firstTargetIdx = layout.tiers.findIndex(t => t.startsWith("targets:"));
		const lastTargetIdx = layout.tiers.findLastIndex(t => t.startsWith("targets:"));
		const bindIdx = layout.tiers.indexOf("bindings");
		expect(rtIdx).toBe(0);
		expect(firstTargetIdx).toBeGreaterThan(rtIdx);
		expect(bindIdx).toBeGreaterThan(lastTargetIdx);
		expect(layout.rtIds.sort()).toEqual(["agy", "claude", "omo", "omp"]);
		expect(layout.legacyPills).toBe(0);
		expect(layout.nativeTags).toBe(4);
		expect(layout.bindExpanded).toBe("false");
		expect(layout.bindCardCollapsed).toBe(true);
		expect(layout.bindCount).toBe("5");

		await run(v, `document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-toggle').click()`);
		await waitFor(v, `document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-card')`);
		const expanded = await q<{ bindExpanded: string | null; mainModels: string[] }>(v, `
			return {
				bindExpanded: document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-toggle').getAttribute("aria-expanded"),
				mainModels: [...document.querySelectorAll('#models [data-mr-tier="bindings"] .mr-bind-card > .mr-m-row')].map(n => n.dataset.mrModel),
			};
		`);
		expect(expanded.bindExpanded).toBe("true");
		expect(expanded.mainModels).toContain(OPUS);
		expect(expanded.mainModels).toContain(SONNET);
		expect(expanded.mainModels).toContain(GPT);
		expect(expanded.mainModels).not.toContain(GEMINI);
		expect(expanded.mainModels).not.toContain(NO_EFFORT);

		const beforeRefresh = refreshHits;
		await run(v, `document.querySelector('#models [data-mr-tier="runtimes"] .ib').click()`);
		await waitFor(v, `document.querySelector('#models [data-mr-tier="runtimes"] .ib').disabled === false`);
		expect(refreshHits).toBeGreaterThan(beforeRefresh);
	});

	test("agy main target dropdown includes Anthropic/OpenAI models while fallback picker stays scoped and Tier 3 provider filter only lists multi-runtime providers", async () => {
		const v = await openModelsView(1280, 900, "light");
		await run(v, `document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-toggle').click()`);
		await waitFor(v, `document.querySelector('#models [data-mr-tier="bindings"] .mt-filter .sel')`);
		await run(v, `document.querySelector('#models [data-mr-tier="bindings"] .mt-filter .sel').click()`);
		await waitFor(v, `document.querySelector(".menu .mi")`);
		const filterLabels = await q<string[]>(v, `return [...document.querySelectorAll(".menu .mi .ml")].map(n => n.textContent)`);
		expect(filterLabels.some(t => /agy|Antigravity/i.test(t))).toBe(false);
		await run(v, `closeMenu(false); bindingProviderFilter = "openai-codex"; renderModels()`);
		const filteredBindings = await q<string[]>(v, `return [...document.querySelectorAll('#models [data-mr-tier="bindings"] .mr-m-row')].map(n => n.dataset.mrModel)`);
		expect(filteredBindings).toEqual([GPT]);

		await run(v, `document.querySelector('[data-use="main"]').click()`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mt-model .sel')`);
		await run(v, `document.querySelector('[data-target="orchestrator"] .mt-model .sel').click()`);
		await waitFor(v, `document.querySelector(".menu .mi")`);
		const mainItems = await q<string[]>(v, `return [...document.querySelectorAll(".menu .mi .ml")].map(n => n.textContent)`);
		expect(mainItems.some(t => t.includes("Claude Opus 5.5"))).toBe(true);
		expect(mainItems.some(t => t.includes("GPT-5.4"))).toBe(true);
		expect(mainItems.some(t => t.includes("Gemini 4 Neon"))).toBe(true);

		const fbItems = await q<string[]>(v, `return modelItems("fb:orchestrator", "").filter(x => x.value).map(x => x.value)`);
		expect(fbItems).toContain(GEMINI);
		expect(fbItems).not.toContain(OPUS);
		expect(fbItems).not.toContain(GPT);

		await run(v, `[...document.querySelectorAll(".menu .mi")].find(n => n.querySelector(".ml").textContent.includes("Claude Opus 5.5")).click()`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mt-rt .sel')`);
		const resolvedRt = await q<string>(v, `return document.querySelector('[data-target="orchestrator"] .mt-rt .sel').textContent`);
		expect(resolvedRt).toContain("omp");
	});

	test("pre-apply cache rewrite warning appears directly above .mt-apply when tokens >= 30000 and model or runtime changes", async () => {
		contextTokens = 45200;
		const v = await openModelsView(1280, 900, "light");
		const beforeCtx = contextHits;
		await run(v, `C = null; modelsEnter()`);
		await waitFor(v, `C && Array.isArray(C.processes)`);
		expect(contextHits).toBeGreaterThan(beforeCtx);

		await run(v, `document.querySelector('[data-use="main"]').click()`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mt-eff .sel')`);
		await run(v, `document.querySelector('[data-target="orchestrator"] .mt-eff .sel').click()`);
		await waitFor(v, `document.querySelector(".menu .mi")`);
		await run(v, `[...document.querySelectorAll(".menu .mi")].find(n => n.querySelector(".ml").textContent === "보통").click()`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mt-apply')`);
		const thinkingOnlyWarn = await q<boolean>(v, `return Boolean(document.querySelector('[data-target="orchestrator"] .mt-cache-warn'))`);
		expect(thinkingOnlyWarn).toBe(false);

		await run(v, `document.querySelector('[data-target="orchestrator"] .mt-model .sel').click()`);
		await waitFor(v, `document.querySelector(".menu .mi")`);
		await run(v, `[...document.querySelectorAll(".menu .mi")].find(n => n.querySelector(".ml").textContent.includes("Claude Opus 5.5")).click()`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mt-cache-warn')`);
		const warnInfo = await q<{ text: string; aboveApply: boolean }>(v, `
			const w = document.querySelector('[data-target="orchestrator"] .mt-cache-warn');
			const apply = document.querySelector('[data-target="orchestrator"] .mt-apply');
			return { text: w.textContent, aboveApply: w.nextElementSibling === apply };
		`);
		expect(warnInfo.text).toContain("45,200");
		expect(warnInfo.aboveApply).toBe(true);

		await run(v, `delete pending.orchestrator; renderModels(); document.querySelector('[data-use="lane:pay"]').click()`);
		await waitFor(v, `document.querySelector('[data-target="lane:pay"] .mt-rt .sel')`);
		await run(v, `document.querySelector('[data-target="lane:pay"] .mt-rt .sel').click()`);
		await waitFor(v, `document.querySelector(".menu .mi")`);
		await run(v, `[...document.querySelectorAll(".menu .mi")].find(n => n.querySelector(".ml").textContent.includes("omp")).click()`);
		await waitFor(v, `document.querySelector('[data-target="lane:pay"] .mt-apply')`);
		const lowTokWarn = await q<boolean>(v, `return Boolean(document.querySelector('[data-target="lane:pay"] .mt-cache-warn'))`);
		expect(lowTokWarn).toBe(false);
	});

	test("preserves .mr-search focus, caret selection, and scroll position across binding and pin toggles inside 기타 모델", async () => {
		pinnedModels = [];
		modelRuntimes[LEGACY_SONNET] = "omo";
		const v = await openModelsView(1280, 620, "light");
		await run(v, `document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-toggle').click()`);
		await waitFor(v, `document.querySelector("#models .mr-other-toggle")`);
		await run(v, `document.querySelector("#models .mr-other-toggle").click()`);
		await waitFor(v, `document.querySelector("#models .mr-search")`);
		await run(v, `
			const sc = document.querySelector("#models").closest(".views");
			sc.scrollTop = sc.scrollHeight;
			const s = document.querySelector("#models .mr-search");
			s.value = "4.0";
			s.dispatchEvent(new Event("input", { bubbles: true }));
			s.focus();
			s.setSelectionRange(1, 3);
		`);
		const before = await q<{ scroll: number; rows: number }>(v, `
			const sc = document.querySelector("#models").closest(".views");
			return { scroll: sc.scrollTop, rows: document.querySelectorAll("#models .mr-other-list .mr-m-row").length };
		`);
		expect(before.rows).toBe(2);

		await run(v, `
			const row = document.querySelector('#models .mr-other-list [data-mr-model="${LEGACY_SONNET}"]');
			const btn = [...row.querySelectorAll(".mr-seg-btn")].find(b => b.textContent.includes("omp"));
			btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
			btn.click();
		`);
		await waitFor(v, `M.model_runtimes["${LEGACY_SONNET}"] === "omp" && document.querySelector('#models .mr-other-list [data-mr-model="${LEGACY_SONNET}"] .mr-seg-btn.active')?.textContent.includes("omp")`);
		const afterBind = await q<{ focused: boolean; start: number; end: number; scroll: number }>(v, `
			const s = document.querySelector("#models .mr-search");
			const sc = document.querySelector("#models").closest(".views");
			return { focused: document.activeElement === s, start: s.selectionStart, end: s.selectionEnd, scroll: sc.scrollTop };
		`);
		expect(afterBind.focused).toBe(true);
		expect(afterBind.start).toBe(1);
		expect(afterBind.end).toBe(3);
		expect(Math.abs(afterBind.scroll - before.scroll)).toBeLessThanOrEqual(4);

		await run(v, `
			const row = document.querySelector('#models .mr-other-list [data-mr-model="${LEGACY_SONNET}"]');
			const pin = row.querySelector(".mr-pin");
			pin.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
			pin.click();
		`);
		await waitFor(v, `M.pinned_models.includes("${LEGACY_SONNET}") && document.querySelectorAll("#models .mr-other-list .mr-m-row").length === 1`);
		const afterPin = await q<{ focused: boolean; val: string; start: number; end: number; inMain: boolean }>(v, `
			const s = document.querySelector("#models .mr-search");
			return {
				focused: document.activeElement === s,
				val: s.value,
				start: s.selectionStart,
				end: s.selectionEnd,
				inMain: Boolean(document.querySelector('#models .mr-bind-card > [data-mr-model="${LEGACY_SONNET}"]')),
			};
		`);
		expect(afterPin).toEqual({ focused: true, val: "4.0", start: 1, end: 3, inMain: true });
	});

	for (const [width, height, theme] of [
		[1280, 900, "light"],
		[1280, 900, "dark"],
		[390, 844, "light"],
		[390, 844, "dark"],
	] as const) {
		test(`zero horizontal overflow and clean layout at ${width}px (${theme})`, async () => {
			const v = await openModelsView(width, height, theme);
			await run(v, `
				document.querySelector('[data-use="main"]').click();
				document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-toggle').click();
			`);
			await waitFor(v, `document.querySelector('[data-target="orchestrator"]') && document.querySelector("#models .mr-other-toggle")`);
			await run(v, `document.querySelector("#models .mr-other-toggle").click()`);
			await waitFor(v, `document.querySelector("#models .mr-search")`);
			await painted(v);

			const metrics = await q<{ docOver: boolean; viewOver: boolean; mobileTargets: string[] }>(v, `
				const views = document.querySelector(".views");
				const mobileTargets = [];
				if (innerWidth < 640) {
					for (const sel of ["#models .mr-bind-toggle", "#models .mr-seg-btn", "#models .mr-pin", "#models .mr-other-toggle"]) {
						const el = document.querySelector(sel);
						if (el) {
							const r = el.getBoundingClientRect();
							if (Math.round(r.height) < 44) mobileTargets.push(sel + ":" + Math.round(r.height));
						}
					}
				}
				return {
					docOver: document.documentElement.scrollWidth > innerWidth,
					viewOver: views.scrollWidth > views.clientWidth,
					mobileTargets,
				};
			`);
			expect(metrics).toEqual({ docOver: false, viewOver: false, mobileTargets: [] });

			await run(v, `
				pending.orchestrator = { model: "${NO_EFFORT}", thinking: "off", runtime: "agy" };
				renderModels();
			`);
			await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mt-pick.has-rt') && !document.querySelector('[data-target="orchestrator"] .mt-eff')`);
			await painted(v);
			const noEffOver = await q<boolean>(v, `
				const views = document.querySelector(".views");
				return document.documentElement.scrollWidth > innerWidth || views.scrollWidth > views.clientWidth;
			`);
			expect(noEffOver).toBe(false);
		});
	}

	test("renders zero .mr-* elements when M.runtimes is missing or empty", async () => {
		const v = await openModelsView(1280, 900, "light");
		await run(v, `M = { ...M, runtimes: [] }; renderModels()`);
		const count = await q<number>(v, `return document.querySelectorAll("#models [class*='mr-']").length`);
		expect(count).toBe(0);
	});

	test("#models treats switchable:false as not ready even when usable:true for logged-out and unverified runtimes, and scopes unknown-model fallback by provider", async () => {
		const v = await openModelsView(1280, 900, "light");
		await run(v, `
			M = {
				...M,
				runtimes: M.runtimes.map(r => r.id === "omp" ? { ...r, usable: true, switchable: false, refusal: "작동 검사를 먼저 해야 해요" } : r),
			};
			mrBindOpen = true;
			renderModels();
		`);
		await waitFor(v, `document.querySelector('#models [data-mr-tier="bindings"] .mr-bind-card')`);
		const strip = await q<{
			claudeTag: string;
			claudeTone: boolean;
			claudeCtaTonal: boolean;
			ompTag: string;
			ompTone: boolean;
			ompCtaTonal: boolean;
			opusBindWarn: string;
			fallbackAnthropic: string[];
			fallbackOpenai: string[];
			fallbackAgy: string[];
		}>(v, `
			const card = id => document.querySelector('#models [data-mr-rt="' + id + '"]');
			const c = card("claude"), o = card("omp");
			const opusRow = document.querySelector('#models [data-mr-tier="bindings"] [data-mr-model="${OPUS}"]');
			return {
				claudeTag: c.querySelector(".tag").textContent.trim(),
				claudeTone: c.querySelector(".tag").classList.contains("warn"),
				claudeCtaTonal: Boolean(c.querySelector(".mr-rt-act.tonal")),
				ompTag: o.querySelector(".tag").textContent.trim(),
				ompTone: o.querySelector(".tag").classList.contains("warn"),
				ompCtaTonal: Boolean(o.querySelector(".mr-rt-act.tonal")),
				opusBindWarn: opusRow?.querySelector(".mr-m-warn")?.textContent?.trim() || "",
				fallbackAnthropic: mrCompatibleRuntimes("anthropic/claude-future-9").map(r => r.id),
				fallbackOpenai: mrCompatibleRuntimes("openai/o9-pro").map(r => r.id),
				fallbackAgy: mrCompatibleRuntimes("agy/gemini-9").map(r => r.id),
			};
		`);
		expect(strip.claudeTag).not.toBe("준비됨");
		expect(strip.claudeTone).toBe(true);
		expect(strip.claudeCtaTonal).toBe(true);
		expect(strip.ompTag).not.toBe("준비됨");
		expect(strip.ompTone).toBe(true);
		expect(strip.ompCtaTonal).toBe(true);
		expect(strip.opusBindWarn).toContain("지금 설정하기");
		expect(strip.fallbackAnthropic).not.toContain("agy");
		expect(strip.fallbackAnthropic).toEqual(["omo", "omp", "claude"]);
		expect(strip.fallbackOpenai).toEqual(["omo", "omp"]);
		expect(strip.fallbackAgy).toEqual(["agy"]);

		await run(v, `
			modelsOpen = "orchestrator";
			pending.orchestrator = { model: "${OPUS}", thinking: "high", runtime: "omp" };
			renderModels();
		`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mr-rt-warn')`);
		const ompWarnText = await q<string>(v, `return document.querySelector('[data-target="orchestrator"] .mr-rt-warn').textContent`);
		expect(ompWarnText).toContain("지금 설정하기");

		await run(v, `
			pending.orchestrator = { model: "${OPUS}", thinking: "high", runtime: "claude" };
			renderModels();
		`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mr-rt-warn')`);
		const claudeWarnText = await q<string>(v, `return document.querySelector('[data-target="orchestrator"] .mr-rt-warn').textContent`);
		expect(claudeWarnText).toContain("지금 설정하기");
	});

	test("#settings and Home quick menu protect agy by scoping choices to agy-compatible models while keeping runtime badge and summary", async () => {
		const v = await openModelsView(1280, 900, "light");
		await run(v, `go("settings")`);
		await waitFor(v, `document.querySelector('#settings [data-st2-pane="model"] .st2-rt-tag')`);
		const st2 = await q<{ tagText: string; tagRt: string | null; allModelsSub: string }>(v, `
			const tag = document.querySelector('#settings [data-st2-pane="model"] .st2-rt-tag');
			const allRow = [...document.querySelectorAll('#settings [data-st2-pane="model"] .li')].find(r => r.querySelector(".hd")?.textContent?.includes("전체 모델"));
			return {
				tagText: tag.textContent.trim(),
				tagRt: tag.dataset.st2Rt || null,
				allModelsSub: allRow?.querySelector(".sup")?.textContent || "",
			};
		`);
		expect(st2.tagText).toBe("Antigravity");
		expect(st2.tagRt).toBe("agy");
		expect(st2.allModelsSub).toContain("Antigravity");
		expect(st2.allModelsSub).toContain("Gemini 4 Neon");

		await run(v, `document.querySelector('#settings [data-st2-pane="model"] .st2-blk .sel').click()`);
		await waitFor(v, `document.querySelector(".menu .mi")`);
		const pickerLabels = await q<string[]>(v, `return [...document.querySelectorAll(".menu .mi .ml")].map(n => n.textContent)`);
		expect(pickerLabels.some(t => t.includes("Gemini 4 Neon"))).toBe(true);
		expect(pickerLabels.some(t => t.includes("Gemini 4 Flash"))).toBe(true);
		expect(pickerLabels.some(t => t.includes("Claude Opus 5.5"))).toBe(false);
		expect(pickerLabels.some(t => t.includes("GPT-5.4"))).toBe(false);
		const geminiLabel = pickerLabels.find(t => t.includes("Gemini 4 Neon")) || "";
		expect(geminiLabel).not.toContain("Antigravity");

		await run(v, `
			closeMenu(false, true);
			const btn = document.createElement("button");
			document.body.append(btn);
			homeMenu(btn, MAIN);
		`);
		await waitFor(v, `document.querySelector(".menu .mi")`);
		await run(v, `[...document.querySelectorAll(".menu .mi")].find(n => n.querySelector(".ml")?.textContent === TX("home.menu.change_model")).click()`);
		await waitFor(v, `document.querySelector(".menu .mi")`);
		const homeLabels = await q<string[]>(v, `return [...document.querySelectorAll(".menu .mi .ml")].map(n => n.textContent)`);
		expect(homeLabels.some(t => t.includes("Gemini 4 Neon"))).toBe(true);
		expect(homeLabels.some(t => t.includes("Gemini 4 Flash"))).toBe(true);
		expect(homeLabels.some(t => t.includes("Claude Opus 5.5"))).toBe(false);
		expect(homeLabels.some(t => t.includes("GPT-5.4"))).toBe(false);
	});

	test("rtFlow trusts backend switchable SSOT on minor/patch version drift and #runtime links to #models", async () => {
		const v = await openModelsView(1280, 900, "light");
		await run(v, `rtFlow({ id: "omp", label: "omp", version: "2.1.3", installed: true, hasAdapter: true, switchable: true, refusal: null, login: { checked: true, ready: true, broken: false, accounts: ["dev@example.com"] } })`);
		await waitFor(v, `document.querySelector("dialog[open] .rt-rep")`);
		const flow = await q<{ repText: string; switchDisabled: boolean }>(v, `
			const dlg = document.querySelector("dialog[open]");
			const btn = [...dlg.querySelectorAll(".dact button")].find(b => b.textContent.trim() === TX("connect.rt.switch"));
			return {
				repText: dlg.querySelector(".rt-rep").textContent,
				switchDisabled: btn ? btn.disabled : true,
			};
		`);
		expect(flow.switchDisabled).toBe(false);
		expect(flow.repText).toContain(await q<string>(v, `return TX("connect.rt.all_ok")`));
		expect(flow.repText).not.toContain("버전이 바뀌었어요");

		await run(v, `document.querySelector("dialog[open] .dact button").click(); loadRuntimes(true)`);
		await waitFor(v, `RT && RT.runtimes && RT.runtimes.length > 0`);
		const rtHasBridge = await q<boolean>(v, `return rtSection().some(n => n.querySelector && n.querySelector('[data-open-models="1"]'))`);
		expect(rtHasBridge).toBe(true);
	});

	test("searchable dropdown appears for >= 8 options (including folded items), filters folded items, supports Enter/Escape, and omits search on small menus", async () => {
		const v = await openModelsView(1280, 900, "light");
		await run(v, `
			const extra = { provider: "openai-codex", selector: "openai-codex/gpt-5.4-mini", name: "GPT-5.4 Mini", reasoning: true, family: "GPT", thinking: ["low", "medium", "high"], effort: "medium", older: false, runtimes: ["omo", "omp"] };
			M = { ...M, available: [...M.available, extra], pickable: [...M.pickable, extra] };
			modelsOpen = "orchestrator";
			renderModels();
		`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mt-model .sel')`);

		await run(v, `document.querySelector('[data-target="orchestrator"] .mt-model .sel').click()`);
		await waitFor(v, `document.querySelector(".menu.has-search .msearch-in")`);
		const opened = await q<{ focused: boolean; hasFold: boolean; hasHaikuBefore: boolean }>(v, `
			const inp = document.querySelector(".menu .msearch-in");
			const labels = [...document.querySelectorAll(".menu .mi .ml")].map(n => n.textContent);
			return {
				focused: document.activeElement === inp,
				hasFold: Boolean(document.querySelector(".menu .mi.more")),
				hasHaikuBefore: labels.some(t => t.includes("Claude Haiku 4.0")),
			};
		`);
		expect(opened).toEqual({ focused: true, hasFold: true, hasHaikuBefore: false });

		await run(v, `
			const inp = document.querySelector(".menu .msearch-in");
			inp.value = "haiku";
			inp.dispatchEvent(new Event("input", { bubbles: true }));
		`);
		const matched = await q<{ labels: string[]; headers: string[]; hasFold: boolean; hasEmpty: boolean }>(v, `
			return {
				labels: [...document.querySelectorAll(".menu .mi .ml")].map(n => n.textContent),
				headers: [...document.querySelectorAll(".menu .mh")].map(n => n.textContent),
				hasFold: Boolean(document.querySelector(".menu .mi.more")),
				hasEmpty: Boolean(document.querySelector(".menu .mempty")),
			};
		`);
		expect(matched.labels).toEqual(["Claude Haiku 4.0"]);
		expect(matched.headers).toEqual(["이전 모델"]);
		expect(matched.hasFold).toBe(false);
		expect(matched.hasEmpty).toBe(false);

		await run(v, `
			const inp = document.querySelector(".menu .msearch-in");
			inp.value = "zzzzz";
			inp.dispatchEvent(new Event("input", { bubbles: true }));
		`);
		const emptyState = await q<{ opts: number; emptyText: string }>(v, `
			return {
				opts: document.querySelectorAll(".menu .mi").length,
				emptyText: document.querySelector(".menu .mempty")?.textContent?.trim() || "",
			};
		`);
		expect(emptyState.opts).toBe(0);
		expect(emptyState.emptyText).toBe("검색 결과가 없어요");

		await run(v, `
			const inp = document.querySelector(".menu .msearch-in");
			inp.focus();
			inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		`);
		const afterEsc = await q<{ stillOpen: boolean; val: string; hasFold: boolean }>(v, `
			const inp = document.querySelector(".menu .msearch-in");
			return {
				stillOpen: Boolean(document.querySelector(".menu.has-search")),
				val: inp ? inp.value : "closed",
				hasFold: Boolean(document.querySelector(".menu .mi.more")),
			};
		`);
		expect(afterEsc).toEqual({ stillOpen: true, val: "", hasFold: true });

		await run(v, `
			const inp = document.querySelector(".menu .msearch-in");
			inp.value = "haiku";
			inp.dispatchEvent(new Event("input", { bubbles: true }));
			inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		`);
		await waitFor(v, `!document.querySelector(".menu:not([data-leaving])") && pending.orchestrator && pending.orchestrator.model === "${LEGACY_HAIKU}"`);
		expect(await q<string>(v, `return pending.orchestrator.model`)).toBe(LEGACY_HAIKU);

		await run(v, `document.querySelector('[data-target="orchestrator"] .mt-eff .sel').click()`);
		await waitFor(v, `document.querySelector(".menu:not([data-leaving]) .mi")`);
		expect(await q<boolean>(v, `return Boolean(document.querySelector(".menu:not([data-leaving]) .msearch-in"))`)).toBe(false);

		await run(v, `closeMenu(false, true); document.querySelector('[data-target="orchestrator"] .mt-rt .sel').click()`);
		await waitFor(v, `document.querySelector(".menu:not([data-leaving]) .mi")`);
		expect(await q<boolean>(v, `return Boolean(document.querySelector(".menu:not([data-leaving]) .msearch-in"))`)).toBe(false);
		await run(v, `closeMenu(false, true)`);
	});

	test("logged-out/broken/running omo is treated as not ready by mrRtReady and mrCompatibleRuntimes scopes subscription/unknown providers", async () => {
		const v = await openModelsView(1280, 900, "light");
		await run(v, `
			M = {
				...M,
				model_runtimes: {},
				runtimes: M.runtimes.map(r => {
					if (r.id === "omo") return { ...r, usable: true, switchable: true, login: { checked: true, ready: false, broken: false, accounts: [] } };
					if (r.id === "omp") return { ...r, usable: true, switchable: false, login: { checked: true, ready: true, broken: false, accounts: [] } };
					if (r.id === "claude") return { ...r, usable: true, switchable: true, refusal: null, login: { checked: true, ready: true, broken: false, accounts: ["c@example.com"] } };
					return r;
				}),
			};
			modelsOpen = "orchestrator";
			pending.orchestrator = { model: "${OPUS}", thinking: "high", runtime: "omo" };
			renderModels();
		`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mr-rt-warn')`);
		const check = await q<{
			omoReady: boolean;
			claudeReady: boolean;
			brokenReady: boolean;
			runningReady: boolean;
			resolvedRt: string;
			omoWarnText: string;
			omoTag: string;
			omoCtaTonal: boolean;
			subAnthropic: string[];
			openrouter: string[];
			xai: string[];
			google: string[];
		}>(v, `
			const omo = mrRuntimeById("omo"), claude = mrRuntimeById("claude");
			const card = document.querySelector('#models [data-mr-rt="omo"]');
			return {
				omoReady: mrRtReady(omo),
				claudeReady: mrRtReady(claude),
				brokenReady: mrRtReady({ ...claude, login: { checked: true, ready: true, broken: true } }),
				runningReady: mrRtReady({ ...claude, state: { running: true } }),
				resolvedRt: mrResolveRuntime("${OPUS}", ""),
				omoWarnText: document.querySelector('[data-target="orchestrator"] .mr-rt-warn').textContent,
				omoTag: card.querySelector(".tag").textContent.trim(),
				omoCtaTonal: Boolean(card.querySelector(".mr-rt-act.tonal")),
				subAnthropic: mrCompatibleRuntimes("anthropic-subscription/claude-opus-5-5").map(r => r.id),
				openrouter: mrCompatibleRuntimes("openrouter/foo").map(r => r.id),
				xai: mrCompatibleRuntimes("xai/grok-4").map(r => r.id),
				google: mrCompatibleRuntimes("google/gemini-2.5-pro").map(r => r.id),
			};
		`);
		expect(check.omoReady).toBe(false);
		expect(check.claudeReady).toBe(true);
		expect(check.brokenReady).toBe(false);
		expect(check.runningReady).toBe(false);
		expect(check.resolvedRt).toBe("claude");
		expect(check.omoWarnText).toContain("지금 설정하기");
		expect(check.omoTag).not.toBe("준비됨");
		expect(check.omoCtaTonal).toBe(true);
		expect(check.subAnthropic).toContain("claude");
		expect(check.subAnthropic).not.toContain("agy");
		expect(check.subAnthropic).toEqual(["omo", "omp", "claude"]);
		expect(check.openrouter).not.toContain("agy");
		expect(check.openrouter).not.toContain("claude");
		expect(check.openrouter).toEqual(["omo", "omp"]);
		expect(check.xai).toEqual(["omo", "omp"]);
		expect(check.google).toEqual(["omo", "omp"]);
	});

	test("reverting pending model, runtime, or effort back to current deletes pending[key]", async () => {
		const v = await openModelsView(1280, 900, "light");
		await run(v, `document.querySelector('[data-use="main"]').click()`);
		await waitFor(v, `document.querySelector('[data-target="orchestrator"] .mt-model .sel')`);

		await run(v, `document.querySelector('[data-target="orchestrator"] .mt-model .sel').click()`);
		await waitFor(v, `document.querySelector(".menu:not([data-leaving]) .mi")`);
		await run(v, `[...document.querySelectorAll(".menu:not([data-leaving]) .mi")].find(n => n.querySelector(".ml").textContent.includes("Claude Opus 5.5")).click()`);
		await waitFor(v, `Boolean(pending.orchestrator) && Boolean(document.querySelector('[data-target="orchestrator"] .mt-apply'))`);

		await run(v, `document.querySelector('[data-target="orchestrator"] .mt-model .sel').click()`);
		await waitFor(v, `document.querySelector(".menu:not([data-leaving]) .mi")`);
		await run(v, `[...document.querySelectorAll(".menu:not([data-leaving]) .mi")].find(n => n.querySelector(".ml").textContent.includes("Gemini 4 Neon")).click()`);
		await waitFor(v, `!pending.orchestrator && !document.querySelector('[data-target="orchestrator"] .mt-apply')`);
		expect(await q<boolean>(v, `return "orchestrator" in pending`)).toBe(false);

		await run(v, `document.querySelector('[data-use="lane:pay"]').click()`);
		await waitFor(v, `document.querySelector('[data-target="lane:pay"] .mt-rt .sel')`);

		await run(v, `document.querySelector('[data-target="lane:pay"] .mt-rt .sel').click()`);
		await waitFor(v, `document.querySelector(".menu:not([data-leaving]) .mi")`);
		await run(v, `[...document.querySelectorAll(".menu:not([data-leaving]) .mi")].find(n => n.querySelector(".ml").textContent.includes("omp")).click()`);
		await waitFor(v, `Boolean(pending["lane:pay"]) && Boolean(document.querySelector('[data-target="lane:pay"] .mt-apply'))`);

		await run(v, `document.querySelector('[data-target="lane:pay"] .mt-rt .sel').click()`);
		await waitFor(v, `document.querySelector(".menu:not([data-leaving]) .mi")`);
		await run(v, `[...document.querySelectorAll(".menu:not([data-leaving]) .mi")].find(n => n.querySelector(".ml").textContent.includes("OmO")).click()`);
		await waitFor(v, `!pending["lane:pay"] && !document.querySelector('[data-target="lane:pay"] .mt-apply')`);
		expect(await q<boolean>(v, `return "lane:pay" in pending`)).toBe(false);

		await run(v, `document.querySelector('[data-target="lane:pay"] .mt-eff .sel').click()`);
		await waitFor(v, `document.querySelector(".menu:not([data-leaving]) .mi")`);
		await run(v, `[...document.querySelectorAll(".menu:not([data-leaving]) .mi")].find(n => n.querySelector(".ml").textContent === "높음").click()`);
		await waitFor(v, `Boolean(pending["lane:pay"]) && Boolean(document.querySelector('[data-target="lane:pay"] .mt-apply'))`);

		await run(v, `document.querySelector('[data-target="lane:pay"] .mt-eff .sel').click()`);
		await waitFor(v, `document.querySelector(".menu:not([data-leaving]) .mi")`);
		await run(v, `[...document.querySelectorAll(".menu:not([data-leaving]) .mi")].find(n => n.querySelector(".ml").textContent === "보통").click()`);
		await waitFor(v, `!pending["lane:pay"] && !document.querySelector('[data-target="lane:pay"] .mt-apply')`);
		expect(await q<boolean>(v, `return "lane:pay" in pending`)).toBe(false);
	});

	test("rtFlow handles 409 requires_force by confirming and retrying POST /api/runtimes/:id/use with force:true", async () => {
		rtUseRequireForce = true;
		rtUseCalls = [];
		const v = await openModelsView(1280, 900, "light");
		await run(v, `rtFlow({ id: "omp", label: "omp", version: "2.1.3", installed: true, hasAdapter: true, switchable: true, refusal: null, login: { checked: true, ready: true, broken: false, accounts: ["dev@example.com"] } })`);
		await waitFor(v, `document.querySelector("dialog[open] .rt-rep")`);

		await run(v, `[...document.querySelector("dialog[open] > .dact:not([hidden])").querySelectorAll("button")].find(b => b.textContent.trim() === TX("connect.rt.switch")).click()`);
		await waitFor(v, `document.querySelector("dialog[open] > .dbody:not([hidden])")?.textContent.includes("52,300")`);
		const confirmText = await q<string>(v, `return document.querySelector("dialog[open] > .dbody:not([hidden])").textContent`);
		expect(confirmText).toContain("52,300");

		await run(v, `[...document.querySelector("dialog[open] > .dact:not([hidden])").querySelectorAll("button")].find(b => b.textContent.trim() === TX("common.cancel")).click()`);
		await waitFor(v, `document.querySelector("dialog[open] .rt-rep") && !document.querySelector("dialog[open] .rt-rep").closest("[hidden]")`);
		expect(rtUseCalls).toEqual([{ roles: ["orchestrator", "lanes"] }]);
		const switchEnabledAfterCancel = await q<boolean>(v, `
			const btn = [...document.querySelector("dialog[open] > .dact:not([hidden])").querySelectorAll("button")].find(b => b.textContent.trim() === TX("connect.rt.switch"));
			return Boolean(btn && !btn.disabled);
		`);
		expect(switchEnabledAfterCancel).toBe(true);

		await run(v, `[...document.querySelector("dialog[open] > .dact:not([hidden])").querySelectorAll("button")].find(b => b.textContent.trim() === TX("connect.rt.switch")).click()`);
		await waitFor(v, `document.querySelector("dialog[open] > .dbody:not([hidden])")?.textContent.includes("52,300")`);
		await run(v, `[...document.querySelector("dialog[open] > .dact:not([hidden])").querySelectorAll("button")].find(b => b.textContent.trim() === TX("connect.rt.switch")).click()`);
		await waitFor(v, `!document.querySelector("dialog[open]")`);
		expect(rtUseCalls).toEqual([
			{ roles: ["orchestrator", "lanes"] },
			{ roles: ["orchestrator", "lanes"] },
			{ roles: ["orchestrator", "lanes"], force: true },
		]);
		rtUseRequireForce = false;
	});

	test("#c-worker lists T.worker_models instead of T.models for cross-runtime lanes and targetChange opens mrOpenFlow on 409 verify_required", async () => {
		targetPutVerifyRuntime = null;
		targetPutCalls = [];
		const v = await openModelsView(1280, 900, "light");
		await run(v, `TV.clear(); setTarget("lane:pay"); go("chat")`);
		await waitFor(v, `current === "chat" && document.querySelector("#c-worker") && !document.querySelector("#c-worker").hidden`);

		await run(v, `document.querySelector("#c-worker").click()`);
		await waitFor(v, `document.querySelector(".menu:not([data-leaving]) .mi")`);
		const workerLabels = await q<string[]>(v, `return [...document.querySelectorAll(".menu:not([data-leaving]) .mi .ml")].map(n => n.textContent)`);
		expect(workerLabels.some(t => t.includes("Claude Opus 5.5"))).toBe(true);
		expect(workerLabels.some(t => t.includes("Claude Sonnet 5.5"))).toBe(true);
		expect(workerLabels.some(t => t.includes("GPT-5.4"))).toBe(true);
		expect(workerLabels.some(t => t.includes("Gemini 4 Neon"))).toBe(false);
		expect(workerLabels.some(t => t.includes("Gemini 4 Flash"))).toBe(false);

		targetPutVerifyRuntime = "claude";
		await run(v, `closeMenu(false, true); M = null; targetChange("결제", { model: "${OPUS}" }, "Claude Opus 5.5", "lane:pay")`);
		await waitFor(v, `document.querySelector("dialog[open]") && document.querySelector("dialog[open]").textContent.includes("Claude Code")`);
		const flow = await q<{ dlgText: string; hasBadToast: boolean }>(v, `
			const dlg = document.querySelector("dialog[open]");
			return {
				dlgText: dlg ? dlg.textContent : "",
				hasBadToast: Boolean(document.querySelector(".snack.bad")),
			};
		`);
		expect(flow.dlgText).toContain("Claude Code");
		expect(flow.dlgText).toContain("로그인 확인");
		expect(flow.hasBadToast).toBe(true);
		expect(targetPutCalls).toEqual([{ target: "lane:pay", model: OPUS }]);
		targetPutVerifyRuntime = null;
	});
});
