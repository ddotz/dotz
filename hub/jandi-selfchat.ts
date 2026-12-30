import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeAtomic } from "./config.ts";
import { attachmentLine, safeName, UPLOAD_MAX_BYTES, type Upload, uploadRecord, writeAll } from "./files.ts";
import { isRelayData } from "./relay-project.ts";
import { readSecretFile, writeSecretFile } from "./secretbox.ts";

// JANDI "나와의 대화" (the member's private chat with the JANDI bot) as an inbound path for members who cannot add a Team Outgoing Webhook.
// The owner's own JANDI session (a refresh token in a dotz secret) reads that one room, and only the owner's own messages that start with
// the keyword, and files the owner sends without other text, reach dotz. Replies still go out through the room's Incoming Webhook. This uses the JANDI web client's API, which JANDI does
// not document: a JANDI change can break it, and the adapter then shows the error instead of guessing.

/** Another computer reached only through this room: it listens for `keyword` and answers with lines that start with `reply_prefix` (shown by hub/jandi-peers.ts).
 *  `notify: false`: its new replies raise no phone notification (the default notifies, hub/jandi-peers.ts peerReplyPush). */
export type SelfChatPeer = { name: string; keyword: string; reply_prefix: string; notify?: false };
/** `share_status: true`: this computer posts a short summary of itself behind its reply prefix (hub/relay-snapshot-send.ts); off when absent.
 *  `status_room_id`: where those summaries go and are read, a JANDI private topic whose only member is the owner, so they stay out of the owner's chat; without one they go into the self chat as before. */
export type SelfChatConfig = { enabled: boolean; team_id: number; room_id: number; member_id: number; bot_id: number; keyword: string; reply_prefix: string; session_secret: string; interval_ms: number; peers?: SelfChatPeer[]; share_status?: true; status_room_id?: number };
export type SelfChatDeps = {
	dataDir: string;
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	api?: string;
	/** An owner message: its command text ("" for a file sent without text) and the files it carried, saved under <data dir>/uploads/<day>/jandi-<message id>/.
	 *  A file that could not be saved is an `[attachment] <name> <url>` line in `text` instead, its url without a query. */
	receive: (text: string, files: Upload[]) => void;
	/** The largest file saved (default: the web upload limit). */
	maxFileBytes?: number;
	/** How long the files of one message may take together; what is not in by then becomes an [attachment] line. */
	filesTimeoutMs?: number;
	/** How long one file host may take to answer (default 20 s) before that file counts as not saved. */
	answerTimeoutMs?: number;
	/** The peers as configured now (the web app's JANDI settings change them while this polls). */
	peers?: () => readonly SelfChatPeer[] | undefined;
	/** A new reply of a peer (a post by anyone but the owner that starts with its reply prefix), the prefix taken off; never for a peer with `notify: false` nor for a status snapshot line (hub/relay-snapshot.ts). */
	peerReply?: (peer: SelfChatPeer, text: string, id: number, at?: number) => void;
	log: (msg: string) => void;
	onError: (err: string | undefined) => void;
	/** The owner's JANDI login ended (the token exchange was refused, or there is no session secret): the owner must log in again. */
	onSessionLost?: () => void;
};

export const API = "https://i1.jandi.com/";
const PAGE = 50;
const MAX_BACKOFF = 5 * 60_000;
const TOKEN_MARGIN_MS = 5 * 60_000;

const MAX_PEERS = 8;
export const MAX_FILES = 10;
const MAX_REDIRECTS = 3;
const FILES_TIMEOUT_MS = 120_000;
/** How long one file host may take to answer; a host that never answers (files.jandi.com is unreachable from some networks) must not use up the whole budget. */
const ANSWER_TIMEOUT_MS = 20_000;

const int = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : 0);

/** The valid peers, in order: a keyword of 1-30 non-space characters that is neither this gateway's own nor a repeat, a reply prefix of 1-30 characters that is
 *  neither this gateway's own (its answers would read as that computer's) nor a repeat; at most 8. */
