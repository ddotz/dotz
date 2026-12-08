import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { cfg, HUB_TOKEN, paths } from "./config.ts";
import { answeredSince, emit, type HubEvent } from "./events.ts";
import { msg } from "./i18n.ts";
import { bursts, flush, sendWeb } from "./intake.ts";
import { main } from "./orchestrator.ts";
import { installDelivery, lastOwner, queue } from "./outbound.ts";
import { createPrompts, type PromptDeps, type WorkRow } from "./prompts.ts";
import { makeRoute } from "./routes.ts";

const route = makeRoute({ busyNow: () => [], restartGateway: () => "", restartGatewayNow: () => "" });
const dotzSend = async (body: Record<string, unknown>) =>
	(await route(new Request("http://127.0.0.1/api/send", { method: "POST", headers: { "x-dotz-token": HUB_TOKEN }, body: JSON.stringify({ session: "main", ...body }) }))).json() as Promise<Record<string, unknown>>;

const outboxRows = (): HubEvent[] =>
	existsSync(paths.outbox) ? readFileSync(paths.outbox, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as HubEvent) : [];

const settle = async () => {
	for (let i = 0; i < 12; i++) await new Promise<void>(r => queueMicrotask(r));
	await Bun.sleep(0);
};

function deferOnMain(text: string, replyTo: string, worker: string, quoted?: string[]) {
	queue.deliver(text, { target: "web", replyTo, ...(quoted ? { quoted } : {}), owner: true } as never);
	main.orch.status = "working";
	const p = queue.queued().find(q => q.replyTo === replyTo);
	queue.onPrompt(p?.text ?? text);
	queue.workersSpawned([{ id: worker, description: `job ${worker}` }]);
	queue.onAnswer("[later]");
	main.orch.status = "idle";
	queue.settleTurn();
}

function startOnMain(text: string, replyTo: string, quoted?: string[]) {
	queue.deliver(text, { target: "web", replyTo, ...(quoted ? { quoted } : {}), owner: true } as never);
	main.orch.status = "working";
	const p = queue.queued().find(q => q.replyTo === replyTo);
	queue.onPrompt(p?.text ?? text);
}

function steerOnMain(text: string, replyTo: string, quoted?: string[]) {
	queue.deliver(text, { target: "web", replyTo, ...(quoted ? { quoted } : {}), owner: true } as never);
	const p = queue.queued().find(q => q.replyTo === replyTo);
	if (p) {
		const note = msg().newMessage("web", replyTo, text).trim();
		Object.assign(p, { steered: true, gathered: undefined, noted: note });
		queue.onPrompt(note);
	}
}

function mkUnit(extra: Partial<PromptDeps> = {}) {
	const s = { working: false, delivered: [] as string[], posts: [] as { target: string; text: string; replyTo?: string }[], work: [] as WorkRow[] };
	const q = createPrompts({
		deliver: t => s.delivered.push(t),
		steer: () => true,
		working: () => s.working,
		note: (_t, _r, t) => `[note] ${t}`,
		isNote: t => t.startsWith("[note]"),
		post: async (target, text, replyTo) => (s.posts.push({ target, text, replyTo }), { delivered: true }),
		clearProgress: () => {},
		persist: () => {},
		log: () => {},
		work: () => s.work,
		announce: () => {},
		...extra,
	});
	const start = (text: string, reply: { target: string; replyTo?: string; quoted?: string[]; owner?: boolean }) => {
		q.deliver(text, reply as never);
		s.working = true;
		q.onPrompt(text);
	};
	return { q, s, start };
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
	queue.dropOpen(queue.deferredOpen().filter(d => d.replyTo?.startsWith("ra-")));
	main.orch.status = "idle";
	queue.settleTurn();
});

