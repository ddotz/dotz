import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { McpTool } from "./mcp-server.ts";

const MAX_OUTPUT_CHARS = 8_000;
const SEARCH_TIMEOUT_MS = 10_000;
const MAX_FALLBACK_FILE_BYTES = 1024 * 1024;
const MAX_WALK_VISITED = 20_000;
const SKIP_DIRS = new Set([".git", "node_modules"]);
const SENSITIVE_FILES = /^(?:\.env(?:\..+)?|\.(?:netrc|npmrc|zsh_history|bash_history)|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?)$/i;
const SENSITIVE_EXTS = /\.(?:pem|key|p12|pfx|keychain|keychain-db)$/i;
const RG_SECURITY_GLOBS = ["--glob", "!**/.git/**", "--glob", "!**/node_modules/**", "--glob", "!**/secrets/**", "--glob", "!.env*", "--glob", "!*.pem", "--glob", "!*.key"];

function canonicalPath(p: string): string {
	const abs = resolve(p);
	try {
		return realpathSync(abs);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM" || code === "ELOOP") return abs;
		throw e;
	}
}

function underOrEqual(target: string, root: string): boolean {
	return target === root || target.startsWith(root + sep);
}

const rootCache = new Map<string, string[]>();

function restrictedRoots(dataDir: string, home: string): string[] {
	const key = `${dataDir}\0${home}`;
	const hit = rootCache.get(key);
	if (hit) return hit;
	const roots = [
		join(dataDir, "secrets"),
		join(home, ".ssh"),
		join(home, ".gnupg"),
		join(home, ".aws"),
		join(home, ".kube"),
		join(home, "Library", "Keychains"),
	].map(canonicalPath);
	if (rootCache.size > 16) rootCache.clear();
	rootCache.set(key, roots);
	return roots;
}

function isRestrictedPathName(candidate: string, roots: readonly string[]): boolean {
	if (roots.some(root => underOrEqual(candidate, root))) return true;
	const parts = candidate.split(sep);
	if (parts.includes(".git")) return true;
	const name = basename(candidate);
	return SENSITIVE_FILES.test(name) || SENSITIVE_EXTS.test(name);
}

function isRestrictedChild(parentAbs: string, parentReal: string, name: string, isSymlink: boolean, roots: readonly string[]): boolean {
	if (name === ".git" || SENSITIVE_FILES.test(name) || SENSITIVE_EXTS.test(name)) return true;
	const fullAbs = join(parentAbs, name);
	const fullReal = parentReal === parentAbs ? fullAbs : join(parentReal, name);
	if (roots.some(root => underOrEqual(fullAbs, root) || (fullReal !== fullAbs && underOrEqual(fullReal, root)))) return true;
	if (isSymlink) return isRestrictedPathName(canonicalPath(fullAbs), roots);
	return false;
}

/** Whether `targetPath` points into a sensitive secret directory or credential file that search/find must never inspect. */
export function isRestrictedSearchPath(targetPath: string, dataDir: string, home = homedir()): boolean {
	const abs = resolve(targetPath);
	const real = canonicalPath(abs);
	const roots = restrictedRoots(dataDir, home);
	return isRestrictedPathName(abs, roots) || (real !== abs && isRestrictedPathName(real, roots));
}

function hasSkippedDir(targetPath: string): boolean {
	const abs = resolve(targetPath);
	if (abs.split(sep).some(part => SKIP_DIRS.has(part))) return true;
	const real = canonicalPath(abs);
	return real !== abs && real.split(sep).some(part => SKIP_DIRS.has(part));
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.floor(value)));
}

function formatLines(lines: string[], truncated: boolean, emptyText: string): string {
	if (lines.length === 0) return emptyText;
	let out = "";
	let kept = 0;
	for (const line of lines) {
		const next = kept === 0 ? line : `\n${line}`;
		if (out.length + next.length > MAX_OUTPUT_CHARS) {
			truncated = true;
			break;
		}
		out += next;
		kept++;
	}
	return truncated ? `${out}\n... (truncated; narrow path, glob, or max_results)` : out;
}

