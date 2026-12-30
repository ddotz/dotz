// PreToolUse hook of the dotz agy plugin (installed by agy.ts as ~/.gemini/config/plugins/dotz): the same denies as
// claude-deny-hook.ts (built-in, RULES.md "## Blocked commands", feature folders, plugins, the locked code folder) on agy's
// run_command and file edits, in the agy processes dotz starts (the hook command in agy.ts installPlugin lets every other
// session through before this file runs). agy hands the reason back to the model as
// the failed tool call ("tool call denied by pre-tool hook: <reason>") and blocks the call itself when the hook exits non-zero
// or times out, so an error here blocks too. `decision` is required: an answer without one (`{}`) is a deny with no reason.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isOutboundZeleMutation } from "../codeguard.ts";
import { decodedArg, EDIT_TOOLS, latestSubagentContextTokens, readTailLines, subagentCtxHardLimit, subagentCtxWarnLimit } from "./agy-subagent-tail.ts";

const HOOK_DEADLINE_MS = 8000;
const PLUGIN_FILE_RE = /\.(ts|js)$/;
const IGNORED_PLUGIN_RE = /\.(test|d)\.(ts|js)$/;
let denyPluginsTouched = false;

function hasPluginFiles(dataDir: string): boolean {
	try {
		return readdirSync(join(dataDir, "custom", "plugins")).some(f => PLUGIN_FILE_RE.test(f) && !IGNORED_PLUGIN_RE.test(f) && !f.startsWith("."));
	} catch (e) {
		return Boolean(e) && false;
	}
}

export { EDIT_TOOLS };
const EDIT_TOOL_SET = new Set(EDIT_TOOLS);
const GUARDED_TOOLS = new Set(["invoke_subagent", "manage_subagents", "manage_task", "run_command", ...EDIT_TOOLS]);
const PATH_ARGS = ["TargetFile", "AbsolutePath", "FilePath", "Path"];
const RESTART_PENDING_FILE = "restart-pending.json";
const RESTART_HELD_FILE = "restart-held";
const RESTART_HOLD_LANE = "게이트웨이 재시작 대기 중: 새 task 워커는 띄우지 않아요. 지금 도는 워커가 끝나면 재시작돼요. 지금 상태와 남은 일을 짧게 보고하고(report.md에 남아요) 멈추세요. 재시작 뒤 이어서 하라는 메시지가 와요.";
const RESTART_HOLD_MAIN = "게이트웨이 재시작 대기 중: 새 task 워커와 세션은 띄우지 않아요. 지금 도는 워커가 끝나면 재시작돼요. 남은 일을 state.json open_tasks에 적고 멈추세요. 재시작 뒤 이어서 해요.";
const SUBAGENT_POLL_DENY = "서브에이전트가 끝나면 시스템이 자동으로 깨워 줍니다. list로 폴링하지 말고 [later]로 대기하거나 다른 작업을 이어가세요.";
const TASK_POLL_DENY = "백그라운드 작업이 끝나면 시스템이 자동으로 깨워 줍니다. manage_task status로 반복 폴링하지 말고 턴을 끝내 대기하거나 NotificationTimeoutSeconds를 사용하세요.";
const TASK_POLL_WINDOW_MS = 60_000;
const TASK_POLL_TTL_MS = 5 * 60_000;
const TASK_POLL_FILE = "agy-task-poll.json";
const SUBAGENT_CTX_WARN_TTL_MS = 2 * 60 * 60_000;
const SUBAGENT_CTX_WARN_DIR = "agy-subagent-ctx-warn";
const SUBAGENT_CTX_TAIL_BYTES = 32_768;
const PARALLEL_SUBAGENT_MAX = 2;
const PARALLEL_SUBAGENT_DENY =
	"같은 턴에서 invoke_subagent를 3개 이상 병렬로 띄우면 워커별 개별 완료 알림으로 [later] 헛깨움이 반복돼요. 3개 이상 병렬 팬아웃은 run_workflow(parallel)로 묶어 한 번에 완료 알림을 받으세요. (서로 독립된 2개 병렬이나 먼저 끝난 결과를 즉시 보고해야 하는 경우는 invoke_subagent 가능)";
