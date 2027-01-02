import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfg } from "./config.ts";
import { convs } from "./convsessions.ts";
import { onEmit, type HubEvent } from "./events.ts";
import { authStamp, limitAlertsFile } from "./limit-alert.ts";
import { rateLimitNotice } from "./outbound.ts";
import { type Computer, createPeerMonitor, type OrchestratorPause } from "./peer-monitor.ts";
import { routeSettings } from "./routes-settings.ts";
import { adapters } from "./runtime/index.ts";
import { omp } from "./runtime/omp.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import type { AgentEvent, AgentProcess, RuntimeAdapter, SendMode } from "./runtime/types.ts";
import { runState } from "./runstate.ts";
import type * as Orchestrator from "./orchestrator.ts";

class FakeAgent implements AgentProcess {
	pid = 8100;
	sent: { text: string; mode: SendMode }[] = [];
	private buf: AgentEvent[] = [];
	private wake?: () => void;
	private exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly events = (async function* (self: FakeAgent): AsyncGenerator<AgentEvent> {
		for (;;) {
			while (self.buf.length) yield self.buf.shift()!;
			await new Promise<void>(r => (self.wake = r));
		}
	})(this);
	push(e: AgentEvent): void {
		this.buf.push(e);
		this.wake?.();
	}
	send(text: string, mode: SendMode): void {
		this.sent.push({ text, mode });
	}
	abort = () => {};
	compact = () => {};
	refreshUsage = () => {};
	refreshSession = () => {};
	watchSubagents = () => {};
	kill = () => this.exit.resolve(0);
}

const started: FakeAgent[] = [];
const fake: RuntimeAdapter = {
	id: "omp",
	caps: { steer: "native", subagents: "none", contextNumbers: "none", compact: "none", sessionTranscript: false, promptCacheKeepalive: false },
	start: () => {
		const a = new FakeAgent();
		started.push(a);
		return a;
	},
	classifyError: omp.classifyError,
	recentExchanges: () => undefined,
};

const savedCfg = { orchestrator: cfg.orchestrator, lanes: cfg.lanes };
const tmpDir = mkdtempSync(join(tmpdir(), "dotz-auth-pause-"));
let orchMod: typeof Orchestrator;

beforeAll(async () => {
	adapters.fake = fake;
	cfg.orchestrator = { ...cfg.orchestrator, runtime: "fake", model: "anthropic/claude-opus-4-6" };
	cfg.lanes = { ...cfg.lanes, runtime: "fake" };
	orchMod = await import("./orchestrator.ts?auth-pause");
});

afterAll(() => {
	delete adapters.fake;
	Object.assign(cfg, savedCfg);
	rmSync(limitAlertsFile(), { force: true });
	rmSync(tmpDir, { recursive: true, force: true });
});

const ownerError = (text: string): AgentEvent[] => [
	{ type: "turn_start" },
	{ type: "assistant", text: "", stop: "error", error: { text, kind: "owner", compaction: false } },
	{ type: "turn_end" },
];

test("rateLimitNotice splits auth, billing, and legacy fallback, and re-notifies when pauseCause changes", async () => {
	const target = `ch:auth-notice-${Date.now().toString(36)}`;
	const o = convs.ensure(convs.keyOf(target)).o.orch as {
		status: string;
		pauseKind: "rate" | "owner";
		pauseCause?: "auth" | "billing";
		pauseProvider?: string;
		rateLimitedUntil: string;
	};
	const was = { status: o.status, pauseKind: o.pauseKind, pauseCause: o.pauseCause, pauseProvider: o.pauseProvider, rateLimitedUntil: o.rateLimitedUntil };
	const texts: string[] = [];
	let listening = true;
	onEmit(e => {
		if (listening && e.kind === "out" && e.source === "gateway" && e.target === target && e.nk === "usage-stop") texts.push(String(e.text ?? ""));
	});
	try {
		o.status = "rate-limited";
		o.pauseKind = "owner";
		o.pauseCause = "auth";
		o.pauseProvider = "anthropic";
		rateLimitNotice(target);
		rateLimitNotice(target);
		await flush();
		expect(texts).toHaveLength(1);
		expect(texts[0]).toContain("Claude 구독");
		expect(texts[0]).toContain("로그인");
		expect(texts[0]).toContain("설정 > 계정");
		expect(texts[0]).not.toContain("결제/인증");

		o.pauseCause = "billing";
		o.pauseProvider = "anthropic";
		rateLimitNotice(target);
		await flush();
		expect(texts).toHaveLength(2);
		expect(texts[1]).toContain("결제(크레딧)");
		expect(texts[1]).not.toContain("결제/인증");
		expect(texts[1]).not.toContain("다시 로그인");

		o.pauseCause = undefined;
		o.pauseProvider = undefined;
		rateLimitNotice(target);
		await flush();
		expect(texts).toHaveLength(3);
		expect(texts[2]).toBe("지금 모델 제공자 결제/인증 문제로 멈춰 있어요. 해결되면 받은 메시지부터 이어서 처리할게요.");
	} finally {
		listening = false;
		o.status = was.status;
		o.pauseKind = was.pauseKind;
		o.pauseCause = was.pauseCause;
		o.pauseProvider = was.pauseProvider;
		o.rateLimitedUntil = was.rateLimitedUntil;
		rateLimitNotice(target);
	}
});

