import { closeSync, openSync, readSync } from "node:fs";
import type { Src } from "./session-sources.ts";

export type ToolCallEntry = { id?: string; name?: string; arguments?: unknown };
export type SessionEvent =
	| { kind: "user"; ts: number; watch?: string; textPrefix?: string; hasCapFail?: boolean }
	| { kind: "compaction"; ts: number; tokens?: number; cr?: number; out?: number }
	| { kind: "model_change"; ts: number; model?: string; fallback?: boolean; original?: string }
	| { kind: "thinking_change"; ts: number; level: string }
	| { kind: "custom"; ts: number; name: string; injected: boolean; warming?: boolean; subagentErrorId?: string }
	| { kind: "ttsr"; ts: number }
	| {
		kind: "turn";
		ts: number;
		model: string;
		tokens: number;
		cost: number;
		cacheWriteCost: number;
		cacheReadCost: number;
		inputCost: number;
		input: number;
		cw: number;
		cr: number;
		out: number;
		stopReason: string;
		errorMessage?: string;
		statusCode?: string;
		retryAfterMs?: number;
		calls: ToolCallEntry[];
		ttlMin?: number;
		text?: string;
		hasCapFail?: boolean;
	}
	| { kind: "tool_result"; ts: number; toolCallId?: string; toolName?: string; isError: boolean; text: string };

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function parseRec(line: string): Rec | undefined {
	try {
		return asRec(JSON.parse(line));
	} catch (e) {
		if (e instanceof SyntaxError) return undefined;
		throw e;
	}
}

function eachLine(file: string, fn: (line: string) => void): void {
	const fd = openSync(file, "r");
	const buf = Buffer.allocUnsafe(1 << 20);
	const dec = new TextDecoder();
	let tail = "";
	try {
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (!n) break;
			const text = tail + dec.decode(buf.subarray(0, n), { stream: true });
			let from = 0;
			for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", from)) {
				fn(text.slice(from, i));
				from = i + 1;
			}
			tail = text.slice(from);
		}
	} finally {
		closeSync(fd);
	}
	if (tail) fn(tail);
}

const blockText = (blocks: unknown): string => {
	if (typeof blocks === "string") return blocks;
	return asArr(blocks).map(b => asStr(asRec(b).text) ?? "").join("");
};

