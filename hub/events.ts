import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { DATA_DIR, NAME, paths } from "./config.ts";
import { sealLine } from "./approval-seal.ts";
import { fileLinePaths, snapshotSent } from "./files.ts";
import { liveEmitRefusal } from "./live-guard.ts";
import { stripSteerMark } from "./steer-mark.ts";
import { mailByThread, mailTarget } from "./mail.ts";
import { deriveSpec } from "./message-spec-derive.ts";
import { noteBroken, ownerKind, ownerText, shownEvent } from "./owner-text.ts";
import { hangUp } from "./routes-util.ts";
import { withWorklogKind } from "./worklog-kind.ts";
import { maskSecrets } from "./public-scrub.ts";
import { dropClaim, statedTone, stripHandoff } from "./tone.ts";
import { AGENT_AUTHOR } from "./agent-author.ts";
import { trackTimer } from "./shutdown.ts";

export type HubEvent = { ts: string; kind: string; source: string; text: string; [key: string]: unknown };

/** Which events are drawn as an answer: the condition of `answer` in web/js/11-todo-strip.js. */
const isAnswer = (e: HubEvent): boolean =>
	(e.kind === "out" || e.kind === "lane_report") && !e.relay && (!e.update_key || e.target === "worklog") && e.source !== "gateway";

/** A message a peer gateway left here (dotz_peer send, handoff), the rule of web/js/01-peer-msg.js peerMsgOf: `via` alone is not enough, the owner's own
 * message or decision answer from the other computer's page carries it too. Both arrive as web messages under the owner's login, so only this tells them apart. */
export const isPeerMessage = (e: HubEvent): boolean =>
	!!e.via && (e.kind === "message" || e.kind === "lane_message") && !e.decision && !e.picks && !/^(?:mail|th|settings):/.test(String(e.conv || e.channel || ""));

/** Whether the owner wrote this inbox message himself: not the gateway's, not an agent's with the hub token (hub/agent-author.ts), not a peer gateway's. */
export const ownerWrote = (e: HubEvent): boolean => e.source !== "gateway" && e.author !== AGENT_AUTHOR && !isPeerMessage(e);

/** What goes into inbox/outbox: a secret pasted into a message is masked in the file (hub/public-scrub.ts maskSecrets), in the text, its parts and every string of
 * its spec (a page drawn after a reload reads the spec from the file); the live event, its ids and its replies are untouched. */
export function maskedForDisk(event: HubEvent): HubEvent {
	let changed = false;
	const mask = (s: string): string => {
		const text = maskSecrets(s).text;
		if (text !== s) changed = true;
		return text;
	};
	const text = typeof event.text === "string" ? mask(event.text) : event.text;
	const parts = Array.isArray(event.parts) ? event.parts.map((p: any) => (typeof p?.text === "string" ? { ...p, text: mask(p.text) } : p)) : undefined;
	const deep = (v: unknown): unknown =>
		typeof v === "string" ? mask(v) : Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v;
	const spec = event.spec === undefined ? undefined : deep(event.spec);
	return changed ? { ...event, text, ...(parts ? { parts } : {}), ...(spec === undefined ? {} : { spec }) } : event;
}

const recent: HubEvent[] = [];
type Sub = { signal?: AbortSignal; live?: string; seen: number };
const subscribers = new Map<ReadableStreamDefaultController<string>, Sub>();

const BOOT_TAIL_CHUNK = 256 * 1024;
const BOOT_TAIL_MAX_CHUNK = 4 * 1024 * 1024;

function readTailLines(file: string, count: number): string[] {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		if (size <= 0 || count <= 0) return [];
		let end = size;
		let chunk = BOOT_TAIL_CHUNK;
		let carry = Buffer.alloc(0);
		const collected: string[] = [];
		while (end > 0 && collected.length < count) {
			const start = Math.max(0, end - chunk);
			const buf = Buffer.allocUnsafe(end - start);
			const got = readSync(fd, buf, 0, buf.length, start);
			const data = carry.length ? Buffer.concat([buf.subarray(0, got), carry]) : buf.subarray(0, got);
			const cut = start === 0 ? -1 : data.indexOf(0x0a);
			carry = cut < 0 ? Buffer.alloc(0) : Buffer.from(data.subarray(0, cut));
			const parts = data.subarray(cut + 1).toString("utf8").split("\n");
			for (let i = parts.length - 1; i >= 0 && collected.length < count; i--) {
				const line = parts[i]!;
				if (line) collected.push(line);
			}
			end = start;
			chunk = Math.min(chunk * 2, BOOT_TAIL_MAX_CHUNK);
		}
		if (carry.length && collected.length < count) {
			const line = carry.toString("utf8");
			if (line) collected.push(line);
		}
		collected.reverse();
		return collected;
	} finally {
		closeSync(fd);
	}
}

