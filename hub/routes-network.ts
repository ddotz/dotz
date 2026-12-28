import { BoundedMap } from "./bounded.ts";
import { cfg } from "./config.ts";
import { entryCheckOn } from "./entry-check.ts";
import {
	appendInboundMessage, appendOutboundMessage, createThread, getThread, listThreads,
	NetA2AError, resolveOwnerApproval, setThreadStatus, withThreadLock, type ThreadStatus,
} from "./net-a2a.ts";
import {
	activateOutboundContact, approveContact, assertSafeRemoteOrigin, attachInviteShortLink, buildInviteAccept, buildInviteUrl, createInvite,
	extractInviteCode, getContact, inviteStatus, listContacts, listInvites, loadNetSettings, NetContactError, parseInviteCode, popInvite, receiveInviteAccept,
	removeContact, resolveEffectiveNetSettings, saveNetSettings, setContactBlocked, setContactVerified,
	updateContactPolicy, type InviteAcceptRequest, type SharePolicy,
} from "./net-contacts.ts";
import { createShortInviteLink, extractShortInviteUrl, resolveShortInviteUrl, revokeShortInviteLink, type InviteShortener } from "./net-invite-short.ts";
import {
	activeAutoTunnelMethod, autoBootNetworkIfNeeded, autoConnectNetwork, diagnoseNetworkReadiness,
	quickTunnelHost, renderQrSvg, setAutoTunnelListener, stopQuickTunnel, type AutoConnectResult,
} from "./net-auto-tunnel.ts";
export { stopQuickTunnel };
import {
	broadcastEndpointUpdate, countMeshHelpers, handleInboundMeshEnvelope,
	MESH_TTL_MS, pullFromMeshHelpers,
} from "./net-mesh.ts";
import {
	checkRelayProvisionStatus, provisionUserRelay, startWranglerLogin,
	type RelayLoginResult, type RelayProvisionResult, type RelayProvisionStatus,
} from "./net-relay-provision.ts";
import { loadOrCreateIdentity, NetCryptoError, openEnvelope, publicProfile, sealEnvelope, type NetEnvelope } from "./net-crypto.ts";
import {
	createPersistentReplayGuard, createRateLimiter, deliverEnvelope, deliverInviteAccept,
	MAX_ENVELOPE_BYTES, pullRelayInbox, RELAY_MAX_SKEW_MS,
	type DeliveryResult, type RelayInboxItem, type ReplayGuard,
} from "./net-transport.ts";
import { runA2AAutoReply, trimThreadForEvent, type NetModelCaller } from "./net-responder.ts";
import { body, BodyError, json } from "./routes-util.ts";
import { loadSpaces, SpaceError } from "./spaces.ts";
import { readSpaceSharing } from "./spaces-sync-core.ts";
import { enqueueAmbientConversation, type AmbientLedgerAdder, type AmbientLedgerReader } from "./ambient-intake.ts";
import { handleInboundSpaceEnvelope } from "./spaces-sync.ts";

export type NetworkRouteDeps = {
	dataDir: string;
	broadcast: (ev: unknown) => void;
	defaultName?: string;
	isAgent?: boolean;
	replayGuard?: ReplayGuard;
	rateLimiter?: ReturnType<typeof createRateLimiter>;
	senderRateLimiter?: ReturnType<typeof createRateLimiter>;
	remoteKey?: string;
	cfHostname?: string;
	readTimeoutMs?: number;
	localPort?: number;
	onRelayChanged?: () => void;
	onConvergeAlert?: (text: string) => void; convergeModel?: NetModelCaller; ledgerItems?: AmbientLedgerReader; addLedgerItem?: AmbientLedgerAdder;
	autoConnector?: (opts: { dataDir: string; localPort: number; entryCheckDisabled?: boolean }) => Promise<AutoConnectResult>;
	inviteShortener?: InviteShortener;
	relayProvisioner?: {
		status?: () => RelayProvisionStatus;
		provision?: (dataDir: string) => Promise<RelayProvisionResult>;
		login?: () => Promise<RelayLoginResult>;
	};
	autoReply?: {
		callModel: NetModelCaller;
		ledgerItems?: () => { due?: string; state: string }[];
		preferencesText?: () => string | undefined;
		timeoutMs?: number;
		awaitReply?: boolean;
		maxRepliesPerHour?: number;
	};
};

type GuardSet = {
	replay: ReplayGuard;
	rate: ReturnType<typeof createRateLimiter>;
	senderRate: ReturnType<typeof createRateLimiter>;
	inFlightEnvelopes: Set<string>;
};

const guardsByDir = new BoundedMap<string, GuardSet>(64, { lru: true });

function guardsFor(deps: NetworkRouteDeps): GuardSet {
	let set = guardsByDir.get(deps.dataDir);
	if (!set) {
		set = {
			replay: createPersistentReplayGuard(deps.dataDir),
			rate: createRateLimiter(60),
			senderRate: createRateLimiter(40),
			inFlightEnvelopes: new Set(),
		};
		guardsByDir.set(deps.dataDir, set);
	}
	return {
		replay: deps.replayGuard ?? set.replay,
		rate: deps.rateLimiter ?? set.rate,
		senderRate: deps.senderRateLimiter ?? set.senderRate,
		inFlightEnvelopes: set.inFlightEnvelopes,
	};
}

function ownerOnlyResponse(): Response {
	return json({ ok: false, code: "owner_only", error: "이 작업은 주인이 직접 승인해야 해요" }, 403);
}

function publicJson(data: unknown, status = 200): Response {
	const res = json(data, status);
	res.headers.set("x-dotz-net", "1");
	return res;
}