function normalizePeers(raw: unknown, own: string, ownPrefix: string): SelfChatPeer[] {
	const out: SelfChatPeer[] = [];
	const seen = new Set([own.toLowerCase()]);
	const prefixes = new Set([ownPrefix]);
	for (const p of Array.isArray(raw) ? raw : []) {
		if (!p || typeof p !== "object") continue;
		const o = p as Record<string, unknown>;
		const kw = typeof o.keyword === "string" && /^\S{1,30}$/.test(o.keyword.trim()) ? o.keyword.trim().replace(/^\//, "") : "";
		const prefix = typeof o.reply_prefix === "string" ? o.reply_prefix.trim() : "";
		if (!kw || seen.has(kw.toLowerCase()) || prefixes.has(prefix) || prefix.length < 1 || prefix.length > 30) continue;
		seen.add(kw.toLowerCase());
		prefixes.add(prefix);
		out.push({ name: (typeof o.name === "string" ? o.name.trim().slice(0, 30) : "") || kw, keyword: kw, reply_prefix: prefix, ...(o.notify === false ? { notify: false as const } : {}) });
		if (out.length >= MAX_PEERS) break;
	}
	return out;
}
export function normalizeSelfChat(raw: unknown): SelfChatConfig | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const o = raw as Record<string, unknown>;
	const keyword = typeof o.keyword === "string" && /^\S{1,30}$/.test(o.keyword.trim()) ? o.keyword.trim().replace(/^\//, "") : "dotz";
	const secret = typeof o.session_secret === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(o.session_secret) ? o.session_secret : "jandi-session";
	const ms = Number(o.interval_ms);
	const reply_prefix = typeof o.reply_prefix === "string" ? o.reply_prefix.trim().slice(0, 30) : "";
	const peers = normalizePeers(o.peers, keyword, reply_prefix);
	return {
		enabled: o.enabled === true,
		team_id: int(o.team_id),
		room_id: int(o.room_id),
		member_id: int(o.member_id),
		bot_id: int(o.bot_id),
		keyword,
		reply_prefix,
		session_secret: secret,
		interval_ms: Number.isInteger(ms) && ms >= 1000 ? ms : 3000,
		...(peers.length ? { peers } : {}),
		...(o.share_status === true ? { share_status: true as const } : {}),
		...(int(o.status_room_id) ? { status_room_id: int(o.status_room_id) } : {}),
	};
}

/** Self chat is switched on and knows its team, room, member and bot. */
export const selfChatReady = (c: SelfChatConfig | undefined): c is SelfChatConfig => !!c?.enabled && !!c.team_id && !!c.room_id && !!c.member_id && !!c.bot_id;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The command in an owner message, or undefined: `dotz <text>` or `/dotz <text>` (case-insensitive), the rest trimmed. The keyword may carry a
 * Korean call particle and punctuation (`곰돌아 <text>`, `곰돌, <text>`) or be followed directly by a slash command (`곰돌/login`). */
export function commandOf(body: string, keyword: string): string | undefined {
	const m = new RegExp(`^\\s*/?${escapeRe(keyword)}(?:아|야)?[,.:!~]*(?:\\s+([\\s\\S]*)|(/[\\s\\S]*))?$`, "i").exec(body);
	const text = (m?.[1] ?? m?.[2])?.trim();
	return text || undefined;
}

/** `body` starts with `word` as a whole word (followed by a space, a newline or nothing). */
export const startsWord = (body: string, word: string): boolean => body === word || body.startsWith(`${word} `) || body.startsWith(`${word}\n`);

/** The peer whose reply `body` is (it starts with that peer's reply prefix as a word) and the text after the prefix, or undefined. */
export function peerReplyOf(body: string, peers: readonly SelfChatPeer[] | undefined): { peer: SelfChatPeer; text: string } | undefined {
	const b = body.trim();
	for (const peer of peers ?? []) {
		if (!startsWord(b, peer.reply_prefix)) continue;
		const text = b.slice(peer.reply_prefix.length).trim();
		return text ? { peer, text } : undefined;
	}
	return undefined;
}

/** `body` is the keyword alone (`dotz`, `/dotz`, `곰돌아`): the caption of a file sent to this gateway. */
export const bareKeyword = (body: string, keyword: string): boolean => new RegExp(`^\\s*/?${escapeRe(keyword)}(?:아|야)?[,.:!~]*\\s*$`, "i").test(body);

// A file in the JANDI room: either a text record's `attachments[]` entry ({ contentType: "file", content }) or a record of contentType "file" itself.
type JandiFile = { name?: unknown; filename?: unknown; title?: unknown; type?: unknown; size?: unknown; fileUrl?: unknown; extraInfo?: { thumbnailUrl?: unknown } };
export type Message_ = { contentType?: unknown; content?: { body?: unknown } & JandiFile; attachments?: unknown };
type Record_ = { id: number; time?: unknown; createdAt?: unknown; fromEntity: number; message?: Message_ };

/** The files of a message that carry a URL, at most MAX_FILES. */
export function filesOf(m: Message_ | undefined): JandiFile[] {
	const out: JandiFile[] = [];
	for (const a of Array.isArray(m?.attachments) ? m.attachments : []) if (a?.contentType === "file" && typeof a.content?.fileUrl === "string") out.push(a.content);
	if (m?.contentType === "file" && typeof m.content?.fileUrl === "string") out.push(m.content);
	return out.slice(0, MAX_FILES);
}

const seoulDay = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });

