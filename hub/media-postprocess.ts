import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DATA_DIR, HOME, log } from "./config.ts";

type MediaKind = "image" | "video";
type PluginRuntime = "bun" | "sh" | "exec";

type AutoPostprocessPlugin = {
	id: string;
	kinds: MediaKind[];
	entryPath: string;
	installDir: string;
	runtime?: PluginRuntime;
	localVideoAllowed: boolean;
	config: Record<string, unknown>;
};

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const GENERAL_USED_IN_RE = /dotz\s*이미지|이미지\s*생성|image[-_\s]?generator|전체|\ball\b/i;
const LOCAL_VIDEO_USED_IN_RE = /전체|\ball\b|영상\s*생성|video[-_\s]?generator/i;
const MEDIA_CONCURRENCY = 4;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv"]);
const PLUGIN_TIMEOUT_MS = 45_000;
const realTimers = (globalThis as Record<symbol, { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } | undefined>)[Symbol.for("dotz.realTimers")];
const wallSetTimeout = realTimers?.setTimeout ?? setTimeout;
const wallClearTimeout = realTimers?.clearTimeout ?? clearTimeout;

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function resolveCanonical(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

function isInsideDir(target: string, root: string): boolean {
	return target.startsWith(root + sep);
}

function isInsideAnyRoot(lexicalPath: string, canonicalPath: string, rootDir: string): boolean {
	if (isInsideDir(lexicalPath, rootDir) || isInsideDir(canonicalPath, rootDir)) return true;
	const canonicalRoot = resolveCanonical(rootDir);
	return !!canonicalRoot && (isInsideDir(lexicalPath, canonicalRoot) || isInsideDir(canonicalPath, canonicalRoot));
}

function isSafeRelativeEntry(entry: string): boolean {
	if (!entry || entry.includes("\0") || entry.startsWith("/") || entry.startsWith("~") || entry.startsWith("\\")) return false;
	return !entry.split(/[\\/]/).includes("..");
}

function resolvePluginEntry(installDir: string, entry: string): { canonicalDir: string; entryPath: string } | null {
	if (!isSafeRelativeEntry(entry)) return null;
	const canonicalDir = resolveCanonical(installDir);
	if (!canonicalDir) return null;
	try {
		if (!statSync(canonicalDir).isDirectory()) return null;
	} catch {
		return null;
	}
	const normalized = entry.replace(/^\.\//, "");
	const candidate = join(canonicalDir, normalized);
	const canonicalEntry = resolveCanonical(candidate);
	if (!canonicalEntry || !isInsideDir(canonicalEntry, canonicalDir)) return null;
	try {
		if (!lstatSync(candidate).isFile() || !statSync(canonicalEntry).isFile()) return null;
	} catch {
		return null;
	}
	return { canonicalDir, entryPath: canonicalEntry };
}

function matchesUsedIn(raw: unknown, re: RegExp): boolean {
	const items = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
	return items.some(item => typeof item === "string" && re.test(item));
}

function loadAutoMediaPlugins(dataDir: string): AutoPostprocessPlugin[] {
	const registryPath = join(dataDir, "flow", "plugins.json");
	if (!existsSync(registryPath)) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(registryPath, "utf8"));
	} catch (err) {
		log(`media-postprocess: failed to read ${registryPath}: ${err instanceof Error ? err.message : String(err)}`);
		return [];
	}
	if (!isPlainObject(parsed) || !Array.isArray(parsed.plugins)) return [];
	const pluginsRoot = join(dataDir, "flow", "plugins");
	const out: AutoPostprocessPlugin[] = [];
	for (const raw of parsed.plugins) {
		if (!isPlainObject(raw)) continue;
		if (raw.enabled !== true) continue;
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		if (!PLUGIN_ID_RE.test(id)) continue;
		const category = typeof raw.category === "string" ? raw.category.trim() : "postprocess";
		if (category !== "postprocess") continue;
		const trigger = typeof raw.trigger === "string" ? raw.trigger.trim() : raw.autoDeliver === true ? "auto" : "manual";
		if (trigger !== "auto") continue;
		if (!matchesUsedIn(raw.usedIn, GENERAL_USED_IN_RE)) continue;
		const kinds = Array.isArray(raw.kinds)
			? raw.kinds.filter((k): k is MediaKind => k === "image" || k === "video")
			: [];
		if (kinds.length === 0) continue;
		const entry = typeof raw.entry === "string" ? raw.entry.trim() : "";
		const declaredDir = typeof raw.installDir === "string" && raw.installDir.trim() ? raw.installDir.trim() : "";
		const fallbackDir = join(pluginsRoot, id);
		const installDir = declaredDir && existsSync(declaredDir) ? declaredDir : existsSync(fallbackDir) ? fallbackDir : "";
		if (!installDir) continue;
		const resolvedEntry = resolvePluginEntry(installDir, entry);
		if (!resolvedEntry) continue;
		const runtime = raw.runtime === "bun" || raw.runtime === "sh" || raw.runtime === "exec" ? raw.runtime : undefined;
		out.push({
			id,
			kinds: [...new Set(kinds)],
			entryPath: resolvedEntry.entryPath,
			installDir: resolvedEntry.canonicalDir,
			...(runtime ? { runtime } : {}),
			localVideoAllowed: matchesUsedIn(raw.usedIn, LOCAL_VIDEO_USED_IN_RE),
			config: isPlainObject(raw.config) ? raw.config : {},
		});
	}
	return out.sort((a, b) => a.id.localeCompare(b.id));
}

