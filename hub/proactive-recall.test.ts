import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProactiveContext, PROACTIVE_MAX_CHARS } from "./proactive-recall.ts";
import { ingest, openRecall } from "./recall-index.ts";

let dir = "";
const NOW = Date.parse("2026-12-14T14:00:00+09:00");

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-proactive-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function writeRecipe(slug: string, name: string, when: string, body: string): string {
	const rdir = join(dir, "custom", "recipes", slug);
	mkdirSync(rdir, { recursive: true });
	const file = join(rdir, "recipe.md");
	writeFileSync(file, `---\nname: ${name}\nwhen: ${when}\n---\n${body}\n`);
	return file;
}

function seedRecallDoc(opts: { id: string; project: string; tsMs: number; owner: string; answer: string }): void {
	const db = openRecall(dir);
	try {
		const n = Number(
			db.query("INSERT INTO docs(id, file, line, off, entry, ts, ts_ms, room, project, cwd, session, title, kind, owner, answer, text_hash) VALUES (?, 'f.jsonl', 1, 0, 'e1', ?, ?, 'web', ?, '/repo', 's1', 't', 'owner', ?, ?, 'h')")
				.run(opts.id, new Date(opts.tsMs).toISOString(), opts.tsMs, opts.project, opts.owner, opts.answer).lastInsertRowid,
		);
		const tok = (s: string) => s.toLowerCase().replace(/[^a-z0-9\uAC00-\uD7A3]+/g, " ").trim();
		db.query("INSERT INTO fts(rowid, owner, answer, meta) VALUES (?, ?, ?, ?)").run(n, tok(opts.owner), tok(opts.answer), tok(`${opts.project} web owner`));
	} finally {
		db.close();
	}
}

