import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cfg, DATA_DIR, expand, log, NAME, writeAtomic } from "./config.ts";
import type { Attach } from "./discord-files.ts";
import { type Body, buildPayloads, noEmoji } from "./discord-format.ts";
import { msg } from "./i18n.ts";
import { threadTitle } from "./threads.ts";

export type Thread = { parent: string; name: string };
export type Channels = {
	category?: string;
	workCategory?: string;
	chat?: string;
	worklog?: string;
	alert?: string;
	brief?: string;
	adopted?: string[];
	dm?: string;
	lanes: Record<string, string>;
	homes: Record<string, string>;
	work: Record<string, string>;
	local?: string[];
	localNext?: number;
	threads: Record<string, Thread>;
	archiveAt: Record<string, number>;
};
export type ThreadState = "working" | "waiting" | "done";
export type LaneRecords = {
	read: (lane: string) => { channel?: string; home?: string; title?: string; web?: boolean } | undefined;
	remember: (lane: string, channel: string | undefined, home?: string) => void;
};
export type LaneSpot = { kind: "web" } | { kind: "channel" } | { kind: "thread"; parent: string; fromMessage?: string } | { kind: "adopt"; thread: string; parent: string };

const AVATAR_MARK = join(DATA_DIR, "identity", ".avatar-applied");
const ARCHIVE_DELAY_MS = 3600_000;
const TOPIC_TAG = "dotz:";
const LIGHT: Record<ThreadState, string> = { working: "🟡", waiting: "🔴", done: "🟢" };

const textName = (s: string) => s.toLowerCase().replace(/\s+/g, "-");
const fixedNames = () => {
	const n = msg().channelNames;
	return { chat: n.chat, alert: n.alert, worklog: n.worklog } as const;
};
const categoryName = () => String(cfg.discord?.category || NAME);
const workCategoryName = () => String(cfg.discord?.work_category || msg().channelNames.workCategory(NAME));
const scrub = (s: string) => noEmoji(s).replace(/[┃|]/g, " ").replace(/\s+/g, " ").trim();
const cleanName = (s: string) => scrub(s).slice(0, 90) || "work";
const threadName = (title: string, fallback?: string): string => threadTitle(title, fallback);

type DiscordOverwrite = { id: string; deny: string; allow: string };
type DiscordRole = { id: string; name?: string; tags?: { bot_id?: string } };
type DiscordChannel = { id: string; name?: string; type?: number; parent_id?: string | null; topic?: string | null; permission_overwrites?: DiscordOverwrite[] };

function isForeignChannel(c: DiscordChannel | undefined, me: { id: string; role?: string }): boolean {
	const topic = String(c?.topic ?? "");
	if (topic.startsWith(TOPIC_TAG) && topic.slice(TOPIC_TAG.length).split(/\s/)[0] !== me.id) return true;
	return !!me.role && (c?.permission_overwrites ?? []).some(o => o.id === me.role && (BigInt(o.deny) & (1n << 10n)) !== 0n);
}

async function keepChannelsPrivate(deps: Pick<DiscordChannelsDeps, "guild" | "channels" | "rest">, all: DiscordChannel[], adopted: Set<string>): Promise<void> {
	const VIEW = 1n << 10n;
	const me = (await deps.rest("GET", "/users/@me")) as { id: string };
	const others = ((await deps.rest("GET", `/guilds/${deps.guild}/roles`)) as DiscordRole[]).filter(r => r.tags?.bot_id && r.tags.bot_id !== me.id);
	if (!others.length) return;
	const cats = [deps.channels.category, deps.channels.workCategory].filter(Boolean) as string[];
	const byId = new Map(all.map(c => [String(c.id), c]));
	const own = cats.filter(id => !adopted.has(id));
	const laneIds = new Set(Object.values(deps.channels.lanes));
	const inside = all.filter(c => own.includes(String(c.parent_id)) || (cats.includes(String(c.parent_id)) && laneIds.has(String(c.id)))).map(c => String(c.id));
	const targets = new Set([...own, ...inside].filter(id => !adopted.has(id)));
	let changed = 0;
	for (const id of targets) {
		for (const role of others) {
			const ow = (byId.get(id)?.permission_overwrites ?? []).find(o => o.id === role.id);
			if (ow && (BigInt(ow.deny) & VIEW) === VIEW) continue;
			await deps.rest("PUT", `/channels/${id}/permissions/${role.id}`, { type: 0, deny: String((ow ? BigInt(ow.deny) : 0n) | VIEW), allow: String(ow ? BigInt(ow.allow) & ~VIEW : 0n) });
			changed++;
		}
	}
	if (changed) log(`discord: hid ${targets.size} channel(s) from ${others.map(r => r.name).join(", ")}`);
}

