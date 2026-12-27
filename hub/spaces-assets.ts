import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { writeAtomic } from "./atomic.ts";
import { assertSafeRemoteOrigin } from "./net-contacts.ts";
import { getSpace, SPACE_ID_RE, SpaceError, SPACES_DIR } from "./spaces.ts";

export const SPACE_ASSET_MAX_BYTES = 10 * 1024 * 1024;
const EXPORT_IMG_MAX_BYTES = 80 * 1024;
const EXPORT_TOTAL_MAX_BYTES = 320 * 1024;
const ASSET_FILE_RE = /^[0-9a-f]{16}-[A-Za-z0-9._-]{1,100}$/;

const EXT_TO_MIME: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".svg": "image/svg+xml",
};

const MIME_TO_EXT: Readonly<Record<string, string>> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif",
	"image/svg+xml": ".svg",
};

export type SpaceAssetInfo = {
	file: string;
	ref: string;
	url: string;
	mime: string;
	bytes: number;
};

function assetsDir(dataDir: string, spaceId: string): string {
	return join(dataDir, SPACES_DIR, spaceId, "assets");
}

function sanitizeAssetName(rawName: string, mime?: string): { safe: string; mime: string } {
	const base = basename(String(rawName || "image").replace(/\\/g, "/"));
	let ext = extname(base).toLowerCase();
	const rawMime = String(mime ?? "").split(";")[0]!.trim().toLowerCase();
	if (!EXT_TO_MIME[ext] && MIME_TO_EXT[rawMime]) {
		ext = MIME_TO_EXT[rawMime]!;
	}
	const resolvedMime = EXT_TO_MIME[ext];
	if (!resolvedMime) {
		throw new SpaceError("지원하는 이미지 형식(PNG, JPG, WEBP, GIF, SVG)만 저장할 수 있어요", 415);
	}
	const rawStem = base.slice(0, base.length - extname(base).length);
	const cleanStem = rawStem.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 64) || "asset";
	return { safe: `${cleanStem}${ext}`, mime: resolvedMime };
}

export async function importSpaceAssetFromUrl(
	dataDir: string,
	spaceId: string,
	input: { url: string; name?: string; timeoutMs?: number },
): Promise<SpaceAssetInfo> {
	if (!SPACE_ID_RE.test(spaceId) || !getSpace(dataDir, spaceId)) {
		throw new SpaceError("스페이스를 찾지 못했어요", 404);
	}
	let current = String(input.url || "").trim();
	if (!current || !/^https?:\/\//i.test(current)) {
		throw new SpaceError("가져올 이미지 URL(http/https)이 올바르지 않아요", 400);
	}
	const timeoutMs = Math.max(2_000, Math.min(input.timeoutMs ?? 15_000, 30_000));
	let res: Response | undefined;
	for (let hops = 0; hops < 4; hops++) {
		try {
			await assertSafeRemoteOrigin(current);
		} catch (err) {
			throw new SpaceError(err instanceof Error ? err.message : "허용되지 않은 이미지 주소예요", 400);
		}
		res = await fetch(current, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
		if (res.status >= 300 && res.status < 400) {
			const loc = res.headers.get("location")?.trim();
			if (!loc) throw new SpaceError("이미지 리다이렉트 대상이 비어 있어요", 502);
			current = new URL(loc, current).toString();
			continue;
		}
		break;
	}
	if (!res || !res.ok) {
		throw new SpaceError(`외부 이미지를 가져오지 못했어요 (HTTP ${res?.status ?? 0})`, 502);
	}
	const mime = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
	if (!MIME_TO_EXT[mime]) {
		throw new SpaceError("이미지 파일(PNG, JPG, WEBP, GIF, SVG)만 가져올 수 있어요", 415);
	}
	const cl = Number(res.headers.get("content-length") ?? "0");
	if (Number.isFinite(cl) && cl > SPACE_ASSET_MAX_BYTES) {
		throw new SpaceError("이미지 크기가 최대 용량(10MB)을 넘었어요", 413);
	}
	const buf = new Uint8Array(await res.arrayBuffer());
	const urlName = (() => { try { return basename(new URL(current).pathname) || "image"; } catch { return "image"; } })();
	return saveSpaceAsset(dataDir, spaceId, { name: input.name?.trim() || urlName, bytes: buf, mime });
}

export function saveSpaceAsset(
	dataDir: string,
	spaceId: string,
	input: { name: string; bytes: Uint8Array; mime?: string },
): SpaceAssetInfo {
	if (!SPACE_ID_RE.test(spaceId) || !getSpace(dataDir, spaceId)) {
		throw new SpaceError("스페이스를 찾지 못했어요", 404);
	}
	if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength === 0) {
		throw new SpaceError("빈 파일은 저장할 수 없어요", 400);
	}
	if (input.bytes.byteLength > SPACE_ASSET_MAX_BYTES) {
		throw new SpaceError("이미지 크기가 최대 용량(10MB)을 넘었어요", 413);
	}
	const { safe, mime } = sanitizeAssetName(input.name, input.mime);
	const sha16 = createHash("sha256").update(input.bytes).digest("hex").slice(0, 16);
	const file = `${sha16}-${safe}`;
	const dir = assetsDir(dataDir, spaceId);
	mkdirSync(dir, { recursive: true });
	writeAtomic(join(dir, file), input.bytes);
	return {
		file,
		ref: `asset:${file}`,
		url: `/api/spaces/${encodeURIComponent(spaceId)}/assets/${encodeURIComponent(file)}`,
		mime,
		bytes: input.bytes.byteLength,
	};
}

