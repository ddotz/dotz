// Worker brief checks, split out of guard.ts (pure functions; the configuration is always passed in): done-condition, size and
// fence limits, the answer/context budget line, isolation roots, project and folder-rule footers, and the worker model pin.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isNonCodingMissionText, secretIn } from "./guard-net.ts";
import { DEFAULT_LOOKUP_MODEL, dataDir, type GuardConfig, omoProviderName } from "./guard-config.ts";

const WRITING_AGENTS = new Set(["task", "sonic"]);
const DONE_MARKER = /acceptance|done when|done-condition|end state|success criteria|완료 조건|완료 기준|끝 조건/i;

/** Whether a brief names an observable done-condition ("Acceptance:", "Done when:", ...). */
export const hasDoneCondition = (text: string): boolean => DONE_MARKER.test(text);

/** Whether workers of this agent write files (a missing name is the generic `task` worker). */
export const isWritingAgent = (agent: unknown): boolean => WRITING_AGENTS.has(String(agent ?? "task"));
// A lone writing worker edits the caller's checkout in place; only a call with two or more writers is parallel, and each
// of those runs in its own worktree (owner 2026-11-26: "아래 둘 다 맞을 때만 ... isolation: worktree를 쓴다").
const WORKTREE_MARKER = "[orchestrator-guard: worktree]";
const WORKTREE_LINE = `${WORKTREE_MARKER} You run in your own worktree copy beside other writing workers: if the repo has a bun.lock, run \`bun install\` there first, and edit only the files your brief names.`;
const withWorktreeLine = (brief: string): string => (brief.includes(WORKTREE_MARKER) ? brief : `${brief}\n\n${WORKTREE_LINE}`);
// Shared with the owner's original extension and the harness doctor, so a brief marked by either copy is never marked twice.
export const BUDGET_MARKER = "[orchestrator-guard]";
export const budgetLine = (g: GuardConfig) =>
	`${BUDGET_MARKER} Final answer: at most ${g.worker_answer_chars} characters - outcome, changed paths, verification, blockers. Budget ~50 turns / ${Math.round(g.worker_context_tokens / 1000)}K tokens; if work exceeds one stage or nears the limit, wrap up and hand back partial findings for a fresh worker. Batch independent reads/checks in parallel, never re-read unchanged file ranges already in context, chain shell commands with &&, never retry identical hook-denied commands or poll task status, and never pipe test/build/push through | head/| tail (masks exit status; use --bail or save to a file). Settle reversible choices yourself and note them in the report; stop to ask only for what cannot be undone. Never end a turn to wait for a background run (a text-only turn ends your run and the wake-up can fail to start): wait inside one blocking call, e.g. an eval cell that polls up to 280s, then report. A step that needs a stronger model than yours: do the rest and add one line \`Stronger model: <step> - <why>\`.`;
function longestFence(text: string): number {
	let longest = 0;
	for (const block of text.match(/```[\s\S]*?```/g) ?? []) longest = Math.max(longest, block.split("\n").length - 2);
	return longest;
}

const GIT_CACHE_TTL_MS = 2_000;
const gitTopCache = new Map<string, { at: number; stamp: string; value: string }>();
const rootsCache = new Map<string, { at: number; stamp: string; value: string[] }>();

function statMtime(p: string): number {
	try {
		return statSync(p).mtimeMs;
	} catch {
		return -1;
	}
}

function findGitStamp(cwd: string, includeWorktrees: boolean): string {
	let dir = resolve(cwd);
	for (;;) {
		const dotGit = join(dir, ".git");
		const m = statMtime(dotGit);
		if (m >= 0) {
			try {
				if (statSync(dotGit).isFile()) {
					const raw = readFileSync(dotGit, "utf8");
					const gitDirRel = /^gitdir:\s*(.+)$/m.exec(raw)?.[1]?.trim();
					const gitDir = gitDirRel ? resolve(dir, gitDirRel) : dotGit;
					const wt = includeWorktrees ? `:${statMtime(join(gitDir, "worktrees"))}:${statMtime(join(dirname(gitDir), "worktrees"))}` : "";
					return `${dir}:${m}:${statMtime(join(gitDir, "HEAD"))}${wt}`;
				}
				const wt = includeWorktrees ? `:${statMtime(join(dotGit, "worktrees"))}` : "";
				return `${dir}:${m}:${statMtime(join(dotGit, "HEAD"))}${wt}`;
			} catch {
				return `${dir}:${m}`;
			}
		}
		const parent = dirname(dir);
		if (parent === dir) return `none:${statMtime(cwd)}`;
		dir = parent;
	}
}