const watchOf = (text: string): string | undefined => text.match(/\[dotz inbox\] watch (\S+) matched /)?.[1];
const capFailOf = (text: string): boolean => text.includes("dotz task token cap") && text.includes("[fail]");
const HOST_PORT_RE = /(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]|[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d+/gi;
export const httpStatusCodeOf = (msg: string | undefined): string | undefined =>
	msg ? msg.replace(HOST_PORT_RE, "").match(/\b([45]\d\d)\b/)?.[1] : undefined;

function readPiEvents(file: string, onEvent: (ev: SessionEvent) => void, includeToolResults: boolean, bustHints: readonly RegExp[]): void {
	eachLine(file, line => {
		if (line.length < 20) return;
		const head = line.slice(0, 400);
		const ts = Date.parse(head.match(/"timestamp":"([^"]+)"/)?.[1] ?? "");
		if (head.startsWith('{"type":"message"')) {
			if (head.includes('"role":"toolResult"')) {
				if (!includeToolResults) return;
				const entry = parseRec(line);
				if (!entry) return;
				const m = asRec(entry.message);
				onEvent({ kind: "tool_result", ts, toolCallId: asStr(m.toolCallId), toolName: asStr(m.toolName), isError: Boolean(m.isError), text: blockText(m.content) });
				return;
			}
			if (head.includes('"role":"user"')) {
				const sample = line.slice(0, 1500);
				const raw = sample.slice(0, 900).match(/"(?:content|text)":"((?:[^"\\]|\\.){0,60})/)?.[1] ?? "";
				let prefix = raw;
				try {
					prefix = String(JSON.parse(`"${raw}"`));
				} catch (e) {
					if (!(e instanceof SyntaxError)) throw e;
				}
				onEvent({ kind: "user", ts, watch: watchOf(head), textPrefix: prefix, hasCapFail: capFailOf(sample) });
				return;
			}
			if (head.includes('"role":"custom"')) {
				const kind = head.match(/"customType":"([^"]+)"/)?.[1] ?? "custom";
				onEvent({ kind: "custom", ts, name: kind, injected: true });
				return;
			}
			if (!head.includes('"role":"assistant"')) return;
		} else if (head.startsWith('{"type":"compaction"')) {
			onEvent({ kind: "compaction", ts });
			return;
		} else if (head.startsWith('{"type":"model_change"')) {
			const o = parseRec(line);
			if (!o) return;
			const prov = asStr(o.provider), mid = asStr(o.modelId);
			const model = asStr(o.model) ?? (prov && mid ? `${prov}/${mid}` : "");
			const fallback = o.reason === "fallback" || Boolean(o.resolvedModelIsFallback);
			const origId = asStr(o.originalModelId);
			const original = origId ? `${asStr(o.originalProvider) ?? prov ?? ""}/${origId}` : undefined;
			onEvent({ kind: "model_change", ts, model: model || undefined, fallback, original });
			return;
		} else if (head.startsWith('{"type":"thinking_level_change"')) {
			const level = head.match(/"thinkingLevel":"([^"]+)"/)?.[1];
			if (level) onEvent({ kind: "thinking_change", ts, level });
			return;
		} else if (head.startsWith('{"type":"ttsr_injection"')) {
			onEvent({ kind: "ttsr", ts });
			return;
		} else {
			const kind = head.match(/"customType":"([^"]+)"/)?.[1];
			if (kind && (head.startsWith('{"type":"custom"') || head.startsWith('{"type":"custom_message"'))) {
				const event = kind === "pi-rules.scan" ? `pi-rules.scan(${head.match(/"reason":"([^"]+)"/)?.[1] ?? "?"})` : kind;
				const injected = head.startsWith('{"type":"custom_message"') || bustHints.some(re => re.test(event));
				onEvent({ kind: "custom", ts, name: event, injected, warming: /warm|keepalive/i.test(kind) });
			}
			return;
		}
		const entry = parseRec(line);
		if (!entry) return;
		const m = asRec(entry.message);
		const u = asRec(m.usage);
		const cost = asRec(u.cost);
		const cttl = asRec(u.cttl);
		const calls = asArr(m.content)
			.map(asRec)
			.filter(c => c.type === "toolCall")
			.map((c): ToolCallEntry => ({ id: asStr(c.id), name: asStr(c.name), arguments: c.arguments }));
		const diags = asArr(m.diagnostics).map(d => asRec(asRec(d).details));
		const statusCode = diags.map(d => d.statusCode).find(v => v !== undefined && v !== null);
		const retryAfterMs = diags.map(d => d.retryAfterMs).find((v): v is number => typeof v === "number");
		const ttlMin = cttl.ephemeral1h ? 60 : cttl.ephemeral5m ? 5 : undefined;
		onEvent({
			kind: "turn",
			ts,
			model: `${asStr(m.provider) ?? "undefined"}/${asStr(m.model) ?? "undefined"}`,
			tokens: asNum(u.totalTokens),
			cost: asNum(cost.total),
			cacheWriteCost: asNum(cost.cacheWrite),
			cacheReadCost: asNum(cost.cacheRead),
			inputCost: asNum(cost.input),
			input: asNum(u.input),
			cw: asNum(u.cacheWrite),
			cr: asNum(u.cacheRead),
			out: asNum(u.output),
			stopReason: asStr(m.stopReason) ?? "stop",
			errorMessage: asStr(m.errorMessage),
			statusCode: statusCode !== undefined ? String(statusCode) : undefined,
			retryAfterMs,
			calls,
			ttlMin,
			text: includeToolResults ? blockText(m.content) : undefined,
			hasCapFail: includeToolResults ? capFailOf(line.slice(0, 1500)) : false,
		});
	});
}

