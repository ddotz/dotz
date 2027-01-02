import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "./atomic.ts";
import { getContact, type NetContact } from "./net-contacts.ts";

export const MAX_AUTO_TURNS = 12;
export const MAX_INBOUND_TEXT_CHARS = 4000;

export type ThreadStatus = "active" | "waiting_approval" | "paused" | "done";

export type TranscriptEntry = {
	id: string;
	at: string;
	from: "me" | "peer" | "owner" | "system";
	authorName: string;
	kind: "message" | "proposal" | "approval" | "intervention" | "system";
	text: string;
	pendingId?: string;
};

export type PendingNetApproval = {
	id: string;
	at: string;
	kind: "commit" | "disclosure";
	summary: string;
	draftReply: string;
	reason: string;
	status: "open" | "approved" | "rejected";
};

export type NetThread = {
	id: string;
	contactId: string;
	contactName: string;
	topic: string;
	status: ThreadStatus;
	autoTurns: number;
	createdAt: string;
	updatedAt: string;
	entries: TranscriptEntry[];
	pending?: PendingNetApproval;
};

export class NetA2AError extends Error {
	readonly status: number;

	constructor(message: string, status = 400) {
		super(message);
		this.name = "NetA2AError";
		this.status = status;
	}
}

const THREAD_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const COMMIT_HINT_RE =
	/(확정|예약|약속|결제|송금|계약|승인|동의|최종|보내|전달|\b(?:confirm|confirmed|book|booking|reserve|commit|schedule|payment|pay|approve|agree|final)\b)/i;

const threadLocks = new Map<string, Promise<void>>();

export async function withThreadLock<T>(
	dataDir: string,
	threadId: string,
	fn: () => Promise<T> | T,
): Promise<T> {
	const key = `${dataDir}\0${threadId}`;
	const prev = threadLocks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>(resolve => {
		release = resolve;
	});
	const tail = prev.then(() => gate, () => gate);
	threadLocks.set(key, tail);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (threadLocks.get(key) === tail) threadLocks.delete(key);
	}
}

function threadsDir(dataDir: string): string {
	return join(dataDir, "network", "threads");
}

function validThreadId(threadId: string): string {
	const cleaned = typeof threadId === "string" ? threadId.trim() : "";
	if (!THREAD_ID_RE.test(cleaned)) {
		throw new NetA2AError("스레드 ID 형식이 올바르지 않아요", 400);
	}
	return cleaned;
}

function threadPath(dataDir: string, threadId: string): string {
	return join(threadsDir(dataDir), `${validThreadId(threadId)}.json`);
}

function saveThread(dataDir: string, thread: NetThread): void {
	const file = threadPath(dataDir, thread.id);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeAtomic(file, JSON.stringify(thread, null, 2), 0o600);
}