function errorResponse(err: unknown, isPublic = false): Response {
	const emit = (payload: unknown, status: number) => (isPublic ? publicJson(payload, status) : json(payload, status));
	if (err instanceof NetCryptoError || err instanceof NetContactError || err instanceof NetA2AError || err instanceof SpaceError) {
		return emit({ error: err.message }, err.status);
	}
	if (err instanceof BodyError) {
		return emit({ error: err.message }, 400);
	}
	return emit({ error: isPublic ? "요청을 처리하지 못했어요" : err instanceof Error ? err.message : String(err) }, 500);
}

function decodeSegment(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		throw new NetContactError("경로 파라미터가 올바르지 않아요", 400);
	}
}

const READ_TIMEOUT_MS = 10_000;

function isLoopbackAddr(addr: string | undefined): boolean {
	if (!addr) return false;
	const clean = addr.trim().toLowerCase().replace(/^\[|\]$/g, "");
	return clean === "127.0.0.1" || clean === "::1" || clean === "::ffff:127.0.0.1";
}

function isCloudflareIngressHost(req: Request, url: URL, cfHostname?: string): boolean {
	const rawHost = (req.headers.get("host") || url.host || "").toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
	if (!rawHost) return false;
	const normHost = (h: string | undefined) => (h ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/\.+$/, "");
	const qtHost = normHost(quickTunnelHost());
	if (qtHost && rawHost === qtHost) return true;
	const cfCfg = normHost(cfg.web?.cloudflare?.hostname);
	if (cfCfg && rawHost === cfCfg) return true;
	const cfRt = normHost(cfHostname);
	if (cfRt && rawHost === cfRt) return true;
	return rawHost.endsWith(".trycloudflare.com");
}

function resolvePublicIpKey(req: Request, url: URL, remoteKey?: string, cfHostname?: string): string {
	if (remoteKey && !isLoopbackAddr(remoteKey)) return remoteKey;
	if (isCloudflareIngressHost(req, url, cfHostname)) {
		const cfIp = req.headers.get("cf-connecting-ip")?.trim();
		if (cfIp) return cfIp;
	}
	const xffList = (req.headers.get("x-forwarded-for") ?? "").split(",").map(s => s.trim()).filter(Boolean);
	for (let i = xffList.length - 1; i >= 0; i--) {
		if (!isLoopbackAddr(xffList[i])) return xffList[i]!;
	}
	if (xffList.length > 0) return xffList[xffList.length - 1]!;
	return remoteKey || "net";
}

async function readLimitedJson(req: Request, timeoutMs = READ_TIMEOUT_MS): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
	const ct = (req.headers.get("content-type") ?? "").toLowerCase();
	if (!ct.includes("application/json")) return { ok: false, response: publicJson({ error: "application/json 형식만 허용해요" }, 415) };
	const cl = Number(req.headers.get("content-length") ?? "0");
	if (Number.isFinite(cl) && cl > MAX_ENVELOPE_BYTES) return { ok: false, response: publicJson({ error: "요청 크기가 256KB 제한을 넘었어요" }, 413) };
	if (!req.body) return { ok: false, response: publicJson({ error: "JSON 형식이 올바르지 않아요" }, 400) };
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<"timeout">(resolve => {
		timer = setTimeout(() => {
			timedOut = true;
			void reader.cancel().catch(err => { void err; });
			resolve("timeout");
		}, timeoutMs);
		if (typeof timer.unref === "function") timer.unref();
	});
	try {
		while (true) {
			const step = await Promise.race([reader.read(), timeoutPromise]);
			if (step === "timeout" || timedOut) return { ok: false, response: publicJson({ error: "요청 본문 수신 시간이 초과됐어요" }, 408) };
			const { done, value } = step;
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > MAX_ENVELOPE_BYTES) {
				try { await reader.cancel(); } catch (err) { void err; }
				return { ok: false, response: publicJson({ error: "요청 크기가 256KB 제한을 넘었어요" }, 413) };
			}
			chunks.push(value);
		}
	} finally {
		if (timer) clearTimeout(timer);
		reader.releaseLock();
	}
	const buf = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.byteLength; }
	try {
		return { ok: true, data: JSON.parse(new TextDecoder().decode(buf)) };
	} catch {
		return { ok: false, response: publicJson({ error: "JSON 형식이 올바르지 않아요" }, 400) };
	}
}

function isInviteAcceptWrapper(item: RelayInboxItem): item is { kind: "invite_accept"; req: InviteAcceptRequest } {
	return Boolean(item && typeof item === "object" && "kind" in item && item.kind === "invite_accept" && "req" in item);
}

