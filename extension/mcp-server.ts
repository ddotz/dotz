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
import { compactWireSchema, normalizeToolArgs, validateToolArgs } from "./tool-normalize.ts";
export { compactWireSchema, normalizeToolArgs, validateToolArgs };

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

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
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
