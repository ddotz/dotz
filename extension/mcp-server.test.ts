// dotz's MCP server: the role picks the tool set (the same definitions the extension registers), and the JSON-RPC handler
// answers initialize, tools/list and tools/call, turns a throwing tool into an error result and aborts a cancelled call.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callSignal, HUB_CALL_TIMEOUT_MS } from "./index.ts";
import { compactWireSchema, mcpHandler, normalizeToolArgs, roleTools, validateToolArgs, type McpTool } from "./mcp-server.ts";
import { jsonZod, params } from "./schema.ts";
import { DOTZ_MCP_CAP_CHARS, DOTZ_SPACE_HTML_CAP_CHARS } from "./output-cap.ts";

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
	expect(roleTools().map(t => t.name).sort()).toEqual(["dotz_auth", "dotz_escalate", "dotz_main", "dotz_merge", "dotz_network", "dotz_order", "dotz_recall", "dotz_space", "dotz_verify", "dotz_worker"]);
	asRole({ DOTZ_ORCHESTRATOR: "1" });
	const main = roleTools().map(t => t.name);
	expect(main).toEqual(expect.arrayContaining(["dotz_send", "dotz_lane", "dotz_watch", "dotz_schedule", "dotz_conv"]));
	expect(main).not.toContain("dotz_main");
	asRole({ DOTZ_LANE: "fk", DOTZ_RUNTIME: "agy" });
	expect(roleTools().map(t => t.name).sort()).toEqual(["dotz_auth", "dotz_escalate", "dotz_find", "dotz_main", "dotz_merge", "dotz_network", "dotz_order", "dotz_recall", "dotz_search", "dotz_space", "dotz_verify", "dotz_worker"]);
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

test("normalizeToolArgs coerces stringified objects/arrays, numbers, booleans, and enums conservatively", () => {
	const schema = {
		type: "object",
		properties: {
			action: { type: "string", enum: ["list", "get", "create", "smart_create", "update", "delete"] },
			verdict: { type: "string", enum: ["CLEAR", "BLOCK"] },
			count: { type: "integer" },
			ratio: { type: "number" },
			enabled: { type: "boolean" },
			dry_run: { type: "boolean" },
			meta: {
				type: "object",
				properties: {
					session_url: { type: "string" },
					retries: { type: "integer" },
				},
			},
			tags: { type: "array", items: { type: "string", enum: ["alpha", "beta"] } },
			nums: { type: "array", items: { type: "number" } },
		},
	};

	expect(
		normalizeToolArgs(
			{
				Action: "smart-create",
				verdict: " clear ",
				count: "20",
				ratio: " -3.5 ",
				enabled: " TRUE ",
				dryRun: "false",
				meta: '{"SessionUrl":"https://a.example","Retries":"3"}',
				tags: '["ALPHA", "Beta"]',
				nums: '["1", "2.5"]',
			},
			schema,
		),
	).toEqual({
		action: "smart_create",
		verdict: "CLEAR",
		count: 20,
		ratio: -3.5,
		enabled: true,
		dry_run: false,
		meta: { session_url: "https://a.example", retries: 3 },
		tags: ["alpha", "beta"],
		nums: [1, 2.5],
	});

	expect(normalizeToolArgs({ count: "3.5", ratio: "   ", enabled: "yes", meta: "[1,2]", tags: '{"a":1}' }, schema)).toEqual({
		count: "3.5",
		ratio: "   ",
		enabled: "yes",
		meta: "[1,2]",
		tags: '{"a":1}',
	});
	expect(normalizeToolArgs({ meta: "{bad json", tags: "[bad" }, schema)).toEqual({ meta: "{bad json", tags: "[bad" });

	expect(normalizeToolArgs({ action: "ls" }, schema).action).toBe("list");
	expect(normalizeToolArgs({ action: "show" }, schema).action).toBe("get");
	expect(normalizeToolArgs({ action: "read" }, schema).action).toBe("get");
	expect(normalizeToolArgs({ action: "add" }, schema).action).toBe("create");
	expect(normalizeToolArgs({ action: "new" }, schema).action).toBe("create");
	expect(normalizeToolArgs({ action: "edit" }, schema).action).toBe("update");
	expect(normalizeToolArgs({ action: "remove" }, schema).action).toBe("delete");
	expect(normalizeToolArgs({ action: "del" }, schema).action).toBe("delete");

	const watchSchema = { type: "object", properties: { action: { type: "string", enum: ["add", "list", "remove", "stop"] } } };
	expect(normalizeToolArgs({ action: "delete" }, watchSchema).action).toBe("remove");
	expect(normalizeToolArgs({ action: "rm" }, watchSchema).action).toBe("remove");
	expect(normalizeToolArgs({ action: "cancel" }, watchSchema).action).toBe("stop");
	expect(normalizeToolArgs({ action: "add" }, watchSchema).action).toBe("add");

	const keepRawSchema = { type: "object", properties: { action: { type: "string", enum: ["add", "create", "cancel", "stop", "read", "get"] } } };
	expect(normalizeToolArgs({ action: "add" }, keepRawSchema).action).toBe("add");
	expect(normalizeToolArgs({ action: "cancel" }, keepRawSchema).action).toBe("cancel");
	expect(normalizeToolArgs({ action: "read" }, keepRawSchema).action).toBe("read");
});