async function ingestEnvelope(
	deps: NetworkRouteDeps,
	envelope: NetEnvelope,
	replay: ReplayGuard,
	opts?: { maxSkewMs?: number; senderRate?: ReturnType<typeof createRateLimiter> },
): Promise<Record<string, unknown>> {
	if (!envelope || typeof envelope !== "object" || typeof envelope.envelopeId !== "string" || !envelope.envelopeId) {
		throw new NetCryptoError("암호화 봉투 형식이 올바르지 않아요", 400);
	}
	const inFlight = guardsFor(deps).inFlightEnvelopes;
	if (replay.has(envelope.envelopeId) || inFlight.has(envelope.envelopeId)) return { ok: true, duplicate: true };
	const contact = getContact(deps.dataDir, envelope.from);
	if (!contact) throw new NetContactError("등록되지 않은 연락처의 메시지예요", 403);
	if (contact.status === "blocked") throw new NetContactError("차단된 연락처의 메시지예요", 403);
	if (contact.status === "pending_in") throw new NetContactError("아직 승인되지 않은 연락처예요", 403);
	if (contact.status === "pending_out" && envelope.kind !== "invite_approved") {
		throw new NetContactError("상대의 연결 승인을 기다리고 있어요", 403);
	}
	const receiver = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
	const payload = openEnvelope<Record<string, unknown>>({
		receiver,
		senderSignPub: contact.signPub,
		senderKxPub: contact.kxPub,
		envelope,
		maxSkewMs: opts?.maxSkewMs,
	});
	if (replay.has(envelope.envelopeId) || inFlight.has(envelope.envelopeId)) return { ok: true, duplicate: true };
	if (opts?.senderRate && !opts.senderRate.allow(`sender:${contact.userId}`)) {
		throw new NetContactError("요청이 너무 많아요. 잠시 후 다시 시도해 주세요", 429);
	}

	inFlight.add(envelope.envelopeId);
	try {
		if (envelope.kind === "invite_approved") {
			const activated = activateOutboundContact(deps.dataDir, contact.userId);
			replay.record(envelope.envelopeId);
			deps.broadcast({ kind: "net_event", event: "contact_activated", contact: activated });
			return { ok: true, kind: "invite_approved" };
		}
		if (envelope.kind === "a2a_message" || envelope.kind === "a2a_proposal") {
			const threadId = typeof payload?.threadId === "string" ? payload.threadId : "";
			const text = typeof payload?.text === "string" ? payload.text : "";
			const topic = typeof payload?.topic === "string" ? payload.topic : undefined;
			if (!threadId || !text) throw new NetA2AError("메시지 스레드 정보가 누락됐어요", 400);
			const appended = await withThreadLock(deps.dataDir, threadId, () => {
				if (replay.has(envelope.envelopeId)) return null;
				return appendInboundMessage(deps.dataDir, {
					contact, threadId, topic, text,
					kind: envelope.kind === "a2a_proposal" ? "proposal" : "message",
					envelopeId: envelope.envelopeId,
				});
			});
			if (!appended) return { ok: true, duplicate: true };
			replay.record(envelope.envelopeId);
			deps.broadcast({
				kind: "net_event", event: "thread_updated",
				thread: trimThreadForEvent(appended.thread),
				needsApproval: appended.needsApproval, capped: appended.capped,
			});
			if (appended.thread.status === "active" && !appended.capped) {
				const ctxMsgs = appended.thread.entries.slice(-6, -1).filter(e => e.kind !== "system" && e.text.trim()).map(e => ({ role: (e.from === "owner" ? "owner" : e.from === "me" ? "assistant" : "other") as "owner" | "assistant" | "other", from: e.authorName, text: e.text.slice(0, 240), at: e.at }));
				void enqueueAmbientConversation({ dataDir: deps.dataDir, signal: { kind: "message", key: `a2a:${envelope.envelopeId}`, subject: topic, from: contact.displayName, text, at: new Date(envelope.sentAt).toISOString(), trust: "external", speaker: "other", contextMessages: ctxMsgs }, broadcast: deps.broadcast, onAlert: deps.onConvergeAlert, ledgerItems: deps.ledgerItems, callModel: deps.convergeModel });
			}
			if (envelope.kind === "a2a_message" && !appended.needsApproval && !appended.capped && contact.policy.autoReply && deps.autoReply) {
				const job = runA2AAutoReply(
					{ dataDir: deps.dataDir, broadcast: deps.broadcast, defaultName: deps.defaultName, callModel: deps.autoReply.callModel, ledgerItems: deps.autoReply.ledgerItems, preferencesText: deps.autoReply.preferencesText, timeoutMs: deps.autoReply.timeoutMs, maxRepliesPerHour: deps.autoReply.maxRepliesPerHour },
					contact, appended.thread,
				).catch(err => { console.error(`net auto-reply failed: ${err instanceof Error ? err.message : String(err)}`); });
				if (deps.autoReply.awaitReply) await job;
			}
			return { ok: true };
		}
		const meshRes = handleInboundMeshEnvelope({ dataDir: deps.dataDir, contact, envelope, payload, broadcast: deps.broadcast });
		if (meshRes) {
			replay.record(envelope.envelopeId);
			return meshRes;
		}
		if (envelope.kind.startsWith("space_")) {
			if (replay.has(envelope.envelopeId)) return { ok: true, duplicate: true };
			await handleInboundSpaceEnvelope({ dataDir: deps.dataDir, contact, envelope, payload, broadcast: deps.broadcast });
			replay.record(envelope.envelopeId);
			return { ok: true };
		}
		if (envelope.kind === "ping") {
			replay.record(envelope.envelopeId);
			return { ok: true };
		}
		throw new NetCryptoError("지원하지 않는 메시지 종류예요", 400);
	} finally {
		inFlight.delete(envelope.envelopeId);
	}
}

const BACKGROUND_MAX_SKEW_MS = Math.max(RELAY_MAX_SKEW_MS, MESH_TTL_MS);

export function createRelayEnvelopeHandler(deps: NetworkRouteDeps): (item: RelayInboxItem) => Promise<void> {
	const { replay } = guardsFor(deps);
	return async (item: RelayInboxItem) => {
		if (isInviteAcceptWrapper(item)) {
			const contact = receiveInviteAccept(deps.dataDir, item.req, undefined, BACKGROUND_MAX_SKEW_MS);
			deps.broadcast({ kind: "net_event", event: "invite_received", contact });
			return;
		}
		await ingestEnvelope(deps, item, replay, { maxSkewMs: BACKGROUND_MAX_SKEW_MS });
	};
}

