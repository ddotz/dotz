// The files a mail draft sends along, as hub/draft-files.ts staged them: <data dir>/draft-files/<draft id>/<n>/<name>, n = 0.. without gaps.
// Pure fs (no hub/config.ts import, the CLI send path reads it too); the data dir is read from DOTZ_DIR on every call like settings.ts.
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { writeAtomic } from "../../../firstrun/atomic.ts";
import { basename, dirname, extname, join, sep } from "node:path";
import { createHash } from "node:crypto";
import { dataDir } from "./settings.ts";
import { getDraft, listDrafts, patchDraft } from "./store.ts";
export { unclaimAfter } from "./store.ts";

export const STAGED_MAX = 10;
/** The most a mail's attachments weigh together, the one size limit every way a file reaches a draft passes (slot). */
export const STAGED_TOTAL_MAX = 25 * 1024 * 1024;
export const EMPTY_FILE = "빈 파일이에요";
export const TOTAL_LIMIT = `첨부파일은 모두 합쳐 ${STAGED_TOTAL_MAX / 1024 / 1024}MB까지 붙일 수 있어요`;
export const stagedRoot = () => join(dataDir(), "draft-files");
const REF = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$/;
export type StagedFile = { name: string; size: number; path: string };

// The name the receiver sees is the file's own name (parentheses, brackets and the like stay: "(마크추가)….pdf" is sent as it is); only what is unsafe in a path changes:
// a slash or backslash (the last path part is kept), control characters and NUL, and leading dots (never a dotfile).
export function stagedName(name: string): string {
	const base = basename(String(name || "").replace(/\\/g, "/")).normalize("NFC");
	const clean = base.replace(/[\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").replace(/[\u0000-\u001f\u007f]+/g, "_").replace(/\s+/g, " ").replace(/^[.\s]+/, "").trim();
	const ext = extname(clean).slice(0, 16);
	return `${clean.slice(0, clean.length - extname(clean).length).slice(0, 100) || "file"}${ext}`;
}

// The name a file goes out as. An upload is stored as "<time><random>-<safe name>" (hub/files.ts saveUpload): it goes out under the name it came with,
// which saveUpload kept beside it when the safe name differs; without that note (the same name, or an older upload) the safe name is all there is.
function ownName(src: string): string {
	const name = basename(src);
	if (!src.startsWith(join(dataDir(), "uploads") + sep)) return name;
	try {
		return readFileSync(`${src}.name`, "utf8") || name;
	} catch {
		// no note: see above
		return /^[0-9a-z]{8,12}-(.+)$/.exec(name)?.[1] ?? name;
	}
}

const dirOf = (ref: string, root: string) => {
	if (!REF.test(ref)) throw new Error(`draft ref ${ref} is not usable as a folder name`);
	return join(root, ref);
};

// The content fingerprint of a staged file (the approval hash of a draft carries it, so a same-named file with other bytes is another version).
// Read once per path, size and mtime: listing the drafts stats each file and hashes only one that changed.
const DIGEST_MAX = 512;
const HASH_CHUNK = 64 * 1024;
const digests = new Map<string, { key: string; digest: string }>();
let hashBuf: Buffer | undefined;
export function fileDigest(path: string): string {
	const st = statSync(path);
	const key = `${st.size}:${st.mtimeMs}`;
	const known = digests.get(path);
	if (known?.key === key) {
		digests.delete(path);
		digests.set(path, known);
		return known.digest;
	}
	const buf = (hashBuf ??= Buffer.allocUnsafe(HASH_CHUNK));
	const hash = createHash("sha256");
	const fd = openSync(path, "r");
	try {
		for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
	} finally {
		closeSync(fd);
	}
	const digest = hash.digest("hex").slice(0, 16);
	digests.delete(path);
	digests.set(path, { key, digest });
	if (digests.size > DIGEST_MAX) digests.delete(digests.keys().next().value!);
	return digest;
}

export function stagedFiles(ref: string, root: string = stagedRoot()): StagedFile[] {
	if (!REF.test(ref)) return [];
	const dir = dirOf(ref, root);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter(n => /^\d{1,2}$/.test(n))
		.sort((a, b) => Number(a) - Number(b))
		.flatMap(n => {
			const name = readdirSync(join(dir, n))[0];
			return name ? [{ name, size: statSync(join(dir, n, name)).size, path: join(dir, n, name) }] : [];
		});
}

function slot(ref: string, name: string, size: number, root: string): string {
	if (size === 0) throw new Error(EMPTY_FILE);
	const files = stagedFiles(ref, root);
	if (files.length >= STAGED_MAX) throw new Error(`첨부파일은 ${STAGED_MAX}개까지 붙일 수 있어요`);
	if (files.reduce((sum, f) => sum + f.size, size) > STAGED_TOTAL_MAX) throw new Error(TOTAL_LIMIT);
	const base = dirOf(ref, root);
	let n = 0;
	while (existsSync(join(base, String(n))) && readdirSync(join(base, String(n))).length > 0) n++;
	const dir = join(base, String(n));
	mkdirSync(dir, { recursive: true });
	// A second file of the same name gets " (2)", " (3)"... so the receiver can tell them apart.
	const taken = new Set(files.map(f => f.name));
	const wanted = stagedName(name), ext = extname(wanted), stem = wanted.slice(0, wanted.length - ext.length);
	let unique = wanted;
	for (let n = 2; taken.has(unique); n++) unique = `${stem} (${n})${ext}`;
	return join(dir, unique);
}

// macOS iCloud Drive keeps a file it evicted as a placeholder of the same size: reading it fails with EDEADLK (cp gets 0 bytes) until
// `brctl download` brings the bytes back, which happens in the background. A 첨부 파일 폴더 often points into iCloud Drive.
export const isEvicted = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "EDEADLK";
export const EVICTED = (name: string) => `${name}은(는) iCloud에만 있고 이 컴퓨터에 내려받지 않은 파일이라 붙이지 못했어요. 내려받기를 시작했으니 잠시 뒤 다시 붙여 주세요`;
export type CopyFile = (src: string, to: string) => void;
export type Download = (src: string) => void;

// A file iCloud keeps only in the cloud can also be a `.<name>.icloud` placeholder where <name> belongs: it is that file, not yet downloaded.
export const cloudPlaceholder = (path: string): string => join(dirname(path), `.${basename(path)}.icloud`);
/** The path a `.<name>.icloud` placeholder stands for; any other path as it is. */
export const cloudFile = (path: string): string => {
	const name = /^\.(.+)\.icloud$/.exec(basename(path))?.[1];
	return name ? join(dirname(path), name) : path;
};
const cloudOnly = (path: string): boolean => !existsSync(path) && existsSync(cloudPlaceholder(path));

// The 첨부 파일 폴더 is often a symlink into iCloud Drive: brctl only works on the real path (the placeholder's while only that is here).
export const brctlArgv = (src: string): string[] => {
	for (const path of [src, cloudPlaceholder(src)]) {
		try {
			return ["/usr/bin/brctl", "download", realpathSync(path)];
		} catch {
			// not resolvable (gone, or no access): the next form, else brctl gets the path as given
		}
	}
	return ["/usr/bin/brctl", "download", src];
};

export const requestDownload: Download = src => {
	if (process.platform !== "darwin") return;
	try {
		Bun.spawn(brctlArgv(src), { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 30_000 });
	} catch {
		// no brctl: the owner downloads the file in Finder
	}
};

// A copy that fails takes its slot away again, so no empty <n> folder is left between the files.
function copyInto(ref: string, src: string, root: string, copy: CopyFile): StagedFile {
	if (cloudOnly(src)) throw Object.assign(new Error(EVICTED(basename(src))), { code: "EDEADLK" });
	const st = statSync(src);
	if (!st.isFile()) throw new Error(`${src} is not a file`);
	const to = slot(ref, ownName(src), st.size, root);
	try {
		copy(src, to);
	} catch (error) {
		rmSync(dirname(to), { recursive: true, force: true });
		throw error;
	}
	return { name: basename(to), size: statSync(to).size, path: to };
}

// Copies a file that already sits on this computer (an upload of /api/upload, a file of the library folder). An evicted iCloud file
// starts its download and fails with a message that says so.
export function addStagedFile(ref: string, src: string, root: string = stagedRoot(), copy: CopyFile = copyFileSync, download: Download = requestDownload): StagedFile {
	try {
		return copyInto(ref, src, root, copy);
	} catch (error) {
		if (!isEvicted(error)) throw error;
		download(src);
		throw new Error(EVICTED(basename(src)));
	}
}

export type StageOpts = {
	root?: string;
	copy?: CopyFile;
	download?: Download;
	tries?: number;
	waitMs?: number;
	/** false: no background retry of the files still not on a draft (wantFiles). */
	retry?: false;
	/** Called after a background retry put a file on a draft (the gateway re-reads the waiting card). */
	changed?: () => void;
};

// The files a draft gets on its own (a library match, a rule's files): an evicted iCloud file is downloaded and copied once it is back,
// waiting up to tries x waitMs (default 30 s) without blocking.
// The error it throws at the end carries the EDEADLK code, so a caller can tell a file that is merely not downloaded yet.
export async function stageLibraryFile(ref: string, src: string, opts: StageOpts = {}): Promise<StagedFile> {
	const { root = stagedRoot(), copy = copyFileSync, download = requestDownload, tries = 30, waitMs = 1000 } = opts;
	for (let n = 0; ; n++) {
		try {
			return copyInto(ref, src, root, copy);
		} catch (error) {
			if (!isEvicted(error)) throw error;
			if (n === 0) download(src);
			if (n >= tries) throw Object.assign(new Error(EVICTED(basename(src))), { code: "EDEADLK" });
			await Bun.sleep(waitMs);
		}
	}
}

export type Want = { name: string; path: string };
export const EVICTED_LATER = (name: string) => `${name}은(는) iCloud에만 있고 아직 내려받지 못해서 못 붙였어요. 내려받는 대로 붙일게요`;

// Stages each file on the draft `ref`. One that cannot be copied (an iCloud file still away, or any other failure) is not lost: it goes to `want`
// (the draft's wantFiles, which the send gate sees and retryWanted keeps trying) and its reason is returned for the card.
export async function stageFiles(ref: string, paths: string[], want: Want[], opts: StageOpts = {}): Promise<string[]> {
	const why: string[] = [];
	await Promise.all(paths.map(path => stageLibraryFile(ref, path, opts).catch(e => {
		if (!want.some(w => w.path === path)) want.push({ name: basename(path), path });
		why.push(isEvicted(e) ? EVICTED_LATER(basename(path)) : (e as Error).message);
	})));
	return why;
}

// The wait never keeps a short-lived process (the CLI) from exiting: the gateway picks such a draft up when it re-reads its cards (hub/draft-attach.ts).
const nap = (ms: number) => new Promise<void>(done => void setTimeout(done, ms).unref());
const RETRY_TRIES = 10, RETRY_WAIT_MS = 30_000;
const retrying = new Set<string>();
// Drafts whose bounded retry ran out in this process: re-reading the cards does not start another round.
const spent = new Set<string>();

// One try, without waiting, for the files a pending draft still waits for (wantFiles): each that copies now is staged and leaves the list; one still
// away gets its download asked again. True when a file was staged.
export function stageWantedSync(id: string, opts: StageOpts = {}): boolean {
	const rec = getDraft(id);
	if (!rec?.wantFiles?.length || rec.status !== "pending") return false;
	let staged = false;
	const left: Want[] = [];
	for (const w of rec.wantFiles) {
		if (stagedFiles(id, opts.root).some(f => f.name === stagedName(w.name))) continue;
		try {
			addStagedFile(id, w.path, opts.root, opts.copy, opts.download);
			staged = true;
		} catch {
			left.push(w);
		}
	}
	patchDraft(id, { wantFiles: left.length ? left : undefined });
	return staged;
}

export async function stageWanted(id: string, opts: StageOpts = {}): Promise<boolean> {
	return stageWantedSync(id, opts);
}

// Tries again, in the background and bounded, for the files a pending draft still waits for (wantFiles): each that copies is staged and leaves
// the list, and `changed` is called so the waiting card updates. The offer queue never waits on this.
export function retryWanted(id: string, opts: StageOpts = {}): void {
	if (opts.retry === false || retrying.has(id)) return;
	retrying.add(id);
	void (async () => {
		for (let n = 0; n < RETRY_TRIES; n++) {
			await nap(RETRY_WAIT_MS);
			if (await stageWanted(id, opts)) opts.changed?.();
			const rec = getDraft(id);
			if (!rec?.wantFiles?.length || rec.status !== "pending") return;
		}
		spent.add(id);
	})().catch(e => void console.error(`reply draft: files of draft ${id} not retried: ${(e as Error).message}`)).finally(() => void retrying.delete(id));
}

// Every pending draft that still waits for files gets the retry (one at a time per draft).
export function resumeWantedFiles(opts: StageOpts = {}): void {
	for (const d of listDrafts()) if (d.status === "pending" && d.wantFiles?.length && !spent.has(d.id)) retryWanted(d.id, opts);
}

// Bytes that came over the wire (a file added to a peer's draft).
export function addStagedBytes(ref: string, name: string, bytes: Uint8Array, root: string = stagedRoot()): StagedFile {
	const to = slot(ref, name, bytes.length, root);
	writeAtomic(to, bytes);
	return { name: basename(to), size: bytes.length, path: to };
}

// Removes file n and closes the gap, so the n-th `> 첨부:` line and GET /api/drafts/<ref>/files/<n> keep meaning the same file.
export function removeStagedFile(ref: string, index: number, root: string = stagedRoot()): boolean {
	if (!REF.test(ref)) return false;
	const dir = dirOf(ref, root);
	if (!existsSync(dir)) return false;
	const slots = readdirSync(dir)
		.filter(n => /^\d{1,2}$/.test(n))
		.sort((a, b) => Number(a) - Number(b));
	const active = slots.filter(n => readdirSync(join(dir, n)).length > 0);
	if (!Number.isInteger(index) || index < 0 || index >= active.length) return false;
	const target = active[index]!;
	rmSync(join(dir, target), { recursive: true, force: true });
	for (const s of slots) if (s !== target && !active.includes(s)) rmSync(join(dir, s), { recursive: true, force: true });
	const rest = active.filter((_, i) => i !== index);
	for (let i = 0; i < rest.length; i++) if (rest[i] !== String(i)) renameSync(join(dir, rest[i]!), join(dir, String(i)));
	return true;
}

// A revised draft is a new draft id: it carries the files of the one it replaces.
export function carryStagedFiles(from: string, to: string, root: string = stagedRoot()): void {
	for (const f of stagedFiles(from, root)) addStagedFile(to, f.path, root);
}
