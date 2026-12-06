import { expect, test } from "bun:test";
import { checkPeer, peerToken } from "./peer-auth.ts";
import { type Computer, createPeerMonitor, type PeerMonitor } from "./peer-monitor.ts";
import { HUB_TOKEN } from "./config.ts";
import { actSurface, agentCall } from "./entry-check.ts";

// Two simulated gateways (A and B) in one process: each is a handler function (peer gate, peer routes, then a small fake of the owner's own API),
// wired to the other by an injected fetch. No network, no real clock.
const TOKEN = "t".repeat(24);
const LOGIN = "owner@example.test";
const URL_A = "https://a.example.test";
const URL_B = "https://b.example.test";
let clock = 1_000_000;
// How each owner-only route read a forwarded act (hub/entry-check.ts): an agent's hub-token call, or the owner's word and from where.
const readAs: { agent: boolean; surface: string }[] = [];

type Gateway = { name: string; mon: PeerMonitor; handle: (req: Request) => Promise<Response>; events: Array<{ target: string; text: string; via?: string; files?: unknown }>; uploads: Map<string, Uint8Array>; notes: Array<{ id: string; title: string }>; sends: Array<{ target: string; text: string; session?: string }>; logs: string[]; down: boolean; hang: boolean; statuses: number[]; seen: Request[] };
const nodes = new Map<string, Gateway>();

const netFetch = async (url: string, init?: RequestInit): Promise<Response> => {
	const g = nodes.get(new URL(url).origin);
	if (!g || g.down) throw new Error("connection refused");
	if (g.hang) return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout"))));
	const req = new Request(url, { ...init, headers: { ...(init?.headers as Record<string, string>), "tailscale-user-login": LOGIN } });
	g.seen.push(req.clone());
	const res = await g.handle(req);
	g.statuses.push(res.status);
	return res;
};

function gateway(name: string, self: string, other: string, otherName: string): Gateway {
	const events: Gateway["events"] = [];
	const notes: Gateway["notes"] = [];
	const sends: Gateway["sends"] = [];
	const logs: string[] = [];
	const uploads = new Map<string, Uint8Array>();
	const local = async (req: Request): Promise<Response> => {
		const path = new URL(req.url).pathname;
		// The gateway's own /api/upload: stores the bytes under this gateway's upload folder and answers with its paths.
		if (req.method === "POST" && path === "/api/upload") {
			const files = (await req.formData()).getAll("file") as File[];
			const out = await Promise.all(files.map(async f => {
				const p = `/${name}/uploads/${f.name}`;
				uploads.set(p, new Uint8Array(await f.arrayBuffer()));
				return { path: p, name: f.name, type: f.type, size: f.size };
			}));
			return Response.json({ ok: true, files: out });
		}
		if (req.method === "POST" && path === "/api/message") {
			const b = (await req.json()) as { conv?: string; mail?: string; lane?: string; project?: string; settings?: string; text: string; via?: string; files?: Array<{ path: string }> };
			// Like routes.ts ownerFiles: only this gateway's own uploads are accepted.
			if (b.files && !b.files.every(f => uploads.has(f.path))) return Response.json({ error: "첨부파일을 찾지 못했어요" }, { status: 400 });
			events.push({ target: b.conv ?? b.project ?? (b.settings ? `settings:${b.settings}` : b.mail ? `mail:${b.mail}` : `lane:${b.lane}`), text: b.text, ...(b.project && b.settings ? { settings: b.settings } : {}), ...(b.via ? { via: b.via } : {}), ...(b.files ? { files: b.files } : {}) });
			return Response.json({ ok: true });
		}
		if (req.method === "POST" && (path.endsWith("/answer") || path === "/api/reply/act")) {
			readAs.push({ agent: agentCall(req, "none"), surface: actSurface(req, "none") });
			events.push({ target: path, text: JSON.stringify(await req.json()) });
			return Response.json({ ok: true });
		}
		if (req.method === "POST" && path === "/api/send") {
			sends.push((await req.json()) as Gateway["sends"][number]);
			return Response.json({ delivered: true });
		}
		if (req.method === "POST" && path.startsWith("/api/kakao/chat/")) {
			const b = (await req.json()) as { text: string };
			events.push({ target: `kakao:${decodeURIComponent(path.split("/")[4]!)}`, text: path.endsWith("/draft") ? `draft ${JSON.stringify(b)}` : b.text });
			return Response.json({ ok: true });
		}
		if (req.method === "POST" && path.startsWith("/api/comments/")) {
			events.push({ target: "comments", text: `${path} ${JSON.stringify(await req.json())}` });
			return Response.json({ ok: true });
		}
		if (req.method === "PUT" && path.startsWith("/api/kakao/rooms/")) {
			events.push({ target: `kakao:${decodeURIComponent(path.split("/")[4]!)}`, text: `room ${JSON.stringify(await req.json())}` });
			return Response.json({ ok: true });
		}
		if (req.method === "POST" && path === "/api/notices/reopen") {
			events.push({ target: "notices", text: `reopen ${JSON.stringify(await req.json())}` });
			return Response.json({ reopened: [], unread: 0 });
		}
		if (req.method === "POST" && /^\/api\/drafts\/[A-Za-z0-9._-]+\/files$/.test(path)) {
			events.push({ target: `draft:${path.split("/")[3]}`, text: JSON.stringify(await req.json()) });
			return Response.json({ ok: true });
		}
		if (req.method === "PATCH" && /^\/api\/watches\/[a-z0-9-]+\/settings$/.test(path)) {
			events.push({ target: `settings:${path.split("/")[3]}`, text: JSON.stringify(((await req.json()) as { values: unknown }).values) });
			return Response.json({ ok: true });
		}
		if (req.method === "GET" && /^\/api\/projects\/[^/]+\/delete-plan$/.test(path)) return Response.json({ channel: decodeURIComponent(path.split("/")[3]!), name: "유튜브", monitors: [], logins: [], notices: 2, messages: 0, running: [], archive: "/data/archive" });
		if (req.method === "DELETE" && /^\/api\/projects\/[^/]+$/.test(path)) {
			events.push({ target: `project:${decodeURIComponent(path.split("/")[3]!)}`, text: JSON.stringify(await req.json()) });
			return Response.json({ ok: true, channel: decodeURIComponent(path.split("/")[3]!), name: "유튜브" });
		}
		if (req.method === "PATCH" && /^\/api\/integrations\/[a-z0-9-]+\/settings$/.test(path)) {
			events.push({ target: `app:${path.split("/")[3]}`, text: JSON.stringify(((await req.json()) as { values: unknown }).values) });
			return Response.json({ ok: true });
		}
		if (req.method === "POST" && path === "/api/apps") {
			events.push({ target: "app:new", text: JSON.stringify(await req.json()) });
			return Response.json({ ok: true, id: "mail-2" });
		}
		if (req.method === "DELETE" && /^\/api\/apps\/[a-z0-9-]+$/.test(path)) {
			events.push({ target: `app:${path.split("/")[3]}`, text: `delete${new URL(req.url).search}` });
			return Response.json({ ok: true });
		}
		if (req.method === "POST" && /^\/api\/mail\/[^/]+\/action$/.test(path)) {
			events.push({ target: `mail-action:${decodeURIComponent(path.split("/")[3]!)}`, text: JSON.stringify(await req.json()) });
			return Response.json({ ok: true, synced: false });
		}
		if (req.method === "POST" && path === "/api/mail/actions") {
			events.push({ target: "mail-actions", text: JSON.stringify(await req.json()) });
			return Response.json({ ok: true, results: [] });
		}
		if (path === "/api/monitors") return Response.json({ items: [{ name: `${name} 감시`, kind: "watch" }] });
		if (path === "/api/notices") return Response.json({ items: [{ id: `n-${name}`, title: `${name} 알림`, read: false }, ...notes], unread: 1 + notes.length });
		if (path === "/api/integrations") return Response.json({ items: [{ key: "mail", unread: events.length }] });
		if (path === "/api/conversations") {
			const last = events.at(-1);
			return Response.json({ items: [{ target: "lane:work", last: null }, { target: "mail:inbox", last: last ? { text: last.text, ...(last.via ? { via: last.via } : {}) } : null }, { target: "kakao:room", last: null }] });
		}
		return new Response("not found", { status: 404 });
	};
	const computers: Computer[] = [{ name, url: self, self: true }, { name: otherName, url: other, self: false }];
	const mon = createPeerMonitor({ name: () => name, local, localHeaders: { "x-dotz-token": HUB_TOKEN }, computers: async () => computers, fetch: netFetch, now: () => clock, token: () => TOKEN, timeoutMs: 20, log: m => logs.push(m) });
	const handle = async (req: Request): Promise<Response> => {
		if (checkPeer(req, TOKEN) === "denied") return new Response("forbidden", { status: 403 });
		return (await mon.route(req, new URL(req.url))) ?? local(req);
	};
	const g: Gateway = { name, mon, handle, events, uploads, notes, sends, logs, down: false, hang: false, statuses: [], seen: [] };
	nodes.set(self, g);
	return g;
}
const pair = () => {
	nodes.clear();
	return { A: gateway("노트북", URL_A, URL_B, "맥미니"), B: gateway("맥미니", URL_B, URL_A, "노트북") };
};
const req = (path: string, init: RequestInit = {}) => new Request(`${URL_A}${path}`, init);

