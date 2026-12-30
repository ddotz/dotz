import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOmoTaskInput, checkTaskInput } from "../extension/guard-brief.ts";
import { GUARD_DEFAULTS } from "../extension/guard-config.ts";
import { DATA_DIR, HUB_TOKEN } from "./config.ts";
import { onEmit, type HubEvent } from "./events.ts";
import { out } from "./outbound.ts";
import { makeRoute } from "./routes.ts";
import { routeLanes } from "./routes-lanes.ts";
import { knownSecrets, maskSecrets, secretIn } from "./secret-scan.ts";

const root = mkdtempSync(join(tmpdir(), "dotz-secret-scan-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let dir = "";
let seq = 0;

beforeEach(() => {
	dir = join(root, `run-${++seq}`);
	mkdirSync(join(dir, "secrets"), { recursive: true });
});

const FAKE_SK_PROJ = ["sk", "proj", "abcdefghijklmnopqrstuvwx1234"].join("-");
const FAKE_SK_ANT = ["sk", "ant", "1234567890abcdefghijklmno"].join("-");
const FAKE_SK_LIVE = ["sk", "live", "abcdefghijklmnopqrstuvwx99"].join("-");
const FAKE_SK_SHORT = ["sk", "1234567890abcdefghijklmnop"].join("-");
const FAKE_GHP = ["ghp", "1234567890abcdefghij1234567890abcd"].join("_");
const FAKE_GHP_30 = ["ghp", "1234567890abcdefghij1234567890"].join("_");

test("secretIn detects values in DATA/secrets/* and token regexes while ignoring safe file paths", () => {
	const tok = "secret_value_abcdef1234567890";
	writeFileSync(join(dir, "secrets", "hub-token"), `${tok}\n`);
	writeFileSync(join(dir, "secrets", "api.json"), JSON.stringify({ key: "json_secret_9988776655443322" }));
	expect(knownSecrets(dir)).toContain(tok);
	expect(secretIn(`leaked ${tok} here`, { dataDir: dir })).toContain("secret");
	expect(secretIn("leaked json_secret_9988776655443322 here", { dataDir: dir })).toContain("secret");
	expect(secretIn(`key ${FAKE_SK_PROJ}`, { dataDir: dir })).toContain("secret");
	expect(secretIn(`key ${FAKE_GHP}`, { dataDir: dir })).toContain("secret");
	expect(secretIn("-----BEGIN RSA PRIVATE KEY-----\nabc", { dataDir: dir })).toContain("private key");
	expect(secretIn("read ~/.dotz/secrets/hub-token at run time", { dataDir: dir })).toBeUndefined();
	expect(secretIn(`cat ${join(dir, "secrets", "hub-token")}`, { dataDir: dir })).toBeUndefined();
	expect(secretIn(`file /tmp/${FAKE_SK_PROJ}.txt`, { dataDir: dir })).toContain("secret");
	expect(secretIn(`GET /api/auth?token=${FAKE_GHP}`, { dataDir: dir })).toContain("secret");
	expect(secretIn(`/config/key=${FAKE_SK_ANT}`, { dataDir: dir })).toContain("secret");
});

test("maskSecrets redacts stored secrets and tokens while preserving local file paths", () => {
	const tok = "secret_mask_xyz9876543210987";
	writeFileSync(join(dir, "secrets", "peer-token"), tok);
	const res = maskSecrets(`token=${tok} api=${FAKE_SK_ANT} path=~/.dotz/secrets/peer-token`, { dataDir: dir });
	expect(res.masked).toBe(true);
	expect(res.text).not.toContain(tok);
	expect(res.text).not.toContain(FAKE_SK_ANT);
	expect(res.text).toContain("[REDACTED_SECRET]");
	expect(res.text).toContain("~/.dotz/secrets/peer-token");
	const queryLeak = maskSecrets(`GET /api/v1?key=${FAKE_SK_PROJ} /tmp/${FAKE_GHP}.txt`, { dataDir: dir });
	expect(queryLeak.masked).toBe(true);
	expect(queryLeak.text).not.toContain(FAKE_SK_PROJ);
	expect(queryLeak.text).not.toContain(FAKE_GHP);
});

test("POST /api/send and POST /api/lanes reject briefs/messages containing secrets", async () => {
	const route = makeRoute({ busyNow: () => [], restartGateway: () => "", restartGatewayNow: () => "" });
	const sendRes = await route(
		new Request("http://127.0.0.1/api/send", {
			method: "POST",
			headers: { "x-dotz-token": HUB_TOKEN },
			body: JSON.stringify({ target: "web", text: `token ${FAKE_GHP_30}`, session: "main" }),
		}),
	);
	expect(sendRes.status).toBe(422);
	expect(((await sendRes.json()) as { reason?: string }).reason).toContain("secret");

	const cwd = join(dir, "repo");
	mkdirSync(cwd, { recursive: true });
	const url = new URL("http://127.0.0.1/api/lanes");
	const laneRes = (await routeLanes(
		new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "sec-lane",
				title: "보안 점검",
				cwd,
				why: "multi-hour security verification",
				hours: 2,
				brief: `Use ${FAKE_SK_PROJ}.\nDone when: \`true\``,
			}),
		}),
		url,
		["api", "lanes"],
	))!;
	expect(laneRes.status).toBe(422);
	expect(((await laneRes.json()) as { error?: string }).error).toContain("secret");
});

