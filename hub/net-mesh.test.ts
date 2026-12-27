import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	approveContact,
	buildInviteAccept,
	createInvite,
	getContact,
	NetContactError,
	parseInviteCode,
	presetPolicy,
	receiveInviteAccept,
	updateContactEndpoints,
	updateContactPolicy,
} from "./net-contacts.ts";
import {
	loadOrCreateIdentity,
	NetCryptoError,
	openEnvelope,
	sealEnvelope,
	type NetEnvelopeKind,
} from "./net-crypto.ts";
import {
	broadcastEndpointUpdate,
	countMeshHelpers,
	deliverViaMeshHelpers,
	drainMeshForRecipient,
	handleEndpointUpdate,
	listMeshSpoolSummary,
	MAX_MESH_ITEM_BYTES,
	MAX_MESH_ITEMS,
	MAX_MESH_PER_TARGET,
	MESH_TTL_MS,
	pullFromMeshHelpers,
	storeMeshEnvelope,
	type EndpointUpdatePayload,
	type MeshDeliveryResult,
	type MeshPullResult,
	type MeshSpoolItem,
} from "./net-mesh.ts";
import { listThreads } from "./net-a2a.ts";
import { deliverEnvelope, listOutbox, startNetworkBackgroundSync } from "./net-transport.ts";
import { createRelayEnvelopeHandler, routeNetworkOwner, routeNetworkPublic, type NetworkRouteDeps } from "./routes-network.ts";

const OWNER_TOKEN = "mesh-owner-token";

type TestNode = {
	dataDir: string;
	events: unknown[];
	server: ReturnType<typeof Bun.serve>;
	baseUrl: string;
	ownerCall: (path: string, init?: RequestInit) => Promise<{ status: number; data: any }>;
	cleanup: () => void;
};

function startMeshNode(name: string, extraDeps?: Partial<NetworkRouteDeps>): TestNode {
	const dataDir = mkdtempSync(join(tmpdir(), `dotz-mesh-${name}-`));
	const events: unknown[] = [];
	const baseDeps: NetworkRouteDeps = {
		dataDir,
		broadcast: ev => {
			events.push(ev);
			extraDeps?.broadcast?.(ev);
		},
		defaultName: name,
		...extraDeps,
	};
	if (extraDeps?.broadcast) {
		const extBroadcast = extraDeps.broadcast;
		baseDeps.broadcast = ev => {
			events.push(ev);
			extBroadcast(ev);
		};
	}
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const pub = await routeNetworkPublic(req, url, baseDeps);
			if (pub) return pub;
			if (req.headers.get("x-dotz-token") !== OWNER_TOKEN) return new Response("forbidden", { status: 403 });
			const owner = await routeNetworkOwner(req, url, baseDeps);
			if (owner) return owner;
			return new Response("not found", { status: 404 });
		},
	});
	const baseUrl = `http://127.0.0.1:${server.port}`;
	const ownerCall = async (path: string, init?: RequestInit) => {
		const res = await fetch(`${baseUrl}${path}`, {
			...init,
			headers: { "content-type": "application/json", "x-dotz-token": OWNER_TOKEN, ...(init?.headers ?? {}) },
			signal: AbortSignal.timeout(5000),
		});
		return { status: res.status, data: (await res.json().catch(() => null)) as any };
	};
	return {
		dataDir,
		events,
		server,
		baseUrl,
		ownerCall,
		cleanup: () => {
			server.stop(true);
			rmSync(dataDir, { recursive: true, force: true });
		},
	};
}

