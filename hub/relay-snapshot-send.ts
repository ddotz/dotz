import { readFileSync } from "node:fs";
import { writeAtomic } from "./config.ts";
import type { SelfChatConfig } from "./jandi-selfchat.ts";
import { selfChatReady } from "./jandi-selfchat.ts";
import type { Monitor } from "./monitors.ts";
import type { Notice } from "./notices-types.ts";
import { msg } from "./i18n.ts";
import { encodeHistory, type History } from "./relay-history.ts";
import { encodeList, type FullList, type Watch, withList } from "./relay-list.ts";
import type { Act } from "./relay-live.ts";
import { type ActStore, createLiveSender, type LiveNow, type LiveSenderDeps } from "./relay-live-send.ts";
import { encodeDetail, type ProjectAsk, type ProjectCreate, type ProjectDetail, type ProjectWrite } from "./relay-project.ts";
import { commandName, READING_COMMANDS } from "./relay-reply.ts";
import { encodeSettings, type SettingsAsk, type SettingsSet, type SettingsValues } from "./relay-settings.ts";
import { LINK_RE, chatTag, decodeSnapshot, encodeSnapshot, projectTag, normalizeProjects, normalizeSnapshot, type ProjectFrom, type ProjectState, type Snapshot, snapshotChanged } from "./relay-snapshot.ts";

// The sending side of hub/relay-snapshot.ts: a computer reached only through the JANDI self chat (hub/jandi-peers.ts) posts a short summary of itself into
// its status room (`status_room_id`, a private topic only the owner is in, out of the chat the owner reads; without one, the self chat as before) when it changed (at most every 30 minutes, and once in 6 hours even when it did not), so the computer that reads the room can show it.
// Off unless the owner switched `share_status` on. buildSnapshot is pure; the sender takes everything else (config, clock, post, store) as arguments.

export const MIN_GAP_MS = 30 * 60_000;
export const HEARTBEAT_MS = 6 * 60 * 60_000;
export const TICK_MS = 2 * 60_000;
/** While a reader has a screen of this computer open (it said so within WATCH_MS), a change goes out this soon after the last post. */
export const LIVE_GAP_MS = 60_000;
/** While one looks that knows the live line (hub/relay-live.ts), it counts as looking this long, and the ticks come this often. */
export const LOOK_MS = 15 * 60_000;
export const LIVE_TICK_MS = 10_000;
export const FIRST_TICK_MS = 30_000;
/** A project's detail is answered at most once a minute per project, unless the request is a write. */
export const DETAIL_GAP_MS = 60_000;
/** A project the reader asked about within this long is still on its screen: a new report of it re-posts the detail on the next tick. */
export const WATCH_MS = 10 * 60_000;

/** What the builder reads, already collected (the caller owns where it comes from). Only the fields named in buildSnapshot are ever copied. */
export type SnapshotSources = {
	/** `target`: the project's own conversation (`ch:<id>` or `lane:<name>`, hub/custom.ts projectChat); only its tag is copied. */
	projects: Array<{ key: string; name: string; note?: string; live?: number; target?: string; state?: ProjectState; from?: ProjectFrom }>;
	more?: number;
	/** laneSummary() rows (hub/laneviews.ts) with `lastReportAt` added. */
	sessions: Array<Record<string, unknown>>;
	monitors: Monitor[];
	todos: { open: number; items: string[] };
	notices: Array<Pick<Notice, "tone" | "title" | "updated"> & { at?: string }>;
};

/** One project's screen as this computer draws it (hub/custom.ts projectDetailView, its lanes with their title and question added). Only the fields named in buildDetail are copied. */
export type DetailSources = {
	name: string;
	purpose?: string;
	pinned?: boolean;
	/** It has a work channel, so a delete removes it (hub/projectdelete.ts); one without is hidden instead. */
	channel?: boolean;
	state?: ProjectState;
	info?: { summary?: string; next?: string[]; blocked?: string[] };
	lanes: Array<Record<string, unknown>>;
	results: Array<Record<string, unknown>>;
	threads: Array<{ name: string }>;
};

const plain = (s: unknown): string | undefined => (typeof s === "string" ? s.replace(LINK_RE, "…") : undefined);
const text = (s: unknown): string | undefined => (typeof s === "string" && s ? s : undefined);

