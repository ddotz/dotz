import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { extname, join } from "node:path";
import { DATA_DIR, log, NAME, writeAtomic } from "./config.ts";
import type { Channels } from "./discord-channels.ts";
import { reconnector } from "./discord-net.ts";
import { safeName, UPLOADS, writeAll } from "./files.ts";
import type { Pick } from "./intake.ts";
import { mapLimit } from "./map-limit.ts";
import { threadForReply } from "./threads.ts";

export type Incoming = {
	id: string;
	channelId: string;
	ackChannelId: string;
	channel: "chat" | "dm" | "worklog" | "alert" | "brief" | { lane: string } | { work: string; name: string; first: boolean } | { thread: string; name: string };
	author: string;
	content: string;
	attachments: { name: string; url: string; type?: string }[];
	replyTo?: { id?: string; author: string; content: string };
	picks?: Pick[];
};

export type Claim = { raw: (m: Incoming) => void } | { thread: string; parent: string };

const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
const SEEN_FILE = join(DATA_DIR, "discord-seen.json");
const CATCHUP_MS = 12 * 3600_000;
const CATCHUP_THREADS_MAX = 50;
const CATCHUP_CONCURRENCY = 6;
const EDIT_WINDOW_MS = 15 * 60_000;
const SNOWFLAKE_RE = /^\d{1,22}$/;
const MAX_SEEN_CHANNELS = 500;
const ALLOWED_DISCORD_CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const IMAGE_MIME_EXT: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;
const DISCORD_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const DISCORD_IMAGE_TIMEOUT_MS = 10_000;
const DISCORD_IMAGE_MAX_REDIRECTS = 2;
const DISCORD_IMAGE_MAX_COUNT = 10;
const snowflakeMs = (id: string) => Number((BigInt(id) >> 22n) + 1420070400000n);
const uploadDay = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
const normalizeMime = (raw?: string): string => {
	const base = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	return base === "image/jpg" ? "image/jpeg" : base;
};

type DiscordAttachment = { filename: string; url: string; content_type?: string; size?: number };
type DiscordAuthor = { id?: string; bot?: boolean; global_name?: string; username?: string };
type SeenState = { last: string; channels: Record<string, string> };

export function isAllowedDiscordCdnUrl(raw: string): boolean {
	try {
		const u = new URL(raw);
		if (u.protocol !== "https:") return false;
		if (u.username || u.password) return false;
		if (u.port && u.port !== "443") return false;
		return ALLOWED_DISCORD_CDN_HOSTS.has(u.hostname.toLowerCase());
	} catch (err) {
		void err;
		return false;
	}
}

function isDiscordImageAttachment(a: DiscordAttachment): boolean {
	const ct = normalizeMime(a.content_type);
	if (ct) return ct in IMAGE_MIME_EXT;
	return IMAGE_EXT_RE.test(a.filename || "");
}

function localImageDest(uploadsDir: string, filename: string, mime: string): string {
	const folder = join(uploadsDir, uploadDay());
	mkdirSync(folder, { recursive: true });
	let name = safeName(filename || "discord-image");
	if (!extname(name) || !IMAGE_EXT_RE.test(name)) name = `${name}${IMAGE_MIME_EXT[mime] ?? ".png"}`;
	return join(folder, `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}-${name}`);
}