test("a peer snapshot carries the run state of that gateway's mail conversations", async () => {
	const runs = { "mail:k1": { kind: "working", detail: "흐름도 그리기" } };
	const mon = createPeerMonitor({ name: () => "맥미니", local: async () => Response.json({}), computers: async () => [], runs: () => runs });
	expect((await mon.snapshot()).runs).toEqual(runs);
	const plain = createPeerMonitor({ name: () => "맥미니", local: async () => Response.json({}), computers: async () => [] });
	expect((await plain.snapshot()).runs).toBeUndefined();
});

test("a peer snapshot carries that gateway's own bot name, so its items are labeled with it on the computer that shows them", async () => {
	const mon = createPeerMonitor({ name: () => "맥북", bot: () => "맥북봇", local: async () => Response.json({}), computers: async () => [] });
	expect(await mon.snapshot()).toMatchObject({ name: "맥북", bot: "맥북봇" });
	const plain = createPeerMonitor({ name: () => "맥북", local: async () => Response.json({}), computers: async () => [] });
	expect((await plain.snapshot()).bot).toBeUndefined();
});

test("merge: the peer's items come with its name, mail and kakao rows only, and this gateway's own list stays local", async () => {
	const { A, B } = pair();
	const merged = await A.mon.peerMonitoring();
	expect(merged).toHaveLength(1);
	const [m] = merged;
	expect(m).toMatchObject({ name: "맥미니", url: URL_B, online: true, stale: false });
	expect(m!.items!.name).toBe("맥미니");
	expect(m!.items!.monitors).toEqual([{ name: "맥미니 감시", kind: "watch" }]);
	expect(m!.items!.conversations.map(c => (c as { target: string }).target)).toEqual(["mail:inbox", "kakao:room"]);
	const own = await A.mon.snapshot();
	expect(own.monitors).toEqual([{ name: "노트북 감시", kind: "watch" }]);
	expect(JSON.stringify(own)).not.toContain("맥미니");
	expect(B.mon).toBeDefined();
});

