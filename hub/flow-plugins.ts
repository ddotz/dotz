import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { DATA_DIR, writeAtomic } from "./config.ts";
import { json } from "./routes-util.ts";

type FlowPluginKind = "image" | "video";
type FlowPluginRuntime = "bun" | "sh" | "exec";
type FlowPluginCategory = "postprocess" | "prompt" | "export" | "utility";
type FlowPluginTrigger = "manual" | "auto";
type FlowPluginConvertedFrom = "legacy-plugin-json" | "package-json" | "archive-auto";

type FlowPluginManifest = {
	schemaVersion: number;
	id: string;
	name: string;
	version: string;
	category: FlowPluginCategory;
	summary?: string;
	description?: string;
	usedIn?: string[];
	kinds: FlowPluginKind[];
	trigger: FlowPluginTrigger;
	entry: string;
	runtime?: FlowPluginRuntime;
	autoDeliver?: boolean;
	author?: string;
	tags?: string[];
	convertedFrom?: FlowPluginConvertedFrom;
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
const DEFAULT_USED_IN = ["Flow 스튜디오"];
const VALID_KINDS = new Set<FlowPluginKind>(["image", "video"]);
const VALID_RUNTIMES = new Set<FlowPluginRuntime>(["bun", "sh", "exec"]);
const VALID_CATEGORIES = new Set<FlowPluginCategory>(["postprocess", "prompt", "export", "utility"]);
const VALID_TRIGGERS = new Set<FlowPluginTrigger>(["manual", "auto"]);
const VALID_CONVERTED = new Set<FlowPluginConvertedFrom>(["legacy-plugin-json", "package-json", "archive-auto"]);
const ENTRY_CANDIDATES = ["run.ts", "index.ts", "main.ts", "run.js", "index.js", "main.js", "run.sh", "index.sh", "main.sh"];
const IGNORED_TOP = new Set(["__MACOSX", ".DS_Store"]);

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isWithinRoot = (target: string, root: string): boolean => target === root || target.startsWith(root + sep);
const pluginsRootDir = (dataDir: string): string => join(dataDir, "flow", "plugins");
const registryFilePath = (dataDir: string): string => join(dataDir, "flow", "plugins.json");
const cleanupPath = (target: string): void => { try { rmSync(target, { recursive: true, force: true }); } catch { return; } };
const resolveCanonical = (p: string): string | null => { try { return realpathSync(p); } catch { return null; } };

function firstSentence(text: string | undefined, maxLen: number): string | undefined {
	if (!text) return undefined;
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return undefined;
	const m = /^(.+?[.!?。])(?:\s|$)/.exec(clean);
	const picked = (m ? m[1]! : clean).trim();
	return picked.length > maxLen ? `${picked.slice(0, maxLen - 1).trimEnd()}…` : picked;
}

function normalizeStringList(raw: unknown, label: string, maxItems: number, maxLen: number, allowSingle = false): { ok: true; value?: string[] } | { ok: false; error: string } {
	if (raw === undefined) return { ok: true };
	const items = allowSingle && typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
	if (!items) return { ok: false, error: `invalid plugin ${label}` };
	const out: string[] = [];
	for (const item of items) {
		if (typeof item !== "string") return { ok: false, error: `invalid plugin ${label} item` };
		const trimmed = item.trim();
		if (!trimmed) continue;
		if (trimmed.length > maxLen) return { ok: false, error: `plugin ${label} item too long` };
		if (!out.includes(trimmed)) out.push(trimmed);
		if (out.length > maxItems) return { ok: false, error: `too many plugin ${label} items` };
	}
	return { ok: true, ...(out.length > 0 ? { value: out } : {}) };
}

function parseOptionalText(raw: unknown, label: string, maxLen: number): { ok: true; value?: string } | { ok: false; error: string } {
	if (raw === undefined) return { ok: true };
	if (typeof raw !== "string") return { ok: false, error: `invalid plugin ${label}` };
	const trimmed = raw.trim();
	if (trimmed.length > maxLen) return { ok: false, error: `plugin ${label} too long` };
	return { ok: true, ...(trimmed ? { value: trimmed } : {}) };
}

function parseOptionalEnum<T extends string>(raw: unknown, valid: Set<T>, label: string): { ok: true; value?: T } | { ok: false; error: string } {
	if (raw === undefined) return { ok: true };
	if (typeof raw !== "string" || !valid.has(raw as T)) return { ok: false, error: `invalid plugin ${label}` };
	return { ok: true, value: raw as T };
}

function parseManifestObject(raw: unknown): { ok: true; manifest: FlowPluginManifest } | { ok: false; error: string } {
	if (!isPlainObject(raw)) return { ok: false, error: "plugin.json must be a JSON object" };
	let schemaVersion = 1;
	if (raw.schemaVersion !== undefined) {
		if (typeof raw.schemaVersion !== "number" || !Number.isInteger(raw.schemaVersion) || raw.schemaVersion < 1) {
			return { ok: false, error: "invalid plugin schemaVersion" };
		}
		schemaVersion = raw.schemaVersion;
	}
	const id = typeof raw.id === "string" ? raw.id.trim() : "";
	if (!PLUGIN_ID_RE.test(id)) return { ok: false, error: "invalid plugin id" };
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!name || name.length > 120) return { ok: false, error: "invalid plugin name" };
	const version = typeof raw.version === "string" ? raw.version.trim() : "";
	if (!version || version.length > 40) return { ok: false, error: "invalid plugin version" };
	const categoryRes = parseOptionalEnum(raw.category, VALID_CATEGORIES, "category");
	if (!categoryRes.ok) return categoryRes;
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
	const runtimeRes = parseOptionalEnum(raw.runtime, VALID_RUNTIMES, "runtime");
	if (!runtimeRes.ok) return runtimeRes;
	const summaryRes = parseOptionalText(raw.summary, "summary", 120);
	if (!summaryRes.ok) return summaryRes;
	const descRes = parseOptionalText(raw.description, "description", 600);
	if (!descRes.ok) return descRes;
	const usedInRes = normalizeStringList(raw.usedIn, "usedIn", 6, 60, true);
	if (!usedInRes.ok) return usedInRes;
	if (raw.autoDeliver !== undefined && typeof raw.autoDeliver !== "boolean") return { ok: false, error: "invalid autoDeliver flag" };
	const autoDeliver = raw.autoDeliver as boolean | undefined;
	const triggerRes = parseOptionalEnum(raw.trigger, VALID_TRIGGERS, "trigger");
	if (!triggerRes.ok) return triggerRes;
	const authorRes = parseOptionalText(raw.author, "author", 60);
	if (!authorRes.ok) return authorRes;
	const tagsRes = normalizeStringList(raw.tags, "tags", 8, 32, false);
	if (!tagsRes.ok) return tagsRes;
	const convRes = parseOptionalEnum(raw.convertedFrom, VALID_CONVERTED, "convertedFrom");
	if (!convRes.ok) return convRes;
	if (raw.config !== undefined && !isPlainObject(raw.config)) return { ok: false, error: "invalid plugin config" };
	const config = raw.config as Record<string, unknown> | undefined;
	const manifest: FlowPluginManifest = {
		schemaVersion,
		id,
		name,
		version,
		category: categoryRes.value ?? "postprocess",
		...(summaryRes.value !== undefined ? { summary: summaryRes.value } : {}),
		...(descRes.value !== undefined ? { description: descRes.value } : {}),
		...(usedInRes.value !== undefined ? { usedIn: usedInRes.value } : {}),
		kinds,
		trigger: triggerRes.value ?? (autoDeliver === true ? "auto" : "manual"),
		entry,
		...(runtimeRes.value !== undefined ? { runtime: runtimeRes.value } : {}),
		...(autoDeliver !== undefined ? { autoDeliver } : {}),
		...(authorRes.value !== undefined ? { author: authorRes.value } : {}),
		...(tagsRes.value !== undefined ? { tags: tagsRes.value } : {}),
		...(convRes.value !== undefined ? { convertedFrom: convRes.value } : {}),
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
		} catch (err) {
			void err;
			return null;
		}
	}
	let kids: string[];
	try {
		kids = readdirSync(stageDir).filter(name => !IGNORED_TOP.has(name));
	} catch (err) {
		void err;
		return null;
	}
	if (kids.length === 0) return null;
	if (kids.length === 1) {
		const sub = join(stageDir, kids[0]!);
		try {
			const st = lstatSync(sub);
			if (st.isDirectory() && !st.isSymbolicLink()) return sub;
		} catch (err) {
			void err;
			return null;
		}
	}
	return stageDir;
}

