import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { isSensitivePreferenceText, recordNaturalPreference, upsertPreference, type PreferenceItem } from "./preference-graph.ts";
import { getSpaceState, loadSpaces } from "./spaces.ts";
import {
	convergeSignalDetailed, type ConvergeContextMessage, type ConvergeHit, type ConvergeModelCaller, type ConvergeRunResult, type ConvergeSignal,
} from "./spaces-converge.ts";

export type StagedOwnerTurn = {
	key: string; target: string; from: string; text: string; at: string; startedAtMs: number;
	contextMessages: ConvergeContextMessage[];
};
export type MailAttachmentLike = { name: string; file: string; inline?: boolean; size?: number };
export type AmbientLedgerReader = () => readonly { id: string; what: string; due?: string; next?: string; state: string }[];
export type AmbientLedgerAdder = (input: {
	what: string; source: { kind: "conversation" | "mail"; ref?: string }; due?: string; next?: string;
}) => { id: string; what: string; due?: string };
export type AmbientConversationOptions = {
	dataDir: string; signal: ConvergeSignal; broadcast?: (ev: unknown) => void;
	onAlert?: (text: string, hit: ConvergeHit) => void;
	onLedgerAdded?: (item: { id: string; what: string; due?: string }) => void;
	callModel?: ConvergeModelCaller; semanticTimeoutMs?: number;
	ledgerItems?: AmbientLedgerReader; addLedgerItem?: AmbientLedgerAdder;
	agentGuardWindowMs?: number; runRegexPreferences?: boolean;
	attachments?: readonly MailAttachmentLike[];
	pdfRunner?: (filePath: string, timeoutMs: number) => Promise<string>;
	log?: (msg: string) => void; nowMs?: number;
};
export type AmbientProcessResult = {
	hits: ConvergeHit[]; pending: ConvergeRunResult["pending"];
	ledgerAdded: { id: string; what: string; due?: string }[]; preferencesAdded: PreferenceItem[];
};
export type DefaultAmbientLedger = {
	dataDir: string;
	ledgerItems: AmbientLedgerReader;
	addLedgerItem: AmbientLedgerAdder;
	onLedgerAdded?: (item: { id: string; what: string; due?: string }) => void;
};
export type AmbientStats = {
	processed: number;
	autoApplied: number;
	stagedPending: number;
	ledgerAdded: number;
	preferencesAdded: number;
	skippedByAgentGuard: number;
	queueDropped: number;
	active: number;
	queued: number;
};
type QueuedAmbientJob = { key: string; opts: AmbientConversationOptions; resolve: (res: AmbientProcessResult) => void };

const AGENT_TOUCH_MAX = 128, STAGED_TURN_MAX = 32, MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_ATTACHMENT_COUNT = 2, TEXT_READ_BYTES = 64 * 1024, MAX_PDF_STDOUT_BYTES = 256 * 1024, MAX_CONCURRENT = 2, MAX_QUEUED = 12;
const TEXT_EXTS = new Set([".txt", ".md", ".csv", ".tsv", ".json"]);
const DIRECT_SPACE_EDIT_RE = /(?:스페이스|space)\s*(?:만들|생성|수정|업데이트|바꿔|고쳐|지워|삭제|추가해)/i;
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const recentAgentTouches = new Map<string, number>();
const stagedTurns = new Map<string, StagedOwnerTurn>();
let onOwnerTurnEnd: ((convKey: string) => void) | undefined;
let defaultLedger: DefaultAmbientLedger | undefined;
let ambientActive = 0;
const ambientQueue: QueuedAmbientJob[] = [];
const ambientQueuedKeys = new Set<string>();
const ambientStats = {
	processed: 0,
	autoApplied: 0,
	stagedPending: 0,
	ledgerAdded: 0,
	preferencesAdded: 0,
	skippedByAgentGuard: 0,
	queueDropped: 0,
};

export function setDefaultAmbientLedger(sink: DefaultAmbientLedger | undefined): void {
	defaultLedger = sink;
}

export function getAmbientStats(): AmbientStats {
	return {
		...ambientStats,
		active: ambientActive,
		queued: ambientQueue.length,
	};
}

