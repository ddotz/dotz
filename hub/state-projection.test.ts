import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { broadcast, broadcastEphemeral, emitActivity, lastEventId, onBroadcast, onStateBroadcast, replayAfter, sseResponse, stateBroadcastSlices } from "./events.ts";
import { cachedLimitWaits, cachedNetworkPending, cachedOpenMonitor, cachedReadTodo, createStateProjection, readFileStamp, resetStateDiskCachesForTest, routeStateSlices, type StateDeltaEvent, type StateProjectionDeps, type StateSlice } from "./state-projection.ts";
import { ev, fakeHub, inbox, json, on, run } from "./test-web.ts";

function makeHarness(dir: string) {
	let clock = 1_700_000_000_000;
	let webBuildVal = "b1";
	let orchStatus = "idle";
	let orchLastText = "x".repeat(550);
	let unread = 0;
	let netPending = 0;
	let lanesData: Record<string, unknown>[] = [
		{ name: "alpha", status: "idle", title: "Alpha", cwd: "/tmp/a", model: "claude", startedAt: "2026-11-10T00:00:00Z" },
		{ name: "beta", status: "idle", title: "Beta", cwd: "/tmp/b", model: "claude", startedAt: "2026-11-10T00:01:00Z" },
	];
	let runsData: Record<string, unknown> = {
		main: { kind: "idle" },
		"lane:alpha": { kind: "idle" },
		"lane:beta": { kind: "idle" },
	};
	let waitlistData: unknown[] = [];
	let workData: unknown[] = [];
	let recentSeqVal = 0;
	const eventsList: unknown[] = [];
	const deltas: StateDeltaEvent[] = [];
	let subs = true;
	let sharedBuilds = 0;
	let sliceBuilds = 0;
	let broadcastFn: ((event: Record<string, unknown>, slices: readonly string[]) => void) | null = null;

	const deps: StateProjectionDeps = {
		dataDir: dir,
		staticFields: () => ({ name: "dotz", address: "http://127.0.0.1:7420", upload_max: 1024, web_build: webBuildVal }),
		sharedContext: () => {
			sharedBuilds++;
			return {};
		},
		slices: {
			discord: () => ({ connected: true }),
			channels: () => ({ work: {} }),
			orchestrator: () => {
				sliceBuilds++;
				return { status: orchStatus, activeModel: "anthropic/claude-sonnet-4", lastText: orchLastText };
			},
			terminals: () => ({}),
			lanes: () => {
				sliceBuilds++;
				return lanesData.map(l => ({ ...l }));
			},
			runs: () => {
				sliceBuilds++;
				return { ...runsData };
			},
			capacity: () => ({ active: 0, max: 4 }),
			schedules: () => [],
			auth: () => [],
			notices_unread: () => {
				sliceBuilds++;
				return unread;
			},
			networkPending: () => {
				sliceBuilds++;
				return netPending;
			},
			work: () => workData,
			convs: () => [],
			waitlist: () => waitlistData,
			desk: () => undefined,
		},
		scalarSig: () => `${orchStatus}|${unread}|${netPending}|${webBuildVal}|${lanesData.map(l => `${l.name}:${l.status}`).join(",")}|${Object.keys(runsData).length}|${waitlistData.length}|${workData.length}`,
		watchedPaths: () => [join(dir, "state.json"), join(dir, "network")],
		recentEvents: limit => (limit > 0 ? eventsList.slice(-limit) : []),
		recentSeq: () => recentSeqVal,
		broadcastDelta: d => void deltas.push(d),
		hasSubscribers: () => subs,
		now: () => clock,
		subscribeBroadcast: fn => {
			broadcastFn = fn;
			return () => { broadcastFn = null; };
		},
	};

	const proj = createStateProjection(deps);
	return {
		proj,
		deltas,
		counts: () => ({ sharedBuilds, sliceBuilds }),
		resetCounts: () => { sharedBuilds = 0; sliceBuilds = 0; },
		setClock: (ms: number) => { clock = ms; },
		setWebBuild: (b: string) => { webBuildVal = b; },
		setOrchStatus: (s: string) => { orchStatus = s; },
		setOrchLastText: (t: string) => { orchLastText = t; },
		setUnread: (n: number) => { unread = n; },
		setNetPending: (n: number) => { netPending = n; },
		setRuns: (r: Record<string, unknown>) => { runsData = r; },
		setLanes: (l: Record<string, unknown>[]) => { lanesData = l; },
		setWaitlist: (w: unknown[]) => { waitlistData = w; },
		setWork: (w: unknown[]) => { workData = w; },
		setSubs: (v: boolean) => { subs = v; },
		pushRecent: (e: unknown) => { eventsList.push(e); recentSeqVal++; },
		triggerBroadcast: (evObj: Record<string, unknown>) => {
			const s = stateBroadcastSlices(evObj);
			if (s && broadcastFn) broadcastFn(evObj, s);
		},
	};
}

