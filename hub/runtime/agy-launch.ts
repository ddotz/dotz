import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, writeAtomic } from "../config.ts";
import { gateRulesEnv, withBunOnPath, withoutPayloadEnv } from "../done-gate.ts";
import { liveAgyPluginRefusal } from "../live-guard.ts";
import { agyCliModel as agyModel } from "../role-defaults.ts";
import { EDIT_TOOLS, EXPLORE_TOOLS } from "./agy-deny-hook.ts";
import { geminiDirOf, HARNESS_PLUGIN, installHarnessPlugin, ownerGeminiDir, reconcilePlugins } from "./agy-home.ts";
import { agyBin } from "./detect.ts";
import { dotzMcp } from "./dotz-mcp.ts";
import type { SpawnOpts } from "./types.ts";

type Json = Record<string, unknown>;

const DENY_HOOK = join(import.meta.dir, "agy-deny-hook.ts");
const pluginDir = (): string => process.env.DOTZ_AGY_PLUGIN_DIR || join(ownerGeminiDir(), "config", "plugins", "dotz");

// Default model for roles on agy when no explicit thinking level is configured; the configured models are OmO's and stay as they are.
export const AGY_DEFAULT_MODEL = "gemini-4-neon-medium";
export const AGY_IMAGE_MODEL = "Nano Banana 2";
export const ONESHOT_AGENT = "dotz-oneshot";
export const ONESHOT_AGENT_MD = `---
name: dotz-oneshot
description: Plain text completion without tools
mainAgent: true
hidden: true
inheritCustomizations: false
tools: []
---
Answer directly in plain text. No tool calls.
`;
export const WORKER_AGENT = "dotz-worker";
export const WORKER_AGENT_MD = `---
name: dotz-worker
description: Focused coding, debugging, and verification worker subagent without orchestrator prompt overhead
subagent: true
mainAgent: false
tools: [read_file, edit_file, write_file, run_command, manage_task, search_web]
---
You are a focused dotz worker subagent. Execute the brief directly, locate exact files and lines with \`rg\`/\`find\` before reading full files, batch independent \`read_file\` calls in parallel, use \`edit_file\` \`Edits\` for multi-hunk edits in one call, chain shell steps with \`&&\` (avoid single-tool turns and never re-read unchanged file ranges already in context), pass absolute \`Path\` to \`read_file\`/\`edit_file\`/\`write_file\` and inclusive \`EndLine >= StartLine\` (not a line count) to \`read_file\`, never poll \`manage_task status\` (wait for automatic wake-up or set \`NotificationTimeoutSeconds\`), never retry the same hook-denied command (\`Blocked by dotz\`, etc. — fix the cause or report it), stay within ~50 turns / <~250K context (when work exceeds one stage or nears the limit, wrap up current findings/changes and report so the parent can split the next stage into a fresh worker), do not add new inline code comments, lint/type suppressions, or skipped tests (done-gate blocks termination on them), verify edits with targeted checks/tests (prefer \`--bail\` and failure tail over dumping verbose logs), and for non-coding briefs verify primary sources over snippets, use \`bun -e\` for multi-step math, flag uncollected sources with reasons, write bulky raw findings to a temp file, and return drafts instead of mutating external mail/calendar — then send only ONE concise final report with exact paths and evidence.
`;
export const AGY_TOOL_HYGIENE =
	"AGY tools: dotz MCP tools are `mcp_dotz_dotz_*` — NEVER run standalone `rg`/`grep`/`find`/`ls` in `run_command` (hook-blocked; always use `mcp_dotz_dotz_search`/`mcp_dotz_dotz_find`). Pass `toolSummary` ONLY on declaring tools (`run_command`), NEVER `read_file`/`edit_file`/`manage_task`/`invoke_subagent`. Pass abs `Path` and inclusive `EndLine >= StartLine` to `read_file`. Parallelize read-only checks; batch shell probes; bound slow commands (`curl --max-time`, timeouts); never poll `manage_task` status; kill non-daemon tasks before finishing.";
