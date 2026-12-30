// dotz's own stdio MCP server: the dotz_* tools of a session for a runtime that takes tools over MCP rather than running the
// dotz extension in its process (agy, hub/runtime/agy.ts). The tool definitions are the extension's (index.ts sessionTools),
// picked by the same environment the hub gives the agent (DOTZ_LANE / DOTZ_ORCHESTRATOR, DOTZ_DIR, DOTZ_CONV); a process with
// neither role lists no tools. Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout (MCP stdio transport), tools only.
import { homedir } from "node:os";
import { join } from "node:path";
import { netSessionBlock } from "./guard-net.ts";
import { sessionTools } from "./index.ts";
import { capMcpText, DOTZ_MCP_CAP_CHARS, DOTZ_SPACE_HTML_CAP_CHARS } from "./output-cap.ts";
import { searchTools } from "./search-tools.ts";

type ContentBlock = { type: string; text?: string; [k: string]: unknown };
type ToolResult = { content: ContentBlock[]; isError?: boolean };
export type McpTool = {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	execute(id: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
};
type Request = { jsonrpc: "2.0"; id?: string | number; method: string; params?: Record<string, unknown> };
type Response = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "dotz", version: "0.1.0" };

type JsonSchema = Record<string, unknown>;
type KeyIndex = {
	props: Record<string, JsonSchema>;
	exact: Set<string>;
	lower: Map<string, string | null>;
	folded: Map<string, string | null>;
};

const schemaIndexCache = new WeakMap<JsonSchema, KeyIndex | null>();
const foldKey = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

function putUnique(map: Map<string, string | null>, alias: string, official: string): void {
	const prev = map.get(alias);
	if (prev === undefined) map.set(alias, official);
	else if (prev !== official) map.set(alias, null);
}

function indexFor(schema: unknown): KeyIndex | null {
	if (typeof schema !== "object" || schema === null) return null;
	const obj = schema as JsonSchema;
	const cached = schemaIndexCache.get(obj);
	if (cached !== undefined) return cached;
	const rawProps = obj.properties;
	if (typeof rawProps !== "object" || rawProps === null || Array.isArray(rawProps)) {
		schemaIndexCache.set(obj, null);
		return null;
	}
	const props = rawProps as Record<string, JsonSchema>;
	const exact = new Set<string>();
	const lower = new Map<string, string | null>();
	const folded = new Map<string, string | null>();
	for (const key of Object.keys(props)) {
		exact.add(key);
		putUnique(lower, key.toLowerCase(), key);
		putUnique(folded, foldKey(key), key);
	}
	const idx: KeyIndex = { props, exact, lower, folded };
	schemaIndexCache.set(obj, idx);
	return idx;
}

const ENUM_ALIASES: Record<string, string> = {
	delete: "remove",
	remove: "delete",
	ls: "list",
	rm: "remove",
	del: "delete",
	add: "create",
	new: "create",
	show: "get",
	read: "get",
	edit: "update",
	cancel: "stop",
};

function stringEnumOf(schema: JsonSchema | null): string[] | undefined {
	if (!schema || !Array.isArray(schema.enum) || schema.enum.length === 0) return undefined;
	const vals = schema.enum.filter((v): v is string => typeof v === "string");
	return vals.length === schema.enum.length ? vals : undefined;
}

function normalizeEnum(value: string, enumVals: string[]): string {
	if (enumVals.includes(value)) return value;
	const trimmed = value.trim();
	const lower = trimmed.toLowerCase();
	const lowerMatches = enumVals.filter(v => v.toLowerCase() === lower);
	if (lowerMatches.length === 1) return lowerMatches[0]!;
	if (lowerMatches.length > 1) return value;
	const folded = foldKey(trimmed);
	const foldMatches = enumVals.filter(v => foldKey(v) === folded);
	if (foldMatches.length === 1) return foldMatches[0]!;
	if (foldMatches.length > 1) return value;
	const alias = ENUM_ALIASES[lower];
	if (!alias) return value;
	const aliasMatches = enumVals.filter(v => v.toLowerCase() === alias);
	return aliasMatches.length === 1 ? aliasMatches[0]! : value;
}

