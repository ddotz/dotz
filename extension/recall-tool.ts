// dotz_recall: search the owner's past conversations (hub/recall-cli.ts). Deferred (exposure "search"): no schema in the prompt, found through
// tool search. It runs the CLI as a child and imports nothing from hub/ (the extension->hub edge ceiling). It only reads the local index.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";

const CLI = join(import.meta.dir, "..", "hub", "recall-cli.ts");
const TIMEOUT_MS = 20_000;
const HUB_TIMEOUT_MS = 15_000;

/** The one tool of this extension a task subagent keeps. */
export const RECALL_TOOL = "dotz_recall";

export interface RecallParams { query?: string; also?: string[]; after?: string; before?: string; project?: string; limit?: number; open?: string }

export const RECALL_DESCRIPTION = `Search past local conversations. query: plain words; also?: 2-3 alternate phrasings; after/before? (YYYY-MM-DD); project?; limit?. Call open=<id> on best matches and answer from it. If nothing fits, say not found; do not guess.`;

/** The CLI arguments for a call: `open` alone when set, else a search; the query goes after `--` so it can never read as a flag. */
export function recallArgv(p: RecallParams): string[] {
	if (p.open) return ["open", p.open];
	const args = ["search"];
	for (const a of p.also ?? []) if (a.trim()) args.push("--also", a);
	if (p.after) args.push("--after", p.after);
	if (p.before) args.push("--before", p.before);
	if (p.project) args.push("--project", p.project);
	if (p.limit !== undefined) args.push("--limit", String(Math.trunc(p.limit)));
	return [...args, "--", (p.query ?? "").trim()];
}