function escapeAttr(value: string): string {
	return value
		.replace(/[\r\n]+/g, " ")
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

export function escapeBoundaryTags(text: string): string {
	return text.replace(/<\s*\/?\s*untrusted_peer_[a-z0-9_]*\b[^>]*>/gi, match =>
		match.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
	);
}

function looksLikeCommit(text: string): boolean {
	return COMMIT_HINT_RE.test(text);
}

export function wrapUntrustedPeerField(field: string, text: string): string {
	const safeBody = escapeBoundaryTags(text.slice(0, MAX_INBOUND_TEXT_CHARS));
	return `<untrusted_peer_agent field="${escapeAttr(field)}">\n${safeBody}\n</untrusted_peer_agent>`;
}

export function wrapUntrustedPeerMessage(contact: NetContact, threadId: string, text: string): string {
	const p = contact.policy;
	const allowed = [
		p.availability ? "availability" : "",
		p.preferences ? "preferences" : "",
		p.sharedSpaces ? "sharedSpaces" : "",
	].filter(Boolean);
	const policySummary = `preset=${p.preset}; allow=${allowed.join(",") || "none"}; autoReply=${p.autoReply}; askBeforeCommit=${p.askBeforeCommit}`;
	const safeBody = escapeBoundaryTags(text.slice(0, MAX_INBOUND_TEXT_CHARS));
	return [
		`<untrusted_peer_agent contact="${escapeAttr(contact.displayName)}" userId="${escapeAttr(contact.userId)}" thread="${escapeAttr(threadId)}" policy="${escapeAttr(policySummary)}">`,
		safeBody,
		`</untrusted_peer_agent>`,
	].join("\n");
}

export function getThread(dataDir: string, threadId: string): NetThread | undefined {
	if (!THREAD_ID_RE.test(threadId)) return undefined;
	const file = threadPath(dataDir, threadId);
	if (!existsSync(file)) return undefined;
	try {
		return JSON.parse(readFileSync(file, "utf8")) as NetThread;
	} catch {
		return undefined;
	}
}

export function listThreads(dataDir: string, contactId?: string): NetThread[] {
	const dir = threadsDir(dataDir);
	if (!existsSync(dir)) return [];
	const out: NetThread[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as NetThread;
			if (!parsed || typeof parsed.id !== "string") continue;
			if (contactId && parsed.contactId !== contactId) continue;
			out.push(parsed);
		} catch {
			continue;
		}
	}
	return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

type ThreadPendingCache = { dirMtime: number; files: Map<string, { sig: string; open: boolean }>; count: number };
const pendingThreadMemo = new Map<string, ThreadPendingCache>();
export function countOpenPendingThreads(dataDir: string): number {
	const dir = threadsDir(dataDir);
	let dirMtime: number;
	try {
		dirMtime = statSync(dir).mtimeMs;
	} catch {
		pendingThreadMemo.delete(dataDir);
		return 0;
	}
	let entry = pendingThreadMemo.get(dataDir);
	if (!entry) {
		if (pendingThreadMemo.size >= 64) pendingThreadMemo.delete(pendingThreadMemo.keys().next().value!);
		entry = { dirMtime: -1, files: new Map(), count: 0 };
		pendingThreadMemo.set(dataDir, entry);
	}
	if (entry.dirMtime !== dirMtime) {
		let names: string[];
		try {
			names = readdirSync(dir).filter(n => n.endsWith(".json"));
		} catch {
			pendingThreadMemo.delete(dataDir);
			return 0;
		}
		const live = new Set(names);
		for (const [k, v] of entry.files) {
			if (!live.has(k)) {
				if (v.open) entry.count--;
				entry.files.delete(k);
			}
		}
		for (const name of names) {
			if (!entry.files.has(name)) entry.files.set(name, { sig: "", open: false });
		}
		entry.dirMtime = dirMtime;
	}
	for (const [name, prev] of entry.files) {
		const full = join(dir, name);
		let sig = "";
		try {
			const st = statSync(full);
			sig = `${st.size}:${st.mtimeMs}`;
		} catch {
			if (prev.open) entry.count--;
			entry.files.delete(name);
			continue;
		}
		if (sig === prev.sig) continue;
		let open = false;
		try {
			const parsed = JSON.parse(readFileSync(full, "utf8")) as NetThread;
			open = Boolean(parsed && typeof parsed.id === "string" && parsed.pending?.status === "open");
		} catch {
			open = false;
		}
		if (open !== prev.open) entry.count += open ? 1 : -1;
		prev.sig = sig;
		prev.open = open;
	}
	return entry.count;
}

export function createThread(
	dataDir: string,
	opts: {
		contactId: string;
		contactName?: string;
		topic: string;
		initialText?: string;
		actorName?: string;
		threadId?: string;
		kind?: "message" | "proposal";
	},
): NetThread {
	const topic = typeof opts.topic === "string" ? opts.topic.trim().slice(0, 120) : "";
	if (!topic) {
		throw new NetA2AError("대화 주제를 입력해 주세요", 400);
	}
	const contact = getContact(dataDir, opts.contactId);
	const contactName = opts.contactName?.trim() || contact?.displayName || opts.contactId;
	const id = opts.threadId ? validThreadId(opts.threadId) : `thr_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
	const nowIso = new Date().toISOString();
	const entries: TranscriptEntry[] = [];
	const initialText = typeof opts.initialText === "string" ? opts.initialText.trim().slice(0, MAX_INBOUND_TEXT_CHARS) : "";
	if (initialText) {
		entries.push({
			id: `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
			at: nowIso,
			from: "me",
			authorName: opts.actorName?.trim() || "내 dotz",
			kind: opts.kind ?? "message",
			text: initialText,
		});
	}
	const thread: NetThread = {
		id,
		contactId: opts.contactId,
		contactName,
		topic,
		status: "active",
		autoTurns: 0,
		createdAt: nowIso,
		updatedAt: nowIso,
		entries,
	};
	saveThread(dataDir, thread);
	return thread;
}