async function syncBotProfile(deps: Pick<DiscordChannelsDeps, "status" | "rest">): Promise<void> {
	if (!deps.status.enabled) return;
	const me = (await deps.rest("GET", "/users/@me")) as { username?: string };
	if (me.username !== NAME) {
		await deps.rest("PATCH", "/users/@me", { username: NAME }).then(
			() => log(`discord username set to ${NAME}`),
			e => log(`discord username not changed (Discord allows two changes per hour): ${e}`),
		);
	}
	const avatar = cfg.identity?.avatar ? expand(cfg.identity.avatar) : "";
	if (!avatar || !existsSync(avatar)) return;
	const bytes = readFileSync(avatar);
	const sha = createHash("sha256").update(bytes).digest("hex");
	if (existsSync(AVATAR_MARK) && readFileSync(AVATAR_MARK, "utf8").trim() === sha) return;
	const mime = avatar.toLowerCase().endsWith(".png") ? "image/png" : avatar.toLowerCase().endsWith(".gif") ? "image/gif" : "image/jpeg";
	const data = `data:${mime};base64,${bytes.toString("base64")}`;
	await deps.rest("PATCH", "/users/@me", { avatar: data });
	await deps.rest("PATCH", "/applications/@me", { icon: data }).catch(e => log(`app icon not changed: ${e}`));
	mkdirSync(dirname(AVATAR_MARK), { recursive: true });
	writeAtomic(AVATAR_MARK, `${sha}\n`);
	log(`discord avatar set from ${avatar}`);
}

export type DiscordChannelsDeps = {
	guild: string;
	channels: Channels;
	localIds: Set<string>;
	status: { enabled: boolean };
	save: () => void;
	rest: (method: string, path: string, body?: unknown, files?: Attach[]) => Promise<unknown>;
	post: (id: string, body: Body, reopen?: boolean, files?: Attach[]) => Promise<string>;
	resolve: (target: string) => string | undefined;
	threadParent: (parentId: string) => string | undefined;
	getLaneRecords: () => LaneRecords;
	onGone: (id: string) => void;
	onWork: () => void;
	onLaneRelease: (id: string, deleted: boolean) => void;
};

