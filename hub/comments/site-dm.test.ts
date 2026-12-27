// A website's DM inbox (`site.dm`): messages are read with the comments into threads `dm:<room>`, a DM read failure keeps the comments and is
// reported, a reply goes to the DM post hook and counts only when reading the room back shows it (else it may have gone: unsure), and an answered room needs no reply.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commentId, type SourceConfig } from "./contract.ts";
import { createEngine } from "./engine.ts";
import { type Exec, splitCursor, websiteAdapter } from "./adapters/website.ts";

const NOW = Date.parse("2026-10-23T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const SITE: SourceConfig = {
	key: "site-shop",
	kind: "website",
	label: "w",
	watch: ["*"],
	autoDraft: false,
	site: { read: { kind: "script", command: ["read-comments"] }, post: { kind: "script", command: ["post-comment"] }, dm: { read: { kind: "script", command: ["read-dm"] }, post: { kind: "script", command: ["post-dm"] } } },
};

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "site-dm-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function fakeSite(o: { dmFails?: boolean; landed?: boolean; crlf?: boolean } = {}) {
	const calls: { argv: string[]; stdin?: string }[] = [];
	const room: { id: string; author: string; text: string; at: string; mine?: boolean }[] = [{ id: "m1", author: "Buyer", text: "Is the file updated?", at: iso(NOW - 5000) }];
	const exec: Exec = async (argv, stdin) => {
		calls.push({ argv, ...(stdin !== undefined ? { stdin } : {}) });
		const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
		if (argv[0] === "read-comments") return out({ comments: [{ id: "c1", thread: "post-1", author: "A", text: "nice", at: iso(NOW - 9000) }], cursor: "c-1" });
		if (argv[0] === "read-dm") {
			if (o.dmFails) return { code: 1, stdout: "", stderr: "login expired" };
			return out({ messages: room.map(m => ({ room: "r9", ...m })), cursor: "d-1" });
		}
		if (argv[0] === "post-dm") {
			const body = JSON.parse(stdin!) as { room: string; text: string };
			if (o.landed !== false) room.push({ id: "m2", author: "me", text: o.crlf ? body.text.replace(/\n/g, "\r\n") : body.text, at: iso(NOW), mine: true });
			return out({ ok: true });
		}
		return out({ ok: true });
	};
	return { calls, exec };
}

function engineWith(exec: Exec) {
	const engine = createEngine({ dir, now: () => NOW, collector: "m", adapters: { website: websiteAdapter({ exec, fetch, secretsDir: dir, siteDir: dir }) } });
	engine.store.saveConfig({ enabled: true, sources: { [SITE.key]: SITE } });
	return engine;
}

test("DMs are read with the comments, into one thread per room, with both cursors kept", async () => {
	const s = fakeSite();
	const engine = engineWith(s.exec);
	const r = await engine.collect({ force: true });
	expect(r.added.map(c => c.thread)).toEqual(["post-1", "dm:r9"]);
	expect(splitCursor(engine.store.cursors()[SITE.key]!.cursor)).toEqual({ c: "c-1", d: "d-1" });
	expect(engine.needsReply(engine.store.comments().find(c => c.thread === "dm:r9")!)).toBe(true);
	await engine.collect({ force: true });
	expect(s.calls.filter(c => c.argv[0] === "read-dm").at(-1)!.argv).toEqual(["read-dm", "--since", "d-1"]);
});

test("a DM read failure keeps the comments and is the source's error", async () => {
	const engine = engineWith(fakeSite({ dmFails: true }).exec);
	const r = await engine.collect({ force: true });
	expect(r.added.map(c => c.thread)).toEqual(["post-1"]);
	expect(r.errors[SITE.key]).toBe("쪽지함: login expired");
});

test("a DM reply goes to the DM hook and is sent only when reading the room back shows it", async () => {
	for (const landed of [true, false]) {
		rmSync(dir, { recursive: true, force: true });
		const s = fakeSite({ landed });
		const engine = engineWith(s.exec);
		await engine.collect({ force: true });
		const step = await engine.addDraft(commentId(SITE.key, "dm:r9:m1"), "Yes, it is updated.");
		if (!step.ok) throw new Error(step.reason);
		const sent = engine.send(step.draft.code, { by: "owner" });
		if (!sent.ok) throw new Error(sent.reason);
		const done = await sent.done;
		expect(JSON.parse(s.calls.find(c => c.argv[0] === "post-dm")!.stdin!)).toMatchObject({ room: "r9", text: "Yes, it is updated." });
		expect(s.calls.some(c => c.argv[0] === "post-comment")).toBe(false);
		expect(s.calls.at(-1)!.argv).toEqual(["read-dm", "--room", "r9"]);
		expect(done).toMatchObject(landed ? { state: "sent" } : { state: "unsure", code: "readback_mismatch" });
	}
});