// A page read of the merged 모니터링 answers with what the peer says now: a change its stream already reported (invalidatePeer, started but not
// finished) and a cache past its 20 s interval are both read before the answer, so a decision answered on the other computer is not drawn open
// here for another interval.
test("the peer's change reaches the answer: a refresh in flight and a stale cache are both read first", async () => {
	const { A, B } = pair();
	const first = (await A.mon.peerMonitoring())[0]!;
	expect(first.items!.notices).toHaveLength(1);

	B.notes.push({ id: "n-answer", title: "answered: 보내지 않기" });
	A.mon.invalidatePeer(URL_B);   // the peer's stream reported the change: the read runs now
	const inFlight = (await A.mon.peerMonitoring())[0]!;
	expect((inFlight.items!.notices as Array<{ id: string }>).map(n => n.id)).toEqual(["n-맥미니", "n-answer"]);
	expect(inFlight.items!.rev).not.toBe(first.items!.rev);

	B.notes.push({ id: "n-later", title: "answered later" });
	clock += 21_000;   // the cache is past its interval: this answer must carry the read, not just start it
	const later = (await A.mon.peerMonitoring())[0]!;
	expect((later.items!.notices as Array<{ id: string }>).map(n => n.id)).toEqual(["n-맥미니", "n-answer", "n-later"]);
});

test("a peer that is down: offline, answered within the timeout budget, cached items kept as stale", async () => {
	const { A, B } = pair();
	B.hang = true;
	const first = await A.mon.peerMonitoring();
	expect(first).toEqual([{ name: "맥미니", url: URL_B, online: false, stale: false, items: null }]);

	B.hang = false;
	clock += 21_000;
	await A.mon.peerMonitoring();
	await A.mon.idle();
	const up = (await A.mon.peerMonitoring())[0]!;
	expect(up.online).toBe(true);
	const items = up.items;

	B.down = true;
	A.mon.invalidatePeer(URL_B);
	await A.mon.idle();
	const down = (await A.mon.peerMonitoring())[0]!;
	expect(down).toMatchObject({ online: false, stale: true });
	expect(down.items).toBe(items);
});

test("ETag: an unchanged peer answers 304 and the cached snapshot object is kept", async () => {
	const { A, B } = pair();
	const first = (await A.mon.peerMonitoring())[0]!.items!;
	expect(B.statuses).toEqual([200]);
	A.mon.invalidatePeer(URL_B);
	await A.mon.idle();
	expect(B.seen.at(-1)!.headers.get("if-none-match")).toBe(`"${first.rev}"`);
	expect(B.statuses).toEqual([200, 304]);
	const second = (await A.mon.peerMonitoring())[0]!;
	expect(second.items).toBe(first);
	expect(second.online).toBe(true);
	const direct = await B.handle(new Request(`${URL_B}/api/peer/monitoring`, { headers: { "x-dotz-peer": TOKEN, "tailscale-user-login": LOGIN, "if-none-match": "W/\"" + first.rev + "\"" } }));
	expect(direct.status).toBe(304);
});

