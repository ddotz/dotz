import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayHandler } from "../extras/cf-net-relay/worker.ts";
import { cfg } from "./config.ts";
import { setQuickTunnelForTest, stopQuickTunnel } from "./net-auto-tunnel.ts";
import { loadNetSettings, resolveEffectiveNetSettings, saveNetSettings } from "./net-contacts.ts";
import { createSpace, loadSpaces, removeSpace } from "./spaces.ts";
import { renderArchetypeSpace } from "./spaces-archetypes.ts";
import { broadcastSpaceAlert, type SpaceAlertEvent } from "./spaces-sync.ts";
import { macFieldsForAlert, macForSpaceOp, readSpaceSharing, writeSpaceSharing } from "./spaces-sync-core.ts";
import { dismissNotice, onNoticeUnread, type Notice } from "./notices.ts";
import { recordSpaceAlertNotice } from "./notices-signals.ts";
import { deliverSpaceAlert } from "./outbound.ts";
import { register, unregister, type Adapter, type OutMsg } from "./messenger.ts";
import { makeRoute } from "./routes.ts";
import { loadOrCreateIdentity, sealEnvelope } from "./net-crypto.ts";
import {
	checkRelayProvisionStatus,
	parseWorkersDevUrl,
	provisionUserRelay,
	startWranglerLogin,
	stopRelayLogin,
} from "./net-relay-provision.ts";
import { createRateLimiter, startNetworkBackgroundSync } from "./net-transport.ts";
import {
	createRelayEnvelopeHandler,
	deliverA2AProposalForSpace,
	installNetworkAutoHeal,
	routeNetworkOwner,
	routeNetworkPublic,
	type NetworkRouteDeps,
} from "./routes-network.ts";
import { advance } from "./runtime/test-clock.ts";
import { writeSecretFile } from "./secretbox.ts";

const OWNER_TOKEN = "test-owner-secret";
const AGENT_TOKEN = "test-agent-secret";

function startNode(name: string, extraDeps?: Partial<NetworkRouteDeps>) {
	const dataDir = mkdtempSync(join(tmpdir(), `dotz-net-node-${name}-`));
	const events: unknown[] = [];
	const baseDeps: NetworkRouteDeps = {
		dataDir,
		broadcast: ev => events.push(ev),
		defaultName: name,
		...extraDeps,
	};
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const pub = await routeNetworkPublic(req, url, baseDeps);
			if (pub) return pub;
			const tok = req.headers.get("x-dotz-token");
			if (tok !== OWNER_TOKEN && tok !== AGENT_TOKEN) {
				return new Response("forbidden", { status: 403 });
			}
			const owner = await routeNetworkOwner(req, url, { ...baseDeps, isAgent: tok === AGENT_TOKEN });
			if (owner) return owner;
			return new Response("not found", { status: 404 });
		},
	});
	const baseUrl = `http://127.0.0.1:${server.port}`;
	const callAs = async (token: string, path: string, init?: RequestInit) => {
		const res = await fetch(`${baseUrl}${path}`, {
			...init,
			headers: {
				"content-type": "application/json",
				"x-dotz-token": token,
				...(init?.headers ?? {}),
			},
			signal: AbortSignal.timeout(5000),
		});
		return { status: res.status, data: (await res.json().catch(() => null)) as any };
	};
	return {
		dataDir,
		events,
		server,
		baseUrl,
		ownerCall: (path: string, init?: RequestInit) => callAs(OWNER_TOKEN, path, init),
		agentCall: (path: string, init?: RequestInit) => callAs(AGENT_TOKEN, path, init),
		cleanup: () => {
			server.stop(true);
			rmSync(dataDir, { recursive: true, force: true });
		},
	};
}

