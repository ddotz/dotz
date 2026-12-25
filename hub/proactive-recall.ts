import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { indexPath, openRecall, tokenize } from "./recall-index.ts";
import { renderRecentCorrections, renderUrgentLedger } from "./recall-parts.ts";
import { PROJECT_BOOST, projectMatches, recencyBoost } from "./recall-search.ts";

export const PROACTIVE_MAX_CHARS = 950;

export interface ProactiveOpts {
	readonly text: string;
	readonly project?: string;
	readonly dataDir: string;
	readonly convKey?: string;
	readonly sessionStamp?: string;
	readonly now?: number;
	readonly maxChars?: number;
}

const TRIVIAL_REPLY = /^(?:응|어|네|예|ㅇㅇ|ㄱㄱ|고마워|고마워요|감사|감사해|감사해요|감사합니다|알겠어|알겠어요|오케이|확인|확인했어|좋아|좋아요|됐어|됐어요|수고|수고했어|ok|okay|yes|no|yep|nope|thx|thanks|thank you|ty|k|kk|y|n|\d{1,2}\)?)\s*[.!?~]*$/i;
const COMMAND = /^\s*[/!]\S/;
const STOPWORDS = new Set([
	"그리고", "그래서", "그런데", "하지만", "그냥", "지금", "오늘", "내일", "어제", "이번", "저번", "여기", "거기", "저기",
	"이거", "그거", "저거", "이것", "그것", "저것", "좀", "해줘", "해주세요", "해줘요", "알려줘", "알려주세요", "보여줘",
	"확인해", "확인", "부탁", "다시", "한번", "있어", "있나요", "없어", "어때", "어떻게", "무엇", "what", "when", "where",
	"which", "with", "from", "that", "this", "have", "please", "about", "into", "your", "just", "also", "then", "than",
]);
const FTS_BM25_LIMIT = -1.2;