function readOptionalJson(dir: string, fileName: string): Record<string, unknown> | null {
	const full = join(dir, fileName);
	if (!existsSync(full)) return null;
	try {
		if (!lstatSync(full).isFile()) return null;
		const parsed = JSON.parse(readFileSync(full, "utf8")) as unknown;
		return isPlainObject(parsed) ? parsed : null;
	} catch (err) {
		void err;
		return null;
	}
}

function readReadmeSummary(dir: string): string | undefined {
	for (const name of ["README.md", "readme.md", "README.txt"]) {
		const full = join(dir, name);
		if (!existsSync(full)) continue;
		try {
			if (!lstatSync(full).isFile()) continue;
			const lines = readFileSync(full, "utf8").split(/\r?\n/);
			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed || /^[#!<>=*-]{1,}/.test(trimmed)) continue;
				const plain = trimmed.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*_]/g, "").trim();
				if (plain) return plain.slice(0, 600);
			}
		} catch (err) {
			void err;
			continue;
		}
	}
	return undefined;
}

function sanitizePluginId(raw: string): string {
	const stripped = raw.replace(/^@[^/]+\//, "").replace(/\.(tar\.gz|tgz|zip)$/i, "");
	const cleaned = stripped.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "").slice(0, 48);
	return PLUGIN_ID_RE.test(cleaned) ? cleaned : "external-plugin";
}

