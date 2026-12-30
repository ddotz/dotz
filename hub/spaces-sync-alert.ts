import { randomUUID } from "node:crypto";
import { getContact, resolveEffectiveNetSettings, type NetContact } from "./net-contacts.ts";
import { loadOrCreateIdentity, sealEnvelope } from "./net-crypto.ts";
import { deliverEnvelope, type DeliveryResult } from "./net-transport.ts";
import { getSpace, SpaceError, withSpaceLock } from "./spaces.ts";
import { broadcastSpaceChanged } from "./spaces-refresh.ts";
import {
	assertActiveEditor,
	findSpaceBySharedId,
	macFieldsForAlert,
	macForSpaceOp,
	pushActivity,
	readSpaceSharing,
	recordSeenOp,
	SPACE_ALERT_BODY_MAX,
	SPACE_ALERT_KEY_MAX,
	SPACE_ALERT_TITLE_MAX,
	truncateAlertText,
	verifySpaceMac,
	writeSpaceSharing,
	type SharedMember,
} from "./spaces-sync-core.ts";

export type SpaceAlertEvent = {
	spaceId: string;
	sharedId: string;
	opId: string;
	title: string;
	body: string;
	at: string;
	authorId: string;
	authorName: string;
	alertKey?: string;
	watch?: string;
};

type PreparedSpaceAlert = {
	opId: string;
	kind: "space_alert";
	members: SharedMember[];
	selfUserId: string;
	payload: Record<string, unknown>;
	nowMs: number;
};

export type SpaceAlertInboundResult =
	| { kind: "done"; result: Record<string, unknown>; spaceAlert?: SpaceAlertEvent }
	| { kind: "need_sync"; spaceId: string };

export async function deliverToMember(
	dataDir: string,
	contact: NetContact,
	kind: string,
	payload: unknown,
	now?: number,
): Promise<DeliveryResult> {
	const me = loadOrCreateIdentity(dataDir);
	const settings = resolveEffectiveNetSettings(dataDir);
	const envelope = sealEnvelope({ sender: me, recipientUserId: contact.userId, recipientKxPub: contact.kxPub, kind, payload, now });
	return deliverEnvelope({ identity: me, contact, envelope, fallbackRelayUrl: settings.effectiveRelayUrl, dataDir });
}

export async function deliverToOtherMembers(
	dataDir: string,
	members: readonly SharedMember[],
	selfUserId: string,
	kind: string,
	payload: unknown,
	now?: number,
): Promise<number> {
	const targets = members
		.filter(m => m.userId !== selfUserId)
		.map(m => getContact(dataDir, m.userId))
		.filter((c): c is NetContact => Boolean(c && c.status === "active"));
	if (!targets.length) return 0;
	const results = await Promise.all(targets.map(c => deliverToMember(dataDir, c, kind, payload, now)));
	return results.filter(r => r.ok).length;
}