async function downloadDiscordImage(
	a: DiscordAttachment,
	opts: { uploadsDir: string; fetchFn: typeof fetch; timeoutMs: number; maxBytes: number },
): Promise<Incoming["attachments"][number]> {
	const fallback = { name: a.filename, url: a.url, type: a.content_type };
	if (!isDiscordImageAttachment(a) || !isAllowedDiscordCdnUrl(a.url)) return fallback;
	if (typeof a.size === "number" && a.size > opts.maxBytes) return fallback;
	const signal = AbortSignal.timeout(opts.timeoutMs);
	let currentUrl = a.url;
	let res: Response | undefined;
	try {
		for (let hop = 0; hop <= DISCORD_IMAGE_MAX_REDIRECTS; hop++) {
			if (!isAllowedDiscordCdnUrl(currentUrl)) return fallback;
			const attempt = await opts.fetchFn(currentUrl, { method: "GET", redirect: "manual", signal });
			if (attempt.status >= 300 && attempt.status < 400) {
				const loc = attempt.headers.get("location");
				await attempt.body?.cancel().catch(err => { void err; });
				if (!loc || hop === DISCORD_IMAGE_MAX_REDIRECTS) return fallback;
				currentUrl = new URL(loc, currentUrl).toString();
				continue;
			}
			res = attempt;
			break;
		}
		if (!res || !res.ok) {
			await res?.body?.cancel().catch(err => { void err; });
			return fallback;
		}
		const resCt = normalizeMime(res.headers.get("content-type") ?? undefined);
		if (resCt && !(resCt in IMAGE_MIME_EXT) && resCt !== "application/octet-stream") {
			await res.body?.cancel().catch(err => { void err; });
			return fallback;
		}
		const cl = Number(res.headers.get("content-length") ?? "");
		if (Number.isFinite(cl) && cl > opts.maxBytes) {
			await res.body?.cancel().catch(err => { void err; });
			return fallback;
		}
		const finalMime = resCt in IMAGE_MIME_EXT ? resCt : normalizeMime(a.content_type);
		const dest = localImageDest(opts.uploadsDir, a.filename, finalMime);
		const tmp = `${dest}.${process.pid}.tmp`;
		let fh: FileHandle | undefined;
		let written = 0;
		try {
			fh = await open(tmp, "wx");
			if (res.body) {
				const reader = res.body.getReader();
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					if (!value?.byteLength) continue;
					written += value.byteLength;
					if (written > opts.maxBytes) {
						await reader.cancel().catch(err => { void err; });
						throw new Error("discord attachment exceeds size limit");
					}
					await writeAll(fh, value);
				}
			} else {
				const bytes = new Uint8Array(await res.arrayBuffer());
				written = bytes.byteLength;
				if (written > opts.maxBytes) throw new Error("discord attachment exceeds size limit");
				if (written > 0) await writeAll(fh, bytes);
			}
			await fh.close();
			fh = undefined;
			if (!written) {
				rmSync(tmp, { force: true });
				return fallback;
			}
			renameSync(tmp, dest);
			return { name: a.filename, url: dest, type: finalMime || undefined };
		} catch (err) {
			void err;
			await fh?.close().catch(e => { void e; });
			rmSync(tmp, { force: true });
			return fallback;
		}
	} catch (err) {
		void err;
		return fallback;
	}
}

export async function resolveDiscordAttachments(
	attachments: readonly DiscordAttachment[],
	opts: { uploadsDir?: string; fetchFn?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {},
): Promise<Incoming["attachments"]> {
	const resolvedOpts = {
		uploadsDir: opts.uploadsDir ?? UPLOADS,
		fetchFn: opts.fetchFn ?? fetch,
		timeoutMs: opts.timeoutMs ?? DISCORD_IMAGE_TIMEOUT_MS,
		maxBytes: opts.maxBytes ?? DISCORD_IMAGE_MAX_BYTES,
	};
	let downloaded = 0;
	return Promise.all(
		attachments.map(a => {
			if (isDiscordImageAttachment(a) && isAllowedDiscordCdnUrl(a.url) && downloaded < DISCORD_IMAGE_MAX_COUNT) {
				downloaded++;
				return downloadDiscordImage(a, resolvedOpts);
			}
			return Promise.resolve({ name: a.filename, url: a.url, type: a.content_type });
		}),
	);
}

export function loadSeenState(file: string): SeenState {
	if (!existsSync(file)) return { last: "", channels: {} };
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		const rawLast = typeof raw?.last === "string" ? raw.last : typeof raw?.lastSeen === "string" ? raw.lastSeen : "";
		let last = SNOWFLAKE_RE.test(rawLast) ? rawLast : "";
		const channels: Record<string, string> = {};
		if (raw?.channels && typeof raw.channels === "object" && !Array.isArray(raw.channels)) {
			for (const [k, v] of Object.entries(raw.channels as Record<string, unknown>)) {
				if (typeof v !== "string" || !SNOWFLAKE_RE.test(v)) continue;
				channels[k] = v;
				if (!last || BigInt(v) > BigInt(last)) last = v;
			}
		}
		return { last, channels };
	} catch (err) {
		void err;
		return { last: "", channels: {} };
	}
}

