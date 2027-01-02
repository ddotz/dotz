import { expect, test } from "bun:test";
import { createOrchEvents } from "./orch-events.ts";
import { createOrchState } from "./orch-state.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import { FakeAgent } from "./test-helpers.ts";

function makeOrchHarness(onLimit?: () => void) {
	const s = createOrchState();
	const calls = {
		save: 0,
		onText: [] as string[],
		onAnswer: [] as string[],
		onPrompt: [] as string[],
		onTurnEnd: 0,
		onTurnEndFailed: [] as boolean[],
		stuckEvent: 0,
		onUsage: 0,
		limit: 0,
	};
	s.onPrompt = text => {
		calls.onPrompt.push(text);
	};
	s.onText = text => calls.onText.push(text);
	s.onAnswer = text => calls.onAnswer.push(text);
	s.onTurnEnd = failed => {
		calls.onTurnEnd++;
		calls.onTurnEndFailed.push(failed);
	};
	const readEvents = createOrchEvents({
		opts: { key: "main", stateFile: "/tmp/orch-fence.json", source: "orchestrator", keepalive: false },
		who: "orchestrator",
		s,
		saved: () => ({}),
		save: () => {
			calls.save++;
		},
		compactAt: () => 999_999,
		compaction: {
			active: () => false,
			onUsage: () => {
				calls.onUsage++;
			},
			limit: () => {
				calls.limit++;
				onLimit?.();
			},
			onEnd: () => {},
			port: { send: () => {}, log: () => {} },
		} as unknown as Parameters<typeof createOrchEvents>[0]["compaction"],
		stuck: {
			event: () => {
				calls.stuckEvent++;
			},
			begin: () => {},
			ended: () => false,
		} as unknown as Parameters<typeof createOrchEvents>[0]["stuck"],
		promptSync: { onTurnStart: () => {}, onTurnEnd: () => {}, sessionFields: () => ({}) } as unknown as Parameters<typeof createOrchEvents>[0]["promptSync"],
		recovery: {
			clearTransientTimer: () => {},
			settleChain: () => false,
			getPauseAlerted: () => false,
			setPauseAlerted: () => {},
			isResumeNote: () => false,
			getReturning: () => undefined,
			clearReturning: () => {},
			hasResumeTimer: () => false,
			clearResume: () => {},
			resetErrorState: () => {},
			limitModel: () => "",
			errorStreak: { fail: () => "go", stopped: false },
			getStreakAlerted: () => false,
			setStreakAlerted: () => {},
			handleError: () => {},
			lp: {},
		} as unknown as Parameters<typeof createOrchEvents>[0]["recovery"],
		settleRevert: () => {},
		switchInPlace: () => false,
		releaseHeld: () => {},
		armWatchdog: () => {},
		restartWhenFree: () => false,
		markError: () => {},
		clearError: () => {},
	});
	return { s, calls, readEvents };
}

test("readEvents breaks immediately and ignores late events once s.proc is replaced", async () => {
	const { s, calls, readEvents } = makeOrchHarness();
	const oldProc = new FakeAgent();
	const newProc = new FakeAgent();
	s.proc = oldProc;
	let oldLoopDone = false;
	const oldLoop = readEvents(oldProc).then(() => {
		oldLoopDone = true;
	});

	await oldProc.push({ type: "session", ref: "/tmp/old.jsonl" });
	expect(s.orch.sessionFile).toBe("/tmp/old.jsonl");

	s.proc = newProc;
	let newLoopDone = false;
	const newLoop = readEvents(newProc).then(() => {
		newLoopDone = true;
	});
	await newProc.push({ type: "session", ref: "/tmp/new.jsonl" }, { type: "turn_start" }, { type: "assistant", text: "new reply", stop: "stop" }, { type: "turn_end" });
	const beforeSave = calls.save;
	const beforeStuck = calls.stuckEvent;
	const beforeUsage = calls.onUsage;
	const beforeTurnEnd = calls.onTurnEnd;

	await oldProc.push(
		{ type: "turn_start" },
		{ type: "usage", tokens: 777_777, window: 1_000_000 },
		{ type: "session", ref: "/tmp/stale-overwrite.jsonl" },
		{ type: "assistant", text: "stale ghost reply", stop: "stop" },
		{ type: "turn_end" },
	);
	await flush();

	expect(oldLoopDone).toBe(true);
	await oldLoop;
	expect(s.orch.status).toBe("idle");
	expect(s.orch.sessionFile).toBe("/tmp/new.jsonl");
	expect(s.orch.lastText).toBe("new reply");
	expect(s.orch.ctx.tokens).not.toBe(777_777);
	expect(calls.onText).toEqual(["new reply"]);
	expect(calls.onAnswer).toEqual(["new reply"]);
	expect(calls.save).toBe(beforeSave);
	expect(calls.stuckEvent).toBe(beforeStuck);
	expect(calls.onUsage).toBe(beforeUsage);
	expect(calls.onTurnEnd).toBe(beforeTurnEnd);

	s.proc = undefined;
	await newProc.push({ type: "turn_start" });
	await flush();
	expect(newLoopDone).toBe(true);
	await newLoop;
	expect(s.orch.status).toBe("idle");
});

