import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, parseSelector, writeAtomic } from "../config.ts";
import { gateRulesEnv, withBunOnPath, withoutPayloadEnv } from "../done-gate.ts";
import { liveAgyPluginRefusal } from "../live-guard.ts";
import { EDIT_TOOLS } from "./agy-deny-hook.ts";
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
You are a focused dotz worker subagent. Execute the brief directly, locate exact files and lines with \`rg\`/\`find\` before reading full files, pass absolute \`Path\` to \`read_file\`/\`edit_file\`/\`write_file\` and inclusive \`EndLine >= StartLine\` (not a line count) to \`read_file\`, keep context under ~250K (stop and report findings before ballooning on broad web/curl loops), do not add new inline code comments, lint/type suppressions, or skipped tests (done-gate blocks termination on them), verify edits with real checks/tests, and send only ONE concise final report with exact paths and evidence after all edits and verification pass.
`;
export const AGY_TOOL_HYGIENE =
	"Antigravity tool efficiency: All dotz MCP tools are prefixed `mcp_dotz_dotz_*`; prefer `mcp_dotz_dotz_search`/`mcp_dotz_dotz_find` over shell search. Pass `toolSummary` ONLY on tools that declare it (e.g. `run_command`), NEVER on `read_file`/`edit_file`/`manage_task`/`invoke_subagent`. Pass absolute `Path` to `read_file`/`edit_file`/`write_file`, and inclusive `EndLine >= StartLine` (not a line count) to `read_file`. One-shot parallel discovery: run needed read-only checks in PARALLEL in Turn 1; locate target files/lines via search before full reads rather than speculatively full-reading 5+ files; batch independent shell probes into ONE `run_command`; read <=800-line target files in one `read_file` call and don't re-read unchanged files. Bound slow commands (`curl --max-time`, `osascript`/`sudo`/`aside repl` timeouts), never poll `manage_task Action=\"status\"` in a loop, and kill non-daemon tasks (`manage_task` Action=\"kill\") before finishing.";
export const AGY_ORCHESTRATOR_ASYNC =
	"Antigravity async delegation: `invoke_subagent` runs background tasks (`send_message` steers, `manage_subagents` kills). Handle chat, lookups, single CLI runs (`onboard.ts`/`mail-cli.ts`), and 1-2 file tasks (<=4 tool steps) directly without `[later]`. Delegate bug investigations, multi-file reads, fixes+tests, research, or 5+ tool-step work to `invoke_subagent` (`TypeName: \"dotz-worker\"` default, `\"research\"` read-only, `\"self\"` only for `dotz_*` MCP tools; omit `Model` or use `\"inherit\"`—never `flash_lite`/`flash`/`pro`; split heavy web/API research from edits so workers stay <250K; pass paths/facts without pre-reading large files; `Workspace: \"share\"`/`\"branch\"` for parallel edits; use `dotz_lane` with exact `model`+`owner_message` for owner-specified models or multi-hour work) and end with `[later]`. Never poll `manage_subagents list`.";

export function agySystemAppend(role: SpawnOpts["role"], opts?: Pick<SpawnOpts, "env">): string {
	const light = opts?.env?.DOTZ_CONV === "quick" || Boolean(opts?.env?.DOTZ_CONV_SCOPE) || opts?.env?.DOTZ_LIGHT === "1";
	return [AGY_TOOL_HYGIENE, role === "orchestrator" && !light ? AGY_ORCHESTRATOR_ASYNC : undefined].filter(Boolean).join("\n\n");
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
		"hooks.json": { "dotz-deny": { PreToolUse: [{ matcher: ["run_command", "invoke_subagent", "manage_subagents", "manage_task", ...EDIT_TOOLS].join("|"), hooks: [{ type: "command", command: `[ "$DOTZ_AGY_HOOK" = 1 ] || { echo '{"decision":"allow"}'; exit 0; }; [ -n "$DOTZ_DIR" ] || [ -z "$DOTZ_AGY_DATA_DIR" ] || export DOTZ_DIR="$DOTZ_AGY_DATA_DIR"; exec "${process.execPath}" "${DENY_HOOK}"`, timeout: 10 }] }] } },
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

function agyChildEnv(o: SpawnOpts, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
	const dataDir = o.env.DOTZ_DIR ?? process.env.DOTZ_DIR;
	const env: Record<string, string | undefined> = { ...withoutPayloadEnv(process.env), ...o.env, ...extra, DOTZ_AGY_HOOK: "1", DOTZ_RUNTIME: "agy" };
	delete env.DOTZ_DIR;
	if (dataDir) env.DOTZ_AGY_DATA_DIR = dataDir;
	else delete env.DOTZ_AGY_DATA_DIR;
	return env;
}

export function agyLaunch(o: SpawnOpts): { cmd: string[]; env: Record<string, string | undefined>; geminiDir?: string } {
	const geminiDir = geminiDirOf(o);
	if (!geminiDir) {
		installPlugin();
		return { cmd: [agyBin(), "acp", "--dangerously-skip-permissions", "--include-default-customizations=false", "--disable-telemetry"], env: agyChildEnv(o) };
	}
	const dataDir = o.env.DOTZ_DIR ?? DATA_DIR;
	installPlugin(join(geminiDir, "config", "plugins", "dotz"));
	if (o.codingHarness) installHarnessPlugin(o.codingHarness, geminiDir);
	reconcilePlugins(geminiDir, o.codingHarness ? new Set(["dotz", HARNESS_PLUGIN]) : new Set(["dotz"]), dataDir);
	const env = agyChildEnv(o, o.codingHarness ? { ...gateRulesEnv(), PATH: withBunOnPath(o.env.PATH ?? process.env.PATH) } : {});
	return { cmd: [agyBin(), "acp", "--dangerously-skip-permissions", "--include-default-customizations=false", "--disable-telemetry", "--gemini-dir", geminiDir], env, geminiDir };
}

/** dotz selector -> agy model id: the provider prefix (`google/`, `agy/`) goes and a thinking level becomes the id's own effort
 * suffix (`gemini-4-neon:high` -> `gemini-4-neon-high`), the way agy names its models. A selector of another provider (the
 * OmO model in config.json) preserves its explicit thinking level on `gemini-4-neon-<thinking>`, else runs on AGY_DEFAULT_MODEL. */
const AGY_THINKING_RE = /^(low|medium|high|xhigh|max)$/;
export function agyModel(selector: string): string {
	const { model, thinking } = parseSelector(selector);
	const slash = model.indexOf("/");
	if (slash >= 0 && !/^(google|agy)$/.test(model.slice(0, slash))) {
		return thinking && AGY_THINKING_RE.test(thinking) ? `gemini-4-neon-${thinking}` : AGY_DEFAULT_MODEL;
	}
	const id = model.slice(slash + 1);
	return thinking && AGY_THINKING_RE.test(thinking) && !/-(low|medium|high|xhigh|max)$/.test(id) ? `${id}-${thinking}` : id;
}

export function mcpServers(o: SpawnOpts): Json[] {
	const { command, args, env } = dotzMcp(o);
	const dataDir = o.env.DOTZ_DIR ?? process.env.DOTZ_DIR;
	const merged = { ...env, ...(dataDir ? { DOTZ_DIR: dataDir } : {}), DOTZ_RUNTIME: "agy" };
	return [{ name: "dotz", command, args, env: Object.entries(merged).map(([name, value]) => ({ name, value })) }];
}