/** The host may be a compiled binary, so process.execPath is bun only when it is named so; otherwise the first bun on PATH or in the usual places. */
export function findBun(execPath: string, env: Record<string, string | undefined>, exists: (path: string) => boolean = existsSync): string {
	if (/^bun(\.exe)?$/i.test(basename(execPath))) return execPath;
	const dirs = [...(env.PATH ?? "").split(delimiter), join(env.HOME ?? homedir(), ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
	return dirs.filter(Boolean).map(d => join(d, "bun")).find(exists) ?? "bun";
}

export type RunCli = (argv: string[], dataDir: string, signal?: AbortSignal) => Promise<string>;
export type RecallFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function readTrim(file: string): string {
	try {
		return readFileSync(file, "utf8").trim();
	} catch (err) {
		void err;
		return "";
	}
}

function resolveHubEndpoint(dataDir: string, env: Record<string, string | undefined>): { url: string; token: string } | undefined {
	const token = (env.DOTZ_HUB_TOKEN ?? "").trim()
		|| readTrim(join(dataDir, "secrets", "hub-token"))
		|| readTrim(join(dataDir, "hub-token"));
	if (!token) return undefined;
	const explicitUrl = (env.DOTZ_HUB_URL ?? "").trim().replace(/\/+$/, "");
	if (explicitUrl) return { url: explicitUrl, token };
	let port = (env.DOTZ_PORT ?? "").trim() || readTrim(join(dataDir, "hub-port"));
	if (!port) {
		const rawCfg = readTrim(join(dataDir, "config.json"));
		if (rawCfg) {
			try {
				const cfg = JSON.parse(rawCfg) as { web?: { port?: unknown } };
				if (typeof cfg.web?.port === "number" || typeof cfg.web?.port === "string") port = String(cfg.web.port).trim();
			} catch (err) {
				void err;
			}
		}
	}
	return { url: `http://127.0.0.1:${port || "7420"}`, token };
}

type HubRecallOutcome = { kind: "ok"; text: string } | { kind: "error"; text: string } | { kind: "fallback" };

async function tryHubRecallOutcome(
	p: RecallParams,
	dataDir: string,
	opts?: { fetch?: RecallFetch; env?: Record<string, string | undefined>; signal?: AbortSignal },
): Promise<HubRecallOutcome> {
	if (opts?.signal?.aborted) return { kind: "error", text: "recall failed: aborted" };
	const endpoint = resolveHubEndpoint(dataDir, opts?.env ?? process.env);
	if (!endpoint) return { kind: "fallback" };
	const payload = p.open
		? { action: "open", open: p.open }
		: {
			action: "search",
			query: (p.query ?? "").trim(),
			...(p.also?.length ? { also: p.also } : {}),
			...(p.after ? { after: p.after } : {}),
			...(p.before ? { before: p.before } : {}),
			...(p.project ? { project: p.project } : {}),
			...(p.limit !== undefined ? { limit: Math.trunc(p.limit) } : {}),
		};
	const timeout = AbortSignal.timeout(HUB_TIMEOUT_MS);
	const signal = opts?.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
	try {
		const doFetch = opts?.fetch ?? fetch;
		const res = await doFetch(`${endpoint.url}/api/recall`, {
			method: "POST",
			signal,
			headers: { "Content-Type": "application/json", "x-dotz-token": endpoint.token },
			body: JSON.stringify(payload),
		});
		if (res.status === 400 || res.status === 404) {
			let msg = `HTTP ${res.status}`;
			try {
				const errBody = (await res.json()) as { error?: unknown };
				if (typeof errBody?.error === "string" && errBody.error.trim()) msg = errBody.error.trim();
			} catch (err) {
				void err;
			}
			return { kind: "error", text: `recall failed: ${msg}` };
		}
		if (!res.ok) return { kind: "fallback" };
		const data = (await res.json()) as { ok?: unknown; text?: unknown };
		return data?.ok === true && typeof data.text === "string" ? { kind: "ok", text: data.text } : { kind: "fallback" };
	} catch (err) {
		void err;
		if (opts?.signal?.aborted) return { kind: "error", text: "recall failed: aborted" };
		return { kind: "fallback" };
	}
}

export async function tryHubRecall(
	p: RecallParams,
	dataDir: string,
	opts?: { fetch?: RecallFetch; env?: Record<string, string | undefined>; signal?: AbortSignal },
): Promise<string | undefined> {
	const outcome = await tryHubRecallOutcome(p, dataDir, opts);
	return outcome.kind === "ok" ? outcome.text : undefined;
}

export const runCli: RunCli = (argv, dataDir, signal) =>
	new Promise(resolve => {
		if (signal?.aborted) return resolve("recall failed: aborted");
		execFile(
			findBun(process.execPath, process.env),
			[CLI, ...argv],
			{ timeout: TIMEOUT_MS, maxBuffer: 1 << 20, signal, env: { ...process.env, DOTZ_DIR: dataDir } },
			(err, stdout, stderr) => {
				if (!err) return resolve(stdout.trim() || "no output");
				resolve(`recall failed: ${(stderr.trim() || stdout.trim() || err.message).split("\n").slice(-3).join(" ")}`);
			},
		);
	});

export function recallTool(pi: any, dataDir: string, run: RunCli = runCli): void {
	const z = pi.zod;
	pi.registerTool({
		name: RECALL_TOOL,
		label: "Dotz recall",
		description: RECALL_DESCRIPTION,
		exposure: "search",
		searchText: "recall search past conversations earlier discussion history what did we say decide mail finance project",
		parameters: z.object({
			query: z.string().optional(),
			also: z.array(z.string()).optional(),
			after: z.string().optional(),
			before: z.string().optional(),
			project: z.string().optional(),
			limit: z.number().min(1).max(20).optional(),
			open: z.string().optional(),
		}),
		async execute(_id: string, p: RecallParams, signal?: AbortSignal) {
			if (!p.open && !(p.query ?? "").trim()) {
				return { content: [{ type: "text", text: "recall failed: give a query, or open=<id> from an earlier result" }], isError: true };
			}
			if (run === runCli) {
				const warm = await tryHubRecallOutcome(p, dataDir, { signal });
				if (warm.kind === "ok") return { content: [{ type: "text", text: warm.text }] };
				if (warm.kind === "error") return { content: [{ type: "text", text: warm.text }], isError: true };
			}
			try {
				const text = await run(recallArgv(p), dataDir, signal);
				if (text.startsWith("recall failed:")) return { content: [{ type: "text", text }], isError: true };
				return { content: [{ type: "text", text }] };
			} catch (err) {
				return { content: [{ type: "text", text: `recall failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
			}
		},
	});
}
