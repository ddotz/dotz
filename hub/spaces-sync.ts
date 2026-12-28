import { randomUUID } from "node:crypto";
import { getContact, resolveEffectiveNetSettings, type NetContact } from "./net-contacts.ts";
import { loadOrCreateIdentity, sealEnvelope, type NetEnvelope } from "./net-crypto.ts";
import { deliverEnvelope, type DeliveryResult } from "./net-transport.ts";
import { createSpace, getSpace, patchSpaceState, removeSpace, SpaceError, updateSpace, withSpaceLock } from "./spaces.ts";
import { broadcastSpaceChanged, broadcastSpaceState } from "./spaces-refresh.ts";
import {
	assertActiveEditor, assertActiveMember, assertHtmlValidAndHashed, buildLocalStateOpClocks,
	cloneItemClocks, cloneKeyClocks, findSpaceBySharedId, generateSpaceKey, INTERNAL_SPACE_KEYS,
	isPlainObject, macFieldsForMembersUpdate, macFieldsForSnapshot, macFieldsForStateOp,
	macFieldsForUiUpdate, macForSpaceOp, mergeSharedStateData, parseMembers, pushActivity,
	readSpaceSharing, recordSeenOp, sanitizePlainRecord, sanitizeRemovedItems, seedClocksFromData,
	sha256Hex, stripInternalSpaceKeys, stripInternalStatePatch, summarizeStatePatch,
	verifySpaceMac, writeSpaceSharing,
	type KeyClock, type SharedMember, type SpaceRole, type SpaceSharing,
} from "./spaces-sync-core.ts";

export { canEditSpace, findSpaceBySharedId, generateSpaceKey, macForSpaceOp, mergeSharedStateData, publicSharingView, readSpaceSharing, sha256Hex, sharedSummaryOf } from "./spaces-sync-core.ts";
export type { IncomingStateOp, KeyClock, PublicSpaceSharing, SharedMember, SharedSummary, SpaceActivityEntry, SpaceRole, SpaceSharing, StateMergeClocks } from "./spaces-sync-core.ts";

export type PreparedSpaceOp = {
	opId?: string;
	kind: "space_state_op" | "space_ui_update" | "space_deleted";
	members: SharedMember[];
	selfUserId: string;
	payload: Record<string, unknown>;
	nowMs: number;
};

type InboundLockedResult =
	| { kind: "done"; result: Record<string, unknown> }
	| { kind: "need_sync"; spaceId: string }
	| { kind: "deliver_snapshot"; spaceId: string; snapshotPayload: Record<string, unknown> };

async function deliverToMember(dataDir: string, contact: NetContact, kind: string, payload: unknown, now?: number): Promise<DeliveryResult> {
	const me = loadOrCreateIdentity(dataDir);
	const settings = resolveEffectiveNetSettings(dataDir);
	const envelope = sealEnvelope({ sender: me, recipientUserId: contact.userId, recipientKxPub: contact.kxPub, kind, payload, now });
	return deliverEnvelope({ identity: me, contact, envelope, fallbackRelayUrl: settings.effectiveRelayUrl, dataDir });
}

async function deliverToOtherMembers(dataDir: string, members: readonly SharedMember[], selfUserId: string, kind: string, payload: unknown, now?: number): Promise<number> {
	let sent = 0;
	for (const m of members) {
		if (m.userId === selfUserId) continue;
		const contact = getContact(dataDir, m.userId);
		if (!contact || contact.status !== "active") continue;
		if ((await deliverToMember(dataDir, contact, kind, payload, now)).ok) sent++;
	}
	return sent;
}

function requireSharedSpace(dataDir: string, sharedId: string): { spaceId: string; sharing: SpaceSharing } {
	const found = findSpaceBySharedId(dataDir, sharedId);
	if (!found) throw new SpaceError("공유 스페이스를 찾지 못했어요", 404);
	return found;
}

function applyMemberMembership(sharing: SpaceSharing, meUserId: string, members: SharedMember[], rotatedKey?: string): boolean {
	sharing.members = members;
	const selfMember = members.find(m => m.userId === meUserId);
	if (!selfMember) {
		sharing.revoked = true;
		sharing.spaceKey = "";
		return false;
	}
	sharing.role = selfMember.role;
	if (rotatedKey !== undefined) {
		sharing.spaceKey = rotatedKey;
		delete sharing.revoked;
	}
	return true;
}