test("orch-recovery saves pauseCause and pauseProvider for auth and billing, and orch-spawn restores both and handles legacy state", async () => {
	rmSync(limitAlertsFile(), { force: true });
	const authFile = join(tmpDir, "auth-state.json");
	const instAuth = orchMod.createOrchestrator({ key: "conv:auth-save", stateFile: authFile, source: "conv:auth-save", keepalive: false });
	instAuth.setAlertHandler(() => {});
	instAuth.start();
	await flush();
	const a1 = started.at(-1)!;
	a1.push({ type: "session", ref: join(tmpDir, "s1.jsonl") });
	for (const ev of ownerError("401 authentication_error: OAuth token expired")) a1.push(ev);
	await flush();
	expect(instAuth.orch.status).toBe("rate-limited");
	expect(instAuth.orch.pauseKind).toBe("owner");
	expect((instAuth.orch as { pauseCause?: string }).pauseCause).toBe("auth");
	expect((instAuth.orch as { pauseProvider?: string }).pauseProvider).toBe("anthropic");
	const savedAuth = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, unknown>;
	expect(savedAuth.pausedKind).toBe("owner");
	expect(savedAuth.pausedCause).toBe("auth");
	expect(savedAuth.pausedProvider).toBe("anthropic");
	instAuth.stop();
	await advance(100);

	const restoredAuth = orchMod.createOrchestrator({ key: "conv:auth-restore", stateFile: authFile, source: "conv:auth-restore", keepalive: false });
	restoredAuth.start();
	await flush();
	expect(restoredAuth.orch.status).toBe("rate-limited");
	expect(restoredAuth.orch.pauseKind).toBe("owner");
	expect((restoredAuth.orch as { pauseCause?: string }).pauseCause).toBe("auth");
	expect((restoredAuth.orch as { pauseProvider?: string }).pauseProvider).toBe("anthropic");
	restoredAuth.stop();
	await advance(100);

	rmSync(limitAlertsFile(), { force: true });
	const billingFile = join(tmpDir, "billing-state.json");
	const instBilling = orchMod.createOrchestrator({ key: "conv:billing-save", stateFile: billingFile, source: "conv:billing-save", keepalive: false });
	instBilling.setAlertHandler(() => {});
	instBilling.start();
	await flush();
	const a2 = started.at(-1)!;
	a2.push({ type: "session", ref: join(tmpDir, "s2.jsonl") });
	for (const ev of ownerError("Your credit balance is too low to access the API")) a2.push(ev);
	await flush();
	expect(instBilling.orch.status).toBe("rate-limited");
	expect(instBilling.orch.pauseKind).toBe("owner");
	expect((instBilling.orch as { pauseCause?: string }).pauseCause).toBe("billing");
	expect((instBilling.orch as { pauseProvider?: string }).pauseProvider).toBe("anthropic");
	instBilling.stop();
	await advance(100);

	const legacyFile = join(tmpDir, "legacy-state.json");
	writeFileSync(legacyFile, JSON.stringify({ pausedUntil: new Date(Date.now() + 3_600_000).toISOString(), pausedKind: "owner", pausedAuth: authStamp() }));
	const restoredLegacy = orchMod.createOrchestrator({ key: "conv:legacy-restore", stateFile: legacyFile, source: "conv:legacy-restore", keepalive: false });
	restoredLegacy.start();
	await flush();
	expect(restoredLegacy.orch.status).toBe("rate-limited");
	expect(restoredLegacy.orch.pauseKind).toBe("owner");
	expect((restoredLegacy.orch as { pauseCause?: string }).pauseCause).toBeUndefined();
	expect((restoredLegacy.orch as { pauseProvider?: string }).pauseProvider).toBeUndefined();
	restoredLegacy.stop();
	await advance(100);
});

