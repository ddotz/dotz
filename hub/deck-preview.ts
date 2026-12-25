import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import { writeAtomic } from "./atomic.ts";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_XML_BYTES = 4 * 1024 * 1024;
const PREVIEW_KEY_RE = /^(?:pdf-)?[0-9a-f]{16}$/;
const CONVERT_TIMEOUT_MS = 30_000;
const inFlightDecks = new Map<string, Promise<DeckPreviewResult>>();
const inFlightPdfs = new Map<string, Promise<PdfPagesResult>>();

export type PptxSlideOutline = {
	index: number;
	title: string;
	bullets: string[];
	notes: string;
};

export type PptxOutline = {
	slideCount: number;
	slides: PptxSlideOutline[];
};

export type DeckPreviewSlide = PptxSlideOutline & {
	imageUrl?: string;
	thumbUrl?: string;
};

export type DeckPreviewResult = {
	mode: "rendered" | "outline";
	key: string;
	slideCount: number;
	slides: DeckPreviewSlide[];
	reason?: string;
};

export type PdfPagesResult = {
	ok: boolean;
	key: string;
	pageCount: number;
	pages: { index: number; url: string; thumbUrl: string }[];
	reason?: string;
};

type ZipEntry = {
	name: string;
	method: number;
	compressedSize: number;
	uncompressedSize: number;
	localOffset: number;
};

function readZipEntries(buf: Buffer): Map<string, ZipEntry> {
	const entries = new Map<string, ZipEntry>();
	const minPos = Math.max(0, buf.length - 65557);
	let eocd = -1;
	for (let i = buf.length - 22; i >= minPos; i--) {
		if (buf.readUInt32LE(i) === EOCD_SIG) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) return entries;
	const cdSize = buf.readUInt32LE(eocd + 12);
	const cdOffset = buf.readUInt32LE(eocd + 16);
	let pos = cdOffset;
	const end = Math.min(buf.length, cdOffset + cdSize);
	while (pos + 46 <= end && buf.readUInt32LE(pos) === CD_SIG) {
		const method = buf.readUInt16LE(pos + 10);
		const compressedSize = buf.readUInt32LE(pos + 20);
		const uncompressedSize = buf.readUInt32LE(pos + 24);
		const nameLen = buf.readUInt16LE(pos + 28);
		const extraLen = buf.readUInt16LE(pos + 30);
		const commentLen = buf.readUInt16LE(pos + 32);
		const localOffset = buf.readUInt32LE(pos + 42);
		const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
		entries.set(name, { name, method, compressedSize, uncompressedSize, localOffset });
		pos += 46 + nameLen + extraLen + commentLen;
	}
	return entries;
}

function readZipText(buf: Buffer, entry: ZipEntry | undefined): string {
	if (!entry || entry.uncompressedSize > MAX_XML_BYTES) return "";
	const off = entry.localOffset;
	if (off + 30 > buf.length || buf.readUInt32LE(off) !== LFH_SIG) return "";
	const nameLen = buf.readUInt16LE(off + 26);
	const extraLen = buf.readUInt16LE(off + 28);
	const start = off + 30 + nameLen + extraLen;
	const slice = buf.subarray(start, start + entry.compressedSize);
	if (entry.method === 0) return slice.toString("utf8");
	if (entry.method === 8) {
		try {
			return inflateRawSync(slice, { maxOutputLength: MAX_XML_BYTES }).toString("utf8");
		} catch (err) {
			void err;
			return "";
		}
	}
	return "";
}

function decodeXml(s: string): string {
	return s
		.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
		.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

function extractParagraphs(xml: string): string[] {
	const out: string[] = [];
	for (const pm of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
		const runs: string[] = [];
		for (const tm of pm[1]!.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)) {
			runs.push(decodeXml(tm[1]!));
		}
		const line = runs.join("").replace(/\s+/g, " ").trim();
		if (line) out.push(line);
	}
	return out;
}

function parseRelsMap(xml: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const m of xml.matchAll(/<Relationship\b([^>]+)\/?>/g)) {
		const attrs = m[1]!;
		const id = /\bId="([^"]+)"/.exec(attrs)?.[1];
		const target = /\bTarget="([^"]+)"/.exec(attrs)?.[1];
		if (id && target) map.set(id, target);
	}
	return map;
}

function resolvePptPath(baseDir: string, target: string): string {
	const clean = target.replace(/^\/+/, "");
	if (target.startsWith("/")) return clean;
	const parts = `${baseDir}/${clean}`.split("/").filter(Boolean);
	const stack: string[] = [];
	for (const p of parts) {
		if (p === ".") continue;
		if (p === "..") stack.pop();
		else stack.push(p);
	}
	return stack.join("/");
}

