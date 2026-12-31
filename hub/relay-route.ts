import { agentCall } from "./entry-check.ts";
import { FileError, ownerFiles, type Upload } from "./files.ts";
import { msg } from "./i18n.ts";
import { adapters, get, RelayError, type RelayRow } from "./messenger.ts";
import { isRelayAsk, toProjectAsk } from "./relay-project.ts";
import { toAct } from "./relay-live.ts";
import { toSettingsAsk } from "./relay-settings.ts";
import { json as baseJson } from "./routes-util.ts";

// The web app's chat with a computer that has no address of its own and is reached through a messenger (the adapter's `relay`, hub/messenger.ts):
//   GET  /api/relay/<adapter>/<key>/messages -> [{ id, at, me, text }]
//   POST /api/relay/<adapter>/<key>/send     { text, files? } -> { ok: true }   (files: this computer's uploads, POST /api/upload; text may be empty with files)
//   GET  /api/relay/<adapter>/<key>/status   -> { snapshot: Snapshot | null, received_at? } (the computer's last status snapshot, hub/relay-snapshot.ts)
//   POST /api/relay/<adapter>/<key>/status   {} -> { sent }   (a screen of that computer is open: it sends its changes sooner, hub/relay-list.ts)
//   GET  /api/relay/<adapter>/<key>/project  -> { detail, received_at?, asked_at?, waiting?, supported } (one project's last detail, hub/relay-project.ts; <key> names its chat)
//   POST /api/relay/<adapter>/<key>/project  { op: "get" } | { op: "set", field: "title" | "purpose" | "pinned" | "next" | "hidden", value } | { op: "delete", archive? }
//                                            -> { sent }   (asks that computer over the room; on the computer's own key, { op: "create", title, purpose? } makes a new project there)
//   GET  /api/relay/<adapter>/<key>/settings -> { settings, received_at?, asked_at?, waiting?, supported, known } (that computer's settings, hub/relay-settings.ts)
//   POST /api/relay/<adapter>/<key>/settings { op: "get" } | { op: "set", key: "model" | "media" | "notify" | "update", value } -> { sent, id? }   (a set: the owner only)
//   POST /api/relay/<adapter>/<key>/act { action: "answer", … } | { action: "stop", … } -> { sent, id } (hub/relay-live.ts; the owner only)
//   POST /api/relay/<adapter>/<key>/history -> { sent }   (the key names one conversation, hub/relay-history.ts)
//   POST /api/relay/<adapter>/<key>/read { id } -> { ok }   (kept here, hub/relay-reads.ts)
// and the old chat page's address, which now only leads to the app's chat view. hub/routes.ts calls this after the owner / device gate and only for a
// request that is not a peer's; these paths are not in the peer path lists of hub/peer-auth.ts.

const MAX_TEXT = 4000;
const MAX_BODY = 64 * 1024;
const API_RE = /^\/api\/relay\/([a-z0-9-]+)\/([^/]+)\/(messages|send|status|project|settings|act|history|read)$/;
const OLD_PAGE_RE = /^\/jandi-peer\/([^/]+)\/?$/;

const noStore = (v: unknown, status = 200) => baseJson(v, status, { "Cache-Control": "no-store" });
const decode = (s: string): string | undefined => {
	try {
		return decodeURIComponent(s);
	} catch {
		return undefined;
	}
};

/** The JSON of a request to another computer, or undefined when it is not one (each route's own check then refuses it). */
async function askBody(req: Request): Promise<unknown> {
	const raw = (req.headers.get("content-type") ?? "").includes("application/json") ? await req.text() : "";
	try {
		return raw.length <= MAX_BODY ? JSON.parse(raw) : undefined;
	} catch {
		return undefined;
	}
}

/** The computer list's rows of every messenger that carries one; a messenger that fails leaves its rows out. */
export async function relayRows(): Promise<RelayRow[]> {
	const lists = await Promise.all(adapters().map(a => a.relay?.rows().catch(() => []) ?? []));
	return lists.flat();
}

