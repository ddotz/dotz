import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { writeAtomic } from "./atomic.ts";
import { cfg } from "./config.ts";
import {
	assertValidPublicKeys, canonicalJson, deriveUserId, loadOrCreateIdentity, publicProfile,
	safetyNumber, signBytes, updateIdentityName, USER_ID_RE, verifyBytes, type NetEndpoints, type NetProfile,
} from "./net-crypto.ts";
import { cfBase, webBase } from "./weblink.ts";

export type RelationPreset = "family" | "friend" | "colleague" | "custom";

export type SharePolicy = {
	preset: RelationPreset;
	availability: boolean;
	preferences: boolean;
	sharedSpaces: boolean;
	customNotes: string;
	autoReply: boolean;
	askBeforeCommit: boolean;
	meshRelay?: boolean;
};

export type ContactStatus = "pending_in" | "pending_out" | "active" | "blocked";

export type InviteSpaceRef = { id: string; title: string; role: "editor" | "viewer" };

export type NetContact = {
	userId: string; displayName: string; signPub: string; kxPub: string;
	endpoints: NetEndpoints; endpointsUpdatedAt?: string; status: ContactStatus;
	safetyNumber: string; verified?: boolean; verifiedAt?: string;
	pendingSpace?: InviteSpaceRef; policy: SharePolicy; createdAt: string; updatedAt: string;
};

export type NetInviteRecord = {
	nonce: string; createdAt: string; expiresAt: string; code?: string;
	shortUrl?: string; shortId?: string; shortRevokeToken?: string;
	usedBy?: string; usedByName?: string; usedAt?: string; note?: string; space?: InviteSpaceRef;
};

export type NetInviteStatus = "active" | "used" | "expired";

export type SignedInvite = {
	v: 1; nonce: string; expiresAt: string; profile: NetProfile; note?: string; space?: InviteSpaceRef; sig: string;
};

export type InviteAcceptRequest = { v: 1; nonce: string; from: NetProfile; sentAt: number; sig: string };

export type NetSettings = {
	displayName?: string; directUrl?: string; relayUrl?: string; relayOrigin?: "manual" | "auto";
	peerRelayUrl?: string; autoTunnel?: boolean; inviteUrlBase?: string;
};

export type EndpointSource = "manual" | "auto" | "none";

export type EffectiveNetSettings = {
	displayName?: string; directUrl?: string; relayUrl?: string; inviteUrlBase?: string;
	effectiveDirectUrl?: string; effectiveRelayUrl?: string; effectiveInviteUrlBase: string;
	directSource: EndpointSource; relaySource: EndpointSource; ready: boolean;
};

export type AutoDirectOpts = {
	dataDir?: string; webBaseUrl?: string; cloudflareHostname?: string; publicUrl?: string; allowLoopback?: boolean;
};

export type SafeOriginOpts = {
	allowLoopback?: boolean; label?: string;
	lookup?: (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family: number }>>;
};

export class NetContactError extends Error {
	readonly status: number;
	readonly code?: string;

	constructor(message: string, status = 400, code?: string) {
		super(message);
		this.name = "NetContactError";
		this.status = status;
		this.code = code;
	}
}

const INVITE_PREFIX = "dotz-invite:v1:";
export const DEFAULT_INVITE_URL_BASE = "https://dotz-1fv.pages.dev/invite/";
const INVITE_RETENTION_MS = 30 * 24 * 3_600_000;
const INVITE_TOKEN_RE = /dotz-invite:v1:[A-Za-z0-9_-]+/;
const INVITE_ENCODED_RE = /dotz-invite%3Av1%3A[A-Za-z0-9_-]+/i;
const INVITE_V1_RE = /(?:^|[\s#?&=])v1\.([A-Za-z0-9_-]{16,})(?![A-Za-z0-9_.-])/;
const INVITE_V1_ENC_RE = /%23v1\.([A-Za-z0-9_-]{16,})(?![A-Za-z0-9_.-])/i;
const ACCEPT_MAX_SKEW_MS = 300_000;
const PRESETS = new Set<RelationPreset>(["family", "friend", "colleague", "custom"]);
const BLOCKED_HOST_SUFFIXES = [".local", ".internal", ".home.arpa", ".lan", ".localdomain"];

const PRESET_MAP: Record<RelationPreset, Omit<SharePolicy, "preset" | "preferences" | "customNotes" | "askBeforeCommit">> = {
	family: { availability: true, sharedSpaces: true, autoReply: true, meshRelay: true },
	friend: { availability: true, sharedSpaces: true, autoReply: true, meshRelay: false },
	colleague: { availability: true, sharedSpaces: true, autoReply: false, meshRelay: false },
	custom: { availability: false, sharedSpaces: false, autoReply: false, meshRelay: false },
};

const netFile = (dataDir: string, name: string): string => join(dataDir, "network", name);

function loadJsonState<T>(file: string, fallback: T): T {
	if (!existsSync(file)) return fallback;
	try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return fallback; }
}

function saveJsonState(file: string, data: unknown): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeAtomic(file, JSON.stringify(data, null, 2), 0o600);
}

function isLoopbackAllowed(opts?: SafeOriginOpts): boolean {
	if (opts?.allowLoopback === false) return false;
	return opts?.allowLoopback === true || process.env.DOTZ_NET_ALLOW_LOOPBACK === "1";
}

