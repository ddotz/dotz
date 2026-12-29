// Upload storage, the read-only file route's guards (roots, traversal, symlinks, secrets), Range, and the live-lane rule.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { allowedRoots, attachmentLines, canvasRoute, fileLinePaths, fileRoute, FileError, messageFiles, resolveAllowed, safeName, saveUpload, ownerFiles, serveFile, snapshotResults, UPLOADS, uploadsFrom } from "./files.ts";
import { FILES, queueSnapshots, snapshotsIdle } from "./filesnap.ts";
import { isTempLane } from "./lanes.ts";

const DATA = process.env.DOTZ_DIR!;
const ROOT = join(DATA, "fixtures-root");
mkdirSync(join(ROOT, "sub"), { recursive: true });
writeFileSync(join(ROOT, "sub", "a.txt"), "0123456789");
writeFileSync(join(DATA, "outside.txt"), "nope");
writeFileSync(join(ROOT, "anthropic-api-key"), "x");
symlinkSync(join(DATA, "outside.txt"), join(ROOT, "link.txt"));

const status = (fn: () => unknown) => {
	try {
		fn();
	} catch (e) {
		return e instanceof FileError ? e.status : -1;
	}
	return 200;
};

test("safeName keeps Korean, drops path parts and dotfile prefixes", () => {
	expect(safeName("../../etc/passwd")).toBe("passwd");
	expect(safeName("수업 자료 (1).pdf")).toBe("수업 자료 _1_.pdf");
	expect(safeName(".env")).toBe("env");
	expect(safeName("")).toBe("file");
});

test("an upload keeps the name it came with beside the safe one, through the record the page sends back", async () => {
	const up = await saveUpload(new File(["x"], "(마크추가)파일.pdf"));
	expect(up).toMatchObject({ name: "_마크추가_파일.pdf", original: "(마크추가)파일.pdf" });
	expect(messageFiles([up])[0]).toMatchObject({ name: "_마크추가_파일.pdf", original: "(마크추가)파일.pdf" });
	expect((await saveUpload(new File(["x"], "note.txt"))).original).toBeUndefined();
});

test("uploads are stored under the uploads dir and the size limit holds", async () => {
	const up = await saveUpload(new File(["hello"], "note.txt", { type: "text/plain" }));
	expect(up.path.startsWith(UPLOADS)).toBe(true);
	expect(await Bun.file(up.path).text()).toBe("hello");
	expect(up).toMatchObject({ name: "note.txt", size: 5 });
	await expect(saveUpload(new File(["x".repeat(20)], "big.bin"), UPLOADS, 10)).rejects.toMatchObject({ status: 413 });
	const form = new FormData();
	form.append("file", new File(["a"], "one.png", { type: "image/png" }));
	form.append("file", new File(["b"], "two.txt"));
	const got = await uploadsFrom(new Request("http://x/api/upload", { method: "POST", body: form }));
	expect(got.map(f => f.name)).toEqual(["one.png", "two.txt"]);
	expect(attachmentLines(got).split("\n")[0]).toBe(`[attachment] one.png (image/png) ${got[0].path}`);
	expect(messageFiles([{ path: got[0].path, name: "one.png" }, { path: join(DATA, "outside.txt") }]).map(f => f.name)).toEqual(["one.png"]);
});

test("a composer token names its file in the [attachment] line, and only a token's shape passes", async () => {
	const [up] = await uploadsFrom(new Request("http://x/api/upload", { method: "POST", body: (() => { const f = new FormData(); f.append("file", new File(["a"], "shot.png", { type: "image/png" })); return f; })() }));
	const [good, bad] = messageFiles([{ ...up, label: "이미지2" }, { ...up, label: "x\n[attachment] evil" }]);
	expect(attachmentLines([good])).toBe(`[attachment] 이미지2: shot.png (image/png) ${good.path}`);
	expect(bad.label).toBeUndefined();
});