function resolveTarget(rawPath: unknown, cwd: string): string {
	if (typeof rawPath !== "string" || !rawPath.trim()) return resolve(cwd);
	const trimmed = rawPath.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
	return resolve(cwd, trimmed);
}

function resolveTargets(rawPath: unknown, rawPaths: unknown, cwd: string): { targets: string[] } | { error: string } {
	const rawList: string[] = [];
	if (typeof rawPath === "string" && rawPath.trim()) rawList.push(rawPath.trim());
	if (rawPaths !== undefined) {
		if (!Array.isArray(rawPaths)) return { error: "paths must be an array of strings" };
		if (rawPaths.length === 0 && rawList.length === 0) return { error: "paths must contain at least one path" };
		for (const item of rawPaths) {
			if (typeof item !== "string" || !item.trim()) return { error: "paths must contain non-empty strings" };
			rawList.push(item.trim());
		}
	}
	if (rawList.length === 0) return { targets: [resolveTarget(undefined, cwd)] };
	return { targets: [...new Set(rawList.map(item => resolveTarget(item, cwd)))] };
}

function commonDir(targets: string[]): string {
	const dirs = targets.map(t => (lstatSync(t).isFile() ? dirname(t) : t));
	let parts = dirs[0]!.split(sep);
	for (let i = 1; i < dirs.length; i++) {
		const next = dirs[i]!.split(sep);
		let k = 0;
		while (k < parts.length && k < next.length && parts[k] === next[k]) k++;
		parts = parts.slice(0, k);
	}
	return parts.join(sep) || sep;
}

function formatDisplayPath(absFile: string, singleTarget: string | undefined, base: string, singleIsFile: boolean): string {
	if (singleTarget) {
		return singleIsFile ? basename(absFile) : relative(singleTarget, absFile) || basename(absFile);
	}
	return base === sep ? absFile : relative(base, absFile) || basename(absFile);
}

async function runRipgrepStream(
	args: string[],
	cwd: string,
	onLine: (line: string) => boolean,
	signal?: AbortSignal,
): Promise<{ code: number; stderr: string; truncated: boolean; timedOut: boolean }> {
	const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const proc = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe", signal: combined });
	const stderrP = new Response(proc.stderr).text().catch(err => {
		void err;
		return "";
	});
	const exitedP = proc.exited.catch(err => {
		void err;
		return -1;
	});
	const decoder = new TextDecoder();
	let buf = "";
	let truncated = false;
	const reader = proc.stdout.getReader();
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			buf += decoder.decode(value, { stream: true });
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (line && onLine(line)) {
					truncated = true;
					proc.kill();
					break;
				}
			}
			if (truncated) break;
		}
		if (!truncated && buf) {
			if (onLine(buf)) truncated = true;
		}
	} catch (err) {
		if (timeout.aborted || signal?.aborted) {
			truncated = true;
		} else {
			throw err;
		}
	} finally {
		reader.releaseLock();
		if (truncated || timeout.aborted || signal?.aborted) {
			try {
				await proc.stdout.cancel();
			} catch (e) {
				if (!(e instanceof Error)) throw e;
			}
		}
	}
	const [stderr, code] = await Promise.all([stderrP, exitedP]);
	const timedOut = timeout.aborted && !signal?.aborted;
	if (timedOut || signal?.aborted) truncated = true;
	return { code: truncated ? 0 : code, stderr, truncated, timedOut };
}

function makeGlobMatcher(globPattern?: string): ((shown: string, file: string) => boolean) | undefined {
	if (!globPattern) return undefined;
	const negate = globPattern.startsWith("!");
	const raw = negate ? globPattern.slice(1) : globPattern;
	if (!raw) return undefined;
	const glob = new Bun.Glob(raw);
	return (shown, file) => {
		const hit = glob.match(shown) || glob.match(basename(file));
		return negate ? !hit : hit;
	};
}

function findGitRoot(startDir: string): string | undefined {
	let cur = resolve(startDir);
	for (;;) {
		if (existsSync(join(cur, ".git"))) return cur;
		const parent = dirname(cur);
		if (parent === cur) return undefined;
		cur = parent;
	}
}