test("no token: the peer is read with the four plain reads, without the peer header, and actions are refused", async () => {
	const { A, B } = pair();
	const quiet = createPeerMonitor({ name: () => "x", local: async () => new Response("no"), computers: async () => [{ name: "맥미니", url: URL_B, self: false }], fetch: netFetch, token: () => undefined, now: () => clock });
	const [v] = await quiet.peerMonitoring();
	expect(v).toMatchObject({ name: "맥미니", online: true, stale: false });
	expect(v!.items!.monitors).toEqual([{ name: "맥미니 감시", kind: "watch" }]);
	expect(B.seen.map(r => new URL(r.url).pathname).sort()).toEqual(["/api/conversations", "/api/integrations", "/api/monitors", "/api/notices"]);
	expect(B.seen.every(r => r.headers.get("x-dotz-peer") === null)).toBe(true);
	const act = await quiet.route(new Request(`${URL_A}/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", body: "{}" }), new URL(`${URL_A}/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`));
	expect(act!.status).toBe(503);
	expect(A.name).toBe("노트북");
});

test("an older peer without /api/peer/monitoring (404) is read with the plain reads", async () => {
	const { A, B } = pair();
	const inner = B.handle;
	B.handle = async r => (new URL(r.url).pathname === "/api/peer/monitoring" ? new Response("not found", { status: 404 }) : inner(r));
	const [v] = await A.mon.peerMonitoring();
	expect(v).toMatchObject({ name: "맥미니", online: true });
	expect(v!.items!.notices).toEqual([{ id: "n-맥미니", title: "맥미니 알림", read: false }]);
	expect(v!.items!.conversations.map(c => (c as { target: string }).target)).toEqual(["mail:inbox", "kakao:room"]);
});

test("checkPeer gates", () => {
	const headers = (h: Record<string, string>) => ({ headers: h });
	const good = { "x-dotz-peer": TOKEN, "tailscale-user-login": LOGIN };
	const get = (path: string, h: Record<string, string>, method = "GET") => new Request(`${URL_A}${path}`, { method, ...headers(h) });
	expect(checkPeer(get("/api/notices", {}), TOKEN)).toBe("none");
	expect(checkPeer(get("/api/peer/monitoring", good), TOKEN)).toBe("ok");
	expect(checkPeer(get("/api/peer/act", good, "POST"), TOKEN)).toBe("ok");
	expect(checkPeer(get("/api/peer/monitoring", good), peerToken("/nonexistent/peer-token"))).toBe("denied");
	expect(checkPeer(get("/api/peer/monitoring", { ...good, "x-dotz-peer": "w".repeat(24) }), TOKEN)).toBe("denied");
	expect(checkPeer(get("/api/peer/monitoring", { "x-dotz-peer": TOKEN }), TOKEN)).toBe("denied");
	expect(checkPeer(get("/api/message", good, "POST"), TOKEN)).toBe("denied");
	expect(checkPeer(get("/api/state", good), TOKEN)).toBe("denied");
});

test("proxy: only known peers, only the peer lists", async () => {
	const { A, B } = pair();
	const through = (pc: string, p: string, method = "GET", body?: object) =>
		A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(pc)}&p=${encodeURIComponent(p)}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }));
	expect((await through("https://evil.example.test", "/api/notices")).status).toBe(400);
	expect((await through(URL_A, "/api/notices")).status).toBe(400);
	expect((await through(URL_B, "/api/state")).status).toBe(400);
	expect((await through(URL_B, "//evil.example.test/api/notices")).status).toBe(400);
	expect((await through(URL_B, "/api/message", "POST", { text: "x" })).status).toBe(400);
	expect(B.seen).toHaveLength(0);
	const ok = await through(URL_B, "/api/notices");
	expect(ok.status).toBe(200);
	expect(ok.headers.get("content-type")).toContain("json");
	expect(((await ok.json()) as { unread: number }).unread).toBe(1);
	B.down = true;
	const gone = await through(URL_B, "/api/notices");
	expect(gone.status).toBe(502);
	expect(await gone.json()).toEqual({ error: "연결 안 됨" });
});

test("an answer from the other computer carries the label the owner saw, so the owner's gateway can refuse a card that changed", async () => {
	const { A, B } = pair();
	await A.mon.peerMonitoring();
	const r = await A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", body: JSON.stringify({ action: "answer", args: { id: "n1", n: 4, label: "이대로 보내기" } }) }));
	expect(r.status).toBe(200);
	expect(B.events.map(e => [e.target, JSON.parse(e.text).label])).toEqual([["/api/notices/n1/answer", "이대로 보내기"]]);
});

// qa-clean-3 M1: the forward carries the hub token to pass the local checks, but it is the owner's own act: never read as an agent's (which may
// only revise), and the 보내기 keeps the hash of the version his page showed.
test("the owner's answer and reply act from the other computer are his, not an agent's, and the answer keeps the page's hash", async () => {
	const { A, B } = pair();
	await A.mon.peerMonitoring();
	readAs.length = 0;
	const act = (body: object) => A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", body: JSON.stringify(body) }));
	expect((await act({ action: "answer", args: { id: "n1", n: 1, label: "보내기", hash: "h-shown" } })).status).toBe(200);
	expect((await act({ action: "reply", args: { ref: "RAAAAAA", action: "send", hash: "h-shown" } })).status).toBe(200);
	expect(B.events.map(e => [e.target, JSON.parse(e.text).hash])).toEqual([["/api/notices/n1/answer", "h-shown"], ["/api/reply/act", "h-shown"]]);
	expect(readAs).toEqual([{ agent: false, surface: "peer" }, { agent: false, surface: "peer" }]);
	// The same hub token on a request nobody forwarded is an agent's.
	const own = new Request("http://local/api/reply/act", { method: "POST", headers: { "x-dotz-token": HUB_TOKEN } });
	expect([agentCall(own, "none"), actSurface(own, "none")]).toEqual([true, "web"]);
});

test("a forwarded message is recorded once on the owner with via, and shows once in the sender's merged view", async () => {
	const { A, B } = pair();
	await A.mon.peerMonitoring();
	const sent = await A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", body: JSON.stringify({ action: "message", args: { target: "mail:inbox", text: "알겠습니다" }, from: "spoofed" }) }));
	expect(sent.status).toBe(200);
	expect(B.events).toEqual([{ target: "mail:inbox", text: "알겠습니다", via: "노트북" }]);
	expect(A.events).toEqual([]);
	A.mon.invalidatePeer(URL_B);
	await A.mon.idle();
	const view = (await A.mon.peerMonitoring())[0]!.items!;
	const rows = view.conversations.filter(c => (c as { target: string }).target === "mail:inbox") as Array<{ last: { text: string; via: string } }>;
	expect(rows).toHaveLength(1);
	expect(rows[0]!.last).toEqual({ text: "알겠습니다", via: "노트북" });
});

test("a file attached to a peer's conversation is uploaded to that peer, and the message carries the peer's own paths", async () => {
	const { A, B } = pair();
	const act = (b: object) => A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", body: JSON.stringify(b) }));
	const bytes = new TextEncoder().encode("<html>흐름도</html>");
	const up = await act({ action: "upload", args: { files: [{ name: "흐름도.html", type: "text/html", data: Buffer.from(bytes).toString("base64") }] } });
	expect(up.status).toBe(200);
	const { files } = (await up.json()) as { files: Array<{ path: string; name: string; size: number }> };
	expect(files.map(({ path, name, size }) => ({ path, name, size }))).toEqual([{ path: "/맥미니/uploads/흐름도.html", name: "흐름도.html", size: bytes.length }]);
	expect(files[0]!.type).toStartWith("text/html");
	expect(B.uploads.get(files[0]!.path)).toEqual(bytes);
	expect(A.uploads.size).toBe(0);
	const sent = await act({ action: "message", args: { target: "mail:inbox", text: "이걸로 다시 보내놓", files } });
	expect(sent.status).toBe(200);
	expect(B.events).toEqual([{ target: "mail:inbox", text: "이걸로 다시 보내놓", via: "노트북", files }]);
	// A path of the sending computer is refused there, never forwarded as text without its file.
	const foreign = await act({ action: "message", args: { target: "mail:inbox", text: "x", files: [{ path: "/노트북/uploads/a.html", name: "a.html" }] } });
	expect(foreign.status).toBe(400);
	expect(B.events).toHaveLength(1);
	expect((await act({ action: "upload", args: { files: [] } })).status).toBe(400);
	expect((await act({ action: "upload", args: { files: [{ name: "a" }] } })).status).toBe(400);
	// The bubble's chip reads the file back through the proxy: /api/peer/file is on the peer read list (this fake has no such GET: 404, not 400).
	expect((await A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent(`/api/peer/file?path=${encodeURIComponent(files[0]!.path)}`)}`))).status).toBe(404);
	expect(checkPeer(new Request(`${URL_B}/api/peer/file?path=x`, { headers: { "x-dotz-peer": TOKEN, "tailscale-user-login": LOGIN } }), TOKEN)).toBe("ok");
	expect(checkPeer(new Request(`${URL_B}/api/file?path=x`, { headers: { "x-dotz-peer": TOKEN, "tailscale-user-login": LOGIN } }), TOKEN)).toBe("denied");
});

