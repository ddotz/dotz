// Repeated work and failed attempts over the last N days, measured from the session logs and hub.log with no model call. Ported from the
// one-off analysis scripts (sessions.py, wakes.py, ended.py) so a recurring dotz project can run it, wake a model only when a class grew,
// and then work on the biggest one. The gateway's only scheduled user is the nightly doctor (hub/doctor.ts), which keeps the baseline in its own store.
// usage: bun hub/failure-report.ts [--days 7] [--json] [--md <path>] [--check --state <file> [--grow-pct 25] [--min-tokens 1000000] [--min-count 10]]
//   no flag      prints the Korean table
//   --json       prints the full result
//   --md <path>  writes the Korean table to <path>
//   --check      watch mode: compares with the baseline in --state (first run, missing, corrupt or old-format file: baseline only, prints nothing),
//                prints one line per class whose SHARE grew past the threshold, biggest first, then replaces the baseline. Exit code stays 0 either way.
//                A busy day moves every absolute number, so the decision is by share: tokens / all tokens of the window, and for the classes that
//                carry no tokens (hub.log counters, model errors, whose failed turn is charged 0) count / assistant turns of the window. The floors
//                --min-tokens / --min-count apply to what the class cost beyond its old share, so they stay noise floors.
// A class' tokens are what its turns cost: a failed tool call is charged the tokens of the turn that issued it (split over that turn's calls),
// a cut worker its whole session (a worker that reached a normal stop and only failed on a later wake is finished; just the turns after that stop are the
// error class), a no-op wake the one turn it ran. Classes overlap (a cut worker also holds tool errors), so never add them up.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR, HOME, writeAtomic } from "./config.ts";
import { collectSessions, eachSessionEvent, sessionIdOf, type Src } from "./session-sources.ts";

export type Row = { name: string; count: number; tokens: number; share: number; chars?: number; noop?: number; lost?: number; top?: string; sample?: string };
type Entry = { count: number; tokens: number; chars: number; noop: number; lost: number; sample: string; tools: Map<string, number> };
type Tally = Map<string, Entry>;
export type Report = {
	generatedAt: string; days: number; since: string; files: { total: number; workers: number; skipped: number; emptyWorkers: number };
	tokens: number; turns: number; roles: Row[]; workers: Row[]; toolErrors: Row[]; repeats: Row[]; errorTurns: Row[]; toolOutput: Row[]; wakes: Row[]; hubLog: Row[]; lost: Row[];
	run: { ms: number; peakRssMb: number };
};

const DAY = 86400e3;
const FRESH_WORKER = "끝냄", CAP = "토큰 상한", ERR_CUT = "오류로 끊김", KILLED_WORKER = "취소됨", TOOL_CUT = "도구 도중 끊김";

