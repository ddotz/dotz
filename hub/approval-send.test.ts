import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { createApprovalSender, outcomeOf, refOfQuestion, runCli, sendActionOf, sendArgv, type SendJob, type SendResult } from "./approval-send.ts";
import { flush } from "./runtime/test-clock.ts";
import { reasonOf, SLOW_RETRY } from "./reply-reasons.ts";
import { sendOf } from "./reply-actions.ts";

const said = (o: object) => `DOTZ_SEND ${JSON.stringify(o)}`;

// A run whose sends finish only when the test says so, so the order and the overlap are what is asserted, not timing.
function gatedRun() {
	const started: string[] = [];
	const gates = new Map<string, (r: { code: number; out: string }) => void>();
	const waiters: Array<() => void> = [];
	return {
		started,
		run: (argv: string[]) =>
			new Promise<{ code: number; out: string }>(resolve => {
				const ref = argv[3]!;
				started.push(ref);
				gates.set(ref, resolve);
				for (const w of waiters.splice(0)) w();
			}),
		finish: (ref: string, code = 0, out = `보냈어요 (${ref})`) => gates.get(ref)!({ code, out }),
		// Resolves once `n` sends have started.
		startedCount: (n: number) =>
			new Promise<void>(resolve => {
				const check = () => (started.length >= n ? resolve() : waiters.push(check));
				check();
			}),
	};
}

const PLACES: Record<string, { kind: "comment" | "mail"; lane: string }> = {
	D1: { kind: "comment", lane: "comment:site-a" },
	D2: { kind: "comment", lane: "comment:site-a" },
	D3: { kind: "comment", lane: "comment:site-a" },
	RAAAAAA: { kind: "mail", lane: "mail:zele" },
};

