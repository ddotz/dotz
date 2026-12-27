import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpace } from "./spaces.ts";
import { importSpaceAssetFromUrl } from "./spaces-assets.ts";
import { buildSpaceCsp, injectSpaceBridge, serveSpace, SPACE_CSP, SPACE_FONT_CDN } from "./spaces-serve.ts";
import { verifySpaceHtml } from "./spaces-verify.ts";

let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "dotz-spaces-serve-test-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("SPACE_CSP and buildSpaceCsp enforce opaque sandbox, allow-forms, base-uri, dynamic ancestors, and print mode", () => {
	expect(SPACE_CSP).toContain("sandbox allow-scripts allow-forms;");
	expect(SPACE_CSP).toContain("base-uri 'none'");
	expect(SPACE_CSP).not.toContain("allow-same-origin");
	expect(SPACE_CSP).toContain("connect-src 'none'");
	expect(SPACE_CSP).toContain(`font-src data: ${SPACE_FONT_CDN}`);
	expect(SPACE_CSP).toContain("frame-ancestors 'self'");
	expect(SPACE_CSP).toContain("form-action 'none'");

	const withPeers = buildSpaceCsp({ frameAncestors: ["https://peer.ts.net:8443", "bad;inject", "javascript:evil"] });
	expect(withPeers).toContain("frame-ancestors 'self' https://peer.ts.net:8443");
	expect(withPeers).not.toContain("bad;inject");

	const printCsp = buildSpaceCsp({ print: true });
	expect(printCsp).toContain("sandbox allow-scripts allow-forms allow-modals;");
	expect(printCsp).not.toContain("allow-same-origin");
});

test("injectSpaceBridge injects early after <head> before page scripts, seals dotzSpace, and supports new RPCs", () => {
	const page = "<!doctype html><html><head><script>window.dotzSpace={hijack:true};</script><title>T</title></head><body><main>Hi</main></body></html>";
	const withHead = injectSpaceBridge(page, "my-app", { pick: true, readOnly: true });
	expect(withHead).toContain("window.dotzSpace=Object.freeze");
	expect(withHead).toContain("Object.defineProperty(window,\"dotzSpace\"");
	expect(withHead).toContain('"my-app"');
	expect(withHead).toContain('kind:"ready"');
	expect(withHead).toContain("loadImage:loadImage");
	expect(withHead).toContain("fetchData:fetchData");
	expect(withHead).toContain("openUrl:openUrl");
	expect(withHead).toContain("runAction:runAction");
	expect(withHead).toContain("dotz-space:action");
	expect(withHead).toContain("dotz-space:action-result");
	expect(withHead).toContain("renderChart:renderChart");
	expect(withHead).toContain("print:print");
	expect(withHead).toContain("setContext:setContext");
	expect(withHead).toContain("isReadOnly:isReadOnly");
	expect(withHead.indexOf("window.dotzSpace=Object.freeze")).toBeLessThan(withHead.indexOf("window.dotzSpace={hijack:true}"));
	expect(withHead.indexOf("dotz-pick")).toBeLessThan(withHead.indexOf("window.dotzSpace={hijack:true}"));
	expect(withHead.indexOf("dotz-pick")).toBeLessThan(withHead.indexOf("</body>"));
	expect(verifySpaceHtml(withHead).checks.scriptSyntax).toBe(true);

	const noHead = injectSpaceBridge("<div>bare</div>", "bare-app");
	expect(noHead.startsWith("<script>")).toBe(true);
	expect(noHead.endsWith("<div>bare</div>")).toBe(true);

	const escaped = injectSpaceBridge("<p>x</p>", "a</script><b");
	expect(escaped).not.toContain("a</script><b");
	expect(escaped).toContain("\\u003c/script\\u003e");
});

