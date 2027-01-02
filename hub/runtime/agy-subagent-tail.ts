import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EDIT_TOOLS = ["write_to_file", "replace_file_content", "multi_replace_file_content", "edit_file", "write_file", "create_file", "edit_notebook"];
export const EXPLORE_TOOLS = ["read_file", "search_web"];

type Json = Record<string, unknown>;

export const AGY_SUBAGENT_CTX_WARN_TOKENS = 260_000;
export const AGY_SUBAGENT_CTX_HARD_TOKENS = 320_000;
export const AGY_SUBAGENT_TURN_WARN = 60;
export const AGY_SUBAGENT_TURN_HARD = 85;
const TURN_SCAN_CHUNK = 65_536;
const LINE_HEAD_BYTES = 160;
const PLANNER_HEAD_RE = /"type"\s*:\s*"PLANNER_RESPONSE"/;
const CHECKPOINT_HEAD_RE = /"type"\s*:\s*"CHECKPOINT"/;

export function subagentCtxWarnLimit(): number {
	const raw = Number(process.env.DOTZ_AGY_SUBAGENT_CTX_WARN);
	return Number.isFinite(raw) && raw > 0 ? raw : AGY_SUBAGENT_CTX_WARN_TOKENS;
}

export function subagentCtxHardLimit(): number {
	const raw = Number(process.env.DOTZ_AGY_SUBAGENT_CTX_HARD);
	return Math.max(subagentCtxWarnLimit(), Number.isFinite(raw) && raw > 0 ? raw : AGY_SUBAGENT_CTX_HARD_TOKENS);
}

export function subagentTurnWarnLimit(): number {
	const raw = Number(process.env.DOTZ_AGY_SUBAGENT_TURN_WARN);
	return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : AGY_SUBAGENT_TURN_WARN;
}

export function subagentTurnHardLimit(): number {
	const raw = Number(process.env.DOTZ_AGY_SUBAGENT_TURN_HARD);
	return Math.max(subagentTurnWarnLimit(), Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : AGY_SUBAGENT_TURN_HARD);
}

export function statFileSize(file: string): number | undefined {
	try {
		return statSync(file).size;
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return undefined;
		throw e;
	}
}

type TurnCheckpoint = { ino: number; offset: number; turns: number; size?: number; mtimeMs?: number; totalTurns?: number };
const TURN_CACHE_MAX = 64;
const turnMemo = new Map<string, TurnCheckpoint>();

function readTurnCheckpoint(file: string): TurnCheckpoint | undefined {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<TurnCheckpoint>;
		if (typeof raw.ino === "number" && typeof raw.offset === "number" && typeof raw.turns === "number" && raw.offset >= 0 && raw.turns >= 0) {
			return { ino: raw.ino, offset: raw.offset, turns: raw.turns };
		}
	} catch {
		return undefined;
	}
	return undefined;
}