test("validateToolArgs and mcpHandler reject typos, missing required args, and type mismatches before execute runs", async () => {
	let calls = 0;
	const schema = {
		type: "object",
		required: ["action", "target"],
		properties: {
			action: { type: "string", enum: ["start", "stop", "list"] },
			target: { type: "string" },
			limit: { type: "integer" },
			flag: { type: "boolean" },
			items: { type: "array", items: { type: "string" } },
			config: { type: "object" },
		},
	};
	const tool: McpTool = {
		name: "demo_tool",
		description: "d",
		parameters: schema,
		execute: async (_id, p) => {
			calls += 1;
			return { content: [{ type: "text", text: `ran:${String(p.action)}` }] };
		},
	};
	const handle = mcpHandler([tool]);

	const typoRes = await handle({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "demo_tool", arguments: { action: "status", target: "main" } },
	});
	expect(calls).toBe(0);
	const typoResult = typoRes?.result as { isError?: boolean; content: { text: string }[] };
	expect(typoResult.isError).toBe(true);
	expect(typoResult.content[0]!.text).toContain('Invalid demo_tool.action="status"');
	expect(typoResult.content[0]!.text).toContain('Did you mean "start"?');
	expect(typoResult.content[0]!.text).toContain("Valid values: start, stop, list.");

	const farRes = await handle({
		jsonrpc: "2.0",
		id: 2,
		method: "tools/call",
		params: { name: "demo_tool", arguments: { action: "zzzzzzzz", target: "main" } },
	});
	expect(calls).toBe(0);
	const farText = (farRes?.result as { content: { text: string }[] }).content[0]!.text;
	expect(farText).not.toContain("Did you mean");
	expect(farText).toContain("Valid values: start, stop, list.");

	const missingRes = await handle({
		jsonrpc: "2.0",
		id: 3,
		method: "tools/call",
		params: { name: "demo_tool", arguments: {} },
	});
	expect(calls).toBe(0);
	const missingResult = missingRes?.result as { isError?: boolean; content: { text: string }[] };
	expect(missingResult.isError).toBe(true);
	expect(missingResult.content[0]!.text).toContain("Missing required arguments for demo_tool");
	expect(missingResult.content[0]!.text).toContain("action (valid: start, stop, list)");
	expect(missingResult.content[0]!.text).toContain("target");

	expect(validateToolArgs({ action: "", target: "main" }, schema, "demo_tool")).toContain("Missing required argument");
	expect(validateToolArgs({ action: "start", target: { bad: 1 } }, schema, "demo_tool")).toContain("expected string, got object");
	expect(validateToolArgs({ action: "start", target: "main", limit: 3.5 }, schema, "demo_tool")).toContain("expected integer, got number (3.5)");
	expect(validateToolArgs({ action: "start", target: "main", flag: "yes" }, schema, "demo_tool")).toContain("expected boolean, got string");
	expect(validateToolArgs({ action: "start", target: "main", items: "{}" }, schema, "demo_tool")).toContain("expected array, got string");
	expect(validateToolArgs({ action: "start", target: "main", config: [1] }, schema, "demo_tool")).toContain("expected object, got array");
	expect(validateToolArgs({ action: "start", target: "main", extra_legacy: 123 }, schema, "demo_tool")).toBeUndefined();

	expect((await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: {} }))?.error?.code).toBe(-32602);
	expect((await handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: 42 } }))?.error?.code).toBe(-32602);
	expect((await handle({ jsonrpc: "2.0", id: 6, method: "tools/call", params: null as unknown as Record<string, unknown> }))?.error?.code).toBe(-32602);

	const validRes = await handle({
		jsonrpc: "2.0",
		id: 7,
		method: "tools/call",
		params: { name: "demo_tool", arguments: { action: "cancel", target: "main", limit: "5", flag: "true" } },
	});
	expect(calls).toBe(1);
	expect(validRes?.result).toEqual({ content: [{ type: "text", text: "ran:stop" }] });
});