function walkFiles(
	root: string,
	dataDir: string,
	home: string,
	maxFiles: number,
	deadline = Date.now() + SEARCH_TIMEOUT_MS,
	maxVisited = MAX_WALK_VISITED,
): { files: string[]; truncated: boolean } {
	const roots = restrictedRoots(dataDir, home);
	const rootAbs = resolve(root);
	const rootReal = canonicalPath(rootAbs);
	const out: string[] = [];
	const queue: Array<{ dir: string; real: string }> = [{ dir: rootAbs, real: rootReal }];
	let head = 0;
	let visited = 0;
	let truncated = false;
	while (head < queue.length && out.length < maxFiles) {
		if (Date.now() >= deadline) {
			truncated = true;
			break;
		}
		const { dir, real } = queue[head++]!;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR") continue;
			throw e;
		}
		for (const entry of entries) {
			visited++;
			if (visited > maxVisited) {
				truncated = true;
				break;
			}
			if (SKIP_DIRS.has(entry.name)) continue;
			const isSymlink = entry.isSymbolicLink();
			if (isRestrictedChild(dir, real, entry.name, isSymlink, roots)) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				queue.push({ dir: full, real: real === dir ? full : join(real, entry.name) });
			} else if (entry.isFile()) {
				out.push(full);
				if (out.length >= maxFiles) {
					truncated = true;
					break;
				}
			}
		}
		if (truncated) break;
	}
	return { files: out, truncated };
}

type SearchOptions = {
	pattern: string;
	globPattern?: string;
	literal: boolean;
	ignoreCase: boolean;
	context: number;
	filesOnly: boolean;
	count: boolean;
	maxResults: number;
};

function fallbackSearch(
	targets: string[],
	displayTargets: string[],
	opts: SearchOptions,
	dataDir: string,
	home: string,
): { lines: string[]; truncated: boolean } {
	const singleTarget = displayTargets.length === 1 ? displayTargets[0] : undefined;
	const singleIsFile = Boolean(singleTarget && lstatSync(singleTarget).isFile());
	const base = singleTarget ? (singleIsFile ? dirname(singleTarget) : singleTarget) : commonDir(displayTargets);
	const matchGlob = makeGlobMatcher(opts.globPattern);
	const needle = opts.ignoreCase ? opts.pattern.toLowerCase() : opts.pattern;
	const regex = opts.literal ? undefined : new RegExp(opts.pattern, opts.ignoreCase ? "i" : "");
	const seenFiles = new Set<string>();
	const lines: string[] = [];
	let outChars = 0;
	let matchCount = 0;
	let truncated = false;
	const deadline = Date.now() + SEARCH_TIMEOUT_MS;

	const pushLine = (text: string): boolean => {
		const add = lines.length === 0 ? text.length : text.length + 1;
		if (outChars + add > MAX_OUTPUT_CHARS) {
			truncated = true;
			return true;
		}
		lines.push(text);
		outChars += add;
		return false;
	};

	for (const target of targets) {
		if (Date.now() >= deadline) {
			truncated = true;
			break;
		}
		const st = lstatSync(target);
		const walked = st.isFile() ? { files: [target], truncated: false } : walkFiles(target, dataDir, home, 2_000, deadline);
		if (walked.truncated) truncated = true;
		for (const file of walked.files) {
			if (Date.now() >= deadline) {
				truncated = true;
				return { lines, truncated };
			}
			if (seenFiles.has(file)) continue;
			seenFiles.add(file);
			const shown = formatDisplayPath(file, singleTarget, base, singleIsFile);
			if (matchGlob && !matchGlob(shown, file)) continue;
			let content: string;
			try {
				const info = lstatSync(file);
				if (!info.isFile() || info.size > MAX_FALLBACK_FILE_BYTES) continue;
				content = readFileSync(file, "utf8");
			} catch (e) {
				const code = (e as NodeJS.ErrnoException)?.code;
				if (code === "ENOENT" || code === "EACCES" || code === "EPERM") continue;
				throw e;
			}
			if (content.includes("\0")) continue;
			const rows = content.split("\n");
			const hits: number[] = [];
			for (let i = 0; i < rows.length; i++) {
				const row = rows[i]!;
				const hit = regex ? regex.test(row) : (opts.ignoreCase ? row.toLowerCase().includes(needle) : row.includes(needle));
				if (hit) hits.push(i);
			}
			if (hits.length === 0) continue;

			if (opts.filesOnly || opts.count) {
				if (lines.length >= opts.maxResults) return { lines, truncated: true };
				if (pushLine(opts.filesOnly ? shown : `${shown}:${hits.length}`)) return { lines, truncated: true };
				continue;
			}

			if (opts.context === 0) {
				for (const idx of hits) {
					if (matchCount >= opts.maxResults) return { lines, truncated: true };
					if (pushLine(`${shown}:${idx + 1}:${rows[idx]!.slice(0, 400)}`)) return { lines, truncated: true };
					matchCount++;
				}
				continue;
			}

			const allowedHits: number[] = [];
			for (const idx of hits) {
				if (matchCount >= opts.maxResults) {
					truncated = true;
					break;
				}
				allowedHits.push(idx);
				matchCount++;
			}
			if (allowedHits.length === 0) return { lines, truncated: true };
			const hitSet = new Set(allowedHits);
			const ranges: Array<[number, number]> = [];
			for (const idx of allowedHits) {
				const start = Math.max(0, idx - opts.context);
				const end = Math.min(rows.length - 1, idx + opts.context);
				const prev = ranges[ranges.length - 1];
				if (prev && start <= prev[1] + 1) prev[1] = Math.max(prev[1], end);
				else ranges.push([start, end]);
			}
			for (const [start, end] of ranges) {
				if (lines.length > 0 && pushLine("--")) return { lines, truncated: true };
				for (let j = start; j <= end; j++) {
					const sepChar = hitSet.has(j) ? ":" : "-";
					if (pushLine(`${shown}${sepChar}${j + 1}${sepChar}${rows[j]!.slice(0, 400)}`)) return { lines, truncated: true };
				}
			}
			if (truncated) return { lines, truncated: true };
		}
	}
	return { lines, truncated };
}

