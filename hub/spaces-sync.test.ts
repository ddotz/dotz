import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayHandler } from "../extras/cf-net-relay/worker.ts";
import { getContact } from "./net-contacts.ts";
import { loadOrCreateIdentity, sealEnvelope } from "./net-crypto.ts";
import { routeNetworkOwner, routeNetworkPublic, type NetworkRouteDeps } from "./routes-network.ts";
import { routeSpaces, type SpaceRouteDeps } from "./routes-spaces.ts";
import { isPermanentPoisonError } from "./net-transport.ts";
import { getSpace, withSpaceLock } from "./spaces.ts";
import { renderArchetypeSpace } from "./spaces-archetypes.ts";
import {
	broadcastLocalStateChange,
	broadcastLocalUiChange,
	broadcastSpaceAlert,
	handleInboundSpaceEnvelope,
	macForSpaceOp,
	mergeSharedStateData,
	prepareLocalSpaceAlert,
	prepareLocalStateChange,
	prepareSpaceDeleteSync,
	readSpaceSharing,
	requestSpaceSync,
	sha256Hex,
	type KeyClock,
	type SpaceAlertEvent,
} from "./spaces-sync.ts";
import { canonicalJson, macFieldsForAlert, macFieldsForMembersUpdate, macFieldsForStateOp, macFieldsForUiUpdate, SPACE_ALERT_BODY_MAX, SPACE_ALERT_TITLE_MAX } from "./spaces-sync-core.ts";

const OWNER_TOKEN = "test-owner-secret";

function startNode(name: string) {
	const dataDir = mkdtempSync(join(tmpdir(), `dotz-sp-node-${name}-`));
	const events: any[] = [];
	const alerts: SpaceAlertEvent[] = [];
	const netDeps: NetworkRouteDeps = {
		dataDir,
		broadcast: ev => events.push(ev),
		defaultName: name,
		onSpaceAlert: alert => {
			alerts.push(alert);
		},
	};
	const spaceDeps: SpaceRouteDeps = {
		dataDir,
		broadcast: ev => events.push(ev),
		fileRoots: () => [],
		listedFiles: () => new Set(),
		actor: name,
	};
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const pub = await routeNetworkPublic(req, url, netDeps);
			if (pub) return pub;
			if (req.headers.get("x-dotz-token") !== OWNER_TOKEN) {
				return new Response("forbidden", { status: 403 });
			}
			const netOwner = await routeNetworkOwner(req, url, netDeps);
			if (netOwner) return netOwner;
			const sp = await routeSpaces(req, url, spaceDeps);
			if (sp) return sp;
			return new Response("not found", { status: 404 });
		},
	});
	const baseUrl = `http://127.0.0.1:${server.port}`;
	const ownerCall = async (path: string, init?: RequestInit) => {
		const res = await fetch(`${baseUrl}${path}`, {
			...init,
			headers: {
				"content-type": "application/json",
				"x-dotz-token": OWNER_TOKEN,
				...(init?.headers ?? {}),
			},
			signal: AbortSignal.timeout(5000),
		});
		return { status: res.status, data: (await res.json().catch(() => null)) as any };
	};
	return {
		dataDir,
		events,
		alerts,
		server,
		baseUrl,
		ownerCall,
		cleanup: () => {
			server.stop(true);
			rmSync(dataDir, { recursive: true, force: true });
		},
	};
}

async function connectPair(
	inviter: ReturnType<typeof startNode>,
	joiner: ReturnType<typeof startNode>,
	relayUrl: string,
	joinerSharedSpaces = true,
): Promise<{ inviterId: string; joinerId: string }> {
	const invMe = await inviter.ownerCall("/api/network/me");
	const inviterId: string = invMe.data.identity.userId;
	const joinMe = await joiner.ownerCall("/api/network/me");
	const joinerId: string = joinMe.data.identity.userId;

	const inv = await inviter.ownerCall("/api/network/invites", {
		method: "POST",
		body: JSON.stringify({ note: "share-test", directUrl: inviter.baseUrl, relayUrl }),
	});
	expect(inv.status).toBe(201);

	const acc = await joiner.ownerCall("/api/network/invites/accept", {
		method: "POST",
		body: JSON.stringify({ code: inv.data.code }),
	});
	expect(acc.status).toBe(201);
	expect(acc.data.delivery.ok).toBe(true);

	const apr = await inviter.ownerCall(`/api/network/contacts/${encodeURIComponent(joinerId)}/approve`, {
		method: "POST",
		body: JSON.stringify({ policy: { preset: "family" } }),
	});
	expect(apr.status).toBe(200);
	expect(apr.data.delivery.ok).toBe(true);

	const pol = await joiner.ownerCall(`/api/network/contacts/${encodeURIComponent(inviterId)}/policy`, {
		method: "PATCH",
		body: JSON.stringify(joinerSharedSpaces ? { preset: "family", sharedSpaces: true } : { sharedSpaces: false }),
	});
	expect(pol.status).toBe(200);
	return { inviterId, joinerId };
}

async function setContactEndpoints(
	dataDir: string,
	targetUserId: string,
	endpoints: { directUrl?: string; relayUrl?: string },
) {
	const path = join(dataDir, "network", "contacts.json");
	const contacts = (await Bun.file(path).json()) as any[];
	for (const c of contacts) {
		if (c.userId === targetUserId) c.endpoints = endpoints;
	}
	await Bun.write(path, JSON.stringify(contacts, null, 2));
}

