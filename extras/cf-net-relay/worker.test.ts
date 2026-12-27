import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateIdentity, sealEnvelope } from "../../hub/net-crypto.ts";
import { signRelayRequest } from "../../hub/net-transport.ts";
import { createRelayHandler, MailboxDO, type DurableObjectStorageLike } from "./worker.ts";

function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeMockStorage(): {
	storage: DurableObjectStorageLike;
	map: Map<string, unknown>;
	alarmAt: () => number | null;
} {
	const map = new Map<string, unknown>();
	let alarm: number | null = null;
	const storage: DurableObjectStorageLike = {
		async get<T>(key: string) {
			return map.get(key) as T | undefined;
		},
		async put(key: string, value: unknown) {
			map.set(key, value);
		},
		async delete(key: string | string[]) {
			if (Array.isArray(key)) {
				let n = 0;
				for (const k of key) {
					if (map.delete(k)) n++;
				}
				return n;
			}
			return map.delete(key);
		},
		async list<T = unknown>(options?: { prefix?: string; limit?: number }) {
			const out = new Map<string, T>();
			const prefix = options?.prefix ?? "";
			const limit = options?.limit ?? Number.POSITIVE_INFINITY;
			for (const [k, v] of map) {
				if (k.startsWith(prefix)) {
					out.set(k, v as T);
					if (out.size >= limit) break;
				}
			}
			return out;
		},
		async setAlarm(t: number | Date) {
			alarm = t instanceof Date ? t.getTime() : t;
		},
		async deleteAlarm() {
			alarm = null;
		},
	};
	return { storage, map, alarmAt: () => alarm };
}

