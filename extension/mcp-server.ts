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

/** The tools sessionTools registers for this process's role, collected from a host with no session (its hooks and messages go nowhere). */
export function roleTools(): McpTool[] {
	const tools: McpTool[] = [];
	const host = { registerTool: (t: McpTool) => void tools.push(t), on() {}, sendMessage() {}, registerCommand() {} };
	sessionTools(host);
	if (tools.length > 0 && process.env.DOTZ_RUNTIME === "agy") {
		tools.push(...searchTools(process.env.DOTZ_DIR ?? join(homedir(), ".dotz")));
	}
	return tools;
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
					return ok(await tool.execute(String(id), (params.arguments ?? {}) as Record<string, unknown>, abort.signal));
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
