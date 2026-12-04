import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { emit } from "./events.ts";
import { listNotices, resetNoticesForTest, unreadCount } from "./notices.ts";
import { fakeHub, idleState, json, on, type View } from "./test-web.ts";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const LONG_BODY = [
	"현재 `confirm.ts:781-821`은 **작업 폴더(`ctx.cwd`) 안의 고정 경로 파일 정리만** `.trashbin/<시각>`으로 자동 이동하고, 아래 3가지 경우엔 `.trashbin` 전환을 건너뛰고 `ALWAYS_ASK(delete)`로 빠져 확인 창이 떠요.",
	"",
	"- **변수·루프가 들어간 파일 정리**: `confirm.ts:782`의 정적 검사 `locate`가 변수(`w.dynamic`)를 만나면 후보에서 탈락시켜 확인 창이 떠요.",
	"- **임시 폴더 경로**: `/tmp`나 `%TEMP%` 아래 임시 파일 정리도 작업 폴더 밖이라 매번 확인 창이 떠요.",
	"- **차단 안내 부족**: 작업 폴더 안인데도 자동 이동 대신 차단만 되고 대안 명령을 안내하지 않아요.",
	"",
	"추가 배경 설명이 더 이어져 본문 영역이 스크롤되도록 충분한 길이를 확보해요. 각 선택지의 장단점과 복구 가능 여부를 비교한 뒤 원하는 방식을 골라 주세요.",
].join("\n");

const MARKDOWN_OPTIONS = [
	{
		n: 1,
		label: "`.trashbin` 자동 `mv` 범위 확대 + 임시폴더 허용 + 프롬프트·차단 사유 보강",
		desc: [
			"- 변수·루프가 들어간 `rm`도 작업 폴더 안이면 런타임 `rm()` 래퍼가 `.trashbin`으로 자동 `mv`하고(작업 폴더 밖 경로는 런타임에서 거부), `/tmp`·`%TEMP%` 임시 파일 삭제는 묻지 않고 허용해요.",
			"- 작업 폴더·임시 폴더 밖의 진짜 삭제만 확인 창을 유지하고, [AGENTS.md](file:///workspace/sample/AGENTS.md)와 차단 메시지에 `mv` 전환 가이드를 넣어요. [참고 문서](https://example.com/guide)",
		].join("\n"),
	},
	{
		n: 2,
		label: "작업 폴더 밖 `rm`도 확인 창 없이 휴지통으로 자동 이동",
		desc: "- 작업 폴더 안은 `.trashbin`, 밖은 휴지통으로 보내 복구 가능하게 처리해요(루트·시스템 폴더는 계속 확인). 모델이 `rm`을 써도 안전하게 넘어가요.",
	},
	{
		n: 3,
		label: "`항상 허용` 설정이면 일반 `rm`도 묻지 않고 허용",
		desc: "- [confirm.ts](file:///workspace/sample/confirm.ts#L1049)의 `ALWAYS_ASK`에서 `delete`를 빼고 `power`(종료·포맷)·루트/시스템 경로만 확인해요. 대신 작업 폴더 밖 실수 삭제 시 복구가 안 돼서 비추천이에요.",
	},
];

let fixtures: unknown[] = [];
let history: unknown[] = [];

const hub = fakeHub({
	state: () => idleState({ notices_unread: fixtures.length + unreadCount() }),
	api: (req, url) => {
		const p = url.pathname;
		if (p === "/api/history") return json({ target: url.searchParams.get("target"), events: url.searchParams.get("target") === "main" ? history : [] });
		if (p === "/api/activity") return json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return json({ items: [] });
		if (p === "/api/reply/queue") return json({ items: [], counts: {}, triageMin: 1, undoSec: 10 });
		if (p === "/api/notices" && req.method === "GET") return json(fixtures.length ? { unread: fixtures.length, items: fixtures } : listNotices(300));
	},
});

let view!: View;
const { waitFor, ev, run } = {
	waitFor: (e: string, ms?: number) => on(view).waitFor(e, ms),
	ev: <T = unknown>(e: string) => on(view).ev<T>(e),
	run: (c: string) => on(view).run(c),
};

