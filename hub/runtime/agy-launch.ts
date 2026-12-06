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

// The owner's pick for every role on agy (2026-12-01); the configured models are OmO's and stay as they are.
export const AGY_DEFAULT_MODEL = "gemini-4-neon-high";
export const AGY_IMAGE_MODEL = "Nano Banana 2";
export const AGY_TOOL_HYGIENE =
	"Antigravity tool efficiency: Prefer `mcp_dotz_dotz_search` and `mcp_dotz_dotz_find` over `run_command` (`rg`/`grep`/`find`/`ls`) for code search and directory listing. `read_file` supports up to 800 lines / 46KB per call: read files <= 800 lines in a single call without narrow `StartLine`/`EndLine` slices, and avoid re-reading unchanged files within the same turn. Always bound network/stream commands (e.g. `curl --max-time`) and terminate temporary background tasks (`manage_task` Action=\"kill\") before finishing a turn; leftover non-daemon tasks prevent `agy acp` from closing the turn.";
export const AGY_ORCHESTRATOR_ASYNC =
	"Antigravity async delegation: `invoke_subagent` is the background `task` tool (`send_message` to steer, `manage_subagents` to kill). Handle chat, questions, lookups, and known 1-2 file tasks (<=4 tool steps) directly without `[later]`; if mixed, answer quick parts now and delegate the rest (`[later]`). Delegate bug investigations, multi-file reads, code fixes with tests, research, or 5+ tool-step work to `invoke_subagent` after <=2 locating checks (or `dotz_lane` for multi-hour work; `Workspace: \"share\"`/`\"branch\"` for parallel edits; `Model: \"flash\"` for light lookups unless pinned) and end with `[later]`. Never poll `manage_subagents list`; the gateway yields and wakes you on completion.";

export function agySystemAppend(role: SpawnOpts["role"], opts?: Pick<SpawnOpts, "env">): string {
	const light = opts?.env?.DOTZ_CONV === "quick" || Boolean(opts?.env?.DOTZ_CONV_SCOPE) || opts?.env?.DOTZ_LIGHT === "1";
	return [AGY_TOOL_HYGIENE, role === "orchestrator" && !light ? AGY_ORCHESTRATOR_ASYNC : undefined].filter(Boolean).join("\n\n");
}

// dotz's denies reach agy as its own plugin hook (agy-deny-hook.ts), the extension point agy documents; rewritten only when it
// changed, so the hook always points at this install's code after an update. agy runs it in every session and blocks a call
// whose hook fails, so outside the agy processes dotz starts (DOTZ_AGY_HOOK=1) the shell answers before bun or the file is needed.
export function installPlugin(dir = pluginDir()): void {
	const refused = liveAgyPluginRefusal(dir, process.env, Bun.main, DENY_HOOK);
	if (refused) throw new Error(refused);
	const files: Record<string, unknown> = {
		"plugin.json": { name: "dotz", version: "1.0.0", description: "dotz: the owner's blocked commands and locked code folder in the agy sessions dotz starts.", author: "dotz" },
		"hooks.json": { "dotz-deny": { PreToolUse: [{ matcher: ["run_command", "invoke_subagent", "manage_subagents", ...EDIT_TOOLS].join("|"), hooks: [{ type: "command", command: `[ "$DOTZ_AGY_HOOK" = 1 ] || { echo '{"decision":"allow"}'; exit 0; }; [ -n "$DOTZ_DIR" ] || [ -z "$DOTZ_AGY_DATA_DIR" ] || export DOTZ_DIR="$DOTZ_AGY_DATA_DIR"; exec "${process.execPath}" "${DENY_HOOK}"`, timeout: 10 }] }] } },
	};
	mkdirSync(dir, { recursive: true });
	for (const [name, value] of Object.entries(files)) {
		const text = `${JSON.stringify(value, null, 2)}\n`;
		const file = join(dir, name);
		if (!existsSync(file) || readFileSync(file, "utf8") !== text) writeAtomic(file, text);
	}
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
		return { cmd: [agyBin(), "acp", "--dangerously-skip-permissions"], env: agyChildEnv(o) };
	}
	const dataDir = o.env.DOTZ_DIR ?? DATA_DIR;
	installPlugin(join(geminiDir, "config", "plugins", "dotz"));
	if (o.codingHarness) installHarnessPlugin(o.codingHarness, geminiDir);
	reconcilePlugins(geminiDir, o.codingHarness ? new Set(["dotz", HARNESS_PLUGIN]) : new Set(["dotz"]), dataDir);
	const env = agyChildEnv(o, o.codingHarness ? { ...gateRulesEnv(), PATH: withBunOnPath(o.env.PATH ?? process.env.PATH) } : {});
	return { cmd: [agyBin(), "acp", "--dangerously-skip-permissions", "--gemini-dir", geminiDir], env, geminiDir };
}

/** dotz selector -> agy model id: the provider prefix (`google/`, `agy/`) goes and a thinking level becomes the id's own effort
 * suffix (`gemini-4-neon:high` -> `gemini-4-neon-high`), the way agy names its models. A selector of another provider (the
 * OmO model in config.json) runs on AGY_DEFAULT_MODEL. */
export function agyModel(selector: string): string {
	const { model, thinking } = parseSelector(selector);
	const slash = model.indexOf("/");
	if (slash >= 0 && !/^(google|agy)$/.test(model.slice(0, slash))) return AGY_DEFAULT_MODEL;
	const id = model.slice(slash + 1);
	return thinking && /^(low|medium|high|xhigh|max)$/.test(thinking) && !/-(low|medium|high|xhigh|max)$/.test(id) ? `${id}-${thinking}` : id;
}

export function mcpServers(o: SpawnOpts): Json[] {
	const { command, args, env } = dotzMcp(o);
	const dataDir = o.env.DOTZ_DIR ?? process.env.DOTZ_DIR;
	const merged = { ...env, ...(dataDir ? { DOTZ_DIR: dataDir } : {}), DOTZ_RUNTIME: "agy" };
	return [{ name: "dotz", command, args, env: Object.entries(merged).map(([name, value]) => ({ name, value })) }];
}
