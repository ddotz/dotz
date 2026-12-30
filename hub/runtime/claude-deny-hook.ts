// PreToolUse hook that Claude Code runs before every Bash call (and file edit/write, only refused under an install's locked code folder: hub/codeguard.ts) (wired by claude.ts through a per-run --settings file).
// It applies dotz's built-in denies (hub/systemdeny.ts), the owner's RULES.md "## Blocked commands" lines
// (`- deny: <regex> | <reason>`) and the deny lists of the feature folders, the same matching the omp extension does
// (extension/index.ts `blockedBy`, featuredirs.ts) and the custom plugins' `deny` hooks (hub/plugins.ts), on the command text. Blocking = exit code 2 with the reason on
// stderr, which Claude Code hands back to the model as the tool result. The process runs with
// --permission-mode bypassPermissions, so this hook is the only guard and fails closed: input it cannot read, an error,
// or no answer within HOOK_DEADLINE_MS (below the hook timeout Claude Code is given, after which it would let the call
// through) blocks the call; a crash that exits with another code is turned into a block by the hook command in
// claude.ts. A single bad regex in RULES.md is skipped like the omp extension skips it.
// Pure fs + featuredirs.ts, so each Bash call starts a light bun process.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { codeLockReason, isOutboundZeleMutation, netSessionBlock } from "../codeguard.ts";
import { projectWriteBlock } from "../project-write-guard.ts";
import { lockedCodeDir } from "../selfupdate-local.ts";

const localRequire = createRequire(import.meta.url);
const PLUGIN_FILE_RE = /\.(ts|js)$/;
const IGNORED_PLUGIN_RE = /\.(test|d)\.(ts|js)$/;

function hasPluginFiles(dataDir: string): boolean {
	try {
		return readdirSync(join(dataDir, "custom", "plugins")).some(f => PLUGIN_FILE_RE.test(f) && !IGNORED_PLUGIN_RE.test(f) && !f.startsWith("."));
	} catch (e) {
		return Boolean(e) && false;
	}
}

export const BLOCK_EXIT_CODE = 2;
// Claude Code is told to wait 10 s (claude.ts writeSettings); the hook gives up and blocks before that.
export const HOOK_DEADLINE_MS = 8000;
export const CLAUDE_READONLY_BLOCKED_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export function readonlyDenyReason(toolName: string | undefined, mode = process.env.DOTZ_CROSS_WORKER_MODE): string | undefined {
	if (mode === "readonly" && toolName && CLAUDE_READONLY_BLOCKED_TOOLS.has(toolName)) {
		return `Blocked by dotz: cross-worker is running in readonly mode (${toolName} is disabled).`;
	}
	return undefined;
}

type ClaudeHookInput = {
	tool_name?: string;
	cwd?: string;
	tool_input?: Record<string, unknown>;
	agent_id?: string;
	agent_type?: string;
	transcript_path?: string;
};

function isClaudeSubagent(input?: Pick<ClaudeHookInput, "agent_id" | "agent_type" | "transcript_path">, env: NodeJS.ProcessEnv = process.env): boolean {
	if (typeof input?.agent_id === "string" && input.agent_id.trim().length > 0) return true;
	if (typeof input?.agent_type === "string" && input.agent_type.trim().length > 0) return true;
	if (typeof input?.transcript_path === "string" && /(?:^|[\\/])subagents[\\/]/i.test(input.transcript_path)) return true;
	return Boolean(env.CLAUDE_AGENT_ID?.trim() || env.CLAUDE_SUBAGENT === "1" || env.DOTZ_SUBAGENT === "1");
}

function fastBashDeny(command: string, dataDir: string, cwd: string, isSubagent: boolean): string | undefined {
	const { publicPostDeny, systemDeny } = localRequire("../systemdeny.ts") as typeof import("../systemdeny.ts");
	const system = systemDeny(command);
	if (system) return `Blocked by dotz: ${system}.`;
	if ((process.env.DOTZ_CROSS_WORKER || isSubagent) && isOutboundZeleMutation(command)) {
		return "Blocked by dotz: subagents and cross-workers cannot run irreversible outbound mail or calendar mutations; prepare a draft and return it to the orchestrator.";
	}
	const projWrite = projectWriteBlock({ tool: "bash", input: { command }, cwd, dataDir });
	if (projWrite) return projWrite;
	const post = publicPostDeny(command, dataDir, cwd);
	if (post) return `Blocked by dotz: ${post}.`;
	return undefined;
}

