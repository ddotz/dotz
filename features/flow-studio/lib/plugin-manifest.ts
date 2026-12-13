import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { writeAtomic } from "./store.ts";

export const PLUGIN_SCHEMA_VERSION = 1;
export type FlowPluginCategory = "postprocess" | "prompt" | "export" | "utility";
export type FlowPluginTrigger = "manual" | "auto";
type FlowPluginConvertedFrom = "legacy-plugin-json" | "package-json" | "archive-auto";

export type FlowPluginManifest = {
	schemaVersion: number;
	id: string;
	name: string;
	version: string;
	category: FlowPluginCategory;
	summary?: string;
	description?: string;
	usedIn: string[];
	kinds: ("image" | "video")[];
	trigger: FlowPluginTrigger;
	entry: string;
	runtime?: "bun" | "sh" | "exec";
	autoDeliver: boolean;
	author?: string;
	tags?: string[];
	convertedFrom?: FlowPluginConvertedFrom;
	config?: Record<string, unknown>;
};

export type InstalledFlowPlugin = FlowPluginManifest & {
	enabled: boolean;
	installDir: string;
	installedAt: string;
	updatedAt: string;
};

export type CreateLocalPluginSpec = {
	id: string;
	name: string;
	summary?: string;
	description?: string;
	usedIn?: string[];
	kinds?: ("image" | "video")[];
	category?: FlowPluginCategory;
	trigger?: FlowPluginTrigger;
	entry?: string;
	runtime?: "bun" | "sh" | "exec";
	author?: string;
	tags?: string[];
	version?: string;
	config?: Record<string, unknown>;
	overwrite?: boolean;
};

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const VALID_CATEGORIES: ReadonlySet<FlowPluginCategory> = new Set([
	"postprocess",
	"prompt",
	"export",
	"utility",
]);
const VALID_CONVERTED_FROM: ReadonlySet<FlowPluginConvertedFrom> = new Set([
	"legacy-plugin-json",
	"package-json",
	"archive-auto",
]);
const DEFAULT_USED_IN = ["Flow 스튜디오"];
const ENTRY_CANDIDATES = [
	"run.ts",
	"index.ts",
	"main.ts",
	"run.js",
	"index.js",
	"main.js",
	"run.sh",
	"index.sh",
	"src/run.ts",
	"src/index.ts",
];

export function isPlainConfigObject(val: unknown): val is Record<string, unknown> {
	return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export function isCanonicalInside(candidate: string, parentDir: string): boolean {
	return candidate.startsWith(parentDir.endsWith(sep) ? parentDir : `${parentDir}${sep}`);
}

export function isSafeRelativePath(raw: string): boolean {
	if (!raw || raw.includes("\0")) return false;
	if (raw.startsWith("/") || raw.startsWith("\\") || raw.startsWith("~")) return false;
	if (/^[a-zA-Z]:/.test(raw)) return false;
	const parts = raw.split(/[/\\]+/);
	return !parts.some(part => part === "..");
}

export function resolveSafeEntryPath(pluginDir: string, entry: string): string {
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

function normalizeSchemaVersion(raw: unknown): number {
	if (raw === undefined) return PLUGIN_SCHEMA_VERSION;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
		throw new Error(`Invalid plugin.json schemaVersion: ${String(raw)}`);
	}
	if (raw > PLUGIN_SCHEMA_VERSION) {
		throw new Error(
			`Unsupported plugin.json schemaVersion ${raw} (max supported: ${PLUGIN_SCHEMA_VERSION})`,
		);
	}
	return raw;
}

function normalizeCategory(raw: unknown): FlowPluginCategory {
	if (raw === undefined) return "postprocess";
	if (typeof raw === "string" && VALID_CATEGORIES.has(raw as FlowPluginCategory)) {
		return raw as FlowPluginCategory;
	}
	throw new Error(
		`Invalid plugin category "${String(raw)}": expected postprocess | prompt | export | utility`,
	);
}

function normalizeBoundedText(raw: unknown, field: string, maxLen: number): string | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string") {
		throw new Error(`plugin.json ${field} must be a string`);
	}
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (trimmed.length > maxLen) {
		throw new Error(`plugin.json ${field} must be <= ${maxLen} characters`);
	}
	return trimmed;
}

