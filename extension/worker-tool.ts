import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { externalAction, sharedWriteBlock } from "./guard.ts";
import { channelCommand } from "./guard-channels.ts";
import { dataDir, loadGuardConfig } from "./guard-config.ts";
import { pipedStatusBlock } from "./guard-pipe.ts";
import { expandShellVars } from "./guard-shell.ts";

export type HubCall = (path: string, init?: RequestInit & { timeoutMs?: number }) => Promise<any>;

export function shellText(event: any): string | undefined {
	const tool = String(event?.toolName ?? "");
	if (tool === "bash") return String(event?.input?.command ?? "");
	if (tool === "eval") return String(event?.input?.code ?? "");
	return channelCommand(tool, event?.input);
}

export function workerGuard(pi: any): void {
	const config = loadGuardConfig();
	if (!config.enabled) return;
	pi.on("tool_call", (event: any, ctx: any) => {
		const tool = String(event?.toolName ?? "");
		const command = shellText(event);
		const kind = command === undefined ? undefined : externalAction(expandShellVars(command), config.external_commands);
		if (kind) return { block: true, reason: `orchestrator-guard: workers do not run external-impact commands (${kind}). Finish the rest of the task, and list the exact command under "External actions needed" in your final answer; the orchestrator decides whether to run it.` };
		const piped = command === undefined ? undefined : pipedStatusBlock(command);
		if (piped) return { block: true, reason: piped };
		const shared = sharedWriteBlock(tool, event?.input, dataDir(), process.env.DOTZ_CONV, process.env.DOTZ_LANE, ctx?.cwd ?? process.cwd());
		if (shared) return { block: true, reason: shared };
	});
}

const PIN_ENV = "SENPI_CLAUDE_SDK_OAUTH_PINNED_ACCOUNT";
const FALLBACK_ENV = "SENPI_CLAUDE_SDK_OAUTH_ACCOUNT_FALLBACK";
const ACCOUNT_CHECK_TTL_MS = 30_000;

const rulesScriptCache = new Map<string, { stamp: string; script: any }>();
const accountCheckCache = new Map<string, { at: number; stamp: string; value: { account?: string; hard: boolean } }>();

function fileStamp(file: string): string {
	try {
		const st = statSync(file, { bigint: true });
		return `${st.mtimeNs}:${st.size}`;
	} catch {
		return "missing";
	}
}

function readRulesScript(file: string): { stamp: string; script: any } {
	const stamp = fileStamp(file);
	const hit = rulesScriptCache.get(file);
	if (hit && hit.stamp === stamp) return hit;
	let script: any;
	if (stamp !== "missing") {
		try {
			script = JSON.parse(readFileSync(file, "utf8")).script;
		} catch {
			script = undefined;
		}
	}
	if (rulesScriptCache.size >= 16) rulesScriptCache.clear();
	const entry = { stamp, script };
	rulesScriptCache.set(file, entry);
	return entry;
}

async function accountNow(data: string, call: HubCall): Promise<{ account?: string; hard: boolean }> {
	const rulesFile = join(data, "accounts", "rules.json");
	const accountFile = join(data, "account.json");
	const { stamp: rulesStamp, script } = readRulesScript(rulesFile);
	const combinedStamp = `${rulesStamp}|${fileStamp(accountFile)}`;
	const now = Date.now();
	const cached = accountCheckCache.get(data);
	if (cached && cached.stamp === combinedStamp && now - cached.at < ACCOUNT_CHECK_TTL_MS) {
		return cached.value;
	}
	const wait = (script ? (typeof script.timeout_ms === "number" && script.timeout_ms > 0 ? script.timeout_ms : 5000) : 0) + 1000;
	let value: { account?: string; hard: boolean } | undefined;
	try {
		const r = await call("/api/accounts/check", { method: "POST", body: "{}", signal: AbortSignal.timeout(wait) });
		if (typeof r?.account === "string" && r.account) value = { account: r.account, hard: r.hard === true };
	} catch {
		value = undefined;
	}
	if (!value) {
		try {
			const s = JSON.parse(readFileSync(accountFile, "utf8"));
			value = { ...(typeof s.account === "string" && s.account ? { account: s.account } : {}), hard: s.hard === true };
		} catch {
			value = { hard: false };
		}
	}
	if (accountCheckCache.size >= 16) accountCheckCache.clear();
	accountCheckCache.set(data, { at: now, stamp: combinedStamp, value });
	return value;
}

export function followAccount(pi: any, data: string, call: HubCall): void {
	if (process.env.DOTZ_RUNTIME !== "omo") return;
	pi.on("turn_start", async () => {
		const { account, hard } = await accountNow(data, call);
		if (account) process.env[PIN_ENV] = account;
		if (hard) process.env[FALLBACK_ENV] = "0";
		else if (process.env[FALLBACK_ENV] === "0") delete process.env[FALLBACK_ENV];
	});
}

export type CrossWorkerHooks = {
	enforceRules: (pi: any) => void;
	workerGuard: (pi: any) => void;
	installOutputCap: (pi: any) => void;
	installTaskCap: (pi: any) => void;
	installCompactKept: (pi: any) => void;
	shortCache: (pi: any, mode: "main" | "sub") => void;
	keepClaudeAiConnectorsOff: () => void;
	keyProvider: (pi: any, worker?: boolean) => void;
};

const READONLY_BLOCKED_TOOLS = new Set(["edit", "write", "edit_file", "write_file", "patch", "apply_patch", "ast_edit", "multi_edit", "multiedit", "notebook_edit", "notebookedit", "lsp_rename"]);

