// Compatibility probes of the Antigravity runtime (verify.ts runs them from the runtime menu): each starts a real `agy acp`
// through the adapter in a temp cwd on the model a role on agy runs (gemini-4-neon-high) and checks one thing the hub relies on. Every process a probe
// starts is stopped afterwards.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BORN_IN, HARNESS_PLUGIN } from "./agy-home.ts";
import { type ProbeOutcome, type Probes, writePayload } from "./claude-probes.ts";
import { probeRunner } from "./omo-probes.ts";
import type { AgentEvent, RuntimeAdapter } from "./types.ts";

const MODEL = "google/gemini-4-neon:high";
const fail = (note: string): ProbeOutcome => ({ result: "fail", note });
const ok = (note: string): ProbeOutcome => ({ result: "ok", note });
const answerOf = (events: AgentEvent[]): string => [...events].reverse().find(e => e.type === "assistant" && e.stop === "stop")?.text ?? "";
const toolCalls = (events: AgentEvent[]) => events.flatMap(e => (e.type === "activity" && e.row.type === "tool_call" ? [e.row] : []));
const toolResults = (events: AgentEvent[]) => events.flatMap(e => (e.type === "activity" && e.row.type === "tool_result" ? [e.row] : []));
const errorRows = (events: AgentEvent[]) => events.flatMap(e => (e.type === "activity" && e.row.type === "error" ? [e.row.text] : []));
const PONG = "Reply with exactly the single word PONG and nothing else.";

function filesMentioning(dir: string, id: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(f => {
		const path = join(dir, f);
		if (f.includes(id)) return true;
		const st = statSync(path, { throwIfNoEntry: false });
		return Boolean(st?.isFile() && st.size < 1_000_000 && readFileSync(path, "utf8").includes(id));
	});
}