test("2-node E2E: invite -> direct approve -> verify -> A2A thread -> owner-only guard -> replay/chunked/public hardening", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("Alice");
	const bob = startNode("Bob");
	const relayServer = Bun.serve({ port: 0, fetch: createRelayHandler() });
	const relayUrl = `http://127.0.0.1:${relayServer.port}`;

	try {
		const agentPatchMe = await alice.agentCall("/api/network/me", {
			method: "PATCH",
			body: JSON.stringify({ displayName: "Hacked" }),
		});
		expect(agentPatchMe.status).toBe(403);
		expect(agentPatchMe.data.code).toBe("owner_only");

		const aMe = await alice.ownerCall("/api/network/me", {
			method: "PATCH",
			body: JSON.stringify({ displayName: "Alice", directUrl: alice.baseUrl, relayUrl }),
		});
		expect(aMe.status).toBe(200);
		const aliceId: string = aMe.data.identity.userId;

		const bMe = await bob.ownerCall("/api/network/me", {
			method: "PATCH",
			body: JSON.stringify({ displayName: "Bob", directUrl: bob.baseUrl, relayUrl }),
		});
		expect(bMe.status).toBe(200);
		const bobId: string = bMe.data.identity.userId;

		const invRes = await alice.ownerCall("/api/network/invites", {
			method: "POST",
			body: JSON.stringify({ note: "친구 연결" }),
		});
		expect(invRes.status).toBe(201);
		const code: string = invRes.data.code;

		const agentAccept = await bob.agentCall("/api/network/invites/accept", {
			method: "POST",
			body: JSON.stringify({ code }),
		});
		expect(agentAccept.status).toBe(403);
		expect(agentAccept.data.code).toBe("owner_only");

		const acceptRes = await bob.ownerCall("/api/network/invites/accept", {
			method: "POST",
			body: JSON.stringify({ code }),
		});
		expect(acceptRes.status).toBe(201);
		expect(acceptRes.data.delivery).toEqual({ ok: true, via: "direct" });
		expect(acceptRes.data.contact.status).toBe("pending_out");
		expect(alice.events.some((e: any) => e.kind === "net_event" && e.event === "invite_received")).toBe(true);

		const agentApproveContact = await alice.agentCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, {
			method: "POST",
			body: JSON.stringify({ policy: { preset: "family" } }),
		});
		expect(agentApproveContact.status).toBe(403);
		expect(agentApproveContact.data.code).toBe("owner_only");

		const approveRes = await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, {
			method: "POST",
			body: JSON.stringify({ policy: { preset: "friend" } }),
		});
		expect(approveRes.status).toBe(200);
		expect(approveRes.data.contact.status).toBe("active");
		expect(approveRes.data.delivery).toEqual({ ok: true, via: "direct" });

		const agentVerify = await alice.agentCall(`/api/network/contacts/${encodeURIComponent(bobId)}/verify`, {
			method: "POST",
			body: JSON.stringify({ verified: true }),
		});
		expect(agentVerify.status).toBe(403);
		expect(agentVerify.data.code).toBe("owner_only");

		const verifyRes = await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/verify`, {
			method: "POST",
			body: JSON.stringify({ verified: true }),
		});
		expect(verifyRes.status).toBe(200);
		expect(verifyRes.data.contact.verified).toBe(true);
		expect(typeof verifyRes.data.contact.verifiedAt).toBe("string");

		const agentPolicy = await alice.agentCall(`/api/network/contacts/${encodeURIComponent(bobId)}/policy`, {
			method: "PATCH",
			body: JSON.stringify({ sharedSpaces: true }),
		});
		expect(agentPolicy.status).toBe(403);
		expect(agentPolicy.data.code).toBe("owner_only");

		const agentBlock = await alice.agentCall(`/api/network/contacts/${encodeURIComponent(bobId)}/block`, {
			method: "POST",
			body: JSON.stringify({ blocked: true }),
		});
		expect(agentBlock.status).toBe(403);
		expect(agentBlock.data.code).toBe("owner_only");

		const agentDel = await alice.agentCall(`/api/network/contacts/${encodeURIComponent(bobId)}`, {
			method: "DELETE",
		});
		expect(agentDel.status).toBe(403);
		expect(agentDel.data.code).toBe("owner_only");

		const agentCustomPull = await alice.agentCall("/api/network/relay/pull", {
			method: "POST",
			body: JSON.stringify({ relayUrl: "https://evil.example" }),
		});
		expect(agentCustomPull.status).toBe(403);
		expect(agentCustomPull.data.code).toBe("owner_only");

		const bobContacts = await bob.ownerCall("/api/network/contacts");
		expect(bobContacts.data.items[0].status).toBe("active");
		expect(bob.events.some((e: any) => e.kind === "net_event" && e.event === "contact_activated")).toBe(true);

		await bob.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}/policy`, {
			method: "PATCH",
			body: JSON.stringify({ preset: "friend" }),
		});

		const startThr = await alice.ownerCall("/api/network/threads", {
			method: "POST",
			body: JSON.stringify({
				contactId: bobId,
				topic: "주말 등산",
				text: "이번 주 토요일 오전 시간 어때요?",
			}),
		});
		expect(startThr.status).toBe(201);
		expect(startThr.data.delivery).toEqual({ ok: true, via: "direct" });
		const threadId: string = startThr.data.thread.id;

		const bobThread = await bob.ownerCall(`/api/network/threads/${encodeURIComponent(threadId)}`);
		expect(bobThread.status).toBe(200);
		expect(bobThread.data.thread.entries[0].text).toBe("이번 주 토요일 오전 시간 어때요?");

		const proposalSend = await bob.ownerCall(`/api/network/threads/${encodeURIComponent(threadId)}/send`, {
			method: "POST",
			body: JSON.stringify({
				text: "토요일 오전 9시 북한산 입구로 확정할까요?",
				kind: "proposal",
			}),
		});
		expect(proposalSend.status).toBe(200);
		expect(proposalSend.data.delivery).toEqual({ ok: true, via: "direct" });

		const aliceThread = await alice.ownerCall(`/api/network/threads/${encodeURIComponent(threadId)}`);
		expect(aliceThread.data.thread.status).toBe("waiting_approval");
		const approvalId: string = aliceThread.data.thread.pending.id;
		expect(approvalId).toBeTruthy();

		const agentApproveThr = await alice.agentCall(`/api/network/threads/${encodeURIComponent(threadId)}/approve`, {
			method: "POST",
			body: JSON.stringify({ approvalId, decision: "edit", editedText: "에이전트 무단 승인" }),
		});
		expect(agentApproveThr.status).toBe(403);
		expect(agentApproveThr.data.code).toBe("owner_only");

		const approvedReply = await alice.ownerCall(`/api/network/threads/${encodeURIComponent(threadId)}/approve`, {
			method: "POST",
			body: JSON.stringify({
				approvalId,
				decision: "edit",
				editedText: "좋아요! 토요일 오전 9시 북한산 입구로 확정해요.",
			}),
		});
		expect(approvedReply.status).toBe(200);
		expect(approvedReply.data.delivery).toEqual({ ok: true, via: "direct" });
		expect(approvedReply.data.thread.status).toBe("active");

		const bobThreadAfter = await bob.ownerCall(`/api/network/threads/${encodeURIComponent(threadId)}`);
		expect(bobThreadAfter.data.thread.entries.at(-1).text).toBe("좋아요! 토요일 오전 9시 북한산 입구로 확정해요.");

		const bobContactsPath = join(alice.dataDir, "network", "contacts.json");
		const aliceContactsRaw = await Bun.file(bobContactsPath).json();
		aliceContactsRaw[0].endpoints = { directUrl: "http://127.0.0.1:1", relayUrl };
		await Bun.write(bobContactsPath, JSON.stringify(aliceContactsRaw, null, 2));

		const viaRelay = await alice.ownerCall(`/api/network/threads/${encodeURIComponent(threadId)}/send`, {
			method: "POST",
			body: JSON.stringify({ text: "직접 연결이 안 돼서 릴레이로 보냈어요!" }),
		});
		expect(viaRelay.status).toBe(200);
		expect(viaRelay.data.delivery).toEqual({ ok: true, via: "relay" });

		const pull1 = await bob.ownerCall("/api/network/relay/pull", { method: "POST", body: JSON.stringify({}) });
		expect(pull1.status).toBe(200);
		expect(pull1.data.pulled).toBe(1);
		expect(pull1.data.acked).toBe(1);

		const bobThreadRelay = await bob.ownerCall(`/api/network/threads/${encodeURIComponent(threadId)}`);
		expect(bobThreadRelay.data.thread.entries.at(-1).text).toBe("직접 연결이 안 돼서 릴레이로 보냈어요!");

		const pull2 = await bob.ownerCall("/api/network/relay/pull", { method: "POST", body: JSON.stringify({}) });
		expect(pull2.data.pulled).toBe(0);

		const unknownPath = await fetch(`${alice.baseUrl}/api/net/anything-else`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
			signal: AbortSignal.timeout(5000),
		});
		expect(unknownPath.status).toBe(404);
		expect(unknownPath.headers.get("x-dotz-net")).toBe("1");

		const getBlocked = await fetch(`${alice.baseUrl}/api/net/inbox`, { method: "GET", signal: AbortSignal.timeout(5000) });
		expect(getBlocked.status).toBe(405);

		const nonJson = await fetch(`${alice.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: "hello",
			signal: AbortSignal.timeout(5000),
		});
		expect(nonJson.status).toBe(415);

		const chunkedStream = new ReadableStream<Uint8Array>({
			start(ctrl) {
				const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
				for (let i = 0; i < 6; i++) ctrl.enqueue(chunk);
				ctrl.close();
			},
		});
		const oversizedChunked = await fetch(`${alice.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: chunkedStream,
			signal: AbortSignal.timeout(5000),
		});
		expect(oversizedChunked.status).toBe(413);

		const strangerDir = mkdtempSync(join(tmpdir(), "dotz-net-stranger-"));
		try {
			const stranger = loadOrCreateIdentity(strangerDir, "Eve");
			const aliceIdentity = loadOrCreateIdentity(alice.dataDir, "Alice");
			const strangerEnv = sealEnvelope({
				sender: stranger,
				recipientUserId: aliceIdentity.userId,
				recipientKxPub: aliceIdentity.kxPub,
				kind: "ping",
				payload: {},
			});
			const unknownSender = await fetch(`${alice.baseUrl}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(strangerEnv),
				signal: AbortSignal.timeout(5000),
			});
			expect(unknownSender.status).toBe(403);

			const bobIdentity = loadOrCreateIdentity(bob.dataDir, "Bob");
			const genuineEnv = sealEnvelope({
				sender: bobIdentity,
				recipientUserId: aliceIdentity.userId,
				recipientKxPub: aliceIdentity.kxPub,
				kind: "a2a_message",
				payload: { threadId, text: "서명 위조 선점 방지 테스트" },
			});
			const forgedSameId = await fetch(`${alice.baseUrl}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ...genuineEnv, sig: "invalid-signature" }),
				signal: AbortSignal.timeout(5000),
			});
			expect(forgedSameId.status).toBe(401);

			const realRes = await fetch(`${alice.baseUrl}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(genuineEnv),
				signal: AbortSignal.timeout(5000),
			});
			expect(realRes.status).toBe(200);
			expect(realRes.headers.get("x-dotz-net")).toBe("1");
			expect(await realRes.json()).toEqual({ ok: true });

			const aliceAfterReal = await alice.ownerCall(`/api/network/threads/${encodeURIComponent(threadId)}`);
			expect(aliceAfterReal.data.thread.entries.some((e: any) => e.text === "서명 위조 선점 방지 테스트")).toBe(true);

			const seenFile = join(alice.dataDir, "network", "seen-envelopes.json");
			expect(existsSync(seenFile)).toBe(true);
			const seenJson = JSON.parse(readFileSync(seenFile, "utf8")) as { entries: Record<string, number> };
			expect(typeof seenJson.entries[genuineEnv.envelopeId]).toBe("number");

			await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/block`, {
				method: "POST",
				body: JSON.stringify({ blocked: true }),
			});
			const blockedEnv = sealEnvelope({
				sender: bobIdentity,
				recipientUserId: aliceIdentity.userId,
				recipientKxPub: aliceIdentity.kxPub,
				kind: "ping",
				payload: {},
			});
			const blockedRes = await fetch(`${alice.baseUrl}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(blockedEnv),
				signal: AbortSignal.timeout(5000),
			});
			expect(blockedRes.status).toBe(403);
		} finally {
			rmSync(strangerDir, { recursive: true, force: true });
		}
	} finally {
		relayServer.stop(true);
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("routeNetworkPublic gates cf-connecting-ip by host, uses x-forwarded-for on loopback, applies senderRate post-auth, and enforces Slowloris read timeout", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("RLAlice", {
		rateLimiter: createRateLimiter(20),
		senderRateLimiter: createRateLimiter(3),
		remoteKey: "127.0.0.1",
		readTimeoutMs: 30,
	});
	const bob = startNode("RLBob");
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		const inv = await alice.ownerCall("/api/network/invites", { method: "POST", body: "{}" });
		await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: inv.data.code }) });
		const bobId = (await bob.ownerCall("/api/network/me")).data.identity.userId as string;
		await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, { method: "POST", body: "{}" });

		const aliceIdent = loadOrCreateIdentity(alice.dataDir, "RLAlice");
		const bobIdent = loadOrCreateIdentity(bob.dataDir, "RLBob");

		const spoofBody = JSON.stringify({ v: 1, envelopeId: "spoof", from: bobId, to: aliceIdent.userId });
		for (let i = 0; i < 4; i++) {
			const r = await fetch(`${alice.baseUrl}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${i + 1}` },
				body: spoofBody,
				signal: AbortSignal.timeout(5000),
			});
			expect(r.status).not.toBe(429);
		}

		for (let i = 0; i < 2; i++) {
			const signed = sealEnvelope({ sender: bobIdent, recipientUserId: aliceIdent.userId, recipientKxPub: aliceIdent.kxPub, kind: "ping", payload: { i } });
			const r = await fetch(`${alice.baseUrl}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${20 + i}` },
				body: JSON.stringify(signed),
				signal: AbortSignal.timeout(5000),
			});
			expect(r.status).toBe(200);
		}
		const thirdSigned = sealEnvelope({ sender: bobIdent, recipientUserId: aliceIdent.userId, recipientKxPub: aliceIdent.kxPub, kind: "ping", payload: { i: 3 } });
		const limitedSender = await fetch(`${alice.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.99" },
			body: JSON.stringify(thirdSigned),
			signal: AbortSignal.timeout(5000),
		});
		expect(limitedSender.status).toBe(429);

		const directRate = createRateLimiter(1);
		const dirTmp = mkdtempSync(join(tmpdir(), "dotz-rl-ip-"));
		try {
			const nonCf1 = await routeNetworkPublic(
				new Request("https://node.tail123.ts.net/api/net/inbox", {
					method: "POST",
					headers: { host: "node.tail123.ts.net", "content-type": "application/json", "cf-connecting-ip": "1.1.1.1" },
					body: "{}",
				}),
				new URL("https://node.tail123.ts.net/api/net/inbox"),
				{ dataDir: dirTmp, broadcast: () => undefined, rateLimiter: directRate, remoteKey: "127.0.0.1" },
			);
			expect(nonCf1?.status).not.toBe(429);
			const nonCf2 = await routeNetworkPublic(
				new Request("https://node.tail123.ts.net/api/net/inbox", {
					method: "POST",
					headers: { host: "node.tail123.ts.net", "content-type": "application/json", "cf-connecting-ip": "2.2.2.2" },
					body: "{}",
				}),
				new URL("https://node.tail123.ts.net/api/net/inbox"),
				{ dataDir: dirTmp, broadcast: () => undefined, rateLimiter: directRate, remoteKey: "127.0.0.1" },
			);
			expect(nonCf2?.status).toBe(429);

			setQuickTunnelForTest("https://rl-qt-1111.trycloudflare.com");
			const cfRate = createRateLimiter(1);
			for (const ip of ["203.0.113.10", "203.0.113.11"]) {
				const cfRes = await routeNetworkPublic(
					new Request("https://rl-qt-1111.trycloudflare.com/api/net/inbox", {
						method: "POST",
						headers: { host: "rl-qt-1111.trycloudflare.com", "content-type": "application/json", "cf-connecting-ip": ip },
						body: "{}",
					}),
					new URL("https://rl-qt-1111.trycloudflare.com/api/net/inbox"),
					{ dataDir: dirTmp, broadcast: () => undefined, rateLimiter: cfRate, remoteKey: "127.0.0.1" },
				);
				expect(cfRes?.status).not.toBe(429);
			}

			const hangingStream = new ReadableStream<Uint8Array>({
				start(ctrl) {
					ctrl.enqueue(new TextEncoder().encode('{"partial":'));
				},
			});
			const slowPromise = routeNetworkPublic(
				new Request("https://rl-qt-1111.trycloudflare.com/api/net/inbox", {
					method: "POST",
					headers: { host: "rl-qt-1111.trycloudflare.com", "content-type": "application/json", "cf-connecting-ip": "203.0.113.88" },
					body: hangingStream,
				}),
				new URL("https://rl-qt-1111.trycloudflare.com/api/net/inbox"),
				{ dataDir: dirTmp, broadcast: () => undefined, readTimeoutMs: 25, remoteKey: "127.0.0.1" },
			);
			await advance(30);
			const slowRes = await slowPromise;
			expect(slowRes?.status).toBe(408);
		} finally {
			await stopQuickTunnel();
			rmSync(dirTmp, { recursive: true, force: true });
		}
	} finally {
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("contact mutations emit net_event and thread SSE broadcasts cap entries at 10 while GET returns full thread", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("AliceSSE");
	const bob = startNode("BobSSE");
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		const inv = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({}) });
		await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: inv.data.code }) });
		const bobId = (await bob.ownerCall("/api/network/me")).data.identity.userId as string;
		await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, { method: "POST", body: JSON.stringify({}) });

		alice.events.length = 0;
		expect((await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/policy`, { method: "PATCH", body: JSON.stringify({ autoReply: true }) })).status).toBe(200);
		expect(alice.events.at(-1)).toMatchObject({ kind: "net_event", event: "contact_updated", contact: { userId: bobId } });

		expect((await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/verify`, { method: "POST", body: JSON.stringify({ verified: true }) })).status).toBe(200);
		expect(alice.events.at(-1)).toMatchObject({ kind: "net_event", event: "contact_updated", contact: { userId: bobId, verified: true } });

		const created = await alice.ownerCall("/api/network/threads", {
			method: "POST",
			body: JSON.stringify({ contactId: bobId, topic: "대량 메시지", text: "msg-0" }),
		});
		const tid = created.data.thread.id as string;
		for (let i = 1; i <= 12; i++) {
			await alice.ownerCall(`/api/network/threads/${encodeURIComponent(tid)}/send`, {
				method: "POST",
				body: JSON.stringify({ text: `msg-${i}` }),
			});
		}
		const lastThreadEv = [...alice.events].reverse().find(e => e.kind === "net_event" && e.event === "thread_updated");
		expect(lastThreadEv.thread.entries.length).toBe(10);
		expect(lastThreadEv.thread.entries.at(-1).text).toBe("msg-12");

		const fullThread = await alice.ownerCall(`/api/network/threads/${encodeURIComponent(tid)}`);
		expect(fullThread.data.thread.entries.length).toBe(13);

		expect((await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/block`, { method: "POST", body: JSON.stringify({ blocked: true }) })).status).toBe(200);
		expect(alice.events.at(-1)).toMatchObject({ kind: "net_event", event: "contact_updated", contact: { userId: bobId, status: "blocked" } });

		expect((await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}`, { method: "DELETE" })).status).toBe(200);
		expect(alice.events.at(-1)).toEqual({ kind: "net_event", event: "contact_removed", contactId: bobId });
	} finally {
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("relay provisioning helpers: status detection, URL parsing, auth-required 412, secret token deploy, and test-safe login", async () => {
	const homeDir = mkdtempSync(join(tmpdir(), "dotz-cf-home-"));
	const dataDir = mkdtempSync(join(tmpdir(), "dotz-cf-data-"));
	try {
		expect(parseWorkersDevUrl("Published dotz-net-relay\n  https://dotz-net-relay.demo-acct.workers.dev\n")).toBe(
			"https://dotz-net-relay.demo-acct.workers.dev",
		);
		expect(parseWorkersDevUrl("http://dotz-net-relay.demo-acct.workers.dev")).toBeUndefined();
		expect(parseWorkersDevUrl("https://evil.example.com")).toBeUndefined();

		const noAuth = checkRelayProvisionStatus({ dataDir, homeDir, env: {}, which: bin => (bin === "bunx" ? "/usr/bin/bunx" : null) });
		expect(noAuth).toEqual({ available: true, authenticated: false, authSource: "none" });

		const unauthedRes = await provisionUserRelay({
			dataDir,
			homeDir,
			env: {},
			which: bin => (bin === "bunx" ? "/usr/bin/bunx" : null),
		});
		expect(unauthedRes.ok).toBe(false);
		if (!unauthedRes.ok) {
			expect(unauthedRes.status).toBe(412);
			expect(unauthedRes.code).toBe("cf_auth_required");
			expect(unauthedRes.loginHint).toBe("bunx wrangler login");
		}

		mkdirSync(join(dataDir, "secrets"), { recursive: true });
		writeFileSync(join(dataDir, "secrets", "cloudflare"), JSON.stringify({ code: "cf-synthetic-token" }));
		const secretStatus = checkRelayProvisionStatus({ dataDir, homeDir, env: {}, which: bin => (bin === "wrangler" ? "/usr/bin/wrangler" : null) });
		expect(secretStatus).toEqual({ available: true, authenticated: true, authSource: "secret" });

		let seenToken = "";
		let seenArgv: readonly string[] = [];
		const okRes = await provisionUserRelay({
			dataDir,
			homeDir,
			env: {},
			which: bin => (bin === "wrangler" ? "/usr/bin/wrangler" : null),
			run: async (argv, _limitMs, opts) => {
				seenArgv = argv;
				seenToken = opts?.env?.CLOUDFLARE_API_TOKEN ?? "";
				return { code: 0, stdout: "Deployed dotz-net-relay\nhttps://dotz-net-relay.demo-user.workers.dev\n", stderr: "", timedOut: false };
			},
		});
		expect(seenArgv).toEqual(["wrangler", "deploy"]);
		expect(seenToken).toBe("cf-synthetic-token");
		expect(okRes.ok).toBe(true);
		if (okRes.ok) {
			expect(okRes.relayUrl).toBe("https://dotz-net-relay.demo-user.workers.dev");
			expect(okRes.effective.effectiveRelayUrl).toBe("https://dotz-net-relay.demo-user.workers.dev");
			expect(okRes.effective.relaySource).toBe("auto");
			expect(okRes.effective.ready).toBe(true);
		}

		mkdirSync(join(homeDir, ".wrangler", "config"), { recursive: true });
		writeFileSync(join(homeDir, ".wrangler", "config", "default.toml"), 'oauth_token = "wrangler-demo-oauth"\n');
		const oauthDir = mkdtempSync(join(tmpdir(), "dotz-cf-oauth-"));
		try {
			const oauthStatus = checkRelayProvisionStatus({ dataDir: oauthDir, homeDir, env: {}, which: bin => (bin === "bunx" ? "/usr/bin/bunx" : null) });
			expect(oauthStatus).toEqual({ available: true, authenticated: true, authSource: "wrangler" });
		} finally {
			rmSync(oauthDir, { recursive: true, force: true });
		}

		const loginRes = await startWranglerLogin({ env: { NODE_ENV: "test" } });
		expect(loginRes).toEqual({ ok: true, status: 200, started: false, loginHint: "bunx wrangler login" });
	} finally {
		rmSync(homeDir, { recursive: true, force: true });
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("routes: /api/network/me effective & relayProvision, owner-only provision/login routes, and zero-config peer relay accept", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const relayServer = Bun.serve({ port: 0, fetch: createRelayHandler() });
	const relayUrl = `http://127.0.0.1:${relayServer.port}`;
	let aliceRelayChanges = 0;
	let bobRelayChanges = 0;
	let allowProvision = false;

	const alice = startNode("AliceZero", {
		onRelayChanged: () => {
			aliceRelayChanges++;
		},
		relayProvisioner: {
			status: () => ({ available: true, authenticated: allowProvision, authSource: allowProvision ? "wrangler" : "none" }),
			provision: async dataDir => {
				if (!allowProvision) {
					return { ok: false, status: 412, code: "cf_auth_required", error: "Cloudflare 계정에 먼저 로그인해 주세요", loginHint: "bunx wrangler login" };
				}
				const settings = saveNetSettings(dataDir, { relayUrl, relayOrigin: "auto" });
				return { ok: true, status: 200, relayUrl, settings, effective: resolveEffectiveNetSettings(dataDir) };
			},
			login: async () => ({ ok: true, status: 200, started: true, loginHint: "bunx wrangler login" }),
		},
	});
	const bob = startNode("BobZero", {
		onRelayChanged: () => {
			bobRelayChanges++;
		},
	});

	try {
		const meBefore = await alice.ownerCall("/api/network/me");
		expect(meBefore.status).toBe(200);
		expect(meBefore.data.effective.ready).toBe(false);
		expect(meBefore.data.readiness.ready).toBe(false);
		expect(meBefore.data.readiness.method).toBe("none");
		expect(meBefore.data.relayProvision).toEqual({ available: true, authenticated: false, authSource: "none" });

		const agentProv = await alice.agentCall("/api/network/relay/provision", { method: "POST", body: "{}" });
		expect(agentProv.status).toBe(403);
		expect(agentProv.data.code).toBe("owner_only");

		const agentLogin = await alice.agentCall("/api/network/relay/login", { method: "POST", body: "{}" });
		expect(agentLogin.status).toBe(403);
		expect(agentLogin.data.code).toBe("owner_only");

		const prov412 = await alice.ownerCall("/api/network/relay/provision", { method: "POST", body: "{}" });
		expect(prov412.status).toBe(412);
		expect(prov412.data.code).toBe("cf_auth_required");
		expect(prov412.data.loginHint).toBe("bunx wrangler login");

		const ownerLogin = await alice.ownerCall("/api/network/relay/login", { method: "POST", body: "{}" });
		expect(ownerLogin.status).toBe(200);
		expect(ownerLogin.data.started).toBe(true);

		allowProvision = true;
		const provOk = await alice.ownerCall("/api/network/relay/provision", { method: "POST", body: "{}" });
		expect(provOk.status).toBe(200);
		expect(provOk.data.ok).toBe(true);
		expect(provOk.data.relayUrl).toBe(relayUrl);
		expect(provOk.data.effective.ready).toBe(true);
		expect(provOk.data.effective.relaySource).toBe("auto");
		expect(aliceRelayChanges).toBe(1);
		expect(alice.events.some((e: any) => e.kind === "net_event" && e.event === "settings_updated")).toBe(true);

		const inv = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ note: "릴레이 전용" }) });
		expect(inv.status).toBe(201);
		expect(inv.data.invite.profile.endpoints.relayUrl).toBe(relayUrl);

		const pastedMsg = `안녕! dotz 초대 보내요:\n${inv.data.code}\n여기에 붙여넣어줘`;
		const bobAcc = await bob.ownerCall("/api/network/invites/accept", {
			method: "POST",
			body: JSON.stringify({ code: pastedMsg }),
		});
		expect(bobAcc.status).toBe(201);
		expect(bobAcc.data.delivery).toEqual({ ok: true, via: "relay" });
		expect(bobRelayChanges).toBe(1);

		const bobMe = await bob.ownerCall("/api/network/me");
		expect(bobMe.data.effective.effectiveRelayUrl).toBe(relayUrl);
		expect(bobMe.data.effective.relaySource).toBe("auto");

		const alicePull = await alice.ownerCall("/api/network/relay/pull", { method: "POST", body: "{}" });
		expect(alicePull.status).toBe(200);
		expect(alicePull.data.pulled).toBe(1);

		const bobId = bobMe.data.identity.userId as string;
		const approve = await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, {
			method: "POST",
			body: JSON.stringify({ policy: { preset: "friend" } }),
		});
		expect(approve.status).toBe(200);
		expect(approve.data.delivery).toEqual({ ok: true, via: "relay" });

		const bobPull = await bob.ownerCall("/api/network/relay/pull", { method: "POST", body: "{}" });
		expect(bobPull.status).toBe(200);
		expect(bobPull.data.pulled).toBe(1);

		const bobContacts = await bob.ownerCall("/api/network/contacts");
		expect(bobContacts.data.items[0].status).toBe("active");
	} finally {
		relayServer.stop(true);
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("POST /api/network/connect/auto (owner-only) & invite qrSvg/shareText", async () => {
	const node = startNode("AutoUser", {
		autoConnector: async () => {
			setQuickTunnelForTest("https://bright-oak-4242.trycloudflare.com");
			return {
				ok: true,
				status: 200,
				url: "https://bright-oak-4242.trycloudflare.com",
				method: "quick_tunnel",
			};
		},
	});
	try {
		const agentRes = await node.agentCall("/api/network/connect/auto", { method: "POST", body: "{}" });
		expect(agentRes.status).toBe(403);
		expect(agentRes.data.code).toBe("owner_only");

		const ownerRes = await node.ownerCall("/api/network/connect/auto", { method: "POST", body: "{}" });
		expect(ownerRes.status).toBe(200);
		expect(ownerRes.data.ok).toBe(true);
		expect(ownerRes.data.method).toBe("quick_tunnel");
		expect(ownerRes.data.directUrl).toBe("https://bright-oak-4242.trycloudflare.com");
		expect(ownerRes.data.effective.ready).toBe(true);
		expect(ownerRes.data.effective.effectiveDirectUrl).toBe("https://bright-oak-4242.trycloudflare.com");
		expect(node.events.some((e: any) => e.kind === "net_event" && e.event === "settings_updated")).toBe(true);

		const invRes = await node.ownerCall("/api/network/invites", {
			method: "POST",
			body: JSON.stringify({ note: "QR 테스트" }),
		});
		expect(invRes.status).toBe(201);
		expect(typeof invRes.data.qrSvg).toBe("string");
		expect(invRes.data.qrSvg.startsWith("<svg ")).toBe(true);
		expect(typeof invRes.data.shareText).toBe("string");
		expect(invRes.data.shareText).toContain(invRes.data.inviteUrl);
		expect(invRes.data.inviteUrl).toBe(`https://dotz-1fv.pages.dev/invite/#v1.${invRes.data.code.slice("dotz-invite:v1:".length)}`);
		expect(invRes.data.shareText).toContain("QR 테스트");
	} finally {
		await stopQuickTunnel();
		node.cleanup();
	}
});

test("security isolation: Quick Tunnel headers allow /api/net/* only and block all owner routes without auth", async () => {
	const route = makeRoute({
		tailnetName: async () => "demo.tail0001.ts.net",
		busyNow: () => [],
		restartGateway: () => "",
		restartGatewayNow: () => "",
	});
	const fakeSrv = {
		port: 7420,
		requestIP: () => ({ address: "127.0.0.1", family: "IPv4", port: 54321 }),
	} as any;
	setQuickTunnelForTest("https://iso-check-9999.trycloudflare.com");
	const cfHeaders = {
		"cf-ray": "9999aaaa-ICN",
		"cf-connecting-ip": "203.0.113.42",
		"x-forwarded-for": "203.0.113.42",
	};
	try {
		const netInbox = await route(
			new Request("http://iso-check-9999.trycloudflare.com/api/net/inbox", {
				method: "POST",
				headers: { host: "iso-check-9999.trycloudflare.com", "content-type": "application/json", ...cfHeaders },
				body: JSON.stringify({ v: 1, envelopeId: "probe", from: "dotz:aaaaaaaaaaaaaaaa" }),
			}),
			fakeSrv,
		);
		expect(netInbox.headers.get("x-dotz-net")).toBe("1");
		expect(netInbox.status).toBe(403);

		const netAccept = await route(
			new Request("http://iso-check-9999.trycloudflare.com/api/net/invite/accept", {
				method: "POST",
				headers: { host: "iso-check-9999.trycloudflare.com", "content-type": "application/json", ...cfHeaders },
				body: JSON.stringify({ v: 1 }),
			}),
			fakeSrv,
		);
		expect(netAccept.headers.get("x-dotz-net")).toBe("1");
		expect(netAccept.status).toBe(400);

		for (const blockedPath of ["/", "/api/state", "/api/network/me", "/api/spaces", "/api/peer-info", "/local-login"]) {
			const viaTunnelHost = await route(
				new Request(`http://iso-check-9999.trycloudflare.com${blockedPath}`, {
					method: "GET",
					headers: { host: "iso-check-9999.trycloudflare.com", ...cfHeaders },
				}),
				fakeSrv,
			);
			expect([401, 403]).toContain(viaTunnelHost.status);
		}

		for (const ownerPath of ["/", "/api/state", "/api/network/me", "/api/spaces"]) {
			const spoofedLoopback = await route(
				new Request(`http://127.0.0.1:7420${ownerPath}`, {
					method: "GET",
					headers: { host: "127.0.0.1:7420", ...cfHeaders },
				}),
				fakeSrv,
			);
			expect([401, 403]).toContain(spoofedLoopback.status);
		}
	} finally {
		await stopQuickTunnel();
	}
});

test("POST /api/network/connect/auto self-heals peers via endpoint_update and GET /api/network/me exposes readiness + POST /api/network/mesh/pull", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	let onAliceUpdated!: () => void;
	const aliceUpdated = new Promise<void>(resolve => {
		onAliceUpdated = resolve;
	});
	const alice = startNode("AliceAutoHeal", {
		broadcast: ev => {
			if ((ev as any)?.event === "contact_updated") onAliceUpdated();
		},
	});
	const newUrl = "https://self-heal-9001.trycloudflare.com";
	const bob = startNode("BobAutoHeal", {
		autoConnector: async () => {
			setQuickTunnelForTest(newUrl);
			return { ok: true, status: 200, url: newUrl, method: "quick_tunnel" };
		},
	});

	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		const inv = await alice.ownerCall("/api/network/invites", { method: "POST", body: "{}" });
		await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: inv.data.code }) });
		const bobId = (await bob.ownerCall("/api/network/me")).data.identity.userId as string;
		const aliceId = (await alice.ownerCall("/api/network/me")).data.identity.userId as string;
		await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, {
			method: "POST",
			body: JSON.stringify({ policy: { preset: "family" } }),
		});
		await bob.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}/policy`, {
			method: "PATCH",
			body: JSON.stringify({ preset: "family" }),
		});

		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: "" }) });
		const meMesh = await bob.ownerCall("/api/network/me");
		expect(meMesh.status).toBe(200);
		expect(meMesh.data.readiness).toMatchObject({ ready: true, method: "mesh", hasMeshHelper: true });

		const autoRes = await bob.ownerCall("/api/network/connect/auto", { method: "POST", body: "{}" });
		expect(autoRes.status).toBe(200);
		await Promise.race([
			aliceUpdated,
			new Promise<never>((_, reject) => {
				const t = setTimeout(() => reject(new Error("endpoint_update not received")), 4000);
				t.unref?.();
			}),
		]);

		const aliceContacts = await alice.ownerCall("/api/network/contacts");
		expect(aliceContacts.data.items[0].endpoints.directUrl).toBe(newUrl);

		const meQuick = await bob.ownerCall("/api/network/me");
		expect(meQuick.data.readiness).toMatchObject({ ready: true, method: "quick_tunnel", hasMeshHelper: true });

		const meshPull = await bob.ownerCall("/api/network/mesh/pull", { method: "POST", body: "{}" });
		expect(meshPull.status).toBe(200);
		expect(meshPull.data).toMatchObject({ ok: true, helpersContacted: 1, pulled: 0, processed: 0, errors: [] });
	} finally {
		await stopQuickTunnel();
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("deliverA2AProposalForSpace seals and delivers a2a_proposal over Direct, Mesh, and Relay", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("AliceSpaceProp");
	const bob = startNode("BobSpaceProp");
	const carol = startNode("CarolSpaceProp");
	const relayServer = Bun.serve({ port: 0, fetch: createRelayHandler() });

	try {
		const relayUrl = `http://127.0.0.1:${relayServer.port}`;
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		await carol.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: carol.baseUrl }) });

		const invAB = await alice.ownerCall("/api/network/invites", { method: "POST", body: "{}" });
		await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: invAB.data.code }) });
		const bobId = (await bob.ownerCall("/api/network/me")).data.identity.userId as string;
		const aliceId = (await alice.ownerCall("/api/network/me")).data.identity.userId as string;
		await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, { method: "POST", body: JSON.stringify({ policy: { preset: "friend" } }) });

		const directRes = await deliverA2AProposalForSpace({
			dataDir: alice.dataDir,
			defaultName: "AliceSpaceProp",
			broadcast: () => undefined,
			contactId: bobId,
			kind: "a2a_proposal",
			payload: { threadId: "sp-direct-1", topic: "주말 캠핑", text: "토요일 출발 어때요?" },
			allowLoopback: true,
		});
		expect(directRes).toEqual({ ok: true, via: "direct" });
		const bobThreads1 = (await bob.ownerCall("/api/network/threads")).data.items as Array<{ id: string; entries: Array<{ text: string; kind: string }> }>;
		expect(bobThreads1.some(t => t.id === "sp-direct-1" && t.entries[0]?.kind === "proposal" && t.entries[0]?.text === "토요일 출발 어때요?")).toBe(true);

		const invCA = await carol.ownerCall("/api/network/invites", { method: "POST", body: "{}" });
		await alice.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: invCA.data.code }) });
		await carol.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}/approve`, { method: "POST", body: JSON.stringify({ policy: { preset: "family" } }) });
		const carolId = (await carol.ownerCall("/api/network/me")).data.identity.userId as string;
		await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(carolId)}/policy`, { method: "PATCH", body: JSON.stringify({ preset: "family" }) });

		const invCB = await carol.ownerCall("/api/network/invites", { method: "POST", body: "{}" });
		await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: invCB.data.code }) });
		await carol.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, { method: "POST", body: JSON.stringify({ policy: { preset: "family" } }) });
		await bob.ownerCall(`/api/network/contacts/${encodeURIComponent(carolId)}/policy`, { method: "PATCH", body: JSON.stringify({ preset: "family" }) });

		const contactsPath = join(alice.dataDir, "network", "contacts.json");
		const aliceContacts = JSON.parse(readFileSync(contactsPath, "utf8")) as Array<{ userId: string; endpoints: { directUrl?: string; relayUrl?: string } }>;
		for (const c of aliceContacts) {
			if (c.userId === bobId) c.endpoints = { directUrl: "http://127.0.0.1:1" };
		}
		writeFileSync(contactsPath, JSON.stringify(aliceContacts, null, 2));

		const meshRes = await deliverA2AProposalForSpace({
			dataDir: alice.dataDir,
			defaultName: "AliceSpaceProp",
			broadcast: () => undefined,
			contactId: bobId,
			kind: "a2a_proposal",
			payload: { threadId: "sp-mesh-2", topic: "장보기 공유", text: "우유랑 계란 같이 살까요?" },
			allowLoopback: true,
		});
		expect(meshRes).toEqual({ ok: true, via: "mesh", helperId: carolId });

		const bgBob = startNetworkBackgroundSync({
			dataDir: bob.dataDir,
			defaultName: "BobSpaceProp",
			getRelayUrl: () => undefined,
			onEnvelope: createRelayEnvelopeHandler({ dataDir: bob.dataDir, defaultName: "BobSpaceProp", broadcast: () => undefined }),
			minPollMs: 60_000,
			allowLoopback: true,
		});
		await bgBob.triggerNow();
		bgBob.stop();
		const bobThreads2 = (await bob.ownerCall("/api/network/threads")).data.items as Array<{ id: string; entries: Array<{ text: string; kind: string }> }>;
		expect(bobThreads2.some(t => t.id === "sp-mesh-2" && t.entries[0]?.text === "우유랑 계란 같이 살까요?")).toBe(true);

		saveNetSettings(alice.dataDir, { relayUrl });
		saveNetSettings(bob.dataDir, { relayUrl });
		const relayRes = await deliverA2AProposalForSpace({
			dataDir: alice.dataDir,
			defaultName: "AliceSpaceProp",
			broadcast: () => undefined,
			contactId: bobId,
			kind: "a2a_proposal",
			payload: { threadId: "sp-relay-3", topic: "일정 제안", text: "화요일 오후 3시 어때요?" },
			allowLoopback: true,
		});
		expect(relayRes).toEqual({ ok: true, via: "relay" });

		const pullRes = await bob.ownerCall("/api/network/relay/pull", { method: "POST", body: "{}" });
		expect(pullRes.status).toBe(200);
		expect(pullRes.data.pulled).toBe(1);
		const bobThreads3 = (await bob.ownerCall("/api/network/threads")).data.items as Array<{ id: string; entries: Array<{ text: string; kind: string }> }>;
		expect(bobThreads3.some(t => t.id === "sp-relay-3" && t.entries[0]?.kind === "proposal" && t.entries[0]?.text === "화요일 오후 3시 어때요?")).toBe(true);
	} finally {
		relayServer.stop(true);
		alice.cleanup();
		bob.cleanup();
		carol.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("security & reliability hardening: agent guards, QR overflow, replay retry, peerRelayUrl clearing, autoTunnel opt-in, sealed CF secret, and stopRelayLogin", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const ledgerWrites: unknown[] = [];
	const alice = startNode("HardAlice", {
		addLedgerItem: item => { ledgerWrites.push(item); return { id: "x" } as any; },
	});
	const bob = startNode("HardBob", {
		autoConnector: async opts => {
			if (opts.entryCheckDisabled) return { ok: false, status: 403, code: "entry_check_disabled", error: "blocked" };
			setQuickTunnelForTest("https://hard-optin-4444.trycloudflare.com");
			return { ok: true, status: 200, url: "https://hard-optin-4444.trycloudflare.com", method: "quick_tunnel" };
		},
	});
	const relayServer = Bun.serve({ port: 0, fetch: createRelayHandler() });
	const relayUrl = `http://127.0.0.1:${relayServer.port}`;
	const homeDir = mkdtempSync(join(tmpdir(), "dotz-cf-iso-home-"));
	const customDataDir = mkdtempSync(join(tmpdir(), "dotz-cf-iso-data-"));

	try {
		const agentInv = await alice.agentCall("/api/network/invites", { method: "POST", body: "{}" });
		expect(agentInv.status).toBe(403);
		expect(agentInv.data.code).toBe("owner_only");

		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl, relayUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });

		const longUrl = `https://example.com/${"a".repeat(520)}`;
		const bigInv = await alice.ownerCall("/api/network/invites", {
			method: "POST",
			body: JSON.stringify({ directUrl: longUrl, relayUrl: longUrl, note: "n".repeat(120) }),
		});
		expect(bigInv.status).toBe(201);
		expect(bigInv.data.qrSvg).toBeUndefined();

		const inv = await alice.ownerCall("/api/network/invites", { method: "POST", body: "{}" });
		await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: inv.data.code }) });
		const aliceId = (await alice.ownerCall("/api/network/me")).data.identity.userId as string;
		const bobId = (await bob.ownerCall("/api/network/me")).data.identity.userId as string;
		await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, { method: "POST", body: "{}" });

		expect(loadNetSettings(bob.dataDir).peerRelayUrl).toBe(relayUrl);
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ relayUrl: "" }) });
		expect(loadNetSettings(bob.dataDir).peerRelayUrl).toBeUndefined();

		saveNetSettings(bob.dataDir, { peerRelayUrl: relayUrl });
		await bob.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}/block`, { method: "POST", body: JSON.stringify({ blocked: true }) });
		expect(loadNetSettings(bob.dataDir).peerRelayUrl).toBeUndefined();
		await bob.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}/block`, { method: "POST", body: JSON.stringify({ blocked: false }) });

		const delDir = mkdtempSync(join(tmpdir(), "dotz-del-peer-relay-"));
		try {
			const invDel = await alice.ownerCall("/api/network/invites", { method: "POST", body: "{}" });
			const bobDel = startNode("DelBob");
			try {
				await bobDel.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: invDel.data.code }) });
				expect(loadNetSettings(bobDel.dataDir).peerRelayUrl).toBe(relayUrl);
				await bobDel.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}`, { method: "DELETE" });
				expect(loadNetSettings(bobDel.dataDir).peerRelayUrl).toBeUndefined();
			} finally {
				bobDel.cleanup();
			}
		} finally {
			rmSync(delDir, { recursive: true, force: true });
		}

		const thrRes = await alice.ownerCall("/api/network/threads", {
			method: "POST",
			body: JSON.stringify({ contactId: bobId, topic: "권한 테스트", text: "안녕하세요" }),
		});
		const tid = thrRes.data.thread.id as string;
		expect(ledgerWrites.length).toBe(0);

		const agentStatus = await alice.agentCall(`/api/network/threads/${encodeURIComponent(tid)}/status`, {
			method: "POST",
			body: JSON.stringify({ status: "paused" }),
		});
		expect(agentStatus.status).toBe(403);
		expect(agentStatus.data.code).toBe("owner_only");

		await alice.ownerCall(`/api/network/threads/${encodeURIComponent(tid)}/status`, {
			method: "POST",
			body: JSON.stringify({ status: "paused" }),
		});
		const agentSendPaused = await alice.agentCall(`/api/network/threads/${encodeURIComponent(tid)}/send`, {
			method: "POST",
			body: JSON.stringify({ text: "에이전트 우회 전송" }),
		});
		expect(agentSendPaused.status).toBe(403);
		expect(agentSendPaused.data.code).toBe("owner_only");

		const aliceIdent = loadOrCreateIdentity(alice.dataDir, "HardAlice");
		const bobIdent = loadOrCreateIdentity(bob.dataDir, "HardBob");
		const failingSpaceEnv = sealEnvelope({
			sender: bobIdent,
			recipientUserId: aliceIdent.userId,
			recipientKxPub: aliceIdent.kxPub,
			kind: "space_sync",
			payload: { spaceId: "nonexistent-space-retry" },
		});
		const failRes1 = await fetch(`${alice.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(failingSpaceEnv),
			signal: AbortSignal.timeout(5000),
		});
		expect(failRes1.status).toBeGreaterThanOrEqual(400);
		const failRes2 = await fetch(`${alice.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(failingSpaceEnv),
			signal: AbortSignal.timeout(5000),
		});
		expect(failRes2.status).toBeGreaterThanOrEqual(400);

		(cfg.web as { entry_check?: boolean }).entry_check = false;
		try {
			const blockedAuto = await bob.ownerCall("/api/network/connect/auto", { method: "POST", body: "{}" });
			expect(blockedAuto.status).toBe(403);
			expect(blockedAuto.data.code).toBe("entry_check_disabled");
		} finally {
			delete (cfg.web as { entry_check?: boolean }).entry_check;
		}

		const okAuto = await bob.ownerCall("/api/network/connect/auto", { method: "POST", body: "{}" });
		expect(okAuto.status).toBe(200);
		expect(loadNetSettings(bob.dataDir).autoTunnel).toBe(true);

		const healEvents: any[] = [];
		installNetworkAutoHeal({ dataDir: bob.dataDir, defaultName: "HardBob", localPort: 7420, broadcast: ev => healEvents.push(ev), webAccessMode: "local" });

		mkdirSync(join(homeDir, ".dotz", "secrets"), { recursive: true });
		writeFileSync(join(homeDir, ".dotz", "secrets", "cloudflare"), "home-only-token");
		const isolatedStatus = checkRelayProvisionStatus({ dataDir: customDataDir, homeDir, env: {}, which: () => "/usr/bin/wrangler" });
		expect(isolatedStatus.authenticated).toBe(false);

		mkdirSync(join(customDataDir, "secrets"), { recursive: true });
		writeSecretFile(join(customDataDir, "secrets", "cloudflare"), JSON.stringify({ token: "sealed-cf-token-xyz" }));
		let capturedTok = "";
		const sealedProv = await provisionUserRelay({
			dataDir: customDataDir,
			homeDir,
			env: {},
			which: () => "/usr/bin/wrangler",
			run: async (_argv, _ms, o) => {
				capturedTok = o?.env?.CLOUDFLARE_API_TOKEN ?? "";
				return { code: 0, stdout: "https://dotz-net-relay.sealed.workers.dev\n", stderr: "", timedOut: false };
			},
		});
		expect(sealedProv.ok).toBe(true);
		expect(capturedTok).toBe("sealed-cf-token-xyz");

		let loginKilled = false;
		let resolveLoginExit!: (code: number) => void;
		const loginExited = new Promise<number>(r => { resolveLoginExit = r; });
		let loginCode: number | null = null;
		const loginStart = await startWranglerLogin({
			env: {},
			which: () => "/usr/bin/wrangler",
			spawn: () =>
				({
					get exitCode() { return loginCode; },
					exited: loginExited,
					kill() {
						loginKilled = true;
						loginCode = 0;
						resolveLoginExit(0);
					},
					unref() {},
				}) as unknown as Bun.Subprocess,
		});
		expect(loginStart.started).toBe(true);
		await stopRelayLogin();
		expect(loginKilled).toBe(true);
	} finally {
		await stopQuickTunnel();
		relayServer.stop(true);
		alice.cleanup();
		bob.cleanup();
		rmSync(homeDir, { recursive: true, force: true });
		rmSync(customDataDir, { recursive: true, force: true });
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("routeNetworkPublic uses rightmost non-loopback X-Forwarded-For, honors runtime cfHostname, and deduplicates concurrent envelope replays", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const dirRl = mkdtempSync(join(tmpdir(), "dotz-xff-rl-"));
	const alice = startNode("ConcAlice");
	const bob = startNode("ConcBob");
	try {
		const xffLimiter = createRateLimiter(2);
		for (let i = 0; i < 2; i++) {
			const res = await routeNetworkPublic(
				new Request("https://proxy.example.com/api/net/inbox", {
					method: "POST",
					headers: {
						host: "proxy.example.com",
						"content-type": "application/json",
						"x-forwarded-for": `198.51.100.${i + 1}, 203.0.113.9`,
					},
					body: "{}",
				}),
				new URL("https://proxy.example.com/api/net/inbox"),
				{ dataDir: dirRl, broadcast: () => undefined, rateLimiter: xffLimiter, remoteKey: "127.0.0.1" },
			);
			expect(res?.status).not.toBe(429);
		}
		const blockedXff = await routeNetworkPublic(
			new Request("https://proxy.example.com/api/net/inbox", {
				method: "POST",
				headers: {
					host: "proxy.example.com",
					"content-type": "application/json",
					"x-forwarded-for": "198.51.100.99, 203.0.113.9, 127.0.0.1",
				},
				body: "{}",
			}),
			new URL("https://proxy.example.com/api/net/inbox"),
			{ dataDir: dirRl, broadcast: () => undefined, rateLimiter: xffLimiter, remoteKey: "127.0.0.1" },
		);
		expect(blockedXff?.status).toBe(429);

		const cfLimiter = createRateLimiter(1);
		for (const ip of ["203.0.113.21", "203.0.113.22"]) {
			const res = await routeNetworkPublic(
				new Request("https://runtime-cf.example.com/api/net/inbox", {
					method: "POST",
					headers: {
						host: "runtime-cf.example.com",
						"content-type": "application/json",
						"cf-connecting-ip": ip,
					},
					body: "{}",
				}),
				new URL("https://runtime-cf.example.com/api/net/inbox"),
				{ dataDir: dirRl, broadcast: () => undefined, rateLimiter: cfLimiter, remoteKey: "127.0.0.1", cfHostname: "runtime-cf.example.com" },
			);
			expect(res?.status).not.toBe(429);
		}
		const cfBlocked = await routeNetworkPublic(
			new Request("https://runtime-cf.example.com/api/net/inbox", {
				method: "POST",
				headers: {
					host: "runtime-cf.example.com",
					"content-type": "application/json",
					"cf-connecting-ip": "203.0.113.21",
				},
				body: "{}",
			}),
			new URL("https://runtime-cf.example.com/api/net/inbox"),
			{ dataDir: dirRl, broadcast: () => undefined, rateLimiter: cfLimiter, remoteKey: "127.0.0.1", cfHostname: "runtime-cf.example.com" },
		);
		expect(cfBlocked?.status).toBe(429);

		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		const inv = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: inv.data.code }) });
		const pending = (await alice.ownerCall("/api/network/contacts")).data.items.find((c: { status: string }) => c.status === "pending_in");
		await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(pending.userId)}/approve`, { method: "POST", body: "{}" });

		const aliceIdent = loadOrCreateIdentity(alice.dataDir, "ConcAlice");
		const bobIdent = loadOrCreateIdentity(bob.dataDir, "ConcBob");
		const env = sealEnvelope({
			sender: bobIdent,
			recipientUserId: aliceIdent.userId,
			recipientKxPub: aliceIdent.kxPub,
			kind: "a2a_message",
			payload: { threadId: "th-conc-1", topic: "동시성", text: "중복 방지 메시지" },
		});
		const payloadBody = JSON.stringify(env);
		const [r1, r2] = await Promise.all([
			fetch(`${alice.baseUrl}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: payloadBody,
				signal: AbortSignal.timeout(5000),
			}),
			fetch(`${alice.baseUrl}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: payloadBody,
				signal: AbortSignal.timeout(5000),
			}),
		]);
		expect(r1.status).toBe(200);
		expect(r2.status).toBe(200);

		const threads = (await alice.ownerCall("/api/network/threads")).data.items as Array<{ id: string; autoTurns: number; entries: unknown[] }>;
		const th = threads.find(t => t.id === "th-conc-1");
		expect(th).toBeDefined();
		expect(th!.entries).toHaveLength(1);
		expect(th!.autoTurns).toBe(1);
	} finally {
		alice.cleanup();
		bob.cleanup();
		rmSync(dirRl, { recursive: true, force: true });
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("issued invite management (GET/DELETE), invite preview (valid/self/existing/invalid), and contacts sharedSpaces", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("AliceInv");
	const bob = startNode("BobInv");
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });

		const inv1 = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ note: "첫번째 초대", ttlHours: 24 }) });
		expect(inv1.status).toBe(201);
		expect(inv1.data.inviteUrl).toBe(`https://dotz-1fv.pages.dev/invite/#v1.${inv1.data.code.slice("dotz-invite:v1:".length)}`);
		expect(inv1.data.shareText).toContain(inv1.data.inviteUrl);
		expect(inv1.data.qrSvg).toStartWith("<svg ");
		expect(alice.events.some((e: any) => e.kind === "net_event" && e.event === "invites_updated")).toBe(true);

		const inv2 = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ note: "두번째 초대", ttlHours: 0 }) });
		expect(inv2.status).toBe(201);

		const prevValid = await bob.ownerCall("/api/network/invites/preview", { method: "POST", body: JSON.stringify({ code: inv1.data.inviteUrl }) });
		expect(prevValid.status).toBe(200);
		expect(prevValid.data).toMatchObject({
			ok: true,
			isSelf: false,
			existingStatus: null,
			invite: {
				nonce: inv1.data.invite.nonce,
				displayName: "AliceInv",
				note: "첫번째 초대",
				hasDirect: true,
				hasRelay: false,
			},
		});

		const prevSelf = await alice.ownerCall("/api/network/invites/preview", { method: "POST", body: JSON.stringify({ code: inv1.data.code }) });
		expect(prevSelf.status).toBe(200);
		expect(prevSelf.data.isSelf).toBe(true);

		const prevInvalid = await bob.ownerCall("/api/network/invites/preview", { method: "POST", body: JSON.stringify({ code: "not-an-invite" }) });
		expect(prevInvalid.status).toBe(400);

		const agentDel = await alice.agentCall(`/api/network/invites/${encodeURIComponent(inv2.data.invite.nonce)}`, { method: "DELETE" });
		expect(agentDel.status).toBe(403);
		expect(agentDel.data.code).toBe("owner_only");

		const delMissing = await alice.ownerCall("/api/network/invites/no-such-nonce", { method: "DELETE" });
		expect(delMissing.status).toBe(404);

		const delOk = await alice.ownerCall(`/api/network/invites/${encodeURIComponent(inv2.data.invite.nonce)}`, { method: "DELETE" });
		expect(delOk.status).toBe(200);
		expect(delOk.data).toEqual({ ok: true, nonce: inv2.data.invite.nonce });

		const revokedAcc = await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: inv2.data.code }) });
		expect(revokedAcc.status).toBe(201);
		expect(revokedAcc.data.delivery.ok).toBe(false);
		expect(String(revokedAcc.data.delivery.error || "")).toContain("404");

		const acc1 = await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: inv1.data.code }) });
		expect(acc1.status).toBe(201);
		expect(acc1.data.delivery).toEqual({ ok: true, via: "direct" });

		const aliceId = (await alice.ownerCall("/api/network/me")).data.identity.userId as string;
		const bobId = (await bob.ownerCall("/api/network/me")).data.identity.userId as string;
		await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, { method: "POST", body: "{}" });

		const prevExisting = await bob.ownerCall("/api/network/invites/preview", { method: "POST", body: JSON.stringify({ code: inv1.data.code }) });
		expect(prevExisting.status).toBe(200);
		expect(prevExisting.data.existingStatus).toBe("active");

		const inv3 = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ note: "최신 활성 초대", ttlHours: 0 }) });
		expect(inv3.status).toBe(201);

		const listRes = await alice.ownerCall("/api/network/invites");
		expect(listRes.status).toBe(200);
		const listed = listRes.data.items as Array<Record<string, any>>;
		expect(listed.length).toBe(2);
		expect(listed[0]!.nonce).toBe(inv3.data.invite.nonce);
		expect(listed[0]!.status).toBe("active");
		expect(listed[0]!.inviteUrl).toBe(inv3.data.inviteUrl);
		expect(listed[1]!.nonce).toBe(inv1.data.invite.nonce);
		expect(listed[1]!.status).toBe("used");
		expect(listed[1]!.usedBy).toBe(bobId);
		expect(listed[1]!.usedByName).toBe("BobInv");
		expect(typeof listed[1]!.usedAt).toBe("string");

		createSpace(alice.dataDir, {
			id: "wedding-plan",
			title: "신혼집 매수·네고 플레이북",
			description: "공유 테스트",
			html: "<!doctype html><html><body><div>ok</div></body></html>",
		});
		writeSpaceSharing(alice.dataDir, {
			spaceId: "wedding-plan",
			sharedId: "sh_wedding_1",
			ownerId: aliceId,
			role: "owner",
			keyVersion: 1,
			spaceKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
			lamport: 1,
			members: [
				{ userId: aliceId, displayName: "AliceInv", role: "owner", joinedAt: new Date().toISOString() },
				{ userId: bobId, displayName: "BobInv", role: "editor", joinedAt: new Date().toISOString() },
			],
			keyClocks: {},
			itemClocks: {},
			seenOps: [],
			activity: [],
		});

		const contactsRes = await alice.ownerCall("/api/network/contacts");
		expect(contactsRes.status).toBe(200);
		expect(Array.isArray(contactsRes.data.items)).toBe(true);
		expect(contactsRes.data.sharedSpaces).toHaveLength(1);
		expect(contactsRes.data.sharedSpaces[0]).toMatchObject({
			spaceId: "wedding-plan",
			title: "신혼집 매수·네고 플레이북",
			sharedId: "sh_wedding_1",
			role: "owner",
			ownerId: aliceId,
			revoked: false,
		});
		expect(contactsRes.data.sharedSpaces[0].members).toHaveLength(2);
	} finally {
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("PATCH /api/network/me inviteUrlBase and DOTZ_INVITE_URL_BASE update GET/POST /api/network/invites", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	const prevEnv = process.env.DOTZ_INVITE_URL_BASE;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	delete process.env.DOTZ_INVITE_URL_BASE;
	const alice = startNode("AliceBase");
	try {
		const bad = await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ inviteUrlBase: "javascript:alert(1)" }) });
		expect(bad.status).toBe(400);

		const patched = await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ inviteUrlBase: "https://my-dotz.example/invite" }) });
		expect(patched.status).toBe(200);
		expect(patched.data.settings.inviteUrlBase).toBe("https://my-dotz.example/invite/");
		expect(patched.data.effective.effectiveInviteUrlBase).toBe("https://my-dotz.example/invite/");

		const created = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ note: "custom base" }) });
		expect(created.status).toBe(201);
		const createdFrag = `v1.${created.data.code.slice("dotz-invite:v1:".length)}`;
		expect(created.data.inviteUrl).toBe(`https://my-dotz.example/invite/#${createdFrag}`);
		expect(created.data.shareText).toContain(created.data.inviteUrl);

		const listed1 = await alice.ownerCall("/api/network/invites");
		expect(listed1.status).toBe(200);
		expect(listed1.data.items[0].inviteUrl).toBe(`https://my-dotz.example/invite/#${createdFrag}`);

		process.env.DOTZ_INVITE_URL_BASE = "https://env-dotz.example/join";
		const cleared = await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ inviteUrlBase: "" }) });
		expect(cleared.status).toBe(200);
		expect(cleared.data.settings.inviteUrlBase).toBeUndefined();
		expect(cleared.data.effective.effectiveInviteUrlBase).toBe("https://env-dotz.example/join/");

		const listed2 = await alice.ownerCall("/api/network/invites");
		expect(listed2.status).toBe(200);
		expect(listed2.data.items[0].inviteUrl).toBe(`https://env-dotz.example/join/#${createdFrag}`);

		delete process.env.DOTZ_INVITE_URL_BASE;
		const listed3 = await alice.ownerCall("/api/network/invites");
		expect(listed3.status).toBe(200);
		expect(listed3.data.items[0].inviteUrl).toBe(`https://dotz-1fv.pages.dev/invite/#${createdFrag}`);
	} finally {
		alice.cleanup();
		if (prevEnv === undefined) delete process.env.DOTZ_INVITE_URL_BASE;
		else process.env.DOTZ_INVITE_URL_BASE = prevEnv;
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("short invite lifecycle via inviteShortener: POST shortUrl, GET hides revokeToken, preview/accept resolve /i/:id, DELETE revokes, fallback on failure", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const shortStore = new Map<string, string>();
	const revokedCalls: Array<{ shortUrl: string; shortId: string; revokeToken: string }> = [];
	let failNextCreate = false;
	const sharedShortener = {
		create: async (code: string) => {
			if (failNextCreate) throw new Error("shortener down");
			const id = `Ab3xK9m${shortStore.size}`;
			const url = `https://dotz-1fv.pages.dev/i/${id}`;
			shortStore.set(url, code);
			return { id, url, revokeToken: `secret-revoke-token-${id}-1234` };
		},
		revoke: async (shortUrl: string, shortId: string, revokeToken: string) => {
			revokedCalls.push({ shortUrl, shortId, revokeToken });
			shortStore.delete(shortUrl);
			return true;
		},
		resolve: async (raw: string) => {
			const m = /https:\/\/dotz-1fv\.pages\.dev\/i\/[A-Za-z0-9]+/.exec(raw);
			return m ? (shortStore.get(m[0]) ?? null) : null;
		},
	};
	const alice = startNode("AliceShort", { inviteShortener: sharedShortener });
	const bob = startNode("BobShort", { inviteShortener: sharedShortener });
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });

		const inv = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ note: "단축 초대" }) });
		expect(inv.status).toBe(201);
		expect(inv.data.inviteUrl).toBe("https://dotz-1fv.pages.dev/i/Ab3xK9m0");
		expect(inv.data.shareText).toContain("https://dotz-1fv.pages.dev/i/Ab3xK9m0");
		expect(inv.data.qrSvg).toStartWith("<svg ");

		const listed = await alice.ownerCall("/api/network/invites");
		expect(listed.status).toBe(200);
		expect(listed.data.items[0].inviteUrl).toBe("https://dotz-1fv.pages.dev/i/Ab3xK9m0");
		expect(listed.data.items[0].shortRevokeToken).toBeUndefined();

		const previewRes = await bob.ownerCall("/api/network/invites/preview", {
			method: "POST",
			body: JSON.stringify({ code: `초대예요: ${inv.data.inviteUrl}` }),
		});
		expect(previewRes.status).toBe(200);
		expect(previewRes.data.invite.displayName).toBe("AliceShort");
		expect(previewRes.data.invite.note).toBe("단축 초대");

		const acceptRes = await bob.ownerCall("/api/network/invites/accept", {
			method: "POST",
			body: JSON.stringify({ code: inv.data.inviteUrl }),
		});
		expect(acceptRes.status).toBe(201);
		expect(acceptRes.data.delivery).toEqual({ ok: true, via: "direct" });

		const delRes = await alice.ownerCall(`/api/network/invites/${encodeURIComponent(inv.data.invite.nonce)}`, { method: "DELETE" });
		expect(delRes.status).toBe(200);
		expect(revokedCalls).toHaveLength(1);
		expect(revokedCalls[0]).toEqual({
			shortUrl: "https://dotz-1fv.pages.dev/i/Ab3xK9m0",
			shortId: "Ab3xK9m0",
			revokeToken: "secret-revoke-token-Ab3xK9m0-1234",
		});

		failNextCreate = true;
		const fallback = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ note: "폴백" }) });
		expect(fallback.status).toBe(201);
		expect(fallback.data.inviteUrl).toBe(`https://dotz-1fv.pages.dev/invite/#v1.${fallback.data.code.slice("dotz-invite:v1:".length)}`);
	} finally {
		alice.cleanup();
		bob.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("space invite link E2E: validation, name-free shareText, auto-share on approval, immediate share for active contact, graceful skip on deleted space", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const alice = startNode("AliceSpaceOwner");
	const bob = startNode("BobSpaceGuest");
	const carol = startNode("CarolSpaceGuest");
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl }) });
		await carol.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: carol.baseUrl }) });

		const notFound = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ spaceId: "missing-sp" }) });
		expect(notFound.status).toBe(404);

		createSpace(alice.dataDir, { id: "tokyo-trip", title: "도쿄 여행", description: "여행 일정", html: "<!doctype html><html><body>tokyo</body></html>" });
		createSpace(alice.dataDir, { id: "dinner-plan", title: "주말 저녁", description: "메뉴", html: "<!doctype html><html><body>dinner</body></html>" });
		createSpace(alice.dataDir, { id: "temp-sp", title: "임시 스페이스", description: "삭제 테스트", html: "<!doctype html><html><body>temp</body></html>" });
		createSpace(alice.dataDir, { id: "not-mine", title: "공유받은 스페이스", description: "권한 테스트", html: "<!doctype html><html><body>shared</body></html>" });
		writeSpaceSharing(alice.dataDir, {
			spaceId: "not-mine",
			sharedId: "sh_not_mine",
			ownerId: "dotz:other-owner",
			role: "editor",
			keyVersion: 1,
			spaceKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
			lamport: 1,
			members: [],
			keyClocks: {},
			itemClocks: {},
			seenOps: [],
			activity: [],
		});

		const forbidden = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ spaceId: "not-mine" }) });
		expect(forbidden.status).toBe(403);

		const badRole = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ spaceId: "tokyo-trip", spaceRole: "owner" }) });
		expect(badRole.status).toBe(400);

		const inv1 = await alice.ownerCall("/api/network/invites", {
			method: "POST",
			body: JSON.stringify({ spaceId: "tokyo-trip", spaceRole: "viewer", note: "읽어봐요" }),
		});
		expect(inv1.status).toBe(201);
		expect(inv1.data.space).toEqual({ id: "tokyo-trip", title: "도쿄 여행", role: "viewer" });
		expect(inv1.data.invite.space).toEqual({ id: "tokyo-trip", title: "도쿄 여행", role: "viewer" });
		expect(inv1.data.shareText).toContain("도쿄 여행 스페이스 초대");
		expect(inv1.data.shareText).not.toContain("AliceSpaceOwner");

		const listed = await alice.ownerCall("/api/network/invites");
		expect(listed.status).toBe(200);
		expect(listed.data.items[0].space).toEqual({ id: "tokyo-trip", title: "도쿄 여행", role: "viewer" });
		expect(listed.data.items[0].shareText).not.toContain("AliceSpaceOwner");

		const preview = await bob.ownerCall("/api/network/invites/preview", {
			method: "POST",
			body: JSON.stringify({ code: inv1.data.code }),
		});
		expect(preview.status).toBe(200);
		expect(preview.data.invite.space).toEqual({ id: "tokyo-trip", title: "도쿄 여행", role: "viewer" });

		const acc1 = await bob.ownerCall("/api/network/invites/accept", {
			method: "POST",
			body: JSON.stringify({ code: inv1.data.code }),
		});
		expect(acc1.status).toBe(201);

		const aliceContactsBefore = await alice.ownerCall("/api/network/contacts");
		const bobPending = aliceContactsBefore.data.items.find((c: any) => c.displayName === "BobSpaceGuest");
		expect(bobPending.status).toBe("pending_in");
		expect(bobPending.pendingSpace).toEqual({ id: "tokyo-trip", title: "도쿄 여행", role: "viewer" });

		const approveRes = await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobPending.userId)}/approve`, {
			method: "POST",
			body: JSON.stringify({}),
		});
		expect(approveRes.status).toBe(200);
		expect(approveRes.data.contact.status).toBe("active");
		expect(approveRes.data.contact.pendingSpace).toBeUndefined();
		expect(approveRes.data.spaceShared).toMatchObject({ ok: true, spaceId: "tokyo-trip", title: "도쿄 여행", role: "viewer" });

		const bobSpacesAfter1 = loadSpaces(bob.dataDir).spaces;
		expect(bobSpacesAfter1.some(s => s.title === "도쿄 여행")).toBe(true);
		const bobTokyo = bobSpacesAfter1.find(s => s.title === "도쿄 여행")!;
		expect(readSpaceSharing(bob.dataDir, bobTokyo.id)?.role).toBe("viewer");

		const inv2 = await alice.ownerCall("/api/network/invites", {
			method: "POST",
			body: JSON.stringify({ spaceId: "dinner-plan" }),
		});
		expect(inv2.status).toBe(201);
		expect(inv2.data.space).toEqual({ id: "dinner-plan", title: "주말 저녁", role: "editor" });

		const acc2 = await bob.ownerCall("/api/network/invites/accept", {
			method: "POST",
			body: JSON.stringify({ code: inv2.data.code }),
		});
		expect(acc2.status).toBe(201);
		const bobSpacesAfter2 = loadSpaces(bob.dataDir).spaces;
		const bobDinner = bobSpacesAfter2.find(s => s.title === "주말 저녁");
		expect(bobDinner).toBeDefined();
		expect(readSpaceSharing(bob.dataDir, bobDinner!.id)?.role).toBe("editor");

		const invTemp = await alice.ownerCall("/api/network/invites", {
			method: "POST",
			body: JSON.stringify({ spaceId: "temp-sp" }),
		});
		expect(invTemp.status).toBe(201);
		await carol.ownerCall("/api/network/invites/accept", {
			method: "POST",
			body: JSON.stringify({ code: invTemp.data.code }),
		});
		removeSpace(alice.dataDir, "temp-sp");

		const carolPending = (await alice.ownerCall("/api/network/contacts")).data.items.find((c: any) => c.displayName === "CarolSpaceGuest");
		expect(carolPending.pendingSpace).toEqual({ id: "temp-sp", title: "임시 스페이스", role: "editor" });
		const approveCarol = await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(carolPending.userId)}/approve`, {
			method: "POST",
			body: JSON.stringify({}),
		});
		expect(approveCarol.status).toBe(200);
		expect(approveCarol.data.contact.status).toBe("active");
		expect(approveCarol.data.contact.pendingSpace).toBeUndefined();
		expect(approveCarol.data.spaceShared).toMatchObject({ ok: false, skipped: true, spaceId: "temp-sp", reason: "space_not_found" });

		const plainInv = await alice.ownerCall("/api/network/invites", { method: "POST", body: JSON.stringify({ note: "일반" }) });
		expect(plainInv.data.space).toBeUndefined();
		const bobPreviewPlain = await bob.ownerCall("/api/network/invites/preview", { method: "POST", body: JSON.stringify({ code: plainInv.data.code }) });
		expect(bobPreviewPlain.data.invite.space).toBeUndefined();
	} finally {
		alice.cleanup();
		bob.cleanup();
		carol.cleanup();
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});

