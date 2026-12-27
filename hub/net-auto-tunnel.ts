import { existsSync } from "node:fs";
import { cfg } from "./config.ts";
import { entryCheckOn } from "./entry-check.ts";
import { assertSafeRemoteOrigin, autoDirectUrl, loadNetSettings, registerAutoTunnelUrlProvider, type AutoDirectOpts } from "./net-contacts.ts";
import { runLimited, type Ran, type RunOptions } from "./run-limited.ts";

export type AutoConnectMethod = "direct" | "tailscale_funnel" | "quick_tunnel";
export type AutoTunnelResult = { ok: true; url: string; method: "tailscale_funnel" | "quick_tunnel" } | { ok: false; code: string; error: string; detail?: string };
export type AutoConnectResult = { ok: true; status: 200; url: string; method: AutoConnectMethod; detail?: string } | { ok: false; status: number; code: string; error: string; installHint?: string; detail?: string };
export type NetReadiness = { ready: boolean; method: "direct" | "tailscale_funnel" | "quick_tunnel" | "relay" | "mesh" | "none"; label: string; hasTailscale: boolean; hasCloudflared: boolean; hasMeshHelper: boolean; installHint?: string };
export type QuickTunnelProc = { stderr?: ReadableStream<Uint8Array> | number | null; stdout?: ReadableStream<Uint8Array> | number | null; exitCode: number | null; exited: Promise<number>; kill: (signal?: number | NodeJS.Signals) => void; unref?: () => void };
export type AutoTunnelListener = (ev: { url: string; method: "quick_tunnel" | "tailscale_funnel" }) => void;
export type AutoTunnelDeps = { env?: Record<string, string | undefined>; which?: (bin: string) => string | null; exec?: (argv: readonly string[], limitMs: number, opts?: RunOptions) => Promise<Ran>; spawn?: (argv: string[]) => QuickTunnelProc; timeoutMs?: number; allowLoopback?: boolean; autoReconnect?: boolean; reconnectBaseMs?: number; entryCheckDisabled?: boolean };
export type AutoConnectOpts = AutoTunnelDeps & { dataDir: string; localPort: number; directOpts?: AutoDirectOpts; autoTunnel?: boolean; webAccessMode?: string };
type QrVersionSpec = { version: number; ecPerBlock: number; g1Blocks: number; g1Data: number; g2Blocks: number; g2Data: number; align: readonly number[] };

const TAILSCALE_STATUS_MS = 10_000;
const TUNNEL_START_MS = 15_000;
const MAX_QUICK_RECONNECTS = 5;
const QUICK_HEALTHY_RESET_MS = 60_000;
const QUICK_RECONNECT_MAX_MS = 60_000;
const QUICK_RECONNECT_BASE_MS = 5_000;
const INSTALL_HINT = "brew install cloudflared";
const ANSI_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
const TRYCF_URL_RE = /https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.trycloudflare\.com\b/i;
const TS_NET_URL_RE = /https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net(?::\d{2,5})?\b/i;

const QR_SPECS: readonly QrVersionSpec[] = [
	{ version: 1, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0, align: [] },
	{ version: 2, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0, align: [6, 18] },
	{ version: 3, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0, align: [6, 22] },
	{ version: 4, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0, align: [6, 26] },
	{ version: 5, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0, align: [6, 30] },
	{ version: 6, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0, align: [6, 34] },
	{ version: 7, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] },
	{ version: 8, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0, align: [6, 24, 42] },
	{ version: 9, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0, align: [6, 26, 46] },
	{ version: 10, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69, align: [6, 28, 50] },
	{ version: 11, ecPerBlock: 20, g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0, align: [6, 30, 54] },
	{ version: 12, ecPerBlock: 24, g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93, align: [6, 32, 58] },
	{ version: 13, ecPerBlock: 26, g1Blocks: 4, g1Data: 107, g2Blocks: 0, g2Data: 0, align: [6, 34, 62] },
	{ version: 14, ecPerBlock: 30, g1Blocks: 3, g1Data: 115, g2Blocks: 1, g2Data: 116, align: [6, 26, 46, 66] },
	{ version: 15, ecPerBlock: 22, g1Blocks: 5, g1Data: 87, g2Blocks: 1, g2Data: 88, align: [6, 26, 48, 70] },
	{ version: 16, ecPerBlock: 24, g1Blocks: 5, g1Data: 98, g2Blocks: 1, g2Data: 99, align: [6, 26, 50, 74] },
	{ version: 17, ecPerBlock: 28, g1Blocks: 1, g1Data: 107, g2Blocks: 5, g2Data: 108, align: [6, 30, 54, 78] },
	{ version: 18, ecPerBlock: 30, g1Blocks: 5, g1Data: 120, g2Blocks: 1, g2Data: 121, align: [6, 30, 56, 82] },
	{ version: 19, ecPerBlock: 28, g1Blocks: 3, g1Data: 113, g2Blocks: 4, g2Data: 114, align: [6, 30, 58, 86] },
	{ version: 20, ecPerBlock: 28, g1Blocks: 3, g1Data: 107, g2Blocks: 5, g2Data: 108, align: [6, 34, 62, 90] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
	let v = 1;
	for (let i = 0; i < 255; i++) {
		GF_EXP[i] = v;
		GF_LOG[v] = i;
		v <<= 1;
		if (v & 0x100) v ^= 0x11d;
	}
	for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
})();

