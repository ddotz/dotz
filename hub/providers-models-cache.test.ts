// The model catalog is a child process (`omo --list-models`: ~0.5 s CPU, ~280 MB peak RSS, measured 2026-10-26). Every open page asks
// /api/models each minute and 구성 asks /api/harness every 15 s, so a 20 s cache started that process on nearly every poll. The list now
// stays until a login changes (auth.json), the runtime binary changes (an update) or 10 minutes pass, and concurrent asks share one process.
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { authFile } from "./apikey-policy.ts";
import { modelsDev, resetModelCatalogs } from "./fallback.ts";
import { availableModels, forgetProviderReads } from "./providers.ts";
import { clock, flush } from "./runtime/test-clock.ts";

const BARE = "provider  model  context  max-out  thinking  images\nanthropic-subscription  claude-opus-5-5  1M  128K  yes  yes\n";
const row = (id: string) => `anthropic-subscription  ${id}  1M  128K  yes  yes\n`;
// OmO lists every model dotz would add here, so dotz has none to add to models.json (the last test lists without them).
let TABLE = BARE + ["claude-mythos-5", "claude-mythos-5-1", "claude-mythos-5-2", "claude-opus-5-6"].map(row).join("");
const OMP_JSON = JSON.stringify({ models: [{ kind: "chat", selector: "anthropic/claude-opus-5-5", provider: "anthropic", reasoning: true }] });
let spawns = 0;
let gate: Promise<void> | undefined;
const spy = spyOn(Bun, "spawn").mockImplementation(((argv: string[]) => {
	spawns++;
	const text = argv.includes("--list-models") ? TABLE : OMP_JSON;
	const pending = gate;
	const stdout = pending
		? new ReadableStream<Uint8Array>({
				async start(c) {
					await pending;
					c.enqueue(new TextEncoder().encode(text));
					c.close();
				},
			})
		: new Response(text).body;
	return { stdout, exited: pending ? pending.then(() => 0) : Promise.resolve(0), kill() {} };
}) as unknown as typeof Bun.spawn);
afterAll(() => spy.mockRestore());

const auth = authFile();
mkdirSync(dirname(auth), { recursive: true });
writeFileSync(auth, JSON.stringify({ "anthropic-subscription": { type: "oauth" } }));
let stamp = 1_700_000_000;
const login = () => utimesSync(auth, ++stamp, ++stamp);

test("a page asking every minute starts the model list process once", async () => {
	login();
	await availableModels();
	spawns = 0;
	clock.now += 60_000;
	await availableModels();
	clock.now += 60_000;
	await availableModels();
	expect(spawns).toBe(0);
});

test("pages asking at the same moment share one process", async () => {
	clock.now += 11 * 60_000;
	spawns = 0;
	const lists = await Promise.all([availableModels(), availableModels(), availableModels()]);
	expect(lists[0]).toEqual(lists[2]);
	expect(spawns).toBeLessThanOrEqual(2); // one per runtime in use (OmO and/or omp), not one per page
	const once = spawns;
	spawns = 0;
	await Promise.all([availableModels(), availableModels()]);
	expect(spawns).toBe(0);
	expect(once).toBeGreaterThan(0);
});

test("a changed login (auth.json) is listed at the next ask, not 10 minutes later", async () => {
	await availableModels();
	spawns = 0;
	clock.now += 1000;
	login();
	await availableModels();
	expect(spawns).toBeGreaterThan(0);
});

test("a model added to the agent's models.json is listed at the next ask, not 10 minutes later", async () => {
	const models = join(dirname(auth), "models.json");
	writeFileSync(models, JSON.stringify({ providers: {} }));
	utimesSync(models, ++stamp, ++stamp);
	await availableModels();
	spawns = 0;
	clock.now += 1000;
	await availableModels();
	expect(spawns).toBe(0);
	utimesSync(models, ++stamp, ++stamp);
	await availableModels();
	expect(spawns).toBeGreaterThan(0);
});