test("a site that rewrites the line breaks of a sent DM still counts as sent", async () => {
	const engine = engineWith(fakeSite({ crlf: true }).exec);
	await engine.collect({ force: true });
	const step = await engine.addDraft(commentId(SITE.key, "dm:r9:m1"), "Yes.\nIt is updated.");
	if (!step.ok) throw new Error(step.reason);
	const sent = engine.send(step.draft.code, { by: "owner" });
	if (!sent.ok) throw new Error(sent.reason);
	expect((await sent.done).state).toBe("sent");
});

test("a room the owner already wrote in after the message needs no reply", async () => {
	const s = fakeSite();
	const engine = engineWith(s.exec);
	await engine.collect({ force: true });
	const dm = engine.store.comments().find(c => c.thread === "dm:r9")!;
	engine.store.addComments([{ ...dm, id: commentId(SITE.key, "dm:r9:m2"), native: "dm:r9:m2", text: "answered on the site", mine: true, at: NOW }]);
	expect(engine.needsReply(dm)).toBe(false);
});

test("websiteAdapter.recheck closes open website comments and DMs answered externally on the site", async () => {
	let siteComments = [{ id: "c1", thread: "post-1", author: "A", text: "nice", at: iso(NOW - 9000) }];
	let dmMessages = [{ room: "r9", id: "m1", author: "Buyer", text: "Is the file updated?", at: iso(NOW - 5000) }];
	const calls: string[][] = [];
	const exec: Exec = async argv => {
		calls.push(argv);
		const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
		if (argv[0] === "read-comments") return out({ comments: siteComments, cursor: "c-1" });
		if (argv[0] === "read-dm") return out({ messages: dmMessages, cursor: "d-1" });
		return out({ ok: true });
	};
	const engine = engineWith(exec);
	await engine.collect({ force: true });
	const dc = await engine.addDraft(commentId(SITE.key, "c1"), "감사합니다");
	const dd = await engine.addDraft(commentId(SITE.key, "dm:r9:m1"), "네 업데이트했습니다");
	if (!dc.ok || !dd.ok) throw new Error("draft failed");

	siteComments = [...siteComments, { id: "c1.r", thread: "post-1", parent: "c1", author: "me", text: "웹에서 답글", at: iso(NOW - 1000), mine: true } as never];
	dmMessages = [...dmMessages, { room: "r9", id: "m2", author: "me", text: "웹에서 쪽지 답장", at: iso(NOW - 1000), mine: true } as never];

	const rec = await engine.reconcile({ recheck: true });
	expect(rec).toMatchObject({ answered: 2, gone: 0, draftsClosed: 2 });
	expect(rec.settled?.map(s => s.code).sort()).toEqual([dc.draft.code, dd.draft.code].sort());
	expect(calls.some(a => a[0] === "read-comments" && !a.includes("--since"))).toBe(true);
	expect(calls.some(a => a[0] === "read-dm" && a.includes("--room") && a.includes("r9"))).toBe(true);
	for (const code of [dc.draft.code, dd.draft.code]) expect(engine.store.drafts().find(d => d.code === code)).toMatchObject({ status: "answered", closedReason: "answered-on-platform", closedAt: NOW, closedHow: "external" });
});

test("website platformStop detects external website/DM reply before posting and settles draft as external", async () => {
	let dmMessages = [{ room: "r9", id: "m1", author: "Buyer", text: "Is the file updated?", at: iso(NOW - 5000) }];
	const posted: string[] = [];
	const exec: Exec = async (argv, stdin) => {
		const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
		if (argv[0] === "read-comments") return out({ comments: [], cursor: "c-1" });
		if (argv[0] === "read-dm") return out({ messages: dmMessages, cursor: "d-1" });
		if (argv[0] === "post-dm") {
			posted.push(stdin ?? "");
			return out({ ok: true });
		}
		return out({ ok: true });
	};
	const engine = engineWith(exec);
	await engine.collect({ force: true });
	const dd = await engine.addDraft(commentId(SITE.key, "dm:r9:m1"), "네 업데이트했습니다");
	if (!dd.ok) throw new Error("draft failed");

	dmMessages = [...dmMessages, { room: "r9", id: "m2", author: "me", text: "직접 답장했어요", at: iso(NOW - 100), mine: true } as never];
	const sent = engine.send(dd.draft.code, { by: "owner" });
	if (!sent.ok) throw new Error(sent.reason);
	expect(await sent.done).toMatchObject({ state: "failed", code: "stale", reason: "이미 답했어요" });
	expect(posted).toEqual([]);
	expect(engine.store.drafts().find(d => d.code === dd.draft.code)).toMatchObject({ status: "answered", closedReason: "answered-on-platform", closedAt: NOW, closedHow: "external" });
});

