import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cfg } from "./config.ts";
import {
	autoBootNetworkIfNeeded,
	autoConnectNetwork,
	detectTailscaleFunnel,
	diagnoseNetworkReadiness,
	enableTailscaleFunnel,
	encodeQrMatrix,
	quickTunnelHost,
	quickTunnelUrl,
	renderQrSvg,
	setAutoTunnelListener,
	startQuickTunnel,
	stopQuickTunnel,
	type NetReadiness,
	type QuickTunnelProc,
} from "./net-auto-tunnel.ts";
import { createInvite, resolveEffectiveNetSettings, saveNetSettings } from "./net-contacts.ts";
import { advance, flush } from "./runtime/test-clock.ts";
import { setWebBase, webBase } from "./weblink.ts";

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "dotz-net-auto-"));
}

function makeFakeTunnelProc(lines: string[], opts?: { delayMs?: number; exitAfterMs?: number; exitCode?: number }): {
	proc: QuickTunnelProc;
	killed: () => boolean;
} {
	let isKilled = false;
	let exitCode: number | null = null;
	let resolveExit!: (code: number) => void;
	const exited = new Promise<number>(res => {
		resolveExit = code => {
			if (exitCode === null) {
				exitCode = code;
				res(code);
			}
		};
	});
	const enc = new TextEncoder();
	const stderr = new ReadableStream<Uint8Array>({
		start(ctrl) {
			const emit = () => {
				for (const line of lines) ctrl.enqueue(enc.encode(`${line}\n`));
				if (opts?.exitAfterMs !== undefined) {
					setTimeout(() => {
						try {
							ctrl.close();
						} catch (err) {
							void err;
						}
						resolveExit(opts.exitCode ?? 1);
					}, opts.exitAfterMs);
				}
			};
			if (opts?.delayMs) setTimeout(emit, opts.delayMs);
			else emit();
		},
	});
	const proc: QuickTunnelProc = {
		stderr,
		stdout: null,
		get exitCode() {
			return exitCode;
		},
		exited,
		kill() {
			isKilled = true;
			resolveExit(0);
		},
	};
	return { proc, killed: () => isKilled };
}

afterEach(async () => {
	setAutoTunnelListener(undefined);
	await stopQuickTunnel();
});

