// Two real gateways that only a JANDI room joins, for hub/relay-pair-e2e.test.ts: 컴퓨터A (the relayed one) and 컴퓨터B (whose web app is open), each
// `bun hub/main.ts` in its own temp data dir and home, and one fake JANDI both post to and read. No agent runs on either; what A has is seeded on disk.
// The browser enters B the way it does over `tailscale serve`: a proxy that sends this node's tailnet name and the owner's login.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const REPO = process.env.RELAY_PAIR_REPO ?? join(import.meta.dir, "..", "..");
const TEAM = 7, ROOM = 100, STATUS_ROOM = 200, ME = 11, BOT = 22, OWNER = "owner@example.test";
/** The gateways' timers of one second to three minutes run this many times faster (relay-pair-shim.ts); their clocks do not. */
export const SPEED = 20;

/** `from`: who wrote it, the owner unless a test says otherwise. */
export type RoomLine = { id: number; room: number; body: string; at: number; from?: number };
export type FakeJandi = ReturnType<typeof fakeJandi>;
/** The part of JANDI the self chat uses: a token, the two rooms, their messages, a post. */
export function fakeJandi() {
	const lines: RoomLine[] = [], waiting = new Set<() => void>();
	/** `lost`: a post is accepted and never reaches the other computer. `held`: it reaches it once release() is called. */
	const state = { lost: false, down: false, held: false }, kept: Array<{ room: number; body: string }> = [];
	const add = (room: number, body: string) => void lines.push({ id: (lines.at(-1)?.id ?? 1000) + 1, room, body, at: Date.now() });
	const release = () => {
		state.held = false;
		for (const k of kept.splice(0)) add(k.room, k.body);
	};
	const record = (m: RoomLine) => ({ id: m.id, fromEntity: m.from ?? ME, time: m.at, message: { content: { body: m.body } } });
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const u = new URL(req.url), p = u.pathname;
			if (state.down) return new Response(null, { status: 503 });
			if (p === "/inner-api/token") return Response.json({ access_token: "at", expires_in: 43200 });
			const room = Number(/\/rooms\/(\d+)/.exec(p)?.[1]);
			if (p.startsWith("/room-api/")) return Response.json(room === ROOM ? { id: ROOM, type: "chat", companionId: BOT, members: [ME, BOT] } : { id: STATUS_ROOM, type: "privateGroup", members: [ME] });
			if (!p.endsWith("/messages")) return new Response(null, { status: 404 });
			if (req.method === "POST") {
				const { text } = (await req.json()) as { text: string };
				if (state.held) kept.push({ room, body: text });
				else if (!state.lost) add(room, text);
				for (const look of [...waiting]) look();
				return Response.json({ ok: true });
			}
			const after = Number(u.searchParams.get("linkId") ?? 0), count = Number(u.searchParams.get("count") ?? 100);
			const mine = lines.filter(m => m.room === room && m.id > after);
			return Response.json({ lastLinkId: lines.filter(m => m.room === room).at(-1)?.id ?? 1000, records: (after ? mine.slice(0, count) : mine.slice(-count)).map(record).reverse() });
		},
	});
	/** Resolves once a line from number `from` on passes `ok`. */
	const line = (ok: (body: string) => boolean, what: string, from = 0, ms = 15_000): Promise<void> =>
		new Promise((resolve, reject) => {
			const look = () => {
				if (!lines.slice(from).some(l => ok(l.body))) return;
				waiting.delete(look);
				resolve();
			};
			waiting.add(look);
			AbortSignal.timeout(ms).addEventListener("abort", () => reject(new Error(`no line: ${what}\n${lines.slice(-6).map(l => l.body.slice(0, 160)).join("\n")}`)));
			look();
		});
	/** A line put into the chat room by hand: `mine` as the owner's, else as the JANDI bot's. */
	const say = (body: string, mine = true) => void lines.push({ id: (lines.at(-1)?.id ?? 1000) + 1, room: ROOM, body, at: Date.now(), ...(mine ? {} : { from: BOT }) });
	return { lines, line, say, state, release, url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
}