function recordSeen(state: SeenState, channelId: string, msgId: string, file: string): void {
	if (!SNOWFLAKE_RE.test(msgId)) return;
	const msgBig = BigInt(msgId);
	let changed = false;
	const prevCh = state.channels[channelId];
	if (!prevCh || msgBig > BigInt(prevCh)) {
		state.channels[channelId] = msgId;
		changed = true;
	}
	if (!state.last || msgBig > BigInt(state.last)) {
		state.last = msgId;
		changed = true;
	}
	if (!changed) return;
	const entries = Object.entries(state.channels);
	if (entries.length > MAX_SEEN_CHANNELS) {
		entries.sort((a, b) => (BigInt(b[1]) > BigInt(a[1]) ? 1 : BigInt(b[1]) < BigInt(a[1]) ? -1 : 0));
		state.channels = Object.fromEntries(entries.slice(0, MAX_SEEN_CHANNELS));
	}
	writeAtomic(file, `${JSON.stringify({ last: state.last, channels: state.channels })}\n`);
}
type DiscordMessage = {
	id: string;
	channel_id: string;
	ack_channel_id?: string;
	guild_id?: string;
	author?: DiscordAuthor;
	content?: string;
	edited_timestamp?: string | null;
	attachments?: DiscordAttachment[];
	message_reference?: { message_id?: string };
	referenced_message?: { id?: string; author?: DiscordAuthor; content?: string };
};

export type DiscordGatewayDeps = {
	token: string;
	guild: string;
	owner: string;
	channels: Channels;
	localIds: Set<string>;
	status: { enabled: boolean; connected: boolean; user: string; error: string };
	save: () => void;
	rest: (method: string, path: string, body?: unknown) => Promise<unknown>;
	isWorkParent: (parent?: string) => boolean;
	fixedConversation: (id: string) => "chat" | "worklog" | "alert" | "brief" | undefined;
	starterThreads: () => Record<string, string>;
	classify: (id: string) => Promise<{ work: string } | { thread: string } | undefined>;
	onInteraction: (d: unknown) => void;
	onGone: (id: string) => void;
	onWork: () => void;
	seenFile?: string;
	uploadsDir?: string;
	gatewayUrl?: string;
	catchUpConcurrency?: number;
	fetchFn?: typeof fetch;
	attachmentTimeoutMs?: number;
	maxAttachmentBytes?: number;
};

