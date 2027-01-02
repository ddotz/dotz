import { afterAll, expect, test } from "bun:test";
import { fakeHub, idleState, json, on } from "./test-web.ts";

type Run = { kind: string; reason?: string; pauseCause?: "auth" | "billing"; pauseProvider?: string; since?: string; detail?: string };
let ORCH: Record<string, unknown> = { status: "idle", pauseKind: "rate" };
let RUN: Run = { kind: "idle" };
let PROVIDERS = [{ id: "anthropic", name: "Claude 구독", auth: "none", in_use: true, can_login: true }];
let resumeCalls = 0;
let resumeReply: Record<string, unknown> = { ok: true };
let loginCalls = 0;

const hub = fakeHub({
	state: () => idleState({ orchestrator: ORCH, runs: { main: RUN } }),
	api: (req, url) => {
		if (url.pathname === "/api/providers") return json({ providers: PROVIDERS, addable: [] });
		if (url.pathname === "/api/providers/anthropic/login") {
			if (req.method === "POST") {
				loginCalls++;
				return json({ login_id: "l-auth", url: "https://example.com/oauth" });
			}
			return json({});
		}
		if (url.pathname === "/api/orchestrator/resume") {
			resumeCalls++;
			return json(resumeReply);
		}
	},
});
afterAll(() => hub.stop());

const until = new Date(Date.now() + 30 * 60_000).toISOString();

test("auth pause shows login labels and opens provider login with toast instead of posting resume", async () => {
	resumeCalls = 0;
	loginCalls = 0;
	resumeReply = { ok: true };
	PROVIDERS = [{ id: "anthropic", name: "Claude 구독", auth: "none", in_use: true, can_login: true }];
	ORCH = { status: "rate-limited", pauseKind: "owner", pauseCause: "auth", pauseProvider: "anthropic", rateLimitedUntil: until };
	RUN = { kind: "limited", reason: "owner", pauseCause: "auth", pauseProvider: "anthropic", detail: until };

	const view = await hub.view({ width: 1280, height: 900 }, "/#chat");
	const { waitFor, ev, run } = on(view);
	await waitFor(`!$("#pausenote").hidden && !$("#runstate").hidden`);

	expect(await ev<string>(`$("#pausenote span").textContent`)).toContain("로그인 필요");
	expect(await ev<string>(`$("#pausenote .pn-go").textContent`)).toBe("로그인 열기");
	expect(await ev<string>(`$("#runstate-tx").textContent`)).toContain("로그인 필요");
	expect(await ev<string>(`$("#runstate-tx").textContent`)).toContain("설정 > 계정");
	expect(await ev<string>(`$("#runstate-act").textContent`)).toBe("로그인 열기");

	await run(`$("#pausenote .pn-go").click();`);
	await waitFor(`document.querySelector("dialog[open] a[href='https://example.com/oauth']")`);
	expect(loginCalls).toBe(1);
	expect(resumeCalls).toBe(0);
	expect(await ev<string>(`document.querySelector(".snack")?.textContent || ""`)).toContain("로그인");
	hub.release();
}, 30_000);

test("auth pause without direct oauth provider navigates to accounts screen and explains sign-in is required", async () => {
	resumeCalls = 0;
	loginCalls = 0;
	PROVIDERS = [{ id: "openai", name: "OpenAI", auth: "none", in_use: true, can_login: false }];
	ORCH = { status: "rate-limited", pauseKind: "owner", pauseCause: "auth", pauseProvider: "openai", rateLimitedUntil: until };
	RUN = { kind: "limited", reason: "owner", pauseCause: "auth", pauseProvider: "openai", detail: until };

	const view = await hub.view({ width: 1280, height: 900 }, "/#chat");
	const { waitFor, ev, run } = on(view);
	await waitFor(`!$("#runstate").hidden && $("#runstate-act").textContent === "로그인 열기"`);

	await run(`$("#runstate-act").click();`);
	await waitFor(`current === "accounts"`);
	expect(resumeCalls).toBe(0);
	expect(await ev<string>(`document.querySelector(".snack")?.textContent || ""`)).toContain("로그인");
	hub.release();
}, 30_000);

test("billing pause distinguishes billing wording and retries via /api/orchestrator/resume", async () => {
	resumeCalls = 0;
	resumeReply = { ok: true };
	ORCH = { status: "rate-limited", pauseKind: "owner", pauseCause: "billing", pauseProvider: "anthropic", rateLimitedUntil: until };
	RUN = { kind: "limited", reason: "owner", pauseCause: "billing", pauseProvider: "anthropic", detail: until };

	const view = await hub.view({ width: 1280, height: 900 }, "/#chat");
	const { waitFor, ev, run } = on(view);
	await waitFor(`!$("#pausenote").hidden && !$("#runstate").hidden`);

	expect(await ev<string>(`$("#pausenote span").textContent`)).toContain("결제 확인 필요");
	expect(await ev<string>(`$("#pausenote .pn-go").textContent`)).toBe("지금 다시 시도");
	expect(await ev<string>(`$("#runstate-tx").textContent`)).toContain("결제 확인 필요");
	expect(await ev<string>(`$("#runstate-act").textContent`)).toBe("지금 다시 시도");

	await run(`$("#runstate-act").click();`);
	await waitFor(`document.querySelector(".snack")?.textContent.includes("다시 시도해요")`);
	expect(resumeCalls).toBe(1);
	hub.release();
}, 30_000);

test("orchResume redirects to login when /api/orchestrator/resume answers needs_login", async () => {
	resumeCalls = 0;
	loginCalls = 0;
	resumeReply = { ok: true, needs_login: true, provider: "anthropic" };
	PROVIDERS = [{ id: "anthropic", name: "Claude 구독", auth: "none", in_use: true, can_login: true }];
	ORCH = { status: "idle", error: { text: "연결 오류", since: new Date().toISOString() } };
	RUN = { kind: "error", detail: "연결 오류" };

	const view = await hub.view({ width: 1280, height: 900 }, "/#chat");
	const { waitFor, ev, run } = on(view);
	await waitFor(`!$("#oerr").hidden`);

	await run(`$("#oerr-btn").click();`);
	await waitFor(`document.querySelector("dialog[open] a[href='https://example.com/oauth']")`);
	expect(resumeCalls).toBe(1);
	expect(loginCalls).toBe(1);
	expect(await ev<string>(`document.querySelector(".snack")?.textContent || ""`)).toContain("로그인");
	hub.release();
}, 30_000);
