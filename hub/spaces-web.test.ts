import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { routeSpaces } from "./routes-spaces.ts";
import { createSpace, getSpace, updateSpace } from "./spaces.ts";
import { renderArchetypeSpace } from "./spaces-archetypes.ts";
import { APP_CHUNKS, appAsset, bundle, chunkBundle, indexPage } from "./webapp.ts";

const DATA_DIR = mkdtempSync(join(tmpdir(), "spaces-web-"));
const tracker = renderArchetypeSpace("tracker", {
	title: "도쿄 여행",
	subtitle: "준비물과 일정",
	data: {
		items: [
			{ id: "i1", text: "여권 챙기기", done: false, due: "2026-12-24" },
			{ id: "i2", text: "항공권 확인", done: true },
		],
	},
});
createSpace(DATA_DIR, {
	id: "tokyo-trip",
	title: "도쿄 여행",
	description: "준비물과 일정",
	html: tracker.html,
	state: tracker.state,
	actor: "test",
});

const mockShareState = {
	shared: true,
	sharing: {
		spaceId: "tokyo-trip",
		sharedId: "sh_demo",
		ownerId: "dotz:me",
		role: "owner",
		keyVersion: 1,
		lamport: 2,
		members: [
			{ userId: "dotz:me", displayName: "나", role: "owner", joinedAt: new Date().toISOString() },
		],
		activity: [],
	},
	activity: [
		{
			id: "act-1",
			at: new Date().toISOString(),
			authorId: "dotz:me",
			authorName: "나",
			authorKind: "human",
			kind: "share",
			summary: "민수님과 공유 (편집 가능)",
		},
		{
			id: "act-2",
			at: new Date().toISOString(),
			authorId: "dotz:bob",
			authorName: "민수",
			authorKind: "agent",
			kind: "state",
			summary: "항목 수정 (items)",
		},
	],
};

const sentMessages: Record<string, unknown>[] = [];
const dismissedKeys: Record<string, unknown>[] = [];
let onDismissed: (() => void) | null = null;
let onMessageSent: (() => void) | null = null;
let promoEnabled = true;

const HIST = [
	{
		ts: new Date(Date.now() - 60_000).toISOString(),
		kind: "out",
		source: "orchestrator",
		text: "[done] 여행 스페이스를 만들었어요.\n[space:tokyo-trip]\n```\n[space:in-fence]\n```",
	},
];

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	idleTimeout: 0,
	async fetch(req) {
		const url = new URL(req.url);
		const p = url.pathname;
		if (p === "/") return indexPage(req);
		const asset = appAsset(req, p);
		if (asset) return asset;
		if (p === "/api/spaces/proactive" && req.method === "GET") {
			const all = url.searchParams.get("all") === "1";
			return Response.json({
				promotion: promoEnabled && !all
					? {
						key: "promo:main:planner:tokyo",
						conv: "main",
						archetype: "planner",
						title: "오사카 일정",
						reason: "일자별 정리에 좋아요",
						prompt: "dotz_space 도구로 오사카 일정 스페이스를 만들어 주세요",
						confidence: "high",
					}
					: null,
				followups: [
					{
						key: "fu:tokyo-trip:due_soon",
						spaceId: "tokyo-trip",
						title: "도쿄 여행",
						kind: "due_soon",
						summary: "마감 임박 1건 (여권 챙기기)",
						count: 1,
						dueDate: "2026-12-24",
						actionPrompt: "도쿄 여행 마감 항목을 정리해 주세요",
					},
				],
			});
		}
		if (p === "/api/spaces/proactive/dismiss" && req.method === "POST") {
			dismissedKeys.push(await req.json() as Record<string, unknown>);
			promoEnabled = false;
			if (onDismissed) {
				onDismissed();
				onDismissed = null;
			}
			return Response.json({ ok: true });
		}
		if (p === "/api/spaces/tokyo-trip/sharing" && req.method === "GET") {
			return Response.json(mockShareState);
		}
		if (p === "/api/spaces/tokyo-trip/activity" && req.method === "GET") {
			return Response.json({ items: mockShareState.activity });
		}
		if (p === "/api/network/contacts" && req.method === "GET") {
			return Response.json({
				items: [
					{ userId: "dotz:bob", displayName: "민수", status: "active" },
				],
			});
		}
		const sp = await routeSpaces(req, url, {
			dataDir: DATA_DIR,
			broadcast: () => undefined,
			fileRoots: () => [],
			listedFiles: () => new Set(),
			actor: "test",
		});
		if (sp) return sp;
		if (p === "/api/message" && req.method === "POST") {
			sentMessages.push(await req.json() as Record<string, unknown>);
			if (onMessageSent) {
				onMessageSent();
				onMessageSent = null;
			}
			return Response.json({ ok: true });
		}
		if (p === "/api/state") {
			return Response.json({ name: "dotz", orchestrator: { status: "idle" }, lanes: [], terminals: {}, channels: { work: [] }, discord: {} });
		}
		if (p === "/api/history") return Response.json({ target: url.searchParams.get("target"), events: HIST });
		if (p === "/api/activity") return Response.json({ items: [], more: false, history: false });
		if (p === "/api/conversations") return Response.json({ items: [] });
		if (p === "/api/notices") return Response.json({ unread: 0, items: [] });
		if (p === "/api/apps") return Response.json({ items: [], errors: [] });
		return p.startsWith("/api/") ? Response.json({}) : new Response("not found", { status: 404 });
	},
});

