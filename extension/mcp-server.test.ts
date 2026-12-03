// dotz's MCP server: the role picks the tool set (the same definitions the extension registers), and the JSON-RPC handler
// answers initialize, tools/list and tools/call, turns a throwing tool into an error result and aborts a cancelled call.
import { afterEach, expect, test } from "bun:test";
import { mcpHandler, roleTools, type McpTool } from "./mcp-server.ts";

const ROLE_ENV = ["DOTZ_LANE", "DOTZ_ORCHESTRATOR", "DOTZ_CONV", "DOTZ_RUNTIME"];
const saved = Object.fromEntries(ROLE_ENV.map(k => [k, process.env[k]]));
afterEach(() => {
	for (const k of ROLE_ENV) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
});
const asRole = (env: Record<string, string>) => {
	for (const k of ROLE_ENV) delete process.env[k];
	Object.assign(process.env, env);
};

test("a lane gets the lane tools, the orchestrator its own, any other process none", () => {
	asRole({ DOTZ_LANE: "fk" });
	expect(roleTools().map(t => t.name).sort()).toEqual(["dotz_auth", "dotz_escalate", "dotz_main", "dotz_merge", "dotz_recall", "dotz_verify"]);
	asRole({ DOTZ_ORCHESTRATOR: "1" });
	const main = roleTools().map(t => t.name);
	expect(main).toEqual(expect.arrayContaining(["dotz_send", "dotz_lane", "dotz_watch", "dotz_schedule", "dotz_conv"]));
	expect(main).not.toContain("dotz_main");
	asRole({ DOTZ_LANE: "fk", DOTZ_RUNTIME: "agy" });
	expect(roleTools().map(t => t.name).sort()).toEqual(["dotz_auth", "dotz_escalate", "dotz_find", "dotz_main", "dotz_merge", "dotz_recall", "dotz_search", "dotz_verify"]);
	asRole({ DOTZ_ORCHESTRATOR: "1", DOTZ_RUNTIME: "agy" });
	expect(roleTools().map(t => t.name)).toEqual(expect.arrayContaining(["dotz_search", "dotz_find"]));
	asRole({ DOTZ_ORCHESTRATOR: "1", DOTZ_RUNTIME: "claude" });
	expect(roleTools().map(t => t.name)).not.toContain("dotz_search");
	asRole({});
	expect(roleTools()).toEqual([]);
});

test("the handler speaks MCP for initialize, tools/list and tools/call", async () => {
	const { promise: started, resolve: onStart } = Promise.withResolvers<void>();
	const tools: McpTool[] = [
		{ name: "ok", description: "d", parameters: { type: "object" }, execute: async (_id, p) => ({ content: [{ type: "text", text: `got ${p.x}` }] }) },
		{ name: "boom", description: "d", parameters: { type: "object" }, execute: async () => { throw new Error("nope"); } },
		{
			name: "slow",
			description: "d",
			parameters: { type: "object" },
			execute: (_id, _p, signal) =>
				new Promise(resolve => {
					onStart();
					signal?.addEventListener("abort", () => resolve({ content: [{ type: "text", text: "aborted" }] }));
				}),
		},
	];
	const handle = mcpHandler(tools);
	expect((await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }))?.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
	expect((await handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }))?.result).toMatchObject({ protocolVersion: "2025-06-18" });
	expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
	expect((await handle({ jsonrpc: "2.0", id: 3, method: "tools/list" }))?.result).toEqual({ tools: tools.map(t => ({ name: t.name, description: "d", inputSchema: { type: "object" } })) });
	expect((await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ok", arguments: { x: 7 } } }))?.result).toEqual({ content: [{ type: "text", text: "got 7" }] });
	expect((await handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "boom" } }))?.result).toEqual({ content: [{ type: "text", text: "boom failed: nope" }], isError: true });
	expect((await handle({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nope" } }))?.error?.code).toBe(-32602);
	expect((await handle({ jsonrpc: "2.0", id: 7, method: "resources/list" }))?.error?.code).toBe(-32601);
	const slow = handle({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "slow" } });
	await started;
	await handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 8 } });
	expect((await slow)?.result).toEqual({ content: [{ type: "text", text: "aborted" }] });
});
