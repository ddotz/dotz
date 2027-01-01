import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { log } from "./config.ts";
import {
	BODY_FILE,
	insideMailFiles,
	mailBodyRoute,
	mailByKey,
	storeMailBody,
	type AttachmentInput,
	type MailRecord,
} from "./mail.ts";
import { addressesOf, addressKey, recipientKeys } from "./mail-state.ts";
import { htmlCids, normCid } from "./mailhtml.ts";
import { mapLimit } from "./map-limit.ts";
import { runLimited } from "./run-limited.ts";

type GmailHeader = { name?: string | null; value?: string | null };
type GmailBody = { data?: string | null; attachmentId?: string | null; size?: number | null };
type GmailPart = {
	mimeType?: string | null;
	filename?: string | null;
	headers?: GmailHeader[] | null;
	body?: GmailBody | null;
	parts?: GmailPart[] | null;
};

export type GmailRawMessage = {
	id?: string | null;
	threadId?: string | null;
	labelIds?: string[] | null;
	payload?: GmailPart | null;
};

export type GmailRawThread = {
	id?: string | null;
	messages?: GmailRawMessage[] | null;
};

type ZeleAccountInfo = { email: string; accountType: "google" | "imap_smtp" | string };

export type ZeleBodyProvider = {
	listAccounts: () => Promise<ZeleAccountInfo[]>;
	getGmailThread: (account: string, threadId: string, skipCache?: boolean) => Promise<GmailRawThread | undefined>;
	getGmailAttachment: (account: string, messageId: string, attachmentId: string) => Promise<string | undefined>;
	getImapRaw?: (account: string, threadId: string) => Promise<string | undefined>;
	readCliHtml?: (threadId: string, account?: string) => Promise<string | undefined>;
};

type ParsedTarget =
	| { kind: "gmail"; threadId: string; msgIndex?: number }
	| { kind: "imap"; threadId: string };

type InlineCandidate = {
	cid?: string;
	name: string;
	mimeType: string;
	attachmentId?: string;
	data?: string;
	size?: number;
};

type ZeleClientEntry = {
	email: string;
	accountType: string;
	client: {
		getThread?: (opts: { threadId: string; skipCache?: boolean }) => Promise<{ raw?: GmailRawThread } | Error>;
		getAttachment?: (opts: { messageId: string; attachmentId: string }) => Promise<string | Error>;
		getRawMessage?: (opts: { messageId: string }) => Promise<string | Error>;
	};
};

type ZeleModule = {
	listAccounts: () => Promise<ZeleAccountInfo[]>;
	getClients: (accounts?: string[]) => Promise<ZeleClientEntry[]>;
};