test("case 1: woken dotz_send omitting reply_to auto-attributes to woken worker link across web/chat and skips already-answered side jobs", async () => {
	const before = outboxRows().length;
	deferOnMain("first deferred task", "ra-c1-a", "w-c1-a");
	deferOnMain("second deferred task", "ra-c1-b", "w-c1-b");

	queue.workersDone(["w-c1-b"]);
	const res = await dotzSend({ target: "web", text: "Worker B finished cleanly." });
	expect(res).toMatchObject({ delivered: true });
	await settle();

	const rows = outboxRows().slice(before).filter(e => e.kind === "out" && e.source === "orchestrator");
	expect(rows.map(r => r.reply_to)).toEqual(["ra-c1-b"]);
	expect(queue.isAnswered("ra-c1-b")).toBe(true);
	expect(queue.deferredOpen().filter(d => d.replyTo?.startsWith("ra-c1-")).map(d => d.replyTo)).toEqual(["ra-c1-a"]);

	const u = mkUnit();
	u.start("answered turn with side job", { target: "web", replyTo: "u-side", owner: true });
	u.q.workersSpawned([{ id: "w-side" }]);
	u.q.onAnswer("Answered right away, side job still running.");
	u.s.working = false;
	u.q.settleTurn();
	await Promise.resolve();

	u.start("deferred real work", { target: "web", replyTo: "u-real", owner: true });
	u.q.workersSpawned([{ id: "w-real" }]);
	u.q.onAnswer("[later]");
	u.s.working = false;
	u.q.settleTurn();

	u.q.workersDone(["w-side", "w-real"]);
	expect(u.q.resultFor("chat")).toBe("u-real");
	expect(u.q.sent("chat", "Real work result.")).toBe("u-real");
	expect(u.q.deferredOpen()).toEqual([]);
});

test("case 2: woken dotz_send never hijacks explicit reply_to onto another open worker; already-answered reply_to is refused and omitted reply_to still resolves to woken worker", async () => {
	const before = outboxRows().length;
	queue.markAnswered("ra-old-answered");
	deferOnMain("open worker request", "ra-c2-open", "w-c2-open");

	queue.workersDone(["w-c2-open"]);
	const refused = await dotzSend({ target: "web", text: "Late extra remark for the old message.", reply_to: "ra-old-answered" });
	expect(refused.delivered).toBe(false);
	expect(String(refused.reason)).toContain("already answered");
	expect(queue.isAnswered("ra-c2-open")).toBe(false);
	expect(queue.deferredOpen().some(d => d.replyTo === "ra-c2-open")).toBe(true);

	const explicit = await dotzSend({ target: "web", text: "Direct answer to an untracked explicit message.", reply_to: "ra-c2-explicit" });
	expect(explicit).toMatchObject({ delivered: true });
	await settle();
	expect(outboxRows().slice(before).filter(e => e.kind === "out" && e.source === "orchestrator").map(r => r.reply_to)).toEqual(["ra-c2-explicit"]);
	expect(queue.isAnswered("ra-c2-open")).toBe(false);
	expect(queue.deferredOpen().some(d => d.replyTo === "ra-c2-open")).toBe(true);

	const beforeOmitted = outboxRows().length;
	const woken = await dotzSend({ target: "web", text: "Completed the open worker request." });
	expect(woken).toMatchObject({ delivered: true });
	await settle();
	expect(outboxRows().slice(beforeOmitted).filter(e => e.kind === "out" && e.source === "orchestrator").map(r => r.reply_to)).toEqual(["ra-c2-open"]);
	expect(queue.isAnswered("ra-c2-open")).toBe(true);
	expect(queue.deferredOpen().some(d => d.replyTo === "ra-c2-open")).toBe(false);
});

test("case 2b: woken onOrphanAnswer for an already-answered side-job worker does not re-attach to the old message", async () => {
	const u = mkUnit();
	u.start("answered turn with side job", { target: "web", replyTo: "u-old-side", owner: true });
	u.q.workersSpawned([{ id: "w-side-orphan" }]);
	u.q.onAnswer("Answered now, side job continues.");
	u.s.working = false;
	u.q.settleTurn();
	await Promise.resolve();

	u.q.workersDone(["w-side-orphan"]);
	u.q.onAnswer("Side job finished later.");
	await Promise.resolve();
	expect(u.s.posts).toEqual([
		{ target: "web", text: "Answered now, side job continues.", replyTo: "u-old-side" },
		{ target: "web", text: "Side job finished later.", replyTo: undefined },
	]);
});