let activeFunnelUrl: string | undefined;
let activeQuickUrl: string | undefined;
let activeQuickProc: QuickTunnelProc | undefined;
let pendingQuickProc: QuickTunnelProc | undefined;
let pendingQuickStart: Promise<AutoTunnelResult> | undefined;
let tunnelListener: AutoTunnelListener | undefined;
let manualStop = false;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectAttempts = 0;
let lastQuickPort = 0;
let lastQuickStartedAt = 0;

export function setAutoTunnelListener(fn: AutoTunnelListener | undefined): void { tunnelListener = fn; }

function notifyTunnelListener(url: string, method: "quick_tunnel" | "tailscale_funnel"): void {
	try { tunnelListener?.({ url, method }); } catch (err) { void err; }
}

function clearReconnectTimer(): void {
	if (!reconnectTimer) return;
	clearTimeout(reconnectTimer);
	reconnectTimer = undefined;
}

function isTestNoDeps(env: Record<string, string | undefined>): boolean {
	return env.NODE_ENV === "test" || env.DOTZ_TEST_NO_DEPS === "1";
}

function sanitizeDetail(text: string): string {
	return text.replace(ANSI_RE, "").replace(/\s+/g, " ").trim().slice(0, 240);
}

function validLocalPort(port: number): boolean {
	return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function findTailscaleBin(opts?: AutoTunnelDeps): string | undefined {
	const env = opts?.env ?? process.env;
	const whichFn = opts?.which ?? (bin => Bun.which(bin));
	const candidates =
		env.DOTZ_TAILSCALE_BIN !== undefined
			? env.DOTZ_TAILSCALE_BIN.split(":").filter(Boolean)
			: ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
	for (const candidate of candidates) {
		if (candidate.includes("/")) {
			if (opts?.which ? Boolean(whichFn(candidate)) : existsSync(candidate)) return candidate;
		} else {
			const resolved = whichFn(candidate);
			if (resolved) return resolved;
		}
	}
	return undefined;
}

function findCloudflaredBin(opts?: AutoTunnelDeps): string | undefined {
	const env = opts?.env ?? process.env;
	const whichFn = opts?.which ?? (bin => Bun.which(bin));
	if (env.DOTZ_CLOUDFLARED_BIN !== undefined) {
		const custom = env.DOTZ_CLOUDFLARED_BIN.trim();
		if (!custom) return undefined;
		if (custom.includes("/")) return opts?.which ? (whichFn(custom) ?? undefined) : existsSync(custom) ? custom : undefined;
		return whichFn(custom) ?? undefined;
	}
	return whichFn("cloudflared") ?? undefined;
}

function handlerTargetsLocalPort(proxy: unknown, localPort?: number): boolean {
	if (!localPort) return true;
	if (typeof proxy !== "string" || !proxy.trim()) return false;
	try {
		const u = new URL(proxy.trim());
		const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
		if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1") return false;
		const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : u.protocol === "http:" ? 80 : 0;
		return port === localPort;
	} catch {
		return false;
	}
}

function hasBusyPort443Handler(raw: string, localPort: number): boolean {
	let parsed: { TCP?: Record<string, Record<string, unknown>>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: unknown }> }> };
	try { parsed = JSON.parse(raw) as typeof parsed; } catch { return true; }
	if (!parsed || typeof parsed !== "object") return true;
	let hasOwnWeb443 = false;
	if (parsed.Web && typeof parsed.Web === "object") {
		for (const [hostPort, entry] of Object.entries(parsed.Web)) {
			if (!hostPort.endsWith(":443") && hostPort.includes(":")) continue;
			const handlers = entry?.Handlers;
			if (!handlers || typeof handlers !== "object") continue;
			for (const [path, h] of Object.entries(handlers)) {
				if (path !== "/api/net" && path !== "/api/net/") return true;
				if (!handlerTargetsLocalPort(h?.Proxy, localPort)) return true;
				hasOwnWeb443 = true;
			}
		}
	}
	const tcp443 = parsed.TCP?.["443"];
	if (tcp443 && typeof tcp443 === "object" && Object.keys(tcp443).length > 0) {
		const onlyHttps = Object.keys(tcp443).length === 1 && tcp443.HTTPS === true;
		if (!onlyHttps || !hasOwnWeb443) return true;
	}
	return false;
}