test("mergeSharedStateData converges deterministically, preserves out-of-order tombstones, coordinates unset/itemClocks, and blocks prototype pollution", () => {
	const base = {
		title: "Trip",
		items: [
			{ id: "i2", text: "Tickets", done: false },
			{ id: "i1", text: "Passport", done: false },
		],
	};
	const c0: Record<string, KeyClock> = { title: { lamport: 1, authorId: "dotz:a" } };
	const ic0: Record<string, Record<string, KeyClock>> = {
		items: {
			i1: { lamport: 1, authorId: "dotz:a" },
			i2: { lamport: 1, authorId: "dotz:a" },
		},
	};

	const opA = {
		lamport: 2,
		authorId: "dotz:a",
		set: {
			title: "Trip A",
			items: [
				{ id: "i1", text: "Passport", done: true },
				{ id: "i2", text: "Tickets", done: false },
			],
		},
		itemClocks: {
			items: {
				i1: { lamport: 2, authorId: "dotz:a" },
				i2: { lamport: 1, authorId: "dotz:a" },
			},
		},
	};
	const opB = {
		lamport: 2,
		authorId: "dotz:b",
		set: {
			title: "Trip B",
			items: [
				{ id: "i3", text: "Hotel", done: false },
				{ id: "i2", text: "Tickets", done: true },
				{ id: "i1", text: "Passport", done: false },
			],
		},
		itemClocks: {
			items: {
				i1: { lamport: 1, authorId: "dotz:a" },
				i2: { lamport: 2, authorId: "dotz:b" },
				i3: { lamport: 2, authorId: "dotz:b" },
			},
		},
	};

	const ab1 = mergeSharedStateData(base, { keyClocks: c0, itemClocks: ic0 }, opA);
	const ab2 = mergeSharedStateData(ab1.data, { keyClocks: ab1.keyClocks, itemClocks: ab1.itemClocks }, opB);
	const ba1 = mergeSharedStateData(base, { keyClocks: c0, itemClocks: ic0 }, opB);
	const ba2 = mergeSharedStateData(ba1.data, { keyClocks: ba1.keyClocks, itemClocks: ba1.itemClocks }, opA);

	expect(ab2.data).toEqual(ba2.data);
	expect(ab2.data.title).toBe("Trip B");
	expect(ab2.data.items).toEqual([
		{ id: "i1", text: "Passport", done: true },
		{ id: "i2", text: "Tickets", done: true },
		{ id: "i3", text: "Hotel", done: false },
	]);

	const delFirst = mergeSharedStateData(
		{ items: [] },
		{ keyClocks: {}, itemClocks: {} },
		{
			lamport: 5,
			authorId: "dotz:b",
			set: { items: [] },
			removedItems: { items: ["i9"] },
			itemClocks: { items: { i9: { lamport: 5, authorId: "dotz:b" } } },
		},
	);
	const addLate = mergeSharedStateData(
		delFirst.data,
		{ keyClocks: delFirst.keyClocks, itemClocks: delFirst.itemClocks },
		{
			lamport: 3,
			authorId: "dotz:a",
			set: { items: [{ id: "i9", text: "Ghost", done: false }] },
			itemClocks: { items: { i9: { lamport: 3, authorId: "dotz:a" } } },
		},
	);
	expect(addLate.data.items).toEqual([]);

	const unsetNewer = mergeSharedStateData(
		ab2.data,
		{ keyClocks: ab2.keyClocks, itemClocks: ab2.itemClocks },
		{ lamport: 5, authorId: "dotz:a", unset: ["items"] },
	);
	expect(unsetNewer.data.items).toBeUndefined();
	const staleResurrect = mergeSharedStateData(
		unsetNewer.data,
		{ keyClocks: unsetNewer.keyClocks, itemClocks: unsetNewer.itemClocks },
		{
			lamport: 3,
			authorId: "dotz:b",
			set: { items: [{ id: "i1", text: "Old", done: false }] },
			itemClocks: { items: { i1: { lamport: 3, authorId: "dotz:b" } } },
		},
	);
	expect(staleResurrect.data.items).toBeUndefined();

	const staleUnset = mergeSharedStateData(
		ab2.data,
		{ keyClocks: ab2.keyClocks, itemClocks: ab2.itemClocks },
		{ lamport: 1, authorId: "dotz:a", unset: ["items"] },
	);
	expect((staleUnset.data.items as unknown[]).length).toBe(3);

	const malicious = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"safe":"ok"}');
	const protoRes = mergeSharedStateData({}, { keyClocks: {}, itemClocks: {} }, { lamport: 1, authorId: "dotz:a", set: malicious });
	expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	expect(Object.getPrototypeOf(protoRes.data)).toBeNull();
	expect(protoRes.data.safe).toBe("ok");
	expect(Object.keys(protoRes.data)).toEqual(["safe"]);
});