export const AGY_ORCHESTRATOR_ASYNC =
	"AGY delegation: handle <=4 tool steps directly without `[later]`. For bug investigations, multi-file work, or 5+ tool-step tasks, delegate BEFORE reading full files (pass `path:line`+facts) and reply with a 1-line plan + `\n[later]` (bare `[later]` on early wakeups): `invoke_subagent` for 1-2 independent workers (`TypeName: \"dotz-worker\"`, `\"research\"` read-only, `\"self\"` for `dotz_*` MCP; route `Model` else omit/`\"inherit\"`, never `flash_lite`/`flash`/`pro`; split Wave/multi-feature briefs by stage or feature, ~50t/<250K per worker; non-coding: primary-source/bun-math/uncollected/temp-file; `Workspace: \"share\"`/`\"branch\"` for parallel edits; `dotz_lane` with `model`+`owner_message` for owner models); `run_workflow` (`parallel`) for 3+ parallel fan-outs or join-all fan-outs in one wakeup. Never call `manage_subagents list` (hook-blocked).";

export function agySystemAppend(role: SpawnOpts["role"], opts?: Pick<SpawnOpts, "env">, workerLine?: string): string {
	const light = opts?.env?.DOTZ_CONV === "quick" || Boolean(opts?.env?.DOTZ_CONV_SCOPE) || opts?.env?.DOTZ_LIGHT === "1";
	return [AGY_TOOL_HYGIENE, role === "orchestrator" && !light ? AGY_ORCHESTRATOR_ASYNC : undefined, !light ? workerLine : undefined].filter(Boolean).join("\n\n");
}

function writeTextIfChanged(file: string, text: string): void {
	if (!existsSync(file) || readFileSync(file, "utf8") !== text) writeAtomic(file, text);
}

