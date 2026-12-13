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
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { flowRoot, writeAtomic } from "./store.ts";

export type FlowPluginManifest = {
	id: string;
	name: string;
	version: string;
	description?: string;
	kinds: ("image" | "video")[];
	entry: string;
	runtime?: "bun" | "sh" | "exec";
	autoDeliver?: boolean;
	config?: Record<string, unknown>;
};

export type InstalledFlowPlugin = FlowPluginManifest & {
	enabled: boolean;
	installDir: string;
	installedAt: string;
	updatedAt: string;
};

export type PostprocessPluginInput = {
	dataDir: string;
	pluginId: string;
	sourcePath: string;
	outputPath: string;
	kind: "image" | "video";
	projectId: string;
	assetId: string;
	version: number;
	aspect?: string;
	resolution?: string;
	configOverride?: Record<string, unknown>;
	allowDisabled?: boolean;
};

export type PostprocessPluginResult =
	| { ok: true; pluginId: string; localPath: string; meta?: Record<string, unknown> }
	| { ok: false; pluginId: string; error: string };

type PluginRegistryFile = {
	plugins: InstalledFlowPlugin[];
};

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function isPlainConfigObject(val: unknown): val is Record<string, unknown> {
	return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isCanonicalInside(candidate: string, parentDir: string): boolean {
	return candidate.startsWith(parentDir.endsWith(sep) ? parentDir : `${parentDir}${sep}`);
}

function isSafeRelativePath(raw: string): boolean {
	if (!raw || raw.includes("\0")) return false;
	if (raw.startsWith("/") || raw.startsWith("\\") || raw.startsWith("~")) return false;
	if (/^[a-zA-Z]:/.test(raw)) return false;
	const parts = raw.split(/[/\\]+/);
	return !parts.some(part => part === "..");
}

export function pluginsRoot(dataDir: string): string {
	return join(flowRoot(dataDir), "plugins");
}

export function pluginsRegistryPath(dataDir: string): string {
	return join(flowRoot(dataDir), "plugins.json");
}

function readPluginRegistry(dataDir: string): InstalledFlowPlugin[] {
	const filePath = pluginsRegistryPath(dataDir);
	if (!existsSync(filePath)) return [];
	try {
		const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		if (!isPlainConfigObject(raw) || !Array.isArray(raw.plugins)) return [];
		return raw.plugins.filter(
			(item): item is InstalledFlowPlugin =>
				isPlainConfigObject(item) &&
				typeof item.id === "string" &&
				typeof item.name === "string" &&
				typeof item.version === "string" &&
				Array.isArray(item.kinds) &&
				typeof item.entry === "string" &&
				typeof item.enabled === "boolean" &&
				typeof item.installDir === "string",
		);
	} catch (err) {
		void err;
		return [];
	}
}

function writePluginRegistry(dataDir: string, plugins: InstalledFlowPlugin[]): void {
	const sorted = [...plugins].sort((a, b) => a.id.localeCompare(b.id));
	const payload: PluginRegistryFile = { plugins: sorted };
	writeAtomic(pluginsRegistryPath(dataDir), `${JSON.stringify(payload, null, 2)}\n`);
}

function detectArchiveKind(archivePath: string): "zip" | "tgz" {
	const lower = archivePath.toLowerCase();
	if (lower.endsWith(".zip")) return "zip";
	if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tgz";
	throw new Error(`Unsupported plugin archive format (expected .zip, .tar.gz, or .tgz): ${archivePath}`);
}

function listArchiveEntries(archivePath: string, kind: "zip" | "tgz"): string[] {
	const cmd = kind === "zip" ? ["unzip", "-Z1", archivePath] : ["tar", "-tzf", archivePath];
	const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
	const stdout = proc.stdout ? Buffer.from(proc.stdout).toString("utf8") : "";
	const stderr = proc.stderr ? Buffer.from(proc.stderr).toString("utf8") : "";
	if (proc.exitCode !== 0) {
		throw new Error(`Failed to inspect plugin archive: ${(stderr || stdout || `exit ${proc.exitCode}`).trim()}`);
	}
	return stdout.split(/\r?\n/).filter(line => line.length > 0);
}

function validateArchiveEntries(entries: string[]): void {
	if (entries.length === 0) {
		throw new Error("Plugin archive is empty");
	}
	for (const entry of entries) {
		if (!isSafeRelativePath(entry)) {
			throw new Error(`Unsafe archive entry path rejected: ${entry}`);
		}
	}
}

function extractArchiveToStaging(archivePath: string, kind: "zip" | "tgz", stagingDir: string): void {
	const cmd =
		kind === "zip"
			? ["unzip", "-qq", "-o", archivePath, "-d", stagingDir]
			: ["tar", "-xzf", archivePath, "-C", stagingDir];
	const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
	if (proc.exitCode !== 0) {
		const stderr = proc.stderr ? Buffer.from(proc.stderr).toString("utf8") : "";
		throw new Error(`Failed to extract plugin archive: ${(stderr || `exit ${proc.exitCode}`).trim()}`);
	}
}

function verifyDirectorySymlinks(rootDir: string): void {
	const canonicalRoot = realpathSync(rootDir);
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const fullPath = join(dir, entry.name);
			const st = lstatSync(fullPath);
			if (st.isSymbolicLink()) {
				let resolved: string;
				try {
					resolved = realpathSync(fullPath);
				} catch (err) {
					void err;
					throw new Error(`Plugin archive contains broken symlink: ${entry.name}`);
				}
				if (resolved !== canonicalRoot && !isCanonicalInside(resolved, canonicalRoot)) {
					throw new Error(`Plugin archive contains symlink escaping plugin directory: ${entry.name}`);
				}
			} else if (st.isDirectory()) {
				walk(fullPath);
			}
		}
	};
	walk(rootDir);
}

