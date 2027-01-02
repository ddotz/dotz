import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeAtomic } from "./atomic.ts";
import { BoundedMap } from "./bounded.ts";
import {
	assertSafeRemoteOrigin,
	assertSafeRemoteOriginAsync,
	getContact,
	NetContactError,
	resolveEffectiveNetSettings,
	type InviteAcceptRequest,
	type NetContact,
	type SafeOriginOpts,
	type SignedInvite,
} from "./net-contacts.ts";
import { loadOrCreateIdentity, signBytes, type NetEndpoints, type NetEnvelope, type NetIdentity } from "./net-crypto.ts";

export { assertSafeRemoteOrigin, assertSafeRemoteOriginAsync, resolveEffectiveNetSettings };

export const MAX_ENVELOPE_BYTES = 256 * 1024;
export const MAX_PULL_RESPONSE_BYTES = 2 * 1024 * 1024;
export const RELAY_MAX_SKEW_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_TIMEOUT_MS = 5_000;
const SEEN_ENVELOPE_TTL_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_OUTBOX_ITEMS = 200;
const OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OUTBOX_MAX_ATTEMPTS = 20;
const MAX_DEAD_LETTERS = 200;
const outboxFlushLocks = new Map<string, Promise<unknown>>();

function withOutboxFlushLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
	const key = resolve(dataDir);
	const prev = outboxFlushLocks.get(key) ?? Promise.resolve();
	const next = prev.then(fn, fn);
	const tail = next.then(() => undefined, () => undefined);
	outboxFlushLocks.set(key, tail);
	tail.finally(() => {
		if (outboxFlushLocks.get(key) === tail) outboxFlushLocks.delete(key);
	});
	return next;
}

export type RelayInboxItem = NetEnvelope | { kind: "invite_accept"; req: InviteAcceptRequest };
export type DeliveryResult = { ok: boolean; via?: "direct" | "relay" | "mesh"; helperId?: string; queued?: boolean; error?: string };
export type MeshDeliverer = (opts: { dataDir: string; identity: NetIdentity; targetContact: Pick<NetContact, "userId" | "endpoints">; envelope: NetEnvelope; timeoutMs?: number; allowLoopback?: boolean; lookup?: SafeOriginOpts["lookup"] }) => Promise<{ ok: true; via: "mesh"; helperId: string } | { ok: false }>;
export type MeshPuller = (opts: { dataDir: string; identity: NetIdentity; onEnvelope: (env: NetEnvelope) => Promise<void> | void; timeoutMs?: number; allowLoopback?: boolean; lookup?: SafeOriginOpts["lookup"] }) => Promise<{ helpersContacted: number; pulled: number; processed: number; errors: string[] }>;
export type MeshHelperCounter = (dataDir: string) => number;

let meshDeliverer: MeshDeliverer | undefined;
let meshPuller: MeshPuller | undefined;
let meshHelperCounter: MeshHelperCounter | undefined;

export function registerMeshDeliverer(fn: MeshDeliverer | undefined): void { meshDeliverer = fn; }
export function registerMeshPuller(puller: MeshPuller | undefined, counter?: MeshHelperCounter): void { meshPuller = puller; meshHelperCounter = counter; }