async function executeGitGrep(
	gitBin: string,
	searchable: string[],
	displayTargets: string[],
	opts: SearchOptions,
	dataDir: string,
	home: string,
	signal?: AbortSignal,
): Promise<{ content: { type: string; text: string }[]; isError?: boolean } | undefined> {
	const singleTarget = displayTargets.length === 1 ? searchable[0] : undefined;
	const singleIsFile = Boolean(singleTarget && lstatSync(singleTarget).isFile());
	const runCwd = singleTarget ? (singleIsFile ? dirname(singleTarget) : singleTarget) : commonDir(displayTargets);
	const gitRoot = findGitRoot(runCwd);
	if (!gitRoot) return undefined;
	const gitRootReal = canonicalPath(gitRoot);
	if (!searchable.every(t => underOrEqual(canonicalPath(t), gitRootReal))) return undefined;

	const searchArgs = singleTarget
		? [singleIsFile ? basename(singleTarget) : "."]
		: searchable.map(t => relative(runCwd, t) || ".");
	const args = [gitBin, "grep", "--no-color", "-I", "--untracked"];
	if (opts.filesOnly) args.push("-l");
	else if (opts.count) args.push("-c", "-z");
	else if (opts.context > 0) args.push("-n", "-C", String(opts.context));
	else args.push("-n", "-z");
	args.push(opts.literal ? "-F" : "-E");
	if (opts.ignoreCase) args.push("-i");
	args.push("-e", opts.pattern, "--", ...searchArgs, ":(exclude)node_modules", ":(exclude)**/node_modules/**");

	const matchGlob = makeGlobMatcher(opts.globPattern);
	const allowedCache = new Map<string, boolean>();
	const isAllowed = (absFile: string): boolean => {
		let ok = allowedCache.get(absFile);
		if (ok === undefined) {
			ok = !isRestrictedSearchPath(absFile, dataDir, home) && !hasSkippedDir(absFile);
			allowedCache.set(absFile, ok);
		}
		return ok;
	};

	const out: string[] = [];
	let outChars = 0;
	let matchCount = 0;
	let trailingAfterLimit = 0;
	let lastMatchFile = "";
	let pendingSep = false;
	const pushLine = (text: string): boolean => {
		const add = out.length === 0 ? text.length : text.length + 1;
		if (outChars + add > MAX_OUTPUT_CHARS) return true;
		out.push(text);
		outChars += add;
		return false;
	};

	const ran = await runRipgrepStream(
		args,
		runCwd,
		line => {
			if (opts.filesOnly) {
				const absFile = resolve(runCwd, line);
				const shown = formatDisplayPath(absFile, singleTarget, runCwd, singleIsFile);
				if (!isAllowed(absFile) || (matchGlob && !matchGlob(shown, absFile))) return false;
				if (out.length >= opts.maxResults) return true;
				return pushLine(shown);
			}
			if (opts.count) {
				const nulIdx = line.indexOf("\0");
				if (nulIdx <= 0) return false;
				const absFile = resolve(runCwd, line.slice(0, nulIdx));
				const shown = formatDisplayPath(absFile, singleTarget, runCwd, singleIsFile);
				if (!isAllowed(absFile) || (matchGlob && !matchGlob(shown, absFile))) return false;
				if (out.length >= opts.maxResults) return true;
				return pushLine(`${shown}:${line.slice(nulIdx + 1)}`);
			}
			if (opts.context === 0) {
				const nul1 = line.indexOf("\0");
				const nul2 = nul1 > 0 ? line.indexOf("\0", nul1 + 1) : -1;
				if (nul1 <= 0 || nul2 <= nul1 + 1) return false;
				const absFile = resolve(runCwd, line.slice(0, nul1));
				const shown = formatDisplayPath(absFile, singleTarget, runCwd, singleIsFile);
				if (!isAllowed(absFile) || (matchGlob && !matchGlob(shown, absFile))) return false;
				if (matchCount >= opts.maxResults) return true;
				const lineno = line.slice(nul1 + 1, nul2);
				const content = line.slice(nul2 + 1).slice(0, 400);
				if (pushLine(`${shown}:${lineno}:${content}`)) return true;
				matchCount++;
				return false;
			}
			if (line === "--") {
				if (matchCount >= opts.maxResults) return true;
				if (out.length > 0) pendingSep = true;
				return false;
			}
			const m = /^(.+?)([:-])(\d+)\2(.*)$/.exec(line);
			if (!m) return false;
			const absFile = resolve(runCwd, m[1]!);
			const shown = formatDisplayPath(absFile, singleTarget, runCwd, singleIsFile);
			if (!isAllowed(absFile) || (matchGlob && !matchGlob(shown, absFile))) return false;
			const sepChar = m[2]!;
			const isMatch = sepChar === ":";
			if (matchCount >= opts.maxResults) {
				if (isMatch || absFile !== lastMatchFile || trailingAfterLimit >= opts.context) return true;
				trailingAfterLimit++;
			}
			if (pendingSep) {
				pendingSep = false;
				if (pushLine("--")) return true;
			}
			if (pushLine(`${shown}${sepChar}${m[3]!}${sepChar}${m[4]!.slice(0, 400)}`)) return true;
			if (isMatch) {
				matchCount++;
				lastMatchFile = absFile;
			}
			return false;
		},
		signal,
	);
	if (ran.code === 1 && out.length === 0) return { content: [{ type: "text", text: "no matches" }] };
	if (ran.code !== 0) return undefined;
	return { content: [{ type: "text", text: formatLines(out, ran.truncated, "no matches") }] };
}