test("mcpHandler applies universal output capping with spill files and 64K dotz_space includeHtml allowance", async () => {
	const bigLines = Array.from({ length: 400 }, (_, i) => `row-${String(i).padStart(4, "0")} ${"a".repeat(80)}`).join("\n");
	const html40k = `<html>${"x".repeat(40_000)}</html>`;
	const html80k = `<html>${"y".repeat(80_000)}</html>`;
	const img = { type: "image", data: "base64", mimeType: "image/png" };
	const tools: McpTool[] = [
		{
			name: "dotz_recall",
			description: "d",
			parameters: { type: "object", properties: { multi: { type: "boolean" } } },
			execute: async (_id, p) =>
				p.multi
					? { content: [{ type: "text", text: "a".repeat(10_000) }, { type: "text", text: "b".repeat(10_000) }, img], isError: true }
					: { content: [{ type: "text", text: bigLines }] },
		},
		{
			name: "dotz_space",
			description: "d",
			parameters: { type: "object", properties: { includeHtml: { type: "boolean" }, huge: { type: "boolean" } } },
			execute: async (_id, p) => ({ content: [{ type: "text", text: p.huge ? html80k : html40k }] }),
		},
	];
	const handle = mcpHandler(tools);

	const recallRes = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "dotz_recall", arguments: {} } }))?.result as {
		content: { type: string; text?: string }[];
	};
	const recallText = recallRes.content[0]!.text!;
	expect(recallText.length).toBeLessThan(DOTZ_MCP_CAP_CHARS + 400);
	expect(recallText).toContain("omitted; full output:");
	const spillPath = /full output: (\S+)/.exec(recallText)?.[1];
	expect(spillPath && existsSync(spillPath)).toBe(true);
	expect(readFileSync(spillPath!, "utf8")).toBe(bigLines);

	const multiRes = (await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "dotz_recall", arguments: { multi: "true" } } }))?.result as {
		isError?: boolean;
		content: { type: string; text?: string }[];
	};
	expect(multiRes.isError).toBe(true);
	expect(multiRes.content).toHaveLength(2);
	expect(multiRes.content[0]!.text!.length).toBeLessThan(DOTZ_MCP_CAP_CHARS + 400);
	expect(multiRes.content[1]).toEqual(img);

	const space40k = (await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dotz_space", arguments: { includeHtml: "true" } } }))?.result as {
		content: { text: string }[];
	};
	expect(space40k.content[0]!.text).toBe(html40k);

	const space40kNoHtml = (await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "dotz_space", arguments: { includeHtml: false } } }))?.result as {
		content: { text: string }[];
	};
	expect(space40kNoHtml.content[0]!.text.length).toBeLessThan(DOTZ_MCP_CAP_CHARS + 400);

	const space80k = (await handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "dotz_space", arguments: { includeHtml: true, huge: true } } }))?.result as {
		content: { text: string }[];
	};
	expect(space80k.content[0]!.text.length).toBeGreaterThan(DOTZ_MCP_CAP_CHARS);
	expect(space80k.content[0]!.text.length).toBeLessThan(DOTZ_SPACE_HTML_CAP_CHARS + 400);
	const spaceSpill = /full output: (\S+)/.exec(space80k.content[0]!.text)?.[1];
	expect(spaceSpill && readFileSync(spaceSpill, "utf8")).toBe(html80k);
});

