import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { preferenceSummaryForContext } from "./preference-graph.ts";
import { buildProactiveContext, loadRecentMails } from "./proactive-recall.ts";
import { loadSpaces } from "./spaces.ts";

type ContextMailInput = {
	key: string;
	subject: string;
	from?: string;
	summary?: string;
	preview?: string;
	todo?: string | string[];
	at?: string;
};

type ContextScheduleInput = {
	id: string;
	name?: string;
	text: string;
	at: string;
	kind?: string;
	paused?: boolean;
};

export type GatherContextOpts = {
	dataDir: string;
	query: string;
	convTarget?: string;
	messages?: { role: string; text: string; ts?: string }[];
	ledgerItems?: { id: string; what: string; due?: string; next?: string; state: string }[];
	mails?: ContextMailInput[];
	schedules?: ContextScheduleInput[];
	maxChars?: number;
};

export type GatherContextResult = {
	packet: string;
	sources: {
		conversation: number;
		recall: number;
		ledger: number;
		spaces: number;
		preferences: number;
		mail: number;
		schedules: number;
	};
	relatedSpaces: { id: string; title: string }[];
};

const STOP = new Set([
	"그리고", "그래서", "그런데", "하지만", "그냥", "지금", "오늘", "내일", "어제", "이번", "저번",
	"이거", "그거", "저거", "이런거", "이런것", "저런거", "하나", "조금", "많이", "전부", "모두",
	"해줘", "해주세요", "만들어", "만들어줘", "만들자", "하자", "해야함", "정리", "표기", "스페이스", "space",
	"the", "and", "for", "with", "that", "this", "from", "make", "create",
]);

const GENERAL_TODO_TOKENS = new Set([
	"할일", "투두", "체크리스트", "일정", "일정표", "계획", "계획표", "스케줄", "주간", "오늘", "내일",
	"이번주", "다음주", "담주", "마감", "준비물", "업무", "todo", "task", "tasks", "checklist", "schedule", "weekly",
]);

const KO_LONG_SUFFIX = /^([가-힣]{2,}?)(에서는|으로는|이라도|이나마|해야함|해주세요|해줘요|할까요|할게요|해볼까|해봐요|이랑|에서|으로|부터|까지|처럼|만큼|보다|하고|한테|에게|인지|인가|해줘|할래|할게|하는|했어|했다|됐어|인가요|인데요|거든요|잖아요|네요|해요|들도|들은|들을|들이|들의)$/;
const KO_SHORT_SUFFIX = /^([가-힣]{2,}?)(은|는|이|가|을|를|의|에|도|만|로|와|과|랑|들)$/;

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
	["항공권", "항공", "비행기", "티켓", "e-티켓", "이티켓", "공항", "flight", "airline", "ticket", "boarding", "airport"],
	["숙소", "호텔", "리조트", "풀빌라", "에어비앤비", "체크인", "hotel", "resort", "stay", "airbnb", "villa", "checkin"],
	["여행", "휴가", "투어", "trip", "travel", "vacation", "tour"],
	["오사카", "osaka", "간사이", "난바", "도톤보리", "kansai", "namba"],
	["도쿄", "tokyo", "하네다", "나리타", "신주쿠", "시부야", "haneda", "narita"],
	["제주", "제주도", "jeju"],
	["서울", "seoul", "인천", "incheon", "icn"],
	["싱가포르", "singapore", "창이", "changi"],
	["방콕", "bangkok"], ["파리", "paris"], ["런던", "london"], ["뉴욕", "nyc", "newyork"],
	["견적", "견적서", "가격표", "제안서", "quote", "estimate", "invoice", "proposal"],
	["예약", "확정", "예매", "reservation", "booking", "confirmed"],
	["예산", "비용", "가격", "budget", "cost", "price"],
	["미팅", "회의", "상담", "meeting", "consultation"],
	["인테리어", "시공", "도면", "실측", "interior"],
];

const SYNONYM_MAP = new Map<string, readonly string[]>();
for (const group of SYNONYM_GROUPS) {
	for (const term of group) {
		const prev = SYNONYM_MAP.get(term);
		SYNONYM_MAP.set(term, prev ? [...new Set([...prev, ...group])] : group);
	}
}