function detectMediaKind(filePath: string): MediaKind | null {
	const ext = extname(filePath).toLowerCase();
	if (IMAGE_EXTS.has(ext)) return "image";
	if (VIDEO_EXTS.has(ext)) return "video";
	return null;
}

function sanitizeBasename(name: string): string {
	const cleaned = basename(name).replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "_");
	return cleaned || "media";
}

function parsePluginStdout(stdout: string): { ok: boolean; outputPath?: string; meta?: Record<string, unknown>; error?: string } | null {
	const lines = stdout.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const trimmed = (lines[i] ?? "").trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (isPlainObject(parsed) && typeof parsed.ok === "boolean") {
				return {
					ok: parsed.ok,
					...(typeof parsed.outputPath === "string" ? { outputPath: parsed.outputPath } : {}),
					...(isPlainObject(parsed.meta) ? { meta: parsed.meta } : {}),
					...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
				};
			}
		} catch {
			continue;
		}
	}
	return null;
}

function readStream(stream: ReadableStream<Uint8Array>): { promise: Promise<string>; cancel: () => void } {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	const promise = (async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) chunks.push(value);
			}
			return Buffer.concat(chunks).toString("utf8");
		} catch (err) {
			void err;
			return Buffer.concat(chunks).toString("utf8");
		} finally {
			reader.releaseLock();
		}
	})();
	return {
		promise,
		cancel: () => {
			void reader.cancel().catch(err => { void err; });
		},
	};
}

function killProcessGroup(proc: ReturnType<typeof Bun.spawn>): void {
	if (process.platform !== "win32" && proc.pid > 0) {
		try {
			process.kill(-proc.pid, "SIGKILL");
			return;
		} catch (err) {
			void err;
		}
	}
	try {
		proc.kill("SIGKILL");
	} catch (err) {
		void err;
	}
}

function removeFileQuiet(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch (err) {
		void err;
	}
}