test("serveSpace serves HTML with CSP, ETag/304, pick=1, print=1, HEAD, and 404", async () => {
	createSpace(dir, {
		id: "demo",
		title: "Demo",
		html: "<!doctype html><html><head><title>Demo</title></head><body><h1>Hello</h1></body></html>",
	});

	const res = serveSpace(new Request("http://localhost/spaces/demo"), dir, "demo", { frameAncestors: [] });
	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
	expect(res.headers.get("content-security-policy")).toBe(SPACE_CSP);
	expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	expect(res.headers.get("cache-control")).toBe("private, no-cache");
	const etag = res.headers.get("etag") ?? "";
	expect(etag.startsWith('W/"')).toBe(true);
	const html = await res.text();
	expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(html, "utf8")));
	expect(html).toContain("window.dotzSpace");
	expect(html).not.toContain("dotz-pick");

	const res304 = serveSpace(
		new Request("http://localhost/spaces/demo", { headers: { "if-none-match": etag } }),
		dir,
		"demo",
		{ frameAncestors: [] },
	);
	expect(res304.status).toBe(304);
	expect(await res304.text()).toBe("");

	const printRes = serveSpace(new Request("http://localhost/spaces/demo?print=1"), dir, "demo", { frameAncestors: [] });
	expect(printRes.headers.get("content-security-policy")).toContain("allow-modals");
	expect(printRes.headers.get("content-security-policy")).not.toContain("allow-same-origin");
	expect(await printRes.text()).toContain("window.print");

	const pickedRes = serveSpace(new Request("http://localhost/spaces/demo?pick=1"), dir, "demo", { pick: true, frameAncestors: [] });
	expect(await pickedRes.text()).toContain("dotz-pick");

	const headRes = serveSpace(new Request("http://localhost/spaces/demo", { method: "HEAD" }), dir, "demo", { frameAncestors: [] });
	expect(headRes.status).toBe(200);
	expect(headRes.headers.get("content-length")).toBe(String(Buffer.byteLength(html, "utf8")));
	expect(await headRes.text()).toBe("");

	const missingGet = serveSpace(new Request("http://localhost/spaces/nope"), dir, "nope");
	expect(missingGet.status).toBe(404);
	const missingHead = serveSpace(new Request("http://localhost/spaces/nope", { method: "HEAD" }), dir, "nope");
	expect(missingHead.status).toBe(404);
	expect(await missingHead.text()).toBe("");
});