test("case 3: two open requests in a woken run with explicit valid reply_to each land on their exact IDs; omitted reply_to for steered message does not fall back to old root", async () => {
	const before = outboxRows().length;
	deferOnMain("task one", "ra-c3-1", "w-c3-1");
	deferOnMain("task two", "ra-c3-2", "w-c3-2");

	queue.workersDone(["w-c3-1", "w-c3-2"]);
	expect(await dotzSend({ target: "web", text: "Answer for task two first.", reply_to: "ra-c3-2" })).toMatchObject({ delivered: true });
	expect(await dotzSend({ target: "web", text: "Answer for task one second.", reply_to: "ra-c3-1" })).toMatchObject({ delivered: true });
	await settle();

	const rows = outboxRows().slice(before).filter(e => e.kind === "out" && e.source === "orchestrator");
	expect(rows.map(r => [r.reply_to, r.text])).toEqual([
		["ra-c3-2", "Answer for task two first."],
		["ra-c3-1", "Answer for task one second."],
	]);
	expect(queue.deferredOpen().filter(d => d.replyTo === "ra-c3-1" || d.replyTo === "ra-c3-2")).toEqual([]);

	const beforeSteer = outboxRows().length;
	emit("inbox", { ts: new Date(Date.now() - 20 * 60_000).toISOString(), kind: "message", source: "web", channel: "web", author: "owner", text: "long root request", mid: "ra-root-old" });
	startOnMain("long root request", "ra-root-old");
	lastOwner.set("web", "ra-steered-new");
	steerOnMain("quick follow-up question", "ra-steered-new");

	expect(await dotzSend({ target: "web", text: "Direct answer for the quick follow-up." })).toMatchObject({ delivered: true });
	await settle();
	const steerRows = outboxRows().slice(beforeSteer).filter(e => e.kind === "out" && e.source === "orchestrator");
	expect(steerRows.map(r => r.reply_to)).toEqual(["ra-steered-new"]);
	expect(queue.isAnswered("ra-steered-new")).toBe(true);
	expect(queue.isAnswered("ra-root-old")).toBe(false);
});

test("case 4: owner quoted reply (msg=B quoting msg=A) rebinds mistaken reply_to=A to B in steered turns, woken turns, and web intake", async () => {
	const before = outboxRows().length;
	queue.markAnswered("ra-q-orig1");
	queue.markAnswered("ra-q-orig2");

	startOnMain("ongoing background turn", "ra-q-root");
	steerOnMain("answer this one please", "ra-q-reply1", ["ra-q-orig1"]);
	steerOnMain("answer that one too", "ra-q-reply2", ["ra-q-orig2"]);

	expect(await dotzSend({ target: "web", text: "Answer to first quoted reply.", reply_to: "ra-q-orig1" })).toMatchObject({ delivered: true });
	expect(await dotzSend({ target: "web", text: "Answer to second quoted reply.", reply_to: "ra-q-orig2" })).toMatchObject({ delivered: true });
	await settle();

	const steeredOut = outboxRows().slice(before).filter(e => e.kind === "out" && e.source === "orchestrator");
	expect(steeredOut.map(r => r.reply_to)).toEqual(["ra-q-reply1", "ra-q-reply2"]);
	expect(queue.isAnswered("ra-q-reply1")).toBe(true);
	expect(queue.isAnswered("ra-q-reply2")).toBe(true);

	queue.cancel();
	main.orch.status = "idle";
	queue.settleTurn();

	const beforeWoken = outboxRows().length;
	deferOnMain("follow-up quoting old message", "ra-q-woken-b", "w-q-b", ["ra-q-orig-open"]);
	queue.workersDone(["w-q-b"]);
	expect(await dotzSend({ target: "web", text: "Woken answer for quoted reply.", reply_to: "ra-q-orig-open" })).toMatchObject({ delivered: true });
	await settle();

	const wokenOut = outboxRows().slice(beforeWoken).filter(e => e.kind === "out" && e.source === "orchestrator");
	expect(wokenOut.map(r => r.reply_to)).toEqual(["ra-q-woken-b"]);
	expect(queue.isAnswered("ra-q-woken-b")).toBe(true);

	queue.cancel();
	main.orch.status = "idle";
	queue.settleTurn();

	await sendWeb({ channel: "web", text: "quoted via web intake", mode: "default", login: "owner", reply: { id: "ra-web-orig", author: "owner", content: "earlier question" } });
	expect(bursts.has("web")).toBe(true);
	flush("web");
	const delivered = queue.queued().at(-1);
	expect(delivered?.replyTo).toBeTruthy();
	expect(delivered?.replyTo).not.toBe("ra-web-orig");
	expect((delivered as { quoted?: string[] } | undefined)?.quoted).toEqual(["ra-web-orig"]);
});

