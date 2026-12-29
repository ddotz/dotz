import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { D_CLOSE, parseChoices } from "./choices.ts";
import { DATA_DIR, log, writeAtomic } from "./config.ts";
import { parseJson as json } from "./json-update.ts";
import { type Adapter, type AdapterStatus, cleanMessengerText, type DeliverResult, type DesiredRoom, type MessengerCtx, type OutMsg, type TestResult } from "./messenger.ts";
import {
	type AgentChat, type AgentConfig, type AgentConn, agentConfigPath, type AgentTransport, type ChatKind,
	type ChatStatus, connStatus, type Emoji, isFinal, loadAgentConfig, mark, type Polled, type RawMsg,
	saveAgentConfig, scrub, targetOf, threadsPath, USER_TOKEN_NOTE,
} from "./messenger-agent-config.ts";
import { applySettings, roomId, settingsView, TEST_TEXT } from "./messenger-agent-settings.ts";
import { available, createCliTransport, createDefaultTransport, createSdkTransport } from "./messenger-agent-transport.ts";
import { splitText } from "./messenger-jandi.ts";
import { channelName, sameRoom } from "./messenger-rooms.ts";
import { toneText } from "./tone.ts";

export {
	type AgentChat, type AgentConfig, type AgentConn, agentConfigPath, type AgentTransport, available,
	type ChatKind, type ChatStatus, connStatus, createCliTransport, createDefaultTransport, createSdkTransport,
	type Emoji, loadAgentConfig, type Polled, type RawMsg, saveAgentConfig, USER_TOKEN_NOTE,
};

const MAX_PART = 3500;
const POLL_MS = 5_000;
const IDLE_MS = 15_000;
const IDLE_AFTER_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60_000;
const HOT_THREAD_MS = 30 * 60_000;
const HOT_THREADS = 3;
const LEDGER_CAP = 200;
const STATUS_CAP = 200;
const SEEN_CAP = 500;
const ASK_HINT = "번호로 답해 주세요";

type Thread = { conn: string; chat: string; thread: string; target: string; replyTo: string; at: number };
type Loop = { id: string; cursor?: string; timer?: ReturnType<typeof setTimeout>; busy: boolean; stopped: boolean; fails: number; active: number; seen: Map<string, true> };

export type AgentAdapter = Adapter & { pollNow(): Promise<void> };

async function syncAgentRooms(dataDir: string, t: AgentTransport, hasCustomTransport: boolean, desired: DesiredRoom[]): Promise<boolean> {
	const cfg = loadAgentConfig(dataDir);
	if (!cfg.enabled || (!hasCustomTransport && !available())) return false;
	const live = new Set(desired.filter(d => d.project).map(d => d.project));
	let changed = false;
	const connections: AgentConn[] = [];
	for (const conn of cfg.connections) {
		let chats = conn.chats.filter(c => !(c.kind === "project" && c.project && !live.has(c.project)));
		if (chats.length !== conn.chats.length) changed = true;
		if (conn.token) {
			let known: { id: string; name: string }[] | undefined;
			for (const d of desired) {
				if (chats.some(c => sameRoom(c, d))) continue;
				const name = channelName(d);
				try {
					known ??= await t.listChats(conn);
					let hit = known.find(c => c.name === name);
					if (!hit && t.createChat) {
						hit = await t.createChat(conn, name);
						known.push(hit);
					}
					if (!hit || chats.some(c => c.id === hit!.id)) continue;
					chats = [...chats, { id: hit.id, name: d.name, kind: d.kind, ...(d.project ? { project: d.project } : {}) }];
					changed = true;
				} catch (e) {
					log(`agent ${conn.id}: room ${name} not mapped: ${scrub(e, conn)}`);
				}
			}
		}
		connections.push({ ...conn, chats });
	}
	if (!changed) return false;
	saveAgentConfig({ ...cfg, connections }, dataDir);
	return true;
}

async function testAgentConns(dataDir: string, t: AgentTransport): Promise<TestResult> {
	const results = await Promise.all(
		loadAgentConfig(dataDir).connections.flatMap(conn =>
			conn.chats.map(async chat => {
				const head = { id: roomId(conn.id, chat.id), name: chat.name };
				try {
					await t.send(conn, chat.id, TEST_TEXT);
					mark(conn.id, chat.id, { last_out: Date.now() });
					return { ...head, ok: true };
				} catch (e) {
					const error = scrub(e, conn);
					mark(conn.id, chat.id, { last_error: error });
					return { ...head, ok: false, error };
				}
			}),
		),
	);
	return { results };
}