test("guard-brief rejects worker briefs with leaked secrets in both omp and OmO shapes", () => {
	const omp = checkTaskInput(
		{ tasks: [{ agent: "task", task: `Run with ${FAKE_SK_SHORT}\nDone when: passes` }] },
		false,
		[],
		GUARD_DEFAULTS,
	);
	expect("reason" in omp && omp.reason).toContain("secret");
	const omo = checkOmoTaskInput(
		{ prompt: `Run with ${FAKE_GHP_30}\nDone when: passes` },
		false,
		[],
		GUARD_DEFAULTS,
	);
	expect("reason" in omo && omo.reason).toContain("secret");
});

test("outbound out() masks leaked secrets before emitting externally", async () => {
	const seen: HubEvent[] = [];
	onEmit(e => {
		if (e.kind === "out" && e.target === "web") seen.push(e);
	});
	await out("web", `결과: key ${FAKE_SK_LIVE}`, undefined, { source: "orchestrator" });
	const last = seen.at(-1);
	expect(last?.text).toContain("[REDACTED_SECRET]");
	expect(last?.text).not.toContain(FAKE_SK_LIVE);
	expect(DATA_DIR).toBeTruthy();
});

test("secretIn and maskSecrets catch zero-width, newline, Base64, Hex, and URL-encoded variants of high-entropy secrets", () => {
	const high = "Kj8#mP2+vQ9/xR4=nL7";
	writeFileSync(join(dir, "secrets", "high-tok"), `${high}\n`);

	const withZeroWidth = `${high.slice(0, 5)}\u200B${high.slice(5, 11)}\uFEFF${high.slice(11)}`;
	const withNewline = `${high.slice(0, 6)}\r\n${high.slice(6, 13)}\n${high.slice(13)}`;
	const b64Padded = Buffer.from(high, "utf8").toString("base64");
	const b64Unpadded = b64Padded.replace(/=+$/, "");
	const hexLower = Buffer.from(high, "utf8").toString("hex");
	const hexUpper = hexLower.toUpperCase();
	const urlUpper = encodeURIComponent(high);
	const urlLower = urlUpper.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase());

	for (const sample of [withZeroWidth, withNewline, b64Padded, b64Unpadded, hexLower, hexUpper, urlUpper, urlLower]) {
		expect(secretIn(`payload ${sample} end`, { dataDir: dir })).toContain("secret");
		const masked = maskSecrets(`payload ${sample} end`, { dataDir: dir });
		expect(masked.masked).toBe(true);
		expect(masked.text).toBe("payload [REDACTED_SECRET] end");
	}
});

test("encoded and obfuscated checks skip low-entropy values, reversed strings, and partial windows to avoid false positives", () => {
	const low = "just-an-ordinary-setting";
	const high = "Zx9Qv4Bn7Mk2Lp5Rt8Wy1";
	writeFileSync(join(dir, "secrets", "low-val"), `${low}\n`);
	writeFileSync(join(dir, "secrets", "high-val"), `${high}\n`);

	const lowB64 = Buffer.from(low, "utf8").toString("base64");
	const lowHex = Buffer.from(low, "utf8").toString("hex");
	const lowSplit = `${low.slice(0, 8)}\n${low.slice(8)}`;
	expect(secretIn(`text ${lowB64} ${lowHex} ${lowSplit}`, { dataDir: dir })).toBeUndefined();

	const reversedHigh = [...high].reverse().join("");
	const partialHigh = high.slice(0, 16);
	expect(secretIn(`reversed=${reversedHigh} slice=${partialHigh}`, { dataDir: dir })).toBeUndefined();
});
