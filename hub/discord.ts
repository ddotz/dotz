import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { askComponentsFor } from "./askbuttons.ts";
import { boundedMap, boundedSet } from "./bounded.ts";
import { hasDecisionHead, parseDecisions } from "./choices.ts";
import { cfg, DATA_DIR, expand, log, paths, writeAtomic } from "./config.ts";
import { type Channels, createDiscordChannels, type LaneRecords, type Thread } from "./discord-channels.ts";
import { attach, type Attach, chartFiles, fileLines, linkLine, planFiles, withNotes } from "./discord-files.ts";
import { type Body, buildPayloads, buildSingle, mentionsOff, reference } from "./discord-format.ts";
import { type Claim, createDiscordGateway, type Incoming } from "./discord-gateway.ts";
import { limited, restLimitMs, restPayload } from "./discord-net.ts";
import { msg } from "./i18n.ts";
import { gatewayDryRun } from "./live-guard.ts";
import { kindOf } from "./messenger.ts";
import { ownerText } from "./owner-text.ts";
import { pushReachesOwner } from "./push.ts";
import { convPath, webLink } from "./weblink.ts";

export { buildPayloads, buildSingle, chunks, noEmoji, readable } from "./discord-format.ts";
export { attach, fileLines, setFileLink, setFileResolver } from "./discord-files.ts";
export type { Channels, Claim, Incoming, Thread };

const SOFT_LIMIT = 1200;
const tokenPath = expand(String(cfg.discord?.token_file ?? ""));
const TOKEN = tokenPath && existsSync(tokenPath) ? readFileSync(tokenPath, "utf8").trim() : "";
const GUILD = String(cfg.discord?.guild ?? "");
const OWNER = String(cfg.discord?.owner_id ?? "");

export const channels: Channels = existsSync(paths.channels) ? JSON.parse(readFileSync(paths.channels, "utf8")) : { lanes: {} };
channels.lanes ??= {};
channels.homes ??= {};
channels.work ??= {};
const localIds = new Set(channels.local ?? []);
export const isLocalChannel = (id: string): boolean => localIds.has(id);
channels.threads ??= {};
channels.archiveAt ??= {};

let onGone: (id: string) => void = () => {};
export function setChannelGoneHandler(fn: (id: string) => void): void {
	onGone = fn;
}
let onWork: () => void = () => {};
export function setWorkChangeHandler(fn: () => void): void {
	onWork = fn;
}
let onLaneRelease: (id: string, deleted: boolean) => void = () => {};
export function setLaneReleaseHandler(fn: (id: string, deleted: boolean) => void): void {
	onLaneRelease = fn;
}

const save = () => writeAtomic(paths.channels, `${JSON.stringify(channels, null, 2)}\n`);
export const dryRunReason = gatewayDryRun(DATA_DIR);
export const status = { enabled: Boolean(TOKEN && GUILD && OWNER && !dryRunReason), connected: false, user: "", error: dryRunReason ? `dry run: ${dryRunReason}` : "" };

async function rest(method: string, path: string, body?: unknown, files?: Attach[]): Promise<any> {
	for (let attempt = 0; ; attempt++) {
		const route = `discord ${method} ${path}`;
		const out = await limited({ what: route, ms: restLimitMs(files?.map(f => Bun.file(f.path).size)), log }, async signal => {
			const headers = { Authorization: `Bot ${TOKEN}`, ...(files?.length ? {} : { "Content-Type": "application/json" }) };
			const r = await fetch(`${process.env.DOTZ_DISCORD_API || "https://discord.com/api/v10"}${path}`, { method, headers, body: restPayload(body, files), signal });
			if (r.status === 429 && attempt < 3) return { wait: Number(((await r.json().catch(() => ({}))) as { retry_after?: number }).retry_after ?? 1) };
			if (!r.ok) throw new Error(`${route}: ${r.status} ${(await r.text()).slice(0, 200)}`);
			return { value: r.status === 204 ? null : await r.json() };
		});
		if (out.wait === undefined) return out.value;
		await Bun.sleep(Math.min(out.wait, 30) * 1000 + 250);
	}
}