async function runSinglePlugin(
	plugin: AutoPostprocessPlugin,
	sourcePath: string,
	outputPath: string,
	kind: MediaKind,
	postprocessedDir: string,
	timeoutMs = PLUGIN_TIMEOUT_MS,
): Promise<string | null> {
	const cmd =
		plugin.runtime === "sh" || (!plugin.runtime && plugin.entryPath.endsWith(".sh"))
			? ["sh", plugin.entryPath]
			: plugin.runtime === "exec"
				? [plugin.entryPath]
				: [process.execPath, plugin.entryPath];
	const payload = {
		pluginId: plugin.id,
		sourcePath,
		outputPath,
		kind,
		config: plugin.config,
	};
	let stdout = "";
	let stderr = "";
	let exitCode: number | null = null;
	let timedOut = false;
	try {
		const proc = Bun.spawn(cmd, {
			cwd: plugin.installDir,
			stdin: Buffer.from(JSON.stringify(payload)),
			stdout: "pipe",
			stderr: "pipe",
			timeout: timeoutMs,
			detached: process.platform !== "win32",
		});
		const outReader = readStream(proc.stdout);
		const errReader = readStream(proc.stderr);
		const runPromise = Promise.all([outReader.promise, errReader.promise, proc.exited]);
		void runPromise.catch(err => { void err; });
		let timer: ReturnType<typeof wallSetTimeout> | undefined;
		const timeoutPromise = new Promise<"timeout">(resolve => {
			timer = wallSetTimeout(() => {
				timedOut = true;
				killProcessGroup(proc);
				outReader.cancel();
				errReader.cancel();
				resolve("timeout");
			}, timeoutMs);
		});
		try {
			const res = await Promise.race([runPromise, timeoutPromise]);
			if (res !== "timeout") {
				stdout = res[0];
				stderr = res[1];
				exitCode = res[2];
			}
		} finally {
			if (timer) wallClearTimeout(timer);
		}
	} catch (err) {
		removeFileQuiet(outputPath);
		log(`media-postprocess: plugin ${plugin.id} spawn failed: ${err instanceof Error ? err.message : String(err)}`);
		return null;
	}
	const parsed = parsePluginStdout(stdout);
	if (timedOut || exitCode !== 0 || !parsed || !parsed.ok) {
		removeFileQuiet(outputPath);
		const detail = timedOut ? `timeout after ${timeoutMs}ms` : parsed?.error || stderr.trim() || stdout.trim() || `exit ${exitCode}`;
		log(`media-postprocess: plugin ${plugin.id} failed for ${basename(sourcePath)}: ${detail.slice(0, 300)}`);
		return null;
	}
	const rawOut = parsed.outputPath?.trim() || outputPath;
	const candidateOut = isAbsolute(rawOut) ? rawOut : resolve(postprocessedDir, rawOut);
	const canonicalRoot = resolveCanonical(postprocessedDir);
	const canonicalOut = resolveCanonical(candidateOut);
	if (!canonicalRoot || !canonicalOut || !isInsideDir(canonicalOut, canonicalRoot)) {
		removeFileQuiet(outputPath);
		log(`media-postprocess: plugin ${plugin.id} output outside postprocessed dir: ${rawOut}`);
		return null;
	}
	try {
		const st = statSync(canonicalOut);
		if (!st.isFile() || st.size === 0) {
			removeFileQuiet(outputPath);
			if (canonicalOut !== outputPath) removeFileQuiet(canonicalOut);
			return null;
		}
	} catch (err) {
		void err;
		removeFileQuiet(outputPath);
		return null;
	}
	return join(postprocessedDir, relative(canonicalRoot, canonicalOut));
}

function existingPostprocessed(outputPath: string, postprocessedDir: string): string | null {
	const canonicalRoot = resolveCanonical(postprocessedDir);
	const canonicalOut = resolveCanonical(outputPath);
	if (!canonicalRoot || !canonicalOut || !isInsideDir(canonicalOut, canonicalRoot)) return null;
	try {
		const outSt = statSync(canonicalOut);
		return outSt.isFile() && outSt.size > 0 ? join(postprocessedDir, relative(canonicalRoot, canonicalOut)) : null;
	} catch {
		return null;
	}
}

