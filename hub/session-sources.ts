import type { Dirent } from "node:fs";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { ompSessionsDir } from "./omp-dirs.ts";
import { httpStatusCodeOf } from "./session-events.ts";
export { eachSessionEvent, httpStatusCodeOf } from "./session-events.ts";

export type Runtime = "omp" | "omo" | "agy" | "claude";
export type Src = { file: string; label: string; child: boolean; runtime: Runtime; requested?: string; target?: string; parent?: string };
export type Words = { orchestrator: string; lane: string; worker: string };
type SourceOptions = { home: string; dataDir: string; roots?: { dir: string; runtime: Runtime }[]; omoStores?: string | false; words?: Words };

const KO: Words = { orchestrator: "오케스트레이터", lane: "레인", worker: "워커" };
const SKIP_DIRS = ["resident-blobs", "extensions", "session-holders"];
export const OMO_WAKE = new Set(["goal-continuation", "omo-senpi:wake", "senpi-monitor:notification", "senpi-codemode:notification", "senpi-terminal:notification"]);
const UUID_FILE_RE = /([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/;
const AGY_BRAIN_RE = /\/brain\/([0-9a-f]{8}-[0-9a-f-]{27})\/\.system_generated\/logs\/transcript\.jsonl$/;
const RUNTIME_TAG: Record<Runtime, string> = { omo: "OmO", omp: "omp", agy: "agy", claude: "Claude" };

export function sessionIdOf(file: string): string | undefined {
	return file.match(UUID_FILE_RE)?.[1] ?? file.match(AGY_BRAIN_RE)?.[1];
}

function defaultRoots(home: string, dataDir: string): { dir: string; runtime: Runtime }[] {
	const roots: { dir: string; runtime: Runtime }[] = [
		{ dir: join(home, ".omo", "agent", "sessions"), runtime: "omo" },
		{ dir: ompSessionsDir(process.env, home), runtime: "omp" },
		{ dir: join(home, ".claude", "projects"), runtime: "claude" },
	];
	const seen = new Set<string>();
	const addAgy = (dir: string) => {
		if (!dir || seen.has(dir)) return;
		seen.add(dir);
		roots.push({ dir, runtime: "agy" });
	};
	if (process.env.AGY_GEMINI_DIR) addAgy(process.env.AGY_GEMINI_DIR);
	addAgy(join(home, ".gemini"));
	addAgy(join(dataDir, "runtime", "agy"));
	try {
		for (const e of readdirSync(join(dataDir, "lanes"), { withFileTypes: true })) {
			if (e.isDirectory()) addAgy(join(dataDir, "lanes", e.name, "agy"));
		}
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
	}
	return roots;
}

export function projectLabel(dir: string, home: string, dataDir: string, words: Words = KO): string {
	const name = dir.replace(/(?<=.)--$/, "");
	const candidates = [
		`-${relative(home, dataDir).replace(/\//g, "-")}`,
		`-${dataDir.replace(/\//g, "-")}`,
		dataDir.replace(/[/.]/g, "-"),
	];
	for (const orch of candidates) {
		if (name === orch) return words.orchestrator;
		const lane = name.match(new RegExp(`^${orch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-lanes-(.+)-worktree$`));
		if (lane) return `${words.lane} ${lane[1]}`;
	}
	if (dir.startsWith("--")) return `/${dir.replace(/^--|--$/g, "").replace(/-/g, "/")}`;
	return `~/${dir.replace(/^-/, "")}`;
}

const targetOf = (dir: string, home: string, dataDir: string): string | undefined => {
	const label = projectLabel(dir, home, dataDir, { orchestrator: "\0o", lane: "\0l", worker: "" });
	return label === "\0o" ? "orchestrator" : label.startsWith("\0l ") ? `lane:${label.slice(3)}` : undefined;
};

type SessionMeta = { label: string; target?: string };

function readDotzSessionMap(dataDir: string, words: Words): Map<string, SessionMeta> {
	const map = new Map<string, SessionMeta>();
	const put = (file: unknown, meta: SessionMeta) => {
		if (typeof file === "string" && file) map.set(file, meta);
	};
	const readJson = (file: string): Record<string, unknown> | undefined => {
		try {
			return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "ENOTDIR" || e instanceof SyntaxError) return undefined;
			throw e;
		}
	};
	const orch = readJson(join(dataDir, "orchestrator.json"));
	put(orch?.sessionFile, { label: words.orchestrator, target: "orchestrator" });
	try {
		for (const e of readdirSync(join(dataDir, "conv-sessions"), { withFileTypes: true })) {
			if (!e.isDirectory()) continue;
			const st = readJson(join(dataDir, "conv-sessions", e.name, "state.json"));
			const key = typeof st?.key === "string" ? st.key : e.name;
			put(st?.sessionFile, { label: key === "main" ? words.orchestrator : `${words.orchestrator} ${key}`, target: "orchestrator" });
		}
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
	}
	try {
		for (const e of readdirSync(join(dataDir, "lanes"), { withFileTypes: true })) {
			if (!e.isDirectory()) continue;
			const lane = readJson(join(dataDir, "lanes", e.name, "lane.json"));
			const name = typeof lane?.name === "string" ? lane.name : e.name;
			put(lane?.sessionFile, { label: `${words.lane} ${name}`, target: `lane:${name}` });
		}
	} catch (e) {
		if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
	}
	return map;
}

function readHeadChunk(file: string, bytes = 4096): string {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const buf = Buffer.allocUnsafe(bytes);
		const n = readSync(fd, buf, 0, bytes, 0);
		return buf.toString("utf8", 0, n);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return "";
		throw e;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

const OMO_CLAUDE_SHADOW_RE = /"text":"<conversation_history>\\n"|"text":"The above is the conversation history so far|<omo-senpi-task>|mcp__custom-tools__|Not an error: this is the normal host handoff/;
const CLAUDE_CLI_EP_RE = /"entrypoint":"(?:sdk-)?cli"/;

function isOmoClaudeShadow(file: string): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const size = fstatSync(fd).size;
		const hLen = Math.min(size, 8192);
		const hBuf = Buffer.allocUnsafe(hLen);
		const hn = readSync(fd, hBuf, 0, hLen, 0);
		const head = hBuf.toString("utf8", 0, hn);
		let tail = "";
		if (size > hLen) {
			const tLen = Math.min(size - hLen, 16384);
			const tBuf = Buffer.allocUnsafe(tLen);
			const tn = readSync(fd, tBuf, 0, tLen, size - tLen);
			tail = tBuf.toString("utf8", 0, tn);
		}
		const sample = `${head}\n${tail}`;
		if (CLAUDE_CLI_EP_RE.test(sample)) return false;
		return OMO_CLAUDE_SHADOW_RE.test(sample);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return false;
		throw e;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

const AGY_SENDER_RE = /\bsender=([0-9a-f]{8}-[0-9a-f-]{27})(?=$|[\s"\\])/i;

function peekAgyTranscript(file: string): { parent?: string; orchestrator?: boolean; ephemeral?: "doctor-fix" | "reflect" } {
	const head = readHeadChunk(file, 16384);
	const lines = head.split("\n").filter(Boolean).slice(0, 6);
	let orchestrator = false;
	for (const line of lines) {
		try {
			const o = JSON.parse(line) as Record<string, unknown>;
			const content = String(o.content ?? "");
			if (o.type === "SYSTEM_MESSAGE") {
				const sender = AGY_SENDER_RE.exec(content)?.[1];
				if (sender) return { parent: sender };
			}
			if (o.type === "USER_INPUT") {
				if (content.includes("[dotz 닥터]") || content.includes("[dotz doctor]")) return { ephemeral: "doctor-fix" };
				if (content.includes("[dotz reflect]")) return { ephemeral: "reflect" };
				if (content.includes("[dotz gateway]") || content.includes("[handover]")) orchestrator = true;
			}
		} catch (e) {
			if (!(e instanceof SyntaxError)) throw e;
			const sender = AGY_SENDER_RE.exec(line)?.[1];
			if (line.includes('"type":"SYSTEM_MESSAGE"') && sender) return { parent: sender };
			if (line.includes('"type":"USER_INPUT"')) {
				if (line.includes("[dotz 닥터]") || line.includes("[dotz doctor]")) return { ephemeral: "doctor-fix" };
				if (line.includes("[dotz reflect]")) return { ephemeral: "reflect" };
				if (line.includes("[dotz gateway]") || line.includes("[handover]")) orchestrator = true;
			}
		}
	}
	return orchestrator ? { orchestrator: true } : {};
}

export function collectSessions(since: number, opts: SourceOptions): Src[] {
	const words = opts.words ?? KO;
	const out: Src[] = [];
	const seen = new Set<string>();
	const push = (src: Src) => {
		if (seen.has(src.file)) return;
		seen.add(src.file);
		out.push(src);
	};
	const fresh = (p: string) => {
		try {
			return statSync(p).mtimeMs >= since;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return false;
			throw e;
		}
	};
	const sessionMap = readDotzSessionMap(opts.dataDir, words);
	const walkPi = (root: string, runtime: "omo" | "omp", dir: string, depth: number) => {
		let entries: Dirent[] = [];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return;
			throw e;
		}
		for (const e of entries) {
			const p = join(dir, e.name);
			if (e.isDirectory()) {
				if (depth > 0 && !e.name.endsWith("-artifacts") && !SKIP_DIRS.includes(e.name)) walkPi(root, runtime, p, depth - 1);
				continue;
			}
			if (!e.name.endsWith(".jsonl") || !fresh(p)) continue;
			const parts = relative(root, p).split("/");
			const project = projectLabel(parts[0], opts.home, opts.dataDir, words);
			const child = parts.length >= 3;
			const id = e.name.match(/_([0-9a-f]{8})/)?.[1] ?? e.name.replace(/\.jsonl$/, "");
			const target = targetOf(parts[0], opts.home, opts.dataDir);
			push({ file: p, child, runtime, label: `${child ? `${project} ${words.worker} ${e.name.replace(/\.jsonl$/, "")}` : `${project} ${id}`} [${RUNTIME_TAG[runtime]}]`, ...(target ? { target } : {}) });
		}
	};
	const walkAgy = (root: string) => {
		const brain = existsSync(join(root, "antigravity-cli", "brain")) ? join(root, "antigravity-cli", "brain") : root;
		let dirs: Dirent[] = [];
		try {
			dirs = readdirSync(brain, { withFileTypes: true });
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return;
			throw e;
		}
		const laneRel = relative(join(opts.dataDir, "lanes"), root).split("/");
		const laneDirName = laneRel.length === 2 && laneRel[0] && laneRel[0] !== ".." && laneRel[1] === "agy" ? laneRel[0] : undefined;
		for (const e of dirs) {
			if (!e.isDirectory()) continue;
			const p = join(brain, e.name, ".system_generated", "logs", "transcript.jsonl");
			if (!fresh(p)) continue;
			const shortId = e.name.slice(0, 8);
			const mapped = sessionMap.get(p);
			if (mapped) {
				push({ file: p, child: false, runtime: "agy", label: `${mapped.label} ${shortId} [agy]`, ...(mapped.target ? { target: mapped.target } : {}) });
				continue;
			}
			const peek = peekAgyTranscript(p);
			if (peek.parent) {
				push({ file: p, child: true, runtime: "agy", parent: peek.parent, label: `${words.worker} ${shortId} [agy]` });
				continue;
			}
			if (peek.ephemeral) {
				push({ file: p, child: false, runtime: "agy", target: `ephemeral:${peek.ephemeral}`, label: `${peek.ephemeral} ${shortId} [agy]` });
				continue;
			}
			if (laneDirName) {
				push({ file: p, child: false, runtime: "agy", target: `lane:${laneDirName}`, label: `${words.lane} ${laneDirName} ${shortId} [agy]` });
				continue;
			}
			if (peek.orchestrator) {
				push({ file: p, child: false, runtime: "agy", target: "orchestrator", label: `${words.orchestrator} ${shortId} [agy]` });
				continue;
			}
			push({ file: p, child: false, runtime: "agy", label: `agy ${shortId} [agy]` });
		}
	};
	const walkClaude = (root: string) => {
		let projects: Dirent[] = [];
		try {
			projects = readdirSync(root, { withFileTypes: true });
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") return;
			throw e;
		}
		for (const proj of projects) {
			if (!proj.isDirectory()) continue;
			const projDir = join(root, proj.name);
			let entries: Dirent[] = [];
			try {
				entries = readdirSync(projDir, { withFileTypes: true });
			} catch (e) {
				const code = (e as NodeJS.ErrnoException)?.code;
				if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") continue;
				throw e;
			}
			const project = projectLabel(proj.name, opts.home, opts.dataDir, words);
			const target = targetOf(proj.name, opts.home, opts.dataDir);
			const shadowIds = new Set<string>();
			for (const e of entries) {
				const p = join(projDir, e.name);
				if (e.isFile() && e.name.endsWith(".jsonl") && fresh(p)) {
					if (isOmoClaudeShadow(p)) {
						shadowIds.add(basename(e.name, ".jsonl"));
						continue;
					}
					const mapped = sessionMap.get(p);
					const shortId = e.name.replace(/\.jsonl$/, "").slice(0, 8);
					if (mapped) {
						push({ file: p, child: false, runtime: "claude", label: `${mapped.label} ${shortId} [Claude]`, ...(mapped.target ? { target: mapped.target } : {}) });
					} else {
						push({ file: p, child: false, runtime: "claude", label: `${project} ${shortId} [Claude]`, ...(target ? { target } : {}) });
					}
				}
			}
			for (const e of entries) {
				if (!e.isDirectory() || shadowIds.has(e.name)) continue;
				const subDir = join(projDir, e.name, "subagents");
				let subs: Dirent[] = [];
				try {
					subs = readdirSync(subDir, { withFileTypes: true });
				} catch (e2) {
					const code = (e2 as NodeJS.ErrnoException)?.code;
					if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") continue;
					throw e2;
				}
				for (const sub of subs) {
					if (!sub.isFile() || !sub.name.endsWith(".jsonl")) continue;
					const sp = join(subDir, sub.name);
					if (!fresh(sp) || isOmoClaudeShadow(sp)) continue;
					const sid = basename(sub.name, ".jsonl");
					push({ file: sp, child: true, runtime: "claude", parent: e.name, label: `${project} ${words.worker} ${sid} [Claude]` });
				}
			}
		}
	};
	for (const r of opts.roots ?? defaultRoots(opts.home, opts.dataDir)) {
		if (r.runtime === "agy") walkAgy(r.dir);
		else if (r.runtime === "claude") walkClaude(r.dir);
		else walkPi(r.dir, r.runtime, r.dir, 3);
	}
	let stores: string[] = [];
	if (opts.omoStores !== false) {
		try {
			stores = Object.keys(JSON.parse(readFileSync(opts.omoStores ?? join(opts.home, ".omo", "agent", "rpc", "task-stores.json"), "utf8")).stores ?? {});
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code !== "ENOENT" && code !== "ENOTDIR" && !(e instanceof SyntaxError)) throw e;
		}
	}
	for (const store of stores) {
		const children = join(store, "children");
		if (!existsSync(children)) continue;
		for (const tid of readdirSync(children)) {
			const dir = join(children, tid, "sessions", tid);
			let files: string[] = [];
			try {
				files = readdirSync(dir).filter(f => f.endsWith(".jsonl") && fresh(join(dir, f)));
			} catch (e) {
				const code = (e as NodeJS.ErrnoException)?.code;
				if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") continue;
				throw e;
			}
			let t: Record<string, unknown> = {};
			try {
				t = JSON.parse(readFileSync(join(store, "tasks", `${tid}.json`), "utf8")) as Record<string, unknown>;
			} catch (e) {
				const code = (e as NodeJS.ErrnoException)?.code;
				if (code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
			}
			const name = t.name && t.name !== tid ? String(t.name) : String(t.task_summary ?? tid).slice(0, 40);
			const rq = t.requested_model && typeof t.requested_model === "object" ? (t.requested_model as { provider?: unknown; model_id?: unknown }) : undefined;
			const parent = typeof t.parent_session_id === "string" ? { parent: t.parent_session_id } : {};
			for (const f of files) push({ file: join(dir, f), child: true, runtime: "omo", label: `task:${name} (${tid}) [OmO]`, ...(rq?.model_id ? { requested: `${rq.provider}/${rq.model_id}` } : {}), ...parent });
		}
	}
	return out;
}

export function addErrorTurn(s: { errTurns: number; maxErrStreak: number; errCodes: Record<string, number>; compactErr: number }, streak: number, ev: { statusCode?: string; errorMessage?: string }): number {
	s.errTurns++;
	const next = streak + 1;
	s.maxErrStreak = Math.max(s.maxErrStreak, next);
	const code = ev.statusCode ?? httpStatusCodeOf(ev.errorMessage) ?? "other";
	s.errCodes[code] = (s.errCodes[code] ?? 0) + 1;
	if (/compaction/i.test(ev.errorMessage ?? "")) s.compactErr++;
	return next;
}

// What a session scan adds up per turn, shared by the nightly audit (hub/token-audit.ts) and the /token-audit command (extension/token-audit.ts).
export type Tally = {
	start?: number; turns: number; tokens: number; cost: number; cw: number; cr: number; out: number; maxCtx: number;
	wakes: Record<string, { n: number; tokens: number; cost: number }>;
	bigTokens: number; bigCost: number; maxBigStreak: number;
	loopTokens: number; loopCost: number; maxToolStreak: number; maxToolDesc: string;
};
// Streaks that run across the turns of one session file.
export type Streaks = { big: number; hash: string; tool: number };
export const newStreaks = (): Streaks => ({ big: 0, hash: "", tool: 0 });

export function addTurn(s: Tally, ts: number, t: { tokens: number; cost: number; cw: number; cr: number; out: number; ctx: number }): void {
	s.start ??= ts;
	s.turns++;
	s.tokens += t.tokens;
	s.cost += t.cost;
	s.cw += t.cw;
	s.cr += t.cr;
	s.out += t.out;
	s.maxCtx = Math.max(s.maxCtx, t.ctx);
}

// An idle wake: a turn started by notifications only. Counted under the last event that woke it.
export function addWake(s: Tally, key: string, tokens: number, cost: number): void {
	const w = (s.wakes[key] ??= { n: 0, tokens: 0, cost: 0 });
	w.n++;
	w.tokens += tokens;
	w.cost += cost;
}

// Turns whose context is over `bigCtx`, and the longest run of them.
export function addBigContext(s: Tally, run: Streaks, ctx: number, bigCtx: number, tokens: number, cost: number): void {
	if (ctx > bigCtx) {
		run.big++;
		s.bigTokens += tokens;
		s.bigCost += cost;
		s.maxBigStreak = Math.max(s.maxBigStreak, run.big);
	} else run.big = 0;
}

// The same tool call with the same arguments again and again: from the third in a row its share of the turn is loop cost.
export function addToolCalls(s: Tally, run: Streaks, calls: { name?: string; arguments?: unknown }[], tokens: number, cost: number): void {
	for (const call of calls) {
		const hash = `${call.name}${JSON.stringify(call.arguments ?? {}).slice(0, 4000)}`;
		if (hash === run.hash) {
			run.tool++;
			if (run.tool >= 3) {
				s.loopTokens += tokens / calls.length;
				s.loopCost += cost / calls.length;
			}
			if (run.tool > s.maxToolStreak) {
				s.maxToolStreak = run.tool;
				s.maxToolDesc = `${call.name} ${JSON.stringify(call.arguments ?? {}).slice(0, 90)}`;
			}
		} else {
			run.hash = hash;
			run.tool = 1;
		}
	}
}