export function prepareLocalSpaceAlert(
	dataDir: string,
	opts: {
		spaceId: string;
		title?: string;
		body: string;
		alertKey?: string;
		authorKind?: "human" | "agent";
		now?: number;
	},
): PreparedSpaceAlert | undefined {
	if (typeof opts.body !== "string" || !opts.body.trim()) {
		throw new SpaceError("알림 내용이 비어 있어요", 400);
	}
	const sharing = readSpaceSharing(dataDir, opts.spaceId);
	if (!sharing || sharing.revoked || (sharing.role !== "owner" && sharing.role !== "editor")) return undefined;
	const me = loadOrCreateIdentity(dataDir);
	if (!sharing.members.some(m => m.userId !== me.userId)) return undefined;

	const nowMs = opts.now ?? Date.now();
	const at = new Date(nowMs).toISOString();
	const opId = randomUUID();
	const rawTitle = typeof opts.title === "string" && opts.title.trim() ? opts.title : (getSpace(dataDir, opts.spaceId)?.meta.title || opts.spaceId);
	const title = truncateAlertText(rawTitle, SPACE_ALERT_TITLE_MAX) || opts.spaceId;
	const body = truncateAlertText(opts.body, SPACE_ALERT_BODY_MAX);
	const alertKey = typeof opts.alertKey === "string" && opts.alertKey.trim() ? truncateAlertText(opts.alertKey, SPACE_ALERT_KEY_MAX) : undefined;
	const authorKind = opts.authorKind ?? "human";

	recordSeenOp(sharing, opId);
	pushActivity(sharing, {
		id: opId,
		at,
		authorId: me.userId,
		authorName: me.displayName,
		authorKind,
		kind: "alert",
		summary: truncateAlertText(body, 160),
	});
	writeSpaceSharing(dataDir, sharing);

	const mac = macForSpaceOp(
		sharing.spaceKey,
		macFieldsForAlert({
			sharedId: sharing.sharedId,
			keyVersion: sharing.keyVersion,
			opId,
			authorId: me.userId,
			title,
			body,
			at,
			...(alertKey ? { alertKey } : {}),
		}),
	);
	const payload = {
		opId,
		sharedId: sharing.sharedId,
		keyVersion: sharing.keyVersion,
		authorId: me.userId,
		authorName: me.displayName,
		authorKind,
		title,
		body,
		at,
		...(alertKey ? { alertKey } : {}),
		mac,
	};
	return { opId, kind: "space_alert", members: [...sharing.members], selfUserId: me.userId, payload, nowMs };
}

export async function broadcastSpaceAlert(
	dataDir: string,
	opts: {
		spaceId: string;
		title?: string;
		body: string;
		alertKey?: string;
		authorKind?: "human" | "agent";
		now?: number;
	},
): Promise<{ sent: number; opId?: string }> {
	if (typeof opts.body !== "string" || !opts.body.trim()) {
		throw new SpaceError("알림 내용이 비어 있어요", 400);
	}
	const prepared = await withSpaceLock(dataDir, opts.spaceId, () => prepareLocalSpaceAlert(dataDir, opts));
	if (!prepared) return { sent: 0 };
	const sent = await deliverToOtherMembers(dataDir, prepared.members, prepared.selfUserId, prepared.kind, prepared.payload, prepared.nowMs);
	return { sent, opId: prepared.opId };
}