test("compactWireSchema and jsonZod.record strip empty/false additionalProperties on tools/list while keeping non-empty schemas intact", async () => {
	expect(compactWireSchema({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { a: { type: "string" } } })).toEqual({
		type: "object",
		properties: { a: { type: "string" } },
	});
	const emptyRec = params(jsonZod.record(jsonZod.string(), { json: {}, isOptional: false, optional: () => ({} as never), min: () => ({} as never), max: () => ({} as never) }));
	expect(emptyRec).toEqual({ type: "object" });
	const typedRec = params(jsonZod.record(jsonZod.string(), jsonZod.string()));
	expect(typedRec).toEqual({ type: "object", additionalProperties: { type: "string" } });

	const rawSchema = {
		type: "object",
		additionalProperties: false,
		required: ["name"],
		properties: {
			name: { type: "string", description: "item name" },
			count: { type: "integer", minimum: 1, maximum: 10 },
			kind: { type: "string", enum: ["a", "b"] },
			meta: { type: "object", additionalProperties: {} },
			labels: { type: "object", additionalProperties: { type: "string" } },
			items: {
				type: "array",
				items: {
					type: "object",
					additionalProperties: false,
					properties: { id: { type: "string" } },
				},
			},
		},
	};
	const compacted = compactWireSchema(rawSchema);
	expect(compacted).toEqual({
		type: "object",
		required: ["name"],
		properties: {
			name: { type: "string", description: "item name" },
			count: { type: "integer", minimum: 1, maximum: 10 },
			kind: { type: "string", enum: ["a", "b"] },
			meta: { type: "object" },
			labels: { type: "object", additionalProperties: { type: "string" } },
			items: {
				type: "array",
				items: {
					type: "object",
					properties: { id: { type: "string" } },
				},
			},
		},
	});
	expect(rawSchema.additionalProperties).toBe(false);
	expect(rawSchema.properties.meta.additionalProperties).toEqual({});

	const tool: McpTool = {
		name: "wire_test",
		description: "d",
		parameters: rawSchema,
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	};
	const handle = mcpHandler([tool]);
	const list1 = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }))?.result as { tools: { inputSchema: unknown }[] };
	const list2 = (await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }))?.result as { tools: { inputSchema: unknown }[] };
	expect(list1.tools[0]!.inputSchema).toEqual(compacted);
	expect(list1.tools).toBe(list2.tools);
	expect(tool.parameters.additionalProperties).toBe(false);
});

