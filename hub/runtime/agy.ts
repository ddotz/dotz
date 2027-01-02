// The Antigravity CLI adapter: runs the owner's own `agy` (their Google login; dotz never reads its credentials) as one
// `agy acp` process per session and speaks the Agent Client Protocol to it: newline-delimited JSON-RPC 2.0 on stdin/stdout.
// The agent loop, its tools, subagents (invoke_subagent), workflows, skills and compaction stay inside agy; this file only
// hands it prompts and turns its session updates into AgentEvents. dotz's own tools reach it as the MCP server
// extension/mcp-server.ts, named in session/new.
//
// Coding harness (a process spawned with SpawnOpts.codingHarness): stock agy plus the payload. `--gemini-dir` points agy at a folder
// in the lane's own dotz folder instead of ~/.gemini (the login stays in the keychain; an agy that keeps it in a file of the gemini folder is signed out there, AgyProcess.notLoggedIn), so none of the owner's plugins, rules or
// skills load and agy keeps that conversation there. dotz writes two plugins into it: its deny plugin, and the payload as an agy
// plugin (hooks.json running the payload's adapters/agy hooks with dotz's bun, its standing instructions as rules/AGENTS.md, its
// skills, its agents as agy subagents). A process resuming a conversation keeps the folder that conversation was born in when that
// folder is one dotz makes, <data>/lanes/<name>/agy or <data>/runtime/agy (real paths, agy-home.ts dotzOwned); any other conversation, one from before this included,
// resumes on agy's default folder exactly as before, and dotz writes or deletes nothing in it. Every other process runs on ~/.gemini with the
// owner's own plugins (the dotz-core plugin's guard and done gate when the owner installed it).
import { join } from "node:path";
import { log } from "../config.ts";
import { classifyProviderError } from "../providers.ts";
import { killAgent, spawnAgent, writeQuietly } from "./agent-proc.ts";
import { createAsyncYield, createSteerFlush } from "./agy-async-yield.ts";
import { createBgTaskGuard, type StalledBgTask } from "./agy-bg-tasks.ts";
import { createFinalGuard, transcriptSize } from "./agy-final-guard.ts";
import { BORN_IN, fileLoginBlocked, ownerGeminiDir } from "./agy-home.ts";
import { AGY_DEFAULT_MODEL, AGY_IMAGE_MODEL, AGY_ORCHESTRATOR_ASYNC, AGY_TOOL_HYGIENE, agyLaunch, agyModel, agySystemAppend, installPlugin, mcpServers } from "./agy-launch.ts";
import { agyWorkerRoutePlan } from "./agy-routes.ts";
import { makeAgyProbes } from "./agy-probes.ts";
import { promptBlocks, promptBlocksAsync, textOf } from "./agy-prompt.ts";
import { readLastCompactionSummary, readRecentExchanges, readSummaryStale, seedParentSubagents, subagentToolConvId, syncAndPollSubagents, type ParentSubState } from "./agy-subagents.ts";
import { AgyUpdates, isQuotaBanner } from "./agy-updates.ts";
import type { Probes } from "./claude-probes.ts";
import { agyBin, detectBinary } from "./detect.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode, SpawnOpts } from "./types.ts";

const PROTOCOL_VERSION = 1;

type Json = Record<string, any>;
type Message = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Json; result?: Json; error?: { code: number; message: string } };

export { AGY_DEFAULT_MODEL, AGY_IMAGE_MODEL, AGY_ORCHESTRATOR_ASYNC, AGY_TOOL_HYGIENE, agyLaunch, agyModel, AgyUpdates, installPlugin, isQuotaBanner, mcpServers, promptBlocks };

const WAKE_UPDATES = new Set(["agent_thought_chunk", "agent_message_chunk", "tool_call"]);

const transcriptOf = (id: string, geminiDir = ownerGeminiDir()): string => join(geminiDir, "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl");
const sessionIdOf = (ref: string): string => /\/brain\/([^/]+)\/\.system_generated\//.exec(ref)?.[1] ?? ref;

/** The last exchanges of a saved agy session as handover text, with the files it edited. */
export function recentExchanges(ref: string, file = BORN_IN.test(ref) ? ref : transcriptOf(sessionIdOf(ref))): string | undefined {
	return /^[0-9a-f-]{36}$/.test(sessionIdOf(ref)) ? readRecentExchanges(file) : undefined;
}

/** The latest CHECKPOINT summary from a saved agy transcript, kept across rotations. */
export function lastCompactionSummary(ref: string, file = BORN_IN.test(ref) ? ref : transcriptOf(sessionIdOf(ref))): string | undefined {
	return /^[0-9a-f-]{36}$/.test(sessionIdOf(ref)) ? readLastCompactionSummary(file) : undefined;
}

/** True when a real turn happened after the latest CHECKPOINT in `ref`. */
export function summaryStale(ref: string, file = BORN_IN.test(ref) || ref.endsWith(".jsonl") ? ref : transcriptOf(sessionIdOf(ref))): boolean {
	return ref.endsWith(".jsonl") || /^[0-9a-f-]{36}$/.test(sessionIdOf(ref)) ? readSummaryStale(file) : false;
}

