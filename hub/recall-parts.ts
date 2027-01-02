// Pieces of the orchestrator's recall prompt (the first message of a session, and the re-read after a compaction: the
// runtime drops every entry before a compaction's first kept one, the first message included).
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { readLedgerForFile } from "./pending-db.ts";

export const STATE_CAP = 2500;
export const OWNER_CAP = 3000;
export const OWNER_CORE_CAP = 1500;
export const EXTRA_MEMORY_SMALL_BYTES = 2048;
export const EXTRA_MEMORY_CAP = 1500;
export const LEDGER_CAP = 3000;
const LEDGER_WORDS = 300;
const OLD_MS = 14 * 86_400_000;

type OpenTask = { id?: unknown; what?: unknown; next?: unknown; lane?: unknown; since?: unknown; started?: unknown };

/** One open owner request in a session's ledger file (hub/open-ledger.ts writes it, the recall prompts read it). `lost`: it left the queue's tracking (deferred over 3 h) without an answer. */
export type LedgerEntry = { id: string; target: string; at: number; text: string; state: "queued" | "deferred"; workers?: string[]; interim?: number; lost?: true };

/** Where a session keeps its ledger: beside its pending.json (the main session's folder is the data folder). */
export const ledgerIn = (dir: string): string => join(dir, "pending-ledger.json");

export function loadLedger(file: string | undefined): LedgerEntry[] {
	if (!file) return [];
	const fromDb = readLedgerForFile(file);
	if (fromDb !== undefined) return fromDb;
	try {
		const list: unknown = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
		return Array.isArray(list) ? list.filter((e): e is LedgerEntry => !!e && typeof e.id === "string" && typeof e.at === "number") : [];
	} catch {
		return [];
	}
}

const clock = (at: number, tz: string, withDate: boolean): string => {
	const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at).map(x => [x.type, x.value]));
	return `${withDate ? `${p.month}-${p.day} ` : ""}${p.hour}:${p.minute}`;
};

/**
 * The open owner requests as one block, newest first, under `max` characters: id, time in the owner's zone, state and the owner's words
 * (cut at 300 characters; the whole message is in inbox.jsonl under its id). What does not fit, and every request older than 14 days,
 * is named by id in the last line, with the count and the file. Empty when nothing is open.
 */
export function renderOpenRequests(entries: LedgerEntry[], file: string, tz: string, now = Date.now(), max = LEDGER_CAP): string {
	if (!entries.length) return "";
	const head = `Open owner requests (kept by the gateway, newest first, times in ${tz}; the owner's words are cut at ${LEDGER_WORDS} characters, the whole message is in inbox.jsonl under its id). A request stays listed until its answer goes out with its id as reply_to:`;
	const line = (e: LedgerEntry) => {
		const words = e.text.replace(/\s+/g, " ").trim();
		const how = e.state === "queued" ? "queued or being answered" : e.lost ? "deferred; the queue no longer tracks it (over 3 h), still unanswered" : `deferred${e.workers?.length ? `, waiting on ${e.workers.join(", ")}` : ", no worker listed"}`;
		return `- ${e.id} · ${e.target} · ${clock(e.at, tz, true)} · ${how}${e.interim ? `; interim answer given at ${clock(e.interim, tz, false)}` : ""} · "${words.slice(0, LEDGER_WORDS)}${words.length > LEDGER_WORDS ? "…" : ""}"`;
	};
	const sorted = entries.toSorted((x, y) => y.at - x.at);
	const tailOf = (ids: string[]) => (ids.length ? `\n[... ${ids.length} more open, by id: ${ids.join(", ")}; read ${file}; the owner's message is in inbox.jsonl]` : "");
	const shown: LedgerEntry[] = [];
	const fits = (e: LedgerEntry) => {
		const rest = sorted.filter(x => x !== e && !shown.includes(x)).map(x => x.id);
		return `${head}\n${[...shown, e].map(line).join("\n")}${tailOf(rest)}`.length <= max;
	};
	// Newest first until the budget is reached; the rest, and every request older than 14 days, are named by id in the closing line.
	for (const e of sorted) {
		if (now - e.at > OLD_MS || !fits(e)) break;
		shown.push(e);
	}
	return `${head}\n${shown.map(line).join("\n")}${tailOf(sorted.filter(x => !shown.includes(x)).map(x => x.id))}`;
}

