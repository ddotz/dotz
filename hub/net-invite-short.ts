import { assertSafeRemoteOrigin, assertSafeRemoteOriginAsync, extractInviteCode, type SafeOriginOpts } from "./net-contacts.ts";

export type ShortInviteResult = {
	id: string;
	url: string;
	revokeToken: string;
};

export type InviteShortener = {
	create?: (code: string, inviteUrlBase: string) => Promise<ShortInviteResult | null>;
	revoke?: (shortUrl: string, shortId: string, revokeToken: string) => Promise<boolean>;
	resolve?: (raw: string) => Promise<string | null>;
};

export type ShortInviteOpts = {
	fetch?: typeof fetch;
	timeoutMs?: number;
	allowLoopback?: boolean;
	lookup?: SafeOriginOpts["lookup"];
};

const SHORT_ID_RE = /^[A-Za-z0-9]{6,16}$/;
const SHORT_URL_RE = /https?:\/\/[^\s"'<>]+\/i\/([A-Za-z0-9]{6,16})\/?(?=$|[\s"'<>)\],.;!?])/i;
const INVITE_DATA_SCRIPT_RE = /<script\b[^>]*\bid=["']dotz-invite-data["'][^>]*>([\s\S]*?)<\/script>/i;
const DEFAULT_TIMEOUT_MS = 3000;
const MAX_HTML_BYTES = 64 * 1024;

function shouldSkipNetwork(opts?: ShortInviteOpts): boolean {
	if (opts?.fetch) return false;
	return process.env.DOTZ_INVITE_SHORTEN === "0" || process.env.BUN_ENV === "test" || process.env.NODE_ENV === "test";
}

export function extractShortInviteUrl(raw: string): string | null {
	if (typeof raw !== "string") return null;
	const m = SHORT_URL_RE.exec(raw.trim());
	if (!m) return null;
	return m[0].replace(/\/+$/, "");
}

async function readTextCapped(res: Response, maxBytes: number): Promise<string | null> {
	const cl = Number(res.headers.get("content-length") ?? "0");
	if (Number.isFinite(cl) && cl > maxBytes) return null;
	if (!res.body) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of res.body) {
		total += chunk.byteLength;
		if (total > maxBytes) return null;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

export async function createShortInviteLink(code: string, inviteUrlBase: string, opts?: ShortInviteOpts): Promise<ShortInviteResult | null> {
	if (shouldSkipNetwork(opts) || typeof code !== "string" || !code.startsWith("dotz-invite:v1:")) return null;
	try {
		const baseUrl = new URL(inviteUrlBase);
		if (baseUrl.protocol !== "https:" && baseUrl.protocol !== "http:") return null;
		const safeOrigin = new URL(assertSafeRemoteOrigin(baseUrl.origin, { allowLoopback: opts?.allowLoopback })).origin;
		const fetchFn = opts?.fetch ?? fetch;
		const res = await fetchFn(`${safeOrigin}/api/invite`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code }),
			redirect: "error",
			signal: AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS),
		});
		if (!res.ok) return null;
		const data = (await res.json()) as Record<string, unknown>;
		if (
			!data ||
			data.ok !== true ||
			typeof data.id !== "string" ||
			!SHORT_ID_RE.test(data.id) ||
			typeof data.url !== "string" ||
			typeof data.revokeToken !== "string" ||
			data.revokeToken.length < 16
		) {
			return null;
		}
		const returned = new URL(data.url);
		if ((returned.protocol !== "https:" && returned.protocol !== "http:") || returned.origin !== safeOrigin) {
			return null;
		}
		if (!/^\/i\/[A-Za-z0-9]{6,16}$/.test(returned.pathname)) return null;
		return { id: data.id, url: returned.toString(), revokeToken: data.revokeToken };
	} catch (err) {
		void err;
		return null;
	}
}

export async function revokeShortInviteLink(shortUrl: string, shortId: string, revokeToken: string, opts?: ShortInviteOpts): Promise<boolean> {
	if (shouldSkipNetwork(opts) || !shortUrl || !SHORT_ID_RE.test(shortId) || !revokeToken) return false;
	try {
		const parsed = new URL(shortUrl);
		const safeOrigin = new URL(assertSafeRemoteOrigin(parsed.origin, { allowLoopback: opts?.allowLoopback })).origin;
		const fetchFn = opts?.fetch ?? fetch;
		const res = await fetchFn(`${safeOrigin}/api/invite/${encodeURIComponent(shortId)}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${revokeToken}` },
			redirect: "error",
			signal: AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS),
		});
		return res.ok;
	} catch (err) {
		void err;
		return false;
	}
}

export async function resolveShortInviteUrl(raw: string, opts?: ShortInviteOpts): Promise<string | null> {
	const candidate = extractShortInviteUrl(raw);
	if (!candidate) return null;
	try {
		const parsed = new URL(candidate);
		if (opts?.fetch && !opts.lookup) {
			assertSafeRemoteOrigin(parsed.origin, { allowLoopback: opts.allowLoopback, label: "초대 링크 주소" });
		} else {
			await assertSafeRemoteOriginAsync(parsed.origin, { allowLoopback: opts?.allowLoopback, lookup: opts?.lookup, label: "초대 링크 주소" });
		}
		const fetchFn = opts?.fetch ?? fetch;
		const res = await fetchFn(parsed.toString(), {
			method: "GET",
			headers: { accept: "text/html" },
			redirect: "error",
			signal: AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS),
		});
		if (!res.ok) return null;
		const html = await readTextCapped(res, MAX_HTML_BYTES);
		if (!html) return null;
		const match = INVITE_DATA_SCRIPT_RE.exec(html);
		if (!match) return null;
		const parsedData = JSON.parse(match[1]!) as { code?: unknown };
		if (typeof parsedData?.code !== "string") return null;
		return extractInviteCode(parsedData.code);
	} catch (err) {
		void err;
		return null;
	}
}
