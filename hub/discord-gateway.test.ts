import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Channels } from "./discord-channels.ts";
import { createDiscordGateway, type Incoming, isAllowedDiscordCdnUrl, loadSeenState, resolveDiscordAttachments } from "./discord-gateway.ts";
import { promptBlocks, promptBlocksAsync } from "./runtime/agy-prompt.ts";

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "discord-gw-test-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const snowflakeAt = (ms: number, seq = 0n): string => String(((BigInt(ms) - 1420070400000n) << 22n) | seq);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function deferred<T = void>() {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("isAllowedDiscordCdnUrl", () => {
	test("allows only official Discord HTTPS CDN hosts without credentials or custom ports", () => {
		expect(isAllowedDiscordCdnUrl("https://cdn.discordapp.com/attachments/1/2/a.png?ex=1")).toBe(true);
		expect(isAllowedDiscordCdnUrl("https://media.discordapp.net/attachments/1/2/a.webp")).toBe(true);
		expect(isAllowedDiscordCdnUrl("http://cdn.discordapp.com/attachments/1/2/a.png")).toBe(false);
		expect(isAllowedDiscordCdnUrl("https://cdn.discordapp.com.evil.com/a.png")).toBe(false);
		expect(isAllowedDiscordCdnUrl("https://127.0.0.1/a.png")).toBe(false);
		expect(isAllowedDiscordCdnUrl("https://169.254.169.254/latest/meta-data/")).toBe(false);
		expect(isAllowedDiscordCdnUrl("https://user:pass@cdn.discordapp.com/a.png")).toBe(false);
		expect(isAllowedDiscordCdnUrl("https://cdn.discordapp.com:8443/a.png")).toBe(false);
		expect(isAllowedDiscordCdnUrl("not a url")).toBe(false);
	});
});