const dayOf = (t: OpenTask): number => Date.parse(String(t.since ?? t.started ?? "").match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "");

// state.json as a compact listing: one line per open task, the other top-level keys by name only, cut at a line
// boundary under `max` characters with a marker that names the file. Newest first (state.json appends new tasks at the end),
// so a cut drops the oldest. Not a JSON object: the old raw slice.
export function renderState(raw: string, path: string, max = STATE_CAP, now = Date.now()): string {
	let state: unknown;
	try {
		state = JSON.parse(raw);
	} catch {
		return raw.slice(0, 4000);
	}
	if (!state || typeof state !== "object" || Array.isArray(state)) return raw.slice(0, 4000);
	const { open_tasks: tasks, ...rest } = state as Record<string, unknown>;
	const lines: string[] = [];
	if (Array.isArray(tasks)) {
		lines.push("open_tasks:");
		for (const t of (tasks as OpenTask[]).toReversed()) {
			const task = t && typeof t === "object" ? t : {};
			const text = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));
			lines.push(`- ${text(task.id)}: ${text(task.what)}${task.next ? ` (next: ${text(task.next)})` : ""}${task.lane ? ` [lane: ${text(task.lane)}]` : ""}`);
		}
	}
	const others = Object.keys(rest);
	if (others.length) lines.push(`other keys: ${others.join(", ")}`);
	const text = lines.join("\n");
	if (text.length <= max) return text;
	// The marker says how many tasks the cut left out and how many of all are older than 14 days, so the model closes them.
	const all = Array.isArray(tasks) ? (tasks as OpenTask[]) : [];
	const old = all.filter(t => t && typeof t === "object" && now - dayOf(t) > OLD_MS).length;
	const markerFor = (n: number) => `[... cut at ${max} characters: ${n} of ${all.length} tasks shown, ${all.length - n} cut, ${old} older than 14 days; close the finished ones in ${path}]`;
	const room = max - markerFor(all.length).length - 1;
	const cut = text.slice(0, Math.max(0, room));
	const end = cut.lastIndexOf("\n");
	const kept = end >= 0 ? cut.slice(0, end) : "";
	return `${kept}\n${markerFor(kept.split("\n").filter(l => l.startsWith("- ")).length)}`;
}

const CORE_HEADING = /^##\s*(?:핵심\s*불변\s*규칙|핵심\s*규칙|core(?:\s+invariants?)?)(?=$|\s|[:(])/i;
const RECENT_HEADING = /^##\s*(?:최근\s*동향|최근\s*맥락|recent(?:\s+updates?)?)(?=$|\s|[:(])/i;

