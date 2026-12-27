import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "./atomic.ts";
import {
	assertSafeRemoteOrigin,
	assertSafeRemoteOriginAsync,
	getContact,
	listContacts,
	NetContactError,
	resolveEffectiveNetSettings,
	updateContactEndpoints,
	type NetContact,
	type SafeOriginOpts,
} from "./net-contacts.ts";
import {
	decodeBase64UrlStrict,
	loadOrCreateIdentity,
	sealEnvelope,
	USER_ID_RE,
	type NetEndpoints,
	type NetEnvelope,
	type NetEnvelopeKind,
	type NetIdentity,
} from "./net-crypto.ts";
import { deliverEnvelope, MAX_PULL_RESPONSE_BYTES, readLimitedResponseText, registerMeshDeliverer, registerMeshPuller } from "./net-transport.ts";

export const MAX_MESH_ITEMS = 64;
export const MAX_MESH_PER_TARGET = 16;
export const MESH_TTL_MS = 72 * 3_600_000;
export const MAX_MESH_ITEM_BYTES = 256 * 1024;

const DEFAULT_MESH_TIMEOUT_MS = 5_000;

export type MeshSpoolItem = {
	envelopeId: string;
	fromUserId: string;
	targetUserId: string;
	storedAt: number;
	expiresAt: number;
	envelope: NetEnvelope;
};

export type EndpointUpdatePayload = {
	directUrl?: string;
	relayUrl?: string;
	updatedAt: string;
};

export type MeshDeliveryResult = { ok: true; via: "mesh"; helperId: string } | { ok: false };

export type MeshPullResult = {
	helpersContacted: number;
	pulled: number;
	processed: number;
	errors: string[];
};

function meshSpoolPath(dataDir: string): string {
	return join(dataDir, "network", "mesh-spool.json");
}

function loadMeshSpool(dataDir: string): MeshSpoolItem[] {
	const file = meshSpoolPath(dataDir);
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		return Array.isArray(parsed) ? (parsed as MeshSpoolItem[]) : [];
	} catch {
		return [];
	}
}

function saveMeshSpool(dataDir: string, items: MeshSpoolItem[]): void {
	const file = meshSpoolPath(dataDir);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeAtomic(file, JSON.stringify(items, null, 2), 0o600);
}

function sanitizeEncryptedEnvelope(raw: unknown): NetEnvelope | null {
	if (!raw || typeof raw !== "object") return null;
	const env = raw as Record<string, unknown>;
	if (
		(env.v !== 1 && env.v !== 2) ||
		(env.z !== undefined && env.z !== "gzip") ||
		typeof env.envelopeId !== "string" || !env.envelopeId || env.envelopeId.length > 128 ||
		typeof env.from !== "string" || !USER_ID_RE.test(env.from) ||
		typeof env.to !== "string" || !USER_ID_RE.test(env.to) ||
		typeof env.kind !== "string" || !env.kind || env.kind.length > 64 ||
		env.kind === "mesh_forward" || env.kind === "mesh_pull" ||
		typeof env.sentAt !== "number" || !Number.isFinite(env.sentAt) ||
		typeof env.iv !== "string" || typeof env.ct !== "string" || typeof env.tag !== "string" || typeof env.sig !== "string"
	) {
		return null;
	}
	try {
		const ivBuf = decodeBase64UrlStrict(env.iv, "IV");
		decodeBase64UrlStrict(env.ct, "암호문");
		const tagBuf = decodeBase64UrlStrict(env.tag, "인증 태그");
		const sigBuf = decodeBase64UrlStrict(env.sig, "서명");
		if (ivBuf.length !== 12 || tagBuf.length !== 16 || sigBuf.length !== 64) return null;
	} catch {
		return null;
	}
	return {
		v: env.v,
		...(env.z ? { z: env.z } : {}),
		envelopeId: env.envelopeId,
		from: env.from,
		to: env.to,
		kind: env.kind as NetEnvelopeKind,
		sentAt: env.sentAt,
		iv: env.iv,
		ct: env.ct,
		tag: env.tag,
		sig: env.sig,
	};
}