const MAX_INLINE_IMAGES = 20;
const MAX_INLINE_IMAGE_BYTES = 6 * 1024 * 1024;
const HYDRATE_TIMEOUT_MS = 15_000;
const NEGATIVE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_MAX = 500;
const INLINE_IMG_MIME = /^image\/(?:png|jpe?g|gif|webp|bmp)$/i;
const INLINE_IMG_EXT = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
export const INLINE_CUE_RE = /\[image:[^\]]+\]|!\[[^\]]*\]\(|cid:/i;
export const hasInlineCue = (text: string | undefined): boolean => Boolean(text && INLINE_CUE_RE.test(text));
export const isZeleHydratable = (rec: Pick<MailRecord, "id" | "source">): boolean => parseTarget(rec.id, rec.source) !== undefined;

let customProvider: ZeleBodyProvider | undefined;
let zeleModPromise: Promise<ZeleModule | undefined> | undefined;
const inflight = new Map<string, Promise<boolean>>();
const negativeCache = new Map<string, number>();

export function setZeleBodyProvider(provider: ZeleBodyProvider | undefined): void {
	customProvider = provider;
}

export function clearZeleBodyState(): void {
	inflight.clear();
	negativeCache.clear();
}

function isNegative(key: string): boolean {
	const exp = negativeCache.get(key);
	if (exp === undefined) return false;
	if (exp <= Date.now()) {
		negativeCache.delete(key);
		return false;
	}
	negativeCache.delete(key);
	negativeCache.set(key, exp);
	return true;
}

function markNegative(key: string): void {
	negativeCache.delete(key);
	negativeCache.set(key, Date.now() + NEGATIVE_TTL_MS);
	while (negativeCache.size > NEGATIVE_MAX) {
		const oldest = negativeCache.keys().next().value;
		if (oldest === undefined) break;
		negativeCache.delete(oldest);
	}
}

function parseTarget(id: string, source: string): ParsedTarget | undefined {
	const indexed = /^([0-9a-f]{10,32})\.(\d+)$/i.exec(id);
	if (indexed) {
		const msgIndex = Number(indexed[2]);
		if (Number.isInteger(msgIndex) && msgIndex >= 1) {
			return { kind: "gmail", threadId: indexed[1]!, msgIndex };
		}
	}
	if (/^[0-9a-f]{10,32}$/i.test(id)) return { kind: "gmail", threadId: id };
	if (source === "zele" && /^[^:\r\n]+:\d+$/.test(id)) return { kind: "imap", threadId: id };
	return undefined;
}

function needsHydration(rec: MailRecord): boolean {
	if (!parseTarget(rec.id, rec.source)) return false;
	const bodyPath = rec.html ? insideMailFiles(BODY_FILE(rec.key)) : undefined;
	if (!bodyPath) return true;
	if (rec.attachments?.some(a => a.inline)) return false;
	try {
		const existing = readFileSync(bodyPath, "utf8");
		return INLINE_CUE_RE.test(existing) || INLINE_CUE_RE.test(rec.preview ?? "") || INLINE_CUE_RE.test(rec.summary ?? "");
	} catch {
		return true;
	}
}

function withTimeout<T>(job: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`hydrate timeout after ${ms}ms`)), ms);
		timer.unref?.();
		job.then(
			val => {
				clearTimeout(timer);
				resolve(val);
			},
			err => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

async function loadZeleModule(): Promise<ZeleModule | undefined> {
	if (zeleModPromise) return zeleModPromise;
	zeleModPromise = (async () => {
		try {
			const bin = Bun.which("zele");
			if (!bin) return undefined;
			const entry = join(dirname(realpathSync(bin)), "index.js");
			const mod = (await import(entry)) as Partial<ZeleModule>;
			return typeof mod.listAccounts === "function" && typeof mod.getClients === "function"
				? (mod as ZeleModule)
				: undefined;
		} catch (error) {
			log(`zele-body: failed to load zele module: ${(error as Error).message}`);
			return undefined;
		}
	})();
	return zeleModPromise;
}

function defaultProvider(): ZeleBodyProvider | undefined {
	if (process.env.DOTZ_TEST_DIR) return undefined;
	return {
		listAccounts: async () => {
			const mod = await loadZeleModule();
			if (!mod) return [];
			return await mod.listAccounts();
		},
		getGmailThread: async (account, threadId, skipCache = false) => {
			const mod = await loadZeleModule();
			if (!mod) return undefined;
			const clients = await mod.getClients([account]);
			const entry = clients[0];
			if (!entry || entry.accountType !== "google" || !entry.client.getThread) return undefined;
			const res = await entry.client.getThread({ threadId, skipCache });
			if (res instanceof Error) return undefined;
			return res.raw;
		},
		getGmailAttachment: async (account, messageId, attachmentId) => {
			const mod = await loadZeleModule();
			if (!mod) return undefined;
			try {
				const clients = await mod.getClients([account]);
				const entry = clients[0];
				if (!entry || entry.accountType !== "google" || !entry.client.getAttachment) return undefined;
				const res = await entry.client.getAttachment({ messageId, attachmentId });
				return res instanceof Error ? undefined : res;
			} catch (error) {
				log(`zele-body: getAttachment ${messageId} failed: ${(error as Error).message}`);
				return undefined;
			}
		},
		getImapRaw: async (account, threadId) => {
			const mod = await loadZeleModule();
			if (!mod) return undefined;
			const clients = await mod.getClients([account]);
			const entry = clients[0];
			if (!entry || entry.accountType !== "imap_smtp" || !entry.client.getRawMessage) return undefined;
			const res = await entry.client.getRawMessage({ messageId: threadId });
			return res instanceof Error ? undefined : res;
		},
		readCliHtml: async (threadId, account) => {
			if (!Bun.which("zele")) return undefined;
			const args = ["zele", "mail", "read", threadId, "--raw-html", ...(account ? ["--account", account] : [])];
			const r = await runLimited(args, HYDRATE_TIMEOUT_MS);
			if (r.code !== 0 || !r.stdout.trim()) return undefined;
			return r.stdout;
		},
	};
}

function headerOf(headers: readonly GmailHeader[] | null | undefined, name: string): string | undefined {
	const low = name.toLowerCase();
	return headers?.find(h => h.name?.toLowerCase() === low)?.value ?? undefined;
}

function decodeBase64UrlBytes(encoded: string): Buffer {
	const norm = encoded.replace(/-/g, "+").replace(/_/g, "/");
	return Buffer.from(norm, "base64");
}

function decodeBase64UrlText(encoded: string): string {
	return decodeBase64UrlBytes(encoded).toString("utf8");
}

function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
	return escapeHtml(s).replace(/"/g, "&quot;");
}

function imageMimeOf(mimeType: string, filename: string): string | undefined {
	const clean = mimeType.split(";")[0]!.trim().toLowerCase();
	if (INLINE_IMG_MIME.test(clean)) return clean === "image/jpg" ? "image/jpeg" : clean;
	if ((clean === "application/octet-stream" || !clean) && INLINE_IMG_EXT.test(filename)) {
		const ext = filename.split(".").pop()!.toLowerCase();
		return ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
	}
	return undefined;
}

function pickGmailMessage(messages: readonly GmailRawMessage[], rec: MailRecord, target: { msgIndex?: number }): GmailRawMessage | undefined {
	if (!messages.length) return undefined;
	const nonDrafts = messages.filter(m => !m.labelIds?.includes("DRAFT"));
	const pool = nonDrafts.length ? nonDrafts : messages;
	if (rec.msg) {
		const msgNorm = rec.msg.trim().replace(/^<|>$/g, "").toLowerCase();
		const exact = pool.find(m => {
			if (m.id && m.id === rec.msg) return true;
			const hdr = headerOf(m.payload?.headers, "message-id");
			return Boolean(hdr && hdr.trim().replace(/^<|>$/g, "").toLowerCase() === msgNorm);
		});
		if (exact) return exact;
	}
	if (target.msgIndex !== undefined) {
		return pool[target.msgIndex - 1] ?? messages[target.msgIndex - 1] ?? pool[pool.length - 1];
	}
	if (rec.dir === "out") {
		return [...pool].reverse().find(m => m.labelIds?.includes("SENT")) ?? pool[pool.length - 1];
	}
	const fromKey = addressKey(rec.from);
	if (fromKey) {
		const fromMatch = [...pool]
			.reverse()
			.find(m => !m.labelIds?.includes("SENT") && addressKey(headerOf(m.payload?.headers, "from") ?? "") === fromKey);
		if (fromMatch) return fromMatch;
	}
	return [...pool].reverse().find(m => !m.labelIds?.includes("SENT")) ?? pool[pool.length - 1];
}

function collectGmailParts(part: GmailPart | null | undefined, inRelated: boolean, out: { html: string[]; text: string[]; images: InlineCandidate[] }): void {
	if (!part) return;
	const mime = (part.mimeType ?? "").toLowerCase();
	const disp = (headerOf(part.headers, "content-disposition") ?? "").toLowerCase();
	const cidRaw = headerOf(part.headers, "content-id");
	const filename = (part.filename ?? "").trim();
	const isAttachment = disp.startsWith("attachment");
	const isInline = disp.startsWith("inline");

	if (mime === "text/html" && !isAttachment && part.body?.data) {
		out.html.push(decodeBase64UrlText(part.body.data));
	} else if (mime === "text/plain" && !isAttachment && part.body?.data) {
		out.text.push(decodeBase64UrlText(part.body.data));
	} else {
		const imgMime = imageMimeOf(mime, filename);
		const hasBytes = Boolean(part.body?.attachmentId || part.body?.data);
		if (imgMime && hasBytes && (cidRaw || isInline || inRelated || !isAttachment)) {
			out.images.push({
				...(cidRaw ? { cid: normCid(cidRaw) } : {}),
				name: filename || `inline-${out.images.length + 1}.${imgMime.split("/")[1] || "png"}`,
				mimeType: imgMime,
				...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {}),
				...(part.body?.data ? { data: part.body.data } : {}),
				...(typeof part.body?.size === "number" ? { size: part.body.size } : {}),
			});
		}
	}

	const nextRelated = inRelated || mime === "multipart/related";
	for (const child of part.parts ?? []) collectGmailParts(child, nextRelated, out);
}

