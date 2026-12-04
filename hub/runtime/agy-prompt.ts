import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { ownIntent, summary } from "../activity.ts";
import { secretPath } from "../files.ts";
import type { ActivityRow } from "./types.ts";

type Json = Record<string, any>;

const MAX_TOOL_RESULT_CHARS = 4000;
const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const ALLOWED_IMAGE_MIMES = new Set(Object.values(IMAGE_MIME));
const ATTACH_LINE = /^\[attachment\]\s+(?:.+?\s+)?(?:\(([^)\s]+)\)\s+)?(\/[^\r\n]+)$/;
const MAX_PROMPT_IMAGES = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;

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