export function countMeshHelpers(dataDir: string): number {
	return listContacts(dataDir).filter(
		c => c.status === "active" && c.policy.meshRelay === true && Boolean(c.endpoints.directUrl || c.endpoints.relayUrl),
	).length;
}

export function listMeshSpoolSummary(dataDir: string, now?: number): { total: number; targets: number } {
	const nowMs = now ?? Date.now();
	const targets = new Set<string>();
	let total = 0;
	for (const item of loadMeshSpool(dataDir)) {
		if (!item || typeof item.expiresAt !== "number" || item.expiresAt <= nowMs) continue;
		total++;
		if (typeof item.targetUserId === "string" && item.targetUserId) targets.add(item.targetUserId);
	}
	return { total, targets: targets.size };
}

export async function broadcastEndpointUpdate(opts: {
	dataDir: string;
	defaultName?: string;
	endpoints?: NetEndpoints;
	fallbackRelayUrl?: string;
	timeoutMs?: number;
	allowLoopback?: boolean;
	lookup?: SafeOriginOpts["lookup"];
}): Promise<{ attempted: number; delivered: number; queued: number; failed: number }> {
	const effective = resolveEffectiveNetSettings(opts.dataDir);
	const rawDirect = opts.endpoints && "directUrl" in opts.endpoints ? opts.endpoints.directUrl : effective.effectiveDirectUrl;
	const rawRelay = opts.endpoints && "relayUrl" in opts.endpoints ? opts.endpoints.relayUrl : effective.effectiveRelayUrl;
	const safeOpts: SafeOriginOpts = { allowLoopback: opts.allowLoopback };
	const directUrl = typeof rawDirect === "string" && rawDirect.trim()
		? assertSafeRemoteOrigin(rawDirect, { ...safeOpts, label: "직접 연결 주소" })
		: undefined;
	const relayUrl = typeof rawRelay === "string" && rawRelay.trim()
		? assertSafeRemoteOrigin(rawRelay, { ...safeOpts, label: "릴레이 주소" })
		: undefined;
	if (!directUrl && !relayUrl) return { attempted: 0, delivered: 0, queued: 0, failed: 0 };

	const identity = loadOrCreateIdentity(opts.dataDir, opts.defaultName);
	const contacts = listContacts(opts.dataDir).filter(c => c.status === "active");
	const payload: EndpointUpdatePayload = {
		...(directUrl ? { directUrl } : {}),
		...(relayUrl ? { relayUrl } : {}),
		updatedAt: new Date().toISOString(),
	};
	const fallbackRelayUrl = opts.fallbackRelayUrl ?? effective.effectiveRelayUrl;
	let attempted = 0;
	let delivered = 0;
	let queued = 0;
	let failed = 0;

	for (const contact of contacts) {
		attempted++;
		try {
			const envelope = sealEnvelope({
				sender: identity,
				recipientUserId: contact.userId,
				recipientKxPub: contact.kxPub,
				kind: "endpoint_update",
				payload,
			});
			const res = await deliverEnvelope({
				identity,
				contact,
				envelope,
				fallbackRelayUrl,
				timeoutMs: opts.timeoutMs,
				dataDir: opts.dataDir,
				queueOnFailure: true,
				allowLoopback: opts.allowLoopback,
				lookup: opts.lookup,
			});
			if (res.ok) delivered++;
			else if (res.queued) queued++;
			else failed++;
		} catch {
			failed++;
		}
	}
	return { attempted, delivered, queued, failed };
}

