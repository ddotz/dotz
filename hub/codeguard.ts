// On an install that is not a developer checkout (hub/selfupdate-local.ts lockedCodeDir), the orchestrator, lanes and their workers
// do not change the dotz code folder: a commit there later conflicts with every update. Pure checks, shared by the omp/OmO extension
// (extension/index.ts) and the Claude Code deny hook (hub/runtime/claude-deny-hook.ts).
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
export { netSessionBlock } from "./net-guard.ts";
export { projectWriteBlock } from "./project-write-guard.ts";
export { secretIn } from "./secret-scan.ts";

export const CODE_LOCK_REASON = "이 설치의 dotz 코드는 고치지 않아요. 개인 설정은 ~/.dotz/custom, features, RULES.md에 넣어요. 모두에게 필요한 수정은 보고로 남겨요.";

const WRITE_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit", "notebook_edit", "apply_patch", "ast_edit"]);
const SHELL_TOOLS = new Set(["bash", "eval"]);
// git [-C dir] [-c k=v] [--opt] <history-changing subcommand>
const GIT_CHANGE = /\bgit\b(?:\s+(?:-[Cc]\s+\S+|--?[A-Za-z][\w-]*(?:=\S+)?))*\s+(?:commit|am|cherry-pick|merge|rebase)(?![\w-])/;