export function installCrossWorkerSession(pi: any, hooks: CrossWorkerHooks): void {
	hooks.keepClaudeAiConnectorsOff();
	hooks.keyProvider(pi, true);
	hooks.installTaskCap(pi);
	hooks.enforceRules(pi);
	hooks.workerGuard(pi);
	hooks.installOutputCap(pi);
	hooks.installCompactKept(pi);
	hooks.shortCache(pi, "main");
	if (process.env.DOTZ_CROSS_WORKER_MODE === "readonly") {
		pi.on("tool_call", (event: any) => {
			if (READONLY_BLOCKED_TOOLS.has(String(event?.toolName ?? "").toLowerCase())) {
				return { block: true, reason: "Blocked by dotz: cross-worker is running in readonly mode." };
			}
		});
	}
}

export function workerTool(pi: any, call: HubCall): void {
	const z = pi.zod;
	pi.registerTool({
		name: "dotz_worker",
		label: "Dotz worker",
		description:
			"Cross-model/runtime worker (same-runtime->native subagent). Async by default (wait=true <=120s short checks). run (session_key same-task only; owner_message if requested); list; abort.",
		parameters: z.object({
			action: z.enum(["run", "list", "abort"]),
			id: z.string().optional(),
			prompt: z.string().optional(),
			model: z.string().optional(),
			runtime: z.enum(["omo", "omp", "claude", "agy"]).optional(),
			mode: z.enum(["readonly", "edit"]).optional(),
			wait: z.boolean().optional(),
			cwd: z.string().optional(),
			label: z.string().optional(),
			session_key: z.string().optional(),
			owner_message: z.string().optional(),
			max_turns: z.number().min(1).max(80).optional(),
			max_tokens: z.number().min(10000).max(1000000).optional(),
			timeout_seconds: z.number().min(10).max(1800).optional(),
		}),
		async execute(_id: string, p: any, signal?: AbortSignal, _onUpdate?: unknown, ctx?: any) {
			const source = process.env.DOTZ_LANE ? `lane:${process.env.DOTZ_LANE}` : (process.env.DOTZ_CONV ?? "orchestrator");
			const callerModel =
				ctx?.model && typeof ctx.model === "object" && ctx.model.id
					? (ctx.model.provider ? `${ctx.model.provider}/${ctx.model.id}` : String(ctx.model.id))
					: typeof ctx?.model === "string"
						? ctx.model
						: process.env.DOTZ_MODEL;
			if (p.action === "list") {
				const out = await call(`/api/cross-workers?source=${encodeURIComponent(source)}`, { signal });
				const raw = JSON.stringify(out);
				const text = raw.length > 4000 ? `${raw.slice(0, 4000)}…[truncated ${raw.length - 4000} chars]` : raw;
				return { content: [{ type: "text", text }] };
			}
			if (p.action === "abort") {
				const id = String(p.id ?? "").trim();
				if (!id) return { content: [{ type: "text", text: "id is required for action=abort" }], isError: true };
				const out = await call(`/api/cross-workers/${encodeURIComponent(id)}/abort`, { method: "POST", signal });
				return { content: [{ type: "text", text: out?.ok ? `aborted cross-worker ${id}` : `cross-worker ${id} is not running` }] };
			}
			if (p.action !== "run") {
				return { content: [{ type: "text", text: `Invalid action: ${String(p.action)}` }], isError: true };
			}
			const wait = p.wait === true;
			const reqTimeoutMs = wait ? Math.min((p.timeout_seconds ?? 120) * 1000, 120_000) : (p.timeout_seconds !== undefined ? p.timeout_seconds * 1000 : undefined);
			const out = await call("/api/cross-workers/run", {
				method: "POST",
				body: JSON.stringify({
					prompt: p.prompt,
					model: p.model,
					runtime: p.runtime,
					caller_runtime: process.env.DOTZ_RUNTIME,
					...(callerModel ? { caller_model: callerModel } : {}),
					mode: p.mode,
					wait,
					cwd: p.cwd ?? process.cwd(),
					label: p.label,
					source,
					session_key: p.session_key,
					owner_message: p.owner_message,
					max_turns: p.max_turns,
					max_tokens: p.max_tokens,
					...(reqTimeoutMs !== undefined ? { timeout_ms: reqTimeoutMs } : {}),
				}),
				signal,
				timeoutMs: wait ? reqTimeoutMs! + 15_000 : 30_000,
			});
			const w = out?.worker ?? out ?? {};
			if (w.error || out?.error) {
				const errText = String(w.error ?? out.error);
				return { content: [{ type: "text", text: `[${w.runtime ?? "?"} · ${w.model ?? "?"}] (${w.status ?? "error"})\n${errText}`.slice(0, 4500) }], isError: true };
			}
			if (out?.async || w.status === "running") {
				return {
					content: [{
						type: "text",
						text: `[${w.runtime} · ${w.model}] (running) id=${w.id}\nStarted asynchronously; results will be delivered automatically when done. Use dotz_worker(action="abort", id="${w.id}") to cancel.`,
					}],
				};
			}
			const rawBody = w.output ? String(w.output) : JSON.stringify(w);
			const body = rawBody.length > 4000 && w.outputFile
				? `${rawBody.slice(0, 2200)}\n\n[... full output saved to ${w.outputFile} ...]\n\n${rawBody.slice(-1200)}`
				: rawBody;
			const fileNote = w.outputFile && !body.includes(String(w.outputFile)) ? `\n[output file: ${w.outputFile}]` : "";
			return { content: [{ type: "text", text: `[${w.runtime} · ${w.model}] (${w.status})${fileNote}\n${body}`.slice(0, 4500) }] };
		},
	});
}