function buildHtmlWithImages(html: string | undefined, text: string | undefined, images: { cid: string; name: string }[]): string | undefined {
	if (html?.trim()) {
		const used = htmlCids(html);
		const extra = images
			.filter(img => !used.has(normCid(img.cid)))
			.map(img => `<p><img src="cid:${escapeAttr(img.cid)}" alt="${escapeAttr(img.name)}"></p>`)
			.join("");
		return extra ? `${html}${extra}` : html;
	}
	if (!images.length) return undefined;
	const used = new Set<string>();
	let body = escapeHtml(text ?? "");
	for (const img of images) {
		const escapedName = img.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const re = new RegExp(`\\[image:\\s*${escapedName}\\]`, "gi");
		if (re.test(body)) {
			used.add(img.cid);
			body = body.replace(re, `<img src="cid:${escapeAttr(img.cid)}" alt="${escapeAttr(img.name)}">`);
		}
	}
	const tail = images
		.filter(img => !used.has(img.cid))
		.map(img => `<p><img src="cid:${escapeAttr(img.cid)}" alt="${escapeAttr(img.name)}"></p>`)
		.join("");
	return `<div style="white-space:pre-wrap">${body}</div>${tail}`;
}

function mimeHeader(headers: string, name: string): string | undefined {
	const lines = headers.split(/\r?\n/);
	const low = `${name.toLowerCase()}:`;
	let found = false;
	let value = "";
	for (const line of lines) {
		if (found && /^\s/.test(line)) {
			value += ` ${line.trim()}`;
		} else if (line.toLowerCase().startsWith(low)) {
			found = true;
			value = line.slice(low.length).trim();
		} else if (found) {
			break;
		}
	}
	return found ? value : undefined;
}