test("act: unknown action, unknown target and a missing sender are refused", async () => {
	const { B } = pair();
	const act = (b: object) => B.handle(new Request(`${URL_B}/api/peer/act`, { method: "POST", headers: { "x-dotz-peer": TOKEN, "tailscale-user-login": LOGIN }, body: JSON.stringify(b) }));
	expect((await act({ action: "rm", args: {}, from: "노트북" })).status).toBe(400);
	expect((await act({ action: "message", args: { target: "kakao:room", text: "hi" }, from: "노트북" })).status).toBe(400);
	expect((await act({ action: "message", args: { target: "mail:inbox", text: "hi" } })).status).toBe(400);
	expect(B.events).toEqual([]);
});

test("a monitor settings change from a peer is a plain PATCH on the owner, once; its settings read is a proxied GET", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const r = await A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "watch", args: { name: "disk-check", op: "settings", values: { every_minutes: 30 } } }) }));
	expect(r.status).toBe(200);
	expect(B.events).toEqual([{ target: "settings:disk-check", text: JSON.stringify({ every_minutes: 30 }) }]);
	expect(A.events).toEqual([]);
	const read = await A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/watches/disk-check/settings")}`));
	expect(read.status).toBe(404);   // allowed through to B (this fake has no such route); a path outside the peer read list would be 400
});

test("an app instance's rename, create and delete from a peer are the owner's own plain calls, once each", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const act = (args: object) => A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "app", args }) }));
	expect((await act({ op: "settings", app: "mail-2", values: { label: "개인" } })).status).toBe(200);
	expect((await act({ op: "create", app: "mail", label: "개인", filter: { conv: ["mail:naver-"] } })).status).toBe(200);
	expect((await act({ op: "delete", app: "mail-2", deleteData: true })).status).toBe(200);
	expect((await act({ op: "delete", app: "mail-3" })).status).toBe(200);
	expect(B.events).toEqual([
		{ target: "app:mail-2", text: JSON.stringify({ label: "개인" }) },
		{ target: "app:new", text: JSON.stringify({ app: "mail", label: "개인", filter: { conv: ["mail:naver-"] } }) },
		{ target: "app:mail-2", text: "delete?data=1" },
		{ target: "app:mail-3", text: "delete" },
	]);
	expect(A.events).toEqual([]);
	expect((await act({ op: "rm", app: "mail-2" })).status).toBe(400);
});

test("mail-action and mail-actions from a peer forward to that gateway's mail action routes, once each", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const post = (action: string, args: object) => A.handle(req(p, { method: "POST", body: JSON.stringify({ action, args }) }));
	expect((await post("mail-action", { key: "m1", action: "trash", mark: "msg-1" })).status).toBe(200);
	expect((await post("mail-actions", { keys: ["m2", "m3"], action: "read" })).status).toBe(200);
	expect(B.events).toEqual([
		{ target: "mail-action:m1", text: JSON.stringify({ action: "trash", mark: "msg-1" }) },
		{ target: "mail-actions", text: JSON.stringify({ keys: ["m2", "m3"], action: "read" }) },
	]);
	expect(A.events).toEqual([]);
	expect((await post("mail-action", { key: "m1" })).status).toBe(400);
	expect((await post("mail-actions", { keys: "m1", action: "trash" })).status).toBe(400);
});

test("a KakaoTalk reply from a peer runs on the owner's own kakao send route, once", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const r = await A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "kakao", args: { op: "send", chatId: "123", text: "네" } }) }));
	expect(r.status).toBe(200);
	expect(B.events).toEqual([{ target: "kakao:123", text: "네" }]);
	expect(A.events).toEqual([]);
	expect((await A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "kakao", args: { op: "rm", chatId: "123" } }) }))).status).toBe(400);
});

test("지켜보기 / 자동 초안 of a peer's KakaoTalk room is the owner's own room PUT, once each", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const act = (args: object) => A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "kakao", args }) }));
	expect((await act({ op: "room", chatId: "123", watched: true })).status).toBe(200);
	expect((await act({ op: "room", chatId: "123", autoDraft: false })).status).toBe(200);
	expect(B.events).toEqual([{ target: "kakao:123", text: `room ${JSON.stringify({ watched: true })}` }, { target: "kakao:123", text: `room ${JSON.stringify({ autoDraft: false })}` }]);
	expect(A.events).toEqual([]);
	expect((await act({ op: "room" })).status).toBe(400);
});

test("되돌리기 of a peer's draft answered 보내지 않기 reopens that notice on its owner, once", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	expect((await A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "notice", args: { op: "reopen", id: "d1" } }) }))).status).toBe(200);
	expect(B.events).toEqual([{ target: "notices", text: `reopen ${JSON.stringify({ ids: ["d1"] })}` }]);
	expect(A.events).toEqual([]);
});