export async function shareSpaceWithContact(
	dataDir: string,
	opts: { spaceId: string; contactId: string; role?: "editor" | "viewer"; now?: number },
): Promise<{ sharing: SpaceSharing; delivery: DeliveryResult }> {
	const prepared = await withSpaceLock(dataDir, opts.spaceId, () => {
		const space = getSpace(dataDir, opts.spaceId);
		if (!space) throw new SpaceError("스페이스를 찾지 못했어요", 404);
		const contact = getContact(dataDir, opts.contactId);
		if (!contact) throw new SpaceError("연락처를 찾을 수 없어요", 404);
		if (contact.status !== "active") throw new SpaceError("활성화된 연락처에만 공유할 수 있어요", 403);
		const me = loadOrCreateIdentity(dataDir);
		if (contact.userId === me.userId) throw new SpaceError("자기 자신에게는 공유할 수 없어요", 400);

		const nowMs = opts.now ?? Date.now();
		const nowIso = new Date(nowMs).toISOString();
		const memberRole: "editor" | "viewer" = opts.role === "viewer" ? "viewer" : "editor";
		let sharing = readSpaceSharing(dataDir, opts.spaceId);

		const sharedState = stripInternalSpaceKeys(space.state.data);
		if (!sharing) {
			const seeded = seedClocksFromData(sharedState, { lamport: 1, authorId: me.userId });
			sharing = {
				spaceId: space.meta.id,
				sharedId: `sh_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
				ownerId: me.userId,
				role: "owner",
				keyVersion: 1,
				spaceKey: generateSpaceKey(),
				lamport: 1,
				uiLamport: 1,
				members: [{ userId: me.userId, displayName: me.displayName, role: "owner", joinedAt: nowIso }],
				keyClocks: seeded.keyClocks,
				itemClocks: seeded.itemClocks,
				seenOps: [],
				activity: [],
			};
		} else if (sharing.role !== "owner" || sharing.ownerId !== me.userId || sharing.revoked) {
			throw new SpaceError("스페이스 소유자만 공유 멤버를 관리할 수 있어요", 403);
		}

		const existingOtherIds = sharing.members.filter(m => m.userId !== me.userId && m.userId !== contact.userId).map(m => m.userId);
		const idx = sharing.members.findIndex(m => m.userId === contact.userId);
		const wasDemoted = idx >= 0 && sharing.members[idx]!.role === "editor" && memberRole === "viewer";
		const memberRecord: SharedMember = {
			userId: contact.userId,
			displayName: contact.displayName,
			role: memberRole,
			joinedAt: idx >= 0 ? sharing.members[idx]!.joinedAt : nowIso,
		};
		if (idx >= 0) sharing.members[idx] = memberRecord;
		else sharing.members.push(memberRecord);
		if (wasDemoted) {
			sharing.spaceKey = generateSpaceKey();
			sharing.keyVersion += 1;
		}

		pushActivity(sharing, {
			at: nowIso,
			authorId: me.userId,
			authorName: me.displayName,
			authorKind: "human",
			kind: wasDemoted ? "member" : "share",
			summary: wasDemoted
				? `${contact.displayName}님을 보기 전용으로 변경하고 키를 갱신했어요 (v${sharing.keyVersion})`
				: `${contact.displayName}님과 공유 (${memberRole === "viewer" ? "보기 전용" : "편집 가능"})`,
		});
		writeSpaceSharing(dataDir, sharing);

		const membersSnapshot = [...sharing.members];
		const invitePayload = {
			sharedId: sharing.sharedId,
			title: space.meta.title,
			description: space.meta.description,
			icon: space.meta.icon,
			html: space.html,
			htmlHash: sha256Hex(space.html),
			uiRev: space.meta.uiRev,
			state: sharedState,
			spaceKey: sharing.spaceKey,
			keyVersion: sharing.keyVersion,
			lamport: sharing.lamport,
			uiLamport: sharing.uiLamport ?? sharing.lamport,
			keyClocks: cloneKeyClocks(sharing.keyClocks),
			itemClocks: cloneItemClocks(sharing.itemClocks),
			members: membersSnapshot,
			role: memberRole,
			ownerId: me.userId,
			ownerName: me.displayName,
		};
		const otherKind = wasDemoted ? "space_key_rotate" : "space_members_update";
		const otherPayload = wasDemoted
			? { sharedId: sharing.sharedId, spaceKey: sharing.spaceKey, keyVersion: sharing.keyVersion, members: membersSnapshot }
			: {
					sharedId: sharing.sharedId,
					keyVersion: sharing.keyVersion,
					members: membersSnapshot,
					mac: macForSpaceOp(sharing.spaceKey, macFieldsForMembersUpdate({ sharedId: sharing.sharedId, keyVersion: sharing.keyVersion, members: membersSnapshot })),
				};
		return { sharing, contact, nowMs, invitePayload, existingOtherIds, otherKind, otherPayload };
	});

	const delivery = await deliverToMember(dataDir, prepared.contact, "space_invite", prepared.invitePayload, prepared.nowMs);
	for (const uid of prepared.existingOtherIds) {
		const other = getContact(dataDir, uid);
		if (other && other.status === "active") await deliverToMember(dataDir, other, prepared.otherKind, prepared.otherPayload, prepared.nowMs);
	}
	return { sharing: prepared.sharing, delivery };
}

export async function removeSharedMember(
	dataDir: string,
	opts: { spaceId: string; targetUserId: string; now?: number },
): Promise<{ sharing: SpaceSharing; deliveries: Record<string, DeliveryResult> }> {
	const prepared = await withSpaceLock(dataDir, opts.spaceId, () => {
		const sharing = readSpaceSharing(dataDir, opts.spaceId);
		if (!sharing) throw new SpaceError("공유 중인 스페이스가 아니에요", 404);
		const me = loadOrCreateIdentity(dataDir);
		if (sharing.role !== "owner" || sharing.ownerId !== me.userId || sharing.revoked) {
			throw new SpaceError("스페이스 소유자만 공유를 해제할 수 있어요", 403);
		}
		if (opts.targetUserId === me.userId) throw new SpaceError("소유자는 공유에서 제거할 수 없어요", 400);
		const target = sharing.members.find(m => m.userId === opts.targetUserId);
		if (!target) throw new SpaceError("공유 멤버를 찾을 수 없어요", 404);

		const nowMs = opts.now ?? Date.now();
		sharing.members = sharing.members.filter(m => m.userId !== opts.targetUserId);
		sharing.spaceKey = generateSpaceKey();
		sharing.keyVersion += 1;
		pushActivity(sharing, {
			at: new Date(nowMs).toISOString(),
			authorId: me.userId,
			authorName: me.displayName,
			authorKind: "human",
			kind: "member",
			summary: `${target.displayName}님의 공유를 해제하고 키를 갱신했어요 (v${sharing.keyVersion})`,
		});
		writeSpaceSharing(dataDir, sharing);

		const membersSnapshot = [...sharing.members];
		return {
			sharing,
			nowMs,
			remainingIds: membersSnapshot.filter(m => m.userId !== me.userId).map(m => m.userId),
			rotatePayload: { sharedId: sharing.sharedId, spaceKey: sharing.spaceKey, keyVersion: sharing.keyVersion, members: membersSnapshot },
			revokedPayload: { sharedId: sharing.sharedId, keyVersion: sharing.keyVersion },
		};
	});

	const deliveries: Record<string, DeliveryResult> = {};
	for (const uid of prepared.remainingIds) {
		const c = getContact(dataDir, uid);
		if (c && c.status === "active") deliveries[uid] = await deliverToMember(dataDir, c, "space_key_rotate", prepared.rotatePayload, prepared.nowMs);
	}
	const removedContact = getContact(dataDir, opts.targetUserId);
	if (removedContact && removedContact.status === "active") {
		deliveries[opts.targetUserId] = await deliverToMember(dataDir, removedContact, "space_revoked", prepared.revokedPayload, prepared.nowMs);
	}
	return { sharing: prepared.sharing, deliveries };
}

export function prepareLocalStateChange(
	dataDir: string,
	opts: {
		spaceId: string;
		patch: { set?: Record<string, unknown>; unset?: string[]; replace?: Record<string, unknown> };
		prevData?: Record<string, unknown>;
		nextData?: Record<string, unknown>;
		authorKind?: "human" | "agent";
		summary?: string;
		now?: number;
	},
): PreparedSpaceOp | undefined {
	const sharing = readSpaceSharing(dataDir, opts.spaceId);
	if (!sharing || sharing.revoked || (sharing.role !== "owner" && sharing.role !== "editor")) return undefined;
	const cleanPatch = stripInternalStatePatch(opts.patch);
	if (cleanPatch.empty) return undefined;
	const me = loadOrCreateIdentity(dataDir);
	const nowMs = opts.now ?? Date.now();
	const nowIso = new Date(nowMs).toISOString();
	const nextLamport = sharing.lamport + 1;
	const opId = randomUUID();
	const { opItemClocks, removedItems } = buildLocalStateOpClocks(sharing, cleanPatch, opts.prevData, { lamport: nextLamport, authorId: me.userId });

	sharing.lamport = nextLamport;
	recordSeenOp(sharing, opId);
	const authorKind = opts.authorKind ?? "human";
	pushActivity(sharing, {
		id: opId,
		at: nowIso,
		authorId: me.userId,
		authorName: me.displayName,
		authorKind,
		kind: "state",
		summary: opts.summary?.trim() || summarizeStatePatch(cleanPatch),
	});
	writeSpaceSharing(dataDir, sharing);

	const opBody = {
		...(cleanPatch.set !== undefined ? { set: cleanPatch.set } : {}),
		...(cleanPatch.unset !== undefined ? { unset: cleanPatch.unset } : {}),
		...(cleanPatch.replace !== undefined ? { replace: cleanPatch.replace } : {}),
		...(Object.keys(opItemClocks).length ? { itemClocks: opItemClocks } : {}),
		...(Object.keys(removedItems).length ? { removedItems } : {}),
	};
	const mac = macForSpaceOp(sharing.spaceKey, macFieldsForStateOp({ sharedId: sharing.sharedId, keyVersion: sharing.keyVersion, opId, lamport: nextLamport, authorId: me.userId, ...opBody }));
	const payload = { opId, sharedId: sharing.sharedId, keyVersion: sharing.keyVersion, lamport: nextLamport, authorId: me.userId, authorName: me.displayName, authorKind, ts: nowIso, ...opBody, mac };
	return { opId, kind: "space_state_op", members: [...sharing.members], selfUserId: me.userId, payload, nowMs };
}

export function prepareLocalUiChange(
	dataDir: string,
	opts: { spaceId: string; html: string; title: string; description?: string; uiRev: number; authorKind?: "human" | "agent"; now?: number; htmlChanged?: boolean },
): PreparedSpaceOp | undefined {
	const sharing = readSpaceSharing(dataDir, opts.spaceId);
	if (!sharing || sharing.revoked || (sharing.role !== "owner" && sharing.role !== "editor")) return undefined;
	const me = loadOrCreateIdentity(dataDir);
	const nowMs = opts.now ?? Date.now();
	const opId = randomUUID();
	sharing.lamport += 1;
	sharing.uiLamport = sharing.lamport;
	if (opts.htmlChanged !== false) sharing.uiAuthorId = me.userId;
	recordSeenOp(sharing, opId);
	const authorKind = opts.authorKind ?? "human";
	pushActivity(sharing, { id: opId, at: new Date(nowMs).toISOString(), authorId: me.userId, authorName: me.displayName, authorKind, kind: "ui", summary: `화면 업데이트 (v${opts.uiRev})` });
	writeSpaceSharing(dataDir, sharing);

	const htmlHash = sha256Hex(opts.html);
	const mac = macForSpaceOp(
		sharing.spaceKey,
		macFieldsForUiUpdate({ sharedId: sharing.sharedId, keyVersion: sharing.keyVersion, lamport: sharing.lamport, title: opts.title, description: opts.description, htmlHash, uiRev: opts.uiRev, authorId: me.userId, opId }),
	);
	const payload = {
		opId,
		sharedId: sharing.sharedId,
		keyVersion: sharing.keyVersion,
		lamport: sharing.lamport,
		title: opts.title,
		...(opts.description !== undefined ? { description: opts.description } : {}),
		html: opts.html,
		htmlHash,
		uiRev: opts.uiRev,
		authorId: me.userId,
		authorName: me.displayName,
		authorKind,
		mac,
	};
	return { kind: "space_ui_update", members: [...sharing.members], selfUserId: me.userId, payload, nowMs };
}

export function prepareSpaceDeleteSync(dataDir: string, spaceId: string, now?: number): PreparedSpaceOp | undefined {
	const sharing = readSpaceSharing(dataDir, spaceId);
	if (!sharing || sharing.revoked || sharing.role !== "owner") return undefined;
	const me = loadOrCreateIdentity(dataDir);
	if (sharing.ownerId !== me.userId) return undefined;
	const nowMs = now ?? Date.now();
	return {
		kind: "space_deleted",
		members: [...sharing.members],
		selfUserId: me.userId,
		payload: { sharedId: sharing.sharedId, keyVersion: sharing.keyVersion, deletedBy: me.userId, deletedAt: new Date(nowMs).toISOString() },
		nowMs,
	};
}

export async function deliverPreparedSpaceOp(
	dataDir: string,
	prepared: PreparedSpaceOp,
): Promise<{ opId?: string; sent: number; total?: number }> {
	const sent = await deliverToOtherMembers(dataDir, prepared.members, prepared.selfUserId, prepared.kind, prepared.payload, prepared.nowMs);
	const total = prepared.kind === "space_deleted" ? prepared.members.filter(m => m.userId !== prepared.selfUserId).length : undefined;
	return { ...(prepared.opId ? { opId: prepared.opId } : {}), sent, ...(total !== undefined ? { total } : {}) };
}

export async function broadcastLocalStateChange(
	dataDir: string,
	opts: {
		spaceId: string;
		patch: { set?: Record<string, unknown>; unset?: string[]; replace?: Record<string, unknown> };
		prevData?: Record<string, unknown>;
		nextData?: Record<string, unknown>;
		authorKind?: "human" | "agent";
		summary?: string;
		now?: number;
	},
): Promise<{ opId?: string; sent: number }> {
	const prepared = await withSpaceLock(dataDir, opts.spaceId, () => prepareLocalStateChange(dataDir, opts));
	if (!prepared) return { sent: 0 };
	return deliverPreparedSpaceOp(dataDir, prepared);
}

export async function broadcastLocalUiChange(
	dataDir: string,
	opts: { spaceId: string; html: string; title: string; description?: string; uiRev: number; authorKind?: "human" | "agent"; now?: number; htmlChanged?: boolean },
): Promise<{ sent: number }> {
	const prepared = await withSpaceLock(dataDir, opts.spaceId, () => prepareLocalUiChange(dataDir, opts));
	if (!prepared) return { sent: 0 };
	return { sent: (await deliverPreparedSpaceOp(dataDir, prepared)).sent };
}

export async function requestSpaceSync(dataDir: string, spaceId: string, now?: number): Promise<DeliveryResult> {
	const sharing = readSpaceSharing(dataDir, spaceId);
	if (!sharing) throw new SpaceError("공유 중인 스페이스가 아니에요", 404);
	const me = loadOrCreateIdentity(dataDir);
	const targetUid = sharing.ownerId !== me.userId ? sharing.ownerId : sharing.members.find(m => m.userId !== me.userId)?.userId;
	if (!targetUid) return { ok: false, error: "동기화를 요청할 상대가 없어요" };
	const contact = getContact(dataDir, targetUid);
	if (!contact || contact.status !== "active") return { ok: false, error: "동기화를 요청할 활성 연락처가 없어요" };
	return deliverToMember(dataDir, contact, "space_sync_request", { sharedId: sharing.sharedId, haveKeyVersion: sharing.keyVersion, haveLamport: sharing.lamport }, now);
}

function handleSpaceInvite(dataDir: string, contact: NetContact, payload: Record<string, unknown>, broadcast: (ev: unknown) => void): Record<string, unknown> {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId.trim() : "";
	const title = typeof payload.title === "string" ? payload.title.trim() : "";
	const spaceKey = typeof payload.spaceKey === "string" ? payload.spaceKey : "";
	const keyVersion = typeof payload.keyVersion === "number" && payload.keyVersion >= 1 ? Math.trunc(payload.keyVersion) : 1;
	if (!sharedId || !title || spaceKey.length < 16) throw new SpaceError("공유 초대 데이터가 올바르지 않아요", 400);
	const stateData = isPlainObject(payload.state) ? stripInternalSpaceKeys(sanitizePlainRecord(payload.state)) : {};
	const html = assertHtmlValidAndHashed(payload.html, payload.htmlHash, stateData);
	const role: SpaceRole = payload.role === "viewer" ? "viewer" : "editor";
	const ownerId = typeof payload.ownerId === "string" && payload.ownerId ? payload.ownerId : contact.userId;
	if (ownerId !== contact.userId) throw new SpaceError("공유 초대 발신자가 소유자와 일치하지 않아요", 403);
	const ownerName = typeof payload.ownerName === "string" && payload.ownerName.trim() ? payload.ownerName.trim() : contact.displayName;
	const lamport = typeof payload.lamport === "number" && payload.lamport >= 1 ? Math.trunc(payload.lamport) : 1;
	const uiLamport = typeof payload.uiLamport === "number" && payload.uiLamport >= 1 ? Math.trunc(payload.uiLamport) : lamport;
	const members = parseMembers(payload.members);
	const me = loadOrCreateIdentity(dataDir);
	if (!members.some(m => m.userId === me.userId)) members.push({ userId: me.userId, displayName: me.displayName, role, joinedAt: new Date().toISOString() });
	if (!members.some(m => m.userId === ownerId)) members.unshift({ userId: ownerId, displayName: ownerName, role: "owner", joinedAt: new Date().toISOString() });

	const seeded = seedClocksFromData(stateData, { lamport, authorId: ownerId });
	const keyClocks = isPlainObject(payload.keyClocks) ? cloneKeyClocks(payload.keyClocks as Record<string, KeyClock>) : seeded.keyClocks;
	const itemClocks = isPlainObject(payload.itemClocks) ? cloneItemClocks(payload.itemClocks as Record<string, Record<string, KeyClock>>) : seeded.itemClocks;
	const nowIso = new Date().toISOString();

	const existing = findSpaceBySharedId(dataDir, sharedId);
	if (existing) {
		if (existing.sharing.ownerId !== contact.userId) throw new SpaceError("공유 스페이스 소유자만 초대를 갱신할 수 있어요", 403);
		if (keyVersion < existing.sharing.keyVersion) throw new SpaceError("오래된 공유 키 버전의 초대예요", 409);
		const curSpace = getSpace(dataDir, existing.spaceId);
		if (keyVersion > existing.sharing.keyVersion || uiLamport >= (existing.sharing.uiLamport ?? 0)) {
			updateSpace(dataDir, existing.spaceId, {
				title,
				description: typeof payload.description === "string" ? payload.description : undefined,
				icon: typeof payload.icon === "string" ? payload.icon : undefined,
				html,
				actor: ownerName,
				reason: "shared-invite-sync",
			});
		}
		const merged =
			curSpace && keyVersion === existing.sharing.keyVersion && lamport < existing.sharing.lamport
				? mergeSharedStateData(curSpace.state.data, { keyClocks: existing.sharing.keyClocks, itemClocks: existing.sharing.itemClocks }, { lamport, authorId: ownerId, replace: stateData, itemClocks })
				: { data: stateData, keyClocks, itemClocks };
		if (curSpace) for (const k of INTERNAL_SPACE_KEYS) if (Object.prototype.hasOwnProperty.call(curSpace.state.data, k)) merged.data[k] = curSpace.state.data[k];
		const nextState = patchSpaceState(dataDir, existing.spaceId, { replace: merged.data, actor: ownerName });
		const nextSharing: SpaceSharing = {
			...existing.sharing,
			role,
			keyVersion,
			spaceKey,
			lamport: Math.max(existing.sharing.lamport, lamport),
			uiLamport: Math.max(existing.sharing.uiLamport ?? 0, uiLamport),
			members,
			keyClocks: merged.keyClocks,
			itemClocks: merged.itemClocks,
			revoked: undefined,
		};
		pushActivity(nextSharing, { at: nowIso, authorId: ownerId, authorName: ownerName, authorKind: "human", kind: "share", summary: `${ownerName}님이 공유 설정을 업데이트했어요` });
		writeSpaceSharing(dataDir, nextSharing);
		broadcastSpaceChanged(broadcast, existing.spaceId, "updated");
		broadcastSpaceState(broadcast, existing.spaceId, nextState);
		return { ok: true, kind: "space_invite", spaceId: existing.spaceId, updated: true };
	}

	const created = createSpace(dataDir, {
		title,
		description: typeof payload.description === "string" ? payload.description : undefined,
		icon: typeof payload.icon === "string" ? payload.icon : undefined,
		html,
		state: stateData,
		actor: ownerName,
	});
	writeSpaceSharing(dataDir, {
		spaceId: created.meta.id,
		sharedId,
		ownerId,
		role,
		keyVersion,
		spaceKey,
		lamport,
		uiLamport,
		members,
		keyClocks,
		itemClocks,
		seenOps: [],
		activity: [{ id: randomUUID(), at: nowIso, authorId: ownerId, authorName: ownerName, authorKind: "human", kind: "share", summary: `${ownerName}님이 스페이스를 공유했어요` }],
	});
	broadcastSpaceChanged(broadcast, created.meta.id, "created");
	return { ok: true, kind: "space_invite", spaceId: created.meta.id };
}

function handleSpaceStateOp(dataDir: string, contact: NetContact, payload: Record<string, unknown>, broadcast: (ev: unknown) => void): InboundLockedResult {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId : "";
	const opId = typeof payload.opId === "string" ? payload.opId : "";
	const keyVersion = typeof payload.keyVersion === "number" ? Math.trunc(payload.keyVersion) : 0;
	const lamport = typeof payload.lamport === "number" ? Math.trunc(payload.lamport) : 0;
	if (!sharedId || !opId || lamport < 1) throw new SpaceError("상태 동기화 패킷 형식이 올바르지 않아요", 400);
	const { spaceId, sharing } = requireSharedSpace(dataDir, sharedId);
	const member = assertActiveEditor(sharing, contact.userId);
	if (keyVersion !== sharing.keyVersion) {
		if (keyVersion > sharing.keyVersion) return { kind: "need_sync", spaceId };
		throw new SpaceError("공유 키 버전이 일치하지 않아요", 403);
	}
	const set = isPlainObject(payload.set) ? sanitizePlainRecord(payload.set) : undefined;
	const unset = Array.isArray(payload.unset) ? payload.unset.filter((x): x is string => typeof x === "string") : undefined;
	const replace = isPlainObject(payload.replace) ? sanitizePlainRecord(payload.replace) : undefined;
	const itemClocks = isPlainObject(payload.itemClocks) ? cloneItemClocks(payload.itemClocks as Record<string, Record<string, KeyClock>>) : undefined;
	const removedItems = sanitizeRemovedItems(payload.removedItems);
	const authorId = typeof payload.authorId === "string" && payload.authorId ? payload.authorId : contact.userId;
	if (authorId !== contact.userId) throw new SpaceError("작성자 ID가 발신자와 일치하지 않아요", 403);

	const fields = macFieldsForStateOp({ sharedId, keyVersion, opId, lamport, authorId, set, unset, replace, itemClocks, removedItems });
	if (!verifySpaceMac(sharing.spaceKey, fields, payload.mac)) throw new SpaceError("공유 스페이스 인증(MAC)에 실패했어요", 403);
	if (sharing.seenOps.includes(opId)) return { kind: "done", result: { ok: true, kind: "space_state_op", spaceId, duplicate: true } };

	const current = getSpace(dataDir, spaceId);
	if (!current) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const cleanOp = stripInternalStatePatch({ set, unset, replace });
	const merged = mergeSharedStateData(current.state.data, { keyClocks: sharing.keyClocks, itemClocks: sharing.itemClocks }, { lamport, authorId, set: cleanOp.set, unset: cleanOp.unset, replace: cleanOp.replace, itemClocks, removedItems });
	const authorName = member.displayName || contact.displayName;
	const nextState = patchSpaceState(dataDir, spaceId, { replace: merged.data, actor: authorName });

	sharing.lamport = Math.max(sharing.lamport, lamport);
	sharing.keyClocks = merged.keyClocks;
	sharing.itemClocks = merged.itemClocks;
	recordSeenOp(sharing, opId);
	pushActivity(sharing, {
		id: opId,
		at: typeof payload.ts === "string" ? payload.ts : new Date().toISOString(),
		authorId,
		authorName,
		authorKind: payload.authorKind === "agent" ? "agent" : "human",
		kind: "state",
		summary: summarizeStatePatch({ set, unset, replace }),
	});
	writeSpaceSharing(dataDir, sharing);
	broadcastSpaceState(broadcast, spaceId, nextState);
	return { kind: "done", result: { ok: true, kind: "space_state_op", spaceId, rev: nextState.rev } };
}

function handleSpaceUiUpdate(dataDir: string, contact: NetContact, payload: Record<string, unknown>, broadcast: (ev: unknown) => void): InboundLockedResult {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId : "";
	const keyVersion = typeof payload.keyVersion === "number" ? Math.trunc(payload.keyVersion) : 0;
	const lamport = typeof payload.lamport === "number" ? Math.trunc(payload.lamport) : 0;
	const uiRev = typeof payload.uiRev === "number" ? Math.trunc(payload.uiRev) : 1;
	const title = typeof payload.title === "string" ? payload.title.trim() : "";
	if (!sharedId || !title || lamport < 1) throw new SpaceError("화면 동기화 패킷 형식이 올바르지 않아요", 400);
	const { spaceId, sharing } = requireSharedSpace(dataDir, sharedId);
	const member = assertActiveEditor(sharing, contact.userId);
	if (keyVersion !== sharing.keyVersion) {
		if (keyVersion > sharing.keyVersion) return { kind: "need_sync", spaceId };
		throw new SpaceError("공유 키 버전이 일치하지 않아요", 403);
	}
	const html = assertHtmlValidAndHashed(payload.html, payload.htmlHash);
	const authorId = typeof payload.authorId === "string" && payload.authorId ? payload.authorId : contact.userId;
	if (authorId !== contact.userId) throw new SpaceError("작성자 ID가 발신자와 일치하지 않아요", 403);
	const description = typeof payload.description === "string" ? payload.description : undefined;
	const rawOpId = typeof payload.opId === "string" && payload.opId ? payload.opId : undefined;
	const fields = macFieldsForUiUpdate({ sharedId, keyVersion, lamport, title, description, htmlHash: String(payload.htmlHash), uiRev, authorId, ...(rawOpId ? { opId: rawOpId } : {}) });
	if (!verifySpaceMac(sharing.spaceKey, fields, payload.mac)) throw new SpaceError("공유 스페이스 인증(MAC)에 실패했어요", 403);

	const opId = rawOpId ?? `ui:${authorId}:${lamport}:${String(payload.htmlHash)}`;
	if (sharing.seenOps.includes(opId)) return { kind: "done", result: { ok: true, kind: "space_ui_update", spaceId, duplicate: true } };
	const prevUiLamport = sharing.uiLamport ?? 0;
	if (lamport < prevUiLamport || (lamport === prevUiLamport && authorId <= (sharing.uiAuthorId ?? ""))) {
		recordSeenOp(sharing, opId);
		writeSpaceSharing(dataDir, sharing);
		return { kind: "done", result: { ok: true, kind: "space_ui_update", spaceId, stale: true } };
	}

	const authorName = member.displayName || contact.displayName;
	const updated = updateSpace(dataDir, spaceId, { title, description, html, actor: authorName, reason: "shared-ui-update" });
	sharing.lamport = Math.max(sharing.lamport, lamport);
	sharing.uiLamport = lamport;
	sharing.uiAuthorId = authorId;
	recordSeenOp(sharing, opId);
	pushActivity(sharing, { id: opId, at: new Date().toISOString(), authorId, authorName, authorKind: payload.authorKind === "agent" ? "agent" : "human", kind: "ui", summary: `${authorName}님이 화면을 업데이트했어요 (v${updated.meta.uiRev})` });
	writeSpaceSharing(dataDir, sharing);
	broadcastSpaceChanged(broadcast, spaceId, "updated");
	return { kind: "done", result: { ok: true, kind: "space_ui_update", spaceId, uiRev: updated.meta.uiRev } };
}

function handleSpaceKeyRotate(dataDir: string, contact: NetContact, payload: Record<string, unknown>, broadcast: (ev: unknown) => void): Record<string, unknown> {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId : "";
	const keyVersion = typeof payload.keyVersion === "number" ? Math.trunc(payload.keyVersion) : 0;
	const spaceKey = typeof payload.spaceKey === "string" ? payload.spaceKey : "";
	if (!sharedId || spaceKey.length < 16) throw new SpaceError("키 갱신 패킷 형식이 올바르지 않아요", 400);
	const { spaceId, sharing } = requireSharedSpace(dataDir, sharedId);
	if (contact.userId !== sharing.ownerId) throw new SpaceError("스페이스 소유자만 암호화 키를 갱신할 수 있어요", 403);
	if (keyVersion <= sharing.keyVersion) throw new SpaceError("키 버전이 현재보다 높아야 해요", 400);
	const me = loadOrCreateIdentity(dataDir);
	const nextMembers = parseMembers(payload.members);
	sharing.keyVersion = keyVersion;
	if (nextMembers.length > 0) {
		applyMemberMembership(sharing, me.userId, nextMembers, spaceKey);
	} else {
		sharing.spaceKey = spaceKey;
		delete sharing.revoked;
	}
	pushActivity(sharing, {
		at: new Date().toISOString(),
		authorId: contact.userId,
		authorName: contact.displayName,
		authorKind: "human",
		kind: "member",
		summary: sharing.revoked ? `${contact.displayName}님이 공유에서 제외했어요` : `공유 암호화 키가 갱신됐어요 (v${keyVersion})`,
	});
	writeSpaceSharing(dataDir, sharing);
	broadcastSpaceChanged(broadcast, spaceId, "updated");
	return { ok: true, kind: "space_key_rotate", spaceId, keyVersion, ...(sharing.revoked ? { revoked: true } : {}) };
}

function handleSpaceRevoked(dataDir: string, contact: NetContact, payload: Record<string, unknown>, broadcast: (ev: unknown) => void): Record<string, unknown> {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId : "";
	if (!sharedId) throw new SpaceError("공유 해제 패킷 형식이 올바르지 않아요", 400);
	const { spaceId, sharing } = requireSharedSpace(dataDir, sharedId);
	if (contact.userId !== sharing.ownerId) throw new SpaceError("스페이스 소유자만 공유를 해제할 수 있어요", 403);
	sharing.revoked = true;
	sharing.spaceKey = "";
	if (typeof payload.keyVersion === "number" && payload.keyVersion > sharing.keyVersion) sharing.keyVersion = Math.trunc(payload.keyVersion);
	pushActivity(sharing, { at: new Date().toISOString(), authorId: contact.userId, authorName: contact.displayName, authorKind: "human", kind: "member", summary: `${contact.displayName}님이 공유를 해제했어요` });
	writeSpaceSharing(dataDir, sharing);
	broadcastSpaceChanged(broadcast, spaceId, "updated");
	return { ok: true, kind: "space_revoked", spaceId, revoked: true };
}

function handleSpaceMembersUpdate(dataDir: string, contact: NetContact, payload: Record<string, unknown>, broadcast: (ev: unknown) => void): InboundLockedResult {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId : "";
	const keyVersion = typeof payload.keyVersion === "number" ? Math.trunc(payload.keyVersion) : 0;
	const members = parseMembers(payload.members);
	if (!sharedId || members.length === 0) throw new SpaceError("멤버 목록 패킷 형식이 올바르지 않아요", 400);
	const { spaceId, sharing } = requireSharedSpace(dataDir, sharedId);
	if (contact.userId !== sharing.ownerId || sharing.revoked) {
		throw new SpaceError("멤버 목록을 갱신할 권한이 없어요", 403);
	}
	if (keyVersion !== sharing.keyVersion) {
		if (keyVersion > sharing.keyVersion) return { kind: "need_sync", spaceId };
		throw new SpaceError("멤버 목록을 갱신할 권한이 없어요", 403);
	}
	if (!verifySpaceMac(sharing.spaceKey, macFieldsForMembersUpdate({ sharedId, keyVersion, members }), payload.mac)) {
		throw new SpaceError("공유 스페이스 인증(MAC)에 실패했어요", 403);
	}
	applyMemberMembership(sharing, loadOrCreateIdentity(dataDir).userId, members);
	writeSpaceSharing(dataDir, sharing);
	broadcastSpaceChanged(broadcast, spaceId, "updated");
	return { kind: "done", result: { ok: true, kind: "space_members_update", spaceId, ...(sharing.revoked ? { revoked: true } : {}) } };
}

function handleSpaceSyncRequest(dataDir: string, contact: NetContact, payload: Record<string, unknown>): InboundLockedResult {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId : "";
	if (!sharedId) throw new SpaceError("동기화 요청 패킷 형식이 올바르지 않아요", 400);
	const { spaceId, sharing } = requireSharedSpace(dataDir, sharedId);
	const member = assertActiveMember(sharing, contact.userId);
	const space = getSpace(dataDir, spaceId);
	if (!space) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const me = loadOrCreateIdentity(dataDir);
	const htmlHash = sha256Hex(space.html);
	const uiLamport = sharing.uiLamport ?? sharing.lamport;
	const haveKeyVersion = typeof payload.haveKeyVersion === "number" ? Math.trunc(payload.haveKeyVersion) : 0;
	const includeKey = sharing.ownerId === me.userId && haveKeyVersion < sharing.keyVersion;
	const sharedState = stripInternalSpaceKeys(space.state.data);
	const mac = macForSpaceOp(
		sharing.spaceKey,
		macFieldsForSnapshot({ sharedId: sharing.sharedId, keyVersion: sharing.keyVersion, lamport: sharing.lamport, uiLamport, title: space.meta.title, description: space.meta.description, htmlHash, uiRev: space.meta.uiRev, state: sharedState, members: sharing.members }),
	);
	return {
		kind: "deliver_snapshot",
		spaceId,
		snapshotPayload: {
			sharedId: sharing.sharedId,
			keyVersion: sharing.keyVersion,
			lamport: sharing.lamport,
			uiLamport,
			title: space.meta.title,
			...(space.meta.description !== undefined ? { description: space.meta.description } : {}),
			...(space.meta.icon !== undefined ? { icon: space.meta.icon } : {}),
			html: space.html,
			htmlHash,
			uiRev: space.meta.uiRev,
			state: sharedState,
			keyClocks: cloneKeyClocks(sharing.keyClocks),
			itemClocks: cloneItemClocks(sharing.itemClocks),
			members: [...sharing.members],
			role: member.role,
			...(includeKey ? { spaceKey: sharing.spaceKey } : {}),
			mac,
		},
	};
}

function handleSpaceSnapshot(dataDir: string, contact: NetContact, payload: Record<string, unknown>, broadcast: (ev: unknown) => void): Record<string, unknown> {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId : "";
	const keyVersion = typeof payload.keyVersion === "number" ? Math.trunc(payload.keyVersion) : 0;
	const lamport = typeof payload.lamport === "number" ? Math.trunc(payload.lamport) : 0;
	const uiLamport = typeof payload.uiLamport === "number" ? Math.trunc(payload.uiLamport) : lamport;
	const uiRev = typeof payload.uiRev === "number" ? Math.trunc(payload.uiRev) : 1;
	const title = typeof payload.title === "string" ? payload.title.trim() : "";
	if (!sharedId || !title || keyVersion < 1 || lamport < 1) throw new SpaceError("스냅샷 패킷 형식이 올바르지 않아요", 400);
	const { spaceId, sharing } = requireSharedSpace(dataDir, sharedId);
	if (keyVersion < sharing.keyVersion) throw new SpaceError("오래된 키 버전의 스냅샷이에요", 409);

	const stateData = isPlainObject(payload.state) ? stripInternalSpaceKeys(sanitizePlainRecord(payload.state)) : {};
	const html = assertHtmlValidAndHashed(payload.html, payload.htmlHash, stateData);
	const members = parseMembers(payload.members);
	if (members.length === 0) throw new SpaceError("스냅샷 멤버 목록이 비어 있어요", 400);

	let verifyKey = sharing.spaceKey;
	if (keyVersion > sharing.keyVersion) {
		if (contact.userId !== sharing.ownerId) throw new SpaceError("소유자만 키 버전이 높은 스냅샷을 보낼 수 있어요", 403);
		const newKey = typeof payload.spaceKey === "string" ? payload.spaceKey : "";
		if (newKey.length < 16) throw new SpaceError("스냅샷 암호화 키가 누락됐어요", 400);
		verifyKey = newKey;
	} else {
		assertActiveEditor(sharing, contact.userId);
	}
	const description = typeof payload.description === "string" ? payload.description : undefined;
	if (!verifySpaceMac(verifyKey, macFieldsForSnapshot({ sharedId, keyVersion, lamport, uiLamport, title, description, htmlHash: String(payload.htmlHash), uiRev, state: stateData, members }), payload.mac)) {
		throw new SpaceError("공유 스페이스 스냅샷 인증(MAC)에 실패했어요", 403);
	}
	const me = loadOrCreateIdentity(dataDir);
	if (!applyMemberMembership(sharing, me.userId, members, verifyKey)) {
		sharing.keyVersion = keyVersion;
		writeSpaceSharing(dataDir, sharing);
		broadcastSpaceChanged(broadcast, spaceId, "updated");
		return { ok: true, kind: "space_snapshot", spaceId, revoked: true };
	}

	const current = getSpace(dataDir, spaceId);
	if (!current) throw new SpaceError("스페이스를 찾지 못했어요", 404);
	const incomingItemClocks = isPlainObject(payload.itemClocks) ? cloneItemClocks(payload.itemClocks as Record<string, Record<string, KeyClock>>) : undefined;
	const merged = mergeSharedStateData(current.state.data, { keyClocks: sharing.keyClocks, itemClocks: sharing.itemClocks }, { lamport, authorId: contact.userId, replace: stripInternalSpaceKeys(stateData), itemClocks: incomingItemClocks });
	const nextState = patchSpaceState(dataDir, spaceId, { replace: merged.data, actor: contact.displayName });
	if (uiLamport > (sharing.uiLamport ?? 0)) {
		updateSpace(dataDir, spaceId, { title, description, icon: typeof payload.icon === "string" ? payload.icon : undefined, html, actor: contact.displayName, reason: "shared-snapshot-sync" });
		sharing.uiLamport = uiLamport;
		sharing.uiAuthorId = contact.userId;
	}
	sharing.keyVersion = keyVersion;
	sharing.lamport = Math.max(sharing.lamport, lamport);
	sharing.keyClocks = merged.keyClocks;
	sharing.itemClocks = merged.itemClocks;
	writeSpaceSharing(dataDir, sharing);
	broadcastSpaceChanged(broadcast, spaceId, "updated");
	broadcastSpaceState(broadcast, spaceId, nextState);
	return { ok: true, kind: "space_snapshot", spaceId, keyVersion, rev: nextState.rev };
}

function handleSpaceDeleted(dataDir: string, contact: NetContact, payload: Record<string, unknown>, broadcast: (ev: unknown) => void): Record<string, unknown> {
	const sharedId = typeof payload.sharedId === "string" ? payload.sharedId.trim() : "";
	if (!sharedId) throw new SpaceError("공유 삭제 패킷 형식이 올바르지 않아요", 400);
	const found = findSpaceBySharedId(dataDir, sharedId);
	if (!found) return { ok: true, kind: "space_deleted", alreadyRemoved: true };
	const { spaceId, sharing } = found;
	if (contact.userId !== sharing.ownerId) throw new SpaceError("스페이스 소유자만 공유 스페이스를 삭제할 수 있어요", 403);
	if (!removeSpace(dataDir, spaceId)) return { ok: true, kind: "space_deleted", alreadyRemoved: true };
	broadcastSpaceChanged(broadcast, spaceId, "deleted");
	return { ok: true, kind: "space_deleted", spaceId, removed: true };
}

export async function handleInboundSpaceEnvelope(opts: {
	dataDir: string;
	contact: NetContact;
	envelope: NetEnvelope;
	payload: Record<string, unknown>;
	broadcast: (ev: unknown) => void;
}): Promise<Record<string, unknown>> {
	const { dataDir, contact, envelope, payload, broadcast } = opts;
	if (envelope.kind !== "space_revoked" && envelope.kind !== "space_deleted" && !contact.policy.sharedSpaces) {
		throw new SpaceError("이 연락처와의 공유 스페이스 권한이 꺼져 있어요", 403);
	}
	const sharedId = typeof payload.sharedId === "string" && payload.sharedId.trim() ? payload.sharedId.trim() : "";
	const found = sharedId ? findSpaceBySharedId(dataDir, sharedId) : undefined;
	const lockKey = found ? found.spaceId : `shared:${sharedId || envelope.envelopeId}`;

	const dispatchLocked = (): InboundLockedResult => {
		if (envelope.kind === "space_invite") return { kind: "done", result: handleSpaceInvite(dataDir, contact, payload, broadcast) };
		if (envelope.kind === "space_state_op") return handleSpaceStateOp(dataDir, contact, payload, broadcast);
		if (envelope.kind === "space_ui_update") return handleSpaceUiUpdate(dataDir, contact, payload, broadcast);
		if (envelope.kind === "space_key_rotate") return { kind: "done", result: handleSpaceKeyRotate(dataDir, contact, payload, broadcast) };
		if (envelope.kind === "space_revoked") return { kind: "done", result: handleSpaceRevoked(dataDir, contact, payload, broadcast) };
		if (envelope.kind === "space_deleted") return { kind: "done", result: handleSpaceDeleted(dataDir, contact, payload, broadcast) };
		if (envelope.kind === "space_members_update") return handleSpaceMembersUpdate(dataDir, contact, payload, broadcast);
		if (envelope.kind === "space_sync_request") return handleSpaceSyncRequest(dataDir, contact, payload);
		if (envelope.kind === "space_snapshot") return { kind: "done", result: handleSpaceSnapshot(dataDir, contact, payload, broadcast) };
		throw new SpaceError("지원하지 않는 공유 스페이스 메시지 종류예요", 400);
	};

	const locked = await withSpaceLock(dataDir, lockKey, async () => {
		if (!found && sharedId) {
			const resolvedLater = findSpaceBySharedId(dataDir, sharedId);
			if (resolvedLater && resolvedLater.spaceId !== lockKey) {
				return withSpaceLock(dataDir, resolvedLater.spaceId, dispatchLocked);
			}
		}
		return dispatchLocked();
	});

	if (locked.kind === "need_sync") {
		try {
			await requestSpaceSync(dataDir, locked.spaceId);
		} catch (err) {
			console.warn("space sync request failed:", err instanceof Error ? err.message : String(err));
		}
		throw new SpaceError("공유 키 버전이 일치하지 않아요", 409);
	}
	if (locked.kind === "deliver_snapshot") {
		const delivery = await deliverToMember(dataDir, contact, "space_snapshot", locked.snapshotPayload);
		return { ok: true, kind: "space_sync_request", spaceId: locked.spaceId, sent: delivery.ok };
	}
	return locked.result;
}