export function createDiscordGateway(deps: DiscordGatewayDeps) {
	const { token, guild, owner, channels, localIds, status, save, rest, isWorkParent, fixedConversation, starterThreads, classify, onInteraction, onGone, onWork } = deps;
	const seenFile = deps.seenFile ?? SEEN_FILE;
	const attachOpts = {
		uploadsDir: deps.uploadsDir,
		fetchFn: deps.fetchFn,
		timeoutMs: deps.attachmentTimeoutMs,
		maxBytes: deps.maxAttachmentBytes,
	};
	const catchUpConcurrency = deps.catchUpConcurrency ?? CATCHUP_CONCURRENCY;

	const seen = loadSeenState(seenFile);
	const handled = new Set<string>();
	let intakeOpen = true;
	let closing = false;
	let socket: WebSocket | undefined;

	function stopIntake(): void {
		intakeOpen = false;
	}

	function disconnect(): Promise<void> {
		closing = true;
		const ws = socket;
		if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
		return new Promise(resolve => {
			const timer = setTimeout(resolve, 3000);
			ws.addEventListener("close", () => {
				clearTimeout(timer);
				resolve();
			});
			ws.close(1000, "shutdown");
		});
	}

	const recentTexts = new Map<string, string>();
	const remember = (id: string, text: string) => {
		recentTexts.delete(id);
		recentTexts.set(id, text);
		if (recentTexts.size > 500) recentTexts.delete(recentTexts.keys().next().value!);
	};

	function editedText(m: { id: string; content?: unknown; edited_timestamp?: unknown; author?: { id?: unknown; bot?: boolean } }, now = Date.now()): string | undefined {
		if (m.author?.bot || String(m.author?.id) !== owner || !m.edited_timestamp || typeof m.content !== "string") return undefined;
		if (now - snowflakeMs(m.id) > EDIT_WINDOW_MS) return undefined;
		const previous = recentTexts.get(m.id);
		if (previous === m.content) return undefined;
		remember(m.id, m.content);
		return `[edited message: the owner changed an earlier message, treat this as a correction, do not answer the original again; previous text: ${JSON.stringify(previous ?? "(unknown)")}]\n${m.content}`;
	}

	let claimOf: (channelId: string) => Claim | undefined = () => undefined;
	function setClaimHandler(fn: (channelId: string) => Claim | undefined): void {
		claimOf = fn;
	}

	function connect(onMessage: (m: Incoming) => void): void {
		if (!status.enabled) return;
		const channelQueues = new Map<string, Promise<void>>();
		const deliverIncoming = (m: DiscordMessage, channel: Incoming["channel"], edited?: string, sink = onMessage): Promise<void> | void => {
			if (!intakeOpen) return;
			if (edited === undefined) {
				if (handled.has(m.id)) return;
				handled.add(m.id);
				remember(m.id, String(m.content ?? ""));
			}
			if (handled.size > 500) handled.delete(handled.values().next().value!);
			const ackChannelId = m.ack_channel_id ?? m.channel_id;
			const ref = m.referenced_message;
			const refId = ref?.id ?? m.message_reference?.message_id;
			const rawAttachments = m.attachments ?? [];
			const build = (attachments: Incoming["attachments"]): Incoming => ({
				id: m.id,
				channelId: m.channel_id,
				ackChannelId,
				channel,
				author: m.author?.global_name ?? m.author?.username ?? "?",
				content: edited ?? String(m.content ?? ""),
				attachments,
				...(ref ? { replyTo: { ...(refId ? { id: String(refId) } : {}), author: ref.author?.bot ? NAME : (ref.author?.global_name ?? ref.author?.username ?? "?"), content: String(ref.content ?? "").slice(0, 300) } } : {}),
			});
			const needsDownload = rawAttachments.some(a => isDiscordImageAttachment(a) && isAllowedDiscordCdnUrl(a.url));
			const queueKey = m.channel_id;
			if (!needsDownload && !channelQueues.has(queueKey)) {
				recordSeen(seen, ackChannelId, m.id, seenFile);
				sink(build(rawAttachments.map(a => ({ name: a.filename, url: a.url, type: a.content_type }))));
				return;
			}
			const prev = channelQueues.get(queueKey) ?? Promise.resolve();
			let task!: Promise<void>;
			task = prev
				.then(async () => {
					if (!intakeOpen) return;
					const attachments = needsDownload
						? await resolveDiscordAttachments(rawAttachments, attachOpts)
						: rawAttachments.map(a => ({ name: a.filename, url: a.url, type: a.content_type }));
					if (!intakeOpen) return;
					recordSeen(seen, ackChannelId, m.id, seenFile);
					sink(build(attachments));
				})
				.catch(err => {
					log(`discord deliver failed (${queueKey}/${m.id}): ${err instanceof Error ? err.message : String(err)}`);
				})
				.finally(() => {
					if (channelQueues.get(queueKey) === task) channelQueues.delete(queueKey);
				});
			channelQueues.set(queueKey, task);
			return task;
		};
		let seq: number | null = null;
		let sessionId = "";
		let resumeUrl = "";
		let heartbeat: ReturnType<typeof setInterval> | undefined;
		const retry = reconnector(() => open());
		const open = () => {
			if (closing) return;
			const ws = new WebSocket(resumeUrl || deps.gatewayUrl || process.env.DOTZ_DISCORD_GATEWAY || "wss://gateway.discord.gg/?v=10&encoding=json");
			socket = ws;
			let acked = true;
			ws.onmessage = ev => {
				const p = JSON.parse(String(ev.data));
				if (p.s) seq = p.s;
				if (p.op === 10) {
					clearInterval(heartbeat);
					heartbeat = setInterval(() => {
						if (!acked) return ws.close(4000, "heartbeat ack missing");
						acked = false;
						ws.send(JSON.stringify({ op: 1, d: seq }));
					}, p.d.heartbeat_interval);
					ws.send(JSON.stringify(sessionId && resumeUrl
						? { op: 6, d: { token, session_id: sessionId, seq } }
						: { op: 2, d: { token, intents: INTENTS, properties: { os: "darwin", browser: "dotz", device: "dotz" } } }));
				} else if (p.op === 11) acked = true;
				else if (p.op === 1) ws.send(JSON.stringify({ op: 1, d: seq }));
				else if (p.op === 7) ws.close();
				else if (p.op === 9) {
					sessionId = resumeUrl = "";
					ws.close();
				} else if (p.op === 0 && p.t === "READY") {
					sessionId = p.d.session_id;
					resumeUrl = `${p.d.resume_gateway_url}/?v=10&encoding=json`;
					status.connected = true;
					retry.reset();
					status.error = "";
					status.user = p.d.user?.username ?? "";
					log(`discord connected as ${status.user}`);
					void catchUp().catch(e => log(`discord catch-up failed: ${e}`));
				} else if (p.op === 0 && p.t === "RESUMED") (status.connected = true), retry.reset();
				else if (p.op === 0 && p.t === "MESSAGE_CREATE") void Promise.resolve(handle(p.d)).catch(e => log(`discord message handle failed: ${e}`));
				else if (p.op === 0 && p.t === "INTERACTION_CREATE") onInteraction(p.d);
				else if (p.op === 0 && p.t === "MESSAGE_UPDATE") {
					const edited = editedText(p.d);
					if (edited !== undefined) void Promise.resolve(handle(p.d, edited)).catch(e => log(`discord edit handle failed: ${e}`));
				} else if (p.op === 0 && p.t === "THREAD_DELETE" && (channels.threads[p.d.id] || Object.values(channels.lanes).includes(p.d.id))) {
					delete channels.threads[p.d.id];
					for (const [lane, id] of Object.entries(channels.lanes)) {
						if (id === p.d.id && channels.homes[lane]) {
							delete channels.lanes[lane];
							delete channels.homes[lane];
						}
					}
					save();
				} else if (p.op === 0 && p.t === "CHANNEL_DELETE" && channels.work[p.d.id]) {
					delete channels.work[p.d.id];
					for (const [id, t] of Object.entries(channels.threads)) if (t.parent === p.d.id) delete channels.threads[id];
					save();
					onWork();
					onGone(p.d.id);
				} else if (p.op === 0 && p.t === "CHANNEL_UPDATE" && channels.work[p.d.id]) {
					if (!isWorkParent(p.d.parent_id)) {
						delete channels.work[p.d.id];
						onGone(p.d.id);
					} else channels.work[p.d.id] = String(p.d.name);
					save();
					onWork();
				}
			};
			ws.onclose = ev => {
				clearInterval(heartbeat);
				status.connected = false;
				status.error = `closed ${ev.code}`;
				if (!closing && !retry.schedule(ev.code)) log(`discord fatal close ${ev.code}; not reconnecting`);
			};
		};
		const catchUp = async () => {
			const snapshotFallback = seen.last;
			const snapshotChannels = new Map(Object.entries(seen.channels));
			if (!snapshotFallback && snapshotChannels.size === 0) return;
			const floor = Date.now() - CATCHUP_MS;
			const recentThreads = Object.keys(channels.threads)
				.sort((a, b) => {
					try {
						const ba = BigInt(a), bb = BigInt(b);
						return bb > ba ? 1 : bb < ba ? -1 : 0;
					} catch {
						return b.localeCompare(a);
					}
				})
				.slice(0, CATCHUP_THREADS_MAX);
			const ids = [...new Set([channels.chat, channels.dm, channels.worklog, channels.alert, channels.brief, ...Object.values(channels.lanes), ...Object.keys(channels.work).filter(id => !localIds.has(id)), ...recentThreads].filter((x): x is string => !!x))];
			const missed: DiscordMessage[] = [];
			await mapLimit(ids, catchUpConcurrency, async id => {
				if (!intakeOpen) return;
				const after = snapshotChannels.get(id) ?? snapshotFallback;
				if (!after) return;
				const list = await rest("GET", `/channels/${id}/messages?after=${after}&limit=50`).catch(() => []);
				if (Array.isArray(list)) missed.push(...(list as DiscordMessage[]).filter(m => !m.author?.bot && String(m.author?.id) === owner && snowflakeMs(m.id) >= floor && !handled.has(m.id)));
			});
			if (!intakeOpen) return;
			missed.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
			if (missed.length) log(`discord: catching up ${missed.length} owner message(s) sent while offline`);
			for (const m of missed) {
				if (!intakeOpen) break;
				await handle({ ...m, guild_id: m.guild_id ?? (m.channel_id === channels.dm ? undefined : guild) });
			}
		};
		const handle = (m: DiscordMessage, edited?: string): Promise<void> | void => {
			if (!intakeOpen) return;
			if (m.author?.bot || String(m.author?.id) !== owner) return;
			const into = threadForReply(m.message_reference?.message_id, m.channel_id, starterThreads());
			if (into) m = { ...m, channel_id: into, ack_channel_id: m.channel_id };
			const claim = claimOf(m.channel_id);
			if (claim && "raw" in claim) {
				if (edited === undefined) return deliverIncoming(m, "alert", undefined, claim.raw);
				return;
			}
			if (claim) {
				if (!channels.threads[m.channel_id]) {
					channels.threads[m.channel_id] = { parent: claim.parent, name: claim.thread };
					save();
				}
				return deliverIncoming(m, { thread: m.channel_id, name: channels.threads[m.channel_id]!.name }, edited);
			}
			const lane = Object.entries(channels.lanes).find(([, id]) => id === m.channel_id)?.[0];
			const fixed = lane ? { lane } : (fixedConversation(m.channel_id) ?? (!m.guild_id ? "dm" : undefined));
			if (!fixed && m.guild_id === guild) {
				const first = edited === undefined && !channels.work[m.channel_id] && !channels.threads[m.channel_id];
				return classify(m.channel_id).then(c => {
					if (c && "work" in c) return deliverIncoming(m, { work: m.channel_id, name: c.work, first }, edited);
					if (c) return deliverIncoming(m, { thread: m.channel_id, name: c.thread }, edited);
				});
			}
			const channel = fixed;
			if (!channel) return;
			if (channel === "dm" && channels.dm !== m.channel_id) {
				channels.dm = m.channel_id;
				save();
			}
			return deliverIncoming(m, channel, edited);
		};
		open();
	}

	return {
		stopIntake,
		disconnect,
		setClaimHandler,
		connect,
	};
}
