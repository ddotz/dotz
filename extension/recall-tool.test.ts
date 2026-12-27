import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonZod } from "./schema.ts";
import { findBun, RECALL_DESCRIPTION, recallArgv, recallTool, tryHubRecall, type RecallFetch, type RunCli } from "./recall-tool.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
	const d = mkdtempSync(join(tmpdir(), "dotz-recall-tool-"));
	tempDirs.push(d);
	return d;
}

function register(run?: RunCli, dataDir = "/data") {
	const tools: any[] = [];
	recallTool({ zod: jsonZod, registerTool: (t: unknown) => tools.push(t) }, dataDir, run);
	return tools[0];
}

describe("dotz_recall", () => {
	test("a search maps every parameter to flags and puts the query after --", () => {
		expect(recallArgv({ query: " fix it ", also: ["a b", " "], after: "2026-01-01", before: "2026-02-01", project: "app", limit: 5.7 })).toEqual([
			"search", "--also", "a b", "--after", "2026-01-01", "--before", "2026-02-01", "--project", "app", "--limit", "5", "--", "fix it",
		]);
		expect(recallArgv({ query: "--zebra" }).slice(-2)).toEqual(["--", "--zebra"]);
	});

	test("open wins over a query and runs the CLI open command with the data dir", async () => {
		const seen: [string[], string][] = [];
		const t = register(async (argv, dir) => (seen.push([argv, dir]), "raw text"));
		const r = await t.execute("1", { query: "ignored", open: "abc123" });
		expect(seen).toEqual([[["open", "abc123"], "/data"]]);
		expect(r.content[0].text).toBe("raw text");
	});

	test("a call with neither query nor open does not start the CLI", async () => {
		let called = false;
		const t = register(async () => ((called = true), ""));
		const r = await t.execute("1", { query: "  " });
		expect(called).toBe(false);
		expect(r.isError).toBe(true);
		expect(r.content[0].text).toContain("recall failed");
	});
});

describe("tryHubRecall", () => {
	test("discovers hub URL and token from files and posts search/open with x-dotz-token", async () => {
		const dir = makeTempDir();
		mkdirSync(join(dir, "secrets"), { recursive: true });
		writeFileSync(join(dir, "secrets", "hub-token"), "tok-secret\n");
		writeFileSync(join(dir, "config.json"), JSON.stringify({ web: { port: 8123 } }));

		const calls: { url: string; init?: RequestInit }[] = [];
		const fakeFetch: RecallFetch = async (input, init) => {
			calls.push({ url: String(input), init });
			return Response.json({ ok: true, text: "1. doc-1 hit" });
		};

		const out = await tryHubRecall(
			{ query: "billing", also: ["stripe"], limit: 4.9, project: "ch:9" },
			dir,
			{ fetch: fakeFetch, env: {} },
		);
		expect(out).toBe("1. doc-1 hit");
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toBe("http://127.0.0.1:8123/api/recall");
		expect((calls[0]!.init?.headers as Record<string, string>)["x-dotz-token"]).toBe("tok-secret");
		expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
		expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
			action: "search",
			query: "billing",
			also: ["stripe"],
			project: "ch:9",
			limit: 4,
		});

		writeFileSync(join(dir, "hub-port"), "9455\n");
		const openOut = await tryHubRecall({ open: "doc-1" }, dir, { fetch: fakeFetch, env: {} });
		expect(openOut).toBe("1. doc-1 hit");
		expect(calls[1]!.url).toBe("http://127.0.0.1:9455/api/recall");
		expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ action: "open", open: "doc-1" });
	});

	test("returns undefined on missing token, HTTP errors, invalid body, or network failure", async () => {
		const emptyDir = makeTempDir();
		expect(await tryHubRecall({ query: "hi" }, emptyDir, { env: {} })).toBeUndefined();

		const failStatus: RecallFetch = async () => new Response("nope", { status: 503 });
		expect(await tryHubRecall({ query: "hi" }, emptyDir, { fetch: failStatus, env: { DOTZ_HUB_URL: "http://127.0.0.1:9999", DOTZ_HUB_TOKEN: "t" } })).toBeUndefined();

		const badPayload: RecallFetch = async () => Response.json({ ok: false, error: "bad" });
		expect(await tryHubRecall({ query: "hi" }, emptyDir, { fetch: badPayload, env: { DOTZ_HUB_URL: "http://127.0.0.1:9999", DOTZ_HUB_TOKEN: "t" } })).toBeUndefined();

		const throws: RecallFetch = async () => {
			throw new Error("ECONNREFUSED");
		};
		expect(await tryHubRecall({ query: "hi" }, emptyDir, { fetch: throws, env: { DOTZ_HUB_URL: "http://127.0.0.1:9999", DOTZ_HUB_TOKEN: "t" } })).toBeUndefined();
	});

	test("default recallTool calls warm hub endpoint before spawning CLI", async () => {
		const dir = makeTempDir();
		let seenToken = "";
		let seenBody: unknown;
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				seenToken = req.headers.get("x-dotz-token") ?? "";
				seenBody = await req.json();
				return Response.json({ ok: true, text: "warm hub result" });
			},
		});
		try {
			writeFileSync(join(dir, "hub-port"), String(server.port));
			writeFileSync(join(dir, "hub-token"), "live-tok");
			const prevUrl = process.env.DOTZ_HUB_URL;
			const prevTok = process.env.DOTZ_HUB_TOKEN;
			const prevPort = process.env.DOTZ_PORT;
			delete process.env.DOTZ_HUB_URL;
			delete process.env.DOTZ_HUB_TOKEN;
			delete process.env.DOTZ_PORT;
			try {
				const t = register(undefined, dir);
				const r = await t.execute("1", { query: "warm test" });
				expect(r.content[0].text).toBe("warm hub result");
				expect(seenToken).toBe("live-tok");
				expect(seenBody).toEqual({ action: "search", query: "warm test" });
			} finally {
				if (prevUrl !== undefined) process.env.DOTZ_HUB_URL = prevUrl;
				if (prevTok !== undefined) process.env.DOTZ_HUB_TOKEN = prevTok;
				if (prevPort !== undefined) process.env.DOTZ_PORT = prevPort;
			}
		} finally {
			server.stop(true);
		}
	});
});

