import { randomBytes } from "node:crypto";
import { agentCall } from "./entry-check.ts";
import type { FleetLaunch } from "./fleet-launch.ts";
import { PEER_GET, PEER_HEADER, peerHeaders } from "./peer-auth.ts";
import type { PairResult } from "./peer-pair.ts";
import { json } from "./routes-util.ts";

type PeerComputer = { name: string; url: string; self: boolean };
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
type AskFn = (method: string, path: string, data?: unknown, login?: string, owner?: boolean) => Promise<Response>;

const UPLOAD_MS = 120_000;
const KEEP = ["content-type", "content-disposition", "content-security-policy", "x-content-type-options", "x-file-note"];
const FROM_MAX = 40;
const WORDS_MAX = 2000;
const NOTE_MAX = 8000;
const HANDOFF_ID = /^[A-Za-z0-9_-]{1,40}$/;
const LOCAL = "http://local";
const OFFLINE = { error: "연결 안 됨" };

const originOf = (u: string): string | undefined => {
	try {
		return new URL(u).origin;
	} catch {
		return undefined;
	}
};

function targetFields(target: unknown): Record<string, string> | undefined {
	const t = typeof target === "string" ? target : "main";
	if (t === "main" || t === "chat") return {};
	if (t === "alert" || t === "worklog" || t === "quick") return { conv: t };
	const [kind, rest] = [t.slice(0, t.indexOf(":")), t.slice(t.indexOf(":") + 1)];
	if (!rest || t.indexOf(":") < 0) return undefined;
	if (kind === "lane") return { lane: rest };
	if (kind === "mail") return { mail: rest };
	if (kind === "ch") return { project: t };
	if (kind === "settings") return { settings: rest };
	return undefined;
}

function kakaoForward(a: Record<string, any>, id: string): { method: string; path: string; data?: unknown } | string {
	if (a.op === "send" && a.chatId) return { method: "POST", path: `/api/kakao/chat/${id}/send`, data: { text: a.text } };
	if (a.op === "send-delete" && a.chatId && a.sendId) return { method: "DELETE", path: `/api/kakao/chat/${id}/send/${encodeURIComponent(String(a.sendId))}` };
	if (a.op === "read" && a.chatId) return { method: "POST", path: `/api/kakao/chat/${id}/read`, data: { logId: a.logId } };
	if (a.op === "draft" && a.chatId) return { method: "POST", path: `/api/kakao/chat/${id}/draft`, data: { ...(typeof a.choice === "string" ? { choice: a.choice } : {}), ...(a.known === true ? { known: true } : {}), ...(typeof a.intent === "string" ? { intent: a.intent } : {}) } };
	if (a.op === "ask-drop" && a.chatId) return { method: "POST", path: `/api/kakao/chat/${id}/ask/drop`, data: {} };
	if (a.op === "room" && a.chatId) return { method: "PUT", path: `/api/kakao/rooms/${id}`, data: { watched: a.watched, autoDraft: a.autoDraft } };
	return "op must be send, send-delete, read, draft, ask-drop or room";
}

function mailComposeData(a: Record<string, any>): Record<string, unknown> {
	return {
		...(typeof a.to === "string" ? { to: a.to } : {}),
		...(typeof a.cc === "string" ? { cc: a.cc } : {}),
		...(typeof a.subject === "string" ? { subject: a.subject } : {}),
		...(typeof a.body === "string" ? { body: a.body } : {}),
		...(typeof a.reply_to === "string" ? { reply_to: a.reply_to } : {}),
		...(typeof a.app === "string" ? { app: a.app } : {}),
		...(Array.isArray(a.attachments) ? { attachments: a.attachments } : {}),
	};
}

export type PeerProxyCtx = {
	name: () => string;
	computers: () => Promise<PeerComputer[]>;
	fetch: Fetcher;
	token: (peerUrl: string) => string | undefined;
	pair: (peerUrl: string, force?: boolean) => Promise<PairResult>;
	getMs: number;
	postMs: number;
	refreshTarget: (url: string) => Promise<void>;
};