function extractSlideContent(slideXml: string, index: number): { title: string; bullets: string[] } {
	let title = "";
	const bullets: string[] = [];
	const shapes = [...slideXml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)];
	for (const sh of shapes) {
		const body = sh[1]!;
		if (/<p:ph\b[^>]*\btype="(?:sldNum|dt|ftr)"/.test(body)) continue;
		const paras = extractParagraphs(body);
		if (!paras.length) continue;
		const isTitleShape = /<p:ph\b[^>]*\btype="(?:title|ctrTitle)"/.test(body);
		if (isTitleShape && !title) {
			title = paras[0]!;
			for (const rest of paras.slice(1)) bullets.push(rest);
		} else {
			for (const p of paras) bullets.push(p);
		}
	}
	if (!title && bullets.length) {
		title = bullets.shift()!;
	}
	if (!title) title = `슬라이드 ${index}`;
	return { title, bullets };
}

function extractNotesText(notesXml: string): string {
	if (!notesXml) return "";
	const lines: string[] = [];
	for (const sh of notesXml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)) {
		const body = sh[1]!;
		if (/<p:ph\b[^>]*\btype="(?:sldNum|sldImg|dt|ftr|hdr)"/.test(body)) continue;
		for (const p of extractParagraphs(body)) lines.push(p);
	}
	return lines.join("\n").trim();
}

export function parsePptxOutline(pptxPath: string): PptxOutline {
	const buf = readFileSync(pptxPath);
	const entries = readZipEntries(buf);
	const presXml = readZipText(buf, entries.get("ppt/presentation.xml"));
	const presRels = parseRelsMap(readZipText(buf, entries.get("ppt/_rels/presentation.xml.rels")));
	const orderedPaths: string[] = [];
	for (const m of presXml.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)) {
		const target = presRels.get(m[1]!);
		if (target) {
			const full = resolvePptPath("ppt", target);
			if (entries.has(full)) orderedPaths.push(full);
		}
	}
	if (!orderedPaths.length) {
		const fallback = [...entries.keys()]
			.filter(k => /^ppt\/slides\/slide\d+\.xml$/.test(k))
			.sort((a, b) => {
				const na = Number(/slide(\d+)\.xml$/.exec(a)?.[1] ?? 0);
				const nb = Number(/slide(\d+)\.xml$/.exec(b)?.[1] ?? 0);
				return na - nb;
			});
		orderedPaths.push(...fallback);
	}

	const slides: PptxSlideOutline[] = orderedPaths.map((slidePath, idx) => {
		const num = idx + 1;
		const xml = readZipText(buf, entries.get(slidePath));
		const { title, bullets } = extractSlideContent(xml, num);
		const slideFile = slidePath.split("/").pop() ?? `slide${num}.xml`;
		const slideRels = parseRelsMap(readZipText(buf, entries.get(`ppt/slides/_rels/${slideFile}.rels`)));
		let notesPath = "";
		for (const target of slideRels.values()) {
			if (target.includes("notesSlide")) {
				notesPath = resolvePptPath("ppt/slides", target);
				break;
			}
		}
		if (!notesPath) {
			const guess = `ppt/notesSlides/notesSlide${num}.xml`;
			if (entries.has(guess)) notesPath = guess;
		}
		const notes = notesPath ? extractNotesText(readZipText(buf, entries.get(notesPath))) : "";
		return { index: num, title, bullets, notes };
	});
	return { slideCount: slides.length, slides };
}

function fileHashKey(filePath: string, prefix = ""): string {
	const real = existsSync(filePath) ? realpathSync(filePath) : filePath;
	const st = statSync(real);
	const digest = createHash("sha256")
		.update(`${real}|${st.size}|${Math.floor(st.mtimeMs)}`)
		.digest("hex")
		.slice(0, 16);
	return `${prefix}${digest}`;
}

function findSoffice(): string | undefined {
	const preferred = join(homedir(), ".local", "bin", "soffice");
	if (existsSync(preferred)) return preferred;
	return Bun.which("soffice") ?? undefined;
}

function findPdftoppm(): string | undefined {
	return Bun.which("pdftoppm")
		?? (existsSync("/opt/homebrew/bin/pdftoppm") ? "/opt/homebrew/bin/pdftoppm" : undefined)
		?? (existsSync("/usr/local/bin/pdftoppm") ? "/usr/local/bin/pdftoppm" : undefined);
}

