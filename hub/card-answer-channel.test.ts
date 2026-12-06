// A hand-written card asked in the main Discord chat (or its alert/worklog channel) is stored with conv `ch:<that channel's id>`:
// its answer reaches that conversation (main, 알림, 작업 기록), not "no project channel" (gateway.err.log, 2026-11).
import { afterEach, expect, test } from "bun:test";
import * as discord from "./discord.ts";
import { onEmit, type HubEvent } from "./events.ts";
import { deliverAnswer } from "./routes.ts";

const seen: HubEvent[] = [];
onEmit(e => void seen.push(e));
const kept = { chat: discord.channels.chat, alert: discord.channels.alert, worklog: discord.channels.worklog };
afterEach(() => void Object.assign(discord.channels, kept));

test("a card answer to ch:<chat|alert|worklog id> goes to the main, 알림 and 작업 기록 conversation", async () => {
	Object.assign(discord.channels, { chat: "1554022619081084940", alert: "1554022619081084941", worklog: "1554022619081084942" });
	for (const [id, channel] of [["1554022619081084940", "web"], ["1554022619081084941", "web:alert"], ["1554022619081084942", "web:worklog"]] as const) {
		seen.length = 0;
		await deliverAnswer({ to: `ch:${id}`, text: "결정 답: 이 답장 보낼까요? → 3) 보내지 않기", picks: [], notice: "", login: "local" });
		expect(seen.find(e => e.kind === "message")).toMatchObject({ channel, text: "결정 답: 이 답장 보낼까요? → 3) 보내지 않기" });
	}
});

test("a card answer to a deleted or unknown ch:<id> throws so reply-actions returns unreachable instead of silently sending to main", async () => {
	seen.length = 0;
	await expect(deliverAnswer({ to: "ch:999999999999999999", text: "결정 답: 이 답장 보낼까요? → 1) 보내기", picks: [], notice: "", login: "local" })).rejects.toThrow();
	expect(seen.find(e => e.kind === "message")).toBeUndefined();
});