export type OutboxItem = { id: string; kind: "envelope" | "invite_accept"; targetUserId: string; endpoints: NetEndpoints; fallbackRelayUrl?: string; payload: NetEnvelope | InviteAcceptRequest; attempts: number; nextAttemptAt: number; createdAt: number; expiresAt: number; lastError?: string };
export type DeadLetterRecord = { id: string; at: string; error: string; status?: number };
export type ReplayGuard = { has(id: string, now?: number): boolean; record(id: string, now?: number): void; checkAndRecord(id: string, now?: number): boolean };
export type NetworkBackgroundSyncDeps = { dataDir: string; defaultName?: string; getRelayUrl?: () => string | undefined; onEnvelope: (item: RelayInboxItem) => Promise<void> | void; minPollMs?: number; maxPollMs?: number; activeMaxPollMs?: number; isActive?: () => boolean; timeoutMs?: number; allowLoopback?: boolean; lookup?: SafeOriginOpts["lookup"]; onError?: (err: string) => void };
export type NetworkBackgroundSyncHandle = { stop(): void; triggerNow(): Promise<void>; triggerDebounced(minGapMs?: number): Promise<boolean> };
type PostResult = { ok: boolean; status: number; retryable: boolean; hasDotzNetHeader: boolean; localReject?: boolean; error?: string };

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function readLimitedResponseText(res: Response, maxBytes = MAX_PULL_RESPONSE_BYTES): Promise<string> {
	const cl = Number(res.headers.get("content-length") ?? "0");
	if (Number.isFinite(cl) && cl > maxBytes) {
		try { await res.body?.cancel(); } catch (err) { void err; }
		throw new Error("응답 크기가 제한을 넘었어요");
	}
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				try { await reader.cancel(); } catch (err) { void err; }
				throw new Error("응답 크기가 제한을 넘었어요");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const buf = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.byteLength; }
	return new TextDecoder().decode(buf);
}

function safeNetworkError(err: unknown): string {
	if (err instanceof Error && err.message === "응답 크기가 제한을 넘었어요") return err.message;
	if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
		return "요청 시간이 초과됐어요";
	}
	return "네트워크 연결에 실패했어요";
}

function netStateFile(dataDir: string, name: string): string {
	return join(dataDir, "network", name);
}

function readJsonFile<T>(file: string, fallback: T): T {
	if (!existsSync(file)) return fallback;
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return fallback;
	}
}

function writeJsonFile(file: string, data: unknown): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeAtomic(file, JSON.stringify(data, null, 2), 0o600);
}

async function resolveSafeBase(raw: string | undefined, opts?: SafeOriginOpts): Promise<string | undefined> {
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	return assertSafeRemoteOriginAsync(raw, opts);
}

export function signRelayRequest(
	identity: NetIdentity,
	method: string,
	path: string,
	ts: number,
	bodyHash: string,
	host = "",
	nonce?: string,
): Record<string, string> {
	const reqNonce = nonce ?? randomBytes(12).toString("base64url");
	const canonical = `dotz-relay:v1|${host.toLowerCase()}|${reqNonce}|${method.toUpperCase()}|${path}|${ts}|${bodyHash}`;
	return {
		"x-dotz-net-uid": identity.userId,
		"x-dotz-net-pub": identity.signPub,
		"x-dotz-net-ts": String(ts),
		"x-dotz-net-nonce": reqNonce,
		"x-dotz-net-sig": signBytes(identity.signPriv, canonical),
	};
}

async function postJson(
	url: string,
	bodyText: string,
	headers: Record<string, string>,
	timeoutMs: number,
): Promise<PostResult> {
	if (Buffer.byteLength(bodyText, "utf8") > MAX_ENVELOPE_BYTES) {
		return { ok: false, status: 413, retryable: false, hasDotzNetHeader: false, localReject: true, error: "메시지 크기가 256KB 제한을 넘었어요" };
	}
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: bodyText,
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
		const hasDotzNetHeader = res.headers.has("x-dotz-net");
		try {
			await res.body?.cancel();
		} catch (err) {
			void err;
		}
		if (res.ok) return { ok: true, status: res.status, retryable: false, hasDotzNetHeader };
		const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
		return { ok: false, status: res.status, retryable, hasDotzNetHeader, error: `HTTP ${res.status}` };
	} catch (err) {
		return { ok: false, status: 0, retryable: true, hasDotzNetHeader: false, error: safeNetworkError(err) };
	}
}