function decodeMimeTransfer(body: string, encoding: string): Buffer {
	const enc = encoding.toLowerCase().trim();
	if (enc === "base64") return Buffer.from(body.replace(/\s+/g, ""), "base64");
	if (enc === "quoted-printable") {
		const unescaped = body
			.replace(/=\r?\n/g, "")
			.replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
		return Buffer.from(unescaped, "latin1");
	}
	return Buffer.from(body, "utf8");
}

function parseRawMime(raw: string, inRelated: boolean, out: { html: string[]; text: string[]; images: AttachmentInput[] }): void {
	const crlf = raw.indexOf("\r\n\r\n");
	const lf = raw.indexOf("\n\n");
	const sepIdx = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf : lf;
	if (sepIdx < 0) return;
	const headers = raw.slice(0, sepIdx);
	const body = raw.slice(sepIdx + (sepIdx === crlf ? 4 : 2));
	const ct = mimeHeader(headers, "content-type") ?? "text/plain";
	const enc = mimeHeader(headers, "content-transfer-encoding") ?? "7bit";
	const disp = (mimeHeader(headers, "content-disposition") ?? "").toLowerCase();
	const boundary = /boundary="?([^";\s]+)"?/i.exec(ct)?.[1];

	if (boundary) {
		const nextRelated = inRelated || ct.toLowerCase().includes("multipart/related");
		for (const part of body.split(`--${boundary}`)) {
			const trimmed = part.trim();
			if (!trimmed || trimmed === "--" || trimmed.startsWith("--")) continue;
			parseRawMime(part.replace(/^\r?\n/, ""), nextRelated, out);
		}
		return;
	}

	const mime = ct.split(";")[0]!.trim().toLowerCase();
	const isAttachment = disp.startsWith("attachment");
	if (mime === "text/html" && !isAttachment) {
		out.html.push(decodeMimeTransfer(body, enc).toString("utf8"));
	} else if (mime === "text/plain" && !isAttachment) {
		out.text.push(decodeMimeTransfer(body, enc).toString("utf8"));
	} else if (out.images.length < MAX_INLINE_IMAGES) {
		const name =
			/filename="?([^";\r\n]+)"?/i.exec(disp)?.[1] ??
			/name="?([^";\r\n]+)"?/i.exec(ct)?.[1] ??
			`inline-${out.images.length + 1}.png`;
		const cidRaw = mimeHeader(headers, "content-id");
		const imgMime = imageMimeOf(mime, name);
		if (imgMime && (cidRaw || disp.startsWith("inline") || inRelated || !isAttachment)) {
			const bytes = decodeMimeTransfer(body, enc);
			if (bytes.length > 0 && bytes.length <= MAX_INLINE_IMAGE_BYTES) {
				out.images.push({
					name,
					type: imgMime,
					data: bytes.toString("base64"),
					cid: cidRaw ? normCid(cidRaw) : `inline-${out.images.length + 1}`,
				});
			}
		}
	}
}

