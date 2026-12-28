import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	activateOutboundContact,
	approveContact,
	assertSafeRemoteOrigin,
	assertSafeRemoteOriginAsync,
	attachInviteShortLink,
	autoDirectUrl,
	buildInviteAccept,
	buildInviteUrl,
	createInvite,
	DEFAULT_INVITE_URL_BASE,
	extractInviteCode,
	getContact,
	inviteStatus,
	isBlockedIp,
	listContacts,
	listInvites,
	loadNetSettings,
	NetContactError,
	normalizeInviteUrlBase,
	parseInviteCode,
	popInvite,
	presetPolicy,
	receiveInviteAccept,
	removeContact,
	resolveEffectiveNetSettings,
	revokeInvite,
	saveNetSettings,
	setContactBlocked,
	setContactVerified,
	updateContactEndpoints,
	updateContactPolicy,
	type ContactStatus,
	type NetInviteRecord,
	type NetSettings,
	type RelationPreset,
} from "./net-contacts.ts";
import { loadOrCreateIdentity } from "./net-crypto.ts";
import { setWebBase, webBase } from "./weblink.ts";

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
		"https://localhost.",
		"https://sub.localhost..",
		"https://box.local.",
		"https://metadata.",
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
		expect(invites[0]!.code).toBe(code);
		expect(buildInviteUrl(code)).toBe(`https://dotz-1fv.pages.dev/invite/#v1.${code.slice("dotz-invite:v1:".length)}`);
		expect(inviteStatus(invites[0]!, now + 60_000)).toBe("active");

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

		const afterUse = listInvites(dirA);
		expect(afterUse[0]!.usedBy).toBe(aliceSide.userId);
		expect(afterUse[0]!.usedByName).toBe("Bob");
		expect(afterUse[0]!.usedAt).toBe(new Date(now + 15_000).toISOString());
		expect(inviteStatus(afterUse[0]!, now + 20_000)).toBe("used");

		createInvite(dirA, { ttlHours: 2, now: now + 3 * 3_600_000 });
		expect(listInvites(dirA).length).toBe(2);

		const oldNow = now + 31 * 24 * 3_600_000;
		const fresh = createInvite(dirA, { ttlHours: 2, now: oldNow });
		const pruned = listInvites(dirA);
		expect(pruned.length).toBe(1);
		expect(pruned[0]!.nonce).toBe(fresh.invite.nonce);
		expect(pruned[0]!.usedBy).toBeUndefined();

		const revTarget = createInvite(dirA, { ttlHours: 2, now: oldNow + 1000 });
		expect(revokeInvite(dirA, revTarget.invite.nonce)).toBe(true);
		expect(revokeInvite(dirA, revTarget.invite.nonce)).toBe(false);
		const { req: revokedReq } = buildInviteAccept(dirB, revTarget.invite, undefined, oldNow + 2000);
		let revokedErr: unknown;
		try {
			receiveInviteAccept(dirA, revokedReq, oldNow + 3000);
		} catch (e) {
			revokedErr = e;
		}
		expect(revokedErr).toBeInstanceOf(NetContactError);
		expect((revokedErr as NetContactError).status).toBe(404);
		expect((revokedErr as NetContactError).message).toContain("유효하지 않은 초대 코드예요");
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
		expect(presetPolicy(preset).meshRelay).toBe(true);
		expect(presetPolicy("friend").autoReply).toBe(true);
		expect(presetPolicy("friend").meshRelay).toBe(false);
		expect(presetPolicy("colleague").autoReply).toBe(false);
		expect(presetPolicy("colleague").meshRelay).toBe(false);
		expect(presetPolicy("custom").meshRelay).toBe(false);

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

		const patched = updateContactPolicy(dirA, bob.userId, { preferences: true, customNotes: "저녁 약속 선호", meshRelay: true });
		expect(patched.policy.preferences).toBe(true);
		expect(patched.policy.customNotes).toBe("저녁 약속 선호");
		expect(patched.policy.meshRelay).toBe(true);

		const epUpdated = updateContactEndpoints(dirA, bob.userId, {
			directUrl: "https://bob-new.example/",
			relayUrl: "https://relay-bob.example/",
		});
		expect(epUpdated.endpoints).toEqual({
			directUrl: "https://bob-new.example",
			relayUrl: "https://relay-bob.example",
		});
		const epPartial = updateContactEndpoints(dirA, bob.userId, { directUrl: "https://bob-v2.example" });
		expect(epPartial.endpoints).toEqual({
			directUrl: "https://bob-v2.example",
			relayUrl: "https://relay-bob.example",
		});
		expect(() => updateContactEndpoints(dirA, bob.userId, { directUrl: "http://169.254.169.254" }, { allowLoopback: false })).toThrow(NetContactError);
		expect(() => updateContactEndpoints(dirA, "dotz:aaaaaaaaaaaaaaaa", { directUrl: "https://ok.example" })).toThrow(NetContactError);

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

