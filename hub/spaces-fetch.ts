import { assertSafeRemoteOrigin } from "./net-contacts.ts";
import { getSpace, normalizeAllowedHosts, SpaceError } from "./spaces.ts";
import { readSpaceSharing } from "./spaces-sync-core.ts";

export { normalizeAllowedHosts };
export const SPACE_FETCH_MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 12_000;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_PER_MIN = 30;

const rateBuckets = new Map<string, number[]>();

function checkFetchRate(key: string, nowMs = Date.now()): void {
	const list = rateBuckets.get(key) ?? [];
	const cutoff = nowMs - RATE_WINDOW_MS;
	const fresh = list.filter(ts => ts > cutoff);
	if (fresh.length >= RATE_LIMIT_PER_MIN) {
		rateBuckets.set(key, fresh);
		throw new SpaceError("외부 데이터 조회 요청이 너무 많아요. 잠시 후 다시 시도해 주세요", 429);
	}
	fresh.push(nowMs);
	rateBuckets.set(key, fresh);
}

export function isHostAllowed(hostname: string, allowedHosts: readonly string[]): boolean {
	const host = hostname.trim().toLowerCase().replace(/\.+$/, "");
	if (!host) return false;
	for (const pat of allowedHosts) {
		if (pat.startsWith("*.")) {
			const suffix = pat.slice(1);
			if (host.endsWith(suffix) && host.length > suffix.length) return true;
		} else if (host === pat) {
			return true;
		}
	}
	return false;
}

export type SpaceFetchBlockReason = "anti_bot" | "login_required" | "rate_limited";
export type SpaceFetchResult = {
	ok: boolean;
	status: number;
	url: string;
	contentType: string;
	json?: unknown;
	text: string;
	truncated: boolean;
	blocked?: boolean;
	blockReason?: SpaceFetchBlockReason;
	fetchedAt: string;
};

const ANTI_BOT_RE = /cf-browser-verification|cf_chl_|challenge-platform|turnstile|recaptcha|hcaptcha|verify you are human|access denied|비정상적인\s*접근|자동화된\s*요청|보안\s*문자|캡차/i;
const LOGIN_REQ_RE = /로그인이\s*필요|nid\.naver\.com\/nidlogin|sign\s*in\s*to\s*continue|login_required/i;

function detectFetchBlock(status: number, headers: Headers, text: string, finalUrl: string): SpaceFetchBlockReason | undefined {
	if (headers.get("cf-mitigated") === "challenge") return "anti_bot";
	if (status === 429) return "rate_limited";
	const sample = text.slice(0, 8000);
	if (LOGIN_REQ_RE.test(finalUrl) || ((status === 401 || status === 403 || status === 200) && LOGIN_REQ_RE.test(sample) && !sample.trim().startsWith("{"))) return "login_required";
	if ((status === 403 || status === 503 || status === 406) && ANTI_BOT_RE.test(sample)) return "anti_bot";
	if (status === 403 && !sample.trim().startsWith("{")) return "anti_bot";
	return undefined;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
	if (!res.body) return { text: "", truncated: false };
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			if (total + value.byteLength > maxBytes) {
				const keep = maxBytes - total;
				if (keep > 0) chunks.push(value.subarray(0, keep));
				truncated = true;
				try { await reader.cancel(); } catch (err) { void err; }
				break;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
	let off = 0;
	for (const c of chunks) { out.set(c, off); off += c.byteLength; }
	return { text: new TextDecoder().decode(out), truncated };
}

export async function fetchSpaceExternalData(
	dataDir: string,
	spaceId: string,
	opts: { url: string; accept?: string; timeoutMs?: number },
): Promise<SpaceFetchResult> {
	const space = getSpace(dataDir, spaceId);
	if (!space) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const sharing = readSpaceSharing(dataDir, spaceId);
	if (sharing && sharing.role !== "owner") {
		throw new SpaceError("공유받은 스페이스에서는 외부 실시간 조회를 허용하지 않아요", 403);
	}
	const allowedHosts = space.meta.refresh?.allowedHosts ?? [];
	const allowLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK === "1";
	if (!allowedHosts.length) {
		throw new SpaceError("이 스페이스에 허용된 외부 도메인(refresh.allowedHosts)이 설정되지 않았어요", 403);
	}
	let current = String(opts.url || "").trim();
	if (!current || !/^https?:\/\//i.test(current)) {
		throw new SpaceError("조회할 URL(http/https)이 올바르지 않아요", 400);
	}
	checkFetchRate(`${dataDir}:${spaceId}`);
	const timeoutMs = Math.max(2_000, Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 25_000));
	const accept = typeof opts.accept === "string" && opts.accept.trim() ? opts.accept.trim().slice(0, 120) : "application/json, text/plain, text/html;q=0.9, */*;q=0.8";
	let res: Response | undefined;
	for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
		let parsed: URL;
		try { parsed = new URL(current); } catch { throw new SpaceError("조회할 URL 형식이 올바르지 않아요", 400); }
		const hostOk = isHostAllowed(parsed.hostname, allowedHosts) || (allowLoopback && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && allowedHosts.includes("loopback.test"));
		if (!hostOk) {
			throw new SpaceError(`허용 목록에 없는 외부 도메인이에요: ${parsed.hostname}`, 403);
		}
		try { await assertSafeRemoteOrigin(current); } catch (err) {
			throw new SpaceError(err instanceof Error ? err.message : "허용되지 않은 주소예요", 400);
		}
		res = await fetch(current, {
			method: "GET",
			redirect: "manual",
			headers: {
				accept,
				"accept-language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
				"cache-control": "no-cache",
				"sec-fetch-dest": "empty",
				"sec-fetch-mode": "cors",
				"sec-fetch-site": "same-origin",
				"user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
			},
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (res.status >= 300 && res.status < 400) {
			const loc = res.headers.get("location")?.trim();
			if (!loc) throw new SpaceError("리다이렉트 대상이 비어 있어요", 502);
			current = new URL(loc, current).toString();
			continue;
		}
		break;
	}
	if (!res) throw new SpaceError("외부 데이터를 가져오지 못했어요", 502);
	const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
	const { text, truncated } = await readBoundedText(res, SPACE_FETCH_MAX_BYTES);
	let parsedJson: unknown;
	if (!truncated && (contentType.includes("json") || /^[\s]*[\[{]/.test(text))) {
		try { parsedJson = JSON.parse(text); } catch { parsedJson = undefined; }
	}
	const blockReason = detectFetchBlock(res.status, res.headers, text, current);
	return {
		ok: res.ok && !blockReason,
		status: res.status,
		url: current,
		contentType,
		...(parsedJson !== undefined ? { json: parsedJson } : {}),
		text,
		truncated,
		...(blockReason ? { blocked: true, blockReason } : {}),
		fetchedAt: new Date().toISOString(),
	};
}
