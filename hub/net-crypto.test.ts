import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	derivePairKey,
	deriveUserId,
	loadOrCreateIdentity,
	NetCryptoError,
	openEnvelope,
	publicProfile,
	safetyNumber,
	sealEnvelope,
	signBytes,
	updateIdentityName,
	verifyBytes,
	type NetEnvelope,
} from "./net-crypto.ts";
import { isSealed, sealPlainSecrets } from "./secretbox.ts";

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "dotz-net-crypto-"));
}

test("loadOrCreateIdentity seals identity on disk, survives sealPlainSecrets, and migrates legacy plaintext", () => {
	const dir = makeTempDir();
	const legacyDir = makeTempDir();
	try {
		const id1 = loadOrCreateIdentity(dir, "Alice");
		const file = join(dir, "secrets", "net-identity.json");
		expect(isSealed(readFileSync(file, "utf8"))).toBe(true);
		const mode = statSync(file).mode & 0o777;
		expect(mode).toBe(0o600);

		expect(sealPlainSecrets(join(dir, "secrets"))).toEqual([]);
		const id2 = loadOrCreateIdentity(dir, "Other");
		expect(id2).toEqual(id1);
		expect(id1.userId.startsWith("dotz:")).toBe(true);
		expect(id1.userId).toBe(deriveUserId(id1.signPub));
		expect(id1.displayName).toBe("Alice");

		const renamed = updateIdentityName(dir, "Alice Kim");
		expect(renamed.displayName).toBe("Alice Kim");
		expect(renamed.userId).toBe(id1.userId);
		expect(isSealed(readFileSync(file, "utf8"))).toBe(true);
		const prof = publicProfile(renamed, { directUrl: "https://alice.example" });
		expect(prof.displayName).toBe("Alice Kim");
		expect(prof.endpoints.directUrl).toBe("https://alice.example");

		const legacyFile = join(legacyDir, "secrets", "net-identity.json");
		mkdirSync(join(legacyDir, "secrets"), { recursive: true, mode: 0o700 });
		writeFileSync(legacyFile, JSON.stringify(id1, null, 2), { mode: 0o600 });
		expect(isSealed(readFileSync(legacyFile, "utf8"))).toBe(false);
		const migrated = loadOrCreateIdentity(legacyDir, "Ignored");
		expect(migrated).toEqual(id1);
		expect(isSealed(readFileSync(legacyFile, "utf8"))).toBe(true);

		const preSealedDir = makeTempDir();
		try {
			const preFile = join(preSealedDir, "secrets", "net-identity.json");
			mkdirSync(join(preSealedDir, "secrets"), { recursive: true, mode: 0o700 });
			writeFileSync(preFile, JSON.stringify(id1, null, 2), { mode: 0o600 });
			expect(sealPlainSecrets(join(preSealedDir, "secrets"))).toEqual(["net-identity.json"]);
			expect(loadOrCreateIdentity(preSealedDir)).toEqual(id1);
		} finally {
			rmSync(preSealedDir, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(legacyDir, { recursive: true, force: true });
	}
});

test("safetyNumber covers signPub + kxPub DER bytes, is order-independent, and has 24 digits", () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const dirC = makeTempDir();
	try {
		const a = loadOrCreateIdentity(dirA, "A");
		const b = loadOrCreateIdentity(dirB, "B");
		const c = loadOrCreateIdentity(dirC, "C");
		const codeAB = safetyNumber(a.signPub, b.signPub, a.kxPub, b.kxPub);
		const codeBA = safetyNumber(b.signPub, a.signPub, b.kxPub, a.kxPub);
		expect(codeAB).toBe(codeBA);
		expect(codeAB).toMatch(/^\d{4}-\d{4}-\d{4}-\d{4}-\d{4}-\d{4}$/);

		const swappedKx = safetyNumber(a.signPub, b.signPub, a.kxPub, c.kxPub);
		expect(swappedKx).not.toBe(codeAB);
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
		rmSync(dirC, { recursive: true, force: true });
	}
});

test("signBytes/verifyBytes and derivePairKey enforce key types and RFC 7748 all-zero DH rejection", () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	try {
		const a = loadOrCreateIdentity(dirA, "A");
		const b = loadOrCreateIdentity(dirB, "B");
		const sig = signBytes(a.signPriv, "hello-net");
		expect(verifyBytes(a.signPub, "hello-net", sig)).toBe(true);
		expect(verifyBytes(a.signPub, "tampered", sig)).toBe(false);
		expect(verifyBytes(b.signPub, "hello-net", sig)).toBe(false);
		expect(verifyBytes("not-a-key", "hello-net", sig)).toBe(false);
		expect(verifyBytes(a.kxPub, "hello-net", sig)).toBe(false);

		const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const rsaPub = (rsa.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64url");
		expect(verifyBytes(rsaPub, "hello-net", sig)).toBe(false);
		expect(() => derivePairKey(a.kxPriv, a.signPub, a.userId, b.userId)).toThrow(NetCryptoError);

		const x25519SpkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
		const allZeroPub = Buffer.concat([x25519SpkiPrefix, Buffer.alloc(32, 0)]).toString("base64url");
		expect(() => derivePairKey(a.kxPriv, allZeroPub, a.userId, b.userId)).toThrow(NetCryptoError);

		const keyA = derivePairKey(a.kxPriv, b.kxPub, a.userId, b.userId);
		const keyB = derivePairKey(b.kxPriv, a.kxPub, b.userId, a.userId);
		expect(keyA.length).toBe(32);
		expect(keyA.equals(keyB)).toBe(true);
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
	}
});

test("sealEnvelope and openEnvelope roundtrip small and 512KB gzip-compressed payloads and reject tampered/spoofed envelopes", () => {
	const dirA = makeTempDir();
	const dirB = makeTempDir();
	const dirC = makeTempDir();
	try {
		const alice = loadOrCreateIdentity(dirA, "Alice");
		const bob = loadOrCreateIdentity(dirB, "Bob");
		const carol = loadOrCreateIdentity(dirC, "Carol");
		const now = 1_700_000_000_000;
		const env = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "a2a_message",
			payload: { threadId: "thr_1", text: "토요일 오후 2시 괜찮으세요?" },
			now,
		});
		expect(env.v).toBe(1);
		expect(env.z).toBeUndefined();

		const opened = openEnvelope<{ threadId: string; text: string }>({
			receiver: bob,
			senderSignPub: alice.signPub,
			senderKxPub: alice.kxPub,
			envelope: env,
			now: now + 10_000,
		});
		expect(opened).toEqual({ threadId: "thr_1", text: "토요일 오후 2시 괜찮으세요?" });

		const bigHtml = `<!doctype html><html><body>${"<section class='card'><h3>도쿄 여행 준비물</h3><p>여권, 항공권, 숙소, 교통패스 체크</p></section>".repeat(5200)}</body></html>`;
		expect(Buffer.byteLength(bigHtml, "utf8")).toBeGreaterThan(500 * 1024);
		const bigEnv = sealEnvelope({
			sender: alice,
			recipientUserId: bob.userId,
			recipientKxPub: bob.kxPub,
			kind: "space_invite",
			payload: { html: bigHtml, state: { items: [{ id: "1", done: false }] } },
			now,
		});
		expect(bigEnv.v).toBe(2);
		expect(bigEnv.z).toBe("gzip");
		expect(Buffer.byteLength(JSON.stringify(bigEnv), "utf8")).toBeLessThan(64 * 1024);
		const openedBig = openEnvelope<{ html: string; state: { items: Array<{ id: string; done: boolean }> } }>({
			receiver: bob,
			senderSignPub: alice.signPub,
			senderKxPub: alice.kxPub,
			envelope: bigEnv,
			now,
		});
		expect(openedBig.html).toBe(bigHtml);

		expect(() =>
			openEnvelope({
				receiver: bob,
				senderSignPub: carol.signPub,
				senderKxPub: alice.kxPub,
				envelope: env,
				now,
			}),
		).toThrow(NetCryptoError);

		const tamperedCt: NetEnvelope = { ...env, ct: `${env.ct.slice(0, -2)}AA` };
		expect(() =>
			openEnvelope({ receiver: bob, senderSignPub: alice.signPub, senderKxPub: alice.kxPub, envelope: tamperedCt, now }),
		).toThrow(NetCryptoError);

		const tamperedAad: NetEnvelope = { ...env, kind: "a2a_proposal" };
		expect(() =>
			openEnvelope({ receiver: bob, senderSignPub: alice.signPub, senderKxPub: alice.kxPub, envelope: tamperedAad, now }),
		).toThrow(NetCryptoError);

		const tamperedSig: NetEnvelope = { ...env, sig: `${env.sig.slice(0, -2)}BB` };
		expect(() =>
			openEnvelope({ receiver: bob, senderSignPub: alice.signPub, senderKxPub: alice.kxPub, envelope: tamperedSig, now }),
		).toThrow(NetCryptoError);

		const badB64: NetEnvelope = { ...env, iv: "not+valid/base64=" };
		expect(() =>
			openEnvelope({ receiver: bob, senderSignPub: alice.signPub, senderKxPub: alice.kxPub, envelope: badB64, now }),
		).toThrow(NetCryptoError);

		expect(() =>
			openEnvelope({
				receiver: bob,
				senderSignPub: alice.signPub,
				senderKxPub: alice.kxPub,
				envelope: env,
				now: now + 400_000,
			}),
		).toThrow(NetCryptoError);

		expect(() =>
			openEnvelope({ receiver: alice, senderSignPub: alice.signPub, senderKxPub: alice.kxPub, envelope: env, now }),
		).toThrow(NetCryptoError);
	} finally {
		rmSync(dirA, { recursive: true, force: true });
		rmSync(dirB, { recursive: true, force: true });
		rmSync(dirC, { recursive: true, force: true });
	}
});
