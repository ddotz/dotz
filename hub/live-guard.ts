// Throwaway dotz sessions (tests, runtime probes, a copy of the orchestrator someone started by hand) must not reach the
// owner's real Discord or write the live state: on 2026-10-20 such a copy posted a second [done] to 작업로그 and wrote a
// made-up entry into state.json. Pure helpers, shared by the gateway (hub/discord.ts: a gateway on a temp data dir does
// not connect) and the dotz extension (its gateway calls go to a dry-run sink and its writes into the live data dir are
// refused). DOTZ_ALLOW_LIVE=1 lets a deliberate end-to-end run through.
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { scopeReaches, writeScopes, writtenPaths } from "./codeguard.ts";

export const TEMP_PATH = /^\/(private\/)?(tmp|var\/folders)\//;
const isTempPath = (p: string): boolean => TEMP_PATH.test(resolve(p) + "/") || resolve(p).startsWith(resolve(tmpdir()) + "/");
const allowLive = (env: Record<string, string | undefined> = process.env): boolean => env.DOTZ_ALLOW_LIVE === "1";
const dryRunFile = (): string => join(tmpdir(), "dotz-dry-run.jsonl");

// Why a gateway on this data dir runs without Discord, or undefined for a live one.
export function gatewayDryRun(dataDir: string, env: Record<string, string | undefined> = process.env): string | undefined {
	if (allowLive(env)) return undefined;
	if (env.DOTZ_DRY_RUN === "1") return "DOTZ_DRY_RUN=1";
	if (isTempPath(dataDir)) return `temp data dir ${dataDir}`;
	return undefined;
}

export const hubPid = (dataDir: string): number | undefined => {
	try {
		const n = Number(readFileSync(join(dataDir, "hub.pid"), "utf8").trim());
		return n > 0 ? n : undefined;
	} catch {
		return undefined;
	}
};

// The parent chain of a process, nearest first, from one `ps -axo pid=,ppid=` listing; bounded so a cycle cannot spin.
export function ancestorPids(pid = process.pid, maxDepth = 32): number[] {
	let listing = "";
	try {
		listing = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 10_000 /* one process table read */, stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return [];
	}
	const parentOf = new Map<number, number>();
	for (const line of listing.split("\n")) {
		const [p, pp] = line.trim().split(/\s+/).map(Number);
		if (p && pp !== undefined) parentOf.set(p, pp);
	}
	const chain: number[] = [];
	for (let cur = parentOf.get(pid); cur && cur > 1 && chain.length < maxDepth; cur = parentOf.get(cur)) chain.push(cur);
	return chain;
}

// This process's chain, read once: the extension asks on every tool call, and a fork of ps (~13 ms) each time adds up.
let ownChain: number[] | undefined;
const ownAncestors = (): number[] => (ownChain ??= ancestorPids());

// Why this extension process is a throwaway, or undefined for the owner's live orchestrator or lane. The gateway starts
// those itself (the pid in hub.pid is an ancestor: the direct parent for an orchestrator or lane, further up for a
// worker such as a conversation session's task subagent); an orchestrator or lane process outside the gateway's tree is
// a copy. A terminal session (neither role) is the owner's own and is never treated as one. `ancestors` (parent chain,
// nearest first) is read from ps only when the direct parent is not the gateway.
export function throwawayReason(
	o: { env?: Record<string, string | undefined>; ppid?: number; hubPid?: number; ancestors?: () => number[] } = {},
): string | undefined {
	const env = o.env ?? process.env;
	if (allowLive(env)) return undefined;
	if (env.DOTZ_DRY_RUN === "1") return "DOTZ_DRY_RUN=1";
	if (env.DOTZ_LANE === "probe") return "a runtime probe";
	const role = env.DOTZ_ORCHESTRATOR === "1" ? "orchestrator" : env.DOTZ_LANE ? `lane ${env.DOTZ_LANE}` : undefined;
	if (!role) return undefined;
	const ppid = o.ppid ?? process.ppid;
	if (o.hubPid === undefined) return `a ${role} process with no live gateway (no hub.pid)`;
	if (ppid !== o.hubPid && !(o.ancestors ?? ownAncestors)().includes(o.hubPid)) return `a ${role} process the live gateway did not start (parent ${ppid}, gateway ${o.hubPid})`;
	return undefined;
}