const PARALLEL_SUBAGENT_TAIL_BYTES = 65_536;
const PARALLEL_SUBAGENT_BURST_MS = 5_000;
const PARALLEL_SUBAGENT_TTL_MS = 5 * 60_000;
const PARALLEL_SUBAGENT_DIR = "agy-subagent-turn";
const PARALLEL_SUBAGENT_EXEMPT_TYPES = new Set(["image-generator"]);
const CREATED_SUBAGENT_RE = /^(?:(?:Created|Completed) At:[^\n]*\n)*Created the following subagent:/;
const subagentCtxWarnDeny = (curK: number, capK: number) =>
	`서브에이전트 컨텍스트가 ${curK}K로 상한(${capK}K)을 넘었어요. 새 탐색을 멈추고 지금까지의 수정·검증을 마무리하거나 현재 상태와 남은 일을 부모에게 보고한 뒤 새 워커로 넘기세요. (마무리·검증 호출은 다음 호출부터 계속할 수 있어요)`;
const subagentCtxHardDeny = (curK: number, capK: number) =>
	`서브에이전트 컨텍스트가 ${curK}K로 강제 상한(${capK}K)에 도달했어요. 추가 실행·수정은 차단됩니다. 지금 상태·변경 파일·남은 일을 부모에게 보고하고 종료하세요.`;
const subagentModelDeny = (raw: string) =>
	`invoke_subagent의 Model에 "${raw}"(flash_lite/flash/pro 등 추상 티어)를 지정할 수 없어요. 현재 세션 모델을 그대로 쓰려면 Model을 생략하거나 "inherit"로 호출하세요. 오너가 특정 모델(예: neon high)을 지정한 작업이면 dotz_lane launch에 정확한 model과 owner_message를 지정해 실행하세요.`;
const SLEEP_DENY = "단독 sleep으로 대기하지 마세요. 백그라운드 작업·서브에이전트는 끝나면 시스템이 자동으로 깨워 주며, 정해진 시간 대기가 필요하면 schedule 도구를 사용하세요.";
const CURL_TIMEOUT_DENY = "비-로컬 curl 호출에는 --max-time <초> (또는 -m <초>) 타임아웃을 지정하세요. (예: curl --max-time 15 ...)";
const CROSS_WORKER_READONLY_DENY = "읽기 전용 크로스 워커(readonly)에서는 파일을 수정하거나 생성할 수 없어요.";
const SUBAGENT_EXT_MUTATION_DENY =
	"Blocked by dotz: subagents and cross-workers cannot run irreversible outbound mail or calendar mutations; prepare a draft and return it to the orchestrator.";
