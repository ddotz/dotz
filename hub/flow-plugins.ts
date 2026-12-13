import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DATA_DIR, writeAtomic } from "./config.ts";
import { json } from "./routes-util.ts";

type FlowPluginKind = "image" | "video";
type FlowPluginRuntime = "bun" | "sh" | "exec";

type FlowPluginManifest = {
	id: string;
	name: string;
	version: string;
	description?: string;
	kinds: FlowPluginKind[];
	entry: string;
	runtime?: FlowPluginRuntime;
	autoDeliver?: boolean;
	config?: Record<string, unknown>;
};

type InstalledFlowPlugin = FlowPluginManifest & {
	enabled: boolean;
	installedAt: string;
	updatedAt: string;
};

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_JSON_BODY_BYTES = 28 * 1024 * 1024;
const SPAWN_TIMEOUT_MS = 30_000;
const VALID_KINDS = new Set<FlowPluginKind>(["image", "video"]);
const VALID_RUNTIMES = new Set<FlowPluginRuntime>(["bun", "sh", "exec"]);
const IGNORED_TOP = new Set(["__MACOSX", ".DS_Store"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function cleanupPath(target: string): void {
	try {
		rmSync(target, { recursive: true, force: true });
	} catch {
		return;
	}
}

function resolveCanonical(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

function isWithinRoot(target: string, root: string): boolean {
	return target === root || target.startsWith(root + sep);
}

function pluginsRootDir(dataDir: string): string {
	return join(dataDir, "flow", "plugins");
}

function registryFilePath(dataDir: string): string {
	return join(dataDir, "flow", "plugins.json");
}

function parseManifestObject(raw: unknown): { ok: true; manifest: FlowPluginManifest } | { ok: false; error: string } {
	if (!isPlainObject(raw)) return { ok: false, error: "plugin.json must be a JSON object" };
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	if (!PLUGIN_ID_RE.test(id)) return { ok: false, error: "invalid plugin id" };
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!name || name.length > 120) return { ok: false, error: "invalid plugin name" };
	const version = typeof raw.version === "string" ? raw.version.trim() : "";
	if (!version || version.length > 40) return { ok: false, error: "invalid plugin version" };
	if (!Array.isArray(raw.kinds) || raw.kinds.length === 0) return { ok: false, error: "plugin kinds required" };
	const kinds: FlowPluginKind[] = [];
	for (const k of raw.kinds) {
		if (typeof k !== "string" || !VALID_KINDS.has(k as FlowPluginKind)) return { ok: false, error: "invalid plugin kind" };
		if (!kinds.includes(k as FlowPluginKind)) kinds.push(k as FlowPluginKind);
	}
	const entry = typeof raw.entry === "string" ? raw.entry.trim() : "";
	if (!entry || entry.includes("\0") || entry.startsWith("/") || entry.startsWith("~") || entry.startsWith("\\") || entry.split(/[\\/]/).includes("..")) {
		return { ok: false, error: "invalid plugin entry path" };
	}
	let runtime: FlowPluginRuntime | undefined;
	if (raw.runtime !== undefined) {
		if (typeof raw.runtime !== "string" || !VALID_RUNTIMES.has(raw.runtime as FlowPluginRuntime)) {
			return { ok: false, error: "invalid plugin runtime" };
		}
		runtime = raw.runtime as FlowPluginRuntime;
	}
	let description: string | undefined;
	if (raw.description !== undefined) {
		if (typeof raw.description !== "string") return { ok: false, error: "invalid plugin description" };
		const trimmed = raw.description.trim();
		if (trimmed.length > 400) return { ok: false, error: "plugin description too long" };
		if (trimmed) description = trimmed;
	}
	let autoDeliver: boolean | undefined;
	if (raw.autoDeliver !== undefined) {
		if (typeof raw.autoDeliver !== "boolean") return { ok: false, error: "invalid autoDeliver flag" };
		autoDeliver = raw.autoDeliver;
	}
	let config: Record<string, unknown> | undefined;
	if (raw.config !== undefined) {
		if (!isPlainObject(raw.config)) return { ok: false, error: "invalid plugin config" };
		config = raw.config;
	}
	const manifest: FlowPluginManifest = {
		id,
		name,
		version,
		kinds,
		entry,
		...(description !== undefined ? { description } : {}),
		...(runtime !== undefined ? { runtime } : {}),
		...(autoDeliver !== undefined ? { autoDeliver } : {}),
		...(config !== undefined ? { config } : {}),
	};
	return { ok: true, manifest };
}

function readRegistry(dataDir: string): InstalledFlowPlugin[] {
	const file = registryFilePath(dataDir);
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as { plugins?: unknown };
		if (!parsed || !Array.isArray(parsed.plugins)) return [];
		const out: InstalledFlowPlugin[] = [];
		for (const item of parsed.plugins) {
			const res = parseManifestObject(item);
			if (!res.ok) continue;
			const rec = item as Partial<InstalledFlowPlugin>;
			out.push({
				...res.manifest,
				enabled: typeof rec.enabled === "boolean" ? rec.enabled : true,
				installedAt: typeof rec.installedAt === "string" ? rec.installedAt : new Date(0).toISOString(),
				updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date(0).toISOString(),
			});
		}
		return out;
	} catch {
		return [];
	}
}

function writeRegistry(dataDir: string, plugins: InstalledFlowPlugin[]): void {
	const file = registryFilePath(dataDir);
	mkdirSync(dirname(file), { recursive: true });
	writeAtomic(file, `${JSON.stringify({ plugins }, null, 2)}\n`);
}

function isSafeArchiveEntry(entry: string): boolean {
	if (!entry || entry.includes("\0")) return false;
	if (entry.startsWith("/") || entry.startsWith("~") || entry.startsWith("\\")) return false;
	if (/^[a-zA-Z]:/.test(entry)) return false;
	if (entry.split(/[\\/]/).includes("..")) return false;
	return true;
}

function verifyTreeNoEscape(dir: string, canonicalRoot: string): string | null {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return "failed to inspect extracted plugin directory";
	}
	for (const name of entries) {
		const full = join(dir, name);
		let lst;
		try {
			lst = lstatSync(full);
		} catch {
			return "failed to stat extracted entry";
		}
		if (lst.isSymbolicLink()) {
			const resolved = resolveCanonical(full);
			if (!resolved || !isWithinRoot(resolved, canonicalRoot)) {
				return "symlink escapes plugin directory";
			}
			continue;
		}
		if (lst.isDirectory()) {
			const err = verifyTreeNoEscape(full, canonicalRoot);
			if (err) return err;
		}
	}
	return null;
}

