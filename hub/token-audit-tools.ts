import { existsSync, readFileSync } from "node:fs";
import type { Runtime, Src } from "./session-sources.ts";

export type AuditedToolRuntime = Exclude<Runtime, "agy">;

export type RuntimeToolMetrics = {
	sessions: number;
	toolTurns: number;
	singleToolTurns: number;
	toolCalls: number;
	toolErrors: number;
	guardBlocks: number;
	readCalls: number;
	dupExactReads: number;
	oversizedOut: number;
	blockReasons: Record<string, number>;
	errTools: Record<string, number>;
};

export type RuntimeToolsSummary = Record<AuditedToolRuntime, RuntimeToolMetrics>;

export type RuntimeToolFinding = {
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

const OVERSIZED_BYTES = 20_000;
const GUARD_BLOCK_FLAG = 10;
const GUARD_BLOCK_NOTE = 5;
const ERR_RATE_FLAG_PCT = 15;
const ERR_RATE_FLAG_MIN_CALLS = 30;
const ERR_RATE_NOTE_PCT = 10;
const ERR_RATE_NOTE_MIN_CALLS = 20;
const DUP_READ_NOTE = 10;
const RT_LABEL: Record<AuditedToolRuntime, string> = { omo: "OmO", omp: "omp", claude: "Claude" };

const emptyMetrics = (): RuntimeToolMetrics => ({
	sessions: 0,
	toolTurns: 0,
	singleToolTurns: 0,
	toolCalls: 0,
	toolErrors: 0,
	guardBlocks: 0,
	readCalls: 0,
	dupExactReads: 0,
	oversizedOut: 0,
	blockReasons: {},
	errTools: {},
});

const bump = (map: Record<string, number>, key: string): void => {
	map[key] = (map[key] ?? 0) + 1;
};

const parseTs = (v: unknown): number | undefined => {
	if (typeof v === "number" && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
	if (typeof v === "string" && v) {
		const ms = Date.parse(v);
		if (Number.isFinite(ms)) return ms;
	}
	return undefined;
};

const normalizeBlockReason = (raw: string): string => {
	const cleaned = raw.replace(/\s+/g, " ").trim();
	if (/state\.json,\s*RULES\.md|오너 메모는 메인 세션만/i.test(cleaned)) return "공유 파일 직접 수정 차단";
	if (/\|\s*tail\b|\|\s*head\b|status is the last command/i.test(cleaned)) return "파이프 종료코드 은폐(| head/| tail)";
	if (/external-impact commands/i.test(cleaned)) return "워커 외부 영향 명령 차단";
	if (/custom plugin/i.test(cleaned)) return "커스텀 플러그인 차단";
	if (/재시작 대기 중/i.test(cleaned)) return "재시작 대기 중 스폰 보류";
	if (/Worker brief rejected/i.test(cleaned)) return "워커 브리프 규칙 미달";
	if (/dotz 코드는 고치지/i.test(cleaned)) return "잠긴 dotz 코드 폴더 수정";
	if (/privacy list|de-identified/i.test(cleaned)) return "공개 게시 개인정보/커밋 규칙 차단";
	return cleaned.slice(0, 72);
};

const extractResultText = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const block of content) {
		if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
			out += (block as { text: string }).text;
		}
	}
	return out;
};

const isWriteTool = (name: string): boolean => /(?:edit|write|patch|bash|eval|shell|notebook)/i.test(name);

