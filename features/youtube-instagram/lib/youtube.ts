// YouTube Data API v3 client over the injected ctx.fetch: refresh-token grant with a cached access token, channel stats,
// comment threads (one call for the whole channel), recent uploads, metadata update with a one-time backup, resumable
// upload (with a lookup by fingerprint tag so a lost response never means a second upload) and comment replies. Every call
// is booked in the quota ledger first; 5xx/429/network are TransientError, a rejected login is AuthError, a 403
// quotaExceeded / dailyLimitExceeded is QuotaError (the ledger is marked exhausted). Secrets only travel in request bodies
// and Authorization headers.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Ctx, type Lang, paths, readJson, SetupError, writeJson, type YoutubeAccess, type YoutubeOauth } from "./config.ts";
import { COSTS, markExhausted, spend } from "./quota.ts";
import { AuthError, parseRetryAfterMs, QuotaError, TransientError } from "./watchkit.ts";

const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/youtube/v3/videos";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const EXPIRY_MARGIN_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const QUOTA_REASONS = new Set(["quotaExceeded", "dailyLimitExceeded"]);

export class YoutubeError extends Error {
	readonly status: number;
	readonly reason: string;
	constructor(status: number, reason: string) {
		super(`youtube ${status} ${reason}`);
		this.name = "YoutubeError";
		this.status = status;
		this.reason = reason;
	}
}

export type YtLoc = { title: string; description: string };
export type YtVideo = { id: string; title: string; description: string; categoryId: string; tags?: string[]; defaultLanguage?: string; publishedAt?: string; localizations: Record<Lang, YtLoc> };
// `ownerReplies`: the channel's own replies under the thread, set only when the read asked for them (commentThreadsSince `answered`).
export type YtReply = { id: string; parentId: string; author: string; text: string; publishedAt: string };
export type YtComment = { id: string; videoId: string; videoTitle?: string; author: string; authorChannelId?: string; text: string; publishedAt: string; replied: boolean; ownerReplies?: YtReply[] };
export type VideoSource = { size: number; body: () => BodyInit };
export type VideoReader = (path: string) => VideoSource;

export const bunReader: VideoReader = path => {
	const f = Bun.file(path);
	return { size: f.size, body: () => f };
};

async function send(ctx: Ctx, url: string, init: RequestInit): Promise<Response> {
	let res: Response;
	try {
		res = await ctx.fetch(url, init);
	} catch {
		throw new TransientError("youtube network error");
	}
	if (res.status === 401) throw new AuthError("youtube");
	if (res.status === 429 || res.status >= 500) {
		const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res.headers.get("retry-after"), ctx.now().getTime()) : undefined;
		throw new TransientError(`youtube http ${res.status}`, retryAfterMs);
	}
	return res;
}

async function reject(ctx: Ctx, res: Response): Promise<never> {
	const body = (await res.json().catch(() => ({}))) as { error?: { errors?: { reason?: string }[]; status?: string } };
	const reason = String(body.error?.errors?.[0]?.reason ?? body.error?.status ?? "error");
	if (res.status === 403 && QUOTA_REASONS.has(reason)) {
		await markExhausted(ctx);
		throw new QuotaError(reason);
	}
	throw new YoutubeError(res.status, reason);
}

