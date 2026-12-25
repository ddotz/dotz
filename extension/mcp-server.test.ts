// dotz's MCP server: the role picks the tool set (the same definitions the extension registers), and the JSON-RPC handler
// answers initialize, tools/list and tools/call, turns a throwing tool into an error result and aborts a cancelled call.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callSignal, HUB_CALL_TIMEOUT_MS } from "./index.ts";
import { mcpHandler, normalizeToolArgs, roleTools, type McpTool } from "./mcp-server.ts";

const ROLE_ENV = ["DOTZ_LANE", "DOTZ_ORCHESTRATOR", "DOTZ_CONV", "DOTZ_RUNTIME", "DOTZ_DIR"];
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
	expect(roleTools().map(t => t.name).sort()).toEqual(["dotz_auth", "dotz_escalate", "dotz_main", "dotz_merge", "dotz_network", "dotz_recall", "dotz_space", "dotz_verify", "dotz_worker"]);
	asRole({ DOTZ_ORCHESTRATOR: "1" });
	const main = roleTools().map(t => t.name);
	expect(main).toEqual(expect.arrayContaining(["dotz_send", "dotz_lane", "dotz_watch", "dotz_schedule", "dotz_conv"]));
	expect(main).not.toContain("dotz_main");
	asRole({ DOTZ_LANE: "fk", DOTZ_RUNTIME: "agy" });
	expect(roleTools().map(t => t.name).sort()).toEqual(["dotz_auth", "dotz_escalate", "dotz_find", "dotz_main", "dotz_merge", "dotz_network", "dotz_recall", "dotz_search", "dotz_space", "dotz_verify", "dotz_worker"]);
	asRole({ DOTZ_ORCHESTRATOR: "1", DOTZ_RUNTIME: "agy" });
	expect(roleTools().map(t => t.name)).toEqual(expect.arrayContaining(["dotz_search", "dotz_find"]));
	asRole({ DOTZ_ORCHESTRATOR: "1", DOTZ_RUNTIME: "claude" });
	expect(roleTools().map(t => t.name)).not.toContain("dotz_search");
	asRole({});
	expect(roleTools()).toEqual([]);
});

test("quick-chat and mail sessions omit refused management tools from MCP tools/list while main, other conversations, and lanes stay intact", async () => {
	const OMITTED = ["dotz_lane", "dotz_merge", "dotz_watch", "dotz_schedule", "dotz_channel", "dotz_auth", "dotz_connect", "dotz_peer", "dotz_verify", "dotz_escalate"];
	const peerDir = mkdtempSync(join(tmpdir(), "dotz-mcp-peers-"));
	writeFileSync(join(peerDir, "config.json"), JSON.stringify({ web: { peers: ["https://peer.example"] } }));
	try {
		asRole({ DOTZ_DIR: peerDir, DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: "quick", DOTZ_RUNTIME: "agy" });
		const quickTools = roleTools();
		const quickNames = quickTools.map(t => t.name);
		for (const name of OMITTED) expect(quickNames).not.toContain(name);
		expect(quickNames).toEqual(expect.arrayContaining(["dotz_send", "dotz_conv", "dotz_recall", "dotz_search", "dotz_find"]));
		const handle = mcpHandler(quickTools);
		const listed = ((await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }))?.result as { tools: { name: string }[] }).tools.map(t => t.name);
		for (const name of OMITTED) expect(listed).not.toContain(name);

		asRole({ DOTZ_DIR: peerDir, DOTZ_ORCHESTRATOR: "1", DOTZ_RUNTIME: "agy" });
		expect(roleTools().map(t => t.name)).toEqual(expect.arrayContaining(OMITTED));

		asRole({ DOTZ_DIR: peerDir, DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: "ch:123", DOTZ_RUNTIME: "agy" });
		expect(roleTools().map(t => t.name)).toEqual(expect.arrayContaining(OMITTED));

		asRole({ DOTZ_DIR: peerDir, DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: "mail:acme-1", DOTZ_RUNTIME: "agy" });
		const mailNames = roleTools().map(t => t.name);
		for (const name of OMITTED) expect(mailNames).not.toContain(name);
		expect(mailNames).toEqual(expect.arrayContaining(["dotz_send", "dotz_conv", "dotz_recall", "dotz_search", "dotz_find"]));

		asRole({ DOTZ_DIR: peerDir, DOTZ_LANE: "fk", DOTZ_CONV: "quick", DOTZ_RUNTIME: "agy" });
		expect(roleTools().map(t => t.name)).toEqual(expect.arrayContaining(["dotz_merge", "dotz_auth"]));
	} finally {
		rmSync(peerDir, { recursive: true, force: true });
	}
});

