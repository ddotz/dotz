import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { webAnswer } from "./approval-wire.ts";
import { compressResponse, compressStats } from "./compress.ts";
import { countOpenPendingThreads } from "./net-a2a.ts";
import { countPendingInContacts } from "./net-contacts.ts";
import { allNotices, resetNoticesForTest } from "./notices.ts";
import { putDecision } from "./notices-store.ts";
import { countSubagentTurns } from "./runtime/agy-subagent-tail.ts";
import { APP_CHUNKS, bundle, chunkBundle, coreI18nView, webSources } from "./webapp.ts";

describe("Phase 2 performance, memory, and linearizability guarantees", () => {
	test("compressResponse LRU retains >16 assets without thrashing big bundles", async () => {
		const bigBody = `const payload = "${"dotz-compress-lru-".repeat(20_000)}";`;
		expect(bigBody.length).toBeGreaterThan(200_000);
		const req = () => new Request("http://local/app.js", { headers: { "accept-encoding": "gzip, br" } });
		const bigKey = `W/"big-${Date.now()}"`;
		const first = await compressResponse(req(), new Response(bigBody, { headers: { "Content-Type": "text/javascript; charset=utf-8" } }), bigKey);
		expect(first.headers.get("content-encoding")).toBe("br");
		expect(brotliDecompressSync(Buffer.from(await first.arrayBuffer())).toString("utf8")).toBe(bigBody);

		// Populate 24 other assets (previously >16 cleared the whole memo).
		const filler = "x".repeat(4096);
		for (let i = 0; i < 24; i++) {
			const r = await compressResponse(req(), new Response(filler, { headers: { "Content-Type": "text/javascript; charset=utf-8" } }), `W/"chunk-${i}-${Date.now()}"`);
			expect(r.headers.get("content-encoding")).toBe("br");
		}

		// Re-requesting bigBody must hit LRU cache cleanly without recomputing compression.
		const before = compressStats();
		const warm = await compressResponse(req(), new Response(bigBody, { headers: { "Content-Type": "text/javascript; charset=utf-8" } }), bigKey);
		const after = compressStats();
		expect(warm.headers.get("content-encoding")).toBe("br");
		expect(brotliDecompressSync(Buffer.from(await warm.arrayBuffer())).toString("utf8")).toBe(bigBody);
		expect(after.hits).toBe(before.hits + 1);
		expect(after.misses).toBe(before.misses);
		expect(after.size).toBeGreaterThanOrEqual(25);
	});

	test("network pending counters stay accurate across add, mutate, close, and delete", () => {
		const dir = mkdtempSync(join(tmpdir(), "dotz-net-pending-"));
		try {
			const netDir = join(dir, "network");
			const thrDir = join(netDir, "threads");
			mkdirSync(thrDir, { recursive: true });

			writeFileSync(join(netDir, "contacts.json"), JSON.stringify([
				{ userId: "u1", status: "pending_in" },
				{ userId: "u2", status: "active" },
				{ userId: "u3", status: "pending_in" },
			]));
			const mkThread = (id: string, open: boolean) => ({
				id,
				contactId: "u2",
				contactName: "U2",
				topic: id,
				status: open ? "waiting_approval" : "active",
				autoTurns: 1,
				createdAt: "2027-01-01T00:00:00Z",
				updatedAt: "2027-01-01T00:00:00Z",
				entries: [],
				...(open ? { pending: { id: `p_${id}`, at: "2027-01-01T00:00:00Z", kind: "commit", summary: "s", draftReply: "d", reason: "r", status: "open" } } : {}),
			});
			writeFileSync(join(thrDir, "t1.json"), JSON.stringify(mkThread("t1", true)));
			writeFileSync(join(thrDir, "t2.json"), JSON.stringify(mkThread("t2", true)));
			writeFileSync(join(thrDir, "t3.json"), JSON.stringify(mkThread("t3", false)));

			expect(countPendingInContacts(dir)).toBe(2);
			expect(countOpenPendingThreads(dir)).toBe(2);

			// Mutate t1 closed, add t4 open, update contacts
			writeFileSync(join(thrDir, "t1.json"), JSON.stringify(mkThread("t1", false)));
			writeFileSync(join(thrDir, "t4.json"), JSON.stringify(mkThread("t4", true)));
			writeFileSync(join(netDir, "contacts.json"), JSON.stringify([{ userId: "u1", status: "active" }]));
			expect(countPendingInContacts(dir)).toBe(0);
			expect(countOpenPendingThreads(dir)).toBe(2);

			// Delete t2
			unlinkSync(join(thrDir, "t2.json"));
			expect(countOpenPendingThreads(dir)).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("countSubagentTurns delta checkpoint handles appends, partial lines, checkpoints, and truncation", () => {
		const dir = mkdtempSync(join(tmpdir(), "dotz-turns-cp-"));
		try {
			const tx = join(dir, "transcript.jsonl");
			const cp = join(dir, "turns.json");
			const planner = (i: number) => `${JSON.stringify({ step_index: i, type: "PLANNER_RESPONSE", content: "ok" })}\n`;
			const checkpoint = `${JSON.stringify({ step_index: 99, type: "CHECKPOINT", content: "compact" })}\n`;

			writeFileSync(tx, planner(1) + planner(2));
			expect(countSubagentTurns(tx, cp)).toBe(2);
			expect(countSubagentTurns(tx, cp)).toBe(2);

			// Append a partial (newline-less) line carrying the complete type field, then finish it.
			const line3 = planner(3);
			appendFileSync(tx, line3.slice(0, 45));
			expect(countSubagentTurns(tx, cp)).toBe(3);
			appendFileSync(tx, line3.slice(45) + planner(4));
			expect(countSubagentTurns(tx, cp)).toBe(4);
			expect(countSubagentTurns(tx)).toBe(4);

			// CHECKPOINT resets turn count; subsequent planner increments from 0.
			appendFileSync(tx, checkpoint + planner(5));
			expect(countSubagentTurns(tx, cp)).toBe(1);
			expect(countSubagentTurns(tx)).toBe(1);

			// Truncation / rewrite resets cleanly.
			writeFileSync(tx, planner(10) + planner(11) + planner(12));
			expect(countSubagentTurns(tx, cp)).toBe(3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("webAnswer linearizes concurrent taps on the same decision card so deliver runs exactly once", async () => {
		resetNoticesForTest();
		putDecision({
			key: "lin-test-1",
			title: "동시 클릭 선형화 확인 · 실행할까요?",
			detail: "두 탭에서 동시에 눌러도 한 번만 실행돼야 해요.",
			to: "main",
			open: "main",
			options: [
				{ n: 1, label: "실행", desc: "한 번만 실행" },
				{ n: 2, label: "취소", desc: "취소" },
			],
			group: 1,
		}, new Date().toISOString());
		const card = allNotices().find(n => n.key === "lin-test-1");
		expect(card).toBeDefined();
		expect(allNotices().filter(n => n.id === card!.id && n.decision?.state === "open").length).toBe(1);

		const delivered: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>(r => { release = r; });
		const deliver = async (a: { notice: string; text: string }) => {
			delivered.push(`${a.notice}:${a.text}`);
			await gate;
		};

		const p1 = webAnswer(card!.id, { n: 1, label: "실행" }, "local", deliver);
		const p2 = webAnswer(card!.id, { n: 1, label: "실행" }, "local", deliver);
		const p3 = webAnswer(card!.id, { n: 2, label: "취소" }, "local", deliver);
		release();
		const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

		expect(delivered.length).toBe(1);
		expect(r1.status).toBe(200);
		expect(r1.body.ok).toBe(true);
		expect(r2.status).toBe(200);
		expect(r2.body.already).toBe(true);
		expect(r3.status).toBe(200);
		expect(r3.body.already).toBe(true);
	});

	test("single-pass lazyI18nMap offloads chunk-exclusive keys while preserving core bundle and chunk bundles", () => {
		const { ko } = webSources();
		const fullCount = Object.keys(ko).length;
		const coreView = coreI18nView({ lang: "ko", catalog: ko });
		const coreCount = Object.keys(coreView.catalog).length;
		expect(fullCount).toBeGreaterThan(500);
		expect(coreCount).toBeLessThan(fullCount);
		expect(fullCount - coreCount).toBeGreaterThan(100);

		const js = bundle("js");
		expect(js.text.length).toBeGreaterThan(100_000);
		let checkedChunks = 0;
		for (const name of Object.keys(APP_CHUNKS)) {
			const c = chunkBundle(name, "js");
			if (c) {
				expect(c.text.length).toBeGreaterThan(0);
				checkedChunks++;
			}
		}
		expect(checkedChunks).toBeGreaterThan(10);
	});
});
