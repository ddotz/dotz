import { closeSync, openSync, readSync } from "node:fs";
import type { Src } from "./session-sources.ts";

export type ToolCallEntry = { id?: string; name?: string; arguments?: unknown };
export type SessionEvent =
	| { kind: "user"; ts: number; watch?: string; textPrefix?: string; hasCapFail?: boolean }
	| { kind: "compaction"; ts: number; tokens?: number; cr?: number; out?: number }
	| { kind: "model_change"; ts: number; model?: string; fallback?: boolean; original?: string }
	| { kind: "thinking_change"; ts: number; level: string }
	| { kind: "custom"; ts: number; name: string; injected: boolean; warming?: boolean }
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
	return (Array.isArray(blocks) ? blocks : [])
		.map(b => (b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string" ? String((b as Record<string, unknown>).text) : ""))
		.join("");
};

const watchOf = (text: string): string | undefined => text.match(/\[dotz inbox\] watch (\S+) matched /)?.[1];
const capFailOf = (text: string): boolean => text.includes("dotz task token cap") && text.includes("[fail]");

function readPiEvents(file: string, onEvent: (ev: SessionEvent) => void, includeToolResults: boolean, bustHints: readonly RegExp[]): void {
	eachLine(file, line => {
		if (line.length < 20) return;
		const head = line.slice(0, 400);
		const ts = Date.parse(head.match(/"timestamp":"([^"]+)"/)?.[1] ?? "");
		if (head.startsWith('{"type":"message"')) {
			if (head.includes('"role":"toolResult"')) {
				if (!includeToolResults) return;
				let entry: Record<string, any>;
				try {
					entry = JSON.parse(line);
				} catch (e) {
					if (e instanceof SyntaxError) return;
					throw e;
				}
				const m = entry.message ?? {};
				onEvent({ kind: "tool_result", ts, toolCallId: typeof m.toolCallId === "string" ? m.toolCallId : undefined, toolName: typeof m.toolName === "string" ? m.toolName : undefined, isError: Boolean(m.isError), text: blockText(m.content) });
				return;
			}
			if (head.includes('"role":"user"')) {
				const sample = line.slice(0, 1500);
				const raw = sample.slice(0, 900).match(/"(?:content|text)":"((?:[^"\\]|\\.){0,60})/)?.[1] ?? "";
				let prefix = raw;
				try {
					prefix = JSON.parse(`"${raw}"`);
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
			let o: Record<string, any>;
			try {
				o = JSON.parse(line);
			} catch (e) {
				if (e instanceof SyntaxError) return;
				throw e;
			}
			const model = o.model ?? (o.provider && o.modelId ? `${o.provider}/${o.modelId}` : "");
			const fallback = o.reason === "fallback" || Boolean(o.resolvedModelIsFallback);
			const original = o.originalModelId ? `${o.originalProvider ?? o.provider}/${o.originalModelId}` : undefined;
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
		let entry: Record<string, any>;
		try {
			entry = JSON.parse(line);
		} catch (e) {
			if (e instanceof SyntaxError) return;
			throw e;
		}
		const m = entry.message ?? {};
		const u = m.usage ?? {};
		const calls = (Array.isArray(m.content) ? m.content : []).filter((c: Record<string, any>) => c?.type === "toolCall").map((c: Record<string, any>): ToolCallEntry => ({ id: typeof c.id === "string" ? c.id : undefined, name: typeof c.name === "string" ? c.name : undefined, arguments: c.arguments }));
		const statusCode = m.diagnostics?.find((d: Record<string, any>) => d?.details?.statusCode)?.details?.statusCode;
		const retryAfterMs = m.diagnostics?.map((d: Record<string, any>) => d?.details?.retryAfterMs).find((v: unknown) => typeof v === "number");
		const ttlMin = u.cttl?.ephemeral1h ? 60 : u.cttl?.ephemeral5m ? 5 : undefined;
		onEvent({
			kind: "turn",
			ts,
			model: `${m.provider}/${m.model}`,
			tokens: u.totalTokens ?? 0,
			cost: u.cost?.total ?? 0,
			cacheWriteCost: u.cost?.cacheWrite ?? 0,
			cacheReadCost: u.cost?.cacheRead ?? 0,
			inputCost: u.cost?.input ?? 0,
			input: u.input ?? 0,
			cw: u.cacheWrite ?? 0,
			cr: u.cacheRead ?? 0,
			out: u.output ?? 0,
			stopReason: m.stopReason ?? "stop",
			errorMessage: typeof m.errorMessage === "string" ? m.errorMessage : undefined,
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
	eachLine(file, line => {
		if (line.length < 20) return;
		let o: Record<string, any>;
		try {
			o = JSON.parse(line);
		} catch (e) {
			if (e instanceof SyntaxError) return;
			throw e;
		}
		const ts = Date.parse(String(o.created_at ?? ""));
		const type = String(o.type ?? "");
		const content = String(o.content ?? "");
		if (first) {
			first = false;
			if (type === "SYSTEM_MESSAGE") {
				onEvent({ kind: "user", ts, textPrefix: content.slice(0, 60) });
				return;
			}
		}
		if (type === "USER_INPUT") {
			const req = content.match(/<USER_REQUEST>\n?([\s\S]*?)(?:\n?<\/USER_REQUEST>|$)/)?.[1] ?? content;
			onEvent({ kind: "user", ts, watch: watchOf(req), textPrefix: req.slice(0, 60) });
			return;
		}
		if (type === "SYSTEM_MESSAGE") {
			const name = /\bsender=system\b/.test(content) ? "agy:system" : /\bsender=[0-9a-f]{8}-[0-9a-f-]{27}\b/.test(content) ? "agy:subagent-msg" : "agy:system-message";
			onEvent({ kind: "custom", ts, name, injected: true });
			return;
		}
		if (type === "CHECKPOINT") {
			const inp = Number(o.input_tokens) || 0, cr = Number(o.cache_read_tokens) || 0, out = Number(o.output_tokens) || 0;
			onEvent({ kind: "compaction", ts, tokens: inp + cr + out, cr, out });
			return;
		}
		if (type === "ERROR_MESSAGE") {
			const err = String(o.error ?? "");
			onEvent({ kind: "custom", ts, name: "agy:error", injected: true });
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
				statusCode: err.match(/\b([45]\d\d)\b/)?.[1],
				calls: [],
			});
			return;
		}
		if (type === "GENERIC") {
			if (includeToolResults && (o.status === "ERROR" || o.status === "INVALID" || o.error)) {
				onEvent({ kind: "tool_result", ts, isError: true, text: String(o.error ?? content) });
			}
			return;
		}
		if (type !== "PLANNER_RESPONSE") return;
		const rawModel = typeof o.model === "string" && o.model ? o.model : "";
		const model = rawModel ? (rawModel.includes("/") ? rawModel : `agy/${rawModel}`) : (lastModel || "agy/unknown");
		if (lastModel && rawModel && model !== lastModel) onEvent({ kind: "model_change", ts, model });
		if (rawModel) lastModel = model;
		const input = Number(o.input_tokens) || 0;
		const cr = Number(o.cache_read_tokens) || 0;
		const out = Number(o.output_tokens) || 0;
		const calls = (Array.isArray(o.tool_calls) ? o.tool_calls : []).map((c: Record<string, any>): ToolCallEntry => ({ name: typeof c?.name === "string" ? c.name : undefined, arguments: c?.args }));
		const st = String(o.status ?? "").toUpperCase();
		const stopReason = st === "ERROR" || st === "FAILED" ? "error" : calls.length ? "toolUse" : "stop";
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
			errorMessage: typeof o.error === "string" ? o.error : undefined,
			calls,
			text: includeToolResults ? content : undefined,
		});
	});
}

function readClaudeEvents(file: string, onEvent: (ev: SessionEvent) => void, includeToolResults: boolean): void {
	const buffered: SessionEvent[] = [];
	const modelUsd = new Map<string, number>();
	let lastModel = "";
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
			statusCode: p.errorMessage?.match(/\b([45]\d\d)\b/)?.[1],
			calls: p.calls,
			ttlMin: p.ttlMin,
			text: includeToolResults ? p.text : undefined,
		});
	};
	eachLine(file, line => {
		if (line.length < 20) return;
		let o: Record<string, any>;
		try {
			o = JSON.parse(line);
		} catch (e) {
			if (e instanceof SyntaxError) return;
			throw e;
		}
		const type = String(o.type ?? "");
		const ts = Date.parse(String(o.timestamp ?? ""));
		if (type === "cost-state" && o.modelUsage && typeof o.modelUsage === "object") {
			for (const [m, mu] of Object.entries(o.modelUsage as Record<string, Record<string, unknown>>)) {
				if (typeof mu?.costUSD === "number" && mu.costUSD > 0) modelUsd.set(m, mu.costUSD);
			}
			return;
		}
		if (type === "assistant") {
			const m = o.message ?? {};
			const id = typeof m.id === "string" && m.id ? m.id : `anon-${buffered.length}-${ts}`;
			if (pending && pending.id !== id) flush();
			const u = m.usage ?? {};
			const content = Array.isArray(m.content) ? m.content : [];
			const calls: ToolCallEntry[] = content.filter((b: Record<string, any>) => b?.type === "tool_use").map((b: Record<string, any>) => ({ id: typeof b.id === "string" ? b.id : undefined, name: typeof b.name === "string" ? b.name : undefined, arguments: b.input }));
			const ttlMin = u.cache_creation?.ephemeral_1h_input_tokens ? 60 : u.cache_creation?.ephemeral_5m_input_tokens ? 5 : undefined;
			const errMsg = o.isApiErrorMessage ? (typeof o.error === "string" ? o.error : blockText(content)) : undefined;
			if (!pending) {
				pending = {
					id,
					ts,
					model: String(m.model ?? ""),
					input: Number(u.input_tokens) || 0,
					cw: Number(u.cache_creation_input_tokens) || 0,
					cr: Number(u.cache_read_input_tokens) || 0,
					out: Number(u.output_tokens) || 0,
					ttlMin,
					stopReason: String(m.stop_reason ?? "stop"),
					isError: Boolean(o.isApiErrorMessage),
					errorMessage: errMsg,
					calls,
					text: includeToolResults ? blockText(content) : "",
				};
			} else {
				if (!Number.isNaN(ts)) pending.ts = ts;
				if (m.model) pending.model = String(m.model);
				if (u.input_tokens !== undefined) pending.input = Number(u.input_tokens) || 0;
				if (u.cache_creation_input_tokens !== undefined) pending.cw = Number(u.cache_creation_input_tokens) || 0;
				if (u.cache_read_input_tokens !== undefined) pending.cr = Number(u.cache_read_input_tokens) || 0;
				if (u.output_tokens !== undefined) pending.out = Number(u.output_tokens) || 0;
				if (ttlMin !== undefined) pending.ttlMin = ttlMin;
				if (m.stop_reason) pending.stopReason = String(m.stop_reason);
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
			const content = o.message?.content;
			if (Array.isArray(content) && content.some((b: Record<string, any>) => b?.type === "tool_result")) {
				if (includeToolResults) {
					for (const b of content) {
						if (b?.type !== "tool_result") continue;
						buffered.push({ kind: "tool_result", ts, toolCallId: typeof b.tool_use_id === "string" ? b.tool_use_id : undefined, isError: Boolean(b.is_error), text: blockText(b.content) });
					}
				}
				return;
			}
			const txt = blockText(content);
			buffered.push({ kind: "user", ts, watch: watchOf(txt), textPrefix: txt.slice(0, 60) });
			return;
		}
		if (type === "system") {
			const sub = String(o.subtype ?? "");
			if (sub === "compact_boundary" || sub === "microcompact_boundary") {
				buffered.push({ kind: "compaction", ts });
			} else if (sub === "api_error") {
				const err = typeof o.error === "string" ? o.error : JSON.stringify(o.error ?? "");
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
					statusCode: err.match(/\b([45]\d\d)\b/)?.[1],
					calls: [],
				});
			}
		}
	});
	flush();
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