test("website adapter skips null and primitive items in comments and dm messages arrays without throwing", async () => {
	const exec: Exec = async argv => {
		const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
		if (argv[0] === "read-comments") return out({ comments: [null, "bad", { id: "c1", thread: "post-1", author: "A", text: "ok", at: iso(NOW - 2000) }], cursor: "c-2" });
		if (argv[0] === "read-dm") return out({ messages: [null, 42, { room: "r1", id: "m1", author: "Buyer", text: "hi", at: iso(NOW - 1000) }], cursor: "d-2" });
		return out({ ok: true });
	};
	const res = await websiteAdapter({ exec }).list(SITE, undefined);
	expect(res.comments.map(c => c.native)).toEqual(["c1", "dm:r1:m1"]);
});

test("websiteAdapter.recheck marks deleted comments inside the snapshot window as gone without dropping older windowed ones", async () => {
	const DAY = 86_400_000;
	let siteComments = [
		{ id: "c-old", thread: "post-0", author: "Old", text: "from 20d ago", at: iso(NOW - 20 * DAY) },
		{ id: "c-anchor", thread: "post-1", author: "Anchor", text: "from 10d ago", at: iso(NOW - 10 * DAY) },
		{ id: "c-del", thread: "post-2", author: "Deleted", text: "deleted later", at: iso(NOW - 2 * DAY) },
		{ id: "c-new", thread: "post-2", author: "Live", text: "still here", at: iso(NOW - DAY) },
	];
	const exec: Exec = async argv => {
		const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
		if (argv[0] === "read-comments") return out({ comments: siteComments, cursor: "c-1" });
		if (argv[0] === "read-dm") return out({ messages: [], cursor: "d-1" });
		return out({ ok: true });
	};
	const engine = engineWith(exec);
	await engine.collect({ force: true });
	const delDraft = await engine.addDraft(commentId(SITE.key, "c-del"), "답장 초안");
	if (!delDraft.ok) throw new Error("draft failed");

	siteComments = [
		{ id: "c-anchor", thread: "post-1", author: "Anchor", text: "from 10d ago", at: iso(NOW - 10 * DAY) },
		{ id: "c-new", thread: "post-2", author: "Live", text: "still here", at: iso(NOW - DAY) },
	];
	const rec = await engine.reconcile({ recheck: true });
	expect(rec).toMatchObject({ answered: 0, gone: 1, draftsClosed: 1 });
	const byId = (n: string) => engine.store.comments().find(c => c.native === n)!;
	expect(byId("c-del").gone).toBe(NOW);
	expect(engine.unreplied(byId("c-del"))).toBe(false);
	expect(byId("c-old").gone).toBeUndefined();
	expect(engine.unreplied(byId("c-old"))).toBe(true);
	expect(engine.store.drafts().find(d => d.code === delDraft.draft.code)).toMatchObject({ status: "answered", closedReason: "deleted" });
});

test("websiteAdapter.recheck honors explicit gone and complete:true even when comments array is empty", async () => {
	let payload: Record<string, unknown> = {
		comments: [
			{ id: "c1", thread: "post-1", author: "A", text: "first", at: iso(NOW - 5000) },
			{ id: "c2", thread: "post-1", author: "B", text: "second", at: iso(NOW - 4000) },
		],
		cursor: "c-1",
	};
	const exec: Exec = async argv => {
		const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
		if (argv[0] === "read-comments") return out(payload);
		if (argv[0] === "read-dm") return out({ messages: [], cursor: "d-1" });
		return out({ ok: true });
	};
	const engine = engineWith(exec);
	await engine.collect({ force: true });

	payload = { comments: [], cursor: "c-2" };
	expect(await engine.reconcile({ recheck: true })).toMatchObject({ gone: 0 });

	payload = { comments: [], gone: ["c1"], cursor: "c-3" };
	expect(await engine.reconcile({ recheck: true })).toMatchObject({ gone: 1 });
	expect(engine.store.comments().find(c => c.native === "c1")?.gone).toBe(NOW);
	expect(engine.store.comments().find(c => c.native === "c2")?.gone).toBeUndefined();

	payload = { comments: [], complete: true, cursor: "c-4" };
	expect(await engine.reconcile({ recheck: true })).toMatchObject({ gone: 1 });
	expect(engine.store.comments().find(c => c.native === "c2")?.gone).toBe(NOW);
});