const SLEEP_DURATION = /^(?:\d+(?:\.\d+)?|\.\d+|infinity)[smhd]?$/i;
const LOOPBACK_URL = /^(?:(?:https?|ftp):\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::(?:\d+|\$\{?[A-Za-z_]\w*\}?))?(?:[/?#]|$)/i;
const CURL_SHORT_WITH_ARG = new Set(["A", "b", "c", "d", "D", "e", "E", "F", "H", "K", "m", "o", "r", "T", "u", "w", "x", "X", "z"]);
const CURL_LONG_WITH_ARG = new Set([
	"--header", "--request", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii",
	"--json", "--form", "--form-string", "--output", "--user", "--user-agent", "--cookie", "--cookie-jar",
	"--dump-header", "--referer", "--proxy", "--write-out", "--connect-timeout", "--max-time", "--retry",
	"--retry-delay", "--retry-max-time", "--resolve", "--cacert", "--cert", "--key", "--config",
	"--unix-socket", "--abstract-unix-socket", "--oauth2-bearer", "--aws-sigv4", "--interface", "--noproxy",
]);
const FIND_SIDE_EFFECT_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete"]);
const VERSION_OR_HELP_FLAGS = new Set(["--version", "-V", "--help"]);

type Call = { name?: string; args?: Record<string, unknown> };
type ShellToken = { value: string; quoted: boolean };
type ShellParse = { segments: ShellToken[][]; hasCompoundOrRedir: boolean };

function parseShellSegments(command: string): ShellParse {
	const segments: ShellToken[][] = [];
	let seg: ShellToken[] = [];
	let cur = "";
	let hasToken = false;
	let quoted = false;
	let quote: "'" | '"' | null = null;
	let hasCompoundOrRedir = false;
	let skipNextToken = false;
	let pendingHeredoc: { stripTabs: boolean } | null = null;
	const heredocs: { delim: string; stripTabs: boolean }[] = [];

	const flushToken = () => {
		if (!hasToken) return;
		if (pendingHeredoc) {
			heredocs.push({ delim: cur, stripTabs: pendingHeredoc.stripTabs });
			pendingHeredoc = null;
		} else if (skipNextToken) {
			skipNextToken = false;
		} else {
			seg.push({ value: cur, quoted });
		}
		cur = "";
		hasToken = false;
		quoted = false;
	};

	const flushSeg = () => {
		flushToken();
		if (seg.length) {
			segments.push(seg);
			seg = [];
		}
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (quote === "'") {
			if (ch === "'") quote = null;
			else cur += ch;
			continue;
		}

		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\" && next !== undefined) {
				if (next === "\n") {
					i++;
				} else if (next === '"' || next === "\\" || next === "$" || next === "`") {
					cur += next;
					i++;
				} else {
					cur += ch + next;
					i++;
				}
			} else {
				if ((ch === "$" && next === "(") || ch === "`") hasCompoundOrRedir = true;
				cur += ch;
			}
			continue;
		}

		if (ch === "\\" && next !== undefined) {
			if (next === "\n") {
				i++;
				continue;
			}
			cur += next;
			hasToken = true;
			quoted = true;
			i++;
			continue;
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			quoted = true;
			continue;
		}

		if (ch === "#" && !hasToken) {
			while (i < command.length && command[i] !== "\n") i++;
			i--;
			continue;
		}

		if (ch === " " || ch === "\t" || ch === "\r") {
			flushToken();
			continue;
		}

		if (ch === "\n") {
			flushSeg();
			while (heredocs.length > 0 && i < command.length) {
				const h = heredocs.shift()!;
				while (i < command.length) {
					const start = i + 1;
					const nl = command.indexOf("\n", start);
					const end = nl === -1 ? command.length : nl;
					const rawLine = command.slice(start, end);
					const check = h.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
					i = nl === -1 ? command.length : nl;
					if (check === h.delim) break;
				}
			}
			continue;
		}

		if (ch === ";" || ch === "|" || ch === "&") {
			hasCompoundOrRedir = true;
			if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) {
				flushSeg();
				i++;
				continue;
			}
			if (ch === "&" && next === ">") {
				flushToken();
				skipNextToken = true;
				i += command[i + 2] === ">" ? 2 : 1;
				continue;
			}
			flushSeg();
			continue;
		}

		if (ch === "(" || ch === ")" || ch === "`" || (ch === "$" && next === "(")) {
			hasCompoundOrRedir = true;
			flushSeg();
			if (ch === "$" && next === "(") i++;
			continue;
		}

		if (ch === ">" || ch === "<") {
			hasCompoundOrRedir = true;
			if (hasToken && !quoted && /^\d+$/.test(cur)) {
				cur = "";
				hasToken = false;
			} else {
				flushToken();
			}
			if (ch === "<" && next === "<") {
				if (command[i + 2] === "<") {
					skipNextToken = true;
					i += 2;
				} else {
					const stripTabs = command[i + 2] === "-";
					pendingHeredoc = { stripTabs };
					i += stripTabs ? 2 : 1;
				}
				continue;
			}
			if ((ch === ">" && (next === ">" || next === "|")) || (ch === "<" && next === ">") || next === "&") {
				skipNextToken = true;
				i++;
				continue;
			}
			if (next === "(") {
				flushSeg();
				i++;
				continue;
			}
			skipNextToken = true;
			continue;
		}

		cur += ch;
		hasToken = true;
	}

	flushSeg();
	return { segments, hasCompoundOrRedir };
}

function commandHead(seg: ShellToken[]): { cmd: string; args: ShellToken[] } | undefined {
	let i = 0;
	while (i < seg.length && !seg[i]!.quoted && /^[A-Za-z_]\w*=/.test(seg[i]!.value)) i++;
	while (i < seg.length && (seg[i]!.value === "command" || seg[i]!.value === "env")) {
		i++;
		while (i < seg.length && !seg[i]!.quoted && /^[A-Za-z_]\w*=/.test(seg[i]!.value)) i++;
	}
	if (i >= seg.length) return undefined;
	const raw = seg[i]!.value;
	const cmd = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
	return { cmd, args: seg.slice(i + 1) };
}