test("case 2c: lateRequest never re-attaches a reply_to-less dotz_send to an already-answered running turn root", async () => {
	const before = outboxRows().length;
	emit("inbox", { ts: new Date(Date.now() - 20 * 60_000).toISOString(), kind: "message", source: "web", channel: "web", author: "owner", text: "old root", mid: "ra-late-answered" });
	startOnMain("old root", "ra-late-answered");
	queue.markAnswered("ra-late-answered");
	lastOwner.set("web", "ra-newer-owner");
	steerOnMain("another message not yet seen", "ra-unseen");
	const unseen = queue.queued().find(q => q.replyTo === "ra-unseen");
	if (unseen) unseen.seen = false;

	expect(await dotzSend({ target: "web", text: "Standalone follow-up news without reply_to." })).toMatchObject({ delivered: true });
	await settle();
	const rows = outboxRows().slice(before).filter(e => e.kind === "out" && e.source === "orchestrator");
	expect(rows.map(r => r.reply_to)).toEqual([null]);
});

test("case 5: answeredSince and restart replay ignore out events with a different explicit reply_to while still honoring matching or reply_to-less answers", () => {
	const conv = `web:ra-c5-${Date.now()}`;
	const t0 = Date.now() - 10_000;
	const t1 = t0 + 1000;
	const t2 = t0 + 2000;
	emit("outbox", { ts: new Date(t2).toISOString(), kind: "out", source: "orchestrator", target: conv, text: "Answer to earlier message", reply_to: "ra-c5-early" });

	expect(answeredSince(conv, t1, "ra-c5-newer")).toBe(false);
	expect(answeredSince(conv, t1)).toBe(false);
	expect(answeredSince(conv, t0, "ra-c5-early")).toBe(true);

	const first = mkUnit({ answeredSince });
	expect(
		first.q.replay(
			[
				{ text: "earlier request", at: t0, target: conv, replyTo: "ra-c5-early" },
				{ text: "newer unanswered request", at: t1, target: conv, replyTo: "ra-c5-newer" },
			],
			t => t,
		),
	).toBe(1);
	expect(first.s.delivered).toEqual(["newer unanswered request"]);

	emit("outbox", { ts: new Date(t2 + 1000).toISOString(), kind: "out", source: "orchestrator", target: conv, text: "Combined answer without reply_to", reply_to: null });
	expect(answeredSince(conv, t1, "ra-c5-newer")).toBe(true);
	expect(answeredSince(conv, t1)).toBe(true);

	const second = mkUnit({ answeredSince });
	expect(second.q.replay([{ text: "newer unanswered request", at: t1, target: conv, replyTo: "ra-c5-newer" }], t => t)).toBe(0);
	expect(second.s.delivered).toEqual([]);
});
