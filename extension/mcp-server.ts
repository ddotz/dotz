// dotz's own stdio MCP server: the dotz_* tools of a session for a runtime that takes tools over MCP rather than running the
// dotz extension in its process (agy, hub/runtime/agy.ts). The tool definitions are the extension's (index.ts sessionTools),
// picked by the same environment the hub gives the agent (DOTZ_LANE / DOTZ_ORCHESTRATOR, DOTZ_DIR, DOTZ_CONV); a process with
// neither role lists no tools. Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout (MCP stdio transport), tools only.
import { homedir } from "node:os";
import { join } from "node:path";
import { sessionTools } from "./index.ts";
import { searchTools } from "./search-tools.ts";

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };
export type McpTool = {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	execute(id: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
};
type Request = { jsonrpc: "2.0"; id?: string | number; method: string; params?: Record<string, unknown> };
type Response = { jsonrpc: "2.0"; id: string | number; result?: unknown; error?: { code: number; message: string } };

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

function normalizeValue(value: unknown, schema: unknown): unknown {
	if (Array.isArray(value)) {
		const itemSchema = typeof schema === "object" && schema !== null ? (schema as JsonSchema).items : undefined;
		return itemSchema ? value.map(v => normalizeValue(v, itemSchema)) : value;
	}
	if (typeof value === "object" && value !== null) {
		return normalizeObject(value as Record<string, unknown>, schema);
	}
	return value;
}

function normalizeObject(raw: Record<string, unknown>, schema: unknown): Record<string, unknown> {
	const idx = indexFor(schema);
	if (!idx) return raw;
	const out: Record<string, unknown> = {};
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
		} else if (!Object.hasOwn(out, k)) {
			out[k] = v;
		}
	}
	return out;
}

/** Normalizes tool arguments against a JSON Schema's official keys (case-insensitive and camelCase/PascalCase to snake_case), preferring exact keys when both are present. */
export function normalizeToolArgs(raw: unknown, schema: unknown): Record<string, unknown> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	return normalizeObject(raw as Record<string, unknown>, schema);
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
export function mcpHandler(tools: McpTool[]): (message: unknown) => Promise<Response | undefined> {
	const running = new Map<string | number, AbortController>();
	const byName = new Map(tools.map(t => [t.name, t]));
	return async message => {
		if (!isRequest(message)) return undefined;
		const { id, method, params = {} } = message;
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
				return ok({ tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })) });
			case "tools/call": {
				const tool = byName.get(String(params.name));
				if (!tool) return { jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool: ${String(params.name)}` } };
				const abort = new AbortController();
				running.set(id, abort);
				try {
					return ok(await tool.execute(String(id), normalizeToolArgs(params.arguments, tool.parameters), abort.signal));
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
	if (process.env.DOTZ_AGENT_CWD) process.chdir(process.env.DOTZ_AGENT_CWD);
	const handle = mcpHandler(roleTools());
	const out = (r: Response | undefined) => r && process.stdout.write(`${JSON.stringify(r)}\n`);
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of Bun.stdin.stream()) {
		buffer += decoder.decode(chunk, { stream: true });
		let nl: number;
		while ((nl = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line) continue;
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				out({ jsonrpc: "2.0", id: 0, error: { code: -32700, message: "parse error" } });
				continue;
			}
			// Calls run side by side: a long dotz_verify must not hold a ping or a second call.
			void handle(message).then(out);
		}
	}
}

if (import.meta.main) await serve();