for (const file of [paths.inbox, paths.outbox]) {
	if (!existsSync(file)) continue;
	for (const line of readTailLines(file, 150)) {
		try {
			recent.push(JSON.parse(line));
		} catch {
			continue;
		}
	}
}
recent.sort((a, b) => a.ts.localeCompare(b.ts));

// Pages connected to /api/events right now; background watchers skip their work when it is 0.
export const subscriberCount = (): number => subscribers.size;

const emitListeners = new Set<(event: HubEvent) => void>();
export const onEmit = (fn: (event: HubEvent) => void) => void emitListeners.add(fn);

export function emitLive(event: HubEvent): void {
	if (typeof event.text === "string") event.text = stripSteerMark(event.text);
	if (typeof event.text === "string" && ownerKind(event.kind)) event.text = ownerText(event.text, head => noteBroken(event.source, head), event.source === "gateway");
	if (typeof event.text === "string" && event.text.includes("[file]")) snapshotSent(event.text);
	broadcast(withWorklogKind(event));
}

const emitRefused = liveEmitRefusal(DATA_DIR);
export function emit(box: "inbox" | "outbox", event: HubEvent): void {
	if (emitRefused) throw new Error(emitRefused);
	if (typeof event.text === "string") event.text = stripSteerMark(event.text);
	// The choke point of what the owner reads (hub/owner-text.ts): the page, the bell, push and every messenger read this text.
	if (typeof event.text === "string" && ownerKind(event.kind)) event.text = ownerText(event.text, head => noteBroken(event.source, head), event.source === "gateway");
	// The shapes of an answer, read once here (hub/message-spec-derive.ts); the text above stays the wire form and is not changed. Kept in the outbox only: nothing sends it to a model.
	// A leading status mark, [done] or ✅ alike, is the spec's Status element and never a word of its first line.
	if (typeof event.text === "string" && isAnswer(event)) {
		const { tone, text } = statedTone(stripHandoff(event.text));
		const spec = deriveSpec(dropClaim(text), NAME, tone);
		if (spec) event.spec = spec;
	}
	appendFileSync(box === "inbox" ? paths.inbox : paths.outbox, `${box === "inbox" ? sealLine(paths.inbox, maskedForDisk(event)) : JSON.stringify(maskedForDisk(event))}\n`);
	if (typeof event.text === "string" && event.text.includes("[file]")) snapshotSent(event.text);
	recent.push(event);
	if (recent.length > 300) recent.shift();
	broadcast(withWorklogKind(event));
	for (const fn of emitListeners) {
		try {
			fn(event);
		} catch (e) {
			console.error(`emit listener failed: ${e}`);
		}
	}
}

// Delivery state of an owner message (2026-10-21), the same on web and Discord: sent -> received (steered into the running
// step / received by an idle session / queued until it is idle / resumed a stopped session) -> answered; or failed. One
// "delivery" event per change, in the conversation of `target` ("lane:<name>", "ch:<id>", "web"), `ref` = the owner event's
// `mid` (or a Discord message id). The web shows the latest state in that message's meta line.
type DeliveryState = "steered" | "received" | "queued" | "held" | "compacting" | "update" | "resumed" | "answered" | "failed";
export function emitDelivery(target: string, ref: string | undefined, state: DeliveryState, text = ""): void {
	if (!ref) return;
	// A web message in a mail conversation travels as one in the mail's thread: its state shows in that conversation.
	const mail = target.startsWith("th:") ? mailByThread(target.slice(3)) : undefined;
	emit("outbox", { ts: new Date().toISOString(), kind: "delivery", source: "gateway", target, ref, state, text, ...(mail ? { conv: mailTarget(mail.key) } : {}) });
}

// Live-only activity (what an omp process is doing): streamed over SSE and kept in a per-source ring buffer, never
// written to inbox/outbox jsonl or to /api/state's recent events.
export type Activity = {
	ts: string;
	kind: "activity";
	source: string;
	type: "turn_start" | "turn_end" | "thinking" | "text" | "tool_call" | "tool_result" | "error" | "status";
	text: string;
	tool?: string;
	call_id?: string;
	args?: string;
	intent?: string;
	/** `intent` is the model's own words, not a command, path or query standing in for them (activity.ts ownIntent). */
	said?: boolean;
	is_error?: boolean;
};
const ACTIVITY_MAX = 300;
const ACTIVITY_SOURCES_MAX = 64;
const activity = new Map<string, Activity[]>();

