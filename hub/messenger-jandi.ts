import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { basename, join } from "node:path";
import { D_CLOSE, parseChoices } from "./choices.ts";
import { DATA_DIR, log, NAME, writeAtomic } from "./config.ts";
import { resolveResultFile } from "./discord-files.ts";
import { splitFenced } from "./discord-format.ts";
import { UPLOAD_MAX_BYTES } from "./files.ts";
import { dropForLine, forLines } from "./forline.ts";
import { msg } from "./i18n.ts";
import { ASK_HINT } from "./jandi-peer-lines.ts";
import { createPeerChats, messageBody, peerReplyPush } from "./jandi-peers.ts";
import { checkStatusRoomOf, createSelfChat, MAX_FILES, normalizeSelfChat, type SelfChat, type SelfChatConfig, selfChatReady } from "./jandi-selfchat.ts";
import { createSessionMark } from "./jandi-session.ts";
import { dropIdNote } from "./notice.ts";
import { isHistoryText } from "./relay-history.ts";
import { type Act, isActText, parseActLine } from "./relay-live.ts";
import { actFileStore } from "./relay-live-send.ts";
import { isProjectText, isRelayAsk, parseProjectAsk, type ProjectAsk } from "./relay-project.ts";
import { isListText, parseWatch, type Watch } from "./relay-list.ts";
import { isSettingsText, parseSettingsLine, type SettingsAsk } from "./relay-settings.ts";
import { chatTag, splitChatTag, withChatTag } from "./relay-snapshot.ts";
import { createSnapshotSender, snapshotFileStore } from "./relay-snapshot-send.ts";
import { type Adapter, type AdapterStatus, type DeliverResult, type DesiredRoom, type MessengerCtx, type OutMsg, type Settings, type SettingsField, type SettingsPut, SettingsError, type TestResult } from "./messenger.ts";
import type { MessageSpec } from "./message-spec.ts";
import { specOf } from "./message-spec-of.ts";
import { sameRoom } from "./messenger-rooms.ts";
import { postClass } from "./notify-route.ts";
import { replaceFileLinks } from "./spec-inline.ts";
import { renderJandi } from "./spec-jandi.ts";
import { parkedTone, parseTone, plainChoice, stripHandoff, TONE_EMOJI } from "./tone.ts";

// JANDI (on-prem, LAN) as a built-in messenger. Inbound: a JANDI Team Outgoing Webhook POSTs to /jandi/<room id> on our own listener
// (no Tailscale needed). Outbound: each room has a JANDI Incoming Webhook URL. JANDI cannot edit a posted message, so progress edits are skipped.

export type RoomKind = "main" | "project" | "alert" | "worklog";
export type JandiRoom = { id: string; name: string; kind: RoomKind; project?: string; outgoing_token: string; incoming_url: string };
/** `incoming_url` is the one webhook every room without its own posts to (JANDI cannot make webhooks by API, so one pasted URL is the fallback). */
export type JandiConfig = { enabled: boolean; listen: { host: string; port: number }; allow_emails: string[]; allow_names?: string[]; incoming_url?: string; rooms: JandiRoom[]; self_chat?: SelfChatConfig };
export type RoomStatus = { last_in?: number; last_out?: number; last_error?: string };

const KINDS: readonly string[] = ["main", "project", "alert", "worklog"];
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PART = 4000;
const RECEIPT = { body: "받았어요", connectColor: "#FAC11B" };
const FILES_IN_WEB = "첨부 파일은 웹에서 볼 수 있어요";
// Text the gateway wrote for a model or a session, never for the owner.
const GATEWAY_LINE = /^\s*\[(?:dotz(?: [^\]\n]*)?|gateway [^\]\n]*|orchestrator-guard|keepalive|handover|system)\]/i;
const NO_REPLY = /^(?:-|ok)$/i;

export const jandiConfigPath = (dataDir: string = DATA_DIR) => join(dataDir, "messengers", "jandi.json");

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map(x => x.trim()) : []);

function normalize(raw: unknown): JandiConfig {
	const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
	const port = Number(o.listen?.port);
	const rooms: JandiRoom[] = [];
	const seen = new Set<string>();
	for (const r of Array.isArray(o.rooms) ? o.rooms : []) {
		if (!r || typeof r.id !== "string" || !ROOM_ID.test(r.id) || seen.has(r.id) || !KINDS.includes(r.kind)) continue;
		seen.add(r.id);
		rooms.push({
			id: r.id,
			name: typeof r.name === "string" ? r.name : r.id,
			kind: r.kind,
			...(typeof r.project === "string" && r.project ? { project: r.project } : {}),
			outgoing_token: typeof r.outgoing_token === "string" ? r.outgoing_token : "",
			incoming_url: typeof r.incoming_url === "string" ? r.incoming_url : "",
		});
	}
	const names = strings(o.allow_names);
	const selfChat = normalizeSelfChat(o.self_chat);
	return {
		enabled: o.enabled === true,
		listen: { host: typeof o.listen?.host === "string" && o.listen.host ? o.listen.host : "0.0.0.0", port: Number.isInteger(port) && port >= 0 && port < 65536 ? port : 0 },
		allow_emails: strings(o.allow_emails).map(s => s.toLowerCase()),
		...(names.length ? { allow_names: names } : {}),
		...(typeof o.incoming_url === "string" && o.incoming_url.trim() ? { incoming_url: o.incoming_url.trim() } : {}),
		rooms,
		...(selfChat ? { self_chat: selfChat } : {}),
	};
}

