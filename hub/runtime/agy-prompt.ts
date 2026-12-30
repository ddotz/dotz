import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { ownIntent, summary } from "../activity.ts";
import { secretPath } from "../files.ts";
import { mapLimit } from "../map-limit.ts";
import type { ActivityRow } from "./types.ts";

type Json = Record<string, any>;

const MAX_TOOL_RESULT_CHARS = 4000;
const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const ALLOWED_IMAGE_MIMES = new Set(Object.values(IMAGE_MIME));
const COMPRESSIBLE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const ATTACH_LINE = /^\[attachment\]\s+(?:.+?\s+)?(?:\(([a-z0-9.+-]+\/[a-z0-9.+-]+(?:\s*;[^)]*)?)\)\s+)?(\/[^\r\n]+)$/i;
const SKIPPABLE_FS_CODES = new Set(["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR", "ENAMETOOLONG", "ELOOP", "EINVAL", "EIO"]);
const MAX_PROMPT_IMAGES = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_RAW_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MAX_DIM = 1600;
const IMAGE_COMPRESS_MIN_BYTES = 256 * 1024;
const IMAGE_QUALITY = 82;

export type PromptImageHandle = {
	metadata(): Promise<{ width?: number; height?: number; format?: string }>;
	resize(width: number, height: number, opts?: { fit?: "inside" }): PromptImageHandle;
	webp(opts?: { quality?: number }): PromptImageHandle;
	jpeg(opts?: { quality?: number }): PromptImageHandle;
	bytes(): Promise<Uint8Array>;
};

export type PromptBlocksOpts = {
	maxDim?: number;
	minCompressBytes?: number;
	quality?: number;
	format?: "webp" | "jpeg";
	openImage?: (path: string) => PromptImageHandle | undefined;
};

export const textOf = (content: unknown): string => {
	if (!content || typeof content !== "object") return "";
	const c = content as Json;
	if (c.type === "text") return String(c.text ?? "");
	if (c.type === "image") return `[image: ${typeof c.mimeType === "string" && c.mimeType ? c.mimeType : "image"}]`;
	if (c.type === "content") return textOf(c.content);
	return "";
};

export const clipResult = (s: string): string => {
	const clean = s.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{128,}/gi, "[image data omitted]");
	return clean.length > MAX_TOOL_RESULT_CHARS ? `${clean.slice(0, MAX_TOOL_RESULT_CHARS)}…` : clean;
};

export function toolResultText(u: Json, clip = true): string {
	const fromContent = Array.isArray(u.content) ? u.content.map(textOf).filter(Boolean).join("\n") : "";
	const raw = fromContent
		? fromContent
		: typeof u.rawOutput === "string"
		? u.rawOutput
		: u.rawOutput === undefined || u.rawOutput === null
		? ""
		: JSON.stringify(u.rawOutput, (k, v) => (k === "data" && typeof v === "string" && v.length > 256 ? `[omitted ${v.length} chars]` : v));
	return clip ? clipResult(raw) : raw.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{128,}/gi, "[image data omitted]");
}

export function toolRow(u: Json): ActivityRow {
	const args = u.rawInput && typeof u.rawInput === "object" ? (u.rawInput as Json) : {};
	const own = typeof args.toolSummary === "string" && args.toolSummary.trim() ? args.toolSummary : undefined;
	const tool = String(u.name ?? u.kind ?? "tool");
	const imgSub = tool === "invoke_subagent" && args.TypeName === "image-generator";
	const imgFallback = imgSub ? (typeof args.Role === "string" && args.Role.trim() ? args.Role : typeof args.Prompt === "string" && args.Prompt.trim() ? args.Prompt : "이미지 생성") : undefined;
	const fallback = imgFallback ?? (typeof u.title === "string" && u.title.trim() ? u.title : undefined);
	const label = summary(args, own ?? fallback);
	return { type: "tool_call", tool, call_id: String(u.toolCallId ?? ""), intent: label, ...(ownIntent(args, own) ? { said: true } : {}), text: label ? `${tool}: ${label}` : tool, args: JSON.stringify(args, null, 2) };
}

function normalizeMimeHint(raw: string): string {
	const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
	return base === "image/jpg" ? "image/jpeg" : base;
}

function imageCandidates(text: string): { file: string; mimeType: string }[] {
	const out: { file: string; mimeType: string }[] = [];
	const seen = new Set<string>();
	for (const raw of text.split("\n")) {
		const m = ATTACH_LINE.exec(raw.trim());
		if (!m) continue;
		const file = m[2]!.trim();
		const hinted = m[1] ? normalizeMimeHint(m[1]) : undefined;
		const mimeType = hinted ? (ALLOWED_IMAGE_MIMES.has(hinted) ? hinted : undefined) : IMAGE_MIME[extname(file).toLowerCase()];
		if (!mimeType || seen.has(file) || secretPath(file)) continue;
		seen.add(file);
		out.push({ file, mimeType });
	}
	return out;
}

