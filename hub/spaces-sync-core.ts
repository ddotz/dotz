import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./atomic.ts";
import { loadSpaces, SPACE_HTML_MAX, SpaceError, SPACES_DIR } from "./spaces.ts";
import { verifySpaceHtml } from "./spaces-verify.ts";

export type SpaceRole = "owner" | "editor" | "viewer";

export type SharedMember = {
	userId: string;
	displayName: string;
	role: SpaceRole;
	joinedAt: string;
};

export type KeyClock = {
	lamport: number;
	authorId: string;
};

export type SpaceActivityEntry = {
	id: string;
	at: string;
	authorId: string;
	authorName: string;
	authorKind: "human" | "agent";
	kind: "share" | "state" | "ui" | "member" | "alert";
	summary: string;
};

export type SpaceSharing = {
	spaceId: string;
	sharedId: string;
	ownerId: string;
	role: SpaceRole;
	keyVersion: number;
	spaceKey: string;
	lamport: number;
	uiLamport?: number;
	uiAuthorId?: string;
	members: SharedMember[];
	keyClocks: Record<string, KeyClock>;
	itemClocks: Record<string, Record<string, KeyClock>>;
	seenOps: string[];
	activity: SpaceActivityEntry[];
	revoked?: boolean;
};

export type PublicSpaceSharing = Omit<SpaceSharing, "spaceKey" | "keyClocks" | "itemClocks" | "seenOps">;

export type SharedSummary = {
	sharedId: string;
	ownerId: string;
	role: SpaceRole;
	keyVersion: number;
	memberCount: number;
	members: SharedMember[];
	revoked?: boolean;
};

export type StateMergeClocks = {
	keyClocks: Record<string, KeyClock>;
	itemClocks: Record<string, Record<string, KeyClock>>;
};

export type IncomingStateOp = {
	lamport: number;
	authorId: string;
	set?: Record<string, unknown>;
	unset?: string[];
	replace?: Record<string, unknown>;
	itemClocks?: Record<string, Record<string, KeyClock>>;
	removedItems?: Record<string, string[]>;
};

export const MAX_SEEN_OPS = 500;
const MAX_ACTIVITY = 200;
export const SPACE_ALERT_TITLE_MAX = 120;
export const SPACE_ALERT_BODY_MAX = 1500;
export const SPACE_ALERT_KEY_MAX = 120;

export function truncateAlertText(raw: string, max: number): string {
	const trimmed = raw.trim();
	if (trimmed.length <= max) return trimmed;
	let end = max;
	const code = trimmed.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	return trimmed.slice(0, end);
}
const VALID_ROLES = new Set<SpaceRole>(["owner", "editor", "viewer"]);
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const INTERNAL_SPACE_KEYS = new Set(["_pendingConverge", "_convergedKeys", "_convergeLog"]);

export function stripInternalSpaceKeys(v: Record<string, unknown>): Record<string, unknown> {
	const out = nullRecord<unknown>();
	for (const k of Object.keys(v)) {
		if (!isSafeKey(k) || INTERNAL_SPACE_KEYS.has(k)) continue;
		out[k] = v[k];
	}
	return out;
}

export function stripInternalStatePatch(patch: {
	set?: Record<string, unknown>;
	unset?: string[];
	replace?: Record<string, unknown>;
}): { set?: Record<string, unknown>; unset?: string[]; replace?: Record<string, unknown>; empty: boolean } {
	if (isPlainObject(patch.replace)) return { replace: stripInternalSpaceKeys(patch.replace), empty: false };
	const set = isPlainObject(patch.set) ? stripInternalSpaceKeys(patch.set) : undefined;
	const unset = Array.isArray(patch.unset) ? patch.unset.filter(k => isSafeKey(k) && !INTERNAL_SPACE_KEYS.has(k)) : undefined;
	const hasSet = Boolean(set && Object.keys(set).length > 0);
	const hasUnset = Boolean(unset && unset.length > 0);
	return { ...(hasSet ? { set } : {}), ...(hasUnset ? { unset } : {}), empty: !hasSet && !hasUnset };
}

export function isSafeKey(key: unknown): key is string {
	return typeof key === "string" && key.length > 0 && !PROTO_KEYS.has(key);
}