function parseIpv4Bytes(ip: string): [number, number, number, number] | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const nums: number[] = [];
	for (const p of parts) {
		if (!/^\d{1,3}$/.test(p)) return null;
		const n = Number(p);
		if (n < 0 || n > 255) return null;
		nums.push(n);
	}
	return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4Bytes(a: number, b: number, c: number, d: number, allowLoopback: boolean): boolean {
	if (a === 0 || a === 10 || a >= 224) return true;
	if (a === 127) return !allowLoopback;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) return true;
	if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
	if (a === 203 && b === 0 && c === 113) return true;
	return a === 255 && b === 255 && c === 255 && d === 255;
}

function parseIpv6Groups(raw: string): number[] | null {
	const ip = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
	if (!ip || ip.includes("%")) return null;
	let work = ip;
	const lastColon = work.lastIndexOf(":");
	if (lastColon >= 0 && work.slice(lastColon + 1).includes(".")) {
		const v4 = parseIpv4Bytes(work.slice(lastColon + 1));
		if (!v4) return null;
		work = `${work.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
	}
	const halves = work.split("::");
	if (halves.length > 2) return null;
	const parsePart = (segment: string): number[] | null => {
		if (!segment) return [];
		const out: number[] = [];
		for (const t of segment.split(":")) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(t)) return null;
			out.push(Number.parseInt(t, 16));
		}
		return out;
	};
	const left = parsePart(halves[0]!);
	if (!left) return null;
	if (halves.length === 1) return left.length === 8 ? left : null;
	const right = parsePart(halves[1]!);
	if (!right) return null;
	const missing = 8 - (left.length + right.length);
	return missing >= 1 ? [...left, ...new Array<number>(missing).fill(0), ...right] : null;
}

function isBlockedIpv6Groups(g: number[], allowLoopback: boolean): boolean {
	const zero5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
	if (zero5 && g[5] === 0 && g[6] === 0 && g[7] === 0) return true;
	if (zero5 && g[5] === 0 && g[6] === 0 && g[7] === 1) return !allowLoopback;
	if (zero5 && g[5] === 0xffff) {
		return isBlockedIpv4Bytes((g[6]! >>> 8) & 0xff, g[6]! & 0xff, (g[7]! >>> 8) & 0xff, g[7]! & 0xff, allowLoopback);
	}
	if (zero5 && g[5] === 0) return true;
	if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
	if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)) return true;
	if (g[0] === 0x2002) {
		return isBlockedIpv4Bytes((g[1]! >>> 8) & 0xff, g[1]! & 0xff, (g[2]! >>> 8) & 0xff, g[2]! & 0xff, allowLoopback);
	}
	if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true;
	if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
	return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0 || (g[0]! & 0xff00) === 0xff00;
}

export function isBlockedIp(ip: string, allowLoopback = false): boolean {
	const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
	if (!bare || bare.includes("%")) return true;
	const v4 = parseIpv4Bytes(bare);
	if (v4) return isBlockedIpv4Bytes(v4[0], v4[1], v4[2], v4[3], allowLoopback);
	const v6 = parseIpv6Groups(bare);
	return v6 ? isBlockedIpv6Groups(v6, allowLoopback) : true;
}

function normalizeBareHost(hostname: string): string {
	return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

function isLoopbackHost(hostname: string): boolean {
	const bare = normalizeBareHost(hostname);
	if (bare === "localhost" || bare.endsWith(".localhost")) return true;
	const v4 = parseIpv4Bytes(bare);
	if (v4) return v4[0] === 127;
	const v6 = parseIpv6Groups(bare);
	if (!v6) return false;
	const zero5 = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0;
	if (zero5 && v6[5] === 0 && v6[6] === 0 && v6[7] === 1) return true;
	return zero5 && v6[5] === 0xffff && ((v6[6]! >>> 8) & 0xff) === 127;
}

export function assertSafeRemoteOrigin(raw: string, opts?: SafeOriginOpts): string {
	const label = opts?.label ?? "원격 주소";
	if (typeof raw !== "string" || !raw.trim()) throw new NetContactError(`${label}가 비어 있어요`, 400);
	const trimmed = raw.trim();
	if (/[\u0000-\u001f\u007f]/.test(trimmed) || /(?:^|\/)\.\.(?:\/|$)|%2e%2e/i.test(trimmed)) {
		throw new NetContactError(`${label}에 허용되지 않는 문자나 경로가 있어요`, 400);
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new NetContactError(`${label} 주소가 올바르지 않아요`, 400);
	}
	if (parsed.username || parsed.password) throw new NetContactError(`${label}에 인증 정보를 포함할 수 없어요`, 400);
	if (parsed.search || parsed.hash) throw new NetContactError(`${label}에 쿼리나 해시를 포함할 수 없어요`, 400);
	const allowLoopback = isLoopbackAllowed(opts);
	const bareHost = normalizeBareHost(parsed.hostname);
	if (!bareHost || bareHost.includes("%")) throw new NetContactError(`${label} 호스트가 올바르지 않아요`, 400);
	const loopback = isLoopbackHost(bareHost);
	if (parsed.protocol === "http:") {
		if (!allowLoopback || !loopback) throw new NetContactError(`${label}는 https 주소여야 해요`, 400);
	} else if (parsed.protocol !== "https:") {
		throw new NetContactError(`${label}는 https 주소여야 해요`, 400);
	}
	if (loopback) {
		if (!allowLoopback) throw new NetContactError(`${label}에 루프백 주소는 사용할 수 없어요`, 400);
	} else if (isIP(bareHost) !== 0 || bareHost.includes(":")) {
		if (isBlockedIp(bareHost, false)) throw new NetContactError(`${label}에 내부/사설 IP 주소는 사용할 수 없어요`, 400);
	} else {
		const isInternal =
			bareHost === "metadata" ||
			bareHost === "metadata.google.internal" ||
			BLOCKED_HOST_SUFFIXES.some(s => bareHost === s.slice(1) || bareHost.endsWith(s));
		if (isInternal) throw new NetContactError(`${label}에 내부 호스트 주소는 사용할 수 없어요`, 400);
	}
	if (parsed.pathname.split("/").some(s => s === "..")) throw new NetContactError(`${label} 경로가 올바르지 않아요`, 400);
	return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export async function assertSafeRemoteOriginAsync(raw: string, opts?: SafeOriginOpts): Promise<string> {
	const normalized = assertSafeRemoteOrigin(raw, opts);
	const allowLoopback = isLoopbackAllowed(opts);
	const bareHost = normalizeBareHost(new URL(normalized).hostname);
	if (isIP(bareHost) !== 0) {
		if (isBlockedIp(bareHost, allowLoopback)) {
			throw new NetContactError(`${opts?.label ?? "원격 주소"}에 허용되지 않는 IP 주소예요`, 400);
		}
		return normalized;
	}
	if (allowLoopback && (bareHost === "localhost" || bareHost.endsWith(".localhost"))) return normalized;
	let records: Array<{ address: string; family: number }>;
	try {
		const lookupFn = opts?.lookup ?? ((h: string, o: { all: true }) => dnsLookup(h, o));
		records = await lookupFn(bareHost, { all: true });
	} catch {
		throw new NetContactError(`${opts?.label ?? "원격 주소"} 호스트 DNS 조회에 실패했어요`, 400, "dns_error");
	}
	if (!Array.isArray(records) || records.length === 0) {
		throw new NetContactError(`${opts?.label ?? "원격 주소"} 호스트를 확인할 수 없어요`, 400, "dns_error");
	}
	for (const rec of records) {
		if (isBlockedIp(rec.address, allowLoopback)) {
			throw new NetContactError(`${opts?.label ?? "원격 주소"}가 내부/사설 네트워크로 연결돼요`, 400);
		}
	}
	return normalized;
}

function normalizeUrl(raw: unknown, label: string, opts?: SafeOriginOpts): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new NetContactError(`${label} 형식이 올바르지 않아요`, 400);
	if (!raw.trim()) return undefined;
	return assertSafeRemoteOrigin(raw, { ...opts, label });
}

export function normalizeInviteUrlBase(raw: unknown): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new NetContactError("초대 링크 주소 형식이 올바르지 않아요", 400);
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new NetContactError("초대 링크 주소에 허용되지 않는 문자가 있어요", 400);
	let parsed: URL;
	try { parsed = new URL(trimmed); } catch { throw new NetContactError("초대 링크 주소가 올바르지 않아요", 400); }
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new NetContactError("초대 링크 주소는 http 또는 https 주소여야 해요", 400);
	if (parsed.username || parsed.password) throw new NetContactError("초대 링크 주소에 인증 정보를 포함할 수 없어요", 400);
	const path = !parsed.search && !parsed.pathname.endsWith("/") ? `${parsed.pathname}/` : parsed.pathname;
	return `${parsed.origin}${path}${parsed.search}`;
}

function tryNormalizeInviteUrlBase(raw: string | undefined): string | undefined {
	if (!raw || !raw.trim()) return undefined;
	try { return normalizeInviteUrlBase(raw); } catch { return undefined; }
}

function sanitizeEndpoints(endpoints?: NetEndpoints, opts?: SafeOriginOpts): NetEndpoints {
	const out: NetEndpoints = {};
	const directUrl = normalizeUrl(endpoints?.directUrl, "직접 연결 주소", opts);
	const relayUrl = normalizeUrl(endpoints?.relayUrl, "릴레이 주소", opts);
	if (directUrl) out.directUrl = directUrl;
	if (relayUrl) out.relayUrl = relayUrl;
	return out;
}

function normalizeInviteSpace(raw: unknown): InviteSpaceRef {
	if (!raw || typeof raw !== "object") throw new NetContactError("초대 스페이스 정보가 올바르지 않아요", 400);
	const s = raw as Record<string, unknown>;
	const id = typeof s.id === "string" ? s.id.trim().slice(0, 80) : "";
	const title = typeof s.title === "string" ? s.title.trim().slice(0, 60) : "";
	const role = s.role === "editor" || s.role === "viewer" ? s.role : "";
	if (!id || !title || !role) throw new NetContactError("초대 스페이스 정보가 올바르지 않아요", 400);
	return { id, title, role };
}

function inviteSignText(inv: Omit<SignedInvite, "sig">): string {
	const p = inv.profile;
	const fields: unknown[] = ["dotz-invite:v1", inv.v, inv.nonce, inv.expiresAt, p.userId, p.signPub, p.kxPub, p.displayName, p.endpoints.directUrl ?? "", p.endpoints.relayUrl ?? "", inv.note ?? ""];
	if (inv.space) fields.push(inv.space.id, inv.space.title, inv.space.role);
	return canonicalJson(fields);
}

function acceptSignText(req: Omit<InviteAcceptRequest, "sig">): string {
	const p = req.from;
	return canonicalJson(["dotz-accept:v1", req.v, req.nonce, p.userId, p.signPub, p.kxPub, p.displayName, p.endpoints.directUrl ?? "", p.endpoints.relayUrl ?? "", req.sentAt]);
}

function validateProfile(raw: unknown): NetProfile {
	if (!raw || typeof raw !== "object") throw new NetContactError("프로필 정보가 비어 있어요", 400);
	const p = raw as Record<string, unknown>;
	if (
		p.v !== 1 ||
		typeof p.userId !== "string" ||
		typeof p.displayName !== "string" ||
		typeof p.signPub !== "string" ||
		typeof p.kxPub !== "string" ||
		!USER_ID_RE.test(p.userId) ||
		!p.signPub ||
		!p.kxPub
	) {
		throw new NetContactError("프로필 형식이 올바르지 않아요", 400);
	}
	try {
		assertValidPublicKeys(p.signPub, p.kxPub);
		if (deriveUserId(p.signPub) !== p.userId) {
			throw new NetContactError("프로필 서명 키와 사용자 ID가 일치하지 않아요", 400);
		}
	} catch (err) {
		if (err instanceof NetContactError) throw err;
		throw new NetContactError("프로필 암호화 키가 올바르지 않아요", 400);
	}
	const rawEp = p.endpoints && typeof p.endpoints === "object" ? (p.endpoints as NetEndpoints) : {};
	return {
		v: 1,
		userId: p.userId,
		displayName: p.displayName.trim().slice(0, 60) || "dotz",
		signPub: p.signPub,
		kxPub: p.kxPub,
		endpoints: sanitizeEndpoints(rawEp),
	};
}

function mergePolicy(current: SharePolicy, patch?: Partial<SharePolicy>): SharePolicy {
	if (!patch) return { ...current };
	const nextPreset = patch.preset && PRESETS.has(patch.preset) ? patch.preset : current.preset;
	const base = patch.preset && patch.preset !== current.preset ? presetPolicy(nextPreset) : current;
	return {
		preset: nextPreset,
		availability: typeof patch.availability === "boolean" ? patch.availability : base.availability,
		preferences: typeof patch.preferences === "boolean" ? patch.preferences : base.preferences,
		sharedSpaces: typeof patch.sharedSpaces === "boolean" ? patch.sharedSpaces : base.sharedSpaces,
		customNotes: typeof patch.customNotes === "string" ? patch.customNotes.slice(0, 500) : base.customNotes,
		autoReply: typeof patch.autoReply === "boolean" ? patch.autoReply : base.autoReply,
		askBeforeCommit: typeof patch.askBeforeCommit === "boolean" ? patch.askBeforeCommit : base.askBeforeCommit,
		meshRelay: typeof patch.meshRelay === "boolean" ? patch.meshRelay : (base.meshRelay ?? false),
	};
}

export function presetPolicy(preset: RelationPreset): SharePolicy {
	const flags = PRESET_MAP[preset] ?? PRESET_MAP.custom;
	return { preset, ...flags, preferences: false, customNotes: "", askBeforeCommit: true };
}

function isTailnetOnlyHost(hostname: string): boolean {
	const bare = normalizeBareHost(hostname);
	return bare === "ts.net" || bare.endsWith(".ts.net");
}

function readCloudflareAccessHost(dataDir?: string): string | undefined {
	if (!dataDir) return undefined;
	const file = join(dataDir, "web-access.json");
	if (!existsSync(file)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as { mode?: unknown; hostname?: unknown };
		if (raw.mode === "cloudflare" && typeof raw.hostname === "string" && raw.hostname.trim()) {
			return cfBase(raw.hostname);
		}
	} catch (err) {
		void err;
	}
	return undefined;
}

export function autoDirectUrl(opts?: AutoDirectOpts): string | undefined {
	const wb = opts && "webBaseUrl" in opts ? opts.webBaseUrl : webBase();
	const cf =
		opts && "cloudflareHostname" in opts
			? cfBase(opts.cloudflareHostname)
			: (readCloudflareAccessHost(opts?.dataDir) ?? cfBase(cfg.web?.cloudflare?.hostname));
	const pub =
		opts && "publicUrl" in opts
			? opts.publicUrl
			: (cfg.web as { public_url?: string } | undefined)?.public_url;
	const candidates = [wb, cf, pub];
	for (const raw of candidates) {
		if (typeof raw !== "string" || !raw.trim()) continue;
		try {
			const safe = assertSafeRemoteOrigin(raw, { allowLoopback: opts?.allowLoopback ?? false });
			const host = new URL(safe).hostname;
			if (isTailnetOnlyHost(host)) continue;
			return safe;
		} catch (err) {
			void err;
		}
	}
	return undefined;
}

let autoTunnelUrlProvider: (() => string | undefined) | undefined;

export function registerAutoTunnelUrlProvider(fn: (() => string | undefined) | undefined): void {
	autoTunnelUrlProvider = fn;
}

export function resolveEffectiveNetSettings(dataDir: string, opts?: AutoDirectOpts): EffectiveNetSettings {
	const settings = loadNetSettings(dataDir);
	const manualDirect = settings.directUrl;
	const detectedDirect = manualDirect ? undefined : (autoDirectUrl({ dataDir, ...opts }) ?? autoTunnelUrlProvider?.());
	const effectiveDirectUrl = manualDirect ?? detectedDirect;
	const directSource: EndpointSource = manualDirect ? "manual" : detectedDirect ? "auto" : "none";
	const savedRelay = settings.relayUrl;
	const effectiveRelayUrl = savedRelay ?? settings.peerRelayUrl;
	const relaySource: EndpointSource = savedRelay ? (settings.relayOrigin === "auto" ? "auto" : "manual") : settings.peerRelayUrl ? "auto" : "none";
	const effectiveInviteUrlBase = tryNormalizeInviteUrlBase(settings.inviteUrlBase) ?? tryNormalizeInviteUrlBase(process.env.DOTZ_INVITE_URL_BASE) ?? DEFAULT_INVITE_URL_BASE;
	return {
		displayName: settings.displayName,
		directUrl: settings.directUrl,
		relayUrl: settings.relayUrl,
		inviteUrlBase: settings.inviteUrlBase,
		effectiveDirectUrl,
		effectiveRelayUrl,
		effectiveInviteUrlBase,
		directSource,
		relaySource,
		ready: Boolean(effectiveDirectUrl || effectiveRelayUrl),
	};
}

export const loadNetSettings = (dataDir: string): NetSettings => loadJsonState<NetSettings>(netFile(dataDir, "settings.json"), {});

export function saveNetSettings(dataDir: string, patch: NetSettings): NetSettings {
	const next: NetSettings = { ...loadNetSettings(dataDir) };
	if (patch.displayName !== undefined) next.displayName = updateIdentityName(dataDir, patch.displayName).displayName;
	if (patch.directUrl !== undefined) {
		const normalized = normalizeUrl(patch.directUrl, "직접 연결 주소");
		if (normalized) next.directUrl = normalized;
		else delete next.directUrl;
	}
	if (patch.relayUrl !== undefined) {
		const normalized = normalizeUrl(patch.relayUrl, "릴레이 주소");
		if (normalized) {
			next.relayUrl = normalized;
			if (patch.relayOrigin === "auto") next.relayOrigin = "auto";
			else delete next.relayOrigin;
		} else {
			delete next.relayUrl;
			delete next.relayOrigin;
		}
	}
	if (patch.peerRelayUrl !== undefined) {
		const normalized = normalizeUrl(patch.peerRelayUrl, "릴레이 주소");
		if (normalized) next.peerRelayUrl = normalized;
		else delete next.peerRelayUrl;
	}
	if (typeof patch.autoTunnel === "boolean") {
		if (patch.autoTunnel) next.autoTunnel = true;
		else delete next.autoTunnel;
	}
	if (patch.inviteUrlBase !== undefined) {
		const normalized = normalizeInviteUrlBase(patch.inviteUrlBase);
		if (normalized) next.inviteUrlBase = normalized;
		else delete next.inviteUrlBase;
	}
	saveJsonState(netFile(dataDir, "settings.json"), next);
	return next;
}

export function listContacts(dataDir: string): NetContact[] {
	const list = loadJsonState<NetContact[]>(netFile(dataDir, "contacts.json"), []);
	return Array.isArray(list) ? list : [];
}

const pendingContactMemo = new Map<string, { sig: string; count: number }>();
export function countPendingInContacts(dataDir: string): number {
	const file = netFile(dataDir, "contacts.json");
	let sig = "";
	try {
		const st = statSync(file);
		sig = `${st.size}:${st.mtimeMs}`;
	} catch {
		pendingContactMemo.delete(dataDir);
		return 0;
	}
	const hit = pendingContactMemo.get(dataDir);
	if (hit && hit.sig === sig) return hit.count;
	const count = listContacts(dataDir).filter(c => c.status === "pending_in").length;
	if (pendingContactMemo.size >= 64) pendingContactMemo.delete(pendingContactMemo.keys().next().value!);
	pendingContactMemo.set(dataDir, { sig, count });
	return count;
}

const saveContacts = (dataDir: string, items: NetContact[]): void => saveJsonState(netFile(dataDir, "contacts.json"), items);

export const getContact = (dataDir: string, userId: string): NetContact | undefined => listContacts(dataDir).find(c => c.userId === userId);

function mutateContact(dataDir: string, userId: string, updater: (current: NetContact) => NetContact): NetContact {
	const contacts = listContacts(dataDir);
	const idx = contacts.findIndex(c => c.userId === userId);
	if (idx < 0) throw new NetContactError("연락처를 찾을 수 없어요", 404);
	const updated = updater(contacts[idx]!);
	contacts[idx] = updated;
	saveContacts(dataDir, contacts);
	return updated;
}

export function listInvites(dataDir: string): NetInviteRecord[] {
	const list = loadJsonState<NetInviteRecord[]>(netFile(dataDir, "invites.json"), []);
	return Array.isArray(list) ? list : [];
}

const saveInvites = (dataDir: string, items: NetInviteRecord[]): void => saveJsonState(netFile(dataDir, "invites.json"), items);

export function buildInviteUrl(code: string, base?: string): string {
	const normalizedBase = tryNormalizeInviteUrlBase(base) ?? tryNormalizeInviteUrlBase(process.env.DOTZ_INVITE_URL_BASE) ?? DEFAULT_INVITE_URL_BASE;
	const frag = code.startsWith(INVITE_PREFIX) ? `v1.${code.slice(INVITE_PREFIX.length)}` : code;
	return `${normalizedBase}#${frag}`;
}

const isInviteExpired = (expiresAt: string, nowMs: number): boolean => expiresAt !== "" && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= nowMs);

