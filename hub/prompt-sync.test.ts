import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfg, HUB_TOKEN, orchestratorModel, selectorOf } from "./config.ts";
import { ownerView } from "./gateway-added.ts";
import { msg } from "./i18n.ts";
import { modeContract, planPromptSync, type PromptSync } from "./orchestrator-parts.ts";
import type * as Orchestrator from "./orchestrator.ts";
import { agy, AGY_IMAGE_MODEL, AGY_ORCHESTRATOR_ASYNC, AGY_TOOL_HYGIENE } from "./runtime/agy.ts";
import { agySystemAppend } from "./runtime/agy-launch.ts";
import { claude } from "./runtime/claude.ts";
import { adapters } from "./runtime/index.ts";
import { omo } from "./runtime/omo.ts";
import { omp } from "./runtime/omp.ts";
import { flush } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./runtime/types.ts";
import { clearTrackedTimers } from "./shutdown.ts";
import { steerToken } from "./steer-mark.ts";

const mod: typeof Orchestrator = await import("./orchestrator.ts?prompt-sync");

class FakeAgent implements AgentProcess {
	static next = 9300;
	pid = FakeAgent.next++;
	sent: { text: string; mode: SendMode }[] = [];
	private queue: AgentEvent[] = [];
	private wake = Promise.withResolvers<void>();
	private exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly events = this.stream();
	constructor(readonly opts: SpawnOpts) {}
	private async *stream(): AsyncGenerator<AgentEvent> {
		for (;;) {
			while (this.queue.length) yield this.queue.shift()!;
			await this.wake.promise;
			this.wake = Promise.withResolvers<void>();
		}
	}
	async push(...events: AgentEvent[]): Promise<void> {
		this.queue.push(...events);
		this.wake.resolve();
		await flush();
	}
	send(text: string, mode: SendMode): void {
		this.sent.push({ text, mode });
	}
	abort = () => {};
	compact = () => {};
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = () => this.exit.resolve(0);
}

const started: FakeAgent[] = [];
const makeAdapter = (base: RuntimeAdapter): RuntimeAdapter => ({
	...base,
	start(opts) {
		const agent = new FakeAgent(opts);
		started.push(agent);
		return agent;
	},
	recentExchanges: () => "",
});

const savedCfg = { orchestrator: cfg.orchestrator };
const instances: Orchestrator.Orchestrator[] = [];
const dirs: string[] = [];

beforeAll(() => {
	adapters["sync-agy"] = makeAdapter(agy);
	adapters["sync-omp"] = makeAdapter(omp);
	adapters["sync-omo"] = makeAdapter(omo);
});

afterEach(() => {
	for (const o of instances.splice(0)) o.stop();
	cfg.orchestrator = savedCfg.orchestrator;
	clearTrackedTimers();
});

