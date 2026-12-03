import { expect, test } from "bun:test";
import { join } from "node:path";
import { closeViewPool, fakeHub, waitForViewPool } from "./test-web.ts";

const ROOT = join(import.meta.dir, "..");

test("standalone bun -e script using fakeHub exits promptly after hub.stop()", async () => {
	const script = `
		import { fakeHub } from "./hub/test-web.ts";
		const hub = fakeHub({ fallback: {} });
		const v = await hub.view({ width: 390, height: 844 }, "/");
		await v.evaluate("document.readyState");
		hub.stop();
		console.log("stopped");
	`;
	const proc = Bun.spawn([process.execPath, "-e", script], {
		cwd: ROOT,
		env: { ...process.env },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 5_000,
		killSignal: "SIGKILL",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	expect(stderr).toBe("");
	expect(stdout.trim()).toBe("stopped");
	expect(code).toBe(0);
});

test("bun test keeps WebView pooling across hubs while closeViewPool and stop({ closePool: true }) release handles", async () => {
	closeViewPool();
	const h1 = fakeHub({ fallback: {} });
	const v1 = await h1.view({}, "/");
	h1.stop();
	await waitForViewPool();
	const h2 = fakeHub({ fallback: {} });
	const v2 = await h2.view({}, "/");
	expect(v2).toBe(v1);
	h2.stop({ closePool: true });
	const h3 = fakeHub({ fallback: {} });
	const v3 = await h3.view({}, "/");
	expect(v3).not.toBe(v2);
	h3.stop({ closePool: true });
});
