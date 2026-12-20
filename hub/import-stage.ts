import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";

export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
export const MAX_JSON_BODY_BYTES = 28 * 1024 * 1024;
export const MAX_FOLDER_FILES = 500;

const SPAWN_TIMEOUT_MS = 30_000;
const IGNORED_TOP = new Set(["__MACOSX", ".DS_Store"]);
const NON_WRAPPER_DIRS = new Set(["skills", "rules", "agents"]);
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;

export type ImportArchivePayload = { ok: true; kind: "archive"; name: string; bytes: Uint8Array };
export type ImportFolderFile = { path: string; bytes: Uint8Array };
export type ImportFolderPayload = { ok: true; kind: "folder"; folderName: string; files: ImportFolderFile[] };
export type ImportPayload = ImportArchivePayload | ImportFolderPayload;
export type ParseImportResult = ImportPayload | { ok: false; status: number; error: string };
export type StagedImport =
	| { ok: true; sourceDir: string; canonicalSource: string; displayName: string; cleanup: () => void }
	| { ok: false; status: number; error: string };

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const isWithinRoot = (target: string, root: string): boolean => target === root || target.startsWith(root + sep);
export const resolveCanonical = (p: string): string | null => { try { return realpathSync(p); } catch (err) { void err; return null; } };
export const cleanupPath = (target: string): void => { try { rmSync(target, { recursive: true, force: true }); } catch (err) { void err; } };

export function isSafeRelativeEntryPath(entry: string): boolean {
	if (!entry || entry.includes("\0")) return false;
	if (entry.startsWith("/") || entry.startsWith("~") || entry.startsWith("\\")) return false;
	if (/^[a-zA-Z]:/.test(entry)) return false;
	if (entry.split(/[\\/]/).includes("..")) return false;
	return true;
}