function isUnboundedNonLocalCurl(args: ShellToken[]): boolean {
	let hasTimeout = false;
	let isLocalSocket = false;
	let endOfOpts = false;
	const targets: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!.value;
		if (!endOfOpts && a === "--") {
			endOfOpts = true;
			continue;
		}
		if (!endOfOpts && a.startsWith("--")) {
			const eq = a.indexOf("=");
			const flag = eq >= 0 ? a.slice(0, eq) : a;
			const inlineVal = eq >= 0 ? a.slice(eq + 1) : undefined;
			if (flag === "--version" || flag === "--help") return false;
			if (flag === "--max-time") {
				hasTimeout = true;
				if (inlineVal === undefined) i++;
				continue;
			}
			if (flag === "--unix-socket" || flag === "--abstract-unix-socket") {
				isLocalSocket = true;
				if (inlineVal === undefined) i++;
				continue;
			}
			if (flag === "--url") {
				const url = inlineVal ?? args[++i]?.value;
				if (url) targets.push(url);
				continue;
			}
			if (CURL_LONG_WITH_ARG.has(flag) && inlineVal === undefined) i++;
			continue;
		}
		if (!endOfOpts && a.startsWith("-") && a.length > 1) {
			let tookNext = false;
			for (let j = 1; j < a.length; j++) {
				const f = a[j]!;
				if (f === "V" || f === "h") return false;
				if (CURL_SHORT_WITH_ARG.has(f)) {
					if (f === "m") hasTimeout = true;
					if (j === a.length - 1) tookNext = true;
					break;
				}
			}
			if (tookNext) i++;
			continue;
		}
		targets.push(a);
	}
	if (hasTimeout || isLocalSocket || targets.length === 0) return false;
	return targets.some(t => !/^file:\/\//i.test(t) && !LOOPBACK_URL.test(t));
}

function agyCommandHygieneReason(command: string, allowShellSearch = false): string | undefined {
	const parsed = parseShellSegments(command);
	if (!parsed.hasCompoundOrRedir && parsed.segments.length === 1) {
		const head = commandHead(parsed.segments[0]!);
		if (head) {
			if (head.cmd === "sleep" && head.args.length > 0 && head.args.every(a => SLEEP_DURATION.test(a.value))) return SLEEP_DENY;
			if (!allowShellSearch && !head.args.some(a => VERSION_OR_HELP_FLAGS.has(a.value))) {
				if (head.cmd === "rg") {
					return head.args.some(a => a.value === "--files")
						? "단독 셸 파일 목록 명령(rg --files) 대신 mcp_dotz_dotz_find 도구를 사용하세요."
						: "단독 셸 검색 명령(rg) 대신 mcp_dotz_dotz_search 도구를 사용하세요.";
				}
				if (head.cmd === "grep") return "단독 셸 검색 명령(grep) 대신 mcp_dotz_dotz_search 도구를 사용하세요.";
				if (head.cmd === "find" && !head.args.some(a => FIND_SIDE_EFFECT_FLAGS.has(a.value))) return "단독 셸 파일 검색 명령(find) 대신 mcp_dotz_dotz_find 도구를 사용하세요.";
				if (head.cmd === "ls") return "단독 셸 디렉터리 목록 명령(ls) 대신 mcp_dotz_dotz_find 도구(max_depth=1)를 사용하세요.";
			}
		}
	}
	for (const seg of parsed.segments) {
		const head = commandHead(seg);
		if (head?.cmd === "curl" && isUnboundedNonLocalCurl(head.args)) return CURL_TIMEOUT_DENY;
	}
	return undefined;
}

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
		const tmp = `${held}.${process.pid}.tmp`;
		writeFileSync(tmp, `${new Date().toISOString()}\n`);
		renameSync(tmp, held);
	}
	return lane ? RESTART_HOLD_LANE : RESTART_HOLD_MAIN;
}

const ABSTRACT_SUBAGENT_MODEL = /^(?:flash_lite|flash|pro)$/i;

function parseAllowedWorkerModels(raw: string | undefined): string[] {
	if (!raw?.trim()) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map(x => x.trim()) : [];
	} catch {
		// malformed env falls back to strict inherit-only
		return [];
	}
}