/** Where an unsaved file lives, for the turn's text: no query, fragment or credentials, which can sign a URL. */
function plainUrl(raw: string): string {
	const u = URL.parse(raw);
	return u && /^https?:$/.test(u.protocol) ? `${u.origin}${u.pathname}` : "(not saved)";
}

export class SelfChatError extends Error {}
/** The owner's session is gone for good (the exchange answered 400/401/403, or there is no refresh token); a 5xx or a network failure is not this. */
export class SessionLost extends SelfChatError {}

/** The web client's token exchange: a new access token, and the refresh token when JANDI rotated it. */
export async function refreshAccess(f: typeof fetch, api: string, refreshToken: string): Promise<{ access: string; refresh?: string; ttlMs: number }> {
	const res = await f(`${api}inner-api/token`, {
		method: "POST",
		headers: { "Content-Type": "application/json;charset=UTF-8", Accept: "application/vnd.tosslab.jandi-v4+json" },
		body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken, platform: "web" }),
		signal: AbortSignal.timeout(15_000),
	});
	const j = (await res.json().catch(() => ({}))) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
	if (!res.ok || typeof j.access_token !== "string") {
		const text = `JANDI session refresh failed (HTTP ${res.status}); log in again`;
		throw [400, 401, 403].includes(res.status) ? new SessionLost(text) : new SelfChatError(text);
	}
	return {
		access: j.access_token,
		...(typeof j.refresh_token === "string" && j.refresh_token ? { refresh: j.refresh_token } : {}),
		ttlMs: typeof j.expires_in === "number" && j.expires_in > 0 ? j.expires_in * 1000 : 3_600_000,
	};
}

/** The room must be the member's own chat with the JANDI bot; anything else is refused before a message is read. */
export async function checkRoomOf(get: (path: string, version: number) => Promise<unknown>, cfg: Pick<SelfChatConfig, "team_id" | "room_id" | "bot_id" | "member_id">): Promise<void> {
	const r = (await get(`room-api/v2/teams/${cfg.team_id}/rooms/${cfg.room_id}`, 2)) as { type?: unknown; companionId?: unknown; members?: unknown };
	const members = Array.isArray(r.members) ? r.members : [];
	if (r.type !== "chat" || r.companionId !== cfg.bot_id || !members.includes(cfg.member_id))
		throw new SelfChatError(`JANDI room ${cfg.room_id} is not this member's chat with the JANDI bot; nothing was read`);
}

/** The status room must be a private topic whose only member is the owner: a summary of this computer is for nobody else's eyes. */
export async function checkStatusRoomOf(get: (path: string, version: number) => Promise<unknown>, cfg: Pick<SelfChatConfig, "team_id" | "member_id">, room: number): Promise<void> {
	const r = (await get(`room-api/v2/teams/${cfg.team_id}/rooms/${room}`, 2)) as { type?: unknown; members?: unknown };
	const members = Array.isArray(r.members) ? r.members : [];
	if (r.type !== "privateGroup" || members.length !== 1 || members[0] !== cfg.member_id)
		throw new SelfChatError(`JANDI room ${room} is not a private topic with only this member; status summaries are not posted or read there`);
}