function parseFunnelStatusJson(raw: string, allowLoopback = false, localPort?: number): string | undefined {
	let parsed: { AllowFunnel?: Record<string, unknown>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: unknown }> }> };
	try { parsed = JSON.parse(raw) as typeof parsed; } catch { return undefined; }
	const allow = parsed?.AllowFunnel;
	if (!allow || typeof allow !== "object") return undefined;
	for (const [hostPort, enabled] of Object.entries(allow)) {
		if (enabled !== true) continue;
		const handlers = parsed.Web?.[hostPort]?.Handlers;
		if (handlers && typeof handlers === "object") {
			const keys = Object.keys(handlers);
			const target = handlers["/api/net"] ?? handlers["/api/net/"] ?? handlers["/"];
			if (keys.length > 0 && !target) continue;
			if (localPort !== undefined && (!target || !handlerTargetsLocalPort(target.Proxy, localPort))) continue;
		} else if (localPort !== undefined) {
			continue;
		}
		const normalizedHost = hostPort.replace(/:443$/, "");
		try {
			return assertSafeRemoteOrigin(`https://${normalizedHost}`, { allowLoopback, label: "Tailscale Funnel 주소" });
		} catch { continue; }
	}
	return undefined;
}

export function quickTunnelUrl(): string | undefined {
	if (!activeQuickUrl) return undefined;
	if (activeQuickProc && activeQuickProc.exitCode !== null) {
		activeQuickProc = undefined;
		activeQuickUrl = undefined;
		return undefined;
	}
	return activeQuickUrl;
}

export function quickTunnelHost(): string {
	const url = quickTunnelUrl();
	if (!url) return "";
	try { return new URL(url).host; } catch { return ""; }
}

export function activeAutoTunnelUrl(): string | undefined { return activeFunnelUrl ?? quickTunnelUrl(); }

export function activeAutoTunnelMethod(): "tailscale_funnel" | "quick_tunnel" | undefined {
	if (activeFunnelUrl) return "tailscale_funnel";
	return quickTunnelUrl() ? "quick_tunnel" : undefined;
}

export function setQuickTunnelForTest(url: string | undefined): void {
	activeQuickUrl = url;
	activeQuickProc = undefined;
}

async function waitProcsOrTimeout(procs: QuickTunnelProc[], ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		Promise.all(procs.map(p => p.exited.catch(() => 0))),
		new Promise<void>(r => {
			timer = setTimeout(r, ms);
			if (typeof timer.unref === "function") timer.unref();
		}),
	]);
	if (timer) clearTimeout(timer);
}

export async function stopQuickTunnel(opts?: { killGraceMs?: number }): Promise<void> {
	manualStop = true;
	clearReconnectTimer();
	reconnectAttempts = 0;
	const procs = [...new Set([activeQuickProc, pendingQuickProc].filter((p): p is QuickTunnelProc => Boolean(p)))];
	activeQuickProc = undefined;
	pendingQuickProc = undefined;
	pendingQuickStart = undefined;
	activeQuickUrl = undefined;
	activeFunnelUrl = undefined;
	if (procs.length === 0) return;
	const graceMs = Math.max(10, opts?.killGraceMs ?? 1_500);
	for (const proc of procs) { try { proc.kill("SIGTERM"); } catch (err) { void err; } }
	await waitProcsOrTimeout(procs, graceMs);
	const stubborn = procs.filter(p => p.exitCode === null);
	if (stubborn.length > 0) {
		for (const proc of stubborn) { try { proc.kill("SIGKILL"); } catch (err) { void err; } }
		await waitProcsOrTimeout(stubborn, graceMs);
	}
}

export async function detectTailscaleFunnel(opts?: AutoTunnelDeps & { localPort?: number }): Promise<string | undefined> {
	const env = opts?.env ?? process.env;
	if (!opts?.exec && isTestNoDeps(env)) return activeFunnelUrl;
	const bin = findTailscaleBin(opts);
	if (!bin) return undefined;
	const runner = opts?.exec ?? runLimited;
	const res = await runner([bin, "funnel", "status", "--json"], Math.min(opts?.timeoutMs ?? TAILSCALE_STATUS_MS, TAILSCALE_STATUS_MS));
	if (res.timedOut || res.code !== 0) return undefined;
	const url = parseFunnelStatusJson(res.stdout, opts?.allowLoopback ?? false, opts?.localPort);
	if (url) activeFunnelUrl = url;
	return url;
}