export function inviteStatus(record: NetInviteRecord, nowMs = Date.now()): NetInviteStatus {
	if (record.usedBy) return "used";
	return isInviteExpired(record.expiresAt, nowMs) ? "expired" : "active";
}

function keepRecentInvite(r: NetInviteRecord, nowMs: number): boolean {
	if (!r.usedBy && !isInviteExpired(r.expiresAt, nowMs)) return true;
	const refMs = Date.parse(r.usedAt || r.expiresAt || r.createdAt);
	return Number.isFinite(refMs) && refMs > nowMs - INVITE_RETENTION_MS;
}

export function attachInviteShortLink(dataDir: string, nonce: string, short: { id: string; url: string; revokeToken: string }): boolean {
	const invites = listInvites(dataDir);
	const rec = invites.find(i => i.nonce === nonce);
	if (!rec) return false;
	rec.shortId = short.id; rec.shortUrl = short.url; rec.shortRevokeToken = short.revokeToken;
	saveInvites(dataDir, invites);
	return true;
}

export function popInvite(dataDir: string, nonce: string): NetInviteRecord | null {
	const invites = listInvites(dataDir);
	const found = invites.find(i => i.nonce === nonce);
	if (!found) return null;
	saveInvites(dataDir, invites.filter(i => i.nonce !== nonce));
	return found;
}