function readAgyEvents(file: string, onEvent: (ev: SessionEvent) => void, includeToolResults: boolean): void {
	let first = true;
	let lastModel = "";
	let turnIdx = 0;
	let pendingCalls: { id: string; name?: string }[] = [];
	let lastPlannerErr: string | undefined;
	eachLine(file, line => {
		if (line.length < 20) return;
		const o = parseRec(line);
		if (!o) return;
		const ts = Date.parse(asStr(o.created_at) ?? "");
		const type = asStr(o.type) ?? "";
		const content = asStr(o.content) ?? "";
		if (first) {
			first = false;
			if (type === "SYSTEM_MESSAGE") {
				onEvent({ kind: "user", ts, textPrefix: content.slice(0, 60) });
				return;
			}
		}
		if (type === "USER_INPUT") {
			lastPlannerErr = undefined;
			const req = content.match(/<USER_REQUEST>\n?([\s\S]*?)(?:\n?<\/USER_REQUEST>|$)/)?.[1] ?? content;
			onEvent({ kind: "user", ts, watch: watchOf(req), textPrefix: req.slice(0, 60) });
			return;
		}
		if (type === "SYSTEM_MESSAGE") {
			lastPlannerErr = undefined;
			const sender = /\bsender=([^\s\n]+)/.exec(content)?.[1];
			const name = sender === "system" ? "agy:system" : sender && /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(sender) ? "agy:subagent-msg" : "agy:system-message";
			const subagentErrorId = name === "agy:system" ? /The subagent .+ with id "([0-9a-f]{8}-[0-9a-f-]{27})" encountered an error/.exec(content)?.[1] : undefined;
			onEvent({ kind: "custom", ts, name, injected: true, ...(subagentErrorId ? { subagentErrorId } : {}) });
			return;
		}
		if (type === "CHECKPOINT") {
			lastPlannerErr = undefined;
			const inp = asNum(o.input_tokens), cr = asNum(o.cache_read_tokens), out = asNum(o.output_tokens);
			onEvent({ kind: "compaction", ts, tokens: inp + cr + out, cr, out });
			return;
		}
		if (type === "ERROR_MESSAGE") {
			const err = asStr(o.error) ?? "";
			onEvent({ kind: "custom", ts, name: "agy:error", injected: true });
			const dup = Boolean(lastPlannerErr && err.includes(lastPlannerErr));
			lastPlannerErr = undefined;
			if (dup) return;
			onEvent({
				kind: "turn",
				ts,
				model: lastModel || "agy/unknown",
				tokens: 0,
				cost: 0,
				cacheWriteCost: 0,
				cacheReadCost: 0,
				inputCost: 0,
				input: 0,
				cw: 0,
				cr: 0,
				out: 0,
				stopReason: "error",
				errorMessage: err,
				statusCode: httpStatusCodeOf(err),
				calls: [],
			});
			return;
		}
		if (type === "GENERIC") {
			lastPlannerErr = undefined;
			const call = pendingCalls.shift();
			if (includeToolResults && (o.status === "ERROR" || o.status === "INVALID" || o.error)) {
				onEvent({ kind: "tool_result", ts, toolCallId: call?.id, toolName: call?.name, isError: true, text: asStr(o.error) ?? content });
			}
			return;
		}
		if (type !== "PLANNER_RESPONSE") return;
		const rawModel = asStr(o.model) ?? "";
		const model = rawModel ? (rawModel.includes("/") ? rawModel : `agy/${rawModel}`) : (lastModel || "agy/unknown");
		if (lastModel && rawModel && model !== lastModel) onEvent({ kind: "model_change", ts, model });
		if (rawModel) {
			const eff = /-(minimal|low|medium|high|xhigh|max)$/i.exec(rawModel)?.[1]?.toLowerCase();
			if (eff && model !== lastModel) onEvent({ kind: "thinking_change", ts, level: eff });
			lastModel = model;
		}
		const input = asNum(o.input_tokens);
		const cr = asNum(o.cache_read_tokens);
		const out = asNum(o.output_tokens);
		const seq = ++turnIdx;
		const calls = asArr(o.tool_calls).map((c, idx) => {
			const r = asRec(c);
			return { id: asStr(r.id) ?? `agy:${seq}:${idx}`, name: asStr(r.name), arguments: r.args };
		});
		pendingCalls = calls.map(c => ({ id: c.id, name: c.name }));
		const st = (asStr(o.status) ?? "").toUpperCase();
		const stopReason = st === "ERROR" || st === "FAILED" ? "error" : st === "CANCELED" || st === "CANCELLED" ? "aborted" : calls.length ? "toolUse" : "stop";
		const errMsg = asStr(o.error);
		lastPlannerErr = stopReason === "error" && errMsg ? errMsg : undefined;
		onEvent({
			kind: "turn",
			ts,
			model,
			tokens: input + cr + out,
			cost: 0,
			cacheWriteCost: 0,
			cacheReadCost: 0,
			inputCost: 0,
			input,
			cw: 0,
			cr,
			out,
			stopReason,
			errorMessage: errMsg,
			statusCode: stopReason === "error" ? httpStatusCodeOf(errMsg) : undefined,
			calls,
			text: includeToolResults ? content : undefined,
		});
	});
}