test("normalizeToolArgs applies schema-guarded parameter synonyms without overwriting explicit official keys", () => {
	const searchSchema = {
		type: "object",
		properties: {
			pattern: { type: "string" },
			path: { type: "string" },
			max_depth: { type: "integer" },
			max_results: { type: "integer" },
		},
	};
	expect(normalizeToolArgs({ limit: "25", depth: "2", file_path: "/tmp/a.ts" }, searchSchema)).toEqual({
		max_results: 25,
		max_depth: 2,
		path: "/tmp/a.ts",
	});
	expect(normalizeToolArgs({ file: "/a" }, searchSchema)).toEqual({ path: "/a" });
	expect(normalizeToolArgs({ target_file: "/b" }, searchSchema)).toEqual({ path: "/b" });
	expect(normalizeToolArgs({ dir: "/c" }, searchSchema)).toEqual({ path: "/c" });
	expect(normalizeToolArgs({ directory: "/d" }, searchSchema)).toEqual({ path: "/d" });
	expect(normalizeToolArgs({ cwd: "/e" }, searchSchema)).toEqual({ path: "/e" });

	expect(normalizeToolArgs({ limit: 99, max_results: 10 }, searchSchema)).toEqual({ max_results: 10 });
	expect(normalizeToolArgs({ max_results: 0, limit: 99 }, searchSchema)).toEqual({ max_results: 0 });
	expect(normalizeToolArgs({ limit: 99, MaxResults: 15 }, searchSchema)).toEqual({ max_results: 15 });
	expect(normalizeToolArgs({ file_path: "/ignored", path: "/kept" }, searchSchema)).toEqual({ path: "/kept" });

	const querySchema = {
		type: "object",
		properties: {
			query: { type: "string" },
			limit: { type: "integer" },
			text: { type: "string" },
			command: { type: "string" },
			id: { type: "string" },
		},
	};
	expect(normalizeToolArgs({ q: "hello", max_results: "7", msg: "hi", cmd: "ls", space_id: "sp-1" }, querySchema)).toEqual({
		query: "hello",
		limit: 7,
		text: "hi",
		command: "ls",
		id: "sp-1",
	});
	expect(normalizeToolArgs({ message: "yo" }, querySchema)).toEqual({ text: "yo" });
	expect(normalizeToolArgs({ q: "ignored", query: "kept" }, querySchema)).toEqual({ query: "kept" });

	const unrelatedSchema = { type: "object", properties: { name: { type: "string" } } };
	expect(normalizeToolArgs({ limit: 5, q: "x", file_path: "/a" }, unrelatedSchema)).toEqual({ limit: 5, q: "x", file_path: "/a" });
});

test("validateToolArgs suggests close required-key typos when required args are missing", async () => {
	const schema = {
		type: "object",
		required: ["pattern"],
		properties: {
			pattern: { type: "string" },
			path: { type: "string" },
		},
	};
	const err = validateToolArgs({ patern: "GREET" }, schema, "dotz_search");
	expect(err).toContain("Missing required argument for dotz_search: pattern.");
	expect(err).toContain('Did you mean "pattern" instead of "patern"?');

	const farErr = validateToolArgs({ zzzzzzzz: "GREET" }, schema, "dotz_search");
	expect(farErr).toContain("Missing required argument for dotz_search: pattern.");
	expect(farErr).not.toContain("Did you mean");

	const handle = mcpHandler([
		{
			name: "dotz_search",
			description: "d",
			parameters: schema,
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		},
	]);
	const res = await handle({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "dotz_search", arguments: { patern: "GREET" } },
	});
	const result = res?.result as { isError?: boolean; content: { text: string }[] };
	expect(result.isError).toBe(true);
	expect(result.content[0]!.text).toContain('Did you mean "pattern" instead of "patern"?');
});

