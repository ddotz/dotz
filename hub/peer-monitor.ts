// The merged 모니터링 across gateways (docs/peer-monitoring.md). Four routes, one cache:
//   GET  /api/peer/monitoring     this gateway's snapshot {name, rev, monitors, notices, integrations, available (the apps switched off there), conversations}, ETag = rev
//   GET  /api/monitoring/peers    every other gateway's snapshot from the cache: [{name, url, online, stale, items}]
//   GET|POST /api/peer/proxy      the page's way to a peer (pc must be a known peer origin; GET only the peer read list, POST only /api/peer/act)
//   POST /api/peer/act            an action forwarded here; it runs through this gateway's own handlers, so the owner's web and history show it
// A peer is read at most once per 20 s (If-None-Match), and again when hub/peer-stream.ts reports a change (invalidatePeer). A page request waits
// only for a read it needs: one it triggers (a cache older than 20 s) or one already running after a peer's change (bounded by the 2.5 s fetch
// timeout, all peers in parallel), so a decision answered on the other computer never shows stale here for the next interval.
// Everything outside (fetch, computers, clock, token, the local handler) is injected, so tests run two gateways in one process.
import { peerFetch } from "./tailnet-fetch.ts";
import { createHash } from "node:crypto";
import { peerHeaders, peerTokenFor } from "./peer-auth.ts";
import { createPeerAct, createPeerProxy } from "./peer-monitor-act.ts";
import { createPairer, type PairResult } from "./peer-pair.ts";
import { knownComputers } from "./peers.ts";
import { json } from "./routes-util.ts";
import { ownerForward } from "./entry-check.ts";
import type { FleetLaunch } from "./fleet-launch.ts";
import type { RunState } from "./runstate.ts";

export type Computer = { name: string; url: string; self: boolean };
// `orchestrator`: that gateway's bot status ("rate-limited" = paused; pauseKind "owner" = login/billing), for the composer's status line.
// It is part of the rev, so a change of pause reaches a peer holding the older snapshot.
export type OrchestratorPause = { status: string; pauseKind: string; pauseCause?: "auth" | "billing"; pauseProvider?: string };
// `runs`: the run state of that gateway's mail conversations (`mail:<key>`), so a mail opened here shows what its bot is doing there.
// `reply`: that gateway's one reply queue (GET /api/reply/queue items); an older peer leaves it out.
// `bot`: that gateway's own bot name, so its items name their main chat after it on the computer that shows them (never that computer's bot).
export type Snapshot = { name: string; bot?: string; rev: string; monitors: unknown[]; notices: unknown[]; integrations: unknown[]; available: unknown[]; conversations: unknown[]; orchestrator?: OrchestratorPause; runs?: Record<string, unknown>; reply?: { items: unknown[] } };
export type PeerView = { name: string; url: string; online: boolean; stale: boolean; items: Snapshot | null };
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export type MonitorDeps = {
	name: () => string;                                       // this gateway's machine name
	bot?: () => string;                                       // this gateway's bot name (config NAME)
	local: (req: Request) => Promise<Response>;               // this gateway's own handler chain (the same one the web app talks to)
	localHeaders?: Record<string, string>;                    // what makes a local request pass the owner check
	orchestrator?: () => OrchestratorPause;                   // this gateway's orchestrator status, read when the snapshot is built
	runs?: () => Record<string, RunState>;                    // the run state of this gateway's conversations; the snapshot carries its mail conversations'
	computers?: () => Promise<Computer[]>;
	fetch?: Fetcher;
	now?: () => number;
	token?: (peerUrl: string) => string | undefined;          // what to send to that peer: its own pair token, else the shared one
	pair?: (peerUrl: string, force?: boolean) => Promise<PairResult>;  // asks the peer for a pair token (hub/peer-pair.ts)
	timeoutMs?: number;
	postTimeoutMs?: number;
	refreshMs?: number;
	log?: (message: string) => void;                          // where a failed handoff ack is noted (never thrown)
	launch?: Pick<FleetLaunch, "receive" | "receiveReport">;   // `launch` and `lane-report` actions (hub/fleet-launch.ts, docs/fleet.md)
};

const GET_MS = 2500;
const POST_MS = 15_000;
const REFRESH_MS = 20_000;
const LOCAL = "http://local";

const isConv = (c: unknown) => /^(mail|kakao):/.test(String((c as { target?: unknown })?.target ?? ""));

type Entry = { computer: Computer; items: Snapshot | null; online: boolean; at: number };
export type PeerMonitor = {
	snapshot: () => Promise<Snapshot>;
	peerMonitoring: () => Promise<PeerView[]>;
	invalidatePeer: (url: string) => void;
	idle: () => Promise<void>;
	route: (req: Request, url: URL) => Promise<Response | undefined>;
	/** The owner's own act from his other computer, run through this gateway's handlers. */
	ask: (method: string, path: string, data?: unknown) => Promise<Response>;
	runs: () => Record<string, RunState>;
};