function writeTurnCheckpoint(file: string, cp: TurnCheckpoint): void {
	try {
		const dir = file.slice(0, file.lastIndexOf("/"));
		if (dir) mkdirSync(dir, { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify({ ino: cp.ino, offset: cp.offset, turns: cp.turns }));
		renameSync(tmp, file);
	} catch {
		return;
	}
}

export function countSubagentTurns(file: string, checkpointFile?: string): number {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(file);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return 0;
		throw e;
	}
	const memoKey = checkpointFile ? `${file}\0${checkpointFile}` : file;
	let base = turnMemo.get(memoKey);
	if (base && base.ino === st.ino && base.size === st.size && base.mtimeMs === st.mtimeMs && base.totalTurns !== undefined) {
		turnMemo.delete(memoKey);
		turnMemo.set(memoKey, base);
		return base.totalTurns;
	}
	if ((!base || base.ino !== st.ino || st.size < base.offset) && checkpointFile) {
		const disk = readTurnCheckpoint(checkpointFile);
		if (disk && disk.ino === st.ino && st.size >= disk.offset) base = disk;
	}
	const canResume = Boolean(base && base.ino === st.ino && st.size >= base.offset);
	const startOffset = canResume ? base!.offset : 0;
	let turns = canResume ? base!.turns : 0;
	let completeOffset = startOffset;
	let completeTurns = turns;
	if (st.size === startOffset) {
		const entry: TurnCheckpoint = { ino: st.ino, offset: completeOffset, turns: completeTurns, size: st.size, mtimeMs: st.mtimeMs, totalTurns: turns };
		turnMemo.delete(memoKey);
		if (turnMemo.size >= TURN_CACHE_MAX) turnMemo.delete(turnMemo.keys().next().value!);
		turnMemo.set(memoKey, entry);
		return turns;
	}
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const buf = Buffer.allocUnsafe(Math.min(TURN_SCAN_CHUNK, Math.max(1, st.size - startOffset)));
		let cursor = startOffset;
		let lineHead = "";
		let collecting = true;
		for (;;) {
			const got = readSync(fd, buf, 0, buf.length, cursor);
			if (got <= 0) break;
			let pos = 0;
			while (pos < got) {
				if (collecting) {
					const nl = buf.indexOf(10, pos);
					const lineEnd = nl >= 0 && nl < got ? nl : got;
					const take = Math.min(LINE_HEAD_BYTES - lineHead.length, lineEnd - pos);
					if (take > 0) lineHead += buf.subarray(pos, pos + take).toString("utf8");
					if (nl >= 0 && nl < got) {
						if (PLANNER_HEAD_RE.test(lineHead)) turns++;
						else if (CHECKPOINT_HEAD_RE.test(lineHead)) turns = 0;
						lineHead = "";
						pos = nl + 1;
						completeOffset = cursor + pos;
						completeTurns = turns;
						continue;
					}
					if (lineHead.length >= LINE_HEAD_BYTES) {
						if (PLANNER_HEAD_RE.test(lineHead)) turns++;
						else if (CHECKPOINT_HEAD_RE.test(lineHead)) turns = 0;
						lineHead = "";
						collecting = false;
					}
					pos = lineEnd;
				} else {
					const nl = buf.indexOf(10, pos);
					if (nl < 0 || nl >= got) break;
					pos = nl + 1;
					completeOffset = cursor + pos;
					completeTurns = turns;
					collecting = true;
				}
			}
			cursor += got;
		}
		if (collecting && lineHead) {
			if (PLANNER_HEAD_RE.test(lineHead)) turns++;
			else if (CHECKPOINT_HEAD_RE.test(lineHead)) turns = 0;
		}
		const entry: TurnCheckpoint = { ino: st.ino, offset: completeOffset, turns: completeTurns, size: st.size, mtimeMs: st.mtimeMs, totalTurns: turns };
		turnMemo.delete(memoKey);
		if (turnMemo.size >= TURN_CACHE_MAX) turnMemo.delete(turnMemo.keys().next().value!);
		turnMemo.set(memoKey, entry);
		if (checkpointFile && (!canResume || completeOffset > startOffset)) writeTurnCheckpoint(checkpointFile, entry);
		return turns;
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return 0;
		throw e;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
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

const SUBAGENT_CTX_WARN_TTL_MS = 2 * 60 * 60_000;
const SUBAGENT_CTX_WARN_DIR = "agy-subagent-ctx-warn";
const SUBAGENT_TURN_WARN_DIR = "agy-subagent-turn-warn";
const SUBAGENT_TURN_CP_DIR = "agy-subagent-turns";
const SUBAGENT_CTX_TAIL_BYTES = 32_768;
const SUBAGENT_EXPLORE_STAT_BYTES = 512 * 1024;
const subagentCtxWarnDeny = (curK: number, capK: number) =>
	`서브에이전트 컨텍스트가 ${curK}K로 상한(${capK}K)을 넘었어요. 새 탐색을 멈추고 지금까지의 수정·검증을 마무리하거나 현재 상태와 남은 일을 부모에게 보고한 뒤 새 워커로 넘기세요. (마무리·검증 호출은 다음 호출부터 계속할 수 있어요)`;
const subagentCtxHardDeny = (curK: number, capK: number) =>
	`서브에이전트 컨텍스트가 ${curK}K로 강제 상한(${capK}K)에 도달했어요. 추가 실행·수정은 차단됩니다. 어떤 도구도 다시 호출하지 말고 지금 상태·변경 파일·남은 일만 텍스트로 부모에게 보고하고 즉시 종료하세요.`;
const subagentTurnWarnDeny = (turns: number, cap: number) =>
	`서브에이전트 턴 수가 ${turns}턴으로 경고 상한(${cap}턴)을 넘었어요. 새 탐색을 멈추고 남은 수정·검증을 마무리해 부모에게 보고한 뒤 새 워커로 분할하세요. (마무리·검증 호출은 다음 호출부터 계속할 수 있어요)`;
const subagentTurnHardDeny = (turns: number, cap: number) =>
	`서브에이전트 턴 수가 ${turns}턴으로 강제 상한(${cap}턴)에 도달했어요. 추가 실행·수정·탐색은 차단됩니다. 어떤 도구도 다시 호출하지 말고 지금 상태·변경 파일·남은 일만 텍스트로 부모에게 보고하고 즉시 종료하세요.`;
const subagentExploreAfterWarnDeny = (kind: "ctx" | "turn") =>
	`서브에이전트 ${kind === "ctx" ? "컨텍스트" : "턴"} 경고 이후 신규 탐색(read_file/search_web)은 차단됩니다. 추가 탐색을 재시도하지 말고 지금까지의 수정·검증을 마무리해 부모에게 보고하고 종료하세요.`;

export type SubagentCtxOpts = {
	conversationId?: string;
	geminiDir?: string;
	limit?: number;
	hardLimit?: number;
	turnWarnLimit?: number;
	turnHardLimit?: number;
};

function pruneLockFiles(dir: string, ttlMs: number, now: number, minCount: number): void {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	if (names.length <= minCount) return;
	for (const name of names) {
		if (!name.endsWith(".lock")) continue;
		const full = join(dir, name);
		try {
			const raw = readFileSync(full, "utf8").trim();
			const ts = raw ? Number(raw) : statSync(full).mtimeMs;
			if (Number.isFinite(ts) && now - ts >= ttlMs) unlinkSync(full);
		} catch {
			continue;
		}
	}
}

export function tryClaimTimedLock(dir: string, file: string, windowMs: number, ttlMs: number, now: number, minPrune: number, onReadFail: boolean): boolean {
	try {
		const fd = openSync(file, "wx");
		try {
			writeSync(fd, String(now));
		} finally {
			closeSync(fd);
		}
		pruneLockFiles(dir, ttlMs, now, minPrune);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") return true;
	}
	let prev = Number.NaN;
	try {
		const raw = readFileSync(file, "utf8").trim();
		prev = raw ? Number(raw) : now;
	} catch {
		return onReadFail;
	}
	if (Number.isFinite(prev) && now - prev < windowMs) return false;
	try {
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, String(now));
		renameSync(tmp, file);
	} catch {
		return onReadFail;
	}
	return true;
}