export const revokeInvite = (dataDir: string, nonce: string): boolean => popInvite(dataDir, nonce) !== null;

export function createInvite(dataDir: string, opts?: { ttlHours?: number; note?: string; space?: InviteSpaceRef; directUrl?: string; relayUrl?: string; now?: number }): { code: string; invite: SignedInvite } {
	const me = loadOrCreateIdentity(dataDir);
	const effective = resolveEffectiveNetSettings(dataDir);
	const nowMs = opts?.now ?? Date.now();
	const permanent = opts?.ttlHours === 0;
	const ttlHours = permanent ? 0 : Math.max(1, Math.min(168, opts?.ttlHours ?? 24));
	const nonce = randomBytes(16).toString("base64url");
	const createdAt = new Date(nowMs).toISOString();
	const expiresAt = permanent ? "" : new Date(nowMs + ttlHours * 3_600_000).toISOString();
	const note = typeof opts?.note === "string" && opts.note.trim() ? opts.note.trim().slice(0, 120) : undefined;
	const space = opts?.space ? normalizeInviteSpace(opts.space) : undefined;
	const endpoints = sanitizeEndpoints({ directUrl: opts?.directUrl ?? effective.effectiveDirectUrl, relayUrl: opts?.relayUrl ?? effective.effectiveRelayUrl });
	const unsigned: Omit<SignedInvite, "sig"> = { v: 1, nonce, expiresAt, profile: publicProfile(me, endpoints), ...(note ? { note } : {}), ...(space ? { space } : {}) };
	const invite: SignedInvite = { ...unsigned, sig: signBytes(me.signPriv, inviteSignText(unsigned)) };
	const code = `${INVITE_PREFIX}${Buffer.from(JSON.stringify(invite), "utf8").toString("base64url")}`;
	const invites = listInvites(dataDir).filter(r => keepRecentInvite(r, nowMs));
	invites.push({ nonce, createdAt, expiresAt, code, ...(note ? { note } : {}), ...(space ? { space } : {}) });
	saveInvites(dataDir, invites.slice(-100));
	return { code, invite };
}

