import { expect, test } from "bun:test";
import { hushedAnswer, isLoud } from "./handed.ts";
import { createPrompts, type Pending, type PromptDeps, type WorkRow } from "./prompts.ts";

export const row = (id: string, status: WorkRow["status"], target: string, replyTo: string, startedAt = Date.now()): WorkRow => ({ id, status, target, replyTo, startedAt, description: "job", ...(status === "running" ? {} : { endedAt: Date.now() }) });

export function mk(extra: Partial<PromptDeps> = {}) {
	const s = { working: false, delivered: [] as string[], posts: [] as { target: string; text: string; replyTo?: string }[], saved: [] as Pending[][], work: [] as WorkRow[] };
	const q = createPrompts({
		deliver: t => s.delivered.push(t), steer: () => true, working: () => s.working,
		note: (_t, _r, t) => `[note] ${t}`, isNote: t => t.startsWith("[note]"),
		post: async (target, text, replyTo) => (s.posts.push({ target, text, replyTo }), { delivered: true }),
		clearProgress: () => {}, persist: o => s.saved.push(o), log: () => {},
		work: () => s.work, workFor: t => s.work.find(w => w.status === "running" && w.target === t),
		announce: () => {}, ...extra,
	});
	const start = (text: string, reply: { target: string; replyTo?: string }) => { q.deliver(text, reply); s.working = true; q.onPrompt(text); };
	return { q, s, start };
}

test("isLoud: ask and fail markers in every spelling, nothing else", () => {
	for (const m of ["[ask]", "[결정]", "[fail]", "[실패]", "[warn]", "[경고]", "  [WARN]"]) expect(isLoud(`${m} disk is full`)).toBe(true);
	for (const m of ["", "[done] ok", "[run] x", "disk is full", "see [warn] later"]) expect(isLoud(m)).toBe(false);
});

test("an answer to handed text is hushed unless it opens loud in any spelling", () => {
	for (const m of ["[warn] x", "[경고] x", "[실패] x", "[결정] x"]) expect(hushedAnswer({ handback: true }, m, () => false)).toBeUndefined();
	expect(hushedAnswer({ handback: true }, "plain", () => false)).toEqual({ hushed: true });
});

test("answering hears the final text of a turn's own answer and of a later stop that answers a steered note", async () => {
	const heard: [string, string | undefined][] = [];
	const { q, start } = mk({ answering: (t, r) => void heard.push([t, r]) });
	start("one", { target: "web", replyTo: "m1" });
	q.onAnswer("[done] first");
	q.deliver("two", { target: "web", replyTo: "m2", owner: true });
	q.onPrompt("[note] two");
	q.onAnswer("[done] second");
	await Promise.resolve();
	expect(heard).toEqual([["[done] first", "m1"], ["[done] second", "m2"]]);
});

test("answering hears a woken run's answer for the request its worker served, and nothing from a hushed quiet check", async () => {
	const heard: [string, string | undefined][] = [];
	const { q, s, start } = mk({ answering: (t, r) => void heard.push([t, r]), quietNote: () => {} });
	start("work", { target: "web", replyTo: "m3" });
	s.work = [row("W~a.1", "running", "web", "m3")];
	q.workersSpawned([{ id: "W~a.1" }]);
	q.onAnswer("[later]");
	s.working = false; q.settleTurn();
	s.work = [row("W~a.1", "done", "web", "m3")];
	s.working = true;
	q.workersDone(["W~a.1"]);
	q.onAnswer("[done] woken");
	await Promise.resolve();
	expect(heard).toEqual([["[done] woken", "m3"]]);
	q.deliver("check", { target: "web", quiet: true });
	s.working = false; q.settleTurn(); s.working = true; q.onPrompt("check");
	q.onAnswer("plain quiet result");
	expect(heard.length).toBe(1);
});

const OLD_LINK = { id: "W~old.1", target: "web", replyTo: "m1", at: Date.now() - 60_000, receipted: true };
const WAITING = { text: "work", at: Date.now() - 120_000, target: "web", replyTo: "m1", deferred: true };

test("in the omp process a request whose worker is not in the new process is replayed, and its dead link stops being listed", () => {
	const saves: number[] = [];
	const { q, s } = mk({ links: [{ ...OLD_LINK }], inProcess: () => true, persistLinks: l => void saves.push(l.length) });
	expect(q.replay([WAITING], t => t)).toBe(1);
	expect(s.delivered).toEqual(["work"]);
	expect(q.openRequests()).toEqual([]);
	expect(q.linkOf("W~old.1")?.delivered).toBe(true);
	expect(saves.length).toBeGreaterThan(0);
});

test("in the omp process a request whose worker still runs keeps waiting", () => {
	const { q, s } = mk({ links: [{ ...OLD_LINK }], inProcess: () => true });
	s.work = [row("W~old.1", "running", "web", "m1")];
	expect(q.replay([WAITING], t => t)).toBe(0);
	expect(q.openRequests()[0]!.workers.map(w => w.id)).toEqual(["W~old.1"]);
});

test("OmO keeps the old rule: a worker not listed is still waited on, a failed one is not", () => {
	const kept = mk({ links: [{ ...OLD_LINK }] });
	expect(kept.q.replay([WAITING], t => t)).toBe(0);
	const failed = mk({ links: [{ ...OLD_LINK }] });
	failed.s.work = [row("W~old.1", "failed", "web", "m1")];
	expect(failed.q.replay([WAITING], t => t)).toBe(1);
	expect(failed.q.linkOf("W~old.1")?.delivered).toBeUndefined();
});