test("injectSpaceBridge handles Stitch v2 kit, editorial/deck kits, strict data-dotz-nokit, and theme param", async () => {
	const html = injectSpaceBridge("<!doctype html><html><head><title>Kit</title></head><body><p>data-dotz-nokit in body text</p></body></html>", "kit-app", { theme: "dark" });
	expect(html).toContain("<style data-dotz-kit>");
	expect(html).toContain("@font-face");
	expect(html).toContain("--dz-bg:#f2f4f6");
	expect(html).toContain("--dz-bg:#111113");
	expect(html).toContain("<style data-dotz-kit-studio>");
	expect(html).toContain("window.dotzStudio=Object.freeze");
	expect(html).toContain("#2762d4");
	expect(html).toContain("prefers-reduced-motion");
	expect(html).toContain('document.documentElement.dataset.theme="dark"');
	expect(html).toContain("esc:esc,toast:toast,bind:bind");
	expect(html).toContain('d.kind==="theme"');
	expect(verifySpaceHtml(html).checks.scriptSyntax).toBe(true);

	const noKit = injectSpaceBridge("<!doctype html><html data-dotz-nokit><head></head><body>raw</body></html>", "raw-app");
	expect(noKit).not.toContain("<style data-dotz-kit>");
	expect(noKit).toContain("window.dotzSpace=Object.freeze");

	const editorial = injectSpaceBridge('<!doctype html><html data-dotz-kit="editorial"><head></head><body>doc</body></html>', "doc-app");
	expect(editorial).toContain("<style data-dotz-kit-editorial>");
	expect(editorial).toContain("#f5f4ed");

	const deck = injectSpaceBridge('<!doctype html><html data-dotz-kit="deck"><head></head><body>slides</body></html>', "deck-app");
	expect(deck).toContain("<style data-dotz-kit-deck>");
	expect(deck).not.toContain("<style data-dotz-kit-studio>");
	expect(deck).toContain("13.333in 7.5in");

	const studio = injectSpaceBridge('<!doctype html><html data-dotz-kit="studio"><head></head><body>app</body></html>', "studio-app");
	expect(studio).toContain("<style data-dotz-kit-studio>");
	expect(studio).toContain("<script data-dotz-kit-studio>");
	expect(studio).toContain(".st-bento");
	expect(studio).toContain("window.dotzStudio=Object.freeze");
	expect(verifySpaceHtml(studio).checks.scriptSyntax).toBe(true);

	const badTheme = injectSpaceBridge("<html><head></head><body></body></html>", "x", { theme: 'dark"</script>' });
	expect(badTheme).not.toContain('<script>document.documentElement.dataset.theme=');
	expect(badTheme).not.toContain('dark"</script>');

	createSpace(dir, {
		id: "themed",
		title: "Themed",
		html: "<!doctype html><html><head></head><body>hi</body></html>",
	});
	const res = serveSpace(new Request("http://localhost/spaces/themed?theme=light"), dir, "themed");
	const body = await res.text();
	expect(body).toContain('document.documentElement.dataset.theme="light"');

	const p1 = serveSpace(new Request("http://localhost/spaces/themed?pick=1&pickNonce=n1"), dir, "themed", { pick: true, pickNonce: "n1" });
	const p2 = serveSpace(new Request("http://localhost/spaces/themed?pick=1&pickNonce=n2"), dir, "themed", { pick: true, pickNonce: "n2" });
	expect(p1.headers.get("etag")).not.toBe(p2.headers.get("etag"));
	const p1Text = await p1.text();
	expect(p1Text).toContain("res.data||res.buffer");
	expect(p1Text).toContain("res.light!==undefined||res.dark!==undefined");
	expect(p1Text).toContain('kind:"context"');

	const emb = serveSpace(new Request("http://localhost/spaces/themed?embed=1"), dir, "themed");
	const std = serveSpace(new Request("http://localhost/spaces/themed"), dir, "themed");
	expect(emb.headers.get("etag")).not.toBe(std.headers.get("etag"));
	const embText = await emb.text();
	expect(embText).toContain('document.documentElement.dataset.embed="1"');
	expect(embText).toContain(':root[data-embed="1"] .dz-title{display:none}');
});

test("injectSpaceBridge ignores <head> inside HTML comments and injects after real <head>", () => {
	const html = "<!-- fake <head> inside comment --><!doctype html><html><head><title>Real</title></head><body>ok</body></html>";
	const out = injectSpaceBridge(html, "cmt-sp");
	const commentEnd = out.indexOf("-->");
	const realHeadIdx = out.indexOf("<head>", commentEnd);
	const bridgeIdx = out.indexOf("window.dotzSpace=Object.freeze");
	expect(realHeadIdx).toBeGreaterThan(commentEnd);
	expect(bridgeIdx).toBeGreaterThan(realHeadIdx);
	expect(out.slice(0, commentEnd + 3)).toBe("<!-- fake <head> inside comment -->");
});

test("importSpaceAssetFromUrl blocks private/loopback URLs by default and imports valid remote images safely", async () => {
	createSpace(dir, { id: "img-sp", title: "Images", html: "<!doctype html><html><head></head><body>ok</body></html>" });
	await expect(importSpaceAssetFromUrl(dir, "img-sp", { url: "http://127.0.0.1:9999/secret.png" })).rejects.toThrow();

	const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
	const imgServer = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => new Response(pngBytes, { headers: { "content-type": "image/png" } }),
	});
	const prevLoopback = process.env.DOTZ_NET_ALLOW_LOOPBACK;
	process.env.DOTZ_NET_ALLOW_LOOPBACK = "1";
	try {
		const saved = await importSpaceAssetFromUrl(dir, "img-sp", { url: `http://127.0.0.1:${imgServer.port}/photo.png` });
		expect(saved.ref.startsWith("asset:")).toBe(true);
		expect(saved.mime).toBe("image/png");
		expect(saved.bytes).toBe(pngBytes.byteLength);
	} finally {
		if (prevLoopback === undefined) delete process.env.DOTZ_NET_ALLOW_LOOPBACK;
		else process.env.DOTZ_NET_ALLOW_LOOPBACK = prevLoopback;
		imgServer.stop(true);
	}
});