export function extractInviteCode(raw: string): string | null {
	if (typeof raw !== "string") return null;
	let cur = raw.trim();
	for (let i = 0; i < 3 && cur; i++) {
		const m = INVITE_TOKEN_RE.exec(cur);
		if (m) return m[0];
		const enc = INVITE_ENCODED_RE.exec(cur);
		if (enc) { try { return decodeURIComponent(enc[0]); } catch (err) { void err; } }
		const v1 = INVITE_V1_RE.exec(cur) ?? INVITE_V1_ENC_RE.exec(cur);
		if (v1) return `${INVITE_PREFIX}${v1[1]}`;
		try { const dec = decodeURIComponent(cur); if (dec === cur) break; cur = dec; } catch (err) { void err; break; }
	}
	return null;
}

export function parseInviteCode(code: string, now?: number): SignedInvite {
	const extracted = extractInviteCode(code);
	if (!extracted) throw new NetContactError("초대 코드 형식이 올바르지 않아요", 400);
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(extracted.slice(INVITE_PREFIX.length), "base64url").toString("utf8"));
	} catch {
		throw new NetContactError("초대 코드를 해석하지 못했어요", 400);
	}
	if (!parsed || typeof parsed !== "object") throw new NetContactError("초대 코드 내용이 올바르지 않아요", 400);
	const obj = parsed as Record<string, unknown>;
	if (obj.v !== 1 || typeof obj.nonce !== "string" || !obj.nonce || typeof obj.expiresAt !== "string" || typeof obj.sig !== "string") {
		throw new NetContactError("초대 코드 필드가 누락됐어요", 400);
	}
	const profile = validateProfile(obj.profile);
	const note = typeof obj.note === "string" && obj.note.trim() ? obj.note.trim().slice(0, 120) : undefined;
	const space = obj.space !== undefined ? normalizeInviteSpace(obj.space) : undefined;
	const unsigned: Omit<SignedInvite, "sig"> = { v: 1, nonce: obj.nonce, expiresAt: obj.expiresAt, profile, ...(note ? { note } : {}), ...(space ? { space } : {}) };
	if (!verifyBytes(profile.signPub, inviteSignText(unsigned), obj.sig)) {
		throw new NetContactError("초대 코드 서명 검증에 실패했어요", 401);
	}
	if (isInviteExpired(obj.expiresAt, now ?? Date.now())) throw new NetContactError("만료된 초대 코드예요", 410);
	return { ...unsigned, sig: obj.sig };
}