function normalizeValue(value: unknown, schema: unknown): unknown {
	const objSchema = typeof schema === "object" && schema !== null ? (schema as JsonSchema) : null;
	const schemaType = typeof objSchema?.type === "string" ? objSchema.type : undefined;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (schemaType === "array" && trimmed.startsWith("[")) {
			try {
				const parsed = JSON.parse(trimmed);
				if (Array.isArray(parsed)) return normalizeValue(parsed, schema);
			} catch {
				return value;
			}
		}
		if (schemaType === "object" && trimmed.startsWith("{")) {
			try {
				const parsed = JSON.parse(trimmed);
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
					return normalizeObject(parsed as Record<string, unknown>, schema);
				}
			} catch {
				return value;
			}
		}
		if ((schemaType === "number" || schemaType === "integer") && trimmed.length > 0) {
			const num = Number(trimmed);
			if (Number.isFinite(num) && (schemaType === "number" || Number.isInteger(num))) return num;
		}
		if (schemaType === "boolean") {
			const lower = trimmed.toLowerCase();
			if (lower === "true") return true;
			if (lower === "false") return false;
		}
		const enumVals = stringEnumOf(objSchema);
		if (enumVals) return normalizeEnum(value, enumVals);
		return value;
	}
	if (Array.isArray(value)) {
		const itemSchema = objSchema?.items;
		return itemSchema ? value.map(v => normalizeValue(v, itemSchema)) : value;
	}
	if (typeof value === "object" && value !== null) {
		return normalizeObject(value as Record<string, unknown>, schema);
	}
	return value;
}

const SEARCH_CWD_TOOLS = new Set(["dotz_search", "dotz_grep", "dotz_find"]);

const PARAM_ALIASES: Record<string, string | readonly string[]> = {
	limit: "max_results",
	maxresults: "limit",
	depth: "max_depth",
	file: "path",
	filepath: "path",
	targetfile: "path",
	dir: "path",
	directory: "path",
	cwd: "path",
	q: ["query", "pattern"],
	query: "pattern",
	searchterm: ["query", "pattern"],
	msg: "text",
	message: "text",
	cmd: "command",
	spaceid: "id",
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function compactWireSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(compactWireSchema);
	if (!isPlainObject(schema)) return schema;
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(schema)) {
		if (k === "properties" && isPlainObject(v)) {
			const props: Record<string, unknown> = {};
			for (const [pk, pv] of Object.entries(v)) props[pk] = compactWireSchema(pv);
			out[k] = props;
			continue;
		}
		if (k === "$schema") continue;
		if (k === "additionalProperties") {
			if (v === false) continue;
			if (isPlainObject(v) && Object.keys(v).length === 0) continue;
		}
		out[k] = compactWireSchema(v);
	}
	return out;
}

function normalizeObject(raw: Record<string, unknown>, schema: unknown, toolName?: string): Record<string, unknown> {
	const idx = indexFor(schema);
	if (!idx) return raw;
	const out: Record<string, unknown> = {};
	const rest: [string, unknown][] = [];
	for (const [k, v] of Object.entries(raw)) {
		if (!idx.exact.has(k)) continue;
		out[k] = normalizeValue(v, idx.props[k]);
	}
	for (const [k, v] of Object.entries(raw)) {
		if (idx.exact.has(k)) continue;
		const byLower = idx.lower.get(k.toLowerCase());
		const mapped = byLower !== undefined ? byLower : idx.folded.get(foldKey(k));
		if (mapped) {
			if (!Object.hasOwn(out, mapped) || out[mapped] === undefined) {
				out[mapped] = normalizeValue(v, idx.props[mapped]);
			}
		} else {
			rest.push([k, v]);
		}
	}
	for (const [k, v] of rest) {
		const folded = foldKey(k);
		const allowAlias: boolean = folded !== "cwd" || (toolName ? SEARCH_CWD_TOOLS.has(toolName) : !idx.exact.has("action"));
		const rawAlias: string | readonly string[] | undefined = allowAlias ? PARAM_ALIASES[folded] : undefined;
		const alias: string | undefined = typeof rawAlias === "string" ? (idx.exact.has(rawAlias) ? rawAlias : undefined) : rawAlias?.find((a: string) => idx.exact.has(a));
		if (alias) {
			if (!Object.hasOwn(out, alias) || out[alias] === undefined) {
				out[alias] = normalizeValue(v, idx.props[alias]);
			}
		} else if (!Object.hasOwn(out, k)) {
			out[k] = v;
		}
	}
	return out;
}