/** The relay endpoints and the old page's redirect, or undefined for any other path. */
export async function relayRoute(req: Request, url: URL): Promise<Response | undefined> {
	const old = OLD_PAGE_RE.exec(url.pathname);
	if (old) {
		if (req.method !== "GET" && req.method !== "HEAD") return noStore({ error: "method not allowed" }, 405);
		const key = decode(old[1]!);
		if (!key) return noStore({ error: "not found" }, 404);
		return new Response(null, { status: 302, headers: { Location: `/#chat/relay:jandi:${encodeURIComponent(key)}`, "Cache-Control": "no-store" } });
	}
	const m = API_RE.exec(url.pathname);
	if (!m) return undefined;
	const relay = get(m[1]!)?.relay;
	const key = decode(m[2]!);
	if (!relay || !key) return noStore({ error: "not found" }, 404);
	const isSend = m[3] === "send";
	if ((m[3] === "status" && !relay.status) || (m[3] === "project" && (!relay.project || !relay.ask)) || (m[3] === "settings" && (!relay.settings || !relay.askSettings))) return noStore({ error: "not found" }, 404);
	const isTap = m[3] === "act" || m[3] === "history" || m[3] === "read";
	if (isTap && !relay[m[3] as "act" | "history" | "read"]) return noStore({ error: "not found" }, 404);
	const isWatch = m[3] === "status" && req.method === "POST" && !!relay.watch;
	const isAsk = (m[3] === "project" || m[3] === "settings") && req.method === "POST";
	if (req.method !== (isSend || isAsk || isWatch || isTap ? "POST" : "GET")) return noStore({ error: "method not allowed" }, 405);
	try {
		if (isWatch) return noStore(await relay.watch!(key));
		if (m[3] === "history") return noStore(await relay.history!(key));
		if (m[3] === "read") {
			if (agentCall(req, "none")) return noStore({ error: "only the owner reads his chat" }, 403);
			const id = (await askBody(req) as { id?: unknown } | undefined)?.id;
			if (typeof id !== "number" || !Number.isFinite(id)) return noStore({ error: "id must be a number" }, 400);
			relay.read!(key, id);
			return noStore({ ok: true });
		}
		if (m[3] === "act") {
			if (agentCall(req, "none")) return noStore({ error: "only the owner answers or stops another computer's work" }, 403);
			const act = toAct(await askBody(req));
			return act ? noStore(await relay.act!(key, act)) : noStore({ error: msg().relay.act_refused }, 400);
		}
		if (m[3] === "status") return noStore(await relay.status!(key));
		if (m[3] === "project" && !isAsk) return noStore(await relay.project!(key));
		if (m[3] === "settings" && !isAsk) return noStore(await relay.settings!(key));
		if (isAsk) {
			const raw = await askBody(req);
			if (m[3] === "settings") {
				const change = toSettingsAsk(raw);
				if (!change) return noStore({ error: msg().relay.settings_refused }, 400);
				if (change.op === "set" && agentCall(req, "none")) return noStore({ error: "only the owner can change another computer's settings" }, 403);
				return noStore(await relay.askSettings!(key, change));
			}
			const ask = toProjectAsk(raw);
			return ask ? noStore(await relay.ask!(key, ask)) : noStore({ error: "그 컴퓨터에 보낼 수 없는 프로젝트 요청이에요" }, 400);
		}
		if (!isSend) return noStore(await relay.lines(key));
		if (!(req.headers.get("content-type") ?? "").includes("application/json")) return noStore({ error: "JSON으로 보내 주세요" }, 415);
		const raw = await req.text();
		if (raw.length > MAX_BODY) return noStore({ error: "너무 길어요" }, 413);
		let text = "";
		let files: Upload[] = [];
		try {
			const b = JSON.parse(raw) as { text?: unknown; files?: unknown };
			if (typeof b?.text === "string") text = b.text.trim();
			files = ownerFiles(b?.files);
		} catch (e) {
			if (e instanceof FileError) return noStore({ error: e.message }, 400);
		}
		if ((!text && !files.length) || text.length > MAX_TEXT) return noStore({ error: `1~${MAX_TEXT}자로 적어 주세요` }, 400);
		if (isRelayAsk(text)) return noStore({ error: msg().relay.not_chat }, 400);   // a request goes through its own route, with that route's checks
		await relay.send(key, text, files);
		return noStore({ ok: true });
	} catch (e) {
		if (e instanceof RelayError) return noStore({ error: e.message }, e.status);
		return noStore({ error: "연결하지 못했어요" }, 502);
	}
}