export function splitOwnerTiers(text: string): { structured: boolean; core: string[]; recent: string[]; total: number } {
	const lines = text.replace(/\r\n?/g, "\n").split("\n").filter(line => line.trim());
	const coreIdx = lines.findIndex(l => CORE_HEADING.test(l.trim()));
	const recentIdx = lines.findIndex(l => RECENT_HEADING.test(l.trim()));
	if (recentIdx >= 0) {
		const coreStart = coreIdx >= 0 && coreIdx < recentIdx ? coreIdx + 1 : 0;
		const core = lines.slice(coreStart, recentIdx).filter(l => !/^#\s/.test(l.trim()));
		const recent = lines.slice(recentIdx + 1);
		return { structured: coreIdx >= 0 && coreIdx < recentIdx, core, recent, total: lines.length };
	}
	const body = lines.filter(l => !/^#\s/.test(l.trim()));
	return { structured: false, core: body, recent: body, total: lines.length };
}

function takeHead(lines: readonly string[], budget: number): string[] {
	const out: string[] = [];
	let used = 0;
	for (const line of lines) {
		const add = line.length + (out.length ? 1 : 0);
		if (used + add > budget) break;
		out.push(line);
		used += add;
	}
	return out;
}

function takeTail(lines: readonly string[], budget: number): string[] {
	const picked: string[] = [];
	let used = 0;
	for (const line of lines.toReversed()) {
		const add = line.length + (picked.length ? 1 : 0);
		if (used + add > budget) break;
		picked.push(line);
		used += add;
	}
	return picked;
}

export function newestLines(text: string, path: string, max = OWNER_CAP): string {
	if (text.length <= max) return text;
	const { core, recent, total } = splitOwnerTiers(text);
	const markerReserve = path.length + 80;
	const room = Math.max(0, max - markerReserve);
	const coreHeader = "## 핵심 불변 규칙";
	const recentHeader = "## 최근 동향";
	const headerCost = coreHeader.length + recentHeader.length + 4;
	const usable = Math.max(0, room - headerCost);
	const coreBudget = Math.min(OWNER_CORE_CAP, Math.floor(usable / 2));
	const coreKept = takeHead(core, coreBudget);
	const coreUsed = coreKept.join("\n").length;
	const recentPool = core === recent ? recent.slice(coreKept.length) : recent;
	const recentBudget = Math.max(0, usable - coreUsed);
	const recentKept = takeTail(recentPool, recentBudget);
	const marker = `[... core ${coreKept.length} + recent ${recentKept.length} of ${total} lines; read ${path} for the rest]`;
	const blocks = [
		...(coreKept.length ? [`${coreHeader}\n${coreKept.join("\n")}`] : []),
		...(recentKept.length ? [`${recentHeader}\n${recentKept.join("\n")}`] : []),
		marker,
	];
	let out = blocks.join("\n\n");
	if (out.length > max) {
		const trimRoom = Math.max(0, max - marker.length - 1);
		out = `${out.slice(0, trimRoom).trimEnd()}\n${marker}`;
	}
	return out;
}

const SKIP_MEMORY = new Set(["owner.md", "boundaries.md", "observations.md"]);
const BACKUP_MEMORY = /(?:^|\.)(?:bak|backup|old|tmp|orig|swp|corrupt)(?:[.-]|$)|~\.md$|\.20\d{2}-\d{2}-\d{2}\.md$/i;
const formatSize = (bytes: number): string => (bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`);

const isFsNoise = (e: unknown): boolean => typeof e === "object" && e !== null && ["ENOENT", "EACCES", "ENOTDIR"].includes(String((e as { code?: unknown }).code ?? ""));

export function renderExtraMemory(memoryDir: string, opts: { maxChars?: number; smallBytes?: number; indexOnly?: boolean } = {}): string {
	const maxChars = opts.maxChars ?? EXTRA_MEMORY_CAP;
	const smallBytes = opts.indexOnly ? 0 : (opts.smallBytes ?? EXTRA_MEMORY_SMALL_BYTES);
	if (!memoryDir || !existsSync(memoryDir)) return "";
	let names: string[];
	try {
		names = readdirSync(memoryDir).filter(n => n.endsWith(".md") && !SKIP_MEMORY.has(n.toLowerCase()) && !BACKUP_MEMORY.test(n)).sort();
	} catch (e) {
		if (isFsNoise(e)) return "";
		throw e;
	}
	if (!names.length) return "";
	const entries: { name: string; bytes: number; summary: string; content?: string }[] = [];
	for (const name of names) {
		const full = join(memoryDir, name);
		try {
			const st = statSync(full);
			if (!st.isFile() || st.size === 0) continue;
			const raw = readFileSync(full, "utf8").replace(/\r\n?/g, "\n").trim();
			if (!raw) continue;
			const first = (raw.split("\n").find(l => l.trim()) ?? "").replace(/^#+\s*/, "").replace(/\s+/g, " ").trim().slice(0, 80);
			entries.push({ name, bytes: st.size, summary: first || "(empty)", ...(st.size <= smallBytes ? { content: raw } : {}) });
		} catch (e) {
			if (isFsNoise(e)) continue;
			throw e;
		}
	}
	if (!entries.length) return "";
	const header = "Additional memory files (memory/*.md):";
	const indexLines: string[] = [header];
	let used = header.length;
	let omitted = 0;
	for (const e of entries) {
		const line = `- ${e.name} (${formatSize(e.bytes)}): ${e.summary}${e.content ? "" : ` (read memory/${e.name})`}`;
		if (used + line.length + 1 > maxChars - 32) {
			omitted++;
			continue;
		}
		indexLines.push(line);
		used += line.length + 1;
	}
	if (omitted) {
		const tail = `(+${omitted} more in memory/)`;
		if (used + tail.length + 1 <= maxChars) {
			indexLines.push(tail);
			used += tail.length + 1;
		}
	}
	const sections: string[] = [indexLines.join("\n")];
	for (const e of entries) {
		if (!e.content) continue;
		const head = `[memory/${e.name}]\n`;
		const remaining = maxChars - used - 2;
		const marker = `\n[... read memory/${e.name}]`;
		if (remaining <= head.length + marker.length + 12) break;
		const bodyRoom = remaining - head.length;
		const body = e.content.length <= bodyRoom ? e.content : `${e.content.slice(0, Math.max(0, bodyRoom - marker.length)).trimEnd()}${marker}`;
		const block = `${head}${body}`;
		sections.push(block);
		used += block.length + 2;
	}
	return sections.join("\n\n").slice(0, maxChars);
}

// MODE.md without one `## ` section: from the heading that starts with `heading` to the next `## ` heading (or the end).
export function dropSection(mode: string, heading: string): string {
	const lines = mode.split("\n");
	const from = lines.findIndex(l => l.startsWith(heading));
	if (from < 0) return mode;
	let to = lines.findIndex((l, i) => i > from && l.startsWith("## "));
	if (to < 0) to = lines.length;
	return [...lines.slice(0, from), ...lines.slice(to)].join("\n");
}

export const sessionRules = (rules: string): string => dropSection(rules, "## Blocked commands").trim();

export const boundaryEntries = (text: string): string => (/^- /m.test(text) ? text.trim() : "");

// MODE.md cut to the text before its first `## ` heading and the sections whose heading starts with one of `headings`.
export function keepSections(mode: string, headings: readonly string[]): string {
	const lines = mode.split("\n");
	let keep = true;
	return lines.filter(l => (l.startsWith("## ") ? (keep = headings.some(h => l.startsWith(h))) : keep)).join("\n");
}

// channel-setups.json as one line per channel, the shape of workchannels.ts setupsSummary (that module needs the gateway's config):
// the raw JSON with timestamps and ids took 2.8K of the re-read after a compaction; a purpose is cut at PURPOSE_MAX (dotz_channel list has it whole).
// Not a list: the old raw slice.
const PURPOSE_MAX = 120;
const cut = (s: unknown): string => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > PURPOSE_MAX ? `${t.slice(0, PURPOSE_MAX)}…` : t; };
export function renderSetups(raw: string, max = 3000, channelFilter?: string): string {
	let list: unknown;
	try {
		list = JSON.parse(raw);
	} catch {
		return raw.slice(0, max);
	}
	if (!Array.isArray(list)) return raw.slice(0, max);
	const want = channelFilter?.replace(/^ch:/, "");
	const text = list
		.filter(s => s && typeof s === "object" && (!want || String((s as { channel?: unknown }).channel ?? "") === want))
		.map(s => {
			const logins = Array.isArray(s.logins) ? s.logins : [];
			const monitors = Array.isArray(s.monitors) ? s.monitors : [];
			const parts = [
				`- #${s.name} (ch:${s.channel}): ${cut(s.purpose)}`,
				...(s.standing ? [`standing: ${cut(s.standing)} (${s.scope ?? "no limit set"}${s.expires ? `, until ${s.expires}` : ""})`] : []),
				...(logins.length ? [`logins: ${logins.join(", ")}`] : []),
				...(monitors.length ? [`monitors: ${monitors.length}`] : []),
			];
			return parts.join(" | ");
		})
		.join("\n");
	return text.length > max ? `${text.slice(0, max)}\n[... cut at ${max} characters; dotz_channel list]` : text;
}

/** The ledger block of a session's recall prompt: "" when the file holds nothing open. `skip`: ids left out (the ones the session still owes a turn). */
export const openRequestsBlock = (file: string, tz: string, now = Date.now(), skip?: Set<string>): string => renderOpenRequests(loadLedger(file).filter(e => !skip?.has(e.id)), file, tz, now);

export const URGENT_LEDGER_CAP = 400;
export const CORRECTIONS_CAP = 400;
const CORRECTIONS_TAIL_BYTES = 32_768;

function ymdOf(ms: number, plusDays = 0, tz?: string): string {
	const t = ms + plusDays * 86_400_000;
	if (tz) return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
	const d = new Date(t);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function clipLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, Math.max(1, max - 1))}…` : flat;
}

const ledgerStatCache = new Map<string, { sig: string; items: unknown[] }>();
const corrTailCache = new Map<string, { sig: string; tail: string }>();

function fileSig(file: string): string | undefined {
	try {
		const st = statSync(file, { bigint: true });
		return st.isFile() ? `${st.ino}|${st.mtimeNs}|${st.size}` : undefined;
	} catch {
		return undefined;
	}
}

export function renderUrgentLedger(dataDir: string, now = Date.now(), max = URGENT_LEDGER_CAP, opts: { project?: string; tz?: string } = {}): string {
	const file = join(dataDir, "ledger.json");
	if (!dataDir) return "";
	const sig = fileSig(file);
	if (!sig) {
		ledgerStatCache.delete(file);
		return "";
	}
	let raw: unknown;
	const hit = ledgerStatCache.get(file);
	if (hit && hit.sig === sig) {
		raw = hit.items;
	} else {
		try {
			raw = JSON.parse(readFileSync(file, "utf8"));
		} catch (e) {
			ledgerStatCache.delete(file);
			if (e instanceof SyntaxError || isFsNoise(e)) return "";
			throw e;
		}
		if (!Array.isArray(raw)) return "";
		if (ledgerStatCache.size >= 16) ledgerStatCache.clear();
		ledgerStatCache.set(file, { sig, items: raw });
	}
	if (!Array.isArray(raw)) return "";
	const today = ymdOf(now, 0, opts.tz);
	const cutoff = ymdOf(now, 3, opts.tz);
	const want = opts.project?.trim().toLowerCase();
	type RawItem = { what?: unknown; due?: unknown; next?: unknown; state?: unknown; source?: { project?: unknown } };
	const urgent = (raw as RawItem[])
		.filter(x => x && x.state === "open" && typeof x.what === "string" && x.what.trim() && typeof x.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x.due) && x.due <= cutoff)
		.sort((a, b) => {
			if (want) {
				const am = String(a.source?.project ?? "").toLowerCase() === want ? 0 : 1;
				const bm = String(b.source?.project ?? "").toLowerCase() === want ? 0 : 1;
				if (am !== bm) return am - bm;
			}
			return String(a.due).localeCompare(String(b.due));
		});
	if (!urgent.length) return "";
	const header = "Urgent ledger (overdue / due <=3d):";
	const lines: string[] = [header];
	let used = header.length;
	for (const it of urgent) {
		const due = String(it.due);
		const tag = due < today ? `OVERDUE ${due}` : due;
		const next = typeof it.next === "string" && it.next.trim() ? ` (${clipLine(it.next, 48)})` : "";
		const line = `- [${tag}] ${clipLine(String(it.what), 80)}${next}`;
		if (used + line.length + 1 > max) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.length > 1 ? lines.join("\n") : "";
}

function readTail(file: string, maxBytes: number): string {
	const st = statSync(file);
	if (!st.isFile() || st.size === 0) return "";
	const start = Math.max(0, st.size - maxBytes);
	const buf = Buffer.alloc(st.size - start);
	const fd = openSync(file, "r");
	try {
		readSync(fd, buf, 0, buf.length, start);
	} finally {
		closeSync(fd);
	}
	const text = buf.toString("utf8");
	return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
}

export function renderRecentCorrections(dataDir: string, now = Date.now(), max = CORRECTIONS_CAP, opts: { convKey?: string; tz?: string; limit?: number } = {}): string {
	const file = join(dataDir, "corrections.jsonl");
	if (!dataDir) return "";
	const sig = fileSig(file);
	if (!sig) {
		corrTailCache.delete(file);
		return "";
	}
	let tail = "";
	const hit = corrTailCache.get(file);
	if (hit && hit.sig === sig) {
		tail = hit.tail;
	} else {
		try {
			tail = readTail(file, CORRECTIONS_TAIL_BYTES);
		} catch (e) {
			corrTailCache.delete(file);
			if (isFsNoise(e)) return "";
			throw e;
		}
		if (corrTailCache.size >= 16) corrTailCache.clear();
		corrTailCache.set(file, { sig, tail });
	}
	if (!tail.trim()) return "";
	const today = ymdOf(now, 0, opts.tz);
	const limit = opts.limit ?? 3;
	type Entry = { ts: string; topic: string; conv: string; text: string };
	const parsed: Entry[] = [];
	for (const rawLine of tail.split("\n")) {
		const line = rawLine.trim();
		if (!line) continue;
		try {
			const o = JSON.parse(line) as Partial<Entry>;
			if (typeof o.ts !== "string" || typeof o.text !== "string" || !o.text.trim()) continue;
			const ms = Date.parse(o.ts);
			if (!Number.isFinite(ms) || ymdOf(ms, 0, opts.tz) !== today) continue;
			parsed.push({ ts: o.ts, topic: typeof o.topic === "string" ? o.topic : "other", conv: typeof o.conv === "string" ? o.conv : "", text: o.text });
		} catch (e) {
			if (e instanceof SyntaxError) continue;
			throw e;
		}
	}
	if (!parsed.length) return "";
	const ordered = opts.convKey
		? [...parsed.filter(e => e.conv !== opts.convKey), ...parsed.filter(e => e.conv === opts.convKey)]
		: parsed;
	const seen = new Set<string>();
	const picked: Entry[] = [];
	for (const e of ordered.toReversed()) {
		const norm = e.text.replace(/\s+/g, " ").trim().toLowerCase();
		if (seen.has(norm)) continue;
		seen.add(norm);
		picked.push(e);
		if (picked.length >= limit) break;
	}
	picked.reverse();
	const header = "Today's corrections (do not repeat):";
	const lines: string[] = [header];
	let used = header.length;
	for (const e of picked) {
		const line = `- [${e.topic}] ${clipLine(e.text, 100)}`;
		if (used + line.length + 1 > max) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.length > 1 ? lines.join("\n") : "";
}

interface OpenMissionItem {
	readonly key: string;
	readonly label: string;
	readonly what: string;
	readonly next?: string;
	readonly due?: string;
	readonly whatTokens: ReadonlySet<string>;
	readonly allTokens: ReadonlySet<string>;
	readonly exactEmails: ReadonlySet<string>;
	readonly orgDomains: ReadonlySet<string>;
}

const MISSION_EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const PUBLIC_EMAIL_DOMAINS = new Set([
	"gmail.com", "googlemail.com", "naver.com", "daum.net", "hanmail.net", "kakao.com",
	"outlook.com", "hotmail.com", "live.com", "icloud.com", "me.com", "yahoo.com", "proton.me", "protonmail.com",
]);
const MISSION_GENERIC_TOKENS = new Set([
	"문의", "답장", "회신", "대기", "확인", "진행", "예약", "견적", "일정", "메일", "이메일", "연락",
	"요청", "안내", "처리", "검토", "비교", "정리", "준비", "완료", "업데이트", "스페이스", "초안", "발송", "최종", "대조",
	"예산", "계약", "계획", "조사", "할일", "작업", "메시지",
	"reply", "inquiry", "quote", "booking", "reservation", "pending", "waiting", "follow", "followup",
	"update", "check", "confirm", "email", "mail", "draft", "send", "next", "com", "net", "org", "kr",
	"plan", "compare", "budget", "schedule", "contract", "summary", "request", "message", "space", "research", "todo", "task", "work",
	"gmail", "naver", "daum", "kakao", "outlook", "hotmail", "icloud", "yahoo", "info", "support", "noreply", "reservations", "sales",
]);

function extractEmailsAndOrgDomains(text: string): { emails: Set<string>; orgDomains: Set<string> } {
	const emails = new Set<string>();
	const orgDomains = new Set<string>();
	for (const m of text.toLowerCase().matchAll(MISSION_EMAIL_RE)) {
		const email = m[0];
		emails.add(email);
		const domain = email.split("@")[1];
		if (domain && !PUBLIC_EMAIL_DOMAINS.has(domain)) orgDomains.add(domain);
	}
	return { emails, orgDomains };
}

function specificMissionTokens(text: string, tokenizeText: (s: string) => string[]): Set<string> {
	const stripped = text.replace(MISSION_EMAIL_RE, " ");
	const out = new Set<string>();
	for (const t of tokenizeText(stripped)) {
		if (t.length < 2 || MISSION_GENERIC_TOKENS.has(t)) continue;
		out.add(t);
	}
	return out;
}

const openMissionCache = new Map<string, { sig: string; items: OpenMissionItem[] }>();

function loadOpenMissionItems(dataDir: string, tokenizeText: (s: string) => string[]): OpenMissionItem[] {
	const ledgerFile = join(dataDir, "ledger.json");
	const stateFile = join(dataDir, "state.json");
	const sig = `${fileSig(ledgerFile) ?? "0"}|${fileSig(stateFile) ?? "0"}`;
	const hit = openMissionCache.get(dataDir);
	if (hit && hit.sig === sig) return hit.items;
	const items: OpenMissionItem[] = [];
	if (existsSync(ledgerFile)) {
		try {
			const raw: unknown = JSON.parse(readFileSync(ledgerFile, "utf8"));
			if (Array.isArray(raw)) {
				for (const x of raw) {
					if (!x || typeof x !== "object" || !("state" in x) || x.state !== "open" || !("what" in x) || typeof x.what !== "string" || !x.what.trim()) continue;
					const id = "id" in x && typeof x.id === "string" && x.id.trim() ? x.id.trim() : "open";
					const what = x.what.trim();
					const next = "next" in x && typeof x.next === "string" && x.next.trim() ? x.next.trim() : undefined;
					const due = "due" in x && typeof x.due === "string" && x.due.trim() ? x.due.trim() : undefined;
					const ref = "source" in x && x.source && typeof x.source === "object" && "ref" in x.source && typeof x.source.ref === "string" ? x.source.ref.trim() : "";
					const { emails, orgDomains } = extractEmailsAndOrgDomains(`${ref} ${what} ${next ?? ""}`);
					const whatTokens = specificMissionTokens(what, tokenizeText);
					const allTokens = specificMissionTokens(`${what} ${next ?? ""}`, tokenizeText);
					items.push({ key: `ledger:${id}`, label: `[ledger:${id}]`, what, next, due, whatTokens, allTokens, exactEmails: emails, orgDomains });
				}
			}
		} catch (err) {
			void err;
		}
	}
	if (existsSync(stateFile)) {
		try {
			const raw: unknown = JSON.parse(readFileSync(stateFile, "utf8"));
			const tasks = raw && typeof raw === "object" && "open_tasks" in raw && Array.isArray(raw.open_tasks) ? raw.open_tasks : [];
			for (const t of tasks) {
				if (!t || typeof t !== "object" || !("what" in t) || typeof t.what !== "string") continue;
				const what = t.what.trim();
				if (!what) continue;
				const id = "id" in t && typeof t.id === "string" && t.id.trim() ? t.id.trim() : "task";
				const next = "next" in t && typeof t.next === "string" && t.next.trim() ? t.next.trim() : undefined;
				const { emails, orgDomains } = extractEmailsAndOrgDomains(`${what} ${next ?? ""}`);
				const whatTokens = specificMissionTokens(`${id.replace(/[-_]/g, " ")} ${what}`, tokenizeText);
				const allTokens = specificMissionTokens(`${id.replace(/[-_]/g, " ")} ${what} ${next ?? ""}`, tokenizeText);
				items.push({ key: `task:${id}`, label: `[task:${id}]`, what, next, due: undefined, whatTokens, allTokens, exactEmails: emails, orgDomains });
			}
		} catch (err) {
			void err;
		}
	}
	if (openMissionCache.size >= 32) openMissionCache.clear();
	openMissionCache.set(dataDir, { sig, items });
	return items;
}

const MISSION_ANAPHORA_RE =
	/(?:(?:^|[\s,(])그\s*(?:견적|호텔|숙소|업체|후보|옵션|비교표|일정|메일|답장|회신|예약|건|미션|작업|거|곳)|저번|아까|방금|답장\s*왔|회신\s*왔|진행\s*상황|어떻게\s*됐|이어서|다시\s*(?:계산|비교|확인|정리|검토)|비교표\s*(?:갱신|업데이트|수정)|\b(?:that\s+(?:quote|hotel|vendor|plan|space|mission|reply)|follow[- ]?up|any\s+reply|recalculate)\b)/i;

/** Topic-matches open ledger items and state.json open_tasks by specific topic tokens, exact sender address, or unique org domain, with an owner-only anaphoric follow-up fallback. */
export function matchOpenMissions(
	queryTokens: readonly string[],
	dataDir: string,
	maxChars: number,
	tokenizeText: (s: string) => string[],
	sent?: Set<string>,
	queryText = "",
	allowAnaphora = false,
): string {
	if ((!queryTokens.length && !queryText.trim()) || maxChars < 50) return "";
	const missions = loadOpenMissionItems(dataDir, tokenizeText);
	if (!missions.length) return "";
	const qContact = queryText ? extractEmailsAndOrgDomains(queryText) : { emails: new Set<string>(), orgDomains: new Set<string>() };
	const specificQuery = queryTokens.filter(t => !MISSION_GENERIC_TOKENS.has(t));
	const scored: { m: OpenMissionItem; score: number }[] = [];
	for (const m of missions) {
		if (sent?.has(m.key)) continue;
		let score = 0;
		let strongMatch = false;
		for (const e of qContact.emails) {
			if (m.exactEmails.has(e)) {
				score += 5;
				strongMatch = true;
			}
		}
		for (const d of qContact.orgDomains) {
			if (m.orgDomains.has(d)) {
				score += 3;
				strongMatch = true;
			}
		}
		for (const t of specificQuery) {
			if (m.whatTokens.has(t)) {
				score += t.length >= 3 ? 2 : 1.5;
				if (t.length >= 3) strongMatch = true;
			} else if (m.allTokens.has(t)) {
				score += 1;
			}
		}
		if (score >= 2 || strongMatch) scored.push({ m, score });
	}
	if (!scored.length && allowAnaphora && queryText && MISSION_ANAPHORA_RE.test(queryText)) {
		const rawTokens = queryTokens.filter(t => t.length >= 2);
		for (const m of missions) {
			if (sent?.has(m.key)) continue;
			const hay = `${m.what} ${m.next ?? ""}`.toLowerCase();
			let boost = 0;
			for (const t of rawTokens) if (hay.includes(t)) boost += 1;
			scored.push({ m, score: (m.due ? 0.5 : 0.2) + boost });
		}
	}
	if (!scored.length) return "";
	scored.sort((a, b) => b.score - a.score);
	const lines = ["Open missions:"];
	let used = lines[0]!.length;
	for (const { m } of scored.slice(0, 2)) {
		const duePart = m.due ? ` (due ${m.due})` : "";
		const nextPart = m.next ? ` — next: ${clipLine(m.next, 75)}` : "";
		const line = `- ${m.label} ${clipLine(m.what, 55)}${duePart}${nextPart}`;
		if (used + line.length + 1 > maxChars) break;
		lines.push(line);
		used += line.length + 1;
		sent?.add(m.key);
	}
	return lines.length > 1 ? lines.join("\n") : "";
}