test("?thumb=1 answers a small webp under the original's ETag, and a small file as it is", async () => {
	const w = 800, h = 800, pixels = w * h * 3, head = Buffer.alloc(54);
	head.write("BM"); head.writeUInt32LE(54 + pixels, 2); head.writeUInt32LE(54, 10); head.writeUInt32LE(40, 14); head.writeInt32LE(w, 18); head.writeInt32LE(h, 22); head.writeUInt16LE(1, 26); head.writeUInt16LE(24, 28); head.writeUInt32LE(pixels, 34);
	const { path: big } = await saveUpload(new File([Buffer.concat([head, Buffer.alloc(pixels, 120)])], "big.png", { type: "image/png" }));
	const ask = (path: string, headers = {}) => { const url = new URL(`http://x/api/file?path=${encodeURIComponent(path)}&thumb=1`); return fileRoute(new Request(url, { headers }), url, allowedRoots([ROOT, UPLOADS]), new Set()); };
	const res = await ask(big);
	expect(res.headers.get("content-type")).toBe("image/webp");
	const bytes = await res.arrayBuffer();
	expect(bytes.byteLength).toBeLessThan(pixels / 10);
	expect((await ask(big, { "if-none-match": res.headers.get("etag")! })).status).toBe(304);
	expect((await ask(join(ROOT, "sub", "a.txt"))).headers.get("content-type")).toContain("text/plain");
});

test("the file route serves only regular files inside allowed roots", () => {
	const roots = allowedRoots([ROOT, DATA, "/"]);
	expect(roots.some(r => r.endsWith("/fixtures-root"))).toBe(true);
	expect(roots).not.toContain("/");
	expect(roots.some(r => r.endsWith("/data"))).toBe(false);
	expect(status(() => resolveAllowed(join(ROOT, "sub", "a.txt"), roots))).toBe(200);
	expect(status(() => resolveAllowed(join(ROOT, "sub", "..", "..", "outside.txt"), roots))).toBe(403);
	expect(status(() => resolveAllowed(join(ROOT, "link.txt"), roots))).toBe(403);
	expect(status(() => resolveAllowed(join(ROOT, "anthropic-api-key"), roots))).toBe(403);
	expect(status(() => resolveAllowed(join(ROOT, "missing.txt"), roots))).toBe(404);
	expect(status(() => resolveAllowed(join(ROOT, "sub"), roots))).toBe(400);
	expect(status(() => resolveAllowed("sub/a.txt", roots))).toBe(400);
});

test("serveFile answers 304 to the ETag of an unchanged file", () => {
	const p = join(UPLOADS, "etag.txt");
	writeFileSync(p, "same bytes");
	const etag = serveFile(p, new Request("http://x")).headers.get("etag")!;
	const again = serveFile(p, new Request("http://x", { headers: { "if-none-match": etag } }));
	expect(again.status).toBe(304);
	writeFileSync(p, "other bytes, longer");
	expect(serveFile(p, new Request("http://x", { headers: { "if-none-match": etag } })).status).toBe(200);
});

test("serveFile sets type, disposition and answers byte ranges", async () => {
	const p = resolveAllowed(join(ROOT, "sub", "a.txt"), allowedRoots([ROOT]));
	const full = serveFile(p, new Request("http://x"));
	expect(full.headers.get("content-type")).toContain("text/plain");
	expect(full.headers.get("content-disposition")).toStartWith("inline;");
	expect(full.headers.get("content-security-policy")).toContain("sandbox");
	expect(serveFile(p, new Request("http://x"), true).headers.get("content-disposition")).toStartWith("attachment;");
	const part = serveFile(p, new Request("http://x", { headers: { range: "bytes=2-4" } }));
	expect(part.status).toBe(206);
	expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
	expect(await part.text()).toBe("234");
	const tail = serveFile(p, new Request("http://x", { headers: { range: "bytes=-3" } }));
	expect(await tail.text()).toBe("789");
	expect(serveFile(p, new Request("http://x", { headers: { range: "bytes=50-" } })).status).toBe(416);
});