export function handleSpaceAlert(
	dataDir: string,
	contact: NetContact,
	payload: Record<string, unknown>,
	broadcast: (ev: unknown) => void,
): SpaceAlertInboundResult {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId.trim() : "";
	const opId = typeof payload.opId === "string" ? payload.opId.trim() : "";
	const keyVersion = typeof payload.keyVersion === "number" && Number.isFinite(payload.keyVersion) ? Math.trunc(payload.keyVersion) : 0;
	const rawTitle = typeof payload.title === "string" ? payload.title : "";
	const rawBody = typeof payload.body === "string" ? payload.body : "";
	const at = typeof payload.at === "string" ? payload.at : "";
	if (
		!sharedId ||
		!opId ||
		opId.length > 128 ||
		keyVersion < 1 ||
		rawTitle.length > SPACE_ALERT_TITLE_MAX ||
		!rawBody.trim() ||
		rawBody.length > SPACE_ALERT_BODY_MAX ||
		!at.trim() ||
		at.length > 64 ||
		Number.isNaN(Date.parse(at))
	) {
		throw new SpaceError("알림 패킷 형식이 올바르지 않아요", 400);
	}
	if (payload.alertKey !== undefined && (typeof payload.alertKey !== "string" || payload.alertKey.length > SPACE_ALERT_KEY_MAX)) {
		throw new SpaceError("알림 패킷 형식이 올바르지 않아요", 400);
	}
	const rawAlertKey = typeof payload.alertKey === "string" ? payload.alertKey : undefined;

	const found = findSpaceBySharedId(dataDir, sharedId);
	if (!found) throw new SpaceError("공유 스페이스를 찾지 못했어요", 404);
	const { spaceId, sharing } = found;
	const member = assertActiveEditor(sharing, contact.userId);
	if (keyVersion !== sharing.keyVersion) {
		if (keyVersion > sharing.keyVersion) return { kind: "need_sync", spaceId };
		throw new SpaceError("공유 키 버전이 일치하지 않아요", 403);
	}
	const authorId = typeof payload.authorId === "string" && payload.authorId ? payload.authorId : contact.userId;
	if (authorId !== contact.userId) throw new SpaceError("작성자 ID가 발신자와 일치하지 않아요", 403);

	const fields = macFieldsForAlert({
		sharedId,
		keyVersion,
		opId,
		authorId,
		title: rawTitle,
		body: rawBody,
		at,
		...(rawAlertKey !== undefined ? { alertKey: rawAlertKey } : {}),
	});
	if (!verifySpaceMac(sharing.spaceKey, fields, payload.mac)) {
		throw new SpaceError("공유 스페이스 인증(MAC)에 실패했어요", 403);
	}
	if (sharing.seenOps.includes(opId)) {
		return { kind: "done", result: { ok: true, kind: "space_alert", spaceId, opId, duplicate: true } };
	}

	const authorName = member.displayName || contact.displayName;
	const title = truncateAlertText(rawTitle, SPACE_ALERT_TITLE_MAX) || getSpace(dataDir, spaceId)?.meta.title || spaceId;
	const body = truncateAlertText(rawBody, SPACE_ALERT_BODY_MAX);
	const alertKey = rawAlertKey && rawAlertKey.trim() ? truncateAlertText(rawAlertKey, SPACE_ALERT_KEY_MAX) : undefined;

	recordSeenOp(sharing, opId);
	pushActivity(sharing, {
		id: opId,
		at,
		authorId,
		authorName,
		authorKind: payload.authorKind === "agent" ? "agent" : "human",
		kind: "alert",
		summary: truncateAlertText(body, 160),
	});
	writeSpaceSharing(dataDir, sharing);
	broadcastSpaceChanged(broadcast, spaceId, "updated");

	return {
		kind: "done",
		result: { ok: true, kind: "space_alert", spaceId, opId },
		spaceAlert: { spaceId, sharedId, opId, title, body, at, authorId, authorName, ...(alertKey ? { alertKey } : {}) },
	};
}

export function buildWatchSpaceAlerts(
	dataDir: string,
	spaceIds: readonly string[],
	watchName: string,
	body: string,
	authorName: string,
	at = new Date().toISOString(),
): SpaceAlertEvent[] {
	const trimmed = body.trim();
	if (!trimmed || !spaceIds.length) return [];
	const stamp = Date.now().toString(36);
	return spaceIds.map((spaceId, i) => ({
		spaceId,
		sharedId: spaceId,
		opId: `watch-${watchName}-${stamp}-${i}`,
		title: getSpace(dataDir, spaceId)?.meta.title || spaceId,
		body: trimmed,
		at,
		authorId: "gateway",
		authorName,
		alertKey: `watch:${watchName}`,
		watch: watchName,
	}));
}

export function broadcastWatchSpaceAlerts(
	dataDir: string,
	spaceIds: readonly string[],
	watchName: string,
	body: string,
	onError?: (msg: string) => void,
): void {
	const trimmed = body.trim();
	if (!trimmed || !spaceIds.length) return;
	for (const spaceId of spaceIds) {
		const title = getSpace(dataDir, spaceId)?.meta.title || spaceId;
		void broadcastSpaceAlert(dataDir, {
			spaceId,
			title,
			body: trimmed,
			alertKey: `watch:${watchName}`,
			authorKind: "agent",
		}).catch(err => onError?.(`space alert ${spaceId} failed: ${err instanceof Error ? err.message : String(err)}`));
	}
}