export function analyzeRuntimeTools(srcs: readonly Src[], since: number): RuntimeToolsSummary | undefined {
	const targets = srcs.filter((s): s is Src & { runtime: AuditedToolRuntime } => s.runtime === "omo" || s.runtime === "omp" || s.runtime === "claude");
	if (!targets.length) return undefined;
	const out: RuntimeToolsSummary = { omo: emptyMetrics(), omp: emptyMetrics(), claude: emptyMetrics() };
	let anyCalls = 0;

	for (const src of targets) {
		if (!existsSync(src.file)) continue;
		let raw: string;
		try {
			raw = readFileSync(src.file, "utf8");
		} catch (e) {
			if ((e as NodeJS.ErrnoException)?.code === "ENOENT") continue;
			throw e;
		}
		const bucket = out[src.runtime];
		let countedSession = false;
		const readSeen = new Map<string, number>();
		let writeEpoch = 0;
		const idToTool = new Map<string, string>();

		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			let entry: Record<string, any>;
			try {
				entry = JSON.parse(line) as Record<string, any>;
			} catch (e) {
				if (e instanceof SyntaxError) continue;
				throw e;
			}
			const msg = (entry.message && typeof entry.message === "object" ? entry.message : entry) as Record<string, any>;
			const ts = parseTs(entry.timestamp ?? msg.timestamp);
			if (ts !== undefined && ts < since) continue;

			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				const calls = msg.content.filter((b: any) => b && (b.type === "toolCall" || b.type === "tool_use"));
				if (!calls.length) continue;
				if (!countedSession) {
					bucket.sessions++;
					countedSession = true;
				}
				bucket.toolTurns++;
				if (calls.length === 1) bucket.singleToolTurns++;
				for (const c of calls) {
					const name = String(c.name ?? "?");
					const args = (c.arguments && typeof c.arguments === "object" ? c.arguments : c.input && typeof c.input === "object" ? c.input : {}) as Record<string, unknown>;
					bucket.toolCalls++;
					anyCalls++;
					if (typeof c.id === "string" && c.id) idToTool.set(c.id, name);
					if (name === "read" || name === "Read") {
						bucket.readCalls++;
						const filePath = String(args.path ?? args.file_path ?? "");
						if (filePath) {
							const key = `${filePath}:${args.offset ?? 0}:${args.limit ?? 0}`;
							if (readSeen.get(key) === writeEpoch) bucket.dupExactReads++;
							else readSeen.set(key, writeEpoch);
						}
					} else if (isWriteTool(name)) {
						writeEpoch++;
					}
				}
			} else if (msg.role === "toolResult" || (msg.role === "user" && Array.isArray(msg.content))) {
				const items = msg.role === "toolResult" ? [msg] : msg.content.filter((b: any) => b && b.type === "tool_result");
				for (const tr of items) {
					const name = String(tr.toolName ?? idToTool.get(String(tr.toolCallId ?? tr.tool_use_id ?? "")) ?? "?");
					const content = extractResultText(tr.content);
					if (Buffer.byteLength(content, "utf8") > OVERSIZED_BYTES) bucket.oversizedOut++;
					const guardHit = /^Blocked by dotz|^orchestrator-guard:/i.test(content.trim()) || /Worker brief rejected by the guard/i.test(content);
					const isErr = Boolean(tr.isError || tr.is_error || guardHit);
					if (!isErr) continue;
					bucket.toolErrors++;
					bump(bucket.errTools, name);
					if (guardHit) {
						bucket.guardBlocks++;
						bump(bucket.blockReasons, normalizeBlockReason(content.split("\n")[0] ?? content));
					}
				}
			}
		}
	}
	return anyCalls > 0 ? out : undefined;
}

const topEntries = (map: Record<string, number>, limit = 4): string =>
	Object.entries(map)
		.sort((a, b) => b[1] - a[1])
		.slice(0, limit)
		.map(([k, v]) => `${k} x${v}`)
		.join(", ");

