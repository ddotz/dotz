import { expect, test } from "bun:test";
import { advance } from "./runtime/test-clock.ts";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayHandler } from "../extras/cf-net-relay/worker.ts";
import { approveContact, buildInviteAccept, createInvite, parseInviteCode, receiveInviteAccept, saveNetSettings, updateContactEndpoints } from "./net-contacts.ts";
import { loadOrCreateIdentity, NetCryptoError, openEnvelope, sealEnvelope, type NetEnvelope } from "./net-crypto.ts";
import { countMeshHelpers, pullFromMeshHelpers } from "./net-mesh.ts";
import {
	createPersistentReplayGuard,
	createRateLimiter,
	createReplayGuard,
	deliverEnvelope,
	enqueueNetworkDelivery,
	flushNetworkOutbox,
	isPermanentPoisonError,
	listDeadLetters,
	listOutbox,
	MAX_ENVELOPE_BYTES,
	pullRelayInbox,
	registerMeshPuller,
	RELAY_MAX_SKEW_MS,
	startNetworkBackgroundSync,
	type RelayInboxItem,
} from "./net-transport.ts";
import { SpaceConflictError, SpaceError } from "./spaces.ts";

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "dotz-net-transport-"));
}

test("deliverEnvelope delivers directly with loopback opt-in, rejects loopback by default, blocks redirects, and hides response bodies", async () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const received: NetEnvelope[] = [];
	const directServer = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (req.method === "POST" && url.pathname === "/api/net/inbox") {
				received.push((await req.json()) as NetEnvelope);
				return Response.json({ ok: true }, { headers: { "x-dotz-net": "1" } });
			}
			return new Response("not found", { status: 404 });
		},
	});
	const redirectServer = Bun.serve({
		port: 0,
		fetch() {
			return new Response("redirect", { status: 302, headers: { location: "https://evil.example/steal" } });
		},
	});
	const noisyErrorServer = Bun.serve({
		port: 0,
		fetch() {
			return new Response("SENSITIVE_INTERNAL_STACK_TRACE_SECRET", {
				status: 403,
				headers: { "x-dotz-net": "1" },
			});
		},
	});
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const env = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "ping",
			payload: { hello: 1 },
		});

		const blockedLoopback = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { directUrl: `http://127.0.0.1:${directServer.port}` } },
			envelope: env,
			allowLoopback: false,
		});
		expect(blockedLoopback.ok).toBe(false);
		expect(received.length).toBe(0);

		const res = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { directUrl: `http://127.0.0.1:${directServer.port}` } },
			envelope: env,
			allowLoopback: true,
		});
		expect(res).toEqual({ ok: true, via: "direct" });
		expect(received.length).toBe(1);
		expect(received[0]!.envelopeId).toBe(env.envelopeId);

		const redir = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { directUrl: `http://127.0.0.1:${redirectServer.port}` } },
			envelope: env,
			allowLoopback: true,
		});
		expect(redir.ok).toBe(false);

		const noisy = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { directUrl: `http://127.0.0.1:${noisyErrorServer.port}` } },
			envelope: env,
			allowLoopback: true,
		});
		expect(noisy.ok).toBe(false);
		expect(noisy.error).toBe("HTTP 403");
		expect(noisy.error).not.toContain("SENSITIVE_INTERNAL_STACK_TRACE_SECRET");
	} finally {
		directServer.stop(true);
		redirectServer.stop(true);
		noisyErrorServer.stop(true);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("deliverEnvelope falls back to relay on 5xx or 4xx lacking x-dotz-net, stops on 4xx with x-dotz-net, and pullRelayInbox acks 7d-old + poison pills", async () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const staleTunnel = Bun.serve({
		port: 0,
		fetch() {
			return new Response("tunnel not found", { status: 404 });
		},
	});
	const dotzReject = Bun.serve({
		port: 0,
		fetch() {
			return new Response("blocked", { status: 403, headers: { "x-dotz-net": "1" } });
		},
	});
	const relayServer = Bun.serve({
		port: 0,
		fetch: createRelayHandler(),
	});
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const relayUrl = `http://127.0.0.1:${relayServer.port}`;
		const oldSentAt = Date.now() - 3 * 24 * 60 * 60 * 1000;
		const env = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "a2a_message",
			payload: { threadId: "thr_relay", text: "릴레이로 잘 도착했나요?" },
			now: oldSentAt,
		});

		const rejected = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { directUrl: `http://127.0.0.1:${dotzReject.port}`, relayUrl } },
			envelope: env,
			allowLoopback: true,
		});
		expect(rejected.ok).toBe(false);
		expect(rejected.via).toBeUndefined();

		const res = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { directUrl: `http://127.0.0.1:${staleTunnel.port}`, relayUrl } },
			envelope: env,
			allowLoopback: true,
		});
		expect(res).toEqual({ ok: true, via: "relay" });

		const decrypted: unknown[] = [];
		const pull1 = await pullRelayInbox({
			identity: bob,
			relayUrl,
			allowLoopback: true,
			onEnvelope: (item: RelayInboxItem) => {
				if ("ct" in item) {
					decrypted.push(
						openEnvelope({
							receiver: bob,
							senderSignPub: alice.signPub,
							senderKxPub: alice.kxPub,
							envelope: item,
							maxSkewMs: RELAY_MAX_SKEW_MS,
						}),
					);
				}
			},
		});
		expect(pull1).toEqual({ pulled: 1, acked: 1, errors: [] });
		expect(decrypted).toEqual([{ threadId: "thr_relay", text: "릴레이로 잘 도착했나요?" }]);

		const poison = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "ping",
			payload: { x: 1 },
		});
		await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { relayUrl } },
			envelope: poison,
			allowLoopback: true,
		});
		const poisonPull = await pullRelayInbox({
			identity: bob,
			relayUrl,
			dataDir: dirB,
			allowLoopback: true,
			onEnvelope: () => {
				throw new NetCryptoError("서명 위조", 401);
			},
		});
		expect(poisonPull.pulled).toBe(1);
		expect(poisonPull.acked).toBe(1);
		expect(poisonPull.deadLettered).toBe(1);
		expect(listDeadLetters(dirB).length).toBe(1);

		const pullAfterPoison = await pullRelayInbox({
			identity: bob,
			relayUrl,
			allowLoopback: true,
			onEnvelope: () => undefined,
		});
		expect(pullAfterPoison).toEqual({ pulled: 0, acked: 0, errors: [] });
	} finally {
		staleTunnel.stop(true);
		dotzReject.stop(true);
		relayServer.stop(true);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("durable outbox queues failed deliveries and background sync flushes and pulls cleanly", async () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const relayServer = Bun.serve({
		port: 0,
		fetch: createRelayHandler(),
	});
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const relayUrl = `http://127.0.0.1:${relayServer.port}`;
		const env = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "ping",
			payload: { queued: true },
		});

		const failed = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { directUrl: "http://127.0.0.1:1" } },
			envelope: env,
			dataDir: dirA,
			allowLoopback: true,
		});
		expect(failed.ok).toBe(false);
		expect(failed.queued).toBe(true);
		expect(listOutbox(dirA).length).toBe(1);

		const flushed = await flushNetworkOutbox({
			dataDir: dirA,
			identity: alice,
			fallbackRelayUrl: relayUrl,
			now: Date.now() + 60_000,
			allowLoopback: true,
		});
		expect(flushed).toEqual({ attempted: 1, delivered: 1, remaining: 0, dropped: 0 });
		expect(listOutbox(dirA).length).toBe(0);

		const seen: RelayInboxItem[] = [];
		const bg = startNetworkBackgroundSync({
			dataDir: dirB,
			getRelayUrl: () => relayUrl,
			onEnvelope: item => {
				seen.push(item);
			},
			minPollMs: 60_000,
			allowLoopback: true,
		});
		await bg.triggerNow();
		bg.stop();
		expect(seen.length).toBe(1);
	} finally {
		relayServer.stop(true);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("replay guard, persistent seen-envelopes, rate limiter, and MAX_ENVELOPE_BYTES behave deterministically", () => {
	const dir = makeTempDir();
	try {
		expect(MAX_ENVELOPE_BYTES).toBe(256 * 1024);
		const guard = createReplayGuard(2);
		expect(guard.has("a")).toBe(false);
		expect(guard.checkAndRecord("a")).toBe(true);
		expect(guard.has("a")).toBe(true);
		expect(guard.checkAndRecord("a")).toBe(false);
		expect(guard.checkAndRecord("b")).toBe(true);
		expect(guard.checkAndRecord("c")).toBe(true);
		expect(guard.has("a")).toBe(false);

		const persist1 = createPersistentReplayGuard(dir);
		expect(persist1.has("env_persist")).toBe(false);
		persist1.record("env_persist");
		expect(persist1.has("env_persist")).toBe(true);

		const persist2 = createPersistentReplayGuard(dir);
		expect(persist2.has("env_persist")).toBe(true);

		const limiter = createRateLimiter(2, 60_000);
		expect(limiter.allow("ip1", 1000)).toBe(true);
		expect(limiter.allow("ip1", 2000)).toBe(true);
		expect(limiter.allow("ip1", 3000)).toBe(false);
		expect(limiter.allow("ip1", 62_000)).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("background sync boot guard skips identity generation and outbox flush preserves concurrent enqueues", async () => {
	const freshDir = makeTempDir();
	const senderDir = makeTempDir();
	const peerDir = makeTempDir();

	let releaseFetch!: () => void;
	let hitFetch!: () => void;
	const fetchStarted = new Promise<void>(resolve => {
		hitFetch = resolve;
	});
	const fetchAllowed = new Promise<void>(resolve => {
		releaseFetch = resolve;
	});
	const slowReceiver = Bun.serve({
		port: 0,
		async fetch(req) {
			if (req.method === "POST") {
				hitFetch();
				await fetchAllowed;
				return Response.json({ ok: true }, { headers: { "x-dotz-net": "1" } });
			}
			return new Response("not found", { status: 404 });
		},
	});

	try {
		const bg = startNetworkBackgroundSync({
			dataDir: freshDir,
			onEnvelope: () => undefined,
			minPollMs: 60_000,
		});
		await bg.triggerNow();
		bg.stop();
		expect(existsSync(join(freshDir, "secrets", "net-identity.json"))).toBe(false);

		expect(isPermanentPoisonError(new SpaceError("bad", 403))).toEqual({ permanent: true, status: 403 });
		expect(isPermanentPoisonError(new SpaceError("retry", 409))).toEqual({ permanent: false, status: 409 });
		expect(
			isPermanentPoisonError(
				new SpaceConflictError({ rev: 1, updatedAt: "2026-01-01T00:00:00.000Z", updatedBy: "owner", data: {} }),
			),
		).toEqual({ permanent: false, status: 409 });

		const alice = loadOrCreateIdentity(senderDir, "Alice");
		const bob = loadOrCreateIdentity(peerDir, "Bob");
		const env1 = sealEnvelope({ sender: alice, recipientUserId: bob.userId, recipientKxPub: bob.kxPub, kind: "ping", payload: { n: 1 } });
		const env2 = sealEnvelope({ sender: alice, recipientUserId: bob.userId, recipientKxPub: bob.kxPub, kind: "ping", payload: { n: 2 } });

		const baseNow = Date.now();
		enqueueNetworkDelivery(senderDir, {
			kind: "envelope",
			targetUserId: bob.userId,
			endpoints: { directUrl: `http://127.0.0.1:${slowReceiver.port}` },
			payload: env1,
			now: baseNow - 60_000,
		});

		const flushPromise = flushNetworkOutbox({
			dataDir: senderDir,
			identity: alice,
			now: baseNow,
			allowLoopback: true,
		});
		await fetchStarted;

		const addedDuringFlush = enqueueNetworkDelivery(senderDir, {
			kind: "envelope",
			targetUserId: bob.userId,
			endpoints: { directUrl: `http://127.0.0.1:${slowReceiver.port}` },
			payload: env2,
			now: baseNow,
		});
		releaseFetch();

		const summary = await flushPromise;
		expect(summary).toEqual({ attempted: 1, delivered: 1, remaining: 1, dropped: 0 });
		const remaining = listOutbox(senderDir);
		expect(remaining.map(item => item.id)).toEqual([addedDuringFlush.id]);
	} finally {
		releaseFetch();
		slowReceiver.stop(true);
		rmSync(freshDir, { recursive: true, force: true });
		rmSync(senderDir, { recursive: true, force: true });
		rmSync(peerDir, { recursive: true, force: true });
	}
});

test("startNetworkBackgroundSync dynamically picks up peerRelayUrl or newly provisioned relayUrl on triggerNow", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const relayServer = Bun.serve({ port: 0, fetch: createRelayHandler() });
	try {
		const relayUrl = `http://127.0.0.1:${relayServer.port}`;
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const env = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "ping",
			payload: { dynamic: true },
		});
		const delivered = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { relayUrl } },
			envelope: env,
			allowLoopback: true,
		});
		expect(delivered).toEqual({ ok: true, via: "relay" });

		const seen: RelayInboxItem[] = [];
		const bg = startNetworkBackgroundSync({
			dataDir: dirB,
			onEnvelope: item => {
				seen.push(item);
			},
			minPollMs: 60_000,
			allowLoopback: true,
		});
		await bg.triggerNow();
		expect(seen.length).toBe(0);

		saveNetSettings(dirB, { peerRelayUrl: relayUrl });
		await bg.triggerNow();
		bg.stop();
		expect(seen.length).toBe(1);
	} finally {
		relayServer.stop(true);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("startNetworkBackgroundSync automatically invokes MeshPuller when relayUrl is empty and forwards pulled envelopes and errors", async () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const freshDir = makeTempDir();
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const env = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "ping",
			payload: { viaMeshBg: true },
		});

		let pullCalls = 0;
		const seen: RelayInboxItem[] = [];
		const errors: string[] = [];
		registerMeshPuller(
			async opts => {
				pullCalls++;
				await opts.onEnvelope(env);
				return { helpersContacted: 1, pulled: 1, processed: 1, errors: ["helper-warn"] };
			},
			dir => (dir === dirB ? 1 : 0),
		);

		const bgFresh = startNetworkBackgroundSync({
			dataDir: freshDir,
			onEnvelope: item => { seen.push(item); },
			minPollMs: 60_000,
		});
		await bgFresh.triggerNow();
		bgFresh.stop();
		expect(pullCalls).toBe(0);
		expect(existsSync(join(freshDir, "secrets", "net-identity.json"))).toBe(false);

		const bg = startNetworkBackgroundSync({
			dataDir: dirB,
			getRelayUrl: () => undefined,
			onEnvelope: item => { seen.push(item); },
			onError: err => { errors.push(err); },
			minPollMs: 60_000,
			allowLoopback: true,
		});
		await bg.triggerNow();
		bg.stop();

		expect(pullCalls).toBe(1);
		expect(seen.length).toBe(1);
		expect((seen[0] as NetEnvelope).envelopeId).toBe(env.envelopeId);
		expect(errors).toEqual(["helper-warn"]);
	} finally {
		registerMeshPuller(pullFromMeshHelpers, countMeshHelpers);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
		rmSync(freshDir, { recursive: true, force: true });
	}
});