/** Normalizes tool arguments against a JSON Schema's official keys (case-insensitive and camelCase/PascalCase to snake_case), preferring exact keys when both are present. */
export function normalizeToolArgs(raw: unknown, schema: unknown, toolName?: string): Record<string, unknown> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	return normalizeObject(raw as Record<string, unknown>, schema, toolName);
}

function levenshtein(a: string, b: string): number {
	const m = a.length;
	const n = b.length;
	if (m === 0) return n;
	if (n === 0) return m;
	let prev = Array.from({ length: n + 1 }, (_, j) => j);
	let curr = new Array<number>(n + 1);
	for (let i = 1; i <= m; i++) {
		curr[0] = i;
		const ca = a.charCodeAt(i - 1);
		for (let j = 1; j <= n; j++) {
			const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
			curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
		}
		[prev, curr] = [curr, prev];
	}
	return prev[n]!;
}

function closestEnum(val: string, enumVals: string[]): string | undefined {
	const needle = val.trim().toLowerCase();
	let best: string | undefined;
	let bestDist = 4;
	for (const candidate of enumVals) {
		const d = levenshtein(needle, candidate.toLowerCase());
		if (d < bestDist) {
			bestDist = d;
			best = candidate;
		}
	}
	return best;
}

function actualTypeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

function checkType(value: unknown, expected: string): string | undefined {
	switch (expected) {
		case "string":
			return typeof value === "string" ? undefined : actualTypeOf(value);
		case "number":
			return typeof value === "number" && Number.isFinite(value) ? undefined : typeof value === "number" ? String(value) : actualTypeOf(value);
		case "integer":
			if (typeof value !== "number") return actualTypeOf(value);
			if (!Number.isFinite(value)) return String(value);
			return Number.isInteger(value) ? undefined : `number (${value})`;
		case "boolean":
			return typeof value === "boolean" ? undefined : actualTypeOf(value);
		case "array":
			return Array.isArray(value) ? undefined : actualTypeOf(value);
		case "object":
			return typeof value === "object" && value !== null && !Array.isArray(value) ? undefined : actualTypeOf(value);
		default:
			return undefined;
	}
}

export function validateToolArgs(args: Record<string, unknown>, schema: unknown, toolName: string): string | undefined {
	if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return undefined;
	const objSchema = schema as JsonSchema;
	const rawProps = objSchema.properties;
	const props = typeof rawProps === "object" && rawProps !== null && !Array.isArray(rawProps) ? (rawProps as Record<string, JsonSchema>) : {};
	const required = Array.isArray(objSchema.required) ? objSchema.required.filter((k): k is string => typeof k === "string") : [];

	const idx = indexFor(objSchema);
	const unknownKeys = Object.keys(args).filter(k => args[k] !== undefined && !(idx ? idx.exact.has(k) : Object.hasOwn(props, k)));
	const missing: string[] = [];
	const suggestions: string[] = [];
	for (const key of required) {
		const val = Object.hasOwn(args, key) ? args[key] : undefined;
		const enumVals = stringEnumOf(props[key] ?? null);
		const emptyEnumString = typeof val === "string" && val.trim() === "" && enumVals !== undefined;
		if (val === undefined || emptyEnumString) {
			missing.push(enumVals ? `${key} (valid: ${enumVals.join(", ")})` : key);
			if (val === undefined && unknownKeys.length > 0) {
				let bestKey: string | undefined;
				let bestDist = 4;
				const reqLower = key.toLowerCase();
				for (const u of unknownKeys) {
					const d = levenshtein(u.toLowerCase(), reqLower);
					if (d < bestDist) {
						bestDist = d;
						bestKey = u;
					}
				}
				if (bestKey) suggestions.push(`Did you mean "${key}" instead of "${bestKey}"?`);
			}
		}
	}
	if (missing.length > 0) {
		const hint = suggestions.length > 0 ? ` ${suggestions.join(" ")}` : "";
		return `Missing required argument${missing.length > 1 ? "s" : ""} for ${toolName}: ${missing.join("; ")}.${hint}`;
	}

	for (const [key, propSchema] of Object.entries(props)) {
		if (!Object.hasOwn(args, key) || args[key] === undefined) continue;
		const val = args[key];
		const expectedType = propSchema?.type;
		if (typeof expectedType === "string") {
			const bad = checkType(val, expectedType);
			if (bad !== undefined) return `Invalid ${toolName}.${key}: expected ${expectedType}, got ${bad}.`;
		} else if (Array.isArray(expectedType)) {
			const types = expectedType.filter((t): t is string => typeof t === "string");
			if (types.length > 0 && types.every(t => checkType(val, t) !== undefined)) {
				return `Invalid ${toolName}.${key}: expected ${types.join(" | ")}, got ${actualTypeOf(val)}.`;
			}
		}
		if (Array.isArray(propSchema?.enum) && !propSchema.enum.includes(val)) {
			const enumVals = propSchema.enum.filter((v): v is string => typeof v === "string");
			const best = typeof val === "string" && enumVals.length > 0 ? closestEnum(val, enumVals) : undefined;
			const hint = best ? ` Did you mean "${best}"?` : "";
			return `Invalid ${toolName}.${key}=${JSON.stringify(val)}.${hint} Valid values: ${propSchema.enum.join(", ")}.`;
		}
	}
	return undefined;
}