test("callSignal applies default 30s timeout and combines with caller AbortSignal", async () => {
	expect(HUB_CALL_TIMEOUT_MS).toBe(30_000);
	const timed = callSignal(undefined, 20);
	expect(timed.aborted).toBe(false);
	await new Promise<void>(resolve => timed.addEventListener("abort", () => resolve(), { once: true }));
	expect(timed.aborted).toBe(true);

	const caller = new AbortController();
	const combined = callSignal(caller.signal, 30_000);
	expect(combined.aborted).toBe(false);
	caller.abort(new Error("caller-cancelled"));
	expect(combined.aborted).toBe(true);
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

test("mcpHandler normalizes tool arguments case-insensitively and maps PascalCase/camelCase to schema keys", async () => {
	let received: Record<string, unknown> | undefined;
	const tools: McpTool[] = [
		{
			name: "sample",
			description: "d",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string" },
					max_results: { type: "integer" },
					files_only: { type: "boolean" },
					logins: {
						type: "array",
						items: {
							type: "object",
							properties: {
								session_url: { type: "string" },
								login_url: { type: "string" },
							},
						},
					},
					retry: { type: "object", additionalProperties: { type: "array", items: { type: "number" } } },
				},
			},
			execute: async (_id, p) => {
				received = p;
				return { content: [{ type: "text", text: "ok" }] };
			},
		},
	];
	const handle = mcpHandler(tools);

	await handle({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: {
			name: "sample",
			arguments: {
				Action: "list",
				MaxResults: 25,
				filesOnly: true,
				Logins: [{ SessionUrl: "https://a.example", LoginURL: "https://b.example" }],
				Retry: { CustomKind: [1, 5] },
			},
		},
	});
	expect(received).toEqual({
		action: "list",
		max_results: 25,
		files_only: true,
		logins: [{ session_url: "https://a.example", login_url: "https://b.example" }],
		retry: { CustomKind: [1, 5] },
	});

	await handle({
		jsonrpc: "2.0",
		id: 2,
		method: "tools/call",
		params: { name: "sample", arguments: { Action: "wrong", action: "right", FilesOnly: true, files_only: false, MaxResults: 99, max_results: 0 } },
	});
	expect(received).toEqual({ action: "right", files_only: false, max_results: 0 });

	await handle({
		jsonrpc: "2.0",
		id: 3,
		method: "tools/call",
		params: { name: "sample", arguments: { action: "first", Action: "second" } },
	});
	expect(received).toEqual({ action: "first" });

	expect(normalizeToolArgs(undefined, undefined)).toEqual({});
	expect(normalizeToolArgs(["not", "object"], { type: "object", properties: { action: { type: "string" } } })).toEqual({});
	expect(normalizeToolArgs({ FOO_BAR: 1, FOOBAR: 2 }, { type: "object", properties: { foo_bar: { type: "number" }, fooBar: { type: "number" } } })).toEqual({ foo_bar: 1, fooBar: 2 });
});

test("mcpHandler applies argument normalization consistently across real dotz MCP tools", async () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-mcp-norm-"));
	try {
		mkdirSync(join(dir, "sub"), { recursive: true });
		writeFileSync(join(dir, "sub", "hello.ts"), "export const GREET = 'hi';\n");
		asRole({ DOTZ_ORCHESTRATOR: "1", DOTZ_RUNTIME: "agy" });
		const handle = mcpHandler(roleTools());

		const searchRes = await handle({
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: { name: "dotz_search", arguments: { Pattern: "GREET", Path: dir, FilesOnly: true, MaxResults: 5 } },
		});
		expect((searchRes?.result as { isError?: boolean; content: { text: string }[] }).isError).toBeUndefined();
		expect((searchRes?.result as { content: { text: string }[] }).content[0]!.text).toBe("sub/hello.ts");

		const findRes = await handle({
			jsonrpc: "2.0",
			id: 11,
			method: "tools/call",
			params: { name: "dotz_find", arguments: { Path: dir, MaxDepth: 1, Type: "dir" } },
		});
		expect((findRes?.result as { isError?: boolean; content: { text: string }[] }).isError).toBeUndefined();
		expect((findRes?.result as { content: { text: string }[] }).content[0]!.text).toBe("sub/");

		const mergeRes = await handle({
			jsonrpc: "2.0",
			id: 12,
			method: "tools/call",
			params: { name: "dotz_merge", arguments: { Action: "review", Cwd: dir } },
		});
		expect((mergeRes?.result as { content: { text: string }[] }).content[0]!.text).toBe("MERGE_REFUSED action=review needs verdict");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