export const fixedConversation = (id: string): "chat" | "worklog" | "alert" | "brief" | undefined => (id === channels.chat ? "chat" : id === channels.worklog ? "worklog" : id === channels.alert ? "alert" : id === channels.brief ? "brief" : undefined);
const threadParent = (parentId: string) => (parentId === channels.chat ? "chat" : channels.work[parentId] ? `ch:${parentId}` : undefined);
const starterThreads = (): Record<string, string> => ({ ...Object.fromEntries(Object.entries(channels.threads).map(([id, x]) => [id, x.parent])), ...Object.fromEntries(Object.entries(channels.homes).map(([lane, parent]) => [channels.lanes[lane], parent])) });

export const threadInfo = (id: string) => {
	const t = channels.threads[id];
	return t ? { ...t, parentTarget: threadParent(t.parent) ?? "chat", parentName: t.parent === channels.chat ? msg().channelNames.chat : (channels.work[t.parent] ?? "?") } : undefined;
};

let laneRecords: LaneRecords = { read: () => undefined, remember: () => {} };
export function setLaneRecords(r: LaneRecords): void {
	laneRecords = r;
}
function laneId(lane: string): string | undefined {
	if (channels.lanes[lane]) return channels.lanes[lane];
	const rec = laneRecords.read(lane);
	if (!rec?.channel) return undefined;
	channels.lanes[lane] = rec.channel;
	if (rec.home) channels.homes[lane] = rec.home;
	save();
	return rec.channel;
}
export function recordLaneChannels(): void {
	for (const [lane, id] of Object.entries(channels.lanes)) if (!laneRecords.read(lane)?.channel) laneRecords.remember(lane, id, channels.homes[lane]);
}

function resolve(target: string): string | undefined {
	if (target.startsWith("lane:")) return laneId(target.slice(5));
	if (target.startsWith("ch:")) return channels.work[target.slice(3)] && !localIds.has(target.slice(3)) ? target.slice(3) : undefined;
	if (target.startsWith("th:")) return channels.threads[target.slice(3)] ? target.slice(3) : undefined;
	if (target === "chat" || target === "worklog" || target === "alert" || target === "brief" || target === "dm") return channels[target];
	return undefined;
}

async function post(id: string, body: Body, reopen = false, files?: Attach[]): Promise<string> {
	try {
		return (await rest("POST", `/channels/${id}/messages`, body, files)).id;
	} catch (error) {
		const laneThread = Object.keys(channels.homes).some(lane => channels.lanes[lane] === id);
		if (!(reopen || laneThread || channels.threads[id]) || !/50083/.test(String(error))) throw error;
		await rest("PATCH", `/channels/${id}`, { archived: false });
		return (await rest("POST", `/channels/${id}/messages`, body, files)).id;
	}
}

const NON_RETRYABLE_FS_CODES = new Set(["EDEADLK", "ENOENT", "EACCES", "EISDIR", "ENOTDIR"]);
const NON_RETRYABLE_FS_RE = /\b(?:EDEADLK|ENOENT|EACCES|EISDIR|ENOTDIR)\b/;

export function isLocalFsError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	if (typeof code === "string" && NON_RETRYABLE_FS_CODES.has(code)) return true;
	return NON_RETRYABLE_FS_RE.test(String(error));
}