function locateExtractedPluginRoot(stageDir: string): string | null {
	const rootManifest = join(stageDir, "plugin.json");
	if (existsSync(rootManifest)) {
		try {
			if (lstatSync(rootManifest).isFile()) return stageDir;
		} catch {
			return null;
		}
	}
	let kids: string[];
	try {
		kids = readdirSync(stageDir).filter(name => !IGNORED_TOP.has(name));
	} catch {
		return null;
	}
	if (kids.length !== 1) return null;
	const sub = join(stageDir, kids[0]!);
	try {
		const st = lstatSync(sub);
		if (!st.isDirectory() || st.isSymbolicLink()) return null;
		const subManifest = join(sub, "plugin.json");
		if (!existsSync(subManifest) || !lstatSync(subManifest).isFile()) return null;
		return sub;
	} catch {
		return null;
	}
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

async function parseImportPayload(req: Request): Promise<{ ok: true; name: string; bytes: Uint8Array } | { ok: false; status: number; error: string }> {
	const ct = (req.headers.get("content-type") ?? "").toLowerCase();
	if (ct.includes("multipart/form-data")) {
		const cl = req.headers.get("content-length");
		if (cl && Number(cl) > MAX_JSON_BODY_BYTES) return { ok: false, status: 413, error: "archive exceeds 20MB limit" };
		let form: FormData;
		try {
			form = await req.formData();
		} catch {
			return { ok: false, status: 400, error: "invalid multipart form data" };
		}
		const entry = form.get("file");
		if (!(entry instanceof Blob)) return { ok: false, status: 400, error: "file field required" };
		const fileName = entry instanceof File ? entry.name : "plugin.zip";
		if (entry.size <= 0 || entry.size > MAX_ARCHIVE_BYTES) {
			return { ok: false, status: entry.size > MAX_ARCHIVE_BYTES ? 413 : 400, error: "archive size must be between 1 byte and 20MB" };
		}
		const bytes = new Uint8Array(await entry.arrayBuffer());
		return { ok: true, name: fileName, bytes };
	}
	const raw = await readLimitedBytes(req, MAX_JSON_BODY_BYTES);
	if (!raw) return { ok: false, status: 413, error: "request body exceeds limit" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(raw));
	} catch {
		return { ok: false, status: 400, error: "invalid JSON body" };
	}
	if (!isPlainObject(parsed)) return { ok: false, status: 400, error: "JSON object required" };
	const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
	const rawB64 = typeof parsed.dataBase64 === "string" ? parsed.dataBase64.trim() : "";
	if (!name || !rawB64) return { ok: false, status: 400, error: "name and dataBase64 are required" };
	const cleanB64 = rawB64.includes(",") ? rawB64.slice(rawB64.indexOf(",") + 1) : rawB64;
	const buf = Buffer.from(cleanB64, "base64");
	if (buf.byteLength <= 0 || buf.byteLength > MAX_ARCHIVE_BYTES) {
		return { ok: false, status: buf.byteLength > MAX_ARCHIVE_BYTES ? 413 : 400, error: "archive size must be between 1 byte and 20MB" };
	}
	return { ok: true, name, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
}

function archiveFormat(name: string): "zip" | "tar" | null {
	const lower = name.trim().toLowerCase();
	if (lower.endsWith(".zip")) return "zip";
	if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar";
	return null;
}

async function handleImport(req: Request, dataDir: string): Promise<Response> {
	const payload = await parseImportPayload(req);
	if (!payload.ok) return json({ ok: false, error: payload.error }, payload.status);
	const fmt = archiveFormat(payload.name);
	if (!fmt) return json({ ok: false, error: "only .zip, .tar.gz, or .tgz archives are supported" }, 400);

	const pluginsDir = pluginsRootDir(dataDir);
	mkdirSync(pluginsDir, { recursive: true });
	const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
	const tmpArchive = join(pluginsDir, `.tmp-import-${stamp}.${fmt === "zip" ? "zip" : "tar.gz"}`);
	const tmpStageDir = join(pluginsDir, `.staging-${stamp}`);
	const tmpBackupDir = join(pluginsDir, `.backup-${stamp}`);

	try {
		writeFileSync(tmpArchive, payload.bytes);
		const listCmd = fmt === "zip" ? ["unzip", "-Z1", tmpArchive] : ["tar", "-tzf", tmpArchive];
		const listProc = Bun.spawnSync(listCmd, { stdout: "pipe", stderr: "pipe", timeout: SPAWN_TIMEOUT_MS });
		if (listProc.exitCode !== 0) {
			return json({ ok: false, error: "failed to read archive entries" }, 400);
		}
		const entries = listProc.stdout.toString("utf8").split(/\r?\n/).filter(Boolean);
		if (entries.length === 0) return json({ ok: false, error: "archive is empty" }, 400);
		for (const entry of entries) {
			if (!isSafeArchiveEntry(entry)) return json({ ok: false, error: "unsafe archive entry path rejected" }, 400);
		}

		mkdirSync(tmpStageDir, { recursive: true });
		const extractCmd = fmt === "zip" ? ["unzip", "-q", tmpArchive, "-d", tmpStageDir] : ["tar", "-xzf", tmpArchive, "-C", tmpStageDir];
		const extractProc = Bun.spawnSync(extractCmd, { stdout: "pipe", stderr: "pipe", timeout: SPAWN_TIMEOUT_MS });
		if (extractProc.exitCode !== 0) {
			return json({ ok: false, error: "failed to extract archive" }, 400);
		}

		const sourceDir = locateExtractedPluginRoot(tmpStageDir);
		if (!sourceDir) return json({ ok: false, error: "plugin.json not found at archive root or single folder" }, 400);
		const canonicalSource = resolveCanonical(sourceDir);
		if (!canonicalSource) return json({ ok: false, error: "failed to resolve extracted plugin directory" }, 400);
		const symErr = verifyTreeNoEscape(canonicalSource, canonicalSource);
		if (symErr) return json({ ok: false, error: symErr }, 400);

		let manifestJson: unknown;
		try {
			manifestJson = JSON.parse(readFileSync(join(canonicalSource, "plugin.json"), "utf8"));
		} catch {
			return json({ ok: false, error: "plugin.json is not valid JSON" }, 400);
		}
		const validated = parseManifestObject(manifestJson);
		if (!validated.ok) return json({ ok: false, error: validated.error }, 400);
		const manifest = validated.manifest;

		const entryPath = join(canonicalSource, manifest.entry);
		const canonicalEntry = resolveCanonical(entryPath);
		if (!canonicalEntry || !isWithinRoot(canonicalEntry, canonicalSource)) {
			return json({ ok: false, error: "plugin entry escapes plugin directory" }, 400);
		}
		try {
			if (!lstatSync(entryPath).isFile() || !statSync(canonicalEntry).isFile()) {
				return json({ ok: false, error: "plugin entry must be a regular file" }, 400);
			}
		} catch {
			return json({ ok: false, error: "plugin entry file not found" }, 400);
		}

		const destDir = join(pluginsDir, manifest.id);
		const hadExistingDir = existsSync(destDir);
		if (hadExistingDir) renameSync(destDir, tmpBackupDir);
		try {
			renameSync(sourceDir, destDir);
		} catch (err) {
			if (hadExistingDir && existsSync(tmpBackupDir) && !existsSync(destDir)) {
				renameSync(tmpBackupDir, destDir);
			}
			return json({ ok: false, error: err instanceof Error ? err.message : "failed to install plugin" }, 500);
		}

		const nowIso = new Date().toISOString();
		const current = readRegistry(dataDir);
		const prev = current.find(p => p.id === manifest.id);
		const installed: InstalledFlowPlugin = {
			...manifest,
			...(prev?.config !== undefined ? { config: prev.config } : {}),
			enabled: prev ? prev.enabled : true,
			installedAt: prev ? prev.installedAt : nowIso,
			updatedAt: nowIso,
		};
		const next = prev ? current.map(p => (p.id === manifest.id ? installed : p)) : [...current, installed];
		writeRegistry(dataDir, next);
		return json({ ok: true, plugin: installed, plugins: next });
	} finally {
		cleanupPath(tmpArchive);
		cleanupPath(tmpStageDir);
		cleanupPath(tmpBackupDir);
	}
}

function handleExportAll(dataDir: string): Response {
	const pluginsDir = pluginsRootDir(dataDir);
	const canonicalPlugins = resolveCanonical(pluginsDir);
	const installed = readRegistry(dataDir);
	const ids = installed
		.map(p => p.id)
		.filter(id => {
			if (!PLUGIN_ID_RE.test(id) || !canonicalPlugins) return false;
			const dir = resolveCanonical(join(pluginsDir, id));
			if (!dir || !isWithinRoot(dir, canonicalPlugins)) return false;
			try {
				return statSync(dir).isDirectory();
			} catch {
				return false;
			}
		});
	if (ids.length === 0) return json({ ok: false, error: "no installed plugins to export" }, 404);

	const tmpZip = join(tmpdir(), `flow-plugins-bundle-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.zip`);
	try {
		const proc = Bun.spawnSync(["zip", "-r", "-q", tmpZip, ...ids], {
			cwd: canonicalPlugins!,
			stdout: "pipe",
			stderr: "pipe",
			timeout: SPAWN_TIMEOUT_MS,
		});
		if (proc.exitCode !== 0 || !existsSync(tmpZip)) {
			return json({ ok: false, error: "failed to create plugin bundle archive" }, 500);
		}
		const zipBytes = readFileSync(tmpZip);
		return new Response(zipBytes, {
			status: 200,
			headers: {
				"Content-Type": "application/zip",
				"Content-Disposition": 'attachment; filename="flow-plugins-bundle.zip"',
				"Cache-Control": "no-store",
			},
		});
	} finally {
		cleanupPath(tmpZip);
	}
}

function handleExportOne(id: string, dataDir: string): Response {
	if (!PLUGIN_ID_RE.test(id)) return json({ ok: false, error: "invalid plugin id" }, 400);
	const pluginsDir = pluginsRootDir(dataDir);
	const canonicalPlugins = resolveCanonical(pluginsDir);
	if (!canonicalPlugins) return json({ ok: false, error: "plugin not found" }, 404);
	const pluginDir = resolveCanonical(join(pluginsDir, id));
	if (!pluginDir || !isWithinRoot(pluginDir, canonicalPlugins) || pluginDir === canonicalPlugins) {
		return json({ ok: false, error: "plugin not found" }, 404);
	}
	try {
		if (!statSync(pluginDir).isDirectory()) return json({ ok: false, error: "plugin not found" }, 404);
	} catch {
		return json({ ok: false, error: "plugin not found" }, 404);
	}

	const entry = readRegistry(dataDir).find(p => p.id === id);
	let version = entry?.version ?? "";
	if (!version) {
		try {
			const m = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8")) as { version?: unknown };
			if (typeof m.version === "string") version = m.version.trim();
		} catch {
			version = "0.0.0";
		}
	}
	const safeVer = version.replace(/[^a-zA-Z0-9._-]/g, "_") || "0.0.0";
	const tmpZip = join(tmpdir(), `flow-plugin-${id}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.zip`);
	try {
		const proc = Bun.spawnSync(["zip", "-r", "-q", tmpZip, "."], {
			cwd: pluginDir,
			stdout: "pipe",
			stderr: "pipe",
			timeout: SPAWN_TIMEOUT_MS,
		});
		if (proc.exitCode !== 0 || !existsSync(tmpZip)) {
			return json({ ok: false, error: "failed to create plugin archive" }, 500);
		}
		const zipBytes = readFileSync(tmpZip);
		return new Response(zipBytes, {
			status: 200,
			headers: {
				"Content-Type": "application/zip",
				"Content-Disposition": `attachment; filename="${id}-${safeVer}.zip"`,
				"Cache-Control": "no-store",
			},
		});
	} finally {
		cleanupPath(tmpZip);
	}
}

async function handlePatch(req: Request, id: string, dataDir: string): Promise<Response> {
	if (!PLUGIN_ID_RE.test(id)) return json({ ok: false, error: "invalid plugin id" }, 400);
	let parsed: unknown;
	try {
		parsed = JSON.parse(await req.text());
	} catch {
		return json({ ok: false, error: "invalid JSON body" }, 400);
	}
	if (!isPlainObject(parsed)) return json({ ok: false, error: "JSON object required" }, 400);
	if (parsed.enabled !== undefined && typeof parsed.enabled !== "boolean") {
		return json({ ok: false, error: "enabled must be a boolean" }, 400);
	}
	if (parsed.config !== undefined && !isPlainObject(parsed.config)) {
		return json({ ok: false, error: "config must be an object" }, 400);
	}
	const current = readRegistry(dataDir);
	const prev = current.find(p => p.id === id);
	if (!prev) return json({ ok: false, error: "plugin not found" }, 404);
	const updated: InstalledFlowPlugin = {
		...prev,
		...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
		...(parsed.config !== undefined ? { config: parsed.config } : {}),
		updatedAt: new Date().toISOString(),
	};
	const next = current.map(p => (p.id === id ? updated : p));
	writeRegistry(dataDir, next);
	return json({ ok: true, plugin: updated, plugins: next });
}

function handleDelete(id: string, dataDir: string): Response {
	if (!PLUGIN_ID_RE.test(id)) return json({ ok: false, error: "invalid plugin id" }, 400);
	const pluginsDir = pluginsRootDir(dataDir);
	const current = readRegistry(dataDir);
	const existedInRegistry = current.some(p => p.id === id);
	const rawDir = join(pluginsDir, id);
	const canonicalPlugins = resolveCanonical(pluginsDir);
	const canonicalDir = resolveCanonical(rawDir);
	const existedOnDisk = !!(canonicalPlugins && canonicalDir && isWithinRoot(canonicalDir, canonicalPlugins) && canonicalDir !== canonicalPlugins);
	if (!existedInRegistry && !existedOnDisk) return json({ ok: false, error: "plugin not found" }, 404);
	if (existedOnDisk && canonicalDir) cleanupPath(canonicalDir);
	const next = current.filter(p => p.id !== id);
	writeRegistry(dataDir, next);
	return json({ ok: true, plugins: next });
}

function decodeSegment(seg: string): string | null {
	try {
		return decodeURIComponent(seg);
	} catch {
		return null;
	}
}

export async function flowPluginsRoute(req: Request, url: URL, dataDir?: string): Promise<Response | null> {
	if (!url.pathname.startsWith("/api/flow/plugins")) return null;
	const baseData = dataDir ?? DATA_DIR;
	const path = url.pathname;
	if (req.method === "GET" && path === "/api/flow/plugins") {
		return json({ ok: true, plugins: readRegistry(baseData) });
	}
	if (req.method === "POST" && path === "/api/flow/plugins/import") {
		return handleImport(req, baseData);
	}
	if (req.method === "GET" && path === "/api/flow/plugins/export") {
		return handleExportAll(baseData);
	}
	const exportMatch = /^\/api\/flow\/plugins\/([^/]+)\/export$/.exec(path);
	if (req.method === "GET" && exportMatch) {
		const id = decodeSegment(exportMatch[1]!);
		if (!id) return json({ ok: false, error: "invalid plugin id" }, 400);
		return handleExportOne(id, baseData);
	}
	const itemMatch = /^\/api\/flow\/plugins\/([^/]+)$/.exec(path);
	if (itemMatch) {
		const id = decodeSegment(itemMatch[1]!);
		if (!id) return json({ ok: false, error: "invalid plugin id" }, 400);
		if (req.method === "PATCH") return handlePatch(req, id, baseData);
		if (req.method === "DELETE") return handleDelete(id, baseData);
	}
	return json({ ok: false, error: "method or route not allowed" }, 405);
}