async function executeSearch(
	rgBin: string | null,
	gitBin: string | null,
	p: Record<string, unknown>,
	dataDir: string,
	home: string,
	signal?: AbortSignal,
): Promise<{ content: { type: string; text: string }[]; isError?: boolean }> {
	const pattern = typeof p.pattern === "string" ? p.pattern : "";
	if (!pattern) return { content: [{ type: "text", text: "pattern is required" }], isError: true };
	const resolved = resolveTargets(p.path, p.paths, process.cwd());
	if ("error" in resolved) return { content: [{ type: "text", text: resolved.error }], isError: true };
	for (const target of resolved.targets) {
		if (isRestrictedSearchPath(target, dataDir, home)) return { content: [{ type: "text", text: `search refused: ${target} is a restricted secret path` }], isError: true };
		if (!existsSync(target)) return { content: [{ type: "text", text: `path not found: ${target}` }], isError: true };
	}
	const filesOnly = p.files_only === true;
	const count = p.count === true;
	if (filesOnly && count) return { content: [{ type: "text", text: "files_only and count cannot be combined" }], isError: true };

	const searchable = resolved.targets.filter(t => !hasSkippedDir(t));
	if (searchable.length === 0) return { content: [{ type: "text", text: "no matches" }] };

	const glob = typeof p.glob === "string" && p.glob.trim() ? p.glob.trim() : undefined;
	const literal = p.literal === true;
	const ignoreCase = p.ignore_case === true;
	const context = filesOnly || count ? 0 : clampInt(p.context, 0, 0, 20);
	const maxResults = clampInt(p.max_results, 50, 1, 200);

	if (rgBin) {
		const singleTarget = resolved.targets.length === 1 ? searchable[0] : undefined;
		const singleIsFile = Boolean(singleTarget && lstatSync(singleTarget).isFile());
		const runCwd = singleTarget ? (singleIsFile ? dirname(singleTarget) : singleTarget) : commonDir(resolved.targets);
		const searchArgs = singleTarget
			? [singleIsFile ? basename(singleTarget) : "."]
			: searchable.map(t => relative(runCwd, t) || ".");
		const args = [rgBin, "--color=never", "--max-filesize", "1M", ...RG_SECURITY_GLOBS];
		if (filesOnly) {
			args.push("--files-with-matches");
		} else if (count) {
			args.push("--count", "--with-filename", "--null");
		} else {
			args.push("--no-heading", "--line-number", "--with-filename", "--null", "--max-columns", "400", "--max-columns-preview");
			if (context > 0) args.push("--context", String(context));
		}
		if (literal) args.push("--fixed-strings");
		if (ignoreCase) args.push("--ignore-case");
		if (glob) args.push("--glob", glob);
		args.push("--", pattern, ...searchArgs);

		const out: string[] = [];
		let outChars = 0;
		let matchCount = 0;
		let trailingAfterLimit = 0;
		let lastMatchFile = "";
		let pendingSep = false;

		const pushLine = (text: string): boolean => {
			const add = out.length === 0 ? text.length : text.length + 1;
			if (outChars + add > MAX_OUTPUT_CHARS) return true;
			out.push(text);
			outChars += add;
			return false;
		};

		const allowedCache = new Map<string, boolean>();
		const isAllowed = (absFile: string): boolean => {
			let ok = allowedCache.get(absFile);
			if (ok === undefined) {
				ok = !isRestrictedSearchPath(absFile, dataDir, home) && !hasSkippedDir(absFile);
				allowedCache.set(absFile, ok);
			}
			return ok;
		};

		const ran = await runRipgrepStream(
			args,
			runCwd,
			line => {
				if (filesOnly) {
					const absFile = resolve(runCwd, line);
					if (!isAllowed(absFile)) return false;
					if (out.length >= maxResults) return true;
					return pushLine(formatDisplayPath(absFile, singleTarget, runCwd, singleIsFile));
				}
				if (count) {
					const nulIdx = line.indexOf("\0");
					if (nulIdx <= 0) return false;
					const absFile = resolve(runCwd, line.slice(0, nulIdx));
					if (!isAllowed(absFile)) return false;
					if (out.length >= maxResults) return true;
					return pushLine(`${formatDisplayPath(absFile, singleTarget, runCwd, singleIsFile)}:${line.slice(nulIdx + 1)}`);
				}
				if (context > 0 && line === "--") {
					if (matchCount >= maxResults) return true;
					if (out.length > 0) pendingSep = true;
					return false;
				}
				const nulIdx = line.indexOf("\0");
				if (nulIdx <= 0) return false;
				const absFile = resolve(runCwd, line.slice(0, nulIdx));
				if (!isAllowed(absFile)) return false;
				const rest = line.slice(nulIdx + 1);
				let digits = 0;
				while (digits < rest.length && rest.charCodeAt(digits) >= 48 && rest.charCodeAt(digits) <= 57) digits++;
				const sepChar = rest[digits];
				if (digits === 0 || (sepChar !== ":" && sepChar !== "-")) return false;
				const isMatch = sepChar === ":";
				if (matchCount >= maxResults) {
					if (context === 0 || isMatch || absFile !== lastMatchFile || trailingAfterLimit >= context) return true;
					trailingAfterLimit++;
				}
				if (pendingSep) {
					pendingSep = false;
					if (pushLine("--")) return true;
				}
				if (pushLine(`${formatDisplayPath(absFile, singleTarget, runCwd, singleIsFile)}${sepChar}${rest}`)) return true;
				if (isMatch) {
					matchCount++;
					lastMatchFile = absFile;
				}
				return false;
			},
			signal,
		);
		if (ran.code === 1 && out.length === 0) return { content: [{ type: "text", text: "no matches" }] };
		if (ran.code !== 0) return { content: [{ type: "text", text: `dotz_search failed: ${ran.stderr.trim() || `exit ${ran.code}`}` }], isError: true };
		return { content: [{ type: "text", text: formatLines(out, ran.truncated, "no matches") }] };
	}

	const opts: SearchOptions = { pattern, globPattern: glob, literal, ignoreCase, context, filesOnly, count, maxResults };
	if (gitBin) {
		const gitRes = await executeGitGrep(gitBin, searchable, resolved.targets, opts, dataDir, home, signal);
		if (gitRes) return gitRes;
	}

	const { lines, truncated } = fallbackSearch(searchable, resolved.targets, opts, dataDir, home);
	return { content: [{ type: "text", text: formatLines(lines, truncated, "no matches") }] };
}

