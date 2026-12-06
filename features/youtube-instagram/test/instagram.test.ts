// instagram lib: account info, media and comment mapping, replies, Reels publishing with bounded polling, error mapping.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { commentsFor, InstagramError, me, mediaWithCounts, publishReel, refreshIfNeeded, reply } from "../lib/instagram.ts";
import { AuthError, TransientError } from "../lib/watchkit.ts";
import { fakeCtx, IG, setupEnv, type TestEnv } from "./helpers.ts";

let env: TestEnv;
beforeEach(() => {
	env = setupEnv();
});
afterEach(() => env.cleanup());

test("me maps the account fields and honours an explicit token", async () => {
	const ctx = fakeCtx(env, { routes: { [`GET ${IG}/me`]: () => ({ user_id: "17841", username: "owner_ig", followers_count: 120, media_count: 9 }) } });
	expect(await me(ctx, "setup-token")).toEqual({ user_id: "17841", username: "owner_ig", followers: 120, media: 9 });
	expect(ctx.calls[0].headers.authorization).toBe("Bearer setup-token");
	expect(ctx.calls[0].url).not.toContain("setup-token");
});

test("mediaWithCounts and commentsFor map the Graph payloads", async () => {
	const ctx = fakeCtx(env, {
		routes: {
			[`GET ${IG}/me/media`]: () => ({ data: [{ id: "m1", caption: "c", timestamp: "2030-06-01T00:00:00+0000" }] }),
			[`GET ${IG}/m1/comments`]: () => ({ data: [{ id: "k1", text: "hi", username: "fan", timestamp: "2030-06-02T00:00:00+0000", replies: { data: [{ username: "owner_ig", text: "yo" }] } }, { id: "k2", username: "fan2", timestamp: "2030-06-03T00:00:00+0000" }] }),
		},
	});
	expect((await mediaWithCounts(ctx))[0]).toMatchObject({ id: "m1", comments_count: 0 });
	const comments = await commentsFor(ctx, "m1");
	expect(comments[0]).toEqual({ id: "k1", text: "hi", username: "fan", timestamp: "2030-06-02T00:00:00+0000", replies: [{ username: "owner_ig", text: "yo" }] });
	expect(comments[1]).toMatchObject({ text: "", replies: [] });
	expect(new URL(ctx.calls[1].url).searchParams.get("fields")).toContain("replies{id,username,from{id,username},text,timestamp}");
});

test("commentsFor keeps comments without username: from.username, from.id, then a fixed label", async () => {
	const ctx = fakeCtx(env, {
		routes: {
			[`GET ${IG}/m1/comments`]: () => ({
				data: [
					{ id: "k1", text: "a", from: { id: "9", username: "from_user" }, timestamp: "2030-06-02T00:00:00+0000" },
					{ id: "k2", text: "b", from: { id: "10" }, timestamp: "2030-06-02T00:00:00+0000", replies: { data: [{ text: "r" }] } },
					{ id: "k3", text: "c", timestamp: "2030-06-02T00:00:00+0000" },
				],
			}),
		},
	});
	const comments = await commentsFor(ctx, "m1");
	expect(comments.map(c => c.username)).toEqual(["from_user", "10", "알 수 없는 사용자"]);
	expect(comments[1].replies).toEqual([{ username: "알 수 없는 사용자", text: "r" }]);
});

test("reply posts the message in the body, not the URL", async () => {
	const ctx = fakeCtx(env, { routes: { [`POST ${IG}/k1/replies`]: () => ({ id: "ir1" }) } });
	expect(await reply(ctx, "k1", "감사해요")).toBe("ir1");
	expect(new URLSearchParams(ctx.calls[0].body).get("message")).toBe("감사해요");
	expect(ctx.calls[0].url).not.toContain("message");
});

function reelRoutes(statuses: string[]) {
	return {
		[`POST ${IG}/me/media`]: () => ({ id: "cont1" }),
		[`GET ${IG}/cont1`]: (_c: unknown, n: number) => ({ status_code: statuses[Math.min(n, statuses.length - 1)] }),
		[`POST ${IG}/me/media_publish`]: () => ({ id: "media9" }),
	};
}

test("publishReel polls the container with the injected sleep until FINISHED, then publishes", async () => {
	const ctx = fakeCtx(env, { routes: reelRoutes(["IN_PROGRESS", "IN_PROGRESS", "FINISHED"]) });
	expect(await publishReel(ctx, "https://x.trycloudflare.com/a.mp4", "cap")).toBe("media9");
	expect(ctx.sleeps).toEqual([5000, 5000]);
	expect(new URLSearchParams(ctx.calls[0].body).get("video_url")).toBe("https://x.trycloudflare.com/a.mp4");
	expect(new URLSearchParams(ctx.calls.at(-1)?.body).get("creation_id")).toBe("cont1");
});