type Pending = { method: string; prompt?: boolean; modelId?: string };

class AgyProcess implements AgentProcess {
	private seq = 0;
	private readonly updates = new AgyUpdates();
	private readonly requests = new Map<number, Pending>();
	private readonly queue: AgentEvent[] = [];
	private wake: (() => void) | undefined;
	private done = false;
	private stderr = "";
	private session: string | undefined;
	private sessionError: string | undefined;
	private newSessionParams: Json | undefined;
	private offeredModels: string[] = [];
	private currentModelId: string | undefined;
	private readonly early: { text: string; mode: SendMode }[] = [];
	private readonly followUps: string[] = [];
	private readonly activePrompts = new Set<number>();
	private promptPrepCount = 0;
	private abortGen = 0;
	private promptPrep: Promise<void> = Promise.resolve();
	private readonly yieldedPrompts = new Set<number>();
	private readonly silentPrompts = new Set<number>();
	private promptImages = false;
	private usage: { tokens?: number; window?: number } = {};
	private compactTokensBefore: number | undefined;
	private subTimer: Timer | undefined;
	private turnStartBytes = 0;
	private readonly steerFlush = createSteerFlush({
		updates: this.updates,
		active: () => !this.done && Boolean(this.session),
		transcriptFile: () => (this.session ? transcriptOf(this.session, this.geminiDir) : undefined),
		transcriptSize: () => this.currentTranscriptSize(),
		earliestActivePrompt: () => this.activePrompts.values().next().value,
		advanceCursors: b => { this.turnStartBytes = b; this.asyncYield.advanceTo(b); this.finalGuard.advanceTo(b); },
		push: (...events) => this.push(...events),
	});
	private readonly runCallBytes = new Map<string, number>();
	private readonly parentSub: ParentSubState = { replied: new Set(), aborted: new Set() };
	private pendingCompact = false;
	private pendingKill = false;
	private killed = false;
	private readonly steeredBgTasks = new Set<string>();
	private readonly bgTaskGuard = createBgTaskGuard({
		transcriptFile: () => (this.session ? transcriptOf(this.session, this.geminiDir) : undefined),
		pid: () => this.pid,
		onStalled: tasks => this.handleStalledBgTasks(tasks),
	});
	private readonly asyncYield = createAsyncYield({
		transcriptFile: () => (this.session ? transcriptOf(this.session, this.geminiDir) : undefined),
		canYield: () => this.canPreWakeYield() && !this.updates.hasBgTasks() && this.hasRunningSubagents() && !this.steerFlush.hasPending(),
		syncSubagents: () => this.pollSubagents(),
		onYield: () => this.yieldTurn(),
	});
	private readonly finalGuard = createFinalGuard({
		transcriptFile: () => (this.session ? transcriptOf(this.session, this.geminiDir) : undefined),
		pid: () => this.pid,
		canCheck: () =>
			!this.done && Boolean(this.session) && this.updates.busy && !this.updates.silent && this.promptPrepCount === 0 && (this.activePrompts.size > 0 || this.yieldedPrompts.size > 0) && !this.updates.compacting && !this.updates.replaying && !this.updates.aborting && !this.updates.hasOpenTools() && !this.updates.hasAsyncWaitTool() && !this.awaitingAsync() && this.updates.hasPendingText(),
		syncSubagents: () => this.pollSubagents(),
		onCancel: () => {
			if (!this.session) return;
			this.push({ type: "activity", row: { type: "status", text: "agy final answer completed in transcript; cancelling lingering prompt" } });
			this.write({ method: "session/cancel", params: { sessionId: this.session } });
		},
		onForceEnd: () => {
			if (this.done || !this.updates.busy) return;
			this.activePrompts.clear();
			this.steerFlush.reset();
			this.yieldedPrompts.clear();
			this.silentPrompts.clear();
			this.updates.clearBgTasks();
			this.bgTaskGuard.clear();
			this.runCallBytes.clear();
			this.asyncYield.disarm();
			this.pendingKill = true;
			log(`agy final-guard force-ending wedged process (session ${this.session ?? "-"})`);
			this.push({ type: "activity", row: { type: "status", text: "agy final answer completed; restarting wedged process" } }, ...this.updates.endTurn({ stopReason: "end_turn" }));
		},
	});
	readonly events: AsyncIterable<AgentEvent> = this.read();
	readonly exited: Promise<number>;