export function handleEndpointUpdate(opts: {
	dataDir: string;
	contact: NetContact;
	payload: Record<string, unknown>;
	broadcast?: (ev: unknown) => void;
	allowLoopback?: boolean;
}): NetContact {
	if (opts.contact.status !== "active") throw new NetContactError("활성화된 연락처만 연결 주소를 업데이트할 수 있어요", 403);
	const payload = opts.payload;
	if (!payload || typeof payload !== "object") throw new NetContactError("연결 주소 업데이트 형식이 올바르지 않아요", 400);
	const rawUpdatedAt = payload.updatedAt;
	if (typeof rawUpdatedAt !== "string" || !rawUpdatedAt.trim()) {
		throw new NetContactError("연결 주소 업데이트 시각이 누락됐어요", 400);
	}
	const incomingMs = Date.parse(rawUpdatedAt);
	if (!Number.isFinite(incomingMs)) {
		throw new NetContactError("연결 주소 업데이트 시각 형식이 올바르지 않아요", 400);
	}
	const current = getContact(opts.dataDir, opts.contact.userId) ?? opts.contact;
	if (current.endpointsUpdatedAt) {
		const prevMs = Date.parse(current.endpointsUpdatedAt);
		if (Number.isFinite(prevMs) && incomingMs <= prevMs) return current;
	}
	const safeOpts: SafeOriginOpts = { allowLoopback: opts.allowLoopback };
	const next: NetEndpoints = {};
	let hasField = false;

	if (payload.directUrl !== undefined) {
		if (typeof payload.directUrl !== "string") throw new NetContactError("직접 연결 주소 형식이 올바르지 않아요", 400);
		hasField = true;
		next.directUrl = payload.directUrl.trim() ? assertSafeRemoteOrigin(payload.directUrl, { ...safeOpts, label: "직접 연결 주소" }) : "";
	}
	if (payload.relayUrl !== undefined) {
		if (typeof payload.relayUrl !== "string") throw new NetContactError("릴레이 주소 형식이 올바르지 않아요", 400);
		hasField = true;
		next.relayUrl = payload.relayUrl.trim() ? assertSafeRemoteOrigin(payload.relayUrl, { ...safeOpts, label: "릴레이 주소" }) : "";
	}
	if (!hasField) throw new NetContactError("업데이트할 연결 주소가 없어요", 400);
	const updated = updateContactEndpoints(opts.dataDir, opts.contact.userId, next, {
		...safeOpts,
		endpointsUpdatedAt: new Date(incomingMs).toISOString(),
	});
	opts.broadcast?.({ kind: "net_event", event: "contact_updated", contact: updated });
	return updated;
}

export function storeMeshEnvelope(
	dataDir: string,
	opts: { fromContact: NetContact; targetUserId: string; envelope: unknown; now?: number },
): { stored: boolean; duplicate?: boolean; count: number } {
	if (opts.fromContact.status !== "active" || opts.fromContact.policy.meshRelay !== true) {
		throw new NetContactError("메시 릴레이 권한이 없는 연락처예요", 403);
	}
	if (typeof opts.targetUserId !== "string" || !USER_ID_RE.test(opts.targetUserId)) {
		throw new NetContactError("대상 사용자 ID가 올바르지 않아요", 400);
	}
	const targetContact = getContact(dataDir, opts.targetUserId);
	if (!targetContact || targetContact.status !== "active") {
		throw new NetContactError("활성화된 연락처 대상으로만 메시를 보관할 수 있어요", 403);
	}
	const cleanEnv = sanitizeEncryptedEnvelope(opts.envelope);
	if (!cleanEnv) throw new NetContactError("전달할 암호화 봉투 형식이 올바르지 않아요", 400);
	if (cleanEnv.from !== opts.fromContact.userId || cleanEnv.to !== opts.targetUserId) {
		throw new NetContactError("봉투의 발신자 또는 수신자 정보가 일치하지 않아요", 403);
	}
	if (Buffer.byteLength(JSON.stringify(cleanEnv), "utf8") > MAX_MESH_ITEM_BYTES) {
		throw new NetContactError("메시 릴레이 메시지 크기가 256KB 제한을 넘었어요", 413);
	}

	const nowMs = opts.now ?? Date.now();
	const raw = loadMeshSpool(dataDir);
	const fresh = raw.filter(item => item && typeof item.expiresAt === "number" && item.expiresAt > nowMs);
	if (fresh.some(item => item.envelopeId === cleanEnv.envelopeId)) {
		if (fresh.length !== raw.length) saveMeshSpool(dataDir, fresh);
		return { stored: false, duplicate: true, count: fresh.length };
	}
	if (fresh.filter(item => item.targetUserId === opts.targetUserId).length >= MAX_MESH_PER_TARGET) {
		if (fresh.length !== raw.length) saveMeshSpool(dataDir, fresh);
		throw new NetContactError("대상별 메시 보관 한도를 넘었어요", 429);
	}
	if (fresh.length >= MAX_MESH_ITEMS) {
		if (fresh.length !== raw.length) saveMeshSpool(dataDir, fresh);
		throw new NetContactError("메시 보관함이 가득 찼어요", 507);
	}

	fresh.push({
		envelopeId: cleanEnv.envelopeId,
		fromUserId: opts.fromContact.userId,
		targetUserId: opts.targetUserId,
		storedAt: nowMs,
		expiresAt: nowMs + MESH_TTL_MS,
		envelope: cleanEnv,
	});
	saveMeshSpool(dataDir, fresh);
	return { stored: true, count: fresh.length };
}

