import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import type { Stats } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { matchesAny } from "./gate-file.ts";
import { isRecord } from "./util.ts";

const MAX_HASHED_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const HASH_CONCURRENCY = 8;
const execFileAsync = promisify(execFile);

/** The tree git reports for a repo with no commits; a valid base for a diff in any repository. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The repo at one moment: HEAD, its tree, and a content hash for every dirty file ("none" for HEAD of a repo without commits). */
export interface Snapshot {
	head: string;
	tree: string;
	dirty: Record<string, string>;
	dirtyStats?: Record<string, [number, number]>;
}

/** The commit or tree a diff against this snapshot's HEAD starts from: the empty tree for a repo without commits. */
export const baseRef = (snapshot: Snapshot): string => (snapshot.head === "none" ? EMPTY_TREE : snapshot.head);

function gitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[key];
	return env;
}

export async function git(repo: string, args: string[], signal?: AbortSignal): Promise<string> {
	const { stdout } = await execFileAsync("git", ["-C", repo, ...args], { env: gitEnv(), maxBuffer: 512 * 1024 * 1024, signal });
	return stdout;
}

async function gitRef(repo: string, ref: string, signal: AbortSignal): Promise<string> {
	try {
		return (await git(repo, ["rev-parse", "--verify", "-q", ref], signal)).trim();
	} catch (error) {
		if (isRecord(error) && error.code === 1) return "none";
		throw error;
	}
}

/** The paths in `git status --porcelain=v1 -z` output; a rename or copy lists both its new and its old path. */
export function parseStatus(raw: string): string[] {
	const parts = raw.split("\0");
	const files: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		if (entry.length < 4) continue;
		files.push(entry.slice(3));
		if (/[RC]/.test(entry.slice(0, 2))) {
			const from = parts[++i];
			if (from) files.push(from);
		}
	}
	return files;
}

async function contentHash(path: string, signal: AbortSignal): Promise<string> {
	const handle = await open(path, "r");
	try {
		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
		for (;;) {
			signal.throwIfAborted();
			const { bytesRead } = await handle.read(chunk, 0, READ_CHUNK_BYTES, null);
			if (bytesRead === 0) return hash.digest("hex");
			hash.update(chunk.subarray(0, bytesRead));
		}
	} finally {
		await handle.close();
	}
}

function linkTarget(path: string): string {
	try {
		return `link:${readlinkSync(path)}`;
	} catch {
		return "deleted";
	}
}

const STAT_CACHE_GUARD_MS = 50;

interface HashedFile {
	hash: string;
	stat?: [number, number];
}

async function hashFileWithStat(
	repo: string,
	file: string,
	signal: AbortSignal,
	cachedHash?: string,
	cachedStat?: readonly [number, number],
): Promise<HashedFile> {
	signal.throwIfAborted();
	const path = join(repo, file);
	let stat: Stats;
	try {
		stat = lstatSync(path);
	} catch {
		return { hash: "deleted" };
	}
	if (stat.isSymbolicLink()) return { hash: linkTarget(path) };
	if (stat.isDirectory()) return { hash: "dir" };
	if (!stat.isFile()) return { hash: "special" };
	if (stat.size > MAX_HASHED_BYTES) return { hash: `large:${stat.size}:${stat.mtimeMs}` };
	if (
		cachedHash !== undefined &&
		cachedStat !== undefined &&
		cachedStat[0] === stat.size &&
		cachedStat[1] === stat.mtimeMs &&
		(stat.mtimeMs % 1 !== 0 || Date.now() - stat.mtimeMs > STAT_CACHE_GUARD_MS)
	) {
		return { hash: cachedHash, stat: [stat.size, stat.mtimeMs] };
	}
	try {
		return { hash: await contentHash(path, signal), stat: [stat.size, stat.mtimeMs] };
	} catch (error) {
		signal.throwIfAborted();
		return { hash: isRecord(error) && error.code === "ENOENT" ? "deleted" : `unreadable:${stat.size}:${stat.mtimeMs}` };
	}
}

/** A content hash; a file over 1 MiB is identified by size and mtime instead, and an unreadable one by the same. Rejects as soon as `signal` aborts. */
export async function hashFile(repo: string, file: string, signal: AbortSignal): Promise<string> {
	return (await hashFileWithStat(repo, file, signal)).hash;
}