test("turn_end after a bootstrap turn skips s.onTurnEnd so waiting owner requests are not falsely settled", async () => {
	const { s, calls, readEvents } = makeOrchHarness();
	let idles = 0;
	s.onIdle = () => {
		idles++;
	};
	const proc = new FakeAgent();
	s.proc = proc;
	const loop = readEvents(proc);
	s.bootstrapPrefix = "BOOT_RECALL";
	await proc.push(
		{ type: "turn_start" },
		{ type: "user", text: "BOOT_RECALL session handover" },
		{ type: "assistant", text: "ok", stop: "stop" },
		{ type: "turn_end" },
	);
	await flush();
	expect(s.inBootstrap).toBe(false);
	expect(calls.onAnswer).toEqual([]);
	expect(calls.onTurnEnd).toBe(0);
	await advance(1);
	expect(idles).toBe(1);
	s.proc = undefined;
	await proc.push({ type: "turn_start" });
	await loop;
});

test("readEvents breaks and ignores teardown events while restarting, rotating, or stopping", async () => {
	for (const flag of ["restarting", "rotating", "stopping"] as const) {
		const { s, calls, readEvents } = makeOrchHarness();
		const proc = new FakeAgent();
		s.proc = proc;
		s.unstarted.push({ text: "queued owner prompt", header: true });
		let loopDone = false;
		const loop = readEvents(proc).then(() => {
			loopDone = true;
		});
		s[flag] = true;
		await proc.push(
			{ type: "turn_start" },
			{ type: "user", text: "queued owner prompt" },
			{ type: "assistant", text: "", stop: "aborted" },
			{ type: "turn_end" },
		);
		await flush();
		expect(loopDone).toBe(true);
		await loop;
		expect(s.unstarted).toEqual([{ text: "queued owner prompt", header: true }]);
		expect(calls.onPrompt).toEqual([]);
		expect(calls.onTurnEnd).toBe(0);
		expect(calls.limit).toBe(0);
	}
});

test("unexpected assistant stop aborted marks turnFailed true so settleTurn keeps the prompt for retry", async () => {
	const { s, calls, readEvents } = makeOrchHarness();
	const proc = new FakeAgent();
	s.proc = proc;
	const loop = readEvents(proc);
	await proc.push(
		{ type: "turn_start" },
		{ type: "user", text: "real request" },
		{ type: "assistant", text: "", stop: "aborted" },
		{ type: "turn_end" },
	);
	await flush();
	expect(s.turnFailed).toBe(true);
	expect(calls.onTurnEnd).toBe(1);
	expect(calls.onTurnEndFailed).toEqual([true]);
	s.proc = undefined;
	await proc.push({ type: "turn_start" });
	await loop;
});

test("turn_end that starts rotation invokes s.onIdle synchronously so steered prompts are held for the new process", async () => {
	const order: string[] = [];
	const { s, readEvents } = makeOrchHarness(() => {
		order.push("rotate");
		s.rotating = true;
	});
	s.rotateWhenIdle = true;
	const proc = new FakeAgent();
	s.proc = proc;
	s.onTurnEnd = () => order.push("onTurnEnd");
	s.onIdle = () => order.push("onIdle");
	const loop = readEvents(proc);
	await proc.push({ type: "turn_start" }, { type: "turn_end" });
	expect(order).toEqual(["rotate", "onTurnEnd", "onIdle"]);
	await proc.push({ type: "turn_start" });
	await loop;
});