// dotz's denies reach agy as its own plugin hook (agy-deny-hook.ts), the extension point agy documents; rewritten only when it
// changed, so the hook always points at this install's code after an update. agy runs it in every session and blocks a call
// whose hook fails, so outside the agy processes dotz starts (DOTZ_AGY_HOOK=1) the shell answers before bun or the file is needed.
export function installPlugin(dir = pluginDir()): void {
	const refused = liveAgyPluginRefusal(dir, process.env, Bun.main, DENY_HOOK);
	if (refused) throw new Error(refused);
	const files: Record<string, unknown> = {
		"plugin.json": { name: "dotz", version: "1.0.0", description: "dotz: the owner's blocked commands and locked code folder in the agy sessions dotz starts.", author: "dotz" },
		"hooks.json": {
			"dotz-deny": {
				PreToolUse: [
					{
						matcher: ["run_command", "invoke_subagent", "manage_subagents", "manage_task", ...EDIT_TOOLS, ...EXPLORE_TOOLS].join("|"),
						hooks: [
							{
								type: "command",
								command: `[ "$DOTZ_AGY_HOOK" = 1 ] || { echo '{"decision":"allow"}'; exit 0; }; [ -n "$DOTZ_DIR" ] || [ -z "$DOTZ_AGY_DATA_DIR" ] || export DOTZ_DIR="$DOTZ_AGY_DATA_DIR"; exec "${process.execPath}" "${DENY_HOOK}"`,
								timeout: 10,
							},
						],
					},
					{
						matcher: ".*",
						hooks: [
							{
								type: "command",
								command: `[ "$DOTZ_AGY_HOOK" = 1 ] && [ "$DOTZ_NET_SESSION" = 1 ] || { echo '{"decision":"allow"}'; exit 0; }; [ -n "$DOTZ_DIR" ] || [ -z "$DOTZ_AGY_DATA_DIR" ] || export DOTZ_DIR="$DOTZ_AGY_DATA_DIR"; exec "${process.execPath}" "${DENY_HOOK}"`,
								timeout: 10,
							},
						],
					},
				],
			},
		},
	};
	mkdirSync(join(dir, "agents"), { recursive: true });
	for (const [name, value] of Object.entries(files)) writeTextIfChanged(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
	writeTextIfChanged(join(dir, "agents", `${ONESHOT_AGENT}.md`), ONESHOT_AGENT_MD);
	writeTextIfChanged(join(dir, "agents", `${WORKER_AGENT}.md`), WORKER_AGENT_MD);
}

/** Minimal plugin holding only the hidden tool-less oneshot agent, written into an isolated temp geminiDir (never owner ~/.gemini). */
export function installOneshotAgent(geminiDir: string): void {
	const dir = join(geminiDir, "config", "plugins", ONESHOT_AGENT);
	mkdirSync(join(dir, "agents"), { recursive: true });
	writeTextIfChanged(join(dir, "plugin.json"), `${JSON.stringify({ name: ONESHOT_AGENT, version: "1.0.0", description: "dotz: plain text completion without tools.", author: "dotz" }, null, 2)}\n`);
	writeTextIfChanged(join(dir, "agents", `${ONESHOT_AGENT}.md`), ONESHOT_AGENT_MD);
}

function agyChildEnv(o: SpawnOpts, extra: Record<string, string | undefined> = {}, workerModels?: readonly string[]): Record<string, string | undefined> {
	const dataDir = o.env.DOTZ_DIR ?? process.env.DOTZ_DIR;
	const env: Record<string, string | undefined> = {
		...withoutPayloadEnv(process.env),
		...o.env,
		...extra,
		DOTZ_AGY_HOOK: "1",
		DOTZ_RUNTIME: "agy",
		...(workerModels?.length ? { DOTZ_AGY_WORKER_MODELS: JSON.stringify(workerModels) } : {}),
	};
	if (o.crossWorker && o.crossWorkerMode) env.DOTZ_CROSS_WORKER_MODE = o.crossWorkerMode;
	delete env.DOTZ_DIR;
	if (dataDir) env.DOTZ_AGY_DATA_DIR = dataDir;
	else delete env.DOTZ_AGY_DATA_DIR;
	return env;
}

export function agyLaunch(o: SpawnOpts, workerModels?: readonly string[]): { cmd: string[]; env: Record<string, string | undefined>; geminiDir?: string } {
	const geminiDir = geminiDirOf(o);
	if (!geminiDir) {
		installPlugin();
		return { cmd: [agyBin(), "acp", "--dangerously-skip-permissions", "--include-default-customizations=false", "--disable-telemetry"], env: agyChildEnv(o, {}, workerModels) };
	}
	const dataDir = o.env.DOTZ_DIR ?? DATA_DIR;
	const withHarness = Boolean(o.codingHarness && !o.crossWorker);
	installPlugin(join(geminiDir, "config", "plugins", "dotz"));
	if (withHarness) installHarnessPlugin(o.codingHarness!, geminiDir);
	reconcilePlugins(geminiDir, withHarness ? new Set(["dotz", HARNESS_PLUGIN]) : new Set(["dotz"]), dataDir);
	const env = agyChildEnv(o, withHarness ? { ...gateRulesEnv(), PATH: withBunOnPath(o.env.PATH ?? process.env.PATH) } : {}, workerModels);
	return { cmd: [agyBin(), "acp", "--dangerously-skip-permissions", "--include-default-customizations=false", "--disable-telemetry", "--gemini-dir", geminiDir], env, geminiDir };
}

export { agyModel };

export function mcpServers(o: SpawnOpts): Json[] {
	const { command, args, env } = dotzMcp(o);
	const dataDir = o.env.DOTZ_DIR ?? process.env.DOTZ_DIR;
	const merged = { ...env, ...(dataDir ? { DOTZ_DIR: dataDir } : {}), DOTZ_RUNTIME: "agy" };
	return [{ name: "dotz", command, args, env: Object.entries(merged).map(([name, value]) => ({ name, value })) }];
}