/** Runs `fn` over `items` with at most `limit` calls in flight and returns the results in the order of `items`. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]);
		}),
	);
	return out;
}

export async function takeSnapshot(repo: string, signal: AbortSignal, previous?: Snapshot): Promise<Snapshot> {
	const [head, tree, status] = await Promise.all([gitRef(repo, "HEAD", signal), gitRef(repo, "HEAD^{tree}", signal), git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], signal)]);
	const files = [...new Set(parseStatus(status))];
	const hashed = await mapLimit(files, HASH_CONCURRENCY, file => hashFileWithStat(repo, file, signal, previous?.dirty[file], previous?.dirtyStats?.[file]));
	const dirty: Record<string, string> = {};
	const dirtyStats: Record<string, [number, number]> = {};
	let hasStats = false;
	for (let i = 0; i < files.length; i++) {
		dirty[files[i]] = hashed[i].hash;
		const st = hashed[i].stat;
		if (st !== undefined) {
			dirtyStats[files[i]] = st;
			hasStats = true;
		}
	}
	return hasStats ? { head, tree, dirty, dirtyStats } : { head, tree, dirty };
}

export async function committedFiles(repo: string, from: string, to: string, signal: AbortSignal): Promise<string[]> {
	if (from === to || to === "none") return [];
	const out = from === "none" ? await git(repo, ["ls-tree", "-r", "--name-only", "-z", to], signal) : await git(repo, ["diff", "--name-only", "--no-renames", "-z", from, to], signal);
	return out.split("\0").filter(Boolean);
}

export async function committedBefore(repo: string, commit: string, startedAt: number, signal: AbortSignal): Promise<boolean> {
	const committed = (await git(repo, ["show", "-s", "--format=%ct", commit], signal)).trim();
	return /^\d+$/.test(committed) && Number(committed) < Math.floor(startedAt / 1000);
}

export async function rebaseOnto(
	repo: string,
	beforeHead: string,
	afterHead: string,
	signal: AbortSignal,
	opts?: { startedAt?: number; excludeHeads?: ReadonlySet<string> },
): Promise<{ mergeBase: string; onto: string } | undefined> {
	if (beforeHead === "none" || afterHead === "none" || beforeHead === afterHead) return undefined;
	let mergeBase: string;
	try {
		mergeBase = (await git(repo, ["merge-base", beforeHead, afterHead], signal)).trim();
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
	if (!mergeBase || mergeBase === afterHead) return undefined;
	const logOut = await git(repo, ["log", "--reverse", "--first-parent", "--format=%H %ct", `${mergeBase}..${afterHead}`], signal);
	const chain = logOut
		.split("\n")
		.filter(Boolean)
		.map(line => {
			const [sha, ct] = line.split(" ");
			return { sha, ct: Number(ct) };
		});
	if (chain.length === 0) return undefined;
	const cutoff = opts?.startedAt !== undefined ? Math.floor(opts.startedAt / 1000) : undefined;
	const excluded = opts?.excludeHeads;
	if (mergeBase === beforeHead) {
		if (cutoff === undefined) return undefined;
		let onto: string | undefined;
		for (const commit of chain) {
			if (!Number.isFinite(commit.ct) || commit.ct >= cutoff || excluded?.has(commit.sha)) break;
			onto = commit.sha;
		}
		return onto ? { mergeBase, onto } : undefined;
	}
	const cherryOut = await git(repo, ["cherry", beforeHead, afterHead], signal);
	const replayed = new Set(
		cherryOut
			.split("\n")
			.filter(line => line.startsWith("- "))
			.map(line => line.slice(2).trim()),
	);
	if (replayed.size === 0) return undefined;
	let onto: string | undefined;
	for (const commit of chain) {
		if (replayed.has(commit.sha)) break;
		if (cutoff !== undefined && (!Number.isFinite(commit.ct) || commit.ct >= cutoff)) break;
		if (excluded?.has(commit.sha)) break;
		onto = commit.sha;
	}
	return onto ? { mergeBase, onto } : undefined;
}

/** Files committed since the baseline, dirty files whose hash differs from it, and files that were dirty then and are clean now (reverted, stashed or committed). */
export function changedFiles(base: Snapshot, now: Snapshot, committed: readonly string[]): string[] {
	const out = new Set(committed);
	for (const [file, hash] of Object.entries(now.dirty)) if (base.dirty[file] !== hash) out.add(file);
	for (const file of Object.keys(base.dirty)) if (!Object.hasOwn(now.dirty, file)) out.add(file);
	return [...out].sort();
}

/** Identifies the state of the tree as far as `paths` can tell: the HEAD tree plus the dirty files they match. */
export function fingerprint(tree: string, dirty: Readonly<Record<string, string>>, paths: readonly string[]): string {
	const matching = Object.entries(dirty)
		.filter(([file]) => matchesAny(paths, file))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return createHash("sha256").update(JSON.stringify([tree, matching])).digest("hex");
}