export function subagentTranscriptPath(conversationId: string, dataDir: string, lane?: string, geminiDir?: string): string {
	const rel = join("antigravity-cli", "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
	if (geminiDir) return join(geminiDir, rel);
	if (lane) {
		const laneTx = join(dataDir, "lanes", lane, "agy", rel);
		if (existsSync(laneTx)) return laneTx;
	}
	return join(process.env.AGY_GEMINI_DIR || join(homedir(), ".gemini"), rel);
}

function subagentWarnLockFile(dataDir: string, subdir: string, conversationId: string): { dir: string; file: string } {
	const dir = join(dataDir, "state", subdir);
	const safe = conversationId.replace(/[^A-Za-z0-9_.-]/g, "_");
	return { dir, file: join(dir, `${safe}.lock`) };
}

function hasActiveSubagentWarn(dataDir: string, subdir: string, conversationId: string, now: number): boolean {
	const { file } = subagentWarnLockFile(dataDir, subdir, conversationId);
	if (!existsSync(file)) return false;
	try {
		const raw = readFileSync(file, "utf8").trim();
		const prev = raw ? Number(raw) : now;
		return Number.isFinite(prev) && now - prev < SUBAGENT_CTX_WARN_TTL_MS;
	} catch {
		return false;
	}
}

function claimSubagentWarn(dataDir: string, subdir: string, conversationId: string, now: number): boolean {
	const { dir, file } = subagentWarnLockFile(dataDir, subdir, conversationId);
	try {
		mkdirSync(dir, { recursive: true });
	} catch {
		return true;
	}
	return tryClaimTimedLock(dir, file, SUBAGENT_CTX_WARN_TTL_MS, SUBAGENT_CTX_WARN_TTL_MS, now, 16, false);
}

export function subagentLimitReason(
	conversationId: string | undefined,
	dataDir: string,
	lane: string | undefined,
	now: number,
	opts?: SubagentCtxOpts,
	exploreOnly = false,
): string | undefined {
	if (!conversationId) return undefined;
	if (exploreOnly) {
		if (hasActiveSubagentWarn(dataDir, SUBAGENT_CTX_WARN_DIR, conversationId, now)) return subagentExploreAfterWarnDeny("ctx");
		if (hasActiveSubagentWarn(dataDir, SUBAGENT_TURN_WARN_DIR, conversationId, now)) return subagentExploreAfterWarnDeny("turn");
	}
	const transcript = subagentTranscriptPath(conversationId, dataDir, lane, opts?.geminiDir);
	if (exploreOnly) {
		const size = statFileSize(transcript);
		if (size === undefined || size < SUBAGENT_EXPLORE_STAT_BYTES) return undefined;
	}
	const tail = readTailLines(transcript, SUBAGENT_CTX_TAIL_BYTES);
	if (!tail) return undefined;
	const ctxWarnLimit = opts?.limit ?? subagentCtxWarnLimit();
	const ctxHardLimit = Math.max(ctxWarnLimit, opts?.hardLimit ?? subagentCtxHardLimit());
	const turnWarnLimit = opts?.turnWarnLimit ?? subagentTurnWarnLimit();
	const turnHardLimit = Math.max(turnWarnLimit, opts?.turnHardLimit ?? subagentTurnHardLimit());
	const ctxTokens = tail.lines.length ? latestSubagentContextTokens(tail.lines) : undefined;
	if (ctxTokens !== undefined && ctxTokens >= ctxHardLimit) {
		claimSubagentWarn(dataDir, SUBAGENT_CTX_WARN_DIR, conversationId, now);
		return subagentCtxHardDeny(Math.round(ctxTokens / 1000), Math.round(ctxHardLimit / 1000));
	}
	const cpFile = join(dataDir, "state", SUBAGENT_TURN_CP_DIR, `${conversationId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
	const turns = countSubagentTurns(transcript, cpFile);
	if (turns >= turnHardLimit) {
		claimSubagentWarn(dataDir, SUBAGENT_TURN_WARN_DIR, conversationId, now);
		return subagentTurnHardDeny(turns, turnHardLimit);
	}
	if (ctxTokens !== undefined && ctxTokens >= ctxWarnLimit && claimSubagentWarn(dataDir, SUBAGENT_CTX_WARN_DIR, conversationId, now)) {
		return subagentCtxWarnDeny(Math.round(ctxTokens / 1000), Math.round(ctxWarnLimit / 1000));
	}
	if (turns >= turnWarnLimit && claimSubagentWarn(dataDir, SUBAGENT_TURN_WARN_DIR, conversationId, now)) {
		return subagentTurnWarnDeny(turns, turnWarnLimit);
	}
	return undefined;
}