export const projectRows = (list: SnapshotSources["projects"]): Snapshot["projects"] =>
	list.map(p => ({ key: p.key, name: p.name, ...(p.note ? { note: plain(p.note) } : {}), ...(p.live ? { live: p.live } : {}), ...(p.target ? { chat: chatTag(p.target) } : {}), tag: projectTag(p.key), ...(p.state ? { state: p.state } : {}), ...(p.from ? { from: p.from } : {}) }));

/** The ones the owner has to know of come first: a long list is cut from its end. */
const failing = (m: Monitor): boolean => m.last_result === "fail" || m.connection === "disconnected";
/** The raw snapshot of these sources; encodeSnapshot / normalizeSnapshot clean and cut it. No path, address, id of a channel or token field is copied. */
export function buildSnapshot(src: SnapshotSources, now: number): Snapshot {
	const live = (s: Record<string, unknown>) => s.live === true;
	const sessions = [...src.sessions].sort((a, b) => Number(live(b)) - Number(live(a)));
	return {
		v: 1,
		at: now,
		projects: projectRows(src.projects),
		sessions: sessions.map(s => ({
			name: String(s.name ?? ""),
			...(text(s.title) ? { title: plain(s.title) } : {}),
			status: String(s.status ?? ""),
			live: live(s),
			...(s.waiting ? { waiting: true } : {}),
			...(text(s.lastReportAt) ?? text(s.startedAt) ? { at: text(s.lastReportAt) ?? text(s.startedAt) } : {}),
			...(live(s) && text(s.name) ? { chat: chatTag(`lane:${s.name}`) } : {}),
		})),
		monitors: [...src.monitors].sort((a, b) => Number(failing(b)) - Number(failing(a))).map(m => ({
			name: plain(m.name) ?? "",
			kind: m.kind,
			...(m.last_result ? { result: m.last_result } : {}),
			...(m.paused ? { paused: true } : {}),
			...(m.connection ? { conn: m.connection } : {}),
			...(m.last_run ? { last: m.last_run } : {}),
			...(m.next_run ? { next: m.next_run } : {}),
			...(m.last_summary ? { summary: plain(m.last_summary) } : {}),
		})),
		todos: { open: src.todos.open, items: src.todos.items.map(t => plain(t) ?? "") },
		notices: src.notices.map(n => ({ at: n.at ?? n.updated ?? "", tone: n.tone ?? "", title: plain(n.title) ?? "" })),
		...(typeof src.more === "number" && Number.isFinite(src.more) && src.more > 0 ? { more: Math.floor(src.more) } : {}),
		detail: true,
		manage: true,
		settings: true,
		list: true,
		live: true,
	};
}

/** The raw detail of one project; encodeDetail / normalizeDetail clean and cut it. A live session first; of the results only the reports' heads. */
export function buildDetail(src: DetailSources, now: number): ProjectDetail {
	const live = (s: Record<string, unknown>) => s.live === true;
	const lines = (v: string[] | undefined) => (v ?? []).map(t => plain(t) ?? "");
	return {
		v: 1,
		at: now,
		name: src.name,
		...(src.purpose ? { purpose: plain(src.purpose) } : {}),
		...(src.pinned ? { pinned: true as const } : {}),
		...(src.channel ? { channel: true as const } : {}),
		...(src.state ? { state: src.state } : {}),
		...(src.info?.summary ? { summary: plain(src.info.summary) } : {}),
		next: lines(src.info?.next),
		blocked: lines(src.info?.blocked),
		sessions: [...src.lanes].sort((a, b) => Number(live(b)) - Number(live(a))).map(l => ({
			name: String(l.name ?? ""),
			...(text(l.name) ? { chat: chatTag(`lane:${l.name}`) } : {}),
			...(text(l.title) ? { title: plain(l.title) } : {}),
			status: String(l.status ?? ""),
			live: live(l),
			...(l.waiting ? { waiting: true as const } : {}),
			...(l.waiting && text(l.ask) ? { ask: plain(l.ask) } : {}),
			...(text(l.line) ? { line: plain(l.line) } : {}),
			...(text(l.tone) ? { tone: text(l.tone) } : {}),
			...(text(l.finishedAt) ? { at: text(l.finishedAt) } : {}),
		})),
		reports: src.results.filter(r => r.kind === "report").map(r => ({ ...(text(r.lane) ? { lane: text(r.lane) } : {}), at: String(r.at ?? ""), ...(text(r.tone) ? { tone: text(r.tone) } : {}), title: plain(r.title) ?? "" })),
		threads: src.threads.map(t => ({ name: plain(t.name) ?? "" })),
	};
}
const newestReport = (d: ProjectDetail) => d.reports.reduce((m, r) => Math.max(m, Date.parse(r.at) || 0), 0);

