const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_MAX_MAILBOX_ITEMS = 200;
const DEFAULT_MAX_ITEMS_PER_SENDER = 40;
const ITEM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SKEW_MS = 300_000;
const NONCE_TTL_MS = MAX_SKEW_MS * 2;
const MAX_NONCE_CACHE = 4096;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const UID_RE = /^dotz:[a-z2-7]{16}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ITEM_PREFIX = "item:";
const NONCE_PREFIX = "nonce:";

export type StoredMailboxItem = {
	id: string;
	senderUid: string;
	envelope: unknown;
	receivedAt: number;
	expiresAt: number;
};

interface MailboxStore {
	listItems(uid: string): Promise<StoredMailboxItem[]>;
	putItem(uid: string, item: StoredMailboxItem): Promise<void>;
	deleteItems(uid: string, ids: string[]): Promise<number>;
	hasNonce(uid: string, nonceKey: string, nowMs: number): Promise<boolean>;
	recordNonce(uid: string, nonceKey: string, expiresAt: number, nowMs: number): Promise<void>;
	scheduleCleanup?(uid: string, nowMs: number): Promise<void>;
}

export interface DurableObjectStorageLike {
	get<T>(key: string): Promise<T | undefined>;
	put(key: string, value: unknown): Promise<void>;
	delete(key: string | string[]): Promise<boolean | number>;
	list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>;
	setAlarm?(scheduledTime: number | Date): Promise<void>;
	deleteAlarm?(): Promise<void>;
}

export interface DurableObjectStateLike {
	storage: DurableObjectStorageLike;
}

interface DurableObjectStubLike {
	fetch(request: Request): Promise<Response>;
}

interface DurableObjectNamespaceLike {
	idFromName(name: string): unknown;
	get(id: unknown): DurableObjectStubLike;
}

export interface RelayEnv {
	MAILBOX: DurableObjectNamespaceLike;
}

export type RelayHandlerOpts = {
	now?: () => number;
	maxMailboxItems?: number;
	maxItemsPerSender?: number;
};