describe("Track A: broadcastEphemeral & selective broadcast classification", () => {
	test("broadcastEphemeral delivers live SSE frame with 0 replay ring entries and 0 state-broadcast hooks", async () => {
		const beforeId = lastEventId();
		let normalTapHits = 0;
		let stateTapHits = 0;
		const unsubState = onStateBroadcast(() => { stateTapHits++; });
		onBroadcast(e => { if (e.kind === "text_delta" || e.kind === "state_delta") normalTapHits++; });
		try {
			const reader = sseResponse().body!.getReader();
			await reader.read();
			broadcastEphemeral({ kind: "text_delta", source: "orchestrator", target: "main", delta: "안녕" });
			broadcastEphemeral({ kind: "state_delta", ver: 2, prev: 1, patch: { notices_unread: 1 }, work_now: 1234 });
			const chunk1 = String((await reader.read()).value);
			const chunk2 = String((await reader.read()).value);
			await reader.cancel();

			expect(chunk1).toContain('"kind":"text_delta"');
			expect(chunk1).not.toContain("id: ");
			expect(chunk2).toContain('"kind":"state_delta"');
			expect(chunk2).not.toContain("id: ");
			expect(lastEventId()).toBe(beforeId);
			expect(replayAfter(beforeId)).toEqual([]);
			expect(normalTapHits).toBe(0);
			expect(stateTapHits).toBe(0);
		} finally {
			unsubState();
		}
	});

	test("stateBroadcastSlices ignores pure activity and chat frames while classifying state-mutating kinds", () => {
		for (const evObj of [
			{ kind: "activity", type: "thinking", source: "orchestrator" },
			{ kind: "activity", type: "tool_call", source: "orchestrator", tool: "bash" },
			{ kind: "activity", type: "tool_result", source: "orchestrator" },
			{ kind: "activity", type: "text", source: "orchestrator" },
			{ kind: "text_delta", delta: "hi" },
			{ kind: "text_delta_end" },
			{ kind: "message", text: "hi" },
			{ kind: "out", text: "hello" },
			{ kind: "lane_report", text: "done" },
			{ kind: "net_event", event: "settings_updated" },
		]) {
			expect(stateBroadcastSlices(evObj)).toBeNull();
		}

		expect(stateBroadcastSlices({ kind: "activity", type: "turn_start" })).toEqual(["orchestrator", "lanes", "runs", "convs"]);
		expect(stateBroadcastSlices({ kind: "activity", type: "turn_end" })).toEqual(["orchestrator", "lanes", "runs", "convs"]);
		expect(stateBroadcastSlices({ kind: "status" })).toEqual(["orchestrator", "runs"]);
		expect(stateBroadcastSlices({ kind: "lanes" })).toEqual(["lanes", "runs", "capacity", "waitlist"]);
		expect(stateBroadcastSlices({ kind: "waitlist" })).toEqual(["waitlist"]);
		expect(stateBroadcastSlices({ kind: "work" })).toEqual(["work", "runs", "convs", "waitlist"]);
		expect(stateBroadcastSlices({ kind: "notice" })).toEqual(["notices_unread", "runs"]);
		expect(stateBroadcastSlices({ kind: "net_event", event: "invite_received" })).toEqual(["networkPending"]);
	});
});

