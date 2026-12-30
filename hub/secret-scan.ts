import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MIN_SECRET = 16;
const MAX_SECRET_BYTES = 64 * 1024;
const CACHE_TTL_MS = 2_000;
const NOT_A_SECRET = /^(?:privacy-terms(?:-allow)?\.txt$|[^/]+-tools\/)/;
const TOOLS_DIR_RE = /^[^/]+-tools(?:\/|$)/;
const SAFE_PATH_VALUE = /^(?:~\/|\/|[A-Za-z]:\\|\.\.?\/)/;
const PLAIN_URL_VALUE = /^https?:\/\/[^@\s]+$/i;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)?/g;
const TOKEN_SHAPES_RE =
	/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bya29\.[A-Za-z0-9._-]{20,}|\bAIza[0-9A-Za-z_-]{35}\b|\bBearer\s+(?![<{\[])[A-Za-z0-9._~+/-]{20,}/g;
const LOCAL_FILE_PATH_RE = /(?:^|[\s"'`(])(?:~\/|\/|\.\.?\/)[^\s"'`)]+/g;
const REDACTED = "[REDACTED_SECRET]";
const NOT_A_VALUE = /^(?:[$<{[%*!]|\.{3}|x{4,}|(?:true|false|null|undefined|none|redacted|changeme|password|secret|token)$)/i;
const MEMBER = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+(?:\(\))?$/;
const OBFUSCATION_CHARS_RE = /[\u200B-\u200D\uFEFF\r\n]+/g;
const HAS_OBFUSCATION_RE = /[\u200B-\u200D\uFEFF\r\n]/;

function entropy(s: string): number {
	const seen = new Map<string, number>();
	for (const c of s) seen.set(c, (seen.get(c) ?? 0) + 1);
	let h = 0;
	for (const n of seen.values()) h -= (n / s.length) * Math.log2(n / s.length);
	return h;
}

export function looksRandom(v: string): boolean {
	if (v.length < 8 || NOT_A_VALUE.test(v) || MEMBER.test(v) || /^[/~.]|^https?:/.test(v) || /^[a-z]+(?:[_-][a-z]+)*$/.test(v) || /^\d+$/.test(v)) return false;
	const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(r => r.test(v)).length;
	if (/[A-Za-z]/.test(v) && /\d/.test(v)) return classes >= 2 && entropy(v) >= 2.5;
	return v.length >= 24 && /[a-z]/.test(v) && /[A-Z]/.test(v) && entropy(v) >= 4;
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function obfuscatedRe(needle: string, suffix = ""): RegExp {
	return new RegExp([...needle].map(escapeRe).join("[\\u200B-\\u200D\\uFEFF\\r\\n]*") + suffix, "g");
}

type SecretVariants = {
	plain: string;
	b64: string;
	exact: string[];
};

function buildVariant(v: string): SecretVariants | undefined {
	if (!looksRandom(v)) return undefined;
	const buf = Buffer.from(v, "utf8");
	const b64 = buf.toString("base64").replace(/=+$/, "");
	const hexLower = buf.toString("hex");
	const hexUpper = hexLower.toUpperCase();
	const exact: string[] = [hexLower];
	if (hexUpper !== hexLower) exact.push(hexUpper);
	const urlUpper = encodeURIComponent(v);
	if (urlUpper !== v) {
		exact.push(urlUpper);
		const urlLower = urlUpper.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase());
		if (urlLower !== urlUpper && urlLower !== v) exact.push(urlLower);
	}
	return { plain: v, b64, exact };
}

function buildVariants(values: readonly string[]): SecretVariants[] {
	const out: SecretVariants[] = [];
	for (const v of values) {
		const variant = buildVariant(v);
		if (variant) out.push(variant);
	}
	return out;
}

type SecretCache = {
	at: number;
	dirs: { full: string; mtimeMs: number }[];
	entries: { full: string; sig: string }[];
	fileSig: string;
	rawFiles: string[];
	values: string[];
	variants: SecretVariants[];
};

const secretsCache = new Map<string, SecretCache>();

const defaultDataDir = (): string => process.env.DOTZ_DIR ?? join(homedir(), ".dotz");

function collectJsonStrings(value: unknown, out: string[]): void {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.length >= MIN_SECRET && !SAFE_PATH_VALUE.test(trimmed) && !PLAIN_URL_VALUE.test(trimmed)) {
			out.push(trimmed);
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectJsonStrings(item, out);
		return;
	}
	if (value && typeof value === "object") {
		for (const item of Object.values(value)) collectJsonStrings(item, out);
	}
}

function extractSecretValues(raw: string): string[] {
	if (!raw || raw.includes("\0")) return [];
	const out: string[] = [];
	try {
		collectJsonStrings(JSON.parse(raw), out);
		return out;
	} catch {
		for (const line of raw.split("\n")) {
			const trimmed = line.trim().replace(/^[A-Z][A-Z0-9_]*=/, "").replace(/^["']|["']$/g, "");
			if (trimmed.length >= MIN_SECRET && !SAFE_PATH_VALUE.test(trimmed) && !PLAIN_URL_VALUE.test(trimmed)) {
				out.push(trimmed);
			}
		}
		return out;
	}
}

function readSecretsDir(secretsDir: string): { dirs: { full: string; mtimeMs: number }[]; entries: { full: string; sig: string }[] } | undefined {
	let dirMtimeMs: number;
	try {
		const st = statSync(secretsDir);
		if (!st.isDirectory()) return undefined;
		dirMtimeMs = st.mtimeMs;
	} catch {
		return undefined;
	}
	let names: string[];
	try {
		names = readdirSync(secretsDir, { recursive: true }).map(String).sort();
	} catch {
		return undefined;
	}
	const dirs: { full: string; mtimeMs: number }[] = [{ full: secretsDir, mtimeMs: dirMtimeMs }];
	const entries: { full: string; sig: string }[] = [];
	for (const name of names) {
		if (NOT_A_SECRET.test(name)) continue;
		const full = join(secretsDir, name);
		try {
			const st = statSync(full);
			if (st.isDirectory()) {
				if (!TOOLS_DIR_RE.test(name)) dirs.push({ full, mtimeMs: st.mtimeMs });
				continue;
			}
			if (!st.isFile() || st.size === 0 || st.size > MAX_SECRET_BYTES) continue;
			entries.push({ full, sig: `${full}:${st.mtimeMs}:${st.size}` });
		} catch {
			continue;
		}
	}
	return { dirs, entries };
}

function loadSecretsCache(dataDir: string = defaultDataDir()): SecretCache | undefined {
	const secretsDir = join(dataDir, "secrets");
	const now = Date.now();
	const cached = secretsCache.get(secretsDir);
	try {
		const st = statSync(secretsDir);
		if (!st.isDirectory()) {
			secretsCache.delete(secretsDir);
			return undefined;
		}
	} catch {
		secretsCache.delete(secretsDir);
		return undefined;
	}
	if (cached && now - cached.at < CACHE_TTL_MS) {
		const dirsUnchanged = cached.dirs.every(d => {
			try {
				return statSync(d.full).mtimeMs === d.mtimeMs;
			} catch {
				return false;
			}
		});
		if (dirsUnchanged) {
			const unchanged = cached.entries.every(e => {
				try {
					const st = statSync(e.full);
					return `${e.full}:${st.mtimeMs}:${st.size}` === e.sig;
				} catch {
					return false;
				}
			});
			if (unchanged) return cached;
		}
	}
	const scanned = readSecretsDir(secretsDir);
	if (!scanned) {
		secretsCache.delete(secretsDir);
		return undefined;
	}
	const fileSig = scanned.entries.map(e => e.sig).join("|");
	if (cached && cached.fileSig === fileSig) {
		cached.at = now;
		cached.dirs = scanned.dirs;
		return cached;
	}
	const rawFiles: string[] = [];
	const set = new Set<string>();
	for (const entry of scanned.entries) {
		try {
			const raw = readFileSync(entry.full, "utf8");
			rawFiles.push(raw);
			for (const val of extractSecretValues(raw)) set.add(val);
		} catch {
			continue;
		}
	}
	const values = [...set].sort((a, b) => b.length - a.length);
	const variants = buildVariants(values);
	if (secretsCache.size >= 16) secretsCache.clear();
	const entry: SecretCache = { at: now, dirs: scanned.dirs, entries: scanned.entries, fileSig, rawFiles, values, variants };
	secretsCache.set(secretsDir, entry);
	return entry;
}

export function cachedSecretFiles(dataDir: string = defaultDataDir()): readonly string[] {
	return loadSecretsCache(dataDir)?.rawFiles ?? [];
}

export function knownSecrets(dataDir: string = defaultDataDir()): string[] {
	return loadSecretsCache(dataDir)?.values ?? [];
}

function resolveKnownAndVariants(opts?: { dataDir?: string; known?: Array<string | undefined> } | Array<string | undefined>): {
	values: readonly string[];
	variants: readonly SecretVariants[];
} {
	if (Array.isArray(opts)) {
		const values = [...new Set(opts.filter((v): v is string => typeof v === "string" && v.length >= MIN_SECRET))].sort((a, b) => b.length - a.length);
		return { values, variants: buildVariants(values) };
	}
	if (!opts?.known) {
		const cached = loadSecretsCache(opts?.dataDir);
		return cached ? { values: cached.values, variants: cached.variants } : { values: [], variants: [] };
	}
	const extra = opts.known.filter((v): v is string => typeof v === "string" && v.length >= MIN_SECRET);
	const cached = opts.dataDir ? loadSecretsCache(opts.dataDir) : undefined;
	const values = [...new Set([...(cached?.values ?? []), ...extra])].sort((a, b) => b.length - a.length);
	return { values, variants: buildVariants(values) };
}

function isSafeLocalPath(match: string): boolean {
	if (match.includes("?") || match.includes("=")) return false;
	TOKEN_SHAPES_RE.lastIndex = 0;
	return !TOKEN_SHAPES_RE.test(match);
}

function stripSafeFilePaths(text: string): string {
	return text.replace(LOCAL_FILE_PATH_RE, match => (isSafeLocalPath(match) ? " " : match));
}

export function secretIn(
	text: string,
	opts?: { dataDir?: string; known?: Array<string | undefined> } | Array<string | undefined>,
): string | undefined {
	if (!text) return undefined;
	const { values, variants } = resolveKnownAndVariants(opts);
	if (values.some(v => text.includes(v))) return "contains a stored secret or dotz token";
	if (variants.length) {
		const hasObf = HAS_OBFUSCATION_RE.test(text);
		const normalized = hasObf ? text.replace(OBFUSCATION_CHARS_RE, "") : text;
		for (const item of variants) {
			if ((hasObf && normalized.includes(item.plain)) || normalized.includes(item.b64) || item.exact.some(enc => normalized.includes(enc))) {
				return "contains a stored secret or dotz token";
			}
		}
	}
	PRIVATE_KEY_RE.lastIndex = 0;
	if (PRIVATE_KEY_RE.test(text)) return "looks like a secret (private key)";
	const withoutPaths = stripSafeFilePaths(text);
	TOKEN_SHAPES_RE.lastIndex = 0;
	if (TOKEN_SHAPES_RE.test(withoutPaths)) return "looks like a secret (key, token or password)";
	return undefined;
}

export function maskSecrets(
	text: string,
	opts?: { dataDir?: string; known?: Array<string | undefined> },
): { text: string; masked: boolean } {
	if (!text) return { text, masked: false };
	let out = text;
	let masked = false;
	const { values, variants } = resolveKnownAndVariants(opts);
	for (const val of values) {
		if (!out.includes(val)) continue;
		out = out.split(val).join(REDACTED);
		masked = true;
	}
	if (variants.length) {
		if (!HAS_OBFUSCATION_RE.test(out)) {
			for (const item of variants) {
				if (out.includes(item.b64)) {
					out = out.replace(new RegExp(`${escapeRe(item.b64)}={0,2}`, "g"), REDACTED);
					masked = true;
				}
				for (const enc of item.exact) {
					if (!out.includes(enc)) continue;
					out = out.split(enc).join(REDACTED);
					masked = true;
				}
			}
		} else {
			let normalized = out.replace(OBFUSCATION_CHARS_RE, "");
			for (const item of variants) {
				let changed = false;
				if (normalized.includes(item.plain)) {
					out = out.replace(obfuscatedRe(item.plain), REDACTED);
					changed = true;
				}
				if (normalized.includes(item.b64)) {
					if (out.includes(item.b64)) out = out.replace(new RegExp(`${escapeRe(item.b64)}={0,2}`, "g"), REDACTED);
					out = out.replace(obfuscatedRe(item.b64, "(?:[\\u200B-\\u200D\\uFEFF\\r\\n]*=){0,2}"), REDACTED);
					changed = true;
				}
				for (const enc of item.exact) {
					if (!normalized.includes(enc)) continue;
					if (out.includes(enc)) out = out.split(enc).join(REDACTED);
					out = out.replace(obfuscatedRe(enc), REDACTED);
					changed = true;
				}
				if (changed) {
					masked = true;
					normalized = out.replace(OBFUSCATION_CHARS_RE, "");
				}
			}
		}
	}
	const afterKey = out.replace(PRIVATE_KEY_RE, () => {
		masked = true;
		return REDACTED;
	});
	out = afterKey;
	const preserved: string[] = [];
	const placeholderText = out.replace(LOCAL_FILE_PATH_RE, match => {
		if (!isSafeLocalPath(match)) return match;
		const idx = preserved.length;
		preserved.push(match);
		return `\x00PATH${idx}\x00`;
	});
	const maskedTokens = placeholderText.replace(TOKEN_SHAPES_RE, () => {
		masked = true;
		return REDACTED;
	});
	out = preserved.length ? maskedTokens.replace(/\x00PATH(\d+)\x00/g, (_m, i: string) => preserved[Number(i)] ?? "") : maskedTokens;
	return { text: out, masked };
}