export function slugifyImportName(raw: string, fallback: string, maxLen: number): string {
	const stripped = raw.trim().replace(/^@[^/]+\//, "").replace(/\.(tar\.gz|tgz|zip)$/i, "");
	const cleaned = stripped
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
		.slice(0, maxLen)
		.replace(/[^a-z0-9]+$/g, "");
	return cleaned && SAFE_SLUG_RE.test(cleaned) ? cleaned : fallback;
}

function archiveFormat(name: string): "zip" | "tar" | null {
	const lower = name.trim().toLowerCase();
	if (lower.endsWith(".zip")) return "zip";
	if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar";
	return null;
}

function stripArchiveExt(name: string): string {
	return name.trim().replace(/\.(tar\.gz|tgz|zip)$/i, "").trim();
}

function decodeBase64Bytes(rawB64: string): Uint8Array {
	const trimmed = rawB64.trim();
	if (!trimmed) return new Uint8Array(0);
	const clean = trimmed.includes(",") ? trimmed.slice(trimmed.indexOf(",") + 1) : trimmed;
	const buf = Buffer.from(clean, "base64");
	return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function readLimitedBytes(req: Request, maxBytes: number): Promise<Uint8Array | null> {
	const cl = req.headers.get("content-length");
	if (cl && Number(cl) > maxBytes) return null;
	if (!req.body) return new Uint8Array(0);
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > maxBytes) {
			reader.cancel().catch(() => false);
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

function parseFolderFiles(rawFolderName: unknown, rawFiles: unknown[]): ParseImportResult {
	const folderName = typeof rawFolderName === "string" ? rawFolderName.trim() : "";
	const files: ImportFolderFile[] = [];
	let totalBytes = 0;
	for (const item of rawFiles) {
		if (!isPlainObject(item) || typeof item.path !== "string" || typeof item.dataBase64 !== "string") {
			return { ok: false, status: 400, error: "each folder entry requires path and dataBase64" };
		}
		if (!isSafeRelativeEntryPath(item.path) || item.path.includes("\\")) {
			return { ok: false, status: 400, error: "unsafe folder file path rejected" };
		}
		const normalized = item.path.replace(/^(\.\/)+/, "");
		const parts = normalized.split("/");
		if (parts.some(seg => !seg || seg === "." || seg === "..")) {
			return { ok: false, status: 400, error: "unsafe folder file path rejected" };
		}
		if (parts.includes("__MACOSX") || parts[parts.length - 1] === ".DS_Store") continue;
		if (files.length >= MAX_FOLDER_FILES) {
			return { ok: false, status: 400, error: `folder exceeds ${MAX_FOLDER_FILES} files limit` };
		}
		const bytes = decodeBase64Bytes(item.dataBase64);
		totalBytes += bytes.byteLength;
		if (totalBytes > MAX_IMPORT_BYTES) {
			return { ok: false, status: 413, error: "folder exceeds 20MB limit" };
		}
		files.push({ path: normalized, bytes });
	}
	if (files.length === 0) return { ok: false, status: 400, error: "folder contains no importable files" };
	return { ok: true, kind: "folder", folderName, files };
}

export async function parseImportBody(req: Request): Promise<ParseImportResult> {
	const ct = (req.headers.get("content-type") ?? "").toLowerCase();
	if (ct.includes("multipart/form-data")) {
		const cl = req.headers.get("content-length");
		if (cl && Number(cl) > MAX_JSON_BODY_BYTES) return { ok: false, status: 413, error: "archive exceeds 20MB limit" };
		let form: FormData;
		try {
			form = await req.formData();
		} catch (err) {
			void err;
			return { ok: false, status: 400, error: "invalid multipart form data" };
		}
		const entry = form.get("file");
		if (!(entry instanceof Blob)) return { ok: false, status: 400, error: "file field required" };
		const fileName = entry instanceof File && entry.name ? entry.name : "import.zip";
		if (entry.size <= 0 || entry.size > MAX_IMPORT_BYTES) {
			return { ok: false, status: entry.size > MAX_IMPORT_BYTES ? 413 : 400, error: "archive size must be between 1 byte and 20MB" };
		}
		const bytes = new Uint8Array(await entry.arrayBuffer());
		return { ok: true, kind: "archive", name: fileName, bytes };
	}
	const raw = await readLimitedBytes(req, MAX_JSON_BODY_BYTES);
	if (!raw) return { ok: false, status: 413, error: "request body exceeds limit" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(raw));
	} catch (err) {
		void err;
		return { ok: false, status: 400, error: "invalid JSON body" };
	}
	if (!isPlainObject(parsed)) return { ok: false, status: 400, error: "JSON object required" };
	if (Array.isArray(parsed.files)) return parseFolderFiles(parsed.folderName, parsed.files);
	const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
	const rawB64 = typeof parsed.dataBase64 === "string" ? parsed.dataBase64.trim() : "";
	if (!name || !rawB64) return { ok: false, status: 400, error: "name and dataBase64 are required" };
	const bytes = decodeBase64Bytes(rawB64);
	if (bytes.byteLength <= 0 || bytes.byteLength > MAX_IMPORT_BYTES) {
		return { ok: false, status: bytes.byteLength > MAX_IMPORT_BYTES ? 413 : 400, error: "archive size must be between 1 byte and 20MB" };
	}
	return { ok: true, kind: "archive", name, bytes };
}

function verifyTreeNoEscape(dir: string, canonicalRoot: string): string | null {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch (err) {
		void err;
		return "failed to inspect staged directory";
	}
	for (const name of entries) {
		const full = join(dir, name);
		let lst;
		try {
			lst = lstatSync(full);
		} catch (err) {
			void err;
			return "failed to stat staged entry";
		}
		if (lst.isSymbolicLink()) return "symlinks are not allowed in imported package";
		const resolved = resolveCanonical(full);
		if (!resolved || !isWithinRoot(resolved, canonicalRoot)) return "staged entry escapes staging directory";
		if (lst.isDirectory()) {
			const err = verifyTreeNoEscape(full, canonicalRoot);
			if (err) return err;
		}
	}
	return null;
}

function locateExtractedRoot(stageDir: string): { dir: string; unwrappedName: string } | null {
	let kids: string[];
	try {
		kids = readdirSync(stageDir).filter(name => !IGNORED_TOP.has(name));
	} catch (err) {
		void err;
		return null;
	}
	if (kids.length === 0) return null;
	if (kids.length === 1 && !NON_WRAPPER_DIRS.has(kids[0]!)) {
		const sub = join(stageDir, kids[0]!);
		try {
			const st = lstatSync(sub);
			if (st.isDirectory() && !st.isSymbolicLink()) return { dir: sub, unwrappedName: kids[0]! };
		} catch (err) {
			void err;
			return null;
		}
	}
	return { dir: stageDir, unwrappedName: "" };
}

const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 2000;

function inspectArchiveMeta(fmt: "zip" | "tar", tmpArchive: string): { ok: true } | { ok: false; status: number; error: string } {
	const metaCmd = fmt === "zip" ? ["unzip", "-Z", "-s", tmpArchive] : ["tar", "-tvzf", tmpArchive];
	const proc = Bun.spawnSync(metaCmd, { stdout: "pipe", stderr: "pipe", timeout: SPAWN_TIMEOUT_MS });
	if (proc.exitCode !== 0) return { ok: false, status: 400, error: "failed to inspect archive entries" };
	const lines = proc.stdout.toString("utf8").split(/\r?\n/).filter(Boolean);
	let totalBytes = 0;
	let count = 0;
	for (const line of lines) {
		const trimmed = line.trim();
		if (fmt === "zip" && (/^Archive:/i.test(trimmed) || /^\d+\s+files?,/i.test(trimmed) || /^Empty zipfile/i.test(trimmed))) continue;
		const mode = trimmed[0];
		if (!mode) continue;
		if (mode === "l" || mode === "h" || mode === "b" || mode === "c" || mode === "p") {
			return { ok: false, status: 400, error: "archive contains forbidden link or special file" };
		}
		if (fmt === "tar" && (trimmed.includes(" -> ") || trimmed.includes(" link to "))) {
			return { ok: false, status: 400, error: "archive contains forbidden link entry" };
		}
		count++;
		if (count > MAX_ARCHIVE_ENTRIES) return { ok: false, status: 400, error: "archive has too many entries" };
		const parts = trimmed.split(/\s+/);
		const sizeToken = fmt === "zip" ? parts[3] : parts[4];
		const bytes = Number(sizeToken);
		if (Number.isFinite(bytes) && bytes > 0) {
			totalBytes += bytes;
			if (totalBytes > MAX_UNCOMPRESSED_BYTES) return { ok: false, status: 413, error: "uncompressed archive exceeds size limit" };
		}
	}
	return { ok: true };
}

function stageArchive(payload: ImportArchivePayload, stagingParentDir: string, stamp: string, tmpStageDir: string): { ok: true; unwrappedName: string; displayHint: string } | { ok: false; status: number; error: string } {
	const fmt = archiveFormat(payload.name);
	if (!fmt) return { ok: false, status: 400, error: "only .zip, .tar.gz, or .tgz archives are supported" };
	const tmpArchive = join(stagingParentDir, `.tmp-import-${stamp}.${fmt === "zip" ? "zip" : "tar.gz"}`);
	try {
		writeFileSync(tmpArchive, payload.bytes);
		const listCmd = fmt === "zip" ? ["unzip", "-Z1", tmpArchive] : ["tar", "-tzf", tmpArchive];
		const listProc = Bun.spawnSync(listCmd, { stdout: "pipe", stderr: "pipe", timeout: SPAWN_TIMEOUT_MS });
		if (listProc.exitCode !== 0) return { ok: false, status: 400, error: "failed to read archive entries" };
		const entries = listProc.stdout.toString("utf8").split(/\r?\n/).filter(Boolean);
		if (entries.length === 0) return { ok: false, status: 400, error: "archive is empty" };
		if (entries.length > MAX_ARCHIVE_ENTRIES) return { ok: false, status: 400, error: "archive has too many entries" };
		for (const entry of entries) {
			if (!isSafeRelativeEntryPath(entry)) return { ok: false, status: 400, error: "unsafe archive entry path rejected" };
		}
		const meta = inspectArchiveMeta(fmt, tmpArchive);
		if (!meta.ok) return meta;
		mkdirSync(tmpStageDir, { recursive: true });
		const extractCmd = fmt === "zip" ? ["unzip", "-q", tmpArchive, "-d", tmpStageDir] : ["tar", "-xzf", tmpArchive, "-C", tmpStageDir];
		const extractProc = Bun.spawnSync(extractCmd, { stdout: "pipe", stderr: "pipe", timeout: SPAWN_TIMEOUT_MS });
		if (extractProc.exitCode !== 0) return { ok: false, status: 400, error: "failed to extract archive" };
		return { ok: true, unwrappedName: "", displayHint: stripArchiveExt(payload.name) };
	} finally {
		cleanupPath(tmpArchive);
	}
}

function stageFolder(payload: ImportFolderPayload, tmpStageDir: string): { ok: true; displayHint: string } | { ok: false; status: number; error: string } {
	mkdirSync(tmpStageDir, { recursive: true });
	const canonicalStage = resolveCanonical(tmpStageDir);
	if (!canonicalStage) return { ok: false, status: 500, error: "failed to resolve staging directory" };
	for (const file of payload.files) {
		if (!isSafeRelativeEntryPath(file.path) || file.path.includes("\\")) {
			return { ok: false, status: 400, error: "unsafe folder file path rejected" };
		}
		const tmpTarget = join(canonicalStage, file.path);
		const parent = dirname(tmpTarget);
		mkdirSync(parent, { recursive: true });
		const canonicalParent = resolveCanonical(parent);
		if (!canonicalParent || !isWithinRoot(canonicalParent, canonicalStage)) {
			return { ok: false, status: 400, error: "folder entry escapes staging directory" };
		}
		if (existsSync(tmpTarget)) {
			const existing = lstatSync(tmpTarget, { throwIfNoEntry: false });
			if (existing && (existing.isDirectory() || existing.isSymbolicLink())) {
				return { ok: false, status: 400, error: "conflicting folder entry path" };
			}
		}
		writeFileSync(tmpTarget, file.bytes);
	}
	return { ok: true, displayHint: payload.folderName };
}

export function stageImportPayload(payload: ImportPayload, stagingParentDir: string): StagedImport {
	mkdirSync(stagingParentDir, { recursive: true });
	const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
	const tmpStageDir = join(stagingParentDir, `.staging-${stamp}`);
	const cleanup = () => cleanupPath(tmpStageDir);

	const prepared = payload.kind === "archive"
		? stageArchive(payload, stagingParentDir, stamp, tmpStageDir)
		: stageFolder(payload, tmpStageDir);
	if (!prepared.ok) {
		cleanup();
		return prepared;
	}
	const canonicalStage = resolveCanonical(tmpStageDir);
	if (!canonicalStage) {
		cleanup();
		return { ok: false, status: 400, error: "failed to resolve staging directory" };
	}
	const treeErr = verifyTreeNoEscape(canonicalStage, canonicalStage);
	if (treeErr) {
		cleanup();
		return { ok: false, status: 400, error: treeErr };
	}
	const located = locateExtractedRoot(tmpStageDir);
	if (!located) {
		cleanup();
		return { ok: false, status: 400, error: "staged root directory is empty or invalid" };
	}
	const canonicalSource = resolveCanonical(located.dir);
	if (!canonicalSource || !isWithinRoot(canonicalSource, canonicalStage)) {
		cleanup();
		return { ok: false, status: 400, error: "failed to resolve staged root directory" };
	}
	const displayName = prepared.displayHint || located.unwrappedName;
	return { ok: true, sourceDir: located.dir, canonicalSource, displayName, cleanup };
}