function subagentModelDenyReason(args?: Record<string, unknown>, allowedRaw = process.env.DOTZ_AGY_WORKER_MODELS): string | undefined {
	const raw = args?.Model ?? args?.model;
	if (raw === undefined || raw === null) return undefined;
	const value = String(raw).trim();
	if (!value || value.toLowerCase() === "inherit") return undefined;
	if (ABSTRACT_SUBAGENT_MODEL.test(value)) return subagentModelDeny(value);
	const allowed = parseAllowedWorkerModels(allowedRaw);
	if (allowed.some(a => a.toLowerCase() === value.toLowerCase())) return undefined;
	if (allowed.length) {
		return `invoke_subagent의 Model "${value}"은(는) 허용된 워커 라우트(${allowed.map(a => `"${a}"`).join(", ")}, "inherit")에 없어요. 배정된 라우트 모델 또는 "inherit"만 사용하세요.`;
	}
	return subagentModelDeny(value);
}

function taskPollDenyReason(args: Record<string, unknown>, dataDir: string, now = Date.now()): string | undefined {
	const action = String(args.Action ?? args.action ?? "").trim().toLowerCase();
	if (action !== "status") return undefined;
	const taskId = String(args.TaskId ?? args.taskId ?? "").trim() || "_";
	const file = join(dataDir, "state", TASK_POLL_FILE);
	let seen: Record<string, number> = {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		if (raw && typeof raw === "object") {
			for (const [k, v] of Object.entries(raw)) {
				if (typeof v === "number" && now - v < TASK_POLL_TTL_MS) seen[k] = v;
			}
		}
	} catch {}
	const prev = seen[taskId];
	if (typeof prev === "number" && now - prev < TASK_POLL_WINDOW_MS) return TASK_POLL_DENY;
	seen[taskId] = now;
	try {
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(seen));
		renameSync(tmp, file);
	} catch {}
	return undefined;
}

function subagentTranscriptPath(conversationId: string, dataDir: string, lane?: string, geminiDir?: string): string {
	const rel = join("antigravity-cli", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
	if (geminiDir) return join(geminiDir, rel);
	if (lane) {
		const laneTx = join(dataDir, "lanes", lane, "agy", rel);
		if (existsSync(laneTx)) return laneTx;
	}
	return join(process.env.AGY_GEMINI_DIR || join(homedir(), ".gemini"), rel);
}

function pruneWarnLocks(dir: string, now: number): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	if (names.length <= 16) return;
	for (const name of names) {
		if (!name.endsWith(".lock")) continue;
		const full = join(dir, name);
		try {
			const raw = readFileSync(full, "utf8").trim();
			const ts = raw ? Number(raw) : statSync(full).mtimeMs;
			if (Number.isFinite(ts) && now - ts >= SUBAGENT_CTX_WARN_TTL_MS) unlinkSync(full);
		} catch {
			continue;
		}
	}
}

function claimSubagentCtxWarn(dataDir: string, conversationId: string, now: number): boolean {
	const dir = join(dataDir, "state", SUBAGENT_CTX_WARN_DIR);
	const safe = conversationId.replace(/[^A-Za-z0-9_.-]/g, "_");
	const file = join(dir, `${safe}.lock`);
	try {
		mkdirSync(dir, { recursive: true });
	} catch {
		return true;
	}
	try {
		const fd = openSync(file, "wx");
		try {
			writeSync(fd, String(now));
		} finally {
			closeSync(fd);
		}
		pruneWarnLocks(dir, now);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") return true;
	}
	let prev = Number.NaN;
	try {
		const raw = readFileSync(file, "utf8").trim();
		prev = raw ? Number(raw) : now;
	} catch {
		return false;
	}
	if (Number.isFinite(prev) && now - prev < SUBAGENT_CTX_WARN_TTL_MS) return false;
	try {
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, String(now));
		renameSync(tmp, file);
	} catch {
		return false;
	}
	return true;
}

function subagentCtxWarnReason(
	conversationId: string | undefined,
	dataDir: string,
	lane?: string,
	geminiDir?: string,
	now = Date.now(),
	ctxWarnLimit = subagentCtxWarnLimit(),
	ctxHardLimit = Math.max(ctxWarnLimit, subagentCtxHardLimit()),
): string | undefined {
	if (!conversationId) return undefined;
	const transcript = subagentTranscriptPath(conversationId, dataDir, lane, geminiDir);
	const tail = readTailLines(transcript, SUBAGENT_CTX_TAIL_BYTES);
	if (!tail?.lines.length) return undefined;
	const ctxTokens = latestSubagentContextTokens(tail.lines);
	if (ctxTokens === undefined || ctxTokens < ctxWarnLimit) return undefined;
	if (ctxTokens >= ctxHardLimit) return subagentCtxHardDeny(Math.round(ctxTokens / 1000), Math.round(ctxHardLimit / 1000));
	if (!claimSubagentCtxWarn(dataDir, conversationId, now)) return undefined;
	return subagentCtxWarnDeny(Math.round(ctxTokens / 1000), Math.round(ctxWarnLimit / 1000));
}

