// Boot, restart and stop of the sandboxed load-qa gateway, shared by run.ts (the big measured run) and hub/load-qa.test.ts (the regression test).
// prepare() lays out a run directory (seed, fake mail, copy of the working tree, install), start() spawns the gateway and waits for the API,
// stop() ends it. waitFor() is the one place that polls: tests wait on a condition with a deadline instead of sleeping.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor as pollFor } from "../../test-helpers.ts";
import { writeInstall } from "./install.ts";
import { ACCOUNTS } from "./names.ts";
import { launch, REPO, SHIM_DIR, sandboxArgv, type Launch } from "./sandbox.ts";

export type SeedLog = { counts: Record<string, number>; read: Record<string, unknown>; store: Record<string, unknown> };
export type Gateway = {
	out: string;
	scale: "small" | "large";
	l: Launch;
	port: number;
	repo: string;
	files: string[];
	seedMs: number;
	seed: SeedLog;
	/** Set by start(): the current process, the API token and the boot time. */
	pid: number;
	token: string;
	bootMs: number;
	base: string;
};

export const alive = (pid: number): boolean => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};

export function freePort(): number {
	const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
	const p = s.port!;
	s.stop(true);
	return p;
}

export const waitFor = <T>(what: string, probe: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> => pollFor(what, probe, ms, 100);

export function killGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
	if (!pid) return;
	for (const target of [-pid, pid]) {
		try {
			process.kill(target, signal);
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code !== "ESRCH" && code !== "EPERM") throw e;
		}
	}
}

const trackedGateways = new Map<string, number>();
let cleanupWired = false;
function wireExitCleanup(): void {
	if (cleanupWired) return;
	cleanupWired = true;
	const cleanup = () => {
		for (const pid of trackedGateways.values()) killGroup(pid, "SIGKILL");
		trackedGateways.clear();
	};
	process.on("exit", cleanup);
	for (const sig of ["SIGINT", "SIGTERM"] as const) {
		process.on(sig, () => {
			cleanup();
			process.exit(128 + (sig === "SIGINT" ? 2 : 15));
		});
	}
}

export async function sweepOrphans(root = "/tmp/load-qa", skip?: string): Promise<string[]> {
	const swept: string[] = [];
	if (!existsSync(root)) return swept;
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const m = /^test-(\d+)$/.exec(entry.name);
		if (!m || !entry.isDirectory()) continue;
		const dir = join(root, entry.name);
		if (dir === skip) continue;
		const ownerPid = Number(m[1]);
		if (ownerPid && alive(ownerPid)) continue;
		await stop(dir);
		rmSync(dir, { recursive: true, force: true });
		swept.push(dir);
	}
	return swept;
}

/** SIGTERM the gateway of a run, SIGKILL after 15 s, then anything left that still runs from the run directory (fake CLIs). */
export async function stop(dir: string): Promise<string> {
	trackedGateways.delete(dir);
	const file = join(dir, "gateway.pid");
	const notes: string[] = [];
	if (existsSync(file)) {
		const pid = Number(readFileSync(file, "utf8").trim());
		if (pid) {
			if (alive(pid)) {
				killGroup(pid, "SIGTERM");
				for (let i = 0; i < 150 && alive(pid); i++) await Bun.sleep(100);
				if (alive(pid)) (killGroup(pid, "SIGKILL"), notes.push("SIGKILL"));
			}
			killGroup(pid, "SIGKILL");
		}
		rmSync(file, { force: true });
		notes.push(`stopped ${pid}`);
	}
	await Bun.$`pkill -TERM -f ${`${dir}/`}`.quiet().nothrow();
	await Bun.$`pkill -KILL -f ${`${dir}/`}`.quiet().nothrow();
	const left = (await Bun.$`pgrep -f ${`${dir}/`}`.quiet().nothrow().text()).trim();
	if (left) notes.push(`left over: ${left.split("\n").join(" ")}`);
	return notes.join("; ") || "nothing to stop";
}