describe("buildProactiveContext", () => {
	test("skips empty, command, and trivial one-word replies", () => {
		writeRecipe("deploy-site", "사이트 배포", "클라우드플레어 배포할 때", "1. bun run build");
		writeFileSync(join(dir, "ledger.json"), JSON.stringify([{ id: "l1", what: "세금 신고", due: "2026-12-15", state: "open", source: { kind: "conversation" }, created: "2026-12-10T00:00:00Z" }]));
		for (const trivial of ["", "  ", "응", "고마워", "고마워요!", "ok", "OK.", "확인", "/status", "!help", "1)"]) {
			expect(buildProactiveContext({ text: trivial, dataDir: dir, now: NOW })).toBe("");
		}
	});

	test("matches recipes by when/title keywords and surfaces path and trigger hint", () => {
		const file = writeRecipe("cf-deploy", "클라우드플레어 배포", "정적 사이트 배포하거나 페이지 올릴 때", "wrangler pages deploy");
		writeRecipe("invoice-pdf", "영수증 정리", "법인카드 영수증 정산할 때", "pdf merge");
		const out = buildProactiveContext({ text: "이번 정적 사이트 배포 진행해줘", dataDir: dir, now: NOW });
		expect(out).toContain("<proactive-context>");
		expect(out).toContain("Matched recipes:");
		expect(out).toContain("클라우드플레어 배포");
		expect(out).toContain(file);
		expect(out).not.toContain("영수증 정리");
	});

	test("surfaces urgent ledger items due within 3 days or overdue and ignores distant or closed items", () => {
		writeFileSync(join(dir, "ledger.json"), JSON.stringify([
			{ id: "a", what: "계약서 날인", due: "2026-12-12", next: "도장 찍기", state: "open", source: { kind: "mail" }, created: "2026-12-01T00:00:00Z" },
			{ id: "b", what: "분기 보고서 제출", due: "2026-12-17", state: "open", source: { kind: "conversation" }, created: "2026-12-02T00:00:00Z" },
			{ id: "c", what: "내년 계획안", due: "2026-12-28", state: "open", source: { kind: "conversation" }, created: "2026-12-03T00:00:00Z" },
			{ id: "d", what: "완료된 항목", due: "2026-12-14", state: "done", source: { kind: "conversation" }, created: "2026-12-03T00:00:00Z" },
		]));
		const out = buildProactiveContext({ text: "오늘 우선 처리할 업무 정리해줘", dataDir: dir, now: NOW });
		expect(out).toContain("OVERDUE 2026-12-12");
		expect(out).toContain("계약서 날인");
		expect(out).toContain("분기 보고서 제출");
		expect(out).not.toContain("내년 계획안");
		expect(out).not.toContain("완료된 항목");
	});

	test("surfaces last 3 deduplicated same-day corrections and ignores previous days", () => {
		const lines = [
			{ ts: "2026-12-13T18:00:00+09:00", topic: "copy", conv: "main", text: "어제 정정한 문구" },
			{ ts: "2026-12-14T09:00:00+09:00", topic: "ui", conv: "main", text: "여백 너무 넓어" },
			{ ts: "2026-12-14T10:00:00+09:00", topic: "copy", conv: "main", text: "영어 쓰지 마" },
			{ ts: "2026-12-14T10:30:00+09:00", topic: "copy", conv: "main", text: "영어 쓰지 마" },
			{ ts: "2026-12-14T11:00:00+09:00", topic: "no-card", conv: "main", text: "카드로 물어봐" },
			{ ts: "2026-12-14T12:00:00+09:00", topic: "not-applied", conv: "main", text: "버튼 색 아직 안 바뀜" },
		];
		writeFileSync(join(dir, "corrections.jsonl"), `${lines.map(l => JSON.stringify(l)).join("\n")}\n`);
		const out = buildProactiveContext({ text: "새 화면 레이아웃 잡아줘", dataDir: dir, convKey: "main", now: NOW });
		expect(out).not.toContain("어제 정정한 문구");
		expect(out).not.toContain("여백 너무 넓어");
		expect(out).toContain("영어 쓰지 마");
		expect(out).toContain("카드로 물어봐");
		expect(out).toContain("버튼 색 아직 안 바뀜");
	});

	test("surfaces top high-confidence FTS recall matches and stays strictly under char budget", () => {
		const db = openRecall(dir);
		ingest(db, { roots: [], dataDir: dir });
		db.close();
		seedRecallDoc({
			id: "hit-1",
			project: "ch:900",
			tsMs: NOW - 86_400_000,
			owner: "redis cache invalidation strategy for billing webhook",
			answer: "Use versioned keys with 5m TTL and purge on Stripe invoice paid webhook.",
		});
		seedRecallDoc({
			id: "hit-2",
			project: "ch:111",
			tsMs: NOW - 60 * 86_400_000,
			owner: "lunch menu recommendation nearby office",
			answer: "Try the noodle shop across the street.",
		});
		writeRecipe("billing-cache", "Billing Cache", "redis cache billing webhook invalidation", "run cache purge");
		writeFileSync(join(dir, "ledger.json"), JSON.stringify(
			Array.from({ length: 8 }, (_, i) => ({ id: `l${i}`, what: `긴급 작업 항목 번호 ${i} ${"상세내용".repeat(12)}`, due: "2026-12-15", state: "open", source: { kind: "conversation" }, created: "2026-12-10T00:00:00Z" })),
		));
		writeFileSync(join(dir, "corrections.jsonl"), `${Array.from({ length: 5 }, (_, i) => JSON.stringify({ ts: `2026-12-14T1${i}:00:00+09:00`, topic: "ui", conv: "main", text: `정정 사항 ${i} ${"반복금지".repeat(15)}` })).join("\n")}\n`);

		const out = buildProactiveContext({ text: "Check redis cache invalidation for billing webhook", project: "ch:900", dataDir: dir, convKey: "main", now: NOW });

		expect(out.length).toBeGreaterThan(0);
		expect(out.length).toBeLessThanOrEqual(PROACTIVE_MAX_CHARS);
		expect(out.endsWith("</proactive-context>")).toBe(true);
		expect(out).toContain("hit-1");
		expect(out).not.toContain("hit-2");
	});

	test("deduplicates urgent ledger and recent corrections per sessionStamp while preserving per-turn semantic recall", () => {
		const db = openRecall(dir);
		ingest(db, { roots: [], dataDir: dir });
		db.close();
		seedRecallDoc({
			id: "hit-dedup",
			project: "ch:900",
			tsMs: NOW - 86_400_000,
			owner: "redis cache invalidation strategy for billing webhook",
			answer: "Use versioned keys with 5m TTL.",
		});
		writeFileSync(join(dir, "ledger.json"), JSON.stringify([{ id: "l1", what: "계약서 날인", due: "2026-12-15", state: "open", source: { kind: "conversation" }, created: "2026-12-10T00:00:00Z" }]));
		writeFileSync(join(dir, "corrections.jsonl"), `${JSON.stringify({ ts: "2026-12-14T10:00:00+09:00", topic: "copy", conv: "main", text: "영어 쓰지 마" })}\n`);

		const first = buildProactiveContext({ text: "Check redis cache invalidation for billing webhook", project: "ch:900", dataDir: dir, convKey: "main", sessionStamp: "s-1|", now: NOW });
		expect(first).toContain("계약서 날인");
		expect(first).toContain("영어 쓰지 마");
		expect(first).toContain("hit-dedup");

		const second = buildProactiveContext({ text: "Check redis cache invalidation for billing webhook", project: "ch:900", dataDir: dir, convKey: "main", sessionStamp: "s-1|", now: NOW });
		expect(second).not.toContain("계약서 날인");
		expect(second).not.toContain("영어 쓰지 마");
		expect(second).toContain("hit-dedup");

		const afterCompact = buildProactiveContext({ text: "Check redis cache invalidation for billing webhook", project: "ch:900", dataDir: dir, convKey: "main", sessionStamp: "s-1|2026-12-14T14:30:00Z", now: NOW });
		expect(afterCompact).toContain("계약서 날인");
		expect(afterCompact).toContain("영어 쓰지 마");

		writeFileSync(join(dir, "ledger.json"), JSON.stringify([{ id: "l2", what: "세금 신고", due: "2026-12-15", state: "open", source: { kind: "conversation" }, created: "2026-12-10T00:00:00Z" }]));
		const afterChange = buildProactiveContext({ text: "Check redis cache invalidation for billing webhook", project: "ch:900", dataDir: dir, convKey: "main", sessionStamp: "s-1|2026-12-14T14:30:00Z", now: NOW });
		expect(afterChange).toContain("세금 신고");
	});
});
