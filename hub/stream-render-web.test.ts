import { afterAll, expect, test } from "bun:test";
import { fakeHub, inbox, json, on } from "./test-web.ts";

const statePayload = {
	name: "dotz",
	orchestrator: { status: "working", model: "anthropic/claude-sonnet-4" },
	lanes: [],
	terminals: {},
	channels: { work: [] },
	discord: {},
	notices_unread: 0,
	runs: { main: { kind: "working", reason: "", since: "", detail: "", todos: 0 } },
};

const reqs = inbox<{ path: string }>();
const recentTs = new Date(Date.now() - 10_000).toISOString();
const historyList = [
	{ ts: recentTs, kind: "message", source: "web", target: "web", mid: "m0", text: "스트리밍 테스트 질문" },
];

const hub = fakeHub({
	slowTimers: true,
	stream: "fake",
	api: async (_req, url) => {
		reqs.push({ path: url.pathname });
		if (url.pathname === "/api/state") return json(statePayload);
		if (url.pathname === "/api/history") return json({ target: url.searchParams.get("target") || "main", events: historyList });
		if (url.pathname === "/api/notices") return json({ items: [], unread: 0 });
		if (url.pathname === "/api/todo") return json({ phases: [] });
		return undefined;
	},
});
afterAll(() => hub.stop());

const view = await hub.view({ width: 390, height: 844 });
const { waitFor } = on(view);
const evAsync = async <T>(expr: string): Promise<T> => JSON.parse((await view.evaluate(`(async () => JSON.stringify(await (${expr})))()`)) as string);

let navSeq = 0;
async function resetChat() {
	reqs.length = 0;
	await view.navigate(`${hub.origin}/?r=${++navSeq}#chat`);
	await waitFor(`typeof onStreamEvent === "function" && S && ts("main").hLoaded && CV.full`);
	reqs.length = 0;
}

test("300-chunk Korean/bold/code-fence stream paints under 4ms p95 rAF budget with 0 /api/state calls", async () => {
	await resetChat();
	const sample = [
		"실시간 토큰 스트리밍 **성능 검증**을 시작해요. 인라인 코드 `onStreamDelta`도 함께 확인합니다. ",
		"여러 문단으로 나뉜 한국어 응답이 120Hz 프레임 예산(8.33ms) 안에서 부드럽게 그려지는지 측정해요.\n\n",
		"```js\nfunction streamBench(n) {\n  const out = [];\n  for (let i = 0; i < n; i++) out.push(i * 2);\n  return out.join(',');\n}\n```\n\n",
		"코드 펜스 뒤에도 **굵은 글씨**와 `inlineCode`가 자연스럽게 이어져요. 마지막 문단까지 블록 단위로 고정됩니다. ",
	].join("");
	const full = sample.repeat(8).slice(0, 2400);
	const result = await evAsync<{
		p50: number;
		p95: number;
		max: number;
		frames: number;
		streamingCount: number;
		hasCodeBlock: boolean;
		hasBold: boolean;
		textLen: number;
	}>(`(async () => {
		const full = ${JSON.stringify(full)};
		const chunks = [];
		for (let i = 0; i < 300; i++) {
			const start = Math.floor((i * full.length) / 300);
			const end = Math.floor(((i + 1) * full.length) / 300);
			chunks.push(full.slice(start, end) || " ");
		}
		const durations = [];
		const origRaf = window.requestAnimationFrame.bind(window);
		window.requestAnimationFrame = (cb) => origRaf((ts) => {
			const t0 = performance.now();
			cb(ts);
			durations.push(performance.now() - t0);
		});
		try {
			const batch = 5;
			for (let i = 0; i < chunks.length; i += batch) {
				for (let j = i; j < Math.min(i + batch, chunks.length); j++) {
					onStreamEvent({ kind: "text_delta", source: "orchestrator", target: "main", turn: 1, seq: j + 1, delta: chunks[j] });
				}
				await new Promise(r => origRaf(() => r()));
			}
			await new Promise(r => origRaf(() => r()));
		} finally {
			window.requestAnimationFrame = origRaf;
		}
		durations.sort((a, b) => a - b);
		const pick = (q) => durations.length ? durations[Math.min(durations.length - 1, Math.floor(durations.length * q))] : 0;
		const bubble = tl.querySelector(".bm.streaming");
		return {
			p50: Number(pick(0.5).toFixed(3)),
			p95: Number(pick(0.95).toFixed(3)),
			max: Number((durations[durations.length - 1] || 0).toFixed(3)),
			frames: durations.length,
			streamingCount: tl.querySelectorAll(".bm.streaming").length,
			hasCodeBlock: Boolean(bubble && bubble.querySelector("pre code")),
			hasBold: Boolean(bubble && bubble.querySelector("b, strong")),
			textLen: bubble ? bubble.textContent.length : 0,
		};
	})()`);

	expect(result.streamingCount).toBe(1);
	expect(result.hasCodeBlock).toBe(true);
	expect(result.hasBold).toBe(true);
	expect(result.textLen).toBeGreaterThan(2000);
	expect(result.frames).toBeGreaterThan(10);
	expect(result.p95 <= 4).toBe(true);
	expect(reqs.filter(r => r.path === "/api/state")).toHaveLength(0);
	console.log(`[stream-render-web] 300 chunks / ${result.textLen} chars across ${result.frames} rAFs: p50=${result.p50}ms p95=${result.p95}ms max=${result.max}ms`);
}, 30_000);