export function createSelfChat(cfg: SelfChatConfig, deps: SelfChatDeps) {
	const f = deps.fetch ?? fetch;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
	const api = deps.api ?? API;
	const stateFile = join(deps.dataDir, "messengers", "jandi-selfchat.json");
	const secretFile = join(deps.dataDir, "secrets", cfg.session_secret);
	let access: { token: string; until: number } | undefined;
	let stopped = false;
	let wake: (() => void) | undefined;

	const readLast = (): number => {
		try {
			const v = JSON.parse(readFileSync(stateFile, "utf8")) as { room_id?: unknown; last_link_id?: unknown };
			return v.room_id === cfg.room_id ? int(v.last_link_id) : 0;
		} catch {
			return 0;
		}
	};
	const saveLast = (id: number) => writeAtomic(stateFile, `${JSON.stringify({ room_id: cfg.room_id, last_link_id: id })}\n`, 0o600);

	function refreshToken(): string {
		if (!existsSync(secretFile)) throw new SessionLost(`no JANDI session (dotz secret ${cfg.session_secret})`);
		let v: unknown;
		try {
			v = (JSON.parse(readSecretFile(secretFile)) as Record<string, unknown>).refresh_token;
		} catch {
			throw new SelfChatError(`dotz secret ${cfg.session_secret} is unreadable`);
		}
		if (typeof v !== "string" || !v) throw new SessionLost(`dotz secret ${cfg.session_secret} has no refresh_token`);
		return v;
	}

	async function token(): Promise<string> {
		if (access && Date.now() < access.until) return access.token;
		const rt = refreshToken();
		const got = await refreshAccess(f, api, rt);
		if (got.refresh && got.refresh !== rt) writeSecretFile(secretFile, JSON.stringify({ refresh_token: got.refresh }));
		access = { token: got.access, until: Date.now() + Math.max(60_000, got.ttlMs - TOKEN_MARGIN_MS) };
		return access.token;
	}

	async function request(path: string, version: number, init: RequestInit = {}): Promise<Response> {
		for (let attempt = 0; ; attempt++) {
			const res = await f(api + path, {
				...init,
				headers: { ...init.headers, Authorization: `bearer ${await token()}`, Accept: `application/vnd.tosslab.jandi-v${version}+json` },
				signal: AbortSignal.timeout(20_000),
			});
			if (res.status === 401 && attempt === 0) {
				void res.body?.cancel();
				access = undefined;
				continue;
			}
			if (!res.ok) {
				void res.body?.cancel();
				throw new SelfChatError(`JANDI ${path.split("?")[0]} HTTP ${res.status}`);
			}
			return res;
		}
	}

	const get = async (path: string, version: number): Promise<any> => (await request(path, version)).json();

	// The owner's session goes only to JANDI itself (the API's origin, a jandi.com host or its file host jandi-box.com), never to a host a redirect points at.
	const apiOrigin = new URL(api).origin;
	const jandiHost = (h: string) => ["jandi.com", "jandi-box.com"].some(d => h === d || h.endsWith(`.${d}`));
	const trusted = (u: URL) => u.origin === apiOrigin || (u.protocol === "https:" && jandiHost(u.hostname));

	/** Streams one file to `path`, at most `max` bytes, so its size costs no memory and a failure leaves no partial file; returns its size, throws with a short reason. */
	async function download(url: URL, path: string, max: number, signal: AbortSignal): Promise<number> {
		let retried = false;
		for (let hops = 0; hops <= MAX_REDIRECTS; ) {
			// Also on every redirect: fetch would read a file: or s3: address too.
			if (url.protocol !== "https:" && url.origin !== apiOrigin) throw new SelfChatError("not https");
			const headers: Record<string, string> = trusted(url) ? { Authorization: `bearer ${await token()}` } : {};
			const answer = new AbortController();
			const timer = setTimeout(() => answer.abort(), deps.answerTimeoutMs ?? ANSWER_TIMEOUT_MS);
			let res: Response;
			try {
				res = await f(url, { headers, redirect: "manual", signal: AbortSignal.any([signal, answer.signal]) });
			} catch (e) {
				if (answer.signal.aborted && !signal.aborted) throw new SelfChatError(`${url.host} did not answer`);
				throw e;
			} finally {
				clearTimeout(timer);
			}
			const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
			if (to) {
				void res.body?.cancel();
				url = new URL(to, url);
				hops++;
				continue;
			}
			if (res.status === 401 && trusted(url) && !retried) {
				void res.body?.cancel();
				access = undefined;
				retried = true;
				continue;
			}
			if (!res.ok || !res.body) {
				void res.body?.cancel();
				throw new SelfChatError(`HTTP ${res.status}`);
			}
			if (Number(res.headers.get("content-length")) > max) {
				void res.body.cancel();
				throw new SelfChatError("too big");
			}
			mkdirSync(dirname(path), { recursive: true });
			const part = `${path}.part`;
			const out = await open(part, "w");
			try {
				let total = 0;
				for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
					total += chunk.byteLength;
					if (total > max) throw new SelfChatError("too big");
					await writeAll(out, chunk);
				}
				if (!total) throw new SelfChatError("empty");
				renameSync(part, path);
				return total;
			} finally {
				await out.close();
				rmSync(part, { force: true });
			}
		}
		throw new SelfChatError("too many redirects");
	}

	/** The smaller preview JANDI keeps of an image (on its file host jandi-box.com), for when the original cannot be had; undefined when there is none or it fails too. */
	async function savePreview(file: JandiFile, folder: string, name: string, max: number, signal: AbortSignal): Promise<Upload | undefined> {
		const thumb = typeof file.extraInfo?.thumbnailUrl === "string" ? URL.parse(file.extraInfo.thumbnailUrl) : null;
		if (!thumb || !trusted(thumb)) return undefined;
		const path = join(folder, name);
		try {
			return uploadRecord(path, name, name, "", await download(thumb, path, max, signal));
		} catch {
			return undefined;
		}
	}

	/** Saves a message's files into its own folder; a file that cannot be saved becomes an [attachment] line with its JANDI URL (and, for an image, its preview is saved when that can be had). */
	async function saveFiles(id: number, list: JandiFile[]): Promise<{ files: Upload[]; lines: string[] }> {
		const max = deps.maxFileBytes ?? UPLOAD_MAX_BYTES;
		const folder = join(deps.dataDir, "uploads", seoulDay(), `jandi-${id}`);
		const files: Upload[] = [];
		const lines: string[] = [];
		const taken = new Set<string>();
		const signal = AbortSignal.timeout(deps.filesTimeoutMs ?? FILES_TIMEOUT_MS);
		for (const file of list) {
			const raw = [file.name, file.filename, file.title].find((x): x is string => typeof x === "string" && x.trim() !== "") ?? "file";
			let name = safeName(raw);
			for (let n = 2; taken.has(name); n++) name = `${n}-${safeName(raw)}`;
			taken.add(name);
			const type = typeof file.type === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(file.type) ? file.type : "";
			const url = String(file.fileUrl);
			try {
				if (typeof file.size === "number" && file.size > max) throw new SelfChatError("too big");
				const path = join(folder, name);
				files.push(uploadRecord(path, name, raw, type, await download(new URL(url), path, max, signal)));
			} catch (e) {
				// Never the URL in the log: it can carry a file token.
				const why = e instanceof SelfChatError ? e.message : String((e as Error)?.name ?? "error");
				const preview = await savePreview(file, folder, `preview-${name}`, max, signal);
				if (preview) files.push(preview);
				deps.log(`jandi self-chat: file ${name} of message ${id} not saved (${why})${preview ? "; its preview was saved instead" : ""}`);
				lines.push(attachmentLine({ name, ...(type ? { type } : {}) }, plainUrl(url)));
			}
		}
		return { files, lines };
	}

	/** A JSON POST as the owner; the answer is not read. */
	async function post(path: string, version: number, body: unknown): Promise<void> {
		const res = await request(path, version, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
		void res.body?.cancel();
	}

	/** A JSON POST as the owner; returns the answer. */
	async function postJson(path: string, version: number, body: unknown): Promise<Record<string, unknown>> {
		const res = await request(path, version, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
		return ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
	}

	/** Posts one local file to the room as the owner, the way the web client's chat does: an upload slot, the file to the slot's storage URL
	 *  (no JANDI session there), the stored file registered in the room, then a message carrying it with `body` as its text. Throws with a short reason. */
	async function sendFile(path: string, name: string, size: number, body: Record<string, unknown>): Promise<void> {
		const room = `teams/${cfg.team_id}/rooms/${cfg.room_id}`;
		const slot = await postJson(`file-api/v1/${room}/uploadUrl`, 1, { filename: name, size });
		if (typeof slot.uploadUrl !== "string" || typeof slot.name !== "string") throw new SelfChatError("no upload slot");
		const to = URL.parse(slot.uploadUrl);
		if (!to || (to.protocol !== "https:" && to.origin !== apiOrigin)) throw new SelfChatError("upload slot not https");
		const form = new FormData();
		for (const [k, v] of Object.entries((slot.fields ?? {}) as Record<string, unknown>)) form.append(k, String(v));
		// Last: the storage reads the fields before the file. Wrapped, since Bun would name a Bun.file part by its full local path.
		form.append("file", new File([Bun.file(path)], name));
		// Not followed: a redirect could take the file to a plain http address (or a file: or s3: one, as in the download above).
		const stored = await f(to, { method: "POST", body: form, redirect: "manual", signal: AbortSignal.timeout(FILES_TIMEOUT_MS) });
		void stored.body?.cancel();
		if (!stored.ok) throw new SelfChatError(`file storage HTTP ${stored.status}`);
		const file = await postJson(`file-api/v2/${room}/attachment/files`, 2, { fileName: slot.name, title: name });
		if (!int(file.id)) throw new SelfChatError("no file id");
		await post(`message-api/v3/${room}/messages`, 3, { ...body, fileIds: [file.id], teamId: cfg.team_id, roomId: cfg.room_id });
	}

	const checkRoom = (): Promise<void> => checkRoomOf(get, cfg);

	async function latest(): Promise<number> {
		const j = (await get(`message-api/v2/teams/${cfg.team_id}/rooms/${cfg.room_id}/messages?count=1`, 2)) as { lastLinkId?: unknown };
		return int(j.lastLinkId);
	}

	/** One poll: new messages after `last`, the owner's commands handed on in order; returns the new last id. */
	async function poll(last: number): Promise<number> {
		const j = (await get(`message-api/v2/teams/${cfg.team_id}/rooms/${cfg.room_id}/messages?linkId=${last}&type=new&count=${PAGE}`, 2)) as { records?: unknown };
		const records = (Array.isArray(j.records) ? j.records : []) as Record_[];
		const commands: [string, Upload[]][] = [];
		for (const r of records.sort((a, b) => a.id - b.id)) {
			if (stopped) break; // a download can outlast stop(); what follows is the next reader's, from the saved id
			if (!int(r.id) || r.id <= last) continue;
			last = r.id;
			saveLast(last); // before handing it on: a crash never runs the same command twice (nor notifies the same reply twice)
			const body = r.message?.content?.body;
			// A peer's reply may come from another member or, when that peer answers through its owner's session, from this owner: checked before the command.
			const reply = typeof body === "string" ? peerReplyOf(body, deps.peers?.()) : undefined;
			if (reply) {
				if (reply.peer.notify !== false && !isRelayData(reply.text)) {
					const rawAt = r.time ?? r.createdAt;
					const at = typeof rawAt === "number" ? (rawAt < 1e11 ? rawAt * 1000 : rawAt) : typeof rawAt === "string" ? Date.parse(rawAt) || 0 : 0;
					deps.peerReply?.(reply.peer, reply.text, r.id, at || undefined);
				}
				continue;
			}
			if (r.fromEntity !== cfg.member_id) continue;
			// A file alone, or with the keyword as its caption, is for this gateway; a caption without the keyword is not (like any other text).
			const list = filesOf(r.message);
			const said = typeof body === "string" ? body.trim() : "";
			const text = said ? (commandOf(said, cfg.keyword) ?? (list.length && bareKeyword(said, cfg.keyword) ? "" : undefined)) : list.length ? "" : undefined;
			if (text === undefined) continue;
			if (!list.length) {
				commands.push([text, []]);
				continue;
			}
			const { files, lines } = await saveFiles(r.id, list);
			commands.push([[text, ...lines].filter(Boolean).join("\n"), files]);
		}
		// Handed on together: a text and the file right after it stay in one intake burst however long the download took.
		for (const [text, files] of commands) deps.receive(text, files);
		return last;
	}

	let ready = false;
	let last = 0;
	/** One step: the room check and starting point the first time, then one poll. Throws on any failure (nothing is skipped). */
	async function tick(): Promise<void> {
		if (!ready) {
			await checkRoom();
			last = readLast() || (await latest());
			saveLast(last);
			ready = true;
			deps.log(`jandi self-chat: reading room ${cfg.room_id} from message ${last}`);
		}
		last = await poll(last);
	}

	async function run(): Promise<void> {
		let backoff = cfg.interval_ms;
		while (!stopped) {
			try {
				await tick();
				deps.onError(undefined);
				backoff = cfg.interval_ms;
			} catch (e) {
				if (e instanceof SessionLost) deps.onSessionLost?.();
				const msg = e instanceof SelfChatError ? e.message : `JANDI ${String((e as { code?: unknown })?.code ?? (e as Error)?.name ?? "error")}`;
				deps.onError(msg);
				deps.log(`jandi self-chat: ${msg}`);
				backoff = Math.min(MAX_BACKOFF, backoff * 2);
			}
			if (stopped) break;
			await Promise.race([sleep(backoff), new Promise<void>(r => (wake = r))]);
		}
	}

	return {
		get,
		post,
		sendFile,
		checkRoom,
		tick,
		run,
		stop() {
			stopped = true;
			wake?.();
		},
	};
}
export type SelfChat = ReturnType<typeof createSelfChat>;