test("serveFile serves mp4 inline with video/mp4, supports Range 206, and honours download=1", async () => {
	const mp4 = join(ROOT, "sub", "clip.mp4");
	writeFileSync(mp4, Buffer.from("0123456789abcdef"));
	const url = new URL(`http://x/api/file?path=${encodeURIComponent(mp4)}`);
	const full = await fileRoute(new Request(url), url, allowedRoots([ROOT]), new Set());
	expect(full.status).toBe(200);
	expect(full.headers.get("content-type")).toStartWith("video/mp4");
	expect(full.headers.get("content-disposition")).toStartWith("inline;");
	expect(full.headers.get("accept-ranges")).toBe("bytes");
	const ranged = await fileRoute(new Request(url, { headers: { range: "bytes=4-9" } }), url, allowedRoots([ROOT]), new Set());
	expect(ranged.status).toBe(206);
	expect(ranged.headers.get("content-range")).toBe("bytes 4-9/16");
	expect(await ranged.text()).toBe("456789");
	const dlUrl = new URL(`http://x/api/file?path=${encodeURIComponent(mp4)}&download=1`);
	const dl = await fileRoute(new Request(dlUrl), dlUrl, allowedRoots([ROOT]), new Set());
	expect(dl.headers.get("content-disposition")).toStartWith("attachment;");
});

test("an HTML page runs its own script only in an opaque, offline sandbox; other files stay script-free", () => {
	writeFileSync(join(ROOT, "flow.html"), "<div id=app></div><script>app.textContent='built'</script>");
	const csp = canvasRoute(new Request("http://x"), new URL(`http://x/api/canvas?path=${encodeURIComponent(join(ROOT, "flow.html"))}`), allowedRoots([ROOT]), new Set()).headers.get("content-security-policy") ?? "";
	expect(csp).toStartWith("sandbox allow-scripts;");
	expect(csp).not.toContain("allow-same-origin");
	expect(csp).toContain("script-src 'self' 'unsafe-inline'");
	expect(csp).toContain("connect-src 'none'");
	expect(serveFile(join(ROOT, "sub", "a.txt"), new Request("http://x")).headers.get("content-security-policy")).toStartWith("sandbox; default-src 'none';");
});

test("a canvas page gets the picker bridge only with pick=1, and never loses its length", async () => {
	writeFileSync(join(ROOT, "bridge.html"), "<!doctype html><html><body><p>hi</p></body></html>");
	writeFileSync(join(ROOT, "bare.html"), "<p>hi</p>");
	const at = (name: string, q: string) => canvasRoute(new Request("http://x"), new URL(`http://x/api/canvas?path=${encodeURIComponent(join(ROOT, name))}${q}`), allowedRoots([ROOT]), new Set());
	const plain = await at("bridge.html", "").text();
	expect(plain).toBe("<!doctype html><html><body><p>hi</p></body></html>");
	const res = at("bridge.html", "&pick=1");
	const page = await res.text();
	expect(page).toContain("<p>hi</p>");
	expect(page).toContain("dotz-pick");
	expect(page.indexOf("dotz-pick")).toBeGreaterThan(page.indexOf("<p>hi</p>"));
	expect(page.endsWith("</body></html>")).toBe(true);
	expect(res.headers.get("content-length")).toBe(String(new TextEncoder().encode(page).byteLength));
	expect(res.headers.get("content-security-policy")).toContain("connect-src 'none'");
	expect(res.headers.get("content-security-policy")).not.toContain("allow-same-origin");
	const bare = await at("bare.html", "&pick=1").text();
	expect(bare.startsWith("<p>hi</p>")).toBe(true);
	expect(bare).toContain("dotz-pick");
});

test("temp-folder lanes never count as live projects", () => {
	expect(isTempLane({ cwd: "/tmp/dotz-fix5-block" })).toBe(true);
	expect(isTempLane({ cwd: "/private/tmp/dotz-latprobe" })).toBe(true);
	expect(isTempLane({ cwd: "/Users/x/.dotz/lanes/a/worktree", worktree: { path: "", repo: "/tmp/repo", branch: "", base: "" } })).toBe(true);
	expect(isTempLane({ cwd: "/Users/x/Code/dotz" })).toBe(false);
});