export async function enableTailscaleFunnel(localPort: number, opts?: AutoTunnelDeps): Promise<AutoTunnelResult> {
	if (!validLocalPort(localPort)) return { ok: false, code: "invalid_port", error: "로컬 포트 번호가 올바르지 않아요" };
	const env = opts?.env ?? process.env;
	if (!opts?.exec && isTestNoDeps(env)) return { ok: false, code: "test_disabled", error: "테스트 환경에서는 외부 터널을 실행하지 않아요" };
	const bin = findTailscaleBin(opts);
	if (!bin) return { ok: false, code: "tailscale_missing", error: "Tailscale을 찾을 수 없어요" };
	const runner = opts?.exec ?? runLimited;
	const statusMs = Math.min(opts?.timeoutMs ?? TAILSCALE_STATUS_MS, TAILSCALE_STATUS_MS);
	const isValidStatusJson = (st: Ran): boolean => {
		if (st.timedOut || st.code !== 0) return false;
		try {
			const parsed = JSON.parse(st.stdout) as unknown;
			return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
		} catch { return false; }
	};
	const funnelSt = await runner([bin, "funnel", "status", "--json"], statusMs);
	if (!isValidStatusJson(funnelSt)) {
		const detail = sanitizeDetail(`${funnelSt.stdout}\n${funnelSt.stderr}`);
		return { ok: false, code: "funnel_status_unavailable", error: "Tailscale Funnel 상태를 확인할 수 없어 안전을 위해 Funnel을 켜지 않았어요", ...(detail ? { detail } : {}) };
	}
	const existing = parseFunnelStatusJson(funnelSt.stdout, opts?.allowLoopback ?? false, localPort);
	if (existing) { activeFunnelUrl = existing; return { ok: true, url: existing, method: "tailscale_funnel" }; }
	if (hasBusyPort443Handler(funnelSt.stdout, localPort)) {
		return { ok: false, code: "funnel_port_busy", error: "Tailscale 443 포트에 다른 서비스가 이미 연결되어 있어 Funnel을 켜지 않았어요" };
	}
	const serveSt = await runner([bin, "serve", "status", "--json"], statusMs);
	if (!isValidStatusJson(serveSt)) {
		const detail = sanitizeDetail(`${serveSt.stdout}\n${serveSt.stderr}`);
		return { ok: false, code: "funnel_status_unavailable", error: "Tailscale Serve 상태를 확인할 수 없어 안전을 위해 Funnel을 켜지 않았어요", ...(detail ? { detail } : {}) };
	}
	if (hasBusyPort443Handler(serveSt.stdout, localPort)) {
		return { ok: false, code: "funnel_port_busy", error: "Tailscale 443 포트에 다른 서비스가 이미 연결되어 있어 Funnel을 켜지 않았어요" };
	}
	const res = await runner(
		[bin, "funnel", "--bg", "--https=443", "--set-path=/api/net", `http://127.0.0.1:${localPort}/api/net`],
		opts?.timeoutMs ?? TUNNEL_START_MS,
	);
	if (res.timedOut) return { ok: false, code: "funnel_timeout", error: "Tailscale Funnel 설정 시간이 초과됐어요" };
	const combined = `${res.stdout}\n${res.stderr}`;
	if (res.code !== 0) return { ok: false, code: "funnel_failed", error: "Tailscale Funnel을 켜지 못했어요", detail: sanitizeDetail(combined) };
	const detected = await detectTailscaleFunnel({ ...opts, localPort });
	if (detected) return { ok: true, url: detected, method: "tailscale_funnel" };
	const match = TS_NET_URL_RE.exec(combined.replace(ANSI_RE, ""));
	if (match) {
		try {
			const safe = assertSafeRemoteOrigin(match[0], { allowLoopback: opts?.allowLoopback ?? false, label: "Tailscale Funnel 주소" });
			activeFunnelUrl = safe;
			return { ok: true, url: safe, method: "tailscale_funnel" };
		} catch (err) { void err; }
	}
	return { ok: false, code: "funnel_url_not_found", error: "Tailscale Funnel 주소를 확인하지 못했어요", detail: sanitizeDetail(combined) };
}

function drainStreamQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): void {
	void (async () => {
		try {
			while (!(await reader.read()).done) {}
		} catch (err) { void err; } finally {
			try { reader.releaseLock(); } catch (err) { void err; }
		}
	})();
}

function scheduleQuickReconnect(opts?: AutoTunnelDeps): void {
	if (manualStop || reconnectAttempts >= MAX_QUICK_RECONNECTS || !validLocalPort(lastQuickPort)) return;
	clearReconnectTimer();
	reconnectAttempts++;
	const baseMs = Math.max(1, opts?.reconnectBaseMs ?? QUICK_RECONNECT_BASE_MS);
	const delayMs = Math.min(QUICK_RECONNECT_MAX_MS, baseMs * 2 ** (reconnectAttempts - 1));
	reconnectTimer = setTimeout(() => {
		reconnectTimer = undefined;
		if (manualStop) return;
		void startQuickTunnelCore(lastQuickPort, opts).then(res => {
			if (manualStop) return;
			if (res.ok) notifyTunnelListener(res.url, "quick_tunnel");
			else scheduleQuickReconnect(opts);
		});
	}, delayMs);
	if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
}

