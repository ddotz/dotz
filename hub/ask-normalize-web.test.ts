import { afterAll, describe, expect, test } from "bun:test";
import { normalizeAsk } from "./ask-normalize.ts";
import { ASK_A } from "./ask-normalize.fixture.ts";
import { fakeHub, idleState, json, on } from "./test-web.ts";

// The answer of 2026-11-04 as the gateway now stores it: the web docks it as the decision card with three buttons. Headless, nothing is sent.
const events = [
	{ ts: "2026-11-04T08:10:00.000Z", kind: "message", source: "web", channel: "web", text: "2부 어떻게 됐어?" },
	{ ts: "2026-11-04T08:19:17.721Z", kind: "out", source: "orchestrator", target: "web", reply_to: "ec330340", auto: true, text: normalizeAsk(ASK_A) },
];
const CH = "ch:1500000000000000099";
const inlineAsk = "작업과 확인을 마쳤어요.\n\n결정: `0.2.15` 진행 방식 — (1) `ToolA(Shell)`까지 `bundle_deps`에 추가한 뒤 `deps=true`로 빌드·발송 / (2) 지금 커밋(`abc1234`)을 먼저 `slim` 1통으로 빌드·발송하고 다음 배치에 반영\n\n-# 근거: 테스트 10개 통과";
const chEvents = [
	{ ts: "2026-12-04T05:45:00.000Z", kind: "message", source: "web", channel: CH, text: "진행 상황 정리해 줘" },
	{ ts: "2026-12-04T05:50:59.000Z", kind: "out", source: "orchestrator", target: CH, reply_to: "m1", auto: true, text: normalizeAsk(inlineAsk) },
];
const hub = fakeHub({
	state: idleState({ name: "땅콩", projects: [{ id: CH.slice(3), target: CH, name: "샘플 프로젝트" }] }),
	api: (_req, url) => {
		const t = url.searchParams.get("target");
		if (url.pathname === "/api/history") return json({ target: t, events: t === "main" ? events : t === CH ? chEvents : [] });
		if (url.pathname === "/api/activity") return json({ items: [], more: false, history: false });
		if (url.pathname === "/api/notices") return json({ unread: 0, items: [] });
	},
});
const view = await hub.view();
afterAll(() => hub.stop());
const { waitFor } = on(view);

describe("a final answer ending in a plain option list", () => {
	test("shows its options as the decision card's buttons", async () => {
		await view.navigate(`${hub.origin}/`);
		await waitFor(`typeof openTarget === "function" && S`);
		await view.evaluate(`(openTarget("main", "chat"), 0)`);
		await waitFor(`document.querySelectorAll("#dcard .dc-row").length === 3`);
		expect(await view.evaluate(`[...document.querySelectorAll("#dcard .dc-row")].map(b => b.querySelector(".dc-lb").textContent).join("|")`)).toBe("그대로 반영|알림 행만 조정하고 반영|반영 보류");
		expect(await view.evaluate(`document.querySelector("#dcard .dc-q").textContent`)).toBe("어떻게 할까요?");
	});

	test("renders an inline (1)/(2) 결정: line on a project channel as a decision card without leaving raw 결정: prose", async () => {
		await view.evaluate(`(openTarget(${JSON.stringify(CH)}, "chat"), 0)`);
		await waitFor(`document.querySelectorAll("#dcard .dc-row").length === 2`);
		expect(await view.evaluate(`document.querySelector("#dcard .dc-q").textContent`)).toBe("0.2.15 진행 방식");
		expect(await view.evaluate(`[...document.querySelectorAll("#dcard .dc-row")].map(b => b.querySelector(".dc-lb").textContent).join("|")`)).toBe("ToolA(Shell)까지 bundle_deps에 추가한 뒤|지금 커밋(abc1234)을 먼저 slim 1통으로");
		expect(await view.evaluate(`[...document.querySelectorAll("#dcard .dc-row")].map(b => b.querySelector(".dc-ds").textContent).join("|")`)).toContain("bundle_deps");
		expect(await view.evaluate(`[...document.querySelectorAll(".msg")].map(m => m.textContent).join("\\n")`)).not.toContain("결정:");
	});
});