export function nullRecord<T = unknown>(): Record<string, T> {
	return Object.create(null) as Record<string, T>;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function sanitizeValue(v: unknown, depth = 0): unknown {
	if (depth > 32 || v === null || typeof v !== "object") return v;
	if (Array.isArray(v)) return v.map(item => sanitizeValue(item, depth + 1));
	const out = nullRecord<unknown>();
	for (const k of Object.keys(v as Record<string, unknown>)) {
		if (!isSafeKey(k)) continue;
		out[k] = sanitizeValue((v as Record<string, unknown>)[k], depth + 1);
	}
	return out;
}

export function sanitizePlainRecord(v: Record<string, unknown>): Record<string, unknown> {
	const out = nullRecord<unknown>();
	for (const k of Object.keys(v)) {
		if (!isSafeKey(k)) continue;
		out[k] = sanitizeValue(v[k], 1);
	}
	return out;
}

export function sanitizeRemovedItems(raw: unknown): Record<string, string[]> | undefined {
	if (!isPlainObject(raw)) return undefined;
	const out = nullRecord<string[]>();
	let count = 0;
	for (const k of Object.keys(raw)) {
		if (!isSafeKey(k)) continue;
		const arr = raw[k];
		if (!Array.isArray(arr)) continue;
		const ids = arr.filter((x): x is string => isSafeKey(x));
		if (ids.length > 0) {
			out[k] = ids;
			count++;
		}
	}
	return count > 0 ? out : undefined;
}

export function isIdObjectArray(v: unknown): v is Array<Record<string, unknown> & { id: string }> {
	if (!Array.isArray(v) || v.length === 0) return false;
	const seen = new Set<string>();
	for (const item of v) {
		if (!isPlainObject(item) || typeof item.id !== "string" || !item.id.trim() || !isSafeKey(item.id)) return false;
		if (seen.has(item.id)) return false;
		seen.add(item.id);
	}
	return true;
}

export function canonicalJson(v: unknown): string {
	if (v === null || typeof v !== "object") return JSON.stringify(v);
	if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
	const keys = Object.keys(v as Record<string, unknown>).filter(isSafeKey).sort();
	const parts: string[] = [];
	for (const k of keys) {
		const val = (v as Record<string, unknown>)[k];
		if (val === undefined) continue;
		parts.push(`${JSON.stringify(k)}:${canonicalJson(val)}`);
	}
	return `{${parts.join(",")}}`;
}

export function jsonEqual(a: unknown, b: unknown): boolean {
	return canonicalJson(a) === canonicalJson(b);
}

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function macForSpaceOp(spaceKey: string, fields: string[]): string {
	return createHmac("sha256", spaceKey)
		.update(canonicalJson(["dotz-space-mac:v1", ...fields]), "utf8")
		.digest("base64url");
}

export function verifySpaceMac(spaceKey: string, fields: string[], mac: unknown): boolean {
	if (!spaceKey || typeof mac !== "string" || !mac) return false;
	const expected = Buffer.from(macForSpaceOp(spaceKey, fields), "utf8");
	const actual = Buffer.from(mac, "utf8");
	if (expected.length !== actual.length || expected.length === 0) return false;
	return timingSafeEqual(expected, actual);
}

export function generateSpaceKey(): string {
	return randomBytes(32).toString("base64url");
}

function sharingPath(dataDir: string, spaceId: string): string {
	return join(dataDir, SPACES_DIR, spaceId, "sharing.json");
}

export function writeSpaceSharing(dataDir: string, sharing: SpaceSharing): void {
	writeAtomic(sharingPath(dataDir, sharing.spaceId), JSON.stringify(sharing, null, 2), 0o600);
}

export function compareClock(a: KeyClock, b: KeyClock): number {
	if (a.lamport !== b.lamport) return a.lamport - b.lamport;
	if (a.authorId === b.authorId) return 0;
	return a.authorId < b.authorId ? -1 : 1;
}

function maxClock(a?: KeyClock, b?: KeyClock): KeyClock | undefined {
	if (!a) return b;
	if (!b) return a;
	return compareClock(a, b) >= 0 ? a : b;
}

function maxItemClock(map?: Record<string, KeyClock>): KeyClock | undefined {
	if (!map) return undefined;
	let best: KeyClock | undefined;
	for (const k of Object.keys(map)) {
		if (!isSafeKey(k)) continue;
		const clk = map[k];
		if (clk) best = maxClock(best, clk);
	}
	return best;
}

export function cloneKeyClocks(clocks: Record<string, KeyClock>): Record<string, KeyClock> {
	const out = nullRecord<KeyClock>();
	for (const k of Object.keys(clocks)) {
		if (!isSafeKey(k) || INTERNAL_SPACE_KEYS.has(k)) continue;
		const v = clocks[k];
		if (v && typeof v.lamport === "number" && Number.isFinite(v.lamport) && typeof v.authorId === "string") {
			out[k] = { lamport: Math.trunc(v.lamport), authorId: v.authorId };
		}
	}
	return out;
}

export function cloneItemClocks(clocks: Record<string, Record<string, KeyClock>>): Record<string, Record<string, KeyClock>> {
	const out = nullRecord<Record<string, KeyClock>>();
	for (const field of Object.keys(clocks)) {
		if (!isSafeKey(field) || INTERNAL_SPACE_KEYS.has(field)) continue;
		const map = clocks[field];
		if (!isPlainObject(map)) continue;
		const inner = nullRecord<KeyClock>();
		for (const id of Object.keys(map)) {
			if (!isSafeKey(id)) continue;
			const clk = map[id];
			if (clk && typeof clk.lamport === "number" && Number.isFinite(clk.lamport) && typeof clk.authorId === "string") {
				inner[id] = { lamport: Math.trunc(clk.lamport), authorId: clk.authorId };
			}
		}
		out[field] = inner;
	}
	return out;
}

export function seedClocksFromData(data: Record<string, unknown>, baseClock: KeyClock): StateMergeClocks {
	const keyClocks = nullRecord<KeyClock>();
	const itemClocks = nullRecord<Record<string, KeyClock>>();
	for (const k of Object.keys(data)) {
		if (!isSafeKey(k) || INTERNAL_SPACE_KEYS.has(k)) continue;
		const v = data[k];
		if (isIdObjectArray(v)) {
			const map = nullRecord<KeyClock>();
			for (const item of v) map[item.id] = { ...baseClock };
			itemClocks[k] = map;
		} else {
			keyClocks[k] = { ...baseClock };
		}
	}
	return { keyClocks, itemClocks };
}

export function parseMembers(raw: unknown): SharedMember[] {
	if (!Array.isArray(raw)) return [];
	const out: SharedMember[] = [];
	const seen = new Set<string>();
	for (const m of raw) {
		if (!isPlainObject(m)) continue;
		if (typeof m.userId !== "string" || !m.userId || seen.has(m.userId)) continue;
		const role = VALID_ROLES.has(m.role as SpaceRole) ? (m.role as SpaceRole) : "viewer";
		seen.add(m.userId);
		out.push({
			userId: m.userId,
			displayName: typeof m.displayName === "string" && m.displayName.trim() ? m.displayName.trim() : m.userId,
			role,
			joinedAt: typeof m.joinedAt === "string" ? m.joinedAt : new Date().toISOString(),
		});
	}
	return out;
}

export function pushActivity(sharing: SpaceSharing, entry: Omit<SpaceActivityEntry, "id"> & { id?: string }): void {
	sharing.activity.push({
		id: entry.id ?? randomUUID(),
		at: entry.at,
		authorId: entry.authorId,
		authorName: entry.authorName,
		authorKind: entry.authorKind,
		kind: entry.kind,
		summary: entry.summary,
	});
	if (sharing.activity.length > MAX_ACTIVITY) {
		sharing.activity = sharing.activity.slice(-MAX_ACTIVITY);
	}
}

export function recordSeenOp(sharing: SpaceSharing, opId: string): void {
	sharing.seenOps.push(opId);
	if (sharing.seenOps.length > MAX_SEEN_OPS) {
		sharing.seenOps = sharing.seenOps.slice(-MAX_SEEN_OPS);
	}
}

export function assertHtmlValidAndHashed(html: unknown, htmlHash: unknown, state?: Record<string, unknown>): string {
	if (typeof html !== "string" || !html.trim()) throw new SpaceError("공유 스페이스 HTML이 비어 있어요", 400);
	if (Buffer.byteLength(html, "utf8") > SPACE_HTML_MAX) throw new SpaceError("HTML 크기가 최대 용량(512KB)을 넘었어요", 413);
	if (typeof htmlHash !== "string" || htmlHash !== sha256Hex(html)) throw new SpaceError("HTML 무결성 해시가 일치하지 않아요", 400);
	const verified = verifySpaceHtml(html, state);
	if (!verified.ok) throw new SpaceError(verified.errors[0] ?? "HTML 검증에 실패했어요", 422);
	return html;
}

export function assertActiveMember(sharing: SpaceSharing, senderId: string): SharedMember {
	if (sharing.revoked) throw new SpaceError("공유가 해제된 스페이스예요", 403);
	const member = sharing.members.find(m => m.userId === senderId);
	if (!member) throw new SpaceError("공유 멤버가 아니에요", 403);
	return member;
}

export function assertActiveEditor(sharing: SpaceSharing, senderId: string): SharedMember {
	const member = assertActiveMember(sharing, senderId);
	if (member.role !== "owner" && member.role !== "editor") {
		throw new SpaceError("보기 전용 멤버는 스페이스를 수정할 수 없어요", 403);
	}
	return member;
}

export function macFieldsForStateOp(op: {
	sharedId: string;
	keyVersion: number;
	opId: string;
	lamport: number;
	authorId: string;
	set?: Record<string, unknown>;
	unset?: string[];
	replace?: Record<string, unknown>;
	itemClocks?: Record<string, Record<string, KeyClock>>;
	removedItems?: Record<string, string[]>;
}): string[] {
	const digest = sha256Hex(
		canonicalJson({
			set: op.set,
			unset: op.unset,
			replace: op.replace,
			itemClocks: op.itemClocks,
			removedItems: op.removedItems,
		}),
	);
	return ["space_state_op", op.sharedId, String(op.keyVersion), op.opId, String(op.lamport), op.authorId, digest];
}

export function macFieldsForUiUpdate(op: {
	sharedId: string;
	keyVersion: number;
	lamport: number;
	title: string;
	description?: string;
	htmlHash: string;
	uiRev: number;
	authorId: string;
	opId?: string;
}): string[] {
	return [
		"space_ui_update",
		op.sharedId,
		String(op.keyVersion),
		String(op.lamport),
		op.title,
		op.description ?? "",
		op.htmlHash,
		String(op.uiRev),
		op.authorId,
		...(op.opId ? [op.opId] : []),
	];
}

export function macFieldsForMembersUpdate(op: {
	sharedId: string;
	keyVersion: number;
	members: SharedMember[];
}): string[] {
	return ["space_members_update", op.sharedId, String(op.keyVersion), sha256Hex(canonicalJson(op.members))];
}

export function macFieldsForSnapshot(op: {
	sharedId: string;
	keyVersion: number;
	lamport: number;
	uiLamport: number;
	title: string;
	description?: string;
	htmlHash: string;
	uiRev: number;
	state: Record<string, unknown>;
	members: SharedMember[];
}): string[] {
	return [
		"space_snapshot",
		op.sharedId,
		String(op.keyVersion),
		String(op.lamport),
		String(op.uiLamport),
		op.title,
		op.description ?? "",
		op.htmlHash,
		String(op.uiRev),
		sha256Hex(canonicalJson({ state: op.state, members: op.members })),
	];
}

export function macFieldsForAlert(op: {
	sharedId: string;
	keyVersion: number;
	opId: string;
	authorId: string;
	title: string;
	body: string;
	at: string;
	alertKey?: string;
}): string[] {
	return [
		"space_alert",
		op.sharedId,
		String(op.keyVersion),
		op.opId,
		op.authorId,
		op.title,
		op.body,
		op.at,
		op.alertKey ?? "",
	];
}

export function summarizeStatePatch(patch: {
	set?: Record<string, unknown>;
	unset?: string[];
	replace?: Record<string, unknown>;
}): string {
	if (patch.replace) {
		const keys = Object.keys(patch.replace);
		return keys.length ? `상태 업데이트 (${keys.slice(0, 3).join(", ")})` : "상태 업데이트";
	}
	const keys = [...Object.keys(patch.set ?? {}), ...(patch.unset ?? [])];
	return keys.length ? `항목 수정 (${keys.slice(0, 3).join(", ")})` : "상태 변경";
}

export function buildLocalStateOpClocks(
	sharing: SpaceSharing,
	patch: { set?: Record<string, unknown>; unset?: string[]; replace?: Record<string, unknown> },
	prevData: Record<string, unknown> | undefined,
	clock: KeyClock,
): { opItemClocks: Record<string, Record<string, KeyClock>>; removedItems: Record<string, string[]> } {
	const opItemClocks = nullRecord<Record<string, KeyClock>>();
	const removedItems = nullRecord<string[]>();

	const recordFieldClock = (k: string, v: unknown) => {
		if (!isSafeKey(k) || INTERNAL_SPACE_KEYS.has(k)) return;
		const prevVal = prevData ? prevData[k] : undefined;
		const prevIsIdArr = isIdObjectArray(prevVal);
		const nextIsIdArr = isIdObjectArray(v);
		if (nextIsIdArr || (prevIsIdArr && Array.isArray(v) && v.length === 0)) {
			const prevArr = prevIsIdArr ? prevVal : [];
			const nextArr = nextIsIdArr ? v : [];
			const prevMap = new Map<string, Record<string, unknown> & { id: string }>();
			for (const item of prevArr) prevMap.set(item.id, item);
			const nextIds = new Set<string>();
			const fieldClocks = cloneKeyClocks(sharing.itemClocks[k] ?? nullRecord<KeyClock>());
			const opFieldClocks = nullRecord<KeyClock>();

			for (const item of nextArr) {
				nextIds.add(item.id);
				const prevItem = prevMap.get(item.id);
				if (!prevItem || !jsonEqual(prevItem, item)) {
					fieldClocks[item.id] = { ...clock };
				} else if (!fieldClocks[item.id]) {
					fieldClocks[item.id] = { lamport: sharing.lamport, authorId: sharing.ownerId };
				}
				opFieldClocks[item.id] = { ...fieldClocks[item.id]! };
			}
			for (const prevId of prevMap.keys()) {
				if (!nextIds.has(prevId)) {
					(removedItems[k] ??= []).push(prevId);
					fieldClocks[prevId] = { ...clock };
					opFieldClocks[prevId] = { ...clock };
				}
			}
			sharing.itemClocks[k] = fieldClocks;
			opItemClocks[k] = opFieldClocks;
			return;
		}
		sharing.keyClocks[k] = { ...clock };
		delete sharing.itemClocks[k];
	};

	if (isPlainObject(patch.replace)) {
		for (const k of Object.keys(patch.replace)) recordFieldClock(k, patch.replace[k]);
		if (prevData) {
			for (const k of Object.keys(prevData)) {
				if (!isSafeKey(k) || INTERNAL_SPACE_KEYS.has(k) || Object.prototype.hasOwnProperty.call(patch.replace, k)) continue;
				sharing.keyClocks[k] = { ...clock };
				delete sharing.itemClocks[k];
			}
		}
	} else {
		if (isPlainObject(patch.set)) {
			for (const k of Object.keys(patch.set)) recordFieldClock(k, patch.set[k]);
		}
		if (Array.isArray(patch.unset)) {
			for (const k of patch.unset) {
				if (!isSafeKey(k) || INTERNAL_SPACE_KEYS.has(k)) continue;
				sharing.keyClocks[k] = { ...clock };
				delete sharing.itemClocks[k];
			}
		}
	}

	return { opItemClocks, removedItems };
}

export function readSpaceSharing(dataDir: string, spaceId: string): SpaceSharing | undefined {
	const file = sharingPath(dataDir, spaceId);
	if (!existsSync(file)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		if (!isPlainObject(raw)) return undefined;
		if (typeof raw.sharedId !== "string" || typeof raw.ownerId !== "string") return undefined;
		const role = VALID_ROLES.has(raw.role as SpaceRole) ? (raw.role as SpaceRole) : "viewer";
		return {
			spaceId,
			sharedId: raw.sharedId,
			ownerId: raw.ownerId,
			role,
			keyVersion: typeof raw.keyVersion === "number" && raw.keyVersion >= 1 ? Math.trunc(raw.keyVersion) : 1,
			spaceKey: typeof raw.spaceKey === "string" ? raw.spaceKey : "",
			lamport: typeof raw.lamport === "number" && raw.lamport >= 0 ? Math.trunc(raw.lamport) : 1,
			...(typeof raw.uiLamport === "number" && raw.uiLamport >= 0 ? { uiLamport: Math.trunc(raw.uiLamport) } : {}),
			...(typeof raw.uiAuthorId === "string" && raw.uiAuthorId ? { uiAuthorId: raw.uiAuthorId } : {}),
			members: parseMembers(raw.members),
			keyClocks: isPlainObject(raw.keyClocks) ? cloneKeyClocks(raw.keyClocks as Record<string, KeyClock>) : nullRecord(),
			itemClocks: isPlainObject(raw.itemClocks)
				? cloneItemClocks(raw.itemClocks as Record<string, Record<string, KeyClock>>)
				: nullRecord(),
			seenOps: Array.isArray(raw.seenOps) ? raw.seenOps.filter((x): x is string => typeof x === "string") : [],
			activity: Array.isArray(raw.activity) ? (raw.activity as SpaceActivityEntry[]) : [],
			...(raw.revoked ? { revoked: true } : {}),
		};
	} catch (err) {
		void err;
		return undefined;
	}
}

export function publicSharingView(s: SpaceSharing): PublicSpaceSharing {
	return {
		spaceId: s.spaceId,
		sharedId: s.sharedId,
		ownerId: s.ownerId,
		role: s.role,
		keyVersion: s.keyVersion,
		lamport: s.lamport,
		...(s.uiLamport !== undefined ? { uiLamport: s.uiLamport } : {}),
		...(s.uiAuthorId !== undefined ? { uiAuthorId: s.uiAuthorId } : {}),
		members: s.members,
		activity: s.activity,
		...(s.revoked ? { revoked: true } : {}),
	};
}

export function sharedSummaryOf(dataDir: string, spaceId: string): SharedSummary | undefined {
	const s = readSpaceSharing(dataDir, spaceId);
	if (!s) return undefined;
	return {
		sharedId: s.sharedId,
		ownerId: s.ownerId,
		role: s.role,
		keyVersion: s.keyVersion,
		memberCount: s.members.length,
		members: s.members,
		...(s.revoked ? { revoked: true } : {}),
	};
}

export function findSpaceBySharedId(dataDir: string, sharedId: string): { spaceId: string; sharing: SpaceSharing } | undefined {
	if (!sharedId) return undefined;
	for (const space of loadSpaces(dataDir).spaces) {
		const sharing = readSpaceSharing(dataDir, space.id);
		if (sharing && sharing.sharedId === sharedId) {
			return { spaceId: space.id, sharing };
		}
	}
	return undefined;
}

export function canEditSpace(dataDir: string, spaceId: string): boolean {
	const sharing = readSpaceSharing(dataDir, spaceId);
	if (!sharing) return true;
	if (sharing.revoked) return false;
	return sharing.role === "owner" || sharing.role === "editor";
}

function compareItemOrder(
	a: Record<string, unknown> & { id: string },
	b: Record<string, unknown> & { id: string },
): number {
	const ordA = typeof a.order === "number" && Number.isFinite(a.order) ? a.order : Number.POSITIVE_INFINITY;
	const ordB = typeof b.order === "number" && Number.isFinite(b.order) ? b.order : Number.POSITIVE_INFINITY;
	if (ordA !== ordB) return ordA - ordB;
	if (a.id === b.id) return 0;
	return a.id < b.id ? -1 : 1;
}

function mergeIdArrayField(
	baseArr: Array<Record<string, unknown> & { id: string }>,
	incomingArr: Array<Record<string, unknown> & { id: string }>,
	localClocks: Record<string, KeyClock>,
	incomingClocks: Record<string, KeyClock> | undefined,
	removedIds: string[] | undefined,
	defaultClock: KeyClock,
	floorClock?: KeyClock,
): { merged: Array<Record<string, unknown> & { id: string }>; clocks: Record<string, KeyClock>; anyAccepted: boolean } {
	const clocks = cloneKeyClocks(localClocks);
	const baseMap = new Map<string, Record<string, unknown> & { id: string }>();
	for (const item of baseArr) {
		if (isSafeKey(item.id)) baseMap.set(item.id, item);
	}
	const inMap = new Map<string, Record<string, unknown> & { id: string }>();
	for (const item of incomingArr) {
		if (isSafeKey(item.id)) inMap.set(item.id, sanitizePlainRecord(item) as Record<string, unknown> & { id: string });
	}
	const removedSet = new Set<string>();
	for (const id of removedIds ?? []) {
		if (isSafeKey(id)) removedSet.add(id);
	}

	const tombstones = new Set<string>();
	let anyAccepted = false;
	for (const id of removedSet) {
		const remClock = incomingClocks?.[id] ?? defaultClock;
		const curClock = maxClock(clocks[id], floorClock);
		if (!curClock || compareClock(remClock, curClock) > 0) {
			clocks[id] = { ...remClock };
			tombstones.add(id);
			anyAccepted = true;
		}
	}

	const resultMap = new Map<string, Record<string, unknown> & { id: string }>();
	for (const [id, baseItem] of baseMap) {
		if (tombstones.has(id)) continue;
		resultMap.set(id, baseItem);
	}

	for (const [id, inItem] of inMap) {
		const inClock = incomingClocks?.[id] ?? defaultClock;
		const curClock = maxClock(clocks[id], floorClock);
		if (!curClock || compareClock(inClock, curClock) > 0) {
			resultMap.set(id, inItem);
			clocks[id] = { ...inClock };
			anyAccepted = true;
		}
	}

	const merged = [...resultMap.values()].sort(compareItemOrder);
	return { merged, clocks, anyAccepted };
}

export function mergeSharedStateData(
	baseData: Record<string, unknown>,
	clocks: StateMergeClocks,
	incoming: IncomingStateOp,
): { data: Record<string, unknown>; keyClocks: Record<string, KeyClock>; itemClocks: Record<string, Record<string, KeyClock>> } {
	const data = sanitizePlainRecord(baseData);
	const keyClocks = cloneKeyClocks(clocks.keyClocks);
	const itemClocks = cloneItemClocks(clocks.itemClocks);
	const opClock: KeyClock = { lamport: incoming.lamport, authorId: incoming.authorId };

	const deleteKeyIfNewer = (k: string) => {
		if (!isSafeKey(k) || INTERNAL_SPACE_KEYS.has(k)) return;
		const effective = maxClock(keyClocks[k], maxItemClock(itemClocks[k]));
		if (!effective || compareClock(opClock, effective) > 0) {
			delete data[k];
			delete itemClocks[k];
			keyClocks[k] = { ...opClock };
		}
	};

	const applyEntry = (k: string, v: unknown) => {
		if (!isSafeKey(k) || INTERNAL_SPACE_KEYS.has(k)) return;
		const curVal = data[k];
		const baseIsIdArr = isIdObjectArray(curVal);
		const inIsIdArr = isIdObjectArray(v);
		const emptyIntoIdArr = Array.isArray(v) && v.length === 0 && (baseIsIdArr || Boolean(incoming.removedItems?.[k]?.length));
		if (inIsIdArr || emptyIntoIdArr) {
			const floorClock = baseIsIdArr ? undefined : keyClocks[k];
			const merged = mergeIdArrayField(
				baseIsIdArr ? curVal : [],
				inIsIdArr ? v : [],
				itemClocks[k] ?? nullRecord<KeyClock>(),
				incoming.itemClocks?.[k],
				incoming.removedItems?.[k],
				opClock,
				floorClock,
			);
			if (!baseIsIdArr && floorClock && merged.merged.length === 0 && !merged.anyAccepted) {
				return;
			}
			data[k] = merged.merged;
			itemClocks[k] = merged.clocks;
			return;
		}
		const effective = maxClock(keyClocks[k], maxItemClock(itemClocks[k]));
		if (!effective || compareClock(opClock, effective) > 0) {
			data[k] = sanitizeValue(v, 1);
			keyClocks[k] = { ...opClock };
			delete itemClocks[k];
		}
	};

	if (isPlainObject(incoming.replace)) {
		const replaceSafe = sanitizePlainRecord(incoming.replace);
		for (const k of Object.keys(replaceSafe)) applyEntry(k, replaceSafe[k]);
		for (const k of Object.keys(data)) {
			if (Object.prototype.hasOwnProperty.call(replaceSafe, k)) continue;
			deleteKeyIfNewer(k);
		}
	} else {
		if (isPlainObject(incoming.set)) {
			const setSafe = sanitizePlainRecord(incoming.set);
			for (const k of Object.keys(setSafe)) applyEntry(k, setSafe[k]);
		}
		if (Array.isArray(incoming.unset)) {
			for (const k of incoming.unset) {
				if (isSafeKey(k)) deleteKeyIfNewer(k);
			}
		}
	}

	return { data, keyClocks, itemClocks };
}
