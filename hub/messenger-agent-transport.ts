import { parseJson as json } from "./json-update.ts";
import { type AgentConn, type AgentTransport, type Emoji, type Polled, type RawMsg, scrub, str } from "./messenger-agent-config.ts";

type SlackLike = { ts: string; text?: string; user?: string; username?: string; thread_ts?: string; attachments?: unknown[] };
const SDK: Record<string, Partial<Record<"bot" | "user", [string, string]>>> = {
	slack: { bot: ["agent-messenger/slackbot", "SlackBotClient"], user: ["agent-messenger/slack", "SlackClient"] },
	telegram: { bot: ["agent-messenger/telegrambot", "TelegramBotClient"] },
};
const CLI_NAMES = ["agent-slackbot", "agent-slack", "agent-telegrambot", "agent-telegram"];

function resolvable(spec: string): boolean {
	for (const from of [import.meta.dir, process.cwd()]) {
		try {
			Bun.resolveSync(spec, from);
			return true;
		} catch {}
	}
	return false;
}
const sdkSpec = (conn: AgentConn) => SDK[conn.platform]?.[conn.auth];
const cliPath = (name: string) => Bun.which(name, { PATH: process.env.PATH ?? "" }) ?? undefined;

let availMemo: { path: string; v: boolean } | undefined;
export const available = (): boolean => {
	const path = process.env.PATH ?? "";
	if (availMemo?.path !== path) availMemo = { path, v: Object.values(SDK).some(p => Object.values(p).some(s => s && resolvable(s[0]))) || CLI_NAMES.some(n => !!cliPath(n)) };
	return availMemo.v;
};

const tsNum = (s: string) => Number(s);
const list = (v: any, key: string): any[] => (Array.isArray(v) ? v : Array.isArray(v?.[key]) ? v[key] : []);

function slackQuoted(att: unknown[] | undefined): string | undefined {
	const t = (att ?? []).map(a => str((a as any)?.text) || str((a as any)?.fallback)).filter(Boolean).join("\n");
	return t || undefined;
}
const slackRaw = (m: SlackLike): RawMsg => ({
	id: m.ts,
	author: m.user ?? m.username ?? "",
	text: m.text ?? "",
	...(m.thread_ts && m.thread_ts !== m.ts ? { threadId: m.thread_ts } : {}),
	...(slackQuoted(m.attachments) ? { quoted: slackQuoted(m.attachments) } : {}),
});

async function slackPoll(conn: AgentConn, cursor: string | undefined, fetchChat: (chat: string, limit: number, oldest?: string) => Promise<SlackLike[]>) {
	const prev: Record<string, string> = (cursor && json(cursor)) || {};
	const next = { ...prev };
	const messages: Polled[] = [];
	for (const ch of conn.chats) {
		const last = prev[ch.id];
		const got = (await fetchChat(ch.id, last === undefined ? 1 : 20, last)).filter(m => m.ts).sort((a, b) => tsNum(a.ts) - tsNum(b.ts));
		if (last === undefined) {
			next[ch.id] = got.at(-1)?.ts ?? "0";
			continue;
		}
		for (const m of got) if (tsNum(m.ts) > tsNum(last)) messages.push({ ...slackRaw(m), chat: ch.id });
		if (got.length && tsNum(got.at(-1)!.ts) > tsNum(last)) next[ch.id] = got.at(-1)!.ts;
	}
	return { messages, cursor: JSON.stringify(next) };
}
const slackReplies = (got: SlackLike[], thread: string, after?: string): RawMsg[] =>
	got.filter(m => m.ts && m.ts !== thread && (after === undefined || tsNum(m.ts) > tsNum(after))).sort((a, b) => tsNum(a.ts) - tsNum(b.ts)).map(slackRaw);

function tgRaw(m: any): Polled {
	const own = str(m.text) || str(m.caption);
	const forwarded = !!(m.forward_origin || m.forward_date);
	const quoted = forwarded ? own : str(m.quote?.text);
	const topicId = m.is_topic_message && m.message_thread_id !== undefined ? String(m.message_thread_id) : undefined;
	const replyId = m.reply_to_message?.forum_topic_created ? undefined : m.reply_to_message?.message_id ? String(m.reply_to_message.message_id) : undefined;
	const threadId = topicId ?? replyId;
	return {
		chat: String(m.chat?.id),
		id: String(m.message_id),
		author: String(m.from?.id ?? ""),
		text: forwarded ? "" : own,
		...(threadId ? { threadId } : {}),
		...(quoted ? { quoted } : {}),
	};
}