export function gitTop(cwd: string): string {
	const key = resolve(cwd);
	const stamp = findGitStamp(key, false);
	const now = Date.now();
	const hit = gitTopCache.get(key);
	if (hit && hit.stamp === stamp && now - hit.at < GIT_CACHE_TTL_MS) return hit.value;
	let value = "";
	try {
		value = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim();
	} catch {
		value = "";
	}
	if (gitTopCache.size >= 64) gitTopCache.clear();
	gitTopCache.set(key, { at: now, stamp, value });
	return value;
}
const real = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
};

// Whether writing workers started from a folder whose git toplevel is `top` get an isolated copy. Not outside a repo, not
// where OmO already answered isolation_unavailable, and not in the dotz data folder: ~/.dotz is a git repo only for the
// nightly settings snapshot (.gitignore `*` with a few files let back in), so a copy of it holds none of the files a worker
// touches, and OmO's baseline capture of it failed every first worker of a mail conversation on the Mac mini
// (st_01a17c03, st_01a17c1a, 2026-10-27: "isolation_unavailable: baseline capture failed: ... rev-parse --verify --quiet HEAD
// failed (128)"). A lane worktree under ~/.dotz/lanes is its own toplevel and stays isolated.
export function shouldIsolate(top: string, unavailable: boolean, home = dataDir()): boolean {
	return Boolean(top) && !unavailable && real(top) !== real(home);
}

// Checkout roots an isolated worker must not reach by absolute path: the cwd's own toplevel and the repo's main checkout
// (a lane worktree's brief still names the main checkout). omp copies the repo but does not remap absolute paths, so a
// brief with /abs/repo/file makes the worker edit the real repo (onboard-perms lane, 2026-10-17).
export function checkoutRoots(cwd: string): string[] {
	const key = resolve(cwd);
	const stamp = findGitStamp(key, true);
	const now = Date.now();
	const hit = rootsCache.get(key);
	if (hit && hit.stamp === stamp && now - hit.at < GIT_CACHE_TTL_MS) return hit.value;
	let value: string[] = [];
	try {
		const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 5_000 }).trim();
		const list = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf8", timeout: 5_000 });
		const main = list.split("\n").find(line => line.startsWith("worktree "))?.slice(9) ?? "";
		value = [...new Set([top, main].filter(Boolean))].sort((a, b) => b.length - a.length);
	} catch {
		value = [];
	}
	if (rootsCache.size >= 64) rootsCache.clear();
	rootsCache.set(key, { at: now, stamp, value });
	return value;
}

export function relativizeRoots(text: string, roots: string[]): string {
	let out = text;
	for (const root of roots) {
		const esc = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		out = out.replace(new RegExp(`${esc}/`, "g"), "").replace(new RegExp(`${esc}(?![\\w./-])`, "g"), ".");
	}
	return out;
}

/** What is wrong with one worker brief (`label` names it): no done-condition, longer than the limit, or a pasted code block over the fence limit. */
export function briefProblems(label: string, brief: string, context: string, g: GuardConfig): string[] {
	const problems: string[] = [];
	const combined = `${brief}\n${context}`;
	if (!hasDoneCondition(combined)) problems.push(`${label} has no observable done-condition (add an "Acceptance:" or "Done when:" line)`);
	if (brief.length + context.length > g.max_brief_chars) problems.push(`${label} brief is ${brief.length + context.length} chars; pass paths instead of pasted contents (limit ${g.max_brief_chars})`);
	if (longestFence(combined) > g.max_fence_lines) problems.push(`${label} pastes a code block over ${g.max_fence_lines} lines; pass the path and line range instead`);
	const leaked = secretIn(combined, { dataDir: dataDir() });
	if (leaked) problems.push(`${label} ${leaked}; pass the file path in ~/.dotz/secrets instead of pasting values`);
	return problems;
}