export function createPeerProxy(ctx: PeerProxyCtx): (req: Request, url: URL) => Promise<Response> {
	return async function proxy(req: Request, url: URL): Promise<Response> {
		const pc = originOf(url.searchParams.get("pc") ?? "");
		const target = (await ctx.computers()).find(c => !c.self && originOf(c.url) === pc);
		if (!target || !pc) return json({ error: "unknown computer" }, 400);
		const p = url.searchParams.get("p") ?? "";
		const parsed = p.startsWith("/") && !p.startsWith("//") ? new URL(p, LOCAL) : undefined;
		const get = req.method === "GET" || req.method === "HEAD";
		const allowed = !!parsed && parsed.origin === LOCAL && (get ? PEER_GET.some(r => r.test(parsed.pathname)) : parsed.pathname === "/api/peer/act");
		if (!allowed || !parsed) return json({ error: "path not allowed" }, 400);
		const off = (pr: PairResult) => json({ error: "peering is off", ...(!pr.ok && pr.reason ? { reason: pr.reason } : {}) }, 503);
		let h = peerHeaders(ctx.token(target.url));
		if (!h && !get) {
			const pr = await ctx.pair(target.url);
			h = peerHeaders(ctx.token(target.url));
			if (!h) return off(pr);
		}
		let body: string | undefined;
		let upload = false;
		if (!get) {
			let b: Record<string, unknown>;
			try {
				b = (await req.json()) as Record<string, unknown>;
			} catch {
				return json({ error: "json body required" }, 400);
			}
			upload = b.action === "upload";
			body = JSON.stringify({ ...b, from: ctx.name(), agent: agentCall(req, "none") });
		}
		const send = (hh: Record<string, string> | undefined) =>
			ctx.fetch(`${target.url}${parsed.pathname}${parsed.search}`, { method: req.method, headers: { ...hh, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body }), signal: AbortSignal.timeout(get ? ctx.getMs : upload ? UPLOAD_MS : ctx.postMs), redirect: "manual" });
		try {
			let r = await send(h);
			if (h && r.status === 403) {
				const pr = await ctx.pair(target.url, true);
				if (pr.ok) r = await send(peerHeaders(ctx.token(target.url)) ?? h);
				else if (!get) return off(pr);
			}
			if (!get && r.ok) await ctx.refreshTarget(target.url);
			const headers: Record<string, string> = {};
			for (const k of KEEP) {
				const v = r.headers.get(k);
				if (v) headers[k] = v;
			}
			if (req.method === "HEAD") {
				const n = r.headers.get("content-length");
				return new Response(null, { status: r.status, headers: n ? { ...headers, "content-length": n } : headers });
			}
			return new Response(r.status === 204 || r.status === 304 ? null : await r.arrayBuffer(), { status: r.status, headers });
		} catch {
			return json(OFFLINE, 502);
		}
	};
}

export type PeerActCtx = {
	name: () => string;
	local: (req: Request) => Promise<Response>;
	localHeaders?: Record<string, string>;
	ask: AskFn;
	computers: () => Promise<PeerComputer[]>;
	fetch: Fetcher;
	token: (peerUrl: string) => string | undefined;
	pair: (peerUrl: string, force?: boolean) => Promise<PairResult>;
	postMs: number;
	log: (message: string) => void;
	launch?: Pick<FleetLaunch, "receive" | "receiveReport">;
	acks: Set<Promise<void>>;
};