function upsertInviteContact(dataDir: string, contacts: NetContact[], idx: number, me: ReturnType<typeof loadOrCreateIdentity>, profile: NetProfile, defaultStatus: "pending_in" | "pending_out", nowIso: string, pendingSpace?: InviteSpaceRef): NetContact {
	const existing = idx >= 0 ? contacts[idx]! : undefined;
	const sameKeys = Boolean(existing && existing.signPub === profile.signPub && existing.kxPub === profile.kxPub);
	const nextStatus: ContactStatus = existing?.status === "active" ? "active" : defaultStatus;
	const nextPendingSpace = nextStatus === "pending_in" ? (pendingSpace ?? existing?.pendingSpace) : undefined;
	const contact: NetContact = {
		userId: profile.userId,
		displayName: profile.displayName,
		signPub: profile.signPub,
		kxPub: profile.kxPub,
		endpoints: profile.endpoints,
		status: nextStatus,
		safetyNumber: safetyNumber(me.signPub, profile.signPub, me.kxPub, profile.kxPub),
		...(sameKeys && existing?.verified ? { verified: true, ...(existing.verifiedAt ? { verifiedAt: existing.verifiedAt } : {}) } : {}),
		...(nextPendingSpace ? { pendingSpace: nextPendingSpace } : {}),
		policy: existing ? existing.policy : presetPolicy("custom"),
		createdAt: existing?.createdAt ?? nowIso,
		updatedAt: nowIso,
	};
	if (idx >= 0) contacts[idx] = contact;
	else contacts.push(contact);
	saveContacts(dataDir, contacts);
	return contact;
}