function relayJson(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

function base64UrlToBytes(input: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]+$/.test(input) || input.length % 4 === 1) {
		throw new Error("invalid base64url");
	}
	const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
	const binary = atob(padded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

function base32Lower(bytes: Uint8Array): string {
	let bits = 0;
	let value = 0;
	let out = "";
	for (const b of bytes) {
		value = (value << 8) | b;
		bits += 8;
		while (bits >= 5) {
			out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) {
		out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
	}
	return out;
}

async function sha256Bytes(bytes: Uint8Array): Promise<Uint8Array> {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const digest = await crypto.subtle.digest("SHA-256", copy);
	return new Uint8Array(digest);
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await sha256Bytes(new TextEncoder().encode(text));
	let hex = "";
	for (const b of digest) {
		hex += b.toString(16).padStart(2, "0");
	}
	return hex;
}

async function deriveUserIdWeb(signPubBase64Url: string): Promise<string> {
	const raw = base64UrlToBytes(signPubBase64Url);
	const digest = await sha256Bytes(raw);
	return `dotz:${base32Lower(digest).slice(0, 16)}`;
}

async function verifySignedHeaders(
	req: Request,
	url: URL,
	targetUid: string,
	bodyText: string,
	store: MailboxStore,
	nowMs: number,
	deferNonceRecord = false,
): Promise<{ ok: true; uid: string; nonceKey: string } | { ok: false; status: number; error: string }> {
	const uid = req.headers.get("x-dotz-net-uid") ?? "";
	const pub = req.headers.get("x-dotz-net-pub") ?? "";
	const tsRaw = req.headers.get("x-dotz-net-ts") ?? "";
	const nonce = req.headers.get("x-dotz-net-nonce") ?? "";
	const sig = req.headers.get("x-dotz-net-sig") ?? "";
	if (!uid || !pub || !tsRaw || !nonce || !sig) {
		return { ok: false, status: 401, error: "서명 헤더가 누락됐어요" };
	}
	if (!UID_RE.test(uid)) {
		return { ok: false, status: 401, error: "발신자 ID 형식이 올바르지 않아요" };
	}
	if (!NONCE_RE.test(nonce)) {
		return { ok: false, status: 401, error: "요청 nonce 형식이 올바르지 않아요" };
	}
	const ts = Number(tsRaw);
	if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > MAX_SKEW_MS) {
		return { ok: false, status: 401, error: "요청 타임스탬프가 유효하지 않아요" };
	}
	try {
		const derived = await deriveUserIdWeb(pub);
		if (derived !== uid) {
			return { ok: false, status: 401, error: "서명 키와 사용자 ID가 일치하지 않아요" };
		}
		const pubBytes = base64UrlToBytes(pub);
		const sigBytes = base64UrlToBytes(sig);
		const pubCopy = new Uint8Array(pubBytes.byteLength);
		pubCopy.set(pubBytes);
		const sigCopy = new Uint8Array(sigBytes.byteLength);
		sigCopy.set(sigBytes);
		const key = await crypto.subtle.importKey("spki", pubCopy, { name: "Ed25519" }, false, ["verify"]);
		const bodyHash = await sha256Hex(bodyText);
		const host = url.host.toLowerCase();
		const canonical = `dotz-relay:v1|${host}|${nonce}|${req.method.toUpperCase()}|${url.pathname}|${tsRaw}|${bodyHash}`;
		const valid = await crypto.subtle.verify("Ed25519", key, sigCopy, new TextEncoder().encode(canonical));
		if (!valid) {
			return { ok: false, status: 401, error: "Ed25519 서명 검증에 실패했어요" };
		}
		const nonceKey = `${derived}:${nonce}`;
		if (await store.hasNonce(targetUid, nonceKey, nowMs)) {
			return { ok: false, status: 401, error: "이미 사용된 요청 nonce예요" };
		}
		if (!deferNonceRecord) {
			await store.recordNonce(targetUid, nonceKey, nowMs + NONCE_TTL_MS, nowMs);
			await store.scheduleCleanup?.(targetUid, nowMs);
		}
		return { ok: true, uid: derived, nonceKey };
	} catch {
		return { ok: false, status: 401, error: "서명을 검증하지 못했어요" };
	}
}

async function readBoundedText(req: Request): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
	const contentLen = Number(req.headers.get("content-length") ?? "0");
	if (Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES) {
		return { ok: false, status: 413, error: "요청 본문이 256KB 제한을 넘었어요" };
	}
	if (!req.body) {
		return { ok: true, text: "" };
	}
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > MAX_BODY_BYTES) {
				try {
					await reader.cancel();
				} catch (err) {
					void err;
				}
				return { ok: false, status: 413, error: "요청 본문이 256KB 제한을 넘었어요" };
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { ok: true, text: new TextDecoder().decode(out) };
}

function validateEnvelopeOwnership(envelope: unknown, authUid: string, targetUid: string): boolean {
	if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return false;
	const rec = envelope as Record<string, unknown>;
	if (rec.kind === "invite_accept") {
		const reqObj = rec.req as Record<string, unknown> | undefined;
		if (!reqObj || typeof reqObj !== "object" || Array.isArray(reqObj)) return false;
		const fromObj = reqObj.from as Record<string, unknown> | undefined;
		if (!fromObj || typeof fromObj !== "object" || Array.isArray(fromObj)) return false;
		return fromObj.userId === authUid && reqObj.v === 1 && typeof reqObj.nonce === "string" && typeof reqObj.sig === "string";
	}
	return rec.from === authUid && rec.to === targetUid;
}

