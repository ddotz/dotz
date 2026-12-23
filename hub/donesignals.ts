// A machine-checkable Done-when (dori signals.ts, adapted): the brief's `Done when:` line lists checks separated by ";",
// and the gateway reads each one back itself when the lane reports [done] (lanereport.ts), with no orchestrator turn.
// A command runs through the verification receipts (receipts.ts), so a pass on an unchanged checkout is not run again.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runWithReceipt } from "./receipts.ts";

export type Check = { signal: string; ok: boolean; detail: string };
type JsonExpect = { path: string[]; expected: unknown };
type Signal =
	| { kind: "command"; command?: string; argv?: string[]; stdout?: RegExp }
	| { kind: "file"; path: string; sha256?: string; json?: JsonExpect }
	| { kind: "url"; url: string; status: number; body?: RegExp }
	| { kind: "merged"; repo: string; n: string }
	| { kind: "closed"; repo: string; n: string }
	| { kind: "published"; pkg: string; version: string };

export const DONE_SYNTAX =
	'"Done when: <check>; <check>", each check one of: command `<shell command>` | command ["argv",...] [stdout~"regex"] (exit 0 in the lane\'s folder) | file <path> [sha256=<64hex>] [json:.a.b=<json>] (relative to the lane\'s folder) | url <https://...> [status=200] [body~"regex"] | merged <owner/repo>#<N> (PR merged) | closed <owner/repo>#<N> (issue closed) | published <pkg>@<version> (npm). Example: Done when: command `bun test`; merged me/app#12';

const KEYWORD = /^(command|file|url|merged|closed|published)\b/i;

export function doneLine(brief: string): string | undefined {
	return /^\s*[-*]?\s*\**done[- ]when\**\s*:\s*(.+)$/im.exec(brief)?.[1]?.trim();
}

