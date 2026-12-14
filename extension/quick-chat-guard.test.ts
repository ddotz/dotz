// Quick chat's session (DOTZ_CONV=quick) may not launch lanes or merge (extension/guard.ts quickChatBlock); every other conversation keeps both.
// The function is read through a namespace so its absence fails the tests and not the import.
import { expect, test } from "bun:test";
import * as guard from "./guard.ts";
import { sessionTools } from "./index.ts";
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

test("orchestratorTools omits unexempted tools including dotz_channel and dotz_connect in quick/mail convs, marks rare tools search-exposed, and installs shortCache for quick/mail/ephemeral", () => {
	const OMITTED = ["dotz_lane", "dotz_merge", "dotz_watch", "dotz_schedule", "dotz_auth", "dotz_peer", "dotz_verify", "dotz_escalate", "dotz_channel", "dotz_connect"];
	const KEPT = ["dotz_send", "dotz_conv", "dotz_ledger", "dotz_recall"];
	const RARE = ["dotz_auth", "dotz_ledger", "dotz_merge", "dotz_connect", "dotz_escalate"];
	const EAGER = ["dotz_lane", "dotz_worker", "dotz_send", "dotz_channel", "dotz_watch", "dotz_schedule", "dotz_conv", "dotz_peer", "dotz_verify"];
	const collect = (env: Record<string, string | undefined>) => {
		const saved = { DOTZ_ORCHESTRATOR: process.env.DOTZ_ORCHESTRATOR, DOTZ_LANE: process.env.DOTZ_LANE, DOTZ_CONV: process.env.DOTZ_CONV, DOTZ_LIGHT: process.env.DOTZ_LIGHT, DOTZ_SHORT_CACHE: process.env.DOTZ_SHORT_CACHE, DOTZ_EPHEMERAL: process.env.DOTZ_EPHEMERAL };
		const tools: { name: string; description: string; exposure?: string }[] = [];
		const events: string[] = [];
		try {
			Object.assign(process.env, env);
			for (const k of Object.keys(saved)) if (env[k] === undefined) delete process.env[k];
			sessionTools({ zod: jsonZod, on: (name: string) => void events.push(name), registerTool: (t: { name: string; description: string; exposure?: string }) => void tools.push(t), sendMessage: () => {} });
		} finally {
			for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
		}
		return { tools, events };
	};
	for (const conv of ["quick", "mail:acme-1"]) {
		const { tools, events } = collect({ DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: conv, DOTZ_LIGHT: "1" });
		const names = tools.map(t => t.name);
		expect(names.sort()).toEqual([...KEPT].sort());
		for (const o of OMITTED) expect(names).not.toContain(o);
		expect(events).toContain("before_provider_request");
	}
	expect(collect({ DOTZ_ORCHESTRATOR: "1", DOTZ_CONV: "ephemeral:1" }).events).toContain("before_provider_request");
	expect(collect({ DOTZ_ORCHESTRATOR: "1", DOTZ_SHORT_CACHE: "1" }).events).toContain("before_provider_request");
	expect(collect({ DOTZ_ORCHESTRATOR: "1" }).events).not.toContain("before_provider_request");

	const reflectNames = collect({ DOTZ_ORCHESTRATOR: "1", DOTZ_LIGHT: "1" }).tools.map(t => t.name);
	expect(reflectNames).toEqual(expect.arrayContaining([...KEPT, ...OMITTED]));

	const mainTools = collect({ DOTZ_ORCHESTRATOR: "1" }).tools;
	const byName = Object.fromEntries(mainTools.map(t => [t.name, t.description]));
	const exposureByName = Object.fromEntries(mainTools.map(t => [t.name, t.exposure]));
	for (const name of RARE) expect(exposureByName[name]).toBe("search");
	for (const name of EAGER) expect(exposureByName[name]).toBeUndefined();
	for (const tok of ["Done when:", "command", "file", "url", "merged", "worker_model", "hours", "title"]) expect(byName.dotz_lane).toContain(tok);
	for (const tok of ["DOTZ_FAIL", "DOTZ_ITEM", "$DOTZ_WATCH_STATE_DIR", "DOTZ_APPROVED=1"]) expect(byName.dotz_watch).toContain(tok);
	for (const tok of ["from_mail", "mail_minutes", "NEVER ask/accept in chat"]) expect(byName.dotz_auth).toContain(tok);
	expect(byName.dotz_channel).toContain("never covers mail or personal data");
});