async function pushToRelay(
	identity: NetIdentity,
	relayBase: string,
	targetUid: string,
	payload: unknown,
	timeoutMs: number,
): Promise<{ result: DeliveryResult; retryable: boolean }> {
	const path = `/mailbox/${encodeURIComponent(targetUid)}/push`;
	const bodyText = JSON.stringify(payload);
	const headers = signRelayRequest(identity, "POST", path, Date.now(), sha256Hex(bodyText), new URL(relayBase).host);
	const res = await postJson(`${relayBase}${path}`, bodyText, headers, timeoutMs);
	if (res.ok) return { result: { ok: true, via: "relay" }, retryable: false };
	return { result: { ok: false, error: res.error ?? "릴레이 전송에 실패했어요" }, retryable: res.retryable || res.status === 507 };
}

function shouldFallbackToRelay(directRes: PostResult): boolean {
	if (directRes.localReject) return false;
	return directRes.retryable || (directRes.status >= 400 && directRes.status < 500 && !directRes.hasDotzNetHeader);
}

function nextBackoffMs(attempts: number): number {
	return Math.min(15 * 60_000, 5_000 * 2 ** Math.min(attempts, 10));
}

export function listOutbox(dataDir: string): OutboxItem[] {
	const list = readJsonFile<OutboxItem[]>(netStateFile(dataDir, "outbox.json"), []);
	return Array.isArray(list) ? list : [];
}

function saveOutbox(dataDir: string, items: OutboxItem[]): void {
	writeJsonFile(netStateFile(dataDir, "outbox.json"), items);
}

export function enqueueNetworkDelivery(
	dataDir: string,
	entry: {
		kind: "envelope" | "invite_accept";
		targetUserId: string;
		endpoints: NetEndpoints;
		fallbackRelayUrl?: string;
		payload: NetEnvelope | InviteAcceptRequest;
		lastError?: string;
		now?: number;
	},
): OutboxItem {
	const nowMs = entry.now ?? Date.now();
	const seen = new Set<string>();
	const current: OutboxItem[] = [];
	for (const existing of listOutbox(dataDir)) {
		if (!existing || typeof existing.id !== "string" || seen.has(existing.id)) continue;
		if (existing.expiresAt <= nowMs || existing.attempts >= OUTBOX_MAX_ATTEMPTS) continue;
		seen.add(existing.id);
		current.push(existing);
	}
	const item: OutboxItem = {
		id: randomUUID(),
		kind: entry.kind,
		targetUserId: entry.targetUserId,
		endpoints: { ...entry.endpoints },
		...(entry.fallbackRelayUrl ? { fallbackRelayUrl: entry.fallbackRelayUrl } : {}),
		payload: entry.payload,
		attempts: 1,
		nextAttemptAt: nowMs + nextBackoffMs(1),
		createdAt: nowMs,
		expiresAt: nowMs + OUTBOX_TTL_MS,
		...(entry.lastError ? { lastError: entry.lastError } : {}),
	};
	current.push(item);
	saveOutbox(dataDir, current.slice(-MAX_OUTBOX_ITEMS));
	return item;
}