export function splitChecks(line: string): string[] {
	const parts: string[] = [];
	let quote = "";
	let bracket = 0;
	let start = 0;
	for (let i = 0; i < line.length; i++) {
		const c = line[i]!;
		if (quote) {
			if (c === "\\" && quote === '"') i++;
			else if (c === quote) quote = "";
		} else if (c === "`" || c === '"') quote = c;
		else if (c === "[") bracket++;
		else if (c === "]" && bracket > 0) bracket--;
		else if (c === ";" && bracket === 0) {
			parts.push(line.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(line.slice(start));
	return parts.map(p => p.trim()).filter(Boolean);
}

function options(rest: string, allowed: string[], kind: string): Map<string, { op: string; value: string; raw: string }> {
	const out = new Map<string, { op: string; value: string; raw: string }>();
	let s = rest.trim();
	while (s) {
		const m = /^([a-z][a-z0-9]*(?::[^\s=~]+)?)([=~])("(?:[^"\\]|\\.)*"|\S+)\s*/i.exec(s);
		if (!m) throw new Error(`${kind}: expected key=value or key~"regex" at "${s.slice(0, 30)}"`);
		const rawKey = m[1]!;
		const baseKey = rawKey.split(":")[0]!.toLowerCase();
		if (!allowed.includes(baseKey)) throw new Error(`${kind}: unknown option ${rawKey}`);
		const key = rawKey.includes(":") ? `${baseKey}:${rawKey.slice(rawKey.indexOf(":") + 1)}` : baseKey;
		// A ~"regex" keeps its backslashes as written: JSON unquoting would turn \b into a backspace and refuse \d. \" still
		// works, since a regex reads it as a quote.
		const quoted = m[3]!.startsWith('"');
		out.set(key, { op: m[2]!, raw: m[3]!, value: !quoted ? m[3]! : m[2] === "~" ? m[3]!.slice(1, -1) : (JSON.parse(m[3]!) as string) });
		s = s.slice(m[0].length);
	}
	return out;
}

function regex(o: { op: string; value: string } | undefined, what: string): RegExp | undefined {
	if (!o) return undefined;
	if (o.op !== "~") throw new Error(`${what} takes ~"regex"`);
	try {
		return new RegExp(o.value);
	} catch {
		throw new Error(`${what}: invalid regex ${o.value}`);
	}
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseJsonValue(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

function parseArgvRest(rest: string): { argv: string[]; tail: string } {
	let quote = false;
	let depth = 0;
	let end = -1;
	for (let i = 0; i < rest.length; i++) {
		const c = rest[i]!;
		if (quote) {
			if (c === "\\") i++;
			else if (c === '"') quote = false;
		} else if (c === '"') quote = true;
		else if (c === "[") depth++;
		else if (c === "]") {
			depth--;
			if (depth === 0) {
				end = i;
				break;
			}
		}
	}
	if (end < 0) throw new Error('command argv must be a JSON string array, e.g. command ["bun","test"]');
	let parsed: unknown;
	try {
		parsed = JSON.parse(rest.slice(0, end + 1));
	} catch {
		throw new Error('command argv must be a valid JSON string array, e.g. command ["bun","test"]');
	}
	if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(x => typeof x === "string" && x.length > 0)) {
		throw new Error('command argv must be a non-empty JSON string array');
	}
	return { argv: parsed, tail: rest.slice(end + 1) };
}

export function parseSignal(raw: string): Signal {
	const s = raw.trim();
	const kind = KEYWORD.exec(s)?.[1]?.toLowerCase();
	const rest = s.slice(kind?.length ?? 0).trim();
	if (kind === "merged") {
		const m = /^([\w.-]+\/[\w.-]+)(?:#|\/pull\/)(\d+)$/.exec(rest);
		if (!m) throw new Error("merged takes <owner/repo>#<N>");
		return { kind, repo: m[1]!, n: m[2]! };
	}
	if (kind === "closed") {
		const m = /^([\w.-]+\/[\w.-]+)(?:#|\/issues\/)(\d+)$/.exec(rest);
		if (!m) throw new Error("closed takes <owner/repo>#<N>");
		return { kind, repo: m[1]!, n: m[2]! };
	}
	if (kind === "published") {
		const m = /^((?:@[\w.-]+\/)?[\w.-]+)@([^\s@]+)$/.exec(rest);
		if (!m) throw new Error("published takes <pkg>@<version>");
		return { kind, pkg: m[1]!, version: m[2]! };
	}
	if (kind === "command") {
		if (rest.startsWith("[")) {
			const { argv, tail } = parseArgvRest(rest);
			return { kind, argv, stdout: regex(options(tail, ["stdout"], kind).get("stdout"), "stdout") };
		}
		const m = /^`([^`]+)`(.*)$/.exec(rest);
		if (!m?.[1]?.trim()) throw new Error("command takes a shell command in backticks, e.g. command `bun test`");
		return { kind, command: m[1].trim(), stdout: regex(options(m[2]!, ["stdout"], kind).get("stdout"), "stdout") };
	}
	if (kind === "file") {
		const m = /^(`[^`]+`|"(?:[^"\\]|\\.)*"|\S+)\s*(.*)$/.exec(rest);
		if (!m) throw new Error("file needs a path");
		const p = m[1]!.startsWith('"') ? (JSON.parse(m[1]!) as string) : m[1]!.replace(/^`|`$/g, "");
		if (!m[2]) return { kind, path: p };
		const o = options(m[2], ["sha256", "json"], kind);
		let sha256: string | undefined;
		let json: JsonExpect | undefined;
		for (const [k, v] of o) {
			if (k === "sha256") {
				if (v.op !== "=" || !/^[0-9a-f]{64}$/i.test(v.value)) throw new Error("sha256= takes a 64-hex SHA-256 digest");
				sha256 = v.value.toLowerCase();
			} else if (k.startsWith("json:")) {
				if (v.op !== "=") throw new Error("json:<path>= takes =<json value>");
				const segments = k.slice("json:".length).replace(/^\./, "").split(".").filter(Boolean);
				if (!segments.length || segments.some(seg => UNSAFE_KEYS.has(seg))) throw new Error(`json: invalid path "${k}"`);
				json = { path: segments, expected: parseJsonValue(v.raw) };
			} else {
				throw new Error(`file: unknown option ${k}`);
			}
		}
		return { kind, path: p, ...(sha256 ? { sha256 } : {}), ...(json ? { json } : {}) };
	}
	if (kind === "url") {
		const url = /^\S+/.exec(rest)?.[0] ?? "";
		if (!/^https?:\/\/\S+$/i.test(url)) throw new Error("url needs an http(s) URL");
		const o = options(rest.slice(url.length), ["status", "body"], kind);
		const st = o.get("status");
		if (st && (st.op !== "=" || !/^\d{3}$/.test(st.value))) throw new Error("status= takes a 3-digit HTTP status");
		return { kind, url, status: st ? Number(st.value) : 200, body: regex(o.get("body"), "body") };
	}
	throw new Error(`not a check: "${s.slice(0, 60)}"`);
}

// The launch gate (owner rule: a lane's Done-when is machine-checkable). A check that starts with a check word but does
// not parse is always refused; a plain-text condition only when the owner asked for the lane (the orchestrator checks it
// by hand then, as before). undefined = accepted.
export function doneProblem(brief: string, ownerAsked: boolean): string | undefined {
	const line = doneLine(brief);
	const fallback = "; if the owner asked for this lane and its outcome truly cannot be checked by a machine, relaunch with owner_asked_for_lane=true to keep a plain-text Done-when";
	if (!line) return ownerAsked ? undefined : `brief needs a checkable ${DONE_SYNTAX}${fallback}`;
	const errors: string[] = [];
	let plain = 0;
	for (const part of splitChecks(line)) {
		if (!KEYWORD.test(part)) plain++;
		else
			try {
				parseSignal(part);
			} catch (e) {
				errors.push(`"${part.slice(0, 60)}": ${(e as Error).message}`);
			}
	}
	if (errors.length) return `Done when has a malformed check (${errors.join("; ")}). Write ${DONE_SYNTAX}`;
	if (plain && !ownerAsked) return `Done when is not machine-checkable ("${line.slice(0, 80)}"). Write ${DONE_SYNTAX}${fallback}`;
	return undefined;
}

// The brief's checks when every part of its Done-when parses, else undefined (a plain-text Done-when: the orchestrator verifies).
export function doneChecks(brief: string): string[] | undefined {
	const line = doneLine(brief);
	const parts = line ? splitChecks(line) : [];
	if (!parts.length) return undefined;
	try {
		parts.forEach(parseSignal);
	} catch {
		return undefined;
	}
	return parts;
}

export type SignalIo = {
	fetch?: (url: string) => Promise<{ status: number; text: () => Promise<string> }>;
	gh?: (args: string[]) => Promise<{ code: number; out: string; err: string }>;
	receiptsDir?: string;
};

const short = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 160);

function ghRun(args: string[]): Promise<{ code: number; out: string; err: string }> {
	const { promise, resolve } = Promise.withResolvers<{ code: number; out: string; err: string }>();
	const child = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
	let out = "";
	let err = "";
	child.stdout.on("data", d => (out += d));
	child.stderr.on("data", d => (err += d));
	child.on("error", e => resolve({ code: 127, out, err: String(e) }));
	child.on("close", code => resolve({ code: code ?? 1, out, err }));
	return promise;
}

function readJsonPath(obj: unknown, segments: string[]): { found: boolean; value: unknown } {
	let cur: unknown = obj;
	for (const seg of segments) {
		if (cur === null || typeof cur !== "object") return { found: false, value: undefined };
		if (Array.isArray(cur)) {
			const idx = Number(seg);
			if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { found: false, value: undefined };
			cur = cur[idx];
		} else {
			if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false, value: undefined };
			cur = (cur as Record<string, unknown>)[seg];
		}
	}
	return { found: true, value: cur };
}

