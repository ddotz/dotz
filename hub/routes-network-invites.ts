import { renderQrSvg } from "./net-auto-tunnel.ts";
import {
	attachInviteShortLink, buildInviteAccept, buildInviteUrl, createInvite, extractInviteCode, getContact,
	inviteStatus, listInvites, NetContactError, parseInviteCode, popInvite, resolveEffectiveNetSettings,
	saveNetSettings, type InviteSpaceRef,
} from "./net-contacts.ts";
import { loadOrCreateIdentity } from "./net-crypto.ts";
import {
	createShortInviteLink, extractShortInviteUrl, resolveShortInviteUrl, revokeShortInviteLink,
	type InviteShortener,
} from "./net-invite-short.ts";
import { deliverInviteAccept, type DeliveryResult } from "./net-transport.ts";
import { body, json } from "./routes-util.ts";
import { getSpace } from "./spaces.ts";
import { readSpaceSharing } from "./spaces-sync-core.ts";
import { shareSpaceWithContact } from "./spaces-sync.ts";

type InviteRouteDeps = {
	dataDir: string;
	broadcast: (ev: unknown) => void;
	defaultName?: string;
	isAgent?: boolean;
	onRelayChanged?: () => void;
	inviteShortener?: InviteShortener;
};

export type SpaceShareAutoResult = {
	ok: boolean;
	spaceId: string;
	title: string;
	role: "editor" | "viewer";
	skipped?: boolean;
	reason?: string;
	error?: string;
	delivery?: DeliveryResult;
};

function ownerOnlyResponse(): Response {
	return json({ ok: false, code: "owner_only", error: "이 작업은 주인이 직접 승인해야 해요" }, 403);
}

function decodeSegment(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		throw new NetContactError("경로 파라미터가 올바르지 않아요", 400);
	}
}

function buildInviteShareText(who: string, inviteUrl: string, note?: string, space?: InviteSpaceRef): string {
	const noteSuffix = note ? ` (${note})` : "";
	if (space) {
		return `${space.title} 스페이스 초대${noteSuffix}예요.\n아래 링크를 열면 dotz에서 바로 참여할 수 있어요:\n${inviteUrl}`;
	}
	return `${who}님의 dotz 초대${noteSuffix}예요.\n아래 링크를 열면 dotz에서 바로 연결할 수 있어요:\n${inviteUrl}`;
}

export async function tryAutoShareSpace(
	deps: { dataDir: string; defaultName?: string; broadcast: (ev: unknown) => void },
	contactId: string,
	space: InviteSpaceRef,
): Promise<SpaceShareAutoResult> {
	const sp = getSpace(deps.dataDir, space.id);
	if (!sp) return { ok: false, skipped: true, spaceId: space.id, title: space.title, role: space.role, reason: "space_not_found" };
	const sh = readSpaceSharing(deps.dataDir, space.id);
	const me = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
	if (sh && (sh.role !== "owner" || sh.ownerId !== me.userId || sh.revoked)) {
		return { ok: false, skipped: true, spaceId: space.id, title: space.title, role: space.role, reason: "not_owner" };
	}
	try {
		const res = await shareSpaceWithContact(deps.dataDir, { spaceId: space.id, contactId, role: space.role });
		deps.broadcast({ kind: "space_changed", id: space.id, action: "updated" });
		return { ok: true, spaceId: space.id, title: sp.meta.title.trim().slice(0, 60) || space.title, role: space.role, delivery: res.delivery };
	} catch (err) {
		return { ok: false, skipped: true, spaceId: space.id, title: space.title, role: space.role, error: err instanceof Error ? err.message : String(err) };
	}
}

async function resolveInviteInput(raw: string, deps: InviteRouteDeps): Promise<string> {
	if (extractInviteCode(raw) || !extractShortInviteUrl(raw)) return raw;
	const resolved = deps.inviteShortener?.resolve
		? await deps.inviteShortener.resolve(raw).catch(err => { void err; return null; })
		: await resolveShortInviteUrl(raw);
	return resolved ?? raw;
}