test("a message whose staged upload is gone is refused with how many are missing, never sent without it", () => {
	mkdirSync(join(UPLOADS, "t"), { recursive: true });
	const kept = join(UPLOADS, "t", "kept.pdf");
	writeFileSync(kept, "%PDF");
	expect(ownerFiles([{ path: kept, name: "kept.pdf" }]).map(f => f.name)).toEqual(["kept.pdf"]);
	expect(status(() => ownerFiles([{ path: kept, name: "kept.pdf" }, { path: join(UPLOADS, "t", "gone.xlsx"), name: "gone.xlsx" }]))).toBe(400);
	expect(status(() => ownerFiles([{ path: join(DATA, "outside.txt") }]))).toBe(400);
	expect(ownerFiles(undefined)).toEqual([]);
	expect(messageFiles([{ path: kept }, { path: join(UPLOADS, "t", "gone.xlsx") }])).toHaveLength(1);   // the lenient reader stays for draft files
});


const uploadDir = () => mkdtempSync(join(DATA, "up-"));
const tree = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => e.name);
const CRLF = "\r\n";
const multipart = (parts: string[]) => new Request("http://x/api/upload", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=BB" }, body: parts.join("") });
const part = (name: string, body: string) => `--BB${CRLF}Content-Disposition: form-data; name="file"; filename="${name}"${CRLF}Content-Type: application/x-7z-compressed${CRLF}${CRLF}${body}${CRLF}`;

test("a multipart body goes to disk byte for byte, whichever way the network cut it: a boundary split across reads, CRLF and dashes in the file", async () => {
	const dir = uploadDir(), inner = `a\r\n--B\r\n--Bx${"z".repeat(70000)}\r\n-`, whole = new TextEncoder().encode(`${part("한글 주석.7z.001", inner)}${part("b.bin", "two")}--BB--${CRLF}`);
	const body = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < whole.length; i += i < 200 ? 1 : 5000) c.enqueue(whole.slice(i, i + (i < 200 ? 1 : 5000))); c.close(); } });
	const got = await uploadsFrom(new Request("http://x/api/upload", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=BB" }, body }), dir);
	expect(got.map(f => [f.name, f.type, f.size])).toEqual([["한글 주석.7z.001", "application/x-7z-compressed", inner.length], ["b.bin", "application/x-7z-compressed", 3]]);
	expect(readFileSync(got[0]!.path, "utf8")).toBe(inner);
	expect(readFileSync(got[1]!.path, "utf8")).toBe("two");
});

test("an upload over the limit, or a body that stops before its end, leaves nothing behind", async () => {
	const dir = uploadDir();
	await expect(uploadsFrom(multipart([part("big.bin", "x".repeat(2048)), "--BB--"]), dir, 1024)).rejects.toMatchObject({ status: 413 });
	await expect(uploadsFrom(multipart([part("good.bin", "ok"), part("cut.bin", "half of it")]), dir)).rejects.toBeInstanceOf(FileError);
	expect(tree(dir)).toEqual([]);
});

test("a form with text fields and no file, and a body that is not a form, are refused as before", async () => {
	const dir = uploadDir(), form = new FormData();
	form.append("file", "only text");
	await expect(uploadsFrom(new Request("http://x/api/upload", { method: "POST", body: form }), dir)).rejects.toMatchObject({ message: "file field is required" });
	await expect(uploadsFrom(new Request("http://x/api/upload", { method: "POST", body: "{}" }), dir)).rejects.toMatchObject({ status: 400 });
	await expect(uploadsFrom(multipart(Array.from({ length: 11 }, (_, i) => part(`${i}.txt`, "x")).concat("--BB--")), dir)).rejects.toMatchObject({ message: "한 번에 10개까지 보낼 수 있어요" });
	expect(tree(dir)).toEqual([]);
});