describe("resolveDiscordAttachments", () => {
	test("downloads Discord CDN images into uploads and skips non-images and disallowed hosts", async () => {
		const uploadsDir = join(dir, "uploads");
		const fetched: string[] = [];
		const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
			expect(init?.redirect).toBe("manual");
			expect(init?.signal).toBeDefined();
			fetched.push(String(input));
			return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
		}) as unknown as typeof fetch;

		const out = await resolveDiscordAttachments(
			[
				{ filename: "shot.png", url: "https://cdn.discordapp.com/attachments/1/2/shot.png", content_type: "image/png" },
				{ filename: "doc.pdf", url: "https://cdn.discordapp.com/attachments/1/2/doc.pdf", content_type: "application/pdf" },
				{ filename: "evil.png", url: "https://evil.example/evil.png", content_type: "image/png" },
			],
			{ uploadsDir, fetchFn },
		);

		expect(fetched).toEqual(["https://cdn.discordapp.com/attachments/1/2/shot.png"]);
		expect(out[0]!.url.startsWith(uploadsDir)).toBe(true);
		expect(existsSync(out[0]!.url)).toBe(true);
		expect(new Uint8Array(readFileSync(out[0]!.url))).toEqual(PNG_BYTES);
		expect(out[1]!.url).toBe("https://cdn.discordapp.com/attachments/1/2/doc.pdf");
		expect(out[2]!.url).toBe("https://evil.example/evil.png");

		const blocks = promptBlocks(`[attachment] ${out[0]!.name} (${out[0]!.type}) ${out[0]!.url}`, true);
		expect(blocks).toHaveLength(2);
		expect(blocks[1]).toEqual({ type: "image", data: Buffer.from(PNG_BYTES).toString("base64"), mimeType: "image/png" });
	});

	test("blocks redirects to non-Discord hosts, enforces byte caps, and falls back to original URL on errors", async () => {
		const uploadsDir = join(dir, "uploads");
		const fetchFn = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("ssrf-redirect")) return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret.png" } });
			if (url.includes("ok-redirect")) return new Response(null, { status: 302, headers: { location: "https://media.discordapp.net/attachments/1/2/real.png" } });
			if (url.includes("media.discordapp.net")) return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
			if (url.includes("too-big")) return new Response(new Uint8Array(2048), { status: 200, headers: { "content-type": "image/png" } });
			if (url.includes("html-trap")) return new Response("<html>err</html>", { status: 200, headers: { "content-type": "text/html" } });
			return new Response("err", { status: 500 });
		}) as unknown as typeof fetch;

		const out = await resolveDiscordAttachments(
			[
				{ filename: "a.png", url: "https://cdn.discordapp.com/attachments/1/2/ssrf-redirect.png", content_type: "image/png" },
				{ filename: "b.png", url: "https://cdn.discordapp.com/attachments/1/2/ok-redirect.png", content_type: "image/png" },
				{ filename: "c.png", url: "https://cdn.discordapp.com/attachments/1/2/too-big.png", content_type: "image/png" },
				{ filename: "d.png", url: "https://cdn.discordapp.com/attachments/1/2/html-trap.png", content_type: "image/png" },
				{ filename: "e.png", url: "https://cdn.discordapp.com/attachments/1/2/server-err.png", content_type: "image/png" },
			],
			{ uploadsDir, fetchFn, maxBytes: 512 },
		);

		expect(out[0]!.url).toBe("https://cdn.discordapp.com/attachments/1/2/ssrf-redirect.png");
		expect(out[1]!.url.startsWith(uploadsDir)).toBe(true);
		expect(out[2]!.url).toBe("https://cdn.discordapp.com/attachments/1/2/too-big.png");
		expect(out[3]!.url).toBe("https://cdn.discordapp.com/attachments/1/2/html-trap.png");
		expect(out[4]!.url).toBe("https://cdn.discordapp.com/attachments/1/2/server-err.png");

		const dayDirs = readdirSync(uploadsDir);
		const files = dayDirs.flatMap(d => readdirSync(join(uploadsDir, d)));
		expect(files.filter(f => f.endsWith(".tmp"))).toEqual([]);
		expect(files).toHaveLength(1);
	});

	test("normalizes image/jpg, parameterized content_type, and non-image extensions through to promptBlocksAsync", async () => {
		const uploadsDir = join(dir, "uploads");
		const fetchFn = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("a.jpg")) return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/jpg" } });
			if (url.includes("b.png")) return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png; charset=utf-8" } });
			return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "application/octet-stream" } });
		}) as unknown as typeof fetch;

		const out = await resolveDiscordAttachments(
			[
				{ filename: "a.jpg", url: "https://cdn.discordapp.com/attachments/1/2/a.jpg", content_type: "image/jpg" },
				{ filename: "b.png", url: "https://cdn.discordapp.com/attachments/1/2/b.png", content_type: "image/png;charset=utf-8" },
				{ filename: "photo.bin", url: "https://cdn.discordapp.com/attachments/1/2/photo.bin", content_type: "image/png" },
			],
			{ uploadsDir, fetchFn },
		);

		expect(out[0]!.type).toBe("image/jpeg");
		expect(out[1]!.type).toBe("image/png");
		expect(out[2]!.type).toBe("image/png");
		expect(out[2]!.url.endsWith(".png")).toBe(true);

		const textWithHints = out.map(a => `[attachment] ${a.name} (${a.type}) ${a.url}`).join("\n");
		const blocksWithHints = await promptBlocksAsync(textWithHints, true);
		expect(blocksWithHints).toHaveLength(4);
		expect(blocksWithHints.slice(1).map(b => b.mimeType)).toEqual(["image/jpeg", "image/png", "image/png"]);

		const extOnly = await promptBlocksAsync(`[attachment] ${out[2]!.name} ${out[2]!.url}`, true);
		expect(extOnly).toHaveLength(2);
		expect(extOnly[1]!.mimeType).toBe("image/png");
	});
});

describe("loadSeenState", () => {
	test("supports legacy { last }, legacy { lastSeen }, per-channel map, and corrupt files", () => {
		const f1 = join(dir, "s1.json");
		writeFileSync(f1, JSON.stringify({ last: "1001" }));
		expect(loadSeenState(f1)).toEqual({ last: "1001", channels: {} });

		const f2 = join(dir, "s2.json");
		writeFileSync(f2, JSON.stringify({ lastSeen: "2002" }));
		expect(loadSeenState(f2)).toEqual({ last: "2002", channels: {} });

		const f3 = join(dir, "s3.json");
		writeFileSync(f3, JSON.stringify({ last: "3003", channels: { c1: "2500", c2: "3003", bad: "nope" } }));
		expect(loadSeenState(f3)).toEqual({ last: "3003", channels: { c1: "2500", c2: "3003" } });

		const f4 = join(dir, "s4.json");
		writeFileSync(f4, "{corrupt");
		expect(loadSeenState(f4)).toEqual({ last: "", channels: {} });
	});
});

