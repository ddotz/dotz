import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, writeAtomic } from "./config.ts";
import type { OutMsg } from "./messenger.ts";

export type ChatKind = "main" | "project" | "alert" | "worklog";
export type AgentChat = { id: string; name: string; kind: ChatKind; project?: string };
export type AgentConn = { id: string; platform: string; auth: "bot" | "user"; token: string; cookie?: string; allow: string[]; chats: AgentChat[] };
export type AgentConfig = { enabled: boolean; connections: AgentConn[] };
export type ChatStatus = { last_in?: number; last_out?: number; last_error?: string };

export type RawMsg = { id: string; author: string; text: string; threadId?: string; quoted?: string };
export type Polled = RawMsg & { chat: string };
export type Emoji = "eyes";

export interface AgentTransport {
	listChats(conn: AgentConn): Promise<{ id: string; name: string }[]>;
	createChat?(conn: AgentConn, name: string): Promise<{ id: string; name: string }>;
	poll(conn: AgentConn, cursor?: string): Promise<{ messages: Polled[]; cursor: string }>;
	send(conn: AgentConn, chat: string, text: string, threadId?: string): Promise<string>;
	edit?(conn: AgentConn, chat: string, id: string, text: string): Promise<void>;
	react(conn: AgentConn, chat: string, id: string, emoji: Emoji): Promise<void>;
	threadReplies?(conn: AgentConn, chat: string, threadId: string, afterId?: string): Promise<RawMsg[]>;
	unread?(conn: AgentConn, chat: string): Promise<number>;
}

export const USER_TOKEN_NOTE =
	"사용자 토큰은 관리자 본인 계정으로 메시지를 보냅니다. 유료 멤버 자리를 쓰고, 그 멤버가 볼 수 있는 대화를 모두 봅니다. 봇 토큰은 자리를 쓰지 않고, 초대된 채널만 볼 수 있습니다.";

export const KINDS: readonly string[] = ["main", "project", "alert", "worklog"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const PLATFORM = /^[a-z]{2,20}$/;

export const agentConfigPath = (dataDir: string = DATA_DIR) => join(dataDir, "messengers", "agent.json");
export const threadsPath = (dataDir: string) => join(dataDir, "messengers", "agent-threads.json");

export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map(x => x.trim()) : []);
export const str = (v: unknown) => (typeof v === "string" ? v : "");

function normalize(raw: unknown): AgentConfig {
	const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
	const connections: AgentConn[] = [];
	const seen = new Set<string>();
	for (const c of Array.isArray(o.connections) ? o.connections : []) {
		if (!c || typeof c.id !== "string" || !ID.test(c.id) || seen.has(c.id) || !PLATFORM.test(str(c.platform))) continue;
		seen.add(c.id);
		const chats: AgentChat[] = [];
		const chatSeen = new Set<string>();
		for (const ch of Array.isArray(c.chats) ? c.chats : []) {
			const id = str(ch?.id).trim();
			if (!id || id.length > 128 || chatSeen.has(id) || !KINDS.includes(ch.kind)) continue;
			chatSeen.add(id);
			chats.push({ id, name: str(ch.name) || id, kind: ch.kind, ...(typeof ch.project === "string" && ch.project ? { project: ch.project } : {}) });
		}
		connections.push({
			id: c.id,
			platform: c.platform,
			auth: c.auth === "user" ? "user" : "bot",
			token: str(c.token),
			...(str(c.cookie) ? { cookie: str(c.cookie) } : {}),
			allow: strings(c.allow),
			chats,
		});
	}
	return { enabled: o.enabled === true, connections };
}

const cache = new Map<string, { stamp: string; v: AgentConfig }>();

export function loadAgentConfig(dataDir: string = DATA_DIR): AgentConfig {
	const file = agentConfigPath(dataDir);
	let stamp: string;
	try {
		const st = statSync(file);
		stamp = `${st.mtimeMs}:${st.size}`;
	} catch {
		return normalize(undefined);
	}
	const hit = cache.get(file);
	if (hit?.stamp === stamp) return hit.v;
	let v: AgentConfig;
	try {
		v = normalize(JSON.parse(readFileSync(file, "utf8")));
	} catch {
		v = normalize(undefined);
	}
	cache.set(file, { stamp, v });
	return v;
}

export function saveAgentConfig(cfg: AgentConfig, dataDir: string = DATA_DIR): AgentConfig {
	const next = normalize(cfg);
	mkdirSync(join(dataDir, "messengers"), { recursive: true });
	writeAtomic(agentConfigPath(dataDir), `${JSON.stringify(next, null, 2)}\n`, 0o600);
	return next;
}

const status_ = new Map<string, ChatStatus>();

export const connStatus = (): Record<string, ChatStatus> => Object.fromEntries([...status_].map(([k, v]) => [k, { ...v }]));
export const mark = (conn: string, chat: string, patch: ChatStatus) => void status_.set(`${conn}:${chat}`, { ...status_.get(`${conn}:${chat}`), ...patch });

export function scrub(e: unknown, conn: AgentConn): string {
	let s = String((e as Error)?.message ?? e);
	for (const secret of [conn.token, conn.cookie]) if (secret) s = s.split(secret).join("***");
	return s.replace(/\s+/g, " ").slice(0, 200);
}

export const targetOf = (c: AgentChat): string | undefined => (c.kind === "main" ? "main" : c.kind === "project" ? c.project : c.kind);
export const isFinal = (m: OutMsg) => !!m.options?.length || /^\s*\[(ask|done|fail)\]/m.test(m.text);