test("a project delete from a peer reads its plan and runs the owner's own DELETE route, once", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const post = (args: object) => A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "project", args }) }));
	const plan = await post({ op: "delete-plan", key: "ch:77" });
	expect(plan.status).toBe(200);
	expect(await plan.json()).toMatchObject({ channel: "ch:77", notices: 2 });
	expect(B.events).toEqual([]);
	const r = await post({ op: "delete", key: "ch:77", archive: false });
	expect(r.status).toBe(200);
	expect(B.events).toEqual([{ target: "project:ch:77", text: JSON.stringify({ archive: false }) }]);
	expect(A.events).toEqual([]);
	expect((await post({ op: "delete" })).status).toBe(400);
	expect((await post({ op: "rm", key: "ch:77" })).status).toBe(400);
});

test("a message to a peer's monitor conversation is forwarded as the settings target of that watch, with who asked", async () => {
	const { A, B } = pair();
	const pc = encodeURIComponent(URL_B), p = encodeURIComponent("/api/peer/act");
	const r = await A.handle(req(`/api/peer/proxy?pc=${pc}&p=${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "message", args: { target: "settings:w:login-boutique-com", text: "다시 로그인해 줘" } }) }));
	expect(r.status).toBe(200);
	expect(B.events).toEqual([{ target: "settings:w:login-boutique-com", text: "다시 로그인해 줘", via: "노트북" }]);
	expect(A.events).toEqual([]);
});

test("a message to a peer's quick chat is forwarded as the quick conversation of that gateway", async () => {
	const { A, B } = pair();
	const pc = encodeURIComponent(URL_B), p = encodeURIComponent("/api/peer/act");
	const r = await A.handle(req(`/api/peer/proxy?pc=${pc}&p=${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "message", args: { target: "quick", text: "이것만 봐 줘" } }) }));
	expect(r.status).toBe(200);
	expect(B.events).toEqual([{ target: "quick", text: "이것만 봐 줘", via: "노트북" }]);
});

test("a message to a project target of a peer never carries a monitor name; a settings conversation target ignores it", async () => {
	const { A, B } = pair();
	const pc = encodeURIComponent(URL_B), p = encodeURIComponent("/api/peer/act");
	const post = (body: unknown) => A.handle(req(`/api/peer/proxy?pc=${pc}&p=${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
	expect((await post({ action: "message", args: { target: "ch:1500000000003290227", settings: "w:login-boutique-com", text: "원인 찾아 줘" } })).status).toBe(200);
	expect(B.events).toEqual([{ target: "ch:1500000000003290227", text: "원인 찾아 줘", via: "노트북" }]);
	expect((await post({ action: "message", args: { target: "settings:w:login-boutique-com", settings: "w:other", text: "x" } })).status).toBe(200);
	expect(B.events[1]).toEqual({ target: "settings:w:login-boutique-com", text: "x", via: "노트북" });
});

test("a peer's mail draft gets and loses files through the owner's own draft files route, once; the file list is a proxied GET", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const act = (args: object) => A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "draft-files", args }) }));
	expect((await act({ ref: "RPEER0001", library: "문서/달빛정원_공유용.pdf" })).status).toBe(200);
	expect((await act({ ref: "RPEER0001", name: "견적.pdf", data: "JVBERg==" })).status).toBe(200);
	expect((await act({ ref: "RPEER0001", remove: 0, name: "견적.pdf", size: 5 })).status).toBe(200);
	expect((await act({ remove: 0 })).status).toBe(400);
	expect(B.events).toEqual([
		{ target: "draft:RPEER0001", text: JSON.stringify({ library: "문서/달빛정원_공유용.pdf" }) },
		{ target: "draft:RPEER0001", text: JSON.stringify({ name: "견적.pdf", data: "JVBERg==" }) },
		{ target: "draft:RPEER0001", text: JSON.stringify({ remove: 0, name: "견적.pdf", size: 5 }) },
	]);
	expect(A.events).toEqual([]);
	const read = await A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/drafts/RPEER0001/files")}`));
	expect(read.status).toBe(404);   // allowed through to B (this fake has no such GET); a path outside the peer read list would be 400
	const lib = await A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/drafts/RPEER0001/library?q=ost")}`));
	expect(lib.status).toBe(404);
});

test("a peer's comment request and read run on its owner's comment routes, once each; a draft's own actions are not comment ops any more", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const act = (action: string, args: object) => A.handle(req(p, { method: "POST", body: JSON.stringify({ action, args }) }));
	for (const a of [{ op: "draft", commentId: "cm:youtube:c1" }, { op: "read", source: "youtube", thread: "v1" }]) expect((await act("comments", a)).status).toBe(200);
	expect(B.events.map(e => e.text)).toEqual(["/api/comments/comment/cm%3Ayoutube%3Ac1/draft {}", "/api/comments/thread/youtube/v1/read {}"]);
	expect(A.events).toEqual([]);
	for (const a of [{ op: "draft-send", code: "D1" }, { op: "send-retry", id: "send:cm:1" }]) expect((await act("comments", a)).status).toBe(400);
	for (const a of [{ op: "draft-restore", code: "K1" }, { op: "send-retry", chatId: "123", sendId: "S1" }]) expect((await act("kakao", a)).status).toBe(400);
	expect((await act("approvals", { op: "retry", items: [] })).status).toBe(400);
	expect(B.events).toHaveLength(2);
});