const SYSTEM_CRON_RE = /(?:^|\s)(?:ssh|bun|node|python3?|bash|sh|zsh|curl|wget|osascript|git)\s|\/Users\/|~\/|\/tmp\/|`[^`]+`|&&|\|\|/;

function stripKoSuffix(tok: string): string {
	if (!/^[가-힣]{3,}$/.test(tok)) return tok;
	const lm = KO_LONG_SUFFIX.exec(tok);
	if (lm && lm[1]!.length >= 2) return lm[1]!;
	const sm = KO_SHORT_SUFFIX.exec(tok);
	if (sm && sm[1]!.length >= 2) return sm[1]!;
	return tok;
}

export function extractSpaceContextTokens(text: string): string[] {
	const matches = text.toLowerCase().match(/[a-z0-9가-힣]{2,}/g) ?? [];
	const out: string[] = [];
	const seen = new Set<string>();
	const push = (w: string) => {
		if (w.length < 2 || STOP.has(w) || seen.has(w)) return;
		seen.add(w);
		out.push(w);
	};
	for (const raw of matches) {
		const base = stripKoSuffix(raw);
		push(base);
		if (base !== raw && !STOP.has(base)) push(raw);
		// 복합어 매칭: 토큰 안에 사전 키워드가 포함되어 있으면 함께 추출 (예: "신혼여행숙소" -> "신혼여행", "숙소")
		if (/^[가-힣]{4,}$/.test(base)) {
			for (const key of SYNONYM_MAP.keys()) {
				if (key.length >= 2 && key.length < base.length && base.includes(key)) push(key);
			}
		}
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
	const matchedGroups = new Set<readonly string[]>();
	for (const t of tokens) {
		if (lower.includes(t)) {
			hits++;
			const grp = SYNONYM_MAP.get(t);
			if (grp) matchedGroups.add(grp);
			continue;
		}
		const grp = SYNONYM_MAP.get(t);
		if (grp && !matchedGroups.has(grp) && grp.some(syn => lower.includes(syn))) {
			hits++;
			matchedGroups.add(grp);
		}
	}
	return hits;
}

function isSystemCronSchedule(s: ContextScheduleInput & { kind?: string }): boolean {
	if (s.kind === "task" || s.kind === "check") return true;
	return SYSTEM_CRON_RE.test(s.text);
}

function isDueWithinDays(due: string | undefined, nowMs: number, maxDaysAhead: number): boolean {
	if (!due) return false;
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due.trim());
	if (!m) return false;
	const dueMs = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59).getTime();
	const deltaDays = (dueMs - nowMs) / 86_400_000;
	return deltaDays >= -3 && deltaDays <= maxDaysAhead;
}

function isUpcomingSchedule(at: string, nowMs: number, maxDaysAhead: number): boolean {
	const ms = Date.parse(at);
	if (!Number.isFinite(ms)) return false;
	const deltaDays = (ms - nowMs) / 86_400_000;
	return deltaDays >= -1 && deltaDays <= maxDaysAhead;
}

function loadSchedulesFromDir(dataDir: string): ContextScheduleInput[] {
	if (!dataDir) return [];
	const file = join(dataDir, "schedules.json");
	if (!existsSync(file)) return [];
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (!Array.isArray(raw)) return [];
		const out: ContextScheduleInput[] = [];
		for (const s of raw) {
			if (!s || typeof s !== "object" || Array.isArray(s)) continue;
			const id = typeof s.id === "string" ? s.id.trim() : "";
			const text = typeof s.text === "string" ? s.text.trim() : "";
			const at = typeof s.at === "string" ? s.at.trim() : "";
			if (!id || !text || !at) continue;
			out.push({
				id,
				...(typeof s.name === "string" && s.name.trim() ? { name: s.name.trim() } : {}),
				text,
				at,
				...(typeof s.kind === "string" && s.kind.trim() ? { kind: s.kind.trim() } : {}),
				...(s.paused === true ? { paused: true } : {}),
			});
		}
		return out;
	} catch (err) {
		void err;
		return [];
	}
}

export function gatherSpaceContext(opts: GatherContextOpts): GatherContextResult {
	const maxChars = Math.max(200, Math.min(opts.maxChars ?? 4000, 12000));
	const query = String(opts.query ?? "").trim();
	const tokens = extractSpaceContextTokens(query);
	const isGeneralTodo = tokens.length > 0 && tokens.every(t => GENERAL_TODO_TOKENS.has(t));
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
	if (Array.isArray(opts.ledgerItems) && tokens.length) {
		const open = opts.ledgerItems.filter(x => x.state === "open");
		const picked = open
			.map(x => ({ x, hits: tokenHits(`${x.what} ${x.next ?? ""}`, tokens) }))
			.filter(r => r.hits > 0 || (isGeneralTodo && isDueWithinDays(r.x.due, nowMs, 7)))
			.sort((a, b) => b.hits - a.hits)
			.slice(0, 8)
			.map(r => r.x);
		for (const item of picked) {
			const due = item.due ? `[${item.due}] ` : "";
			const next = item.next ? ` (다음: ${clipLine(item.next, 70)})` : "";
			ledgerLines.push(`- ${due}${clipLine(item.what, 110)}${next}`);
		}
	}

	const convLines: string[] = [];
	if (Array.isArray(opts.messages) && opts.messages.length && tokens.length) {
		const nonEmpty = opts.messages.filter(m => typeof m.text === "string" && m.text.trim().length > 0);
		const indexed = nonEmpty.map((m, idx) => ({
			m,
			idx,
			hits: tokenHits(m.text, tokens),
		}));
		const matchedIndices = new Set<number>();
		for (const item of indexed) {
			if (item.hits > 0) matchedIndices.add(item.idx);
		}
		// 관련 메시지가 있을 때만 수집 (무관한 최근 대화 오염 차단)
		if (matchedIndices.size > 0) {
			const chosen = indexed
				.filter(x => matchedIndices.has(x.idx))
				.slice(-10);
			for (const { m } of chosen) {
				const role = m.role === "owner" || m.role === "user" ? "owner" : m.role || "assistant";
				convLines.push(`- [${role}] ${clipLine(m.text, 240)}`);
			}
		}
	}

	const mailLines: string[] = [];
	const rawMails: ContextMailInput[] = Array.isArray(opts.mails) ? opts.mails : loadRecentMails(opts.dataDir, nowMs);
	if (rawMails.length && tokens.length) {
		const scored = rawMails
			.map(m => {
				const todoText = Array.isArray(m.todo) ? m.todo.filter(Boolean).join("; ") : (m.todo ?? "");
				const score = tokenHits(m.subject, tokens) * 2 + tokenHits(`${m.subject} ${m.from ?? ""} ${m.summary ?? ""} ${m.preview ?? ""} ${todoText}`, tokens);
				const atMs = m.at ? Date.parse(m.at) : Number.NaN;
				return { m, todoText, score, atMs: Number.isFinite(atMs) ? atMs : 0 };
			})
			.filter(x => x.score > 0)
			.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.atMs - a.atMs))
			.slice(0, 5);
		for (const { m, todoText } of scored) {
			const date = m.at && /^\d{4}-\d{2}-\d{2}/.test(m.at) ? `[${m.at.slice(0, 10)}] ` : "";
			const from = m.from ? ` (${clipLine(m.from, 40)})` : "";
			const base = m.summary || m.preview || "";
			const todoTag = todoText && !base.includes(todoText) ? ` [할일: ${clipLine(todoText, 70)}]` : "";
			const detail = base ? ` — ${clipLine(base, 120)}${todoTag}` : todoText ? ` — [할일: ${clipLine(todoText, 90)}]` : "";
			mailLines.push(`- ${date}${clipLine(m.subject, 80)}${from}${detail}`);
		}
	}

	const scheduleLines: string[] = [];
	const rawSchedules = Array.isArray(opts.schedules) ? opts.schedules : loadSchedulesFromDir(opts.dataDir);
	if (rawSchedules.length && tokens.length) {
		const picked = rawSchedules
			.filter(s => !s.paused && !isSystemCronSchedule(s))
			.map(s => {
				const hits = tokenHits(`${s.name ?? ""} ${s.text}`, tokens);
				const upcoming = isUpcomingSchedule(s.at, nowMs, 7);
				const atMs = Date.parse(s.at);
				return { s, hits, upcoming, atMs: Number.isFinite(atMs) ? atMs : Number.MAX_SAFE_INTEGER };
			})
			.filter(x => x.hits > 0 || (isGeneralTodo && x.upcoming))
			.sort((a, b) => (b.hits !== a.hits ? b.hits - a.hits : a.atMs - b.atMs))
			.slice(0, 5);
		for (const { s } of picked) {
			const atLabel = /^\d{4}-\d{2}-\d{2}/.test(s.at) ? s.at.slice(0, 16).replace("T", " ") : clipLine(s.at, 20);
			const label = s.name && !s.text.includes(s.name) ? `${clipLine(s.name, 40)}: ${clipLine(s.text, 100)}` : clipLine(s.text || s.name || "", 120);
			scheduleLines.push(`- [${atLabel}] ${label}`);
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
				includePreferences: false,
				includeSpaces: false,
				includeMail: false,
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

	const prefLines: string[] = [];
	if (opts.dataDir) {
		try {
			const rawPref = preferenceSummaryForContext(opts.dataDir, query, Math.min(400, Math.floor(maxChars * 0.25)));
			if (rawPref) {
				for (const line of rawPref.split("\n")) {
					const trimmed = line.trim();
					if (trimmed) prefLines.push(trimmed);
				}
			}
		} catch (err) {
			void err;
		}
	}

	const sections: { header: string; lines: string[]; key: "spaces" | "mail" | "schedules" | "ledger" | "preferences" | "conversation" | "recall" }[] = [
		{ header: "[Related Spaces]", lines: spaceLines, key: "spaces" },
		{ header: "[Related Mail]", lines: mailLines, key: "mail" },
		{ header: "[Upcoming Schedules]", lines: scheduleLines, key: "schedules" },
		{ header: "[Open Ledger]", lines: ledgerLines, key: "ledger" },
		{ header: "[Owner Preferences]", lines: prefLines, key: "preferences" },
		{ header: "[Conversation]", lines: convLines, key: "conversation" },
		{ header: "[Recall]", lines: recallLines, key: "recall" },
	];

	const blocks: string[] = [];
	const counts = { conversation: 0, recall: 0, ledger: 0, spaces: 0, preferences: 0, mail: 0, schedules: 0 };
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