async function deliverDirectOrRelay(opts: {
	identity: NetIdentity;
	kind: "envelope" | "invite_accept";
	targetUserId: string;
	endpoints?: NetEndpoints;
	directPath: string;
	directPayload: NetEnvelope | InviteAcceptRequest;
	relayPayload: unknown;
	emptyError: string;
	fallbackRelayUrl?: string;
	timeoutMs?: number;
	dataDir?: string;
	queueOnFailure?: boolean;
	allowLoopback?: boolean;
	lookup?: SafeOriginOpts["lookup"];
}): Promise<DeliveryResult> {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const safeOpts: SafeOriginOpts = { allowLoopback: opts.allowLoopback, lookup: opts.lookup };
	let directBase: string | undefined;
	let relayBase: string | undefined;
	let lastError = opts.emptyError;
	let canQueue = false;

	if (opts.endpoints?.directUrl) {
		try {
			directBase = await resolveSafeBase(opts.endpoints.directUrl, { ...safeOpts, label: "직접 연결 주소" });
		} catch (err) {
			lastError = err instanceof Error ? err.message : "허용되지 않는 직접 연결 주소예요";
			if (err instanceof NetContactError && err.code === "dns_error") canQueue = true;
		}
	}
	const rawRelay = opts.endpoints?.relayUrl ?? opts.fallbackRelayUrl;
	if (rawRelay) {
		try {
			relayBase = await resolveSafeBase(rawRelay, { ...safeOpts, label: "릴레이 주소" });
		} catch (err) {
			if (!directBase) lastError = err instanceof Error ? err.message : "허용되지 않는 릴레이 주소예요";
			if (err instanceof NetContactError && err.code === "dns_error") canQueue = true;
		}
	}
	if (directBase) {
		const directRes = await postJson(`${directBase}${opts.directPath}`, JSON.stringify(opts.directPayload), {}, timeoutMs);
		if (directRes.ok) return { ok: true, via: "direct" };
		lastError = directRes.error ?? `HTTP ${directRes.status}`;
		if (!shouldFallbackToRelay(directRes)) return { ok: false, error: lastError };
		canQueue = true;
	}
	if (relayBase) {
		const pushed = await pushToRelay(opts.identity, relayBase, opts.targetUserId, opts.relayPayload, timeoutMs);
		if (pushed.result.ok) return pushed.result;
		lastError = pushed.result.error ?? lastError;
		canQueue = pushed.retryable;
	}
	if (
		opts.kind === "envelope" &&
		opts.dataDir &&
		"kind" in opts.directPayload &&
		opts.directPayload.kind !== "mesh_forward" &&
		opts.directPayload.kind !== "mesh_pull"
	) {
		if (!meshDeliverer) {
			await import("./net-mesh.ts");
		}
		if (meshDeliverer) {
			const viaMesh = await meshDeliverer({
				dataDir: opts.dataDir,
				identity: opts.identity,
				targetContact: { userId: opts.targetUserId, endpoints: opts.endpoints ?? {} },
				envelope: opts.directPayload as NetEnvelope,
				timeoutMs,
				allowLoopback: opts.allowLoopback,
				lookup: opts.lookup,
			});
			if (viaMesh.ok) return { ok: true, via: "mesh", helperId: viaMesh.helperId };
		}
	}
	if (canQueue && opts.dataDir && opts.queueOnFailure !== false) {
		enqueueNetworkDelivery(opts.dataDir, {
			kind: opts.kind,
			targetUserId: opts.targetUserId,
			endpoints: opts.endpoints ?? {},
			fallbackRelayUrl: opts.fallbackRelayUrl,
			payload: opts.directPayload,
			lastError,
		});
		return { ok: false, queued: true, error: lastError };
	}
	return { ok: false, error: lastError };
}

export async function deliverEnvelope(opts: {
	identity: NetIdentity;
	contact: Pick<NetContact, "userId" | "endpoints">;
	envelope: NetEnvelope;
	fallbackRelayUrl?: string;
	timeoutMs?: number;
	dataDir?: string;
	queueOnFailure?: boolean;
	allowLoopback?: boolean;
	lookup?: SafeOriginOpts["lookup"];
}): Promise<DeliveryResult> {
	return deliverDirectOrRelay({
		identity: opts.identity,
		kind: "envelope",
		targetUserId: opts.contact.userId,
		endpoints: opts.contact.endpoints,
		directPath: "/api/net/inbox",
		directPayload: opts.envelope,
		relayPayload: opts.envelope,
		emptyError: "전달할 수 있는 연결 주소가 없어요",
		fallbackRelayUrl: opts.fallbackRelayUrl,
		timeoutMs: opts.timeoutMs,
		dataDir: opts.dataDir,
		queueOnFailure: opts.queueOnFailure,
		allowLoopback: opts.allowLoopback,
		lookup: opts.lookup,
	});
}

