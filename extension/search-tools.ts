import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { McpTool } from "./mcp-server.ts";

const MAX_OUTPUT_CHARS = 14_000;
const SEARCH_TIMEOUT_MS = 10_000;
const MAX_FALLBACK_FILE_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules"]);
const SENSITIVE_FILES = /^(?:\.env(?:\..+)?|\.(?:netrc|npmrc|zsh_history|bash_history)|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?)$/i;
const SENSITIVE_EXTS = /\.(?:pem|key|p12|pfx|keychain|keychain-db)$/i;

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

/** Whether `targetPath` points into a sensitive secret directory or credential file that search/find must never inspect. */
export function isRestrictedSearchPath(targetPath: string, dataDir: string, home = homedir()): boolean {
	const abs = resolve(targetPath);
	const real = canonicalPath(abs);
	const roots = restrictedRoots(dataDir, home);
	for (const candidate of [abs, real]) {
		if (roots.some(root => underOrEqual(candidate, root))) return true;
		const parts = candidate.split(sep);
		if (parts.includes(".git")) return true;
		const name = basename(candidate);
		if (SENSITIVE_FILES.test(name) || SENSITIVE_EXTS.test(name)) return true;
	}
	return false;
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

async function runRipgrepStream(
	args: string[],
	cwd: string,
	maxResults: number,
	onLine: (line: string) => boolean,
	signal?: AbortSignal,
): Promise<{ code: number; stderr: string; truncated: boolean }> {
	const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	const proc = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe", signal: combined });
	const stderrP = new Response(proc.stderr).text();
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
	} finally {
		reader.releaseLock();
		if (truncated) {
			try {
				await proc.stdout.cancel();
			} catch (e) {
				if (!(e instanceof Error)) throw e;
			}
		}
	}
	const [stderr, code] = await Promise.all([stderrP, proc.exited]);
	return { code: truncated ? 0 : code, stderr, truncated };
}

function walkFiles(root: string, dataDir: string, home: string, maxFiles: number): string[] {
	const out: string[] = [];
	const queue: string[] = [root];
	while (queue.length > 0 && out.length < maxFiles) {
		const current = queue.shift()!;
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR") continue;
			throw e;
		}
		for (const entry of entries) {
			if (SKIP_DIRS.has(entry.name)) continue;
			const full = join(current, entry.name);
			if (isRestrictedSearchPath(full, dataDir, home)) continue;
			if (entry.isDirectory()) queue.push(full);
			else if (entry.isFile()) {
				out.push(full);
				if (out.length >= maxFiles) break;
			}
		}
	}
	return out;
}

function fallbackSearch(target: string, pattern: string, globPattern: string | undefined, literal: boolean, ignoreCase: boolean, maxResults: number, dataDir: string, home: string): { lines: string[]; truncated: boolean } {
	const st = lstatSync(target);
	const files = st.isFile() ? [target] : walkFiles(target, dataDir, home, 2_000);
	const glob = globPattern ? new Bun.Glob(globPattern) : undefined;
	const needle = ignoreCase ? pattern.toLowerCase() : pattern;
	const regex = literal ? undefined : new RegExp(pattern, ignoreCase ? "i" : "");
	const lines: string[] = [];
	let truncated = false;
	for (const file of files) {
		const rel = st.isFile() ? basename(file) : relative(target, file);
		if (glob && !glob.match(rel) && !glob.match(basename(file))) continue;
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
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]!;
			const hit = regex ? regex.test(row) : (ignoreCase ? row.toLowerCase().includes(needle) : row.includes(needle));
			if (!hit) continue;
			lines.push(`${rel}:${i + 1}:${row.slice(0, 400)}`);
			if (lines.length >= maxResults) {
				truncated = true;
				return { lines, truncated };
			}
		}
	}
	return { lines, truncated };
}