// Every frame carries an id "<boot>-<seq>"; the last REPLAY_MAX frames are kept so a client that reconnects with
// Last-Event-ID gets only what it missed. A different boot (gateway restarted) or a gap older than the ring cannot be
// replayed: the client is told to reload ("reset").
const BOOT = Date.now().toString(36);
const REPLAY_MAX = 2000;
const REPLAY_MAX_BYTES = 6 * 1024 * 1024;
const REPLAY_FRAME_MAX_BYTES = 64 * 1024;
type ReplayFrame = { seq: number; frame: string; bytes: number };
let frames: ReplayFrame[] = [];
let frameHead = 0;
let frameBytes = 0;
let seq = 0;

function slimReplayData(event: unknown): string {
	if (!event || typeof event !== "object") return JSON.stringify({ kind: "oversized", trimmed: true });
	const rec = event as Record<string, unknown>;
	const slim: Record<string, unknown> = { trimmed: true };
	for (const k of ["kind", "event", "id", "rev", "ts", "target", "source", "channel", "conv"]) {
		if (rec[k] !== undefined && (typeof rec[k] === "string" || typeof rec[k] === "number" || typeof rec[k] === "boolean")) {
			slim[k] = rec[k];
		}
	}
	if (rec.kind === "net_event" && rec.thread && typeof rec.thread === "object") {
		const t = rec.thread as Record<string, unknown>;
		if (typeof t.id === "string") slim.threadId = t.id;
		if (typeof t.status === "string") slim.status = t.status;
	}
	return JSON.stringify(slim);
}

export function replayAfter(lastId: string | null | undefined): string[] | null {
	const m = /^([0-9a-z]+)-(\d+)$/.exec(lastId ?? "");
	if (!m || m[1] !== BOOT) return null;
	const n = Number(m[2]);
	if (n > seq) return null;
	if (n === seq) return [];
	if (frameHead >= frames.length || frames[frameHead]!.seq > n + 1) return null;
	const start = frameHead + (n + 1 - frames[frameHead]!.seq);
	const out: string[] = [];
	for (let i = Math.max(frameHead, start); i < frames.length; i++) {
		if (frames[i]!.seq > n) out.push(frames[i]!.frame);
	}
	return out;
}

export const lastEventId = (): string => `${BOOT}-${seq}`;

const broadcastTaps: ((event: Record<string, unknown>) => void)[] = [];
export const onBroadcast = (fn: (event: Record<string, unknown>) => void): void => void broadcastTaps.push(fn);
export function broadcast(event: unknown): void {
	for (const tap of broadcastTaps) {
		try {
			tap(event as Record<string, unknown>);
		} catch (e) {
			console.error(`broadcast listener failed: ${(e as Error).message}`);
		}
	}
	const data = JSON.stringify(event);
	seq++;
	const frame = `id: ${BOOT}-${seq}\ndata: ${data}\n\n`;
	const bytes = Buffer.byteLength(frame, "utf8");
	const replayFrame = bytes > REPLAY_FRAME_MAX_BYTES ? `id: ${BOOT}-${seq}\ndata: ${slimReplayData(event)}\n\n` : frame;
	const replayBytes = bytes > REPLAY_FRAME_MAX_BYTES ? Buffer.byteLength(replayFrame, "utf8") : bytes;
	frames.push({ seq, frame: replayFrame, bytes: replayBytes });
	frameBytes += replayBytes;
	while (frames.length - frameHead > REPLAY_MAX || (frames.length - frameHead > 1 && frameBytes > REPLAY_MAX_BYTES)) {
		frameBytes -= frames[frameHead]!.bytes;
		frameHead++;
	}
	if (frameHead >= 512 && frameHead * 2 >= frames.length) {
		frames = frames.slice(frameHead);
		frameHead = 0;
	}
	for (const sub of subscribers.keys()) push(sub, frame);
}

// A client that has not read BACKLOG_MAX frames (a quarter of REPLAY_MAX) is dead or stuck: drop it. A live one comes back with
// Last-Event-ID (web/js/99-boot.js EventSource) and the ring replays the gap, or says "reset" if more than REPLAY_MAX frames passed.
const BACKLOG_MAX = 500;
let pingTimer: ReturnType<typeof setInterval> | undefined;

// `hang`: the client may be alive but not reading, so its socket is closed too (hangUp); the stream is not errored, which Bun would print as an error.
function drop(sub: ReadableStreamDefaultController<string>, hang = false): void {
	const info = subscribers.get(sub);
	subscribers.delete(sub);
	if (hang) {
		hangUp(info?.signal);
		try {
			sub.close();
		} catch (err) {
			void err;
		}
	}
	if (!subscribers.size) {
		clearInterval(pingTimer);
		pingTimer = undefined;
	}
}

