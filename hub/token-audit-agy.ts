import { existsSync, readFileSync } from "node:fs";
import type { Src } from "./session-sources.ts";
import { sessionIdOf } from "./session-sources.ts";

export type AgyGroupKey = "dotz:orch" | "dotz:worker" | "dotz:lane" | "vanilla:agy";

export type AgyGroupMetrics = {
	sessions: number;
	turns: number;
	tokens: number;
	turn1Ctx: number[];
	t2In: number;
	t2Cr: number;
};

export type AgyEfficiencySummary = {
	groups: Record<AgyGroupKey, AgyGroupMetrics>;
	hookDenials: number;
	hookDenialReasons: Record<string, number>;
	hookSoftWarns: number;
	hookSoftWarnReasons: Record<string, number>;
	workerSingleTurns: number;
	workerMultiTurns: number;
	workerTotalReads: number;
	workerExactDupReads: number;
	workerOverlapDupReads: number;
	invokeModels: Record<string, number>;
};

export type AgyAuditFinding = {
	flag: boolean;
	kind: string;
	who: string;
	what: string;
	amount: string;
	save: number;
	evidence?: string;
	fix?: string;
	tip?: string;
};

const HOOK_DENY_RE = /tool call denied by pre-tool hook:\s*([^\n]+)/i;
const HOOK_DENY_FLAG = 10;
const HOOK_DENY_NOTE = 3;
const ORCH_TURN1_NOTE_TOKENS = 42_000;
const WORKER_SINGLE_PCT_NOTE = 70;
const WORKER_SINGLE_MIN_TURNS = 30;
const WORKER_DUP_READ_NOTE = 10;

const emptyGroup = (): AgyGroupMetrics => ({ sessions: 0, turns: 0, tokens: 0, turn1Ctx: [], t2In: 0, t2Cr: 0 });

const median = (xs: readonly number[]): number => {
	if (!xs.length) return 0;
	const a = [...xs].sort((x, y) => x - y);
	const mid = Math.floor(a.length / 2);
	return a.length % 2 ? a[mid]! : Math.round((a[mid - 1]! + a[mid]!) / 2);
};

const SOFT_WARN_REASONS = new Set(["워커 컨텍스트 경고 상한", "워커 턴 경고 상한"]);

const normalizeDenyReason = (raw: string): string => {
	const cleaned = raw.replace(/\s+/g, " ").trim();
	if (/단독 셸.*dotz_find/i.test(cleaned)) return "단독 셸 목록(ls/find) -> dotz_find";
	if (/단독 셸.*dotz_search/i.test(cleaned)) return "단독 셸 검색(rg/grep) -> dotz_search";
	if (/manage_subagents|list로 폴링/i.test(cleaned)) return "manage_subagents list 폴링";
	if (/manage_task status/i.test(cleaned)) return "manage_task status 반복 폴링";
	if (/서브에이전트.*경고 이후 신규 탐색/i.test(cleaned)) return "워커 경고 후 탐색 차단";
	if (/서브에이전트 컨텍스트가.*강제 상한/i.test(cleaned)) return "워커 컨텍스트 강제 상한";
	if (/서브에이전트 컨텍스트가.*상한/i.test(cleaned)) return "워커 컨텍스트 경고 상한";
	if (/서브에이전트 턴 수가.*강제 상한/i.test(cleaned)) return "워커 턴 강제 상한";
	if (/서브에이전트 턴 수가.*경고 상한/i.test(cleaned)) return "워커 턴 경고 상한";
	if (/invoke_subagent의 Model/i.test(cleaned)) return "invoke_subagent Model 제한";
	if (/dotz 코드는 고치지/i.test(cleaned)) return "잠긴 dotz 코드 폴더 수정";
	if (/--max-time/i.test(cleaned)) return "curl --max-time 누락";
	return cleaned.slice(0, 72);
};

const unquoteArg = (v: unknown): string => {
	if (typeof v !== "string") return "";
	const trimmed = v.trim();
	if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			const parsed = JSON.parse(trimmed);
			return typeof parsed === "string" ? parsed : trimmed.slice(1, -1);
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	return trimmed;
};