function safeJson<T>(raw: string): { ok: true; value: T } | { ok: false; error: string } {
	try {
		return { ok: true, value: JSON.parse(raw) as T };
	} catch (e) {
		return { ok: false, error: (e as Error).message };
	}
}

export async function checkSignal(raw: string, cwd: string, io: SignalIo = {}): Promise<Check> {
	const signal = raw.trim();
	let sig: Signal;
	try {
		sig = parseSignal(signal);
	} catch (e) {
		return { signal, ok: false, detail: (e as Error).message };
	}
	try {
		if (sig.kind === "command") {
			const r = await runWithReceipt({
				command: sig.argv ? JSON.stringify(sig.argv) : sig.command!,
				...(sig.argv ? { argv: sig.argv } : {}),
				cwd,
				...(sig.stdout ? { whole: true } : {}),
				...(io.receiptsDir ? { dir: io.receiptsDir } : {}),
			});
			const out = `${r.stdout}\n${r.stderr}`;
			if (r.exitCode !== 0) return { signal, ok: false, detail: `exit ${r.exitCode}: ${short(out.slice(-600)) || "no output"}` };
			// The pattern reads both streams: test runners (bun test) print their summary ("0 fail") on stderr. A stream is never tried alone, or
			// "^$" would pass on the silent one. With nothing on stderr, trailing newlines are dropped so "^1$" on `grep -c` means what it does in a shell.
			const bare = r.stderr ? out : r.stdout.replace(/\n+$/, "");
			if (sig.stdout && !sig.stdout.test(out) && !sig.stdout.test(bare)) {
				const cut = r.cut ? ` (output was cut to ${r.cut.keptBytes} bytes of ${r.cut.totalBytes}: the start and the end are kept)` : "";
				return { signal, ok: false, detail: `exit 0 but output does not match ${sig.stdout}${cut}: ${short(out.slice(-300)) || "(empty)"}` };
			}
			return { signal, ok: true, detail: `exit 0${r.reused ? " (receipt reused)" : ""}` };
		}
		if (sig.kind === "file") {
			const p = sig.path === "~" ? homedir() : sig.path.startsWith("~/") ? join(homedir(), sig.path.slice(2)) : sig.path;
			const path = isAbsolute(p) ? p : join(cwd, p);
			if (!existsSync(path)) return { signal, ok: false, detail: `missing: ${path}` };
			if (sig.sha256) {
				const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
				if (actual !== sig.sha256) return { signal, ok: false, detail: `sha256 ${actual.slice(0, 12)} != ${sig.sha256.slice(0, 12)}` };
			}
			if (sig.json) {
				const parsed = safeJson<unknown>(readFileSync(path, "utf8"));
				if (!parsed.ok) return { signal, ok: false, detail: `invalid JSON: ${parsed.error}` };
				const hit = readJsonPath(parsed.value, sig.json.path);
				if (!hit.found) return { signal, ok: false, detail: `json path .${sig.json.path.join(".")} missing` };
				if (JSON.stringify(hit.value) !== JSON.stringify(sig.json.expected)) {
					return { signal, ok: false, detail: `json .${sig.json.path.join(".")}=${JSON.stringify(hit.value)} != ${JSON.stringify(sig.json.expected)}` };
				}
			}
			return { signal, ok: true, detail: sig.sha256 || sig.json ? "matched" : "present" };
		}
		if (sig.kind === "url") {
			const res = await (io.fetch ?? ((u: string) => fetch(u, { signal: AbortSignal.timeout(20_000) })))(sig.url);
			if (res.status !== sig.status) return { signal, ok: false, detail: `status ${res.status}, want ${sig.status}` };
			if (sig.body && !sig.body.test(await res.text())) return { signal, ok: false, detail: `status ${res.status} but body does not match ${sig.body}` };
			return { signal, ok: true, detail: `status ${res.status}` };
		}
		if (sig.kind === "published") {
			const url = `https://registry.npmjs.org/${encodeURIComponent(sig.pkg)}/${encodeURIComponent(sig.version)}`;
			const res = await (io.fetch ?? ((u: string) => fetch(u, { signal: AbortSignal.timeout(20_000) })))(url);
			if (res.status !== 200) return { signal, ok: false, detail: `registry status ${res.status}` };
			const parsed = safeJson<{ version?: string }>(await res.text());
			if (!parsed.ok) return { signal, ok: false, detail: `invalid registry JSON: ${parsed.error}` };
			return parsed.value?.version === sig.version
				? { signal, ok: true, detail: `published ${sig.pkg}@${sig.version}` }
				: { signal, ok: false, detail: `registry version ${String(parsed.value?.version ?? "none")} != ${sig.version}` };
		}
		if (sig.kind === "closed") {
			const r = await (io.gh ?? ghRun)(["issue", "view", sig.n, "--repo", sig.repo, "--json", "state,stateReason"]);
			if (r.code !== 0) return { signal, ok: false, detail: short(r.err) || `gh exit ${r.code}` };
			const parsed = safeJson<{ state?: string; stateReason?: string | null }>(r.out);
			if (!parsed.ok) return { signal, ok: false, detail: `invalid gh JSON: ${parsed.error}` };
			const state = parsed.value?.state ?? "";
			return { signal, ok: state === "CLOSED", detail: state ? `${state}${parsed.value?.stateReason ? ` (${parsed.value.stateReason})` : ""}` : "no state" };
		}
		const r = await (io.gh ?? ghRun)(["pr", "view", sig.n, "--repo", sig.repo, "--json", "state,mergeCommit"]);
		if (r.code !== 0) return { signal, ok: false, detail: short(r.err) || `gh exit ${r.code}` };
		const parsed = safeJson<{ state?: string; mergeCommit?: { oid?: string } | null }>(r.out);
		if (!parsed.ok) return { signal, ok: false, detail: `invalid gh JSON: ${parsed.error}` };
		const j = parsed.value ?? {};
		const sha = j.mergeCommit?.oid ?? "";
		return { signal, ok: j.state === "MERGED" && Boolean(sha), detail: j.state ? `${j.state} ${sha.slice(0, 10)}`.trim() : "no state" };
	} catch (e) {
		return { signal, ok: false, detail: `check failed: ${short(String(e))}` };
	}
}

export function checkDone(checks: string[], cwd: string, io: SignalIo = {}): Promise<Check[]> {
	return Promise.all(checks.map(c => checkSignal(c, cwd, io)));
}