export async function startQuickTunnel(localPort: number, opts?: AutoTunnelDeps): Promise<AutoTunnelResult> {
	if (!validLocalPort(localPort)) return { ok: false, code: "invalid_port", error: "로컬 포트 번호가 올바르지 않아요" };
	if ((opts?.entryCheckDisabled ?? !entryCheckOn()) === true) {
		return { ok: false, code: "entry_check_disabled", error: "입구 검사(entry_check)가 꺼져 있어 안전을 위해 Quick Tunnel을 시작할 수 없어요" };
	}
	const live = quickTunnelUrl();
	if (live) return { ok: true, url: live, method: "quick_tunnel" };
	if (pendingQuickStart) return pendingQuickStart;
	clearReconnectTimer();
	manualStop = false;
	lastQuickPort = localPort;
	lastQuickStartedAt = Date.now();
	reconnectAttempts = 0;
	const promise = startQuickTunnelCore(localPort, opts).finally(() => {
		if (pendingQuickStart === promise) pendingQuickStart = undefined;
	});
	pendingQuickStart = promise;
	return promise;
}

async function startQuickTunnelCore(localPort: number, opts?: AutoTunnelDeps): Promise<AutoTunnelResult> {
	const env = opts?.env ?? process.env;
	if (!opts?.spawn && isTestNoDeps(env)) return { ok: false, code: "test_disabled", error: "테스트 환경에서는 외부 터널을 실행하지 않아요" };
	const bin = findCloudflaredBin(opts);
	if (!bin) return { ok: false, code: "cloudflared_missing", error: "cloudflared를 찾을 수 없어요. `brew install cloudflared` 로 설치해 주세요" };
	const argv = [bin, "tunnel", "--url", `http://127.0.0.1:${localPort}`, "--no-autoupdate"];
	let proc: QuickTunnelProc;
	try {
		proc = opts?.spawn ? opts.spawn(argv) : Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", killSignal: "SIGTERM" });
	} catch (err) {
		return { ok: false, code: "quick_tunnel_spawn_failed", error: "Quick Tunnel을 시작하지 못했어요", detail: sanitizeDetail(err instanceof Error ? err.message : String(err)) };
	}

	pendingQuickProc = proc;
	const timeoutMs = opts?.timeoutMs ?? TUNNEL_START_MS;
	const streams: ReadableStream<Uint8Array>[] = [];
	if (proc.stderr instanceof ReadableStream) streams.push(proc.stderr);
	if (proc.stdout instanceof ReadableStream) streams.push(proc.stdout);

	let settled = false;
	let logTail = "";
	const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];

	return await new Promise<AutoTunnelResult>(resolve => {
		const finish = (result: AutoTunnelResult, keepProc: boolean) => {
			if (settled) return;
			settled = true;
			if (pendingQuickProc === proc) pendingQuickProc = undefined;
			clearTimeout(timer);
			if (keepProc) {
				for (const r of readers) drainStreamQuietly(r);
			} else {
				try { proc.kill(); } catch (err) { void err; }
				for (const r of readers) void r.cancel().catch(err => { void err; });
			}
			resolve(result);
		};

		const timer = setTimeout(() => {
			finish({ ok: false, code: "quick_tunnel_timeout", error: "자동 터널 주소 생성 시간이 초과됐어요. 잠시 후 다시 시도해 주세요", ...(logTail ? { detail: sanitizeDetail(logTail) } : {}) }, false);
		}, timeoutMs);
		if (typeof timer.unref === "function") timer.unref();

		const onChunkText = (chunkText: string) => {
			if (settled) return;
			if (manualStop) { finish({ ok: false, code: "quick_tunnel_stopped", error: "자동 터널이 중지됐어요" }, false); return; }
			logTail = `${logTail}${chunkText}`.slice(-2000);
			const match = TRYCF_URL_RE.exec(logTail.replace(ANSI_RE, ""));
			if (!match) return;
			try {
				const safe = assertSafeRemoteOrigin(match[0], { allowLoopback: false, label: "Quick Tunnel 주소" });
				activeQuickProc = proc;
				activeQuickUrl = safe;
				lastQuickStartedAt = Date.now();
				void proc.exited.then(() => {
					if (activeQuickProc !== proc) return;
					activeQuickProc = undefined;
					activeQuickUrl = undefined;
					if (manualStop || opts?.autoReconnect === false || (isTestNoDeps(env) && opts?.autoReconnect !== true)) return;
					if (Date.now() - lastQuickStartedAt > QUICK_HEALTHY_RESET_MS) reconnectAttempts = 0;
					scheduleQuickReconnect(opts);
				});
				finish({ ok: true, url: safe, method: "quick_tunnel" }, true);
			} catch (err) { void err; }
		};

		for (const stream of streams) {
			const reader = stream.getReader();
			readers.push(reader);
			void (async () => {
				const decoder = new TextDecoder();
				try {
					while (!settled) {
						const { done, value } = await reader.read();
						if (done) break;
						if (value) onChunkText(decoder.decode(value, { stream: true }));
					}
				} catch (err) { void err; }
			})();
		}

		void proc.exited.then(code => {
			if (settled) return;
			finish({ ok: false, code: "quick_tunnel_exited", error: `Quick Tunnel이 예기치 않게 종료됐어요 (코드 ${code})`, ...(logTail ? { detail: sanitizeDetail(logTail) } : {}) }, false);
		});
	});
}