test("collect respects website everyMin across draft and full rechecks without double-reading after list, while keeping YouTube draft recheck cadence", async () => {
	let now = NOW;
	const siteCalls: string[][] = [];
	const ytRechecks: string[][] = [];
	let sitePayload: Record<string, unknown> = { comments: [{ id: "c1", thread: "post-1", author: "A", text: "question", at: iso(NOW - 5000) }], cursor: "c-1" };
	const exec: Exec = async argv => {
		siteCalls.push(argv);
		const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
		if (argv[0] === "read-comments") return out(sitePayload);
		if (argv[0] === "read-dm") return out({ messages: [], cursor: "d-1" });
		return out({ ok: true });
	};
	const slowSite: SourceConfig = { ...SITE, everyMin: 360 };
	const ytSrc: SourceConfig = { key: "youtube", kind: "youtube", label: "yt", watch: ["*"], autoDraft: false, everyMin: 5 };
	const engine = createEngine({
		dir,
		now: () => now,
		collector: "m",
		adapters: {
			website: websiteAdapter({ exec, fetch, secretsDir: dir, siteDir: dir }),
			youtube: {
				kind: "youtube",
				list: async () => ({ comments: [{ native: "y1", thread: "v1", author: "Fan", text: "hi", postTitle: "V", at: NOW - 5000 }] }),
				reply: async () => ({ ok: true }),
				recheck: async (_s, open) => {
					ytRechecks.push(open.map(c => c.native));
					return { comments: [], gone: [] };
				},
			},
		},
	});
	engine.store.saveConfig({ enabled: true, sources: { [slowSite.key]: slowSite, [ytSrc.key]: ytSrc } });

	await engine.collect();
	expect(siteCalls.filter(a => a[0] === "read-comments")).toHaveLength(1);
	expect(ytRechecks).toEqual([["y1"]]);

	const ds = await engine.addDraft(commentId(slowSite.key, "c1"), "답장");
	const dy = await engine.addDraft(commentId(ytSrc.key, "y1"), "답장");
	if (!ds.ok || !dy.ok) throw new Error("draft failed");

	now += 2 * 60_000;
	await engine.collect();
	expect(siteCalls.filter(a => a[0] === "read-comments")).toHaveLength(1);
	expect(ytRechecks).toEqual([["y1"], ["y1"]]);

	for (const stepMin of [3, 5, 25, 320]) {
		now += stepMin * 60_000;
		await engine.collect();
	}
	expect(siteCalls.filter(a => a[0] === "read-comments")).toHaveLength(1);

	sitePayload = { comments: [{ id: "c1.r", thread: "post-1", parent: "c1", author: "me", text: "직접 답했어요", at: iso(now), mine: true }], cursor: "c-2" };
	now += 5 * 60_000;
	await engine.collect();
	expect(siteCalls.filter(a => a[0] === "read-comments")).toEqual([["read-comments"], ["read-comments", "--since", "c-1"]]);
	expect(engine.store.drafts().find(d => d.code === ds.draft.code)).toMatchObject({ status: "answered", closedReason: "answered-on-platform" });
});