test("E2E shared spaces: policy gate, sync, offline convergence, demotion rotation, uiLamport, members omission, and snapshot catch-up", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("Alice");
	const bob = startNode("Bob");
	const carol = startNode("Carol");
	const dave = startNode("Dave");
	const relayServer = Bun.serve({ port: 0, fetch: createRelayHandler() });
	const relayUrl = `http://127.0.0.1:${relayServer.port}`;

	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "Alice", directUrl: alice.baseUrl, relayUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "Bob", directUrl: bob.baseUrl, relayUrl }) });
		await carol.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "Carol", directUrl: carol.baseUrl, relayUrl }) });
		await dave.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ displayName: "Dave", directUrl: dave.baseUrl, relayUrl }) });

		const { inviterId: aliceId, joinerId: bobId } = await connectPair(alice, bob, relayUrl, true);
		const { joinerId: carolId } = await connectPair(alice, carol, relayUrl, true);
		const { joinerId: daveId } = await connectPair(alice, dave, relayUrl, false);

		const tracker = renderArchetypeSpace("tracker", {
			title: "도쿄 여행",
			subtitle: "준비물 체크리스트",
			data: {
				items: [
					{ id: "i1", text: "여권 챙기기", done: false },
					{ id: "i2", text: "항공권 확인", done: false },
					{ id: "i3", text: "숙소 예약", done: false },
				],
			},
		});
		const created = await alice.ownerCall("/api/spaces", {
			method: "POST",
			body: JSON.stringify({
				id: "tokyo-trip",
				title: "도쿄 여행",
				description: "준비물 체크리스트",
				html: tracker.html,
				state: tracker.state,
			}),
		});
		expect(created.status).toBe(201);

		const daveBlockedShare = await alice.ownerCall("/api/spaces/tokyo-trip/share", {
			method: "POST",
			body: JSON.stringify({ contactId: daveId, role: "editor" }),
		});
		expect(daveBlockedShare.data.delivery.ok).toBe(false);
		expect(daveBlockedShare.data.delivery.error).toBe("HTTP 403");
		expect((await dave.ownerCall("/api/spaces")).data.items.length).toBe(0);
		await alice.ownerCall(`/api/spaces/tokyo-trip/share/${encodeURIComponent(daveId)}`, { method: "DELETE" });

		const sharedRes = await alice.ownerCall("/api/spaces/tokyo-trip/share", {
			method: "POST",
			body: JSON.stringify({ contactId: bobId, role: "editor" }),
		});
		expect(sharedRes.status).toBe(200);
		expect(sharedRes.data.delivery).toEqual({ ok: true, via: "direct" });
		expect(sharedRes.data.sharing.spaceKey).toBeUndefined();
		expect(sharedRes.data.sharing.members.length).toBe(2);

		const bobList = await bob.ownerCall("/api/spaces");
		expect(bobList.status).toBe(200);
		expect(bobList.data.items.length).toBe(1);
		const bobSpaceId: string = bobList.data.items[0].id;
		expect(bobList.data.items[0].shared.role).toBe("editor");

		const bobEdit1 = await bob.ownerCall(`/api/spaces/${encodeURIComponent(bobSpaceId)}/state`, {
			method: "PATCH",
			body: JSON.stringify({
				set: {
					items: [
						{ id: "i1", text: "여권 챙기기", done: true },
						{ id: "i2", text: "항공권 확인", done: false },
						{ id: "i3", text: "숙소 예약", done: false },
						{ id: "i4", text: "eSIM 구매", done: false },
					],
				},
			}),
		});
		expect(bobEdit1.status).toBe(200);
		expect(bobEdit1.data.sync.sent).toBe(1);

		const aliceDetail1 = await alice.ownerCall("/api/spaces/tokyo-trip");
		expect(aliceDetail1.data.state.data.items).toEqual([
			{ id: "i1", text: "여권 챙기기", done: true },
			{ id: "i2", text: "항공권 확인", done: false },
			{ id: "i3", text: "숙소 예약", done: false },
			{ id: "i4", text: "eSIM 구매", done: false },
		]);

		await setContactEndpoints(alice.dataDir, bobId, { directUrl: "http://127.0.0.1:1", relayUrl });
		await setContactEndpoints(bob.dataDir, aliceId, { directUrl: "http://127.0.0.1:1", relayUrl });

		await alice.ownerCall("/api/spaces/tokyo-trip/state", {
			method: "PATCH",
			body: JSON.stringify({
				set: {
					items: [
						{ id: "i1", text: "여권 챙기기", done: true },
						{ id: "i2", text: "항공권 확인", done: true },
						{ id: "i3", text: "숙소 예약", done: false },
						{ id: "i4", text: "eSIM 구매", done: false },
					],
				},
			}),
		});
		await bob.ownerCall(`/api/spaces/${encodeURIComponent(bobSpaceId)}/state`, {
			method: "PATCH",
			body: JSON.stringify({
				set: {
					items: [
						{ id: "i1", text: "여권 챙기기", done: true },
						{ id: "i2", text: "항공권 확인", done: false },
						{ id: "i3", text: "숙소 예약", done: true },
						{ id: "i4", text: "eSIM 구매", done: false },
					],
				},
			}),
		});

		const pullA = await alice.ownerCall("/api/network/relay/pull", { method: "POST", body: JSON.stringify({}) });
		const pullB = await bob.ownerCall("/api/network/relay/pull", { method: "POST", body: JSON.stringify({}) });
		expect(pullA.data.pulled).toBe(1);
		expect(pullB.data.pulled).toBe(1);

		const aliceAfterPull = await alice.ownerCall("/api/spaces/tokyo-trip");
		const bobAfterPull = await bob.ownerCall(`/api/spaces/${encodeURIComponent(bobSpaceId)}`);
		expect(aliceAfterPull.data.state.data.items).toEqual(bobAfterPull.data.state.data.items);
		expect(aliceAfterPull.data.state.data.items.find((x: any) => x.id === "i2").done).toBe(true);
		expect(aliceAfterPull.data.state.data.items.find((x: any) => x.id === "i3").done).toBe(true);

		await setContactEndpoints(alice.dataDir, bobId, { directUrl: bob.baseUrl, relayUrl });
		await setContactEndpoints(bob.dataDir, aliceId, { directUrl: alice.baseUrl, relayUrl });

		const aliceIdent = loadOrCreateIdentity(alice.dataDir, "Alice");
		const bobIdent = loadOrCreateIdentity(bob.dataDir, "Bob");
		const aliceSharingBefore = readSpaceSharing(alice.dataDir, "tokyo-trip")!;
		const badInviteEnv = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "space_invite",
			payload: {
				sharedId: "sh_tampered",
				title: "Tampered",
				html: tracker.html,
				htmlHash: "0000000000000000000000000000000000000000000000000000000000000000",
				uiRev: 1,
				state: {},
				spaceKey: aliceSharingBefore.spaceKey,
				keyVersion: 1,
				members: aliceSharingBefore.members,
				role: "editor",
				ownerId: aliceIdent.userId,
				ownerName: "Alice",
			},
		});
		expect(
			(
				await fetch(`${bob.baseUrl}/api/net/inbox`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(badInviteEnv),
				})
			).status,
		).toBe(400);

		const downgradeInviteEnv = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "space_invite",
			payload: {
				sharedId: aliceSharingBefore.sharedId,
				title: "Downgraded",
				html: tracker.html,
				htmlHash: sha256Hex(tracker.html),
				uiRev: 1,
				state: {},
				spaceKey: aliceSharingBefore.spaceKey,
				keyVersion: 1,
				members: aliceSharingBefore.members,
				role: "editor",
				ownerId: aliceIdent.userId,
				ownerName: "Alice",
			},
		});
		expect(
			(
				await fetch(`${bob.baseUrl}/api/net/inbox`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(downgradeInviteEnv),
				})
			).status,
		).toBe(409);

		const newTracker = renderArchetypeSpace("tracker", {
			title: "도쿄 여행 v2",
			subtitle: "최신 화면",
			data: { items: [] },
		});
		const uiPatch = await alice.ownerCall("/api/spaces/tokyo-trip", {
			method: "PATCH",
			body: JSON.stringify({ title: "도쿄 여행 v2", html: newTracker.html }),
		});
		expect(uiPatch.status).toBe(200);
		expect((await bob.ownerCall(`/api/spaces/${encodeURIComponent(bobSpaceId)}`)).data.meta.title).toBe("도쿄 여행 v2");

		const staleUiHash = sha256Hex(tracker.html);
		const aliceSharingCur = readSpaceSharing(alice.dataDir, "tokyo-trip")!;
		const staleUiEnv = sealEnvelope({
			sender: bobIdent,
			recipientUserId: aliceIdent.userId,
			recipientKxPub: aliceIdent.kxPub,
			kind: "space_ui_update",
			payload: {
				opId: "ui-stale-1",
				sharedId: aliceSharingCur.sharedId,
				keyVersion: aliceSharingCur.keyVersion,
				lamport: 1,
				title: "오래된 제목",
				html: tracker.html,
				htmlHash: staleUiHash,
				uiRev: 1,
				authorId: bobIdent.userId,
				authorName: "Bob",
				mac: macForSpaceOp(
					aliceSharingCur.spaceKey,
					macFieldsForUiUpdate({
						sharedId: aliceSharingCur.sharedId,
						keyVersion: aliceSharingCur.keyVersion,
						lamport: 1,
						title: "오래된 제목",
						htmlHash: staleUiHash,
						uiRev: 1,
						authorId: bobIdent.userId,
						opId: "ui-stale-1",
					}),
				),
			},
		});
		await fetch(`${alice.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(staleUiEnv),
		});
		expect((await alice.ownerCall("/api/spaces/tokyo-trip")).data.meta.title).toBe("도쿄 여행 v2");

		const shareCarol = await alice.ownerCall("/api/spaces/tokyo-trip/share", {
			method: "POST",
			body: JSON.stringify({ contactId: carolId, role: "editor" }),
		});
		expect(shareCarol.status).toBe(200);
		const carolSpaceId: string = (await carol.ownerCall("/api/spaces")).data.items[0].id;

		const kvBeforeDemote = readSpaceSharing(alice.dataDir, "tokyo-trip")!.keyVersion;
		const keyBeforeDemote = readSpaceSharing(alice.dataDir, "tokyo-trip")!.spaceKey;
		const demoteBob = await alice.ownerCall("/api/spaces/tokyo-trip/share", {
			method: "POST",
			body: JSON.stringify({ contactId: bobId, role: "viewer" }),
		});
		expect(demoteBob.status).toBe(200);
		expect(demoteBob.data.sharing.keyVersion).toBe(kvBeforeDemote + 1);
		expect(readSpaceSharing(alice.dataDir, "tokyo-trip")!.spaceKey).not.toBe(keyBeforeDemote);
		expect(readSpaceSharing(bob.dataDir, bobSpaceId)!.role).toBe("viewer");
		expect(readSpaceSharing(carol.dataDir, carolSpaceId)!.keyVersion).toBe(kvBeforeDemote + 1);

		const bobLocalRoPatch = await bob.ownerCall(`/api/spaces/${encodeURIComponent(bobSpaceId)}/state`, {
			method: "PATCH",
			body: JSON.stringify({ set: { hacked: true } }),
		});
		expect(bobLocalRoPatch.status).toBe(403);

		const oldSharedId = readSpaceSharing(alice.dataDir, "tokyo-trip")!.sharedId;
		const oldKey = readSpaceSharing(alice.dataDir, "tokyo-trip")!.spaceKey;
		const oldKv = readSpaceSharing(alice.dataDir, "tokyo-trip")!.keyVersion;

		const forgedViewerOp = sealEnvelope({
			sender: bobIdent,
			recipientUserId: aliceIdent.userId,
			recipientKxPub: aliceIdent.kxPub,
			kind: "space_state_op",
			payload: {
				opId: "op-viewer-forge",
				sharedId: oldSharedId,
				keyVersion: oldKv,
				lamport: 99,
				authorId: bobIdent.userId,
				set: { hacked: true },
				mac: macForSpaceOp(oldKey, [
					"space_state_op",
					oldSharedId,
					String(oldKv),
					"op-viewer-forge",
					"99",
					bobIdent.userId,
					sha256Hex(canonicalJson({ set: { hacked: true } })),
				]),
			},
		});
		expect(
			(
				await fetch(`${alice.baseUrl}/api/net/inbox`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(forgedViewerOp),
				})
			).status,
		).toBe(403);

		const omitBobMembers = readSpaceSharing(alice.dataDir, "tokyo-trip")!.members.filter(m => m.userId !== bobId);
		const omitEnv = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "space_members_update",
			payload: {
				sharedId: oldSharedId,
				keyVersion: oldKv,
				members: omitBobMembers,
				mac: macForSpaceOp(oldKey, macFieldsForMembersUpdate({ sharedId: oldSharedId, keyVersion: oldKv, members: omitBobMembers })),
			},
		});
		await fetch(`${bob.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(omitEnv),
		});
		expect(readSpaceSharing(bob.dataDir, bobSpaceId)!.revoked).toBe(true);
		expect(readSpaceSharing(bob.dataDir, bobSpaceId)!.spaceKey).toBe("");

		await setContactEndpoints(alice.dataDir, carolId, { directUrl: "http://127.0.0.1:1" });
		const removedRes = await alice.ownerCall(`/api/spaces/tokyo-trip/share/${encodeURIComponent(bobId)}`, { method: "DELETE" });
		expect(removedRes.status).toBe(200);
		const kvAfterRemove = removedRes.data.sharing.keyVersion;
		expect(readSpaceSharing(carol.dataDir, carolSpaceId)!.keyVersion).toBeLessThan(kvAfterRemove);

		await alice.ownerCall("/api/spaces/tokyo-trip/state", {
			method: "PATCH",
			body: JSON.stringify({ set: { catchupNote: "스냅샷으로 복구됨" } }),
		});

		await setContactEndpoints(alice.dataDir, carolId, { directUrl: carol.baseUrl, relayUrl });
		const syncRes = await requestSpaceSync(carol.dataDir, carolSpaceId);
		expect(syncRes.ok).toBe(true);

		const carolAfterCatchup = readSpaceSharing(carol.dataDir, carolSpaceId)!;
		expect(carolAfterCatchup.keyVersion).toBe(kvAfterRemove);
		expect(carolAfterCatchup.spaceKey).toBe(readSpaceSharing(alice.dataDir, "tokyo-trip")!.spaceKey);
		expect((await carol.ownerCall(`/api/spaces/${encodeURIComponent(carolSpaceId)}`)).data.state.data.catchupNote).toBe("스냅샷으로 복구됨");

		const carolEdit = await carol.ownerCall(`/api/spaces/${encodeURIComponent(carolSpaceId)}/state`, {
			method: "PATCH",
			body: JSON.stringify({ set: { budgetNote: "환전 완료" } }),
		});
		expect(carolEdit.status).toBe(200);
		expect(carolEdit.data.sync.sent).toBe(1);
		expect((await alice.ownerCall("/api/spaces/tokyo-trip")).data.state.data.budgetNote).toBe("환전 완료");
	} finally {
		relayServer.stop(true);
		alice.cleanup();
		bob.cleanup();
		carol.cleanup();
		dave.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("spaces-sync releases withSpaceLock before remote HTTP delivery and returns 409 on future keyVersion", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("alice");
	const bob = startNode("bob");

	let releaseGate!: () => void;
	let hitGate!: () => void;
	const gateHit = new Promise<void>(resolve => {
		hitGate = resolve;
	});
	const gateOpen = new Promise<void>(resolve => {
		releaseGate = resolve;
	});
	const slowPeer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const url = new URL(req.url);
			if (req.method === "POST" && url.pathname === "/api/net/inbox") {
				hitGate();
				await gateOpen;
				return Response.json({ ok: true }, { headers: { "x-dotz-net": "1" } });
			}
			return new Response("not found", { status: 404 });
		},
	});

	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		const { joinerId: bobId } = await connectPair(alice, bob, bob.baseUrl, true);
		const deck = renderArchetypeSpace("tracker", { title: "잠금 테스트", data: { items: [] } });
		expect(
			(
				await alice.ownerCall("/api/spaces", {
					method: "POST",
					body: JSON.stringify({ id: "lock-test", title: "잠금 테스트", html: deck.html, state: deck.state }),
				})
			).status,
		).toBe(201);

		const shareRes = await alice.ownerCall("/api/spaces/lock-test/share", {
			method: "POST",
			body: JSON.stringify({ contactId: bobId, role: "editor" }),
		});
		expect(shareRes.status).toBe(200);
		const bobSpaces = await bob.ownerCall("/api/spaces");
		const bobSpaceId: string = bobSpaces.data.items[0].id;
		const bobSharing = readSpaceSharing(bob.dataDir, bobSpaceId)!;

		const aliceIdent = loadOrCreateIdentity(alice.dataDir, "alice");
		const bobIdent = loadOrCreateIdentity(bob.dataDir, "bob");
		const futureKv = bobSharing.keyVersion + 1;
		const futureStateOp = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "space_state_op",
			payload: {
				opId: "op-future-kv",
				sharedId: bobSharing.sharedId,
				keyVersion: futureKv,
				lamport: 50,
				authorId: aliceIdent.userId,
				set: { x: 1 },
				mac: "dummy",
			},
		});
		const futureStateRes = await fetch(`${bob.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(futureStateOp),
		});
		expect(futureStateRes.status).toBe(409);

		const futureUiOp = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "space_ui_update",
			payload: {
				opId: "ui-future-kv",
				sharedId: bobSharing.sharedId,
				keyVersion: futureKv,
				lamport: 51,
				title: "v2",
				html: deck.html,
				htmlHash: sha256Hex(deck.html),
				uiRev: 2,
				authorId: aliceIdent.userId,
				mac: "dummy",
			},
		});
		const futureUiRes = await fetch(`${bob.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(futureUiOp),
		});
		expect(futureUiRes.status).toBe(409);
		expect(isPermanentPoisonError({ name: "SpaceError", status: 409 })).toEqual({ permanent: false, status: 409 });

		await setContactEndpoints(alice.dataDir, bobId, { directUrl: slowPeer.url.origin });
		const stateBroadcast = broadcastLocalStateChange(alice.dataDir, {
			spaceId: "lock-test",
			patch: { set: { step: 1 } },
			prevData: deck.state,
		});
		await gateHit;
		const lockRanWhileInFlight = await withSpaceLock(alice.dataDir, "lock-test", () => "acquired");
		expect(lockRanWhileInFlight).toBe("acquired");
		releaseGate();
		const stateSent = await stateBroadcast;
		expect(stateSent.sent).toBe(1);
		expect(stateSent.opId).toBeTruthy();

		const uiSent = await broadcastLocalUiChange(alice.dataDir, {
			spaceId: "lock-test",
			html: deck.html,
			title: "잠금 테스트",
			uiRev: 2,
		});
		expect(uiSent.sent).toBe(1);
	} finally {
		releaseGate();
		slowPeer.stop(true);
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("internal converge keys are stripped outbound and blocked/preserved inbound across invite, state_op, and snapshot", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("alice-priv");
	const bob = startNode("bob-priv");
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		const { joinerId: bobId } = await connectPair(alice, bob, bob.baseUrl, true);
		const space = renderArchetypeSpace("tracker", { title: "공유 체크리스트", data: { items: [{ id: "t1", text: "준비", done: false }] } });
		const privateState = {
			...space.state,
			_pendingConverge: [{ id: "p1", sigKey: "k1", summary: "비밀 메일 제안", op: { spaceId: "priv-s", op: "tracker_add", text: "비밀", confidence: 0.9, certainty: "confirmed", summary: "비밀" } }],
			_convergedKeys: ["secret-mail-1"],
			_convergeLog: [{ at: "2026-12-26T00:00:00.000Z", key: "secret-mail-1", summary: "비밀 로그" }],
		};
		await alice.ownerCall("/api/spaces", {
			method: "POST",
			body: JSON.stringify({ id: "priv-s", title: "공유 체크리스트", html: space.html, state: privateState }),
		});

		const shareRes = await alice.ownerCall("/api/spaces/priv-s/share", {
			method: "POST",
			body: JSON.stringify({ contactId: bobId, role: "editor" }),
		});
		expect(shareRes.status).toBe(200);
		const bobSpaces = (await bob.ownerCall("/api/spaces")).data.items;
		const bobSpaceId = bobSpaces[0].id as string;
		const bobInitial = (await bob.ownerCall(`/api/spaces/${encodeURIComponent(bobSpaceId)}`)).data.state.data;
		expect(bobInitial._pendingConverge).toBeUndefined();
		expect(bobInitial._convergedKeys).toBeUndefined();
		expect(bobInitial._convergeLog).toBeUndefined();

		const noop = prepareLocalStateChange(alice.dataDir, {
			spaceId: "priv-s",
			patch: { set: { _pendingConverge: [{ id: "p2" }], _convergedKeys: ["k2"], _convergeLog: [] } },
			prevData: privateState,
		});
		expect(noop).toBeUndefined();

		const mixed = prepareLocalStateChange(alice.dataDir, {
			spaceId: "priv-s",
			patch: { set: { note: "공개 메모", _pendingConverge: [{ id: "p3" }], _convergedKeys: ["k3"] } },
			prevData: privateState,
		});
		expect(mixed).toBeDefined();
		expect((mixed!.payload.set as Record<string, unknown>).note).toBe("공개 메모");
		expect((mixed!.payload.set as Record<string, unknown>)._pendingConverge).toBeUndefined();
		expect((mixed!.payload.set as Record<string, unknown>)._convergedKeys).toBeUndefined();

		const bobIdent = loadOrCreateIdentity(bob.dataDir);
		const aliceIdent = loadOrCreateIdentity(alice.dataDir);
		const bobSharing = readSpaceSharing(bob.dataDir, bobSpaceId)!;
		const spoofSet = {
			note: "밥이 수정",
			_pendingConverge: [{ id: "spoof", sigKey: "sk", summary: "악성 제안", op: { spaceId: "priv-s", op: "tracker_add", text: "spoof", confidence: 0.99, certainty: "confirmed", summary: "spoof" } }],
			_convergedKeys: ["spoof-key"],
			_convergeLog: [{ at: "2026-12-26T00:00:00.000Z", key: "spoof", summary: "spoof" }],
		};
		const spoofLamport = bobSharing.lamport + 5;
		const spoofOpId = "spoof-op-1";
		const spoofEnv = sealEnvelope({
			sender: bobIdent,
			recipientUserId: aliceIdent.userId,
			recipientKxPub: aliceIdent.kxPub,
			kind: "space_state_op",
			payload: {
				opId: spoofOpId,
				sharedId: bobSharing.sharedId,
				keyVersion: bobSharing.keyVersion,
				lamport: spoofLamport,
				authorId: bobIdent.userId,
				authorName: "bob",
				set: spoofSet,
				mac: macForSpaceOp(
					bobSharing.spaceKey,
					macFieldsForStateOp({ sharedId: bobSharing.sharedId, keyVersion: bobSharing.keyVersion, opId: spoofOpId, lamport: spoofLamport, authorId: bobIdent.userId, set: spoofSet }),
				),
			},
		});
		const spoofRes = await fetch(`${alice.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(spoofEnv),
		});
		expect(spoofRes.status).toBe(200);
		const aliceAfterSpoof = (await alice.ownerCall("/api/spaces/priv-s")).data.state.data;
		expect(aliceAfterSpoof.note).toBe("밥이 수정");
		expect(aliceAfterSpoof._pendingConverge).toEqual(privateState._pendingConverge);
		expect(aliceAfterSpoof._convergedKeys).toEqual(["secret-mail-1"]);
		expect(aliceAfterSpoof._convergeLog).toEqual(privateState._convergeLog);

		const snapRes = await requestSpaceSync(bob.dataDir, bobSpaceId);
		expect(snapRes.ok).toBe(true);
		const bobAfterSnap = (await bob.ownerCall(`/api/spaces/${encodeURIComponent(bobSpaceId)}`)).data.state.data;
		expect(bobAfterSnap._pendingConverge).toBeUndefined();
		expect(bobAfterSnap._convergedKeys).toBeUndefined();
		expect(bobAfterSnap._convergeLog).toBeUndefined();
	} finally {
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("metadata-only PATCH and rollback preserve remote sharing.uiAuthorId without trust laundering", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("TrustAlice");
	const bob = startNode("TrustBob");
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		const { inviterId: aliceId, joinerId: bobId } = await connectPair(alice, bob, bob.baseUrl, true);
		const baseSpace = renderArchetypeSpace("tracker", { title: "신뢰 검증 스페이스", data: { items: [{ id: "t1", text: "항목", done: false }] } });
		await alice.ownerCall("/api/spaces", {
			method: "POST",
			body: JSON.stringify({ id: "trust-sp", title: "신뢰 검증 스페이스", html: baseSpace.html, state: baseSpace.state }),
		});
		expect((await alice.ownerCall("/api/spaces/trust-sp/share", {
			method: "POST",
			body: JSON.stringify({ contactId: bobId, role: "editor" }),
		})).status).toBe(200);

		const bobSpaceId = (await bob.ownerCall("/api/spaces")).data.items[0].id as string;
		const remoteHtml = "<!doctype html><html><body><main><h1>Remote Bob UI v2</h1></main></body></html>";
		expect((await bob.ownerCall(`/api/spaces/${encodeURIComponent(bobSpaceId)}`, {
			method: "PATCH",
			body: JSON.stringify({ title: "밥이 바꾼 화면", html: remoteHtml }),
		})).status).toBe(200);
		expect(readSpaceSharing(alice.dataDir, "trust-sp")?.uiAuthorId).toBe(bobId);

		const metaOnlyPatch = await alice.ownerCall("/api/spaces/trust-sp", {
			method: "PATCH",
			body: JSON.stringify({ title: "제목만 수정", description: "설명만 수정" }),
		});
		expect(metaOnlyPatch.status).toBe(200);
		expect(readSpaceSharing(alice.dataDir, "trust-sp")?.uiAuthorId).toBe(bobId);

		const historyItems = (await alice.ownerCall("/api/spaces/trust-sp/history")).data.items as Array<{ id: string }>;
		expect(historyItems.length).toBeGreaterThan(0);
		const rollbackRes = await alice.ownerCall("/api/spaces/trust-sp/rollback", {
			method: "POST",
			body: JSON.stringify({ snapId: historyItems[0]!.id }),
		});
		expect(rollbackRes.status).toBe(200);
		expect(readSpaceSharing(alice.dataDir, "trust-sp")?.uiAuthorId).toBe(bobId);

		const ownerHtmlPatch = await alice.ownerCall("/api/spaces/trust-sp", {
			method: "PATCH",
			body: JSON.stringify({ html: "<!doctype html><html><body><main><h1>Owner Fresh UI</h1></main></body></html>" }),
		});
		expect(ownerHtmlPatch.status).toBe(200);
		expect(readSpaceSharing(alice.dataDir, "trust-sp")?.uiAuthorId).toBe(aliceId);
	} finally {
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("owner deleting a shared space propagates space_deleted to peers, is idempotent, and bypasses sharedSpaces=false", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("DelAlice");
	const bob = startNode("DelBob");
	const carol = startNode("DelCarol");
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		await carol.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: carol.baseUrl }) });
		const { inviterId: aliceId, joinerId: bobId } = await connectPair(alice, bob, bob.baseUrl, true);
		const { joinerId: carolId } = await connectPair(alice, carol, carol.baseUrl, true);

		const space = renderArchetypeSpace("tracker", { title: "자동 삭제 테스트", data: { items: [{ id: "i1", text: "항목", done: false }] } });
		await alice.ownerCall("/api/spaces", {
			method: "POST",
			body: JSON.stringify({ id: "auto-del-sp", title: "자동 삭제 테스트", html: space.html, state: space.state }),
		});
		expect((await alice.ownerCall("/api/spaces/auto-del-sp/share", { method: "POST", body: JSON.stringify({ contactId: bobId, role: "editor" }) })).status).toBe(200);
		expect((await alice.ownerCall("/api/spaces/auto-del-sp/share", { method: "POST", body: JSON.stringify({ contactId: carolId, role: "viewer" }) })).status).toBe(200);

		const bobSpaceId = (await bob.ownerCall("/api/spaces")).data.items[0].id as string;
		const carolSpaceId = (await carol.ownerCall("/api/spaces")).data.items[0].id as string;
		const sharedId = readSpaceSharing(alice.dataDir, "auto-del-sp")!.sharedId;
		expect(getSpace(bob.dataDir, bobSpaceId)).toBeDefined();
		expect(getSpace(carol.dataDir, carolSpaceId)).toBeDefined();

		const turnOffRes = await carol.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}/policy`, {
			method: "PATCH",
			body: JSON.stringify({ sharedSpaces: false }),
		});
		expect(turnOffRes.status).toBe(200);

		bob.events.length = 0;
		carol.events.length = 0;

		const delRes = await alice.ownerCall("/api/spaces/auto-del-sp", { method: "DELETE" });
		expect(delRes.status).toBe(200);
		expect(delRes.data).toMatchObject({
			ok: true,
			id: "auto-del-sp",
			removed: "auto-del-sp",
			trashId: delRes.data.removedName,
			sync: { sent: 2, total: 2 },
		});
		expect(getSpace(alice.dataDir, "auto-del-sp")).toBeUndefined();
		expect(getSpace(bob.dataDir, bobSpaceId)).toBeUndefined();
		expect(getSpace(carol.dataDir, carolSpaceId)).toBeUndefined();
		expect((await bob.ownerCall("/api/spaces")).data.items).toEqual([]);
		expect((await carol.ownerCall("/api/spaces")).data.items).toEqual([]);
		expect(bob.events.some(e => e.kind === "space_changed" && e.id === bobSpaceId && e.op === "deleted")).toBe(true);
		expect(carol.events.some(e => e.kind === "space_changed" && e.id === carolSpaceId && e.op === "deleted")).toBe(true);

		const aliceIdent = loadOrCreateIdentity(alice.dataDir);
		const bobIdent = loadOrCreateIdentity(bob.dataDir);
		const aliceOnBob = getContact(bob.dataDir, aliceId)!;
		const replayPayload = { sharedId, keyVersion: 1, deletedBy: aliceId, deletedAt: new Date().toISOString() };
		const replayEnv = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "space_deleted",
			payload: replayPayload,
		});
		const directDup = await handleInboundSpaceEnvelope({
			dataDir: bob.dataDir,
			contact: aliceOnBob,
			envelope: replayEnv,
			payload: replayPayload,
			broadcast: ev => bob.events.push(ev),
		});
		expect(directDup).toEqual({ ok: true, kind: "space_deleted", alreadyRemoved: true });

		const inboxDup = await fetch(`${bob.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(replayEnv),
			signal: AbortSignal.timeout(5000),
		});
		expect(inboxDup.status).toBe(200);
	} finally {
		alice.cleanup();
		bob.cleanup();
		carol.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("non-owner local DELETE does not delete owner space and forged space_deleted from non-owner is rejected with 403", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("GuardAlice");
	const bob = startNode("GuardBob");
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		const { inviterId: aliceId, joinerId: bobId } = await connectPair(alice, bob, bob.baseUrl, true);

		const space = renderArchetypeSpace("tracker", { title: "소유자 보호 스페이스", data: { items: [{ id: "i1", text: "항목", done: false }] } });
		await alice.ownerCall("/api/spaces", {
			method: "POST",
			body: JSON.stringify({ id: "owner-guard-sp", title: "소유자 보호 스페이스", html: space.html, state: space.state }),
		});
		expect((await alice.ownerCall("/api/spaces/owner-guard-sp/share", { method: "POST", body: JSON.stringify({ contactId: bobId, role: "editor" }) })).status).toBe(200);

		const bobSpaceId = (await bob.ownerCall("/api/spaces")).data.items[0].id as string;
		const sharedId = readSpaceSharing(alice.dataDir, "owner-guard-sp")!.sharedId;
		expect(prepareSpaceDeleteSync(bob.dataDir, bobSpaceId)).toBeUndefined();

		const aliceIdent = loadOrCreateIdentity(alice.dataDir);
		const bobIdent = loadOrCreateIdentity(bob.dataDir);
		const forgedPayload = { sharedId, keyVersion: 1, deletedBy: bobId, deletedAt: new Date().toISOString() };
		const forgedEnv = sealEnvelope({
			sender: bobIdent,
			recipientUserId: aliceIdent.userId,
			recipientKxPub: aliceIdent.kxPub,
			kind: "space_deleted",
			payload: forgedPayload,
		});
		const forgedRes = await fetch(`${alice.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(forgedEnv),
			signal: AbortSignal.timeout(5000),
		});
		expect(forgedRes.status).toBe(403);
		expect(getSpace(alice.dataDir, "owner-guard-sp")).toBeDefined();

		const bobDelRes = await bob.ownerCall(`/api/spaces/${encodeURIComponent(bobSpaceId)}`, { method: "DELETE" });
		expect(bobDelRes.status).toBe(200);
		expect(bobDelRes.data.ok).toBe(true);
		expect(bobDelRes.data.sync).toBeUndefined();
		expect(getSpace(bob.dataDir, bobSpaceId)).toBeUndefined();
		expect(getSpace(alice.dataDir, "owner-guard-sp")).toBeDefined();
		expect(readSpaceSharing(alice.dataDir, "owner-guard-sp")?.ownerId).toBe(aliceId);
	} finally {
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("space_alert: broadcast, receive, truncation, MAC, duplicate opId, viewer/revoked/sharedSpaces guards, and keyVersion mismatch need_sync", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("AlertAlice");
	const bob = startNode("AlertBob");
	const carol = startNode("AlertCarol");
	const relayServer = Bun.serve({ port: 0, fetch: createRelayHandler() });
	const relayUrl = `http://127.0.0.1:${relayServer.port}`;
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl, relayUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl, relayUrl }) });
		await carol.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: carol.baseUrl, relayUrl }) });
		const { inviterId: aliceId, joinerId: bobId } = await connectPair(alice, bob, relayUrl, true);
		const { joinerId: carolId } = await connectPair(alice, carol, relayUrl, true);

		const space = renderArchetypeSpace("tracker", { title: "공유 알림 보드", data: { items: [{ id: "i1", text: "항목", done: false }] } });
		await alice.ownerCall("/api/spaces", {
			method: "POST",
			body: JSON.stringify({ id: "alert-sp", title: "공유 알림 보드", html: space.html, state: space.state }),
		});

		expect(await broadcastSpaceAlert(alice.dataDir, { spaceId: "alert-sp", body: "미공유 스페이스" })).toEqual({ sent: 0 });
		await expect(broadcastSpaceAlert(alice.dataDir, { spaceId: "alert-sp", body: "   " })).rejects.toThrow(/비어/);

		expect((await alice.ownerCall("/api/spaces/alert-sp/share", { method: "POST", body: JSON.stringify({ contactId: bobId, role: "editor" }) })).status).toBe(200);
		expect((await alice.ownerCall("/api/spaces/alert-sp/share", { method: "POST", body: JSON.stringify({ contactId: carolId, role: "viewer" }) })).status).toBe(200);

		const bobSpaceId = (await bob.ownerCall("/api/spaces")).data.items[0].id as string;
		const carolSpaceId = (await carol.ownerCall("/api/spaces")).data.items[0].id as string;

		const longTitle = `${"가".repeat(SPACE_ALERT_TITLE_MAX - 1)}😀끝`;
		const longBody = `${"나".repeat(SPACE_ALERT_BODY_MAX - 1)}🚀끝`;
		const sentRes = await broadcastSpaceAlert(alice.dataDir, {
			spaceId: "alert-sp",
			title: longTitle,
			body: longBody,
			alertKey: "watch:feed",
			authorKind: "agent",
		});
		expect(sentRes.sent).toBe(2);
		expect(sentRes.opId).toBeTruthy();

		expect(bob.alerts).toHaveLength(1);
		expect(bob.alerts[0]).toMatchObject({
			spaceId: bobSpaceId,
			opId: sentRes.opId,
			authorId: aliceId,
			alertKey: "watch:feed",
		});
		expect(bob.alerts[0]!.title.length).toBeLessThanOrEqual(SPACE_ALERT_TITLE_MAX);
		expect(bob.alerts[0]!.body.length).toBeLessThanOrEqual(SPACE_ALERT_BODY_MAX);
		expect(bob.alerts[0]!.title.charCodeAt(bob.alerts[0]!.title.length - 1)).not.toBeGreaterThanOrEqual(0xd800);
		expect(bob.alerts[0]!.body.charCodeAt(bob.alerts[0]!.body.length - 1)).not.toBeGreaterThanOrEqual(0xd800);
		expect(carol.alerts).toHaveLength(1);
		expect(carol.alerts[0]!.spaceId).toBe(carolSpaceId);

		const bobSharing = readSpaceSharing(bob.dataDir, bobSpaceId)!;
		expect(bobSharing.seenOps).toContain(sentRes.opId!);
		expect(bobSharing.activity.some(a => a.kind === "alert" && a.id === sentRes.opId)).toBe(true);
		expect(bob.events.some(e => e.kind === "space_changed" && e.id === bobSpaceId && e.op === "updated")).toBe(true);

		const aliceContactOnBob = getContact(bob.dataDir, aliceId)!;
		const aliceIdent = loadOrCreateIdentity(alice.dataDir);
		const bobIdent = loadOrCreateIdentity(bob.dataDir);
		const carolIdent = loadOrCreateIdentity(carol.dataDir);
		const aliceSharing = readSpaceSharing(alice.dataDir, "alert-sp")!;

		const dupAt = new Date().toISOString();
		const dupPayload = {
			opId: sentRes.opId!,
			sharedId: aliceSharing.sharedId,
			keyVersion: aliceSharing.keyVersion,
			authorId: aliceId,
			authorName: aliceIdent.displayName,
			authorKind: "agent",
			title: "중복 테스트",
			body: "중복 본문",
			at: dupAt,
			alertKey: "watch:feed",
			mac: macForSpaceOp(
				aliceSharing.spaceKey,
				macFieldsForAlert({
					sharedId: aliceSharing.sharedId,
					keyVersion: aliceSharing.keyVersion,
					opId: sentRes.opId!,
					authorId: aliceId,
					title: "중복 테스트",
					body: "중복 본문",
					at: dupAt,
					alertKey: "watch:feed",
				}),
			),
		};
		const dupEnv = sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "space_alert", payload: dupPayload });
		let dupAlertCalls = 0;
		const dupResult = await handleInboundSpaceEnvelope({
			dataDir: bob.dataDir,
			contact: aliceContactOnBob,
			envelope: dupEnv,
			payload: dupPayload,
			broadcast: ev => bob.events.push(ev),
			onSpaceAlert: () => {
				dupAlertCalls++;
			},
		});
		expect(dupResult).toMatchObject({ ok: true, kind: "space_alert", spaceId: bobSpaceId, opId: sentRes.opId, duplicate: true });
		expect(dupAlertCalls).toBe(0);

		const badMacPayload = { ...dupPayload, opId: "op-bad-mac", mac: "invalid-mac" };
		const badMacEnv = sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "space_alert", payload: badMacPayload });
		await expect(handleInboundSpaceEnvelope({
			dataDir: bob.dataDir,
			contact: aliceContactOnBob,
			envelope: badMacEnv,
			payload: badMacPayload,
			broadcast: () => {},
		})).rejects.toThrow(/MAC/);

		const forgedAuthorPayload = { ...dupPayload, opId: "op-forged-author", authorId: bobId };
		const forgedAuthorEnv = sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "space_alert", payload: forgedAuthorPayload });
		await expect(handleInboundSpaceEnvelope({
			dataDir: bob.dataDir,
			contact: aliceContactOnBob,
			envelope: forgedAuthorEnv,
			payload: forgedAuthorPayload,
			broadcast: () => {},
		})).rejects.toThrow(/작성자/);

		expect(prepareLocalSpaceAlert(carol.dataDir, { spaceId: carolSpaceId, body: "뷰어 로컬 시도" })).toBeUndefined();
		expect(await broadcastSpaceAlert(carol.dataDir, { spaceId: carolSpaceId, body: "뷰어 전송 시도" })).toEqual({ sent: 0 });
		const carolContactOnAlice = getContact(alice.dataDir, carolId)!;
		const viewerAt = new Date().toISOString();
		const viewerPayload = {
			opId: "op-viewer-forged",
			sharedId: aliceSharing.sharedId,
			keyVersion: aliceSharing.keyVersion,
			authorId: carolId,
			title: "뷰어 위조",
			body: "뷰어 알림",
			at: viewerAt,
			mac: macForSpaceOp(
				aliceSharing.spaceKey,
				macFieldsForAlert({
					sharedId: aliceSharing.sharedId,
					keyVersion: aliceSharing.keyVersion,
					opId: "op-viewer-forged",
					authorId: carolId,
					title: "뷰어 위조",
					body: "뷰어 알림",
					at: viewerAt,
				}),
			),
		};
		const viewerEnv = sealEnvelope({ sender: carolIdent, recipientUserId: aliceIdent.userId, recipientKxPub: aliceIdent.kxPub, kind: "space_alert", payload: viewerPayload });
		await expect(handleInboundSpaceEnvelope({
			dataDir: alice.dataDir,
			contact: carolContactOnAlice,
			envelope: viewerEnv,
			payload: viewerPayload,
			broadcast: () => {},
		})).rejects.toThrow(/보기 전용/);

		const highKvPayload = { ...dupPayload, opId: "op-high-kv", keyVersion: aliceSharing.keyVersion + 2 };
		const highKvEnv = sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "space_alert", payload: highKvPayload });
		await expect(handleInboundSpaceEnvelope({
			dataDir: bob.dataDir,
			contact: aliceContactOnBob,
			envelope: highKvEnv,
			payload: highKvPayload,
			broadcast: () => {},
		})).rejects.toMatchObject({ status: 409 });

		expect((await bob.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}/policy`, {
			method: "PATCH",
			body: JSON.stringify({ sharedSpaces: false }),
		})).status).toBe(200);
		const disabledContact = getContact(bob.dataDir, aliceId)!;
		const policyBlockedPayload = { ...dupPayload, opId: "op-policy-off" };
		const policyBlockedEnv = sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "space_alert", payload: policyBlockedPayload });
		await expect(handleInboundSpaceEnvelope({
			dataDir: bob.dataDir,
			contact: disabledContact,
			envelope: policyBlockedEnv,
			payload: policyBlockedPayload,
			broadcast: () => {},
		})).rejects.toMatchObject({ status: 403 });

		expect((await bob.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}/policy`, {
			method: "PATCH",
			body: JSON.stringify({ sharedSpaces: true }),
		})).status).toBe(200);
		expect((await alice.ownerCall(`/api/spaces/alert-sp/share/${encodeURIComponent(carolId)}`, { method: "DELETE" })).status).toBe(200);
		expect(readSpaceSharing(carol.dataDir, carolSpaceId)?.revoked).toBe(true);
		const aliceContactOnCarol = getContact(carol.dataDir, aliceId)!;
		const revokedPayload = { ...dupPayload, opId: "op-revoked-carol", keyVersion: readSpaceSharing(alice.dataDir, "alert-sp")!.keyVersion };
		const revokedEnv = sealEnvelope({ sender: aliceIdent, recipientUserId: carolIdent.userId, recipientKxPub: carolIdent.kxPub, kind: "space_alert", payload: revokedPayload });
		await expect(handleInboundSpaceEnvelope({
			dataDir: carol.dataDir,
			contact: aliceContactOnCarol,
			envelope: revokedEnv,
			payload: revokedPayload,
			broadcast: () => {},
		})).rejects.toMatchObject({ status: 403 });

		const bobAfterRotate = readSpaceSharing(bob.dataDir, bobSpaceId)!;
		expect(bobAfterRotate.keyVersion).toBe(2);
		const lowKvPayload = { ...dupPayload, opId: "op-low-kv", keyVersion: 1 };
		const lowKvEnv = sealEnvelope({ sender: aliceIdent, recipientUserId: bobIdent.userId, recipientKxPub: bobIdent.kxPub, kind: "space_alert", payload: lowKvPayload });
		await expect(handleInboundSpaceEnvelope({
			dataDir: bob.dataDir,
			contact: getContact(bob.dataDir, aliceId)!,
			envelope: lowKvEnv,
			payload: lowKvPayload,
			broadcast: () => {},
		})).rejects.toMatchObject({ status: 403 });
	} finally {
		alice.cleanup();
		bob.cleanup();
		carol.cleanup();
		relayServer.stop(true);
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});
