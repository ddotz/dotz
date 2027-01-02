import { classifyProviderError } from "../providers.ts";
import { isSilent, laterParts, stripLater } from "../tone.ts";
import type { BgTaskMeta } from "./agy-bg-tasks.ts";
import { clipResult, textOf, toolResultText, toolRow } from "./agy-prompt.ts";
import { subagentToolConvId, type ParentScanResult, type TrackedSubagent } from "./agy-subagents.ts";
import type { AgentEvent } from "./types.ts";

type Json = Record<string, unknown>;
const asJson = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);

const STOP: Record<string, "stop" | "length" | "aborted" | "other"> = { end_turn: "stop", max_tokens: "length", cancelled: "aborted" };
const AGY_QUOTA_BANNER_RE = /^⚠\ufe0f?\s*(?:individual\s+)?quota\s+reached\b/i;
const AGY_QUOTA_LINE1_MULTI_RE = /^⚠\ufe0f?\s*(?:individual\s+)?quota\s+reached(?:\.|!|:|\s+for\b|$)/i;
const AGY_QUOTA_LINE2_RE = /^(?:please\s+upgrade|resets?\s+in\b|try\s+again\b|upgrade\s+your\b|your\s+(?:quota|limit)\b)/i;
export const BG_TASK_RE = /(?:Tool is running as a background task with task id:|background task with task id:)\s*([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)/i;
const SUBAGENT_CONV_RE = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;

export function isQuotaBanner(text: string): boolean {
	if (!text || text.length >= 300 || !AGY_QUOTA_BANNER_RE.test(text)) return false;
	const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
	if (lines.length === 1) return true;
	if (lines.length !== 2) return false;
	return /^[\x20-\x7e⚠\ufe0f]+$/.test(lines[0]!) && AGY_QUOTA_LINE1_MULTI_RE.test(lines[0]!) && AGY_QUOTA_LINE2_RE.test(lines[1]!);
}

const isSubstantive = (text: string): boolean => {
	const cleaned = stripLater(text);
	return Boolean(cleaned) && !isSilent(cleaned) && !isQuotaBanner(text);
};

export class AgyUpdates {
	busy = false;
	compacting = false;
	replaying = false;
	aborting = false;
	silent = false;
	sessionId: string | undefined;
	private text: string | undefined;
	private textSealed = false;
	private supersededText: string | undefined;
	private thought = "";
	private readonly tools = new Map<string, string>();
	private readonly toolArgs = new Map<string, Json>();
	private asyncWaitTools = 0;
	readonly subagents = new Map<string, TrackedSubagent>();
	readonly subByConv = new Map<string, string>();
	readonly claimedConvs = new Set<string>();
	readonly bgTasks = new Map<string, number>();
	readonly bgTaskMeta = new Map<string, BgTaskMeta>();
	readonly daemonTasks = new Set<string>();
	readonly killedBgTasks = new Set<string>();

	hasPendingText(): boolean {
		return Boolean((this.text ?? "").trim());
	}
	isTextSealed(): boolean {
		return this.textSealed;
	}
	hasOpenTools(): boolean {
		return this.tools.size > 0;
	}
	isToolOpen(id: string): boolean {
		return this.tools.has(id);
	}
	hasAsyncWaitTool(): boolean {
		return this.asyncWaitTools > 0;
	}
	hasBgTasks(): boolean {
		return this.bgTasks.size > 0;
	}
	hasCommandBgTasks(): boolean {
		for (const id of this.bgTasks.keys()) {
			const kind = this.bgTaskMeta.get(id)?.kind;
			if (kind !== "workflow" && kind !== "schedule") return true;
		}
		return false;
	}
	hasWorkflowBgTasks(): boolean {
		for (const id of this.bgTasks.keys()) {
			if (this.bgTaskMeta.get(id)?.kind === "workflow") return true;
		}
		return false;
	}
	clearBgTasks(): void {
		this.bgTasks.clear();
		this.bgTaskMeta.clear();
		this.killedBgTasks.clear();
	}
	settleBgTaskWorkers(): string[] {
		const ended: string[] = [];
		for (const tid of this.bgTasks.keys()) if (this.bgTaskMeta.get(tid)?.worker) ended.push(tid);
		this.clearBgTasks();
		return ended;
	}
	stallBgTasks(ids: readonly string[]): string[] {
		const ended: string[] = [];
		for (const id of ids) {
			if (this.bgTaskMeta.get(id)?.worker) ended.push(id);
			this.bgTasks.delete(id);
			this.bgTaskMeta.delete(id);
			this.killedBgTasks.add(id);
		}
		return ended;
	}
	reconcileBgTasks(scanned: ParentScanResult | undefined, turnStartBytes: number, bgTasksDone?: ReadonlyMap<string, number>, stoppedAt?: number): string[] {
		if (scanned) {
			for (const [tid, atBytes] of scanned.bgTasks) {
				if (this.daemonTasks.has(tid) || this.killedBgTasks.has(tid) || atBytes <= turnStartBytes) continue;
				const doneAt = bgTasksDone?.get(tid);
				if ((doneAt !== undefined && doneAt > atBytes) || (stoppedAt !== undefined && stoppedAt > atBytes)) continue;
				const kind = scanned.bgTaskKinds.get(tid);
				if (!this.bgTasks.has(tid)) this.bgTasks.set(tid, atBytes);
				if (kind && !this.bgTaskMeta.get(tid)?.kind) this.bgTaskMeta.set(tid, { ...this.bgTaskMeta.get(tid), kind });
			}
		}
		const ended: string[] = [];
		for (const [tid, startedAt] of [...this.bgTasks]) {
			const doneAt = bgTasksDone?.get(tid);
			if ((doneAt !== undefined && doneAt > startedAt) || (stoppedAt !== undefined && stoppedAt > startedAt)) {
				if (this.bgTaskMeta.get(tid)?.worker) ended.push(tid);
				this.bgTasks.delete(tid);
				this.bgTaskMeta.delete(tid);
			}
		}
		return ended;
	}

	startSilentTurn(): void {
		if (!this.busy) {
			this.busy = true;
			this.silent = true;
			this.text = undefined;
			this.textSealed = false;
			this.supersededText = undefined;
			this.thought = "";
			this.asyncWaitTools = 0;
		}
	}

	endSilentTurn(): void {
		this.busy = this.silent = this.textSealed = this.aborting = false;
		this.text = undefined;
		this.supersededText = undefined;
		this.thought = "";
		this.tools.clear();
		this.toolArgs.clear();
		this.asyncWaitTools = 0;
	}

	noteMidTurnInput(out: AgentEvent[], prompt: string): void {
		if (!this.compacting) out.push({ type: "activity", row: { type: "status", text: `> ${prompt.slice(0, 400)}` } });
	}

	flushAnswer(rawStopReason?: string): AgentEvent[] {
		const out: AgentEvent[] = [];
		if (this.silent || this.compacting || this.aborting) return out;
		this.flushThought(out);
		const text = (this.text ?? "").trim();
		const superseded = this.supersededText;
		this.supersededText = undefined;
		if (!text && !superseded) return out;
		const bannerError = isQuotaBanner(text) ? text : undefined;
		if (bannerError) {
			this.text = undefined;
			this.textSealed = false;
			out.push({ type: "activity", row: { type: "error", text: bannerError, is_error: true } });
			out.push({ type: "assistant", text: "", stop: "error", error: { text: bannerError, kind: classifyProviderError(bannerError), compaction: false } });
			return out;
		}
		const stop = STOP[rawStopReason ?? ""] ?? "stop";
		if (superseded && !isSubstantive(text)) {
			const tail = this.takeText(out);
			const merged = tail && laterParts(tail).later ? `${superseded}\n\n${tail}` : superseded;
			out.push({ type: "assistant", text: merged, stop });
		} else {
			this.flushText(out, stop);
		}
		return out;
	}

	startTurn(out: AgentEvent[], prompt?: string, refused?: boolean): void {
		if (!this.busy) {
			this.busy = true;
			this.silent = false;
			this.text = undefined;
			this.textSealed = false;
			this.supersededText = undefined;
			this.asyncWaitTools = 0;
			if (!this.compacting) out.push({ type: "activity", row: { type: "turn_start", text: "turn started" } }, refused ? { type: "turn_start", refused: true } : { type: "turn_start" });
		}
		if (prompt !== undefined && !this.compacting) out.push({ type: "activity", row: { type: "status", text: `> ${prompt.slice(0, 400)}` } }, { type: "user", text: prompt });
	}

	private flushThought(out: AgentEvent[]): void {
		if (!this.silent && this.thought.trim()) out.push({ type: "activity", row: { type: "thinking", text: this.thought.trim() } });
		this.thought = "";
	}

	private takeText(out: AgentEvent[], keepSuperseded = false): string {
		const text = (this.text ?? "").trim();
		this.text = undefined;
		this.textSealed = false;
		if (!this.silent && text) out.push({ type: "activity", row: { type: "text", text } });
		if (keepSuperseded && !this.silent && isSubstantive(text)) this.supersededText = text;
		return text;
	}

	private flushText(out: AgentEvent[], stop: "stop" | "length" | "aborted" | "other"): void {
		const text = this.takeText(out);
		if (!this.silent) out.push({ type: "assistant", text, stop });
	}

	update(u: Json): AgentEvent[] {
		const out: AgentEvent[] = [{ type: "alive" }];
		if (this.replaying) return out;
		const kind = String(u.sessionUpdate ?? "");
		if (this.compacting) {
			if (kind === "usage_update") out.push({ type: "usage", tokens: typeof u.used === "number" ? u.used : undefined, window: typeof u.size === "number" ? u.size : undefined });
			return out;
		}
		if (kind === "tool_call" || kind === "tool_call_update") {
			const subConv = subagentToolConvId(u.toolCallId, this.sessionId, this.subByConv);
			if (subConv) {
				if (kind === "tool_call") {
					const sid = this.subByConv.get(subConv);
					const sub = sid ? this.subagents.get(sid) : undefined;
					if (sub && sub.status === "running") {
						const row = toolRow(u);
						if (row.tool !== sub.tool || row.intent !== sub.intent) {
							sub.tool = row.tool;
							sub.intent = row.intent;
							out.push({ type: "subagent", update: { id: sub.id, status: "running", ...(sub.tool ? { tool: sub.tool } : {}), ...(sub.intent ? { intent: sub.intent } : {}) } });
						}
					}
				}
				return out;
			}
		}
		if (kind !== "agent_thought_chunk") this.flushThought(out);
		switch (kind) {
			case "agent_message_chunk": {
				const piece = textOf(u.content);
				if (!piece) break;
				if (this.textSealed) this.takeText(out, true);
				this.text = (this.text ?? "") + piece;
				if (!this.silent && !this.compacting && !this.replaying) out.push({ type: "text_delta", delta: piece });
				break;
			}
			case "agent_thought_chunk": {
				const piece = textOf(u.content);
				if (!piece || (!this.thought && !piece.trim())) break;
				if (this.text !== undefined) this.takeText(out, true);
				this.thought += piece;
				break;
			}
			case "tool_call": {
				if (this.text !== undefined) this.flushText(out, "other");
				const row = toolRow(u);
				const id = row.call_id ?? "";
				const args = asJson(u.rawInput) ?? {};
				this.tools.set(id, row.tool ?? "");
				if (row.tool === "schedule" && args.IsDaemon !== true) this.asyncWaitTools++;
				if (row.tool === "manage_subagents" || row.tool === "manage_task" || row.tool === "run_command" || row.tool === "run_workflow" || row.tool === "schedule") this.toolArgs.set(id, args);
				if (!this.silent) out.push({ type: "activity", row });
				if (row.tool === "invoke_subagent" && id) {
					const agent = typeof args.TypeName === "string" && args.TypeName ? args.TypeName : "subagent";
					const description = (typeof args.Role === "string" && args.Role ? args.Role : typeof args.Prompt === "string" ? args.Prompt : "").trim().slice(0, 120) || undefined;
					const model = typeof args.Model === "string" && args.Model && args.Model !== "inherit" ? args.Model : undefined;
					const sub: TrackedSubagent = { id, agent, description, model, status: "running" };
					this.subagents.set(id, sub);
					out.push({ type: "subagent", update: { id, agent, description, model, status: "running" } });
					out.push({ type: "workers_spawned", workers: [{ id, ...(description ? { description } : {}) }] });
				} else if (row.tool === "send_message") {
					const recipient = String(args.Recipient ?? "").trim();
					const sid = this.subByConv.get(recipient);
					const sub = sid ? this.subagents.get(sid) : undefined;
					if (sub) {
						out.push({ type: "workers_steered", ids: [sub.id] });
						if (sub.status !== "running") {
							sub.status = "running";
							sub.mtime = undefined;
							out.push({ type: "subagent", update: { id: sub.id, status: "running", ...(sub.convId ? { name: sub.convId } : {}) } });
						}
					} else if (SUBAGENT_CONV_RE.test(recipient) && recipient !== this.sessionId) {
						const subId = id || recipient;
						const revived: TrackedSubagent = { id: subId, agent: "subagent", convId: recipient, status: "running" };
						this.subagents.set(subId, revived);
						this.subByConv.set(recipient, subId);
						this.claimedConvs.add(recipient);
						out.push({ type: "subagent", update: { id: subId, agent: "subagent", name: recipient, status: "running" } });
						out.push({ type: "workers_spawned", workers: [{ id: subId }] });
					}
				}
				break;
			}
			case "tool_call_update": {
				if (u.status !== "completed" && u.status !== "failed") break;
				const id = String(u.toolCallId ?? "");
				const tool = this.tools.get(id);
				const args = this.toolArgs.get(id);
				this.tools.delete(id);
				this.toolArgs.delete(id);
				const full = toolResultText(u, false);
				const text = clipResult(full);
				if (!this.silent) out.push({ type: "activity", row: { type: "tool_result", tool, call_id: id, text, is_error: u.status === "failed" } });
				if (tool === "invoke_subagent") {
					const sub = this.subagents.get(id);
					if (sub) {
						if (u.status === "failed") {
							sub.status = "failed";
							out.push({ type: "subagent", update: { id, status: "failed" } }, { type: "workers_done", ids: [id] });
						} else {
							const convId = /"conversationId"\s*:\s*"([^"]+)"/.exec(full)?.[1];
							const uri = /"logAbsoluteUri"\s*:\s*"file:\/\/([^"]+)"/.exec(full)?.[1];
							if (convId) {
								if (sub.convId && sub.convId !== convId) this.subByConv.delete(sub.convId);
								sub.convId = convId;
								this.subByConv.set(convId, id);
								this.claimedConvs.add(convId);
							}
							if (uri) sub.transcript = decodeURIComponent(uri);
							if (sub.status === "running" && (sub.convId || sub.transcript)) {
								out.push({
									type: "subagent",
									update: {
										id,
										status: "running",
										...(sub.convId ? { name: sub.convId } : {}),
										...(sub.transcript ? { transcript: sub.transcript } : {}),
									},
								});
							}
						}
					}
				} else if (tool === "run_command" && u.status === "completed") {
					const tid = BG_TASK_RE.exec(full)?.[1];
					if (tid) {
						if (args?.IsDaemon === true) this.daemonTasks.add(tid);
						else {
							this.killedBgTasks.delete(tid);
							this.bgTasks.set(tid, -1);
							const command = typeof args?.CommandLine === "string" && args.CommandLine.trim() ? args.CommandLine.trim().slice(0, 120) : undefined;
							const rawTimeout = Number(args?.NotificationTimeoutSeconds);
							const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout * 1000 : undefined;
							this.bgTaskMeta.set(tid, { kind: "command", ...(command ? { command } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
						}
					}
				} else if (tool === "run_workflow" && u.status === "completed") {
					const tid = BG_TASK_RE.exec(full)?.[1];
					if (tid) {
						this.killedBgTasks.delete(tid);
						this.bgTasks.set(tid, -1);
						const description = typeof args?.Description === "string" && args.Description.trim() ? args.Description.trim().slice(0, 120) : undefined;
						this.bgTaskMeta.set(tid, { kind: "workflow", ...(description ? { description } : {}), worker: true });
						out.push({ type: "workers_spawned", workers: [{ id: tid, ...(description ? { description } : {}) }] });
					}
				} else if (tool === "schedule" && u.status === "completed") {
					const tid = BG_TASK_RE.exec(full)?.[1];
					if (tid) {
						if (args?.IsDaemon === true) this.daemonTasks.add(tid);
						else {
							this.killedBgTasks.delete(tid);
							this.bgTasks.set(tid, -1);
							const description = typeof args?.Prompt === "string" && args.Prompt.trim() ? args.Prompt.trim().slice(0, 120) : undefined;
							const rawTimeout = Number(args?.DurationSeconds);
							const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout * 1000 : undefined;
							this.bgTaskMeta.set(tid, { kind: "schedule", ...(description ? { description } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
						}
					}
				} else if (tool === "manage_task" && u.status === "completed") {
					if (String(args?.Action ?? "") === "kill" && typeof args?.TaskId === "string" && args.TaskId) {
						const wasWorker = this.bgTaskMeta.get(args.TaskId)?.worker === true;
						this.bgTasks.delete(args.TaskId);
						this.bgTaskMeta.delete(args.TaskId);
						this.killedBgTasks.add(args.TaskId);
						if (wasWorker) out.push({ type: "workers_done", ids: [args.TaskId] });
					}
				} else if (tool === "manage_subagents" && u.status === "completed") {
					const action = String(args?.Action ?? "");
					const ended: string[] = [];
					if (action === "kill_all") {
						for (const sub of this.subagents.values()) {
							if (sub.status !== "running") continue;
							sub.status = "aborted";
							ended.push(sub.id);
							out.push({ type: "subagent", update: { id: sub.id, status: "aborted" } });
						}
					} else if (action === "kill" && Array.isArray(args?.ConversationIds)) {
						for (const cid of args.ConversationIds) {
							const sid = this.subByConv.get(String(cid));
							const sub = sid ? this.subagents.get(sid) : undefined;
							if (!sub || sub.status !== "running") continue;
							sub.status = "aborted";
							ended.push(sub.id);
							out.push({ type: "subagent", update: { id: sub.id, status: "aborted" } });
						}
					} else if (action === "list") {
						const m = full.match(/\[[\s\S]*\]/);
						if (m) {
							let items: unknown[] = [];
							try {
								const parsed: unknown = JSON.parse(m[0]);
								if (Array.isArray(parsed)) items = parsed;
							} catch (e) {
								if (!(e instanceof SyntaxError)) throw e;
							}
							for (const raw of items) {
								const item = asJson(raw);
								const sid = this.subByConv.get(String(item?.conversationId ?? ""));
								const sub = sid ? this.subagents.get(sid) : undefined;
								if (!sub || sub.status !== "running") continue;
								const st = String(item?.state ?? "");
								if (st === "idle" || st === "stopped" || st === "killed") {
									sub.status = st === "killed" ? "aborted" : "done";
									ended.push(sub.id);
									out.push({ type: "subagent", update: { id: sub.id, status: sub.status } });
								}
							}
						}
					}
					if (ended.length) out.push({ type: "workers_done", ids: ended });
				}
				break;
			}
			case "plan": {
				const entries = Array.isArray(u.entries) ? u.entries.map(asJson).filter((e): e is Json => Boolean(e)) : [];
				const done = entries.filter(e => e.status === "completed").length;
				if (!this.silent) out.push({ type: "activity", row: { type: "status", text: `steps ${done}/${entries.length}${entries.length ? `\n${entries.map(e => `${e.status === "completed" ? "[x]" : "[ ]"} ${String(e.content ?? "")}`).join("\n")}` : ""}` } });
				break;
			}
			case "usage_update":
				if (this.text !== undefined) this.textSealed = true;
				out.push({ type: "usage", tokens: typeof u.used === "number" ? u.used : undefined, window: typeof u.size === "number" ? u.size : undefined });
				break;
		}
		return out;
	}

	endTurn(answer: { stopReason?: string; error?: string; tokensBefore?: number }): AgentEvent[] {
		const out: AgentEvent[] = [];
		const wasCompacting = this.compacting;
		const wasSilent = this.silent;
		const aborted = this.aborting;
		if (wasSilent && !wasCompacting) {
			this.endSilentTurn();
			return out;
		}
		this.flushThought(out);
		this.busy = this.compacting = this.aborting = this.silent = this.textSealed = false;
		this.tools.clear();
		this.toolArgs.clear();
		this.asyncWaitTools = 0;
		if (wasCompacting) {
			this.text = undefined;
			const compactErr = answer.error ?? (aborted || answer.stopReason === "cancelled" ? "aborted" : undefined);
			out.push(compactErr ? { type: "compaction", state: "error", error: compactErr.slice(0, 300), requested: true } : { type: "compaction", state: "done", ...(answer.tokensBefore ? { tokensBefore: answer.tokensBefore } : {}) });
			return out;
		}
		const text = (this.text ?? "").trim();
		const superseded = this.supersededText;
		this.supersededText = undefined;
		const bannerError = !answer.error && !aborted && isQuotaBanner(text) ? text : undefined;
		const error = answer.error ?? bannerError;
		if (error && !aborted) {
			this.text = undefined;
			out.push({ type: "activity", row: { type: "error", text: error, is_error: true } });
			out.push({ type: "assistant", text: "", stop: "error", error: { text: error, kind: classifyProviderError(error), compaction: false } });
		} else {
			if (aborted) out.push({ type: "activity", row: { type: "status", text: "aborted" } });
			const stop = aborted ? "aborted" : (STOP[answer.stopReason ?? ""] ?? "other");
			if (!aborted && superseded && !isSubstantive(text)) {
				const tail = this.takeText(out);
				const merged = tail && laterParts(tail).later ? `${superseded}\n\n${tail}` : superseded;
				if (!this.silent) out.push({ type: "assistant", text: merged, stop });
			} else {
				this.flushText(out, stop);
			}
		}
		out.push({ type: "activity", row: { type: "turn_end", text: "turn finished" } }, { type: "turn_end" });
		return out;
	}
}