async function findWithRg(rgBin: string, target: string, glob: Bun.Glob | undefined, maxDepth: number, maxResults: number, dataDir: string, home: string, signal?: AbortSignal): Promise<{ results: string[]; truncated: boolean } | undefined> {
	const args = [rgBin, "--files", "--hidden", "--no-ignore", "--color=never", "--sort=path", "--max-depth", String(maxDepth), ...RG_SECURITY_GLOBS];
	const results: string[] = [];
	try {
		const ran = await runRipgrepStream(args, target, line => {
			const rel = line.startsWith("./") ? line.slice(2) : line;
			if (!rel || rel.split(sep).length > maxDepth) return false;
			const abs = resolve(target, rel);
			if (isRestrictedSearchPath(abs, dataDir, home) || hasSkippedDir(abs)) return false;
			if (glob && !glob.match(rel) && !glob.match(basename(rel))) return false;
			if (results.length >= maxResults) return true;
			results.push(rel);
			return false;
		}, signal);
		if (ran.timedOut || signal?.aborted) return { results, truncated: true };
		return ran.code === 0 || ran.code === 1 ? { results, truncated: ran.truncated } : undefined;
	} catch (e) {
		if (signal?.aborted) return { results, truncated: true };
		if (e instanceof Error) return undefined;
		throw e;
	}
}