// A client that vanished without a FIN (phone asleep, network gone) never errors its socket while only small pings go out, and its backlog stays small. So a page
// vouches for its stream: the stream URL carries `live=<token>` and every request the page makes carries the header x-dotz-live (web/js/02-basic-markdown.js api()),
// which hub/main.ts passes to noteLive. The shared ping closes a stream whose token nobody vouched for within LIVE_MAX_MS, so within LIVE_MAX_MS + 25 s (205 s, under 5 min).
// A visible page vouches with every request (state poll every 15 s); a hidden page keeps its stream and vouches once a minute (web/js/99-boot.js), but browsers run the timers
// of a hidden page about once a minute, so a vouch can be a minute late: 180 s is three of those minutes. A stream without a token (a peer gateway, the extension, an older page) is not checked.
export const LIVE_MAX_MS = 180_000;
const liveOf = new WeakMap<AbortSignal, string>();
export function noteLive(req: Request): void {
	const stream = req.url.includes("/api/events");
	const token = req.headers.get("x-dotz-live") ?? (stream ? new URL(req.url).searchParams.get("live") : null);
	if (!token || token.length > 64) return;
	if (stream) liveOf.set(req.signal, token);
	const now = Date.now();
	for (const s of subscribers.values()) if (s.live === token) s.seen = now;
}
function sweepStale(): void {
	const limit = Date.now() - LIVE_MAX_MS;
	for (const [sub, s] of subscribers) if (s.live && s.seen < limit) drop(sub, true);
}

function push(sub: ReadableStreamDefaultController<string>, chunk: string): void {
	try {
		sub.enqueue(chunk);
	} catch {
		drop(sub);
		return;
	}
	if ((sub.desiredSize ?? 0) < -BACKLOG_MAX) drop(sub, true);
}

export function emitActivity(event: Activity): void {
	let ring = activity.get(event.source);
	if (ring) {
		activity.delete(event.source);
		activity.set(event.source, ring);
	} else {
		if (activity.size >= ACTIVITY_SOURCES_MAX) {
			for (const k of activity.keys()) {
				if (k !== "orchestrator") {
					activity.delete(k);
					break;
				}
			}
		}
		activity.set(event.source, (ring = []));
	}
	ring.push(event);
	if (ring.length > ACTIVITY_MAX) ring.shift();
	broadcast(event);
}

export function activityItems(source: string, limit = ACTIVITY_MAX): Activity[] {
	return (activity.get(source) ?? []).slice(-Math.max(1, Math.min(limit, ACTIVITY_MAX)));
}

export function recentEvents(limit = 150): HubEvent[] {
	return limit > 0 ? recent.slice(-limit) : []; // slice(-0) is the whole list, and the page asks /api/state for limit=0 meaning none
}

export function askedText(ts: string): string | undefined {
	const find = (list: readonly HubEvent[]) => list.findLast(e => e.ts === ts && (e.kind === "out" || e.kind === "lane_report") && typeof e.text === "string");
	return (find(recent) ?? find(tailEventsView(paths.outbox)))?.text;
}

export function workAnswer(w: { target?: string; reply_to?: string; ended_at?: number }): { at: string; conv: string; exact: boolean } | undefined {
	const since = new Date(w.ended_at ?? 0).toISOString(), home = eventTarget({ ts: since, kind: "out", source: "", text: "", ...(w.target ? { target: w.target } : {}) });
	let first: HubEvent | undefined;
	for (const e of (recent[0]?.ts ?? "") > since ? tailEventsView(paths.outbox) : recent) {
		if (e.ts < since || e.kind !== "out" || e.source !== "orchestrator" || e.system || e.update_key || e.direct_lane) continue;
		if (w.reply_to && e.reply_to === w.reply_to) return { at: e.ts, conv: eventTarget(e) ?? "main", exact: true };
		if (!first && (e.target === w.target || eventTarget(e) === home)) first = e;
	}
	return first && { at: first.ts, conv: eventTarget(first) ?? "main", exact: !w.reply_to };
}