export async function deliverInviteAccept(opts: {
	identity: NetIdentity;
	invite: SignedInvite;
	acceptReq: InviteAcceptRequest;
	fallbackRelayUrl?: string;
	timeoutMs?: number;
	dataDir?: string;
	queueOnFailure?: boolean;
	allowLoopback?: boolean;
	lookup?: SafeOriginOpts["lookup"];
}): Promise<DeliveryResult> {
	return deliverDirectOrRelay({
		identity: opts.identity,
		kind: "invite_accept",
		targetUserId: opts.invite.profile.userId,
		endpoints: opts.invite.profile.endpoints,
		directPath: "/api/net/invite/accept",
		directPayload: opts.acceptReq,
		relayPayload: { kind: "invite_accept", req: opts.acceptReq },
		emptyError: "초대 수락을 보낼 연결 주소가 없어요",
		fallbackRelayUrl: opts.fallbackRelayUrl,
		timeoutMs: opts.timeoutMs,
		dataDir: opts.dataDir,
		queueOnFailure: opts.queueOnFailure,
		allowLoopback: opts.allowLoopback,
		lookup: opts.lookup,
	});
}

export async function flushNetworkOutbox(opts: {
	dataDir: string;
	identity: NetIdentity;
	fallbackRelayUrl?: string;
	timeoutMs?: number;
	now?: number;
	allowLoopback?: boolean;
	lookup?: SafeOriginOpts["lookup"];
}): Promise<{ attempted: number; delivered: number; remaining: number; dropped: number }> {
	return withOutboxFlushLock(opts.dataDir, async () => {
		const nowMs = opts.now ?? Date.now();
		const current = listOutbox(opts.dataDir);
		if (current.length === 0) return { attempted: 0, delivered: 0, remaining: 0, dropped: 0 };

		let attempted = 0;
		let delivered = 0;
		let dropped = 0;
		const removedIds = new Set<string>();
		const updatedById = new Map<string, OutboxItem>();

		for (const item of current) {
			if (item.expiresAt <= nowMs || item.attempts >= OUTBOX_MAX_ATTEMPTS) {
				dropped++;
				removedIds.add(item.id);
				continue;
			}
			if (item.nextAttemptAt > nowMs) continue;
			attempted++;
			const freshEndpoints = getContact(opts.dataDir, item.targetUserId)?.endpoints ?? item.endpoints;
			const res = await deliverDirectOrRelay({
				identity: opts.identity,
				kind: item.kind,
				targetUserId: item.targetUserId,
				endpoints: freshEndpoints,
				directPath: item.kind === "envelope" ? "/api/net/inbox" : "/api/net/invite/accept",
				directPayload: item.payload,
				relayPayload: item.kind === "envelope" ? item.payload : { kind: "invite_accept", req: item.payload },
				emptyError: "전달할 수 있는 연결 주소가 없어요",
				fallbackRelayUrl: item.fallbackRelayUrl ?? opts.fallbackRelayUrl,
				timeoutMs: opts.timeoutMs,
				dataDir: opts.dataDir,
				queueOnFailure: false,
				allowLoopback: opts.allowLoopback,
				lookup: opts.lookup,
			});
			if (res.ok) {
				delivered++;
				removedIds.add(item.id);
				continue;
			}
			const attempts = item.attempts + 1;
			if (attempts >= OUTBOX_MAX_ATTEMPTS) {
				dropped++;
				removedIds.add(item.id);
				continue;
			}
			updatedById.set(item.id, { ...item, attempts, nextAttemptAt: nowMs + nextBackoffMs(attempts), lastError: res.error });
		}

		const latest = listOutbox(opts.dataDir);
		const merged: OutboxItem[] = [];
		const seen = new Set<string>();
		for (const item of latest) {
			if (!item || typeof item.id !== "string" || seen.has(item.id)) continue;
			seen.add(item.id);
			if (removedIds.has(item.id)) continue;
			merged.push(updatedById.get(item.id) ?? item);
		}
		const bounded = merged.slice(-MAX_OUTBOX_ITEMS);
		saveOutbox(opts.dataDir, bounded);
		return { attempted, delivered, remaining: bounded.length, dropped };
	});
}

