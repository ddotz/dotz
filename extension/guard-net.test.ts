import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyDenyReason } from "../hub/runtime/agy-deny-hook.ts";
import { GUARD_DEFAULTS } from "./guard-config.ts";
import { settingsConvBlock } from "./guard-dotz.ts";
import { netSessionBlock } from "./guard-net.ts";
import { installGuard } from "./guard.ts";
import dotzExtension from "./index.ts";

const savedNet = process.env.DOTZ_NET_SESSION;
const savedThread = process.env.DOTZ_NET_THREAD;
const savedSpaces = process.env.DOTZ_NET_SHARED_SPACES;
const savedOrch = process.env.DOTZ_ORCHESTRATOR;
const savedDepth = process.env.OMO_SENPI_TASK_DEPTH;
afterEach(() => {
	const restore = (k: string, v: string | undefined) => {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	};
	restore("DOTZ_NET_SESSION", savedNet);
	restore("DOTZ_NET_THREAD", savedThread);
	restore("DOTZ_NET_SHARED_SPACES", savedSpaces);
	restore("DOTZ_ORCHESTRATOR", savedOrch);
	restore("OMO_SENPI_TASK_DEPTH", savedDepth);
});

test("netSessionBlock is inactive unless DOTZ_NET_SESSION=1", () => {
	expect(netSessionBlock("bash", { command: "ls" }, {})).toBeUndefined();
	expect(netSessionBlock("dotz_send", { target: "chat", text: "hi" }, { DOTZ_NET_SESSION: "0" })).toBeUndefined();
});

test("netSessionBlock blocks unscoped read/search/recall tools and dangerous tools", () => {
	const env = { DOTZ_NET_SESSION: "1" };
	for (const denied of [
		"read",
		"grep",
		"glob",
		"find",
		"dotz_recall",
		"bash",
		"shell",
		"exec",
		"eval",
		"write",
		"edit",
		"patch",
		"delete",
		"dotz_send",
		"dotz_lane",
		"dotz_watch",
		"dotz_schedule",
		"dotz_auth",
		"dotz_peer",
		"dotz_merge",
		"dotz_connect",
		"dotz_worker",
		"dotz_escalate",
	]) {
		const reason = netSessionBlock(denied, {}, env);
		expect(reason).toBeTruthy();
		expect(reason).toContain("DOTZ_NET_SESSION=1");
	}
});

test("netSessionBlock restricts dotz_network to scoped reply/ask_owner/status and fails closed without DOTZ_NET_THREAD", () => {
	const env = { DOTZ_NET_SESSION: "1", DOTZ_NET_THREAD: "thr_1" };
	for (const ok of [
		{ action: "reply", threadId: "thr_1", text: "ok" },
		{ action: "ask_owner", threadId: "thr_1", text: "confirm?" },
		{ action: "status", threadId: "thr_1" },
	]) {
		expect(netSessionBlock("dotz_network", ok, env)).toBeUndefined();
		expect(netSessionBlock("mcp_dotz_dotz_network", ok, env)).toBeUndefined();
	}
	const noThreadEnv = { DOTZ_NET_SESSION: "1" };
	for (const ok of [
		{ action: "reply", threadId: "thr_1", text: "ok" },
		{ action: "ask_owner", threadId: "thr_1", text: "confirm?" },
		{ action: "status", threadId: "thr_1" },
	]) {
		expect(netSessionBlock("dotz_network", ok, noThreadEnv)).toContain("DOTZ_NET_THREAD");
	}
	for (const blocked of [
		{ action: "invite" },
		{ action: "contacts" },
		{ action: "policy" },
		{ action: "approve" },
		{ action: "block" },
		{ action: "me" },
		{ action: "ask_peer", contactId: "c1" },
		{ action: "propose_commit", threadId: "thr_1" },
		{ action: "reply", threadId: "thr_other" },
		{ action: "reply" },
		{ action: "ask_owner", threadId: "thr_other" },
		{ action: "status" },
		{ action: "status", threadId: "thr_other" },
		{ action: "threads" },
		{ action: "threads", threadId: "thr_1" },
		{ action: "threads", threadId: "thr_other" },
		{ action: "threads", contactId: "c2" },
		{},
	]) {
		expect(netSessionBlock("dotz_network", blocked, env)).toContain("DOTZ_NET_SESSION=1");
	}
});

test("netSessionBlock scopes dotz_space reads to DOTZ_NET_SHARED_SPACES and blocks list and all mutations", () => {
	const noSpaces = { DOTZ_NET_SESSION: "1" };
	expect(netSessionBlock("dotz_space", { action: "archetypes" }, noSpaces)).toBeUndefined();
	for (const action of ["get", "history"]) {
		expect(netSessionBlock("dotz_space", { action }, noSpaces)).toContain("DOTZ_NET_SHARED_SPACES");
		expect(netSessionBlock("dotz_space", { action, id: "s1" }, noSpaces)).toContain("DOTZ_NET_SHARED_SPACES");
	}
	const withCsv = { DOTZ_NET_SESSION: "1", DOTZ_NET_SHARED_SPACES: "s1, s2" };
	const withJson = { DOTZ_NET_SESSION: "1", DOTZ_NET_SHARED_SPACES: JSON.stringify(["s1"]) };
	for (const action of ["get", "history"]) {
		expect(netSessionBlock("dotz_space", { action, id: "s1" }, withCsv)).toBeUndefined();
		expect(netSessionBlock("mcp_dotz_dotz_space", { action, id: "s1" }, withJson)).toBeUndefined();
		expect(netSessionBlock("dotz_space", { action, id: "private-space" }, withCsv)).toContain("DOTZ_NET_SHARED_SPACES");
		expect(netSessionBlock("dotz_space", { action }, withCsv)).toContain("DOTZ_NET_SHARED_SPACES");
	}
	for (const action of ["list", "create", "update", "patch_state", "rollback", "delete", "gather_context", "verify", "from_report", ""]) {
		expect(netSessionBlock("dotz_space", { action, id: "s1" }, withCsv)).toContain("DOTZ_NET_SESSION=1");
	}
	expect(netSessionBlock("dotz_space", { action: "list" }, withCsv)).toContain("DOTZ_NET_SESSION=1");
});