test("Tier 1: autoConnectNetwork prefers existing public URL without invoking tailscale or cloudflared", async () => {
	const dir = makeTempDir();
	let execCalls = 0;
	let spawnCalls = 0;
	try {
		const res = await autoConnectNetwork({
			dataDir: dir,
			localPort: 7420,
			directOpts: { webBaseUrl: "https://existing.example.com/" },
			which: () => "/usr/local/bin/mock",
			exec: async () => {
				execCalls++;
				return { code: 0, stdout: "", stderr: "", timedOut: false };
			},
			spawn: () => {
				spawnCalls++;
				return makeFakeTunnelProc([]).proc;
			},
		});
		expect(res).toEqual({
			ok: true,
			status: 200,
			url: "https://existing.example.com",
			method: "direct",
			detail: "existing_public_url",
		});
		expect(execCalls).toBe(0);
		expect(spawnCalls).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Tier 2: Tailscale Funnel detects & enables scoped /api/net origin and reflects immediately in resolveEffectiveNetSettings", async () => {
	const dir = makeTempDir();
	const prevWebBase = webBase();
	setWebBase(undefined);
	const seenArgvs: (readonly string[])[] = [];
	let funnelOn = false;
	const funnelJson = JSON.stringify({
		TCP: { "443": { HTTPS: true } },
		Web: {
			"demo-node.tail0001.ts.net:443": {
				Handlers: { "/api/net": { Proxy: "http://127.0.0.1:7420/api/net" } },
			},
		},
		AllowFunnel: { "demo-node.tail0001.ts.net:443": true },
	});
	try {
		const res = await autoConnectNetwork({
			dataDir: dir,
			localPort: 7420,
			directOpts: { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" },
			which: bin => (bin === "tailscale" ? "/usr/local/bin/tailscale" : null),
			exec: async argv => {
				seenArgvs.push(argv);
				if (argv[1] === "funnel" && argv[2] === "status") {
					return { code: 0, stdout: funnelOn ? funnelJson : "{}", stderr: "", timedOut: false };
				}
				if (argv[1] === "serve" && argv[2] === "status") {
					return { code: 0, stdout: "{}", stderr: "", timedOut: false };
				}
				if (argv[1] === "funnel" && argv[2] === "--bg") {
					funnelOn = true;
					return { code: 0, stdout: "Available on the internet:\nhttps://demo-node.tail0001.ts.net/api/net\n", stderr: "", timedOut: false };
				}
				return { code: 1, stdout: "", stderr: "unexpected", timedOut: false };
			},
		});
		expect(res).toEqual({
			ok: true,
			status: 200,
			url: "https://demo-node.tail0001.ts.net",
			method: "tailscale_funnel",
		});
		expect(seenArgvs).toContainEqual([
			"/usr/local/bin/tailscale",
			"funnel",
			"--bg",
			"--https=443",
			"--set-path=/api/net",
			"http://127.0.0.1:7420/api/net",
		]);
		const eff = resolveEffectiveNetSettings(dir, { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" });
		expect(eff.ready).toBe(true);
		expect(eff.directSource).toBe("auto");
		expect(eff.effectiveDirectUrl).toBe("https://demo-node.tail0001.ts.net");

		const detected = await detectTailscaleFunnel({
			which: bin => (bin === "tailscale" ? "/usr/local/bin/tailscale" : null),
			exec: async () => ({ code: 0, stdout: funnelJson, stderr: "", timedOut: false }),
		});
		expect(detected).toBe("https://demo-node.tail0001.ts.net");
	} finally {
		setWebBase(prevWebBase);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Tier 3: Accountless Cloudflare Quick Tunnel falls back when Funnel fails, reflects in settings/invites, and cleans up on stop", async () => {
	const dir = makeTempDir();
	const prevWebBase = webBase();
	setWebBase(undefined);
	let seenSpawnArgv: string[] = [];
	const fake = makeFakeTunnelProc([
		"2026-12-26T00:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...",
		"2026-12-26T00:00:01Z INF +----------------------------------------------------------------+",
		"2026-12-26T00:00:01Z INF |  https://warm-pine-1234.trycloudflare.com                      |",
	]);
	try {
		const res = await autoConnectNetwork({
			dataDir: dir,
			localPort: 7420,
			directOpts: { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" },
			which: bin => (bin === "tailscale" ? "/usr/local/bin/tailscale" : bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
			exec: async () => ({ code: 1, stdout: "", stderr: "Funnel not enabled", timedOut: false }),
			spawn: argv => {
				seenSpawnArgv = argv;
				return fake.proc;
			},
		});
		expect(res).toEqual({
			ok: true,
			status: 200,
			url: "https://warm-pine-1234.trycloudflare.com",
			method: "quick_tunnel",
		});
		expect(seenSpawnArgv).toEqual([
			"/usr/local/bin/cloudflared",
			"tunnel",
			"--url",
			"http://127.0.0.1:7420",
			"--no-autoupdate",
		]);
		expect(quickTunnelUrl()).toBe("https://warm-pine-1234.trycloudflare.com");
		expect(quickTunnelHost()).toBe("warm-pine-1234.trycloudflare.com");

		const eff = resolveEffectiveNetSettings(dir, { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" });
		expect(eff.ready).toBe(true);
		expect(eff.effectiveDirectUrl).toBe("https://warm-pine-1234.trycloudflare.com");
		expect(eff.directSource).toBe("auto");

		const { invite } = createInvite(dir);
		expect(invite.profile.endpoints.directUrl).toBe("https://warm-pine-1234.trycloudflare.com");

		await stopQuickTunnel();
		expect(fake.killed()).toBe(true);
		expect(quickTunnelUrl()).toBeUndefined();
		expect(quickTunnelHost()).toBe("");
	} finally {
		setWebBase(prevWebBase);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("autoConnectNetwork returns actionable installHint when no tunnel tools are installed, and test guards block unmocked spawns", async () => {
	const dir = makeTempDir();
	try {
		const missing = await autoConnectNetwork({
			dataDir: dir,
			localPort: 7420,
			directOpts: { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" },
			env: { DOTZ_TAILSCALE_BIN: "", DOTZ_CLOUDFLARED_BIN: "" },
			which: () => null,
		});
		expect(missing.ok).toBe(false);
		if (!missing.ok) {
			expect(missing.status).toBe(412);
			expect(missing.code).toBe("tunnel_tool_missing");
			expect(missing.installHint).toBe("brew install cloudflared");
		}

		const testFunnel = await enableTailscaleFunnel(7420, { env: { NODE_ENV: "test" } });
		expect(testFunnel.ok).toBe(false);
		if (!testFunnel.ok) expect(testFunnel.code).toBe("test_disabled");

		const testQuick = await startQuickTunnel(7420, { env: { DOTZ_TEST_NO_DEPS: "1" } });
		expect(testQuick.ok).toBe(false);
		if (!testQuick.ok) expect(testQuick.code).toBe("test_disabled");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Pure-TS QR encoder & renderQrSvg produce valid ISO QR matrices and SVG for short strings and 400+ byte invite codes", () => {
	const shortMat = encodeQrMatrix("https://example.com");
	expect(shortMat.version).toBe(2);
	expect(shortMat.size).toBe(25);
	const at = (mat: { size: number; modules: Uint8Array }, r: number, c: number) => mat.modules[r * mat.size + c];

	for (const [top, left] of [[0, 0], [0, shortMat.size - 7], [shortMat.size - 7, 0]] as const) {
		for (let i = 0; i < 7; i++) {
			expect(at(shortMat, top, left + i)).toBe(1);
			expect(at(shortMat, top + 6, left + i)).toBe(1);
			expect(at(shortMat, top + i, left)).toBe(1);
			expect(at(shortMat, top + i, left + 6)).toBe(1);
		}
		for (let dr = 2; dr <= 4; dr++) {
			for (let dc = 2; dc <= 4; dc++) {
				expect(at(shortMat, top + dr, left + dc)).toBe(1);
			}
		}
	}
	expect(at(shortMat, shortMat.version * 4 + 9, 8)).toBe(1);
	expect(at(shortMat, 6, 8)).toBe(1);
	expect(at(shortMat, 6, 9)).toBe(0);

	const longInvite = `dotz-invite:v1:${"A".repeat(410)}`;
	const longMat = encodeQrMatrix(longInvite);
	expect(longMat.version).toBeGreaterThanOrEqual(13);
	expect(longMat.size).toBe(longMat.version * 4 + 17);
	const svg = renderQrSvg(longInvite);
	const expectedView = longMat.size + 8;
	expect(svg.startsWith(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${expectedView} ${expectedView}"`)).toBe(true);
	expect(svg).toContain(`<rect width="${expectedView}" height="${expectedView}" fill="#fff"/>`);
	expect(svg).toContain(`<path fill="#000" d="M4 4h1v1h-1z`);
	expect(svg.endsWith("</svg>")).toBe(true);
});

test("diagnoseNetworkReadiness resolves all 6 methods and installHint accurately", () => {
	const noBins = { env: { DOTZ_TAILSCALE_BIN: "", DOTZ_CLOUDFLARED_BIN: "" }, which: () => null };
	const withBoth = {
		env: {},
		which: (bin: string) => (bin === "tailscale" || bin === "cloudflared" ? `/usr/local/bin/${bin}` : null),
	};

	const quickByUrl: NetReadiness = diagnoseNetworkReadiness({
		effectiveDirectUrl: "https://calm-pine-42.trycloudflare.com",
		directSource: "auto",
		...noBins,
	});
	expect(quickByUrl).toEqual({
		ready: true,
		method: "quick_tunnel",
		label: "무계정 퀵 터널",
		hasTailscale: false,
		hasCloudflared: false,
		hasMeshHelper: false,
	});

	const quickBySource = diagnoseNetworkReadiness({ directSource: "tunnel", ...noBins });
	expect(quickBySource.method).toBe("quick_tunnel");
	expect(quickBySource.ready).toBe(true);

	const funnelByUrl = diagnoseNetworkReadiness({
		effectiveDirectUrl: "https://my-mac.tail1234.ts.net",
		directSource: "auto",
		...withBoth,
	});
	expect(funnelByUrl).toEqual({
		ready: true,
		method: "tailscale_funnel",
		label: "Tailscale Funnel",
		hasTailscale: true,
		hasCloudflared: true,
		hasMeshHelper: false,
	});

	const funnelBySource = diagnoseNetworkReadiness({ directSource: "funnel", ...noBins });
	expect(funnelBySource.method).toBe("tailscale_funnel");
	expect(funnelBySource.label).toBe("Tailscale Funnel");

	const direct = diagnoseNetworkReadiness({
		effectiveDirectUrl: "https://dotz.example.com",
		directSource: "manual",
		...noBins,
	});
	expect(direct).toEqual({
		ready: true,
		method: "direct",
		label: "직접 연결",
		hasTailscale: false,
		hasCloudflared: false,
		hasMeshHelper: false,
	});

	const relay = diagnoseNetworkReadiness({
		effectiveRelayUrl: "https://dotz-net-relay.demo.workers.dev",
		...noBins,
	});
	expect(relay).toEqual({
		ready: true,
		method: "relay",
		label: "내 릴레이",
		hasTailscale: false,
		hasCloudflared: false,
		hasMeshHelper: false,
	});

	const mesh = diagnoseNetworkReadiness({
		meshHelperCount: 2,
		...noBins,
	});
	expect(mesh).toEqual({
		ready: true,
		method: "mesh",
		label: "피어 메쉬 중계",
		hasTailscale: false,
		hasCloudflared: false,
		hasMeshHelper: true,
	});

	const noneMissing = diagnoseNetworkReadiness({ ...noBins });
	expect(noneMissing).toEqual({
		ready: false,
		method: "none",
		label: "연결 준비 필요",
		hasTailscale: false,
		hasCloudflared: false,
		hasMeshHelper: false,
		installHint: "brew install cloudflared",
	});

	const noneHasTool = diagnoseNetworkReadiness({
		env: {},
		which: (bin: string) => (bin === "cloudflared" ? "/opt/homebrew/bin/cloudflared" : null),
	});
	expect(noneHasTool).toEqual({
		ready: false,
		method: "none",
		label: "연결 준비 필요",
		hasTailscale: false,
		hasCloudflared: true,
		hasMeshHelper: false,
	});
	expect(noneHasTool.installHint).toBeUndefined();
});

test("Quick Tunnel unexpected exit triggers bounded auto-reconnect, invokes setAutoTunnelListener, and stopQuickTunnel cancels cleanly", async () => {
	const received: Array<{ url: string; method: string }> = [];
	setAutoTunnelListener(ev => { received.push(ev); });

	let spawnCount = 0;
	const firstRes = await startQuickTunnel(7420, {
		which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
		autoReconnect: true,
		reconnectBaseMs: 15,
		spawn: () => {
			spawnCount++;
			if (spawnCount === 1) {
				return makeFakeTunnelProc(["https://first-1001.trycloudflare.com"], { exitAfterMs: 20, exitCode: 1 }).proc;
			}
			return makeFakeTunnelProc(["https://healed-2002.trycloudflare.com"]).proc;
		},
	});
	expect(firstRes).toEqual({ ok: true, url: "https://first-1001.trycloudflare.com", method: "quick_tunnel" });

	await advance(25);
	expect(quickTunnelUrl()).toBeUndefined();
	expect(spawnCount).toBe(1);
	await advance(20);
	await flush();
	expect(spawnCount).toBe(2);
	expect(quickTunnelUrl()).toBe("https://healed-2002.trycloudflare.com");
	expect(received).toEqual([{ url: "https://healed-2002.trycloudflare.com", method: "quick_tunnel" }]);

	await stopQuickTunnel();
	expect(quickTunnelUrl()).toBeUndefined();
	await advance(100);
	expect(spawnCount).toBe(2);

	let cancelSpawns = 0;
	const cancelStart = await startQuickTunnel(7420, {
		which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
		autoReconnect: true,
		reconnectBaseMs: 80,
		spawn: () => {
			cancelSpawns++;
			return makeFakeTunnelProc(["https://cancel-3003.trycloudflare.com"], { exitAfterMs: 10, exitCode: 1 }).proc;
		},
	});
	expect(cancelStart.ok).toBe(true);
	await advance(20);
	await stopQuickTunnel();
	await advance(200);
	expect(cancelSpawns).toBe(1);

	let crashSpawns = 0;
	const boundedStart = await startQuickTunnel(7420, {
		which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
		autoReconnect: true,
		reconnectBaseMs: 10,
		spawn: () => {
			crashSpawns++;
			if (crashSpawns === 1) {
				return makeFakeTunnelProc(["https://cap-4004.trycloudflare.com"], { exitAfterMs: 5, exitCode: 1 }).proc;
			}
			return makeFakeTunnelProc([], { exitAfterMs: 2, exitCode: 1 }).proc;
		},
	});
	expect(boundedStart.ok).toBe(true);
	await advance(1_000);
	await flush();
	expect(crashSpawns).toBe(6);

	let healthySpawns = 0;
	const healthyStart = await startQuickTunnel(7420, {
		which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
		autoReconnect: true,
		reconnectBaseMs: 100,
		spawn: () => {
			healthySpawns++;
			if (healthySpawns === 1) {
				return makeFakeTunnelProc(["https://steady-1.trycloudflare.com"], { exitAfterMs: 5, exitCode: 1 }).proc;
			}
			if (healthySpawns === 2) {
				return makeFakeTunnelProc(["https://steady-2.trycloudflare.com"], { exitAfterMs: 65_000, exitCode: 1 }).proc;
			}
			return makeFakeTunnelProc(["https://steady-3.trycloudflare.com"]).proc;
		},
	});
	expect(healthyStart.ok).toBe(true);
	await advance(110);
	expect(healthySpawns).toBe(2);
	expect(quickTunnelUrl()).toBe("https://steady-2.trycloudflare.com");
	await advance(65_005);
	expect(quickTunnelUrl()).toBeUndefined();
	await advance(105);
	await flush();
	expect(healthySpawns).toBe(3);
	expect(quickTunnelUrl()).toBe("https://steady-3.trycloudflare.com");
});

test("autoBootNetworkIfNeeded skips when unnecessary and notifies listener when booting a tunnel", async () => {
	const dir = makeTempDir();
	const prevWebBase = webBase();
	setWebBase(undefined);
	const events: Array<{ url: string; method: string }> = [];
	setAutoTunnelListener(ev => events.push(ev));
	try {
		const noContacts = await autoBootNetworkIfNeeded({
			dataDir: dir,
			localPort: 7420,
			hasActiveContacts: false,
			directOpts: { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" },
			which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
			spawn: () => makeFakeTunnelProc(["https://never-1.trycloudflare.com"]).proc,
		});
		expect(noContacts).toEqual({ ok: false, skipped: true });

		const testBlocked = await autoBootNetworkIfNeeded({
			dataDir: dir,
			localPort: 7420,
			hasActiveContacts: true,
			env: { DOTZ_TEST_NO_DEPS: "1" },
			directOpts: { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" },
		});
		expect(testBlocked).toEqual({ ok: false, skipped: true });

		const hasPermanent = await autoBootNetworkIfNeeded({
			dataDir: dir,
			localPort: 7420,
			hasActiveContacts: true,
			directOpts: { webBaseUrl: "https://perm.example.com" },
			which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
			spawn: () => makeFakeTunnelProc(["https://never-2.trycloudflare.com"]).proc,
		});
		expect(hasPermanent).toEqual({ ok: false, skipped: true });

		const noOptIn = await autoBootNetworkIfNeeded({
			dataDir: dir,
			localPort: 7420,
			hasActiveContacts: true,
			directOpts: { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" },
			which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
			spawn: () => makeFakeTunnelProc(["https://never-optout.trycloudflare.com"]).proc,
		});
		expect(noOptIn).toEqual({ ok: false, skipped: true });

		const localMode = await autoBootNetworkIfNeeded({
			dataDir: dir,
			localPort: 7420,
			hasActiveContacts: true,
			autoTunnel: true,
			webAccessMode: "local",
			directOpts: { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" },
			which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
			spawn: () => makeFakeTunnelProc(["https://never-local.trycloudflare.com"]).proc,
		});
		expect(localMode).toEqual({ ok: false, skipped: true });

		saveNetSettings(dir, { relayUrl: "https://manual-relay.example.com", autoTunnel: true });
		const hasManualRelay = await autoBootNetworkIfNeeded({
			dataDir: dir,
			localPort: 7420,
			hasActiveContacts: true,
			directOpts: { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" },
			which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
			spawn: () => makeFakeTunnelProc(["https://never-relay.trycloudflare.com"]).proc,
		});
		expect(hasManualRelay).toEqual({ ok: false, skipped: true });
		saveNetSettings(dir, { relayUrl: "" });

		const booted = await autoBootNetworkIfNeeded({
			dataDir: dir,
			localPort: 7420,
			hasActiveContacts: true,
			directOpts: { webBaseUrl: "", cloudflareHostname: "", publicUrl: "" },
			which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
			spawn: () => makeFakeTunnelProc(["https://boot-5005.trycloudflare.com"]).proc,
		});
		expect(booted).toEqual({ ok: true, status: 200, url: "https://boot-5005.trycloudflare.com", method: "quick_tunnel" });
		expect(events).toEqual([{ url: "https://boot-5005.trycloudflare.com", method: "quick_tunnel" }]);
	} finally {
		setWebBase(prevWebBase);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Funnel port-443 busy guard, localPort verification, Quick Tunnel concurrency/SIGKILL/entryCheck, and URL hostname parsing", async () => {
	const busyServeJson = JSON.stringify({
		Web: {
			"demo.tail.ts.net:443": {
				Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } },
			},
		},
	});
	const busyRes = await enableTailscaleFunnel(7420, {
		which: bin => (bin === "tailscale" ? "/usr/local/bin/tailscale" : null),
		exec: async argv => {
			if (argv[1] === "funnel" && argv[2] === "status") return { code: 0, stdout: "{}", stderr: "", timedOut: false };
			if (argv[1] === "serve" && argv[2] === "status") return { code: 0, stdout: busyServeJson, stderr: "", timedOut: false };
			throw new Error("funnel --bg must not run when port 443 has unrelated handlers");
		},
	});
	expect(busyRes.ok).toBe(false);
	if (!busyRes.ok) expect(busyRes.code).toBe("funnel_port_busy");

	const otherPortFunnel = JSON.stringify({
		AllowFunnel: { "demo.tail.ts.net:443": true },
		Web: {
			"demo.tail.ts.net:443": {
				Handlers: { "/api/net": { Proxy: "http://127.0.0.1:9999/api/net" } },
			},
		},
	});
	const wrongPortDetected = await detectTailscaleFunnel({
		localPort: 7420,
		which: bin => (bin === "tailscale" ? "/usr/local/bin/tailscale" : null),
		exec: async () => ({ code: 0, stdout: otherPortFunnel, stderr: "", timedOut: false }),
	});
	expect(wrongPortDetected).toBeUndefined();

	const disabledQuick = await startQuickTunnel(7420, {
		entryCheckDisabled: true,
		which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
		spawn: () => { throw new Error("must not spawn when entry_check is disabled"); },
	});
	expect(disabledQuick.ok).toBe(false);
	if (!disabledQuick.ok) expect(disabledQuick.code).toBe("entry_check_disabled");

	let spawnCalls = 0;
	let releaseOutput!: () => void;
	const signals: Array<string | number | undefined> = [];
	const slowProc = (): QuickTunnelProc => {
		let exitCode: number | null = null;
		let resolveExit!: (code: number) => void;
		const exited = new Promise<number>(res => {
			resolveExit = code => {
				if (exitCode === null) { exitCode = code; res(code); }
			};
		});
		const enc = new TextEncoder();
		const stderr = new ReadableStream<Uint8Array>({
			start(ctrl) {
				releaseOutput = () => {
					ctrl.enqueue(enc.encode("https://mutex-7777.trycloudflare.com\n"));
				};
			},
		});
		return {
			stderr,
			stdout: null,
			get exitCode() { return exitCode; },
			exited,
			kill(sig) {
				signals.push(sig);
				if (sig === "SIGKILL") resolveExit(137);
			},
		};
	};
	const p1 = startQuickTunnel(7420, {
		which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
		spawn: () => { spawnCalls++; return slowProc(); },
	});
	const p2 = startQuickTunnel(7420, {
		which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
		spawn: () => { spawnCalls++; return slowProc(); },
	});
	releaseOutput();
	const [r1, r2] = await Promise.all([p1, p2]);
	expect(spawnCalls).toBe(1);
	expect(r1).toEqual({ ok: true, url: "https://mutex-7777.trycloudflare.com", method: "quick_tunnel" });
	expect(r2).toEqual(r1);

	const stopPromise = stopQuickTunnel({ killGraceMs: 25 });
	await advance(30);
	await stopPromise;
	expect(signals).toEqual(["SIGTERM", "SIGKILL"]);

	const noBins = { env: { DOTZ_TAILSCALE_BIN: "", DOTZ_CLOUDFLARED_BIN: "" }, which: () => null };
	expect(diagnoseNetworkReadiness({ effectiveDirectUrl: "https://evil.example/trycloudflare.com", ...noBins }).method).toBe("direct");
	expect(diagnoseNetworkReadiness({ effectiveDirectUrl: "https://evil.example/.ts.net", ...noBins }).method).toBe("direct");
});

test("startQuickTunnel defaults entryCheckDisabled from entryCheckOn(), and enableTailscaleFunnel guards TCP:443 and fails closed on status errors", async () => {
	const prevEntryCheck = (cfg.web as { entry_check?: boolean }).entry_check;
	(cfg.web as { entry_check?: boolean }).entry_check = false;
	try {
		const blockedByCfg = await startQuickTunnel(7420, {
			which: bin => (bin === "cloudflared" ? "/usr/local/bin/cloudflared" : null),
			spawn: () => { throw new Error("must not spawn when cfg.web.entry_check is false"); },
		});
		expect(blockedByCfg.ok).toBe(false);
		if (!blockedByCfg.ok) expect(blockedByCfg.code).toBe("entry_check_disabled");
	} finally {
		if (prevEntryCheck === undefined) delete (cfg.web as { entry_check?: boolean }).entry_check;
		else (cfg.web as { entry_check?: boolean }).entry_check = prevEntryCheck;
	}

	const tcpBusyRes = await enableTailscaleFunnel(7420, {
		which: bin => (bin === "tailscale" ? "/usr/local/bin/tailscale" : null),
		exec: async argv => {
			if (argv[1] === "funnel" && argv[2] === "status") return { code: 0, stdout: "{}", stderr: "", timedOut: false };
			if (argv[1] === "serve" && argv[2] === "status") {
				return { code: 0, stdout: JSON.stringify({ TCP: { "443": { TCPForward: "127.0.0.1:8443" } } }), stderr: "", timedOut: false };
			}
			throw new Error("funnel --bg must not run when TCP:443 is busy");
		},
	});
	expect(tcpBusyRes.ok).toBe(false);
	if (!tcpBusyRes.ok) expect(tcpBusyRes.code).toBe("funnel_port_busy");

	const funnelStatusFail = await enableTailscaleFunnel(7420, {
		which: bin => (bin === "tailscale" ? "/usr/local/bin/tailscale" : null),
		exec: async argv => {
			if (argv[1] === "funnel" && argv[2] === "status") return { code: 1, stdout: "", stderr: "daemon down", timedOut: false };
			throw new Error("must fail closed before enabling funnel");
		},
	});
	expect(funnelStatusFail.ok).toBe(false);
	if (!funnelStatusFail.ok) expect(funnelStatusFail.code).toBe("funnel_status_unavailable");

	const serveStatusBadJson = await enableTailscaleFunnel(7420, {
		which: bin => (bin === "tailscale" ? "/usr/local/bin/tailscale" : null),
		exec: async argv => {
			if (argv[1] === "funnel" && argv[2] === "status") return { code: 0, stdout: "{}", stderr: "", timedOut: false };
			if (argv[1] === "serve" && argv[2] === "status") return { code: 0, stdout: "not-json", stderr: "", timedOut: false };
			throw new Error("must fail closed on invalid serve status json");
		},
	});
	expect(serveStatusBadJson.ok).toBe(false);
	if (!serveStatusBadJson.ok) expect(serveStatusBadJson.code).toBe("funnel_status_unavailable");
});
