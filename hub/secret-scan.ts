import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MIN_SECRET = 16;
const MAX_SECRET_BYTES = 64 * 1024;
const CACHE_TTL_MS = 2_000;
const NOT_A_SECRET = /^(?:privacy-terms(?:-allow)?\.txt$|[^/]+-tools\/)/;
const SAFE_PATH_VALUE = /^(?:~\/|\/|[A-Za-z]:\\|\.\.?\/)/;
const PLAIN_URL_VALUE = /^https?:\/\/[^@\s]+$/i;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----)?/g;
const TOKEN_SHAPES_RE =
	/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bya29\.[A-Za-z0-9._-]{20,}|\bAIza[0-9A-Za-z_-]{35}\b|\bBearer\s+(?![<{\[])[A-Za-z0-9._~+/-]{20,}/g;
const LOCAL_FILE_PATH_RE = /(?:^|[\s"'`(])(?:~\/|\/|\.\.?\/)[^\s"'`)]+/g;
const REDACTED = "[REDACTED_SECRET]";

type SecretCache = {
	at: number;
	dirMtimeMs: number;
	entries: { full: string; sig: string }[];
	fileSig: string;
	values: string[];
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

function readSecretsDir(secretsDir: string): { dirMtimeMs: number; entries: { full: string; sig: string }[] } | undefined {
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
	const entries: { full: string; sig: string }[] = [];
	for (const name of names) {
		if (NOT_A_SECRET.test(name)) continue;
		const full = join(secretsDir, name);
		try {
			const st = statSync(full);
			if (!st.isFile() || st.size === 0 || st.size > MAX_SECRET_BYTES) continue;
			entries.push({ full, sig: `${full}:${st.mtimeMs}:${st.size}` });
		} catch {
			continue;
		}
	}
	return { dirMtimeMs, entries };
}

export function knownSecrets(dataDir: string = defaultDataDir()): string[] {
	const secretsDir = join(dataDir, "secrets");
	const now = Date.now();
	const cached = secretsCache.get(secretsDir);
	let dirMtimeMs = -1;
	try {
		const st = statSync(secretsDir);
		if (!st.isDirectory()) {
			secretsCache.delete(secretsDir);
			return [];
		}
		dirMtimeMs = st.mtimeMs;
	} catch {
		secretsCache.delete(secretsDir);
		return [];
	}
	if (cached && cached.dirMtimeMs === dirMtimeMs && now - cached.at < CACHE_TTL_MS) {
		const unchanged = cached.entries.every(e => {
			try {
				const st = statSync(e.full);
				return `${e.full}:${st.mtimeMs}:${st.size}` === e.sig;
			} catch {
				return false;
			}
		});
		if (unchanged) return cached.values;
	}
	const scanned = readSecretsDir(secretsDir);
	if (!scanned) {
		secretsCache.delete(secretsDir);
		return [];
	}
	const fileSig = scanned.entries.map(e => e.sig).join("|");
	if (cached && cached.dirMtimeMs === scanned.dirMtimeMs && cached.fileSig === fileSig) {
		cached.at = now;
		return cached.values;
	}
	const set = new Set<string>();
	for (const entry of scanned.entries) {
		try {
			for (const val of extractSecretValues(readFileSync(entry.full, "utf8"))) set.add(val);
		} catch {
			continue;
		}
	}
	const values = [...set].sort((a, b) => b.length - a.length);
	if (secretsCache.size >= 16) secretsCache.clear();
	secretsCache.set(secretsDir, { at: now, dirMtimeMs: scanned.dirMtimeMs, entries: scanned.entries, fileSig, values });
	return values;
}

function resolveKnown(opts?: { dataDir?: string; known?: Array<string | undefined> } | Array<string | undefined>): string[] {
	if (Array.isArray(opts)) {
		return opts.filter((v): v is string => typeof v === "string" && v.length >= MIN_SECRET);
	}
	const fromDisk = opts?.known ? [] : knownSecrets(opts?.dataDir);
	const extra = (opts?.known ?? []).filter((v): v is string => typeof v === "string" && v.length >= MIN_SECRET);
	const merged = opts?.dataDir && opts?.known ? [...knownSecrets(opts.dataDir), ...extra] : [...fromDisk, ...extra];
	return [...new Set(merged)].sort((a, b) => b.length - a.length);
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
	const known = resolveKnown(opts);
	if (known.some(v => text.includes(v))) return "contains a stored secret or dotz token";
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
	for (const val of resolveKnown(opts)) {
		if (!out.includes(val)) continue;
		out = out.split(val).join(REDACTED);
		masked = true;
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