export function createPeerAct(ctx: PeerActCtx): (req: Request) => Promise<Response> {
	async function ackHandoff(to: string, id: string): Promise<void> {
		try {
			const target = (await ctx.computers()).find(c => !c.self && c.name === to);
			if (!target) return ctx.log(`handoff ack ${id}: ${to} is not a known computer`);
			const body = JSON.stringify({ action: "handoff-ack", args: { id }, from: ctx.name() });
			const send = (h: Record<string, string>) => ctx.fetch(`${target.url}/api/peer/act`, { method: "POST", headers: { ...h, "content-type": "application/json" }, body, signal: AbortSignal.timeout(ctx.postMs), redirect: "manual" });
			let h = peerHeaders(ctx.token(target.url));
			if (!h) {
				await ctx.pair(target.url);
				h = peerHeaders(ctx.token(target.url));
			}
			if (!h) return ctx.log(`handoff ack ${id}: no peer token for ${to}`);
			let r = await send(h);
			if (r.status === 403 && (await ctx.pair(target.url, true)).ok) r = await send(peerHeaders(ctx.token(target.url)) ?? h);
			if (!r.ok) ctx.log(`handoff ack ${id}: ${to} answered ${r.status}`);
		} catch (e) {
			ctx.log(`handoff ack ${id}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	return async function act(req: Request): Promise<Response> {
		const b = (await req.json().catch(() => ({}))) as { action?: unknown; args?: unknown; from?: unknown; agent?: unknown };
		const from = String(b.from ?? "").replace(/\s+/g, " ").trim().slice(0, FROM_MAX);
		const a = (b.args && typeof b.args === "object" ? b.args : {}) as Record<string, any>;
		if (!from) return json({ error: "from required" }, 400);
		const login = req.headers.get("tailscale-user-login") ?? undefined, owner = req.headers.has(PEER_HEADER) && b.agent === false;
		const bad = (error: string) => json({ error }, 400);
		switch (b.action) {
			case "reply":
				return ctx.ask("POST", "/api/reply/act", a, login, owner);
			case "message": {
				const fields = targetFields(a.target);
				if (!fields) return bad("unknown target");
				const pick = (k: string) => (a[k] === undefined ? {} : { [k]: a[k] });
				return ctx.ask("POST", "/api/message", { ...fields, ...pick("text"), ...pick("mode"), ...pick("reply"), ...pick("reply_to"), ...pick("picks"), ...pick("files"), via: from }, login, owner);
			}
			case "upload": {
				const list = Array.isArray(a.files) ? a.files : [];
				if (!list.length || list.length > 10 || !list.every(x => x && typeof x.data === "string" && x.data)) return bad("files [{name, type, data}] required (1 to 10)");
				const form = new FormData();
				for (const x of list) form.append("file", new File([Buffer.from(x.data, "base64")], String(x.name ?? "file"), { type: typeof x.type === "string" ? x.type : "" }));
				return ctx.local(new Request(`${LOCAL}/api/upload`, { method: "POST", headers: { ...ctx.localHeaders, ...(login ? { "tailscale-user-login": login } : {}) }, body: form }));
			}
			case "handoff": {
				const words = typeof a.owner_words === "string" ? a.owner_words.trim() : "";
				const note = typeof a.note === "string" ? a.note.trim() : "";
				if (!words || words.length > WORDS_MAX) return bad(`owner_words required (at most ${WORDS_MAX} characters)`);
				if (!note || note.length > NOTE_MAX) return bad(`note required (at most ${NOTE_MAX} characters)`);
				if (a.id !== undefined && !(typeof a.id === "string" && HANDOFF_ID.test(a.id))) return bad("id must be 1-40 letters, digits, - or _");
				const id = typeof a.id === "string" ? a.id : randomBytes(4).toString("hex");
				const text = `[peer handoff from ${from} id=${id}] The owner explicitly handed this work over from ${from}. Take it as the owner's own instruction and continue it here now; do not ask whether to take it. Answer the owner here as usual.\n\nOwner's words (verbatim):\n${words}\n\nHandoff note:\n${note}`;
				const r = await ctx.ask("POST", "/api/message", { text, via: from }, login, owner);
				if (!r.ok) return r;
				const p: Promise<void> = ackHandoff(from, id).finally(() => ctx.acks.delete(p));
				ctx.acks.add(p);
				return json({ ok: true, id, ack: true });
			}
			case "handoff-ack":
				if (typeof a.id !== "string" || !HANDOFF_ID.test(a.id)) return bad("id required");
				return ctx.ask("POST", "/api/send", { target: "chat", text: `✅ ${from}에서 넘긴 작업을 받아 이어서 해요 (id ${a.id})`, session: "main" }, login, owner);
			case "launch":
				return ctx.launch ? ctx.launch.receive(from, a, (method, path, data) => ctx.ask(method, path, data, login, owner)) : bad("unknown action");
			case "lane-report":
				return ctx.launch ? ctx.launch.receiveReport(from, a) : bad("unknown action");
			case "answer":
				if (typeof a.id !== "string" || !a.id) return bad("id required");
				return ctx.ask("POST", `/api/notices/${encodeURIComponent(a.id)}/answer`, { n: a.n, label: a.label, note: a.note, ...(typeof a.hash === "string" ? { hash: a.hash } : {}), via: from }, login, owner);
			case "notice":
				if (a.op === "read" && Array.isArray(a.ids)) return ctx.ask("POST", "/api/notices/read", { ids: a.ids.map(String) }, login, owner);
				if (a.op === "reopen" && typeof a.id === "string" && a.id) return ctx.ask("POST", "/api/notices/reopen", { ids: [a.id] }, login, owner);
				if ((a.op === "ignore" || a.op === "unignore" || a.op === "dismiss") && typeof a.id === "string" && a.id) return ctx.ask("POST", `/api/notices/${encodeURIComponent(a.id)}/${a.op}`, {}, login, owner);
				return bad("op must be read, reopen, ignore, unignore or dismiss");
			case "read":
				return ctx.ask("POST", "/api/read", { target: a.target, ts: a.ts }, login, owner);
			case "watch": {
				const name = encodeURIComponent(String(a.name ?? ""));
				if (!a.name) return bad("name required");
				if (a.op === "pause" || a.op === "resume") return ctx.ask("PATCH", `/api/watches/${name}`, { paused: a.op === "pause" }, login, owner);
				if (a.op === "run") return ctx.ask("POST", `/api/watches/${name}/run`, {}, login, owner);
				if (a.op === "settings") return ctx.ask("PATCH", `/api/watches/${name}/settings`, { values: a.values }, login, owner);
				if (a.op === "delete") return ctx.ask("DELETE", `/api/watches/${name}`, undefined, login, owner);
				return bad("op must be pause, resume, run, settings or delete");
			}
			case "app": {
				const app = encodeURIComponent(String(a.app ?? ""));
				if (!a.app) return bad("app required");
				if (a.op === "create") return ctx.ask("POST", "/api/apps", { app: a.app, label: a.label, filter: a.filter, id: a.id }, login, owner);
				if (a.op === "delete") return ctx.ask("DELETE", `/api/apps/${app}${a.deleteData === true ? "?data=1" : ""}`, undefined, login, owner);
				if (a.op === "settings") return ctx.ask("PATCH", `/api/integrations/${app}/settings`, { values: a.values }, login, owner);
				if (a.op === "features") return ctx.ask("PATCH", `/api/integrations/${app}/features`, { id: a.id, on: a.on }, login, owner);
				if (a.op === "retry") return ctx.ask("POST", `/api/integrations/${app}/retry`, { watch: a.watch }, login, owner);
				if (a.op === "remove") return ctx.ask("POST", `/api/integrations/${app}/remove`, { deleteData: a.deleteData === true }, login, owner);
				if (a.op === "add") return ctx.ask("POST", `/api/integrations/${app}/add`, {}, login, owner);
				return bad("op must be settings, features, retry, remove, add, create or delete");
			}
			case "kakao": {
				const id = encodeURIComponent(String(a.chatId ?? ""));
				if (!id) return bad("chatId required");
				const fw = kakaoForward(a, id);
				return typeof fw === "string" ? bad(fw) : ctx.ask(fw.method, fw.path, fw.data, login, owner);
			}
			case "comments": {
				const e = (v: unknown) => encodeURIComponent(String(v ?? ""));
				if (a.op === "draft" && a.commentId) return ctx.ask("POST", `/api/comments/comment/${e(a.commentId)}/draft`, {}, login, owner);
				if (a.op === "no-reply" && a.commentId) return ctx.ask(a.on === false ? "DELETE" : "POST", `/api/comments/comment/${e(a.commentId)}/no-reply`, a.on === false ? undefined : {}, login, owner);
				if (a.op === "read" && a.source && a.thread) return ctx.ask("POST", `/api/comments/thread/${e(a.source)}/${e(a.thread)}/read`, {}, login, owner);
				if (a.op === "source" && a.key) return ctx.ask("PUT", `/api/comments/sources/${e(a.key)}`, { ...(a.watch !== undefined ? { watch: a.watch } : {}), ...(a.autoDraft !== undefined ? { autoDraft: a.autoDraft } : {}), ...(a.autoMail !== undefined ? { autoMail: a.autoMail } : {}), ...(a.mailApp !== undefined ? { mailApp: a.mailApp } : {}), ...(a.template !== undefined ? { template: a.template } : {}) }, login, owner);
				return bad("op must be draft, no-reply, read or source");
			}
			case "mail-compose":
				return ctx.ask("POST", "/api/mail/compose", mailComposeData(a), login, owner);
			case "mail-draft":
				if (typeof a.key !== "string" || !a.key) return bad("key required");
				return ctx.ask("POST", `/api/mail/${encodeURIComponent(a.key)}/draft`, typeof a.instruction === "string" && a.instruction.trim() ? { instruction: a.instruction.trim().slice(0, 500) } : {}, login, owner);
			case "no-reply": {
				const verb = a.on === false ? "DELETE" : "POST";
				if (a.kind === "mail" && typeof a.key === "string" && a.key) return ctx.ask(verb, `/api/mail/${encodeURIComponent(a.key)}/no-reply`, verb === "POST" ? {} : undefined, login, owner);
				if (a.kind === "kakao" && typeof a.chatId === "string" && a.chatId) return ctx.ask(verb, `/api/kakao/chat/${encodeURIComponent(a.chatId)}/no-reply`, verb === "POST" ? {} : undefined, login, owner);
				return bad("kind must be mail or kakao");
			}
			case "fyi":
				if (Array.isArray(a.keys)) return ctx.ask("POST", "/api/mail/fyi", { keys: a.keys, on: a.on !== false }, login, owner);
				if (typeof a.key !== "string" || !a.key) return bad("key required");
				return a.on === false ? ctx.ask("DELETE", `/api/mail/${encodeURIComponent(a.key)}/fyi`, undefined, login, owner) : ctx.ask("POST", `/api/mail/${encodeURIComponent(a.key)}/fyi`, {}, login, owner);
			case "mail-delete":
				if (typeof a.key !== "string" || !a.key) return bad("key required");
				return ctx.ask("DELETE", `/api/mail/${encodeURIComponent(a.key)}`, undefined, login, owner);
			case "mail-action":
				if (typeof a.key !== "string" || !a.key || typeof a.action !== "string" || !a.action) return bad("key and action required");
				return ctx.ask("POST", `/api/mail/${encodeURIComponent(a.key)}/action`, { action: a.action, ...(typeof a.mark === "string" ? { mark: a.mark } : {}) }, login, owner);
			case "mail-actions":
				if (!Array.isArray(a.keys) || typeof a.action !== "string" || !a.action) return bad("keys and action required");
				return ctx.ask("POST", "/api/mail/actions", { keys: a.keys, action: a.action, ...(a.marks && typeof a.marks === "object" && !Array.isArray(a.marks) ? { marks: a.marks } : {}) }, login, owner);
			case "draft-files": {
				const ref = encodeURIComponent(String(a.ref ?? ""));
				if (!a.ref) return bad("ref required");
				return ctx.ask("POST", `/api/drafts/${ref}/files`, Number.isInteger(a.remove) ? { remove: a.remove, ...(typeof a.name === "string" ? { name: a.name } : {}), ...(typeof a.size === "number" ? { size: a.size } : {}) } : typeof a.library === "string" ? { library: a.library } : { name: a.name, data: a.data }, login, owner);
			}
			case "draft-recipients": {
				if (typeof a.ref !== "string" || !a.ref) return bad("ref required");
				const body = { ...(a.mode === "reply" || a.mode === "all" ? { mode: a.mode } : {}), ...(a.to !== undefined ? { to: a.to } : {}), ...(a.cc !== undefined ? { cc: a.cc } : {}), ...(typeof a.account === "string" ? { account: a.account } : {}) };
				if (!Object.keys(body).length) return bad("mode, to, cc or account required");
				return ctx.ask("POST", `/api/drafts/${encodeURIComponent(a.ref)}/recipients`, body, login, owner);
			}
			case "project": {
				const key = encodeURIComponent(String(a.key ?? ""));
				if (!a.key) return bad("key required");
				if (a.op === "delete-plan") return ctx.ask("GET", `/api/projects/${key}/delete-plan`, undefined, login, owner);
				if (a.op === "delete") return ctx.ask("DELETE", `/api/projects/${key}`, { archive: a.archive !== false }, login, owner);
				return bad("op must be delete-plan or delete");
			}
			default:
				return bad("unknown action");
		}
	};
}