type TurnGroup = { nonExemptCalls: number; exemptCalls: number; created: number; settled: number; totalCalls: number };

function subagentTypeName(args?: Record<string, unknown>): string {
	const raw = decodedArg(args?.TypeName ?? args?.typeName);
	return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function isParallelExemptSubagent(args?: Record<string, unknown>): boolean {
	return PARALLEL_SUBAGENT_EXEMPT_TYPES.has(subagentTypeName(args));
}

function pruneBurstLocks(dir: string, now: number): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	if (names.length <= 8) return;
	for (const name of names) {
		if (!name.endsWith(".lock")) continue;
		const full = join(dir, name);
		try {
			const raw = readFileSync(full, "utf8").trim();
			const ts = raw ? Number(raw) : statSync(full).mtimeMs;
			if (Number.isFinite(ts) && now - ts >= PARALLEL_SUBAGENT_TTL_MS) unlinkSync(full);
		} catch {
			continue;
		}
	}
}

function tryClaimBurstSlot(dir: string, file: string, now: number): boolean {
	try {
		const fd = openSync(file, "wx");
		try {
			writeSync(fd, String(now));
		} finally {
			closeSync(fd);
		}
		pruneBurstLocks(dir, now);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") return true;
	}
	let prev = Number.NaN;
	try {
		const raw = readFileSync(file, "utf8").trim();
		prev = raw ? Number(raw) : now;
	} catch {
		return true;
	}
	if (Number.isFinite(prev) && now - prev < PARALLEL_SUBAGENT_BURST_MS) return false;
	try {
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, String(now));
		renameSync(tmp, file);
	} catch {
		return true;
	}
	return true;
}

function claimParallelTurnBurst(dataDir: string, key: string, now: number, maxSlots: number): boolean {
	if (maxSlots <= 0) return true;
	const dir = join(dataDir, "state", PARALLEL_SUBAGENT_DIR);
	const safe = key.replace(/[^A-Za-z0-9_.-]/g, "_");
	try {
		mkdirSync(dir, { recursive: true });
	} catch {
		return false;
	}
	for (let slot = 0; slot < maxSlots; slot++) {
		if (tryClaimBurstSlot(dir, join(dir, `${safe}.${slot}.lock`), now)) return false;
	}
	return true;
}

function parallelSubagentDenyReason(
	args: Record<string, unknown> | undefined,
	conversationId: string | undefined,
	dataDir: string,
	lane: string | undefined,
	isSubagent: boolean,
	isCrossWorker: boolean,
	geminiDir: string | undefined,
	now: number,
): string | undefined {
	if (lane || isSubagent || isCrossWorker || !conversationId) return undefined;
	if (isParallelExemptSubagent(args)) return undefined;
	const transcript = subagentTranscriptPath(conversationId, dataDir, lane, geminiDir);
	const tail = readTailLines(transcript, PARALLEL_SUBAGENT_TAIL_BYTES);
	const parsed: { step: Record<string, unknown>; endBytes: number }[] = [];
	if (tail) {
		for (const entry of tail.lines) {
			try {
				parsed.push({ step: JSON.parse(entry.raw) as Record<string, unknown>, endBytes: entry.endBytes });
			} catch {
				continue;
			}
		}
	}
	let turnStart = 0;
	let boundaryBytes = 0;
	for (let i = parsed.length - 1; i >= 0; i--) {
		const t = parsed[i]!.step.type;
		if (t === "USER_INPUT" || t === "SYSTEM_MESSAGE") {
			turnStart = i + 1;
			boundaryBytes = parsed[i]!.endBytes;
			break;
		}
	}
	const groups: TurnGroup[] = [];
	for (let i = turnStart; i < parsed.length; i++) {
		const step = parsed[i]!.step;
		if (step.type === "PLANNER_RESPONSE") {
			const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as Call[]) : [];
			let nonExemptCalls = 0;
			let exemptCalls = 0;
			for (const c of calls) {
				if (c.name !== "invoke_subagent") continue;
				if (isParallelExemptSubagent(c.args)) exemptCalls++;
				else nonExemptCalls++;
			}
			groups.push({ nonExemptCalls, exemptCalls, created: 0, settled: 0, totalCalls: calls.length });
		} else if (step.type === "GENERIC" && groups.length > 0) {
			const g = groups.at(-1)!;
			g.settled++;
			const status = String(step.status ?? "").toUpperCase();
			if (status !== "ERROR" && status !== "CANCELED" && status !== "CANCELLED" && CREATED_SUBAGENT_RE.test(String(step.content ?? ""))) {
				g.created++;
			}
		}
	}
	const last = groups.at(-1);
	const inFlight = Boolean(last && last.nonExemptCalls > 0 && last.settled < last.totalCalls);
	const completed = inFlight ? groups.slice(0, -1) : groups;
	let priorCreated = 0;
	for (const g of completed) {
		priorCreated += Math.max(0, Math.min(g.nonExemptCalls, g.created - g.exemptCalls));
	}
	const currentBatch = inFlight ? last!.nonExemptCalls : 1;
	if (priorCreated + currentBatch > PARALLEL_SUBAGENT_MAX) return PARALLEL_SUBAGENT_DENY;
	if (!inFlight && claimParallelTurnBurst(dataDir, `${conversationId}:${boundaryBytes}:${priorCreated}`, now, PARALLEL_SUBAGENT_MAX - priorCreated)) {
		return PARALLEL_SUBAGENT_DENY;
	}
	return undefined;
}