test("parallel worker [later] is logged as normal wait while another worker runs, and as promptless [later] when none runs", () => {
	const logs: string[] = [];
	const { q, s, start } = mk({ log: m => void logs.push(m) });
	start("scheduled check", { target: "ch:1" });
	s.work = [row("W~p.1", "running", "ch:1", ""), row("W~p.2", "running", "ch:1", "")];
	q.workersSpawned([{ id: "W~p.1" }, { id: "W~p.2" }]);
	q.onAnswer("[later]");
	s.working = false; q.settleTurn();

	s.work = [row("W~p.1", "done", "ch:1", ""), row("W~p.2", "running", "ch:1", "")];
	s.working = true;
	q.workersDone(["W~p.1"]);
	q.onAnswer("[later]");
	expect(logs.some(l => l.includes("a run without a prompt said [later]"))).toBe(false);
	expect(q.deferredOpen()).toHaveLength(1);

	s.work = [row("W~p.1", "done", "ch:1", ""), row("W~p.2", "done", "ch:1", "")];
	q.onAnswer("[later]");
	expect(logs.filter(l => l.includes("a run without a prompt said [later]"))).toHaveLength(1);

	const idleLogs: string[] = [];
	const idle = mk({ log: m => void idleLogs.push(m) });
	idle.q.onAnswer("[later]");
	expect(idleLogs.filter(l => l.includes("a run without a prompt said [later]"))).toHaveLength(1);
});

test("a worker answer matched to an id-less schedule request does not log sent to no message, while a real orphan answer still does", async () => {
	const logs: string[] = [];
	const { q, s, start } = mk({ log: m => void logs.push(m) });
	start("daily schedule", { target: "ch:1" });
	s.work = [row("W~s.1", "running", "ch:1", "")];
	q.workersSpawned([{ id: "W~s.1" }]);
	q.onAnswer("[later]");
	s.working = false; q.settleTurn();

	s.work = [row("W~s.1", "done", "ch:1", "")];
	s.working = true;
	q.workersDone(["W~s.1"]);
	q.onAnswer("[done] daily report finished");
	await Promise.resolve();
	expect(s.posts).toEqual([{ target: "ch:1", text: "[done] daily report finished", replyTo: undefined }]);
	expect(logs.some(l => l.includes("an answer had no prompt; sent to no message"))).toBe(false);

	s.working = false; q.settleTurn();
	q.onAnswer("stray unsolicited reply");
	await Promise.resolve();
	expect(logs.some(l => l.includes("an answer had no prompt; sent to no message"))).toBe(true);

	const linkedLogs: string[] = [];
	const linked = mk({ log: m => void linkedLogs.push(m) });
	linked.start("async request", { target: "web", replyTo: "m-async" });
	linked.s.work = [row("W~a.1", "running", "web", "m-async")];
	linked.q.workersSpawned([{ id: "W~a.1" }]);
	linked.q.onAnswer("[later]");
	linked.s.working = false; linked.q.settleTurn();

	linked.s.work = [row("W~a.1", "done", "web", "m-async")];
	linked.s.working = true;
	linked.q.workersDone(["W~a.1"]);
	linked.q.onAnswer("[done] async work finished");
	await Promise.resolve();
	expect(linked.s.posts).toEqual([{ target: "web", text: "[done] async work finished", replyTo: "m-async" }]);
	expect(linkedLogs.some(l => l.includes("an answer had no prompt; sent to"))).toBe(false);
	expect(linkedLogs.some(l => l.includes("worker W~a.1 answered its request m-async in web"))).toBe(true);
});

test("multi-request turn: explicit reply_to for the running request is sent in order when steered messages exist and never re-posted on [later]", async () => {
	const notes: { target: string; text: string }[] = [];
	const { q, s, start } = mk({ interim: (target, text) => void notes.push({ target, text }) });
	const dotzSend = (text: string, replyTo?: string) => (q.holdEarly("web", text, replyTo) ? "held" : (q.sent("web", text, replyTo), "sent"));

	start("first question", { target: "web", replyTo: "m1" });
	s.work = [row("W~m.1", "running", "web", "old-job")];
	q.deliver("steered batch one", { target: "web", replyTo: "m2", refs: ["m2a", "m2"], owner: true });
	q.onPrompt("[note] steered batch one");

	expect(dotzSend("full answer for m1", "m1")).toBe("sent");
	expect(q.isAnswered("m1")).toBe(true);

	q.deliver("steered batch two", { target: "web", replyTo: "m3", owner: true });
	q.onPrompt("[note] steered batch two");

	expect(dotzSend("full answer for m2", "m2")).toBe("sent");
	expect(dotzSend("full answer for m3", "m3")).toBe("sent");
	q.onAnswer("[later]");
	s.working = false; q.settleTurn();
	await Promise.resolve();

	expect(notes).toEqual([]);
	expect(s.posts).toEqual([]);
	expect(q.openRequests()).toEqual([]);
});

test("multi-request turn: a continued stop answers an unanswered steered message and skips near-identical repeats of dotz_send", async () => {
	const { q, s, start } = mk();
	const dotzSend = (text: string, replyTo?: string) => (q.holdEarly("web", text, replyTo) ? "held" : (q.sent("web", text, replyTo), "sent"));

	start("first question", { target: "web", replyTo: "m1" });
	q.deliver("steered follow-up", { target: "web", replyTo: "m2", owner: true });
	q.onPrompt("[note] steered follow-up");

	const first = "Here is the complete diagnosis for the first request with all details.";
	expect(dotzSend(first, "m1")).toBe("sent");
	q.onAnswer(`${first} (extra)`);
	q.onAnswer("Separate answer for the steered follow-up.");
	await Promise.resolve();

	expect(s.posts).toEqual([{ target: "web", text: "Separate answer for the steered follow-up.", replyTo: "m2" }]);
	expect(q.repeated("chat", first)).toBe(true);
});