test("cf-net-relay verifies host+nonce Ed25519 signatures, targetUid, ownership, quotas, and 256KB cap", async () => {
	const dirA = mkdtempSync(join(tmpdir(), "dotz-relay-a-"));
	const dirB = mkdtempSync(join(tmpdir(), "dotz-relay-b-"));
	const dirC = mkdtempSync(join(tmpdir(), "dotz-relay-c-"));
	const handler = createRelayHandler({ maxMailboxItems: 3, maxItemsPerSender: 2 });
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const carol = loadOrCreateIdentity(dirC, "Carol");
		const host = "relay.local";

		const health = await handler(new Request(`http://${host}/health`));
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({ ok: true, kind: "dotz-net-relay" });

		const badUid = await handler(new Request(`http://${host}/mailbox/not-a-valid-uid/pull`));
		expect(badUid.status).toBe(400);

		const pushPath = `/mailbox/${encodeURIComponent(bob.userId)}/push`;
		const env1 = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "ping",
			payload: { n: 1 },
		});
		const body = JSON.stringify(env1);

		const unsigned = await handler(
			new Request(`http://${host}${pushPath}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
			}),
		);
		expect(unsigned.status).toBe(401);

		const wrongHost = await handler(
			new Request(`http://${host}${pushPath}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...signRelayRequest(alice, "POST", pushPath, Date.now(), sha256Hex(body), "other.host"),
				},
				body,
			}),
		);
		expect(wrongHost.status).toBe(401);

		const spoofedBody = JSON.stringify({ ...env1, from: carol.userId });
		const spoofedRes = await handler(
			new Request(`http://${host}${pushPath}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...signRelayRequest(alice, "POST", pushPath, Date.now(), sha256Hex(spoofedBody), host),
				},
				body: spoofedBody,
			}),
		);
		expect(spoofedRes.status).toBe(403);

		const fixedHeaders = signRelayRequest(alice, "POST", pushPath, Date.now(), sha256Hex(body), host, "nonce12345678");
		const signedPush = await handler(
			new Request(`http://${host}${pushPath}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...fixedHeaders },
				body,
			}),
		);
		expect(signedPush.status).toBe(201);
		const pushed = (await signedPush.json()) as { ok: boolean; id: string };
		expect(pushed.ok).toBe(true);

		const replayedNonce = await handler(
			new Request(`http://${host}${pushPath}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...fixedHeaders },
				body,
			}),
		);
		expect(replayedNonce.status).toBe(401);

		const push2 = await handler(
			new Request(`http://${host}${pushPath}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...signRelayRequest(alice, "POST", pushPath, Date.now(), sha256Hex(body), host),
				},
				body,
			}),
		);
		expect(push2.status).toBe(201);

		const perSenderLimited = await handler(
			new Request(`http://${host}${pushPath}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...signRelayRequest(alice, "POST", pushPath, Date.now(), sha256Hex(body), host),
				},
				body,
			}),
		);
		expect(perSenderLimited.status).toBe(429);

		const carolEnv = sealEnvelope({
			sender: carol,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "ping",
			payload: { n: 3 },
		});
		const carolBody = JSON.stringify(carolEnv);
		expect(
			(
				await handler(
					new Request(`http://${host}${pushPath}`, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							...signRelayRequest(carol, "POST", pushPath, Date.now(), sha256Hex(carolBody), host),
						},
						body: carolBody,
					}),
				)
			).status,
		).toBe(201);

		const fullBox = await handler(
			new Request(`http://${host}${pushPath}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...signRelayRequest(carol, "POST", pushPath, Date.now(), sha256Hex(carolBody), host),
				},
				body: carolBody,
			}),
		);
		expect(fullBox.status).toBe(507);

		const pullPath = `/mailbox/${encodeURIComponent(bob.userId)}/pull`;
		const wrongPull = await handler(
			new Request(`http://${host}${pullPath}`, {
				method: "GET",
				headers: signRelayRequest(alice, "GET", pullPath, Date.now(), sha256Hex(""), host),
			}),
		);
		expect(wrongPull.status).toBe(403);

		const bobPull = await handler(
			new Request(`http://${host}${pullPath}`, {
				method: "GET",
				headers: signRelayRequest(bob, "GET", pullPath, Date.now(), sha256Hex(""), host),
			}),
		);
		expect(bobPull.status).toBe(200);
		const pulled = (await bobPull.json()) as { ok: boolean; items: Array<{ id: string; envelope: unknown }> };
		expect(pulled.items.length).toBe(3);

		const ackPath = `/mailbox/${encodeURIComponent(bob.userId)}/ack`;
		const ackBody = JSON.stringify({ ids: pulled.items.map(i => i.id) });
		const bobAck = await handler(
			new Request(`http://${host}${ackPath}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...signRelayRequest(bob, "POST", ackPath, Date.now(), sha256Hex(ackBody), host),
				},
				body: ackBody,
			}),
		);
		expect(bobAck.status).toBe(200);
		expect(await bobAck.json()).toEqual({ ok: true, deleted: 3 });

		const afterAck = await handler(
			new Request(`http://${host}${pullPath}`, {
				method: "GET",
				headers: signRelayRequest(bob, "GET", pullPath, Date.now(), sha256Hex(""), host),
			}),
		);
		expect(((await afterAck.json()) as { items: unknown[] }).items.length).toBe(0);

		const hugeBody = JSON.stringify({ from: alice.userId, to: bob.userId, data: "a".repeat(260 * 1024) });
		const oversized = await handler(
			new Request(`http://${host}${pushPath}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...signRelayRequest(alice, "POST", pushPath, Date.now(), sha256Hex(hugeBody), host),
				},
				body: hugeBody,
			}),
		);
		expect(oversized.status).toBe(413);
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
		rmSync(dirC, { recursive: true, force: true });
	}
});

test("MailboxDO stores per-item keys item:<id> and alarm() cleans expired items and empty state", async () => {
	const dirA = mkdtempSync(join(tmpdir(), "dotz-relay-do-a-"));
	const dirB = mkdtempSync(join(tmpdir(), "dotz-relay-do-b-"));
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		let nowMs = 1_700_000_000_000;
		const mock = makeMockStorage();
		const mailbox = new MailboxDO({ storage: mock.storage }, { now: () => nowMs });
		const host = "relay.example";
		const pushPath = `/mailbox/${encodeURIComponent(bob.userId)}/push`;
		const env = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "ping",
			payload: { ok: 1 },
			now: nowMs,
		});
		const body = JSON.stringify(env);

		const res = await mailbox.fetch(
			new Request(`https://${host}${pushPath}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...signRelayRequest(alice, "POST", pushPath, nowMs, sha256Hex(body), host),
				},
				body,
			}),
		);
		expect(res.status).toBe(201);
		const pushed = (await res.json()) as { id: string };
		expect(mock.map.has("items")).toBe(false);
		expect(mock.map.has(`item:${pushed.id}`)).toBe(true);
		expect(mock.alarmAt()).not.toBeNull();

		nowMs += 8 * 24 * 60 * 60 * 1000;
		await mailbox.alarm();
		expect(mock.map.size).toBe(0);
		expect(mock.alarmAt()).toBeNull();
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("MailboxDO schedules cleanup alarm even on 403/429/507 rejections and bounds stored nonces", async () => {
	const dirA = mkdtempSync(join(tmpdir(), "dotz-do-nonce-a-"));
	const dirB = mkdtempSync(join(tmpdir(), "dotz-do-nonce-b-"));
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const host = "relay.workers.dev";
		let nowMs = 1_700_000_000_000;
		const mock = makeMockStorage();
		const mailbox = new MailboxDO({ storage: mock.storage }, { now: () => nowMs, maxNonceCache: 3 });

		const pullPath = `/mailbox/${encodeURIComponent(bob.userId)}/pull`;
		const badPull = await mailbox.fetch(
			new Request(`https://${host}${pullPath}`, {
				method: "GET",
				headers: signRelayRequest(alice, "GET", pullPath, nowMs, sha256Hex(""), host),
			}),
		);
		expect(badPull.status).toBe(403);
		expect(mock.alarmAt()).not.toBeNull();

		for (let i = 0; i < 5; i++) {
			nowMs += 1000;
			const res = await mailbox.fetch(
				new Request(`https://${host}${pullPath}`, {
					method: "GET",
					headers: signRelayRequest(alice, "GET", pullPath, nowMs, sha256Hex(""), host),
				}),
			);
			expect(res.status).toBe(403);
		}
		const nonceKeys = [...mock.map.keys()].filter(k => k.startsWith("nonce:"));
		expect(nonceKeys.length).toBeLessThanOrEqual(3);

		nowMs += 700_000;
		await mailbox.alarm();
		expect([...mock.map.keys()].filter(k => k.startsWith("nonce:")).length).toBe(0);
		expect(mock.alarmAt()).toBeNull();
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("MailboxDO push validates Content-Type, body size/JSON, ownership, and quotas before recording nonces", async () => {
	const dirA = mkdtempSync(join(tmpdir(), "dotz-do-churn-a-"));
	const dirB = mkdtempSync(join(tmpdir(), "dotz-do-churn-b-"));
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const host = "relay.workers.dev";
		let nowMs = 1_700_000_000_000;
		const mock = makeMockStorage();
		const mailbox = new MailboxDO({ storage: mock.storage }, { now: () => nowMs });
		const pushPath = `/mailbox/${encodeURIComponent(bob.userId)}/push`;
		const nonceKeys = () => [...mock.map.keys()].filter(k => k.startsWith("nonce:"));

		const badCt = await mailbox.fetch(
			new Request(`https://${host}${pushPath}`, {
				method: "POST",
				headers: { "content-type": "text/plain", ...signRelayRequest(alice, "POST", pushPath, nowMs, sha256Hex("{}"), host) },
				body: "{}",
			}),
		);
		expect(badCt.status).toBe(415);
		expect(nonceKeys()).toHaveLength(0);

		const badJson = await mailbox.fetch(
			new Request(`https://${host}${pushPath}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...signRelayRequest(alice, "POST", pushPath, nowMs, sha256Hex("{bad"), host) },
				body: "{bad",
			}),
		);
		expect(badJson.status).toBe(400);
		expect(nonceKeys()).toHaveLength(0);

		const hugeBody = JSON.stringify({ from: alice.userId, to: bob.userId, data: "x".repeat(260 * 1024) });
		const tooBig = await mailbox.fetch(
			new Request(`https://${host}${pushPath}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...signRelayRequest(alice, "POST", pushPath, nowMs, sha256Hex(hugeBody), host) },
				body: hugeBody,
			}),
		);
		expect(tooBig.status).toBe(413);
		expect(nonceKeys()).toHaveLength(0);

		const wrongOwnerBody = JSON.stringify({ from: bob.userId, to: bob.userId });
		const wrongOwner = await mailbox.fetch(
			new Request(`https://${host}${pushPath}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...signRelayRequest(alice, "POST", pushPath, nowMs, sha256Hex(wrongOwnerBody), host) },
				body: wrongOwnerBody,
			}),
		);
		expect(wrongOwner.status).toBe(403);
		expect(nonceKeys()).toHaveLength(0);

		const validBody = JSON.stringify(sealEnvelope({ sender: alice, recipientUserId: bob.userId, recipientKxPub: bob.kxPub, kind: "ping", payload: { n: 1 }, now: nowMs }));
		const okRes = await mailbox.fetch(
			new Request(`https://${host}${pushPath}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...signRelayRequest(alice, "POST", pushPath, nowMs, sha256Hex(validBody), host) },
				body: validBody,
			}),
		);
		expect(okRes.status).toBe(201);
		expect(nonceKeys()).toHaveLength(1);

		for (let i = 0; i < 200; i++) {
			mock.map.set(`item:fill-${i}`, { id: `fill-${i}`, senderUid: bob.userId, envelope: {}, receivedAt: nowMs, expiresAt: nowMs + 60_000 });
		}
		const fullRes = await mailbox.fetch(
			new Request(`https://${host}${pushPath}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...signRelayRequest(alice, "POST", pushPath, nowMs, sha256Hex(validBody), host) },
				body: validBody,
			}),
		);
		expect(fullRes.status).toBe(507);
		expect(nonceKeys()).toHaveLength(1);
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});