export async function autoConnectNetwork(opts: AutoConnectOpts): Promise<AutoConnectResult> {
	const existingDirect = autoDirectUrl({ dataDir: opts.dataDir, ...opts.directOpts });
	if (existingDirect) return { ok: true, status: 200, url: existingDirect, method: "direct", detail: "existing_public_url" };
	const liveTunnel = activeAutoTunnelUrl();
	const liveMethod = activeAutoTunnelMethod();
	if (liveTunnel && liveMethod) return { ok: true, status: 200, url: liveTunnel, method: liveMethod };

	let funnelError: string | undefined;
	if (findTailscaleBin(opts)) {
		const funnel = await enableTailscaleFunnel(opts.localPort, opts);
		if (funnel.ok) return { ok: true, status: 200, url: funnel.url, method: "tailscale_funnel" };
		funnelError = funnel.detail || funnel.error;
	}
	if (findCloudflaredBin(opts)) {
		const quick = await startQuickTunnel(opts.localPort, opts);
		if (quick.ok) return { ok: true, status: 200, url: quick.url, method: "quick_tunnel" };
		return { ok: false, status: quick.code === "entry_check_disabled" ? 403 : 502, code: quick.code, error: quick.error, ...(quick.detail ? { detail: quick.detail } : {}) };
	}
	return {
		ok: false,
		status: 412,
		code: "tunnel_tool_missing",
		error: "자동 연결 도구(cloudflared 또는 Tailscale)를 찾을 수 없어요. `brew install cloudflared` 후 다시 시도해 주세요",
		installHint: INSTALL_HINT,
		...(funnelError ? { detail: funnelError } : {}),
	};
}

export async function autoBootNetworkIfNeeded(
	opts: AutoConnectOpts & { hasActiveContacts: boolean },
): Promise<AutoConnectResult | { ok: false; skipped: true }> {
	if (!opts.hasActiveContacts) return { ok: false, skipped: true };
	const accessMode = opts.webAccessMode ?? cfg.web?.access;
	if (accessMode === "local") return { ok: false, skipped: true };
	const settings = loadNetSettings(opts.dataDir);
	if (opts.autoTunnel !== true && settings.autoTunnel !== true) return { ok: false, skipped: true };
	if (settings.directUrl || settings.relayUrl) return { ok: false, skipped: true };
	if (!opts.spawn && !opts.exec && isTestNoDeps(opts.env ?? process.env)) return { ok: false, skipped: true };
	if (autoDirectUrl({ dataDir: opts.dataDir, ...opts.directOpts })) return { ok: false, skipped: true };
	const res = await autoConnectNetwork(opts);
	if (res.ok && res.method !== "direct") notifyTunnelListener(res.url, res.method);
	return res;
}

export function diagnoseNetworkReadiness(
	opts: {
		effectiveDirectUrl?: string;
		effectiveRelayUrl?: string;
		directSource?: string;
		meshHelperCount?: number;
	} & Pick<AutoTunnelDeps, "env" | "which">,
): NetReadiness {
	const hasTailscale = Boolean(findTailscaleBin(opts));
	const hasCloudflared = Boolean(findCloudflaredBin(opts));
	const hasMeshHelper = (opts.meshHelperCount ?? 0) > 0;
	const direct = (opts.effectiveDirectUrl ?? "").trim();
	const relay = (opts.effectiveRelayUrl ?? "").trim();
	let directHost = "";
	if (direct) {
		try { directHost = new URL(direct).hostname.toLowerCase().replace(/\.+$/, ""); } catch (err) { void err; }
	}
	if (opts.directSource === "tunnel" || directHost === "trycloudflare.com" || directHost.endsWith(".trycloudflare.com")) {
		return { ready: true, method: "quick_tunnel", label: "무계정 퀵 터널", hasTailscale, hasCloudflared, hasMeshHelper };
	}
	if (opts.directSource === "funnel" || directHost === "ts.net" || directHost.endsWith(".ts.net")) {
		return { ready: true, method: "tailscale_funnel", label: "Tailscale Funnel", hasTailscale, hasCloudflared, hasMeshHelper };
	}
	if (direct) return { ready: true, method: "direct", label: "직접 연결", hasTailscale, hasCloudflared, hasMeshHelper };
	if (relay) return { ready: true, method: "relay", label: "내 릴레이", hasTailscale, hasCloudflared, hasMeshHelper };
	if (hasMeshHelper) return { ready: true, method: "mesh", label: "피어 메쉬 중계", hasTailscale, hasCloudflared, hasMeshHelper };
	return {
		ready: false,
		method: "none",
		label: "연결 준비 필요",
		hasTailscale,
		hasCloudflared,
		hasMeshHelper,
		...(!hasTailscale && !hasCloudflared ? { installHint: INSTALL_HINT } : {}),
	};
}