test("pullRelayInbox caps oversized responses, DNS failure queues outbox, SSRF does not queue, and flushNetworkOutbox uses fresh contact endpoints", async () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const bigRelay = Bun.serve({
		port: 0,
		fetch() {
			return new Response(`{"items":[{"id":"1","envelope":"${"z".repeat(2_200_000)}"}]}`, {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		},
	});
	const receivedAtFresh: unknown[] = [];
	const freshReceiver = Bun.serve({
		port: 0,
		async fetch(req) {
			receivedAtFresh.push(await req.json());
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "x-dotz-net": "1" } });
		},
	});
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const oversized = await pullRelayInbox({
			identity: alice,
			relayUrl: `http://127.0.0.1:${bigRelay.port}`,
			onEnvelope: () => undefined,
			allowLoopback: true,
		});
		expect(oversized.pulled).toBe(0);
		expect(oversized.errors[0]).toContain("응답 크기");

		const env = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "ping",
			payload: { dnsRetry: true },
		});
		const ssrfRes = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { directUrl: "https://rebind.example" } },
			envelope: env,
			dataDir: dirA,
			lookup: async () => [{ address: "10.0.0.1", family: 4 }],
		});
		expect(ssrfRes.ok).toBe(false);
		expect(ssrfRes.queued).toBeUndefined();
		expect(listOutbox(dirA).length).toBe(0);

		const dnsRes = await deliverEnvelope({
			identity: alice,
			contact: { userId: bob.userId, endpoints: { directUrl: "https://expired-tunnel.trycloudflare.com" } },
			envelope: env,
			dataDir: dirA,
			lookup: async () => { throw new Error("ENOTFOUND"); },
		});
		expect(dnsRes.ok).toBe(false);
		expect(dnsRes.queued).toBe(true);
		expect(listOutbox(dirA).length).toBe(1);

		const { code } = createInvite(dirA);
		const inv = parseInviteCode(code);
		const { req } = buildInviteAccept(dirB, inv);
		const bobRec = receiveInviteAccept(dirA, req);
		approveContact(dirA, bobRec.userId);
		updateContactEndpoints(dirA, bobRec.userId, { directUrl: `http://127.0.0.1:${freshReceiver.port}` }, { allowLoopback: true });

		const flushed = await flushNetworkOutbox({
			dataDir: dirA,
			identity: alice,
			now: Date.now() + 60_000,
			allowLoopback: true,
		});
		expect(flushed).toEqual({ attempted: 1, delivered: 1, remaining: 0, dropped: 0 });
		expect(receivedAtFresh.length).toBe(1);
	} finally {
		bigRelay.stop(true);
		freshReceiver.stop(true);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("startNetworkBackgroundSync caps backoff when active and debounces manual triggerDebounced", async () => {
	const dirA = makeTempDir();
	let pullCount = 0;
	let onPoll: (() => void) | undefined;
	const relayServer = Bun.serve({
		port: 0,
		fetch() {
			pullCount++;
			onPoll?.();
			return Response.json({ items: [] });
		},
	});
	try {
		loadOrCreateIdentity(dirA, "Alice");
		let active = true;
		const sync = startNetworkBackgroundSync({
			dataDir: dirA,
			defaultName: "Alice",
			getRelayUrl: () => `http://127.0.0.1:${relayServer.port}`,
			onEnvelope: () => undefined,
			minPollMs: 250,
			activeMaxPollMs: 300,
			maxPollMs: 60_000,
			isActive: () => active,
			allowLoopback: true,
		});
		try {
			const ran1 = await sync.triggerDebounced(5_000);
			expect(ran1).toBe(true);
			const afterFirst = pullCount;
			expect(afterFirst).toBeGreaterThanOrEqual(1);

			// 5초 디바운스 안에서는 중복 실행 차단
			const ran2 = await sync.triggerDebounced(5_000);
			expect(ran2).toBe(false);
			expect(pullCount).toBe(afterFirst);

			// 활성 클라이언트 연결 시 activeMaxPollMs(300ms) 상한으로 빠르게 재폴링됨
			let pollDone!: () => void;
			const nextPoll = new Promise<void>(r => { pollDone = r; });
			onPoll = () => pollDone();
			await advance(400);
			await nextPoll;
			expect(pullCount).toBeGreaterThan(afterFirst);
			active = false;
		} finally {
			sync.stop();
		}
	} finally {
		relayServer.stop(true);
		rmSync(dirA, { recursive: true, force: true });
	}
});
