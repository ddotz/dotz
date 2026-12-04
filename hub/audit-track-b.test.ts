import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createFleetLaunch, SENT_DONE_TTL_MS } from "./fleet-launch.ts";
import { createLedger, extractMailDeadline, registerMailDeadline } from "./ledger.ts";
import { createMailSummarizer } from "./mail-summary.ts";
import { recallContract } from "./recall-contract.ts";
import { EXTRA_MEMORY_CAP, newestLines, OWNER_CAP, renderExtraMemory } from "./recall-parts.ts";
import { compactOwnerMemory, ownerMemoryBlock } from "./reflect.ts";
import { fakeHub, json, on, run } from "./test-web.ts";
import { appAsset, bundle, webBuild } from "./webapp.ts";
import { briefContext, briefPrompt } from "./zele.ts";

describe("Track B audit improvements", () => {
	describe("B-1: morning brief unifies all mail sources & ledger + mail deadline registration", () => {
		test("briefPrompt unifies external/custom mail sources (last 24h) and open/due ledger items", () => {
			const now = new Date("2026-12-04T08:00:00+09:00").getTime();
			const mails = [
				{ key: "zele-m1", source: "zele", id: "m1", subject: "일정 확인 요청", from: "kim@example.com", at: new Date(now - 2 * 3_600_000).toISOString(), reply: "needs" as const, summary: "오후 미팅 시간 확인 요청이에요." },
				{ key: "workmail-m2", source: "workmail", id: "m2", subject: "계약서 검토 부탁드립니다", from: "lee@partner.example", at: new Date(now - 5 * 3_600_000).toISOString(), reply: "needs" as const, summary: "계약서 검토가 필요해요.\n**12월 5일까지 수정안 회신**해 주세요." },
				{ key: "portal-m3", source: "portal", id: "m3", subject: "견적서 초안 확인", from: "park@vendor.example", at: new Date(now - 10 * 3_600_000).toISOString(), reply: "draft" as const, summary: "견적서 초안이 대기 중이에요." },
				{ key: "workmail-fyi", source: "workmail", id: "m4", subject: "주간 공유", from: "info@partner.example", at: new Date(now - 3 * 3_600_000).toISOString(), summary: "참고 공유 메일이에요." },
				{ key: "zele-out", source: "zele", id: "m5", subject: "Re: 회신", from: "me@example.com", dir: "out" as const, at: new Date(now - 1 * 3_600_000).toISOString() },
				{ key: "workmail-old", source: "workmail", id: "m6", subject: "지난주 요청", from: "old@partner.example", at: new Date(now - 48 * 3_600_000).toISOString(), reply: "needs" as const },
			];
			const ledgerItems = [
				{ id: "l1", what: "세무 자료 제출", source: { kind: "mail" as const, ref: "workmail-old" }, due: "2026-12-03", next: "회계팀 회신", state: "open" as const, created: "2026-12-01T00:00:00Z" },
				{ id: "l2", what: "견적 수정본 회신", source: { kind: "mail" as const, ref: "workmail-m2" }, due: "2026-12-04", state: "open" as const, created: "2026-12-03T00:00:00Z" },
				{ id: "l3", what: "주간 보고서 초안", source: { kind: "conversation" as const }, due: "2026-12-06", state: "open" as const, created: "2026-12-03T00:00:00Z" },
				{ id: "l4", what: "이미 끝난 항목", source: { kind: "conversation" as const }, due: "2026-12-04", state: "done" as const, created: "2026-12-01T00:00:00Z", closed: "2026-12-03T00:00:00Z" },
			];

			const ctx = briefContext("2026-12-04", { now, mails, ledgerItems });
			expect(ctx.recentMailCount).toBe(4);
			expect(ctx.unreplied.map(m => m.key)).toEqual(["zele-m1", "workmail-m2", "portal-m3"]);
			expect(ctx.ledger.overdue.map(x => x.id)).toEqual(["l1"]);
			expect(ctx.ledger.dueToday.map(x => x.id)).toEqual(["l2"]);
			expect(ctx.ledger.soon.map(x => x.id)).toEqual(["l3"]);

			const prompt = briefPrompt("2026-12-04", "", "", true, ctx);
			expect(prompt).toContain("workmail");
			expect(prompt).toContain("portal");
			expect(prompt).toContain("계약서 검토 부탁드립니다");
			expect(prompt).toContain("새 메일 4통, 답장할 메일 3통");
			expect(prompt).toContain("세무 자료 제출");
			expect(prompt).toContain("견적 수정본 회신");
			expect(prompt).not.toContain("이미 끝난 항목");
			expect(prompt).not.toContain("지난주 요청");
			expect(prompt).toContain("do not skip");
		});

		test("extractMailDeadline detects Korean/ISO/relative deadlines and ignores non-actionable noise", () => {
			const refDate = new Date("2026-12-04T09:00:00+09:00");
			const d1 = extractMailDeadline({
				subject: "Re: 계약서 수정 검토 요청",
				summary: "파트너사가 계약서 수정본 검토를 요청했어요.\n**2026-12-08까지 수정 의견을 회신**해 주세요.",
				refDate,
			});
			expect(d1?.due).toBe("2026-12-08");
			expect(d1?.what).toContain("계약서 수정 검토 요청");

			const d2 = extractMailDeadline({
				subject: "발주서 확인 부탁드립니다",
				summary: "담당자가 발주서 확인을 요청했어요.\n**12월 10일까지 확인 후 회신**해 주세요.",
				refDate,
			});
			expect(d2?.due).toBe("2026-12-10");

			const d3 = extractMailDeadline({
				subject: "견적서 제출",
				summary: "내일까지 최종 견적서를 제출해 주세요.",
				refDate,
			});
			expect(d3?.due).toBe("2026-12-05");

			const none = extractMailDeadline({
				subject: "12월 정기 뉴스레터",
				summary: "12월 10일 행사 소식을 안내하는 메일이에요.\n따로 할 일은 없어요.",
				refDate,
			});
			expect(none).toBeUndefined();
		});

		test("registerMailDeadline deduplicates by mail ref even after completion and wires into summarizer", async () => {
			const dir = mkdtempSync(join(tmpdir(), "dotz-b1-ledger-"));
			try {
				const nowMs = new Date("2026-12-04T09:00:00+09:00").getTime();
				const store = createLedger({ file: join(dir, "ledger.json"), now: () => nowMs });
				const rec = {
					key: "workmail-42",
					source: "workmail",
					id: "42",
					subject: "연말 정산 자료 제출 요청",
					from: "hr@partner.example",
					at: new Date(nowMs).toISOString(),
					reply: "needs" as const,
				};
				const summarizer = createMailSummarizer({
					model: async () => "인사팀이 연말 정산 자료 제출을 요청했어요.\n**12월 9일까지 자료를 제출**해 주세요.",
					get: k => (k === rec.key ? rec : undefined),
					store: (_k, summary) => {
						(rec as any).summary = summary;
						return true;
					},
					changed: () => {},
					onSummary: (r, summary) => {
						registerMailDeadline(store, { key: r.key, subject: r.subject, summary, refDate: new Date(nowMs) });
					},
				});
				summarizer.request(rec.key, { body: "12월 9일까지 연말 정산 자료를 제출해 주세요." });
				await summarizer.drain();

				expect(store.list().length).toBe(1);
				expect(store.list()[0]!.due).toBe("2026-12-09");
				expect(store.list()[0]!.source).toEqual({ kind: "mail", ref: "workmail-42" });

				// Repeat call must not duplicate
				const dup = registerMailDeadline(store, { key: rec.key, subject: rec.subject, summary: (rec as any).summary, refDate: new Date(nowMs) });
				expect(dup.added).toBe(false);
				expect(store.list().length).toBe(1);

				// Even after owner marks done, same mail ref must not be re-added
				store.done(store.list()[0]!.id);
				const afterDone = registerMailDeadline(store, { key: rec.key, subject: rec.subject, summary: (rec as any).summary, refDate: new Date(nowMs) });
				expect(afterDone.added).toBe(false);
				expect(store.list().length).toBe(1);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	describe("B-2: owner.md 2-tier injection, extra memory/*.md injection, and nightly compaction", () => {
		test("newestLines preserves both top core invariants (~1500 chars) and bottom recent updates (~1500 chars) under OWNER_CAP", () => {
			const core = Array.from({ length: 30 }, (_, i) => `- [핵심 규칙 ${i + 1}] 변하지 않는 핵심 선호와 원칙 내용 ${"가".repeat(45)}`).join("\n");
			const middle = Array.from({ length: 60 }, (_, i) => `- [중간 기록 ${i + 1}] 오래된 일회성 메모 ${"나".repeat(50)}`).join("\n");
			const recent = Array.from({ length: 30 }, (_, i) => `- [최근 동향 ${i + 1}] 이번 주 진행 맥락 ${"다".repeat(45)}`).join("\n");
			const big = `## 핵심 불변 규칙\n${core}\n\n## 최근 동향\n${middle}\n${recent}`;
			expect(big.length).toBeGreaterThan(8000);

			const out = newestLines(big, "/data/memory/owner.md", OWNER_CAP);
			expect(out.length).toBeLessThanOrEqual(OWNER_CAP);
			expect(out).toContain("핵심 규칙 1]");
			expect(out).toContain("최근 동향 30]");
			expect(out).toContain("/data/memory/owner.md");
		});

		test("newestLines splits legacy unstructured oversized owner.md into top core + bottom recent", () => {
			const lines = Array.from({ length: 120 }, (_, i) => `- 항목 ${i + 1}: ${"내용".repeat(30)}`).join("\n");
			const out = newestLines(lines, "/data/memory/owner.md", OWNER_CAP);
			expect(out.length).toBeLessThanOrEqual(OWNER_CAP);
			expect(out).toContain("항목 1:");
			expect(out).toContain("항목 120:");
		});

		test("renderExtraMemory injects 1-line index + small (<=2KB) full content under strict token budget while excluding observations and backups", () => {
			const dir = mkdtempSync(join(tmpdir(), "dotz-b2-mem-"));
			try {
				const mem = join(dir, "memory");
				mkdirSync(mem, { recursive: true });
				writeFileSync(join(mem, "owner.md"), "# Owner\n- core");
				writeFileSync(join(mem, "boundaries.md"), "# Boundaries");
				writeFileSync(join(mem, "observations.md"), "- obs should not be injected");
				writeFileSync(join(mem, "owner.bak.md"), "- backup excluded");
				writeFileSync(join(mem, "alpha.corrupt-123.md"), "- corrupt excluded");
				writeFileSync(join(mem, "project-alpha.md"), "# 알파 프로젝트\n- 배포 창은 매주 금요일 오전\n- 담당 팀 공용 채널 사용");
				writeFileSync(join(mem, "large-guide.md"), `# 대용량 가이드\n${"긴 문서 내용입니다.\n".repeat(300)}`);

				const extra = renderExtraMemory(mem);
				expect(extra.length).toBeLessThanOrEqual(EXTRA_MEMORY_CAP);
				expect(extra).toContain("project-alpha.md");
				expect(extra).toContain("배포 창은 매주 금요일 오전");
				expect(extra).toContain("large-guide.md");
				expect(extra).not.toContain("긴 문서 내용입니다.");
				expect(extra).not.toContain("observations.md");
				expect(extra).not.toContain("owner.bak.md");
				expect(extra).not.toContain("alpha.corrupt-123.md");

				// Many small files must still strictly respect EXTRA_MEMORY_CAP
				for (let i = 0; i < 12; i++) {
					writeFileSync(join(mem, `extra-${String(i).padStart(2, "0")}.md`), `# 추가 메모 ${i}\n${"내용".repeat(120)}`);
				}
				const bounded = renderExtraMemory(mem);
				expect(bounded.length).toBeLessThanOrEqual(EXTRA_MEMORY_CAP);

				// recallContract integrates extra memory automatically
				const pkg = join(import.meta.dir, "..");
				const rc = recallContract(dir, pkg);
				expect(rc.text).toContain("project-alpha.md");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test("reflect ownerMemoryBlock prompts 2-tier compaction when oversized and compactOwnerMemory preserves both tiers", () => {
			const dir = mkdtempSync(join(tmpdir(), "dotz-b2-reflect-"));
			try {
				const ownerFile = join(dir, "owner.md");
				const big = [
					"# Owner",
					...Array.from({ length: 80 }, (_, i) => `- [${i < 10 ? "01-01" : "12-03"}] 사실 ${i + 1}: ${"설명".repeat(25)}`),
				].join("\n");
				writeFileSync(ownerFile, big);

				const block = ownerMemoryBlock(ownerFile);
				expect(block).toContain("핵심 불변 규칙");
				expect(block).toContain("최근 동향");
				expect(block).toContain(ownerFile);

				const compacted = compactOwnerMemory(big, OWNER_CAP);
				expect(compacted.length).toBeLessThanOrEqual(OWNER_CAP);
				expect(compacted).toContain("## 핵심 불변 규칙");
				expect(compacted).toContain("## 최근 동향");
				expect(compacted).toContain("사실 1:");
				expect(compacted).toContain("사실 80:");

				// Already compacted 2-tier file under cap produces no redundant prompt block
				writeFileSync(ownerFile, compacted);
				expect(ownerMemoryBlock(ownerFile)).toBe("");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	describe("B-3: desktop shell sidebar panel toggle separated from main #back chevron", () => {
		test("1280px places panel-left-close/open toggle inside sidebar header separated from #back, keeping accessibility and 390px layout clean", async () => {
			const hub = fakeHub();
			try {
				const v = await hub.view({ width: 1280, height: 800 });
				const { waitFor, ev } = on(v);
				await v.navigate(`${hub.origin}/#harness`);
				await waitFor(`typeof go === "function" && current === "harness"`);

				const open = await ev<{
					inSide: boolean;
					sameRow: boolean;
					togRight: number;
					sideRight: number;
					backLeft: number;
					icon: string;
					ariaLabel: string;
					ariaExpanded: string;
					focusable: boolean;
					overflow: boolean;
				}>(`(() => {
					const tog = document.querySelector("#side-tog"), brand = document.querySelector("#brand"), side = document.querySelector(".side"), back = document.querySelector("#back");
					tog.focus();
					const tr = tog.getBoundingClientRect(), br = brand.getBoundingClientRect(), sr = side.getBoundingClientRect(), bkr = back.getBoundingClientRect();
					return {
						inSide: !!tog.closest(".side") && !!tog.closest(".side-head"),
						sameRow: Math.abs((tr.top + tr.height / 2) - (br.top + br.height / 2)) <= 4 && tr.left >= br.right - 2,
						togRight: Math.round(tr.right),
						sideRight: Math.round(sr.right),
						backLeft: Math.round(bkr.left),
						icon: tog.dataset.icon || "",
						ariaLabel: tog.getAttribute("aria-label") || "",
						ariaExpanded: tog.getAttribute("aria-expanded") || "",
						focusable: document.activeElement === tog,
						overflow: document.documentElement.scrollWidth > innerWidth,
					};
				})()`);
				expect(open.inSide).toBe(true);
				expect(open.sameRow).toBe(true);
				expect(open.togRight).toBeLessThanOrEqual(open.sideRight);
				expect(open.backLeft - open.togRight).toBeGreaterThanOrEqual(24);
				expect(open.icon).toBe("panel-left-close");
				expect(open.ariaLabel).toContain("접기");
				expect(open.ariaExpanded).toBe("true");
				expect(open.focusable).toBe(true);
				expect(open.overflow).toBe(false);

				await run(v, "sideToggle()");
				const folded = await ev<{ icon: string; ariaExpanded: string; togRight: number; sideRight: number; backLeft: number; overflow: boolean }>(`(() => {
					const tog = document.querySelector("#side-tog"), side = document.querySelector(".side"), back = document.querySelector("#back");
					const tr = tog.getBoundingClientRect(), sr = side.getBoundingClientRect(), bkr = back.getBoundingClientRect();
					return { icon: tog.dataset.icon || "", ariaExpanded: tog.getAttribute("aria-expanded") || "", togRight: Math.round(tr.right), sideRight: Math.round(sr.right), backLeft: Math.round(bkr.left), overflow: document.documentElement.scrollWidth > innerWidth };
				})()`);
				expect(folded.icon).toBe("panel-left-open");
				expect(folded.ariaExpanded).toBe("false");
				expect(folded.togRight).toBeLessThanOrEqual(folded.sideRight);
				expect(folded.backLeft - folded.togRight).toBeGreaterThanOrEqual(24);
				expect(folded.overflow).toBe(false);
				await run(v, "sideToggle()");

				const v390 = await hub.view({ width: 390, height: 844 });
				await v390.navigate(`${hub.origin}/#harness`);
				await on(v390).waitFor(`typeof go === "function" && current === "harness"`);
				const mob = await on(v390).ev<{ togHidden: boolean; overflow: boolean }>(`({ togHidden: getComputedStyle(document.querySelector("#side-tog")).display === "none", overflow: document.documentElement.scrollWidth > innerWidth })`);
				expect(mob).toEqual({ togHidden: true, overflow: false });
			} finally {
				await hub.stop();
			}
		});
	});

	describe("B-4: frontend lazy chunks (<420KB JS / <100KB CSS gzip), harness diff-patch, and hFileEditor reqSeq guard", () => {
		test("initial /app.js gzip < 420KB, /app.css gzip < 100KB, and lazy chunks serve with ETag/immutable headers", async () => {
			const jsRes = await appAsset(new Request("http://x/app.js", { headers: { "accept-encoding": "gzip" } }), "/app.js");
			const cssRes = await appAsset(new Request("http://x/app.css", { headers: { "accept-encoding": "gzip" } }), "/app.css");
			expect(jsRes?.headers.get("content-encoding")).toBe("gzip");
			expect(cssRes?.headers.get("content-encoding")).toBe("gzip");
			const jsGz = (await jsRes!.arrayBuffer()).byteLength;
			const cssGz = (await cssRes!.arrayBuffer()).byteLength;
			expect(jsGz).toBeLessThan(420 * 1024);
			expect(cssGz).toBeLessThan(100 * 1024);
			expect(bundle("js").text).not.toContain("function renderHarness(");
			expect(bundle("js").text).not.toContain("function chartDraw(");
			expect(bundle("js").text).not.toContain("function rvPaint(");
			expect(bundle("js").text).not.toContain("function kkPaintRooms(");
			expect(bundle("js").text).not.toContain("function mxScreen(");
			expect(bundle("js").text).not.toContain("function renderDevices(");

			const build = webBuild();
			for (const path of ["/app-chunk/harness.js", "/app-chunk/chart.js", "/app-chunk/relay.js", "/app-chunk/relay.css", "/app-chunk/kakao.js", "/app-chunk/mailboxes-set.js", "/app-chunk/devices.js", "/app-chunk/new-project.js"]) {
				const res = await appAsset(new Request(`http://x${path}?v=${build}`), path);
				expect(res?.status).toBe(200);
				expect(res?.headers.get("cache-control")).toContain("immutable");
				const text = await res!.text();
				expect(text.length).toBeGreaterThan(100);
				if (path.endsWith(".js")) expect(() => new Function(text)).not.toThrow();
				const etag = res?.headers.get("etag") ?? "";
				expect((await appAsset(new Request(`http://x${path}`, { headers: { "if-none-match": etag } }), path))?.status).toBe(304);
			}
			expect(appAsset(new Request("http://x/app-chunk/unknown.js"), "/app-chunk/unknown.js")).toBeUndefined();
		});

		test("harness chunk lazy-loads on enter, 15s poll patches node dot/summary in place, and hFileEditor reqSeq drops stale responses", async () => {
			let orchStatus = "ok";
			let orchSummary = "idle";
			let resolveRules: ((v: Response) => void) | undefined;
			const makeGraph = () => ({
				origin_view: false,
				data_dir: "/data",
				projects: [],
				nodes: [
					{ id: "inputs", label: "입력", group: "flow", status: "ok", summary: "정상", desc: "입력 설명", facts: [], settings: [] },
					{ id: "orch", label: "오케스트레이터", group: "flow", status: orchStatus, summary: orchSummary, desc: "메인 설명", facts: [], settings: [] },
					{ id: "rules", label: "규칙", group: "files", anchor: "orch", order: 1, status: "ok", summary: "RULES.md", desc: "규칙 파일", facts: [], settings: [], file: "RULES.md", fileEditable: true },
					{ id: "lessons", label: "교훈", group: "files", anchor: "orch", order: 2, status: "ok", summary: "LESSONS.md", desc: "교훈 파일", facts: [], settings: [], file: "LESSONS.md", fileEditable: true },
				],
				edges: [
					{ from: "inputs", to: "orch", label: "요청" },
					{ from: "rules", to: "orch", label: "주입" },
					{ from: "lessons", to: "orch", label: "주입" },
				],
			});
			const hub = fakeHub({
				api: (_req, url) => {
					if (url.pathname === "/api/harness") return json(makeGraph());
					if (url.pathname === "/api/features") return json({ features: [], forms: [], triggers: [] });
					if (url.pathname === "/api/harness/file/RULES.md") {
						return new Promise<Response>(res => { resolveRules = res; });
					}
					if (url.pathname === "/api/harness/file/LESSONS.md") {
						return json({ name: "LESSONS.md", label: "교훈", text: "FRESH LESSONS CONTENT", note: "next turn" });
					}
					return undefined;
				},
			});
			try {
				const v = await hub.view({ width: 1280, height: 800 });
				const { waitFor, ev } = on(v);
				await v.navigate(`${hub.origin}/#home`);
				await waitFor(`typeof go === "function"`);
				expect(await ev<string>(`typeof renderHarness`)).toBe("undefined");

				await run(v, `go("harness")`);
				await waitFor(`typeof renderHarness === "function" && !!document.querySelector('#harness [data-id="orch"]')`);

				// Store DOM reference and trigger quiet poll with changed status & summary only
				await run(v, `window.__orchEl = document.querySelector('#harness [data-id="orch"]')`);
				orchStatus = "warn";
				orchSummary = "busy 2 turns";
				await run(v, `loadHarness(true)`);
				await waitFor(`document.querySelector('#harness [data-id="orch"] .s')?.textContent === "busy 2 turns"`);

				const patched = await ev<{ sameNode: boolean; hasWarnDot: boolean; summary: string }>(`(() => {
					const el = document.querySelector('#harness [data-id="orch"]');
					return {
						sameNode: el === window.__orchEl,
						hasWarnDot: !!el.querySelector(".dot.warn"),
						summary: el.querySelector(".s")?.textContent || "",
					};
				})()`);
				expect(patched).toEqual({ sameNode: true, hasWarnDot: true, summary: "busy 2 turns" });

				// reqSeq race guard: open rules (slow), quickly switch to lessons (fast), then resolve rules late
				await run(v, `openHSheet("rules")`);
				await waitFor(`hSel === "rules"`);
				await run(v, `openHSheet("lessons")`);
				await waitFor(`hSel === "lessons" && document.querySelector("#sh-body textarea")?.value === "FRESH LESSONS CONTENT"`);
				resolveRules?.(json({ name: "RULES.md", label: "규칙", text: "STALE RULES CONTENT", note: "next turn" }));
				await ev<string>(`fetch("/api/harness").then(r => r.text())`);
				const valAfterStale = await ev<string>(`document.querySelector("#sh-body textarea")?.value || ""`);
				expect(valAfterStale).toBe("FRESH LESSONS CONTENT");
			} finally {
				await hub.stop();
			}
		});
	});

	describe("B-5: peer remote lane report 24h TTL and explicit retire", () => {
		test("keeps fleet-sent.json row with doneAt for 24h after first [done]/[fail], accepts follow-up reports, and purges on TTL expiry or explicit retire", async () => {
			const dir = mkdtempSync(join(tmpdir(), "dotz-b5-fleet-"));
			try {
				let nowMs = 1_700_000_000_000;
				const delivered: Array<{ conv: string; text: string }> = [];
				const sentFile = join(dir, "fleet-sent.json");
				writeFileSync(sentFile, JSON.stringify([{ lane: "fleet-r1", computer: "peer-b", conv: "main", title: "원격 작업", at: nowMs }]));
				const fl = createFleetLaunch({
					name: () => "peer-a",
					fleet: async () => [],
					dataDir: () => dir,
					deliver: (conv, text) => void delivered.push({ conv, text }),
					now: () => nowMs,
				});

				// First [fail] marks doneAt instead of deleting
				const r1 = await fl.receiveReport("peer-b", { lane: "fleet-r1", title: "원격 작업", text: "[fail] 일시 실패" });
				expect(r1.status).toBe(200);
				expect(delivered.length).toBe(1);
				expect(fl.sent()).toEqual([]); // active list hides completed rows
				const stored1 = JSON.parse(readFileSync(sentFile, "utf8"));
				expect(stored1).toHaveLength(1);
				expect(stored1[0].doneAt).toBe(nowMs);

				// 2 hours later, auto-recovery / follow-up [done] still delivers (no 404!)
				nowMs += 2 * 3_600_000;
				const r2 = await fl.receiveReport("peer-b", { lane: "fleet-r1", title: "원격 작업", text: "[done] 자동 복구 완료" });
				expect(r2.status).toBe(200);
				expect(delivered.length).toBe(2);
				expect(delivered[1]!.text).toContain("자동 복구 완료");

				// Explicit retire removes immediately
				const rRetire = await fl.receiveReport("peer-b", { lane: "fleet-r1", event: "retire" });
				expect(rRetire.status).toBe(200);
				expect(JSON.parse(readFileSync(sentFile, "utf8"))).toEqual([]);
				const rAfterRetire = await fl.receiveReport("peer-b", { lane: "fleet-r1", text: "[done] late" });
				expect(rAfterRetire.status).toBe(404);

				// 24h TTL expiry purges automatically
				writeFileSync(sentFile, JSON.stringify([{ lane: "fleet-r2", computer: "peer-b", conv: "main", title: "만료 테스트", at: nowMs }]));
				expect((await fl.receiveReport("peer-b", { lane: "fleet-r2", text: "[done] 완료" })).status).toBe(200);
				nowMs += SENT_DONE_TTL_MS + 1000;
				expect((await fl.receiveReport("peer-b", { lane: "fleet-r2", text: "[done] 너무 늦은 보고" })).status).toBe(404);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});
});