export function createPeerMonitor(deps: MonitorDeps): PeerMonitor {
	const f: Fetcher = deps.fetch ?? ((u, init) => peerFetch(u, init));
	const now = deps.now ?? Date.now;
	const token = deps.token ?? peerTokenFor;
	const computers = deps.computers ?? knownComputers;
	const pair = deps.pair ?? createPairer({ fetch: f, selfUrl: async () => (await computers()).find(c => c.self)?.url });
	const getMs = deps.timeoutMs ?? GET_MS;
	const postMs = deps.postTimeoutMs ?? POST_MS;
	const refreshMs = deps.refreshMs ?? REFRESH_MS;
	const cache = new Map<string, Entry>();
	const inflight = new Map<string, Promise<void>>();
	const dirty = new Set<string>();
	const acks = new Set<Promise<void>>();   // handoff acks on their way back to the sender (idle() waits for them)
	const log = deps.log ?? (() => {});

	// A forward is the owner's own act from his other computer (marked so the local routes never take it for an agent's hub-token call), unless the
	// other computer says an agent asked there (`owner` false): then it stays a hub-token call here too, and every send route refuses it.
	const ask = (method: string, path: string, data?: unknown, login?: string, owner = true) => {
		const r = new Request(`${LOCAL}${path}`, {
			method,
			headers: { ...deps.localHeaders, ...(login ? { "tailscale-user-login": login } : {}), ...(data === undefined ? {} : { "content-type": "application/json" }) },
			...(data === undefined ? {} : { body: JSON.stringify(data) }),
		});
		return deps.local(owner ? ownerForward(r) : r);
	};
	const read = async (path: string): Promise<any> => (await ask("GET", path)).json();

	const PARTS = ["/api/monitors", "/api/notices?limit=100", "/api/integrations", "/api/conversations?all=1"];
	const build = (name: string, [m, n, i, c]: any[], bot?: string, reply?: { items: unknown[] }): Snapshot => {
		const part = { name, ...(bot ? { bot } : {}), monitors: m?.items ?? [], notices: n?.items ?? [], integrations: i?.items ?? [], available: i?.available ?? [], conversations: (c?.items ?? []).filter(isConv), ...(deps.orchestrator ? { orchestrator: deps.orchestrator() } : {}), ...(deps.runs ? { runs: Object.fromEntries(Object.entries(deps.runs()).filter(([k]) => k.startsWith("mail:"))) } : {}), ...(reply ? { reply } : {}) };
		return { ...part, rev: createHash("sha1").update(JSON.stringify(part)).digest("hex").slice(0, 12) };
	};
	// The one reply queue (hub/reply-wire.ts GET /api/reply/queue) is optional: a handler without it (or one that fails) leaves `reply` out instead of failing the snapshot.
	const queue = async (): Promise<{ items: unknown[] } | undefined> => { try { const r = await ask("GET", "/api/reply/queue"); if (!r.ok) return undefined; const b = (await r.json()) as { items?: unknown }; return Array.isArray(b.items) ? { items: b.items } : undefined; } catch { return undefined; } };
	const snapshot = async (): Promise<Snapshot> => { const [parts, q] = await Promise.all([Promise.all(PARTS.map(read)), queue()]); return build(deps.name(), parts, deps.bot?.(), q); };

	// An older peer (404 on /api/peer/monitoring) or no shared token here: the four plain reads, which the peer allows through the owner's
	// tailnet identity like the computer switcher's reads. Read-only: forwarded actions always need the token.
	async function legacy(e: Entry, h: Record<string, string>): Promise<Snapshot> {
		const parts = await Promise.all(PARTS.map(async p => {
			const r = await f(`${e.computer.url}${p}`, { headers: h, signal: AbortSignal.timeout(getMs), redirect: "manual" });
			if (!r.ok) throw new Error(`HTTP ${r.status}`);
			return r.json();
		}));
		return build(e.computer.name, parts);
	}

	// One read of a peer. Never throws: any failure leaves the last items in place and marks the peer offline.
	async function load(e: Entry): Promise<void> {
		const url = e.computer.url;
		try {
			let h = peerHeaders(token(url));
			if (!h) {
				await pair(url);
				h = peerHeaders(token(url));
			}
			if (!h) {
				e.items = await legacy(e, {});
				e.online = true;
				e.at = now();
				return;
			}
			const read = (hh: Record<string, string>) => f(`${url}/api/peer/monitoring`, { headers: { ...hh, ...(e.items ? { "if-none-match": `"${e.items.rev}"` } : {}) }, signal: AbortSignal.timeout(getMs), redirect: "manual" });
			let r = await read(h);
			if (r.status === 403 && (await pair(url, true)).ok) {
				h = peerHeaders(token(url)) ?? h;
				r = await read(h);
			}
			if (r.status === 304 && e.items) e.online = true;
			else if (r.ok) {
				const s = (await r.json()) as Snapshot;
				if (!s || typeof s !== "object" || typeof s.rev !== "string") throw new Error("not a snapshot");
				e.items = s;
				e.online = true;
			} else if (r.status === 404) {
				const s = await legacy(e, h);
				if (s.rev !== e.items?.rev) e.items = s;
				e.online = true;
			} else throw new Error(`HTTP ${r.status}`);
		} catch {
			e.online = false;
		}
		e.at = now();
	}
	function refresh(e: Entry): Promise<void> {
		const url = e.computer.url;
		const running = inflight.get(url);
		if (running) { dirty.add(url); return running; }
		const p = load(e).finally(() => {
			inflight.delete(url);
			if (dirty.delete(url) && cache.get(url) === e) void refresh(e);
		});
		inflight.set(url, p);
		return p;
	}

	async function peerMonitoring(): Promise<PeerView[]> {
		const others = (await computers()).filter(c => !c.self);
		for (const url of cache.keys()) if (!others.some(c => c.url === url)) cache.delete(url);
		const pending: Promise<void>[] = [];
		for (const c of others) {
			let e = cache.get(c.url);
			if (!e) {
				e = { computer: c, items: null, online: false, at: 0 };
				cache.set(c.url, e);
				pending.push(refresh(e));
			} else {
				e.computer = c;
				if (now() - e.at >= refreshMs) pending.push(refresh(e));
				else { const running = inflight.get(c.url); if (running) pending.push(running); }
			}
		}
		await Promise.all(pending);
		return others.map(c => {
			const e = cache.get(c.url)!;
			return { name: c.name, url: c.url, online: e.online, stale: !e.online && e.items !== null, items: e.items };
		});
	}

	function invalidatePeer(url: string): void {
		const e = cache.get(url);
		if (e) void refresh(e);
	}

	const etagMatch = (header: string | null, rev: string) => !!header && header.split(",").some(t => t.trim().replace(/^W\//, "").replace(/"/g, "") === rev);

	const proxy = createPeerProxy({
		name: deps.name,
		computers,
		fetch: f,
		token,
		pair,
		getMs,
		postMs,
		refreshTarget: async url => {
			const e = cache.get(url);
			if (!e) return;
			await refresh(e);
			await inflight.get(url);
		},
	});

	const act = createPeerAct({
		name: deps.name,
		local: deps.local,
		localHeaders: deps.localHeaders,
		ask,
		computers,
		fetch: f,
		token,
		pair,
		postMs,
		log,
		launch: deps.launch,
		acks,
	});

	async function route(req: Request, url: URL): Promise<Response | undefined> {
		const get = req.method === "GET" || req.method === "HEAD";
		if (get && url.pathname === "/api/peer/monitoring") {
			const s = await snapshot();
			const headers = { ETag: `"${s.rev}"` };
			return etagMatch(req.headers.get("if-none-match"), s.rev) ? new Response(null, { status: 304, headers }) : Response.json(s, { headers });
		}
		if (get && url.pathname === "/api/monitoring/peers") return json(await peerMonitoring());
		if (url.pathname === "/api/peer/proxy" && (req.method === "GET" || req.method === "HEAD" || req.method === "POST")) return proxy(req, url);
		if (req.method === "POST" && url.pathname === "/api/peer/act") return act(req);
		return undefined;
	}

	async function idle(): Promise<void> {
		while (inflight.size || acks.size) await Promise.all([...inflight.values(), ...acks]);
	}

	return { snapshot, peerMonitoring, invalidatePeer, idle, route, ask: (method, path, data) => ask(method, path, data), runs: () => deps.runs?.() ?? {} };
}

// The running gateway's monitor (set by routes.ts); hub/peer-stream.ts calls invalidatePeer when it forwards a peer's counts.
let active: PeerMonitor | undefined;
export const activatePeerMonitor = (m: PeerMonitor): void => { active = m; };
export const invalidatePeer = (url: string): void => active?.invalidatePeer(url);
/** This gateway's own handlers for the owner's act that came another way than HTTP (hub/relay-live-source.ts). */
export function localPeer(): Pick<PeerMonitor, "ask" | "runs"> {
	if (!active) throw new Error("the gateway has not started");
	return active;
}