function tailBashDeny(command: string, dataDir: string, cwd: string): string | undefined {
	const rules = join(dataDir, "RULES.md");
	if (existsSync(rules)) {
		const section = readFileSync(rules, "utf8").split(/^## Blocked commands\s*$/m)[1]?.split(/^## /m)[0] ?? "";
		for (const m of section.matchAll(/^- deny:\s*(.+)\s+\|\s+(.+?)\s*$/gm)) {
			try {
				if (new RegExp(m[1], "i").test(command)) return `Blocked by the owner's rule (${rules}): ${m[2].trim()}. Do not work around it; report it if the task needs it.`;
			} catch {
				continue;
			}
		}
	}
	const { blockedByFeatures } = localRequire("../featuredirs.ts") as typeof import("../featuredirs.ts");
	const feature = blockedByFeatures(dataDir, command);
	if (feature) return `Blocked by the owner's feature (${join(dataDir, "features", feature.id, "feature.md")}): ${feature.reason}. Do not work around it; report it if the task needs it.`;
	const { prepareCommitIdentity } = localRequire("../systemdeny.ts") as typeof import("../systemdeny.ts");
	const prepared = prepareCommitIdentity(command, dataDir, cwd);
	return prepared && `Blocked by dotz: ${prepared}`;
}

export function denyReason(command: string, dataDir: string, cwd = process.cwd(), isSubagent = false): string | undefined {
	const fast = fastBashDeny(command, dataDir, cwd, isSubagent);
	if (fast) return fast;
	const { pluginDeny } = localRequire("../plugins.ts") as typeof import("../plugins.ts");
	const plugin = pluginDeny(command, dataDir);
	if (plugin) return plugin;
	return tailBashDeny(command, dataDir, cwd);
}

if (import.meta.main) {
	const deadline = setTimeout(() => {
		process.stderr.write("dotz could not check this command in time, so it is blocked. Report it if the task needs it.\n");
		process.exit(BLOCK_EXIT_CODE);
	}, Number(process.env.DOTZ_HOOK_DEADLINE_MS ?? HOOK_DEADLINE_MS));
	let reason: string | undefined;
	try {
		const input = JSON.parse(await Bun.stdin.text()) as ClaudeHookInput;
		reason = netSessionBlock(input.tool_name ?? "", input.tool_input) ?? readonlyDenyReason(input.tool_name);
		if (!reason) {
			const command = input.tool_name === "Bash" ? String(input.tool_input?.command ?? "") : "";
			const dataDir = process.env.DOTZ_DIR ?? join(homedir(), ".dotz");
			const locked = lockedCodeDir(dataDir);
			reason = locked && input.tool_name ? codeLockReason(input.tool_name, input.tool_input, input.cwd ?? process.cwd(), locked) : undefined;
			if (!reason && input.tool_name) {
				reason = projectWriteBlock({ tool: input.tool_name, input: input.tool_input, cwd: input.cwd ?? process.cwd(), dataDir });
			}
			if (command && !reason) {
				const cwd = input.cwd ?? process.cwd();
				const isSub = isClaudeSubagent(input);
				reason = fastBashDeny(command, dataDir, cwd, isSub);
				if (!reason && hasPluginFiles(dataDir)) {
					const { loadDenyPlugins, pluginDeny } = await import("../plugins.ts");
					await loadDenyPlugins(dataDir);
					reason = pluginDeny(command, dataDir);
				}
				if (!reason) reason = tailBashDeny(command, dataDir, cwd);
			}
		}
	} catch (e) {
		reason = `dotz could not check this command (${e instanceof Error ? e.message : e}), so it is blocked. Report it if the task needs it.`;
	}
	clearTimeout(deadline);
	if (reason) {
		process.stderr.write(`${reason}\n`);
		process.exit(BLOCK_EXIT_CODE);
	}
}
