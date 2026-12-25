import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as guard from "./guard.ts";
import { installTurnLocks, sessionTools } from "./index.ts";
import { jsonZod } from "./schema.ts";

type Block = (tool: string, input: unknown, conv?: string) => string | undefined;
const block = (): Block => {
	const fn = (guard as { quickChatBlock?: Block }).quickChatBlock;
	expect(typeof fn).toBe("function");
	return fn!;
};

test("a quick chat process is refused dotz_lane launch and dotz_merge", () => {
	const refuse = block();
	expect(refuse("dotz_lane", { action: "launch", brief: "Fix the parser.\nDone when: tests pass" }, "quick")).toEqual(expect.any(String));
	expect(refuse("dotz_merge", { action: "review", pr: 3 }, "quick")).toEqual(expect.any(String));
	expect(refuse("dotz_merge", { action: "merge", pr: 3 }, "quick")).toEqual(expect.any(String));
});

test("any other conversation, and main, is not refused", () => {
	const refuse = block();
	for (const conv of ["ch:1", "mail:acme-1", "alert", "worklog", "", undefined]) {
		expect([conv, refuse("dotz_lane", { action: "launch", brief: "Fix the parser.\nDone when: tests pass" }, conv)]).toEqual([conv, undefined]);
		expect([conv, refuse("dotz_merge", { action: "merge", pr: 3 }, conv)]).toEqual([conv, undefined]);
	}
});

test("a quick chat process keeps the tools it needs for chat and small jobs", () => {
	const refuse = block();
	for (const [tool, input] of [["dotz_conv", { action: "send", to: "main", text: "x" }], ["dotz_conv", { action: "read", target: "main" }], ["bash", { command: "ls" }], ["read", { path: "a.md" }]] as const) {
		expect([tool, refuse(tool, input, "quick")]).toEqual([tool, undefined]);
	}
});

