import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cfg, HUB_TOKEN, paths } from "./config.ts";
import { onBroadcast, type HubEvent } from "./events.ts";
import { msg } from "./i18n.ts";
import { main } from "./orchestrator.ts";
import { installDelivery, queue } from "./outbound.ts";
import { makeRoute } from "./routes.ts";

const route = makeRoute({ busyNow: () => [], restartGateway: () => "", restartGatewayNow: () => "" });
const send = async (body: Record<string, unknown>) =>
	(await route(new Request("http://127.0.0.1/api/send", { method: "POST", headers: { "x-dotz-token": HUB_TOKEN }, body: JSON.stringify(body) }))).json() as Promise<Record<string, unknown>>;

const outboxRows = (): HubEvent[] =>
	existsSync(paths.outbox) ? readFileSync(paths.outbox, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as HubEvent) : [];

const settle = async () => {
	for (let i = 0; i < 12; i++) await new Promise<void>(r => queueMicrotask(r));
	await Bun.sleep(0);
};

function startTurn(text: string, replyTo: string) {
	queue.deliver(text, { target: "web", replyTo, owner: true });
	main.orch.status = "working";
	const p = queue.queued().find(q => q.replyTo === replyTo);
	queue.onPrompt(p?.text ?? text);
}

function steerInto(text: string, replyTo: string, refs?: string[]) {
	queue.deliver(text, { target: "web", replyTo, ...(refs ? { refs } : {}), owner: true });
	const p = queue.queued().find(q => q.replyTo === replyTo);
	if (p) {
		const note = msg().newMessage("web", replyTo, text).trim();
		Object.assign(p, { steered: true, gathered: undefined, noted: note });
		queue.onPrompt(note);
	}
}

const savedLang = Reflect.get(cfg, "output_language");
beforeAll(() => {
	Reflect.set(cfg, "output_language", "off");
	process.env.DOTZ_NO_ORCHESTRATOR = "1";
	installDelivery();
});
afterAll(() => {
	Reflect.set(cfg, "output_language", savedLang);
	delete process.env.DOTZ_NO_ORCHESTRATOR;
});
beforeEach(() => {
	queue.cancel();
	main.orch.status = "idle";
	queue.settleTurn();
});

test("held early send shows live preview without duplicating outbox.jsonl when released on [later]", async () => {
	const broadcasts: Record<string, unknown>[] = [];
	onBroadcast(e => void broadcasts.push(e));
	const before = outboxRows().length;

	startTurn("hold policy choice", "h-2207");
	queue.workersSpawned([{ id: "w-2207", description: "bg task" }]);

	const text = "Keeping the speed change on hold and finishing only the two open fixes.";
	const res = await send({ target: "web", text, session: "main" });
	expect(res).toMatchObject({ delivered: true, held: true });
	await settle();

	const midRows = outboxRows().slice(before);
	expect(midRows.filter(e => e.text === text)).toHaveLength(0);
	expect(broadcasts.some(e => e.kind === "out" && e.target === "web" && e.update_key === "progress" && e.text === text)).toBe(true);

	queue.onAnswer("[later]");
	main.orch.status = "idle";
	queue.settleTurn();
	await settle();

	const afterRows = outboxRows().slice(before);
	expect(afterRows.filter(e => e.kind === "out" && e.text === text)).toHaveLength(1);
	expect(afterRows.filter(e => e.kind === "out" && e.update_key === "progress" && e.text === "")).toHaveLength(0);
	expect(broadcasts.some(e => e.kind === "out" && e.target === "web" && e.update_key === "progress" && e.text === "")).toBe(true);
});