function capMcpResult(toolName: string, args: Record<string, unknown>, res: ToolResult): ToolResult {
	if (!Array.isArray(res?.content)) return res;
	const textBlocks = res.content.filter(b => b?.type === "text" && typeof b.text === "string");
	if (textBlocks.length === 0) return res;
	const cap = toolName === "dotz_space" && args.includeHtml === true ? DOTZ_SPACE_HTML_CAP_CHARS : DOTZ_MCP_CAP_CHARS;
	const total = textBlocks.reduce((n, b) => n + (b.text as string).length, 0);
	if (total <= cap) return res;
	const joined = textBlocks.map(b => b.text as string).join("\n");
	const capped = capMcpText(toolName, args, joined);
	const nonText = res.content.filter(b => !(b?.type === "text" && typeof b.text === "string"));
	return { ...res, content: [{ type: "text", text: capped }, ...nonText] };
}

// Management tools omitted from advertised MCP tool lists on scoped sessions to save schema tokens while keeping ch:* full capability and runtime guards intact.
const QUICK_OMIT = new Set(["dotz_lane", "dotz_merge", "dotz_watch", "dotz_schedule", "dotz_channel", "dotz_auth", "dotz_connect", "dotz_peer", "dotz_verify", "dotz_escalate", "dotz_worker"]);
const MAIL_OMIT = new Set(["dotz_lane", "dotz_merge", "dotz_watch", "dotz_schedule", "dotz_channel", "dotz_auth", "dotz_connect", "dotz_peer", "dotz_verify", "dotz_escalate", "dotz_worker"]);

/** The tools sessionTools registers for this process's role, collected from a host with no session (its hooks and messages go nowhere). */
export function roleTools(): McpTool[] {
	const tools: McpTool[] = [];
	const host = { registerTool: (t: McpTool) => void tools.push(t), on() {}, sendMessage() {}, registerCommand() {} };
	sessionTools(host);
	const conv = process.env.DOTZ_CONV;
	const omit = !process.env.DOTZ_LANE ? (conv === "quick" ? QUICK_OMIT : conv?.startsWith("mail:") ? MAIL_OMIT : undefined) : undefined;
	const scoped = omit ? tools.filter(t => !omit.has(t.name)) : tools;
	if (scoped.length > 0 && process.env.DOTZ_RUNTIME === "agy") {
		scoped.push(...searchTools(process.env.DOTZ_DIR ?? join(homedir(), ".dotz")));
	}
	return scoped;
}

const isRequest = (m: unknown): m is Request => typeof m === "object" && m !== null && typeof (m as Request).method === "string";