type Sent = { sentAt: number; snap: Snapshot };
export type SnapshotStore = { load(): Sent | undefined; save(v: Sent): void };

/** The last sent snapshot and when, in one small file, so a restart does not post an unchanged one again. */
export function snapshotFileStore(file: string): SnapshotStore {
	return {
		load() {
			try {
				const v = JSON.parse(readFileSync(file, "utf8")) as { sentAt?: unknown; snap?: unknown };
				const snap = normalizeSnapshot(v.snap);
				return typeof v.sentAt === "number" && snap ? { sentAt: v.sentAt, snap } : undefined;
			} catch {
				return undefined;
			}
		},
		save: v => writeAtomic(file, `${JSON.stringify(v)}\n`, 0o600),
	};
}

export type SnapshotSenderDeps = {
	config: () => SelfChatConfig | undefined;
	/** The raw snapshot now, or undefined while there is nothing to read from yet. */
	build: () => Snapshot | undefined | Promise<Snapshot | undefined>;
	/** The screen of the project with conversation tag `tag`, or undefined for a tag that is none of this computer's projects. */
	detail?: (tag: string) => DetailSources | undefined | Promise<DetailSources | undefined>;
	/** Applies one write to that project through the project screen's own check (PUT /api/projects); throws its message when refused. */
	write?: (tag: string, field: ProjectWrite["field"], value: ProjectWrite["value"]) => void | Promise<void>;
	/** Makes a new project through POST /api/projects' own check (createProject); throws its message when refused. */
	create?: (ask: ProjectCreate) => unknown | Promise<unknown>;
	/** Deletes the project with tag `tag` through DELETE /api/projects' own check (deleteProject); throws its message when refused. */
	remove?: (tag: string, archive: boolean) => unknown | Promise<unknown>;
	/** Every project of this computer as a status row, for a reader whose status line could not hold them (hub/relay-list.ts). */
	projects?: () => Promise<Snapshot["projects"]>;
	/** This computer's settings that may cross the room (hub/relay-settings-source.ts). */
	settings?: () => Promise<SettingsValues>;
	/** Makes one change of them through the settings screen's own check; throws its message (with `tokens` when it only needs the owner's yes) when refused. */
	change?: (ask: SettingsSet) => Promise<void>;
	/** What runs and what is asked here, and one tap of the owner done (hub/relay-live-source.ts). */
	live?: () => LiveNow | Promise<LiveNow>;
	notices?: LiveSenderDeps["notices"];
	act?: LiveSenderDeps["act"];
	acts?: ActStore;
	/** What was said in the conversation with tag `tag`, or undefined for a tag of none. */
	history?: (tag: string) => Promise<History | undefined>;
	/** Posts `text` into JANDI room `room` (the status room, or the self chat when none is set). */
	post: (text: string, room: number) => Promise<void>;
	now: () => number;
	store: SnapshotStore;
	log?: (msg: string) => void;
};