function readableFiles(files: Attach[]): { ok: Attach[]; badNotes: string[] } {
	const ok: Attach[] = [];
	const badNotes: string[] = [];
	const probe = Buffer.allocUnsafe(1);
	for (const f of files) {
		let fd: number | undefined;
		try {
			fd = openSync(f.path, "r");
			if (f.size > 0) readSync(fd, probe, 0, 1, 0);
			ok.push(f);
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			badNotes.push(`-# ${f.name}: 로컬 파일을 읽지 못했어요${code ? ` (${code})` : ""} (\`${f.path}\`)`);
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	}
	return { ok, badNotes };
}

async function postWithFiles(id: string, body: Body, files: Attach[], notes: string[]): Promise<string> {
	if (!files.length) return post(id, withNotes(body, notes));
	const { ok, badNotes } = readableFiles(files);
	const allNotes = [...badNotes, ...notes];
	if (!ok.length) {
		log(`discord: ${files.length} local attachment(s) unreadable for ${id}; sending message with notes only`);
		return post(id, withNotes(body, allNotes));
	}
	try {
		return await post(id, withNotes(body, allNotes), false, ok);
	} catch (error) {
		if (/: 413 /.test(String(error))) {
			log(`discord: ${ok.length} attachment(s) too large for ${id}; sending download links`);
			return post(id, withNotes(body, [...ok.map(linkLine), ...allNotes]));
		}
		if (isLocalFsError(error)) {
			log(`discord: attachment read failed for ${id} (${String(error).slice(0, 160)}); sending message without attachments`);
			const fallbackNotes = ok.map(f => `-# ${f.name}: 로컬 파일을 읽지 못했어요 (\`${f.path}\`)`);
			return post(id, withNotes(body, [...fallbackNotes, ...allNotes]));
		}
		throw error;
	}
}

const channelOps = createDiscordChannels({
	guild: GUILD,
	channels,
	localIds,
	status,
	save,
	rest,
	post,
	resolve,
	threadParent,
	getLaneRecords: () => laneRecords,
	onGone: id => onGone(id),
	onWork: () => onWork(),
	onLaneRelease: (id, deleted) => onLaneRelease(id, deleted),
});

export const { ensureChannels, createThread, createWorkChannel, syncProfile, laneChannel, homeChannel, homeOf, releaseLane, takeLaneChannel, putLaneChannel, deleteChannel, deleteWorkChannel, threadStatus } = channelOps;

type RichBody = { content: string; components: unknown[] };
export type Interaction = {
	id: string;
	token: string;
	type: number;
	member?: { user?: { id?: string } };
	user?: { id?: string };
	message?: { content?: string };
	data?: { custom_id?: string; components?: { components?: { custom_id?: string; value?: string }[] }[] };
};
let onInteraction: (d: Interaction) => void = () => {};
export function setInteractionHandler(fn: (d: Interaction) => void): void {
	onInteraction = fn;
}

export async function postRich(target: string, body: RichBody): Promise<{ channelId: string; messageId: string }> {
	const channelId = resolve(target);
	if (!channelId) throw new Error(`no discord channel for ${target}`);
	const payload = { allowed_mentions: mentionsOff, ...body } as unknown as Body;
	return { channelId, messageId: await post(channelId, payload) };
}

export async function editRich(channelId: string, messageId: string, body: RichBody): Promise<void> {
	await rest("PATCH", `/channels/${channelId}/messages/${messageId}`, { ...body, allowed_mentions: mentionsOff });
}

export async function interactionCallback(d: Interaction, type: number, data?: unknown): Promise<void> {
	try {
		await rest("POST", `/interactions/${d.id}/${d.token}/callback`, data === undefined ? { type } : { type, data });
	} catch (error) {
		throw new Error(String(error).split(d.token).join("<token>"));
	}
}

const sentAt = boundedMap<string, number>(500, { lru: true });
export const lastSendAt = (target: string): number => sentAt.get(target) ?? 0;
const unplaced = boundedSet<string>(500);

export function isRetryable(error: unknown): boolean {
	if (isLocalFsError(error)) return false;
	const m = /^Error: discord \S+ \S+: (\d{3})/.exec(String(error));
	return !m || Number(m[1]) >= 500;
}

function messageButtons(target: string, bare: string, shown: string): unknown[] {
	const components = askComponentsFor(target, bare, shown);
	const kind = components.length || target === "alert" || hasDecisionHead(parseDecisions(bare).blocks) ? kindOf(target) : undefined;
	const path = kind ? convPath(kind, target) : undefined;
	const link = path ? webLink(path) : undefined;
	if (link && components.length < 5) components.push({ type: 1, components: [{ type: 2, style: 5, label: "웹에서 보기", url: link }] });
	return components;
}

export async function send(
	target: string,
	text: string,
	replyTo?: string,
	opts?: { nonce: string; skip: number; onPart: (index: number) => void; ping?: boolean },
): Promise<{ delivered: boolean; reason?: string; ids?: string[] }> {
	if (!status.enabled) return { delivered: false, reason: "discord not configured (run setup with a bot token)" };
	text = ownerText(text);
	let id = resolve(target);
	if (!id && target.startsWith("lane:") && channels.worklog && !laneRecords.read(target.slice(5))?.web) {
		const lane = target.slice(5);
		if (!unplaced.has(lane)) {
			unplaced.add(lane);
			log(`discord: no channel recorded for ${target}; its messages go to the worklog`);
		}
		id = channels.worklog;
		text = `**${laneRecords.read(lane)?.title ?? lane}**: ${text}`;
	}
	if (!id) return { delivered: false, reason: `unknown target ${target}` };
	const ids: string[] = [];
	sentAt.set(target, Date.now());
	const { text: bare, files: paths } = await chartFiles(fileLines(text));
	const bodies = buildPayloads(bare, replyTo, SOFT_LIMIT, opts?.ping && OWNER && !pushReachesOwner() ? OWNER : undefined);
	if (paths.length && !bodies.length) bodies.push({ content: "", allowed_mentions: mentionsOff, ...reference(replyTo) });
	const last = bodies.length - 1;
	if (last >= 0) {
		const components = messageButtons(target, bare, bodies[last]!.content);
		if (components.length) bodies[last] = { ...bodies[last]!, components };
	}
	const plan = paths.length && last >= (opts?.skip ?? 0) ? planFiles(paths) : undefined;
	for (let i = opts?.skip ?? 0; i < bodies.length; i++) {
		const body = opts ? ({ ...bodies[i]!, nonce: `${opts.nonce}${i}`, enforce_nonce: true } as Body) : bodies[i]!;
		ids.push(i === last && plan ? await postWithFiles(id, body, plan.files, plan.notes) : await post(id, body));
		opts?.onPart(i);
	}
	return { delivered: true, ids };
}

export async function edit(target: string, messageId: string, text: string, opts?: { clearComponents?: boolean; buttons?: boolean }): Promise<{ delivered: boolean; reason?: string; ids?: string[] }> {
	text = ownerText(text);
	const id = resolve(target);
	if (!status.enabled || !id) return { delivered: false, reason: `unknown target ${target}` };
	const body = buildSingle(text);
	const buttons = opts?.buttons && askComponentsFor(target, text, body.content).length ? messageButtons(target, text, body.content) : [];
	await rest("PATCH", `/channels/${id}/messages/${messageId}`, { ...body, embeds: [], ...(opts?.clearComponents ? { components: [] } : buttons.length ? { components: buttons } : {}) });
	return { delivered: true, ids: [messageId] };
}

async function switchButtons(target: string, messageId: string, disabled: boolean): Promise<void> {
	const id = resolve(target);
	const path = `/channels/${id}/messages/${messageId}`;
	const on = (c: { type: number; style?: number; disabled?: boolean }) => c.type === 2 && c.style !== 5 && !!c.disabled !== disabled;
	if (!status.enabled || !id) return;
	const rows: { components?: Parameters<typeof on>[0][] }[] = (await rest("GET", path).catch(e => { if (!/ 404 |10008/.test(String(e))) throw e; }))?.components ?? [];
	if (rows.some(r => r.components?.some(on))) await rest("PATCH", path, { components: rows.map(r => ({ ...r, components: r.components?.map(c => (on(c) ? { ...c, disabled } : c)) })) });
}
export const disableButtons = (target: string, messageId: string): Promise<void> => switchButtons(target, messageId, true);
export const enableButtons = (target: string, messageId: string): Promise<void> => switchButtons(target, messageId, false);

export function messageLink(target: string, messageId: string): string | undefined {
	const id = resolve(target);
	return GUILD && id && /^\d{5,25}$/.test(messageId) ? `https://discord.com/channels/${GUILD}/${id}/${messageId}` : undefined;
}

async function deleteMessage(target: string, messageId: string): Promise<void> {
	const id = resolve(target);
	if (!status.enabled || !id) return;
	await rest("DELETE", `/channels/${id}/messages/${messageId}`).catch(e => {
		if (!/ 404 |10008/.test(String(e))) throw e;
	});
}

const progressIds = new Map<string, Map<string, string>>();
const PROGRESS_FILE = join(DATA_DIR, "discord-progress.json");
const saveProgress = () => writeAtomic(PROGRESS_FILE, `${JSON.stringify(Object.fromEntries([...progressIds].map(([t, m]) => [t, Object.fromEntries(m)])))}\n`);
export async function progress(target: string, key: string, text: string, replyTo?: string): Promise<{ delivered: boolean; reason?: string; edited?: boolean; ids?: string[] }> {
	text = ownerText(text);
	const prev = progressIds.get(target)?.get(key);
	if (prev) return { ...(await edit(target, prev, text)), edited: true };
	if (!status.enabled) return { delivered: false, reason: "discord not configured (run setup with a bot token)" };
	const id = resolve(target);
	if (!id) return { delivered: false, reason: `unknown target ${target}` };
	const mid = await post(id, { ...buildSingle(text), allowed_mentions: mentionsOff, ...reference(replyTo) });
	if (!progressIds.has(target)) progressIds.set(target, new Map());
	progressIds.get(target)!.set(key, mid);
	saveProgress();
	return { delivered: true, ids: [mid] };
}

let beforeClear: (target: string) => Promise<void> | void = () => {};
export function setBeforeClearHook(fn: (target: string) => Promise<void> | void): void {
	beforeClear = fn;
}

export async function clearProgress(target: string): Promise<void> {
	await beforeClear(target);
	const tracked = progressIds.get(target);
	if (!tracked) return;
	progressIds.delete(target);
	saveProgress();
	for (const mid of tracked.values()) await deleteMessage(target, mid).catch(e => log(`progress message ${mid} in ${target} not deleted: ${e}`));
}

export async function clearLeftProgress(): Promise<void> {
	if (!status.enabled || !existsSync(PROGRESS_FILE)) return;
	let left: Record<string, Record<string, string>> = {};
	try {
		left = JSON.parse(readFileSync(PROGRESS_FILE, "utf8"));
	} catch (e) {
		log(`${PROGRESS_FILE} unreadable, left progress messages not cleared: ${e}`);
	}
	for (const [target, keys] of Object.entries(left)) {
		for (const [key, mid] of Object.entries(keys)) {
			if (progressIds.get(target)?.get(key) === mid) continue;
			await deleteMessage(target, mid).catch(e => log(`left progress message ${mid} in ${target} not deleted: ${e}`));
		}
	}
	saveProgress();
}

export function ack(channelId: string, messageId: string): void {
	void rest("PUT", `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent("👀")}/@me`).catch(e => log(`ack failed: ${e}`));
}
export function typing(target: string): void {
	const id = resolve(target);
	if (status.enabled && id) void rest("POST", `/channels/${id}/typing`).catch(() => undefined);
}

export async function postTo(channelId: string, text: string): Promise<void> {
	if (!status.enabled) return;
	await post(channelId, { ...buildSingle(text), allowed_mentions: mentionsOff });
}

const gateway = createDiscordGateway({
	token: TOKEN,
	guild: GUILD,
	owner: OWNER,
	channels,
	localIds,
	status,
	save,
	rest,
	isWorkParent: channelOps.isWorkParent,
	fixedConversation,
	starterThreads,
	classify: channelOps.classify,
	onInteraction: d => onInteraction(d as Interaction),
	onGone: id => onGone(id),
	onWork: () => onWork(),
});

export const { stopIntake, disconnect, setClaimHandler, connect } = gateway;