test("orchestratorTools registers spaceTool in quick, marks channel/watch/peer search-exposed, skips dotz_peer when 0 peers configured, and installs shortCache", () => {
	const OMITTED = ["dotz_lane", "dotz_merge", "dotz_watch", "dotz_schedule", "dotz_auth", "dotz_peer", "dotz_verify", "dotz_escalate", "dotz_channel", "dotz_connect"];
	const KEPT_MAIL = ["dotz_send", "dotz_conv", "dotz_ledger", "dotz_recall"];
	const KEPT_QUICK = [...KEPT_MAIL, "dotz_space"];
	const RARE = ["dotz_auth", "dotz_ledger", "dotz_merge", "dotz_connect", "dotz_escalate", "dotz_channel", "dotz_watch", "dotz_space", "dotz_network"];
	const EAGER = ["dotz_lane", "dotz_worker", "dotz_send", "dotz_schedule", "dotz_conv", "dotz_verify"];
	const emptyDir = mkdtempSync(join(tmpdir(), "dotz-no-peers-"));
	const peerDir = mkdtempSync(join(tmpdir(), "dotz-with-peers-"));
	mkdirSync(peerDir, { recursive: true });
	writeFileSync(join(peerDir, "config.json"), JSON.stringify({ web: { peers: ["https://other.ts.net:8443"] } }));
	const collect = (env: Record<string, string | undefined>) => {
		const saved = { DOTZ_DIR: process.env.DOTZ_DIR, DOTZ_ORCHESTRATOR: process.env.DOTZ_ORCHESTRATOR, DOTZ_LANE: process.env.DOTZ_LANE, DOTZ_CONV: process.env.DOTZ_CONV, DOTZ_LIGHT: process.env.DOTZ_LIGHT, DOTZ_SHORT_CACHE: process.env.DOTZ_SHORT_CACHE, DOTZ_EPHEMERAL: process.env.DOTZ_EPHEMERAL };
		const tools: { name: string; description: string; exposure?: string; searchText?: string }[] = [];
		const events: string[] = [];
		try {
			Object.assign(process.env, env);
			for (const k of Object.keys(saved)) if (env[k] === undefined) delete process.env[k];
			sessionTools({ zod: jsonZod, on: (name: string) => void events.push(name), registerTool: (t: { name: string; description: string; exposure?: string; searchText?: string }) => void tools.push(t), sendMessage: () => {} });
		} finally {
			for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
		}
		return { tools, events };
	};
	try {
		const quickRes = collect({ DOTZ_DIR: emptyDir, DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: "quick", DOTZ_LIGHT: "1" });
		expect(quickRes.tools.map(t => t.name).sort()).toEqual([...KEPT_QUICK].sort());
		for (const o of OMITTED) expect(quickRes.tools.map(t => t.name)).not.toContain(o);
		expect(quickRes.events).toContain("before_provider_request");

		const mailRes = collect({ DOTZ_DIR: emptyDir, DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: "mail:acme-1", DOTZ_LIGHT: "1" });
		expect(mailRes.tools.map(t => t.name).sort()).toEqual([...KEPT_MAIL].sort());
		expect(mailRes.events).toContain("before_provider_request");

		expect(collect({ DOTZ_DIR: emptyDir, DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: "ephemeral:1" }).events).toContain("before_provider_request");
		expect(collect({ DOTZ_DIR: emptyDir, DOTZ_ORCHESTRATOR: "1", DOTZ_SHORT_CACHE: "1" }).events).toContain("before_provider_request");
		expect(collect({ DOTZ_DIR: emptyDir, DOTZ_ORCHESTRATOR: "1" }).events).not.toContain("before_provider_request");

		const mainNoPeers = collect({ DOTZ_DIR: emptyDir, DOTZ_ORCHESTRATOR: "1" }).tools;
		expect(mainNoPeers.map(t => t.name)).not.toContain("dotz_peer");

		const mainWithPeers = collect({ DOTZ_DIR: peerDir, DOTZ_ORCHESTRATOR: "1" }).tools;
		const byName = Object.fromEntries(mainWithPeers.map(t => [t.name, t]));
		expect(byName.dotz_peer?.exposure).toBe("search");
		expect(byName.dotz_peer?.searchText).toContain("peer");
		expect(byName.dotz_channel?.searchText).toContain("channel");
		expect(byName.dotz_watch?.searchText).toContain("watch");
		for (const name of RARE) expect(byName[name]?.exposure).toBe("search");
		for (const name of EAGER) expect(byName[name]?.exposure).toBeUndefined();
		for (const tok of ["Done when:", "command", "file", "url", "merged", "worker_model", "hours", "title"]) expect(byName.dotz_lane?.description).toContain(tok);
		for (const tok of ["DOTZ_FAIL", "DOTZ_ITEM", "$DOTZ_WATCH_STATE_DIR", "DOTZ_APPROVED=1"]) expect(byName.dotz_watch?.description).toContain(tok);
		for (const tok of ["from_mail", "mail_minutes", "NEVER ask/accept in chat"]) expect(byName.dotz_auth?.description).toContain(tok);
		expect(byName.dotz_channel?.description).toContain("never covers mail or personal data");
	} finally {
		rmSync(emptyDir, { recursive: true, force: true });
		rmSync(peerDir, { recursive: true, force: true });
	}
});

test("installTurnLocks blocks all tools on exact [keepalive] and blocks dotz_peer handoff on incoming peer handoff until agent_end", () => {
	const handlers: Record<string, ((e: any) => any)[]> = {};
	installTurnLocks({ on: (name: string, fn: (e: any) => any) => (handlers[name] ??= []).push(fn) });
	const fire = (name: string, ev: any) => handlers[name]?.map(h => h(ev)).find(r => r !== undefined);

	fire("input", { text: "[keepalive]" });
	expect(fire("tool_call", { toolName: "read", input: { path: "a" } })?.block).toBe(true);
	expect(fire("tool_call", { toolName: "dotz_send", input: { target: "chat", text: "ok" } })?.block).toBe(true);
	fire("agent_end", {});
	expect(fire("tool_call", { toolName: "read", input: { path: "a" } })).toBeUndefined();

	fire("input", { text: "[dotz inbox] web\n[peer handoff from laptop id=h1] continue here" });
	expect(fire("tool_call", { toolName: "dotz_peer", input: { action: "handoff", computer: "laptop" } })?.block).toBe(true);
	expect(fire("tool_call", { toolName: "dotz_peer", input: { action: "list" } })).toBeUndefined();
	expect(fire("tool_call", { toolName: "read", input: { path: "a" } })).toBeUndefined();
	fire("agent_end", {});
	expect(fire("tool_call", { toolName: "dotz_peer", input: { action: "handoff", computer: "laptop" } })).toBeUndefined();
});