// Isolation needs a git repo; outside one an isolated worker cannot start, so writing workers run in place there.
// Inside one only parallel writers (two or more in the call) are isolated; a lone writer runs in place, said explicitly.
// `roots`: checkout paths rewritten to cwd-relative in isolated briefs, so the worker edits its own copy.
export function checkTaskInput(input: any, isolate = true, roots: string[] = [], g: GuardConfig): { reason: string } | { input: any } {
	const context = typeof input?.context === "string" ? input.context : "";
	const items: any[] = Array.isArray(input?.tasks) ? input.tasks : [];
	if (!items.length) return { input };
	const problems: string[] = [];
	items.forEach((item, i) => problems.push(...briefProblems(`tasks[${i}]`, typeof item?.task === "string" ? item.task : "", context, g)));
	if (problems.length) return { reason: `Worker brief rejected by the guard (worker-brief rules):\n- ${problems.join("\n- ")}\nRewrite the task call and retry.` };
	let anyIsolated = false;
	const parallel = isolate && items.filter(item => isWritingAgent(item?.agent)).length > 1;
	const tasks = items.map(item => {
		const next = typeof item?.task === "string" && !item.task.includes(BUDGET_MARKER) ? { ...item, task: `${item.task}\n\n${budgetLine(g)}` } : { ...item };
		if (isWritingAgent(item?.agent)) next.isolated = parallel;
		if (next.isolated && typeof next.task === "string") next.task = withWorktreeLine(next.task);
		if (next.isolated && roots.length && typeof next.task === "string") {
			next.task = relativizeRoots(next.task, roots);
			anyIsolated = true;
		}
		return next;
	});
	return { input: { ...input, ...(anyIsolated && context ? { context: relativizeRoots(context, roots) } : {}), tasks } };
}

// A worker sees only its brief, so a task spawned for a project's work is pointed at the project's rules (owner 2026-11-02: a
// summary page delegated with only "reuse the CSS" ignored the full version's layout and the README's analysis rule). A project
// is a folder <data>/projects/<p> with a README.md, named by the conversation's channel setup (bare `projects/<p>`), by the
// brief (`~/.dotz/projects/<p>` or the absolute path) or by the task's cwd. No project, no footer.
export const PROJECT_MARKER = "Read first (project rules):";
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function projectFooter(brief: string, conv = process.env.DOTZ_CONV, cwd = "", data = dataDir()): string | undefined {
	const names = new Set<string>();
	const ch = /^ch:(\d+)$/.exec(conv ?? "")?.[1];
	if (ch) {
		try {
			const s = (JSON.parse(readFileSync(join(data, "channel-setups.json"), "utf8")) as any[]).find(x => x?.channel === ch);
			for (const m of `${s?.purpose ?? ""} ${s?.standing ?? ""}`.matchAll(/(?:^|[^\w./-])(?:~\/\.dotz\/)?projects\/([\w.-]+)/g)) names.add(m[1]);
		} catch {} // no setups file (or unreadable): the brief and cwd still name the project
	}
	const under = `(?:${escRe(data)}|~/\\.dotz)/projects/([\\w.-]+)`;
	for (const m of `${brief}\n${cwd}/`.matchAll(new RegExp(under, "g"))) names.add(m[1]);
	const readmes = [...names].map(p => join(data, "projects", p, "README.md")).filter(f => existsSync(f));
	if (!readmes.length) return undefined;
	const rules = join(data, "RULES.md");
	return `${PROJECT_MARKER} ${[...readmes, ...(existsSync(rules) ? [rules] : [])].join(", ")}. A derivative of an existing artifact starts from a copy of it.`;
}
// OmO injects a folder's AGENTS.md only on the `read` tool; a worker that reads through eval or a shell gets nothing (measured
// 2026-11-05, /tmp/lessons-proof). A brief that names one of these folders carries the rules itself. Roots: the task's cwd and
// every absolute path in the brief, walked upward, so "Repo: /x/dotz ... web/a.js" works from another cwd.
export const FOLDER_RULES_MARKER = "Folder rules (";
const RULE_FOLDERS = /(?<![\w.-])(web|site)\//g;
function folderRules(brief: string, cwd: string): string[] {
	const folders = new Set([...brief.matchAll(RULE_FOLDERS)].map(m => m[1]));
	const found = new Set<string>();
	if (folders.size)
		for (const start of [cwd, ...(brief.match(/(?:~\/|\/)[\w./-]+/g) ?? [])]) {
			for (let dir = start.replace(/^~/, homedir()); dir.length > 1; dir = dirname(dir))
				for (const folder of folders) {
					const file = join(dir, folder, "AGENTS.md");
					if (existsSync(file)) found.add(file);
				}
		}
	return [...found].map(file => `${FOLDER_RULES_MARKER}${file}):\n${readFileSync(file, "utf8").trim()}`);
}

export const BROWSER_TEST_MARKER = "[orchestrator-guard: browser-testing]";
const BROWSER_TEST_NEED =
	/\b(?:playwright|puppeteer|screenshot|headless|browser\s*(?:test|check|qa|verif)|ui\s*(?:test|check|qa|verif)|e2e|visual\s*(?:check|verif|qa)|aside\s+repl)\b|스크린샷|브라우저\s*(?:테스트|확인|검증)|화면\s*(?:확인|검증|테스트)|UI\s*(?:확인|검증|테스트)/i;