test("runState propagates pauseCause and pauseProvider only on owner pauses", () => {
	const now = Date.UTC(2027, 0, 2, 3, 0);
	const authRun = runState({ status: "rate-limited", pauseKind: "owner", pauseCause: "auth", pauseProvider: "anthropic", now } as never) as Record<string, unknown>;
	expect(authRun).toMatchObject({ kind: "limited", reason: "owner", pauseCause: "auth", pauseProvider: "anthropic" });
	const billingRun = runState({ status: "rate-limited", pauseKind: "owner", pauseCause: "billing", pauseProvider: "openai", now } as never) as Record<string, unknown>;
	expect(billingRun).toMatchObject({ kind: "limited", reason: "owner", pauseCause: "billing", pauseProvider: "openai" });
	const legacyRun = runState({ status: "rate-limited", pauseKind: "owner", now }) as Record<string, unknown>;
	expect(legacyRun).toEqual({ kind: "limited", reason: "owner" });
});

test("POST /api/orchestrator/resume blocks futile auth resume while login is unchanged, and allows force, changed login, and billing", async () => {
	const resumed: string[] = [];
	let pauseCause: "auth" | "billing" = "auth";
	let unchanged = true;
	const origForTarget = convs.forTarget;
	(convs as { forTarget: typeof convs.forTarget }).forTarget = (target =>
		target === "ch:auth-guard"
			? ({
				o: {
					orch: { status: "rate-limited", pauseKind: "owner", pauseCause, pauseProvider: "anthropic" },
					authUnchanged: () => unchanged,
					resumeNow: (why: string) => (resumed.push(why), "resumed"),
				},
			} as never)
			: undefined) as typeof convs.forTarget;
	try {
		const url = new URL("http://localhost/api/orchestrator/resume");
		const post = (payload: object) => routeSettings(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }), url, ["api", "orchestrator", "resume"]);

		const blocked = await post({ target: "ch:auth-guard" });
		expect(blocked?.status).toBe(200);
		expect(await blocked!.json()).toEqual({ ok: true, needs_login: true, provider: "anthropic" });
		expect(resumed).toHaveLength(0);

		const forced = await post({ target: "ch:auth-guard", force: true });
		expect(forced?.status).toBe(200);
		expect(resumed).toHaveLength(1);

		unchanged = false;
		const afterLogin = await post({ target: "ch:auth-guard" });
		expect(afterLogin?.status).toBe(200);
		expect(resumed).toHaveLength(2);

		unchanged = true;
		pauseCause = "billing";
		const billing = await post({ target: "ch:auth-guard" });
		expect(billing?.status).toBe(200);
		expect(resumed).toHaveLength(3);
	} finally {
		(convs as { forTarget: typeof convs.forTarget }).forTarget = origForTarget;
	}
});

test("peer monitor snapshot carries pauseCause and pauseProvider and bumps rev on cause change", async () => {
	const TOKEN = "t".repeat(24);
	const URL_B = "https://mini-auth.example.test";
	const SELF: Computer = { name: "노트북", url: "https://book-auth.example.test", self: true };
	const MINI: Computer = { name: "데스크톱", url: URL_B, self: false };
	let pause: OrchestratorPause = { status: "rate-limited", pauseKind: "owner", pauseCause: "auth", pauseProvider: "anthropic" } as OrchestratorPause;
	const local = async (_req: Request) => Response.json({ items: [] });
	const mini = createPeerMonitor({ name: () => "데스크톱", local, orchestrator: () => pause, computers: async () => [{ ...MINI, self: true }] });
	const book = createPeerMonitor({
		name: () => "노트북",
		local,
		computers: async () => [SELF, MINI],
		token: () => TOKEN,
		fetch: async (url, init) => (await mini.route(new Request(url, init), new URL(url))) ?? new Response("not found", { status: 404 }),
		refreshMs: 0,
	});
	const first = (await book.peerMonitoring())[0]!;
	expect(first.items?.orchestrator).toEqual({ status: "rate-limited", pauseKind: "owner", pauseCause: "auth", pauseProvider: "anthropic" });
	pause = { status: "rate-limited", pauseKind: "owner", pauseCause: "billing", pauseProvider: "anthropic" } as OrchestratorPause;
	await book.peerMonitoring();
	await book.idle();
	const next = (await book.peerMonitoring())[0]!;
	expect(next.items?.orchestrator).toEqual({ status: "rate-limited", pauseKind: "owner", pauseCause: "billing", pauseProvider: "anthropic" });
	expect(next.items?.rev).not.toBe(first.items?.rev);
});
