import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerReview } from "./answer-words.ts";
import { cfg, orchestratorModel, selectorOf } from "./config.ts";
import { handlerParityFindings, loadTree } from "./engineering-rules.ts";
import { ERROR_STREAK_STOP } from "./fallback.ts";
import { msg } from "./i18n.ts";
import { limitAlertsFile } from "./limit-alert.ts";
import { ERROR_ASK_HOLD_MS, errorAskFile } from "./orch-error.ts";
import { modeContract, planPromptSync, type PromptSync } from "./orchestrator-parts.ts";
import type * as Orchestrator from "./orchestrator.ts";
import { createPrompts, type Pending, type PromptDeps, type WorkRow } from "./prompts.ts";
import { agy, AGY_IMAGE_MODEL, AGY_ORCHESTRATOR_ASYNC, AGY_TOOL_HYGIENE } from "./runtime/agy.ts";
import { agySystemAppend } from "./runtime/agy-launch.ts";
import { claude } from "./runtime/claude.ts";
import { adapters } from "./runtime/index.ts";
import { omo } from "./runtime/omo.ts";
import { omp } from "./runtime/omp.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, RuntimeId, SendMode, SpawnOpts } from "./runtime/types.ts";
import { clearTrackedTimers } from "./shutdown.ts";

const mod: typeof Orchestrator = await import("./orchestrator.ts?surface-parity");

class FakeAgent implements AgentProcess {
	static next = 9600;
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
	recentExchanges: () => "IN: 이전 요청\n\nYOU: 이전 답변",
});

const RUNTIMES = [
	{ key: "parity-agy", base: agy },
	{ key: "parity-omp", base: omp },
	{ key: "parity-omo", base: omo },
	{ key: "parity-claude", base: claude },
] as const;

const SURFACES = [
	{ id: "main", key: "main", source: "orchestrator", target: "web", env: undefined, scope: undefined },
	{ id: "conv:project", key: "ch:proj", source: "conv:ch:proj", target: "ch:proj", env: { DOTZ_CONV: "ch:proj" }, scope: () => "Scope for ch:proj" },
] as const;

const LIFECYCLES = ["fresh", "resumed"] as const;

const savedCfg = { orchestrator: cfg.orchestrator };
const instances: Orchestrator.Orchestrator[] = [];
const dirs: string[] = [];

beforeAll(() => {
	for (const r of RUNTIMES) adapters[r.key] = makeAdapter(r.base);
});

afterEach(() => {
	for (const o of instances.splice(0)) o.stop();
	cfg.orchestrator = savedCfg.orchestrator;
	clearTrackedTimers();
});