function buildSettingsSnapshot(dataDir: string, defaultName?: string, urlOverride?: string, statusFn?: () => RelayProvisionStatus) {
	const id = loadOrCreateIdentity(dataDir, defaultName);
	const settings = loadNetSettings(dataDir);
	const effective = resolveEffectiveNetSettings(dataDir);
	const effectiveWithUrl = effective.effectiveDirectUrl || !urlOverride
		? effective
		: { ...effective, effectiveDirectUrl: urlOverride, directSource: "auto" as const, ready: true };
	const relayProvision = statusFn ? statusFn() : checkRelayProvisionStatus({ dataDir });
	const identity = publicProfile(id, { directUrl: effectiveWithUrl.effectiveDirectUrl, relayUrl: effectiveWithUrl.effectiveRelayUrl });
	return { identity, settings, effective: effectiveWithUrl, relayProvision };
}

export function installNetworkAutoHeal(opts: { dataDir: string; defaultName?: string; localPort: number; broadcast: (ev: unknown) => void; log?: (msg: string) => void; autoTunnel?: boolean; webAccessMode?: string; entryCheckDisabled?: boolean }): void {
	setAutoTunnelListener(ev => {
		opts.log?.(`network auto-tunnel updated (${ev.method}): ${ev.url}`);
		const snap = buildSettingsSnapshot(opts.dataDir, opts.defaultName, ev.url);
		opts.broadcast({ kind: "net_event", event: "settings_updated", ...snap });
		void broadcastEndpointUpdate({ dataDir: opts.dataDir, defaultName: opts.defaultName, endpoints: { directUrl: ev.url } }).catch(err => opts.log?.(`endpoint broadcast failed: ${err instanceof Error ? err.message : String(err)}`));
	});
	const hasActiveContacts = listContacts(opts.dataDir).some(c => c.status === "active");
	void autoBootNetworkIfNeeded({
		dataDir: opts.dataDir,
		localPort: opts.localPort,
		hasActiveContacts,
		autoTunnel: opts.autoTunnel,
		webAccessMode: opts.webAccessMode,
		entryCheckDisabled: opts.entryCheckDisabled ?? !entryCheckOn(),
	}).catch(err => opts.log?.(`network auto-boot failed: ${err instanceof Error ? err.message : String(err)}`));
}

export async function routeNetworkPublic(
	req: Request,
	url: URL,
	deps: NetworkRouteDeps,
): Promise<Response | undefined> {
	if (!url.pathname.startsWith("/api/net/")) return undefined;

	const { replay, rate, senderRate } = guardsFor(deps);
	const ipKey = resolvePublicIpKey(req, url, deps.remoteKey, deps.cfHostname);
	if (!rate.allow(`ip:${ipKey}`)) return publicJson({ error: "요청이 너무 많아요. 잠시 후 다시 시도해 주세요" }, 429);
	if (req.method !== "POST") return publicJson({ error: "POST 요청만 허용해요" }, 405);

	try {
		if (url.pathname === "/api/net/invite/accept") {
			const parsed = await readLimitedJson(req, deps.readTimeoutMs);
			if (!parsed.ok) return parsed.response;
			const contact = receiveInviteAccept(deps.dataDir, parsed.data as InviteAcceptRequest, undefined, undefined, senderUid => {
				if (!senderRate.allow(`sender:${senderUid}`)) throw new NetContactError("요청이 너무 많아요. 잠시 후 다시 시도해 주세요", 429);
			});
			deps.broadcast({ kind: "net_event", event: "invite_received", contact });
			return publicJson({ ok: true }, 201);
		}
		if (url.pathname === "/api/net/inbox") {
			const parsed = await readLimitedJson(req, deps.readTimeoutMs);
			if (!parsed.ok) return parsed.response;
			const result = await ingestEnvelope(deps, parsed.data as NetEnvelope, replay, { senderRate });
			return publicJson(Array.isArray(result.items) ? { ok: true, items: result.items } : { ok: true }, 200);
		}
		return publicJson({ error: "not found" }, 404);
	} catch (err) {
		return errorResponse(err, true);
	}
}

async function sealAndDeliverA2A(
	deps: NetworkRouteDeps,
	contactId: string,
	kind: "a2a_message" | "a2a_proposal",
	payload: { threadId: string; topic?: string; text: string },
	allowLoopback?: boolean,
): Promise<DeliveryResult> {
	const contact = getContact(deps.dataDir, contactId);
	if (!contact) throw new NetContactError("연락처를 찾을 수 없어요", 404);
	if (contact.status !== "active") throw new NetContactError("활성화된 연락처에만 메시지를 보낼 수 있어요", 403);
	const me = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
	const effective = resolveEffectiveNetSettings(deps.dataDir);
	const envelope = sealEnvelope({
		sender: me,
		recipientUserId: contact.userId,
		recipientKxPub: contact.kxPub,
		kind,
		payload,
	});
	return deliverEnvelope({
		identity: me,
		contact,
		envelope,
		fallbackRelayUrl: effective.effectiveRelayUrl,
		dataDir: deps.dataDir,
		allowLoopback,
	});
}

export async function deliverA2AProposalForSpace(opts: {
	dataDir: string;
	defaultName?: string;
	broadcast: (ev: unknown) => void;
	contactId: string;
	kind: "a2a_proposal" | "a2a_message";
	payload: { threadId: string; topic: string; text: string };
	allowLoopback?: boolean;
}): Promise<DeliveryResult> {
	return sealAndDeliverA2A(
		{ dataDir: opts.dataDir, defaultName: opts.defaultName, broadcast: opts.broadcast },
		opts.contactId,
		opts.kind,
		opts.payload,
		opts.allowLoopback,
	);
}

function clearPeerRelayIfMatches(deps: NetworkRouteDeps, contactRelay?: string): void {
	if (!contactRelay) return;
	if (loadNetSettings(deps.dataDir).peerRelayUrl === contactRelay) {
		saveNetSettings(deps.dataDir, { peerRelayUrl: "" });
		deps.onRelayChanged?.();
	}
}

