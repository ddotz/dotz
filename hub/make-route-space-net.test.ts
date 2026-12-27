import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_DIR, HUB_TOKEN } from "./config.ts";
import { ownerForward } from "./entry-check.ts";
import { onEmit, type HubEvent } from "./events.ts";
import { buildInviteAccept, parseInviteCode } from "./net-contacts.ts";
import { loadOrCreateIdentity, sealEnvelope } from "./net-crypto.ts";
import { getThread } from "./net-a2a.ts";
import { orch } from "./orchestrator.ts";
import { queueItems, take } from "./queue.ts";
import { makeRoute } from "./routes.ts";

const peerDir = mkdtempSync(join(tmpdir(), "dotz-makeroute-peer-"));
const route = makeRoute({ busyNow: () => [], restartGateway: () => "", restartGatewayNow: () => "" });
const srv = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch: (req, s) => route(req, s),
});

afterAll(() => {
	srv.stop(true);
	rmSync(peerDir, { recursive: true, force: true });
});

test("makeRoute full middleware chain isolates /api/net/* while protecting owner /api/spaces* and /api/network*", async () => {
	const base = srv.url.origin;
	const agentHeaders = { "Content-Type": "application/json", "x-dotz-token": HUB_TOKEN };
	const ownerCall = (path: string, init: RequestInit = {}) =>
		route(ownerForward(new Request(`${base}${path}`, { ...init, headers: { ...agentHeaders, ...(init.headers as Record<string, string> | undefined) } })), srv);

	expect((await fetch(`${base}/api/spaces`)).status).toBe(403);
	expect((await fetch(`${base}/api/network/contacts`)).status).toBe(403);
	expect((await fetch(`${base}/spaces/any-space/`)).status).toBe(403);

	const forgedHost = await fetch(`${base}/api/net/inbox`, {
		method: "POST",
		headers: { Host: "evil.example.com", "Content-Type": "application/json" },
		body: "{}",
	});
	expect(forgedHost.status).toBe(403);

	const badNetPath = await fetch(`${base}/api/net/anything-else`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: "{}",
	});
	expect(badNetPath.status).toBe(404);

	const spId = `mr-space-${Date.now().toString(36)}`;
	const createdSp = await fetch(`${base}/api/spaces`, {
		method: "POST",
		headers: agentHeaders,
		body: JSON.stringify({ id: spId, title: "풀체인 테스트 스페이스", archetype: "tracker", state: { items: [{ id: "1", text: "확인", done: false }] } }),
	});
	expect(createdSp.status).toBe(201);
	const spPage = await fetch(`${base}/spaces/${spId}/`, { headers: { "x-dotz-token": HUB_TOKEN } });
	expect(spPage.status).toBe(200);
	expect(spPage.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
	expect(spPage.headers.get("content-security-policy")).not.toContain("allow-same-origin");

	const agentShareRes = await fetch(`${base}/api/spaces/${spId}/share`, {
		method: "POST",
		headers: agentHeaders,
		body: JSON.stringify({ contactId: "dotz:someone", role: "viewer" }),
	});
	expect(agentShareRes.status).toBe(403);
	expect(((await agentShareRes.json()) as { code?: string }).code).toBe("owner_only");

	const agentInvRes = await fetch(`${base}/api/network/invites`, {
		method: "POST",
		headers: agentHeaders,
		body: JSON.stringify({ note: "makeRoute 검증" }),
	});
	expect(agentInvRes.status).toBe(403);
	expect(((await agentInvRes.json()) as { code?: string }).code).toBe("owner_only");

	const invRes = await ownerCall("/api/network/invites", {
		method: "POST",
		body: JSON.stringify({ note: "makeRoute 검증" }),
	});
	expect(invRes.status).toBe(201);
	const invData = (await invRes.json()) as { code: string };
	const parsed = parseInviteCode(invData.code);
	const peerId = loadOrCreateIdentity(peerDir, "외부피어");
	const { req: acceptReq } = buildInviteAccept(peerDir, parsed, { directUrl: "https://peer.example.com" });

	const accRes = await fetch(`${base}/api/net/invite/accept`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(acceptReq),
	});
	expect(accRes.status).toBe(201);

	const statePending = await fetch(`${base}/api/state?limit=0`, { headers: { "x-dotz-token": HUB_TOKEN } });
	expect(statePending.status).toBe(200);
	const etag = statePending.headers.get("etag") ?? "";
	expect(etag.startsWith('W/"')).toBe(true);
	expect(statePending.headers.get("cache-control")).toBe("no-cache");
	const stateJson = (await statePending.json()) as { networkPending?: number; work_now?: number };
	expect(stateJson.networkPending).toBeGreaterThanOrEqual(1);
	expect(typeof stateJson.work_now).toBe("number");

	const state304 = await fetch(`${base}/api/state?limit=0`, { headers: { "x-dotz-token": HUB_TOKEN, "If-None-Match": etag } });
	expect(state304.status).toBe(304);
	expect(state304.headers.get("etag")).toBe(etag);

	const agentApprRes = await fetch(`${base}/api/network/contacts/${encodeURIComponent(peerId.userId)}/approve`, {
		method: "POST",
		headers: agentHeaders,
		body: JSON.stringify({ policy: { preset: "friend", availability: true, autoReply: false, askBeforeCommit: true } }),
	});
	expect(agentApprRes.status).toBe(403);
	expect(((await agentApprRes.json()) as { code?: string }).code).toBe("owner_only");

	const apprRes = await ownerCall(`/api/network/contacts/${encodeURIComponent(peerId.userId)}/approve`, {
		method: "POST",
		body: JSON.stringify({ policy: { preset: "friend", availability: true, autoReply: false, askBeforeCommit: true } }),
	});
	expect(apprRes.status).toBe(200);

	const threadId = `thr_mr_${Date.now().toString(36)}`;
	const env = sealEnvelope({
		sender: peerId,
		recipientUserId: parsed.profile.userId,
		recipientKxPub: parsed.profile.kxPub,
		kind: "a2a_message",
		payload: { threadId, topic: "풀체인 A2A", text: "목요일 저녁 가능하세요?" },
	});
	const inboxRes = await fetch(`${base}/api/net/inbox`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(env),
	});
	expect(inboxRes.status).toBe(200);
	const inboxJson = (await inboxRes.json()) as Record<string, unknown>;
	expect(inboxJson).toEqual({ ok: true });

	const stored = getThread(DATA_DIR, threadId);
	expect(stored?.status).toBe("waiting_approval");
	expect(stored?.entries.some(e => e.from === "peer" && e.text.includes("목요일 저녁"))).toBe(true);

	const verifyRes = await fetch(`${base}/api/visual/verify`, {
		method: "POST",
		headers: agentHeaders,
		body: JSON.stringify({}),
	});
	expect(verifyRes.status).toBe(400);

	await fetch(`${base}/api/spaces/${spId}`, { method: "DELETE", headers: agentHeaders });
	await ownerCall(`/api/network/contacts/${encodeURIComponent(peerId.userId)}`, { method: "DELETE" });
});