export function createDiscordChannels(deps: DiscordChannelsDeps) {
	const { guild, channels, localIds, status, save, rest, post, resolve, threadParent, getLaneRecords, onGone, onWork, onLaneRelease } = deps;
	const isWorkParent = (parent?: string) => !!parent && (parent === channels.category || parent === channels.workCategory);

	async function threadFromMessage(parentId: string, starter: string, name: string, fromMessage?: string): Promise<{ id: string; name: string }> {
		const mid = fromMessage ?? await post(parentId, buildPayloads(starter)[0]!).catch(e => {
			log(`discord: thread starter post failed in ${parentId}: ${e}`);
			return undefined;
		});
		const body = { name, auto_archive_duration: 10080 };
		const t = (mid ? await rest("POST", `/channels/${parentId}/messages/${mid}/threads`, body) : await rest("POST", `/channels/${parentId}/threads`, { ...body, type: 11 })) as { id: string; name: string };
		return { id: String(t.id), name: String(t.name) };
	}

	async function setLight(id: string, parentId: string, state: ThreadState): Promise<void> {
		const base = `/channels/${parentId}/messages/${id}/reactions`;
		for (const [s, e] of Object.entries(LIGHT)) if (s !== state) await rest("DELETE", `${base}/${encodeURIComponent(e)}/@me`).catch(() => undefined);
		await rest("PUT", `${base}/${encodeURIComponent(LIGHT[state])}/@me`).catch(e => log(`thread light ${state} failed on ${id}: ${e}`));
	}

	async function markDone(id: string, parentId: string): Promise<void> {
		await setLight(id, parentId, "done");
		channels.archiveAt[id] = Date.now() + ARCHIVE_DELAY_MS;
		save();
	}

	let archiveTimer: Timer | undefined;
	function startArchiveTimer(): void {
		if (archiveTimer) return;
		archiveTimer = setInterval(() => {
			const now = Date.now();
			for (const [id, at] of Object.entries(channels.archiveAt)) {
				if (at > now) continue;
				delete channels.archiveAt[id];
				save();
				void rest("PATCH", `/channels/${id}`, { archived: true }).catch(e => log(`discord: thread ${id} archive failed: ${e}`));
			}
		}, 60_000);
	}

	const notWork = new Set<string>();
	let selfMemo: Promise<{ id: string; role?: string }> | undefined;
	const selfInfo = () => (selfMemo ??= (async () => {
		const id = String(((await rest("GET", "/users/@me")) as { id: string }).id);
		const roles = (await rest("GET", `/guilds/${guild}/roles`).catch(() => [])) as DiscordRole[];
		return { id, role: roles.find(r => r.tags?.bot_id === id)?.id };
	})().catch(e => {
		selfMemo = undefined;
		throw e;
	}));

	const syncProfile = (): Promise<void> => syncBotProfile(deps);

	async function ensureChannels(): Promise<void> {
		if (!status.enabled) return;
		const all = (await rest("GET", `/guilds/${guild}/channels`)) as DiscordChannel[];
		const existing = new Map(all.map(c => [String(c.id), String(c.name)]));
		const parentOf = new Map(all.map(c => [String(c.id), c.parent_id ? String(c.parent_id) : ""]));
		const adopted = new Set(channels.adopted ?? []);
		const place = async (id: string, want: string, parent?: string, text = true) => {
			if (adopted.has(id)) return;
			const patch: Record<string, string> = {};
			if (existing.get(id) !== (text ? textName(want) : want)) patch.name = want;
			if (parent && parentOf.get(id) !== parent) patch.parent_id = parent;
			if (Object.keys(patch).length) await rest("PATCH", `/channels/${id}`, patch);
		};
		if (!channels.category || !existing.has(channels.category)) channels.category = ((await rest("POST", `/guilds/${guild}/channels`, { name: categoryName(), type: 4 })) as { id: string }).id;
		else await place(channels.category, categoryName(), undefined, false);
		if (workCategoryName() === categoryName()) channels.workCategory = channels.category;
		else if (!channels.workCategory || channels.workCategory === channels.category || !existing.has(channels.workCategory)) channels.workCategory = ((await rest("POST", `/guilds/${guild}/channels`, { name: workCategoryName(), type: 4 })) as { id: string }).id;
		else await place(channels.workCategory, workCategoryName(), undefined, false);
		const fixed = fixedNames();
		for (const [key, name] of Object.entries(fixed) as [keyof typeof fixed, string][]) {
			if (!channels[key] || !existing.has(channels[key]!)) channels[key] = ((await rest("POST", `/guilds/${guild}/channels`, { name, type: 0, parent_id: channels.category })) as { id: string }).id;
			else await place(channels[key]!, name, channels.category);
		}
		for (const [lane, id] of Object.entries(channels.lanes)) {
			if (channels.homes[lane]) continue;
			if (!existing.has(id)) delete channels.lanes[lane];
			else await place(id, existing.get(id)!, channels.workCategory);
		}
		for (const lane of Object.keys(channels.homes)) if (!channels.lanes[lane]) delete channels.homes[lane];
		if (channels.brief && !existing.has(channels.brief)) {
			log(`discord: brief channel ${channels.brief} is gone; the morning brief goes to chat`);
			delete channels.brief;
		}
		const me = await selfInfo().catch(() => undefined);
		const byId = new Map(all.map(c => [String(c.id), c]));
		for (const id of Object.keys(channels.work)) {
			if (localIds.has(id)) continue;
			if (!existing.has(id) || (me && isForeignChannel(byId.get(id), me))) {
				delete channels.work[id];
				onGone(id);
			} else channels.work[id] = existing.get(id)!;
		}
		for (const [id, t] of Object.entries(channels.threads)) if (!existing.has(t.parent)) delete channels.threads[id];
		save();
		onWork();
		startArchiveTimer();
		await keepChannelsPrivate(deps, all, adopted).catch(e => log(`discord: could not hide channels from other bots (needs administrator): ${e}`));
	}

	async function createThread(parent: string, name: string, starter?: string): Promise<{ id: string; name: string }> {
		const parentId = resolve(parent);
		if (!status.enabled || !parentId || !threadParent(parentId)) throw new Error(`threads can be made in chat or a work channel (ch:<id>), not ${parent}`);
		const full = threadName(name, starter);
		const t = await threadFromMessage(parentId, starter?.trim() || full, full);
		channels.threads[t.id] = { parent: parentId, name: t.name };
		save();
		return t;
	}

	async function classify(id: string): Promise<{ work: string } | { thread: string } | undefined> {
		if (channels.work[id]) return { work: channels.work[id] };
		if (channels.threads[id]) return { thread: channels.threads[id].name };
		if (notWork.has(id) || !channels.category) return undefined;
		const c = (await rest("GET", `/channels/${id}`).catch(() => undefined)) as DiscordChannel | undefined;
		if (c && (c.type === 11 || c.type === 12) && c.parent_id) {
			const parentKnown = threadParent(c.parent_id) || ("work" in ((await classify(c.parent_id)) ?? {}) ? c.parent_id : undefined);
			if (parentKnown) {
				channels.threads[id] = { parent: c.parent_id, name: String(c.name) };
				save();
				return { thread: String(c.name) };
			}
		}
		const parentId = c?.parent_id ?? undefined;
		const me = c && c.type === 0 && isWorkParent(parentId) ? await selfInfo().catch(() => undefined) : undefined;
		if (c && c.type === 0 && isWorkParent(parentId) && !me) return undefined;
		if (!c || c.type !== 0 || !isWorkParent(parentId) || (me && isForeignChannel(c, me)) || [channels.chat, channels.worklog, channels.alert, channels.brief, ...Object.values(channels.lanes)].includes(id)) {
			notWork.add(id);
			return undefined;
		}
		channels.work[id] = String(c.name);
		save();
		log(`work channel #${c.name} (${id}) registered`);
		onWork();
		return { work: channels.work[id] };
	}

	async function createWorkChannel(name: string): Promise<{ id: string; name: string }> {
		if (!status.enabled) {
			let n = channels.localNext ?? 1;
			while (channels.work[String(n)]) n++;
			const id = String(n);
			channels.localNext = n + 1;
			channels.local = [...(channels.local ?? []), id];
			localIds.add(id);
			channels.work[id] = name.trim() || id;
			save();
			onWork();
			return { id, name: channels.work[id] };
		}
		if (!channels.workCategory) throw new Error("discord not configured");
		const me = await selfInfo().catch(() => undefined);
		const c = (await rest("POST", `/guilds/${guild}/channels`, { name: cleanName(name), type: 0, parent_id: channels.workCategory, ...(me ? { topic: `${TOPIC_TAG}${me.id}` } : {}) })) as { id: string; name: string };
		channels.work[c.id] = String(c.name);
		save();
		onWork();
		return { id: c.id, name: c.name };
	}

	async function laneChannel(lane: string, title: string | undefined, place: LaneSpot, starter?: string, goal?: string): Promise<string | undefined> {
		if (!status.enabled || !channels.category || place.kind === "web") return undefined;
		if (!channels.lanes[lane]) {
			if (place.kind === "adopt") {
				channels.lanes[lane] = place.thread;
				channels.homes[lane] = place.parent;
				delete channels.threads[place.thread];
				delete channels.archiveAt[place.thread];
				await setLight(place.thread, place.parent, "working");
			} else if (place.kind === "thread") {
				const full = threadName(title?.trim() || lane, goal);
				const t = await threadFromMessage(place.parent, starter?.trim() || `[run] ${full}`, full, place.fromMessage);
				channels.lanes[lane] = t.id;
				channels.homes[lane] = place.parent;
				await setLight(t.id, place.parent, "working");
			} else channels.lanes[lane] = ((await rest("POST", `/guilds/${guild}/channels`, { name: cleanName(title?.trim() || lane), type: 0, parent_id: channels.workCategory ?? channels.category })) as { id: string }).id;
			save();
			getLaneRecords().remember(lane, channels.lanes[lane], channels.homes[lane]);
		}
		return channels.lanes[lane];
	}

	function homeChannel(home: string): string {
		const id = home.startsWith("ch:") ? home.slice(3) : "";
		if (!id || !channels.work[id]) throw new Error(`home must be a work channel (ch:<id> from the inbox header or dotz_channel list), not ${home}`);
		return id;
	}

	function homeOf(lane: string): { home: string; homeName?: string } | undefined {
		const id = channels.homes[lane];
		return id ? { home: id, ...(channels.work[id] ? { homeName: channels.work[id] } : {}) } : undefined;
	}

	async function releaseLane(lane: string, info?: { cwd?: string; sessionFile?: string }): Promise<void> {
		const id = channels.lanes[lane];
		const parentId = channels.homes[lane];
		if (id) getLaneRecords().remember(lane, id, parentId);
		if (id && !parentId) {
			const throwaway = /^\/(private\/)?tmp\//.test(info?.cwd ?? "") || !info?.sessionFile || !existsSync(info.sessionFile);
			onLaneRelease(id, throwaway);
			if (throwaway) {
				getLaneRecords().remember(lane, undefined);
				delete channels.lanes[lane];
				save();
				if (status.enabled) await rest("DELETE", `/channels/${id}`).catch(e => log(`lane ${lane} channel delete failed: ${e}`));
			} else if (status.enabled) await post(id, buildPayloads(msg().laneParked)[0]!, true).catch(e => log(`lane ${lane} stopped marker failed: ${e}`));
			return;
		}
		if (!parentId || !id) return;
		delete channels.lanes[lane];
		delete channels.homes[lane];
		save();
		if (!status.enabled) return;
		await post(id, buildPayloads(msg().threadDone)[0]!, true).catch(e => log(`lane ${lane} done marker failed: ${e}`));
		await markDone(id, parentId).catch(e => log(`lane ${lane} thread done failed: ${e}`));
	}

	function takeLaneChannel(lane: string): { id: string; home?: string } | undefined {
		const id = channels.lanes[lane];
		if (!id) return undefined;
		const home = channels.homes[lane];
		delete channels.lanes[lane];
		delete channels.homes[lane];
		save();
		return home ? { id, home } : { id };
	}

	function putLaneChannel(lane: string, ch: { id: string; home?: string }): void {
		channels.lanes[lane] = ch.id;
		if (ch.home) channels.homes[lane] = ch.home;
		save();
	}

	async function deleteChannel(id: string): Promise<void> {
		if ([channels.category, channels.workCategory, channels.chat, channels.worklog, channels.alert, channels.brief, channels.dm, ...Object.values(channels.lanes), ...Object.values(channels.homes)].includes(id) || channels.work[id]) throw new Error(`channel ${id} is still in use`);
		if (!status.enabled) throw new Error("discord not configured");
		await rest("DELETE", `/channels/${id}`).catch(e => {
			if (!/: 404 /.test(String(e))) throw e;
		});
	}

	async function deleteWorkChannel(id: string): Promise<void> {
		if (!channels.work[id]) throw new Error(`ch:${id} is not a work channel`);
		let failed: Error | undefined;
		if (localIds.delete(id)) channels.local = (channels.local ?? []).filter(x => x !== id);
		else if (!status.enabled) failed = new Error("discord not configured");
		else await rest("DELETE", `/channels/${id}`).catch(e => {
			if (!/: 404 /.test(String(e))) failed = e as Error;
		});
		delete channels.work[id];
		for (const [tid, t] of Object.entries(channels.threads)) if (t.parent === id) delete channels.threads[tid];
		save();
		onWork();
		if (failed) throw failed;
	}

	async function threadStatus(target: string, state: ThreadState): Promise<string> {
		const id = resolve(target);
		const t = id && channels.threads[id];
		if (!status.enabled || !t) throw new Error(`${target} is not a known thread (th:<id>)`);
		if (state === "done") await markDone(id, t.parent);
		else {
			delete channels.archiveAt[id];
			await rest("PATCH", `/channels/${id}`, { archived: false });
			await setLight(id, t.parent, state);
		}
		save();
		return `${LIGHT[state]} ${t.name}`;
	}

	return {
		isWorkParent,
		ensureChannels,
		createThread,
		classify,
		createWorkChannel,
		syncProfile,
		laneChannel,
		homeChannel,
		homeOf,
		releaseLane,
		takeLaneChannel,
		putLaneChannel,
		deleteChannel,
		deleteWorkChannel,
		threadStatus,
	};
}