describe("approval sender", () => {
	test("the sender asks the store about the action too: a posted reply with a mail left can send the mail and nothing else", () => {
		const s = createApprovalSender({ kind: (ref, action) => (ref === "D9" && action === "send-mail" ? PLACES.D1 : undefined), run: async () => ({ code: 0, out: "" }), report: () => undefined, log: () => undefined });
		expect(s.can("D9", "send")).toBe(false);
		expect(s.can("D9", "send-mail")).toBe(true);
		expect(s.enqueue({ ref: "D9", conv: "ch:1", action: "send", title: "x (D9)" })).toBe(false);
	});

	test("one place sends in the order approved, another place runs beside it, and a failure stops nothing", async () => {
		const g = gatedRun();
		const reports: SendResult[] = [];
		const s = createApprovalSender({ kind: ref => PLACES[ref], run: g.run, report: r => void reports.push(r), log: () => undefined });
		for (const ref of ["D1", "D2", "RAAAAAA", "D3"]) expect(s.enqueue({ ref, conv: "ch:1", action: "send", title: `이 답글 올릴까요? (${ref})` })).toBe(true);
		await g.startedCount(2);
		// The comment site runs D1 alone; the mail account does not wait for it.
		expect(g.started).toEqual(["D1", "RAAAAAA"]);
		g.finish("D1", 1, `Error: invalid_grant\n    at refresh (x.js:1:1)\n${said({ sent: "no", code: "login_expired" })}`);
		await g.startedCount(3);
		expect(g.started).toEqual(["D1", "RAAAAAA", "D2"]);
		g.finish("RAAAAAA");
		g.finish("D2");
		await g.startedCount(4);
		g.finish("D3");
		await s.idle();
		const last = new Map(reports.map(r => [r.ref, r]));
		expect(Object.fromEntries([...last.values()].map(r => [r.ref, r.state]))).toEqual({ D1: "failed", RAAAAAA: "sent", D2: "sent", D3: "sent" });
		// The owner reads the reason's plain text, never the tool's stack line.
		expect(last.get("D1")!.text).toBe(reasonOf("login_expired").text);
		expect(last.get("D1")!.reason?.code).toBe("login_expired");
	});

	test("a second approval of the same draft sends nothing; an unknown ref is left to the bot; a failed one may be approved again", async () => {
		const g = gatedRun();
		const s = createApprovalSender({ kind: ref => PLACES[ref], run: g.run, report: () => undefined, log: () => undefined });
		expect(s.enqueue({ ref: "D1", conv: "c", action: "send", title: "q (D1)" })).toBe(true);
		expect(s.enqueue({ ref: "D1", conv: "c", action: "send", title: "q (D1)" })).toBe(true);
		expect(s.enqueue({ ref: "indi:57236452", conv: "c", action: "send", title: "q" })).toBe(false);
		// 답글만 / 메일만 belong to a comment card: a mail draft has only the whole send.
		expect(s.can("RAAAAAA", "send-main")).toBe(false);
		await g.startedCount(1);
		g.finish("D1", 1, said({ sent: "no", code: "rejected", vars: { said: "닫힌 글이에요" } }));
		await s.idle();
		expect(g.started).toEqual(["D1"]);
		expect(s.enqueue({ ref: "D1", conv: "c", action: "send", title: "q (D1)" })).toBe(true);
		await g.startedCount(2);
		g.finish("D1");
		await s.idle();
		expect(s.results("c").map(r => r.state)).toEqual(["sent"]);
	});

	test("more sends waiting than the results it keeps: a second approval of a waiting one still sends nothing", async () => {
		const g = gatedRun();
		const s = createApprovalSender({ kind: () => PLACES.D1, run: g.run, report: () => undefined, log: () => undefined });
		const job = (ref: string) => ({ ref, conv: "c", action: "send" as const, title: `q (${ref})` });
		for (let i = 0; i < 250; i++) s.enqueue(job(`Q${i}`));
		s.enqueue(job("Q1"));
		s.enqueue(job("END"));
		for (let i = 0; g.started[i - 1] !== "END"; i++) {
			await g.startedCount(i + 1);
			g.finish(g.started[i]!);
		}
		expect(g.started.filter(r => r === "Q1")).toHaveLength(1);
		expect(g.started).toHaveLength(251);
	});

	test("code's repair runs only on the approved version; subject_re recomputes the hash and auto-retries, another repair that unexpectedly changes it refuses `changed`, and one that keeps it sends", async () => {
		const world = (o: { code: "subject_re" | "login_expired"; rewrites: boolean; changed?: true }) => {
			const changed = o.changed === true;
			let subject = "안녕";
			const runs: string[] = [], repaired: string[] = [], revoked: string[] = [], timers: (() => void)[] = [];
			let done: (r: SendResult) => void = () => undefined;
			const ended = new Promise<SendResult>(resolve => (done = resolve));
			const s = createApprovalSender({
				kind: () => PLACES.RAAAAAA,
				fingerprint: async () => subject,
				run: async () => (runs.push(subject), runs.length === 1 ? { code: 1, out: said({ sent: "no", code: o.code }) } : { code: 0, out: "" }),
				repair: async () => (repaired.push(subject), o.rewrites && (subject = `Re: ${subject}`), "fixed"),
				revoke: (_j, why) => void revoked.push(why),
				after: (_ms, fn) => void timers.push(fn),
				report: r => void (runs.length && r.state !== "queued" && r.state !== "sending" && !(r.state === "failed" && r.safeToAuto) && done(r)),
				log: () => undefined,
			});
			s.enqueue({ ref: "RAAAAAA", conv: "c", action: "send", title: "q (RAAAAAA)", hash: "안녕", by: "owner" });
			const retry = async () => {
				await s.idle();
				if (changed) subject = "다른 제목";
				for (const fn of timers.splice(0)) fn();
				return ended;
			};
			return { runs, repaired, revoked, retry };
		};
		const relogin = world({ code: "login_expired", rewrites: false });
		expect(await relogin.retry()).toMatchObject({ state: "sent" });
		expect([relogin.runs, relogin.revoked]).toEqual([["안녕", "안녕"], []]);
		const re = world({ code: "subject_re", rewrites: true });
		expect(await re.retry()).toMatchObject({ state: "sent" });
		expect([re.repaired, re.runs, re.revoked]).toEqual([["안녕"], ["안녕", "Re: 안녕"], []]);
		const unexpected = world({ code: "login_expired", rewrites: true });
		expect(await unexpected.retry()).toMatchObject({ state: "failed", reason: { code: "changed" } });
		expect([unexpected.repaired, unexpected.runs, unexpected.revoked]).toEqual([["안녕"], ["안녕"], ["changed"]]);
		const moved = world({ code: "subject_re", rewrites: true, changed: true });
		expect(await moved.retry()).toMatchObject({ state: "failed", reason: { code: "changed" } });
		expect([moved.repaired, moved.runs, moved.revoked]).toEqual([[], ["안녕"], ["changed"]]);
	});

	test("the gate's `changed` refusal takes the owner's pick back (no CLI can send on it later), and sends nothing", async () => {
		const revoked: string[] = [], runs: string[] = [];
		const s = createApprovalSender({ kind: () => PLACES.RAAAAAA, fingerprint: async () => "v2", run: async a => (runs.push(a[3]!), { code: 0, out: "" }), revoke: (j, why) => void revoked.push(`${j.ref} ${why}`), report: () => undefined, log: () => undefined });
		s.enqueue({ ref: "RAAAAAA", conv: "c", action: "send", title: "q (RAAAAAA)", hash: "v1", by: "owner" });
		await s.idle();
		expect([s.results()[0]?.state, s.results()[0]?.reason?.code, runs, revoked]).toEqual(["failed", "changed", [], ["RAAAAAA changed"]]);
	});

	test("a CLI's detail (the place's own answer) reaches the log line and the kept result, bounded (Dggtza6)", async () => {
		const logged: string[] = [];
		const out = `${said({ sent: "no", code: "rejected", part: "reply", vars: { said: "같은 글이 있어요" }, detail: `site said: duplicate text ${"y".repeat(400)}` })}
답글을 올리지 못했어요: 사이트에서 이 글을 받지 않았어요`;
		const s = createApprovalSender({ kind: ref => PLACES[ref], run: async () => ({ code: 1, out }), report: () => undefined, log: l => void logged.push(l) });
		expect(s.enqueue({ ref: "D1", conv: "comment:site-a", action: "send", title: "q (D1)" })).toBe(true);
		await s.idle();
		const r = s.results().find(x => x.ref === "D1")!;
		expect(r).toMatchObject({ state: "failed", reason: { code: "rejected" } });
		expect(r.detail!.startsWith("site said: duplicate text")).toBe(true);
		expect(r.detail!.length).toBe(300);
		expect(logged.filter(l => l.startsWith("approved send D1") && l.includes("site said: duplicate text"))).toHaveLength(1);
	});

	test("a reply that did not go up keeps its own line when a mail line follows it: the card names the place and what the site said", async () => {
		const reply = { sent: "no", code: "rejected", part: "reply", vars: { app: "사이트", said: "댓글에 이미 운영자 답글이 있어요" }, detail: '{"ok":false}' };
		const out = [said(reply), said({ sent: "no", code: "rejected", part: "mail" }), "답글을 올리지 못했어요 (메일도 보내지 않았어요): 사이트에서 이 글을 받지 않았어요"].join("\n");
		expect(outcomeOf({ code: 1, out })).toEqual({ sent: "no", code: "rejected", vars: reply.vars, detail: reply.detail });
		const logged: string[] = [];
		const s = createApprovalSender({ kind: ref => PLACES[ref], run: async () => ({ code: 1, out }), report: () => undefined, log: l => void logged.push(l) });
		s.enqueue({ ref: "D1", conv: "comment:site-a", action: "send", title: "q (D1)" });
		await s.idle();
		expect(s.results().find(x => x.ref === "D1")).toMatchObject({ state: "failed", text: "사이트에서 이 글을 받지 않았어요 (댓글에 이미 운영자 답글이 있어요)", detail: reply.detail });
		expect(logged.some(l => l.startsWith("approved send D1") && l.includes('it said: {"ok":false}'))).toBe(true);
	});

	test("a place that asked to wait (rate_limited) is left alone for the first wait: its next card starts only after it, another place is not held", async () => {
		const g = gatedRun();
		let clock = 1_000_000;
		const timers: { ms: number; fn: () => void }[] = [];
		const s = createApprovalSender({ kind: ref => PLACES[ref], run: g.run, now: () => clock, after: (ms, fn) => void timers.push({ ms, fn }), report: () => undefined, log: () => undefined });
		for (const ref of ["D1", "D2", "RAAAAAA"]) s.enqueue({ ref, conv: "ch:1", action: "send", title: `q (${ref})` });
		await g.startedCount(2);
		g.finish("D1", 1, said({ sent: "no", code: "rate_limited", part: "reply", vars: { app: "사이트" } }));
		g.finish("RAAAAAA");
		await flush();
		expect(g.started).toEqual(["D1", "RAAAAAA"]);
		expect(s.results().find(x => x.ref === "D1")).toMatchObject({ state: "failed", safeToAuto: true, text: "사이트에서 잠시 뒤에 다시 하라고 했어요" });
		expect(timers.map(t => t.ms)).toEqual([60_000]);
		clock += 60_000;
		for (const t of timers.splice(0)) t.fn();
		await g.startedCount(3);
		expect(g.started).toEqual(["D1", "RAAAAAA", "D2"]);
		g.finish("D2");
		await flush();
		expect(timers.map(t => t.ms)).toEqual([60_000]);
		clock += 60_000;
		for (const t of timers.splice(0)) t.fn();
		await g.startedCount(4);
		expect(g.started.at(-1)).toBe("D1");
		g.finish("D1");
		await s.idle();
		expect(s.results().filter(x => x.state === "sent").map(x => x.ref).sort()).toEqual(["D1", "D2", "RAAAAAA"]);
	});

	test("a long error output after the result line keeps the line: surely not sent, not 'may have gone out'", async () => {
		const script = `console.log(${JSON.stringify(said({ sent: "no", code: "offline" }))}); console.error("w".repeat(6000)); process.exit(1);`;
		const r = await runCli([process.execPath, "-e", script]);
		expect(r.out.length).toBeLessThan(4500);
		expect(outcomeOf(r)).toEqual({ sent: "no", code: "offline" });
	});

	test("every DOTZ_SEND line the CLI printed reaches outcomeOf, however long the output after them: a posted reply with a refused mail stays a partial send", async () => {
		const script = `console.log(${JSON.stringify(said({ sent: "yes", part: "reply" }))}); console.log(${JSON.stringify(said({ sent: "no", code: "attach_mismatch", part: "mail" }))}); console.error("w".repeat(6000)); process.exit(1);`;
		const r = await runCli([process.execPath, "-e", script]);
		expect(r.out.length).toBeLessThan(4500);
		expect(outcomeOf(r)).toMatchObject({ sent: "partial", rest: "no", code: "attach_mismatch" });
	});

	test("a reply that may have gone up is never `no`, whatever the mail line after it says; its own reason and detail are kept", () => {
		const out = [said({ sent: "maybe", code: "net_cut", part: "reply", detail: "the site hung up" }), said({ sent: "no", code: "offline", part: "mail" })].join("\n");
		expect(outcomeOf({ code: 1, out })).toEqual({ sent: "maybe", code: "net_cut", detail: "the site hung up" });
		const s = createApprovalSender({ kind: ref => PLACES[ref], run: async () => ({ code: 1, out }), report: () => undefined, log: () => undefined });
		s.enqueue({ ref: "D1", conv: "comment:site-a", action: "send", title: "q (D1)" });
		return s.idle().then(() => {
			expect(s.results().find(x => x.ref === "D1")).toMatchObject({ state: "unsure", reason: { code: "net_cut" }, detail: "the site hung up" });
		});
	});

	test("code's own retry waiting on its repair steps aside when the owner's 다시 보내기 took the job meanwhile: one more send, no second run on a draft already sent", async () => {
		const runs: string[] = [], timers: (() => void)[] = [];
		const repairStarted = Promise.withResolvers<void>();
		const repairGate = Promise.withResolvers<void>();
		const s = createApprovalSender({
			kind: () => PLACES.RAAAAAA,
			run: async () => (runs.push("run"), runs.length === 1 ? { code: 1, out: said({ sent: "no", code: "login_expired" }) } : { code: 0, out: "" }),
			repair: async () => (repairStarted.resolve(), await repairGate.promise, "fixed"),
			after: (_ms, fn) => void timers.push(fn),
			report: () => undefined,
			log: () => undefined,
		});
		s.enqueue({ ref: "RAAAAAA", conv: "c", action: "send", title: "q (RAAAAAA)", by: "owner" });
		await s.idle();
		expect(s.results()[0]).toMatchObject({ state: "failed", safeToAuto: true });
		for (const fn of timers.splice(0)) fn();
		await repairStarted.promise;
		s.enqueue({ ref: "RAAAAAA", conv: "c", action: "send", title: "q (RAAAAAA)", retry: true, by: "owner" });
		await s.idle();
		expect(s.results()[0]).toMatchObject({ state: "sent" });
		repairGate.resolve();
		await flush();
		await s.idle();
		expect(runs).toHaveLength(2);
		expect(s.results()[0]).toMatchObject({ state: "sent" });
	});

	test("a report that throws is logged and leaves no place stuck sending", async () => {
		const g = gatedRun();
		const logs: string[] = [];
		const s = createApprovalSender({
			kind: ref => PLACES[ref],
			run: g.run,
			report: r => {
				if (r.state === "sent") throw new Error("EACCES: permission denied");
			},
			log: l => void logs.push(l),
		});
		expect(s.enqueue({ ref: "D1", conv: "ch:1", action: "send", title: "q (D1)" })).toBe(true);
		await g.startedCount(1);
		g.finish("D1");
		await s.idle();
		expect(s.results().find(r => r.ref === "D1")?.state).toBe("sent");
		expect(logs.some(l => l.includes("EACCES"))).toBe(true);
		expect(s.enqueue({ ref: "D2", conv: "ch:1", action: "send", title: "q (D2)" })).toBe(true);
		await g.startedCount(2);
		g.finish("D2");
		await s.idle();
		expect(s.results().find(r => r.ref === "D2")?.state).toBe("sent");
	});

	test("the send commands are the ones the bot runs", () => {
		expect(sendArgv("comment", "D1", "send", "bun").slice(2)).toEqual(["send", "D1", "--no-learn"]);
		expect(sendArgv("comment", "D1", "send", "bun", true)!.slice(2)).toEqual(["send", "D1", "--retry", "--no-learn"]);
		expect(sendArgv("comment", "D1", "send-main", "bun", true)!.slice(2)).toEqual(["send", "D1", "--only", "reply", "--retry", "--no-learn"]);
		expect(sendArgv("comment", "D1", "send-main-as-is", "bun")!.slice(2)).toEqual(["send", "D1", "--only", "reply", "--as-is", "--no-learn"]);
		expect(sendArgv("comment", "D1", "send-main-as-is", "bun", true)!.slice(2)).toEqual(["send", "D1", "--only", "reply", "--as-is", "--retry", "--no-learn"]);
		expect(sendArgv("comment", "D1", "send-as-is", "bun", true)!.slice(2)).toEqual(["send", "D1", "--as-is", "--retry", "--no-learn"]);
		expect(sendArgv("comment", "D1", "send-mail", "bun").slice(2)).toEqual(["send", "D1", "--only", "mail", "--no-learn"]);
		expect(sendArgv("comment", "D1", "send-mail", "bun", true)!.slice(2)).toEqual(["send", "D1", "--only", "mail", "--retry", "--no-learn"]);
		expect(sendArgv("mail", "RAAAAAA", "send", "bun")!.slice(1)).toEqual([expect.stringMatching(/features\/reply-drafts\/bin\/draft\.ts$/), "send", "RAAAAAA", "--no-learn"]);
		expect(sendActionOf("보내기")).toBe("send");
		expect(sendActionOf("답글만 이대로 보내기")).toBe("send-main-as-is");
		expect(sendActionOf("고치기")).toBeUndefined();
		expect(sendActionOf("어떻게 보낼지 직접 입력")).toBeUndefined();
		expect(refOfQuestion("이대로 보낼까? (D2jwqz9)")).toBe("D2jwqz9");
	});

	test("a reply that went up while its mail failed is told with the mail's own reason (CM-7)", async () => {
		const out = [said({ sent: "yes", part: "reply" }), said({ sent: "maybe", code: "unknown", part: "mail", detail: "smtp refused" })].join("\n");
		expect(outcomeOf({ code: 1, out })).toMatchObject({ sent: "partial", done: 1, total: 2, rest: "maybe" });
		const reports: SendResult[] = [];
		const s = createApprovalSender({ kind: ref => PLACES[ref], run: async () => ({ code: 1, out }), report: r => void reports.push(r), log: () => undefined });
		s.enqueue({ ref: "D1", conv: "comment:site-a", action: "send", title: "q (D1)" });
		await s.idle();
		expect(reports.at(-1)?.text).toBe("답글은 올렸고 메일은 못 보냈어요: smtp refused");
		const refused = [said({ sent: "yes", part: "reply" }), said({ sent: "no", code: "attach_mismatch", part: "mail", detail: "첨부를 확인해 주세요: 본문에 쓴 파일이 안 붙었어요" })].join("\n");
		expect(outcomeOf({ code: 1, out: refused })).toMatchObject({ sent: "partial", rest: "no", code: "attach_mismatch" });
		expect(outcomeOf({ code: 0, out: [said({ sent: "yes", part: "reply" }), said({ sent: "yes", part: "mail" })].join("\n") })).toEqual({ sent: "yes" });
		expect(outcomeOf({ code: 1, out: [said({ sent: "no", code: "offline", part: "reply" }), said({ sent: "no", code: "offline", part: "mail" })].join("\n") })).toEqual({ sent: "no", code: "offline" });
	});

	test("a send command that exits 5 sent the mail and only failed its cleanup: sent plus one cleanup notice, and it is never run again", async () => {
		expect(outcomeOf({ code: 5, out: "mail went out; the cleanup failed" })).toMatchObject({ sent: "yes", cleanup: true });
		// A line that says where the mail is outranks the exit code.
		expect(outcomeOf({ code: 5, out: said({ sent: "no", code: "offline" }) })).toEqual({ sent: "no", code: "offline" });
		const reports: SendResult[] = [];
		const runs: string[][] = [];
		const s = createApprovalSender({ kind: ref => PLACES[ref], run: async argv => (runs.push(argv), { code: 5, out: "cleanup failed" }), report: r => void reports.push(r), log: () => undefined });
		expect(s.enqueue({ ref: "RAAAAAA", conv: "mail:zele", action: "send", title: "q (RAAAAAA)" })).toBe(true);
		await s.idle();
		expect(reports.at(-1)).toMatchObject({ ref: "RAAAAAA", state: "sent" });
		expect(reports.at(-1)!.text).not.toBe("");
		expect(runs).toHaveLength(1);
		expect(s.results().find(r => r.ref === "RAAAAAA")?.state).toBe("sent");
	});
});