const emptyAmbientResult = (): AmbientProcessResult => ({ hits: [], pending: [], ledgerAdded: [], preferencesAdded: [] });
const prefKey = (category: string, signal: string): string => `${category}::${signal.toLowerCase().replace(/\s+/g, " ").trim()}`;
const normalizePhrase = (text: string): string => text.toLowerCase().replace(/[^a-z0-9가-힣]/g, "");
const phraseTokens = (text: string): string[] => [...new Set(text.toLowerCase().match(/[a-z0-9가-힣]{2,}/g) ?? [])];

function tokenOverlap(a: readonly string[], b: readonly string[]): number {
	if (!a.length || !b.length) return 0;
	const setB = new Set(b);
	let hits = 0;
	for (const tok of a) if (setB.has(tok)) hits++;
	if (!hits) return 0;
	const minLen = Math.min(a.length, b.length);
	const jaccard = hits / (a.length + b.length - hits);
	return minLen >= 2 ? hits / minLen : jaccard;
}

export function noteOrchestratorSpaceTouch(spaceId: string, nowMs = Date.now()): void {
	const id = String(spaceId ?? "").trim();
	if (!id) return;
	recentAgentTouches.delete(id);
	recentAgentTouches.set(id, nowMs);
	while (recentAgentTouches.size > AGENT_TOUCH_MAX) {
		const oldest = recentAgentTouches.keys().next().value;
		if (oldest === undefined) break;
		recentAgentTouches.delete(oldest);
	}
}

export function recentAgentTouchedSpaces(dataDir: string, windowMs = 20_000, nowMs = Date.now()): Set<string> {
	const touched = new Set<string>();
	if (windowMs <= 0) return touched;
	const cutoff = nowMs - windowMs;
	const pruneBefore = nowMs - Math.max(windowMs, 60_000);
	for (const [id, ts] of recentAgentTouches) {
		if (ts >= cutoff) touched.add(id);
		else if (ts < pruneBefore) recentAgentTouches.delete(id);
	}
	if (!dataDir) return touched;
	try {
		for (const space of loadSpaces(dataDir).spaces) {
			const summaryTs = Date.parse(space.stateUpdatedAt || space.updatedAt || "");
			if (!Number.isFinite(summaryTs) || summaryTs < cutoff) continue;
			const state = getSpaceState(dataDir, space.id);
			const by = state?.updatedBy ?? "";
			const stateTs = state?.updatedAt ? Date.parse(state.updatedAt) : summaryTs;
			if ((by === "agent" || by.startsWith("agent")) && Number.isFinite(stateTs) && stateTs >= cutoff) touched.add(space.id);
		}
	} catch (err) {
		void err;
	}
	return touched;
}