const BROWSER_TEST_LINE = `${BROWSER_TEST_MARKER} Run browser/UI/screenshot checks headless or in an unfocused tab, close every tab/page you open, never raise or focus the owner's windows, never send OS keystrokes, and never launch Google Chrome.app.`;

export function browserTestingFooter(brief: string): string | undefined {
	return BROWSER_TEST_NEED.test(brief) ? BROWSER_TEST_LINE : undefined;
}

// Scoped strictly to orchestrator/conversation non-coding tasks: never fires in coding lanes (DOTZ_LANE), standalone
// coding sessions (no DOTZ_ORCHESTRATOR / DOTZ_CONV), git code repos outside DOTZ_DIR, code briefs, or simple system-ops checks.
// Works across arbitrary unseen non-coding domains without a domain whitelist.
export const NON_CODING_MARKER = "[orchestrator-guard: non-coding-mission]";
const NON_CODING_LINE = `${NON_CODING_MARKER} Frame hidden variables, caveats, and comparable units before searching. Gather primary sources with URLs/timestamps (official pages, logged-in browser, mail/files), not only search snippets; if a finding contradicts your plan or a route is blocked, pivot to alternate paths and report any uncollected sources with reasons. Run a short bun/python script instead of mental arithmetic for multi-number, date, or rule calculations. Keep bulky raw sources/URLs/calc output in a temp file and return its path alongside key conclusions, caveats, verified-vs-estimated status, and uncollected sources. Self-critique gaps before returning, and stop before irreversible external actions (send, pay, submit, delete).`;

export function isNonCodingMissionBrief(
	brief: string,
	opts: { cwd?: string; data?: string; env?: Record<string, string | undefined> } = {},
): boolean {
	const cwd = opts.cwd ?? "";
	const data = opts.data ?? dataDir();
	const isCodeRepo = Boolean(cwd && shouldIsolate(gitTop(cwd), false, data));
	return isNonCodingMissionText(brief, { isCodeRepo, env: opts.env ?? process.env });
}

export function nonCodingMissionFooter(
	brief: string,
	opts: { cwd?: string; data?: string; env?: Record<string, string | undefined> } = {},
): string | undefined {
	return isNonCodingMissionBrief(brief, opts) ? NON_CODING_LINE : undefined;
}

export function addProjectFooter(
	input: any,
	conv = process.env.DOTZ_CONV,
	cwd = "",
	data = dataDir(),
	env: Record<string, string | undefined> = process.env,
): void {
	const context = typeof input?.context === "string" ? input.context : "";
	for (const item of Array.isArray(input?.tasks) ? input.tasks : [input]) {
		const field = typeof item?.prompt === "string" ? "prompt" : typeof item?.task === "string" ? "task" : undefined;
		if (!field) continue;
		const brief = `${item[field]}\n${context}`;
		const project = item[field].includes(PROJECT_MARKER) ? undefined : projectFooter(brief, conv, cwd, data);
		const folders = item[field].includes(FOLDER_RULES_MARKER) ? [] : folderRules(brief, cwd);
		const browser = item[field].includes(BROWSER_TEST_MARKER) ? undefined : browserTestingFooter(brief);
		const nonCoding = item[field].includes(NON_CODING_MARKER) ? undefined : nonCodingMissionFooter(brief, { cwd, data, env });
		for (const footer of [...(project ? [project] : []), ...folders, ...(browser ? [browser] : []), ...(nonCoding ? [nonCoding] : [])]) item[field] = `${item[field]}\n\n${footer}`;
	}
}