async function runBounded(cmd: string[], timeoutMs = CONVERT_TIMEOUT_MS): Promise<{ ok: boolean; stderr: string }> {
	try {
		const proc = Bun.spawn(cmd, {
			stdout: "pipe",
			stderr: "pipe",
			timeout: timeoutMs,
			killSignal: "SIGKILL",
		});
		const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		return { ok: exitCode === 0, stderr: stderr.trim() };
	} catch (err) {
		return { ok: false, stderr: err instanceof Error ? err.message : String(err) };
	}
}

function collectOrderedPngs(dir: string, prefix: string): string[] {
	return readdirSync(dir)
		.filter(f => f.startsWith(`${prefix}-`) && f.endsWith(".png"))
		.sort((a, b) => {
			const na = Number(/-(\d+)\.png$/.exec(a)?.[1] ?? 0);
			const nb = Number(/-(\d+)\.png$/.exec(b)?.[1] ?? 0);
			return na - nb;
		});
}

function cacheDirFor(dataDir: string, key: string): string {
	return join(dataDir, "deck-previews", key);
}

export async function previewDeck(
	pptxPath: string,
	dataDir: string,
	opts?: { outlineOnly?: boolean; sofficePath?: string; pdftoppmPath?: string },
): Promise<DeckPreviewResult> {
	const key = fileHashKey(pptxPath);
	const outline = parsePptxOutline(pptxPath);
	const cacheDir = cacheDirFor(dataDir, key);
	const metaPath = join(cacheDir, "meta.json");

	const buildRendered = (renderedCount: number): DeckPreviewResult => {
		const count = Math.max(renderedCount, outline.slideCount);
		const slides: DeckPreviewSlide[] = [];
		for (let i = 1; i <= count; i++) {
			const base = outline.slides[i - 1] ?? { index: i, title: `슬라이드 ${i}`, bullets: [], notes: "" };
			const hasImg = i <= renderedCount;
			slides.push({
				...base,
				...(hasImg
					? {
						imageUrl: `/api/deck/slide?key=${key}&slide=${i}`,
						thumbUrl: `/api/deck/thumb?key=${key}&slide=${i}`,
					}
					: {}),
			});
		}
		return { mode: "rendered", key, slideCount: count, slides };
	};

	if (existsSync(metaPath)) {
		try {
			const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { count?: number };
			if (typeof meta.count === "number" && meta.count > 0 && existsSync(join(cacheDir, "slide-1.png"))) {
				return buildRendered(meta.count);
			}
		} catch (err) {
			void err;
		}
	}

	if (opts?.outlineOnly) {
		return {
			mode: "outline",
			key,
			slideCount: outline.slideCount,
			slides: outline.slides,
		};
	}

	const soffice = opts?.sofficePath ?? findSoffice();
	const pdftoppm = opts?.pdftoppmPath ?? findPdftoppm();
	if (!soffice || !pdftoppm) {
		return {
			mode: "outline",
			key,
			slideCount: outline.slideCount,
			slides: outline.slides,
			reason: !soffice ? "soffice unavailable" : "pdftoppm unavailable",
		};
	}

	const flightKey = `${resolve(dataDir)}::${key}`;
	const existing = inFlightDecks.get(flightKey);
	if (existing) return existing;

	const task = (async (): Promise<DeckPreviewResult> => {
		const baseCacheDir = join(dataDir, "deck-previews");
		mkdirSync(baseCacheDir, { recursive: true });
		const workDir = mkdtempSync(join(baseCacheDir, ".tmp-"));
		const profileDir = join(workDir, "lo-profile");
		mkdirSync(profileDir, { recursive: true });
		try {
			const conv = await runBounded([
				soffice,
				"--headless",
				`-env:UserInstallation=file://${profileDir}`,
				"--convert-to",
				"pdf",
				"--outdir",
				workDir,
				pptxPath,
			]);
			const pdfFile = readdirSync(workDir).find(f => f.toLowerCase().endsWith(".pdf"));
			if (!conv.ok || !pdfFile) {
				return {
					mode: "outline",
					key,
					slideCount: outline.slideCount,
					slides: outline.slides,
					reason: conv.stderr || "soffice conversion failed",
				};
			}
			const pdfPath = join(workDir, pdfFile);
			const renderRes = await runBounded([pdftoppm, "-png", "-r", "150", pdfPath, join(workDir, "page")]);
			const pngs = collectOrderedPngs(workDir, "page");
			if (!renderRes.ok || !pngs.length) {
				return {
					mode: "outline",
					key,
					slideCount: outline.slideCount,
					slides: outline.slides,
					reason: renderRes.stderr || "pdftoppm rendering failed",
				};
			}
			mkdirSync(cacheDir, { recursive: true });
			for (let i = 0; i < pngs.length; i++) {
				renameSync(join(workDir, pngs[i]!), join(cacheDir, `slide-${i + 1}.png`));
			}
			writeAtomic(metaPath, JSON.stringify({ key, count: pngs.length, at: new Date().toISOString() }, null, 2));
			return buildRendered(pngs.length);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	})().finally(() => {
		if (inFlightDecks.get(flightKey) === task) inFlightDecks.delete(flightKey);
	});
	inFlightDecks.set(flightKey, task);
	return task;
}

export async function renderPdfPages(
	pdfPath: string,
	dataDir: string,
	opts?: { maxPages?: number; pdftoppmPath?: string },
): Promise<PdfPagesResult> {
	const key = fileHashKey(pdfPath, "pdf-");
	const cacheDir = cacheDirFor(dataDir, key);
	const metaPath = join(cacheDir, "meta.json");
	const maxPages = Math.max(1, Math.min(opts?.maxPages ?? 40, 100));

	const buildResult = (count: number): PdfPagesResult => ({
		ok: true,
		key,
		pageCount: count,
		pages: Array.from({ length: count }, (_, idx) => ({
			index: idx + 1,
			url: `/api/deck/slide?key=${key}&slide=${idx + 1}`,
			thumbUrl: `/api/deck/thumb?key=${key}&slide=${idx + 1}`,
		})),
	});

	if (existsSync(metaPath)) {
		try {
			const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { count?: number };
			if (typeof meta.count === "number" && meta.count > 0 && existsSync(join(cacheDir, "slide-1.png"))) {
				return buildResult(meta.count);
			}
		} catch (err) {
			void err;
		}
	}

	const pdftoppm = opts?.pdftoppmPath ?? findPdftoppm();
	if (!pdftoppm) {
		return { ok: false, key, pageCount: 0, pages: [], reason: "pdftoppm unavailable" };
	}

	const flightKey = `${resolve(dataDir)}::${key}`;
	const existing = inFlightPdfs.get(flightKey);
	if (existing) return existing;

	const task = (async (): Promise<PdfPagesResult> => {
		const baseCacheDir = join(dataDir, "deck-previews");
		mkdirSync(baseCacheDir, { recursive: true });
		const workDir = mkdtempSync(join(baseCacheDir, ".tmp-"));
		try {
			const res = await runBounded([
				pdftoppm,
				"-png",
				"-r",
				"150",
				"-f",
				"1",
				"-l",
				String(maxPages),
				pdfPath,
				join(workDir, "page"),
			]);
			const pngs = collectOrderedPngs(workDir, "page");
			if (!res.ok || !pngs.length) {
				return { ok: false, key, pageCount: 0, pages: [], reason: res.stderr || "pdftoppm rendering failed" };
			}
			mkdirSync(cacheDir, { recursive: true });
			for (let i = 0; i < pngs.length; i++) {
				renameSync(join(workDir, pngs[i]!), join(cacheDir, `slide-${i + 1}.png`));
			}
			writeAtomic(metaPath, JSON.stringify({ key, count: pngs.length, at: new Date().toISOString() }, null, 2));
			return buildResult(pngs.length);
		} finally {
			rmSync(workDir, { recursive: true, force: true });
		}
	})().finally(() => {
		if (inFlightPdfs.get(flightKey) === task) inFlightPdfs.delete(flightKey);
	});
	inFlightPdfs.set(flightKey, task);
	return task;
}

export async function getDeckSlideImage(
	dataDir: string,
	key: string,
	slideIndex: number,
	opts?: { thumb?: boolean },
): Promise<{ path: string; mime: string } | undefined> {
	if (!PREVIEW_KEY_RE.test(key)) return undefined;
	if (!Number.isInteger(slideIndex) || slideIndex < 1 || slideIndex > 200) return undefined;
	const dir = cacheDirFor(dataDir, key);
	const pngPath = join(dir, `slide-${slideIndex}.png`);
	if (!existsSync(pngPath)) return undefined;
	if (!opts?.thumb) return { path: pngPath, mime: "image/png" };
	const thumbPath = join(dir, `thumb-${slideIndex}.webp`);
	if (existsSync(thumbPath)) return { path: thumbPath, mime: "image/webp" };
	try {
		const bytes = await Bun.file(pngPath).image().resize(360, 360, { fit: "inside" }).webp({ quality: 75 }).bytes();
		writeAtomic(thumbPath, new Uint8Array(bytes));
		return { path: thumbPath, mime: "image/webp" };
	} catch (err) {
		void err;
		return { path: pngPath, mime: "image/png" };
	}
}