const inferRuntime = (entry: string): FlowPluginRuntime => {
	const lower = entry.toLowerCase();
	return lower.endsWith(".sh") ? "sh" : /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(lower) ? "bun" : "exec";
};

function verifyEntryFile(canonicalSource: string, entry: string): string | null {
	if (!isSafeArchiveEntry(entry)) return null;
	const normalized = entry.replace(/^\.\//, "");
	const entryPath = join(canonicalSource, normalized);
	const canonicalEntry = resolveCanonical(entryPath);
	if (!canonicalEntry || !isWithinRoot(canonicalEntry, canonicalSource)) return null;
	try {
		return lstatSync(entryPath).isFile() && statSync(canonicalEntry).isFile() ? normalized : null;
	} catch {
		return null;
	}
}

function inferExternalManifest(canonicalSource: string, archiveName: string): { ok: true; manifest: FlowPluginManifest } | { ok: false; error: string } {
	const meta = readOptionalJson(canonicalSource, "manifest.json");
	const pkg = readOptionalJson(canonicalSource, "package.json");
	const candidates: string[] = [];
	const pushCand = (v: unknown) => { if (typeof v === "string" && v.trim() && !candidates.includes(v.trim())) candidates.push(v.trim()); };
	if (meta) { pushCand(meta.entry); pushCand(meta.main); }
	if (pkg) {
		pushCand(pkg.main);
		pushCand(pkg.module);
		if (typeof pkg.bin === "string") pushCand(pkg.bin);
		else if (isPlainObject(pkg.bin)) for (const v of Object.values(pkg.bin)) pushCand(v);
	}
	for (const c of ENTRY_CANDIDATES) pushCand(c);
	const entry = candidates.map(c => verifyEntryFile(canonicalSource, c)).find(Boolean) ?? null;
	if (!entry) return { ok: false, error: "no valid plugin entry file found in archive" };

	const str = (obj: Record<string, unknown> | null, key: string): string => (obj && typeof obj[key] === "string" ? obj[key] : "");
	const stem = archiveName.replace(/\.(tar\.gz|tgz|zip)$/i, "").trim();
	const id = sanitizePluginId(str(meta, "id") || str(pkg, "name") || stem);
	const nameRaw = str(meta, "name") || str(pkg, "displayName") || str(pkg, "name") || stem || id;
	const versionRaw = str(meta, "version") || str(pkg, "version") || "1.0.0";
	const descRaw = str(meta, "description") || str(pkg, "description") || readReadmeSummary(canonicalSource) || "";
	const description = descRaw.trim().slice(0, 600) || undefined;
	const summaryRaw = str(meta, "summary").trim();
	const summary = summaryRaw ? summaryRaw.slice(0, 120) : firstSentence(description, 120);
	const pkgAuthor = str(pkg, "author") || (pkg && isPlainObject(pkg.author) && typeof pkg.author.name === "string" ? pkg.author.name : "");
	const authorRaw = str(meta, "author") || pkgAuthor || "external";
	const rawTags = Array.isArray(meta?.tags) ? meta.tags : Array.isArray(pkg?.keywords) ? pkg.keywords : [];
	const tags = [...new Set(rawTags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map(t => t.trim().slice(0, 32)))].slice(0, 8);
	return parseManifestObject({
		schemaVersion: 1,
		id,
		name: nameRaw.trim().slice(0, 120) || id,
		version: versionRaw.trim().slice(0, 40) || "1.0.0",
		category: VALID_CATEGORIES.has(str(meta, "category") as FlowPluginCategory) ? str(meta, "category") : "postprocess",
		...(summary ? { summary } : {}),
		...(description ? { description } : {}),
		usedIn: meta && meta.usedIn !== undefined ? meta.usedIn : DEFAULT_USED_IN,
		kinds: Array.isArray(meta?.kinds) && meta.kinds.length > 0 ? meta.kinds : ["image", "video"],
		trigger: VALID_TRIGGERS.has(str(meta, "trigger") as FlowPluginTrigger) ? str(meta, "trigger") : "manual",
		entry,
		runtime: VALID_RUNTIMES.has(str(meta, "runtime") as FlowPluginRuntime) ? str(meta, "runtime") : inferRuntime(entry),
		author: authorRaw.trim().slice(0, 60) || "external",
		...(tags.length > 0 ? { tags } : {}),
		convertedFrom: pkg ? "package-json" : "archive-auto",
		...(meta && isPlainObject(meta.config) ? { config: meta.config } : {}),
	});
}

function normalizeInstalledManifest(canonicalSource: string, archiveName: string): { ok: true; manifest: FlowPluginManifest } | { ok: false; error: string } {
	const manifestPath = join(canonicalSource, "plugin.json");
	if (existsSync(manifestPath)) {
		try {
			if (!lstatSync(manifestPath).isFile()) return { ok: false, error: "plugin.json must be a regular file" };
		} catch (err) {
			void err;
			return { ok: false, error: "failed to read plugin.json" };
		}
		const rawText = readFileSync(manifestPath, "utf8");
		let manifestJson: unknown;
		try {
			manifestJson = JSON.parse(rawText);
		} catch (err) {
			void err;
			return { ok: false, error: "plugin.json is not valid JSON" };
		}
		const validated = parseManifestObject(manifestJson);
		if (!validated.ok) return validated;
		const verifiedEntry = verifyEntryFile(canonicalSource, validated.manifest.entry);
		if (!verifiedEntry) return { ok: false, error: "plugin entry file not found or invalid" };
		const rawRec = manifestJson as Record<string, unknown>;
		const isLegacy = rawRec.schemaVersion === undefined
			|| rawRec.category === undefined
			|| rawRec.summary === undefined
			|| rawRec.usedIn === undefined
			|| rawRec.trigger === undefined;
		if (!isLegacy) return { ok: true, manifest: { ...validated.manifest, entry: verifiedEntry } };
		const normalized: FlowPluginManifest = {
			...validated.manifest,
			schemaVersion: 1,
			category: validated.manifest.category,
			...(validated.manifest.summary ?? firstSentence(validated.manifest.description, 120) ? { summary: validated.manifest.summary ?? firstSentence(validated.manifest.description, 120) } : {}),
			usedIn: validated.manifest.usedIn && validated.manifest.usedIn.length > 0 ? validated.manifest.usedIn : DEFAULT_USED_IN,
			trigger: validated.manifest.trigger,
			entry: verifiedEntry,
			author: validated.manifest.author ?? "external",
			convertedFrom: validated.manifest.convertedFrom ?? "legacy-plugin-json",
		};
		const backupPath = join(canonicalSource, "plugin.original.json");
		if (!existsSync(backupPath)) writeAtomic(backupPath, rawText);
		writeAtomic(manifestPath, `${JSON.stringify(normalized, null, 2)}\n`);
		return { ok: true, manifest: normalized };
	}
	const inferred = inferExternalManifest(canonicalSource, archiveName);
	if (!inferred.ok) return inferred;
	writeAtomic(manifestPath, `${JSON.stringify(inferred.manifest, null, 2)}\n`);
	return inferred;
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
		if (!sourceDir) return json({ ok: false, error: "archive root directory is empty or invalid" }, 400);
		const canonicalSource = resolveCanonical(sourceDir);
		if (!canonicalSource) return json({ ok: false, error: "failed to resolve extracted plugin directory" }, 400);
		const symErr = verifyTreeNoEscape(canonicalSource, canonicalSource);
		if (symErr) return json({ ok: false, error: symErr }, 400);

		const normalized = normalizeInstalledManifest(canonicalSource, payload.name);
		if (!normalized.ok) return json({ ok: false, error: normalized.error }, 400);
		const manifest = normalized.manifest;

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
