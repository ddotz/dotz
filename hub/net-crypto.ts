import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createPrivateKey,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
	randomBytes,
	randomUUID,
	sign,
	verify,
	type KeyObject,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { isSealed, readSecretFile, writeSecretFile } from "./secretbox.ts";

export type NetEndpoints = {
	directUrl?: string;
	relayUrl?: string;
};

export type NetIdentity = {
	v: 1;
	userId: string;
	displayName: string;
	signPub: string;
	signPriv: string;
	kxPub: string;
	kxPriv: string;
	createdAt: string;
};

export type NetProfile = {
	v: 1;
	userId: string;
	displayName: string;
	signPub: string;
	kxPub: string;
	endpoints: NetEndpoints;
};

export type NetEnvelopeKind =
	| "invite_approved"
	| "a2a_message"
	| "a2a_proposal"
	| "ping"
	| "endpoint_update"
	| "mesh_forward"
	| "mesh_pull"
	| "space_invite"
	| "space_state_op"
	| "space_ui_update"
	| "space_key_rotate"
	| "space_revoked"
	| "space_members_update"
	| "space_snapshot"
	| "space_sync_request"
	| "space_alert"
	| (string & {});

export type NetEnvelope = {
	v: 1 | 2;
	z?: "gzip";
	envelopeId: string;
	from: string;
	to: string;
	kind: NetEnvelopeKind;
	sentAt: number;
	iv: string;
	ct: string;
	tag: string;
	sig: string;
};

export class NetCryptoError extends Error {
	readonly status: number;

	constructor(message: string, status = 400) {
		super(message);
		this.name = "NetCryptoError";
		this.status = status;
	}
}

export const USER_ID_RE = /^dotz:[a-z2-7]{16}$/;

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_MAX_SKEW_MS = 300_000;
const PAIR_INFO = Buffer.from("dotz-net-v1", "utf8");
const GZIP_THRESHOLD_BYTES = 1024;
const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024;
const GZIP_MAGIC = Buffer.from([0x00, 0x44, 0x5a, 0x01]);
const SAFETY_GROUP_MOD = 10_000;
const SAFETY_REJECTION_LIMIT = Math.floor(0x1_0000_0000 / SAFETY_GROUP_MOD) * SAFETY_GROUP_MOD;

export function canonicalJson(v: unknown): string {
	if (v === null || typeof v !== "object") return JSON.stringify(v);
	if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
	const rec = v as Record<string, unknown>;
	const keys = Object.keys(rec).sort();
	const parts: string[] = [];
	for (const k of keys) {
		const val = rec[k];
		if (val === undefined) continue;
		parts.push(`${JSON.stringify(k)}:${canonicalJson(val)}`);
	}
	return `{${parts.join(",")}}`;
}