describe("Track A: versioned state projection, O(1) 304, compact state_delta, and disk stamp caches", () => {
	const dir = mkdtempSync(join(tmpdir(), "dotz-state-proj-"));
	afterAll(() => {
		resetStateDiskCachesForTest(dir);
		rmSync(dir, { recursive: true, force: true });
	});

	test("O(1) 304 hits with 0 JSON.stringify and 0 slice builds across changing work_now and 50-frame activity burst", async () => {
		const h = makeHarness(dir);
		try {
			const u0 = new URL("http://hub.test/api/state?limit=0");
			const r1 = h.proj.handleRequest(new Request(u0), u0);
			expect(r1.status).toBe(200);
			expect(r1.headers.get("etag")).toBe('W/"v1"');
			expect(r1.headers.get("x-state-version")).toBe("1");
			const body1 = (await r1.json()) as { work_now: number; events: unknown[]; orchestrator: { status: string } };
			expect(body1.work_now).toBe(1_700_000_000_000);
			expect(body1.events).toEqual([]);
			expect(body1.orchestrator.status).toBe("idle");

			h.resetCounts();
			let stringifyCalls = 0;
			const origStringify = JSON.stringify;
			JSON.stringify = ((...a: Parameters<typeof JSON.stringify>) => {
				stringifyCalls++;
				return origStringify(...a);
			}) as typeof JSON.stringify;
			try {
				for (let i = 0; i < 50; i++) {
					h.setClock(1_700_000_000_000 + (i + 1) * 1000);
					h.triggerBroadcast({ kind: "activity", source: "orchestrator", type: i % 2 === 0 ? "thinking" : "tool_call", text: `step ${i}` });
					const r304 = h.proj.handleRequest(new Request(u0, { headers: { "if-none-match": 'W/"v1"' } }), u0);
					expect(r304.status).toBe(304);
					expect(r304.headers.get("etag")).toBe('W/"v1"');
					expect(r304.headers.get("x-state-version")).toBe("1");
				}
			} finally {
				JSON.stringify = origStringify;
			}
			expect(stringifyCalls).toBe(0);
			expect(h.counts()).toEqual({ sharedBuilds: 0, sliceBuilds: 0 });
			expect(h.proj.version()).toBe(1);
			expect(h.deltas).toHaveLength(0);

			const u10 = new URL("http://hub.test/api/state?limit=10");
			const rl1 = h.proj.handleRequest(new Request(u10), u10);
			expect(rl1.status).toBe(200);
			expect(rl1.headers.get("etag")).toBe('W/"v1-10"');
			const rl2 = h.proj.handleRequest(new Request(u10, { headers: { "if-none-match": 'W/"v1-10"' } }), u10);
			expect(rl2.status).toBe(304);
			h.pushRecent({ ts: "2026-11-10T01:00:00Z", kind: "out", text: "hi" });
			const rl3 = h.proj.handleRequest(new Request(u10, { headers: { "if-none-match": 'W/"v1-10"' } }), u10);
			expect(rl3.status).toBe(200);
			expect(rl3.headers.get("etag")).toBe('W/"v1-10.1"');
			expect(h.proj.handleRequest(new Request(u0, { headers: { "if-none-match": 'W/"v1"' } }), u0).status).toBe(304);
		} finally {
			h.proj.dispose();
		}
	});

	test("micro-coalesced state_delta emits compact < 500 B shallow diff for turn_start, lane status, and notices", async () => {
		const h = makeHarness(dir);
		try {
			const u0 = new URL("http://hub.test/api/state?limit=0");
			h.proj.handleRequest(new Request(u0), u0);

			h.setOrchStatus("working");
			h.setRuns({ main: { kind: "working", since: "2026-11-10T01:00:00.000Z" }, "lane:alpha": { kind: "idle" }, "lane:beta": { kind: "idle" } });
			h.triggerBroadcast({ kind: "activity", source: "orchestrator", type: "turn_start" });
			h.triggerBroadcast({ kind: "delivery", target: "main", state: "received" });
			await Promise.resolve();

			expect(h.deltas).toHaveLength(1);
			const d1 = h.deltas[0]!;
			expect(d1.prev).toBe(1);
			expect(d1.ver).toBe(2);
			expect(d1.patch).toEqual({
				orchestrator: { status: "working" },
				runs: { main: { kind: "working", since: "2026-11-10T01:00:00.000Z" } },
			});
			expect(Buffer.byteLength(JSON.stringify(d1))).toBeLessThan(500);

			h.setLanes([
				{ name: "alpha", status: "working", title: "Alpha", cwd: "/tmp/a", model: "claude", startedAt: "2026-11-10T00:00:00Z" },
				{ name: "beta", status: "idle", title: "Beta", cwd: "/tmp/b", model: "claude", startedAt: "2026-11-10T00:01:00Z" },
			]);
			h.setRuns({ main: { kind: "working", since: "2026-11-10T01:00:00.000Z" }, "lane:alpha": { kind: "working" }, "lane:beta": { kind: "idle" } });
			h.triggerBroadcast({ kind: "lanes", lane: "alpha", status: "working" });
			await Promise.resolve();

			expect(h.deltas).toHaveLength(2);
			const d2 = h.deltas[1]!;
			expect(d2.prev).toBe(2);
			expect(d2.ver).toBe(3);
			expect(d2.patch).toEqual({
				lanes_patch: { alpha: { status: "working" } },
				runs: { "lane:alpha": { kind: "working" } },
			});
			expect(Buffer.byteLength(JSON.stringify(d2))).toBeLessThan(500);

			const v4 = h.proj.bumpStateVersion({ notices_unread: 4 });
			expect(v4).toBe(4);
			await Promise.resolve();
			expect(h.deltas).toHaveLength(3);
			expect(h.deltas[2]!.prev).toBe(3);
			expect(h.deltas[2]!.ver).toBe(4);
			expect(h.deltas[2]!.patch).toEqual({ notices_unread: 4 });
			expect(Buffer.byteLength(JSON.stringify(h.deltas[2]!))).toBeLessThan(500);
		} finally {
			h.proj.dispose();
		}
	});

	test("disk caches memoize by (ino, mtimeMs, size) and refresh on file modification", () => {
		const subDir = mkdtempSync(join(dir, "disk-"));
		const stateFile = join(subDir, "state.json");
		const sessFile = join(subDir, "sess.jsonl");
		expect(readFileStamp(stateFile)).toBe("missing");
		expect(cachedLimitWaits(stateFile)).toEqual([]);
		expect(cachedNetworkPending(subDir)).toBe(0);
		expect(cachedReadTodo(sessFile)).toEqual({ phases: [] });
		expect(cachedOpenMonitor(sessFile)).toBeUndefined();

		writeFileSync(stateFile, JSON.stringify({ open_tasks: [{ id: "t1", what: "작업 A", lane: "alpha", waiting_for: "limit-reset", resume_at: "2026-11-10T03:00:00Z" }] }));
		const w1 = cachedLimitWaits(stateFile);
		expect(w1).toHaveLength(1);
		expect(cachedLimitWaits(stateFile)).toBe(w1);

		const todoLine = JSON.stringify({
			timestamp: "2026-11-10T01:00:00Z",
			message: { role: "toolResult", toolName: "todo", details: { phases: [{ name: "P1", tasks: [{ content: "첫 작업", status: "in_progress" }] }] } },
		});
		const monLine = JSON.stringify({
			customType: "session-lifecycle",
			data: { state: "waiting_background", waitingOn: { background: [{ source: "terminal-monitors", activeCount: 1, items: [{ label: "빌드 감시" }] }] } },
		});
		writeFileSync(sessFile, `${todoLine}\n${monLine}\n`);
		const t1 = cachedReadTodo(sessFile);
		expect(t1.phases[0]!.tasks[0]!.content).toBe("첫 작업");
		expect(cachedReadTodo(sessFile)).toBe(t1);
		expect(cachedOpenMonitor(sessFile)).toBe("빌드 감시");

		mkdirSync(join(subDir, "network"), { recursive: true });
		writeFileSync(join(subDir, "network", "contacts.json"), JSON.stringify([{ userId: "u1", status: "pending_in" }]));
		expect(cachedNetworkPending(subDir)).toBe(1);
		expect(routeStateSlices("GET", "/api/lanes")).toBeNull();
		expect(routeStateSlices("POST", "/api/attach")).toEqual(["terminals"]);
		expect(routeStateSlices("POST", "/api/lanes")).toEqual(["lanes", "capacity", "runs", "waitlist"]);
	});

	test("bumps state version and invalidates cached JSON when staticFields web_build changes, and sanitizes non-numeric limit", async () => {
		const h = makeHarness(dir);
		try {
			const u0 = new URL("http://hub.test/api/state?limit=0");
			const r1 = h.proj.handleRequest(new Request(u0), u0);
			expect(r1.status).toBe(200);
			expect(r1.headers.get("etag")).toBe('W/"v1"');
			expect(((await r1.json()) as { web_build: string }).web_build).toBe("b1");

			const uBad = new URL("http://hub.test/api/state?limit=abc");
			const rBad = h.proj.handleRequest(new Request(uBad), uBad);
			expect(rBad.status).toBe(200);
			expect(rBad.headers.get("etag")).toBe('W/"v1-100"');
			expect(h.proj.etag(Number.NaN)).toBe('W/"v1"');

			h.setWebBuild("b2");
			const r2 = h.proj.handleRequest(new Request(u0, { headers: { "if-none-match": 'W/"v1"' } }), u0);
			expect(r2.status).toBe(200);
			expect(r2.headers.get("etag")).toBe('W/"v2"');
			expect(r2.headers.get("x-state-version")).toBe("2");
			expect(((await r2.json()) as { web_build: string }).web_build).toBe("b2");
			expect(h.proj.version()).toBe(2);

			const r304 = h.proj.handleRequest(new Request(u0, { headers: { "if-none-match": 'W/"v2"' } }), u0);
			expect(r304.status).toBe(304);
		} finally {
			h.proj.dispose();
		}
	});
});