// Why this process may not append to the event logs of its data dir, or undefined when it may. Those logs are the owner's chat: the web reads its
// history from them, so a line there shows up as a message (2026-11-04 15:19 UTC: a worker's `bun /tmp/.../probe2.ts` imported hub/events.ts, had no
// test preload and no DOTZ_DIR, and its emit("outbox", ...) reached the owner's real web chat as a fake draft). Only the gateway writes them; a
// throwaway data dir is free, and DOTZ_ALLOW_LIVE=1 lets a deliberate end-to-end run through.
const GATEWAY_ENTRY = /[\\/]hub[\\/]main\.ts$/;
export function liveEmitRefusal(dataDir: string, env: Record<string, string | undefined> = process.env, entry = Bun.main): string | undefined {
	if (allowLive(env) || (env.DOTZ_DIR && isTempPath(dataDir)) || GATEWAY_ENTRY.test(entry)) return undefined;
	return `refused: ${entry} is not the gateway and would write the live event log in ${dataDir}. Set DOTZ_DIR to a temp dir (or DOTZ_ALLOW_LIVE=1 for a deliberate run).`;
}
// `bun test` without the suite's preload (it comes from ./bunfig.toml, so a run from any other cwd has none) must stop before it can touch a real data dir.
export const testDataRefusal = (dataDir: string, env: Record<string, string | undefined> = process.env): string | undefined =>
	env.NODE_ENV === "test" && !isTempPath(dataDir) ? `refused: a test run on the live data dir ${dataDir}. Run bun test from the repo root (bunfig.toml loads hub/runtime/test-setup.ts).` : undefined;

function resolveRealPath(path: string, depth = 0): string {
	const abs = resolve(path);
	try {
		return realpathSync(abs);
	} catch {
		if (depth < 16 && lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink()) {
			return resolveRealPath(resolve(dirname(abs), readlinkSync(abs)), depth + 1);
		}
		const up = dirname(abs);
		return up === abs ? abs : join(resolveRealPath(up, depth), basename(abs));
	}
}

export function isGitWorktree(path: string): boolean {
	const target = resolveRealPath(path);
	let cur = statSync(target, { throwIfNoEntry: false })?.isDirectory() ? target : dirname(target);
	for (;;) {
		const st = statSync(join(cur, ".git"), { throwIfNoEntry: false });
		if (st) return st.isFile();
		const up = dirname(cur);
		if (up === cur) return false;
		cur = up;
	}
}

export function liveAgyPluginRefusal(
	pluginDir: string,
	env: Record<string, string | undefined> = process.env,
	entry = Bun.main,
	hookPath?: string,
): string | undefined {
	const target = resolveRealPath(pluginDir);
	const tmpReal = `${resolveRealPath(tmpdir())}/`;
	if (isTempPath(target) || target.startsWith(tmpReal)) return undefined;
	if (env.NODE_ENV === "test" || env.DOTZ_TEST_DIR) {
		return `refused: a test run cannot write the live agy plugin at ${pluginDir}. Set DOTZ_AGY_PLUGIN_DIR to a temp dir (bunfig.toml loads hub/runtime/test-setup.ts).`;
	}
	if (allowLive(env)) return undefined;
	if (env.DOTZ_DRY_RUN === "1" || (env.DOTZ_DIR && isTempPath(env.DOTZ_DIR))) {
		return `refused: a throwaway run cannot write the live agy plugin at ${pluginDir}. Set DOTZ_AGY_PLUGIN_DIR to a temp dir (or DOTZ_ALLOW_LIVE=1 for a deliberate run).`;
	}
	for (const source of hookPath ? [hookPath, entry] : [entry]) {
		const sourceReal = resolveRealPath(source);
		if (isGitWorktree(sourceReal)) {
			return `refused: ${source} is in a git worktree and would write the live agy plugin at ${pluginDir}. Set DOTZ_AGY_PLUGIN_DIR to a temp dir (or DOTZ_ALLOW_LIVE=1 for a deliberate run).`;
		}
		if (isTempPath(sourceReal) || sourceReal.startsWith(tmpReal)) {
			return `refused: ${source} is in a temp folder and would write the live agy plugin at ${pluginDir}. Set DOTZ_AGY_PLUGIN_DIR to a temp dir (or DOTZ_ALLOW_LIVE=1 for a deliberate run).`;
		}
	}
	if (!GATEWAY_ENTRY.test(entry)) {
		return `refused: ${entry} is not the gateway and would write the live agy plugin at ${pluginDir}. Set DOTZ_AGY_PLUGIN_DIR to a temp dir (or DOTZ_ALLOW_LIVE=1 for a deliberate run).`;
	}
	return undefined;
}