export function decodeBase64UrlStrict(input: string, label = "base64url"): Buffer {
	if (typeof input !== "string" || input.length === 0 || input.length % 4 === 1 || !BASE64URL_RE.test(input)) {
		throw new NetCryptoError(`${label} 인코딩 형식이 올바르지 않아요`, 400);
	}
	const buf = Buffer.from(input, "base64url");
	if (buf.length === 0 || buf.toString("base64url") !== input) {
		throw new NetCryptoError(`${label} 인코딩 값이 올바르지 않아요`, 400);
	}
	return buf;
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

function importEd25519Public(signPub: string): KeyObject {
	const raw = decodeBase64UrlStrict(signPub, "서명 공개키");
	let key: KeyObject;
	try {
		key = createPublicKey({ key: raw, format: "der", type: "spki" });
	} catch {
		throw new NetCryptoError("Ed25519 공개키 형식이 올바르지 않아요", 400);
	}
	if (key.asymmetricKeyType !== "ed25519") {
		throw new NetCryptoError("Ed25519 공개키가 아니에요", 400);
	}
	return key;
}

function importEd25519Private(signPriv: string): KeyObject {
	const raw = decodeBase64UrlStrict(signPriv, "서명 개인키");
	let key: KeyObject;
	try {
		key = createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
	} catch {
		throw new NetCryptoError("Ed25519 개인키 형식이 올바르지 않아요", 400);
	}
	if (key.asymmetricKeyType !== "ed25519") {
		throw new NetCryptoError("Ed25519 개인키가 아니에요", 400);
	}
	return key;
}

function importX25519Public(kxPub: string): KeyObject {
	const raw = decodeBase64UrlStrict(kxPub, "키교환 공개키");
	let key: KeyObject;
	try {
		key = createPublicKey({ key: raw, format: "der", type: "spki" });
	} catch {
		throw new NetCryptoError("X25519 공개키 형식이 올바르지 않아요", 400);
	}
	if (key.asymmetricKeyType !== "x25519") {
		throw new NetCryptoError("X25519 공개키가 아니에요", 400);
	}
	return key;
}

function importX25519Private(kxPriv: string): KeyObject {
	const raw = decodeBase64UrlStrict(kxPriv, "키교환 개인키");
	let key: KeyObject;
	try {
		key = createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
	} catch {
		throw new NetCryptoError("X25519 개인키 형식이 올바르지 않아요", 400);
	}
	if (key.asymmetricKeyType !== "x25519") {
		throw new NetCryptoError("X25519 개인키가 아니에요", 400);
	}
	return key;
}

export function assertValidPublicKeys(signPub: string, kxPub: string): void {
	importEd25519Public(signPub);
	importX25519Public(kxPub);
}

function identityPath(dataDir: string): string {
	return join(dataDir, "secrets", "net-identity.json");
}

function sanitizeDisplayName(name: string | undefined, fallback = "dotz"): string {
	const cleaned = typeof name === "string" ? name.trim().slice(0, 60) : "";
	return cleaned || fallback;
}

function isStoredIdentity(value: unknown): value is NetIdentity {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return (
		v.v === 1 &&
		typeof v.userId === "string" &&
		USER_ID_RE.test(v.userId) &&
		typeof v.displayName === "string" &&
		typeof v.signPub === "string" &&
		typeof v.signPriv === "string" &&
		typeof v.kxPub === "string" &&
		typeof v.kxPriv === "string" &&
		typeof v.createdAt === "string"
	);
}

function envelopeAad(env: Pick<NetEnvelope, "v" | "z" | "envelopeId" | "from" | "to" | "kind" | "sentAt">): string {
	return canonicalJson([
		"dotz-envelope:v1",
		env.v,
		env.z ?? "",
		env.envelopeId,
		env.from,
		env.to,
		env.kind,
		env.sentAt,
	]);
}

function envelopeSignInput(aad: string, iv: string, ct: string, tag: string): string {
	return canonicalJson(["dotz-envelope-sig:v1", aad, iv, ct, tag]);
}

export function deriveUserId(signPubBase64Url: string): string {
	const raw = decodeBase64UrlStrict(signPubBase64Url, "서명 공개키");
	const digest = createHash("sha256").update(raw).digest();
	return `dotz:${base32Lower(digest).slice(0, 16)}`;
}

export function loadOrCreateIdentity(dataDir: string, defaultName = "dotz"): NetIdentity {
	const file = identityPath(dataDir);
	if (existsSync(file)) {
		try {
			const plain = readSecretFile(file, { strictMode: true });
			const parsed = JSON.parse(plain);
			if (!isStoredIdentity(parsed)) {
				throw new NetCryptoError("네트워크 키 파일 형식이 올바르지 않아요", 500);
			}
			importEd25519Public(parsed.signPub);
			importEd25519Private(parsed.signPriv);
			importX25519Public(parsed.kxPub);
			importX25519Private(parsed.kxPriv);
			if (deriveUserId(parsed.signPub) !== parsed.userId) {
				throw new NetCryptoError("네트워크 키와 사용자 ID가 일치하지 않아요", 500);
			}
			const onDisk = readFileSync(file, "utf8");
			if (!isSealed(onDisk)) {
				writeSecretFile(file, JSON.stringify(parsed, null, 2));
			}
			return parsed;
		} catch (err) {
			if (err instanceof NetCryptoError) throw err;
			throw new NetCryptoError(`네트워크 키 파일을 읽지 못했어요: ${String(err)}`, 500);
		}
	}
	const signPair = generateKeyPairSync("ed25519");
	const kxPair = generateKeyPairSync("x25519");
	const signPub = (signPair.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64url");
	const signPriv = (signPair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64url");
	const kxPub = (kxPair.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64url");
	const kxPriv = (kxPair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64url");
	const identity: NetIdentity = {
		v: 1,
		userId: deriveUserId(signPub),
		displayName: sanitizeDisplayName(defaultName),
		signPub,
		signPriv,
		kxPub,
		kxPriv,
		createdAt: new Date().toISOString(),
	};
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeSecretFile(file, JSON.stringify(identity, null, 2));
	return identity;
}

export function updateIdentityName(dataDir: string, displayName: string): NetIdentity {
	const current = loadOrCreateIdentity(dataDir);
	const nextName = sanitizeDisplayName(displayName, "");
	if (!nextName) {
		throw new NetCryptoError("표시 이름은 1~60자로 입력해 주세요", 400);
	}
	const updated: NetIdentity = { ...current, displayName: nextName };
	const file = identityPath(dataDir);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeSecretFile(file, JSON.stringify(updated, null, 2));
	return updated;
}

export function publicProfile(id: NetIdentity, endpoints: NetEndpoints = {}): NetProfile {
	const clean: NetEndpoints = {};
	if (endpoints.directUrl) clean.directUrl = endpoints.directUrl;
	if (endpoints.relayUrl) clean.relayUrl = endpoints.relayUrl;
	return {
		v: 1,
		userId: id.userId,
		displayName: id.displayName,
		signPub: id.signPub,
		kxPub: id.kxPub,
		endpoints: clean,
	};
}

function canonicalPeerKeyBytes(signPub: string, kxPub?: string): Buffer {
	const signDer = importEd25519Public(signPub).export({ format: "der", type: "spki" }) as Buffer;
	const kxDer = kxPub ? (importX25519Public(kxPub).export({ format: "der", type: "spki" }) as Buffer) : Buffer.alloc(0);
	const hdrSign = Buffer.alloc(2);
	hdrSign.writeUInt16BE(signDer.length, 0);
	const hdrKx = Buffer.alloc(2);
	hdrKx.writeUInt16BE(kxDer.length, 0);
	return Buffer.concat([hdrSign, signDer, hdrKx, kxDer]);
}

export function safetyNumber(signPubA: string, signPubB: string, kxPubA?: string, kxPubB?: string): string {
	const peerA = canonicalPeerKeyBytes(signPubA, kxPubA);
	const peerB = canonicalPeerKeyBytes(signPubB, kxPubB);
	const [first, second] = Buffer.compare(peerA, peerB) <= 0 ? [peerA, peerB] : [peerB, peerA];
	const groups: string[] = [];
	let counter = 0;
	while (groups.length < 6) {
		const ctrBuf = Buffer.alloc(4);
		ctrBuf.writeUInt32BE(counter++, 0);
		const block = createHash("sha512")
			.update(Buffer.from("dotz-safety:v2\0", "utf8"))
			.update(first)
			.update(second)
			.update(ctrBuf)
			.digest();
		for (let offset = 0; offset + 4 <= block.length && groups.length < 6; offset += 4) {
			const word = block.readUInt32BE(offset);
			if (word < SAFETY_REJECTION_LIMIT) {
				groups.push(String(word % SAFETY_GROUP_MOD).padStart(4, "0"));
			}
		}
	}
	return groups.join("-");
}

export function signBytes(signPriv: string, data: Uint8Array | string): string {
	const key = importEd25519Private(signPriv);
	const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
	return sign(null, bytes, key).toString("base64url");
}

export function verifyBytes(signPub: string, data: Uint8Array | string, sig: string): boolean {
	try {
		if (!signPub || !sig) return false;
		const key = importEd25519Public(signPub);
		const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
		const sigBuf = decodeBase64UrlStrict(sig, "서명");
		if (sigBuf.length !== 64) return false;
		return verify(null, bytes, key, sigBuf);
	} catch {
		return false;
	}
}

export function derivePairKey(myKxPriv: string, peerKxPub: string, userA: string, userB: string): Buffer {
	try {
		const privateKey = importX25519Private(myKxPriv);
		const publicKey = importX25519Public(peerKxPub);
		const shared = diffieHellman({ privateKey, publicKey });
		let nonZero = 0;
		for (let i = 0; i < shared.length; i++) nonZero |= shared[i]!;
		if (shared.length !== 32 || nonZero === 0) {
			throw new NetCryptoError("유효하지 않은 키 합의 결과예요", 400);
		}
		const salt = Buffer.from(canonicalJson(["dotz-pair-salt:v1", ...[userA, userB].sort()]), "utf8");
		return Buffer.from(hkdfSync("sha256", shared, salt, PAIR_INFO, 32));
	} catch (err) {
		if (err instanceof NetCryptoError) throw err;
		throw new NetCryptoError(`키 합의에 실패했어요: ${String(err)}`, 400);
	}
}

function encodeEnvelopePlaintext(payload: unknown): { plain: Buffer; v: 1 | 2; z?: "gzip" } {
	const raw = Buffer.from(JSON.stringify(payload), "utf8");
	if (raw.byteLength > GZIP_THRESHOLD_BYTES) {
		const compressed = gzipSync(raw, { level: 6 });
		if (compressed.byteLength + GZIP_MAGIC.byteLength < raw.byteLength) {
			return { plain: Buffer.concat([GZIP_MAGIC, compressed]), v: 2, z: "gzip" };
		}
	}
	return { plain: raw, v: 1 };
}

function decodeEnvelopePlaintext<T>(plainBuf: Buffer, env: NetEnvelope): T {
	let jsonBuf: Buffer;
	const hasMagic =
		plainBuf.byteLength >= GZIP_MAGIC.byteLength &&
		plainBuf[0] === GZIP_MAGIC[0] &&
		plainBuf[1] === GZIP_MAGIC[1] &&
		plainBuf[2] === GZIP_MAGIC[2] &&
		plainBuf[3] === GZIP_MAGIC[3];
	if (hasMagic) {
		jsonBuf = gunzipSync(plainBuf.subarray(GZIP_MAGIC.byteLength), { maxOutputLength: MAX_DECOMPRESSED_BYTES });
	} else if (env.v === 2 && env.z === "gzip") {
		jsonBuf = gunzipSync(plainBuf, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
	} else {
		jsonBuf = plainBuf;
	}
	return JSON.parse(jsonBuf.toString("utf8")) as T;
}

export function sealEnvelope(opts: {
	sender: NetIdentity;
	recipientUserId: string;
	recipientKxPub: string;
	kind: NetEnvelopeKind;
	payload: unknown;
	now?: number;
}): NetEnvelope {
	const envelopeId = randomUUID();
	const sentAt = opts.now ?? Date.now();
	const ivBuf = randomBytes(12);
	const key = derivePairKey(opts.sender.kxPriv, opts.recipientKxPub, opts.sender.userId, opts.recipientUserId);
	const encoded = encodeEnvelopePlaintext(opts.payload);
	const aad = envelopeAad({
		v: encoded.v,
		z: encoded.z,
		envelopeId,
		from: opts.sender.userId,
		to: opts.recipientUserId,
		kind: opts.kind,
		sentAt,
	});
	const cipher = createCipheriv("aes-256-gcm", key, ivBuf);
	cipher.setAAD(Buffer.from(aad, "utf8"));
	const ctBuf = Buffer.concat([cipher.update(encoded.plain), cipher.final()]);
	const tagBuf = cipher.getAuthTag();
	const iv = ivBuf.toString("base64url");
	const ct = ctBuf.toString("base64url");
	const tag = tagBuf.toString("base64url");
	const sig = signBytes(opts.sender.signPriv, envelopeSignInput(aad, iv, ct, tag));
	return {
		v: encoded.v,
		...(encoded.z ? { z: encoded.z } : {}),
		envelopeId,
		from: opts.sender.userId,
		to: opts.recipientUserId,
		kind: opts.kind,
		sentAt,
		iv,
		ct,
		tag,
		sig,
	};
}

export function openEnvelope<T = unknown>(opts: {
	receiver: NetIdentity;
	senderSignPub: string;
	senderKxPub: string;
	envelope: NetEnvelope;
	now?: number;
	maxSkewMs?: number;
}): T {
	const env = opts.envelope;
	if (
		!env ||
		(env.v !== 1 && env.v !== 2) ||
		(env.z !== undefined && env.z !== "gzip") ||
		typeof env.envelopeId !== "string" ||
		!env.envelopeId ||
		env.envelopeId.length > 128 ||
		typeof env.from !== "string" ||
		!USER_ID_RE.test(env.from) ||
		typeof env.to !== "string" ||
		!USER_ID_RE.test(env.to) ||
		typeof env.kind !== "string" ||
		!env.kind ||
		env.kind.length > 64 ||
		typeof env.sentAt !== "number" ||
		!Number.isFinite(env.sentAt) ||
		typeof env.iv !== "string" ||
		typeof env.ct !== "string" ||
		typeof env.tag !== "string" ||
		typeof env.sig !== "string"
	) {
		throw new NetCryptoError("암호화 봉투 형식이 올바르지 않아요", 400);
	}
	if (env.to !== opts.receiver.userId) {
		throw new NetCryptoError("수신자 ID가 일치하지 않아요", 403);
	}
	let senderDerivedId: string;
	try {
		importEd25519Public(opts.senderSignPub);
		senderDerivedId = deriveUserId(opts.senderSignPub);
	} catch {
		throw new NetCryptoError("발신자 서명 키가 올바르지 않아요", 401);
	}
	if (senderDerivedId !== env.from) {
		throw new NetCryptoError("발신자 서명 키와 발신자 ID가 일치하지 않아요", 401);
	}
	const nowMs = opts.now ?? Date.now();
	const maxSkew = opts.maxSkewMs ?? DEFAULT_MAX_SKEW_MS;
	if (Math.abs(nowMs - env.sentAt) > maxSkew) {
		throw new NetCryptoError("메시지 유효 시간이 만료됐어요", 400);
	}
	const ivBuf = decodeBase64UrlStrict(env.iv, "IV");
	const ctBuf = decodeBase64UrlStrict(env.ct, "암호문");
	const tagBuf = decodeBase64UrlStrict(env.tag, "인증 태그");
	if (ivBuf.length !== 12 || tagBuf.length !== 16) {
		throw new NetCryptoError("암호화 파라미터 길이가 올바르지 않아요", 400);
	}
	const aad = envelopeAad(env);
	const ok = verifyBytes(opts.senderSignPub, envelopeSignInput(aad, env.iv, env.ct, env.tag), env.sig);
	if (!ok) {
		throw new NetCryptoError("메시지 서명 검증에 실패했어요", 401);
	}
	const key = derivePairKey(opts.receiver.kxPriv, opts.senderKxPub, opts.receiver.userId, env.from);
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, ivBuf);
		decipher.setAAD(Buffer.from(aad, "utf8"));
		decipher.setAuthTag(tagBuf);
		const plainBuf = Buffer.concat([decipher.update(ctBuf), decipher.final()]);
		return decodeEnvelopePlaintext<T>(plainBuf, env);
	} catch (err) {
		if (err instanceof NetCryptoError) throw err;
		throw new NetCryptoError("메시지 복호화에 실패했어요", 400);
	}
}