/** One JSON-RPC message in, its response out (undefined for a notification). `notifications/cancelled` aborts the named running call. */
export function mcpHandler(tools: McpTool[], opts?: { signal?: AbortSignal }): (message: unknown) => Promise<Response | undefined> {
	const running = new Map<string | number, AbortController>();
	const byName = new Map(tools.map(t => [t.name, t]));
	const listedTools = tools.map(t => ({ name: t.name, description: t.description, inputSchema: compactWireSchema(t.parameters) }));
	opts?.signal?.addEventListener(
		"abort",
		() => {
			for (const ctrl of running.values()) ctrl.abort();
			running.clear();
		},
		{ once: true },
	);
	return async message => {
		if (!isRequest(message)) return undefined;
		const { id, method } = message;
		const rawParams = message.params;
		const params = typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams) ? (rawParams as Record<string, unknown>) : {};
		if (id === undefined) {
			if (method === "notifications/cancelled") running.get(params.requestId as string | number)?.abort();
			return undefined;
		}
		const ok = (result: unknown): Response => ({ jsonrpc: "2.0", id, result });
		switch (method) {
			case "initialize": {
				const asked = String(params.protocolVersion ?? "");
				return ok({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: SERVER_INFO });
			}
			case "ping":
				return ok({});
			case "tools/list":
				return ok({ tools: listedTools });
			case "tools/call": {
				if (typeof params.name !== "string" || !params.name.trim()) {
					return { jsonrpc: "2.0", id, error: { code: -32602, message: "missing or invalid tool name" } };
				}
				const tool = byName.get(params.name);
				if (!tool) return { jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool: ${params.name}` } };
				const normalized = normalizeToolArgs(params.arguments, tool.parameters, tool.name);
				const netBlock = netSessionBlock(tool.name, normalized);
				if (netBlock) {
					return ok({ content: [{ type: "text", text: netBlock }], isError: true });
				}
				const validationError = validateToolArgs(normalized, tool.parameters, tool.name);
				if (validationError) {
					return ok({ content: [{ type: "text", text: validationError }], isError: true });
				}
				const abort = new AbortController();
				if (opts?.signal?.aborted) abort.abort();
				running.set(id, abort);
				try {
					const res = await tool.execute(String(id), normalized, abort.signal);
					return ok(capMcpResult(tool.name, normalized, res));
				} catch (e) {
					return ok({ content: [{ type: "text", text: `${tool.name} failed: ${(e as Error).message}` }], isError: true });
				} finally {
					running.delete(id);
				}
			}
			default:
				return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
		}
	};
}

async function serve(): Promise<void> {
	// Tools that act on "this folder" (dotz_escalate's cwd) read process.cwd(); the runtime starts MCP servers in a folder of its own choosing.
	if (process.env.DOTZ_AGENT_CWD) {
		try {
			process.chdir(process.env.DOTZ_AGENT_CWD);
		} catch (err) {
			process.stderr.write(`dotz mcp-server: failed to chdir to ${process.env.DOTZ_AGENT_CWD}: ${err instanceof Error ? err.message : String(err)}\n`);
		}
	}
	const eofAbort = new AbortController();
	const handle = mcpHandler(roleTools(), { signal: eofAbort.signal });
	const out = (r: Response | undefined) => r && process.stdout.write(`${JSON.stringify(r)}\n`);
	const inFlight = new Set<Promise<void>>();
	const dispatch = (line: string) => {
		if (!line) return;
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
			return;
		}
		const reqId = isPlainObject(message) && (typeof message.id === "string" || typeof message.id === "number") ? message.id : undefined;
		const task: Promise<void> = handle(message)
			.then(r => { out(r); })
			.catch(err => {
				if (reqId !== undefined) {
					out({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
				} else {
					process.stderr.write(`dotz mcp-server: unhandled error: ${err instanceof Error ? err.message : String(err)}\n`);
				}
			})
			.finally(() => {
				inFlight.delete(task);
			});
		inFlight.add(task);
	};
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of Bun.stdin.stream()) {
		buffer += decoder.decode(chunk, { stream: true });
		let nl: number;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			dispatch(line);
		}
	}
	buffer += decoder.decode();
	const tail = buffer.trim();
	if (tail) dispatch(tail);
	eofAbort.abort();
	await Promise.allSettled(inFlight);
}

if (import.meta.main) await serve();