describe("Track A: Web client state_delta sync, zero-poll activity burst, optimistic reconcile, and gap fallback", () => {
	let ver = 1;
	let stateBody: Record<string, unknown> = {
		name: "dotz",
		orchestrator: { status: "idle", model: "anthropic/claude-sonnet-4" },
		lanes: [{ name: "alpha", status: "idle", title: "알파", live: true, startedAt: "2026-11-10T00:00:00Z" }],
		terminals: {},
		channels: { work: [] },
		discord: {},
		notices_unread: 0,
		work: [],
		convs: [],
		waitlist: [],
		runs: { main: { kind: "idle" }, "lane:alpha": { kind: "idle" } },
		work_now: Date.now(),
	};
	const stateReqs = inbox<{ inm: string | null }>();
	const streamOpens = inbox<number>();
	const enc = new TextEncoder();
	const streamControllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
	const pushSse = (obj: unknown) => {
		const chunk = enc.encode(`data: ${JSON.stringify(obj)}\n\n`);
		for (const c of streamControllers) c.enqueue(chunk);
	};

	let holdStateFetch: (() => void) | null = null;
	let holdNextState = false;
	const stateFetchStarted = inbox<number>();

	const hub = fakeHub({
		slowTimers: true,
		api: (req, url) => {
			if (url.pathname === "/api/events") {
				let ctrl!: ReadableStreamDefaultController<Uint8Array>;
				const body = new ReadableStream<Uint8Array>({
					start(c) {
						ctrl = c;
						streamControllers.add(c);
						streamOpens.push(1);
						c.enqueue(enc.encode(`id: boot-1\nevent: reset\ndata: {}\n\n`));
					},
					cancel() {
						streamControllers.delete(ctrl);
					},
				});
				return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
			}
			if (url.pathname === "/api/state") {
				const inm = req.headers.get("if-none-match");
				stateReqs.push({ inm });
				const snapVer = ver;
				const snapBody = { ...stateBody, work_now: Date.now() };
				const buildRes = () => {
					const etag = `W/"v${snapVer}"`;
					if (inm === etag) return new Response(null, { status: 304, headers: { ETag: etag, "X-State-Version": String(snapVer), "Cache-Control": "no-cache" } });
					return Response.json(snapBody, { headers: { ETag: etag, "X-State-Version": String(snapVer), "Cache-Control": "no-cache" } });
				};
				if (holdNextState) {
					holdNextState = false;
					stateFetchStarted.push(snapVer);
					return new Promise<Response>(resolve => {
						holdStateFetch = () => resolve(buildRes());
					});
				}
				return buildRes();
			}
			if (url.pathname === "/api/history") return json({ target: url.searchParams.get("target") || "main", events: [] });
			if (url.pathname === "/api/activity") return json({ items: [], more: false, history: false });
			if (url.pathname === "/api/notices") return json({ unread: Number(stateBody.notices_unread || 0), items: [] });
			if (url.pathname === "/api/todo") return json({ phases: [] });
			if (url.pathname === "/api/conversations") return json({ items: [] });
			return undefined;
		},
	});
	afterAll(() => hub.stop());

	test("applies sequential state_delta patches with 0 /api/state fetches, survives 50-frame activity burst with 0 fetches, clears OPT_RUN deterministically, and recovers on version gap", async () => {
		const view = await hub.view({ width: 390, height: 844 });
		const { waitFor } = on(view);
		await view.navigate(`${hub.origin}/#chat`);
		await streamOpens.until(a => a.length >= 1, 5000, "sse stream open");
		await waitFor(`typeof applyStateDelta === "function" && hasStateVer() && S && !document.querySelector("#runstate").hidden`);
		await waitFor(`!stateInflight`);
		stateReqs.length = 0;

		await run(view, `optRunStart("main");`);
		expect(await ev<boolean>(view, `!!optRunActive("main")`)).toBe(true);

		ver = 2;
		stateBody = {
			...stateBody,
			orchestrator: { status: "working", model: "anthropic/claude-sonnet-4" },
			runs: { main: { kind: "working", since: new Date().toISOString(), detail: "코드 확인 중" }, "lane:alpha": { kind: "idle" } },
		};
		pushSse({
			kind: "state_delta",
			ver: 2,
			prev: 1,
			patch: {
				orchestrator: { status: "working" },
				runs: { main: { kind: "working", since: new Date().toISOString(), detail: "코드 확인 중" } },
			},
			work_now: Date.now(),
		});
		await waitFor(`document.querySelector("#runstate-tx").textContent.includes("코드 확인 중")`);
		expect(await ev<boolean>(view, `!!optRunActive("main")`)).toBe(false);
		expect(await ev<string>(view, `S.orchestrator.status`)).toBe("working");
		expect(stateReqs.length).toBe(0);

		for (let i = 0; i < 50; i++) {
			pushSse({
				ts: new Date().toISOString(),
				kind: "activity",
				source: "orchestrator",
				type: i % 2 === 0 ? "thinking" : "tool_call",
				tool: "bash",
				text: `step ${i}`,
			});
		}
		ver = 3;
		stateBody = {
			...stateBody,
			orchestrator: { status: "idle", model: "anthropic/claude-sonnet-4" },
			notices_unread: 2,
			lanes: [{ name: "alpha", status: "working", title: "알파", live: true, startedAt: "2026-11-10T00:00:00Z" }],
			runs: { main: { kind: "done", since: new Date().toISOString() }, "lane:alpha": { kind: "working" } },
		};
		pushSse({
			kind: "state_delta",
			ver: 3,
			prev: 2,
			patch: {
				orchestrator: { status: "idle" },
				notices_unread: 2,
				lanes_patch: { alpha: { status: "working" } },
				runs: { main: { kind: "done", since: new Date().toISOString() }, "lane:alpha": { kind: "working" } },
			},
			work_now: Date.now(),
		});
		await waitFor(`S.notices_unread === 2 && S.orchestrator.status === "idle" && S.lanes[0].status === "working"`);
		expect(stateReqs.length).toBe(0);

		ver = 6;
		stateBody = { ...stateBody, notices_unread: 5 };
		pushSse({ kind: "state_delta", ver: 6, prev: 5, patch: { notices_unread: 5 }, work_now: Date.now() });
		await stateReqs.until(a => a.length >= 1, 5000, "gap fallback refreshState");
		await waitFor(`S.notices_unread === 5`);
		expect(stateReqs.length).toBe(1);

		await waitFor(`!stateInflight`);
		holdNextState = true;
		stateFetchStarted.length = 0;
		const prevUnread = 5;
		await run(view, `stateEtag = ""; refreshState();`);
		await stateFetchStarted.until(a => a.length >= 1, 5000, "in-flight stale 200 started");

		ver = 7;
		stateBody = { ...stateBody, notices_unread: 9 };
		pushSse({ kind: "state_delta", ver: 7, prev: 6, patch: { notices_unread: 9 }, work_now: Date.now() });
		await waitFor(`S.notices_unread === 9 && stateVer === 7`);

		holdStateFetch?.();
		holdStateFetch = null;
		await waitFor(`!stateInflight`);
		expect(await ev<number>(view, `S.notices_unread`)).toBe(9);
		expect(await ev<number>(view, `S.notices_unread`)).not.toBe(prevUnread);
		expect(await ev<number>(view, `stateVer`)).toBe(7);
		expect(await ev<string>(view, `stateEtag`)).toBe('W/"v7"');

		holdNextState = true;
		stateFetchStarted.length = 0;
		await run(view, `refreshState();`);
		await stateFetchStarted.until(a => a.length >= 1, 5000, "in-flight stale 304 started");

		ver = 8;
		stateBody = { ...stateBody, notices_unread: 11 };
		pushSse({ kind: "state_delta", ver: 8, prev: 7, patch: { notices_unread: 11 }, work_now: Date.now() });
		await waitFor(`S.notices_unread === 11 && stateVer === 8`);

		holdStateFetch?.();
		holdStateFetch = null;
		await waitFor(`!stateInflight`);
		expect(await ev<number>(view, `S.notices_unread`)).toBe(11);
		expect(await ev<number>(view, `stateVer`)).toBe(8);
		expect(await ev<string>(view, `stateEtag`)).toBe('W/"v8"');
	}, 30_000);
});