test("direct reconcile, recheckComment, and collect({ force: true }) still run website recheck, and direct recheck records #recheck ranAt even on error", async () => {
	let now = NOW;
	let failNext = false;
	const siteCalls: string[][] = [];
	const exec: Exec = async argv => {
		siteCalls.push(argv);
		if (argv[0] === "read-comments" && failNext) return { code: 1, stdout: "", stderr: "HTTP 429 Too Many Requests" };
		const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
		if (argv[0] === "read-comments") return out({ comments: [{ id: "c1", thread: "post-1", author: "A", text: "q", at: iso(NOW - 5000) }], cursor: "c-1" });
		if (argv[0] === "read-dm") return out({ messages: [], cursor: "d-1" });
		return out({ ok: true });
	};
	const slowSite: SourceConfig = { ...SITE, everyMin: 360 };
	const engine = createEngine({ dir, now: () => now, collector: "m", adapters: { website: websiteAdapter({ exec, fetch, secretsDir: dir, siteDir: dir }) } });
	engine.store.saveConfig({ enabled: true, sources: { [slowSite.key]: slowSite } });

	await engine.collect();
	const d = await engine.addDraft(commentId(slowSite.key, "c1"), "답장");
	if (!d.ok) throw new Error("draft failed");
	expect(siteCalls.filter(a => a[0] === "read-comments")).toHaveLength(1);

	now += 5 * 60_000;
	await engine.reconcile({ recheck: true });
	expect(siteCalls.filter(a => a[0] === "read-comments")).toHaveLength(2);
	expect(engine.store.cursors()[`${slowSite.key}#recheck`]?.ranAt).toBe(now);

	now += 5 * 60_000;
	await engine.recheckComment(commentId(slowSite.key, "c1"));
	expect(siteCalls.filter(a => a[0] === "read-comments")).toHaveLength(3);

	now += 5 * 60_000;
	await engine.collect({ force: true });
	expect(siteCalls.filter(a => a[0] === "read-comments")).toHaveLength(5);

	now += 5 * 60_000;
	failNext = true;
	const failedRec = await engine.reconcile({ recheck: true });
	expect(failedRec.errors?.[slowSite.key]).toContain("429");
	expect(engine.store.cursors()[`${slowSite.key}#recheck`]?.ranAt).toBe(now);

	failNext = false;
	now += 5 * 60_000;
	await engine.collect();
	expect(siteCalls.filter(a => a[0] === "read-comments")).toHaveLength(6);
});

test("websiteAdapter.recheck preserves web results when DM room read fails and stops remaining DM rooms on HTTP 429", async () => {
	const dmRoomsRead: string[] = [];
	let mode: "partial" | "dm429" = "partial";
	const exec: Exec = async argv => {
		const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
		if (argv[0] === "read-comments") return out({ comments: [{ id: "c1", thread: "post-1", author: "A", text: "q", at: iso(NOW - 5000) }, { id: "c1.r", thread: "post-1", parent: "c1", author: "me", text: "웹 답글", at: iso(NOW - 1000), mine: true }], cursor: "c-1" });
		if (argv[0] === "read-dm") {
			const room = argv[argv.indexOf("--room") + 1] ?? "";
			dmRoomsRead.push(room);
			if (mode === "dm429") return { code: 1, stdout: "", stderr: "HTTP 429 Too Many Requests" };
			if (room === "r1") return { code: 1, stdout: "", stderr: "room unavailable" };
			return out({ messages: [{ room, id: "m2", author: "me", text: "쪽지 답장", at: iso(NOW - 1000), mine: true }] });
		}
		return out({ ok: true });
	};
	const adapter = websiteAdapter({ exec, fetch, secretsDir: dir, siteDir: dir });
	const partial = await adapter.recheck!(SITE, [
		{ id: commentId(SITE.key, "c1"), source: SITE.key, native: "c1", thread: "post-1", author: "A", text: "q", postTitle: "p", at: NOW - 5000, mine: false, collector: "m" },
		{ id: commentId(SITE.key, "dm:r1:m1"), source: SITE.key, native: "dm:r1:m1", thread: "dm:r1", author: "B", text: "hi", postTitle: "쪽지", at: NOW - 5000, mine: false, collector: "m" },
		{ id: commentId(SITE.key, "dm:r2:m1"), source: SITE.key, native: "dm:r2:m1", thread: "dm:r2", author: "C", text: "hi", postTitle: "쪽지", at: NOW - 5000, mine: false, collector: "m" },
	]);
	expect(partial.comments.map(c => c.native).sort()).toEqual(["c1.r", "dm:r2:m2"]);

	dmRoomsRead.length = 0;
	mode = "dm429";
	await expect(
		adapter.recheck!(SITE, [
			{ id: commentId(SITE.key, "dm:r1:m1"), source: SITE.key, native: "dm:r1:m1", thread: "dm:r1", author: "B", text: "hi", postTitle: "쪽지", at: NOW - 5000, mine: false, collector: "m" },
			{ id: commentId(SITE.key, "dm:r2:m1"), source: SITE.key, native: "dm:r2:m1", thread: "dm:r2", author: "C", text: "hi", postTitle: "쪽지", at: NOW - 5000, mine: false, collector: "m" },
		]),
	).rejects.toThrow(/429/);
	expect(dmRoomsRead).toEqual(["r1"]);
});