const SECTION = /^\[([^\]\n]+?)(?:#[^\]\n]*)?\][ \t]*$/;
const PATCH_FILE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to|Edit File):[ \t]*(.+?)(?: all)?[ \t]*$/;
const MOVE_TO = /^MV[ \t]+(\S.*?)[ \t]*$/;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const texts = (value: unknown): string[] => (typeof value === "string" ? [value] : Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

const real = (p: string): string => {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
};
const inside = (path: string, dir: string): boolean => {
	const p = resolve(path);
	return [p, real(p)].some(x => x === dir || x.startsWith(`${dir}/`));
};

function unwrap(tool: string, input: unknown): { name: string; fields: Record<string, unknown> } | undefined {
	const fields = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
	if (!WRITE_TOOLS.has(tool.toLowerCase())) return undefined;
	const device = /^xd:\/\/([\w-]+)/.exec(String(fields.path ?? ""))?.[1];
	if (!device) return { name: tool.toLowerCase(), fields };
	try {
		return unwrap(device, JSON.parse(String(fields.content)));
	} catch {
		return undefined;
	}
}

/** The local files a write-capable tool call names, whatever its edit mode: `path`, `file_path`, `notebook_path` and `paths[]`, the `[PATH#TAG]` section headers and `MV` destination of omp's hashline `input`, the `*** Add/Update/Delete File`, `*** Move to` and `*** Edit File` lines of an apply_patch or sloppy `input`, a patch-mode `rename`, and the arguments of a tool written to through `xd://<tool>`. Other tools and internal URLs name none. */
export function writtenPaths(tool: string, input: unknown): string[] {
	const call = unwrap(tool, input);
	if (!call) return [];
	const { fields } = call;
	const found = [...texts(fields.path), ...texts(fields.file_path), ...texts(fields.notebook_path), ...texts(fields.paths)].map(p => SECTION.exec(p.trim())?.[1] ?? p);
	if (Array.isArray(fields.edits)) for (const edit of fields.edits) found.push(...texts((edit as { rename?: unknown } | null)?.rename));
	for (const line of typeof fields.input === "string" ? fields.input.split("\n") : []) {
		const text = line.replace(/\r$/, "");
		const named = SECTION.exec(text)?.[1] ?? PATCH_FILE.exec(text)?.[1] ?? MOVE_TO.exec(text)?.[1];
		if (named) found.push(named.trim().replace(/^(["'])(.*)\1$/, "$2"));
	}
	return [...new Set(found.map(p => p.trim()).filter(p => p && !URL_SCHEME.test(p)))];
}

const GLOB_CHAR = /[*?[{]/;

/** The folders an ast_edit call may rewrite under, absolute: each `paths` entry that is a folder, the fixed prefix of a glob, and the cwd when `paths` is missing or empty (omp then searches the cwd tree). Files and other tools give none. */
export function writeScopes(tool: string, input: unknown, cwd: string): string[] {
	const call = unwrap(tool, input);
	if (call?.name !== "ast_edit") return [];
	const given = texts(call.fields.paths).map(p => p.trim()).filter(Boolean);
	if (!given.length) return [resolve(cwd)];
	const scopes: string[] = [];
	for (const raw of given) {
		if (URL_SCHEME.test(raw)) continue;
		const path = raw.replace(/^~(?=\/|$)/, homedir());
		if (GLOB_CHAR.test(path)) {
			const segments = path.split("/");
			const first = segments.findIndex(s => GLOB_CHAR.test(s));
			scopes.push(resolve(cwd, segments.slice(0, first).join("/") || (path.startsWith("/") ? "/" : ".")));
		} else if (statSync(resolve(cwd, path), { throwIfNoEntry: false })?.isDirectory()) scopes.push(resolve(cwd, path));
	}
	return scopes;
}

/** Whether an ast_edit folder scope and a protected folder or file share ground: the scope sits inside it or contains it. */
export const scopeReaches = (scope: string, target: string): boolean => inside(scope, target) || inside(target, scope);

// Why this tool call is refused, or undefined. `dir`: the locked code folder; `cwd`: where the call runs.
export function codeLockReason(tool: string, input: Record<string, unknown> | undefined, cwd: string, dir: string): string | undefined {
	const name = tool.toLowerCase();
	const root = real(dir);
	if (WRITE_TOOLS.has(name)) {
		const reached = (raw: string) => inside(resolve(cwd, raw.replace(/^~(?=\/|$)/, homedir())), root);
		const locked = writtenPaths(name, input).some(reached) || writeScopes(name, input, cwd).some(scope => scopeReaches(scope, root));
		return locked ? CODE_LOCK_REASON : undefined;
	}
	if (!SHELL_TOOLS.has(name)) return undefined;
	const text = String(input?.command ?? input?.code ?? "");
	if (!GIT_CHANGE.test(text)) return undefined;
	const home = homedir();
	const names = [dir, root].flatMap(d => (d.startsWith(`${home}/`) ? [d, `~${d.slice(home.length)}`, `$HOME${d.slice(home.length)}`] : [d]));
	return inside(String(input?.cwd ?? cwd), root) || names.some(n => text.includes(n)) ? CODE_LOCK_REASON : undefined;
}

/** Matches irreversible outbound zele mail/calendar mutations (including optional global flags before mail/cal). */
export const OUTBOUND_ZELE_MUTATION_RE =
	/\bzele\s+(?:(?:--?[\w-]+=(?:"[^"]*"|'[^']*'|\S+)|--?[\w-]+(?:\s+(?!-|(?:mail|cal)\b)(?:"[^"]*"|'[^']*'|[^\s;&|]+))?)\s+)*(?:mail\s+(?:(?:--?[\w-]+=(?:"[^"]*"|'[^']*'|\S+)|--?[\w-]+(?:\s+(?!-|(?:send|reply|forward|delete|trash)\b)(?:"[^"]*"|'[^']*'|[^\s;&|]+))?)\s+)*(?:send|reply|forward|delete|trash)|cal\s+(?:(?:--?[\w-]+=(?:"[^"]*"|'[^']*'|\S+)|--?[\w-]+(?:\s+(?!-|(?:create|add|update|edit|delete|remove)\b)(?:"[^"]*"|'[^']*'|[^\s;&|]+))?)\s+)*(?:create|add|update|edit|delete|remove))\b/i;

function expandSimpleShellVars(command: string): string {
	const vars = new Map<string, string>();
	for (const m of command.matchAll(/(?:^|[;&|\s])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|]+)/g)) {
		vars.set(m[1]!, m[2]!.replace(/^['"]|['"]$/g, ""));
	}
	if (!vars.size) return command;
	return command.replace(/'[^']*'|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced: string | undefined, bare: string | undefined) => {
		const name = braced ?? bare;
		if (!name) return whole;
		return vars.get(name) ?? whole;
	});
}

function stripBenignShellQuotes(command: string): string {
	return command
		.replace(/\\([a-zA-Z0-9_-])/g, "$1")
		.replace(/"([^"\s]*)"|'([^'\s]*)'/g, (_, dq: string | undefined, sq: string | undefined) => dq ?? sq ?? "");
}

export function isOutboundZeleMutation(command: string): boolean {
	if (OUTBOUND_ZELE_MUTATION_RE.test(command)) return true;
	const expanded = expandSimpleShellVars(command);
	if (expanded !== command && OUTBOUND_ZELE_MUTATION_RE.test(expanded)) return true;
	const normalized = stripBenignShellQuotes(expanded);
	return normalized !== expanded && OUTBOUND_ZELE_MUTATION_RE.test(normalized);
}

const NON_CODING_URL_RE = /https?:\/\/\S+/gi;
const NON_CODING_CODE_RE =
	/(?:^|[\s`'"])[\w./-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|css|scss|vue|svelte|sql|sh|bash|zsh|toml|ya?ml|lock)\b|(?<![\w./:-])(?:src|hub|web|extension|scripts|packages|tests|components|lib)\/|\b(?:git\s+(?:diff|apply|commit|rebase|merge|status|log|checkout|branch|push)|bun\s+(?:test|run|install)|npm\s+(?:test|run)|pytest|vitest|jest|cargo\s+(?:test|build|check)|tsc|eslint|biome|webpack|vite|docker|dockerfile|worktree|codebase|refactor|typecheck|stack\s*trace|compile|build\s+error|unit\s+test|e2e\s+test|pull\s+request|merge\s+conflict|PR\s*#?\d+)\b|코드\s*(?:수정|리팩토링|리뷰|변경|구현)|버그\s*(?:수정|재현|원인)|테스트\s*(?:작성|추가|실행|통과|수정)|타입\s*체크|컴파일|빌드\s*(?:오류|에러|실패)|커밋|머지|워크트리|풀\s*리퀘스트|리포지토리|저장소\s*수정/i;
const NON_CODING_SYSOPS_RE =
	/\b(?:gateway|hub\.log|hub\.pid|daemon|launchctl|tailscale|crontab|cron\b|dotz_(?:watch|schedule|lane|channel|peer|recall|config|auth)|dotz\s+(?:status|restart|config|logs?|gateway)|systemctl|brew\s+(?:install|upgrade|services)|disk\s+usage|free\s+disk|memory\s+usage|cpu\s+usage|port\s+\d+|lsof|pgrep|ps\s+aux|uptime|health\s*check|restart\s+gateway|check\s+logs?|make\s+\S+\.html)\b|게이트웨이\s*(?:상태|재시작|로그|점검)|디스크\s*(?:용량|정리)|프로세스\s*(?:확인|종료)|시스템\s*(?:상태|로그|점검)|dotz\s*(?:설정|로그|상태|재시작)/i;
const NON_CODING_SHORT_RE =
	/\b(?:research|compare|recommend|pricing|quote|cheapest|booking|reserve|itinerary|contract|lease|loan|tax|legal|policy|terms|eligibility|refund|negotiate|inquiry|vendor|competitor|strategy|fact[- ]?check|critic)\b|조사|리서치|비교|추천|최저가|가격|견적|예약|일정|계약|전세|월세|대출|세금|법률|약관|자격|환불|협상|문의|전략|반증|교차\s*검증|사실\s*확인|구매|신청/i;
const NON_CODING_MIN_BODY_CHARS = 28;

export function hasGitRepoOutside(cwd: string, dataDir: string): boolean {
	if (!cwd) return false;
	const home = real(dataDir);
	let cur = resolve(cwd);
	for (;;) {
		if (statSync(join(cur, ".git"), { throwIfNoEntry: false })) return real(cur) !== home;
		const parent = dirname(cur);
		if (parent === cur) return false;
		cur = parent;
	}
}

export function isNonCodingMissionText(
	brief: string,
	opts: { isCodeRepo?: boolean; env?: Record<string, string | undefined> } = {},
): boolean {
	const env = opts.env ?? process.env;
	if (env.DOTZ_LANE) return false;
	if (env.DOTZ_ORCHESTRATOR !== "1" && !env.DOTZ_CONV) return false;
	if (opts.isCodeRepo) return false;
	const withoutUrls = brief.replace(NON_CODING_URL_RE, " ");
	if (NON_CODING_CODE_RE.test(withoutUrls)) return false;
	if (NON_CODING_SYSOPS_RE.test(withoutUrls)) return false;
	if (NON_CODING_SHORT_RE.test(withoutUrls)) return true;
	const body = brief
		.split(/\r?\n/)
		.filter(line => !/^\s*(?:done when|acceptance|estimate|완료 조건|완료 기준)\s*:/i.test(line))
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
	return body.length >= NON_CODING_MIN_BODY_CHARS;
}