test("handoff: B gets the owner's words and note as a chat message from A, then A's chat shows B's ack", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const r = await A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "handoff", args: { owner_words: "맥미니에서 이어서 해", note: "branch feat/x pushed; next: bun test", id: "h1" }, from: "spoofed" }) }));
	expect(r.status).toBe(200);
	expect(await r.json()).toEqual({ ok: true, id: "h1", ack: true });
	expect(B.events).toHaveLength(1);
	expect(B.events[0]!.via).toBe("노트북");
	expect(B.events[0]!.text).toStartWith("[peer handoff from 노트북 id=h1]");
	expect(B.events[0]!.text).toContain("Owner's words (verbatim):\n맥미니에서 이어서 해");
	expect(B.events[0]!.text).toContain("Handoff note:\nbranch feat/x pushed; next: bun test");
	await B.mon.idle();
	expect(A.sends).toHaveLength(1);
	expect(A.sends[0]).toMatchObject({ target: "chat", session: "main" });
	expect(A.sends[0]!.text).toContain("맥미니");
	expect(A.sends[0]!.text).toContain("id h1");
	expect(B.sends).toEqual([]);
	// no id given: one is generated
	const g = await A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "handoff", args: { owner_words: "넘겨서 작업해", note: "n" } }) }));
	const { id } = (await g.json()) as { id: string };
	expect(id).toMatch(/^[0-9a-f]{8}$/);
	await B.mon.idle();
	expect(A.sends[1]!.text).toContain(`id ${id}`);
});

test("handoff: owner_words and note are both required, nothing is delivered and no ack goes back", async () => {
	const { A, B } = pair();
	const p = `/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`;
	const go = (args: object) => A.handle(req(p, { method: "POST", body: JSON.stringify({ action: "handoff", args }) }));
	expect((await go({ note: "n" })).status).toBe(400);
	expect((await go({ owner_words: "넘겨", note: "  " })).status).toBe(400);
	expect((await go({ owner_words: "넘겨" })).status).toBe(400);
	expect((await go({ owner_words: "x".repeat(2001), note: "n" })).status).toBe(400);
	expect((await go({ owner_words: "넘겨", note: "n", id: "bad id" })).status).toBe(400);
	await B.mon.idle();
	expect(B.events).toEqual([]);
	expect(A.sends).toEqual([]);
	expect(A.seen).toHaveLength(0);
});

test("handoff-ack without an id is refused", async () => {
	const { A } = pair();
	const act = (args: object) => A.handle(new Request(`${URL_A}/api/peer/act`, { method: "POST", headers: { "x-dotz-peer": TOKEN, "tailscale-user-login": LOGIN }, body: JSON.stringify({ action: "handoff-ack", args, from: "맥미니" }) }));
	expect((await act({})).status).toBe(400);
	expect(A.sends).toEqual([]);
	expect((await act({ id: "h1" })).status).toBe(200);
	expect(A.sends).toHaveLength(1);
});

test("handoff from a sender that is not a known computer is delivered, with no ack call and no throw", async () => {
	const { A, B } = pair();
	const r = await B.handle(new Request(`${URL_B}/api/peer/act`, { method: "POST", headers: { "x-dotz-peer": TOKEN, "tailscale-user-login": LOGIN }, body: JSON.stringify({ action: "handoff", args: { owner_words: "넘겨", note: "n", id: "h9" }, from: "낯선PC" }) }));
	expect(r.status).toBe(200);
	await B.mon.idle();
	expect(B.events).toHaveLength(1);
	expect(B.events[0]!.via).toBe("낯선PC");
	expect(A.seen).toHaveLength(0);
	expect(A.sends).toEqual([]);
	expect(B.logs).toHaveLength(1);
});

test("a reply card's action on a peer's item is forwarded to that gateway's /api/reply/act with the same body", async () => {
	const { A, B } = pair();
	await A.mon.peerMonitoring();
	const args = { ref: "RA00001", action: "revise", change: "좀 더 짧게" };
	const r = await A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", body: JSON.stringify({ action: "reply", args }) }));
	expect(r.status).toBe(200);
	expect(B.events.filter(e => e.target === "/api/reply/act").map(e => JSON.parse(e.text))).toEqual([args]);
});

test("the snapshot carries the reply queue when the gateway has it, and leaves it out on an older one", async () => {
	const local = (queue: boolean) => async (r: Request) => (new URL(r.url).pathname === "/api/reply/queue" ? (queue ? Response.json({ items: [{ ref: "RA00002" }] }) : new Response("", { status: 404 })) : Response.json({}));
	const withQueue = await createPeerMonitor({ name: () => "맥미니", local: local(true), computers: async () => [] }).snapshot();
	const older = await createPeerMonitor({ name: () => "맥미니", local: local(false), computers: async () => [] }).snapshot();
	expect(withQueue.reply).toEqual({ items: [{ ref: "RA00002" }] });
	expect(older.reply).toBeUndefined();
	expect(older.name).toBe("맥미니");
});