async function executeFind(rgBin: string | null, p: Record<string, unknown>, dataDir: string, home: string, signal?: AbortSignal): Promise<{ content: { type: string; text: string }[]; isError?: boolean }> {
	const target = resolveTarget(p.path, process.cwd());
	if (isRestrictedSearchPath(target, dataDir, home)) return { content: [{ type: "text", text: `find refused: ${target} is a restricted secret path` }], isError: true };
	let st;
	try { st = await stat(target); } catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return { content: [{ type: "text", text: `path not found: ${target}` }], isError: true };
		throw e;
	}
	if (!st.isDirectory()) return { content: [{ type: "text", text: basename(target) }] };
	const pattern = typeof p.pattern === "string" && p.pattern.trim() ? p.pattern.trim() : undefined;
	const glob = pattern ? new Bun.Glob(pattern) : undefined;
	const type = p.type === "file" || p.type === "dir" ? p.type : "all";
	const maxDepth = clampInt(p.max_depth, 6, 1, 12);
	const maxResults = clampInt(p.max_results, 100, 1, 300);

	if (rgBin && type === "file") {
		const rgOut = await findWithRg(rgBin, target, glob, maxDepth, maxResults, dataDir, home, signal);
		if (rgOut) return { content: [{ type: "text", text: formatLines(rgOut.results, rgOut.truncated, "no matching files") }] };
	}

	const roots = restrictedRoots(dataDir, home);
	const deadline = Date.now() + SEARCH_TIMEOUT_MS;
	const results: string[] = [];
	let truncated = false, visited = 0, head = 0;
	const queue: Array<{ dir: string; real: string; depth: number }> = [{ dir: target, real: canonicalPath(target), depth: 0 }];
	while (head < queue.length && !truncated) {
		if (signal?.aborted || Date.now() >= deadline) { truncated = true; break; }
		const { dir, real, depth } = queue[head++]!;
		let entries;
		try {
			entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR") continue;
			throw e;
		}
		for (const entry of entries) {
			if (++visited > MAX_WALK_VISITED) { truncated = true; break; }
			if (SKIP_DIRS.has(entry.name) || isRestrictedChild(dir, real, entry.name, entry.isSymbolicLink(), roots)) continue;
			const full = join(dir, entry.name), isDir = entry.isDirectory(), rel = relative(target, full);
			const kindMatch = type === "all" || (type === "dir" ? isDir : !isDir);
			if (kindMatch && (!glob || glob.match(rel) || glob.match(entry.name))) {
				if (results.length >= maxResults) { truncated = true; break; }
				results.push(isDir ? `${rel}/` : rel);
			}
			if (isDir && depth + 1 < maxDepth) queue.push({ dir: full, real: real === dir ? full : join(real, entry.name), depth: depth + 1 });
		}
	}
	return { content: [{ type: "text", text: formatLines(results, truncated, "no matching files") }] };
}