registerAutoTunnelUrlProvider(() => activeAutoTunnelUrl());

function gfMul(a: number, b: number): number {
	if (a === 0 || b === 0) return 0;
	return GF_EXP[(GF_LOG[a]! + GF_LOG[b]!) % 255]!;
}

function rsGenerator(degree: number): Uint8Array {
	let poly = new Uint8Array([1]);
	for (let i = 0; i < degree; i++) {
		const next = new Uint8Array(poly.length + 1);
		const factor = GF_EXP[i]!;
		for (let j = 0; j < poly.length; j++) {
			next[j] = next[j]! ^ poly[j]!;
			next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
		}
		poly = next;
	}
	return poly;
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
	const gen = rsGenerator(ecLen);
	const rem = new Uint8Array(ecLen);
	for (let i = 0; i < data.length; i++) {
		const factor = data[i]! ^ rem[0]!;
		rem.copyWithin(0, 1);
		rem[ecLen - 1] = 0;
		if (factor !== 0) {
			for (let j = 0; j < ecLen; j++) {
				rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
			}
		}
	}
	return rem;
}

function selectQrSpec(byteLen: number): QrVersionSpec {
	for (const spec of QR_SPECS) {
		const totalData = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
		const headerBits = spec.version <= 9 ? 12 : 20;
		const cap = Math.floor((totalData * 8 - headerBits) / 8);
		if (byteLen <= cap) return spec;
	}
	throw new Error("QR payload exceeds maximum supported length");
}

function encodeDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
	const totalData = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
	const bits: number[] = [];
	const pushBits = (val: number, len: number) => {
		for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
	};
	pushBits(0b0100, 4);
	pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
	for (const b of bytes) pushBits(b, 8);
	const maxBits = totalData * 8;
	const term = Math.min(4, maxBits - bits.length);
	for (let i = 0; i < term; i++) bits.push(0);
	while (bits.length % 8 !== 0) bits.push(0);
	const out = new Uint8Array(totalData);
	let idx = 0;
	for (let i = 0; i < bits.length; i += 8) {
		let v = 0;
		for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]!;
		out[idx++] = v;
	}
	let pad = 0;
	while (idx < totalData) {
		out[idx++] = pad % 2 === 0 ? 0xec : 0x11;
		pad++;
	}
	return out;
}

function buildFinalCodewords(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
	const dataBlocks: Uint8Array[] = [];
	const ecBlocks: Uint8Array[] = [];
	let offset = 0;
	for (let i = 0; i < spec.g1Blocks; i++) {
		const block = data.slice(offset, offset + spec.g1Data);
		offset += spec.g1Data;
		dataBlocks.push(block);
		ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
	}
	for (let i = 0; i < spec.g2Blocks; i++) {
		const block = data.slice(offset, offset + spec.g2Data);
		offset += spec.g2Data;
		dataBlocks.push(block);
		ecBlocks.push(rsRemainder(block, spec.ecPerBlock));
	}
	const maxData = Math.max(spec.g1Data, spec.g2Data);
	const out: number[] = [];
	for (let col = 0; col < maxData; col++) {
		for (const blk of dataBlocks) if (col < blk.length) out.push(blk[col]!);
	}
	for (let col = 0; col < spec.ecPerBlock; col++) {
		for (const blk of ecBlocks) out.push(blk[col]!);
	}
	return new Uint8Array(out);
}

function qrFormatBits(mask: number): number {
	const data = (1 << 3) | (mask & 7);
	let rem = data << 10;
	for (let i = 14; i >= 10; i--) {
		if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
	}
	return ((data << 10) | rem) ^ 0x5412;
}

function qrVersionBits(version: number): number {
	let rem = version << 12;
	for (let i = 17; i >= 12; i--) {
		if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
	}
	return (version << 12) | rem;
}

function qrMaskBit(mask: number, r: number, c: number): boolean {
	switch (mask) {
		case 0: return (r + c) % 2 === 0;
		case 1: return r % 2 === 0;
		case 2: return c % 3 === 0;
		case 3: return (r + c) % 3 === 0;
		case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
		case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
		case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
		default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
	}
}