function isSkippableFsError(e: unknown): boolean {
	const code = (e as NodeJS.ErrnoException)?.code;
	return typeof code === "string" && SKIPPABLE_FS_CODES.has(code);
}

function defaultOpenImage(path: string): PromptImageHandle | undefined {
	const file = Bun.file(path) as unknown as { image?: () => PromptImageHandle };
	return typeof file.image === "function" ? file.image() : undefined;
}

async function normalizeImage(file: string, mimeType: string, rawSize: number, opts: PromptBlocksOpts): Promise<{ bytes: Buffer; mimeType: string } | undefined> {
	if (rawSize > MAX_RAW_IMAGE_BYTES) return undefined;
	const maxDim = opts.maxDim ?? IMAGE_MAX_DIM;
	const minCompressBytes = opts.minCompressBytes ?? IMAGE_COMPRESS_MIN_BYTES;
	const quality = opts.quality ?? IMAGE_QUALITY;
	const format = opts.format ?? "webp";
	const openImage = opts.openImage ?? defaultOpenImage;

	if (COMPRESSIBLE_IMAGE_MIMES.has(mimeType)) {
		try {
			const img = openImage(file);
			if (img) {
				const meta = await img.metadata();
				const longEdge = Math.max(meta.width ?? 0, meta.height ?? 0);
				const needsResize = longEdge > maxDim;
				if (needsResize || rawSize > minCompressBytes) {
					const pipeline = needsResize ? img.resize(maxDim, maxDim, { fit: "inside" }) : img;
					const encoded = format === "jpeg" ? await pipeline.jpeg({ quality }).bytes() : await pipeline.webp({ quality }).bytes();
					if (encoded.byteLength > 0 && encoded.byteLength < rawSize) {
						return {
							bytes: Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength),
							mimeType: format === "jpeg" ? "image/jpeg" : "image/webp",
						};
					}
				}
			}
		} catch (err) {
			void err;
		}
	}
	if (rawSize > MAX_IMAGE_BYTES) return undefined;
	return { bytes: readFileSync(file), mimeType };
}

export function promptBlocks(text: string, allowImages: boolean): Json[] {
	const blocks: Json[] = [{ type: "text", text }];
	if (!allowImages || !text.includes("[attachment]")) return blocks;
	let total = 0;
	for (const { file, mimeType } of imageCandidates(text)) {
		if (blocks.length - 1 >= MAX_PROMPT_IMAGES) break;
		try {
			const st = statSync(file);
			if (!st.isFile() || !st.size || st.size > MAX_IMAGE_BYTES || total + st.size > MAX_TOTAL_IMAGE_BYTES) continue;
			blocks.push({ type: "image", data: readFileSync(file).toString("base64"), mimeType });
			total += st.size;
		} catch (e) {
			if (!isSkippableFsError(e)) throw e;
		}
	}
	return blocks;
}

export async function promptBlocksAsync(text: string, allowImages: boolean, opts: PromptBlocksOpts = {}): Promise<Json[]> {
	const blocks: Json[] = [{ type: "text", text }];
	if (!allowImages || !text.includes("[attachment]")) return blocks;
	const ready: { file: string; mimeType: string; size: number }[] = [];
	for (const { file, mimeType } of imageCandidates(text)) {
		if (ready.length >= MAX_PROMPT_IMAGES * 2) break;
		try {
			const st = statSync(file);
			if (!st.isFile() || !st.size || st.size > MAX_RAW_IMAGE_BYTES) continue;
			ready.push({ file, mimeType, size: st.size });
		} catch (e) {
			if (!isSkippableFsError(e)) throw e;
		}
	}
	if (!ready.length) return blocks;
	const normalized = await mapLimit(ready, MAX_PROMPT_IMAGES, async ({ file, mimeType, size }) => {
		try {
			return await normalizeImage(file, mimeType, size, opts);
		} catch (e) {
			if (!isSkippableFsError(e)) throw e;
			return undefined;
		}
	});
	let total = 0;
	for (const item of normalized) {
		if (blocks.length - 1 >= MAX_PROMPT_IMAGES) break;
		if (!item || !item.bytes.length || item.bytes.length > MAX_IMAGE_BYTES || total + item.bytes.length > MAX_TOTAL_IMAGE_BYTES) continue;
		blocks.push({ type: "image", data: item.bytes.toString("base64"), mimeType: item.mimeType });
		total += item.bytes.length;
	}
	return blocks;
}