function normalizeUsedIn(raw: unknown): string[] {
	if (raw === undefined) return [...DEFAULT_USED_IN];
	const source = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : null;
	if (!source) {
		throw new Error("plugin.json usedIn must be a string or string array");
	}
	const result: string[] = [];
	for (const item of source) {
		if (typeof item !== "string") {
			throw new Error("plugin.json usedIn items must be strings");
		}
		const trimmed = item.trim();
		if (trimmed && !result.includes(trimmed)) {
			result.push(trimmed);
			if (result.length >= 6) break;
		}
	}
	return result.length > 0 ? result : [...DEFAULT_USED_IN];
}

function normalizeTrigger(rawTrigger: unknown, rawAutoDeliver: unknown): FlowPluginTrigger {
	if (rawAutoDeliver !== undefined && typeof rawAutoDeliver !== "boolean") {
		throw new Error("plugin.json autoDeliver must be a boolean");
	}
	if (rawTrigger !== undefined) {
		if (rawTrigger !== "manual" && rawTrigger !== "auto") {
			throw new Error(`Invalid plugin trigger "${String(rawTrigger)}": expected "manual" or "auto"`);
		}
		return rawTrigger;
	}
	return rawAutoDeliver === true ? "auto" : "manual";
}

function normalizeTags(raw: unknown): string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) {
		throw new Error("plugin.json tags must be an array of strings");
	}
	const result: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") {
			throw new Error("plugin.json tags items must be strings");
		}
		const trimmed = item.trim();
		if (trimmed && !result.includes(trimmed)) {
			result.push(trimmed);
			if (result.length >= 8) break;
		}
	}
	return result.length > 0 ? result : undefined;
}

function normalizeKinds(raw: unknown): ("image" | "video")[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new Error("plugin.json requires a non-empty kinds array");
	}
	const kinds: ("image" | "video")[] = [];
	for (const k of raw) {
		if (k !== "image" && k !== "video") {
			throw new Error(`Invalid plugin kind "${String(k)}": expected "image" or "video"`);
		}
		if (!kinds.includes(k)) kinds.push(k);
	}
	return kinds;
}

function normalizeConvertedFrom(raw: unknown): FlowPluginConvertedFrom | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw === "string" && VALID_CONVERTED_FROM.has(raw as FlowPluginConvertedFrom)) {
		return raw as FlowPluginConvertedFrom;
	}
	return undefined;
}

function deriveSummaryFromText(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const firstLine = text
		.split(/\r?\n/)
		.map(line => line.trim())
		.find(line => line.length > 0);
	if (!firstLine) return undefined;
	return firstLine.length <= 120 ? firstLine : `${firstLine.slice(0, 117).trimEnd()}...`;
}

function clampText(text: string | undefined, maxLen: number): string | undefined {
	if (!text) return undefined;
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	return trimmed.length <= maxLen ? trimmed : `${trimmed.slice(0, maxLen - 3).trimEnd()}...`;
}

function assemblePluginManifest(fields: {
	schemaVersion: number;
	id: string;
	name: string;
	version: string;
	category: FlowPluginCategory;
	summary?: string;
	description?: string;
	usedIn: string[];
	kinds: ("image" | "video")[];
	trigger: FlowPluginTrigger;
	entry: string;
	runtime?: "bun" | "sh" | "exec";
	author?: string;
	tags?: string[];
	convertedFrom?: FlowPluginConvertedFrom;
	config?: Record<string, unknown>;
}): FlowPluginManifest {
	return {
		schemaVersion: fields.schemaVersion,
		id: fields.id,
		name: fields.name,
		version: fields.version,
		category: fields.category,
		...(fields.summary ? { summary: fields.summary } : {}),
		...(fields.description ? { description: fields.description } : {}),
		usedIn: fields.usedIn,
		kinds: fields.kinds,
		trigger: fields.trigger,
		entry: fields.entry,
		...(fields.runtime ? { runtime: fields.runtime } : {}),
		autoDeliver: fields.trigger === "auto",
		...(fields.author ? { author: fields.author } : {}),
		...(fields.tags ? { tags: fields.tags } : {}),
		...(fields.convertedFrom ? { convertedFrom: fields.convertedFrom } : {}),
		...(fields.config ? { config: fields.config } : {}),
	};
}