export function createSnapshotSender(deps: SnapshotSenderDeps) {
	const log = deps.log ?? (() => {});
	let busy = false;
	// A project was made, renamed, described, pinned, hidden or deleted on request: the next tick posts the changed list without waiting out MIN_GAP_MS.
	let listChanged = false;
	let first: ReturnType<typeof setTimeout> | undefined;
	let every: ReturnType<typeof setInterval> | undefined;
	// Per project tag: when the reader last asked, when the detail last went out and the newest report it carried.
	const watched = new Map<string, { askedAt: number; sentAt: number; report: number }>();
	// Until when a reader is known to have a screen of this computer open; whether it lacks projects, or just changed one; and the list it was last sent.
	let liveUntil = 0;
	let listDue = false;
	let asked = false;
	let listSent = { at: 0, sig: "" };
	let listHeld: FullList | undefined;   // the full list the reader was last sent
	const told = new Map<string, number>();   // per conversation tag: when its history last went out
	const taps = createLiveSender({ live: deps.live, notices: deps.notices, act: deps.act, acts: deps.acts, now: deps.now, log });
	const live = () => deps.now() < liveUntil;
	const sharing = () => {
		const c = deps.config();
		return selfChatReady(c) && c.share_status && c.reply_prefix ? c : undefined;
	};

	/** Posts the detail of the project `tag` (with `error`, the reason a write was refused). False for a tag of no project. */
	async function postDetail(c: SelfChatConfig, tag: string, error?: string): Promise<boolean> {
		const src = await deps.detail?.(tag);
		if (!src) return false;
		const now = deps.now();
		const d = buildDetail(src, now);
		const body = encodeDetail(c.reply_prefix, tag, error ? { ...d, error } : d);
		if (!body) return false;
		// Marked sent before the post, so a request and the tick's re-post that overlap do not both post it.
		const w = watched.get(tag);
		watched.set(tag, { askedAt: w?.askedAt ?? now, sentAt: now, report: newestReport(d) });
		await deps.post(body, c.status_room_id ?? c.room_id);
		return true;
	}

	/** The project list changed on request: posted now, the way the reader would see it on this computer's own screen. */
	async function listNow(): Promise<void> {
		listChanged = asked = true;
		await tick();
	}

	/** A new project asked for in the self chat (untagged): made through createProject, then the list goes out at once; a refused one is answered in the
	 *  self chat with the reason, where the reader shows that computer's chat. */
	async function create(c: SelfChatConfig, ask: ProjectCreate): Promise<void> {
		try {
			if (!deps.create) throw new Error("no create here");
			await deps.create(ask);
		} catch (e) {
			await deps.post(`${c.reply_prefix} ${msg().relay.create_failed(ask.title, (e as Error)?.message || "refused")}`, c.room_id);
			return;
		}
		await listNow();
	}

	/** The owner's request about one project (hub/relay-project.ts), read from the self chat: a get is answered at most once a minute, a write is applied
	 *  and answered at once, a new project (no tag) or a delete changes the list that goes out next. A tag of none of this computer's projects is neither
	 *  answered nor written. Never throws. */
	async function answer(tag: string, ask: ProjectAsk): Promise<void> {
		try {
			const c = sharing();
			if (!c || !deps.detail) return;
			if (ask.op === "create") return await create(c, ask);
			const now = deps.now();
			const w = watched.get(tag);
			if (ask.op === "get") {
				if (w) w.askedAt = now;
				if (w && now - w.sentAt < DETAIL_GAP_MS) return;
				if (!(await postDetail(c, tag))) log("jandi: a project detail was asked for a tag of no project here");
				return;
			}
			if (!(await deps.detail(tag))) {
				log("jandi: a project write for a tag of no project here was refused");
				return;
			}
			let error: string | undefined;
			try {
				if (ask.op === "delete") {
					if (!deps.remove) throw new Error("no delete here");
					await deps.remove(tag, ask.archive);
				} else {
					if (!deps.write) throw new Error("no write here");
					await deps.write(tag, ask.field, ask.value);
				}
			} catch (e) {
				error = (e as Error)?.message || "refused";
			}
			const gone = !error && (ask.op === "delete" || ask.field === "hidden");
			if (gone) {
				watched.delete(tag);
				await listNow();
				return;
			}
			await postDetail(c, tag, error);
			// The next steps are not in the list; a name, purpose or pin is.
			if (!error && ask.op === "set" && ask.field !== "next") await listNow();
		} catch (e) {
			log(`jandi: project detail not sent (${(e as Error)?.message || "error"})`);
		}
	}

	/** The owner's request about this computer's settings, read from the self chat: a change is made first, then the values as they now are go out with the
	 *  request's id and, when it was not made, the reason. One that is not on the list (`ask` missing) is refused the same way. Never throws. */
	async function answerSettings(id: string, ask: SettingsAsk | undefined): Promise<void> {
		try {
			const c = sharing();
			if (!c || !deps.settings || !deps.change) return;
			let refused: { error?: string; force?: number } = {};
			if (!ask) refused = { error: msg().relay.settings_refused };
			else if (ask.op === "set")
				try {
					await deps.change(ask);
				} catch (e) {
					refused = { error: (e as Error)?.message || "refused", force: (e as { tokens?: number })?.tokens };
				}
			const body = encodeSettings(c.reply_prefix, { v: 1, at: deps.now(), re: id, ...(await deps.settings()), ...refused });
			if (body) await deps.post(body, c.status_room_id ?? c.room_id);
		} catch (e) {
			log(`jandi: settings not sent (${(e as Error)?.message || "error"})`);
		}
	}

	/** A reader has a screen of this computer open: what changed goes out now, and every project when it lacks some. Never throws. */
	async function watch(w: Watch): Promise<void> {
		if (!sharing()) return;
		if (w.live) taps.looks(w.notices);
		liveUntil = deps.now() + (w.live ? LOOK_MS : WATCH_MS);
		listDue ||= w.list;
		listChanged ||= !w.live;   // the live line says itself when it is due
		await tick();
	}

	/** The owner's tap on the reader's screen (hub/relay-live.ts): done once, and how it ended goes out at once, with what changed unless it only asked for something to see. Never throws. */
	async function act(id: string, a: Act | undefined): Promise<void> {
		const c = sharing(), said = c && (await taps.take(c.reply_prefix, id, a));
		if (!c || !said) return;
		for (const line of said) await deps.post(line, c.status_room_id ?? c.room_id).catch(e => log(`jandi: the answer to a request was not sent (${(e as Error)?.message || "error"})`));
		taps.looks();
		liveUntil = Math.max(liveUntil, deps.now() + WATCH_MS);
		listChanged ||= !said.length || (a?.action === "command" && !READING_COMMANDS.includes(commandName(a.text) ?? ""));
		await tick();
	}
	/** What was said in one conversation, for a reader who opened it: at most once a minute each. Never throws. */
	async function history(tag: string): Promise<void> {
		try {
			const c = sharing(), now = deps.now();
			for (const [k, at] of told) if (now - at >= DETAIL_GAP_MS) told.delete(k);
			if (!c || now - (told.get(tag) ?? -Infinity) < DETAIL_GAP_MS) return;
			const h = await deps.history?.(tag);
			if (!h) return log("jandi: a conversation was asked for a tag of none here");
			told.set(tag, now);
			await deps.post(encodeHistory(c.reply_prefix, tag, h), c.status_room_id ?? c.room_id);
		} catch (e) {
			log(`jandi: conversation not sent (${(e as Error)?.message || "error"})`);
		}
	}

	/** What the reader holds after the status line of `snap` and the last full list, or undefined when it lacks projects this computer cannot name. */
	function held(c: SelfChatConfig, snap: Snapshot): Snapshot | undefined {
		const line = encodeSnapshot(c.reply_prefix, snap), s = line && decodeSnapshot(line.slice(c.reply_prefix.length));
		return s && ((!s.more && !s.cut) || listHeld || !deps.projects) ? withList(s, listHeld) : undefined;
	}
	async function sendList(c: SelfChatConfig, all: Snapshot["projects"]): Promise<void> {
		const at = deps.now(), room = c.status_room_id ?? c.room_id;
		for (const line of encodeList(c.reply_prefix, at, all)) {
			taps.allowance.take(true);
			await deps.post(line, room);
		}
		listHeld = { at, projects: all };
		listDue = false;
	}
	/** While a reader that knows the live line looks: that one line when it is due, a new status line (and the full list, when it holds less) only when the reader
	 *  has none, it is 6 hours old, or too much changed for one line. */
	async function liveTick(c: SelfChatConfig, snap: Snapshot, forced: boolean): Promise<void> {
		const room = c.status_room_id ?? c.room_id, last = deps.store.load(), all = deps.projects ? normalizeProjects(await deps.projects()) : snap.projects;
		const here: Snapshot = { ...snap, projects: all, more: undefined };
		const postNotices = async (first: boolean): Promise<void> => {
			const notices = await taps.notices(c.reply_prefix, first);
			if (!notices) return;
			await deps.post(notices.text, room);
			notices.sent();
		};
		if (listDue && last) await sendList(c, all);
		if (!forced) await postNotices(true);
		const old = !last || deps.now() - last.sentAt >= HEARTBEAT_MS;
		let base = old ? undefined : held(c, last.snap);
		let line = base ? await taps.next(c.reply_prefix, base, here, forced) : "full";
		if (line === "full") {
			const body = encodeSnapshot(c.reply_prefix, snap);
			if (!body || !taps.allowance.take(forced || !last)) return;
			await deps.post(body, room);
			deps.store.save({ sentAt: deps.now(), snap });
			const s = decodeSnapshot(body.slice(c.reply_prefix.length));
			if (s?.more || s?.cut) await sendList(c, all);
			base = held(c, snap)!;
			line = await taps.next(c.reply_prefix, base, here, true);
		}
		if (line && line !== "full") {
			await deps.post(line.text, room);
			line.sent();
		}
		await postNotices(false);
	}
	/** Every project over more lines, when the status line `body` leaves some or their notes out: once for a reader that lacks them, then when one changed (at once when the reader asked for the change). */
	async function postList(c: SelfChatConfig, body: string): Promise<void> {
		const sent = decodeSnapshot(body.slice(c.reply_prefix.length));
		if (!deps.projects || !live() || (!sent?.more && !sent?.cut)) return;
		// A change of a project the status line does carry has gone out with it; only what it leaves out is worth the extra lines.
		const at = deps.now(), all = await deps.projects(), here = new Set(sent.projects.map(p => p.key)), sig = JSON.stringify([all.map(p => p.key), all.filter(p => !here.has(p.key))]);
		if (!listDue && !asked && (sig === listSent.sig || at - listSent.at < LIVE_GAP_MS)) return;
		for (const line of encodeList(c.reply_prefix, at, all)) await deps.post(line, c.status_room_id ?? c.room_id);
		listDue = asked = false;
		listSent = { at, sig };
	}

	/** The projects the reader has on screen whose newest report is newer than the one last posted: their detail once more. */
	async function refreshWatched(c: SelfChatConfig): Promise<void> {
		const now = deps.now();
		for (const [tag, w] of [...watched]) {
			if (now - w.askedAt > WATCH_MS) {
				watched.delete(tag);
				continue;
			}
			try {
				const src = await deps.detail?.(tag);
				if (!src) {
					watched.delete(tag);
					continue;
				}
				if (newestReport(buildDetail(src, now)) > w.report && now - w.sentAt >= DETAIL_GAP_MS) await postDetail(c, tag);
			} catch (e) {
				log(`jandi: project detail not re-sent (${(e as Error)?.message || "error"})`);
			}
		}
	}

	/** Posts when the switch is on and a snapshot changed (30 minutes after the last post at the earliest, one minute while a reader looks) or 6 hours passed, and re-posts the detail of a
	 *  project on the reader's screen whose session just reported. Never throws. */
	async function tick(): Promise<void> {
		if (busy) return;
		busy = true;
		// Taken before the list is read, so a change asked for while this tick runs keeps its flag for the next one.
		const forced = listChanged;
		listChanged = false;
		try {
			const c = sharing();
			if (!c) return;
			await refreshWatched(c);
			const raw = await deps.build();
			// The cleaned, cut-to-limits form is what is compared and kept: a change past a list's limit is not a change the reader sees.
			const snap = raw && normalizeSnapshot(raw);
			if (!snap) return;
			if (live() && taps.reader()) return await liveTick(c, snap, forced);
			const now = deps.now();
			const last = deps.store.load();
			const since = last ? now - last.sentAt : Infinity;
			const body = encodeSnapshot(c.reply_prefix, snap);
			if (!body) return;
			const early = since < (live() ? LIVE_GAP_MS : MIN_GAP_MS) && !forced;
			if (!last || (!early && (since >= HEARTBEAT_MS || snapshotChanged(last.snap, snap)))) {
				await deps.post(body, c.status_room_id ?? c.room_id);
				deps.store.save({ sentAt: now, snap });
			}
			await postList(c, body);
		} catch (e) {
			if (forced) listChanged = true;
			log(`jandi: status snapshot not sent (${(e as Error)?.message || "error"})`);
		} finally {
			busy = false;
		}
	}

	function stop(): void {
		if (first) clearTimeout(first);
		if (every) clearInterval(every);
		first = every = undefined;
	}

	/** The first tick comes after 30 seconds, then one every 2 minutes, every 10 seconds while a reader has a screen of this computer open. */
	function start(): void {
		stop();
		let n = 0;
		first = setTimeout(() => {
			void tick();
			every = setInterval(() => void (++n % (TICK_MS / LIVE_TICK_MS) === 0 || live() ? tick() : undefined), LIVE_TICK_MS);
			every.unref?.();
		}, FIRST_TICK_MS);
		first.unref?.();
	}

	/** The owner wrote to this computer: his turn's start and end may be told however many lines went out before. */
	const heard = (): void => taps.allowance.add(2);

	return { tick, answer, answerSettings, watch, act, history, heard, start, stop };
}