function locatePluginRoot(stagingDir: string): string {
	const rootManifest = join(stagingDir, "plugin.json");
	if (existsSync(rootManifest) && statSync(rootManifest).isFile()) {
		return stagingDir;
	}
	const entries = readdirSync(stagingDir, { withFileTypes: true }).filter(
		entry => entry.name !== "__MACOSX" && entry.name !== ".DS_Store",
	);
	if (entries.length === 1 && entries[0]?.isDirectory()) {
		const nestedDir = join(stagingDir, entries[0].name);
		const nestedManifest = join(nestedDir, "plugin.json");
		if (existsSync(nestedManifest) && statSync(nestedManifest).isFile()) {
			return nestedDir;
		}
	}
	throw new Error("plugin.json not found at archive root or inside a single top-level directory");
}

function resolveSafeEntryPath(pluginDir: string, entry: string): string {
	if (!isSafeRelativePath(entry)) {
		throw new Error(`Invalid plugin entry path: ${entry}`);
	}
	const canonicalRoot = realpathSync(pluginDir);
	const candidate = join(pluginDir, entry);
	if (!existsSync(candidate)) {
		throw new Error(`Plugin entry file does not exist: ${entry}`);
	}
	const canonicalEntry = realpathSync(candidate);
	if (!isCanonicalInside(canonicalEntry, canonicalRoot)) {
		throw new Error(`Plugin entry escapes plugin directory: ${entry}`);
	}
	if (!statSync(canonicalEntry).isFile()) {
		throw new Error(`Plugin entry is not a regular file: ${entry}`);
	}
	return canonicalEntry;
}

