import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_NAME } from "./recall-embed.ts";
import { indexPath, openRecall, putVec } from "./recall-index.ts";
import { resetWarmRecallCache, routeRecall, runWarmRecall, type WarmRecallParams } from "./routes-recall.ts";

let dir = "";
const NOW = Date.parse("2026-12-14T14:00:00+09:00");

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-routes-recall-"));
});

afterEach(() => {
	resetWarmRecallCache();
	rmSync(dir, { recursive: true, force: true });
});

function seedDoc(opts: { id: string; project?: string; room?: string; tsMs?: number; owner: string; answer: string; vec?: Float32Array }): void {
	const db = openRecall(dir);
	try {
		const tsMs = opts.tsMs ?? NOW;
		const project = opts.project ?? "ch:100";
		const room = opts.room ?? "web";
		const n = Number(
			db.query("INSERT INTO docs(id, file, line, off, entry, ts, ts_ms, room, project, cwd, session, title, kind, owner, answer, text_hash) VALUES (?, 'sess.jsonl', 1, 0, 'e1', ?, ?, ?, ?, '/repo', 's1', 't', 'owner', ?, ?, 'h')")
				.run(opts.id, new Date(tsMs).toISOString(), tsMs, room, project, opts.owner, opts.answer).lastInsertRowid,
		);
		const tok = (s: string) => s.toLowerCase().replace(/[^a-z0-9\uAC00-\uD7A3]+/g, " ").trim();
		db.query("INSERT INTO fts(rowid, owner, answer, meta) VALUES (?, ?, ?, ?)").run(n, tok(opts.owner), tok(opts.answer), tok(`${project} ${room} owner`));
		if (opts.vec) putVec(db, opts.id, MODEL_NAME, opts.vec);
	} finally {
		db.close();
	}
}