const cache = new Map<string, { stamp: string; v: JandiConfig }>();
/** The config, re-read only when the file's mtime/size changes; a missing or broken file is a disabled config. */
export function loadJandiConfig(dataDir: string = DATA_DIR): JandiConfig {
	const file = jandiConfigPath(dataDir);
	let stamp: string;
	try {
		const st = statSync(file);
		stamp = `${st.mtimeMs}:${st.size}`;
	} catch {
		return normalize(undefined);
	}
	const hit = cache.get(file);
	if (hit?.stamp === stamp) return hit.v;
	let v: JandiConfig;
	try {
		v = normalize(JSON.parse(readFileSync(file, "utf8")));
	} catch {
		v = normalize(undefined);
	}
	cache.set(file, { stamp, v });
	return v;
}

/** Writes the config (tokens and webhook URLs are secrets) with mode 0600. */
export function saveJandiConfig(cfg: JandiConfig, dataDir: string = DATA_DIR): JandiConfig {
	const next = normalize(cfg);
	mkdirSync(join(dataDir, "messengers"), { recursive: true });
	writeAtomic(jandiConfigPath(dataDir), `${JSON.stringify(next, null, 2)}\n`, 0o600);
	return next;
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const sameToken = (given: unknown, want: string) => typeof given === "string" && want !== "" && timingSafeEqual(digest(given), digest(want));

const roomStatus_ = new Map<string, RoomStatus>();
/** Per-room last_in / last_out / last_error (epoch ms, in memory) for the settings screen. */
export const roomStatus = (): Record<string, RoomStatus> => Object.fromEntries([...roomStatus_].map(([k, v]) => [k, { ...v }]));
const mark = (id: string, patch: RoomStatus) => void roomStatus_.set(id, { ...roomStatus_.get(id), ...patch });

const targetOf = (r: JandiRoom): string | undefined => (r.kind === "main" ? "main" : r.kind === "project" ? r.project : r.kind);

// Progress edits (update_key) cannot be edited in place on JANDI; only a lane's final [ask]/[done]/[fail] line or a decision with options goes through.
const isFinal = (m: OutMsg) => !!m.options?.length || /^\s*\[(ask|done|fail)\]/m.test(m.text);

/** What JANDI shows for a post, undefined when nothing of it is for the owner. Only the answer leaves, like Discord's plain text: the status marker becomes its emoji, and JANDI has no subtext line, so a `-# ` line stays as plain text (a recipient warning lives there). Options stay in the text, each once. */
function jandiText(msg: OutMsg, spec: (body: string) => MessageSpec | null = specOf): string | undefined {
	const raw = stripHandoff(msg.text);
	if (msg.gatewayNote || GATEWAY_LINE.test(raw)) return undefined;
	let fence = false;
	const lines: string[] = [], unmarked: string[] = [];
	for (const line of raw.split("\n")) {
		const isFence = /^\s*```/.test(line);
		if (isFence) fence = !fence;
		else if (!fence && GATEWAY_LINE.test(line)) continue;
		const clean = fence || isFence ? line : replaceFileLinks(dropIdNote(line));
		unmarked.push(clean);
		lines.push(fence || isFence ? clean : clean.replace(/^-# /, ""));
	}
	const kept = lines.join("\n");
	const shown = dropForLine(kept);
	if (shown === kept && forLines(kept)) return undefined;
	const { tone, text } = parseTone(shown);
	if (parkedTone(tone) && !msg.options?.length) return undefined;
	const shaped = spec(parseTone(dropForLine(unmarked.join("\n"))).text.trim());
	let body = shaped ? renderJandi(shaped).trim() : plainChoice(text).trim();
	if (!body) return msg.files?.length ? FILES_IN_WEB : tone === "fail" ? TONE_EMOJI.fail : undefined;
	if (NO_REPLY.test(body)) return undefined;
	if (msg.options?.length && parseChoices(body).options.length !== msg.options.length) body += `\n\n${msg.options.map(o => `${o.n}) ${o.label}`).join("\n")}`;
	return tone ? `${TONE_EMOJI[tone]} ${body}` : body;
}

export function splitText(text: string, max = MAX_PART): string[] {
	return splitFenced(text, max, Math.floor(max / 2));
}

const errText = (e: unknown) => String((e as { code?: unknown })?.code ?? (e as Error)?.name ?? "error");

/** This computer's first non-internal IPv4 address: what JANDI's server must call. */
export function lanIp(): string {
	for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) if (i.family === "IPv4" && !i.internal) return i.address;
	return "127.0.0.1";
}

const HELP = [
	"방은 dotz가 웹 앱의 대화(메인, 프로젝트, 알림, 작업내역)대로 알아서 만들고 맞춰 둬요",
	"JANDI 커넥트에서 '수신 웹훅(Incoming Webhook)'을 만들어 그 URL을 '기본 수신 웹훅 URL'에 붙여 넣으면 모든 방의 메시지가 그 방으로 가요",
	"허용 목록에 말을 걸 수 있는 사람의 이메일이나 이름을 넣어요. 목록에 없는 사람의 말은 무시해요",
];
const WEBHOOK_HINT = "남은 일: JANDI는 웹훅을 API로 만들 수 없어서, 수신 웹훅 URL 하나를 '기본 수신 웹훅 URL'에 한 번 붙여 넣어요";
const STATUS_ROOM = "상태 방 번호";
const STATUS_ROOM_HINT = "나만 들어 있는 잔디 비공개 토픽의 번호예요. 웹에서 그 토픽을 열면 주소 끝에 있는 숫자예요. 비워 두면 나와의 대화에 올려요";
const LISTEN_HINT = "바꾸면 JANDI 연결이 다시 시작돼요. 0.0.0.0은 같은 네트워크의 다른 기기도 접근할 수 있어요";
const roomErr = (id: string, msg: string) => new SettingsError(`${id}: ${msg}`);
const newRoomId = (taken: Set<string>): string => {
	for (;;) {
		const id = `r${randomBytes(4).toString("hex")}`;
		if (!taken.has(id)) return id;
	}
};
const isHttpUrl = (s: string) => /^https?:\/\/\S+$/i.test(s);

/** The settings section of the computers reached through the self chat: only while it runs, so an install without it sees nothing new. */
function relaySettings(sc: SelfChatConfig | undefined): Pick<Settings, "relays"> {
	if (!selfChatReady(sc)) return {};
	const t = msg().relay;
	const field = (key: string, label: string, hint: string) => ({ key, label, type: "text" as const, hint });
	return {
		relays: {
			label: t.label,
			hint: t.hint,
			notify: t.notify,
			add: t.add,
			fields: [field("name", t.name, t.nameHint), field("keyword", t.keyword, t.keywordHint), field("reply_prefix", t.prefix, t.prefixHint)],
			items: (sc.peers ?? []).map(p => ({ name: p.name, keyword: p.keyword, reply_prefix: p.reply_prefix, notify: p.notify !== false })),
			share: { label: t.share, hint: t.shareHint, on: sc.share_status === true },
		},
	};
}
/** The self chat with the status sharing switched `on` or off (unchanged when `on` is not given); it needs the login-based connection. */
function withShare(sc: SelfChatConfig | undefined, on: unknown): SelfChatConfig | undefined {
	if (on === undefined) return sc;
	if (typeof on !== "boolean") throw new SettingsError("상태 공유 설정은 참 또는 거짓이어야 해요");
	if (!selfChatReady(sc)) throw new SettingsError("상태 공유를 쓰려면 먼저 JANDI 로그인 연결이 필요해요");
	return normalizeSelfChat({ ...sc, share_status: on })!;
}
/** The listener fields of the settings screen, and the status room (`status_room_id`) once the self chat runs. */
function listenerFields(cfg: JandiConfig): SettingsField[] {
	const sc = cfg.self_chat;
	return [
		{ key: "host", label: "받는 주소", type: "text", value: cfg.listen.host, hint: LISTEN_HINT },
		{ key: "port", label: "받는 포트", type: "number", value: cfg.listen.port, hint: "0이면 빈 포트를 골라요" },
		{ key: "incoming_url", label: "기본 수신 웹훅 URL", type: "secret", set: !!cfg.incoming_url, hint: "방마다 따로 정하지 않은 방의 메시지가 모두 이 JANDI 방으로 가요" },
		...(selfChatReady(sc) ? [{ key: "status_room_id", label: STATUS_ROOM, type: "number" as const, ...(sc.status_room_id ? { value: sc.status_room_id } : {}), hint: STATUS_ROOM_HINT }] : []),
	];
}
/** The self chat with `value` as its status room (unchanged when not given); 0 or "" clears it, so the summary goes to the self chat again. */
function withStatusRoom(sc: SelfChatConfig | undefined, value: unknown): SelfChatConfig | undefined {
	if (value === undefined) return sc;
	const room = typeof value === "string" ? (value.trim() === "" ? 0 : Number(value)) : value;
	if (typeof room !== "number" || !Number.isInteger(room) || room < 0) throw new SettingsError("상태 방 번호는 0 이상의 정수여야 해요 (0이나 빈 값은 해제)");
	if (!selfChatReady(sc)) throw new SettingsError("상태 방 번호를 설정하려면 먼저 JANDI 로그인 연결이 필요해요");
	const { status_room_id: _old, ...rest } = sc;
	return normalizeSelfChat(room ? { ...rest, status_room_id: room } : rest)!;
}
/** The self chat with `list` as its peers. A list the config would cut down is refused whole: the owner sees why, and nothing changes. */
function withRelays(sc: SelfChatConfig | undefined, list: unknown): SelfChatConfig {
	if (!sc || !Array.isArray(list)) throw new SettingsError(msg().relay.invalid);
	const { peers: _old, ...rest } = sc;
	const next = normalizeSelfChat({ ...rest, peers: list })!;
	if ((next.peers?.length ?? 0) !== list.length) throw new SettingsError(msg().relay.invalid);
	return next;
}

/** One short post to every room's incoming URL; the result never carries the URL itself. */
async function testRooms(dataDir: string, selfChat: SelfChat | undefined): Promise<TestResult> {
	const rooms = loadJandiConfig(dataDir).rooms;
	const results = await Promise.all(
		rooms.map(async room => {
			const head = { id: room.id, name: room.name };
			const url = room.incoming_url || loadJandiConfig(dataDir).incoming_url;
			if (!url && selfChat) {
				try {
					await selfChat.checkRoom();
					return { ...head, ok: true };
				} catch (e) {
					return { ...head, ok: false, error: errText(e) };
				}
			}
			if (!url) return { ...head, ok: false, error: "수신 웹훅 URL이 없어요" };
			try {
				const res = await fetch(url, {
					method: "POST",
					headers: { Accept: "application/vnd.tosslab.jandi-v2+json", "Content-Type": "application/json" },
					body: JSON.stringify({ body: "dotz 연결 테스트예요" }),
					signal: AbortSignal.timeout(10_000),
				});
				void res.body?.cancel();
				if (!res.ok) {
					mark(room.id, { last_error: `HTTP ${res.status}` });
					return { ...head, ok: false, status: res.status, error: `HTTP ${res.status}` };
				}
				mark(room.id, { last_out: Date.now() });
				return { ...head, ok: true, status: res.status };
			} catch (e) {
				mark(room.id, { last_error: errText(e) });
				return { ...head, ok: false, error: errText(e) };
			}
		}),
	);
	return { results };
}

/** The settings row for the login-based connection: connected, lost (the login ended) or never connected. */
function selfChatBlock(dataDir: string, sc: SelfChatConfig | undefined): Pick<Settings, "self_chat"> {
	const t = msg().connect.expiry;
	if (!selfChatReady(sc)) return { self_chat: { state: "off", label: t.off.label, hint: t.off.hint, connect: t.connect } };
	const lost = createSessionMark(dataDir).state() === "lost";
	return { self_chat: { state: lost ? "lost" : "ok", label: lost ? t.lost.label : t.ok.label, hint: lost ? t.lost.hint : t.ok.hint, connect: t.reconnect } };
}

const laneReachesOwner = (msg: OutMsg): boolean => {
	const cls = postClass(msg.target, msg.text);
	return cls === "result" || cls === "ask" || (cls === "alert" && parseTone(msg.text).tone === "fail");
};
/** With no webhook to post to, a reply goes out as a post of the owner's own session in the chat with the JANDI bot, always behind the reply prefix (so it is never read as a command). The worklog stays in the web app. */
async function viaSession(selfChat: SelfChat | undefined, cfg: JandiConfig, msg: OutMsg, text: string): Promise<DeliverResult> {
	const sc = cfg.self_chat;
	const mainHasWebhook = cfg.rooms.some(r => r.kind === "main" && (r.incoming_url || cfg.incoming_url));
	const wanted = msg.kind !== "worklog" && (msg.kind !== "lane" || laneReachesOwner(msg));
	if (!selfChat || !selfChatReady(sc) || !wanted || mainHasWebhook) return { delivered: false, reason: "no room" };
	// A project's conversation (its channel or session, or a thread of its channel) answers behind its tag, so the computer that reads the room shows it in
	// that project's chat. Only while the snapshot that names the tags is shared: a tag the reader cannot map would hide the reply.
	const tag = sc.share_status && /^(ch|th|lane):/.test(msg.target) ? (msg.kind === "lane" && msg.target.startsWith("lane:") ? chatTag(msg.target) : await replyTagOf(msg.target)) : undefined;
	const prefix = `${sc.reply_prefix || `[${NAME}]`} ${withChatTag(tag, "")}`;
	const hint = !!msg.options?.length && !text.split("\n").some(l => D_CLOSE.test(l));
	const parts = splitText(text, MAX_PART - prefix.length - (hint ? ASK_HINT.length + 2 : 0));
	for (const [i, part] of parts.entries()) {
		const body = i === parts.length - 1 && hint ? `${part}\n\n${ASK_HINT}` : part;
		await selfChat.post(`message-api/v3/teams/${sc.team_id}/rooms/${sc.room_id}/messages`, 3, messageBody(prefix + body));
	}
	mark("self_chat", { last_out: Date.now() });
	return { delivered: true };
}

/** The `[file]`s of an answer that reached the owner, each its own post in the self chat after the text, behind the reply prefix (so the poll never takes it
 *  for a command). A file that cannot go (not an allowed file, over the upload limit, an upload error) stays in the web: one note names those, the log says why. */
async function sendFiles(selfChat: SelfChat | undefined, cfg: JandiConfig, msg: OutMsg, text: string): Promise<void> {
	const sc = cfg.self_chat;
	if (!msg.files?.length || !selfChat || !selfChatReady(sc)) return;
	const prefix = `${sc.reply_prefix || `[${NAME}]`} `;
	const left: string[] = [];
	for (const [i, input] of msg.files.entries()) {
		const name = basename(input);
		try {
			if (i >= MAX_FILES) throw new Error(`over ${MAX_FILES} files`);
			const path = resolveResultFile(input);
			const size = statSync(path).size;
			if (size > UPLOAD_MAX_BYTES) throw new Error(`too big (${size} bytes)`);
			await selfChat.sendFile(path, name, size, messageBody(prefix + name));
			mark("self_chat", { last_out: Date.now() });
		} catch (e) {
			log(`jandi: file ${name} not sent, left in the web (${(e as Error)?.message || errText(e)})`);
			left.push(name);
		}
	}
	if (left.length && text !== FILES_IN_WEB)
		await selfChat
			.post(`message-api/v3/teams/${sc.team_id}/rooms/${sc.room_id}/messages`, 3, messageBody(`${prefix}${left.join(", ")}: ${FILES_IN_WEB}`))
			.catch(e => log(`jandi: note for unsent files failed (${(e as Error)?.message || errText(e)})`));
}

// The projects are read only for a reply of a project's conversation: the gateway's state modules are not this adapter's imports (see runSelfChat).
const replyTagOf = (target: string): Promise<string | undefined> =>
	import("./relay-snapshot-source.ts")
		.then(m => m.replyTagOf(target))
		.catch(e => {
			log(`jandi self-chat: reply sent without its project tag (${(e as Error)?.message || e})`);
			return undefined;
		});
type StatusShare = ReturnType<typeof createSnapshotSender>;
/** Where a self-chat command goes: `#<tag> <text>` (hub/relay-snapshot.ts) to the conversation of this computer's project with that tag, anything else to the main one.
 *  A request about one project (`#<tag> #dotz-project.v1 …`, hub/relay-project.ts) or for a new one (the same with no tag) goes to `project` and never into a
 *  conversation; a malformed one is dropped. So does one about this computer's settings (`#dotz-settings.v1 …`, hub/relay-settings.ts), to `settings`, a reader's word that it is looking (hub/relay-list.ts), to `watch`,
 *  its tap on a card or the stop button (hub/relay-live.ts), to `act`, and its wish to read one conversation (hub/relay-history.ts), to `history`. */
// The projects are read only for a tagged line: the gateway's state modules are not this adapter's imports (see runSelfChat).
export function selfChatTo(text: string, enter: (to: { target: string; text: string }) => void, log: (m: string) => void, project: (tag: string, ask: ProjectAsk) => void, settings: (id: string, ask: SettingsAsk | undefined) => void, watch: (w: Watch) => void, act: (id: string, a: Act | undefined) => void, history: (tag: string) => void): void {
	if (isActText(text)) {
		const line = parseActLine(text);
		if (line) act(line.id, line.act);
		else log("jandi self-chat: a tap that is not one was dropped");
		return;
	}
	if (isListText(text)) {
		const w = parseWatch(text);
		if (w) watch(w);
		else log("jandi self-chat: a list request that is not one was dropped");
		return;
	}
	if (isSettingsText(text)) {
		const line = parseSettingsLine(text);
		if (line) settings(line.id, line.ask);
		else log("jandi self-chat: a settings request that is not one was dropped");
		return;
	}
	const { tag, text: rest } = splitChatTag(text);
	if (isProjectText(text)) {
		const ask = parseProjectAsk(rest);
		if (ask && (ask.op === "create") === !tag) project(tag ?? "", ask);
		else log("jandi self-chat: a project request that is not one was dropped");
		return;
	}
	if (isHistoryText(text)) return tag ? history(tag) : log("jandi self-chat: a conversation was asked for without its tag");
	if (!tag) return enter({ target: "main", text });
	void import("./relay-snapshot-source.ts")
		.then(m => {
			const target = m.chatTargetOf(tag);
			enter(target ? { target, text: rest } : { target: "main", text });
		})
		.catch(e => log(`jandi self-chat: message not routed (${(e as Error)?.message || e})`));
}
/** Starts polling the self chat and, beside it, this computer's status sharing (hub/relay-snapshot-send.ts), which posts through the same session as a reply. */
function runSelfChat(dataDir: string, sc: SelfChatConfig, chat: SelfChat, log: (m: string) => void): StatusShare {
	void chat.run();
	let checked = 0;
	const sharer = createSnapshotSender({
		config: () => loadJandiConfig(dataDir).self_chat,
		// Loaded when it runs: the gateway's state modules (sessions, monitors, projects) are not this adapter's imports.
		build: async () => (await import("./relay-snapshot-source.ts")).currentSnapshot(Date.now()),
		detail: async tag => (await import("./relay-snapshot-source.ts")).projectDetailOf(tag),
		write: async (tag, field, value) => (await import("./relay-snapshot-source.ts")).writeProject(tag, field, value),
		create: async ask => (await import("./relay-snapshot-source.ts")).createProjectHere(ask),
		remove: async (tag, archive) => (await import("./relay-snapshot-source.ts")).deleteProjectOf(tag, archive),
		projects: async () => (await import("./relay-snapshot-source.ts")).allProjects(),
		settings: async () => (await import("./relay-settings-source.ts")).settingsHere(),
		change: async ask => (await import("./relay-settings-source.ts")).changeSetting(ask),
		live: async () => (await import("./relay-live-source.ts")).liveNow(),
		notices: async () => (await import("./relay-live-source.ts")).noticesNow(),
		act: async a => (await import("./relay-live-source.ts")).actHere(a),
		acts: actFileStore(join(dataDir, "messengers", "jandi-acts.json")),
		history: async tag => (await import("./relay-live-source.ts")).historyOf(tag, Date.now()),
		post: async (text, room) => {
			// A status room is checked to be the owner's alone before the first post; the self chat (no status room set) is the room the chat already checked.
			if (room !== sc.room_id && checked !== room) await checkStatusRoomOf(chat.get, sc, room);
			checked = room;
			await chat.post(`message-api/v3/teams/${sc.team_id}/rooms/${room}/messages`, 3, messageBody(text));
			mark("self_chat", { last_out: Date.now() });
		},
		now: Date.now,
		store: snapshotFileStore(join(dataDir, "messengers", "jandi-snapshot.json")),
		log,
	});
	sharer.start();
	return sharer;
}

export type JandiAdapter = Adapter & { port(): number | undefined; selfChat(): SelfChat | undefined };

export function createJandiAdapter(dataDir: string = DATA_DIR, spec?: (body: string) => MessageSpec | null): JandiAdapter {
	let server: ReturnType<typeof Bun.serve> | undefined;
	let selfChat: SelfChat | undefined, sharer: StatusShare | undefined;
	let ctx: MessengerCtx | undefined;
	const peerChats = createPeerChats({ config: () => loadJandiConfig(dataDir).self_chat, client: () => selfChat, log, dataDir });
	const a: JandiAdapter = {
		id: "jandi",
		ownsLink: true,
		label: "JANDI",
		canEdit: false,
		canButtons: false,
		status: { state: "off" } as AdapterStatus,
		enabled: () => {
			const c = loadJandiConfig(dataDir);
			return c.enabled && c.rooms.length > 0;
		},
		configured: () => loadJandiConfig(dataDir).rooms.length > 0,
		port: () => server?.port,
		selfChat: () => selfChat,
		relay: peerChats,
		start(c) {
			ctx = c;
			const cfg = loadJandiConfig(dataDir);
			if (!a.enabled()) {
				a.status = { state: "off" };
				return;
			}
			try {
				server = Bun.serve({ hostname: cfg.listen.host, port: cfg.listen.port, maxRequestBodySize: 256 * 1024, fetch: req => handle(req) });
				a.status = { state: "ok" };
				c.log(`jandi listening on ${cfg.listen.host}:${server.port}`);
			} catch (e) {
				a.status = { state: "error", error: `${cfg.listen.host}:${cfg.listen.port} ${(e as Error).message}` };
			}
			const sc = cfg.self_chat;
			if (selfChatReady(sc)) {
				const loss = createSessionMark(dataDir, text => c.alert?.(text));
				selfChat = createSelfChat(sc, {
					dataDir,
					receive: (text, files) => {
						mark("self_chat", { last_in: Date.now() });
						// A request is a line of its own: a file's caption is written by whoever named the file.
						if (files.length && isRelayAsk(text)) return c.log("jandi self-chat: a request in a file's caption was dropped");
						selfChatTo(text, to => { sharer?.heard(); ctx?.receive({ adapter: "jandi", ...to, author: `jandi:${sc.member_id}`, ...(files.length ? { files } : {}) }); }, c.log, (tag, ask) => void sharer?.answer(tag, ask), (id, ask) => void sharer?.answerSettings(id, ask), w => void sharer?.watch(w), (id, act) => void sharer?.act(id, act), tag => void sharer?.history(tag));
					},
					peers: () => loadJandiConfig(dataDir).self_chat?.peers,
					peerReply: (peer, text, id, at) => {
						const m = peerReplyPush(peer, text, id, at);
						if (m) ctx?.notify?.(m);
					},
					log: c.log,
					onError: err => {
						mark("self_chat", { last_error: err });
						if (!err) loss.ok();
					},
					onSessionLost: loss.lost,
				});
				sharer = runSelfChat(dataDir, sc, selfChat, c.log);
			}
		},
		stop() {
			for (const x of [sharer, selfChat]) x?.stop();
			selfChat = undefined;
			server?.stop(true);
			server = undefined;
			a.status = { state: "off" };
		},
		deliver: msg => deliver(msg),
		settings: () => settings(),
		saveSettings: body => {
			apply(body);
			return settings();
		},
		test: () => testRooms(dataDir, selfChat),
		syncRooms: d => syncRooms(d),
	};

	/** Makes a room for each desired one that has none (a fresh inbound token, no webhook yet) and drops project rooms whose project is gone and that hold nothing the owner entered. */
	async function syncRooms(desired: DesiredRoom[]): Promise<void> {
		const cfg = loadJandiConfig(dataDir);
		if (!cfg.enabled) return;
		const live = new Set(desired.filter(d => d.project).map(d => d.project));
		const rooms = cfg.rooms.filter(r => !(r.kind === "project" && r.project && !live.has(r.project) && !r.incoming_url));
		const taken = new Set(rooms.map(r => r.id));
		for (const d of desired) {
			if (rooms.some(r => sameRoom(r, d))) continue;
			const id = newRoomId(taken);
			taken.add(id);
			rooms.push({ id, name: d.name, kind: d.kind, ...(d.project ? { project: d.project } : {}), outgoing_token: randomBytes(16).toString("hex"), incoming_url: "" });
		}
		if (rooms.length !== cfg.rooms.length || rooms.some((r, i) => r !== cfg.rooms[i])) saveJandiConfig({ ...cfg, rooms }, dataDir);
	}

	/** The screen's view of the config: secrets only as set/unset, each room with the webhook URL JANDI's server must call. */
	function settings(): Settings {
		const cfg = loadJandiConfig(dataDir);
		const base = `http://${lanIp()}:${server?.port ?? cfg.listen.port}`;
		const status = roomStatus();
		return {
			enabled: cfg.enabled,
			help: HELP,
			fields: listenerFields(cfg),
			allow: { label: "말을 걸 수 있는 사람", hint: "이메일이나 JANDI 이름", items: [...cfg.allow_emails, ...(cfg.allow_names ?? [])] },
			rooms: {
				label: "방",
				editable: true,
				...(cfg.rooms.length && !cfg.incoming_url && !selfChatReady(cfg.self_chat) && cfg.rooms.some(r => !r.incoming_url) ? { hint: WEBHOOK_HINT } : {}),
				fields: [
					{ key: "webhook", label: "발신 웹훅 URL", type: "copy", hint: "JANDI 발신 웹훅의 URL에 넣어요" },
					{ key: "outgoing_token", label: "발신 토큰", type: "secret", hint: "JANDI 발신 웹훅의 토큰과 같게" },
					{ key: "incoming_url", label: "수신 웹훅 URL", type: "secret", hint: "JANDI 수신 웹훅의 URL" },
				],
				items: cfg.rooms.map(r => ({
					id: r.id,
					name: r.name,
					kind: r.kind,
					...(r.project ? { project: { target: r.project, name: r.project } } : {}),
					values: { webhook: `${base}/jandi/${r.id}` },
					set: { outgoing_token: r.outgoing_token !== "", incoming_url: r.incoming_url !== "" },
					...status[r.id],
				})),
			},
			...selfChatBlock(dataDir, cfg.self_chat),
			...relaySettings(cfg.self_chat),
			projects: [],
		};
	}

	/** Validates the whole body first, then writes once: a refused body changes nothing. */
	function apply(body: SettingsPut): void {
		const cfg = loadJandiConfig(dataDir);
		const next: JandiConfig = { ...cfg, listen: { ...cfg.listen }, rooms: cfg.rooms.map(r => ({ ...r })) };
		if (body.enabled !== undefined) {
			if (typeof body.enabled !== "boolean") throw new SettingsError("사용 여부는 참 또는 거짓이어야 해요");
			next.enabled = body.enabled;
		}
		const v = body.values;
		if (v?.host !== undefined) {
			if (typeof v.host !== "string" || !v.host.trim()) throw new SettingsError("받는 주소는 비어 있지 않은 문자열이어야 해요");
			next.listen.host = v.host.trim();
		}
		if (v?.port !== undefined) {
			const port = typeof v.port === "string" && v.port.trim() !== "" ? Number(v.port) : v.port;
			if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) throw new SettingsError("받는 포트는 0에서 65535 사이의 정수여야 해요");
			next.listen.port = port;
		}
		if (v?.incoming_url !== undefined) {
			if (typeof v.incoming_url !== "string") throw new SettingsError("기본 수신 웹훅 URL은 문자열이어야 해요");
			const url = v.incoming_url.trim();
			if (url && !isHttpUrl(url)) throw new SettingsError("기본 수신 웹훅 URL은 http:// 또는 https:// 주소여야 해요");
			if (url) next.incoming_url = url;
			else delete next.incoming_url;
		}
		if (body.allow !== undefined) {
			if (!Array.isArray(body.allow) || body.allow.some(x => typeof x !== "string")) throw new SettingsError("허용 목록은 문자열 배열이어야 해요");
			const items = strings(body.allow);
			next.allow_emails = items.filter(s => s.includes("@")).map(s => s.toLowerCase());
			const names = items.filter(s => !s.includes("@"));
			if (names.length) next.allow_names = names;
			else delete next.allow_names;
		}
		if (body.rooms !== undefined) {
			if (!Array.isArray(body.rooms)) throw new SettingsError("방 목록 형식이 올바르지 않아요");
			const old = new Map(cfg.rooms.map(r => [r.id, r]));
			const taken = new Set<string>([...old.keys(), ...body.rooms.map(r => r?.id).filter((x): x is string => typeof x === "string")]);
			const seen = new Set<string>();
			const rooms: JandiRoom[] = [];
			for (const r of body.rooms) {
				if (!r || typeof r !== "object") throw new SettingsError("각 방 설정은 객체여야 해요");
				if (r.id !== undefined && (typeof r.id !== "string" || !ROOM_ID.test(r.id))) throw new SettingsError("방 ID는 영문, 숫자, _, - 만 쓸 수 있어요");
				const id = r.id ?? newRoomId(taken);
				taken.add(id);
				if (seen.has(id)) throw roomErr(id, "방 ID가 겹쳐요");
				seen.add(id);
				const was = old.get(id);
				const kind = r.kind ?? was?.kind;
				if (typeof kind !== "string" || !KINDS.includes(kind)) throw roomErr(id, "방 종류는 main, project, alert, worklog 중 하나여야 해요");
				if (r.name !== undefined && typeof r.name !== "string") throw roomErr(id, "방 이름은 문자열이어야 해요");
				const project = kind === "project" ? (r.project !== undefined ? r.project : was?.project) : undefined;
				if (kind === "project" && (typeof project !== "string" || !project.trim())) throw roomErr(id, "프로젝트 방에는 프로젝트가 필요해요");
				const secret = (key: "outgoing_token" | "incoming_url"): string => {
					const given = r.values?.[key];
					if (given === undefined) return was?.[key] ?? "";
					if (typeof given !== "string") throw roomErr(id, `${key} 값은 문자열이어야 해요`);
					return given.trim();
				};
				const incoming_url = secret("incoming_url");
				if (incoming_url && !isHttpUrl(incoming_url)) throw roomErr(id, "수신 웹훅 URL은 http:// 또는 https:// 주소여야 해요");
				rooms.push({
					id,
					name: (r.name ?? was?.name ?? "").trim() || id,
					kind: kind as RoomKind,
					...(typeof project === "string" && project.trim() ? { project: project.trim() } : {}),
					outgoing_token: secret("outgoing_token"),
					incoming_url,
				});
			}
			next.rooms = rooms;
		}
		const relayed = body.relays === undefined ? next.self_chat : withRelays(next.self_chat, body.relays);
		next.self_chat = withShare(withStatusRoom(relayed, v?.status_room_id), body.share_status);
		saveJandiConfig(next, dataDir);
	}

	async function handle(req: Request): Promise<Response> {
		const m = /^\/jandi\/([^/]+)$/.exec(new URL(req.url).pathname);
		if (!m) return new Response(null, { status: 404 });
		if (req.method !== "POST") return new Response(null, { status: 405 });
		const cfg = loadJandiConfig(dataDir);
		const room = cfg.rooms.find(r => r.id === m[1]);
		if (!room) return new Response(null, { status: 404 });
		let p: Record<string, any>;
		try {
			const j = await req.json();
			if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("not an object");
			p = j;
		} catch {
			return new Response(null, { status: 400 });
		}
		if (!sameToken(p.token, room.outgoing_token)) {
			mark(room.id, { last_error: "401 token" });
			return new Response(null, { status: 401 });
		}
		const email = String(p.writerEmail ?? p.writer?.email ?? "").trim().toLowerCase();
		const name = String(p.writerName ?? p.writer?.name ?? "").trim();
		const allowed = email ? cfg.allow_emails.includes(email) : !!name && !!cfg.allow_names?.includes(name);
		if (!allowed) {
			mark(room.id, { last_error: "403 sender" });
			return new Response(null, { status: 403 });
		}
		const text = String(p.data ?? p.text ?? "").trim();
		const target = targetOf(room);
		mark(room.id, { last_in: Date.now() });
		if (text && target) ctx?.receive({ adapter: "jandi", target, text, author: email || name });
		return Response.json(RECEIPT);
	}

	async function post(room: JandiRoom, url: string, payload: unknown): Promise<void> {
		try {
			const res = await fetch(url, {
				method: "POST",
				headers: { Accept: "application/vnd.tosslab.jandi-v2+json", "Content-Type": "application/json" },
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(15_000),
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			void res.body?.cancel();
			mark(room.id, { last_out: Date.now() });
		} catch (e) {
			// Never the message itself: a fetch error can carry the incoming URL.
			const err = (e as Error).message?.startsWith("HTTP ") ? (e as Error).message : errText(e);
			mark(room.id, { last_error: err });
			throw new Error(`${room.id}: ${err}`);
		}
	}

	async function deliver(msg: OutMsg): Promise<DeliverResult> {
		if (msg.updateKey && !isFinal(msg)) return { delivered: false, reason: "edit" };
		const text = jandiText(msg, spec);
		if (!text) return { delivered: false, reason: "internal" };
		const cfg = loadJandiConfig(dataDir);
		const ready = cfg.rooms.map(room => ({ room, url: room.incoming_url || cfg.incoming_url || "" })).filter(r => r.url);
		let dests = ready.filter(r => r.room.kind === msg.kind && (msg.kind !== "project" || r.room.project === msg.target));
		// A project with no room of its own talks in the main room.
		if (!dests.length && msg.kind === "project") dests = ready.filter(r => r.room.kind === "main");
		// JANDI has no lane room: a lane's result or question ([done]/[fail]/[ask]) reaches the owner in the main room; its progress stays in the web.
		if (!dests.length && msg.kind === "lane" && laneReachesOwner(msg)) dests = ready.filter(r => r.room.kind === "main");
		dests = dests.filter((d, i) => dests.findIndex(x => x.url === d.url) === i);
		if (!dests.length) {
			const r = await viaSession(selfChat, cfg, msg, text);
			if (r.delivered) await sendFiles(selfChat, cfg, msg, text);
			return r;
		}
		const prefix = cfg.self_chat?.enabled && cfg.self_chat.reply_prefix ? `${cfg.self_chat.reply_prefix} ` : "";
		const ask = !!msg.options?.length;
		const hint = ask && !text.split("\n").some(l => D_CLOSE.test(l));
		const parts = splitText(text, MAX_PART - prefix.length - (hint ? ASK_HINT.length + 2 : 0)).map(p => prefix + p);
		const color = ask ? "#FAC11B" : msg.kind === "alert" ? "#E5484D" : undefined;
		let failed: unknown;
		let ok = 0;
		for (const { room, url } of dests) {
			try {
				for (const [i, part] of parts.entries()) {
					const last = i === parts.length - 1;
					await post(room, url, { body: last && hint ? `${part}\n\n${ASK_HINT}` : part, ...(color ? { connectColor: color } : {}), ...(last && msg.link ? { connectInfo: [{ title: "웹에서 보기", description: msg.link }] } : {}) });
				}
				ok++;
			} catch (e) {
				failed = e;
			}
		}
		if (!ok) throw failed;
		// The owner reads the main room in the self chat, so that is where its files go.
		if (dests.some(d => d.room.kind === "main")) await sendFiles(selfChat, cfg, msg, text);
		return { delivered: true };
	}

	return a;
}

export const jandiAdapter = createJandiAdapter();