function parsePluginManifest(pluginDir: string): FlowPluginManifest {
	const manifestPath = join(pluginDir, "plugin.json");
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
	} catch (err) {
		void err;
		throw new Error("Invalid JSON in plugin.json");
	}
	if (!isPlainConfigObject(parsed)) {
		throw new Error("plugin.json must be a JSON object");
	}
	const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
	if (!PLUGIN_ID_RE.test(id)) {
		throw new Error("Invalid plugin.json id: must match /^[a-z0-9][a-z0-9_-]{0,47}$/");
	}
	const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
	if (!name) throw new Error("plugin.json requires a non-empty string name");
	const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
	if (!version) throw new Error("plugin.json requires a non-empty string version");
	if (parsed.description !== undefined && typeof parsed.description !== "string") {
		throw new Error("plugin.json description must be a string");
	}
	if (!Array.isArray(parsed.kinds) || parsed.kinds.length === 0) {
		throw new Error("plugin.json requires a non-empty kinds array");
	}
	const kinds: ("image" | "video")[] = [];
	for (const k of parsed.kinds) {
		if (k !== "image" && k !== "video") {
			throw new Error(`Invalid plugin kind "${String(k)}": expected "image" or "video"`);
		}
		if (!kinds.includes(k)) kinds.push(k);
	}
	const entry = typeof parsed.entry === "string" ? parsed.entry.trim() : "";
	if (!entry) throw new Error("plugin.json requires a non-empty entry path");
	resolveSafeEntryPath(pluginDir, entry);

	let runtime: FlowPluginManifest["runtime"];
	if (parsed.runtime !== undefined) {
		if (parsed.runtime !== "bun" && parsed.runtime !== "sh" && parsed.runtime !== "exec") {
			throw new Error(`Invalid plugin runtime "${String(parsed.runtime)}"`);
		}
		runtime = parsed.runtime;
	}
	if (parsed.autoDeliver !== undefined && typeof parsed.autoDeliver !== "boolean") {
		throw new Error("plugin.json autoDeliver must be a boolean");
	}
	if (parsed.config !== undefined && !isPlainConfigObject(parsed.config)) {
		throw new Error("plugin.json config must be a JSON object");
	}

	return {
		id,
		name,
		version,
		...(parsed.description ? { description: parsed.description } : {}),
		kinds,
		entry,
		...(runtime ? { runtime } : {}),
		...(parsed.autoDeliver !== undefined ? { autoDeliver: parsed.autoDeliver } : {}),
		...(parsed.config ? { config: parsed.config } : {}),
	};
}

export function listPlugins(dataDir: string): InstalledFlowPlugin[] {
	return readPluginRegistry(dataDir).sort((a, b) => a.id.localeCompare(b.id));
}

export function getPlugin(dataDir: string, id: string): InstalledFlowPlugin | null {
	return readPluginRegistry(dataDir).find(p => p.id === id) ?? null;
}

