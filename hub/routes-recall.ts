import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { secretFileValues } from "./public-scrub.ts";
import { loadEmbedder, MODEL_NAME, vectorCount, type Embedder } from "./recall-embed.ts";
import { indexPath, openRecall } from "./recall-index.ts";
import { loadReranker, rerankHits, RERANK_POOL, type Reranker } from "./recall-rerank.ts";
import { openDoc, search, type Hit } from "./recall-search.ts";
import { body, BodyError, json } from "./routes-util.ts";

export interface WarmRecallParams {
	action?: "search" | "open";
	query?: string;
	also?: string[];
	after?: string;
	before?: string;
	project?: string;
	limit?: number;
	open?: string;
	keyword?: boolean;
	noRerank?: boolean;
}

export interface RecallRouteDeps {
	readonly dataDir: string;
	readonly loadEmbedder?: (dataDir: string) => Promise<{ embedder?: Embedder; reason?: string }>;
	readonly loadReranker?: (dataDir: string) => Promise<{ reranker?: Reranker; reason?: string }>;
	readonly openDb?: (dataDir: string) => Database;
}

export type WarmRecallResult =
	| { ok: true; text: string }
	| { ok: false; error: string; status: number };

interface WarmDbEntry {
	sig: string;
	db: Database;
	inUse: number;
	retired: boolean;
}

const WARM_QUERY_VEC_MAX = 64;
const WARM_RESULT_MAX = 32;
const warmDbs = new Map<string, WarmDbEntry>();
const warmEmbedders = new Map<string, Promise<{ embedder?: Embedder; reason?: string }>>();
const warmRerankers = new Map<string, Promise<{ reranker?: Reranker; reason?: string }>>();
const warmQueryVecs = new Map<string, Float32Array>();
const warmSearchResults = new Map<string, string>();
let exitBound = false;

function closeDb(db: Database | undefined): void {
	if (!db) return;
	try {
		db.close();
	} catch (err) {
		void err;
	}
}

function retireDb(entry: WarmDbEntry | undefined): void {
	if (!entry) return;
	entry.retired = true;
	if (entry.inUse === 0) closeDb(entry.db);
}

function releaseWarmDb(entry: WarmDbEntry): void {
	entry.inUse = Math.max(0, entry.inUse - 1);
	if (entry.retired && entry.inUse === 0) closeDb(entry.db);
}

function bindExitCleanup(): void {
	if (exitBound) return;
	exitBound = true;
	process.on("exit", () => {
		for (const entry of warmDbs.values()) closeDb(entry.db);
		warmDbs.clear();
	});
}

export function resetWarmRecallCache(): void {
	for (const entry of warmDbs.values()) retireDb(entry);
	warmDbs.clear();
	warmEmbedders.clear();
	warmRerankers.clear();
	warmQueryVecs.clear();
	warmSearchResults.clear();
}

function acquireWarmDb(dataDir: string, opener: (dir: string) => Database = dir => openRecall(dir, true)): WarmDbEntry {
	const dbPath = indexPath(dataDir);
	let sig: string;
	try {
		const st = statSync(dbPath, { bigint: true });
		let walSig = "no-wal";
		try {
			const wst = statSync(`${dbPath}-wal`, { bigint: true });
			walSig = `${wst.ino}|${wst.mtimeNs}|${wst.size}`;
		} catch (walErr) {
			void walErr;
		}
		sig = `${st.ino}|${st.mtimeNs}|${st.size}|${walSig}`;
	} catch (err) {
		void err;
		const existing = warmDbs.get(dbPath);
		warmDbs.delete(dbPath);
		retireDb(existing);
		throw new Error(`no recall index at ${dbPath}; run: bun hub/recall-cli.ts index`);
	}
	const existing = warmDbs.get(dbPath);
	if (existing && existing.sig === sig) {
		existing.inUse++;
		return existing;
	}
	if (existing) {
		warmDbs.delete(dbPath);
		retireDb(existing);
	}
	bindExitCleanup();
	if (warmDbs.size >= 8) {
		const oldest = warmDbs.keys().next().value;
		if (oldest !== undefined) {
			const victim = warmDbs.get(oldest);
			warmDbs.delete(oldest);
			retireDb(victim);
		}
	}
	const db = opener(dataDir);
	const entry: WarmDbEntry = { sig, db, inUse: 1, retired: false };
	warmDbs.set(dbPath, entry);
	return entry;
}

