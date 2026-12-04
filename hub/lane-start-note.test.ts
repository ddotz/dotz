// A session (lane) started or sent work from a chat turn shows in that chat as the same in-progress row a background task worker
// gets (an outbox system line with `worker`, hub/workrows.ts), and that row settles in place when the lane reports [done] or [fail].
// Before, a launch showed nothing in the chat: the session only appeared in the sidebar.
// Real launch and send routes, real prompt queue and work rows; a fake lane runtime and a fake Discord REST server stand in for the outside.
import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { cfg } from "./config.ts";
import * as discord from "./discord.ts";
import { onEmit, type HubEvent } from "./events.ts";
import { report } from "./lanereport.ts";
import { lanes } from "./lanes.ts";
import { queue, workRows } from "./outbound.ts";
import { routeLanes } from "./routes-lanes.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter } from "./runtime/types.ts";

const DATA = process.env.DOTZ_DIR!;

class FakeAgent implements AgentProcess {
	pid = 7701;
	private exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly events: AsyncIterable<AgentEvent> = { [Symbol.asyncIterator]: async function* () {} };
	send = () => {};
	abort = () => {};
	compact = () => {};
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = () => this.exit.resolve(143);
}
const fake: RuntimeAdapter = {
	id: "omo",
	caps: { steer: "native", subagents: "none", contextNumbers: "none", compact: "none", sessionTranscript: true, promptCacheKeepalive: false },
	start: () => new FakeAgent(),
	classifyError: omp.classifyError,
	recentExchanges: () => "",
	detect: async () => ({ installed: true }),
};

let server: ReturnType<typeof Bun.serve>;
const savedLanes = cfg.lanes;
beforeAll(() => {
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	server = Bun.serve({ port: 0, fetch: () => Response.json({ id: "m1" }) });
	process.env.DOTZ_DISCORD_API = `http://127.0.0.1:${server.port}/api/v10`;
	adapters.fakeomo = fake;
	cfg.lanes = { ...cfg.lanes, runtime: "fakeomo" };
});
afterAll(() => {
	server.stop(true);
	delete process.env.DOTZ_DISCORD_API;
	delete process.env.DOTZ_NO_ORCHESTRATOR;
	delete adapters.fakeomo;
	cfg.lanes = savedLanes;
});
afterEach(() => setSystemTime());
beforeEach(() => {
	queue.settleTurn();
	discord.status.enabled = false;
});

const route = async (path: string[], body: object): Promise<Response> => {
	const url = new URL(`http://hub/${path.join("/")}`);
	return (await routeLanes(new Request(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), url, path))!;
};
function startLane(name: string): Promise<Response> {
	const cwd = join(DATA, `${name}-work`);
	mkdirSync(cwd, { recursive: true });
	return route(["api", "lanes"], { name, cwd, title: "사용량 화면 개선", brief: "사용량 화면을 고쳐요.\nDone when: 화면이 맞게 나와요", why: "the owner asked for a multi-hour usage screen rework", owner_asked_for_lane: true, force: true });
}
/** The next work row the gateway writes for this lane: subscribed before the action that writes it. */
function nextRow(name: string): Promise<HubEvent> {
	const { promise, resolve } = Promise.withResolvers<HubEvent>();
	onEmit(e => {
		if (e.kind === "out" && e.system && String(e.worker ?? "").startsWith(`lane:${name}@`)) resolve(e);
	});
	return promise;
}
// The clock moves on between a handing and the lane's report, as it does in a real lane turn.
const step = (s: number) => setSystemTime(new Date(Date.parse("2026-11-29T10:00:00.000Z") + s * 1000));
function ownerTurn(id: string): void {
	const text = `owner message ${id}`;
	queue.deliver(text, { target: "web", replyTo: id, owner: true });
	queue.onPrompt(text);
}

test("a lane started from a chat turn shows there as an in-progress row, and its [fail] settles that row in place", async () => {
	step(0);
	ownerTurn("1000000000000092001");
	const shown = nextRow("note-lane");
	expect((await startLane("note-lane")).status).toBe(200);
	const row = await shown;
	expect(row).toMatchObject({ kind: "out", target: "web", system: "lane", text: "세션에 맡겼어요: 사용량 화면 개선" });
	const id = String(row.worker);
	expect(workRows.row(id)?.status).toBe("running");
	step(1);
	report(lanes.get("note-lane")!, "[fail] 화면 파일을 찾지 못했어요.");
	expect(workRows.row(id)?.status).toBe("failed");
});

test("work sent to a lane from a chat turn gets its own row, which a later report settles; the earlier report does not", async () => {
	step(0);
	ownerTurn("1000000000000092002");
	const launched = nextRow("note-send");
	expect((await startLane("note-send")).status).toBe(200);
	const first = String((await launched).worker);
	step(1);
	report(lanes.get("note-send")!, "[fail] 화면 파일을 찾지 못했어요.");
	expect(workRows.row(first)?.status).toBe("failed");
	queue.settleTurn();
	step(2);
	ownerTurn("1000000000000092003");
	const sent = nextRow("note-send");
	expect((await route(["api", "lanes", "note-send", "send"], { text: "파일 위치는 web/js예요" })).status).toBe(200);
	const row = await sent;
	expect(row).toMatchObject({ target: "web", system: "lane", text: "세션에 맡겼어요: 사용량 화면 개선" });
	const second = String(row.worker);
	expect(second).not.toBe(first);
	expect(workRows.row(second)?.status).toBe("running");
	step(3);
	report(lanes.get("note-send")!, "[done] 사용량 화면을 고쳤어요.");
	expect(workRows.row(second)?.status).toBe("done");
	expect(workRows.row(first)?.status).toBe("failed");
});

test("a lane started while main handles handed work shows its in-progress row in main, never in the requesting channel", async () => {
	step(0);
	const text = "[conversation ch:77] 화면 고쳐 줘";
	queue.deliver(text, { target: "ch:77", replyTo: "m77", from: "ch:77", handedId: "h77" });
	queue.onPrompt(text);
	const shown = nextRow("note-handed");
	expect((await startLane("note-handed")).status).toBe(200);
	const row = await shown;
	expect(row).toMatchObject({ kind: "out", target: "web", system: "lane", text: "세션에 맡겼어요: 사용량 화면 개선" });
});