export function formatRuntimeToolsSection(summary: RuntimeToolsSummary | undefined): string[] {
	if (!summary) return [];
	const rows = (["omo", "omp", "claude"] as const).filter(rt => summary[rt].toolCalls > 0);
	if (!rows.length) return [];
	const lines = [
		"",
		"## 런타임별 툴콜 효율 (OmO · omp · Claude)",
		"",
		"| 런타임 | 세션 | 툴콜 | 턴당 호출 | 단일도구 턴 | 에러율 | 가드 차단 | 미수정 중복 읽기 | >20KB 출력 |",
		"|---|---|---|---|---|---|---|---|---|",
		...rows.map(rt => {
			const m = summary[rt];
			const avg = m.toolTurns ? (m.toolCalls / m.toolTurns).toFixed(2) : "-";
			const single = m.toolTurns ? `${Math.round((m.singleToolTurns * 100) / m.toolTurns)}%` : "-";
			const errPct = m.toolCalls ? `${((m.toolErrors * 100) / m.toolCalls).toFixed(1)}%` : "-";
			return `| ${RT_LABEL[rt]} | ${m.sessions} | ${m.toolCalls} | ${avg} | ${single} | ${errPct} (${m.toolErrors}) | ${m.guardBlocks} | ${m.dupExactReads}/${m.readCalls} | ${m.oversizedOut} |`;
		}),
	];
	for (const rt of rows) {
		const m = summary[rt];
		if (m.guardBlocks > 0) lines.push(`- ${RT_LABEL[rt]} 가드 차단 상위: ${topEntries(m.blockReasons)}`);
		if (m.toolErrors > 0) lines.push(`- ${RT_LABEL[rt]} 에러 도구 상위: ${topEntries(m.errTools)}`);
	}
	return lines;
}

export function runtimeToolFindings(summary: RuntimeToolsSummary | undefined): RuntimeToolFinding[] {
	if (!summary) return [];
	const out: RuntimeToolFinding[] = [];
	for (const rt of ["omo", "omp", "claude"] as const) {
		const m = summary[rt];
		if (m.toolCalls === 0) continue;
		const who = `${RT_LABEL[rt]} 툴콜`;
		if (m.guardBlocks >= GUARD_BLOCK_NOTE) {
			out.push({
				flag: m.guardBlocks >= GUARD_BLOCK_FLAG,
				kind: "가드 차단",
				who,
				what: `가드·훅에 막힌 툴콜이 ${m.guardBlocks}회 발생`,
				amount: `${m.guardBlocks}회 / ${m.toolCalls}콜`,
				save: 0,
				evidence: topEntries(m.blockReasons),
				fix: "제안: 반복 차단 규칙을 브리프(guard-brief.ts) 또는 워커 규칙(WORKER_RULE)에 반영해 사전 예방",
				tip: "반복 차단 규칙의 프롬프트·브리프 정렬 점검",
			});
		}
		const errPct = (m.toolErrors * 100) / m.toolCalls;
		if ((m.toolCalls >= ERR_RATE_FLAG_MIN_CALLS && errPct >= ERR_RATE_FLAG_PCT) || (m.toolCalls >= ERR_RATE_NOTE_MIN_CALLS && errPct >= ERR_RATE_NOTE_PCT)) {
			out.push({
				flag: m.toolCalls >= ERR_RATE_FLAG_MIN_CALLS && errPct >= ERR_RATE_FLAG_PCT,
				kind: "툴콜 에러",
				who,
				what: `도구 실행 에러율이 ${errPct.toFixed(1)}%로 높음`,
				amount: `${m.toolErrors}/${m.toolCalls}콜 (${errPct.toFixed(1)}%)`,
				save: 0,
				evidence: topEntries(m.errTools),
				fix: "제안: 에러 상위 도구의 인자 정규화·사전 힌트·가드 문구 확인",
				tip: "에러 상위 도구 원인 확인",
			});
		}
		if (m.dupExactReads >= DUP_READ_NOTE) {
			out.push({
				flag: false,
				kind: "중복 읽기",
				who,
				what: `미수정 파일 동일 범위 재읽기가 ${m.dupExactReads}회 발생`,
				amount: `정확 중복 ${m.dupExactReads}회 / 총 읽기 ${m.readCalls}회`,
				save: 0,
				fix: "제안: 워커 브리프에 병렬 읽기·미수정 재읽기 금지 규칙이 실렸는지 점검",
				tip: "워커 브리프 재읽기 방지 규칙 점검",
			});
		}
	}
	return out;
}