const freePort = (): number => {
	const s = Bun.serve({ port: 0, fetch: () => new Response() });
	const port = s.port!;
	s.stop(true);
	return port;
};
const put = (file: string, value: unknown, mode = 0o600) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`, { mode });
};

export type Gateway = { name: string; data: string; token: string; base: string; api: <T = any>(path: string, init?: RequestInit) => Promise<T>; log: () => Promise<string>; stop: () => Promise<void> };

/** One gateway of the pair. `seed` writes its data dir before it starts. */
export async function startGateway(o: { name: string; jandi: FakeJandi; selfChat: object; seed?: (data: string) => void; /** Its sessions run hub/test/relay-pair-agent.ts. */ agent?: boolean }): Promise<Gateway> {
	const tmp = mkdtempSync(join(tmpdir(), "dotz-relay-pair-"));
	const home = join(tmp, "home"), data = join(tmp, "data"), bin = join(tmp, "bin"), port = freePort(), token = crypto.randomUUID();
	mkdirSync(home, { recursive: true });
	put(join(bin, "tailscale"), `#!/bin/sh\necho '{"BackendState":"Running","Self":{"DNSName":"${o.name}.example.test.","HostName":"${o.name}","Online":true},"Peer":{}}'\n`, 0o755);
	put(join(data, "secrets", "hub-token"), token);
	put(join(data, "secrets", "jandi-session"), { refresh_token: "rt" });
	put(join(data, "config.json"), {
		identity: { name: o.name, language: "ko", timezone: "Asia/Seoul" },
		web: { port, tailscale_https_port: 0, allow_logins: [OWNER], peer_discovery: false, machine_name: o.name },
		zele: { enabled: false }, omp_update: { mode: "off" }, self_update: { auto_check: false }, ...(o.agent ? { lanes: { runtime: "pair", min_free_disk_gb: 0 } } : {}),
	});
	put(join(data, "messengers", "jandi.json"), {
		enabled: true, listen: { host: "127.0.0.1", port: 0 }, rooms: [{ id: "main", name: "main", kind: "main", outgoing_token: "t", incoming_url: "" }],
		self_chat: { enabled: true, team_id: TEAM, room_id: ROOM, member_id: ME, bot_id: BOT, status_room_id: STATUS_ROOM, interval_ms: 2000, ...o.selfChat },
	});
	o.seed?.(data);
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(DOTZ|OMO|PI)_/.test(k) && k !== "NODE_ENV") env[k] = v;
	Object.assign(env, {
		HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, DOTZ_DIR: data, DOTZ_PORT: String(port), DOTZ_HARNESS: "none", DOTZ_NO_ORCHESTRATOR: "1", DOTZ_DRY_RUN: "1",
		DOTZ_OMO: join(tmp, "no-omo"), DOTZ_OMP: join(tmp, "no-omp"), DOTZ_AGY: join(tmp, "no-agy"), DOTZ_AGY_PLUGIN_DIR: join(tmp, "agy-plugin"),
		OMO_CODING_AGENT_DIR: join(tmp, "omo-agent"), OMO_USER_CONFIG: join(tmp, "omo-home", "omo.json"), RELAY_PAIR_JANDI: o.jandi.url, RELAY_PAIR_SPEED: String(SPEED),
	});
	const out = join(tmp, "gateway.out");
	const proc = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "relay-pair-shim.ts"), ...(o.agent ? ["--preload", join(import.meta.dir, "relay-pair-agent.ts")] : []), "hub/main.ts"], { cwd: REPO, env, stdin: "ignore", stdout: Bun.file(out), stderr: Bun.file(out) });
	const base = `http://127.0.0.1:${port}`;
	const log = async () => `${await Bun.file(out).text().catch(() => "")}\n${await Bun.file(join(data, "hub.log")).text().catch(() => "")}`;
	const stop = async () => {
		proc.kill("SIGKILL");
		await proc.exited;
		rmSync(tmp, { recursive: true, force: true });
	};
	const api = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
		const r = await fetch(base + path, { ...init, headers: { "x-dotz-token": token, ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers } });
		if (!r.ok) throw new Error(`${o.name} ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
		return (await r.json()) as T;
	};
	for (let i = 0; ; i++) {
		if (await fetch(`${base}/api/health`, { headers: { "x-dotz-token": token } }).then(r => r.ok, () => false)) break;
		if (proc.exitCode !== null || i > 300) {
			const text = await log();
			await stop();
			throw new Error(`gateway ${o.name} did not start:\n${text.slice(-3000)}`);
		}
		await Bun.sleep(100);
	}
	return { name: o.name, data, token, base, api, log, stop };
}

/** What the browser opens: `gw` behind the tailnet identity. `seen` lists every request that reached it. */
export function tailnetProxy(gw: Gateway) {
	const seen: string[] = [], slow: { path?: string; until?: Promise<void> } = {};
	const server = Bun.serve({
		port: 0,
		idleTimeout: 0,
		async fetch(req) {
			const u = new URL(req.url), headers = new Headers(req.headers);
			seen.push(`${req.method} ${u.pathname}`);
			if (u.pathname === slow.path) await slow.until;
			headers.set("host", `${gw.name}.example.test`);
			headers.set("tailscale-user-login", OWNER);
			return fetch(gw.base + u.pathname + u.search, { method: req.method, headers, body: req.body, redirect: "manual", signal: req.signal, decompress: false }).catch(() => new Response(null, { status: 502 }));   // the gateway stopped before the page did
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, seen, slow, stop: () => server.stop(true) };
}

/** 컴퓨터A's projects: work channels with nothing in them, folders only pinned, folders only a session worked in, and one channel with a session. */
export function seedProjects(data: string, n: { channel: number; pinned: number; session: number }): void {
	const work = Object.fromEntries(Array.from({ length: n.channel }, (_, i) => [String(900001 + i), `채널 프로젝트 ${i + 1}`]));
	put(join(data, "channels.json"), { guild: "", work, local: Object.keys(work), homes: {}, lanes: {}, ...(n.channel > 1 ? { threads: { "910001": { parent: "900002", name: "가격 조사" } } } : {}) });
	const projects = Array.from({ length: n.pinned }, (_, i) => ({ name: `고정 폴더 ${i + 1}`, path: `/srv/relay-pair/pinned-${i + 1}`, note: "폴더만 고정했어요" }));
	put(join(data, "custom", "pins.json"), { projects, links: [], routines: [] });
	const lane = (name: string, cwd: string, extra: object = {}) =>
		put(join(data, "lanes", name, "lane.json"), { name, title: `${name} 세션`, cwd, model: "acme/one", workerModel: "acme/one", status: "exited", startedAt: new Date(Date.now() - 3600_000).toISOString(), reports: 1, ...extra });
	for (let i = 1; i <= n.session; i++) lane(`solo-${i}`, `/srv/relay-pair/worked-${i}`);
	if (n.channel) lane("homed-1", "/srv/relay-pair/homed", { home: "900001" });
	const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
	const said = [{ ts: at(70), kind: "lane_message", lane: "homed-1", source: "web", text: "이 폴더를 정리해 주세요" }, { ts: at(61), kind: "lane_report", lane: "homed-1", source: "homed-1", text: "[done] 예전에 끝낸 정리예요" }];
	if (n.channel) put(join(data, "inbox.jsonl"), said.map(e => `${JSON.stringify(e)}\n`).join(""));
}

export const SELF_CHAT_A = { keyword: "pca", reply_prefix: "[pca]", share_status: true };
export const SELF_CHAT_B = { keyword: "pcb", reply_prefix: "[pcb]", peers: [{ name: "컴퓨터A", keyword: "pca", reply_prefix: "[pca]" }] };