async function run(cmd: string[], out: string, logName: string, cwd = REPO): Promise<void> {
	const p = Bun.spawn(cmd, { cwd, stdout: Bun.file(join(out, logName)), stderr: Bun.file(join(out, logName)) });
	if ((await p.exited) !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} failed, see ${join(out, logName)}`);
}

/** A clean run directory with a seeded data dir, the fake mail, a copy of the working tree and the install; no process is started. */
export async function prepare(o: { out: string; scale: "small" | "large"; port?: number; latency?: number }): Promise<Gateway> {
	const { out, scale } = o;
	await sweepOrphans("/tmp/load-qa", out);
	await stop(out);
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	const t0 = performance.now();
	await run([process.execPath, join(REPO, "hub/test/load-qa/seed.ts"), "--dir", join(out, "data"), "--scale", scale], out, "seed.log");
	const seedMs = Math.round(performance.now() - t0);
	const seed = JSON.parse(readFileSync(join(out, "seed.log"), "utf8").trim().split("\n").at(-1)!) as SeedLog;

	// The fake zele serves the mail every reply draft answers (read back from the seeded drafts file), so an approved send finds its mail.
	const draftFile = JSON.parse(readFileSync(join(out, "data", "custom", "reply-drafts", "drafts.json"), "utf8")) as { drafts: { kind: string; compose?: boolean; mailId: string; account?: string; created: string; item?: { from?: string; to?: string[]; subject?: string; text?: string } }[] };
	const zeleMails = draftFile.drafts
		.filter(d => d.kind === "mail" && !d.compose && d.account && d.item?.from)
		.map(d => ({ id: d.mailId, account: d.account, folder: "inbox", from: d.item!.from, to: (d.item!.to ?? []).join(", "), subject: d.item!.subject ?? "", body: d.item!.text ?? "", date: d.created }));
	writeFileSync(join(out, "zele-mail.json"), `${JSON.stringify({ accounts: ACCOUNTS.map(a => a.address), mails: zeleMails, events: [] })}\n`);

	// The code under test: tracked plus modified plus new (not ignored) files of this working tree.
	const files = (await Bun.$`git -C ${REPO} ls-files -c -o --exclude-standard`.text()).split("\n").filter(f => f && existsSync(join(REPO, f)));
	writeFileSync(join(out, "repo-files.txt"), `${files.join("\n")}\n`);
	mkdirSync(join(out, "repo"), { recursive: true });
	await run(["/bin/sh", "-c", `/usr/bin/tar -C ${REPO} -cf - -T ${join(out, "repo-files.txt")} | /usr/bin/tar -C ${join(out, "repo")} -xf -`], out, "copy.log");
	const repo = join(out, "repo");

	const port = o.port ?? freePort();
	const l = launch({ runDir: out, port, repo, modelLatencyMs: o.latency ?? 0 });
	writeInstall(l.dataDir, { port, accounts: ACCOUNTS.map(a => a.address), scale });
	// The fake CLIs come from the copy too, so the run does not depend on where the checkout lives.
	const shims = join(repo, "hub", "test", "load-qa", "shims");
	for (const k of Object.keys(l.env)) l.env[k] = l.env[k]!.split(SHIM_DIR).join(shims);
	return { out, scale, l, port, repo, files, seedMs, seed, pid: 0, token: "", bootMs: -1, base: l.url.replace(/\/$/, "") };
}

/** Spawns the gateway with the env of prepare() (again after a kill: same data dir, same env) and returns once /api/state answers. */
export async function start(g: Gateway): Promise<void> {
	const { l } = g;
	const t0 = performance.now();
	const gw = Bun.spawn(l.argv, { cwd: l.cwd, env: l.env, stdin: "ignore", detached: true, stdout: Bun.file(l.logFile), stderr: Bun.file(l.logFile) });
	gw.unref();
	g.pid = gw.pid;
	if (/\/test-\d+$/.test(g.out)) {
		trackedGateways.set(g.out, gw.pid);
		wireExitCleanup();
	}
	writeFileSync(join(g.out, "gateway.pid"), `${gw.pid}\n`);
	writeFileSync(join(g.out, "run.json"), `${JSON.stringify({ pid: gw.pid, port: g.port, url: l.url, scale: g.scale, out: g.out, dataDir: l.dataDir }, null, 2)}\n`);
	const tokenFile = join(l.dataDir, "secrets", "hub-token");
	await waitFor(`the gateway API (log ${l.logFile})`, async () => {
		if (!alive(gw.pid)) throw new Error(`the gateway exited during boot, see ${l.logFile}`);
		g.token = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "";
		if (!g.token) return false;
		const r = await fetch(`${l.url}api/state?limit=0`, { headers: { "x-dotz-token": g.token } }).catch(() => undefined);
		if (!r?.ok) return false;
		await r.arrayBuffer();
		return true;
	}, 120_000);
	g.bootMs = Math.round(performance.now() - t0);
}

/** Runs hub/test/load-qa/isolation-probe.ts inside the sandbox of the run; ok = exit 0, an [ok] line and no [FAIL] line. */
export async function probe(g: Gateway, ms = 30_000): Promise<{ ok: boolean; text: string }> {
	const p = Bun.spawn(sandboxArgv(g.l.profileFile, [process.execPath, join(g.repo, "hub", "test", "load-qa", "isolation-probe.ts")]), { cwd: g.l.cwd, env: g.l.env, stdout: "pipe", stderr: "pipe" });
	// Both pipes are drained together: reading stdout to its end before stderr could stall the run for good on a busy machine.
	// A probe that still hangs is killed and reported as failed at the deadline, without waiting for its pipes or exit: a test timeout would also kill the gateway.
	let kill: Timer | undefined;
	const deadline = new Promise<null>(resolve => { kill = setTimeout(() => { p.kill("SIGKILL"); resolve(null); }, ms); });
	const done = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	const r = await Promise.race([done, deadline]);
	clearTimeout(kill);
	const text = r ? `${r[0]}${r[1]}` : `[FAIL] the probe did not finish in ${ms} ms and was killed`;
	writeFileSync(join(g.out, "isolation-probe.txt"), text);
	return { ok: r !== null && r[2] === 0 && text.includes("[ok]") && !text.includes("[FAIL]"), text };
}

type Json = Record<string, any>;

/** The HTTP client of a started gateway (token header, JSON in and out). */
export const client = (g: Gateway) => http(g, { "x-dotz-token": g.token });

/** The owner's HTTP client: a web session made the way the `dotz` command makes one (a one-time login link minted with the hub token on this
 * computer, opened here, then allowed in the desktop dialog: the osascript shim answers 허용, and the cookie comes with the page's status poll),
 * so the gateway reads its requests as the owner's word. The hub token is an agent's: on a draft's card it may only ask for
 * a change. The session is kept in the data dir, so it outlives a restart of the gateway. */
export async function ownerClient(g: Gateway): Promise<ReturnType<typeof client>> {
	const link = (await (await fetch(`${g.base}/api/web-access/login-link`, { method: "POST", headers: { "x-dotz-token": g.token } })).json()) as Json;
	const page = await fetch(String(link.url), { redirect: "manual" });
	const id = /data-id="([^"]*)"/.exec(await page.text())?.[1];
	if (!id) throw new Error(`no login confirmation from the login link (${page.status})`);
	const status = () => fetch(`${g.base}/local-login/status?id=${encodeURIComponent(id)}`);
	const r = await waitFor("the login dialog answered", async () => {
		const s = await status();
		return s.headers.get("set-cookie") || ((await s.clone().json().catch(() => ({}))) as Json).state !== "pending" ? s : undefined;
	}, 15_000);
	const cookie = r.headers.get("set-cookie")?.split(";")[0];
	if (!cookie) throw new Error(`no owner session from the login link (${r.status} ${await r.text()})`);
	return http(g, { cookie });
}

function http(g: Gateway, auth: Record<string, string>) {
	const headers = { ...auth, "content-type": "application/json" };
	return {
		get: async (path: string): Promise<Json> => (await fetch(g.base + path, { headers })).json() as Promise<Json>,
		post: async (path: string, body: unknown): Promise<{ status: number; body: Json }> => {
			const r = await fetch(g.base + path, { method: "POST", headers, body: JSON.stringify(body) });
			return { status: r.status, body: (await r.json().catch(() => ({}))) as Json };
		},
	};
};

/** The lines of a run's JSONL record (shim-calls.jsonl, net-calls.jsonl, model-calls.jsonl); [] while the file does not exist. */
export function records(g: Gateway, name: string): Json[] {
	const file = join(g.out, name);
	return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Json) : [];
}