test("autoDirectUrl and resolveEffectiveNetSettings detect public HTTPS endpoints and reject tailnet/local hosts", () => {
	const dir = makeTempDir();
	const prevWebBase = webBase();
	try {
		expect(
			autoDirectUrl({
				webBaseUrl: "https://my-box.tail9999.ts.net",
				cloudflareHostname: "tunnel.example.com",
				publicUrl: "https://fallback.example.com",
			}),
		).toBe("https://tunnel.example.com");

		expect(
			autoDirectUrl({
				webBaseUrl: "http://127.0.0.1:7420",
				cloudflareHostname: "",
				publicUrl: "https://192.168.1.50",
			}),
		).toBeUndefined();

		expect(
			autoDirectUrl({
				webBaseUrl: "https://10.0.0.1",
				cloudflareHostname: "box.local",
				publicUrl: "https://public.example.com/dotz/",
			}),
		).toBe("https://public.example.com/dotz");

		writeFileSync(join(dir, "web-access.json"), JSON.stringify({ mode: "cloudflare", hostname: "wa.example.com" }));
		setWebBase(undefined);
		const effAuto = resolveEffectiveNetSettings(dir);
		expect(effAuto.effectiveDirectUrl).toBe("https://wa.example.com");
		expect(effAuto.directSource).toBe("auto");
		expect(effAuto.relaySource).toBe("none");
		expect(effAuto.ready).toBe(true);

		setWebBase("https://live.example.com/");
		const { invite } = createInvite(dir, { note: "zero-config" });
		expect(invite.profile.endpoints.directUrl).toBe("https://live.example.com");

		saveNetSettings(dir, { relayUrl: "https://dotz-net-relay.demo.workers.dev", relayOrigin: "auto" });
		const effRelay = resolveEffectiveNetSettings(dir);
		expect(effRelay.effectiveRelayUrl).toBe("https://dotz-net-relay.demo.workers.dev");
		expect(effRelay.relaySource).toBe("auto");
		expect(effRelay.ready).toBe(true);

		saveNetSettings(dir, { directUrl: "https://manual.example.com" });
		const effManual = resolveEffectiveNetSettings(dir);
		expect(effManual.effectiveDirectUrl).toBe("https://manual.example.com");
		expect(effManual.directSource).toBe("manual");
	} finally {
		setWebBase(prevWebBase);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("parseInviteCode extracts codes from URLs, encoded hashes, and pasted chat messages, and buildInviteAccept falls back to peer relay", () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const prevWebBase = webBase();
	try {
		setWebBase(undefined);
		loadOrCreateIdentity(dirA, "Alice");
		loadOrCreateIdentity(dirB, "Bob");
		saveNetSettings(dirA, { relayUrl: "https://dotz-net-relay.alice.workers.dev" });
		const { code, invite } = createInvite(dirA, { note: "chat share" });

		expect(extractInviteCode(code)).toBe(code);
		const colonFreeUrl = buildInviteUrl(code);
		expect(colonFreeUrl).toStartWith("https://dotz-1fv.pages.dev/invite/#v1.");
		expect(colonFreeUrl.slice("https://".length)).not.toContain(":");
		expect(extractInviteCode(colonFreeUrl)).toBe(code);
		expect(extractInviteCode(colonFreeUrl.replace("#", "%23"))).toBe(code);
		expect(extractInviteCode(`v1.${code.slice("dotz-invite:v1:".length)}`)).toBe(code);
		expect(extractInviteCode("https://example.com/docs#v1.2")).toBeNull();
		expect(parseInviteCode(colonFreeUrl).nonce).toBe(invite.nonce);
		expect(parseInviteCode(`https://app.example.com/#connect=${code}`).nonce).toBe(invite.nonce);
		expect(parseInviteCode(`https://app.example.com/?invite=${encodeURIComponent(code)}&ref=1`).nonce).toBe(invite.nonce);
		expect(parseInviteCode(`100% 무료 연결! https://app.example.com/#connect=${encodeURIComponent(code)}`).nonce).toBe(invite.nonce);
		expect(parseInviteCode(`안녕! dotz 초대 보내요:\n${code}\n붙여넣어줘!`).nonce).toBe(invite.nonce);
		expect(() => parseInviteCode("초대 코드 없는 일반 텍스트")).toThrow(NetContactError);

		expect(attachInviteShortLink(dirA, invite.nonce, { id: "Ab3xK9mQ", url: "https://dotz-1fv.pages.dev/i/Ab3xK9mQ", revokeToken: "revtok123456789012345678" })).toBe(true);
		const popped = popInvite(dirA, invite.nonce);
		expect(popped?.shortUrl).toBe("https://dotz-1fv.pages.dev/i/Ab3xK9mQ");
		expect(popped?.shortId).toBe("Ab3xK9mQ");
		expect(popped?.shortRevokeToken).toBe("revtok123456789012345678");
		expect(listInvites(dirA).some(i => i.nonce === invite.nonce)).toBe(false);

		const { req } = buildInviteAccept(dirB, invite);
		expect(req.from.endpoints.relayUrl).toBe("https://dotz-net-relay.alice.workers.dev");

		saveNetSettings(dirB, { autoTunnel: true, peerRelayUrl: "https://dotz-net-relay.alice.workers.dev" });
		expect(loadNetSettings(dirB).autoTunnel).toBe(true);
		expect(loadNetSettings(dirB).peerRelayUrl).toBe("https://dotz-net-relay.alice.workers.dev");
		saveNetSettings(dirB, { autoTunnel: false, peerRelayUrl: "" });
		expect(loadNetSettings(dirB).autoTunnel).toBeUndefined();
		expect(loadNetSettings(dirB).peerRelayUrl).toBeUndefined();
	} finally {
		setWebBase(prevWebBase);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("permanent invite (ttlHours: 0) never expires by time, stays single-use, and survives invite pruning", () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const prevWebBase = webBase();
	try {
		setWebBase(undefined);
		loadOrCreateIdentity(dirA, "Alice");
		loadOrCreateIdentity(dirB, "Bob");
		const now = 1_750_000_000_000;
		const { code, invite } = createInvite(dirA, { ttlHours: 0, note: "영구 초대", now });
		expect(invite.expiresAt).toBe("");

		// Create another timed invite years later to ensure pruning keeps the permanent invite intact
		const tenYearsLater = now + 10 * 365 * 24 * 3_600_000;
		createInvite(dirA, { ttlHours: 24, now: tenYearsLater });

		const parsed = parseInviteCode(code, tenYearsLater);
		expect(parsed.expiresAt).toBe("");
		expect(parsed.nonce).toBe(invite.nonce);

		const { req } = buildInviteAccept(dirB, parsed, undefined, tenYearsLater);
		const contact = receiveInviteAccept(dirA, req, tenYearsLater);
		expect(contact.status).toBe("pending_in");
		expect(contact.policy.sharedSpaces).toBe(false);

		// Approving without explicit policy enables ready-to-use defaults (Spaces + availability + auto-reply + askBeforeCommit)
		const approved = approveContact(dirA, contact.userId);
		expect(approved.policy).toMatchObject({ preset: "friend", sharedSpaces: true, availability: true, autoReply: true, askBeforeCommit: true });
		const activated = activateOutboundContact(dirB, invite.profile.userId);
		expect(activated?.policy).toMatchObject({ preset: "friend", sharedSpaces: true, availability: true, autoReply: true, askBeforeCommit: true });

		// Still single-use after acceptance
		expect(() => receiveInviteAccept(dirA, req, tenYearsLater)).toThrow(NetContactError);
	} finally {
		setWebBase(prevWebBase);
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("inviteUrlBase normalization, env override, settings persistence, and buildInviteUrl precedence", () => {
	const dir = makeTempDir();
	const prevEnv = process.env.DOTZ_INVITE_URL_BASE;
	try {
		delete process.env.DOTZ_INVITE_URL_BASE;
		expect(DEFAULT_INVITE_URL_BASE).toBe("https://dotz-1fv.pages.dev/invite/");
		expect(buildInviteUrl("dotz-invite:v1:abc")).toBe("https://dotz-1fv.pages.dev/invite/#v1.abc");
		expect(buildInviteUrl("dotz-invite:v1:abc", "https://custom.example/invite")).toBe("https://custom.example/invite/#v1.abc");

		expect(normalizeInviteUrlBase("https://custom.example/invite")).toBe("https://custom.example/invite/");
		expect(normalizeInviteUrlBase("https://custom.example/invite/")).toBe("https://custom.example/invite/");
		expect(normalizeInviteUrlBase("https://custom.example")).toBe("https://custom.example/");
		expect(normalizeInviteUrlBase("http://127.0.0.1:8787/invite#old")).toBe("http://127.0.0.1:8787/invite/");
		expect(normalizeInviteUrlBase("https://custom.example/invite?from=qr#frag")).toBe("https://custom.example/invite?from=qr");
		expect(normalizeInviteUrlBase("")).toBeUndefined();
		expect(normalizeInviteUrlBase("   ")).toBeUndefined();

		for (const bad of ["javascript:alert(1)", "ftp://example.com/invite", "data:text/html,hi", "not-a-url", "https://user:pass@example.com/invite"]) {
			expect(() => normalizeInviteUrlBase(bad)).toThrow(NetContactError);
			expect(() => saveNetSettings(dir, { inviteUrlBase: bad })).toThrow(NetContactError);
		}

		expect(resolveEffectiveNetSettings(dir).effectiveInviteUrlBase).toBe("https://dotz-1fv.pages.dev/invite/");

		process.env.DOTZ_INVITE_URL_BASE = "https://env.example/join";
		expect(resolveEffectiveNetSettings(dir).effectiveInviteUrlBase).toBe("https://env.example/join/");
		expect(buildInviteUrl("dotz-invite:v1:abc")).toBe("https://env.example/join/#v1.abc");

		saveNetSettings(dir, { inviteUrlBase: "https://saved.example/i#strip" });
		expect(loadNetSettings(dir).inviteUrlBase).toBe("https://saved.example/i/");
		expect(resolveEffectiveNetSettings(dir).effectiveInviteUrlBase).toBe("https://saved.example/i/");

		saveNetSettings(dir, { inviteUrlBase: "" });
		expect(loadNetSettings(dir).inviteUrlBase).toBeUndefined();
		expect(resolveEffectiveNetSettings(dir).effectiveInviteUrlBase).toBe("https://env.example/join/");

		process.env.DOTZ_INVITE_URL_BASE = "javascript:alert(1)";
		expect(resolveEffectiveNetSettings(dir).effectiveInviteUrlBase).toBe("https://dotz-1fv.pages.dev/invite/");
		expect(buildInviteUrl("dotz-invite:v1:abc")).toBe("https://dotz-1fv.pages.dev/invite/#v1.abc");
	} finally {
		if (prevEnv === undefined) delete process.env.DOTZ_INVITE_URL_BASE;
		else process.env.DOTZ_INVITE_URL_BASE = prevEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("space invite signs space fields, rejects tampering, ignores forged accept space, and manages pendingSpace lifecycle", () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const dirC = makeTempDir();
	try {
		loadOrCreateIdentity(dirA, "Alice");
		loadOrCreateIdentity(dirB, "Bob");
		loadOrCreateIdentity(dirC, "Carol");

		const sp = { id: "tokyo-trip", title: "도쿄 여행", role: "viewer" as const };
		const { code, invite } = createInvite(dirA, { space: sp, note: "일정 공유" });
		expect(invite.space).toEqual(sp);
		expect(parseInviteCode(code).space).toEqual(sp);
		expect(listInvites(dirA)[0]?.space).toEqual(sp);

		const rawObj = JSON.parse(Buffer.from(code.slice("dotz-invite:v1:".length), "base64url").toString("utf8"));
		const tamperedRole = `dotz-invite:v1:${Buffer.from(JSON.stringify({ ...rawObj, space: { ...sp, role: "editor" } }), "utf8").toString("base64url")}`;
		expect(() => parseInviteCode(tamperedRole)).toThrow(NetContactError);
		const tamperedTitle = `dotz-invite:v1:${Buffer.from(JSON.stringify({ ...rawObj, space: { ...sp, title: "다른 스페이스" } }), "utf8").toString("base64url")}`;
		expect(() => parseInviteCode(tamperedTitle)).toThrow(NetContactError);
		const strippedSpace = `dotz-invite:v1:${Buffer.from(JSON.stringify({ ...rawObj, space: undefined }), "utf8").toString("base64url")}`;
		expect(() => parseInviteCode(strippedSpace)).toThrow(NetContactError);

		const plain = createInvite(dirA, { note: "일반 초대" });
		const { req: forgedReq } = buildInviteAccept(dirC, parseInviteCode(plain.code));
		let forgedMatched: unknown;
		const carolRec = receiveInviteAccept(dirA, { ...forgedReq, space: { id: "secret", title: "탈취", role: "editor" } } as typeof forgedReq, undefined, undefined, undefined, s => {
			forgedMatched = s;
		});
		expect(forgedMatched).toBeUndefined();
		expect(carolRec.pendingSpace).toBeUndefined();

		const { req: bobReq } = buildInviteAccept(dirB, parseInviteCode(code));
		let matched1: unknown;
		const bobPending = receiveInviteAccept(dirA, bobReq, undefined, undefined, undefined, s => {
			matched1 = s;
		});
		expect(matched1).toEqual(sp);
		expect(bobPending.status).toBe("pending_in");
		expect(bobPending.pendingSpace).toEqual(sp);
		expect(getContact(dirA, bobPending.userId)?.pendingSpace).toEqual(sp);

		const bobApproved = approveContact(dirA, bobPending.userId);
		expect(bobApproved.status).toBe("active");
		expect(bobApproved.pendingSpace).toBeUndefined();
		expect(getContact(dirA, bobPending.userId)?.pendingSpace).toBeUndefined();

		const sp2 = { id: "dinner", title: "주말 저녁", role: "editor" as const };
		const inv2 = createInvite(dirA, { space: sp2 });
		const { req: bobReq2 } = buildInviteAccept(dirB, parseInviteCode(inv2.code));
		let matched2: unknown;
		const bobActive = receiveInviteAccept(dirA, bobReq2, undefined, undefined, undefined, s => {
			matched2 = s;
		});
		expect(bobActive.status).toBe("active");
		expect(bobActive.pendingSpace).toBeUndefined();
		expect(matched2).toEqual(sp2);
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
		rmSync(dirC, { recursive: true, force: true });
	}
});