// Tool error causes, first match wins: the anchored phrases of dotz's own guards come before the loose words of the runtimes.
const TOOL_ERR: [string, RegExp][] = [
	["얇은 브리프", /worker brief|done-condition|Acceptance:|Done when|brief rejected/i],
	["런타임 끊김", /token cap|INTERRUPTED|Operation aborted|\babort|cancel|interrupted/i],
	["컨텍스트 상한", /서브에이전트 컨텍스트가 \d+K로 (?:강제 )?상한\(/],
	["정책 차단", /Blocked by dotz|orchestrator-guard|budget gate|denied|not allowed|refused|forbidden|EACCES|EPERM|answers only|looks like a codename|isolated in the worktree|<tool_use_error>Blocked:|PreToolUse:\S+ hook error/i],
	["기한 초과", /timed? ?out|deadline|ETIMEDOUT/i],
	["입력 오류", /^Tool \S+ not found|oldText|exact text|did not match|must (?:exactly )?match|target content not found|not unique|no match|multiple matches|overlap|Validation failed|SyntaxError|TypeError|ReferenceError|is not a function|is not defined|EISDIR|identical content|conflicting shapes|must be |required|invalid|malformed|JSON Parse/i],
	["낡은 경로·선택자", /ENOENT|no such file|not found|does not exist|cannot find|unavailable|selector|locator|strict mode|no tab|No terminal session/i],
];
export const classifyToolError = (text: string): string => TOOL_ERR.find(([, re]) => re.test(text.slice(0, 400)))?.[0] ?? "기타";

const MODEL_ERR: [string, RegExp][] = [
	["429·한도", /429|rate.?limit|usage limit|quota/i], ["과부하·5xx", /overload|\b5\d\d\b|\binternal\b/i], ["중단", /abort|cancel/i],
	["프로세스·스트림", /exited|stream|socket|ECONN|connection|terminated|closed|EPIPE/i], ["시간 초과", /timeout|timed out/i], ["컨텍스트", /context|too long|prompt is too/i],
];
export const classifyModelError = (msg: string): string => MODEL_ERR.find(([, re]) => re.test(msg))?.[0] ?? "기타";

// What started a turn: a dotz inbox line, a runtime notification or the owner. The first words are enough to tell the sources apart.
const PREFIXES: [string, string][] = [["[keepalive", "keepalive"], ["[watch", "watch"], ["[schedule", "schedule"], ["[owner", "owner"], ["[dotz lane", "lane-brief"], ["[lane", "lane-report"], ["<system-reminder>", "sysreminder"], ["Background task", "bgtask"], ["[peer", "peer"]];
export function wakeOf(text: string): string {
	const m = text.match(/^\[dotz inbox\]\s*([^\s\]\n:]+)/);
	if (m) return /^(lane|lanes|session)$/.test(m[1] ?? "") ? "inbox:lane-report" : `inbox:${m[1]}`;
	return PREFIXES.find(([p]) => text.startsWith(p))?.[1] ?? `other:${text.slice(0, 24).replace(/\n/g, " ")}`;
}
// The digest line the owner reads names a class in words: a wake with no known prefix is keyed by its raw first words ("other:[dotz gateway] ..."),
// which stay the key (the baseline compares it) but not the words.
const WAKE_WORDS: [RegExp, string][] = [
	[/^keepalive$/, "연결 유지"], [/^cm:goal-continuation$/, "목표 이어가기"], [/^cm:/, "작업 알림"], [/^inbox:lane-report$/, "세션 보고"], [/^inbox:watch$|^watch$/, "모니터링"],
	[/^inbox:schedule$|^schedule$/, "예약"], [/^(?:inbox:|lane-brief|bgtask|sysreminder|peer)/, "기타 알림"], [/^other:\[dotz gateway\]/, "게이트웨이 알림"], [/^other:/, "기타"],
];
const shownClass = (name: string): string => {
	const wake = /^빈 깨움 (.+)$/.exec(name);
	if (wake) return `빈 깨움(${WAKE_WORDS.find(([re]) => re.test(wake[1]!))?.[1] ?? wake[1]})`;
	const hub = /^허브 로그 (.+)$/.exec(name);
	if (hub) return HUB_COUNTERS.find(c => c.name === hub[1])?.shown ?? hub[1]!;
	return name.replace(/429·한도$/, "사용 한도").replace(/^(도구|모델) 오류 기타$/, "그 밖의 $1 오류");
};
const NOT_A_WAKE = new Set(["cm:senpi-task.usage", "cm:environment-context", "cm:senpi.todo-owed"]);