export function installPluginArchive(dataDir: string, archivePath: string): InstalledFlowPlugin {
	if (!existsSync(archivePath) || !statSync(archivePath).isFile()) {
		throw new Error(`Plugin archive not found or not a regular file: ${archivePath}`);
	}
	const archiveKind = detectArchiveKind(archivePath);
	const entries = listArchiveEntries(archivePath, archiveKind);
	validateArchiveEntries(entries);

	const root = pluginsRoot(dataDir);
	mkdirSync(root, { recursive: true });
	const stagingDir = join(root, `.staging-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(stagingDir, { recursive: true });

	try {
		extractArchiveToStaging(archivePath, archiveKind, stagingDir);
		verifyDirectorySymlinks(stagingDir);
		const pluginSourceDir = locatePluginRoot(stagingDir);
		verifyDirectorySymlinks(pluginSourceDir);
		const manifest = parsePluginManifest(pluginSourceDir);

		const installDir = join(root, manifest.id);
		const backupDir = join(root, `.backup-${manifest.id}-${process.pid}-${Date.now()}`);
		let movedBackup = false;
		if (existsSync(installDir)) {
			renameSync(installDir, backupDir);
			movedBackup = true;
		}
		try {
			renameSync(pluginSourceDir, installDir);
		} catch (err) {
			if (movedBackup && existsSync(backupDir) && !existsSync(installDir)) {
				renameSync(backupDir, installDir);
			}
			throw err;
		}
		if (movedBackup && existsSync(backupDir)) {
			rmSync(backupDir, { recursive: true, force: true });
		}

		const now = new Date().toISOString();
		const currentList = readPluginRegistry(dataDir);
		const existing = currentList.find(p => p.id === manifest.id);
		const mergedConfig =
			manifest.config || existing?.config
				? { ...(manifest.config ?? {}), ...(existing?.config ?? {}) }
				: undefined;
		const installed: InstalledFlowPlugin = {
			...manifest,
			...(mergedConfig ? { config: mergedConfig } : {}),
			enabled: existing ? existing.enabled : true,
			installDir,
			installedAt: existing?.installedAt ?? now,
			updatedAt: now,
		};
		const nextList = existing
			? currentList.map(p => (p.id === manifest.id ? installed : p))
			: [...currentList, installed];
		writePluginRegistry(dataDir, nextList);
		return installed;
	} finally {
		if (existsSync(stagingDir)) {
			rmSync(stagingDir, { recursive: true, force: true });
		}
	}
}

export function setPluginEnabled(dataDir: string, id: string, enabled: boolean): InstalledFlowPlugin {
	const currentList = readPluginRegistry(dataDir);
	const existing = currentList.find(p => p.id === id);
	if (!existing) {
		throw new Error(`Plugin not found: ${id}`);
	}
	const updated: InstalledFlowPlugin = {
		...existing,
		enabled,
		updatedAt: new Date().toISOString(),
	};
	writePluginRegistry(
		dataDir,
		currentList.map(p => (p.id === id ? updated : p)),
	);
	return updated;
}

export function configurePlugin(
	dataDir: string,
	id: string,
	patch: Record<string, unknown>,
): InstalledFlowPlugin {
	if (!isPlainConfigObject(patch)) {
		throw new Error("Plugin configuration patch must be a JSON object");
	}
	const currentList = readPluginRegistry(dataDir);
	const existing = currentList.find(p => p.id === id);
	if (!existing) {
		throw new Error(`Plugin not found: ${id}`);
	}
	const updated: InstalledFlowPlugin = {
		...existing,
		config: { ...(existing.config ?? {}), ...patch },
		updatedAt: new Date().toISOString(),
	};
	writePluginRegistry(
		dataDir,
		currentList.map(p => (p.id === id ? updated : p)),
	);
	return updated;
}

export function removePlugin(dataDir: string, id: string): boolean {
	const currentList = readPluginRegistry(dataDir);
	const existing = currentList.find(p => p.id === id);
	if (!existing) return false;

	const root = pluginsRoot(dataDir);
	if (existsSync(root) && existsSync(existing.installDir)) {
		const canonicalRoot = realpathSync(root);
		const canonicalTarget = realpathSync(existing.installDir);
		if (isCanonicalInside(canonicalTarget, canonicalRoot)) {
			rmSync(canonicalTarget, { recursive: true, force: true });
		}
	}
	writePluginRegistry(
		dataDir,
		currentList.filter(p => p.id !== id),
	);
	return true;
}

function parsePluginStdoutJson(stdout: string): {
	ok: boolean;
	outputPath?: string;
	meta?: Record<string, unknown>;
	error?: string;
} | null {
	const lines = stdout.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const trimmed = (lines[i] ?? "").trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (isPlainConfigObject(parsed) && typeof parsed.ok === "boolean") {
				return {
					ok: parsed.ok,
					...(typeof parsed.outputPath === "string" ? { outputPath: parsed.outputPath } : {}),
					...(isPlainConfigObject(parsed.meta) ? { meta: parsed.meta } : {}),
					...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
				};
			}
		} catch (err) {
			void err;
		}
	}
	return null;
}

export function runPostprocessPlugin(input: PostprocessPluginInput): PostprocessPluginResult {
	const plugin = getPlugin(input.dataDir, input.pluginId);
	if (!plugin) {
		return { ok: false, pluginId: input.pluginId, error: `Plugin not found: ${input.pluginId}` };
	}
	if (!plugin.enabled && !input.allowDisabled) {
		return { ok: false, pluginId: plugin.id, error: `Plugin is disabled: ${plugin.id}` };
	}
	if (!plugin.kinds.includes(input.kind)) {
		return {
			ok: false,
			pluginId: plugin.id,
			error: `Plugin "${plugin.id}" does not support kind "${input.kind}"`,
		};
	}
	if (!existsSync(input.sourcePath) || !statSync(input.sourcePath).isFile()) {
		return { ok: false, pluginId: plugin.id, error: `Source asset not found: ${input.sourcePath}` };
	}

	let entryPath: string;
	let canonicalInstallDir: string;
	try {
		if (!existsSync(plugin.installDir)) {
			throw new Error(`Plugin directory missing: ${plugin.installDir}`);
		}
		canonicalInstallDir = realpathSync(plugin.installDir);
		entryPath = resolveSafeEntryPath(plugin.installDir, plugin.entry);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, pluginId: plugin.id, error: message };
	}

	const expectedDir = dirname(input.outputPath);
	mkdirSync(expectedDir, { recursive: true });

	const cmd =
		plugin.runtime === "sh" || (!plugin.runtime && entryPath.endsWith(".sh"))
			? ["sh", entryPath]
			: plugin.runtime === "exec"
				? [entryPath]
				: [process.execPath, entryPath];

	const payload = {
		pluginId: plugin.id,
		sourcePath: input.sourcePath,
		outputPath: input.outputPath,
		kind: input.kind,
		projectId: input.projectId,
		assetId: input.assetId,
		version: input.version,
		...(input.aspect ? { aspect: input.aspect } : {}),
		...(input.resolution ? { resolution: input.resolution } : {}),
		config: { ...(plugin.config ?? {}), ...(input.configOverride ?? {}) },
	};

	const proc = Bun.spawnSync(cmd, {
		cwd: canonicalInstallDir,
		stdin: Buffer.from(JSON.stringify(payload)),
		stdout: "pipe",
		stderr: "pipe",
		timeout: 180_000,
	});
	const stdout = proc.stdout ? Buffer.from(proc.stdout).toString("utf8") : "";
	const stderr = proc.stderr ? Buffer.from(proc.stderr).toString("utf8") : "";
	const parsed = parsePluginStdoutJson(stdout);

	if (proc.exitCode !== 0 || !parsed || !parsed.ok) {
		const detail =
			parsed?.error || stderr.trim() || stdout.trim() || `Plugin exited with code ${proc.exitCode}`;
		return { ok: false, pluginId: plugin.id, error: detail.slice(0, 600) };
	}

	const rawOut = parsed.outputPath?.trim() || input.outputPath;
	const candidateOut = isAbsolute(rawOut) ? rawOut : resolve(expectedDir, rawOut);
	if (!existsSync(candidateOut) || !statSync(candidateOut).isFile()) {
		return {
			ok: false,
			pluginId: plugin.id,
			error: `Plugin output file not found: ${candidateOut}`,
		};
	}

	const canonicalExpectedDir = realpathSync(expectedDir);
	const canonicalOut = realpathSync(candidateOut);
	if (!isCanonicalInside(canonicalOut, canonicalExpectedDir)) {
		return {
			ok: false,
			pluginId: plugin.id,
			error: `Plugin output path escapes target directory: ${rawOut}`,
		};
	}

	const normalizedOut = join(expectedDir, relative(canonicalExpectedDir, canonicalOut));
	return {
		ok: true,
		pluginId: plugin.id,
		localPath: normalizedOut,
		...(parsed.meta ? { meta: parsed.meta } : {}),
	};
}