test("22:03-22:04 flow: reply_to for the running turn is not held when steered messages exist, keeping order and zero duplicates", async () => {
	const before = outboxRows().length;

	startTurn("why is response slower", "m-2203-1");
	queue.workersSpawned([{ id: "w-2203", description: "latency check" }]);
	steerInto("burst of follow-ups", "m-2203-2", ["m-2203-2a", "m-2203-2"]);

	const first = "First full explanation answering m-2203-1 in detail.";
	const r1 = await send({ target: "web", text: first, reply_to: "m-2203-1", session: "main" });
	expect(r1).toMatchObject({ delivered: true });
	expect(r1.held).toBeUndefined();

	steerInto("chat-like experience", "m-2203-3");

	const second = "Answer to the burst m-2203-2.";
	const third = "Answer to chat experience m-2203-3.";
	expect(await send({ target: "web", text: second, reply_to: "m-2203-2", session: "main" })).toMatchObject({ delivered: true });
	expect(await send({ target: "web", text: third, reply_to: "m-2203-3", session: "main" })).toMatchObject({ delivered: true });

	queue.onAnswer("[later]");
	main.orch.status = "idle";
	queue.settleTurn();
	await settle();

	const orchOut = outboxRows().slice(before).filter(e => e.kind === "out" && e.source === "orchestrator" && e.target === "web");
	expect(orchOut.map(e => e.text)).toEqual([first, second, third]);
	expect(orchOut.map(e => e.reply_to)).toEqual(["m-2203-1", "m-2203-2", "m-2203-3"]);
});

test("mid-turn side reply does not wipe an active held early send preview before the turn ends", async () => {
	const broadcasts: Record<string, unknown>[] = [];
	onBroadcast(e => void broadcasts.push(e));
	const before = outboxRows().length;

	startTurn("initial task", "m-side-1");
	queue.workersSpawned([{ id: "w-side", description: "side job" }]);

	const held = "Initial held note sent before any steer arrived.";
	expect(await send({ target: "web", text: held, session: "main" })).toMatchObject({ delivered: true, held: true });
	await settle();

	steerInto("quick side question", "m-side-2");

	const side = "Direct answer to the side question.";
	expect(await send({ target: "web", text: side, reply_to: "m-side-2", session: "main" })).toMatchObject({ delivered: true });
	await settle();

	expect(broadcasts.some(e => e.kind === "out" && e.target === "web" && e.update_key === "progress" && e.text === "")).toBe(false);
	const sideRow = outboxRows().slice(before).find(e => e.text === side);
	expect(sideRow?.keepProgress).toBe(true);

	queue.onAnswer("[later]");
	main.orch.status = "idle";
	queue.settleTurn();
	await settle();

	const afterRows = outboxRows().slice(before);
	expect(afterRows.filter(e => e.kind === "out" && e.text === held)).toHaveLength(1);
	expect(afterRows.filter(e => e.kind === "out" && e.text === side)).toHaveLength(1);
	expect(broadcasts.some(e => e.kind === "out" && e.target === "web" && e.update_key === "progress" && e.text === "")).toBe(true);
});

test("explicit update_key progress still works and is kept across mid-turn side replies", async () => {
	const broadcasts: Record<string, unknown>[] = [];
	onBroadcast(e => void broadcasts.push(e));
	const before = outboxRows().length;

	startTurn("deploy work", "m-prog-1");

	const prog = "Checking deploy steps now.";
	expect(await send({ target: "web", text: prog, update_key: "progress", session: "main" })).toMatchObject({ delivered: true });
	await settle();
	expect(outboxRows().slice(before).filter(e => e.update_key === "progress" && e.text === prog)).toHaveLength(1);

	steerInto("side ping", "m-prog-2");
	expect(await send({ target: "web", text: "Pong for side ping.", reply_to: "m-prog-2", session: "main" })).toMatchObject({ delivered: true });
	await settle();
	expect(broadcasts.some(e => e.kind === "out" && e.target === "web" && e.update_key === "progress" && e.text === "")).toBe(false);

	queue.onAnswer("Deploy finished.");
	main.orch.status = "idle";
	queue.settleTurn();
	await settle();
	expect(outboxRows().slice(before).filter(e => e.kind === "out" && e.text === "Deploy finished.")).toHaveLength(1);
	expect(outboxRows().slice(before).filter(e => e.kind === "out" && e.update_key === "progress" && e.text === "")).toHaveLength(1);
});

test("web chatPush keeps progress nodes on keepProgress side replies and drops them on final answers", () => {
	const src = readFileSync(join(import.meta.dir, "..", "web", "js", "11-todo-strip.js"), "utf8");
	const line = src.split("\n").find(l => l.includes('e.kind === "lane_report"') && l.includes("!e.system"));
	expect(line).toBeDefined();
	expect(line).toContain("!e.keepProgress");
});