function resolveSpaceForInvite(deps: InviteRouteDeps, rawSpaceId: unknown, rawSpaceRole: unknown): { ok: true; space?: InviteSpaceRef } | { ok: false; response: Response } {
	if (rawSpaceId === undefined || rawSpaceId === null) return { ok: true };
	if (typeof rawSpaceId !== "string") throw new NetContactError("스페이스 ID 형식이 올바르지 않아요", 400);
	const spaceId = rawSpaceId.trim();
	if (!spaceId) return { ok: true };
	const sp = getSpace(deps.dataDir, spaceId);
	if (!sp) return { ok: false, response: json({ error: "스페이스를 찾지 못했어요" }, 404) };
	const sh = readSpaceSharing(deps.dataDir, spaceId);
	const me = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
	if (sh && (sh.role !== "owner" || sh.ownerId !== me.userId || sh.revoked)) {
		return { ok: false, response: json({ error: "스페이스 소유자만 스페이스 초대 링크를 만들 수 있어요" }, 403) };
	}
	if (rawSpaceRole !== undefined && rawSpaceRole !== "editor" && rawSpaceRole !== "viewer") {
		throw new NetContactError("스페이스 권한은 editor 또는 viewer여야 해요", 400);
	}
	const role: "editor" | "viewer" = rawSpaceRole === "viewer" ? "viewer" : "editor";
	return { ok: true, space: { id: sp.meta.id, title: sp.meta.title.trim().slice(0, 60) || sp.meta.id, role } };
}

export async function handleOwnerInviteRoute(req: Request, p: string, deps: InviteRouteDeps): Promise<Response | undefined> {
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
				const shareText = inviteUrl ? buildInviteShareText(who, inviteUrl, r.note, r.space) : "";
				let qrSvg: string | undefined;
				if (status === "active" && inviteUrl) { try { qrSvg = renderQrSvg(inviteUrl); } catch (err) { void err; } }
				return { nonce: r.nonce, createdAt: r.createdAt, expiresAt: r.expiresAt, note: r.note, ...(r.space ? { space: r.space } : {}), code, inviteUrl, shareText, ...(qrSvg ? { qrSvg } : {}), status, usedBy: r.usedBy, usedByName: r.usedByName, usedAt: r.usedAt };
			});
		return json({ items });
	}
	if (p === "/api/network/invites" && req.method === "POST") {
		if (deps.isAgent) return ownerOnlyResponse();
		const b = await body(req);
		const spaceCheck = resolveSpaceForInvite(deps, b.spaceId, b.spaceRole);
		if (!spaceCheck.ok) return spaceCheck.response;
		const created = createInvite(deps.dataDir, {
			ttlHours: typeof b.ttlHours === "number" ? b.ttlHours : undefined,
			note: typeof b.note === "string" ? b.note : undefined,
			space: spaceCheck.space,
			directUrl: typeof b.directUrl === "string" ? b.directUrl : undefined,
			relayUrl: typeof b.relayUrl === "string" ? b.relayUrl : undefined,
		});
		const inviteUrlBase = resolveEffectiveNetSettings(deps.dataDir).effectiveInviteUrlBase;
		const short = deps.inviteShortener?.create
			? await deps.inviteShortener.create(created.code, inviteUrlBase).catch(err => { void err; return null; })
			: await createShortInviteLink(created.code, inviteUrlBase);
		if (short) attachInviteShortLink(deps.dataDir, created.invite.nonce, short);
		const inviteUrl = short?.url ?? buildInviteUrl(created.code, inviteUrlBase);
		const shareText = buildInviteShareText(created.invite.profile.displayName || "dotz", inviteUrl, created.invite.note, created.invite.space);
		let qrSvg: string | undefined;
		try { qrSvg = renderQrSvg(inviteUrl); } catch (err) { void err; }
		deps.broadcast({ kind: "net_event", event: "invites_updated" });
		return json({ ok: true, ...created, ...(created.invite.space ? { space: created.invite.space } : {}), inviteUrl, ...(qrSvg ? { qrSvg } : {}), shareText }, 201);
	}
	if (p === "/api/network/invites/preview" && req.method === "POST") {
		const b = await body(req);
		const invite = parseInviteCode(await resolveInviteInput(String(b.code ?? ""), deps));
		const me = loadOrCreateIdentity(deps.dataDir, deps.defaultName);
		const existing = getContact(deps.dataDir, invite.profile.userId);
		return json({
			ok: true,
			invite: {
				nonce: invite.nonce,
				displayName: invite.profile.displayName,
				userId: invite.profile.userId,
				note: invite.note || "",
				expiresAt: invite.expiresAt,
				hasDirect: Boolean(invite.profile.endpoints.directUrl),
				hasRelay: Boolean(invite.profile.endpoints.relayUrl),
				...(invite.space ? { space: invite.space } : {}),
			},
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
		return json({ ok: true, contact, delivery, ...(invite.space ? { space: invite.space } : {}) }, 201);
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