async function pairNodes(
	inviter: TestNode,
	accepter: TestNode,
	inviterPolicy: { preset: "family" | "friend" | "colleague" | "custom"; meshRelay?: boolean },
	accepterPolicy: { preset: "family" | "friend" | "colleague" | "custom"; meshRelay?: boolean },
): Promise<{ inviterId: string; accepterId: string }> {
	const inviterId = (await inviter.ownerCall("/api/network/me")).data.identity.userId as string;
	const accepterId = (await accepter.ownerCall("/api/network/me")).data.identity.userId as string;
	const inv = await inviter.ownerCall("/api/network/invites", { method: "POST", body: "{}" });
	expect(inv.status).toBe(201);
	const acc = await accepter.ownerCall("/api/network/invites/accept", {
		method: "POST",
		body: JSON.stringify({ code: inv.data.code }),
	});
	expect(acc.status).toBe(201);
	const app = await inviter.ownerCall(`/api/network/contacts/${encodeURIComponent(accepterId)}/approve`, {
		method: "POST",
		body: JSON.stringify({ policy: inviterPolicy }),
	});
	expect(app.status).toBe(200);
	const pol = await accepter.ownerCall(`/api/network/contacts/${encodeURIComponent(inviterId)}/policy`, {
		method: "PATCH",
		body: JSON.stringify(accepterPolicy),
	});
	expect(pol.status).toBe(200);
	return { inviterId, accepterId };
}