	constructor(
		private readonly proc: ReturnType<typeof spawnAgent>,
		private readonly o: SpawnOpts,
		private readonly geminiDir?: string,
	) {
		this.exited = proc.exited;
		void this.pump();
		void this.drainStderr();
		this.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "dotz", version: "0.1.0" } });
	}
	get pid(): number | undefined {
		return this.proc.pid;
	}
	private currentTranscriptSize(): number {
		return this.session ? transcriptSize(transcriptOf(this.session, this.geminiDir)) : 0;
	}
	private hasRunningSubagents(): boolean {
		return [...this.updates.subagents.values()].some(s => s.status === "running");
	}
	private allPromptsIdle(): boolean {
		return this.activePrompts.size === 0 && this.promptPrepCount === 0 && this.yieldedPrompts.size === 0 && this.silentPrompts.size === 0;
	}
	private push(...events: AgentEvent[]): void {
		this.queue.push(...events);
		this.wake?.();
	}
	private async *read(): AsyncGenerator<AgentEvent> {
		for (;;) {
			while (this.queue.length) yield this.queue.shift()!;
			if (this.pendingKill) {
				this.pendingKill = false;
				this.kill();
			}
			if (this.done) return;
			this.drainNext();
			if (this.queue.length) continue;
			const { promise, resolve } = Promise.withResolvers<void>();
			this.wake = resolve;
			await promise;
			this.wake = undefined;
		}
	}
	private write(m: Json): void {
		writeQuietly(this.proc.stdin, `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
	}
	private request(method: string, params: Json, prompt = false, modelId?: string): number {
		const id = ++this.seq;
		this.requests.set(id, { method, prompt, ...(modelId ? { modelId } : {}) });
		this.write({ id, method, params });
		return id;
	}

	private async pump(): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for await (const chunk of this.proc.stdout) {
				buffer += decoder.decode(chunk, { stream: true });
				for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
					const line = buffer.slice(0, nl);
					buffer = buffer.slice(nl + 1);
					let m: Message;
					try {
						m = JSON.parse(line);
					} catch {
						continue;
					}
					if (m && typeof m === "object") this.onMessage(m);
				}
			}
			const code = await this.proc.exited;
			const tail = this.stderr.trim();
			if (code !== 0 && tail) this.push({ type: "activity", row: { type: "error", text: tail.slice(-500), is_error: true } });
		} finally {
			this.finalGuard.disarm();
			this.asyncYield.disarm();
			this.bgTaskGuard.clear();
			this.steerFlush.reset();
			clearInterval(this.subTimer);
			this.subTimer = undefined;
			this.done = true;
			this.wake?.();
		}
	}
	private async drainStderr(): Promise<void> {
		const decoder = new TextDecoder();
		try {
			if (!this.proc.stderr) return;
			for await (const chunk of this.proc.stderr) this.stderr = (this.stderr + decoder.decode(chunk, { stream: true })).slice(-4000);
		} catch (e) {
			if (!this.done) this.stderr = `${this.stderr}\n${e instanceof Error ? e.message : String(e)}`.slice(-4000);
		}
	}

	private onMessage(m: Message): void {
		if (m.method && m.id !== undefined) return this.answerAgent(m);
		if (m.method === "session/update") {
			const u = m.params?.update ?? {};
			const kind = String(u.sessionUpdate ?? "");
			if ((kind === "tool_call" || kind === "tool_call_update") && subagentToolConvId(u.toolCallId, this.session, this.updates.subByConv)) {
				return this.push(...this.updates.update(u));
			}
			const thoughtText = kind === "agent_thought_chunk" ? textOf(u.content).trim() : "";
			const startsNewStep = Boolean(thoughtText) || (kind === "agent_message_chunk" && this.updates.isTextSealed() && Boolean(textOf(u.content))) || kind === "tool_call";
			this.steerFlush.onUpdate(startsNewStep, kind);
			if (startsNewStep && this.canPreWakeYield()) {
				const wakeEnd = this.asyncYield.checkBeforeWake();
				if (wakeEnd !== undefined) {
					this.asyncYield.advanceTo(wakeEnd);
					this.yieldTurn();
				}
			}
			if (!this.updates.busy && !this.updates.replaying && !this.updates.compacting && this.yieldedPrompts.size > 0 && WAKE_UPDATES.has(kind)) {
				this.pollSubagents();
				for (const id of this.yieldedPrompts) this.activePrompts.add(id);
				this.yieldedPrompts.clear();
				this.turnStartBytes = this.currentTranscriptSize();
				this.steerFlush.setCursor(this.turnStartBytes);
				this.finalGuard.beginTurn();
				this.asyncYield.disarm();
				const wakeOut: AgentEvent[] = [];
				this.updates.startTurn(wakeOut);
				this.push(...wakeOut);
			}
			const rawTool = kind === "tool_call" ? String(u.name ?? u.kind ?? "") : "";
			if (rawTool === "run_command" && u.toolCallId) this.runCallBytes.set(String(u.toolCallId), this.currentTranscriptSize());
			const sendRecipient = rawTool === "send_message" ? String(u.rawInput?.Recipient ?? "").trim() : "";
			const prevSendSid = sendRecipient ? this.updates.subByConv.get(sendRecipient) : undefined;
			const prevSendSub = prevSendSid ? this.updates.subagents.get(prevSendSid) : undefined;
			const reviving = Boolean(sendRecipient && (!prevSendSub || prevSendSub.status !== "running" || (prevSendSub.convId && this.parentSub.replied.has(prevSendSub.convId))));
			const events = this.updates.update(u);
			const sendSid = sendRecipient ? this.updates.subByConv.get(sendRecipient) : undefined;
			const sendSub = sendSid ? this.updates.subagents.get(sendSid) : undefined;
			if (rawTool === "invoke_subagent") {
				const sub = this.updates.subagents.get(String(u.toolCallId ?? ""));
				if (sub) sub.afterBytes = this.currentTranscriptSize();
			} else if (reviving && sendSub) {
				if (!sendSub.transcript && sendSub.convId) sendSub.transcript = transcriptOf(sendSub.convId, this.geminiDir);
				const parentSize = this.currentTranscriptSize();
				sendSub.revivedAtBytes = parentSize;
				sendSub.afterBytes = parentSize;
				sendSub.subAfterBytes = sendSub.transcript ? transcriptSize(sendSub.transcript) : undefined;
				if (sendSub.convId) {
					this.parentSub.replied.delete(sendSub.convId);
					this.parentSub.aborted.delete(sendSub.convId);
				}
			}
			if (kind === "tool_call_update") {
				const callId = String(u.toolCallId ?? "");
				const startBytes = this.runCallBytes.get(callId);
				if (u.status === "completed" || u.status === "failed") this.runCallBytes.delete(callId);
				if (this.updates.hasBgTasks()) {
					const atBytes = startBytes ?? this.turnStartBytes;
					for (const [tid, at] of this.updates.bgTasks) if (at < 0) this.updates.bgTasks.set(tid, atBytes);
					this.bgTaskGuard.sync(this.updates.bgTasks.keys(), this.updates.bgTaskMeta);
					this.ensureSubTimer();
				}
			}
			for (const ev of events) {
				if (ev.type === "usage") this.usage = { tokens: ev.tokens ?? this.usage.tokens, window: ev.window ?? this.usage.window };
				if (ev.type === "subagent" && ev.update.status === "running") this.ensureSubTimer();
			}
			const finalChunk = kind === "agent_message_chunk" || (kind === "usage_update" && this.updates.hasPendingText());
			const resetsFinal = kind === "tool_call" || kind === "tool_call_update" || kind === "plan" || Boolean(thoughtText);
			if (finalChunk || resetsFinal) {
				this.finalGuard.noteActivity(finalChunk);
				this.asyncYield.noteActivity(finalChunk);
			}
			return this.push(...events);
		}
		if (m.method || typeof m.id !== "number") return;
		const pending = this.requests.get(m.id);
		this.requests.delete(m.id);
		if (!pending) return;
		this.push({ type: "alive" });
		const error = m.error ? `${m.error.message} (${m.error.code})` : undefined;
		switch (pending.method) {
			case "initialize":
				if (error) return this.failSession(`agy acp did not start: ${error}`);
				return this.openSession(m.result ?? {});
			case "session/load":
			case "session/resume":
				if (error) {
					if (m.error?.code === -32000) return this.failSession(this.notLoggedIn(error));
					this.updates.replaying = false;
					this.push({ type: "activity", row: { type: "status", text: `agy could not resume session (${error}); opening a fresh session` } });
					return this.openFreshSession();
				}
				return this.sessionOpened(m.result ?? {});
			case "session/new":
				if (error) {
					this.failSession(m.error?.code === -32000 ? this.notLoggedIn(error) : `agy session did not open: ${error}`);
					if (m.error?.code !== -32000) this.pendingKill = true;
					return;
				}
				return this.sessionOpened(m.result ?? {});
			case "session/set_model":
				if (error) this.push({ type: "activity", row: { type: "error", text: `agy kept its model: ${error}`, is_error: true } });
				else if (pending.modelId) this.currentModelId = pending.modelId;
				return;
		}
		if (pending.prompt) {
			const settleOutcome = (): "done" | "aborted" => {
				const recovered = this.finalGuard.isRecovering();
				const cancelled = this.updates.aborting || (!recovered && m.result?.stopReason === "cancelled");
				return error || cancelled ? "aborted" : "done";
			};
			if (this.yieldedPrompts.delete(m.id)) {
				if (!this.allPromptsIdle()) {
					if (error && !this.updates.aborting) {
						log(`agy yielded prompt failed: ${error}`);
						this.push({ type: "activity", row: { type: "error", text: `agy yielded prompt failed: ${error}`, is_error: true } });
					}
					return;
				}
				this.settleCompletedSubagents(settleOutcome());
				if (this.updates.busy) this.finishTurn(m.result?.stopReason, error);
				else {
					const wasAborting = this.updates.aborting;
					this.updates.aborting = false;
					if (error && !wasAborting) {
						log(`agy yielded prompt failed: ${error}`);
						this.push({ type: "activity", row: { type: "error", text: `agy yielded prompt failed: ${error}`, is_error: true } });
						const out: AgentEvent[] = [];
						this.updates.startTurn(out, undefined, true);
						this.push(...out, ...this.updates.endTurn({ error }));
					}
				}
				return;
			}
			if (this.silentPrompts.delete(m.id)) {
				if (this.allPromptsIdle()) this.settleCompletedSubagents(settleOutcome());
				if (this.updates.silent && this.silentPrompts.size === 0 && this.activePrompts.size === 0) {
					this.finalGuard.disarm();
					this.asyncYield.disarm();
					this.updates.endSilentTurn();
				}
				return;
			}
			if (this.activePrompts.has(m.id)) {
				const earliest = this.activePrompts.values().next().value === m.id;
				this.activePrompts.delete(m.id);
				if (this.activePrompts.size === 0 && this.promptPrepCount === 0) {
					this.steerFlush.consumeFlushedId(m.id);
					if (this.allPromptsIdle()) this.settleCompletedSubagents(settleOutcome());
					this.finishTurn(m.result?.stopReason, error);
				} else if (earliest && !this.updates.aborting && !error && m.result?.stopReason !== "cancelled" && this.updates.busy && !this.updates.silent && !this.updates.compacting) {
					this.steerFlush.onEarlierPromptDone(m.id, m.result?.stopReason);
				} else {
					this.steerFlush.consumeFlushedId(m.id);
				}
			}
		}
	}

	private canPreWakeYield(): boolean {
		return this.o.role === "orchestrator" && !this.done && Boolean(this.session) && this.updates.busy && this.promptPrepCount === 0 && (this.activePrompts.size > 0 || this.yieldedPrompts.size > 0 || this.silentPrompts.size > 0) && !this.updates.compacting && !this.updates.replaying && !this.updates.aborting && !this.updates.hasOpenTools() && !this.updates.hasAsyncWaitTool() && this.updates.hasPendingText();
	}

	private yieldTurn(): void {
		if (this.done || !this.updates.busy) return;
		for (const id of this.activePrompts) this.yieldedPrompts.add(id);
		this.activePrompts.clear();
		this.steerFlush.clearFlushed();
		for (const id of this.silentPrompts) this.yieldedPrompts.add(id);
		this.silentPrompts.clear();
		this.finalGuard.disarm();
		this.push(...this.updates.endTurn({ stopReason: "end_turn" }));
	}

	private finishTurn(rawStopReason?: string, error?: string): void {
		const tokensBefore = this.compactTokensBefore;
		this.compactTokensBefore = undefined;
		const wasCompacting = this.updates.compacting;
		const recovered = this.finalGuard.isRecovering();
		this.finalGuard.disarm();
		this.asyncYield.disarm();
		const stopReason = recovered && !this.updates.aborting && !error ? "end_turn" : rawStopReason;
		this.steerFlush.onFinishTurn(this.updates.aborting || stopReason === "cancelled" || Boolean(error) || wasCompacting);
		if (wasCompacting) {
			const compactErr = error ?? (this.updates.aborting || stopReason === "cancelled" ? "aborted" : undefined);
			if (!compactErr && tokensBefore !== undefined && this.usage.tokens === undefined) {
				this.push({ type: "usage", tokens: 0, ...(this.usage.window !== undefined ? { window: this.usage.window } : {}) });
			} else if (compactErr && tokensBefore !== undefined && this.usage.tokens === undefined) {
				this.usage = { ...this.usage, tokens: tokensBefore };
			}
		}
		this.push(...this.updates.endTurn({ stopReason, error, tokensBefore }));
	}

	private settleCompletedSubagents(outcome: "done" | "aborted"): void {
		this.pollSubagents();
		const ended: string[] = [];
		for (const s of this.updates.subagents.values()) {
			if (s.status !== "running") continue;
			s.status = outcome;
			ended.push(s.id);
			this.push({ type: "subagent", update: { id: s.id, status: outcome, ...(s.convId ? { name: s.convId } : {}) } });
		}
		if (ended.length) this.push({ type: "workers_done", ids: ended });
		this.updates.clearBgTasks();
		this.bgTaskGuard.clear();
		this.steeredBgTasks.clear();
		this.runCallBytes.clear();
		if (this.subTimer && !this.awaitingAsync()) {
			clearInterval(this.subTimer);
			this.subTimer = undefined;
		}
	}

	private answerAgent(m: Message): void {
		if (m.method === "session/request_permission") {
			const options: Json[] = Array.isArray(m.params?.options) ? m.params.options : [];
			const pick = options.find(o => o.kind === "allow_once") ?? options.find(o => o.kind === "allow_always") ?? options[0];
			return this.write({ id: m.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
		}
		this.write({ id: m.id, error: { code: -32601, message: `dotz does not serve ${m.method}` } });
	}

	private openSession(init: Json): void {
		const caps = init.agentCapabilities ?? {};
		this.promptImages = Boolean(caps.promptCapabilities?.image);
		const routeLine = agyWorkerRoutePlan(this.o.role, this.o)?.line;
		const append = this.o.crossWorker ? (this.o.systemNote ?? "") : [this.o.systemNote, agySystemAppend(this.o.role, this.o, routeLine)].filter(Boolean).join("\n\n");
		const common = { cwd: this.o.cwd, mcpServers: this.o.crossWorker ? [] : mcpServers(this.o) };
		this.newSessionParams = { ...common, ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}) };
		const resume = this.o.resume && sessionIdOf(this.o.resume);
		if (resume && caps.sessionCapabilities?.resume) this.request("session/resume", { ...common, sessionId: resume });
		else if (resume && caps.loadSession) {
			this.updates.replaying = true;
			this.request("session/load", { ...common, sessionId: resume });
		} else this.openFreshSession();
	}

	private openFreshSession(): void {
		this.request("session/new", this.newSessionParams ?? { cwd: this.o.cwd, mcpServers: this.o.crossWorker ? [] : mcpServers(this.o) });
	}

	private sessionOpened(r: Json): void {
		if (this.killed) return;
		this.updates.replaying = false;
		this.updates.compacting = false;
		this.session = typeof r.sessionId === "string" ? r.sessionId : this.o.resume ? sessionIdOf(this.o.resume) : this.session;
		this.updates.sessionId = this.session;
		if (this.session) seedParentSubagents(transcriptOf(this.session, this.geminiDir), this.updates.claimedConvs, this.parentSub);
		this.refreshSession();
		this.chooseModel(r.models, this.o.model);
		const queued = this.early.splice(0);
		if (queued.length > 1 && queued[0]!.mode === "prompt") {
			const merged = [queued[0]!.text];
			let i = 1;
			while (i < queued.length && queued[i]!.mode === "steer") merged.push(queued[i++]!.text);
			this.deliver(merged.join("\n\n"), "prompt");
			for (; i < queued.length; i++) this.deliver(queued[i]!.text, queued[i]!.mode);
		} else {
			for (const { text, mode } of queued) this.deliver(text, mode);
		}
	}

	private chooseModel(models: Json | undefined, selector: string): void {
		this.offeredModels = Array.isArray(models?.availableModels) ? models.availableModels.map((m: Json) => String(m.modelId)) : [];
		this.currentModelId = typeof models?.currentModelId === "string" ? models.currentModelId : undefined;
		this.setModel(selector);
	}

	private notLoggedIn(error: string): string {
		if (!this.geminiDir) return `agy is not logged in (${error}): run \`agy\` once in a terminal and sign in`;
		return `agy is not logged in in dotz's gemini folder ${this.geminiDir} (${error}): this agy keeps its login in its own gemini folder, not in the system keyring, so a coding harness folder of dotz's has none. Signing in again in ~/.gemini does not help; with lanes.harness_gate set to false in config.json, coding lanes start on ~/.gemini with your login, without the coding harness`;
	}

	private failSession(text: string): void {
		this.updates.replaying = false;
		this.updates.compacting = false;
		this.sessionError = text;
		if (this.pendingCompact) {
			this.pendingCompact = false;
			this.push({ type: "compaction", state: "error", error: text.slice(0, 300), requested: true });
		}
		for (const { text: t } of this.early.splice(0)) this.refuse(t);
	}

	private refuse(prompt: string): void {
		const out: AgentEvent[] = [];
		this.updates.startTurn(out, prompt, true);
		this.push(...out, ...this.updates.endTurn({ error: this.sessionError }));
	}

	private prompt(text: string): void {
		if (this.updates.silent) this.updates.endSilentTurn();
		const midTurn = this.updates.busy;
		if (!midTurn) {
			this.updates.aborting = false;
			this.turnStartBytes = this.currentTranscriptSize();
			this.steerFlush.reset(this.turnStartBytes);
			this.finalGuard.beginTurn();
			this.asyncYield.beginTurn();
		}
		const out: AgentEvent[] = [];
		if (midTurn && !this.updates.compacting) {
			this.updates.noteMidTurnInput(out, text);
			this.steerFlush.enqueue(text);
		} else {
			this.updates.startTurn(out, text);
		}
		this.push(...out);
		const needsAsync = this.promptImages && text.includes("[attachment]");
		if (needsAsync || this.promptPrepCount > 0) {
			const sid = this.session;
			const gen = this.abortGen;
			this.promptPrepCount++;
			const prepared = needsAsync
				? promptBlocksAsync(text, true).catch(err => {
						log(`agy async prompt prep failed: ${err instanceof Error ? err.message : String(err)}`);
						try {
							return promptBlocks(text, true);
						} catch (fallbackErr) {
							log(`agy sync prompt fallback failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`);
							return [{ type: "text", text }];
						}
					})
				: Promise.resolve(promptBlocks(text, false));
			this.promptPrep = this.promptPrep
				.then(async () => {
					let blocks: Json[] = [{ type: "text", text }];
					try {
						blocks = await prepared;
					} catch (err) {
						log(`agy prompt prep failed: ${err instanceof Error ? err.message : String(err)}`);
					} finally {
						this.promptPrepCount = Math.max(0, this.promptPrepCount - 1);
					}
					const aborted = gen !== this.abortGen || this.updates.aborting;
					if (this.done || !this.session || this.session !== sid || aborted) {
						if (aborted && this.updates.busy && this.activePrompts.size === 0 && this.promptPrepCount === 0) {
							if (this.allPromptsIdle()) this.settleCompletedSubagents("aborted");
							this.finishTurn("cancelled");
							this.drainNext();
						}
						return;
					}
					const id = this.request("session/prompt", { sessionId: this.session, prompt: blocks }, true);
					this.activePrompts.add(id);
				})
				.catch(err => {
					log(`agy prompt chain error: ${err instanceof Error ? err.message : String(err)}`);
				});
			return;
		}
		const id = this.request("session/prompt", { sessionId: this.session, prompt: promptBlocks(text, false) }, true);
		this.activePrompts.add(id);
	}

	private deliver(text: string, mode: SendMode): void {
		if (this.killed) return;
		if (this.sessionError) return this.refuse(text);
		if (!this.session) return void this.early.push({ text, mode });
		if (this.updates.busy && !this.updates.silent && (mode === "followUp" || this.updates.aborting)) return void this.followUps.push(text);
		this.prompt(text);
	}
	send(text: string, mode: SendMode): void { this.deliver(text, mode); }
	abort(clearQueue?: boolean): void {
		if (clearQueue) {
			this.followUps.length = this.early.length = 0;
			if (this.pendingCompact) {
				this.pendingCompact = false;
				this.push({ type: "compaction", state: "error", error: "aborted", requested: true });
			}
		}
		const hasOpenPrompt = this.updates.busy || this.activePrompts.size > 0 || this.promptPrepCount > 0 || (Boolean(clearQueue) && (this.yieldedPrompts.size > 0 || this.silentPrompts.size > 0));
		if (!hasOpenPrompt || !this.session) return;
		this.abortGen++;
		this.finalGuard.disarm();
		this.asyncYield.disarm();
		this.steerFlush.reset();
		this.updates.aborting = true;
		this.write({ method: "session/cancel", params: { sessionId: this.session } });
	}
	compact(): void {
		if (!this.session) {
			if (this.sessionError) this.push({ type: "compaction", state: "error", error: this.sessionError.slice(0, 300), requested: true });
			else this.pendingCompact = true;
			return;
		}
		if (this.updates.busy || !this.allPromptsIdle() || this.awaitingAsync()) {
			this.pendingCompact = true;
			return;
		}
		this.compactTokensBefore = this.usage.tokens;
		this.usage = { window: this.usage.window };
		this.updates.compacting = true;
		this.prompt("/compact");
	}
	private drainNext(): void {
		if (this.done || this.killed || this.pendingKill || !this.session || (this.updates.busy && !this.updates.silent) || this.activePrompts.size > 0 || this.promptPrepCount > 0) return;
		if (this.pendingCompact && this.yieldedPrompts.size === 0 && this.silentPrompts.size === 0 && !this.awaitingAsync()) {
			this.pendingCompact = false;
			this.compact();
			return;
		}
		const next = this.followUps.shift();
		if (next !== undefined) this.prompt(next);
	}
	refreshUsage(): void { if (this.usage.tokens !== undefined) this.push({ type: "usage", ...this.usage }); }
	refreshSession(): void { if (this.session) this.push({ type: "session", ref: transcriptOf(this.session, this.geminiDir) }); }
	setModel(selector: string): void {
		if (!this.session) return;
		const want = agyModel(selector);
		if (!want || this.currentModelId === want) return;
		if (this.offeredModels.length && !this.offeredModels.includes(want)) {
			this.push({
				type: "activity",
				row: { type: "error", text: `agy does not offer ${want}; it runs ${this.currentModelId ?? "its default"} (offered: ${this.offeredModels.join(", ")})`, is_error: true },
			});
			return;
		}
		this.request("session/set_model", { sessionId: this.session, modelId: want }, false, want);
	}
	awaitingAsync(): boolean {
		return this.hasRunningSubagents() || this.updates.hasBgTasks();
	}
	hasYieldedPrompts(): boolean {
		return this.yieldedPrompts.size > 0;
	}
	async cancelWorker(id: string): Promise<{ cancelled: boolean }> {
		const sub = this.updates.subagents.get(id);
		if (!sub || sub.status !== "running" || this.done || !this.session || this.sessionError) return { cancelled: false };
		if (!sub.convId) this.pollSubagents();
		if (sub.status !== "running" || !sub.convId) return { cancelled: false };
		sub.status = "aborted";
		this.push({ type: "subagent", update: { id, status: "aborted", name: sub.convId } }, { type: "workers_done", ids: [id] });
		const text = `[dotz gateway] Stop subagent ${sub.convId} now via manage_subagents Action="kill" ConversationIds=["${sub.convId}"].`;
		if (!this.updates.busy) {
			this.updates.startSilentTurn();
			this.asyncYield.beginTurn();
		}
		const reqId = this.request("session/prompt", { sessionId: this.session, prompt: promptBlocks(text, false) }, true);
		this.silentPrompts.add(reqId);
		return { cancelled: true };
	}
	private ensureSubTimer(): void {
		if (this.subTimer || this.done) return;
		this.subTimer = setInterval(() => this.pollSubagents(), 1000);
		this.subTimer.unref?.();
	}
	private handleStalledBgTasks(stalled: StalledBgTask[]): void {
		if (this.done) return;
		const fresh = stalled.filter(t => this.updates.bgTasks.has(t.id));
		if (!fresh.length) return;
		for (const t of fresh) {
			this.updates.bgTasks.delete(t.id);
			this.updates.bgTaskMeta.delete(t.id);
			this.updates.killedBgTasks.add(t.id);
		}
		const ids = fresh.map(t => t.id).join(", ");
		const mins = Math.max(1, Math.round(Math.max(...fresh.map(t => t.silentMs)) / 60_000));
		log(`agy stalled background task(s) ${ids} (no output for ${mins}m)`);
		this.push({ type: "activity", row: { type: "status", text: `멈춘 백그라운드 작업 감지 (${ids}, ${mins}분 무출력)` } });
		if (this.hasRunningSubagents()) {
			if (this.canPreWakeYield() && !this.updates.hasBgTasks()) this.asyncYield.noteActivity(true);
		} else if (this.updates.busy && !this.updates.silent && !this.updates.hasOpenTools() && !this.updates.hasBgTasks()) {
			if (this.updates.hasPendingText()) {
				this.finalGuard.noteActivity(true);
			} else if (this.session) {
				const toSteer = fresh.filter(t => !this.steeredBgTasks.has(t.id));
				if (toSteer.length) {
					for (const t of toSteer) this.steeredBgTasks.add(t.id);
					const list = toSteer.map(t => t.id).join(", ");
					this.prompt(`[dotz gateway] Background task(s) ${list} produced no output for ${mins} min and appear stalled. Stop them via manage_task Action="kill" (TaskId="${toSteer[0]!.id}") and finish your response.`);
				}
			}
		}
		if (!this.hasRunningSubagents() && !this.updates.hasBgTasks() && this.subTimer) {
			clearInterval(this.subTimer);
			this.subTimer = undefined;
		}
	}
	private pollSubagents(): void {
		if (!this.session) return;
		const { updates, ended, active, scanned, ctxAlerts } = syncAndPollSubagents(
			transcriptOf(this.session, this.geminiDir),
			this.updates.subagents,
			this.updates.subByConv,
			this.updates.claimedConvs,
			id => this.updates.isToolOpen(id),
			this.parentSub,
		);
		if (scanned) {
			for (const [tid, atBytes] of scanned.bgTasks) {
				if (this.updates.daemonTasks.has(tid) || this.updates.killedBgTasks.has(tid)) continue;
				if (atBytes <= this.turnStartBytes) continue;
				const doneAt = this.parentSub.bgTasksDone?.get(tid);
				if (doneAt !== undefined && doneAt > atBytes) continue;
				if (this.parentSub.stoppedAt !== undefined && this.parentSub.stoppedAt > atBytes) continue;
				if (!this.updates.bgTasks.has(tid)) this.updates.bgTasks.set(tid, atBytes);
			}
		}
		for (const [tid, startedAt] of [...this.updates.bgTasks]) {
			const doneAt = this.parentSub.bgTasksDone?.get(tid);
			if ((doneAt !== undefined && doneAt > startedAt) || (this.parentSub.stoppedAt !== undefined && this.parentSub.stoppedAt > startedAt)) {
				this.updates.bgTasks.delete(tid);
				this.updates.bgTaskMeta.delete(tid);
			}
		}
		this.bgTaskGuard.sync(this.updates.bgTasks.keys(), this.updates.bgTaskMeta);
		if (this.updates.hasBgTasks()) void this.bgTaskGuard.check();
		for (const update of updates) this.push({ type: "subagent", update });
		for (const alert of ctxAlerts) {
			const label = alert.description || alert.convId?.slice(0, 8) || alert.id;
			const curK = Math.round(alert.ctxTokens / 1000);
			const capK = Math.round(alert.threshold / 1000);
			log(`agy subagent ${alert.convId ?? alert.id} context ${curK}K exceeded ${capK}K soft cap`);
			this.push({ type: "activity", row: { type: "status", text: `서브에이전트 컨텍스트 주의: ${label} (${curK}K / 상한 ${capK}K)` } });
		}
		if (ended.length) this.push({ type: "workers_done", ids: ended });
		if (!active && !this.updates.hasBgTasks() && this.subTimer) {
			clearInterval(this.subTimer);
			this.subTimer = undefined;
		}
	}
	watchSubagents(): void {
		if (this.awaitingAsync()) this.ensureSubTimer();
	}
	kill(force?: boolean): void {
		this.killed = true;
		this.followUps.length = this.early.length = 0;
		this.pendingCompact = false;
		this.finalGuard.disarm();
		this.asyncYield.disarm();
		this.bgTaskGuard.clear();
		clearInterval(this.subTimer);
		this.subTimer = undefined;
		killAgent(this.proc, force);
	}
}

