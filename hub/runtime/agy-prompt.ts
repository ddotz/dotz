import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { secretPath } from "../files.ts";

type Json = Record<string, any>;

const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const ALLOWED_IMAGE_MIMES = new Set(Object.values(IMAGE_MIME));
const ATTACH_LINE = /^\[attachment\]\s+(?:.+?\s+)?(?:\(([^)\s]+)\)\s+)?(\/[^\r\n]+)$/;
const MAX_PROMPT_IMAGES = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;

export function promptBlocks(text: string, allowImages: boolean): Json[] {
	const blocks: Json[] = [{ type: "text", text }];
	if (!allowImages || !text.includes("[attachment]")) return blocks;
	const seen = new Set<string>();
	let total = 0;
	for (const raw of text.split("\n")) {
		if (blocks.length - 1 >= MAX_PROMPT_IMAGES) break;
		const m = ATTACH_LINE.exec(raw.trim());
		if (!m) continue;
		const file = m[2]!.trim();
		const hinted = m[1]?.toLowerCase();
		const mimeType = hinted ? (ALLOWED_IMAGE_MIMES.has(hinted) ? hinted : undefined) : IMAGE_MIME[extname(file).toLowerCase()];
		if (!mimeType || seen.has(file) || secretPath(file)) continue;
		try {
			const st = statSync(file);
			if (!st.isFile() || !st.size || st.size > MAX_IMAGE_BYTES || total + st.size > MAX_TOTAL_IMAGE_BYTES) continue;
			blocks.push({ type: "image", data: readFileSync(file).toString("base64"), mimeType });
			seen.add(file);
			total += st.size;
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code !== "ENOENT" && code !== "EACCES" && code !== "EPERM" && code !== "EISDIR" && code !== "ENOTDIR") throw e;
		}
	}
	return blocks;
}