describe("routes-recall", () => {
	test("ignores unrelated paths and HTTP methods", async () => {
		const getRes = await routeRecall(new Request("http://local/api/recall", { method: "GET" }), new URL("http://local/api/recall"), { dataDir: dir });
		expect(getRes).toBeUndefined();
		const otherRes = await routeRecall(new Request("http://local/api/other", { method: "POST" }), new URL("http://local/api/other"), { dataDir: dir });
		expect(otherRes).toBeUndefined();
	});

	test("returns 400 on invalid input payloads and malformed JSON", async () => {
		const badJson = await routeRecall(
			new Request("http://local/api/recall", { method: "POST", body: "{broken" }),
			new URL("http://local/api/recall"),
			{ dataDir: dir },
		);
		expect(badJson?.status).toBe(400);
		expect(await badJson?.json()).toMatchObject({ ok: false });

		const emptyQuery = await runWarmRecall({ query: "   " }, dir);
		expect(emptyQuery).toEqual({ ok: false, error: "search needs a query", status: 400 });

		const emptyOpen = await runWarmRecall({ action: "open", open: " " }, dir);
		expect(emptyOpen).toEqual({ ok: false, error: "open needs a doc id", status: 400 });

		const badAction = await runWarmRecall({ action: "delete" as WarmRecallParams["action"] }, dir);
		expect(badAction.ok).toBe(false);
		if (!badAction.ok) expect(badAction.status).toBe(400);

		const badLimit = await runWarmRecall({ query: "billing", limit: 0 }, dir);
		expect(badLimit.ok).toBe(false);
		if (!badLimit.ok) expect(badLimit.status).toBe(400);

		seedDoc({ id: "doc-date", owner: "billing invoice", answer: "paid" });
		const badDate = await runWarmRecall({ query: "billing", after: "not-a-date" }, dir);
		expect(badDate.ok).toBe(false);
		if (!badDate.ok) expect(badDate.status).toBe(400);
	});

	test("POST /api/recall performs search and open with recall-cli formatting", async () => {
		seedDoc({
			id: "doc-1",
			project: "ch:900",
			room: "web",
			owner: "redis billing cache invalidation plan",
			answer: "Purge versioned keys on Stripe webhook",
		});

		const searchRes = await routeRecall(
			new Request("http://local/api/recall", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ query: "redis billing cache", project: "ch:900", limit: 5 }),
			}),
			new URL("http://local/api/recall"),
			{ dataDir: dir },
		);
		expect(searchRes?.status).toBe(200);
		const searchBody = (await searchRes?.json()) as { ok: boolean; text: string };
		expect(searchBody.ok).toBe(true);
		expect(searchBody.text).toStartWith("(keyword only)\n1. doc-1 ");
		expect(searchBody.text).toContain("Q: redis billing cache invalidation plan");
		expect(searchBody.text).toContain("A: Purge versioned keys on Stripe webhook");

		const openRes = await routeRecall(
			new Request("http://local/api/recall", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ open: "doc-1" }),
			}),
			new URL("http://local/api/recall"),
			{ dataDir: dir },
		);
		expect(openRes?.status).toBe(200);
		const openBody = (await openRes?.json()) as { ok: boolean; text: string };
		expect(openBody.ok).toBe(true);
		expect(openBody.text).toContain("doc-1 ");
		expect(openBody.text).toContain("OWNER:\nredis billing cache invalidation plan");
		expect(openBody.text).toContain("ANSWER:\nPurge versioned keys on Stripe webhook");

		const missingRes = await routeRecall(
			new Request("http://local/api/recall", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "open", open: "doc-missing" }),
			}),
			new URL("http://local/api/recall"),
			{ dataDir: dir },
		);
		expect(missingRes?.status).toBe(404);
		expect(await missingRes?.json()).toEqual({ ok: false, error: "no doc doc-missing" });
	});

	test("reuses warm SQLite DB handle until index file changes and closes stale handle on replacement", async () => {
		seedDoc({ id: "doc-a", owner: "alpha deployment checklist", answer: "Run tests first" });
		let opens = 0;
		const openedHandles: ReturnType<typeof openRecall>[] = [];
		const openDb = (d: string) => {
			opens++;
			const h = openRecall(d, true);
			openedHandles.push(h);
			return h;
		};

		const r1 = await runWarmRecall({ query: "alpha deployment" }, dir, { openDb });
		const r2 = await runWarmRecall({ query: "alpha deployment" }, dir, { openDb });
		expect(r1.ok).toBe(true);
		expect(r2.ok).toBe(true);
		expect(opens).toBe(1);

		const tmpDir = mkdtempSync(join(tmpdir(), "dotz-routes-recall-swap-"));
		try {
			const freshDb = openRecall(tmpDir);
			freshDb.query("INSERT INTO docs(id, file, line, off, entry, ts, ts_ms, room, project, cwd, session, title, kind, owner, answer, text_hash) VALUES ('doc-b', 'f.jsonl', 1, 0, 'e1', ?, ?, 'web', 'ch:1', '/r', 's', 't', 'owner', 'beta rollout procedure', 'Use canary traffic', 'h')")
				.run(new Date(NOW).toISOString(), NOW);
			freshDb.query("INSERT INTO fts(rowid, owner, answer, meta) VALUES (1, 'beta rollout procedure', 'use canary traffic', 'ch 1 web owner')").run();
			freshDb.close();
			renameSync(indexPath(tmpDir), indexPath(dir));
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}

		const r3 = await runWarmRecall({ query: "beta rollout" }, dir, { openDb });
		expect(r3.ok).toBe(true);
		if (r3.ok) expect(r3.text).toContain("doc-b");
		expect(opens).toBe(2);
		expect(() => openedHandles[0]!.query("SELECT 1").get()).toThrow();
	});

	test("keeps embedder and reranker warm across calls and embeds phrases in parallel", async () => {
		const v1 = new Float32Array([1, 0, 0, 0]);
		const v2 = new Float32Array([0, 1, 0, 0]);
		seedDoc({ id: "vec-1", owner: "kubernetes pod restart", answer: "Check liveness probe", vec: v1 });
		seedDoc({ id: "vec-2", owner: "postgres vacuum tuning", answer: "Lower autovacuum scale factor", vec: v2 });

		let embedLoads = 0;
		let rerankLoads = 0;
		let inFlight = 0;
		let maxConcurrent = 0;
		const resolvers: Array<() => void> = [];

		const fakeLoadEmbedder = async () => {
			embedLoads++;
			return {
				embedder: {
					model: MODEL_NAME,
					embed: async (text: string) => {
						inFlight++;
						if (inFlight > maxConcurrent) maxConcurrent = inFlight;
						if (inFlight < 3) {
							await new Promise<void>(resolve => {
								resolvers.push(resolve);
							});
						} else {
							while (resolvers.length) resolvers.pop()!();
						}
						inFlight--;
						return text.includes("postgres") ? v2 : v1;
					},
				},
			};
		};

		const fakeLoadReranker = async () => {
			rerankLoads++;
			return {
				reranker: {
					score: async (_q: string, docs: readonly string[]) => docs.map(d => (d.includes("liveness") ? 5 : 1)),
				},
			};
		};

		const first = await runWarmRecall(
			{ query: "kubernetes restart", also: ["pod crash", "liveness probe"] },
			dir,
			{ loadEmbedder: fakeLoadEmbedder, loadReranker: fakeLoadReranker },
		);
		expect(first.ok).toBe(true);
		if (first.ok) {
			expect(first.text).not.toContain("(keyword only)");
			expect(first.text).toContain("vec-1");
		}
		expect(maxConcurrent).toBe(3);
		expect(embedLoads).toBe(1);
		expect(rerankLoads).toBe(1);

		const second = await runWarmRecall(
			{ query: "kubernetes restart", also: ["pod crash", "liveness probe"] },
			dir,
			{ loadEmbedder: fakeLoadEmbedder, loadReranker: fakeLoadReranker },
		);
		expect(second.ok).toBe(true);
		expect(embedLoads).toBe(1);
		expect(rerankLoads).toBe(1);
	});

	test("does not poison embedder cache when model is initially unavailable", async () => {
		const v1 = new Float32Array([1, 0, 0, 0]);
		seedDoc({ id: "vec-retry", owner: "billing retry", answer: "Use backoff", vec: v1 });

		let attempts = 0;
		const flakyLoadEmbedder = async () => {
			attempts++;
			if (attempts === 1) return { reason: "model not downloaded yet" };
			return { embedder: { model: MODEL_NAME, embed: async () => v1 } };
		};

		const r1 = await runWarmRecall({ query: "billing retry", noRerank: true }, dir, { loadEmbedder: flakyLoadEmbedder });
		expect(r1.ok).toBe(true);
		if (r1.ok) expect(r1.text).toContain("(keyword only)");
		expect(attempts).toBe(1);

		const r2 = await runWarmRecall({ query: "billing retry", noRerank: true }, dir, { loadEmbedder: flakyLoadEmbedder });
		expect(r2.ok).toBe(true);
		if (r2.ok) expect(r2.text).not.toContain("(keyword only)");
		expect(attempts).toBe(2);
	});

	test("caches query embeddings across warm recall calls and clears them on reset", async () => {
		const v1 = new Float32Array([1, 0, 0, 0]);
		const v2 = new Float32Array([0, 1, 0, 0]);
		seedDoc({ id: "cache-1", owner: "stripe webhook retry", answer: "Verify idempotency key", vec: v1 });
		seedDoc({ id: "cache-2", owner: "redis cluster failover", answer: "Promote replica node", vec: v2 });

		const embeddedPhrases: string[] = [];
		const fakeLoadEmbedder = async () => ({
			embedder: {
				model: MODEL_NAME,
				embed: async (text: string) => {
					embeddedPhrases.push(text);
					return text.includes("redis") ? v2 : v1;
				},
			},
		});

		const first = await runWarmRecall(
			{ query: "stripe webhook", noRerank: true },
			dir,
			{ loadEmbedder: fakeLoadEmbedder },
		);
		expect(first.ok).toBe(true);
		expect(embeddedPhrases).toEqual(["stripe webhook"]);

		const repeat = await runWarmRecall(
			{ query: "  stripe webhook  ", noRerank: true },
			dir,
			{ loadEmbedder: fakeLoadEmbedder },
		);
		expect(repeat.ok).toBe(true);
		expect(embeddedPhrases).toEqual(["stripe webhook"]);

		const partial = await runWarmRecall(
			{ query: "stripe webhook", also: ["redis failover", "idempotency key"], noRerank: true },
			dir,
			{ loadEmbedder: fakeLoadEmbedder },
		);
		expect(partial.ok).toBe(true);
		expect(embeddedPhrases).toEqual(["stripe webhook", "redis failover", "idempotency key"]);

		resetWarmRecallCache();

		const afterReset = await runWarmRecall(
			{ query: "stripe webhook", noRerank: true },
			dir,
			{ loadEmbedder: fakeLoadEmbedder },
		);
		expect(afterReset.ok).toBe(true);
		expect(embeddedPhrases).toEqual(["stripe webhook", "redis failover", "idempotency key", "stripe webhook"]);
	});

	test("caches full hybrid+rerank search results per db stat signature and skips reranker on exact repeat", async () => {
		const v1 = new Float32Array([1, 0, 0, 0]);
		seedDoc({ id: "rr-1", owner: "tokyo hotel itinerary", answer: "Shinjuku stay confirmed", vec: v1 });
		seedDoc({ id: "rr-2", owner: "tokyo flight booking", answer: "Haneda arrival", vec: v1 });

		let rerankCalls = 0;
		const fakeLoadEmbedder = async () => ({ embedder: { model: MODEL_NAME, embed: async () => v1 } });
		const fakeLoadReranker = async () => ({
			reranker: {
				model: "fake-rerank",
				score: async (_q: string, docs: readonly string[]) => {
					rerankCalls++;
					return docs.map((_, i) => docs.length - i);
				},
			},
		});

		const first = await runWarmRecall({ query: "tokyo hotel", limit: 2 }, dir, { loadEmbedder: fakeLoadEmbedder, loadReranker: fakeLoadReranker });
		const second = await runWarmRecall({ query: "  tokyo hotel ", limit: 2 }, dir, { loadEmbedder: fakeLoadEmbedder, loadReranker: fakeLoadReranker });
		expect(first.ok && second.ok).toBe(true);
		if (first.ok && second.ok) expect(second.text).toBe(first.text);
		expect(rerankCalls).toBe(1);

		resetWarmRecallCache();
		const third = await runWarmRecall({ query: "tokyo hotel", limit: 2 }, dir, { loadEmbedder: fakeLoadEmbedder, loadReranker: fakeLoadReranker });
		expect(third.ok).toBe(true);
		expect(rerankCalls).toBe(2);
	});

	test("invalidates warmSearchResults on WAL incremental insert and survives concurrent DB swap without closed-DB crashes", async () => {
		const v1 = new Float32Array([1, 0, 0, 0]);
		seedDoc({ id: "wal-1", owner: "aurora cluster migration plan", answer: "Use blue-green deployment", vec: v1 });
		const fakeLoadEmbedder = async () => ({ embedder: { model: MODEL_NAME, embed: async () => v1 } });

		const first = await runWarmRecall({ query: "aurora cluster migration", noRerank: true }, dir, { loadEmbedder: fakeLoadEmbedder });
		expect(first.ok).toBe(true);
		if (first.ok) {
			expect(first.text).toContain("wal-1");
			expect(first.text).not.toContain("wal-2");
		}

		const writer = openRecall(dir);
		try {
			const n = Number(
				writer.query("INSERT INTO docs(id, file, line, off, entry, ts, ts_ms, room, project, cwd, session, title, kind, owner, answer, text_hash) VALUES ('wal-2', 'sess.jsonl', 2, 0, 'e2', ?, ?, 'web', 'ch:100', '/repo', 's1', 't', 'owner', 'aurora cluster migration rollback', 'Keep snapshot for 7 days', 'h2')")
					.run(new Date(NOW + 1000).toISOString(), NOW + 1000).lastInsertRowid,
			);
			writer.query("INSERT INTO fts(rowid, owner, answer, meta) VALUES (?, 'aurora cluster migration rollback', 'keep snapshot for 7 days', 'ch 100 web owner')").run(n);
			const afterWal = await runWarmRecall({ query: "aurora cluster migration", noRerank: true }, dir, { loadEmbedder: fakeLoadEmbedder });
			expect(afterWal.ok).toBe(true);
			if (afterWal.ok) expect(afterWal.text).toContain("wal-2");
		} finally {
			writer.close();
		}

		resetWarmRecallCache();
		const openedHandles: ReturnType<typeof openRecall>[] = [];
		const openDb = (d: string) => {
			const h = openRecall(d, true);
			openedHandles.push(h);
			return h;
		};
		let releaseEmbed!: () => void;
		let embedStarted!: () => void;
		const embedReady = new Promise<void>(r => { embedStarted = r; });
		const slowEmbedder = async () => ({
			embedder: {
				model: MODEL_NAME,
				embed: async (text: string) => {
					if (text.includes("cluster")) {
						embedStarted();
						await new Promise<void>(r => { releaseEmbed = r; });
					}
					return v1;
				},
			},
		});

		const inFlight = runWarmRecall({ query: "aurora cluster migration", noRerank: true }, dir, { openDb, loadEmbedder: slowEmbedder });
		await embedReady;

		const writer2 = openRecall(dir);
		try {
			const n = Number(
				writer2.query("INSERT INTO docs(id, file, line, off, entry, ts, ts_ms, room, project, cwd, session, title, kind, owner, answer, text_hash) VALUES ('swap-doc', 'f.jsonl', 3, 0, 'e3', ?, ?, 'web', 'ch:1', '/r', 's', 't', 'owner', 'aurora swapped index', 'Fresh handle', 'h3')")
					.run(new Date(NOW + 2000).toISOString(), NOW + 2000).lastInsertRowid,
			);
			writer2.query("INSERT INTO fts(rowid, owner, answer, meta) VALUES (?, 'aurora swapped index', 'fresh handle', 'ch 1 web owner')").run(n);

			const concurrent = await runWarmRecall({ query: "aurora swapped", noRerank: true }, dir, { openDb, loadEmbedder: slowEmbedder });
			expect(concurrent.ok).toBe(true);
			if (concurrent.ok) expect(concurrent.text).toContain("swap-doc");
			expect(openedHandles).toHaveLength(2);
			expect(() => openedHandles[0]!.query("SELECT 1").get()).not.toThrow();

			releaseEmbed();
			const finished = await inFlight;
			expect(finished.ok).toBe(true);
			if (finished.ok) expect(finished.text).toContain("wal-1");
			expect(() => openedHandles[0]!.query("SELECT 1").get()).toThrow();
		} finally {
			writer2.close();
		}
	});
});