export function isDirectSpaceEditRequest(text: string): boolean {
	const trimmed = String(text ?? "").trim();
	return Boolean(trimmed) && (/^\[Space:/i.test(trimmed) || DIRECT_SPACE_EDIT_RE.test(trimmed));
}

export function stageOwnerTurn(convKey: string, turn: StagedOwnerTurn): void {
	const key = String(convKey ?? "").trim();
	if (!key) return;
	const prev = stagedTurns.get(key);
	if (prev) {
		const merged: StagedOwnerTurn = {
			key: turn.key || prev.key,
			target: turn.target || prev.target,
			from: turn.from || prev.from,
			text: prev.text && turn.text ? `${prev.text}\n${turn.text}` : turn.text || prev.text,
			at: turn.at || prev.at,
			startedAtMs: prev.startedAtMs,
			contextMessages: turn.contextMessages.length ? [...turn.contextMessages] : [...prev.contextMessages],
		};
		stagedTurns.delete(key);
		stagedTurns.set(key, merged);
		return;
	}
	while (stagedTurns.size >= STAGED_TURN_MAX) {
		const oldest = stagedTurns.keys().next().value;
		if (oldest === undefined) break;
		stagedTurns.delete(oldest);
	}
	stagedTurns.set(key, { ...turn, contextMessages: [...turn.contextMessages] });
}

export function takeStagedOwnerTurn(convKey: string): StagedOwnerTurn | undefined {
	const key = String(convKey ?? "").trim();
	if (!key) return undefined;
	const item = stagedTurns.get(key);
	if (item) stagedTurns.delete(key);
	return item;
}

export function clearStagedOwnerTurn(convKey: string): void {
	const key = String(convKey ?? "").trim();
	if (key) stagedTurns.delete(key);
}

export function setOwnerTurnEndListener(fn: ((convKey: string) => void) | undefined): void {
	onOwnerTurnEnd = fn;
}

export function notifyOwnerTurnEnded(convKey: string): void {
	if (!convKey || !onOwnerTurnEnd) return;
	try { onOwnerTurnEnd(convKey); } catch (err) { void err; }
}

export function resetAmbientIntakeStateForTest(): void {
	recentAgentTouches.clear();
	stagedTurns.clear();
	defaultLedger = undefined;
	ambientActive = 0;
	ambientQueue.length = 0;
	ambientQueuedKeys.clear();
	ambientStats.processed = 0;
	ambientStats.autoApplied = 0;
	ambientStats.stagedPending = 0;
	ambientStats.ledgerAdded = 0;
	ambientStats.preferencesAdded = 0;
	ambientStats.skippedByAgentGuard = 0;
	ambientStats.queueDropped = 0;
}

function readFilePrefix(filePath: string, maxBytes: number): string {
	const fd = openSync(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(maxBytes);
		const n = readSync(fd, buf, 0, maxBytes, 0);
		return buf.subarray(0, Math.max(0, n)).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

function unescapeIcs(raw: string): string {
	return raw.replace(/\\n/gi, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\").replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
}

function formatIcsDate(raw: string): string {
	const s = raw.trim();
	const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})/.exec(s);
	if (dt) return `${dt[1]}-${dt[2]}-${dt[3]} ${dt[4]}:${dt[5]}`;
	const d = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
	return d ? `${d[1]}-${d[2]}-${d[3]}` : unescapeIcs(s);
}

const ICS_LABELS: readonly [string, string][] = [
	["SUMMARY", "제목"], ["DTSTART", "시작"], ["DTEND", "종료"], ["LOCATION", "장소"], ["STATUS", "상태"], ["DESCRIPTION", "설명"],
];

function formatIcsAttachment(name: string, raw: string): string {
	const fields: Record<string, string> = {};
	for (const line of raw.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
		const m = /^([A-Z-]+)(?:;[^:]*)?:(.*)$/i.exec(line.trim());
		if (!m) continue;
		const key = m[1]!.toUpperCase();
		if (key in fields) continue;
		if (key === "SUMMARY" || key === "DTSTART" || key === "DTEND" || key === "LOCATION" || key === "DESCRIPTION" || key === "STATUS") {
			const val = key === "DTSTART" || key === "DTEND" ? formatIcsDate(m[2] ?? "") : unescapeIcs(m[2] ?? "");
			if (val) fields[key] = key === "DESCRIPTION" ? val.slice(0, 240) : val;
		}
	}
	const parts = ICS_LABELS.flatMap(([k, label]) => (fields[k] ? [`${label}: ${fields[k]}`] : []));
	return parts.length ? `[일정 첨부: ${name}] ${parts.join(" / ")}` : "";
}

async function readCappedStdout(stream: ReadableStream<Uint8Array>, maxBytes: number, onCap: () => void): Promise<{ text: string; truncated: boolean }> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0, truncated = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value?.byteLength) continue;
			const rem = maxBytes - total;
			if (value.byteLength >= rem) {
				chunks.push(value.subarray(0, rem));
				total += rem;
				truncated = true;
				onCap();
				try { await reader.cancel(); } catch (err) { void err; }
				break;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	const buf = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
	return { text: new TextDecoder("utf-8").decode(buf), truncated };
}

async function runDefaultPdfToText(filePath: string, timeoutMs: number): Promise<string> {
	try {
		const proc = Bun.spawn(["pdftotext", "-layout", "-l", "3", filePath, "-"], { stdout: "pipe", stderr: "ignore", timeout: timeoutMs });
		const [code, read] = await Promise.all([
			proc.exited,
			readCappedStdout(proc.stdout as ReadableStream<Uint8Array>, MAX_PDF_STDOUT_BYTES, () => { try { proc.kill(); } catch (err) { void err; } }),
		]);
		return code === 0 || read.truncated ? read.text : "";
	} catch (err) {
		void err;
		return "";
	}
}

export async function extractMailAttachmentText(
	dataDir: string,
	attachments?: readonly MailAttachmentLike[],
	opts?: { maxChars?: number; timeoutMs?: number; pdfRunner?: (filePath: string, timeoutMs: number) => Promise<string> },
): Promise<string> {
	if (!dataDir || !attachments?.length) return "";
	let mailFilesRoot: string;
	try { mailFilesRoot = realpathSync(join(dataDir, "mail-files")); } catch (err) { void err; return ""; }
	const maxChars = Math.max(80, opts?.maxChars ?? 1600);
	const timeoutMs = Math.max(200, opts?.timeoutMs ?? 3000);
	const pdfRunner = opts?.pdfRunner ?? runDefaultPdfToText;
	const snippets: string[] = [];
	let processed = 0;

	for (const att of attachments) {
		if (processed >= MAX_ATTACHMENT_COUNT) break;
		if (!att || att.inline === true) continue;
		if (typeof att.size === "number" && att.size > MAX_ATTACHMENT_BYTES) continue;
		const rel = String(att.file ?? "");
		if (!rel || rel.includes("\0")) continue;
		const displayName = String(att.name || basename(rel)).replace(CONTROL_CHARS_RE, "").trim() || "attachment";
		const ext = extname(displayName || rel).toLowerCase() || extname(rel).toLowerCase();
		if (ext !== ".ics" && ext !== ".pdf" && !TEXT_EXTS.has(ext)) continue;

		let resolved: string;
		try {
			resolved = realpathSync(resolve(mailFilesRoot, rel));
			if (!resolved.startsWith(mailFilesRoot + sep)) continue;
			const st = statSync(resolved);
			if (!st.isFile() || st.size <= 0 || st.size > MAX_ATTACHMENT_BYTES) continue;
		} catch (err) { void err; continue; }

		let extracted = "";
		try {
			if (ext === ".ics") extracted = formatIcsAttachment(displayName, readFilePrefix(resolved, TEXT_READ_BYTES));
			else if (TEXT_EXTS.has(ext)) {
				const cleaned = readFilePrefix(resolved, TEXT_READ_BYTES).replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
				if (cleaned) extracted = `[첨부: ${displayName}] ${cleaned}`;
			} else {
				const cleaned = String(await pdfRunner(resolved, timeoutMs).catch(() => "")).replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
				if (cleaned) extracted = `[PDF 첨부: ${displayName}] ${cleaned}`;
			}
		} catch (err) { void err; extracted = ""; }
		if (!extracted) continue;
		processed++;
		snippets.push(extracted);
	}
	return snippets.length ? snippets.join("\n").slice(0, maxChars).trim() : "";
}

function isDuplicateLedgerItem(
	what: string,
	due: string | undefined,
	existing: readonly { what: string; due?: string }[],
	spaceHits: readonly ConvergeHit[],
): boolean {
	const normWhat = normalizePhrase(what);
	if (!normWhat) return true;
	const whatToks = phraseTokens(what);
	for (const item of existing) {
		const normExisting = normalizePhrase(item.what);
		if (!normExisting) continue;
		if (normWhat === normExisting) return true;
		const overlap = tokenOverlap(whatToks, phraseTokens(item.what));
		if (overlap >= 0.8 || (due && item.due === due && overlap >= 0.65)) return true;
	}
	for (const hit of spaceHits) {
		const core = hit.summary.replace(/^[^:]{2,36}:\s*/, "").trim();
		const normCore = normalizePhrase(core);
		if (!normCore) continue;
		if (normWhat === normCore) return true;
		const hitToks = phraseTokens(core).filter(t => t !== "일정" && t !== "예약" && t !== "항목" && t !== "추가" && t !== "변경" && t !== "반영");
		const cleanWhatToks = whatToks.filter(t => t !== "일정" && t !== "예약" && t !== "항목");
		if (cleanWhatToks.length >= 1 && hitToks.length >= 1 && tokenOverlap(cleanWhatToks, hitToks) >= 0.75) return true;
	}
	return false;
}

export async function processAmbientConversation(opts: AmbientConversationOptions): Promise<AmbientProcessResult> {
	const result = emptyAmbientResult();
	try {
		if (!opts.dataDir || !opts.signal?.key?.trim()) return result;
		ambientStats.processed++;
		const trust: "owner" | "external" = opts.signal.trust ?? "external";
		const evidenceLabel = opts.signal.subject?.trim() || opts.signal.from?.trim() || opts.signal.kind;
		const addedPrefKeys = new Set<string>();

		if (opts.signal.speaker === "owner" && opts.runRegexPreferences !== false) {
			try {
				for (const item of recordNaturalPreference(opts.dataDir, opts.signal.text, evidenceLabel)) {
					const k = prefKey(item.category, item.signal);
					if (!addedPrefKeys.has(k)) {
						addedPrefKeys.add(k);
						result.preferencesAdded.push(item);
						ambientStats.preferencesAdded++;
					}
				}
			} catch (err) {
				opts.log?.(`ambient regex preference failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		let signalText = String(opts.signal.text ?? "");
		if (opts.attachments?.length) {
			const attText = await extractMailAttachmentText(opts.dataDir, opts.attachments, { pdfRunner: opts.pdfRunner });
			if (attText) signalText = signalText ? `${signalText}\n\n${attText}` : attText;
		}

		const skipSpaceIds = new Set<string>(opts.signal.skipSpaceIds ?? []);
		const guardWindowMs = opts.agentGuardWindowMs ?? (trust === "owner" ? 20_000 : 0);
		let agentGuarded = false;
		if (guardWindowMs > 0) {
			const touched = recentAgentTouchedSpaces(opts.dataDir, guardWindowMs, opts.nowMs);
			if (touched.size > 0) {
				agentGuarded = true;
				for (const id of touched) skipSpaceIds.add(id);
			}
		}
		if (trust === "owner" && isDirectSpaceEditRequest(opts.signal.text)) {
			agentGuarded = true;
			try { for (const space of loadSpaces(opts.dataDir).spaces) skipSpaceIds.add(space.id); } catch (err) { void err; }
		}
		if (agentGuarded) ambientStats.skippedByAgentGuard++;

		const converged = await convergeSignalDetailed({
			dataDir: opts.dataDir,
			signal: { ...opts.signal, trust, text: signalText, ...(skipSpaceIds.size ? { skipSpaceIds } : {}) },
			broadcast: opts.broadcast, onAlert: opts.onAlert, callModel: opts.callModel, semanticTimeoutMs: opts.semanticTimeoutMs,
		});
		result.hits.push(...converged.hits);
		result.pending.push(...converged.pending);
		ambientStats.autoApplied += converged.hits.length;
		ambientStats.stagedPending += converged.pending.length;

		const matchesDefaultLedger = Boolean(defaultLedger && resolve(opts.dataDir) === resolve(defaultLedger.dataDir));
		const effectiveLedgerAdder = opts.addLedgerItem ?? (matchesDefaultLedger ? defaultLedger!.addLedgerItem : undefined);
		const effectiveLedgerItems = opts.ledgerItems ?? (matchesDefaultLedger ? defaultLedger!.ledgerItems : undefined);
		const effectiveOnLedgerAdded = opts.onLedgerAdded ?? (matchesDefaultLedger ? defaultLedger!.onLedgerAdded : undefined);

		if (trust === "owner" && effectiveLedgerAdder && converged.ledger.length) {
			const openItems = (effectiveLedgerItems?.() ?? [])
				.filter(item => item.state === "open")
				.map(item => ({ what: item.what, ...(item.due ? { due: item.due } : {}) }));
			for (const cand of converged.ledger) {
				if (cand.certainty !== "confirmed" || cand.confidence < 0.85) continue;
				const what = String(cand.what ?? "").trim();
				const due = cand.due?.trim() || undefined;
				if (!what || isDuplicateLedgerItem(what, due, openItems, converged.hits)) continue;
				const timeStr = cand.time?.trim();
				let nextText = cand.next?.trim() || undefined;
				if (timeStr && !what.includes(timeStr) && !(nextText && nextText.includes(timeStr))) {
					nextText = nextText ? `${timeStr} · ${nextText}` : timeStr;
				}
				const added = effectiveLedgerAdder({
					what,
					source: { kind: opts.signal.kind === "mail" ? "mail" : "conversation", ref: opts.signal.key },
					...(due ? { due } : {}),
					...(nextText ? { next: nextText } : {}),
				});
				openItems.push({ what: added.what, ...(added.due ? { due: added.due } : {}) });
				result.ledgerAdded.push(added);
				ambientStats.ledgerAdded++;
				try { effectiveOnLedgerAdded?.(added); } catch (err) { void err; }
			}
		}

		const allowOwnerPrefs =
			opts.signal.speaker === "owner" ||
			(opts.signal.kind === "kakao" && (opts.signal.contextMessages?.some(m => m.role === "owner") ?? false));
		if (allowOwnerPrefs && converged.preferences.length) {
			for (const pref of converged.preferences) {
				if (pref.speaker !== "owner" || pref.confidence < 0.85 || isSensitivePreferenceText(pref.signal)) continue;
				const k = prefKey(pref.category, pref.signal);
				if (addedPrefKeys.has(k)) continue;
				try {
					const saved = upsertPreference(opts.dataDir, { category: pref.category, signal: pref.signal, weight: 0.6, evidence: evidenceLabel });
					addedPrefKeys.add(k);
					result.preferencesAdded.push(saved);
					ambientStats.preferencesAdded++;
				} catch (err) {
					opts.log?.(`ambient preference save failed: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
		}
	} catch (err) {
		opts.log?.(`ambient intake failed (${opts.signal?.kind ?? "signal"}:${opts.signal?.key ?? ""}): ${err instanceof Error ? err.message : String(err)}`);
	}
	return result;
}

function drainAmbientQueue(): void {
	while (ambientActive < MAX_CONCURRENT && ambientQueue.length > 0) {
		const next = ambientQueue.shift()!;
		if (next.key) ambientQueuedKeys.delete(next.key);
		ambientActive++;
		void processAmbientConversation(next.opts)
			.then(next.resolve, () => next.resolve(emptyAmbientResult()))
			.finally(() => { ambientActive = Math.max(0, ambientActive - 1); drainAmbientQueue(); });
	}
}

export function enqueueAmbientConversation(opts: AmbientConversationOptions): Promise<AmbientProcessResult> {
	const key = String(opts.signal?.key ?? "").trim();
	if (ambientActive < MAX_CONCURRENT) {
		ambientActive++;
		return processAmbientConversation(opts).finally(() => { ambientActive = Math.max(0, ambientActive - 1); drainAmbientQueue(); });
	}
	if (key && ambientQueuedKeys.has(key)) return Promise.resolve(emptyAmbientResult());
	if (ambientQueue.length >= MAX_QUEUED) {
		const incomingOwner = opts.signal?.trust === "owner";
		const extIdx = ambientQueue.findIndex(j => j.opts.signal?.trust !== "owner");
		if (extIdx < 0 && !incomingOwner) {
			ambientStats.queueDropped++;
			opts.log?.(`ambient queue full (${MAX_QUEUED}): dropped incoming external ${key || "unnamed"}`);
			return Promise.resolve(emptyAmbientResult());
		}
		const dropped = extIdx >= 0 ? ambientQueue.splice(extIdx, 1)[0] : ambientQueue.shift();
		if (dropped) {
			ambientStats.queueDropped++;
			if (dropped.key) ambientQueuedKeys.delete(dropped.key);
			(opts.log ?? dropped.opts.log)?.(`ambient queue full (${MAX_QUEUED}): dropped ${dropped.key || "unnamed"}`);
			dropped.resolve(emptyAmbientResult());
		}
	}
	return new Promise<AmbientProcessResult>(resolveJob => {
		if (key) ambientQueuedKeys.add(key);
		ambientQueue.push({ key, opts, resolve: resolveJob });
	});
}