export function buildInviteAccept(dataDir: string, invite: SignedInvite, endpoints?: NetEndpoints, now?: number): { req: InviteAcceptRequest; contact: NetContact } {
	const me = loadOrCreateIdentity(dataDir);
	if (invite.profile.userId === me.userId) throw new NetContactError("자신의 초대 코드는 수락할 수 없어요", 400);
	const effective = resolveEffectiveNetSettings(dataDir);
	const myEndpoints = sanitizeEndpoints({
		directUrl: endpoints?.directUrl ?? effective.effectiveDirectUrl,
		relayUrl: endpoints?.relayUrl ?? effective.effectiveRelayUrl ?? invite.profile.endpoints.relayUrl,
	});
	const nowMs = now ?? Date.now();
	const unsigned: Omit<InviteAcceptRequest, "sig"> = { v: 1, nonce: invite.nonce, from: publicProfile(me, myEndpoints), sentAt: nowMs };
	const req: InviteAcceptRequest = { ...unsigned, sig: signBytes(me.signPriv, acceptSignText(unsigned)) };
	const contacts = listContacts(dataDir);
	const idx = contacts.findIndex(c => c.userId === invite.profile.userId);
	if (idx >= 0 && contacts[idx]!.status === "blocked") throw new NetContactError("차단된 연락처와는 연결할 수 없어요", 409);
	return { req, contact: upsertInviteContact(dataDir, contacts, idx, me, invite.profile, "pending_out", new Date(nowMs).toISOString()) };
}