type Answer = "ok" | "429" | "blocked" | "refused" | "maybe";
const ANSWERS: Record<Answer, { code: number; out: string }> = {
	ok: { code: 0, out: "" },
	"429": { code: 1, out: said({ sent: "no", code: "rate_limited", part: "reply", vars: { app: "사이트" } }) },
	blocked: { code: 1, out: said({ sent: "no", code: "rejected", part: "reply", vars: { app: "사이트" } }) },
	refused: { code: 1, out: said({ sent: "no", code: "rejected", part: "reply", vars: { app: "사이트", said: "메일 초안이 없어요" } }) },
	maybe: { code: 1, out: said({ sent: "maybe", code: "net_cut", part: "reply" }) },
};
const MIN = 60_000;

function site(answer: (ref: string, nth: number) => Answer, o: { fingerprint?: (ref: string) => string | Promise<string> } = {}) {
	let clock = 1_000_000;
	let timers: { at: number; fn: () => void }[] = [];
	let file: unknown[] = [];
	const runs: { ref: string; at: number; said: Answer; argv: string[] }[] = [];
	const revoked: string[] = [];
	const boot = () =>
		createApprovalSender({
			kind: ref => PLACES[ref],
			run: async argv => {
				const ref = argv[3]!;
				const a = answer(ref, runs.filter(r => r.ref === ref).length);
				runs.push({ ref, at: clock, said: a, argv });
				return ANSWERS[a];
			},
			...(o.fingerprint ? { fingerprint: async (ref: string) => o.fingerprint!(ref) } : {}),
			revoke: (j, why) => void revoked.push(`${j.ref} ${why}`),
			now: () => clock,
			after: (ms, fn) => void timers.push({ at: clock + ms, fn }),
			store: { load: () => file, save: body => void (file = JSON.parse(body) as unknown[]) },
			report: () => undefined,
			log: () => undefined,
		});
	let s = boot();
	const step = async (): Promise<boolean> => {
		await flush();
		const t = timers.sort((a, b) => a.at - b.at).shift();
		if (!t) return false;
		clock = Math.max(clock, t.at);
		t.fn();
		await flush();
		return true;
	};
	return {
		runs,
		revoked,
		now: () => clock,
		get s() {
			return s;
		},
		approve: (ref: string, extra: Partial<SendJob> = {}) => s.enqueue({ ref, conv: "c", action: "send", title: `q (${ref})`, by: "owner", ...extra }),
		of: (ref: string) => s.results().find(r => r.ref === ref),
		step,
		settle: async () => {
			for (let i = 0; i < 400 && (await step()); i++);
		},
		restart: () => {
			timers = [];
			s = boot();
			s.recover();
		},
	};
}
const waitingApproved = { state: "failed", safeToAuto: true, auto: { slow: true } };

