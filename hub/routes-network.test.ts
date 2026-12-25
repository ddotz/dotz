import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayHandler } from "../extras/cf-net-relay/worker.ts";
import { loadOrCreateIdentity, sealEnvelope } from "./net-crypto.ts";
import { createRateLimiter } from "./net-transport.ts";
import { routeNetworkOwner, routeNetworkPublic, type NetworkRouteDeps } from "./routes-network.ts";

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

test("routeNetworkPublic enforces cf-connecting-ip and separate per-sender rate-limit buckets", async () => {
	const node = startNode("RL", {
		rateLimiter: createRateLimiter(10),
		senderRateLimiter: createRateLimiter(2),
	});
	try {
		const body = JSON.stringify({ v: 1, envelopeId: "e1", from: "dotz:aaaaaaaaaaaaaaaa" });
		for (let i = 0; i < 2; i++) {
			const r = await fetch(`${node.baseUrl}/api/net/inbox`, {
				method: "POST",
				headers: { "content-type": "application/json", "cf-connecting-ip": `198.51.100.${i + 1}` },
				body,
				signal: AbortSignal.timeout(5000),
			});
			expect(r.status).not.toBe(429);
		}
		const limitedSender = await fetch(`${node.baseUrl}/api/net/inbox`, {
			method: "POST",
			headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.99" },
			body,
			signal: AbortSignal.timeout(5000),
		});
		expect(limitedSender.status).toBe(429);
	} finally {
		node.cleanup();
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