function rulesDenyReason(command: string, dataDir: string): string | undefined {
	const rules = join(dataDir, "RULES.md");
	if (!existsSync(rules)) return undefined;
	const section = readFileSync(rules, "utf8").split(/^## Blocked commands\s*$/m)[1]?.split(/^## /m)[0] ?? "";
	for (const m of section.matchAll(/^- deny:\s*(.+)\s+\|\s+(.+?)\s*$/gm)) {
		try {
			if (new RegExp(m[1]!, "i").test(command)) return `Blocked by the owner's rule (${rules}): ${m[2]!.trim()}. Do not work around it; report it if the task needs it.`;
		} catch {
			continue;
		}
	}
	return undefined;
}

export async function agyDenyReason(
	call: Call,
	cwd: string,
	dataDir: string,
	lane = process.env.DOTZ_LANE,
	isSubagent = false,
	now = Date.now(),
	subagentCtx?: { conversationId?: string; geminiDir?: string; limit?: number; hardLimit?: number },
): Promise<string | undefined> {
	const name = call.name ?? "";
	if (process.env.DOTZ_NET_SESSION === "1") {
		const { netSessionBlock } = await import("../net-guard.ts");
		const netBlock = netSessionBlock(name, call.args);
		if (netBlock) return netBlock;
	}
	if (!GUARDED_TOOLS.has(name)) return undefined;
	const isCrossWorker = Boolean(process.env.DOTZ_CROSS_WORKER?.trim());
	if (name === "invoke_subagent") {
		return (
			restartHoldReason(dataDir, lane) ??
			subagentModelDenyReason(call.args) ??
			parallelSubagentDenyReason(call.args, subagentCtx?.conversationId, dataDir, lane, isSubagent, isCrossWorker, subagentCtx?.geminiDir, now)
		);
	}
	if (name === "manage_subagents") {
		if (lane) return undefined;
		const action = String(call.args?.Action ?? call.args?.action ?? "").trim().toLowerCase();
		return action === "list" ? SUBAGENT_POLL_DENY : undefined;
	}
	if (name === "manage_task") return taskPollDenyReason(call.args ?? {}, dataDir, now);
	const args = call.args ?? {};
	const checkSubagentCtx = () =>
		isSubagent && subagentCtx?.conversationId
			? subagentCtxWarnReason(subagentCtx.conversationId, dataDir, lane, subagentCtx.geminiDir, now, subagentCtx.limit, subagentCtx.hardLimit)
			: undefined;
	if (name === "run_command") {
		const command = String(args.CommandLine ?? "");
		const at = typeof args.Cwd === "string" ? resolve(cwd, args.Cwd) : cwd;
		const [{ lockedCodeDir }, { prepareCommitIdentity, publicPostDeny, systemDeny }, { projectWriteBlock }, { blockedByFeatures }] = await Promise.all([
			import("../selfupdate-local.ts"),
			import("../systemdeny.ts"),
			import("../project-write-guard.ts"),
			import("../featuredirs.ts"),
		]);
		const locked = lockedCodeDir(dataDir);
		if (locked) {
			const { codeLockReason } = await import("../codeguard.ts");
			const lock = codeLockReason("bash", { command, cwd: at }, at, locked);
			if (lock) return lock;
		}
		const system = systemDeny(command);
		if (system) return `Blocked by dotz: ${system}.`;
		const projWrite = projectWriteBlock({ tool: "bash", input: { command }, cwd: at, dataDir });
		if (projWrite) return projWrite;
		const post = publicPostDeny(command, dataDir, at);
		if (post) return `Blocked by dotz: ${post}.`;
		if (denyPluginsTouched || hasPluginFiles(dataDir)) {
			denyPluginsTouched = true;
			const { loadDenyPlugins, pluginDeny } = await import("../plugins.ts");
			await loadDenyPlugins(dataDir);
			const plugin = pluginDeny(command, dataDir);
			if (plugin) return plugin;
		}
		const rule = rulesDenyReason(command, dataDir);
		if (rule) return rule;
		const feature = blockedByFeatures(dataDir, command);
		if (feature) return `Blocked by the owner's feature (${join(dataDir, "features", feature.id, "feature.md")}): ${feature.reason}. Do not work around it; report it if the task needs it.`;
		const prepared = prepareCommitIdentity(command, dataDir, at);
		if (prepared) return `Blocked by dotz: ${prepared}`;
		if ((isSubagent || isCrossWorker) && isOutboundZeleMutation(command)) return SUBAGENT_EXT_MUTATION_DENY;
		return agyCommandHygieneReason(command, isSubagent || isCrossWorker) ?? checkSubagentCtx();
	}
	if (!EDIT_TOOL_SET.has(name)) return undefined;
	if (process.env.DOTZ_CROSS_WORKER_MODE === "readonly") return CROSS_WORKER_READONLY_DENY;
	const [{ projectWriteBlock }, { lockedCodeDir }] = await Promise.all([import("../project-write-guard.ts"), import("../selfupdate-local.ts")]);
	const projWrite = projectWriteBlock({ tool: name, input: args, cwd, dataDir, lane });
	if (projWrite) return projWrite;
	const locked = lockedCodeDir(dataDir);
	if (locked) {
		const raw = PATH_ARGS.map(k => args[k]).find(v => typeof v === "string");
		if (typeof raw === "string") {
			const { codeLockReason } = await import("../codeguard.ts");
			const lock = codeLockReason("write", { path: isAbsolute(raw) ? raw : resolve(cwd, raw) }, cwd, locked);
			if (lock) return lock;
		}
	}
	return checkSubagentCtx();
}

if (import.meta.main) {
	const deny = (reason: string) => {
		console.log(JSON.stringify({ decision: "deny", reason }));
		process.exit(0);
	};
	setTimeout(() => deny("dotz could not check this command in time, so it is blocked. Report it if the task needs it."), HOOK_DEADLINE_MS);
	try {
		const input = JSON.parse(await Bun.stdin.text()) as { cwd?: string; toolCall?: Call; conversationId?: string; rootConversationId?: string };
		if (process.env.DOTZ_NET_SESSION !== "1" && !GUARDED_TOOLS.has(input.toolCall?.name ?? "")) {
			console.log(JSON.stringify({ decision: "allow" }));
			process.exit(0);
		}
		const isSubagent = Boolean(input.conversationId && input.rootConversationId && input.conversationId !== input.rootConversationId);
		const reason = await agyDenyReason(
			input.toolCall ?? {},
			input.cwd ?? process.cwd(),
			process.env.DOTZ_DIR || process.env.DOTZ_AGY_DATA_DIR || join(homedir(), ".dotz"),
			process.env.DOTZ_LANE,
			isSubagent,
			Date.now(),
			input.conversationId ? { conversationId: input.conversationId } : undefined,
		);
		if (reason) deny(reason);
		console.log(JSON.stringify({ decision: "allow" }));
		process.exit(0);
	} catch (e) {
		deny(`dotz could not check this command (${e instanceof Error ? e.message : e}), so it is blocked. Report it if the task needs it.`);
	}
}