// Which conversation an event belongs to: "main" (owner <-> the assistant), "lane:<name>", a project's "ch:<id>" or one of the two
// fixed conversations "alert" / "worklog" (the gateway's alerts, and the answers to the owner's questions asked there, sent as target
// "web:alert" / "web:worklog"). A watch wake event is in no chat conversation: its report is a notice of the 모니터링 tab (hub/notices.ts,
// web/js/30-monitoring.js), never a message of 알림. The web app mirrors this rule for live events, so keep the two in step.
const FIXED_CONV = /^(?:web:)?(alert|worklog|quick)$/;
export function eventTarget(e: HubEvent): string | undefined {
	if (e.kind === "activity" || e.kind === "subagents" || e.kind === "notice" || e.kind === "notice_read" || e.kind === "notice_dismiss" || e.kind === "read") return undefined;
	// A mail is its own conversation (hub/mail.ts): stamped `conv` on its thread's messages, or the web-only target itself.
	const mail = [e.conv, e.channel, e.target].find((v): v is string => typeof v === "string" && v.startsWith("mail:"));
	if (mail) return mail;
	const settings = [e.conv, e.channel, e.target].find((v): v is string => typeof v === "string" && v.startsWith("settings:"));
	if (settings) return settings;
	const lane = typeof e.lane === "string" ? e.lane : [e.source, e.target, e.channel].find((v): v is string => typeof v === "string" && v.startsWith("lane:"))?.slice(5);
	if (lane) return `lane:${lane}`;
	// A project's work channel is its own conversation (hub/projectchat.ts): the owner's message there and the answers to it.
	const project = [e.channel, e.target].find((v): v is string => typeof v === "string" && /^ch:\d+$/.test(v));
	if (project) return project;
	for (const v of [e.channel, e.target]) {
		const fixed = typeof v === "string" ? FIXED_CONV.exec(v) : null;
		if (fixed) return fixed[1];
	}
	return e.kind === "watch" ? undefined : "main";
}

