// The Claude-login models OmO's catalog lacks (Mythos, Opus 5.6) are added to the agent dir's models.json, never touching what is there.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DevCatalog, modelsDev, readDevCatalog, resetModelCatalogs } from "../fallback.ts";
import { SUBSCRIPTION_MODELS, discoverSubscriptionModels, listWithSubscriptionModels, syncSubscriptionModels } from "./omo-settings.ts";
import { clock, flush } from "./test-clock.ts";

let dir: string;
const file = () => join(dir, "models.json");
const read = () => JSON.parse(readFileSync(file(), "utf8"));
const ids = () => read().providers["anthropic-subscription"].models.map((m: { id: string }) => m.id);
const login = { "anthropic-subscription": { type: "oauth" } };
const listing = (...ids: string[]) => ["provider  model  context  max-out  thinking  images", ...ids.map(id => `anthropic-subscription  ${id}  1M  128K  yes  yes`)].join("\n");
const none = listing();
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "dotz-omo-models-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("with the Claude login and no models.json, every missing model is written complete, api included", () => {
	expect(syncSubscriptionModels(dir, login, none)).toEqual(["claude-mythos-5", "claude-mythos-5-1", "claude-mythos-5-2", "claude-opus-5-6"]);
	const models = read().providers["anthropic-subscription"].models;
	expect(models).toEqual(SUBSCRIPTION_MODELS);
	for (const m of models) {
		expect(m.api).toBe("claude-sdk-oauth");
		expect(m.baseUrl).toBe("claude-sdk-oauth");
		expect(m.cost.input).toBeGreaterThan(0);
	}
});

test("the owner's entries and other providers stay exactly as written; only missing ids are appended", () => {
	const own = { id: "claude-mythos-5-2", name: "mine", api: "claude-sdk-oauth", baseUrl: "claude-sdk-oauth", custom: 1 };
	const other = { anthropic: { models: [{ id: "claude-sonnet-5-5", api: "anthropic-messages" }] } };
	writeFileSync(file(), JSON.stringify({ top: true, providers: { ...other, "anthropic-subscription": { headers: { a: "b" }, models: [own] } } }));
	expect(syncSubscriptionModels(dir, login, none)).toEqual(["claude-mythos-5", "claude-mythos-5-1", "claude-opus-5-6"]);
	const doc = read();
	expect(doc.top).toBe(true);
	expect(doc.providers.anthropic).toEqual(other.anthropic);
	expect(doc.providers["anthropic-subscription"].headers).toEqual({ a: "b" });
	expect(doc.providers["anthropic-subscription"].models[0]).toEqual(own);
	expect(ids()).toEqual(["claude-mythos-5-2", "claude-mythos-5", "claude-mythos-5-1", "claude-opus-5-6"]);
});

test("an id OmO's catalog already lists is not added, and a second run writes nothing", () => {
	expect(syncSubscriptionModels(dir, login, `${listing("claude-mythos-5", "claude-opus-5-6")}\nanthropic  claude-mythos-5-1  1M  128K  yes  yes`)).toEqual(["claude-mythos-5-1", "claude-mythos-5-2"]);
	const before = readFileSync(file(), "utf8");
	expect(syncSubscriptionModels(dir, login, listing("claude-mythos-5", "claude-opus-5-6"))).toEqual([]);
	expect(readFileSync(file(), "utf8")).toBe(before);
});

test("without the Claude login nothing is written", () => {
	expect(syncSubscriptionModels(dir, undefined, none)).toEqual([]);
	expect(syncSubscriptionModels(dir, { anthropic: { type: "api_key", key: "x" } }, none)).toEqual([]);
	expect(existsSync(file())).toBe(false);
});

test("a models.json that is not valid JSON or not the expected shape is left alone", () => {
	for (const text of ["{ not json", "[]", JSON.stringify({ providers: { "anthropic-subscription": { models: {} } } })]) {
		writeFileSync(file(), text);
		expect(syncSubscriptionModels(dir, login, none)).toEqual([]);
		expect(readFileSync(file(), "utf8")).toBe(text);
	}
});

test("the list is read once more only when models were just added, so the first list already has them", async () => {
	const tables = [none, listing("claude-mythos-5", "claude-mythos-5-1", "claude-mythos-5-2", "claude-opus-5-6")];
	let reads = 0;
	expect(await listWithSubscriptionModels(dir, login, async () => tables[Math.min(reads++, 1)])).toBe(tables[1]);
	expect(reads).toBe(2);
	reads = 0;
	expect(await listWithSubscriptionModels(dir, login, async () => tables[1])).toBe(tables[1]);
	expect(reads).toBe(0);
});

const devModel = (overrides: Record<string, unknown>) => ({
	name: "Test Model",
	release_date: "2026-12-21",
	reasoning: true,
	tool_call: true,
	modalities: { input: ["text", "image", "pdf"], output: ["text"] },
	limit: { context: 1_000_000, output: 128_000 },
	cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
	...overrides,
});