test("3-node E2E: Alice -> Carol (zero-knowledge mesh helper) -> offline Bob -> mesh_pull decryption + Eve isolation", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startMeshNode("Alice");
	const carol = startMeshNode("Carol");
	const bob = startMeshNode("Bob");
	const eve = startMeshNode("Eve");

	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "Alice", directUrl: alice.baseUrl }) });
		await carol.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "Carol", directUrl: carol.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "Bob", directUrl: bob.baseUrl }) });
		await eve.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "Eve", directUrl: eve.baseUrl }) });

		const { accepterId: bobId } = await pairNodes(alice, bob, { preset: "friend" }, { preset: "friend" });
		const { inviterId: carolId } = await pairNodes(carol, alice, { preset: "family" }, { preset: "family" });
		await pairNodes(carol, bob, { preset: "family" }, { preset: "family" });
		await pairNodes(carol, eve, { preset: "family" }, { preset: "family" });

		expect(countMeshHelpers(alice.dataDir)).toBe(1);
		expect(countMeshHelpers(bob.dataDir)).toBe(1);

		updateContactEndpoints(alice.dataDir, bobId, { directUrl: "http://127.0.0.1:1" }, { allowLoopback: true });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: "" }) });
		const bobMeMeshOnly = await bob.ownerCall("/api/network/me");
		expect(bobMeMeshOnly.status).toBe(200);
		expect(bobMeMeshOnly.data.readiness.ready).toBe(true);
		expect(bobMeMeshOnly.data.readiness.method).toBe("mesh");
		expect(bobMeMeshOnly.data.readiness.hasMeshHelper).toBe(true);

		const secretText = "비밀 산행 계획: 일요일 새벽 6시 도봉산역 1번 출구";
		const started = await alice.ownerCall("/api/network/threads", {
			method: "POST",
			body: JSON.stringify({ contactId: bobId, topic: "도봉산 비밀 약속", text: secretText }),
		});
		expect(started.status).toBe(201);
		expect(started.data.delivery).toEqual({ ok: true, via: "mesh", helperId: carolId });
		const threadId = started.data.thread.id as string;

		const spoolPath = join(carol.dataDir, "network", "mesh-spool.json");
		expect(existsSync(spoolPath)).toBe(true);
		expect(statSync(spoolPath).mode & 0o777).toBe(0o600);
		const rawSpool = readFileSync(spoolPath, "utf8");
		expect(rawSpool).not.toContain(secretText);
		expect(rawSpool).not.toContain("도봉산");
		expect(rawSpool).not.toContain("비밀 산행");

		const spoolItems = JSON.parse(rawSpool) as MeshSpoolItem[];
		expect(spoolItems.length).toBe(1);
		expect(spoolItems[0]!.targetUserId).toBe(bobId);
		const carolIdent = loadOrCreateIdentity(carol.dataDir, "Carol");
		const aliceIdent = loadOrCreateIdentity(alice.dataDir, "Alice");
		expect(() =>
			openEnvelope({
				receiver: carolIdent,
				senderSignPub: aliceIdent.signPub,
				senderKxPub: aliceIdent.kxPub,
				envelope: spoolItems[0]!.envelope,
			}),
		).toThrow(NetCryptoError);

		const evePull = await eve.ownerCall("/api/network/mesh/pull", { method: "POST", body: "{}" });
		expect(evePull.status).toBe(200);
		expect(evePull.data.helpersContacted).toBe(1);
		expect(evePull.data.pulled).toBe(0);
		expect(evePull.data.processed).toBe(0);
		expect((JSON.parse(readFileSync(spoolPath, "utf8")) as MeshSpoolItem[]).length).toBe(1);

		const bobPull1 = await bob.ownerCall("/api/network/mesh/pull", { method: "POST", body: "{}" });
		expect(bobPull1.status).toBe(200);
		expect(bobPull1.data.helpersContacted).toBe(1);
		expect(bobPull1.data.pulled).toBe(1);
		expect(bobPull1.data.processed).toBe(1);
		expect(bobPull1.data.errors).toEqual([]);

		const bobThread = await bob.ownerCall(`/api/network/threads/${encodeURIComponent(threadId)}`);
		expect(bobThread.status).toBe(200);
		expect(bobThread.data.thread.entries[0].text).toBe(secretText);

		expect((JSON.parse(readFileSync(spoolPath, "utf8")) as MeshSpoolItem[]).length).toBe(0);
		const bobPull2 = await bob.ownerCall("/api/network/mesh/pull", { method: "POST", body: "{}" });
		expect(bobPull2.data.pulled).toBe(0);

		const bobIdent = loadOrCreateIdentity(bob.dataDir, "Bob");
		const capturedPullEnv = sealEnvelope({
			sender: bobIdent,
			recipientUserId: carolIdent.userId,
			recipientKxPub: carolIdent.kxPub,
			kind: "mesh_pull",
			payload: { requestedAt: new Date().toISOString() },
		});
		const firstPullRes = await fetch(`${carol.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(capturedPullEnv),
			signal: AbortSignal.timeout(5000),
		});
		expect(firstPullRes.status).toBe(200);
		expect(await firstPullRes.json()).toEqual({ ok: true, items: [] });

		const replayedPullRes = await fetch(`${carol.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(capturedPullEnv),
			signal: AbortSignal.timeout(5000),
		});
		expect(replayedPullRes.status).toBe(200);
		expect(await replayedPullRes.json()).toEqual({ ok: true });
	} finally {
		alice.cleanup();
		carol.cleanup();
		bob.cleanup();
		eve.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("endpoint_update self-healing updates peer directUrl, rejects SSRF, and queues offline peers in outbox", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startMeshNode("AliceHeal");
	const bobV1 = startMeshNode("BobV1");
	const bobV2Server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const pub = await routeNetworkPublic(req, url, { dataDir: bobV1.dataDir, broadcast: () => undefined, defaultName: "BobV1" });
			if (pub) return pub;
			return new Response("not found", { status: 404 });
		},
	});
	const bobV2Url = `http://127.0.0.1:${bobV2Server.port}`;
	const offlinePeer = startMeshNode("OfflinePeer");

	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bobV1.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bobV1.baseUrl }) });
		await offlinePeer.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: offlinePeer.baseUrl }) });

		const { accepterId: bobId } = await pairNodes(alice, bobV1, { preset: "friend" }, { preset: "friend" });
		const { accepterId: offlineId } = await pairNodes(bobV1, offlinePeer, { preset: "friend" }, { preset: "friend" });
		updateContactEndpoints(bobV1.dataDir, offlineId, { directUrl: "http://127.0.0.1:1" }, { allowLoopback: true });

		expect(getContact(alice.dataDir, bobId)?.endpoints.directUrl).toBe(bobV1.baseUrl);
		alice.events.length = 0;

		const summary = await broadcastEndpointUpdate({
			dataDir: bobV1.dataDir,
			defaultName: "BobV1",
			endpoints: { directUrl: bobV2Url },
			allowLoopback: true,
		});
		expect(summary).toEqual({ attempted: 2, delivered: 1, queued: 1, failed: 0 });
		expect(listOutbox(bobV1.dataDir).length).toBe(1);
		expect(getContact(alice.dataDir, bobId)?.endpoints.directUrl).toBe(bobV2Url);
		expect(alice.events.some((e: any) => e.kind === "net_event" && e.event === "contact_updated" && e.contact?.userId === bobId)).toBe(true);

		bobV1.server.stop(true);
		const thr = await alice.ownerCall("/api/network/threads", {
			method: "POST",
			body: JSON.stringify({ contactId: bobId, topic: "새 터널 테스트", text: "자동 복구된 새 주소로 직접 연결!" }),
		});
		expect(thr.status).toBe(201);
		expect(thr.data.delivery).toEqual({ ok: true, via: "direct" });

		const aliceBobContact = getContact(alice.dataDir, bobId)!;
		const ssrfPayload: EndpointUpdatePayload = { directUrl: "http://169.254.169.254", updatedAt: new Date().toISOString() };
		expect(() =>
			handleEndpointUpdate({
				dataDir: alice.dataDir,
				contact: aliceBobContact,
				payload: ssrfPayload,
				allowLoopback: false,
			}),
		).toThrow(NetContactError);
		expect(getContact(alice.dataDir, bobId)?.endpoints.directUrl).toBe(bobV2Url);
	} finally {
		bobV2Server.stop(true);
		alice.cleanup();
		bobV1.cleanup();
		offlinePeer.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

function registerActiveTarget(helperDir: string, targetDir: string): string {
	const { code } = createInvite(helperDir);
	const inv = parseInviteCode(code);
	const { req } = buildInviteAccept(targetDir, inv);
	const c = receiveInviteAccept(helperDir, req);
	approveContact(helperDir, c.userId, { preset: "friend" });
	return c.userId;
}

test("security & DoS limits: 403 without meshRelay, sender/target spoofing, oversize, dedupe, per-target 16, global 64, TTL 72h, and multi-helper failover", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const carol = startMeshNode("CarolSec");
	const alice = startMeshNode("AliceSec");
	const dave = startMeshNode("DaveSec");
	const targetDirs: string[] = [];

	try {
		await carol.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: carol.baseUrl }) });
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await dave.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: dave.baseUrl }) });

		const { accepterId: aliceId } = await pairNodes(carol, alice, { preset: "friend" }, { preset: "friend" });
		const carolIdent = loadOrCreateIdentity(carol.dataDir, "CarolSec");
		const aliceIdent = loadOrCreateIdentity(alice.dataDir, "AliceSec");
		const bobDir = mkdtempSync(join(tmpdir(), "dotz-mesh-target-"));
		targetDirs.push(bobDir);
		const bobIdent = loadOrCreateIdentity(bobDir, "BobSec");

		expect(presetPolicy("family").meshRelay).toBe(true);
		expect(presetPolicy("friend").meshRelay).toBe(false);
		expect(presetPolicy("colleague").meshRelay).toBe(false);
		expect(presetPolicy("custom").meshRelay).toBe(false);

		const innerEnv = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "ping",
			payload: { hello: "mesh" },
		});
		const unauthWrap = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: carolIdent.userId,
			recipientKxPub: carolIdent.kxPub,
			kind: "mesh_forward" as NetEnvelopeKind,
			payload: { targetUserId: bobIdent.userId, envelope: innerEnv },
		});
		const unauthRes = await fetch(`${carol.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(unauthWrap),
			signal: AbortSignal.timeout(5000),
		});
		expect(unauthRes.status).toBe(403);

		const aliceOnCarol = updateContactPolicy(carol.dataDir, aliceId, { meshRelay: true });
		expect(aliceOnCarol.policy.meshRelay).toBe(true);

		expect(() =>
			storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: bobIdent.userId, envelope: innerEnv }),
		).toThrow(NetContactError);
		registerActiveTarget(carol.dataDir, bobDir);
		registerActiveTarget(dave.dataDir, bobDir);

		const spoofFromEnv = sealEnvelope({
			sender: bobIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "ping",
			payload: {},
		});
		expect(() =>
			storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: bobIdent.userId, envelope: spoofFromEnv }),
		).toThrow(NetContactError);

		const nestedMeshEnv = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "mesh_forward",
			payload: { targetUserId: bobIdent.userId, envelope: innerEnv },
		});
		expect(() =>
			storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: bobIdent.userId, envelope: nestedMeshEnv }),
		).toThrow(NetContactError);

		const oversizedEnv = { ...innerEnv, ct: "A".repeat(MAX_MESH_ITEM_BYTES + 1024) };
		expect(() =>
			storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: bobIdent.userId, envelope: oversizedEnv }),
		).toThrow(NetContactError);

		const t0 = 1_700_000_000_000;
		const first = storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: bobIdent.userId, envelope: innerEnv, now: t0 });
		expect(first).toEqual({ stored: true, count: 1 });
		const dup = storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: bobIdent.userId, envelope: innerEnv, now: t0 + 1000 });
		expect(dup).toEqual({ stored: false, duplicate: true, count: 1 });

		for (let i = 1; i < MAX_MESH_PER_TARGET; i++) {
			const e = sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "ping", payload: { i } });
			storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: bobIdent.userId, envelope: e, now: t0 });
		}
		const overTarget = sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "ping", payload: { i: 99 } });
		expect(() =>
			storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: bobIdent.userId, envelope: overTarget, now: t0 }),
		).toThrow(NetContactError);

		const extraTargets = [bobIdent];
		const totalTargetsForGlobal = Math.floor(MAX_MESH_ITEMS / MAX_MESH_PER_TARGET);
		for (let t = 1; t < totalTargetsForGlobal; t++) {
			const td = mkdtempSync(join(tmpdir(), `dotz-mesh-t${t}-`));
			targetDirs.push(td);
			const tid = loadOrCreateIdentity(td, `T${t}`);
			registerActiveTarget(carol.dataDir, td);
			extraTargets.push(tid);
			for (let i = 0; i < MAX_MESH_PER_TARGET; i++) {
				const e = sealEnvelope({ sender: aliceIdent, recipientUserId: tid.userId, recipientKxPub: tid.kxPub, kind: "ping", payload: { t, i } });
				storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: tid.userId, envelope: e, now: t0 });
			}
		}
		const overflowDir = mkdtempSync(join(tmpdir(), "dotz-mesh-overflow-"));
		targetDirs.push(overflowDir);
		const overflowIdent = loadOrCreateIdentity(overflowDir, "Overflow");
		registerActiveTarget(carol.dataDir, overflowDir);
		const overflowEnv = sealEnvelope({ sender: aliceIdent, recipientUserId: overflowIdent.userId, recipientKxPub: overflowIdent.kxPub, kind: "ping", payload: { over: true } });
		expect(() =>
			storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: overflowIdent.userId, envelope: overflowEnv, now: t0 }),
		).toThrow(NetContactError);

		expect(drainMeshForRecipient(carol.dataDir, bobIdent.userId, t0 + MESH_TTL_MS + 1)).toEqual([]);
		const afterExpiry = storeMeshEnvelope(carol.dataDir, {
			fromContact: aliceOnCarol,
			targetUserId: overflowIdent.userId,
			envelope: overflowEnv,
			now: t0 + MESH_TTL_MS + 1,
		});
		expect(afterExpiry).toEqual({ stored: true, count: 1 });
		expect(drainMeshForRecipient(carol.dataDir, overflowIdent.userId, t0 + MESH_TTL_MS + 2).length).toBe(1);

		const { inviterId: daveId } = await pairNodes(dave, alice, { preset: "family" }, { preset: "family" });
		updateContactPolicy(alice.dataDir, carolIdent.userId, { meshRelay: true });
		updateContactEndpoints(alice.dataDir, carolIdent.userId, { directUrl: "http://127.0.0.1:1" }, { allowLoopback: true });
		const failoverEnv = sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "ping", payload: { failover: true } });
		const failoverRes: MeshDeliveryResult = await deliverViaMeshHelpers({
			dataDir: alice.dataDir,
			identity: aliceIdent,
			targetContact: { userId: bobIdent.userId, endpoints: {} },
			envelope: failoverEnv,
			allowLoopback: true,
		});
		expect(failoverRes).toEqual({ ok: true, via: "mesh", helperId: daveId });

		const directFallback = await deliverEnvelope({
			identity: aliceIdent,
			contact: { userId: bobIdent.userId, endpoints: {} },
			envelope: sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "ping", payload: { noEndpoints: true } }),
			dataDir: alice.dataDir,
			allowLoopback: true,
		});
		expect(directFallback).toEqual({ ok: true, via: "mesh", helperId: daveId });

		const directPull: MeshPullResult = await pullFromMeshHelpers({
			dataDir: alice.dataDir,
			identity: aliceIdent,
			onEnvelope: () => undefined,
			allowLoopback: true,
		});
		expect(directPull.helpersContacted).toBe(2);
		expect(directPull.errors.length).toBe(1);
		void approveContact;
	} finally {
		carol.cleanup();
		alice.cleanup();
		dave.cleanup();
		for (const d of targetDirs) rmSync(d, { recursive: true, force: true });
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("startNetworkBackgroundSync automatically pulls 48h-old encrypted mesh envelopes with empty relayUrl and listMeshSpoolSummary tracks spool counts", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startMeshNode("AliceBgMesh");
	const carol = startMeshNode("CarolBgMesh");
	const bob = startMeshNode("BobBgMesh");
	const extraDir = mkdtempSync(join(tmpdir(), "dotz-mesh-summary-"));

	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "AliceBgMesh", directUrl: alice.baseUrl }) });
		await carol.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "CarolBgMesh", directUrl: carol.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "BobBgMesh", directUrl: bob.baseUrl }) });

		await pairNodes(carol, alice, { preset: "family" }, { preset: "family" });
		await pairNodes(carol, bob, { preset: "family" }, { preset: "family" });
		const { inviterId: aliceId, accepterId: bobId } = await pairNodes(alice, bob, { preset: "friend" }, { preset: "friend" });
		expect(listMeshSpoolSummary(carol.dataDir)).toEqual({ total: 0, targets: 0 });
		expect(countMeshHelpers(bob.dataDir)).toBe(1);

		const aliceIdent = loadOrCreateIdentity(alice.dataDir, "AliceBgMesh");
		const bobIdent = loadOrCreateIdentity(bob.dataDir, "BobBgMesh");
		const extraIdent = loadOrCreateIdentity(extraDir, "ExtraTarget");
		registerActiveTarget(carol.dataDir, extraDir);
		updateContactEndpoints(alice.dataDir, bobId, { directUrl: "http://127.0.0.1:1" }, { allowLoopback: true });

		const staleSentAt = Date.now() - 48 * 3_600_000;
		const agedEnv = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "a2a_message",
			payload: { threadId: "th-mesh-wake", topic: "오프라인 메시 자동수신", text: "48시간 전 보낸 메시지예요" },
			sentAt: staleSentAt,
		});
		const delivered = await deliverEnvelope({
			identity: aliceIdent,
			contact: getContact(alice.dataDir, bobId)!,
			envelope: agedEnv,
			dataDir: alice.dataDir,
			allowLoopback: true,
		});
		expect(delivered.ok).toBe(true);
		expect(delivered.via).toBe("mesh");

		const aliceOnCarol = getContact(carol.dataDir, aliceId)!;
		const extraEnv = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: extraIdent.userId,
			recipientKxPub: extraIdent.kxPub,
			kind: "ping",
			payload: { extra: true },
		});
		const nowMs = Date.now();
		storeMeshEnvelope(carol.dataDir, { fromContact: aliceOnCarol, targetUserId: extraIdent.userId, envelope: extraEnv, now: nowMs });
		expect(listMeshSpoolSummary(carol.dataDir, nowMs)).toEqual({ total: 2, targets: 2 });
		expect(listMeshSpoolSummary(carol.dataDir, nowMs + MESH_TTL_MS + 1)).toEqual({ total: 0, targets: 0 });

		const bobEvents: unknown[] = [];
		const bg = startNetworkBackgroundSync({
			dataDir: bob.dataDir,
			defaultName: "BobBgMesh",
			getRelayUrl: () => undefined,
			onEnvelope: createRelayEnvelopeHandler({
				dataDir: bob.dataDir,
				defaultName: "BobBgMesh",
				broadcast: ev => bobEvents.push(ev),
			}),
			minPollMs: 60_000,
			allowLoopback: true,
		});
		await bg.triggerNow();
		bg.stop();

		const threads = listThreads(bob.dataDir);
		expect(threads.length).toBe(1);
		expect(threads[0]!.id).toBe("th-mesh-wake");
		expect(threads[0]!.entries[0]!.text).toBe("48시간 전 보낸 메시지예요");
		expect(bobEvents.some(ev => (ev as { event?: string })?.event === "thread_updated")).toBe(true);
		expect(listMeshSpoolSummary(carol.dataDir, nowMs)).toEqual({ total: 1, targets: 1 });
	} finally {
		alice.cleanup();
		carol.cleanup();
		bob.cleanup();
		rmSync(extraDir, { recursive: true, force: true });
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("handleEndpointUpdate enforces monotonic updatedAt and pullFromMeshHelpers caps oversized responses", async () => {
	const dirA = mkdtempSync(join(tmpdir(), "dotz-mesh-mono-a-"));
	const dirB = mkdtempSync(join(tmpdir(), "dotz-mesh-mono-b-"));
	const bigServer = Bun.serve({
		port: 0,
		fetch() {
			return new Response(`{"ok":true,"items":["${"x".repeat(2_200_000)}"]}`, {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		},
	});
	try {
		loadOrCreateIdentity(dirA, "A");
		loadOrCreateIdentity(dirB, "B");
		const bobId = registerActiveTarget(dirA, dirB);
		const bobContact = updateContactPolicy(dirA, bobId, { meshRelay: true });

		expect(() =>
			handleEndpointUpdate({
				dataDir: dirA,
				contact: bobContact,
				payload: { directUrl: "https://new1.example.com" },
			}),
		).toThrow(NetContactError);

		const t2 = "2026-12-27T02:00:00.000Z";
		const t1 = "2026-12-27T01:00:00.000Z";
		const applied = handleEndpointUpdate({
			dataDir: dirA,
			contact: bobContact,
			payload: { directUrl: "https://fresh.example.com", updatedAt: t2 },
		});
		expect(applied.endpoints.directUrl).toBe("https://fresh.example.com");
		expect(applied.endpointsUpdatedAt).toBe(t2);

		const stale = handleEndpointUpdate({
			dataDir: dirA,
			contact: applied,
			payload: { directUrl: "https://stale.example.com", updatedAt: t1 },
		});
		expect(stale.endpoints.directUrl).toBe("https://fresh.example.com");
		expect(getContact(dirA, bobId)?.endpoints.directUrl).toBe("https://fresh.example.com");

		updateContactEndpoints(dirA, bobId, { directUrl: `http://127.0.0.1:${bigServer.port}` }, { allowLoopback: true });
		const pulled = await pullFromMeshHelpers({
			dataDir: dirA,
			onEnvelope: () => undefined,
			allowLoopback: true,
		});
		expect(pulled.helpersContacted).toBe(1);
		expect(pulled.pulled).toBe(0);
		expect(pulled.errors[0]).toContain("응답 크기");
	} finally {
		bigServer.stop(true);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});