// Last HISTORY_TAIL bytes of a jsonl file, parsed; a cut first line is dropped.
// History pages, the conversation list, decision cards and file checks all ask for it, so what was parsed is kept per file and only
// the bytes appended since are read (the logs only grow by appendFileSync; a smaller size or another inode is a rewrite: read afresh).
// Each kept line remembers its byte offset, so the window moves exactly as a fresh read of the last HISTORY_TAIL bytes would.
const HISTORY_TAIL = 4 * 1024 * 1024;
const TAIL_COMPACT_AT = 512;
const CONV_COMPACT_AT = 64;
type Line = { start: number; event: HubEvent; conv?: string; files?: string[] };
type ConvBucket = { list: HubEvent[]; head: number };
type Tail = { ino: number; size: number; mtime: number; lines: Line[]; linesHead: number; byConv: Map<string, ConvBucket>; sentCounts: Map<string, number>; eventsCache?: HubEvent[]; answeredCache?: string[] };
const tails = new Map<string, Tail>();
const parsed = (text: string): HubEvent | undefined => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};
function collectAnswered(e: HubEvent, out: string[]): void {
	if (e.kind === "delivery" && e.state === "answered" && typeof e.ref === "string" && e.ref) {
		out.push(e.ref);
		return;
	}
	if (e.kind !== "out" || e.source !== "orchestrator") return;
	if (typeof e.reply_to === "string" && e.reply_to) out.push(e.reply_to);
	if (typeof e.handed_id === "string" && e.handed_id) out.push(`handed:${e.handed_id}`);
}
function insertSorted(list: HubEvent[], event: HubEvent, lo = 0): void {
	let at = list.length;
	while (at > lo && list[at - 1]!.ts.localeCompare(event.ts) > 0) at--;
	list.splice(at, 0, event);
}
function indexLine(tail: Tail, line: Line): void {
	if (typeof line.event.text === "string" && line.event.text.includes("[file]")) {
		const pathsFound = fileLinePaths(line.event.text);
		if (pathsFound.length) {
			line.files = pathsFound;
			for (const p of pathsFound) tail.sentCounts.set(p, (tail.sentCounts.get(p) ?? 0) + 1);
		}
	}
	if (tail.answeredCache) collectAnswered(line.event, tail.answeredCache);
	const conv = typeof line.event.ts === "string" ? eventTarget(line.event) : undefined;
	if (conv === undefined) return;
	line.conv = conv;
	const bucket = tail.byConv.get(conv);
	if (bucket) insertSorted(bucket.list, line.event, bucket.head);
	else tail.byConv.set(conv, { list: [line.event], head: 0 });
}
function unindexLine(tail: Tail, line: Line): void {
	if (line.files) {
		for (const p of line.files) {
			const next = (tail.sentCounts.get(p) ?? 0) - 1;
			if (next > 0) tail.sentCounts.set(p, next);
			else tail.sentCounts.delete(p);
		}
	}
	if (line.conv === undefined) return;
	const bucket = tail.byConv.get(line.conv)!;
	const { list, head } = bucket;
	const idx = list[head] === line.event ? head : list.indexOf(line.event, head);
	if (idx === head) {
		bucket.head++;
		if (bucket.head >= list.length) {
			tail.byConv.delete(line.conv);
		} else if (bucket.head >= CONV_COMPACT_AT && bucket.head * 2 >= list.length) {
			bucket.list = list.slice(bucket.head);
			bucket.head = 0;
		}
	} else if (idx > head) {
		list.splice(idx, 1);
		if (bucket.head >= list.length) tail.byConv.delete(line.conv);
	}
}
function syncTail(file: string): { tail?: Tail; partial?: HubEvent } {
	if (!existsSync(file)) {
		tails.delete(file);
		return {};
	}
	const { size, ino, mtimeMs } = statSync(file);
	const windowStart = Math.max(0, size - HISTORY_TAIL);
	const kept = (start: number) => windowStart === 0 || start > windowStart;
	let tail = tails.get(file);
	const rewritten = tail && (tail.ino !== ino || size < tail.size || (size === tail.size && mtimeMs !== tail.mtime));
	if (!tail || rewritten || tail.size < windowStart) tail = { ino, size: windowStart, mtime: mtimeMs, lines: [], linesHead: 0, byConv: new Map(), sentCounts: new Map() };
	tail.mtime = mtimeMs;
	tails.set(file, tail);
	let partial: HubEvent | undefined;
	let mutated = false;
	if (size > tail.size) {
		const from = tail.size;
		const buf = Buffer.alloc(size - from);
		const fd = openSync(file, "r");
		try {
			readSync(fd, buf, 0, buf.length, from);
		} finally {
			closeSync(fd);
		}
		let at = 0;
		for (let nl = buf.indexOf(10); nl !== -1; at = nl + 1, nl = buf.indexOf(10, at)) {
			if (!kept(from + at)) continue;
			const event = parsed(buf.toString("utf8", at, nl));
			if (!event) continue;
			const line: Line = { start: from + at, event };
			tail.lines.push(line);
			indexLine(tail, line);
			mutated = true;
		}
		tail.size = from + at;
		if (at < buf.length && kept(from + at)) partial = parsed(buf.toString("utf8", at));
	}
	let evicted = false;
	while (tail.linesHead < tail.lines.length && !kept(tail.lines[tail.linesHead]!.start)) {
		unindexLine(tail, tail.lines[tail.linesHead++]!);
		mutated = true;
		evicted = true;
	}
	if (evicted) tail.answeredCache = undefined;
	if (tail.linesHead >= TAIL_COMPACT_AT && tail.linesHead * 2 >= tail.lines.length) {
		tail.lines = tail.lines.slice(tail.linesHead);
		tail.linesHead = 0;
	}
	if (mutated) tail.eventsCache = undefined;
	return { tail, partial };
}
function tailEventsView(file: string): readonly HubEvent[] {
	const { tail, partial } = syncTail(file);
	if (!tail) return [];
	if (!tail.eventsCache) {
		const out: HubEvent[] = [];
		for (let i = tail.linesHead; i < tail.lines.length; i++) out.push(tail.lines[i]!.event);
		tail.eventsCache = out;
	}
	return partial ? [...tail.eventsCache, partial] : tail.eventsCache;
}
export function tailEvents(file: string): HubEvent[] {
	return [...tailEventsView(file)];
}

// Ids of the owner messages the outbox log shows as answered, from its tail: the `answered` delivery state of a message (what
// the owner sees, also for the other messages of a burst or ones a reply_to-less answer settled) and the reply_to of the
// orchestrator's `out` events (a gateway notice replying to a message did not answer it).
export function answeredIds(): string[] {
	const { tail, partial } = syncTail(paths.outbox);
	if (!tail) return [];
	if (!tail.answeredCache) {
		const out: string[] = [];
		for (let i = tail.linesHead; i < tail.lines.length; i++) collectAnswered(tail.lines[i]!.event, out);
		tail.answeredCache = out;
	}
	if (!partial) return [...tail.answeredCache];
	const out = [...tail.answeredCache];
	collectAnswered(partial, out);
	return out;
}