const chatgptListing = (...modelIds: string[]) => ["provider  model  context  max-out  thinking  images", ...modelIds.map(id => `chatgpt-subscription  ${id}  600K  128K  yes  yes`)].join("\n");

test("dynamic anthropic discovery adds only newer latest-per-family chat models and filters out old, dated, deprecated and non-chat entries", () => {
	const table = listing("claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1", "claude-mythos-5", "claude-mythos-5-1", "claude-mythos-5-2");
	const catalog: DevCatalog = {
		anthropic: {
			models: {
				"claude-opus-5-6": devModel({ name: "Claude Opus 5.6", family: "claude-opus", cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 } }),
				"claude-sonnet-5-6": devModel({ name: "Claude Sonnet 5.6", family: "claude-sonnet" }),
				"claude-fable-5-2": devModel({ name: "Claude Fable 5.2", family: "claude-fable", cost: { input: 8, output: 40, cache_read: 0.2, cache_write: 10 } }),
				"claude-fable-5": devModel({ name: "Claude Fable 5", family: "claude-fable", release_date: "2026-06-07" }),
				"claude-opus-5-5": devModel({ name: "Claude Opus 5.5", family: "claude-opus" }),
				"claude-opus-4-8": devModel({ name: "Claude Opus 4.8", family: "claude-opus" }),
				"claude-sonnet-4-6": devModel({ name: "Claude Sonnet 4.6", family: "claude-sonnet" }),
				"claude-opus-4-5-20251101": devModel({ name: "Claude Opus 4.5", family: "claude-opus", status: "deprecated" }),
				"claude-sonnet-5-6-20261221": devModel({ name: "Claude Sonnet 5.6 Dated", family: "claude-sonnet" }),
				"claude-3-5-sonnet": devModel({ name: "Claude 3.5 Sonnet", family: "claude-sonnet" }),
				"claude-nova-6": devModel({ name: "Claude Nova 6", family: "claude-nova", release_date: "2026-12-24" }),
				"claude-legacy-4-2": devModel({ name: "Claude Legacy 4.2", family: "claude-legacy" }),
				"claude-retired-5-9": devModel({ name: "Claude Retired 5.9", family: "claude-retired", status: "deprecated" }),
				"claude-embed-5-6": devModel({ name: "Claude Embed", family: "claude-embed", tool_call: false }),
				"claude-audio-5-6": devModel({ name: "Claude Audio", family: "claude-audio" }),
				"claude-noreason-5-6": devModel({ name: "Claude NoReason", family: "claude-noreason", reasoning: false }),
				"claude-zerocost-5-6": devModel({ name: "Claude Zero", family: "claude-zerocost", cost: { input: 0, output: 0 } }),
				"claude-nocontext-5-6": devModel({ name: "Claude NoCtx", family: "claude-nocontext", limit: { context: 0, output: 128_000 } }),
			},
		},
	};
	const found = discoverSubscriptionModels("anthropic-subscription", table, catalog);
	expect(found.map(m => m.id)).toEqual(["claude-opus-5-6", "claude-fable-5-2", "claude-nova-6", "claude-sonnet-5-6"]);
	for (const m of found) {
		expect(m.api).toBe("claude-sdk-oauth");
		expect(m.baseUrl).toBe("claude-sdk-oauth");
		expect(m.reasoning).toBe(true);
		expect(m.input).toEqual(["text", "image"]);
		expect(m.contextWindow).toBe(1_000_000);
		expect(m.maxTokens).toBe(128_000);
		expect(m.thinkingLevelMap).toEqual({ xhigh: "xhigh", max: "max" });
		expect(m.compat).toMatchObject({ forceAdaptiveThinking: true, supportsStrictTools: true, supportsTemperature: false });
		expect(m.cost.input).toBeGreaterThan(0);
		expect(m.cost.output).toBeGreaterThan(0);
	}
});

