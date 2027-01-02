import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.DOTZ_DIR && env.DOTZ_DIR.trim() ? resolve(env.DOTZ_DIR) : join(homedir(), ".dotz");
}

export function resolveRepoRoot(fromMetaDir: string): string {
	return resolve(fromMetaDir, "..", "..", "..");
}

export function videoDirectionRoot(dataDir: string): string {
	return join(dataDir, "video-direction");
}

let cachedBasePath: string | undefined;
let cachedExtraPath = "";

export function buildExtraPath(basePath = process.env.PATH ?? ""): string {
	if (cachedBasePath === basePath && cachedExtraPath) return cachedExtraPath;
	const home = homedir();
	const extras = [
		"/opt/homebrew/bin",
		"/opt/homebrew/sbin",
		"/usr/local/bin",
		join(home, ".bun", "bin"),
		join(home, ".local", "bin"),
		join(home, "bin"),
	];
	const seen = new Set<string>();
	const parts: string[] = [];
	for (const entry of [...basePath.split(":"), ...extras]) {
		const trimmed = entry.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		parts.push(trimmed);
	}
	const joined = parts.join(":");
	cachedBasePath = basePath;
	cachedExtraPath = joined;
	return joined;
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

export function normalizeSlug(raw: string, label = "slug"): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	if (!cleaned || !/^[a-z0-9][a-z0-9_-]*$/.test(cleaned)) {
		throw new Error(`유효하지 않은 ${label}이에요: "${raw}" (소문자 영문, 숫자, -, _만 사용)`);
	}
	return cleaned;
}

export function writeAtomic(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		writeFileSync(tmp, content, "utf8");
		renameSync(tmp, filePath);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

export function writeAtomicBuffer(filePath: string, data: Uint8Array): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		writeFileSync(tmp, data);
		renameSync(tmp, filePath);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
}

export type MediaCmdResult = {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
};

export async function readStreamBounded(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
	if (!stream) return "";
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const chunks: string[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			if (total < maxBytes) {
				const slice = total + value.byteLength > maxBytes ? value.subarray(0, maxBytes - total) : value;
				chunks.push(decoder.decode(slice, { stream: true }));
				total += slice.byteLength;
			}
		}
		const tail = decoder.decode();
		if (tail && total < maxBytes) chunks.push(tail);
	} finally {
		reader.releaseLock();
	}
	return chunks.join("");
}

export async function runMediaCommand(
	cmd: string[],
	opts: { timeoutMs?: number; maxStdoutBytes?: number; maxStderrBytes?: number } = {},
): Promise<MediaCmdResult> {
	const timeoutMs = opts.timeoutMs ?? 120_000;
	const extraPath = buildExtraPath();
	const proc = Bun.spawn(cmd, {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, PATH: extraPath },
		timeout: timeoutMs,
		killSignal: "SIGTERM",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		readStreamBounded(proc.stdout, opts.maxStdoutBytes ?? 2 * 1024 * 1024),
		readStreamBounded(proc.stderr, opts.maxStderrBytes ?? 256 * 1024),
		proc.exited,
	]);
	const timedOut = proc.signalCode === "SIGTERM";
	return { exitCode: timedOut ? exitCode || 124 : exitCode, stdout, stderr, timedOut };
}

export function loadJson<T>(filePath: string): T | null {
	if (!existsSync(filePath)) return null;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return null;
	}
}