async function handleMailboxRequest(
	req: Request,
	store: MailboxStore,
	opts?: RelayHandlerOpts,
): Promise<Response> {
	const nowFn = opts?.now ?? Date.now;
	const maxItems = opts?.maxMailboxItems ?? DEFAULT_MAX_MAILBOX_ITEMS;
	const maxPerSender = opts?.maxItemsPerSender ?? DEFAULT_MAX_ITEMS_PER_SENDER;
	const url = new URL(req.url);
	if (req.method === "GET" && url.pathname === "/health") {
		return relayJson({ ok: true, kind: "dotz-net-relay" });
	}
	const match = /^\/mailbox\/([^/]+)\/(push|pull|ack)$/.exec(url.pathname);
	if (!match) {
		return relayJson({ error: "not found" }, 404);
	}
	let targetUid: string;
	try {
		targetUid = decodeURIComponent(match[1]!);
	} catch {
		return relayJson({ error: "수신자 ID가 올바르지 않아요" }, 400);
	}
	if (!UID_RE.test(targetUid)) {
		return relayJson({ error: "수신자 ID 형식이 올바르지 않아요" }, 400);
	}
	const action = match[2]!;
	const nowMs = nowFn();

	if (action === "push") {
		if (req.method !== "POST") return relayJson({ error: "method not allowed" }, 405);
		const ct = (req.headers.get("content-type") ?? "").toLowerCase();
		if (!ct.includes("application/json")) return relayJson({ error: "application/json 형식만 허용해요" }, 415);
		const body = await readBoundedText(req);
		if (!body.ok) return relayJson({ error: body.error }, body.status);
		let envelope: unknown;
		try {
			envelope = JSON.parse(body.text);
		} catch {
			return relayJson({ error: "JSON 형식이 올바르지 않아요" }, 400);
		}
		const auth = await verifySignedHeaders(req, url, targetUid, body.text, store, nowMs, true);
		if (!auth.ok) return relayJson({ error: auth.error }, auth.status);
		if (!validateEnvelopeOwnership(envelope, auth.uid, targetUid)) {
			return relayJson({ error: "봉투의 발신자 또는 수신자 정보가 일치하지 않아요" }, 403);
		}
		const all = await store.listItems(targetUid);
		const expiredIds: string[] = [];
		const live: StoredMailboxItem[] = [];
		for (const item of all) {
			if (item.expiresAt <= nowMs) expiredIds.push(item.id);
			else live.push(item);
		}
		if (expiredIds.length > 0) {
			await store.deleteItems(targetUid, expiredIds);
		}
		if (live.length >= maxItems) {
			return relayJson({ error: "메일함이 가득 찼어요" }, 507);
		}
		const senderCount = live.filter(item => item.senderUid === auth.uid).length;
		if (senderCount >= maxPerSender) {
			return relayJson({ error: "발신자별 보관 한도를 넘었어요" }, 429);
		}
		await store.recordNonce(targetUid, auth.nonceKey, nowMs + NONCE_TTL_MS, nowMs);
		const id = crypto.randomUUID();
		await store.putItem(targetUid, {
			id,
			senderUid: auth.uid,
			envelope,
			receivedAt: nowMs,
			expiresAt: nowMs + ITEM_TTL_MS,
		});
		await store.scheduleCleanup?.(targetUid, nowMs);
		return relayJson({ ok: true, id }, 201);
	}

	if (action === "pull") {
		if (req.method !== "GET") return relayJson({ error: "method not allowed" }, 405);
		const auth = await verifySignedHeaders(req, url, targetUid, "", store, nowMs);
		if (!auth.ok) return relayJson({ error: auth.error }, auth.status);
		if (auth.uid !== targetUid) {
			return relayJson({ error: "본인의 메일함만 조회할 수 있어요" }, 403);
		}
		const all = await store.listItems(targetUid);
		const expiredIds: string[] = [];
		const live: StoredMailboxItem[] = [];
		for (const item of all) {
			if (item.expiresAt <= nowMs) expiredIds.push(item.id);
			else live.push(item);
		}
		if (expiredIds.length > 0) {
			await store.deleteItems(targetUid, expiredIds);
		}
		live.sort((a, b) => a.receivedAt - b.receivedAt);
		return relayJson({ ok: true, items: live });
	}

	if (action === "ack") {
		if (req.method !== "POST") return relayJson({ error: "method not allowed" }, 405);
		const body = await readBoundedText(req);
		if (!body.ok) return relayJson({ error: body.error }, body.status);
		const auth = await verifySignedHeaders(req, url, targetUid, body.text, store, nowMs);
		if (!auth.ok) return relayJson({ error: auth.error }, auth.status);
		if (auth.uid !== targetUid) {
			return relayJson({ error: "본인의 메일함만 비울 수 있어요" }, 403);
		}
		let parsed: { ids?: unknown };
		try {
			parsed = JSON.parse(body.text) as { ids?: unknown };
		} catch {
			return relayJson({ error: "JSON 형식이 올바르지 않아요" }, 400);
		}
		const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
		const deleted = await store.deleteItems(targetUid, ids);
		await store.scheduleCleanup?.(targetUid, nowMs);
		return relayJson({ ok: true, deleted });
	}

	return relayJson({ error: "not found" }, 404);
}