async function api<T>(ctx: Ctx, token: string, method: string, path: string, params: Record<string, string>, cost: number, body?: unknown): Promise<T> {
	await spend(ctx, cost);
	const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
	if (body !== undefined) headers["Content-Type"] = "application/json";
	const res = await send(ctx, `${API}/${path}?${new URLSearchParams(params)}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
	if (!res.ok) await reject(ctx, res);
	return (await res.json()) as T;
}

function cachedAccess(ctx: Ctx): string | undefined {
	try {
		const c = readJson<YoutubeAccess>(paths.ytAccess());
		if (c?.access_token && Date.parse(c.expires_at) - ctx.now().getTime() > EXPIRY_MARGIN_MS) return c.access_token;
	} catch {}
	return undefined;
}

const inFlightAccess = new Map<string, Promise<string>>();

export async function accessToken(ctx: Ctx): Promise<string> {
	const cached = cachedAccess(ctx);
	if (cached) return cached;
	const oauth = readJson<YoutubeOauth>(paths.ytOauth());
	if (!oauth?.client_id || !oauth.client_secret || !oauth.refresh_token) throw new SetupError("youtube login is not set up");
	const key = `${paths.ytAccess()}\0${oauth.client_id}\0${oauth.refresh_token}`;
	const pending = inFlightAccess.get(key);
	if (pending) return pending;
	const refresh = (async () => {
		let res: Response;
		try {
			res = await ctx.fetch(TOKEN_URL, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ client_id: oauth.client_id, client_secret: oauth.client_secret, refresh_token: oauth.refresh_token, grant_type: "refresh_token" }),
			});
		} catch {
			throw new TransientError("youtube token network error");
		}
		if (res.status === 429 || res.status >= 500) {
			const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res.headers.get("retry-after"), ctx.now().getTime()) : undefined;
			throw new TransientError(`youtube token http ${res.status}`, retryAfterMs);
		}
		const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
		if (res.status === 401 || (res.status === 400 && ["invalid_grant", "invalid_client", "unauthorized_client"].includes(String(j.error)))) throw new AuthError("youtube");
		if (!res.ok || !j.access_token) throw new YoutubeError(res.status, String(j.error ?? "token"));
		const access: YoutubeAccess = { access_token: j.access_token, expires_at: new Date(ctx.now().getTime() + (Number(j.expires_in) || 3600) * 1000).toISOString() };
		writeJson(paths.ytAccess(), access, true);
		return access.access_token;
	})().finally(() => inFlightAccess.delete(key));
	inFlightAccess.set(key, refresh);
	return refresh;
}

export async function myChannel(ctx: Ctx, token?: string): Promise<{ id: string; title: string }> {
	const t = token ?? (await accessToken(ctx));
	const d = await api<{ items?: { id: string; snippet: { title: string } }[] }>(ctx, t, "GET", "channels", { part: "snippet", mine: "true" }, COSTS.list);
	const c = d.items?.[0];
	if (!c) throw new YoutubeError(404, "noChannel");
	return { id: c.id, title: c.snippet.title };
}

export async function channelStats(ctx: Ctx, channelId: string): Promise<{ title: string; subscribers: number; views: number; videos: number }> {
	const t = await accessToken(ctx);
	const d = await api<{ items?: { snippet: { title: string }; statistics: { subscriberCount?: string; viewCount?: string; videoCount?: string } }[] }>(ctx, t, "GET", "channels", { part: "statistics,snippet", id: channelId }, COSTS.list);
	const c = d.items?.[0];
	if (!c) throw new YoutubeError(404, "noChannel");
	return { title: c.snippet.title, subscribers: Number(c.statistics.subscriberCount) || 0, views: Number(c.statistics.viewCount) || 0, videos: Number(c.statistics.videoCount) || 0 };
}

type ThreadReply = { id?: string; snippet: { parentId?: string; authorDisplayName?: string; authorChannelId?: { value: string }; textDisplay?: string; textOriginal?: string; publishedAt?: string } };
type Thread = {
	snippet: { videoId?: string; totalReplyCount?: number; topLevelComment: { id: string; snippet: { authorDisplayName: string; authorChannelId?: { value: string }; textDisplay?: string; textOriginal?: string; publishedAt: string } } };
	replies?: { comments: ThreadReply[] };
};
type ThreadPage = { items?: Thread[]; nextPageToken?: string };

const ownerReplyOf = (r: ThreadReply, channelId: string, parentId: string): YtReply | undefined =>
	r.id && r.snippet.authorChannelId?.value === channelId ? { id: r.id, parentId: r.snippet.parentId ?? parentId, author: r.snippet.authorDisplayName ?? "", text: r.snippet.textDisplay ?? r.snippet.textOriginal ?? "", publishedAt: r.snippet.publishedAt ?? "" } : undefined;
const ownerRepliesOf = (t: Thread, channelId: string): YtReply[] => (t.replies?.comments ?? []).flatMap(r => ownerReplyOf(r, channelId, t.snippet.topLevelComment.id) ?? []);

async function* threadPages(ctx: Ctx, token: string, channelId: string, maxPages: number): AsyncGenerator<{ items: Thread[]; more: boolean }> {
	let pageToken: string | undefined;
	for (let i = 0; i < maxPages; i++) {
		const params: Record<string, string> = { part: "snippet,replies", allThreadsRelatedToChannelId: channelId, order: "time", maxResults: "100", textFormat: "plainText" };
		if (pageToken) params.pageToken = pageToken;
		const d = await api<ThreadPage>(ctx, token, "GET", "commentThreads", params, COSTS.list);
		yield { items: d.items ?? [], more: Boolean(d.nextPageToken) };
		pageToken = d.nextPageToken;
		if (!pageToken) return;
	}
}

// New = top-level comment newer than `since`, not by the channel, with no reply by the channel. Without `since` (first run)
// it reads one page only to learn `newest`, the value the baseline moves to. `overflow` = the page cap was hit with the
// baseline still ahead, so older new comments exist that are not listed. `answered` (comment hub): a thread the channel already replied to is listed too,
// carrying the channel's replies, so the owner's answer is stored next to the comment it answers.
export async function commentThreadsSince(ctx: Ctx, channelId: string, since: string | undefined, maxPages = 3, answered = false): Promise<{ comments: YtComment[]; newest?: string; overflow: boolean }> {
	const token = await accessToken(ctx);
	const sinceMs = since === undefined ? undefined : Date.parse(since);
	const comments: YtComment[] = [];
	let newest: string | undefined;
	let overflow = false;
	for await (const page of threadPages(ctx, token, channelId, sinceMs === undefined ? 1 : maxPages)) {
		let reachedBaseline = false;
		overflow = page.more;
		for (const t of page.items) {
			const top = t.snippet.topLevelComment;
			const at = top.snippet.publishedAt;
			if (!newest || Date.parse(at) > Date.parse(newest)) newest = at;
			if (sinceMs === undefined) return { comments, newest, overflow: false };
			if (Date.parse(at) <= sinceMs) {
				reachedBaseline = true;
				break;
			}
			const authorId = top.snippet.authorChannelId?.value;
			const replied = (t.replies?.comments ?? []).some(r => r.snippet.authorChannelId?.value === channelId);
			if (authorId === channelId || (replied && !answered)) continue;
			const ownerReplies = answered ? ownerRepliesOf(t, channelId) : [];
			comments.push({ id: top.id, videoId: t.snippet.videoId ?? "", author: top.snippet.authorDisplayName, authorChannelId: authorId, text: top.snippet.textDisplay ?? top.snippet.textOriginal ?? "", publishedAt: at, replied, ...(ownerReplies.length ? { ownerReplies } : {}) });
		}
		if (reachedBaseline) {
			overflow = false;
			break;
		}
	}
	return { comments, newest, overflow };
}

// The channel's replies under one top-level comment, all pages (comments.list?parentId, 1 unit per page of 100).
async function repliesUnder(ctx: Ctx, token: string, channelId: string, parentId: string, maxPages = 5): Promise<YtReply[]> {
	const out: YtReply[] = [];
	let pageToken: string | undefined;
	for (let i = 0; i < maxPages; i++) {
		const params: Record<string, string> = { part: "snippet", parentId, maxResults: "100", textFormat: "plainText" };
		if (pageToken) params.pageToken = pageToken;
		const d = await api<{ items?: ThreadReply[]; nextPageToken?: string }>(ctx, token, "GET", "comments", params, COSTS.list);
		for (const r of d.items ?? []) {
			const own = ownerReplyOf(r, channelId, parentId);
			if (own) out.push(own);
		}
		pageToken = d.nextPageToken;
		if (!pageToken) break;
	}
	return out;
}

/** One top-level comment `threadsByIds` read again: its video, its author's channel id when the platform gives one, and the channel's replies under it. */
export type YtThread = { videoId: string; authorChannelId?: string; replies: YtReply[] };

// Re-reads known top-level comments by id (commentThreads.list?id=, up to 50 per call, 1 unit): for each one still there, the video it sits on and the
// channel's replies under it (a thread with more replies than the call returned is read through comments.list). An id missing from the answer is deleted.
export async function threadsByIds(ctx: Ctx, channelId: string, ids: string[]): Promise<Record<string, YtThread>> {
	const token = await accessToken(ctx);
	const out: Record<string, YtThread> = {};
	const want = [...new Set(ids.filter(Boolean))];
	for (let i = 0; i < want.length; i += BATCH) {
		const d = await api<ThreadPage>(ctx, token, "GET", "commentThreads", { part: "snippet,replies", id: want.slice(i, i + BATCH).join(","), textFormat: "plainText" }, COSTS.list);
		for (const t of d.items ?? []) {
			const id = t.snippet.topLevelComment.id;
			const shown = t.replies?.comments.length ?? 0;
			const author = t.snippet.topLevelComment.snippet.authorChannelId?.value;
			out[id] = { videoId: t.snippet.videoId ?? "", ...(author ? { authorChannelId: author } : {}), replies: (t.snippet.totalReplyCount ?? 0) > shown ? await repliesUnder(ctx, token, channelId, id) : ownerRepliesOf(t, channelId) };
		}
	}
	return out;
}

export type VideoInfo = { title: string; thumb?: string };
type VideoCache = Record<string, VideoInfo & { at: string }>;
const TITLE_TTL_MS = 7 * 86_400_000;
const MISSING_TTL_MS = 86_400_000;
const BATCH = 50;
export const videoThumb = (id: string): string => `https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`;

function readVideoCache(): VideoCache {
	try {
		return readJson<VideoCache>(paths.videos()) ?? {};
	} catch {
		return {};
	}
}

// Title (and thumbnail) of the videos a comment sits on. The cache in the feature's state dir answers first; the ids it lacks or holds stale
// (a title for 7 days, a missing video for 1 day) go out together in ONE videos.list?part=snippet call per 50 ids (1 quota unit), never one call
// per comment. When the call fails (quota, network, login) the cache still answers, so a poll never fails because of titles. Ids without a title
// (deleted or private video) are left out of the result.
export async function videoInfos(ctx: Ctx, ids: string[]): Promise<Record<string, VideoInfo>> {
	const want = [...new Set(ids.filter(Boolean))];
	const cache = readVideoCache();
	const now = ctx.now().getTime();
	const fresh = (id: string) => {
		const e = cache[id];
		return e !== undefined && now - Date.parse(e.at) < (e.title ? TITLE_TTL_MS : MISSING_TTL_MS);
	};
	const missing = want.filter(id => !fresh(id));
	if (missing.length) {
		try {
			const t = await accessToken(ctx);
			const at = ctx.now().toISOString();
			for (let i = 0; i < missing.length; i += BATCH) {
				const batch = missing.slice(i, i + BATCH);
				const d = await api<{ items?: { id: string; snippet: { title: string; thumbnails?: Record<string, { url?: string }> } }[] }>(ctx, t, "GET", "videos", { part: "snippet", id: batch.join(",") }, COSTS.list);
				const found = new Map((d.items ?? []).map(v => [v.id, v]));
				for (const id of batch) {
					const v = found.get(id);
					cache[id] = v ? { title: v.snippet.title, thumb: v.snippet.thumbnails?.medium?.url ?? v.snippet.thumbnails?.default?.url ?? videoThumb(id), at } : { title: "", at };
				}
			}
			writeJson(paths.videos(), cache);
		} catch {}
	}
	const out: Record<string, VideoInfo> = {};
	for (const id of want) {
		const e = cache[id];
		if (e?.title) out[id] = { title: e.title, ...(e.thumb ? { thumb: e.thumb } : {}) };
	}
	return out;
}

// The channel's own replies (texts only) from the newest threads, for tone-sample.
export async function ownReplies(ctx: Ctx, channelId: string, limit: number, maxPages = 3): Promise<string[]> {
	const token = await accessToken(ctx);
	const out: string[] = [];
	for await (const page of threadPages(ctx, token, channelId, maxPages)) {
		for (const t of page.items) for (const r of t.replies?.comments ?? []) if (r.snippet.authorChannelId?.value === channelId) out.push(r.snippet.textDisplay ?? r.snippet.textOriginal ?? "");
		if (out.length >= limit) break;
	}
	return out.slice(0, limit);
}

export const HISTORY_PAGES = 30; // 3000 threads, 30 quota units

// The channel's past replies with the comments they answer, newest threads first (commentThreads.list, 1 unit per page of 100): each thread the channel answered, with the
// replies the thread shows. Stops at `target` replies, at the last page, at `maxPages` or when `deadline` (epoch ms) has passed. A page that fails keeps what was read; only a read
// that got nothing throws.
export async function ownerHistory(ctx: Ctx, channelId: string, opts: { target: number; deadline: number; maxPages?: number }): Promise<YtComment[]> {
	const token = await accessToken(ctx);
	const out: YtComment[] = [];
	let replies = 0;
	let pages = 0;
	try {
		if (ctx.now().getTime() >= opts.deadline) return out;
		for await (const page of threadPages(ctx, token, channelId, opts.maxPages ?? HISTORY_PAGES)) {
			pages++;
			for (const t of page.items) {
				const top = t.snippet.topLevelComment;
				const authorId = top.snippet.authorChannelId?.value;
				const own = authorId === channelId ? [] : ownerRepliesOf(t, channelId);
				if (!own.length) continue;
				out.push({ id: top.id, videoId: t.snippet.videoId ?? "", author: top.snippet.authorDisplayName, authorChannelId: authorId, text: top.snippet.textDisplay ?? top.snippet.textOriginal ?? "", publishedAt: top.snippet.publishedAt, replied: true, ownerReplies: own });
				replies += own.length;
			}
			if (replies >= opts.target || ctx.now().getTime() >= opts.deadline) break;
		}
	} catch (e) {
		if (!pages) throw e;
	}
	return out;
}

export async function recentUploads(ctx: Ctx, channelId: string, max = 10): Promise<{ id: string; title: string; publishedAt: string }[]> {
	const t = await accessToken(ctx);
	const uploads = `UU${channelId.slice(2)}`;
	const d = await api<{ items?: { snippet: { title: string; publishedAt: string; resourceId: { videoId: string } } }[] }>(ctx, t, "GET", "playlistItems", { part: "snippet", playlistId: uploads, maxResults: String(max) }, COSTS.list);
	return (d.items ?? []).map(i => ({ id: i.snippet.resourceId.videoId, title: i.snippet.title, publishedAt: i.snippet.publishedAt }));
}

// The video the channel uploaded with `tag` among its recent uploads (2 list calls), or undefined. A resumable upload whose
// response was lost still shows up here, which is how a retry avoids uploading the same file twice. A channel without any
// video has no uploads playlist yet (404), which simply means nothing was found.
export async function findUploadByTag(ctx: Ctx, channelId: string, tag: string): Promise<string | undefined> {
	const uploads = await recentUploads(ctx, channelId).catch(e => {
		if (e instanceof YoutubeError && e.status === 404) return [];
		throw e;
	});
	if (!uploads.length) return undefined;
	const t = await accessToken(ctx);
	const d = await api<{ items?: { id: string; snippet: { tags?: string[] } }[] }>(ctx, t, "GET", "videos", { part: "snippet", id: uploads.map(u => u.id).join(",") }, COSTS.list);
	return d.items?.find(v => v.snippet.tags?.includes(tag))?.id;
}

type RawVideo = { id: string; snippet: { title: string; description?: string; categoryId: string; tags?: string[]; defaultLanguage?: string; publishedAt?: string }; localizations?: Record<Lang, YtLoc> };

export async function videosWithLocalizations(ctx: Ctx, ids: string[]): Promise<YtVideo[]> {
	const t = await accessToken(ctx);
	const out: YtVideo[] = [];
	for (let i = 0; i < ids.length; i += 50) {
		const d = await api<{ items?: RawVideo[] }>(ctx, t, "GET", "videos", { part: "snippet,localizations", id: ids.slice(i, i + 50).join(",") }, COSTS.list);
		for (const v of d.items ?? []) out.push({ id: v.id, title: v.snippet.title, description: v.snippet.description ?? "", categoryId: v.snippet.categoryId, tags: v.snippet.tags, defaultLanguage: v.snippet.defaultLanguage, publishedAt: v.snippet.publishedAt, localizations: v.localizations ?? {} });
	}
	return out;
}

type Backup = { snippet: { title: string; description: string; categoryId: string; tags?: string[]; defaultLanguage?: string }; localizations: Record<Lang, YtLoc> };
const backupFile = (videoId: string) => join(paths.backup(), `${videoId}.json`);
const snippetOf = (v: YtVideo, defaultLanguage: string) => ({ title: v.title, description: v.description, categoryId: v.categoryId, ...(v.tags ? { tags: v.tags } : {}), defaultLanguage });

// `video` is the current state as read by videosWithLocalizations; the first change writes its backup, later ones keep it.
export async function updateVideo(ctx: Ctx, video: YtVideo, change: { description?: string; localizations?: Record<Lang, YtLoc> }, baseLanguage: Lang): Promise<void> {
	const t = await accessToken(ctx);
	const lang = video.defaultLanguage ?? baseLanguage;
	if (!existsSync(backupFile(video.id))) writeJson(backupFile(video.id), { snippet: snippetOf(video, lang), localizations: video.localizations } satisfies Backup);
	const snippet = { ...snippetOf(video, lang), description: change.description ?? video.description };
	await api(ctx, t, "PUT", "videos", { part: "snippet,localizations" }, COSTS.update, { id: video.id, snippet, localizations: { ...video.localizations, ...change.localizations } });
}

export async function restoreVideo(ctx: Ctx, videoId: string): Promise<void> {
	const b = readJson<Backup>(backupFile(videoId));
	if (!b) throw new YoutubeError(404, "noBackup");
	const t = await accessToken(ctx);
	await api(ctx, t, "PUT", "videos", { part: "snippet,localizations" }, COSTS.update, { id: videoId, snippet: b.snippet, localizations: b.localizations });
}

export type NewVideo = { file: string; title: string; description: string; tags?: string[]; privacy: "private" | "unlisted" | "public"; defaultLanguage?: Lang; localizations?: Record<Lang, YtLoc> };

export async function insertVideo(ctx: Ctx, v: NewVideo, reader: VideoReader = bunReader): Promise<string> {
	const t = await accessToken(ctx);
	const src = reader(v.file);
	const localized = v.localizations && Object.keys(v.localizations).length > 0;
	const parts = ["snippet", "status", ...(localized ? ["localizations"] : [])].join(",");
	const meta = {
		snippet: { title: v.title, description: v.description, ...(v.tags ? { tags: v.tags } : {}), ...(v.defaultLanguage ? { defaultLanguage: v.defaultLanguage } : {}) },
		status: { privacyStatus: v.privacy, selfDeclaredMadeForKids: false },
		...(localized ? { localizations: v.localizations } : {}),
	};
	await spend(ctx, COSTS.videoInsert);
	const start = await send(ctx, `${UPLOAD_API}?${new URLSearchParams({ uploadType: "resumable", part: parts })}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": String(src.size), "X-Upload-Content-Type": "video/*" },
		body: JSON.stringify(meta),
	});
	if (!start.ok) await reject(ctx, start);
	const session = start.headers.get("location");
	if (!session) throw new YoutubeError(502, "noUploadSession");
	const done = await send(ctx, session, { method: "PUT", headers: { "Content-Length": String(src.size), "Content-Type": "video/*" }, body: src.body(), signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
	if (!done.ok) await reject(ctx, done);
	const id = ((await done.json()) as { id?: string }).id;
	if (!id) throw new YoutubeError(502, "noVideoId");
	return id;
}

export async function replyToComment(ctx: Ctx, parentId: string, text: string): Promise<string> {
	const t = await accessToken(ctx);
	const d = await api<{ id: string }>(ctx, t, "POST", "comments", { part: "snippet" }, COSTS.insertComment, { snippet: { parentId, textOriginal: text } });
	return d.id;
}

// Ids of the channel's public uploads, newest first: the uploads playlist with its privacy status, 1 unit per page of 50.
export async function publicUploadIds(ctx: Ctx, channelId: string, maxPages = 40): Promise<string[]> {
	const t = await accessToken(ctx);
	const ids: string[] = [];
	let pageToken: string | undefined;
	for (let i = 0; i < maxPages; i++) {
		const params: Record<string, string> = { part: "snippet,status", playlistId: `UU${channelId.slice(2)}`, maxResults: "50" };
		if (pageToken) params.pageToken = pageToken;
		const d = await api<{ items?: { snippet: { resourceId: { videoId: string } }; status?: { privacyStatus?: string } }[]; nextPageToken?: string }>(ctx, t, "GET", "playlistItems", params, COSTS.list);
		for (const it of d.items ?? []) if (it.status?.privacyStatus === "public") ids.push(it.snippet.resourceId.videoId);
		pageToken = d.nextPageToken;
		if (!pageToken) break;
	}
	return ids;
}