test("POST /api/message appends validated activeSpace and visualContext into both direct and queued turnRefs", async () => {
	const base = srv.url.origin;
	const headers = { "Content-Type": "application/json", "x-dotz-token": HUB_TOKEN };
	const seen: HubEvent[] = [];
	onEmit(e => {
		if (e.kind === "message") seen.push(e);
	});

	const directRes = await fetch(`${base}/api/message`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			text: "이 슬라이드 다듬어줘",
			activeSpace: { id: "tokyo-trip", title: "도쿄 여행", subContext: "2일차" },
			visualContext: { kind: "deck", path: "/tmp/deck.pptx", title: "분기 발표", slide: 3, total: 12, section: "요약" },
		}),
	});
	expect(directRes.status).toBe(200);
	const directEvent = seen.at(-1);
	const refs = (directEvent?.refs ?? []) as string[];
	expect(refs.some(r => r.includes("[active_space] id=tokyo-trip") && r.includes('title="도쿄 여행"') && r.includes('context="2일차"'))).toBe(true);
	expect(refs.some(r => r.includes("[visual_context] kind=deck") && r.includes("slide=3/12") && r.includes('section="요약"'))).toBe(true);

	const prevStatus = orch.status;
	orch.status = "working";
	try {
		const queuedRes = await fetch(`${base}/api/message`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				text: "큐에 넣을 질문",
				mode: "queue",
				activeSpace: { id: "budget-2026", title: "예산표" },
				visualContext: { kind: "doc", path: "/tmp/plan.pdf", title: "기획안", slide: 2, total: 5 },
			}),
		});
		expect(queuedRes.status).toBe(200);
		const body = (await queuedRes.json()) as { queued?: { id: string; text: string } };
		expect(body.queued?.text).toContain("[active_space] id=budget-2026");
		expect(body.queued?.text).toContain("[visual_context] kind=doc");
		expect(body.queued?.text).toContain("slide=2/5");
		if (body.queued?.id) take(body.queued.id);
		expect(queueItems().some(q => q.id === body.queued?.id)).toBe(false);
	} finally {
		orch.status = prevStatus;
	}
});
