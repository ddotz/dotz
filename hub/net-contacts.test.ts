import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	activateOutboundContact,
	approveContact,
	assertSafeRemoteOrigin,
	assertSafeRemoteOriginAsync,
	buildInviteAccept,
	createInvite,
	getContact,
	isBlockedIp,
	listContacts,
	listInvites,
	loadNetSettings,
	NetContactError,
	parseInviteCode,
	presetPolicy,
	receiveInviteAccept,
	removeContact,
	saveNetSettings,
	setContactBlocked,
	setContactVerified,
	updateContactPolicy,
	type ContactStatus,
	type NetInviteRecord,
	type NetSettings,
	type RelationPreset,
} from "./net-contacts.ts";
import { loadOrCreateIdentity } from "./net-crypto.ts";

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "dotz-net-contacts-"));
}

test("assertSafeRemoteOrigin and DNS lookup guard block SSRF, private, Tailscale, ULA, and IPv4-mapped IPv6 targets", async () => {
	expect(assertSafeRemoteOrigin("https://alice.example/dotz/")).toBe("https://alice.example/dotz");
	expect(assertSafeRemoteOrigin("https://alice.example/")).toBe("https://alice.example");

	const blockedUrls = [
		"http://alice.example",
		"ftp://alice.example",
		"https://user:pass@alice.example",
		"https://alice.example?foo=1",
		"https://alice.example#frag",
		"https://alice.example/../admin",
		"http://127.0.0.1:8080",
		"https://127.0.0.1:8080",
		"http://localhost:3000",
		"https://[::1]:8080",
		"https://[::ffff:127.0.0.1]",
		"https://10.0.0.1",
		"https://172.16.5.4",
		"https://192.168.1.10",
		"https://169.254.169.254",
		"https://100.64.0.1",
		"https://100.127.255.254",
		"https://[fc00::1]",
		"https://[fd7a:115c:a1e0::1]",
		"https://[fe80::1]",
		"https://box.local",
		"https://metadata.google.internal",
	];
	for (const bad of blockedUrls) {
		expect(() => assertSafeRemoteOrigin(bad, { allowLoopback: false })).toThrow(NetContactError);
	}

	expect(assertSafeRemoteOrigin("http://127.0.0.1:8787/", { allowLoopback: true })).toBe("http://127.0.0.1:8787");
	expect(() => assertSafeRemoteOrigin("http://alice.example", { allowLoopback: true })).toThrow(NetContactError);
	expect(() => assertSafeRemoteOrigin("https://10.0.0.1", { allowLoopback: true })).toThrow(NetContactError);
	expect(isBlockedIp("::ffff:100.64.1.2", true)).toBe(true);
	expect(isBlockedIp("93.184.216.34", false)).toBe(false);

	await expect(
		assertSafeRemoteOriginAsync("https://rebind.example", {
			allowLoopback: false,
			lookup: async () => [{ address: "169.254.169.254", family: 4 }],
		}),
	).rejects.toThrow(NetContactError);
	await expect(
		assertSafeRemoteOriginAsync("https://ts.example", {
			allowLoopback: false,
			lookup: async () => [{ address: "100.100.10.2", family: 4 }],
		}),
	).rejects.toThrow(NetContactError);
	await expect(
		assertSafeRemoteOriginAsync("https://mapped.example", {
			allowLoopback: false,
			lookup: async () => [{ address: "::ffff:127.0.0.1", family: 6 }],
		}),
	).rejects.toThrow(NetContactError);
	expect(
		await assertSafeRemoteOriginAsync("https://good.example/", {
			allowLoopback: false,
			lookup: async () => [{ address: "93.184.216.34", family: 4 }],
		}),
	).toBe("https://good.example");
});