export function createRelayHandler(opts?: RelayHandlerOpts): (req: Request) => Promise<Response> {
	const boxes = new Map<string, Map<string, StoredMailboxItem>>();
	const nonces = new Map<string, Map<string, number>>();
	const store: MailboxStore = {
		async listItems(uid) {
			const box = boxes.get(uid);
			return box ? [...box.values()] : [];
		},
		async putItem(uid, item) {
			let box = boxes.get(uid);
			if (!box) {
				box = new Map();
				boxes.set(uid, box);
			}
			box.set(item.id, item);
		},
		async deleteItems(uid, ids) {
			const box = boxes.get(uid);
			if (!box) return 0;
			let deleted = 0;
			for (const id of ids) {
				if (box.delete(id)) deleted++;
			}
			if (box.size === 0) boxes.delete(uid);
			return deleted;
		},
		async hasNonce(uid, nonceKey, nowMs) {
			const cache = nonces.get(uid);
			if (!cache) return false;
			const exp = cache.get(nonceKey);
			if (exp === undefined) return false;
			if (exp <= nowMs) {
				cache.delete(nonceKey);
				return false;
			}
			return true;
		},
		async recordNonce(uid, nonceKey, expiresAt, nowMs) {
			let cache = nonces.get(uid);
			if (!cache) {
				cache = new Map();
				nonces.set(uid, cache);
			}
			for (const [k, exp] of cache) {
				if (exp <= nowMs) cache.delete(k);
			}
			while (cache.size >= MAX_NONCE_CACHE) {
				const first = cache.keys().next();
				if (first.done) break;
				cache.delete(first.value);
			}
			cache.set(nonceKey, expiresAt);
		},
	};
	return (req: Request) => handleMailboxRequest(req, store, opts);
}

async function deleteKeyBatches(storage: DurableObjectStorageLike, keys: string[]): Promise<number> {
	let total = 0;
	for (let i = 0; i < keys.length; i += 128) {
		const chunk = keys.slice(i, i + 128);
		const res = await storage.delete(chunk);
		total += typeof res === "number" ? res : res ? chunk.length : 0;
	}
	return total;
}

export class MailboxDO {
	private readonly storage: DurableObjectStorageLike;
	private readonly nowFn: () => number;
	private readonly maxNonceCache: number;

	constructor(state: DurableObjectStateLike, opts?: { now?: () => number; maxNonceCache?: number }) {
		this.storage = state.storage;
		this.nowFn = opts?.now ?? Date.now;
		this.maxNonceCache = opts?.maxNonceCache ?? MAX_NONCE_CACHE;
	}

	private async syncAlarm(nowMs: number): Promise<void> {
		let earliest = Number.POSITIVE_INFINITY;
		const items = await this.storage.list<StoredMailboxItem>({ prefix: ITEM_PREFIX });
		for (const item of items.values()) {
			if (item.expiresAt < earliest) earliest = item.expiresAt;
		}
		const nonces = await this.storage.list<number>({ prefix: NONCE_PREFIX });
		for (const exp of nonces.values()) {
			if (exp < earliest) earliest = exp;
		}
		if (Number.isFinite(earliest)) {
			await this.storage.setAlarm?.(Math.max(nowMs + 1000, earliest));
		} else {
			await this.storage.deleteAlarm?.();
		}
	}