// qa-clean-4 N1: an agent on this computer (its own hub token: the dotz_peer tool, a curl) that posts the proxy stays an agent's call on the other
// computer, so that gateway's send routes refuse it; only the owner's own page makes a forward his word there.
test("an agent's call through the proxy is an agent's on the other computer, never the owner's word", async () => {
	const { A, B } = pair();
	await A.mon.peerMonitoring();
	readAs.length = 0;
	const agent = (body: object) => A.handle(req(`/api/peer/proxy?pc=${encodeURIComponent(URL_B)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", headers: { "x-dotz-token": HUB_TOKEN }, body: JSON.stringify(body) }));
	expect((await agent({ action: "reply", args: { ref: "RAAAAAA", action: "send" } })).status).toBe(200);
	expect((await agent({ action: "answer", args: { id: "n1", n: 1, label: "보내기", agent: false }, agent: false })).status).toBe(200);
	expect(readAs).toEqual([{ agent: true, surface: "web" }, { agent: true, surface: "web" }]);
});

// qa-clean-5 N7/N8: /api/peer/act posted on this computer with its own hub token, or by a peer that does not say `agent: false` (an older
// computer, a string), is an agent's call: the owner's word comes only from his page through the other computer's proxy.
test("a peer act is the owner's only from a paired computer that says no agent asked", async () => {
	const { B } = pair();
	readAs.length = 0;
	const post = (headers: Record<string, string>, body: object) => B.handle(new Request(`${URL_B}/api/peer/act`, { method: "POST", headers, body: JSON.stringify({ action: "reply", args: { ref: "RAAAAAA", action: "send" }, from: "노트북", ...body }) }));
	const peer = { "x-dotz-peer": TOKEN, "tailscale-user-login": LOGIN };
	for (const [headers, body] of [[{ "x-dotz-token": HUB_TOKEN }, { agent: false }], [peer, {}], [peer, { agent: "false" }], [peer, { agent: true }], [peer, { agent: false }]] as const) expect((await post(headers, body)).status).toBe(200);
	expect(readAs.map(r => r.agent)).toEqual([true, true, true, true, false]);
});

test("snapshot rev changes with reply queue changes and new peer/act routes forward kakao send-delete, draft intent/known, comments source fields, and mail-compose", async () => {
	let items = [{ ref: "RA1", body: "a" }];
	const localMonitor = createPeerMonitor({
		name: () => "맥미니",
		local: async r => (new URL(r.url).pathname === "/api/reply/queue" ? Response.json({ items }) : Response.json({})),
		computers: async () => [],
	});
	const rev1 = (await localMonitor.snapshot()).rev;
	items = [{ ref: "RA1", body: "b" }];
	const rev2 = (await localMonitor.snapshot()).rev;
	expect(rev2).not.toBe(rev1);

	const { A, B } = pair();
	// Extend B's fake handler to record DELETE /send/:id and POST /api/mail/compose alongside existing routes
	const bExtra: Array<{ method: string; path: string; body?: unknown }> = [];
	const origB = gateway;
	expect(origB).toBeDefined();
	const customLocal = async (r: Request): Promise<Response> => {
		const url = new URL(r.url);
		const text = r.method === "GET" || r.method === "DELETE" ? undefined : await r.text();
		bExtra.push({ method: r.method, path: url.pathname, ...(text ? { body: JSON.parse(text) } : {}) });
		if (r.method === "PUT" && url.pathname.startsWith("/api/comments/sources/")) return Response.json({ ok: true });
		if (r.method === "POST" && url.pathname === "/api/mail/compose") return Response.json({ ok: true });
		if (r.method === "DELETE" && url.pathname.startsWith("/api/kakao/chat/")) return Response.json({ ok: true });
		return Response.json({});
	};
	nodes.clear();
	const peerBUrl = "https://b2.example.test";
	const monA = createPeerMonitor({
		name: () => "노트북",
		local: async () => Response.json({}),
		computers: async () => [{ name: "노트북", url: URL_A, self: true }, { name: "맥미니", url: peerBUrl, self: false }],
		fetch: netFetch,
		token: () => TOKEN,
	});
	const monB = createPeerMonitor({
		name: () => "맥미니",
		local: customLocal,
		computers: async () => [{ name: "맥미니", url: peerBUrl, self: true }, { name: "노트북", url: URL_A, self: false }],
		fetch: netFetch,
		token: () => TOKEN,
	});
	const wrap = (mon: PeerMonitor, fn: (r: Request) => Promise<Response>, name: string): Gateway => ({
		name, mon, events: [], uploads: new Map(), notes: [], sends: [], logs: [], down: false, hang: false, statuses: [], seen: [],
		handle: async r => (checkPeer(r, TOKEN) === "denied" ? new Response("forbidden", { status: 403 }) : ((await mon.route(r, new URL(r.url))) ?? fn(r))),
	});
	nodes.set(URL_A, wrap(monA, async () => Response.json({}), "노트북"));
	nodes.set(peerBUrl, wrap(monB, customLocal, "맥미니"));
	const gA = nodes.get(URL_A)!;
	const fwd = (action: string, args: object) =>
		gA.handle(new Request(`${URL_A}/api/peer/proxy?pc=${encodeURIComponent(peerBUrl)}&p=${encodeURIComponent("/api/peer/act")}`, { method: "POST", body: JSON.stringify({ action, args }) }));

	expect((await fwd("kakao", { op: "send-delete", chatId: "100", sendId: "s-1" })).status).toBe(200);
	expect((await fwd("kakao", { op: "draft", chatId: "100", intent: "감사 인사", known: true })).status).toBe(200);
	expect((await fwd("comments", { op: "source", key: "yt", watch: ["*"], autoDraft: true, autoMail: true, mailApp: "mail-a", template: { reply: "hi" } })).status).toBe(200);
	expect((await fwd("mail-compose", { app: "mail", to: "kim@example.com", subject: "안내", body: "본문", from: "spoofed", agent: true, ignored: 1 })).status).toBe(200);
	expect(bExtra).toEqual([
		{ method: "DELETE", path: "/api/kakao/chat/100/send/s-1" },
		{ method: "POST", path: "/api/kakao/chat/100/draft", body: { intent: "감사 인사", known: true } },
		{ method: "PUT", path: "/api/comments/sources/yt", body: { watch: ["*"], autoDraft: true, autoMail: true, mailApp: "mail-a", template: { reply: "hi" } } },
		{ method: "POST", path: "/api/mail/compose", body: { app: "mail", to: "kim@example.com", subject: "안내", body: "본문" } },
	]);
	void A;
	void B;
});