afterAll(() => {
	hub.stop();
	resetNoticesForTest();
});
afterEach(() => hub.release());
beforeEach(() => {
	resetNoticesForTest();
	fixtures = [];
	history = [];
});

const boot = async (w: number, h: number) => {
	view = await hub.view({ width: w, height: h, foldedCards: false });
	await view.navigate(`${hub.origin}/`);
	await waitFor(`typeof NT !== "undefined" && NT.loaded && S`);
};

for (const [w, h] of [[390, 844], [360, 740], [1280, 800]] as const) {
	describe(`결정 카드 레이아웃·마크다운 at ${w}x${h}`, () => {
		test("긴 마크다운 선택지 3개가 겹치거나 경계를 넘지 않고, 마크다운이 렌더되며, '더 있어요 ↓'가 본문·선택지와 겹치지 않는다", async () => {
			fixtures = [{
				id: "dec-md-1",
				kind: "decision",
				tone: "ask",
				title: "파일 정리 차단·확인 동작 보완 방식",
				text: LONG_BODY,
				open: "main",
				src: "main",
				at: minutesAgo(3),
				ts: minutesAgo(3),
				updated: minutesAgo(3),
				read: false,
				by: "orchestrator",
				decision: { to: "main", reply_to: minutesAgo(3), group: 1, state: "open", options: MARKDOWN_OPTIONS },
			}];
			await boot(w, h);
			await run(`noticeSheetOpen("dec-md-1")`);
			await waitFor(`document.querySelectorAll(".fs-card .ds-opt").length === 3`);
			await run(`const d = document.querySelector(".ds-more"); if (d && !d.open) d.querySelector("summary").click();`);
			await waitFor(`document.querySelector(".fs-body.ov") && !document.querySelector(".ds-hint").hidden`);

			const metrics = await ev<{
				overlaps: string[];
				overflows: string[];
				hintBodyOverlap: number;
				hintFootOverlap: number;
				hintOptOverlap: number;
				footScrolls: boolean;
				codeCount: number;
				bulletCount: number;
				anchorCount: number;
				rawText: string;
				cardScrollX: number;
				cardClientX: number;
			}>(`(() => {
				const card = document.querySelector(".fs-card");
				const body = card.querySelector(".fs-body");
				const hint = card.querySelector(".ds-hint");
				const foot = card.querySelector(".fs-ft");
				const opts = [...foot.querySelectorAll(".ds-opt")];
				const overlaps = [];
				const overflows = [];
				for (let i = 0; i < opts.length; i++) {
					const r = opts[i].getBoundingClientRect();
					if (i + 1 < opts.length) {
						const nx = opts[i + 1].getBoundingClientRect();
						if (r.bottom > nx.top + 0.5) overlaps.push(\`opt\${i + 1}-opt\${i + 2}: \${(r.bottom - nx.top).toFixed(1)}px\`);
					}
					for (const child of opts[i].querySelectorAll(".ds-lb, .ds-ds")) {
						const cr = child.getBoundingClientRect();
						if (cr.top < r.top - 0.5) overflows.push(\`opt\${i + 1} top: \${(r.top - cr.top).toFixed(1)}px\`);
						if (cr.bottom > r.bottom + 0.5) overflows.push(\`opt\${i + 1} bottom: \${(cr.bottom - r.bottom).toFixed(1)}px\`);
						if (cr.left < r.left - 0.5) overflows.push(\`opt\${i + 1} left: \${(r.left - cr.left).toFixed(1)}px\`);
						if (cr.right > r.right + 0.5) overflows.push(\`opt\${i + 1} right: \${(cr.right - r.right).toFixed(1)}px\`);
					}
				}
				const br = body.getBoundingClientRect();
				const hr = hint.getBoundingClientRect();
				const fr = foot.getBoundingClientRect();
				const o0 = opts[0].getBoundingClientRect();
				return {
					overlaps,
					overflows,
					hintBodyOverlap: Math.max(0, br.bottom - hr.top),
					hintFootOverlap: Math.max(0, hr.bottom - fr.top),
					hintOptOverlap: Math.max(0, hr.bottom - o0.top),
					footScrolls: foot.scrollHeight > foot.clientHeight,
					codeCount: foot.querySelectorAll(".ds-opt code").length,
					bulletCount: foot.querySelectorAll(".ds-opt .dc-dl").length,
					anchorCount: foot.querySelectorAll(".ds-opt a").length,
					rawText: opts.map(o => o.textContent).join("\\n"),
					cardScrollX: card.scrollWidth,
					cardClientX: card.clientWidth,
				};
			})()`);

			expect(metrics.overlaps).toEqual([]);
			expect(metrics.overflows).toEqual([]);
			expect(metrics.hintBodyOverlap).toBeLessThanOrEqual(0.5);
			expect(metrics.hintFootOverlap).toBeLessThanOrEqual(0.5);
			expect(metrics.hintOptOverlap).toBeLessThanOrEqual(0.5);
			expect(metrics.codeCount).toBeGreaterThanOrEqual(10);
			expect(metrics.bulletCount).toBe(4);
			expect(metrics.anchorCount).toBe(0);
			expect(metrics.rawText).not.toContain("`");
			expect(metrics.rawText).not.toContain("file:///");
			expect(metrics.rawText).not.toContain("https://example.com");
			expect(metrics.rawText).toContain("AGENTS.md");
			expect(metrics.rawText).toContain("confirm.ts:1049");
			expect(metrics.rawText).toContain("참고 문서");
			expect(metrics.rawText).not.toMatch(/^\s*-\s+/m);
			expect(metrics.cardScrollX).toBeLessThanOrEqual(metrics.cardClientX + 1);
			if (w <= 390) expect(metrics.footScrolls).toBe(true);
		}, 20_000);

		test("채팅 하단 도킹 카드(#dcard)에서도 마크다운 선택지가 깨지지 않고 렌더된다", async () => {
			const optBlock = MARKDOWN_OPTIONS.map(o => `**${o.n}) ${o.label}**\n${o.desc}`).join("\n");
			const e = {
				ts: new Date().toISOString(),
				kind: "out",
				source: "orchestrator",
				target: "main",
				text: `[ask] 파일 정리 방식을 골라 주세요.\n\n결정: 파일 정리 차단·확인 동작 보완 방식\n${optBlock}`,
			};
			emit("outbox", e);
			history = [e];
			await boot(w, h);
			await run(`go("chat", "main")`);
			await waitFor(`!$("#dcard").hidden && document.querySelectorAll("#dcard .dc-row").length === 3`);

			const card = await ev<{
				overlaps: string[];
				overflows: string[];
				codeCount: number;
				bulletCount: number;
				anchorCount: number;
				rawText: string;
			}>(`(() => {
				const rows = [...document.querySelectorAll("#dcard .dc-row")];
				const overlaps = [];
				const overflows = [];
				for (let i = 0; i < rows.length; i++) {
					const r = rows[i].getBoundingClientRect();
					if (i + 1 < rows.length) {
						const nx = rows[i + 1].getBoundingClientRect();
						if (r.bottom > nx.top + 0.5) overlaps.push(\`row\${i + 1}-row\${i + 2}\`);
					}
					for (const child of rows[i].querySelectorAll(".dc-lb, .dc-ds")) {
						const cr = child.getBoundingClientRect();
						if (cr.top < r.top - 0.5 || cr.bottom > r.bottom + 0.5) overflows.push(\`row\${i + 1}\`);
					}
				}
				return {
					overlaps,
					overflows,
					codeCount: document.querySelectorAll("#dcard .dc-row code").length,
					bulletCount: document.querySelectorAll("#dcard .dc-row .dc-dl").length,
					anchorCount: document.querySelectorAll("#dcard .dc-row a").length,
					rawText: rows.map(r => r.textContent).join("\\n"),
				};
			})()`);

			expect(card.overlaps).toEqual([]);
			expect(card.overflows).toEqual([]);
			expect(card.codeCount).toBeGreaterThanOrEqual(10);
			expect(card.bulletCount).toBe(4);
			expect(card.anchorCount).toBe(0);
			expect(card.rawText).not.toContain("`");
			expect(card.rawText).not.toContain("file:///");
			expect(card.rawText).toContain("AGENTS.md");
			expect(card.rawText).toContain("confirm.ts:1049");
		}, 20_000);
	});
}
