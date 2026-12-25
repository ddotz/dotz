// Zero-token automatic body preview for attached text drafts (`.md` / `.txt` in `[file]` lines).
// Runs in the gateway's shared output path (outbound.ts and lanewire.ts) so web and messenger (Discord, etc.)
// surfaces render the exact same masked, length-bounded preview when the message omitted the draft text.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join } from "node:path";
import { DATA_DIR, expand } from "./config.ts";
import { allowedRoots, fileLinePaths, resolveAllowed } from "./files.ts";
import { maskSecrets } from "./public-scrub.ts";

export type DraftPreviewOpts = {
	maxChars?: number;
	maxFiles?: number;
	maxFileBytes?: number;
};

const DRAFT_EXTS = new Set([".md", ".txt"]);
const DEFAULT_MAX_CHARS = 900;
const DEFAULT_MAX_FILES = 2;
const DEFAULT_MAX_FILE_BYTES = 16_384;
const PREVIEW_HEADER_RE = /\*\*미리보기\s*·\s*`[^`]+`\*\*/;
const SEND_APPROVAL_RE = /^\s*>\s*(?:받는이|대상|대화방)\s*[:：]/m;
const DECISION_RE = /^\s*결정\s*[:：]/m;
const EXTRA_SECRET_RE = /\b(?:Bearer\s+[A-Za-z0-9._-]{12,}|(?:token|secret|apikey|api_key|password)\s*[:=]\s*[^\s,;]+)/gi;
const FILE_LINE_RE = /^\s*\[file\]\s+.+$/gm;

function readBoundedUtf8(filePath: string, maxBytes: number): { text: string; truncatedByBytes: boolean; totalBytes: number } | undefined {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(filePath);
	} catch {
		// unreadable or missing file is skipped
		return undefined;
	}
	if (!st.isFile() || st.size === 0) return undefined;
	const toRead = Math.min(st.size, maxBytes);
	const buf = Buffer.alloc(toRead);
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const bytes = readSync(fd, buf, 0, toRead, 0);
		return {
			text: buf.subarray(0, bytes).toString("utf8"),
			truncatedByBytes: st.size > bytes,
			totalBytes: st.size,
		};
	} catch {
		// file became unreadable during open/read
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error on already-closed fd
			}
		}
	}
}

const normalize = (s: string): string => s.replace(/\s+/g, " ").trim();

function bodyAlreadyIncluded(messageWithoutFiles: string, draftText: string): boolean {
	const msgNorm = normalize(messageWithoutFiles);
	const draftNorm = normalize(draftText);
	if (!draftNorm) return true;
	if (!msgNorm) return false;
	if (msgNorm.includes(draftNorm)) return true;
	const sampleLen = Math.min(draftNorm.length, 100);
	if (sampleLen >= 30 && msgNorm.includes(draftNorm.slice(0, sampleLen))) return true;
	// Check non-empty meaningful lines: if at least 60% of the first few lines already appear, treat as included.
	const lines = draftText
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(l => l.length >= 12)
		.slice(0, 6);
	if (!lines.length) return false;
	const hits = lines.filter(l => msgNorm.includes(normalize(l))).length;
	return hits / lines.length >= 0.6;
}

function sanitizePreview(raw: string, maxChars: number, truncatedByBytes: boolean): string {
	const masked = maskSecrets(raw.replace(EXTRA_SECRET_RE, "[REDACTED]")).text.replace(/\r\n/g, "\n").trim();
	if (!masked) return "";
	const clipped = masked.length > maxChars || truncatedByBytes;
	const body = masked.length > maxChars ? `${masked.slice(0, maxChars).trimEnd()}…` : truncatedByBytes ? `${masked}…` : masked;
	const quoted = body
		.split("\n")
		.map(line => (line.trim() ? `> ${line}` : ">"))
		.join("\n");
	return clipped ? `${quoted}\n> _(앞부분 미리보기 · 전문은 첨부 파일 확인)_` : quoted;
}

function findFirstFileIndex(text: string): number {
	let fence = false;
	let offset = 0;
	for (const line of text.split("\n")) {
		if (!fence ? /^\s*```[^`]*$/.test(line) : /^\s*```\s*$/.test(line)) {
			fence = !fence;
		} else if (!fence && /^\s*\[file\]\s+/.test(line)) {
			return offset;
		}
		offset += line.length + 1;
	}
	return -1;
}

/**
 * Automatically attaches a masked, bounded body preview block for attached `.md`/`.txt` draft `[file]` paths
 * when the message text omits the draft body. Pure local fs + string processing (0 LLM tokens).
 */
export function attachDraftPreviews(text: string, opts: DraftPreviewOpts = {}): string {
	if (!text || !text.includes("[file]")) return text;
	if (PREVIEW_HEADER_RE.test(text)) return text;
	// Never mutate structured send-approval cards (mail/comment/chat drafts already carry their quoted body).
	if (SEND_APPROVAL_RE.test(text) && DECISION_RE.test(text)) return text;

	const paths = fileLinePaths(text);
	if (!paths.length) return text;

	const maxChars = Math.max(80, opts.maxChars ?? DEFAULT_MAX_CHARS);
	const maxFiles = Math.max(1, opts.maxFiles ?? DEFAULT_MAX_FILES);
	const maxFileBytes = Math.max(512, opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
	const prose = text.replace(FILE_LINE_RE, "").trim();
	const roots = allowedRoots([join(DATA_DIR, "qa"), join(DATA_DIR, "projects")]);

	const blocks: string[] = [];
	const seen = new Set<string>();
	for (const rawPath of paths) {
		if (blocks.length >= maxFiles) break;
		const resolved = expand(rawPath);
		if (!isAbsolute(resolved) || seen.has(resolved)) continue;
		seen.add(resolved);
		const ext = extname(resolved).toLowerCase();
		if (!DRAFT_EXTS.has(ext)) continue;
		let safePath: string;
		try {
			safePath = resolveAllowed(resolved, roots);
		} catch (err) {
			void err;
			continue;
		}
		if (!DRAFT_EXTS.has(extname(safePath).toLowerCase()) || (safePath !== resolved && seen.has(safePath))) continue;
		seen.add(safePath);
		const loaded = readBoundedUtf8(safePath, maxFileBytes);
		if (!loaded) continue;
		if (bodyAlreadyIncluded(prose, loaded.text)) continue;
		const preview = sanitizePreview(loaded.text, maxChars, loaded.truncatedByBytes);
		if (!preview) continue;
		blocks.push(`**미리보기 · \`${basename(resolved)}\`**\n${preview}`);
	}

	if (!blocks.length) return text;

	const previewBlock = blocks.join("\n\n");
	const firstFileIdx = findFirstFileIndex(text);
	if (firstFileIdx < 0) return `${text.trimEnd()}\n\n${previewBlock}`;
	const before = text.slice(0, firstFileIdx).trimEnd();
	const after = text.slice(firstFileIdx).trimStart();
	return before ? `${before}\n\n${previewBlock}\n\n${after}` : `${previewBlock}\n\n${after}`;
}