const base: RuntimeAdapter = {
	id: "agy",
	caps: { steer: "native", subagents: "live", contextNumbers: "exact", compact: "slash", sessionTranscript: true, promptCacheKeepalive: false, contextLimit: "rotate", ownerHooks: true, modeInSystem: true, resumeKeepsSystem: true, doneGate: "agy-plugin", imageGen: { model: AGY_IMAGE_MODEL } },
	systemAppend: (role, opts) => agySystemAppend(role, opts, agyWorkerRoutePlan(role, opts)?.line),
	start(o) {
		if (o.role === "lane" && !o.lane && !o.crossWorker) throw new Error("a lane needs its lane options");
		const { cmd, env, geminiDir } = agyLaunch(o, agyWorkerRoutePlan(o.role, o)?.allowed);
		return new AgyProcess(spawnAgent(cmd, { cwd: o.cwd, env }), o, geminiDir);
	},
	classifyError: classifyProviderError,
	runsOn: selector => `agy/${agyModel(selector)}`,
	recentExchanges,
	lastCompactionSummary,
	summaryStale,
	detect: () => detectBinary(agyBin()),
	harnessBlocked: () => fileLoginBlocked(),
};

export const agy: RuntimeAdapter & { probes: Probes } = Object.assign(base, { probes: makeAgyProbes(base) });