async function handleOwnerContactRoute(
	req: Request,
	p: string,
	deps: NetworkRouteDeps,
): Promise<Response | undefined> {
	const match = /^\/api\/network\/contacts\/([^/]+)(?:\/(approve|policy|block|verify))?$/.exec(p);
	if (!match) return undefined;
	const uid = decodeSegment(match[1]!);
	const action = match[2];

	if (!action && req.method === "DELETE") {
		if (deps.isAgent) return ownerOnlyResponse();
		const existing = getContact(deps.dataDir, uid);
		const removed = removeContact(deps.dataDir, uid);
		if (!removed) return json({ error: "연락처를 찾을 수 없어요" }, 404);
		clearPeerRelayIfMatches(deps, existing?.endpoints.relayUrl);
		deps.broadcast({ kind: "net_event", event: "contact_removed", contactId: uid });
		return json({ ok: true });
	}
	if (action === "approve" && req.method === "POST") {
		if (deps.isAgent) return ownerOnlyResponse();
		const b = await body(req);
		const contact = approveContact(deps.dataDir, uid, b.policy as Partial<SharePolicy> | undefined);
		const me = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
		const effective = resolveEffectiveNetSettings(deps.dataDir);
		const envelope = sealEnvelope({ sender: me, recipientUserId: contact.userId, recipientKxPub: contact.kxPub, kind: "invite_approved", payload: { approvedAt: new Date().toISOString() } });
		const delivery = await deliverEnvelope({ identity: me, contact, envelope, fallbackRelayUrl: effective.effectiveRelayUrl, dataDir: deps.dataDir });
		deps.broadcast({ kind: "net_event", event: "contact_approved", contact });
		return json({ ok: true, contact, delivery });
	}
	if (action === "policy" && req.method === "PATCH") {
		if (deps.isAgent) return ownerOnlyResponse();
		const b = await body(req);
		const contact = updateContactPolicy(deps.dataDir, uid, b as Partial<SharePolicy>);
		deps.broadcast({ kind: "net_event", event: "contact_updated", contact });
		return json({ ok: true, contact });
	}
	if (action === "block" && req.method === "POST") {
		if (deps.isAgent) return ownerOnlyResponse();
		const b = await body(req);
		const contact = setContactBlocked(deps.dataDir, uid, b.blocked === true);
		if (b.blocked === true) clearPeerRelayIfMatches(deps, contact.endpoints.relayUrl);
		deps.broadcast({ kind: "net_event", event: "contact_updated", contact });
		return json({ ok: true, contact });
	}
	if (action === "verify" && req.method === "POST") {
		if (deps.isAgent) return ownerOnlyResponse();
		const b = await body(req);
		if (typeof b.verified !== "boolean") throw new NetContactError("verified 값을 불리언으로 입력해 주세요", 400);
		const contact = setContactVerified(deps.dataDir, uid, b.verified);
		deps.broadcast({ kind: "net_event", event: "contact_updated", contact });
		return json({ ok: true, contact });
	}
	return undefined;
}

async function handleOwnerThreadRoute(
	req: Request,
	p: string,
	deps: NetworkRouteDeps,
): Promise<Response | undefined> {
	const match = /^\/api\/network\/threads\/([^/]+)(?:\/(send|status|approve))?$/.exec(p);
	if (!match) return undefined;
	const threadId = decodeSegment(match[1]!);
	const action = match[2];

	if (!action && req.method === "GET") {
		const thread = getThread(deps.dataDir, threadId);
		if (!thread) return json({ error: "스레드를 찾을 수 없어요" }, 404);
		return json({ thread });
	}
	if (action === "send" && req.method === "POST") {
		const b = await body(req);
		const rawKind = b.kind === "proposal" || b.kind === "intervention" ? b.kind : "message";
		const kind = deps.isAgent && rawKind === "intervention" ? "message" : rawKind;
		const from = !deps.isAgent && b.from === "owner" ? "owner" : "me";
		const existing = getThread(deps.dataDir, threadId);
		if (!existing) return json({ error: "스레드를 찾을 수 없어요" }, 404);
		if (deps.isAgent && (existing.status !== "active" || existing.pending?.status === "open")) return ownerOnlyResponse();
		const text = typeof b.text === "string" ? b.text.trim() : "";
		if (!text) throw new NetA2AError("보낼 메시지 내용을 입력해 주세요", 400);
		const delivery = await sealAndDeliverA2A(deps, existing.contactId, kind === "proposal" ? "a2a_proposal" : "a2a_message", { threadId: existing.id, topic: existing.topic, text });
		const { thread, entry } = await withThreadLock(deps.dataDir, threadId, () =>
			appendOutboundMessage(deps.dataDir, { threadId, text, kind, from, authorName: typeof b.authorName === "string" ? b.authorName : undefined }),
		);
		deps.broadcast({ kind: "net_event", event: "thread_updated", thread: trimThreadForEvent(thread) });
		return json({ ok: true, thread, entry, delivery });
	}
	if (action === "status" && req.method === "POST") {
		if (deps.isAgent) return ownerOnlyResponse();
		const b = await body(req);
		const st = b.status;
		if (st !== "active" && st !== "paused" && st !== "done") throw new NetA2AError("상태는 active, paused, done 중 하나여야 해요", 400);
		const thread = await withThreadLock(deps.dataDir, threadId, () =>
			setThreadStatus(deps.dataDir, threadId, st as ThreadStatus, typeof b.note === "string" ? b.note : undefined),
		);
		deps.broadcast({ kind: "net_event", event: "thread_updated", thread: trimThreadForEvent(thread) });
		return json({ ok: true, thread });
	}
	if (action === "approve" && req.method === "POST") {
		if (deps.isAgent) return ownerOnlyResponse();
		const b = await body(req);
		const decision = b.decision;
		if (decision !== "approve" && decision !== "edit" && decision !== "reject") throw new NetA2AError("결정은 approve, edit, reject 중 하나여야 해요", 400);
		const approvalId = typeof b.approvalId === "string" ? b.approvalId.trim() : "";
		if (!approvalId) throw new NetA2AError("approvalId를 입력해 주세요", 400);
		const resolved = await withThreadLock(deps.dataDir, threadId, () =>
			resolveOwnerApproval(deps.dataDir, { threadId, approvalId, decision, editedText: typeof b.editedText === "string" ? b.editedText : undefined }),
		);
		let delivery: DeliveryResult | undefined;
		if (resolved.sendText) {
			delivery = await sealAndDeliverA2A(deps, resolved.thread.contactId, "a2a_message", { threadId: resolved.thread.id, topic: resolved.thread.topic, text: resolved.sendText });
		}
		deps.broadcast({ kind: "net_event", event: "thread_updated", thread: trimThreadForEvent(resolved.thread) });
		return json({ ok: true, thread: resolved.thread, ...(delivery ? { delivery } : {}) });
	}
	return undefined;
}