test("installGuard enforces netSessionBlock even when enabled=false or defer_to_installed=true", () => {
	process.env.DOTZ_NET_SESSION = "1";
	process.env.DOTZ_NET_SHARED_SPACES = "s1";
	const dir = mkdtempSync(join(tmpdir(), "dotz-net-guard-"));
	try {
		const agent = join(dir, "agent");
		mkdirSync(join(agent, "extensions"), { recursive: true });
		writeFileSync(join(agent, "extensions", "orchestrator-guard.ts"), "export default () => {};\n");
		const makePi = () => {
			const handlers: Record<string, ((e: any, c: any) => any)[]> = {};
			return {
				handlers,
				pi: {
					pi: { getAgentDir: () => agent },
					logger: { warn: () => {} },
					on: (n: string, fn: (e: any, c: any) => any) => (handlers[n] ??= []).push(fn),
					registerCommand: () => {},
				},
			};
		};
		const off = makePi();
		installGuard(off.pi, { ...GUARD_DEFAULTS, enabled: false });
		expect(off.handlers.tool_call[0]!({ toolName: "read", input: { path: "/etc/passwd" } }, {})?.block).toBe(true);

		const deferred = makePi();
		installGuard(deferred.pi, { ...GUARD_DEFAULTS, defer_to_installed: true });
		expect(deferred.handlers.tool_call[0]!({ toolName: "dotz_network", input: { action: "invite" } }, {})?.block).toBe(true);
		expect(deferred.handlers.tool_call[0]!({ toolName: "dotz_space", input: { action: "get", id: "private" } }, {})?.block).toBe(true);
		expect(deferred.handlers.tool_call[0]!({ toolName: "dotz_space", input: { action: "get", id: "s1" } }, {})).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("extension OmO sub-worker branch enforces netSessionBlock when DOTZ_NET_SESSION=1", () => {
	process.env.DOTZ_ORCHESTRATOR = "1";
	process.env.OMO_SENPI_TASK_DEPTH = "1";
	process.env.DOTZ_NET_SESSION = "1";
	process.env.DOTZ_NET_THREAD = "thr_sub";
	const handlers: Record<string, ((e: any, c: any) => any)[]> = {};
	const fakeHost = {
		on: (n: string, fn: (e: any, c: any) => any) => (handlers[n] ??= []).push(fn),
		registerTool: () => {},
		registerCommand: () => {},
	};
	dotzExtension(fakeHost);
	const toolHooks = handlers.tool_call ?? [];
	expect(toolHooks.length).toBeGreaterThan(0);
	const runTool = (toolName: string, input: Record<string, unknown>) =>
		toolHooks.map(fn => fn({ toolName, input }, {})).find(r => r && r.block);
	expect(runTool("read", { path: "/etc/passwd" })?.reason).toContain("DOTZ_NET_SESSION=1");
	expect(runTool("dotz_network", { action: "threads" })?.reason).toContain("DOTZ_NET_SESSION=1");
	expect(runTool("dotz_network", { action: "reply", threadId: "thr_sub", text: "ok" })).toBeUndefined();
});

test("agyDenyReason enforces netSessionBlock before all other checks", async () => {
	process.env.DOTZ_NET_SESSION = "1";
	process.env.DOTZ_NET_THREAD = "thr_9";
	expect(await agyDenyReason({ name: "run_command", args: { CommandLine: "ls" } }, "/tmp", "/tmp")).toContain("DOTZ_NET_SESSION=1");
	expect(await agyDenyReason({ name: "mcp_dotz_dotz_network", args: { action: "contacts" } }, "/tmp", "/tmp")).toContain("DOTZ_NET_SESSION=1");
	expect(await agyDenyReason({ name: "mcp_dotz_dotz_space", args: { action: "delete", id: "x" } }, "/tmp", "/tmp")).toContain("DOTZ_NET_SESSION=1");
	expect(await agyDenyReason({ name: "mcp_dotz_dotz_network", args: { action: "reply", threadId: "thr_9", text: "hi" } }, "/tmp", "/tmp")).toBeUndefined();
});

test("settingsConvBlock blocks direct writes and mutating shell commands in settings:* convs", () => {
	expect(settingsConvBlock("write", { path: "config.json" }, "main")).toBeUndefined();
	expect(settingsConvBlock("write", { path: "config.json" }, "settings:mail-1")).toContain("dotz-settings");
	expect(settingsConvBlock("edit", { path: "config.json" }, "settings:mail-1")).toContain("dotz-settings");
	expect(settingsConvBlock("apply_patch", { input: "*** Update File: a" }, "settings:mail-1")).toContain("dotz-settings");
	expect(settingsConvBlock("bash", { command: "echo hi > a.txt" }, "settings:mail-1")).toContain("dotz-settings");
	expect(settingsConvBlock("bash", { command: "sed -i '' s/a/b/ config.json" }, "settings:mail-1")).toContain("dotz-settings");
	expect(settingsConvBlock("bash", { command: "cat config.json 2>/dev/null" }, "settings:mail-1")).toBeUndefined();
	expect(settingsConvBlock("read", { path: "config.json" }, "settings:mail-1")).toBeUndefined();
});