test("dynamic chatgpt-subscription discovery adds newer GPT chat models with full codex schema and skips healthcare, pro, mini, embeddings and images", () => {
	const table = chatgptListing("gpt-5.5", "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.2-astra-fast");
	const catalog: DevCatalog = {
		openai: {
			models: {
				"gpt-6.3-astra": devModel({ name: "GPT-6.3 Astra", family: "gpt-astra", limit: { context: 1_050_000, input: 922_000, output: 128_000 }, cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 } }),
				"gpt-6.3-astra-healthcare": devModel({ name: "GPT-6.3 Astra Healthcare", family: "gpt-astra", limit: { context: 1_050_000, input: 922_000, output: 128_000 } }),
				"gpt-6.2-astra": devModel({ name: "GPT-6.2 Astra", family: "gpt-astra", limit: { context: 1_050_000, input: 922_000, output: 128_000 } }),
				"gpt-5.6": devModel({ name: "GPT-5.6", family: "gpt-sol", limit: { context: 1_050_000, input: 922_000, output: 128_000 } }),
				"gpt-5.5-pro": devModel({ name: "GPT-5.5 Pro", family: "gpt-pro", limit: { context: 1_050_000, input: 922_000, output: 128_000 } }),
				"gpt-5.4-mini": devModel({ name: "GPT-5.4 mini", family: "gpt-mini", limit: { context: 400_000, input: 272_000, output: 128_000 } }),
				"gpt-5.4-nano": devModel({ name: "GPT-5.4 nano", family: "gpt-nano", status: "deprecated" }),
				"gpt-5.3-codex": devModel({ name: "GPT-5.3 Codex", family: "gpt-codex", status: "deprecated" }),
				"gpt-4o": devModel({ name: "GPT-4o", family: "gpt", reasoning: false, status: "deprecated" }),
				"gpt-4o-2024-11-20": devModel({ name: "GPT-4o", family: "gpt", reasoning: false, status: "deprecated" }),
				"gpt-daybreak-red-latest": devModel({ name: "Daybreak Red", family: "gpt", status: "deprecated" }),
				"gpt-image-2": devModel({ name: "gpt-image-2", family: "gpt-image", tool_call: false, reasoning: false, modalities: { input: ["text", "image"], output: ["image"] }, limit: { context: 0, output: 0 } }),
				"text-embedding-3-small": devModel({ name: "text-embedding-3-small", family: "text-embedding", tool_call: false, reasoning: false, limit: { context: 8191, output: 1536 } }),
				"gpt-6.3-audio": devModel({ name: "GPT-6.3 Audio", family: "gpt-audio" }),
			},
		},
	};
	const auth = { "chatgpt-subscription": { type: "oauth" } };
	expect(syncSubscriptionModels(dir, auth, table, catalog)).toEqual(["gpt-6.3-astra"]);
	const doc = read();
	expect(doc.providers["anthropic-subscription"]).toBeUndefined();
	expect(doc.providers["chatgpt-subscription"].models).toEqual([
		{
			id: "gpt-6.3-astra",
			name: "GPT-6.3 Astra",
			api: "openai-codex-responses",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
			contextWindow: 922_000,
			maxTokens: 128_000,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
			compat: { supportsToolSearch: true },
		},
	]);
});

test("modelOverrides, existing entries and blacklist stay untouched when syncing dynamic subscription models", () => {
	const table = listing("claude-opus-5-5", "claude-sonnet-5-5", "claude-mythos-5", "claude-mythos-5-1", "claude-mythos-5-2");
	const overrides = { "claude-opus-5-5": { contextWindow: 200_000 } };
	const ownOpus = { id: "claude-opus-5-6", name: "My Opus 5.6", api: "claude-sdk-oauth", baseUrl: "claude-sdk-oauth", contextWindow: 200_000 };
	writeFileSync(
		file(),
		JSON.stringify({
			providers: {
				"anthropic-subscription": {
					modelOverrides: overrides,
					blacklist: ["claude-sonnet-5-6"],
					models: [ownOpus],
				},
			},
		}),
	);
	const catalog: DevCatalog = {
		anthropic: {
			models: {
				"claude-opus-5-6": devModel({ name: "Claude Opus 5.6", family: "claude-opus" }),
				"claude-sonnet-5-6": devModel({ name: "Claude Sonnet 5.6", family: "claude-sonnet" }),
				"claude-fable-5-2": devModel({ name: "Claude Fable 5.2", family: "claude-fable" }),
			},
		},
	};
	expect(syncSubscriptionModels(dir, login, table, catalog)).toEqual(["claude-fable-5-2"]);
	const sub = read().providers["anthropic-subscription"];
	expect(sub.modelOverrides).toEqual(overrides);
	expect(sub.blacklist).toEqual(["claude-sonnet-5-6"]);
	expect(sub.models[0]).toEqual(ownOpus);
	expect(sub.models.map((m: { id: string }) => m.id)).toEqual(["claude-opus-5-6", "claude-fable-5-2"]);
});

test("offline or failing models.dev fetch falls back safely to seed models without blocking or hammering the network", async () => {
	const saved = { file: modelsDev.file, fetchAsync: modelsDev.fetchAsync };
	let fetches = 0;
	modelsDev.file = join(dir, "missing-models-dev.json");
	modelsDev.fetchAsync = async () => {
		fetches++;
		return undefined;
	};
	resetModelCatalogs();
	try {
		expect(syncSubscriptionModels(dir, login, listing("claude-opus-5-5"))).toEqual(["claude-mythos-5", "claude-mythos-5-1", "claude-mythos-5-2", "claude-opus-5-6"]);
		await flush();
		expect(fetches).toBe(1);
		expect(readDevCatalog(true)).toBeUndefined();
		await flush();
		expect(fetches).toBe(1);
		clock.now += 16 * 60_000;
		expect(readDevCatalog(true)).toBeUndefined();
		await flush();
		expect(fetches).toBe(2);
	} finally {
		modelsDev.file = saved.file;
		modelsDev.fetchAsync = saved.fetchAsync;
		resetModelCatalogs();
	}
});