// The live data dir a throwaway must not write: the default ~/.dotz, or DOTZ_DIR unless that is a temp one.
export const liveDataDir = (dataDir: string): string | undefined => (isTempPath(dataDir) ? undefined : resolve(dataDir));
export const defaultDataDir = (): string => join(homedir(), ".dotz");

export function scenarioDataRefusal(dataDir: string | undefined): string | undefined {
	if (!dataDir) return "refused: scenario requires a temp DOTZ_DIR (got unset/empty). Run via bun test from the repo root.";
	const real = resolveRealPath(dataDir);
	const tmpReal = `${resolveRealPath(tmpdir())}/`;
	if (liveDataDir(dataDir) || (!isTempPath(real) && !real.startsWith(tmpReal))) {
		return `refused: scenario cannot run on non-temp DOTZ_DIR ${dataDir}. Run via bun test from the repo root (or set DOTZ_DIR to a temp dir).`;
	}
	return undefined;
}

const SHELL_ANY_ARG = /^(rm|rmdir|mkdir|touch|truncate|chmod|chown|unlink|mv|tee|dd)$/;
const SHELL_LAST_ARG = /^(cp|rsync|ln|install|scp)$/;
const JS_WRITE = /\b(Bun\.write|write|(?:writeFileSync|writeFile)|appendFile(?:Sync)?|mkdir(?:Sync)?|rm(?:Sync)?|rmdir(?:Sync)?|unlink(?:Sync)?|truncate(?:Sync)?|rename(?:Sync)?|cp(?:Sync)?|copyFile(?:Sync)?|symlink(?:Sync)?)\s*\(([^)]*)/g;
const unquote = (t: string): string => t.replace(/^["'`({]+|["'`)};,]+$/g, "");

// The paths a shell or eval text writes: redirect and tee targets, any path of rm/mkdir/touch/mv/sed -i, the destination
// (last argument or -t) of cp/rsync/ln/install, and the target argument of a JS write call. A JS target that is a
// variable is resolved through its one assignment in the text, or kept as `?` (unknown) so the caller stays strict.
function writeTargets(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/(?<![=<>-])(?:\d|&)?>>?\|?\s*([^\s;&|<>()]+)/g)) out.push(unquote(m[1]!));
	for (const seg of text.split(/\n|;|&&|\|\||\||\$\(|`/)) {
		const words = seg.trim().split(/\s+/).map(unquote).filter(Boolean);
		const i = words.findIndex(w => SHELL_ANY_ARG.test(w) || SHELL_LAST_ARG.test(w) || w === "sed" || w === "perl");
		if (i < 0) continue;
		const cmd = words[i]!;
		const args = words.slice(i + 1);
		if (cmd === "sed" || cmd === "perl") {
			if (args.some(a => /^-[a-zA-Z]*i/.test(a))) out.push(...args.filter(a => !a.startsWith("-")));
		} else if (SHELL_ANY_ARG.test(cmd)) out.push(...args.map(a => a.replace(/^of=/, "")));
		else {
			const t = args.findIndex(a => a === "-t" || a.startsWith("--target-directory"));
			const plain = args.filter(a => !a.startsWith("-"));
			if (t >= 0) out.push(args[t]!.includes("=") ? args[t]!.split("=")[1]! : (args[t + 1] ?? ""));
			else if (plain.length) out.push(plain[plain.length - 1]!);
		}
	}
	for (const m of text.matchAll(JS_WRITE)) {
		const fn = m[1]!;
		const args = m[2]!.split(",").map(a => a.trim());
		const picked = /^(cp|copyFile|symlink)/.test(fn) ? [args[1] ?? ""] : /^rename/.test(fn) ? args.slice(0, 2) : [args[0] ?? ""];
		for (const a of picked) {
			if (/^["'`]/.test(a)) out.push(unquote(a));
			else if (/^[A-Za-z_$][\w$.]*$/.test(a)) out.push(text.match(new RegExp(`\\b${a.replace(/[.$]/g, "\\$&")}\\s*=\\s*([^;\\n]+)`))?.[1] ?? "?");
			else if (a) out.push(a);
		}
	}
	return out;
}