test("space_alert via direct inbox and relay handler invokes onSpaceAlert, bell notice, unread push hook, and external messenger fanout", async () => {
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	const receivedAlerts: SpaceAlertEvent[] = [];
	const unreadEvents: Notice[] = [];
	const messengerDelivered: OutMsg[] = [];
	let collecting = true;
	onNoticeUnread(n => {
		if (collecting && n.nk === "space-alert") unreadEvents.push(n);
	});
	const testAdapter: Adapter = {
		id: "test-space-alert-msg",
		label: "Test Messenger",
		enabled: () => true,
		status: { state: "ok" },
		start: () => {},
		stop: () => {},
		deliver: async msg => {
			messengerDelivered.push(msg);
			return { delivered: true };
		},
		canEdit: false,
		canButtons: false,
	};
	register(testAdapter);

	const alice = startNode("AlertNetAlice");
	const bob = startNode("AlertNetBob", {
		onSpaceAlert: alert => {
			receivedAlerts.push(alert);
			deliverSpaceAlert(alert);
		},
	});
	const relayServer = Bun.serve({ port: 0, fetch: createRelayHandler() });
	const relayUrl = `http://127.0.0.1:${relayServer.port}`;
	let createdNoticeId = "";
	try {
		await alice.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: alice.baseUrl, relayUrl }) });
		await bob.ownerCall("/api/network/me", { method: "PATCH", body: JSON.stringify({ directUrl: bob.baseUrl, relayUrl }) });
		const aliceId = (await alice.ownerCall("/api/network/me")).data.identity.userId as string;
		const bobId = (await bob.ownerCall("/api/network/me")).data.identity.userId as string;

		const inv = await alice.ownerCall("/api/network/invites", {
			method: "POST",
			body: JSON.stringify({ note: "alert-net", directUrl: alice.baseUrl, relayUrl }),
		});
		expect(inv.status).toBe(201);
		expect((await bob.ownerCall("/api/network/invites/accept", { method: "POST", body: JSON.stringify({ code: inv.data.code }) })).status).toBe(201);
		expect((await alice.ownerCall(`/api/network/contacts/${encodeURIComponent(bobId)}/approve`, { method: "POST", body: JSON.stringify({ policy: { preset: "family" } }) })).status).toBe(200);
		expect((await bob.ownerCall(`/api/network/contacts/${encodeURIComponent(aliceId)}/policy`, { method: "PATCH", body: JSON.stringify({ preset: "family", sharedSpaces: true }) })).status).toBe(200);

		const rendered = renderArchetypeSpace("tracker", { title: "릴레이 테스트 스페이스", data: { items: [] } });
		createSpace(alice.dataDir, { id: "relay-alert-sp", title: "릴레이 테스트 스페이스", html: rendered.html, state: rendered.state, actor: "Alice" });
		const { shareSpaceWithContact } = await import("./spaces-sync.ts");
		await shareSpaceWithContact(alice.dataDir, { spaceId: "relay-alert-sp", contactId: bobId, role: "editor" });

		const bobSpaces = loadSpaces(bob.dataDir).spaces;
		const bobSpaceId = bobSpaces[0]!.id;
		const first = await broadcastSpaceAlert(alice.dataDir, {
			spaceId: "relay-alert-sp",
			title: "릴레이 테스트 스페이스",
			body: "직접 경로 알림",
			alertKey: "watch:relay-demo",
			authorKind: "agent",
		});
		expect(first.sent).toBe(1);
		expect(receivedAlerts).toHaveLength(1);
		expect(receivedAlerts[0]).toMatchObject({ spaceId: bobSpaceId, opId: first.opId, alertKey: "watch:relay-demo" });
		const matchingUnread1 = unreadEvents.filter(n => n.open === `space:${bobSpaceId}`);
		expect(matchingUnread1).toHaveLength(1);
		createdNoticeId = matchingUnread1[0]!.id;
		expect(messengerDelivered.filter(m => m.text.includes("직접 경로 알림"))).toHaveLength(1);

		const aliceIdent = loadOrCreateIdentity(alice.dataDir);
		const bobIdent = loadOrCreateIdentity(bob.dataDir);
		const aliceSharing = readSpaceSharing(alice.dataDir, "relay-alert-sp")!;
		const relayOpId = "op-relay-second";
		const relayAt = new Date(Date.now() + 1000).toISOString();
		const relayPayload = {
			opId: relayOpId,
			sharedId: aliceSharing.sharedId,
			keyVersion: aliceSharing.keyVersion,
			authorId: aliceId,
			authorName: aliceIdent.displayName,
			authorKind: "agent",
			title: "릴레이 테스트 스페이스",
			body: "릴레이 경로 알림",
			at: relayAt,
			alertKey: "watch:relay-demo",
			mac: macForSpaceOp(
				aliceSharing.spaceKey,
				macFieldsForAlert({
					sharedId: aliceSharing.sharedId,
					keyVersion: aliceSharing.keyVersion,
					opId: relayOpId,
					authorId: aliceId,
					title: "릴레이 테스트 스페이스",
					body: "릴레이 경로 알림",
					at: relayAt,
					alertKey: "watch:relay-demo",
				}),
			),
		};
		const relayEnv = sealEnvelope({
			sender: aliceIdent,
			recipientUserId: bobIdent.userId,
			recipientKxPub: bobIdent.kxPub,
			kind: "space_alert",
			payload: relayPayload,
		});
		const relayHandler = createRelayEnvelopeHandler({
			dataDir: bob.dataDir,
			broadcast: ev => bob.events.push(ev),
			defaultName: "AlertNetBob",
			onSpaceAlert: alert => {
				receivedAlerts.push(alert);
				recordSpaceAlertNotice(alert);
			},
		});
		await relayHandler(relayEnv);

		expect(receivedAlerts).toHaveLength(2);
		expect(receivedAlerts[1]).toMatchObject({ spaceId: bobSpaceId, opId: relayOpId, body: "릴레이 경로 알림" });
		const matchingUnread2 = unreadEvents.filter(n => n.open === `space:${bobSpaceId}`);
		expect(matchingUnread2).toHaveLength(2);
	} finally {
		collecting = false;
		if (createdNoticeId) dismissNotice(createdNoticeId);
		unregister(testAdapter.id);
		alice.cleanup();
		bob.cleanup();
		relayServer.stop(true);
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
	}
});