export function receiveInviteAccept(dataDir: string, req: InviteAcceptRequest, now?: number, maxSkewMs = ACCEPT_MAX_SKEW_MS, onVerified?: (senderUserId: string) => void, onMatchedSpace?: (space: InviteSpaceRef) => void): NetContact {
	if (!req || req.v !== 1 || typeof req.nonce !== "string" || !req.nonce || typeof req.sentAt !== "number" || !Number.isFinite(req.sentAt) || typeof req.sig !== "string") {
		throw new NetContactError("초대 수락 요청 형식이 올바르지 않아요", 400);
	}
	const nowMs = now ?? Date.now();
	if (Math.abs(nowMs - req.sentAt) > maxSkewMs) throw new NetContactError("초대 수락 요청 시간이 만료됐어요", 400);
	const from = validateProfile(req.from);
	const me = loadOrCreateIdentity(dataDir);
	if (from.userId === me.userId) throw new NetContactError("자신의 초대 수락 요청은 처리할 수 없어요", 400);
	if (!verifyBytes(from.signPub, acceptSignText({ v: 1, nonce: req.nonce, from, sentAt: req.sentAt }), req.sig)) {
		throw new NetContactError("초대 수락 서명 검증에 실패했어요", 401);
	}
	const invites = listInvites(dataDir);
	const record = invites.find(i => i.nonce === req.nonce);
	if (!record) throw new NetContactError("유효하지 않은 초대 코드예요", 404);
	if (record.usedBy) throw new NetContactError("이미 사용된 초대 코드예요", 409);
	if (isInviteExpired(record.expiresAt, nowMs)) throw new NetContactError("만료된 초대 코드예요", 410);
	const contacts = listContacts(dataDir);
	const idx = contacts.findIndex(c => c.userId === from.userId);
	if (idx >= 0 && contacts[idx]!.status === "blocked") throw new NetContactError("차단된 사용자의 요청이에요", 403);
	onVerified?.(from.userId);
	const matchedSpace = record.space;
	record.usedBy = from.userId;
	record.usedByName = from.displayName;
	record.usedAt = new Date(nowMs).toISOString();
	saveInvites(dataDir, invites.filter(i => keepRecentInvite(i, nowMs)).slice(-100));
	const contact = upsertInviteContact(dataDir, contacts, idx, me, from, "pending_in", new Date(nowMs).toISOString(), matchedSpace);
	if (matchedSpace) onMatchedSpace?.(matchedSpace);
	return contact;
}

const defaultActivePolicy = (p: SharePolicy): SharePolicy =>
	p.preset === "custom" && !p.availability && !p.preferences && !p.sharedSpaces && !p.autoReply && !p.meshRelay && !p.customNotes
		? presetPolicy("friend")
		: p;

export function approveContact(dataDir: string, userId: string, policy?: Partial<SharePolicy>): NetContact {
	return mutateContact(dataDir, userId, current => {
		if (current.status === "blocked") throw new NetContactError("차단된 연락처는 먼저 차단을 해제해 주세요", 409);
		const nextPolicy = policy ? mergePolicy(current.policy, policy) : defaultActivePolicy(current.policy);
		const { pendingSpace: _drop, ...rest } = current;
		return { ...rest, status: "active", policy: nextPolicy, updatedAt: new Date().toISOString() };
	});
}

export function activateOutboundContact(dataDir: string, userId: string): NetContact | undefined {
	const contacts = listContacts(dataDir);
	const idx = contacts.findIndex(c => c.userId === userId);
	if (idx < 0) return undefined;
	const current = contacts[idx]!;
	if (current.status !== "pending_out") return current;
	const updated: NetContact = { ...current, status: "active", policy: defaultActivePolicy(current.policy), updatedAt: new Date().toISOString() };
	contacts[idx] = updated;
	saveContacts(dataDir, contacts);
	return updated;
}

export function updateContactPolicy(dataDir: string, userId: string, patch: Partial<SharePolicy>): NetContact {
	return mutateContact(dataDir, userId, current => ({
		...current,
		policy: mergePolicy(current.policy, patch),
		updatedAt: new Date().toISOString(),
	}));
}

export function updateContactEndpoints(dataDir: string, userId: string, endpoints: NetEndpoints, opts?: SafeOriginOpts & { endpointsUpdatedAt?: string }): NetContact {
	const hasDirect = endpoints.directUrl !== undefined;
	const hasRelay = endpoints.relayUrl !== undefined;
	const directUrl = hasDirect ? normalizeUrl(endpoints.directUrl, "직접 연결 주소", opts) : undefined;
	const relayUrl = hasRelay ? normalizeUrl(endpoints.relayUrl, "릴레이 주소", opts) : undefined;
	return mutateContact(dataDir, userId, current => {
		const next: NetEndpoints = { ...current.endpoints };
		if (hasDirect) { if (directUrl) next.directUrl = directUrl; else delete next.directUrl; }
		if (hasRelay) { if (relayUrl) next.relayUrl = relayUrl; else delete next.relayUrl; }
		return { ...current, endpoints: next, ...(opts?.endpointsUpdatedAt ? { endpointsUpdatedAt: opts.endpointsUpdatedAt } : {}), updatedAt: new Date().toISOString() };
	});
}

export function setContactVerified(dataDir: string, userId: string, verified: boolean): NetContact {
	return mutateContact(dataDir, userId, current => {
		const nowIso = new Date().toISOString();
		const updated: NetContact = { ...current, verified, updatedAt: nowIso };
		if (verified) updated.verifiedAt = nowIso;
		else delete updated.verifiedAt;
		return updated;
	});
}

export function setContactBlocked(dataDir: string, userId: string, blocked: boolean): NetContact {
	return mutateContact(dataDir, userId, current => ({ ...current, status: blocked ? "blocked" : "active", updatedAt: new Date().toISOString() }));
}

export function removeContact(dataDir: string, userId: string): boolean {
	const contacts = listContacts(dataDir);
	const next = contacts.filter(c => c.userId !== userId);
	if (next.length === contacts.length) return false;
	saveContacts(dataDir, next);
	return true;
}