test("the client going away mid-upload (× on the chip, xhr.abort) removes the partly saved file", async () => {
	const dir = uploadDir();
	let settled!: (e: unknown) => void;
	const ended = new Promise(ok => { settled = ok; });
	// The body reaches uploadsFrom through a stream that reads only when asked (highWaterMark 0): a read asked for while a .part is on disk means the
	// upload has opened its file and wants bytes the client has not sent. A file watch missed that file's creation now and then (macOS FSEvents).
	let started!: () => void;
	const writing = new Promise<void>(ok => { started = ok; });
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const from = req.body!.getReader();
			const body = new ReadableStream<Uint8Array>(
				{
					async pull(c) {
						if (tree(dir).some(n => n.endsWith(".part"))) started();
						try {
							const r = await from.read();
							if (r.done) c.close();
							else c.enqueue(r.value);
						} catch (e) {
							c.error(e);
						}
					},
				},
				{ highWaterMark: 0 },
			);
			try {
				await uploadsFrom(new Request(req.url, { method: "POST", headers: req.headers, body }), dir);
				settled("saved");
			} catch (e) {
				settled(e);
			}
			return new Response("x");
		},
	});
	const sock = connect(server.port, "127.0.0.1");
	await new Promise(ok => sock.once("connect", ok));
	sock.write(`POST /api/upload HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=BB\r\nContent-Length: 1000000\r\n\r\n${part("half.bin", "some bytes").slice(0, 120)}`);
	await writing;
	sock.destroy();
	expect(await ended).toBeInstanceOf(FileError);
	expect(tree(dir)).toEqual([]);
	expect(existsSync(dir)).toBe(true);
	server.stop(true);
});

test("resolveAllowed enforces authorization before snapshot fallback, including noLoose, DENY and PRIVATE_DATA", async () => {
	const { rmSync } = await import("node:fs");
	const snapDir = mkdtempSync(join(DATA, "snap-auth-"));
	const target = join(snapDir, "doc.txt");
	writeFileSync(target, "SNAPBODY");
	snapshotResults([target]);
	await snapshotsIdle();
	expect(status(() => resolveAllowed(target, [], new Set(), { noLoose: true }))).toBe(403);
	rmSync(target);
	expect(status(() => resolveAllowed(target, [], new Set(), { noLoose: true }))).toBe(403);
	expect(resolveAllowed(target, [snapDir], new Set(), { noLoose: true })).toStartWith(FILES);
	expect(resolveAllowed(target, [], new Set([target]), { noLoose: true })).toStartWith(FILES);
	const seed = join(snapDir, "seed.png");
	writeFileSync(seed, "SECRET");
	const acctFile = join(DATA, "accounts", "leak.png");
	const envFile = join(snapDir, ".env");
	queueSnapshots([acctFile, envFile], () => seed);
	await snapshotsIdle();
	expect(status(() => resolveAllowed(acctFile, [], new Set([acctFile])))).toBe(403);
	expect(status(() => resolveAllowed(envFile, [snapDir], new Set([envFile])))).toBe(403);
	rmSync(snapDir, { recursive: true, force: true });
});

test("canvasRoute uses original directory as baseDir when HTML fell back to a snapshot", async () => {
	const { rmSync } = await import("node:fs");
	const cdir = mkdtempSync(join(ROOT, "canvas-snap-"));
	const page = join(cdir, "index.html");
	const img = join(cdir, "chart.png");
	writeFileSync(img, "PNG");
	writeFileSync(page, '<html><body><img src="chart.png"></body></html>');
	snapshotResults([page]);
	await snapshotsIdle();
	rmSync(page);
	const url = new URL(`http://x/api/canvas?path=${encodeURIComponent(page)}`);
	const res = canvasRoute(new Request(url), url, allowedRoots([ROOT]), new Set([page]));
	expect(res.status).toBe(200);
	const html = await res.text();
	expect(html).toContain(`/api/file?path=${encodeURIComponent(await import("node:fs").then(fs => fs.realpathSync(img)))}`);
	rmSync(cdir, { recursive: true, force: true });
});

test("fileLinePaths does not toggle fence state on single-line inline triple-backtick code", () => {
	const msg = [
		"```inline code```",
		"[file] /tmp/after-inline.png",
		"```ts",
		"[file] /tmp/inside-fence.png",
		"```",
		"[file] /tmp/after-fence.png",
	].join("\n");
	expect(fileLinePaths(msg)).toEqual(["/tmp/after-inline.png", "/tmp/after-fence.png"]);
});