export function isPermanentPoisonError(err: unknown): { permanent: boolean; status?: number } {
	if (!err || typeof err !== "object") return { permanent: false };
	const name = (err as { name?: unknown }).name;
	const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : undefined;
	if (status === undefined) return { permanent: false };
	if (name === "NetCryptoError") return { permanent: status >= 400 && status < 500 && status !== 408 && status !== 429, status };
	if (name === "NetContactError") return { permanent: status === 400 || status === 401 || status === 403 || status === 409 || status === 410, status };
	if (name === "NetA2AError") return { permanent: status === 400 || status === 403 || status === 404 || status === 409, status };
	if (name === "SpaceError") return { permanent: status === 400 || status === 403 || status === 404 || status === 413 || status === 422, status };
	return { permanent: false, status };
}

function appendDeadLetter(dataDir: string, record: DeadLetterRecord): void {
	const file = netStateFile(dataDir, "dead-letters.json");
	const list = readJsonFile<DeadLetterRecord[]>(file, []);
	const safeList = Array.isArray(list) ? list : [];
	safeList.push(record);
	writeJsonFile(file, safeList.slice(-MAX_DEAD_LETTERS));
}

export function listDeadLetters(dataDir: string): DeadLetterRecord[] {
	const list = readJsonFile<DeadLetterRecord[]>(netStateFile(dataDir, "dead-letters.json"), []);
	return Array.isArray(list) ? list : [];
}

