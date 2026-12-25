// Reading the new comments of the owner's channel: InnerTube first (no quota, lib/innertube.ts), the Data API commentThreads as the
// fallback when the web endpoints change or fail. InnerTube shows only relative times, so "new" is decided by comment ids kept per
// caller (scope): the first read of a scope records what is there and reports nothing, like the Data API's first read. Comments
// that already have replies are taken as handled, and the channel's own comments are skipped. A fallback read adds its ids too, so
// switching back never repeats a comment.
import { type Ctx, paths, readJson, writeJson } from "./config.ts";
import { InnerTubeError, innertubeComments } from "./innertube.ts";
import { commentThreadsSince, type YtComment } from "./youtube.ts";

export type CommentRead = { comments: YtComment[]; newest?: string; overflow: boolean };
export const hooks: { read?: typeof innertubeComments } = {};
// `answered`: the Data API fallback also lists threads the channel already replied to, with the channel's replies (the comment hub stores them).
export type ReadOpts = { scope: string; allowApi: boolean; read?: typeof innertubeComments; answered?: boolean };

const SEEN_CAP = 3000;
type Seen = Record<string, string[]>;

const loadSeen = (): Seen => {
	try {
		return readJson<Seen>(paths.innertubeSeen()) ?? {};
	} catch {
		return {};
	}
};
const remember = (scope: string, ids: string[]): void => {
	const all = loadSeen();
	all[scope] = [...new Set([...(all[scope] ?? []), ...ids])].slice(-SEEN_CAP);
	writeJson(paths.innertubeSeen(), all);
};

export async function readCommentsSince(ctx: Ctx, channelId: string, since: string | undefined, maxPages: number, o: ReadOpts): Promise<CommentRead | undefined> {
	try {
		const inner = await (o.read ?? hooks.read ?? innertubeComments)(ctx, channelId);
		const known = new Set(loadSeen()[o.scope] ?? []);
		const first = since === undefined || known.size === 0;
		const seenIds = inner.map(c => c.id);
		const now = ctx.now().toISOString();
		if (first) {
			remember(o.scope, seenIds);
			return { comments: [], newest: now, overflow: false };
		}
		const byId = new Map<string, YtComment>();
		for (const c of inner) {
			if (known.has(c.id) || c.authorChannelId === channelId || c.replyCount !== 0) continue;
			byId.set(c.id, { id: c.id, videoId: c.videoId, videoTitle: c.videoTitle, author: c.author, authorChannelId: c.authorChannelId, text: c.text, publishedAt: c.publishedAt, replied: false });
		}
		let newest = now;
		let overflow = false;
		if (o.allowApi && o.answered === true && !o.read && !hooks.read) {
			try {
				const sup = await commentThreadsSince(ctx, channelId, since, Math.min(maxPages, 2), o.answered === true);
				if (sup.newest && Date.parse(sup.newest) > Date.parse(newest)) newest = sup.newest;
				overflow = sup.overflow;
				for (const c of sup.comments) {
					seenIds.push(c.id);
					if (known.has(c.id) && !c.replied) continue;
					if (!byId.has(c.id)) byId.set(c.id, c);
				}
			} catch (err) {
				void err;
			}
		}
		remember(o.scope, seenIds);
		const comments = [...byId.values()].sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
		return { comments, newest, overflow };
	} catch (e) {
		if (!(e instanceof InnerTubeError)) throw e;
		if (!o.allowApi) return undefined;
		const r = await commentThreadsSince(ctx, channelId, since, maxPages, o.answered === true);
		if (r.comments.length && Object.keys(loadSeen()).length) remember(o.scope, r.comments.map(c => c.id));
		return r;
	}
}