export function resolveSpaceAsset(
	dataDir: string,
	spaceId: string,
	file: string,
): { path: string; mime: string; file: string; bytes: number } | undefined {
	if (!SPACE_ID_RE.test(spaceId) || !ASSET_FILE_RE.test(file) || file.includes("..")) return undefined;
	const full = join(assetsDir(dataDir, spaceId), file);
	if (!existsSync(full)) return undefined;
	try {
		const st = statSync(full);
		if (!st.isFile()) return undefined;
		const ext = extname(file).toLowerCase();
		const mime = EXT_TO_MIME[ext];
		if (!mime) return undefined;
		return { path: full, mime, file, bytes: st.size };
	} catch (err) {
		void err;
		return undefined;
	}
}

export function listSpaceAssets(dataDir: string, spaceId: string): SpaceAssetInfo[] {
	if (!SPACE_ID_RE.test(spaceId)) return [];
	const dir = assetsDir(dataDir, spaceId);
	if (!existsSync(dir)) return [];
	const out: SpaceAssetInfo[] = [];
	for (const file of readdirSync(dir).sort()) {
		const resolved = resolveSpaceAsset(dataDir, spaceId, file);
		if (!resolved) continue;
		out.push({
			file: resolved.file,
			ref: `asset:${resolved.file}`,
			url: `/api/spaces/${encodeURIComponent(spaceId)}/assets/${encodeURIComponent(resolved.file)}`,
			mime: resolved.mime,
			bytes: resolved.bytes,
		});
	}
	return out;
}

async function toBoundedDataUri(path: string, mime: string): Promise<{ uri: string; bytes: number } | null> {
	if (mime === "image/svg+xml") {
		const buf = readFileSync(path);
		if (buf.byteLength > EXPORT_IMG_MAX_BYTES) return null;
		return { uri: `data:image/svg+xml;base64,${buf.toString("base64")}`, bytes: buf.byteLength };
	}
	const bf = Bun.file(path);
	const imgApi = (bf as unknown as { image?: () => { resize: (w: number, h: number, opts: { fit: string }) => { webp: (opts: { quality: number }) => { bytes: () => Promise<Uint8Array> } } } }).image;
	if (typeof imgApi === "function" && (mime === "image/png" || mime === "image/jpeg" || mime === "image/webp")) {
		for (const [dim, quality] of [[1200, 72], [800, 58], [560, 48]] as const) {
			try {
				const bytes = await imgApi.call(bf).resize(dim, dim, { fit: "inside" }).webp({ quality }).bytes();
				if (bytes.byteLength <= EXPORT_IMG_MAX_BYTES) {
					return { uri: `data:image/webp;base64,${Buffer.from(bytes).toString("base64")}`, bytes: bytes.byteLength };
				}
			} catch (err) {
				void err;
				break;
			}
		}
	}
	const raw = readFileSync(path);
	if (raw.byteLength > EXPORT_IMG_MAX_BYTES) return null;
	return { uri: `data:${mime};base64,${raw.toString("base64")}`, bytes: raw.byteLength };
}

export async function exportSpaceAssetsAsDataUris(
	dataDir: string,
	spaceId: string,
	refs?: readonly string[],
): Promise<{ map: Record<string, string>; totalBytes: number; skipped: string[] }> {
	const files = refs && refs.length
		? [...new Set(refs.map(r => (r.startsWith("asset:") ? r.slice(6) : r)))]
		: listSpaceAssets(dataDir, spaceId).map(a => a.file);
	const map: Record<string, string> = {};
	const skipped: string[] = [];
	let totalBytes = 0;
	for (const file of files) {
		const resolved = resolveSpaceAsset(dataDir, spaceId, file);
		if (!resolved) {
			skipped.push(file);
			continue;
		}
		const encoded = await toBoundedDataUri(resolved.path, resolved.mime);
		if (!encoded || totalBytes + encoded.bytes > EXPORT_TOTAL_MAX_BYTES) {
			skipped.push(file);
			continue;
		}
		totalBytes += encoded.bytes;
		map[`asset:${file}`] = encoded.uri;
	}
	return { map, totalBytes, skipped };
}