const HOOK_TIMEOUT_MS = 10_000;
async function runPreSendHook(conn: AgentConn, chat: string, text: string, threadId?: string): Promise<void> {
	const hook = process.env.AGENT_MESSENGER_PRE_SEND_HOOK?.trim();
	if (!hook) return;
	const payload = JSON.stringify({ platform: conn.platform, connectionId: conn.id, chat, text, ...(threadId ? { threadId } : {}) });
	const p = Bun.spawn([hook], { stdin: Buffer.from(payload), stdout: "pipe", stderr: "pipe", env: process.env, timeout: HOOK_TIMEOUT_MS });
	const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
	if (code !== 0) throw new Error(`pre-send hook refused outbound message (exit ${code}): ${scrub(err.trim() || "blocked", conn)}`);
}
const tgChat = (chat: string): string | number => (/^-?\d+$/.test(chat) ? Number(chat) : chat);
const EMOJI: Record<string, Record<Emoji, string>> = { slack: { eyes: "eyes" }, telegram: { eyes: "\u{1F440}" } };
const emojiFor = (conn: AgentConn, e: Emoji) => EMOJI[conn.platform]?.[e] ?? e;

export function createSdkTransport(): AgentTransport {
	const clients = new Map<string, { key: string; p: Promise<any> }>();
	const client = (conn: AgentConn): Promise<any> => {
		const spec = sdkSpec(conn);
		if (!spec) return Promise.reject(new Error(`agent-messenger SDK has no ${conn.platform}/${conn.auth} client`));
		const key = `${conn.token}\0${conn.cookie ?? ""}`;
		const hit = clients.get(conn.id);
		if (hit?.key === key) return hit.p;
		const p = (async () => {
			const mod = await import(spec[0]);
			const c = new mod[spec[1]]();
			return await c.login(conn.auth === "user" && conn.cookie ? { token: conn.token, cookie: conn.cookie } : { token: conn.token });
		})();
		clients.set(conn.id, { key, p });
		p.catch(() => clients.get(conn.id)?.p === p && clients.delete(conn.id));
		return p;
	};
	const slackBot = (conn: AgentConn) => conn.platform === "slack" && conn.auth === "bot";
	return {
		async listChats(conn) {
			if (conn.platform !== "slack") return [];
			return ((await (await client(conn)).listChannels()) as { id: string; name: string }[]).map(c => ({ id: c.id, name: c.name }));
		},
		async createChat(conn, name) {
			const c = await client(conn);
			if (conn.platform !== "slack" || typeof c.createChannel !== "function") throw new Error(`${conn.platform} cannot create channels`);
			const made = await c.createChannel(name);
			return { id: String(made.id), name: String(made.name ?? name) };
		},
		async poll(conn, cursor) {
			const c = await client(conn);
			if (conn.platform === "slack") {
				return slackPoll(conn, cursor, (chat, limit, oldest) => (slackBot(conn) ? c.getConversationHistory(chat, { limit }) : c.getMessages(chat, oldest ? { limit, oldest } : { limit })));
			}
			const updates: any[] = await c.getUpdates(cursor === undefined ? { offset: -1, limit: 1, timeout: 0, allowed_updates: ["message"] } : { offset: Number(cursor), limit: 100, timeout: 0, allowed_updates: ["message"] });
			const top = updates.reduce((n, u) => Math.max(n, u.update_id), -1);
			const next = top >= 0 ? String(top + 1) : (cursor ?? "0");
			return { messages: cursor === undefined ? [] : updates.filter(u => u.message).map(u => tgRaw(u.message)), cursor: next };
		},
		async send(conn, chat, text, threadId) {
			await runPreSendHook(conn, chat, text, threadId);
			const c = await client(conn);
			if (conn.platform === "slack") return String((await (slackBot(conn) ? c.postMessage(chat, text, threadId ? { thread_ts: threadId } : undefined) : c.sendMessage(chat, text, threadId))).ts);
			return String((await c.sendMessage(tgChat(chat), text, threadId ? { reply_parameters: { message_id: Number(threadId) } } : undefined)).message_id);
		},
		async edit(conn, chat, id, text) {
			const c = await client(conn);
			if (conn.platform === "slack") await c.updateMessage(chat, id, text);
			else await c.editMessageText({ chat_id: tgChat(chat), message_id: Number(id) }, text);
		},
		async react(conn, chat, id, emoji) {
			const c = await client(conn);
			if (conn.platform === "slack") await c.addReaction(chat, id, emojiFor(conn, emoji));
			else await c.setMessageReaction(tgChat(chat), Number(id), [{ type: "emoji", emoji: emojiFor(conn, emoji) }]);
		},
		async threadReplies(conn, chat, threadId, afterId) {
			if (conn.platform !== "slack") return [];
			const r = await (await client(conn)).getThreadReplies(chat, threadId, { limit: 50 });
			return slackReplies(list(r, "messages"), threadId, afterId);
		},
	};
}