function buildInviteShareText(who: string, inviteUrl: string, note?: string): string {
	const noteSuffix = note ? ` (${note})` : "";
	return `${who}님의 dotz 초대${noteSuffix}예요.\n아래 링크를 열면 dotz에서 바로 연결할 수 있어요:\n${inviteUrl}`;
}

function listSharedSpacesSummary(dataDir: string) {
	return loadSpaces(dataDir).spaces.flatMap(s => {
		const sh = readSpaceSharing(dataDir, s.id);
		if (!sh) return [];
		return [{ spaceId: s.id, title: s.title, icon: s.icon, sharedId: sh.sharedId, role: sh.role, ownerId: sh.ownerId, revoked: Boolean(sh.revoked), members: sh.members }];
	});
}

async function resolveInviteInput(raw: string, deps: NetworkRouteDeps): Promise<string> {
	if (extractInviteCode(raw) || !extractShortInviteUrl(raw)) return raw;
	const resolved = deps.inviteShortener?.resolve
		? await deps.inviteShortener.resolve(raw).catch(err => { void err; return null; })
		: await resolveShortInviteUrl(raw);
	return resolved ?? raw;
}

async function handleOwnerInviteRoute(req: Request, p: string, deps: NetworkRouteDeps): Promise<Response | undefined> {
	if (p === "/api/network/invites" && req.method === "GET") {
		const nowMs = Date.now();
		const who = loadOrCreateIdentity(deps.dataDir, deps.defaultName).displayName || "dotz";
		const inviteUrlBase = resolveEffectiveNetSettings(deps.dataDir).effectiveInviteUrlBase;
		const items = [...listInvites(deps.dataDir)]
			.reverse()
			.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
			.map(r => {
				const status = inviteStatus(r, nowMs);
				const code = r.code || "";
				const inviteUrl = r.shortUrl || (code ? buildInviteUrl(code, inviteUrlBase) : "");
				const shareText = inviteUrl ? buildInviteShareText(who, inviteUrl, r.note) : "";
				let qrSvg: string | undefined;
				if (status === "active" && inviteUrl) { try { qrSvg = renderQrSvg(inviteUrl); } catch (err) { void err; } }
				return { nonce: r.nonce, createdAt: r.createdAt, expiresAt: r.expiresAt, note: r.note, code, inviteUrl, shareText, ...(qrSvg ? { qrSvg } : {}), status, usedBy: r.usedBy, usedByName: r.usedByName, usedAt: r.usedAt };
			});
		return json({ items });
	}
	if (p === "/api/network/invites" && req.method === "POST") {
		if (deps.isAgent) return ownerOnlyResponse();
		const b = await body(req);
		const created = createInvite(deps.dataDir, { ttlHours: typeof b.ttlHours === "number" ? b.ttlHours : undefined, note: typeof b.note === "string" ? b.note : undefined, directUrl: typeof b.directUrl === "string" ? b.directUrl : undefined, relayUrl: typeof b.relayUrl === "string" ? b.relayUrl : undefined });
		const inviteUrlBase = resolveEffectiveNetSettings(deps.dataDir).effectiveInviteUrlBase;
		const short = deps.inviteShortener?.create
			? await deps.inviteShortener.create(created.code, inviteUrlBase).catch(err => { void err; return null; })
			: await createShortInviteLink(created.code, inviteUrlBase);
		if (short) attachInviteShortLink(deps.dataDir, created.invite.nonce, short);
		const inviteUrl = short?.url ?? buildInviteUrl(created.code, inviteUrlBase);
		const shareText = buildInviteShareText(created.invite.profile.displayName || "dotz", inviteUrl, created.invite.note);
		let qrSvg: string | undefined;
		try { qrSvg = renderQrSvg(inviteUrl); } catch (err) { void err; }
		deps.broadcast({ kind: "net_event", event: "invites_updated" });
		return json({ ok: true, ...created, inviteUrl, ...(qrSvg ? { qrSvg } : {}), shareText }, 201);
	}
	if (p === "/api/network/invites/preview" && req.method === "POST") {
		const b = await body(req);
		const invite = parseInviteCode(await resolveInviteInput(String(b.code ?? ""), deps));
		const me = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
		const existing = getContact(deps.dataDir, invite.profile.userId);
		return json({
			ok: true,
			invite: { nonce: invite.nonce, displayName: invite.profile.displayName, userId: invite.profile.userId, note: invite.note || "", expiresAt: invite.expiresAt, hasDirect: Boolean(invite.profile.endpoints.directUrl), hasRelay: Boolean(invite.profile.endpoints.relayUrl) },
			isSelf: invite.profile.userId === me.userId,
			existingStatus: existing ? existing.status : null,
		});
	}
	if (p === "/api/network/invites/accept" && req.method === "POST") {
		if (deps.isAgent) return ownerOnlyResponse();
		const b = await body(req);
		const invite = parseInviteCode(await resolveInviteInput(String(b.code ?? ""), deps));
		const beforeEffective = resolveEffectiveNetSettings(deps.dataDir);
		const { req: acceptReq, contact } = buildInviteAccept(deps.dataDir, invite);
		if (!beforeEffective.effectiveRelayUrl && invite.profile.endpoints.relayUrl) {
			saveNetSettings(deps.dataDir, { peerRelayUrl: invite.profile.endpoints.relayUrl });
			deps.onRelayChanged?.();
		}
		const me = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
		const effective = resolveEffectiveNetSettings(deps.dataDir);
		const delivery = await deliverInviteAccept({ identity: me, invite, acceptReq, fallbackRelayUrl: effective.effectiveRelayUrl, dataDir: deps.dataDir });
		return json({ ok: true, contact, delivery }, 201);
	}
	const delMatch = /^\/api\/network\/invites\/([^/]+)$/.exec(p);
	if (delMatch && req.method === "DELETE") {
		if (deps.isAgent) return ownerOnlyResponse();
		const nonce = decodeSegment(delMatch[1]!);
		const popped = popInvite(deps.dataDir, nonce);
		if (!popped) return json({ error: "초대 코드를 찾을 수 없어요" }, 404);
		if (popped.shortUrl && popped.shortId && popped.shortRevokeToken) {
			const rev = deps.inviteShortener?.revoke
				? deps.inviteShortener.revoke(popped.shortUrl, popped.shortId, popped.shortRevokeToken)
				: revokeShortInviteLink(popped.shortUrl, popped.shortId, popped.shortRevokeToken);
			void rev.catch(err => { void err; });
		}
		deps.broadcast({ kind: "net_event", event: "invites_updated" });
		return json({ ok: true, nonce });
	}
	return undefined;
}