test("invite create, parse, expire, self-invite rejection, single-use nonce replay, and expired invite pruning", () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	try {
		loadOrCreateIdentity(dirA, "Alice");
		loadOrCreateIdentity(dirB, "Bob");
		const settings: NetSettings = saveNetSettings(dirA, {
			displayName: "Alice",
			directUrl: "https://alice.example/",
			relayUrl: "https://relay.example/",
		});
		expect(loadNetSettings(dirA)).toEqual({
			displayName: "Alice",
			directUrl: "https://alice.example",
			relayUrl: "https://relay.example",
		});
		expect(settings.directUrl).toBe("https://alice.example");

		const now = 1_700_000_000_000;
		const { code, invite } = createInvite(dirA, { ttlHours: 2, note: "가족 연결", now });
		expect(code.startsWith("dotz-invite:v1:")).toBe(true);
		const invites: NetInviteRecord[] = listInvites(dirA);
		expect(invites.length).toBe(1);

		const parsed = parseInviteCode(code, now + 60_000);
		expect(parsed.nonce).toBe(invite.nonce);
		expect(parsed.profile.displayName).toBe("Alice");

		expect(() => parseInviteCode(code, now + 3 * 3_600_000)).toThrow(NetContactError);
		expect(() => buildInviteAccept(dirA, parsed, undefined, now + 10_000)).toThrow(NetContactError);

		const { req, contact: bobSide } = buildInviteAccept(dirB, parsed, { directUrl: "https://bob.example" }, now + 10_000);
		const expectedOutStatus: ContactStatus = "pending_out";
		expect(bobSide.status).toBe(expectedOutStatus);
		expect(bobSide.policy).toEqual(presetPolicy("custom"));

		const aliceSide = receiveInviteAccept(dirA, req, now + 15_000);
		expect(aliceSide.status).toBe("pending_in");
		expect(aliceSide.safetyNumber).toBe(bobSide.safetyNumber);
		expect(aliceSide.safetyNumber).toMatch(/^\d{4}-\d{4}-\d{4}-\d{4}-\d{4}-\d{4}$/);
		expect(aliceSide.policy.availability).toBe(false);
		expect(aliceSide.policy.preferences).toBe(false);
		expect(aliceSide.policy.sharedSpaces).toBe(false);
		expect(aliceSide.policy.autoReply).toBe(false);
		expect(aliceSide.policy.askBeforeCommit).toBe(true);

		expect(() => receiveInviteAccept(dirA, req, now + 20_000)).toThrow(NetContactError);

		createInvite(dirA, { ttlHours: 2, now: now + 3 * 3_600_000 });
		expect(listInvites(dirA).length).toBe(1);
		expect(listInvites(dirA)[0]!.usedBy).toBeUndefined();
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("contact approval, re-accept preserves active status, verification toggle, presets, blocking, and removal", () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const { code } = createInvite(dirA, { directUrl: "https://alice.example" });
		const invite = parseInviteCode(code);
		const { req } = buildInviteAccept(dirB, invite, { directUrl: "https://bob.example" });
		receiveInviteAccept(dirA, req);

		const preset: RelationPreset = "family";
		expect(presetPolicy(preset).sharedSpaces).toBe(true);
		expect(presetPolicy("friend").autoReply).toBe(true);
		expect(presetPolicy("colleague").autoReply).toBe(false);

		const approved = approveContact(dirA, bob.userId, { preset: "friend" });
		expect(approved.status).toBe("active");
		expect(approved.policy.availability).toBe(true);
		expect(approved.policy.autoReply).toBe(true);

		const verified = setContactVerified(dirA, bob.userId, true);
		expect(verified.verified).toBe(true);
		expect(typeof verified.verifiedAt).toBe("string");

		const { code: code2 } = createInvite(dirA, { directUrl: "https://alice.example" });
		const invite2 = parseInviteCode(code2);
		const { req: req2 } = buildInviteAccept(dirB, invite2, { directUrl: "https://bob.example" });
		const reAccepted = receiveInviteAccept(dirA, req2);
		expect(reAccepted.status).toBe("active");
		expect(reAccepted.verified).toBe(true);

		const unverified = setContactVerified(dirA, bob.userId, false);
		expect(unverified.verified).toBe(false);
		expect(unverified.verifiedAt).toBeUndefined();

		const activated = activateOutboundContact(dirB, alice.userId);
		expect(activated?.status).toBe("active");

		const patched = updateContactPolicy(dirA, bob.userId, { preferences: true, customNotes: "저녁 약속 선호" });
		expect(patched.policy.preferences).toBe(true);
		expect(patched.policy.customNotes).toBe("저녁 약속 선호");

		const blocked = setContactBlocked(dirA, bob.userId, true);
		expect(blocked.status).toBe("blocked");
		expect(getContact(dirA, bob.userId)?.status).toBe("blocked");

		const unblocked = setContactBlocked(dirA, bob.userId, false);
		expect(unblocked.status).toBe("active");
		expect(listContacts(dirA).length).toBe(1);

		expect(removeContact(dirA, bob.userId)).toBe(true);
		expect(removeContact(dirA, bob.userId)).toBe(false);
		expect(listContacts(dirA).length).toBe(0);
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});
