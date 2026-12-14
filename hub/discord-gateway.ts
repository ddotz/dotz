import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, log, NAME, writeAtomic } from "./config.ts";
import type { Channels } from "./discord-channels.ts";
import { reconnector } from "./discord-net.ts";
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
const snowflakeMs = (id: string) => Number((BigInt(id) >> 22n) + 1420070400000n);

type DiscordAttachment = { filename: string; url: string; content_type?: string };
type DiscordAuthor = { id?: string; bot?: boolean; global_name?: string; username?: string };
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
};

export function createDiscordGateway(deps: DiscordGatewayDeps) {
	const { token, guild, owner, channels, localIds, status, save, rest, isWorkParent, fixedConversation, starterThreads, classify, onInteraction, onGone, onWork } = deps;

	let lastSeen: string = existsSync(SEEN_FILE) ? String(JSON.parse(readFileSync(SEEN_FILE, "utf8")).last ?? "") : "";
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
		const deliverIncoming = (m: DiscordMessage, channel: Incoming["channel"], edited?: string, sink = onMessage) => {
			if (!intakeOpen) return;
			if (edited === undefined) {
				if (handled.has(m.id)) return;
				handled.add(m.id);
				remember(m.id, String(m.content ?? ""));
			}
			if (handled.size > 500) handled.delete(handled.values().next().value!);
			if (!lastSeen || BigInt(m.id) > BigInt(lastSeen)) {
				lastSeen = m.id;
				writeAtomic(SEEN_FILE, `${JSON.stringify({ last: lastSeen })}\n`);
			}
			const ref = m.referenced_message;
			const refId = ref?.id ?? m.message_reference?.message_id;
			sink({
				id: m.id,
				channelId: m.channel_id,
				ackChannelId: m.ack_channel_id ?? m.channel_id,
				channel,
				author: m.author?.global_name ?? m.author?.username ?? "?",
				content: edited ?? String(m.content ?? ""),
				attachments: (m.attachments ?? []).map(a => ({ name: a.filename, url: a.url, type: a.content_type })),
				...(ref ? { replyTo: { ...(refId ? { id: String(refId) } : {}), author: ref.author?.bot ? NAME : (ref.author?.global_name ?? ref.author?.username ?? "?"), content: String(ref.content ?? "").slice(0, 300) } } : {}),
			});
		};
		let seq: number | null = null;
		let sessionId = "";
		let resumeUrl = "";
		let heartbeat: ReturnType<typeof setInterval> | undefined;
		const retry = reconnector(() => open());
		const open = () => {
			if (closing) return;
			const ws = new WebSocket(resumeUrl || process.env.DOTZ_DISCORD_GATEWAY || "wss://gateway.discord.gg/?v=10&encoding=json");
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
				else if (p.op === 0 && p.t === "MESSAGE_CREATE") handle(p.d);
				else if (p.op === 0 && p.t === "INTERACTION_CREATE") onInteraction(p.d);
				else if (p.op === 0 && p.t === "MESSAGE_UPDATE") {
					const edited = editedText(p.d);
					if (edited !== undefined) handle(p.d, edited);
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
			if (!lastSeen) return;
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
			await mapLimit(ids, CATCHUP_CONCURRENCY, async id => {
				const list = await rest("GET", `/channels/${id}/messages?after=${lastSeen}&limit=50`).catch(() => []);
				if (Array.isArray(list)) missed.push(...(list as DiscordMessage[]).filter(m => !m.author?.bot && String(m.author?.id) === owner && snowflakeMs(m.id) >= floor && !handled.has(m.id)));
			});
			missed.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
			if (missed.length) log(`discord: catching up ${missed.length} owner message(s) sent while offline`);
			for (const m of missed) handle({ ...m, guild_id: m.guild_id ?? (m.channel_id === channels.dm ? undefined : guild) });
		};
		const handle = (m: DiscordMessage, edited?: string) => {
			if (!intakeOpen) return;
			if (m.author?.bot || String(m.author?.id) !== owner) return;
			const into = threadForReply(m.message_reference?.message_id, m.channel_id, starterThreads());
			if (into) m = { ...m, channel_id: into, ack_channel_id: m.channel_id };
			const claim = claimOf(m.channel_id);
			if (claim && "raw" in claim) {
				if (edited === undefined) deliverIncoming(m, "alert", undefined, claim.raw);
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
				void classify(m.channel_id).then(c => {
					if (c && "work" in c) deliverIncoming(m, { work: m.channel_id, name: c.work, first }, edited);
					else if (c) deliverIncoming(m, { thread: m.channel_id, name: c.thread }, edited);
				});
				return;
			}
			const channel = fixed;
			if (!channel) return;
			if (channel === "dm" && channels.dm !== m.channel_id) {
				channels.dm = m.channel_id;
				save();
			}
			deliverIncoming(m, channel, edited);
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