export async function routeNetworkOwner(
	req: Request,
	url: URL,
	deps: NetworkRouteDeps,
): Promise<Response | undefined> {
	const p = url.pathname;
	if (!p.startsWith("/api/network")) return undefined;

	try {
		if (p === "/api/network/me" && req.method === "GET") {
			const id = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
			const settings = loadNetSettings(deps.dataDir);
			const effective = resolveEffectiveNetSettings(deps.dataDir);
			const relayProvision = deps.relayProvisioner?.status
				? deps.relayProvisioner.status()
				: checkRelayProvisionStatus({ dataDir: deps.dataDir });
			const tunnelMethod = activeAutoTunnelMethod();
			const meshHelperCount = countMeshHelpers(deps.dataDir);
			const readiness = diagnoseNetworkReadiness({
				effectiveDirectUrl: effective.effectiveDirectUrl,
				effectiveRelayUrl: effective.effectiveRelayUrl,
				directSource: effective.directSource,
				meshHelperCount,
			});
			return json({
				identity: publicProfile(id, { directUrl: effective.effectiveDirectUrl, relayUrl: effective.effectiveRelayUrl }),
				settings,
				effective,
				relayProvision,
				readiness,
				...(tunnelMethod ? { tunnelMethod } : {}),
			});
		}
		if (p === "/api/network/me" && req.method === "PATCH") {
			if (deps.isAgent) return ownerOnlyResponse();
			const b = await body(req);
			const peerRelayPatch = b.peerRelayUrl !== undefined ? { peerRelayUrl: b.peerRelayUrl } : b.relayUrl === "" ? { peerRelayUrl: "" } : {};
			saveNetSettings(deps.dataDir, { displayName: b.displayName, directUrl: b.directUrl, relayUrl: b.relayUrl, inviteUrlBase: b.inviteUrlBase, ...peerRelayPatch, ...(typeof b.autoTunnel === "boolean" ? { autoTunnel: b.autoTunnel } : {}) });
			const snap = buildSettingsSnapshot(deps.dataDir, deps.defaultName, undefined, deps.relayProvisioner?.status);
			const readiness = diagnoseNetworkReadiness({ effectiveDirectUrl: snap.effective.effectiveDirectUrl, effectiveRelayUrl: snap.effective.effectiveRelayUrl, directSource: snap.effective.directSource, meshHelperCount: countMeshHelpers(deps.dataDir) });
			if (b.relayUrl !== undefined || b.peerRelayUrl !== undefined) deps.onRelayChanged?.();
			deps.broadcast({ kind: "net_event", event: "settings_updated", ...snap, readiness });
			if (b.directUrl !== undefined || b.relayUrl !== undefined || b.peerRelayUrl !== undefined) {
				void broadcastEndpointUpdate({ dataDir: deps.dataDir, defaultName: deps.defaultName, endpoints: { directUrl: snap.effective.effectiveDirectUrl, relayUrl: snap.effective.effectiveRelayUrl } }).catch(err => { void err; });
			}
			return json({ ok: true, ...snap, readiness });
		}
		if (p === "/api/network/contacts" && req.method === "GET") {
			return json({ items: listContacts(deps.dataDir), sharedSpaces: listSharedSpacesSummary(deps.dataDir) });
		}
		const inviteRes = await handleOwnerInviteRoute(req, p, deps);
		if (inviteRes) return inviteRes;
		if (p === "/api/network/connect/auto" && req.method === "POST") {
			if (deps.isAgent) return ownerOnlyResponse();
			const localPort = deps.localPort ?? 7420;
			const entryCheckDisabled = !entryCheckOn();
			const result = deps.autoConnector
				? await deps.autoConnector({ dataDir: deps.dataDir, localPort, entryCheckDisabled })
				: await autoConnectNetwork({ dataDir: deps.dataDir, localPort, entryCheckDisabled });
			if (!result.ok) {
				return json({ ok: false, code: result.code, error: result.error, ...(result.installHint ? { installHint: result.installHint } : {}), ...(result.detail ? { detail: result.detail } : {}) }, result.status);
			}
			if (result.method === "tailscale_funnel" || result.method === "quick_tunnel") saveNetSettings(deps.dataDir, { autoTunnel: true });
			const snap = buildSettingsSnapshot(deps.dataDir, deps.defaultName, result.url, deps.relayProvisioner?.status);
			deps.broadcast({ kind: "net_event", event: "settings_updated", ...snap });
			void broadcastEndpointUpdate({ dataDir: deps.dataDir, defaultName: deps.defaultName, endpoints: { directUrl: snap.effective.effectiveDirectUrl, relayUrl: snap.effective.effectiveRelayUrl } }).catch(err => { void err; });
			return json({ ok: true, method: result.method, directUrl: result.url, ...snap });
		}
		if (p === "/api/network/threads" && req.method === "GET") {
			const contactId = url.searchParams.get("contactId")?.trim() || undefined;
			return json({ items: listThreads(deps.dataDir, contactId) });
		}
		if (p === "/api/network/threads" && req.method === "POST") {
			const b = await body(req);
			const contactId = typeof b.contactId === "string" ? b.contactId.trim() : "";
			const topic = typeof b.topic === "string" ? b.topic.trim() : "";
			const text = typeof b.text === "string" ? b.text.trim() : "";
			const kind = b.kind === "proposal" ? "proposal" : "message";
			if (!contactId || !topic || !text) throw new NetA2AError("contactId, topic, text를 모두 입력해 주세요", 400);
			const contact = getContact(deps.dataDir, contactId);
			if (!contact) throw new NetContactError("연락처를 찾을 수 없어요", 404);
			if (contact.status !== "active") throw new NetContactError("활성화된 연락처에만 대화를 시작할 수 있어요", 403);
			const thread = createThread(deps.dataDir, { contactId, contactName: contact.displayName, topic, initialText: text, kind });
			const delivery = await sealAndDeliverA2A(deps, contactId, kind === "proposal" ? "a2a_proposal" : "a2a_message", { threadId: thread.id, topic: thread.topic, text });
			deps.broadcast({ kind: "net_event", event: "thread_updated", thread: trimThreadForEvent(thread) });
			return json({ ok: true, thread, delivery }, 201);
		}
		if (p === "/api/network/mesh/pull" && req.method === "POST") {
			const me = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
			const { replay } = guardsFor(deps);
			const result = await pullFromMeshHelpers({ dataDir: deps.dataDir, identity: me, onEnvelope: async env => { await ingestEnvelope(deps, env, replay, { maxSkewMs: MESH_TTL_MS }); } });
			return json({ ok: true, ...result });
		}
		if (p === "/api/network/relay/pull" && req.method === "POST") {
			const b = await body(req);
			const customRelay = typeof b.relayUrl === "string" && b.relayUrl.trim() ? b.relayUrl.trim() : undefined;
			if (deps.isAgent && customRelay) return ownerOnlyResponse();
			const effective = resolveEffectiveNetSettings(deps.dataDir);
			const rawRelayUrl = customRelay ?? effective.effectiveRelayUrl;
			if (!rawRelayUrl) throw new NetContactError("릴레이 주소가 설정되어 있지 않아요", 400);
			const relayUrl = assertSafeRemoteOrigin(rawRelayUrl, { label: "릴레이 주소" });
			const me = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
			const result = await pullRelayInbox({ identity: me, relayUrl, dataDir: deps.dataDir, onEnvelope: createRelayEnvelopeHandler(deps) });
			return json({ ok: true, ...result });
		}
		if (p === "/api/network/relay/provision" && req.method === "POST") {
			if (deps.isAgent) return ownerOnlyResponse();
			const result = deps.relayProvisioner?.provision ? await deps.relayProvisioner.provision(deps.dataDir) : await provisionUserRelay({ dataDir: deps.dataDir });
			if (!result.ok) return json({ ok: false, code: result.code, error: result.error, ...(result.loginHint ? { loginHint: result.loginHint } : {}), ...(result.detail ? { detail: result.detail } : {}) }, result.status);
			deps.onRelayChanged?.();
			const id = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
			const relayProvision = deps.relayProvisioner?.status ? deps.relayProvisioner.status() : checkRelayProvisionStatus({ dataDir: deps.dataDir });
			const identity = publicProfile(id, { directUrl: result.effective.effectiveDirectUrl, relayUrl: result.effective.effectiveRelayUrl });
			deps.broadcast({ kind: "net_event", event: "settings_updated", identity, settings: result.settings, effective: result.effective, relayProvision });
			return json({ ok: true, relayUrl: result.relayUrl, identity, settings: result.settings, effective: result.effective, relayProvision });
		}
		if (p === "/api/network/relay/login" && req.method === "POST") {
			if (deps.isAgent) return ownerOnlyResponse();
			const result = deps.relayProvisioner?.login ? await deps.relayProvisioner.login() : await startWranglerLogin();
			return json(result, result.ok ? 200 : (result.status ?? 500));
		}

		const contactRes = await handleOwnerContactRoute(req, p, deps);
		if (contactRes) return contactRes;
		const threadRes = await handleOwnerThreadRoute(req, p, deps);
		if (threadRes) return threadRes;

		return undefined;
	} catch (err) {
		return errorResponse(err);
	}
}