describe("a site that blocks a reply keeps the owner's approval", () => {
	test("a 429 or a refusal with no reason is not a failed card: it and the cards behind it wait as approved, and each goes up once, a minute apart", async () => {
		for (const block of ["429", "blocked"] as const) {
			const w = site((ref, nth) => (ref === "D1" && nth === 0 ? block : "ok"));
			for (const ref of ["D1", "D2", "D3"]) w.approve(ref);
			await flush();
			expect(w.runs.map(r => r.ref)).toEqual(["D1"]);
			for (const ref of ["D1", "D2", "D3"]) {
				expect(w.of(ref)).toMatchObject(waitingApproved);
				expect(sendOf(w.of(ref))).toMatchObject({ state: "queued", slow: true, actions: [] });
			}
			await w.settle();
			expect(w.runs.map(r => r.ref)).toEqual(["D1", "D2", "D3", "D1"]);
			expect(w.runs.slice(1).map((r, i) => r.at - w.runs[i]!.at)).toEqual([MIN, MIN, MIN]);
			expect(["D1", "D2", "D3"].map(ref => w.of(ref)?.state)).toEqual(["sent", "sent", "sent"]);
		}
	});

	test("the approval holds for the text he approved only: an edit drops it, a draft changed underneath is refused, and a second 보내기 while it waits still posts once", async () => {
		const edited = site(() => "429");
		edited.approve("D1");
		edited.approve("D2");
		await flush();
		expect([edited.s.forget("D1"), edited.s.forget("D2")]).toEqual([true, true]);
		await edited.settle();
		expect(edited.runs.map(r => r.ref)).toEqual(["D1"]);
		expect(edited.s.results()).toEqual([]);

		let version = "v1";
		const changed = site((_ref, nth) => (nth === 0 ? "429" : "ok"), { fingerprint: () => version });
		changed.approve("D1", { hash: "v1" });
		await flush();
		version = "v2";
		await changed.settle();
		expect(changed.runs).toHaveLength(1);
		expect(changed.of("D1")).toMatchObject({ state: "failed", safeToAuto: false, reason: { code: "changed" } });
		expect(changed.revoked).toEqual(["D1 changed"]);

		const again = site((_ref, nth) => (nth === 0 ? "blocked" : "ok"));
		again.approve("D1");
		await flush();
		again.approve("D1", { retry: true });
		await again.settle();
		expect(again.runs.map(r => r.said)).toEqual(["blocked", "ok"]);
		expect(again.of("D1")?.state).toBe("sent");
	});

	test("a 다시 시도 pressed while the waiting copy re-reads the draft still posts once", async () => {
		let reading: ((v: string) => void) | undefined;
		const w = site((_ref, nth) => (nth === 0 ? "blocked" : "ok"), { fingerprint: () => (w.runs.length ? new Promise<string>(go => (reading = go)) : "v1") });
		w.approve("D1", { hash: "v1" });
		await w.step();
		expect([w.runs.length, typeof reading]).toEqual([1, "function"]);
		w.approve("D1", { hash: "v1", retry: true });
		for (let i = 0; i < 5 && reading; i++) {
			const go = reading;
			reading = undefined;
			go("v1");
			await w.settle();
		}
		expect(w.runs.map(r => r.said)).toEqual(["blocked", "ok"]);
		expect(w.of("D1")?.state).toBe("sent");
	});

	test("a mail approved behind a blocked reply of the same place does not wait out the site's pause", async () => {
		const w = site((ref, nth) => (ref === "D1" && nth === 0 ? "blocked" : "ok"));
		w.approve("D1");
		await flush();
		w.approve("D2", { action: "send-mail" });
		await flush();
		expect(w.runs.map(r => [r.ref, r.at - w.runs[0]!.at])).toEqual([["D1", 0], ["D2", 0]]);
		await w.settle();
		expect(w.runs.map(r => r.ref)).toEqual(["D1", "D2", "D1"]);
		expect(w.runs[2]!.at - w.runs[0]!.at).toBe(MIN);
	});

	test("the waits grow while the site keeps blocking, and after the last one the card fails with what the site said", async () => {
		const one = site(() => "blocked");
		one.approve("D1");
		await one.settle();
		expect(one.runs.slice(1).map((r, i) => (r.at - one.runs[i]!.at) / MIN)).toEqual([1, 5, 15, 30, 60]);
		expect(one.of("D1")).toMatchObject({ state: "failed", safeToAuto: false, reason: { code: "rejected" }, text: "사이트에서 이 글을 받지 않았어요" });
		expect(sendOf(one.of("D1"))).toMatchObject({ state: "failed", actions: ["retry", "drop"] });

		const many = site(() => "429");
		for (const ref of ["D1", "D2", "D3"]) many.approve(ref);
		await many.settle();
		expect(["D1", "D2", "D3"].map(ref => many.of(ref))).toEqual(Array(3).fill(expect.objectContaining({ state: "failed", safeToAuto: false, text: "사이트에서 잠시 뒤에 다시 하라고 했어요" })));
		expect(many.runs).toHaveLength(SLOW_RETRY.max + 3);
		expect((many.runs.at(-1)!.at - many.runs[0]!.at) / MIN).toBe(1 + 5 + 15 + 30 + 60 + 2);
	});

	test("what is not a site block stays as it was: a refusal with a reason and a mail are failed at once, a send that may have gone out is 확인 필요 and never sent again", async () => {
		const w = site(ref => (ref === "D1" ? "refused" : ref === "D2" ? "maybe" : "blocked"));
		for (const ref of ["D1", "D2", "RAAAAAA"]) w.approve(ref);
		await w.settle();
		expect(w.runs.map(r => r.ref).sort()).toEqual(["D1", "D2", "RAAAAAA"]);
		expect(w.of("D1")).toMatchObject({ state: "failed", safeToAuto: false, text: "사이트에서 이 글을 받지 않았어요 (메일 초안이 없어요)" });
		expect(w.of("D2")).toMatchObject({ state: "unsure", reason: { code: "net_cut" } });
		expect(w.of("RAAAAAA")).toMatchObject({ state: "failed", safeToAuto: false, reason: { code: "rejected" } });
		const mailOnly = site((_ref, nth) => (nth === 0 ? "blocked" : "ok"));
		mailOnly.approve("D1", { action: "send-mail" });
		await mailOnly.settle();
		expect(mailOnly.runs).toHaveLength(1);
		expect(mailOnly.of("D1")).toMatchObject({ state: "failed", safeToAuto: false });
	});

	test("a restart keeps the waiting approvals: each still goes up once, a minute apart", async () => {
		const w = site((ref, nth) => (ref === "D1" && nth === 0 ? "429" : "ok"));
		w.approve("D1");
		w.approve("D2");
		await flush();
		w.restart();
		for (const ref of ["D1", "D2"]) expect(w.of(ref)).toMatchObject(waitingApproved);
		await w.settle();
		expect(w.runs.map(r => r.said)).toEqual(["429", "ok", "ok"]);
		expect(w.runs.map(r => r.ref).sort()).toEqual(["D1", "D1", "D2"]);
		expect(w.runs[1]!.at - w.runs[0]!.at).toBeGreaterThanOrEqual(MIN);
		expect(w.runs[2]!.at - w.runs[1]!.at).toBe(MIN);
	});

	test("property: whatever the site answers and however approvals, edits, waits and restarts interleave, no reply is posted twice, none runs without a live approval, a blocked site is left alone for a minute, and nothing is left waiting for ever", async () => {
		const REFS = ["D1", "D2", "D3", "RAAAAAA"] as const;
		const ref = fc.constantFrom(...REFS);
		const act = fc.oneof(
			{ weight: 3, arbitrary: fc.record({ do: fc.constant("approve" as const), ref, retry: fc.boolean() }) },
			{ weight: 2, arbitrary: fc.record({ do: fc.constant("edit" as const), ref }) },
			{ weight: 4, arbitrary: fc.record({ do: fc.constant("wait" as const) }) },
			{ weight: 1, arbitrary: fc.record({ do: fc.constant("restart" as const) }) },
		);
		const answers = fc.array(fc.constantFrom<Answer>("ok", "429", "blocked", "refused", "maybe"), { maxLength: 24 });
		await fc.assert(
			fc.asyncProperty(fc.array(act, { maxLength: 30 }), answers, async (acts, script) => {
				const broke: string[] = [];
				const sent = new Set<string>(), unsure = new Set<string>(), closed = new Set<string>(REFS);
				let n = 0, blockedAt = -Infinity;
				const w = site(r => {
					const comment = PLACES[r]!.kind === "comment";
					if (sent.has(r)) broke.push(`${r} ran after it was sent`);
					if (unsure.has(r)) broke.push(`${r} ran while it may have gone out`);
					if (closed.has(r)) broke.push(`${r} ran with no live approval`);
					if (comment && now() - blockedAt < MIN) broke.push(`${r} ran ${now() - blockedAt}ms after the site blocked`);
					const a = script[n++] ?? "ok";
					if (a === "ok") sent.add(r);
					else if (a === "maybe") unsure.add(r);
					else if (a === "refused" || (a === "blocked" && !comment)) closed.add(r);
					else if (comment) blockedAt = now();
					return a;
				});
				const now = () => w.now();
				for (const a of acts) {
					if (a.do === "approve") {
						if (sent.has(a.ref)) continue;
						if (!unsure.has(a.ref)) closed.delete(a.ref);
						w.approve(a.ref, a.retry ? { retry: true } : {});
					} else if (a.do === "edit") {
						if (!unsure.has(a.ref) && w.s.forget(a.ref)) closed.add(a.ref);
					} else if (a.do === "wait") await w.step();
					else {
						await flush();
						w.restart();
						blockedAt = -Infinity;
					}
					await flush();
				}
				await w.settle();
				expect(broke).toEqual([]);
				for (const r of w.s.results()) expect(r.state === "sent" || r.state === "unsure" || (r.state === "failed" && r.safeToAuto !== true) ? "ended" : `${r.ref} ${r.state}`).toBe("ended");
				for (const r of REFS) if (!sent.has(r) && !unsure.has(r) && !closed.has(r)) expect(w.of(r)?.state).toBe("failed");
			}),
			{ numRuns: 150 },
		);
	});

	test("P0-2: partial comment+mail failure rewrites scheduled auto-retry action to send-mail / send-mail-as-is", async () => {
		for (const [initial, expectedRetry] of [["send", "send-mail"], ["send-as-is", "send-mail-as-is"]] as const) {
			const argvs: string[][] = [];
			const marked: Array<{ action: string; mark: string }> = [];
			const timers: Array<() => void> = [];
			let attempt = 0;
			const s = createApprovalSender({
				kind: () => ({ kind: "comment", lane: "comment:yt" }),
				run: async argv => {
					argvs.push(argv);
					attempt++;
					if (attempt === 1) return { code: 1, out: `${said({ sent: "yes", part: "reply" })}\n${said({ sent: "no", part: "mail", code: "offline", detail: "네트워크 끊김" })}` };
					return { code: 0, out: said({ sent: "yes", part: "mail" }) };
				},
				mark: (j, mark) => marked.push({ action: j.action, mark }),
				after: (_ms, fn) => timers.push(fn),
				report: () => {},
				log: () => {},
			});
			s.enqueue({ ref: "DC01", conv: "comment:yt", action: initial, title: "이 답글 올릴까요? (DC01)" });
			await s.idle();
			expect(s.results()[0]).toMatchObject({ state: "failed", safeToAuto: true });
			expect(timers).toHaveLength(1);
			timers.shift()!();
			await s.idle();
			expect(s.results()[0]).toMatchObject({ state: "sent" });
			expect(argvs[1]).toContain("--only");
			expect(argvs[1]).toContain("mail");
			if (initial === "send-as-is") expect(argvs[1]).toContain("--as-is");
			expect(marked.filter(m => m.mark === "go").map(m => m.action)).toEqual([initial, expectedRetry]);
		}
	});

	test("P1-6: file_pending auto-retry advances hash when a wanted file lands and still refuses changed on unrelated edits", async () => {
		let fp = "hash-v1";
		let wantedLanded = false;
		const timers: Array<() => void> = [];
		const goHashes: Array<string | undefined> = [];
		let calls = 0;
		const s = createApprovalSender({
			kind: () => ({ kind: "mail", lane: "mail:zele" }),
			fingerprint: () => fp,
			wantedFiles: () => ["brief.pdf"],
			hashWithWanted: (_ref, hash, wantFiles) => (wantedLanded && hash === "hash-v1" && wantFiles.includes("brief.pdf") ? "hash-v1-with-file" : undefined),
			run: async () => {
				calls++;
				if (calls === 1) return { code: 1, out: said({ sent: "no", code: "file_pending" }) };
				return { code: 0, out: said({ sent: "yes" }) };
			},
			mark: (j, mark) => { if (mark === "go") goHashes.push(j.hash); },
			after: (_ms, fn) => timers.push(fn),
			report: () => {},
			log: () => {},
		});
		s.enqueue({ ref: "RFILE1", conv: "mail:k1", action: "send", title: "보낼까요? (RFILE1)", hash: "hash-v1" });
		await s.idle();
		expect(s.results()[0]).toMatchObject({ state: "failed", safeToAuto: true });
		wantedLanded = true;
		fp = "hash-v1-with-file";
		timers.shift()!();
		await s.idle();
		expect(s.results()[0]).toMatchObject({ state: "sent" });
		expect(goHashes).toEqual(["hash-v1", "hash-v1-with-file"]);

		const timers2: Array<() => void> = [];
		let fp2 = "hash-a";
		const s2 = createApprovalSender({
			kind: () => ({ kind: "mail", lane: "mail:zele" }),
			fingerprint: () => fp2,
			wantedFiles: () => ["brief.pdf"],
			hashWithWanted: () => undefined,
			run: async () => ({ code: 1, out: said({ sent: "no", code: "file_pending" }) }),
			after: (_ms, fn) => timers2.push(fn),
			report: () => {},
			log: () => {},
		});
		s2.enqueue({ ref: "RFILE2", conv: "mail:k2", action: "send", title: "보낼까요? (RFILE2)", hash: "hash-a" });
		await s2.idle();
		fp2 = "hash-edited-body";
		timers2.shift()!();
		await s2.idle();
		expect(s2.results()[0]).toMatchObject({ state: "failed", reason: { code: "changed" }, safeToAuto: false });
	});
});