// Hub log events worth counting; `sum` reads the number out of the line when the line stands for several things.
// "재시작: 게이트웨이" has no regex here: hubLogRows counts only unexplained restarts via restartsOf (updates and owner restarts are not failures).
const HUB_COUNTERS: { name: string; shown: string; re?: RegExp; sum?: RegExp }[] = [
	{ name: "재시도: 막힌 턴", shown: "막힌 턴 다시 하기", re: /login store changed; retrying the blocked turn/ }, { name: "재시도: 메일·카드 요약", shown: "메일·카드 요약 다시 하기", re: /summary failed, retry|keep their original \(retry in/ },
	{ name: "재시도: 답 전에 끊긴 턴", shown: "답 전에 끊긴 턴 다시 하기", re: /stopped on an error before answering; its request stays open for the retry/ },
	{ name: "재생: 못 받은 프롬프트", shown: "못 받은 프롬프트 다시 보내기", re: /replaying \d+ unanswered prompt/, sum: /replaying (\d+) unanswered/ },
	{ name: "답: 워커 결과로 연결", shown: "질문 없이 워커 결과로 간 답", re: /an answer had no prompt; sent to (?!no message)/ }, { name: "답: 메시지 없이 전달", shown: "질문 없이 나간 답", re: /an answer had no prompt; sent to no message/ },
	{ name: "[later]: 프롬프트 없는 턴", shown: "질문 없이 미룬 턴", re: /a run without a prompt said \[later\]/ },
	{ name: "재시작: 게이트웨이", shown: "게이트웨이 재시작" }, { name: "재시작: 레인 중단", shown: "재시작으로 멈춘 세션", re: /stopped for a gateway restart/ }, { name: "재시작: 오래 기다림", shown: "오래 기다린 재시작", re: /gateway restart still waiting/ },
];

const UPDATE_INSTALLS_AT_RESTART = /^(?:self-update #\d+: updated: |harness update(?:: gateway restart| \S+ #\d+: updated: ))/;
const OWNER_RESTART = /^gateway restart requested by owner\b/;
const ORCHESTRATOR_RESTART = /^orchestrator restart: web restart \(/;
const EXPLAINED_BY: [RegExp, RestartReason][] = [[UPDATE_INSTALLS_AT_RESTART, "update"], [OWNER_RESTART, "owner"], [ORCHESTRATOR_RESTART, "orchestrator"]];
const RESTART_CAUSES = [/^deferred gateway restart goes now \((.+)\)$/, /^(omo engine changed on disk \([^)]*\))/];
const RESTART = /^gateway restart \((.+)\)$/;
const RESTARTED_ELSEWHERE = /^(gateway restart now \(|hub listening on )/;
const WAIT_BEGINS = /^gateway restart requested(?: by \S+)?(?:; waiting for: ([^;]+))?(?:; coalescing for \d+s)?$/;
const RESTART_ROW = /^(?:gateway restart|self-update #\d+: updated: |harness update|orchestrator restart: web restart \(|hub listening on |deferred gateway restart goes now \(|omo engine changed on disk \()/;
const REQUEST_SLACK_MS = 60e3;
const RESTART_LOOKBACK_MS = 2 * 3600e3;

/** What explains a gateway restart: an update it installs, the owner who asked for it, or the owner's restart of the orchestrator it went with. */
export type RestartReason = "update" | "owner" | "orchestrator";
/**
 * Every gateway restart in the log rows, oldest first. `by`: a self-update or a harness update was installed, the owner asked for this restart in settings
 * (`gateway restart requested by owner`), or the owner restarted the orchestrator on the web while this restart waited for it: its request line names
 * `orchestrator` in `waiting for:` and his web restart comes after that line. An install or the owner's request counts from a minute before the request its
 * `waited Ns` gives to the restart; an install wins over the owner, the owner's request over his orchestrator restart. The owner's 지금 재시작 and a gateway
 * start line end those marks, since that restart already took the install. `why` is the log's own text in its parentheses; `cause` the last log line in the
 * same wait that says why it went (a deferred restart going now, an engine change on disk), when there is one.
 */
export function restartsOf(rows: { at: number; text: string }[]): { at: number; why: string; explained: boolean; by?: RestartReason; cause?: string }[] {
	const out: { at: number; why: string; explained: boolean; by?: RestartReason; cause?: string }[] = [];
	const marks: { at: number; by: RestartReason }[] = [], causes: { at: number; text: string }[] = [];
	let wait: { at: number; orchestrator: boolean } | undefined;
	for (const r of rows) {
		const m = RESTART.exec(r.text);
		if (!m) {
			const by = EXPLAINED_BY.find(([re]) => re.test(r.text))?.[1], begins = WAIT_BEGINS.exec(r.text);
			if (begins) wait = { at: r.at, orchestrator: (begins[1] ?? "").split(", ").includes("orchestrator") };
			if (RESTARTED_ELSEWHERE.test(r.text)) {
				marks.length = causes.length = 0;
				wait = undefined;
			} else if (by) marks.push({ at: r.at, by });
			const cause = RESTART_CAUSES.map(re => re.exec(r.text)?.[1]).find(Boolean);
			if (cause) causes.push({ at: r.at, text: cause });
			continue;
		}
		const start = r.at - Number(/waited (\d+)s/.exec(m[1]!)?.[1] ?? 0) * 1000 - REQUEST_SLACK_MS;
		const waitedFor = wait?.orchestrator && wait.at >= start ? wait.at : Infinity;
		const seen = marks.filter(k => (k.by === "orchestrator" ? k.at >= waitedFor : k.at >= start));
		const by = EXPLAINED_BY.map(([, k]) => k).find(k => seen.some(s => s.by === k)), cause = causes.filter(c => c.at >= start).at(-1)?.text;
		out.push({ at: r.at, why: m[1]!, explained: by !== undefined, ...(by ? { by } : {}), ...(cause ? { cause } : {}) });
		marks.length = causes.length = 0;
		wait = undefined;
	}
	return out;
}

const entry = (): Entry => ({ count: 0, tokens: 0, chars: 0, noop: 0, lost: 0, sample: "", tools: new Map() });
function bump(t: Tally, key: string, tokens: number, o: { chars?: number; noop?: number; lost?: number; sample?: string; tool?: string; count?: number } = {}) {
	const e = t.get(key) ?? t.set(key, entry()).get(key)!;
	e.count += o.count ?? 1;
	e.tokens += tokens;
	e.chars += o.chars ?? 0;
	e.noop += o.noop ?? 0;
	e.lost += o.lost ?? 0;
	if (!e.sample && o.sample) e.sample = o.sample;
	if (o.tool) e.tools.set(o.tool, (e.tools.get(o.tool) ?? 0) + 1);
}
// Biggest tokens first; a class with no tokens (hub.log counters) sorts by count.
const rows = (t: Tally, total: number): Row[] =>
	[...t].map(([name, e]): Row => {
		const top = [...e.tools].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} ${n}`).join(", ");
		return {
			name, count: e.count, tokens: Math.round(e.tokens), share: total ? +(e.tokens / total).toFixed(4) : 0,
			...(e.chars ? { chars: e.chars } : {}), ...(e.noop ? { noop: e.noop, lost: Math.round(e.lost) } : {}), ...(top ? { top } : {}), ...(e.sample ? { sample: e.sample } : {}),
		};
	}).sort((a, b) => b.tokens - a.tokens || b.count - a.count);

type Acc = { tokens: number; turns: number; roles: Tally; workers: Tally; toolErrors: Tally; repeats: Tally; errorTurns: Tally; toolOutput: Tally; wakes: Tally; skipped: number; emptyWorkers: number; agySubErrors: Set<string>; agySubKilled: Set<string> };
const roleOf = (src: Src): string => (src.child ? "워커" : src.file.includes(".dotz-projects") ? "프로젝트" : src.target === "orchestrator" || src.label.startsWith("orchestrator") ? "오케스트레이터" : src.target?.startsWith("lane:") || src.label.startsWith("lane") ? "레인" : "기타");
const unquoteJson = (v: unknown): unknown => {
	if (typeof v !== "string") return v;
	try { return JSON.parse(v); } catch { return v; }
};
const agyKillIds = (args: unknown): string[] => {
	if (!args || typeof args !== "object") return [];
	const a = args as Record<string, unknown>;
	const act = String(unquoteJson(a.Action ?? a.action) ?? "").toLowerCase();
	if (act !== "kill") return [];
	const ids = unquoteJson(a.ConversationIds ?? a.conversationIds);
	return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
};

function scanFile(src: Src, since: number, acc: Acc) {
	const role = roleOf(src);
	const calls = new Map<string, { name: string; share: number }>();
	let lastCall: { name: string; share: number } | undefined;
	let lastSig = "", lastStop: string | null = null, cap = false, fileTokens = 0, turns = 0, stopTokens = 0, stopped = false, lastTurnReported = false;
	let wake = "start", groupTokens = 0, groupTurns = 0, groupCalls = 0, lastText = "";
	const endGroup = () => {
		if (!groupTurns) return;
		const noop = groupTurns === 1 && groupCalls === 0 && lastText.length < 8;
		bump(acc.wakes, wake, groupTokens, { noop: noop ? 1 : 0, lost: noop ? groupTokens : 0 });
		groupTokens = groupTurns = groupCalls = 0;
	};
	const trigger = (next: string) => {
		if (NOT_A_WAKE.has(next)) return;
		endGroup();
		wake = next;
	};
	eachSessionEvent(src, ev => {
		if (ev.kind === "custom") {
			if (ev.subagentErrorId) acc.agySubErrors.add(ev.subagentErrorId);
			if (ev.injected && ev.name !== "agy:error") trigger(`cm:${ev.name}`);
			return;
		}
		if (ev.kind === "user") {
			if (ev.hasCapFail) cap = true;
			trigger(wakeOf(ev.textPrefix ?? ""));
			return;
		}
		if (ev.kind !== "turn" && ev.kind !== "tool_result") return;
		if (!(ev.ts >= since)) return;
		if (ev.kind === "turn") {
			if (ev.hasCapFail) cap = true;
			const tok = ev.tokens;
			lastStop = ev.stopReason;
			if (ev.stopReason === "error") bump(acc.errorTurns, classifyModelError(ev.errorMessage ?? ""), tok, { sample: (ev.errorMessage ?? "").slice(0, 120) });
			if (tok) {
				acc.tokens += tok;
				fileTokens += tok;
				turns++;
				acc.turns++;
				bump(acc.roles, role, tok);
				groupTokens += tok;
				groupTurns++;
				groupCalls += ev.calls.length;
				lastText = (ev.text ?? "").trim();
			}
			if (ev.stopReason === "stop") {
				stopped = true;
				stopTokens = fileTokens;
			}
			lastTurnReported = src.runtime === "agy" && ev.stopReason === "toolUse" && ev.calls.length > 0 && ev.calls.every(c => c.name === "send_message");
			const share = tok / Math.max(1, ev.calls.length);
			for (const c of ev.calls) {
				const rec = { name: String(c.name ?? "?"), share };
				lastCall = rec;
				if (c.id) calls.set(c.id, rec);
				if (src.runtime === "agy" && c.name === "manage_subagents") {
					for (const kid of agyKillIds(c.arguments)) acc.agySubKilled.add(kid);
				}
				const sig = `${c.name}${JSON.stringify(c.arguments ?? {})}`;
				if (sig === lastSig) bump(acc.repeats, String(c.name ?? "?"), share, { sample: sig.slice(0, 120) });
				else lastSig = sig;
			}
			return;
		}
		if (ev.text.includes("dotz task token cap") && ev.text.includes("[fail]")) cap = true;
		const call = (ev.toolCallId ? calls.get(ev.toolCallId) : undefined) ?? lastCall;
		const name = ev.toolName ?? call?.name ?? "?";
		bump(acc.toolOutput, name, Math.round(ev.text.length / 4), { chars: ev.text.length });
		if (ev.isError) {
			lastTurnReported = false;
			bump(acc.toolErrors, classifyToolError(ev.text), call?.share ?? 0, { tool: name, sample: ev.text.slice(0, 120).replace(/\s+/g, " ") });
		}
	}, { includeToolResults: true });
	endGroup();
	if (!src.child) return;
	const subId = src.runtime === "agy" ? sessionIdOf(src.file) : undefined;
	const cutKind = lastStop === "error" || (subId && acc.agySubErrors.has(subId)) ? ERR_CUT : subId && acc.agySubKilled.has(subId) ? KILLED_WORKER : TOOL_CUT;
	if (!turns) acc.emptyWorkers++;
	else if (!cap && stopped && lastStop !== "stop" && !lastTurnReported) {
		bump(acc.workers, FRESH_WORKER, stopTokens);
		if (fileTokens > stopTokens) bump(acc.workers, cutKind, fileTokens - stopTokens);
	} else bump(acc.workers, cap ? CAP : lastStop === "stop" || lastTurnReported ? FRESH_WORKER : cutKind, fileTokens);
}

// OmO keeps task workers in <home>/.omo/agent/projects/<project>/senpi-task/children/**, and the collector only knows the stores listed in task-stores.json,
// which misses every project folder created after that list stopped being updated. Walk the folders themselves and add what the collector lacks.
function workerFiles(home: string, since: number): Src[] {
	const out: Src[] = [];
	const walk = (dir: string) => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return; // a worker folder removed while walking
		}
		for (const e of entries) {
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.name.endsWith(".jsonl")) {
				try {
					if (statSync(p).mtimeMs >= since) out.push({ file: p, label: `worker ${e.name}`, child: true, runtime: "omo" });
				} catch {
					// file removed between listing and stat
				}
			}
		}
	};
	const root = join(home, ".omo", "agent", "projects");
	let projects: string[] = [];
	try {
		projects = readdirSync(root);
	} catch {
		return out; // no worker store on this machine
	}
	for (const p of projects) walk(join(root, p, "senpi-task", "children"));
	return out;
}

const MATCHED_RESULT = /the result of \S+ goes to its request (\(no id\)|\S+) in (\S+)/;
const ORPHAN_ANSWER = /an answer had no prompt; sent to (no message|\S+) in (\S+)/;

function hubLogRows(file: string, since: number): Row[] {
	const t: Tally = new Map(HUB_COUNTERS.map(c => [c.name, entry()]));
	let lines: string[] = [];
	try {
		lines = readFileSync(file, "utf8").split("\n");
	} catch {
		return rows(t, 0); // no hub.log yet: every counter is 0
	}
	const restartRows: { at: number; text: string }[] = [];
	let matchedResult: { at: number; replyTo: string; target: string } | undefined;
	for (const line of lines) {
		const sp = line.indexOf(" ");
		if (sp < 0) continue;
		const at = Date.parse(line.slice(0, sp));
		if (!(at >= since - RESTART_LOOKBACK_MS)) continue;
		const text = line.slice(sp + 1);
		if (RESTART_ROW.test(text)) restartRows.push({ at, text });
		if (!(at >= since)) continue;
		const matched = MATCHED_RESULT.exec(line);
		if (matched) {
			matchedResult = { at, replyTo: matched[1] === "(no id)" ? "no message" : matched[1]!, target: matched[2]! };
			continue;
		}
		const orphan = ORPHAN_ANSWER.exec(line);
		if (orphan && matchedResult && matchedResult.replyTo === orphan[1] && matchedResult.target === orphan[2] && at - matchedResult.at <= 2000) {
			matchedResult = undefined;
			continue;
		}
		for (const c of HUB_COUNTERS) if (c.re?.test(line)) bump(t, c.name, 0, { count: c.sum ? Number(line.match(c.sum)?.[1] ?? 1) : 1 });
	}
	const unexplainedRestarts = restartsOf(restartRows).filter(r => r.at >= since && !r.explained).length;
	if (unexplainedRestarts) bump(t, "재시작: 게이트웨이", 0, { count: unexplainedRestarts });
	return rows(t, 0);
}

export function failureReport(opts: { home?: string; dataDir?: string; days?: number; now?: number; hubLog?: string } = {}): Report {
	const t0 = Date.now();
	const home = opts.home ?? HOME, dataDir = opts.dataDir ?? DATA_DIR, days = opts.days ?? 7;
	const since = (opts.now ?? t0) - days * DAY;
	const words = { orchestrator: "orchestrator", lane: "lane", worker: "worker" };
	const files = new Map<string, Src>();
	for (const s of [...collectSessions(since, { home, dataDir, words }), ...workerFiles(home, since)]) if (!files.has(s.file)) files.set(s.file, s);
	const acc: Acc = { tokens: 0, turns: 0, roles: new Map(), workers: new Map(), toolErrors: new Map(), repeats: new Map(), errorTurns: new Map(), toolOutput: new Map(), wakes: new Map(), skipped: 0, emptyWorkers: 0, agySubErrors: new Set(), agySubKilled: new Set() };
	for (const src of [...files.values()].sort((a, b) => Number(a.child) - Number(b.child))) {
		try {
			scanFile(src, since, acc);
			Bun.gc(true); // the parsed lines of a big file are garbage once it is done; without this the peak grows past 300 MB
		} catch {
			acc.skipped++; // a session file that vanished or is unreadable right now does not stop the report
		}
	}
	const sum = (t: Tally) => [...t.values()].reduce((n, e) => n + e.tokens, 0);
	const workers = rows(acc.workers, sum(acc.workers));
	const toolErrors = rows(acc.toolErrors, sum(acc.toolErrors));
	const repeats = rows(acc.repeats, sum(acc.repeats));
	const errorTurns = rows(acc.errorTurns, sum(acc.errorTurns));
	const wakes = rows(acc.wakes, sum(acc.wakes));
	const hubLog = hubLogRows(opts.hubLog ?? join(dataDir, "hub.log"), since);
	const total = acc.tokens;
	const share = (n: number) => (total ? +(n / total).toFixed(4) : 0);
	const lost: Row[] = [
		...workers.filter(r => r.name !== FRESH_WORKER).map(r => ({ ...r, name: `워커 ${r.name}`, share: share(r.tokens) })),
		...toolErrors.map(r => ({ ...r, name: `도구 오류 ${r.name}`, share: share(r.tokens) })),
		{ name: "같은 호출 반복", count: repeats.reduce((n, r) => n + r.count, 0), tokens: repeats.reduce((n, r) => n + r.tokens, 0), share: share(repeats.reduce((n, r) => n + r.tokens, 0)) },
		...errorTurns.map(r => ({ ...r, name: `모델 오류 ${r.name}`, share: share(r.tokens) })),
		...wakes.filter(r => r.noop).map(r => ({ name: `빈 깨움 ${r.name}`, count: r.noop ?? 0, tokens: r.lost ?? 0, share: share(r.lost ?? 0) })),
		...hubLog.map(r => ({ name: `허브 로그 ${r.name}`, count: r.count, tokens: 0, share: 0 })),
	].sort((a, b) => b.tokens - a.tokens || b.count - a.count);
	return {
		generatedAt: new Date(t0).toISOString(), days, since: new Date(since).toISOString(),
		files: { total: files.size, workers: [...files.values()].filter(s => s.child).length, skipped: acc.skipped, emptyWorkers: acc.emptyWorkers },
		tokens: total, turns: acc.turns, roles: rows(acc.roles, total), workers, toolErrors, repeats, errorTurns,
		toolOutput: rows(acc.toolOutput, sum(acc.toolOutput)).slice(0, 12), wakes: wakes.slice(0, 14), hubLog, lost,
		run: { ms: Date.now() - t0, peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024) },
	};
}

// version 2 adds the totals the share is taken against; a version 1 file (volume only) is replaced silently like a missing one.
export type Baseline = { version: 2; at: string; tokens: number; turns: number; classes: Record<string, { count: number; tokens: number }> };
const M = (n: number) => `${(n / 1e6).toFixed(1)}M`;
const P = (s: number) => `${(s * 100).toFixed(2)}%`;
export const isBaseline = (b: unknown): b is Baseline => {
	const o = b && typeof b === "object" ? (b as Record<string, unknown>) : null;
	const c = o?.classes;
	return o?.version === 2 && typeof o.tokens === "number" && Number.isFinite(o.tokens) && typeof o.turns === "number" && Number.isFinite(o.turns) && !!c && typeof c === "object" && Object.values(c).every(v => !!v && typeof v === "object" && typeof (v as Record<string, unknown>).count === "number" && Number.isFinite((v as Record<string, unknown>).count as number) && typeof (v as Record<string, unknown>).tokens === "number" && Number.isFinite((v as Record<string, unknown>).tokens as number));
};
function loadBaseline(file: string): Baseline | undefined {
	if (!existsSync(file)) return undefined;
	try {
		const b = JSON.parse(readFileSync(file, "utf8"));
		return isBaseline(b) ? b : undefined;
	} catch {
		return undefined; // a half-written or foreign file is a first run, not an error
	}
}
export type Thresholds = { pct: number; minTokens: number; minCount: number };
/** One side of a class's growth: its count, its tokens and its share (of all tokens, or per assistant turn for a class without tokens). */
export type ClassSide = { count: number; tokens: number; share: number };
export type Grown = { name: string; label: string; grew: string; change: string; line: string; weight: number; byTokens: boolean; was: ClassSide; now: ClassSide; top?: string };
// A class grew when its share grew by at least pct percent and it cost at least the floor beyond what its old share predicts for this window
// (tokens, or count for classes that carry no tokens). Share = tokens / all tokens, or count / assistant turns for a count-only class: counts have
// no token total, and turns are what a model error or a hub.log retry happens per, so a longer or busier window dilutes them like it dilutes tokens.
export function grownClasses(r: Pick<Report, "tokens" | "turns" | "lost">, base: Baseline | undefined, th: Thresholds): Grown[] {
	if (!base) return [];
	const baseByLabel = new Map<string, { count: number; tokens: number }>();
	for (const [k, v] of Object.entries(base.classes)) {
		const label = shownClass(k);
		const prev = baseByLabel.get(label) ?? { count: 0, tokens: 0 };
		baseByLabel.set(label, { count: prev.count + v.count, tokens: prev.tokens + v.tokens });
	}
	const nowByLabel = new Map<string, { names: string[]; count: number; tokens: number; top?: string; topWeight: number }>();
	for (const c of r.lost) {
		const label = shownClass(c.name);
		const cur = nowByLabel.get(label) ?? { names: [], count: 0, tokens: 0, topWeight: -1 };
		cur.names.push(c.name);
		cur.count += c.count;
		cur.tokens += c.tokens;
		const w = c.tokens || c.count;
		if (c.top && w > cur.topWeight) {
			cur.top = c.top;
			cur.topWeight = w;
		}
		nowByLabel.set(label, cur);
	}
	const out: Grown[] = [];
	for (const [label, c] of nowByLabel) {
		const b = baseByLabel.get(label) ?? { count: 0, tokens: 0 };
		const byTokens = c.tokens > 0 || b.tokens > 0;
		const was = byTokens ? b.tokens : b.count, now = byTokens ? c.tokens : c.count;
		const wasTotal = byTokens ? base.tokens : base.turns, nowTotal = byTokens ? r.tokens : r.turns;
		if (!wasTotal || !nowTotal) continue;
		const before = was / wasTotal, after = now / nowTotal;
		const excess = now - before * nowTotal;
		if (excess < (byTokens ? th.minTokens : th.minCount) || after < before * (1 + th.pct / 100)) continue;
		const pct = before ? `+${Math.round((after / before - 1) * 100)}%` : "새로 생김";
		const share = byTokens ? `비중 ${P(before)} → ${P(after)}` : `1천 턴당 ${(before * 1e3).toFixed(2)} → ${(after * 1e3).toFixed(2)}`;
		const name = c.names.length === 1 ? c.names[0]! : label;
		const change = `${byTokens ? `토큰 ${M(b.tokens)} → ${M(c.tokens)}, ` : ""}건수 ${b.count} → ${c.count}, ${share} (${pct})`;
		out.push({
			name, label, grew: pct, change, weight: byTokens ? excess : excess * 1e3, line: `${label}: ${change}`, byTokens,
			was: { count: b.count, tokens: b.tokens, share: before }, now: { count: c.count, tokens: c.tokens, share: after }, ...(c.top ? { top: c.top } : {}),
		});
	}
	return out.sort((a, b) => b.weight - a.weight);
}
// What the next comparison starts from; the doctor (hub/doctor.ts) keeps it in its own store instead of a state file.
export const baselineOf = (r: Report): Baseline => ({ version: 2, at: r.generatedAt, tokens: r.tokens, turns: r.turns, classes: Object.fromEntries(r.lost.map(c => [c.name, { count: c.count, tokens: c.tokens }])) });
export function check(r: Report, stateFile: string, th: Thresholds): string[] {
	const lines = grownClasses(r, loadBaseline(stateFile), th).map(g => g.line);
	const next = baselineOf(r);
	mkdirSync(dirname(stateFile), { recursive: true });
	writeAtomic(stateFile, `${JSON.stringify(next)}\n`);
	return lines;
}

const pct = (s: number) => `${(s * 100).toFixed(1)}%`;
const table = (title: string, head: string[], body: (string | number)[][]) =>
	body.length ? `\n## ${title}\n\n| ${head.join(" | ")} |\n|${head.map(() => "---").join("|")}|\n${body.map(r => `| ${r.join(" | ")} |`).join("\n")}\n` : "";
const plain = (r: Row[]) => r.map(x => [x.name, x.count, M(x.tokens), pct(x.share)]);
export function toMarkdown(r: Report): string {
	const H = ["분류", "건수", "토큰", "비중"];
	return [
		`# 반복 작업·실패 시도 보고 (최근 ${r.days}일)\n\n기준 ${r.generatedAt} · 세션 파일 ${r.files.total}개(워커 ${r.files.workers}개) · 전체 ${M(r.tokens)} 토큰 · 실행 ${(r.run.ms / 1000).toFixed(1)}초, 최대 메모리 ${r.run.peakRssMb}MB\n\n분류는 서로 겹쳐요(끊긴 워커 안에 도구 오류가 있음): 더하지 말고 위에서부터 보세요. 비중은 위쪽 표만 전체 토큰 기준이고, 나머지는 그 표 안의 비중이에요.\n`,
		table("잃은 토큰 순위", H, plain(r.lost)),
		table("워커 결과", H, plain(r.workers)),
		table("도구 오류 원인", [...H, "자주 나온 도구"], r.toolErrors.map(x => [...plain([x])[0]!, x.top ?? ""])),
		table("같은 호출 반복(도구별)", H, plain(r.repeats)),
		table("모델 오류 종류", H, plain(r.errorTurns)),
		table("도구 출력량(글자 수, 토큰은 글자/4 추정)", ["도구", "호출", "글자(M)", "추정 토큰"], r.toolOutput.map(x => [x.name, x.count, ((x.chars ?? 0) / 1e6).toFixed(1), M(x.tokens)])),
		table("깨움 원인", ["원인", "묶음", "토큰", "빈 깨움", "빈 깨움 토큰"], r.wakes.map(x => [x.name, x.count, M(x.tokens), x.noop ?? 0, M(x.lost ?? 0)])),
		table("hub.log 횟수", ["항목", "횟수"], r.hubLog.map(x => [x.name, x.count])),
		table("역할별 토큰", H, plain(r.roles)),
	].join("") + "\n";
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	const val = (flag: string, fallback?: string) => {
		const i = argv.indexOf(flag);
		return i >= 0 ? argv[i + 1] : fallback;
	};
	const days = Number(val("--days", "7"));
	if (!(days > 0)) throw new Error("--days must be a positive number");
	const r = failureReport({ days });
	if (argv.includes("--check")) {
		const state = val("--state");
		if (!state) throw new Error("--check needs --state <file>");
		const th = { pct: Number(val("--grow-pct", "25")), minTokens: Number(val("--min-tokens", "1000000")), minCount: Number(val("--min-count", "10")) };
		for (const line of check(r, state, th)) console.log(line);
	} else {
		const md = val("--md");
		if (md) writeAtomic(md, toMarkdown(r));
		if (argv.includes("--json")) console.log(JSON.stringify(r, null, 2));
		else if (!md) console.log(toMarkdown(r));
	}
}