afterAll(() => {
	delete adapters["sync-agy"];
	delete adapters["sync-omp"];
	delete adapters["sync-omo"];
	Object.assign(cfg, savedCfg);
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function workspace(name: string) {
	const dir = mkdtempSync(join(tmpdir(), `prompt-sync-${name}-`));
	dirs.push(dir);
	const sessionFile = join(dir, "transcript.jsonl");
	const stateFile = join(dir, "state.json");
	writeFileSync(sessionFile, "{}\n");
	return { dir, sessionFile, stateFile };
}

test("planPromptSync matches every runtime's resume semantics and never leaks orchestrator async guidance into lanes", () => {
	expect(agy.caps.resumeKeepsSystem).toBe(true);
	expect(omp.caps.resumeKeepsSystem).toBeUndefined();
	expect(omo.caps.resumeKeepsSystem).toBeUndefined();
	expect(claude.caps.resumeKeepsSystem).toBeUndefined();
	expect(agySystemAppend("orchestrator")).toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(agySystemAppend("orchestrator")).toContain(AGY_TOOL_HYGIENE);
	expect(agySystemAppend("lane")).toContain(AGY_TOOL_HYGIENE);
	expect(agySystemAppend("lane")).not.toContain(AGY_ORCHESTRATOR_ASYNC);

	const imageNote = msg().imageGenNote(AGY_IMAGE_MODEL);
	const contract = "MODE-V1";

	const agyFresh = planPromptSync({ runtime: agy, contract, imageNote, resume: false });
	expect(agyFresh.pending).toBeUndefined();
	expect(agyFresh.baseline?.contract).toBeTruthy();
	expect(agyFresh.baseline?.runtime).toBeTruthy();
	expect(planPromptSync({ runtime: agy, contract, imageNote, resume: false }).baseline).toEqual(agyFresh.baseline);

	expect(planPromptSync({ runtime: agy, contract, imageNote, resume: true, prior: agyFresh.baseline })).toEqual({});

	const agyLegacy = planPromptSync({ runtime: agy, contract, imageNote, resume: true });
	expect(agyLegacy.pending?.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(agyLegacy.pending?.text).toContain(AGY_TOOL_HYGIENE);
	expect(agyLegacy.pending?.text).toContain(imageNote);
	expect(agyLegacy.pending?.text).toContain(contract);
	expect(agyLegacy.pending?.next).toEqual(agyFresh.baseline);

	const agyRuntimeOnly = planPromptSync({ runtime: agy, contract, imageNote, resume: true, prior: { contract: agyFresh.baseline!.contract, runtime: "old-runtime-hash" } });
	expect(agyRuntimeOnly.pending?.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(agyRuntimeOnly.pending?.text).not.toContain(contract);

	const agyContractOnly = planPromptSync({ runtime: agy, contract: "MODE-V2", imageNote, resume: true, prior: agyFresh.baseline });
	expect(agyContractOnly.pending?.text).toContain("MODE-V2");
	expect(agyContractOnly.pending?.text).not.toContain(AGY_ORCHESTRATOR_ASYNC);

	expect(planPromptSync({ runtime: omp, contract, imageNote: "", resume: false })).toEqual({});
	expect(planPromptSync({ runtime: omp, contract, imageNote: "", resume: true })).toEqual({});
	expect(planPromptSync({ runtime: omp, contract, imageNote: "", resume: true, prior: { contract: "stale" } })).toEqual({});

	for (const rt of [omo, claude]) {
		const fresh = planPromptSync({ runtime: rt, contract, imageNote: "", resume: false });
		expect(fresh.baseline?.contract).toBeTruthy();
		expect(fresh.baseline?.runtime).toBeUndefined();
		expect(planPromptSync({ runtime: rt, contract, imageNote: "", resume: true, prior: fresh.baseline })).toEqual({});
		expect(planPromptSync({ runtime: rt, contract, imageNote: "", resume: true })).toEqual({ baseline: fresh.baseline });
		const changed = planPromptSync({ runtime: rt, contract: "MODE-V2", imageNote: "", resume: true, prior: fresh.baseline });
		expect(changed.pending?.text).toContain("MODE-V2");
		expect(changed.pending?.text).not.toContain(AGY_ORCHESTRATOR_ASYNC);
	}

	const combined = `[dotz inbox] web msg=m1\n안녕하세요\n\n${agyLegacy.pending!.text}`;
	expect(ownerView(combined)).toBe("안녕하세요");
	expect(steerToken(HUB_TOKEN, "orchestrator:ch:1")).toBe(steerToken(HUB_TOKEN, "orchestrator:ch:1"));
});

test("agy fresh session saves hashes and subsequent unchanged resume adds zero tokens", async () => {
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "sync-agy" };
	const w = workspace("agy-fresh");
	const o = mod.createOrchestrator({ key: "ch:fresh", stateFile: w.stateFile, source: "conv:ch:fresh", keepalive: false, asks: false, env: { DOTZ_CONV: "ch:fresh" } });
	instances.push(o);

	o.deliver("[dotz inbox] ch:fresh first", true);
	const a1 = started.at(-1)!;
	expect(a1.opts.resume).toBeUndefined();
	expect(a1.opts.systemNote).toContain(modeContract(false));
	await a1.push({ type: "session", ref: w.sessionFile }, { type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });

	const saved1 = JSON.parse(readFileSync(w.stateFile, "utf8")) as { promptSync?: PromptSync };
	expect(saved1.promptSync?.contract).toBeTruthy();
	expect(saved1.promptSync?.runtime).toBeTruthy();

	expect(o.park()).toBe(true);
	await flush();

	o.deliver("[dotz inbox] ch:fresh second", true);
	const a2 = started.at(-1)!;
	expect(a2.opts.resume).toBe(w.sessionFile);
	expect(a2.sent).toEqual([{ text: "[dotz inbox] ch:fresh second", mode: "followUp" }]);
});

test("agy legacy and stale-hash resumed sessions (main, project conv, quick) sync once, retry on failed turn, and add zero tokens on later resumes", async () => {
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "sync-agy" };

	const w = workspace("agy-legacy");
	const curModel = selectorOf(orchestratorModel());
	writeFileSync(w.stateFile, JSON.stringify({ key: "ch:proj", sessionFile: w.sessionFile, runtime: "agy", model: curModel, activeModel: curModel }));
	const conv = mod.createOrchestrator({ key: "ch:proj", stateFile: w.stateFile, source: "conv:ch:proj", keepalive: false, asks: false, env: { DOTZ_CONV: "ch:proj" } });
	instances.push(conv);

	conv.deliver("[dotz inbox] ch:proj task 1", true);
	const p1 = started.at(-1)!;
	expect(p1.opts.resume).toBe(w.sessionFile);
	expect(p1.sent).toHaveLength(1);
	expect(p1.sent[0]!.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(p1.sent[0]!.text).toContain(AGY_TOOL_HYGIENE);

	await p1.push({ type: "session", ref: w.sessionFile }, { type: "turn_start" }, { type: "assistant", text: "", stop: "error", error: { text: "overloaded", kind: "transient", compaction: false } }, { type: "turn_end" });
	expect(JSON.parse(readFileSync(w.stateFile, "utf8")).promptSync).toBeUndefined();

	conv.deliver("[dotz inbox] ch:proj task 1 retry", true);
	expect(p1.sent.at(-1)!.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	await p1.push({ type: "turn_start" }, { type: "assistant", text: "done", stop: "stop" }, { type: "turn_end" });

	const committed = JSON.parse(readFileSync(w.stateFile, "utf8")) as { promptSync?: PromptSync };
	expect(committed.promptSync?.runtime).toBeTruthy();
	expect(committed.promptSync?.contract).toBeTruthy();

	conv.deliver("[dotz inbox] ch:proj task 2", true);
	expect(p1.sent.at(-1)!.text).toBe("[dotz inbox] ch:proj task 2");
	await p1.push({ type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });

	expect(conv.park()).toBe(true);
	await flush();
	conv.deliver("[dotz inbox] ch:proj task 3", true);
	const p2 = started.at(-1)!;
	expect(p2.opts.resume).toBe(w.sessionFile);
	expect(p2.sent).toEqual([{ text: "[dotz inbox] ch:proj task 3", mode: "followUp" }]);

	const wm = workspace("agy-main-stale");
	const fullContract = modeContract(false);
	const freshBaseline = planPromptSync({ runtime: agy, contract: fullContract, imageNote: msg().imageGenNote(AGY_IMAGE_MODEL), resume: false }).baseline!;
	writeFileSync(wm.stateFile, JSON.stringify({ sessionFile: wm.sessionFile, runtime: "agy", promptSync: { contract: freshBaseline.contract, runtime: "outdated-hash" } }));
	const main = mod.createOrchestrator({ key: "main", stateFile: wm.stateFile, source: "orchestrator", keepalive: false, asks: false });
	instances.push(main);
	main.deliver("[dotz inbox] web hi", true);
	const pm = started.at(-1)!;
	expect(pm.opts.resume).toBe(wm.sessionFile);
	expect(pm.sent[0]!.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(pm.sent[0]!.text).not.toContain("## Sessions and subagents");

	const wq = workspace("agy-quick");
	writeFileSync(wq.stateFile, JSON.stringify({ key: "quick", sessionFile: wq.sessionFile, runtime: "agy", promptSync: { contract: "old-contract", runtime: freshBaseline.runtime } }));
	const quick = mod.createOrchestrator({ key: "quick", stateFile: wq.stateFile, source: "conv:quick", keepalive: false, asks: false, light: true });
	instances.push(quick);
	quick.deliver("[dotz inbox] web:quick ping", true);
	const pq = started.at(-1)!;
	expect(pq.opts.resume).toBe(wq.sessionFile);
	expect(pq.sent[0]!.text).toContain("## Message layout");
	expect(pq.sent[0]!.text).not.toContain("## Routing");
	expect(pq.sent[0]!.text).not.toContain(AGY_ORCHESTRATOR_ASYNC);
});

test("omp resumed session gets zero duplicate injection even without stored promptSync", async () => {
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "sync-omp" };
	const w = workspace("omp-resume");
	writeFileSync(w.stateFile, JSON.stringify({ sessionFile: w.sessionFile, runtime: "omp" }));
	const o = mod.createOrchestrator({ key: "ch:omp", stateFile: w.stateFile, source: "conv:ch:omp", keepalive: false, asks: false });
	instances.push(o);
	o.deliver("[dotz inbox] ch:omp hello", true);
	const p = started.at(-1)!;
	expect(p.opts.resume).toBe(w.sessionFile);
	expect(p.sent).toEqual([{ text: "[dotz inbox] ch:omp hello", mode: "followUp" }]);
});