/** Read-only `dotz_search` and `dotz_find` MCP tools for Antigravity sessions, replacing shell-based `rg`/`find`/`ls` exploration. */
export function searchTools(dataDir: string, home = homedir(), opts?: { rgBin?: string | null; gitBin?: string | null }): McpTool[] {
	const rgBin = opts && "rgBin" in opts ? (opts.rgBin ?? null) : Bun.which("rg");
	const gitBin = opts && "gitBin" in opts ? (opts.gitBin ?? null) : Bun.which("git");
	return [
		{
			name: "dotz_search",
			description: "Ripgrep search (prefer over shell rg/grep); skips .git/node_modules/secrets. Def: path=cwd, regex pattern, max_results=50 (<=200), context 0-20.",
			parameters: {
				type: "object",
				properties: {
					pattern: { type: "string" },
					path: { type: "string" },
					paths: { type: "array", items: { type: "string" } },
					glob: { type: "string", description: "e.g. '*.ts','!*.test.ts'" },
					literal: { type: "boolean" },
					ignore_case: { type: "boolean" },
					context: { type: "integer" },
					files_only: { type: "boolean" },
					count: { type: "boolean" },
					max_results: { type: "integer" },
				},
				required: ["pattern"],
			},
			execute(_id, p, signal) {
				return executeSearch(rgBin, gitBin, p, dataDir, home, signal);
			},
		},
		{
			name: "dotz_find",
			description: "File/dir listing (prefer over shell find/fd/ls); skips .git/node_modules/secrets. Def: path=cwd, type=all, max_depth=6 (1=ls, <=12), max_results=100 (<=300).",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string" },
					pattern: { type: "string", description: "Rel path/name glob" },
					type: { type: "string", enum: ["file", "dir", "all"] },
					max_depth: { type: "integer" },
					max_results: { type: "integer" },
				},
			},
			execute(_id, p, signal) {
				return executeFind(rgBin, p, dataDir, home, signal);
			},
		},
	];
}
