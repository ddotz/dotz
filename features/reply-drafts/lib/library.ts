// The 첨부 파일 폴더 of a mail app instance: a folder on this machine that holds the files the owner sends again and again (shared documents, forms).
// A reply that asks for or promises a file gets the best filename matches staged (offer.ts); filename matching is plain code, a model sees names only on a tie.
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { dirname as posixDirname } from "node:path/posix";
import { wordVariants } from "../../../hub/attach-check.ts";
import { autoAttach, type AutoAttach } from "../../../hub/auto-attach.ts";
import { cloudFile, STAGED_TOTAL_MAX } from "./staged.ts";

export const LIBRARY_PICK_MAX = 3;
const SCAN_FILES = 3000;
const SCAN_DEPTH = 4;
export const MIN_SCORE = 2;
const SUBJECT_WEIGHT = 2;
const EXACT_WEIGHT = 2;
const VARIANT_WEIGHT = 1;
const LIB_CACHE_TTL_MS = 60_000;
const LIB_CACHE_MAX = 32;

/** `size` 0: a file that is only in iCloud (its size is not known until it is downloaded). */
export type LibraryFile = { rel: string; path: string; size: number };

// Words that say "a file" or are mail politeness: they never match a file by themselves.
const GENERIC = new Set(["파일", "자료", "문서", "견적서", "사진", "양식", "첨부", "메일", "안녕하세요", "선생님", "감사합니다", "부탁드립니다", "부탁드려요", "부탁", "보내주세요", "보내드립니다", "보내", "주세요", "요청", "re", "fwd", "fw", "the", "and", "please", "send", "file", "pdf"]);

const norm = (s: string) => s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

