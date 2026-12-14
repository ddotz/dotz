import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfg, HUB_TOKEN, orchestratorModel, selectorOf } from "./config.ts";
import { REST_QUIET_MS } from "./context.ts";
import { ownerView } from "./gateway-added.ts";
import { msg } from "./i18n.ts";
import { mediaPromptNote } from "./media-models.ts";
import { modeContract, planPromptSync, type PromptSync } from "./orchestrator-parts.ts";
import type * as Orchestrator from "./orchestrator.ts";
import { agy, AGY_IMAGE_MODEL, AGY_ORCHESTRATOR_ASYNC, AGY_TOOL_HYGIENE } from "./runtime/agy.ts";
import { agySystemAppend } from "./runtime/agy-launch.ts";
import { claude } from "./runtime/claude.ts";
import { adapters } from "./runtime/index.ts";
import { omo } from "./runtime/omo.ts";
import { omp } from "./runtime/omp.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./runtime/types.ts";
import { clearTrackedTimers } from "./shutdown.ts";
import { steerToken } from "./steer-mark.ts";

const mod: typeof Orchestrator = await import("./orchestrator.ts?prompt-sync");

class FakeAgent implements AgentProcess {
	static next = 9300;
	pid = FakeAgent.next++;
	sent: { text: string; mode: SendMode }[] = [];
	compacts = 0;
	asyncBusy = false;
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
	compact = () => {
		this.compacts++;
	};
	awaitingAsync = () => this.asyncBusy;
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
	recentExchanges: () => "IN: 이전 요청\n\nYOU: 이전 답변",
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
	expect(agyFresh.baseline?.system).toEqual({ contract: agyFresh.baseline?.contract, runtime: agyFresh.baseline?.runtime });
	expect(planPromptSync({ runtime: agy, contract, imageNote, resume: false }).baseline).toEqual(agyFresh.baseline);

	expect(planPromptSync({ runtime: agy, contract, imageNote, resume: true, prior: agyFresh.baseline })).toEqual({});