test("canonical out swaps .bm.streaming in place with 0 duplicate bubbles and renders decision card & MessageSpec identically", async () => {
	await resetChat();
	const canonicalText = "[ask] 어느 방향으로 진행할까요?\n\n결정: 배포 방식 선택\n**1) 바로 배포**\n지금 바로 반영\n**2) 스테이징 확인**\n먼저 검증";
	const specText = "[done] 배포 검증을 마쳤어요.\n\n- 상태: 정상\n- 지연: 1.2ms";
	const res = await evAsync<{
		beforeStreaming: number;
		afterStreaming: number;
		afterBubbles: number;
		hasDecisionCard: boolean;
		optionCount: number;
		sameAsDirect: boolean;
		specBubbles: number;
		specSameAsDirect: boolean;
		hasKeyRows: boolean;
	}>(`(async () => {
		const text = ${JSON.stringify(canonicalText)};
		onStreamEvent({ kind: "text_delta", source: "orchestrator", target: "main", turn: 2, seq: 1, delta: "어느 방향으로 진행할까요?\\n\\n" });
		onStreamEvent({ kind: "text_delta", source: "orchestrator", target: "main", turn: 2, seq: 2, delta: "선택지를 준비 중이에요." });
		await new Promise(r => requestAnimationFrame(() => r()));
		const beforeStreaming = tl.querySelectorAll(".bm.streaming").length;
		onStreamEvent({ kind: "text_delta_end", source: "orchestrator", target: "main", turn: 2, reason: "assistant" });
		const outEv = {
			ts: new Date().toISOString(),
			kind: "out",
			source: "orchestrator",
			target: "web",
			text,
		};
		ingestMsg(outEv);
		const bubbles = [...tl.querySelectorAll(".bm")];
		const direct = msgNode(outEv);
		const cardEl = bubbles[0] && bubbles[0].querySelector(".dc-inl, .dc-blk");
		const directCardEl = direct && direct.querySelector(".dc-inl, .dc-blk");

		const sText = ${JSON.stringify(specText)};
		onStreamEvent({ kind: "text_delta", source: "orchestrator", target: "main", turn: 3, seq: 1, delta: "배포 검증을 마쳤어요." });
		await new Promise(r => requestAnimationFrame(() => r()));
		onStreamEvent({ kind: "text_delta_end", source: "orchestrator", target: "main", turn: 3, reason: "assistant" });
		const specEv = {
			ts: new Date(Date.now() + 1000).toISOString(),
			kind: "out",
			source: "orchestrator",
			target: "web",
			text: sText,
		};
		ingestMsg(specEv);
		const allBubbles = [...tl.querySelectorAll(".bm")];
		const specNode = allBubbles[1];
		const directSpec = msgNode(specEv);
		return {
			beforeStreaming,
			afterStreaming: tl.querySelectorAll(".bm.streaming").length,
			afterBubbles: bubbles.length,
			hasDecisionCard: Boolean(cardEl),
			optionCount: cardEl ? cardEl.querySelectorAll("button").length : 0,
			sameAsDirect: Boolean(bubbles[0] && direct && bubbles[0].querySelector(".md")?.textContent === direct.querySelector(".md")?.textContent && Boolean(cardEl) === Boolean(directCardEl)),
			specBubbles: allBubbles.length,
			specSameAsDirect: Boolean(specNode && directSpec && specNode.querySelector(".md")?.innerHTML === directSpec.querySelector(".md")?.innerHTML),
			hasKeyRows: Boolean(specNode && specNode.querySelector(".rc-rows, .ans-card")),
		};
	})()`);

	expect(res.beforeStreaming).toBe(1);
	expect(res.afterStreaming).toBe(0);
	expect(res.afterBubbles).toBe(1);
	expect(res.hasDecisionCard).toBe(true);
	expect(res.optionCount).toBeGreaterThanOrEqual(2);
	expect(res.sameAsDirect).toBe(true);
	expect(res.specBubbles).toBe(2);
	expect(res.specSameAsDirect).toBe(true);
	expect(res.hasKeyRows).toBe(true);
}, 30_000);

test("text_delta_end on aborted/silent turn removes .bm.streaming cleanly and target switch detaches/reattaches", async () => {
	await resetChat();
	const res = await evAsync<{
		afterDelta: number;
		afterAbort: number;
		duringOtherTarget: number;
		afterReturn: number;
		afterSilentEnd: number;
	}>(`(async () => {
		onStreamEvent({ kind: "text_delta", source: "orchestrator", target: "main", turn: 3, seq: 1, delta: "중단될 텍스트" });
		await new Promise(r => requestAnimationFrame(() => r()));
		const afterDelta = tl.querySelectorAll(".bm.streaming").length;
		onStreamEvent({ kind: "text_delta_end", source: "orchestrator", target: "main", turn: 3, reason: "abort" });
		const afterAbort = tl.querySelectorAll(".bm.streaming").length;

		onStreamEvent({ kind: "text_delta", source: "orchestrator", target: "main", turn: 4, seq: 1, delta: "전환 테스트" });
		await new Promise(r => requestAnimationFrame(() => r()));
		streamSyncTarget("worklog");
		const duringOtherTarget = tl.querySelectorAll(".bm.streaming").length;
		streamSyncTarget("main");
		const afterReturn = tl.querySelectorAll(".bm.streaming").length;
		onStreamEvent({ kind: "text_delta_end", source: "orchestrator", target: "main", turn: 4, reason: "turn_end" });
		const afterSilentEnd = tl.querySelectorAll(".bm.streaming").length;
		return { afterDelta, afterAbort, duringOtherTarget, afterReturn, afterSilentEnd };
	})()`);

	expect(res.afterDelta).toBe(1);
	expect(res.afterAbort).toBe(0);
	expect(res.duringOtherTarget).toBe(0);
	expect(res.afterReturn).toBe(1);
	expect(res.afterSilentEnd).toBe(0);
}, 30_000);