export function normalizeRegistryEntry(item: unknown): InstalledFlowPlugin | null {
	if (
		!isPlainConfigObject(item) ||
		typeof item.id !== "string" ||
		typeof item.name !== "string" ||
		typeof item.version !== "string" ||
		!Array.isArray(item.kinds) ||
		typeof item.entry !== "string" ||
		typeof item.enabled !== "boolean" ||
		typeof item.installDir !== "string"
	) {
		return null;
	}
	try {
		const schemaVersion = normalizeSchemaVersion(item.schemaVersion);
		const category = normalizeCategory(item.category);
		const summary = normalizeBoundedText(item.summary, "summary", 120);
		const description = normalizeBoundedText(item.description, "description", 600);
		const usedIn = normalizeUsedIn(item.usedIn);
		const kinds = normalizeKinds(item.kinds);
		const trigger = normalizeTrigger(item.trigger, item.autoDeliver);
		const author = normalizeBoundedText(item.author, "author", 60);
		const tags = normalizeTags(item.tags);
		const convertedFrom = normalizeConvertedFrom(item.convertedFrom);
		const runtime =
			item.runtime === "bun" || item.runtime === "sh" || item.runtime === "exec"
				? item.runtime
				: undefined;
		const config = isPlainConfigObject(item.config) ? item.config : undefined;
		const base = assemblePluginManifest({
			schemaVersion,
			id: item.id,
			name: item.name,
			version: item.version,
			category,
			summary,
			description,
			usedIn,
			kinds,
			trigger,
			entry: item.entry,
			runtime,
			author,
			tags,
			convertedFrom,
			config,
		});
		return {
			...base,
			enabled: item.enabled,
			installDir: item.installDir,
			installedAt: typeof item.installedAt === "string" ? item.installedAt : "",
			updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : "",
		};
	} catch (err) {
		void err;
		return null;
	}
}

export function parsePluginManifest(pluginDir: string): FlowPluginManifest {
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
	const schemaVersion = normalizeSchemaVersion(parsed.schemaVersion);
	const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
	if (!PLUGIN_ID_RE.test(id)) {
		throw new Error("Invalid plugin.json id: must match /^[a-z0-9][a-z0-9_-]{0,47}$/");
	}
	const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
	if (!name) throw new Error("plugin.json requires a non-empty string name");
	const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
	if (!version) throw new Error("plugin.json requires a non-empty string version");
	const category = normalizeCategory(parsed.category);
	const summary = normalizeBoundedText(parsed.summary, "summary", 120);
	const description = normalizeBoundedText(parsed.description, "description", 600);
	const usedIn = normalizeUsedIn(parsed.usedIn);
	const kinds = normalizeKinds(parsed.kinds);
	const trigger = normalizeTrigger(parsed.trigger, parsed.autoDeliver);
	const author = normalizeBoundedText(parsed.author, "author", 60);
	const tags = normalizeTags(parsed.tags);
	const convertedFrom = normalizeConvertedFrom(parsed.convertedFrom);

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
	if (parsed.config !== undefined && !isPlainConfigObject(parsed.config)) {
		throw new Error("plugin.json config must be a JSON object");
	}

	return assemblePluginManifest({
		schemaVersion,
		id,
		name,
		version,
		category,
		summary,
		description,
		usedIn,
		kinds,
		trigger,
		entry,
		runtime,
		author,
		tags,
		convertedFrom,
		config: parsed.config,
	});
}