describe("createDiscordGateway catchUp watermarks and image delivery", () => {
	test("snapshots per-channel watermarks at catchUp entry so concurrent MESSAGE_CREATE on another channel never skips offline messages", async () => {
		const now = Date.now();
		const idBase = snowflakeAt(now - 60_000, 1n);
		const idChBOffline = snowflakeAt(now - 30_000, 2n);
		const idChCLive = snowflakeAt(now - 1_000, 3n);

		const seenFile = join(dir, "discord-seen.json");
		const uploadsDir = join(dir, "uploads");
		writeFileSync(seenFile, JSON.stringify({ lastSeen: idBase }));

		const chARelease = deferred<void>();
		const chAStarted = deferred<void>();
		const chBQueried = deferred<string>();
		const receivedLive = deferred<Incoming>();
		const receivedOffline = deferred<Incoming>();
		const delivered: Incoming[] = [];
		const queries: string[] = [];

		let serverWs: { send(data: string): void } | undefined;
		const server = Bun.serve({
			port: 0,
			fetch(req, srv) {
				if (srv.upgrade(req)) return undefined;
				return new Response("ok");
			},
			websocket: {
				open(ws) {
					serverWs = ws;
					ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
				},
				message(ws, data) {
					const pkt = JSON.parse(String(data));
					if (pkt.op === 2) {
						ws.send(JSON.stringify({
							op: 0,
							s: 1,
							t: "READY",
							d: { session_id: "sess1", resume_gateway_url: `ws://127.0.0.1:${server.port}`, user: { username: "bot" } },
						}));
					}
				},
			},
		});

		const channels: Channels = {
			chat: "chA",
			dm: "chB",
			worklog: "chC",
			alert: "",
			brief: "",
			lanes: {},
			homes: {},
			work: {},
			threads: {},
		};
		const status = { enabled: true, connected: false, user: "", error: "" };

		const gw = createDiscordGateway({
			token: "tok",
			guild: "g1",
			owner: "owner1",
			channels,
			localIds: new Set(),
			status,
			save: () => {},
			rest: async (_method, path) => {
				queries.push(path);
				if (path.startsWith("/channels/chA/")) {
					chAStarted.resolve();
					await chARelease.promise;
					return [];
				}
				if (path.startsWith("/channels/chB/")) {
					chBQueried.resolve(path);
					return [{
						id: idChBOffline,
						channel_id: "chB",
						author: { id: "owner1", username: "owner" },
						content: "offline message in B",
						attachments: [{ filename: "pic.png", url: "https://cdn.discordapp.com/attachments/1/2/pic.png", content_type: "image/png" }],
					}];
				}
				return [];
			},
			isWorkParent: () => false,
			fixedConversation: id => (id === "chA" ? "chat" : id === "chC" ? "worklog" : undefined),
			starterThreads: () => ({}),
			classify: async () => undefined,
			onInteraction: () => {},
			onGone: () => {},
			onWork: () => {},
			seenFile,
			uploadsDir,
			gatewayUrl: `ws://127.0.0.1:${server.port}`,
			catchUpConcurrency: 1,
			fetchFn: (async () => new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } })) as unknown as typeof fetch,
		});

		try {
			gw.connect(msg => {
				delivered.push(msg);
				if (msg.id === idChCLive) receivedLive.resolve(msg);
				if (msg.id === idChBOffline) receivedOffline.resolve(msg);
			});

			await chAStarted.promise;

			serverWs!.send(JSON.stringify({
				op: 0,
				s: 2,
				t: "MESSAGE_CREATE",
				d: {
					id: idChCLive,
					channel_id: "chC",
					guild_id: "g1",
					author: { id: "owner1", username: "owner" },
					content: "live message in C",
					attachments: [],
				},
			}));

			await receivedLive.promise;
			const afterLiveDisk = JSON.parse(readFileSync(seenFile, "utf8"));
			expect(afterLiveDisk.last).toBe(idChCLive);
			expect(afterLiveDisk.channels.chC).toBe(idChCLive);

			chARelease.resolve();

			const chBQuery = await chBQueried.promise;
			expect(chBQuery).toBe(`/channels/chB/messages?after=${idBase}&limit=50`);

			const offlineMsg = await receivedOffline.promise;
			expect(offlineMsg.content).toBe("offline message in B");
			expect(offlineMsg.attachments).toHaveLength(1);
			expect(offlineMsg.attachments[0]!.url.startsWith(uploadsDir)).toBe(true);
			expect(existsSync(offlineMsg.attachments[0]!.url)).toBe(true);

			const finalDisk = JSON.parse(readFileSync(seenFile, "utf8"));
			expect(finalDisk.channels.chB).toBe(idChBOffline);
			expect(finalDisk.channels.chC).toBe(idChCLive);
			expect(finalDisk.last).toBe(idChCLive);
		} finally {
			await gw.disconnect();
			server.stop(true);
		}
	});

	test("preserves same-channel FIFO order across image and text messages and never records seen when stopIntake fires mid-download", async () => {
		const now = Date.now();
		const idM1 = snowflakeAt(now - 30_000, 1n);
		const idM2 = snowflakeAt(now - 20_000, 2n);
		const idM3 = snowflakeAt(now - 10_000, 3n);

		const seenFile = join(dir, "discord-seen.json");
		const uploadsDir = join(dir, "uploads");
		const m1FetchStarted = deferred<void>();
		const m1FetchRelease = deferred<void>();
		const m3FetchStarted = deferred<void>();
		const m3FetchRelease = deferred<void>();
		const readySeen = deferred<void>();
		const bothDelivered = deferred<void>();
		const delivered: Incoming[] = [];

		let serverWs: { send(data: string): void } | undefined;
		const server = Bun.serve({
			port: 0,
			fetch(req, srv) {
				if (srv.upgrade(req)) return undefined;
				return new Response("ok");
			},
			websocket: {
				open(ws) {
					serverWs = ws;
					ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
				},
				message(ws, data) {
					const pkt = JSON.parse(String(data));
					if (pkt.op === 2) {
						ws.send(JSON.stringify({
							op: 0,
							s: 1,
							t: "READY",
							d: { session_id: "sess2", resume_gateway_url: `ws://127.0.0.1:${server.port}`, user: { username: "bot" } },
						}));
						readySeen.resolve();
					}
				},
			},
		});

		const channels: Channels = {
			chat: "ch1",
			dm: "",
			worklog: "",
			alert: "",
			brief: "",
			lanes: {},
			homes: {},
			work: {},
			threads: {},
		};
		const status = { enabled: true, connected: false, user: "", error: "" };

		const gw = createDiscordGateway({
			token: "tok",
			guild: "g1",
			owner: "owner1",
			channels,
			localIds: new Set(),
			status,
			save: () => {},
			rest: async () => [],
			isWorkParent: () => false,
			fixedConversation: id => (id === "ch1" ? "chat" : undefined),
			starterThreads: () => ({}),
			classify: async () => undefined,
			onInteraction: () => {},
			onGone: () => {},
			onWork: () => {},
			seenFile,
			uploadsDir,
			gatewayUrl: `ws://127.0.0.1:${server.port}`,
			fetchFn: (async (input: string | URL | Request) => {
				const url = String(input);
				if (url.includes("m1.png")) {
					m1FetchStarted.resolve();
					await m1FetchRelease.promise;
				} else if (url.includes("m3.png")) {
					m3FetchStarted.resolve();
					await m3FetchRelease.promise;
				}
				return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
			}) as unknown as typeof fetch,
		});

		try {
			gw.connect(msg => {
				delivered.push(msg);
				if (delivered.length === 2) bothDelivered.resolve();
			});

			await readySeen.promise;

			serverWs!.send(JSON.stringify({
				op: 0,
				s: 2,
				t: "MESSAGE_CREATE",
				d: {
					id: idM1,
					channel_id: "ch1",
					guild_id: "g1",
					author: { id: "owner1", username: "owner" },
					content: "first with image",
					attachments: [{ filename: "m1.png", url: "https://cdn.discordapp.com/attachments/1/2/m1.png", content_type: "image/png" }],
				},
			}));
			await m1FetchStarted.promise;

			serverWs!.send(JSON.stringify({
				op: 0,
				s: 3,
				t: "MESSAGE_CREATE",
				d: {
					id: idM2,
					channel_id: "ch1",
					guild_id: "g1",
					author: { id: "owner1", username: "owner" },
					content: "second text only",
					attachments: [],
				},
			}));

			await Promise.resolve();
			await Promise.resolve();
			expect(delivered).toEqual([]);

			m1FetchRelease.resolve();
			await bothDelivered.promise;
			expect(delivered.map(m => m.id)).toEqual([idM1, idM2]);
			expect(delivered[0]!.attachments[0]!.url.startsWith(uploadsDir)).toBe(true);

			const afterM2 = JSON.parse(readFileSync(seenFile, "utf8"));
			expect(afterM2.channels.ch1).toBe(idM2);
			expect(afterM2.last).toBe(idM2);

			serverWs!.send(JSON.stringify({
				op: 0,
				s: 4,
				t: "MESSAGE_CREATE",
				d: {
					id: idM3,
					channel_id: "ch1",
					guild_id: "g1",
					author: { id: "owner1", username: "owner" },
					content: "third during shutdown",
					attachments: [{ filename: "m3.png", url: "https://cdn.discordapp.com/attachments/1/2/m3.png", content_type: "image/png" }],
				},
			}));
			await m3FetchStarted.promise;
			gw.stopIntake();
			m3FetchRelease.resolve();
			await Promise.resolve();
			await Promise.resolve();

			expect(delivered.map(m => m.id)).toEqual([idM1, idM2]);
			const afterStop = JSON.parse(readFileSync(seenFile, "utf8"));
			expect(afterStop.channels.ch1).toBe(idM2);
			expect(afterStop.last).toBe(idM2);
		} finally {
			await gw.disconnect();
			server.stop(true);
		}
	});
});
