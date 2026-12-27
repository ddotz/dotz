import { closeSync, openSync, readSync, statSync } from "node:fs";

export const EDIT_TOOLS = ["write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file", "write_file", "create_file", "edit_notebook"];

type Json = Record<string, unknown>;

export const AGY_SUBAGENT_CTX_WARN_TOKENS = 260_000;
export const AGY_SUBAGENT_CTX_HARD_TOKENS = 380_000;

export function subagentCtxWarnLimit(): number {
	const raw = Number(process.env.DOTZ_AGY_SUBAGENT_CTX_WARN);
	return Number.isFinite(raw) && raw > 0 ? raw : AGY_SUBAGENT_CTX_WARN_TOKENS;
}

export function subagentCtxHardLimit(): number {
	const raw = Number(process.env.DOTZ_AGY_SUBAGENT_CTX_HARD);
	return Math.max(subagentCtxWarnLimit(), Number.isFinite(raw) && raw > 0 ? raw : AGY_SUBAGENT_CTX_HARD_TOKENS);
}

export const decodedArg = (v: unknown): unknown => {
	if (typeof v !== "string") return v;
	try {
		return JSON.parse(v);
	} catch (e) {
		if (e instanceof SyntaxError) return v;
		throw e;
	}
};

export function readTailText(file: string, maxBytes = 131_072): { mtime: number; size: number; text: string } | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
	const start = Math.max(0, st.size - maxBytes);
	const len = st.size - start;
	if (len <= 0) return { mtime: st.mtimeMs, size: st.size, text: "" };
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const buf = Buffer.allocUnsafe(len);
		const got = readSync(fd, buf, 0, len, start);
		let text = buf.toString("utf8", 0, got);
		if (start > 0) {
			const nl = text.indexOf("\n");
			if (nl >= 0) text = text.slice(nl + 1);
		}
		return { mtime: st.mtimeMs, size: st.size, text };
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function readTailLines(file: string, maxBytes = 131_072, afterBytes = 0): { mtime: number; size: number; lines: { raw: string; endBytes: number }[] } | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
	if (st.size <= afterBytes) return { mtime: st.mtimeMs, size: st.size, lines: [] };
	const start = Math.max(afterBytes, st.size - maxBytes);
	const len = st.size - start;
	if (len <= 0) return { mtime: st.mtimeMs, size: st.size, lines: [] };
	let buf: Buffer;
	let got = 0;
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		buf = Buffer.allocUnsafe(len);
		got = readSync(fd, buf, 0, len, start);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	let pos = 0;
	if (start > afterBytes) {
		const nl = buf.indexOf(10, 0);
		if (nl < 0 || nl >= got) return { mtime: st.mtimeMs, size: st.size, lines: [] };
		pos = nl + 1;
	}
	const lines: { raw: string; endBytes: number }[] = [];
	while (pos < got) {
		const nl = buf.indexOf(10, pos);
		const end = nl >= 0 && nl < got ? nl : got;
		const endBytes = start + (nl >= 0 && nl < got ? nl + 1 : end);
		const raw = buf.subarray(pos, end).toString("utf8");
		pos = nl >= 0 && nl < got ? nl + 1 : got;
		if (raw) lines.push({ raw, endBytes });
	}
	return { mtime: st.mtimeMs, size: st.size, lines };
}

export function readDeltaLines(
	file: string,
	fromOffset: number,
	maxInitialBytes = 131_072,
): { mtime: number; size: number; nextOffset: number; reset: boolean; hasMore: boolean; lines: { raw: string; endBytes: number }[] } | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
	if (fromOffset > 0 && st.size === fromOffset) {
		return { mtime: st.mtimeMs, size: st.size, nextOffset: fromOffset, reset: false, hasMore: false, lines: [] };
	}
	const isReset = fromOffset <= 0 || st.size < fromOffset;
	const maxChunk = Math.max(maxInitialBytes, 1_048_576);
	const start = isReset ? Math.max(0, st.size - maxInitialBytes) : fromOffset;
	const len = isReset ? st.size - start : Math.min(st.size - start, maxChunk);
	if (len <= 0) return { mtime: st.mtimeMs, size: st.size, nextOffset: 0, reset: isReset, hasMore: false, lines: [] };
	let buf: Buffer;
	let got = 0;
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		buf = Buffer.allocUnsafe(len);
		got = readSync(fd, buf, 0, len, start);
		if (!isReset && start + got < st.size && buf.indexOf(10, 0) < 0) {
			const parts: Buffer[] = [buf.subarray(0, got)];
			let cur = start + got;
			while (cur < st.size) {
				const step = Math.min(st.size - cur, maxChunk);
				const nextBuf = Buffer.allocUnsafe(step);
				const n = readSync(fd, nextBuf, 0, step, cur);
				if (n <= 0) break;
				const nl = nextBuf.indexOf(10, 0);
				if (nl >= 0 && nl < n) {
					parts.push(nextBuf.subarray(0, nl + 1));
					cur += nl + 1;
					break;
				}
				parts.push(nextBuf.subarray(0, n));
				cur += n;
			}
			buf = Buffer.concat(parts);
			got = buf.length;
		}
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
	let pos = 0;
	if (isReset && start > 0) {
		const nl = buf.indexOf(10, 0);
		if (nl < 0 || nl >= got) return { mtime: st.mtimeMs, size: st.size, nextOffset: start, reset: true, hasMore: false, lines: [] };
		pos = nl + 1;
	}
	const lines: { raw: string; endBytes: number }[] = [];
	let nextOffset = start + pos;
	while (pos < got) {
		const nl = buf.indexOf(10, pos);
		if (nl < 0 || nl >= got) break;
		const endBytes = start + nl + 1;
		const raw = buf.subarray(pos, nl).toString("utf8");
		pos = nl + 1;
		nextOffset = endBytes;
		if (raw) lines.push({ raw, endBytes });
	}
	const hasMore = !isReset && start + got < st.size && nextOffset > fromOffset;
	return { mtime: st.mtimeMs, size: st.size, nextOffset, reset: isReset, hasMore, lines };
}

export function contextTokensFromSteps(steps: readonly Json[]): number | undefined {
	for (let i = steps.length - 1; i >= 0; i--) {
		const step = steps[i]!;
		if (step.type === "CHECKPOINT") return undefined;
		if (step.type !== "PLANNER_RESPONSE") continue;
		const input = typeof step.input_tokens === "number" && Number.isFinite(step.input_tokens) ? step.input_tokens : 0;
		const cr = typeof step.cache_read_tokens === "number" && Number.isFinite(step.cache_read_tokens) ? step.cache_read_tokens : 0;
		const ctx = input + cr;
		if (ctx > 0) return ctx;
	}
	return undefined;
}

export function latestSubagentContextTokens(lines: readonly { raw: string }[]): number | undefined {
	const steps: Json[] = [];
	for (const { raw } of lines) {
		try {
			steps.push(JSON.parse(raw));
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
	}
	return contextTokensFromSteps(steps);
}