function candidateAccounts(accounts: readonly ZeleAccountInfo[], rec: MailRecord, kind: "gmail" | "imap"): ZeleAccountInfo[] {
	const wantType = kind === "gmail" ? "google" : "imap_smtp";
	const typed = accounts.filter(a => a.accountType === wantType);
	if (!typed.length) return [];

	if (rec.account) {
		const acctLow = rec.account.trim().toLowerCase();
		const exact = typed.filter(a => a.email.toLowerCase() === acctLow);
		if (exact.length) return exact;
	}

	const hints = new Set<string>([
		...recipientKeys(rec.to),
		...recipientKeys(rec.cc),
		...addressesOf("zele"),
	]);
	const matched = typed.filter(a => hints.has(a.email.toLowerCase()));
	if (matched.length) return matched.slice(0, 3);

	if (rec.source === "zele" || typed.length === 1) return typed.slice(0, 3);
	return [];
}

async function hydrateGmail(provider: ZeleBodyProvider, account: string, rec: MailRecord, target: { threadId: string; msgIndex?: number }): Promise<boolean> {
	let raw = await provider.getGmailThread(account, target.threadId, false);
	let messages = raw?.messages ?? [];
	let chosen = pickGmailMessage(messages, rec, target);
	const needFresh =
		!chosen ||
		(target.msgIndex !== undefined && messages.filter(m => !m.labelIds?.includes("DRAFT")).length < target.msgIndex) ||
		(Boolean(rec.msg) && chosen.id !== rec.msg && !headerOf(chosen.payload?.headers, "message-id")?.toLowerCase().includes(rec.msg!.replace(/^<|>$/g, "").toLowerCase()));
	if (needFresh) {
		const fresh = await provider.getGmailThread(account, target.threadId, true);
		if (fresh?.messages?.length) {
			raw = fresh;
			messages = fresh.messages;
			chosen = pickGmailMessage(messages, rec, target);
		}
	}
	if (!chosen?.payload) return false;

	const extracted = { html: [] as string[], text: [] as string[], images: [] as InlineCandidate[] };
	collectGmailParts(chosen.payload, false, extracted);
	const bounded = extracted.images
		.filter(img => img.size === undefined || img.size <= MAX_INLINE_IMAGE_BYTES)
		.slice(0, MAX_INLINE_IMAGES);

	const fetched = (
		await mapLimit(bounded, 4, async (img, idx): Promise<AttachmentInput | undefined> => {
			let b64Data: string | undefined;
			if (img.attachmentId && chosen!.id) {
				b64Data = await provider.getGmailAttachment(account, chosen!.id, img.attachmentId);
			} else if (img.data) {
				b64Data = decodeBase64UrlBytes(img.data).toString("base64");
			}
			if (!b64Data) return undefined;
			const bytes = Buffer.from(b64Data, "base64");
			if (!bytes.length || bytes.length > MAX_INLINE_IMAGE_BYTES) return undefined;
			return {
				name: img.name,
				type: img.mimeType,
				data: b64Data,
				cid: img.cid || `inline-${idx + 1}`,
			};
		})
	).filter((x): x is AttachmentInput => Boolean(x));

	const finalHtml = buildHtmlWithImages(
		extracted.html.join("\n"),
		extracted.text.join("\n"),
		fetched.map(f => ({ cid: f.cid!, name: f.name })),
	);
	if (!finalHtml) return false;
	return await storeMailBody(rec.key, finalHtml, fetched);
}