	const agyLegacy = planPromptSync({ runtime: agy, contract, imageNote, resume: true });
	expect(agyLegacy.pending?.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(agyLegacy.pending?.text).toContain(AGY_TOOL_HYGIENE);
	expect(agyLegacy.pending?.text).toContain(imageNote);
	expect(agyLegacy.pending?.text).toContain(contract);
	expect(agyLegacy.pending?.next).toEqual({ contract: agyFresh.baseline?.contract, runtime: agyFresh.baseline?.runtime, system: {} });

	const agyRuntimeOnly = planPromptSync({ runtime: agy, contract, imageNote, resume: true, prior: { contract: agyFresh.baseline!.contract, runtime: "old-runtime-hash", system: { contract: agyFresh.baseline!.contract, runtime: "old-runtime-hash" } } });
	expect(agyRuntimeOnly.pending?.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(agyRuntimeOnly.pending?.text).not.toContain(contract);
	expect(agyRuntimeOnly.pending?.next.system).toEqual({ contract: agyFresh.baseline!.contract, runtime: "old-runtime-hash" });

	const agyContractOnly = planPromptSync({ runtime: agy, contract: "MODE-V2", imageNote, resume: true, prior: agyFresh.baseline });
	expect(agyContractOnly.pending?.text).toContain("MODE-V2");
	expect(agyContractOnly.pending?.text).not.toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(agyContractOnly.pending?.next.system).toEqual(agyFresh.baseline?.system);

	for (const rt of [omp, omo, claude]) {
		expect(planPromptSync({ runtime: rt, contract, imageNote: "", resume: false })).toEqual({});
		expect(planPromptSync({ runtime: rt, contract, imageNote: "", resume: true })).toEqual({});
		expect(planPromptSync({ runtime: rt, contract, imageNote: "", resume: true, prior: { contract: "stale" } })).toEqual({});
	}

	const firstPromptRt = { ...omo, caps: { ...omo.caps, modeInSystem: undefined } };
	const fresh = planPromptSync({ runtime: firstPromptRt, contract, imageNote: "", resume: false });
	expect(fresh.baseline?.contract).toBeTruthy();
	expect(fresh.baseline?.runtime).toBeUndefined();
	expect(planPromptSync({ runtime: firstPromptRt, contract, imageNote: "", resume: true, prior: fresh.baseline })).toEqual({});
	expect(planPromptSync({ runtime: firstPromptRt, contract, imageNote: "", resume: true })).toEqual({ baseline: fresh.baseline });
	const changed = planPromptSync({ runtime: firstPromptRt, contract: "MODE-V2", imageNote: "", resume: true, prior: fresh.baseline });
	expect(changed.pending?.text).toContain("MODE-V2");
	expect(changed.pending?.text).not.toContain(AGY_ORCHESTRATOR_ASYNC);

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
	expect(saved1.promptSync?.system).toEqual({ contract: saved1.promptSync?.contract, runtime: saved1.promptSync?.runtime });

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
	const freshBaseline = planPromptSync({ runtime: agy, contract: fullContract, imageNote: mediaPromptNote(AGY_IMAGE_MODEL), resume: false }).baseline!;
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

test("agy manual /compact re-arms missing delta on stale sessions (live and after park) while fresh sessions add zero tokens", async () => {
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "sync-agy" };
	const curModel = selectorOf(orchestratorModel());

	const wf = workspace("agy-fresh-compact");
	const fresh = mod.createOrchestrator({ key: "ch:fresh-c", stateFile: wf.stateFile, source: "conv:ch:fresh-c", keepalive: false, asks: false, env: { DOTZ_CONV: "ch:fresh-c" } });
	instances.push(fresh);
	fresh.deliver("[dotz inbox] ch:fresh-c first", true);
	const af = started.at(-1)!;
	await af.push({ type: "session", ref: wf.sessionFile }, { type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });
	fresh.compact();
	expect(af.compacts).toBe(1);
	await af.push({ type: "compaction", state: "done", tokensBefore: 200_000 });
	fresh.deliver("[dotz inbox] ch:fresh-c after compact", true);
	const afterFresh = af.sent.at(-1)!.text;
	expect(afterFresh).toContain(msg().retainNudge);
	expect(afterFresh).not.toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(afterFresh).not.toContain("## Sessions and subagents");

	const ws = workspace("agy-stale-compact");
	writeFileSync(ws.stateFile, JSON.stringify({ key: "ch:stale-c", sessionFile: ws.sessionFile, runtime: "agy", model: curModel, activeModel: curModel }));
	const stale = mod.createOrchestrator({ key: "ch:stale-c", stateFile: ws.stateFile, source: "conv:ch:stale-c", keepalive: false, asks: false, env: { DOTZ_CONV: "ch:stale-c" } });
	instances.push(stale);
	stale.deliver("[dotz inbox] ch:stale-c t1", true);
	const as1 = started.at(-1)!;
	expect(as1.sent[0]!.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	await as1.push({ type: "session", ref: ws.sessionFile }, { type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });

	stale.deliver("[dotz inbox] ch:stale-c t2", true);
	expect(as1.sent.at(-1)!.text).toBe("[dotz inbox] ch:stale-c t2");
	await as1.push({ type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });

	stale.compact();
	expect(as1.compacts).toBe(1);
	await as1.push({ type: "compaction", state: "done", tokensBefore: 250_000 });
	const reverted = JSON.parse(readFileSync(ws.stateFile, "utf8")) as { promptSync?: PromptSync };
	expect(reverted.promptSync).toEqual({ system: {} });

	stale.deliver("[dotz inbox] ch:stale-c t3", true);
	expect(as1.sent.at(-1)!.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(as1.sent.at(-1)!.text).toContain("## Sessions and subagents");
	await as1.push({ type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });

	stale.deliver("[dotz inbox] ch:stale-c t4", true);
	expect(as1.sent.at(-1)!.text).toBe("[dotz inbox] ch:stale-c t4");
	await as1.push({ type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });

	stale.compact();
	await as1.push({ type: "compaction", state: "done", tokensBefore: 260_000 });
	expect(stale.park()).toBe(true);
	await flush();
	stale.deliver("[dotz inbox] ch:stale-c after park", true);
	const as2 = started.at(-1)!;
	expect(as2.opts.resume).toBe(ws.sessionFile);
	expect(as2.sent[0]!.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	await as2.push({ type: "session", ref: ws.sessionFile }, { type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });
	stale.deliver("[dotz inbox] ch:stale-c after park 2", true);
	expect(as2.sent.at(-1)!.text).toBe("[dotz inbox] ch:stale-c after park 2");

	const wp = workspace("agy-partial-compact");
	const fullContract = modeContract(false);
	const freshBaseline = planPromptSync({ runtime: agy, contract: fullContract, imageNote: mediaPromptNote(AGY_IMAGE_MODEL), resume: false }).baseline!;
	writeFileSync(wp.stateFile, JSON.stringify({
		key: "ch:partial-c",
		sessionFile: wp.sessionFile,
		runtime: "agy",
		model: curModel,
		activeModel: curModel,
		promptSync: { contract: freshBaseline.contract, runtime: freshBaseline.runtime, system: { contract: freshBaseline.contract, runtime: "old-runtime" } },
	}));
	const partial = mod.createOrchestrator({ key: "ch:partial-c", stateFile: wp.stateFile, source: "conv:ch:partial-c", keepalive: false, asks: false, env: { DOTZ_CONV: "ch:partial-c" } });
	instances.push(partial);
	partial.deliver("[dotz inbox] ch:partial-c t1", true);
	const ap = started.at(-1)!;
	expect(ap.sent[0]!.text).toBe("[dotz inbox] ch:partial-c t1");
	await ap.push({ type: "session", ref: wp.sessionFile }, { type: "turn_start" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });
	partial.compact();
	await ap.push({ type: "compaction", state: "done", tokensBefore: 250_000 });
	partial.deliver("[dotz inbox] ch:partial-c t2", true);
	expect(ap.sent.at(-1)!.text).toContain(AGY_ORCHESTRATOR_ASYNC);
	expect(ap.sent.at(-1)!.text).not.toContain("## Sessions and subagents");
});

test("agy auto-rotates with handover at context limit (main and project conv) instead of compacting, and waits for live subagents", async () => {
	expect(agy.caps.contextLimit).toBe("rotate");
	expect(agy.caps.restCompact).toBeUndefined();
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "sync-agy", rotate_tokens: 400_000 };
	const curModel = selectorOf(orchestratorModel());

	for (const kind of ["main", "ch:proj-rot"] as const) {
		const w = workspace(`agy-rot-${kind.replace(":", "-")}`);
		const rotatedFile = join(w.dir, "rotated.jsonl");
		writeFileSync(rotatedFile, "{}\n");
		writeFileSync(w.stateFile, JSON.stringify({ ...(kind === "main" ? {} : { key: kind }), sessionFile: w.sessionFile, runtime: "agy", model: curModel, activeModel: curModel }));
		const o = mod.createOrchestrator({ key: kind, stateFile: w.stateFile, source: kind === "main" ? "orchestrator" : `conv:${kind}`, keepalive: false, asks: false, ...(kind === "main" ? {} : { env: { DOTZ_CONV: kind }, scope: () => `Scope for ${kind}` }) });
		instances.push(o);

		o.deliver(`[dotz inbox] ${kind} turn 1`, true);
		const a1 = started.at(-1)!;
		expect(a1.opts.resume).toBe(w.sessionFile);
		await a1.push({ type: "session", ref: w.sessionFile }, { type: "turn_start" }, { type: "usage", tokens: 410_000, window: 1_000_000 }, { type: "assistant", text: "ok1", stop: "stop" }, { type: "turn_end" });
		expect(started.at(-1)).toBe(a1);

		a1.asyncBusy = true;
		o.deliver(`[dotz inbox] ${kind} turn 2`, true);
		await a1.push({ type: "turn_start" }, { type: "usage", tokens: 420_000, window: 1_000_000 }, { type: "assistant", text: "ok2", stop: "stop" }, { type: "turn_end" });
		expect(a1.compacts).toBe(0);
		expect(started.at(-1)).toBe(a1);

		a1.asyncBusy = false;
		await advance(5_000);
		expect(started.at(-1)).toBe(a1);
		await advance(5_000);
		await advance(5_000);
		await advance(5_000);
		const a2 = started.at(-1)!;
		expect(a2).not.toBe(a1);
		expect(a2.opts.resume).toBeUndefined();
		expect(a2.opts.systemNote).toContain(modeContract(false));
		expect(a2.sent).toEqual([]);

		await a2.push({ type: "session", ref: rotatedFile });
		const savedAfter = JSON.parse(readFileSync(w.stateFile, "utf8")) as { sessionFile?: string; promptSync?: PromptSync };
		expect(savedAfter.sessionFile).toBe(rotatedFile);
		expect(savedAfter.promptSync?.system).toEqual({ contract: savedAfter.promptSync?.contract, runtime: savedAfter.promptSync?.runtime });

		o.deliver(`[dotz inbox] ${kind} turn 3`, true);
		expect(a2.sent).toHaveLength(1);
		const bootstrap = a2.sent[0]!.text;
		expect(bootstrap).toContain("[handover]");
		expect(bootstrap).toContain("IN: 이전 요청");
		expect(bootstrap).toContain(`[dotz inbox] ${kind} turn 3`);
		if (kind !== "main") expect(bootstrap).toContain(`Scope for ${kind}`);
	}
});

test("agy stale resumed session auto-rotates to upgrade systemPrompt once idle at rest, while fresh session stays put", async () => {
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "sync-agy" };
	const curModel = selectorOf(orchestratorModel());

	const ws = workspace("agy-upgrade-stale");
	const upgradedFile = join(ws.dir, "upgraded.jsonl");
	writeFileSync(upgradedFile, "{}\n");
	const fullContract = modeContract(false);
	const freshBaseline = planPromptSync({ runtime: agy, contract: fullContract, imageNote: mediaPromptNote(AGY_IMAGE_MODEL), resume: false }).baseline!;
	writeFileSync(ws.stateFile, JSON.stringify({ key: "ch:stale-up", sessionFile: ws.sessionFile, runtime: "agy", model: curModel, activeModel: curModel, promptSync: { contract: freshBaseline.contract, runtime: freshBaseline.runtime } }));
	const stale = mod.createOrchestrator({ key: "ch:stale-up", stateFile: ws.stateFile, source: "conv:ch:stale-up", keepalive: false, asks: false, env: { DOTZ_CONV: "ch:stale-up" }, restBlocked: () => false });
	const answers: string[] = [];
	stale.setAnswerHandlers(() => {}, text => void answers.push(text));
	instances.push(stale);

	stale.deliver("[dotz inbox] ch:stale-up hi", true);
	const a1 = started.at(-1)!;
	await a1.push({ type: "session", ref: ws.sessionFile }, { type: "turn_start" }, { type: "user", text: "[dotz inbox] ch:stale-up hi" }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });
	expect(answers).toEqual(["ok"]);
	await advance(REST_QUIET_MS - 60_000);
	expect(started.at(-1)).toBe(a1);

	await advance(2 * 60_000);
	const a2 = started.at(-1)!;
	expect(a2).not.toBe(a1);
	expect(a2.opts.resume).toBeUndefined();
	expect(a2.sent).toEqual([]);
	await a2.push({ type: "session", ref: upgradedFile });
	expect(answers).toEqual(["ok"]);
	expect(stale.orch.lastText).toBe("ok");

	const countAfterUpgrade = started.length;
	await advance(REST_QUIET_MS + 5 * 60_000);
	expect(started.length).toBe(countAfterUpgrade);
	expect(a2.compacts).toBe(0);

	stale.deliver("[dotz inbox] ch:stale-up after upgrade", true);
	expect(a2.sent).toHaveLength(1);
	expect(a2.sent[0]!.text).toContain("[handover]");
	expect(a2.sent[0]!.text).toContain("[dotz inbox] ch:stale-up after upgrade");
});