function getWarmEmbedder(
	dataDir: string,
	loader: (dir: string) => Promise<{ embedder?: Embedder; reason?: string }> = loadEmbedder,
): Promise<{ embedder?: Embedder; reason?: string }> {
	const cached = warmEmbedders.get(dataDir);
	if (cached) return cached;
	if (warmEmbedders.size >= 8) {
		const oldest = warmEmbedders.keys().next().value;
		if (oldest !== undefined) warmEmbedders.delete(oldest);
	}
	const pending = loader(dataDir).then(
		res => {
			if (!res.embedder && warmEmbedders.get(dataDir) === pending) warmEmbedders.delete(dataDir);
			return res;
		},
		err => {
			if (warmEmbedders.get(dataDir) === pending) warmEmbedders.delete(dataDir);
			throw err;
		},
	);
	warmEmbedders.set(dataDir, pending);
	return pending;
}

function getWarmReranker(
	dataDir: string,
	loader: (dir: string) => Promise<{ reranker?: Reranker; reason?: string }> = loadReranker,
): Promise<{ reranker?: Reranker; reason?: string }> {
	const cached = warmRerankers.get(dataDir);
	if (cached) return cached;
	if (warmRerankers.size >= 8) {
		const oldest = warmRerankers.keys().next().value;
		if (oldest !== undefined) warmRerankers.delete(oldest);
	}
	const pending = loader(dataDir).then(
		res => {
			if (!res.reranker && warmRerankers.get(dataDir) === pending) warmRerankers.delete(dataDir);
			return res;
		},
		err => {
			if (warmRerankers.get(dataDir) === pending) warmRerankers.delete(dataDir);
			throw err;
		},
	);
	warmRerankers.set(dataDir, pending);
	return pending;
}

const trimSnippet = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function formatRecallHits(hits: readonly Hit[], prefix: string): string {
	if (!hits.length) return `${prefix}no match; try other words, the person's own phrasing, or drop the date and project limits`;
	const rendered = hits.map((h, idx) => {
		const where = [h.room, h.project].filter(Boolean).join(" ");
		return `${idx + 1}. ${h.id} ${h.ts} ${h.kind}${where ? ` ${where}` : ""}\n   Q: ${trimSnippet(h.owner, 110)}\n   A: ${trimSnippet(h.answer, 110)}`;
	});
	return `${prefix}${rendered.join("\n")}`;
}

async function embedPhrasesParallel(
	db: Database,
	phrases: readonly string[],
	dataDir: string,
	loader?: (dir: string) => Promise<{ embedder?: Embedder; reason?: string }>,
): Promise<{ vecs?: Float32Array[]; reason?: string }> {
	if (vectorCount(db, MODEL_NAME).done === 0) return { reason: "no vectors stored yet" };
	const vecs: (Float32Array | undefined)[] = new Array(phrases.length);
	const misses: Array<{ key: string; phrase: string; indices: number[] }> = [];
	const missByKey = new Map<string, { key: string; phrase: string; indices: number[] }>();
	for (let i = 0; i < phrases.length; i++) {
		const phrase = phrases[i]!;
		const key = `${MODEL_NAME}\0${phrase.trim()}`;
		const hit = warmQueryVecs.get(key);
		if (hit) {
			warmQueryVecs.delete(key);
			warmQueryVecs.set(key, hit);
			vecs[i] = hit;
			continue;
		}
		let entry = missByKey.get(key);
		if (!entry) {
			entry = { key, phrase, indices: [] };
			missByKey.set(key, entry);
			misses.push(entry);
		}
		entry.indices.push(i);
	}
	if (misses.length === 0) return { vecs: vecs as Float32Array[] };
	try {
		const loaded = await getWarmEmbedder(dataDir, loader);
		if (!loaded.embedder) return { reason: loaded.reason };
		const embedder = loaded.embedder;
		const embedded = await Promise.all(misses.map(m => embedder.embed(m.phrase)));
		for (let i = 0; i < misses.length; i++) {
			const m = misses[i]!;
			const vec = embedded[i]!;
			if (warmQueryVecs.has(m.key)) warmQueryVecs.delete(m.key);
			while (warmQueryVecs.size >= WARM_QUERY_VEC_MAX) {
				const oldest = warmQueryVecs.keys().next().value;
				if (oldest === undefined) break;
				warmQueryVecs.delete(oldest);
			}
			warmQueryVecs.set(m.key, vec);
			for (const idx of m.indices) vecs[idx] = vec;
		}
		return { vecs: vecs as Float32Array[] };
	} catch (err) {
		return { reason: `embedding failed: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]}` };
	}
}

