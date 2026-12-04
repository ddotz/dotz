// PreToolUse hook of the dotz agy plugin (installed by agy.ts as ~/.gemini/config/plugins/dotz): the same denies as
// claude-deny-hook.ts (built-in, RULES.md "## Blocked commands", feature folders, plugins, the locked code folder) on agy's
// run_command and file edits, in the agy processes dotz starts (the hook command in agy.ts installPlugin lets every other
// session through before this file runs). agy hands the reason back to the model as
// the failed tool call ("tool call denied by pre-tool hook: <reason>") and blocks the call itself when the hook exits non-zero
// or times out, so an error here blocks too. `decision` is required: an answer without one (`{}`) is a deny with no reason.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { codeLockReason } from "../codeguard.ts";
import { loadPlugins } from "../plugins.ts";
import { lockedCodeDir } from "../selfupdate-local.ts";
import { denyReason, HOOK_DEADLINE_MS } from "./claude-deny-hook.ts";

export const EDIT_TOOLS = ["write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file", "write_file", "create_file", "edit_notebook"];
const PATH_ARGS = ["TargetFile", "AbsolutePath", "FilePath", "Path"];
const RESTART_PENDING_FILE = "restart-pending.json";
const RESTART_HELD_FILE = "restart-held";
const RESTART_HOLD_LANE = "게이트웨이 재시작 대기 중: 새 task 워커는 띄우지 않아요. 지금 도는 워커가 끝나면 재시작돼요. 지금 상태와 남은 일을 짧게 보고하고(report.md에 남아요) 멈추세요. 재시작 뒤 이어서 하라는 메시지가 와요.";
const RESTART_HOLD_MAIN = "게이트웨이 재시작 대기 중: 새 task 워커와 세션은 띄우지 않아요. 지금 도는 워커가 끝나면 재시작돼요. 남은 일을 state.json open_tasks에 적고 멈추세요. 재시작 뒤 이어서 해요.";

type Call = { name?: string; args?: Record<string, unknown> };

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

function restartHoldReason(dataDir: string, lane?: string): string | undefined {
	let pid: unknown;
	try {
		pid = (JSON.parse(readFileSync(join(dataDir, RESTART_PENDING_FILE), "utf8")) as { pid?: unknown })?.pid;
	} catch {
		return undefined;
	}
	if (typeof pid !== "number" || !isPidAlive(pid)) return undefined;
	const held = lane ? join(dataDir, "lanes", lane, RESTART_HELD_FILE) : join(dataDir, RESTART_HELD_FILE);
	if (existsSync(dirname(held))) {
		const tmp = `${held}.tmp`;
		writeFileSync(tmp, `${new Date().toISOString()}\n`);
		renameSync(tmp, held);
	}
	return lane ? RESTART_HOLD_LANE : RESTART_HOLD_MAIN;
}

export async function agyDenyReason(call: Call, cwd: string, dataDir: string, lane = process.env.DOTZ_LANE): Promise<string | undefined> {
	if (call.name === "invoke_subagent") return restartHoldReason(dataDir, lane);
	const args = call.args ?? {};
	const locked = lockedCodeDir(dataDir);
	if (call.name === "run_command") {
		const command = String(args.CommandLine ?? "");
		const at = typeof args.Cwd === "string" ? resolve(cwd, args.Cwd) : cwd;
		const lock = locked ? codeLockReason("bash", { command, cwd: at }, at, locked) : undefined;
		if (lock) return lock;
		await loadPlugins(dataDir);
		return denyReason(command, dataDir, at);
	}
	if (!locked || !EDIT_TOOLS.includes(call.name ?? "")) return undefined;
	const raw = PATH_ARGS.map(k => args[k]).find(v => typeof v === "string");
	return typeof raw === "string" ? codeLockReason("write", { path: isAbsolute(raw) ? raw : resolve(cwd, raw) }, cwd, locked) : undefined;
}

if (import.meta.main) {
	const deny = (reason: string) => {
		console.log(JSON.stringify({ decision: "deny", reason }));
		process.exit(0);
	};
	setTimeout(() => deny("dotz could not check this command in time, so it is blocked. Report it if the task needs it."), HOOK_DEADLINE_MS);
	try {
		const input = JSON.parse(await Bun.stdin.text()) as { cwd?: string; toolCall?: Call };
		const reason = await agyDenyReason(input.toolCall ?? {}, input.cwd ?? process.cwd(), process.env.DOTZ_DIR || process.env.DOTZ_AGY_DATA_DIR || join(homedir(), ".dotz"));
		if (reason) deny(reason);
		console.log(JSON.stringify({ decision: "allow" }));
		process.exit(0);
	} catch (e) {
		deny(`dotz could not check this command (${e instanceof Error ? e.message : e}), so it is blocked. Report it if the task needs it.`);
	}
}