const numericArg = (v: unknown): number => {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string") {
		const n = Number(unquoteArg(v));
		if (Number.isFinite(n)) return n;
	}
	return 0;
};

function classifyAgy(src: Src, byId: ReadonlyMap<string, Src>): AgyGroupKey {
	if (src.target === "orchestrator") return "dotz:orch";
	if (src.target?.startsWith("lane:")) return "dotz:lane";
	if (src.child) {
		const parent = src.parent ? byId.get(src.parent) : undefined;
		if (parent && !parent.target && !parent.child && parent.label.startsWith("agy ")) return "vanilla:agy";
		return "dotz:worker";
	}
	return "vanilla:agy";
}

export function analyzeAgyEfficiency(srcs: readonly Src[], since: number): AgyEfficiencySummary | undefined {
	const agySrcs = srcs.filter(s => s.runtime === "agy");
	if (!agySrcs.length) return undefined;
	const byId = new Map<string, Src>();
	for (const s of agySrcs) {
		const id = sessionIdOf(s.file);
		if (id) byId.set(id, s);
	}
	const out: AgyEfficiencySummary = {
		groups: {
			"dotz:orch": emptyGroup(),
			"dotz:worker": emptyGroup(),
			"dotz:lane": emptyGroup(),
			"vanilla:agy": emptyGroup(),
		},
		hookDenials: 0,
		hookDenialReasons: {},
		hookSoftWarns: 0,
		hookSoftWarnReasons: {},
		workerSingleTurns: 0,
		workerMultiTurns: 0,
		workerTotalReads: 0,
		workerExactDupReads: 0,
		workerOverlapDupReads: 0,
		invokeModels: {},
	};

	for (const src of agySrcs) {
		if (!existsSync(src.file)) continue;
		const groupKey = classifyAgy(src, byId);
		const isDotz = groupKey !== "vanilla:agy";
		const group = out.groups[groupKey];
		let raw = "";
		try {
			raw = readFileSync(src.file, "utf8");
		} catch (e) {
			const code = (e as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") continue;
			throw e;
		}
		const seenRanges = new Map<string, { s: number; e: number; edited: boolean }[]>();
		let sessionTurns = 0;
		let firstTurnSeen = false;
		for (const line of raw.split("\n")) {
			if (!line) continue;
			let step: Record<string, unknown>;
			try {
				step = JSON.parse(line) as Record<string, unknown>;
			} catch (e) {
				if (e instanceof SyntaxError) continue;
				throw e;
			}
			const ts = Date.parse(String(step.created_at ?? step.timestamp ?? ""));
			const inWindow = !Number.isFinite(ts) || ts >= since;

			if (step.type === "PLANNER_RESPONSE") {
				const input = typeof step.input_tokens === "number" && Number.isFinite(step.input_tokens) ? step.input_tokens : 0;
				const cr = typeof step.cache_read_tokens === "number" && Number.isFinite(step.cache_read_tokens) ? step.cache_read_tokens : 0;
				const outTok = typeof step.output_tokens === "number" && Number.isFinite(step.output_tokens) ? step.output_tokens : 0;
				const ctx = input + cr;
				const calls = Array.isArray(step.tool_calls) ? (step.tool_calls as { name?: unknown; args?: Record<string, unknown> }[]) : [];

				if (ctx > 0) {
					if (!firstTurnSeen) {
						firstTurnSeen = true;
						if (inWindow) group.turn1Ctx.push(ctx);
					} else if (inWindow) {
						group.t2In += input;
						group.t2Cr += cr;
					}
					if (inWindow) {
						sessionTurns++;
						group.turns++;
						group.tokens += ctx + outTok;
					}
				}

				if (inWindow && isDotz && calls.length) {
					if (groupKey === "dotz:worker") {
						if (calls.length === 1) out.workerSingleTurns++;
						else out.workerMultiTurns++;
					}
					for (const c of calls) {
						const name = String(c.name ?? "");
						const args = c.args ?? {};
						if (name === "invoke_subagent" && (groupKey === "dotz:orch" || groupKey === "dotz:lane")) {
							const model = unquoteArg(args.Model ?? args.model) || "(omitted)";
							out.invokeModels[model] = (out.invokeModels[model] ?? 0) + 1;
						}
						if (groupKey === "dotz:worker") {
							if (name === "edit_file" || name === "write_file") {
								const p = unquoteArg(args.Path ?? args.TargetFile);
								const list = p ? seenRanges.get(p) : undefined;
								if (list) for (const r of list) r.edited = true;
							} else if (name === "read_file") {
								const p = unquoteArg(args.Path);
								if (!p) continue;
								out.workerTotalReads++;
								const sl = numericArg(args.StartLine);
								const el = numericArg(args.EndLine);
								const s = sl > 0 ? sl : 1;
								const e = el > 0 ? el : 800;
								const prev = seenRanges.get(p) ?? [];
								const unedited = prev.filter(r => !r.edited);
								if (unedited.some(r => r.s <= s && r.e >= e)) out.workerExactDupReads++;
								else if (unedited.some(r => Math.max(r.s, s) <= Math.min(r.e, e))) out.workerOverlapDupReads++;
								prev.push({ s, e, edited: false });
								seenRanges.set(p, prev);
							}
						}
					}
				}
			} else if (inWindow && isDotz && (step.status === "ERROR" || step.status === "FAILED")) {
				const m = HOOK_DENY_RE.exec(String(step.content ?? ""));
				if (m) {
					const reason = normalizeDenyReason(m[1]!);
					if (SOFT_WARN_REASONS.has(reason)) {
						out.hookSoftWarns++;
						out.hookSoftWarnReasons[reason] = (out.hookSoftWarnReasons[reason] ?? 0) + 1;
					} else {
						out.hookDenials++;
						out.hookDenialReasons[reason] = (out.hookDenialReasons[reason] ?? 0) + 1;
					}
				}
			}
		}
		if (sessionTurns > 0) group.sessions++;
	}

	const totalSessions = Object.values(out.groups).reduce((n, g) => n + g.sessions, 0);
	return totalSessions > 0 ? out : undefined;
}

export function agyAuditFindings(summary: AgyEfficiencySummary | undefined): AgyAuditFinding[] {
	if (!summary) return [];
	const out: AgyAuditFinding[] = [];
	if (summary.hookDenials >= HOOK_DENY_NOTE) {
		const top = Object.entries(summary.hookDenialReasons)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 4)
			.map(([k, v]) => `${k} x${v}`)
			.join(", ");
		out.push({
			flag: summary.hookDenials >= HOOK_DENY_FLAG,
			kind: "훅 거부 반복",
			who: "dotz [agy]",
			tip: "훅 차단 규칙을 프롬프트·락에 반영",
			what: `PreToolUse 훅 거부 ${summary.hookDenials}회`,
			amount: `${summary.hookDenials}회 재시도 턴`,
			save: 0,
			evidence: top,
			fix: "제안: 반복 거부되는 도구 호출 패턴을 시스템/워커 프롬프트에 명시하거나 훅 경합을 점검하세요",
		});
	}
	const orchTurn1Med = median(summary.groups["dotz:orch"].turn1Ctx);
	if (summary.groups["dotz:orch"].turn1Ctx.length >= 2 && orchTurn1Med > ORCH_TURN1_NOTE_TOKENS) {
		const vanillaMed = median(summary.groups["vanilla:agy"].turn1Ctx);
		out.push({
			flag: false,
			kind: "초기 컨텍스트 증가",
			who: "dotz 오케스트레이터 [agy]",
			tip: "MODE·recall·MCP 스키마 증가분 확인",
			what: `1턴 초기 컨텍스트 중앙값 ${Math.round(orchTurn1Med / 1000)}K (기준 ${Math.round(ORCH_TURN1_NOTE_TOKENS / 1000)}K 초과)`,
			amount: `${Math.round(orchTurn1Med / 1000)}K tok/첫턴`,
			save: 0,
			evidence: vanillaMed > 0 ? `바닐라 agy 1턴 중앙값 ${Math.round(vanillaMed / 1000)}K` : undefined,
			fix: "제안: MODE.ko.md·recallText·MCP 도구 스키마의 최근 증가분을 점검하세요",
		});
	}
	const workerToolTurns = summary.workerSingleTurns + summary.workerMultiTurns;
	const singlePct = workerToolTurns > 0 ? Math.round((summary.workerSingleTurns / workerToolTurns) * 100) : 0;
	if (summary.workerExactDupReads >= WORKER_DUP_READ_NOTE || (workerToolTurns >= WORKER_SINGLE_MIN_TURNS && singlePct >= WORKER_SINGLE_PCT_NOTE)) {
		out.push({
			flag: false,
			kind: "워커 효율",
			who: "dotz 워커 [agy]",
			tip: "워커 병렬 배칭 및 중복 읽기 점검",
			what: `단일 도구 턴 ${singlePct}% (${summary.workerSingleTurns}/${workerToolTurns}), 미수정 완전 중복 읽기 ${summary.workerExactDupReads}회 (겹침 ${summary.workerOverlapDupReads}회)`,
			amount: `read_file ${summary.workerTotalReads}회 중 중복 ${summary.workerExactDupReads + summary.workerOverlapDupReads}회`,
			save: 0,
			fix: "제안: 워커 브리프에 병렬 읽기·다중 edit_file·셸 체이닝과 이미 읽은 파일 재읽기 금지 규칙이 반영되는지 확인하세요",
		});
	}
	return out;
}