const clip = (s: string, max: number): string => {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, Math.max(1, max - 1))}…` : flat;
};

function meaningfulTokens(text: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const t of tokenize(text)) {
		if (t.length < 2 || STOPWORDS.has(t) || seen.has(t)) continue;
		seen.add(t);
		out.push(t);
	}
	return out;
}

function isTrivial(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length < 2) return true;
	if (COMMAND.test(trimmed)) return true;
	if (TRIVIAL_REPLY.test(trimmed)) return true;
	return false;
}

interface RecipeMeta { slug: string; name: string; when: string; path: string; tokens: Set<string>; titleTokens: Set<string> }

const recipeCache = new Map<string, { sig: string; items: RecipeMeta[] }>();

function loadRecipes(dataDir: string): RecipeMeta[] {
	const root = join(dataDir, "custom", "recipes");
	if (!existsSync(root)) return [];
	const dirs = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort();
	const files: { slug: string; path: string; sig: string }[] = [];
	for (const slug of dirs) {
		const path = join(root, slug, "recipe.md");
		if (!existsSync(path)) continue;
		const st = statSync(path);
		files.push({ slug, path, sig: `${slug}:${st.size}:${st.mtimeMs}` });
	}
	const sig = files.map(f => f.sig).join("|");
	const cached = recipeCache.get(root);
	if (cached && cached.sig === sig) return cached.items;
	const items: RecipeMeta[] = [];
	for (const f of files) {
		const raw = readFileSync(f.path, "utf8").replace(/\r\n?/g, "\n");
		const fm = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
		const head = fm?.[1] ?? "";
		const name = /^name:\s*(.+)$/m.exec(head)?.[1]?.trim() || f.slug;
		const when = /^when:\s*(.+)$/m.exec(head)?.[1]?.trim() || "";
		const titleTokens = new Set(meaningfulTokens(`${f.slug.replace(/-/g, " ")} ${name}`));
		const tokens = new Set([...titleTokens, ...meaningfulTokens(when)]);
		if (tokens.size) items.push({ slug: f.slug, name, when, path: f.path, tokens, titleTokens });
	}
	if (recipeCache.size > 16) recipeCache.clear();
	recipeCache.set(root, { sig, items });
	return items;
}

function matchRecipes(queryTokens: readonly string[], dataDir: string, maxChars: number): string {
	if (!queryTokens.length) return "";
	const recipes = loadRecipes(dataDir);
	if (!recipes.length) return "";
	const scored: { r: RecipeMeta; score: number }[] = [];
	for (const r of recipes) {
		let hits = 0;
		let titleHits = 0;
		for (const t of queryTokens) {
			if (r.tokens.has(t)) hits++;
			if (r.titleTokens.has(t)) titleHits++;
		}
		if (hits === 0) continue;
		const coverage = hits / Math.max(1, r.tokens.size);
		const strongTitle = titleHits >= 1 && queryTokens.some(t => t.length >= 3 && r.titleTokens.has(t));
		if (hits >= 2 || strongTitle || coverage >= 0.4) scored.push({ r, score: hits + titleHits * 1.5 + coverage });
	}
	if (!scored.length) return "";
	scored.sort((a, b) => b.score - a.score);
	const lines = ["Matched recipes:"];
	let used = lines[0]!.length;
	for (const { r } of scored.slice(0, 2)) {
		const hint = r.when ? ` — ${clip(r.when, 70)}` : "";
		const line = `- ${r.name}${hint} (${r.path})`;
		if (used + line.length + 1 > maxChars) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.length > 1 ? lines.join("\n") : "";
}

interface FtsRow { id: string; ts_ms: number; project: string; room: string; title: string; kind: string; owner: string; answer: string; rank: number }

const dbCache = new Map<string, { sig: string; db: ReturnType<typeof openRecall> }>();
let dbExitHooked = false;
const closeQuiet = (db: ReturnType<typeof openRecall> | undefined): void => {
	if (!db) return;
	try { db.close(); } catch (err) { void err; }
};

function getRecallDb(dataDir: string): ReturnType<typeof openRecall> | undefined {
	const p = indexPath(dataDir);
	let sig: string;
	try {
		const st = statSync(p, { bigint: true });
		sig = `${st.ino}|${st.mtimeNs}|${st.size}`;
	} catch (err) {
		void err;
		closeQuiet(dbCache.get(p)?.db);
		dbCache.delete(p);
		return undefined;
	}
	const hit = dbCache.get(p);
	if (hit && hit.sig === sig) return hit.db;
	if (hit) {
		closeQuiet(hit.db);
		dbCache.delete(p);
	}
	if (!dbExitHooked) {
		dbExitHooked = true;
		process.on("exit", () => {
			for (const entry of dbCache.values()) closeQuiet(entry.db);
			dbCache.clear();
		});
	}
	if (dbCache.size >= 8) {
		const firstKey = dbCache.keys().next().value!;
		closeQuiet(dbCache.get(firstKey)?.db);
		dbCache.delete(firstKey);
	}
	const db = openRecall(dataDir, true);
	dbCache.set(p, { sig, db });
	return db;
}

function matchRecallFts(queryTokens: readonly string[], project: string | undefined, dataDir: string, nowMs: number, maxChars: number): string {
	if (queryTokens.length < 2 && !(queryTokens.length === 1 && (queryTokens[0]?.length ?? 0) >= 4)) return "";
	const db = getRecallDb(dataDir);
	if (!db) return "";
	const match = queryTokens.slice(0, 12).map(t => `"${t}"`).join(" OR ");
	const rows = db.query<FtsRow, [string, number]>(
		"SELECT d.id, d.ts_ms, d.project, d.room, d.title, d.kind, d.owner, d.answer, bm25(fts, 5.0, 1.0, 2.0) AS rank FROM fts JOIN docs d ON d.n = fts.rowid WHERE fts MATCH ? ORDER BY rank LIMIT ?",
	).all(match, 8);
	if (!rows.length) return "";
	const qSet = new Set(queryTokens);
	const ranked: { row: FtsRow; score: number }[] = [];
	for (const row of rows) {
		if (row.kind === "recipe" || row.kind === "ledger") continue;
		const docTokens = new Set(meaningfulTokens(`${row.owner} ${row.answer} ${row.title} ${row.project}`));
		let overlap = 0;
		for (const t of qSet) if (docTokens.has(t)) overlap++;
		const ratio = overlap / Math.max(1, qSet.size);
		const strongBm25 = row.rank <= FTS_BM25_LIMIT;
		const enoughOverlap = overlap >= 2 || (qSet.size === 1 && overlap === 1 && strongBm25);
		if (!enoughOverlap || (ratio < 0.34 && overlap < 3)) continue;
		const base = Math.max(0.1, -row.rank) * (0.5 + ratio);
		const mult = (projectMatches(row, project) ? PROJECT_BOOST : 1) * recencyBoost(row.ts_ms, nowMs);
		ranked.push({ row, score: base * mult });
	}
	if (!ranked.length) return "";
	ranked.sort((a, b) => b.score - a.score);
	const lines = ["Related recall:"];
	let used = lines[0]!.length;
	for (const { row } of ranked.slice(0, 2)) {
		const day = row.ts_ms > 0 ? new Date(row.ts_ms + 9 * 3600_000).toISOString().slice(0, 10) : "";
		const tag = [day, row.project].filter(Boolean).join(" ");
		const qPart = clip(row.owner, 65);
		const aPart = clip(row.answer, 80);
		const line = `- [${tag || row.kind}] ${qPart} => ${aPart} (${row.id})`;
		if (used + line.length + 1 > maxChars) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.length > 1 ? lines.join("\n") : "";
}

const sentStaticHash = new Map<string, string>();

export function buildProactiveContext(opts: ProactiveOpts): string {
	const maxChars = opts.maxChars ?? PROACTIVE_MAX_CHARS;
	if (!opts.dataDir || maxChars < 60 || isTrivial(opts.text)) return "";
	const nowMs = opts.now ?? Date.now();
	const queryTokens = meaningfulTokens(opts.text);
	const wrapper = "<proactive-context>\n\n</proactive-context>";
	let budget = maxChars - wrapper.length;
	const blocks: string[] = [];
	const push = (block: string) => {
		if (!block) return;
		const cost = block.length + (blocks.length ? 2 : 0);
		if (cost <= budget) {
			blocks.push(block);
			budget -= cost;
		}
	};

	push(matchRecipes(queryTokens, opts.dataDir, Math.min(240, budget)));
	const corrections = renderRecentCorrections(opts.dataDir, nowMs, Math.min(240, budget), { convKey: opts.convKey });
	const urgent = renderUrgentLedger(opts.dataDir, nowMs, Math.min(220, budget), { project: opts.project });
	if (corrections || urgent) {
		let includeStatic = true;
		if (opts.sessionStamp) {
			const key = `${opts.sessionStamp}|${opts.convKey ?? ""}|${opts.project ?? ""}`;
			const hash = createHash("sha1").update(`${corrections}\0${urgent}`).digest("hex");
			if (sentStaticHash.get(key) === hash) {
				includeStatic = false;
			} else {
				if (sentStaticHash.size >= 64) sentStaticHash.clear();
				sentStaticHash.set(key, hash);
			}
		}
		if (includeStatic) {
			push(corrections);
			push(urgent);
		}
	}
	if (budget > 80) push(matchRecallFts(queryTokens, opts.project, opts.dataDir, nowMs, budget));

	if (!blocks.length) return "";
	const out = `<proactive-context>\n${blocks.join("\n\n")}\n</proactive-context>`;
	return out.length <= maxChars ? out : `${out.slice(0, maxChars - "</proactive-context>".length - 1).trimEnd()}\n</proactive-context>`;
}