async function hydrateImap(provider: ZeleBodyProvider, account: string, rec: MailRecord, threadId: string): Promise<boolean> {
	if (!provider.getImapRaw) return false;
	const raw = await provider.getImapRaw(account, threadId);
	if (!raw) return false;
	const out = { html: [] as string[], text: [] as string[], images: [] as AttachmentInput[] };
	parseRawMime(raw, false, out);
	const finalHtml = buildHtmlWithImages(
		out.html.join("\n"),
		out.text.join("\n"),
		out.images.map(f => ({ cid: f.cid!, name: f.name })),
	);
	if (!finalHtml) return false;
	return await storeMailBody(rec.key, finalHtml, out.images);
}

async function runHydrate(rec: MailRecord): Promise<boolean> {
	const target = parseTarget(rec.id, rec.source);
	if (!target) return false;
	const provider = customProvider ?? defaultProvider();
	if (!provider) return false;

	const accounts = await provider.listAccounts().catch(error => {
		log(`zele-body: listAccounts failed for ${rec.key}: ${(error as Error).message}`);
		return [] as ZeleAccountInfo[];
	});
	const candidates = candidateAccounts(accounts, rec, target.kind);

	for (const acct of candidates) {
		const ok =
			target.kind === "gmail"
				? await hydrateGmail(provider, acct.email, rec, target)
				: await hydrateImap(provider, acct.email, rec, target.threadId);
		if (ok) return true;
	}

	if (!candidates.length && provider.readCliHtml && rec.source === "zele") {
		const html = await provider.readCliHtml(target.threadId, rec.account);
		if (html) return await storeMailBody(rec.key, html, []);
	}
	return false;
}

export async function hydrateMailBody(key: string): Promise<boolean> {
	const rec = mailByKey(key);
	if (!rec) return false;
	if (!needsHydration(rec)) return Boolean(rec.html && insideMailFiles(BODY_FILE(key)));
	if (isNegative(key)) return false;

	const running = inflight.get(key);
	if (running) return running;

	const job = withTimeout(runHydrate(rec), HYDRATE_TIMEOUT_MS)
		.then(ok => {
			if (!ok) markNegative(key);
			return ok;
		})
		.catch(error => {
			log(`zele-body: hydrate ${key} failed: ${(error as Error).message}`);
			markNegative(key);
			return false;
		})
		.finally(() => {
			inflight.delete(key);
		});
	inflight.set(key, job);
	return job;
}

export async function mailBodyResponse(key: string): Promise<Response> {
	const rec = mailByKey(key);
	if (rec && needsHydration(rec)) await hydrateMailBody(key);
	return mailBodyRoute(key);
}