// The owner message with this id (a web `mid` or a Discord message id): the live ring first, then the inbox tail. A reply_to
// names it, so a late answer can quote it (hub/outbound.ts). `conv`: the conversation it was written in.
export function ownerMessage(id: string): { text: string; ts: string; author?: string; conv: string; notOwner?: true } | undefined {
	const is = (e: HubEvent) => (e.kind === "message" || e.kind === "lane_message") && (e.mid === id || e.message_id === id);
	const e = recent.findLast(is) ?? tailEventsView(paths.inbox).findLast(is);
	return e ? { text: String(e.text ?? ""), ts: e.ts, ...(typeof e.author === "string" ? { author: e.author } : {}), conv: eventTarget(e) ?? "main", ...(ownerWrote(e) ? {} : { notOwner: true as const }) } : undefined;
}
/** Did the owner himself write in conversation `conv`, after his message `id` of `ts`, a message that was answered already (its "answered" delivery; the live ring and the
 * log tails; another computer's or an agent's do not count)? An answer naming `id` then comes after he moved on. A newer one still
 * waiting, or read by the running turn, does not count: it is not answered before this answer is. */
export function ownerAnsweredSince(conv: string, id: string, ts: string): boolean {
	const at = Date.parse(ts);
	const mine = (e: HubEvent) => (e.kind === "message" || e.kind === "lane_message") && (typeof e.mid === "string" || typeof e.message_id === "string") && ownerWrote(e) && (eventTarget(e) ?? "main") === conv && (e.mid ?? e.message_id) !== id && Date.parse(e.ts) >= at;
	const ids = new Set<string>();
	for (const e of recent) if (mine(e)) ids.add(String(e.mid ?? e.message_id));
	for (const e of tailEventsView(paths.inbox)) if (mine(e)) ids.add(String(e.mid ?? e.message_id));
	const answered = (e: HubEvent) => e.kind === "delivery" && e.state === "answered" && typeof e.ref === "string" && ids.has(e.ref);
	return ids.size > 0 && (recent.some(answered) || tailEventsView(paths.outbox).some(answered));
}

export function answeredSince(target: string, at: number, replyTo?: string): boolean {
	return tailEventsView(paths.outbox).some(e => e.kind === "out" && e.source === "orchestrator" && e.target === target && !e.update_key && !e.direct_lane && (!e.reply_to || (replyTo !== undefined && e.reply_to === replyTo)) && Date.parse(String(e.ts)) > at);
}

export function recentOwnerMessages(): { target: string; replyTo?: string; at: number }[] {
	return tailEventsView(paths.inbox).flatMap(e => {
		const at = Date.parse(String(e.ts));
		if (e.kind !== "message" || typeof e.channel !== "string" || Number.isNaN(at) || /^\s*[/!]/.test(String(e.text ?? ""))) return [];
		const replyTo = e.message_id ?? e.mid;
		return [{ target: e.channel, replyTo: typeof replyTo === "string" ? replyTo : undefined, at }];
	});
}

export function sentFiles(): ReadonlySet<string> {
	const found = new Set<string>();
	for (const file of [paths.outbox, paths.inbox]) {
		const { tail, partial } = syncTail(file);
		if (tail) for (const p of tail.sentCounts.keys()) found.add(p);
		if (partial && typeof partial.text === "string" && partial.text.includes("[file]")) for (const p of fileLinePaths(partial.text)) found.add(p);
	}
	return found;
}