export async function pullRelayInbox(opts: {
	identity: NetIdentity;
	relayUrl: string;
	onEnvelope: (env: RelayInboxItem) => Promise<void> | void;
	timeoutMs?: number;
	dataDir?: string;
	allowLoopback?: boolean;
	lookup?: SafeOriginOpts["lookup"];
	onDeadLetter?: (rec: DeadLetterRecord) => void;
}): Promise<{ pulled: number; acked: number; errors: string[]; deadLettered?: number }> {
	let relayBase: string | undefined;
	try {
		relayBase = await resolveSafeBase(opts.relayUrl, { allowLoopback: opts.allowLoopback, lookup: opts.lookup, label: "릴레이 주소" });
	} catch (err) {
		return { pulled: 0, acked: 0, errors: [err instanceof Error ? err.message : "릴레이 주소가 올바르지 않아요"] };
	}
	if (!relayBase) return { pulled: 0, acked: 0, errors: ["릴레이 주소가 올바르지 않아요"] };
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const host = new URL(relayBase).host;
	const pullPath = `/mailbox/${encodeURIComponent(opts.identity.userId)}/pull`;
	const errors: string[] = [];

	let items: Array<{ id: string; envelope: RelayInboxItem }> = [];
	try {
		const res = await fetch(`${relayBase}${pullPath}`, {
			method: "GET",
			headers: signRelayRequest(opts.identity, "GET", pullPath, Date.now(), sha256Hex(""), host),
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) {
			try {
				await res.body?.cancel();
			} catch (err) {
				void err;
			}
			return { pulled: 0, acked: 0, errors: [`릴레이 수신 실패 (HTTP ${res.status})`] };
		}
		const parsed = JSON.parse(await readLimitedResponseText(res, MAX_PULL_RESPONSE_BYTES)) as { items?: Array<{ id: string; envelope: RelayInboxItem }> };
		items = Array.isArray(parsed.items) ? parsed.items : [];
	} catch (err) {
		return { pulled: 0, acked: 0, errors: [safeNetworkError(err)] };
	}

	const ackIds: string[] = [];
	let deadLettered = 0;
	for (const item of items) {
		try {
			await opts.onEnvelope(item.envelope);
			if (typeof item.id === "string" && item.id) ackIds.push(item.id);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			errors.push(msg);
			const cls = isPermanentPoisonError(err);
			if (cls.permanent && typeof item.id === "string" && item.id) {
				ackIds.push(item.id);
				deadLettered++;
				const rec: DeadLetterRecord = {
					id: item.id,
					at: new Date().toISOString(),
					error: msg.slice(0, 300),
					...(cls.status !== undefined ? { status: cls.status } : {}),
				};
				if (opts.dataDir) appendDeadLetter(opts.dataDir, rec);
				opts.onDeadLetter?.(rec);
			}
		}
	}

	let acked = 0;
	if (ackIds.length > 0) {
		const ackPath = `/mailbox/${encodeURIComponent(opts.identity.userId)}/ack`;
		const ackBody = JSON.stringify({ ids: ackIds });
		const ackRes = await postJson(
			`${relayBase}${ackPath}`,
			ackBody,
			signRelayRequest(opts.identity, "POST", ackPath, Date.now(), sha256Hex(ackBody), host),
			timeoutMs,
		);
		if (ackRes.ok) acked = ackIds.length;
		else errors.push(ackRes.error ?? "릴레이 ACK에 실패했어요");
	}
	return { pulled: items.length, acked, errors, ...(deadLettered > 0 ? { deadLettered } : {}) };
}

export function startNetworkBackgroundSync(deps: NetworkBackgroundSyncDeps): NetworkBackgroundSyncHandle {
	const minPollMs = Math.max(250, deps.minPollMs ?? 15_000);
	const maxPollMs = Math.max(minPollMs, deps.maxPollMs ?? 5 * 60_000);
	const activeMaxPollMs = Math.max(minPollMs, Math.min(maxPollMs, deps.activeMaxPollMs ?? 18_000));
	const effectiveMaxPollMs = () => (deps.isActive?.() ? activeMaxPollMs : maxPollMs);
	let stopped = false;
	let running = false;
	let delayMs = minPollMs;
	let lastRunAt = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const clearTimer = () => { if (timer) { clearTimeout(timer); timer = undefined; } };
	const schedule = (ms: number) => {
		if (stopped) return;
		clearTimer();
		const capped = Math.min(ms, effectiveMaxPollMs());
		timer = setTimeout(() => { timer = undefined; void runCycle(); }, capped);
		if (typeof timer === "object" && timer && "unref" in timer && typeof timer.unref === "function") timer.unref();
	};

	const runCycle = async (): Promise<void> => {
		if (stopped || running) return;
		running = true;
		lastRunAt = Date.now();
		try {
			const relayUrl = deps.getRelayUrl ? deps.getRelayUrl() : resolveEffectiveNetSettings(deps.dataDir).effectiveRelayUrl;
			const hasMesh = meshHelperCounter ? meshHelperCounter(deps.dataDir) > 0 : false;
			if (!existsSync(join(deps.dataDir, "secrets", "net-identity.json")) && !relayUrl && !hasMesh && listOutbox(deps.dataDir).length === 0) {
				delayMs = Math.min(effectiveMaxPollMs(), Math.round(delayMs * 1.6));
				return;
			}
			const identity = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
			const shared = { dataDir: deps.dataDir, identity, timeoutMs: deps.timeoutMs, allowLoopback: deps.allowLoopback, lookup: deps.lookup };
			await flushNetworkOutbox({ ...shared, fallbackRelayUrl: relayUrl });
			let totalPulled = 0;
			const errs: string[] = [];
			if (relayUrl) {
				const pull = await pullRelayInbox({ ...shared, relayUrl, onEnvelope: deps.onEnvelope });
				totalPulled += pull.pulled;
				errs.push(...pull.errors);
			}
			if (meshPuller && hasMesh) {
				const mesh = await meshPuller({ ...shared, onEnvelope: deps.onEnvelope });
				totalPulled += mesh.pulled;
				errs.push(...mesh.errors);
			}
			delayMs = totalPulled > 0 ? minPollMs : Math.min(effectiveMaxPollMs(), Math.round(delayMs * 1.6));
			if (errs.length > 0) deps.onError?.(errs.join("; "));
		} catch (err) {
			deps.onError?.(err instanceof Error ? err.message : String(err));
			delayMs = Math.min(effectiveMaxPollMs(), Math.round(delayMs * 2));
		} finally {
			running = false;
			schedule(delayMs);
		}
	};

	schedule(minPollMs);
	return {
		stop() { stopped = true; clearTimer(); },
		async triggerNow() {
			if (stopped) return;
			clearTimer();
			delayMs = minPollMs;
			await runCycle();
		},
		async triggerDebounced(minGapMs = 5_000): Promise<boolean> {
			if (stopped || running) return false;
			if (Date.now() - lastRunAt < Math.max(0, minGapMs)) return false;
			clearTimer();
			delayMs = minPollMs;
			await runCycle();
			return true;
		},
	};
}

export function createReplayGuard(maxSize = 2000, ttlMs = SEEN_ENVELOPE_TTL_MS): ReplayGuard {
	const seen = new BoundedMap<string, number>(maxSize);
	return {
		has(id: string, now = Date.now()): boolean {
			const exp = seen.get(id);
			if (exp === undefined) return false;
			if (exp <= now) {
				seen.delete(id);
				return false;
			}
			return true;
		},
		record(id: string, now = Date.now()): void {
			for (const [k, exp] of seen) if (exp <= now) seen.delete(k);
			seen.set(id, now + ttlMs);
		},
		checkAndRecord(id: string, now = Date.now()): boolean {
			if (this.has(id, now)) return false;
			this.record(id, now);
			return true;
		},
	};
}

export function createPersistentReplayGuard(dataDir: string, opts?: { maxSize?: number; ttlMs?: number }): ReplayGuard {
	const maxSize = opts?.maxSize ?? 10_000;
	const ttlMs = opts?.ttlMs ?? SEEN_ENVELOPE_TTL_MS;
	const file = netStateFile(dataDir, "seen-envelopes.json");
	const seen = new BoundedMap<string, number>(maxSize);

	const raw = readJsonFile<{ v?: number; entries?: Record<string, number> }>(file, {});
	const bootNow = Date.now();
	if (raw && typeof raw === "object" && raw.entries && typeof raw.entries === "object") {
		for (const [id, exp] of Object.entries(raw.entries)) {
			if (typeof exp === "number" && Number.isFinite(exp) && exp > bootNow) seen.set(id, exp);
		}
	}

	return {
		has(id: string, now = Date.now()): boolean {
			const exp = seen.get(id);
			if (exp === undefined) return false;
			if (exp <= now) {
				seen.delete(id);
				return false;
			}
			return true;
		},
		record(id: string, now = Date.now()): void {
			const entries: Record<string, number> = {};
			for (const [k, exp] of seen) {
				if (exp <= now) seen.delete(k);
				else entries[k] = exp;
			}
			seen.set(id, now + ttlMs);
			entries[id] = now + ttlMs;
			writeJsonFile(file, { v: 1, entries });
		},
		checkAndRecord(id: string, now = Date.now()): boolean {
			if (this.has(id, now)) return false;
			this.record(id, now);
			return true;
		},
	};
}

export function createRateLimiter(maxPerMin = 60, windowMs = 60_000): {
	allow(key: string, now?: number): boolean;
} {
	const buckets = new BoundedMap<string, number[]>(2000, { lru: true });
	return {
		allow(key: string, now = Date.now()): boolean {
			const cutoff = now - windowMs;
			const fresh = (buckets.get(key) ?? []).filter(t => t > cutoff);
			if (fresh.length >= maxPerMin) {
				buckets.set(key, fresh);
				return false;
			}
			fresh.push(now);
			buckets.set(key, fresh);
			return true;
		},
	};
}