function writeFormatModules(grid: Uint8Array, n: number, mask: number): void {
	const bits = qrFormatBits(mask);
	const topLeft: readonly [number, number][] = [
		[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
		[7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
	];
	for (let i = 0; i < 15; i++) {
		const bit = (bits >>> (14 - i)) & 1;
		const [r1, c1] = topLeft[i]!;
		grid[r1 * n + c1] = bit;
		if (i < 7) grid[(n - 1 - i) * n + 8] = bit;
		else grid[8 * n + (n - 15 + i)] = bit;
	}
}

function qrPenalty(grid: Uint8Array, n: number): number {
	let score = 0;
	const runScore = (len: number) => (len >= 5 ? 3 + (len - 5) : 0);
	for (let r = 0; r < n; r++) {
		let hRun = 1;
		let vRun = 1;
		for (let c = 1; c < n; c++) {
			if (grid[r * n + c] === grid[r * n + c - 1]) hRun++;
			else { score += runScore(hRun); hRun = 1; }
			if (grid[c * n + r] === grid[(c - 1) * n + r]) vRun++;
			else { score += runScore(vRun); vRun = 1; }
		}
		score += runScore(hRun) + runScore(vRun);
	}
	for (let r = 0; r < n - 1; r++) {
		for (let c = 0; c < n - 1; c++) {
			const v = grid[r * n + c]!;
			if (v === grid[r * n + c + 1] && v === grid[(r + 1) * n + c] && v === grid[(r + 1) * n + c + 1]) score += 3;
		}
	}
	let dark = 0;
	for (let i = 0; i < grid.length; i++) if (grid[i]) dark++;
	score += Math.floor(Math.abs((dark * 100) / grid.length - 50) / 5) * 10;
	return score;
}

export function encodeQrMatrix(text: string): { size: number; version: number; modules: Uint8Array } {
	const bytes = new TextEncoder().encode(text);
	const spec = selectQrSpec(bytes.length);
	const n = spec.version * 4 + 17;
	const grid = new Uint8Array(n * n);
	const fnMask = new Uint8Array(n * n);
	const setFn = (r: number, c: number, dark: boolean) => {
		if (r < 0 || c < 0 || r >= n || c >= n) return;
		grid[r * n + c] = dark ? 1 : 0;
		fnMask[r * n + c] = 1;
	};
	const placeFinder = (top: number, left: number) => {
		for (let dr = -1; dr <= 7; dr++) {
			for (let dc = -1; dc <= 7; dc++) {
				const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
				const edge = dr === 0 || dr === 6 || dc === 0 || dc === 6;
				const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
				setFn(top + dr, left + dc, inBox && (edge || core));
			}
		}
	};
	placeFinder(0, 0);
	placeFinder(0, n - 7);
	placeFinder(n - 7, 0);
	for (let i = 8; i < n - 8; i++) { setFn(6, i, i % 2 === 0); setFn(i, 6, i % 2 === 0); }
	setFn(spec.version * 4 + 9, 8, true);
	for (const r of spec.align) {
		for (const c of spec.align) {
			if ((r <= 8 && c <= 8) || (r <= 8 && c >= n - 8) || (r >= n - 8 && c <= 8)) continue;
			for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
		}
	}
	for (let i = 0; i <= 8; i++) if (i !== 6) { setFn(8, i, false); setFn(i, 8, false); }
	for (let i = n - 8; i < n; i++) setFn(8, i, false);
	for (let i = n - 7; i < n; i++) setFn(i, 8, false);
	if (spec.version >= 7) {
		const vBits = qrVersionBits(spec.version);
		for (let i = 0; i < 18; i++) {
			const dark = Boolean((vBits >>> i) & 1);
			const a = Math.floor(i / 3);
			const b = n - 11 + (i % 3);
			setFn(b, a, dark);
			setFn(a, b, dark);
		}
	}
	const codewords = buildFinalCodewords(encodeDataCodewords(bytes, spec), spec);
	let bitIdx = 0;
	const totalBits = codewords.length * 8;
	let upward = true;
	for (let right = n - 1; right >= 1; right -= 2) {
		if (right === 6) right--;
		for (let step = 0; step < n; step++) {
			const r = upward ? n - 1 - step : step;
			for (let dx = 0; dx < 2; dx++) {
				const c = right - dx;
				if (fnMask[r * n + c]) continue;
				grid[r * n + c] = bitIdx < totalBits ? (codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1 : 0;
				bitIdx++;
			}
		}
		upward = !upward;
	}
	let bestScore = Number.POSITIVE_INFINITY;
	let bestGrid = grid;
	for (let mask = 0; mask < 8; mask++) {
		const cand = grid.slice();
		for (let r = 0; r < n; r++) {
			for (let c = 0; c < n; c++) if (!fnMask[r * n + c] && qrMaskBit(mask, r, c)) cand[r * n + c] = cand[r * n + c]! ^ 1;
		}
		writeFormatModules(cand, n, mask);
		const score = qrPenalty(cand, n);
		if (score < bestScore) { bestScore = score; bestGrid = cand; }
	}
	return { size: n, version: spec.version, modules: bestGrid };
}

export function renderQrSvg(text: string): string {
	const { size, modules } = encodeQrMatrix(text);
	const quiet = 4;
	const total = size + quiet * 2;
	const parts: string[] = [];
	for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (modules[r * size + c]) parts.push(`M${c + quiet} ${r + quiet}h1v1h-1z`);
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${total}" height="${total}" role="img" aria-label="QR Code" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path fill="#000" d="${parts.join("")}"/></svg>`;
}