const CLI_TIMEOUT_MS = 20_000;

export function createCliTransport(): AgentTransport {
	async function run(conn: AgentConn, args: string[]): Promise<any> {
		const name = `agent-${conn.platform}${conn.auth === "bot" ? "bot" : ""}`;
		const bin = cliPath(name);
		if (!bin) throw new Error(`${name} not found on PATH`);
		const p = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: process.env, timeout: CLI_TIMEOUT_MS });
		const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
		const j = json(out);
		if (code !== 0 || j?.error) throw new Error(`${name} ${args.slice(0, 2).join(" ")} failed: ${scrub(j?.error ?? (err || out || `exit ${code}`), conn)}`);
		return j;
	}
	const isTg = (conn: AgentConn) => conn.platform === "telegram";
	return {
		async listChats(conn) {
			if (isTg(conn)) return [];
			return list(await run(conn, ["channel", "list"]), "channels").map(c => ({ id: String(c.id), name: String(c.name ?? c.id) }));
		},
		async poll(conn, cursor) {
			if (isTg(conn)) return { messages: [], cursor: cursor ?? "0" };
			return slackPoll(conn, cursor, async (chat, limit) => list(await run(conn, ["message", "list", "--limit", String(limit), "--", chat]), "messages"));
		},
		async send(conn, chat, text, threadId) {
			await runPreSendHook(conn, chat, text, threadId);
			const j = await run(conn, ["message", "send", ...(threadId ? [isTg(conn) ? "--reply-to" : "--thread", threadId] : []), "--", chat, text]);
			const id = j?.ts ?? j?.message?.ts ?? j?.message?.message_id ?? j?.message_id ?? j?.id;
			if (id === undefined) throw new Error("agent-messenger CLI returned no message id");
			return String(id);
		},
		async edit(conn, chat, id, text) {
			await run(conn, ["message", "edit", "--", chat, id, text]);
		},
		async react(conn, chat, id, emoji) {
			await run(conn, isTg(conn) ? ["reaction", "set", "--", chat, id, emojiFor(conn, emoji)] : ["reaction", "add", "--", chat, id, emojiFor(conn, emoji)]);
		},
		async threadReplies(conn, chat, threadId, afterId) {
			if (isTg(conn)) return [];
			return slackReplies(list(await run(conn, ["message", "replies", "--limit", "50", "--", chat, threadId]), "messages"), threadId, afterId);
		},
	};
}

export function createDefaultTransport(): AgentTransport {
	const sdk = createSdkTransport();
	const cli = createCliTransport();
	const pick = (conn: AgentConn) => {
		const spec = sdkSpec(conn);
		return spec && resolvable(spec[0]) ? sdk : cli;
	};
	return {
		listChats: conn => pick(conn).listChats(conn),
		poll: (conn, cursor) => pick(conn).poll(conn, cursor),
		send: (conn, chat, text, threadId) => pick(conn).send(conn, chat, text, threadId),
		edit: (conn, chat, id, text) => pick(conn).edit!(conn, chat, id, text),
		react: (conn, chat, id, emoji) => pick(conn).react(conn, chat, id, emoji),
		threadReplies: (conn, chat, threadId, afterId) => pick(conn).threadReplies!(conn, chat, threadId, afterId),
	};
}