export function drainMeshForRecipient(dataDir: string, recipientUserId: string, now?: number): NetEnvelope[] {
	if (typeof recipientUserId !== "string" || !USER_ID_RE.test(recipientUserId)) return [];
	const nowMs = now ?? Date.now();
	const raw = loadMeshSpool(dataDir);
	if (raw.length === 0) return [];
	const matched: NetEnvelope[] = [];
	const remaining: MeshSpoolItem[] = [];
	for (const item of raw) {
		if (!item || typeof item.expiresAt !== "number" || item.expiresAt <= nowMs) continue;
		if (item.targetUserId === recipientUserId) matched.push(item.envelope);
		else remaining.push(item);
	}
	if (remaining.length !== raw.length) saveMeshSpool(dataDir, remaining);
	return matched;
}

export async function deliverViaMeshHelpers(opts: {
	dataDir: string;
	identity: NetIdentity;
	targetContact: Pick<NetContact, "userId" | "endpoints">;
	envelope: NetEnvelope;
	timeoutMs?: number;
	allowLoopback?: boolean;
	lookup?: SafeOriginOpts["lookup"];
}): Promise<MeshDeliveryResult> {
	if (opts.envelope.kind === "mesh_forward" || opts.envelope.kind === "mesh_pull") return { ok: false };
	const helpers = listContacts(opts.dataDir)
		.filter(
			c => c.status === "active" && c.userId !== opts.targetContact.userId && c.policy.meshRelay === true && Boolean(c.endpoints.directUrl || c.endpoints.relayUrl),
		)
		.sort((a, b) => Number(Boolean(b.endpoints.directUrl)) - Number(Boolean(a.endpoints.directUrl)));

	for (const helper of helpers) {
		const wrapped = sealEnvelope({
			sender: opts.identity,
			recipientUserId: helper.userId,
			recipientKxPub: helper.kxPub,
			kind: "mesh_forward",
			payload: { targetUserId: opts.targetContact.userId, envelope: opts.envelope },
		});
		const res = await deliverEnvelope({
			identity: opts.identity,
			contact: helper,
			envelope: wrapped,
			timeoutMs: opts.timeoutMs,
			queueOnFailure: false,
			allowLoopback: opts.allowLoopback,
			lookup: opts.lookup,
		});
		if (res.ok) return { ok: true, via: "mesh", helperId: helper.userId };
	}
	return { ok: false };
}