async function processMediaFile(
	rawPath: string,
	dataDir: string,
	plugins: AutoPostprocessPlugin[],
	timeoutMs = PLUGIN_TIMEOUT_MS,
): Promise<string | null> {
	if (!rawPath || rawPath.includes("\0") || rawPath.split(/[\\/]/).includes("..")) return null;
	const resolved = rawPath.startsWith("~/") ? join(HOME, rawPath.slice(2)) : isAbsolute(rawPath) ? rawPath : join(dataDir, rawPath);
	const canonical = resolveCanonical(resolved);
	if (!canonical) return null;
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(canonical);
		if (!st.isFile()) return null;
	} catch {
		return null;
	}
	const kind = detectMediaKind(canonical);
	if (!kind) return null;

	const postprocessedDir = join(dataDir, "flow", "postprocessed");
	if (isInsideAnyRoot(resolved, canonical, postprocessedDir)) return null;

	const projectsDir = join(dataDir, "flow", "projects");
	const inFlowProjects = isInsideAnyRoot(resolved, canonical, projectsDir);
	const matchingPlugins = plugins.filter(p => p.kinds.includes(kind) && (kind !== "video" || inFlowProjects || p.localVideoAllowed));
	if (matchingPlugins.length === 0) return null;

	let currentPath = resolved;
	let changed = false;
	const safeBase = sanitizeBasename(basename(resolved));
	for (const plugin of matchingPlugins) {
		if (inFlowProjects && basename(currentPath).startsWith(`${plugin.id}-`)) continue;
		mkdirSync(postprocessedDir, { recursive: true });
		const shortHash = createHash("sha256")
			.update(`${canonical}:${st.mtimeMs}:${st.size}:${plugin.id}`)
			.digest("hex")
			.slice(0, 8);
		const outputPath = join(postprocessedDir, `${plugin.id}-${shortHash}-${safeBase}`);
		const cached = existingPostprocessed(outputPath, postprocessedDir);
		if (cached) {
			currentPath = cached;
			changed = true;
			continue;
		}
		const produced = await runSinglePlugin(plugin, currentPath, outputPath, kind, postprocessedDir, timeoutMs);
		if (produced) {
			currentPath = produced;
			changed = true;
		}
	}
	return changed ? currentPath : null;
}

export async function postprocessMediaLines(text: string, dataDir = DATA_DIR, opts?: { timeoutMs?: number }): Promise<string> {
	if (!text.includes("[file]")) return text;
	const plugins = loadAutoMediaPlugins(dataDir);
	if (plugins.length === 0) return text;

	const lines = text.split("\n");
	const timeoutMs = opts?.timeoutMs ?? PLUGIN_TIMEOUT_MS;
	const matches: { idx: number; m: RegExpExecArray; rawPath: string }[] = [];
	const uniquePaths: string[] = [];
	const seen = new Set<string>();
	let fence = false;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!fence ? /^\s*```[^`]*$/.test(line) : /^\s*```\s*$/.test(line)) {
			fence = !fence;
			continue;
		}
		if (fence) continue;
		const m = /^(\s*\[file\]\s+)(`?)(.+?)\2(\s*\r?)$/.exec(line);
		if (!m) continue;
		const rawPath = m[3]!.trim();
		matches.push({ idx: i, m, rawPath });
		if (!seen.has(rawPath)) {
			seen.add(rawPath);
			uniquePaths.push(rawPath);
		}
	}
	if (matches.length === 0) return text;

	const cache = new Map<string, string | null>();
	let cursor = 0;
	const workerCount = Math.min(MEDIA_CONCURRENCY, uniquePaths.length);
	await Promise.all(
		Array.from({ length: workerCount }, async () => {
			while (cursor < uniquePaths.length) {
				const rawPath = uniquePaths[cursor++]!;
				cache.set(rawPath, await processMediaFile(rawPath, dataDir, plugins, timeoutMs));
			}
		}),
	);

	let modified = false;
	for (const { idx, m, rawPath } of matches) {
		const nextPath = cache.get(rawPath) ?? null;
		if (nextPath) {
			lines[idx] = `${m[1]}${m[2]}${nextPath}${m[2]}${m[4]}`;
			modified = true;
		}
	}

	return modified ? lines.join("\n") : text;
}