const CLAUDE_SHADOW_MARK_RE = /<omo-senpi-task>|mcp__custom-tools__|Not an error: this is the normal host handoff|<conversation_history>|The above is the conversation history so far/;

function readClaudeEvents(file: string, onEvent: (ev: SessionEvent) => void, includeToolResults: boolean): void {
	const buffered: SessionEvent[] = [];
	const modelUsd = new Map<string, number>();
	let lastModel = "";
	let seenSdkTs = false;
	let seenShadowMark = false;
	type Pending = { id: string; ts: number; model: string; input: number; cw: number; cr: number; out: number; ttlMin?: number; stopReason: string; isError: boolean; errorMessage?: string; calls: ToolCallEntry[]; text: string };
	let pending: Pending | undefined;
	const flush = () => {
		if (!pending) return;
		const p = pending;
		pending = undefined;
		if (p.model === "<synthetic>" && !p.isError) return;
		const model = p.model && p.model !== "<synthetic>" ? (p.model.includes("/") ? p.model : `anthropic/${p.model}`) : (lastModel || "anthropic/unknown");
		if (lastModel && p.model && p.model !== "<synthetic>" && model !== lastModel) buffered.push({ kind: "model_change", ts: p.ts, model });
		if (p.model && p.model !== "<synthetic>") lastModel = model;
		const stopReason = p.isError || p.stopReason === "error" ? "error" : p.stopReason === "tool_use" || p.calls.length ? "toolUse" : "stop";
		buffered.push({
			kind: "turn",
			ts: p.ts,
			model,
			tokens: p.input + p.cw + p.cr + p.out,
			cost: 0,
			cacheWriteCost: 0,
			cacheReadCost: 0,
			inputCost: 0,
			input: p.input,
			cw: p.cw,
			cr: p.cr,
			out: p.out,
			stopReason,
			errorMessage: p.errorMessage,
			statusCode: httpStatusCodeOf(p.errorMessage),
			calls: p.calls,
			ttlMin: p.ttlMin,
			text: includeToolResults ? p.text : undefined,
		});
	};
	eachLine(file, line => {
		if (line.length < 20) return;
		if (!seenSdkTs && line.includes('"entrypoint":"sdk-ts"')) seenSdkTs = true;
		if (!seenShadowMark && CLAUDE_SHADOW_MARK_RE.test(line)) seenShadowMark = true;
		const o = parseRec(line);
		if (!o) return;
		const type = asStr(o.type) ?? "";
		const ts = Date.parse(asStr(o.timestamp) ?? "");
		if (type === "cost-state" && o.modelUsage && typeof o.modelUsage === "object") {
			for (const [m, mu] of Object.entries(asRec(o.modelUsage))) {
				const usd = asNum(asRec(mu).costUSD);
				if (usd > 0) modelUsd.set(m, usd);
			}
			return;
		}
		if (type === "assistant") {
			const m = asRec(o.message);
			const id = asStr(m.id) || `anon-${buffered.length}-${ts}`;
			if (pending && pending.id !== id) flush();
			const u = asRec(m.usage);
			const cc = asRec(u.cache_creation);
			const content = asArr(m.content);
			const calls: ToolCallEntry[] = content
				.map(asRec)
				.filter(b => b.type === "tool_use")
				.map(b => ({ id: asStr(b.id), name: asStr(b.name), arguments: b.input }));
			const ttlMin = asNum(cc.ephemeral_1h_input_tokens) ? 60 : asNum(cc.ephemeral_5m_input_tokens) ? 5 : undefined;
			const errMsg = o.isApiErrorMessage ? (asStr(o.error) ?? blockText(content)) : undefined;
			if (!pending) {
				pending = {
					id,
					ts,
					model: asStr(m.model) ?? "",
					input: asNum(u.input_tokens),
					cw: asNum(u.cache_creation_input_tokens),
					cr: asNum(u.cache_read_input_tokens),
					out: asNum(u.output_tokens),
					ttlMin,
					stopReason: asStr(m.stop_reason) ?? "stop",
					isError: Boolean(o.isApiErrorMessage),
					errorMessage: errMsg,
					calls,
					text: includeToolResults ? blockText(content) : "",
				};
			} else {
				if (!Number.isNaN(ts)) pending.ts = ts;
				if (asStr(m.model)) pending.model = asStr(m.model)!;
				if (u.input_tokens !== undefined) pending.input = asNum(u.input_tokens);
				if (u.cache_creation_input_tokens !== undefined) pending.cw = asNum(u.cache_creation_input_tokens);
				if (u.cache_read_input_tokens !== undefined) pending.cr = asNum(u.cache_read_input_tokens);
				if (u.output_tokens !== undefined) pending.out = asNum(u.output_tokens);
				if (ttlMin !== undefined) pending.ttlMin = ttlMin;
				if (asStr(m.stop_reason)) pending.stopReason = asStr(m.stop_reason)!;
				if (o.isApiErrorMessage) {
					pending.isError = true;
					pending.errorMessage = errMsg;
				}
				if (calls.length) pending.calls.push(...calls);
				if (includeToolResults) pending.text += blockText(content);
			}
			return;
		}
		flush();
		if (type === "user") {
			const content = asRec(o.message).content;
			const blocks = asArr(content).map(asRec);
			if (blocks.some(b => b.type === "tool_result")) {
				if (includeToolResults) {
					for (const b of blocks) {
						if (b.type !== "tool_result") continue;
						const text = blockText(b.content);
						const isError = Boolean(b.is_error) && !text.includes("Not an error: this is the normal host handoff");
						buffered.push({ kind: "tool_result", ts, toolCallId: asStr(b.tool_use_id), isError, text });
					}
				}
				return;
			}
			const txt = blockText(content);
			if (/^(?:Tool result \(|\[Image: source:)/.test(txt.trimStart())) return;
			buffered.push({ kind: "user", ts, watch: watchOf(txt), textPrefix: txt.slice(0, 60) });
			return;
		}
		if (type === "system") {
			const sub = asStr(o.subtype) ?? "";
			if (sub === "compact_boundary" || sub === "microcompact_boundary") {
				buffered.push({ kind: "compaction", ts });
			} else if (sub === "api_error") {
				const err = asStr(o.error) ?? JSON.stringify(o.error ?? "");
				buffered.push({
					kind: "turn",
					ts,
					model: lastModel || "anthropic/unknown",
					tokens: 0,
					cost: 0,
					cacheWriteCost: 0,
					cacheReadCost: 0,
					inputCost: 0,
					input: 0,
					cw: 0,
					cr: 0,
					out: 0,
					stopReason: "error",
					errorMessage: err,
					statusCode: httpStatusCodeOf(err),
					calls: [],
				});
			}
		}
	});
	flush();
	if (seenSdkTs && seenShadowMark) return;
	if (modelUsd.size) {
		const weightOf = (t: Extract<SessionEvent, { kind: "turn" }>) => t.input + t.cw * 1.25 + t.cr * 0.1 + t.out * 5;
		const weights = new Map<string, number>();
		for (const ev of buffered) {
			if (ev.kind !== "turn" || !ev.tokens) continue;
			const bare = ev.model.split("/").pop() ?? ev.model;
			weights.set(bare, (weights.get(bare) ?? 0) + weightOf(ev));
		}
		for (const ev of buffered) {
			if (ev.kind !== "turn" || !ev.tokens) continue;
			const bare = ev.model.split("/").pop() ?? ev.model;
			const usd = modelUsd.get(bare) ?? modelUsd.get(ev.model);
			const totalW = weights.get(bare) ?? 0;
			if (!usd || !totalW) continue;
			const w = weightOf(ev);
			ev.cost = usd * (w / totalW);
			ev.inputCost = usd * (ev.input / totalW);
			ev.cacheWriteCost = usd * ((ev.cw * 1.25) / totalW);
			ev.cacheReadCost = usd * ((ev.cr * 0.1) / totalW);
		}
	}
	for (const ev of buffered) onEvent(ev);
}

export function eachSessionEvent(src: Src, onEvent: (ev: SessionEvent) => void, opts: { includeToolResults?: boolean; bustHints?: readonly RegExp[] } = {}): void {
	const includeToolResults = Boolean(opts.includeToolResults);
	if (src.runtime === "agy") readAgyEvents(src.file, onEvent, includeToolResults);
	else if (src.runtime === "claude") readClaudeEvents(src.file, onEvent, includeToolResults);
	else readPiEvents(src.file, onEvent, includeToolResults, opts.bustHints ?? []);
}
