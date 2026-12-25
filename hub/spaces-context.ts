import { buildProactiveContext } from "./proactive-recall.ts";
import { loadSpaces } from "./spaces.ts";

export type GatherContextOpts = {
	dataDir: string;
	query: string;
	convTarget?: string;
	messages?: { role: string; text: string; ts?: string }[];
	ledgerItems?: { id: string; what: string; due?: string; next?: string; state: string }[];
	maxChars?: number;
};

export type GatherContextResult = {
	packet: string;
	sources: {
		conversation: number;
		recall: number;
		ledger: number;
		spaces: number;
	};
	relatedSpaces: { id: string; title: string }[];
};

const STOP = new Set([
	"그리고", "그래서", "그런데", "하지만", "그냥", "지금", "오늘", "내일", "어제", "이번", "저번",
	"이거", "그거", "저거", "해줘", "해주세요", "만들어", "만들어줘", "정리", "스페이스", "space",
	"the", "and", "for", "with", "that", "this", "from", "make", "create",
]);

function extractTokens(text: string): string[] {
	const matches = text.toLowerCase().match(/[a-z0-9가-힣]{2,}/g) ?? [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const tok of matches) {
		if (STOP.has(tok) || seen.has(tok)) continue;
		seen.add(tok);
		out.push(tok);
	}
	return out;
}

function clipLine(text: string, limit: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, Math.max(1, limit - 1))}…` : flat;
}

function tokenHits(haystack: string, tokens: readonly string[]): number {
	if (!tokens.length) return 0;
	const lower = haystack.toLowerCase();
	let hits = 0;
	for (const t of tokens) {
		if (lower.includes(t)) hits++;
	}
	return hits;
}

function isDueWithinDays(due: string | undefined, nowMs: number, maxDaysAhead: number): boolean {
	if (!due) return false;
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due.trim());
	if (!m) return false;
	const dueMs = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59).getTime();
	const deltaDays = (dueMs - nowMs) / 86_400_000;
	return deltaDays >= -3 && deltaDays <= maxDaysAhead;
}

export function gatherSpaceContext(opts: GatherContextOpts): GatherContextResult {
	const maxChars = Math.max(200, Math.min(opts.maxChars ?? 4000, 12000));
	const query = String(opts.query ?? "").trim();
	const tokens = extractTokens(query);
	const nowMs = Date.now();

	const relatedSpaces: { id: string; title: string }[] = [];
	const spaceLines: string[] = [];
	try {
		const loaded = loadSpaces(opts.dataDir).spaces;
		const scored = loaded
			.map(s => ({
				space: s,
				score: tokenHits(`${s.id} ${s.title} ${s.description ?? ""}`, tokens),
			}))
			.filter(x => x.score > 0)
			.sort((a, b) => b.score - a.score)
			.slice(0, 5);
		for (const { space } of scored) {
			relatedSpaces.push({ id: space.id, title: space.title });
			const desc = space.description ? ` — ${clipLine(space.description, 80)}` : "";
			spaceLines.push(`- ${space.id}: ${space.title}${desc}`);
		}
	} catch (err) {
		void err;
	}

	const ledgerLines: string[] = [];
	if (Array.isArray(opts.ledgerItems)) {
		const open = opts.ledgerItems.filter(x => x.state === "open");
		const picked = open
			.filter(x => tokenHits(`${x.what} ${x.next ?? ""}`, tokens) > 0 || isDueWithinDays(x.due, nowMs, 7))
			.slice(0, 8);
		for (const item of picked) {
			const due = item.due ? `[${item.due}] ` : "";
			const next = item.next ? ` (다음: ${clipLine(item.next, 70)})` : "";
			ledgerLines.push(`- ${due}${clipLine(item.what, 110)}${next}`);
		}
	}

	const convLines: string[] = [];
	if (Array.isArray(opts.messages) && opts.messages.length) {
		const nonEmpty = opts.messages.filter(m => typeof m.text === "string" && m.text.trim().length > 0);
		const indexed = nonEmpty.map((m, idx) => ({
			m,
			idx,
			hits: tokenHits(m.text, tokens),
		}));
		const tail = indexed.slice(-8);
		const tailSet = new Set(tail.map(x => x.idx));
		const olderMatches = indexed
			.slice(0, Math.max(0, indexed.length - 8))
			.filter(x => x.hits > 0)
			.slice(-4);
		const chosen = [...olderMatches, ...tail]
			.filter((x, i, arr) => arr.findIndex(y => y.idx === x.idx) === i || !tailSet.has(x.idx))
			.sort((a, b) => a.idx - b.idx)
			.slice(-12);
		for (const { m } of chosen) {
			const role = m.role === "owner" || m.role === "user" ? "owner" : m.role || "assistant";
			convLines.push(`- [${role}] ${clipLine(m.text, 240)}`);
		}
	}

	const recallLines: string[] = [];
	if (query && opts.dataDir) {
		try {
			const rawRecall = buildProactiveContext({
				dataDir: opts.dataDir,
				text: query,
				convKey: opts.convTarget,
				now: nowMs,
				maxChars: Math.min(900, Math.floor(maxChars * 0.35)),
			});
			if (rawRecall) {
				const inner = rawRecall
					.replace(/^<proactive-context>\s*/i, "")
					.replace(/\s*<\/proactive-context>$/i, "")
					.trim();
				if (inner) {
					for (const line of inner.split("\n")) {
						const trimmed = line.trim();
						if (trimmed) recallLines.push(trimmed);
					}
				}
			}
		} catch (err) {
			void err;
		}
	}

	const sections: { header: string; lines: string[]; key: "spaces" | "ledger" | "conversation" | "recall" }[] = [
		{ header: "[Related Spaces]", lines: spaceLines, key: "spaces" },
		{ header: "[Open Ledger]", lines: ledgerLines, key: "ledger" },
		{ header: "[Conversation]", lines: convLines, key: "conversation" },
		{ header: "[Recall]", lines: recallLines, key: "recall" },
	];

	const blocks: string[] = [];
	const counts = { conversation: 0, recall: 0, ledger: 0, spaces: 0 };
	let used = 0;

	for (const sec of sections) {
		if (!sec.lines.length) continue;
		const sepCost = blocks.length ? 2 : 0;
		const headCost = sec.header.length + 1;
		if (used + sepCost + headCost + 12 > maxChars) continue;
		const kept: string[] = [];
		let secLen = sec.header.length;
		for (const line of sec.lines) {
			const add = 1 + line.length;
			if (used + sepCost + secLen + add > maxChars) {
				const rem = maxChars - (used + sepCost + secLen + 1);
				if (rem >= 20 && kept.length === 0) {
					kept.push(clipLine(line, rem));
					secLen += 1 + kept[0]!.length;
				}
				break;
			}
			kept.push(line);
			secLen += add;
		}
		if (!kept.length) continue;
		blocks.push(`${sec.header}\n${kept.join("\n")}`);
		used += sepCost + secLen;
		if (sec.key === "recall") {
			const bullets = kept.filter(l => l.startsWith("- ")).length;
			counts.recall = bullets || kept.length;
		} else {
			counts[sec.key] = kept.length;
		}
	}

	return {
		packet: blocks.join("\n\n").slice(0, maxChars),
		sources: counts,
		relatedSpaces: relatedSpaces.slice(0, counts.spaces || relatedSpaces.length),
	};
}