export function appendInboundMessage(
	dataDir: string,
	opts: {
		contact: NetContact;
		threadId: string;
		topic?: string;
		text: string;
		kind?: "message" | "proposal";
		envelopeId: string;
	},
): { thread: NetThread; entry: TranscriptEntry; capped: boolean; needsApproval: boolean } {
	const id = validThreadId(opts.threadId);
	const cleanText = typeof opts.text === "string" ? opts.text.trim().slice(0, MAX_INBOUND_TEXT_CHARS) : "";
	if (!cleanText) {
		throw new NetA2AError("메시지 내용이 비어 있어요", 400);
	}
	const nowIso = new Date().toISOString();
	const existing = getThread(dataDir, id);
	if (existing && existing.contactId !== opts.contact.userId) {
		throw new NetA2AError("다른 연락처의 대화 스레드예요", 403);
	}
	if (existing && existing.status === "done") {
		throw new NetA2AError("종료된 대화 스레드예요", 409);
	}
	const thread: NetThread = existing ?? {
		id,
		contactId: opts.contact.userId,
		contactName: opts.contact.displayName,
		topic: opts.topic?.trim().slice(0, 120) || "새 대화",
		status: "active",
		autoTurns: 0,
		createdAt: nowIso,
		updatedAt: nowIso,
		entries: [],
	};
	const kind = opts.kind ?? "message";
	const entry: TranscriptEntry = {
		id: opts.envelopeId || `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
		at: nowIso,
		from: "peer",
		authorName: opts.contact.displayName,
		kind,
		text: cleanText,
	};
	thread.entries.push(entry);
	thread.autoTurns += 1;
	thread.updatedAt = nowIso;

	if (thread.pending?.status === "open") {
		thread.status = "waiting_approval";
		saveThread(dataDir, thread);
		return { thread, entry, capped: thread.autoTurns >= MAX_AUTO_TURNS, needsApproval: true };
	}

	if (thread.autoTurns >= MAX_AUTO_TURNS) {
		thread.status = "paused";
		thread.entries.push({
			id: `sys_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
			at: nowIso,
			from: "system",
			authorName: "dotz",
			kind: "system",
			text: `자동 응답 턴 한도(${MAX_AUTO_TURNS}턴)에 도달해 일시 중지했어요. 계속하려면 직접 재개해 주세요.`,
		});
		saveThread(dataDir, thread);
		return { thread, entry, capped: true, needsApproval: false };
	}

	const isProposal = kind === "proposal";
	const commitHit = opts.contact.policy.askBeforeCommit && looksLikeCommit(cleanText);
	const manualOnly = !opts.contact.policy.autoReply;

	if (isProposal || commitHit || manualOnly) {
		const reason = isProposal
			? "상대 에이전트가 확정 제안을 보냈어요"
			: commitHit
				? "약속·예약·확정 성격의 내용이라 주인 확인이 필요해요"
				: "자동 응답이 꺼져 있어 주인 확인이 필요해요";
		const pending: PendingNetApproval = {
			id: `apr_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
			at: nowIso,
			kind: "commit",
			summary: `${opts.contact.displayName}: ${cleanText.slice(0, 140)}`,
			draftReply: "",
			reason,
			status: "open",
		};
		entry.pendingId = pending.id;
		thread.pending = pending;
		thread.status = "waiting_approval";
		saveThread(dataDir, thread);
		return { thread, entry, capped: false, needsApproval: true };
	}

	saveThread(dataDir, thread);
	return { thread, entry, capped: false, needsApproval: false };
}

export function appendOutboundMessage(
	dataDir: string,
	opts: {
		threadId: string;
		text: string;
		kind?: "message" | "proposal" | "intervention";
		authorName?: string;
		from?: "me" | "owner";
	},
): { thread: NetThread; entry: TranscriptEntry } {
	const thread = getThread(dataDir, opts.threadId);
	if (!thread) {
		throw new NetA2AError("스레드를 찾을 수 없어요", 404);
	}
	const text = typeof opts.text === "string" ? opts.text.trim().slice(0, MAX_INBOUND_TEXT_CHARS) : "";
	if (!text) {
		throw new NetA2AError("보낼 메시지 내용을 입력해 주세요", 400);
	}
	const nowIso = new Date().toISOString();
	const from = opts.from ?? "me";
	const kind = opts.kind ?? (from === "owner" ? "intervention" : "message");
	const entry: TranscriptEntry = {
		id: `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
		at: nowIso,
		from,
		authorName: opts.authorName?.trim() || (from === "owner" ? "주인" : "내 dotz"),
		kind,
		text,
	};
	thread.entries.push(entry);
	thread.updatedAt = nowIso;
	if (from === "owner" || kind === "intervention") {
		thread.autoTurns = 0;
		if (thread.status === "paused") thread.status = "active";
	}
	saveThread(dataDir, thread);
	return { thread, entry };
}