afterAll(() => {
	for (const r of RUNTIMES) delete adapters[r.key];
	Object.assign(cfg, savedCfg);
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function workspace(name: string) {
	const dir = mkdtempSync(join(tmpdir(), `surface-parity-${name}-`));
	dirs.push(dir);
	const sessionFile = join(dir, "session.jsonl");
	const stateFile = join(dir, "state.json");
	writeFileSync(sessionFile, "{}\n");
	return { dir, sessionFile, stateFile };
}

function createHarness(o: { surface: (typeof SURFACES)[number]; lifecycle: (typeof LIFECYCLES)[number]; runtimeKey: string; runtimeId: RuntimeId; priorState?: Record<string, unknown> }) {
	cfg.orchestrator = { ...cfg.orchestrator, runtime: o.runtimeKey };
	const w = workspace(`${o.surface.id.replace(":", "-")}-${o.lifecycle}-${o.runtimeId}`);
	const curModel = selectorOf(orchestratorModel());
	if (o.lifecycle === "resumed") {
		writeFileSync(w.stateFile, JSON.stringify({
			...(o.surface.key === "main" ? {} : { key: o.surface.key }),
			sessionFile: w.sessionFile,
			runtime: o.runtimeId,
			model: curModel,
			activeModel: curModel,
			...o.priorState,
		}));
	}
	const orch = mod.createOrchestrator({
		key: o.surface.key,
		stateFile: w.stateFile,
		source: o.surface.source,
		keepalive: false,
		asks: false,
		...(o.surface.env ? { env: o.surface.env } : {}),
		...(o.surface.scope ? { scope: o.surface.scope } : {}),
	});
	instances.push(orch);

	const posts: { target: string; text: string; replyTo?: string }[] = [];
	const quietNotes: string[] = [];
	const announces: { target: string; text: string; worker?: string }[] = [];
	const rows = new Map<string, WorkRow>();
	const hooks = { alerts: [] as string[], notices: [] as string[], errors: [] as string[], idles: 0, restarted: 0, cancelled: 0, headers: 0 };

	const q = createPrompts({
		deliver: (text, owner, deep) => orch.deliver(text, owner, deep),
		steer: text => orch.steer(text),
		working: () => orch.orch.status === "working",
		keepalive: orch.inKeepalive,
		note: (_t, _r, text) => text,
		isNote: () => false,
		home: o.surface.target,
		review: answerReview(() => orch.orch.status === "idle" || orch.orch.status === "working"),
		post: async (target, text, replyTo) => (posts.push({ target, text, replyTo }), { delivered: true }),
		quietNote: (_target, text) => void quietNotes.push(text),
		announce: (target, text, worker) => void announces.push({ target, text, worker }),
		clearProgress: () => {},
		persist: (_open: Pending[]) => {},
		log: () => {},
		work: () => [...rows.values()],
	} as PromptDeps);

	orch.setAnswerHandlers(q.onPrompt, q.onAnswer, q.onText, failed => q.settleTurn(failed));
	orch.setWorkerHandlers(
		ws => {
			q.workersSpawned(ws);
			for (const item of ws) rows.set(item.id, { id: item.id, status: "running", startedAt: Date.now(), target: o.surface.target, description: item.description ?? item.id });
		},
		ids => {
			for (const id of ids) {
				const r = rows.get(id);
				if (r) r.status = "done";
			}
			q.workersDone(ids);
		},
		q.workersSteered,
	);
	orch.setAlertHandler(t => void hooks.alerts.push(t));
	orch.setNoticeHandler(t => void hooks.notices.push(t));
	orch.setErrorHandler(e => void hooks.errors.push(e.text));
	orch.setIdleHandler(() => { hooks.idles++; });
	orch.setRestartedHandler(() => (hooks.restarted++, { replayed: 0, texts: [] }));
	orch.setOwnerCancel(() => (hooks.cancelled++, o.surface.target));
	orch.setTurnHeader(() => (hooks.headers++, ""));
	orch.setResumeExtra(() => "");

	return { w, orch, q, posts, quietNotes, announces, rows, hooks };
}

describe("session and runtime surface parity matrix", () => {
	test("1 handler registration parity holds statically on the real tree and fires identically across [main, conv:project] x [fresh, resumed] x [agy, omp, omo, claude]", async () => {
		const root = join(import.meta.dir, "..");
		expect(handlerParityFindings(loadTree(root))).toEqual([]);

		for (const surface of SURFACES) {
			for (const lifecycle of LIFECYCLES) {
				for (const rt of RUNTIMES) {
					rmSync(errorAskFile(), { force: true });
					rmSync(limitAlertsFile(), { force: true });
					const h = createHarness({ surface, lifecycle, runtimeKey: rt.key, runtimeId: rt.base.id });
					h.q.deliver(`[dotz inbox] ${surface.target} hello`, { target: surface.target, replyTo: "m0", owner: true });
					const a = started.at(-1)!;
					const sent = a.sent.at(-1)!.text;
					await a.push(
						{ type: "session", ref: h.w.sessionFile },
						{ type: "turn_start" },
						{ type: "user", text: sent },
						{ type: "fallback", from: "m/a", to: "m/b" },
						{ type: "fallback", from: "m/a", to: "m/b", worker: true },
						{ type: "assistant", text: "응답 완료", stop: "stop" },
						{ type: "turn_end" },
					);
					await advance(250);

					expect(h.posts).toEqual([{ target: surface.target, text: "응답 완료", replyTo: "m0" }]);
					expect(h.hooks.headers).toBeGreaterThan(0);
					expect(h.hooks.alerts).toHaveLength(1);
					expect(h.hooks.notices).toHaveLength(1);
					expect(h.hooks.idles).toBe(1);

					h.orch.cancelByOwner();
					expect(h.hooks.cancelled).toBe(1);

					h.orch.resumeAfterError();
					await flush();
					expect(h.hooks.restarted).toBe(1);

					rmSync(errorAskFile(), { force: true });
					rmSync(limitAlertsFile(), { force: true });
					const a2 = started.at(-1)!;
					for (let i = 0; i < ERROR_STREAK_STOP; i++) {
						await a2.push({ type: "turn_start" }, { type: "assistant", text: "", stop: "error", error: { text: `boom-${i}`, kind: undefined, compaction: false } }, { type: "turn_end" });
					}
					expect(h.orch.orch.error).toBeDefined();
					await advance(ERROR_ASK_HOLD_MS);
					expect(h.hooks.errors).toHaveLength(1);
					h.orch.stop();
				}
			}
		}
	});

	test("2 promptSync and agy async delegation guidance hold across [main, conv:project] x [fresh, resumed] x [agy, omp, omo, claude] plus light parity", async () => {
		const fullContract = modeContract(false);
		const imageNote = msg().imageGenNote(AGY_IMAGE_MODEL);

		for (const surface of SURFACES) {
			for (const rt of RUNTIMES) {
				const fresh = createHarness({ surface, lifecycle: "fresh", runtimeKey: rt.key, runtimeId: rt.base.id });
				fresh.q.deliver(`[dotz inbox] ${surface.target} fresh-1`, { target: surface.target, replyTo: "f1", owner: true });
				const af = started.at(-1)!;
				expect(af.opts.resume).toBeUndefined();
				if (surface.key === "main") expect(af.opts.env.DOTZ_CONV).toBeUndefined();
				else expect(af.opts.env.DOTZ_CONV).toBe(surface.key);

				if (rt.base.caps.modeInSystem) {
					expect(af.opts.systemNote).toContain(fullContract);
				} else {
					expect(af.opts.systemNote).not.toContain(fullContract);
					expect(af.sent[0]!.text).toContain(fullContract);
				}
				if (surface.scope) expect(af.sent[0]!.text).toContain(surface.scope());

				if (rt.base.id === "agy") {
					const appended = agySystemAppend("orchestrator", af.opts);
					expect(appended).toContain(AGY_TOOL_HYGIENE);
					expect(appended).toContain(AGY_ORCHESTRATOR_ASYNC);
					expect(af.opts.systemNote).toContain(imageNote);
				}

				await af.push({ type: "session", ref: fresh.w.sessionFile }, { type: "turn_start" }, { type: "user", text: af.sent.at(-1)!.text }, { type: "assistant", text: "ok", stop: "stop" }, { type: "turn_end" });
				const saved = JSON.parse(readFileSync(fresh.w.stateFile, "utf8")) as { promptSync?: PromptSync };
				if (rt.base.id === "agy") {
					expect(saved.promptSync?.contract).toBeTruthy();
					expect(saved.promptSync?.runtime).toBeTruthy();
					expect(saved.promptSync?.system).toEqual({ contract: saved.promptSync?.contract, runtime: saved.promptSync?.runtime });
				} else if (rt.base.caps.modeInSystem && !rt.base.caps.resumeKeepsSystem) {
					expect(saved.promptSync).toBeUndefined();
				} else {
					expect(saved.promptSync?.contract).toBeTruthy();
					expect(saved.promptSync?.runtime).toBeUndefined();
				}

				const stalePrior: Record<string, unknown> =
					rt.base.id === "agy"
						? {}
						: rt.base.caps.modeInSystem && !rt.base.caps.resumeKeepsSystem
							? {}
							: { promptSync: { contract: "stale-contract-hash" } };
				const resumed = createHarness({ surface, lifecycle: "resumed", runtimeKey: rt.key, runtimeId: rt.base.id, priorState: stalePrior });
				resumed.q.deliver(`[dotz inbox] ${surface.target} resumed-1`, { target: surface.target, replyTo: "r1", owner: true });
				const ar = started.at(-1)!;
				expect(ar.opts.resume).toBe(resumed.w.sessionFile);
				const firstResumedPrompt = ar.sent[0]!.text;

				if (rt.base.id === "agy") {
					expect(firstResumedPrompt).toContain(AGY_ORCHESTRATOR_ASYNC);
					expect(firstResumedPrompt).toContain(AGY_TOOL_HYGIENE);
					expect(firstResumedPrompt).toContain(imageNote);
					expect(firstResumedPrompt).toContain(fullContract);
				} else if (rt.base.caps.modeInSystem && !rt.base.caps.resumeKeepsSystem) {
					expect(firstResumedPrompt).toBe(`[dotz inbox] ${surface.target} resumed-1`);
				} else {
					expect(firstResumedPrompt).toContain(fullContract);
					expect(firstResumedPrompt).not.toContain(AGY_ORCHESTRATOR_ASYNC);
				}

				await ar.push({ type: "session", ref: resumed.w.sessionFile }, { type: "turn_start" }, { type: "user", text: firstResumedPrompt }, { type: "assistant", text: "resumed-ok", stop: "stop" }, { type: "turn_end" });
				resumed.q.deliver(`[dotz inbox] ${surface.target} resumed-2`, { target: surface.target, replyTo: "r2", owner: true });
				expect(ar.sent.at(-1)!.text).toBe(`[dotz inbox] ${surface.target} resumed-2`);
			}
		}

		const quickContract = modeContract(true);
		const normalPlan = planPromptSync({ runtime: agy, contract: fullContract, imageNote, resume: false });
		const lightPlan = planPromptSync({ runtime: agy, contract: quickContract, imageNote, resume: false, light: true });
		expect(lightPlan.baseline?.runtime).toBeTruthy();
		expect(lightPlan.baseline?.runtime).not.toBe(normalPlan.baseline?.runtime);
		const legacyLight = planPromptSync({ runtime: agy, contract: quickContract, imageNote, resume: true, light: true });
		expect(legacyLight.pending?.text).toContain(AGY_TOOL_HYGIENE);
		expect(legacyLight.pending?.text).not.toContain(AGY_ORCHESTRATOR_ASYNC);

		cfg.orchestrator = { ...cfg.orchestrator, runtime: "parity-agy" };
		const wq = workspace("agy-quick-legacy");
		const curModel = selectorOf(orchestratorModel());
		writeFileSync(wq.stateFile, JSON.stringify({ key: "quick", sessionFile: wq.sessionFile, runtime: "agy", model: curModel, activeModel: curModel }));
		const quick = mod.createOrchestrator({ key: "quick", stateFile: wq.stateFile, source: "conv:quick", keepalive: false, asks: false, light: true, env: { DOTZ_CONV: "quick" } });
		instances.push(quick);
		quick.deliver("[dotz inbox] web:quick ping", true);
		const aq = started.at(-1)!;
		expect(aq.opts.resume).toBe(wq.sessionFile);
		expect(aq.opts.env.DOTZ_LIGHT).toBe("1");
		expect(aq.sent[0]!.text).toContain(AGY_TOOL_HYGIENE);
		expect(aq.sent[0]!.text).not.toContain(AGY_ORCHESTRATOR_ASYNC);
	});

	test("3 answerReview enforces card contract on normal, quiet, handback, and unasked turns across the full matrix", async () => {
		const validCard = "[ask] 확인이 필요해요.\n\n결정: 배포 진행 · 지금 배포할까요?\n**1) 지금 배포**\n바로 배포해요.\n**2) 보류**\n기다려요.";

		for (const surface of SURFACES) {
			for (const lifecycle of LIFECYCLES) {
				for (const rt of RUNTIMES) {
					rmSync(errorAskFile(), { force: true });
					rmSync(limitAlertsFile(), { force: true });
					const h = createHarness({ surface, lifecycle, runtimeKey: rt.key, runtimeId: rt.base.id });

					h.q.deliver(`[dotz inbox] ${surface.target} normal`, { target: surface.target, replyTo: "n1", owner: true });
					const a = started.at(-1)!;
					await a.push(
						{ type: "session", ref: h.w.sessionFile },
						{ type: "turn_start" },
						{ type: "user", text: a.sent.at(-1)!.text },
						{ type: "assistant", text: "수정을 마쳤어요. 지금 바로 배포할까요?", stop: "stop" },
						{ type: "turn_end" },
					);
					expect(h.posts).toEqual([]);
					const rewriteNormal = a.sent.at(-1)!.text;
					expect(rewriteNormal).toContain("결정:");
					await a.push({ type: "turn_start" }, { type: "user", text: rewriteNormal }, { type: "assistant", text: validCard, stop: "stop" }, { type: "turn_end" });
					expect(h.posts.at(-1)).toEqual({ target: surface.target, text: validCard, replyTo: "n1" });

					const beforeQuiet = h.posts.length;
					h.q.deliver(`[dotz inbox] ${surface.target} quiet-ok`, { target: surface.target, quiet: true });
					await a.push({ type: "turn_start" }, { type: "user", text: a.sent.at(-1)!.text }, { type: "assistant", text: "이상 없어요.", stop: "stop" }, { type: "turn_end" });
					expect(h.posts).toHaveLength(beforeQuiet);
					expect(h.quietNotes.at(-1)).toBe("이상 없어요.");

					h.q.deliver(`[dotz inbox] ${surface.target} quiet-loud`, { target: surface.target, quiet: true });
					await a.push({ type: "turn_start" }, { type: "user", text: a.sent.at(-1)!.text }, { type: "assistant", text: "[ask] 지금 배포할까요?", stop: "stop" }, { type: "turn_end" });
					expect(h.posts).toHaveLength(beforeQuiet);
					const rewriteQuiet = a.sent.at(-1)!.text;
					expect(rewriteQuiet).toContain("결정:");
					await a.push({ type: "turn_start" }, { type: "user", text: rewriteQuiet }, { type: "assistant", text: validCard, stop: "stop" }, { type: "turn_end" });
					expect(h.posts.at(-1)).toEqual({ target: surface.target, text: validCard, replyTo: undefined });

					const beforeHandback = h.posts.length;
					h.q.deliver(`[dotz gateway] 일을 넘긴 세션이 답했어요: 확인 끝`, { target: surface.target, replyTo: "hb1", handback: true });
					await a.push({ type: "turn_start" }, { type: "user", text: a.sent.at(-1)!.text }, { type: "assistant", text: "확인을 마쳤어요. 지금 바로 배포해도 될까요?", stop: "stop" }, { type: "turn_end" });
					expect(h.posts).toHaveLength(beforeHandback);
					const rewriteHb = a.sent.at(-1)!.text;
					expect(rewriteHb).toContain("결정:");
					await a.push({ type: "turn_start" }, { type: "user", text: rewriteHb }, { type: "assistant", text: validCard, stop: "stop" }, { type: "turn_end" });
					expect(h.posts.at(-1)).toEqual({ target: surface.target, text: validCard, replyTo: "hb1" });

					const beforeUnasked = h.posts.length;
					h.q.deliver(`[dotz inbox] 세션 보고 1건:\n- lane build status=done\n[done] 빌드 완료`);
					await a.push({ type: "turn_start" }, { type: "user", text: a.sent.at(-1)!.text }, { type: "assistant", text: "[ask] 바로 배포할까요?", stop: "stop" }, { type: "turn_end" });
					expect(h.posts).toHaveLength(beforeUnasked);
					const rewriteUnasked = a.sent.at(-1)!.text;
					expect(rewriteUnasked).toContain("결정:");
					await a.push({ type: "turn_start" }, { type: "user", text: rewriteUnasked }, { type: "assistant", text: validCard, stop: "stop" }, { type: "turn_end" });
					expect(h.posts.at(-1)).toEqual({ target: surface.target, text: validCard, replyTo: undefined });
				}
			}
		}
	});

	test("4 [later] async delegation wake attribution routes worker result to original request across the full matrix", async () => {
		for (const surface of SURFACES) {
			for (const lifecycle of LIFECYCLES) {
				for (const rt of RUNTIMES) {
					rmSync(errorAskFile(), { force: true });
					rmSync(limitAlertsFile(), { force: true });
					const h = createHarness({ surface, lifecycle, runtimeKey: rt.key, runtimeId: rt.base.id });
					const workerId = `w-${surface.key}-${lifecycle}-${rt.base.id}`;

					h.q.deliver(`[dotz inbox] ${surface.target} heavy-task`, { target: surface.target, replyTo: "req-1", owner: true });
					const a = started.at(-1)!;
					await a.push(
						{ type: "session", ref: h.w.sessionFile },
						{ type: "turn_start" },
						{ type: "user", text: a.sent.at(-1)!.text },
						{ type: "workers_spawned", workers: [{ id: workerId, description: "백그라운드 점검" }] },
						{ type: "assistant", text: "[later]", stop: "stop" },
						{ type: "turn_end" },
					);
					expect(h.posts).toEqual([]);
					expect(h.announces).toEqual([{ target: surface.target, text: "백그라운드 작업으로 맡겼어요: 백그라운드 점검", worker: workerId }]);
					expect(h.q.deferredOpen().map(d => d.replyTo)).toEqual(["req-1"]);

					h.q.deliver(`[dotz inbox] ${surface.target} quick-question`, { target: surface.target, replyTo: "req-2", owner: true });
					await a.push(
						{ type: "turn_start" },
						{ type: "user", text: a.sent.at(-1)!.text },
						{ type: "assistant", text: "빠른 질문 답변", stop: "stop" },
						{ type: "turn_end" },
					);
					expect(h.posts).toEqual([{ target: surface.target, text: "빠른 질문 답변", replyTo: "req-2" }]);
					expect(h.q.deferredOpen().map(d => d.replyTo)).toEqual(["req-1"]);

					await a.push(
						{ type: "workers_done", ids: [workerId] },
						{ type: "turn_start" },
						{ type: "assistant", text: "백그라운드 점검 완료 결과", stop: "stop" },
						{ type: "turn_end" },
					);
					expect(h.posts).toEqual([
						{ target: surface.target, text: "빠른 질문 답변", replyTo: "req-2" },
						{ target: surface.target, text: "백그라운드 점검 완료 결과", replyTo: "req-1" },
					]);
					expect(h.q.deferredOpen()).toEqual([]);
				}
			}
		}
	});
});