export async function pullFromMeshHelpers(opts: {
	dataDir: string;
	identity?: NetIdentity;
	defaultName?: string;
	onEnvelope: (env: NetEnvelope) => Promise<void> | void;
	timeoutMs?: number;
	allowLoopback?: boolean;
	lookup?: SafeOriginOpts["lookup"];
}): Promise<MeshPullResult> {
	const identity = opts.identity ?? loadOrCreateIdentity(opts.dataDir, opts.defaultName);
	const timeoutMs = opts.timeoutMs ?? DEFAULT_MESH_TIMEOUT_MS;
	const helpers = listContacts(opts.dataDir).filter(c => c.status === "active" && c.policy.meshRelay === true && Boolean(c.endpoints.directUrl));
	let helpersContacted = 0;
	let pulled = 0;
	let processed = 0;
	const errors: string[] = [];

	for (const helper of helpers) {
		let helperBase: string;
		try {
			helperBase = await assertSafeRemoteOriginAsync(helper.endpoints.directUrl!, {
				allowLoopback: opts.allowLoopback,
				lookup: opts.lookup,
				label: "메시 헬퍼 주소",
			});
		} catch (err) {
			errors.push(err instanceof Error ? err.message : "메시 헬퍼 주소가 올바르지 않아요");
			continue;
		}
		const pullEnv = sealEnvelope({
			sender: identity,
			recipientUserId: helper.userId,
			recipientKxPub: helper.kxPub,
			kind: "mesh_pull",
			payload: { requestedAt: new Date().toISOString() },
		});
		helpersContacted++;
		let items: unknown[] = [];
		try {
			const res = await fetch(`${helperBase}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(pullEnv),
				redirect: "error",
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!res.ok) {
				try { await res.body?.cancel(); } catch (cancelErr) { void cancelErr; }
				errors.push(`메시 수신 실패 (HTTP ${res.status})`);
				continue;
			}
			const parsed = JSON.parse(await readLimitedResponseText(res, MAX_PULL_RESPONSE_BYTES)) as { items?: unknown[] };
			items = Array.isArray(parsed?.items) ? parsed.items.slice(0, MAX_MESH_ITEMS) : [];
		} catch (err) {
			errors.push(
				err instanceof Error && err.message === "응답 크기가 제한을 넘었어요"
					? err.message
					: err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
						? "메시 요청 시간이 초과됐어요"
						: "메시 헬퍼 연결에 실패했어요",
			);
			continue;
		}
		for (const rawItem of items) {
			const env = sanitizeEncryptedEnvelope(rawItem);
			if (!env || env.to !== identity.userId) {
				errors.push("수신한 메시 봉투 형식이 올바르지 않아요");
				continue;
			}
			pulled++;
			try {
				await opts.onEnvelope(env);
				processed++;
			} catch (err) {
				errors.push(err instanceof Error ? err.message : String(err));
			}
		}
	}
	return { helpersContacted, pulled, processed, errors };
}

export function handleInboundMeshEnvelope(opts: {
	dataDir: string;
	contact: NetContact;
	envelope: NetEnvelope;
	payload: Record<string, unknown>;
	broadcast: (ev: unknown) => void;
}): Record<string, unknown> | undefined {
	if (opts.envelope.kind === "endpoint_update") {
		handleEndpointUpdate({ dataDir: opts.dataDir, contact: opts.contact, payload: opts.payload, broadcast: opts.broadcast });
		return { ok: true };
	}
	if (opts.envelope.kind === "mesh_forward") {
		const targetUserId = typeof opts.payload?.targetUserId === "string" ? opts.payload.targetUserId : "";
		storeMeshEnvelope(opts.dataDir, { fromContact: opts.contact, targetUserId, envelope: opts.payload?.envelope });
		return { ok: true };
	}
	if (opts.envelope.kind === "mesh_pull") {
		return { ok: true, items: drainMeshForRecipient(opts.dataDir, opts.contact.userId) };
	}
	return undefined;
}

registerMeshDeliverer(deliverViaMeshHelpers);
registerMeshPuller(pullFromMeshHelpers, countMeshHelpers);