// OmO's task tool (omo-task) takes one worker as `{prompt, category | subagent_type, ...}` or several as `{tasks: [{prompt, ...}]}`,
// with isolation per call or item: `isolated`, `apply` (false = keep the change as a patch and merge nothing) and `merge`
// ("patch"). The same brief rules apply; parallel writing workers (two or more in the call) are isolated with apply:false,
// so their change comes back as `isolation: retained via <backend> -> <dir>/root.patch` in the task completion. A lone
// writer and read-only agents run in place.
const OMO_READ_ONLY = /^(explore|librarian|oracle|plan-|.*review|.*qa-)/;
export const isOmoTaskInput = (input: any) => typeof input?.prompt === "string" || (Array.isArray(input?.tasks) && input.tasks.some((t: any) => typeof t?.prompt === "string"));
// senpi applies a tool_call handler's changes only when `event.input` is mutated in place, so the items are edited where they are.
export function checkOmoTaskInput(input: any, isolate = true, roots: string[] = [], g: GuardConfig): { reason: string } | { input: any } {
	const items: any[] = Array.isArray(input?.tasks) ? input.tasks : [input];
	const problems: string[] = [];
	items.forEach((item, i) => {
		const brief = typeof item?.prompt === "string" ? item.prompt : "";
		const label = Array.isArray(input?.tasks) ? `tasks[${i}]` : "the task";
		if (!DONE_MARKER.test(brief)) problems.push(`${label} has no observable done-condition (add an "Acceptance:" or "Done when:" line)`);
		if (brief.length > g.max_brief_chars) problems.push(`${label} brief is ${brief.length} chars; pass paths instead of pasted contents (limit ${g.max_brief_chars})`);
		if (longestFence(brief) > g.max_fence_lines) problems.push(`${label} pastes a code block over ${g.max_fence_lines} lines; pass the path and line range instead`);
		const leaked = secretIn(brief, { dataDir: dataDir() });
		if (leaked) problems.push(`${label} ${leaked}; pass the file path in ~/.dotz/secrets instead of pasting values`);
	});
	if (problems.length) return { reason: `Worker brief rejected by the guard (worker-brief rules):\n- ${problems.join("\n- ")}\nRewrite the task call and retry.` };
	const writes = (item: any) => !OMO_READ_ONLY.test(String(item?.subagent_type ?? ""));
	const parallel = isolate && items.filter(writes).length > 1;
	for (const item of items) {
		if (typeof item?.prompt === "string" && !item.prompt.includes(BUDGET_MARKER)) item.prompt = `${item.prompt}\n\n${budgetLine(g)}`;
		if (!writes(item)) continue;
		// Said explicitly, so neither the orchestrator's own `isolated: true` nor an omo.json `task.isolation.enabled` isolates
		// a lone writer, or a worker where isolation cannot start (OmO refuses apply/merge without isolation).
		if (!parallel) {
			item.isolated = false;
			delete item.apply;
			delete item.merge;
			continue;
		}
		item.isolated = true;
		item.apply = false;
		item.merge = "patch";
		if (typeof item.prompt === "string") item.prompt = relativizeRoots(withWorktreeLine(item.prompt), roots);
	}
	return { input };
}

// The orchestrator's task workers run on its own live model and effort (owner 2026-10-27: work asked for in a mail, kakao or
// monitor conversation runs on the main orchestrator's model, never the reply model or a smaller worker model). OmO takes a
// `model` only beside `subagent_type` and refuses it beside `category` (category_with_model), so a subagent_type worker is
// pinned here and a category worker's model is dropped: its category runs on the same model through the
// dotz-orchestrator-workers profile (hub/runtime/omo.ts). Edited in place, as checkOmoTaskInput.
// Lookups run lighter (owner 2026-10-27): explore and librarian take the configured lookup model (config.json models.lookups, default
// Sonnet 5.5 medium) on the subscription login, in OmO's provider names; the quick category gets it through the profile (hub/runtime/omo.ts),
// from the same setting. On an API-key session they follow the pin. `lookupPin` is the configured one; LOOKUP_PIN is the default's.
export const LOOKUP_PIN = omoProviderName(DEFAULT_LOOKUP_MODEL);
const LOOKUP_AGENTS = /^(explore|librarian)$/;
export function pinOmoTaskModel(input: any, pin: string, keep: (model: unknown) => boolean = () => false, lookupPin = LOOKUP_PIN): void {
	for (const item of Array.isArray(input?.tasks) ? input.tasks : [input]) {
		if (!item || typeof item !== "object") continue;
		const agent = typeof item.subagent_type === "string" ? item.subagent_type.trim() : "";
		if (agent && keep(item.model)) continue; // an expensive model the owner allowed for this job (grant) stays
		if (agent) item.model = LOOKUP_AGENTS.test(agent) && pin.startsWith("anthropic-subscription/") ? lookupPin : pin;
		else delete item.model;
	}
	if (Array.isArray(input?.tasks)) delete input.model;
}
// A conversation on its own model keeps its workers on main's: the hub writes that pin to DOTZ_WORKER_PIN_FILE (hub/convsessions.ts) only then.
export const ownWorkerPin = (file: string | undefined): string | undefined => (file && existsSync(file) ? readFileSync(file, "utf8").trim() || undefined : undefined);
// The live session's model as a task pin (`provider/model[:effort]`, OmO's own provider names), or undefined before one is known.
export function livePin(model: { provider?: string; id?: string } | undefined, effort: unknown): string | undefined {
	if (!model?.provider || !model.id) return undefined;
	const level = typeof effort === "string" && effort && effort !== "off" ? `:${effort}` : "";
	return `${model.provider}/${model.id}${level}`;
}