test("mcpHandler enforces DOTZ_NET_SESSION=1 isolation, preserves cwd on dotz_space, and aborts running calls on signal", async () => {
	const savedNet = process.env.DOTZ_NET_SESSION;
	const savedThread = process.env.DOTZ_NET_THREAD;
	const savedSpaces = process.env.DOTZ_NET_SHARED_SPACES;
	try {
		let receivedSpaceArgs: Record<string, unknown> | undefined;
		let abortedFlag = false;
		const { promise: slowStarted, resolve: onSlowStart } = Promise.withResolvers<void>();
		const tools: McpTool[] = [
			{
				name: "dotz_space",
				description: "d",
				parameters: { type: "object", properties: { action: { type: "string" }, id: { type: "string" }, path: { type: "string" } } },
				execute: async (_id, p) => {
					receivedSpaceArgs = p;
					return { content: [{ type: "text", text: "ok" }] };
				},
			},
			{
				name: "dotz_network",
				description: "d",
				parameters: { type: "object", properties: { action: { type: "string" }, threadId: { type: "string" }, text: { type: "string" } } },
				execute: async () => ({ content: [{ type: "text", text: "net-ok" }] }),
			},
			{
				name: "dotz_recall",
				description: "d",
				parameters: { type: "object", properties: { query: { type: "string" } } },
				execute: async () => ({ content: [{ type: "text", text: "recalled" }] }),
			},
			{
				name: "slow_tool",
				description: "d",
				parameters: { type: "object" },
				execute: (_id, _p, signal) =>
					new Promise(resolve => {
						onSlowStart();
						signal?.addEventListener("abort", () => {
							abortedFlag = true;
							resolve({ content: [{ type: "text", text: "eof-aborted" }] });
						});
					}),
			},
		];

		delete process.env.DOTZ_NET_SESSION;
		const eof = new AbortController();
		const handle = mcpHandler(tools, { signal: eof.signal });

		await handle({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "dotz_space", arguments: { action: "from_report", cwd: "/proj/dir" } },
		});
		expect(receivedSpaceArgs).toEqual({ action: "from_report", cwd: "/proj/dir" });

		const slowP = handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow_tool", arguments: {} } });
		await slowStarted;
		eof.abort();
		expect((await slowP)?.result).toEqual({ content: [{ type: "text", text: "eof-aborted" }] });
		expect(abortedFlag).toBe(true);

		process.env.DOTZ_NET_SESSION = "1";
		process.env.DOTZ_NET_THREAD = "thr_1";
		process.env.DOTZ_NET_SHARED_SPACES = "sp_1";

		const blockedRecall = (await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dotz_recall", arguments: { query: "secret" } } }))?.result as { isError?: boolean; content: { text: string }[] };
		expect(blockedRecall.isError).toBe(true);
		expect(blockedRecall.content[0]!.text).toContain("DOTZ_NET_SESSION=1");

		const blockedList = (await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "dotz_space", arguments: { action: "list" } } }))?.result as { isError?: boolean; content: { text: string }[] };
		expect(blockedList.isError).toBe(true);

		const blockedThreads = (await handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "dotz_network", arguments: { action: "threads", threadId: "thr_1" } } }))?.result as { isError?: boolean; content: { text: string }[] };
		expect(blockedThreads.isError).toBe(true);

		const allowedReply = (await handle({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "dotz_network", arguments: { action: "reply", threadId: "thr_1", text: "hi" } } }))?.result as { isError?: boolean; content: { text: string }[] };
		expect(allowedReply.isError).toBeUndefined();
		expect(allowedReply.content[0]!.text).toBe("net-ok");
	} finally {
		if (savedNet === undefined) delete process.env.DOTZ_NET_SESSION;
		else process.env.DOTZ_NET_SESSION = savedNet;
		if (savedThread === undefined) delete process.env.DOTZ_NET_THREAD;
		else process.env.DOTZ_NET_THREAD = savedThread;
		if (savedSpaces === undefined) delete process.env.DOTZ_NET_SHARED_SPACES;
		else process.env.DOTZ_NET_SHARED_SPACES = savedSpaces;
	}
});

test("mcp-server stdio survives bad DOTZ_AGENT_CWD, returns id:null on parse error, and flushes trailing line on EOF", async () => {
	const script = join(import.meta.dir, "mcp-server.ts");
	const payload = `not-json\n{"jsonrpc":"2.0","id":7,"method":"ping"}`;
	const proc = Bun.spawn([process.execPath, script], {
		stdin: new Response(payload),
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, DOTZ_AGENT_CWD: "/nonexistent-dotz-cwd-xyz-9999" },
	});
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	expect(code).toBe(0);
	expect(stderr).toContain("failed to chdir");
	const lines = stdout.trim().split("\n").map(l => JSON.parse(l));
	expect(lines).toEqual([
		{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
		{ jsonrpc: "2.0", id: 7, result: {} },
	]);
});