/** Read-only `dotz_search` and `dotz_find` MCP tools for Antigravity sessions, replacing shell-based `rg`/`find`/`ls` exploration. */
export function searchTools(dataDir: string, home = homedir()): McpTool[] {
	const rgBin = Bun.which("rg");
	return [
		{
			name: "dotz_search",
			description: "Read-only fast code/text search (ripgrep) across a file or directory. Prefer this over `run_command` with `rg`/`grep`. Skips `.git`, `node_modules`, and secret paths.",
			parameters: {
				type: "object",
				properties: {
					pattern: { type: "string", description: "Regex pattern (or literal string when literal=true) to search for." },
					path: { type: "string", description: "Directory or file to search (defaults to current working directory)." },
					glob: { type: "string", description: "Optional file glob filter, e.g. '*.ts' or '!*.test.ts'." },
					literal: { type: "boolean", description: "Treat pattern as a fixed literal string instead of regex." },
					ignore_case: { type: "boolean", description: "Case-insensitive search." },
					max_results: { type: "integer", description: "Max matching lines to return (default 50, max 200)." },
				},
				required: ["pattern"],
			},
			async execute(_id, p, signal) {
				const pattern = typeof p.pattern === "string" ? p.pattern : "";
				if (!pattern) return { content: [{ type: "text", text: "pattern is required" }], isError: true };
				const target = resolveTarget(p.path, process.cwd());
				if (isRestrictedSearchPath(target, dataDir, home)) return { content: [{ type: "text", text: `search refused: ${target} is a restricted secret path` }], isError: true };
				if (!existsSync(target)) return { content: [{ type: "text", text: `path not found: ${target}` }], isError: true };
				const glob = typeof p.glob === "string" && p.glob.trim() ? p.glob.trim() : undefined;
				const literal = p.literal === true;
				const ignoreCase = p.ignore_case === true;
				const maxResults = clampInt(p.max_results, 50, 1, 200);

				if (rgBin) {
					const isFile = lstatSync(target).isFile();
					const runCwd = isFile ? dirname(target) : target;
					const searchArg = isFile ? basename(target) : ".";
					const args = [
						rgBin,
						"--no-heading",
						"--line-number",
						"--with-filename",
						"--color=never",
						"--max-filesize",
						"1M",
						"--max-columns",
						"400",
						"--max-columns-preview",
						"--glob",
						"!**/.git/**",
						"--glob",
						"!**/node_modules/**",
						"--glob",
						"!**/secrets/**",
						"--glob",
						"!.env*",
						"--glob",
						"!*.pem",
						"--glob",
						"!*.key",
					];
					if (literal) args.push("--fixed-strings");
					if (ignoreCase) args.push("--ignore-case");
					if (glob) args.push("--glob", glob);
					args.push("--", pattern, searchArg);
					const out: string[] = [];
					const ran = await runRipgrepStream(
						args,
						runCwd,
						maxResults,
						line => {
							const sepIdx = line.indexOf(":");
							if (sepIdx <= 0) return false;
							const file = line.slice(0, sepIdx);
							const absFile = resolve(runCwd, file);
							if (isRestrictedSearchPath(absFile, dataDir, home)) return false;
							const shown = isFile ? basename(absFile) : relative(target, absFile) || basename(absFile);
							out.push(`${shown}${line.slice(sepIdx)}`);
							return out.length >= maxResults;
						},
						signal,
					);
					if (ran.code === 1 && out.length === 0) return { content: [{ type: "text", text: "no matches" }] };
					if (ran.code !== 0) return { content: [{ type: "text", text: `dotz_search failed: ${ran.stderr.trim() || `exit ${ran.code}`}` }], isError: true };
					return { content: [{ type: "text", text: formatLines(out, ran.truncated, "no matches") }] };
				}

				const { lines, truncated } = fallbackSearch(target, pattern, glob, literal, ignoreCase, maxResults, dataDir, home);
				return { content: [{ type: "text", text: formatLines(lines, truncated, "no matches") }] };
			},
		},
		{
			name: "dotz_find",
			description: "Read-only fast file and directory listing/search. Prefer this over `run_command` with `find`/`fd`/`ls` (and use max_depth=1 to list a directory). Skips `.git`, `node_modules`, and secret paths.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Root directory to scan (defaults to current working directory)." },
					pattern: { type: "string", description: "Optional glob pattern matched against relative path or filename, e.g. '*.ts' or '*agy*'." },
					type: { type: "string", enum: ["file", "dir", "all"], description: "Entry type filter (default 'all')." },
					max_depth: { type: "integer", description: "Maximum directory depth to descend (default 6, max 12; use 1 for ls)." },
					max_results: { type: "integer", description: "Max entries to return (default 100, max 300)." },
				},
			},
			async execute(_id, p) {
				const target = resolveTarget(p.path, process.cwd());
				if (isRestrictedSearchPath(target, dataDir, home)) return { content: [{ type: "text", text: `find refused: ${target} is a restricted secret path` }], isError: true };
				if (!existsSync(target)) return { content: [{ type: "text", text: `path not found: ${target}` }], isError: true };
				if (!lstatSync(target).isDirectory()) return { content: [{ type: "text", text: basename(target) }] };
				const pattern = typeof p.pattern === "string" && p.pattern.trim() ? p.pattern.trim() : undefined;
				const glob = pattern ? new Bun.Glob(pattern) : undefined;
				const type = p.type === "file" || p.type === "dir" ? p.type : "all";
				const maxDepth = clampInt(p.max_depth, 6, 1, 12);
				const maxResults = clampInt(p.max_results, 100, 1, 300);

				const results: string[] = [];
				let truncated = false;
				const queue: Array<{ dir: string; depth: number }> = [{ dir: target, depth: 0 }];
				while (queue.length > 0 && !truncated) {
					const { dir, depth } = queue.shift()!;
					let entries;
					try {
						entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
					} catch (e) {
						const code = (e as NodeJS.ErrnoException)?.code;
						if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR") continue;
						throw e;
					}
					for (const entry of entries) {
						if (SKIP_DIRS.has(entry.name)) continue;
						const full = join(dir, entry.name);
						if (isRestrictedSearchPath(full, dataDir, home)) continue;
						const isDir = entry.isDirectory();
						const rel = relative(target, full);
						const kindMatch = type === "all" || (type === "dir" ? isDir : !isDir);
						const patMatch = !glob || glob.match(rel) || glob.match(entry.name);
						if (kindMatch && patMatch) {
							results.push(isDir ? `${rel}/` : rel);
							if (results.length >= maxResults) {
								truncated = true;
								break;
							}
						}
						if (isDir && depth + 1 < maxDepth) queue.push({ dir: full, depth: depth + 1 });
					}
				}
				return { content: [{ type: "text", text: formatLines(results, truncated, "no matching files") }] };
			},
		},
	];
}