test("the models OmO's Claude login lacks are written to models.json and the next ask reads the list again", async () => {
	const models = join(dirname(auth), "models.json");
	rmSync(models, { force: true });
	TABLE = BARE;
	login();
	await availableModels();
	const ids = JSON.parse(readFileSync(models, "utf8")).providers["anthropic-subscription"].models.map((m: { id: string }) => m.id);
	expect(ids).toEqual(["claude-mythos-5", "claude-mythos-5-1", "claude-mythos-5-2", "claude-opus-5-6"]);
	TABLE = BARE + ids.map(row).join("");
	spawns = 0;
	clock.now += 1000;
	const listed = await availableModels();
	expect(spawns).toBeGreaterThan(0);
	expect(listed.map(m => m.selector)).toContain("anthropic/claude-mythos-5-2");
	spawns = 0;
	clock.now += 1000;
	await availableModels();
	expect(spawns).toBe(0);
});

test("stale-while-revalidate returns cached models immediately on expired TTL and refreshes in background, while forgetProviderReads forces a fresh read", async () => {
	TABLE = BARE + row("claude-mythos-5") + row("claude-mythos-5-1") + row("claude-mythos-5-2") + row("claude-opus-5-6");
	forgetProviderReads();
	const initial = await availableModels();
	expect(initial.map(m => m.selector)).not.toContain("anthropic/claude-sonnet-6");

	// Expire TTL without changing file stamps; hold the background refresh open behind a gate.
	let release!: () => void;
	gate = new Promise<void>(r => (release = r));
	TABLE = BARE + row("claude-mythos-5") + row("claude-mythos-5-1") + row("claude-mythos-5-2") + row("claude-sonnet-6");
	clock.now += 11 * 60_000;
	spawns = 0;
	const staleReply = await availableModels();
	// Returned immediately without waiting for `release()`, while triggering one background refresh.
	expect(staleReply.map(m => m.selector)).toEqual(initial.map(m => m.selector));
	expect(spawns).toBeGreaterThan(0);

	// Complete the background refresh; the next read serves the fresh catalog with no new spawn.
	release();
	gate = undefined;
	await flush();
	spawns = 0;
	const freshReply = await availableModels();
	expect(spawns).toBe(0);
	expect(freshReply.map(m => m.selector)).toContain("anthropic/claude-sonnet-6");

	// Explicit invalidation still forces a blocking fresh read.
	TABLE = BARE + row("claude-mythos-5") + row("claude-mythos-5-1") + row("claude-mythos-5-2") + row("claude-opus-5-6");
	forgetProviderReads();
	spawns = 0;
	const forced = await availableModels();
	expect(spawns).toBeGreaterThan(0);
	expect(forced.map(m => m.selector)).not.toContain("anthropic/claude-sonnet-6");
});

test("updating the shared models.dev cache invalidates modelsStamp and syncs newly discovered subscription models", async () => {
	const models = join(dirname(auth), "models.json");
	const prevDev = readFileSync(modelsDev.file, "utf8");
	try {
		rmSync(models, { force: true });
		TABLE = BARE + ["claude-mythos-5", "claude-mythos-5-1", "claude-mythos-5-2", "claude-opus-5-6", "claude-sonnet-5-5"].map(row).join("");
		writeFileSync(modelsDev.file, "{}");
		utimesSync(modelsDev.file, ++stamp, ++stamp);
		resetModelCatalogs();
		forgetProviderReads();
		await availableModels();
		spawns = 0;
		clock.now += 1000;
		await availableModels();
		expect(spawns).toBe(0);

		writeFileSync(
			modelsDev.file,
			JSON.stringify({
				anthropic: {
					models: {
						"claude-sonnet-5-6": {
							name: "Claude Sonnet 5.6",
							family: "claude-sonnet",
							release_date: "2026-12-21",
							reasoning: true,
							tool_call: true,
							modalities: { input: ["text", "image"], output: ["text"] },
							limit: { context: 1_000_000, output: 128_000 },
							cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
						},
					},
				},
			}),
		);
		utimesSync(modelsDev.file, ++stamp, ++stamp);
		await availableModels();
		const syncedIds = JSON.parse(readFileSync(models, "utf8")).providers["anthropic-subscription"].models.map((m: { id: string }) => m.id);
		expect(syncedIds).toContain("claude-sonnet-5-6");

		TABLE += row("claude-sonnet-5-6");
		spawns = 0;
		clock.now += 1000;
		const listed = await availableModels();
		expect(listed.map(m => m.selector)).toContain("anthropic/claude-sonnet-5-6");
		spawns = 0;
		clock.now += 1000;
		await availableModels();
		expect(spawns).toBe(0);
	} finally {
		writeFileSync(modelsDev.file, prevDev);
		utimesSync(modelsDev.file, ++stamp, ++stamp);
		resetModelCatalogs();
	}
});