const views: InstanceType<typeof Bun.WebView>[] = [];
afterAll(() => {
	for (const v of views) v.close();
	server.stop(true);
	rmSync(DATA_DIR, { recursive: true, force: true });
});

const waitOn = (v: InstanceType<typeof Bun.WebView>, expr: string, ms = 10_000) =>
	v.evaluate(`new Promise((res, rej) => { const t = setTimeout(() => rej(new Error("timeout: " + ${JSON.stringify(expr)})), ${ms}); const tick = () => { let ok = false; try { ok = !!(${expr}); } catch (e) { void e; } if (ok) { clearTimeout(t); res(true); } else requestAnimationFrame(tick); }; tick(); })`);

const get = async <T>(v: InstanceType<typeof Bun.WebView>, body: string): Promise<T> =>
	JSON.parse(await v.evaluate(`JSON.stringify((() => { ${body} })())`) as string) as T;

describe("spaces bundle & parser", () => {
	test("main bundle stays under gzip budgets and spaces chunk includes side module", () => {
		const jsGzip = gzipSync(Buffer.from(bundle("js").text)).byteLength;
		const cssGzip = gzipSync(Buffer.from(bundle("css").text)).byteLength;
		expect(jsGzip).toBeLessThanOrEqual(500 * 1024);
		expect(cssGzip).toBeLessThanOrEqual(100 * 1024);
		expect(APP_CHUNKS.spaces).toEqual({
			js: ["30-spaces.js", "30-spaces-side.js", "30-spaces-share.js"],
			css: ["27-spaces.css"],
		});
		const spJs = chunkBundle("spaces", "js");
		const spCss = chunkBundle("spaces", "css");
		expect(spJs?.text).toContain("spaceSideOpen");
		expect(spJs?.text).toContain("spCreateSubmit");
		expect(spJs?.text).toContain("spShareDialog");
		expect(spJs?.text).toContain("spActivityDialog");
		expect(spJs?.text).toContain("spHistoryOpen");
		expect(spJs?.text).toContain("spRollback");
		expect(spJs?.text).not.toContain("spaces.undo.btn");
		expect(spJs?.text).not.toContain("spUndoState");
		expect(spJs?.text).not.toContain("spUndoButton");
		expect(spJs?.text).not.toContain("/undo");
		expect(spCss?.text).toContain(".sp-create");
		expect(spCss?.text).toContain(".sp-sh-box");
		expect(spCss?.text).not.toContain(".sp-undo-btn");
		expect(spCss?.text).not.toContain(".sp-conv-acts");
	});

	test("spaceLines parses standalone [space:<id>] outside fences and preserves fenced text", () => {
		const src = readFileSync(join(import.meta.dir, "..", "web", "js", "30-spaces-chat.js"), "utf8");
		const fn = new Function(`${src}\nreturn spaceLines;`)() as (t: string) => { text: string; spaces: string[] };
		const res = fn("안녕\n[space:tokyo-trip]\n[space:tokyo-trip]\n```\n[space:foo]\n```\n[space:budget-2026]\n끝");
		expect(res.spaces).toEqual(["tokyo-trip", "budget-2026"]);
		expect(res.text).toContain("[space:foo]");
		expect(res.text).not.toContain("[space:tokyo-trip]");
	});

	test("spConvertNode suppresses work/dev reports and active side space while keeping normal tables and lists", () => {
		const src = readFileSync(join(import.meta.dir, "..", "web", "js", "30-spaces-chat.js"), "utf8");
		const el = (tag: string, attrs?: Record<string, unknown>, ...children: unknown[]) => ({ tag, attrs, children });
		const icon = (name: string) => ({ icon: name });
		const TX = (key: string) => key;
		const mod = new Function("el", "icon", "TX", `${src}\nreturn { spConvertNode, spSideSet };`)(el, icon, TX) as {
			spConvertNode: (text: string, existingSpaces?: string[]) => { tag: string; attrs?: Record<string, unknown> } | null;
			spSideSet: (id: string, title?: string, subContext?: string) => void;
		};

		const incidentReport = [
			"신혼집 계산기 스페이스 수정 완료했습니다. 요청하신 대출 한도와 월 상환액 계산식을 반영했고 화면 검증까지 마쳤습니다.",
			"- [calc.ts](file:///tmp/workspace/calc.ts) 월 상환액 계산 공식과 금리 구간 반올림 로직을 정리해 반영했습니다.",
			"- uiRev 14 기준으로 요약 카드와 비교 탭 레이아웃이 깨지지 않도록 스타일을 맞췄습니다.",
			"- 경계값 케이스와 초기 상태 로드 동작을 점검하고 예외 입력 처리까지 보강했습니다.",
			"-# 근거: dotz_space verify 100/100 · calc.test.ts 18개 통과",
		].join("\n");
		expect(mod.spConvertNode(incidentReport, [])).toBeNull();

		const evidenceOnlyReport = [
			"요청하신 화면 점검과 항목 정리를 모두 마쳤습니다. 아래 내용대로 반영 결과를 정리해 드립니다. 필요하시면 추가 항목도 이어서 확인해 드리겠습니다.",
			"- 상단 요약 영역의 간격과 글꼴 크기를 조정해 한눈에 핵심 수치가 보이도록 다듬었습니다. 긴 제목이 들어와도 줄바꿈이 깔끔합니다.",
			"- 하단 상세 항목의 정렬 순서와 강조 색상을 정리해 비교하기 편하게 구성했습니다. 선택 상태도 명확하게 구분됩니다.",
			"- 모바일 화면에서도 가로 넘침 없이 자연스럽게 줄바꿈되도록 확인했습니다.",
			"근거: 수동 화면 점검 완료 · 전 항목 정상 동작 확인",
		].join("\n");
		expect(evidenceOnlyReport.length).toBeGreaterThanOrEqual(280);
		expect(mod.spConvertNode(evidenceOnlyReport, [])).toBeNull();

		const fileLinkReport = [
			"요청하신 검토 결과를 정리해 두었습니다. 세부 내역은 로컬 결과 문서를 함께 참고해 주세요. 주요 변경 사항을 세 가지로 요약합니다.",
			"- 첫 번째 검토 항목은 [요약 문서](file:///tmp/report-summary.txt)에 상세 비교 내용과 함께 정리해 두었습니다.",
			"- 두 번째 검토 항목은 우선순위가 높은 순서대로 재정렬해 바로 확인하실 수 있게 구성하고 누락 항목을 보충했습니다.",
			"- 세 번째 검토 항목은 누락된 세부 일정을 보완해 다음 회의 전에 바로 공유할 수 있도록 전체 흐름을 맞췄습니다.",
		].join("\n");
		expect(fileLinkReport.length).toBeGreaterThanOrEqual(280);
		expect(mod.spConvertNode(fileLinkReport, [])).toBeNull();

		for (const marker of ["[done]", "[run]", "[fail]", "[ask]"]) {
			const statusReport = [
				`${marker} 요청하신 정리 작업을 처리하고 있습니다. 진행 상황을 세 가지 핵심 항목으로 나누어 공유드립니다. 추가 확인이 필요한 사항은 아래에서 바로 확인하실 수 있습니다.`,
				"- 첫 번째 항목의 기본 자료 수집과 중복 제거 작업을 차례대로 마무리하고 누락된 항목이 없는지 꼼꼼하게 점검했습니다.",
				"- 두 번째 항목의 우선순위 기준을 정리해 핵심 후보만 남기도록 분류하고 판단 근거를 간단히 덧붙여 두었습니다.",
				"- 세 번째 항목의 최종 요약 문구와 누락된 세부 설명을 보완해 바로 전달할 수 있도록 다듬고 있습니다.",
			].join("\n");
			expect(statusReport.length).toBeGreaterThanOrEqual(280);
			expect(mod.spConvertNode(statusReport, [])).toBeNull();
		}

		const sourceAndTestSignals = [
			"설정 변경과 검증 내용을 정리했습니다. 아래 세 가지 항목을 중심으로 반영 결과를 확인해 주세요. 모든 항목은 기본 동작에 영향이 없도록 적용했습니다.",
			"- 운영 환경 구성은 config.yaml 기준으로 기본값과 타임아웃 옵션을 정리해 반영하고 불필요한 중복 키를 제거했습니다.",
			"- 배포 자동화 절차는 deploy.sh 실행 순서를 점검해 중복 단계가 없도록 단순화하고 실패 시 종료 코드를 유지했습니다.",
			"- 변경 후 전체 점검을 진행해 누락된 옵션이나 잘못된 경로가 없는지 최종 확인하고 실행 흐름을 점검했습니다.",
		].join("\n");
		expect(sourceAndTestSignals.length).toBeGreaterThanOrEqual(280);
		expect(mod.spConvertNode(sourceAndTestSignals, [])).toBeNull();

		const testSummaryReport = [
			"요청하신 검증 작업이 모두 마무리되었습니다. 아래 세 가지 영역을 순서대로 점검했고 별다른 이상은 발견되지 않았습니다. 바로 다음 단계로 넘어가셔도 됩니다.",
			"- 입력값 경계 조건과 기본값 처리를 다시 확인해 예상치 못한 오류가 나지 않도록 하나씩 검증하고 결과를 상세히 기록했습니다.",
			"- 화면 전환과 저장 복구 시나리오를 반복 실행해 상태가 일관되게 유지되는지 확인하고 회귀 여부를 꼼꼼하게 점검했습니다.",
			"- 최종 점검 결과 테스트 18개 통과 상태로 모든 확인 항목을 깔끔하게 통과했고 추가 오류나 경고는 전혀 없었습니다.",
		].join("\n");
		expect(testSummaryReport.length).toBeGreaterThanOrEqual(280);
		expect(mod.spConvertNode(testSummaryReport, [])).toBeNull();

		const passFailReport = [
			"전체 검증 결과를 공유드립니다. 세 가지 주요 시나리오를 기준으로 확인을 마쳤으며 별도 회귀 이슈는 없었습니다. 상세 요약은 아래와 같습니다.",
			"- 기본 목록 조회와 필터 전환 동작이 예상대로 유지되는지 차례대로 점검하고 빈 결과 화면과 예외 케이스까지 함께 확인했습니다.",
			"- 상세 편집과 되돌리기 동작이 정상적으로 상태를 복원하는지 확인하고 새로고침 후 상태 유지도 반복해서 검증했습니다.",
			"- 최종 실행 결과 24 pass / 0 fail 기록으로 이상 없이 마감했으며 추가 수정 없이 바로 반영 가능한 상태입니다.",
		].join("\n");
		expect(passFailReport.length).toBeGreaterThanOrEqual(280);
		expect(mod.spConvertNode(passFailReport, [])).toBeNull();

		const uiRevReport = [
			"요청하신 화면 개선 사항을 반영해 두었습니다. 핵심 수정 내역을 세 가지로 나누어 안내해 드립니다. 새로고침하시면 바로 확인하실 수 있습니다.",
			"- 상단 요약 영역을 uiRev 14 기준으로 정돈해 핵심 지표가 먼저 보이도록 배치하고 불필요한 보조 문구를 과감하게 덜어냈습니다.",
			"- 카드 내부 여백과 글자 대비를 조정해 장시간 보기에도 부담이 없도록 다듬고 강조 요소의 균형을 자연스럽게 맞췄습니다.",
			"- 좁은 화면에서 버튼이 겹치지 않도록 반응형 배치를 함께 점검해 반영했으며 가로 스크롤이 생기지 않게 깔끔히 정리했습니다.",
		].join("\n");
		expect(uiRevReport.length).toBeGreaterThanOrEqual(280);
		expect(mod.spConvertNode(uiRevReport, [])).toBeNull();

		const normalTable = [
			"요청하신 노트북 후보 3종의 핵심 사양과 가격을 한눈에 비교할 수 있도록 표로 정리했습니다. 휴대성과 배터리, 가격대를 함께 고려해 선택해 보세요.",
			"",
			"| 항목 | 맥북 프로 14 | 씽크패드 X1 | LG 그램 16 |",
			"| --- | --- | --- | --- |",
			"| 가격 | 280만원 | 240만원 | 190만원 |",
			"| 무게 | 1.55kg | 1.12kg | 1.19kg |",
			"| 배터리 | 최대 18시간 | 최대 15시간 | 최대 20시간 |",
			"| 공식 안내 | https://www.jnto.go.jp/kr/ | https://www.booking.com/hotel/jp/sample.ko.html | 매장 방문 가능 |",
		].join("\n");

		const normalList = [
			"도쿄 3박 4일 첫 여행자를 위한 추천 일정입니다. 이동 동선이 겹치지 않도록 지역별로 하루 일정을 묶어 정리했으니 취향과 체력에 맞게 자유롭게 조정해 보세요.",
			"- 1일차: 나리타 공항 도착 후 신주쿠 숙소 체크인, 저녁에는 오모이데요코초와 가부키초 산책으로 여유롭고 가볍게 시작합니다.",
			"- 2일차: 오전 아사쿠사 센소지와 나카미세 거리를 천천히 둘러보고 오후에는 시부야 스카이 전망대에서 야경을 감상합니다.",
			"- 3일차: 하라주쿠와 오모테산도 카페 투어 후 긴자에서 저녁 식사를 즐기고 마지막 날 쇼핑 목록을 차분히 정리합니다.",
		].join("\n");

		expect(normalTable.length).toBeGreaterThanOrEqual(280);
		expect(normalList.length).toBeGreaterThanOrEqual(280);
		expect(mod.spConvertNode(normalTable, [])).toMatchObject({ tag: "div", attrs: { class: "sp-open-as-row" } });
		expect(mod.spConvertNode(normalList, [])).toMatchObject({ tag: "div", attrs: { class: "sp-open-as-row" } });

		mod.spSideSet("newlywed-home", "신혼집");
		expect(mod.spConvertNode(normalTable, [])).toBeNull();
		expect(mod.spConvertNode(normalList, [])).toBeNull();

		mod.spSideSet("", "");
		expect(mod.spConvertNode(normalTable, [])).toMatchObject({ tag: "div", attrs: { class: "sp-open-as-row" } });
		expect(mod.spConvertNode(normalList, [])).toMatchObject({ tag: "div", attrs: { class: "sp-open-as-row" } });
	});
});