function keywordsWith(text: string, own: ReadonlySet<string>): string[] {
	const out = new Set<string>();
	for (const w of text.normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (w.length >= 2 && !GENERIC.has(w) && !own.has(w)) out.add(w);
	return [...out];
}

export function keywords(text: string): string[] {
	return keywordsWith(text, new Set(autoAttach().genericWords));
}

const leavesRoot = (path: string, root: string): boolean => {
	if (!lstatSync(path).isSymbolicLink()) return false;
	const real = realpathSync(path);
	return real !== root && !real.startsWith(root + sep);
};

const FS_MISS = new Set(["ENOENT", "EACCES", "EPERM", "ENOTDIR", "ELOOP"]);
const isFsMiss = (e: unknown): boolean => FS_MISS.has((e as NodeJS.ErrnoException)?.code ?? "");

type LibCache = { at: number; dirs: [string, bigint][]; files: LibraryFile[] };
const libCache = new Map<string, LibCache>();
const mtimeNsOf = (dir: string): bigint | undefined => {
	try {
		return statSync(dir, { bigint: true }).mtimeNs;
	} catch (e) {
		if (isFsMiss(e)) return undefined;
		throw e;
	}
};

export function listLibrary(folder: string): LibraryFile[] {
	let root: string;
	let rootMtime: bigint;
	try {
		root = realpathSync(folder);
		const st = statSync(root, { bigint: true });
		if (!st.isDirectory()) return [];
		rootMtime = st.mtimeNs;
	} catch (e) {
		if (isFsMiss(e)) return [];
		throw e;
	}
	const now = Date.now();
	const cached = libCache.get(root);
	if (cached && now - cached.at < LIB_CACHE_TTL_MS && cached.dirs.every(([d, m]) => (d === root ? rootMtime : mtimeNsOf(d)) === m)) {
		libCache.delete(root);
		libCache.set(root, cached);
		return cached.files;
	}
	const out: LibraryFile[] = [];
	const dirs: [string, bigint][] = [[root, rootMtime]];
	const walk = (dir: string, depth: number) => {
		let names: string[];
		try {
			names = readdirSync(dir).sort();
		} catch (e) {
			if (isFsMiss(e)) return;
			throw e;
		}
		for (const name of names) {
			if (out.length >= SCAN_FILES) return;
			const path = join(dir, name);
			if (name.startsWith(".")) {
				// A file only in iCloud is listed under its own name, at the path it gets once downloaded (staged.ts asks for the download).
				const real = cloudFile(path);
				if (real !== path && !names.includes(basename(real))) out.push({ rel: relative(root, real).split(sep).join("/"), path: real, size: 0 });
				continue;
			}
			try {
				if (leavesRoot(path, root)) continue;
				const st = statSync(path, { bigint: true });
				if (st.isDirectory()) {
					if (depth < SCAN_DEPTH) {
						dirs.push([path, st.mtimeNs]);
						walk(path, depth + 1);
					}
				} else if (st.isFile() && st.size > 0n && st.size <= BigInt(STAGED_TOTAL_MAX)) out.push({ rel: relative(root, path).split(sep).join("/"), path, size: Number(st.size) });
			} catch (e) {
				if (isFsMiss(e)) continue;
				throw e;
			}
		}
	};
	walk(root, 0);
	libCache.delete(root);
	libCache.set(root, { at: now, dirs, files: out });
	if (libCache.size > LIB_CACHE_MAX) libCache.delete(libCache.keys().next().value!);
	return out;
}

export function listLibraries(folders: readonly string[]): LibraryFile[] {
	if (folders.length <= 1) return folders[0] ? listLibrary(folders[0]) : [];
	const seen = new Set<string>();
	const out: LibraryFile[] = [];
	for (const folder of folders) {
		for (const f of listLibrary(folder)) {
			const key = f.rel.normalize("NFC");
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(f);
		}
	}
	return out;
}

export type Query = { subject: string; text: string };
type Term = { exact: string; variants: string[] };
const KO_PARTICLE = /^(?:은|는|이|가|을|를|의|도|만|에|서|로|와|과|랑|으로|에서|까지|부터|이나|처럼|하고|이랑|에게|한테)$/;
const isGenericParticle = (exact: string, own: ReadonlySet<string>): boolean => {
	for (const cut of [1, 2]) {
		if (exact.length - cut < 2) continue;
		const stem = exact.slice(0, -cut), tail = exact.slice(-cut);
		if ((GENERIC.has(stem) || own.has(stem)) && KO_PARTICLE.test(tail)) return true;
	}
	return false;
};
const toTerms = (words: string[], own: ReadonlySet<string>): Term[] =>
	words.flatMap(w => {
		const exact = norm(w);
		if (exact.length < 2 || isGenericParticle(exact, own)) return [];
		return [{ exact, variants: wordVariants(exact).slice(1).filter(x => x.length >= 2 && !GENERIC.has(x) && !own.has(x)) }];
	});
const termScore = (hay: string, terms: readonly Term[]): number =>
	terms.reduce((sum, t) => sum + (hay.includes(t.exact) ? EXACT_WEIGHT : t.variants.some(v => hay.includes(v)) ? VARIANT_WEIGHT : 0), 0);

function prepareQuery(q: Query): { subject: Term[]; text: Term[] } {
	const own = new Set(autoAttach().genericWords);
	return { subject: toTerms(keywordsWith(q.subject, own), own), text: toTerms(keywordsWith(q.text.slice(0, 1500), own), own) };
}

export function scoreOf(file: LibraryFile, q: Query): number {
	const p = prepareQuery(q);
	const hay = norm(file.rel);
	return termScore(hay, p.subject) * SUBJECT_WEIGHT + termScore(hay, p.text);
}

export function rankLibrary(files: LibraryFile[], q: Query): { file: LibraryFile; score: number }[] {
	const p = prepareQuery(q);
	return files
		.map(file => {
			const hay = norm(file.rel);
			return { file, score: termScore(hay, p.subject) * SUBJECT_WEIGHT + termScore(hay, p.text) };
		})
		.sort((a, b) => b.score - a.score || a.file.rel.localeCompare(b.file.rel));
}

export const AUTO_ATTACH_ERR = (err: string): string => `확인: auto-attach.json을 쓸 수 없어 첨부는 비워 뒀어요 - ${err}`;
export const NARROW_MISS_NOTE = "확인 필요: 이 요청에 맞는 파일을 확실히 찾지 못했어요. 첨부는 비워 뒀어요";
export const isWithheld = (rel: string, rules: AutoAttach = autoAttach()): boolean =>
	rules.withhold.some(re => re.test(rel.normalize("NFC")));

export function narrowRuleOf(request: string | undefined, rules: AutoAttach = autoAttach()): AutoAttach["narrow"] | undefined {
	const req = request?.normalize("NFC").toLowerCase();
	return req === undefined ? undefined : rules.narrow?.when.some(w => req.includes(w)) ? rules.narrow : undefined;
}

/** Keeps only files matching `narrow.only` from a single work directory with at least `minScore`; returns empty on ambiguity or weak matches. */
export function narrowMatched<T extends { file: LibraryFile; score: number; full?: number }>(
	ranked: readonly T[],
	narrow: NonNullable<AutoAttach["narrow"]>,
	minScore = MIN_SCORE,
	max = LIBRARY_PICK_MAX,
): T[] {
	const only = ranked.filter(r => narrow.only.test(r.file.rel.normalize("NFC")));
	const onlyTop = only[0]?.score ?? 0;
	const onlyFull = only[0]?.full ?? onlyTop;
	const best = only.filter(r => r.score === onlyTop && (r.full ?? r.score) === onlyFull);
	return onlyTop >= minScore && new Set(best.map(r => posixDirname(r.file.rel))).size === 1 ? best.slice(0, max) : [];
}

const SERIES_PART = /(\d+)\s*(?:탄|부|권|편)/g;
const seriesParts = (s: string): string[] => [...new Set([...s.normalize("NFC").matchAll(SERIES_PART)].map(m => `${m[1]}${m[2]}`))];
export const workDirOf = (rel: string): string => (rel.includes("/") ? rel.split("/")[0]! : ".");
export function isAmbiguousTie(files: readonly LibraryFile[], queryText = ""): boolean {
	if (files.length <= 1) return false;
	if (new Set(files.map(f => workDirOf(f.rel))).size > 1) return true;
	const asked = new Set(seriesParts(queryText));
	const unaskedParts = new Set(files.flatMap(f => seriesParts(f.rel)).filter(p => !asked.has(p)));
	return unaskedParts.size > 1;
}

// `pick` is asked only when more than LIBRARY_PICK_MAX files tie for the best score; it sees names, never contents. No pick, or an empty one, means no files.
export async function matchLibrary(
	folder: string | readonly string[],
	q: Query,
	pick?: (names: string[]) => Promise<string[]>,
	opts?: { request?: string; notes?: string[] },
): Promise<LibraryFile[]> {
	const rules = autoAttach();
	if (rules.error) {
		opts?.notes?.push(AUTO_ATTACH_ERR(rules.error));
		return [];
	}
	const files = (typeof folder === "string" ? listLibrary(folder) : listLibraries(folder)).filter(f => !isWithheld(f.rel, rules));
	const ranked = rankLibrary(files, q).filter(r => r.score > 0);
	const narrow = narrowRuleOf(opts?.request ?? `${q.subject}\n${q.text}`, rules);
	let best: LibraryFile[];
	if (narrow) {
		best = narrowMatched(ranked, narrow, MIN_SCORE, Number.POSITIVE_INFINITY).map(r => r.file);
		if (!best.length) opts?.notes?.push(narrow.note ?? NARROW_MISS_NOTE);
	} else {
		const top = ranked[0]?.score ?? 0;
		if (top < MIN_SCORE) return [];
		best = ranked.filter(r => r.score === top).map(r => r.file);
	}
	if (!best.length) return [];
	if (best.length <= LIBRARY_PICK_MAX && !isAmbiguousTie(best, `${q.subject}\n${q.text}`)) return best;
	const named = await pick?.(best.slice(0, 30).map(f => f.rel)).catch((): string[] => []);
	return best.filter(f => named?.includes(f.rel)).slice(0, LIBRARY_PICK_MAX);
}

export function libraryFile(folder: string | readonly string[], rel: string): LibraryFile | undefined {
	const want = rel.normalize("NFC");
	const files = typeof folder === "string" ? listLibrary(folder) : listLibraries(folder);
	return files.find(f => f.rel.normalize("NFC") === want);
}