export function requestOwnerApproval(
	dataDir: string,
	opts: {
		threadId: string;
		kind: "commit" | "disclosure";
		summary: string;
		draftReply: string;
		reason: string;
	},
): NetThread {
	const thread = getThread(dataDir, opts.threadId);
	if (!thread) {
		throw new NetA2AError("스레드를 찾을 수 없어요", 404);
	}
	const nowIso = new Date().toISOString();
	const pending: PendingNetApproval = {
		id: `apr_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
		at: nowIso,
		kind: opts.kind,
		summary: opts.summary.trim().slice(0, 200),
		draftReply: opts.draftReply.trim().slice(0, 2000),
		reason: opts.reason.trim().slice(0, 200),
		status: "open",
	};
	thread.pending = pending;
	thread.status = "waiting_approval";
	thread.updatedAt = nowIso;
	thread.entries.push({
		id: `sys_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
		at: nowIso,
		from: "system",
		authorName: "dotz",
		kind: "system",
		text: `승인 요청: ${pending.reason}`,
		pendingId: pending.id,
	});
	saveThread(dataDir, thread);
	return thread;
}

export function resolveOwnerApproval(
	dataDir: string,
	opts: {
		threadId: string;
		approvalId: string;
		decision: "approve" | "edit" | "reject";
		editedText?: string;
	},
): { thread: NetThread; sendText?: string } {
	const thread = getThread(dataDir, opts.threadId);
	if (!thread) {
		throw new NetA2AError("스레드를 찾을 수 없어요", 404);
	}
	if (!thread.pending || thread.pending.id !== opts.approvalId || thread.pending.status !== "open") {
		throw new NetA2AError("처리할 대기 중인 승인 요청이 없어요", 409);
	}
	const nowIso = new Date().toISOString();
	if (opts.decision === "reject") {
		thread.pending = { ...thread.pending, status: "rejected" };
		thread.status = "paused";
		thread.updatedAt = nowIso;
		thread.entries.push({
			id: `sys_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
			at: nowIso,
			from: "owner",
			authorName: "주인",
			kind: "system",
			text: "주인이 이 제안을 거절했어요.",
			pendingId: opts.approvalId,
		});
		saveThread(dataDir, thread);
		return { thread };
	}

	const sendText =
		opts.decision === "edit"
			? (opts.editedText ?? "").trim()
			: thread.pending.draftReply.trim();
	if (!sendText) {
		throw new NetA2AError("전송할 답변 내용을 입력해 주세요", 400);
	}
	thread.pending = { ...thread.pending, status: "approved", draftReply: sendText };
	thread.status = "active";
	thread.autoTurns = 0;
	thread.updatedAt = nowIso;
	thread.entries.push({
		id: `apr_msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
		at: nowIso,
		from: "owner",
		authorName: "주인",
		kind: "approval",
		text: sendText,
		pendingId: opts.approvalId,
	});
	saveThread(dataDir, thread);
	return { thread, sendText };
}

export function setThreadStatus(
	dataDir: string,
	threadId: string,
	status: ThreadStatus,
	note?: string,
): NetThread {
	const thread = getThread(dataDir, threadId);
	if (!thread) {
		throw new NetA2AError("스레드를 찾을 수 없어요", 404);
	}
	const nowIso = new Date().toISOString();
	thread.status = status;
	if (status === "active") thread.autoTurns = 0;
	thread.updatedAt = nowIso;
	if (note && note.trim()) {
		thread.entries.push({
			id: `sys_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
			at: nowIso,
			from: "system",
			authorName: "dotz",
			kind: "system",
			text: note.trim().slice(0, 240),
		});
	}
	saveThread(dataDir, thread);
	return thread;
}