function conversationEvents(target: string, before?: string): HubEvent[] {
	const conv = target === "web" ? "main" : FIXED_CONV.exec(target)?.[1] ?? target;
	const side = (file: string): HubEvent[] => {
		const { tail, partial } = syncTail(file);
		const bucket = tail?.byConv.get(conv);
		let list = bucket ? (bucket.head ? bucket.list.slice(bucket.head) : bucket.list) : [];
		if (partial && typeof partial.ts === "string" && eventTarget(partial) === conv) insertSorted((list = [...list]), partial);
		return before ? list.filter(e => e.ts < before) : list;
	};
	const inbox = side(paths.inbox), outbox = side(paths.outbox);
	let all: HubEvent[] = [];
	for (let i = 0, j = 0; i < inbox.length || j < outbox.length; ) all.push(j >= outbox.length || (i < inbox.length && inbox[i]!.ts.localeCompare(outbox[j]!.ts) <= 0) ? inbox[i++]! : outbox[j++]!);
	// A post edited in place (update_key, e.g. a lane's worklog line) shows once, as its newest version.
	if (conv === "alert" || conv === "worklog") {
		const last = new Map<string, HubEvent>();
		for (const e of all) if (e.kind === "out" && typeof e.update_key === "string" && e.update_key) last.set(e.update_key, e);
		all = all.filter(e => !(e.kind === "out" && typeof e.update_key === "string" && e.update_key) || last.get(e.update_key) === e);
	}
	return all;
}
export function historyEvents(target: string, limit: number, before?: string): HubEvent[] {
	const conv = target === "web" ? "main" : FIXED_CONV.exec(target)?.[1] ?? target;
	if (conv === "alert" || conv === "worklog") return conversationEvents(target, before).slice(-limit).map(e => withWorklogKind(shownEvent(e)));
	const side = (file: string): { list: readonly HubEvent[]; lo: number } => {
		const { tail, partial } = syncTail(file);
		const bucket = tail?.byConv.get(conv);
		const hasPartial = Boolean(partial && typeof partial.ts === "string" && eventTarget(partial) === conv);
		if (!hasPartial) return bucket ? { list: bucket.list, lo: bucket.head } : { list: [], lo: 0 };
		const copy = bucket ? bucket.list.slice(bucket.head) : [];
		insertSorted(copy, partial!);
		return { list: copy, lo: 0 };
	};
	const inbox = side(paths.inbox), outbox = side(paths.outbox);
	let i = inbox.list.length - 1, j = outbox.list.length - 1;
	if (before) {
		while (i >= inbox.lo && inbox.list[i]!.ts >= before) i--;
		while (j >= outbox.lo && outbox.list[j]!.ts >= before) j--;
	}
	const picked: HubEvent[] = [];
	while (picked.length < limit && (i >= inbox.lo || j >= outbox.lo)) {
		picked.push(j < outbox.lo || (i >= inbox.lo && inbox.list[i]!.ts.localeCompare(outbox.list[j]!.ts) > 0) ? inbox.list[i--]! : outbox.list[j--]!);
	}
	picked.reverse();
	return picked.map(e => withWorklogKind(shownEvent(e)));
}
// A page that need not touch what the page already has: `around` centres it on one message (its mid, message_id or ts), `after` starts it past a ts.
// `at` is the ts of the `around` message (no `at`: the window of history does not hold it), `prev` and `next` the ts just outside the page, absent at
// an end of the conversation, so the web can tell whether the page meets what it has (web/js/13-data.js chatMerge).
export function historyPage(target: string, limit: number, where: { around: string } | { after: string }): { events: HubEvent[]; at?: string; prev?: string; next?: string } {
	const all = conversationEvents(target);
	const hit = "around" in where ? all.findIndex(e => e.mid === where.around || e.message_id === where.around || e.ts === where.around) : -1;
	if ("around" in where && hit < 0) return { events: [] };
	const after = "after" in where ? all.findIndex(e => e.ts > where.after) : -1;
	const lo = "around" in where ? Math.max(0, hit - (limit >> 1)) : after < 0 ? all.length : after;
	return { events: all.slice(lo, lo + limit).map(e => withWorklogKind(shownEvent(e))), at: all[hit]?.ts, prev: all[lo - 1]?.ts, next: all[lo + limit]?.ts };
}

// The conversations whose history holds a message stored at exactly `at`: where a notice or work row points when it names the wrong conversation
// (a row stored before the producer named it, a session that has ended). Read from the parsed log tails, only when the page did not find the message where the row said.
export function locateMessage(at: string): string[] {
	const found = new Set<string>();
	for (const list of [tailEventsView(paths.inbox), tailEventsView(paths.outbox)]) {
		for (const e of list) {
			const t = e.ts === at && e.kind !== "delivery" ? eventTarget(e) : undefined;
			if (t) found.add(t);
		}
	}
	return [...found].filter(t => conversationEvents(t).some(e => e.ts === at));
}

export function sseResponse(lastId?: string | null, signal?: AbortSignal): Response {
	let controller: ReadableStreamDefaultController<string>;
	const stream = new ReadableStream<string>({
		start(c) {
			controller = c;
			const missed = lastId ? replayAfter(lastId) : null;
			// One chunk, so a long replay does not count as an unread backlog. With nothing missed a comment still goes out: the browser reports the stream open only once a byte arrives.
			if (missed) c.enqueue(missed.join("") || ": open\n\n");
			else c.enqueue(`id: ${lastEventId()}\nevent: reset\ndata: {}\n\n`);
			subscribers.set(c, { signal, live: signal && liveOf.get(signal), seen: Date.now() });
			// One shared ping for all clients, alive only while there is one; it also closes the streams nobody vouches for.
			if (!pingTimer) {
				pingTimer = setInterval(() => { sweepStale(); for (const sub of subscribers.keys()) push(sub, ": ping\n\n"); }, 25_000);
				pingTimer.unref?.();
				trackTimer("sse ping", pingTimer);
			}
		},
		cancel() {
			drop(controller);
		},
	});
	if (signal?.aborted) drop(controller!);
	else signal?.addEventListener("abort", () => drop(controller), { once: true });
	return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" } });
}