describe("findBun", () => {
	const has = (...paths: string[]) => (p: string) => paths.includes(p);
	test("a host named bun is used as is", () => {
		expect(findBun("/x/bun", {}, has())).toBe("/x/bun");
	});
	test("another host binary: first bun on PATH, then the usual places, else the bare name", () => {
		expect(findBun("/x/omo", { PATH: "/a:/b" }, has("/b/bun"))).toBe("/b/bun");
		expect(findBun("/x/omo", { PATH: "/a", HOME: "/h" }, has("/h/.bun/bin/bun"))).toBe("/h/.bun/bin/bun");
		expect(findBun("/x/omo", { PATH: "/a", HOME: "/h" }, has())).toBe("bun");
	});

	test("RECALL_DESCRIPTION preserves query/open=<id> two-step instructions and do not guess constraint", () => {
		for (const tok of ["query", "open=<id>", "do not guess"]) expect(RECALL_DESCRIPTION).toContain(tok);
	});

	test("recallTool propagates AbortSignal, returns deterministic HTTP 400/404 errors without CLI fallback, and sets isError on CLI failure", async () => {
		const ac = new AbortController();
		let seenSignal: AbortSignal | undefined;
		const tFail = register(async (_argv, _dir, sig) => {
			seenSignal = sig;
			return "recall failed: boom";
		});
		const cliErr = await tFail.execute("1", { query: "test" }, ac.signal);
		expect(seenSignal).toBe(ac.signal);
		expect(cliErr.isError).toBe(true);
		expect(cliErr.content[0].text).toContain("recall failed: boom");

		const dir = makeTempDir();
		let requests = 0;
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				requests++;
				const body = (await req.json()) as { open?: string };
				if (body.open === "missing-doc") return Response.json({ ok: false, error: "no doc missing-doc" }, { status: 404 });
				return Response.json({ ok: false, error: "bad query" }, { status: 400 });
			},
		});
		const prevUrl = process.env.DOTZ_HUB_URL;
		const prevTok = process.env.DOTZ_HUB_TOKEN;
		const prevPort = process.env.DOTZ_PORT;
		try {
			writeFileSync(join(dir, "hub-port"), String(server.port));
			writeFileSync(join(dir, "hub-token"), "tok-404");
			delete process.env.DOTZ_HUB_URL;
			delete process.env.DOTZ_HUB_TOKEN;
			delete process.env.DOTZ_PORT;
			const tWarm = register(undefined, dir);

			const r404 = await tWarm.execute("2", { open: "missing-doc" });
			expect(r404.isError).toBe(true);
			expect(r404.content[0].text).toContain("no doc missing-doc");

			const r400 = await tWarm.execute("3", { query: "bad" });
			expect(r400.isError).toBe(true);
			expect(r400.content[0].text).toContain("bad query");
			expect(requests).toBe(2);

			const aborted = new AbortController();
			aborted.abort();
			const rAbort = await tWarm.execute("4", { query: "aborted" }, aborted.signal);
			expect(rAbort.isError).toBe(true);
			expect(requests).toBe(2);
		} finally {
			server.stop(true);
			if (prevUrl !== undefined) process.env.DOTZ_HUB_URL = prevUrl;
			if (prevTok !== undefined) process.env.DOTZ_HUB_TOKEN = prevTok;
			if (prevPort !== undefined) process.env.DOTZ_PORT = prevPort;
		}
	});
});