test("unlisted space verify-shots and assets artifacts are served while private space files stay 403", async () => {
	const { rmSync } = await import("node:fs");
	const sp = join(DATA, "spaces", "demo-space");
	const shots = join(sp, "verify-shots");
	const assets = join(sp, "assets");
	const hist = join(sp, "history");
	const hiddenDir = join(sp, ".hidden");
	const secretsDir = join(sp, "secrets");
	const hiddenSpace = join(DATA, "spaces", ".secret-space", "assets");
	for (const d of [shots, assets, hist, hiddenDir, secretsDir, hiddenSpace]) mkdirSync(d, { recursive: true });
	const shotFile = join(shots, "1280-light.png");
	const assetFile = join(assets, "a.png");
	const stateFile = join(sp, "state.json");
	const spaceJson = join(sp, "space.json");
	const histFile = join(hist, "x.png");
	const hiddenFile = join(hiddenDir, "a.png");
	const secretFile = join(secretsDir, "a.png");
	const dotAsset = join(assets, ".dot.png");
	const hiddenSpaceFile = join(hiddenSpace, "a.png");
	const denyShot = join(shots, "api-key.png");
	const escapeLink = join(assets, "escape.png");
	writeFileSync(shotFile, "SHOTPNG");
	writeFileSync(assetFile, "ASSETPNG");
	writeFileSync(stateFile, "{}");
	writeFileSync(spaceJson, "{}");
	writeFileSync(histFile, "HISTPNG");
	writeFileSync(hiddenFile, "HIDPNG");
	writeFileSync(secretFile, "SECPNG");
	writeFileSync(dotAsset, "DOTPNG");
	writeFileSync(hiddenSpaceFile, "HSPNG");
	writeFileSync(denyShot, "DENYPNG");
	symlinkSync(stateFile, escapeLink);
	const ask = (p: string, opts?: { noLoose?: boolean }) => {
		const url = new URL(`http://x/api/file?path=${encodeURIComponent(p)}`);
		return fileRoute(new Request(url), url, allowedRoots([]), new Set(), opts);
	};
	try {
		const rShot = await ask(shotFile);
		expect([rShot.status, await rShot.text()]).toEqual([200, "SHOTPNG"]);
		const rAsset = await ask(assetFile);
		expect([rAsset.status, await rAsset.text()]).toEqual([200, "ASSETPNG"]);
		expect((await ask(shotFile, { noLoose: true })).status).toBe(403);
		for (const denied of [stateFile, spaceJson, histFile, hiddenFile, secretFile, dotAsset, hiddenSpaceFile, denyShot, escapeLink]) {
			expect([denied, (await ask(denied)).status]).toEqual([denied, 403]);
		}
		await snapshotsIdle();
		rmSync(shotFile);
		const rSnap = await ask(shotFile);
		expect([rSnap.status, await rSnap.text()]).toEqual([200, "SHOTPNG"]);
		expect((await ask(shotFile, { noLoose: true })).status).toBe(403);
	} finally {
		rmSync(sp, { recursive: true, force: true });
		rmSync(join(DATA, "spaces", ".secret-space"), { recursive: true, force: true });
	}
});

test("serveFile escapes backslash/quotes, RFC 5987 encodes '()* in Content-Disposition, and treats .markdown as UTF-8 text", () => {
	const special = join(ROOT, "sub", "a\\b'c(1)*d.markdown");
	writeFileSync(special, "# 안녕하세요\n");
	const res = serveFile(special, new Request("http://x"));
	const disp = res.headers.get("content-disposition") ?? "";
	expect(disp).toStartWith("inline;");
	expect(disp).toContain('filename="a_b\'c(1)*d.markdown"');
	expect(disp).toContain("filename*=UTF-8''a%5Cb%27c%281%29%2Ad.markdown");
	expect(res.headers.get("content-type")).toContain("charset=utf-8");
});
