import { afterEach, describe, expect, test } from "bun:test";
import { HUB_TOKEN } from "./config.ts";
import { mailByKey, postMail, type MailDeps } from "./mail.ts";
import { normCid, sanitizeMailHtml } from "./mailhtml.ts";
import { makeRoute } from "./routes.ts";
import {
	clearZeleBodyState,
	hydrateMailBody,
	setZeleBodyProvider,
	type GmailRawMessage,
	type GmailRawThread,
	type ZeleBodyProvider,
} from "./zele-body.ts";

const deps: MailDeps = {
	createThread: async () => ({ id: "1" }),
	send: async () => {},
	mailChannel: async () => undefined,
	discordOn: false,
	emit: () => {},
	wake: () => {},
};

const route = makeRoute({
	busyNow: () => [],
	restartGateway: () => "",
	restartGatewayNow: () => "",
});

const req = (path: string, auth = true) =>
	route(new Request(`http://hub.test${path}`, { headers: auth ? { "x-dotz-token": HUB_TOKEN } : {} }));

const b64url = (s: string | Uint8Array) =>
	Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64");

const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

afterEach(() => {
	setZeleBodyProvider(undefined);
	clearZeleBodyState();
});

describe("sanitizeMailHtml cid normalization", () => {
	test("matches case-insensitive, angle-bracketed, and URL-encoded Content-IDs while parking remote trackers", async () => {
		expect(normCid("<IMG_1438@mail>")).toBe("img_1438@mail");
		expect(normCid("cid:%3CIMG_1438%40mail%3E")).toBe("img_1438@mail");

		const html = [
			`<p>사진 확인 부탁드려요</p>`,
			`<img src="cid:img_1438@mail" alt="photo1">`,
			`<img src="cid:<IMG_1438@MAIL>" alt="photo2">`,
			`<img src="cid:%3CIMG_1438%40mail%3E" alt="photo3">`,
			`<img src="https://tracker.example/pixel.gif" width="1" height="1">`,
		].join("");

		const out = await sanitizeMailHtml(html, { "<IMG_1438@mail>": "/api/mail/k/files/0" });
		expect(out).toContain('<img src="/api/mail/k/files/0" alt="photo1">');
		expect(out).toContain('<img src="/api/mail/k/files/0" alt="photo2">');
		expect(out).toContain('<img src="/api/mail/k/files/0" alt="photo3">');
		expect(out).toContain('data-rsrc="https://tracker.example/pixel.gif"');
		expect(out).not.toMatch(/<img[^>]*\ssrc="https?:/i);
	});
});

describe("lazy Gmail hydration via /api/mail/<key>/body", () => {
	test("hydrates reply #3 in a multi-message Gmail thread (.3 index) with inline JPEG and serves secure headers", async () => {
		const threadId = "1a2985a0e7fecea6";
		const messages: GmailRawMessage[] = [
			{
				id: "msg-1",
				threadId,
				labelIds: ["INBOX"],
				payload: {
					mimeType: "text/plain",
					headers: [{ name: "From", value: "Sender <sender@example.com>" }],
					body: { data: b64url("첫 번째 메시지입니다") },
				},
			},
			{
				id: "msg-2",
				threadId,
				labelIds: ["SENT"],
				payload: {
					mimeType: "text/plain",
					headers: [{ name: "From", value: "Me <me@example.com>" }],
					body: { data: b64url("두 번째 답장입니다") },
				},
			},
			{
				id: "msg-3",
				threadId,
				labelIds: ["INBOX"],
				payload: {
					mimeType: "multipart/related",
					headers: [
						{ name: "From", value: "Sender <sender@example.com>" },
						{ name: "Message-ID", value: "<reply-3@example.com>" },
					],
					parts: [
						{
							mimeType: "multipart/alternative",
							parts: [
								{ mimeType: "text/plain", body: { data: b64url("확인 부탁드립니다.\n[image: IMG_1438.jpeg]") } },
								{
									mimeType: "text/html",
									body: {
										data: b64url(
											`<div>확인 부탁드립니다.<br><img src="cid:img_1438@mail" alt="IMG_1438.jpeg"><img src="https://track.example/p.png"></div>`,
										),
									},
								},
							],
						},
						{
							mimeType: "image/jpeg",
							filename: "IMG_1438.jpeg",
							headers: [
								{ name: "Content-ID", value: "<IMG_1438@mail>" },
								{ name: "Content-Disposition", value: 'inline; filename="IMG_1438.jpeg"' },
							],
							body: { attachmentId: "att-1438", size: FAKE_JPEG.length },
						},
					],
				},
			},
		];

		let threadCalls = 0;
		let attCalls = 0;
		const provider: ZeleBodyProvider = {
			listAccounts: async () => [{ email: "me@example.com", accountType: "google" }],
			getGmailThread: async (_account, tid) => {
				threadCalls++;
				return tid === threadId ? ({ id: threadId, messages } satisfies GmailRawThread) : undefined;
			},
			getGmailAttachment: async (_account, messageId, attachmentId) => {
				attCalls++;
				if (messageId === "msg-3" && attachmentId === "att-1438") return b64(FAKE_JPEG);
				return undefined;
			},
		};
		setZeleBodyProvider(provider);

		const posted = await postMail(
			{
				source: "score",
				id: `${threadId}.3`,
				account: "me@example.com",
				from: "Sender <sender@example.com>",
				to: "me@example.com",
				subject: "사진 확인 요청",
				body: "확인 부탁드립니다.\n[image: IMG_1438.jpeg]",
			},
			deps,
		);
		expect(mailByKey(posted.key)!.html).toBeUndefined();

		const bodyRes = await req(`/api/mail/${posted.key}/body`);
		expect(bodyRes.status).toBe(200);
		expect(bodyRes.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(bodyRes.headers.get("content-security-policy")).toContain("img-src data:");
		expect(bodyRes.headers.get("x-content-type-options")).toBe("nosniff");

		const html = await bodyRes.text();
		expect(html).toContain("확인 부탁드립니다.");
		expect(html).toContain(`src="/api/mail/${posted.key}/files/0"`);
		expect(html).toContain('data-rsrc="https://track.example/p.png"');
		expect(html).not.toMatch(/<img[^>]*\ssrc="https?:/i);

		const rec = mailByKey(posted.key)!;
		expect(rec.html).toBe(true);
		expect(rec.attachments).toHaveLength(1);
		expect(rec.attachments![0]!.inline).toBe(true);
		expect(rec.attachments![0]!.name).toBe("IMG_1438.jpeg");

		const fileRes = await req(`/api/mail/${posted.key}/files/0`);
		expect(fileRes.status).toBe(200);
		expect(fileRes.headers.get("content-type")).toBe("image/jpeg");
		expect(fileRes.headers.get("x-content-type-options")).toBe("nosniff");
		expect(fileRes.headers.get("cache-control")).toBe("private, max-age=86400");
		expect(new Uint8Array(await fileRes.arrayBuffer())).toEqual(FAKE_JPEG);

		expect((await req(`/api/mail/${posted.key}/files/0`, false)).status).toBe(403);
		expect((await req(`/api/mail/${posted.key}/body`, false)).status).toBe(403);
		expect((await req(`/api/mail/${posted.key}%2f..%2fsecret/files/0`)).status).toBe(404);
		expect(threadCalls).toBe(1);
		expect(attCalls).toBe(1);

		const secondBody = await req(`/api/mail/${posted.key}/body`);
		expect(secondBody.status).toBe(200);
		expect(threadCalls).toBe(1);
	});

	test("matches explicit messageId in a multi-message Gmail thread", async () => {
		const threadId = "2b3985a0e7feceb7";
		const provider: ZeleBodyProvider = {
			listAccounts: async () => [{ email: "me@example.com", accountType: "google" }],
			getGmailThread: async () => ({
				id: threadId,
				messages: [
					{
						id: "m-first",
						payload: { mimeType: "text/html", body: { data: b64url("<p>first</p>") } },
					},
					{
						id: "m-target",
						payload: {
							mimeType: "multipart/related",
							parts: [
								{ mimeType: "text/html", body: { data: b64url('<p>target</p><img src="cid:pic2">') } },
								{
									mimeType: "image/jpeg",
									filename: "pic2.jpg",
									headers: [{ name: "Content-ID", value: "<PIC2>" }],
									body: { data: b64url(FAKE_JPEG), size: FAKE_JPEG.length },
								},
							],
						},
					},
					{
						id: "m-third",
						payload: { mimeType: "text/html", body: { data: b64url("<p>third</p>") } },
					},
				],
			}),
			getGmailAttachment: async () => undefined,
		};
		setZeleBodyProvider(provider);

		const posted = await postMail(
			{
				source: "zele",
				id: threadId,
				messageId: "m-target",
				account: "me@example.com",
				from: "Peer <peer@example.com>",
				subject: "중간 메시지 테스트",
				body: "[image: pic2.jpg]",
			},
			deps,
		);

		const res = await req(`/api/mail/${posted.key}/body`);
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("target");
		expect(html).not.toContain("first");
		expect(html).toContain(`src="/api/mail/${posted.key}/files/0"`);
	});

	test("dedupes concurrent in-flight hydrations, caches negative misses, and enforces image byte cap", async () => {
		const threadId = "3c4985a0e7fecec8";
		const missId = "4d5985a0e7feced9";
		let threadFetches = 0;
		let missFetches = 0;
		let attFetches = 0;

		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});

		const provider: ZeleBodyProvider = {
			listAccounts: async () => [{ email: "me@example.com", accountType: "google" }],
			getGmailThread: async (_acc, tid) => {
				if (tid === missId) {
					missFetches++;
					return {
						id: missId,
						messages: [
							{
								id: "plain-only",
								payload: { mimeType: "text/plain", body: { data: b64url("일반 텍스트만 있는 메일") } },
							},
						],
					};
				}
				threadFetches++;
				await gate;
				return {
					id: threadId,
					messages: [
						{
							id: "m-cap",
							payload: {
								mimeType: "multipart/related",
								parts: [
									{
										mimeType: "text/html",
										body: { data: b64url('<p>캡 테스트</p><img src="cid:ok"><img src="cid:huge">') },
									},
									{
										mimeType: "image/jpeg",
										filename: "ok.jpg",
										headers: [{ name: "Content-ID", value: "<ok>" }],
										body: { attachmentId: "a-ok", size: FAKE_JPEG.length },
									},
									{
										mimeType: "image/jpeg",
										filename: "huge.jpg",
										headers: [{ name: "Content-ID", value: "<huge>" }],
										body: { attachmentId: "a-huge", size: 7 * 1024 * 1024 },
									},
								],
							},
						},
					],
				};
			},
			getGmailAttachment: async (_acc, _mid, aid) => {
				attFetches++;
				if (aid === "a-ok") return b64(FAKE_JPEG);
				return b64(new Uint8Array(7 * 1024 * 1024));
			},
		};
		setZeleBodyProvider(provider);

		const capMail = await postMail(
			{
				source: "zele",
				id: threadId,
				account: "me@example.com",
				from: "Sender <s@example.com>",
				subject: "용량 제한",
				body: "[image: ok.jpg]",
			},
			deps,
		);
		const p1 = hydrateMailBody(capMail.key);
		const p2 = hydrateMailBody(capMail.key);
		release();
		const [r1, r2] = await Promise.all([p1, p2]);
		expect([r1, r2]).toEqual([true, true]);
		expect(threadFetches).toBe(1);
		expect(attFetches).toBe(1);
		expect(mailByKey(capMail.key)!.attachments).toHaveLength(1);
		expect(mailByKey(capMail.key)!.attachments![0]!.name).toBe("ok.jpg");

		const plainMail = await postMail(
			{
				source: "zele",
				id: missId,
				account: "me@example.com",
				from: "Sender <s@example.com>",
				subject: "텍스트 전용",
				body: "일반 텍스트만 있는 메일",
			},
			deps,
		);
		expect((await req(`/api/mail/${plainMail.key}/body`)).status).toBe(404);
		expect((await req(`/api/mail/${plainMail.key}/body`)).status).toBe(404);
		expect(missFetches).toBe(1);
	});

	test("converts plain-text mail with inline image (no Content-ID) into minimal HTML and caps at 20 images", async () => {
		const plainImgId = "5e6985a0e7fecee0";
		const manyImgId = "6f7985a0e7fecef1";
		const provider: ZeleBodyProvider = {
			listAccounts: async () => [{ email: "me@example.com", accountType: "google" }],
			getGmailThread: async (_acc, tid) => {
				if (tid === plainImgId) {
					return {
						id: plainImgId,
						messages: [
							{
								id: "m-plain-img",
								payload: {
									mimeType: "multipart/mixed",
									parts: [
										{ mimeType: "text/plain", body: { data: b64url("현장입니다\n[image: site.jpg]") } },
										{
											mimeType: "image/jpeg",
											filename: "site.jpg",
											headers: [{ name: "Content-Disposition", value: 'inline; filename="site.jpg"' }],
											body: { data: b64url(FAKE_JPEG), size: FAKE_JPEG.length },
										},
									],
								},
							},
						],
					};
				}
				return {
					id: manyImgId,
					messages: [
						{
							id: "m-many",
							payload: {
								mimeType: "multipart/related",
								parts: [
									{
										mimeType: "text/html",
										body: {
											data: b64url(
												Array.from({ length: 24 }, (_, i) => `<img src="cid:img${i}">`).join(""),
											),
										},
									},
									...Array.from({ length: 24 }, (_, i) => ({
										mimeType: "image/jpeg",
										filename: `img${i}.jpg`,
										headers: [{ name: "Content-ID", value: `<IMG${i}>` }],
										body: { data: b64url(FAKE_JPEG), size: FAKE_JPEG.length },
									})),
								],
							},
						},
					],
				};
			},
			getGmailAttachment: async () => undefined,
		};
		setZeleBodyProvider(provider);

		const plainImg = await postMail(
			{
				source: "zele",
				id: plainImgId,
				account: "me@example.com",
				from: "Field <field@example.com>",
				subject: "현장 사진",
				body: "현장입니다\n[image: site.jpg]",
			},
			deps,
		);
		const res = await req(`/api/mail/${plainImg.key}/body`);
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("현장입니다");
		expect(html).toContain(`src="/api/mail/${plainImg.key}/files/0"`);
		expect(mailByKey(plainImg.key)!.attachments![0]!.inline).toBe(true);

		const many = await postMail(
			{
				source: "zele",
				id: manyImgId,
				account: "me@example.com",
				from: "Field <field@example.com>",
				subject: "사진 24장",
				body: "사진 여러장",
			},
			deps,
		);
		const manyRes = await req(`/api/mail/${many.key}/body`);
		expect(manyRes.status).toBe(200);
		expect(mailByKey(many.key)!.attachments).toHaveLength(20);
	});

	test("extracts inline images from IMAP raw MIME and keeps custom POST /api/mail inline cid pipeline working", async () => {
		const rawMime = [
			'Content-Type: multipart/related; boundary="B1"',
			"",
			"--B1",
			"Content-Type: text/html; charset=utf-8",
			"",
			'<p>IMAP 본문</p><img src="cid:imap_img@host">',
			"--B1",
			'Content-Type: image/jpeg; name="imap.jpg"',
			"Content-Transfer-Encoding: base64",
			"Content-ID: <IMAP_IMG@HOST>",
			'Content-Disposition: inline; filename="imap.jpg"',
			"",
			b64(FAKE_JPEG),
			"--B1--",
		].join("\r\n");

		setZeleBodyProvider({
			listAccounts: async () => [{ email: "imap@example.com", accountType: "imap_smtp" }],
			getGmailThread: async () => undefined,
			getGmailAttachment: async () => undefined,
			getImapRaw: async (_acc, tid) => (tid === "INBOX:42" ? rawMime : undefined),
		});

		const imapMail = await postMail(
			{
				source: "zele",
				id: "INBOX:42",
				account: "imap@example.com",
				from: "Partner <partner@example.com>",
				subject: "IMAP 인라인",
				body: "[image: imap.jpg]",
			},
			deps,
		);
		const imapRes = await req(`/api/mail/${imapMail.key}/body`);
		expect(imapRes.status).toBe(200);
		expect(await imapRes.text()).toContain(`src="/api/mail/${imapMail.key}/files/0"`);
		expect(mailByKey(imapMail.key)!.attachments![0]!.inline).toBe(true);

		const custom = await postMail(
			{
				source: "custom-plugin",
				id: "cust-1",
				from: "Plugin <p@example.com>",
				subject: "커스텀 인라인",
				html: '<p>커스텀</p><img src="cid:upper_cid@test">',
				attachments: [
					{ name: "pic.jpg", type: "image/jpeg", data: b64(FAKE_JPEG), cid: "<UPPER_CID@TEST>" },
					{ name: "doc.pdf", type: "application/pdf", data: b64("PDF") },
				],
			},
			deps,
		);
		const rec = mailByKey(custom.key)!;
		expect(rec.html).toBe(true);
		expect(rec.attachments![0]!.inline).toBe(true);
		expect(rec.attachments![1]!.inline).toBeUndefined();
		const customBody = await (await req(`/api/mail/${custom.key}/body`)).text();
		expect(customBody).toContain(`src="/api/mail/${custom.key}/files/0"`);
	});
});