	async alarm(): Promise<void> {
		const nowMs = this.nowFn();
		const expiredKeys: string[] = [];
		const items = await this.storage.list<StoredMailboxItem>({ prefix: ITEM_PREFIX });
		for (const [k, item] of items) {
			if (item.expiresAt <= nowMs) expiredKeys.push(k);
		}
		const nonces = await this.storage.list<number>({ prefix: NONCE_PREFIX });
		for (const [k, exp] of nonces) {
			if (exp <= nowMs) expiredKeys.push(k);
		}
		if (expiredKeys.length > 0) {
			await deleteKeyBatches(this.storage, expiredKeys);
		}
		await this.syncAlarm(nowMs);
	}

	async fetch(req: Request): Promise<Response> {
		const store: MailboxStore = {
			listItems: async () => {
				const map = await this.storage.list<StoredMailboxItem>({ prefix: ITEM_PREFIX });
				return [...map.values()];
			},
			putItem: async (_uid, item) => {
				await this.storage.put(`${ITEM_PREFIX}${item.id}`, item);
			},
			deleteItems: async (_uid, ids) => {
				if (ids.length === 0) return 0;
				const unique = [...new Set(ids)];
				const keys = unique.map(id => `${ITEM_PREFIX}${id}`);
				return deleteKeyBatches(this.storage, keys);
			},
			hasNonce: async (_uid, nonceKey, nowMs) => {
				const exp = await this.storage.get<number>(`${NONCE_PREFIX}${nonceKey}`);
				if (exp === undefined) return false;
				if (exp <= nowMs) {
					await this.storage.delete(`${NONCE_PREFIX}${nonceKey}`);
					return false;
				}
				return true;
			},
			recordNonce: async (_uid, nonceKey, expiresAt, nowMs) => {
				const existing = await this.storage.list<number>({ prefix: NONCE_PREFIX });
				const expired: string[] = [];
				const live: Array<[string, number]> = [];
				for (const [k, exp] of existing) {
					if (exp <= nowMs) expired.push(k);
					else live.push([k, exp]);
				}
				if (expired.length > 0) await deleteKeyBatches(this.storage, expired);
				if (live.length >= this.maxNonceCache) {
					live.sort((a, b) => a[1] - b[1]);
					const dropCount = live.length - this.maxNonceCache + 1;
					await deleteKeyBatches(this.storage, live.slice(0, dropCount).map(([k]) => k));
				}
				await this.storage.put(`${NONCE_PREFIX}${nonceKey}`, expiresAt);
			},
			scheduleCleanup: async (_uid, nowMs) => {
				await this.syncAlarm(nowMs);
			},
		};
		return handleMailboxRequest(req, store, { now: this.nowFn });
	}
}

export default {
	async fetch(req: Request, env: RelayEnv): Promise<Response> {
		const url = new URL(req.url);
		if (req.method === "GET" && url.pathname === "/health") {
			return relayJson({ ok: true, kind: "dotz-net-relay" });
		}
		const match = /^\/mailbox\/([^/]+)\/(push|pull|ack)$/.exec(url.pathname);
		if (!match) {
			return relayJson({ error: "not found" }, 404);
		}
		let uid: string;
		try {
			uid = decodeURIComponent(match[1]!);
		} catch {
			return relayJson({ error: "수신자 ID가 올바르지 않아요" }, 400);
		}
		if (!UID_RE.test(uid)) {
			return relayJson({ error: "수신자 ID 형식이 올바르지 않아요" }, 400);
		}
		const stub = env.MAILBOX.get(env.MAILBOX.idFromName(uid));
		return stub.fetch(req);
	},
};