test("publishReel gives up on ERROR and after a bounded number of polls without publishing", async () => {
	const failed = fakeCtx(env, { routes: reelRoutes(["ERROR"]) });
	await expect(publishReel(failed, "https://x/a.mp4", "c")).rejects.toThrow(/container ERROR/);
	const stuck = fakeCtx(env, { routes: reelRoutes(["IN_PROGRESS"]) });
	await expect(publishReel(stuck, "https://x/a.mp4", "c")).rejects.toBeInstanceOf(InstagramError);
	expect(stuck.sleeps).toHaveLength(29);
	expect(stuck.calls.some(c => c.url.includes("media_publish"))).toBe(false);
});

test("error mapping: 190 and 401 are AuthError, 5xx and rate limits transient, the rest InstagramError", async () => {
	const key = `GET ${IG}/me/media`;
	const go = (res: Response | (() => never)) => mediaWithCounts(fakeCtx(env, { routes: { [key]: () => (typeof res === "function" ? res() : res) } })).catch(e => e);
	expect(await go(Response.json({ error: { code: 190 } }, { status: 400 }))).toBeInstanceOf(AuthError);
	expect(await go(new Response("{}", { status: 401 }))).toBeInstanceOf(AuthError);
	expect(await go(new Response("{}", { status: 503 }))).toBeInstanceOf(TransientError);
	expect(await go(Response.json({ error: { code: 4 } }, { status: 400 }))).toBeInstanceOf(TransientError);
	expect(await go(Response.json({ error: { code: 100, type: "GraphMethodException" } }, { status: 400 }))).toBeInstanceOf(InstagramError);
	expect(
		await go(() => {
			throw new TypeError("offline");
		}),
	).toBeInstanceOf(TransientError);
});

test("GET retries up to 3 times on 429 and Meta rate-limit codes honoring Retry-After, while POST never retries", async () => {
	const key = `GET ${IG}/me/media`;
	const ok = { data: [{ id: "m1", timestamp: "2030-06-01T00:00:00+0000" }] };
	const ctx = fakeCtx(env, {
		routes: {
			[key]: (_c, n) => (n < 3 ? new Response(JSON.stringify({ error: { code: 17 } }), { status: 429, headers: { "Retry-After": "12" } }) : ok),
		},
	});
	expect((await mediaWithCounts(ctx)).map(m => m.id)).toEqual(["m1"]);
	expect(ctx.calls).toHaveLength(4);
	expect(ctx.sleeps).toHaveLength(3);
	expect(ctx.sleeps.every(ms => ms >= 12_000)).toBe(true);

	const exhausted = fakeCtx(env, {
		routes: { [key]: () => new Response(JSON.stringify({ error: { code: 613 } }), { status: 429, headers: { "Retry-After": "25" } }) },
	});
	const errGet = await mediaWithCounts(exhausted).catch(e => e);
	expect(errGet).toBeInstanceOf(TransientError);
	expect(errGet.retryAfterMs).toBe(25_000);
	expect(exhausted.calls).toHaveLength(4);

	const postCtx = fakeCtx(env, {
		routes: { [`POST ${IG}/k1/replies`]: () => new Response(JSON.stringify({ error: { code: 4 } }), { status: 429, headers: { "Retry-After": "30" } }) },
	});
	const errPost = await reply(postCtx, "k1", "hi").catch(e => e);
	expect(errPost).toBeInstanceOf(TransientError);
	expect(errPost.retryAfterMs).toBe(30_000);
	expect(postCtx.calls).toHaveLength(1);
	expect(postCtx.sleeps).toHaveLength(0);
});

test("X-App-Usage and X-Business-Use-Case-Usage >= 85% trigger adaptive 1-5s cooldown", async () => {
	const key = `GET ${IG}/me/media`;
	const low = fakeCtx(env, {
		routes: { [key]: () => Response.json({ data: [] }, { headers: { "X-App-Usage": JSON.stringify({ call_count: 84, total_time: 10 }) } }) },
	});
	await mediaWithCounts(low);
	expect(low.sleeps).toEqual([]);

	const high = fakeCtx(env, {
		routes: { [key]: () => Response.json({ data: [] }, { headers: { "X-Business-Use-Case-Usage": JSON.stringify({ "17841": [{ call_count: 92, total_cputime: 20 }] }) } }) },
	});
	await mediaWithCounts(high);
	expect(high.sleeps).toHaveLength(1);
	expect(high.sleeps[0]! >= 1_000 && high.sleeps[0]! <= 5_000).toBe(true);
});

test("refreshIfNeeded leaves a fresh token alone", async () => {
	const ctx = fakeCtx(env);
	expect(await refreshIfNeeded(ctx)).toEqual({ refreshed: false });
	expect(ctx.calls).toHaveLength(0);
});
