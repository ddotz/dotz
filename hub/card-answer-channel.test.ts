// A hand-written card asked in the main Discord chat (or its alert/worklog channel) is stored with conv `ch:<that channel's id>`:
// its answer reaches that conversation (main, 알림, 작업 기록), not "no project channel" (gateway.err.log, 2026-11).
import { afterEach, expect, test } from "bun:test";
import { HUB_TOKEN } from "./config.ts";
import * as discord from "./discord.ts";
import { onEmit, type HubEvent } from "./events.ts";
import { lanes } from "./lanes.ts";
import { allNotices, resetNoticesForTest } from "./notices.ts";
import { deliverAnswer, makeRoute } from "./routes.ts";

const seen: HubEvent[] = [];
onEmit(e => void seen.push(e));
const kept = { chat: discord.channels.chat, alert: discord.channels.alert, worklog: discord.channels.worklog, dm: discord.channels.dm, lanes: { ...discord.channels.lanes } };
afterEach(() => {
	discord.channels.chat = kept.chat;
	discord.channels.alert = kept.alert;
	discord.channels.worklog = kept.worklog;
	discord.channels.dm = kept.dm;
	for (const k of Object.keys(discord.channels.lanes)) delete discord.channels.lanes[k];
	Object.assign(discord.channels.lanes, kept.lanes);
	lanes.delete("test-lane-card");
});

test("a card answer to ch:<chat|alert|worklog|dm|lane id> routes to main, 알림, 작업 기록 or the lane conversation", async () => {
	Object.assign(discord.channels, { chat: "200000000000000001", alert: "200000000000000002", worklog: "200000000000000003", dm: "200000000000000004" });
	for (const [id, channel] of [["200000000000000001", "web"], ["200000000000000002", "web:alert"], ["200000000000000003", "web:worklog"], ["200000000000000004", "web"]] as const) {
		seen.length = 0;
		await deliverAnswer({ to: `ch:${id}`, text: "결정 답: 이 답장 보낼까요? → 3) 보내지 않기", picks: [], notice: "", login: "local" });
		expect(seen.find(e => e.kind === "message")).toMatchObject({ channel, text: "결정 답: 이 답장 보낼까요? → 3) 보내지 않기" });
	}
	discord.channels.lanes["test-lane-card"] = "200000000000000005";
	seen.length = 0;
	await deliverAnswer({ to: "ch:200000000000000005", text: "결정 답: 작업 진행할까요? → 1) 진행", picks: [], notice: "", login: "local" }).catch(() => {
		// Lane runner itself is not booted in unit test; verify inbox routing reached web:lane:test-lane-card before lane dispatch.
	});
	expect(seen.find(e => e.kind === "lane_message")).toMatchObject({ lane: "test-lane-card", text: "결정 답: 작업 진행할까요? → 1) 진행" });
});

test("a card answer to a deleted or unknown ch:<id> throws a clear Korean 409 error instead of crashing or silently sending to main", async () => {
	seen.length = 0;
	await expect(deliverAnswer({ to: "ch:999999999999999999", text: "결정 답: 이 답장 보낼까요? → 1) 보내기", picks: [], notice: "", login: "local" })).rejects.toThrow("이 카드를 물어본 채널을 찾을 수 없어요");
	expect(seen.find(e => e.kind === "message")).toBeUndefined();
});

test("POST /api/send normalizes ch:<chat|dm|lane id> targets so [ask] cards store canonical decision.to instead of raw ch:<id>", async () => {
	resetNoticesForTest();
	Object.assign(discord.channels, { chat: "200000000000000011", dm: "200000000000000012" });
	discord.channels.lanes["test-lane-card"] = "200000000000000013";
	const route = makeRoute({ busyNow: () => ({ busy: false, reasons: [] }), restartGateway: () => "", restartGatewayNow: () => {} });
	for (const [rawTarget, wantTo, title] of [
		["ch:200000000000000011", "main", "메인 채널 질문일까요?"],
		["ch:200000000000000012", "main", "DM 채널 질문일까요?"],
		["ch:200000000000000013", "lane:test-lane-card", "레인 채널 질문일까요?"],
	] as const) {
		const res = await route(new Request("http://hub.test/api/send", {
			method: "POST",
			headers: { "content-type": "application/json", "x-dotz-token": HUB_TOKEN },
			body: JSON.stringify({ target: rawTarget, text: `[ask] ${title}\n결정: ${title}\n**1) 예**\n**2) 아니오**` }),
		}));
		expect(res.status).toBe(200);
		const card = allNotices().find(n => n.kind === "decision" && n.title === title);
		expect(card?.decision?.to).toBe(wantTo);
	}
});