function readOptionalJsonObject(filePath: string): Record<string, unknown> | null {
	if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;
	try {
		const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		return isPlainConfigObject(raw) ? raw : null;
	} catch (err) {
		void err;
		return null;
	}
}

function readReadmeFirstLine(pluginDir: string): string | undefined {
	for (const candidate of ["README.md", "readme.md", "README.txt"]) {
		const filePath = join(pluginDir, candidate);
		if (!existsSync(filePath) || !statSync(filePath).isFile()) continue;
		try {
			const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
			let inFence = false;
			for (const rawLine of lines) {
				const line = rawLine.trim();
				if (line.startsWith("```")) {
					inFence = !inFence;
					continue;
				}
				if (inFence || !line) continue;
				if (line.startsWith("#") || line.startsWith("![") || line.startsWith("<") || /^[-=*_]{3,}$/.test(line)) {
					continue;
				}
				return line;
			}
		} catch (err) {
			void err;
		}
	}
	return undefined;
}

function archiveStem(archivePath: string): string {
	const name = basename(archivePath);
	return name.replace(/\.(tar\.gz|tgz|zip)$/i, "");
}

function sanitizePluginId(raw: string): string {
	const unscoped = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
	const normalized = unscoped
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.replace(/[-_]+$/, "")
		.slice(0, 48);
	return PLUGIN_ID_RE.test(normalized) ? normalized : "plugin";
}

function extractPackageAuthor(raw: unknown): string | undefined {
	if (typeof raw === "string") return clampText(raw, 60);
	if (isPlainConfigObject(raw) && typeof raw.name === "string") {
		return clampText(raw.name, 60);
	}
	return undefined;
}