// A write/edit into the live data dir, or a shell/eval command whose write target is inside it (see writeTargets); the
// data dir as a read source (`cp ~/.dotz/x ~/work/`, `cat`) is fine. After a `cd` into the data dir, or with an unknown JS
// write target, any write in a command that names the dir counts.
export function liveWrite(event: any, liveDirs: string[], cwd = process.cwd()): string | undefined {
	const tool = String(event?.toolName ?? "");
	const input = event?.input ?? {};
	const dirs = liveDirs.map(d => resolve(d));
	// A relative path is the tool's, so it resolves against the call's cwd, not this process's (which may itself sit under the data dir).
	const under = (p: string) => {
		const abs = resolve(cwd, p.replace(/^~(?=\/)/, homedir()));
		return dirs.find(d => abs === d || abs.startsWith(`${d}/`));
	};
	if (tool !== "bash" && tool !== "eval") {
		for (const p of writtenPaths(tool, input)) {
			const d = under(p);
			if (d) return `${tool} ${p} (inside the live data dir ${d})`;
		}
		for (const scope of writeScopes(tool, input, cwd)) {
			const d = dirs.find(dir => scopeReaches(scope, dir));
			if (d) return `${tool} ${scope} (reaches the live data dir ${d})`;
		}
		return undefined;
	}
	const text = String(input.command ?? input.code ?? "");
	const names = (s: string) => dirs.find(d => s.includes(d) || (d === resolve(defaultDataDir()) && /~\/\.dotz\b|\$HOME\/\.dotz\b/.test(s)));
	const named = names(text);
	if (!named) return undefined;
	const targets = writeTargets(text);
	const forms = [...dirs.map(d => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "~/\\.dotz", "\\$HOME/\\.dotz"].join("|");
	const insideDir = new RegExp(`(\\bcd\\s+|\\bcwd\\s*[:(]\\s*)["'\`]?(${forms})`).test(text);
	const hit = targets.map(names).find(Boolean) ?? ((insideDir && targets.length) || targets.includes("?") ? named : undefined);
	return hit ? `a ${tool} command that writes into the live data dir ${hit}` : undefined;
}

// What a throwaway's gateway call does instead: one line in the dry-run sink, and an answer saying nothing was sent.
export function dryRun(path: string, init: { method?: string; body?: unknown }, reason: string, file = dryRunFile()): Record<string, unknown> {
	appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), reason, method: init.method ?? "GET", path, body: typeof init.body === "string" ? init.body.slice(0, 2000) : undefined })}\n`);
	const why = `dry run: ${reason}; nothing was sent or changed (logged to ${file}). Set DOTZ_ALLOW_LIVE=1 for a deliberate live run.`;
	return { ok: false, delivered: false, dryRun: true, reason: why, error: why };
}