const GROUP_LABELS: [AgyGroupKey, string][] = [
	["dotz:orch", "dotz 오케스트레이터"],
	["dotz:worker", "dotz 워커"],
	["dotz:lane", "dotz 레인"],
	["vanilla:agy", "바닐라 agy"],
];

export function formatAgyEfficiencySection(summary: AgyEfficiencySummary | undefined): string[] {
	if (!summary) return [];
	const rows = GROUP_LABELS.flatMap(([key, label]) => {
		const g = summary.groups[key];
		if (!g.sessions) return [];
		const turn1 = g.turn1Ctx.length ? `${Math.round(median(g.turn1Ctx) / 1000)}K` : "-";
		const perTurn = g.turns ? `${Math.round(g.tokens / g.turns / 1000)}K` : "-";
		const cacheDenom = g.t2In + g.t2Cr;
		const cacheHit = cacheDenom > 0 ? `${((g.t2Cr / cacheDenom) * 100).toFixed(1)}%` : "-";
		return [`| ${label} | ${g.sessions} | ${g.turns} | ${(g.tokens / 1e6).toFixed(1)}M | ${turn1} | ${perTurn} | ${cacheHit} |`];
	});
	if (!rows.length) return [];
	const lines = [
		"",
		"## agy 효율 계기판 (dotz vs 바닐라)",
		"",
		"| 구분 | 세션 | 턴 | 토큰 | 1턴 중앙 | 턴당 평균 | T2+ 캐시 적중 |",
		"|---|---|---|---|---|---|---|",
		...rows,
	];
	const notes: string[] = [];
	if (summary.hookDenials > 0) {
		const top = Object.entries(summary.hookDenialReasons)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 3)
			.map(([k, v]) => `${k} x${v}`)
			.join(", ");
		notes.push(`- 훅 거부: ${summary.hookDenials}회 (${top})`);
	}
	if (summary.hookSoftWarns > 0) {
		const top = Object.entries(summary.hookSoftWarnReasons)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 3)
			.map(([k, v]) => `${k} x${v}`)
			.join(", ");
		notes.push(`- 워커 상한 1회 경고: ${summary.hookSoftWarns}회 (${top})`);
	}
	const workerToolTurns = summary.workerSingleTurns + summary.workerMultiTurns;
	if (workerToolTurns > 0) {
		const singlePct = Math.round((summary.workerSingleTurns / workerToolTurns) * 100);
		notes.push(`- 워커 배칭·읽기: 단일 도구 턴 ${singlePct}% (${summary.workerSingleTurns}/${workerToolTurns}), 미수정 중복 read_file ${summary.workerExactDupReads}회 (겹침 ${summary.workerOverlapDupReads}회 / 총 ${summary.workerTotalReads}회)`);
	}
	const models = Object.entries(summary.invokeModels).sort((a, b) => b[1] - a[1]);
	if (models.length) {
		notes.push(`- 워커 모델 분포: ${models.map(([m, n]) => `${m} ${n}회`).join(", ")}`);
	}
	if (notes.length) lines.push("", ...notes);
	return lines;
}