function detectExternalEntry(
	pluginDir: string,
	extManifest: Record<string, unknown> | null,
	pkgJson: Record<string, unknown> | null,
): string {
	const candidates: string[] = [];
	const pushCandidate = (v: unknown): void => {
		if (typeof v !== "string") return;
		const cleaned = v.trim().replace(/^\.\//, "");
		if (cleaned && !candidates.includes(cleaned)) candidates.push(cleaned);
	};
	if (extManifest) {
		pushCandidate(extManifest.entry);
		pushCandidate(extManifest.main);
	}
	if (pkgJson) {
		pushCandidate(pkgJson.main);
		pushCandidate(pkgJson.module);
		if (typeof pkgJson.bin === "string") {
			pushCandidate(pkgJson.bin);
		} else if (isPlainConfigObject(pkgJson.bin)) {
			for (const v of Object.values(pkgJson.bin)) pushCandidate(v);
		}
	}
	for (const rel of ENTRY_CANDIDATES) pushCandidate(rel);
	for (const rel of candidates) {
		try {
			resolveSafeEntryPath(pluginDir, rel);
			return rel;
		} catch (err) {
			void err;
		}
	}
	throw new Error("No valid runnable entrypoint found in plugin archive");
}

function inferRuntime(entry: string, rawRuntime: unknown): "bun" | "sh" | "exec" {
	if (rawRuntime === "bun" || rawRuntime === "sh" || rawRuntime === "exec") return rawRuntime;
	if (entry.endsWith(".sh")) return "sh";
	if (/\.(ts|mts|js|mjs|cjs)$/i.test(entry)) return "bun";
	return "exec";
}

export function normalizeOrConvertPluginDir(pluginDir: string, archivePath: string): FlowPluginManifest {
	const manifestPath = join(pluginDir, "plugin.json");
	if (existsSync(manifestPath) && statSync(manifestPath).isFile()) {
		const originalRawText = readFileSync(manifestPath, "utf8");
		let rawObj: Record<string, unknown> | null = null;
		try {
			const parsedRaw = JSON.parse(originalRawText) as unknown;
			if (isPlainConfigObject(parsedRaw)) rawObj = parsedRaw;
		} catch (err) {
			void err;
		}
		const manifest = parsePluginManifest(pluginDir);
		const isCompleteV1 =
			Boolean(rawObj) &&
			rawObj?.schemaVersion === PLUGIN_SCHEMA_VERSION &&
			rawObj?.category !== undefined &&
			rawObj?.usedIn !== undefined &&
			rawObj?.trigger !== undefined;
		if (isCompleteV1) return manifest;

		const derivedSummary = manifest.summary ?? deriveSummaryFromText(manifest.description);
		const normalized: FlowPluginManifest = {
			...manifest,
			schemaVersion: PLUGIN_SCHEMA_VERSION,
			...(derivedSummary ? { summary: derivedSummary } : {}),
			author: manifest.author ?? "external",
			convertedFrom: "legacy-plugin-json",
		};
		const backupPath = join(pluginDir, "plugin.original.json");
		if (!existsSync(backupPath)) {
			writeAtomic(backupPath, originalRawText);
		}
		writeAtomic(manifestPath, `${JSON.stringify(normalized, null, 2)}\n`);
		return parsePluginManifest(pluginDir);
	}

	const extManifest = readOptionalJsonObject(join(pluginDir, "manifest.json"));
	const pkgJson = readOptionalJsonObject(join(pluginDir, "package.json"));
	const entry = detectExternalEntry(pluginDir, extManifest, pkgJson);
	const runtime = inferRuntime(entry, extManifest?.runtime);

	const stem = archiveStem(archivePath);
	const rawId =
		(typeof extManifest?.id === "string" && extManifest.id.trim()) ||
		(typeof pkgJson?.name === "string" && pkgJson.name.trim()) ||
		stem;
	const id = sanitizePluginId(rawId);
	const name =
		(typeof extManifest?.name === "string" && extManifest.name.trim()) ||
		(typeof pkgJson?.name === "string" && pkgJson.name.trim()) ||
		stem ||
		id;
	const version =
		(typeof extManifest?.version === "string" && extManifest.version.trim()) ||
		(typeof pkgJson?.version === "string" && pkgJson.version.trim()) ||
		"1.0.0";

	const readmeLine = readReadmeFirstLine(pluginDir);
	const rawDesc =
		(typeof extManifest?.description === "string" && extManifest.description.trim()) ||
		(typeof pkgJson?.description === "string" && pkgJson.description.trim()) ||
		readmeLine;
	const description = clampText(rawDesc, 600);
	const summary =
		(typeof extManifest?.summary === "string" && clampText(extManifest.summary, 120)) ||
		deriveSummaryFromText(description) ||
		deriveSummaryFromText(readmeLine);

	const author =
		(typeof extManifest?.author === "string" && clampText(extManifest.author, 60)) ||
		extractPackageAuthor(pkgJson?.author) ||
		"external";

	let tags: string[] | undefined;
	try {
		tags = normalizeTags(extManifest?.tags ?? pkgJson?.keywords);
	} catch (err) {
		void err;
		tags = undefined;
	}

	let kinds: ("image" | "video")[] = ["image", "video"];
	if (extManifest?.kinds !== undefined) {
		try {
			kinds = normalizeKinds(extManifest.kinds);
		} catch (err) {
			void err;
		}
	}

	let category: FlowPluginCategory = "postprocess";
	if (extManifest?.category !== undefined) {
		try {
			category = normalizeCategory(extManifest.category);
		} catch (err) {
			void err;
		}
	}

	let usedIn: string[] = [...DEFAULT_USED_IN];
	if (extManifest?.usedIn !== undefined) {
		try {
			usedIn = normalizeUsedIn(extManifest.usedIn);
		} catch (err) {
			void err;
		}
	}

	let trigger: FlowPluginTrigger = "manual";
	try {
		trigger = normalizeTrigger(extManifest?.trigger, extManifest?.autoDeliver);
	} catch (err) {
		void err;
	}

	const converted = assemblePluginManifest({
		schemaVersion: PLUGIN_SCHEMA_VERSION,
		id,
		name,
		version,
		category,
		summary,
		description,
		usedIn,
		kinds,
		trigger,
		entry,
		runtime,
		author,
		tags,
		convertedFrom: pkgJson ? "package-json" : "archive-auto",
		config: isPlainConfigObject(extManifest?.config) ? extManifest.config : undefined,
	});
	writeAtomic(manifestPath, `${JSON.stringify(converted, null, 2)}\n`);
	return parsePluginManifest(pluginDir);
}

export function buildLocalPluginManifest(spec: CreateLocalPluginSpec): FlowPluginManifest {
	const id = typeof spec.id === "string" ? spec.id.trim() : "";
	if (!PLUGIN_ID_RE.test(id)) {
		throw new Error("Invalid plugin id: must match /^[a-z0-9][a-z0-9_-]{0,47}$/");
	}
	const name = typeof spec.name === "string" ? spec.name.trim() : "";
	if (!name) throw new Error("Plugin name must be a non-empty string");
	const version = typeof spec.version === "string" && spec.version.trim() ? spec.version.trim() : "1.0.0";
	const category = normalizeCategory(spec.category);
	const trigger = normalizeTrigger(spec.trigger, undefined);
	const kinds = normalizeKinds(spec.kinds ?? ["image", "video"]);
	const summary = normalizeBoundedText(spec.summary, "summary", 120);
	const description = normalizeBoundedText(spec.description, "description", 600);
	const usedIn = normalizeUsedIn(spec.usedIn);
	const author = normalizeBoundedText(spec.author ?? "dotz", "author", 60);
	const tags = normalizeTags(spec.tags);

	const runtime: "bun" | "sh" | "exec" = spec.runtime ?? (spec.entry?.endsWith(".sh") ? "sh" : "bun");
	if (runtime !== "bun" && runtime !== "sh" && runtime !== "exec") {
		throw new Error(`Invalid plugin runtime "${String(runtime)}"`);
	}
	const entry = spec.entry?.trim() || (runtime === "sh" ? "run.sh" : "run.ts");
	if (!isSafeRelativePath(entry)) {
		throw new Error(`Invalid plugin entry path: ${entry}`);
	}
	if (spec.config !== undefined && !isPlainConfigObject(spec.config)) {
		throw new Error("Plugin config must be a JSON object");
	}
	return assemblePluginManifest({
		schemaVersion: PLUGIN_SCHEMA_VERSION,
		id,
		name,
		version,
		category,
		summary,
		description,
		usedIn,
		kinds,
		trigger,
		entry,
		runtime,
		author,
		tags,
		config: spec.config,
	});
}

export function buildStarterScript(runtime: "bun" | "sh" | "exec", entry: string): string {
	if (runtime === "sh" || entry.endsWith(".sh")) {
		return [
			"#!/usr/bin/env sh",
			"set -eu",
			'exec bun -e \'import { copyFileSync, mkdirSync, readFileSync } from "node:fs"; import { dirname } from "node:path"; const req = JSON.parse(readFileSync(0, "utf8")); mkdirSync(dirname(req.outputPath), { recursive: true }); copyFileSync(req.sourcePath, req.outputPath); console.log(JSON.stringify({ ok: true, outputPath: req.outputPath, meta: { pluginId: req.pluginId, schemaVersion: 1 } }));\'',
			"",
		].join("\n");
	}
	return [
		'import { copyFileSync, mkdirSync, readFileSync } from "node:fs";',
		'import { dirname } from "node:path";',
		"",
		'const req = JSON.parse(readFileSync(0, "utf8")) as {',
		"\tpluginId: string;",
		"\tsourcePath: string;",
		"\toutputPath: string;",
		"};",
		"mkdirSync(dirname(req.outputPath), { recursive: true });",
		"copyFileSync(req.sourcePath, req.outputPath);",
		"console.log(",
		"\tJSON.stringify({",
		"\t\tok: true,",
		"\t\toutputPath: req.outputPath,",
		"\t\tmeta: { pluginId: req.pluginId, schemaVersion: 1 },",
		"\t}),",
		");",
		"",
	].join("\n");
}
