import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DATA_DIR, writeAtomic } from "./config.ts";
import { cleanupPath, isSafeRelativeEntryPath, isWithinRoot, parseImportBody, resolveCanonical, slugifyImportName, stageImportPayload } from "./import-stage.ts";
import { json } from "./routes-util.ts";
import { stripMdLinks } from "./spec-inline.ts";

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
const SPAWN_TIMEOUT_MS = 30_000;
const DEFAULT_USED_IN = ["Flow 스튜디오"];
const VALID_KINDS = new Set<FlowPluginKind>(["image", "video"]);
const VALID_RUNTIMES = new Set<FlowPluginRuntime>(["bun", "sh", "exec"]);
const VALID_CATEGORIES = new Set<FlowPluginCategory>(["postprocess", "prompt", "export", "utility"]);
const VALID_TRIGGERS = new Set<FlowPluginTrigger>(["manual", "auto"]);
const VALID_CONVERTED = new Set<FlowPluginConvertedFrom>(["legacy-plugin-json", "package-json", "archive-auto"]);
const ENTRY_CANDIDATES = ["run.ts", "index.ts", "main.ts", "run.js", "index.js", "main.js", "run.sh", "index.sh", "main.sh"];

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const pluginsRootDir = (dataDir: string): string => join(dataDir, "flow", "plugins");
const registryFilePath = (dataDir: string): string => join(dataDir, "flow", "plugins.json");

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
				const plain = stripMdLinks(trimmed, false).replace(/[`*_]/g, "").trim();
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
	const slug = slugifyImportName(raw, "external-plugin", 48);
	return PLUGIN_ID_RE.test(slug) ? slug : "external-plugin";
}

const inferRuntime = (entry: string): FlowPluginRuntime => {
	const lower = entry.toLowerCase();
	return lower.endsWith(".sh") ? "sh" : /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(lower) ? "bun" : "exec";
};

function verifyEntryFile(canonicalSource: string, entry: string): string | null {
	if (!isSafeRelativeEntryPath(entry)) return null;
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

async function handleImport(req: Request, dataDir: string): Promise<Response> {
	const payload = await parseImportBody(req);
	if (!payload.ok) return json({ ok: false, error: payload.error }, payload.status);

	const pluginsDir = pluginsRootDir(dataDir);
	const staged = stageImportPayload(payload, pluginsDir);
	if (!staged.ok) return json({ ok: false, error: staged.error }, staged.status);

	const tmpBackupDir = join(pluginsDir, `.backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
	try {
		const normalized = normalizeInstalledManifest(staged.canonicalSource, staged.displayName);
		if (!normalized.ok) return json({ ok: false, error: normalized.error }, 400);
		const manifest = normalized.manifest;

		const destDir = join(pluginsDir, manifest.id);
		const hadExistingDir = existsSync(destDir);
		if (hadExistingDir) renameSync(destDir, tmpBackupDir);
		try {
			renameSync(staged.sourceDir, destDir);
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
		staged.cleanup();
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