export function createAgentAdapter(dataDir: string = DATA_DIR, opts: { transport?: AgentTransport } = {}): AgentAdapter {
	let ctx: MessengerCtx | undefined;
	let transport: AgentTransport | undefined = opts.transport;
	const tr = () => (transport ??= createDefaultTransport());
	const loops = new Map<string, Loop>();

	let ledger: Map<string, Thread> | undefined;
	const ledgerKey = (conn: string, chat: string, target: string, replyTo: string) => `${conn}|${chat}|${target}|${replyTo}`;
	const threads = (): Map<string, Thread> => {
		if (!ledger) {
			ledger = new Map();
			try {
				for (const t of json(readFileSync(threadsPath(dataDir), "utf8")) ?? []) if (t?.conn && t.chat && t.thread && t.target && t.replyTo) ledger.set(ledgerKey(t.conn, t.chat, t.target, t.replyTo), { ...t, at: Number(t.at) || 0 });
			} catch {}
		}
		return ledger;
	};
	const saveThreads = () => {
		mkdirSync(join(dataDir, "messengers"), { recursive: true });
		writeAtomic(threadsPath(dataDir), `${JSON.stringify([...threads().values()])}\n`, 0o600);
	};
	const touch = (key: string, t: Thread) => {
		const l = threads();
		l.delete(key);
		l.set(key, { ...t, at: Date.now() });
	};
	const threadSeen = new Map<string, string>();
	const statusMsgs = new Map<string, string>();
	const remember = <V>(m: Map<string, V>, k: string, v: V, cap: number) => {
		m.delete(k);
		m.set(k, v);
		if (m.size > cap) m.delete(m.keys().next().value as string);
	};

	const a: AgentAdapter = {
		id: "agent",
		label: "Slack / Telegram (agent-messenger)",
		canEdit: true,
		canButtons: false,
		status: { state: "off" } as AdapterStatus,
		enabled: () => {
			const c = loadAgentConfig(dataDir);
			return c.enabled && c.connections.some(x => x.chats.length > 0) && (opts.transport ? true : available());
		},
		start(c) {
			ctx = c;
			if (!a.enabled()) {
				a.status = { state: "off" };
				return;
			}
			a.canEdit = !!tr().edit;
			for (const conn of loadAgentConfig(dataDir).connections) startLoop(conn);
			a.status = { state: "ok" };
		},
		stop() {
			for (const st of loops.values()) {
				st.stopped = true;
				if (st.timer) clearTimeout(st.timer);
			}
			loops.clear();
			a.status = { state: "off" };
		},
		deliver: msg => deliver(msg),
		hidden: () => !opts.transport && !available(),
		settings: () => settingsView(loadAgentConfig(dataDir)),
		saveSettings: body => {
			applySettings(dataDir, body);
			reconcile();
			return settingsView(loadAgentConfig(dataDir));
		},
		test: () => testAgentConns(dataDir, tr()),
		syncRooms: async d => {
			if (await syncAgentRooms(dataDir, tr(), !!opts.transport, d)) reconcile();
		},
		pollNow: async () => {
			for (const st of [...loops.values()]) await tick(st);
		},
	};

	function startLoop(conn: AgentConn) {
		if (!conn.chats.length || loops.has(conn.id)) return;
		const st: Loop = { id: conn.id, busy: false, stopped: false, fails: 0, active: Date.now(), seen: new Map() };
		loops.set(conn.id, st);
		schedule(st, 0);
	}

	function reconcile() {
		if (!ctx || !a.enabled()) return;
		const conns = loadAgentConfig(dataDir).connections;
		for (const [id, st] of [...loops]) {
			if (conns.some(c => c.id === id && c.chats.length)) continue;
			st.stopped = true;
			if (st.timer) clearTimeout(st.timer);
			loops.delete(id);
		}
		for (const conn of conns) startLoop(conn);
	}

	function schedule(st: Loop, ms: number) {
		if (st.stopped) return;
		st.timer = setTimeout(async () => {
			st.timer = undefined;
			await tick(st);
			schedule(st, delayFor(st));
		}, ms);
	}
	function delayFor(st: Loop): number {
		if (st.fails) return Math.min(MAX_BACKOFF_MS, POLL_MS * 2 ** st.fails);
		return Date.now() - st.active > IDLE_AFTER_MS ? IDLE_MS : POLL_MS;
	}

	async function tick(st: Loop): Promise<void> {
		if (st.busy || st.stopped) return;
		st.busy = true;
		const cfg = loadAgentConfig(dataDir);
		const conn = cfg.connections.find(c => c.id === st.id);
		if (!cfg.enabled || !conn) {
			st.stopped = true;
			st.busy = false;
			return;
		}
		try {
			await pollConn(st, conn);
			st.fails = 0;
		} catch (e) {
			st.fails++;
			const err = scrub(e, conn);
			for (const ch of conn.chats) mark(conn.id, ch.id, { last_error: err });
			if (st.fails === 1 || st.fails % 10 === 0) ctx?.log(`agent messenger ${conn.id} poll failed (${st.fails}): ${err}`);
		} finally {
			st.busy = false;
		}
	}

	async function pollConn(st: Loop, conn: AgentConn): Promise<void> {
		const t = tr();
		const r = await t.poll(conn, st.cursor);
		st.cursor = r.cursor;
		for (const m of r.messages) await handle(st, conn, m);
		if (!t.threadReplies) return;
		const hot = [...threads().entries()].filter(([, x]) => x.conn === conn.id && Date.now() - x.at < HOT_THREAD_MS).slice(-HOT_THREADS);
		for (const [, th] of hot) {
			const sk = `${conn.id}|${th.chat}|${th.thread}`;
			const after = threadSeen.get(sk);
			const replies = await t.threadReplies(conn, th.chat, th.thread, after);
			if (replies.length) remember(threadSeen, sk, replies.at(-1)!.id, LEDGER_CAP * 2);
			else if (after === undefined) remember(threadSeen, sk, th.thread, LEDGER_CAP * 2);
			if (after === undefined) continue;
			for (const m of replies) await handle(st, conn, { ...m, chat: th.chat });
		}
	}

	async function handle(st: Loop, conn: AgentConn, m: Polled): Promise<void> {
		const chat = conn.chats.find(c => c.id === m.chat);
		const target = chat && targetOf(chat);
		if (!chat || !target || !conn.allow.includes(m.author)) return;
		const seenKey = `${m.chat}|${m.id}`;
		if (st.seen.has(seenKey)) return;
		remember(st.seen, seenKey, true, SEEN_CAP);
		const text = m.text.trim();
		if (!text) return;
		st.active = Date.now();
		mark(conn.id, chat.id, { last_in: Date.now() });
		try {
			await tr().react(conn, chat.id, m.id, "eyes");
		} catch (e) {
			mark(conn.id, chat.id, { last_error: scrub(e, conn) });
		}
		const th = m.threadId ? [...threads().entries()].find(([, x]) => x.conn === conn.id && x.chat === chat.id && x.thread === m.threadId) : undefined;
		if (th) touch(th[0], th[1]);
		ctx?.receive({ adapter: "agent", target, text, author: m.author, ...(th ? { replyTo: th[1].replyTo } : {}), messageId: m.id, ...(m.quoted ? { quoted: m.quoted } : {}) });
	}

	async function deliver(msg: OutMsg): Promise<DeliverResult> {
		const t = tr();
		const final = isFinal(msg);
		if (msg.updateKey && !final && !t.edit) return { delivered: false, reason: "edit" };
		const cleaned = cleanMessengerText(msg.text);
		const body = cleaned ? toneText(cleaned) : "";
		if (!body && !msg.options?.length) return { delivered: false, reason: "internal" };
		const all = loadAgentConfig(dataDir).connections.flatMap(conn => conn.chats.map(chat => ({ conn, chat })));
		let dests = all.filter(({ chat }) => chat.kind === msg.kind && (msg.kind !== "project" || chat.project === msg.target));
		if (!dests.length && msg.kind === "project") dests = all.filter(({ chat }) => chat.kind === "main");
		if (!dests.length) return { delivered: false, reason: "no chat" };
		const ids: string[] = [];
		let failed: unknown;
		for (const { conn, chat } of dests) {
			try {
				ids.push(...(await sendTo(t, conn, chat, msg, body, final)));
			} catch (e) {
				failed = new Error(`${conn.id}:${chat.id}: ${scrub(e, conn)}`);
				mark(conn.id, chat.id, { last_error: scrub(e, conn) });
			}
		}
		if (!ids.length) throw failed;
		return { delivered: true, ids };
	}

	async function sendTo(t: AgentTransport, conn: AgentConn, chat: AgentChat, msg: OutMsg, base: string, final: boolean): Promise<string[]> {
		let text = base;
		if (msg.options?.length) {
			if (parseChoices(text).options.length !== msg.options.length) text += `\n\n${msg.options.map(o => `${o.n}) ${o.label}`).join("\n")}`;
			if (!text.split("\n").some(l => D_CLOSE.test(l))) text += `\n\n${ASK_HINT}`;
		}
		const parts = splitText(text, MAX_PART);
		const key = msg.replyTo ? ledgerKey(conn.id, chat.id, msg.target, msg.replyTo) : undefined;
		const known = key ? threads().get(key) : undefined;
		let thread = known?.thread;
		if (known && key) touch(key, known);
		const out = (id: string) => {
			mark(conn.id, chat.id, { last_out: Date.now() });
			return id;
		};

		const sk = msg.updateKey ? `${conn.id}|${chat.id}|${msg.updateKey}` : undefined;
		if (sk && !final) {
			const prev = statusMsgs.get(sk);
			if (prev) {
				try {
					await t.edit!(conn, chat.id, prev, parts[0]!);
					return [out(prev)];
				} catch {
					statusMsgs.delete(sk);
				}
			}
		} else if (sk) statusMsgs.delete(sk);

		const ids: string[] = [];
		for (const [i, part] of parts.entries()) {
			const id = out(await t.send(conn, chat.id, part, thread));
			ids.push(id);
			if (i === 0 && !thread) {
				thread = id;
				if (key) {
					touch(key, { conn: conn.id, chat: chat.id, thread: id, target: msg.target, replyTo: msg.replyTo!, at: 0 });
					while (threads().size > LEDGER_CAP) threads().delete(threads().keys().next().value as string);
					remember(threadSeen, `${conn.id}|${chat.id}|${id}`, id, LEDGER_CAP * 2);
					saveThreads();
				}
			}
		}
		if (sk && !final) remember(statusMsgs, sk, ids[0]!, STATUS_CAP);
		return ids;
	}

	return a;
}

export const agentAdapter = createAgentAdapter();