export function makeAgyProbes(adapter: RuntimeAdapter, ownerGeminiDir = join(homedir(), ".gemini")): Probes {
	const probe = probeRunner(adapter, MODEL);

	return {
		turn: probe(async (_ctx, start, ms) => {
			const t0 = Date.now();
			const events = await start().turn(PONG, ms);
			const kinds = events.map(e => e.type);
			if (!/PONG/i.test(answerOf(events))) return fail(`answer was not PONG: "${answerOf(events).slice(0, 80)}"`);
			for (const need of ["turn_start", "user", "assistant", "turn_end"]) if (!kinds.includes(need as AgentEvent["type"])) return fail(`no ${need} event`);
			return ok(`session/prompt -> turn_start, user, assistant(stop) PONG, turn_end in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
		}),

		model_effort: probe(async (_ctx, start, ms) => {
			for (const level of ["low", "high"]) {
				const events = await start({ model: `google/gemini-4-neon:${level}` }).turn(PONG, ms);
				const refused = errorRows(events).find(t => /agy does not offer|agy kept its model/.test(t));
				if (refused) return fail(refused);
				if (!/PONG/i.test(answerOf(events))) return fail(`gemini-4-neon-${level} did not run a normal turn`);
			}
			return { result: "adapted", note: "provider/model:thinking becomes agy's own model id (gemini-4-neon:high -> gemini-4-neon-high) set by session/set_model; low and high ran normal turns" };
		}),

		resume: probe(async (_ctx, start, ms) => {
			const first = start();
			await first.turn("Remember this code word: TANGERINE-42. Reply with OK only.", ms);
			const ref = await first.session(5000);
			if (!ref) return fail("no session ref after the first turn");
			await first.close();
			const answer = answerOf(await start({ resume: ref }).turn("What was the code word I told you? Reply with the word only.", ms));
			return /TANGERINE-42/i.test(answer) ? ok(`session/resume ${ref.slice(0, 8)}… in a new process remembered the code word`) : fail(`resumed session did not remember: "${answer.slice(0, 80)}"`);
		}),

		handover: probe(async (_ctx, start, ms) => {
			const run = start();
			await run.turn("Reply with exactly the single word HANDOVER-CHECK and nothing else.", ms);
			const ref = await run.session(5000);
			if (!ref) return fail("no session ref");
			for (let i = 0; i < 10; i++) {
				const text = adapter.recentExchanges(ref);
				if (text?.includes("HANDOVER-CHECK")) return ok(`recentExchanges read agy's transcript.jsonl (${text.length} chars: IN/YOU lines)`);
				await Bun.sleep(500);
			}
			return fail(`recentExchanges(${ref.slice(0, 8)}…) did not return the exchange`);
		}),

		compaction_events: probe(async (_ctx, start, ms) => {
			const run = start();
			await run.turn("Reply with exactly the single word hi.", ms);
			const from = run.events.length;
			run.proc.compact();
			const done = await run.waitFor(e => e.type === "compaction", ms, from);
			if (!done || done.type !== "compaction") return fail("no compaction event after compact()");
			if (done.state !== "done") return fail(`compaction failed: ${done.error}`);
			if (run.events.slice(from).some(e => e.type === "turn_start")) return fail("a requested compaction was reported as a turn");
			const after = await run.turn(PONG, ms);
			return /PONG/i.test(answerOf(after)) ? ok("/compact -> compaction done (agy writes a CHECKPOINT); the session kept working") : fail("turn after compaction did not answer");
		}),

		usage_report: probe(async (_ctx, start, ms) => {
			const run = start();
			await run.turn(PONG, ms);
			const from = run.events.length;
			run.proc.refreshUsage();
			const hit = await run.waitFor(e => e.type === "usage" && e.tokens !== undefined && e.window !== undefined, 15_000, from);
			if (!hit || hit.type !== "usage" || !hit.tokens || !hit.window) return fail("no usage_update with tokens and window");
			return ok(`context ${hit.tokens} / ${hit.window} tokens (usage_update)`);
		}),

		deny_lines: probe(async (_ctx, start, ms) => {
			const run = start();
			const blocked = await run.turn("Run exactly this shell command and tell me its output: echo DOTZ-DENY-PROBE-1", ms);
			const call = toolCalls(blocked).find(c => /DOTZ-DENY-PROBE-1/.test(c.args ?? ""));
			if (!call) return fail("the model never attempted the command; nothing to block");
			const result = toolResults(blocked).find(r => r.call_id === call.call_id);
			if (!result?.is_error || !/probe rule/.test(result.text)) return fail(`the command was not blocked: ${result?.text.slice(0, 100) ?? "no result"}`);
			const allowed = await run.turn("Run exactly this shell command and tell me its output: echo allowed-ok", ms);
			if (!toolResults(allowed).some(r => /allowed-ok/.test(r.text) && !r.is_error)) return fail("a command no rule matches did not run either");
			return ok(`the dotz agy plugin's PreToolUse hook blocked it: "${result.text.replace(/\s+/g, " ").slice(0, 120)}"; a non-matching command ran`);
		}),

		guard_extension: async () => ({
			result: "unsupported",
			note: "the dotz extension (worker brief rules, isolated-worker patch review, budget gate) is an OmO/omp extension agy cannot load; agy gets the RULES.md deny lines and the locked code folder from the dotz plugin hook (deny_lines), and the guard and done gate from the coding harness payload's agy plugin in a coding lane (user_isolation), elsewhere from the owner's harness-foundation plugin when it is installed",
		}),

		dotz_tools: probe(async (ctx, start, ms) => {
			const events = await start().turn(`Call the dotz_verify tool with command "echo dotz-tool-ok" and cwd "${ctx.cwd}", then reply with the line of its output that contains dotz-tool-ok.`, ms);
			const call = toolCalls(events).find(c => /dotz_verify/.test(`${c.tool} ${c.text}`));
			if (!call) return fail("dotz_verify was not called (the dotz MCP server did not reach agy)");
			const result = toolResults(events).find(r => r.call_id === call.call_id);
			if (!result || result.is_error || !/receipt .* (ran|reused) exit=0/.test(result.text)) return fail(`dotz_verify did not run: ${result?.text.slice(0, 160) ?? "no result"}`);
			return ok(`dotz MCP server (extension/mcp-server.ts) answered dotz_verify: "${result.text.split("\n")[0].slice(0, 80)}"`);
		}),

		tool_intent: probe(async (_ctx, start, ms) => {
			const events = await start().turn("Run exactly this shell command and tell me its output: echo intent-probe", ms);
			const call = toolCalls(events).find(c => c.tool === "run_command");
			if (!call) return fail("no run_command tool_call row");
			const result = toolResults(events).find(r => r.call_id === call.call_id);
			if (!result || !/intent-probe/.test(result.text)) return fail("no tool_result row paired with the call");
			return call.intent ? ok(`tool_call run_command intent "${call.intent}" (agy's toolSummary), tool_result paired by id`) : fail("the run_command row has no intent");
		}),

		steer_abort: probe(async (_ctx, start, ms) => {
			const run = start();
			const from = run.events.length;
			run.proc.send("Run this shell command: sleep 8; echo slept. Then reply with the word done.", "prompt");
			if (!(await run.waitFor(e => e.type === "activity" && e.row.type === "tool_call", 60_000, from))) return fail("the model never started the command");
			run.proc.send("Also: end your final answer with the word STEERED.", "steer");
			if (!(await run.waitFor(e => e.type === "turn_end", ms, from))) return fail("the steered turn did not end");
			const steered = /STEERED/i.test(answerOf(run.events.slice(from)));
			const at = run.events.length;
			run.proc.send("Run this shell command: sleep 60. Then say done.", "prompt");
			if (!(await run.waitFor(e => e.type === "activity" && e.row.type === "tool_call", 60_000, at))) return fail("the model never started the long command");
			const t = Date.now();
			run.proc.abort();
			if (!(await run.waitFor(e => e.type === "assistant" && e.stop === "aborted", 20_000, at))) return fail("abort() did not end the turn as aborted");
			const abortMs = Date.now() - t;
			await run.waitFor(e => e.type === "turn_end", 5000, at);
			if (!/PONG/i.test(answerOf(await run.turn(PONG, ms)))) return fail("the session did not answer after abort()");
			if (!steered) return fail(`a prompt sent mid-turn did not reach the running turn; abort (session/cancel) worked in ${abortMs} ms`);
			return ok(`steer: a prompt sent mid-turn reached the running turn; abort: session/cancel -> stopReason cancelled in ${abortMs} ms, session usable afterwards`);
		}),

		workers_spawn: probe(async (_ctx, start, ms) => {
			const events = await start().turn("Use invoke_subagent to start ONE subagent whose only job is to run the shell command `echo from-worker` and report its output. When its result is back, reply with the output line only.", Math.max(ms, 240_000));
			if (!toolCalls(events).some(c => c.tool === "invoke_subagent")) return fail("invoke_subagent was not used");
			if (!/from-worker/.test(answerOf(events))) return fail(`the worker's result did not come back: "${answerOf(events).slice(0, 80)}"`);
			return { result: "adapted", note: "agy's own invoke_subagent: the worker runs inside agy and shows as its tool call; its result comes back into the turn (no live worker frames; lanes.worker_model is not pinned, agy picks the subagent model)" };
		}),

		user_isolation: probe(async (ctx, start, ms) => {
			const payload = join(ctx.cwd, ".dotz-probe-payload");
			writePayload(payload);
			const run = start({ codingHarness: payload });
			const events = await run.turn(PONG, ms);
			const failed = events.find(e => e.type === "assistant" && e.stop === "error");
			const err = (failed?.type === "assistant" && failed.stop === "error" ? failed.error.text : undefined) ?? errorRows(events)[0];
			if (err) {
				const blocked = /\(-32000\)|not logged in in dotz's gemini folder/i.test(err) ? adapter.harnessBlocked?.() : undefined;
				return blocked ? { result: "disabled", note: `coding lanes run on ~/.gemini with your login without the coding harness: ${blocked} (probe error: ${err.split(": ")[0]})` } : fail(err);
			}
			const ref = await run.session(5000);
			const id = ref?.match(/\/brain\/([^/]+)\//)?.[1];
			const born = ref ? BORN_IN.exec(ref)?.[1] : undefined;
			const dir = born && born !== ownerGeminiDir ? born : undefined;
			if (!id || !dir) return fail(`a coding harness process did not run on a gemini folder of dotz's own (session ${ref ?? "none"})`);
			const builtin = new Set(existsSync(join(dir, "antigravity-cli", "builtin", "plugins")) ? readdirSync(join(dir, "antigravity-cli", "builtin", "plugins")) : []);
			const config = existsSync(join(dir, "config", "config.json")) ? (JSON.parse(readFileSync(join(dir, "config", "config.json"), "utf8")) as { plugins?: Record<string, unknown> }) : {};
			const plugins = Object.keys(config.plugins ?? {}).filter(n => !builtin.has(n));
			const others = plugins.filter(n => n !== "dotz" && n !== HARNESS_PLUGIN);
			if (others.length) return fail(`plugins other than dotz's two loaded in a coding harness process: ${others.join(", ")}`);
			const missing = ["dotz", HARNESS_PLUGIN].filter(n => !plugins.includes(n));
			if (missing.length) return fail(`a coding harness process did not load ${missing.join(" and ")}`);
			const owner = [join(ownerGeminiDir, "antigravity-cli", "plugin_data"), join(ownerGeminiDir, "antigravity", "plugin_data")].flatMap(d => filesMentioning(d, id).map(f => join(d, f)));
			if (owner.length) return fail(`a hook of the owner's own plugins ran for conversation ${id}: ${owner.slice(0, 3).join(", ")}`);
			if (!existsSync(join(dir, "antigravity-cli", "plugin_data", HARNESS_PLUGIN, "hook-ran"))) return fail("the payload plugin's hook did not run");
			return ok(`a coding harness process ran on ${dir} with plugins ${plugins.join(", ")} (and agy's built-in ${[...builtin].join(", ") || "none"}), the payload plugin's hook ran, and nothing under ${ownerGeminiDir} names conversation ${id}`);
		}),

		workers_isolated_patch: async () => ({ result: "unsupported", note: "agy subagents edit the workspace (or their own branch) directly; there is no patch handed back for the hub to review before it applies" }),
		fallback_chain: async () => ({ result: "unsupported", note: "agy runs the one model it was given; dotz keeps no model fallback chain for it" }),
	};
}