export async function runWarmRecall(
	params: WarmRecallParams,
	dataDir: string,
	deps: Omit<RecallRouteDeps, "dataDir"> = {},
): Promise<WarmRecallResult> {
	if (params.action !== undefined && params.action !== "search" && params.action !== "open") {
		return { ok: false, error: "action must be search or open", status: 400 };
	}
	const openId = typeof params.open === "string" ? params.open.trim() : "";
	const isOpen = params.action === "open" || openId.length > 0;

	if (isOpen) {
		if (!openId) return { ok: false, error: "open needs a doc id", status: 400 };
		let entry: WarmDbEntry;
		try {
			entry = acquireWarmDb(dataDir, deps.openDb);
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err), status: 404 };
		}
		try {
			const doc = openDoc(entry.db, openId, secretFileValues(dataDir));
			if (!doc) return { ok: false, error: `no doc ${openId}`, status: 404 };
			const rawNote = doc.rawFound ? "" : " (raw text gone, showing the indexed copy)";
			const text = `${doc.id} ${doc.ts} ${doc.kind} ${doc.room} ${doc.project} ${doc.file}:${doc.line}${rawNote}\nprev ${doc.prev || "-"} next ${doc.next || "-"}\n\nOWNER:\n${doc.owner}\n\nANSWER:\n${doc.answer}`;
			return { ok: true, text };
		} finally {
			releaseWarmDb(entry);
		}
	}

	const query = typeof params.query === "string" ? params.query.trim() : "";
	if (!query) return { ok: false, error: "search needs a query", status: 400 };

	let limit = 8;
	if (params.limit !== undefined) {
		if (typeof params.limit !== "number" || !Number.isFinite(params.limit)) {
			return { ok: false, error: "limit must be a positive integer", status: 400 };
		}
		limit = Math.trunc(params.limit);
		if (limit < 1 || limit > 50) return { ok: false, error: "limit must be between 1 and 50", status: 400 };
	}

	let entry: WarmDbEntry;
	try {
		entry = acquireWarmDb(dataDir, deps.openDb);
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err), status: 404 };
	}
	const db = entry.db;
	const dbSig = entry.sig;

	try {
		const also = Array.isArray(params.also)
			? params.also.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map(s => s.trim())
			: undefined;
		const after = typeof params.after === "string" && params.after.trim() ? params.after.trim() : undefined;
		const before = typeof params.before === "string" && params.before.trim() ? params.before.trim() : undefined;
		const project = typeof params.project === "string" && params.project.trim() ? params.project.trim() : undefined;
		const forcedKeyword = params.keyword === true;
		const doRerank = !forcedKeyword && params.noRerank !== true;
		const cacheKey = `${dataDir}\0${dbSig}\0${JSON.stringify([query, also ?? [], after ?? "", before ?? "", project ?? "", limit, forcedKeyword, doRerank])}`;
		const cachedText = warmSearchResults.get(cacheKey);
		if (cachedText !== undefined) {
			warmSearchResults.delete(cacheKey);
			warmSearchResults.set(cacheKey, cachedText);
			return { ok: true, text: cachedText };
		}
		const phrases = [query, ...(also ?? [])];

		const { vecs } = forcedKeyword
			? ({} as { vecs?: Float32Array[] })
			: await embedPhrasesParallel(db, phrases, dataDir, deps.loadEmbedder);

		let found: Hit[];
		try {
			found = search(
				db,
				{ query, also, after, before, project, limit: doRerank ? Math.max(limit, RERANK_POOL) : limit },
				vecs ? { mode: "hybrid", queryVecs: vecs, model: MODEL_NAME } : { mode: "keyword" },
			);
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err), status: 400 };
		}

		const ranked = doRerank
			? await rerankHits(db, query, found, dataDir, dir => getWarmReranker(dir, deps.loadReranker), { project })
			: { hits: found };
		const hits = ranked.hits.slice(0, limit);
		const note = vecs || forcedKeyword ? "" : "(keyword only)\n";
		const text = formatRecallHits(hits, note);
		if (!note && (!doRerank || !("reason" in ranked && ranked.reason))) {
			if (warmSearchResults.size >= WARM_RESULT_MAX) {
				const oldest = warmSearchResults.keys().next().value;
				if (oldest !== undefined) warmSearchResults.delete(oldest);
			}
			warmSearchResults.set(cacheKey, text);
		}
		return { ok: true, text };
	} finally {
		releaseWarmDb(entry);
	}
}

export async function routeRecall(
	req: Request,
	url: URL,
	deps: RecallRouteDeps,
): Promise<Response | undefined> {
	if (url.pathname !== "/api/recall" || req.method !== "POST") return undefined;
	let payload: Record<string, unknown>;
	try {
		payload = await body(req);
	} catch (err) {
		if (err instanceof BodyError) return json({ ok: false, error: err.message }, 400);
		throw err;
	}
	const result = await runWarmRecall(payload as WarmRecallParams, deps.dataDir, deps);
	if (result.ok) return json({ ok: true, text: result.text }, 200);
	return json({ ok: false, error: result.error }, result.status);
}