describe("spaces muse ux in headless WebView", () => {
	test("inline card opens side panel, prepends active space context on send, and proactive bar works", async () => {
		const v = new Bun.WebView({ width: 1280, height: 900 });
		views.push(v);
		await v.navigate(`http://127.0.0.1:${server.port}/#chat`);
		await waitOn(v, `document.querySelector('.sp-chat-card[data-space-id="tokyo-trip"] .sp-cc-t')?.textContent === "도쿄 여행"`);

		const cardInfo = await get<{ title: string; meta: string; leaked: boolean; fenced: boolean }>(
			v,
			`const bm = document.querySelector("#timeline .bm");
			const card = bm.querySelector('.sp-chat-card[data-space-id="tokyo-trip"]');
			const textOnly = [...bm.querySelectorAll(".md p")].map(p => p.textContent).join(" ");
			const codeText = [...bm.querySelectorAll("code")].map(c => c.textContent).join(" ");
			return {
				title: card.querySelector(".sp-cc-t").textContent,
				meta: card.querySelector(".sp-cc-m").textContent,
				leaked: textOnly.includes("[space:tokyo-trip]"),
				fenced: codeText.includes("[space:in-fence]"),
			};`,
		);
		expect(cardInfo).toEqual({
			title: "도쿄 여행",
			meta: "1/2 완료",
			leaked: false,
			fenced: true,
		});

		await waitOn(v, `!document.querySelector("#sp-promo").hidden`);
		const promoText = await get<string>(v, `return document.querySelector("#sp-promo .sp-promo-tx").textContent;`);
		expect(promoText).toContain("오사카 일정");

		const dismissedPromise = new Promise<void>(resolve => { onDismissed = resolve; });
		await v.evaluate(`(document.querySelector("#sp-promo .sp-promo-x").click(), 0)`);
		await Promise.all([waitOn(v, `document.querySelector("#sp-promo").hidden`), dismissedPromise]);
		expect(dismissedKeys.some(k => k.key === "promo:main:planner:tokyo")).toBe(true);

		await v.evaluate(`(document.querySelector('.sp-chat-card[data-space-id="tokyo-trip"]').click(), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && !!document.querySelector("#canvas .sp-side-frame")`);
		const hasNullText = await get<boolean>(v, `return [...document.querySelector("#canvas").childNodes].some(n => n.nodeType === 3 && n.textContent.trim() === "null");`);
		expect(hasNullText).toBe(false);

		const side = await get<{ open: boolean; src: string; title: string; metaId: string }>(
			v,
			`const f = document.querySelector("#canvas .sp-side-frame");
			return {
				open: document.querySelector("#v-chat").classList.contains("canvas-open"),
				src: f.getAttribute("src") || "",
				title: document.querySelector("#canvas .apps-n").textContent,
				metaId: spSideMeta().id,
			};`,
		);
		expect(side.open).toBe(true);
		expect(side.title).toBe("도쿄 여행");
		expect(side.metaId).toBe("tokyo-trip");
		expect(side.src).toContain("/spaces/tokyo-trip/?theme=");
		expect(side.src).not.toContain("pick=1");

		sentMessages.length = 0;
		const sentPromise = new Promise<void>(resolve => { onMessageSent = resolve; });
		await v.evaluate(`(ta.value = "숙소 체크리스트 항목 추가해줘", sendChat(), 0)`);
		await Promise.all([waitOn(v, `ta.value === ""`), sentPromise]);
		expect(sentMessages.length).toBeGreaterThanOrEqual(1);
		expect(String(sentMessages[0]?.text)).toBe("숙소 체크리스트 항목 추가해줘");
		expect(sentMessages[0]?.activeSpace).toEqual({ id: "tokyo-trip", title: "도쿄 여행" });

		await v.evaluate(`(spaceSideClose(), 0)`);
		await waitOn(v, `document.querySelector("#canvas").hidden && spSideMeta().id === ""`);

		await v.evaluate(`(go("spaces"), 0)`);
		await waitOn(v, `current === "spaces" && document.querySelectorAll("#v-spaces .sp-fu-row").length > 0 && document.querySelectorAll("#v-spaces .sp-filters .chip").length === 3`);
		const listInfo = await get<{ followups: number; archs: number; filters: string[] }>(
			v,
			`return {
				followups: document.querySelectorAll("#v-spaces .sp-fu-row").length,
				archs: document.querySelectorAll("#v-spaces .sp-archs .chip").length,
				filters: [...document.querySelectorAll("#v-spaces .sp-filters .chip")].map(b => b.getAttribute("data-sp-filter")),
			};`,
		);
		expect(listInfo).toEqual({ followups: 1, archs: 0, filters: ["all", "pinned", "shared"] });

		await v.evaluate(`(go("space", "tokyo-trip"), 0)`);
		await waitOn(v, `current === "space" && !!document.querySelector('#v-space [data-sp-act="share"]')`);

		await v.evaluate(`(document.querySelector('#v-space [data-sp-act="share"]').click(), 0)`);
		await waitOn(v, `!!document.querySelector('dialog[open] [data-sp-share-contact="dotz:bob"]')`);
		const shareDlg = await get<{ members: number; hasBobChip: boolean }>(
			v,
			`const d = document.querySelector("dialog[open]");
			return {
				members: d.querySelectorAll(".sp-sh-row").length,
				hasBobChip: !!d.querySelector('[data-sp-share-contact="dotz:bob"]'),
			};`,
		);
		expect(shareDlg).toEqual({ members: 1, hasBobChip: true });
		await v.evaluate(`(document.querySelector("dialog[open]").close(), 0)`);
		await waitOn(v, `!document.querySelector("dialog[open]")`);

		await v.evaluate(`(spActivityDialog({ id: "tokyo-trip", title: "도쿄 여행" }), 0)`);
		await waitOn(v, `document.querySelectorAll("dialog[open] .sp-act-row").length === 2`);
		const actDlg = await get<{ count: number; text: string }>(
			v,
			`const box = document.querySelector("dialog[open] .sp-act-box");
			return {
				count: box ? box.querySelectorAll(".sp-act-row").length : 0,
				text: box ? box.textContent || "" : "",
			};`,
		);
		expect(actDlg.count).toBe(2);
		expect(actDlg.text).toContain("에이전트");
		expect(actDlg.text).toContain("사람");
		await v.evaluate(`(document.querySelector("dialog[open]").close(), 0)`);

		await v.evaluate(`(go("spaces"), 0)`);
		await waitOn(v, `current === "spaces" && !!document.querySelector("#v-spaces .sp-create-in")`);
		await v.evaluate(`(() => {
			const inp = document.querySelector("#v-spaces .sp-create-in");
			inp.value = "맥북 프로 280만원 vs 씽크패드 240만원 비교표";
			inp.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
		expect(await get<boolean>(v, `return !document.querySelector("#v-spaces .sp-auto-pill") && !document.querySelector("#v-spaces .sp-archs");`)).toBe(true);

		sentMessages.length = 0;
		await v.evaluate(`(document.querySelector("#v-spaces .sp-create .sp-create-btn").click(), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && spSideMeta().id && spSideMeta().id !== "tokyo-trip"`);
		const createdSideId = await get<string>(v, `return spSideMeta().id;`);
		expect(sentMessages.length).toBe(0);

		const sideHasUndo = await get<boolean>(
			v,
			`return !!document.querySelector('#canvas [data-sp-act="undo"], #canvas .sp-undo-btn, #canvas [data-sp-converge-undo]');`,
		);
		expect(sideHasUndo).toBe(false);

		await v.evaluate(`api("/api/spaces/" + enc(${JSON.stringify(createdSideId)}) + "/state", "PATCH", { set: { _convergeLog: [{ summary: "비교 항목 자동 반영", at: new Date().toISOString() }] }, appendItem: { listKey: "options", item: { id: "opt-extra", name: "그램", price: "190만원" } } })`);
		const beforeUpdate = getSpace(DATA_DIR, createdSideId);
		expect(beforeUpdate).not.toBeNull();
		updateSpace(DATA_DIR, createdSideId, {
			html: beforeUpdate!.html + "\n",
			reason: "snapshot-v2",
			actor: "test",
		});
		await v.evaluate(`api("/api/spaces/" + enc(${JSON.stringify(createdSideId)}) + "/state", "PATCH", { appendItem: { listKey: "options", item: { id: "opt-extra-2", name: "XPS", price: "250만원" } } })`);

		await v.evaluate(`(spaceSideOpen(${JSON.stringify(createdSideId)}, true), 0)`);
		await waitOn(v, `!document.querySelector("#canvas").hidden && !!document.querySelector("#canvas .sp-conv-bar")`);
		const sideConvCheck = await get<{ hasUndo: boolean; hasConvLog: boolean }>(
			v,
			`return {
				hasUndo: !!document.querySelector('#canvas [data-sp-act="undo"], #canvas .sp-undo-btn, #canvas [data-sp-converge-undo]'),
				hasConvLog: document.querySelectorAll('#canvas .sp-conv-item').length === 1,
			};`,
		);
		expect(sideConvCheck).toEqual({ hasUndo: false, hasConvLog: true });

		await v.evaluate(`(go("space", ${JSON.stringify(createdSideId)}), 0)`);
		await waitOn(v, `current === "space" && !!document.querySelector('#v-space .sp-conv-bar') && SP.detail?.state?.data?.options?.length === 4`);
		const spaceUndoCheck = await get<{ hasUndo: boolean; hasConvLog: boolean; hasHistoryBtn: boolean }>(
			v,
			`return {
				hasUndo: !!document.querySelector('#v-space [data-sp-act="undo"], #v-space .sp-undo-btn, #v-space [data-sp-converge-undo]'),
				hasConvLog: document.querySelectorAll('#v-space .sp-conv-item').length === 1,
				hasHistoryBtn: !!document.querySelector('#v-space .sp-hd-acts button[aria-label="' + TX("spaces.history") + '"]'),
			};`,
		);
		expect(spaceUndoCheck).toEqual({ hasUndo: false, hasConvLog: true, hasHistoryBtn: true });

		await v.evaluate(`(document.querySelector('#v-space .sp-hd-acts button[aria-label="' + TX("spaces.history") + '"]').click(), 0)`);
		await waitOn(v, `document.querySelectorAll("dialog[open] .sp-hist .sp-hrow button").length >= 1`);
		await v.evaluate(`(document.querySelector("dialog[open] .sp-hist .sp-hrow button").click(), 0)`);
		await waitOn(v, `document.querySelectorAll("dialog[open]").length >= 2`);
		await v.evaluate(`(() => {
			const dialogs = [...document.querySelectorAll("dialog[open]")];
			dialogs[dialogs.length - 1].querySelector("button.pri").click();
		})()`);
		await waitOn(v, `!document.querySelector("dialog[open]") && SP.detail?.state?.data?.options?.length === 3`);
		const afterRollback = await get<number>(v, `return SP.detail?.state?.data?.options?.length ?? -1;`);
		expect(afterRollback).toBe(3);
	}, 30_000);

	test("mobile 390px: toolbar keeps uniform 40px/32px visual heights on one bar with 44px touch reach", async () => {
		const v = new Bun.WebView({ width: 390, height: 844 });
		views.push(v);
		await v.navigate(`http://127.0.0.1:${server.port}/#spaces`);
		await waitOn(v, `current === "spaces" && !!document.querySelector("#v-spaces .sp-card")`);
		const m = await get<{
			docOverflow: boolean;
			createBoxH: number;
			createBtnH: number;
			createBtnHitH: number;
			barH: number;
			filtersW: number;
			chipsSumW: number;
			chipHs: number[];
			chipHitWs: number[];
			chipHitHs: number[];
			viewTogH: number;
			viewBtnHitHs: number[];
			netBtnH: number;
			netBtnHitH: number;
			sameRow: boolean;
		}>(
			v,
			`const hitSize = e => {
				const b = e.getBoundingClientRect();
				const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
				const hit = (x, y) => { const t = document.elementFromPoint(x, y); return !!t && (t === e || e.contains(t)); };
				const reach = (dx, dy) => { let n = 0; while (n < 60 && hit(cx + dx * (n + 1), cy + dy * (n + 1))) n++; return n; };
				return { w: reach(-1, 0) + reach(1, 0) + 1, h: reach(0, -1) + reach(0, 1) + 1 };
			};
			const box = document.querySelector("#v-spaces .sp-create-box");
			const btn = document.querySelector("#v-spaces .sp-create-btn");
			const bar = document.querySelector("#v-spaces .sp-bar");
			const filters = document.querySelector("#v-spaces .sp-filters");
			const chips = [...document.querySelectorAll("#v-spaces .sp-filters .chip")];
			const viewTog = document.querySelector("#v-spaces .sp-view-tog");
			const viewBtns = [...document.querySelectorAll("#v-spaces .sp-view-btn")];
			const netBtn = document.querySelector("#v-spaces .sp-net-btn");
			const chipHits = chips.map(hitSize);
			const viewHits = viewBtns.map(hitSize);
			const r = e => Math.round(e.getBoundingClientRect().height);
			return {
				docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				createBoxH: r(box),
				createBtnH: r(btn),
				createBtnHitH: hitSize(btn).h,
				barH: r(bar),
				filtersW: Math.round(filters.getBoundingClientRect().width),
				chipsSumW: Math.round(chips.reduce((s, c) => s + c.getBoundingClientRect().width, 0)),
				chipHs: chips.map(r),
				chipHitWs: chipHits.map(x => x.w),
				chipHitHs: chipHits.map(x => x.h),
				viewTogH: r(viewTog),
				viewBtnHitHs: viewHits.map(x => x.h),
				netBtnH: r(netBtn),
				netBtnHitH: hitSize(netBtn).h,
				sameRow: Math.abs(chips[0].getBoundingClientRect().top - netBtn.getBoundingClientRect().top) <= 1,
			};`,
		);
		expect(m.docOverflow).toBe(false);
		expect(m.createBoxH).toBe(40);
		expect(m.createBtnH).toBe(40);
		expect(m.createBtnHitH).toBeGreaterThanOrEqual(44);
		expect(m.barH).toBe(32);
		expect(m.sameRow).toBe(true);
		expect(m.filtersW).toBeLessThanOrEqual(m.chipsSumW + 1);
		expect(m.chipHs).toEqual([32, 32, 32]);
		expect(m.chipHitWs.every(w => w >= 44)).toBe(true);
		expect(m.chipHitHs.every(h => h >= 44)).toBe(true);
		expect(m.viewTogH).toBe(32);
		expect(m.viewBtnHitHs.every(h => h >= 44)).toBe(true);
		expect(m.netBtnH).toBe(32);
		expect(m.netBtnHitH).toBeGreaterThanOrEqual(44);
	}, 30_000);

	test("mobile 390px: share bottom sheet keeps vertical spacing, bottom padding, and no overflow", async () => {
		const v = new Bun.WebView({ width: 390, height: 844 });
		views.push(v);
		await v.navigate(`http://127.0.0.1:${server.port}/#spaces`);
		await waitOn(v, `typeof spShareDialog === "function"`);
		await v.evaluate(`(() => {
			const origFetch = window.fetch;
			window.fetch = (input, init) => {
				const p = new URL(typeof input === "string" ? input : input.url, location.href).pathname;
				if (p === "/api/spaces/empty-share/sharing") return Promise.resolve(new Response(JSON.stringify({ shared: false, sharing: { spaceId: "empty-share", role: "owner", members: [] } }), { headers: { "Content-Type": "application/json" } }));
				if (p === "/api/network/contacts") return Promise.resolve(new Response(JSON.stringify({ items: [] }), { headers: { "Content-Type": "application/json" } }));
				return origFetch(input, init);
			};
			spShareDialog({ id: "empty-share", title: "신혼집 매수·네고 플레이북" });
			return 0;
		})()`);
		await waitOn(v, `!!document.querySelector("dialog[open] [data-sp-share-net]")`);
		await v.evaluate(`Promise.all(document.getAnimations().map(a => a.finished.catch(() => 0))).then(() => 0)`);
		const m = await get<{
			dlgT: number;
			dlgB: number;
			dlgW: number;
			dlgH: number;
			sec0ToEmpty0: number;
			empty0ToSec1: number;
			sec1ToEmpty1: number;
			empty1ToBtn: number;
			btnToDlgBottom: number;
			btnH: number;
			overflowX: boolean;
			contained: boolean;
		}>(
			v,
			`const dlg = document.querySelector("dialog.dlg.fs-card.mid[open]");
			const body = dlg.querySelector(".fs-body");
			const secs = [...dlg.querySelectorAll(".sp-sh-sec")];
			const empties = [...dlg.querySelectorAll(".card.empty")];
			const btn = dlg.querySelector("[data-sp-share-net]");
			const r = e => e.getBoundingClientRect();
			const dr = r(dlg), s0 = r(secs[0]), e0 = r(empties[0]), s1 = r(secs[1]), e1 = r(empties[1]), br = r(btn);
			return {
				dlgT: Math.round(dr.top),
				dlgB: Math.round(dr.bottom),
				dlgW: Math.round(dr.width),
				dlgH: Math.round(dr.height),
				sec0ToEmpty0: Math.round(e0.top - s0.bottom),
				empty0ToSec1: Math.round(s1.top - e0.bottom),
				sec1ToEmpty1: Math.round(e1.top - s1.bottom),
				empty1ToBtn: Math.round(br.top - e1.bottom),
				btnToDlgBottom: Math.round(dr.bottom - br.bottom),
				btnH: Math.round(br.height),
				overflowX: dlg.scrollWidth > dlg.clientWidth || body.scrollWidth > body.clientWidth,
				contained: e0.left >= dr.left && e0.right <= dr.right && e1.right <= dr.right && br.left >= dr.left && br.right <= dr.right && br.bottom <= dr.bottom,
			};`,
		);
		expect(m.dlgT).toBeGreaterThan(0);
		expect(m.dlgB).toBe(844);
		expect(m.dlgW).toBe(390);
		expect(m.dlgH).toBeLessThan(844);
		expect(m.sec0ToEmpty0).toBeGreaterThanOrEqual(8);
		expect(m.sec1ToEmpty1).toBeGreaterThanOrEqual(8);
		expect(m.empty0ToSec1).toBeGreaterThan(m.sec0ToEmpty0);
		expect(m.empty0ToSec1).toBeGreaterThan(m.sec1ToEmpty1);
		expect(m.empty1ToBtn).toBeGreaterThanOrEqual(12);
		expect(m.btnToDlgBottom).toBeGreaterThanOrEqual(20);
		expect(m.btnH).toBeGreaterThanOrEqual(44);
		expect(m.overflowX).toBe(false);
		expect(m.contained).toBe(true);
		await v.evaluate(`(document.querySelector("dialog[open]").close(), 0)`);
		await waitOn(v, `!document.querySelector("dialog[open]")`);

		const v2 = new Bun.WebView({ width: 390, height: 844 });
		views.push(v2);
		await v2.navigate(`http://127.0.0.1:${server.port}/#spaces`);
		await waitOn(v2, `typeof spShareDialog === "function"`);
		await v2.evaluate(`(spShareDialog({ id: "tokyo-trip", title: "도쿄 여행" }), 0)`);
		await waitOn(v2, `!!document.querySelector('dialog[open] [data-sp-share-contact="dotz:bob"]')`);
		await v2.evaluate(`Promise.all(document.getAnimations().map(a => a.finished.catch(() => 0))).then(() => 0)`);
		const m2 = await get<{ listDisplay: string; listToDlgBottom: number; overflowX: boolean }>(
			v2,
			`const dlg = document.querySelector("dialog.dlg.fs-card.mid[open]");
			const list = dlg.querySelector(".list.sp-sh-add");
			const dr = dlg.getBoundingClientRect(), lr = list.getBoundingClientRect();
			return {
				listDisplay: getComputedStyle(list).display,
				listToDlgBottom: Math.round(dr.bottom - lr.bottom),
				overflowX: dlg.scrollWidth > dlg.clientWidth,
			};`,
		);
		expect(m2.listDisplay).toBe("block");
		expect(m2.listToDlgBottom).toBeGreaterThanOrEqual(20);
		expect(m2.overflowX).toBe(false);
	}, 30_000);
});
